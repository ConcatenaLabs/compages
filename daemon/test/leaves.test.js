import test from "node:test";
import assert from "node:assert/strict";
import { decodeRequest, takesFromRefusal, holdingOf, LeafDeposits, servedSupervised } from "../lib/leaves.js";

const OP = "a".repeat(64);
const GEN = "b".repeat(64);
const ASSET = "c".repeat(64);
const encode = (v, prefix = "arca") => `${prefix}:${Buffer.from(JSON.stringify(v)).toString("hex")}`;
const request = (over = {}) =>
  encode({ kind: "request", operator: OP, genesis_hash: GEN, owner: "1".repeat(64), owner_nonce: "2".repeat(64), mailbox: "3".repeat(64), until: 10_000_000, ...over });

test("a receive request is read whatever its prefix, in its newer and older forms", () => {
  assert.equal(decodeRequest(request()).operator, OP);
  assert.equal(decodeRequest(request({}).replace(/^arca/, "request")).genesis_hash, GEN);
  const older = encode({ arca_request: 1, operator: OP, genesis_hash: GEN, owner: "1".repeat(64), owner_nonce: "2".repeat(64), mailbox: "3".repeat(64) });
  assert.equal(decodeRequest(older).owner, "1".repeat(64));
  assert.throws(() => decodeRequest("arca:zz"), /not hex/);
  assert.throws(() => decodeRequest(encode({ kind: "swap-offer" })), /not a receive request/);
  assert.throws(() => decodeRequest(request({ mailbox: "x" })), /no mailbox/);
  assert.throws(() => decodeRequest(":" + request().split(":")[1]), /no prefix/);
});

test("the margins come from the wallet's own refusal of an amount it cannot pay", () => {
  const m =
    "refused: the wallet holds 200000 of asset dd in live coins, and paying 200001 takes 200481 with the margins its transactions leave for their fees";
  assert.deepEqual(takesFromRefusal(m), { paid: 200001n, takes: 200481n });
  assert.equal(takesFromRefusal("the server refused"), null);
});

test("a balance's holdings of one asset, on the chain and by state", () => {
  const h = holdingOf({ arca: { [ASSET]: { live: "5", pending: "7" } }, sequentia_onchain: { [ASSET]: "11" } }, ASSET);
  assert.equal(h.total, 23n);
  assert.equal(h.onchain, 11n);
  assert.equal(holdingOf({}, ASSET).total, 0n);
});

// A wallet that answers as `arca` does, its coins in memory.
class FakeWallet {
  constructor() {
    this.coinsList = [];
    this.onchain = 0n;
    this.calls = [];
    this.medianTime = 1_000;
    this.sendBehaviour = "pay";
    this.servedAs = { asset: ASSET, min_leaf: "1000" };
    this.landingAddress = "ert1qleaflanding";
  }
  async info() {
    return { operator: OP, genesis: GEN, medianTime: this.medianTime, served: new Map([[ASSET, this.servedAs]]), landingAddress: this.landingAddress };
  }
  async address() {
    return "ert1qleafwallet";
  }
  async balance() {
    return { arca: {}, sequentia_onchain: { [ASSET]: this.onchain.toString() } };
  }
  async coins() {
    return this.coinsList.map((c) => ({ ...c }));
  }
  async sync() {
    return { out: { schedule: { now: 1, next_sync_at: 100 } } };
  }
  async board(asset, atoms) {
    this.calls.push(["board", asset, String(atoms)]);
    this.onchain -= BigInt(atoms);
    const c = { leaf_id: `board${this.calls.length}`, kind: "board", asset, value: String(atoms), state: "pending", note: `waiting: ${"9".repeat(64)} is in_mempool` };
    this.coinsList.push(c);
    if (this.boardBehaviour === "lose-answer") return { error: { kind: "unreachable", message: "timed out" } };
    return { out: { txid: "9".repeat(64), leaf_id: c.leaf_id, value: c.value, state: "pending" } };
  }
  async send(request, atoms, asset) {
    this.calls.push(["send", String(atoms)]);
    if (servedSupervised(this.servedAs) && !decodeRequest(request).landing) {
      return { error: { kind: "refused", message: `refused: asset ${asset} is supervised, and the request names no landing: ask the receiver for a new request` } };
    }
    const live = this.coinsList.filter((c) => c.asset === asset && c.state === "live");
    const total = live.reduce((a, c) => a + BigInt(c.value), 0n);
    if (BigInt(atoms) > total - 4n) {
      return { error: { kind: "refused", message: `refused: the wallet holds ${total} of asset ${asset} in live coins, and paying ${atoms} takes ${BigInt(atoms) + 4n} with the margins` } };
    }
    for (const c of live) {
      c.state = this.sendBehaviour === "unanswered" ? "sending" : "spent";
      c.spent_by = this.sendBehaviour === "unanswered" ? null : "transfer feed";
    }
    if (this.sendBehaviour === "lose-answer") return { error: { kind: "unreachable", message: "the daemon died" } };
    if (this.sendBehaviour === "unanswered") return { error: { kind: "unreachable", message: "no answer" } };
    return { out: { sent: { value: String(atoms) }, transfer: { transfer_id: "feed" } } };
  }
}

