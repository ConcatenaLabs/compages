import test from "node:test";
import assert from "node:assert/strict";
import { emptyBooks, applyEvent, checkVault, reserveShortfall, Streaks, unitsToAtoms } from "../lib/checks.js";

const ETH = "0x0000000000000000000000000000000000000000";
const USDC = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238";
const V = "0xd72af53b4f0551a25072cc72a29f699ed9d8ed41";

function books(events) {
  const b = emptyBooks();
  for (const [name, a] of events) applyEvent(b, name, a);
  return b;
}

test("balanced books raise nothing", () => {
  const b = books([
    ["Deposited", { token: USDC, amount: 100n }],
    ["TokenIn", { token: USDC, amount: 100n }],
    ["Released", { token: USDC, amount: 40n, to: "0xabc" }],
  ]);
  assert.deepEqual(checkVault(V, b, { [USDC]: 60n }, 1), []);
});

test("paying out more than was deposited is critical", () => {
  const b = books([
    ["Deposited", { token: ETH, amount: 10n }],
    ["Released", { token: ETH, amount: 11n, to: "0xabc" }],
  ]);
  const p = checkVault(V, b, { [ETH]: 0n }, 1);
  assert.equal(p.length, 1);
  assert.equal(p[0].severity, "critical");
  assert.match(p[0].key, /overpaid$/);
});

test("funds leaving without an event are caught by the balance", () => {
  const b = books([
    ["Deposited", { token: USDC, amount: 100n }],
    ["TokenIn", { token: USDC, amount: 100n }],
  ]);
  const p = checkVault(V, b, { [USDC]: 70n }, 1);
  assert.equal(p.length, 1);
  assert.match(p[0].key, /short$/);
});

test("a donation (more held than booked) is not a problem", () => {
  const b = books([
    ["Deposited", { token: USDC, amount: 100n }],
    ["TokenIn", { token: USDC, amount: 100n }],
  ]);
  assert.deepEqual(checkVault(V, b, { [USDC]: 150n }, 1), []);
});

test("an RPC that drops a deposit log is caught by the vault's own counter", () => {
  const b = books([
    ["Deposited", { token: USDC, amount: 100n }],
    ["TokenIn", { token: USDC, amount: 100n }],
  ]);
  const p = checkVault(V, b, { [USDC]: 100n }, 2);
  assert.equal(p.length, 1);
  assert.equal(p[0].rescan, true);
});

test("owed payouts count as committed until claimed", () => {
  const b = books([
    ["Deposited", { token: ETH, amount: 10n }],
    ["ReleaseDeferred", { token: ETH, amount: 4n, to: "0xabc" }],
  ]);
  // Still held by the vault, but committed: the free balance is 6.
  assert.deepEqual(checkVault(V, b, { [ETH]: 10n }, 1), []);
  applyEvent(b, "Claimed", { token: ETH, amount: 4n, to: "0xdef" });
  assert.equal(b.tokens[ETH].owed, 0n);
  assert.equal(b.tokens[ETH].out, 4n);
  assert.deepEqual(checkVault(V, b, { [ETH]: 6n }, 1), []);
});

test("rebalancing in and out, and the Circle hand-off burn, are booked", () => {
  const b = books([
    ["Deposited", { token: USDC, amount: 100n }],
    ["TokenIn", { token: USDC, amount: 100n }],
    ["RebalancedIn", { token: USDC, amount: 50n }],
    ["TokenIn", { token: USDC, amount: 50n }],
    ["Rebalanced", { token: USDC, amount: 20n }],
    ["LockedStablecoinBurned", { token: USDC, amount: 130n }],
  ]);
  assert.equal(b.tokens[USDC].in, 150n);
  assert.equal(b.tokens[USDC].out, 150n);
  assert.deepEqual(checkVault(V, b, { [USDC]: 0n }, 1), []);
});

