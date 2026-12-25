// Every post the plugin makes, through the poster it really uses (src/posters.js) and the code that asks for it: the real
// consumer, loop breaker, queue file and own-posts file, an injected clock, and the Comms API in memory.
import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConsumer, ALERT_HEADER, BACKOFF_MS, HUNG_TURN_ALERT_MS, MAX_ATTEMPTS, storageAlertText } from "../src/consumer.js";
import { createDms } from "../src/dms.js";
import { createLoopBreaker } from "../src/loop-breaker.js";
import { createMuteList } from "../src/mutes.js";
import { createOwnPosts } from "../src/own-posts.js";
import { createPosters } from "../src/posters.js";
import { createQueueStore } from "../src/queue.js";
import { toPeer } from "../comms-api/ids.js";
import { skip, stubSdk } from "./sdk-stubs.js";
import { BOT, DM, OWNER, PEER, STRANGER, dmWith, fakeComms, idOf, peerOf, threadWith, WORKSPACE } from "./fake-comms.js";

const outbound = stubSdk() ? await import("../src/outbound.js") : null;

const tempDirs = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "commsq-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const T0 = 1_785_900_000_000;
const MINUTE = 60_000;
const item = (n, over = {}) => ({
  id: `conv-msg:${idOf(n)}`, kind: "conv", peerId: `conv:${PEER}`, conversationId: PEER, messageId: idOf(n), objIndex: n,
  senderId: OWNER, senderName: "User B", content: "hi", postedTs: T0 / 1000 - 60, firstSightBacklog: false,
  state: "queued", attempts: 0, nextAttemptAt: 0, enqueuedAt: T0, ...over,
});

/** One process over the files in `dir`: new stores, new posters, a new consumer. */
async function boot(dir, { api, clock, logs = [], runTurn = async () => {}, breaker = {}, guards = {}, defaultTo = `conv:${PEER}`, signal, ownPostsPath = join(dir, "own-posts.json"), policy = () => "open", answered }) {
  // `policy: "omit"` builds the posters with no policy at all, as a caller that forgets it would.
  const now = () => clock.t;
  const log = (m) => logs.push(m);
  const queue = createQueueStore(join(dir, "queue.json"));
  await queue.load();
  const ownPosts = createOwnPosts({ path: ownPostsPath, now, log });
  const dms = createDms({ client: api.client, workspaceId: WORKSPACE, botUserId: String(BOT), log, now });
  const posters = createPosters({ client: api.client, dms, owners: new Set([String(OWNER)]), answered, ownPosts, guards, defaultTo, botUserId: String(BOT), log, now, signal, ...(policy === "omit" ? {} : { policy }) });
  const mutes = createMuteList({ path: join(dir, "comms-muted.json"), log, now });
  const loopBreaker = createLoopBreaker({ mutes, notify: posters.critical, config: { enabled: true, maxTurns: 100, windowMinutes: 10, muteHours: 6, ...breaker }, log, now, env: { OPENCLAW_STATE_DIR: dir } });
  const consumer = createConsumer({
    queue, botUserId: BOT, now, log, loopBreaker,
    classifyPeer: async () => "dm",
    admission: async () => ({ admit: true, admission: "dispatch", commandAuthorized: false }),
    runTurn: (it) => runTurn(it, posters),
    probe: posters.probe, react: posters.react, alert: posters.alert, replyInPlace: posters.apology,
  });
  return { dir, queue, ownPosts, posters, consumer, logs, api, clock, ownPostsPath };
}

async function setup(opts = {}) {
  const clock = { t: T0 };
  const api = fakeComms({ conversations: { [DM.id]: { getone: DM, rows: [] }, ...opts.conversations }, threads: opts.threads ?? {}, now: () => clock.t });
  return boot(tempDir(), { api, clock, ...opts });
}

const ORPHAN = item(90);
/** An item whose turn is running when the process dies: claimed now, never settled. */
async function leaveProcessing(s) {
  await s.queue.enqueueAll([ORPHAN], s.clock.t);
  await s.queue.transition(ORPHAN.id, { state: "processing", claimedAt: s.clock.t, attempts: 1 }, s.clock.t);
}

