import crypto from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import {
  Sol,
  ataAddress,
  keypairFromSeed,
  TOKEN_PROGRAM,
  TOKEN_2022_PROGRAM,
} from "../lib/sol.js";
import { Bridge } from "../lib/bridge.js";

const MINT = keypairFromSeed(crypto.createHash("sha256").update("test-spl-mint").digest()).address;
const MINT_2022 = keypairFromSeed(crypto.createHash("sha256").update("test-spl-2022-mint").digest()).address;
const PRIOR_OWNER = keypairFromSeed(crypto.createHash("sha256").update("prior-owner").digest()).address;
const AUX_TOKEN_ACCT = keypairFromSeed(crypto.createHash("sha256").update("aux-token-acct").digest()).address;
const AUX_TOKEN_2022_ACCT = keypairFromSeed(crypto.createHash("sha256").update("aux-2022-acct").digest()).address;
const ASSET_ID = "ab".repeat(32);

function makeFakeSol(txMap = new Map()) {
  const sol = new Sol("http://127.0.0.1:0", Buffer.alloc(32, 0x11));
  sol.clusterGenesis = "FakeGenesis11111111111111111111111111111111";
  sol.transaction = async (sig) => txMap.get(sig) ?? null;
  return sol;
}

function makeSolBridge({ liveBalances = new Map(), tokenAccounts = [], txs = new Map(), sigsByAddr = new Map() } = {}) {
  const sol = makeFakeSol(txs);
  const depositKp = sol.depositKeypair(0);
  const intentAddr = depositKp.address;

  sol.ensureCluster = async () => sol.clusterGenesis;
  sol.tokenAccountsByOwner = async (owner) => (owner === intentAddr ? tokenAccounts : []);
  sol.signaturesFor = async (scanAddr) => ({
    sigs: (sigsByAddr.get(scanAddr) ?? []).map((s) => (typeof s === "string" ? { signature: s, err: null } : s)),
    complete: true,
  });
  sol.balance = async (addr) => BigInt(liveBalances.get(addr) ?? 0n);
  sol.escrowBalance = async (owner, mint, tokenProgram = TOKEN_PROGRAM) => {
    const ata = ataAddress(owner, mint, tokenProgram);
    return BigInt(liveBalances.get(ata) ?? 0n);
  };
  sol.blockHeight = async () => 100;
  sol.signatureStatus = async (sig) => {
    const tx = txs.get(sig);
    if (!tx) return null;
    return { confirmationStatus: "finalized", err: tx.meta?.err ?? null };
  };
  sol.latestBlockhash = async () => ({ blockhash: depositKp.address, lastValidBlockHeight: 150 });
  const sentTxs = [];
  sol.send = async (bytes) => {
    sentTxs.push(bytes);
    return "sent-sig";
  };

  const b = Object.create(Bridge.prototype);
  b.cfg = {
    solChainLabel: "solana-devnet",
    solChainName: "Solana devnet",
    solMaxWatchedIntents: 100,
    solIntentWatchDays: 7,
  };
  b.sol = sol;
  b.logs = [];
  b.log = (msg) => b.logs.push(msg);
  b.state = {
    data: {
      mappings: {
        [`solana-devnet:${MINT}`]: {
          tokenKey: `solana-devnet:${MINT}`,
          assetId: ASSET_ID,
          symbol: "USDC",
          name: "USD Coin",
          precision: 6,
          mintedSats: "0",
          sources: {
            [`solana-devnet:${MINT}`]: {
              tokenKey: `solana-devnet:${MINT}`,
              chainId: "solana-devnet",
              token: MINT,
              decimals: 6,
              tokenProgram: TOKEN_PROGRAM,
              escrowedUnits: "0",
            },
          },
        },
        [`solana-devnet:${MINT_2022}`]: {
          tokenKey: `solana-devnet:${MINT_2022}`,
          assetId: "cd".repeat(32),
          symbol: "PYUSD",
          name: "PayPal USD",
          precision: 6,
          mintedSats: "0",
          sources: {
            [`solana-devnet:${MINT_2022}`]: {
              tokenKey: `solana-devnet:${MINT_2022}`,
              chainId: "solana-devnet",
              token: MINT_2022,
              decimals: 6,
              tokenProgram: TOKEN_2022_PROGRAM,
              escrowedUnits: "0",
            },
          },
        },
      },
      solWrapIntents: {
        [intentAddr]: {
          index: 0,
          seqAddress: "seq1qrecipient",
          createdAt: new Date().toISOString(),
        },
      },
      solDeposits: {},
      deposits: {},
      redemptions: {},
      solRedemptions: {},
      halts: {},
    },
    save() {},
  };
  b.mintedCalls = [];
  b.ensureMintedMapping = async (dep, tokenKey, sats) => {
    const m = b.mappingFor(tokenKey);
    dep.steps.mintTxid = `mint-${dep.sig}`;
    m.mintedSats = (BigInt(m.mintedSats) + sats).toString();
    b.mintedCalls.push({ sig: dep.sig, units: BigInt(dep.amountUnits), sats });
    return m;
  };
  b.sendMinted = async (dep) => {
    dep.steps.sendTxid = `send-${dep.sig}`;
    dep.status = "minted";
  };
  return { bridge: b, sol, intentAddr, sentTxs };
}

