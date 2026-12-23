// Ethereum-side helpers: provider, operator wallet, vault contract, ERC-20
// metadata lookups.

import { ethers } from "ethers";

// Every custom error any deployed vault version can raise, so a revert is
// read by name rather than filed under "something went wrong".
export const VAULT_ERRORS = [
  "error NotOwner()",
  "error NotPendingOwner()",
  "error NotOperator()",
  "error NotGuardianOrOwner()",
  "error NotBurner()",
  "error DepositsArePaused()",
  "error ReleasesArePaused()",
  "error SupplyNotLocked()",
  "error NoStablecoinConfigured()",
  "error BurnFailed()",
  "error ZeroAmount()",
  "error ZeroAddress()",
  "error InvalidRecipient()",
  "error BadSequentiaAddress()",
  "error TokenIsBlocked()",
  "error BelowMinDeposit(uint256 minDeposit)",
  "error DepositCapExceeded(uint256 cap)",
  "error ValueTooLarge()",
  "error DelayTooLong()",
  "error AlreadyReleased()",
  "error NotQueued()",
  "error NotCancelled()",
  "error ReleaseNotReady(uint256 executeAfter)",
  "error InsufficientVaultBalance(address token, uint256 requested, uint256 available)",
  "error InsufficientGasForPayout()",
  "error NothingOwed()",
  "error EtherTransferFailed()",
  "error TokenTransferFailed()",
  "error Reentrancy()",
  "error CctpDisabled()",
  "error CctpMisconfigured()",
  "error CctpBadMessage()",
  "error CctpBadHookData()",
  "error CctpNothingMinted()",
  "error CctpBurnFailed()",
  "error MaxFeeTooHigh()",
];

// The union of what the daemon uses across vault versions. Version 3 adds
// refund(), the release queue, owed payouts and CCTP; calls that only exist
// there are made only after VERSION() says so (see Eth.vaultVersion).
export const VAULT_ABI = [
  ...VAULT_ERRORS,
  "event Deposited(uint256 indexed nonce, address indexed token, address indexed from, uint256 amount, string sequentiaAddress)",
  "event CctpDeposit(uint256 indexed nonce, uint32 indexed sourceDomain, bytes32 sender, bytes32 cctpNonce, uint256 amount)",
  "event Released(bytes32 indexed redemptionId, address indexed token, address indexed to, uint256 amount)",
  "event Refunded(address indexed token, address indexed to, uint256 amount, bytes32 indexed refundId)",
  "event ReleasedViaCctp(bytes32 indexed redemptionId, uint32 indexed destinationDomain, bytes32 mintRecipient, uint256 amount)",
  "event RefundedViaCctp(bytes32 indexed refundId, uint32 indexed destinationDomain, bytes32 mintRecipient, uint256 amount)",
  "event ReleaseQueued(bytes32 indexed redemptionId, address indexed token, address indexed to, uint256 amount, uint256 executeAfter)",
  "event ReleaseCancelled(bytes32 indexed redemptionId, address indexed by)",
  "event ReleaseDeferred(bytes32 indexed redemptionId, address indexed token, address indexed to, uint256 amount)",
  "event RebalancedIn(address indexed token, uint256 amount, uint32 indexed sourceDomain, bytes32 sender)",
  "event Rebalanced(address indexed token, address indexed to, uint256 amount, string destination)",
  "event LockedStablecoinBurned(address indexed token, uint256 amount)",
  "event CctpUnrecognized(uint32 indexed sourceDomain, bytes32 sender, bytes32 cctpNonce, uint256 amount, bytes hookData)",
  "event CctpForwarded(uint32 indexed sourceDomain, bytes32 indexed mintRecipient, bytes32 cctpNonce)",
  "function VERSION() view returns (uint256)",
  "function release(address token, address to, uint256 amount, bytes32 redemptionId)",
  "function refund(address token, address to, uint256 amount, bytes32 refundId)",
  "function releaseViaCctp(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, bytes32 redemptionId, uint256 maxFee)",
  "function refundViaCctp(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, bytes32 refundId, uint256 maxFee)",
  "function executeRelease(bytes32 redemptionId)",
  "function receiveCctp(bytes message, bytes attestation)",
  "function queuedRelease(bytes32) view returns (address token, address to, uint256 amount, uint256 executeAfter, uint8 state, bool isRefund)",
  "function owed(address token, address account) view returns (uint256)",
  "function owedTotal(address token) view returns (uint256)",
  "function queuedTotal(address token) view returns (uint256)",
  "function cancelledTotal(address token) view returns (uint256)",
  "function releasesPaused() view returns (bool)",
  "function releaseDelay() view returns (uint256)",
  "function cctpUsdc() view returns (address)",
  "function processedRedemptions(bytes32) view returns (bool)",
  "function operator() view returns (address)",
  "function depositCount() view returns (uint256)",
];

