// The producer: which conversations are read, what is queued, where the cursor and the read mark go. The real Comms
// client, DM gate, queue and cursor stores run over test/fake-comms.js.
import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQueueStore } from "../src/queue.js";
import { createCursorStore } from "../src/state.js";
import { createProducer, MAX_PAGES_PER_POLL } from "../src/producer.js";
import { readForward } from "../src/pages.js";
import { createBotSenders, MISS_REFRESH_MS } from "../src/bot-senders.js";
import { createMuteList } from "../src/mutes.js";
import { createDms, ownersOf } from "../src/dms.js";
import { fakeComms, dmWith, idOf, peerOf, DM, DM_ROWS, OPEN_CHANNEL, PEER, OWNER, BOT, STRANGER, WORKSPACE } from "./fake-comms.js";

// Every temp folder this file makes is removed after its tests, pass or fail.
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

const row = (obj_index, over = {}) => ({ id: `m${obj_index}`, obj_index, creator: OWNER, creator_name: "User B", posted_ts: FRESH_TS + 1 + obj_index, content: `text ${obj_index}`, system_message: null, deleted: false, ...over });
/** Rows from..to, all fresh and from the owner. */
const run = (from, to, over = {}) => Array.from({ length: to - from + 1 }, (_, i) => row(from + i, over));
const recorded = (over = {}) => ({ [DM.id]: { getone: DM, rows: DM_ROWS.map((r) => ({ ...r, ...over })) } });

/** `poll()` makes a new producer each time, as monitor.js does for each cycle. */
async function setup(conversations, { config = { dmPolicy: "allowlist", allowFrom: [String(OWNER)] }, at = {}, cursorFile, users, fail, botSenders, botUserIds, mutes, fastAck, abortSignal, queue, cursors } = {}) {
  const dir = tempDir("commsp-");
  const api = fakeComms({ conversations, users, fail });
  const clock = { t: NOW_MS };
  const logs = [];
  const log = (m) => logs.push(m);
  const now = () => clock.t;
  const cursorPath = join(dir, "cursors.json");
  if (cursorFile) writeFileSync(cursorPath, JSON.stringify(cursorFile));
  queue ??= createQueueStore(join(dir, "queue.json"));
  if (!cursors) {
    cursors = createCursorStore(cursorPath);
    await queue.load();
    await cursors.load();
    for (const [peer, i] of Object.entries(at)) await cursors.setCursor("conversations", peer, i);
  }
  const acked = [];
  const reported = [];
  const owners = ownersOf(config);
  const deps = {
    client: api.client, queue, cursors, botUserId: BOT, freshSinceTs: FRESH_TS, now, log, abortSignal, mutes,
    dms: createDms({ client: api.client, workspaceId: WORKSPACE, botUserId: String(BOT), log, now }),
    admits: (senderId) => owners.has(String(senderId)),
    reports: { retryGaps: async () => {}, report: async (r) => { reported.push({ ...r, cursor: cursors.getCursor("conversations", r.peer) }); } },
    botSenders: botSenders ?? createBotSenders({ client: api.client, log, now, env: {}, botUserIds }),
    fastAck: fastAck ?? (async (item) => { acked.push(item.id); }),
  };
  return {
    dir, api, clock, logs, queue, cursors, acked, reported, deps,
    poll: () => createProducer(deps).pollOnce(),
    queued: () => queue.itemsInState("queued").map((i) => i.messageId),
    cursor: (peer = PEER) => cursors.getCursor("conversations", peer),
  };
}

// ------------------------------------------------------------------- peers

test("peer ids: the queued item's peer is the conversation's hex peer, and its message id the API's", async () => {
  const s = await setup(recorded());
  await s.poll();
  const items = s.queue.itemsInState("queued");
  assert.deepEqual([...new Set(items.map((i) => i.peerId))], [`conv:${PEER}`]);
  assert.deepEqual([...new Set(items.map((i) => i.conversationId))], [PEER]);
  assert.deepEqual(items.map((i) => [i.id, i.messageId]).sort(), DM_ROWS.map((r) => [`conv-msg:${r.id}`, r.id]).sort());
  assert.deepEqual([items[0].kind, items[0].senderId, items[0].senderName], ["conv", OWNER, "User B"]);
});

test("peer ids: the cursor file's key is the peer", async () => {
  const s = await setup(recorded());
  await s.poll();
  assert.deepEqual(JSON.parse(readFileSync(join(s.dir, "cursors.json"), "utf8")).conversations, { [PEER]: 2 });
});

test("peer ids: queue.json and cursors.json never hold the base58 conversation id", async () => {
  const s = await setup(recorded());
  await s.poll();
  const files = readdirSync(s.dir);
  assert.deepEqual(files.sort(), ["cursors.json", "queue.json"]);
  assert.deepEqual(files.filter((f) => readFileSync(join(s.dir, f), "utf8").includes(DM.id)), []);
});

test("a conversation id that isn't base58 is logged and skipped; the next one is still read", async () => {
  const s = await setup({ "0OIl": dmWith(OWNER, run(0, 0)), ...recorded() });
  await s.poll();
  assert.equal(s.logs.filter((l) => /0OIl/.test(l)).length, 1);
  assert.equal(s.queued().length, 3);
  assert.deepEqual(s.api.calls.filter((c) => c.query.id === "0OIl" || c.query.conversation_id === "0OIl"), []);
});

// ------------------------------------------------------------------- which paths, which conversations

test("threads: the producer calls no thread endpoint", async () => {
  const s = await setup(recorded());
  await s.poll();
  assert.deepEqual(s.api.paths().sort(), ["conversation_messages/get", "conversations/get_unread", "conversations/getone", "conversations/mark_read", "workspace_users/get"]);
});

test("second conversation (titled, not private, the same two people): never read, marked or queued", async () => {
  const s = await setup({ [OPEN_CHANNEL.id]: { getone: OPEN_CHANNEL, rows: run(0, 2) } });
  await s.poll();
  assert.deepEqual([s.api.reads(), s.api.marked(), s.queued()], [[], [], []]);
});

test("an unread row whose getone fails or answers nothing admits nothing; a failed one is asked again next poll", async () => {
  const none = await setup({ [DM.id]: { getone: null, rows: DM_ROWS } });
  await none.poll();
  assert.deepEqual([none.api.reads(), none.queued(), none.cursor()], [[], [], -Infinity]);

  const s = await setup(recorded(), { at: { [PEER]: 0 }, fail: { "conversations/getone": true } });
  await s.poll();
  assert.deepEqual([s.api.reads(), s.queued(), s.cursor(), s.api.marked()], [[], [], 0, []]);
  s.api.fail = {};
  await s.poll();
  assert.equal(s.queued().length, 2);
  assert.equal(s.cursor(), 2);
});

test("one conversation that fails does not stop the next", async () => {
  const s = await setup({ [idOf(1)]: dmWith(OWNER, run(0, 1)), [idOf(2)]: dmWith(OWNER, [row(0, { id: "other" })]) }, {
    fail: { "conversation_messages/get": ({ query }) => query.conversation_id === idOf(1) },
  });
  await s.poll();
  assert.deepEqual(s.queued(), ["other"]);
});

