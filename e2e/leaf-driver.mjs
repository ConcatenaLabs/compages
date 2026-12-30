// Compages e2e checks of a deposit that arrives as an Arca leaf, against the
// stack run-leaf-e2e.sh brings up. Exits non-zero when any check fails.
//
//  1. the first deposit of a token goes on the chain (the on-chain path), and
//     its asset is then served by the operator;
//  2. receive requests the bridge cannot pay are refused before any deposit:
//     another operator, another chain, an amount named, a token not bridged;
//  3. a deposit for a fresh wallet's receive request arrives as a leaf of the
//     bridged asset in that wallet, with the daemon killed between the mint
//     and the payment (once before the board, once while it is in flight) and
//     restarted, the reserves reconciling before, during and after;
//  4. the daemon killed right after the wallet paid and before it recorded
//     the payment: the restarted daemon finds the payment, pays nothing twice;
//  5. a second deposit to a used request takes its fallback (a refund);
//  6. a request that has lapsed when its deposit lands takes its fallback (an
//     on-chain delivery to the address the intent named);
//  7. a supervised asset (issued so by the bridge's unified-asset ceremony,
//     served by the operator under the supervised profile): a request with
//     its landing stripped is refused at the intent, and a deposit for a
//     fresh request arrives as a landing-2 leaf landing at the depositor's
//     own landing key, held by the bridge at its own landing in between.

import { ethers } from "ethers";
import fs from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { waitFor, findDeposit } from "./wait.mjs";
import { Chain } from "./leaf-chain.mjs";

const E = process.env;
const RUN = E.RUN_DIR;
const API = `http://127.0.0.1:${E.API_PORT}/api`;
const chain = new Chain(E.SEQ_RPC_URL, E.PARENT_RPC_URL);
const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${E.ANVIL_PORT}`, 31337, { staticNetwork: true, cacheTimeout: -1 });
const user = new ethers.Wallet(E.USER_KEY, provider);
const vault = new ethers.Contract(E.VAULT, ["function depositToken(address token, uint256 amount, string sequentiaAddress)"], user);
const musd = new ethers.Contract(E.MUSD, ["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"], user);
const susd = new ethers.Contract(E.SUSD, ["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"], user);

let failures = 0;
const record = [];
function check(name, cond, detail = "") {
  const line = `${cond ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`;
  console.log(line);
  record.push(line);
  if (!cond) failures++;
}
const t0 = Date.now();
const at = () => `${((Date.now() - t0) / 1000).toFixed(1)} s`;

const seq = async (method, params = [], wallet = null) => {
  const url = `http://127.0.0.1:${E.SEQ_RPC}/${wallet ? `wallet/${wallet}` : ""}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: "Basic " + Buffer.from("e2e:e2e").toString("base64"), "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "1.0", id: 1, method, params }),
  });
  const j = await res.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
};

async function api(path, opts) {
  const res = await fetch(`${API}/${path}`, opts);
  const j = await res.json().catch(() => ({}));
  return { status: res.status, body: j };
}
const post = (path, body) =>
  api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

