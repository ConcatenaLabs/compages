import crypto from "node:crypto";
import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { Cctp, isEvmCctpChain, NON_EVM_CCTP_DOMAINS } from "../lib/cctp.js";
import {
  accountDiscriminator,
  cctpPdas,
  usedNonceAddress,
  parseMessageV2,
  parseBurnBodyV2,
  DEVNET_USDC_MINT,
  MESSAGE_TRANSMITTER_V2,
  TOKEN_MESSENGER_MINTER_V2,
} from "../lib/cctp-sol.js";
import {
  Sol,
  ataAddress,
  b58decode,
  b58encode,
  keypairFromSeed,
  TOKEN_PROGRAM,
} from "../lib/sol.js";
import { Bridge, unifiedKeyOf } from "../lib/bridge.js";
import { startApi } from "../lib/api.js";

const fx = JSON.parse(fs.readFileSync(new URL("./fixtures/cctp-sol.json", import.meta.url)));

const ETH_ADDR = "0x15B3c97eD82C62b7828A775456Bd75e67A8eC42C";
const VAULT_ADDR = "0xd72AF53b4F0551a25072cc72a29f699ed9d8ED41";
const ETH_USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const USDC_ASSET_ID = "ee".repeat(32);
const SOL_USER = keypairFromSeed(crypto.createHash("sha256").update("sol-unwrap-user").digest()).address;
const FEE_RECIPIENT = keypairFromSeed(crypto.createHash("sha256").update("cctp-fee-recipient").digest());

function buildTokenMessengerAccountBytes(feeRecipientPubkey) {
  const buf = Buffer.alloc(177);
  accountDiscriminator("TokenMessenger").copy(buf, 0);
  buf.writeUInt32LE(1, 104);
  buf[108] = 255;
  Buffer.from(b58decode(feeRecipientPubkey)).copy(buf, 109);
  return buf;
}