function harness() {
  const data = {
    deposits: {},
    leafIntents: {},
    mappings: { "31337:0xmusd": { assetId: ASSET, symbol: "MUSD", limiter: { coin: { txid: "l", vout: 0 } } } },
  };
  const bridge = {
    cfg: { leafWallet: { datadir: "/x" }, seqFeeAsset: "f".repeat(64) },
    state: { data, save() {} },
    log() {},
    limiter: {},
    withRecord: (k, f) => f(),
  };
  const wallet = new FakeWallet();
  const leaves = new LeafDeposits(bridge, wallet);
  return { data, bridge, wallet, leaves };
}

function intentAndDeposit(h, over = {}) {
  h.data.leafIntents["ert1qintent"] = {
    request: request(),
    operator: OP,
    genesis: GEN,
    owner: "1".repeat(64),
    until: 10_000_000,
    assetId: ASSET,
    symbol: "MUSD",
    fallback: { kind: "refund" },
    ...over,
  };
  const dep = { key: "7", tag: "deposit #7", seqAddress: "ert1qintent", sats: "2500000000", status: "minting", steps: {}, createdAt: "t" };
  h.data.deposits["7"] = dep;
  return dep;
}

test("a deposit to a payable request goes the leaf's way, and the request is then used", async () => {
  const h = harness();
  const dep = intentAndDeposit(h);
  assert.equal(await h.leaves.decide(dep, h.data.mappings["31337:0xmusd"]), "leaf");
  assert.equal(h.data.leafIntents["ert1qintent"].usedBy, "7");
  const dep2 = { key: "8", tag: "deposit #8", seqAddress: "ert1qintent", sats: "100000", status: "minting", steps: {} };
  assert.equal(await h.leaves.decide(dep2, h.data.mappings["31337:0xmusd"]), "fallback");
  assert.equal(dep2.status, "refund_pending");
  assert.match(dep2.refundReason, /already used by 7/);
});

test("a request too close to its lapse when the deposit lands takes the stated fallback address", async () => {
  const h = harness();
  const dep = intentAndDeposit(h, { until: 1_000 + 3600, fallback: { kind: "address", address: "ert1qfallback" } });
  assert.equal(await h.leaves.decide(dep, h.data.mappings["31337:0xmusd"]), "fallback");
  assert.equal(dep.seqAddress, "ert1qfallback");
  assert.equal(dep.status, "minting"); // goes on to the ordinary on-chain delivery
  assert.match(dep.leaf.fallbackReason, /too soon/);
});

async function mintedDeposit(h) {
  const dep = intentAndDeposit(h);
  await h.leaves.decide(dep, h.data.mappings["31337:0xmusd"]);
  dep.assetId = ASSET;
  h.leaves.minted(dep);
  h.wallet.onchain = 2_500_000_000n;
  return dep;
}

test("a board whose answer was lost is found in the wallet, never made twice", async () => {
  const h = harness();
  const dep = await mintedDeposit(h);
  h.wallet.boardBehaviour = "lose-answer";
  await h.leaves.step(dep);
  assert.equal(dep.status, "leaf_boarding");
  assert.equal(dep.steps.leafBoard.leafId, "board1");
  assert.equal(dep.steps.leafBoard.txid, "9".repeat(64));
  assert.equal(h.wallet.calls.filter((c) => c[0] === "board").length, 1);
  // A crash after the marker and before the answer: the restart looks first.
  const h2 = harness();
  const dep2 = await mintedDeposit(h2);
  dep2.steps.pendingLeafBoard = { at: "t", boardsBefore: [] };
  h2.wallet.coinsList.push({ leaf_id: "boardX", kind: "board", asset: ASSET, value: "2500000000", state: "pending", note: "" });
  await h2.leaves.step(dep2);
  assert.equal(dep2.steps.leafBoard.leafId, "boardX");
  assert.equal(h2.wallet.calls.length, 0);
});

test("the payment takes the coin whole, its margins out of it", async () => {
  const h = harness();
  const dep = await mintedDeposit(h);
  await h.leaves.step(dep); // board
  h.wallet.coinsList[0].state = "live";
  await h.leaves.step(dep); // live, then paid
  assert.equal(dep.status, "minted");
  assert.deepEqual([dep.leaf.paid.value, dep.leaf.paid.margins], ["2499999996", "4"]);
  assert.deepEqual(h.wallet.calls.filter((c) => c[0] === "send").map((c) => c[1]), ["2500000001", "2499999996"]);
});

