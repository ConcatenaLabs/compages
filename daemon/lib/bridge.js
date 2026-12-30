// Compages core: moves value between other chains and Sequentia assets.
//
// Ethereum -> Sequentia: scan confirmed Deposited events. First deposit of a
// token issues a new reissuable Sequentia asset (the daemon wallet keeps the
// reissuance token); later deposits of the same token reissue the SAME asset,
// so no token ever gets a duplicate. The minted amount is sent to the
// depositor's Sequentia address.
//
// Sequentia -> Ethereum: users create a redemption intent (a fresh Sequentia
// address bound to their Ethereum address) and send the bridged asset there
// from any wallet. Once confirmed on the active (Bitcoin-anchored) chain, the
// daemon releases the locked ether/tokens from the vault, then destroys the
// returned Sequentia amount, so circulating supply matches locked funds again
// once the burn confirms. Between payout and burn the returned units are
// "paid but not yet burned" (Bridge.liabilityOf), which the supply checks
// allow for.
//
// Solana <-> Sequentia: no vault contract; both directions are intent-based
// (see the Solana section below). Deposited SOL is minted as SOL.s through the
// same issue-or-reissue machinery, and releases are paid from the operator's
// treasury account behind the same Bitcoin-anchor finality gate.
//
// Crash safety: every irreversible step is bracketed by a persisted marker.
// If the daemon dies between a chain write and its acknowledgment, the record
// halts in a *_manual state for operator review instead of double-paying.

import crypto from "node:crypto";
import { ethers } from "ethers";
import { amountToSats, formatAssetAmount, satsToAmount } from "./seqrpc.js";
import { MintLimiter, mintNext } from "./limiter.js";
import { LeafDeposits } from "./leaves.js";
import { operatorClient, Trees, nodeReader, checkBurnOnly, issuedOf } from "./burnonly.js";
import { unitsToSats, satsToUnits, unitsToAtoms, atomsToUnits, OFT_RECEIVER_ABI } from "./eth.js";
import {
  transferTx,
  buildTx,
  ataCreateIdempotent,
  splTransferChecked,
  ataAddress,
  isSolAddress,
  b58encode,
  b58decode,
  TOKEN_PROGRAM,
  FEE_LAMPORTS,
  RENT_EXEMPT_MIN_LAMPORTS,
  TOKEN_ACCOUNT_RENT_LAMPORTS,
} from "./sol.js";

// Per-asset money cap on Sequentia chains (21M * 1e8 sats).
export const SEQ_MAX_SATS = 2_100_000_000_000_000n;

// Canonical JSON exactly as the Sequentia Asset Registry computes it (object
// keys sorted lexicographically, no insignificant whitespace). The registry
// binds metadata to an asset by requiring the asset's on-chain contract_hash to
// equal SHA256(canonical-JSON(contract)), so the bridge must issue each asset
// with this exact hash for the metadata to be verifiable.
export function canonicalizeContract(v) {
  if (Array.isArray(v)) return "[" + v.map(canonicalizeContract).join(",") + "]";
  if (v && typeof v === "object") {
    return (
      "{" +
      Object.keys(v)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonicalizeContract(v[k]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(v);
}

export function contractHash(contract) {
  return crypto.createHash("sha256").update(canonicalizeContract(contract), "utf8").digest("hex");
}

// Turn a token symbol into a registry ticker: uppercase, keep only [A-Z0-9.-],
// and suffix an origin marker (".e" Ethereum-bridged, ".s" Solana-bridged) to
// avoid colliding with a native asset of the same symbol. Registry tickers are
// 1..12 chars.
export function bridgedTicker(symbol, suffix = ".e") {
  let base = String(symbol || "").toUpperCase().replace(/[^A-Z0-9.-]/g, "");
  if (!base) base = "TOKEN";
  return `${base.slice(0, 10)}${suffix}`;
}

export function tokenKeyOf(chainId, token) {
  return token === "eth" || token === ethers.ZeroAddress
    ? `${chainId}:eth`
    : `${chainId}:${token.toLowerCase()}`;
}

/** The mapping key of a unified asset: one Sequentia asset fed by several
 *  source chains, keyed by its symbol rather than by any one chain's token. */
export function unifiedKeyOf(symbol) {
  return `unified:${String(symbol).toUpperCase()}`;
}

/** A token key as the deposit paths spell it.
 *
 *  Ethereum addresses are case-insensitive hex and are stored lowercased
 *  (tokenKeyOf does the same). Solana mints are base58, where case carries
 *  meaning: lowercasing one yields a key no deposit can ever match, so a
 *  configured source would sit there looking correct and never route. */
export function normalizeTokenKey(tokenKey) {
  const key = String(tokenKey);
  const sep = key.indexOf(":");
  if (sep < 0) return key;
  const chain = key.slice(0, sep);
  const token = key.slice(sep + 1);
  return token.startsWith("0x") || token === "eth"
    ? `${chain}:${token.toLowerCase()}`
    : `${chain}:${token}`;
}

/** Every source a mapping serves, as { tokenKey: source }.
 *
 *  An ordinary bridged asset has exactly one source, its own token on its own
 *  chain, which older state files do not spell out; synthesize it so callers
 *  can treat every mapping the same way. A unified asset carries its sources
 *  explicitly, one per chain, and is the only kind with more than one. */
export function sourcesOf(mapping) {
  if (mapping.sources) return mapping.sources;
  return {
    [mapping.tokenKey]: {
      tokenKey: mapping.tokenKey,
      chainId: mapping.chainId,
      token: mapping.token,
      decimals: mapping.decimals,
      tokenProgram: mapping.tokenProgram,
      ...(mapping.vault ? { vault: mapping.vault } : {}),
    },
  };
}

/** The source this mapping serves on `chainId`, or null if it serves none.
 *  This is what makes a redemption's release target come from the ROUTED
 *  source rather than from whichever record an asset-id lookup returned. */
export function sourceForChain(mapping, chainId) {
  for (const src of Object.values(sourcesOf(mapping))) {
    if (src.chainId === chainId) return src;
  }
  return null;
}

export function refundId(chainId, nonce, vault = null) {
  // Each vault numbers its own deposits from zero, so a refund id must name
  // the vault as well once more than one is watched. The primary vault keeps
  // the original form so ids already recorded on chain still match.
  return ethers.keccak256(
    ethers.toUtf8Bytes(vault ? `compages:refund:${chainId}:${vault}:${nonce}` : `compages:refund:${chainId}:${nonce}`)
  );
}

export function redemptionIdOf(seqChain, txid, vout) {
  return ethers.keccak256(ethers.toUtf8Bytes(`compages:redeem:${seqChain}:${txid}:${vout}`));
}

const OFT_IFACE = new ethers.Interface(OFT_RECEIVER_ABI);

/** Configured CompagesOftReceiver addresses, lowercased and de-duplicated.
 *  Omitted means none. A value that is not an address is refused: skipping a
 *  typo would treat that receiver's deposits as ordinary local ones. */
export function normalizeOftReceivers(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new Error("oftReceivers must be a list of addresses");
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const s = String(raw ?? "").trim();
    if (!ethers.isAddress(s)) throw new Error(`oftReceivers entry is not an Ethereum address: ${s}`);
    const a = ethers.getAddress(s).toLowerCase();
    if (seen.has(a)) continue;
    seen.add(a);
    out.push(a);
  }
  return out;
}

const MAX_CONFIGURED_CCTP_FEE_BPS = 1000;

function parseConfiguredBps(raw, fallback, name) {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === "boolean") {
    throw new Error(`${name} must be an integer basis-points value in 0..${MAX_CONFIGURED_CCTP_FEE_BPS}`);
  }
  let n;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`${name} must be an integer basis-points value in 0..${MAX_CONFIGURED_CCTP_FEE_BPS}`);
    }
    n = Number(trimmed);
  } else if (typeof raw === "number") {
    n = raw;
  } else {
    throw new Error(`${name} must be an integer basis-points value in 0..${MAX_CONFIGURED_CCTP_FEE_BPS}`);
  }
  if (!Number.isInteger(n) || n < 0 || n > MAX_CONFIGURED_CCTP_FEE_BPS) {
    throw new Error(`${name} must be an integer basis-points value in 0..${MAX_CONFIGURED_CCTP_FEE_BPS}`);
  }
  return n;
}

/** CCTP V2 maxFee basis points from config for user-directed outbound burns.
 *  Unset means 10 (0.10%). An explicit 0 stays 0. Malformed or out-of-range
 *  values fail closed rather than silently collapsing to 0 or 100%. */
export function configuredCctpMaxFeeBps(cfg) {
  return parseConfiguredBps(cfg?.cctpMaxFeeBps, 10, "cctpMaxFeeBps");
}

/** CCTP V2 maxFee basis points for internal Solana -> Ethereum consolidation.
 *  Defaults to 0 so consolidation never deducts from user backing unless the
 *  operator has explicitly configured a fee budget (`cctpConsolidateMaxFeeBps`). */
export function configuredCctpConsolidateMaxFeeBps(cfg) {
  return parseConfiguredBps(cfg?.cctpConsolidateMaxFeeBps, 0, "cctpConsolidateMaxFeeBps");
}

/** maxFee for a CCTP V2 burn of `amountUnits`, in the token's base units.
 *  TokenMessenger requires maxFee < amount, so a fee that would consume the
 *  transfer is lowered by one unit. A zero amount has no fee. */
export function cctpMaxFeeUnits(amountUnits, bps = 10) {
  const amount = BigInt(amountUnits);
  if (amount <= 0n) return 0n;
  let n;
  if (bps === undefined || bps === null) {
    n = 10;
  } else if (typeof bps === "boolean") {
    throw new Error("cctpMaxFeeBps must be a non-negative integer");
  } else if (typeof bps === "string") {
    const trimmed = bps.trim();
    if (!/^\d+$/.test(trimmed)) throw new Error("cctpMaxFeeBps must be a non-negative integer");
    n = Number(trimmed);
  } else if (typeof bps === "number") {
    if (!Number.isInteger(bps) || bps < 0) throw new Error("cctpMaxFeeBps must be a non-negative integer");
    n = bps;
  } else {
    throw new Error("cctpMaxFeeBps must be a non-negative integer");
  }
  if (n === 0) return 0n;
  if (n >= 10_000) return amount - 1n;
  const fee = (amount * BigInt(n)) / 10_000n;
  return fee >= amount ? amount - 1n : fee;
}

/** A minimal async mutex: `run` executes `fn` after every earlier `run` has
 *  settled. */
class Mutex {
  constructor() {
    this.tail = Promise.resolve();
  }
  run(fn) {
    const result = this.tail.then(() => fn());
    this.tail = result.catch(() => {});
    return result;
  }
}

/** Redemption states in which the payout, or the vault's reservation for
 *  it, is established on chain (paid, owed to a recipient, queued, or
 *  cancelled and reinstatable on the vault) while its units are not yet
 *  burned: gone from unreserved backing while still in the supply.
 *
 *  "releasing" is not one of them. A payout sent and not yet seen to land has
 *  not left the vault, and allowing for it would hide a shortfall of its size
 *  for as long as it stays in flight. "destroy_manual" is a burn handed to
 *  the operator, which only ever follows a payout; it is allowed for through
 *  the record's own proof of payout (payoutEstablished). */
export const PAID_NOT_BURNED = new Set(["queued", "release_cancelled", "released", "destroy_pending", "destroying"]);

/** Redemption states in which a payout is sent, or about to be, and not yet
 *  established on chain. */
export const RELEASE_IN_FLIGHT = new Set(["new", "releasing", "release_paused"]);

/** Liabilities of several assets against the custody pools that back them.
 *
 *  Two assets can be backed by the same pool: every watched vault's balance
 *  of one token, say, claimed by an older ordinary mapping and by the unified
 *  asset that took its place. Each judged alone, both can pass against the
 *  same 100 units while together they owe 200. So assets are grouped by the
 *  pools they draw on (an asset with two sources joins both pools' groups
 *  into one), and each group's combined liability is set against the pools'
 *  combined backing, each pool counted once.
 *
 *  `entries`: [{ id, precision, liabilityAtoms, extraBackingAtoms, pools:
 *  [{ key, units, decimals }] }], with `liabilityAtoms` null for an asset
 *  that could not be measured (its group is then not judged). Amounts of
 *  different precisions are compared exactly on a common scale of `decimals`
 *  places. Returns the groups of two or more assets:
 *  [{ ids, pools, decimals, liability, backing, short }], `short` null when
 *  the group could not be judged. */
export function aggregatePools(entries) {
  const parent = new Map();
  const find = (k) => {
    while (parent.get(k) !== k) {
      parent.set(k, parent.get(parent.get(k)));
      k = parent.get(k);
    }
    return k;
  };
  const union = (a, b) => parent.set(find(a), find(b));
  for (const e of entries) {
    for (const p of e.pools) if (!parent.has(p.key)) parent.set(p.key, p.key);
    for (const p of e.pools.slice(1)) union(e.pools[0].key, p.key);
  }
  const groups = new Map();
  for (const e of entries) {
    if (!e.pools.length) continue;
    const root = find(e.pools[0].key);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(e);
  }
  const out = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const pools = new Map();
    for (const e of members) for (const p of e.pools) if (!pools.has(p.key)) pools.set(p.key, p);
    let decimals = 0;
    for (const e of members) decimals = Math.max(decimals, Number(e.precision ?? 8));
    for (const p of pools.values()) decimals = Math.max(decimals, Number(p.decimals ?? 0));
    const scale = (amount, places) => BigInt(amount) * 10n ** BigInt(decimals - Number(places));
    const group = { ids: members.map((e) => e.id), pools: [...pools.keys()].sort(), decimals, liability: null, backing: null, short: null };
    const judged = members.every((e) => e.liabilityAtoms !== null && e.liabilityAtoms !== undefined) &&
      [...pools.values()].every((p) => p.units !== null && p.units !== undefined);
    if (judged) {
      let liability = 0n;
      let backing = 0n;
      for (const e of members) {
        liability += scale(e.liabilityAtoms, e.precision ?? 8);
        backing += scale(e.extraBackingAtoms ?? 0n, e.precision ?? 8);
      }
      for (const p of pools.values()) backing += scale(p.units, p.decimals ?? 0);
      group.liability = liability.toString();
      group.backing = backing.toString();
      group.short = liability > backing;
    }
    out.push(group);
  }
  return out;
}

export class Bridge {
  /**
   * @param {object} cfg     daemon config
   * @param {import('./eth.js').Eth} eth
   * @param {import('./seqrpc.js').SeqRpc} seq
   * @param {import('./state.js').State} state
   * @param {(msg: string) => void} log
   * @param {import('./sol.js').Sol | null} sol   null disables the Solana leg
   */
  constructor(cfg, eth, seq, state, log, sol = null) {
    this.cfg = cfg;
    this.eth = eth;
    this.seq = seq;
    this.state = state;
    this.log = log;
    this.sol = sol;
    // The core and Solana loops run concurrently. Two things must still happen
    // one at a time: building-and-broadcasting a burn (two burns funded at
    // once could pick the same coins), and driving any one Solana redemption
    // (both loops reach them, and two concurrent drives could each build a
    // release with its own signature, which is a double payment).
    this.burnLock = new Mutex();
    this.recordLocks = new Set();
    this.phases = {};
    // Every reissuance through a mint limiter covenant, when one is configured
    // (see limiter.js): the wallet then never holds a reissuance token.
    this.limiter = cfg.mintLimiter ? new MintLimiter(cfg, seq, log) : null;
    // Deposits paid as Arca leaves, when the bridge has a leaf wallet (see
    // leaves.js).
    this.leaves = cfg.leafWallet ? new LeafDeposits(this) : null;
    // Assets an Arca operator serves issuer-operated (see burnonly.js): the
    // operator's report of each, checked against this daemon's node.
    this.issuerOps = new Map();
    for (const [assetId, url] of Object.entries(cfg.issuerOperated ?? {})) {
      const op = operatorClient(url);
      this.issuerOps.set(assetId, { url, op, trees: new Trees(op), last: null });
    }
    this.oftReceivers = normalizeOftReceivers(cfg?.oftReceivers);
  }

  /** maxFee passed to every outbound CCTP V2 burn this daemon sends. */
  cctpMaxFee(amountUnits) {
    return cctpMaxFeeUnits(amountUnits, configuredCctpMaxFeeBps(this.cfg));
  }

  /** Lowercased OFT receiver addresses. A bridge built without the
   *  constructor (tests) reads the list from config. */
  oftReceiverAddresses() {
    if (Array.isArray(this.oftReceivers)) return this.oftReceivers;
    return normalizeOftReceivers(this.cfg?.oftReceivers);
  }

  /** True when `from` is a configured CompagesOftReceiver. */
  isOftSender(from) {
    if (!from) return false;
    const a = String(from).toLowerCase();
    if (a === ethers.ZeroAddress) return false;
    return this.oftReceiverAddresses().includes(a);
  }

  /** An OFT deposit: attributed from OftDeposit, or sent by a receiver we
   *  could not attribute. Neither may be refunded by vault.refund. */
  isOftDeposit(dep) {
    return Boolean(dep?.oft) || this.isOftSender(dep?.from);
  }

  /** The units of an issuer-operated asset that live under burn-only sweeps,
   *  and what the operator minted and burned of it, each checked on this
   *  daemon's node (burnonly.js); null for an asset no operator serves so.
   *  Read again at most every `burnOnlyRefreshMs`. Throws when the operator's
   *  report cannot be read: without it the asset's supply is not known. */
  async burnOnly(assetId, { fresh = false } = {}) {
    const io = this.issuerOps.get(assetId);
    if (!io) return null;
    const every = this.cfg.burnOnlyRefreshMs ?? 5_000;
    if (!fresh && io.last && Date.now() - io.last.at < every) return io.last.value;
    const report = await io.op("issuer_supply", { asset: assetId });
    const reader = nodeReader((method, params) => this.seq.node(method, params));
    const value = await checkBurnOnly({ assetId, report, trees: io.trees, reader });
    value.operator = io.url;
    value.limiterUnavailable = report.limiter_unavailable ?? null;
    if (!value.hasTransientError) io.last = { at: Date.now(), value };
    return value;
  }

  /** The token key of an Ethereum token named by address or "eth", or null. */
  normalizedEthTokenKey(token) {
    const t = String(token).trim();
    if (t.toLowerCase() === "eth") return tokenKeyOf(this.cfg.ethChainId, "eth");
    if (!ethers.isAddress(t)) return null;
    return tokenKeyOf(this.cfg.ethChainId, t.toLowerCase());
  }

  /** Run `fn` unless the record `key` is already being driven elsewhere. */
  async withRecord(key, fn) {
    if (this.recordLocks.has(key)) return;
    this.recordLocks.add(key);
    try {
      return await fn();
    } finally {
      this.recordLocks.delete(key);
    }
  }

  phaseOk(name) {
    const p = (this.phases[name] ??= {});
    p.lastOk = Date.now();
    p.consecutiveFailures = 0;
  }

  phaseFailed(name, e) {
    const p = (this.phases[name] ??= {});
    p.lastError = e.message;
    p.lastErrorAt = Date.now();
    p.consecutiveFailures = (p.consecutiveFailures ?? 0) + 1;
  }

  // ================= Unified assets =================
  //
  // Normally one bridged token gets one Sequentia asset, so a token key IS a
  // mapping key. USDC breaks that: the same dollar arrives from Ethereum and
  // from Solana, and issuing an asset per chain would hand the network two
  // non-fungible USDCs, the exact liquidity split Circle's Bridged USDC
  // Standard exists to prevent. So a unified asset is ONE mapping fed by
  // several token keys, and `tokenRoutes` points each of those keys at it.
  //
  // Everything downstream keeps working on a single mapping record, which is
  // what keeps supply accounting honest: one asset, one circulating figure,
  // one registry contract. Per-chain facts (which token, how many decimals,
  // how much is escrowed there) live per source instead.

  /** The mapping serving `tokenKey`, following a unified route if there is
   *  one. Returns undefined when nothing bridges that token yet. */
  mappingFor(tokenKey) {
    const s = this.state.data;
    return s.mappings[this.mappingKeyFor(tokenKey)];
  }

  /** The mapping key `tokenKey` belongs to: itself, or the unified asset that
   *  claims it. */
  mappingKeyFor(tokenKey) {
    return this.state.data.tokenRoutes?.[tokenKey] ?? tokenKey;
  }

  /** Does this mapping serve this exact source? Used as the wrong-network
   *  guard, so an asset can only ever be released on a chain it is actually
   *  backed on. For an ordinary mapping the answer is "only my own token key",
   *  identical to the single-chain rule it replaces. */
  mappingServesSource(mapping, tokenKey) {
    return Boolean(sourcesOf(mapping)[tokenKey]);
  }

  /** Unified asset definitions from config, keyed by mapping key. */
  unifiedDefs() {
    const out = {};
    for (const [symbol, def] of Object.entries(this.cfg.unified ?? {})) {
      out[unifiedKeyOf(symbol)] = { symbol, ...def };
    }
    return out;
  }

  /** The two BIP340 keys that supervise a unified asset, generated once.
   *
   *  A supervised asset is one whose issuer can freeze holders by consensus
   *  rule, which is what lets a bridged stablecoin meet the freeze obligation a
   *  regulated issuer has. Two keys, and the split is the point (Sequentia
   *  src/supervision.h):
   *
   *    operational  freezes and unfreezes, day to day
   *    recovery     replaces either key, and can do nothing else
   *
   *  A stolen operational key can grief, visibly and on chain, but can never
   *  take the authority away from its owner, because it cannot rotate. That is
   *  the entire reason for the second key.
   *
   *  BOTH ARE PERMANENT. They are committed in the asset id, so they cannot be
   *  changed for this asset ever, and an asset issued without them can never
   *  become supervised. Hence: generated once, recorded in state before the
   *  issuance that commits them, and logged loudly so they survive a lost state
   *  file. The private halves live in the node wallet, which means THAT WALLET'S
   *  BACKUP IS THE FREEZE AUTHORITY. Fine for a testnet operator; a production
   *  issuer would generate these under FROST and pass the public halves in via
   *  config instead, which is why the RPC never asks for a private key. */
  async supervisionKeysFor(mappingKey, def) {
    const s = this.state.data;
    s.supervision ??= {};
    if (s.supervision[mappingKey]) return s.supervision[mappingKey];

    // Configured public keys win: an issuer with a real signing setup brings
    // its own and the node never sees the private halves at all.
    const cfg = def.supervision ?? {};
    let operationalkey = cfg.operationalKey;
    let recoverykey = cfg.recoveryKey;

    const freshXOnly = async () => {
      const addr = await this.seq.call("getnewaddress", {});
      const info = await this.seq.call("getaddressinfo", { address: addr });
      const compressed = String(info.pubkey || "");
      if (compressed.length !== 66) {
        throw new Error(`node returned a ${compressed.length / 2}-byte pubkey, cannot use for BIP340`);
      }
      // Compressed is 33 bytes: a parity byte then the x coordinate. BIP340
      // signs under the x coordinate alone.
      return compressed.slice(2);
    };

    if (!operationalkey) operationalkey = await freshXOnly();
    if (!recoverykey) recoverykey = await freshXOnly();
    if (operationalkey === recoverykey) {
      throw new Error("supervision keys must differ; the wallet handed out the same key twice");
    }

    const keys = {
      operationalkey,
      recoverykey,
      pause: Boolean(cfg.pause),
      source: cfg.operationalKey ? "config" : "node-wallet",
      createdAt: new Date().toISOString(),
    };
    s.supervision[mappingKey] = keys;
    this.state.save();

    this.log(
      `unified ${def.symbol}: SUPERVISION KEYS, permanent and committed in the asset id. ` +
        `operational=${operationalkey} recovery=${recoverykey} pause=${keys.pause} ` +
        `source=${keys.source}. Back up the node wallet: it holds the freeze authority.`
    );
    return keys;
  }

  /** Issue every configured unified asset that does not exist yet, and route
   *  its sources to it.
   *
   *  This is a deliberate ceremony rather than a side effect of the first
   *  deposit: the asset is created with ZERO supply and exactly ONE reissuance
   *  token, so backing is exact from the very first atom and the mint
   *  authority is a single, transferable object. It runs before any deposit is
   *  accepted, and is idempotent, so a restart re-routes without re-issuing.
   *
   *  Every parameter here is permanent. The contract (name, ticker, domain,
   *  issuer key) is hashed into the asset id, and the precision is read from
   *  this issuance forever, so none of it can be corrected later. */
  async ensureUnifiedAssets() {
    const s = this.state.data;
    const defs = this.unifiedDefs();
    if (!Object.keys(defs).length) return;
    s.tokenRoutes ??= {};

    for (const [mappingKey, def] of Object.entries(defs)) {
      const sources = def.sources ?? {};
      if (!Object.keys(sources).length) {
        throw new Error(`unified asset ${def.symbol} has no sources configured`);
      }
      let mapping = s.mappings[mappingKey];

      // A ceremony whose broadcast could not be confirmed either way last time
      // is resolved before anything else: issuing again while the first one
      // might still land would create a second, rival asset.
      const pending = s.pendingUnified?.[mappingKey];
      if (!mapping && pending) {
        const fate = await this.resolveBroadcast(pending.issued.txid);
        if (fate === "unknown") {
          throw new Error(
            `unified ${def.symbol}: issuance ${pending.issued.txid} is neither provably broadcast nor provably absent; ` +
              `refusing to issue again until the node can say which`
          );
        }
        delete s.pendingUnified[mappingKey];
        if (fate === "visible") {
          mapping = this.unifiedMappingFrom(mappingKey, def, pending);
          s.mappings[mappingKey] = mapping;
          this.log(`unified ${def.symbol}: earlier issuance ${pending.issued.txid} confirmed visible; adopted`);
        }
        this.state.save();
      }

      if (!mapping) {
        const precision = def.precision ?? 8;
        const contract = await this.buildAssetContract(
          { symbol: def.symbol, name: def.name },
          null,
          null,
          { ticker: def.ticker, name: def.name, precision }
        );
        const ch = contractHash(contract);
        // Zero asset amount, one reissuance token: nothing circulates until a
        // deposit is verified, and the token supply is fixed at 1 forever so
        // "who can mint" is answerable by looking at who holds it.
        // Supervision is decided HERE and nowhere else, permanently: the keys
        // go into the asset id, so this asset and the unsupervised one are
        // different assets and no later change can convert between them.
        const supervision = def.supervision?.enabled
          ? await this.supervisionKeysFor(mappingKey, def)
          : null;

        const issued = await this.seq.call("issueasset", {
          assetamount: 0,
          tokenamount: 1,
          blind: false,
          contract_hash: ch,
          denomination: precision,
          ...(this.cfg.seqFeeAsset ? { fee_asset: this.cfg.seqFeeAsset } : {}),
          ...(supervision
            ? {
                supervision: {
                  operationalkey: supervision.operationalkey,
                  recoverykey: supervision.recoverykey,
                  pause: supervision.pause,
                },
              }
            : {}),
        });
        const ceremony = { issued, precision, contract, contractHash: ch, supervision };
        s.pendingUnified ??= {};
        s.pendingUnified[mappingKey] = ceremony;
        this.state.save();
        const fate = await this.confirmBroadcast(issued.txid);
        if (fate === "absent") {
          delete s.pendingUnified[mappingKey];
          this.state.save();
          throw new Error(`unified ${def.symbol}: issuance tx never reached the mempool`);
        }
        if (fate === "unknown") {
          throw new Error(
            `unified ${def.symbol}: could not establish whether issuance ${issued.txid} was broadcast; ` +
              `it is recorded and will be resolved on the next start`
          );
        }
        delete s.pendingUnified[mappingKey];
        mapping = this.unifiedMappingFrom(mappingKey, def, ceremony);
        s.mappings[mappingKey] = mapping;
        this.state.save();
        this.log(
          `unified ${def.symbol}: issued Sequentia asset ${issued.asset} as ${contract.ticker} ` +
            `(precision ${precision}, zero supply, 1 reissuance token ${issued.token}` +
            `${supervision ? ", SUPERVISED" + (supervision.pause ? " with pause" : "") : ""})`
        );
        await this.registerAsset(mapping).catch((e) =>
          this.log(`asset ${mapping.assetId}: registry registration deferred: ${e.message}`)
        );
        // The ceremony's one token goes straight into its mint limiter.
        if (this.limiter) {
          mapping.limiterAuto = true;
          this.state.save();
          await this.limiterHandover(mappingKey).catch((e) =>
            this.log(`unified ${def.symbol}: moving its token into the mint limiter deferred: ${e.message}`)
          );
        }
      }

      // Route every configured source at this asset. Adding a source later is
      // just a config change plus a restart; it never mints a second asset,
      // because the route makes the deposit path find this mapping.
      mapping.sources ??= {};
      for (const [tokenKey, src] of Object.entries(sources)) {
        // Ethereum token keys are case-insensitive hex and are stored
        // lowercased; Solana mints are base58, where case is significant and
        // lowercasing would silently produce a key no deposit can ever match.
        const key = normalizeTokenKey(tokenKey);
        mapping.sources[key] ??= {
          tokenKey: key,
          chainId: src.chainId,
          token: src.token,
          decimals: src.decimals,
          tokenProgram: src.tokenProgram,
          escrowedUnits: "0",
        };
        // Config is the authority on identity; escrow is the daemon's ledger.
        Object.assign(mapping.sources[key], {
          chainId: src.chainId,
          token: src.token,
          decimals: src.decimals,
          ...(src.tokenProgram ? { tokenProgram: src.tokenProgram } : {}),
          // Which vault escrows this source. A stablecoin destined for a
          // hand-off needs one that can lock its supply and burn itself, which
          // may not be the vault older assets sit in.
          ...(src.vault ? { vault: src.vault } : {}),
        });
        if (s.tokenRoutes[key] !== mappingKey) {
          s.tokenRoutes[key] = mappingKey;
          this.log(`unified ${def.symbol}: routed ${key} -> ${mappingKey}`);
        }
      }
      this.state.save();
    }
  }

  /** The mapping record for a unified asset whose issuance is visible. */
  unifiedMappingFrom(mappingKey, def, { issued, precision, contract, contractHash: ch, supervision }) {
    return {
      tokenKey: mappingKey,
      unified: true,
      symbol: def.symbol,
      name: def.name,
      precision,
      assetId: issued.asset,
      reissuanceToken: issued.token,
      entropy: issued.entropy,
      issueTxid: issued.txid,
      mintedSats: "0",
      sources: {},
      contract,
      contractHash: ch,
      registered: false,
      createdAt: new Date().toISOString(),
      supervision: supervision
        ? {
            supervised: true,
            operationalkey: supervision.operationalkey,
            recoverykey: supervision.recoverykey,
            pauseAllowed: supervision.pause,
          }
        : { supervised: false },
    };
  }

