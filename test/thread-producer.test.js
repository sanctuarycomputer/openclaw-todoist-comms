// comms-plugin-555: the producer's thread sweep (pollThreads). The real Comms client (its SDK calls included), queue,
// cursor store and bot lookup run over test/fake-comms.js; the thread rules come in as the monitor hands them
// (policy, admits, mentionRequired, one thread state). producer.js and config.js load after the SDK stubs, as
// namespaces, so a missing export is undefined and each case fails on its own line.
import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stubSdk } from "./sdk-stubs.js";
import { createQueueStore } from "../src/queue.js";
import { createCursorStore } from "../src/state.js";
import { createBotSenders } from "../src/bot-senders.js";
import { createDms } from "../src/dms.js";
import { syncSkipReason } from "../src/consumer.js";
import { fakeComms, threadWith, channelOf, idOf, peerOf, OWNER, BOT, STRANGER } from "./fake-comms.js";

stubSdk();
const producer = await import("../src/producer.js");
const config = await import("../src/config.js");

const tempDirs = [];
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const NOW_MS = 1_785_900_000_000;
const FRESH_TS = 1_785_890_000; // seconds; the poller's boot minus its grace
const MENTION = `[User A](comms-mention://${BOT})`;

/** A comment at `i` in thread `n`, fresh and from the owner. */
const comment = (n, i, over = {}) => ({
  id: `cm${n}x${i}`, thread_id: idOf(n), obj_index: i, creator: OWNER, creator_name: "User B",
  posted_ts: FRESH_TS + 10 + i, content: `text ${i}`, attachments: [], system_message: null, deleted: false, ...over,
});
const comments = (n, from, to, over = {}) => Array.from({ length: to - from + 1 }, (_, k) => comment(n, from + k, over));

/** One producer per poll, as the monitor builds one per cycle; the thread state outlives them. */
async function setup(threads, { policy = "open", cursorFile, at = {}, users, fail, botUserIds, mutes, admits, mentionRequired, state, env = {}, queueFails = 0, noThreads = false } = {}) {
  const dir = tempDir("commst-");
  const api = fakeComms({ threads, users, fail, now: () => clock.t });
  const clock = { t: NOW_MS };
  const logs = [];
  const log = (m) => logs.push(m);
  const now = () => clock.t;
  const cursorPath = join(dir, "cursors.json");
  if (cursorFile) writeFileSync(cursorPath, JSON.stringify(cursorFile));
  const queue = createQueueStore(join(dir, "queue.json"));
  const cursors = createCursorStore(cursorPath, { log });
  await queue.load();
  await cursors.load();
  // `queueFails`: that many queue writes reject, as a full disk would, before the cursor may move.
  const enqueueAll = queue.enqueueAll.bind(queue);
  let failsLeft = queueFails;
  queue.enqueueAll = async (...args) => {
    if (failsLeft > 0) {
      failsLeft--;
      throw new Error("disk full");
    }
    return enqueueAll(...args);
  };
  for (const [peer, i] of Object.entries(at)) await cursors.setCursor("threads", peer, i);
  const acked = [];
  const reported = [];
  const threadState = state ?? producer.createThreadState?.();
  const deps = {
    client: api.client, queue, cursors, botUserId: BOT, freshSinceTs: FRESH_TS, now, log, mutes,
    dms: createDms({ client: api.client, botUserId: String(BOT), log, now }),
    admits: () => true,
    reports: { retryGaps: async () => {}, report: async (r) => { reported.push(r); } },
    botSenders: createBotSenders({ client: api.client, log, now, env, botUserIds }),
    fastAck: async (item) => { acked.push(item.id); },
    threads: noThreads ? undefined : {
      policy: typeof policy === "function" ? policy : () => policy,
      admits: admits ?? (() => true),
      mentionRequired: mentionRequired ?? (() => true),
      state: threadState,
    },
  };
  return {
    dir, api, clock, logs, queue, cursors, acked, reported, deps, state: threadState,
    pollThreads: () => producer.createProducer(deps).pollThreads(),
    pollOnce: () => producer.createProducer(deps).pollOnce(),
    queued: () => queue.itemsInState("queued"),
    ids: () => queue.itemsInState("queued").map((i) => i.id),
    cursor: (n) => cursors.getCursor("threads", peerOf(n)),
  };
}

