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
import { Cctp } from "../lib/cctp.js";
import { reserveView } from "../../web/reserves.js";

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
  const overrides = [];
  const res = (table) => async (token, ...rest) => {
    calls.push(token);
    overrides.push(rest[0]);
    if (fail) throw fail;
    return BigInt(table[token.toLowerCase()] ?? 0);
  };
  return {
    calls,
    overrides,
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
  assert.deepEqual(await eth.vaultBacking(v, USDC), { balance: 100n, reserved: 35n, unreserved: 65n, blockTag: null });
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
  assert.deepEqual(await eth.vaultBacking(old, USDC), { balance: 40n, reserved: 0n, unreserved: 40n, blockTag: null });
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
  // The verdict agrees with the reconciliation: the queued release's units
  // are still in the supply, but no longer a liability the free escrow owes.
  assert.equal(row.chainSupplyAtoms, "1300");
  assert.equal(row.chainCirculatingAtoms, "1300");
  assert.equal(row.paidNotBurnedAtoms, "300");
  assert.equal(row.liabilityAtoms, "1000");
  assert.equal(row.backed, true);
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
      pending_pegouts: [{ amount_sbtc: 1.5 }, { amount: "0.5" }, { amount_sbtc: 4, released: true }, { amount: 0, released: false }],
    },
    1_000_000_000
  );
  assert.equal(row.earmarkedPegoutAtoms, "200000000");
  assert.equal(row.earmarkStatus, "reported");
  assert.equal(row.chainCirculatingAtoms, "300000000");
  assert.equal(row.backed, true);
});

test("an SBTC status without earmarks keeps the old figure and says it is unknown", async (t) => {
  const row = await sbtcRow(t, { reserve_btc: 1.01, bridge_sbtc_balance: 9 }, 1_000_000_000);
  assert.equal(row.earmarkedPegoutAtoms, null);
  assert.equal(row.earmarkStatus, "absent");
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
  assert.equal(row.escrowSource, "mixed", "one source read on its chain, one from the ledger");
});

