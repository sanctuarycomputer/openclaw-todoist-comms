import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createOwnPosts, replyLanded } from "../src/own-posts.js";
import { ALERT_HEADER } from "../src/consumer.js";

const tempDirs = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "commso-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const T0 = 1_785_900_000_000;
const DAY = 24 * 3600_000;
const open = (path, { clock = { t: T0 }, logs = [] } = {}) => createOwnPosts({ path, now: () => clock.t, log: (m) => logs.push(m) });
/** A restart: stores are shared per path in a process, so the file is copied and opened where no store has it. */
const restarted = (path, opts) => {
  const copy = join(tempDir(), "own-posts.json");
  copyFileSync(path, copy);
  return open(copy, opts);
};

test("own posts: an id is on disk when add resolves, and a restart finds every id", async () => {
  const path = join(tempDir(), "own-posts.json");
  const own = open(path);
  assert.equal(own.has("a"), false);
  await own.add("a");
  assert.equal(own.has("a"), true);
  assert.equal(restarted(path).has("a"), true);
  await Promise.all([own.add("b"), own.add("c"), own.add("d")]);
  const again = restarted(path);
  assert.deepEqual(["a", "b", "c", "d", "e"].map((id) => again.has(id)), [true, true, true, true, false]);
  assert.equal(again.readable, true);
  assert.deepEqual(readdirSync(dirname(path)), ["own-posts.json"], "no staged file is left behind");
});

test("own posts: no file yet is an empty list, not an unreadable one, and its folder is made", async () => {
  const logs = [];
  const path = join(tempDir(), "state", "own-posts.json");
  const own = open(path, { logs });
  assert.deepEqual([own.readable, own.has("a"), existsSync(path)], [true, false, false]);
  await own.add("a");
  assert.equal(restarted(path).has("a"), true);
  assert.deepEqual(logs, []);
});

test("own posts: a file that is there but can't be read or understood is not an empty one", async () => {
  const bodies = { "half a file": '{"posts":{"a":17', "a list": "[]", "null": "null", "no posts": "{}", "posts is a list": '{"posts":["a"]}', "posts is an empty list": '{"posts":[]}', "posts is a number": '{"posts":7}', "a time that is text": '{"posts":{"a":"today"}}', "empty": "" };
  for (const [what, body] of Object.entries(bodies)) {
    const path = join(tempDir(), "own-posts.json");
    writeFileSync(path, body);
    const logs = [];
    const own = open(path, { logs });
    assert.equal(own.readable, false, what);
    assert.equal(logs.filter((l) => l.startsWith("the list of the bot's own posts can't be read")).length, 1, what);
    await own.add("new");
    assert.deepEqual([own.readable, own.has("new")], [false, true], `${what}: still unread after a write`);
    assert.equal(restarted(path).has("new"), true, `${what}: new ids are kept`);
  }
  const folder = join(tempDir(), "own-posts.json");
  mkdirSync(folder);
  assert.equal(open(folder).readable, false, "a folder in its place");
});

test("own posts: ids over 7 days old are dropped on the next write", async () => {
  const path = join(tempDir(), "own-posts.json");
  const clock = { t: T0 };
  const own = open(path, { clock });
  await own.add("old");
  clock.t += 1;
  await own.add("week");
  clock.t = T0 + 1 + 7 * DAY;
  await own.add("new");
  assert.deepEqual(["old", "week", "new"].map((id) => restarted(path).has(id)), [false, true, true]);
  assert.equal(own.has("old"), false);
});

