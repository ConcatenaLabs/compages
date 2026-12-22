// Units of an issuer-operated asset that live under burn-only batches, checked
// against the chain.
//
// An Arca operator that serves a bridged asset issuer-operated funds each
// round by reissuing the asset through the asset's mint limiter into burn-only
// batches (with or without a sweep schedule, e.g. `no_sweep` on mainnet) and
// any offboard outputs of that round. Until a batch is swept or reclaimed, its
// units sit on the chain beside the coins its holders gave up for it: the
// supply counts both. So the bridge's reserve checks deduct what is live in
// verified burn-only batches before comparing supply with escrow, and count
// what the operator burns as burned when it burns.
//
// Nothing here takes the operator's word for a figure. Its `issuer_supply`
// report names each round's mint, each burn, and each output it counts as
// live in a burn-only batch; every one of them is read again through a chain
// reader of the caller's (the bridge's node, the watcher's indexer),
// deduplicated across the entire report, and counted only when the chain and
// a locally rebuilt burn-only covenant tree confirm its exact scriptPubKey
// and explicit value.
//
// What a check deducts is the smaller of two figures, each read on the chain:
//
//   live   the units live in the operator's verified burn-only batches now;
//   net    what the operator's rounds minted less what the operator burned.
//
// This module is shared by the daemon, the watcher and the reserve snapshot
// tool; it has no external dependencies.

import crypto from "node:crypto";

export const BURN_SCRIPT = "6a";
export const MAX_BURN_ONLY_LEAVES = 1024;

// ---------------------------------------------------------------------------
// secp256k1 & Elements Taproot primitives (zero external dependencies)
// ---------------------------------------------------------------------------

const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;
const NUMS = Buffer.from("50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0", "hex");

// Largest amount Sequentia chains allow in one output or transaction (4e16 atoms).
const MAX_VALUE = 40_000_000_000_000_000n;
const MIN_RADIX = 3;
const MAX_CHILDREN = 6;
const MAX_OWNERS = 1 << 16;
const MAX_LEVELS = 16;
const MAX_STEPS = 64;
const RECLAIM_STEPS = 32;
const SCHEDULE_VERSION = 0x01;
const MIN_MEDIAN_TIME = 500_000_000;

const COLLAB_CMR = Buffer.from("0ac093395a590bea632fc8424d29b77bcd9702fb6a685b60c879df141b6dbf9c", "hex");

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest();
}

const NO_SWEEP_TOKEN = sha256(Buffer.from("Arca/no-sweep", "utf8"));
const BURN_SCRIPT_HASH = sha256(Buffer.from([0x6a]));
const SALT_TAG = Buffer.from("Arca/salt", "utf8");
const REBIND_TAG = Buffer.from("ArcaRbd1", "utf8");
const UNROLL_TAG = Buffer.from("Arca/unroll", "utf8");
const RELEASE_TAG = Buffer.from("Arca/release", "utf8");
const DELEGATE_TAG = Buffer.from("Arca/delegate", "utf8");

const TAG_CACHE = new Map();
function taggedHash(tag, ...parts) {
  let prefix = TAG_CACHE.get(tag);
  if (!prefix) {
    const h = sha256(Buffer.from(tag, "utf8"));
    prefix = Buffer.concat([h, h]);
    TAG_CACHE.set(tag, prefix);
  }
  const hash = crypto.createHash("sha256");
  hash.update(prefix);
  for (const p of parts) hash.update(p);
  return hash.digest();
}

function mod(a, m = P) {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modPow(base, exp, m = P) {
  let r = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}

function modInv(a, m = P) {
  let [t, newT] = [0n, 1n];
  let [r, newR] = [m, mod(a, m)];
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  if (r !== 1n) throw new Error("non-invertible field element");
  return t < 0n ? t + m : t;
}

function liftX(xBytes) {
  if (!Buffer.isBuffer(xBytes) || xBytes.length !== 32) return null;
  const x = BigInt(`0x${xBytes.toString("hex")}`);
  if (x >= P) return null;
  const c = mod(x * x * x + 7n);
  const y = modPow(c, (P + 1n) / 4n);
  if (mod(y * y) !== c) return null;
  return [x, (y & 1n) === 0n ? y : P - y];
}

function pointAdd(A, B) {
  if (!A) return B;
  if (!B) return A;
  const [x1, y1] = A;
  const [x2, y2] = B;
  if (x1 === x2) {
    if (y1 !== y2 || y1 === 0n) return null;
    const lam = mod(3n * x1 * x1 * modInv(2n * y1));
    const x3 = mod(lam * lam - 2n * x1);
    return [x3, mod(lam * (x1 - x3) - y1)];
  }
  const lam = mod((y2 - y1) * modInv(x2 - x1));
  const x3 = mod(lam * lam - x1 - x2);
  return [x3, mod(lam * (x1 - x3) - y1)];
}

function jacDouble(J) {
  if (!J) return null;
  const [X1, Y1, Z1] = J;
  if (Y1 === 0n) return null;
  const Y12 = (Y1 * Y1) % P;
  const S = (4n * X1 * Y12) % P;
  const M = (3n * X1 * X1) % P;
  const X3 = mod(M * M - 2n * S);
  const Y3 = mod(M * (S - X3) - 8n * Y12 * Y12);
  const Z3 = (2n * Y1 * Z1) % P;
  return [X3, Y3, Z3];
}

function jacAddAffine(J, [x2, y2]) {
  if (!J) return [x2, y2, 1n];
  const [X1, Y1, Z1] = J;
  const Z1Z1 = (Z1 * Z1) % P;
  const U2 = (x2 * Z1Z1) % P;
  const S2 = (y2 * ((Z1 * Z1Z1) % P)) % P;
  const H = mod(U2 - X1);
  const R = mod(S2 - Y1);
  if (H === 0n) {
    return R === 0n ? jacDouble(J) : null;
  }
  const HH = (H * H) % P;
  const HHH = (H * HH) % P;
  const V = (X1 * HH) % P;
  const X3 = mod(R * R - HHH - 2n * V);
  const Y3 = mod(R * (V - X3) - Y1 * HHH);
  const Z3 = (Z1 * H) % P;
  return [X3, Y3, Z3];
}

function pointMul(k, pt = [GX, GY]) {
  const n = mod(k, N);
  if (n === 0n) return null;
  let R = null;
  for (let bit = 255n; bit >= 0n; bit--) {
    if (R) R = jacDouble(R);
    if ((n >> bit) & 1n) R = jacAddAffine(R, pt);
  }
  if (!R || R[2] === 0n) return null;
  const zInv = modInv(R[2]);
  const zInv2 = (zInv * zInv) % P;
  const zInv3 = (zInv2 * zInv) % P;
  return [(R[0] * zInv2) % P, (R[1] * zInv3) % P];
}

function xToBytes32(x) {
  return Buffer.from(x.toString(16).padStart(64, "0"), "hex");
}

const NUMS_POINT = liftX(NUMS);

function compactSize(n) {
  if (n < 0xfd) return Buffer.from([n]);
  if (n <= 0xffff) {
    const b = Buffer.alloc(3);
    b[0] = 0xfd;
    b.writeUInt16LE(n, 1);
    return b;
  }
  if (n <= 0xffffffff) {
    const b = Buffer.alloc(5);
    b[0] = 0xfe;
    b.writeUInt32LE(n, 1);
    return b;
  }
  const b = Buffer.alloc(9);
  b[0] = 0xff;
  b.writeBigUInt64LE(BigInt(n), 1);
  return b;
}

function tapLeafElements(script, version = 0xc4) {
  return taggedHash("TapLeaf/elements", Buffer.from([version]), compactSize(script.length), script);
}

function tapBranchElements(a, b) {
  return Buffer.compare(a, b) <= 0
    ? taggedHash("TapBranch/elements", a, b)
    : taggedHash("TapBranch/elements", b, a);
}

function tapOutputFromNodes(nodes) {
  const stack = [];
  for (const item of nodes) {
    let d = item.depth;
    let h = item.hash;
    while (stack.length > 0 && stack[stack.length - 1].depth === d) {
      const prev = stack.pop();
      h = tapBranchElements(prev.hash, h);
      d -= 1;
    }
    stack.push({ depth: d, hash: h });
  }
  if (stack.length !== 1 || stack[0].depth !== 0) {
    throw new Error("incomplete taproot script tree");
  }
  const merkleRoot = stack[0].hash;
  const t = BigInt(`0x${taggedHash("TapTweak/elements", NUMS, merkleRoot).toString("hex")}`);
  if (t >= N) throw new Error("taproot tweak overflow");
  const Q = pointAdd(NUMS_POINT, pointMul(t));
  if (!Q) throw new Error("taproot output point at infinity");
  const program = xToBytes32(Q[0]);
  const scriptPubKey = Buffer.concat([Buffer.from([0x51, 0x20]), program]);
  return { program, scriptPubKey, merkleRoot };
}

const tapscriptNode = (depth, script) => ({ depth, hash: tapLeafElements(script, 0xc4), script });
const simplicityNode = (depth, cmr) => ({ depth, hash: tapLeafElements(cmr, 0xbe) });
const hiddenNode = (depth, hash) => ({ depth, hash });

// ---------------------------------------------------------------------------
// Elements script builder & Arca burn-only covenant script constructors
// ---------------------------------------------------------------------------

const OP = {
  OP_0: 0x00,
  OP_PUSHDATA1: 0x4c,
  OP_PUSHDATA2: 0x4d,
  OP_1NEGATE: 0x4f,
  OP_1: 0x51,
  OP_2: 0x52,
  OP_3: 0x53,
  OP_IF: 0x63,
  OP_ELSE: 0x67,
  OP_ENDIF: 0x68,
  OP_VERIFY: 0x69,
  OP_RETURN: 0x6a,
  OP_TOALTSTACK: 0x6b,
  OP_FROMALTSTACK: 0x6c,
  OP_DEPTH: 0x74,
  OP_DROP: 0x75,
  OP_DUP: 0x76,
  OP_OVER: 0x78,
  OP_PICK: 0x79,
  OP_ROT: 0x7b,
  OP_SWAP: 0x7c,
  OP_TUCK: 0x7d,
  OP_CAT: 0x7e,
  OP_SIZE: 0x82,
  OP_EQUAL: 0x87,
  OP_EQUALVERIFY: 0x88,
  OP_ADD: 0x93,
  OP_SUB: 0x94,
  OP_GREATERTHAN: 0xa0,
  OP_WITHIN: 0xa5,
  OP_SHA256: 0xa8,
  OP_CHECKSIG: 0xac,
  OP_CLTV: 0xb1,
  OP_CSV: 0xb2,
  OP_CHECKSIGFROMSTACK: 0xc1,
  OP_CHECKSIGFROMSTACKVERIFY: 0xc2,
  OP_INSPECTINPUTASSET: 0xc8,
  OP_INSPECTINPUTVALUE: 0xc9,
  OP_INSPECTINPUTSCRIPTPUBKEY: 0xca,
  OP_PUSHCURRENTINPUTINDEX: 0xcd,
  OP_INSPECTOUTPUTASSET: 0xce,
  OP_INSPECTOUTPUTVALUE: 0xcf,
  OP_INSPECTOUTPUTSCRIPTPUBKEY: 0xd1,
  OP_GREATERTHANOREQUAL64: 0xdf,
};

function scriptNum(n) {
  const v = BigInt(n);
  if (v === 0n) return Buffer.alloc(0);
  const neg = v < 0n;
  let abs = neg ? -v : v;
  const out = [];
  while (abs > 0n) {
    out.push(Number(abs & 0xffn));
    abs >>= 8n;
  }
  const last = out.length - 1;
  if (out[last] & 0x80) {
    out.push(neg ? 0x80 : 0x00);
  } else if (neg) {
    out[last] |= 0x80;
  }
  return Buffer.from(out);
}

class ScriptBuilder {
  constructor() {
    this.chunks = [];
  }
  op(...codes) {
    this.chunks.push(Buffer.from(codes));
    return this;
  }
  pushSlice(buf) {
    const b = Buffer.from(buf);
    if (b.length === 0) {
      this.chunks.push(Buffer.from([OP.OP_0]));
    } else if (b.length < OP.OP_PUSHDATA1) {
      this.chunks.push(Buffer.from([b.length]), b);
    } else if (b.length <= 0xff) {
      this.chunks.push(Buffer.from([OP.OP_PUSHDATA1, b.length]), b);
    } else if (b.length <= 0xffff) {
      const hdr = Buffer.alloc(3);
      hdr[0] = OP.OP_PUSHDATA2;
      hdr.writeUInt16LE(b.length, 1);
      this.chunks.push(hdr, b);
    } else {
      throw new Error("script push too large");
    }
    return this;
  }
  pushInt(n) {
    const v = BigInt(n);
    if (v === -1n) return this.op(OP.OP_1NEGATE);
    if (v === 0n) return this.op(OP.OP_0);
    if (v >= 1n && v <= 16n) return this.op(OP.OP_1 + Number(v - 1n));
    return this.pushSlice(scriptNum(v));
  }
  outputRecord(i) {
    return this.pushInt(i)
      .op(OP.OP_INSPECTOUTPUTASSET, OP.OP_CAT)
      .pushInt(i)
      .op(OP.OP_INSPECTOUTPUTVALUE, OP.OP_SWAP, OP.OP_CAT, OP.OP_CAT)
      .pushInt(i)
      .op(OP.OP_INSPECTOUTPUTSCRIPTPUBKEY)
      .pushInt(2)
      .op(OP.OP_ADD, OP.OP_CAT, OP.OP_CAT);
  }
  currentInputRecord() {
    return this.op(
      OP.OP_PUSHCURRENTINPUTINDEX,
      OP.OP_INSPECTINPUTASSET,
      OP.OP_CAT,
      OP.OP_PUSHCURRENTINPUTINDEX,
      OP.OP_INSPECTINPUTVALUE,
      OP.OP_SWAP,
      OP.OP_CAT,
      OP.OP_CAT
    );
  }
  build() {
    return Buffer.concat(this.chunks);
  }
}

function u64le(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}

function unhexFixed(s, len, label) {
  if (typeof s !== "string" || s.length !== len * 2 || !/^[0-9a-fA-F]+$/.test(s)) {
    throw new Error(`invalid ${label}`);
  }
  return Buffer.from(s, "hex");
}

function unhexVar(s, label) {
  if (typeof s !== "string" || s.length % 2 !== 0 || (s.length > 0 && !/^[0-9a-fA-F]+$/.test(s))) {
    throw new Error(`invalid ${label}`);
  }
  return Buffer.from(s, "hex");
}

function reverse32(buf) {
  return Buffer.from(buf).reverse();
}

function parseU64(v, label) {
  if (typeof v === "bigint") {
    if (v < 0n || v > 0xffffffffffffffffn) throw new Error(`${label} out of range`);
    return v;
  }
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v) || v < 0) throw new Error(`invalid ${label}`);
    return BigInt(v);
  }
  if (typeof v !== "string" || !/^\d+$/.test(v)) throw new Error(`invalid ${label}`);
  const n = BigInt(v);
  if (n > 0xffffffffffffffffn) throw new Error(`${label} out of range`);
  return n;
}

