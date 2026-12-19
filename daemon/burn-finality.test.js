import assert from "node:assert/strict";
import test from "node:test";
import { Bridge } from "./lib/bridge.js";

const standing = {
  poscertified: false, posfinal: true, anchorstatus: "standing",
  unresolvedconflict: false, chain_operational: true, anchordepth: 3,
};

async function check(header, anchor = { anchorstatus: "ok", anchorheight: 103 }, cfg = {}) {
  const bridge = Object.create(Bridge.prototype);
  bridge.cfg = { btcAnchorConfirmations: 3, ...cfg };
  bridge.seq = {
    node: async () => {
      if (anchor instanceof Error) throw anchor;
      return anchor;
    },
    call: async (method) => method === "gettransaction"
      ? { blockhash: "burn", confirmations: 10 }
      : { anchorheight: 100, ...header },
  };
  return (await bridge.burnFinality("tx")).final;
}

test("legacy burns keep certification and anchor-only behavior", async () => {
  assert.equal(await check({}), true);
  assert.equal(await check({ poscertified: true, posfinal: null }), true);
  assert.equal(await check({ poscertified: false }), false);
});

test("explicit finality supersedes certification", async () => {
  assert.equal(await check(standing), true);
  assert.equal(await check({ ...standing, posfinal: false }), false);
});

for (const [field, bad] of Object.entries({
  posfinal: false, anchorstatus: "undecided", chain_operational: false, unresolvedconflict: true,
})) {
  test("burn requires " + field, async () => {
    for (const value of [bad, "true", ...(field === "posfinal" ? [] : [null, undefined])]) {
      assert.equal(await check({ ...standing, poscertified: true, [field]: value }), false);
    }
  });
}

test("both depth measures and live anchor health gate release", async () => {
  assert.equal(await check({ ...standing, anchordepth: 2 }), false);
  assert.equal(await check({ ...standing, anchorheight: 101 }), false);
  assert.equal(await check(standing, { anchorstatus: "standing", anchorheight: 103 }), false);
  assert.equal(await check(standing, null), false);
});

test("explicit finality requires positive integer anchor depth even at threshold zero", async () => {
  const cfg = { btcAnchorConfirmations: 0 };
  const anchor = { anchorstatus: "ok", anchorheight: 100 };
  for (const anchordepth of [undefined, null, 0, -1, "1", true, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(await check({ ...standing, anchordepth }, anchor, cfg), false, String(anchordepth));
  }
  for (const anchordepth of [1, 2]) {
    assert.equal(await check({ ...standing, anchordepth }, anchor, cfg), true);
  }
});

test("unanchored fallback cannot bypass explicit finality", async () => {
  const cfg = { allowUnanchoredFinality: true, seqConfirmations: 1 };
  for (const anchor of [null, { validateanchor: false }, new Error("unavailable")]) {
    assert.equal(await check(standing, anchor, cfg), false);
    assert.equal(await check({}, anchor, cfg), true);
  }
});