test("a payment the wallet made and the daemon never recorded is found, not made again", async () => {
  const h = harness();
  const dep = await mintedDeposit(h);
  await h.leaves.step(dep);
  h.wallet.coinsList[0].state = "live";
  h.wallet.sendBehaviour = "lose-answer"; // paid, the answer lost
  await h.leaves.step(dep);
  assert.equal(dep.status, "minted");
  assert.equal(dep.steps.leafPay.transferId, "feed");
  // And after a crash with the marker standing: the coin spent by a transfer.
  const h2 = harness();
  const d2 = await mintedDeposit(h2);
  await h2.leaves.step(d2);
  h2.wallet.coinsList[0].state = "spent";
  h2.wallet.coinsList[0].spent_by = "transfer abc123";
  d2.status = "leaf_paying";
  d2.steps.pendingLeafPay = { at: "t", value: "2499999996", margins: "4" };
  await h2.leaves.step(d2);
  assert.equal(d2.status, "minted");
  assert.equal(d2.steps.leafPay.transferId, "abc123");
  assert.equal(h2.wallet.calls.filter((c) => c[0] === "send").length, 0);
});

test("a payment posted and unanswered waits for the wallet's sync; a coin still live is paid", async () => {
  const h = harness();
  const dep = await mintedDeposit(h);
  await h.leaves.step(dep);
  h.wallet.coinsList[0].state = "live";
  h.wallet.sendBehaviour = "unanswered";
  await h.leaves.step(dep);
  assert.equal(dep.status, "leaf_paying");
  assert.ok(dep.steps.pendingLeafPay);
  assert.match(dep.waiting, /posted and unanswered/);
  // The coin is back to live (the operator refused, say): paid afresh.
  h.wallet.coinsList[0].state = "live";
  h.wallet.sendBehaviour = "pay";
  await h.leaves.step(dep);
  assert.equal(dep.status, "minted");
});

test("a request lapsed by the time the board is final holds the leaf for the deposit", async () => {
  const h = harness();
  const dep = await mintedDeposit(h);
  await h.leaves.step(dep);
  h.wallet.coinsList[0].state = "live";
  h.wallet.medianTime = 10_000_000;
  await h.leaves.step(dep);
  assert.equal(dep.status, "leaf_held");
  assert.match(dep.leaf.heldReason, /lapsed/);
  assert.equal(h.leaves.problems()[0].key, "leaf:held");
  const f = await h.leaves.figures(ASSET);
  assert.equal(f.owedAtoms, "2500000000");
});

test("an operator pays a held leaf into a new request of the depositor's, checked first", async () => {
  const h = harness();
  const dep = await mintedDeposit(h);
  await h.leaves.step(dep);
  h.wallet.coinsList[0].state = "live";
  h.wallet.medianTime = 10_000_000;
  await h.leaves.step(dep);
  assert.equal(dep.status, "leaf_held");
  await assert.rejects(h.leaves.repay("7", request({ until: 10_000_100 })), /too soon/);
  await assert.rejects(h.leaves.repay("7", request({ operator: "e".repeat(64), until: 20_000_000 })), /another operator/);
  await assert.rejects(h.leaves.repay("8", request({ until: 20_000_000 })), /no deposit holds a leaf/);
  const r = await h.leaves.repay("7", request({ owner: "4".repeat(64), until: 20_000_000 }));
  assert.equal(r.status, "minted");
  assert.equal(dep.leaf.owner, "4".repeat(64));
  assert.equal(dep.leaf.paid.value, "2499999996");
});

test("the leaf wallet's fee coins are topped up from the bridge's own fee asset, waiting for a top-up to confirm", async () => {
  const h = harness();
  const FEE = "f".repeat(64);
  const sent = [];
  let confirmations = 0;
  h.bridge.cfg.leafWallet.feeCheckMs = 0;
  h.bridge.limiter = { feeAtoms: async (v) => v }; // 1 atom a vbyte
  h.bridge.seq = {
    node: async () => ({}),
    call: async (m, p) => {
      if (m === "sendtoaddress") {
        sent.push(p);
        return `tx${sent.length}`;
      }
      if (m === "gettransaction") return { confirmations };
      throw new Error(m);
    },
  };
  h.wallet.balance = async () => ({ sequentia_onchain: { [FEE]: "10000" } });
  await h.leaves.topUpFees(); // 10,000 < a quarter of 50 x 1,000: topped up to 50,000
  assert.equal(sent.length, 1);
  assert.equal(sent[0].amount, "0.00040000");
  assert.equal(sent[0].assetlabel, FEE);
  const restarted = new LeafDeposits(h.bridge, h.wallet);
  await restarted.advance(); // the top-up is not confirmed: waits
  assert.equal(sent.length, 1);
  confirmations = 1;
  h.wallet.balance = async () => ({ sequentia_onchain: { [FEE]: "50000" } });
  await restarted.advance(); // enough now
  assert.equal(sent.length, 1);
  h.bridge.cfg.leafWallet.feeAsset = "e".repeat(64);
  const other = new LeafDeposits(h.bridge, h.wallet);
  other.c.feeCheckMs = 0;
  h.wallet.balance = async () => ({ sequentia_onchain: {} });
  await other.topUpFees(); // another fee asset than the bridge's: its operator funds it
  assert.equal(sent.length, 1);
});