// ---------------------------------------------------------------- disabled: the cursor moves, nothing is read

test("C2 disabled drops every thread item before enqueue: no item, no ⏳, no comment or user read; cursor and mark at the last index", async () => {
  const s = await setup({ [idOf(1)]: threadWith({ comments: [...comments(1, 0, 1), comment(1, 2, { content: `${MENTION} hello` })] }) }, { policy: "disabled" });
  await s.pollThreads();
  assert.deepEqual(s.queued(), []);
  assert.deepEqual(s.acked, []);
  assert.equal(s.cursor(1), 2, s.logs.join("\n"));
  assert.equal(s.api.count("comments/get"), 0, "no comment read");
  assert.equal(s.api.count("workspace_users/get"), 0, "no bot lookup");
  assert.deepEqual(s.api.threadMarked(), [[idOf(1), 2]]);
});

test("C3a an absent groupPolicy drops every thread item as disabled does", async () => {
  const s = await setup({ [idOf(1)]: threadWith({ comments: [comment(1, 0, { content: `${MENTION} hello` })] }) }, { policy: () => config.groupPolicyOf({ config: {} }) });
  await s.pollThreads();
  assert.deepEqual(s.queued(), []);
  assert.equal(s.api.count("comments/get"), 0);
  assert.equal(s.cursor(1), 0);
  assert.deepEqual(s.api.threadMarked(), [[idOf(1), 0]]);
});

// ---------------------------------------------------------------- first sight

test("first sight reads the newest 30: one comments read from last - 29; cursor and mark at the last index", async () => {
  const s = await setup({ [idOf(1)]: threadWith({ creator: BOT, creator_name: "User A", comments: comments(1, 0, 40) }) });
  await s.pollThreads();
  assert.deepEqual(s.api.commentReads(), [11]);
  assert.equal(s.queued().length, 30);
  assert.equal(s.cursor(1), 40);
  assert.deepEqual(s.api.threadMarked(), [[idOf(1), 40]]);
});

test("C26 first-sight backlog: a thread comment posted 3 h before the boot is queued as backlog, never acked, skipped backlog", async () => {
  const old = comment(1, 0, { posted_ts: FRESH_TS - 3 * 3600, content: `${MENTION} old` });
  const s = await setup({ [idOf(1)]: threadWith({ creator: BOT, creator_name: "User A", comments: [old, comment(1, 1, { content: `${MENTION} new` })] }) });
  await s.pollThreads();
  const [a, b] = s.queued().sort((x, y) => x.objIndex - y.objIndex);
  assert.deepEqual([a.firstSightBacklog, b.firstSightBacklog], [true, false]);
  assert.deepEqual(s.acked, [b.id], "only the fresh one is acked");
  assert.equal(syncSkipReason(a, NOW_MS, BOT, () => false, () => false), "backlog");
});

test("the opening post is an item: thread-post:<peer> at -1, no message id, named by the thread's creator_name; not when the bot opened it", async () => {
  const s = await setup({
    [idOf(1)]: threadWith({ content: `${MENTION} look`, posted_ts: FRESH_TS + 5 }),
    [idOf(2)]: threadWith({ creator: BOT, creator_name: "User A", content: "the bot's own", posted_ts: FRESH_TS + 5 }),
  });
  await s.pollThreads();
  const items = s.queued();
  assert.deepEqual(items.map((i) => [i.id, i.objIndex, i.messageId, i.senderId, i.senderName]), [[`thread-post:${peerOf(1)}`, -1, null, OWNER, "User B"]]);
  assert.deepEqual([s.cursor(1), s.cursor(2)], [-1, -1]);
  assert.deepEqual(s.api.threadMarked(), [[idOf(1), -1], [idOf(2), -1]], "marked read at -1 (the -1 probe)");
  assert.equal(s.api.count("comments/get"), 0, "nothing to read past the opening post");
});