// ------------------------------------------------------------------- mark read

test("mark read: after a sweep, at the highest index fetched, by the API's id", async () => {
  const s = await setup(recorded());
  await s.poll();
  assert.deepEqual(s.api.marked(), [[DM.id, 2]]);
});

test("mark read: the bot's own row at the top counts", async () => {
  const s = await setup({ [DM.id]: { getone: DM, rows: [...DM_ROWS, { ...DM_ROWS[0], id: "own", obj_index: 3, creator: BOT }] } });
  await s.poll();
  assert.deepEqual(s.api.marked(), [[DM.id, 3]]);
  assert.equal(s.queue.has("conv-msg:own"), false);
});

test("mark read: once per new highest index, and only after the cursor is saved", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, run(0, 44)) }, { at: { [PEER]: 4 } });
  const set = s.cursors.setCursor;
  const order = [];
  s.cursors.setCursor = async (...a) => { await set(...a); order.push(a[2]); };
  const mark = s.deps.client.markConversationRead;
  s.deps.client = { ...s.deps.client, markConversationRead: async (...a) => { order.push("mark"); return mark(...a); } };
  await s.poll();
  await s.poll();
  assert.deepEqual(order, [34, 44, "mark"]);
  s.api.conversations[DM.id].rows.push(row(45));
  await s.poll();
  assert.deepEqual(s.api.marked(), [[DM.id, 44], [DM.id, 45]]);
});

test("mark read: an empty conversation is not marked, and a failed mark is logged", async () => {
  const empty = await setup({ [DM.id]: dmWith(OWNER, []) });
  await empty.poll();
  assert.deepEqual([empty.api.marked(), empty.cursor()], [[], -1]);
  const s = await setup(recorded(), { fail: { "conversations/mark_read": true } });
  await s.poll();
  assert.equal(s.queued().length, 3);
  assert.equal(s.logs.filter((l) => l.startsWith(`conv:${PEER} could not be marked read at 2: `)).length, 1);
});

test("mark read: a later page that fails still leaves the pages before it marked", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, run(0, 44)) }, { at: { [PEER]: -1 }, fail: { "conversation_messages/get": ({ query }) => query.from_obj_index === "30" } });
  await s.poll();
  assert.deepEqual([s.cursor(), s.api.marked()], [29, [[DM.id, 29]]]);
});

// ------------------------------------------------------------------- who and what is queued

test("system messages and deleted rows, and the bot's own, are never queued; the cursor passes them", async () => {
  const rows = [row(0, { creator: BOT }), row(1, { system_message: { type: "USER_ADDED" } }), row(2, { deleted: true }), row(3, { system_message: "" }), row(4), row(5, { system_message: undefined, deleted: undefined })];
  // The bot is in allowFrom and not known as an agent, so only the own-row rule can drop its row.
  const s = await setup({ [DM.id]: dmWith(OWNER, rows) }, { config: { allowFrom: [OWNER, BOT] }, fail: { "workspace_users/get": true } });
  await s.poll();
  assert.deepEqual(s.queued(), ["m4", "m5"]);
  assert.equal(s.cursor(), 5);
  // Passed over as the bot's own, not dropped as a stranger's.
  assert.deepEqual(s.logs.filter((l) => /\bdropped\b/.test(l)), []);
});

test("admission: a DM from a sender not in allowFrom is not queued or acked", async () => {
  const s = await setup({ [DM.id]: { getone: { ...DM, user_ids: [STRANGER, BOT] }, rows: DM_ROWS.map((r) => ({ ...r, posted_ts: FRESH_TS + 1, creator: STRANGER })) } });
  await s.poll();
  assert.deepEqual([s.queued().length, s.acked.length], [0, 0]);
  const drops = s.logs.filter((l) => l.startsWith("dropped "));
  assert.equal(drops.length, 1, "one line for the page, not one per message");
  assert.match(drops[0], /^dropped 3 message\(s\) in conv:\w+ from 1000009: not in allowFrom$/);
});

test("admission: the cursor passes that stranger's messages, and they are marked read", async () => {
  const s = await setup({ [DM.id]: { getone: { ...DM, user_ids: [STRANGER, BOT] }, rows: DM_ROWS.map((r) => ({ ...r, creator: STRANGER })) } });
  await s.poll();
  assert.deepEqual([s.cursor(), s.api.marked()], [2, [[DM.id, 2]]]);
});

const owner = [String(OWNER)];
for (const [what, config, want] of [
  ["allowlist", { dmPolicy: "allowlist", allowFrom: owner }, ["mine"]],
  ["open", { dmPolicy: "open", allowFrom: owner }, ["mine"]],
  ["open with *", { dmPolicy: "open", allowFrom: ["*"] }, ["mine", "theirs"]],
  ["pairing", { dmPolicy: "pairing", allowFrom: owner }, ["mine"]],
  ["no dmPolicy", { allowFrom: owner }, ["mine"]],
  ["disabled", { dmPolicy: "disabled", allowFrom: owner }, []],
  ["an empty allowFrom", { dmPolicy: "allowlist", allowFrom: [] }, []],
  ['allowFrom ["*"]', { dmPolicy: "allowlist", allowFrom: ["*"] }, []],
]) {
  test(`admission by policy: ${what} queues ${["nobody", "the owner only", "everybody"][want.length]}`, async () => {
    const s = await setup({ [idOf(1)]: dmWith(OWNER, [row(0, { id: "mine" })]), [idOf(2)]: dmWith(STRANGER, [row(0, { id: "theirs", creator: STRANGER })]) }, { config });
    await s.poll();
    assert.deepEqual([s.queued(), s.acked], [want, want.map((id) => `conv-msg:${id}`)]);
    assert.deepEqual([s.cursor(peerOf(1)), s.cursor(peerOf(2))], [0, 0]);
  });
}

test("admission: a row in someone else's DM is not queued, even from an allowFrom id; the cursor passes it", async () => {
  const s = await setup({ [idOf(1)]: dmWith(STRANGER, [row(0, { id: "odd" })]), [idOf(2)]: dmWith(OWNER, [row(0, { id: "mine" })]) });
  await s.poll();
  assert.deepEqual([s.queued(), s.acked, s.cursor(peerOf(1))], [["mine"], ["conv-msg:mine"], 0]);
});

test("first sight: a message posted in the window's first second is fresh", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, [row(0, { posted_ts: FRESH_TS }), row(1, { posted_ts: FRESH_TS - 1 })]) });
  await s.poll();
  assert.deepEqual(s.queue.itemsInState("queued").map((i) => [i.messageId, i.firstSightBacklog]), [["m0", false], ["m1", true]]);
});

test("logs name a conversation by its peer, never the API's id", async () => {
  const s = await setup({ [idOf(1)]: { getone: { private: false, title: "x", user_ids: [OWNER, BOT] }, rows: [] }, [idOf(2)]: dmWith(OWNER, [row(0)]) }, { fail: { "conversation_messages/get": true } });
  await s.poll();
  const lines = s.logs.filter((l) => l.startsWith("conversation "));
  assert.deepEqual(lines.map((l) => l.split(" ")[1]), [`conv:${peerOf(1)}`, `conv:${peerOf(2)}`]);
  assert.ok(lines.every((l) => !l.includes(idOf(1)) && !l.includes(idOf(2))), lines.join("\n"));
});