function makeHarness({
  cctpChains = undefined,
  solRelayDeployed = false,
  solTreasuryLamports = 100_000_000n,
  solTreasuryUsdc = 5_000_000n,
  solLedgerUsdc = "5000000",
  ethLedgerUsdc = "500000000",
} = {}) {
  const sol = new Sol("http://127.0.0.1:0", Buffer.alloc(32, 0x22));
  sol.clusterGenesis = "FakeGenesis11111111111111111111111111111111";
  sol.ensureCluster = async () => sol.clusterGenesis;

  const accounts = new Map();
  const pdas = cctpPdas({ mint: DEVNET_USDC_MINT });
  const setSolRelayDeployed = (deployed) => {
    if (deployed) {
      accounts.set(pdas.messageTransmitter, {
        owner: MESSAGE_TRANSMITTER_V2,
        data: [Buffer.alloc(64).toString("base64"), "base64"],
      });
      accounts.set(pdas.tokenMessenger, {
        owner: TOKEN_MESSENGER_MINTER_V2,
        data: [buildTokenMessengerAccountBytes(FEE_RECIPIENT.address).toString("base64"), "base64"],
      });
    } else {
      accounts.delete(pdas.messageTransmitter);
      accounts.delete(pdas.tokenMessenger);
    }
  };
  setSolRelayDeployed(solRelayDeployed);

  let liveLamports = solTreasuryLamports;
  let liveUsdc = solTreasuryUsdc;
  const sentSolTxs = [];
  const sigFates = new Map();

  sol.balance = async (addr) => (addr === sol.treasury.address ? liveLamports : 0n);
  sol.escrowBalance = async (owner, mint) =>
    owner === sol.treasury.address && mint === DEVNET_USDC_MINT ? liveUsdc : 0n;
  sol.blockHeight = async () => 200;
  sol.signatureStatus = async (sig) => sigFates.get(sig) ?? null;
  sol.latestBlockhash = async () => ({ blockhash: SOL_USER, lastValidBlockHeight: 250 });
  sol.send = async (txBytes) => {
    sentSolTxs.push(txBytes);
    return "sent-sol-sig";
  };
  sol.rpc = async (method, params) => {
    if (method === "getAccountInfo") {
      return { value: accounts.get(params[0]) ?? null };
    }
    throw new Error(`unexpected sol rpc ${method}`);
  };

  let addrCounter = 0;
  const seq = {
    async call(method) {
      if (method === "getnewaddress") return `seq1qintent${++addrCounter}`;
      throw new Error(`unexpected seq call ${method}`);
    },
    async node(method) {
      throw new Error(`unexpected seq node ${method}`);
    },
  };

  const payOutCalls = [];
  let destroyCalls = 0;
  const vault = {
    async processedRedemptions() {
      return false;
    },
    async cctpUsdc() {
      return ETH_USDC;
    },
    async getAddress() {
      return VAULT_ADDR;
    },
  };
  const eth = {
    wallet: ethers.Wallet.createRandom(),
    provider: {
      async getBlockNumber() {
        return 1000;
      },
    },
    vaultFor() {
      return vault;
    },
    async vaultVersion() {
      return 3;
    },
  };

  const cfg = {
    apiHost: "127.0.0.1",
    apiPort: 0,
    ethChainId: 11155111,
    ethChainName: "Sepolia",
    seqChainLabel: "sequentia-testnet",
    solChainLabel: "solana-devnet",
    solChainName: "Solana devnet",
    vaultAddress: VAULT_ADDR,
    btcAnchorConfirmations: 3,
    cctp: {
      enabled: true,
      solUsdcMint: DEVNET_USDC_MINT,
      ...(cctpChains ? { chains: cctpChains } : {}),
    },
  };

  const uKey = unifiedKeyOf("USDC");
  const ethTokenKey = `11155111:${ETH_USDC.toLowerCase()}`;
  const solTokenKey = `solana-devnet:${DEVNET_USDC_MINT}`;

  const state = {
    data: {
      mappings: {
        [uKey]: {
          tokenKey: uKey,
          unified: true,
          assetId: USDC_ASSET_ID,
          symbol: "USDC",
          name: "USD Coin",
          precision: 6,
          contract: { ticker: "USDC.e" },
          mintedSats: "505000000",
          sources: {
            [ethTokenKey]: {
              tokenKey: ethTokenKey,
              chainId: 11155111,
              token: ETH_USDC.toLowerCase(),
              vault: VAULT_ADDR,
              decimals: 6,
              escrowedUnits: ethLedgerUsdc,
            },
            [solTokenKey]: {
              tokenKey: solTokenKey,
              chainId: "solana-devnet",
              token: DEVNET_USDC_MINT,
              decimals: 6,
              tokenProgram: TOKEN_PROGRAM,
              escrowedUnits: solLedgerUsdc,
            },
          },
        },
      },
      deposits: {},
      solDeposits: {},
      redeemIntents: {},
      redemptions: {},
      solWrapIntents: {},
      solRedeemIntents: {},
      solRedemptions: {},
      leafIntents: {},
      halts: {},
    },
    save() {},
  };

  const bridge = Object.create(Bridge.prototype);
  bridge.cfg = cfg;
  bridge.eth = eth;
  bridge.seq = seq;
  bridge.sol = sol;
  bridge.state = state;
  bridge.logs = [];
  bridge.log = (msg) => bridge.logs.push(msg);
  bridge.recordLocks = new Set();
  bridge.burnFinality = async () => ({ final: true, reason: "3/3 Bitcoin-anchor confirmations", depth: 3, need: 3, kind: "bitcoin" });
  bridge.payOut = async (rec, _vault, args, method = "release") => {
    payOutCalls.push({ key: rec.key, method, args });
    return { paid: `0x${"ab".repeat(32)}`, viaCctp: method === "releaseCctp" };
  };
  bridge.destroyRedeemed = async (rec) => {
    destroyCalls += 1;
    rec.destroyTxid = "dd".repeat(32);
    rec.status = "completed";
  };
  bridge.cctp = new Cctp(cfg, bridge);

  return {
    cfg,
    eth,
    seq,
    sol,
    state,
    bridge,
    accounts,
    pdas,
    sentSolTxs,
    sigFates,
    payOutCalls,
    getDestroyCalls: () => destroyCalls,
    setSolRelayDeployed,
    setSolLiquidity: ({ lamports, usdc, ledger }) => {
      if (lamports !== undefined) liveLamports = lamports;
      if (usdc !== undefined) liveUsdc = usdc;
      if (ledger !== undefined) state.data.mappings[uKey].sources[solTokenKey].escrowedUnits = String(ledger);
    },
    mapping: state.data.mappings[uKey],
    ethTokenKey,
    solTokenKey,
  };
}