function relativeSeq(units, label = "relative delay") {
  if (!Number.isInteger(units) || units < 1 || units > 0xffff) {
    throw new Error(`invalid ${label}`);
  }
  return (1 << 22) | units;
}

function checkMedianTime(t, label = "median time") {
  if (!Number.isInteger(t) || t < MIN_MEDIAN_TIME || t > 0xffffffff) {
    throw new Error(`invalid ${label}`);
  }
  return t;
}

function checkXOnly(buf, label = "x-only key") {
  if (!liftX(buf)) throw new Error(`invalid ${label}`);
  return buf;
}

function rScript(operator, noticeUnits) {
  return new ScriptBuilder()
    .pushInt(relativeSeq(noticeUnits, "notice"))
    .op(OP.OP_CSV, OP.OP_DROP)
    .pushSlice(operator)
    .op(OP.OP_CHECKSIG)
    .build();
}

export function encodeBurnOnlySchedule({
  tokenDisplay,
  tokenInternal,
  operator,
  noticeUnits = 1,
  expiries = [0xffffffff],
  noSweep = false,
}) {
  const op = Buffer.isBuffer(operator) ? operator : unhexFixed(operator, 32, "operator");
  checkXOnly(op, "operator");
  if (noSweep) {
    const out = Buffer.alloc(1 + 32 + 32 + 2 + 1 + 4);
    let o = 0;
    out[o++] = SCHEDULE_VERSION;
    NO_SWEEP_TOKEN.copy(out, o);
    o += 32;
    op.copy(out, o);
    o += 32;
    out.writeUInt16LE(1, o);
    o += 2;
    out[o++] = 1;
    out.writeUInt32LE(0xffffffff, o);
    return out.toString("hex");
  }
  const token = tokenInternal ? Buffer.from(tokenInternal) : reverse32(unhexFixed(tokenDisplay, 32, "token"));
  if (token.length !== 32 || token.equals(NO_SWEEP_TOKEN)) throw new Error("invalid sweep token");
  relativeSeq(noticeUnits, "notice");
  if (!Array.isArray(expiries) || expiries.length === 0 || expiries.length > MAX_STEPS) {
    throw new Error("invalid schedule expiries");
  }
  const out = Buffer.alloc(1 + 32 + 32 + 2 + 1 + 4 * expiries.length);
  let o = 0;
  out[o++] = SCHEDULE_VERSION;
  token.copy(out, o);
  o += 32;
  op.copy(out, o);
  o += 32;
  out.writeUInt16LE(noticeUnits, o);
  o += 2;
  out[o++] = expiries.length;
  let prev = 0;
  for (const e of expiries) {
    checkMedianTime(e, "expiry");
    if (e < prev) throw new Error("schedule expiries run backwards");
    prev = e;
    out.writeUInt32LE(e, o);
    o += 4;
  }
  return out.toString("hex");
}

function decodeSchedule(hexStr) {
  const buf = unhexVar(hexStr, "schedule");
  if (buf.length < 1 + 32 + 32 + 2 + 1) throw new Error("schedule truncated");
  let o = 0;
  const ver = buf[o++];
  if (ver !== SCHEDULE_VERSION) throw new Error(`unsupported schedule version ${ver}`);
  const token = buf.subarray(o, o + 32);
  o += 32;
  const operator = checkXOnly(buf.subarray(o, o + 32), "schedule operator");
  o += 32;
  const noticeUnits = buf.readUInt16LE(o);
  o += 2;
  relativeSeq(noticeUnits, "schedule notice");
  const count = buf[o++];
  if (count === 0 || count > MAX_STEPS) throw new Error("invalid schedule step count");
  if (buf.length !== o + count * 4) throw new Error("invalid schedule byte length");
  const expiries = [];
  for (let i = 0; i < count; i++) {
    const e = buf.readUInt32LE(o);
    o += 4;
    checkMedianTime(e, "schedule expiry");
    if (i > 0 && e < expiries[i - 1]) throw new Error(`schedule runs backwards at step ${i}`);
    expiries.push(e);
  }
  if (token.equals(NO_SWEEP_TOKEN)) {
    // ClockSchedule::never(operator): notice = 1 unit, single expiry = MedianTime::MAX.
    if (noticeUnits !== 1 || count !== 1 || expiries[0] !== 0xffffffff) {
      throw new Error("invalid no-sweep schedule");
    }
    return { token, operator, noticeUnits, expiries, expires: false, rProgram: null };
  }
  const rTap = tapOutputFromNodes([tapscriptNode(0, rScript(operator, noticeUnits))]);
  return { token, operator, noticeUnits, expiries, expires: true, rProgram: rTap.program };
}

function sweepScript({ token, rProgram, operator, noticeUnits = null, burn }) {
  const b = new ScriptBuilder()
    .op(OP.OP_DUP, OP.OP_INSPECTINPUTASSET)
    .pushInt(1)
    .op(OP.OP_EQUALVERIFY)
    .pushSlice(token)
    .op(OP.OP_EQUALVERIFY)
    .op(OP.OP_INSPECTINPUTSCRIPTPUBKEY)
    .pushInt(1)
    .op(OP.OP_EQUALVERIFY)
    .pushSlice(rProgram)
    .op(OP.OP_EQUALVERIFY);
  if (noticeUnits !== null) {
    b.pushInt(relativeSeq(noticeUnits, "sweep notice")).op(OP.OP_CSV, OP.OP_DROP);
  }
  if (burn) {
    b.op(OP.OP_PUSHCURRENTINPUTINDEX, OP.OP_INSPECTINPUTVALUE)
      .pushInt(1)
      .op(OP.OP_EQUALVERIFY)
      .op(OP.OP_PUSHCURRENTINPUTINDEX, OP.OP_INSPECTOUTPUTVALUE)
      .pushInt(1)
      .op(OP.OP_EQUALVERIFY, OP.OP_EQUALVERIFY)
      .op(OP.OP_PUSHCURRENTINPUTINDEX, OP.OP_INSPECTINPUTASSET)
      .pushInt(1)
      .op(OP.OP_EQUALVERIFY)
      .op(OP.OP_PUSHCURRENTINPUTINDEX, OP.OP_INSPECTOUTPUTASSET)
      .pushInt(1)
      .op(OP.OP_EQUALVERIFY, OP.OP_EQUALVERIFY)
      .op(OP.OP_PUSHCURRENTINPUTINDEX, OP.OP_INSPECTOUTPUTSCRIPTPUBKEY)
      .pushInt(-1)
      .op(OP.OP_EQUALVERIFY)
      .pushSlice(BURN_SCRIPT_HASH)
      .op(OP.OP_EQUALVERIFY);
  }
  return b.pushSlice(operator).op(OP.OP_CHECKSIG).build();
}