test("payouts established on chain and not yet burned are not a shortfall", async () => {
  // 1000 in supply; the vault's free balance is 500 because 500 of
  // redemptions are queued, cancelled, owed, or paid and awaiting their burn.
  const b = invariantBridge({ mappings: { [USDC_KEY]: plainMapping({ precision: 6, mintedSats: "1000" }) }, supply: 1000, escrow: 500 });
  const r = (status, sats) => ({ assetId: ASSET, sats: String(sats), status });
  b.state.data.redemptions = { a: r("queued", 100), b: r("release_cancelled", 100), c: r("released", 100), d: r("destroying", 100) };
  b.state.data.solRedemptions = { f: r("destroy_pending", 100) };
  await b.checkInvariants();
  await b.checkInvariants();
  assert.deepEqual(b.state.data.halted, {});
  const row = b.invariantReport.assets[USDC_KEY];
  assert.equal(row.inFlight, "500");
  assert.equal(row.paidNotBurned, "500");
  assert.equal(row.liabilityAtoms, "500");
  assert.equal(row.circulating, "500");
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

test("a RebalancedIn is left to the CCTP pipeline only when it is a consolidation the bridge tracks", async () => {
  const usdc = ethers.getAddress(USDC);
  const events = [
    // The tracked consolidation of 70 arriving whole.
    ev("RebalancedIn", { token: usdc, amount: 70n, sourceDomain: 5n, sender: TREASURY_HEX }),
    // The operator moving 70 more from the same treasury by hand: nothing
    // tracks it, so nothing else will ever credit it.
    ev("RebalancedIn", { token: usdc, amount: 70n, sourceDomain: 5n, sender: TREASURY_HEX }),
    // Someone else's Solana transfer.
    ev("RebalancedIn", { token: usdc, amount: 30n, sourceDomain: 5n, sender: "0x" + "08".repeat(32) }),
  ];
  const { b, m, vault } = movementBridge(events);
  b.state.data.cctpTransfers = {
    "cctp-USDC-1": { id: "cctp-USDC-1", kind: "consolidate", vault: VAULT_A, toTokenKey: USDC_KEY, amount: "70", burn: { signature: "sig1" }, stage: "relaying" },
  };
  await b.indexEscrowMovements(vault, VAULT_A, 1, 10);
  assert.equal(m.sources[USDC_KEY].escrowedUnits, String(1000 + 70 + 30), "only the tracked consolidation is left alone");
  const ids = Object.keys(b.state.data.escrowMovements);
  const rows = Object.values(b.state.data.escrowMovements);
  assert.equal(rows[0].consolidation, "cctp-USDC-1");
  assert.match(rows[0].skipped, /CCTP consolidation cctp-USDC-1/);
  assert.equal(rows[1].applied, "70");
  assert.equal(rows[2].applied, "30");
  assert.equal(b.state.data.cctpTransfers["cctp-USDC-1"].rebalancedIn, ids[0]);
  // Read again: neither the match nor the credits happen twice.
  await b.indexEscrowMovements(vault, VAULT_A, 1, 10);
  assert.equal(m.sources[USDC_KEY].escrowedUnits, "1100");
});

test("a consolidation is matched by vault, token and the amount it burned less Circle's fee", async () => {
  const usdc = ethers.getAddress(USDC);
  const rec = (id, extra) => ({ id, kind: "consolidate", vault: VAULT_A, toTokenKey: USDC_KEY, burn: { signature: id }, stage: "attesting", ...extra });
  const { b, m, vault } = movementBridge([
    // Into another vault than the one the consolidation names: not it.
    ev("RebalancedIn", { token: usdc, amount: 1000n, sourceDomain: 5n, sender: TREASURY_HEX }),
    // The attested fee says 995 arrives; 990 is something else.
    ev("RebalancedIn", { token: usdc, amount: 990n, sourceDomain: 5n, sender: TREASURY_HEX }),
    ev("RebalancedIn", { token: usdc, amount: 995n, sourceDomain: 5n, sender: TREASURY_HEX }),
    // Not attested yet: within the fee its burn allowed (10 bps of 2000).
    ev("RebalancedIn", { token: usdc, amount: 1999n, sourceDomain: 5n, sender: TREASURY_HEX }),
  ]);
  b.cfg.cctpConsolidateMaxFeeBps = 10;
  b.state.data.cctpTransfers = {
    other: rec("other", { vault: VAULT_B, amount: "1000" }),
    fee: rec("fee", { amount: "1000", feeExecuted: "5", stage: "done" }),
    early: rec("early", { amount: "2000" }),
  };
  await b.indexEscrowMovements(vault, VAULT_A, 1, 10);
  const rows = Object.values(b.state.data.escrowMovements);
  assert.deepEqual(rows.map((r) => r.consolidation ?? null), [null, null, "fee", "early"]);
  assert.equal(m.sources[USDC_KEY].escrowedUnits, String(1000 + 1000 + 990));
  assert.equal(b.state.data.cctpTransfers.other.rebalancedIn, undefined);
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

/** The coin every fake burn spends, unless a test names others. */
const PARENT = "fa".repeat(32);

/** A Sequentia node and wallet for burns: `txs[txid]` is
 *  { wallet: bool, confirmations, mempool: bool, inputs, rejectAs }.
 *  `chain.spent` holds the outpoints ("txid:n") spent in a block, as the
 *  node's confirmed UTXO set (gettxout without the mempool) sees it. Set
 *  `failing` to a method name to make that call fail like an outage. */
function burnSeq(txs) {
  const calls = [];
  const notFound = () => Object.assign(new Error("not found"), { code: -5 });
  const seq = {
    calls,
    txs,
    chain: { spent: new Set() },
    failing: new Set(),
    async call(method, params) {
      calls.push([method, params]);
      if (seq.failing.has(method)) throw Object.assign(new Error(`${method}: connection refused`), { code: "ECONNREFUSED" });
      if (method === "decoderawtransaction") {
        const txid = params.hexstring.replace("hex-", "");
        return { txid, vin: txs[txid]?.inputs ?? [{ txid: PARENT, vout: 0 }] };
      }
      const t = txs[params?.txid];
      if (method === "gettransaction") {
        if (!t?.wallet) throw notFound();
        const confs = t.confirmations ?? 0;
        return {
          txid: params.txid,
          confirmations: confs,
          ...(confs > 0 ? { blockhash: t.blockhash ?? `block-${t.height ?? 100}`, blockheight: t.height ?? 100 } : {}),
        };
      }
      if (method === "abandontransaction") {
        if (t?.mempool || (t?.confirmations ?? 0) > 0) throw new Error("not eligible");
        return null;
      }
      throw new Error(`unexpected wallet call ${method}`);
    },
    async node(method, params) {
      calls.push([method, params]);
      if (seq.failing.has(method)) throw Object.assign(new Error(`${method}: connection refused`), { code: "ECONNREFUSED" });
      if (method === "getmempoolentry") {
        if (txs[params.txid]?.mempool) return {};
        throw notFound();
      }
      if (method === "gettxout") {
        assert.equal(params.include_mempool, false, "only the confirmed UTXO set decides");
        return seq.chain.spent.has(`${params.txid}:${params.n}`) ? null : { value: 1 };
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
  txs[PARENT] ??= { wallet: true, confirmations: 10 };
  return seq;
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

test("an evicted burn whose input was spent in a block by another transaction is rebuilt from fresh coins", async () => {
  const { b, m, rec, seq } = burnBridge();
  await b.destroyRedeemed(rec, m, "USDC");
  const txid = rec.burn.txid;
  seq.txs[txid] = { wallet: true, confirmations: 0, mempool: false, rejectAs: "bad-txns-inputs-missingorspent" };
  seq.chain.spent.add(`${PARENT}:0`);
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(rec.status, "destroy_pending");
  assert.match(rec.error, new RegExp(`input ${PARENT}:0 was spent in a block`));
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
  b.state.data.solRedemptions = {
    s1: { key: "s1", assetId: ASSET, sats: "40", status: "done", destroyTxid: "cd".repeat(32), destroyConfirmedAt: "2026-01-01T00:00:00Z", destroyFinalAt: "2026-01-01T01:00:00Z" },
  };
  // Made final before the depth was kept: checked once, then remembered.
  seq.txs["cd".repeat(32)] = { wallet: true, confirmations: 10 };
  // In the mempool still: not counted, said once.
  seq.txs[legacy] = { wallet: true, confirmations: 0, mempool: true };
  assert.equal(await b.burnedAtoms(ASSET), 40n);
  assert.equal(b.state.data.solRedemptions.s1.destroyFinalDepth, 10);
  assert.equal(await b.burnedAtoms(ASSET), 40n);
  assert.equal(b.lines.filter((l) => /is not in a block; not counted as destroyed/.test(l)).length, 1);
  // Evicted and unknown to the wallet: still not counted.
  delete seq.txs[legacy];
  assert.equal(await b.burnedAtoms(ASSET), 40n);
  // In a block: counted, and checked again until it is final.
  seq.txs[legacy] = { wallet: true, confirmations: 4 };
  assert.equal(await b.burnedAtoms(ASSET), 140n);
  assert.ok(b.state.data.redemptions.r1.destroyConfirmedAt);
  assert.equal(b.state.data.redemptions.r1.destroyDepth, 4);
  assert.equal(b.state.data.redemptions.r1.destroyFinalAt, undefined);
  seq.calls.length = 0;
  assert.equal(await b.burnedAtoms(ASSET), 140n);
  assert.equal(seq.calls.length, 1, "not final yet: asked again");
  // Final: remembered, so the node is not asked again.
  seq.txs[legacy].confirmations = 6;
  assert.equal(await b.burnedAtoms(ASSET), 140n);
  assert.ok(b.state.data.redemptions.r1.destroyFinalAt);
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

// ============================== one liability for the invariant and /api/por

/** The node wallet's balance of ASSET, as getbalances reports it. */
const walletSeq = (atoms) => ({
  call: async (method) => (method === "getbalances" ? { mine: { trusted: { [ASSET]: Number(atoms) / 1e8 } } } : null),
});

test("/api/por and the invariant share one liability: queued releases and unconfirmed burns are neither short nor unreconciled", async (t) => {
  // Users hold 1000. A release of 300 is queued on the vault (reserved), one
  // of 200 is paid with its burn still in the mempool, and one of 100 is
  // sent and not mined (the vault still holds it). All 600 returned units
  // sit in the node wallet. The vault holds 1400 with 300 reserved.
  const v = fakeVault(VAULT_A, { queued: { [USDC]: 300 } });
  const eth = fakeEth([{ address: VAULT_A, contract: v }], { [VAULT_A]: { [USDC]: 1400 } });
  const m = plainMapping({ precision: 6, mintedSats: "1600" });
  const b = bridge({ eth, mappings: { [USDC_KEY]: m } });
  b.state.data.redemptions = {
    q: { key: "q", assetId: ASSET, sats: "300", status: "queued" },
    d: { key: "d", assetId: ASSET, sats: "200", status: "destroying", burn: { txid: "ab".repeat(32), hex: "00" } },
    rl: { key: "rl", assetId: ASSET, sats: "100", status: "releasing" },
  };
  b.chainSupplyAtoms = async () => 1600n;
  const api = await listen({ ethChainId: CHAIN }, eth, walletSeq(600), b.state, b);
  t.after(api.close);
  const row = (await (await fetch(`${api.url}/api/por`)).json()).assets[0];
  assert.equal(row.escrowedAtoms, "1100");
  assert.equal(row.chainSupplyAtoms, "1600", "the raw supply is kept as the chain reports it");
  assert.equal(row.paidNotBurnedAtoms, "500");
  assert.equal(row.releasingAtoms, "100", "sent, not landed: still the vault's to back");
  assert.equal(row.liabilityAtoms, "1100");
  assert.equal(row.backed, true);
  assert.equal(row.reconciliation.returnedAtoms, "100");
  assert.equal(row.reconciliation.usersHoldAtoms, "1000");
  assert.equal(row.reconciliation.reconciles, true);

  await b.checkInvariants();
  await b.checkInvariants();
  const inv = b.invariantReport.assets[USDC_KEY];
  assert.equal(inv.liabilityAtoms, row.liabilityAtoms, "both judge by the same figure");
  assert.equal(inv.escrow, row.escrowedAtoms);
  assert.deepEqual(b.state.data.halted, {});
});

test("liabilityOf: chain supply less burn-only deductions less paid redemptions awaiting their burn", async () => {
  const m = plainMapping();
  const b = bridge({ mappings: { [USDC_KEY]: m } });
  b.state.data.redemptions = {
    a: { assetId: ASSET, sats: "10", status: "released" },
    b: { assetId: ASSET, sats: "20", status: "destroy_manual", payoutConfirmedAt: "2026-01-01T00:00:00Z" },
    c: { assetId: ASSET, sats: "40", status: "releasing" },
    d: { assetId: ASSET, sats: "80", status: "done" },
    e: { assetId: ASSET, sats: "160", status: "awaiting_finality" },
    f: { assetId: ASSET2, sats: "320", status: "released" },
  };
  const L = await b.liabilityOf(m, 1000n, { burnOnlyDeductAtoms: 5n });
  assert.equal(L.chainSupplyAtoms, 1000n);
  assert.equal(L.paidNotBurnedAtoms, 30n);
  assert.equal(L.manualAtoms, 20n);
  assert.equal(L.releasingAtoms, 40n);
  assert.equal(L.liabilityAtoms, 1000n - 5n - 30n);
  assert.deepEqual([...L.paid].map((r) => r.sats), ["10", "20"]);
});

// ===================== a release in flight is not proof that backing has left

test("an unconfirmed release does not hide an existing deficit", async () => {
  // The vault was drained by 200 while a release of 300 is only sent. Before,
  // the release was allowed for as if paid and the deficit read as covered.
  const b = invariantBridge({ mappings: { [USDC_KEY]: plainMapping({ precision: 6, mintedSats: "1000" }) }, supply: 1000, escrow: 800 });
  b.state.data.redemptions = { r: { key: "r", assetId: ASSET, sats: "300", status: "releasing" } };
  await b.checkInvariants();
  await b.checkInvariants();
  const row = b.invariantReport.assets[USDC_KEY];
  assert.equal(row.releasing, "300");
  assert.equal(row.paidNotBurned, "0");
  assert.equal(row.liabilityAtoms, "1000");
  assert.equal(b.state.data.halted[ASSET]?.scope, "mint");
});

test("a release counts as paid once the chain shows it, before the daemon has recorded it", async () => {
  const b = invariantBridge({ mappings: { [USDC_KEY]: plainMapping({ precision: 6, mintedSats: "1000" }) }, supply: 1000, escrow: 700 });
  const asked = [];
  b.eth.vaultFor = (address) => ({
    processedRedemptions: async (id) => {
      asked.push([address, id]);
      return id === "0xpaid";
    },
  });
  b.state.data.redemptions = {
    eth: { key: "eth", assetId: ASSET, sats: "200", status: "releasing", redemptionId: "0xpaid", vault: VAULT_B },
    sol: { key: "sol", assetId: ASSET, sats: "100", status: "releasing", release: { signature: "sig-landed" } },
  };
  b.sol = {
    signatureStatus: async (sig) =>
      sig === "sig-landed" ? { confirmationStatus: "finalized", err: null } : sig === "sig-confirmed" ? { confirmationStatus: "confirmed", err: null } : null,
  };
  await b.checkInvariants();
  await b.checkInvariants();
  assert.deepEqual(asked[0], [VAULT_B, "0xpaid"], "asked of the vault that pays it");
  assert.equal(b.invariantReport.assets[USDC_KEY].paidNotBurned, "300");
  assert.deepEqual(b.state.data.halted, {});

  // Confirmed but not finalized: the finalized balance still holds it.
  b.state.data.redemptions.sol.release.signature = "sig-confirmed";
  assert.equal((await b.liabilityOf(b.state.data.mappings[USDC_KEY], 1000n)).releasingAtoms, 100n);
  // Not shown, or not readable: still the vault's to back.
  b.sol.signatureStatus = async () => {
    throw new Error("429");
  };
  b.state.data.redemptions.eth.redemptionId = "0xnot-yet";
  const L = await b.liabilityOf(b.state.data.mappings[USDC_KEY], 1000n);
  assert.equal(L.paidNotBurnedAtoms, 0n);
  assert.equal(L.releasingAtoms, 300n);
});

// ======================================= mappings sharing one custody pool

test("two assets that each pass against one shared vault pool but together exceed it halt", async () => {
  // Both draw on every watched vault's USDC: 100 units. Each owes 100 and
  // passes alone; together they owe 200. One is at precision 8, one at 6.
  const b = invariantBridge({
    mappings: {
      one: plainMapping({ precision: 8, mintedSats: "10000" }),
      two: plainMapping({ assetId: ASSET2, precision: 6, mintedSats: "100" }),
    },
    supply: (assetId) => (assetId === ASSET ? 10000 : 100),
    escrow: 100,
  });
  await b.checkInvariants();
  assert.equal(b.invariantReport.assets.one.escrow, "10000", "one passes alone");
  assert.equal(b.invariantReport.assets.two.escrow, "100", "two passes alone");
  assert.deepEqual(b.invariantReport.pools, [
    { ids: ["one", "two"], pools: [`${CHAIN}:${USDC}`], decimals: 8, liability: "20000", backing: "10000", short: true },
  ]);
  assert.equal(b.invariantReport.assets.one.sharedPool.short, true);
  await b.checkInvariants();
  assert.match(b.state.data.halted[ASSET]?.reason ?? "", /together owe 20000 against 10000/);
  assert.equal(b.state.data.halted[ASSET2]?.scope, "mint");
});

test("assets sharing a pool that together fit it are not halted", async () => {
  const b = invariantBridge({
    mappings: { one: plainMapping({ precision: 6, mintedSats: "40" }), two: plainMapping({ assetId: ASSET2, precision: 6, mintedSats: "60" }) },
    supply: (assetId) => (assetId === ASSET ? 40 : 60),
    escrow: 100,
  });
  await b.checkInvariants();
  await b.checkInvariants();
  assert.equal(b.invariantReport.pools[0].short, false);
  assert.deepEqual(b.state.data.halted, {});
});

test("a unified asset joins the pools of all its sources into one group", async () => {
  // An old ordinary USDC mapping owes 100 from the vaults; the unified asset
  // owes 200 from the vaults (150) and the Solana leg (100). Alone each
  // fits; together 300 against 250 does not.
  const sol = { treasury: { address: "Treasury1111111111111111111111111111111111" }, ensureCluster: async () => {}, escrowBalance: async () => 100n };
  const u = unifiedMapping();
  u.mintedSats = "200";
  const b = invariantBridge({
    mappings: { old: plainMapping({ precision: 6, mintedSats: "100" }), u },
    supply: (assetId) => (assetId === ASSET ? 100 : 200),
    escrow: 150,
    sol,
    cfg: { solChainLabel: SOL_LABEL },
  });
  await b.checkInvariants();
  const [g] = b.invariantReport.pools;
  assert.deepEqual(g.ids, ["old", "u"]);
  assert.deepEqual(g.pools, [`${CHAIN}:${USDC}`, `${SOL_LABEL}:${SOL_MINT}`].sort());
  assert.equal(g.liability, "300");
  assert.equal(g.backing, "250");
  await b.checkInvariants();
  assert.equal(b.state.data.halted[ASSET]?.scope, "mint");
  assert.equal(b.state.data.halted[ASSET2]?.scope, "mint");
});

test("a shared pool with an asset that could not be measured is not judged", async () => {
  const b = invariantBridge({
    mappings: { one: plainMapping({ precision: 6, mintedSats: "100" }), two: plainMapping({ assetId: ASSET2, precision: 6, mintedSats: "100" }) },
    supply: (assetId) => {
      if (assetId === ASSET2) throw new Error("indexer down");
      return 100;
    },
    escrow: 100,
  });
  b.chainSupplyAtoms = async (assetId) => {
    if (assetId === ASSET2) throw new Error("indexer down");
    return 100n;
  };
  await b.checkInvariants();
  await b.checkInvariants();
  assert.equal(b.invariantReport.pools[0].short, null);
  assert.deepEqual(b.state.data.halted, {});
});

test("/api/por reports a shared pool's combined verdict on every asset in it, even when one is asked for", async (t) => {
  const v = fakeVault(VAULT_A);
  const eth = fakeEth([{ address: VAULT_A, contract: v }], { [VAULT_A]: { [USDC]: 100 } });
  const b = bridge({
    eth,
    mappings: { one: plainMapping({ precision: 6, mintedSats: "100" }), two: plainMapping({ assetId: ASSET2, precision: 6, mintedSats: "100" }) },
  });
  b.chainSupplyAtoms = async () => 100n;
  const api = await listen({ ethChainId: CHAIN }, eth, walletSeq(0), b.state, b);
  t.after(api.close);
  const all = (await (await fetch(`${api.url}/api/por`)).json()).assets;
  assert.equal(all.length, 2);
  for (const row of all) {
    assert.equal(row.liabilityAtoms, "100");
    assert.equal(row.escrowedAtoms, "100", "alone, each looks covered");
    assert.equal(row.backed, false, "together they are not");
    assert.deepEqual(row.sharedPool, { pools: [`${CHAIN}:${USDC}`], assets: [ASSET, ASSET2], decimals: 6, liability: "200", backing: "100", backed: false });
  }
  const one = (await (await fetch(`${api.url}/api/por?asset=${ASSET2}`)).json()).assets;
  assert.equal(one.length, 1);
  assert.equal(one[0].assetId, ASSET2);
  assert.equal(one[0].backed, false);
  assert.deepEqual(one[0].sharedPool.assets, [ASSET, ASSET2]);
});

// ===================================== paid-not-burned outlives the burn's state

test("a paid redemption whose burn went to the operator stays allowed for, and is reported apart", async () => {
  const b = invariantBridge({ mappings: { [USDC_KEY]: plainMapping({ precision: 6, mintedSats: "1000" }) }, supply: 1000, escrow: 850 });
  b.state.data.redemptions = {
    stuck: { key: "stuck", assetId: ASSET, sats: "100", status: "destroy_manual", payoutConfirmedAt: "2026-01-01T00:00:00Z" },
    // Parked by an older daemon that never recorded the burn: the state is
    // only entered after a payout.
    legacy: { key: "legacy", assetId: ASSET, sats: "50", status: "destroy_manual", pendingDestroy: true },
  };
  await b.checkInvariants();
  await b.checkInvariants();
  const row = b.invariantReport.assets[USDC_KEY];
  assert.equal(row.paidNotBurned, "150");
  assert.equal(row.paidNotBurnedManual, "150");
  assert.deepEqual(b.state.data.halted, {}, "no false insolvency halt");
});

test("the payout is recorded apart from the burn, and survives the burn being parked", async () => {
  const { b, m, rec } = burnBridge({}, { cfg: { unresolvedHours: 1 } });
  assert.equal(rec.payoutConfirmedAt, undefined);
  await b.destroyRedeemed(rec, m, "USDC");
  assert.ok(rec.payoutConfirmedAt, "a burn only ever follows a payout");
  const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
  rec.burn.builtAt = twoHoursAgo;
  rec.burn.broadcastAt = twoHoursAgo;
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(rec.status, "destroy_manual");
  assert.equal(b.payoutEstablished(rec), true);
  assert.equal((await b.liabilityOf(m, 1000n)).manualAtoms, 100n);

  // Set where the vault's outcome is applied, too; a discarded release was
  // never paid and is not.
  const paid = { key: "p", assetId: ASSET, amountUnits: "1", tokenKey: USDC_KEY };
  b.applyReleaseOutcome(paid, { queued: 1_900_000_000 }, "p", m);
  assert.ok(paid.payoutConfirmedAt);
  const dropped = { key: "x", assetId: ASSET };
  b.applyReleaseOutcome(dropped, { discarded: true }, "x", m);
  assert.equal(dropped.payoutConfirmedAt, undefined);
  assert.equal(b.payoutEstablished(dropped), false);
});

test("/api/por counts a paid redemption parked for the operator as paid, not as returning", async (t) => {
  const v = fakeVault(VAULT_A);
  const eth = fakeEth([{ address: VAULT_A, contract: v }], { [VAULT_A]: { [USDC]: 1000 } });
  const b = bridge({ eth, mappings: { [USDC_KEY]: plainMapping({ precision: 6, mintedSats: "1100" }) } });
  b.state.data.redemptions.s = { key: "s", assetId: ASSET, sats: "100", status: "destroy_manual", payoutConfirmedAt: "2026-01-01T00:00:00Z" };
  b.chainSupplyAtoms = async () => 1100n;
  const api = await listen({ ethChainId: CHAIN }, eth, walletSeq(100), b.state, b);
  t.after(api.close);
  const row = (await (await fetch(`${api.url}/api/por`)).json()).assets[0];
  assert.equal(row.paidNotBurnedManualAtoms, "100");
  assert.equal(row.liabilityAtoms, "1000");
  assert.equal(row.backed, true);
  assert.equal(row.reconciliation.reconciles, true);
});

// ============================================ provenance of the backing figure

test("a backing read entirely from ledgers is reported as such, never as chain", async () => {
  const m = {
    tokenKey: "unified:USDC",
    unified: true,
    assetId: ASSET2,
    symbol: "USDC",
    precision: 6,
    mintedSats: "500",
    sources: { "base:usdc": { tokenKey: "base:usdc", chainId: "base", token: "usdc", decimals: 6, escrowedUnits: "400" } },
  };
  const b = invariantBridge({ mappings: { u: m }, supply: 500, escrow: 0 });
  await b.checkInvariants();
  const row = b.invariantReport.assets.u;
  assert.equal(row.escrowSource, "ledger");
  assert.deepEqual(row.escrowSources["base:usdc"], { units: "400", from: "ledger" });
  assert.match(b.lines.find((l) => /invariant escrow failed once/.test(l)), /exceeds backing \(ledger\) 400/);
});

test("haltOnUnreadableEscrow refuses a ledger in place of a chain it cannot read", async () => {
  const m = unifiedMapping({ ethLedger: "100", solLedger: "400" });
  m.mintedSats = "500";
  const b = invariantBridge({ mappings: { u: m }, supply: 500, escrow: 100, cfg: { haltOnUnreadableEscrow: true } });
  await b.checkInvariants();
  const row = b.invariantReport.assets.u;
  assert.equal(row.escrow, undefined, "no figure built from the ledger");
  assert.match(row.escrowError, /no connection to solana-devnet.*haltOnUnreadableEscrow does not accept its ledger/);
  await b.checkInvariants();
  assert.match(b.state.data.halted[ASSET2]?.reason ?? "", /on-chain backing could not be read/);
});

// ============ a signed burn is kept until a conflicting spend is in a block

/** A recorded burn that left the mempool and is refused on re-broadcast
 *  because its input is not spendable by it. */
async function refusedBurn(reason = "bad-txns-inputs-missingorspent") {
  const ctx = burnBridge();
  await ctx.b.destroyRedeemed(ctx.rec, ctx.m, "USDC");
  const txid = ctx.rec.burn.txid;
  ctx.seq.txs[txid] = { wallet: true, confirmations: 0, mempool: false, rejectAs: reason };
  ctx.seq.calls.length = 0;
  return { ...ctx, txid };
}

const abandoned = (seq) => seq.calls.filter(([method]) => method === "abandontransaction");

function assertKept(ctx, why) {
  assert.equal(ctx.rec.status, "destroying");
  assert.equal(ctx.rec.burn?.txid, ctx.txid, "the original signed burn is kept");
  assert.equal(ctx.b.built.length, 1, "no replacement is built");
  assert.deepEqual(abandoned(ctx.seq), [], "nor is the original abandoned");
  assert.match(ctx.rec.error, why);
}

test("inputs spent only by a transaction in the mempool do not make a burn rebuildable", async () => {
  // The confirmed UTXO set still holds the input: whatever spent it is
  // unconfirmed, and can be evicted, letting the original burn land.
  const ctx = await refusedBurn();
  await ctx.b.destroyRedeemed(ctx.rec, ctx.m, "USDC");
  assertKept(ctx, /no conflicting spend is in a block/);
  await ctx.b.destroyRedeemed(ctx.rec, ctx.m, "USDC");
  assertKept(ctx, /no conflicting spend is in a block/);
});

test("an input whose own transaction is not in a block is not proof of a conflict", async () => {
  const ctx = await refusedBurn("missing-inputs");
  ctx.seq.chain.spent.add(`${PARENT}:0`);
  ctx.seq.txs[PARENT] = { wallet: true, confirmations: 0, mempool: false };
  await ctx.b.destroyRedeemed(ctx.rec, ctx.m, "USDC");
  assertKept(ctx, /no conflicting spend is in a block/);
});

test("a node that cannot answer about the inputs leaves the burn as it is", async () => {
  for (const method of ["decoderawtransaction", "gettxout"]) {
    const ctx = await refusedBurn();
    ctx.seq.chain.spent.add(`${PARENT}:0`);
    ctx.seq.failing.add(method);
    await ctx.b.destroyRedeemed(ctx.rec, ctx.m, "USDC");
    assertKept(ctx, /inputs could not be checked: .*connection refused/);
  }
});

test("a burn that lands while its inputs are examined is never taken for displaced", async () => {
  const ctx = await refusedBurn();
  ctx.seq.chain.spent.add(`${PARENT}:0`);
  const node = ctx.seq.node;
  ctx.seq.node = async (method, params) => {
    // The burn confirms between the refusal and the UTXO lookup: the input
    // is gone because the burn itself spent it.
    if (method === "gettxout") ctx.seq.txs[ctx.txid] = { wallet: true, confirmations: 1 };
    return node(method, params);
  };
  await ctx.b.destroyRedeemed(ctx.rec, ctx.m, "USDC");
  assert.equal(ctx.b.built.length, 1);
  assert.deepEqual(abandoned(ctx.seq), []);
  assert.equal(ctx.rec.burn.txid, ctx.txid);
  await ctx.b.destroyRedeemed(ctx.rec, ctx.m, "USDC");
  assert.equal(ctx.rec.status, "done");
  assert.equal(ctx.rec.destroyTxid, ctx.txid);
});

test("a re-broadcast the node accepts is never abandoned or rebuilt for not showing up at once", async () => {
  const ctx = burnBridge();
  await ctx.b.destroyRedeemed(ctx.rec, ctx.m, "USDC");
  const txid = ctx.rec.burn.txid;
  ctx.seq.txs[txid].mempool = false;
  const node = ctx.seq.node;
  ctx.seq.node = async (method, params) => (method === "sendrawtransaction" ? txid : node(method, params));
  ctx.seq.calls.length = 0;
  await ctx.b.destroyRedeemed(ctx.rec, ctx.m, "USDC");
  assertKept({ ...ctx, txid }, /was broadcast but is not visible on the node yet; kept/);
});

test("a visibility check that fails is an unknown, not an absence", async () => {
  const ctx = burnBridge();
  await ctx.b.destroyRedeemed(ctx.rec, ctx.m, "USDC");
  const txid = ctx.rec.burn.txid;
  ctx.seq.failing.add("getmempoolentry");
  ctx.seq.calls.length = 0;
  await ctx.b.destroyRedeemed(ctx.rec, ctx.m, "USDC");
  assertKept({ ...ctx, txid }, /its visibility could not be checked; kept/);
});

// ========================= settled burns are watched until they are final

/** A burn settled one block deep, in block `block-a` at height 120. */
async function settledBurn(cfg = {}) {
  const ctx = burnBridge({}, { cfg });
  await ctx.b.destroyRedeemed(ctx.rec, ctx.m, "USDC");
  const txid = ctx.rec.burn.txid;
  const hex = ctx.rec.burn.hex;
  ctx.seq.txs[txid] = { wallet: true, confirmations: Number(cfg.destroyConfirmations ?? 1), mempool: false, blockhash: "block-a", height: 120 };
  await ctx.b.destroyRedeemed(ctx.rec, ctx.m, "USDC");
  assert.equal(ctx.rec.status, "done");
  return { ...ctx, txid, hex };
}

test("a settled burn records its block, height and depth, and keeps its signed bytes until final", async () => {
  const { b, rec, seq, txid, hex } = await settledBurn();
  assert.equal(rec.destroyBlockHash, "block-a");
  assert.equal(rec.destroyBlockHeight, 120);
  assert.equal(rec.destroyDepth, 1);
  assert.deepEqual(rec.destroyRecovery, { txid, hex });
  assert.equal(rec.destroyFinalAt, undefined);
  seq.txs[txid].confirmations = 5;
  await b.reverifyBurns();
  assert.equal(rec.destroyDepth, 5);
  assert.ok(rec.destroyRecovery, "five blocks are not final");
  seq.txs[txid].confirmations = 6;
  await b.reverifyBurns();
  assert.ok(rec.destroyFinalAt);
  assert.equal(rec.destroyRecovery, undefined);
  // Final: never asked about again.
  seq.calls.length = 0;
  await b.reverifyBurns();
  assert.equal(await b.burnedAtoms(ASSET), 100n);
  assert.equal(seq.calls.length, 0);
});

test("a one-block reorg re-opens the redemption and broadcasts the same burn again", async () => {
  const { b, m, rec, seq, txid, hex } = await settledBurn();
  assert.equal(m.mintedSats, "900");
  // Reorged out: back to nowhere (evicted with its block).
  seq.txs[txid] = { wallet: true, confirmations: 0, mempool: false };
  assert.equal(await b.burnedAtoms(ASSET), 0n, "no longer counted as destroyed");
  await b.reverifyBurns();
  assert.equal(rec.status, "destroying");
  assert.equal(rec.destroyTxid, undefined);
  assert.equal(rec.destroyBlockHash, undefined);
  assert.equal(rec.destroyReopened, 1);
  assert.equal(m.mintedSats, "1000", "its supply is back in the ledger");
  assert.deepEqual({ txid: rec.burn.txid, hex: rec.burn.hex }, { txid, hex });
  assert.ok(b.payoutEstablished(rec), "still paid, still allowed for");
  seq.calls.length = 0;
  await b.destroyRedeemed(rec, m, "USDC");
  assert.deepEqual(seq.calls.filter(([method]) => method === "sendrawtransaction"), [["sendrawtransaction", { hexstring: hex }]]);
  assert.equal(b.built.length, 1, "the same transaction, not a new one");
  // Mined again, in another block.
  seq.txs[txid] = { wallet: true, confirmations: 1, mempool: false, blockhash: "block-b", height: 121 };
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(rec.status, "done");
  assert.equal(rec.destroyBlockHash, "block-b");
  assert.equal(m.mintedSats, "900");
});

test("a settled burn displaced by a confirmed conflict is re-opened and rebuilt", async () => {
  const { b, m, rec, seq, txid } = await settledBurn();
  seq.txs[txid] = { wallet: true, confirmations: -1, mempool: false };
  await b.reverifyBurns();
  assert.equal(rec.status, "destroying");
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(rec.status, "destroy_pending");
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(b.built.length, 2);
  assert.equal(m.mintedSats, "1000");
});

test("raising destroyConfirmations re-opens a shallower settlement and settles it again at the new depth", async () => {
  const { b, m, rec, seq, txid } = await settledBurn();
  b.cfg.destroyConfirmations = 3;
  seq.txs[txid].confirmations = 2;
  await b.reverifyBurns();
  assert.equal(rec.status, "destroying");
  assert.match(rec.waiting, /is 2 deep, short of the 3 now required/);
  assert.equal(m.mintedSats, "1000");
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(rec.status, "destroying", "still waiting for the new depth");
  seq.txs[txid].confirmations = 3;
  await b.destroyRedeemed(rec, m, "USDC");
  assert.equal(rec.status, "done");
  assert.equal(rec.destroyDepth, 3);
  assert.equal(m.mintedSats, "900");
  assert.equal(b.built.length, 1);
});

test("destroyFinalConfirmations sets when a settled burn is final, never below destroyConfirmations", async () => {
  const { b, rec, seq, txid } = await settledBurn({ destroyFinalConfirmations: 2 });
  seq.txs[txid].confirmations = 2;
  await b.reverifyBurns();
  assert.ok(rec.destroyFinalAt);
  b.cfg = { ...b.cfg, destroyConfirmations: 4, destroyFinalConfirmations: 2 };
  assert.deepEqual(b.burnDepths(), { settle: 4, final: 4 });
});

test("a settled burn without its signed bytes that leaves the chain goes to the operator, still allowed for", async () => {
  const legacy = "ab".repeat(32);
  const { b, m, seq } = burnBridge();
  m.mintedSats = "900";
  const rec = { key: "old", assetId: ASSET, sats: "100", status: "done", destroyTxid: legacy, destroyConfirmedAt: "2026-01-01T00:00:00Z" };
  b.state.data.redemptions = { old: rec };
  // Still in a block though shallow: left to deepen.
  seq.txs[legacy] = { wallet: true, confirmations: 2 };
  await b.reverifyBurns();
  assert.equal(rec.status, "done");
  // Gone from the chain: nothing to broadcast again.
  seq.txs[legacy] = { wallet: true, confirmations: 0 };
  await b.reverifyBurns();
  assert.equal(rec.status, "destroy_manual");
  assert.equal(rec.reorgedDestroyTxid, legacy);
  assert.match(rec.error, /no longer in a block after it was counted, and its signed transaction was not kept/);
  assert.equal(m.mintedSats, "1000");
  assert.equal(b.payoutEstablished(rec), true);
});

test("a node that cannot be asked leaves a settled burn as it is", async () => {
  const { b, m, rec, seq } = await settledBurn();
  seq.failing.add("gettransaction");
  await b.reverifyBurns();
  assert.equal(rec.status, "done");
  assert.equal(m.mintedSats, "900");
  assert.ok(b.lines.some((l) => /could not check burn/.test(l)));
});

// ========================= refunds set aside on a vault are not owed twice

test("/api/por does not count a refund the vault has queued or cancelled as owed as well", async (t) => {
  // Users hold 1000. Refunds of 200 (queued) and 50 (cancelled) are set
  // aside on the vault, and left out of its free balance; a refund of 30 is
  // still to be sent and sits in the free balance.
  const v = fakeVault(VAULT_A, { queued: { [USDC]: 200 }, cancelled: { [USDC]: 50 } });
  const eth = fakeEth([{ address: VAULT_A, contract: v }], { [VAULT_A]: { [USDC]: 1280 } });
  const b = bridge({ eth, mappings: { [USDC_KEY]: plainMapping({ precision: 6, mintedSats: "1000" }) } });
  b.state.data.deposits = {
    q: { assetId: ASSET, sats: "200", status: "refund_queued" },
    c: { assetId: ASSET, sats: "50", status: "refund_cancelled" },
    p: { assetId: ASSET, sats: "30", status: "refund_pending" },
  };
  b.chainSupplyAtoms = async () => 1000n;
  const api = await listen({ ethChainId: CHAIN }, eth, walletSeq(0), b.state, b);
  t.after(api.close);
  const row = (await (await fetch(`${api.url}/api/por`)).json()).assets[0];
  assert.equal(row.escrowedAtoms, "1030");
  const r = row.reconciliation;
  assert.equal(r.reservedRefundAtoms, "250");
  assert.equal(r.owedAtoms, "30");
  assert.equal(r.unreconciledAtoms, "0");
  assert.equal(r.reconciles, true);
  assert.equal(row.backed, true);
});

// ================================== OFT receivers' operator liquidity arrivals

const OFT_RECEIVER = "0x" + "0f".repeat(20);

test("RebalancedIn from a configured OFT receiver credits the source's escrow, once", async () => {
  const usdc = ethers.getAddress(USDC);
  const oftEvents = [
    ev("RebalancedIn", { token: usdc, amount: 250n, sourceDomain: 30168n, sender: "0x" + "12".repeat(32) }, { block: 6 }),
    // A LayerZero sender that happens to look like the treasury on domain 5
    // is still not a CCTP consolidation.
    ev("RebalancedIn", { token: usdc, amount: 70n, sourceDomain: 5n, sender: TREASURY_HEX }, { block: 7 }),
  ];
  const { b, m } = movementBridge([]);
  b.state.data.cctpTransfers = {
    c: { id: "c", kind: "consolidate", vault: OFT_RECEIVER, toTokenKey: USDC_KEY, amount: "70", burn: { signature: "s" } },
  };
  b.cfg = { ...b.cfg, ethFinality: "confirmations", ethConfirmations: 0, oftReceivers: [OFT_RECEIVER], oftStartBlock: 1 };
  b.eth.provider = { getBlockNumber: async () => 10 };
  b.state.data.lastEthBlock = 0;
  b._lastGapCheck = Date.now();
  const ranges = [];
  b.oftContract = () => ({
    filters: { OftUnrecognized: () => ({ name: "OftUnrecognized" }), RebalancedIn: () => ({ name: "RebalancedIn" }) },
    queryFilter: async (filter, from, to) => {
      if (filter.name !== "RebalancedIn") return [];
      ranges.push([from, to]);
      return oftEvents.filter((e) => e.blockNumber >= from && e.blockNumber <= to);
    },
  });
  await b.processDeposits();
  assert.deepEqual(ranges, [[1, 10]], "read on the receiver's own cursor");
  assert.equal(m.sources[USDC_KEY].escrowedUnits, String(1000 + 250 + 70));
  const rows = Object.values(b.state.data.escrowMovements);
  assert.deepEqual(rows.map((r) => [r.receiver, r.event, r.applied]), [[OFT_RECEIVER, "RebalancedIn", "250"], [OFT_RECEIVER, "RebalancedIn", "70"]]);
  assert.equal(b.state.data.cctpTransfers.c.rebalancedIn, undefined);
  // The receiver's cursor is reset (a rescan after a crash): nothing twice.
  b.state.data.oftLastBlocks[OFT_RECEIVER] = 0;
  await b.processDeposits();
  assert.equal(m.sources[USDC_KEY].escrowedUnits, "1320");
  assert.equal(Object.keys(b.state.data.escrowMovements).length, 2);
});

// ================ Solana releases paid from a vault through CCTP are commitments

test("a Solana release paid from a vault through CCTP counts against that vault's free balance", async () => {
  const { b, m } = routingBridge({ [VAULT_A]: 150, [VAULT_B]: 150 });
  b.state.data.solRedemptions.s1 = {
    status: "releasing",
    viaCctp: true,
    payVault: ethers.getAddress(VAULT_A),
    payTokenKey: USDC_KEY,
    tokenKey: SOL_KEY,
    amountUnits: "100",
  };
  assert.equal(b.vaultCommitments(VAULT_A, USDC_KEY), 100n);
  assert.equal(await b.releaseVaultFor(redeemRec(), m, m, 100n), VAULT_B);
});

test("a CCTP-paid Solana release that names no vault is a commitment of the primary vault", async () => {
  const { b, m } = routingBridge({ [VAULT_A]: 150, [VAULT_B]: 150 }, { cfg: { vaultAddress: VAULT_A } });
  b.state.data.solRedemptions.s1 = { status: "new", viaCctp: true, payTokenKey: USDC_KEY, tokenKey: SOL_KEY, amountUnits: "100" };
  assert.equal(await b.releaseVaultFor(redeemRec(), m, m, 100n), VAULT_B);
});

test("a release paid from the Solana treasury, or one already settled, is no vault's commitment", async () => {
  const { b, m } = routingBridge({ [VAULT_A]: 150, [VAULT_B]: 150 });
  b.state.data.solRedemptions = {
    treasury: { status: "releasing", tokenKey: SOL_KEY, amountUnits: "100" },
    settled: { status: "released", viaCctp: true, payVault: VAULT_A, payTokenKey: USDC_KEY, tokenKey: USDC_KEY, amountUnits: "100" },
    otherToken: { status: "releasing", viaCctp: true, payVault: VAULT_A, payTokenKey: ETH_KEY, amountUnits: "100" },
  };
  assert.equal(b.vaultCommitments(VAULT_A, USDC_KEY), 0n);
  assert.equal(await b.releaseVaultFor(redeemRec(), m, m, 100n), VAULT_A);
});

// ======================= SBTC earmarks: malformed is unknown, never zero

test("a malformed SBTC earmark makes the verdict unknown instead of reading as nothing earmarked", async (t) => {
  const cases = [
    ["a boolean total", { earmarked_pegout_sbtc: true }, /earmarked_pegout_sbtc is not an amount \(true\)/],
    ["a negative total", { earmarked_pegout_sbtc: -1 }, /earmarked_pegout_sbtc is not an amount \(-1\)/],
    ["a non-numeric total", { earmarked_pegout_sbtc: "lots" }, /not an amount \("lots"\)/],
    ["a null total", { earmarked_pegout_sbtc: null }, /not an amount \(null\)/],
    ["more than 8 places", { earmarked_pegout_sbtc: "0.000000001" }, /not an amount/],
    ["a list that is not one", { pending_pegouts: "none" }, /pending_pegouts is not a list/],
    ["a null entry", { pending_pegouts: [null] }, /pending_pegouts\[0\] is not an entry/],
    ["an entry without an amount", { pending_pegouts: [{ amount_sbtc: 1 }, { id: "x" }] }, /pending_pegouts\[1\] has no amount/],
    ["a negative entry", { pending_pegouts: [{ amount: -0.5 }] }, /pending_pegouts\[0\] has an amount that is not one/],
    ["a boolean entry", { pending_pegouts: [{ amount: true }] }, /has an amount that is not one \(true\)/],
    ["a released flag that is not a flag", { pending_pegouts: [{ amount: 1, released: "yes" }] }, /released is not true or false/],
  ];
  for (const [name, status, why] of cases) {
    const row = await sbtcRow(t, { reserve_btc: 100, bridge_sbtc_balance: 9, ...status }, 1_000_000_000);
    assert.equal(row.earmarkStatus, "invalid", name);
    assert.match(row.earmarkError, why, name);
    assert.equal(row.earmarkedPegoutAtoms, null, name);
    assert.equal(row.issuerHeldAtoms, null, name);
    assert.equal(row.chainCirculatingAtoms, null, name);
    assert.equal(row.backed, null, `${name}: never backed: true`);
    assert.match(row.chainSupplyError, /earmarks are malformed/, name);
  }
});

test("SBTC amounts are read as exact satoshis, from decimal strings or JSON numbers", async (t) => {
  // 0.1 + 0.2 in floating point is 0.30000000000000004; in satoshis it is
  // exactly 30000000.
  const row = await sbtcRow(
    t,
    { reserve_btc: "0.70000001", bridge_sbtc_balance: "1.01", pending_pegouts: [{ amount: 0.1 }, { amount_sbtc: "0.2" }, { amount: "1e9", released: true }] },
    200_000_000
  );
  assert.equal(row.escrowedAtoms, "70000001");
  assert.equal(row.bridgeSbtcBalanceAtoms, "101000000");
  assert.equal(row.earmarkedPegoutAtoms, "30000000");
  assert.equal(row.issuerHeldAtoms, "71000000");
  assert.equal(row.chainCirculatingAtoms, "129000000");
  assert.equal(row.backed, false);
  const tiny = await sbtcRow(t, { reserve_btc: 1e-7, bridge_sbtc_balance: 0, earmarked_pegout_sbtc: "0.00000000" }, 10);
  assert.equal(tiny.escrowedAtoms, "10");
  assert.equal(tiny.earmarkedPegoutAtoms, "0");
  assert.equal(tiny.backed, true);
});

test("an SBTC reserve or balance that is not an amount is unknown, not zero", async (t) => {
  const reserve = await sbtcRow(t, { reserve_btc: "plenty", bridge_sbtc_balance: 9 }, 1_000_000_000);
  assert.equal(reserve.escrowedAtoms, null);
  assert.match(reserve.escrowError, /reserve that is not an amount/);
  assert.equal(reserve.backed, null);
  const balance = await sbtcRow(t, { reserve_btc: 100, bridge_sbtc_balance: false }, 1_000_000_000);
  assert.equal(balance.chainCirculatingAtoms, null);
  assert.match(balance.chainSupplyError, /SBTC balance that is not an amount \(false\)/);
  assert.equal(balance.backed, null);
});

// ============== one Ethereum block for a balance and its reservations

/** An Eth on a fake provider that reports block `head` (or none) and
 *  records the block every read asked for. */
function pinnedEth(vaults, balances, { head = 777 } = {}) {
  const eth = Object.create(Eth.prototype);
  eth.cfg = {};
  eth._versions = new Map();
  eth.vaults = new Map(vaults.map((v) => [v.address.toLowerCase(), v.contract]));
  eth.vaultAddresses = [...eth.vaults.keys()];
  const seen = { heads: 0, balances: [] };
  eth.provider = {
    getBalance: async (addr, ...tag) => {
      seen.balances.push(["eth", tag]);
      return BigInt(balances[addr.toLowerCase()]?.eth ?? 0);
    },
    getCode: async () => "0x6080",
  };
  if (head !== null) {
    eth.provider.getBlockNumber = async () => {
      seen.heads++;
      return head;
    };
  }
  eth.erc20For = (token) => ({
    balanceOf: async (addr, ...ov) => {
      seen.balances.push([token, ov]);
      return BigInt(balances[addr.toLowerCase()]?.[token.toLowerCase()] ?? 0);
    },
  });
  return { eth, seen };
}

test("escrowBalance reads every vault's balance and reservations at one block", async () => {
  const a = fakeVault(VAULT_A, { queued: { [USDC]: 10 } });
  const b = fakeVault(VAULT_B, { owed: { [USDC]: 5 } });
  const { eth, seen } = pinnedEth(
    [
      { address: VAULT_A, contract: a },
      { address: VAULT_B, contract: b },
    ],
    { [VAULT_A]: { [USDC]: 100 }, [VAULT_B]: { [USDC]: 50 } }
  );
  assert.equal(await eth.escrowBalance(USDC), 90n + 45n);
  assert.equal(seen.heads, 1, "one block for the whole measurement");
  assert.deepEqual(seen.balances, [[USDC, [{ blockTag: 777 }]], [USDC, [{ blockTag: 777 }]]]);
  for (const v of [a, b]) {
    assert.equal(v.overrides.length, 3);
    assert.ok(v.overrides.every((o) => o?.blockTag === 777), "reservations at the same block");
  }
});

test("vaultBacking pins its own block for ether, and returns it", async () => {
  const v = fakeVault(VAULT_A, { cancelled: { [ethers.ZeroAddress]: 1 } });
  const { eth, seen } = pinnedEth([{ address: VAULT_A, contract: v }], { [VAULT_A]: { eth: 10 } }, { head: 4242 });
  assert.deepEqual(await eth.vaultBacking(v, "eth"), { balance: 10n, reserved: 1n, unreserved: 9n, blockTag: 4242 });
  assert.deepEqual(seen.balances, [["eth", [4242]]]);
  assert.ok(v.overrides.every((o) => o?.blockTag === 4242));
  // A block the caller already pinned is used as it is.
  seen.heads = 0;
  await eth.vaultBacking(v, "eth", { blockTag: 9 });
  assert.equal(seen.heads, 0);
  assert.deepEqual(seen.balances.at(-1), ["eth", [9]]);
});

test("a provider that cannot report a block is read at its latest, as before", async () => {
  const v = fakeVault(VAULT_A, { queued: { [USDC]: 10 } });
  const { eth, seen } = pinnedEth([{ address: VAULT_A, contract: v }], { [VAULT_A]: { [USDC]: 100 } }, { head: null });
  assert.equal(await eth.escrowBalance(USDC), 90n);
  assert.deepEqual(seen.balances, [[USDC, []]]);
  assert.ok(v.overrides.every((o) => o === undefined));
});

// ================================================ documentation stays true

test("the documentation describes the paid-not-burned allowance, shared pools, provenance and haltOnUnreadableEscrow", async () => {
  const fs = await import("node:fs");
  const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
  const readme = read("../../README.md");
  const standard = read("../../docs/bridged-usdc-standard.md");
  for (const [name, text] of [["README.md", readme], ["docs/bridged-usdc-standard.md", standard]]) {
    assert.doesNotMatch(text, /burn-before-release|burned before it is released/, `${name}: the payout comes before the burn`);
    assert.match(text, /paid (but )?not yet burned|paidNotBurned/, name);
    assert.match(text, /destroyFinalConfirmations/, name);
    assert.match(text, /haltOnUnreadableEscrow/, name);
    assert.match(text, /`mixed`/, name);
    assert.match(text, /`ledger`/, name);
    assert.match(text, /same custody pool|same pool/, name);
    assert.match(text, /liabilityAtoms/, name);
  }
  assert.match(readme, /\| `destroyConfirmations`, `destroyFinalConfirmations` \|/, "both are in the configuration reference");
  const api = fs.readFileSync(new URL("../lib/api.js", import.meta.url), "utf8");
  assert.doesNotMatch(api, /a redemption is burned before it is released/);
});

// ================== shared pools are followed transitively, retired excluded

const USDT = "0x" + "55".repeat(20);
const USDT_KEY = tokenKeyOf(CHAIN, USDT);
const ASSET3 = "cc".repeat(32);
const ASSET4 = "dd".repeat(32);

/** A chain of three assets: A draws on USDC, B on USDC and USDT, C on USDT.
 *  The vaults hold 100 of each; each asset owes 100. */
function chainOfThree() {
  const v = fakeVault(VAULT_A);
  const eth = fakeEth([{ address: VAULT_A, contract: v }], { [VAULT_A]: { [USDC]: 100, [USDT]: 100 } });
  const a = plainMapping({ precision: 6, mintedSats: "100" });
  const bMap = {
    tokenKey: "unified:USDX",
    unified: true,
    assetId: ASSET2,
    symbol: "USDX",
    precision: 6,
    mintedSats: "100",
    sources: {
      [USDC_KEY]: { tokenKey: USDC_KEY, chainId: CHAIN, token: USDC, decimals: 6, escrowedUnits: "0" },
      [USDT_KEY]: { tokenKey: USDT_KEY, chainId: CHAIN, token: USDT, decimals: 6, escrowedUnits: "0" },
    },
  };
  const c = { ...plainMapping({ precision: 6, mintedSats: "100" }), tokenKey: USDT_KEY, token: USDT, assetId: ASSET3, symbol: "USDT" };
  const b = bridge({ eth, mappings: { A: a, B: bMap, C: c } });
  b.chainSupplyAtoms = async () => 100n;
  return { b, eth };
}

test("/api/por?asset= follows shared pools transitively before cutting the answer down", async (t) => {
  // Alone, A and B fit USDC and USDT (200 owed against 200); only with C,
  // which shares USDT with B and nothing with A, is the group short: 300
  // against 200. Asked for A, the daemon must still measure C.
  const { b, eth } = chainOfThree();
  const api = await listen({ ethChainId: CHAIN }, eth, walletSeq(0), b.state, b);
  t.after(api.close);
  const one = (await (await fetch(`${api.url}/api/por?asset=${ASSET}`)).json()).assets;
  assert.equal(one.length, 1, "only the asset asked for is listed");
  assert.equal(one[0].assetId, ASSET);
  assert.equal(one[0].escrowedAtoms, "100", "alone it looks covered");
  assert.deepEqual(one[0].sharedPool.assets, [ASSET, ASSET2, ASSET3]);
  assert.deepEqual(one[0].sharedPool.pools, [`${CHAIN}:${USDC}`, `${CHAIN}:${USDT}`].sort());
  assert.equal(one[0].sharedPool.liability, "300");
  assert.equal(one[0].sharedPool.backing, "200");
  assert.equal(one[0].backed, false);
  // The same verdict as for every asset unfiltered, and as the invariant's.
  const all = (await (await fetch(`${api.url}/api/por`)).json()).assets;
  assert.deepEqual(all.find((r) => r.assetId === ASSET).sharedPool, one[0].sharedPool);
  await b.checkInvariants();
  assert.deepEqual(b.invariantReport.pools.map((g) => [g.ids, g.liability, g.backing, g.short]), [[["A", "B", "C"], "300", "200", true]]);
});

test("a retired mapping claims from no pool in /api/por, asked for or not, as in the invariant", async (t) => {
  // An old asset kept with `retired` set still names the USDC pool. Counted,
  // it would make the live asset look short: 200 owed against 150.
  const v = fakeVault(VAULT_A);
  const eth = fakeEth([{ address: VAULT_A, contract: v }], { [VAULT_A]: { [USDC]: 150 } });
  const live = plainMapping({ precision: 6, mintedSats: "100" });
  const old = plainMapping({ assetId: ASSET4, precision: 6, mintedSats: "100", retired: { note: "before the reset", at: "2026-01-01T00:00:00Z" } });
  const b = bridge({ eth, mappings: { live, old } });
  b.chainSupplyAtoms = async () => 100n;
  const api = await listen({ ethChainId: CHAIN }, eth, walletSeq(0), b.state, b);
  t.after(api.close);
  const all = (await (await fetch(`${api.url}/api/por`)).json()).assets;
  assert.equal(all.length, 2, "the retired asset is still listed");
  const liveRow = all.find((r) => r.assetId === ASSET);
  assert.equal(liveRow.backed, true);
  assert.equal(liveRow.sharedPool, undefined, "no group: the retired mapping is not in it");
  assert.ok(all.find((r) => r.assetId === ASSET4).retired);
  const one = (await (await fetch(`${api.url}/api/por?asset=${ASSET}`)).json()).assets;
  assert.deepEqual([one.length, one[0].backed, one[0].sharedPool], [1, true, undefined]);
  const asked = (await (await fetch(`${api.url}/api/por?asset=${ASSET4}`)).json()).assets;
  assert.equal(asked.length, 1);
  assert.equal(asked[0].sharedPool, undefined, "asked for, a retired asset still pulls nothing into a group");
  await b.checkInvariants();
  await b.checkInvariants();
  assert.deepEqual(b.invariantReport.pools, []);
  assert.deepEqual(b.state.data.halted, {});
});

// ============== cancelled payouts are followed until the vault settles them

/** A version-3 vault whose queue entry for each id is `states[id]`
 *  (1 queued, 2 cancelled, 3 executed, 4 discarded). */
function queueEth(states, { executeAfter = 1_900_000_000 } = {}) {
  const vault = {
    queuedRelease: async (id) => ({ state: states[id], executeAfter }),
    processedRedemptions: async () => true,
    filters: new Proxy({}, { get: (_, name) => (...args) => ({ name, args }) }),
    queryFilter: async (f) => (f.name === "Released" || f.name === "Refunded" ? [{ transactionHash: "0xexecuted" }] : []),
  };
  return {
    vault,
    vaultFor: () => vault,
    vaultVersion: async () => 3,
    provider: { getBlockNumber: async () => 100, getBlock: async () => ({ timestamp: 0 }) },
  };
}

test("a cancelled release is read again until the vault discards it, then no longer allowed for", async () => {
  const states = { "0xr": 2 };
  const m = plainMapping({ precision: 6, mintedSats: "1000" });
  const b = bridge({ eth: queueEth(states), mappings: { [USDC_KEY]: m } });
  const rec = {
    key: "r", assetId: ASSET, sats: "300", amountUnits: "300", tokenKey: USDC_KEY, status: "release_cancelled",
    redemptionId: "0xr", queuedBlock: 90, payoutConfirmedAt: "2026-01-01T00:00:00Z",
  };
  b.state.data.redemptions.r = rec;
  assert.equal((await b.liabilityOf(m, 1000n)).paidNotBurnedAtoms, 300n, "cancelled: still set aside on the vault");
  // Still cancelled: nothing changes, nothing is logged again and again.
  await b.retryRedemptions();
  await b.retryRedemptions();
  assert.equal(rec.status, "release_cancelled");
  assert.equal(b.escrowEpoch ?? 0, 0);
  assert.deepEqual(b.lines, []);
  // The owner discards it: cancelledTotal is released into the free balance.
  states["0xr"] = 4;
  await b.retryRedemptions();
  assert.equal(rec.status, "release_discarded");
  assert.equal(rec.payoutConfirmedAt, undefined, "never paid");
  assert.equal(b.payoutEstablished(rec), false);
  const L = await b.liabilityOf(m, 1000n);
  assert.equal(L.paidNotBurnedAtoms, 0n);
  assert.equal(L.liabilityAtoms, 1000n);
  assert.equal(b.escrowEpoch, 1, "the reserve's cached balances are dropped");
  // Terminal: not read again.
  await b.retryRedemptions();
  assert.equal(b.escrowEpoch, 1);
});

test("a cancelled release the owner reinstates is queued again; one executed is released", async () => {
  const states = { "0xa": 1, "0xb": 3 };
  const m = plainMapping({ precision: 6, mintedSats: "1000" });
  const b = bridge({ eth: queueEth(states), mappings: { [USDC_KEY]: m } });
  const a = { key: "a", assetId: ASSET, sats: "10", amountUnits: "10", tokenKey: USDC_KEY, status: "release_cancelled", redemptionId: "0xa" };
  b.state.data.redemptions.a = a;
  await b.retryRedemptions();
  assert.equal(a.status, "queued");
  assert.equal(a.executeAfter, new Date(1_900_000_000 * 1000).toISOString());
  assert.ok(b.payoutEstablished(a));
  const x = { key: "x", assetId: ASSET, sats: "20", amountUnits: "20", tokenKey: USDC_KEY, status: "release_cancelled", redemptionId: "0xb", queuedBlock: 5 };
  assert.equal(await b.reconcileCancelled(x, b.eth.vault, "0xb", "release", "x"), true);
  assert.equal(x.status, "released");
  assert.equal(x.releaseTxHash, "0xexecuted");
});

test("a cancelled refund is read again until the vault discards it, and /api/por stops counting it as set aside", async (t) => {
  // The refund of 50 is cancelled on the vault: 50 of its 1050 is set
  // aside. The owner discards it: the 50 is free again, and the deposit's
  // refund is no longer reported as reserved.
  const cancelled = { [USDC.toLowerCase()]: 50 };
  const v = fakeVault(VAULT_A, { cancelled });
  const eth = fakeEth([{ address: VAULT_A, contract: v }], { [VAULT_A]: { [USDC]: 1050 } });
  const states = { "0xf": 2 };
  const q = queueEth(states);
  eth.vaultFor = q.vaultFor;
  eth.vaultVersion = q.vaultVersion;
  const b = bridge({ eth, mappings: { [USDC_KEY]: plainMapping({ precision: 6, mintedSats: "1000" }) }, cfg: { porCacheMs: 3_600_000 } });
  const dep = { nonce: 7, key: "7", assetId: ASSET, sats: "50", amountUnits: "50", status: "refund_cancelled", refundIdHex: "0xf", queuedBlock: 80 };
  b.state.data.deposits = { 7: dep };
  b.chainSupplyAtoms = async () => 1000n;
  const api = await listen({ ethChainId: CHAIN, porCacheMs: 3_600_000 }, eth, walletSeq(0), b.state, b);
  t.after(api.close);
  let row = (await (await fetch(`${api.url}/api/por`)).json()).assets[0];
  assert.equal(row.escrowedAtoms, "1000");
  assert.equal(row.reconciliation.reservedRefundAtoms, "50");
  await b.processRefunds();
  assert.equal(dep.status, "refund_cancelled", "still cancelled: left as it is");
  states["0xf"] = 4;
  cancelled[USDC.toLowerCase()] = 0;
  await b.processRefunds();
  assert.equal(dep.status, "refund_discarded");
  row = (await (await fetch(`${api.url}/api/por`)).json()).assets[0];
  assert.equal(row.escrowedAtoms, "1050", "read again, not served from the cache");
  assert.equal(row.reconciliation.reservedRefundAtoms, "0");
  assert.equal(row.reconciliation.owedAtoms, "0");
  assert.equal(row.backed, true);
});

// ========== CCTP transfers in transit: net of the fee, never counted twice

/** A Cctp over `b`'s state whose transmitter reports `used` nonces. */
function cctpOver(b, used = new Set(), { fail = null } = {}) {
  const c = Object.create(Cctp.prototype);
  c.cfg = {};
  c.c = {};
  c.bridge = b;
  c.asked = [];
  c.transmitter = {
    usedNonces: async (n) => {
      c.asked.push(n);
      if (fail) throw fail;
      return used.has(n) ? 1n : 0n;
    },
  };
  b.cctp = c;
  return c;
}

const transfer = (id, stage, extra = {}) => ({
  id, kind: "consolidate", assetId: ASSET, amount: "300", decimals: 6, precision: 6, stage, burn: { signature: `sig-${id}` }, ...extra,
});

test("inTransit counts what will arrive, net of Circle's fee, and nothing already received on Ethereum", async () => {
  const b = bridge();
  const c = cctpOver(b, new Set(["0xn4"]));
  b.state.data.cctpTransfers = {
    t1: transfer("t1", "attesting", { maxFee: "3" }), // fee not known yet: at most 3
    t2: transfer("t2", "relaying", { nonce: "0xn2", feeExecuted: "1" }),
    t3: transfer("t3", "relaying", { nonce: "0xn3", feeExecuted: "1", rebalancedIn: "0xabc:4" }), // indexed on the vault
    t4: transfer("t4", "relaying", { nonce: "0xn4", feeExecuted: "2" }), // relayed by someone else
    t5: transfer("t5", "done", { nonce: "0xn5" }),
  };
  await c.refreshArrivals(ASSET);
  assert.deepEqual(c.asked, ["0xn2", "0xn4"], "only transfers not known to have arrived are asked about");
  assert.ok(b.state.data.cctpTransfers.t4.nonceUsedAt);
  const tr = c.inTransit(ASSET);
  assert.equal(tr.atoms, 297n + 299n);
  assert.deepEqual(tr.burns.map((x) => [x.id, x.amount, x.netAmount, x.feeExecuted]), [
    ["t1", "300", "297", null],
    ["t2", "300", "299", "1"],
  ]);
  // Known arrived: never asked again.
  c.asked.length = 0;
  await c.refreshArrivals(ASSET);
  assert.deepEqual(c.asked, ["0xn2"]);
});

test("an arrival relayed by someone else cannot hide a deficit in the invariant", async () => {
  // 300 arrived in the vault (someone relayed it) and 200 then left it. The
  // vault holds 800 of a 1000 liability. Counted again as in transit, the
  // 300 would cover the hole.
  const b = invariantBridge({ mappings: { [USDC_KEY]: plainMapping({ precision: 6, mintedSats: "1000" }) }, supply: 1000, escrow: 800 });
  cctpOver(b, new Set(["0xn"]));
  b.state.data.cctpTransfers = { t: transfer("t", "relaying", { nonce: "0xn", feeExecuted: "0" }) };
  await b.checkInvariants();
  await b.checkInvariants();
  assert.equal(b.invariantReport.assets[USDC_KEY].inTransit, "0");
  assert.equal(b.invariantReport.assets[USDC_KEY].escrow, "800");
  assert.equal(b.state.data.halted[ASSET]?.scope, "mint");
});

test("a transmitter that cannot be read leaves the backing unjudged, never counted twice", async (t) => {
  const b = invariantBridge({ mappings: { [USDC_KEY]: plainMapping({ precision: 6, mintedSats: "1000" }) }, supply: 1000, escrow: 800 });
  cctpOver(b, new Set(), { fail: new Error("rpc down") });
  b.state.data.cctpTransfers = { t: transfer("t", "relaying", { nonce: "0xn", feeExecuted: "0" }) };
  await b.checkInvariants();
  await b.checkInvariants();
  const row = b.invariantReport.assets[USDC_KEY];
  assert.equal(row.inTransit, null);
  assert.match(row.escrowError, /CCTP transfers in transit could not be checked: rpc down/);
  assert.deepEqual(b.state.data.halted, {});

  const v = fakeVault(VAULT_A);
  const eth = fakeEth([{ address: VAULT_A, contract: v }], { [VAULT_A]: { [USDC]: 1000 } });
  const b2 = bridge({ eth, mappings: { [USDC_KEY]: plainMapping({ precision: 6, mintedSats: "1000" }) } });
  b2.chainSupplyAtoms = async () => 1000n;
  cctpOver(b2, new Set(), { fail: new Error("rpc down") });
  b2.state.data.cctpTransfers = { t: transfer("t", "relaying", { nonce: "0xn" }) };
  const api = await listen({ ethChainId: CHAIN }, eth, walletSeq(0), b2.state, b2);
  t.after(api.close);
  const por = (await (await fetch(`${api.url}/api/por`)).json()).assets[0];
  assert.equal(por.inTransitError, "rpc down");
  assert.equal(por.inTransitAtoms, null);
  assert.equal(por.escrowedAtoms, null);
  assert.equal(por.backed, null);
});

// =========== a reservation change invalidates the reserve's cached balances

test("every vault outcome of a release or refund moves escrowEpoch", () => {
  const m = plainMapping();
  const b = bridge({ mappings: { [USDC_KEY]: m } });
  const outcomes = [{ queued: 1_900_000_000 }, { cancelled: true }, { discarded: true }, { paid: "0x01" }];
  let n = 0;
  for (const o of outcomes) {
    b.applyReleaseOutcome({ key: "r", assetId: ASSET, amountUnits: "1", tokenKey: USDC_KEY }, o, "r", m);
    assert.ok(b.escrowEpoch > n, `release ${Object.keys(o)[0]}`);
    n = b.escrowEpoch;
    b.applyRefundOutcome({ nonce: 1, refundReason: "test" }, o, "d");
    assert.ok(b.escrowEpoch > n, `refund ${Object.keys(o)[0]}`);
    n = b.escrowEpoch;
  }
});

/** /api/por over one vault holding 1000 USDC, a supply of 1000 and a
 *  redemption of 300 about to be queued. `onRead(n)` runs on each balance
 *  read and may throw. */
async function reserveRace(t, onRead) {
  const queued = {};
  const v = fakeVault(VAULT_A, { queued });
  const eth = fakeEth([{ address: VAULT_A, contract: v }], { [VAULT_A]: { [USDC]: 1000 } });
  const m = plainMapping({ precision: 6, mintedSats: "1000" });
  const b = bridge({ eth, mappings: { [USDC_KEY]: m } });
  const rec = { key: "q", assetId: ASSET, sats: "300", amountUnits: "300", tokenKey: USDC_KEY, status: "new" };
  b.state.data.redemptions.q = rec;
  b.chainSupplyAtoms = async () => 1000n;
  const queue = () => {
    queued[USDC.toLowerCase()] = 300;
    b.applyReleaseOutcome(rec, { queued: 1_900_000_000 }, "q", m);
  };
  let reads = 0;
  const read = eth.vaultHolding;
  eth.vaultHolding = async (...args) => {
    const value = await read(...args);
    await onRead(++reads, queue);
    return value;
  };
  const api = await listen({ ethChainId: CHAIN, porCacheMs: 0 }, eth, walletSeq(0), b.state, b);
  t.after(api.close);
  const get = async () => (await (await fetch(`${api.url}/api/por`)).json()).assets[0];
  return { get, reads: () => reads };
}

test("a failed refresh after a reservation does not fall back to the balance cached before it", async (t) => {
  // Read once at 1000 and cached. On the next refresh the release is queued
  // (300 set aside; the liability drops to 700) and the read fails. The last
  // good figure, 1000, beside the new liability would read as backed with
  // 300 to spare that the vault has set aside.
  let failing = false;
  const { get } = await reserveRace(t, async (n, queue) => {
    if (n === 2) {
      queue();
      failing = true;
    }
    if (failing) throw new Error("rate limited");
  });
  const first = await get();
  assert.deepEqual([first.escrowedAtoms, first.liabilityAtoms, first.backed], ["1000", "1000", true]);
  const second = await get();
  assert.equal(second.liabilityAtoms, "700");
  assert.equal(second.escrowedAtoms, null, "no balance from before the reservation");
  assert.match(second.sources[0].escrowError, /rate limited/);
  assert.equal(second.backed, null);
});

test("a reservation applied while the reserve is measured has it measured again, or left without a verdict", async (t) => {
  {
    // Queued during the first read: that read is from before it. Measured
    // again: 700 free against a liability of 700.
    const { get, reads } = await reserveRace(t, async (n, queue) => {
      if (n === 1) queue();
    });
    const row = await get();
    assert.equal(reads(), 2);
    assert.deepEqual([row.escrowedAtoms, row.liabilityAtoms, row.backed], ["700", "700", true]);
    assert.equal(row.measurementError, undefined);
  }
  {
    // Reservations that keep moving: no verdict rather than a mixed one.
    const { get } = await reserveRace(t, async (n, queue) => {
      queue();
    });
    const row = await get();
    assert.equal(row.backed, null);
    assert.match(row.measurementError, /changed while the reserve was being measured/);
  }
});

// ========= a burn final at one depth is checked again when more is required

test("raising destroyConfirmations above the depth a burn was final at has it checked on chain again", async () => {
  const { b, m, rec, seq, txid } = await settledBurn();
  seq.txs[txid].confirmations = 6;
  await b.reverifyBurns();
  assert.ok(rec.destroyFinalAt);
  assert.equal(rec.destroyFinalDepth, 6);
  // At or below that depth: final, never asked about.
  b.cfg.destroyConfirmations = 6;
  seq.calls.length = 0;
  await b.reverifyBurns();
  assert.equal(await b.burnedAtoms(ASSET), 100n);
  assert.equal(seq.calls.length, 0);
  // Above it: asked again, and still counted while it is in a block.
  b.cfg.destroyConfirmations = 8;
  seq.txs[txid].confirmations = 7;
  await b.reverifyBurns();
  assert.ok(seq.calls.some(([method]) => method === "gettransaction"));
  assert.equal(rec.status, "done");
  assert.equal(b.burnFinal(rec), false);
  assert.equal(await b.burnedAtoms(ASSET), 100n);
  // Deep enough for the new rule: final again, at the new depth.
  seq.txs[txid].confirmations = 8;
  await b.reverifyBurns();
  assert.equal(rec.destroyFinalDepth, 8);
  assert.equal(b.burnFinal(rec), true);
  // A burn gone from the chain is caught, where before it was never asked
  // about again.
  b.cfg.destroyConfirmations = 20;
  seq.txs[txid] = { wallet: true, confirmations: 0, mempool: false };
  assert.equal(await b.burnedAtoms(ASSET), 0n);
  await b.reverifyBurns();
  assert.equal(rec.status, "destroy_manual");
  assert.equal(rec.destroyFinalAt, undefined);
  assert.equal(rec.destroyFinalDepth, undefined);
  assert.equal(m.mintedSats, "1000");
});

test("a burn made final before its depth was kept is checked against today's destroyConfirmations", async () => {
  const legacy = "ef".repeat(32);
  const { b, seq } = burnBridge({}, { cfg: { destroyConfirmations: 3 } });
  const rec = { key: "old", assetId: ASSET, sats: "100", status: "done", destroyTxid: legacy, destroyConfirmedAt: "2026-01-01T00:00:00Z", destroyFinalAt: "2026-01-01T01:00:00Z" };
  b.state.data.redemptions = { old: rec };
  assert.equal(b.burnFinal(rec), false);
  seq.txs[legacy] = { wallet: true, confirmations: 2 };
  assert.equal(await b.burnedAtoms(ASSET), 100n, "in a block: counted");
  assert.equal(rec.destroyFinalDepth, undefined, "short of 3: not final yet");
  seq.txs[legacy].confirmations = 9;
  await b.reverifyBurns();
  assert.equal(rec.destroyFinalDepth, 9);
  seq.calls.length = 0;
  await b.burnedAtoms(ASSET);
  assert.equal(seq.calls.length, 0);
});

// ============================================ the reserves page's wording

const fmt = {
  formatAtoms: (a, p) => (a === null || a === undefined ? null : `${a}@${p}`),
  formatUnits: (u, d) => (u === null || u === undefined ? null : `${u}@${d}`),
};

test("the reserves page shows the required backing apart from what is on chain", () => {
  const v = reserveView(
    { precision: 6, chainCirculatingAtoms: "1600", chainSupplyAtoms: "1600", liabilityAtoms: "1100", paidNotBurnedAtoms: "500", escrowedAtoms: "1100", backed: true },
    fmt
  );
  assert.equal(v.verdict, "fully backed");
  assert.equal(v.lines[0], "1600@6 on chain · 1100@6 required backing · 1100@6 locked");
  assert.ok(v.lines.includes("500@6 of what is on chain is already paid out to redeemers and awaits its burn, so the required backing is 1100@6."));
  const short = reserveView({ precision: 6, chainCirculatingAtoms: "1000", liabilityAtoms: "1000", escrowedAtoms: "900", backed: false }, fmt);
  assert.equal(short.verdict, "short: less is locked than its required backing");
  // A row without a liability (SBTC) keeps the circulating comparison.
  const sbtc = reserveView({ precision: 8, chainCirculatingAtoms: "5", escrowedAtoms: "4", backed: false }, fmt);
  assert.equal(sbtc.verdict, "short: less is locked than circulates");
  assert.equal(sbtc.lines[0], "5@8 on chain · 4@8 locked");
});

test("the reserves page headlines a shared pool's shortfall when the asset's own funds cover it", () => {
  const v = reserveView(
    {
      precision: 6,
      chainCirculatingAtoms: "100",
      liabilityAtoms: "100",
      escrowedAtoms: "100",
      backed: false,
      sharedPool: { pools: ["p"], assets: [ASSET, ASSET2, ASSET3], decimals: 6, liability: "300", backing: "200", backed: false },
    },
    fmt
  );
  assert.equal(v.verdict, "short: its shared pool is short");
  assert.equal(
    v.lines[0],
    "Shared pool short by 100@6: this asset's 100@6 locked covers its own 100@6 required backing, but the pool also backs " +
      "2 other assets, and together they require 300@6 against 200@6 locked in it."
  );
  // Short on its own as well: the plain verdict, the pool mentioned after.
  const both = reserveView(
    { precision: 6, liabilityAtoms: "100", escrowedAtoms: "50", backed: false, sharedPool: { assets: [ASSET, ASSET2], decimals: 6, liability: "200", backing: "50", backed: false } },
    fmt
  );
  assert.equal(both.verdict, "short: less is locked than its required backing");
  assert.ok(!both.lines[0].startsWith("Shared pool short"));
  assert.ok(both.lines.some((l) => /also back 1 other asset/.test(l)));
});
