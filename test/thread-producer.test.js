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
import { createMuteList } from "../src/mutes.js";
import { fromPeer } from "../comms-api/ids.js";
import { fileURLToPath } from "node:url";
import { createCommsClient } from "../comms-api/client.js";
import { fakeComms, threadWith, channelOf, idOf, peerOf, OWNER, BOT, STRANGER, TOKEN, WORKSPACE } from "./fake-comms.js";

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
async function setup(threads, { policy = "open", cursorFile, at = {}, users, fail, botUserIds, mutes, admits, mentionRequired, state, env = {}, queueFails = 0, noThreads = false, loadSdk } = {}) {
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
  for (const [peer, i] of Object.entries(at)) {
    await cursors.setCursor("threads", peer, i);
    // Listed where Comms lists a thread read up to its cursor: at the next index (540 T5), unless the case says.
    const t = threads[fromPeer(peer)];
    if (t && t.unreadAt === undefined) t.unreadAt = i + 1;
  }
  const acked = [];
  const reported = [];
  const threadState = state ?? producer.createThreadState?.();
  const deps = {
    client: loadSdk ? createCommsClient({ token: TOKEN, workspaceId: WORKSPACE, loadSdk, fetchImpl: api.fetchImpl }) : api.client, queue, cursors, botUserId: BOT, freshSinceTs: FRESH_TS, now, log, mutes,
    dms: createDms({ client: api.client, workspaceId: WORKSPACE, botUserId: String(BOT), log, now }),
    admits: () => true,
    reports: { retryGaps: async () => {}, report: async (r) => { reported.push(r); } },
    botSenders: createBotSenders({ client: api.client, log, now, env, botUserIds }),
    fastAck: async (item) => { acked.push(item.id); },
    threads: noThreads ? undefined : {
      policy: typeof policy === "function" ? policy : () => policy,
      admits: admits ?? (() => true),
      // The harness admits everything unless a case names its rules (Task 4's cases pass rulesOf(config)).
      mentionRequired: mentionRequired ?? (() => false),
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
  assert.deepEqual(s.logs.filter((l) => l.includes(peerOf(2))), [], "the bot's own post is no item, so nothing is dropped or logged for it");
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
  assert.equal(s.api.count("threads/getone"), 0, "a later sweep of a row not at -1 asks no getThread (TG6)");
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
    recipients: [], groups: [],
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

// ---------------------------------------------------------------- Task 4: admission before enqueue

const AGENT = 1000011; // an is_agent user other than the bot
const LISTED_BOT = 1000012; // a bot Comms does not flag, named in botUserIds
const USERS = [
  { id: OWNER, full_name: "User B", is_agent: false }, { id: BOT, full_name: "User A", is_agent: true },
  { id: STRANGER, full_name: "User C", is_agent: false }, { id: AGENT, full_name: "User D", is_agent: true },
  { id: LISTED_BOT, full_name: "User E", is_agent: false },
];
/** The thread rules as the monitor hands them, from one account's config. */
const rulesOf = (cfg) => {
  const account = { config: cfg };
  return {
    policy: () => config.groupPolicyOf(account),
    admits: (id) => config.groupAdmits(account, id),
    mentionRequired: (peer) => config.resolveRequireMention(account, peer),
  };
};
const later = (n, rows) => ({ [idOf(n)]: threadWith({ comments: [comment(n, 0), ...rows] }) });

test("C4a requireMention: an unmentioned comment is dropped, the mentioned one queued and acked, the cursor past both", async () => {
  const other = `[User C](comms-mention://${STRANGER})`; // a mention of someone else is no mention of the bot (TE4)
  const s = await setup(later(1, [comment(1, 1), comment(1, 2, { content: `${MENTION} hi` }), comment(1, 3, { content: `${other} hi` })]), { ...rulesOf({ groupPolicy: "open" }), at: { [peerOf(1)]: 0 } });
  await s.pollThreads();
  assert.deepEqual(s.ids(), ["thread-comment:cm1x2"]);
  assert.deepEqual(s.acked, ["thread-comment:cm1x2"]);
  assert.equal(s.cursor(1), 3);
});

test("C4b a no-mention channel: both comments queued, the cursor past them", async () => {
  const cfg = { groupPolicy: "open", groups: { [peerOf(901)]: { requireMention: false } } };
  const s = await setup(later(1, [comment(1, 1), comment(1, 2, { content: `${MENTION} hi` })]), { ...rulesOf(cfg), at: { [peerOf(1)]: 0 } });
  await s.pollThreads();
  assert.deepEqual(s.ids(), ["thread-comment:cm1x1", "thread-comment:cm1x2"]);
  assert.equal(s.cursor(1), 2);
});

test("C5 bot senders: an is_agent user and a botUserIds user are dropped; bots-comms.json lists both as strings", async () => {
  const stateDir = tempDir("commsbots-");
  const s = await setup(later(1, [comment(1, 1, { creator: AGENT, content: `${MENTION} a` }), comment(1, 2, { creator: LISTED_BOT, content: `${MENTION} b` })]), {
    ...rulesOf({ groupPolicy: "open" }), at: { [peerOf(1)]: 0 }, users: USERS, botUserIds: [String(LISTED_BOT)], env: { OPENCLAW_STATE_DIR: stateDir },
  });
  await s.pollThreads();
  assert.deepEqual(s.queued(), []);
  assert.equal(s.cursor(1), 2);
  const ids = JSON.parse(readFileSync(join(stateDir, "urgent", "bots-comms.json"), "utf8")).ids;
  for (const id of [AGENT, LISTED_BOT]) assert.ok(ids.includes(String(id)), `${id} in ${ids}`);
});

test("C6a allowlist: a sender among groupAllowFrom queued, one in allowFrom only dropped, the cursor past both", async () => {
  const cfg = { groupPolicy: "allowlist", groupAllowFrom: [String(OWNER)], allowFrom: [String(STRANGER)] };
  const s = await setup(later(1, [comment(1, 1, { content: `${MENTION} a` }), comment(1, 2, { creator: STRANGER, content: `${MENTION} b` })]), { ...rulesOf(cfg), at: { [peerOf(1)]: 0 } });
  await s.pollThreads();
  assert.deepEqual(s.ids(), ["thread-comment:cm1x1"]);
  assert.equal(s.cursor(1), 2);
});

test("C6b allowlist with groupAllowFrom absent, then empty: nothing queued, the cursor past the comments", async () => {
  for (const cfg of [{ groupPolicy: "allowlist", allowFrom: [String(OWNER)] }, { groupPolicy: "allowlist", groupAllowFrom: [], allowFrom: [String(OWNER)] }]) {
    const s = await setup(later(1, [comment(1, 1, { content: `${MENTION} a` })]), { ...rulesOf(cfg), at: { [peerOf(1)]: 0 } });
    await s.pollThreads();
    assert.deepEqual(s.queued(), [], JSON.stringify(cfg));
    assert.equal(s.cursor(1), 1);
  }
});

test("C6c open never reads groupAllowFrom: a sender not in it is queued", async () => {
  const s = await setup(later(1, [comment(1, 1, { content: `${MENTION} a` })]), { ...rulesOf({ groupPolicy: "open", groupAllowFrom: [String(STRANGER)] }), at: { [peerOf(1)]: 0 } });
  await s.pollThreads();
  assert.deepEqual(s.ids(), ["thread-comment:cm1x1"]);
});

test("C7 muted: the sample's live thread mute drops a mention, its expired one does not; cursors past both", async () => {
  const samplePath = fileURLToPath(new URL("./fixtures/contract/comms-muted.sample.json", import.meta.url));
  const [live, expired] = Object.keys(JSON.parse(readFileSync(samplePath, "utf8")).threads);
  const mutes = createMuteList({ path: samplePath, log: () => {}, now: () => Date.parse("2026-12-11T13:00:00Z") });
  const thread = (peer) => threadWith({ comments: [{ ...comment(0, 0), id: `c${peer.slice(-2)}0`, thread_id: fromPeer(peer) }, { ...comment(0, 1, { content: `${MENTION} hi` }), id: `c${peer.slice(-2)}1`, thread_id: fromPeer(peer) }] });
  const s = await setup({ [fromPeer(live)]: thread(live), [fromPeer(expired)]: thread(expired) }, {
    ...rulesOf({ groupPolicy: "open" }), mutes, cursorFile: { conversations: {}, threads: { [live]: 0, [expired]: 0 } },
  });
  await s.pollThreads();
  assert.deepEqual(s.queued().map((i) => i.threadId), [expired]);
  assert.deepEqual([s.cursors.getCursor("threads", live), s.cursors.getCursor("threads", expired)], [1, 1]);
});

test("one log line per rule: a page with two drops of each kind gives four lines with counts and ids, never the text", async () => {
  const stateDir = tempDir("commsbots-");
  const samplePath = fileURLToPath(new URL("./fixtures/contract/comms-muted.sample.json", import.meta.url));
  const [live] = Object.keys(JSON.parse(readFileSync(samplePath, "utf8")).threads);
  const mutes = createMuteList({ path: samplePath, log: (m) => s.logs.push(m), now: () => Date.parse("2026-12-11T13:00:00Z") });
  const rows = [
    comment(0, 1, { creator: AGENT, content: `${MENTION} secret-bot` }),
    comment(0, 2, { creator: AGENT, content: `${MENTION} secret-bot` }),
    comment(0, 3, { creator: STRANGER, content: `${MENTION} secret-stranger` }),
    comment(0, 4, { creator: STRANGER, content: `${MENTION} secret-stranger` }),
    comment(0, 5, { content: "secret-unmentioned" }),
    comment(0, 6, { content: "secret-unmentioned" }),
    comment(0, 7, { content: `${MENTION} secret-muted` }),
    comment(0, 8, { content: `${MENTION} secret-muted` }),
  ].map((c) => ({ ...c, id: `cl${c.obj_index}`, thread_id: fromPeer(live) }));
  const cfg = { groupPolicy: "allowlist", groupAllowFrom: [String(OWNER), String(AGENT)] };
  const s = await setup({ [fromPeer(live)]: threadWith({ comments: [{ ...comment(0, 0), id: "cl0", thread_id: fromPeer(live) }, ...rows] }) }, {
    ...rulesOf(cfg), mutes, users: USERS, env: { OPENCLAW_STATE_DIR: stateDir }, cursorFile: { conversations: {}, threads: { [live]: 0 } },
  });
  await s.pollThreads();
  assert.deepEqual(s.queued(), []);
  const drops = s.logs.filter((l) => /^dropped /.test(l));
  assert.equal(drops.length, 4, drops.join("\n"));
  for (const id of [AGENT, STRANGER, OWNER]) assert.ok(drops.some((l) => l.includes(String(id))), `${id}: ${drops.join("\n")}`);
  const counted = drops.filter((l) => /^dropped 2 comment\(s\)/.test(l));
  assert.equal(counted.length, 2, drops.join("\n"));
  // task-4b TF1: two comments from one sender, and the counted line names that sender once.
  assert.deepEqual(counted.map((l) => / from ([^:]+): /.exec(l)?.[1]), [String(STRANGER), String(OWNER)], drops.join("\n"));
  assert.ok(drops.some((l) => /muted/.test(l)), drops.join("\n"));
  for (const l of drops) assert.doesNotMatch(l, /secret/);
});

// ---------------------------------------------------------------- Task 3 pass 2 (TD2-TD4), taken here

test("TD2 a disabled sweep with an unmoved cursor and a later out-of-order stop each still mark at the cursor", async () => {
  const s = await setup({ [idOf(1)]: threadWith({ comments: comments(1, 0, 2) }) }, { policy: "disabled", at: { [peerOf(1)]: 2 } });
  s.api.threads[idOf(1)].stayListed = true;
  await s.pollThreads();
  assert.deepEqual(s.api.threadMarked(), [[idOf(1), 2]]);
  const o = await setup({ [idOf(1)]: threadWith({ last: 4, page: () => [comment(1, 4), comment(1, 4, { id: "cm1x4b" })] }) }, { at: { [peerOf(1)]: 3 } });
  await o.pollThreads();
  assert.deepEqual(o.api.threadMarked(), [[idOf(1), 3]]);
});

test("TD3 the order and failed lines are limited per thread, the first-sight order line too: two stuck threads each log once", async () => {
  const stuck = (n) => threadWith({ last: 4, page: () => [comment(n, 4), comment(n, 4, { id: `cm${n}x4b` })] });
  const noId = (n) => threadWith({ comments: [comment(n, 3, { id: "" })] });
  const s = await setup({ [idOf(1)]: stuck(1), [idOf(2)]: stuck(2), [idOf(3)]: noId(3), [idOf(4)]: noId(4), [idOf(5)]: { ...stuck(5), thread: { ...stuck(5).thread, creator: BOT } } }, {
    at: { [peerOf(1)]: 3, [peerOf(2)]: 3, [peerOf(3)]: 2, [peerOf(4)]: 2 },
  });
  await s.pollThreads();
  s.clock.t += 60_000;
  await s.pollThreads();
  for (const n of [1, 2, 3, 4, 5]) assert.equal(s.logs.filter((l) => l.includes(peerOf(n))).length, 1, `${n}: ${s.logs.join("\n")}`);
});

// ---------------------------------------------------------------- Task 4 review (TE1-TE3)

/** A thread seen for the first time: its opening post (fresh) and one comment, both by `by` unless named. */
const firstSight = (n, { post = `${MENTION} post`, postBy = OWNER, by = OWNER, content = `${MENTION} reply` } = {}) =>
  threadWith({ creator: postBy, content: post, posted_ts: FRESH_TS + 5, comments: [comment(n, 0, { creator: by, content })] });

test("TE1 first sight meets every rule: an unmentioned opening post is dropped while the mentioned comment is queued", async () => {
  const t = firstSight(1, { post: "no mention here" });
  t.comments.push(comment(1, 1, { content: "no mention either" })); // TF2: a first-sight comment meets the rule too
  const s = await setup({ [idOf(1)]: t }, rulesOf({ groupPolicy: "open" }));
  await s.pollThreads();
  assert.deepEqual(s.ids(), ["thread-comment:cm1x0"]);
  assert.equal(s.cursor(1), 1);
});

test("TE1 first sight: an is_agent user's opening post and comment are dropped", async () => {
  const s = await setup({ [idOf(1)]: firstSight(1, { postBy: AGENT, by: AGENT }) }, { ...rulesOf({ groupPolicy: "open" }), users: USERS, env: { OPENCLAW_STATE_DIR: tempDir("commsbots-") } });
  await s.pollThreads();
  assert.deepEqual(s.queued(), []);
  assert.equal(s.cursor(1), 0);
});

test("TE1 first sight: an opening post by a sender outside groupAllowFrom is dropped, an admitted comment queued", async () => {
  const t = firstSight(1, { postBy: STRANGER });
  t.comments.push(comment(1, 1, { creator: STRANGER, content: `${MENTION} me too` })); // TF2: a first-sight comment meets the rule too
  const s = await setup({ [idOf(1)]: t }, rulesOf({ groupPolicy: "allowlist", groupAllowFrom: [String(OWNER)] }));
  await s.pollThreads();
  assert.deepEqual(s.ids(), ["thread-comment:cm1x0"]);
  assert.equal(s.cursor(1), 1);
});

test("TE1 first sight: a muted thread's opening post and comment are dropped, the cursor at its end", async () => {
  const samplePath = fileURLToPath(new URL("./fixtures/contract/comms-muted.sample.json", import.meta.url));
  const [live] = Object.keys(JSON.parse(readFileSync(samplePath, "utf8")).threads);
  const mutes = createMuteList({ path: samplePath, log: () => {}, now: () => Date.parse("2026-12-11T13:00:00Z") });
  const t = firstSight(0);
  t.comments = t.comments.map((c) => ({ ...c, id: "cmute0", thread_id: fromPeer(live) }));
  const s = await setup({ [fromPeer(live)]: t }, { ...rulesOf({ groupPolicy: "open" }), mutes });
  await s.pollThreads();
  assert.deepEqual(s.queued(), []);
  assert.equal(s.cursors.getCursor("threads", live), 0);
});

test("TE2 the rules' order: a bot outside groupAllowFrom is dropped as a bot; an unmentioned stranger as not admitted", async () => {
  const s = await setup(later(1, [comment(1, 1, { creator: AGENT, content: "plain" }), comment(1, 2, { creator: STRANGER, content: "plain" })]), {
    ...rulesOf({ groupPolicy: "allowlist", groupAllowFrom: [String(OWNER)] }), at: { [peerOf(1)]: 0 }, users: USERS, env: { OPENCLAW_STATE_DIR: tempDir("commsbots-") },
  });
  await s.pollThreads();
  const drops = s.logs.filter((l) => /^dropped /.test(l));
  assert.deepEqual(drops.map((l) => [/from bot/.test(l), /not admitted/.test(l), /no @mention/.test(l)]), [[true, false, false], [false, true, false]], drops.join("\n"));
  assert.match(drops[0], new RegExp(String(AGENT)));
  assert.match(drops[1], new RegExp(String(STRANGER)));
});

test("TE3 prime asks about each poll's senders: an agent who joins after the first lookup is looked up again and dropped", async () => {
  const s = await setup(later(1, [comment(1, 1, { content: `${MENTION} a` })]), { ...rulesOf({ groupPolicy: "open" }), at: { [peerOf(1)]: 0 }, env: { OPENCLAW_STATE_DIR: tempDir("commsbots-") } });
  await s.pollThreads();
  assert.equal(s.api.count("workspace_users/get"), 1);
  const NEWBOT = 1000013;
  s.api.users.push({ id: NEWBOT, full_name: "User F", is_agent: true });
  const t = s.api.threads[idOf(1)];
  t.comments.push(comment(1, 2, { creator: NEWBOT, content: `${MENTION} b` }));
  t.listed = true;
  s.clock.t += 11 * 60_000;
  await s.pollThreads();
  assert.equal(s.api.count("workspace_users/get"), 2);
  assert.deepEqual(s.ids(), ["thread-comment:cm1x1"]);
  assert.equal(s.cursor(1), 2);
});

// ---------------------------------------------------------------- Task 5: the cap, the order and the rechecks

/** Opening-post-only threads 1..n, listed at -1 with direct_mention, staying listed after a mark (the backstop case). */
const postOnly = (n, over = {}) => Object.fromEntries(Array.from({ length: n }, (_, k) => [idOf(k + 1), threadWith({ creator: BOT, creator_name: "User A", directMention: true, stayListed: true, unreadAt: -1, ...over })]));
const seen = (n) => Object.fromEntries(Array.from({ length: n }, (_, k) => [peerOf(k + 1), -1]));
const getones = (s) => s.api.calls.filter((c) => c.path === "threads/getone").map((c) => c.query.id);
const leftLines = (s) => s.logs.filter((l) => /threads? left/.test(l));

test("C22 the cap, round robin: 20 a poll, one 'left' line, the next poll starts after the last swept and wraps", async () => {
  const threads = postOnly(25);
  threads[idOf(22)].comments.push(comment(22, 0, { content: `${MENTION} hi` }));
  const s = await setup(threads, { at: seen(25) });
  await s.pollThreads();
  assert.deepEqual(getones(s), Array.from({ length: 20 }, (_, k) => idOf(k + 1)));
  assert.deepEqual(leftLines(s).length, 1);
  assert.match(leftLines(s)[0], /\b5 threads left/);
  assert.deepEqual(s.queued(), []);
  assert.equal(s.api.count("comments/get"), 0, "a recheck reads comments only when the end has passed the cursor");
  s.clock.t += 61_000;
  await s.pollThreads();
  assert.deepEqual(getones(s).slice(20), [21, 22, 23, 24, 25, ...Array.from({ length: 15 }, (_, k) => k + 1)].map(idOf));
  assert.deepEqual(s.ids(), ["thread-comment:cm22x0"]);
  assert.equal(leftLines(s).length, 1, "the left line at most once in 10 minutes");
  s.clock.t += 10 * 60_000;
  await s.pollThreads();
  assert.equal(leftLines(s).length, 2);
});

test("C22 a row answering 404 every poll takes its turn and the rest are swept", async () => {
  const threads = postOnly(21);
  threads[idOf(3)].gone = true;
  const s = await setup(threads, { at: seen(21) });
  await s.pollThreads();
  assert.equal(getones(s).length, 20);
  s.clock.t += 61_000;
  await s.pollThreads();
  assert.equal(getones(s)[20], idOf(21), "the row after the cut comes first");
  assert.ok(getones(s).slice(20).includes(idOf(3)), "the 404 row takes its turn again");
});

test("C22 a row waiting for its recheck takes no place: 21 rows, one not due, 20 swept, no 'left' line", async () => {
  const s = await setup(postOnly(21), { at: seen(21) });
  s.state.rechecks.set(peerOf(7), { at: NOW_MS, mentioned: true });
  await s.pollThreads();
  assert.equal(getones(s).length, 20);
  assert.ok(!getones(s).includes(idOf(7)));
  assert.deepEqual(leftLines(s), []);
});

test("C23 an opening-post-only thread: first sight queues it and marks at -1; rechecked after a minute, not before", async () => {
  const s = await setup({ [idOf(1)]: threadWith({ content: `${MENTION} post`, posted_ts: FRESH_TS + 5, directMention: true, stayListed: true }) });
  await s.pollThreads();
  assert.deepEqual(s.ids(), [`thread-post:${peerOf(1)}`]);
  assert.deepEqual(s.api.threadMarked(), [[idOf(1), -1]]);
  s.clock.t += 30_000;
  await s.pollThreads();
  assert.equal(s.api.count("threads/getone"), 1, "no recheck at +30 s");
  assert.equal(s.api.count("comments/get"), 0);
  s.clock.t += 31_000;
  s.api.threads[idOf(1)].comments.push(comment(1, 0, { content: `${MENTION} reply` }));
  await s.pollThreads();
  assert.equal(s.api.count("threads/getone"), 2, "one recheck at +61 s");
  assert.deepEqual(s.ids(), [`thread-post:${peerOf(1)}`, "thread-comment:cm1x0"]);
  assert.deepEqual(s.api.threadMarked().at(-1), [idOf(1), 0]);
  assert.equal(s.cursor(1), 0);
  s.clock.t += 30_000;
  await s.pollThreads();
  assert.equal(s.api.count("threads/getone"), 2, "timed from the last check: none 30 s after the recheck (TG2)");
});

test("C23 without direct_mention: no recheck at +61 s or +5 min, one at +10 min; direct_mention turning on is rechecked a minute after the last check", async () => {
  const s = await setup({
    [idOf(1)]: threadWith({ creator: BOT, creator_name: "User A", stayListed: true }),
    [idOf(2)]: threadWith({ creator: BOT, creator_name: "User A", stayListed: true }),
  });
  await s.pollThreads();
  assert.equal(getones(s).length, 2);
  for (const step of [61_000, 4 * 60_000]) {
    s.clock.t += step;
    await s.pollThreads();
  }
  assert.equal(getones(s).length, 2, "nothing rechecked inside 10 minutes");
  s.api.threads[idOf(2)].directMention = true; // at about +5 min
  s.clock.t += 60_000;
  await s.pollThreads();
  assert.deepEqual(getones(s).slice(2), [idOf(2)], "the mention turned on is rechecked a minute after its last check");
  s.clock.t += 5 * 60_000; // +11 min from the first check
  await s.pollThreads();
  assert.ok(getones(s).slice(3).includes(idOf(1)), "the quiet one at 10 minutes");
});

test("disabled at -1: marked at -1 and off the list; staying listed, rechecked at 10 min, then a comment moves the cursor, nothing queued", async () => {
  const off = await setup({ [idOf(1)]: threadWith() }, { policy: "disabled" });
  await off.pollThreads();
  assert.equal(off.cursor(1), -1);
  assert.deepEqual(off.api.threadMarked(), [[idOf(1), -1]]);
  assert.equal(off.api.threads[idOf(1)].listed, false);

  const s = await setup({ [idOf(1)]: threadWith({ stayListed: true }) }, { policy: "disabled" });
  await s.pollThreads();
  s.clock.t += 30_000;
  await s.pollThreads();
  assert.equal(s.api.count("threads/getone"), 1, "no getone at +30 s");
  s.clock.t += 10 * 60_000;
  s.api.threads[idOf(1)].comments.push(comment(1, 0, { content: `${MENTION} hi` }));
  await s.pollThreads();
  assert.equal(s.api.count("threads/getone"), 2);
  assert.equal(s.cursor(1), 0);
  assert.deepEqual(s.api.threadMarked().at(-1), [idOf(1), 0]);
  assert.deepEqual(s.queued(), []);
});

test("C21 the list contained: a failing get_unread, then a client whose SDK will not load, each resolve with one line; no more lines within 10 minutes", async () => {
  const s = await setup({ [idOf(1)]: threadWith() }, { fail: { "threads/get_unread": true } });
  await s.pollThreads();
  s.clock.t += 60_000;
  await s.pollThreads();
  assert.equal(s.logs.length, 1, s.logs.join("\n"));
  const n = await setup({ [idOf(1)]: threadWith() }, { loadSdk: async () => { throw new Error("no @todoist/comms-sdk on this box"); } });
  await n.pollThreads();
  n.clock.t += 9 * 60_000;
  await n.pollThreads();
  assert.equal(n.logs.length, 1, n.logs.join("\n"));
  assert.match(n.logs[0], /comms-sdk/);
});

// ---------------------------------------------------------------- Task 5 review (TG1-TG6)

test("TG1 the order is by thread peer, whatever order Comms lists them in", async () => {
  const threads = {};
  for (const n of [3, 1, 2]) threads[idOf(n)] = threadWith({ creator: BOT, creator_name: "User A" });
  const s = await setup(threads);
  assert.deepEqual(Object.keys(threads), [3, 1, 2].map(idOf), "the fake lists them out of peer order");
  await s.pollThreads();
  assert.deepEqual(getones(s), [1, 2, 3].map(idOf));
});

test("TG3 a list entry that is not a row is skipped with one line; the rest are swept and pollThreads resolves", async () => {
  const s = await setup({ [idOf(1)]: threadWith({ comments: [comment(1, 0)] }) });
  // The client refuses such a list itself today (the SDK's schema); the producer must not rest on that.
  const real = s.deps.client;
  s.deps.client = { ...real, getUnreadThreads: async (signal) => [null, ...(await real.getUnreadThreads(signal))] };
  await s.pollThreads();
  assert.equal(s.cursor(1), 0, s.logs.join("\n"));
  assert.equal(s.logs.length, 1, s.logs.join("\n"));
});

test("TG5 a cut-off: a cut list read logs the stop line only; a sweep cut in row 3 of 6 counts as taken and the next poll starts after it", async () => {
  const cut = new AbortController();
  cut.abort(new DOMException("the thread phase's budget", "TimeoutError"));
  const s = await setup(Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [idOf(n), threadWith({ creator: BOT, creator_name: "User A" })])));
  s.deps.abortSignal = cut.signal;
  await s.pollThreads();
  assert.deepEqual(s.logs.map((l) => /^thread phase stopped/.test(l)), [true], s.logs.join("\n"));
  assert.match(s.logs[0], /unread threads not read/);

  const budget = new AbortController();
  s.deps.abortSignal = budget.signal;
  s.api.over["threads/getone"] = (call) => {
    if (call.query.id === idOf(3)) budget.abort(new DOMException("the thread phase's budget", "TimeoutError"));
    return { id: call.query.id, ...s.api.threads[call.query.id].thread, last_obj_index: -1 };
  };
  s.logs.length = 0;
  await s.pollThreads();
  assert.deepEqual(getones(s), [1, 2, 3].map(idOf));
  assert.equal(s.logs.length, 1, s.logs.join("\n"));
  assert.match(s.logs[0], /^thread phase stopped .*: 4 thread sweeps left$/);
  assert.equal(s.cursors.isFirstSight("threads", peerOf(3)), true);
  s.deps.abortSignal = undefined;
  await s.pollThreads();
  assert.deepEqual(getones(s).slice(3), [4, 5, 6, 3].map(idOf));
});

test("TG4 the stop line counts what was taken, also when more are listed than the cap", async () => {
  const budget = new AbortController();
  const s = await setup(postOnly(25), { at: seen(25) });
  s.deps.abortSignal = budget.signal;
  s.api.over["threads/getone"] = (call) => {
    if (call.query.id === idOf(1)) budget.abort(new DOMException("the thread phase's budget", "TimeoutError"));
    return { id: call.query.id, ...s.api.threads[call.query.id].thread, last_obj_index: -1 };
  };
  await s.pollThreads();
  const stop = s.logs.filter((l) => /^thread phase stopped/.test(l));
  assert.equal(stop.length, 1, s.logs.join("\n"));
  assert.match(stop[0], /: 20 thread sweeps left$/);
  assert.deepEqual(leftLines(s), [], "no 'left' line after a cut");
});

test("TG6 the list line: per error text, and again after 10 minutes", async () => {
  const s = await setup({ [idOf(1)]: threadWith() }, { fail: { "threads/get_unread": true } });
  await s.pollThreads();
  s.clock.t += 60_000;
  s.api.fail = {};
  s.api.over["threads/get_unread"] = () => new Response(JSON.stringify({ error_code: 19, error_string: "another refusal" }), { status: 400 });
  await s.pollThreads();
  assert.equal(s.logs.length, 2, s.logs.join("\n"));
  delete s.api.over["threads/get_unread"];
  s.api.fail = { "threads/get_unread": true };
  s.clock.t += 8 * 60_000;
  await s.pollThreads();
  assert.equal(s.logs.length, 2, "the first text not again inside 10 minutes");
  s.clock.t += 3 * 60_000;
  await s.pollThreads();
  assert.equal(s.logs.length, 3, s.logs.join("\n"));
  assert.equal(s.logs[0], s.logs[2]);
});

test("TG6 a recheck compares the thread's end with the cursor: at 2 nothing is read, at 5 one read from 3; an end below -1 is no recheck", async () => {
  const t = threadWith({ creator: BOT, creator_name: "User A", comments: comments(1, 0, 2), directMention: true, stayListed: true, unreadAt: -1 });
  const s = await setup({ [idOf(1)]: t }, { at: { [peerOf(1)]: 2 } });
  await s.pollThreads();
  assert.deepEqual([s.api.count("threads/getone"), s.api.count("comments/get")], [1, 0]);
  t.comments.push(...comments(1, 3, 5));
  s.clock.t += 61_000;
  await s.pollThreads();
  assert.deepEqual(s.api.commentReads(), [3]);
  assert.equal(s.cursor(1), 5);
  t.last = -2; // the SDK refuses a non-number itself; an integer below -1 reaches the producer's own check
  s.clock.t += 61_000;
  await s.pollThreads();
  assert.equal(s.api.count("comments/get"), 1, "an end below -1 reads nothing");
  assert.equal(s.logs.filter((l) => /last_obj_index/.test(l)).length, 1, s.logs.join("\n"));
  t.last = 7.5; // a number that is no integer passes the SDK; past the cursor, it would read from 6 (TH4)
  s.clock.t += 11 * 60_000;
  await s.pollThreads();
  assert.equal(s.api.count("comments/get"), 1, "an end that is no integer reads nothing");
  assert.equal(s.logs.filter((l) => /last_obj_index/.test(l)).length, 2, s.logs.join("\n"));
});

/** 25 threads at first sight, all due; the mark of thread `cutAt` fires the phase's budget and is answered. */
async function markCut(cutAt) {
  const budget = new AbortController();
  const s = await setup(Object.fromEntries(Array.from({ length: 25 }, (_, k) => [idOf(k + 1), threadWith({ creator: BOT, creator_name: "User A" })])));
  s.deps.abortSignal = budget.signal;
  s.api.over["threads/mark_read"] = (call) => {
    if (call.body.thread_id === idOf(cutAt)) budget.abort(new DOMException("the thread phase's budget", "TimeoutError"));
    s.api.threads[call.body.thread_id].listed = false;
    return { status: "ok" };
  };
  await s.pollThreads();
  return s;
}

test("TH1 a cut-off the mark swallows, more due than the cap: the stop line counts what was taken and not swept, no 'left' line", async () => {
  const s = await markCut(3);
  assert.deepEqual(getones(s), [1, 2, 3].map(idOf));
  assert.equal(s.logs.length, 1, s.logs.join("\n"));
  assert.match(s.logs[0], /^thread phase stopped .*: 17 thread sweeps left$/);
});

test("TH2 a cut-off in the mark of the last row taken: one stop line, no 'left' line beside it", async () => {
  const s = await markCut(20);
  assert.equal(getones(s).length, 20);
  assert.deepEqual(leftLines(s), [], s.logs.join("\n"));
  assert.equal(s.logs.length, 1, s.logs.join("\n"));
  assert.match(s.logs[0], /^thread phase stopped .*: 0 thread sweeps left$/);
});

test("TG6 a row gone from the list leaves the recheck times", async () => {
  const s = await setup({ [idOf(1)]: threadWith({ creator: BOT, creator_name: "User A", stayListed: true, unreadAt: -1 }), [idOf(2)]: threadWith({ creator: BOT, creator_name: "User A", stayListed: true, unreadAt: -1 }) });
  await s.pollThreads();
  assert.deepEqual([...s.state.rechecks.keys()].sort(), [peerOf(1), peerOf(2)]);
  s.api.threads[idOf(2)].listed = false;
  await s.pollThreads();
  assert.deepEqual([...s.state.rechecks.keys()], [peerOf(1)]);
});

test("TG5 a cut-off the mark swallows: the loop stops before the next sweep, and the next poll starts after the cut row", async () => {
  const budget = new AbortController();
  const s = await setup(Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [idOf(n), threadWith({ creator: BOT, creator_name: "User A" })])));
  s.deps.abortSignal = budget.signal;
  s.api.over["threads/mark_read"] = (call) => {
    if (call.body.thread_id === idOf(3)) budget.abort(new DOMException("the thread phase's budget", "TimeoutError"));
    const t = s.api.threads[call.body.thread_id];
    t.listed = false;
    return { status: "ok" };
  };
  await s.pollThreads();
  assert.deepEqual(getones(s), [1, 2, 3].map(idOf));
  assert.equal(s.logs.length, 1, s.logs.join("\n"));
  assert.match(s.logs[0], /: 3 thread sweeps left$/);
  s.deps.abortSignal = undefined;
  delete s.api.over["threads/mark_read"];
  await s.pollThreads();
  assert.deepEqual(getones(s).slice(3), [4, 5, 6].map(idOf));
});

