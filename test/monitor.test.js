// The real monitor (src/monitor.js): openclaw stubbed, the Comms API in memory behind fetch, an injected clock, and a
// folder of its own per case for every file it keeps. Each case ends when what it waits for has happened.
import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCursorStore } from "../src/state.js";
import { skip, stubSdk } from "./sdk-stubs.js";
import { BOT, DM, OWNER, PEER, STRANGER, dmWith, fakeComms, idOf, peerOf } from "./fake-comms.js";

// openclaw's own gate lets everything through here, so what stops a message is the plugin.
const dispatch = `
  export const createChannelIngressResolver = () => ({ message: async () => ({ ingress: { admission: "dispatch" }, commandAccess: { authorized: true } }) });
  export const defineStableChannelIngressIdentity = (x) => x;`;
const monitor = stubSdk({ "openclaw/plugin-sdk/channel-ingress-runtime": dispatch }) ? await import("../src/monitor.js") : null;
const runtimeStore = monitor && (await import("../src/runtime.js"));

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const NOW = 1_785_900_000_000;
const LISTED_BOT = 1000007;
const row = (obj_index, over = {}) => ({ id: idOf(100 + obj_index), obj_index, creator: OWNER, creator_name: "User B", posted_ts: NOW / 1000 - 60, content: `text ${obj_index}`, system_message: null, deleted: false, ...over });
const queued = (over = {}) => ({
  id: `conv-msg:${idOf(100)}`, kind: "conv", peerId: `conv:${PEER}`, conversationId: PEER, messageId: idOf(100), objIndex: 0,
  senderId: OWNER, senderName: "User B", content: "text 0", postedTs: NOW / 1000 - 60, firstSightBacklog: false,
  state: "queued", attempts: 0, nextAttemptAt: 0, enqueuedAt: NOW - 1000, ...over,
});

const until = async (what, done) => {
  for (const start = Date.now(); Date.now() - start < 10_000; await new Promise((r) => setTimeout(r, 5))) if (await done()) return;
  throw new Error(`waited 10 s for: ${what}`);
};

/**
 * One start of the channel. `files` are written into its folder first; `at` seeds cursors by peer. `turns` lists what
 * openclaw was asked to answer, and each turn answers "hello".
 */
async function start(t, { conversations, config = {}, files = {}, at = {}, users, over, fail } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "commsm-"));
  tempDirs.push(dir);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(body));
  const api = fakeComms({ conversations, users, over, fail, now: () => NOW });
  const section = { token: "fake", workspaceId: 1000002, botUserId: String(BOT), dmPolicy: "allowlist", allowFrom: [String(OWNER)], defaultTo: `conv:${PEER}`, pollIntervalMs: 10, ...config };
  const cfg = { channels: { "todoist-comms": section } };
  const logs = [];
  const turns = [];
  runtimeStore.setCommsRuntime({
    config: { current: () => cfg },
    logging: { shouldLogVerbose: () => false },
    channel: {
      reply: { finalizeInboundContext: (c) => c, dispatchReplyWithBufferedBlockDispatcher() {} },
      inbound: { dispatchReply: async ({ ctxPayload, delivery }) => { turns.push(ctxPayload); await delivery.deliver({ text: "hello" }); } },
      session: { recordInboundSession() {} },
    },
  });
  const cursors = createCursorStore(join(dir, "cursors.json"));
  await cursors.load();
  for (const [peer, i] of Object.entries(at)) await cursors.setCursor("conversations", peer, i);
  const { stop } = await monitor.monitorCommsProvider({
    accountId: "default", config: cfg, cursors, queuePath: join(dir, "queue.json"), ownPostsPath: join(dir, "own-posts.json"),
    runtime: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
    fetchImpl: api.fetchImpl, now: () => NOW, env: { OPENCLAW_STATE_DIR: dir },
  });
  t.after(stop);
  const json = (name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
  return {
    dir, api, logs, turns, stop, cursors, json,
    state: (id) => (existsSync(join(dir, "queue.json")) ? json("queue.json").items[id] : undefined),
    /** Until `n` whole polls more have run. */
    async polls(n) {
      const count = () => api.calls.filter((c) => c.path === "conversations/get_unread").length;
      const from = count();
      await until(`${n} polls`, () => count() > from + n);
    },
  };
}

