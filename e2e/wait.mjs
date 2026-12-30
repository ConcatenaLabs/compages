import { setTimeout as sleep } from "node:timers/promises";

// Keep polling at the cadence the condition needs, even on a slow runner.
export async function waitFor(desc, probe, { every = 1000, timeout = 600_000 } = {}) {
  const deadline = Date.now() + timeout;
  let last = "pending";
  const seen = (value) => {
    last = JSON.stringify(value) ?? "missing";
    if (last.length > 1000) last = last.slice(0, 300) + " … " + last.slice(-680);
    return value;
  };
  for (;;) {
    let error;
    try {
      const result = await probe(seen);
      if (result) return result;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new Error(`timeout waiting for ${desc} (last seen: ${last}${error !== undefined ? `; last error: ${error}` : ""})`);
    }
    await sleep(Math.min(every, left));
  }
}

export function findDeposit(deposits, hash, seen) {
  const deposit = Object.values(deposits).find((d) => d.ethTxHash?.toLowerCase() === hash.toLowerCase());
  seen?.({
    hash,
    status: deposit?.status ?? "unseen",
    waiting: deposit?.waiting,
    error: deposit?.error,
    board: deposit?.steps?.leafBoard,
    paid: deposit?.leaf?.paid,
  });
  return deposit;
}