function rebindableTwoParty(owner, operator, prefix) {
  const b = new ScriptBuilder()
    .op(OP.OP_SIZE)
    .pushInt(1)
    .op(OP.OP_EQUALVERIFY)
    .op(OP.OP_DUP)
    .pushInt(1)
    .pushInt(5)
    .op(OP.OP_WITHIN, OP.OP_VERIFY)
    .op(OP.OP_DUP)
    .pushSlice(prefix)
    .currentInputRecord()
    .op(OP.OP_CAT, OP.OP_SWAP, OP.OP_CAT, OP.OP_SWAP);
  const slot = (j) => b.outputRecord(j).op(OP.OP_SHA256, OP.OP_ROT, OP.OP_SWAP, OP.OP_CAT, OP.OP_SWAP);
  slot(0);
  for (let j = 1; j < 4; j++) {
    b.op(OP.OP_DUP).pushInt(j).op(OP.OP_GREATERTHAN, OP.OP_IF);
    slot(j);
    b.op(OP.OP_ENDIF);
  }
  return b
    .op(OP.OP_DROP, OP.OP_SHA256, OP.OP_TUCK)
    .pushSlice(owner)
    .op(OP.OP_CHECKSIGFROMSTACKVERIFY)
    .pushSlice(operator)
    .op(OP.OP_CHECKSIGFROMSTACK)
    .build();
}

function exitScript(owner, exitDelayUnits) {
  return new ScriptBuilder()
    .pushInt(relativeSeq(exitDelayUnits, "exit delay"))
    .op(OP.OP_CSV, OP.OP_DROP)
    .pushSlice(owner)
    .op(OP.OP_CHECKSIG)
    .build();
}

function landingExitScript({ owner, exitDelayUnits, assetInternal, program20, minValue, ownIndex }) {
  const b = new ScriptBuilder().pushInt(relativeSeq(exitDelayUnits, "exit delay")).op(OP.OP_CSV, OP.OP_DROP);
  const idx = () => (ownIndex ? b.op(OP.OP_PUSHCURRENTINPUTINDEX) : b.pushInt(0));
  idx().op(OP.OP_INSPECTOUTPUTSCRIPTPUBKEY).pushInt(0).op(OP.OP_EQUALVERIFY).pushSlice(program20).op(OP.OP_EQUALVERIFY);
  idx().op(OP.OP_INSPECTOUTPUTASSET).pushInt(1).op(OP.OP_EQUALVERIFY).pushSlice(assetInternal).op(OP.OP_EQUALVERIFY);
  idx()
    .op(OP.OP_INSPECTOUTPUTVALUE)
    .pushInt(1)
    .op(OP.OP_EQUALVERIFY)
    .pushSlice(u64le(minValue))
    .op(OP.OP_GREATERTHANOREQUAL64, OP.OP_VERIFY);
  return b.pushSlice(owner).op(OP.OP_CHECKSIG).build();
}

function htlcClaimScript({ claimer, delayUnits, paymentHash }) {
  return new ScriptBuilder()
    .pushInt(relativeSeq(delayUnits, "htlc claim delay"))
    .op(OP.OP_CSV, OP.OP_DROP, OP.OP_SIZE)
    .pushInt(32)
    .op(OP.OP_EQUALVERIFY, OP.OP_SHA256)
    .pushSlice(paymentHash)
    .op(OP.OP_EQUALVERIFY)
    .pushSlice(claimer)
    .op(OP.OP_CHECKSIG)
    .build();
}

function htlcRefundScript({ refunder, timeout, delayUnits }) {
  return new ScriptBuilder()
    .pushInt(checkMedianTime(timeout, "htlc timeout"))
    .op(OP.OP_CLTV, OP.OP_DROP)
    .pushInt(relativeSeq(delayUnits, "htlc refund delay"))
    .op(OP.OP_CSV, OP.OP_DROP)
    .pushSlice(refunder)
    .op(OP.OP_CHECKSIG)
    .build();
}

function buildLeafOutput({ raw, index, operator, chainTag, assetInternal, minLeaf }) {
  const template = raw?.template ?? "vtxo-1";
  const owner = checkXOnly(unhexFixed(raw?.owner, 32, `leaf ${index} owner`), `leaf ${index} owner`);
  const ownerNonce = unhexFixed(raw?.owner_nonce, 32, `leaf ${index} owner_nonce`);
  const operatorNonce = unhexFixed(raw?.operator_nonce, 32, `leaf ${index} operator_nonce`);
  const exitDelayUnits = Number(raw?.exit_delay_units);
  relativeSeq(exitDelayUnits, `leaf ${index} exit_delay_units`);
  const value = parseU64(raw?.value, `leaf ${index} value`);
  const floor = minLeaf > 1n ? minLeaf : 1n;
  if (value < floor || value > MAX_VALUE) {
    throw new Error(`leaf ${index} value ${value} outside [${floor}, ${MAX_VALUE}]`);
  }
  const unlockHash = unhexFixed(raw?.unlock_hash, 32, `leaf ${index} unlock_hash`);
  const salt = sha256(Buffer.concat([SALT_TAG, ownerNonce, operatorNonce]));
  const leafConstant = sha256(Buffer.concat([chainTag, salt]));

  let tap;
  if (template === "vtxo-1") {
    if (raw.htlc || raw.order || raw.landing || raw.channel || raw.claim) {
      throw new Error(`leaf ${index} carries unexpected terms for vtxo-1`);
    }
    const collab = rebindableTwoParty(owner, operator, leafConstant);
    const exit = exitScript(owner, exitDelayUnits);
    tap = tapOutputFromNodes([tapscriptNode(1, collab), tapscriptNode(1, exit)]);
  } else if (template === "vtxo-2") {
    if (raw.htlc || raw.order || raw.landing || raw.channel || raw.claim) {
      throw new Error(`leaf ${index} carries unexpected terms for vtxo-2`);
    }
    // Collab2::data_bytes = owner (32) || operator (32) || salt (32).
    const dataLeaf = taggedHash("TapData", owner, operator, salt);
    const exit = exitScript(owner, exitDelayUnits);
    tap = tapOutputFromNodes([simplicityNode(2, COLLAB_CMR), hiddenNode(2, dataLeaf), tapscriptNode(1, exit)]);
  } else if (template === "landing-1" || template === "landing-2") {
    if (!raw.landing || raw.htlc || raw.order || raw.channel || raw.claim) {
      throw new Error(`leaf ${index} has invalid landing terms`);
    }
    const program20 = unhexFixed(raw.landing.program, 20, `leaf ${index} landing.program`);
    const allowance = parseU64(raw.landing.allowance, `leaf ${index} landing.allowance`);
    if (allowance >= value) throw new Error(`leaf ${index} landing allowance >= value`);
    const prefix = Buffer.concat([leafConstant, program20]);
    const collab = rebindableTwoParty(owner, operator, prefix);
    const exit = landingExitScript({
      owner,
      exitDelayUnits,
      assetInternal,
      program20,
      minValue: value - allowance,
      ownIndex: template === "landing-2",
    });
    tap = tapOutputFromNodes([tapscriptNode(1, collab), tapscriptNode(1, exit)]);
  } else if (template === "htlc-1") {
    if (!raw.htlc || raw.landing || raw.order || raw.channel || raw.claim) {
      throw new Error(`leaf ${index} has invalid htlc-1 terms`);
    }
    const dir = raw.htlc.direction;
    if (dir !== "send" && dir !== "receive") throw new Error(`leaf ${index} invalid htlc direction`);
    const paymentHash = unhexFixed(raw.htlc.payment_hash ?? raw.htlc.hash, 32, `leaf ${index} htlc hash`);
    const timeout = checkMedianTime(Number(raw.htlc.timeout), `leaf ${index} htlc timeout`);
    const opDelay = Number(raw.htlc.operator_delay_units);
    relativeSeq(opDelay, `leaf ${index} htlc operator_delay_units`);
    if (opDelay >= exitDelayUnits) throw new Error(`leaf ${index} htlc operator_delay >= exit_delay`);
    const collab = rebindableTwoParty(owner, operator, leafConstant);
    const claim = htlcClaimScript({
      claimer: dir === "send" ? operator : owner,
      delayUnits: dir === "send" ? opDelay : exitDelayUnits,
      paymentHash,
    });
    const refund = htlcRefundScript({
      refunder: dir === "send" ? owner : operator,
      timeout,
      delayUnits: dir === "send" ? exitDelayUnits : opDelay,
    });
    tap = tapOutputFromNodes([tapscriptNode(1, collab), tapscriptNode(2, claim), tapscriptNode(2, refund)]);
  } else {
    throw new Error(`leaf ${index} uses unsupported burn-only template ${template}`);
  }

  const spkHex = tap.scriptPubKey.toString("hex");
  if (raw.script_pubkey !== undefined && raw.script_pubkey !== null) {
    if (String(raw.script_pubkey).toLowerCase() !== spkHex) {
      throw new Error(`leaf ${index} published script_pubkey does not match reconstructed leaf`);
    }
  }
  return { owner, ownerHex: owner.toString("hex"), operatorNonceHex: operatorNonce.toString("hex"), value, unlockHash, tap, spkHex };
}

function entryUnlockScript({ unlockHash, assetInternal, value, leafProgram }) {
  return new ScriptBuilder()
    .op(OP.OP_SIZE)
    .pushInt(32)
    .op(OP.OP_EQUALVERIFY, OP.OP_SHA256)
    .pushSlice(unlockHash)
    .op(OP.OP_EQUALVERIFY)
    .pushInt(0)
    .op(OP.OP_INSPECTOUTPUTASSET)
    .pushInt(1)
    .op(OP.OP_EQUALVERIFY)
    .pushSlice(assetInternal)
    .op(OP.OP_EQUALVERIFY)
    .pushInt(0)
    .op(OP.OP_INSPECTOUTPUTVALUE)
    .pushInt(1)
    .op(OP.OP_EQUALVERIFY)
    .pushSlice(u64le(value))
    .op(OP.OP_EQUALVERIFY)
    .pushInt(0)
    .op(OP.OP_INSPECTOUTPUTSCRIPTPUBKEY)
    .pushInt(1)
    .op(OP.OP_EQUALVERIFY)
    .pushSlice(leafProgram)
    .op(OP.OP_EQUAL)
    .build();
}

function buildMemberTree(operator, owners) {
  const rawLen = 1 + owners.length;
  let size = 1;
  while (size < rawLen) size <<= 1;
  const leafHash = (k) => sha256(Buffer.concat([Buffer.from([0x00]), k]));
  const opLeaf = leafHash(operator);
  let level = new Array(size);
  level[0] = opLeaf;
  for (let i = 0; i < owners.length; i++) level[i + 1] = leafHash(owners[i]);
  for (let i = owners.length + 1; i < size; i++) level[i] = opLeaf;
  let depth = 0;
  while (level.length > 1) {
    const next = new Array(level.length >> 1);
    for (let i = 0; i < next.length; i++) {
      next[i] = sha256(Buffer.concat([Buffer.from([0x01]), level[2 * i], level[2 * i + 1]]));
    }
    level = next;
    depth += 1;
  }
  return { root: level[0], depth };
}

function childRecord({ assetInternal, value, program }) {
  return Buffer.concat([assetInternal, Buffer.from([0x01, 0x01]), u64le(value), program, Buffer.from([0x03])]);
}