test("Sol.receivedTokenAmount requires expectedOwner and rejects prior-owner and SetAuthority transfers", async () => {
  const txs = new Map();
  const sol = makeFakeSol(txs);
  const intentAddr = sol.depositKeypair(0).address;
  const ata = ataAddress(intentAddr, MINT, TOKEN_PROGRAM);

  await assert.rejects(() => sol.receivedTokenAmount("sig-missing-owner", ata), /requires expectedOwner/);

  // 1. Fresh ATA creation + transfer (no preTokenBalances entry, post.owner === intentAddr).
  txs.set("sig-fresh", {
    transaction: { message: { accountKeys: [PRIOR_OWNER, ata] } },
    meta: {
      err: null,
      preTokenBalances: [],
      postTokenBalances: [{ accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "5000000" } }],
    },
  });
  assert.equal(await sol.receivedTokenAmount("sig-fresh", ata, intentAddr), 5_000_000n);

  // 2. Subsequent transfer while owned by intentAddr on both pre and post.
  txs.set("sig-same-owner", {
    transaction: { message: { accountKeys: [PRIOR_OWNER, ata] } },
    meta: {
      err: null,
      preTokenBalances: [{ accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "5000000" } }],
      postTokenBalances: [{ accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "7500000" } }],
    },
  });
  assert.equal(await sol.receivedTokenAmount("sig-same-owner", ata, intentAddr), 2_500_000n);

  // 3. Transfer that happened while owned by PRIOR_OWNER (before SetAuthority to intentAddr).
  txs.set("sig-prior-owner", {
    transaction: { message: { accountKeys: [PRIOR_OWNER, ata] } },
    meta: {
      err: null,
      preTokenBalances: [{ accountIndex: 1, mint: MINT, owner: PRIOR_OWNER, uiTokenAmount: { amount: "0" } }],
      postTokenBalances: [{ accountIndex: 1, mint: MINT, owner: PRIOR_OWNER, uiTokenAmount: { amount: "9000000" } }],
    },
  });
  assert.equal(await sol.receivedTokenAmount("sig-prior-owner", ata, intentAddr), 0n);

  // 4. SetAuthority + top-up in one tx (pre.owner === PRIOR_OWNER, post.owner === intentAddr).
  txs.set("sig-set-authority", {
    transaction: { message: { accountKeys: [PRIOR_OWNER, ata] } },
    meta: {
      err: null,
      preTokenBalances: [{ accountIndex: 1, mint: MINT, owner: PRIOR_OWNER, uiTokenAmount: { amount: "1000000" } }],
      postTokenBalances: [{ accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "9000000" } }],
    },
  });
  assert.equal(await sol.receivedTokenAmount("sig-set-authority", ata, intentAddr), 0n);
});