for (const [source, refreshed, expected] of [
  ["board", 49000, []],
  ["top-up", 50000, []],
  ["board", 10000, ["0.00040000"]],
]) {
  test(`restart counts ${refreshed} fee atoms when the ${source} confirms after the first sync`, async () => {
    const h = harness();
    h.bridge.limiter.feeAtoms = async (v) => v;
    h.data.leafFeeTopUps = source === "top-up" ? [{ txid: "topup1" }] : [];
    if (source === "board") {
      const dep = await mintedDeposit(h);
      await h.leaves.step(dep);
    }
    let confirmed = false;
    let balance = 0;
    const sent = [];
    h.wallet.sync = async () => {
      if (confirmed) balance = refreshed;
      return { out: {} };
    };
    h.wallet.balance = async () => ({ sequentia_onchain: { [h.bridge.cfg.seqFeeAsset]: String(balance) } });
    const confirm = async (method) => {
      confirmed = true;
      if (method === "getmempoolentry") throw new Error("Transaction not in mempool");
      return { confirmations: 1 };
    };
    h.bridge.seq = {
      node: confirm,
      call: async (method, p) => {
        if (method === "gettransaction") return confirm(method);
        assert.equal(method, "sendtoaddress");
        sent.push(p.amount);
        return "topup2";
      },
    };
    const before = h.data.leafFeeTopUps.length;
    const restarted = new LeafDeposits(h.bridge, h.wallet);
    await restarted.advance();
    assert.deepEqual(sent, expected);
    assert.equal(balance, refreshed);
    assert.equal(h.data.leafFeeTopUps.length, before + expected.length);
    assert.deepEqual(restarted.problems(), []);
  });
}

test("restart waits for a pending board to be recovered even when its coin has no txid", async () => {
  const h = harness();
  const dep = await mintedDeposit(h);
  dep.steps.pendingLeafBoard = { at: "t", boardsBefore: [] };
  h.wallet.coinsList.push({ leaf_id: "boardX", kind: "board", asset: ASSET, value: dep.sats, state: "pending" });
  h.bridge.cfg.leafWallet.feeCheckMs = 0;
  h.bridge.limiter.feeAtoms = async (v) => v;
  const sent = [];
  h.bridge.seq = { call: async (method) => sent.push(method) };
  const restarted = new LeafDeposits(h.bridge, h.wallet);
  await restarted.advance();
  assert.equal(dep.status, "leaf_boarding");
  assert.equal(dep.steps.leafBoard.txid, null);
  await restarted.advance();
  assert.deepEqual(sent, []);
  assert.deepEqual(restarted.problems(), []);
});

async function lowFeeWallet() {
  const h = harness();
  const dep = await mintedDeposit(h);
  const sent = [];
  h.bridge.cfg.leafWallet.feeCheckMs = 0;
  h.bridge.limiter.feeAtoms = async (v) => v;
  h.bridge.seq = {
    node: async () => ({ confirmations: 1 }),
    call: async (method, p) => {
      sent.push([method, p.amount]);
      return "topup1";
    },
  };
  return { ...h, dep, sent };
}

for (const [code, message] of [
  [-5, "No such mempool or blockchain transaction"],
  [-28, "Loading wallet"],
]) {
  test(`board lookup error ${code} defers the top-up${code === -5 ? " quietly" : " with a warning"}`, async () => {
    const { bridge, leaves, dep, sent } = await lowFeeWallet();
    await leaves.step(dep);
    const queries = [];
    bridge.seq.node = async (method, params) => {
      queries.push([method, params]);
      throw Object.assign(new Error(message), { code });
    };
    await leaves.topUpFees();
    assert.deepEqual(queries, [["getrawtransaction", { txid: dep.steps.leafBoard.txid, verbose: true }]]);
    assert.deepEqual(sent, []);
    assert.equal(leaves.feeTopUpError, code === -5 ? undefined : message);
    assert.deepEqual(leaves.problems().map((p) => p.key), code === -5 ? [] : ["leaf:fees"]);
  });
}