  /** Record that `units` more of a source's token now sit in that chain's
   *  escrow. The sum of these across sources is what circulating supply must
   *  equal; see /api/por.
   *
   *  `dep` is credited at most once. Escrow measures what users actually sent,
   *  not how many times we tried to mint against it, and a deposit CAN be
   *  re-driven: a mint deferred by a false negative (the reissue confirmed but
   *  we failed to see it) is retried from the top. Crediting twice would
   *  inflate the escrow figure, and an inflated escrow makes /api/por report
   *  backing that the source chain does not actually hold, which is the one
   *  direction a proof of reserves must never err in. */
  creditEscrow(mapping, tokenKey, units, dep = null) {
    this.escrowEpoch = (this.escrowEpoch ?? 0) + 1;
    if (dep) {
      dep.steps ??= {};
      if (dep.steps.escrowCredited) return;
      dep.steps.escrowCredited = true;
    }
    // Only a mapping with persisted sources keeps an escrow ledger. An
    // ordinary bridged asset predates the ledger and its source is synthesized
    // on read, so there is nowhere to record this; its backing is still the
    // vault balance, which the release checks against directly.
    const src = mapping.sources?.[tokenKey];
    if (!src) return;
    src.escrowedUnits = (BigInt(src.escrowedUnits ?? "0") + BigInt(units)).toString();
  }

  /** Circulating supply of an asset in atoms, read from the Sequentia chain
   *  rather than from this daemon's own bookkeeping.
   *
   *  That independence is the point: proof of reserves compares escrow against
   *  what the CHAIN says is circulating, so a bug in the daemon's ledger shows
   *  up as a discrepancy instead of quietly agreeing with itself. The node has
   *  no per-asset supply index, so supply is reconstructed the same way the
   *  standard's auditor does it, from issuances minus burns; the wallet has
   *  seen every one of this bridge's own issuances, which is what listissuances
   *  reports. A blinded issuance would be unknowable, so refuse to report a
   *  number rather than report a wrong one. */
  async chainSupplyAtoms(assetId) {
    const issuances = await this.seq.call("listissuances", { asset: assetId });
    const countedTxs = new Set();
    let atoms = 0n;
    for (const iss of issuances) {
      countedTxs.add(String(iss.txid).toLowerCase());
      // Read the amount from the transaction itself rather than from
      // listissuances, whose `assetamount` is -1 both for a blinded issuance
      // AND for an explicit zero one (a token-only issuance, exactly what the
      // unified ceremony performs), which would make the two indistinguishable.
      // In the raw transaction they are not: an explicit amount appears as
      // `assetamount`, a blinded one as `assetamountcommitment`, and an
      // issuance that mints no units of the asset carries neither.
      // An issuance's amount never changes once it is in a transaction, so
      // it is read once and remembered.
      this._issuanceCache ??= new Map();
      const ck = `${iss.txid}:${iss.vin}`;
      let amt = this._issuanceCache.get(ck);
      if (amt === undefined) {
        const wtx = await this.seq.call("gettransaction", { txid: iss.txid });
        const decoded = await this.seq.call("decoderawtransaction", { hexstring: wtx.hex });
        const issuance = decoded.vin?.[iss.vin]?.issuance;
        if (issuance?.assetamountcommitment) {
          throw new Error(`asset ${assetId} has a blinded issuance; supply is not knowable`);
        }
        amt = issuance?.assetamount === undefined ? 0n : amountToSats(issuance.assetamount);
        if ((wtx.confirmations ?? 0) >= (this.cfg.seqConfirmations ?? 6)) this._issuanceCache.set(ck, amt);
      }
      atoms += amt;
    }
    const burned = await this.burnedAtoms(assetId);
    // Mints of the limiter this daemon did not make and no operator lists
    // (each one halted minting when it was followed), while the chain has
    // them: the wallet never sees them, the supply holds them.
    const L = Object.values(this.state.data.mappings).find((m) => m.assetId === assetId)?.limiter;
    if (L?.foreignMints) {
      const reader = nodeReader((method, params) => this.seq.node(method, params));
      for (const [txid, amount] of Object.entries(L.foreignMints)) {
        if (amount === null) throw new Error(`the foreign mint ${txid} hides its amount; supply is not knowable`);
        if ((await reader.tx(txid))?.inChain) {
          countedTxs.add(txid.toLowerCase());
          atoms += BigInt(amount);
        }
      }
    }
    // An issuer-operated asset is also minted in the operator's rounds and
    // burned by its sweeps and claims; those the node confirms count. Rogue
    // mints listed by the operator still exist in chain supply even though
    // checkBurnOnly refuses to credit them as burn-only round mints.
    const bo = await this.burnOnly(assetId);
    if (bo) {
      if (bo.hasTransientError) {
        throw new Error(bo.transientError ?? "burn-only tree verification temporarily unavailable");
      }
      let rogueAtoms = 0n;
      for (const m of bo.rogueMints ?? []) {
        if (countedTxs.has(String(m.txid).toLowerCase())) continue;
        if (m.onChainAtoms === null || m.onChainAtoms === undefined) {
          throw new Error(`the rogue mint ${m.txid} hides its amount; supply is not knowable`);
        }
        countedTxs.add(String(m.txid).toLowerCase());
        rogueAtoms += BigInt(m.onChainAtoms);
      }
      return atoms - burned + bo.mintedAtoms + rogueAtoms - bo.burnedAtoms;
    }
    return atoms - burned;
  }

  /** Atoms of an asset this bridge has provably destroyed, summed from the
   *  wallet's own burn transactions.
   *
   *  Only a burn that is in a block counts. One sitting in the mempool can
   *  still be evicted, and counting it would understate the supply by its
   *  amount for as long as it is gone. A redemption is settled ("done", with
   *  `destroyTxid`) once its burn is `destroyConfirmations` deep, and from
   *  then on its burn is checked on the node every time it is counted until
   *  it is final (burnFinal): a shallow block can still be reorged away, and
   *  a burn that left the chain is not counted (reverifyBurns re-opens it).
   *  A record settled under an older rule, which carries no depth at all, is
   *  checked the same way. */
  async burnedAtoms(assetId) {
    let burned = 0n;
    const s = this.state.data;
    for (const rec of [...Object.values(s.redemptions ?? {}), ...Object.values(s.solRedemptions ?? {})]) {
      if (rec.assetId !== assetId || !rec.destroyTxid) continue;
      if (!this.burnFinal(rec)) {
        const info = await this.burnTxInfo(rec.destroyTxid);
        this.noteBurnDepth(rec, rec.destroyTxid, info);
        if (!(info.confirmations > 0)) {
          this._unconfirmedBurns ??= new Set();
          if (!this._unconfirmedBurns.has(rec.destroyTxid)) {
            this._unconfirmedBurns.add(rec.destroyTxid);
            this.log(`redemption ${rec.key}: burn ${rec.destroyTxid} is not in a block; not counted as destroyed`);
          }
          continue;
        }
      }
      burned += BigInt(rec.sats);
    }
    return burned;
  }

  /** Depth a burn must reach before its redemption is settled
   *  (`destroyConfirmations`, default 1), and depth past which a settled burn
   *  is final and its signed transaction no longer kept
   *  (`destroyFinalConfirmations`, default 6, never below the first). */
  burnDepths() {
    const settle = Math.max(1, Number(this.cfg.destroyConfirmations ?? 1) || 1);
    const final = Math.max(settle, Number(this.cfg.destroyFinalConfirmations ?? 6) || 6);
    return { settle, final };
  }

  /** Where one of the wallet's burn transactions stands on the Sequentia
   *  node: { state, confirmations, blockhash, blockheight }, `state` one of
   *
   *    "confirmed"   in a block, `destroyConfirmations` deep (default 1)
   *    "mempool"     waiting in the mempool, or in a block not yet that deep
   *    "conflicted"  displaced by a conflicting transaction that confirmed,
   *                  so it can never land as built
   *    "absent"      in neither: never broadcast, or evicted
   *
   *  Throws when the node cannot answer: "I could not ask" is not "absent". */
  async burnTxInfo(txid) {
    const { settle } = this.burnDepths();
    let gt = null;
    try {
      gt = await this.seq.call("gettransaction", { txid });
    } catch (e) {
      if (e.code !== -5) throw e; // -5: not a wallet transaction (yet)
    }
    const confirmations = Number(gt?.confirmations ?? 0);
    const at = { confirmations, blockhash: gt?.blockhash ?? null, blockheight: gt?.blockheight ?? null };
    if (confirmations >= settle) return { state: "confirmed", ...at };
    if (confirmations > 0) return { state: "mempool", ...at };
    if (confirmations < 0) return { state: "conflicted", ...at };
    try {
      await this.seq.node("getmempoolentry", { txid });
      return { state: "mempool", ...at };
    } catch (e) {
      if (e.code !== -5) throw e; // -5: not in the mempool
    }
    return { state: "absent", ...at };
  }

  /** Whether a settled burn is final, so it is no longer asked about: it
   *  was recorded final (destroyFinalAt) at a depth (destroyFinalDepth) that
   *  still meets `destroyConfirmations`. Raising destroyConfirmations above
   *  that depth makes it checked on chain again, as does a record made final
   *  before the depth was kept, until it is seen final at today's depths. */
  burnFinal(rec) {
    if (!rec.destroyFinalAt) return false;
    const depth = Number(rec.destroyFinalDepth);
    return Number.isFinite(depth) && depth >= this.burnDepths().settle;
  }

  /** burnTxInfo's state alone. */
  async burnTxState(txid) {
    return (await this.burnTxInfo(txid)).state;
  }

  /** Record how deep a settled burn is: its block, height and depth, and,
   *  once it is `destroyFinalConfirmations` deep, that it is final, after
   *  which the signed transaction kept to re-broadcast it is let go. */
  noteBurnDepth(rec, txid, info) {
    if (rec.destroyTxid !== txid || !(info.confirmations > 0)) return;
    const changed = rec.destroyDepth !== info.confirmations || (info.blockhash && rec.destroyBlockHash !== info.blockhash);
    if (info.blockhash && rec.destroyBlockHash && rec.destroyBlockHash !== info.blockhash) {
      this.log(`redemption ${rec.key}: burn ${txid} moved from block ${rec.destroyBlockHash} to ${info.blockhash}`);
    }
    if (info.blockhash) rec.destroyBlockHash = info.blockhash;
    if (info.blockheight !== null && info.blockheight !== undefined) rec.destroyBlockHeight = info.blockheight;
    rec.destroyDepth = info.confirmations;
    rec.destroyConfirmedAt ??= new Date().toISOString();
    if (info.confirmations >= this.burnDepths().final && !this.burnFinal(rec)) {
      rec.destroyFinalAt ??= new Date().toISOString();
      // The depth it was final at: a destroyConfirmations raised above it
      // later has it checked again (burnFinal).
      rec.destroyFinalDepth = info.confirmations;
      delete rec.destroyRecovery;
      this.state.save();
      return;
    }
    if (changed) this.state.save();
  }

  /** Check every settled burn that is not final yet, and re-open the
   *  redemption of one that is no longer `destroyConfirmations` deep: reorged
   *  out of its block, displaced by a conflict, or settled under a lower
   *  `destroyConfirmations` than the one now configured (one already final is
   *  checked again when destroyConfirmations is raised above the depth it was
   *  final at, burnFinal). Its supply is put
   *  back in the ledger and its kept signed burn becomes the pending one
   *  again, to be broadcast again, waited for, or (displaced) rebuilt by
   *  destroyRedeemed. A record settled before burns were kept has nothing to
   *  broadcast again: one whose burn left the chain is handed to the
   *  operator; one still in a block is left to deepen. */
  async reverifyBurns() {
    return this.burnLock.run(() => this.reverifyBurnsLocked());
  }

  async reverifyBurnsLocked() {
    const s = this.state.data;
    for (const rec of [...Object.values(s.redemptions ?? {}), ...Object.values(s.solRedemptions ?? {})]) {
      if (rec.status !== "done" || !rec.destroyTxid || this.burnFinal(rec)) continue;
      const txid = rec.destroyTxid;
      let info;
      try {
        info = await this.burnTxInfo(txid);
      } catch (e) {
        this.log(`redemption ${rec.key}: could not check burn ${txid}: ${e.message}`);
        continue;
      }
      this.noteBurnDepth(rec, txid, info);
      if (info.state === "confirmed") continue;
      if (info.confirmations > 0 && !rec.destroyRecovery) continue;
      const mapping = Object.values(s.mappings).find((m) => m.assetId === rec.assetId);
      if (!mapping) {
        this.log(`redemption ${rec.key}: burn ${txid} is ${info.state} but its asset is no longer mapped; left for the operator`);
        continue;
      }
      this.reopenBurn(rec, mapping, txid, info);
    }
  }

  /** Undo a settlement whose burn is no longer deep enough (reverifyBurns). */
  reopenBurn(rec, mapping, txid, info) {
    const { settle } = this.burnDepths();
    const why =
      info.state === "conflicted"
        ? "was displaced by a conflicting transaction"
        : info.confirmations > 0
          ? `is ${info.confirmations} deep, short of the ${settle} now required`
          : "is no longer in a block";
    this.escrowEpoch = (this.escrowEpoch ?? 0) + 1;
    mapping.mintedSats = (BigInt(mapping.mintedSats ?? "0") + BigInt(rec.sats)).toString();
    for (const k of ["destroyTxid", "destroyConfirmedAt", "destroyBlockHash", "destroyBlockHeight", "destroyDepth", "destroyFinalAt", "destroyFinalDepth"]) {
      delete rec[k];
    }
    rec.destroyReopened = (rec.destroyReopened ?? 0) + 1;
    rec.destroyReopenedAt = new Date().toISOString();
    if (rec.destroyRecovery) {
      rec.burn = rec.destroyRecovery;
      delete rec.destroyRecovery;
      rec.status = "destroying";
      rec.waiting = `burn ${txid} ${why} after it was counted; examining it again`;
      delete rec.error;
    } else {
      rec.status = "destroy_manual";
      rec.reorgedDestroyTxid = txid;
      rec.error = `burn ${txid} ${why} after it was counted, and its signed transaction was not kept; an operator must decide`;
    }
    this.state.save();
    this.log(`redemption ${rec.key}: burn ${txid} ${why}; the redemption is open again (${rec.status})`);
  }

  /** Record that `units` left a source's escrow on release. `rec` is debited
   *  at most once, however many paths learn that its payout landed. */
  debitEscrow(mapping, tokenKey, units, rec = null) {
    this.escrowEpoch = (this.escrowEpoch ?? 0) + 1;
    if (rec) {
      if (rec.escrowDebited) return;
      rec.escrowDebited = true;
    }
    const src = mapping.sources?.[tokenKey];
    if (!src) return;
    const now = BigInt(src.escrowedUnits ?? "0") - BigInt(units);
    if (now < 0n) {
      // More left this escrow than ever entered it. That cannot happen
      // unless something paid out that should not have: stop paying.
      this.halt(mapping.assetId, "all", `${tokenKey} escrow ledger went negative by ${-now} units`);
    }
    src.escrowedUnits = (now < 0n ? 0n : now).toString();
  }

  // ================= Ethereum -> Sequentia =================

  /** The newest block whose deposits may be minted against. By default the
   *  chain's own finalized block: a deposit minted on Sequentia cannot be
   *  taken back if an Ethereum reorg removes it, so it waits until Ethereum
   *  itself says it cannot be reorged. A fixed confirmation count
   *  (`ethFinality: "confirmations"`) is for local test chains. */
  async ethSafeHead() {
    if ((this.cfg.ethFinality ?? "finalized") === "finalized") {
      const b = await this.eth.provider.getBlock("finalized");
      if (!b) throw new Error("the Ethereum RPC returned no finalized block");
      return b.number;
    }
    return (await this.eth.provider.getBlockNumber()) - this.cfg.ethConfirmations;
  }

  async processDeposits() {
    const s = this.state.data;
    const confirmedHead = await this.ethSafeHead();
    this.lastEthSafeHead = confirmedHead;
    await this.checkDepositGaps(confirmedHead);

    const chunk = this.cfg.ethLogChunk ?? 5000;
    const initialEthBlock = s.lastEthBlock ?? 0;
    if (confirmedHead > s.lastEthBlock) {
      let from = s.lastEthBlock + 1;
      while (from <= confirmedHead) {
        const to = Math.min(from + chunk - 1, confirmedHead);
        // Every vault is on this chain and shares its block numbers, so one
        // cursor covers them all; a vault deployed later simply has no logs
        // before its deploy block.
        for (const address of this.eth.vaultAddresses) {
          const vault = this.eth.vaultFor(address);
          const logs = await vault.queryFilter(vault.filters.Deposited(), from, to);
          for (const ev of logs) {
            await this.handleDeposit(ev, address);
          }
          if ((await this.eth.vaultVersion(vault)) >= 3) {
            for (const ev of await vault.queryFilter(vault.filters.CctpUnrecognized(), from, to)) {
              this.recordUnrecognized(ev, address);
            }
          }
          await this.indexEscrowMovements(vault, address, from, to);
        }
        s.lastEthBlock = to;
        this.state.save();
        from = to + 1;
      }
    }

    // Arrivals an OFT receiver could not turn into a deposit. Track each
    // receiver's own scan cursor so a newly configured receiver catches up
    // from its start block rather than skipping everything before lastEthBlock.
    const receivers = this.oftReceiverAddresses();
    if (receivers.length) {
      s.oftLastBlocks ??= {};
      const startMap = new Map();
      if (this.cfg.oftStartBlocks && typeof this.cfg.oftStartBlocks === "object") {
        for (const [k, v] of Object.entries(this.cfg.oftStartBlocks)) {
          const norm = ethers.isAddress(k) ? ethers.getAddress(k).toLowerCase() : String(k).toLowerCase();
          startMap.set(norm, v);
        }
      }
      for (const receiver of receivers) {
        const startCfg = startMap.has(receiver)
          ? startMap.get(receiver)
          : this.cfg.oftStartBlock !== undefined
            ? this.cfg.oftStartBlock
            : this.cfg.vaultDeployBlock;
        let initialCursor = initialEthBlock;
        if (startCfg !== undefined && startCfg !== null) {
          const n = typeof startCfg === "number" ? startCfg : Number(String(startCfg).trim());
          if (!Number.isInteger(n) || n < 0) {
            throw new Error(`oftStartBlock for ${receiver} must be a non-negative integer`);
          }
          initialCursor = Math.max(0, n - 1);
        }
        const prev =
          s.oftLastBlocks[receiver] !== undefined
            ? Math.min(s.oftLastBlocks[receiver], initialEthBlock)
            : initialCursor;
        let rFrom = prev + 1;
        while (rFrom <= confirmedHead) {
          const rTo = Math.min(rFrom + chunk - 1, confirmedHead);
          const oft = this.oftContract(receiver);
          for (const ev of await oft.queryFilter(oft.filters.OftUnrecognized(), rFrom, rTo)) {
            this.recordOftUnrecognized(ev, receiver);
          }
          await this.indexOftMovements(oft, receiver, rFrom, rTo);
          s.oftLastBlocks[receiver] = rTo;
          this.state.save();
          rFrom = rTo + 1;
        }
      }
    }
  }

  /** Escrow the vault's owner moved without a deposit or a payout: liquidity
   *  rebalanced out (Rebalanced) or in (RebalancedIn), and a locked
   *  stablecoin's escrow burned at its hand-off to the issuer
   *  (LockedStablecoinBurned). Each changes what a source's escrow holds, so
   *  its ledger follows; otherwise `escrowedUnits` would keep claiming units
   *  that left, and a redemption would be sent against them.
   *
   *  Each event is applied once, by its log position, so re-reading a range
   *  after a crash does not apply it twice. Two kinds are left alone:
   *  liquidity moved to another vault this daemon watches (the source's escrow
   *  on this chain is unchanged), and the arrival of a CCTP consolidation this
   *  daemon itself started and tracks (cctpTransfers), which the CCTP
   *  pipeline credits when it lands. Anything else arriving, from the
   *  treasury or not, is credited here. */
  async indexEscrowMovements(vault, vaultAddress, from, to) {
    const events = [];
    for (const name of ["Rebalanced", "RebalancedIn", "LockedStablecoinBurned"]) {
      for (const ev of await vault.queryFilter(vault.filters[name](), from, to)) events.push({ name, ev });
    }
    await this.applyEscrowMovements(events, vaultAddress, "vault");
  }

  /** Operator liquidity an OFT receiver forwarded to its vault (its
   *  RebalancedIn): credited to the source's escrow ledger like a vault's
   *  own RebalancedIn, deduplicated the same way. Read on the receiver's own
   *  cursor (processDeposits). The receiver moves the tokens with a plain
   *  transfer, so the vault itself emits nothing for them. */
  async indexOftMovements(oft, receiverAddress, from, to) {
    const events = [];
    for (const ev of await oft.queryFilter(oft.filters.RebalancedIn(), from, to)) events.push({ name: "RebalancedIn", ev });
    await this.applyEscrowMovements(events, receiverAddress, "oft-receiver");
  }

  async applyEscrowMovements(events, contractAddress, kind) {
    const s = this.state.data;
    const pos = (ev) => ev.index ?? ev.logIndex ?? 0;
    events.sort((a, b) => (a.ev.blockNumber - b.ev.blockNumber) || (pos(a.ev) - pos(b.ev)));
    for (const { name, ev } of events) {
      const id = `${String(ev.transactionHash).toLowerCase()}:${pos(ev)}`;
      s.escrowMovements ??= {};
      if (s.escrowMovements[id]) continue;
      const token = ev.args.token === ethers.ZeroAddress ? "eth" : String(ev.args.token).toLowerCase();
      const tokenKey = tokenKeyOf(this.cfg.ethChainId, token);
      const amount = BigInt(ev.args.amount);
      let delta = name === "RebalancedIn" ? amount : -amount;
      let skipped = null;
      let consolidation = null;
      if (name === "Rebalanced" && this.eth.vaultAddresses.includes(String(ev.args.to).toLowerCase())) {
        skipped = "moved to another watched vault";
      } else if (name === "RebalancedIn" && kind === "vault") {
        consolidation = this.trackedConsolidation(contractAddress, ev.args, tokenKey);
        if (consolidation) {
          consolidation.rebalancedIn = id;
          skipped = `CCTP consolidation ${consolidation.id}, which the CCTP pipeline credits`;
        }
      }
      const mapping = this.mappingFor(tokenKey);
      const src = mapping?.sources?.[tokenKey];
      if (skipped) delta = 0n;
      else if (src?.escrowedUnits !== undefined && delta !== 0n) this.adjustEscrow(mapping, tokenKey, delta, `${name} in ${ev.transactionHash}`);
      s.escrowMovements[id] = {
        ...(kind === "vault" ? { vault: contractAddress } : { receiver: contractAddress }),
        event: name,
        tokenKey,
        amount: amount.toString(),
        applied: delta.toString(),
        ...(skipped ? { skipped } : {}),
        ...(consolidation ? { consolidation: consolidation.id } : {}),
        ...(name === "Rebalanced" ? { to: String(ev.args.to), destination: ev.args.destination } : {}),
        ...(name === "RebalancedIn" ? { sourceDomain: Number(ev.args.sourceDomain), sender: String(ev.args.sender) } : {}),
        ethTxHash: ev.transactionHash,
        ethBlock: ev.blockNumber,
      };
      this.state.save();
      const where = kind === "vault" ? `vault ${contractAddress}` : `OFT receiver ${contractAddress}`;
      this.log(`${where}: ${name} of ${amount} ${tokenKey}${skipped ? ` (${skipped}; ledger unchanged)` : ""}`);
    }
  }

  /** The consolidation in cctpTransfers a vault's RebalancedIn is the
   *  arrival of, or null. Who sent it is not enough to tell: the operator can
   *  move USDC from the same treasury by hand, and that arrival is nobody's
   *  but this event's to credit. So the event is matched to a consolidation
   *  this daemon started and has not matched yet: sent from Solana by the
   *  treasury, into this vault, of this token, and of the amount it burned
   *  less Circle's fee (exactly, once the attestation has said what the fee
   *  was; otherwise within the fee the burn allowed). */
  trackedConsolidation(vaultAddress, args, tokenKey) {
    if (Number(args.sourceDomain) !== 5) return null;
    const treasury = this.sol?.treasury?.address
      ? `0x${Buffer.from(b58decode(this.sol.treasury.address)).toString("hex")}`.toLowerCase()
      : null;
    if (treasury && String(args.sender).toLowerCase() !== treasury) return null;
    const amount = BigInt(args.amount);
    for (const r of Object.values(this.state.data.cctpTransfers ?? {})) {
      if (r.kind !== "consolidate" || r.rebalancedIn || !r.burn?.signature) continue;
      if (String(r.vault ?? "").toLowerCase() !== String(vaultAddress).toLowerCase()) continue;
      if (r.toTokenKey && r.toTokenKey !== tokenKey) continue;
      const gross = BigInt(r.amount);
      const matches =
        r.feeExecuted !== undefined && r.feeExecuted !== null
          ? amount === gross - BigInt(r.feeExecuted)
          : amount <= gross && amount >= gross - cctpMaxFeeUnits(gross, configuredCctpConsolidateMaxFeeBps(this.cfg));
      if (matches) return r;
    }
    return null;
  }

  /** Move a source's escrow ledger by `delta` units for something the
   *  vault's owner did. Unlike a payout's debit, falling below zero does not
   *  halt: the ledger was simply short of what the vault held, and whether
   *  backing is short is decided against the chain (checkInvariants). */
  adjustEscrow(mapping, tokenKey, delta, why) {
    const src = mapping.sources?.[tokenKey];
    if (!src) return;
    this.escrowEpoch = (this.escrowEpoch ?? 0) + 1;
    const now = BigInt(src.escrowedUnits ?? "0") + BigInt(delta);
    if (now < 0n) this.log(`${tokenKey}: escrow ledger would go negative by ${-now} units on ${why}; set to zero`);
    src.escrowedUnits = (now < 0n ? 0n : now).toString();
  }

  /** The state key of deposit `nonce` on `vaultAddress`. The primary vault
   *  keeps the bare nonce so existing records and refund ids stay valid. */
  depositKey(nonce, vaultAddress) {
    const isPrimary =
      !vaultAddress || String(this.cfg.vaultAddress ?? "").toLowerCase() === String(vaultAddress).toLowerCase();
    return isPrimary ? String(nonce) : `${vaultAddress}:${nonce}`;
  }

  /** Every vault numbers its deposits 0, 1, 2, ... with no gaps, so the
   *  count at the safe head says exactly which records must exist. A missing
   *  one means a log the RPC failed to return (a lagging node behind a load
   *  balancer can answer an eth_getLogs range with nothing and let the cursor
   *  move past it). Re-read the whole vault once; if a deposit is still
   *  missing, report it rather than let it vanish silently. */
  async checkDepositGaps(safeHead) {
    const s = this.state.data;
    const every = this.cfg.gapCheckMinutes ?? 10;
    if (this._lastGapCheck && Date.now() - this._lastGapCheck < every * 60_000) return;
    if (safeHead > s.lastEthBlock) return; // still catching up; check once level
    this._lastGapCheck = Date.now();
    const missing = [];
    for (const address of this.eth.vaultAddresses) {
      const vault = this.eth.vaultFor(address);
      let count;
      try {
        count = Number(await vault.depositCount({ blockTag: s.lastEthBlock }));
      } catch {
        continue; // a vault not yet deployed at that height
      }
      const lost = [];
      for (let n = 0; n < count; n++) if (!s.deposits[this.depositKey(n, address)]) lost.push(n);
      if (!lost.length) continue;
      this.log(`vault ${address}: deposits ${lost.join(",")} have no record; re-reading the vault`);
      const from = this.eth.deployBlockOf(address) ?? this.cfg.vaultDeployBlock ?? 0;
      const chunk = this.cfg.ethLogChunk ?? 5000;
      for (let b = from; b <= s.lastEthBlock; b += chunk) {
        const logs = await vault.queryFilter(vault.filters.Deposited(), b, Math.min(b + chunk - 1, s.lastEthBlock));
        for (const ev of logs) await this.handleDeposit(ev, address);
      }
      for (const n of lost) if (!s.deposits[this.depositKey(n, address)]) missing.push(`${address}#${n}`);
    }
    this.missingDeposits = missing;
  }

  /** USDC that reached a vault by CCTP for no purpose the vault recognised
   *  (a malformed deposit instruction, say). It belongs to whoever burned it
   *  on the source chain, so it is recorded for a refund there. */
  recordUnrecognized(ev, vaultAddress) {
    const s = this.state.data;
    const key = `${vaultAddress}:cctp:${ev.args.cctpNonce}`;
    if (s.deposits[key]) return;
    s.deposits[key] = {
      nonce: key,
      key,
      vault: vaultAddress,
      tag: `cctp arrival ${String(ev.args.cctpNonce).slice(0, 10)}`,
      ethTxHash: ev.transactionHash,
      ethBlock: ev.blockNumber,
      token: "cctp-usdc",
      amountUnits: ev.args.amount.toString(),
      cctp: { sourceDomain: Number(ev.args.sourceDomain), sender: ev.args.sender, cctpNonce: ev.args.cctpNonce },
      refundIdHex: ethers.keccak256(ethers.toUtf8Bytes(`compages:cctp-unrecognized:${ev.args.cctpNonce}`)),
      status: "refund_pending",
      refundReason: "arrived by CCTP without a valid Sequentia address",
      steps: {},
      createdAt: new Date().toISOString(),
    };
    this.state.save();
    this.log(`vault ${vaultAddress}: USDC arrived by CCTP for no recognised purpose; refunding it to domain ${ev.args.sourceDomain}`);
  }

  /** The contract the daemon reads OftUnrecognized from. Cached per address. */
  oftContract(address) {
    this._oftContracts ??= new Map();
    const key = String(address).toLowerCase();
    let c = this._oftContracts.get(key);
    if (!c) {
      const runner = this.eth?.wallet ?? this.eth?.provider;
      if (!runner) throw new Error(`no Ethereum provider to read OFT receiver ${key}`);
      c = new ethers.Contract(key, OFT_RECEIVER_ABI, runner);
      this._oftContracts.set(key, c);
    }
    return c;
  }

  /** The OftDeposit in `receipt` for this vault deposit, or null when it is
   *  missing or ambiguous. The log has to come from the receiver itself:
   *  anyone can emit a lookalike from another contract in the same transaction. */
  oftAttribution(receipt, receiver, nonce, amount) {
    const wantNonce = BigInt(nonce);
    const wantAmount = BigInt(amount);
    const addr = String(receiver).toLowerCase();
    const found = [];
    for (const log of receipt?.logs ?? []) {
      if (String(log.address ?? "").toLowerCase() !== addr) continue;
      let parsed;
      try {
        parsed = OFT_IFACE.parseLog(log);
      } catch {
        continue;
      }
      if (parsed?.name !== "OftDeposit") continue;
      if (BigInt(parsed.args.nonce) !== wantNonce) continue;
      if (BigInt(parsed.args.amount) !== wantAmount) continue;
      found.push(parsed);
    }
    if (found.length !== 1) return null;
    const e = found[0];
    return {
      receiver: addr,
      srcEid: Number(e.args.srcEid),
      sender: e.args.sender,
      guid: e.args.guid,
      amount: e.args.amount.toString(),
    };
  }