// CompagesOftReceiver. The vault's Deposited event names the receiver as
// `from`; OftDeposit, in the same transaction, names the source chain and the
// account a return must go back to. OftUnrecognized is an arrival the receiver
// moved into the vault without a deposit the daemon can mint.
export const OFT_RECEIVER_ABI = [
  "event OftDeposit(uint256 indexed nonce, uint32 indexed srcEid, bytes32 sender, bytes32 guid, uint256 amount)",
  "event OftUnrecognized(uint32 indexed srcEid, bytes32 sender, bytes32 guid, uint256 amount, bytes composeMsg)",
  "event RebalancedIn(address indexed token, uint256 amount, uint32 indexed sourceDomain, bytes32 sender)",
];

const ERC20_ABI = [
  "function symbol() view returns (string)",
  "function name() view returns (string)",
  "function decimals() view returns (uint8)",
];

const ERC20_BALANCE_ABI = ["function balanceOf(address) view returns (uint256)"];

// Tokens like MKR return bytes32 instead of string.
const ERC20_BYTES32_ABI = [
  "function symbol() view returns (bytes32)",
  "function name() view returns (bytes32)",
];

export class Eth {
  constructor(cfg, operatorKey) {
    this.cfg = cfg;
    // Bounded like every other outbound call: a provider that stops
    // answering must fail the tick, not hang it.
    const req = new ethers.FetchRequest(cfg.ethRpcUrl);
    req.timeout = cfg.ethRpcTimeoutMs ?? 30_000;
    // One request per HTTP call. ethers batches JSON-RPC calls by default,
    // and a provider that stalls on a batch holding eth_sendRawTransaction
    // (Tenderly's Sepolia gateway does) turns every payout into a timeout
    // while reads keep working, which hides the fault until money must move.
    this.provider = new ethers.JsonRpcProvider(req, cfg.ethChainId, {
      staticNetwork: true,
      batchMaxCount: 1,
    });
    this.wallet = new ethers.Wallet(operatorKey, this.provider);

    // More than one vault can be live at once on the same chain. A stablecoin
    // whose issuer may adopt it needs an escrow that can lock its supply and
    // burn itself at hand-off, and this contract is deliberately not
    // upgradeable, so that capability arrives as a NEW vault. Escrow already
    // sitting in the old one must not be disturbed to get it: moving user
    // funds to gain a feature nobody has used yet would be the riskier half of
    // the trade. So both are watched, and each source names the vault holding
    // its escrow.
    const configured = Array.isArray(cfg.vaults) && cfg.vaults.length
      ? cfg.vaults
      : [{ address: cfg.vaultAddress, deployBlock: cfg.vaultDeployBlock }];
    this.vaults = new Map();
    this.deployBlocks = new Map();
    this._versions = new Map();
    for (const v of configured) {
      if (!v?.address) continue;
      if (v.version !== undefined) this._versions.set(v.address.toLowerCase(), Number(v.version));
      if (v.deployBlock !== undefined) this.deployBlocks.set(v.address.toLowerCase(), v.deployBlock);
      this.vaults.set(v.address.toLowerCase(), new ethers.Contract(v.address, VAULT_ABI, this.wallet));
    }
    this.vaultAddresses = [...this.vaults.keys()];
    this.vault = this.vaults.get(String(cfg.vaultAddress ?? "").toLowerCase()) ?? this.vaults.values().next().value;
  }

  /** The block a watched vault was deployed in, when configured. */
  deployBlockOf(address) {
    return this.deployBlocks.get(String(address).toLowerCase()) ?? null;
  }

  /** The vault contract at `address`, or the primary vault when a record
   *  predates multi-vault support and names none. */
  vaultFor(address) {
    if (!address) return this.vault;
    const v = this.vaults.get(String(address).toLowerCase());
    // A record that names a vault must be paid from that vault. Falling back
    // to another one would read its replay guard ("not paid") and pay twice.
    if (!v) throw new Error(`vault ${address} is not in this daemon's configuration`);
    return v;
  }


