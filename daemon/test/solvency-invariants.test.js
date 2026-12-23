// Solvency and proof-of-reserves accounting: backing is read from the chains
// net of what vaults have set aside, the SBTC float excludes peg-out returns
// still owed, owner rebalances and burns move the escrow ledger, redemptions
// are paid from whichever watched vault can cover them, and a redemption's
// burn is final only once it is in a block.
// Run: npm test
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { Bridge, tokenKeyOf } from "../lib/bridge.js";
import { Eth } from "../lib/eth.js";
import { startApi } from "../lib/api.js";
import { b58encode } from "../lib/sol.js";

const CHAIN = 11155111;
const VAULT_A = "0x" + "a1".repeat(20);
const VAULT_B = "0x" + "b2".repeat(20);
const VAULT_C = "0x" + "c3".repeat(20);
const USDC = "0x" + "44".repeat(20);
const USDC_KEY = tokenKeyOf(CHAIN, USDC);
const ETH_KEY = tokenKeyOf(CHAIN, "eth");
const SOL_LABEL = "solana-devnet";
const SOL_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const SOL_KEY = `${SOL_LABEL}:${SOL_MINT}`;
const ASSET = "aa".repeat(32);
const ASSET2 = "bb".repeat(32);
const quiet = () => {};

// ------------------------------------------------------------------ fakes

/** A vault contract as Eth reads it: its address, its version (null for a
 *  vault without VERSION()), and its version-3 reservations per token. */
function fakeVault(address, { version = 3, owed = {}, queued = {}, cancelled = {}, fail = null } = {}) {
  const calls = [];
  const res = (table) => async (token) => {
    calls.push(token);
    if (fail) throw fail;
    return BigInt(table[token.toLowerCase()] ?? 0);
  };
  return {
    calls,
    getAddress: async () => address,
    VERSION: async () => {
      if (version === null) throw Object.assign(new Error("execution reverted"), { code: "CALL_EXCEPTION" });
      return BigInt(version);
    },
    owedTotal: res(owed),
    queuedTotal: res(queued),
    cancelledTotal: res(cancelled),
  };
}

/** An Eth with fake vaults and a fake provider. `balances[vault][token]`
 *  is what each vault holds; "eth" is ether. */
function fakeEth(vaults, balances) {
  const eth = Object.create(Eth.prototype);
  eth.cfg = {};
  eth._versions = new Map();
  eth.vaults = new Map(vaults.map((v) => [v.address.toLowerCase(), v.contract]));
  eth.vaultAddresses = [...eth.vaults.keys()];
  eth.vault = eth.vaults.values().next().value;
  eth.provider = {
    getBalance: async (addr) => BigInt(balances[addr.toLowerCase()]?.eth ?? 0),
    getCode: async () => "0x6080",
  };
  // An ERC-20 balance is read through a token contract; the fake answers
  // from the same table.
  eth.vaultHolding = async (vault, token) => {
    const addr = (await vault.getAddress()).toLowerCase();
    const t = token === "eth" || token === ethers.ZeroAddress ? "eth" : token.toLowerCase();
    return BigInt(balances[addr]?.[t] ?? 0);
  };
  return eth;
}

function bridge({ cfg = {}, mappings = {}, eth = {}, seq = {}, sol = null, data = {} } = {}) {
  const b = Object.create(Bridge.prototype);
  b.cfg = { ethChainId: CHAIN, seqChainLabel: "seq-test", invariantIntervalMs: 0, ...cfg };
  b.eth = eth;
  b.seq = seq;
  b.sol = sol;
  b.issuerOps = new Map();
  b.recordLocks = new Set();
  b.burnLock = { run: (fn) => fn() };
  b.lines = [];
  b.log = (m) => b.lines.push(m);
  b.saves = 0;
  b.state = {
    data: {
      mappings,
      deposits: {},
      solDeposits: {},
      redemptions: {},
      solRedemptions: {},
      solWrapIntents: {},
      halted: {},
      ...data,
    },
    save: () => b.saves++,
  };
  return b;
}

/** An ordinary (non-unified) bridged token: no persisted sources, so no
 *  escrow ledger, exactly as the asset's first deposit creates it. */
const plainMapping = (extra = {}) => ({
  tokenKey: USDC_KEY,
  assetId: ASSET,
  symbol: "USDC",
  chainId: CHAIN,
  token: USDC,
  decimals: 6,
  precision: 8,
  vault: VAULT_A,
  mintedSats: "0",
  ...extra,
});

/** A unified asset with an Ethereum and a Solana source, each with a ledger. */
const unifiedMapping = ({ ethLedger = "0", solLedger = "0", ethVault = undefined } = {}) => ({
  tokenKey: "unified:USDC",
  unified: true,
  assetId: ASSET2,
  symbol: "USDC",
  precision: 6,
  mintedSats: "0",
  sources: {
    [USDC_KEY]: { tokenKey: USDC_KEY, chainId: CHAIN, token: USDC, decimals: 6, escrowedUnits: ethLedger, ...(ethVault ? { vault: ethVault } : {}) },
    [SOL_KEY]: { tokenKey: SOL_KEY, chainId: SOL_LABEL, token: SOL_MINT, decimals: 6, escrowedUnits: solLedger },
  },
});

// ================================================= vault reservations (Eth)