  /** Persist an OftUnrecognized arrival. Keyed by receiver and guid, which the
   *  receiver accepts at most once, so a re-scan does not file it twice. */
  recordOftUnrecognized(ev, receiver) {
    const s = this.state.data;
    s.oftUnrecognized ??= {};
    const addr = String(receiver).toLowerCase();
    const guid = ev.args.guid;
    const key = `${addr}:${guid}`;
    const existing = s.oftUnrecognized[key];
    if (existing) {
      if (existing.ethTxHash === ev.transactionHash && existing.ethBlock === ev.blockNumber) return;
      existing.srcEid = Number(ev.args.srcEid);
      existing.sender = ev.args.sender;
      existing.amount = ev.args.amount.toString();
      existing.composeMsg = ev.args.composeMsg;
      existing.ethTxHash = ev.transactionHash;
      existing.ethBlock = ev.blockNumber;
      existing.updatedAt = new Date().toISOString();
      this.state.save();
      this.log(
        `oft receiver ${addr}: updated unrecognized arrival ${guid} after rescan ` +
          `(${ev.transactionHash} at block ${ev.blockNumber})`
      );
      return;
    }
    s.oftUnrecognized[key] = {
      key,
      receiver: addr,
      srcEid: Number(ev.args.srcEid),
      sender: ev.args.sender,
      guid,
      amount: ev.args.amount.toString(),
      composeMsg: ev.args.composeMsg,
      ethTxHash: ev.transactionHash,
      ethBlock: ev.blockNumber,
      createdAt: new Date().toISOString(),
    };
    this.state.save();
    this.log(
      `oft receiver ${addr}: unrecognized arrival from endpoint ${ev.args.srcEid} ` +
        `(${ev.args.amount} units, ${ev.transactionHash}); recorded for a manual return`
    );
  }