// ---------------------------------------------------------------- comms-plugin-576: the trigger's audience

test("A7 a thread item carries the comment's recipients and groups, the opening post the thread's; a row without them, []", async () => {
  const s = await setup({
    [idOf(1)]: threadWith({
      content: `${MENTION} look`, posted_ts: FRESH_TS + 5, over: { recipients: [1000005], groups: ["EVERYONE"] },
      comments: [comment(1, 0, { content: `${MENTION} hi`, recipients: [1000004], groups: ["g1"] }), comment(1, 1, { content: `${MENTION} again` })],
    }),
    // A thread answered without the two fields (undefined is left out of the JSON): its opening post's are [] too.
    [idOf(2)]: threadWith({ content: `${MENTION} bare`, posted_ts: FRESH_TS + 5, over: { recipients: undefined, groups: undefined } }),
  });
  await s.pollThreads();
  const byId = Object.fromEntries(s.queued().map((i) => [i.id, [i.recipients, i.groups]]));
  assert.deepEqual(byId, {
    [`thread-post:${peerOf(1)}`]: [[1000005], ["EVERYONE"]],
    "thread-comment:cm1x0": [[1000004], ["g1"]],
    "thread-comment:cm1x1": [[], []],
    [`thread-post:${peerOf(2)}`]: [[], []],
  });
});

test("641 T6 a queued item keeps its own copy of the trigger's lists: a later change to the row read from Comms doesn't reach it", async () => {
  const s = await setup({ [idOf(1)]: threadWith({ comments: [comment(1, 0, { content: `${MENTION} hi`, recipients: [1000004], groups: ["g1"] })] }) });
  let rows;
  const { client } = s.deps;
  s.deps.client = { ...client, getComments: async (...args) => (rows = await client.getComments(...args)) };
  await s.pollThreads();
  rows[0].recipients.push(1000009);
  rows[0].groups.push("g9");
  assert.deepEqual(s.queued().filter((i) => i.id === "thread-comment:cm1x0").map((i) => [i.recipients, i.groups]), [[[1000004], ["g1"]]]);
});