test("a failed sync after board confirmation defers the top-up", async () => {
  const { leaves, wallet, dep, sent } = await lowFeeWallet();
  await leaves.step(dep);
  let syncs = 0;
  wallet.sync = async () => (++syncs === 1 ? { out: {} } : { error: { message: "offline" } });
  await leaves.advance();
  assert.equal(syncs, 2);
  assert.deepEqual(sent, []);
  assert.equal(leaves.lastSyncError, "offline");
  assert.equal(leaves.feeTopUpError, undefined);
});

test("a minted deposit with no board can still fund its first board", async () => {
  const { leaves, dep, sent } = await lowFeeWallet();
  assert.equal(dep.status, "leaf_minted");
  assert.equal(dep.steps.leafBoard, undefined);
  await leaves.topUpFees();
  assert.deepEqual(sent, [["sendtoaddress", "0.00050000"]]);
});

test("recovery distinguishes an uncredited board's leaf id from its transaction", async () => {
  const { leaves, wallet, dep, sent, bridge } = await lowFeeWallet();
  const leaf = "1".repeat(64);
  const coin = { leaf_id: leaf, kind: "board", asset: ASSET, value: dep.sats, state: "pending", note: `waiting: the operator has not credited board ${leaf}` };
  wallet.coinsList.push(coin);
  dep.steps.pendingLeafBoard = { boardsBefore: [] };
  await leaves.step(dep);
  assert.equal(dep.steps.leafBoard.txid, null);
  const queries = [];
  bridge.seq.node = async (method) => queries.push(method);
  dep.steps.leafBoard.txid = leaf; // A restart with the old recovery result.
  await leaves.advance();
  assert.equal(dep.steps.leafBoard.txid, null);
  assert.deepEqual(queries, []);
  assert.deepEqual(sent, [["sendtoaddress", "0.00050000"]]);
});

test("an exiting board without a txid does not block fee coins for other assets", async () => {
  const { leaves, wallet, dep, sent } = await lowFeeWallet();
  dep.steps.pendingLeafBoard = { boardsBefore: [] };
  wallet.coinsList.push({ leaf_id: "boardX", kind: "board", asset: ASSET, value: dep.sats, state: "exiting", note: "its exit has started" });
  await leaves.step(dep);
  await leaves.advance();
  assert.equal(dep.steps.leafBoard.txid, null);
  assert.equal(dep.status, "leaf_boarding");
  assert.match(dep.waiting, /exiting/);
  assert.deepEqual(sent, [["sendtoaddress", "0.00050000"]]);
});

test("board recovery prefers the coin's transaction fields and picks up a later txid", async () => {
  const h = harness();
  const dep = await mintedDeposit(h);
  const txid = "8".repeat(64);
  const coin = { leaf_id: "boardX", kind: "board", asset: ASSET, value: dep.sats, state: "pending", note: `waiting: ${"9".repeat(64)} is in_mempool` };
  h.wallet.coinsList.push(coin);
  coin.txid = txid;
  assert.equal((await h.leaves.findBoard(dep)).txid, txid);
  delete coin.txid;
  coin.outpoint = `${txid}:0`;
  assert.equal((await h.leaves.findBoard(dep)).txid, txid);
  delete coin.outpoint;
  coin.note = "registering";
  dep.steps.pendingLeafBoard = { boardsBefore: [] };
  await h.leaves.step(dep);
  assert.equal(dep.steps.leafBoard.txid, null);
  coin.outpoint = { txid, vout: 0 };
  await h.leaves.step(dep);
  assert.equal(dep.steps.leafBoard.txid, txid);
});

test("restart waits for a board to confirm and still tops up a genuinely empty wallet", async () => {
  const h = harness();
  const dep = await mintedDeposit(h);
  await h.leaves.step(dep);
  const sent = [];
  let pooled = true;
  h.bridge.cfg.leafWallet.feeCheckMs = 0;
  h.bridge.limiter = { feeAtoms: async (v) => v };
  h.bridge.seq = {
    node: async (m, p) => {
      assert.equal(m, "getrawtransaction");
      assert.deepEqual(p, { txid: dep.steps.leafBoard.txid, verbose: true });
      return pooled ? {} : { confirmations: 1 };
    },
    call: async (m, p) => {
      if (m === "sendtoaddress") {
        sent.push(p);
        return `tx${sent.length}`;
      }
      if (m === "gettransaction") return { confirmations: 1 };
      throw new Error(m);
    },
  };
  const restarted = new LeafDeposits(h.bridge, h.wallet);
  // The board spent the wallet's fee coins; its change waits with it.
  await restarted.advance();
  assert.equal(sent.length, 0, "no top-up while the board is in the mempool");
  pooled = false;
  await restarted.advance();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].amount, "0.00050000");
});

