// The units of an issuer-operated asset live under burn-only sweeps at a
// snapshot's height H (see ../../daemon/lib/burnonly.js for what they are and
// why a reserve check deducts them).
//
// The operator reports what is live now; the snapshot is taken some blocks
// after H. So the units live at H are what the operator lists now and the
// chain shows made at or below H, plus every output of the asset's burn-only
// batches made at or below H and spent in a block after it, found by reading
// those blocks: each such output's spender is recorded, so anyone can check
// that it was spent above H. The operator's mints and burns count when they
// are in blocks at or below H. What is deducted is the smaller of the units
// live at H and those mints less those burns, as everywhere else.

import {
  nodeReader,
  checkBurnOnly,
  verifyBurnOnlyTreeAsync,
  isTreeNotFoundError,
  BURN_SCRIPT,
} from "../../daemon/lib/burnonly.js";

export { operatorClient, Trees, nodeReader } from "../../daemon/lib/burnonly.js";

/** The burn-only batches of `assetId` the operator's rounds made: for each
 *  round it lists a mint of, each of its outputs of the asset whose published
 *  tree reconstructs locally as a burn-only batch matching the on-chain output. */
export async function batchesOf({ assetId, report, trees, reader }) {
  const out = [];
  const seenRounds = new Set();
  const normAsset = String(assetId).toLowerCase();
  for (const m of report?.mints ?? []) {
    const roundId = typeof m?.txid === "string" ? m.txid.toLowerCase() : null;
    if (!roundId || seenRounds.has(roundId)) continue;
    seenRounds.add(roundId);
    const tx = await reader.tx(roundId);
    if (!tx?.inChain) continue;
    for (const o of tx.vout) {
      if (String(o.asset ?? "").toLowerCase() !== normAsset || o.script === BURN_SCRIPT) continue;
      const t = await trees.get(roundId, o.n).catch((err) => {
        if (!isTreeNotFoundError(err)) throw err;
        return null;
      });
      if (!t) continue;
      try {
        const built = await verifyBurnOnlyTreeAsync(t, normAsset, roundId, o.n);
        if (String(o.script ?? "").toLowerCase() === built.top.script_pubkey && o.value === built.top.value) {
          out.push({ round: roundId, vout: o.n, tree: t, built });
        }
      } catch {
        // Unverified tree: never counted as a burn-only batch.
      }
    }
  }
  return out;
}

/** Where output `vout` of `prev` sits in one of `batches`: { kind, round,
 *  level?, index? }, or null when it is in none. */
export async function placeIn(batches, prev, vout, reader) {
  const o = prev.vout[vout];
  const oScript = String(o?.script ?? "").toLowerCase();
  const prevId = String(prev.txid ?? "").toLowerCase();
  for (const b of batches) {
    const levels = b.built.levels;
    if (prevId === b.round && vout === b.vout && oScript === b.built.top.script_pubkey && o.value === b.built.top.value) {
      return { kind: "batch", round: `${b.round}:${b.vout}` };
    }
    for (let l = 0; l < levels.length; l++) {
      const i = levels[l].findIndex((n) => n.script_pubkey === oScript && n.value === o.value);
      if (i >= 0) return { kind: "node", round: `${b.round}:${b.vout}`, level: l, index: i };
    }
  }
  // An entry: made by a transaction that spends a lowest node of a batch, and
  // matching the exact reconstructed entry script and value covered by it.
  for (const i of prev.vin) {
    let script = i.prevoutScript ? String(i.prevoutScript).toLowerCase() : null;
    if (!script && i.txid) script = String((await reader.tx(i.txid))?.vout?.[i.vout]?.script ?? "").toLowerCase() || null;
    if (!script) continue;
    for (const b of batches) {
      for (const lowest of b.built.levels[0] ?? []) {
        if (lowest.script_pubkey !== script) continue;
        for (let idx = lowest.children[0]; idx < lowest.children[1]; idx++) {
          const entry = b.built.entries[idx];
          if (entry && entry.script_pubkey === oScript && entry.value === o.value) {
            return { kind: "entry", round: `${b.round}:${b.vout}`, level: -1, index: idx };
          }
        }
      }
    }
  }
  return null;
}

/**
 * The figures at `height`: { liveAtoms, outputs, deductAtoms, check } where
 * `outputs` lists every output live at H (outpoint, value, kind, round,
 * height, and for one spent since, `spentBy` and `spentAt`), and `check` is
 * checkBurnOnly's result at H (its mints and burns those at or below H).
 *
 *   rpc     (method, params[]) => result, a node with -txindex
 *   report  the operator's issuer_supply answer
 *   trees   a Trees of the operator's published trees
 */
export async function burnOnlyAtHeight({ rpc, assetId, report, trees, height }) {
  const reader = nodeReader(rpc);
  const check = await checkBurnOnly({ assetId, report, trees, reader, atOrBelow: height });
  if (check.hasTransientError) {
    throw new Error(check.transientError ?? "burn-only tree verification temporarily unavailable");
  }
  const outputs = check.outputs.filter((o) => o.ok).map((o) => ({ outpoint: o.outpoint, value: o.value, kind: o.kind, round: o.round, height: o.height }));
  let live = check.liveAtoms;
  const batches = await batchesOf({ assetId, report, trees, reader });
  const tip = await rpc("getblockcount", []);
  const seen = new Set(outputs.map((o) => o.outpoint));
  for (let h = height + 1; h <= tip && batches.length; h++) {
    const block = await rpc("getblock", [await rpc("getblockhash", [h]), 2]);
    for (const t of block.tx ?? []) {
      for (const i of t.vin ?? []) {
        if (!i.txid) continue;
        const prev = await reader.tx(i.txid);
        if (!prev?.inChain || prev.height > height) continue;
        const o = prev.vout[i.vout];
        if (!o || o.asset !== assetId || o.value === null) continue;
        const place = await placeIn(batches, prev, i.vout, reader);
        if (!place) continue;
        const outpoint = `${i.txid}:${i.vout}`;
        if (seen.has(outpoint)) continue;
        seen.add(outpoint);
        outputs.push({ outpoint, value: o.value.toString(), ...place, height: prev.height, spentBy: t.txid, spentAt: h });
        live += o.value;
      }
    }
  }
  const net = check.mintedAtoms - check.burnedAtoms;
  return { liveAtoms: live, outputs, deductAtoms: live < net ? live : net, check };
}