test("processSolDeposits, scanSolDeposits, sweepSolIntents, and mintSolDeposit enforce canonical ATAs", async () => {
  const txs = new Map();
  const liveBalances = new Map();
  const sigsByAddr = new Map();

  const probeSol = makeFakeSol();
  const intentAddr = probeSol.depositKeypair(0).address;
  const canonicalAta = ataAddress(intentAddr, MINT, TOKEN_PROGRAM);

  // Auxiliary non-ATA accounts hold large historical transfers and live balances,
  // while the canonical ATA receives 1,250,000 units.
  txs.set("sig-aux", {
    transaction: { message: { accountKeys: [PRIOR_OWNER, AUX_TOKEN_ACCT] } },
    meta: {
      err: null,
      preTokenBalances: [],
      postTokenBalances: [{ accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "99000000" } }],
    },
  });
  txs.set("sig-aux-2022", {
    transaction: { message: { accountKeys: [PRIOR_OWNER, AUX_TOKEN_2022_ACCT] } },
    meta: {
      err: null,
      preTokenBalances: [],
      postTokenBalances: [{ accountIndex: 1, mint: MINT_2022, owner: intentAddr, uiTokenAmount: { amount: "88000000" } }],
    },
  });
  txs.set("sig-ata", {
    transaction: { message: { accountKeys: [PRIOR_OWNER, canonicalAta] } },
    meta: {
      err: null,
      preTokenBalances: [],
      postTokenBalances: [{ accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "1250000" } }],
    },
  });

  sigsByAddr.set(AUX_TOKEN_ACCT, ["sig-aux"]);
  sigsByAddr.set(AUX_TOKEN_2022_ACCT, ["sig-aux-2022"]);
  sigsByAddr.set(canonicalAta, ["sig-ata"]);

  liveBalances.set(probeSol.treasury.address, 50_000_000n);
  liveBalances.set(AUX_TOKEN_ACCT, 99_000_000n);
  liveBalances.set(AUX_TOKEN_2022_ACCT, 88_000_000n);
  liveBalances.set(canonicalAta, 1_250_000n);

  const { bridge, sentTxs } = makeSolBridge({
    liveBalances,
    txs,
    sigsByAddr,
    tokenAccounts: [
      { address: AUX_TOKEN_ACCT, mint: MINT, amount: 99_000_000n, decimals: 6, tokenProgram: TOKEN_PROGRAM },
      { address: AUX_TOKEN_2022_ACCT, mint: MINT_2022, amount: 88_000_000n, decimals: 6, tokenProgram: TOKEN_2022_PROGRAM },
      { address: canonicalAta, mint: MINT, amount: 1_250_000n, decimals: 6, tokenProgram: TOKEN_PROGRAM },
    ],
  });

  await bridge.processSolDeposits();
  assert.equal(bridge.mintedCalls.length, 1);
  assert.equal(bridge.mintedCalls[0].sig, "sig-ata");
  assert.equal(bridge.mintedCalls[0].units, 1_250_000n);
  assert.equal(Object.keys(bridge.state.data.solDeposits).length, 1);

  // Direct scanSolDeposits on a non-ATA address is refused.
  await bridge.scanSolDeposits(intentAddr, bridge.state.data.solWrapIntents[intentAddr], {
    scanAddress: AUX_TOKEN_ACCT,
    mint: MINT,
    decimals: 6,
    tokenProgram: TOKEN_PROGRAM,
  });
  assert.equal(bridge.mintedCalls.length, 1);

  // Sweeping ignores the two auxiliary token accounts and sweeps only the canonical ATA.
  await bridge.sweepSolIntents();
  assert.equal(sentTxs.length, 1);
  assert.deepEqual(Object.keys(bridge.state.data.solWrapIntents[intentAddr].sweeps ?? {}), [canonicalAta]);

  // A pre-existing deposit record pointing at a non-ATA is parked in failed_manual.
  const badDep = {
    sig: "sig-legacy-non-ata",
    address: intentAddr,
    scanAddress: AUX_TOKEN_ACCT,
    mint: MINT,
    decimals: 6,
    tokenProgram: TOKEN_PROGRAM,
    seqAddress: "seq1qrecipient",
    amountUnits: "1000000",
    status: "minting",
    steps: {},
  };
  await bridge.mintSolDeposit(badDep);
  assert.equal(badDep.status, "failed_manual");
  assert.match(badDep.error, /not the canonical associated token account/);
});