test("a failed startup sync defers the fee check until a successful sync shows a real shortfall", async () => {
  const h = harness();
  const sent = [];
  h.bridge.limiter.feeAtoms = async (v) => v;
  h.bridge.seq = { call: async (method, p) => sent.push(p) };
  h.bridge.cfg.leafWallet.syncMinMs = 0;
  h.wallet.sync = async () => ({ error: { message: "offline" } });
  await h.leaves.advance();
  assert.equal(sent.length, 0);
  h.wallet.sync = async () => ({ out: {} });
  h.wallet.balance = async () => ({ sequentia_onchain: { [h.bridge.cfg.seqFeeAsset]: "10000" } });
  await h.leaves.advance();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].amount, "0.00040000");
});

test("a transient fee top-up failure clears once balance is confirmed sufficient, without sending a top-up", async () => {
  const h = harness();
  const FEE = "f".repeat(64);
  const sent = [];
  h.bridge.cfg.leafWallet.feeCheckMs = 0;
  h.bridge.limiter = { feeAtoms: async (v) => v }; // 50 * 1,000 = 50,000 target
  h.bridge.seq = {
    node: async () => ({}),
    call: async (m, p) => {
      if (m === "sendtoaddress") {
        sent.push(p);
        return `tx${sent.length}`;
      }
      throw new Error(m);
    },
  };
  h.wallet.balance = async () => {
    throw new Error("arca balance: the node: RPC error -28: Loading wallet…");
  };
  await h.leaves.topUpFees();
  assert.match(h.leaves.feeTopUpError, /Loading wallet/);
  assert.deepEqual(
    h.leaves.problems().map((p) => p.key),
    ["leaf:fees"]
  );
  // Balance check succeeds at the exact quarter threshold (12,500 * 4 >= 50,000): error must clear with no send.
  h.wallet.balance = async () => ({ sequentia_onchain: { [FEE]: "12500" } });
  await h.leaves.topUpFees();
  assert.equal(h.leaves.feeTopUpError, undefined);
  assert.deepEqual(h.leaves.problems(), []);
  assert.equal(sent.length, 0);
});

test("fee top-up error stays active during ongoing failures or unverified early returns", async () => {
  const h = harness();
  const FEE = "f".repeat(64);
  let confirmations = 0;
  let pooled = false;
  let sendShouldFail = true;
  h.bridge.cfg.leafWallet.feeCheckMs = 0;
  h.bridge.limiter = { feeAtoms: async (v) => v }; // 50,000 target
  h.bridge.seq = {
    node: async () => ({ confirmations: pooled ? 0 : 1 }),
    call: async (m) => {
      if (m === "gettransaction") return { confirmations };
      if (m === "sendtoaddress") {
        if (sendShouldFail) throw new Error("seq rpc sendtoaddress: Insufficient funds (code -6)");
        return "tx2";
      }
      throw new Error(m);
    },
  };
  h.data.leafFeeTopUps = [{ txid: "tx1", atoms: "40000", address: "ert1qleafwallet", at: new Date().toISOString() }];
  // Initial failure while unconfirmed top-up is absent (balance read fails).
  confirmations = 1;
  h.wallet.balance = async () => {
    throw new Error("arca balance: temporary error");
  };
  await h.leaves.topUpFees();
  assert.match(h.leaves.feeTopUpError, /temporary error/);

  // Unconfirmed previous top-up returns early without checking balance: keep error.
  confirmations = 0;
  h.wallet.balance = async () => ({ sequentia_onchain: { [FEE]: "50000" } });
  await h.leaves.topUpFees();
  assert.match(h.leaves.feeTopUpError, /temporary error/);

  // Board in mempool returns early without checking balance: keep error.
  confirmations = 1;
  pooled = true;
  h.data.deposits = { 1: { key: "1", status: "leaf_boarding", steps: { leafBoard: { txid: "board1" } } } };
  await h.leaves.topUpFees();
  assert.match(h.leaves.feeTopUpError, /temporary error/);

  // Balance low and sendtoaddress still failing: keep error updated.
  pooled = false;
  h.wallet.balance = async () => ({ sequentia_onchain: { [FEE]: "1000" } });
  await h.leaves.topUpFees();
  assert.match(h.leaves.feeTopUpError, /Insufficient funds/);
  assert.deepEqual(
    h.leaves.problems().map((p) => p.key),
    ["leaf:fees"]
  );

  // Successful top-up clears error.
  sendShouldFail = false;
  await h.leaves.topUpFees();
  assert.equal(h.leaves.feeTopUpError, undefined);
  assert.deepEqual(h.leaves.problems(), []);
});