test("first sight is one batch: a comment read that fails queues nothing and leaves the thread at first sight", async () => {
  let reads = 0;
  const thread = threadWith({ content: `${MENTION} post`, posted_ts: FRESH_TS + 5, comments: [comment(1, 0, { content: `${MENTION} reply` })] });
  const s = await setup({ [idOf(1)]: thread }, { fail: { "comments/get": () => ++reads === 1 } });
  await s.pollThreads();
  assert.deepEqual(s.queued(), []);
  assert.equal(s.cursors.isFirstSight("threads", peerOf(1)), true);
  assert.deepEqual(s.api.threadMarked(), []);
  await s.pollThreads();
  assert.deepEqual(s.ids().sort(), [`thread-comment:cm1x0`, `thread-post:${peerOf(1)}`].sort());
  assert.deepEqual(s.queued().map((i) => i.firstSightBacklog), [false, false]);
});

// ---------------------------------------------------------------- later sweeps

test("C27 forward with a gap: both comments queued, cursor and mark past them, one log line, no DM report", async () => {
  const s = await setup({ [idOf(1)]: threadWith({ comments: [...comments(1, 0, 3), comment(1, 5)] }) }, { at: { [peerOf(1)]: 2 } });
  await s.pollThreads();
  assert.deepEqual(s.api.commentReads(), [3]);
  assert.deepEqual(s.queued().map((i) => i.objIndex), [3, 5]);
  assert.equal(s.cursor(1), 5);
  assert.deepEqual(s.api.threadMarked(), [[idOf(1), 5]]);
  assert.equal(s.logs.filter((l) => /\b4\b/.test(l) && /missing/.test(l)).length, 1, s.logs.join("\n"));
  assert.deepEqual(s.reported, []);
});

test("out of order is logged: a page repeating an index is not taken, the cursor stays, no DM report", async () => {
  const thread = threadWith({ last: 4, page: () => [comment(1, 4), comment(1, 4, { id: "cm1x4b" })] });
  const s = await setup({ [idOf(1)]: thread }, { at: { [peerOf(1)]: 3 } });
  await s.pollThreads();
  assert.deepEqual(s.queued(), []);
  assert.equal(s.cursor(1), 3);
  assert.equal(s.logs.filter((l) => /out of order/.test(l)).length, 1, s.logs.join("\n"));
  assert.deepEqual(s.reported, []);
});

test("mark_read is sent again: a mark that failed is sent at the next sweep of the still-listed thread", async () => {
  let marks = 0;
  const s = await setup({ [idOf(1)]: threadWith({ comments: comments(1, 0, 5) }) }, { at: { [peerOf(1)]: 2 }, fail: { "threads/mark_read": () => ++marks === 1 } });
  await s.pollThreads();
  assert.equal(s.cursor(1), 5);
  await s.pollThreads();
  assert.deepEqual(s.api.threadMarked(), [[idOf(1), 5], [idOf(1), 5]]);
  assert.equal(s.queued().length, 3, "nothing queued twice");
});

test("C28 a listed thread answering 404: the others swept, one log line an hour for it", async () => {
  const s = await setup({ [idOf(1)]: { ...threadWith(), gone: true }, [idOf(2)]: threadWith({ comments: [comment(2, 0)] }) });
  await s.pollThreads();
  assert.equal(s.cursor(2), 0, "the next thread is swept");
  const gone = () => s.logs.filter((l) => l.includes(peerOf(1)) && /404|gone/.test(l)).length;
  assert.equal(gone(), 1);
  s.clock.t += 5 * 60_000;
  await s.pollThreads();
  assert.equal(gone(), 1, "not again within the hour");
  s.clock.t += 61 * 60_000;
  await s.pollThreads();
  assert.equal(gone(), 2);
});

test("a bad thread id skips that thread only, with one log line naming it", async () => {
  const s = await setup({ "not-base58!": threadWith(), [idOf(2)]: threadWith({ comments: [comment(2, 0)] }) });
  await s.pollThreads();
  assert.equal(s.cursor(2), 0);
  assert.equal(s.logs.filter((l) => l.includes("not-base58!")).length, 1, s.logs.join("\n"));
});