function childrenHash(children) {
  return sha256(Buffer.concat(children.map(childRecord)));
}

function unrollScript(gate, children) {
  const b = new ScriptBuilder()
    .op(OP.OP_SIZE)
    .pushInt(32)
    .op(OP.OP_EQUALVERIFY, OP.OP_DUP, OP.OP_TOALTSTACK)
    .pushSlice(Buffer.from([0x00]))
    .op(OP.OP_SWAP, OP.OP_CAT, OP.OP_SHA256);
  for (let i = 0; i < gate.depth; i++) {
    b.op(OP.OP_SWAP, OP.OP_IF, OP.OP_SWAP, OP.OP_ENDIF, OP.OP_CAT).pushInt(1).op(OP.OP_SWAP, OP.OP_CAT, OP.OP_SHA256);
  }
  b.pushSlice(gate.root).op(OP.OP_EQUALVERIFY);
  for (let i = 0; i < children.length; i++) {
    b.outputRecord(i);
    if (i > 0) b.op(OP.OP_CAT);
  }
  return b
    .op(OP.OP_SHA256, OP.OP_DUP)
    .pushSlice(childrenHash(children))
    .op(OP.OP_EQUALVERIFY, OP.OP_SWAP, OP.OP_CLTV, OP.OP_CAT)
    .pushSlice(UNROLL_TAG)
    .op(OP.OP_SWAP, OP.OP_CAT, OP.OP_SHA256, OP.OP_FROMALTSTACK, OP.OP_CHECKSIGFROMSTACK)
    .build();
}

function reclaimScript(releasePrefix, owners, operator) {
  const b = new ScriptBuilder();
  const readM = () => b.op(OP.OP_INSPECTINPUTASSET).pushInt(1).op(OP.OP_EQUALVERIFY);
  const check = (k) => b.op(OP.OP_SWAP, OP.OP_CAT, OP.OP_SHA256).pushSlice(k).op(OP.OP_CHECKSIGFROMSTACKVERIFY);
  if (owners.length === 1) {
    readM().pushSlice(releasePrefix);
    check(owners[0]);
  } else {
    b.pushSlice(releasePrefix).op(OP.OP_TOALTSTACK);
    for (let i = 0; i < owners.length - 1; i++) {
      readM().op(OP.OP_FROMALTSTACK, OP.OP_DUP, OP.OP_TOALTSTACK);
      check(owners[i]);
    }
    readM().op(OP.OP_FROMALTSTACK);
    check(owners[owners.length - 1]);
  }
  return b.pushSlice(operator).op(OP.OP_CHECKSIG).build();
}

function reclaimDelegatedScript(releasePrefix, delegationPrefix, owners, operator) {
  const take = [OP.OP_SWAP, OP.OP_IF, OP.OP_FROMALTSTACK, OP.OP_SWAP, OP.OP_CAT, OP.OP_ENDIF];
  const b = new ScriptBuilder();
  for (let s = 0; s < RECLAIM_STEPS; s++) {
    b.op(OP.OP_IF, OP.OP_IF, OP.OP_FROMALTSTACK, ...take, ...take, ...take)
      .op(OP.OP_DEPTH, OP.OP_3, OP.OP_SUB, OP.OP_PICK, OP.OP_SWAP, OP.OP_CAT)
      .op(OP.OP_ELSE)
      .op(OP.OP_ROT, OP.OP_INSPECTINPUTASSET, OP.OP_1, OP.OP_EQUALVERIFY)
      .op(OP.OP_DEPTH, OP.OP_2, OP.OP_SUB, OP.OP_PICK, OP.OP_SWAP, OP.OP_CAT)
      .op(OP.OP_ENDIF)
      .op(OP.OP_SHA256, OP.OP_OVER, OP.OP_SIZE)
      .pushInt(32)
      .op(OP.OP_EQUALVERIFY, OP.OP_TOALTSTACK, OP.OP_SWAP, OP.OP_CHECKSIGFROMSTACKVERIFY, OP.OP_ENDIF);
  }
  for (let i = owners.length - 1; i >= 0; i--) {
    b.op(OP.OP_FROMALTSTACK).pushSlice(owners[i]).op(OP.OP_EQUALVERIFY);
  }
  return b
    .pushSlice(delegationPrefix)
    .op(OP.OP_EQUALVERIFY)
    .pushSlice(releasePrefix)
    .op(OP.OP_EQUALVERIFY)
    .pushSlice(operator)
    .op(OP.OP_CHECKSIG)
    .build();
}

function parseReserveRule(raw) {
  if (!raw || typeof raw !== "object") throw new Error("missing tree reserve rule");
  const keys = Object.keys(raw);
  if (keys.length !== 1) throw new Error("invalid tree reserve rule");
  if (raw.fixed) {
    return {
      kind: "fixed",
      node: parseU64(raw.fixed.node, "reserve.fixed.node"),
      entry: parseU64(raw.fixed.entry, "reserve.fixed.entry"),
    };
  }
  if (raw.fee_rate) {
    return {
      kind: "fee_rate",
      floorPerKvb: parseU64(raw.fee_rate.floor_per_kvb, "reserve.fee_rate.floor_per_kvb"),
      multiple: parseU64(raw.fee_rate.multiple, "reserve.fee_rate.multiple"),
    };
  }
  throw new Error("unknown tree reserve rule");
}

function feeRateReserve(floorPerKvb, multiple, witnessLengths, explicitP2trOutputs) {
  const baseBytes = 96 + 78 * explicitP2trOutputs;
  let scriptWitnessBytes = compactSize(witnessLengths.length).length;
  for (const len of witnessLengths) {
    scriptWitnessBytes += compactSize(len).length + len;
  }
  const witnessBytes = 3 + scriptWitnessBytes + 2 * (explicitP2trOutputs + 1);
  const weight = 4 * baseBytes + witnessBytes;
  const vsize = BigInt(Math.floor((weight + 3) / 4));
  return ((vsize * floorPerKvb + 999n) / 1000n) * multiple;
}

function spreadRanges(n, r) {
  const k = Math.ceil(n / r);
  const q = Math.floor(n / k);
  const rem = n % k;
  const out = [];
  let at = 0;
  for (let j = 0; j < k; j++) {
    const len = q + (j < rem ? 1 : 0);
    out.push([at, at + len]);
    at += len;
  }
  return out;
}

function checkedSum(a, b) {
  const s = a + b;
  if (s > MAX_VALUE) throw new Error("batch value exceeds maximum");
  return s;
}

// ---------------------------------------------------------------------------
// Bounded LRU cache of verified immutable covenant trees
// ---------------------------------------------------------------------------

const VERIFIED_TREE_CACHE_MAX = 512;
const VERIFIED_TREE_CACHE = new Map();
let _treeCacheHits = 0;
let _treeCacheBuilds = 0;

export function burnOnlyTreeCacheStats() {
  return { size: VERIFIED_TREE_CACHE.size, hits: _treeCacheHits, builds: _treeCacheBuilds };
}

export function clearBurnOnlyTreeCache() {
  VERIFIED_TREE_CACHE.clear();
  _treeCacheHits = 0;
  _treeCacheBuilds = 0;
}

function canonicalTreeHash(tree, maxLeaves, expectedAssetId = null, expectedRoundTxid = null, expectedBatchVout = null) {
  const topPublished =
    Array.isArray(tree.nodes) && tree.nodes.length > 0 && Array.isArray(tree.nodes[tree.nodes.length - 1])
      ? tree.nodes[tree.nodes.length - 1][0]?.script_pubkey ?? null
      : null;
  const h = crypto.createHash("sha256");
  h.update(
    JSON.stringify({
      maxLeaves,
      expectedAssetId: typeof expectedAssetId === "string" ? expectedAssetId.toLowerCase() : null,
      expectedRoundTxid: typeof expectedRoundTxid === "string" ? expectedRoundTxid.toLowerCase() : null,
      expectedBatchVout: expectedBatchVout === null || expectedBatchVout === undefined ? null : Number(expectedBatchVout),
      round_txid: typeof tree.round_txid === "string" ? tree.round_txid.toLowerCase() : tree.round_txid ?? null,
      batch_vout: tree.batch_vout ?? null,
      token_vout: tree.token_vout ?? null,
      connector_vout: tree.connector_vout ?? null,
      expectedRootScript: typeof topPublished === "string" ? topPublished.toLowerCase() : null,
      kind: tree.kind ?? "tree",
      burn: tree.burn,
      asset: typeof tree.asset === "string" ? tree.asset.toLowerCase() : tree.asset,
      genesis_hash: typeof tree.genesis_hash === "string" ? tree.genesis_hash.toLowerCase() : tree.genesis_hash,
      schedule: typeof tree.schedule === "string" ? tree.schedule.toLowerCase() : tree.schedule,
      delegated_reclaim: Boolean(tree.delegated_reclaim),
      radix: tree.radix,
      min_leaf: String(tree.min_leaf ?? "0"),
      reserve: tree.reserve ?? null,
      leaves: Array.isArray(tree.leaves)
        ? tree.leaves.map((l) => ({
            t: l?.template ?? "vtxo-1",
            o: l?.owner,
            on: l?.owner_nonce,
            op: l?.operator_nonce,
            d: l?.exit_delay_units,
            v: l?.value,
            u: l?.unlock_hash,
            s: l?.script_pubkey ?? null,
            la: l?.landing ?? null,
            ht: l?.htlc ?? null,
          }))
        : null,
      nodes: tree.nodes ?? null,
    })
  );
  return h.digest("hex");
}

function getCachedTree(key) {
  const hit = VERIFIED_TREE_CACHE.get(key);
  if (!hit) return null;
  VERIFIED_TREE_CACHE.delete(key);
  VERIFIED_TREE_CACHE.set(key, hit);
  _treeCacheHits += 1;
  return hit;
}

function setCachedTree(key, built) {
  if (VERIFIED_TREE_CACHE.has(key)) VERIFIED_TREE_CACHE.delete(key);
  else if (VERIFIED_TREE_CACHE.size >= VERIFIED_TREE_CACHE_MAX) {
    const oldest = VERIFIED_TREE_CACHE.keys().next().value;
    if (oldest !== undefined) VERIFIED_TREE_CACHE.delete(oldest);
  }
  VERIFIED_TREE_CACHE.set(key, built);
}