function arca(w, ...args) {
  try {
    return JSON.parse(execFileSync(E.ARCA, ["--datadir", `${RUN}/arca/${w}`, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  } catch (e) {
    try {
      return JSON.parse(e.stdout);
    } catch {
      return { error: { message: String(e.stdout || e.message) } };
    }
  }
}

// ---- the daemon, which the checks stop and start again
let daemon = null;
function startDaemon() {
  const out = fs.openSync(`${RUN}/daemon.log`, "a");
  daemon = spawn("node", [E.DAEMON_JS, `${RUN}/config.json`], { cwd: RUN, stdio: ["ignore", out, out] });
  fs.writeFileSync(`${RUN}/daemon.pid`, String(daemon.pid));
  return waitFor("the daemon's API", async (seen) => seen((await api("status")).status) === 200, { every: 500, timeout: 120_000 });
}
const exited = (p) => p.exitCode !== null || p.signalCode !== null;
async function killDaemon() {
  const p = daemon;
  try {
    process.kill(p.pid, "SIGKILL");
  } catch {}
  await waitFor("the daemon to exit", (seen) => seen(exited(p)), { every: 100, timeout: 120_000 });
}
const stateNow = () => JSON.parse(fs.readFileSync(`${RUN}/state.json`, "utf8"));
const depByTx = (hash, seen) => findDeposit(stateNow().deposits, hash, seen);

const leafGate = `${RUN}/hold-leaf`;
async function waitForLeafGate(hash, status) {
  const d = await waitFor(status, (seen) => {
    const dep = depByTx(hash, seen);
    // Return past states too: waitFor retries exceptions from the probe.
    if (dep?.status === status || ["leaf_boarding", "leaf_paying", "leaf_held", "minted"].includes(dep?.status)) return dep;
  }, { every: 100 });
  if (d.status !== status || Boolean(d.steps?.leafBoard) !== (status === "leaf_boarding") || d.leaf?.paid) {
    throw new Error(`expected ${hash} held at ${status}, got ${d.status} (board=${Boolean(d.steps?.leafBoard)}, paid=${Boolean(d.leaf?.paid)})`);
  }
}

async function porOf(assetId) {
  const r = await api(`por?asset=${assetId}`);
  return r.body.assets?.[0];
}
async function reconciles(label, assetId, expect = {}) {
  const row = await porOf(assetId);
  const r = row?.reconciliation ?? {};
  const detail =
    `escrow ${row?.escrowedAtoms}, supply ${row?.chainCirculatingAtoms}, bridge holds ${r.bridgeHeldAtoms} ` +
    `(node ${r.nodeWalletAtoms}, leaf wallet ${r.leafWalletAtoms}), users ${r.usersHoldAtoms}, owed ${r.owedAtoms}, ` +
    `returned ${r.returnedAtoms}, boards in flight ${r.leaves?.boardsInFlightAtoms}, leaves paid ${r.leaves?.paidAtoms} ` +
    `(+${r.leaves?.marginsAtoms} margins, ${r.leaves?.paidCount} paid)${r.error ? `, error ${r.error}` : ""}`;
  check(`reserves reconcile ${label}`, r.reconciles === true && row.backed === true, detail);
  for (const [k, v] of Object.entries(expect)) {
    const got = k in r ? r[k] : r.leaves?.[k];
    check(`  ${label}: ${k} = ${v}`, String(got) === String(v), `got ${got}`);
  }
  fs.appendFileSync(`${RUN}/por.log`, `${at()} ${label}\n${JSON.stringify(row, null, 1)}\n`);
  return row;
}

async function deposit(units, seqAddress) {
  await (await musd.approve(E.VAULT, units)).wait();
  return (await vault.depositToken(E.MUSD, units, seqAddress)).wait();
}

async function depositOf(token, units, seqAddress) {
  await (await token.approve(E.VAULT, units)).wait();
  return (await vault.depositToken(await token.getAddress(), units, seqAddress)).wait();
}

/** A receive request's text with fields of its JSON changed (a field set to
 *  undefined is left out). */
function editRequest(text, changes) {
  const i = text.indexOf(":");
  const v = JSON.parse(Buffer.from(text.slice(i + 1), "hex").toString());
  Object.assign(v, changes);
  return text.slice(0, i + 1) + Buffer.from(JSON.stringify(v)).toString("hex");
}

// Keep raw entries so a replay cannot hide behind a distinct-txid count.
const prior = new Set((fs.existsSync(`${RUN}/state.json`) ? stateNow().leafFeeTopUps ?? [] : []).map((t) => t.txid));
function runTopUps() {
  const entries = stateNow().leafFeeTopUps ?? [];
  const ids = new Set();
  for (const { txid } of entries) {
    if (ids.has(txid)) check("no duplicate fee top-up in state", false, txid);
    ids.add(txid);
  }
  return entries.filter((t) => !prior.has(t.txid));
}

let stopChain = chain.run(1000, 2);
try {
  await startDaemon();
  const userAddr = await seq("getnewaddress", [], "user");

  // ---------------- 1. the on-chain path, and the asset served
  console.log(`\n-- ${at()} 1. first deposit of MUSD, on the chain`);
  const d0 = await deposit(100_000_000n, userAddr);
  const dep0 = await waitFor("the first deposit delivered", async (seen) => {
    const d = depByTx(d0.hash, seen);
    return d?.status === "minted" ? d : null;
  });
  const A = dep0.assetId;
  const got0 = Math.round(Number((await seq("getreceivedbyaddress", [userAddr, 0], "user"))?.[A] ?? 0) * 1e8);
  check("the first deposit is delivered on the chain", Boolean(dep0.steps.sendTxid) && got0 === 10_000_000_000, `asset ${A}, received ${got0}`);
  await waitFor("the token in its mint limiter", async (seen) => seen((await api("assets")).body.find((m) => m.assetId === A)?.mintLimiter)?.coin);
  check("the asset's token is in its mint limiter", true);
  // The operator serves the new asset: its entry in the configuration, and
  // SIGHUP, as an operator adds an asset.
  const conf = fs.readFileSync(`${RUN}/arca/arcad.toml`, "utf8");
  fs.writeFileSync(`${RUN}/arca/arcad.toml`, conf + `[[assets]]\nasset = "${A}"\nmin_leaf = "1000"\n`);
  process.kill(Number(E.ARCAD_PID), "SIGHUP");
  await waitFor("the operator to serve the asset", (seen) => (seen(arca("leaf", "info")).server_info?.assets ?? []).some((a) => a.asset === A) || null);
  check("the operator serves the bridged asset after its reload", true);
  const topped = await waitFor("the leaf wallet's fee coins topped up", (seen) => {
    const entries = seen(runTopUps());
    return entries.length ? entries : null;
  });
  check("the daemon topped up the leaf wallet's fee coins from the bridge wallet's fee asset", topped.length === 1, `${topped[0].atoms} atoms in ${topped[0].txid}`);
  await reconciles("before any leaf deposit", A, { owedAtoms: 0, leafWalletAtoms: 0 });

  // ---------------- 2. refused before any deposit
  console.log(`\n-- ${at()} 2. receive requests the bridge cannot pay`);
  const intentsBefore = Object.keys(stateNow().leafIntents ?? {}).length;
  const good = arca("alice", "receive", "--asset", A).request;
  let r = await post("leaf/intent", { request: editRequest(good, { operator: "11".repeat(32) }), token: E.MUSD });
  check("a request for another operator is refused", r.status === 400 && /operator/.test(r.body.error), `${r.status} ${r.body.error}`);
  r = await post("leaf/intent", { request: editRequest(good, { genesis_hash: "22".repeat(32) }), token: E.MUSD });
  check("a request for another chain is refused", r.status === 400 && /chain of genesis/.test(r.body.error), `${r.status} ${r.body.error}`);
  r = await post("leaf/intent", { request: arca("alice", "receive", "--asset", A, "--amount", "5000").request, token: E.MUSD });
  check("a request naming an amount is refused", r.status === 400 && /amount/.test(r.body.error), `${r.status} ${r.body.error}`);
  r = await post("leaf/intent", { request: arca("alice", "receive").request, token: "0x000000000000000000000000000000000000dEaD" });
  check("a request for a token not bridged is refused", r.status === 400 && /not bridged/.test(r.body.error), `${r.status} ${r.body.error}`);
  r = await post("leaf/intent", { request: arca("alice", "receive", "--asset", E.FEEX).request, token: E.MUSD });
  check("a request for another asset is refused", r.status === 400 && /asks for asset/.test(r.body.error), `${r.status} ${r.body.error}`);
  check("no intent was recorded for any of them", Object.keys(stateNow().leafIntents ?? {}).length === intentsBefore);

  // ---------------- 3. a deposit arrives as a leaf, through two crashes
  console.log(`\n-- ${at()} 3. a deposit for alice's receive request, the daemon killed between the mint and the payment`);
  const it1 = (await post("leaf/intent", { request: good, token: E.MUSD })).body;
  check("the intent binds the request to a fresh address", Boolean(it1.seqAddress) && it1.assetId === A && it1.fallback?.kind === "refund", `${it1.seqAddress}`);
  const again = (await post("leaf/intent", { request: good, token: E.MUSD })).body;
  check("asking again answers the same address", again.seqAddress === it1.seqAddress);
  // boardStep needs coins for boardIds before it can board. After boarded
  // saves leaf_boarding, awaitBoard needs coins again before it can pay.
  // Keep each gate closed through the restart and its reserve check.
  fs.writeFileSync(leafGate, "leaf_minted");
  const tDeposit = Date.now();
  const d1 = await deposit(25_000_000n, it1.seqAddress);
  const SATS1 = 2_500_000_000n;
  await waitForLeafGate(d1.hash, "leaf_minted");
  const tMinted = Date.now();
  await reconciles("after the mint, before the board", A, { owedAtoms: SATS1 });
  await killDaemon();
  check("killed with the deposit minted and not boarded", depByTx(d1.hash).status === "leaf_minted", depByTx(d1.hash).status);
  await startDaemon();
  await reconciles("after the restart, before the board", A, { owedAtoms: SATS1 });
  fs.writeFileSync(leafGate, "leaf_boarding");
  await waitForLeafGate(d1.hash, "leaf_boarding");
  await killDaemon();
  check("killed with the board in flight", depByTx(d1.hash).status === "leaf_boarding", depByTx(d1.hash).status);
  // Daemon limitation to track separately: topUpFees skips a board only
  // while getmempoolentry succeeds. If it confirms between wallet sync and
  // that lookup, a stale low balance can trigger a second top-up. Restart
  // after confirmation so the first sync can see change, still before payment.
  await waitFor("the board's fee change to confirm", async (seen) => {
    const boardTxid = depByTx(d1.hash, seen)?.steps?.leafBoard?.txid;
    if (!boardTxid) return false;
    const tx = await seq("getrawtransaction", [boardTxid, true]);
    seen({ boardTxid, confirmations: tx.confirmations ?? 0 });
    return tx.confirmations > 0;
  }, { every: 200 });
  await startDaemon();
  await reconciles("after the restart, the board in flight", A, { owedAtoms: SATS1, leafWalletAtoms: SATS1 });
  fs.unlinkSync(leafGate);
  const paid1 = await waitFor("the payment", async (seen) => {
    const d = depByTx(d1.hash, seen);
    return d?.status === "minted" && d.leaf?.paid ? d : null;
  });
  const tPaid = Date.now();
  check("the deposit was paid as a leaf", BigInt(paid1.leaf.paid.value) + BigInt(paid1.leaf.paid.margins) === SATS1,
    `leaf ${paid1.leaf.paid.value} + margins ${paid1.leaf.paid.margins} = ${SATS1}`);
  check("the board was made once", Object.values(stateNow().deposits).filter((d) => d.steps?.leafBoard?.leafId === paid1.steps.leafBoard.leafId).length === 1);
  const mail = arca("alice", "sync");
  const alice = arca("alice", "coins").filter((c) => c.asset === A);
  check("alice holds one coin of the bridged asset, of the leaf's value",
    alice.length === 1 && alice[0].value === paid1.leaf.paid.value && alice[0].state === "live",
    JSON.stringify(alice.map((c) => [c.value, c.state, c.standing])) + `; mailbox accepted ${mail.mailbox?.accepted?.length}`);
  await reconciles("after the payment", A, { owedAtoms: 0, leafWalletAtoms: 0, paidAtoms: paid1.leaf.paid.value });
  const lat = {
    deposit_to_mint_s: (tMinted - tDeposit) / 1000,
    mint_to_board_s: (Date.parse(paid1.leaf.boardedAt) - Date.parse(paid1.leaf.mintedAt)) / 1000,
    board_to_live_s: (Date.parse(paid1.leaf.liveAt) - Date.parse(paid1.leaf.boardedAt)) / 1000,
    live_to_paid_s: (Date.parse(paid1.leaf.paid.at) - Date.parse(paid1.leaf.liveAt)) / 1000,
    deposit_to_paid_s_with_two_restarts: (tPaid - tDeposit) / 1000,
  };
  console.log(`   latency: ${JSON.stringify(lat)}`);

  // ---------------- 4. killed after the payment, before its record
  console.log(`\n-- ${at()} 4. the daemon killed right after the wallet paid, before it recorded the payment`);
  const req2 = arca("alice", "receive", "--asset", A).request;
  const it2 = (await post("leaf/intent", { request: req2, token: E.MUSD })).body;
  fs.writeFileSync(`${RUN}/kill-after-send`, "");
  const tDeposit2 = Date.now();
  const d2 = await deposit(12_345_678n, it2.seqAddress);
  const SATS2 = 1_234_567_800n;
  const p2 = daemon;
  await waitFor("the daemon killed by the payment", (seen) => {
    if (exited(p2)) return true;
    depByTx(d2.hash, seen);
  }, { every: 200 });
  const mid = depByTx(d2.hash);
  check("the record shows the payment asked for and not recorded", mid.status === "leaf_paying" && Boolean(mid.steps.pendingLeafPay) && !mid.steps.leafPay, mid.status);
  await startDaemon();
  const paid2 = await waitFor("the payment found", async (seen) => {
    const d = depByTx(d2.hash, seen);
    return d?.status === "minted" ? d : null;
  });
  console.log(`   latency of an undisturbed leaf deposit up to its payment: ${(Date.parse(mid.steps.pendingLeafPay.at) - tDeposit2) / 1000} s`);
  check("the restarted daemon found the payment the wallet made", Boolean(paid2.steps.leafPay?.transferId) && paid2.steps.leafPay.recovered === true &&
    BigInt(paid2.leaf.paid.value) + BigInt(paid2.leaf.paid.margins) === SATS2, `transfer ${paid2.steps.leafPay?.transferId}`);
  arca("alice", "sync");
  const alice2 = arca("alice", "coins").filter((c) => c.asset === A);
  check("alice holds exactly one coin for the second request", alice2.length === 2 && alice2.filter((c) => c.value === paid2.leaf.paid.value).length === 1,
    JSON.stringify(alice2.map((c) => [c.value, c.state])));
  await reconciles("after the recovered payment", A, { owedAtoms: 0, leafWalletAtoms: 0 });

  // ---------------- 5. a used request takes its fallback
  console.log(`\n-- ${at()} 5. a second deposit to a request already paid`);
  const before5 = await musd.balanceOf(user.address);
  const d3 = await deposit(7_000_000n, it1.seqAddress);
  const refunded = await waitFor("the refund", async (seen) => {
    const d = depByTx(d3.hash, seen);
    return d?.status === "refunded" ? d : null;
  });
  check("it is refunded on Ethereum, with the reason", /already used/.test(refunded.refundReason ?? ""), refunded.refundReason);
  check("the depositor has the tokens back", (await musd.balanceOf(user.address)) === before5, `${before5} -> ${await musd.balanceOf(user.address)}`);
  await reconciles("after the refund", A, { owedAtoms: 0 });

  // ---------------- the signed snapshot's dry run counts the leaves
  if (E.AUDIT_SCRIPT) {
    console.log(`\n-- ${at()} the reserve snapshot (dry run) on this chain`);
    const rcfg = {
      snapshotDir: `${RUN}/reserves`,
      intervalBlocks: 10,
      minDepth: 2,
      seqRpcUrl: `http://e2e:e2e@127.0.0.1:${E.SEQ_RPC}`,
      auditScript: E.AUDIT_SCRIPT,
      python: "python3",
      daemonUrl: `http://127.0.0.1:${E.API_PORT}`,
      ethChainId: 31337,
      ethChainName: "anvil",
      ethRpcUrl: `http://127.0.0.1:${E.ANVIL_PORT}`,
      vaults: [{ address: E.VAULT, version: 3 }],
    };
    fs.writeFileSync(`${RUN}/reserves.json`, JSON.stringify(rcfg));
    const { checkFigures } = await import("../reserves/lib/consistency.mjs");
    // Keep the snapshot height fixed while Ethereum catches up.
    await stopChain();
    let snap;
    try {
      snap = await waitFor("a snapshot height Ethereum has finalized past", async (seen) => {
        let out;
        try {
          out = execFileSync("node", [`${E.REPO_DIR}/reserves/snapshot.mjs`, `${RUN}/reserves.json`, "--dry-run"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        } catch (e) {
          out = `${e.stdout}${e.stderr}`;
        }
        seen(out.trim().split("\n").slice(-3).join(" | "));
        return out.trim().startsWith("{") ? JSON.parse(out) : null;
      }, { every: 3000 });
    } finally {
      stopChain = chain.run(1000, 2);
    }
    fs.writeFileSync(`${RUN}/snapshot-dry-run.json`, JSON.stringify(snap, null, 1));
    const a = snap.assets.find((x) => x.assetId === A);
    check("the snapshot records the leaf route beside the asset", a?.leaves && a.leaves.paidCount === 2 && a.leaves.owedAtoms === "0" && a.leaves.boardsInFlight.length === 0,
      JSON.stringify(a?.leaves));
    check("the snapshot's figures add up and the asset is backed", checkFigures(snap).length === 0 && a.backed === true, `height ${snap.height}, ${checkFigures(snap).join("; ")}`);
  }

  // ---------------- 6. a request lapsed when its deposit lands
  console.log(`\n-- ${at()} 6. a request that has lapsed when its deposit lands`);
  const req4 = arca("alice", "receive", "--asset", A).request;
  const fallbackAddr = await seq("getnewaddress", [], "user");
  const it4 = (await post("leaf/intent", { request: req4, token: E.MUSD, fallbackAddress: fallbackAddr })).body;
  check("an intent with a fallback address states it", it4.fallback?.kind === "address" && it4.fallback.address === fallbackAddr);
  await killDaemon();
  const lapse = it4.until;
  const mtp = await chain.advance(lapse - (await seq("getblockchaininfo")).mediantime - 3600);
  check("the chain's median time is within an hour of the request's lapse", lapse - mtp <= 3600 && lapse > mtp, `lapse ${lapse}, median time ${mtp}`);
  const received = async () => Math.round(Number((await seq("getreceivedbyaddress", [fallbackAddr, 0], "user"))?.[A] ?? 0) * 1e8);
  const before6 = await received();
  const d4 = await deposit(5_000_000n, it4.seqAddress);
  await startDaemon();
  const fb = await waitFor("the fallback delivery", async (seen) => {
    const d = depByTx(d4.hash, seen);
    return d?.status === "minted" ? d : null;
  });
  const got6 = await received();
  check("it is delivered on the chain to the fallback address, with the reason",
    Boolean(fb.steps.sendTxid) && fb.leaf.route === "fallback" && got6 - before6 === 500_000_000, `${fb.leaf.fallbackReason}; received ${got6 - before6}`);
  await reconciles("after the fallback delivery", A, { owedAtoms: 0, leafWalletAtoms: 0 });

  // ---------------- 7. a supervised asset
  console.log(`\n-- ${at()} 7. a supervised asset: paid only into a landing-2 leaf at the depositor's landing`);
  const S = await waitFor("the supervised asset issued and its token in its mint limiter", async (seen) => {
    const m = (await api("assets")).body.find((x) => x.unified && x.symbol === "SUSD");
    return seen(m)?.mintLimiter?.coin ? m : null;
  });
  check("the ceremony issued SUSD.e as a supervised asset, its token in its mint limiter", S.supervised === true,
    `${S.assetId}, supervised ${S.supervised}`);
  const listed = await seq("getsupervisedassets");
  check("the node lists it as supervised", listed.some((a) => a.asset === S.assetId), JSON.stringify(listed.map((a) => a.asset)));
  const conf7 = fs.readFileSync(`${RUN}/arca/arcad.toml`, "utf8");
  fs.writeFileSync(`${RUN}/arca/arcad.toml`, conf7 + `[[assets]]\nasset = "${S.assetId}"\nmin_leaf = "1000"\n`);
  process.kill(Number(fs.existsSync(`${RUN}/arcad.pid`) ? fs.readFileSync(`${RUN}/arcad.pid`, "utf8") : E.ARCAD_PID), "SIGHUP");
  const servedS = await waitFor("the operator to serve it supervised",
    (seen) => (seen(arca("leaf", "info")).server_info?.assets ?? []).find((a) => a.asset === S.assetId && a.supervised?.landing_allowance !== undefined) ?? null);
  check("the operator serves it under the supervised profile", true, `landing allowance ${servedS.supervised.landing_allowance}`);
  const leafLanding = arca("leaf", "info").landing_address;
  const aliceLanding = arca("alice", "info").landing_address;
  check("both wallets have a landing key", Boolean(leafLanding) && Boolean(aliceLanding), `bridge ${leafLanding}, alice ${aliceLanding}`);
  const reqS = arca("alice", "receive", "--asset", S.assetId).request;
  const decoded = JSON.parse(Buffer.from(reqS.slice(reqS.indexOf(":") + 1), "hex").toString());
  check("alice's request names her landing", /^[0-9a-f]{40}$/.test(decoded.landing ?? ""), decoded.landing);
  const intents7 = Object.keys(stateNow().leafIntents ?? {}).length;
  r = await post("leaf/intent", { request: editRequest(reqS, { landing: undefined }), token: E.SUSD });
  check("a request with its landing stripped is refused at the intent", r.status === 400 && /names no landing/.test(r.body.error), `${r.status} ${r.body.error}`);
  check("no intent was recorded for it", Object.keys(stateNow().leafIntents ?? {}).length === intents7);
  const it7 = (await post("leaf/intent", { request: reqS, token: E.SUSD })).body;
  check("the request naming her landing binds", Boolean(it7.seqAddress) && it7.assetId === S.assetId && it7.landing === decoded.landing,
    `${it7.seqAddress}, landing ${it7.landing}`);
  const d7 = await depositOf(susd, 30_000_000n, it7.seqAddress);
  const SATS7 = 30_000_000n; // precision 6: one atom a token unit
  // The bridge holds the deposit in a landing-2 leaf at its own landing
  // between the board and the payment.
  const held7 = await waitFor("the bridge's board of the deposit", async (seen) => {
    const d = depByTx(d7.hash, seen);
    const id = d?.steps?.leafBoard?.leafId;
    const c = id ? arca("leaf", "coins").find((x) => x.leaf_id === id) : null;
    return c && c.landing ? c : d?.status === "minted" ? { late: true } : null;
  }, { every: 200 });
  // A board shows as board-1; its record names the leaf it converts into
  // (board record format 5: landing-2).
  const board7 = held7.leaf_id ? arca("leaf", "record", held7.leaf_id) : null;
  check("the bridge's board of it converts into a landing-2 leaf at the bridge's own landing",
    held7.landing === leafLanding && board7?.detail?.version === 5,
    held7.late ? "paid before the board could be read" : `${held7.leaf_id} ${held7.state}, landing ${held7.landing}, frozen ${JSON.stringify(held7.frozen)}`);
  const paid7 = await waitFor("the supervised leaf paid", async (seen) => {
    const d = depByTx(d7.hash, seen);
    return d?.status === "minted" && d.leaf?.paid ? d : null;
  });
  check("the deposit was paid as a leaf", BigInt(paid7.leaf.paid.value) + BigInt(paid7.leaf.paid.margins) === SATS7,
    `leaf ${paid7.leaf.paid.value} + margins ${paid7.leaf.paid.margins} = ${SATS7}`);
  arca("alice", "sync");
  const coinsS = arca("alice", "coins").filter((c) => c.asset === S.assetId);
  fs.writeFileSync(`${RUN}/alice-supervised-coins.json`, JSON.stringify(coinsS, null, 1));
  check("alice's coin is a landing-2 leaf landing at her own landing key",
    coinsS.length === 1 && coinsS[0].state === "live" && coinsS[0].value === paid7.leaf.paid.value && coinsS[0].landing === aliceLanding &&
      coinsS[0].template === "landing-2" &&
      coinsS[0].frozen?.frozen === false,
    `${coinsS.map((c) => `${c.value} ${c.state} landing ${c.landing} frozen ${JSON.stringify(c.frozen)}`).join("; ")}; info.landing_address ${aliceLanding}`);
  await reconciles("after the supervised payment", S.assetId, { owedAtoms: 0, leafWalletAtoms: 0, paidAtoms: paid7.leaf.paid.value });

  const funding = runTopUps();
  check("the run caused exactly one fee top-up", funding.length === 1 && funding[0].txid === topped[0].txid,
    `${funding.length}: ${funding.map((t) => t.txid).join(", ")}`);
  const st = await api("health");
  check("health names no leaf problem", !(st.body.problems ?? []).some((p) => String(p.key).startsWith("leaf:")), JSON.stringify((st.body.problems ?? []).map((p) => p.key)));
} catch (e) {
  console.log(`FAIL  ${e.message}`);
  failures++;
} finally {
  await stopChain();
  if (daemon && !exited(daemon)) process.kill(daemon.pid, "SIGTERM");
  fs.rmSync(leafGate, { force: true });
}
console.log(`\n${failures ? `${failures} CHECK(S) FAILED` : "ALL LEAF CHECKS PASSED"} (${record.length} checks, ${at()})`);
process.exit(failures ? 1 : 0);