test("admission: a message with no creator, or an odd one, is nobody's, whatever allowFrom holds", async () => {
  const rows = [undefined, null, "", String(OWNER), 1.5].map((creator, i) => row(i, { creator }));
  const s = await setup({ [DM.id]: dmWith(OWNER, [...rows, row(5)]) }, { config: { allowFrom: ["undefined", "null", "", "1.5", String(OWNER)] } });
  await s.poll();
  assert.deepEqual([s.queued(), s.cursor()], [["m5"], 5]);
});

// ------------------------------------------------------------------- pages: newest and forward

test("enqueues a fresh message at obj_index 0, not flagged as backlog", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, [row(0)]) });
  await s.poll();
  assert.equal(s.queue.get("conv-msg:m0").firstSightBacklog, false);
  assert.equal(s.queue.get("conv-msg:m0").objIndex, 0);
});

test("first-sight backlog items are enqueued flagged, not dropped", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, [row(0, { posted_ts: FRESH_TS - 5000 })]) });
  await s.poll();
  assert.equal(s.queue.get("conv-msg:m0").firstSightBacklog, true);
});

test("a conversation with no cursor reads the newest page only, and baselines on it", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, [...run(0, 19, { posted_ts: FRESH_TS - 9000 }), ...run(20, 39)]) });
  await s.poll();
  assert.deepEqual(s.api.reads(), [null]);
  assert.equal(s.queued().length, 30);
  assert.equal(s.queue.get("conv-msg:m10").firstSightBacklog, true);
  assert.equal(s.queue.get("conv-msg:m39").firstSightBacklog, false);
  assert.equal(s.cursor(), 39);
  assert.deepEqual(s.reported, []);
});

test("second poll is a no-op: the cursor bounds the refetch", async () => {
  const s = await setup(recorded());
  await s.poll();
  await s.poll();
  assert.equal(s.queued().length, 3);
  assert.deepEqual(s.api.reads(), [null, 3]);
  assert.deepEqual(s.reported, []);
});

test("a burst above the cursor is paged forward, not truncated to the newest window", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, run(0, 75)) }, { at: { [PEER]: 30 } });
  await s.poll();
  assert.deepEqual(s.queued(), run(31, 75).map((m) => m.id));
  assert.equal(s.cursor(), 75);
  assert.deepEqual(s.api.reads(), [31, 61]);
  assert.deepEqual(s.reported, []);
});

test("pagination stops at MAX_PAGES_PER_POLL and the next poll resumes exactly where it stopped", async () => {
  const cap = 30 * MAX_PAGES_PER_POLL;
  const s = await setup({ [DM.id]: dmWith(OWNER, run(0, cap + 9)) }, { at: { [PEER]: -1 } });
  await s.poll();
  assert.deepEqual([s.queued().length, s.cursor()], [cap, cap - 1]);
  assert.match(s.logs.join("\n"), /page cap/);
  await s.poll();
  assert.deepEqual([s.queued().length, s.cursor()], [cap + 10, cap + 9]);
});

// ------------------------------------------------------------------- pages that don't add up

test("a removed row: the read that fails at the cursor is recovered, the next message queued, the gap reported after the cursor is saved", async () => {
  const s = await setup({ [DM.id]: { getone: DM, rows: DM_ROWS.filter((r) => r.obj_index !== 1) } }, { at: { [PEER]: 0 } });
  await s.poll();
  assert.deepEqual(s.queued(), ["ChyCUp9yBneaJuL6eZhxV"]);
  assert.deepEqual(s.api.reads(), [1, 2]);
  assert.deepEqual(s.reported, [{ kind: "gap", peer: PEER, other: OWNER, from: 1, to: 1, cursor: 2 }]);
  await s.poll();
  assert.equal(s.reported.length, 1);
});

test("a removed row inside a page is passed and reported the same way, each gap on its own", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, [row(0), row(1), row(4), row(5), row(7)]) }, { at: { [PEER]: 0 } });
  await s.poll();
  assert.deepEqual(s.queued(), ["m1", "m4", "m5", "m7"]);
  assert.deepEqual(s.reported.map((r) => [r.kind, r.from, r.to, r.cursor]), [["gap", 2, 3, 7], ["gap", 6, 6, 7]]);
});

test("a removed row: a second gap a minute later is reported too", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, [row(0), row(2)]) }, { at: { [PEER]: 0 } });
  await s.poll();
  s.clock.t += 60_000;
  s.api.conversations[DM.id].rows.push(row(4));
  await s.poll();
  assert.deepEqual(s.reported.map((r) => [r.kind, r.from]), [["gap", 1], ["gap", 3]]);
  assert.deepEqual(s.queued(), ["m2", "m4"]);
});

test("a gap is re-read once per page: a second wrong start waits for the next poll, the cursor unmoved", async () => {
  let start = 3;
  const s = await setup({ [DM.id]: { ...dmWith(OWNER, []), last: 9, page: () => [row(start++)] } }, { at: { [PEER]: 0 } });
  await s.poll();
  assert.deepEqual([s.api.reads(), s.cursor(), s.queued(), s.reported], [[1, 3], 0, [], []]);
});

test("a stall: an empty page below last_obj_index moves nothing and is reported; one at it is not", async () => {
  const s = await setup({ [DM.id]: { ...dmWith(OWNER, []), last: 3 } }, { at: { [PEER]: 2 } });
  await s.poll();
  assert.deepEqual([s.cursor(), s.queued(), s.api.marked(), s.api.reads()], [2, [], [], [3]]);
  assert.deepEqual(s.reported, [{ kind: "stall", peer: PEER, other: OWNER, cursor: 2 }]);
  const fine = await setup({ [DM.id]: { ...dmWith(OWNER, []), last: 2 } }, { at: { [PEER]: 2 } });
  await fine.poll();
  assert.deepEqual(fine.reported, []);
  const unknown = await setup({ [DM.id]: { ...dmWith(OWNER, []), last: "none" } }, { at: { [PEER]: -1 } });
  await unknown.poll();
  assert.deepEqual(unknown.reported, [], "no last_obj_index says nothing about newer messages");
});

for (const [what, rows] of [
  ["a repeated index", [row(1), row(2), row(2, { id: "again" }), row(3)]],
  ["a page that starts below the index asked for", [row(0), row(1), row(2)]],
]) {
  test(`out of order: ${what} stops the conversation, the cursor unmoved, and is reported`, async () => {
    const s = await setup({ [DM.id]: { ...dmWith(OWNER, []), last: 3, page: () => rows } }, { at: { [PEER]: 0 } });
    await s.poll();
    assert.deepEqual([s.queued(), s.cursor(), s.api.marked()], [[], 0, []]);
    assert.deepEqual(s.api.reads(), [1], "no re-read backwards");
    assert.deepEqual(s.reported, [{ kind: "out-of-order", peer: PEER, other: OWNER, cursor: 0 }]);
  });
}