function parseTreeHeader(tree, maxLeaves) {
  if (!tree || typeof tree !== "object") throw new Error("missing tree");
  const kind = tree.kind ?? "tree";
  if (kind !== "tree") throw new Error(`unsupported batch kind ${kind}`);
  if (tree.burn !== true) throw new Error("its batch is not published as burn-only");
  const assetDisplay = unhexFixed(tree.asset, 32, "tree.asset").toString("hex");
  const assetInternal = reverse32(Buffer.from(assetDisplay, "hex"));
  const genesisDisplay = unhexFixed(tree.genesis_hash, 32, "tree.genesis_hash").toString("hex");
  const genesisInternal = reverse32(Buffer.from(genesisDisplay, "hex"));
  const chainTag = sha256(Buffer.concat([REBIND_TAG, genesisInternal]));
  const delegationPrefix = Buffer.concat([DELEGATE_TAG, genesisInternal]);
  const schedule = decodeSchedule(tree.schedule);
  const radix = Number(tree.radix);
  if (!Number.isInteger(radix) || radix < MIN_RADIX || radix > MAX_CHILDREN) {
    throw new Error(`invalid tree radix ${tree.radix}`);
  }
  const reserveRule = parseReserveRule(tree.reserve);
  const minLeaf = parseU64(tree.min_leaf ?? "0", "tree.min_leaf");
  const delegatedReclaim = Boolean(tree.delegated_reclaim);
  const rawLeaves = tree.leaves;
  const leafCap = Math.min(MAX_OWNERS, maxLeaves);
  if (!Array.isArray(rawLeaves) || rawLeaves.length === 0 || rawLeaves.length > leafCap) {
    throw new Error(
      Array.isArray(rawLeaves) && rawLeaves.length > leafCap
        ? `tree leaf count ${rawLeaves.length} exceeds maximum ${leafCap}`
        : "invalid tree leaves"
    );
  }
  let depth = 0;
  let width = rawLeaves.length;
  while (true) {
    width = Math.ceil(width / radix);
    depth += 1;
    if (width === 1) break;
  }
  if (depth > MAX_LEVELS) throw new Error("tree exceeds maximum depth");
  return {
    assetDisplay,
    assetInternal,
    genesisDisplay,
    genesisInternal,
    chainTag,
    delegationPrefix,
    schedule,
    radix,
    reserveRule,
    minLeaf,
    delegatedReclaim,
    rawLeaves,
    depth,
  };
}

function buildOneLeafAndEntry(i, hdr, entrySweep, seenOwners, seenOpNonces) {
  const builtLeaf = buildLeafOutput({
    raw: hdr.rawLeaves[i],
    index: i,
    operator: hdr.schedule.operator,
    chainTag: hdr.chainTag,
    assetInternal: hdr.assetInternal,
    minLeaf: hdr.minLeaf,
  });
  if (seenOpNonces.has(builtLeaf.operatorNonceHex)) {
    throw new Error(`duplicate leaf operator_nonce at index ${i}`);
  }
  seenOpNonces.add(builtLeaf.operatorNonceHex);
  if (seenOwners.has(builtLeaf.ownerHex)) {
    throw new Error(`duplicate leaf owner at index ${i}`);
  }
  seenOwners.add(builtLeaf.ownerHex);

  const unlock = entryUnlockScript({
    unlockHash: builtLeaf.unlockHash,
    assetInternal: hdr.assetInternal,
    value: builtLeaf.value,
    leafProgram: builtLeaf.tap.program,
  });
  const entryTap = entrySweep
    ? tapOutputFromNodes([tapscriptNode(1, unlock), tapscriptNode(1, entrySweep)])
    : tapOutputFromNodes([tapscriptNode(0, unlock)]);
  const entryControlLen = entrySweep ? 65 : 33;
  const entryRes =
    hdr.reserveRule.kind === "fixed"
      ? hdr.reserveRule.entry
      : feeRateReserve(hdr.reserveRule.floorPerKvb, hdr.reserveRule.multiple, [32, unlock.length, entryControlLen], 1);
  const entryVal = checkedSum(builtLeaf.value, entryRes);
  return {
    builtLeaf,
    entry: {
      index: i,
      value: entryVal,
      reserve: entryRes,
      program: entryTap.program,
      script_pubkey: entryTap.scriptPubKey.toString("hex"),
    },
  };
}

function buildOneTreeNode(start, end, below, leafOutputs, hdr, lowest, nodeSweep) {
  const slice = below.slice(start, end);
  const children = slice.map((x) => x.child);
  const leafStart = slice[0].leafStart;
  const leafEnd = slice[slice.length - 1].leafEnd;
  const owners = leafOutputs.slice(leafStart, leafEnd).map((l) => l.owner);
  const gate = buildMemberTree(hdr.schedule.operator, owners);
  const unroll = unrollScript(gate, children);

  let tap;
  let unrollDepth = 1;
  if (!lowest) {
    if (nodeSweep) {
      tap = tapOutputFromNodes([tapscriptNode(1, unroll), tapscriptNode(1, nodeSweep)]);
      unrollDepth = 1;
    } else {
      tap = tapOutputFromNodes([tapscriptNode(0, unroll)]);
      unrollDepth = 0;
    }
  } else {
    const chHash = childrenHash(children);
    const relPrefix = Buffer.concat([RELEASE_TAG, hdr.genesisInternal, chHash]);
    const reclaim = reclaimScript(relPrefix, owners, hdr.schedule.operator);
    if (hdr.delegatedReclaim) {
      const reclaimD = reclaimDelegatedScript(relPrefix, hdr.delegationPrefix, owners, hdr.schedule.operator);
      tap = nodeSweep
        ? tapOutputFromNodes([
            tapscriptNode(1, unroll),
            tapscriptNode(2, nodeSweep),
            tapscriptNode(3, reclaim),
            tapscriptNode(3, reclaimD),
          ])
        : tapOutputFromNodes([tapscriptNode(1, unroll), tapscriptNode(2, reclaim), tapscriptNode(2, reclaimD)]);
    } else {
      tap = nodeSweep
        ? tapOutputFromNodes([tapscriptNode(1, unroll), tapscriptNode(2, nodeSweep), tapscriptNode(2, reclaim)])
        : tapOutputFromNodes([tapscriptNode(1, unroll), tapscriptNode(1, reclaim)]);
    }
  }

  let nodeRes;
  if (hdr.reserveRule.kind === "fixed") {
    nodeRes = hdr.reserveRule.node;
  } else {
    const witnessLens = [64, 5];
    for (let d = 0; d < gate.depth; d++) witnessLens.push(32, 1);
    witnessLens.push(32, unroll.length, 33 + 32 * unrollDepth);
    nodeRes = feeRateReserve(hdr.reserveRule.floorPerKvb, hdr.reserveRule.multiple, witnessLens, children.length);
  }
  let val = nodeRes;
  for (const c of children) val = checkedSum(val, c.value);

  return {
    value: val,
    reserve: nodeRes,
    program: tap.program,
    script_pubkey: tap.scriptPubKey.toString("hex"),
    children: [start, end],
    leaves: [leafStart, leafEnd],
  };
}

function finalizeBuiltTree(tree, hdr, leafOutputs, entries, levels) {
  const publishedNodes = levels.map((lvl) =>
    lvl.map((n) => ({
      value: n.value.toString(),
      reserve: n.reserve.toString(),
      script_pubkey: n.script_pubkey,
      children: n.children,
    }))
  );
  return {
    asset: hdr.assetDisplay,
    genesis_hash: hdr.genesisDisplay,
    noSweep: !hdr.schedule.expires,
    levels,
    entries,
    top: levels[levels.length - 1][0],
    published: {
      kind: "tree",
      ...(tree.round_txid !== undefined ? { round_txid: String(tree.round_txid).toLowerCase() } : {}),
      ...(tree.batch_vout !== undefined ? { batch_vout: Number(tree.batch_vout) } : {}),
      ...(tree.token_vout !== undefined ? { token_vout: Number(tree.token_vout) } : {}),
      ...(tree.connector_vout !== undefined ? { connector_vout: Number(tree.connector_vout) } : {}),
      asset: hdr.assetDisplay,
      genesis_hash: hdr.genesisDisplay,
      schedule: String(tree.schedule).toLowerCase(),
      burn: true,
      ...(hdr.delegatedReclaim ? { delegated_reclaim: true } : {}),
      radix: hdr.radix,
      reserve: tree.reserve,
      min_leaf: hdr.minLeaf.toString(),
      leaves: hdr.rawLeaves.map((l, idx) => ({
        ...l,
        script_pubkey: leafOutputs[idx].spkHex,
      })),
      ...(tree.round_state !== undefined ? { round_state: tree.round_state } : {}),
      nodes: publishedNodes,
    },
  };
}

function assertPublishedNodesMatch(tree, built) {
  if (tree.nodes === undefined) return;
  if (!Array.isArray(tree.nodes) || tree.nodes.length !== built.levels.length) {
    throw new Error("published tree levels do not match reconstructed burn-only tree");
  }
  for (let l = 0; l < built.levels.length; l++) {
    const pubLvl = tree.nodes[l];
    const gotLvl = built.levels[l];
    if (!Array.isArray(pubLvl) || pubLvl.length !== gotLvl.length) {
      throw new Error(`published tree level ${l} width mismatch`);
    }
    for (let i = 0; i < gotLvl.length; i++) {
      const pn = pubLvl[i];
      const gn = gotLvl[i];
      if (
        !pn ||
        String(pn.script_pubkey ?? "").toLowerCase() !== gn.script_pubkey ||
        parseU64(pn.value, `node ${l}/${i} value`) !== gn.value ||
        parseU64(pn.reserve, `node ${l}/${i} reserve`) !== gn.reserve ||
        !Array.isArray(pn.children) ||
        Number(pn.children[0]) !== gn.children[0] ||
        Number(pn.children[1]) !== gn.children[1]
      ) {
        throw new Error(`published node ${l}/${i} does not match reconstructed burn-only tree`);
      }
    }
  }
}

/** Reconstruct a burn-only Arca covenant tree synchronously. */
export function buildBurnOnlyTree(tree, { maxLeaves = MAX_BURN_ONLY_LEAVES } = {}) {
  const hdr = parseTreeHeader(tree, maxLeaves);
  const entrySweep = hdr.schedule.expires
    ? sweepScript({
        token: hdr.schedule.token,
        rProgram: hdr.schedule.rProgram,
        operator: hdr.schedule.operator,
        noticeUnits: hdr.schedule.noticeUnits,
        burn: true,
      })
    : null;
  const seenOwners = new Set();
  const seenOpNonces = new Set();
  const entries = [];
  const leafOutputs = [];
  for (let i = 0; i < hdr.rawLeaves.length; i++) {
    const { builtLeaf, entry } = buildOneLeafAndEntry(i, hdr, entrySweep, seenOwners, seenOpNonces);
    leafOutputs.push(builtLeaf);
    entries.push(entry);
  }
  let below = entries.map((e, i) => ({
    child: { assetInternal: hdr.assetInternal, value: e.value, program: e.program },
    leafStart: i,
    leafEnd: i + 1,
  }));
  const levels = [];
  for (let level = 0; level < hdr.depth; level++) {
    const lowest = level === 0;
    const isRoot = level + 1 === hdr.depth;
    const nodeSweep = hdr.schedule.expires
      ? sweepScript({
          token: hdr.schedule.token,
          rProgram: hdr.schedule.rProgram,
          operator: hdr.schedule.operator,
          noticeUnits: isRoot ? null : hdr.schedule.noticeUnits,
          burn: true,
        })
      : null;
    const groups = spreadRanges(below.length, hdr.radix);
    const levelNodes = groups.map(([start, end]) =>
      buildOneTreeNode(start, end, below, leafOutputs, hdr, lowest, nodeSweep)
    );
    below = levelNodes.map((nd) => ({
      child: { assetInternal: hdr.assetInternal, value: nd.value, program: nd.program },
      leafStart: nd.leaves[0],
      leafEnd: nd.leaves[1],
    }));
    levels.push(levelNodes);
  }
  return finalizeBuiltTree(tree, hdr, leafOutputs, entries, levels);
}