test("a transient dumpassetlabels failure clears once the leaf wallet uses a resolved separate fee asset, and missing labels stay degraded", async () => {
  const h = harness();
  h.bridge.cfg.leafWallet.feeAsset = "e".repeat(64);
  h.bridge.limiter = { feeAtoms: async (v) => v };
  let mode = "error";
  h.bridge.seq = {
    node: async (m) => {
      if (m === "dumpassetlabels") {
        if (mode === "error") throw new Error("seq rpc dumpassetlabels: Loading wallet… (code -28)");
        if (mode === "missing") return {};
        return { "fee-label": "f".repeat(64) };
      }
      return {};
    },
    call: async (m) => {
      throw new Error(m);
    },
  };
  h.bridge.cfg.seqFeeAsset = "fee-label";
  const other = new LeafDeposits(h.bridge, h.wallet);
  other.c.feeCheckMs = 0;
  await other.topUpFees();
  assert.match(other.feeTopUpError, /Loading wallet/);
  assert.deepEqual(
    other.problems().map((p) => p.key),
    ["leaf:fees"]
  );
  // A missing label must not be mistaken for a separate fee asset.
  mode = "missing";
  await other.topUpFees();
  assert.match(other.feeTopUpError, /the node has no asset labelled fee-label/);
  assert.deepEqual(
    other.problems().map((p) => p.key),
    ["leaf:fees"]
  );
  // Once the label resolves to a different asset id, clear the stale warning.
  mode = "resolved";
  await other.topUpFees();
  assert.equal(other.feeTopUpError, undefined);
  assert.deepEqual(other.problems(), []);
});

test("whoever binds a request first does not choose another depositor's fallback, and the request is still paid once", async () => {
  const h = harness();
  let n = 0;
  h.bridge.seq = {
    node: async () => ({ isvalid: true }),
    call: async (m) => {
      if (m === "getnewaddress") return `ert1qintent${++n}`;
      throw new Error(m);
    },
  };
  h.wallet.medianTime = 1_000;
  const req = request({ asset: ASSET });
  const thief = await h.leaves.createIntent({ request: req, fallbackAddress: "ert1qthief" });
  const victim = await h.leaves.createIntent({ request: req });
  assert.notEqual(victim.seqAddress, thief.seqAddress);
  assert.equal(victim.fallback.kind, "refund");
  assert.equal((await h.leaves.createIntent({ request: req })).seqAddress, victim.seqAddress);
  // The victim's deposit lands first and takes the leaf; a deposit to the
  // other intent of the same request then takes that intent's fallback.
  const mapping = h.data.mappings["31337:0xmusd"];
  const d1 = { key: "1", tag: "deposit #1", seqAddress: victim.seqAddress, sats: "2500000000", status: "minting", steps: {} };
  assert.equal(await h.leaves.decide(d1, mapping), "leaf");
  const d2 = { key: "2", tag: "deposit #2", seqAddress: thief.seqAddress, sats: "2500000000", status: "minting", steps: {} };
  assert.equal(await h.leaves.decide(d2, mapping), "fallback");
  assert.match(d2.leaf.fallbackReason, /already used by 1/);
});

// ---- a supervised asset: its leaves are landing leaves only

const LANDING = "5".repeat(40);
const SUPERVISED = { asset: ASSET, min_leaf: "1000", supervised: { landing_allowance: "480" } };

function intentHarness() {
  const h = harness();
  let n = 0;
  h.bridge.seq = {
    node: async () => ({ isvalid: true }),
    call: async (m) => {
      if (m === "getnewaddress") return `ert1qintent${++n}`;
      throw new Error(m);
    },
  };
  return h;
}

test("a request's landing, when it names one, is a 20-byte key program", () => {
  assert.equal(decodeRequest(request({ landing: LANDING })).landing, LANDING);
  assert.equal(decodeRequest(request()).landing, undefined);
  assert.throws(() => decodeRequest(request({ landing: "5".repeat(64) })), /landing is not a 20-byte key program/);
  assert.throws(() => decodeRequest(request({ landing: "zz".repeat(20) })), /landing is not a 20-byte key program/);
  assert.equal(servedSupervised(SUPERVISED), true);
  assert.equal(servedSupervised({ asset: ASSET, supervised: null }), false);
  assert.equal(servedSupervised({ asset: ASSET }), false);
});

test("an asset the operator serves supervised takes a leaf intent only for a request naming its landing", async () => {
  const h = intentHarness();
  h.wallet.servedAs = SUPERVISED;
  const before = Object.keys(h.data.leafIntents).length;
  await assert.rejects(h.leaves.createIntent({ request: request({ asset: ASSET }) }), (e) => {
    assert.equal(e.status, 400);
    assert.match(e.message, /MUSD is a supervised asset: .* the receive request names no landing .*ask the wallet for a new request/);
    return true;
  });
  assert.equal(Object.keys(h.data.leafIntents).length, before, "nothing is recorded for a refused request");
  const it = await h.leaves.createIntent({ request: request({ asset: ASSET, landing: LANDING }) });
  assert.equal(it.landing, LANDING);
  assert.equal(h.data.leafIntents[it.seqAddress].landing, LANDING);
});