for (const bad of ["x", 1.5, null, -2, "3"]) {
  test(`a cursor of ${JSON.stringify(bad)} sends no request for its conversation, and is logged`, async () => {
    const s = await setup(recorded(), { cursorFile: { threads: {}, conversations: { [PEER]: bad } } });
    await s.poll();
    assert.deepEqual(s.api.paths(), ["conversations/get_unread"]);
    assert.deepEqual([s.queued(), s.reported], [[], []]);
    assert.equal(s.logs.filter((l) => l.includes(PEER) && /cursor/.test(l)).length, 1);
    assert.deepEqual(JSON.parse(readFileSync(join(s.dir, "cursors.json"), "utf8")).conversations, { [PEER]: bad });
  });
}

// ------------------------------------------------------------------- fast ack

// The ⏳ is added at ingestion, never before the batch is durably persisted.
test("fast-ack fires once per newly-enqueued item, after it is persisted", async () => {
  const acked = [];
  const s = await setup({ [DM.id]: dmWith(OWNER, [row(0)]) }, { fastAck: async (item) => { acked.push([item.id, readFileSync(join(s.dir, "queue.json"), "utf8").includes(item.id)]); } });
  await s.poll();
  assert.deepEqual(acked, [["conv-msg:m0", true]]);
});

test("fast-ack is never fired for first-sight backlog items", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, [row(0, { posted_ts: FRESH_TS - 5000 }), row(1)]) });
  await s.poll();
  assert.deepEqual(s.acked, ["conv-msg:m1"]);
});

test("a rejecting fast-ack is logged and never derails the sweep", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, run(0, 2)) }, { fastAck: async (item) => { throw new Error(`reactions down for ${item.id}`); } });
  await s.poll();
  assert.deepEqual([s.queued().length, s.cursor()], [3, 2]);
  assert.equal(s.logs.filter((m) => m.includes("fast-ack failed")).length, 3);
});

test("re-seen items are not queued or acked again", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, run(0, 1)) });
  await s.poll();
  const rewound = createCursorStore(join(s.dir, "other.json"));
  await rewound.load();
  await rewound.setCursor("conversations", PEER, -1);
  s.deps.cursors = rewound;
  await s.poll();
  assert.deepEqual(s.api.reads(), [null, 0]);
  assert.deepEqual([s.queued().length, s.acked], [2, ["conv-msg:m0", "conv-msg:m1"]]);
});

test("the sweep's own signal reaches fastAck, and an abort stops the acks", async () => {
  const controller = new AbortController();
  const seen = [];
  const s = await setup({ [DM.id]: dmWith(OWNER, run(0, 2)) }, { abortSignal: controller.signal, fastAck: async (item, signal) => { seen.push([item.id, signal]); controller.abort(); } });
  await s.poll();
  assert.equal(seen.length, 1);
  assert.equal(seen[0][1], controller.signal);
});

// ------------------------------------------ cursor/queue durability ordering
//
// The cursor advances only after the enqueue batch is durably persisted, also when two sweeps overlap: sweep B finds
// every row already in memory and adds nothing, and its cursor write (a small, fast file) must still wait for A's
// queue write. A crash in between would lose those messages: below the cursor, nothing refetches them.

/** Queue store with the real one's semantics and a persist we can hold open. */
function gatedQueue() {
  const items = new Map();
  const gates = [];
  let writeChain = Promise.resolve();
  let lastPersist = Promise.resolve();
  return {
    openAll() { for (const release of gates.splice(0)) release(); },
    has: (id) => items.has(id),
    count: () => items.size,
    async enqueueAll(list) {
      let added = 0;
      for (const it of list) {
        if (items.has(it.id)) continue; // same dedup predicate as the real store
        items.set(it.id, it);
        added++;
      }
      if (added) {
        const p = writeChain.then(() => new Promise((release) => gates.push(release)));
        writeChain = p.catch(() => {});
        lastPersist = p;
        await p;
      }
      return added;
    },
    whenPersisted: () => lastPersist,
  };
}

const settle = async () => {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
};

test("a cursor cannot commit while another sweep's queue write is still in flight", async () => {
  const queue = gatedQueue();
  const writes = [];
  const cursors = { isFirstSight: () => false, getCursor: () => -1, setCursor: async (kind, id, idx) => { writes.push(`${kind}:${id}=${idx}`); } };
  const s = await setup({ [DM.id]: dmWith(OWNER, run(0, 2)) }, { queue, cursors });
  const a = s.poll();
  await settle();
  assert.equal(queue.count(), 3, "A has the rows in memory");
  assert.deepEqual(writes, [], "and has not moved the cursor: its persist is pending");
  const b = s.poll();
  await settle();
  assert.deepEqual(s.api.reads(), [0, 0], "B has read the page too");
  assert.deepEqual(writes, [], "B must not advance the cursor past rows that are only in A's memory");
  queue.openAll();
  await Promise.all([a, b]);
  assert.ok(writes.includes(`conversations:${PEER}=2`), "once the queue write lands, the cursor moves");
});

test("a failed queue persist aborts the sweep: no cursor, no mark, no report", async () => {
  const writes = [];
  const queue = { has: () => false, enqueueAll: async () => 2, whenPersisted: () => Promise.reject(new Error("ENOSPC")) };
  const s = await setup({ [DM.id]: dmWith(OWNER, [row(0), row(2)]) }, { queue, cursors: { isFirstSight: () => false, getCursor: () => -1, setCursor: async (...a) => { writes.push(a); } } });
  await s.poll();
  assert.deepEqual([writes, s.api.marked(), s.reported], [[], [], []]);
  assert.match(s.logs.join("\n"), /ENOSPC/);
});

// ------------------------------------------------------------------- bot senders

// 2026-10-02 to 11-10, on Twist: Ada Bot auto-replied to every message in its DM with the bot, the bot answered every
// Ada message, and the pair traded ~748k messages. A bot's post must never become a queue item, and the cursor must
// still move past it. Every case below puts the bots in allowFrom and each bot's rows in a DM of the bot's own, so the
// member rule passes them and only the bot guard can drop them (comms-plugin-510).
const AGENT = 1000007;
const USERS = [{ id: OWNER, is_agent: false }, { id: AGENT, is_agent: true }, { id: STRANGER, is_agent: false }];
const EVERYONE = { allowFrom: [OWNER, AGENT, STRANGER] };

test("bot senders: a bot's DM messages are dropped, the human's dispatched, cursor advances past both", async () => {
  const bot = { creator: AGENT, creator_name: "Some Bot" };
  const s = await setup({ [idOf(1)]: dmWith(AGENT, [row(0, bot), row(2, bot)]), [idOf(2)]: dmWith(OWNER, [row(1)]) }, { users: USERS, config: EVERYONE });
  await s.poll();
  assert.deepEqual([s.queued(), s.acked, s.cursor(peerOf(1)), s.cursor(peerOf(2))], [["m1"], ["conv-msg:m1"], 2, 1]);
  const drops = s.logs.filter((l) => l.startsWith("dropped "));
  assert.equal(drops.length, 1, "one line per bot per minute");
  assert.match(drops[0], /conv-msg:m0 from bot Some Bot \(1000007\)/);
});