async function buildBurnOnlyTreeAsync(tree, { maxLeaves = MAX_BURN_ONLY_LEAVES, yieldEvery = 32 } = {}) {
  const hdr = parseTreeHeader(tree, maxLeaves);
  const entrySweep = hdr.schedule.expires
    ? sweepScript({
        token: hdr.schedule.token,
        rProgram: hdr.schedule.rProgram,
        operator: hdr.schedule.operator,
        noticeUnits: hdr.schedule.noticeUnits,
        burn: true,
      })
    : null;
  const seenOwners = new Set();
  const seenOpNonces = new Set();
  const entries = [];
  const leafOutputs = [];
  for (let i = 0; i < hdr.rawLeaves.length; i++) {
    if (i > 0 && yieldEvery > 0 && i % yieldEvery === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const { builtLeaf, entry } = buildOneLeafAndEntry(i, hdr, entrySweep, seenOwners, seenOpNonces);
    leafOutputs.push(builtLeaf);
    entries.push(entry);
  }
  let below = entries.map((e, i) => ({
    child: { assetInternal: hdr.assetInternal, value: e.value, program: e.program },
    leafStart: i,
    leafEnd: i + 1,
  }));
  const levels = [];
  let nodeCount = 0;
  for (let level = 0; level < hdr.depth; level++) {
    const lowest = level === 0;
    const isRoot = level + 1 === hdr.depth;
    const nodeSweep = hdr.schedule.expires
      ? sweepScript({
          token: hdr.schedule.token,
          rProgram: hdr.schedule.rProgram,
          operator: hdr.schedule.operator,
          noticeUnits: isRoot ? null : hdr.schedule.noticeUnits,
          burn: true,
        })
      : null;
    const groups = spreadRanges(below.length, hdr.radix);
    const levelNodes = [];
    for (const [start, end] of groups) {
      nodeCount += 1;
      if (yieldEvery > 0 && nodeCount % yieldEvery === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      levelNodes.push(buildOneTreeNode(start, end, below, leafOutputs, hdr, lowest, nodeSweep));
    }
    below = levelNodes.map((nd) => ({
      child: { assetInternal: hdr.assetInternal, value: nd.value, program: nd.program },
      leafStart: nd.leaves[0],
      leafEnd: nd.leaves[1],
    }));
    levels.push(levelNodes);
  }
  return finalizeBuiltTree(tree, hdr, leafOutputs, entries, levels);
}

function checkTreeEnvelope(tree, expectedAssetId, expectedRoundTxid, expectedBatchVout) {
  if (!tree || tree.burn !== true) {
    throw new Error("its batch is not published as burn-only");
  }
  const normExpectedAsset = String(expectedAssetId).toLowerCase();
  if (typeof tree.asset !== "string" || tree.asset.toLowerCase() !== normExpectedAsset) {
    throw new Error(`its batch holds ${tree.asset}`);
  }
  if (expectedRoundTxid !== null && tree.round_txid !== undefined) {
    if (String(tree.round_txid).toLowerCase() !== String(expectedRoundTxid).toLowerCase()) {
      throw new Error(`tree round_txid ${tree.round_txid} does not match ${expectedRoundTxid}`);
    }
  }
  if (expectedBatchVout !== null && tree.batch_vout !== undefined) {
    if (Number(tree.batch_vout) !== Number(expectedBatchVout)) {
      throw new Error(`tree batch_vout ${tree.batch_vout} does not match ${expectedBatchVout}`);
    }
  }
}

/** Rebuild and verify a published burn-only tree synchronously (cached by
 *  immutable content hash). */
export function verifyBurnOnlyTree(
  tree,
  expectedAssetId,
  expectedRoundTxid = null,
  expectedBatchVout = null,
  { maxLeaves = MAX_BURN_ONLY_LEAVES } = {}
) {
  checkTreeEnvelope(tree, expectedAssetId, expectedRoundTxid, expectedBatchVout);
  const key = canonicalTreeHash(tree, maxLeaves, expectedAssetId, expectedRoundTxid, expectedBatchVout);
  const cached = getCachedTree(key);
  if (cached) return cached;
  const built = buildBurnOnlyTree(tree, { maxLeaves });
  assertPublishedNodesMatch(tree, built);
  _treeCacheBuilds += 1;
  setCachedTree(key, built);
  return built;
}

/** Async counterpart of verifyBurnOnlyTree that yields periodically on large
 *  cache-miss reconstructions so HTTP endpoints never stall the event loop. */
export async function verifyBurnOnlyTreeAsync(
  tree,
  expectedAssetId,
  expectedRoundTxid = null,
  expectedBatchVout = null,
  { maxLeaves = MAX_BURN_ONLY_LEAVES, yieldEvery = 32 } = {}
) {
  checkTreeEnvelope(tree, expectedAssetId, expectedRoundTxid, expectedBatchVout);
  const key = canonicalTreeHash(tree, maxLeaves, expectedAssetId, expectedRoundTxid, expectedBatchVout);
  const cached = getCachedTree(key);
  if (cached) return cached;
  const built = await buildBurnOnlyTreeAsync(tree, { maxLeaves, yieldEvery });
  assertPublishedNodesMatch(tree, built);
  _treeCacheBuilds += 1;
  setCachedTree(key, built);
  return built;
}

// ---------------------------------------------------------------------------
// Operator API client, chain readers, and report verification
// ---------------------------------------------------------------------------

/** A client for the operator's API: `op(call, body)` posts to /v1/<call>. */
export function operatorClient(baseUrl, { timeoutMs = 20_000 } = {}) {
  const base = String(baseUrl).replace(/\/+$/, "");
  return async (call, body = {}) => {
    let res;
    let text;
    try {
      res = await fetch(`${base}/v1/${call}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch (e) {
      throw Object.assign(new Error(`the operator's ${call} could not be reached: ${e.message}`), {
        transient: true,
        cause: e,
      });
    }
    let j;
    try {
      j = JSON.parse(text);
    } catch {
      throw Object.assign(new Error(`the operator's ${call} answered HTTP ${res.status}: ${text.slice(0, 200)}`), {
        status: res.status,
        notFound: res.status === 404,
        transient: res.status !== 404,
      });
    }
    if (!res.ok) {
      const code = j?.error?.code ?? null;
      const notFound = res.status === 404 || code === "unknown_batch";
      throw Object.assign(
        new Error(`the operator's ${call} answered HTTP ${res.status}: ${j?.error?.message ?? text.slice(0, 200)}`),
        {
          status: res.status,
          code,
          notFound,
          transient: !notFound && (res.status >= 500 || res.status === 429 || res.status === 408),
        }
      );
    }
    return j;
  };
}

/** True iff `err` from `trees.get(txid, vout)` indicates that `(txid, vout)`
 *  is simply not a published batch output (HTTP 404 / unknown_batch), rather
 *  than a transient network or 5xx server failure. */
export function isTreeNotFoundError(err) {
  if (!err) return false;
  if (err.transient === true) return false;
  if (err.notFound === true || err.status === 404 || err.code === "unknown_batch") return true;
  const msg = String(err.message ?? "");
  return /no such tree|unknown_batch|no batch is paid|\bHTTP 404\b/i.test(msg);
}

/** The operator's published trees, each read once: a tree never changes once
 *  its round is built. */
export class Trees {
  constructor(op) {
    this.op = op;
    this.cache = new Map();
  }
  async get(txid, vout) {
    const k = `${String(txid).toLowerCase()}:${Number(vout)}`;
    if (!this.cache.has(k)) {
      const t = await this.op("tree", { txid, vout });
      // A round that is still being built may change; keep only what is out.
      if (t?.round_state && t.round_state !== "built") this.cache.set(k, t);
      return t;
    }
    return this.cache.get(k);
  }
}

/** Node RPC amounts are decimal numbers of 8 places. */
export function atomsOf(amount) {
  return BigInt(Math.round(Number(amount) * 1e8));
}

/** A chain reader over a node's RPC. */
export function nodeReader(rpc) {
  const headers = new Map();
  return {
    async tx(txid) {
      let t;
      try {
        t = await rpc("getrawtransaction", [txid, true]);
      } catch {
        return null;
      }
      let inChain = false;
      let height = null;
      if (t.blockhash) {
        let h = headers.get(t.blockhash);
        if (!h) {
          h = await rpc("getblockheader", [t.blockhash]).catch(() => null);
          if (h && h.confirmations > 6) headers.set(t.blockhash, h);
        }
        if (h && h.confirmations >= 1) {
          inChain = true;
          height = h.height;
        }
      }
      return {
        txid,
        inChain,
        height,
        vin: (t.vin ?? []).map((i) => ({
          txid: i.txid ?? null,
          vout: i.vout ?? null,
          issuance: i.issuance
            ? {
                asset: i.issuance.asset ?? null,
                amount: i.issuance.assetamount === undefined ? null : atomsOf(i.issuance.assetamount),
                blinded: i.issuance.assetamountcommitment !== undefined,
              }
            : null,
        })),
        vout: (t.vout ?? []).map((o) => ({
          n: o.n,
          asset: o.asset ?? null,
          value: o.value === undefined ? null : atomsOf(o.value),
          script: (o.scriptPubKey?.hex ?? "").toLowerCase(),
        })),
      };
    },
    async utxo(txid, vout) {
      const o = await rpc("gettxout", [txid, vout, false]);
      if (!o) return null;
      return {
        asset: o.asset ?? null,
        value: o.value === undefined ? null : atomsOf(o.value),
        script: (o.scriptPubKey?.hex ?? "").toLowerCase(),
      };
    },
  };
}

/** A chain reader over an Esplora indexer (`get(path)` answers the JSON). */
export function esploraReader(get) {
  return {
    async tx(txid) {
      let t;
      try {
        t = await get(`/tx/${txid}`);
      } catch {
        return null;
      }
      return {
        txid,
        inChain: t.status?.confirmed === true,
        height: t.status?.block_height ?? null,
        vin: (t.vin ?? []).map((i) => ({
          txid: i.txid ?? null,
          vout: i.vout ?? null,
          prevoutScript: i.prevout?.scriptpubkey ? String(i.prevout.scriptpubkey).toLowerCase() : null,
          issuance: i.issuance
            ? {
                asset: i.issuance.asset_id ?? null,
                amount: i.issuance.assetamount === undefined ? null : BigInt(i.issuance.assetamount),
                blinded: i.issuance.assetamountcommitment !== undefined,
              }
            : null,
        })),
        vout: (t.vout ?? []).map((o, n) => ({
          n,
          asset: o.asset ?? null,
          value: o.value === undefined ? null : BigInt(o.value),
          script: String(o.scriptpubkey ?? "").toLowerCase(),
        })),
      };
    },
    async utxo(txid, vout) {
      const s = await get(`/tx/${txid}/outspend/${vout}`);
      if (s.spent && s.status?.confirmed) return null;
      const t = await this.tx(txid);
      if (!t?.inChain) return null;
      const o = t.vout[vout];
      return o ? { asset: o.asset, value: o.value, script: o.script } : null;
    },
  };
}

/** What `tx` (a reader's transaction) issues of `assetId`; null when an
 *  issuance of it hides its amount. */
export function issuedOf(tx, assetId) {
  const want = String(assetId).toLowerCase();
  let total = 0n;
  for (const i of tx.vin) {
    if (!i.issuance || String(i.issuance.asset ?? "").toLowerCase() !== want) continue;
    if (i.issuance.blinded) return null;
    total += i.issuance.amount ?? 0n;
  }
  return total;
}

/** What `tx` burns of `assetId`: its explicit outputs of the asset to a bare
 *  OP_RETURN. */
export function burnedOf(tx, assetId) {
  const want = String(assetId).toLowerCase();
  let total = 0n;
  for (const o of tx.vout) {
    if (
      String(o.asset ?? "").toLowerCase() === want &&
      String(o.script ?? "").toLowerCase() === BURN_SCRIPT &&
      o.value !== null
    ) {
      total += o.value;
    }
  }
  return total;
}

function normalizeTxid(raw) {
  if (typeof raw !== "string" || !/^[0-9a-fA-F]{64}$/.test(raw)) return null;
  return raw.toLowerCase();
}

function normalizeOutpoint(raw) {
  if (typeof raw !== "string") return null;
  const stripped = raw.replace(/^\[[a-z]+\]/i, "");
  const m = /^([0-9a-fA-F]{64}):(0|[1-9][0-9]*)$/.exec(stripped);
  if (!m) return null;
  const vout = Number(m[2]);
  if (!Number.isSafeInteger(vout)) return null;
  const txid = m[1].toLowerCase();
  return { txid, vout, key: `${txid}:${vout}` };
}

function parseStrictNonNegBigInt(v) {
  if (typeof v === "bigint") return v >= 0n ? v : null;
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v !== "string" || !/^\d+$/.test(v)) return null;
  return BigInt(v);
}