  /** The vault's contract version: 3 for a vault with the release queue,
   *  owed payouts and CCTP (it has VERSION()), 1 for an older one, which
   *  has none of those. Asked once per vault. */
  async vaultVersion(vault) {
    this._versions ??= new Map();
    const addr = (await vault.getAddress()).toLowerCase();
    if (!this._versions.has(addr)) {
      let v;
      try {
        v = Number(await vault.VERSION());
      } catch (e) {
        // Only a revert from deployed code means "an older vault without
        // VERSION()". An empty answer (a lagging node) or an outage is no
        // answer at all, and caching it would hide the queue for good.
        if (e.code !== "CALL_EXCEPTION") throw e;
        if ((await this.provider.getCode(addr)) === "0x") throw new Error(`no contract at vault ${addr}`);
        v = 1;
      }
      this._versions.set(addr, v);
    }
    return this._versions.get(addr);
  }


  /** Vault events in a receipt that concern payout id `id`, by name. */
  payoutEvents(vault, receipt, id) {
    const out = {};
    const self = String(vault.target).toLowerCase();
    for (const log of receipt.logs ?? []) {
      if (String(log.address).toLowerCase() !== self) continue;
      let ev;
      try {
        ev = vault.interface.parseLog(log);
      } catch {
        continue;
      }
      if (!ev) continue;
      const evId = ev.args.redemptionId ?? ev.args.refundId;
      if (evId !== undefined && evId !== id) continue;
      out[ev.name] = ev.args;
    }
    return out;
  }

  /** The name of a vault custom error in revert data, or null. */
  revertName(data) {
    if (typeof data !== "string" || data.length < 10) return null;
    try {
      return this.vault.interface.parseError(data)?.name ?? null;
    } catch {
      return null;
    }
  }

  /** Send an operator transaction and wait a bounded time for it to mine.
   *
   *  `record(sent)` is called with { hash, nonce, sentAt, maxFeePerGas,
   *  maxPriorityFeePerGas, to, data, value } as soon as the transaction is
   *  broadcast, so a caller can persist it before waiting. Returns the
   *  receipt, or null if it did not mine within `timeoutMs` (it may still:
   *  the caller re-examines it with sentTxState and, if it is stuck, replaces
   *  it at the same nonce with replaceStuck). A revert found while estimating
   *  gas throws before anything is sent. */
  /** Run `fn` after every earlier operator send has been handed to the
   *  node, so the core and Solana loops never pick the same nonce. */
  sendLock(fn) {
    const run = (this._sendTail ?? Promise.resolve()).then(fn);
    this._sendTail = run.catch(() => {});
    return run;
  }

  async sendAndWait(contract, method, args, record, timeoutMs = this.cfg.ethTxWaitMs ?? 180_000) {
    const tx = await this.sendLock(async () => {
      const populated = await contract[method].populateTransaction(...args);
      const gasLimit = ((await contract[method].estimateGas(...args)) * 12n) / 10n;
      const fee = await this.provider.getFeeData();
      return this.wallet.sendTransaction({
        ...populated,
        gasLimit,
        ...(fee.maxFeePerGas ? { maxFeePerGas: fee.maxFeePerGas, maxPriorityFeePerGas: fee.maxPriorityFeePerGas } : {}),
      });
    });
    const sent = {
      hash: tx.hash,
      nonce: tx.nonce,
      sentAt: new Date().toISOString(),
      to: tx.to,
      data: tx.data,
      value: tx.value.toString(),
      gasLimit: tx.gasLimit.toString(),
      maxFeePerGas: tx.maxFeePerGas?.toString() ?? null,
      maxPriorityFeePerGas: tx.maxPriorityFeePerGas?.toString() ?? null,
    };
    await record(sent);
    return this.waitMined(sent.hash, timeoutMs);
  }

  /** A receipt, or null when nothing mined within `timeoutMs`. */
  async waitMined(hash, timeoutMs) {
    try {
      return await this.provider.waitForTransaction(hash, 1, timeoutMs);
    } catch (e) {
      if (e.code === "TIMEOUT") return null;
      throw e;
    }
  }

  /** Where a transaction we sent stands: "mined" (receipt status 1),
   *  "reverted" (mined, status 0), "pending" (known, not mined), or "dropped"
   *  (the node no longer knows it, and its nonce has been used by nothing,
   *  so it can never mine as sent). "replaced" means another transaction of
   *  ours took that nonce. */
  async sentTxState(sent) {
    const receipt = await this.provider.getTransactionReceipt(sent.hash);
    if (receipt) return receipt.status === 1 ? "mined" : "reverted";
    const tx = await this.provider.getTransaction(sent.hash);
    if (tx) return "pending";
    const mined = await this.provider.getTransactionCount(this.wallet.address, "latest");
    return mined > sent.nonce ? "replaced" : "dropped";
  }