test("a bad cursor skips that thread with a log line; the next is swept", async () => {
  const s = await setup({ [idOf(1)]: threadWith({ comments: [comment(1, 0)] }), [idOf(2)]: threadWith({ comments: [comment(2, 0)] }) }, {
    cursorFile: { conversations: {}, threads: { [peerOf(1)]: "x" } },
  });
  await s.pollThreads();
  assert.equal(s.cursor(1), "bad");
  assert.equal(s.api.count("threads/getone"), 1, "only the good thread is read");
  assert.equal(s.cursor(2), 0);
  assert.equal(s.logs.filter((l) => l.includes(peerOf(1)) && /cursor/.test(l)).length, 1, s.logs.join("\n"));
});

test("item shape: a thread comment's queued item, every peer 32 lowercase hex", async () => {
  const s = await setup({ [idOf(1)]: threadWith({ creator: BOT, creator_name: "User A", comments: [comment(1, 0, { content: `${MENTION} hi`, attachments: [{ file_name: "a.txt", file_size: 3 }] })] }) });
  await s.pollThreads();
  const [item] = s.queued();
  assert.deepEqual(item, {
    id: "thread-comment:cm1x0", kind: "thread", peerId: `thread:${peerOf(1)}`, threadId: peerOf(1), channelId: peerOf(901),
    messageId: "cm1x0", objIndex: 0, senderId: OWNER, senderName: "User B", content: `${MENTION} hi`, attachmentCount: 1,
    postedTs: FRESH_TS + 10, firstSightBacklog: false, state: "queued", attempts: 0, nextAttemptAt: 0, enqueuedAt: NOW_MS,
  });
  for (const p of [item.threadId, item.channelId]) assert.match(p, /^[0-9a-f]{32}$/);
  assert.equal(channelOf(1), idOf(901));
});

// ---------------------------------------------------------------- Task 3 review (TC1-TC10)

test("C28 a 404 thread with a known cursor: no mark is sent, one log line an hour, under disabled and under open (TC1)", async () => {
  for (const policy of ["disabled", "open"]) {
    const s = await setup({ [idOf(1)]: { ...threadWith({ comments: comments(1, 0, 2) }), gone: true } }, { policy, at: { [peerOf(1)]: 1 } });
    for (let i = 0; i < 3; i++) {
      await s.pollThreads();
      s.clock.t += 5_000;
    }
    assert.deepEqual(s.api.threadMarked(), [], policy);
    assert.equal(s.logs.filter((l) => l.includes(peerOf(1))).length, 1, `${policy}: ${s.logs.join("\n")}`);
    assert.equal(s.cursor(1), 1, policy);
  }
});

test("C28 the 404 limit is per thread: two gone threads are each logged once (TC7)", async () => {
  const gone = (n) => ({ ...threadWith(), gone: true });
  const s = await setup({ [idOf(1)]: gone(1), [idOf(2)]: gone(2) });
  await s.pollThreads();
  for (const n of [1, 2]) assert.equal(s.logs.filter((l) => l.includes(peerOf(n))).length, 1, s.logs.join("\n"));
});

test("a failed comment read is read at the next poll: no mark is sent, the thread stays listed, comments 3-5 queued (TC1, TC2)", async () => {
  let reads = 0;
  const s = await setup({ [idOf(1)]: threadWith({ comments: comments(1, 0, 5) }) }, { at: { [peerOf(1)]: 2 }, fail: { "comments/get": () => ++reads === 1 } });
  await s.pollThreads();
  assert.deepEqual(s.api.threadMarked(), []);
  assert.equal(s.cursor(1), 2);
  await s.pollThreads();
  assert.deepEqual(s.queued().map((i) => i.objIndex), [3, 4, 5]);
  assert.deepEqual(s.api.threadMarked(), [[idOf(1), 5]]);
});

test("the page cap: a long thread marked where the sweep stopped stays listed and is read on at the next poll (TC2)", async () => {
  const s = await setup({ [idOf(1)]: threadWith({ comments: comments(1, 0, 320) }) }, { at: { [peerOf(1)]: 0 } });
  await s.pollThreads();
  const capped = 10 * 30;
  assert.equal(s.cursor(1), capped);
  assert.deepEqual(s.api.threadMarked(), [[idOf(1), capped]]);
  assert.equal(s.logs.filter((l) => /page cap/.test(l)).length, 1);
  await s.pollThreads();
  assert.equal(s.cursor(1), 320);
  assert.equal(s.queued().length, 320);
  assert.deepEqual(s.api.commentReads().slice(0, 3), [1, 31, 61], "three pages walk in order");
});

