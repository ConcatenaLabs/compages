// OFT receiver deposits: attribute them from OftDeposit, park a deposit the
// log does not explain, record OftUnrecognized, and never vault.refund one.
// Run: npm test
import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { Bridge, normalizeOftReceivers } from "../lib/bridge.js";
import { OFT_RECEIVER_ABI } from "../lib/eth.js";
import { resolveRecord } from "../lib/api.js";

const VAULT = "0x1111111111111111111111111111111111111111";
const OFT = "0x2222222222222222222222222222222222222222";
const EOA = "0x3333333333333333333333333333333333333333";
const TOKEN = "0x4444444444444444444444444444444444444444";
const SENDER = ethers.zeroPadValue(EOA, 32);
const GUID = "0x" + "ab".repeat(32);
const OTHER_GUID = "0x" + "cd".repeat(32);
const TX = "0x" + "11".repeat(32);

const OFT_IFACE = new ethers.Interface(OFT_RECEIVER_ABI);

function bridge(extra = {}) {
  const b = Object.create(Bridge.prototype);
  b.cfg = {
    ethChainId: 1,
    vaultAddress: VAULT,
    oftReceivers: [OFT],
    ethFinality: "confirmations",
    ethConfirmations: 0,
    ...extra,
  };
  b.log = () => {};
  b.phases = {};
  b.state = {
    data: {
      deposits: {},
      solDeposits: {},
      redemptions: {},
      solRedemptions: {},
      mappings: {},
      halted: {},
    },
    saves: 0,
    save() {
      this.saves++;
    },
  };
  b.eth = {
    vaultAddresses: [],
    provider: {
      getBlockNumber: async () => 10,
      getTransactionReceipt: async () => {
        throw new Error("receipt was not expected");
      },
      getBalance: async () => 10n ** 18n,
    },
    wallet: { address: EOA },
  };
  return b;
}

function depositEvent({ nonce = 7n, from = ethers.getAddress(OFT), amount = 1000n, tx = TX, seq = "seq1qdest" } = {}) {
  return {
    args: { nonce, token: TOKEN, from, amount, sequentiaAddress: seq },
    transactionHash: tx,
    blockNumber: 42,
  };
}

function oftLog({
  address = ethers.getAddress(OFT),
  nonce = 7n,
  srcEid = 30101,
  sender = SENDER,
  guid = GUID,
  amount = 1000n,
} = {}) {
  const encoded = OFT_IFACE.encodeEventLog("OftDeposit", [nonce, srcEid, sender, guid, amount]);
  return { address, topics: encoded.topics, data: encoded.data };
}

function unrecognizedEvent({ guid = GUID, amount = 500n, composeMsg = "0xabcdef", tx = TX, blockNumber = 9 } = {}) {
  return {
    args: { srcEid: 30101, sender: SENDER, guid, amount, composeMsg },
    transactionHash: tx,
    blockNumber,
  };
}

test("oftReceivers are lowercased, de-duplicated, and refused when malformed", () => {
  const checksum = ethers.getAddress(OFT);
  const bareHex = OFT.slice(2);
  assert.deepEqual(normalizeOftReceivers(null), []);
  assert.deepEqual(normalizeOftReceivers(undefined), []);
  assert.deepEqual(normalizeOftReceivers([checksum, OFT, bareHex, EOA, `  ${checksum}  `]), [OFT, EOA]);
  assert.throws(() => normalizeOftReceivers("nope"), /list of addresses/);
  assert.throws(() => normalizeOftReceivers(["0x1234"]), /not an Ethereum address/);

  const unprefixed = bridge({ oftReceivers: [bareHex] });
  assert.equal(unprefixed.isOftSender(ethers.getAddress(OFT)), true, "bare 40-hex receiver matches 0x event sender");

  const built = new Bridge({ oftReceivers: [checksum, OFT] }, null, null, { data: {} }, () => {});
  assert.deepEqual(built.oftReceivers, [OFT]);
  assert.deepEqual(new Bridge({}, null, null, { data: {} }, () => {}).oftReceivers, []);
  assert.throws(() => new Bridge({ oftReceivers: {} }, null, null, { data: {} }, () => {}), /list of addresses/);

  const bare = Object.create(Bridge.prototype);
  bare.cfg = { oftReceivers: [checksum] };
  assert.deepEqual(bare.oftReceiverAddresses(), [OFT]);
  bare.oftReceivers = [];
  assert.deepEqual(bare.oftReceiverAddresses(), [], "a constructed list wins over config");

  const listed = bridge({ oftReceivers: [ethers.ZeroAddress, OFT] });
  assert.equal(listed.isOftSender(ethers.ZeroAddress), false, "a CCTP deposit is not an OFT deposit");
  assert.equal(listed.isOftSender(ethers.getAddress(OFT)), true);
  assert.equal(listed.isOftSender(EOA), false);
  assert.equal(listed.isOftDeposit({ from: EOA, oft: { receiver: OFT } }), true);
  assert.equal(listed.isOftDeposit({ from: EOA }), false);
});