  /** Re-send the same call at the same nonce with fees raised by at least
   *  the 10% the mempool demands (30% here), so a release stuck behind a gas
   *  spike cannot hold up every later operator transaction. Returns the new
   *  `sent` record; the old hash stops being the one to watch. */
  async replaceStuck(sent) {
    const fee = await this.provider.getFeeData();
    const bump = (v, floor) => {
      const raised = (BigInt(v ?? 0) * 13n) / 10n;
      const f = BigInt(floor ?? 0);
      return raised > f ? raised : f;
    };
    const maxFeePerGas = bump(sent.maxFeePerGas, fee.maxFeePerGas);
    const maxPriorityFeePerGas = bump(sent.maxPriorityFeePerGas, fee.maxPriorityFeePerGas);
    const tx = await this.sendLock(() => this.wallet.sendTransaction({
      to: sent.to,
      data: sent.data,
      value: BigInt(sent.value ?? 0),
      nonce: sent.nonce,
      gasLimit: BigInt(sent.gasLimit),
      maxFeePerGas,
      maxPriorityFeePerGas,
    }));
    return {
      ...sent,
      hash: tx.hash,
      sentAt: new Date().toISOString(),
      maxFeePerGas: maxFeePerGas.toString(),
      maxPriorityFeePerGas: maxPriorityFeePerGas.toString(),
      replaces: [...(sent.replaces ?? []), sent.hash],
    };
  }

  /** The block every read of one backing measurement is pinned to, as
   *  `{ blockTag }`, or `{}` when the provider cannot say (a test double
   *  without getBlockNumber). A balance and a reservation read at different
   *  blocks can straddle a queued payout executing: the balance read after
   *  it left beside the reservation read before it was released counts it
   *  twice against backing, and the other way round not at all, which
   *  overstates backing by its amount. */
  async backingSnapshot() {
    if (typeof this.provider?.getBlockNumber !== "function") return {};
    const n = await this.provider.getBlockNumber();
    return Number.isSafeInteger(Number(n)) ? { blockTag: Number(n) } : {};
  }

  /** The ERC-20 contract a balance is read through. */
  erc20For(token) {
    return new ethers.Contract(ethers.getAddress(token), ERC20_BALANCE_ABI, this.provider);
  }

  /** What one vault holds of `token` (ZeroAddress or "eth" for ether), at
   *  `blockTag` when given. */
  async vaultHolding(vault, token, { blockTag } = {}) {
    const addr = await vault.getAddress();
    const at = blockTag === undefined ? [] : [blockTag];
    if (token === "eth" || token === ethers.ZeroAddress) return BigInt(await this.provider.getBalance(addr, ...at));
    return BigInt(await this.erc20For(token).balanceOf(addr, ...(blockTag === undefined ? [] : [{ blockTag }])));
  }

  /** What one vault holds of `token` and how much of it actually backs
   *  circulating supply: { balance, reserved, unreserved, blockTag }.
   *
   *  A version-3 vault sets aside amounts already committed to individual
   *  users whose Sequentia side is settled: payouts owed to a recipient that
   *  refused them (owedTotal), releases waiting in the queue (queuedTotal) and
   *  cancelled releases the owner may still reinstate (cancelledTotal). Those
   *  are not free backing, and counting them as such would hide a shortfall of
   *  exactly their size. An older vault has none of these and reserves
   *  nothing. The unreserved figure never goes below zero.
   *
   *  The balance and the reservations are read at one block: `blockTag` when
   *  the caller pins one (escrowBalance pins one for every vault), otherwise
   *  the block current when this measurement starts. */
  async vaultBacking(vault, token, { blockTag } = {}) {
    const snap = blockTag === undefined ? await this.backingSnapshot() : { blockTag };
    const overrides = snap.blockTag === undefined ? [] : [{ blockTag: snap.blockTag }];
    const native = token === "eth" || token === ethers.ZeroAddress;
    const balance = await this.vaultHolding(vault, native ? "eth" : token, snap);
    let reserved = 0n;
    if ((await this.vaultVersion(vault)) >= 3) {
      const t = native ? ethers.ZeroAddress : ethers.getAddress(token);
      const [owed, queued, cancelled] = await Promise.all([
        vault.owedTotal(t, ...overrides),
        vault.queuedTotal(t, ...overrides),
        vault.cancelledTotal(t, ...overrides),
      ]);
      reserved = BigInt(owed) + BigInt(queued) + BigInt(cancelled);
    }
    return { balance, reserved, unreserved: balance > reserved ? balance - reserved : 0n, blockTag: snap.blockTag ?? null };
  }

