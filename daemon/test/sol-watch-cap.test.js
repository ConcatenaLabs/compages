// Solana wrap intents: a short watch for an address that has not been funded,
// and room made by dropping those before a funded one is refused.
// Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Bridge } from "../lib/bridge.js";
import { Sol } from "../lib/sol.js";
import { startApi } from "../lib/api.js";

const HOUR = 3_600_000;
const DAY = 86_400_000;

function bridge(cfg = {}) {
  const sol = new Sol({ solRpcUrl: "http://127.0.0.1:0" }, Buffer.alloc(32, 9));
  const b = Object.create(Bridge.prototype);
  b.cfg = { solMaxWatchedIntents: 1000, solUnfundedWatchHours: 2, solWatchDays: 7, ...cfg };
  b.sol = sol;
  b.log = () => {};
  b.seq = {
    node: async (method, params) => {
      if (method === "validateaddress") return { isvalid: params?.address !== "bad" };
      throw new Error(method);
    },
  };
  b.state = {
    data: { solWrapIntents: {}, solDeposits: {}, deposits: {}, leafIntents: {}, solIntentIndex: 0 },
    saves: 0,
    save() {
      this.saves++;
    },
  };
  return b;
}

/** Seed intent `index` opened `ageMs` ago. `status` records a deposit for it. */
function seed(b, { index, seqAddress, ageMs, status = null }) {
  const address = b.sol.depositKeypair(index).address;
  b.state.data.solWrapIntents[address] = {
    index,
    seqAddress,
    seen: [],
    createdAt: new Date(Date.now() - ageMs).toISOString(),
  };
  if (status) b.state.data.solDeposits[`dep-${index}`] = { address, status };
  b.state.data.solIntentIndex = Math.max(b.state.data.solIntentIndex ?? 0, index + 1);
  return address;
}

test("an unfunded intent expires after solUnfundedWatchHours and a funded one after solWatchDays", () => {
  const b = bridge();
  const fresh = seed(b, { index: 0, seqAddress: "seq-fresh", ageMs: 30 * 60_000 });
  const stale = seed(b, { index: 1, seqAddress: "seq-stale", ageMs: 3 * HOUR });
  const funded = seed(b, { index: 2, seqAddress: "seq-funded", ageMs: 3 * DAY, status: "minted" });
  const fundedOld = seed(b, { index: 3, seqAddress: "seq-old", ageMs: 8 * DAY, status: "minted" });
  const inflight = seed(b, { index: 4, seqAddress: "seq-fly", ageMs: 8 * DAY, status: "minting" });
  assert.equal(b.solIntentWatched(fresh, b.state.data.solWrapIntents[fresh]), true);
  assert.equal(b.solIntentWatched(stale, b.state.data.solWrapIntents[stale]), false);
  assert.equal(b.solIntentFunded(stale), false);
  assert.equal(b.solIntentWatched(funded, b.state.data.solWrapIntents[funded]), true);
  assert.equal(b.solIntentFunded(funded), true);
  assert.equal(b.solIntentWatched(fundedOld, b.state.data.solWrapIntents[fundedOld]), false);
  assert.equal(b.solIntentFunded(fundedOld), true, "a finished deposit still counts as funded");
  assert.equal(b.solIntentWatched(inflight, b.state.data.solWrapIntents[inflight]), true);

  const custom = bridge({ solUnfundedWatchHours: 1, solWatchDays: 3 });
  const hour = seed(custom, { index: 0, seqAddress: "seq-h", ageMs: 90 * 60_000 });
  const recent = seed(custom, { index: 1, seqAddress: "seq-r", ageMs: 30 * 60_000 });
  const within = seed(custom, { index: 2, seqAddress: "seq-w", ageMs: 2 * DAY, status: "minted" });
  const beyond = seed(custom, { index: 3, seqAddress: "seq-b", ageMs: 4 * DAY, status: "dust_manual" });
  assert.equal(custom.solIntentWatched(hour, custom.state.data.solWrapIntents[hour]), false);
  assert.equal(custom.solIntentWatched(recent, custom.state.data.solWrapIntents[recent]), true);
  assert.equal(custom.solIntentWatched(within, custom.state.data.solWrapIntents[within]), true);
  assert.equal(custom.solIntentWatched(beyond, custom.state.data.solWrapIntents[beyond]), false);

  const fallback = bridge({ solUnfundedWatchHours: -1, solWatchDays: "nope" });
  const still = seed(fallback, { index: 0, seqAddress: "seq-s", ageMs: 90 * 60_000 });
  const gone = seed(fallback, { index: 1, seqAddress: "seq-g", ageMs: 3 * HOUR });
  const week = seed(fallback, { index: 2, seqAddress: "seq-w", ageMs: 6 * DAY, status: "failed_manual" });
  assert.equal(fallback.solIntentWatched(still, fallback.state.data.solWrapIntents[still]), true);
  assert.equal(fallback.solIntentWatched(gone, fallback.state.data.solWrapIntents[gone]), false);
  assert.equal(fallback.solIntentWatched(week, fallback.state.data.solWrapIntents[week]), true);

  const zero = bridge({ solUnfundedWatchHours: 0, solWatchDays: 0 });
  const just = seed(zero, { index: 0, seqAddress: "seq-z", ageMs: 1_000 });
  const paid = seed(zero, { index: 1, seqAddress: "seq-p", ageMs: HOUR, status: "minted" });
  const live = seed(zero, { index: 2, seqAddress: "seq-l", ageMs: HOUR, status: "minting" });
  assert.equal(zero.solIntentWatched(just, zero.state.data.solWrapIntents[just]), false);
  assert.equal(zero.solIntentWatched(paid, zero.state.data.solWrapIntents[paid]), false);
  assert.equal(zero.solIntentWatched(live, zero.state.data.solWrapIntents[live]), true);
});

