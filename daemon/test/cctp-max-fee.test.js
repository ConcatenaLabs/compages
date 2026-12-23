// CCTP V2 maxFee: configurable basis points, always strictly below the amount,
// on every outbound burn the daemon sends.
// Run: npm test
import crypto from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { Bridge, configuredCctpMaxFeeBps, configuredCctpConsolidateMaxFeeBps, cctpMaxFeeUnits } from "../lib/bridge.js";
import { Cctp } from "../lib/cctp.js";
import { ixDiscriminator } from "../lib/cctp-sol.js";
import { Sol, ataAddress, b58decode, keypairFromSeed, TOKEN_PROGRAM } from "../lib/sol.js";

const VAULT = "0x1111111111111111111111111111111111111111";
const USDC = "0x4444444444444444444444444444444444444444";
const ASSET = "aa".repeat(32);

test("cctpMaxFeeBps defaults to 10, keeps explicit zero, and rejects malformed or excessive values", () => {
  assert.equal(configuredCctpMaxFeeBps(undefined), 10);
  assert.equal(configuredCctpMaxFeeBps({}), 10);
  assert.equal(configuredCctpMaxFeeBps({ cctpMaxFeeBps: null }), 10);
  assert.equal(configuredCctpMaxFeeBps({ cctpMaxFeeBps: 0 }), 0);
  assert.equal(configuredCctpMaxFeeBps({ cctpMaxFeeBps: "0" }), 0);
  assert.equal(configuredCctpMaxFeeBps({ cctpMaxFeeBps: "15" }), 15);
  assert.equal(configuredCctpMaxFeeBps({ cctpMaxFeeBps: " 15 " }), 15);
  assert.equal(configuredCctpMaxFeeBps({ cctpMaxFeeBps: 1000 }), 1000);
  for (const bad of ["", "   ", false, true, 1.9, -1, "nope", Infinity, 1001, 20000, {}]) {
    assert.throws(() => configuredCctpMaxFeeBps({ cctpMaxFeeBps: bad }), /integer basis-points/);
  }
  assert.equal(configuredCctpConsolidateMaxFeeBps(undefined), 0);
  assert.equal(configuredCctpConsolidateMaxFeeBps({ cctpMaxFeeBps: 25 }), 0);
  assert.equal(configuredCctpConsolidateMaxFeeBps({ cctpConsolidateMaxFeeBps: 5 }), 5);
  assert.throws(() => configuredCctpConsolidateMaxFeeBps({ cctpConsolidateMaxFeeBps: false }), /integer basis-points/);
});

test("maxFee is basis points of the amount and always below it", () => {
  assert.equal(cctpMaxFeeUnits(10000000n, 10), 10000n);
  assert.equal(cctpMaxFeeUnits("10000000", 10), 10000n);
  assert.equal(cctpMaxFeeUnits(4000000n, 25), 10000n);
  assert.equal(cctpMaxFeeUnits(100n, 2500), 25n);
  assert.equal(cctpMaxFeeUnits(1n, 10), 0n);
  assert.equal(cctpMaxFeeUnits(0n, 10), 0n);
  assert.equal(cctpMaxFeeUnits(-5n, 10), 0n);
  assert.equal(cctpMaxFeeUnits(100n, 0), 0n);
  assert.equal(cctpMaxFeeUnits(100n, "0"), 0n);
  assert.equal(cctpMaxFeeUnits(100n, 10000), 99n);
  assert.equal(cctpMaxFeeUnits(50n, 20000), 49n);
  assert.equal(cctpMaxFeeUnits(10_000n), 10n, "an omitted rate is 10 bps");
  assert.equal(cctpMaxFeeUnits(10_000n, undefined), 10n);
  assert.equal(cctpMaxFeeUnits(10_000n, null), 10n);
  for (const bad of ["", "   ", false, true, -1, 1.5, "nope"]) {
    assert.throws(() => cctpMaxFeeUnits(10_000n, bad), /non-negative integer/);
  }
  for (const amount of [1n, 2n, 999n, 10_000n, 1_000_000n]) {
    for (const bps of [0, 1, 10, 50, 9999, 10000, 50000]) {
      const fee = cctpMaxFeeUnits(amount, bps);
      assert.ok(fee >= 0n && fee < amount, `${amount} @ ${bps}bps -> ${fee}`);
    }
  }
  const b = Object.create(Bridge.prototype);
  b.cfg = {};
  assert.equal(b.cctpMaxFee("10000000"), 10000n);
  b.cfg = { cctpMaxFeeBps: 0 };
  assert.equal(b.cctpMaxFee("10000000"), 0n);
  b.cfg = { cctpMaxFeeBps: "25" };
  assert.equal(b.cctpMaxFee(4000000n), 10000n);
});