async function readTx(reader, normId, rawId) {
  let tx = await reader.tx(normId);
  if (!tx && rawId && rawId !== normId) tx = await reader.tx(rawId);
  return tx;
}

async function readUtxo(reader, normId, rawId, vout) {
  let coin = await reader.utxo(normId, vout);
  if (!coin && rawId && rawId !== normId) coin = await reader.utxo(rawId, vout);
  return coin;
}

async function readTree(trees, normId, rawId, vout) {
  try {
    return await trees.get(normId, vout);
  } catch (err) {
    if (rawId && rawId !== normId && isTreeNotFoundError(err)) return trees.get(rawId, vout);
    throw err;
  }
}

/** The script of output `vout` of `txid`, read through `reader`. */
async function prevoutScript(reader, vin) {
  if (vin.prevoutScript) return String(vin.prevoutScript).toLowerCase();
  if (!vin.txid) return null;
  const p = await readTx(reader, String(vin.txid).toLowerCase(), vin.txid);
  const s = p?.vout?.[vin.vout]?.script;
  return s === undefined || s === null ? null : String(s).toLowerCase();
}

/**
 * Check the operator's report for `assetId` against the chain.
 */
export async function checkBurnOnly({
  assetId,
  report,
  trees,
  reader,
  atOrBelow = null,
  maxLeaves = MAX_BURN_ONLY_LEAVES,
}) {
  const normAsset = String(assetId).toLowerCase();
  const out = {
    assetId,
    mintedAtoms: 0n,
    batchMintedAtoms: 0n,
    offboardMintedAtoms: 0n,
    burnedAtoms: 0n,
    liveAtoms: 0n,
    deductAtoms: 0n,
    reportedInBatches: parseStrictNonNegBigInt(report?.in_batches ?? "0") ?? 0n,
    reportedMinted: parseStrictNonNegBigInt(report?.minted ?? "0") ?? 0n,
    reportedBurned: parseStrictNonNegBigInt(report?.burned ?? "0") ?? 0n,
    mints: [],
    burns: [],
    outputs: [],
    rogueMints: [],
    hasTransientError: false,
    transientError: null,
    problems: [],
    agrees: true,
  };
  if (report?.asset && String(report.asset).toLowerCase() !== normAsset) {
    throw new Error(`the operator reported asset ${report.asset}, not ${assetId}`);
  }
  const fail = (list, item, why) => {
    item.ok = false;
    item.why = why;
    out.problems.push(`${item.kind ?? "output"} ${item.txid ?? item.outpoint}: ${why}`);
    list.push(item);
  };
  const failRogueMint = (item, onChain, why) => {
    item.status = "rogue";
    item.rogue = true;
    item.onChainAtoms = onChain === null ? null : onChain.toString();
    out.rogueMints.push({ txid: item.txid, onChainAtoms: item.onChainAtoms, why });
    fail(out.mints, item, `rogue: ${why}`);
  };
  const failTransient = (list, item, why) => {
    item.status = "unverifiable";
    item.transient = true;
    out.hasTransientError = true;
    out.transientError ??= why;
    fail(list, item, why);
  };

  const verifiedTrees = new Map();
  const getVerifiedTree = async (normRoundId, rawRoundId, batchVout) => {
    const key = `${normRoundId}:${batchVout}`;
    if (verifiedTrees.has(key)) return verifiedTrees.get(key);
    let rawTree;
    try {
      rawTree = await readTree(trees, normRoundId, rawRoundId, batchVout);
    } catch (err) {
      const res = isTreeNotFoundError(err)
        ? { ok: false, kind: "not_batch", why: `its batch's tree could not be read: ${err.message}` }
        : { ok: false, kind: "transient", why: `its batch's tree is temporarily unavailable: ${err.message}` };
      if (res.kind !== "transient") verifiedTrees.set(key, res);
      return res;
    }
    if (rawTree === null || rawTree === undefined) {
      const res = { ok: false, kind: "not_batch", why: "no batch tree published for this output" };
      verifiedTrees.set(key, res);
      return res;
    }
    try {
      const built = await verifyBurnOnlyTreeAsync(rawTree, normAsset, normRoundId, batchVout, { maxLeaves });
      const res = { ok: true, kind: "verified", built };
      verifiedTrees.set(key, res);
      return res;
    } catch (err) {
      const res = { ok: false, kind: "invalid_tree", why: err.message };
      verifiedTrees.set(key, res);
      return res;
    }
  };

  const seenMintTxs = new Set();
  const seenMintOutpoints = new Set();
  const seenOffboardOutpoints = new Set();
  const seenBurnTxs = new Set();
  const seenBurnOutpoints = new Set();
  const seenBatchOutpoints = new Set();

  // 1. Mints: deduplicated by txid and batch outpoint. Every round must make at
  //    least one locally verified burn-only batch of the asset; any published
  //    tree on an output must reconstruct byte-for-byte, and any additional
  //    asset outputs without a published batch tree must be explicit Taproot
  //    offboard outputs placed after the round's batch output(s).
  for (const e of report?.mints ?? []) {
    const normId = normalizeTxid(e?.txid);
    const item = { txid: normId ?? String(e?.txid ?? ""), kind: e?.kind, amount: String(e?.amount ?? ""), state: e?.state };
    if (!normId) {
      fail(out.mints, item, "invalid transaction id");
      continue;
    }
    if (seenMintTxs.has(normId)) {
      fail(out.mints, item, "duplicate mint transaction in report");
      continue;
    }
    seenMintTxs.add(normId);

    const tx = await readTx(reader, normId, e.txid);
    if (!tx) {
      fail(out.mints, item, "the chain reader does not know this transaction");
      continue;
    }
    if (!tx.inChain) {
      fail(out.mints, item, "not in a block of the active chain");
      continue;
    }
    const onChain = issuedOf(tx, normAsset);
    const expectedAmt = parseStrictNonNegBigInt(e.amount);
    if (onChain === null) {
      failRogueMint(item, null, "the chain shows a hidden amount");
      continue;
    }
    if (atOrBelow !== null && tx.height > atOrBelow) {
      item.ok = false;
      item.why = `in block ${tx.height}, above ${atOrBelow}`;
      out.mints.push(item);
      continue;
    }

    let verifiedBatchCount = 0;
    let verifiedBatchSum = 0n;
    let offboardCount = 0;
    let offboardSum = 0n;
    let rogueWhy = null;
    let transientWhy = null;
    const pendingBatchOutpoints = [];
    const pendingOffboardOutpoints = [];

    for (let idx = 0; idx < (tx.vout ?? []).length; idx++) {
      const o = tx.vout[idx];
      const vout = o.n ?? idx;
      const oAsset = o.asset === null || o.asset === undefined ? null : String(o.asset).toLowerCase();
      const oScript = String(o.script ?? "").toLowerCase();
      if (oAsset === null && oScript !== "") {
        rogueWhy = `output ${vout} hides its asset`;
        break;
      }
      if (oAsset !== normAsset) continue;
      if (o.value === null || o.value === undefined || o.value <= 0n) {
        rogueWhy = `output ${vout} has missing or non-positive explicit value`;
        break;
      }
      const opKey = `${normId}:${vout}`;
      if (seenMintOutpoints.has(opKey) || seenOffboardOutpoints.has(opKey) || pendingBatchOutpoints.includes(opKey) || pendingOffboardOutpoints.includes(opKey)) {
        rogueWhy = `duplicate mint outpoint ${opKey}`;
        break;
      }
      const vt = await getVerifiedTree(normId, e.txid, vout);
      if (vt.kind === "transient") {
        transientWhy = vt.why;
        break;
      }
      if (vt.kind === "invalid_tree") {
        rogueWhy = `it makes no burn-only batch of the asset at output ${vout} (${vt.why})`;
        break;
      }
      if (vt.kind === "verified") {
        if (offboardCount > 0) {
          rogueWhy = `batch output ${vout} appears after an offboard output`;
          break;
        }
        if (oScript !== vt.built.top.script_pubkey || o.value !== vt.built.top.value) {
          rogueWhy = `output ${vout} script or amount (${o.value}) does not match reconstructed burn-only batch (${vt.built.top.value})`;
          break;
        }
        pendingBatchOutpoints.push(opKey);
        verifiedBatchCount += 1;
        verifiedBatchSum += o.value;
      } else {
        // vt.kind === "not_batch": legitimate offboard outputs in an issuer
        // round have no published tree, are Taproot v1 covenant outputs
        // (`OP_1 <32-byte key>`), and follow the round's batch output(s).
        if (verifiedBatchCount === 0) {
          rogueWhy = "it makes no burn-only batch of the asset";
          break;
        }
        if (!/^5120[0-9a-f]{64}$/.test(oScript) || !liftX(Buffer.from(oScript.slice(4), "hex"))) {
          rogueWhy = `output ${vout} has no published burn-only tree and is not an Arca Taproot offboard output`;
          break;
        }
        pendingOffboardOutpoints.push(opKey);
        offboardCount += 1;
        offboardSum += o.value;
      }
    }

    if (transientWhy) {
      failTransient(out.mints, item, transientWhy);
      continue;
    }
    if (rogueWhy) {
      failRogueMint(item, onChain, rogueWhy);
      continue;
    }
    if (verifiedBatchCount === 0 || verifiedBatchSum + offboardSum !== onChain) {
      failRogueMint(
        item,
        onChain,
        verifiedBatchCount === 0
          ? "it makes no burn-only batch of the asset"
          : `verified batch (${verifiedBatchSum}) and offboard (${offboardSum}) outputs do not match issued amount (${onChain})`
      );
      continue;
    }
    if (expectedAmt === null || onChain !== expectedAmt) {
      fail(out.mints, item, `the chain shows ${onChain}, the operator ${e.amount}`);
      continue;
    }
    for (const opKey of pendingBatchOutpoints) seenMintOutpoints.add(opKey);
    for (const opKey of pendingOffboardOutpoints) seenOffboardOutpoints.add(opKey);
    item.ok = true;
    item.status = "ok";
    item.height = tx.height;
    item.batchAtoms = verifiedBatchSum.toString();
    item.offboardAtoms = offboardSum.toString();
    out.mints.push(item);
    out.mintedAtoms += onChain;
    out.batchMintedAtoms += verifiedBatchSum;
    out.offboardMintedAtoms += offboardSum;
  }

  // 2. Burns: deduplicated by txid and burn outpoint (and disjoint from mints).
  for (const e of report?.burns ?? []) {
    const normId = normalizeTxid(e?.txid);
    const item = { txid: normId ?? String(e?.txid ?? ""), kind: e?.kind, amount: String(e?.amount ?? ""), state: e?.state };
    if (!normId) {
      fail(out.burns, item, "invalid transaction id");
      continue;
    }
    if (seenBurnTxs.has(normId)) {
      fail(out.burns, item, "duplicate burn transaction in report");
      continue;
    }
    if (seenMintTxs.has(normId)) {
      fail(out.burns, item, "transaction already listed in mints");
      continue;
    }
    seenBurnTxs.add(normId);

    const tx = await readTx(reader, normId, e.txid);
    if (!tx) {
      fail(out.burns, item, "the chain reader does not know this transaction");
      continue;
    }
    if (!tx.inChain) {
      fail(out.burns, item, "not in a block of the active chain");
      continue;
    }
    let duplicateOutpoint = null;
    for (let idx = 0; idx < (tx.vout ?? []).length; idx++) {
      const o = tx.vout[idx];
      const vout = o.n ?? idx;
      if (
        String(o.asset ?? "").toLowerCase() === normAsset &&
        String(o.script ?? "").toLowerCase() === BURN_SCRIPT &&
        o.value !== null
      ) {
        const opKey = `${normId}:${vout}`;
        if (seenBurnOutpoints.has(opKey) || seenMintOutpoints.has(opKey) || seenOffboardOutpoints.has(opKey)) {
          duplicateOutpoint = opKey;
          break;
        }
        seenBurnOutpoints.add(opKey);
      }
    }
    if (duplicateOutpoint) {
      fail(out.burns, item, `duplicate burn outpoint ${duplicateOutpoint}`);
      continue;
    }
    const onChain = burnedOf(tx, normAsset);
    const expectedAmt = parseStrictNonNegBigInt(e.amount);
    if (expectedAmt === null || onChain !== expectedAmt) {
      fail(out.burns, item, `the chain shows ${onChain}, the operator ${e.amount}`);
      continue;
    }
    if (atOrBelow !== null && tx.height > atOrBelow) {
      item.ok = false;
      item.why = `in block ${tx.height}, above ${atOrBelow}`;
      out.burns.push(item);
      continue;
    }
    item.ok = true;
    item.height = tx.height;
    out.burns.push(item);
    out.burnedAtoms += onChain;
  }

  // 3. Live outputs in burn-only batches: deduplicated by canonical txid:vout
  //    (and disjoint from burn and offboard outpoints), with scriptPubKey and
  //    value verified against the locally reconstructed burn-only tree.
  let listed = 0n;
  for (const e of report?.in_batches_outputs ?? []) {
    const expectedVal = parseStrictNonNegBigInt(e?.value);
    if (expectedVal !== null) listed += expectedVal;
    const op = normalizeOutpoint(e?.outpoint);
    const normRoundId = normalizeTxid(e?.round_txid);
    const batchVout = Number(e?.batch_vout);
    const item = {
      outpoint: op ? op.key : String(e?.outpoint ?? ""),
      value: String(e?.value ?? ""),
      kind: e?.kind,
      round: `${normRoundId ?? e?.round_txid}:${e?.batch_vout}`,
    };
    if (!op) {
      fail(out.outputs, item, "invalid outpoint");
      continue;
    }
    if (seenBatchOutpoints.has(op.key)) {
      fail(out.outputs, item, `duplicate outpoint ${op.key} in report`);
      continue;
    }
    if (seenBurnOutpoints.has(op.key)) {
      fail(out.outputs, item, `outpoint ${op.key} already listed as burned`);
      continue;
    }
    if (seenOffboardOutpoints.has(op.key)) {
      fail(out.outputs, item, `outpoint ${op.key} is an offboard output, not a burn-only batch`);
      continue;
    }
    if (e?.kind !== "batch" && seenMintOutpoints.has(op.key)) {
      fail(out.outputs, item, `outpoint ${op.key} already listed as a round batch mint`);
      continue;
    }
    seenBatchOutpoints.add(op.key);

    if (!normRoundId || !Number.isSafeInteger(batchVout) || batchVout < 0) {
      fail(out.outputs, item, "invalid round batch reference");
      continue;
    }
    const vt = await getVerifiedTree(normRoundId, e.round_txid, batchVout);
    if (!vt.ok) {
      if (vt.kind === "transient") failTransient(out.outputs, item, vt.why);
      else fail(out.outputs, item, vt.why);
      continue;
    }
    const built = vt.built;

    const round = await readTx(reader, normRoundId, e.round_txid);
    if (!round?.inChain) {
      fail(out.outputs, item, "its round is in no block of the active chain");
      continue;
    }
    const roundBatchOut = (round.vout ?? []).find((o, idx) => (o.n ?? idx) === batchVout) ?? round.vout?.[batchVout];
    if (
      !roundBatchOut ||
      String(roundBatchOut.asset ?? "").toLowerCase() !== normAsset ||
      roundBatchOut.value !== built.top.value ||
      String(roundBatchOut.script ?? "").toLowerCase() !== built.top.script_pubkey
    ) {
      fail(out.outputs, item, "its round output does not match the reconstructed burn-only batch");
      continue;
    }

    const coin = await readUtxo(reader, op.txid, String(e.outpoint).replace(/^\[[a-z]+\]/i, "").split(":")[0], op.vout).catch(
      (err) => ({ error: err.message })
    );
    if (coin?.error) {
      fail(out.outputs, item, `the chain reader could not read it: ${coin.error}`);
      continue;
    }
    if (!coin) {
      fail(out.outputs, item, "not an unspent output in a block of the active chain");
      continue;
    }
    const coinAsset = coin.asset === null || coin.asset === undefined ? null : String(coin.asset).toLowerCase();
    const coinScript = String(coin.script ?? "").toLowerCase();
    if (coinAsset !== normAsset || coin.value === null || expectedVal === null || coin.value !== expectedVal) {
      fail(out.outputs, item, `the chain shows ${coin.value} of ${coin.asset}`);
      continue;
    }

    let why = null;
    if (e.kind === "batch") {
      if (op.txid !== normRoundId || op.vout !== batchVout) {
        why = "a batch output that is not the round's";
      } else if (coinScript !== built.top.script_pubkey || coin.value !== built.top.value) {
        why = "a batch output whose script is not its tree's top node";
      }
    } else if (e.kind === "node") {
      const node = built.levels[e.level]?.[e.index];
      if (!node) why = `no node ${e.level}/${e.index} in its tree`;
      else if (coinScript !== node.script_pubkey || node.value !== coin.value) {
        why = `not the published node ${e.level}/${e.index}`;
      }
    } else if (e.kind === "entry") {
      const entry = built.entries[e.index];
      if (!entry) {
        why = `no entry ${e.index} in its tree`;
      } else if (coinScript !== entry.script_pubkey || coin.value !== entry.value) {
        why = `not the reconstructed burn-only entry ${e.index}`;
      } else {
        const made = await readTx(reader, op.txid, null);
        const lowest = (built.levels[0] ?? [])
          .filter((n) => e.index >= n.children[0] && e.index < n.children[1])
          .map((n) => n.script_pubkey);
        let parentOk = false;
        for (const i of made?.vin ?? []) {
          if (lowest.includes(await prevoutScript(reader, i))) parentOk = true;
        }
        if (!made?.inChain) why = "an entry in no block of the active chain";
        else if (!parentOk) why = "an entry not made by unrolling a lowest node of its tree";
      }
    } else {
      why = `an output of unknown kind ${e.kind}`;
    }

    if (!why && atOrBelow !== null) {
      const made = await readTx(reader, op.txid, null);
      if (made?.height === null || made?.height === undefined || made.height > atOrBelow) {
        why = `made above height ${atOrBelow}`;
      } else {
        item.height = made.height;
      }
    }
    if (why) {
      fail(out.outputs, item, why);
      continue;
    }
    item.ok = true;
    out.outputs.push(item);
    out.liveAtoms += coin.value;
  }

  out.listedInBatches = listed;
  const net = out.mintedAtoms - out.burnedAtoms;
  out.deductAtoms = out.liveAtoms < net ? out.liveAtoms : net;
  if (listed !== out.reportedInBatches) {
    out.problems.push(`the operator lists outputs of ${listed} and reports ${out.reportedInBatches} in batches`);
  }
  if (atOrBelow === null) {
    if (out.mintedAtoms !== out.reportedMinted) {
      out.problems.push(`the operator reports ${out.reportedMinted} minted, the chain confirms ${out.mintedAtoms}`);
    }
    if (out.burnedAtoms !== out.reportedBurned) {
      out.problems.push(`the operator reports ${out.reportedBurned} burned, the chain confirms ${out.burnedAtoms}`);
    }
  }
  out.agrees = out.problems.length === 0 && out.liveAtoms === out.reportedInBatches;
  return out;
}

/** The figures of checkBurnOnly as JSON (decimal strings). */
export function burnOnlyJson(c) {
  return {
    mintedAtoms: c.mintedAtoms.toString(),
    burnedAtoms: c.burnedAtoms.toString(),
    liveAtoms: c.liveAtoms.toString(),
    deductedAtoms: c.deductAtoms.toString(),
    reportedInBatchesAtoms: c.reportedInBatches.toString(),
    agrees: c.agrees,
    problems: c.problems,
    mints: c.mints,
    burns: c.burns,
    outputs: c.outputs,
    ...(c.offboardMintedAtoms > 0n ? { offboardMintedAtoms: c.offboardMintedAtoms.toString() } : {}),
    ...(c.rogueMints?.length ? { rogueMints: c.rogueMints } : {}),
    ...(c.hasTransientError ? { transientError: c.transientError } : {}),
  };
}
