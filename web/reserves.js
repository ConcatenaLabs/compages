// The reserves page's wording for one /api/por row, kept apart from the DOM
// so what a reader is told about backing can be tested on its own.
//
// Three figures are distinct and are shown as such: what is on chain (the
// supply the chain reports), what must be backed (liabilityAtoms: that supply
// less burn-only deductions and less redemptions already paid out and
// awaiting their burn), and what is locked. The verdict compares the last two,
// so it is the required backing a reader is shown it against, not the raw
// supply. An asset whose own locked funds cover it can still be short when
// the pool it draws on also backs other assets; that is said in so many
// words, with the pool's own figures, rather than left to read as a
// contradiction.

const isFigure = (v) => v !== null && v !== undefined;

/** Why a reserve could not be verified, in plain words. */
export function plainSupplyError(err) {
  if (/more burned than issued/i.test(err)) {
    return "its issuance is not on the current chain, which happens when an asset was issued before a chain reset";
  }
  return err;
}

/** The shared pool's shortfall in its own units, or null when it is not
 *  short or its figures are missing. */
function poolShortfall(pool) {
  if (!pool || pool.backed !== false || !isFigure(pool.liability) || !isFigure(pool.backing)) return null;
  const short = BigInt(pool.liability) - BigInt(pool.backing);
  return short > 0n ? short : null;
}

/** { verdict, vcls, lines } for one asset's row. `fmt` supplies the page's
 *  number formatting: formatAtoms(atoms, precision) and
 *  formatUnits(units, decimals), each returning null for an unknown figure. */
export function reserveView(a, { formatAtoms, formatUnits }) {
  const precision = a.precision ?? 8;
  const onChain = formatAtoms(a.chainCirculatingAtoms ?? a.chainSupplyAtoms, precision);
  const locked = formatAtoms(a.escrowedAtoms, precision);
  // An asset whose rows carry no liability (SBTC, an older daemon) is judged
  // against what circulates, and is shown that way.
  const hasLiability = a.liabilityAtoms !== undefined;
  const required = hasLiability ? formatAtoms(a.liabilityAtoms, precision) : null;
  const ownCovers =
    isFigure(a.escrowedAtoms) && isFigure(a.liabilityAtoms) && BigInt(a.escrowedAtoms) >= BigInt(a.liabilityAtoms);
  const poolShort = a.sharedPool?.backed === false;

  let verdict;
  let vcls = "";
  if (a.backed === true) {
    verdict = "fully backed";
    vcls = "ok";
  } else if (a.backed === false) {
    vcls = "bad";
    verdict =
      ownCovers && poolShort
        ? "short: its shared pool is short"
        : hasLiability
          ? "short: less is locked than its required backing"
          : "short: less is locked than circulates";
  } else if (a.chainSupplyError) verdict = "cannot be checked";
  else if (a.measurementError) verdict = "cannot be checked right now";
  else verdict = "locked amount not measured";

  const lines = [];
  // The headline when this asset's own funds would do and the pool's do not:
  // the reader is told the pool's total requirement and what it holds.
  if (a.backed === false && ownCovers && poolShort) {
    const p = a.sharedPool;
    const others = Math.max(0, (p.assets?.length ?? 1) - 1);
    const short = poolShortfall(p);
    lines.push(
      `Shared pool short${short === null ? "" : ` by ${formatUnits(short.toString(), p.decimals)}`}: ` +
        `this asset's ${locked} locked covers its own ${required} required backing, but the pool also backs ` +
        `${others} other asset${others === 1 ? "" : "s"}, and together they require ${formatUnits(p.liability, p.decimals)} ` +
        `against ${formatUnits(p.backing, p.decimals)} locked in it.`
    );
  }
  lines.push(
    [
      onChain === null ? "amount on chain unknown" : `${onChain} on chain`,
      hasLiability ? (required === null ? "required backing unknown" : `${required} required backing`) : null,
      locked === null ? "locked amount not measured" : `${locked} locked`,
    ]
      .filter(Boolean)
      .join(" · ")
  );
  if (a.backed === null && a.chainSupplyError) lines.push(`Cannot be checked: ${plainSupplyError(a.chainSupplyError)}.`);
  if (a.backed === null && a.measurementError) lines.push(`Cannot be checked right now: ${a.measurementError}.`);
  if (Array.isArray(a.sources) && a.sources.length) {
    const per = a.sources.map((s) => {
      const where = s.chainName ?? `chain ${s.chainId}`;
      if (s.escrowError) return `${where}: unreadable (${s.escrowError})`;
      if (!isFigure(s.escrowedUnits)) return `${where}: not measured`;
      // A rate-limited refresh keeps the last good figure; say how old it is.
      const age = s.stale && s.readAt ? ` as of ${s.readAt.replace("T", " ").slice(0, 16)} UTC` : "";
      return `${where} ${formatUnits(s.escrowedUnits, s.decimals ?? 8)}${age}`;
    });
    lines.push(`Locked on ${per.join(", ")}.`);
  }
  // Minted but still with the issuer is inventory, not anyone's claim.
  if (a.issuerHeldAtoms && a.issuedAtoms) {
    lines.push(
      `${formatAtoms(a.issuedAtoms, precision)} minted, of which ${formatAtoms(a.issuerHeldAtoms, precision)} is still held by the bridge and issued to nobody.`
    );
  }
  // Returned for a peg-out and not yet paid in BTC: still owed, so still
  // in circulation.
  if (a.earmarkedPegoutAtoms && BigInt(a.earmarkedPegoutAtoms) > 0n) {
    lines.push(`${formatAtoms(a.earmarkedPegoutAtoms, precision)} more is held for peg-outs awaiting their BTC, and counts as circulating.`);
  }
  // Paid out to redeemers (or set aside for them on a vault) and not yet
  // burned: still on chain, no longer the locked funds' to cover.
  if (a.paidNotBurnedAtoms && BigInt(a.paidNotBurnedAtoms) > 0n && isFigure(a.liabilityAtoms)) {
    lines.push(
      `${formatAtoms(a.paidNotBurnedAtoms, precision)} of what is on chain is already paid out to redeemers and awaits its burn, ` +
        `so the required backing is ${required}.`
    );
  }
  // Locked funds another asset draws on too, judged together (the headline
  // above already says it when this asset's own funds would do).
  if (poolShort && !(a.backed === false && ownCovers)) {
    const others = Math.max(0, (a.sharedPool.assets?.length ?? 1) - 1);
    lines.push(`Its locked funds also back ${others} other asset(s), and together they require more than is locked.`);
  }
  if (a.custody) lines.push(`Reserve held as ${a.custody}.`);
  return { verdict, vcls, lines };
}