test("own posts: a file that can't be written is logged, the id stays in memory, and the next write has it", { skip: process.getuid?.() === 0 && "root writes anywhere" }, async () => {
  const dir = tempDir();
  const path = join(dir, "own-posts.json");
  const logs = [];
  const own = open(path, { logs });
  chmodSync(dir, 0o500);
  try {
    await own.add("a");
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal(own.has("a"), true);
  assert.equal(existsSync(path), false);
  assert.equal(logs.filter((l) => l.startsWith("the list of the bot's own posts can't be saved")).length, 1);
  await own.add("b");
  assert.deepEqual(["a", "b"].map((id) => restarted(path).has(id)), [true, true]);
});

test("own posts: a log that throws, or none, fails no add, and the next write still happens", { skip: process.getuid?.() === 0 && "root writes anywhere" }, async () => {
  for (const log of [() => { throw new Error("no log"); }, undefined]) {
    const dir = tempDir();
    const path = join(dir, "own-posts.json");
    writeFileSync(path, "{");
    const own = createOwnPosts({ path, now: () => T0, log });
    assert.equal(own.readable, false);
    chmodSync(dir, 0o500);
    try {
      await own.add("a");
    } finally {
      chmodSync(dir, 0o700);
    }
    await own.add("b");
    assert.deepEqual(["a", "b"].map((id) => restarted(path).has(id)), [true, true]);
  }
});

test("own posts: each write replaces the file whole, and one that fails leaves nothing behind", async () => {
  const dir = tempDir();
  const path = join(dir, "own-posts.json");
  const own = open(path);
  await own.add("a");
  const reader = openSync(path, "r"); // whoever has the old file open still reads all of it
  await own.add("b");
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(reader, "utf8")).posts), ["a"]);
  closeSync(reader);
  rmSync(path);
  mkdirSync(join(path, "x"), { recursive: true }); // a folder in its place: the rename fails
  await own.add("c");
  assert.deepEqual(readdirSync(dir), ["own-posts.json"]);
});

test("own posts: whoever opens the file without a log or a clock leaves the ones it has", async (t) => {
  const path = join(tempDir(), "own-posts.json");
  const logs = [];
  const own = open(path, { logs });
  await own.add("old");
  assert.equal(createOwnPosts({ path }), own);
  await own.add("new");
  assert.equal(own.has("old"), true, "by the machine's clock it would be over 7 days old, and gone");
  rmSync(dirname(path), { recursive: true });
  writeFileSync(dirname(path), "a file where the folder was");
  t.after(() => rmSync(dirname(path), { force: true }));
  await own.add("unsaved");
  assert.equal(logs.length, 1);
});

test("own posts: one store per file in a process, logging to whoever opened it last", async () => {
  const path = join(tempDir(), "own-posts.json");
  const [first, second] = [[], []];
  const tool = open(path, { logs: first });
  const loop = open(path, { logs: second });
  await Promise.all([tool.add("tool"), loop.add("loop")]);
  assert.deepEqual([tool.has("loop"), loop.has("tool")], [true, true]);
  assert.deepEqual(["tool", "loop"].map((id) => restarted(path).has(id)), [true, true]);
  const other = createOwnPosts({ path: `${dirname(path)}/./own-posts.json`, now: () => T0, log: (m) => second.push(m) });
  assert.equal(other, tool, "another spelling of the path is the same file");
  rmSync(dirname(path), { recursive: true });
  writeFileSync(dirname(path), "a file where the folder was");
  await tool.add("x");
  assert.deepEqual([first.length, second.length], [0, 1]);
  assert.equal(open(join(tempDir(), "own-posts.json")).has("tool"), false, "another path is another store");
});

/** The state files' paths as a new process with this env has them, run from a folder that isn't the plugin's. */
const pathsWith = (env) => {
  const code = `import(${JSON.stringify(new URL("../src/paths.js", import.meta.url).href)}).then((m) => { const p = m.statePaths(); console.log(JSON.stringify([p.cursors, p.queue, p.ownPosts])); })`;
  const { status, stdout, stderr } = spawnSync(process.execPath, ["-e", code], { env, cwd: tempDir(), encoding: "utf8" });
  assert.equal(status, 0, stderr);
  return JSON.parse(stdout);
};