  /** How much of `token` is actually escrowed, in that token's base units:
   *  the unreserved balance across every vault this bridge watches.
   *
   *  Read from the chain rather than from the daemon's own escrow counter, for
   *  the same reason circulating supply is read from the Sequentia chain: if
   *  both sides of a proof of reserves come from the operator's bookkeeping, it
   *  proves only that the bookkeeping agrees with itself. It also gives a
   *  figure for assets bridged before that counter existed, which otherwise
   *  can never be reported at all.
   *
   *  Every watched vault counts, not just the one a source names. Escrow left
   *  in a superseded vault is still escrow, and omitting it would understate
   *  backing and read as a shortfall. What each vault has reserved for owed,
   *  queued or cancelled payouts is left out (see vaultBacking), and each
   *  vault is clamped at zero on its own so one vault's reservations can never
   *  eat into another's balance. Every vault is read at the same block, so a
   *  payout or a rebalance between two vaults cannot be seen in both or in
   *  neither. */
  async escrowBalance(token) {
    const snap = await this.backingSnapshot();
    let total = 0n;
    for (const addr of this.vaultAddresses) {
      total += (await this.vaultBacking(this.vaults.get(addr), token, snap)).unreserved;
    }
    return total;
  }

  /** Fetch symbol/name/decimals for a token address; "eth" for ether. */
  async tokenMetadata(token) {
    if (token === "eth" || token === ethers.ZeroAddress) {
      return { symbol: "ETH", name: "Ether", decimals: 18 };
    }
    const addr = ethers.getAddress(token);
    if ((await this.provider.getCode(addr)) === "0x") {
      throw new Error(`no contract at ${addr}`);
    }
    const c = new ethers.Contract(addr, ERC20_ABI, this.provider);
    const decimals = Number(await c.decimals()); // required; throws if absent
    let symbol, name;
    try {
      [symbol, name] = await Promise.all([c.symbol(), c.name()]);
    } catch {
      const b = new ethers.Contract(addr, ERC20_BYTES32_ABI, this.provider);
      try {
        symbol = ethers.decodeBytes32String(await b.symbol());
        name = ethers.decodeBytes32String(await b.name());
      } catch {
        symbol = addr.slice(0, 10);
        name = addr;
      }
    }
    return { symbol: String(symbol), name: String(name), decimals };
  }
}

// ---- amount conversion between source base units and Sequentia atoms ----
//
// A Sequentia amount is an integer count of ATOMS. How many atoms make one
// whole unit is the asset's precision, fixed forever by the issuance's
// nDenomination: an 8-precision asset has 1e8 atoms per unit, a 6-precision
// one 1e6. Converting a source chain's base units to atoms is therefore a
// shift by (assetPrecision - sourceDecimals) decimal places.
//
// When that shift is negative the conversion floors, and flooring loses value:
// a redemption pays out the floored amount while burning the full atom count,
// so the remainder stays locked in escrow forever and escrow quietly exceeds
// circulating supply. Matching an asset's precision to its source decimals
// makes the shift zero, which is why the unified USDC asset is precision 6
// (docs/bridged-usdc-standard.md): 1 atom is exactly
// 1 micro-USDC on Ethereum and on Solana, so neither direction can lose value.

export const DEFAULT_ASSET_PRECISION = 8;

/** Floor-convert source base units to Sequentia atoms of a `precision` asset. */
export function unitsToAtoms(units, decimals, precision = DEFAULT_ASSET_PRECISION) {
  const u = BigInt(units);
  const shift = precision - decimals;
  if (shift >= 0) return u * 10n ** BigInt(shift);
  return u / 10n ** BigInt(-shift);
}

/** Floor-convert Sequentia atoms of a `precision` asset back to base units. */
export function atomsToUnits(atoms, decimals, precision = DEFAULT_ASSET_PRECISION) {
  const a = BigInt(atoms);
  const shift = precision - decimals;
  if (shift >= 0) return a / 10n ** BigInt(shift);
  return a * 10n ** BigInt(-shift);
}

/** Floor-convert token base units to Sequentia sats (an 8-precision asset). */
export function unitsToSats(units, decimals) {
  return unitsToAtoms(units, decimals, DEFAULT_ASSET_PRECISION);
}

/** Floor-convert Sequentia sats back to token base units (8-precision asset). */
export function satsToUnits(sats, decimals) {
  return atomsToUnits(sats, decimals, DEFAULT_ASSET_PRECISION);
}