test("a queue write that fails moves no cursor: first sight stays first sight, a later page stays put, the next poll queues them (TC3)", async () => {
  const fresh = await setup({ [idOf(1)]: threadWith({ content: `${MENTION} post`, posted_ts: FRESH_TS + 5, comments: [comment(1, 0)] }) }, { queueFails: 1 });
  await fresh.pollThreads();
  assert.equal(fresh.cursors.isFirstSight("threads", peerOf(1)), true);
  assert.deepEqual(fresh.api.threadMarked(), []);
  await fresh.pollThreads();
  assert.deepEqual(fresh.ids().sort(), [`thread-comment:cm1x0`, `thread-post:${peerOf(1)}`].sort());
  assert.equal(fresh.cursor(1), 0);

  const later = await setup({ [idOf(1)]: threadWith({ comments: comments(1, 0, 4) }) }, { at: { [peerOf(1)]: 2 }, queueFails: 1 });
  await later.pollThreads();
  assert.equal(later.cursor(1), 2);
  await later.pollThreads();
  assert.deepEqual(later.queued().map((i) => i.objIndex), [3, 4]);
  assert.equal(later.cursor(1), 4);
});

test("the bot's own, deleted and system comments are never items; the cursor moves past them, on first sight and later (TC4)", async () => {
  const odd = (n, from) => [
    comment(n, from, { creator: BOT, creator_name: "User A", content: `${MENTION} me` }),
    comment(n, from + 1, { deleted: true, content: `${MENTION} gone` }),
    comment(n, from + 2, { system_message: { type: "joined" }, content: `${MENTION} sys` }),
  ];
  const s = await setup({
    [idOf(1)]: threadWith({ creator: BOT, creator_name: "User A", comments: odd(1, 0) }),
    [idOf(2)]: threadWith({ comments: [...comments(2, 0, 1), ...odd(2, 2)] }),
  }, { at: { [peerOf(2)]: 1 } });
  await s.pollThreads();
  assert.deepEqual(s.queued(), []);
  assert.deepEqual([s.cursor(1), s.cursor(2)], [2, 4]);
});

test("disabled with a known cursor moves it to the end, marks there and reads no comment (TC5)", async () => {
  const s = await setup({ [idOf(1)]: threadWith({ comments: comments(1, 0, 5) }) }, { policy: "disabled", at: { [peerOf(1)]: 2 } });
  await s.pollThreads();
  assert.equal(s.cursor(1), 5);
  assert.deepEqual(s.api.threadMarked(), [[idOf(1), 5]]);
  assert.equal(s.api.count("comments/get"), 0);
  assert.deepEqual(s.queued(), []);
});

test("C26 an old opening post is backlog, never acked; an old comment on a later sweep is not backlog (TC6)", async () => {
  const s = await setup({
    [idOf(1)]: threadWith({ content: `${MENTION} old post`, posted_ts: FRESH_TS - 3 * 3600 }),
    [idOf(2)]: threadWith({ comments: [comment(2, 0), comment(2, 1, { posted_ts: FRESH_TS - 3 * 3600 })] }),
  }, { at: { [peerOf(2)]: 0 } });
  await s.pollThreads();
  const post = s.queued().find((i) => i.id === `thread-post:${peerOf(1)}`);
  const late = s.queued().find((i) => i.id === "thread-comment:cm2x1");
  assert.deepEqual([post.firstSightBacklog, late.firstSightBacklog], [true, false]);
  assert.deepEqual(s.acked, [late.id]);
});

test("a comment without an id stops that thread's sweep with the cursor unmoved; the next thread is swept (TC7)", async () => {
  const s = await setup({
    [idOf(1)]: threadWith({ comments: [...comments(1, 0, 2), comment(1, 3, { id: "" })] }),
    [idOf(2)]: threadWith({ comments: [comment(2, 0)] }),
  }, { at: { [peerOf(1)]: 2, [peerOf(2)]: -1 } });
  await s.pollThreads();
  assert.equal(s.cursor(1), 2);
  assert.deepEqual(s.queued().map((i) => i.id), ["thread-comment:cm2x0"]);
  assert.equal(s.logs.filter((l) => l.includes(peerOf(1)) && /no id/.test(l)).length, 1, s.logs.join("\n"));
});

