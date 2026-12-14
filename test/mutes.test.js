import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMuteList, muteFilePath, isLive, peerTarget, RECHECK_MS } from "../src/mutes.js";

// twist-plugin-399: every temp folder this file makes is removed after its tests, pass or fail.
const tempDirs = [];
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  const errors = [];
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      errors.push(err);
    }
  }
  if (errors.length) throw new AggregateError(errors, `twist-plugin-399: ${errors.length} temp folder(s) not removed`);
});

const NOW = Date.parse("2026-11-11T12:00:00Z");
// A peer is 32 lowercase hex characters (contract comms-channel 1.0 §4); P(9) is a short way to write one.
const P = (n) => `0000000000007000a${String(n).padStart(15, "0")}`;

const entry = (over = {}) => ({ kind: "dm", reason: "spend", mutedAt: "2026-11-10T00:00:00Z", until: null, by: "spend-guard", ...over });
function setup(content, { clock = { t: NOW }, neverMute } = {}) {
  const dir = tempDir("twistmute-");
  const path = join(dir, "comms-muted.json");
  if (content !== undefined) writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  const logs = [];
  const mutes = createMuteList({ path, log: (m) => logs.push(m), now: () => clock.t, ...(neverMute ? { neverMute } : {}) });
  return { dir, path, logs, mutes, clock };
}

test("muteFilePath: $OPENCLAW_STATE_DIR/comms-muted.json, or null (nothing muted) without it", () => {
  assert.equal(muteFilePath({ OPENCLAW_STATE_DIR: "/data" }), "/data/comms-muted.json");
  assert.equal(muteFilePath({}), null);
  const mutes = createMuteList({ path: null, log: () => {} });
  assert.equal(mutes.isMuted(`conv:${P(9)}`), false);
});

test("a live entry mutes its conversation or thread; an expired one is ignored", () => {
  const { mutes } = setup({
    version: 1,
    conversations: { [P(9)]: entry(), [P(10)]: entry({ until: "2026-11-11T11:59:00Z" }), [P(11)]: entry({ until: "2026-11-11T13:00:00Z" }) },
    threads: { [P(7)]: entry({ kind: "thread" }) },
  });
  assert.equal(mutes.isMuted(`conv:${P(9)}`), true);
  assert.equal(mutes.isMuted(`conv:${P(10)}`), false, "until in the past = unmuted");
  assert.equal(mutes.isMuted(`conv:${P(11)}`), true);
  assert.equal(mutes.isMuted(`thread:${P(7)}`), true);
  assert.equal(mutes.isMuted(`thread:${P(9)}`), false, "buckets are separate: thread 9 is not conversation 9");
  assert.equal(isLive(entry({ until: "not a date" }), NOW), false, "an unparseable until mutes nothing");
});

test("a mute expires on its own as time passes, without a file change", () => {
  const { mutes, clock } = setup({ version: 1, conversations: { [P(9)]: entry({ until: "2026-11-11T12:05:00Z" }) } });
  assert.equal(mutes.isMuted(`conv:${P(9)}`), true);
  clock.t += 6 * 60_000;
  assert.equal(mutes.isMuted(`conv:${P(9)}`), false);
});

