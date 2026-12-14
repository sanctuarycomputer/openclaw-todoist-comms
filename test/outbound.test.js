// The message tool and cron deliveries: both reach the channel's outbound adapter (sendText → sendToComms).
import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createOwnPosts } from "../src/own-posts.js";
import { toPeer } from "../comms-api/ids.js";
import { skip, stubSdk } from "./sdk-stubs.js";
import { BOT, DM, OPEN_CHANNEL, OWNER, PEER, STRANGER, dmWith, fakeComms, idOf } from "./fake-comms.js";

const outbound = stubSdk() ? await import("../src/outbound.js") : null;

const tempDirs = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "commst-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const RECAP = "Digest delivered to the owner's DM. Already posted to the Deliver To target.";
const GETONE = "conversations/getone";

function setup(t, { conversations = {}, section = {} } = {}) {
  const warned = t.mock.method(console, "warn", () => {});
  const api = fakeComms({ conversations: { [DM.id]: { getone: DM, rows: [] }, ...conversations } });
  const ownPostsPath = join(tempDir(), "own-posts.json");
  const cfg = { channels: { "todoist-comms": { token: "fake", workspaceId: 1000002, botUserId: BOT, dmPolicy: "allowlist", allowFrom: [String(OWNER)], defaultTo: `conv:${PEER}`, ...section } } };
  const send = (to, text = "hello") => outbound.sendToComms({ cfg, to, text }, { fetchImpl: api.fetchImpl, ownPostsPath });
  /** The ids a restart would find. */
  const recorded = (id) => {
    if (!existsSync(ownPostsPath)) return false;
    const copy = join(tempDir(), "own-posts.json");
    copyFileSync(ownPostsPath, copy);
    return createOwnPosts({ path: copy, now: Date.now, log() {} }).has(id);
  };
  return { api, send, recorded, ownPostsPath, warnings: () => warned.mock.calls.map((c) => c.arguments[0]) };
}

const botPost = (id, over = {}) => ({ id, obj_index: 0, creator: BOT, content: "# Digest", posted_ts: Math.floor(Date.now() / 1000) - 60, system_message: null, deleted: false, ...over });

test("send: a tool send posts to the DM it names, and its id is recorded as not a reply", { skip }, async (t) => {
  const s = setup(t);
  for (const to of [`conv:${PEER}`, `dm:${PEER}`, `todoist-comms:conv:${PEER}`]) {
    const { messageId } = await s.send(to);
    assert.deepEqual(s.api.posts().at(-1), { conversation_id: DM.id, content: "hello", id: messageId, notify: true });
    assert.equal(s.recorded(messageId), true);
  }
});

test("send: the monitor's own list, if it is open, keeps the monitor's log and clock", { skip }, async (t) => {
  const s = setup(t);
  const logs = [];
  const month = 30 * 24 * 3600_000;
  const own = createOwnPosts({ path: s.ownPostsPath, now: () => Date.now() - month, log: (m) => logs.push(m) });
  await own.add("posted a month ago");
  await s.send(undefined);
  assert.equal(own.has("posted a month ago"), true, "by the machine's clock it is too old to keep");
  rmSync(dirname(s.ownPostsPath), { recursive: true });
  writeFileSync(dirname(s.ownPostsPath), "a file where the folder was");
  t.after(() => rmSync(dirname(s.ownPostsPath), { force: true }));
  await s.send(undefined);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /can't be saved/);
  assert.equal(s.warnings().some((l) => /can't be saved/.test(l)), false);
});

test("send: dmPolicy disabled stops answers, not a delivery to somebody in allowFrom", { skip }, async (t) => {
  const s = setup(t, { section: { dmPolicy: "disabled" } });
  await s.send(undefined, "# Digest");
  assert.equal(s.api.posts().length, 1);
});

test("send: no target means defaultTo, and neither is an error", { skip }, async (t) => {
  const s = setup(t);
  await s.send(undefined);
  assert.equal(s.api.posts().length, 1);
  const none = setup(t, { section: { defaultTo: undefined } });
  await assert.rejects(none.send(undefined), /no delivery target/);
  assert.deepEqual(none.api.calls, []);
});

test("send: a thread target, and a channel that isn't configured, are refused without a request", { skip }, async (t) => {
  const s = setup(t);
  await assert.rejects(s.send(`thread:${PEER}`), /threads are milestone 2/);
  await assert.rejects(setup(t, { section: { botUserId: "" } }).send(`conv:${PEER}`), /not configured/);
  assert.deepEqual(s.api.calls, []);
});

test("send: a conversation that isn't the owner's DM is refused, a recap there before any message is read", { skip }, async (t) => {
  const others = { [OPEN_CHANNEL.id]: { getone: OPEN_CHANNEL, rows: [botPost(idOf(1))] }, [idOf(7)]: dmWith(STRANGER, [botPost(idOf(2))]) };
  for (const id of Object.keys(others)) {
    for (const text of ["hello", RECAP]) {
      const s = setup(t, { conversations: others });
      await assert.rejects(s.send(`conv:${toPeer(id)}`, text), /not the owner's DM/, `${id}: ${text}`);
      assert.deepEqual(s.api.paths(), [GETONE]);
      assert.equal(existsSync(s.ownPostsPath), false);
    }
  }
});

test("send: a cron recap sends nothing and gives the id of the post it recaps", { skip }, async (t) => {
  const s = setup(t);
  s.api.conversations[DM.id].rows.push(botPost(idOf(1)));
  assert.deepEqual(await s.send(`conv:${PEER}`, RECAP), { messageId: idOf(1), suppressed: true });
  assert.deepEqual(s.api.posts(), []);
  assert.deepEqual(s.api.reads(), [null], "the newest page, no index");
  assert.ok(s.warnings().some((w) => w.includes("suppressed cron meta-recap") && w.includes(idOf(1))));
});

test("send: a cron recap of nothing the bot posted has no id, so the run stays not delivered", { skip }, async (t) => {
  const s = setup(t);
  assert.deepEqual(await s.send(`conv:${PEER}`, RECAP), { messageId: undefined, suppressed: true });
  assert.deepEqual(s.api.posts(), []);
  assert.ok(s.warnings().some((w) => w.includes("no recent bot post found")));
});

test("send: a bare cron failure alert sends nothing", { skip }, async (t) => {
  const s = setup(t);
  assert.deepEqual(await s.send(`conv:${PEER}`, '⚠️ Cron job "x" failed: boom'), { messageId: undefined, suppressed: true });
  assert.deepEqual(s.api.calls, []);
});

test("send: sendText is one call of sendToComms, which by default keeps ids in the plugin's own file", () => {
  const source = readFileSync(new URL("../src/outbound.js", import.meta.url), "utf8");
  assert.match(source, /^ {4}sendText: \(\{ cfg, to, text \}\) => sendToComms\(\{ cfg, to, text \}\),$/m);
  assert.match(source, /export async function sendToComms\(\{ cfg, to, text \}, \{ fetchImpl = fetch, ownPostsPath = OWN_POSTS_FILE \} = \{\}\)/);
  assert.match(source, /import \{ OWN_POSTS_FILE \} from "\.\/paths\.js";/);
});