test("USDC that arrived with an unrecognised purpose is booked as in", () => {
  const b = books([
    ["CctpUnrecognized", { token: USDC, amount: 7n }],
    ["TokenIn", { token: USDC, amount: 7n }],
    ["Refunded", { token: USDC, amount: 7n, to: "0xabc" }],
  ]);
  assert.deepEqual(checkVault(V, b, { [USDC]: 0n }, 0), []);
});

test("ERC-20 arriving with no vault event (a CCTP mint, a migration) still counts as in", () => {
  // A migration from another vault is a plain transfer; paying it back out
  // must not read as paying out more than came in.
  const b = books([
    ["TokenIn", { token: USDC, amount: 15n }],
    ["Rebalanced", { token: USDC, amount: 15n }],
  ]);
  assert.deepEqual(checkVault(V, b, { [USDC]: 0n }, 0), []);
});

test("an ERC-20 vault event alone does not double-count what the Transfer logs already count", () => {
  const b = books([
    ["Deposited", { token: USDC, amount: 100n }],
    ["TokenIn", { token: USDC, amount: 100n }],
  ]);
  assert.equal(b.tokens[USDC].in, 100n);
});

test("an unknown event moves nothing", () => {
  const b = emptyBooks();
  assert.equal(applyEvent(b, "SomethingNew", { token: USDC, amount: 5n }), null);
  assert.deepEqual(b.tokens, {});
});

test("reserve shortfall needs both sides measured", () => {
  assert.equal(reserveShortfall(null, 5n), null);
  assert.equal(reserveShortfall(5n, null), null);
  assert.equal(reserveShortfall(5n, 5n), 0n);
  assert.equal(reserveShortfall(6n, 5n), 1n);
});

test("a condition must persist before it counts", () => {
  const s = new Streaks();
  assert.equal(s.observe("k", true, 1000), 0);
  assert.equal(s.observe("k", true, 61_000), 60_000);
  assert.equal(s.observe("k", false, 62_000), 0);
  assert.equal(s.observe("k", true, 63_000), 0);
});

test("atoms convert with floor, both directions of precision", () => {
  assert.equal(unitsToAtoms(1_000_000_000_000_000_000n, 18, 8), 100_000_000n);
  assert.equal(unitsToAtoms(1_234_567n, 6, 6), 1_234_567n);
  assert.equal(unitsToAtoms(1n, 6, 8), 100n);
});