test("a full watch list drops the oldest unfunded intent and keeps a funded one", async () => {
  const b = bridge({ solMaxWatchedIntents: 2 });
  const older = seed(b, { index: 0, seqAddress: "seq-older", ageMs: HOUR });
  const newer = seed(b, { index: 1, seqAddress: "seq-newer", ageMs: 30 * 60_000 });
  const olderAt = b.state.data.solWrapIntents[older].createdAt;
  const newerAt = b.state.data.solWrapIntents[newer].createdAt;

  const created = await b.createSolWrapIntent("seq-new");
  assert.equal(created, b.sol.depositKeypair(2).address);
  assert.equal(b.state.data.solWrapIntents[newer].createdAt, newerAt, "the newer unfunded intent stays");
  assert.notEqual(b.state.data.solWrapIntents[older].createdAt, olderAt);
  assert.equal(b.solIntentWatched(older, b.state.data.solWrapIntents[older]), false);
  assert.equal(b.solIntentWatched(newer, b.state.data.solWrapIntents[newer]), true);
  assert.equal(b.solIntentWatched(created, b.state.data.solWrapIntents[created]), true);
  assert.equal(b.state.data.solIntentIndex, 3);

  const revived = await b.createSolWrapIntent("seq-older");
  assert.equal(revived, older, "the same address comes back");
  assert.equal(b.state.data.solIntentIndex, 3, "revival does not allocate");
  assert.equal(b.solIntentWatched(older, b.state.data.solWrapIntents[older]), true);
});

test("an expired unfunded intent does not occupy a slot", async () => {
  const b = bridge({ solMaxWatchedIntents: 1 });
  const expired = seed(b, { index: 0, seqAddress: "seq-expired", ageMs: 3 * HOUR });
  const at = b.state.data.solWrapIntents[expired].createdAt;
  const created = await b.createSolWrapIntent("seq-new");
  assert.equal(created, b.sol.depositKeypair(1).address);
  assert.equal(b.state.data.solWrapIntents[expired].createdAt, at, "it was not watched, so it was not rewritten");
  assert.equal(b.state.saves, 1);
});