test("first sight out of order: nothing queued, the thread still first sight, one log line (TC7)", async () => {
  const thread = threadWith({ content: `${MENTION} post`, posted_ts: FRESH_TS + 5, last: 4, page: () => [comment(1, 4), comment(1, 4, { id: "cm1x4b" })] });
  const s = await setup({ [idOf(1)]: thread });
  await s.pollThreads();
  assert.deepEqual(s.queued(), []);
  assert.equal(s.cursors.isFirstSight("threads", peerOf(1)), true);
  assert.equal(s.logs.filter((l) => /out of order/.test(l)).length, 1, s.logs.join("\n"));
});

test("first sight with a gap: logged, never reported; marked where the cursor was saved, not at last_obj_index (TC7)", async () => {
  const s = await setup({ [idOf(1)]: threadWith({ creator: BOT, creator_name: "User A", last: 6, comments: [...comments(1, 0, 1), comment(1, 3)] }) });
  await s.pollThreads();
  assert.deepEqual(s.reported, []);
  assert.equal(s.logs.filter((l) => /missing at 2\b/.test(l)).length, 1, s.logs.join("\n"));
  assert.equal(s.cursor(1), 3);
  assert.deepEqual(s.api.threadMarked(), [[idOf(1), 3]]);
});

test("the opening post without creator_name is named by the workspace's users; a system post is no item (TC7)", async () => {
  const s = await setup({
    [idOf(1)]: threadWith({ content: `${MENTION} post`, posted_ts: FRESH_TS + 5, over: { creator_name: null } }),
    [idOf(2)]: threadWith({ content: `${MENTION} sys`, posted_ts: FRESH_TS + 5, over: { system_message: { type: "renamed" } } }),
  });
  await s.pollThreads();
  assert.deepEqual(s.queued().map((i) => [i.id, i.senderName]), [[`thread-post:${peerOf(1)}`, "User B"]]);
});

test("a bad channel id skips that thread only, with one log line (TC7)", async () => {
  const s = await setup({ [idOf(1)]: threadWith({ channel: "not-base58!", comments: [comment(1, 0)] }), [idOf(2)]: threadWith({ creator: BOT, comments: [comment(2, 0)] }) });
  await s.pollThreads();
  assert.deepEqual(s.queued().map((i) => i.id), ["thread-comment:cm2x0"]);
  assert.equal(s.cursors.isFirstSight("threads", peerOf(1)), true);
  assert.equal(s.logs.filter((l) => l.includes(peerOf(1))).length, 1, s.logs.join("\n"));
});

test("pollOnce never reads a thread; pollThreads with no threads dep makes no call (TC7)", async () => {
  const s = await setup({ [idOf(1)]: threadWith({ comments: [comment(1, 0)] }) });
  await s.pollOnce();
  assert.deepEqual(s.api.paths().filter((p) => p.startsWith("threads/") || p.startsWith("comments/")), []);
  const none = await setup({ [idOf(1)]: threadWith({ comments: [comment(1, 0)] }) }, { noThreads: true });
  await none.pollThreads();
  assert.deepEqual(none.api.calls, []);
});

test("a stuck thread logs its out-of-order or failed sweep at most once in 10 minutes (TC10)", async () => {
  const s = await setup({
    [idOf(1)]: threadWith({ last: 4, page: () => [comment(1, 4), comment(1, 4, { id: "cm1x4b" })] }),
    [idOf(2)]: threadWith({ comments: [comment(2, 3, { id: "" })] }),
  }, { at: { [peerOf(1)]: 3, [peerOf(2)]: 2 } });
  const lines = (n) => s.logs.filter((l) => l.includes(peerOf(n))).length;
  await s.pollThreads();
  s.clock.t += 5 * 60_000;
  await s.pollThreads();
  assert.deepEqual([lines(1), lines(2)], [1, 1], s.logs.join("\n"));
  s.clock.t += 6 * 60_000;
  await s.pollThreads();
  assert.deepEqual([lines(1), lines(2)], [2, 2], s.logs.join("\n"));
});
