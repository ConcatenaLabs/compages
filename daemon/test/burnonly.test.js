// The burn-only accounting: an operator's issuer_supply report, each part
// checked against a chain reader and locally reconstructed covenant trees.

import crypto from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import {
  checkBurnOnly,
  buildBurnOnlyTree,
  verifyBurnOnlyTree,
  verifyBurnOnlyTreeAsync,
  burnOnlyTreeCacheStats,
  clearBurnOnlyTreeCache,
  encodeBurnOnlySchedule,
  issuedOf,
  burnedOf,
  BURN_SCRIPT,
  MAX_BURN_ONLY_LEAVES,
  nodeReader,
  operatorClient,
  Trees,
} from "../lib/burnonly.js";
import { Bridge } from "../lib/bridge.js";
import { startApi } from "../lib/api.js";

const X = "aa".repeat(32);
const Y = "bb".repeat(32);
const GENESIS = "16af270696dbd3a65ed61a2f48459c8d8e9110c0c9937938109e7d7c87e8e42c";
const TOKEN = "05f2248e702642e6e0b035620e18f8a0eaa5d5143dbcb865b0ad2201b410f914";
const OPERATOR = "6e74f521832f1056d35f8d6bd6fdaec1c6889fdfd3b5dc640df3ed9445895322";
const OWNERS = [
  "0881ea63c87119c2bd9d29141383210838fdf60ad4296b86e6337833c761097c",
  "d0e4ebd1f9b9773948a608ba7108496e0b663c19ca1b527c68096c53789c8f4e",
  "3aeb8deaa3a35c9d36c0ef27434eb936154546680ca6f765cb14820cf7724078",
  "37cbb7e6031cb77a49de2a4a7a21bd2f49b1530c95605ef031f4c4ba8fb88ef5",
];

const R1 = "11".repeat(32);
const R2 = "22".repeat(32);
const SWEEP = "33".repeat(32);
const CLAIM_BURN = "34".repeat(32);
const NODE_TX = "44".repeat(32);
const ENTRY_TX = "55".repeat(32);

const hex32 = (tag) => crypto.createHash("sha256").update(tag).digest("hex");

const SCHEDULE = encodeBurnOnlySchedule({
  tokenDisplay: TOKEN,
  operator: OPERATOR,
  noticeUnits: 254,
  expiries: [1793419200, 1795838400],
});

// A real 4-leaf radix-3 burn-only tree: leaves [300, 300] under LOW0 (600) and
// [200, 200] under LOW1 (400), under batch output TOP (1000).
function buildFixtureTree({
  asset = X,
  roundTxid = R1,
  batchVout = 1,
  values = [300, 300, 200, 200],
  radix = 3,
  reserve = { fixed: { node: "0", entry: "0" } },
  delegatedReclaim = false,
  schedule = SCHEDULE,
} = {}) {
  return buildBurnOnlyTree({
    round_txid: roundTxid,
    batch_vout: batchVout,
    asset,
    genesis_hash: GENESIS,
    schedule,
    burn: true,
    delegated_reclaim: delegatedReclaim,
    radix,
    reserve,
    min_leaf: "0",
    round_state: "final",
    leaves: values.map((v, i) => ({
      template: "vtxo-1",
      owner: OWNERS[i],
      owner_nonce: hex32(`owner-nonce-${i}`),
      operator_nonce: hex32(`op-nonce-${i}`),
      exit_delay_units: 254,
      value: String(v),
      unlock_hash: hex32(`unlock-${i}`),
    })),
  });
}

const BUILT = buildFixtureTree();
const TOP = BUILT.top.script_pubkey;
const LOW0 = BUILT.levels[0][0].script_pubkey;
const LOW1 = BUILT.levels[0][1].script_pubkey;
const ENTRY0 = BUILT.entries[0].script_pubkey;
const ENTRY1 = BUILT.entries[1].script_pubkey;

const tree = (asset = X, burn = true, roundTxid = R1, batchVout = 1) => {
  const b = asset === X && roundTxid === R1 && batchVout === 1 ? BUILT : buildFixtureTree({ asset, roundTxid, batchVout });
  return { ...b.published, burn };
};

function fakeChain() {
  const txs = new Map();
  const utxos = new Map();
  const add = (txid, t) => txs.set(txid, { txid, inChain: true, height: 10, vin: [], vout: [], ...t });
  // Round 1 mints 1000 of X into its batch output 1 (output 0 is the
  // limiter's successor).
  add(R1, {
    vin: [{ txid: "00".repeat(32), vout: 0, issuance: { asset: X, amount: 1000n, blinded: false } }],
    vout: [
      { n: 0, asset: "cc".repeat(32), value: 1n, script: "5120" + "09".repeat(32) },
      { n: 1, asset: X, value: 1000n, script: TOP },
    ],
  });
  utxos.set(`${R1}:1`, { asset: X, value: 1000n, script: TOP });
  // A sweep burns 700 of X.
  add(SWEEP, {
    vout: [
      { n: 0, asset: X, value: 700n, script: BURN_SCRIPT },
      { n: 1, asset: Y, value: 5n, script: "0014" + "07".repeat(20) },
    ],
  });
  return {
    txs,
    utxos,
    add,
    reader: {
      async tx(txid) {
        return txs.get(txid) ?? null;
      },
      async utxo(txid, vout) {
        return utxos.get(`${txid}:${vout}`) ?? null;
      },
    },
  };
}

const trees = (map) => ({
  async get(txid, vout) {
    const t = map[`${txid}:${vout}`];
    if (!t) throw new Error("no such tree");
    return t;
  },
});

const report = (over = {}) => ({
  asset: X,
  mints: [{ txid: R1, kind: "round", amount: "1000", state: "final" }],
  burns: [{ txid: SWEEP, kind: "sweep", amount: "700", state: "final" }],
  minted: "1000",
  burned: "700",
  in_batches: "1000",
  in_batches_outputs: [{ outpoint: `${R1}:1`, value: "1000", round_txid: R1, batch_vout: 1, kind: "batch" }],
  ...over,
});

test("a report the chain confirms is counted whole", async () => {
  const c = fakeChain();
  const r = await checkBurnOnly({ assetId: X, report: report(), trees: trees({ [`${R1}:1`]: tree() }), reader: c.reader });
  assert.equal(r.mintedAtoms, 1000n);
  assert.equal(r.burnedAtoms, 700n);
  assert.equal(r.liveAtoms, 1000n);
  assert.equal(r.deductAtoms, 300n, "the smaller of what is live and what the operator minted less what it burned");
  assert.equal(r.agrees, true, r.problems.join("; "));
});

test("the deduction is the smaller of the live units and the operator's net mint", async () => {
  const c = fakeChain();
  // No burn yet: both are 1000.
  let r = await checkBurnOnly({
    assetId: X,
    report: report({ burns: [], burned: "0" }),
    trees: trees({ [`${R1}:1`]: tree() }),
    reader: c.reader,
  });
  assert.equal(r.deductAtoms, 1000n);
  // The batch gone (swept), two distinct burns counted: what was minted less
  // what was burned is negative, and supply less it is what deposits minted.
  c.utxos.delete(`${R1}:1`);
  c.add(CLAIM_BURN, { vout: [{ n: 0, asset: X, value: 700n, script: BURN_SCRIPT }] });
  r = await checkBurnOnly({
    assetId: X,
    report: report({
      in_batches: "0",
      in_batches_outputs: [],
      burns: [
        { txid: SWEEP, kind: "sweep", amount: "700" },
        { txid: CLAIM_BURN, kind: "claim", amount: "700" },
      ],
      burned: "1400",
    }),
    trees: trees({ [`${R1}:1`]: tree() }),
    reader: c.reader,
  });
  assert.equal(r.burnedAtoms, 1400n);
  assert.equal(r.deductAtoms, -400n);
  // A mint whose transaction makes no burn-only batch is flagged rogue and not a round's.
  r = await checkBurnOnly({ assetId: X, report: report(), trees: trees({ [`${R1}:1`]: tree(X, false) }), reader: c.reader });
  assert.equal(r.mintedAtoms, 0n);
  assert.equal(r.mints[0].status, "rogue");
  assert.equal(r.mints[0].rogue, true);
  assert.match(r.mints[0].why, /makes no burn-only batch/);
  assert.equal(r.deductAtoms, -700n, "an operator that lists less only makes the check stricter");
});

test("a mint the chain does not show minting the listed amount is not counted", async () => {
  const c = fakeChain();
  const rep = report({ mints: [{ txid: R1, kind: "round", amount: "999", state: "final" }] });
  const r = await checkBurnOnly({ assetId: X, report: rep, trees: trees({ [`${R1}:1`]: tree() }), reader: c.reader });
  assert.equal(r.mintedAtoms, 0n);
  assert.equal(r.agrees, false);
  assert.match(r.mints[0].why, /the chain shows 1000, the operator 999/);
});