function releaseBridge(bps) {
  const calls = [];
  const b = Object.create(Bridge.prototype);
  b.cfg = { ethChainId: 1, seqChainLabel: "sequentia-testnet", ...(bps === undefined ? {} : { cctpMaxFeeBps: bps }) };
  b.log = () => {};
  b.state = {
    data: { deposits: {}, redemptions: {}, solRedemptions: {}, mappings: {}, halted: {} },
    save() {},
  };
  b.eth = {
    provider: { getBlockNumber: async () => 5 },
    vaultVersion: async () => 3,
    vaultFor: () => ({
      processedRedemptions: async () => false,
      cctpUsdc: async () => ethers.getAddress(USDC),
    }),
  };
  b.cctp = {
    c: { enabled: true },
    evmChain: (domain) => domain === 6,
    canRelayToSolana: async () => true,
    refundRecipient: (domain, sender) => ethers.zeroPadValue(sender.slice(0, 42), 32),
  };
  b.burnFinality = async () => ({ final: true });
  b.destroyRedeemed = async () => {};
  b.payOut = async (_rec, _vault, args, kind) => {
    calls.push({ args, kind });
    return { paid: "0x" + "ab".repeat(32) };
  };
  b.calls = calls;
  return b;
}

function mapping() {
  const tokenKey = `1:${USDC}`;
  return {
    tokenKey,
    assetId: ASSET,
    symbol: "USDC",
    sources: {
      [tokenKey]: {
        tokenKey,
        token: USDC,
        chainId: 1,
        decimals: 6,
        vault: VAULT,
        escrowedUnits: "1000000000",
      },
    },
  };
}

test("releaseViaCctp and refundViaCctp pass the configured maxFee", async () => {
  const b = releaseBridge();
  const rec = {
    key: "k",
    txid: "11".repeat(32),
    vout: 0,
    ethAddress: "0x3333333333333333333333333333333333333333",
    destinationDomain: 6,
    assetId: ASSET,
    tokenKey: `1:${USDC}`,
    vault: VAULT,
    amountUnits: "10000000",
    status: "new",
  };
  await b.releaseRedemption(rec, mapping());
  assert.equal(b.calls.length, 1);
  assert.equal(b.calls[0].kind, "releaseCctp");
  assert.equal(b.calls[0].args[1], 6);
  assert.equal(b.calls[0].args[4], 10000n);

  b.cfg.cctpMaxFeeBps = 0;
  const zero = { ...rec, key: "k2", txid: "22".repeat(32), status: "new" };
  delete zero.viaCctp;
  await b.releaseRedemption(zero, mapping());
  assert.equal(b.calls[1].kind, "releaseCctp");
  assert.equal(b.calls[1].args[4], 0n);

  b.cfg.cctpMaxFeeBps = 25;
  b.state.data.deposits.r = {
    nonce: "9",
    key: "9",
    vault: VAULT,
    from: ethers.ZeroAddress,
    token: USDC,
    amountUnits: "4000000",
    status: "refund_pending",
    cctp: { sourceDomain: 3, sender: ethers.zeroPadValue("0x3333333333333333333333333333333333333333", 32), cctpNonce: "0x" + "01".repeat(32) },
    steps: {},
  };
  await b.processRefunds();
  assert.equal(b.calls[2].kind, "refundCctp");
  assert.equal(b.calls[2].args[1], 3);
  assert.equal(b.calls[2].args[4], 10000n);
  assert.equal(b.state.data.deposits.r.status, "refunded");
});