test("bots: an id in botUserIds is dropped before enqueue, beside an is_agent sender, even when the lookup fails", async () => {
  for (const down of [false, true]) {
    // Each in a DM of its own, as Comms holds them.
    const s = await setup({ [idOf(1)]: dmWith(STRANGER, [row(0, { id: "listed", creator: STRANGER })]), [idOf(2)]: dmWith(AGENT, [row(0, { id: "agent", creator: AGENT })]), [idOf(3)]: dmWith(OWNER, [row(0, { id: "mine" })]) }, {
      users: USERS, config: EVERYONE, botUserIds: [String(STRANGER)], fail: { "workspace_users/get": down },
    });
    await s.poll();
    // With the lookup down an unlisted agent reads as a person; the listed id is still a bot.
    assert.deepEqual(s.queued().sort(), down ? ["agent", "mine"] : ["mine"]);
    assert.deepEqual([1, 2, 3].map((n) => s.cursor(peerOf(n))), [0, 0, 0]);
  }
});

test("bot senders: forward pages drop bots and the cursor walks the whole page; lookups are cached", async () => {
  const s = await setup({ [idOf(1)]: dmWith(AGENT, run(0, 40, { creator: AGENT }).map((m) => ({ ...m, id: `a${m.obj_index}` }))), [idOf(2)]: dmWith(OWNER, run(0, 20)) }, { users: USERS, config: EVERYONE, at: { [peerOf(1)]: 0, [peerOf(2)]: 0 } });
  await s.poll();
  await s.poll();
  assert.equal(s.queued().length, 20);
  assert.ok(s.queue.itemsInState("queued").every((i) => i.senderId === OWNER));
  assert.deepEqual([s.cursor(peerOf(1)), s.cursor(peerOf(2))], [40, 20]);
  assert.equal(s.api.calls.filter((c) => c.path === "workspace_users/get").length, 1);
});

test("bot senders: allowBots answers every flagged bot, with no lookup", async () => {
  const api = fakeComms({ users: USERS });
  const bots = createBotSenders({ client: api.client, log: () => {}, now: () => NOW_MS, allowBots: true, env: {} });
  await bots.prime([AGENT]);
  assert.equal(bots.isBot(AGENT), false);
  assert.deepEqual(api.calls, []);
});

test("bot senders: a failed lookup is retried after MISS_REFRESH_MS, not every poll, and then recognizes bots", async () => {
  const clock = { t: NOW_MS };
  const api = fakeComms({ users: USERS, fail: { "workspace_users/get": true } });
  const bots = createBotSenders({ client: api.client, log: () => {}, now: () => clock.t, env: {} });
  await bots.prime([AGENT]);
  await bots.prime([AGENT]);
  assert.equal(api.calls.length, 1);
  assert.equal(bots.isBot(AGENT), false, "unknown while the lookup is down: fail open");
  api.fail = {};
  clock.t += MISS_REFRESH_MS;
  await bots.prime([AGENT]);
  assert.equal(bots.isBot(AGENT), true);
  await bots.prime([AGENT]);
  assert.equal(api.calls.length, 2, "known now: cached until the TTL");
});

// ------------------------------------------------------------------- mute list

test("mute list: a muted conversation's messages are dropped, the cursor advances, other peers still enqueue", async () => {
  const path = join(tempDir("commsm-"), "comms-muted.json");
  const entry = { kind: "dm", reason: "spend", mutedAt: "2026-11-10T00:00:00Z", until: null, by: "spend-guard" };
  writeFileSync(path, JSON.stringify({ version: 1, conversations: { [peerOf(9)]: entry }, threads: {} }));
  const logs = [];
  const mutes = createMuteList({ path, log: (m) => logs.push(m), now: () => NOW_MS });
  const s = await setup({ [idOf(9)]: dmWith(OWNER, run(0, 1)), [idOf(10)]: dmWith(OWNER, [row(0, { id: "other" })]) }, { mutes });
  await s.poll();
  assert.deepEqual([s.queued(), s.acked], [["other"], ["conv-msg:other"]]);
  assert.equal(s.cursor(peerOf(9)), 1);
  const drops = logs.filter((l) => l.startsWith("dropped "));
  assert.equal(drops.length, 1, "rate-limited: one line, the second drop counted");
  assert.ok(drops[0].startsWith(`dropped conv-msg:m0 in muted conv:${peerOf(9)} (by spend-guard`), drops[0]);
});

test("mutes: 482's sample: the muted peer's message is not queued, the expired one's is", async () => {
  const path = join(tempDir("commsm-"), "comms-muted.json");
  writeFileSync(path, readFileSync(new URL("./fixtures/contract/comms-muted.sample.json", import.meta.url)));
  const { fromPeer } = await import("../comms-api/ids.js");
  const [live, expired] = ["0000000000007000a0000000000000fc", "0000000000007000a0000000000000fd"];
  const mutes = createMuteList({ path, log: () => {}, now: () => Date.parse("2026-12-11T13:00:00Z") });
  const s = await setup({ [fromPeer(live)]: dmWith(OWNER, [row(0, { id: "muted" })]), [fromPeer(expired)]: dmWith(OWNER, [row(0, { id: "expired" })]) }, { mutes });
  await s.poll();
  assert.deepEqual(s.queued(), ["expired"]);
  assert.equal(s.cursor(live), 0, "the cursor passes the dropped message");
});

// --------------------------------------------------------- odd answers, aborts

test("pages: a forward page is asked for from an integer, 0 or more, or not at all", async () => {
  const api = fakeComms({ conversations: recorded() });
  for (const from of [undefined, null, "3", 1.5, -1, -Infinity, NaN]) await assert.rejects(readForward(api.client, DM.id, from), /needs an index/, String(from));
  assert.deepEqual(api.calls, []);
  assert.equal((await readForward(api.client, DM.id, 0)).rows.length, DM_ROWS.length);
});

test("an unread row that isn't a row is logged and skipped; the next one is still read", async () => {
  const s = await setup(recorded());
  const { getUnreadConversations } = s.api.client;
  s.api.client.getUnreadConversations = async (signal) => [null, 7, {}, ...(await getUnreadConversations(signal))];
  await s.poll();
  assert.equal(s.queued().length, 3);
  assert.equal(s.logs.filter((l) => l.startsWith("conversation undefined was not swept")).length, 3);
});

test("a message without an id is never passed over: the conversation waits, and the log says so", async () => {
  for (const id of [undefined, null, "", 7]) {
    const s = await setup({ [DM.id]: dmWith(OWNER, [row(0), row(1, { id }), row(2, { id })]) }, { at: { [PEER]: 0 } });
    await s.poll();
    assert.deepEqual([s.queued(), s.cursor()], [[], 0], String(id));
    assert.equal(s.logs.filter((l) => /was not swept: .*message at 1 has no id/.test(l)).length, 1, String(id));
  }
});

test("first-sight backlog: a message with no time counts as old", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, [row(0, { posted_ts: undefined }), row(1)]) });
  await s.poll();
  assert.deepEqual(s.queue.itemsInState("queued").map((i) => [i.messageId, i.firstSightBacklog]), [["m0", true], ["m1", false]]);
});