async function listenServer(cfg, eth, seq, state, bridge) {
  const server = startApi(cfg, eth, seq, state, bridge, () => {});
  if (!server.listening) {
    await new Promise((resolve) => server.once("listening", resolve));
  }
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test("POST /api/redeem and createRedeemIntent reject Solana and all non-EVM CCTP destination domains", async (t) => {
  const h = makeHarness({
    cctpChains: [
      { domain: 6, name: "Base Sepolia", chainId: 84532, usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
      // Even if a deployment lists Solana or another non-EVM chain in cctp.chains,
      // EVM redeem intents must reject it rather than zero-padding a 20-byte 0x address.
      { domain: 5, name: "Solana Devnet", chainId: 103, usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
      { domain: 8, name: "Sui Testnet", chainId: 101, usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
      { domain: 99, name: "Custom Non-EVM", evm: false, chainId: 999, usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
      { domain: 98, name: "Missing EVM USDC", chainId: 998, usdc: DEVNET_USDC_MINT },
    ],
  });
  const api = await listenServer(h.cfg, h.eth, h.seq, h.state, h.bridge);
  t.after(() => api.close());

  for (const d of NON_EVM_CCTP_DOMAINS) {
    assert.equal(isEvmCctpChain({ domain: d, chainId: 1, usdc: ETH_USDC }), false);
  }

  for (const badDomain of [5, 4, 8, 9, 25, 99, 98, -1, 1.5, true, ""]) {
    const res = await fetch(`${api.baseUrl}/api/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ethAddress: ETH_ADDR, destinationDomain: badDomain }),
    });
    assert.equal(res.status, 400, `expected 400 for destinationDomain=${JSON.stringify(badDomain)}`);
    const body = await res.json();
    assert.ok(body.error);
  }

  // Domain 0 (Ethereum) and Domain 6 (Base Sepolia, valid EVM chain) succeed.
  const resEth = await fetch(`${api.baseUrl}/api/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ethAddress: ETH_ADDR, destinationDomain: 0 }),
  });
  assert.equal(resEth.status, 200);

  const resBase = await fetch(`${api.baseUrl}/api/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ethAddress: ETH_ADDR, destinationDomain: 6 }),
  });
  assert.equal(resBase.status, 200);
  const baseJson = await resBase.json();
  assert.equal(baseJson.destinationDomain, 6);
});

test("releaseRedemption defensively blocks pre-existing non-EVM CCTP domain records before depositForBurn", async () => {
  const h = makeHarness({
    cctpChains: [
      { domain: 6, name: "Base Sepolia", chainId: 84532, usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
      { domain: 5, name: "Solana Devnet", chainId: 103, usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
    ],
  });

  // Pre-existing or manually mutated state record targeting Solana domain 5 on EVM redeem.
  const badRec = {
    key: `${"11".repeat(32)}:0`,
    txid: "11".repeat(32),
    vout: 0,
    seqAddress: "seq1qredeem5",
    ethAddress: ETH_ADDR,
    destinationDomain: 5,
    assetId: USDC_ASSET_ID,
    tokenKey: h.ethTokenKey,
    vault: VAULT_ADDR,
    symbol: "USDC",
    sats: "10000000",
    amountUnits: "10000000",
    status: "new",
  };
  h.state.data.redemptions[badRec.key] = badRec;

  await h.bridge.releaseRedemption(badRec, h.mapping);
  assert.equal(badRec.status, "release_failed_manual");
  assert.match(badRec.error, /non-EVM/);
  assert.equal(h.payOutCalls.length, 0, "must never invoke releaseCctp / depositForBurn for domain 5");
  assert.equal(h.getDestroyCalls(), 0, "must never burn user Sequentia tokens when release is refused");

  // Valid EVM domain 6 proceeds to releaseCctp with zero-padded 20-byte EVM recipient.
  const goodRec = {
    ...badRec,
    key: `${"22".repeat(32)}:0`,
    txid: "22".repeat(32),
    destinationDomain: 6,
    status: "new",
  };
  delete goodRec.error;
  h.state.data.redemptions[goodRec.key] = goodRec;

  await h.bridge.releaseRedemption(goodRec, h.mapping);
  assert.equal(h.payOutCalls.length, 1);
  assert.equal(h.payOutCalls[0].method, "releaseCctp");
  assert.equal(h.payOutCalls[0].args[1], 6);
  assert.equal(h.payOutCalls[0].args[2], ethers.zeroPadValue(ETH_ADDR, 32));
  assert.equal(h.getDestroyCalls(), 1);
});

test("POST /api/sol/unwrap, handleSolRedemptionLocked, and releaseSolViaCctp refuse float-exceeding unwraps when Solana CCTP relay is unavailable", async (t) => {
  const h = makeHarness({
    solRelayDeployed: false,
    solTreasuryUsdc: 5_000_000n, // 5 USDC float
    solLedgerUsdc: "5000000",
    ethLedgerUsdc: "500000000",
  });
  const api = await listenServer(h.cfg, h.eth, h.seq, h.state, h.bridge);
  t.after(() => api.close());

  assert.equal(await h.bridge.cctp.canRelayToSolana(DEVNET_USDC_MINT), false);

  // 1. Unwrap of 20 USDC (> 5 USDC float) via /api/sol/unwrap is cleanly refused (HTTP 503)
  //    when Solana MessageTransmitterV2 receiveMessage relay is unavailable.
  const resOver = await fetch(`${api.baseUrl}/api/sol/unwrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ solAddress: SOL_USER, symbol: "USDC", amountUnits: "20000000" }),
  });
  assert.equal(resOver.status, 503);
  const overBody = await resOver.json();
  assert.match(overBody.error, /exceeds live Solana treasury liquidity.*no Solana CCTP receiveMessage relay/i);

  // 2. Unwrap of 4 USDC (<= 5 USDC live float) succeeds (HTTP 200).
  const resFit = await fetch(`${api.baseUrl}/api/sol/unwrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ solAddress: SOL_USER, symbol: "USDC", amountUnits: "4000000" }),
  });
  assert.equal(resFit.status, 200);

  // 3. When Solana treasury float is 0 and no Solana CCTP relay is deployed, even a bare
  //    { solAddress } unwrap request is refused (HTTP 503).
  h.setSolLiquidity({ usdc: 0n, ledger: "0" });
  const freshUser = keypairFromSeed(crypto.createHash("sha256").update("sol-user-2").digest()).address;
  const resZeroFloat = await fetch(`${api.baseUrl}/api/sol/unwrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ solAddress: freshUser }),
  });
  assert.equal(resZeroFloat.status, 503);
  const zeroBody = await resZeroFloat.json();
  assert.match(zeroBody.error, /no Solana CCTP receiveMessage relay/i);

  // 4. handleSolRedemptionLocked parks a 20 USDC redemption in awaiting_liquidity
  //    instead of routing to Ethereum CCTP burn when relay is unavailable.
  h.setSolLiquidity({ usdc: 5_000_000n, ledger: "5000000" });
  const rec = {
    key: `${"33".repeat(32)}:0`,
    txid: "33".repeat(32),
    vout: 0,
    seqAddress: "seq1qsolredeem",
    solAddress: SOL_USER,
    assetId: USDC_ASSET_ID,
    sats: "20000000",
    status: "awaiting_finality",
  };
  h.state.data.solRedemptions[rec.key] = rec;
  await h.bridge.handleSolRedemptionLocked(rec);
  assert.equal(rec.status, "awaiting_liquidity");
  assert.equal(rec.viaCctp, undefined);
  assert.equal(h.payOutCalls.length, 0);
  assert.equal(h.getDestroyCalls(), 0);

  // 5. Defensive guard inside releaseSolViaCctp: even if a record already had
  //    viaCctp=true persisted in state, releaseSolViaCctp refuses to burn on
  //    Ethereum or Sequentia when Solana CCTP relay is unavailable.
  const preRouted = {
    key: `${"44".repeat(32)}:0`,
    txid: "44".repeat(32),
    vout: 0,
    seqAddress: "seq1qsolredeem",
    solAddress: SOL_USER,
    assetId: USDC_ASSET_ID,
    tokenKey: h.solTokenKey,
    payTokenKey: h.ethTokenKey,
    payVault: VAULT_ADDR,
    solMint: DEVNET_USDC_MINT,
    viaCctp: true,
    sats: "20000000",
    amountUnits: "20000000",
    status: "new",
  };
  h.state.data.solRedemptions[preRouted.key] = preRouted;
  await h.bridge.releaseSolViaCctp(preRouted, h.mapping);
  assert.equal(preRouted.status, "awaiting_liquidity");
  assert.equal(preRouted.viaCctp, undefined);
  assert.equal(h.payOutCalls.length, 0);
  assert.equal(h.getDestroyCalls(), 0);

  // 6. Once Circle's Solana MessageTransmitterV2 + TokenMessengerMinterV2 state accounts
  //    are live on-chain, canRelayToSolana becomes true and /api/sol/unwrap allows > float!
  h.setSolRelayDeployed(true);
  assert.equal(await h.bridge.cctp.canRelayToSolana(DEVNET_USDC_MINT), true);
  const resWithRelay = await fetch(`${api.baseUrl}/api/sol/unwrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ solAddress: freshUser, symbol: "USDC", amountUnits: "20000000" }),
  });
  assert.equal(resWithRelay.status, 200);
});

test("Cctp.advanceOutbound tracks attestations and relays receiveMessage for solRedemptions", async () => {
  const h = makeHarness({
    solRelayDeployed: true,
    solTreasuryUsdc: 5_000_000n,
    solLedgerUsdc: "5000000",
    ethLedgerUsdc: "500000000",
  });

  // Use the real devnet Ethereum -> Solana V2 burn message fixture from cctp-sol.json.
  const irisFixture = fx.iris[1].raw;
  const parsedHeader = parseMessageV2(irisFixture.message);
  const parsedBody = parseBurnBodyV2(parsedHeader.body);
  const recipientAta = b58encode(parsedBody.mintRecipient);
  const usedNoncePda = usedNonceAddress(parsedHeader.nonce);
  const burnTxHash = `0x${"55".repeat(32)}`;

  const solRec = {
    key: `${"66".repeat(32)}:0`,
    txid: "66".repeat(32),
    vout: 0,
    seqAddress: "seq1qsolunwrap",
    solAddress: SOL_USER,
    assetId: USDC_ASSET_ID,
    sats: "20000000",
    status: "released",
    viaCctp: true,
    cctpOut: {
      domain: 5,
      burnTx: burnTxHash,
      owner: SOL_USER,
      mint: DEVNET_USDC_MINT,
      stage: "attesting",
    },
  };
  h.state.data.solRedemptions[solRec.key] = solRec;

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.match(String(url), new RegExp(`/v2/messages/0\\?transactionHash=${burnTxHash}`));
    return {
      status: 200,
      ok: true,
      text: async () =>
        JSON.stringify({
          messages: [
            {
              ...irisFixture,
              destinationMintTxHash: null,
            },
          ],
        }),
    };
  };

  try {
    // Pass 1: recipient ATA does not exist yet -> fetches attestation, sends ataCreateIdempotent, persists ataTx.
    await h.bridge.cctp.advanceOutbound();
    assert.equal(solRec.cctpOut.message, irisFixture.message);
    assert.equal(solRec.cctpOut.attestation, irisFixture.attestation);
    assert.equal(solRec.cctpOut.stage, "claimable");
    assert.ok(solRec.cctpOut.ataTx?.signature);
    assert.equal(h.sentSolTxs.length, 1);

    // Pass 2: ATA now exists on Solana -> sends receive_message transaction and persists solTx.
    h.accounts.set(recipientAta, { owner: TOKEN_PROGRAM, data: ["", "base64"] });
    await h.bridge.cctp.advanceOutbound();
    assert.equal(solRec.cctpOut.ataReady, true);
    assert.ok(solRec.cctpOut.solTx?.signature);
    assert.equal(h.sentSolTxs.length, 2);
    const receiveSig = solRec.cctpOut.solTx.signature;

    // Pass 3: receive_message transaction landed (and UsedNonce PDA exists) -> transitions to claimed!
    h.sigFates.set(receiveSig, { confirmationStatus: "finalized", err: null });
    h.accounts.set(usedNoncePda, { owner: MESSAGE_TRANSMITTER_V2, data: ["01", "base64"] });
    await h.bridge.cctp.advanceOutbound();
    assert.equal(solRec.cctpOut.stage, "claimed");
    assert.equal(solRec.cctpOut.claimTx, receiveSig);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("releaseSolViaCctp never abandons CCTP back to Solana treasury payout once an Ethereum send was attempted", async () => {
  const h = makeHarness({
    solRelayDeployed: true,
    solTreasuryUsdc: 5_000_000n,
    solLedgerUsdc: "5000000",
    ethLedgerUsdc: "500000000",
  });

  // Override payOut and sentTxState to simulate an Ethereum releaseCctp tx that is broadcast,
  // times out waiting to mine, and is subsequently reported as "dropped" or "replaced".
  let ethSendCount = 0;
  let txFate = "pending";
  h.eth.sentTxState = async () => txFate;
  h.bridge.payOut = async (rec, _vault, args, method) => {
    ethSendCount += 1;
    h.payOutCalls.push({ key: rec.key, method, args });
    rec.ethTx = {
      hash: `0x${String(ethSendCount).padStart(64, "a")}`,
      nonce: 7,
      sentAt: new Date().toISOString(),
    };
    rec.ethPayoutAttempted = true;
    if (ethSendCount === 1) return {}; // broadcast, not mined yet
    return { paid: rec.ethTx.hash, viaCctp: true };
  };

  const rec = {
    key: `${"77".repeat(32)}:0`,
    txid: "77".repeat(32),
    vout: 0,
    seqAddress: "seq1qsolcctp",
    solAddress: SOL_USER,
    assetId: USDC_ASSET_ID,
    sats: "20000000",
    status: "awaiting_finality",
  };
  h.state.data.solRedemptions[rec.key] = rec;

  // Tick 1: Solana float (5 USDC) < 20 USDC and relay is deployed -> routes viaCctp and sends Eth tx #1.
  await h.bridge.handleSolRedemptionLocked(rec);
  assert.equal(rec.viaCctp, true);
  assert.equal(rec.status, "releasing");
  assert.equal(rec.ethPayoutAttempted, true);
  assert.equal(ethSendCount, 1);
  assert.equal(h.sentSolTxs.length, 0);

  // Tick 2: Eth tx #1 is reported "dropped", Solana relay check transiently goes down, AND
  // Solana treasury is topped up to 50 USDC. Must NEVER fall back to Solana treasury payout!
  txFate = "dropped";
  h.setSolRelayDeployed(false);
  h.setSolLiquidity({ usdc: 50_000_000n, ledger: "50000000" });

  await h.bridge.advanceSolRedemptions();
  assert.equal(rec.viaCctp, true, "must never delete viaCctp after an Ethereum payout attempt");
  assert.equal(h.sentSolTxs.length, 0, "must never send a duplicate Solana treasury release");
  assert.equal(ethSendCount, 2, "must re-send strictly on the replay-guarded Ethereum vault path");
  assert.equal(rec.status, "completed");
});

test("POST /api/sol/unwrap returns existing intent immediately for returning users and bounds RPC calls when exhausted", async (t) => {
  const h = makeHarness({
    solRelayDeployed: false,
    solTreasuryUsdc: 0n,
    solLedgerUsdc: "0",
    ethLedgerUsdc: "0",
  });

  // Populate 200 watched solWrapIntents and an existing solRedeemIntent for SOL_USER.
  for (let i = 0; i < 200; i++) {
    const addr = h.sol.depositKeypair(i).address;
    h.state.data.solWrapIntents[addr] = {
      index: i,
      seqAddress: `seq1qwrap${i}`,
      createdAt: new Date().toISOString(),
    };
  }
  h.state.data.solRedeemIntents["seq1qexistingunwrap"] = {
    solAddress: SOL_USER,
    createdAt: new Date().toISOString(),
  };

  let balanceCalls = 0;
  let treasuryEscrowCalls = 0;
  let intentEscrowCalls = 0;
  const origBalance = h.sol.balance.bind(h.sol);
  const origEscrow = h.sol.escrowBalance.bind(h.sol);
  h.sol.balance = async (addr) => {
    balanceCalls += 1;
    return origBalance(addr);
  };
  h.sol.escrowBalance = async (owner, mint, prog) => {
    if (owner === h.sol.treasury.address) treasuryEscrowCalls += 1;
    else intentEscrowCalls += 1;
    return origEscrow(owner, mint, prog);
  };

  const api = await listenServer(h.cfg, h.eth, h.seq, h.state, h.bridge);
  t.after(() => api.close());

  // 1. Returning user gets their existing unwrap address immediately (HTTP 200, 0 balance RPC calls)
  //    even while treasury liquidity is exhausted.
  const resReturning = await fetch(`${api.baseUrl}/api/sol/unwrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ solAddress: SOL_USER }),
  });
  assert.equal(resReturning.status, 200);
  const returningJson = await resReturning.json();
  assert.equal(returningJson.seqAddress, "seq1qexistingunwrap");
  assert.equal(balanceCalls, 0);
  assert.equal(treasuryEscrowCalls, 0);
  assert.equal(intentEscrowCalls, 0);

  // 2. Fresh user when liquidity is exhausted gets HTTP 503 checking only the single treasury ATA
  //    (never scanning the 200 solWrapIntents).
  const freshUser = keypairFromSeed(crypto.createHash("sha256").update("sol-fresh-unwrap").digest()).address;
  const resFresh = await fetch(`${api.baseUrl}/api/sol/unwrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ solAddress: freshUser }),
  });
  assert.equal(resFresh.status, 503);
  assert.equal(treasuryEscrowCalls, 1);
  assert.equal(intentEscrowCalls, 0);
  assert.ok(balanceCalls <= 2);
});