  /** Stop an OFT deposit from being refunded by vault.refund. That call pays
   *  the receiver contract, consumes the refund id, and leaves the sender
   *  with nothing on either chain. The record stays so an operator can return
   *  the tokens on the source chain. */
  parkOftManualRefund(dep) {
    const reason = dep.oft
      ? `OFT deposit from endpoint ${dep.oft.srcEid} sender ${dep.oft.sender} must be returned on the source chain; a vault refund would pay ${dep.oft.receiver} and consume the refund id`
      : `deposit from OFT receiver ${String(dep.from).toLowerCase()} has no source attribution; a vault refund would trap the tokens in the receiver`;
    if (dep.status === "refund_oft_manual" && dep.refundManualReason === reason) return;
    dep.status = "refund_oft_manual";
    dep.refundManualReason = reason;
    this.state.save();
    this.log(`${dep.tag ?? `deposit #${dep.nonce}`}: parked for a manual OFT return`);
  }

  async handleDeposit(ev, vaultAddress = null) {
    const s = this.state.data;
    const nonce = ev.args.nonce.toString();
    // Vaults number their deposits independently, so nonce alone stops being
    // unique the moment a second vault is watched. The primary vault keeps
    // the bare nonce as its key so existing records and their on-chain refund
    // ids are untouched.
    const key = this.depositKey(nonce, vaultAddress);
    if (s.deposits[key]) {
      // Already seen. The same nonce with a different transaction would mean
      // a reorg rewrote the vault's history under a record: say so loudly.
      const known = s.deposits[key];
      if (known.ethTxHash && known.ethTxHash.toLowerCase() !== ev.transactionHash.toLowerCase()) {
        this.log(`deposit ${key}: seen again in a DIFFERENT transaction (${ev.transactionHash} vs ${known.ethTxHash})`);
        this.depositConflicts = [...new Set([...(this.depositConflicts ?? []), key])];
      }
      return;
    }

    const token = ev.args.token === ethers.ZeroAddress ? "eth" : ev.args.token.toLowerCase();
    // A deposit that arrived by CCTP names no depositor on this chain (from
    // is zero); its CctpDeposit event, in the same transaction, says where it
    // came from, which is where a refund must go.
    let cctp = null;
    if (ev.args.from === ethers.ZeroAddress && vaultAddress) {
      const vault = this.eth.vaultFor(vaultAddress);
      const receipt = await this.eth.provider.getTransactionReceipt(ev.transactionHash);
      // Without the receipt the deposit's source is unknown, and a refund
      // would have nowhere to go: retry the scan rather than record it so.
      if (!receipt) throw new Error(`receipt of ${ev.transactionHash} not available yet`);
      for (const log of receipt.logs ?? []) {
        let e;
        try {
          e = vault.interface.parseLog(log);
        } catch {
          continue;
        }
        if (e?.name === "CctpDeposit" && e.args.nonce === ev.args.nonce) {
          cctp = { sourceDomain: Number(e.args.sourceDomain), sender: e.args.sender, cctpNonce: e.args.cctpNonce };
        }
      }
    }
    // A deposit whose `from` is a configured OFT receiver was not sent by a
    // local account. Attribute it from OftDeposit, or park it: minting it as
    // an ordinary deposit, or refunding it to `from`, both lose the sender.
    let oft = null;
    let oftReview = null;
    if (this.isOftSender(ev.args.from)) {
      const receipt = await this.eth.provider.getTransactionReceipt(ev.transactionHash);
      // No receipt, or a receipt whose logs have not been filled in yet, is
      // retried. A receipt that has logs but no matching OftDeposit is final.
      if (!receipt?.logs?.length) throw new Error(`receipt of ${ev.transactionHash} not available yet`);
      oft = this.oftAttribution(receipt, ev.args.from, ev.args.nonce, ev.args.amount);
      if (!oft) oftReview = "OFT receiver deposit has no OftDeposit log matching its nonce and amount";
    }
    const dep = {
      nonce,
      key,
      vault: vaultAddress ?? null,
      tag: `deposit #${nonce}`,
      ethTxHash: ev.transactionHash,
      ethBlock: ev.blockNumber,
      token,
      tokenKey: tokenKeyOf(this.cfg.ethChainId, token),
      from: ev.args.from,
      amountUnits: ev.args.amount.toString(),
      seqAddress: ev.args.sequentiaAddress,
      ...(cctp ? { cctp } : {}),
      ...(oft ? { oft } : {}),
      status: oftReview ? "oft_review" : "minting",
      ...(oftReview ? { error: oftReview } : {}),
      steps: {},
      createdAt: new Date().toISOString(),
    };
    s.deposits[key] = dep;
    this.state.save();
    if (oftReview) {
      this.log(`deposit #${nonce}: ${oftReview}; parked for review`);
      return;
    }
    this.log(
      `deposit #${nonce}: ${dep.amountUnits} units of ${token} from ${dep.from} -> ${dep.seqAddress}`
    );

    try {
      await this.mintDeposit(dep);
    } catch (e) {
      if (dep.status === "minting") this.mintFailed(dep, e);
    }
  }

  async mintDeposit(dep) {
    // A retry of an unattributed OFT deposit must not mint it. handleDeposit
    // already parks the first sighting; this covers a record an operator
    // sent back through the mint path.
    if (this.isOftSender(dep.from) && !dep.oft) {
      dep.status = "oft_review";
      dep.error ??= "OFT receiver deposit has no OftDeposit attribution; it was not minted";
      this.state.save();
      this.log(`${dep.tag ?? `deposit #${dep.nonce}`}: ${dep.error}`);
      return;
    }
    const s = this.state.data;

    // 1. Validate the destination address on the Sequentia node.
    const v = await this.seq.node("validateaddress", { address: dep.seqAddress });
    if (!v.isvalid) {
      this.log(`deposit #${dep.nonce}: invalid Sequentia address, scheduling refund`);
      dep.status = "refund_pending";
      dep.refundReason = "invalid Sequentia address";
      this.state.save();
      return;
    }

    // 2. Resolve token metadata and the deposit amount in atoms. A unified
    //    asset is found through its route, so a second source chain reissues
    //    the one asset instead of minting a rival one.
    let mapping = this.mappingFor(dep.tokenKey);
    const src = mapping ? sourcesOf(mapping)[dep.tokenKey] : null;
    const meta = src ?? mapping ?? (await this.eth.tokenMetadata(dep.token));
    const sats = unitsToAtoms(dep.amountUnits, meta.decimals, mapping?.precision);
    if (sats === 0n) {
      dep.status = "refund_pending";
      dep.refundReason = "amount too small to represent on Sequentia";
      this.state.save();
      return;
    }
    const minted = Boolean(dep.steps.issueTxid || dep.steps.mintTxid);
    const already = mapping && !minted ? BigInt(mapping.mintedSats) : 0n;
    if (!minted && already + sats > SEQ_MAX_SATS) {
      dep.status = "refund_pending";
      dep.refundReason = "would exceed the Sequentia per-asset amount cap";
      this.state.save();
      return;
    }
    dep.sats = sats.toString();
    if (mapping && this.haltedReason(mapping.assetId, "mint")) return this.holdForHalt(dep, mapping.assetId);

    // A deposit to a leaf intent's address: paid as an Arca leaf, or, when
    // its receive request can no longer be paid, the intent's fallback. The
    // decision is made once, before anything is minted.
    const leafIntent = this.state.data.leafIntents?.[dep.seqAddress];
    if (leafIntent && !dep.leaf?.route) {
      if (this.leaves) {
        await this.leaves.decide(dep, mapping);
      } else {
        dep.leaf = { intent: dep.seqAddress, route: "fallback", fallbackReason: "the bridge has no leaf wallet configured" };
        if (leafIntent.fallback?.kind === "address") dep.seqAddress = leafIntent.fallback.address;
        else {
          dep.status = "refund_pending";
          dep.refundReason = "the bridge has no leaf wallet configured, and the intent names no fallback address";
        }
        this.state.save();
      }
      if (dep.status === "refund_pending") return;
    }

    // 3. First bridge of this token: issue a brand-new reissuable asset with
    //    exactly the deposit amount. Later deposits: reissue the same asset.
    mapping = await this.ensureMintedMapping(dep, dep.tokenKey, sats, {
      chainId: this.cfg.ethChainId,
      token: dep.token,
      vault: dep.vault ?? null,
      meta: { symbol: meta.symbol, name: meta.name, decimals: meta.decimals },
      chainName: this.cfg.ethChainName,
      tickerSuffix: ".e",
    });
    if (!mapping) return; // deferred or halted; status/markers already recorded
    dep.assetId = mapping.assetId;
    // The deposit is now backed: the tokens are in this chain's escrow.
    this.creditEscrow(mapping, dep.tokenKey, dep.amountUnits, dep);
    this.state.save();

    // A leaf deposit's mint went to the leaf wallet: the leaf phase boards
    // and pays it from there.
    if (dep.leaf?.route === "leaf") return this.leaves.minted(dep);
    await this.sendMinted(dep, mapping);
  }

  /** Issue-or-reissue the bridged asset for `tokenKey` by `sats`, creating the
   *  mapping (with its registry contract) on first use. Shared by every leg;
   *  `origin` describes where the deposit came from: { chainId, token, meta:
   *  {symbol, name, decimals}, chainName, tickerSuffix }. Returns the mapping,
   *  or null when the mint was deferred or is unresolved (dep status and
   *  markers already recorded).
   *
   *  Idempotent per deposit: once a deposit's mint is recorded, calling this
   *  again returns the mapping without minting, so a deposit re-driven after a
   *  crash or a failed delivery can never be minted twice. */
  async ensureMintedMapping(dep, tokenKey, sats, origin) {
    const s = this.state.data;
    const tag = dep.tag ?? `deposit #${dep.nonce}`;
    // Follow a unified route before deciding to issue: this lookup is the one
    // and only thing standing between a second source chain and a duplicate,
    // liquidity-splitting asset.
    const mappingKey = this.mappingKeyFor(tokenKey);
    if (dep.steps.issueTxid || dep.steps.mintTxid) return s.mappings[mappingKey];

    let mapping = s.mappings[mappingKey];
    if (!mapping) {
      // Only one first issuance per token may be in flight. If another
      // deposit's issuance of this token is still being settled, issuing here
      // could create a second, rival asset.
      const other = this.issuanceInFlight(mappingKey, dep);
      if (other) {
        dep.waiting = `waiting for ${other.tag ?? `deposit #${other.nonce}`}'s issuance of this token to settle`;
        dep.status = "mint_retry";
        dep.nextAttemptAt = new Date(Date.now() + 60_000).toISOString();
        this.state.save();
        return null;
      }
      // Anyone can create a token and bridge it, and each first bridge makes
      // the operator issue and register a new asset. Cap how many per day so
      // that cannot be turned into an unbounded fee and registry bill.
      const dayAgo = Date.now() - 86_400_000;
      const recent = Object.values(s.mappings).filter((m) => Date.parse(m.createdAt ?? 0) > dayAgo && !m.unified).length;
      if (recent >= (this.cfg.maxNewAssetsPerDay ?? 20)) {
        dep.waiting = "the daily limit on newly bridged tokens is reached; this deposit mints tomorrow";
        this.deferMint(dep, "pendingIssue", new Error(dep.waiting));
        return null;
      }
      // Build the registry contract up front and issue the asset committed to
      // its hash, so the metadata is bound on-chain and independently verifiable.
      const contract = await this.buildAssetContract(origin.meta, origin.chainName, origin.tickerSuffix);
      const ch = contractHash(contract);

      dep.steps.pendingIssue = true;
      this.state.save();
      let issued;
      try {
        issued = await this.seq.call("issueasset", {
          assetamount: satsToAmount(sats),
          tokenamount: 1,
          blind: false,
          contract_hash: ch,
          ...(this.cfg.seqFeeAsset ? { fee_asset: this.cfg.seqFeeAsset } : {}),
        });
      } catch (e) {
        if (typeof e.code === "number") {
          this.deferMint(dep, "pendingIssue", e);
          return null;
        }
        throw e;
      }
      // Everything needed to finish the step is recorded BEFORE asking whether
      // it landed, so an unanswered question can be asked again later instead
      // of being guessed at.
      dep.steps.issueCandidate = {
        txid: issued.txid,
        asset: issued.asset,
        token: issued.token,
        entropy: issued.entropy,
        sats: sats.toString(),
        mappingKey,
        tokenKey,
        origin: { chainId: origin.chainId, token: origin.token, meta: origin.meta, vault: origin.vault ?? null },
        contract,
        contractHash: ch,
      };
      this.state.save();
      const fate = await this.confirmBroadcast(issued.txid);
      if (fate === "absent") {
        delete dep.steps.issueCandidate;
        this.deferMint(dep, "pendingIssue", new Error("issuance tx never reached the mempool"));
        return null;
      }
      if (fate === "unknown") {
        this.markUnresolved(dep, `could not establish whether issuance ${issued.txid} was broadcast`);
        return null;
      }
      mapping = this.finishIssue(dep);
      await this.registerAsset(mapping).catch((e) =>
        this.log(`asset ${mapping.assetId}: registry registration deferred: ${e.message}`)
      );
      // A new asset's token goes straight into its mint limiter: every later
      // deposit of this token mints through the covenant.
      if (this.limiter) {
        mapping.limiterAuto = true;
        this.state.save();
        await this.limiterHandover(mappingKey).catch((e) =>
          this.log(`asset ${mapping.assetId}: moving its token into the mint limiter deferred: ${e.message}`)
        );
      }
    } else if (this.limiter) {
      mapping = await this.mintThroughLimiter(dep, mappingKey, mapping, sats);
    } else {
      dep.steps.pendingMint = true;
      this.state.save();
      let re;
      try {
        re = await this.seq.call("reissueasset", {
          asset: mapping.assetId,
          assetamount: satsToAmount(sats),
          ...(this.cfg.seqFeeAsset ? { fee_asset: this.cfg.seqFeeAsset } : {}),
        });
      } catch (e) {
        if (typeof e.code === "number") {
          this.deferMint(dep, "pendingMint", e);
          return null;
        }
        throw e;
      }
      dep.steps.mintCandidate = { txid: re.txid, sats: sats.toString(), mappingKey };
      this.state.save();
      const fate = await this.confirmBroadcast(re.txid);
      if (fate === "absent") {
        delete dep.steps.mintCandidate;
        this.deferMint(dep, "pendingMint", new Error("reissuance tx never reached the mempool"));
        return null;
      }
      if (fate === "unknown") {
        this.markUnresolved(dep, `could not establish whether reissuance ${re.txid} was broadcast`);
        return null;
      }
      mapping = this.finishReissue(dep);
    }
    return mapping;
  }

  /** The key a deposit's token maps to, on either leg. */
  depositTokenKey(d) {
    if (d.tokenKey) return d.tokenKey;
    const label = this.cfg.solChainLabel ?? "solana-devnet";
    return !d.mint || d.mint === "sol" ? this.solTokenKey() : `${label}:${d.mint}`;
  }

  /** Another deposit whose first issuance of `mappingKey` is in flight or
   *  unsettled (recorded, or interrupted before it could be), or null. */
  issuanceInFlight(mappingKey, self) {
    const s = this.state.data;
    for (const d of [...Object.values(s.deposits), ...Object.values(s.solDeposits)]) {
      if (d === self || !d.steps) continue;
      const c = d.steps.issueCandidate;
      if (c ? c.mappingKey === mappingKey : d.steps.pendingIssue && this.mappingKeyFor(this.depositTokenKey(d)) === mappingKey) {
        return d;
      }
    }
    return null;
  }

  /** Record a confirmed first issuance: create the mapping, clear the marker. */
  finishIssue(dep) {
    const s = this.state.data;
    const c = dep.steps.issueCandidate;
    const tag = dep.tag ?? `deposit #${dep.nonce}`;
    const existing = s.mappings[c.mappingKey];
    if (existing && existing.assetId !== c.asset) {
      // Never overwrite a token's asset. This cannot happen while the
      // in-flight guard holds; if it ever does, a person must look.
      dep.status = "failed_manual";
      dep.error = `issuance ${c.txid} created asset ${c.asset}, but ${c.mappingKey} already maps to ${existing.assetId}`;
      this.state.save();
      this.log(`${tag}: ${dep.error}`);
      return existing;
    }
    const mapping = {
      tokenKey: c.tokenKey,
      chainId: c.origin.chainId,
      token: c.origin.token,
      symbol: c.origin.meta.symbol,
      name: c.origin.meta.name,
      decimals: c.origin.meta.decimals,
      // The vault that took this token's first deposit holds its escrow, and
      // its payouts come from there.
      ...(c.origin.vault ? { vault: c.origin.vault } : {}),
      assetId: c.asset,
      reissuanceToken: c.token,
      entropy: c.entropy,
      issueTxid: c.txid,
      firstDepositNonce: dep.nonce ?? dep.sig ?? null,
      mintedSats: c.sats,
      contract: c.contract,
      contractHash: c.contractHash,
      registered: false,
      createdAt: new Date().toISOString(),
    };
    s.mappings[c.mappingKey] = mapping;
    delete dep.steps.pendingIssue;
    delete dep.steps.issueCandidate;
    dep.steps.issueTxid = c.txid;
    this.state.save();
    this.log(
      `${tag}: issued NEW Sequentia asset ${c.asset} for ${c.origin.meta.symbol} as ${c.contract.ticker} (${c.tokenKey})`
    );
    return mapping;
  }

  /** Record a confirmed reissuance: count the supply, clear the marker. A
   *  mint through the limiter also moves the limiter on to its successor. */
  finishReissue(dep) {
    const s = this.state.data;
    const c = dep.steps.mintCandidate;
    const mapping = s.mappings[c.mappingKey];
    mapping.mintedSats = (BigInt(mapping.mintedSats) + BigInt(c.sats)).toString();
    if (c.limiter && mapping.limiter && mapping.limiter.coin?.txid === c.limiter.from.txid) {
      mapping.limiter.coin = c.limiter.coin;
      mapping.limiter.coinHex = c.limiter.hex;
      mapping.limiter.state = c.limiter.state;
    }
    delete dep.steps.pendingMint;
    delete dep.steps.mintCandidate;
    dep.steps.mintTxid = c.txid;
    this.state.save();
    this.log(
      `${dep.tag ?? `deposit #${dep.nonce}`}: reissued ${formatAssetAmount(c.sats, mapping.precision)} of existing asset ${mapping.assetId} (${mapping.symbol})`
    );
    return mapping;
  }

  // ================= The mint limiter =================

  /** Mint `sats` of the mapping's asset through its mint limiter: a spend of
   *  the covenant coin that holds the token, signed by the operator key and
   *  checked by the covenant against the window's allowance. Returns the
   *  mapping, or null when the mint waits (status and markers recorded).
   *
   *  The same crash discipline as a bare reissuance: the transaction id is
   *  recorded before broadcast, and only a proven absence permits a retry. A
   *  mint the covenant would refuse is refused by the tool before anything
   *  exists, so a full window waits for the next instead of failing. */
  async mintThroughLimiter(dep, mappingKey, mapping, sats) {
    const tag = dep.tag ?? `deposit #${dep.nonce}`;
    const wait = (why, ms) => {
      dep.status = "mint_retry";
      dep.waiting = why;
      dep.nextAttemptAt = new Date(Date.now() + ms).toISOString();
      this.state.save();
      return null;
    };
    if (!mapping.limiter?.coin) {
      // Fail closed: once the bridge mints through limiters, a token still
      // in the wallet is moved in first, never reissued bare.
      return wait(
        mapping.limiter?.recovered
          ? `the ${mapping.symbol} token was recovered from its mint limiter by the cold key; minting waits for a new limiter`
          : `the ${mapping.symbol} reissuance token is not in its mint limiter yet (admin: limiter-move ${mappingKey})`,
        5 * 60_000
      );
    }
    return this.limiter.exclusive(mappingKey, async () => {
      const L = mapping.limiter;
      const now = await this.limiterReconcile(mappingKey, mapping);
      if (!now) return wait("the mint limiter's coin is being resolved", 30_000);
      const verdict = mintNext(L.instance, L.state, now.confirmations, sats);
      if (verdict.refused) {
        this.log(`${tag}: ${verdict.refused}`);
        if (verdict.never) {
          dep.status = "failed_manual";
          dep.error = verdict.refused;
          this.state.save();
          return null;
        }
        const blockMs = this.cfg.seqBlockMs ?? 60_000;
        return wait(verdict.refused, Math.max(15_000, (verdict.waitBlocks ?? 1) * blockMs));
      }
      // A leaf deposit is minted straight into the leaf wallet.
      const mintTo = dep.leaf?.route === "leaf" ? await this.leaves.mintTo(dep) : null;
      dep.steps.pendingMint = true;
      this.state.save();
      let built;
      try {
        built = await this.limiter.buildMint(mapping, now.confirmations, sats, mintTo);
      } catch (e) {
        this.deferMint(dep, "pendingMint", e);
        return null;
      }
      // Everything needed to finish the step is recorded BEFORE the broadcast.
      dep.steps.mintCandidate = {
        txid: built.txid,
        sats: sats.toString(),
        mappingKey,
        limiter: {
          from: { ...L.coin },
          coin: { txid: built.txid, vout: 0 },
          hex: built.hex,
          state: { ...built.reply.next_state, minted: String(built.reply.next_state.minted) },
        },
      };
      this.state.save();
      try {
        await this.seq.node("sendrawtransaction", { hexstring: built.hex });
      } catch (e) {
        // Refused outright is not "unknown": confirmBroadcast below settles it.
        this.log(`${tag}: the limiter mint ${built.txid} was refused at broadcast: ${e.message}`);
      }
      const fate = await this.confirmBroadcast(built.txid);
      if (fate === "absent") {
        delete dep.steps.mintCandidate;
        this.deferMint(dep, "pendingMint", new Error("the limiter mint never reached the mempool"));
        return null;
      }
      if (fate === "unknown") {
        this.markUnresolved(dep, `could not establish whether limiter mint ${built.txid} was broadcast`);
        return null;
      }
      this.log(`${tag}: minted through the mint limiter, ${built.txid} (${built.vsize} vB); window state ${JSON.stringify(built.reply.next_state)}`);
      return this.finishReissue(dep);
    });
  }

  /** Move a mapping's reissuance token into a new mint limiter, from the
   *  wallet: every unit, in one transfer. Idempotent: a mapping whose token is
   *  already in a limiter is left alone. */
  async limiterHandover(mappingKey, allowance) {
    if (!this.limiter) throw new Error("no mintLimiter is configured");
    const mapping = this.state.data.mappings[mappingKey];
    if (!mapping) throw Object.assign(new Error("no such mapping"), { status: 404 });
    return this.limiter.exclusive(mappingKey, async () => {
      if (mapping.limiter?.coin) return mapping.limiter;
      const rec = await this.limiter.moveIn(mapping, mappingKey, allowance, (txid) => this.confirmBroadcast(txid));
      delete mapping.limiterHandoverError;
      mapping.limiter = rec;
      this.state.save();
      this.log(
        `asset ${mapping.assetId} (${mapping.symbol}): its reissuance token is in mint limiter ${rec.address}, ` +
          `allowance ${BigInt("0x" + rec.instance.params.ALLOWANCE)} atoms per ${parseInt(rec.instance.params.WINDOW, 16)} blocks`
      );
      return rec;
    });
  }

  /** The limiter's coin as the chain has it, following any spend this
   *  daemon did not make: the brake (minting stops until it is lifted), its
   *  release, a recovery by the cold key (minting stops for good), and a mint
   *  this daemon did not sign (the operator key is in other hands: minting
   *  halts). Returns { confirmations } of the unspent coin, or null while a
   *  spend is still being found. */
  async limiterReconcile(mappingKey, mapping) {
    const L = mapping.limiter;
    for (let step = 0; step < 16; step++) {
      const now = await this.limiter.coinNow(L.coin);
      if (!now.spent) return now;
      // Our own mint, in flight: its deposit's record moves the limiter on.
      const ours = [...Object.values(this.state.data.deposits), ...Object.values(this.state.data.solDeposits)].find(
        (d) => d.steps?.mintCandidate?.limiter?.from?.txid === L.coin.txid
      );
      if (ours) return null;
      const hex = await this.limiter.findSpender(L.coin);
      if (!hex) return null;
      const f = await this.limiter.follow(mapping, hex);
      this.log(`asset ${mapping.assetId}: its mint limiter's coin was spent by ${f.successor?.txid ?? f.txid}: ${f.path}`);
      if (f.path === "recover") {
        L.recovered = { txid: f.txid, at: new Date().toISOString(), tokenTo: f.token_to };
        delete L.coin;
        this.halt(mapping.assetId, "mint", "the cold key recovered the token from the mint limiter");
        this.state.save();
        return null;
      }
      if (f.path === "mint") {
        // An issuer-operated asset is also minted by its Arca operator's
        // rounds, through the same limiter: such a mint is expected once
        // the operator lists it and the node shows it minting what the list
        // says. Until it is listed (a round is listed once it is in a
        // block) the coin is not followed; past the grace, it halts.
        const verdict = await this.operatorRoundMint(mapping, f.successor.txid);
        if (verdict === "wait") return null;
        if (verdict !== "round") {
          // Its units are supply no deposit backs: counted from now on, so
          // the supply invariants see them too.
          const t = await nodeReader((method, params) => this.seq.node(method, params)).tx(f.successor.txid).catch(() => null);
          const minted = t ? issuedOf(t, mapping.assetId) : null;
          L.foreignMints ??= {};
          L.foreignMints[f.successor.txid] = minted === null ? null : minted.toString();
          this.halt(mapping.assetId, "mint", `a mint this daemon did not sign spent the mint limiter (${f.successor.txid})${verdict ? `: ${verdict}` : ""}`);
        } else {
          this.log(`asset ${mapping.assetId}: the limiter minted in the operator's round ${f.successor.txid}, which the operator lists and the node confirms`);
        }
      }
      L.coin = { txid: f.successor.txid, vout: 0 };
      L.coinHex = hex;
      L.state = { minted: String(f.next_state.minted), elapsed: f.next_state.elapsed, armed: f.next_state.armed };
      this.state.save();
    }
    return null;
  }

  /** Whether the limiter mint `txid` is a round of the asset's Arca
   *  operator: "round" when the operator lists it among its mints and the
   *  node shows it in a block minting exactly that; "wait" while it is not
   *  listed yet and the grace (`issuerMintGraceMs`, default 30 minutes from
   *  when this daemon first saw it) has not run out; otherwise why not, or
   *  null when the asset is not served issuer-operated. */
  async operatorRoundMint(mapping, txid) {
    if (!this.issuerOps.has(mapping.assetId)) return null;
    let bo;
    let transientErr = null;
    try {
      bo = await this.burnOnly(mapping.assetId, { fresh: true });
    } catch (e) {
      transientErr = e.message;
      bo = { mints: [], problems: [e.message], hasTransientError: true };
    }
    const normTxid = String(txid).toLowerCase();
    const listed = bo.mints.find((m) => String(m.txid).toLowerCase() === normTxid);
    if (listed?.ok) {
      if (mapping.limiter.roundWait?.txid === txid) delete mapping.limiter.roundWait;
      return "round";
    }
    if (listed?.rogue) return `the operator lists a rogue mint (${listed.why})`;
    if (listed && !listed.ok && !listed.transient) return `the operator lists it, and ${listed.why}`;
    const w = (mapping.limiter.roundWait = mapping.limiter.roundWait?.txid === txid ? mapping.limiter.roundWait : { txid, since: Date.now() });
    if (Date.now() - w.since < (this.cfg.issuerMintGraceMs ?? 30 * 60_000)) {
      this.state.save();
      return "wait";
    }
    if (listed?.transient || transientErr) {
      return `could not verify the operator's published round tree within the grace window: ${listed?.why ?? transientErr}`;
    }
    return "the asset's Arca operator does not list it among its rounds' mints";
  }

  /** One pass over the limiters: move new assets' tokens in, follow coins. */
  async limiterTick() {
    if (!this.limiter) return;
    for (const [key, m] of Object.entries(this.state.data.mappings)) {
      if (m.retired) continue;
      if (!m.limiter?.coin) {
        if (m.limiterAuto && !m.limiter?.recovered) {
          await this.limiterHandover(key).catch((e) => {
            m.limiterHandoverError = e.message;
            this.log(`asset ${m.assetId}: moving its token into the mint limiter failed: ${e.message}`);
          });
        }
        continue;
      }
      await this.limiter.exclusive(key, () => this.limiterReconcile(key, m)).catch((e) =>
        this.log(`asset ${m.assetId}: reading its mint limiter failed: ${e.message}`)
      );
    }
  }

  /** Apply a mapping's limiter brake with the cold key's arm signature: no
   *  mint is possible until the cold key lifts it. */
  async limiterArm(mappingKey, armSignature) {
    const mapping = this.state.data.mappings[mappingKey];
    if (!mapping?.limiter?.coin) throw Object.assign(new Error("no limiter coin for this mapping"), { status: 404 });
    return this.limiter.exclusive(mappingKey, async () => {
      const now = await this.limiterReconcile(mappingKey, mapping);
      if (!now) throw new Error("the limiter's coin is being resolved; try again");
      if (mapping.limiter.state.armed) return { already: true, state: mapping.limiter.state };
      const built = await this.limiter.buildArm(mapping, armSignature);
      await this.seq.node("sendrawtransaction", { hexstring: built.hex });
      const fate = await this.confirmBroadcast(built.txid);
      if (fate !== "visible") throw new Error(`the brake ${built.txid} is ${fate}`);
      mapping.limiter.coin = { txid: built.txid, vout: 0 };
      mapping.limiter.coinHex = built.hex;
      mapping.limiter.state = { ...built.reply.next_state, minted: String(built.reply.next_state.minted) };
      this.state.save();
      this.log(`asset ${mapping.assetId}: mint limiter BRAKE applied, ${built.txid}`);
      return { txid: built.txid, state: mapping.limiter.state };
    });
  }

  /** Park a deposit whose last chain write could not be confirmed either way.
   *  It is re-examined every tick (resolveUnresolved) and only becomes a
   *  manual case if the node cannot answer for `unresolvedHours`. */
  markUnresolved(dep, why) {
    dep.status = "unresolved";
    dep.error = why;
    dep.unresolvedSince ??= new Date().toISOString();
    this.state.save();
    this.log(`${dep.tag ?? `deposit #${dep.nonce}`}: ${why}; re-checking every tick`);
  }

  /** Settle a deposit left "unresolved": ask the node again about the one
   *  transaction in question, finish the step if it landed, retry cleanly if
   *  it provably did not, and keep waiting otherwise. Returns true when the
   *  deposit may continue its normal flow. */
  async resolveUnresolved(dep) {
    const st = dep.steps ?? {};
    const cand = st.issueCandidate ?? st.mintCandidate ?? st.sendCandidate;
    const tag = dep.tag ?? `deposit #${dep.nonce}`;
    if (!cand) {
      dep.status = "failed_manual";
      dep.error = "unresolved with no recorded transaction to examine";
      this.state.save();
      return false;
    }
    const fate = await this.resolveBroadcast(cand.txid);
    if (fate === "unknown") {
      const hours = (Date.now() - Date.parse(dep.unresolvedSince ?? dep.createdAt)) / 3_600_000;
      if (hours > (this.cfg.unresolvedHours ?? 24)) {
        dep.status = "failed_manual";
        dep.error = `transaction ${cand.txid} still unresolved after ${Math.floor(hours)} h`;
        this.state.save();
        this.log(`${tag}: ${dep.error}; parked for the operator`);
      }
      return false;
    }
    delete dep.unresolvedSince;
    if (st.issueCandidate) {
      if (fate === "visible") this.finishIssue(dep);
      else {
        delete st.issueCandidate;
        delete st.pendingIssue;
      }
    } else if (st.mintCandidate) {
      if (fate === "visible") this.finishReissue(dep);
      else {
        delete st.mintCandidate;
        delete st.pendingMint;
      }
    } else {
      if (fate === "visible") {
        this.finishSend(dep, cand.txid);
        return false; // delivered: nothing left to drive
      }
      delete st.sendCandidate;
      delete st.pendingSend;
    }
    this.log(`${tag}: transaction ${cand.txid} resolved as ${fate}`);
    dep.status = "mint_retry"; // re-enters the idempotent flow from the top
    delete dep.nextAttemptAt;
    this.state.save();
    return true;
  }

  // ---- Asset Registry integration --------------------------------------

  /** A compressed pubkey the bridge wallet controls, for the registry contract's
   *  issuer_pubkey field (cached; any valid non-zero pubkey the issuer holds). */
  async issuerPubkey() {
    if (this._issuerPubkey) return this._issuerPubkey;
    // A unified asset's issuer key is PINNED in config: it is committed into
    // the asset id and later authorizes the registry hand-off to the stablecoin
    // issuer, so it must survive restarts rather than being a fresh wallet key
    // each time the daemon boots.
    if (this.cfg.unifiedIssuerPubkey) {
      this._issuerPubkey = this.cfg.unifiedIssuerPubkey;
      return this._issuerPubkey;
    }
    const addr = await this.seq.call("getnewaddress", { label: "compages-issuer" });
    const info = await this.seq.call("getaddressinfo", { address: addr });
    if (!info.pubkey) throw new Error("wallet returned no pubkey for the issuer address");
    this._issuerPubkey = info.pubkey;
    return this._issuerPubkey;
  }

  /** The registry contract (metadata) for a bridged token. The name is the
   *  token's own name with a concise origin marker; the origin-suffixed ticker
   *  and the bridge's entity domain convey which chain it bridged from.
   *
   *  `override` supplies a unified asset's fixed identity instead, since that
   *  asset belongs to no single chain: its name and ticker are the ones the
   *  stablecoin issuer's standard prescribes, and its precision matches the
   *  token's own decimals rather than the 8 that ordinary bridged assets use.
   *  Everything here is hashed into the asset id, so it is permanent. */
  async buildAssetContract(meta, chainName = this.cfg.ethChainName, tickerSuffix = ".e", override = null) {
    return {
      name: (override?.name ?? `${meta.name} (${chainName})`).slice(0, 255),
      ticker: override?.ticker ?? bridgedTicker(meta.symbol, tickerSuffix),
      precision: override?.precision ?? 8,
      entity: { domain: this.cfg.assetDomain || "compages.invalid" },
      issuer_pubkey: await this.issuerPubkey(),
      version: 0,
    };
  }

  /** Register (or refresh) an asset's metadata in the Sequentia Asset Registry
   *  so every surface (wallet, explorer, DEX, node GUI) shows a ticker and name
   *  instead of a raw asset id. Uses the operator admin endpoint when a token is
   *  configured (the path the native assets use), else the public verify-on-chain
   *  endpoint. The asset was issued committed to contractHash(contract), so the
   *  binding is on-chain-verifiable regardless of which endpoint is used. */
  async registerAsset(mapping) {
    if (!this.cfg.registryUrl || !mapping.contract) return;
    const base = this.cfg.registryUrl.replace(/\/$/, "");
    const admin = !!this.cfg.registryAdminToken;
    const res = await fetch(admin ? `${base}/admin/seed` : `${base}/`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(admin ? { authorization: `Bearer ${this.cfg.registryAdminToken}` } : {}),
      },
      body: JSON.stringify({ asset_id: mapping.assetId, contract: mapping.contract }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`registry ${res.status}: ${text.slice(0, 200)}`);
    mapping.registered = true;
    this.state.save();
    this.log(`asset ${mapping.assetId}: registered in the asset registry as ${mapping.contract.ticker}`);
  }

  /** Retry registry registration for any bridged asset the registry does not
   *  actually have. The local `registered` flag alone is NOT proof: the
   *  registry can be redeployed or purged out from under us (it has been,
   *  which silently stripped the Ethereum-leg assets of their labels), so
   *  each pass consults the registry's own index and re-registers whatever is
   *  missing. Assets issued before registry integration have no stored
   *  contract; build one from their recorded metadata so they get a label too
   *  (operator-asserted admin entries, consistent with the admin path). */
  async registerPendingAssets() {
    if (!this.cfg.registryUrl) return;
    let index = null;
    try {
      const res = await fetch(`${this.cfg.registryUrl.replace(/\/$/, "")}/index.minimal.json`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) index = await res.json();
    } catch {
      // Registry unreachable: unregistered mappings still retry below, and
      // registered ones are left alone rather than spammed blindly.
    }
    for (const m of Object.values(this.state.data.mappings)) {
      if (m.registered && (!index || index[m.assetId])) continue;
      try {
        if (!m.contract) {
          const isSol = m.chainId === (this.cfg.solChainLabel ?? "solana-devnet");
          m.contract = await this.buildAssetContract(
            { symbol: m.symbol, name: m.name, decimals: m.decimals },
            isSol ? this.cfg.solChainName ?? "Solana devnet" : this.cfg.ethChainName,
            isSol ? ".s" : ".e"
          );
          m.contractHash = contractHash(m.contract);
          this.state.save();
        }
        await this.registerAsset(m);
      } catch (e) {
        this.log(`asset ${m.assetId}: registry retry failed: ${e.message}`);
      }
    }
  }

  /** A mint step failed before anything landed on chain: safe to retry. */
  deferMint(dep, marker, err) {
    delete dep.steps[marker];
    this.scheduleRetry(dep, "mint_retry", err);
  }

  /** Schedule a safe retry with exponential backoff (15 s doubling to one
   *  hour), and give up to the operator only after `retryHours` of trying.
   *  A short node restart or a fee-asset top-up is not a reason for a human
   *  to look at every deposit that happened to be in flight. */
  scheduleRetry(rec, status, err) {
    const now = Date.now();
    rec.attempts = (rec.attempts ?? 0) + 1;
    rec.firstFailureAt ??= new Date(now).toISOString();
    rec.error = err.message;
    const hours = (now - Date.parse(rec.firstFailureAt)) / 3_600_000;
    if (hours > (this.cfg.retryHours ?? 24)) {
      rec.status = "failed_manual";
      delete rec.nextAttemptAt;
    } else {
      rec.status = status;
      const delay = Math.min(15_000 * 2 ** Math.min(rec.attempts - 1, 8), 3_600_000);
      rec.nextAttemptAt = new Date(now + delay).toISOString();
    }
    this.state.save();
    this.log(
      `${rec.tag ?? `deposit #${rec.nonce}`}: ${rec.status === "failed_manual" ? "gave up" : "deferred"} ` +
        `(attempt ${rec.attempts}): ${err.message}`
    );
  }

  /** Whether a record parked for retry is due for another attempt. */
  retryDue(rec) {
    return !rec.nextAttemptAt || Date.parse(rec.nextAttemptAt) <= Date.now();
  }

  /** Is a wallet transaction in the mempool or in a block right now? Throws
   *  when the node cannot answer: "I could not ask" is not "no". */
  async txVisible(txid) {
    try {
      await this.seq.node("getmempoolentry", { txid });
      return true;
    } catch (e) {
      if (e.code !== -5) throw e; // -5: not in the mempool; anything else is an outage
    }
    const gt = await this.seq.call("gettransaction", { txid });
    return gt.confirmations > 0;
  }

  /** The fate of a transaction the wallet just built and broadcast:
   *
   *    "visible"  in the mempool or a block
   *    "absent"   provably neither, and now abandoned, so it can never land
   *    "unknown"  could not be established either way
   *
   *  The wallet can hand back a txid for a transaction the mempool rejected,
   *  so a returned txid is never proof of broadcast. Nor is failing to see it
   *  proof of absence: fifteen seconds of node trouble looks exactly like a
   *  missing transaction. The proof of absence used here is the wallet
   *  ACCEPTING abandontransaction, which it refuses for anything in the
   *  mempool or in a block. Only "absent" makes a retry safe; a retry on
   *  "unknown" is how a mint, a delivery or a burn happens twice. */
  async confirmBroadcast(txid, timeoutMs = this.cfg.broadcastWaitMs ?? 15_000) {
    const t0 = Date.now();
    for (;;) {
      try {
        if (await this.txVisible(txid)) return "visible";
      } catch {
        // an outage; keep asking until the deadline
      }
      if (Date.now() - t0 > timeoutMs) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    try {
      await this.seq.call("abandontransaction", { txid });
      return "absent";
    } catch {
      try {
        if (await this.txVisible(txid)) return "visible";
      } catch {}
      return "unknown";
    }
  }

  /** Re-examine a transaction whose broadcast was left "unknown": the same
   *  three answers as confirmBroadcast, without waiting. */
  async resolveBroadcast(txid) {
    return this.confirmBroadcast(txid, 0);
  }

  /** Build and sign (but do not broadcast) a burn of `sats` of `assetId`.
   *  When a fee asset is configured the burn pays its fee in that asset, so
   *  the bridge never needs the policy asset. Returns { txid, hex }. */
  async buildBurn(assetId, sats) {
    const amount = satsToAmount(sats);
    // No preset inputs: the any-asset-fee coin selector rejects them, so let
    // the node choose the asset inputs to burn and the fee-asset inputs.
    const base = await this.seq.call("createrawtransaction", {
      inputs: [],
      outputs: [{ burn: amount, asset: assetId }],
    });
    const funded = await this.seq.call("fundrawtransaction", {
      hexstring: base,
      options: this.cfg.seqFeeAsset ? { fee_asset: this.cfg.seqFeeAsset } : {},
    });
    // The wallet gives its change outputs blinding nonces even when receive
    // addresses are transparent, so blind before signing or the node rejects
    // the tx ("output has nonce, but is not blinded").
    const blinded = await this.seq.call("blindrawtransaction", {
      hexstring: funded.hex,
      ignoreblindfail: true,
    });
    const signed = await this.seq.call("signrawtransactionwithwallet", { hexstring: blinded });
    if (!signed.complete) throw new Error("burn transaction signing incomplete");
    const decoded = await this.seq.call("decoderawtransaction", { hexstring: signed.hex });
    return { txid: decoded.txid, hex: signed.hex };
  }

  /** Step 4: send the minted amount to the depositor's Sequentia address. */
  async sendMinted(dep, mapping) {
    const tag = dep.tag ?? `deposit #${dep.nonce}`;
    if (dep.steps.sendTxid) {
      // Delivered already (a re-drive after a crash or a resolved check).
      if (dep.status !== "minted") this.finishSend(dep, dep.steps.sendTxid);
      return;
    }
    if (dep.steps.pendingSend) {
      // A previous send was started and never settled. Sending again without
      // knowing its fate is how a user gets paid twice.
      if (dep.steps.sendCandidate) this.markUnresolved(dep, "an earlier delivery is still unresolved");
      else {
        dep.status = "failed_manual";
        dep.error = "an earlier delivery was interrupted before its txid was recorded";
        this.state.save();
        this.log(`${tag}: ${dep.error}; parked for the operator`);
      }
      return;
    }
    // Consensus never lets a supervised asset sit in a blinded output
    // (bad-txns-supervised-blinded), so a confidential destination for one
    // is delivered to the same script without its blinding key. Sending to
    // the confidential form would be refused on every attempt.
    const deliverTo = await this.deliveryAddress(dep.seqAddress, mapping);
    if (deliverTo !== dep.seqAddress && dep.deliveredTo !== deliverTo) {
      dep.deliveredTo = deliverTo;
      this.log(`${tag}: ${mapping.symbol} is supervised and never blinded; delivering to ${deliverTo}`);
    }
    dep.steps.pendingSend = true;
    this.state.save();
    let sendTxid;
    try {
      // With Sequentia's any-asset fees the wallet defaults the fee to the
      // asset being sent (a bridged asset the node has no exchange rate for),
      // so pin the fee to the asset the operator wallet holds for fees.
      sendTxid = await this.seq.call("sendtoaddress", {
        address: deliverTo,
        amount: satsToAmount(dep.sats),
        assetlabel: mapping.assetId,
        ...(this.cfg.seqFeeAsset ? { fee_asset_label: this.cfg.seqFeeAsset } : {}),
      });
    } catch (e) {
      if (typeof e.code === "number") {
        // A JSON-RPC error means the node rejected the send outright, so
        // nothing went out: safe to retry (e.g. the mint output is not yet
        // spendable, or the fee asset needs a top-up). Ambiguous failures
        // (network errors) keep the marker and halt for the operator instead.
        delete dep.steps.pendingSend;
        this.scheduleRetry(dep, "send_retry", e);
        return;
      }
      throw e;
    }
    dep.steps.sendCandidate = { txid: sendTxid };
    this.state.save();
    // Never mark a deposit delivered until the send is actually relayed: the
    // wallet can return a txid for a transaction the mempool rejected.
    const fate = await this.confirmBroadcast(sendTxid);
    if (fate === "absent") {
      delete dep.steps.pendingSend;
      delete dep.steps.sendCandidate;
      this.scheduleRetry(dep, "send_retry", new Error("send transaction never reached the mempool"));
      return;
    }
    if (fate === "unknown") {
      this.markUnresolved(dep, `could not establish whether delivery ${sendTxid} was broadcast`);
      return;
    }
    this.finishSend(dep, sendTxid);
    this.log(`${tag}: sent ${formatAssetAmount(dep.sats, mapping.precision)} ${mapping.symbol} in ${sendTxid}`);
  }

  /** Record a confirmed delivery. */
  finishSend(dep, txid) {
    delete dep.steps.pendingSend;
    delete dep.steps.sendCandidate;
    dep.steps.sendTxid = txid;
    dep.status = "minted";
    dep.deliveredAt = new Date().toISOString();
    delete dep.error;
    delete dep.nextAttemptAt;
    delete dep.unresolvedSince;
    this.state.save();
  }

  /** Retry deposits that failed at a safely retryable point, and settle
   *  those whose last chain write is unresolved. */
  async retryDeposits() {
    for (const dep of Object.values(this.state.data.deposits)) {
      await this.redriveDeposit(dep, (d) => this.mintDeposit(d), (d, e) => this.mintFailed(d, e));
    }
  }

  /** Shared by both deposit legs: `mint` runs the leg's idempotent mint flow,
   *  `onError` applies its failure split. */
  async redriveDeposit(dep, mint, onError) {
    const tag = dep.tag ?? `deposit #${dep.nonce}`;
    try {
      if (dep.status === "unresolved") {
        if (!(await this.resolveUnresolved(dep))) return;
      }
      if (dep.status === "send_retry") {
        if (!this.retryDue(dep)) return;
        // Minting already happened; only the send to the user is outstanding.
        const mapping = Object.values(this.state.data.mappings).find((m) => m.assetId === dep.assetId);
        if (!mapping) throw new Error(`no mapping for ${dep.assetId}`);
        await this.sendMinted(dep, mapping);
        return;
      }
      if (dep.status !== "mint_retry" || !this.retryDue(dep)) return;
      dep.status = "minting";
      this.state.save();
      await mint(dep);
    } catch (e) {
      if (dep.status === "minting") onError(dep, e);
      else this.log(`${tag}: retry failed: ${e.message}`);
    }
  }

  /** The Ethereum leg's failure split: nothing irreversible in flight means a
   *  safe retry; a dangling marker with no recorded txid means the operator. */
  mintFailed(dep, e) {
    this.log(`${dep.tag ?? `deposit #${dep.nonce}`}: mint failed: ${e.message}`);
    const st = dep.steps ?? {};
    if (st.pendingIssue || st.pendingMint || st.pendingSend) {
      if (st.issueCandidate || st.mintCandidate || st.sendCandidate) this.markUnresolved(dep, e.message);
      else {
        dep.status = "failed_manual";
        dep.error = e.message;
        this.state.save();
      }
      return;
    }
    this.scheduleRetry(dep, "mint_retry", e);
  }

  /** Pay back deposits whose Sequentia leg cannot happen. Idempotent via the
   *  vault's processedRedemptions guard keyed by a deterministic refund id. */
  async processRefunds() {
    for (const dep of Object.values(this.state.data.deposits)) {
      if (!["refund_pending", "refunding", "refund_queued", "refund_cancelled"].includes(dep.status)) continue;
      // Never vault.refund an OFT deposit. The recipient would be the
      // receiver contract, the refund id would be consumed, and the source
      // sender would be left with no record to return the tokens by.
      if (this.isOftDeposit(dep)) {
        this.parkOftManualRefund(dep);
        continue;
      }
      const id = dep.refundIdHex ?? refundId(this.cfg.ethChainId, dep.nonce, dep.key === dep.nonce ? null : dep.vault);
      // Refund out of the vault that took the deposit: no other vault holds
      // escrow for it.
      const vault = this.eth.vaultFor(dep.vault);
      const tag = `deposit #${dep.nonce}`;
      try {
        if (dep.status === "refund_cancelled") {
          await this.reconcileCancelled(dep, vault, id, "refund", tag);
          continue;
        }
        if (dep.status === "refund_queued") {
          await this.driveQueued(dep, vault, id, "refund", tag);
          continue;
        }
        if (await vault.processedRedemptions(id)) {
          const o = await this.settledOutcome(vault, id, dep.refundFromBlock);
          this.applyRefundOutcome(dep, o, tag);
          continue;
        }
        if (dep.status === "refunding") {
          if ((await this.settleSentTx(dep, tag)) === "wait") continue;
        }
        const tokenAddr = dep.token === "eth" ? ethers.ZeroAddress : dep.token;
        dep.status = "refunding";
        dep.refundFromBlock ??= await this.eth.provider.getBlockNumber();
        this.state.save();
        // A CCTP deposit goes back to the chain and address it came from.
        const r = dep.cctp
          ? await this.payOut(
              dep,
              vault,
              [dep.amountUnits, dep.cctp.sourceDomain, this.cctp.refundRecipient(dep.cctp.sourceDomain, dep.cctp.sender), id, this.cctpMaxFee(dep.amountUnits)],
              "refundCctp"
            )
          : await this.payOut(dep, vault, [tokenAddr, dep.from, dep.amountUnits, id], "refund");
        if (r.halted) {
          dep.status = "refund_pending";
          this.state.save();
        } else if (r.revert) await this.parkRevert(dep, r.revert, vault, tokenAddr, dep.amountUnits, "refund", tag);
        else if (r.paid || r.queued) this.applyRefundOutcome(dep, r, tag);
      } catch (e) {
        this.log(`${tag}: refund attempt failed: ${e.message}`);
      }
    }
  }

  /** Record a redemption payout's outcome: paid (possibly owed to the
   *  recipient, who claims it), queued, or cancelled by the guardian. */
  applyReleaseOutcome(rec, o, tag, mapping = null) {
    mapping ??= Object.values(this.state.data.mappings).find((m) => m.assetId === rec.assetId);
    // Every outcome moves what the vault has set aside (queued, cancelled,
    // discarded, paid), and with it the liability the reserve is judged by:
    // a cached balance from before it must not be paired with it.
    this.escrowEpoch = (this.escrowEpoch ?? 0) + 1;
    delete rec.ethTx;
    delete rec.waiting;
    // Paid, owed, queued or cancelled on the vault: the backing has left the
    // vault's unreserved balance, whatever becomes of the burn that follows.
    // Discarded, it is back in that balance and was never paid: no longer
    // allowed for.
    if (o.discarded) delete rec.payoutConfirmedAt;
    else rec.payoutConfirmedAt ??= new Date().toISOString();
    if (o.queued) {
      rec.status = "queued";
      rec.executeAfter = new Date(o.queued * 1000).toISOString();
      if (o.block) rec.queuedBlock = o.block;
      this.log(`${tag}: over the vault's rate limit; queued until ${rec.executeAfter}`);
    } else if (o.discarded) {
      // Discarded by the vault's owner: never payable. Nothing is burned; a
      // person decides what happens to the returned amount.
      rec.status = "release_discarded";
      this.log(`${tag}: the queued release was discarded on the vault; an operator must decide`);
    } else if (o.cancelled) {
      rec.status = "release_cancelled";
      this.log(`${tag}: the queued release was cancelled on the vault; an operator must decide`);
    } else {
      rec.status = "released";
      rec.releaseTxHash ??= o.paid ?? null;
      if (o.deferred) rec.deferred = o.deferred;
      if (o.viaCctp) rec.viaCctp = true;
      // Burned here for minting on another chain: follow it until claimed.
      if (rec.viaCctp && rec.releaseTxHash && !rec.cctpOut) {
        rec.cctpOut = {
          domain: rec.destinationDomain ?? 5,
          burnTx: rec.releaseTxHash,
          ...(rec.solAddress ? { owner: rec.solAddress } : {}),
          ...(rec.solMint ? { mint: rec.solMint } : {}),
          stage: "attesting",
        };
      }
      if (mapping) this.debitEscrow(mapping, rec.tokenKey, rec.amountUnits, rec);
      this.log(
        `${tag}: released ${rec.amountUnits} units of ${rec.symbol ?? ""} to ${rec.ethAddress}` +
          (o.deferred ? " (the address refused it; it is owed on the vault and claimable)" : "")
      );
    }
    this.state.save();
  }

  applyRefundOutcome(dep, o, tag) {
    // Queued, cancelled, discarded or paid: what the vault sets aside for
    // refunds moves (see applyReleaseOutcome).
    this.escrowEpoch = (this.escrowEpoch ?? 0) + 1;
    delete dep.ethTx;
    delete dep.waiting;
    if (o.queued && o.block) dep.queuedBlock = o.block;
    if (o.discarded) {
      dep.status = "refund_discarded";
      this.log(`${tag}: the queued refund was discarded on the vault; an operator must decide`);
    } else if (o.queued) {
      dep.status = "refund_queued";
      dep.executeAfter = new Date(o.queued * 1000).toISOString();
      this.log(`${tag}: refund over the vault's rate limit; queued until ${dep.executeAfter}`);
    } else if (o.cancelled) {
      dep.status = "refund_cancelled";
      this.log(`${tag}: the queued refund was cancelled on the vault; an operator must decide`);
    } else {
      dep.status = "refunded";
      dep.refundTxHash ??= o.paid ?? null;
      if (dep.cctp && dep.refundTxHash && !dep.cctpOut) {
        const owner =
          dep.cctp.sourceDomain === 5 ? b58encode(Buffer.from(String(dep.cctp.sender).replace(/^0x/, ""), "hex")) : null;
        dep.cctpOut = { domain: dep.cctp.sourceDomain, burnTx: dep.refundTxHash, ...(owner ? { owner } : {}), stage: "attesting" };
      }
      if (o.deferred) dep.deferred = o.deferred;
      this.log(`${tag}: refunded (${dep.refundReason})${o.deferred ? "; the address refused it, so it is owed and claimable" : ""}`);
    }
    this.state.save();
  }

  /** Send one vault payout and report what happened:
   *    { paid: hash }                     the funds reached the recipient
   *    { paid: hash, deferred: {to,...} } the recipient refused them; they are
   *                                       owed on the vault and claimable
   *    { queued: executeAfter }           over the rate limit; in the queue
   *    { revert: name }                   the vault refused the call
   *    {}                                 sent, not mined yet (held as ethTx)
   *  `kind` "refund" uses refund() on a vault that has it. */
  async payOut(rec, vault, args, kind = "release") {
    // A halt stops every payout, wherever it is in its life: checked right
    // before sending, not only when the record was first handled.
    const halted = rec.assetId ? this.haltedReason(rec.assetId, "release") : null;
    if (halted) {
      rec.waiting = halted;
      this.state.save();
      return { halted };
    }
    const v3 = (await this.eth.vaultVersion(vault)) >= 3;
    const method =
      kind === "refundCctp" ? "refundViaCctp" : kind === "releaseCctp" ? "releaseViaCctp" : v3 && kind === "refund" ? "refund" : "release";
    try {
      const receipt = await this.eth.sendAndWait(vault, method, args, (sent) => {
        rec.ethTx = sent;
        rec.ethPayoutAttempted = true;
        this.state.save();
      });
      if (!receipt || receipt.status !== 1) return {}; // re-examined from the chain next tick
      const id = kind === "refundCctp" || kind === "releaseCctp" ? args[3] : args[3];
      return v3 ? this.readPayoutOutcome(vault, receipt, id) : { paid: receipt.hash };
    } catch (e) {
      if (e?.code === "CALL_EXCEPTION" && typeof e.data === "string" && e.data.length >= 10) {
        return { revert: this.eth.revertName(e.data) ?? e.data };
      }
      throw e;
    }
  }

  /** The outcome of payout `id` from the vault events in a receipt. */
  readPayoutOutcome(vault, receipt, id) {
    const ev = this.eth.payoutEvents(vault, receipt, id);
    if (ev.ReleaseQueued) return { queued: Number(ev.ReleaseQueued.executeAfter), block: receipt.blockNumber };
    if (ev.ReleaseDeferred) {
      return { paid: receipt.hash, deferred: { to: ev.ReleaseDeferred.to, amount: ev.ReleaseDeferred.amount.toString() } };
    }
    return { paid: receipt.hash };
  }

  /** Where payout `id` stands on a vault that has already marked it
   *  processed. On a version-3 vault "processed" also covers queued and
   *  cancelled payouts, so the queue decides; a payout that left the queue,
   *  or never entered it, was paid, possibly as an owed amount. */
  async settledOutcome(vault, id, fromBlock = null) {
    if ((await this.eth.vaultVersion(vault)) < 3) return { paid: null };
    const q = await vault.queuedRelease(id);
    const state = Number(q.state);
    if (state === 1) return { queued: Number(q.executeAfter) };
    if (state === 2) return { cancelled: true };
    if (state === 4) return { discarded: true };
    // Paid, possibly as an owed amount, possibly by a CCTP burn. The events
    // say which, and carry the transaction a cross-chain payout needs for its
    // attestation. An unreadable range is an outage, not "nothing found".
    const from = fromBlock ?? Math.max(0, (await this.eth.provider.getBlockNumber()) - (this.cfg.ethLookbackBlocks ?? 250_000));
    const deferred = await vault.queryFilter(vault.filters.ReleaseDeferred(id), from);
    if (deferred.length) {
      const a = deferred[0].args;
      return { paid: deferred[0].transactionHash, deferred: { to: a.to, amount: a.amount.toString() } };
    }
    for (const [filter, viaCctp] of [
      [vault.filters.ReleasedViaCctp(id), true],
      [vault.filters.RefundedViaCctp(id), true],
      [vault.filters.Released(id), false],
      [vault.filters.Refunded(null, null, id), false],
    ]) {
      const evs = await vault.queryFilter(filter, from);
      if (evs.length) return { paid: evs[0].transactionHash, viaCctp };
    }
    return { paid: null };
  }

  /** Move a queued payout along: execute it once its delay has passed
   *  (anyone may; the operator does), and notice if someone else executed
   *  it or the guardian cancelled it. */
  async driveQueued(rec, vault, id, kind, tag) {
    if (rec.ethTx) {
      const st = await this.eth.sentTxState(rec.ethTx);
      if (st === "pending") return;
      delete rec.ethTx;
    }
    const o = await this.settledOutcome(vault, id, rec.queuedBlock ?? null);
    const apply = (x) => (kind === "refund" ? this.applyRefundOutcome(rec, x, tag) : this.applyReleaseOutcome(rec, x, tag));
    if (!o.queued) return apply(o);
    rec.executeAfter = new Date(o.queued * 1000).toISOString();
    const halted = rec.assetId ? this.haltedReason(rec.assetId, "release") : null;
    if (halted) {
      rec.waiting = halted;
      this.state.save();
      return;
    }
    // The vault measures the delay in block time, so ask the chain.
    const now = (await this.eth.provider.getBlock("latest")).timestamp;
    if (now < o.queued) return;
    try {
      const receipt = await this.eth.sendAndWait(vault, "executeRelease", [id], (sent) => {
        rec.ethTx = sent;
        this.state.save();
      });
      if (receipt?.status === 1) return apply(this.readPayoutOutcome(vault, receipt, id));
    } catch (e) {
      if (e?.code !== "CALL_EXCEPTION" || typeof e.data !== "string") throw e;
      const name = this.eth.revertName(e.data) ?? e.data;
      rec.waiting =
        name === "ReleasesArePaused"
          ? "releases are paused on the vault"
          : name === "InsufficientVaultBalance"
            ? "the vault does not hold enough of this token right now"
            : `the vault refused to execute it (${name})`;
      this.state.save();
      this.log(`${tag}: queued payout not executed: ${rec.waiting}`);
    }
  }

  /** Follow a payout the vault's guardian cancelled until the vault settles
   *  it one way or the other. Only the owner can: reinstated, it is queued
   *  again (and then executed, or cancelled again); discarded, its
   *  reservation (cancelledTotal) is released into the vault's free balance
   *  and it can never be paid. Until then it stays cancelled and nothing
   *  changes. The record follows what the vault reports: a discarded release
   *  is no longer allowed for as paid, a discarded refund no longer counted
   *  as set aside, and the reserve's cached balances are dropped
   *  (applyReleaseOutcome, applyRefundOutcome). Returns whether it moved. */
  async reconcileCancelled(rec, vault, id, kind, tag) {
    const o = await this.settledOutcome(vault, id, rec.queuedBlock ?? (kind === "refund" ? rec.refundFromBlock : rec.releaseFromBlock) ?? null);
    if (o.cancelled) return false;
    this.log(`${tag}: the vault no longer holds it cancelled (${o.queued ? "reinstated" : o.discarded ? "discarded" : "executed"})`);
    if (kind === "refund") this.applyRefundOutcome(rec, o, tag);
    else this.applyReleaseOutcome(rec, o, tag);
    return true;
  }

  /** A payout that was sent and not yet seen to mine. Returns "wait" while it
   *  may still mine (replacing it at the same nonce once it has been stuck
   *  for `ethStuckMinutes`), or "resend" once it provably never will. The
   *  caller has already checked the on-chain replay guard, which is what
   *  makes a resend safe: the vault refuses to pay the same id twice. */
  async settleSentTx(rec, tag) {
    if (!rec.ethTx) return "resend";
    const st = await this.eth.sentTxState(rec.ethTx);
    if (st === "pending") {
      const minutes = (Date.now() - Date.parse(rec.ethTx.sentAt)) / 60_000;
      if (minutes >= (this.cfg.ethStuckMinutes ?? 10)) {
        rec.ethTx = await this.eth.replaceStuck(rec.ethTx);
        this.state.save();
        this.log(`${tag}: transaction stuck for ${Math.floor(minutes)} min; replaced at nonce ${rec.ethTx.nonce} (${rec.ethTx.hash})`);
      }
      return "wait";
    }
    // Mined-and-reverted, dropped, or displaced by another transaction of
    // ours: none of these paid (the guard said so), so send it again.
    this.log(`${tag}: earlier transaction ${rec.ethTx.hash} ${st}; sending again`);
    delete rec.ethTx;
    this.state.save();
    return "resend";
  }

  /** Decide what a vault refusal means instead of filing every revert as a
   *  manual case: a pause or a short vault is something to wait out, a
   *  payout already made is a success, and only a recipient that cannot take
   *  the funds needs a person. */
  async parkRevert(rec, name, vault, tokenAddr, amountUnits, kind, tag) {
    const isRefund = kind === "refund";
    delete rec.ethTx;
    const wait = (why, status) => {
      rec.status = status;
      rec.waiting = why;
      this.state.save();
      this.log(`${tag}: ${why}; waiting`);
    };
    if (name === "AlreadyReleased") {
      // On a version-3 vault the id may be queued or cancelled rather than
      // paid; the next pass reads which from the vault.
      rec.status = isRefund ? "refunding" : "releasing";
      this.state.save();
      return;
    }
    if (name === "InvalidRecipient") {
      rec.status = isRefund ? "refund_failed_manual" : "release_failed_manual";
      rec.error = "the vault refuses this recipient address";
      this.state.save();
      this.log(`${tag}: ${rec.error}; flagged for the operator`);
      return;
    }
    if (name === "ReleasesArePaused") {
      return wait("releases are paused on the vault", isRefund ? "refund_pending" : "release_paused");
    }
    let short = name === "InsufficientVaultBalance";
    if (!short && (name === "EtherTransferFailed" || name === "TokenTransferFailed")) {
      // An older vault reports a short balance and a refusing recipient the
      // same way; the balance tells them apart.
      const held = await this.eth.vaultHolding(vault, tokenAddr);
      short = held < BigInt(amountUnits);
    }
    if (short) {
      return wait("the vault does not hold enough of this token right now", isRefund ? "refund_pending" : "awaiting_liquidity");
    }
    rec.status = isRefund ? "refund_failed_manual" : "release_failed_manual";
    rec.error =
      name === "EtherTransferFailed" || name === "TokenTransferFailed"
        ? "the recipient address does not accept this payout"
        : `the vault refused the payout (${name})`;
    this.state.save();
    this.log(`${tag}: ${rec.error}; flagged for the operator`);
  }

  // ================= Sequentia -> Ethereum =================

  /** Create a redemption intent: a fresh Sequentia address bound to an
   *  Ethereum destination. Anything bridged that arrives there is redeemed. */
  async createRedeemIntent(ethAddress, destinationDomain = 0) {
    const checksummed = ethers.getAddress(ethAddress); // throws on invalid
    let domain = 0;
    if (destinationDomain !== undefined && destinationDomain !== null) {
      if (
        typeof destinationDomain === "boolean" ||
        (typeof destinationDomain !== "number" && typeof destinationDomain !== "string") ||
        String(destinationDomain).trim() === ""
      ) {
        throw Object.assign(new Error("invalid destinationDomain"), { badRequest: true });
      }
      domain = Number(destinationDomain);
      if (!Number.isSafeInteger(domain) || domain < 0) {
        throw Object.assign(new Error("invalid destinationDomain"), { badRequest: true });
      }
    }
    // Another CCTP chain as destination: USDC is paid out there instead of
    // on Ethereum. Only EVM chains take an 0x address.
    if (domain !== 0 && !(this.cctp?.c.enabled && this.cctp.evmChain(domain))) {
      throw Object.assign(new Error("the bridge does not pay out to an Ethereum address on that chain"), {
        badRequest: true,
      });
    }
    // One redemption address per destination: asking again returns the same
    // one, so a user who comes back finds their redemption instead of a
    // fresh, empty address.
    for (const [addr, it] of Object.entries(this.state.data.redeemIntents)) {
      if (it.ethAddress === checksummed && Number(it.destinationDomain ?? 0) === domain) return addr;
    }
    const seqAddress = await this.seq.call("getnewaddress", { label: "compages-redeem" });
    this.state.data.redeemIntents[seqAddress] = {
      ethAddress: checksummed,
      ...(domain ? { destinationDomain: domain } : {}),
      createdAt: new Date().toISOString(),
    };
    this.state.save();
    this.log(`redeem intent: ${seqAddress} -> ${checksummed}`);
    return seqAddress;
  }

  async processRedemptions() {
    const s = this.state.data;
    let res;
    try {
      res = await this.seq.call("listsinceblock", {
        blockhash: s.seqLastBlockHash ?? undefined,
        target_confirmations: this.cfg.seqConfirmations,
        include_watchonly: true,
      });
    } catch (e) {
      if (e.code !== -5) throw e;
      // The cursor block fell out of the node's main index (deep
      // Bitcoin-anchor reorgs do this on testnet4). Rescan the whole wallet
      // once: redemption records are keyed by txid:vout, so nothing is
      // double-processed, and the cursor is re-seeded from this response.
      this.log(`redemption scan cursor ${s.seqLastBlockHash} is gone (reorged); rescanning from the start`);
      res = await this.seq.call("listsinceblock", {
        target_confirmations: this.cfg.seqConfirmations,
        include_watchonly: true,
      });
    }

    for (const tx of res.transactions) {
      if (tx.category !== "receive") continue;
      const intent = s.redeemIntents[tx.address];
      const solIntent = s.solRedeemIntents?.[tx.address];
      if (!intent && !solIntent) continue;
      if (tx.confirmations < 1) continue; // needs a block before we can read its anchor
      const key = `${tx.txid}:${tx.vout}`;

      if (intent) {
        if (s.redemptions[key]) continue;
        const rec = {
          key,
          txid: tx.txid,
          vout: tx.vout,
          seqAddress: tx.address,
          ethAddress: intent.ethAddress,
          ...(intent.destinationDomain ? { destinationDomain: intent.destinationDomain } : {}),
          assetId: tx.asset,
          sats: amountToSats(tx.amount).toString(),
          status: "awaiting_finality",
          createdAt: new Date().toISOString(),
        };
        s.redemptions[key] = rec;
        this.state.save();
        await this.handleRedemption(rec);
      } else {
        if (s.solRedemptions[key]) continue;
        const rec = {
          key,
          txid: tx.txid,
          vout: tx.vout,
          seqAddress: tx.address,
          solAddress: solIntent.solAddress,
          assetId: tx.asset,
          sats: amountToSats(tx.amount).toString(),
          status: "awaiting_finality",
          createdAt: new Date().toISOString(),
        };
        s.solRedemptions[key] = rec;
        this.state.save();
        // Errors park the record in awaiting_finality; advanceSolRedemptions
        // re-drives it every tick, so nothing is lost by continuing the scan.
        await this.handleSolRedemption(rec).catch((e) =>
          this.log(`sol redemption ${key}: ${e.message}`)
        );
      }
    }

    // res.lastblock is the hash at target_confirmations depth: anything after
    // it reappears on the next call, so shallower entries are never lost.
    s.seqLastBlockHash = res.lastblock;
    this.state.save();
  }

  /** Re-evaluate redemptions parked before release, so one gets sent the tick
   *  after its blocker clears without waiting for a new redemption to arrive:
   *  a burn that has since accrued enough Bitcoin-anchor depth
   *  (awaiting_finality), or a short chain whose escrow a later deposit has
   *  since refilled (awaiting_liquidity). handleRedemption re-checks both gates
   *  and is idempotent, so re-driving a still-blocked record just re-parks it. */
  async advanceRedemptions() {
    for (const rec of Object.values(this.state.data.redemptions)) {
      if (!["awaiting_finality", "awaiting_liquidity", "halted"].includes(rec.status)) continue;
      try {
        await this.handleRedemption(rec);
      } catch (e) {
        this.log(`redemption ${rec.key}: advance failed: ${e.message}`);
      }
    }
  }

  /** Finality of a burn for the purpose of an IRREVERSIBLE Ethereum release.
   *
   *  Bitcoin anchoring is supreme on Sequentia: a block whose Bitcoin anchor is
   *  reorged is discarded in real time, regardless of how many Sequentia blocks
   *  sit on top. So the burn is only final once its Bitcoin anchor is buried
   *  deep enough that a Bitcoin reorg cannot orphan it — a Sequentia block count
   *  is NOT a sufficient measure. Depth = (node's current anchor height) minus
   *  (the burn block's anchor height); it advances only as Bitcoin advances,
   *  which is exactly the finality we want. Also requires the node's anchor
   *  status to be "ok" and, when the node reports it, the block to be
   *  final under the rule reported for its height.
   *
   *  An explicitly configured unanchored test chain can fall back to a
   *  Sequentia-confirmation count for legacy headers. */
  async burnFinality(txid, blockhash) {
    const gt = await this.seq.call("gettransaction", { txid });
    // A reorged/conflicted burn shows <1 (often negative) confirmations: never
    // final, so a reverted burn can never trigger a release.
    if (!gt.blockhash || gt.confirmations < 1) {
      return { final: false, reason: `burn not confirmed (${gt.confirmations} conf)`, depth: 0, need: null, kind: null };
    }

    // An error reading the anchor is an answer of "not final yet", never "this
    // chain has no anchoring": treating a busy node as an unanchored chain
    // would drop the gate from Bitcoin-anchor depth to a few Sequentia blocks
    // exactly when the node is under stress.
    let anchor;
    try {
      anchor = await this.seq.node("getanchorstatus");
    } catch (e) {
      // A chain configured as unanchored (a local test chain) answers this
      // call with an error; anywhere else an error is only "not final yet".
      if (!this.cfg.allowUnanchoredFinality) {
        return { final: false, reason: `could not read the node's anchor status: ${e.message}`, depth: null, need: null, kind: "bitcoin" };
      }
      anchor = null;
    }
    // A node that does not validate Bitcoin anchors cannot say how final
    // anything is. Only a chain configured as unanchored (a local test chain)
    // can fall back to Sequentia confirmations.
    const anchored = anchor && anchor.validateanchor !== false;
    if (!anchored && !this.cfg.allowUnanchoredFinality) {
      return { final: false, reason: "the node does not validate Bitcoin anchors", depth: null, need: null, kind: "bitcoin" };
    }
    if (anchored && anchor.anchorstatus !== "ok") {
      return { final: false, reason: `node anchor status is ${anchor.anchorstatus}`, depth: null, need: null, kind: "bitcoin" };
    }

    const hdr = await this.seq.call("getblockheader", {
      blockhash: gt.blockhash,
      verbose: true,
    });
    const need = this.cfg.btcAnchorConfirmations ?? 3;
    if (hdr.posfinal != null) {
      if (hdr.posfinal !== true || hdr.anchorstatus !== "standing" ||
          hdr.unresolvedconflict !== false || hdr.chain_operational !== true ||
          !Number.isSafeInteger(hdr.anchordepth) || hdr.anchordepth < 1) {
        return { final: false, reason: "burn block lacks operational, conflict-free finality with positive anchor depth", depth: 0, need, kind: "bitcoin" };
      }
      if (!anchored) {
        return { final: false, reason: "the node does not validate Bitcoin anchors", depth: null, need, kind: "bitcoin" };
      }
    }
    if (!anchored) {
      const need = this.cfg.seqConfirmations ?? 6;
      return {
        final: gt.confirmations >= need,
        reason: `no Bitcoin anchoring; ${gt.confirmations}/${need} Sequentia confirmations`,
        depth: gt.confirmations,
        need,
        kind: "sequentia",
      };
    }
    // poscertified is feature-detected for legacy headers (null on chains
    // that predate committee certification).
    if (hdr.posfinal == null && hdr.poscertified === false) {
      return { final: false, reason: "burn block not yet committee-certified", depth: 0, need, kind: "bitcoin" };
    }
    const heightDepth = Number(anchor.anchorheight) - Number(hdr.anchorheight);
    const depth = hdr.anchordepth == null ? heightDepth
      : Number.isSafeInteger(hdr.anchordepth) ? Math.min(heightDepth, hdr.anchordepth) : -1;
    return {
      final: depth >= need,
      reason: `${depth}/${need} Bitcoin-anchor confirmations`,
      depth: Math.max(0, depth),
      need,
      kind: "bitcoin",
    };
  }

  async handleRedemption(rec) {
    const s = this.state.data;
    const mapping = Object.values(s.mappings).find((m) => m.assetId === rec.assetId);
    if (!mapping) {
      rec.status = "ignored_unknown_asset";
      this.state.save();
      this.log(`redemption ${rec.key}: asset ${rec.assetId} is not a bridged asset, ignoring`);
      return;
    }
    // Release only on a chain this asset is actually backed on. For an
    // ordinary asset that is its single origin chain, exactly as before; a
    // unified asset is backed on several, and answers for each of them.
    const src = sourceForChain(mapping, this.cfg.ethChainId);
    if (!src) {
      // Bridged from another chain (e.g. SOL.s sent to an Ethereum redemption
      // address): the vault holds nothing to release for it. Park it for the
      // operator; it must never reach the Ethereum release path.
      rec.status = "ignored_wrong_network";
      this.state.save();
      this.log(`redemption ${rec.key}: asset ${rec.assetId} is not Ethereum-bridged, parked for the operator`);
      return;
    }
    rec.tokenKey = src.tokenKey;
    if (this.haltedReason(mapping.assetId, "release")) {
      rec.status = "halted";
      rec.waiting = this.haltedReason(mapping.assetId, "release");
      this.state.save();
      return;
    }
    // The vault this source's escrow is expected in. A source configured with
    // its own vault is pinned to it; otherwise the vault is chosen again by
    // liquidity right before the release (releaseVaultFor).
    rec.vault ??= src.vault ?? mapping.vault ?? this.cfg.vaultAddress ?? null;
    rec.symbol = mapping.symbol;

    const units = atomsToUnits(rec.sats, src.decimals, mapping.precision);
    if (units === 0n) {
      rec.status = "dust_ignored";
      this.state.save();
      this.log(`redemption ${rec.key}: amount too small to represent on Ethereum, needs manual handling`);
      return;
    }
    rec.amountUnits = units.toString();

    // Per-escrow solvency: global backing can be sound while THIS chain's
    // escrow is short, because a unified asset lets users deposit on one chain
    // and redeem on another. Wait for the operator to rebalance rather than
    // sending a release that would revert. Only sources that actually keep an
    // escrow ledger are gated; an ordinary bridged asset never had one, and
    // its release is checked against the vault balance as before.
    const escrowed = src.escrowedUnits === undefined ? null : BigInt(src.escrowedUnits);
    if (escrowed !== null && escrowed < units) {
      rec.status = "awaiting_liquidity";
      this.state.save();
      this.log(
        `redemption ${rec.key}: ${src.tokenKey} escrow holds ${escrowed}, needs ${units}; awaiting rebalance`
      );
      return;
    }

    // Gate the irreversible release on the burn's Bitcoin-anchor finality, not
    // a Sequentia block count (anchoring is supreme; see burnFinality).
    const fin = await this.burnFinality(rec.txid);
    rec.finality = fin.reason;
    rec.finalityProgress = { depth: fin.depth, need: fin.need, kind: fin.kind };
    if (!fin.final) {
      rec.status = "awaiting_finality";
      this.state.save();
      this.log(`redemption ${rec.key}: awaiting finality — ${fin.reason}`);
      return;
    }

    // Pay from a vault that can cover it. Chosen here, right before the
    // release, and recorded on the record, which is from then on the vault
    // every later pass pays from and asks about this redemption.
    const vault = await this.releaseVaultFor(rec, mapping, src, units);
    if (vault === null) {
      rec.status = "awaiting_liquidity";
      rec.waiting = `no watched vault holds ${units} unreserved units of ${src.tokenKey}`;
      this.state.save();
      this.log(`redemption ${rec.key}: ${rec.waiting}; awaiting rebalance`);
      return;
    }
    rec.vault = vault;
    delete rec.waiting;

    rec.status = "new";
    this.state.save();
    await this.releaseRedemption(rec, mapping);
  }

  /** The vault a redemption of `units` of source `src` is paid from.
   *
   *  A source configured with a vault of its own is always paid from it: that
   *  vault is where its escrow is meant to be (a stablecoin destined for a
   *  hand-off, say). Otherwise any watched vault may hold the token: a
   *  deposit lands in whichever vault the page named at the time, so pinning
   *  every redemption to the vault of an asset's very first deposit strands
   *  the rest. The asset's own vault is preferred, then the deposit vault,
   *  then the primary vault, then the others; the first whose unreserved
   *  balance, less releases from it still in flight, covers `units` is
   *  chosen. Null when none does. When no balance could be read the preferred
   *  vault is used, as before, and a short vault parks the release on its
   *  revert.
   *
   *  A redemption a vault has already taken on (paid, queued, owed or
   *  cancelled) stays with that vault: its replay guard is per vault, and
   *  asking another one would read "not paid" and pay twice. */
  async releaseVaultFor(rec, mapping, src, units) {
    if (rec.vault && rec.ethPayoutAttempted) {
      const id = redemptionIdOf(this.cfg.seqChainLabel, rec.txid, rec.vout);
      if (await this.eth.vaultFor(rec.vault).processedRedemptions(id)) return rec.vault;
    }
    if (mapping.sources && src.vault) return src.vault;
    const lower = (a) => String(a).toLowerCase();
    const watched = new Set((this.eth.vaultAddresses ?? []).map(lower));
    const candidates = [
      ...new Set([mapping.vault, this.cfg.depositVault, this.cfg.vaultAddress, ...watched].filter(Boolean).map(lower)),
    ].filter((a) => watched.has(a));
    const fallback = rec.vault ?? mapping.vault ?? this.cfg.vaultAddress ?? null;
    if (candidates.length <= 1) return candidates[0] ?? fallback;
    const tokenAddr = rec.tokenKey?.endsWith(":eth") || src.token === "eth" ? ethers.ZeroAddress : src.token ?? mapping.token;
    let readAny = false;
    for (const address of candidates) {
      let free;
      try {
        free = (await this.eth.vaultBacking(this.eth.vaultFor(address), tokenAddr)).unreserved;
      } catch (e) {
        this.log(`redemption ${rec.key}: could not read vault ${address}: ${e.message}`);
        continue;
      }
      readAny = true;
      free -= this.vaultCommitments(address, rec.tokenKey, rec);
      if (free >= units) return address;
    }
    return readAny ? null : fallback;
  }

  /** Units of `tokenKey` that payouts already sent (or about to be) will
   *  take out of vault `address` and that its balance does not show yet:
   *  Ethereum redemptions paid from it, and Solana redemptions paid from it
   *  through CCTP because the Solana float was short (recorded by their
   *  `payVault` and `payTokenKey`; a record that names no vault is paid from
   *  the primary one). `except` is the redemption being routed. */
  vaultCommitments(address, tokenKey, except = null) {
    const lower = (a) => String(a ?? "").toLowerCase();
    const primary = lower(this.cfg.vaultAddress ?? this.eth.vaultAddresses?.[0]);
    const s = this.state.data;
    let committed = 0n;
    const take = (r, vault, key) => {
      if (r === except || !RELEASE_IN_FLIGHT.has(r.status) || key !== tokenKey) return;
      if ((lower(vault) || primary) === lower(address)) committed += BigInt(r.amountUnits ?? "0");
    };
    for (const r of Object.values(s.redemptions ?? {})) take(r, r.vault, r.tokenKey);
    for (const r of Object.values(s.solRedemptions ?? {})) {
      if (r.viaCctp && r.payTokenKey) take(r, r.payVault, r.payTokenKey);
    }
    return committed;
  }

  async releaseRedemption(rec, mapping) {
    const id = redemptionIdOf(this.cfg.seqChainLabel, rec.txid, rec.vout);
    rec.redemptionId = id;
    // Pay out of the vault holding THIS asset's escrow on this chain.
    const vault = this.eth.vaultFor(rec.vault ?? sourcesOf(mapping)[rec.tokenKey]?.vault);

    if (rec.status === "new") {
      if (await vault.processedRedemptions(id)) {
        // Handled in a previous life: paid, owed, queued or cancelled.
        this.applyReleaseOutcome(rec, await this.settledOutcome(vault, id, rec.releaseFromBlock), `redemption ${rec.key}`, mapping);
      } else {
        // Anchoring is supreme: re-verify the burn is STILL final immediately
        // before the irreversible vault release. A crash or RPC outage can put
        // an arbitrarily long gap between the first verdict and this call, and
        // a deep Bitcoin reorg in that gap must park the release, not pay it.
        const fin = await this.burnFinality(rec.txid);
        if (!fin.final) {
          rec.finality = fin.reason;
          rec.status = "awaiting_finality";
          this.state.save();
          this.log(`redemption ${rec.key}: burn no longer final (${fin.reason}); release parked`);
          return;
        }
        rec.status = "releasing";
        this.state.save();
        // The token to release is the ROUTED source's token on this chain,
        // never whatever token some other source of the same asset uses.
        const ethSrc = sourcesOf(mapping)[rec.tokenKey];
        const tokenAddr = rec.tokenKey.endsWith(":eth")
          ? ethers.ZeroAddress
          : ethSrc?.token ?? mapping.token;
        const tag = `redemption ${rec.key}`;
        const rawDomain = rec.destinationDomain;
        const hasDestDomain = rawDomain !== undefined && rawDomain !== null && Number(rawDomain) !== 0;
        if (hasDestDomain && !(this.cctp?.c.enabled && this.cctp.evmChain(rawDomain))) {
          rec.status = "release_failed_manual";
          rec.error = `refusing EVM redemption release to non-EVM or unsupported CCTP domain ${rawDomain}`;
          this.state.save();
          this.log(`${tag}: ${rec.error}`);
          return;
        }
        rec.releaseFromBlock ??= await this.eth.provider.getBlockNumber();
        // USDC bound for another EVM CCTP chain is burned by the vault for
        // minting there; anything else (or a vault without CCTP) pays out on
        // Ethereum, where the same 0x address is equally the recipient's.
        const destDomain = hasDestDomain ? Number(rawDomain) : 0;
        const viaCctp =
          destDomain > 0 &&
          (await this.eth.vaultVersion(vault)) >= 3 &&
          String(tokenAddr).toLowerCase() === String(await vault.cctpUsdc()).toLowerCase();
        // Recorded before sending, so a payout learned about later from the
        // vault (a timeout, a crash) is still followed to its claim.
        if (viaCctp) {
          rec.viaCctp = true;
          this.state.save();
        }
        const r = viaCctp
          ? await this.payOut(rec, vault, [rec.amountUnits, destDomain, ethers.zeroPadValue(rec.ethAddress, 32), id, this.cctpMaxFee(rec.amountUnits)], "releaseCctp")
          : await this.payOut(rec, vault, [tokenAddr, rec.ethAddress, rec.amountUnits, id]);
        if (r.halted) {
          rec.status = "halted";
          this.state.save();
        } else if (r.paid || r.queued) {
          this.applyReleaseOutcome(rec, r, tag, mapping);
        } else if (r.revert) {
          await this.parkRevert(rec, r.revert, vault, tokenAddr, rec.amountUnits, "redemption", tag);
          if (rec.status === "released") this.debitEscrow(mapping, rec.tokenKey, rec.amountUnits, rec);
        } else {
          this.log(`${tag}: release sent (${rec.ethTx?.hash}), not mined yet`);
        }
      }
    }

    if (["released", "destroy_pending", "destroying"].includes(rec.status)) {
      await this.destroyRedeemed(rec, mapping, mapping.symbol);
    }
  }

  /** Re-drive every redemption between "final" and "done": releases that
   *  were sent but not yet seen to mine (or were interrupted), releases
   *  waiting out a vault pause or the vault's queue, and burns still owed
   *  after a payout. */
  async retryRedemptions() {
    const s = this.state.data;
    const ACTIVE = ["new", "releasing", "release_paused", "queued", "release_cancelled", "released", "destroy_pending", "destroying"];
    for (const rec of Object.values(s.redemptions)) {
      if (!ACTIVE.includes(rec.status)) continue;
      const mapping = Object.values(s.mappings).find((m) => m.assetId === rec.assetId);
      if (!mapping) continue;
      const tag = `redemption ${rec.key}`;
      try {
        const vault = this.eth.vaultFor(rec.vault);
        const id = rec.redemptionId ?? redemptionIdOf(this.cfg.seqChainLabel, rec.txid, rec.vout);
        if (rec.status === "release_cancelled") {
          await this.reconcileCancelled(rec, vault, id, "release", tag);
          if (rec.status !== "released") continue;
        } else if (rec.status === "queued") {
          await this.driveQueued(rec, vault, id, "release", tag);
          if (rec.status !== "released") continue;
        } else if (["releasing", "release_paused", "new"].includes(rec.status)) {
          // The vault is the authority on whether the payout happened.
          if (await vault.processedRedemptions(id)) {
            this.applyReleaseOutcome(rec, await this.settledOutcome(vault, id, rec.releaseFromBlock), tag, mapping);
            if (rec.status !== "released") continue;
          } else if (rec.status === "releasing") {
            if ((await this.settleSentTx(rec, tag)) === "wait") continue;
            rec.status = "new";
            this.state.save();
          } else {
            rec.status = "new";
          }
        }
        await this.releaseRedemption(rec, mapping);
      } catch (e) {
        this.log(`${tag}: retry failed: ${e.message}`);
      }
    }
  }

  /** Startup pass: recover deposits stranded mid-mint by a crash. A record
   *  persisted as "minting" can never be re-entered by the scan (its signature
   *  or event is already marked seen), so convert it: no pending marker means
   *  nothing irreversible was in flight (safe to retry); a marker means a
   *  chain write may have landed without its acknowledgment (operator review,
   *  per the crash-safety contract in the file header). */
  reconcileInterrupted() {
    const s = this.state.data;
    for (const dep of [...Object.values(s.deposits), ...Object.values(s.solDeposits ?? {})]) {
      if (dep.status !== "minting") continue;
      const st = dep.steps ?? {};
      const marker = st.pendingIssue || st.pendingMint || st.pendingSend;
      const candidate = st.issueCandidate || st.mintCandidate || st.sendCandidate;
      if (!marker) {
        dep.status = "mint_retry";
        dep.error = "interrupted before any irreversible step";
      } else if (candidate) {
        // The transaction is known, so the chain can say whether it landed.
        dep.status = "unresolved";
        dep.unresolvedSince ??= new Date().toISOString();
        dep.error = "interrupted with a recorded transaction in flight";
      } else {
        dep.status = "failed_manual";
        dep.error = "interrupted mid-step before its transaction id was recorded";
      }
      this.state.save();
      this.log(`${dep.tag ?? `deposit #${dep.nonce}`}: ${dep.error}; recovered at startup as ${dep.status}`);
    }
  }

  // ================= Solana <-> Sequentia =================
  //
  // The Solana leg has no vault contract: custody is the operator's treasury
  // account, and both directions are intent-based, like the Ethereum
  // redemption flow. A wrap intent binds a fresh operator-derived deposit
  // address to a Sequentia destination; whatever lands there is minted as
  // SOL.s (through the same issue-or-reissue machinery as the Ethereum leg)
  // and swept to the treasury. An unwrap intent binds a fresh Sequentia
  // address to a Solana destination; SOL.s arriving there is released from
  // the treasury once the burn is final under Bitcoin anchoring, then
  // destroyed.
  //
  // Replay guard without a contract: a Solana transaction's id is its fee
  // payer's signature, known before broadcast (sol.js transferTx). Every
  // outbound transfer's signature and blockhash expiry height are persisted
  // BEFORE sending, so after any crash the chain itself answers whether the
  // transfer landed, may still land, or can never land (solTxResolved).

  solTokenKey() {
    return `${this.cfg.solChainLabel ?? "solana-devnet"}:sol`;
  }

  /** Create a wrap intent: a fresh Solana deposit address bound to a validated
   *  Sequentia destination. Validation happens here, before the user sends
   *  anything, so the deposit path needs no refund machinery. Idempotent per
   *  destination: re-requesting for the same Sequentia address revives the
   *  existing intent with a fresh watch window, which is also the recovery
   *  path for a deposit sent after the old window expired. */
  async createSolWrapIntent(seqAddress) {
    const v = await this.seq.node("validateaddress", { address: seqAddress });
    if (!v.isvalid) {
      throw Object.assign(new Error("invalid Sequentia address"), { badRequest: true });
    }
    if (this.state.data.leafIntents?.[seqAddress]) {
      throw Object.assign(new Error("that is a leaf deposit address of this bridge, not a destination"), { badRequest: true });
    }
    const s = this.state.data;
    const cap = this.cfg.solMaxWatchedIntents ?? 1000;
    const ensureSolWatchCapacity = (excludeAddr = null) => {
      const watchedEntries = () =>
        Object.entries(s.solWrapIntents).filter(([a, entry]) => a !== excludeAddr && this.solIntentWatched(a, entry));
      if (watchedEntries().length < cap) return;
      const unfunded = watchedEntries()
        .filter(([a]) => !this.solIntentFunded(a))
        .sort((a, b) => this.solIntentOpenedAt(a[1]) - this.solIntentOpenedAt(b[1]));
      const ttl = this.solUnfundedWatchMs();
      let evicted = false;
      for (const [, entry] of unfunded) {
        if (watchedEntries().length < cap) break;
        entry.createdAt = new Date(Date.now() - ttl - 1_000).toISOString();
        evicted = true;
        this.log(`sol wrap intent ${entry.index}: unfunded watch ended to make room for a new deposit address`);
      }
      if (watchedEntries().length >= cap) {
        if (evicted) this.state.save();
        throw Object.assign(new Error("the bridge is watching too many deposit addresses right now; try again later"), {
          busy: true,
        });
      }
    };
    for (const [addr, it] of Object.entries(s.solWrapIntents)) {
      if (it.seqAddress === seqAddress) {
        // Refreshing an already-watched intent is capacity-neutral; reviving
        // an expired or evicted intent consumes a watch slot and must respect cap.
        if (!this.solIntentWatched(addr, it)) ensureSolWatchCapacity(addr);
        it.createdAt = new Date().toISOString();
        this.state.save();
        this.log(`sol wrap intent ${it.index}: revived ${addr} -> ${seqAddress}`);
        return addr;
      }
    }
    // Every intent is polled while it is watched, so an unbounded number of
    // them is an unbounded RPC bill. Unfunded intents are dropped first (the
    // same request revives one when its user returns). Only a cap filled with
    // intents that already hold deposits refuses a new one.
    ensureSolWatchCapacity();
    const index = s.solIntentIndex ?? 0;
    s.solIntentIndex = index + 1;
    const kp = this.sol.depositKeypair(index);
    s.solWrapIntents[kp.address] = {
      index,
      seqAddress,
      seen: [],
      createdAt: new Date().toISOString(),
    };
    this.state.save();
    this.log(`sol wrap intent ${index}: ${kp.address} -> ${seqAddress}`);
    return kp.address;
  }

  /** An intent is polled while its watch window is open, or while any of its
   *  deposits is still in flight. An intent with no deposit yet is watched
   *  for `solUnfundedWatchHours` (default 2); one that has received funds is
   *  watched for `solWatchDays` (default 7). A deposit sent after the window
   *  is recovered by requesting a wrap for the same Sequentia destination
   *  again: createSolWrapIntent revives the intent (same address) instead of
   *  allocating a new one. */
  solIntentWatched(address, intent) {
    const windowMs = this.solIntentFunded(address) ? this.solFundedWatchMs() : this.solUnfundedWatchMs();
    const opened = Date.parse(intent.createdAt);
    if (Number.isFinite(opened) && Date.now() - opened < windowMs) return true;
    const TERMINAL = new Set(["minted", "dust_manual", "failed_manual"]);
    return Object.values(this.state.data.solDeposits ?? {}).some(
      (d) => d.address === address && !TERMINAL.has(d.status)
    );
  }

  /** True when any deposit has been recorded for this wrap address. */
  solIntentFunded(address) {
    return Object.values(this.state.data.solDeposits ?? {}).some((d) => d.address === address);
  }

  solIntentOpenedAt(intent) {
    const t = Date.parse(intent?.createdAt);
    return Number.isFinite(t) ? t : 0;
  }

  solUnfundedWatchMs() {
    const hours = Number(this.cfg.solUnfundedWatchHours ?? 2);
    const h = Number.isFinite(hours) && hours >= 0 ? hours : 2;
    return h * 3_600_000;
  }

  solFundedWatchMs() {
    const days = Number(this.cfg.solWatchDays ?? 7);
    const d = Number.isFinite(days) && days >= 0 ? days : 7;
    return d * 86_400_000;
  }

  /** Scan watched wrap intents for finalized inbound transfers and mint them:
   *  native SOL from the intent address's own signature stream, and any SPL
   *  token from the streams of the token accounts the address owns (a token
   *  transfer to an existing token account does not reference the owner, so
   *  scanning only the owner would miss it). */
  async processSolDeposits() {
    if (!this.sol) return;
    await this.sol.ensureCluster();
    const s = this.state.data;
    for (const [address, intent] of Object.entries(s.solWrapIntents)) {
      if (!this.solIntentWatched(address, intent)) continue;
      await this.scanSolDeposits(address, intent, {
        scanAddress: address,
        mint: "sol",
        decimals: 9,
      });
      let tokenAccounts;
      try {
        tokenAccounts = await this.sol.tokenAccountsByOwner(address);
      } catch (e) {
        this.log(`sol intent ${address}: token account scan failed: ${e.message}`);
        continue;
      }
      for (const ta of tokenAccounts) {
        if (ta.address !== ataAddress(address, ta.mint, ta.tokenProgram)) continue;
        await this.scanSolDeposits(address, intent, {
          scanAddress: ta.address,
          mint: ta.mint,
          decimals: ta.decimals,
          tokenProgram: ta.tokenProgram,
        });
      }
    }
  }

  /** Cumulative base units already credited (or queued to mint) on one
   *  Solana deposit stream `(address, scanAddress)`. */
  solStreamCreditedUnits(address, scanAddress, excludeDep = null) {
    let total = 0n;
    for (const d of Object.values(this.state.data.solDeposits ?? {})) {
      if (d === excludeDep || d.address !== address) continue;
      const dScan = d.scanAddress ?? d.address;
      if (dScan !== scanAddress) continue;
      const minted = Boolean(d.steps?.issueTxid || d.steps?.mintTxid);
      if (!minted && d.status === "failed_manual") continue;
      total += BigInt(d.amountUnits ?? d.lamports ?? 0);
    }
    return total;
  }

  /** True iff `(address, scanAddress)` has an unminted deposit held in
   *  `failed_manual` awaiting operator review (sweeps pause on that stream so
   *  held funds stay on the intent address). */
  solStreamHasHeldDeposit(address, scanAddress) {
    for (const d of Object.values(this.state.data.solDeposits ?? {})) {
      if (d.retired || d.address !== address) continue;
      if ((d.scanAddress ?? d.address) !== scanAddress) continue;
      const minted = Boolean(d.steps?.issueTxid || d.steps?.mintTxid);
      if (!minted && d.status === "failed_manual") return true;
    }
    return false;
  }

  /** Raw live finalized on-chain balance of `scanAddress` plus finalized
   *  sweeps currently recorded on `intent` (excluding any pre-upgrade
   *  overwritten-sweep baseline offset). Brackets pending sweeps so a sweep
   *  finalizing between reads can neither overcount nor undercount. */
  async solStreamRawBacking(address, intent, { scanAddress, mint, tokenProgram }) {
    const prog = tokenProgram ?? TOKEN_PROGRAM;
    const sweepMap = new Map();
    for (const sw of intent?.sweepHistory?.[scanAddress] ?? []) {
      if (sw?.signature) sweepMap.set(sw.signature, sw);
    }
    const latest = mint === "sol" ? intent?.sweep : intent?.sweeps?.[scanAddress];
    if (latest?.signature && !sweepMap.has(latest.signature)) {
      sweepMap.set(latest.signature, latest);
    }
    const sumSweeps = async () => {
      let swept = 0n;
      let hasPending = false;
      for (const sw of sweepMap.values()) {
        const fate = await this.solTransferFate(sw);
        if (fate === "pending") {
          hasPending = true;
          continue;
        }
        if (fate !== "landed") continue;
        if (sw.amountUnits === undefined) {
          const recovered = await this.sol.sweptToTreasury(sw.signature, scanAddress, mint, prog);
          sw.amountUnits = recovered.toString();
          this.state.save();
        }
        swept += BigInt(sw.amountUnits);
      }
      return { swept, hasPending };
    };
    const readLive = () =>
      mint === "sol" ? this.sol.balance(address) : this.sol.escrowBalance(address, mint, prog);
    const first = await sumSweeps();
    const live1 = await readLive();
    if (!first.hasPending) return { backing: live1 + first.swept, live: live1, swept: first.swept };
    const second = await sumSweeps();
    if (second.swept === first.swept) return { backing: live1 + first.swept, live: live1, swept: first.swept };
    const live2 = await readLive();
    return { backing: live2 + second.swept, live: live2, swept: second.swept };
  }

  /** Initialize a one-time baseline offset for pre-upgrade intents whose
   *  earlier sweeps were overwritten before `sweepHistory` existed, so
   *  returning users' post-upgrade deposits are compared cleanly against live
   *  balance + post-baseline sweeps without counting overwritten legacy sweeps
   *  as a deficit. */
  async ensureSolStreamBaseline(address, intent, { scanAddress, mint, tokenProgram, unseenInboundUnits = 0n, excludeDep = null }) {
    if (intent?.backingBaselines?.[scanAddress]) return;
    const existingCredited = this.solStreamCreditedUnits(address, scanAddress, excludeDep);
    const hasFullHistory = Array.isArray(intent?.sweepHistory?.[scanAddress]);
    const latest = mint === "sol" ? intent?.sweep : intent?.sweeps?.[scanAddress];
    if (existingCredited === 0n || hasFullHistory || !latest?.signature) {
      (intent.backingBaselines ??= {})[scanAddress] = { legacySweptUnits: "0" };
      this.state.save();
      return;
    }
    const { live, swept } = await this.solStreamRawBacking(address, intent, { scanAddress, mint, tokenProgram });
    const unsweptExisting = live > unseenInboundUnits ? live - unseenInboundUnits : 0n;
    const totalPreUpgradeSwept = existingCredited > unsweptExisting ? existingCredited - unsweptExisting : 0n;
    const legacySwept = totalPreUpgradeSwept > swept ? totalPreUpgradeSwept - swept : 0n;
    (intent.backingBaselines ??= {})[scanAddress] = { legacySweptUnits: legacySwept.toString() };
    this.state.save();
  }

  /** Live finalized on-chain balance of `scanAddress` plus finalized bridge
   *  sweeps recorded for it (and any migrated pre-upgrade sweep baseline). */
  async solStreamBacking(address, intent, { scanAddress, mint, tokenProgram, unseenInboundUnits = 0n, excludeDep = null }) {
    await this.ensureSolStreamBaseline(address, intent, {
      scanAddress,
      mint,
      tokenProgram,
      unseenInboundUnits,
      excludeDep,
    });
    const { backing } = await this.solStreamRawBacking(address, intent, { scanAddress, mint, tokenProgram });
    const legacyOffset = BigInt(intent?.backingBaselines?.[scanAddress]?.legacySweptUnits ?? "0");
    return backing + legacyOffset;
  }

  /** Scan one signature stream for new inbound transfers and mint them.
   *  Cursor and seen bookkeeping are per stream; deposits are keyed by
   *  (signature, stream) since one transaction can touch several streams.
   *  Rescans are idempotent; our own sweeps show a non-positive delta and are
   *  remembered but skipped. The cursor only advances after a complete pass
   *  with no gaps, so a burst of traffic can never push a deposit out of the
   *  scan window. */
  async scanSolDeposits(address, intent, { scanAddress, mint, decimals, tokenProgram }) {
    const expectedScanAddress =
      mint === "sol" ? address : ataAddress(address, mint, tokenProgram ?? TOKEN_PROGRAM);
    if (scanAddress !== expectedScanAddress) return;
    const s = this.state.data;
    intent.scans ??= {};
    // Pre-SPL records kept the native cursor directly on the intent; migrate.
    if (intent.seen && !intent.scans[address]) {
      intent.scans[address] = { seen: intent.seen, until: intent.until ?? null };
      delete intent.seen;
      delete intent.until;
      this.state.save();
    }
    const cursor = (intent.scans[scanAddress] ??= { seen: [], until: null });
    let scan;
    try {
      scan = await this.sol.signaturesFor(scanAddress, cursor.until ?? undefined);
    } catch (e) {
      this.log(`sol intent ${address}: signature scan of ${scanAddress} failed: ${e.message}`);
      return;
    }
    if (!scan.complete) {
      this.log(`sol intent ${address}: scan of ${scanAddress} truncated at ${scan.sigs.length}; continuing next tick`);
    }
    let gaps = false;
    const inbound = [];
    for (const si of [...scan.sigs].reverse()) { // oldest first
      if (cursor.seen.includes(si.signature)) continue;
      if (s.solDeposits[`${si.signature}:${scanAddress}`]) {
        cursor.seen.push(si.signature);
        this.state.save();
        continue;
      }
      let units = 0n;
      if (!si.err) {
        try {
          units =
            mint === "sol"
              ? await this.sol.receivedLamports(si.signature, scanAddress)
              : await this.sol.receivedTokenAmount(si.signature, scanAddress, address);
        } catch (e) {
          // Not marked seen: retried on the next scan pass.
          this.log(`sol intent ${address}: tx ${si.signature} fetch failed: ${e.message}`);
          gaps = true;
          continue;
        }
      }
      if (units === 0n) {
        cursor.seen.push(si.signature);
        this.state.save(); // a sweep of ours, or a failed tx: remember and skip
        continue;
      }
      inbound.push({ si, units });
    }

    const totalUnseenUnits = inbound.reduce((acc, x) => acc + x.units, 0n);
    if (inbound.length > 0 && !intent.backingBaselines?.[scanAddress]) {
      const needsLegacyBaseline =
        !Array.isArray(intent.sweepHistory?.[scanAddress]) && this.solStreamCreditedUnits(address, scanAddress) > 0n;
      if (needsLegacyBaseline && (gaps || !scan.complete)) {
        this.log(`sol intent ${address}: deferring baseline of ${scanAddress} until signature scan is complete`);
        return;
      }
      try {
        await this.ensureSolStreamBaseline(address, intent, {
          scanAddress,
          mint,
          tokenProgram,
          unseenInboundUnits: totalUnseenUnits,
        });
      } catch (e) {
        this.log(`sol intent ${address}: baseline balance check of ${scanAddress} failed: ${e.message}`);
        return;
      }
    }

    for (const { si, units } of inbound) {
      let backing;
      try {
        backing = await this.solStreamBacking(address, intent, {
          scanAddress,
          mint,
          tokenProgram,
          unseenInboundUnits: units,
        });
      } catch (e) {
        this.log(`sol intent ${address}: live balance check of ${scanAddress} failed: ${e.message}`);
        gaps = true;
        continue;
      }
      const credited = this.solStreamCreditedUnits(address, scanAddress);
      const available = backing > credited ? backing - credited : 0n;
      cursor.seen.push(si.signature);
      if (available < units) {
        // Never silently drop a deposit without creating a persisted record,
        // and hold sweeps on this stream until an operator resolves it.
        const heldDep = {
          sig: si.signature,
          tag: `sol deposit ${si.signature.slice(0, 8)}`,
          address,
          scanAddress,
          mint,
          decimals,
          ...(tokenProgram ? { tokenProgram } : {}),
          seqAddress: intent.seqAddress,
          amountUnits: units.toString(),
          observedUnits: units.toString(),
          availableUnits: available.toString(),
          status: "failed_manual",
          error: `deposit (${units} units) exceeds verified live balance plus recorded sweeps (${available} units available)`,
          steps: {},
          createdAt: new Date().toISOString(),
        };
        s.solDeposits[`${si.signature}:${scanAddress}`] = heldDep;
        this.state.save();
        this.log(`${heldDep.tag}: ${heldDep.error}; held for operator review`);
        continue;
      }
      const dep = {
        sig: si.signature,
        tag: `sol deposit ${si.signature.slice(0, 8)}`,
        address,
        scanAddress,
        mint,
        decimals,
        ...(tokenProgram ? { tokenProgram } : {}),
        seqAddress: intent.seqAddress,
        amountUnits: units.toString(),
        status: "minting",
        steps: {},
        createdAt: new Date().toISOString(),
      };
      s.solDeposits[`${si.signature}:${scanAddress}`] = dep;
      this.state.save();
      this.log(`${dep.tag}: ${units} units of ${mint} at ${address} -> ${intent.seqAddress}`);
      await this.mintSolDeposit(dep).catch((e) => this.solMintFailed(dep, e));
    }
    if (scan.complete && !gaps && scan.sigs.length) {
      cursor.until = scan.sigs[0].signature;
      this.state.save();
    }
  }

  /** Mirror of handleDeposit's failure split: nothing irreversible yet means
   *  retry next tick; a dangling marker means halt for the operator. */
  solMintFailed(dep, e) {
    if (dep.status === "minting") this.mintFailed(dep, e);
  }

  async mintSolDeposit(dep) {
    const s = this.state.data;
    const chainLabel = this.cfg.solChainLabel ?? "solana-devnet";
    const isNative = !dep.mint || dep.mint === "sol"; // pre-SPL records lack mint
    const tokenKey = isNative ? this.solTokenKey() : `${chainLabel}:${dep.mint}`;
    const existing = this.mappingFor(tokenKey);
    const existingSrc = existing ? sourcesOf(existing)[tokenKey] : null;
    let meta;
    if (isNative) {
      meta = { symbol: "SOL", name: "SOL", decimals: 9 };
    } else if (existingSrc?.decimals !== undefined) {
      // A configured source states its own decimals, which is what a unified
      // asset needs: each chain's token carries its own.
      meta = { symbol: existing.symbol, name: existing.name, decimals: existingSrc.decimals };
    } else {
      // Metadata lookup failures throw and defer the mint; the deposit is
      // never lost to a flaky metadata fetch.
      meta = await this.sol.tokenMetadata(dep.mint);
    }
    const units = BigInt(dep.amountUnits ?? dep.lamports); // lamports: pre-SPL records
    const sats = unitsToAtoms(units, meta.decimals, existing?.precision);
    if (sats === 0n) {
      // Not representable on Sequentia (a mint with more than 8 decimals can
      // floor a tiny amount to zero). Funds are swept; flag for the operator.
      dep.status = "dust_manual";
      this.state.save();
      return;
    }
    const minted = Boolean(dep.steps.issueTxid || dep.steps.mintTxid);
    const prog = dep.tokenProgram ?? existingSrc?.tokenProgram ?? meta.tokenProgram ?? TOKEN_PROGRAM;
    if (!minted && !isNative && dep.scanAddress && dep.scanAddress !== ataAddress(dep.address, dep.mint, prog)) {
      dep.status = "failed_manual";
      dep.error = "deposit token account is not the canonical associated token account";
      this.state.save();
      this.log(`${dep.tag ?? "sol deposit"}: ${dep.error}; parked`);
      return;
    }
    const intent = s.solWrapIntents?.[dep.address];
    if (!minted && intent) {
      const scanAddr = dep.scanAddress ?? (isNative ? dep.address : ataAddress(dep.address, dep.mint, prog));
      const backing = await this.solStreamBacking(dep.address, intent, {
        scanAddress: scanAddr,
        mint: isNative ? "sol" : dep.mint,
        tokenProgram: prog,
        unseenInboundUnits: units,
        excludeDep: dep,
      });
      const prior = this.solStreamCreditedUnits(dep.address, scanAddr, dep);
      if (prior + units > backing) {
        dep.status = "failed_manual";
        dep.error = "deposit exceeds live on-chain balance plus recorded sweeps";
        this.state.save();
        this.log(`${dep.tag ?? "sol deposit"}: ${dep.error} (${prior} + ${units} > ${backing}); parked`);
        return;
      }
    }
    const already = existing && !minted ? BigInt(existing.mintedSats) : 0n;
    if (!minted && already + sats > SEQ_MAX_SATS) {
      dep.status = "failed_manual";
      dep.error = "would exceed the Sequentia per-asset amount cap";
      this.state.save();
      return;
    }
    dep.sats = sats.toString();
    if (existing && this.haltedReason(existing.assetId, "mint")) return this.holdForHalt(dep, existing.assetId);
    const mapping = await this.ensureMintedMapping(dep, tokenKey, sats, {
      chainId: chainLabel,
      token: isNative ? "sol" : dep.mint,
      meta: { symbol: meta.symbol, name: meta.name, decimals: meta.decimals },
      chainName: this.cfg.solChainName ?? "Solana devnet",
      tickerSuffix: ".s",
    });
    if (!mapping) return; // deferred or halted; status/markers already recorded
    if (!isNative && (dep.tokenProgram || meta.tokenProgram)) {
      // The token program is a per-source fact (sweeps and releases need it),
      // so it belongs on the source, not on an asset that may span chains.
      const src = sourcesOf(mapping)[tokenKey];
      if (src && !src.tokenProgram) {
        src.tokenProgram = dep.tokenProgram ?? meta.tokenProgram;
        this.state.save();
      }
      if (!mapping.sources && !mapping.tokenProgram) {
        mapping.tokenProgram = dep.tokenProgram ?? meta.tokenProgram;
        this.state.save();
      }
    }
    dep.assetId = mapping.assetId;
    this.creditEscrow(mapping, tokenKey, units, dep);
    this.state.save();
    await this.sendMinted(dep, mapping);
  }

  /** Retry Solana deposits stuck at a safely retryable point. */
  async retrySolDeposits() {
    if (!this.sol) return;
    await this.sol.ensureCluster();
    const s = this.state.data;
    for (const dep of Object.values(s.solDeposits)) {
      await this.redriveDeposit(dep, (d) => this.mintSolDeposit(d), (d, e) => this.solMintFailed(d, e));
    }
  }

  /** Fate of a recorded outbound transfer: 'landed' (finalized, ok), 'failed'
   *  (executed on chain with an error, so no lamports moved), 'pending' (may
   *  still land), or 'expired' (blockhash expired and the signature unseen, so
   *  it can never land). The height is read BEFORE the status on purpose: a
   *  null status is only meaningful once the chain is provably past the
   *  blockhash's validity, and reading in the other order lets a lagging
   *  status view race a fresh height view into a false 'expired'. Callers
   *  about to rebuild an irreversible payment must additionally demand two
   *  consecutive 'expired' verdicts across ticks (see releaseSolRedemption). */
  async solTransferFate(t) {
    const height = await this.sol.blockHeight();
    const st = await this.sol.signatureStatus(t.signature);
    if (st && st.err) return "failed";
    if (st) return st.confirmationStatus === "finalized" ? "landed" : "pending";
    return height > t.lastValidBlockHeight ? "expired" : "pending";
  }

  /** Sweep deposits into the treasury: lamports, and the balance of every
   *  token account whose mint we have bridged (unbridged mints stay put; spam
   *  tokens are never worth treasury fees and rent). The treasury pays every
   *  fee, so swept amounts arrive whole. Each sweep is signature-guarded like
   *  releases; a lost race costs a fee, never funds — and detection is
   *  signature-based, so sweeping can never hide a deposit from minting. */
  async sweepSolIntents() {
    if (!this.sol) return;
    await this.sol.ensureCluster();
    const s = this.state.data;
    const chainLabel = this.cfg.solChainLabel ?? "solana-devnet";
    for (const [address, intent] of Object.entries(s.solWrapIntents)) {
      if (!this.solIntentWatched(address, intent)) continue;
      try {
        await this.sweepNativeIntent(address, intent);
      } catch (e) {
        this.log(`sol intent ${address}: sweep failed: ${e.message}`);
      }
      let tokenAccounts = [];
      try {
        tokenAccounts = await this.sol.tokenAccountsByOwner(address);
      } catch (e) {
        this.log(`sol intent ${address}: token sweep scan failed: ${e.message}`);
      }
      for (const ta of tokenAccounts) {
        if (ta.address !== ataAddress(address, ta.mint, ta.tokenProgram)) continue;
        try {
          await this.sweepTokenAccount(address, intent, ta, chainLabel);
        } catch (e) {
          this.log(`sol intent ${address}: sweep of ${ta.address} failed: ${e.message}`);
        }
      }
    }
  }

  recordSolSweep(intent, scanAddress, entry) {
    const history = ((intent.sweepHistory ??= {})[scanAddress] ??= []);
    if (!history.some((x) => x.signature === entry.signature)) history.push(entry);
  }

  async sweepNativeIntent(address, intent) {
    if (this.solStreamHasHeldDeposit(address, address)) return;
    if (
      !intent.backingBaselines?.[address] &&
      !Array.isArray(intent.sweepHistory?.[address]) &&
      this.solStreamCreditedUnits(address, address) > 0n
    ) {
      return; // let scanSolDeposits establish the pre-upgrade sweep baseline before sweeping new inbound funds
    }
    const bal = await this.sol.balance(address);
    // A sweep carries two signatures (treasury + intent) at 5000 lamports
    // each; leave balances that are not clearly worth the 10,000 fee.
    if (bal < 20_000n) return;
    // A pending sweep blocks a new one; any settled fate may proceed (the
    // balance was re-read above, so a landed sweep leaves nothing to take
    // and a false 'expired' costs at most one duplicate fee, never funds).
    if (intent.sweep && (await this.solTransferFate(intent.sweep)) === "pending") return;
    await this.ensureSolStreamBaseline(address, intent, { scanAddress: address, mint: "sol" });
    if (intent.sweep?.signature) this.recordSolSweep(intent, address, intent.sweep);
    const bh = await this.sol.latestBlockhash();
    const kp = this.sol.depositKeypair(intent.index);
    const { tx, signature } = transferTx({
      feePayer: this.sol.treasury,
      source: kp,
      dest: this.sol.treasury.address,
      lamports: bal,
      recentBlockhash: bh.blockhash,
    });
    const entry = { signature, lastValidBlockHeight: bh.lastValidBlockHeight, amountUnits: bal.toString() };
    intent.sweep = entry;
    this.recordSolSweep(intent, address, entry);
    this.state.save();
    await this.sol.send(tx);
    this.log(`sol intent ${address}: sweeping ${bal} lamports to the treasury (${signature})`);
  }

  async sweepTokenAccount(address, intent, ta, chainLabel) {
    if (ta.amount === 0n) return;
    if (ta.address !== ataAddress(address, ta.mint, ta.tokenProgram)) return;
    if (this.solStreamHasHeldDeposit(address, ta.address)) return;
    if (
      !intent.backingBaselines?.[ta.address] &&
      !Array.isArray(intent.sweepHistory?.[ta.address]) &&
      this.solStreamCreditedUnits(address, ta.address) > 0n
    ) {
      return; // let scanSolDeposits establish the pre-upgrade sweep baseline before sweeping new inbound funds
    }
    if (!this.mappingFor(`${chainLabel}:${ta.mint}`)) return; // unbridged mint
    intent.sweeps ??= {};
    const prev = intent.sweeps[ta.address];
    if (prev && (await this.solTransferFate(prev)) === "pending") return;
    await this.ensureSolStreamBaseline(address, intent, {
      scanAddress: ta.address,
      mint: ta.mint,
      tokenProgram: ta.tokenProgram,
    });
    if (prev?.signature) this.recordSolSweep(intent, ta.address, prev);
    // The treasury pays two signatures and, on the first sweep of a mint, rent
    // for its own associated token account; wait rather than bounce on chain.
    const treasuryBal = await this.sol.balance(this.sol.treasury.address);
    if (treasuryBal < 2n * FEE_LAMPORTS + TOKEN_ACCOUNT_RENT_LAMPORTS + RENT_EXEMPT_MIN_LAMPORTS) {
      this.log(`sol intent ${address}: treasury underfunded for a token sweep; waiting`);
      return;
    }
    const treasury = this.sol.treasury;
    const treasuryAta = ataAddress(treasury.address, ta.mint, ta.tokenProgram);
    const kp = this.sol.depositKeypair(intent.index);
    const bh = await this.sol.latestBlockhash();
    const { tx, signature } = buildTx({
      feePayer: treasury,
      signers: [kp],
      recentBlockhash: bh.blockhash,
      instructions: [
        ataCreateIdempotent({
          payer: treasury.address,
          ata: treasuryAta,
          owner: treasury.address,
          mint: ta.mint,
          tokenProgram: ta.tokenProgram,
        }),
        splTransferChecked({
          source: ta.address,
          mint: ta.mint,
          dest: treasuryAta,
          owner: kp.address,
          amount: ta.amount,
          decimals: ta.decimals,
          tokenProgram: ta.tokenProgram,
        }),
      ],
    });
    const entry = { signature, lastValidBlockHeight: bh.lastValidBlockHeight, amountUnits: ta.amount.toString() };
    intent.sweeps[ta.address] = entry;
    this.recordSolSweep(intent, ta.address, entry);
    this.state.save();
    await this.sol.send(tx);
    this.log(`sol intent ${address}: sweeping ${ta.amount} of ${ta.mint} to the treasury (${signature})`);
  }

  /** Available base units of Solana source `src` in the live Solana treasury,
   *  net of fee/rent reserve and non-CCTP redemptions already in flight. */
  async solAvailableTreasuryUnits(src, { treasuryLamports = null } = {}) {
    if (!this.sol) return 0n;
    const treasuryAddr = this.sol.treasury.address;
    const lamports = treasuryLamports !== null ? treasuryLamports : await this.sol.balance(treasuryAddr);
    let held = 0n;
    if (src.token === "sol") {
      const reserve = FEE_LAMPORTS + RENT_EXEMPT_MIN_LAMPORTS;
      held = lamports > reserve ? lamports - reserve : 0n;
    } else if (lamports >= FEE_LAMPORTS + TOKEN_ACCOUNT_RENT_LAMPORTS + RENT_EXEMPT_MIN_LAMPORTS) {
      held = await this.sol.escrowBalance(treasuryAddr, src.token, src.tokenProgram ?? TOKEN_PROGRAM);
    }
    if (src.escrowedUnits !== undefined) {
      const ledger = BigInt(src.escrowedUnits);
      if (ledger < held) held = ledger;
    }
    let inFlight = 0n;
    for (const r of Object.values(this.state.data.solRedemptions ?? {})) {
      if (r.tokenKey === src.tokenKey && !r.viaCctp && ["awaiting_finality", "new", "releasing"].includes(r.status)) {
        inFlight += BigInt(r.amountUnits ?? r.lamports ?? "0");
      }
    }
    return held > inFlight ? held - inFlight : 0n;
  }

  /** True iff `units` of unified `mapping` can be paid to Solana out of the
   *  Ethereum vault via CCTP AND relayed onto Solana via MessageTransmitter. */
  async canPaySolViaCctp(mapping, src, units) {
    if (!mapping?.unified || !this.cctp?.c.enabled) return false;
    if (!(await this.cctp.canRelayToSolana(src?.token))) return false;
    const ethSrc = sourceForChain(mapping, this.cfg.ethChainId);
    if (!ethSrc?.vault || BigInt(ethSrc.escrowedUnits ?? "0") < units) return false;
    const ethVault = this.eth.vaultFor(ethSrc.vault);
    if ((await this.eth.vaultVersion(ethVault)) < 3) return false;
    return String(await ethVault.cctpUsdc()).toLowerCase() === String(ethSrc.token).toLowerCase();
  }

  /** Create an unwrap intent: a fresh Sequentia address bound to a Solana
   *  destination. SOL.s arriving there is released as SOL from the treasury. */
  async createSolRedeemIntent(solAddress, opts = {}) {
    if (!isSolAddress(solAddress)) {
      throw Object.assign(new Error("invalid Solana address"), { badRequest: true });
    }
    if (!this.sol) {
      throw Object.assign(new Error("the Solana bridge is not configured"), { unavailable: true, status: 503 });
    }
    for (const [addr, it] of Object.entries(this.state.data.solRedeemIntents)) {
      if (it.solAddress === solAddress) return addr;
    }
    await this.sol.ensureCluster();
    const chainLabel = this.cfg.solChainLabel ?? "solana-devnet";
    const solMappings = Object.values(this.state.data.mappings ?? {})
      .filter((m) => !m.retired && sourceForChain(m, chainLabel))
      .map((m) => ({ mapping: m, src: sourceForChain(m, chainLabel) }));

    const hasAssetSelector = Boolean(opts?.assetId || opts?.mint || opts?.token || opts?.symbol || opts?.ticker);
    const hasUnitsField = opts?.amountUnits !== undefined || opts?.lamports !== undefined;
    const hasAtomsField = opts?.sats !== undefined || opts?.atoms !== undefined;
    const hasDecimalAmount = opts?.amount !== undefined;
    const hasAmount = hasUnitsField || hasAtomsField || hasDecimalAmount;

    if (hasAssetSelector || hasAmount) {
      let target = null;
      if (hasAssetSelector) {
        const wantMint = opts.mint ?? opts.token;
        const wantSym = opts.symbol ? String(opts.symbol).toUpperCase() : null;
        const wantTicker = opts.ticker ? String(opts.ticker).toUpperCase() : null;
        target =
          solMappings.find(
            ({ mapping, src }) =>
              (opts.assetId && mapping.assetId === String(opts.assetId)) ||
              (wantMint && src.token === String(wantMint)) ||
              (wantSym && String(mapping.symbol ?? "").toUpperCase() === wantSym) ||
              (wantTicker && String(mapping.contract?.ticker ?? "").toUpperCase() === wantTicker)
          ) ?? null;
        if (!target) {
          throw Object.assign(new Error("asset is not Solana-bridged"), { badRequest: true });
        }
      } else if (opts?.lamports !== undefined) {
        target = solMappings.find(({ src }) => src.token === "sol") ?? null;
      } else if (solMappings.length === 1) {
        target = solMappings[0];
      } else {
        const unified = solMappings.filter(({ mapping }) => mapping.unified);
        if (unified.length === 1) target = unified[0];
      }
      if (!target) {
        if (solMappings.length === 0) {
          throw Object.assign(new Error("no Solana-bridged asset liquidity is available"), {
            unavailable: true,
            status: 503,
          });
        }
        throw Object.assign(
          new Error("assetId or mint is required when checking unwrap liquidity across multiple Solana-bridged assets"),
          { badRequest: true }
        );
      }

      const parsePositiveUint = (v, label) => {
        if (typeof v === "boolean" || (typeof v !== "number" && typeof v !== "string") || !/^\d+$/.test(String(v).trim())) {
          throw Object.assign(new Error(`invalid ${label}`), { badRequest: true });
        }
        const n = BigInt(String(v).trim());
        if (n <= 0n) throw Object.assign(new Error(`${label} must be positive`), { badRequest: true });
        return n;
      };
      let requestedUnits = 1n;
      if (hasUnitsField) {
        requestedUnits = parsePositiveUint(opts.amountUnits ?? opts.lamports, "amountUnits");
      } else if (hasAtomsField) {
        const atoms = parsePositiveUint(opts.sats ?? opts.atoms, "sats");
        requestedUnits = atomsToUnits(atoms, target.src.decimals, target.mapping.precision);
        if (requestedUnits <= 0n) {
          throw Object.assign(new Error("unwrap amount is too small to represent on Solana"), { badRequest: true });
        }
      } else if (hasDecimalAmount) {
        let parsed;
        try {
          parsed = ethers.parseUnits(String(opts.amount).trim(), target.src.decimals);
        } catch {
          throw Object.assign(new Error("invalid amount"), { badRequest: true });
        }
        if (parsed <= 0n) throw Object.assign(new Error("amount must be positive"), { badRequest: true });
        requestedUnits = parsed;
      }

      const available = await this.solAvailableTreasuryUnits(target.src);
      if (requestedUnits > available && !(await this.canPaySolViaCctp(target.mapping, target.src, requestedUnits))) {
        throw Object.assign(
          new Error(
            `unwrap amount (${requestedUnits} units of ${target.mapping.symbol}) exceeds live Solana treasury liquidity (${available} units) and no Solana CCTP receiveMessage relay is available`
          ),
          { unavailable: true, status: 503 }
        );
      }
    } else {
      const epoch = this.escrowEpoch ?? 0;
      const cacheMs = this.cfg.solUnwrapLiquidityCacheMs ?? 3_000;
      const cached = this._solUnwrapPlayableCache;
      if (cached && cached.epoch === epoch && Date.now() - cached.at < cacheMs) {
        if (!cached.ok) {
          throw Object.assign(new Error(cached.error), { unavailable: true, status: 503 });
        }
      } else {
        const treasuryLamports = await this.sol.balance(this.sol.treasury.address);
        if (treasuryLamports < FEE_LAMPORTS + RENT_EXEMPT_MIN_LAMPORTS) {
          const error = "Solana treasury lacks lamports to fund unwrap releases";
          this._solUnwrapPlayableCache = { at: Date.now(), epoch, ok: false, error };
          throw Object.assign(new Error(error), { unavailable: true, status: 503 });
        }
        if (solMappings.length > 0) {
          let anyPlayable = false;
          for (const { mapping, src } of solMappings) {
            if (
              (await this.solAvailableTreasuryUnits(src, { treasuryLamports })) > 0n ||
              (await this.canPaySolViaCctp(mapping, src, 1n))
            ) {
              anyPlayable = true;
              break;
            }
          }
          if (!anyPlayable) {
            const error =
              "live Solana treasury liquidity is exhausted and no Solana CCTP receiveMessage relay is available";
            this._solUnwrapPlayableCache = { at: Date.now(), epoch, ok: false, error };
            throw Object.assign(new Error(error), { unavailable: true, status: 503 });
          }
        }
        this._solUnwrapPlayableCache = { at: Date.now(), epoch, ok: true, error: null };
      }
    }

    const seqAddress = await this.seq.call("getnewaddress", { label: "compages-sol-redeem" });
    this.state.data.solRedeemIntents[seqAddress] = {
      solAddress,
      createdAt: new Date().toISOString(),
    };
    this.state.save();
    this.log(`sol redeem intent: ${seqAddress} -> ${solAddress}`);
    return seqAddress;
  }

  async handleSolRedemption(rec) {
    return this.withRecord(`sol:${rec.key}`, () => this.handleSolRedemptionLocked(rec));
  }

  async handleSolRedemptionLocked(rec) {
    const s = this.state.data;
    const chainLabel = this.cfg.solChainLabel ?? "solana-devnet";
    const mapping = Object.values(s.mappings).find(
      (m) => m.assetId === rec.assetId && sourceForChain(m, chainLabel)
    );
    const src = mapping ? sourceForChain(mapping, chainLabel) : null;
    if (!mapping || !src) {
      // Only Solana-bridged assets can be released on Solana. Anything else
      // (say, an Ethereum-bridged asset sent to a Solana unwrap address) parks
      // for the operator — and must never reach the Ethereum release path.
      rec.status = "ignored_wrong_network";
      this.state.save();
      this.log(`sol redemption ${rec.key}: asset ${rec.assetId} is not Solana-bridged, parked for the operator`);
      return;
    }
    rec.symbol = mapping.symbol;
    rec.ticker = mapping.contract?.ticker ?? null;
    rec.tokenKey = src.tokenKey;
    if (this.haltedReason(mapping.assetId, "release")) {
      rec.status = "halted";
      rec.waiting = this.haltedReason(mapping.assetId, "release");
      this.state.save();
      return;
    }
    if (src.token === "sol") {
      // Below Solana's rent-exempt minimum, a lamport release to a fresh
      // account cannot execute; park tiny redemptions instead of burning
      // attempts on them. (Token releases have no such floor: the treasury
      // funds the recipient's associated token account.)
      const minSats = BigInt(this.cfg.solMinReleaseSats ?? 100_000); // 0.001 SOL
      if (BigInt(rec.sats) < minSats) {
        rec.status = "dust_ignored";
        this.state.save();
        this.log(`sol redemption ${rec.key}: below the minimum Solana release, needs manual handling`);
        return;
      }
    }
    const units = atomsToUnits(rec.sats, src.decimals, mapping.precision);
    if (units === 0n) {
      rec.status = "dust_ignored";
      this.state.save();
      this.log(`sol redemption ${rec.key}: amount too small to represent on Solana, needs manual handling`);
      return;
    }
    rec.amountUnits = units.toString();

    // Per-escrow solvency, as on the Ethereum leg, and gated the same way:
    // only a source that keeps an escrow ledger is checked here.
    const escrowed = src.escrowedUnits === undefined ? null : BigInt(src.escrowedUnits);
    if (escrowed !== null && escrowed < units && !rec.viaCctp) {
      // The Solana float is short. A unified stablecoin's escrow lives in the
      // Ethereum vault, which can pay the user on Solana directly through
      // CCTP only when a live Solana MessageTransmitter relay is available.
      const ethSrc = sourceForChain(mapping, this.cfg.ethChainId);
      const canCctp = ethSrc && (await this.canPaySolViaCctp(mapping, src, units));
      if (!canCctp) {
        rec.status = "awaiting_liquidity";
        rec.waiting =
          "Solana treasury liquidity is insufficient and no Solana CCTP receiveMessage relay is available";
        this.state.save();
        this.log(
          `sol redemption ${rec.key}: ${src.tokenKey} escrow holds ${escrowed}, needs ${units}; awaiting rebalance`
        );
        return;
      }
      rec.viaCctp = true;
      rec.payTokenKey = ethSrc.tokenKey;
      rec.payVault = ethSrc.vault;
      rec.solMint = src.token;
      this.state.save();
      this.log(`sol redemption ${rec.key}: the Solana float is short; paying through the Ethereum vault via CCTP`);
    }

    // The same gate as the Ethereum leg: the release is irreversible, so the
    // burn must be final under Bitcoin anchoring, never a Sequentia block count.
    const fin = await this.burnFinality(rec.txid);
    rec.finality = fin.reason;
    rec.finalityProgress = { depth: fin.depth, need: fin.need, kind: fin.kind };
    if (!fin.final) {
      rec.status = "awaiting_finality";
      this.state.save();
      this.log(`sol redemption ${rec.key}: awaiting finality: ${fin.reason}`);
      return;
    }
    // Both gates passed: proceed to release, whichever pre-release park the
    // record came from (awaiting_finality or awaiting_liquidity). This mirrors
    // the Ethereum leg's unconditional promotion; a conditional check here
    // would leave a rebalanced awaiting_liquidity record stuck, passing both
    // gates every tick yet never releasing.
    rec.status = "new";
    this.state.save();
    await this.releaseSolRedemptionLocked(rec, mapping);
  }

  async releaseSolRedemption(rec, mapping) {
    return this.withRecord(`sol:${rec.key}`, () => this.releaseSolRedemptionLocked(rec, mapping));
  }

  async releaseSolRedemptionLocked(rec, mapping) {
    if (rec.viaCctp) return this.releaseSolViaCctp(rec, mapping);
    // The mint, decimals and token program to pay with are this asset's
    // SOLANA source's, not those of whichever source an asset-id lookup
    // happened to return first (a unified asset has one per chain).
    const src =
      sourcesOf(mapping)[rec.tokenKey] ??
      sourceForChain(mapping, this.cfg.solChainLabel ?? "solana-devnet");
    if (!src) {
      rec.status = "ignored_wrong_network";
      this.state.save();
      this.log(`sol redemption ${rec.key}: asset ${rec.assetId} has no Solana source; parked`);
      return;
    }
    if (rec.status === "new" || rec.status === "releasing") {
      // Resolve any transfer already sent (or possibly sent) before building a
      // new one: the recorded signature is the on-chain replay guard.
      if (rec.release) {
        const fate = await this.solTransferFate(rec.release);
        if (fate === "pending") return; // may still land; next tick
        if (fate === "landed") {
          rec.status = "released";
          rec.releaseSig = rec.release.signature;
          rec.payoutConfirmedAt ??= new Date().toISOString();
          this.debitEscrow(mapping, src.tokenKey, rec.amountUnits ?? rec.lamports, rec);
          this.state.save();
          this.log(
            `sol redemption ${rec.key}: released ${rec.amountUnits ?? rec.lamports} units of ${rec.symbol ?? "SOL"} to ${rec.solAddress} in ${rec.release.signature}`
          );
        } else if (fate === "failed") {
          // Executed on chain but failed (e.g. treasury underfunded): no
          // lamports moved, safe to rebuild once the cause clears.
          this.log(`sol redemption ${rec.key}: release ${rec.release.signature} failed on chain`);
          rec.release = null;
          rec.releaseExpiredChecks = 0;
          this.state.save();
        } else {
          // 'expired'. Before rebuilding an irreversible payment, demand the
          // verdict on two separate ticks: a single check can be a race
          // between inconsistent RPC views (a lagging status node beside a
          // fresh height node would double-pay the user).
          rec.releaseExpiredChecks = (rec.releaseExpiredChecks ?? 0) + 1;
          this.state.save();
          if (rec.releaseExpiredChecks < 2) return;
          rec.release = null;
          rec.releaseExpiredChecks = 0;
          this.state.save();
        }
      }
      if (rec.status !== "released") {
        // Anchoring is supreme: re-verify the burn is STILL final immediately
        // before the irreversible send. A crash or RPC outage can put an
        // arbitrarily long gap between the first verdict and this broadcast,
        // and a deep Bitcoin reorg in that gap must park the release, not pay.
        const fin = await this.burnFinality(rec.txid);
        if (!fin.final) {
          rec.finality = fin.reason;
          rec.status = "awaiting_finality";
          this.state.save();
          this.log(`sol redemption ${rec.key}: burn no longer final (${fin.reason}); release parked`);
          return;
        }
        const isNative = src.token === "sol";
        const units = BigInt(rec.amountUnits ?? rec.lamports);
        const treasury = this.sol.treasury;
        // An underfunded treasury should simply wait for a top-up, not burn
        // attempts; and a lamport transfer may not leave the treasury above
        // zero but below the rent-exempt minimum (the chain rejects it).
        const treasuryBal = await this.sol.balance(treasury.address);
        if (isNative) {
          if (treasuryBal < units + FEE_LAMPORTS + RENT_EXEMPT_MIN_LAMPORTS) {
            rec.status = "awaiting_liquidity";
            rec.waiting = `the Solana treasury holds ${treasuryBal} lamports for a ${units} release`;
            this.state.save();
            this.log(`sol redemption ${rec.key}: treasury underfunded (${treasuryBal} lamports for a ${units} release); waiting`);
            return;
          }
        } else {
          if (treasuryBal < FEE_LAMPORTS + TOKEN_ACCOUNT_RENT_LAMPORTS + RENT_EXEMPT_MIN_LAMPORTS) {
            this.log(`sol redemption ${rec.key}: treasury lamports too low for a token release; waiting`);
            return;
          }
          const held = (await this.sol.tokenAccountsByOwner(treasury.address))
            .filter((t) => t.mint === src.token)
            .reduce((a, t) => a + t.amount, 0n);
          if (held < units) {
            // Back to the liquidity gate, which can pay a unified stablecoin
            // from the Ethereum vault through CCTP instead.
            rec.status = "awaiting_liquidity";
            rec.waiting = `the Solana treasury holds ${held} of ${mapping.symbol}, needs ${units}`;
            this.state.save();
            this.log(`sol redemption ${rec.key}: treasury holds ${held} of ${mapping.symbol}, needs ${units}; waiting`);
            return;
          }
        }
        const halted = this.haltedReason(rec.assetId, "release");
        if (halted) {
          rec.status = "halted";
          rec.waiting = halted;
          this.state.save();
          return;
        }
        rec.attempts = (rec.attempts ?? 0) + 1;
        if (rec.attempts > 10) {
          rec.status = "release_failed_manual";
          rec.error = "release did not land after 10 attempts";
          this.state.save();
          this.log(`sol redemption ${rec.key}: ${rec.error}`);
          return;
        }
        const bh = await this.sol.latestBlockhash();
        let built;
        if (isNative) {
          built = transferTx({
            feePayer: treasury,
            source: treasury,
            dest: rec.solAddress,
            lamports: units,
            recentBlockhash: bh.blockhash,
          });
        } else {
          const tokenProgram = src.tokenProgram ?? TOKEN_PROGRAM;
          const treasuryAta = ataAddress(treasury.address, src.token, tokenProgram);
          const userAta = ataAddress(rec.solAddress, src.token, tokenProgram);
          built = buildTx({
            feePayer: treasury,
            recentBlockhash: bh.blockhash,
            instructions: [
              ataCreateIdempotent({
                payer: treasury.address,
                ata: userAta,
                owner: rec.solAddress,
                mint: src.token,
                tokenProgram,
              }),
              splTransferChecked({
                source: treasuryAta,
                mint: src.token,
                dest: userAta,
                owner: treasury.address,
                amount: units,
                decimals: src.decimals,
                tokenProgram,
              }),
            ],
          });
        }
        rec.release = { signature: built.signature, lastValidBlockHeight: bh.lastValidBlockHeight };
        rec.releaseExpiredChecks = 0;
        rec.status = "releasing";
        this.state.save(); // persisted BEFORE broadcast: a crash cannot double-pay
        await this.sol.send(built.tx);
        this.log(`sol redemption ${rec.key}: release sent (${built.signature})`);
        return; // finalization is checked on the next tick
      }
    }

    if (["released", "destroy_pending", "destroying"].includes(rec.status)) {
      await this.destroyRedeemed(rec, mapping, rec.ticker ?? mapping.symbol);
    }
  }

  /** Pay a Solana redemption out of the Ethereum vault through CCTP: the
   *  vault burns USDC for minting into the user's USDC account on Solana,
   *  and the daemon relays the mint there (Cctp.advanceOutbound). Same
   *  finality gate, replay guard and queue as any vault payout. */
  async releaseSolViaCctp(rec, mapping) {
    const tag = `sol redemption ${rec.key}`;
    const vault = this.eth.vaultFor(rec.payVault);
    const id = (rec.redemptionId ??= redemptionIdOf(this.cfg.seqChainLabel, rec.txid, rec.vout));
    if (rec.status === "release_cancelled") {
      await this.reconcileCancelled(rec, vault, id, "release", tag);
    } else if (rec.status === "queued") {
      await this.driveQueued(rec, vault, id, "release", tag);
    } else if (["new", "releasing", "release_paused"].includes(rec.status)) {
      if (await vault.processedRedemptions(id)) {
        this.applySolCctpOutcome(rec, mapping, await this.settledOutcome(vault, id, rec.releaseFromBlock), tag);
      } else if (rec.status === "releasing" && (await this.settleSentTx(rec, tag)) === "wait") {
        return; // a send is still pending; replaced if stuck, never re-sent beside it
      } else {
        const hadPriorEthAttempt = Boolean(
          rec.ethPayoutAttempted ||
            rec.ethTx ||
            rec.releaseFromBlock !== undefined ||
            rec.releaseTxHash ||
            rec.queuedBlock !== undefined ||
            rec.status !== "new"
        );
        if (!hadPriorEthAttempt && !(await this.cctp?.canRelayToSolana(rec.solMint))) {
          delete rec.viaCctp;
          delete rec.payTokenKey;
          delete rec.payVault;
          rec.status = "awaiting_liquidity";
          rec.waiting =
            "Solana treasury liquidity is insufficient and no Solana CCTP receiveMessage relay is available";
          this.state.save();
          this.log(`${tag}: ${rec.waiting}; refusing CCTP burn`);
          return;
        }
        const fin = await this.burnFinality(rec.txid);
        if (!fin.final) {
          rec.finality = fin.reason;
          rec.status = "awaiting_finality";
          this.state.save();
          return;
        }
        const halted = rec.assetId ? this.haltedReason(rec.assetId, "release") : null;
        if (halted) {
          rec.waiting = halted;
          rec.status = "halted";
          this.state.save();
          return;
        }
        rec.ethPayoutAttempted = true;
        rec.status = "releasing";
        rec.releaseFromBlock ??= await this.eth.provider.getBlockNumber();
        this.state.save();
        const ata = ataAddress(rec.solAddress, rec.solMint, TOKEN_PROGRAM);
        const recipient = `0x${Buffer.from(b58decode(ata)).toString("hex")}`;
        const r = await this.payOut(rec, vault, [rec.amountUnits, 5, recipient, id, this.cctpMaxFee(rec.amountUnits)], "releaseCctp");
        if (r.halted) {
          rec.status = "halted";
          this.state.save();
        } else if (r.paid || r.queued) this.applySolCctpOutcome(rec, mapping, r, tag);
        else if (r.revert) await this.parkRevert(rec, r.revert, vault, null, rec.amountUnits, "redemption", tag);
      }
    }
    if (["released", "destroy_pending", "destroying"].includes(rec.status)) {
      await this.destroyRedeemed(rec, mapping, rec.ticker ?? mapping.symbol);
    }
  }

  applySolCctpOutcome(rec, mapping, o, tag) {
    rec.tokenKey = rec.payTokenKey; // the escrow that paid is the Ethereum one
    rec.ethAddress ??= null;
    rec.viaCctp = true;
    rec.destinationDomain = 5;
    this.applyReleaseOutcome(rec, o, tag, mapping);
  }

  /** Destroy the returned amount after a release, so circulating supply
   *  keeps matching what the source chains hold. Used by every leg.
   *
   *  Replay-guarded the way Solana releases are: the signed burn is persisted
   *  BEFORE it is broadcast, so after any interruption the daemon holds the
   *  exact transaction in question. Re-broadcasting that same transaction can
   *  never burn twice (it has one txid), so an interrupted burn finishes on
   *  its own. A fresh burn is built only once the recorded one provably can
   *  never land: a conflicting spend of its inputs is in a block. */
  async destroyRedeemed(rec, mapping, label) {
    return this.burnLock.run(() => this.destroyRedeemedLocked(rec, mapping, label));
  }

  async destroyRedeemedLocked(rec, mapping, label) {
    // Every path here follows a payout: this is the proof that it happened,
    // kept apart from the burn's own state (see payoutEstablished).
    rec.payoutConfirmedAt ??= new Date().toISOString();
    if (rec.destroyTxid) return this.finishDestroy(rec, mapping, label, rec.destroyTxid);
    if (rec.pendingDestroy && !rec.burn) {
      // A burn interrupted by an older daemon that did not record its
      // transaction first: nothing to examine, so a human must.
      rec.status = "destroy_manual";
      this.state.save();
      this.log(`redemption ${rec.key}: destroy was interrupted before its transaction was recorded; parked`);
      return;
    }
    rec.status = "destroying";
    if (!rec.burn) {
      try {
        rec.burn = await this.buildBurn(rec.assetId, rec.sats);
      } catch (e) {
        rec.status = "destroy_pending";
        rec.error = e.message;
        this.state.save();
        this.log(`redemption ${rec.key}: could not build the burn, will retry: ${e.message}`);
        return;
      }
      rec.burn.builtAt = new Date().toISOString();
      this.state.save(); // persisted BEFORE broadcast
    }
    const { txid, hex } = rec.burn;
    // The recorded burn is final only once it is in a block. Until then it is
    // kept, with its signed bytes, and examined every pass: one evicted from
    // the mempool is broadcast again, one displaced by a confirmed conflict is
    // rebuilt, and one still waiting is left to wait. Anything the node cannot
    // say for certain keeps the signed burn: building a second burn while the
    // first can still land is how the same units are destroyed twice.
    let info = { state: "unknown" };
    try {
      info = await this.burnTxInfo(txid);
    } catch {}
    if (info.state === "confirmed") return this.finishDestroy(rec, mapping, label, txid, info);
    if (info.state === "mempool") return this.awaitBurnConfirmation(rec, txid);
    if (info.state === "conflicted") {
      // A conflicting transaction confirmed in its place: this one can never
      // land, so a fresh burn cannot destroy the same units twice.
      return this.rebuildBurn(rec, txid, `burn ${txid} was displaced by a conflicting transaction; rebuilding`);
    }
    // Absent (never broadcast, or evicted before it confirmed), or the node
    // could not say: broadcasting the same signed bytes again is harmless
    // either way, since it is the same transaction.
    try {
      await this.seq.node("sendrawtransaction", { hexstring: hex });
    } catch (e) {
      if (/missing-inputs|missingorspent|bad-txns-inputs/i.test(e.message)) {
        // Its inputs are not spendable by it right now. That proves nothing
        // on its own: they may be spent by a transaction still in the mempool
        // (which can itself be evicted), or belong to a parent the node has
        // not got. Only an input spent in a block settles it.
        const spent = await this.burnInputsSpentInBlock(rec.burn);
        if (spent.spent) {
          return this.rebuildBurn(rec, txid, `recorded burn's input ${spent.input} was spent in a block by another transaction; rebuilding`);
        }
        this.waitOnBurn(rec, `burn ${txid} could not be broadcast (${e.message}), and no conflicting spend is in a block (${spent.why}); kept`);
        return;
      }
      if (!/already in (block ?chain|the mempool)|txn-already-(known|in-mempool)/i.test(e.message)) {
        this.waitOnBurn(rec, `burn ${txid} could not be broadcast: ${e.message}`);
        return;
      }
    }
    // Accepted (or already known). Whether it is visible yet is only
    // reported: it is never abandoned or rebuilt from here, since a
    // transaction the node accepted can still be in some mempool.
    let visible = null;
    try {
      visible = await this.txVisible(txid);
    } catch {}
    if (visible !== true) {
      this.waitOnBurn(rec, `burn ${txid} was broadcast but ${visible === false ? "is not visible on the node yet" : "its visibility could not be checked"}; kept`);
      return;
    }
    rec.burn.broadcastAt ??= new Date().toISOString();
    if (info.state === "absent" && rec.burn.seenAt) {
      rec.burn.rebroadcasts = (rec.burn.rebroadcasts ?? 0) + 1;
      this.log(`redemption ${rec.key}: burn ${txid} had left the mempool unconfirmed; broadcast it again`);
    }
    rec.burn.seenAt ??= new Date().toISOString();
    return this.awaitBurnConfirmation(rec, txid);
  }

  /** Whether any input of a recorded burn is spent in a block (by a
   *  transaction other than the burn, which the caller has just seen is not
   *  in one): { spent, input, why }. An input is spent in a block when its
   *  own transaction is in a block and the node's confirmed UTXO set
   *  (gettxout without the mempool) no longer holds it. An input spent only
   *  in the mempool, one whose parent is not in a block, and any RPC failure
   *  are "not proven". The burn is examined again afterwards, so one that
   *  landed while this looked is never taken for displaced. */
  async burnInputsSpentInBlock(burn) {
    try {
      const decoded = await this.seq.call("decoderawtransaction", { hexstring: burn.hex });
      for (const vin of decoded?.vin ?? []) {
        if (!vin?.txid || vin.vout === undefined) continue;
        const utxo = await this.seq.node("gettxout", { txid: vin.txid, n: vin.vout, include_mempool: false });
        if (utxo) continue;
        let parent = null;
        try {
          parent = await this.seq.call("gettransaction", { txid: vin.txid });
        } catch (e) {
          if (e.code !== -5) throw e;
        }
        if (!(Number(parent?.confirmations ?? 0) > 0)) continue;
        const again = await this.burnTxState(burn.txid);
        if (again === "confirmed" || again === "mempool") return { spent: false, why: `burn ${burn.txid} is ${again}` };
        return { spent: true, input: `${vin.txid}:${vin.vout}`, why: "spent in a block" };
      }
      return { spent: false, why: "every input is unspent in the chain or its parent is not in a block" };
    } catch (e) {
      return { spent: false, why: `inputs could not be checked: ${e.message}` };
    }
  }

  /** Drop a recorded burn that provably can never land and build another. */
  async rebuildBurn(rec, txid, why) {
    await this.seq.call("abandontransaction", { txid }).catch(() => {});
    delete rec.burn;
    delete rec.waiting;
    rec.status = "destroy_pending";
    rec.error = why;
    this.state.save();
    this.log(`redemption ${rec.key}: ${why}`);
  }

  /** A burn that is broadcast and not yet in a block: wait for it. It stays
   *  "destroying", with its transaction kept, so it is examined again next
   *  pass; only one that has not confirmed in `unresolvedHours` is handed to
   *  the operator. */
  awaitBurnConfirmation(rec, txid) {
    rec.burn.seenAt ??= new Date().toISOString();
    const since = Date.parse(rec.burn.broadcastAt ?? rec.burn.seenAt ?? rec.burn.builtAt ?? rec.createdAt);
    const hours = (Date.now() - since) / 3_600_000;
    if (hours > (this.cfg.unresolvedHours ?? 24)) {
      this.waitOnBurn(rec, `burn ${txid} has not confirmed in ${Math.floor(hours)} h`);
      return;
    }
    rec.status = "destroying";
    delete rec.error;
    rec.waiting = `burn ${txid} is broadcast; waiting for it to confirm`;
    this.state.save();
  }

  /** Keep a recorded burn and try it again next tick; only a burn nobody can
   *  settle for `unresolvedHours` becomes a manual case. The user is already
   *  paid either way; this only keeps the supply figures exact, and the
   *  record stays in the paid-not-burned allowance throughout. */
  waitOnBurn(rec, why) {
    rec.status = "destroying";
    rec.error = why;
    const hours = (Date.now() - Date.parse(rec.burn?.builtAt ?? rec.createdAt)) / 3_600_000;
    if (hours > (this.cfg.unresolvedHours ?? 24)) rec.status = "destroy_manual";
    this.state.save();
    this.log(`redemption ${rec.key}: ${why}${rec.status === "destroy_manual" ? "; parked for the operator" : ""}`);
  }

  /** Settle a redemption whose burn is `destroyConfirmations` deep. Called
   *  only once the node has confirmed it (destroyRedeemedLocked). The block it
   *  is in and its depth are recorded, and the signed burn is kept as
   *  `destroyRecovery` until it is final: reverifyBurns re-opens the
   *  redemption with it should the block be reorged away. */
  finishDestroy(rec, mapping, label, txid, info = null) {
    if (rec.status === "done") return;
    this.escrowEpoch = (this.escrowEpoch ?? 0) + 1;
    rec.destroyTxid = txid;
    rec.destroyConfirmedAt ??= new Date().toISOString();
    if (rec.burn?.txid === txid && rec.burn.hex) rec.destroyRecovery = { txid, hex: rec.burn.hex };
    delete rec.burn;
    delete rec.pendingDestroy;
    delete rec.error;
    delete rec.waiting;
    mapping.mintedSats = (BigInt(mapping.mintedSats) - BigInt(rec.sats)).toString();
    rec.status = "done";
    if (info) this.noteBurnDepth(rec, txid, info);
    this.state.save();
    this.log(`redemption ${rec.key}: destroyed ${formatAssetAmount(rec.sats, mapping?.precision)} ${label} in ${txid}`);
  }

  /** Re-drive Solana redemptions across ticks: finality waits, in-flight
   *  releases, and pending destroys (advance + retry in one pass). */
  async advanceSolRedemptions() {
    if (!this.sol) return;
    await this.sol.ensureCluster();
    const s = this.state.data;
    for (const rec of Object.values(s.solRedemptions)) {
      try {
        if (["awaiting_finality", "awaiting_liquidity", "halted"].includes(rec.status)) {
          await this.handleSolRedemption(rec);
        } else if (
          ["new", "releasing", "release_paused", "queued", "released", "destroy_pending", "destroying"].includes(rec.status) ||
          // Only a release paid from a vault can be cancelled there.
          (rec.status === "release_cancelled" && rec.viaCctp)
        ) {
          const mapping = Object.values(s.mappings).find((m) => m.assetId === rec.assetId);
          if (mapping) await this.releaseSolRedemption(rec, mapping);
        }
      } catch (e) {
        this.log(`sol redemption ${rec.key}: advance failed: ${e.message}`);
      }
    }
  }

  // ================= Supervision: halts, deliveries, health =================

  /** Why the asset is halted for `kind` ("mint" or "release"), or null. */
  haltedReason(assetId, kind) {
    const h = this.state.data.halted?.[assetId];
    if (!h) return null;
    return h.scope === "all" || h.scope === kind ? `halted: ${h.reason}` : null;
  }

  /** Stop minting (scope "mint") or everything (scope "all") for an asset
   *  until an operator clears it. Sticky on purpose: an invariant that broke
   *  once is not trusted again because it looks fine a minute later. */
  halt(assetId, scope, reason) {
    const s = this.state.data;
    s.halted ??= {};
    const prev = s.halted[assetId];
    if (prev && (prev.scope === "all" || prev.scope === scope)) return;
    s.halted[assetId] = { scope: prev ? "all" : scope, reason, at: new Date().toISOString() };
    this.state.save();
    this.log(`HALTED ${scope} for ${assetId}: ${reason}`);
  }

  /** Retire a bridged asset: its mapping moves to `retiredMappings`, so
   *  the next deposit of the same token issues a fresh asset instead of
   *  trying to reissue one that no longer exists (an asset issued before a
   *  chain reset, say). The record is kept, with the reason, for the
   *  reserves page and the history. A unified asset cannot be retired this
   *  way: its identity is meant to outlive any one chain. */
  retireMapping(mappingKey, note) {
    const s = this.state.data;
    const m = s.mappings[mappingKey];
    if (!m) throw Object.assign(new Error("no such mapping"), { status: 404 });
    if (m.unified) throw Object.assign(new Error("a unified asset is never retired"), { status: 400 });
    const at = new Date().toISOString();
    s.retiredMappings ??= {};
    s.retiredMappings[`${mappingKey}@${at}`] = { ...m, retired: { note, at } };
    delete s.mappings[mappingKey];
    for (const [k, v] of Object.entries(s.tokenRoutes ?? {})) if (v === mappingKey) delete s.tokenRoutes[k];
    this.state.save();
    this.log(`retired asset ${m.assetId} (${mappingKey}): ${note}`);
    return s.retiredMappings[`${mappingKey}@${at}`];
  }

  unhalt(assetId) {
    const s = this.state.data;
    if (!s.halted?.[assetId]) return false;
    delete s.halted[assetId];
    this.state.save();
    this.log(`halt cleared for ${assetId}`);
    return true;
  }

  holdForHalt(dep, assetId) {
    dep.status = "mint_retry";
    dep.waiting = this.haltedReason(assetId, "mint");
    dep.nextAttemptAt = new Date(Date.now() + 60_000).toISOString();
    this.state.save();
  }

  /** Watch each delivery until it is final under Bitcoin anchoring. A
   *  delivery counts as done once it reaches the mempool, but a Sequentia
   *  reorg can still undo it; one that ends up conflicted must be seen by a
   *  person, not discovered by the user. */
  async watchDeliveries() {
    const s = this.state.data;
    // Only deliveries this watcher saw happen (they carry `deliveredAt`). An
    // older record can predate a chain reset, and its delivery would read as
    // displaced when the chain it landed on simply no longer exists.
    const pending = [...Object.values(s.deposits), ...Object.values(s.solDeposits)].filter(
      (d) => d.status === "minted" && d.steps?.sendTxid && d.deliveredAt && !d.deliveryFinal
    );
    for (const d of pending.slice(0, this.cfg.deliveryWatchBatch ?? 25)) {
      const txid = d.steps.sendTxid;
      let gt;
      try {
        gt = await this.seq.call("gettransaction", { txid });
      } catch {
        continue;
      }
      if (gt.confirmations < 0) {
        d.status = "delivery_reorged";
        d.error = `delivery ${txid} was displaced by a conflicting transaction`;
        this.state.save();
        this.log(`${d.tag ?? `deposit #${d.nonce}`}: ${d.error}`);
        continue;
      }
      const fin = await this.burnFinality(txid);
      if (fin.final) {
        d.deliveryFinal = true;
        d.deliveryFinalAt = new Date().toISOString();
        this.state.save();
      }
    }
  }

  /** Whether a redemption's payout, or the vault's reservation for it, is
   *  established on chain by what the record itself has seen: paid, owed,
   *  queued or cancelled on the vault (PAID_NOT_BURNED), or paid and handed
   *  to the operator because its burn could not be settled. The proof of
   *  payout (`payoutConfirmedAt`) is kept apart from the burn's progress so
   *  a burn parked for the operator never makes a paid redemption look
   *  unpaid. A record parked as destroy_manual before that proof was kept
   *  counts as paid too: that state is only ever entered from the burn, and
   *  the burn only ever follows a payout. */
  payoutEstablished(r) {
    if (r.status === "done" || r.status === "release_discarded") return false;
    if (PAID_NOT_BURNED.has(r.status)) return true;
    if (r.status === "destroy_manual") return true;
    return Boolean(r.payoutConfirmedAt) && !RELEASE_IN_FLIGHT.has(r.status);
  }

  /** Whether a payout sent and not yet seen to land ("releasing") has in
   *  fact been taken on by the chain: the vault's replay guard has its id
   *  (paid, queued, owed or cancelled), or the Solana release is finalized
   *  (the commitment the Solana backing is read at, so the two agree).
   *  False whenever that cannot be read: a payout not shown to have left the
   *  vault is still backed by it. */
  async releaseEstablishedOnChain(r) {
    try {
      if (r.release?.signature && !r.viaCctp) {
        if (typeof this.sol?.signatureStatus !== "function") return false;
        const st = await this.sol.signatureStatus(r.release.signature);
        return Boolean(st && !st.err && st.confirmationStatus === "finalized");
      }
      if (r.redemptionId && typeof this.eth?.vaultFor === "function") {
        return Boolean(await this.eth.vaultFor(r.payVault ?? r.vault).processedRedemptions(r.redemptionId));
      }
    } catch {}
    return false;
  }

  /** What circulating supply of mapping `m` its backing must cover, from the
   *  chain's raw supply. The one definition checkInvariants and /api/por
   *  both judge by:
   *
   *    liabilityAtoms = chainSupplyAtoms - burnOnlyDeductAtoms - paidNotBurnedAtoms
   *
   *  A redemption is paid out before its units are burned. Once the payout,
   *  or the vault's reservation for it, is established on chain, the backing
   *  has left the vault's unreserved balance while the units are still in
   *  the supply (in the bridge's wallet, awaiting the burn), so they are not
   *  a liability: paidNotBurnedAtoms (payoutEstablished, plus a "releasing"
   *  payout the chain already shows). A payout only sent is still backed by
   *  the vault and is not deducted; it is reported as releasingAtoms. Paid
   *  redemptions whose burn is with the operator stay deducted and are
   *  reported again as manualAtoms.
   *
   *  Returns { chainSupplyAtoms, burnOnlyDeductAtoms, paidNotBurnedAtoms,
   *  releasingAtoms, manualAtoms, liabilityAtoms, paid } (BigInts; `paid` is
   *  the set of records deducted). */
  async liabilityOf(m, chainSupplyAtoms, { burnOnlyDeductAtoms = 0n } = {}) {
    const s = this.state.data;
    let paidNotBurned = 0n;
    let releasing = 0n;
    let manual = 0n;
    const paid = new Set();
    for (const r of [...Object.values(s.redemptions ?? {}), ...Object.values(s.solRedemptions ?? {})]) {
      if (r.assetId !== m.assetId || !r.sats) continue;
      let established = this.payoutEstablished(r);
      if (!established && r.status === "releasing") {
        established = await this.releaseEstablishedOnChain(r);
        if (!established) releasing += BigInt(r.sats);
      }
      if (!established) continue;
      paid.add(r);
      paidNotBurned += BigInt(r.sats);
      if (r.status === "destroy_manual") manual += BigInt(r.sats);
    }
    const supply = BigInt(chainSupplyAtoms);
    const deduct = BigInt(burnOnlyDeductAtoms ?? 0n);
    return {
      chainSupplyAtoms: supply,
      burnOnlyDeductAtoms: deduct,
      paidNotBurnedAtoms: paidNotBurned,
      releasingAtoms: releasing,
      manualAtoms: manual,
      liabilityAtoms: supply - deduct - paidNotBurned,
      paid,
    };
  }

  /** The custody pool a source's backing is read from, as a key two
   *  mappings share exactly when they draw on the same funds: on Ethereum
   *  one token across every watched vault (escrowBalance reads them all), on
   *  Solana one mint across the treasury and the wrap addresses. A source
   *  read from its ledger has a pool of its own. */
  backingPoolKey(src, mappingKey) {
    const solLabel = this.cfg.solChainLabel ?? "solana-devnet";
    if (this.cfg.ethChainId !== undefined && String(src.chainId) === String(this.cfg.ethChainId)) {
      const token = src.token === "eth" || src.tokenKey?.endsWith(":eth") ? "eth" : String(src.token).toLowerCase();
      return `${this.cfg.ethChainId}:${token}`;
    }
    if (src.chainId === solLabel && this.sol) return `${solLabel}:${src.token}`;
    return `ledger:${mappingKey}:${src.tokenKey}`;
  }

  /** Check each asset's supply against what backs it, and halt what fails.
   *
   *  Two rules, from the unified-asset standard: the supply the CHAIN reports
   *  may never exceed this daemon's own ledger (anything beyond it was minted
   *  by something other than a verified deposit), and what circulates may
   *  never exceed what the source chains actually hold for it. What
   *  circulates is liabilityOf's figure: the chain's supply less units whose
   *  payout is established on chain and whose burn is still to come (paid
   *  out, owed, queued or cancelled on a vault, or with the operator), never
   *  less a payout merely sent. Backing is read live from the chains, never
   *  from the escrow ledger: the unreserved balance of every watched vault
   *  (Eth.escrowBalance) and, when the Solana leg is configured, what the
   *  treasury and the wrap addresses hold. A source on a chain this daemon
   *  has no connection to falls back to its ledger, and the row says so
   *  (escrowSource "ledger" or "mixed"). A breach halts minting for the
   *  asset; the operator investigates and clears it (admin API).
   *
   *  Assets backed by the same pool (one token across the watched vaults,
   *  one Solana mint) are also judged together, each pool counted once
   *  (aggregatePools): two assets cannot both pass against the same funds.
   *  A short group halts minting for every asset in it.
   *
   *  A backing read that fails is reported and logged, and the rule is not
   *  judged on that pass: an RPC outage is not a shortfall. With
   *  `haltOnUnreadableEscrow` set, a source this daemon cannot read on its
   *  chain is unreadable even if it has a ledger, and an asset whose backing
   *  cannot be read on two passes in a row is halted as well. */
  async checkInvariants() {
    const every = this.cfg.invariantIntervalMs ?? 60_000;
    if (this._lastInvariants && Date.now() - this._lastInvariants < every) return;
    this._lastInvariants = Date.now();
    const s = this.state.data;
    const report = {};
    // Mints broadcast but not yet recorded (in flight, or unresolved) are in
    // the chain's supply before they are in the ledger; allow for them. Only
    // against the ledger: their deposits are already in escrow, so the
    // escrow rule needs no such allowance.
    const pendingMint = {};
    for (const d of [...Object.values(s.deposits), ...Object.values(s.solDeposits)]) {
      const c = d.steps?.mintCandidate;
      if (c && s.mappings[c.mappingKey]) {
        const a = s.mappings[c.mappingKey].assetId;
        pendingMint[a] = (pendingMint[a] ?? 0n) + BigInt(c.sats);
      }
    }
    // A breach must be seen on two consecutive passes before it halts: one
    // read can race a mint whose RPC answer has not been processed yet.
    const seenNow = new Set();
    const breach = (assetId, rule, reason) => {
      const k = `${assetId}:${rule}`;
      seenNow.add(k);
      if (this._suspect?.has(k)) this.halt(assetId, "mint", reason);
      else this.log(`invariant ${rule} failed once for ${assetId} (${reason}); halting if it repeats`);
    };
    // One read of each chain balance per pass, shared by every asset on it.
    const reads = new Map();
    const poolEntries = [];
    for (const [key, m] of Object.entries(s.mappings)) {
      if (m.retired) continue;
      const entry = {
        id: key,
        assetId: m.assetId,
        precision: m.precision ?? 8,
        liabilityAtoms: null,
        extraBackingAtoms: 0n,
        pools: Object.values(sourcesOf(m)).map((src) => ({ key: this.backingPoolKey(src, key), decimals: src.decimals, units: null })),
      };
      poolEntries.push(entry);
      let supply;
      try {
        supply = await this.chainSupplyAtoms(m.assetId);
      } catch (e) {
        report[key] = { error: e.message };
        continue;
      }
      const ledger = BigInt(m.mintedSats ?? "0");
      const row = { chainSupply: supply.toString(), ledger: ledger.toString() };
      if (supply < 0n) {
        row.note = "issuance not visible on this chain";
        report[key] = row;
        continue;
      }
      const rawSupply = supply;
      // Units live under burn-only sweeps are burned when their batch is
      // swept; until then they are supply that no deposit backs. Deducted
      // is the smaller of those and what the operator's rounds minted less
      // what it burned (burnonly.js): every unit issued outside a deposit
      // must be a listed round's, and every unit outside the batches backed.
      let bo = null;
      if (this.issuerOps.has(m.assetId)) {
        try {
          bo = await this.burnOnly(m.assetId);
          if (bo?.hasTransientError) {
            throw new Error(bo.transientError ?? "burn-only tree verification temporarily unavailable");
          }
        } catch (e) {
          report[key] = { error: e.message };
          continue;
        }
      }
      if (bo) {
        supply -= bo.deductAtoms;
        row.underBurnOnlySweeps = bo.liveAtoms.toString();
        row.deducted = bo.deductAtoms.toString();
        row.roundMints = bo.mintedAtoms.toString();
        row.operatorBurns = bo.burnedAtoms.toString();
        if (bo.problems.length) row.burnOnlyProblems = bo.problems;
      }
      const pending = pendingMint[m.assetId] ?? 0n;
      if (supply > ledger + pending) {
        breach(m.assetId, "supply", `chain supply ${supply}${bo ? " outside burn-only batches" : ""} exceeds the ledger ${ledger}`);
      }
      const L = await this.liabilityOf(m, rawSupply, { burnOnlyDeductAtoms: bo?.deductAtoms ?? 0n });
      row.inFlight = L.paidNotBurnedAtoms.toString();
      row.paidNotBurned = L.paidNotBurnedAtoms.toString();
      row.releasing = L.releasingAtoms.toString();
      if (L.manualAtoms > 0n) row.paidNotBurnedManual = L.manualAtoms.toString();
      row.liabilityAtoms = L.liabilityAtoms.toString();
      // Burned on one chain by CCTP and not yet minted on the other: still
      // backing, just in transit, net of Circle's fee. A transfer already
      // received on Ethereum is in the vault's balance and not counted again;
      // whether one was relayed by someone else is asked of the transmitter
      // first, and when that cannot be read the backing is not judged.
      let transit = 0n;
      let transitError = null;
      try {
        await this.cctp?.refreshArrivals?.(m.assetId);
        transit = this.cctp?.inTransit(m.assetId).atoms ?? 0n;
      } catch (e) {
        transitError = e.message;
      }
      row.inTransit = transitError ? null : transit.toString();
      const ledgerSources = Object.values(m.sources ?? {});
      if (ledgerSources.length && ledgerSources.every((src) => src.escrowedUnits !== undefined)) {
        let ledgerEscrow = 0n;
        for (const src of ledgerSources) ledgerEscrow += unitsToAtoms(src.escrowedUnits, src.decimals, m.precision);
        row.ledgerEscrow = ledgerEscrow.toString();
      }
      let backing = null;
      try {
        if (transitError) throw new Error(`CCTP transfers in transit could not be checked: ${transitError}`);
        backing = await this.onChainBacking(m, reads, key);
      } catch (e) {
        row.escrowError = e.message;
        this.log(`invariant escrow for ${m.assetId} not judged this pass: on-chain backing unreadable (${e.message})`);
        if (this.cfg.haltOnUnreadableEscrow) {
          breach(m.assetId, "escrow-unreadable", `on-chain backing could not be read: ${e.message}`);
        }
      }
      if (backing) {
        const escrow = backing.atoms + transit;
        const circulating = L.liabilityAtoms;
        row.escrow = escrow.toString();
        row.escrowSource = backing.provenance;
        row.escrowSources = backing.sources;
        row.circulating = circulating.toString();
        if (circulating > escrow) {
          breach(
            m.assetId,
            "escrow",
            `circulating ${circulating}${bo ? " outside burn-only batches" : ""} exceeds ${backing.provenance === "chain" ? "on-chain unreserved backing" : `backing (${backing.provenance})`} ${escrow}`
          );
        }
        entry.liabilityAtoms = L.liabilityAtoms;
        entry.extraBackingAtoms = transit;
        entry.pools = backing.pools;
      }
      report[key] = row;
    }
    // Assets that share a pool, judged together against it.
    const pools = aggregatePools(poolEntries);
    const byId = new Map(poolEntries.map((e) => [e.id, e]));
    for (const g of pools) {
      const assets = g.ids.map((id) => byId.get(id).assetId);
      for (const id of g.ids) {
        if (report[id] && !report[id].error) report[id].sharedPool = { pools: g.pools, mappings: g.ids, short: g.short };
      }
      if (g.short === null) {
        this.log(`invariant shared-pool for ${g.pools.join(", ")} not judged this pass: an asset on it could not be measured`);
        continue;
      }
      if (!g.short) continue;
      for (const assetId of new Set(assets)) {
        breach(
          assetId,
          "shared-pool",
          `assets ${g.ids.join(", ")} together owe ${g.liability} against ${g.backing} held in ${g.pools.join(", ")} (units of 1e-${g.decimals})`
        );
      }
    }
    this._suspect = seenNow;
    this.invariantReport = { at: new Date().toISOString(), assets: report, pools };
  }

  /** What the source chains actually hold for mapping `m` right now, in
   *  the asset's atoms: { atoms, sources: { tokenKey: { units, from } },
   *  pools: [{ key, units, decimals }], provenance }.
   *
   *  Ethereum: the unreserved balance across every watched vault. Solana: the
   *  treasury plus every wrap address a deposit has funded (a deposit is
   *  minted before it is swept, and is backing either way). A source on a
   *  chain this daemon has no connection to falls back to its escrow ledger,
   *  marked as such, rather than reading as empty; `provenance` is "chain"
   *  when every source was read on its chain, "ledger" when none was, and
   *  "mixed" otherwise. With `haltOnUnreadableEscrow` set there is no such
   *  fallback: a source that cannot be read on its chain is unreadable.
   *  Throws when a chain read fails, so the caller never judges a partial
   *  sum. `reads` memoizes the reads of one pass. */
  async onChainBacking(m, reads = new Map(), mappingKey = m.tokenKey) {
    const memo = (k, fn) => {
      if (!reads.has(k)) reads.set(k, fn());
      return reads.get(k);
    };
    const solLabel = this.cfg.solChainLabel ?? "solana-devnet";
    let atoms = 0n;
    const sources = {};
    const pools = [];
    for (const src of Object.values(sourcesOf(m))) {
      let units;
      let from = "chain";
      if (this.cfg.ethChainId !== undefined && String(src.chainId) === String(this.cfg.ethChainId)) {
        const token = src.token === "eth" || src.tokenKey?.endsWith(":eth") ? "eth" : src.token;
        units = await memo(`eth:${String(token).toLowerCase()}`, () => this.eth.escrowBalance(token));
      } else if (src.chainId === solLabel && this.sol) {
        units = await memo(`sol:${src.token}`, () => this.solBackingUnits(src));
      } else if (src.escrowedUnits !== undefined && !this.cfg.haltOnUnreadableEscrow) {
        units = BigInt(src.escrowedUnits);
        from = "ledger";
      } else if (src.escrowedUnits !== undefined) {
        throw new Error(
          `no connection to ${src.chainId}, where ${src.tokenKey} is escrowed (haltOnUnreadableEscrow does not accept its ledger in place of the chain)`
        );
      } else {
        throw new Error(`no connection to ${src.chainId}, where ${src.tokenKey} is escrowed`);
      }
      atoms += unitsToAtoms(units, src.decimals, m.precision);
      sources[src.tokenKey] = { units: units.toString(), from };
      pools.push({ key: this.backingPoolKey(src, mappingKey), units, decimals: src.decimals });
    }
    const froms = new Set(Object.values(sources).map((x) => x.from));
    const provenance = froms.size > 1 ? "mixed" : froms.has("ledger") ? "ledger" : "chain";
    return { atoms, sources, pools, provenance };
  }

  /** What the Solana leg holds of source `src`, in base units: the treasury
   *  and every wrap address a deposit has funded. An address no longer
   *  watched is not swept or scanned any more, so its balance is read at most
   *  every `invariantIdleIntentMs` (ten minutes by default). */
  async solBackingUnits(src) {
    await this.sol.ensureCluster?.();
    const read = (owner) => this.sol.escrowBalance(owner, src.token, src.tokenProgram ?? null);
    let total = await read(this.sol.treasury.address);
    const intents = this.state.data.solWrapIntents ?? {};
    const idleMs = this.cfg.invariantIdleIntentMs ?? 600_000;
    this._idleIntentReads ??= new Map();
    for (const [address, intent] of Object.entries(intents)) {
      if (!this.solIntentFunded(address)) continue;
      if (this.solIntentWatched(address, intent)) {
        total += await read(address);
        continue;
      }
      const k = `${address}:${src.token}`;
      const hit = this._idleIntentReads.get(k);
      if (hit && Date.now() - hit.at < idleMs) {
        total += hit.units;
        continue;
      }
      const units = await read(address);
      this._idleIntentReads.set(k, { at: Date.now(), units });
      total += units;
    }
    return total;
  }

  /** Balances that stop the bridge when they run out, read at most every
   *  five minutes. */
  async operatingBalances() {
    if (this._balances && Date.now() - this._balances.at < 300_000) return this._balances.value;
    const out = {};
    try {
      out.ethGasWei = (await this.eth.provider.getBalance(this.eth.wallet.address)).toString();
    } catch (e) {
      out.ethGasError = e.message;
    }
    if (this.cfg.seqFeeAsset) {
      try {
        // Asked for by label: the balance map keys a registered asset by its
        // ticker, so looking a hex id up in it reads zero for an asset the
        // wallet holds plenty of.
        const b = await this.seq.call("getbalance", { assetlabel: this.cfg.seqFeeAsset });
        out.seqFeeAsset = String(typeof b === "object" ? b?.[this.cfg.seqFeeAsset] ?? 0 : b);
      } catch (e) {
        out.seqFeeError = e.message;
      }
    }
    if (this.sol) {
      try {
        out.solTreasuryLamports = (await this.sol.balance(this.sol.treasury.address)).toString();
      } catch (e) {
        out.solError = e.message;
      }
    }
    this._balances = { at: Date.now(), value: out };
    return out;
  }

  /** One report of everything an operator needs to know, used by
   *  /api/health and by the alerts. `problems` lists each thing that needs
   *  attention with a stable key, so an alert can be raised and cleared. */
  async health() {
    const s = this.state.data;
    const now = Date.now();
    const problems = [];
    const staleMs = (this.cfg.phaseStaleMinutes ?? 10) * 60_000;
    const started = this.startedAt ?? now;

    const phases = {};
    for (const [name, p] of Object.entries(this.phases)) {
      const since = p.lastOk ?? started;
      phases[name] = {
        lastOk: p.lastOk ? new Date(p.lastOk).toISOString() : null,
        lastError: p.lastError ?? null,
        lastErrorAt: p.lastErrorAt ? new Date(p.lastErrorAt).toISOString() : null,
        consecutiveFailures: p.consecutiveFailures ?? 0,
      };
      if (now - since > staleMs && (p.consecutiveFailures ?? 0) > 0) {
        problems.push({
          key: `phase:${name}`,
          severity: "critical",
          title: `${name} has not succeeded for ${Math.round((now - since) / 60_000)} min`,
          detail: p.lastError ?? "no error recorded",
        });
      }
    }

    if (this.leaves) problems.push(...this.leaves.problems());

    const ATTENTION = new Set([
      "failed_manual",
      "dust_manual",
      "release_failed_manual",
      "refund_failed_manual",
      "destroy_manual",
      "delivery_reorged",
      "release_cancelled",
      "refund_cancelled",
      "release_discarded",
      "refund_discarded",
      "refund_oft_manual",
      "oft_review",
    ]);
    const records = {};
    for (const [group, list] of Object.entries({
      deposits: s.deposits,
      solDeposits: s.solDeposits,
      redemptions: s.redemptions,
      solRedemptions: s.solRedemptions,
    })) {
      const g = (records[group] = {});
      for (const r of Object.values(list ?? {})) {
        const e = (g[r.status] ??= { count: 0, oldest: null });
        e.count++;
        const t = r.unresolvedSince ?? r.createdAt;
        if (t && (!e.oldest || t < e.oldest)) e.oldest = t;
        if (r.retired) e.retired = (e.retired ?? 0) + 1;
      }
      for (const [status, e] of Object.entries(g)) {
        const live = e.count - (e.retired ?? 0);
        if (!live) continue;
        const ageH = e.oldest ? (now - Date.parse(e.oldest)) / 3_600_000 : 0;
        if (ATTENTION.has(status)) {
          problems.push({
            key: `records:${group}:${status}`,
            severity: "warning",
            title: `${live} ${group} record(s) need an operator (${status})`,
            detail: `oldest since ${e.oldest}; admin.js records ${status}`,
          });
        } else if (status === "unresolved" && ageH > 1) {
          problems.push({
            key: `records:${group}:unresolved`,
            severity: "warning",
            title: `${live} ${group} record(s) unresolved for over an hour`,
            detail: `the node has not been able to confirm a transaction since ${e.oldest}`,
          });
        } else if (status === "awaiting_liquidity") {
          problems.push({
            key: `records:${group}:awaiting_liquidity`,
            severity: "warning",
            title: `${live} ${group} redemption(s) waiting for escrow to be rebalanced`,
            detail: `oldest since ${e.oldest}`,
          });
        }
      }
    }

    // Cross-chain work that has stopped moving: a payout to Solana the daemon
    // must relay, a burn from another chain it cannot relay, a queued payout
    // the vault refuses to execute.
    const hoursSince = (t) => (t ? (now - Date.parse(t)) / 3_600_000 : 0);
    for (const [group, list] of [["redemptions", s.redemptions], ["deposits", s.deposits], ["solRedemptions", s.solRedemptions]]) {
      for (const [k, r] of Object.entries(list ?? {})) {
        const o = r.cctpOut;
        if (o && o.domain === 5 && o.stage !== "claimed" && hoursSince(r.releasedAt ?? r.createdAt) > 2) {
          problems.push({ key: `cctpout:${group}:${k}`, severity: "warning", title: `a payout to Solana is not relayed yet (${group} ${k.slice(0, 16)})`, detail: o.error ?? `stage ${o.stage}` });
        }
        if (["queued", "refund_queued"].includes(r.status) && r.waiting && hoursSince(r.executeAfter) > 1) {
          problems.push({ key: `queue:${group}:${k}`, severity: "warning", title: `a queued payout cannot execute (${group} ${k.slice(0, 16)})`, detail: r.waiting });
        }
      }
    }
    for (const [k, r] of Object.entries(s.cctpInbound ?? {})) {
      if (["attesting", "relaying"].includes(r.stage) && r.waiting && hoursSince(r.createdAt) > 2) {
        problems.push({ key: `cctpin:${k}`, severity: "warning", title: `a burn from domain ${r.sourceDomain} is not relayed yet`, detail: r.waiting });
      }
    }
    for (const r of Object.values(s.cctpTransfers ?? {})) {
      if (r.stage === "done") continue;
      const ageH = (now - Date.parse(r.createdAt)) / 3_600_000;
      if (ageH > (this.cfg.cctp?.stuckHours ?? 2)) {
        problems.push({
          key: `cctp:${r.id}`,
          severity: "warning",
          title: `CCTP transfer ${r.id} has been ${r.stage} for ${Math.floor(ageH)} h`,
          detail: r.error ?? `Solana burn ${r.burn?.signature ?? "not sent"}`,
        });
      }
    }
    for (const [assetId, h] of Object.entries(s.halted ?? {})) {
      problems.push({
        key: `halt:${assetId}`,
        severity: "critical",
        title: `asset ${assetId.slice(0, 12)} halted (${h.scope})`,
        detail: h.reason,
      });
    }
    if (this.limiter) {
      for (const [k, m] of Object.entries(s.mappings)) {
        if (m.retired) continue;
        const L = m.limiter;
        if (L?.state?.armed) {
          problems.push({ key: `limiter:brake:${m.assetId}`, severity: "critical", title: `the mint limiter of ${m.contract?.ticker ?? m.symbol} is braked`, detail: "no mint until the cold key lifts the brake" });
        }
        if (L?.recovered) {
          problems.push({ key: `limiter:recovered:${m.assetId}`, severity: "critical", title: `the token of ${m.contract?.ticker ?? m.symbol} was recovered from its mint limiter`, detail: `recovery ${L.recovered.txid}` });
        }
        if (!L?.coin && !L?.recovered) {
          problems.push({
            key: `limiter:none:${m.assetId}`,
            severity: "warning",
            title: `the token of ${m.contract?.ticker ?? m.symbol} is not in a mint limiter`,
            detail: m.limiterHandoverError ?? `deposits of it wait; admin: limiter-move ${k}`,
          });
        }
      }
    }
    for (const miss of this.missingDeposits ?? []) {
      problems.push({ key: `missing:${miss}`, severity: "critical", title: `deposit ${miss} has no record`, detail: "the vault counts it but no log was found" });
    }
    for (const key of this.depositConflicts ?? []) {
      problems.push({ key: `conflict:${key}`, severity: "critical", title: `deposit ${key} reappeared in a different transaction`, detail: "an Ethereum reorg rewrote a deposit already recorded" });
    }
    const oftUnrecognized = Object.values(s.oftUnrecognized ?? {});
    if (oftUnrecognized.length) {
      const sample = oftUnrecognized[0];
      problems.push({
        key: "oft:unrecognized",
        severity: "warning",
        title: `${oftUnrecognized.length} unrecognized OFT arrival(s) are in the vault`,
        detail: `${sample.receiver} from endpoint ${sample.srcEid}, amount ${sample.amount}, tx ${sample.ethTxHash}`,
      });
    }

    const balances = await this.operatingBalances();
    const low = (cond, key, title, detail) => cond && problems.push({ key, severity: "warning", title, detail });
    const minGas = BigInt(this.cfg.minOperatorGasWei ?? "20000000000000000"); // 0.02 ETH
    low(balances.ethGasWei && BigInt(balances.ethGasWei) < minGas, "balance:eth", "operator gas is low", `${balances.ethGasWei} wei`);
    const minFee = Number(this.cfg.minFeeAssetBalance ?? 1);
    low(balances.seqFeeAsset !== undefined && Number(balances.seqFeeAsset) < minFee, "balance:fee", "Sequentia fee asset is low", `${balances.seqFeeAsset}`);
    const minSol = BigInt(this.cfg.minSolTreasuryLamports ?? 50_000_000);
    low(balances.solTreasuryLamports && BigInt(balances.solTreasuryLamports) < minSol, "balance:sol", "Solana treasury is low", `${balances.solTreasuryLamports} lamports`);

    return {
      status: problems.some((p) => p.severity === "critical") ? "failing" : problems.length ? "degraded" : "ok",
      generatedAt: new Date(now).toISOString(),
      startedAt: new Date(started).toISOString(),
      phases,
      records,
      halted: s.halted ?? {},
      oft: {
        unrecognized: (s.oftUnrecognized && Object.keys(s.oftUnrecognized).length) || 0,
        refundManual: records.deposits?.refund_oft_manual?.count ?? 0,
        review: records.deposits?.oft_review?.count ?? 0,
      },
      invariants: this.invariantReport ?? null,
      balances,
      problems,
    };
  }

  /** Whether `address` is a valid Sequentia address, and whether it is a
   *  blinded (confidential) one. Both forms are accepted everywhere; the page
   *  uses this to check an address before any funds move. `unconfidential`
   *  is where a supervised asset is delivered for a blinded address, since
   *  supervised assets are never blinded. */
  async checkSeqAddress(address) {
    const v = await this.seq.node("validateaddress", { address });
    const blinded = Boolean(v.isvalid && v.confidential_key);
    return {
      valid: Boolean(v.isvalid),
      blinded,
      ...(blinded && v.unconfidential ? { unconfidential: v.unconfidential } : {}),
    };
  }

  /** Where a delivery of `mapping`'s asset to `address` goes. A supervised
   *  asset cannot be sent to a blinded output, so a confidential address is
   *  reduced to its unconfidential form: the same script, so the same owner,
   *  with the amount visible on chain as it is for every supervised asset. */
  async deliveryAddress(address, mapping) {
    if (!mapping?.supervision?.supervised) return address;
    const v = await this.seq.node("validateaddress", { address });
    if (!v.isvalid || !v.confidential_key) return address;
    if (!v.unconfidential) throw new Error(`node gave no unconfidential form for ${address}`);
    return v.unconfidential;
  }
}