test("missing or corrupt file: nothing muted, logged once (not once per poll)", () => {
  const missing = setup(undefined);
  for (let i = 0; i < 3; i++) { missing.clock.t += RECHECK_MS; assert.equal(missing.mutes.isMuted(`conv:${P(9)}`), false); }
  assert.equal(missing.logs.length, 1);
  assert.match(missing.logs[0], /not present: nothing muted/);

  const corrupt = setup("{ not json");
  for (let i = 0; i < 3; i++) { corrupt.clock.t += RECHECK_MS; assert.equal(corrupt.mutes.isMuted(`conv:${P(9)}`), false); }
  assert.equal(corrupt.logs.length, 1);
  assert.match(corrupt.logs[0], /corrupt \(nothing muted/);

  const wrongShape = setup("[1,2,3]");
  assert.equal(wrongShape.mutes.isMuted(`conv:${P(9)}`), false);
  assert.match(wrongShape.logs[0], /corrupt/);
});

test("the file is re-read when it changes (at most one stat per RECHECK_MS)", () => {
  const { path, mutes, clock } = setup({ version: 1, conversations: {} });
  assert.equal(mutes.isMuted(`conv:${P(9)}`), false);
  writeFileSync(path, JSON.stringify({ version: 1, conversations: { [P(9)]: entry() } }));
  assert.equal(mutes.isMuted(`conv:${P(9)}`), false, "not re-checked inside RECHECK_MS");
  clock.t += RECHECK_MS;
  assert.equal(mutes.isMuted(`conv:${P(9)}`), true);
  // An unmute (until = now) is obeyed the same way.
  writeFileSync(path, JSON.stringify({ version: 1, conversations: { [P(9)]: entry({ until: new Date(clock.t).toISOString() }) } }));
  clock.t += RECHECK_MS;
  assert.equal(mutes.isMuted(`conv:${P(9)}`), false);
});

test("peers passed as neverMute are never muted: the entry is ignored with one warning", () => {
  // 483: there is no built-in list; the config names the protected peers.
  const { mutes, logs } = setup({ version: 1, conversations: { [P(1367817)]: entry() }, threads: { [P(7882650)]: entry() } }, { neverMute: [`conv:${P(1367817)}`, `thread:${P(7882650)}`] });
  assert.equal(mutes.isMuted(`conv:${P(1367817)}`), false);
  assert.equal(mutes.isMuted(`conv:${P(1367817)}`), false);
  assert.equal(mutes.isMuted(`thread:${P(7882650)}`), false);
  const warns = logs.filter((l) => l.startsWith("WARNING"));
  assert.equal(warns.length, 2, "one warning per ignored entry");
  assert.match(warns[0], new RegExp(`ignoring mute of conv:${P(1367817)} `));
  assert.equal(mutes.mute(`conv:${P(1367817)}`, entry()).written, false);
  assert.equal(mutes.isMuted(`conv:${P(1367817)}`), false);
});

test("neverMute is configurable", () => {
  const { mutes } = setup({ version: 1, conversations: { [P(1367817)]: entry(), [P(5)]: entry() } }, { neverMute: [`conv:${P(5)}`] });
  assert.equal(mutes.isMuted(`conv:${P(1367817)}`), true);
  assert.equal(mutes.isMuted(`conv:${P(5)}`), false);
});

test("mute(): merges into the file atomically, keeping every other entry and unknown field", () => {
  const theirs = entry();
  const { path, dir, mutes } = setup({ version: 1, note: "keep me", conversations: { [P(9)]: theirs }, threads: {} });
  const mine = entry({ by: "twist-loop-breaker", until: "2026-11-11T18:00:00Z" });
  assert.deepEqual(mutes.mute(`thread:${P(7)}`, mine), { written: true });
  const file = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(file.conversations[P(9)], theirs);
  assert.deepEqual(file.threads[P(7)], mine);
  assert.equal(file.note, "keep me");
  assert.equal(mutes.isMuted(`thread:${P(7)}`), true);
  assert.deepEqual(readdirSync(dir), ["comms-muted.json"], "no temp file left behind");
});

test("mute(): never rewrites another writer's entry, and never overwrites a corrupt file; the peer is still muted in memory", () => {
  const theirs = entry({ until: "2026-11-11T11:00:00Z" }); // expired, owned by spend-guard
  const owned = setup({ version: 1, conversations: { [P(9)]: theirs } });
  const res = owned.mutes.mute(`conv:${P(9)}`, entry({ by: "twist-loop-breaker", until: "2026-11-11T18:00:00Z" }));
  assert.equal(res.written, false);
  assert.match(res.why, /spend-guard owns that entry/);
  assert.deepEqual(JSON.parse(readFileSync(owned.path, "utf8")).conversations[P(9)], theirs);
  assert.equal(owned.mutes.isMuted(`conv:${P(9)}`), true, "muted in this process anyway");

  const corrupt = setup("{ half-edited");
  const r2 = corrupt.mutes.mute(`conv:${P(9)}`, entry({ by: "twist-loop-breaker", until: "2026-11-11T18:00:00Z" }));
  assert.equal(r2.written, false);
  assert.equal(readFileSync(corrupt.path, "utf8"), "{ half-edited");
  assert.equal(corrupt.mutes.isMuted(`conv:${P(9)}`), true);
});

test("mute(): a written mute lives in the file only, so a person's unmute there wins", () => {
  const { path, mutes, clock } = setup(undefined);
  assert.equal(mutes.mute(`conv:${P(9)}`, entry({ by: "twist-loop-breaker", until: "2026-11-11T18:00:00Z" })).written, true);
  const file = JSON.parse(readFileSync(path, "utf8"));
  file.conversations[P(9)].until = new Date(clock.t).toISOString();
  writeFileSync(path, JSON.stringify(file));
  clock.t += RECHECK_MS;
  assert.equal(mutes.isMuted(`conv:${P(9)}`), false);
});

test("mutes: 482's sample mutes its live peer and not its expired one", () => {
  const sample = readFileSync(new URL("./fixtures/contract/comms-muted.sample.json", import.meta.url), "utf8");
  const { mutes } = setup(sample, { clock: { t: Date.parse("2026-12-11T13:00:00Z") } });
  assert.equal(mutes.isMuted("conv:0000000000007000a0000000000000fc"), true);
  assert.equal(mutes.isMuted("conv:0000000000007000a0000000000000fd"), false);
});

test("peerTarget: 32 lowercase hex characters, and nothing else", () => {
  const hex = "01a26df1bf15742eb486521d76ee92f7";
  assert.deepEqual(peerTarget(`conv:${hex}`), { bucket: "conversations", id: hex });
  assert.deepEqual(peerTarget(`thread:${hex}`), { bucket: "threads", id: hex });
  const others = ["conv:1349360", `conv:${hex.toUpperCase()}`, `conv:${hex.slice(1)}`, `conv:${hex}0`, ` conv:${hex}`, `conv:${"g".repeat(32)}`, `group:${hex}`, hex, "conv:ChyCUp9UYyV81RghCT4za", null];
  for (const other of others) assert.equal(peerTarget(other), null, String(other));
});