test("own posts: the plugin's list sits in the state folder, beside the queue and the cursors (contract §7)", () => {
  const names = ["cursors.json", "queue.json", "own-posts.json"];
  const beside = names.map((n) => new URL(`../.state/${n}`, import.meta.url).pathname);
  // openclaw runs the plugin from a copy made anew at each boot, so nothing may be kept beside the code there.
  assert.deepEqual(pathsWith({ OPENCLAW_STATE_DIR: "/state" }), names.map((n) => `/state/comms-state/${n}`));
  assert.deepEqual(pathsWith({ OPENCLAW_STATE_DIR: "/x/../state/" }), names.map((n) => `/state/comms-state/${n}`), "normalised");
  assert.deepEqual(pathsWith({}), beside, "off the box");
  assert.deepEqual(pathsWith({ OPENCLAW_STATE_DIR: "" }), beside, "empty is unset");
  const source = readFileSync(new URL("../src/channel.js", import.meta.url), "utf8");
  assert.match(source, /createCursorStore\(paths\.cursors,/);
  assert.match(source, /queuePath: paths\.queue,/);
  assert.match(source, /ownPostsPath: paths\.ownPosts,/);
  assert.match(source, /import \{[^}]*\} from "\.\/paths\.js";/);
});

test("replyLanded: only a bot message after the claim, not recorded, not an alert, and only with a readable list", () => {
  const BOT = 1000001;
  const post = { id: "a", creator: BOT, posted_ts: T0 / 1000 + 1, content: "answer", system_message: null, deleted: false };
  const landed = (posts, { readable = true, claimedAt = T0, recorded = [] } = {}) =>
    replyLanded(posts, { claimedAt, botUserId: String(BOT), ownPosts: { readable, has: (id) => recorded.includes(id) } });
  assert.equal(landed([post]), true);
  assert.equal(landed([{ ...post, creator: 1000003 }, post]), true, "any of them");
  assert.equal(landed([post], { claimedAt: T0 + 999 }), true, "the next second is after the claim, whatever its milliseconds");
  assert.equal(landed([post], { claimedAt: null }), true);
  const not = {
    "no posts": [[]],
    "the owner's": [[{ ...post, creator: 1000003 }]],
    "before the claim": [[{ ...post, posted_ts: T0 / 1000 - 1 }]],
    "the claim's own second, which may be before it": [[{ ...post, posted_ts: T0 / 1000 }], { claimedAt: T0 + 400 }],
    "the claim's own second, on the dot": [[{ ...post, posted_ts: T0 / 1000 }]],
    "no time": [[{ ...post, posted_ts: undefined }]],
    "recorded as not a reply": [[post], { recorded: ["a"] }],
    "an alert nobody recorded": [[{ ...post, content: `${ALERT_HEADER}\nNeeds Hugh: x` }]],
    "a system row": [[{ ...post, system_message: { type: "x" } }]],
    "the list can't be read": [[post], { readable: false }],
  };
  for (const [what, [posts, opts]] of Object.entries(not)) assert.equal(landed(posts, opts), false, what);
});

test("510: replyLanded with the DM's last index at the turn's start goes by obj_index, so clock skew can't fool it", () => {
  const BOT = 1000001;
  const ownPosts = { readable: true, has: () => false };
  const post = (obj_index, posted_ts) => ({ id: `p${obj_index}`, obj_index, creator: BOT, posted_ts, content: "answer", system_message: null, deleted: false });
  const landed = (posts, after) => replyLanded(posts, { claimedAt: T0, after, botUserId: String(BOT), ownPosts });
  // Comms runs a minute ahead of the box: the reply to the message before, posted before the claim, reads as after it.
  assert.equal(landed([post(5, T0 / 1000 + 60)], 5), false, "at or below the index: posted before this turn began");
  // Comms runs a minute behind: this turn's own reply reads as before the claim.
  assert.equal(landed([post(6, T0 / 1000 - 60)], 5), true, "above the index: this turn's");
  assert.equal(landed([{ ...post(6, T0 / 1000 + 1), obj_index: undefined }], 5), false, "a post with no index is not counted");
  assert.equal(landed([{ ...post(6, T0 / 1000 + 1), creator: 1000003 }], 5), false, "the owner's is not");
  assert.equal(replyLanded([post(6, T0 / 1000 + 1)], { claimedAt: T0, after: 5, botUserId: String(BOT), ownPosts: { readable: true, has: () => true } }), false, "a listed one is not");
  // Without an index (a turn that crashed before it was kept, or an item from before 510) the clock rule stands.
  assert.equal(landed([post(5, T0 / 1000 + 60)], undefined), true);
  assert.equal(landed([post(6, T0 / 1000 - 60)], undefined), false);
});