test("a mint or burn in no block of the active chain is not counted (a reorg takes both out)", async () => {
  const c = fakeChain();
  c.txs.get(R1).inChain = false;
  c.txs.get(SWEEP).inChain = false;
  c.utxos.delete(`${R1}:1`);
  const r = await checkBurnOnly({ assetId: X, report: report(), trees: trees({ [`${R1}:1`]: tree() }), reader: c.reader });
  assert.equal(r.mintedAtoms, 0n);
  assert.equal(r.burnedAtoms, 0n);
  assert.equal(r.liveAtoms, 0n);
  assert.match(r.mints[0].why, /not in a block of the active chain/);
  assert.match(r.outputs[0].why, /its round is in no block/);
});

test("an output whose batch is not published burn-only is not deducted", async () => {
  const c = fakeChain();
  const r = await checkBurnOnly({ assetId: X, report: report(), trees: trees({ [`${R1}:1`]: tree(X, false) }), reader: c.reader });
  assert.equal(r.liveAtoms, 0n);
  assert.match(r.outputs[0].why, /not published as burn-only/);
});

test("an output of another asset's batch, or holding something else, is not deducted", async () => {
  const c = fakeChain();
  let r = await checkBurnOnly({ assetId: X, report: report(), trees: trees({ [`${R1}:1`]: tree(Y) }), reader: c.reader });
  assert.equal(r.liveAtoms, 0n);
  assert.match(r.outputs[0].why, /its batch holds/);
  c.utxos.set(`${R1}:1`, { asset: X, value: 999n, script: TOP });
  r = await checkBurnOnly({ assetId: X, report: report(), trees: trees({ [`${R1}:1`]: tree() }), reader: c.reader });
  assert.equal(r.liveAtoms, 0n);
  assert.match(r.outputs[0].why, /the chain shows 999/);
});