test("the receiver ABI matches CompagesOftReceiver", () => {
  const sol = fs.readFileSync(new URL("../../contracts/src/CompagesOftReceiver.sol", import.meta.url), "utf8");
  assert.match(sol, /event OftDeposit\(uint256 indexed nonce, uint32 indexed srcEid, bytes32 sender, bytes32 guid, uint256 amount\);/);
  assert.match(
    sol,
    /event OftUnrecognized\(uint32 indexed srcEid, bytes32 sender, bytes32 guid, uint256 amount, bytes composeMsg\);/
  );
  const dep = OFT_IFACE.getEvent("OftDeposit");
  const un = OFT_IFACE.getEvent("OftUnrecognized");
  assert.equal(dep.topicHash, ethers.id("OftDeposit(uint256,uint32,bytes32,bytes32,uint256)"));
  assert.equal(un.topicHash, ethers.id("OftUnrecognized(uint32,bytes32,bytes32,uint256,bytes)"));
  assert.deepEqual(
    dep.inputs.map((i) => [i.name, i.type, Boolean(i.indexed)]),
    [
      ["nonce", "uint256", true],
      ["srcEid", "uint32", true],
      ["sender", "bytes32", false],
      ["guid", "bytes32", false],
      ["amount", "uint256", false],
    ]
  );
  assert.equal(Boolean(un.inputs[1].indexed), false, "sender is not indexed");
  assert.equal(un.inputs[4].name, "composeMsg");
});

test("a deposit from a receiver records OftDeposit and is minted", async () => {
  const b = bridge();
  let receipts = 0;
  b.eth.provider.getTransactionReceipt = async (hash) => {
    receipts++;
    assert.equal(hash, TX);
    return {
      logs: [
        oftLog({ address: EOA }),
        { address: OFT, topics: ["0x" + "00".repeat(32)], data: "0x" },
        oftLog(),
      ],
    };
  };
  let mints = 0;
  b.mintDeposit = async (dep) => {
    mints++;
    dep.status = "minted";
  };
  await b.handleDeposit(depositEvent(), VAULT);
  const dep = b.state.data.deposits["7"];
  assert.equal(mints, 1);
  assert.equal(receipts, 1);
  assert.equal(dep.status, "minted");
  assert.equal(dep.from, ethers.getAddress(OFT));
  assert.deepEqual(dep.oft, {
    receiver: OFT,
    srcEid: 30101,
    sender: SENDER,
    guid: GUID,
    amount: "1000",
  });

  b.eth.provider.getTransactionReceipt = async () => {
    throw new Error("a seen deposit must not be fetched again");
  };
  await b.handleDeposit(depositEvent({ tx: "0x" + "22".repeat(32) }), VAULT);
  assert.equal(Object.keys(b.state.data.deposits).length, 1);
  assert.equal(mints, 1);
  assert.deepEqual(b.depositConflicts, ["7"]);
});