test("caps cumulative Solana deposits against live balance plus finalized bridge sweeps", async () => {
  const txs = new Map();
  const liveBalances = new Map();
  const sigsByAddr = new Map();

  const probeSol = makeFakeSol();
  const intentAddr = probeSol.depositKeypair(0).address;
  const canonicalAta = ataAddress(intentAddr, MINT, TOKEN_PROGRAM);
  const treasuryAta = ataAddress(probeSol.treasury.address, MINT, TOKEN_PROGRAM);

  // Case A: Empty/recycled ATA with a 1,000,000-unit historical transfer and 0 live balance -> 0 minted,
  // and held in failed_manual for operator review rather than silently discarded.
  txs.set("sig-drained", {
    transaction: { message: { accountKeys: [PRIOR_OWNER, canonicalAta] } },
    meta: {
      err: null,
      preTokenBalances: [],
      postTokenBalances: [{ accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "1000000" } }],
    },
  });
  sigsByAddr.set(canonicalAta, ["sig-drained"]);
  liveBalances.set(canonicalAta, 0n);

  const a = makeSolBridge({
    liveBalances,
    txs,
    sigsByAddr,
    tokenAccounts: [{ address: canonicalAta, mint: MINT, amount: 0n, decimals: 6, tokenProgram: TOKEN_PROGRAM }],
  });
  await a.bridge.processSolDeposits();
  assert.equal(a.bridge.mintedCalls.length, 0);
  const drainedDep = a.bridge.state.data.solDeposits[`sig-drained:${canonicalAta}`];
  assert.equal(drainedDep.status, "failed_manual");
  assert.equal(drainedDep.observedUnits, "1000000");
  assert.equal(drainedDep.availableUnits, "0");

  // Case B: Partially drained ATA (1,000,000 historical delta, only 350,000 live) -> 0 minted,
  // held in failed_manual with sweeps paused on that stream so funds are neither shaved nor swept away.
  txs.set("sig-partial", {
    transaction: { message: { accountKeys: [PRIOR_OWNER, canonicalAta] } },
    meta: {
      err: null,
      preTokenBalances: [],
      postTokenBalances: [{ accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "1000000" } }],
    },
  });
  sigsByAddr.set(canonicalAta, ["sig-partial"]);
  liveBalances.set(probeSol.treasury.address, 50_000_000n);
  liveBalances.set(canonicalAta, 350_000n);
  const b = makeSolBridge({
    liveBalances,
    txs,
    sigsByAddr,
    tokenAccounts: [{ address: canonicalAta, mint: MINT, amount: 350_000n, decimals: 6, tokenProgram: TOKEN_PROGRAM }],
  });
  await b.bridge.processSolDeposits();
  assert.equal(b.bridge.mintedCalls.length, 0);
  const heldDep = b.bridge.state.data.solDeposits[`sig-partial:${canonicalAta}`];
  assert.equal(heldDep.status, "failed_manual");
  assert.equal(heldDep.amountUnits, "1000000");
  assert.equal(heldDep.observedUnits, "1000000");
  assert.equal(heldDep.availableUnits, "350000");
  await b.bridge.sweepSolIntents();
  assert.equal(b.sentTxs.length, 0, "sweeps must pause on a stream with a held deposit");

  // Case C: Multi-deposit + legacy sweep (without amountUnits) + second deposit + replay attempt.
  txs.set("sig-dep-1", {
    transaction: { message: { accountKeys: [PRIOR_OWNER, canonicalAta] } },
    meta: {
      err: null,
      preTokenBalances: [],
      postTokenBalances: [{ accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "500000" } }],
    },
  });
  txs.set("sig-sweep-1", {
    transaction: { message: { accountKeys: [probeSol.treasury.address, canonicalAta, treasuryAta] } },
    meta: {
      err: null,
      preTokenBalances: [
        { accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "500000" } },
        { accountIndex: 2, mint: MINT, owner: probeSol.treasury.address, uiTokenAmount: { amount: "0" } },
      ],
      postTokenBalances: [
        { accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "0" } },
        { accountIndex: 2, mint: MINT, owner: probeSol.treasury.address, uiTokenAmount: { amount: "500000" } },
      ],
    },
  });
  txs.set("sig-dep-2", {
    transaction: { message: { accountKeys: [PRIOR_OWNER, canonicalAta] } },
    meta: {
      err: null,
      preTokenBalances: [{ accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "0" } }],
      postTokenBalances: [{ accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "700000" } }],
    },
  });
  sigsByAddr.set(canonicalAta, ["sig-dep-1"]);
  liveBalances.set(canonicalAta, 500_000n);
  const c = makeSolBridge({
    liveBalances,
    txs,
    sigsByAddr,
    tokenAccounts: [{ address: canonicalAta, mint: MINT, amount: 500_000n, decimals: 6, tokenProgram: TOKEN_PROGRAM }],
  });
  await c.bridge.processSolDeposits();
  assert.equal(c.bridge.mintedCalls.length, 1);
  assert.equal(c.bridge.mintedCalls[0].units, 500_000n);

  // Sweep #1 finalized (recorded in legacy format without amountUnits); live balance is now 700,000 after dep #2.
  c.bridge.state.data.solWrapIntents[intentAddr].sweeps = {
    [canonicalAta]: { signature: "sig-sweep-1", lastValidBlockHeight: 90 },
  };
  liveBalances.set(canonicalAta, 700_000n);
  sigsByAddr.set(canonicalAta, ["sig-dep-2", "sig-sweep-1", "sig-dep-1"]);
  await c.bridge.processSolDeposits();
  assert.equal(c.bridge.mintedCalls.length, 2);
  assert.equal(c.bridge.mintedCalls[1].units, 700_000n);
  assert.equal(c.bridge.state.data.solWrapIntents[intentAddr].sweeps[canonicalAta].amountUnits, "500000");

  // Re-verifying mintSolDeposit on an unbacked queued deposit parks it in failed_manual.
  const unbackedRetry = {
    sig: "sig-unbacked-retry",
    address: intentAddr,
    scanAddress: canonicalAta,
    mint: MINT,
    decimals: 6,
    tokenProgram: TOKEN_PROGRAM,
    seqAddress: "seq1qrecipient",
    amountUnits: "100000",
    status: "minting",
    steps: {},
  };
  c.bridge.state.data.solDeposits[`sig-unbacked-retry:${canonicalAta}`] = unbackedRetry;
  await c.bridge.mintSolDeposit(unbackedRetry);
  assert.equal(unbackedRetry.status, "failed_manual");
  assert.match(unbackedRetry.error, /exceeds live on-chain balance plus recorded sweeps/);
  assert.equal(c.bridge.mintedCalls.length, 2);
});