/** The process dies and another starts: its files are copied to a new folder, so no store in this process has them. */
async function restart(s, { ownPosts } = {}) {
  const dir = tempDir();
  copyFileSync(join(s.dir, "queue.json"), join(dir, "queue.json"));
  if (ownPosts !== undefined) writeFileSync(join(dir, "own-posts.json"), ownPosts);
  else if (existsSync(s.ownPostsPath)) copyFileSync(s.ownPostsPath, join(dir, "own-posts.json"));
  const next = await boot(dir, { api: s.api, clock: s.clock });
  s.api.calls.length = 0;
  await next.consumer.recoverOrphans();
  return next;
}

const round = async (s) => { await s.consumer.tick(); await s.consumer.idle(); };
const recorded = (s) => Object.keys(JSON.parse(readFileSync(s.ownPostsPath, "utf8")).posts);

// ---------------------------------------------------- posts that are not a reply

const NOT_REPLIES = {
  "the hung-turn alert": {
    posts: 1,
    async make() {
      const s = await setup({ runTurn: () => new Promise(() => {}) });
      await s.queue.enqueueAll([ORPHAN], s.clock.t);
      await s.consumer.tick();
      while (s.queue.get(ORPHAN.id).state !== "processing") await new Promise(setImmediate);
      s.clock.t += HUNG_TURN_ALERT_MS + MINUTE;
      await s.consumer.tick();
      assert.match(s.api.posts()[0].content, /a reply has been running for over 30 minutes/);
      return s;
    },
  },
  "the loop breaker's Critical": {
    posts: 1,
    async make() {
      const s = await setup({ breaker: { maxTurns: 1 } });
      await leaveProcessing(s);
      s.clock.t += 1000;
      for (const n of [1, 2]) { await s.queue.enqueueAll([item(n)], s.clock.t); await round(s); }
      assert.equal(s.queue.get(item(2).id).reason, "muted", "a real trip");
      assert.match(s.api.posts()[0].content, /\nCritical: /);
      return s;
    },
  },
  "the dead-letter apology and its alert": {
    posts: 2,
    async make() {
      const s = await setup({ runTurn: async () => { throw new Error("503"); } });
      await leaveProcessing(s);
      s.clock.t += 1000;
      await s.queue.enqueueAll([item(1)], s.clock.t);
      for (let i = 0; i < MAX_ATTEMPTS; i++) { await round(s); s.clock.t += BACKOFF_MS[Math.min(i, BACKOFF_MS.length - 1)]; }
      assert.equal(s.queue.get(item(1).id).state, "failed");
      const [apology, alert] = s.api.posts().map((p) => p.content);
      assert.match(apology, /^I hit an error answering this/);
      assert.ok(alert.startsWith(ALERT_HEADER));
      return s;
    },
  },
  "the alert for an answer that could not be recorded, which has no header": {
    posts: 1,
    async make() {
      const s = await setup();
      const { transition } = s.queue;
      s.queue.transition = async (id, patch, at) => {
        if (patch.state === "done") throw new Error("ENOSPC");
        return transition(id, patch, at);
      };
      await s.queue.enqueueAll([ORPHAN], s.clock.t);
      await round(s);
      const [{ content }] = s.api.posts();
      assert.match(content, /answered but could not be recorded done/);
      assert.equal(content.startsWith(ALERT_HEADER), false);
      return s;
    },
  },
  "a message-tool send and a cron delivery": {
    posts: 2,
    async make() {
      const s = await setup();
      await leaveProcessing(s);
      s.clock.t += 1000;
      const cfg = { channels: { "todoist-comms": { token: "fake", workspaceId: 1000002, botUserId: BOT, allowFrom: [String(OWNER)], defaultTo: `conv:${PEER}` } } };
      for (const [to, text] of [[`conv:${PEER}`, "here you go"], [undefined, "# Digest via [Stacksbot](https://x)\n\nbody"]]) {
        await outbound.sendToComms({ cfg, to, text }, { fetchImpl: s.api.fetchImpl, ownPostsPath: s.ownPostsPath });
      }
      return s;
    },
  },
};

for (const [what, { posts, make }] of Object.entries(NOT_REPLIES)) {
  test(`not a reply: ${what}: its id is in the file, and after a restart the interrupted item is queued again`, { skip }, async () => {
    const s = await make();
    const ids = s.api.posts().map((p) => p.id);
    assert.equal(ids.length, posts);
    assert.deepEqual(recorded(s).sort(), [...ids].sort());
    const next = await restart(s);
    assert.equal(next.queue.get(ORPHAN.id).state, "queued");
    assert.deepEqual(s.api.reads(), [null], "it did look");
    assert.deepEqual(s.api.reactions(), [["remove", "⏳", ORPHAN.messageId]], "no ✅");
  });
}