test("a local depositor is not read as an OFT deposit", async () => {
  const b = bridge();
  let receipts = 0;
  b.eth.provider.getTransactionReceipt = async () => {
    receipts++;
    return { logs: [oftLog()] };
  };
  b.mintDeposit = async (dep) => {
    dep.status = "minted";
  };
  await b.handleDeposit(depositEvent({ from: ethers.getAddress(EOA), nonce: 3n }), VAULT);
  const dep = b.state.data.deposits["3"];
  assert.equal(receipts, 0);
  assert.equal(dep.oft, undefined);
  assert.equal(dep.status, "minted");
  assert.equal(dep.from, ethers.getAddress(EOA));
});

test("a receiver deposit whose receipt is not ready is left unrecorded", async () => {
  for (const receipt of [null, undefined, { logs: [] }, {}]) {
    const b = bridge();
    b.eth.provider.getTransactionReceipt = async () => receipt;
    b.mintDeposit = async () => {
      throw new Error("minted");
    };
    await assert.rejects(() => b.handleDeposit(depositEvent(), VAULT), /not available yet/);
    assert.equal(Object.keys(b.state.data.deposits).length, 0);
    assert.equal(b.state.saves, 0);
  }
});

test("a receiver deposit with no single matching OftDeposit is parked and not minted", async () => {
  const wrong = new ethers.Interface([
    "event OftDeposit(uint64 indexed nonce, uint32 indexed srcEid, bytes32 indexed sender, bytes32 guid, uint256 amount)",
  ]);
  const wrongEncoded = wrong.encodeEventLog("OftDeposit", [7n, 30101, SENDER, GUID, 1000n]);
  const cases = [
    ["no oft log", [{ address: VAULT, topics: ["0x" + "ee".repeat(32)], data: "0x" }]],
    ["amount differs", [oftLog({ amount: 999n })]],
    ["nonce differs", [oftLog({ nonce: 8n })]],
    ["log from another contract", [oftLog({ address: EOA })]],
    ["two matching logs", [oftLog(), oftLog()]],
    ["different event signature", [{ address: OFT, topics: wrongEncoded.topics, data: wrongEncoded.data }]],
  ];
  for (const [name, logs] of cases) {
    const b = bridge();
    b.eth.provider.getTransactionReceipt = async () => ({ logs });
    let mints = 0;
    b.mintDeposit = async () => {
      mints++;
    };
    await b.handleDeposit(depositEvent(), VAULT);
    const dep = b.state.data.deposits["7"];
    assert.equal(dep.status, "oft_review", name);
    assert.equal(dep.oft, undefined, name);
    assert.equal(dep.error, "OFT receiver deposit has no OftDeposit log matching its nonce and amount", name);
    assert.equal(mints, 0, name);
    assert.equal(Object.keys(b.state.data.deposits).length, 1, name);
  }
});