test("credits returning users on pre-upgrade Solana intents swept multiple times before sweepHistory existed", async () => {
  const txs = new Map();
  const liveBalances = new Map();
  const sigsByAddr = new Map();

  const probeSol = makeFakeSol();
  const intentAddr = probeSol.depositKeypair(0).address;
  const canonicalAta = ataAddress(intentAddr, MINT, TOKEN_PROGRAM);
  const treasuryAta = ataAddress(probeSol.treasury.address, MINT, TOKEN_PROGRAM);

  // Pre-upgrade history:
  // - Deposit #1 (500,000) was credited and swept in sig-legacy-sweep-1 (overwritten on state!).
  // - Deposit #2 (400,000) was credited and swept in sig-legacy-sweep-2 (the only sweep retained on intent.sweeps).
  // - Returning user now sends a fresh honest 300,000-unit Deposit #3 (sig-new-300k), so live ATA balance is 300,000.
  txs.set("sig-legacy-sweep-2", {
    transaction: { message: { accountKeys: [probeSol.treasury.address, canonicalAta, treasuryAta] } },
    meta: {
      err: null,
      preTokenBalances: [
        { accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "400000" } },
        { accountIndex: 2, mint: MINT, owner: probeSol.treasury.address, uiTokenAmount: { amount: "500000" } },
      ],
      postTokenBalances: [
        { accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "0" } },
        { accountIndex: 2, mint: MINT, owner: probeSol.treasury.address, uiTokenAmount: { amount: "900000" } },
      ],
    },
  });
  txs.set("sig-new-300k", {
    transaction: { message: { accountKeys: [PRIOR_OWNER, canonicalAta] } },
    meta: {
      err: null,
      preTokenBalances: [{ accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "0" } }],
      postTokenBalances: [{ accountIndex: 1, mint: MINT, owner: intentAddr, uiTokenAmount: { amount: "300000" } }],
    },
  });

  liveBalances.set(probeSol.treasury.address, 50_000_000n);
  liveBalances.set(canonicalAta, 300_000n);
  sigsByAddr.set(canonicalAta, ["sig-new-300k", "sig-legacy-sweep-2", "sig-legacy-dep-2", "sig-legacy-sweep-1", "sig-legacy-dep-1"]);

  const { bridge, sentTxs } = makeSolBridge({
    liveBalances,
    txs,
    sigsByAddr,
    tokenAccounts: [{ address: canonicalAta, mint: MINT, amount: 300_000n, decimals: 6, tokenProgram: TOKEN_PROGRAM }],
  });

  // Populate pre-upgrade persisted state (two credited deposits totaling 900,000, only last sweep saved, no sweepHistory).
  bridge.state.data.solDeposits[`sig-legacy-dep-1:${canonicalAta}`] = {
    sig: "sig-legacy-dep-1",
    address: intentAddr,
    scanAddress: canonicalAta,
    mint: MINT,
    decimals: 6,
    tokenProgram: TOKEN_PROGRAM,
    seqAddress: "seq1qrecipient",
    amountUnits: "500000",
    status: "minted",
    steps: { mintTxid: "mint-1", sendTxid: "send-1" },
  };
  bridge.state.data.solDeposits[`sig-legacy-dep-2:${canonicalAta}`] = {
    sig: "sig-legacy-dep-2",
    address: intentAddr,
    scanAddress: canonicalAta,
    mint: MINT,
    decimals: 6,
    tokenProgram: TOKEN_PROGRAM,
    seqAddress: "seq1qrecipient",
    amountUnits: "400000",
    status: "minted",
    steps: { mintTxid: "mint-2", sendTxid: "send-2" },
  };
  bridge.state.data.solWrapIntents[intentAddr].scans = {
    [canonicalAta]: {
      seen: ["sig-legacy-dep-1", "sig-legacy-sweep-1", "sig-legacy-dep-2", "sig-legacy-sweep-2"],
      until: "sig-legacy-sweep-2",
    },
  };
  bridge.state.data.solWrapIntents[intentAddr].sweeps = {
    [canonicalAta]: { signature: "sig-legacy-sweep-2", lastValidBlockHeight: 80 },
  };

  // Even if sweepSolIntents runs before processSolDeposits on the first post-upgrade tick,
  // it waits for scanSolDeposits to baseline the legacy stream rather than sweeping unseen funds early.
  await bridge.sweepSolIntents();
  assert.equal(sentTxs.length, 0);

  // processSolDeposits baselines the overwritten 500,000 sweep and credits the full 300,000 new deposit.
  await bridge.processSolDeposits();
  assert.equal(bridge.mintedCalls.length, 1);
  assert.equal(bridge.mintedCalls[0].sig, "sig-new-300k");
  assert.equal(bridge.mintedCalls[0].units, 300_000n);
  const newDep = bridge.state.data.solDeposits[`sig-new-300k:${canonicalAta}`];
  assert.equal(newDep.status, "minted");
  assert.equal(
    bridge.state.data.solWrapIntents[intentAddr].backingBaselines[canonicalAta].legacySweptUnits,
    "500000"
  );

  // Subsequent sweep archives sig-legacy-sweep-2 and sweeps the 300,000 deposit into sweepHistory.
  await bridge.sweepSolIntents();
  assert.equal(sentTxs.length, 1);
  assert.equal(bridge.state.data.solWrapIntents[intentAddr].sweepHistory[canonicalAta].length, 2);
});