test("a watch list of funded intents refuses a new one and rewrites nothing", async () => {
  const b = bridge({ solMaxWatchedIntents: 2 });
  const a = seed(b, { index: 0, seqAddress: "seq-a", ageMs: 6 * DAY, status: "minted" });
  const c = seed(b, { index: 1, seqAddress: "seq-c", ageMs: HOUR, status: "minting" });
  const atA = b.state.data.solWrapIntents[a].createdAt;
  const atC = b.state.data.solWrapIntents[c].createdAt;
  await assert.rejects(() => b.createSolWrapIntent("seq-new"), (e) => e.busy === true && /too many deposit addresses/.test(e.message));
  assert.equal(b.state.data.solWrapIntents[a].createdAt, atA);
  assert.equal(b.state.data.solWrapIntents[c].createdAt, atC);
  assert.equal(b.state.data.solIntentIndex, 2);
  assert.equal(b.state.saves, 0);
  assert.equal(b.state.data.solWrapIntents[b.sol.depositKeypair(2).address], undefined);
});

test("the oldest unfunded intent is dropped before a funded one, even when the funded one is older", async () => {
  const b = bridge({ solMaxWatchedIntents: 2 });
  const funded = seed(b, { index: 0, seqAddress: "seq-funded", ageMs: 6 * DAY, status: "minted" });
  const unfunded = seed(b, { index: 1, seqAddress: "seq-empty", ageMs: 30 * 60_000 });
  const fundedAt = b.state.data.solWrapIntents[funded].createdAt;
  const created = await b.createSolWrapIntent("seq-new");
  assert.equal(created, b.sol.depositKeypair(2).address);
  assert.equal(b.state.data.solWrapIntents[funded].createdAt, fundedAt);
  assert.equal(b.solIntentWatched(funded, b.state.data.solWrapIntents[funded]), true);
  assert.equal(b.solIntentWatched(unfunded, b.state.data.solWrapIntents[unfunded]), false);
});

test("a slot held by an in-flight deposit is not given away", async () => {
  const b = bridge({ solMaxWatchedIntents: 1 });
  const live = seed(b, { index: 0, seqAddress: "seq-live", ageMs: 8 * DAY, status: "minting" });
  const empty = seed(b, { index: 1, seqAddress: "seq-empty", ageMs: 30 * 60_000 });
  const liveAt = b.state.data.solWrapIntents[live].createdAt;
  await assert.rejects(() => b.createSolWrapIntent("seq-new"), (e) => e.busy === true);
  assert.equal(b.state.data.solWrapIntents[live].createdAt, liveAt);
  assert.equal(b.solIntentWatched(live, b.state.data.solWrapIntents[live]), true);
  assert.equal(b.solIntentWatched(empty, b.state.data.solWrapIntents[empty]), false);
  assert.equal(b.state.saves, 1, "the dropped unfunded intent is saved with the refusal");
  assert.equal(b.state.data.solIntentIndex, 2);
});

test("re-requesting a watched address refreshes it and does not drop another", async () => {
  const b = bridge({ solMaxWatchedIntents: 1 });
  const only = seed(b, { index: 0, seqAddress: "seq-only", ageMs: 30 * 60_000 });
  const again = await b.createSolWrapIntent("seq-only");
  assert.equal(again, only);
  assert.equal(Object.keys(b.state.data.solWrapIntents).length, 1);
  assert.ok(Date.now() - Date.parse(b.state.data.solWrapIntents[only].createdAt) < 5_000);
});

test("an invalid destination and a leaf address are refused before a slot is taken", async () => {
  const b = bridge({ solMaxWatchedIntents: 1 });
  await assert.rejects(() => b.createSolWrapIntent("bad"), (e) => e.badRequest === true);
  b.state.data.leafIntents["seq-leaf"] = { receive: "x" };
  await assert.rejects(() => b.createSolWrapIntent("seq-leaf"), (e) => e.badRequest === true);
  assert.equal(Object.keys(b.state.data.solWrapIntents).length, 0);
  assert.equal(b.state.saves, 0);
});

