import test, { after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createOwnPosts } from "../src/own-posts.js";
import { CURSORS_FILE, OWN_POSTS_FILE, QUEUE_FILE } from "../src/paths.js";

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

test("own posts: one store per file in a process, logging to whoever opened it last", async () => {
  const path = join(tempDir(), "own-posts.json");
  const [first, second] = [[], []];
  const tool = open(path, { logs: first });
  const loop = open(path, { logs: second });
  await Promise.all([tool.add("tool"), loop.add("loop")]);
  assert.deepEqual([tool.has("loop"), loop.has("tool")], [true, true]);
  assert.deepEqual(["tool", "loop"].map((id) => restarted(path).has(id)), [true, true]);
  rmSync(dirname(path), { recursive: true });
  writeFileSync(dirname(path), "a file where the folder was");
  await tool.add("x");
  assert.deepEqual([first.length, second.length], [0, 1]);
  assert.equal(open(join(tempDir(), "own-posts.json")).has("tool"), false, "another path is another store");
});

test("own posts: the plugin's list sits in the state folder, beside the queue and the cursors (contract §7)", () => {
  assert.deepEqual([QUEUE_FILE, CURSORS_FILE, OWN_POSTS_FILE].map((p) => p.slice(p.lastIndexOf("/.state/"))), ["/.state/queue.json", "/.state/cursors.json", "/.state/own-posts.json"]);
  assert.equal(dirname(OWN_POSTS_FILE), dirname(QUEUE_FILE));
  assert.equal(dirname(CURSORS_FILE), dirname(QUEUE_FILE));
  assert.equal(dirname(dirname(QUEUE_FILE)), new URL("..", import.meta.url).pathname.replace(/\/$/, ""));
  const source = readFileSync(new URL("../src/channel.js", import.meta.url), "utf8");
  assert.match(source, /createCursorStore\(CURSORS_FILE,/);
  assert.match(source, /queuePath: QUEUE_FILE,/);
  assert.match(source, /import \{[^}]*\} from "\.\/paths\.js";/);
});