test("watcher burn-only reserve check rejects duplicate outpoints and unverified rogue mints", async () => {
  const crypto = await import("node:crypto");
  const { checkBurnOnly, buildBurnOnlyTree, encodeBurnOnlySchedule } = await import("../../daemon/lib/burnonly.js");

  const assetId = "aa".repeat(32);
  const genesis = "16af270696dbd3a65ed61a2f48459c8d8e9110c0c9937938109e7d7c87e8e42c";
  const token = "05f2248e702642e6e0b035620e18f8a0eaa5d5143dbcb865b0ad2201b410f914";
  const operator = "6e74f521832f1056d35f8d6bd6fdaec1c6889fdfd3b5dc640df3ed9445895322";
  const owner0 = "0881ea63c87119c2bd9d29141383210838fdf60ad4296b86e6337833c761097c";
  const owner1 = "d0e4ebd1f9b9773948a608ba7108496e0b663c19ca1b527c68096c53789c8f4e";
  const h32 = (s) => crypto.createHash("sha256").update(s).digest("hex");

  const legitRound = "11".repeat(32);
  const rogueMint = "22".repeat(32);
  const built = buildBurnOnlyTree({
    round_txid: legitRound,
    batch_vout: 1,
    asset: assetId,
    genesis_hash: genesis,
    schedule: encodeBurnOnlySchedule({
      tokenDisplay: token,
      operator,
      noticeUnits: 254,
      expiries: [1793419200],
    }),
    burn: true,
    radix: 3,
    reserve: { fixed: { node: "0", entry: "0" } },
    min_leaf: "0",
    round_state: "final",
    leaves: [
      {
        template: "vtxo-1",
        owner: owner0,
        owner_nonce: h32("w-on-0"),
        operator_nonce: h32("w-op-0"),
        exit_delay_units: 254,
        value: "125000",
        unlock_hash: h32("w-uh-0"),
      },
      {
        template: "vtxo-1",
        owner: owner1,
        owner_nonce: h32("w-on-1"),
        operator_nonce: h32("w-op-1"),
        exit_delay_units: 254,
        value: "125000",
        unlock_hash: h32("w-uh-1"),
      },
    ],
  });

  // Escrow holds 1,000,000 atoms. Legit burn-only round minted 250,000;
  // compromised operator also minted 1,000,000 rogue atoms to an attacker script
  // (total chain supply = 2,250,000) and tries to hide the 1,000,000 shortfall
  // by serving a fake { burn: true } tree for rogueMint and repeating legitRound:1 five times.
  const attackerSpk = "5120" + "ee".repeat(32);
  const txs = new Map([
    [
      legitRound,
      {
        txid: legitRound,
        inChain: true,
        height: 10,
        vin: [{ txid: "00".repeat(32), vout: 0, issuance: { asset: assetId, amount: 250_000n, blinded: false } }],
        vout: [{ n: 1, asset: assetId, value: 250_000n, script: built.top.script_pubkey }],
      },
    ],
    [
      rogueMint,
      {
        txid: rogueMint,
        inChain: true,
        height: 11,
        vin: [{ txid: legitRound, vout: 0, issuance: { asset: assetId, amount: 1_000_000n, blinded: false } }],
        vout: [{ n: 1, asset: assetId, value: 1_000_000n, script: attackerSpk }],
      },
    ],
  ]);
  const utxos = new Map([
    [`${legitRound}:1`, { asset: assetId, value: 250_000n, script: built.top.script_pubkey }],
    [`${rogueMint}:1`, { asset: assetId, value: 1_000_000n, script: attackerSpk }],
  ]);

  const bo = await checkBurnOnly({
    assetId,
    report: {
      asset: assetId,
      mints: [
        { txid: legitRound, kind: "round", amount: "250000", state: "final" },
        { txid: rogueMint, kind: "round", amount: "1000000", state: "final" },
      ],
      burns: [],
      minted: "1250000",
      burned: "0",
      in_batches: "1250000",
      in_batches_outputs: [
        { outpoint: `${legitRound}:1`, value: "250000", round_txid: legitRound, batch_vout: 1, kind: "batch" },
        { outpoint: `[elements]${legitRound}:1`, value: "250000", round_txid: legitRound, batch_vout: 1, kind: "batch" },
        { outpoint: `${legitRound.toUpperCase()}:1`, value: "250000", round_txid: legitRound, batch_vout: 1, kind: "batch" },
        { outpoint: `${rogueMint}:1`, value: "1000000", round_txid: rogueMint, batch_vout: 1, kind: "batch" },
      ],
    },
    trees: {
      async get(txid, vout) {
        if (txid === legitRound && vout === 1) return built.published;
        return {
          ...built.published,
          round_txid: rogueMint,
          nodes: [[{ value: "1000000", reserve: "0", script_pubkey: attackerSpk, children: [0, 2] }]],
        };
      },
    },
    reader: {
      async tx(txid) {
        return txs.get(txid) ?? null;
      },
      async utxo(txid, vout) {
        return utxos.get(`${txid}:${vout}`) ?? null;
      },
    },
  });

  assert.equal(bo.mintedAtoms, 250_000n);
  assert.equal(bo.liveAtoms, 250_000n);
  assert.equal(bo.deductAtoms, 250_000n);
  assert.equal(bo.mints[1].status, "rogue");
  // Watcher reserve math: chainSupply (2,250,000) - deductAtoms (250,000) = 2,000,000 > escrow (1,000,000) -> 1,000,000 shortfall!
  const chainSupply = 2_250_000n - bo.deductAtoms;
  assert.equal(reserveShortfall(chainSupply, 1_000_000n), 1_000_000n);
});