test("POST /api/sol/wrap returns 503 only when every watched intent is funded", async (t) => {
  const post = (base, seqAddress) =>
    fetch(`${base}/api/sol/wrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seqAddress }),
    });

  const full = bridge({ solMaxWatchedIntents: 1, apiPort: 0, apiHost: "127.0.0.1", intentLimitPerHour: 30 });
  const funded = seed(full, { index: 0, seqAddress: "seq-funded", ageMs: HOUR, status: "minted" });
  const fundedAt = full.state.data.solWrapIntents[funded].createdAt;
  const fullServer = startApi(full.cfg, {}, full.seq, full.state, full, () => {});
  t.after(() => fullServer.close());
  await once(fullServer, "listening");
  const fullBase = `http://127.0.0.1:${fullServer.address().port}`;
  const denied = await post(fullBase, "seq-denied");
  assert.equal(denied.status, 503);
  assert.match((await denied.json()).error, /too many deposit addresses/);
  assert.equal(full.state.data.solWrapIntents[funded].createdAt, fundedAt);

  const room = bridge({ solMaxWatchedIntents: 1, apiPort: 0, apiHost: "127.0.0.1", intentLimitPerHour: 30 });
  const empty = seed(room, { index: 0, seqAddress: "seq-empty", ageMs: 30 * 60_000 });
  const roomServer = startApi(room.cfg, {}, room.seq, room.state, room, () => {});
  t.after(() => roomServer.close());
  await once(roomServer, "listening");
  const roomBase = `http://127.0.0.1:${roomServer.address().port}`;
  const ok = await post(roomBase, "seq-ok");
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.depositAddress, room.sol.depositKeypair(1).address);
  assert.equal(room.solIntentWatched(empty, room.state.data.solWrapIntents[empty]), false);
  const again = await post(roomBase, "seq-empty");
  assert.equal(again.status, 200);
  assert.equal((await again.json()).depositAddress, empty);
  const watchedAfterRevive = Object.entries(room.state.data.solWrapIntents).filter(([addr, it]) =>
    room.solIntentWatched(addr, it)
  );
  assert.equal(watchedAfterRevive.length, 1, "reviving an evicted intent keeps total watched count within cap");
});

test("reviving an evicted intent enforces solMaxWatchedIntents and refuses when all slots are funded", async () => {
  const b = bridge({ solMaxWatchedIntents: 2 });
  const a = seed(b, { index: 0, seqAddress: "seq-a", ageMs: 60 * 60_000 });
  const c = seed(b, { index: 1, seqAddress: "seq-c", ageMs: 30 * 60_000 });
  const d = await b.createSolWrapIntent("seq-d");
  assert.equal(b.solIntentWatched(a, b.state.data.solWrapIntents[a]), false);
  // Reviving a must evict oldest unfunded c so watched stays <= 2.
  const revived = await b.createSolWrapIntent("seq-a");
  assert.equal(revived, a);
  const watched = Object.entries(b.state.data.solWrapIntents).filter(([addr, it]) => b.solIntentWatched(addr, it));
  assert.equal(watched.length, 2);
  assert.equal(b.solIntentWatched(c, b.state.data.solWrapIntents[c]), false);
  assert.equal(b.solIntentWatched(d, b.state.data.solWrapIntents[d]), true);

  // If all watched slots are funded, reviving an evicted unfunded intent fails with busy.
  b.state.data.solDeposits["dep-a"] = { address: a, status: "minted" };
  b.state.data.solDeposits["dep-d"] = { address: d, status: "minted" };
  await assert.rejects(() => b.createSolWrapIntent("seq-c"), (e) => e.busy === true);
  assert.equal(b.solIntentWatched(c, b.state.data.solWrapIntents[c]), false);
});