test("every request of a poll carries the poll's signal, at first sight and after it", async () => {
  const stop = new AbortController();
  const s = await setup({ [DM.id]: dmWith(OWNER, [row(0)]) }, { abortSignal: stop.signal });
  await s.poll();
  s.api.conversations[DM.id].rows.push(row(1));
  s.clock.t += 7 * 3600_000; // the gate and the bot lookup ask again
  await s.poll();
  assert.deepEqual(s.api.calls.map((c) => c.path).sort(), [...["conversation_messages/get", "conversations/get_unread", "conversations/getone", "conversations/mark_read", "workspace_users/get"].flatMap((p) => [p, p])]);
  stop.abort();
  assert.deepEqual(s.api.calls.filter((c) => !c.signal.aborted).map((c) => c.path), []);
});

test("a cursor that can't be saved: the gap is reported once it is, on a later poll", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, [row(0), row(2)]) }, { at: { [PEER]: 0 } });
  const file = join(s.dir, "cursors.json");
  rmSync(file);
  mkdirSync(join(file, "x"), { recursive: true }); // a folder in its place: the rename fails
  await s.poll();
  assert.deepEqual([s.cursor(), s.reported], [0, []]);
  rmSync(file, { recursive: true });
  await s.poll();
  await s.poll();
  assert.deepEqual([s.cursor(), s.reported.map((r) => [r.kind, r.from, r.to]), s.queued()], [2, [["gap", 1, 1]], ["m2"]]);
});

test("two polls at once, the first cursor write failing: the gap still gets its report, on the next poll", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, [row(0), ...run(2, 35)]) }, { at: { [PEER]: 0 } });
  const { setCursor } = s.cursors;
  const file = join(s.dir, "cursors.json");
  const block = join(file, "x");
  let calls = 0;
  const second = Promise.withResolvers();
  const firstWriting = Promise.withResolvers();
  const firstFailed = Promise.withResolvers();
  s.deps.cursors = {
    ...s.cursors,
    setCursor: async (...args) => {
      calls++;
      if (calls === 2) {
        second.resolve();
        await firstWriting.promise;
      }
      if (calls > 2) await firstFailed.promise; // a next page is saved after the failure, never during it
      if (calls > 1) return setCursor(...args);
      await second.promise; // so the second poll always asks while the first one's write is in flight, however slow the machine
      rmSync(file);
      mkdirSync(block, { recursive: true }); // the first write fails, and only it
      try {
        const write = setCursor(...args);
        firstWriting.resolve();
        return await write;
      } finally {
        rmSync(file, { recursive: true });
        firstFailed.resolve();
      }
    },
  };
  await Promise.all([s.poll(), s.poll()]);
  await s.poll();
  await s.poll();
  assert.deepEqual([s.cursor(), s.queued().length, s.reported.map((r) => [r.from, r.to])], [35, 34, [[1, 1]]]);
});

test("two polls at once over one gap report it once", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, [row(0), row(2)]) }, { at: { [PEER]: 0 } });
  await Promise.all([s.poll(), s.poll()]);
  assert.deepEqual([s.reported.length, s.queued(), s.cursor()], [1, ["m2"], 2]);
});

// ------------------------------------------------- 507: how many files a message carries

// The API's documented attachment (Twist v3's, which Comms' message rows mirror; spec S17): a file has a string
// file_name and a file_size. A link preview has neither; it shares the `attachments` list.
const FILE_NAME = "quarterly-plan.pdf";
const FILE_URL = "https://files.example.invalid/f/quarterly-plan.pdf";
const file = (over = {}) => ({ attachment_id: "a1", title: FILE_NAME, url: FILE_URL, url_type: "file", file_name: FILE_NAME, file_size: 21_000, underlying_type: "application/pdf", upload_state: "uploaded", ...over });
const preview = { attachment_id: "a2", title: "A page", description: "about it", url: "https://example.invalid/page", url_type: "website", favicon: "https://example.invalid/i.ico", image: "https://example.invalid/i.png", image_width: 10, image_height: 10 };

test("507: the queue item keeps how many files the message has, never a file name or link", async () => {
  const cases = [
    [{ attachments: [file(), file({ attachment_id: "a3" })] }, 2],
    [{}, 0], // no field
    [{ attachments: null }, 0],
    [{ attachments: "x" }, 0], // not a list
    [{ attachments: [preview] }, 0], // a link preview is not a file
    [{ attachments: [preview, file(), { file_name: FILE_NAME }, { file_size: 3 }, { file_name: 7, file_size: 3 }, null, "f"] }, 1],
    [{ attachments: [file({ file_size: 0 })] }, 1], // an empty file is still a file
    [{ attachments: [file({ file_size: null })] }, 0], // a size of null is no size
    [{ attachments: [file({ upload_state: "failed" })] }, 1], // the sender attached it, whatever the upload did
  ];
  const s = await setup({ [DM.id]: dmWith(OWNER, cases.map(([over], i) => row(i, { content: "", ...over }))) }, { at: { [PEER]: -1 } });
  await s.poll();
  const items = s.queue.itemsInState("queued");
  assert.deepEqual(items.map((i) => [i.messageId, i.attachmentCount]), cases.map(([, n], i) => [`m${i}`, n]));
  const stored = readFileSync(join(s.dir, "queue.json"), "utf8");
  assert.equal(stored.includes(FILE_NAME), false, "no file name in queue.json");
  assert.equal(stored.includes("example.invalid"), false, "no link in queue.json");
});

test("507: file-only and empty messages are dropped for a bot, a stranger or a muted peer, and deduped, as text is", async () => {
  const fileRow = (i, over = {}) => row(i, { content: "", attachments: [file()], ...over });
  const emptyRow = (i, over = {}) => row(i, { content: " ", attachments: [], ...over });

  // A bot's, in a DM with the bot, which allowFrom names: only the bot rule drops them.
  const bots = await setup({ [DM.id]: dmWith(AGENT, [fileRow(0, { creator: AGENT }), emptyRow(1, { creator: AGENT })]) }, { users: USERS, config: EVERYONE, at: { [PEER]: -1 } });
  await bots.poll();
  assert.deepEqual([bots.queued(), bots.acked], [[], []]);

  // A stranger's, in a DM with the stranger.
  const strangers = await setup({ [DM.id]: { getone: { ...DM, user_ids: [STRANGER, BOT] }, rows: [fileRow(0, { creator: STRANGER }), emptyRow(1, { creator: STRANGER })] } }, { at: { [PEER]: -1 } });
  await strangers.poll();
  assert.deepEqual([strangers.queued(), strangers.acked], [[], []]);

  // A muted peer's.
  const path = join(tempDir("commsm-"), "comms-muted.json");
  writeFileSync(path, JSON.stringify({ version: 1, conversations: { [PEER]: { kind: "dm", reason: "spend", mutedAt: "2026-11-10T00:00:00Z", until: null, by: "spend-guard" } }, threads: {} }));
  const mutes = createMuteList({ path, log: () => {}, now: () => NOW_MS });
  const muted = await setup({ [DM.id]: dmWith(OWNER, [fileRow(0), emptyRow(1)]) }, { mutes, at: { [PEER]: -1 } });
  await muted.poll();
  assert.deepEqual(muted.queued(), []);

  // Fetched again from a cursor that never moved: neither is queued or acked twice.
  const s = await setup({ [DM.id]: dmWith(OWNER, [fileRow(0), emptyRow(1)]) }, { at: { [PEER]: -1 } });
  await s.poll();
  const rewound = createCursorStore(join(s.dir, "other.json"));
  await rewound.load();
  await rewound.setCursor("conversations", PEER, -1);
  s.deps.cursors = rewound;
  await s.poll();
  assert.deepEqual(s.api.reads(), [0, 0]);
  assert.deepEqual([s.queued(), s.acked], [["m0", "m1"], ["conv-msg:m0", "conv-msg:m1"]]);
});

