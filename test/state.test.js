// test/state.test.js — cursor store durability. The cursor is "only" a refetch bound, but
// a corrupt file that throws on load boot-loops the account, and a torn write can hand the
// producer a cursor that never existed.
import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCursorStore } from "../src/state.js";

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

const T0 = 1_785_900_000_000;
const freshPath = () => join(tempDir("twists-"), "cursors.json");

test("corrupt cursor file is quarantined, not fatal: store loads empty and stays usable", async () => {
  const path = freshPath();
  writeFileSync(path, '{"threads": {"7": 4'); // half-written before a hard crash
  const logs = [];
  const store = createCursorStore(path, { log: (m) => logs.push(m) });

  await store.load(T0); // must NOT throw — a throw here boot-loops the account forever

  assert.equal(store.isFirstSight("threads", 7), true); // started empty
  assert.equal(existsSync(`${path}.corrupt-${T0}`), true);
  assert.equal(existsSync(path), false); // moved aside, not left to poison the next load
  assert.match(logs.join("\n"), /corrupt/i);

  // still writable afterwards
  await store.setCursor("threads", 7, 12);
  assert.equal(store.getCursor("threads", 7), 12);
});

test("valid-JSON-but-wrong-shape cursor file is also quarantined", async () => {
  const path = freshPath();
  writeFileSync(path, "[1,2,3]");
  const store = createCursorStore(path);
  await store.load(T0);
  assert.equal(store.isFirstSight("conversations", 9), true);
  assert.equal(existsSync(`${path}.corrupt-${T0}`), true);
});

test("persist/load round-trip: cursors survive a restart and the file is valid JSON at rest", async () => {
  const path = freshPath();
  const store = createCursorStore(path);
  await store.load(T0);
  await store.setCursor("threads", 7, 810);
  await store.setCursor("conversations", 9, 3);
  await store.setCursor("threads", 7, 800); // lower value never regresses the cursor
  JSON.parse(readFileSync(path, "utf8")); // atomic rename ⇒ never a partial file at rest

  const reloaded = createCursorStore(path);
  await reloaded.load(T0);
  assert.equal(reloaded.getCursor("threads", 7), 810);
  assert.equal(reloaded.getCursor("conversations", 9), 3);
  assert.equal(reloaded.isFirstSight("threads", 7), false);
  assert.equal(reloaded.isFirstSight("threads", 8), true);
});

test("a missing cursor file is not an error (fresh install)", async () => {
  const store = createCursorStore(freshPath());
  await store.load(T0);
  assert.equal(store.isFirstSight("threads", 1), true);
  assert.equal(store.getCursor("threads", 1), -Infinity);
});

test("a cursor that is not an integer from -1 up reads as bad, not as first sight, and is never written over", async () => {
  for (const bad of ["x", "3", 1.5, null, -2, true, [3]]) {
    const path = freshPath();
    writeFileSync(path, JSON.stringify({ threads: {}, conversations: { a: bad, b: -1, c: 0 } }));
    const store = createCursorStore(path);
    await store.load(T0);
    assert.equal(store.isFirstSight("conversations", "a"), false, JSON.stringify(bad));
    assert.equal(store.getCursor("conversations", "a"), "bad", JSON.stringify(bad));
    assert.deepEqual([store.getCursor("conversations", "b"), store.getCursor("conversations", "c")], [-1, 0]);
    await store.setCursor("conversations", "a", 99);
    await store.setCursor("conversations", "c", 1);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).conversations, { a: bad, b: -1, c: 1 });
  }
});

test("setCursor says whether it moved the cursor, and a write that fails leaves it where it was", async () => {
  const dir = tempDir("commsc-");
  const path = join(dir, "state", "cursors.json");
  const store = createCursorStore(path);
  await store.load();
  assert.equal(await store.setCursor("conversations", "p", 3), true);
  assert.equal(await store.setCursor("conversations", "p", 3), false);
  assert.equal(await store.setCursor("conversations", "p", 2), false);
  assert.equal(await store.setCursor("conversations", "p", -Infinity), false);
  rmSync(path);
  mkdirSync(join(path, "x"), { recursive: true });
  await assert.rejects(store.setCursor("conversations", "p", 4));
  await assert.rejects(store.setCursor("conversations", "new", 4));
  assert.deepEqual([store.getCursor("conversations", "p"), store.isFirstSight("conversations", "new")], [3, true]);
  rmSync(path, { recursive: true });
  assert.equal(await store.setCursor("conversations", "p", 4), true);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).conversations, { p: 4 });
});