test("OftUnrecognized arrivals are recorded once, beside a CCTP unrecognized arrival", async () => {
  const b = bridge();
  b.state.data.lastEthBlock = 0;
  const oftEvents = [unrecognizedEvent({ composeMsg: "0xcompose-secret" })];
  const ranges = [];
  b._oftContracts = new Map([
    [
      OFT,
      {
        filters: { OftUnrecognized: () => ({ name: "OftUnrecognized" }), RebalancedIn: () => ({ name: "RebalancedIn" }) },
        queryFilter: async (filter, from, to) => {
          if (filter.name !== "OftUnrecognized") return [];
          ranges.push([from, to]);
          return oftEvents;
        },
      },
    ],
  ]);
  const cctpEv = {
    args: {
      cctpNonce: "0x" + "44".repeat(32),
      amount: 9n,
      sourceDomain: 6,
      sender: SENDER,
    },
    transactionHash: "0x" + "55".repeat(32),
    blockNumber: 8,
  };
  const vault = {
    filters: {
      Deposited: () => ({ name: "Deposited" }),
      CctpUnrecognized: () => ({ name: "CctpUnrecognized" }),
      Rebalanced: () => ({ name: "Rebalanced" }),
      RebalancedIn: () => ({ name: "RebalancedIn" }),
      LockedStablecoinBurned: () => ({ name: "LockedStablecoinBurned" }),
    },
    queryFilter: async (filter) => (filter.name === "CctpUnrecognized" ? [cctpEv] : []),
  };
  b.eth.vaultAddresses = [VAULT];
  b.eth.vaultFor = () => vault;
  b.eth.vaultVersion = async () => 3;

  await b.processDeposits();
  const key = `${OFT}:${GUID}`;
  const row = b.state.data.oftUnrecognized[key];
  assert.deepEqual(ranges, [[1, 10]]);
  assert.equal(b.state.data.lastEthBlock, 10);
  assert.equal(row.receiver, OFT);
  assert.equal(row.srcEid, 30101);
  assert.equal(row.sender, SENDER);
  assert.equal(row.guid, GUID);
  assert.equal(row.amount, "500");
  assert.equal(row.composeMsg, "0xcompose-secret");
  assert.equal(row.ethTxHash, TX);
  assert.equal(row.ethBlock, 9);
  assert.ok(b.state.data.deposits[`${VAULT}:cctp:${cctpEv.args.cctpNonce}`], "CCTP unrecognized is still recorded");
  assert.equal(Object.keys(b.state.data.oftUnrecognized).length, 1);
  const createdAt = row.createdAt;

  b.state.data.lastEthBlock = 0;
  await b.processDeposits();
  assert.equal(b.state.data.oftUnrecognized[key].createdAt, createdAt, "a re-scan does not file it twice");
  assert.equal(Object.keys(b.state.data.deposits).length, 1);

  oftEvents.push(unrecognizedEvent({ guid: OTHER_GUID, tx: "0x" + "66".repeat(32) }));
  b.state.data.lastEthBlock = 0;
  await b.processDeposits();
  assert.deepEqual(Object.keys(b.state.data.oftUnrecognized).sort(), [`${OFT}:${GUID}`, `${OFT}:${OTHER_GUID}`].sort());
  assert.equal(b.state.data.deposits[Object.keys(b.state.data.deposits).find((k) => k.startsWith(`${VAULT}:cctp:`))].status, "refund_pending");
  assert.equal(b.state.data.oftUnrecognized[key].status, undefined, "an OFT arrival is not auto-refunded");
});

test("an undeliverable OFT deposit is parked and never refunded by the vault", async () => {
  const b = bridge();
  const calls = [];
  b.eth.vaultFor = () => {
    calls.push("vaultFor");
    return {
      refund: () => {
        calls.push("refund");
      },
      refundViaCctp: () => {
        calls.push("refundViaCctp");
      },
      processedRedemptions: async () => {
        calls.push("processedRedemptions");
        return false;
      },
    };
  };
  b.driveQueued = async () => {
    calls.push("driveQueued");
  };
  b.settleSentTx = async () => {
    calls.push("settleSentTx");
  };
  b.payOut = async () => {
    calls.push("payOut");
    return { paid: "0xpay" };
  };
  const attributed = {
    nonce: "1",
    key: "1",
    from: ethers.getAddress(OFT),
    token: TOKEN,
    amountUnits: "1000",
    status: "refund_pending",
    oft: { receiver: OFT, srcEid: 30101, sender: SENDER, guid: GUID, amount: "1000" },
    steps: {},
  };
  const unattributed = {
    nonce: "2",
    key: "2",
    from: ethers.getAddress(OFT),
    token: TOKEN,
    amountUnits: "50",
    status: "refunding",
    steps: {},
  };
  const queued = {
    nonce: "3",
    key: "3",
    from: EOA,
    token: TOKEN,
    amountUnits: "7",
    status: "refund_queued",
    oft: { receiver: OFT, srcEid: 101, sender: SENDER, guid: OTHER_GUID, amount: "7" },
    steps: {},
  };
  b.state.data.deposits = { 1: attributed, 2: unattributed, 3: queued };
  await b.processRefunds();
  assert.deepEqual(calls, [], "no vault method and no payout runs for an OFT deposit");
  assert.equal(attributed.status, "refund_oft_manual");
  assert.equal(unattributed.status, "refund_oft_manual");
  assert.equal(queued.status, "refund_oft_manual");
  assert.equal(attributed.refundIdHex, undefined);
  assert.equal(
    attributed.refundManualReason,
    `OFT deposit from endpoint 30101 sender ${SENDER} must be returned on the source chain; a vault refund would pay ${OFT} and consume the refund id`
  );
  assert.equal(
    unattributed.refundManualReason,
    `deposit from OFT receiver ${OFT} has no source attribution; a vault refund would trap the tokens in the receiver`
  );
  assert.match(queued.refundManualReason, /endpoint 101/);
  const saves = b.state.saves;
  await b.processRefunds();
  assert.equal(b.state.saves, saves, "a parked deposit is left alone on the next pass");
  assert.equal(attributed.status, "refund_oft_manual");
});