// ------------------------------------------------------------------- comms-plugin-510

test("510: a cursor above the conversation's last message is set back to it, with one log line, and new messages are read", async () => {
  for (const above of [50, 1e21]) {
    const s = await setup({ [DM.id]: dmWith(OWNER, run(0, 1)) }, { at: { [PEER]: above } });
    await s.poll();
    assert.equal(s.cursor(), 1, String(above));
    assert.deepEqual(s.logs, [`conv:${PEER}: its cursor ${above} is past the conversation's last message (1): set back to 1`]);
    s.api.conversations[DM.id].rows.push(row(2));
    await s.poll();
    await s.poll();
    assert.deepEqual([s.queued(), s.cursor(), s.logs.length], [["m2"], 2, 1]);
  }
});

test("510: a cursor above a last index kept from an earlier look is not set back while Comms still has it", async () => {
  // The gate keeps getone's answer for 10 minutes; the cursor moves on meanwhile. Comms is asked afresh before any reset.
  let asked = 0;
  const s = await setup({ [DM.id]: dmWith(OWNER, run(0, 5)) }, { at: { [PEER]: 5 } });
  s.api.over = { "conversations/getone": (call) => ({ id: call.query.id, ...s.api.conversations[call.query.id].getone, last_obj_index: asked++ === 0 ? 3 : 5 }) };
  await s.poll();
  assert.deepEqual([s.cursor(), s.logs], [5, []]);
});

test("510: a creator in allowFrom dropped as not the DM's member is logged as that, not as 'not in allowFrom'", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, [row(0, { id: "theirs", creator: STRANGER }), row(1)]) }, { config: { allowFrom: [OWNER, STRANGER] }, at: { [PEER]: -1 } });
  await s.poll();
  assert.deepEqual(s.queued(), ["m1"]);
  assert.deepEqual(s.logs.filter((l) => l.startsWith("dropped ")), [`dropped 1 message(s) in conv:${PEER} from 1000009: not the DM's member`]);
  // Both kinds on one page: a line each, the member rule's first; a creator that isn't an integer is not the member.
  const both = await setup({ [DM.id]: dmWith(OWNER, [row(0, { creator: STRANGER }), row(1, { creator: "1000003" }), row(2)]) }, { config: { allowFrom: [STRANGER] }, at: { [PEER]: -1 } });
  await both.poll();
  assert.deepEqual(both.logs.filter((l) => l.startsWith("dropped ")), [
    `dropped 2 message(s) in conv:${PEER} from 1000009, 1000003: not the DM's member`,
    `dropped 1 message(s) in conv:${PEER} from 1000003: not in allowFrom`,
  ]);
});

test("510: with two ids in allowFrom, one writing in the other's DM is not queued (the member rule, not a looser one)", async () => {
  // A looser rule (any allowFrom creator in an allowed person's DM) would queue "theirs"; they differ only here.
  const s = await setup({ [idOf(1)]: dmWith(OWNER, [row(0, { id: "theirs", creator: STRANGER }), row(1, { id: "mine" })]), [idOf(2)]: dmWith(STRANGER, [row(0, { id: "own", creator: STRANGER })]) }, {
    config: { allowFrom: [String(OWNER), String(STRANGER)] }, at: { [peerOf(1)]: -1, [peerOf(2)]: -1 },
  });
  await s.poll();
  assert.deepEqual(s.queued().sort(), ["mine", "own"]);
  assert.deepEqual([s.cursor(peerOf(1)), s.cursor(peerOf(2))], [1, 0]);
});

test("510: allowFrom entries are trimmed and a todoist-comms: prefix stripped, so the owner's message is queued", async () => {
  for (const entry of [` ${OWNER} `, `todoist-comms:${OWNER}`, ` todoist-comms: ${OWNER} `]) {
    const s = await setup({ [DM.id]: dmWith(OWNER, [row(0)]) }, { config: { allowFrom: [entry] }, at: { [PEER]: -1 } });
    await s.poll();
    assert.deepEqual(s.queued(), ["m0"], JSON.stringify(entry));
  }
});

// The signal fires in one call; the fake then rejects that call with the signal's own reason, as a real fetch does.
const SHUTDOWN = "AbortError: This operation was aborted";
const TIMEOUT = "TimeoutError: The operation was aborted due to timeout";
const timeoutReason = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
const five = () => Object.fromEntries([1, 2, 3, 4, 5].map((n) => [idOf(n), dmWith(OWNER, [row(0, { id: `c${n}` })])]));
const getones = (s) => s.api.calls.filter((c) => c.path === "conversations/getone").map((c) => c.query.id);

async function cutOff({ conversations = five(), at, where, reason, fastAck, fail } = {}) {
  const ac = new AbortController();
  const s = await setup(conversations, { abortSignal: ac.signal, at, fastAck, fail });
  const fire = () => ac.abort(reason);
  s.api.over = { ...where(fire, s) };
  let gapsRetried = 0;
  s.deps.reports = { ...s.deps.reports, retryGaps: async () => { gapsRetried++; } };
  let outcome;
  try {
    await s.poll();
    outcome = "resolved";
  } catch (err) {
    outcome = err;
  }
  return { ...s, ac, outcome, gapsRetried: () => gapsRetried };
}

test("510: a shutdown mid-conversations starts no further sweep and logs one line for the whole poll", async () => {
  const s = await cutOff({
    where: (fire, s) => ({ "conversations/getone": (call) => { if (call.query.id === idOf(2)) fire(); return { id: call.query.id, last_obj_index: 0, ...s.api.conversations[call.query.id].getone }; } }),
  });
  assert.deepEqual(s.logs, [`poll stopped by shutdown (${SHUTDOWN}): 4 conversation sweeps left`]);
  assert.deepEqual(getones(s), [idOf(1), idOf(2)]);
  assert.equal(s.outcome, "resolved");
  assert.deepEqual(s.queued(), ["c1"]);
  // No cursor for the sweep cut off or the ones never started: the next process reads them.
  assert.deepEqual([2, 3, 4, 5].map((n) => s.cursor(peerOf(n))), [-Infinity, -Infinity, -Infinity, -Infinity]);
  assert.equal(s.gapsRetried(), 0, "no gap is posted again once the signal has fired");
});

