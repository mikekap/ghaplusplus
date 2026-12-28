const assert = require("node:assert/strict");
const test = require("node:test");
const esbuild = require("esbuild");

async function loadFollowModule() {
  const result = await esbuild.build({
    entryPoints: [`${__dirname}/../src/app/follow.ts`],
    bundle: true,
    format: "cjs",
    target: "es2022",
    write: false,
  });
  const mod = { exports: {} };
  const fn = new Function("module", "exports", result.outputFiles[0].text);
  fn(mod, mod.exports);
  return mod.exports;
}

const followReady = loadFollowModule();

test("computeFollowScrollY lets short steps grow without scrolling and pins tall steps at 10% margin", async () => {
  const follow = await followReady;
  assert.equal(follow.followAnchorY(900), 810);

  // Short step near top of viewport: target is 0 (do not scroll).
  assert.equal(follow.computeFollowScrollY(400, 0, 900), 0);
  assert.equal(follow.computeFollowScrollY(810, 0, 900), 0);

  // Step grows past the 810px anchor: scrolls just enough to keep bottom at 810px.
  assert.equal(follow.computeFollowScrollY(828, 0, 900), 18);
  assert.equal(follow.computeFollowScrollY(828, 500, 900), 518);
});

test("shouldReengageFollow only triggers when scrolling down into the active step bottom zone", async () => {
  const follow = await followReady;

  // Scrolling upward never re-engages, even when bottom edge is visible.
  assert.equal(follow.shouldReengageFollow(810, 500, 900, -18), false);
  assert.equal(follow.shouldReengageFollow(880, 500, 900, 0), false);

  // Short step at scrollY=0 (targetY=0) does not trigger re-engage.
  assert.equal(follow.shouldReengageFollow(760, 0, 900, 20), false);

  // Scrolling downward when bottom edge is still far below viewport does not re-engage yet.
  assert.equal(follow.shouldReengageFollow(1200, 500, 900, 100), false);

  // Scrolling downward into the bottom zone re-engages (both at 10% anchor and clamped viewport bottom).
  assert.equal(follow.shouldReengageFollow(900, 500, 900, 40), true);
  assert.equal(follow.shouldReengageFollow(810, 500, 900, 40), true);

  // Scrolling way past the active step (bottom edge high up in viewport) does NOT yank user back.
  assert.equal(follow.shouldReengageFollow(200, 1500, 900, 40), false);
});

test("isUpwardScrollKey detects upward scroll keys without false positives", async () => {
  const follow = await followReady;
  assert.equal(follow.isUpwardScrollKey({ key: "ArrowUp", shiftKey: false }), true);
  assert.equal(follow.isUpwardScrollKey({ key: "PageUp", shiftKey: false }), true);
  assert.equal(follow.isUpwardScrollKey({ key: "Home", shiftKey: false }), true);
  assert.equal(follow.isUpwardScrollKey({ key: " ", shiftKey: true }), true);
  assert.equal(follow.isUpwardScrollKey({ key: " ", shiftKey: false }), false);
  assert.equal(follow.isUpwardScrollKey({ key: "ArrowDown", shiftKey: false }), false);
  assert.equal(follow.isUpwardScrollKey({ key: "PageDown", shiftKey: false }), false);
});