test("setCursor: three at once on one cursor go one after another; one that fails fails those behind it", async () => {
  const path = join(tempDir("commsc-"), "cursors.json");
  const store = createCursorStore(path);
  await store.load();
  const first = store.setCursor("conversations", "p", 3);
  first.then(() => { rmSync(path); mkdirSync(join(path, "x"), { recursive: true }); }); // every later write fails
  const all = await Promise.allSettled([first, store.setCursor("conversations", "p", 4), store.setCursor("conversations", "p", 5)]);
  assert.deepEqual(all.map((r) => r.status), ["fulfilled", "rejected", "rejected"]);
  assert.equal(store.getCursor("conversations", "p"), 3);
});

test("510: a cursors file whose conversations field is not a plain object is treated as empty, with one log line, and saves work", async () => {
  for (const conversations of ["x", 5, [3], true]) {
    const path = freshPath();
    writeFileSync(path, JSON.stringify({ threads: {}, conversations }));
    const logs = [];
    const store = createCursorStore(path, { log: (m) => logs.push(m) });
    await store.load(T0);
    assert.equal(logs.length, 1, JSON.stringify(conversations));
    assert.match(logs[0], /conversations/);
    assert.equal(store.isFirstSight("conversations", "p"), true);
    assert.equal(await store.setCursor("conversations", "p", 3), true);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).conversations, { p: 3 });
    // A restart reads what was saved.
    const again = createCursorStore(path);
    await again.load(T0 + 1);
    assert.equal(again.getCursor("conversations", "p"), 3);
  }
});

test("510: a missing or null conversations field is still an empty one, with no log line", async () => {
  for (const body of [{ threads: {} }, { threads: {}, conversations: null }]) {
    const path = freshPath();
    writeFileSync(path, JSON.stringify(body));
    const logs = [];
    const store = createCursorStore(path, { log: (m) => logs.push(m) });
    await store.load(T0);
    assert.deepEqual(logs, []);
    assert.equal(await store.setCursor("conversations", "p", 3), true);
  }
});

test("510: resetCursor moves a cursor down only, only to an integer from -1 up, and never a bad one", async () => {
  const path = freshPath();
  const store = createCursorStore(path);
  await store.load(T0);
  await store.setCursor("conversations", "p", 5);
  // Up or level would skip a message never queued; a value that is no cursor would be saved as one.
  for (const to of [6, 5, undefined, null, "3", 1.5, -2, NaN]) {
    assert.equal(await store.resetCursor("conversations", "p", to), false, String(to));
    assert.equal(store.getCursor("conversations", "p"), 5, String(to));
  }
  assert.equal(await store.resetCursor("conversations", "q", 0), false, "no cursor yet: nothing to set back");
  assert.equal(await store.resetCursor("conversations", "p", -1), true);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).conversations, { p: -1 });
  // A bad cursor in the file is a person's to fix.
  const bad = freshPath();
  writeFileSync(bad, JSON.stringify({ threads: {}, conversations: { p: "x" } }));
  const held = createCursorStore(bad);
  await held.load(T0);
  assert.equal(await held.resetCursor("conversations", "p", 0), false);
  assert.equal(JSON.parse(readFileSync(bad, "utf8")).conversations.p, "x");
});

test("C24 (555): a threads field that is not a plain object reads as empty with one log line; conversations kept, a thread cursor saved", async () => {
  for (const threads of ["x", [3], 5]) {
    const path = freshPath();
    writeFileSync(path, JSON.stringify({ conversations: { p: 3 }, threads }));
    const logs = [];
    const store = createCursorStore(path, { log: (m) => logs.push(m) });
    await store.load(T0);
    assert.equal(logs.length, 1, JSON.stringify(threads));
    assert.match(logs[0], /threads/);
    assert.equal(existsSync(`${path}.corrupt-${T0}`), false, "the file is not quarantined");
    assert.equal(store.getCursor("conversations", "p"), 3);
    assert.equal(store.isFirstSight("threads", "t"), true);
    assert.equal(await store.setCursor("threads", "t", 4), true);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { threads: { t: 4 }, conversations: { p: 3 } });
  }
});