test("510: a poll that runs out of time says TimeoutError, never shutdown, and still rejects", async () => {
  const reason = timeoutReason();
  const s = await cutOff({
    reason,
    where: (fire, s) => ({ "conversations/getone": (call) => { if (call.query.id === idOf(2)) fire(); return { id: call.query.id, last_obj_index: 0, ...s.api.conversations[call.query.id].getone }; } }),
  });
  assert.deepEqual(s.logs, [`poll stopped, it timed out (${TIMEOUT}): 4 conversation sweeps left`]);
  assert.equal(s.outcome, reason);
  assert.deepEqual(getones(s), [idOf(1), idOf(2)]);
});

test("510: a signal that fires before or during the unread list ends the poll with one line, shutdown or timeout", async () => {
  for (const timedOut of [false, true]) {
    const reason = timedOut ? timeoutReason() : undefined;
    const head = timedOut ? `poll stopped, it timed out (${TIMEOUT})` : `poll stopped by shutdown (${SHUTDOWN})`;
    const before = await cutOff({ reason, where: (fire) => (fire(), {}) });
    assert.deepEqual([before.logs, before.api.calls.length], [[`${head}: unread conversations not read`], 0], `before, timed out ${timedOut}`);
    const during = await cutOff({ reason, where: (fire) => ({ "conversations/get_unread": () => (fire(), { data: [], version: 1 }) }) });
    assert.deepEqual([during.logs, getones(during)], [[`${head}: unread conversations not read`], []], `during, timed out ${timedOut}`);
    for (const s of [before, during]) assert.equal(s.outcome, timedOut ? reason : "resolved");
  }
});

test("510: a mark-read cut off adds no line of its own; that sweep is finished, so it is not counted as left", async () => {
  const s = await cutOff({ conversations: Object.fromEntries([1, 2].map((n) => [idOf(n), dmWith(OWNER, [row(0, { id: `c${n}` })])])), where: (fire) => ({ "conversations/mark_read": () => (fire(), { status: "ok" }) }) });
  assert.deepEqual(s.logs, [`poll stopped by shutdown (${SHUTDOWN}): 1 conversation sweep left`]);
  assert.deepEqual([s.queued(), s.cursor(peerOf(1))], [["c1"], 0]);
});

test("510: a fast-ack cut off adds no line of its own, and its message is already queued", async () => {
  let fire;
  const s = await cutOff({
    conversations: Object.fromEntries([1, 2].map((n) => [idOf(n), dmWith(OWNER, [row(0, { id: `c${n}` })])])),
    fastAck: async (_item, signal) => { fire(); signal.throwIfAborted(); },
    where: (f) => ((fire = f), {}),
  });
  assert.deepEqual(s.logs, [`poll stopped by shutdown (${SHUTDOWN}): 1 conversation sweep left`]);
  assert.deepEqual([s.queued(), s.cursor(peerOf(1))], [["c1"], 0]);
});

test("510: a real failure that lands as the signal fires keeps its own line beside the stop line", async () => {
  const s = await cutOff({
    where: (fire) => ({ "conversation_messages/get": (call) => {
      if (call.query.conversation_id !== idOf(1)) return [row(0)];
      // The answer arrives first; the signal fires while its body is read, so the call fails for its own reason.
      const res = new Response(JSON.stringify({ error_string: "gone wrong" }), { status: 500 });
      const text = res.text.bind(res);
      res.text = async () => (fire(), text());
      return res;
    } }),
  });
  assert.equal(s.logs.length, 2, s.logs.join("\n"));
  assert.match(s.logs[0], new RegExp(`^conversation conv:${peerOf(1)} was not swept: CommsError`));
  assert.equal(s.logs[1], `poll stopped by shutdown (${SHUTDOWN}): 4 conversation sweeps left`);
  assert.deepEqual(getones(s), [idOf(1)]);
});

test("510: an allowFrom entry that differs only in case still names nobody: nothing is case-folded (contract 1.0 §4)", async () => {
  for (const entry of [`Todoist-Comms:${OWNER}`, `TODOIST-COMMS:${OWNER}`]) {
    const s = await setup({ [DM.id]: dmWith(OWNER, [row(0)]) }, { config: { allowFrom: [entry] }, at: { [PEER]: -1 } });
    await s.poll();
    assert.deepEqual(s.queued(), [], entry);
  }
});

test("510: a cursor above a DM Comms now says is empty (last index -1, which the gate keeps as null) is set back to -1", async () => {
  // At 0 only the null rule resets it: a last index of null is not below 0 by any number.
  for (const above of [0, 5]) {
    const s = await setup({ [DM.id]: dmWith(OWNER, []) }, { at: { [PEER]: above } });
    await s.poll();
    assert.equal(s.cursor(), -1, String(above));
    assert.deepEqual(s.logs, [`conv:${PEER}: its cursor ${above} is past the conversation's last message (-1): set back to -1`]);
    s.api.conversations[DM.id].rows.push(row(0));
    await s.poll();
    assert.deepEqual([s.queued(), s.cursor()], [["m0"], 0]);
  }
});

test("510: a signal that fires in the last conversation's mark-read still ends the poll with its one line, and no gap is retried", async () => {
  for (const timedOut of [false, true]) {
    const reason = timedOut ? timeoutReason() : undefined;
    const head = timedOut ? `poll stopped, it timed out (${TIMEOUT})` : `poll stopped by shutdown (${SHUTDOWN})`;
    const s = await cutOff({
      reason,
      conversations: Object.fromEntries([1, 2].map((n) => [idOf(n), dmWith(OWNER, [row(0, { id: `c${n}` })])])),
      where: (fire) => ({ "conversations/mark_read": (call) => (call.body.id === idOf(2) && fire(), { status: "ok" }) }),
    });
    assert.deepEqual(s.logs, [`${head}: 0 conversation sweeps left`], `timed out ${timedOut}`);
    assert.deepEqual(s.queued().sort(), ["c1", "c2"]);
    assert.equal(s.gapsRetried(), 0);
    assert.equal(s.outcome, timedOut ? reason : "resolved");
  }
});

test("510: after a fired signal, conversations the gate kept as not DMs are not swept and the stop line counts them", async () => {
  // The gate keeps its "not a DM" for those two, so their sweeps would call Comms for nothing and could not see the stop.
  const conversations = { [idOf(1)]: dmWith(OWNER, [row(0, { id: "c1" })]), [idOf(2)]: dmWith(OWNER, [], { title: "a team" }), [idOf(3)]: dmWith(OWNER, [], { private: false }) };
  const s = await setup(conversations, { at: { [peerOf(1)]: -1 } });
  await s.poll();
  const ac = new AbortController();
  s.deps.abortSignal = ac.signal;
  s.api.conversations[idOf(1)].rows.push(row(1, { id: "c1b" }));
  s.api.over = { "conversations/mark_read": () => (ac.abort(), { status: "ok" }) };
  const logged = s.logs.length;
  await s.poll();
  assert.deepEqual(s.logs.slice(logged), [`poll stopped by shutdown (${SHUTDOWN}): 2 conversation sweeps left`]);
});

test("510: an empty unread DM at cursor -1 costs no fresh ask: a cursor there can't be past the end", async () => {
  const s = await setup({ [DM.id]: dmWith(OWNER, []) }, { at: { [PEER]: -1 } });
  await s.poll();
  assert.deepEqual([getones(s).length, s.cursor(), s.logs], [1, -1, []]);
});