test("a reply: after a restart the interrupted item it answered is done, with a ✅", async () => {
  const s = await setup();
  await leaveProcessing(s);
  s.clock.t += 1000;
  await s.posters.alert("one more post, not a reply");
  await s.posters.reply(PEER, "here is the answer");
  const next = await restart(s);
  assert.equal(next.queue.get(ORPHAN.id).state, "done");
  assert.deepEqual(s.api.reactions(), [["remove", "⏳", ORPHAN.messageId], ["add", "✅", ORPHAN.messageId]]);
});

test("a reply sent before the item was claimed answers something else, in the claim's own second too", async () => {
  for (const wait of [5000, 300]) {
    const s = await setup();
    s.clock.t += 100;
    await s.posters.reply(PEER, "to the message before");
    s.clock.t += wait;
    await leaveProcessing(s);
    const next = await restart(s);
    assert.equal(next.queue.get(ORPHAN.id).state, "queued", `${wait} ms later`);
  }
});

test("own posts that can't be read at boot: no post counts as a reply, the item is queued again, and the log says why", async () => {
  const s = await setup();
  await leaveProcessing(s);
  s.clock.t += 1000;
  await s.posters.reply(PEER, "here is the answer");
  const next = await restart(s, { ownPosts: '{"posts":{' });
  assert.equal(next.queue.get(ORPHAN.id).state, "queued");
  assert.ok(next.logs.some((l) => l.startsWith("the list of the bot's own posts can't be read")));
  assert.ok(next.logs.some((l) => l === `boot recovery: ${ORPHAN.id} -> requeued`));
});

test("own posts that can't be written: an ops alert and a Critical still go out, and neither counts as a reply after a restart", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "blocked"), "");
  for (const kind of ["alert", "critical"]) {
    const s = await setup({ ownPostsPath: join(dir, "blocked", `${kind}.json`) });
    await leaveProcessing(s);
    s.clock.t += 1000;
    await s.posters[kind](storageAlertText([]));
    assert.equal(s.api.posts().length, 1, kind);
    const next = await restart(s);
    assert.equal(next.ownPosts.readable, true, "no file: nothing says what they were but their header");
    assert.equal(next.queue.get(ORPHAN.id).state, "queued", kind);
  }
});

// ------------------------------------------------------------------ each poster

test("reactions: ⏳, then ✅ when the turn succeeds and ❌ when it fails for good, on the API's message id", async () => {
  const ok = await setup();
  await ok.queue.enqueueAll([item(1)], T0);
  await round(ok);
  assert.deepEqual(ok.api.reactions(), [["add", "⏳", idOf(1)], ["remove", "⏳", idOf(1)], ["add", "✅", idOf(1)]]);
  assert.deepEqual(ok.api.calls.filter((c) => c.path.startsWith("reactions/")).map((c) => Object.keys(c.body).sort()), Array(3).fill(["message_id", "reaction"]));

  const bad = await setup({ runTurn: async () => { throw new Error("503"); } });
  await bad.queue.enqueueAll([item(1, { attempts: MAX_ATTEMPTS - 1 })], T0);
  await round(bad);
  assert.deepEqual(bad.api.reactions(), [["add", "⏳", idOf(1)], ["remove", "⏳", idOf(1)], ["add", "❌", idOf(1)]]);
});

test("reactions: one that fails is logged and thrown at nobody", async () => {
  const s = await setup();
  s.api.fail = { "reactions/add": true };
  await s.posters.react(item(1), "add", "⏳");
  assert.equal(s.logs.filter((l) => l.startsWith(`reaction add ⏳ failed for ${item(1).id}: `)).length, 1);
});

test("alert: goes to defaultTo, and one already there within 6 hours is held back", async () => {
  const s = await setup({ conversations: { [idOf(5)]: dmWith(OWNER, []) }, defaultTo: `conv:${peerOf(5)}` });
  const text = storageAlertText([]);
  assert.equal(await s.posters.alert(text), true);
  s.clock.t += MINUTE;
  assert.equal(await s.posters.alert(text), false);
  assert.deepEqual(s.api.posts().map((p) => [p.conversation_id, p.content]), [[idOf(5), text]]);
});