test("a normal refund still pays the depositor in the same pass as an OFT park", async () => {
  const b = bridge();
  const calls = [];
  b.eth.vaultFor = () => ({
    processedRedemptions: async () => false,
    refund() {
      calls.push("refund");
    },
  });
  b.payOut = async (_dep, _vault, args, kind) => {
    calls.push(kind);
    assert.equal(kind, "refund");
    assert.equal(args.length, 4);
    assert.equal(args[1], EOA);
    return { paid: "0xpaid" };
  };
  b.state.data.deposits = {
    1: {
      nonce: "1",
      key: "1",
      from: OFT,
      token: TOKEN,
      amountUnits: "10",
      status: "refund_pending",
      oft: { receiver: OFT, srcEid: 1, sender: SENDER, guid: GUID, amount: "10" },
      steps: {},
    },
    2: {
      nonce: "2",
      key: "2",
      from: EOA,
      token: TOKEN,
      amountUnits: "20",
      status: "refund_pending",
      steps: {},
    },
  };
  await b.processRefunds();
  assert.deepEqual(calls, ["refund"]);
  assert.equal(b.state.data.deposits["1"].status, "refund_oft_manual");
  assert.equal(b.state.data.deposits["2"].status, "refunded");
});

test("minting an attributed OFT deposit that cannot be delivered parks a manual return", async () => {
  const b = bridge();
  b.seq = { node: async () => ({ isvalid: false }) };
  let vaults = 0;
  b.eth.vaultFor = () => {
    vaults++;
    throw new Error("vault");
  };
  b.payOut = async () => {
    throw new Error("payOut");
  };
  const dep = {
    nonce: "4",
    key: "4",
    tag: "deposit #4",
    from: ethers.getAddress(OFT),
    token: TOKEN,
    amountUnits: "1000",
    seqAddress: "not-an-address",
    status: "minting",
    oft: { receiver: OFT, srcEid: 30101, sender: SENDER, guid: GUID, amount: "1000" },
    steps: {},
  };
  b.state.data.deposits["4"] = dep;
  await b.mintDeposit(dep);
  assert.equal(dep.status, "refund_pending");
  assert.equal(dep.refundReason, "invalid Sequentia address");
  await b.processRefunds();
  assert.equal(dep.status, "refund_oft_manual");
  assert.equal(vaults, 0);
});

test("an unattributed OFT deposit is not minted, including after an operator retry", async () => {
  const b = bridge();
  b.seq = {
    node: async () => {
      throw new Error("seq was called");
    },
  };
  const dep = {
    nonce: "5",
    key: "5",
    tag: "deposit #5",
    from: OFT,
    token: TOKEN,
    amountUnits: "10",
    seqAddress: "seq1qdest",
    status: "minting",
    steps: {},
  };
  b.state.data.deposits["5"] = dep;
  await b.mintDeposit(dep);
  assert.equal(dep.status, "oft_review");
  assert.equal(dep.error, "OFT receiver deposit has no OftDeposit attribution; it was not minted");

  resolveRecord(b.state, () => {}, "deposits", "5", "retry", {});
  assert.equal(dep.status, "mint_retry");
  assert.equal(dep.error, undefined);
  await b.retryDeposits();
  assert.equal(dep.status, "oft_review");
  assert.match(dep.error, /no OftDeposit attribution/);
});