test("releaseSolViaCctp passes the configured maxFee", async () => {
  const b = releaseBridge();
  const user = keypairFromSeed(crypto.createHash("sha256").update("sol-user").digest());
  const mint = keypairFromSeed(crypto.createHash("sha256").update("sol-mint").digest());
  const rec = {
    key: "sol-k",
    txid: "33".repeat(32),
    vout: 1,
    status: "new",
    amountUnits: "1000000",
    solAddress: user.address,
    solMint: mint.address,
    payVault: VAULT,
    assetId: ASSET,
  };
  await b.releaseSolViaCctp(rec, mapping());
  assert.equal(b.calls.length, 1);
  assert.equal(b.calls[0].kind, "releaseCctp");
  assert.equal(b.calls[0].args[0], "1000000");
  assert.equal(b.calls[0].args[1], 5);
  assert.equal(b.calls[0].args[4], 1000n);
  const ata = ataAddress(user.address, mint.address, TOKEN_PROGRAM);
  assert.equal(b.calls[0].args[2], "0x" + Buffer.from(b58decode(ata)).toString("hex"));
});

function burnFee(tx, amount) {
  const buf = Buffer.from(tx);
  const disc = ixDiscriminator("deposit_for_burn_with_hook");
  let from = 0;
  while (from + 92 <= buf.length) {
    const i = buf.indexOf(disc, from);
    if (i < 0 || i + 92 > buf.length) break;
    const found = { amount: buf.readBigUInt64LE(i + 8), maxFee: buf.readBigUInt64LE(i + 84) };
    if (found.amount === amount) return found;
    from = i + 1;
  }
  return null;
}

test("sendBurn defaults to zero maxFee so consolidation preserves backing unless explicitly opted in", async () => {
  const sol = new Sol({ solRpcUrl: "http://127.0.0.1:0" }, Buffer.alloc(32, 7));
  const sent = [];
  sol.latestBlockhash = async () => ({ blockhash: sol.treasury.address, lastValidBlockHeight: 100 });
  sol.send = async (tx) => {
    sent.push(tx);
    return "sig";
  };
  const mint = keypairFromSeed(crypto.createHash("sha256").update("burn-mint").digest()).address;
  const cfg = { cctpMaxFeeBps: 25 };
  const cctp = new Cctp(cfg, {
    sol,
    cfg,
    state: { data: {}, save() {} },
    log() {},
    eth: { wallet: {} },
  });
  const rec = {
    id: "cctp-USDC-1",
    amount: "1000000",
    eventIndex: 1,
    sourceAta: ataAddress(sol.treasury.address, mint, TOKEN_PROGRAM),
    vault: VAULT,
    viaVault: false,
    mint,
  };
  await cctp.sendBurn(rec);
  let fee = burnFee(sent[0], 1000000n);
  assert.ok(fee, "the burn instruction is in the transaction");
  assert.equal(fee.maxFee, 0n, "consolidation stays at 0 unless cctpConsolidateMaxFeeBps is explicitly set");

  cfg.cctpConsolidateMaxFeeBps = 25;
  rec.eventIndex = 2;
  await cctp.sendBurn(rec);
  fee = burnFee(sent[1], 1000000n);
  assert.equal(fee.maxFee, 2500n);

  cfg.cctpConsolidateMaxFeeBps = 0;
  rec.eventIndex = 3;
  await cctp.sendBurn(rec);
  fee = burnFee(sent[2], 1000000n);
  assert.equal(fee.maxFee, 0n);
});