test("alert: a target that isn't the owner's DM is not read, and not posted to", async () => {
  const s = await setup({ conversations: { [idOf(7)]: dmWith(STRANGER, []) }, defaultTo: `conv:${peerOf(7)}` });
  await s.posters.alert(storageAlertText([]));
  assert.deepEqual(s.api.paths(), ["conversations/getone"]);
  assert.ok(s.logs.some((l) => /alert delivery failed: .*not the owner's DM/.test(l)));
});

test("critical: goes to criticalTo, and to defaultTo when there is none or its post fails", async () => {
  const second = { [idOf(5)]: dmWith(OWNER, []), [idOf(7)]: dmWith(STRANGER, []) };
  for (const [criticalTo, where] of [[`conv:${peerOf(5)}`, idOf(5)], [undefined, DM.id], [`conv:${peerOf(7)}`, DM.id], ["conv:abc", DM.id]]) {
    const s = await setup({ conversations: second, guards: { criticalTo } });
    const sent = await s.posters.critical("Critical: x");
    assert.deepEqual(s.api.posts().map((p) => p.conversation_id), [where], String(criticalTo));
    if (where === idOf(5) || !criticalTo) assert.deepEqual(sent, { messageId: s.api.posts()[0].id, dm: true });
  }
});

test("reply and apology: go to the peer they are given, the API's id in the request", async () => {
  // Neither is the ops target, where a post that ignored its peer would go.
  const s = await setup({ conversations: { [idOf(5)]: dmWith(OWNER, []), [idOf(6)]: dmWith(OWNER, []) } });
  const { messageId } = await s.posters.reply(peerOf(5), "answer");
  await s.posters.apology(item(1, { conversationId: peerOf(6) }), "sorry");
  assert.deepEqual(s.api.posts().map((p) => [p.conversation_id, p.content]), [[idOf(5), "answer"], [idOf(6), "sorry"]]);
  assert.equal(s.ownPosts.has(messageId), false);
  assert.equal(s.ownPosts.has(s.api.posts()[1].id), true);
});

test("a stop ends an alert's read and the reactions under way, never a post or recovery's look for a reply", async () => {
  const stop = new AbortController();
  const cycle = new AbortController();
  const s = await setup({ signal: stop.signal });
  await s.posters.alert(storageAlertText([])); // reads, then posts
  await s.posters.critical("Critical: x");
  await s.posters.reply(PEER, "answer");
  await s.posters.apology(item(1), "sorry");
  await s.posters.probe(item(1));
  await s.posters.react(item(1), "add", "⏳");
  await s.posters.react(item(1), "remove", "⏳", cycle.signal);
  const cut = (path) => s.api.calls.filter((c) => c.path === path).map((c) => c.signal.aborted);
  stop.abort();
  assert.deepEqual([cut("conversation_messages/get"), cut("reactions/add"), cut("reactions/remove")], [[true, false], [true], [false]]);
  cycle.abort();
  assert.deepEqual(cut("reactions/remove"), [true], "a cycle's own signal, when it is given one");
  assert.deepEqual(cut("conversation_messages/add"), [false, false, false, false]);
});

test("probe: a conversation that is no longer the owner's DM is not read; the item is queued again", async () => {
  const s = await setup();
  await leaveProcessing(s);
  await s.posters.reply(PEER, "answer");
  s.api.conversations[DM.id].getone = { ...DM, title: "now a channel" };
  const next = await restart(s);
  assert.equal(next.queue.get(ORPHAN.id).state, "queued");
  assert.deepEqual(s.api.reads(), []);
});

test("the peer in a fixture's DM is the one these tests use", () => assert.equal(toPeer(DM.id), PEER));

// ---------------------------------------------------------------- comms-plugin-555: thread items

const threadItem = (over = {}) => ({
  id: "thread-comment:cmt1", kind: "thread", peerId: `thread:${peerOf(1)}`, threadId: peerOf(1), channelId: peerOf(901),
  messageId: "cmt1", objIndex: 0, senderId: OWNER, senderName: "User B", content: "hi", postedTs: T0 / 1000 - 60,
  firstSightBacklog: false, state: "queued", attempts: 0, nextAttemptAt: 0, enqueuedAt: T0, ...over,
});
const threadPost = () => threadItem({ id: `thread-post:${peerOf(1)}`, messageId: null, objIndex: -1 });
const bodies = (api) => api.calls.filter((c) => c.path.startsWith("reactions/")).map((c) => c.body);

test("C11 react: a thread comment by comment_id, an opening post by its base58 thread_id, a DM by message_id", async () => {
  const s = await setup();
  await s.posters.react(threadItem(), "add", "⏳");
  await s.posters.react(threadPost(), "remove", "⏳");
  await s.posters.react(item(1), "add", "✅");
  assert.deepEqual(bodies(s.api), [
    { comment_id: "cmt1", reaction: "⏳" },
    { thread_id: idOf(1), reaction: "⏳" },
    { message_id: idOf(1), reaction: "✅" },
  ]);
  assert.deepEqual(s.logs, []);
});

test("C29 apology for a thread item is one comment to its author alone, recorded as the bot's own post first", async () => {
  const s = await setup({ threads: { [idOf(1)]: threadWith() } });
  const { messageId } = await s.posters.apology(threadItem(), "sorry");
  assert.deepEqual(s.api.commentAdds().map((c) => [c.thread_id, c.recipients, c.groups, c.content]), [[idOf(1), [OWNER], [], "sorry"]]);
  assert.ok(s.ownPosts.has(messageId), "not a reply: on the own-posts list");
  for (const policy of [() => "disabled", "omit"]) {
    const off = await setup({ threads: { [idOf(1)]: threadWith() }, policy });
    await assert.rejects(off.posters.apology(threadItem(), "sorry"), /threads are off/, "posters built without a policy are off (final-1 FA4, final-1b FB5)");
    assert.equal(off.api.count("comments/add"), 0);
  }
});

test("641 C4 an apology asks the thread first: none is tried where it is closed or can't be read, and none asks while threads are off", async () => {
  const closed = await setup({ threads: { [idOf(1)]: threadWith({ over: { closed: true } }) } });
  await assert.rejects(closed.posters.apology(threadItem(), "sorry"), /is closed/);
  assert.deepEqual(closed.api.paths(), ["threads/getone"]);
  const unread = await setup({ threads: { [idOf(1)]: threadWith() } });
  unread.api.fail["threads/getone"] = true;
  await assert.rejects(unread.posters.apology(threadItem(), "sorry"));
  assert.equal(unread.api.count("comments/add"), 0);
  const off = await setup({ threads: { [idOf(1)]: threadWith({ over: { closed: true } }) }, policy: () => "disabled" });
  await assert.rejects(off.posters.apology(threadItem(), "sorry"), /threads are off/);
  assert.deepEqual(off.api.paths(), []);
});

test("A6 probe of a thread reads its newest comments: a bot comment past the turn's start is a landed reply", async () => {
  const bot = (i, over = {}) => ({ id: `cb${i}`, thread_id: idOf(1), obj_index: i, creator: BOT, creator_name: "User A", posted_ts: T0 / 1000 + i, content: "answer", system_message: null, deleted: false, ...over });
  const owner = { ...bot(0), id: "co0", creator: OWNER, content: "a question" };
  const turn = threadItem({ claimedAt: T0, turnStart: { claimedAt: T0, objIndex: 0 } });
  const answered = await setup({ threads: { [idOf(1)]: threadWith({ comments: [owner, bot(1)] }) } });
  assert.equal(await answered.posters.probe(turn), true);
  assert.deepEqual(answered.api.paths(), ["threads/getone", "comments/get"]);
  const before = await setup({ threads: { [idOf(1)]: threadWith({ comments: [bot(0), { ...owner, obj_index: 1 }] }) } });
  assert.equal(await before.posters.probe(threadItem({ claimedAt: T0, turnStart: { claimedAt: T0, objIndex: 1 } })), false, "a bot comment from before the turn is not its reply");
  const none = await setup({ threads: { [idOf(1)]: threadWith({ comments: [owner] }) } });
  assert.equal(await none.posters.probe(turn), false);
  // The opening post's answer is the thread's one comment, at index 0 (final-1 FA2).
  const first = await setup({ threads: { [idOf(1)]: threadWith({ comments: [bot(0)] }) } });
  assert.equal(await first.posters.probe(threadItem({ claimedAt: T0, turnStart: { claimedAt: T0, objIndex: -1 } })), true, "a reply at index 0");
  // A row Comms no longer has where the newest page starts: read on from where it starts (final-1 FA3).
  const holed = [...Array.from({ length: 40 }, (_, i) => ({ ...owner, id: `co${i}`, obj_index: i })).filter((c) => c.obj_index !== 11), bot(40)];
  const gap = await setup({ threads: { [idOf(1)]: threadWith({ comments: holed }) } });
  assert.equal(await gap.posters.probe(threadItem({ claimedAt: T0, turnStart: { claimedAt: T0, objIndex: 39 } })), true, "index 11 missing");
  const empty = await setup({ threads: { [idOf(1)]: threadWith() } });
  assert.equal(await empty.posters.probe(turn), false, "a thread with no comments: none read");
  assert.deepEqual(empty.api.paths(), ["threads/getone"]);
  // A long thread: the newest 30 are read, so a reply past the first page is found.
  const long = [...Array.from({ length: 40 }, (_, i) => ({ ...owner, id: `co${i}`, obj_index: i })), bot(40)];
  const deep = await setup({ threads: { [idOf(1)]: threadWith({ comments: long }) } });
  assert.equal(await deep.posters.probe(threadItem({ claimedAt: T0, turnStart: { claimedAt: T0, objIndex: 39 } })), true, "the newest page, not the first");
});

/** A comment at `i` in thread 1: the bot's answer, unless `over` says otherwise. */
const botComment = (i, over = {}) => ({ id: `cb${i}`, thread_id: idOf(1), obj_index: i, creator: BOT, creator_name: "User A", posted_ts: T0 / 1000 + i, content: "answer", system_message: null, deleted: false, ...over });

test("641 T1 probe: with the newest page's first two rows gone, it reads on from where the page starts, not one further on", async () => {
  const rows = Array.from({ length: 40 }, (_, i) => botComment(i, { id: `co${i}`, creator: OWNER, content: "a question" })).filter((c) => c.obj_index !== 11 && c.obj_index !== 12);
  const s = await setup({ threads: { [idOf(1)]: threadWith({ comments: [...rows, botComment(40)] }) } });
  assert.equal(await s.posters.probe(threadItem({ claimedAt: T0, turnStart: { claimedAt: T0, objIndex: 39 } })), true);
});

test("641 T2 probe: the one comment left, where the page starts, is read", async () => {
  const s = await setup({ threads: { [idOf(1)]: threadWith({ comments: [botComment(1)], last: 1 }) } });
  assert.equal(await s.posters.probe(threadItem({ claimedAt: T0, turnStart: { claimedAt: T0, objIndex: 0 } })), true);
});

test("677: an answer and an apology go to a person `answered` names; an alert there is refused", async () => {
  const s = await setup({ conversations: { [idOf(7)]: dmWith(STRANGER, []) }, answered: { has: () => true }, defaultTo: `conv:${peerOf(7)}` });
  await s.posters.reply(peerOf(7), "answer");
  await s.posters.apology(item(1, { conversationId: peerOf(7) }), "sorry");
  await s.posters.alert("disk full");
  await s.posters.critical("a loop");
  assert.deepEqual(s.api.posts().map((p) => [p.conversation_id, p.content]), [[idOf(7), "answer"], [idOf(7), "sorry"]]);
});

test("677: an incident alert to somebody only `answered` names reads nothing in their DM either", async () => {
  const s = await setup({ conversations: { [idOf(7)]: dmWith(STRANGER, []) }, answered: { has: () => true }, defaultTo: `conv:${peerOf(7)}` });
  await s.posters.alert(`${ALERT_HEADER}\nthe disk is full`);
  assert.deepEqual([s.api.reads(), s.api.posts()], [[], []]);
});

for (const [what, answered] of [["a closed `answered`", new Set([String(OWNER)])], ["no `answered`", undefined]]) {
  test(`677: with ${what}, a stranger's DM gets no answer and no apology, and is not read for one`, async () => {
    const s = await setup({ conversations: { [idOf(7)]: dmWith(STRANGER, []) }, answered });
    const theirs = item(1, { conversationId: peerOf(7), claimedAt: T0 });
    await assert.rejects(s.posters.reply(peerOf(7), "answer"), /not the owner's DM: nothing was sent/);
    await assert.rejects(s.posters.apology(theirs, "sorry"), /not the owner's DM: nothing was sent/);
    await assert.rejects(s.posters.probe(theirs), /not the owner's DM/);
    assert.deepEqual([s.api.posts(), s.api.reads()], [[], []]);
  });
}