test("retrying a manual OFT return parks it again without paying the vault", async () => {
  const b = bridge();
  let vaults = 0;
  b.eth.vaultFor = () => {
    vaults++;
    return { refund() {}, processedRedemptions: async () => false };
  };
  const dep = {
    nonce: "6",
    key: "6",
    from: OFT,
    token: TOKEN,
    amountUnits: "10",
    status: "refund_oft_manual",
    refundManualReason: "old",
    oft: { receiver: OFT, srcEid: 9, sender: SENDER, guid: GUID, amount: "10" },
    steps: {},
    error: "stopped",
  };
  b.state.data.deposits["6"] = dep;
  resolveRecord(b.state, () => {}, "deposits", "6", "retry", {});
  assert.equal(dep.status, "refund_pending");
  await b.processRefunds();
  assert.equal(dep.status, "refund_oft_manual");
  assert.match(dep.refundManualReason, /endpoint 9/);
  assert.equal(vaults, 0);
});

test("health counts manual OFT returns, reviews, and unrecognized arrivals", async () => {
  const b = bridge();
  b.state.data.deposits = {
    a: { status: "refund_oft_manual", createdAt: new Date().toISOString() },
    b: { status: "oft_review", createdAt: new Date().toISOString() },
  };
  b.state.data.oftUnrecognized = {
    k: {
      receiver: OFT,
      srcEid: 30101,
      sender: SENDER,
      guid: GUID,
      amount: "5",
      composeMsg: "0xcompose-secret",
      ethTxHash: TX,
    },
  };
  const h = await b.health();
  assert.equal(h.status, "degraded");
  assert.deepEqual(h.oft, { unrecognized: 1, refundManual: 1, review: 1 });
  const keys = h.problems.map((p) => p.key).sort();
  assert.deepEqual(keys, ["oft:unrecognized", "records:deposits:oft_review", "records:deposits:refund_oft_manual"]);
  const detail = h.problems.find((p) => p.key === "oft:unrecognized").detail;
  assert.match(detail, new RegExp(OFT));
  assert.match(detail, /30101/);
  assert.match(detail, /amount 5/);
  assert.match(detail, new RegExp(TX));
  const published = JSON.stringify({ oft: h.oft, problems: h.problems });
  assert.equal(published.includes("0xcompose-secret"), false);
  assert.equal(b.state.data.oftUnrecognized.k.composeMsg, "0xcompose-secret");
});

test("newly configured OFT receiver scans from oftStartBlock and reconciles reorged tx metadata", async () => {
  const b = bridge({ oftStartBlock: 4 });
  b.state.data.lastEthBlock = 10;
  const queried = [];
  b.eth.provider.getBlockNumber = async () => 10;
  b.oftContract = () => ({
    filters: { OftUnrecognized: () => "f", RebalancedIn: () => "r" },
    queryFilter: async (f, from, to) => {
      if (f !== "f") return [];
      queried.push([from, to]);
      return [unrecognizedEvent({ guid: GUID, tx: TX, blockNumber: 6 })];
    },
  });
  await b.processDeposits();
  assert.deepEqual(queried, [[4, 10]]);
  assert.equal(b.state.data.oftLastBlocks[OFT], 10);
  const key = `${OFT}:${GUID}`;
  assert.equal(b.state.data.oftUnrecognized[key].ethTxHash, TX);
  assert.equal(b.state.data.oftUnrecognized[key].ethBlock, 6);

  // Reorged rescan updates txHash & blockNumber for the same (receiver, guid).
  const reorgTx = "0x" + "99".repeat(32);
  b.recordOftUnrecognized(unrecognizedEvent({ guid: GUID, tx: reorgTx, blockNumber: 7 }), OFT);
  assert.equal(b.state.data.oftUnrecognized[key].ethTxHash, reorgTx);
  assert.equal(b.state.data.oftUnrecognized[key].ethBlock, 7);
});
