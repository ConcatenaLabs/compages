import test from "node:test";
import assert from "node:assert/strict";
import { Bridge } from "../lib/bridge.js";
import { LeafDeposits } from "../lib/leaves.js";
import { formatAssetAmount } from "../lib/seqrpc.js";

test("asset logs preserve fractional digits and default to eight places", () => {
  for (const precision of [undefined, null, 8, 9, -1, 6.5, NaN, "6"]) {
    assert.equal(formatAssetAmount("5000000", precision), "0.05000000");
  }
  assert.equal(formatAssetAmount(5000000n, 0), "5000000");
  assert.equal(formatAssetAmount(0n, 6), "0.000000");
  assert.equal(formatAssetAmount(-5000000n, 6), "-5.000000");
  assert.equal(formatAssetAmount(1n, 1), "0.1");
  assert.equal(formatAssetAmount(1n, 6), "0.000001");
  assert.equal(formatAssetAmount(9007199254740993n, 6), "9007199254.740993");
});

test("reissue, delivery and burn log six places and send eight places to Sequentia", async () => {
  const logs = [];
  const calls = {};
  const mapping = { assetId: "asset", symbol: "MUSD", precision: 6, mintedSats: "0" };
  const bridge = Object.assign(Object.create(Bridge.prototype), {
    state: { data: { mappings: { musd: mapping } }, save() {} },
    cfg: {},
    log: (line) => logs.push(line),
    confirmBroadcast: async () => "present",
    seq: {
      async call(method, params) {
        calls[method] = params;
        return {
          reissueasset: { txid: "mint" },
          sendtoaddress: "send",
          createrawtransaction: "raw",
          fundrawtransaction: { hex: "funded" },
          blindrawtransaction: "blinded",
          signrawtransactionwithwallet: { complete: true, hex: "signed" },
          decoderawtransaction: { txid: "burn" },
        }[method];
      },
    },
  });
  const dep = { nonce: 1, sats: "5000000", seqAddress: "recipient", steps: {} };
  await bridge.ensureMintedMapping(dep, "musd", BigInt(dep.sats));
  await bridge.sendMinted(dep, mapping);
  const burn = await bridge.buildBurn(mapping.assetId, dep.sats);
  bridge.finishDestroy({ key: "return", sats: dep.sats }, mapping, mapping.symbol, burn.txid);

  assert.equal(calls.reissueasset.assetamount, "0.05000000");
  assert.equal(calls.sendtoaddress.amount, "0.05000000");
  assert.equal(calls.createrawtransaction.outputs[0].burn, "0.05000000");
  assert.deepEqual(logs, [
    "deposit #1: reissued 5.000000 of existing asset asset (MUSD)",
    "deposit #1: sent 5.000000 MUSD in send",
    "redemption return: destroyed 5.000000 MUSD in burn",
  ]);
});

test("leaf mint, board, and fee top-up logs use the asset's precision while RPC stays eight places", async () => {
  const logs = [];
  const calls = [];
  const FEE = "f".repeat(64);
  const leaves = new LeafDeposits({
    cfg: { seqFeeAsset: FEE, leafWallet: { feeAsset: FEE, feeCheckMs: 0 } },
    limiter: { feeAtoms: async (v) => v },
    seq: {
      node: async () => ({}),
      call: async (method, params) => {
        calls.push({ method, params });
        return "tx-topup";
      },
    },
    state: { data: { mappings: { musd: { assetId: "asset", precision: 6 }, fee: { assetId: FEE, precision: 6 } } }, save() {} },
    log: (line) => logs.push(line),
  }, {
    balance: async () => ({ sequentia_onchain: { [FEE]: "0" } }),
    address: async () => "ert1qleaf",
  });
  const dep = { tag: "deposit #1", assetId: "asset", sats: "5000000", steps: {}, leaf: {} };
  leaves.minted(dep);
  leaves.boarded(dep, { txid: "board" });
  await leaves.topUpFees();
  assert.match(logs[0], /minted 5\.000000 into/);
  assert.match(logs[1], /boarded 5\.000000 into/);
  assert.match(logs[2], /topped up its fee coins with 0\.050000 of/);
  assert.equal(calls[0].params.amount, "0.00050000");
  assert.equal(leaves.formatAmount(dep.sats, "unknown"), "0.05000000");
});