test("an open asset's leaf intent is unchanged: no landing asked for, none recorded", async () => {
  const h = intentHarness();
  const it = await h.leaves.createIntent({ request: request({ asset: ASSET }) });
  assert.ok(it.seqAddress);
  assert.equal(it.landing, null);
  assert.equal("landing" in h.data.leafIntents[it.seqAddress], false);
  // A request that names a landing is paid as before too.
  assert.ok((await h.leaves.createIntent({ request: request({ asset: ASSET, landing: LANDING, until: 10_000_001 }) })).seqAddress);
});

test("a supervised asset is refused when the leaf wallet has no landing key, or the operator serves it open", async () => {
  const h = intentHarness();
  h.wallet.servedAs = SUPERVISED;
  h.wallet.landingAddress = null;
  await assert.rejects(h.leaves.createIntent({ request: request({ asset: ASSET, landing: LANDING }) }), (e) => {
    assert.equal(e.status, 503);
    assert.match(e.message, /leaf wallet has no landing key/);
    return true;
  });
  const h2 = intentHarness();
  h2.data.mappings["31337:0xmusd"].supervision = { supervised: true };
  await assert.rejects(h2.leaves.createIntent({ request: request({ asset: ASSET, landing: LANDING }) }), (e) => {
    assert.equal(e.status, 400);
    assert.match(e.message, /supervised on the chain, and the operator does not serve it as supervised/);
    return true;
  });
});

test("a deposit landing after the operator began serving the asset supervised takes its fallback when the request names no landing", async () => {
  const h = harness();
  const dep = intentAndDeposit(h, { fallback: { kind: "address", address: "ert1qfallback" } });
  h.wallet.servedAs = SUPERVISED;
  assert.equal(await h.leaves.decide(dep, h.data.mappings["31337:0xmusd"]), "fallback");
  assert.equal(dep.seqAddress, "ert1qfallback");
  assert.match(dep.leaf.fallbackReason, /names no landing/);
  // The same deposit with a request naming the depositor's landing is a leaf.
  const h2 = harness();
  h2.wallet.servedAs = SUPERVISED;
  const dep2 = intentAndDeposit(h2, { request: request({ landing: LANDING }), landing: LANDING });
  assert.equal(await h2.leaves.decide(dep2, h2.data.mappings["31337:0xmusd"]), "leaf");
});

test("a freeze of the bridge's landing holds the deposit's leaf; a payment the wallet refuses for want of a landing holds it too", async () => {
  const h = harness();
  h.wallet.servedAs = SUPERVISED;
  const dep = intentAndDeposit(h, { request: request({ landing: LANDING }), landing: LANDING });
  await h.leaves.decide(dep, h.data.mappings["31337:0xmusd"]);
  dep.assetId = ASSET;
  h.leaves.minted(dep);
  h.wallet.onchain = 2_500_000_000n;
  await h.leaves.step(dep); // board
  Object.assign(h.wallet.coinsList[0], { state: "live", landing: "ert1qleaflanding", frozen: { frozen: true, paused: false } });
  await h.leaves.step(dep);
  assert.equal(dep.status, "leaf_held");
  assert.match(dep.leaf.heldReason, /issuer has frozen the bridge's landing \(ert1qleaflanding\)/);
  assert.equal(h.wallet.calls.filter((c) => c[0] === "send").length, 0, "nothing is sent while the landing is frozen");
  // The freeze lifted: a new request without a landing is refused by leaf-pay,
  // one with the depositor's landing is paid.
  h.wallet.coinsList[0].frozen = { frozen: false, paused: false };
  await assert.rejects(h.leaves.repay("7", request({ until: 20_000_000 })), /names no landing/);
  const r = await h.leaves.repay("7", request({ until: 20_000_000, landing: LANDING }));
  assert.equal(r.status, "minted");
  assert.equal(h.data.leafIntents["ert1qintent"].landing, LANDING);
  // An intent recorded before the asset was supervised, paid after: the
  // wallet's refusal holds the leaf rather than retrying for ever.
  const h2 = harness();
  const d2 = await mintedDeposit(h2);
  await h2.leaves.step(d2);
  h2.wallet.coinsList[0].state = "live";
  h2.wallet.servedAs = SUPERVISED;
  await h2.leaves.step(d2);
  assert.equal(d2.status, "leaf_held");
  assert.match(d2.leaf.heldReason, /the leaf wallet refused the payment: .*names no landing/);
});