test("a version-3 vault's owed, queued and cancelled payouts are not backing", async () => {
  const v = fakeVault(VAULT_A, { owed: { [USDC]: 10 }, queued: { [USDC]: 20 }, cancelled: { [USDC]: 5 } });
  const eth = fakeEth([{ address: VAULT_A, contract: v }], { [VAULT_A]: { [USDC]: 100 } });
  assert.deepEqual(await eth.vaultBacking(v, USDC), { balance: 100n, reserved: 35n, unreserved: 65n });
  assert.equal(await eth.escrowBalance(USDC), 65n);
  assert.ok(v.calls.every((t) => t === ethers.getAddress(USDC)), "reservations are asked for the checksummed token");
});

test("ether reservations are read under the zero address", async () => {
  const v = fakeVault(VAULT_A, { queued: { [ethers.ZeroAddress]: 3n * 10n ** 17n } });
  const eth = fakeEth([{ address: VAULT_A, contract: v }], { [VAULT_A]: { eth: 10n ** 18n } });
  assert.equal(await eth.escrowBalance("eth"), 7n * 10n ** 17n);
  assert.equal(await eth.escrowBalance(ethers.ZeroAddress), 7n * 10n ** 17n);
  assert.ok(v.calls.length > 0 && v.calls.every((t) => t === ethers.ZeroAddress));
});

test("a vault without VERSION() reserves nothing and is never asked for reservations", async () => {
  const old = fakeVault(VAULT_A, { version: null, queued: { [USDC]: 999 } });
  const eth = fakeEth([{ address: VAULT_A, contract: old }], { [VAULT_A]: { [USDC]: 40 } });
  assert.deepEqual(await eth.vaultBacking(old, USDC), { balance: 40n, reserved: 0n, unreserved: 40n });
  assert.equal(old.calls.length, 0);
});

test("escrow sums every watched vault and clamps each at zero on its own", async () => {
  // Vault A has reserved more than it holds (it can only after a direct
  // drain); that must not eat into vault B's free balance.
  const a = fakeVault(VAULT_A, { owed: { [USDC]: 80 } });
  const b = fakeVault(VAULT_B, { queued: { [USDC]: 10 } });
  const c = fakeVault(VAULT_C, { version: null });
  const eth = fakeEth(
    [
      { address: VAULT_A, contract: a },
      { address: VAULT_B, contract: b },
      { address: VAULT_C, contract: c },
    ],
    { [VAULT_A]: { [USDC]: 50 }, [VAULT_B]: { [USDC]: 100 }, [VAULT_C]: { [USDC]: 7 } }
  );
  assert.equal((await eth.vaultBacking(a, USDC)).unreserved, 0n);
  assert.equal(await eth.escrowBalance(USDC), 0n + 90n + 7n);
});

test("a reservation read that fails is an error, not zero reserved", async () => {
  const v = fakeVault(VAULT_A, { fail: Object.assign(new Error("timeout"), { code: "TIMEOUT" }) });
  const eth = fakeEth([{ address: VAULT_A, contract: v }], { [VAULT_A]: { [USDC]: 100 } });
  await assert.rejects(() => eth.escrowBalance(USDC), /timeout/);
});

// ============================================================ /api/por