test("monitor: the owner's message is answered: seen, one turn, one reply, done", { skip }, async (t) => {
  const s = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1)]) }, at: { [PEER]: 0 } });
  const id = `conv-msg:${idOf(101)}`;
  await until("done", () => s.state(id)?.state === "done");
  await s.polls(2);
  assert.deepEqual(s.turns.map((c) => c.MessageSid), [idOf(101)]);
  assert.deepEqual(s.api.posts().map((p) => [p.conversation_id, p.content]), [[DM.id, "hello"]]);
  assert.deepEqual(s.api.reactions().map(([verb, emoji, m]) => [verb, emoji, m === idOf(101)]), [["add", "⏳", true], ["add", "⏳", true], ["remove", "⏳", true], ["add", "✅", true]]);
  assert.match(s.turns[0].BodyForAgent, /Conversation so far:\nUser B: text 0\n\nNew message from User B:\ntext 1$/);
  assert.equal(existsSync(join(s.dir, "own-posts.json")), false, "a reply is not listed as anything else");
});

test("monitor: a person not in allowFrom, and a bot listed in botUserIds and allowFrom, get nothing; the cursor passes both", { skip }, async (t) => {
  const s = await start(t, {
    conversations: { [idOf(1)]: dmWith(STRANGER, [row(0, { creator: STRANGER })]), [idOf(2)]: dmWith(LISTED_BOT, [row(1, { creator: LISTED_BOT })]) },
    config: { dmPolicy: "open", allowFrom: [String(OWNER), String(LISTED_BOT)], botUserIds: [String(LISTED_BOT)] },
  });
  await until("both passed", () => s.cursors.getCursor("conversations", peerOf(1)) === 0 && s.cursors.getCursor("conversations", peerOf(2)) === 1);
  await s.polls(2);
  assert.deepEqual([s.turns, s.api.posts(), s.api.reactions()], [[], [], []]);
  assert.deepEqual(existsSync(join(s.dir, "queue.json")) ? Object.keys(s.json("queue.json").items) : [], []);
  assert.ok(s.json("urgent/bots-comms.json").ids.includes(String(LISTED_BOT)));
});

const MUTED = { version: 1, conversations: { [PEER]: { kind: "dm", reason: "spend", mutedAt: "2026-01-01T00:00:00Z", until: null, by: "spend-guard" } }, threads: {} };

test("monitor: a muted DM is not queued or answered", { skip }, async (t) => {
  const s = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1)]) }, at: { [PEER]: 0 }, files: { "comms-muted.json": MUTED } });
  await until("passed", () => s.cursors.getCursor("conversations", PEER) === 1);
  await s.polls(2);
  assert.deepEqual([s.turns, s.api.posts(), s.api.reactions(), s.state(`conv-msg:${idOf(101)}`)], [[], [], [], undefined]);
});

test("monitor: a mute on a peer in neverMute is not honoured", { skip }, async (t) => {
  const s = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1)]) }, at: { [PEER]: 0 }, files: { "comms-muted.json": MUTED }, config: { neverMute: [`conv:${PEER}`] } });
  await until("answered", () => s.state(`conv-msg:${idOf(101)}`)?.state === "done");
  assert.equal(s.api.posts().length, 1);
});

for (const [what, listed] of [["is in own-posts.json: the item runs again", true], ["is not in own-posts.json: it was the reply, so the item is done", false]]) {
  test(`monitor: recovery: a bot post after the claim ${what}`, { skip }, async (t) => {
    const botPost = row(1, { creator: BOT, content: "I hit an error answering this", posted_ts: NOW / 1000 - 10 });
    const item = queued({ state: "processing", claimedAt: NOW - 30_000, attempts: 1 });
    const s = await start(t, {
      conversations: { [DM.id]: dmWith(OWNER, [row(0), botPost]) }, at: { [PEER]: 1 },
      files: { "queue.json": { items: { [item.id]: item }, tombstones: [] }, "own-posts.json": { posts: listed ? { [botPost.id]: NOW - 10_000 } : {} } },
    });
    await until("settled", () => s.state(item.id)?.state === "done");
    await s.polls(2);
    assert.deepEqual(s.turns.map((c) => c.MessageSid), listed ? [idOf(100)] : []);
    assert.equal(s.logs.filter((l) => l.includes(`boot recovery: ${item.id} -> ${listed ? "requeued" : "done (reply found)"}`)).length, 1);
    assert.deepEqual(s.api.reactions().at(-1), ["add", "✅", idOf(100)]);
  });
}