test("a coin of the operator's own listed as a batch output is not deducted", async () => {
  const c = fakeChain();
  // An ordinary coin of X, named as round 1's batch output elsewhere.
  c.add(R2, { vout: [{ n: 0, asset: X, value: 1000n, script: "0014" + "08".repeat(20) }] });
  c.utxos.set(`${R2}:0`, { asset: X, value: 1000n, script: "0014" + "08".repeat(20) });
  const rep = report({ in_batches_outputs: [{ outpoint: `${R2}:0`, value: "1000", round_txid: R1, batch_vout: 1, kind: "batch" }] });
  let r = await checkBurnOnly({ assetId: X, report: rep, trees: trees({ [`${R1}:1`]: tree() }), reader: c.reader });
  assert.equal(r.liveAtoms, 0n);
  assert.match(r.outputs[0].why, /not the round's/);
  // Named as a node of the tree.
  const rep2 = report({
    in_batches_outputs: [{ outpoint: `${R2}:0`, value: "1000", round_txid: R1, batch_vout: 1, kind: "node", level: 0, index: 0 }],
  });
  r = await checkBurnOnly({ assetId: X, report: rep2, trees: trees({ [`${R1}:1`]: tree() }), reader: c.reader });
  assert.equal(r.liveAtoms, 0n);
  assert.match(r.outputs[0].why, /not the published node 0\/0/);
  // Named as an entry with an ordinary spendable script: refused because script does not match reconstructed entry.
  c.add(R2, {
    vin: [{ txid: NODE_TX, vout: 0, prevoutScript: LOW0 }],
    vout: [{ n: 0, asset: X, value: 300n, script: "0014" + "08".repeat(20) }],
  });
  c.utxos.set(`${R2}:0`, { asset: X, value: 300n, script: "0014" + "08".repeat(20) });
  const repEntryWrongScript = report({
    in_batches: "300",
    in_batches_outputs: [{ outpoint: `${R2}:0`, value: "300", round_txid: R1, batch_vout: 1, kind: "entry", level: -1, index: 1 }],
  });
  r = await checkBurnOnly({ assetId: X, report: repEntryWrongScript, trees: trees({ [`${R1}:1`]: tree() }), reader: c.reader });
  assert.equal(r.liveAtoms, 0n);
  assert.match(r.outputs[0].why, /not the reconstructed burn-only entry/);
  // Named as an entry with matching script, but no lowest node of the tree made it.
  c.add(R2, {
    vin: [{ txid: "66".repeat(32), vout: 0, prevoutScript: "0014" + "06".repeat(20) }],
    vout: [{ n: 0, asset: X, value: 300n, script: ENTRY1 }],
  });
  c.utxos.set(`${R2}:0`, { asset: X, value: 300n, script: ENTRY1 });
  const rep3 = report({
    in_batches: "300",
    in_batches_outputs: [{ outpoint: `${R2}:0`, value: "300", round_txid: R1, batch_vout: 1, kind: "entry", level: -1, index: 1 }],
  });
  r = await checkBurnOnly({ assetId: X, report: rep3, trees: trees({ [`${R1}:1`]: tree() }), reader: c.reader });
  assert.equal(r.liveAtoms, 0n);
  assert.match(r.outputs[0].why, /not made by unrolling a lowest node/);
});

test("an unrolled batch: its nodes and an entry are deducted where the tree puts them", async () => {
  const c = fakeChain();
  c.utxos.delete(`${R1}:1`);
  c.add(NODE_TX, {
    vin: [{ txid: R1, vout: 1, prevoutScript: TOP }],
    vout: [
      { n: 0, asset: X, value: 600n, script: LOW0 },
      { n: 1, asset: X, value: 400n, script: LOW1 },
    ],
  });
  c.utxos.set(`${NODE_TX}:1`, { asset: X, value: 400n, script: LOW1 });
  // LOW0 unrolled into its two entries; entry 1 is still on the chain.
  c.add(ENTRY_TX, {
    vin: [{ txid: NODE_TX, vout: 0 }],
    vout: [
      { n: 0, asset: X, value: 300n, script: ENTRY0 },
      { n: 1, asset: X, value: 300n, script: ENTRY1 },
    ],
  });
  c.utxos.set(`${ENTRY_TX}:1`, { asset: X, value: 300n, script: ENTRY1 });
  const rep = report({
    in_batches: "700",
    in_batches_outputs: [
      { outpoint: `${NODE_TX}:1`, value: "400", round_txid: R1, batch_vout: 1, kind: "node", level: 0, index: 1 },
      { outpoint: `${ENTRY_TX}:1`, value: "300", round_txid: R1, batch_vout: 1, kind: "entry", level: -1, index: 1 },
    ],
  });
  const r = await checkBurnOnly({ assetId: X, report: rep, trees: trees({ [`${R1}:1`]: tree() }), reader: c.reader });
  assert.equal(r.liveAtoms, 700n, r.problems.join("; "));
  assert.equal(r.agrees, true);
  // The same entry claimed at index 2 (under LOW1) is refused.
  const rep2 = report({
    in_batches: "300",
    in_batches_outputs: [{ outpoint: `${ENTRY_TX}:1`, value: "300", round_txid: R1, batch_vout: 1, kind: "entry", level: -1, index: 2 }],
  });
  const r2 = await checkBurnOnly({ assetId: X, report: rep2, trees: trees({ [`${R1}:1`]: tree() }), reader: c.reader });
  assert.equal(r2.liveAtoms, 0n);
});

test("deduplicates outpoints and txids across mints, burns, and in_batches_outputs", async () => {
  const c = fakeChain();
  // Repeating the same live batch outpoint (including [elements] prefix and uppercase hex)
  // must count the UTXO at most once.
  const repDupOutputs = report({
    in_batches: "3000",
    in_batches_outputs: [
      { outpoint: `${R1}:1`, value: "1000", round_txid: R1, batch_vout: 1, kind: "batch" },
      { outpoint: `[elements]${R1}:1`, value: "1000", round_txid: R1, batch_vout: 1, kind: "batch" },
      { outpoint: `${R1.toUpperCase()}:1`, value: "1000", round_txid: R1, batch_vout: 1, kind: "batch" },
    ],
  });
  const rOut = await checkBurnOnly({
    assetId: X,
    report: repDupOutputs,
    trees: trees({ [`${R1}:1`]: tree() }),
    reader: c.reader,
  });
  assert.equal(rOut.liveAtoms, 1000n);
  assert.equal(rOut.agrees, false);
  assert.equal(rOut.outputs.filter((o) => o.ok).length, 1);
  assert.match(rOut.outputs[1].why, /duplicate outpoint/);
  assert.match(rOut.outputs[2].why, /duplicate outpoint/);

  // Repeating the same mint txid or burn txid must count each transaction once.
  const repDupMintsBurns = report({
    minted: "2000",
    burned: "1400",
    mints: [
      { txid: R1, kind: "round", amount: "1000", state: "final" },
      { txid: R1.toUpperCase(), kind: "round", amount: "1000", state: "final" },
    ],
    burns: [
      { txid: SWEEP, kind: "sweep", amount: "700", state: "final" },
      { txid: SWEEP, kind: "claim", amount: "700", state: "final" },
    ],
  });
  const rMB = await checkBurnOnly({
    assetId: X,
    report: repDupMintsBurns,
    trees: trees({ [`${R1}:1`]: tree() }),
    reader: c.reader,
  });
  assert.equal(rMB.mintedAtoms, 1000n);
  assert.equal(rMB.burnedAtoms, 700n);
  assert.equal(rMB.agrees, false);
  assert.match(rMB.mints[1].why, /duplicate mint transaction/);
  assert.match(rMB.burns[1].why, /duplicate burn transaction/);

  // Cross-list collision: a burned outpoint cannot also be counted in in_batches_outputs.
  c.utxos.set(`${SWEEP}:0`, { asset: X, value: 700n, script: BURN_SCRIPT });
  const repCross = report({
    in_batches: "1700",
    in_batches_outputs: [
      { outpoint: `${R1}:1`, value: "1000", round_txid: R1, batch_vout: 1, kind: "batch" },
      { outpoint: `${SWEEP}:0`, value: "700", round_txid: R1, batch_vout: 1, kind: "node", level: 0, index: 0 },
    ],
  });
  const rCross = await checkBurnOnly({
    assetId: X,
    report: repCross,
    trees: trees({ [`${R1}:1`]: tree() }),
    reader: c.reader,
  });
  assert.equal(rCross.liveAtoms, 1000n);
  assert.match(rCross.outputs[1].why, /already listed as burned/);
});

test("flags fake { burn: true } trees and split unverified mint outputs as rogue", async () => {
  const c = fakeChain();
  const attackerScript = "5120" + "fe".repeat(32);

  // Case 1: Operator mints 1000 of X to an attacker Taproot script and serves
  // a spoofed /v1/tree claiming { burn: true } with that script_pubkey.
  const ROGUE1 = "77".repeat(32);
  c.add(ROGUE1, {
    vin: [{ txid: "00".repeat(32), vout: 0, issuance: { asset: X, amount: 1000n, blinded: false } }],
    vout: [
      { n: 0, asset: "cc".repeat(32), value: 1n, script: "5120" + "09".repeat(32) },
      { n: 1, asset: X, value: 1000n, script: attackerScript },
    ],
  });
  c.utxos.set(`${ROGUE1}:1`, { asset: X, value: 1000n, script: attackerScript });
  const spoofedTree = {
    ...tree(X, true, ROGUE1, 1),
    nodes: [
      [
        { value: "600", reserve: "0", script_pubkey: LOW0, children: [0, 2] },
        { value: "400", reserve: "0", script_pubkey: LOW1, children: [2, 4] },
      ],
      [{ value: "1000", reserve: "0", script_pubkey: attackerScript, children: [0, 2] }],
    ],
  };
  const r1 = await checkBurnOnly({
    assetId: X,
    report: {
      asset: X,
      mints: [{ txid: ROGUE1, kind: "round", amount: "1000", state: "final" }],
      burns: [],
      minted: "1000",
      burned: "0",
      in_batches: "1000",
      in_batches_outputs: [{ outpoint: `${ROGUE1}:1`, value: "1000", round_txid: ROGUE1, batch_vout: 1, kind: "batch" }],
    },
    trees: trees({ [`${ROGUE1}:1`]: spoofedTree }),
    reader: c.reader,
  });
  assert.equal(r1.mintedAtoms, 0n);
  assert.equal(r1.liveAtoms, 0n);
  assert.equal(r1.deductAtoms, 0n);
  assert.equal(r1.mints[0].status, "rogue");
  assert.equal(r1.mints[0].rogue, true);
  assert.equal(r1.rogueMints.length, 1);
  assert.equal(r1.rogueMints[0].onChainAtoms, "1000");

  // Case 2: Split mint — round reissues 1500 of X, puts 1000 into a real verified
  // burn-only batch at vout 1, and diverts 500 to a non-offboard P2WPKH script at vout 2.
  const ROGUE2 = "78".repeat(32);
  const validSmallBatch = buildFixtureTree({ roundTxid: ROGUE2, batchVout: 1 }).published;
  const nonTaprootAttackerScript = "0014" + "fe".repeat(20);
  c.add(ROGUE2, {
    vin: [{ txid: "00".repeat(32), vout: 0, issuance: { asset: X, amount: 1500n, blinded: false } }],
    vout: [
      { n: 0, asset: "cc".repeat(32), value: 1n, script: "5120" + "09".repeat(32) },
      { n: 1, asset: X, value: 1000n, script: validSmallBatch.nodes[1][0].script_pubkey },
      { n: 2, asset: X, value: 500n, script: nonTaprootAttackerScript },
    ],
  });
  const r2 = await checkBurnOnly({
    assetId: X,
    report: {
      asset: X,
      mints: [{ txid: ROGUE2, kind: "round", amount: "1500", state: "final" }],
      burns: [],
      minted: "1500",
      burned: "0",
      in_batches: "0",
      in_batches_outputs: [],
    },
    trees: trees({ [`${ROGUE2}:1`]: validSmallBatch }),
    reader: c.reader,
  });
  assert.equal(r2.mintedAtoms, 0n);
  assert.equal(r2.mints[0].status, "rogue");
  assert.equal(r2.mints[0].rogue, true);
  assert.equal(r2.rogueMints[0].onChainAtoms, "1500");

  // Case 3: Split mint where vout 2 is Taproot but publishes a spoofed { burn: true } tree.
  const ROGUE3 = "79".repeat(32);
  const validBatch3 = buildFixtureTree({ roundTxid: ROGUE3, batchVout: 1 }).published;
  c.add(ROGUE3, {
    vin: [{ txid: "00".repeat(32), vout: 0, issuance: { asset: X, amount: 1500n, blinded: false } }],
    vout: [
      { n: 0, asset: "cc".repeat(32), value: 1n, script: "5120" + "09".repeat(32) },
      { n: 1, asset: X, value: 1000n, script: validBatch3.nodes[1][0].script_pubkey },
      { n: 2, asset: X, value: 500n, script: attackerScript },
    ],
  });
  const spoofedSecondBatch = {
    ...tree(X, true, ROGUE3, 2),
    nodes: [
      [
        { value: "300", reserve: "0", script_pubkey: LOW0, children: [0, 2] },
        { value: "200", reserve: "0", script_pubkey: LOW1, children: [2, 4] },
      ],
      [{ value: "500", reserve: "0", script_pubkey: attackerScript, children: [0, 2] }],
    ],
  };
  const r3 = await checkBurnOnly({
    assetId: X,
    report: {
      asset: X,
      mints: [{ txid: ROGUE3, kind: "round", amount: "1500", state: "final" }],
      burns: [],
      minted: "1500",
      burned: "0",
      in_batches: "0",
      in_batches_outputs: [],
    },
    trees: trees({ [`${ROGUE3}:1`]: validBatch3, [`${ROGUE3}:2`]: spoofedSecondBatch }),
    reader: c.reader,
  });
  assert.equal(r3.mintedAtoms, 0n);
  assert.equal(r3.mints[0].status, "rogue");
  assert.equal(r3.mints[0].rogue, true);
});

test("Bridge.operatorRoundMint rejects rogue mints immediately and chainSupplyAtoms counts their supply", async () => {
  const ROGUE = "88".repeat(32);
  const attackerScript = "0014" + "ab".repeat(20);
  const fakeBridge = Object.create(Bridge.prototype);
  fakeBridge.cfg = { seqConfirmations: 6, issuerMintGraceMs: 30 * 60_000 };
  fakeBridge.issuerOps = new Map([[X, async () => ({})]]);
  fakeBridge.state = {
    data: {
      mappings: {
        ethX: {
          assetId: X,
          limiter: {},
        },
      },
      redemptions: {},
      solRedemptions: {},
    },
    save() {},
  };
  fakeBridge.seq = {
    async call(method) {
      if (method === "listissuances") return [];
      throw new Error(`unexpected ${method}`);
    },
    async node(method, params) {
      if (method === "getrawtransaction" && params[0] === ROGUE) {
        return {
          blockhash: "bh",
          vin: [{ txid: "00".repeat(32), vout: 0, issuance: { asset: X, assetamount: 10 } }],
          vout: [{ n: 1, asset: X, value: 10, scriptPubKey: { hex: attackerScript } }],
        };
      }
      if (method === "getblockheader") return { confirmations: 3, height: 25 };
      throw new Error(`unexpected node ${method}`);
    },
  };
  fakeBridge.burnOnly = async () =>
    checkBurnOnly({
      assetId: X,
      report: {
        asset: X,
        mints: [{ txid: ROGUE, kind: "round", amount: "1000000000", state: "final" }],
        burns: [],
        minted: "1000000000",
        burned: "0",
        in_batches: "0",
        in_batches_outputs: [],
      },
      trees: {
        async get() {
          return {
            ...tree(X, true, ROGUE, 1),
            nodes: [[{ value: "1000000000", reserve: "0", script_pubkey: attackerScript, children: [0, 1] }]],
          };
        },
      },
      reader: nodeReader((m, p) => fakeBridge.seq.node(m, p)),
    });

  const verdict = await fakeBridge.operatorRoundMint(fakeBridge.state.data.mappings.ethX, ROGUE);
  assert.notEqual(verdict, "round");
  assert.notEqual(verdict, "wait");
  assert.match(verdict, /rogue/);
  assert.equal(await fakeBridge.chainSupplyAtoms(X), 1_000_000_000n);
});

test("verifies multi-level spread, fee_rate reserves, and delegated_reclaim covenant trees", () => {
  // 17-leaf, 3-level issuer-operated golden vector from arca-covenant (radix 4, spread 17 -> 5 -> 2 -> 1).
  const goldenAsset = "2874b4d2d4f32cc29856c7f6af06b9236d35bee7697cd3c27185f529d03b5f98";
  const goldenOperator = "6e74f521832f1056d35f8d6bd6fdaec1c6889fdfd3b5dc640df3ed9445895322";
  const goldenLeaves = [
    ["66f0bfa51783c294d5874c256ee2b8990cfa81b49d46e19724c9ad6b44cb3ecc", "39aa6c4f450adeb12a608b1ffb3d7354e80cc833b174aaa19d0e38bb45077988", "0c0e14c00e8eb23782610f1565f9865578ffb41a09caafc1bf580e8005a336e1", "de43048c762db4aacb2348717060bcb742d155276a4fdd7246eb7c5c10fce7dd", 10000000],
    ["6fa883b3a670dfda8802759eba413648f3cf706893efa5971a446fc52f67caf6", "dda9015aa0b02b803258d95ec314357edc9e39f2707d547fb06aff6755b25c60", "0fb8f77953781c6df45db0201bdd3b7c0368d72dd852babda12678fcf21f7e67", "eb76175bb5b51bd1dd050a3b55aab20d39aea3a665b89c0bd3ab8ae0e54aebc1", 10001000],
    ["e90e2d198c48c18025754f8150396e368c5cffe334e4e1a16b25c1df11324312", "f36c964f1bb175f26303415604cc03ec825eb22de61a9390259ea86f9d3a5f9f", "745723cb87cece7772281ee494beae87fc5c8155e53c8fc14e679131e78d2db4", "8f0a33c560671e3424c00b39a6b5610bed4ef0c7c60ad2687bb16a42c5d44334", 10002000],
    ["262888097e1286c5420de37efd62b539e27138c8dde45e5b0e7984c143e0f5d1", "f53533cfd7cb2bd39a80612da9549720a9e37de8ee4a045443cf2e962bde20e2", "20a06f1bbe5c56fa29411a9dd07ef975ca7a95afb075005808790d519275afa2", "9393924d58edc466c165fd4d4b56691872766d6ca3ca1fd3907dab654f936211", 10003000],
    ["78029ed447b82832f08424bf7a6c2d8b88da25a5b9c5bf7df3c5813d5295f868", "4a92414112a3d1740b601b1fc14c4a0fe4aed6f194ca64c620afebe584eed187", "bc10429c8760f188092d534dd44f2366a3136f2275abb757bcff000772651825", "f43294f617ac97ab8006384d7afd50405586ae453941f8f81542b58f486b5493", 10004000],
    ["9a3315c7c6c778866a2af7907467ff892ddcc5e77a939c0e66a94d5a5fb332a1", "9625d5786443e167586eb639279d146947bccf33bec73e1164b26bea6d40c307", "cd259e95bee8aaf77bbd5346d14ffbadff82b090f8d65350daba232af486e2ab", "1b97875be8ad52bf115411de4adc60552995a909bb5f9edd95433932e3d8a0be", 10005000],
    ["c85c6d934b1c5b3ced7dde876d653f590141f62d11f81af01a50118b61e22a50", "316e51ffa7e662cae0d0136d8eb456a79d72349604e00d6d4274e140b7979867", "3215517632ccbf18f21ecd39a051e09f4eecdc5c8dda502b71a983cac9fc8722", "f5f4c33c1a690813a56aeb7d24fb4968faf6bab0986d26079911a9cfd3e233da", 10006000],
    ["e838185dfe042a3e37e5a12399cf71b3c6b0d16b7827482e4fcda603ec65df96", "2c2deffc7629dbbd9e5b110df466e0cd897c02099fea506d281a0591e2a41d32", "4b33da950708b900cd4547376d6ad7d8753898188d1810cf800ae9f64c58c30c", "c69de79d2874fbe69acd9b23b54d9d40fcabdfa9dd847a3e355e5f7af9fc679d", 10007000],
    ["0fb28356bc2761dc39a4b33a6edc19f23c31e02ee5b138d69b5add453f3e3616", "d3f6c1f58a757e16511a9097e45a5df69aec5b039ec2e741910e6d86ecbdcbac", "f563d19cc4345c439f7b96a88057827b3b387dc4b430560d06107700ab72e30d", "3c315faebeac9c35dc6a5e7e6e9db7294ecfd9b69eec5165556cd598572f8d49", 10008000],
    ["407d1ad7cdd2fbc74b4bab4693902b7eb31a4ce45c10f55f43d5d89c466f6e1d", "b0d2ea036cb7e81bf06b02d4665d2062bb055c1fdb43d56bdbc0a1345e3df27b", "256a4ac6ad2b56f382729525d3fb85f52fa5c711db9ad37818f4b3a59387ff0a", "7b1d0aa23fdc9a9e8272cf55b99bc46a81f90fe56b6f8cadd19b787406f31530", 10009000],
    ["55785878e78ec425e6dfc30d69eb996109eccd074ced87ebd642ee547deb063b", "5086a554a535d28934396652056c7a3e94e5fd53d8f325e5bbb3ab0e2a7d4ca2", "0a3e78674950cf31ce4fac332276fd1282b2bbc312199decb408fb4b00781329", "899111cdcf4ed77028504c19031dc15c41c70f29ad0807ad04effa768d685fd9", 10010000],
    ["8c363a3b4372d35daee7132237503e05dd2f64d65589062b4272b4d3159ea9f3", "cc50965895faa703df93ddfdea31d23b9d22170e0ea7b9ce1f17200c508c52d7", "08647b7acb3e63ee2485c5f8fe181e810c1120fd8c048831de398b9fffa4252f", "f6b93aa3b062408d969691af11369fe15c4a7c91b377ef707f7a02bbdad81a0c", 10011000],
    ["a86cb8e5e8792da10c3190e4f77da22b41edc23ff41e5ac6060ad1f9ca8197bf", "fd769b6e978b53f7bcbb7db2ef8f3467d27f9f086bcf5bd78916202d36ae9d20", "fa62f76ffed71ad4cb4d8ff64a5a5d89f00e659ee85335d775c36f2901866055", "b8a52d2fbc6d753764c11a0cf57ba7b2e68a59f9dfb4c7fd59c5f77ccb8ec3cd", 10012000],
    ["c308154e06b5fcb1bb196117b3383f33fc0ba60baa98a1bdc796862ee8d771cb", "c0ce8f230e18ea9f6833f6c6a07a9369fbe322ab2b9f1944cc51ce64d3ea556c", "19730b6e024ca4b0dffa0e919423bbc5a82758500acae34e74b8f1d210198ecf", "2490cb483a1d13ae84c5f4ff88edfe092ef0661515ce03e25365bf14476f18bc", 10013000],
    ["a8de8ecdf43a4172c5e4bbf32b64cfeacf581fff753efd738d29075d32533f41", "4201be3316a17a1b014a8af12f447738db5edb0806861f389010024726d386a2", "f1c421ea7be72a787fb8cd44895ee23c0ba700349b763aeabc8e99537e127f32", "ce89bef131affab1e19b6a2551334bee48104a67fa202c379949b485944191c3", 10014000],
    ["aeb1d6eeba059801a7aebf2ff6660376c8b7958b5c406b618ac549fb510cd9ff", "5044f9d4e28ab68fd0413c8307ccf3a2507d451a7c3da0bd19ef65feb207531e", "98e18cf16a20df80d3bdaf2dd43bdc3f1c4fcb1e5f9ac9f509b224b4774889d8", "b2bafa818cad74357e09f724c209d435c436dc884c4d2efef40e053557bce7b8", 10015000],
    ["08c32e1d38383ac6b36b2a3996f15cd707e7320c5290aefc69b952da2671e985", "bb7964bfe7802c205dd608cdd61116b75dcecdc51d69196902ad1c35c8bf20c3", "3dc371beec123b85e4104533f6201ab0f02c1b0f1d4a25c62e3d13cdf198e85c", "a3604f52e9bd954c642ae3086ab11f572a4a0eb77aa7966437e95a68d0395f85", 10016000],
  ];
  const goldenSchedule = encodeBurnOnlySchedule({
    tokenDisplay: "7d8c9662d3c62d61775f9a4bda0e774188a72c7bbf399108de6197c745212c7b",
    operator: goldenOperator,
    noticeUnits: 254,
    expiries: [1793419200, 1795838400, 1798257600],
  });
  const built = buildBurnOnlyTree({
    asset: goldenAsset,
    genesis_hash: GENESIS,
    schedule: goldenSchedule,
    burn: true,
    radix: 4,
    reserve: { fixed: { node: "3100", entry: "900" } },
    min_leaf: "0",
    leaves: goldenLeaves.map(([owner, owner_nonce, operator_nonce, unlock_hash, val]) => ({
      template: "vtxo-1",
      owner,
      owner_nonce,
      operator_nonce,
      exit_delay_units: 254,
      value: String(val),
      unlock_hash,
    })),
  });
  assert.equal(built.top.script_pubkey, "5120013d46975c9d7f79303adc9cf18450ee984be92cf23fa35595fef72407ff60e5");
  assert.equal(built.top.value, 170_176_100n);
  verifyBurnOnlyTree(built.published, goldenAsset);

  // Fee-rate reserve and delegated_reclaim also reconstruct and verify cleanly.
  const feeRateDelegated = buildFixtureTree({
    reserve: { fee_rate: { floor_per_kvb: "1000", multiple: "2" } },
    delegatedReclaim: true,
  });
  assert.ok(feeRateDelegated.top.value > 1000n);
  verifyBurnOnlyTree(feeRateDelegated.published, X);
});

test("an operator figure above what it lists is a disagreement, and only the confirmed sum is deducted", async () => {
  const c = fakeChain();
  const r = await checkBurnOnly({ assetId: X, report: report({ in_batches: "5000" }), trees: trees({ [`${R1}:1`]: tree() }), reader: c.reader });
  assert.equal(r.liveAtoms, 1000n);
  assert.equal(r.agrees, false);
  assert.ok(r.problems.some((p) => /lists outputs of 1000 and reports 5000/.test(p)));
});

test("a snapshot at a past height counts only outputs made at or below it", async () => {
  const c = fakeChain();
  let r = await checkBurnOnly({ assetId: X, report: report(), trees: trees({ [`${R1}:1`]: tree() }), reader: c.reader, atOrBelow: 9 });
  assert.equal(r.liveAtoms, 0n);
  assert.equal(r.mintedAtoms, 0n, "a mint above the height is not counted");
  r = await checkBurnOnly({ assetId: X, report: report(), trees: trees({ [`${R1}:1`]: tree() }), reader: c.reader, atOrBelow: 10 });
  assert.equal(r.liveAtoms, 1000n);
  assert.equal(r.deductAtoms, 300n);
});

test("issued and burned amounts are read from the transaction", () => {
  const tx = {
    vin: [
      { issuance: { asset: X, amount: 5n, blinded: false } },
      { issuance: { asset: Y, amount: 7n, blinded: false } },
    ],
    vout: [
      { asset: X, value: 3n, script: BURN_SCRIPT },
      { asset: X, value: 4n, script: "6a0100" },
      { asset: Y, value: 1n, script: BURN_SCRIPT },
    ],
  };
  assert.equal(issuedOf(tx, X), 5n);
  assert.equal(burnedOf(tx, X), 3n, "only a bare OP_RETURN is a burn");
  assert.equal(issuedOf({ vin: [{ issuance: { asset: X, amount: null, blinded: true } }] }, X), null);
});

test("the node reader reads a block-view output and a transaction's place in the chain", async () => {
  const calls = [];
  const rpc = async (m, p) => {
    calls.push([m, p]);
    if (m === "getrawtransaction")
      return {
        blockhash: "bh",
        vin: [{ txid: R1, vout: 1, issuance: { asset: X, assetamount: 0.0000101 } }],
        vout: [{ n: 0, asset: X, value: 0.00000007, scriptPubKey: { hex: BURN_SCRIPT } }],
      };
    if (m === "getblockheader") return { confirmations: 3, height: 42 };
    if (m === "gettxout") return null;
  };
  const r = nodeReader(rpc);
  const t = await r.tx(SWEEP);
  assert.equal(t.inChain, true);
  assert.equal(t.height, 42);
  assert.equal(issuedOf(t, X), 1010n);
  assert.equal(burnedOf(t, X), 7n);
  assert.equal(await r.utxo(R1, 1), null);
  assert.deepEqual(calls.find((c) => c[0] === "gettxout")[1], [R1, 1, false], "the block view: mempool spends ignored");
});

test("the indexer reader reads the block view: a spend still in the mempool leaves an output live", async () => {
  const { esploraReader } = await import("../lib/burnonly.js");
  const pages = {
    [`/tx/${R1}`]: {
      status: { confirmed: true, block_height: 7 },
      vin: [{ txid: "00".repeat(32), vout: 0, prevout: { scriptpubkey: "51" }, issuance: { asset_id: X, assetamount: 1000 } }],
      vout: [
        { scriptpubkey: "51", asset: "cc".repeat(32), value: 1 },
        { scriptpubkey: TOP, asset: X, value: 1000 },
      ],
    },
    [`/tx/${R1}/outspend/1`]: { spent: true, txid: SWEEP, status: { confirmed: false } },
    [`/tx/${R1}/outspend/0`]: { spent: true, txid: SWEEP, status: { confirmed: true } },
  };
  const r = esploraReader(async (p) => {
    if (!(p in pages)) throw new Error(`404 ${p}`);
    return pages[p];
  });
  const t = await r.tx(R1);
  assert.equal(t.height, 7);
  assert.equal(issuedOf(t, X), 1000n);
  assert.equal(t.vin[0].prevoutScript, "51");
  assert.deepEqual(await r.utxo(R1, 1), { asset: X, value: 1000n, script: TOP });
  assert.equal(await r.utxo(R1, 0), null);
  assert.equal(await r.tx(SWEEP), null);
});

test("verifies Arca no_sweep burn-only batches, vtxo-2 leaves, and 4e16 value bounds byte-for-byte", async () => {
  const goldenAsset = "2874b4d2d4f32cc29856c7f6af06b9236d35bee7697cd3c27185f529d03b5f98";
  const goldenOperator = "6e74f521832f1056d35f8d6bd6fdaec1c6889fdfd3b5dc640df3ed9445895322";
  const noSweepSchedule = encodeBurnOnlySchedule({ operator: goldenOperator, noSweep: true });

  // 1. 17-leaf, 3-level no_sweep + RECLAIM-D golden vector from arca-covenant (radix 4).
  const noSweep17Leaves = [
    ["6a8facfa522a3659381d38cf7c77289b143c70f32feeb4735b9554c379de0041", "cf362140998993e07dd846f6e5f1998a2d3fc2c5b5becef0e606aaea76bf9d41", "b4ac8567c04ff8001e44ae6be7f34722844c598334fc56fbf0643e3f9f5b8856", "5bebbe3041190ea3abfb366f9480eb04c2c0738f33bebf77211791c9d5f1bd8f", 10000000],
    ["62284badb583226ad728127d4289c2e7c1d44f49eda3d89dc2183e0a025ec539", "2ce7db20472fa22949cba611168b08494ea26613e675a64d80d4b22724d28e0b", "fe638677c4b89ca34ab56c6c12736c5d1ad57a66fb399c6d367b4818f84d745b", "30b455ca5c8533e934a875059d185dddf1c0c0c59c524ea8e7a7dcdf109a15ff", 10001000],
    ["ff04dac22cfd14df67d82526e230c5ff277ddf1ba120539ea91b12066c18fdf0", "2b1ec088ea7de99c94cc66988a63fc827d5f9447e21a6314373a380ce6fcaa8d", "e8b8cc83fd6adf5bc4db56ee870624c7df6d7611a272bf36c1755174b08175fd", "816a04af75a1d1c921837b973dccf994eb5db6e74ac9dc008f29daeae3e3b9c3", 10002000],
    ["6c58c21f9f1baae5d41d8239b5426ff79ec502a1d858c8aec6e09dfde663248b", "cc07ee5394a25e20faf12768aff5d4c0b1fc79c0fd1058a499f2487b4205b7fe", "0a4215b429d0ddfba251b82c7e86af5cda6cbcd8fd60570ad8e001a5445c3c58", "3aae15760a2d071eadce6e6e23cee458d5b7310e417c988d408d00ec3741d784", 10003000],
    ["2f0f6646193659a3ccf70db4b01c3e302d0e4f86ae7eedb3cd0abd59ea5cfe78", "fe7a695d35acc09a9f691dc0cf7e53b09f9956176fdc1ddeb46703bf2fd04a03", "d767f31d31cc58374cdc74e1a745ab9122f383d51971f95771f13f6506dd6a4d", "7cd985234724c3f006d82ce630d598e9c80ad51a23f930ecc662f574ed2be7ee", 10004000],
    ["9f715c85f77f69ada82bf35f6e01d19c4d549b57b87145c303b9ad2856c0f05a", "ce902279b7134325c8d1de03854bcf117a15738dc875d394c900c838df5804dd", "f9c43e7e231d92de6a05cdbb79dfaff5b1511e86fba93e4bc62b4a42a99e030f", "b696902c44281791d5e7fcab36a91c65fb628bf4e8808da610619aa57a1a592c", 10005000],
    ["e01dfe229fe5cd6efff15c74d9a980ee57c4bdf41550be0a1f02d0650ef566ef", "1d1612cf665afcf52d143eef0683cd45be9cb87a7f91d795f91f493795b78d13", "fe79d1fa43948f99d693aeab5e9ce87a2761d1409c899a5bff15edcf8b1828e2", "af7f2b4bee9c0c610621646bda6fa40ab4e7948a840bc5e8a35267887046ecf4", 10006000],
    ["5a0f371c0b980454030fe7be04b696903b6e65f2a140dcd9842c4ed1f0170222", "2142e8fdb1483182673b8f124dfb3be3f565760ed80d6e2f687368613e4506b6", "20f4a6a178ddb4b9f79408380203038521d93fee3f606cf817b172497ff1b61b", "9d72f7380f728c6770de32ebd17567f25c47b45290464afe6a846205c8328694", 10007000],
    ["61b1ff9c1ccb3bc6c7b0ad0510f5b22e0b983e99a7c614cdaab9eef036aa20ee", "a131714d9034d4bcf9f638af2eb677afb0826cd09885ae4a76b505b085129464", "bc6bd7360eba9c5af7a47082721b01e736514e68f3dd9951eff34b67dbe17a8f", "09c765703a3ffca0e97b3cba04def850fae8996db8854f4a6996b64ffad23671", 10008000],
    ["f271d3454bb465330d3d03b9bbe2e832392a6ee2df1543048189e21ccc7b47b4", "94794a10c03a18772b1949d3d00ed1b223cf10235093ffcf043f1ae3ebac832a", "2bd2b486ba19ff1564d7f506c57f4a5cf32fd6f114ac771f17a132e9811c7360", "56e4ef9b11430842a7c6bf532f57b609cbf8dc81cce96e84c3a88080cac73ca6", 10009000],
    ["09688f3c835da3f9f197be8b684f67b608ab5a19e5a758236f36d064e4e47f27", "7aab3103969657e9b791b7e2a51ccde861c45c41c82022c52f6353add8538032", "b56b6be63b3c8dbcf68cf7dc4b0b688ce1f9eb700780f93f91e3fa6224fe7f0d", "a1dfbd7986f755e2a5c8ec679d1dcf060042aaaaddb0b831b0e3c5d32bda2dc9", 10010000],
    ["f77dbf4811f0bcd68d67705dd4ee8d15555fd192c167676c7f1c8d577ecbd715", "5477f85cb7644f57fea8a0da803b6063ee9da40b427146f071a371b66fccc0a1", "2a7c4993f7bd76198e9e3f6e088a3e4d0edd04d8d2005bd6ab1c62500a470254", "eb746c2997d0fef32a335a59a54d3020922f77a490ea863b2558d8ec51699d25", 10011000],
    ["333f14206261f2f896cad4c7bdd606df290a133d57c45b5cbc76236d8e29bcbe", "a5f1d9642bff18a2b1ba2d1ee613e7db5bf2581a1e534582a99658287b9a75d4", "140ab5a5dde59ac5297bcab8d961a3ab10b4702d5d983e4186698cc4e45ff139", "fcd5845db34999bc608b6fb5488c1f7e5512b1292ea6e86dca56eb0e3a37bc15", 10012000],
    ["88e7612cfc37dd33f17a15296b841418d3e3b4101f7df52f86da437140f7cd00", "23856a9192ef3de735148eeedcf51eca4e187ce4f3d4a3955e208f0ef24ca2af", "def307e338fd5640f1ce5f42bc67f53d74a84fdac8aae9abedd6993261ae8ddb", "0700374a589eb5c2cad94f7835051627d90b0782f0c8b25c683f2d3e0e9ff938", 10013000],
    ["f2ccee4556e63e12c73253745926d5e9de69e888fea93ed0c52762a0dfafb6c8", "cc924733a83f7f008d3aaf33245753518e62b04aaae0cb8b374294f99240e398", "097941d6c4dadbc1e082a30a82f052957abd1b31d3dcc11029f57a133fcea91c", "184ac4ae4b7427e559c665fe7406efb3637a882b2b051276b9245d950abbc223", 10014000],
    ["ec3528ff51e6f32dc4a126d4df22d1c0ae7bf6169dc10ee0539baafe21839832", "d4108c9e4168e4906fdead5d7345d927d5092033b91e79b39ec3851ea145fc24", "004c0babd673856fa9463bcfee726a5cfb4737df9927814544aa75a41cf0dac6", "08e3cf74e5fd7afd43549c0f7d97246f7a6336eb1c3f6cfe9b420a5da089dbce", 10015000],
    ["b6613d8706b885e4edd3bb0a5c1dea78e26d54bead80f85b3aad773502175347", "19c410489f2ea61f32225645b4e7da2f302a9ccdb2bd1cfc86d02a9d8e0b1475", "ce19ce48099e885f73382c8d25893a1425d04593746655b6f577f7e11046a77c", "146ed4e5f826ba1ef3275710e9010bda3c1c3356c71e188aa4273ad76960645f", 10016000],
  ];
  const built14 = buildBurnOnlyTree({
    asset: goldenAsset,
    genesis_hash: GENESIS,
    schedule: noSweepSchedule,
    burn: true,
    delegated_reclaim: true,
    radix: 4,
    reserve: { fixed: { node: "2500", entry: "1000" } },
    min_leaf: "0",
    leaves: noSweep17Leaves.map(([owner, owner_nonce, operator_nonce, unlock_hash, val]) => ({
      template: "vtxo-1",
      owner,
      owner_nonce,
      operator_nonce,
      exit_delay_units: 254,
      value: String(val),
      unlock_hash,
    })),
  });
  assert.equal(built14.noSweep, true);
  assert.equal(built14.top.script_pubkey, "51207404e2ace7c8c61a09b050d0d3cf1c204e319e6be9db5e2a5e9419311cc5687c");
  assert.equal(built14.top.value, 170_173_000n);
  verifyBurnOnlyTree(built14.published, goldenAsset);

  // 2. 5-leaf no_sweep + vtxo-2 golden vector from arca-covenant (radix 4).
  const vtxo2NoSweepLeaves = [
    {
      template: "vtxo-1",
      owner: "0168fb0b5cd1d572feba5303185a78312a2b4114b6d32c5617edc53df6aa25b7",
      owner_nonce: "da9d720894d8a05145a1a67b1e1b05f72bf340b6bdc05b93680d01fbc11cb5c7",
      operator_nonce: "11740f6163d1194afe1d3a3684120e441c8b7611c94a201d9d4a137ec91acf12",
      exit_delay_units: 254,
      value: "10000000",
      unlock_hash: "4fcc137e66988762bee97987277619eb7bf402a73614f02541b84124ad7a6fa3",
    },
    {
      template: "vtxo-2",
      owner: "f4efc7c4c51a616e3f17ec1a368c5765b6b6ea338dd99938d3b482491fc20669",
      owner_nonce: "e2fad645a98a1e5e7c05b745d509b363fad28b9893b228f12e30648257894f03",
      operator_nonce: "fe681c943398f8212687b11b9e9dbd248d6a2f6a9527f41d78d565d662d81d93",
      exit_delay_units: 254,
      value: "10001000",
      unlock_hash: "7c88d55aa791562a100828acc0247add745075a74086f85f56667761df13e41b",
    },
    {
      template: "vtxo-2",
      owner: "3bfd67e2b6b3245f85444d16b126610999d44a3dba8e8f24e55f5abfb84fcfa7",
      owner_nonce: "71b8e2f3106f42bb83e74cfade30ef76aa7a6f31327ef761bf275bcc0087836e",
      operator_nonce: "44be9ee4a5fac49959c6256eaca2328386518c76f6c468a68461a16d8e0177fb",
      exit_delay_units: 254,
      value: "10002000",
      unlock_hash: "05b6c46583b9c5e2c62da9bd321626dbc39bbaf55603c14ff3e0c102855c73e3",
    },
    {
      template: "vtxo-1",
      owner: "b3e6fa7aa37addfb7e224ab1d139afeaa2b02e5b7c41f515749d486e5ae80976",
      owner_nonce: "0039a04095032cc6c990b723ef32ecf1b0845199dcb526f2d0fce42054a8294e",
      operator_nonce: "7d50ed0814efb255f9a2f19e06e7a6e45dc09bfa790e7dce55d4b5eb3a5209c6",
      exit_delay_units: 254,
      value: "10003000",
      unlock_hash: "55509263395679fb262e58d7a290ff380ab8a8b7ed7d11d72657f292ad7f7349",
    },
    {
      template: "vtxo-1",
      owner: "b5f23b4684ff91aee4479d9dc883fe7f378fb30576fb13032e1506b0dacd33e6",
      owner_nonce: "ad9edb5e347b17e077fb74dae7b5079b569c92d0d67fb42ec69a19426474d9f5",
      operator_nonce: "d2403a07c41c332a077a243abf0c3ce92c5e03eb3c34731777e38ecdca8af9f0",
      exit_delay_units: 254,
      value: "10004000",
      unlock_hash: "ef1a034e93ed57f3d3aa5191dfc71c4e5659457d54a94501fd2f6fa5f506947f",
    },
  ];
  const built15 = buildBurnOnlyTree({
    asset: goldenAsset,
    genesis_hash: GENESIS,
    schedule: noSweepSchedule,
    burn: true,
    radix: 4,
    reserve: { fixed: { node: "2500", entry: "1000" } },
    min_leaf: "0",
    leaves: vtxo2NoSweepLeaves,
  });
  assert.equal(built15.top.script_pubkey, "51200d08c765d6770833b6ac22085f2dd90b7e90edd8a0201039e02cac21cfeaef34");
  assert.equal(built15.top.value, 50_022_500n);
  verifyBurnOnlyTree(built15.published, goldenAsset);

  const noSweepRound = "91".repeat(32);
  const builtNoSweep = buildBurnOnlyTree({
    round_txid: noSweepRound,
    batch_vout: 1,
    asset: goldenAsset,
    genesis_hash: GENESIS,
    schedule: noSweepSchedule,
    burn: true,
    delegated_reclaim: true,
    radix: 4,
    reserve: { fee_rate: { floor_per_kvb: "1000", multiple: "4" } },
    min_leaf: "1",
    leaves: vtxo2NoSweepLeaves,
  });
  assert.equal(builtNoSweep.noSweep, true);
  verifyBurnOnlyTree(builtNoSweep.published, goldenAsset, noSweepRound, 1);

  // Verify checkBurnOnly accepts a mainnet no_sweep burn-only round end-to-end.
  const c = fakeChain();
  c.add(noSweepRound, {
    vin: [{ txid: "00".repeat(32), vout: 0, issuance: { asset: goldenAsset, amount: builtNoSweep.top.value, blinded: false } }],
    vout: [
      { n: 0, asset: "cc".repeat(32), value: 1n, script: "5120" + "09".repeat(32) },
      { n: 1, asset: goldenAsset, value: builtNoSweep.top.value, script: builtNoSweep.top.script_pubkey },
    ],
  });
  c.utxos.set(`${noSweepRound}:1`, {
    asset: goldenAsset,
    value: builtNoSweep.top.value,
    script: builtNoSweep.top.script_pubkey,
  });
  const checkNs = await checkBurnOnly({
    assetId: goldenAsset,
    report: {
      asset: goldenAsset,
      mints: [{ txid: noSweepRound, kind: "round", amount: builtNoSweep.top.value.toString(), state: "final" }],
      burns: [],
      minted: builtNoSweep.top.value.toString(),
      burned: "0",
      in_batches: builtNoSweep.top.value.toString(),
      in_batches_outputs: [
        { outpoint: `${noSweepRound}:1`, value: builtNoSweep.top.value.toString(), round_txid: noSweepRound, batch_vout: 1, kind: "batch" },
      ],
    },
    trees: trees({ [`${noSweepRound}:1`]: builtNoSweep.published }),
    reader: c.reader,
  });
  assert.equal(checkNs.agrees, true, checkNs.problems.join("; "));
  assert.equal(checkNs.rogueMints.length, 0);
  assert.equal(checkNs.deductAtoms, builtNoSweep.top.value);

  // 3. Sequentia 4e16 MAX_VALUE cap (> 2.1e15 succeeds up to 4e16, > 4e16 throws).
  const largeTree = buildFixtureTree({ values: [10_000_000_000_000_000n, 10_000_000_000_000_000n, 10_000_000_000_000_000n, 10_000_000_000_000_000n] });
  assert.equal(largeTree.top.value, 40_000_000_000_000_000n);
  assert.throws(
    () => buildFixtureTree({ values: [40_000_000_000_000_000n, 1n, 1n, 1n] }),
    /exceeds maximum/
  );
});

test("handles legitimate issuer-round offboard outputs without counting them as batch deductions", async () => {
  const c = fakeChain();
  const OFFBOARD_ROUND = "92".repeat(32);
  const OLD_BURN = "93".repeat(32);
  const batchBuilt = buildFixtureTree({ roundTxid: OFFBOARD_ROUND, batchVout: 1 });
  // Valid Taproot v1 x-only pubkey (OWNERS[3]) standing for an OffboardPolicy output at vout 2.
  const offboardSpk = `5120${OWNERS[3]}`;

  c.add(OFFBOARD_ROUND, {
    vin: [{ txid: "00".repeat(32), vout: 0, issuance: { asset: X, amount: 1400n, blinded: false } }],
    vout: [
      { n: 0, asset: "cc".repeat(32), value: 1n, script: "5120" + "09".repeat(32) },
      { n: 1, asset: X, value: 1000n, script: batchBuilt.top.script_pubkey },
      { n: 2, asset: X, value: 400n, script: offboardSpk },
    ],
  });
  c.utxos.set(`${OFFBOARD_ROUND}:1`, { asset: X, value: 1000n, script: batchBuilt.top.script_pubkey });
  c.utxos.set(`${OFFBOARD_ROUND}:2`, { asset: X, value: 400n, script: offboardSpk });
  c.add(OLD_BURN, { vout: [{ n: 0, asset: X, value: 1400n, script: BURN_SCRIPT }] });

  const treeStore = {
    async get(txid, vout) {
      if (txid === OFFBOARD_ROUND && vout === 1) return batchBuilt.published;
      throw Object.assign(new Error(`no batch is paid by ${txid}:${vout}`), {
        status: 404,
        code: "unknown_batch",
        notFound: true,
      });
    },
  };

  // 1. Honest report: round minted 1400 (1000 batch + 400 offboard); only the 1000 batch is in_batches.
  const rHonest = await checkBurnOnly({
    assetId: X,
    report: {
      asset: X,
      mints: [{ txid: OFFBOARD_ROUND, kind: "round", amount: "1400", state: "final" }],
      burns: [],
      minted: "1400",
      burned: "0",
      in_batches: "1000",
      in_batches_outputs: [{ outpoint: `${OFFBOARD_ROUND}:1`, value: "1000", round_txid: OFFBOARD_ROUND, batch_vout: 1, kind: "batch" }],
    },
    trees: treeStore,
    reader: c.reader,
  });
  assert.equal(rHonest.agrees, true, rHonest.problems.join("; "));
  assert.equal(rHonest.rogueMints.length, 0);
  assert.equal(rHonest.mints[0].ok, true);
  assert.equal(rHonest.mintedAtoms, 1400n);
  assert.equal(rHonest.batchMintedAtoms, 1000n);
  assert.equal(rHonest.offboardMintedAtoms, 400n);
  assert.equal(rHonest.liveAtoms, 1000n);
  assert.equal(rHonest.deductAtoms, 1000n);

  // Once the 1400 old coins given up for the round are burned, net = 1400 - 1400 = 0 -> deductAtoms = 0.
  const rSettled = await checkBurnOnly({
    assetId: X,
    report: {
      asset: X,
      mints: [{ txid: OFFBOARD_ROUND, kind: "round", amount: "1400", state: "final" }],
      burns: [{ txid: OLD_BURN, kind: "reclaim", amount: "1400", state: "final" }],
      minted: "1400",
      burned: "1400",
      in_batches: "1000",
      in_batches_outputs: [{ outpoint: `${OFFBOARD_ROUND}:1`, value: "1000", round_txid: OFFBOARD_ROUND, batch_vout: 1, kind: "batch" }],
    },
    trees: treeStore,
    reader: c.reader,
  });
  assert.equal(rSettled.agrees, true);
  assert.equal(rSettled.deductAtoms, 0n);

  // 2. Dishonest report trying to claim the 400 offboard output as a live burn-only batch deduction is rejected.
  const rSpoofClaim = await checkBurnOnly({
    assetId: X,
    report: {
      asset: X,
      mints: [{ txid: OFFBOARD_ROUND, kind: "round", amount: "1400", state: "final" }],
      burns: [],
      minted: "1400",
      burned: "0",
      in_batches: "1400",
      in_batches_outputs: [
        { outpoint: `${OFFBOARD_ROUND}:1`, value: "1000", round_txid: OFFBOARD_ROUND, batch_vout: 1, kind: "batch" },
        { outpoint: `${OFFBOARD_ROUND}:2`, value: "400", round_txid: OFFBOARD_ROUND, batch_vout: 2, kind: "batch" },
      ],
    },
    trees: treeStore,
    reader: c.reader,
  });
  assert.equal(rSpoofClaim.agrees, false);
  assert.equal(rSpoofClaim.liveAtoms, 1000n);
  assert.equal(rSpoofClaim.deductAtoms, 1000n);
  assert.match(rSpoofClaim.outputs[1].why, /offboard output/);

  // 3. An unverified Taproot output placed BEFORE a batch output (or with no batch output) is flagged rogue.
  const BAD_ORDER = "94".repeat(32);
  const batchAt2 = buildFixtureTree({ roundTxid: BAD_ORDER, batchVout: 2 });
  c.add(BAD_ORDER, {
    vin: [{ txid: "00".repeat(32), vout: 0, issuance: { asset: X, amount: 1400n, blinded: false } }],
    vout: [
      { n: 0, asset: "cc".repeat(32), value: 1n, script: "5120" + "09".repeat(32) },
      { n: 1, asset: X, value: 400n, script: offboardSpk },
      { n: 2, asset: X, value: 1000n, script: batchAt2.top.script_pubkey },
    ],
  });
  const rBadOrder = await checkBurnOnly({
    assetId: X,
    report: {
      asset: X,
      mints: [{ txid: BAD_ORDER, kind: "round", amount: "1400", state: "final" }],
      burns: [],
      minted: "1400",
      burned: "0",
      in_batches: "0",
      in_batches_outputs: [],
    },
    trees: {
      async get(txid, vout) {
        if (txid === BAD_ORDER && vout === 2) return batchAt2.published;
        throw Object.assign(new Error("unknown_batch"), { status: 404, notFound: true });
      },
    },
    reader: c.reader,
  });
  assert.equal(rBadOrder.mintedAtoms, 0n);
  assert.equal(rBadOrder.mints[0].status, "rogue");
});

test("caches verified immutable trees in bounded LRU, enforces leaf cap, and yields during async verification", async () => {
  clearBurnOnlyTreeCache();
  const c = fakeChain();
  const treeMap = { [`${R1}:1`]: tree() };

  const r1 = await checkBurnOnly({ assetId: X, report: report(), trees: trees(treeMap), reader: c.reader });
  assert.equal(r1.agrees, true);
  const afterFirst = burnOnlyTreeCacheStats();
  assert.equal(afterFirst.builds, 1);
  assert.equal(afterFirst.hits, 0);

  // Repeat checkBurnOnly calls hit the verified tree cache instead of reconstructing EC outputs again.
  const r2 = await checkBurnOnly({ assetId: X, report: report(), trees: trees(treeMap), reader: c.reader });
  const r3 = await checkBurnOnly({ assetId: X, report: report(), trees: trees(treeMap), reader: c.reader });
  assert.equal(r2.agrees, true);
  assert.equal(r3.agrees, true);
  const afterRepeat = burnOnlyTreeCacheStats();
  assert.equal(afterRepeat.builds, 1, "verified immutable tree must not be rebuilt on repeat checkBurnOnly calls");
  assert.equal(afterRepeat.hits, 2);

  // Leaf cap enforcement matching Arca's 1,024-leaf batch limit.
  assert.equal(MAX_BURN_ONLY_LEAVES, 1024);
  const oversized = {
    ...tree(),
    leaves: Array.from({ length: MAX_BURN_ONLY_LEAVES + 1 }, (_, i) => ({
      template: "vtxo-1",
      owner: OWNERS[i % OWNERS.length],
      owner_nonce: hex32(`ov-on-${i}`),
      operator_nonce: hex32(`ov-op-${i}`),
      exit_delay_units: 254,
      value: "10",
      unlock_hash: hex32(`ov-uh-${i}`),
    })),
  };
  await assert.rejects(
    () => verifyBurnOnlyTreeAsync(oversized, X, R1, 1),
    /exceeds maximum 1024/
  );

  // Async verification yields periodically to the event loop on cache miss.
  clearBurnOnlyTreeCache();
  let immediateTicks = 0;
  const tickLoop = () => {
    immediateTicks += 1;
    if (immediateTicks < 20) setImmediate(tickLoop);
  };
  setImmediate(tickLoop);
  const yieldBuilt = await verifyBurnOnlyTreeAsync(tree(), X, R1, 1, { yieldEvery: 1 });
  assert.equal(yieldBuilt.top.script_pubkey, TOP);
  assert.ok(immediateTicks >= 2, "event loop callbacks must interleave during async tree verification");
});

test("distinguishes transient operator /v1/tree errors from rogue mints across Bridge and /api/por", async (t) => {
  const c = fakeChain();
  let treeOutage = true;
  const flakyOp = async (call, body) => {
    if (call === "issuer_supply") return report({ burns: [], burned: "0" });
    if (call === "tree" && body.txid === R1 && body.vout === 1) {
      if (treeOutage) {
        throw Object.assign(new Error("the operator's tree answered HTTP 503: upstream unavailable"), {
          status: 503,
          transient: true,
        });
      }
      return tree();
    }
    throw Object.assign(new Error("unknown_batch"), { status: 404, code: "unknown_batch", notFound: true });
  };

  const treeCache = new Trees(flakyOp);
  const duringOutage = await checkBurnOnly({
    assetId: X,
    report: report({ burns: [], burned: "0" }),
    trees: treeCache,
    reader: c.reader,
  });
  assert.equal(duringOutage.hasTransientError, true);
  assert.equal(duringOutage.rogueMints.length, 0, "transient /v1/tree 503 must never flag an honest round as rogue");
  assert.equal(duringOutage.mints[0].status, "unverifiable");
  assert.equal(duringOutage.mints[0].transient, true);

  // Wire into a Bridge instance to verify operatorRoundMint, chainSupplyAtoms, checkInvariants, and GET /api/por.
  const bridge = Object.create(Bridge.prototype);
  bridge.cfg = { apiHost: "127.0.0.1", apiPort: 0, seqConfirmations: 6, issuerMintGraceMs: 30 * 60_000, burnOnlyRefreshMs: 60_000 };
  bridge.issuerOps = new Map([[X, { url: "https://arca.example", op: flakyOp, trees: treeCache, last: null }]]);
  bridge.logs = [];
  bridge.log = (m) => bridge.logs.push(m);
  let halted = false;
  bridge.halt = () => {
    halted = true;
  };
  bridge.state = {
    data: {
      mappings: {
        ethX: {
          tokenKey: "1:0x0000000000000000000000000000000000000000",
          assetId: X,
          symbol: "ETH",
          precision: 8,
          mintedSats: "5000",
          sources: {
            "1:0x0000000000000000000000000000000000000000": {
              tokenKey: "1:0x0000000000000000000000000000000000000000",
              chainId: 1,
              token: "eth",
              decimals: 18,
              escrowedUnits: "50000000000000",
            },
          },
          limiter: {},
        },
      },
      deposits: {},
      solDeposits: {},
      redemptions: {},
      solRedemptions: {},
      leafIntents: {},
      halts: {},
    },
    save() {},
  };
  bridge.eth = {
    vaultFor: () => ({}),
    async escrowBalance() {
      return 50_000_000_000_000n;
    },
    async vaultHolding() {
      return 50_000_000_000_000n;
    },
  };
  bridge.seq = {
    async call(method) {
      if (method === "listissuances") return [];
      if (method === "getbalance") return 0;
      if (method === "getbalances") return { mine: {} };
      throw new Error(`unexpected seq call ${method}`);
    },
    async node(method, params) {
      if (method === "getrawtransaction" && params[0] === R1) {
        return {
          blockhash: "bh",
          vin: [{ txid: "00".repeat(32), vout: 0, issuance: { asset: X, assetamount: 0.00001 } }],
          vout: [
            { n: 0, asset: "cc".repeat(32), value: 0.00000001, scriptPubKey: { hex: "5120" + "09".repeat(32) } },
            { n: 1, asset: X, value: 0.00001, scriptPubKey: { hex: TOP } },
          ],
        };
      }
      if (method === "getblockheader") return { confirmations: 10, height: 10 };
      if (method === "gettxout" && params[0] === R1 && params[1] === 1) {
        return { asset: X, value: 0.00001, scriptPubKey: { hex: TOP } };
      }
      return null;
    },
  };

  // During /v1/tree 503 outage:
  // - operatorRoundMint waits within the grace window instead of rejecting as rogue
  // - chainSupplyAtoms throws a transient error instead of miscounting
  // - checkInvariants records the transient error without halting minting
  // - GET /api/por reports backed: null (unknown) instead of backed: false
  const verdictOutage = await bridge.operatorRoundMint(bridge.state.data.mappings.ethX, R1);
  assert.equal(verdictOutage, "wait");
  assert.equal(bridge.issuerOps.get(X).last, null, "transient burnOnly error must not be cached");
  await assert.rejects(() => bridge.chainSupplyAtoms(X), /temporarily unavailable|HTTP 503/);
  await bridge.checkInvariants();
  assert.equal(halted, false);
  assert.match(bridge.invariantReport.assets.ethX.error, /HTTP 503|temporarily unavailable/);

  delete bridge.state.data.mappings.ethX.limiter;
  const server = startApi(bridge.cfg, bridge.eth, bridge.seq, bridge.state, bridge, () => {});
  if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const porOutage = await (await fetch(`${baseUrl}/api/por`)).json();
  assert.equal(porOutage.assets[0].backed, null);
  assert.equal(porOutage.assets[0].liabilityAtoms, null);
  bridge.state.data.mappings.ethX.limiter = {};

  // Also test operatorClient HTTP 502 classification directly.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("https://op-test.invalid/")) {
      return {
        status: 502,
        ok: false,
        text: async () => "<html>Bad Gateway</html>",
      };
    }
    return realFetch(url);
  };
  try {
    const client = operatorClient("https://op-test.invalid");
    await assert.rejects(
      () => client("tree", { txid: R1, vout: 1 }),
      (err) => err.transient === true && err.notFound === false
    );
  } finally {
    globalThis.fetch = realFetch;
  }

  // Once /v1/tree recovers, verification succeeds immediately (because transient failure was not cached).
  treeOutage = false;
  const verdictRecovered = await bridge.operatorRoundMint(bridge.state.data.mappings.ethX, R1);
  assert.equal(verdictRecovered, "round");
  assert.equal(await bridge.chainSupplyAtoms(X), 1000n);
});