async function listen(cfg, eth, seq, state, b) {
  const server = startApi({ apiHost: "127.0.0.1", apiPort: 0, ...cfg }, eth, seq, state, b, quiet);
  if (!server.listening) await once(server, "listening");
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test("/api/por reports vault escrow net of reservations and does not count a queued release as returning", async (t) => {
  const v = fakeVault(VAULT_A, { queued: { [USDC]: 300 }, owed: { [USDC]: 200 } });
  const eth = fakeEth([{ address: VAULT_A, contract: v }], { [VAULT_A]: { [USDC]: 1500 } });
  const m = plainMapping({ precision: 6, mintedSats: "1300" });
  const b = bridge({ eth, mappings: { [USDC_KEY]: m } });
  // A redemption of 300 queued on the vault; its units sit in the node wallet
  // until the release executes and they are burned.
  b.state.data.redemptions.q = { key: "q", assetId: ASSET, sats: "300", status: "queued" };
  b.chainSupplyAtoms = async () => 1300n;
  const seq = { call: async (method) => (method === "getbalances" ? { mine: { trusted: { [ASSET]: 0.000003 } } } : null) };
  const api = await listen({ ethChainId: CHAIN }, eth, seq, b.state, b);
  t.after(api.close);
  const por = await (await fetch(`${api.url}/api/por`)).json();
  const row = por.assets[0];
  assert.equal(row.sources[0].escrowedUnits, "1000", "1500 held less 500 reserved");
  assert.equal(row.escrowedAtoms, "1000");
  const r = row.reconciliation;
  assert.equal(r.returnedAtoms, "0", "the vault's reservation already accounts for it");
  assert.equal(r.usersHoldAtoms, "1000");
  assert.equal(r.reconciles, true);
});

/** A stand-in for the peg service and the indexer behind one port. */
async function sbtcService(t, status, supplyAtoms) {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/status") return res.end(JSON.stringify(status));
    if (req.url.startsWith("/asset/")) {
      return res.end(JSON.stringify({ chain_stats: { issued_amount: supplyAtoms, burned_amount: 0, has_blinded_issuances: false } }));
    }
    res.statusCode = 404;
    res.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((r) => server.close(r)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function sbtcRow(t, status, supplyAtoms) {
  const svc = await sbtcService(t, { ok: true, sbtc_asset: "cc".repeat(32), ...status }, supplyAtoms);
  const b = bridge();
  const api = await listen({ sbtcBridgeUrl: svc, esploraUrl: svc }, {}, {}, b.state, b);
  t.after(api.close);
  const por = await (await fetch(`${api.url}/api/por`)).json();
  return por.assets.find((a) => a.symbol === "SBTC");
}

test("SBTC returned for a peg-out and not yet released stays in circulation", async (t) => {
  // 10 SBTC issued; the bridge holds 9, of which 2 are users' peg-out
  // returns awaiting their BTC. Users hold 1, and 2 more are owed: 3 must
  // be covered, and a 2.5 BTC reserve does not cover it.
  const row = await sbtcRow(
    t,
    { reserve_btc: 2.5, bridge_sbtc_balance: 9, earmarked_pegout_sbtc: 2 },
    1_000_000_000
  );
  assert.equal(row.bridgeSbtcBalanceAtoms, "900000000");
  assert.equal(row.earmarkedPegoutAtoms, "200000000");
  assert.equal(row.issuerHeldAtoms, "700000000", "only the free float is inventory");
  assert.equal(row.chainCirculatingAtoms, "300000000");
  assert.equal(row.backed, false);
});

test("SBTC earmarks can be summed from pending peg-outs, skipping released ones", async (t) => {
  const row = await sbtcRow(
    t,
    {
      reserve_btc: 3,
      bridge_sbtc_balance: 9,
      pending_pegouts: [{ amount_sbtc: 1.5 }, { amount: 0.5 }, { amount_sbtc: 4, released: true }, null],
    },
    1_000_000_000
  );
  assert.equal(row.earmarkedPegoutAtoms, "200000000");
  assert.equal(row.chainCirculatingAtoms, "300000000");
  assert.equal(row.backed, true);
});

test("an SBTC status without earmarks keeps the old figure and says it is unknown", async (t) => {
  const row = await sbtcRow(t, { reserve_btc: 1.01, bridge_sbtc_balance: 9 }, 1_000_000_000);
  assert.equal(row.earmarkedPegoutAtoms, null);
  assert.equal(row.issuerHeldAtoms, "900000000");
  assert.equal(row.chainCirculatingAtoms, "100000000");
  assert.equal(row.backed, true);
});

test("an earmark larger than the bridge's balance leaves no free float, never a negative one", async (t) => {
  const row = await sbtcRow(t, { reserve_btc: 10, bridge_sbtc_balance: 1, earmarked_pegout_sbtc: 3 }, 1_000_000_000);
  assert.equal(row.issuerHeldAtoms, "0");
  assert.equal(row.chainCirculatingAtoms, "1000000000");
});

// ===================================================== checkInvariants

/** A bridge whose chain supply and Ethereum escrow are set by the test. */
function invariantBridge({ mappings, supply, escrow, cfg = {}, sol = null, data = {} }) {
  const eth = {
    escrowReads: 0,
    async escrowBalance(token) {
      this.escrowReads++;
      const v = typeof escrow === "function" ? escrow(token) : escrow;
      if (v instanceof Error) throw v;
      return BigInt(v);
    },
  };
  const b = bridge({ mappings, eth, sol, cfg, data });
  b.chainSupplyAtoms = async (assetId) => BigInt(typeof supply === "function" ? supply(assetId) : supply);
  return b;
}

test("a non-unified asset is checked against its vaults' live backing and halts when short", async () => {
  // Before, an asset without persisted sources skipped the escrow rule
  // entirely: a drained vault was never noticed.
  const b = invariantBridge({ mappings: { [USDC_KEY]: plainMapping({ mintedSats: "1000" }) }, supply: 1000, escrow: 5 });
  await b.checkInvariants();
  const row = b.invariantReport.assets[USDC_KEY];
  assert.equal(row.escrow, "500", "5 units of a 6-decimal token are 500 atoms at precision 8");
  assert.equal(row.escrowSource, "chain");
  assert.equal(b.state.data.halted[ASSET], undefined, "one pass is not enough to halt");
  assert.match(b.lines.at(-1), /invariant escrow failed once/);
  await b.checkInvariants();
  assert.equal(b.state.data.halted[ASSET]?.scope, "mint");
  assert.match(b.state.data.halted[ASSET].reason, /exceeds on-chain unreserved backing 500/);
});

test("enough live backing does not halt, and the ledger is reported beside it, not trusted", async () => {
  const b = invariantBridge({ mappings: { [USDC_KEY]: plainMapping({ mintedSats: "1000" }) }, supply: 1000, escrow: 10 });
  await b.checkInvariants();
  await b.checkInvariants();
  assert.deepEqual(b.state.data.halted, {});
  assert.equal(b.invariantReport.assets[USDC_KEY].escrow, "1000");
});

test("a unified asset whose ledger looks full but whose chains are short halts", async () => {
  const m = unifiedMapping({ ethLedger: "1000", solLedger: "500" });
  m.mintedSats = "1500";
  const sol = {
    treasury: { address: "Treasury1111111111111111111111111111111111" },
    ensureCluster: async () => {},
    escrowBalance: async () => 100n,
  };
  const b = invariantBridge({ mappings: { u: m }, supply: 1500, escrow: 200, sol, cfg: { solChainLabel: SOL_LABEL } });
  await b.checkInvariants();
  await b.checkInvariants();
  const row = b.invariantReport.assets.u;
  assert.equal(row.ledgerEscrow, "1500");
  assert.equal(row.escrow, "300");
  assert.deepEqual(row.escrowSources, {
    [USDC_KEY]: { units: "200", from: "chain" },
    [SOL_KEY]: { units: "100", from: "chain" },
  });
  assert.equal(b.state.data.halted[ASSET2]?.scope, "mint");
});

test("the Solana backing counts the treasury and every funded wrap address", async () => {
  const m = unifiedMapping();
  m.mintedSats = "600";
  const treasury = "Treasury1111111111111111111111111111111111";
  const held = { [treasury]: 100n, watched: 200n, idle: 300n, unfunded: 9999n };
  const reads = [];
  const sol = {
    treasury: { address: treasury },
    ensureCluster: async () => {},
    escrowBalance: async (owner, mint) => {
      reads.push(owner);
      assert.equal(mint, SOL_MINT);
      return held[owner] ?? 0n;
    },
  };
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const b = invariantBridge({
    mappings: { u: m },
    supply: 600,
    escrow: 0,
    sol,
    cfg: { solChainLabel: SOL_LABEL },
    data: {
      solWrapIntents: { watched: { createdAt: now }, idle: { createdAt: old }, unfunded: { createdAt: old } },
      solDeposits: { d1: { address: "watched", status: "minted" }, d2: { address: "idle", status: "minted" } },
    },
  });
  await b.checkInvariants();
  assert.equal(b.invariantReport.assets.u.escrow, "600");
  assert.ok(!reads.includes("unfunded"), "an address no deposit funded holds no backing to read");
  // An address no longer watched is read at most every invariantIdleIntentMs.
  reads.length = 0;
  await b.checkInvariants();
  assert.deepEqual(reads.sort(), [treasury, "watched"].sort());
  assert.deepEqual(b.state.data.halted, {});
});

test("without a Solana connection a Solana source falls back to its ledger, marked as such", async () => {
  const m = unifiedMapping({ solLedger: "400" });
  m.mintedSats = "500";
  const b = invariantBridge({ mappings: { u: m }, supply: 500, escrow: 100 });
  await b.checkInvariants();
  const row = b.invariantReport.assets.u;
  assert.deepEqual(row.escrowSources[SOL_KEY], { units: "400", from: "ledger" });
  assert.equal(row.escrow, "500");
});

test("payouts set aside on the vault and not yet burned are not a shortfall", async () => {
  // 1000 in supply; the vault's free balance is 400 because 600 of
  // redemptions are queued, cancelled, owed, or paid and awaiting their burn.
  const b = invariantBridge({ mappings: { [USDC_KEY]: plainMapping({ precision: 6, mintedSats: "1000" }) }, supply: 1000, escrow: 400 });
  const r = (status, sats) => ({ assetId: ASSET, sats: String(sats), status });
  b.state.data.redemptions = { a: r("queued", 100), b: r("release_cancelled", 100), c: r("released", 100), d: r("destroying", 100) };
  b.state.data.solRedemptions = { e: r("releasing", 100), f: r("destroy_pending", 100) };
  await b.checkInvariants();
  await b.checkInvariants();
  assert.deepEqual(b.state.data.halted, {});
  assert.equal(b.invariantReport.assets[USDC_KEY].inFlight, "600");
  // A record not yet paid out is still backed by the vault, so it is no excuse.
  b.state.data.redemptions.a.status = "awaiting_finality";
  await b.checkInvariants();
  await b.checkInvariants();
  assert.equal(b.state.data.halted[ASSET]?.scope, "mint");
});

test("an unreadable backing is reported and logged, never a halt by default", async () => {
  const b = invariantBridge({
    mappings: { [USDC_KEY]: plainMapping({ mintedSats: "1000" }) },
    supply: 1000,
    escrow: new Error("rpc timeout"),
  });
  for (let i = 0; i < 3; i++) await b.checkInvariants();
  assert.deepEqual(b.state.data.halted, {});
  assert.match(b.invariantReport.assets[USDC_KEY].escrowError, /rpc timeout/);
  assert.ok(b.lines.some((l) => /not judged this pass: on-chain backing unreadable \(rpc timeout\)/.test(l)));
});

test("an outage between two short readings does not count them as consecutive", async () => {
  let reading = 0;
  const seqOfEscrow = [5, new Error("rpc timeout"), 5];
  const b = invariantBridge({
    mappings: { [USDC_KEY]: plainMapping({ mintedSats: "1000" }) },
    supply: 1000,
    escrow: () => seqOfEscrow[reading++],
  });
  for (let i = 0; i < 3; i++) await b.checkInvariants();
  assert.deepEqual(b.state.data.halted, {});
});

test("haltOnUnreadableEscrow halts an asset whose backing stays unreadable", async () => {
  const b = invariantBridge({
    mappings: { [USDC_KEY]: plainMapping({ mintedSats: "1000" }) },
    supply: 1000,
    escrow: new Error("rpc timeout"),
    cfg: { haltOnUnreadableEscrow: true },
  });
  await b.checkInvariants();
  assert.deepEqual(b.state.data.halted, {});
  await b.checkInvariants();
  assert.match(b.state.data.halted[ASSET]?.reason ?? "", /on-chain backing could not be read: rpc timeout/);
});

test("assets on the same token share one escrow read per pass", async () => {
  const b = invariantBridge({
    mappings: {
      one: plainMapping({ mintedSats: "10" }),
      two: plainMapping({ assetId: ASSET2, mintedSats: "10" }),
    },
    supply: 10,
    escrow: 1,
  });
  await b.checkInvariants();
  assert.equal(b.eth.escrowReads, 1);
});

test("the invariant reads escrow net of reservations through Eth.escrowBalance", async () => {
  // End to end with the real escrowBalance: a vault holding 1000 with 600
  // owed to a recipient that refused it backs only 400.
  const v = fakeVault(VAULT_A, { owed: { [USDC]: 600 } });
  const eth = fakeEth([{ address: VAULT_A, contract: v }], { [VAULT_A]: { [USDC]: 1000 } });
  const b = bridge({ eth, mappings: { [USDC_KEY]: plainMapping({ precision: 6, mintedSats: "1000" }) } });
  b.chainSupplyAtoms = async () => 1000n;
  await b.checkInvariants();
  await b.checkInvariants();
  assert.equal(b.invariantReport.assets[USDC_KEY].escrow, "400");
  assert.equal(b.state.data.halted[ASSET]?.scope, "mint");
});

// ======================================== owner escrow movements (events)

const TREASURY = b58encode(Buffer.alloc(32, 7));
const TREASURY_HEX = "0x" + "07".repeat(32);

let logIndex = 0;
function ev(name, args, { tx = null, block = 5 } = {}) {
  logIndex++;
  return {
    name,
    args,
    transactionHash: tx ?? "0x" + logIndex.toString(16).padStart(64, "0"),
    blockNumber: block,
    index: logIndex,
  };
}

function eventVault(events) {
  return {
    filters: {
      Deposited: () => ({ name: "Deposited" }),
      CctpUnrecognized: () => ({ name: "CctpUnrecognized" }),
      Rebalanced: () => ({ name: "Rebalanced" }),
      RebalancedIn: () => ({ name: "RebalancedIn" }),
      LockedStablecoinBurned: () => ({ name: "LockedStablecoinBurned" }),
    },
    queryFilter: async (filter) => events.filter((e) => e.name === filter.name),
  };
}

function movementBridge(events, { ethLedger = "1000", plain = false } = {}) {
  const m = plain ? plainMapping() : unifiedMapping({ ethLedger });
  const key = plain ? USDC_KEY : "unified:USDC";
  const vault = eventVault(events);
  const b = bridge({
    mappings: { [key]: m },
    eth: { vaultAddresses: [VAULT_A, VAULT_B], vaultFor: () => vault, vaultVersion: async () => 3 },
    sol: { treasury: { address: TREASURY } },
    data: { tokenRoutes: plain ? {} : { [USDC_KEY]: key } },
  });
  return { b, m, vault };
}

test("rebalances out and in, and a locked stablecoin's burn, move the source's escrow ledger", async () => {
  const events = [
    ev("Rebalanced", { token: ethers.getAddress(USDC), to: "0x" + "99".repeat(20), amount: 300n, destination: "solana treasury" }),
    ev("RebalancedIn", { token: ethers.getAddress(USDC), amount: 50n, sourceDomain: 0xffffffffn, sender: "0x" + "00".repeat(32) }),
    ev("LockedStablecoinBurned", { token: ethers.getAddress(USDC), amount: 400n }),
  ];
  const { b, m, vault } = movementBridge(events);
  await b.indexEscrowMovements(vault, VAULT_A, 1, 10);
  assert.equal(m.sources[USDC_KEY].escrowedUnits, String(1000 - 300 + 50 - 400));
  const rows = Object.values(b.state.data.escrowMovements);
  assert.deepEqual(rows.map((r) => [r.event, r.applied]), [["Rebalanced", "-300"], ["RebalancedIn", "50"], ["LockedStablecoinBurned", "-400"]]);
  assert.equal(rows[0].destination, "solana treasury");
  // Read again (a crash before the cursor was saved): nothing moves twice.
  await b.indexEscrowMovements(vault, VAULT_A, 1, 10);
  assert.equal(m.sources[USDC_KEY].escrowedUnits, "350");
  assert.ok(b.escrowEpoch > 0, "a ledger move invalidates cached reserve figures");
});

test("processDeposits indexes the owner's escrow movements of every watched vault", async () => {
  const events = [ev("LockedStablecoinBurned", { token: ethers.getAddress(USDC), amount: 100n })];
  const { b, m } = movementBridge(events);
  b.cfg.ethFinality = "confirmations";
  b.cfg.ethConfirmations = 0;
  b.eth.provider = { getBlockNumber: async () => 10 };
  b.state.data.lastEthBlock = 0;
  b._lastGapCheck = Date.now();
  await b.processDeposits();
  // Both watched vaults answer with the same fake, but the log is one event.
  assert.equal(m.sources[USDC_KEY].escrowedUnits, "900");
  assert.equal(Object.keys(b.state.data.escrowMovements).length, 1);
});

test("liquidity moved to another watched vault leaves the source's escrow unchanged", async () => {
  const events = [ev("Rebalanced", { token: ethers.getAddress(USDC), to: ethers.getAddress(VAULT_B), amount: 300n, destination: "new vault" })];
  const { b, m, vault } = movementBridge(events);
  await b.indexEscrowMovements(vault, VAULT_A, 1, 10);
  assert.equal(m.sources[USDC_KEY].escrowedUnits, "1000");
  assert.equal(Object.values(b.state.data.escrowMovements)[0].skipped, "moved to another watched vault");
});

test("the bridge's own CCTP consolidation is left to the CCTP pipeline to credit", async () => {
  const events = [
    ev("RebalancedIn", { token: ethers.getAddress(USDC), amount: 70n, sourceDomain: 5n, sender: TREASURY_HEX }),
    ev("RebalancedIn", { token: ethers.getAddress(USDC), amount: 30n, sourceDomain: 5n, sender: "0x" + "08".repeat(32) }),
  ];
  const { b, m, vault } = movementBridge(events);
  await b.indexEscrowMovements(vault, VAULT_A, 1, 10);
  assert.equal(m.sources[USDC_KEY].escrowedUnits, "1030", "only the foreign rebalance is credited here");
});

test("a movement larger than the ledger zeroes it without halting payouts", async () => {
  const events = [ev("Rebalanced", { token: ethers.getAddress(USDC), to: "0x" + "99".repeat(20), amount: 5000n, destination: "x" })];
  const { b, m, vault } = movementBridge(events);
  await b.indexEscrowMovements(vault, VAULT_A, 1, 10);
  assert.equal(m.sources[USDC_KEY].escrowedUnits, "0");
  assert.deepEqual(b.state.data.halted, {});
  assert.ok(b.lines.some((l) => /would go negative by 4000 units/.test(l)));
});

test("a token without an escrow ledger has its movements recorded and nothing else", async () => {
  const events = [ev("Rebalanced", { token: ethers.getAddress(USDC), to: "0x" + "99".repeat(20), amount: 10n, destination: "x" })];
  const { b, m, vault } = movementBridge(events, { plain: true });
  await b.indexEscrowMovements(vault, VAULT_A, 1, 10);
  assert.equal(m.sources, undefined);
  assert.equal(Object.keys(b.state.data.escrowMovements).length, 1);
});

// ================================================ redemption vault routing

/** A bridge with three watched vaults holding `free[vault]` unreserved. */
function routingBridge(free, { cfg = {}, processed = {}, mappings } = {}) {
  const vaults = {};
  for (const a of [VAULT_A, VAULT_B, VAULT_C]) {
    vaults[a] = { address: a, processedRedemptions: async () => Boolean(processed[a]) };
  }
  const reads = [];
  const eth = {
    vaultAddresses: [VAULT_A, VAULT_B, VAULT_C],
    vaultFor: (a) => vaults[String(a).toLowerCase()],
    vaultBacking: async (vault, token) => {
      reads.push(vault.address);
      assert.equal(token, USDC);
      const v = free[vault.address];
      if (v instanceof Error) throw v;
      return { balance: BigInt(v ?? 0), reserved: 0n, unreserved: BigInt(v ?? 0) };
    },
  };
  const m = plainMapping();
  const b = bridge({ eth, cfg, mappings: mappings ?? { [USDC_KEY]: m } });
  b.reads = reads;
  return { b, m };
}

const redeemRec = (extra = {}) => ({ key: "r1", txid: "11".repeat(32), vout: 0, assetId: ASSET, tokenKey: USDC_KEY, sats: "100", ...extra });

test("a redemption is paid from the asset's own vault when it can cover it", async () => {
  const { b, m } = routingBridge({ [VAULT_A]: 100, [VAULT_B]: 1000 });
  assert.equal(await b.releaseVaultFor(redeemRec(), m, m, 100n), VAULT_A);
  assert.deepEqual(b.reads, [VAULT_A]);
});

test("a redemption the first-deposit vault cannot cover is routed to a watched vault that can", async () => {
  const { b, m } = routingBridge({ [VAULT_A]: 99, [VAULT_B]: 50, [VAULT_C]: 500 });
  assert.equal(await b.releaseVaultFor(redeemRec(), m, m, 100n), VAULT_C);
});

test("the deposit vault is preferred over the remaining watched vaults", async () => {
  const { b, m } = routingBridge({ [VAULT_A]: 0, [VAULT_B]: 500, [VAULT_C]: 500 }, { cfg: { depositVault: VAULT_C } });
  assert.equal(await b.releaseVaultFor(redeemRec(), m, m, 100n), VAULT_C);
});

test("releases still in flight from a vault count against its free balance", async () => {
  const { b, m } = routingBridge({ [VAULT_A]: 150, [VAULT_B]: 150 });
  b.state.data.redemptions.other = { status: "releasing", tokenKey: USDC_KEY, vault: VAULT_A, amountUnits: "100" };
  assert.equal(await b.releaseVaultFor(redeemRec(), m, m, 100n), VAULT_B);
});

test("no vault able to cover it is null; no vault readable falls back to the asset's vault", async () => {
  const { b, m } = routingBridge({ [VAULT_A]: 10, [VAULT_B]: 10, [VAULT_C]: 10 });
  assert.equal(await b.releaseVaultFor(redeemRec(), m, m, 100n), null);
  const down = new Error("rpc down");
  const r2 = routingBridge({ [VAULT_A]: down, [VAULT_B]: down, [VAULT_C]: down });
  assert.equal(await r2.b.releaseVaultFor(redeemRec(), r2.m, r2.m, 100n), VAULT_A);
});

test("a source configured with its own vault is never routed elsewhere", async () => {
  const u = unifiedMapping({ ethLedger: "1000", ethVault: VAULT_B });
  const { b } = routingBridge({ [VAULT_A]: 1000, [VAULT_B]: 0 }, { mappings: { u } });
  assert.equal(await b.releaseVaultFor(redeemRec({ assetId: ASSET2 }), u, u.sources[USDC_KEY], 100n), VAULT_B);
  assert.deepEqual(b.reads, []);
});

test("a redemption a vault has already taken on stays with that vault", async () => {
  const { b, m } = routingBridge({ [VAULT_A]: 1000, [VAULT_B]: 0 }, { processed: { [VAULT_B]: true } });
  const rec = redeemRec({ vault: VAULT_B, ethPayoutAttempted: true });
  assert.equal(await b.releaseVaultFor(rec, m, m, 100n), VAULT_B);
});

test("handleRedemption routes by liquidity right before the release, and parks when nothing can pay", async () => {
  const { b, m } = routingBridge({ [VAULT_A]: 0, [VAULT_B]: 10 ** 9 });
  b.burnFinality = async () => ({ final: true, reason: "final" });
  const released = [];
  b.releaseRedemption = async (rec) => released.push(rec.vault);
  // 100 sats of an 8-precision asset over a 6-decimal token: 1 unit.
  const rec = redeemRec({ status: "awaiting_finality" });
  b.state.data.redemptions.r1 = rec;
  await b.handleRedemption(rec);
  assert.deepEqual(released, [VAULT_B]);
  assert.equal(rec.vault, VAULT_B);
  assert.equal(rec.status, "new");

  const { b: b2 } = routingBridge({ [VAULT_A]: 0, [VAULT_B]: 0, [VAULT_C]: 0 });
  b2.burnFinality = async () => ({ final: true, reason: "final" });
  b2.releaseRedemption = async () => assert.fail("nothing can pay it");
  const rec2 = redeemRec({ status: "awaiting_finality" });
  await b2.handleRedemption(rec2);
  assert.equal(rec2.status, "awaiting_liquidity");
  assert.match(rec2.waiting, /no watched vault holds 1 unreserved units/);
  assert.equal(rec2.vault, VAULT_A, "the provisional vault is the asset's own");
});

test("a single watched vault keeps the old behaviour and reads nothing", async () => {
  const { b, m } = routingBridge({});
  b.eth.vaultAddresses = [VAULT_A];
  assert.equal(await b.releaseVaultFor(redeemRec(), m, m, 100n), VAULT_A);
  assert.deepEqual(b.reads, []);
});

// ======================================== burns are final once in a block

/** A Sequentia node and wallet for burns: `txs[txid]` is
 *  { wallet: bool, confirmations, mempool: bool }. */
function burnSeq(txs) {
  const calls = [];
  const notFound = () => Object.assign(new Error("not found"), { code: -5 });
  return {
    calls,
    txs,
    async call(method, params) {
      calls.push([method, params]);
      const t = txs[params?.txid];
      if (method === "gettransaction") {
        if (!t?.wallet) throw notFound();
        return { txid: params.txid, confirmations: t.confirmations ?? 0 };
      }
      if (method === "abandontransaction") {
        if (t?.mempool || (t?.confirmations ?? 0) > 0) throw new Error("not eligible");
        return null;
      }
      throw new Error(`unexpected wallet call ${method}`);
    },
    async node(method, params) {
      calls.push([method, params]);
      if (method === "getmempoolentry") {
        if (txs[params.txid]?.mempool) return {};
        throw notFound();
      }
      if (method === "sendrawtransaction") {
        const txid = params.hexstring.replace("hex-", "");
        if (txs[txid]?.rejectAs) throw new Error(txs[txid].rejectAs);
        txs[txid] = { ...txs[txid], wallet: true, mempool: true, confirmations: 0 };
        return txid;
      }
      throw new Error(`unexpected node call ${method}`);
    },
  };
}

function burnBridge(txs = {}, { cfg = {} } = {}) {
  const seq = burnSeq(txs);
  const m = plainMapping({ mintedSats: "1000" });
  const b = bridge({ seq, mappings: { [USDC_KEY]: m }, cfg: { broadcastWaitMs: 0, ...cfg } });
  let n = 0;
  b.built = [];
  b.buildBurn = async () => {
    const txid = String(++n).repeat(64).slice(0, 64);
    b.built.push(txid);
    return { txid, hex: `hex-${txid}` };
  };
  const rec = { key: "r1", assetId: ASSET, sats: "100", status: "released", createdAt: new Date().toISOString() };
  b.state.data.redemptions.r1 = rec;
  return { b, m, rec, seq };
}

test("a burn seen in the mempool is not yet destroyed: kept, not counted, ledger untouched", async () => {
  const { b, m, rec } = burnBridge();
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(rec.status, "destroying");
  assert.equal(rec.destroyTxid, undefined);
  assert.ok(rec.burn?.hex, "the signed burn is kept until it confirms");
  assert.ok(rec.burn.broadcastAt);
  assert.match(rec.waiting, /waiting for it to confirm/);
  assert.equal(m.mintedSats, "1000");
  assert.equal(await b.burnedAtoms(ASSET), 0n);
});

test("a burn in a block settles the redemption and is counted as destroyed", async () => {
  const { b, m, rec, seq } = burnBridge();
  await b.destroyRedeemed(rec, m, "USDC");
  const txid = rec.burn.txid;
  seq.txs[txid] = { wallet: true, confirmations: 1, mempool: false };
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(rec.status, "done");
  assert.equal(rec.destroyTxid, txid);
  assert.ok(rec.destroyConfirmedAt);
  assert.equal(rec.burn, undefined);
  assert.equal(rec.waiting, undefined);
  assert.equal(m.mintedSats, "900");
  assert.equal(await b.burnedAtoms(ASSET), 100n);
  // Settling it again changes nothing.
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(m.mintedSats, "900");
});

test("destroyConfirmations raises the depth a burn needs", async () => {
  const { b, m, rec, seq } = burnBridge({}, { cfg: { destroyConfirmations: 3 } });
  await b.destroyRedeemed(rec, m, "USDC");
  seq.txs[rec.burn.txid] = { wallet: true, confirmations: 2, mempool: false };
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(rec.status, "destroying");
  seq.txs[rec.burn.txid].confirmations = 3;
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(rec.status, "done");
});

test("a burn evicted from the mempool before confirming is broadcast again, not settled", async () => {
  const { b, m, rec, seq } = burnBridge();
  await b.destroyRedeemed(rec, m, "USDC");
  const txid = rec.burn.txid;
  // Evicted: the wallet still knows it, unconfirmed, but the mempool does not.
  seq.txs[txid].mempool = false;
  seq.calls.length = 0;
  await b.destroyRedeemed(rec, m, "USDC");
  const sends = seq.calls.filter(([method]) => method === "sendrawtransaction");
  assert.deepEqual(sends, [["sendrawtransaction", { hexstring: `hex-${txid}` }]], "the same signed burn, not a new one");
  assert.equal(b.built.length, 1);
  assert.equal(rec.status, "destroying");
  assert.equal(rec.burn.rebroadcasts, 1);
  assert.ok(b.lines.some((l) => /had left the mempool unconfirmed; broadcast it again/.test(l)));
  assert.equal(await b.burnedAtoms(ASSET), 0n);
  seq.txs[txid].confirmations = 1;
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(rec.status, "done");
});

test("an evicted burn whose inputs went elsewhere is rebuilt from fresh coins", async () => {
  const { b, m, rec, seq } = burnBridge();
  await b.destroyRedeemed(rec, m, "USDC");
  const txid = rec.burn.txid;
  seq.txs[txid] = { wallet: true, confirmations: 0, mempool: false, rejectAs: "bad-txns-inputs-missingorspent" };
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(rec.status, "destroy_pending");
  assert.equal(rec.burn, undefined);
  assert.ok(seq.calls.some(([method, p]) => method === "abandontransaction" && p.txid === txid));
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(b.built.length, 2);
  assert.notEqual(rec.burn.txid, txid);
  assert.equal(m.mintedSats, "1000");
});

test("a burn displaced by a confirmed conflict is abandoned and rebuilt", async () => {
  const { b, m, rec, seq } = burnBridge();
  await b.destroyRedeemed(rec, m, "USDC");
  const txid = rec.burn.txid;
  seq.txs[txid] = { wallet: true, confirmations: -2, mempool: false };
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(rec.status, "destroy_pending");
  assert.match(rec.error, /displaced by a conflicting transaction/);
  assert.equal(rec.burn, undefined);
  assert.equal(rec.destroyTxid, undefined);
  assert.ok(seq.calls.some(([method, p]) => method === "abandontransaction" && p.txid === txid));
  assert.equal(m.mintedSats, "1000");
});

test("a node that cannot answer leaves the burn recorded and waiting", async () => {
  const { b, m, rec, seq } = burnBridge();
  await b.destroyRedeemed(rec, m, "USDC");
  const txid = rec.burn.txid;
  seq.call = async () => {
    throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
  };
  seq.node = async () => {
    throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
  };
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(rec.status, "destroying");
  assert.equal(rec.burn.txid, txid);
  assert.equal(rec.destroyTxid, undefined);
  await assert.rejects(() => b.burnTxState(txid), /connection refused/);
});

test("a burn stuck unconfirmed past unresolvedHours goes to the operator", async () => {
  const { b, m, rec } = burnBridge({}, { cfg: { unresolvedHours: 1 } });
  await b.destroyRedeemed(rec, m, "USDC");
  const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
  rec.burn.builtAt = twoHoursAgo;
  rec.burn.broadcastAt = twoHoursAgo;
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(rec.status, "destroy_manual");
  assert.match(rec.error, /has not confirmed in 2 h/);
});

test("a redemption settled before burns waited for a block is counted only once its burn confirms", async () => {
  const legacy = "ab".repeat(32);
  const { b, seq } = burnBridge();
  b.state.data.redemptions.r1 = { key: "r1", assetId: ASSET, sats: "100", status: "done", destroyTxid: legacy };
  b.state.data.solRedemptions = { s1: { key: "s1", assetId: ASSET, sats: "40", status: "done", destroyTxid: "cd".repeat(32), destroyConfirmedAt: "2026-01-01T00:00:00Z" } };
  // In the mempool still: not counted, said once.
  seq.txs[legacy] = { wallet: true, confirmations: 0, mempool: true };
  assert.equal(await b.burnedAtoms(ASSET), 40n);
  assert.equal(await b.burnedAtoms(ASSET), 40n);
  assert.equal(b.lines.filter((l) => /is not in a block; not counted as destroyed/.test(l)).length, 1);
  // Evicted and unknown to the wallet: still not counted.
  delete seq.txs[legacy];
  assert.equal(await b.burnedAtoms(ASSET), 40n);
  // Confirmed: counted, and remembered so the node is not asked again.
  seq.txs[legacy] = { wallet: true, confirmations: 4 };
  assert.equal(await b.burnedAtoms(ASSET), 140n);
  assert.ok(b.state.data.redemptions.r1.destroyConfirmedAt);
  seq.calls.length = 0;
  assert.equal(await b.burnedAtoms(ASSET), 140n);
  assert.equal(seq.calls.length, 0);
});

test("chain supply does not treat an unconfirmed burn as destroyed", async () => {
  const { b, seq } = burnBridge();
  const iss = "ee".repeat(32);
  const burn = "ab".repeat(32);
  b.state.data.redemptions.r1 = { key: "r1", assetId: ASSET, sats: "100", status: "done", destroyTxid: burn };
  seq.txs[burn] = { wallet: true, confirmations: 0, mempool: false };
  const call = seq.call;
  seq.call = async (method, params) => {
    if (method === "listissuances") return [{ txid: iss, vin: 0 }];
    if (method === "gettransaction" && params.txid === iss) return { hex: "00", confirmations: 10 };
    if (method === "decoderawtransaction") return { vin: [{ issuance: { assetamount: 0.00001 } }] };
    return call(method, params);
  };
  b.burnOnly = async () => null;
  assert.equal(await b.chainSupplyAtoms(ASSET), 1000n);
  seq.txs[burn].confirmations = 1;
  assert.equal(await b.chainSupplyAtoms(ASSET), 900n);
});
