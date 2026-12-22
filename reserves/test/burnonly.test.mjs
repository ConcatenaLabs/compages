import crypto from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { batchesOf, placeIn, burnOnlyAtHeight } from "../lib/burnonly.mjs";
import { buildBurnOnlyTree, encodeBurnOnlySchedule } from "../../daemon/lib/burnonly.js";

test("reserves burnonly batchesOf and placeIn require locally reconstructed burn-only outputs", async () => {
  const assetId = "aa".repeat(32);
  const genesis = "16af270696dbd3a65ed61a2f48459c8d8e9110c0c9937938109e7d7c87e8e42c";
  const token = "05f2248e702642e6e0b035620e18f8a0eaa5d5143dbcb865b0ad2201b410f914";
  const operator = "6e74f521832f1056d35f8d6bd6fdaec1c6889fdfd3b5dc640df3ed9445895322";
  const owners = [
    "0881ea63c87119c2bd9d29141383210838fdf60ad4296b86e6337833c761097c",
    "d0e4ebd1f9b9773948a608ba7108496e0b663c19ca1b527c68096c53789c8f4e",
  ];
  const h32 = (s) => crypto.createHash("sha256").update(s).digest("hex");

  const validRound = "11".repeat(32);
  const spoofRound = "22".repeat(32);
  const unrollTxid = "33".repeat(32);
  const built = buildBurnOnlyTree({
    round_txid: validRound,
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
    leaves: owners.map((owner, i) => ({
      template: "vtxo-1",
      owner,
      owner_nonce: h32(`r-on-${i}`),
      operator_nonce: h32(`r-op-${i}`),
      exit_delay_units: 254,
      value: "500",
      unlock_hash: h32(`r-uh-${i}`),
    })),
  });

  const spoofSpk = "5120" + "dd".repeat(32);
  const txs = new Map([
    [
      validRound,
      {
        txid: validRound,
        inChain: true,
        height: 10,
        vin: [],
        vout: [{ n: 1, asset: assetId, value: 1000n, script: built.top.script_pubkey }],
      },
    ],
    [
      spoofRound,
      {
        txid: spoofRound,
        inChain: true,
        height: 11,
        vin: [],
        vout: [{ n: 1, asset: assetId, value: 1000n, script: spoofSpk }],
      },
    ],
    [
      unrollTxid,
      {
        txid: unrollTxid,
        inChain: true,
        height: 12,
        vin: [{ txid: validRound, vout: 1, prevoutScript: built.levels[0][0].script_pubkey }],
        vout: [
          { n: 0, asset: assetId, value: 500n, script: built.entries[0].script_pubkey },
          { n: 1, asset: assetId, value: 500n, script: spoofSpk },
        ],
      },
    ],
  ]);
  const reader = {
    async tx(id) {
      return txs.get(id) ?? null;
    },
  };
  const trees = {
    async get(txid) {
      if (txid === validRound) return built.published;
      return {
        ...built.published,
        round_txid: spoofRound,
        nodes: [[{ value: "1000", reserve: "0", script_pubkey: spoofSpk, children: [0, 2] }]],
      };
    },
  };

  const batches = await batchesOf({
    assetId,
    report: {
      mints: [
        { txid: validRound },
        { txid: validRound.toUpperCase() },
        { txid: spoofRound },
      ],
    },
    trees,
    reader,
  });
  assert.equal(batches.length, 1);
  assert.equal(batches[0].round, validRound);

  // Real reconstructed entry is placed; spendable change/exit output on the same unroll tx is rejected.
  const placedEntry = await placeIn(batches, txs.get(unrollTxid), 0, reader);
  assert.deepEqual(placedEntry, { kind: "entry", round: `${validRound}:1`, level: -1, index: 0 });
  const fakeEntry = await placeIn(batches, txs.get(unrollTxid), 1, reader);
  assert.equal(fakeEntry, null);

  // Mainnet-style no_sweep batch alongside an offboard output (404 unknown_batch) verifies cleanly,
  // while transient /v1/tree errors rethrow instead of silently dropping deductions.
  const noSweepRound = "44".repeat(32);
  const builtNoSweep = buildBurnOnlyTree({
    round_txid: noSweepRound,
    batch_vout: 1,
    asset: assetId,
    genesis_hash: genesis,
    schedule: encodeBurnOnlySchedule({ operator, noSweep: true }),
    burn: true,
    radix: 3,
    reserve: { fixed: { node: "0", entry: "0" } },
    min_leaf: "0",
    leaves: owners.map((owner, i) => ({
      template: "vtxo-1",
      owner,
      owner_nonce: h32(`ns-on-${i}`),
      operator_nonce: h32(`ns-op-${i}`),
      exit_delay_units: 254,
      value: "500",
      unlock_hash: h32(`ns-uh-${i}`),
    })),
  });
  const offboardSpk = `5120${owners[0]}`;
  txs.set(noSweepRound, {
    txid: noSweepRound,
    inChain: true,
    height: 10,
    vin: [{ txid: "00".repeat(32), vout: 0, issuance: { asset: assetId, amount: 1400n, blinded: false } }],
    vout: [
      { n: 0, asset: "cc".repeat(32), value: 1n, script: "5120" + "09".repeat(32) },
      { n: 1, asset: assetId, value: 1000n, script: builtNoSweep.top.script_pubkey },
      { n: 2, asset: assetId, value: 400n, script: offboardSpk },
    ],
  });
  const nsBatches = await batchesOf({
    assetId,
    report: { mints: [{ txid: noSweepRound }] },
    trees: {
      async get(txid, vout) {
        if (txid === noSweepRound && vout === 1) return builtNoSweep.published;
        throw Object.assign(new Error("unknown_batch"), { status: 404, code: "unknown_batch", notFound: true });
      },
    },
    reader,
  });
  assert.equal(nsBatches.length, 1);
  assert.equal(nsBatches[0].vout, 1);

  await assert.rejects(
    () =>
      burnOnlyAtHeight({
        rpc: async (method) => {
          if (method === "getrawtransaction") {
            return {
              blockhash: "bh",
              vin: [{ txid: "00".repeat(32), vout: 0, issuance: { asset: assetId, assetamount: 0.000014 } }],
              vout: [{ n: 1, asset: assetId, value: 0.00001, scriptPubKey: { hex: builtNoSweep.top.script_pubkey } }],
            };
          }
          if (method === "getblockheader") return { confirmations: 10, height: 10 };
          if (method === "gettxout") return { asset: assetId, value: 0.00001, scriptPubKey: { hex: builtNoSweep.top.script_pubkey } };
          if (method === "getblockcount") return 10;
          throw new Error(`unexpected rpc ${method}`);
        },
        assetId,
        report: {
          asset: assetId,
          mints: [{ txid: noSweepRound, kind: "round", amount: "1400", state: "final" }],
          burns: [],
          minted: "1400",
          burned: "0",
          in_batches: "1000",
          in_batches_outputs: [{ outpoint: `${noSweepRound}:1`, value: "1000", round_txid: noSweepRound, batch_vout: 1, kind: "batch" }],
        },
        trees: {
          async get() {
            throw Object.assign(new Error("HTTP 503 Service Unavailable"), { status: 503, transient: true });
          },
        },
        height: 10,
      }),
    /503|temporarily unavailable/
  );
});