test("monitor: a DM that stalls over many polls makes one report, with a recent read that fails", { skip }, async (t) => {
  const s = await start(t, {
    conversations: { [DM.id]: { ...dmWith(OWNER, [row(0)]), page: () => [], last: 5 } }, at: { [PEER]: 0 },
    fail: { "conversation_messages/get": ({ query }) => query.order_by === "DESC" },
  });
  await until("reported", () => s.api.posts().length > 0);
  await s.polls(3);
  assert.equal(s.api.posts().length, 1);
  assert.match(s.api.posts()[0].content, /Comms says User B has newer messages but won't send them/);
});

test("monitor: a queued message is skipped when its conversation now has a title, or its sender is no longer in allowFrom", { skip }, async (t) => {
  const one = queued();
  const titled = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0)], { title: "now a channel" }) }, files: { "queue.json": { items: { [one.id]: one }, tombstones: [] } } });
  await until("skipped", () => titled.state(one.id)?.state === "skipped");
  assert.equal(titled.state(one.id).reason, "admission:not-a-dm");
  const other = queued({ senderId: STRANGER, conversationId: peerOf(1), peerId: `conv:${peerOf(1)}` });
  const gone = await start(t, { conversations: { [idOf(1)]: dmWith(STRANGER, []) }, config: { dmPolicy: "open" }, files: { "queue.json": { items: { [other.id]: other }, tombstones: [] } } });
  await until("skipped", () => gone.state(other.id)?.state === "skipped");
  assert.equal(gone.state(other.id).reason, "admission:not-in-allowFrom");
  for (const s of [titled, gone]) assert.deepEqual([s.turns, s.api.posts()], [[], []]);
});

test("monitor: dmPolicy disabled: nobody is answered, and the ops target still gets its alerts", { skip }, async (t) => {
  const one = queued({ state: "processing", claimedAt: NOW - 30_000, attempts: 6 });
  const s = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1)]) }, at: { [PEER]: 0 }, config: { dmPolicy: "disabled" }, files: { "queue.json": { items: { [one.id]: one }, tombstones: [] } } });
  await until("passed", () => s.cursors.getCursor("conversations", PEER) >= 1);
  await s.polls(2);
  assert.deepEqual([s.turns, s.state(one.id).state, s.state(`conv-msg:${idOf(101)}`)], [[], "failed", undefined]);
  assert.equal(s.api.posts().filter((p) => /has given up on it/.test(p.content)).length, 1);
});

test("monitor: a reply that Comms doesn't take runs the turn again later", { skip }, async (t) => {
  const s = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1)]) }, at: { [PEER]: 0 }, over: { "conversation_messages/add": () => ({}) } });
  await until("tried", () => s.state(`conv-msg:${idOf(101)}`)?.lastError);
  const item = s.state(`conv-msg:${idOf(101)}`);
  assert.deepEqual([item.state, item.nextAttemptAt > NOW], ["queued", true]);
  assert.match(item.lastError, /reply delivery to Comms failed/);
});

test("monitor: what the config leaves unanswered is logged once, not every poll", { skip }, async (t) => {
  const s = await start(t, { conversations: {}, config: { dmPolicy: "open", botUserId: "stacksbot" } });
  await s.polls(2);
  assert.equal(s.logs.filter((l) => l.includes("dmPolicy is open")).length, 1);
  assert.equal(s.logs.filter((l) => l.includes("not an integer: no conversation can be read")).length, 1);
});

test("monitor: it does not start without a place for its queue and its own posts", { skip }, async () => {
  runtimeStore.setCommsRuntime({});
  const cfg = { channels: { "todoist-comms": { token: "fake", workspaceId: 1, botUserId: "1" } } };
  const start = (paths) => monitor.monitorCommsProvider({ accountId: "default", config: cfg, runtime: {}, cursors: {}, fetchImpl: () => assert.fail("no request"), ...paths });
  await assert.rejects(start({ ownPostsPath: "/nonexistent/a" }), /queuePath is required/);
  await assert.rejects(start({ queuePath: "/nonexistent/b" }), /ownPostsPath is required/);
});

test("monitor: it posts nothing itself: every post is one of posters.js's, handed on under its own name", () => {
  const source = readFileSync(new URL("../src/monitor.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /postToComms|addConversationMessage|addReaction|removeReaction|replyLanded|ownPosts\.add|Date\.now\(\)|process\.env\b(?! \})|twist-client/);
  assert.match(source, /const \{ alert, critical, apology, reply, react, probe \} = createPosters\(/);
  assert.match(source, /createConsumer\(\{[^;]*\bprobe, react, alert, replyInPlace: apology,/);
  assert.match(source, /createLoopBreaker\(\{[^;]*\bnotify: critical,/);
  assert.match(source, /createDmReports\(\{ alert,/);
  assert.match(source, /handleCommsInbound\(\{[^;]*\breply,/);
});
