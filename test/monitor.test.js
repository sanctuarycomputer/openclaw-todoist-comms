// The real monitor (src/monitor.js): openclaw stubbed, the Comms API in memory behind fetch, an injected clock, and a
// folder of its own per case for every file it keeps. Each case ends when what it waits for has happened.
import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCursorStore } from "../src/state.js";
import { startOwn } from "./own-start.js";
import { routing, session, skip, stubSdk } from "./sdk-stubs.js";
import { BOT, DM, OWNER, PEER, STRANGER, dmWith, fakeComms, idOf, peerOf } from "./fake-comms.js";

// openclaw's own gate lets everything through unless a case says otherwise, so what stops a message is the plugin.
const gate = (globalThis.openclawsGate = { admission: "dispatch", authorized: true });
const dispatch = `
  export const createChannelIngressResolver = () => ({ message: async () => ({ ingress: { admission: globalThis.openclawsGate.admission }, commandAccess: { authorized: globalThis.openclawsGate.authorized } }) });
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
  for (const start = Date.now(); Date.now() - start < 20_000; await new Promise((r) => setTimeout(r, 5))) if (await done()) return;
  throw new Error(`waited 20 s for: ${what}`);
};

/**
 * One start of the channel. `files` are written into its folder first; `at` seeds cursors by peer. `turns` lists what
 * openclaw was asked to answer, and each turn does `answer`, by default "hello". `logs` is the case's own list, for one
 * that reads it before the start returns. `dir` and `api` take over another
 * start's, as a restart of the channel does.
 */
async function start(t, { conversations, config = {}, files = {}, at = {}, users, over, fail, answer = (deliver) => deliver("hello"), dir, api, abortSignal, logs = [] } = {}) {
  if (!dir) tempDirs.push((dir = mkdtempSync(join(tmpdir(), "commsm-"))));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(body));
  api ??= fakeComms({ conversations, users, over, fail, now: () => NOW });
  const section = { token: "fake", workspaceId: 1000002, botUserId: String(BOT), dmPolicy: "allowlist", allowFrom: [String(OWNER)], defaultTo: `conv:${PEER}`, pollIntervalMs: 10, ...config };
  const cfg = { channels: { "todoist-comms": section } };
  const turns = [];
  const runtime = {
    config: { current: () => cfg },
    logging: { shouldLogVerbose: () => false },
    channel: {
      reply: { finalizeInboundContext: (c) => c, dispatchReplyWithBufferedBlockDispatcher() {} },
      inbound: { dispatchReply: async ({ ctxPayload, delivery }) => { turns.push(ctxPayload); await answer((text) => delivery.deliver({ text }), ctxPayload); } },
      routing,
      session,
    },
  };
  const cursors = createCursorStore(join(dir, "cursors.json"));
  await cursors.load();
  for (const [peer, i] of Object.entries(at)) await cursors.setCursor("conversations", peer, i);
  // Whatever goes wrong from here on, the case's end stops the poll loop; left running, it would keep the run from ending.
  const ended = new AbortController();
  let stop;
  t.after(() => { ended.abort(); stop?.(); });
  ({ stop } = await startOwn(runtimeStore.setCommsRuntime, runtime, () => monitor.monitorCommsProvider({
    abortSignal: abortSignal ? AbortSignal.any([abortSignal, ended.signal]) : ended.signal, accountId: "default", config: cfg, cursors, queuePath: join(dir, "queue.json"), ownPostsPath: join(dir, "own-posts.json"),
    runtime: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
    fetchImpl: api.fetchImpl, now: () => NOW, env: { OPENCLAW_STATE_DIR: dir },
  })));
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
  // The reply is read back on the next polls: the producer knows it for the bot's own, so it is passed over, not
  // dropped as a stranger's or as another bot's.
  assert.equal(s.api.reads().filter((from) => from === 2).length > 0, true, "the reply's row was read");
  assert.deepEqual(s.logs.filter((l) => /\bdropped\b/.test(l)), []);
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

for (const [what, twice] of [["an index twice", true], ["in order", false]]) {
  test(`626: a DM turn's newest page with ${what}: ${twice ? "one line names the item, and the turn runs" : "no line"}`, { skip }, async (t) => {
    const rows = [row(0), row(1)];
    const s = await start(t, {
      conversations: { [DM.id]: dmWith(OWNER, rows) }, at: { [PEER]: 0 },
      over: { "conversation_messages/get": ({ query }) => (query.order_by === "DESC" ? [rows[1], ...(twice ? [row(0, { id: idOf(150) })] : []), rows[0]] : rows.filter((r) => r.obj_index >= Number(query.from_obj_index)).reverse()) },
    });
    const id = `conv-msg:${idOf(101)}`;
    await until("done", () => s.state(id)?.state === "done");
    const said = s.logs.filter((l) => l.includes("context came out of order"));
    assert.equal(said.length, twice ? 1 : 0, s.logs.join("\n"));
    if (twice) assert.ok(said[0].endsWith(`context came out of order: an index repeats, so the conversation so far may be wrong (${id} in conv:${PEER})`), said[0]);
    assert.equal(s.turns.length, 1);
    assert.match(s.turns[0].BodyForAgent, /User B: text 0/, "the turn keeps its rows");
  });
}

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
  // The owner's id on a row of someone else's DM: not the owner's message.
  const odd = queued({ conversationId: peerOf(2), peerId: `conv:${peerOf(2)}` });
  const elsewhere = await start(t, { conversations: { [idOf(2)]: dmWith(STRANGER, []) }, files: { "queue.json": { items: { [odd.id]: odd }, tombstones: [] } } });
  await until("skipped", () => elsewhere.state(odd.id)?.state === "skipped");
  assert.equal(elsewhere.state(odd.id).reason, "admission:sender-not-in-dm");
  for (const s of [titled, gone, elsewhere]) assert.deepEqual([s.turns, s.api.posts()], [[], []]);
});

test("monitor: dmPolicy disabled: nobody is answered, and the ops target still gets its alerts", { skip }, async (t) => {
  const one = queued({ state: "processing", claimedAt: NOW - 30_000, attempts: 6 });
  const s = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1)]) }, at: { [PEER]: 0 }, config: { dmPolicy: "disabled" }, files: { "queue.json": { items: { [one.id]: one }, tombstones: [] } } });
  await until("passed", () => s.cursors.getCursor("conversations", PEER) >= 1);
  await s.polls(2);
  assert.deepEqual([s.turns, s.state(one.id).state, s.state(`conv-msg:${idOf(101)}`)], [[], "failed", undefined]);
  assert.equal(s.api.posts().filter((p) => /has given up on it/.test(p.content)).length, 1);
});

test("monitor: dmPolicy disabled: nobody waits for an answer, so a DM that stalls is logged and not reported", { skip }, async (t) => {
  const s = await start(t, { conversations: { [DM.id]: { ...dmWith(OWNER, [row(0)]), page: () => [], last: 5 } }, at: { [PEER]: 0 }, config: { dmPolicy: "disabled" } });
  await until("logged", () => s.logs.some((l) => l.includes("(stall)")));
  await s.polls(2);
  assert.deepEqual(s.api.posts(), []);
});

test("monitor: a reply that Comms doesn't take runs the turn again later", { skip }, async (t) => {
  const s = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1)]) }, at: { [PEER]: 0 }, over: { "conversation_messages/add": () => ({}) } });
  await until("tried", () => s.state(`conv-msg:${idOf(101)}`)?.lastError);
  const item = s.state(`conv-msg:${idOf(101)}`);
  assert.deepEqual([item.state, item.nextAttemptAt > NOW], ["queued", true]);
  assert.match(item.lastError, /reply delivery to Comms failed/);
});

for (const [version, text] of [
  ["2026.10.35", "⚠️ Agent couldn't generate a response. Please try again."],
  ["2026.10.35, after a tool", "⚠️ Agent couldn't generate a response. Note: some tool actions may have already been executed — please verify before retrying."],
  ["2026.12.17", "No answer was returned. Ask again if you still need one."],
  ["2026.12.17, after a tool", "No answer was returned. Ask again if you still need one. Note: some tool actions may have already been executed — please verify before retrying."],
]) test(`monitor: a turn that gives only openclaw ${version}'s placeholder posts nothing and runs again later (693)`, { skip }, async (t) => {
  const s = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1)]) }, at: { [PEER]: 0 }, answer: (deliver) => deliver(text) });
  await until("tried", () => s.state(`conv-msg:${idOf(101)}`)?.lastError);
  const item = s.state(`conv-msg:${idOf(101)}`);
  assert.deepEqual([item.state, item.nextAttemptAt > NOW, s.api.posts()], ["queued", true, []]);
  assert.match(item.lastError, /incomplete-turn/);
  assert.equal(s.api.reactions().some(([, emoji]) => emoji === "✅"), false);
});

test("monitor: the channel restarted while a turn runs: the turn is not run again, and the DM's next message waits for it", { skip }, async (t) => {
  let finish;
  const running = new Promise((r) => { finish = r; });
  const one = await start(t, {
    conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1), row(2)]) }, at: { [PEER]: 0 },
    answer: async (deliver) => { await running; await deliver("slow answer"); },
  });
  await until("running", () => one.turns.length === 1);
  one.stop();
  const two = await start(t, { dir: one.dir, api: one.api });
  await two.polls(3);
  assert.deepEqual([one.turns.length, two.turns.length], [1, 0]);
  assert.equal(two.logs.some((l) => l.includes("boot recovery")), false, "nothing was orphaned");
  finish();
  await until("both answered", () => [101, 102].every((n) => two.state(`conv-msg:${idOf(n)}`)?.state === "done"));
  await two.polls(2);
  assert.deepEqual([...one.turns, ...two.turns].map((c) => c.MessageSid), [idOf(101), idOf(102)]);
  assert.deepEqual(one.api.posts().map((p) => p.content), ["slow answer", "hello"]);
  assert.equal(two.state(`conv-msg:${idOf(101)}`).state, "done");
});

test("monitor: recovery is over before the first poll", { skip }, async (t) => {
  const item = queued({ state: "processing", claimedAt: NOW - 30_000, attempts: 1 });
  const rows = [row(0), row(1, { creator: BOT, content: "answer", posted_ts: NOW / 1000 - 10 })];
  const api = fakeComms({
    conversations: { [DM.id]: dmWith(OWNER, rows) }, now: () => NOW,
    over: { "conversation_messages/get": async () => {
      await new Promise((r) => setTimeout(r, 50)); // long enough for a poll that didn't wait
      polledFirst ??= api.calls.some((c) => c.path === "conversations/get_unread");
      return rows;
    } },
  });
  let polledFirst;
  const s = await start(t, {
    api, at: { [PEER]: 1 }, files: { "queue.json": { items: { [item.id]: item }, tombstones: [] } },
  });
  assert.equal(polledFirst, false);
  assert.equal(s.state(item.id).state, "done");
});

test("monitor: openclaw's own gate is asked too: what it drops is skipped, and whose commands count is its answer", { skip }, async (t) => {
  t.after(() => Object.assign(gate, { admission: "dispatch", authorized: true }));
  const dm = () => ({ conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1)]) }, at: { [PEER]: 0 } });
  const id = `conv-msg:${idOf(101)}`;
  for (const authorized of [true, false]) {
    gate.authorized = authorized;
    const s = await start(t, dm());
    await until("done", () => s.state(id)?.state === "done");
    assert.deepEqual(s.turns.map((c) => c.CommandAuthorized), [authorized]);
  }
  gate.admission = "drop";
  const s = await start(t, dm());
  await until("skipped", () => s.state(id)?.state === "skipped");
  assert.deepEqual([s.state(id).reason, s.turns, s.api.posts()], ["admission:drop", [], []]);
});

test("monitor: a queued message whose conversation can't be looked up waits and is asked about again", { skip }, async (t) => {
  const one = queued();
  const s = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0)]) }, at: { [PEER]: 0 }, fail: { "conversations/getone": true }, files: { "queue.json": { items: { [one.id]: one }, tombstones: [] } } });
  await until("tried", () => s.state(one.id).lastError);
  assert.deepEqual([s.state(one.id).state, s.turns], ["queued", []]);
});

test("monitor: what was queued before a mute, or before its sender was known for a bot, is skipped", { skip }, async (t) => {
  const one = queued();
  const bots = queued({ id: `conv-msg:${idOf(200)}`, messageId: idOf(200), senderId: LISTED_BOT, conversationId: peerOf(2), peerId: `conv:${peerOf(2)}` });
  const s = await start(t, {
    conversations: {}, config: { allowFrom: [String(OWNER), String(LISTED_BOT)], botUserIds: [String(LISTED_BOT)] },
    files: { "comms-muted.json": MUTED, "queue.json": { items: { [one.id]: one, [bots.id]: bots }, tombstones: [] } },
  });
  await until("both skipped", () => [one, bots].every(({ id }) => s.state(id).state === "skipped"));
  assert.deepEqual([s.state(one.id).reason, s.state(bots.id).reason, s.turns], ["muted", "bot-sender", []]);
});

test("monitor: a DM past the loop limit is muted, with one Critical and one wake, in the files of this start", { skip }, async (t) => {
  const s = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1), row(2), row(3)]) }, at: { [PEER]: 0 }, config: { loopBreaker: { maxTurns: 1 } } });
  // The message that trips the breaker settles last: after the Critical is sent and the wake is written.
  await until("all settled", () => [1, 2, 3].every((n) => ["done", "skipped"].includes(s.state(`conv-msg:${idOf(100 + n)}`)?.state)));
  assert.deepEqual([1, 2, 3].map((n) => s.state(`conv-msg:${idOf(100 + n)}`).reason ?? "answered"), ["answered", "muted", "muted"]);
  assert.deepEqual(s.api.posts().map((p) => /\nCritical: /.test(p.content)), [false, true]);
  assert.ok(Date.parse(s.json("comms-muted.json").conversations[PEER].until) > NOW);
  const wakes = readdirSync(join(s.dir, "urgent")).filter((f) => f.startsWith("wakes-"));
  assert.deepEqual(wakes, [`wakes-${new Date(NOW).toISOString().slice(0, 10)}.jsonl`], "dated by the injected clock");
});

test("monitor: old messages: a DM seen for the first time is not answered from its past, and one a day late gets no ⏳", { skip }, async (t) => {
  const first = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0, { posted_ts: NOW / 1000 - 3 * 3600 })]) } });
  await until("skipped", () => first.state(`conv-msg:${idOf(100)}`)?.state === "skipped");
  assert.equal(first.state(`conv-msg:${idOf(100)}`).reason, "backlog");
  const late = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1, { posted_ts: NOW / 1000 - 25 * 3600 })]) }, at: { [PEER]: 0 } });
  await until("skipped", () => late.state(`conv-msg:${idOf(101)}`)?.state === "skipped");
  assert.equal(late.state(`conv-msg:${idOf(101)}`).reason, "stale");
  for (const s of [first, late]) assert.deepEqual([s.turns, s.api.reactions().filter(([verb]) => verb === "add")], [[], []]);
});

test("monitor: what was settled over a month ago leaves the queue file, but is still known", { skip }, async (t) => {
  const old = queued({ state: "done", finishedAt: NOW - 31 * 24 * 3600_000 });
  const s = await start(t, { conversations: {}, files: { "queue.json": { items: { [old.id]: old }, tombstones: [] } } });
  await until("pruned", () => !s.state(old.id));
  assert.deepEqual(s.json("queue.json").tombstones, [old.id]);
});

test("monitor: a stop cancels the poll under way, starts no turn after it, and polls no more", { skip }, async (t) => {
  let release;
  const held = new Promise((r) => { release = r; });
  const s = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1)]) }, at: { [PEER]: 0 }, over: { "conversations/mark_read": () => held.then(() => ({ status: "ok" })) } });
  const marks = () => s.api.calls.filter((c) => c.path === "conversations/mark_read");
  await until("marking read", () => marks().length === 1);
  assert.equal(marks()[0].signal.aborted, false);
  s.stop();
  assert.equal(marks()[0].signal.aborted, true);
  const calls = s.api.calls.length;
  release();
  await new Promise((r) => setTimeout(r, 500)); // a turn that started would have got this far, on a slow machine too
  assert.deepEqual([s.turns, s.state(`conv-msg:${idOf(101)}`).state, s.api.calls.length], [[], "queued", calls]);
});

/** An item whose turn was running when the last process died, and the DM holding the bot's reply to it. */
function answeredOrphan() {
  const item = queued({ state: "processing", claimedAt: NOW - 30_000, attempts: 1 });
  const rows = [row(0), row(1, { creator: BOT, content: "answer", posted_ts: NOW / 1000 - 10 })];
  return { item, conversations: { [DM.id]: dmWith(OWNER, rows) }, at: { [PEER]: 1 }, files: { "queue.json": { items: { [item.id]: item }, tombstones: [] } } };
}
const polling = (s) => s.logs.some((l) => l.includes("polling workspace"));

test("monitor: an account stopped before the channel starts asks Comms nothing, and leaves recovery to the next start", { skip }, async (t) => {
  const { item, ...dm } = answeredOrphan();
  const stopped = await start(t, { ...dm, abortSignal: AbortSignal.abort() });
  assert.deepEqual([stopped.api.calls, stopped.state(item.id).state, polling(stopped)], [[], "processing", false]);
  const next = await start(t, { dir: stopped.dir, api: stopped.api });
  await next.polls(2);
  assert.deepEqual([next.state(item.id).state, next.turns, next.api.posts()], ["done", [], []]);
});

test("monitor: an account stopped during recovery is not polled, and recovery still finds the reply and ticks it off", { skip }, async (t) => {
  const { item, ...dm } = answeredOrphan();
  const account = new AbortController();
  // The stop lands while recovery asks whether the conversation is still the owner's DM, its first request.
  const stopped = await start(t, {
    ...dm, abortSignal: account.signal,
    over: { "conversations/getone": async ({ query }) => {
      account.abort();
      await new Promise(setImmediate);
      return { id: query.id, last_obj_index: 1, ...dm.conversations[DM.id].getone };
    } },
  });
  assert.deepEqual([stopped.state(item.id).state, polling(stopped)], ["done", false]);
  assert.equal(stopped.api.paths().includes("conversations/get_unread"), false);
  assert.deepEqual(stopped.api.reactions(), [["remove", "⏳", item.messageId], ["add", "✅", item.messageId]]);
  assert.deepEqual(stopped.api.calls.filter((c) => c.path.startsWith("reactions/")).map((c) => c.signal?.aborted ?? false), [false, false]);
});

test("monitor: an account stopped during recovery still marks a poison orphan ❌", { skip }, async (t) => {
  const item = queued({ state: "processing", claimedAt: NOW - 30_000, attempts: 6 });
  const account = new AbortController();
  const s = await start(t, {
    conversations: { [DM.id]: dmWith(OWNER, [row(0)]) }, at: { [PEER]: 0 }, abortSignal: account.signal, files: { "queue.json": { items: { [item.id]: item }, tombstones: [] } },
    over: { "conversations/getone": async ({ query }) => {
      account.abort();
      await new Promise(setImmediate);
      return { id: query.id, last_obj_index: 0, ...dmWith(OWNER, []).getone };
    } },
  });
  assert.equal(s.state(item.id).state, "failed");
  assert.deepEqual(s.api.reactions(), [["remove", "⏳", item.messageId], ["add", "❌", item.messageId]]);
  assert.deepEqual(s.api.calls.filter((c) => c.path.startsWith("reactions/")).map((c) => c.signal?.aborted ?? false), [false, false]);
});

test("monitor: the account's stop ends the polling, as stop() does", { skip }, async (t) => {
  const account = new AbortController();
  const s = await start(t, { conversations: {}, abortSignal: account.signal });
  await s.polls(1);
  account.abort();
  await new Promise((r) => setTimeout(r, 500)); // fifty polls' time; one under a dead signal is logged as failed
  assert.ok(s.logs.filter((l) => l.includes("poll cycle failed")).length <= 1, s.logs.join("\n"));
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
  assert.doesNotMatch(source, /postToComms|postToThread|addComment|addConversationMessage|addReaction|removeReaction|replyLanded|ownPosts\.add|Date\.now\(\)|process\.env\b(?! \})|twist-client/);
  assert.match(source, /const \{ alert, critical, apology, reply, react, probe, threadAudience, threadReply, tellOwner \} = createPosters\(/);
  assert.match(source, /createConsumer\(\{[^;]*\bprobe, react: reactInTurn, alert, replyInPlace: apology,/);
  assert.match(source, /createLoopBreaker\(\{[^;]*\bnotify: critical,/);
  assert.match(source, /createDmReports\(\{ alert,/);
  assert.match(source, /handleCommsInbound\(\{[^;]*\breply,/);
  // One clock and one folder for everything it builds: a default inside a module would be the machine's own.
  for (const make of ["createDms", "createBotSenders", "createMuteList", "createOwnPosts", "createPosters", "createDmReports", "createLoopBreaker", "createProducer", "createConsumer"]) {
    assert.match(source, new RegExp(`${make}\\(\\{[^;]*\\bnow\\b`), make);
  }
  for (const make of ["createBotSenders", "createLoopBreaker"]) assert.match(source, new RegExp(`${make}\\(\\{[^;]*\\benv\\b`), make);
  // A cycle's deadline is two minutes, too long to wait for here (cycle.test.js tests it).
  assert.match(source, /const \{ signal, deadline \} = composeCycleSignal\(lifecycle\.signal, \{ deadlineMs: CYCLE_DEADLINE_MS \}\);[^]*?runCycle\(\{ signal \}\)/);
  assert.match(source, /async function runCycle\(\{ signal \}\) \{[^}]*makeProducer\(signal\)/);
});

// ------------------------------------------------------------------- comms-plugin-510

const settle = () => new Promise((r) => setTimeout(r, 200)); // many polls' worth at 10 ms

test("510: a botUserId that is an integer but not the bot's own is caught at start, logged once, and nothing is read", { skip }, async (t) => {
  // The owner's own id there would pass every message of theirs over as the bot's and mark it read, and recovery would
  // take the owner's later message for the bot's reply and close an interrupted turn unanswered.
  const item = queued({ state: "processing", claimedAt: NOW - 30_000, attempts: 1 });
  const s = await start(t, {
    conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1, { posted_ts: NOW / 1000 - 10 })]) }, config: { botUserId: String(OWNER) },
    files: { "queue.json": { items: { [item.id]: item }, tombstones: [] } },
  });
  await settle();
  assert.deepEqual(s.api.marked(), [], "nothing is marked read");
  assert.equal(s.state(item.id).state, "processing", "recovery has not run, so it closed nothing");
  assert.deepEqual(s.api.paths(), ["users/get_session_user"], "nothing but the bot's own user is asked for");
  assert.deepEqual(s.logs.filter((l) => l.includes("not the bot's own")), [
    `[todoist-comms] botUserId 1000003 in the config is not the bot's own id (Comms says the token is user 1000001): nothing is read or answered until the config names the bot`,
  ]);
  assert.equal(s.api.calls.length, 1, "asked once");
});

test("510: the bot's own id that Comms can't give at start is asked again before anything is read, each failed ask logged", { skip }, async (t) => {
  // First an error, then an answer whose id is no integer, then the bot.
  let tries = 0;
  const s = await start(t, {
    conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1)]) }, at: { [PEER]: 0 },
    over: { "users/get_session_user": () => (++tries === 1 ? new Response(JSON.stringify({ error_string: "down" }), { status: 500 }) : { id: tries === 2 ? "bot" : BOT, is_agent: true }) },
  });
  const id = `conv-msg:${idOf(101)}`;
  await until("done", () => s.state(id)?.state === "done");
  assert.deepEqual(s.api.calls.slice(0, 3).map((c) => c.path), ["users/get_session_user", "users/get_session_user", "users/get_session_user"]);
  const failed = s.logs.filter((l) => l.includes("asking Comms for the bot's own user failed"));
  assert.equal(failed.length, 2, s.logs.join("\n"));
  assert.match(failed[1], /the answer has no user id/);
});

/** `p`, or a failed case after `ms`: a wait the stop doesn't end shows as red, not as a hang. */
const within = (p, ms, what) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(`not within ${ms} ms: ${what}`)), ms).unref())]);

test("510: a stop while the bot's own id is being asked for ends the wait, and nothing is read or recovered", { skip }, async (t) => {
  // The ask fails once before the stop; the next would come only a minute later, so only the stop can end the wait.
  const item = queued({ state: "processing", claimedAt: NOW - 30_000, attempts: 1 });
  const ac = new AbortController();
  const logs = [];
  const started = start(t, {
    conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1)]) }, abortSignal: ac.signal, config: { pollIntervalMs: 60_000 }, logs,
    fail: { "users/get_session_user": true }, files: { "queue.json": { items: { [item.id]: item }, tombstones: [] } },
  });
  // Stopped once the first ask has gone out and failed, however long that took (626), never after a fixed wait.
  await until("the first ask's failure", () => logs.some((l) => l.includes("asking Comms for the bot's own user failed")));
  ac.abort();
  const s = await within(started, 2000, "the start after a stop");
  await settle();
  assert.deepEqual(s.api.paths(), ["users/get_session_user"]);
  assert.equal(s.state(item.id).state, "processing");
  assert.equal(s.logs.filter((l) => l.includes("asking Comms for the bot's own user failed")).length, 1, "the one ask that failed before the stop");
});

test("510: a stop that lands while the bot's id is being asked logs no failed line and ends at once", { skip }, async (t) => {
  const item = queued({ state: "processing", claimedAt: NOW - 30_000, attempts: 1 });
  const ac = new AbortController();
  // The stop fires while the ask is in flight; the fake then rejects the ask with the signal's reason, as fetch does.
  const started = start(t, {
    conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1)]) }, abortSignal: ac.signal, config: { pollIntervalMs: 60_000 },
    over: { "users/get_session_user": () => (ac.abort(), { id: BOT, is_agent: true }) }, files: { "queue.json": { items: { [item.id]: item }, tombstones: [] } },
  });
  const s = await within(started, 2000, "the start after a stop in flight");
  await settle();
  assert.deepEqual(s.api.paths(), ["users/get_session_user"]);
  assert.equal(s.state(item.id).state, "processing");
  assert.deepEqual(s.logs.filter((l) => l.includes("failed")), [], "a stop is no failure");
});

test("510: the turn's start index is on file before the turn runs", { skip }, async (t) => {
  // Kept after the turn, a crash mid-turn would leave recovery nothing but the clocks.
  const dir = mkdtempSync(join(tmpdir(), "commsm-"));
  tempDirs.push(dir);
  const id = `conv-msg:${idOf(101)}`;
  const during = [];
  const s = await start(t, {
    dir, conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1)]) }, at: { [PEER]: 0 },
    answer: (deliver) => (during.push(JSON.parse(readFileSync(join(dir, "queue.json"), "utf8")).items[id]?.turnStart), deliver("hello")),
  });
  await until("done", () => s.state(id)?.state === "done");
  assert.deepEqual(during, [{ claimedAt: s.state(id).claimedAt, objIndex: 1 }]);
});

test("510: a queued message skipped at claim time as not a DM logs which field decided it, and no message text", { skip }, async (t) => {
  for (const [over, field] of [[{ private: false }, "private: not private"], [{ title: "now a channel" }, "title: it has a title"], [{ user_ids: [OWNER, BOT, STRANGER] }, "user_ids: not exactly two people, the bot and one other"]]) {
    const one = queued({ content: "a secret only the owner wrote" });
    const s = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0)], over) }, files: { "queue.json": { items: { [one.id]: one }, tombstones: [] } } });
    await until("skipped", () => s.state(one.id)?.state === "skipped");
    assert.deepEqual(s.logs.filter((l) => l.includes(`skip ${one.id}`)), [`[todoist-comms] skip ${one.id} (conv:${PEER}): admission:not-a-dm (${field})`]);
    assert.equal(s.state(one.id).reason, "admission:not-a-dm", "the reason kept in the queue is unchanged");
    assert.equal(s.logs.some((l) => l.includes("a secret")), false);
  }
});

test("510: with two ids in allowFrom, a queued message from one in the other's DM is skipped at claim time", { skip }, async (t) => {
  const theirs = queued({ senderId: STRANGER, senderName: "User C" });
  const s = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0, { creator: STRANGER })]) }, config: { allowFrom: [String(OWNER), String(STRANGER)] }, files: { "queue.json": { items: { [theirs.id]: theirs }, tombstones: [] } } });
  await until("settled", () => ["skipped", "done"].includes(s.state(theirs.id)?.state));
  assert.deepEqual([s.state(theirs.id).reason, s.turns, s.api.posts()], ["admission:sender-not-in-dm", [], []]);
});

test("510: a turn keeps the DM's last index as it starts, beside its claim", { skip }, async (t) => {
  // Two messages wait: the first turn starts with the second above it, and the second with the first's reply above it.
  const s = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1), row(2)]) }, at: { [PEER]: 0 } });
  const ids = [101, 102].map((n) => `conv-msg:${idOf(n)}`);
  await until("done", () => ids.every((id) => s.state(id)?.state === "done"));
  assert.deepEqual(ids.map((id) => s.state(id).turnStart), ids.map((id, i) => ({ claimedAt: s.state(id).claimedAt, objIndex: [2, 3][i] })));
});

test("510: an index kept at an earlier claim is not used: recovery then goes by the clock, as before", { skip }, async (t) => {
  // An earlier attempt's post (index 1, before this claim) is above the index that attempt kept (0).
  const earlier = row(1, { creator: BOT, content: "a partial answer", posted_ts: NOW / 1000 - 60 });
  const item = queued({ state: "processing", claimedAt: NOW - 30_000, attempts: 2, turnStart: { claimedAt: NOW - 90_000, objIndex: 0 } });
  const s = await start(t, {
    conversations: { [DM.id]: dmWith(OWNER, [row(0), earlier]) }, at: { [PEER]: 1 },
    files: { "queue.json": { items: { [item.id]: item }, tombstones: [] } },
  });
  await until("settled", () => s.state(item.id)?.state === "done");
  assert.equal(s.logs.filter((l) => l.includes(`boot recovery: ${item.id} -> requeued`)).length, 1);
});

test("510: recovery goes by that index, so a reply to the message before is not taken for this one's when Comms runs ahead", { skip }, async (t) => {
  // Comms's clock is a minute ahead of the box: the reply to row 0, posted before row 2 was claimed, reads as after it.
  const before = row(1, { creator: BOT, content: "the answer to row 0", posted_ts: NOW / 1000 - 31 + 60 });
  const item = queued({ id: `conv-msg:${idOf(102)}`, messageId: idOf(102), objIndex: 2, content: "text 2", state: "processing", claimedAt: NOW - 30_000, attempts: 1, turnStart: { claimedAt: NOW - 30_000, objIndex: 2 } });
  const s = await start(t, {
    conversations: { [DM.id]: dmWith(OWNER, [row(0), before, row(2)]) }, at: { [PEER]: 2 },
    files: { "queue.json": { items: { [item.id]: item }, tombstones: [] } },
  });
  await until("settled", () => s.state(item.id)?.state === "done");
  assert.equal(s.logs.filter((l) => l.includes(`boot recovery: ${item.id} -> requeued`)).length, 1);
  assert.deepEqual(s.turns.map((c) => c.MessageSid), [idOf(102)]);
});

test("510: openclaw's gate reads allowFrom entries as the plugin does: trimmed, with a todoist-comms: prefix stripped", { skip }, async () => {
  const inbound = await import("../src/inbound.js");
  assert.equal(typeof inbound.commsIngressIdentity?.normalizeEntry, "function");
  const { normalizeEntry } = inbound.commsIngressIdentity;
  assert.deepEqual([` ${OWNER} `, `todoist-comms:${OWNER}`, ` todoist-comms: ${OWNER}`, "*", "  ", "todoist-comms:", "todoist-comms:*"].map(normalizeEntry), ["1000003", "1000003", "1000003", null, null, null, null]);
});

test("510: recovery goes by the index kept at the turn's start, not the item's own, so an earlier reply above the item is not taken for this one's", { skip }, async (t) => {
  // Two messages waited; the reply to row 0 landed at 2, above row 1, before row 1's turn started (its kept index is 2),
  // and Comms's clock is a minute ahead. Above the item's own index it would read as this turn's reply.
  const earlier = row(2, { creator: BOT, content: "the answer to row 0", posted_ts: NOW / 1000 - 31 + 60 });
  const item = queued({ id: `conv-msg:${idOf(101)}`, messageId: idOf(101), objIndex: 1, content: "text 1", state: "processing", claimedAt: NOW - 30_000, attempts: 1, turnStart: { claimedAt: NOW - 30_000, objIndex: 2 } });
  const s = await start(t, {
    conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1), earlier]) }, at: { [PEER]: 2 },
    files: { "queue.json": { items: { [item.id]: item }, tombstones: [] } },
  });
  await until("settled", () => s.state(item.id)?.state === "done");
  assert.equal(s.logs.filter((l) => l.includes(`boot recovery: ${item.id} -> requeued`)).length, 1);
  assert.deepEqual(s.turns.map((c) => c.MessageSid), [idOf(101)]);
});

// ------------------------------------------------------------------- comms-plugin-677

const OPEN = { dmPolicy: "open", allowFrom: ["*"] };

test("677: open to anybody: a member nobody listed is answered in their own DM", { skip }, async (t) => {
  const s = await start(t, { conversations: { [idOf(1)]: dmWith(STRANGER, [row(0, { creator: STRANGER })]) }, config: OPEN });
  const id = `conv-msg:${idOf(100)}`;
  await until("done", () => s.state(id)?.state === "done");
  await s.polls(2);
  assert.deepEqual(s.turns.map((c) => c.SenderId), [String(STRANGER)]);
  assert.deepEqual(s.api.posts().map((p) => [p.conversation_id, p.content]), [[idOf(1), "hello"]]);
  assert.equal(s.logs.some((l) => l.includes("dmPolicy is open")), false);
});

test("677: open to anybody: a bot, listed or flagged by Comms, gets nothing; the cursor passes both", { skip }, async (t) => {
  const FLAGGED = 1000011;
  const s = await start(t, {
    conversations: { [idOf(1)]: dmWith(FLAGGED, [row(0, { creator: FLAGGED })]), [idOf(2)]: dmWith(LISTED_BOT, [row(1, { creator: LISTED_BOT })]) },
    users: [{ id: FLAGGED, full_name: "A bot", is_agent: true }, { id: LISTED_BOT, full_name: "Another", is_agent: false }],
    config: { ...OPEN, botUserIds: [String(LISTED_BOT)] },
  });
  await until("both passed", () => s.cursors.getCursor("conversations", peerOf(1)) === 0 && s.cursors.getCursor("conversations", peerOf(2)) === 1);
  await s.polls(2);
  assert.deepEqual([s.turns, s.api.posts(), s.api.reactions()], [[], [], []]);
});

test("677: open to anybody: a group with a member in it is not read", { skip }, async (t) => {
  const s = await start(t, { conversations: { [idOf(1)]: dmWith(STRANGER, [row(0, { creator: STRANGER })], { user_ids: [STRANGER, OWNER, BOT] }) }, config: OPEN });
  await s.polls(2);
  assert.deepEqual([s.turns, s.api.posts(), s.api.reads()], [[], [], []]);
});

test("677: open to anybody: a member's DM that stalls is reported in defaultTo and nowhere else", { skip }, async (t) => {
  const s = await start(t, {
    conversations: { [DM.id]: dmWith(OWNER, [row(0)]), [idOf(1)]: { ...dmWith(STRANGER, [row(0, { creator: STRANGER })]), page: () => [], last: 5 } },
    at: { [PEER]: 0, [peerOf(1)]: 0 }, config: { dmPolicy: "open", allowFrom: ["*", String(OWNER)] },
  });
  await until("reported", () => s.api.posts().length > 0);
  await s.polls(2);
  assert.deepEqual(s.api.posts().map((p) => p.conversation_id), [DM.id]);
  assert.match(s.api.posts()[0].content, /User C has newer messages/);
});

test("677: open to anybody: a member's turn that was answered before a crash is found answered, and not run again", { skip }, async (t) => {
  const item = queued({ peerId: `conv:${peerOf(1)}`, conversationId: peerOf(1), senderId: STRANGER, state: "processing", claimedAt: NOW - 30_000, attempts: 1, turnStart: { claimedAt: NOW - 30_000, objIndex: 0 } });
  const s = await start(t, {
    conversations: { [idOf(1)]: dmWith(STRANGER, [row(0, { creator: STRANGER }), row(1, { creator: BOT, content: "the answer", posted_ts: NOW / 1000 - 20 })]) }, at: { [peerOf(1)]: 1 },
    files: { "queue.json": { items: { [item.id]: item }, tombstones: [] } }, config: OPEN,
  });
  await until("settled", () => s.state(item.id)?.state === "done");
  assert.deepEqual([s.turns, s.api.posts()], [[], []]);
});

test('677: open to anybody with "*" alone: a report is refused, since allowFrom lists nobody it may be posted to', { skip }, async (t) => {
  const s = await start(t, {
    conversations: { [DM.id]: dmWith(OWNER, [row(0)]), [idOf(1)]: { ...dmWith(STRANGER, [row(0, { creator: STRANGER })]), page: () => [], last: 5 } },
    at: { [PEER]: 0, [peerOf(1)]: 0 }, config: OPEN,
  });
  await until("refused", () => s.logs.some((l) => l.includes("not the owner's DM: nothing was sent")));
  await s.polls(2);
  assert.deepEqual(s.api.posts(), []);
});

test("677: open to anybody: a member's turn cut off by a crash before its answer is run again, and answered", { skip }, async (t) => {
  const item = queued({ peerId: `conv:${peerOf(1)}`, conversationId: peerOf(1), senderId: STRANGER, state: "processing", claimedAt: NOW - 30_000, attempts: 1, turnStart: { claimedAt: NOW - 30_000, objIndex: 0 } });
  const s = await start(t, {
    conversations: { [idOf(1)]: dmWith(STRANGER, [row(0, { creator: STRANGER })]) }, at: { [peerOf(1)]: 0 },
    files: { "queue.json": { items: { [item.id]: item }, tombstones: [] } }, config: OPEN,
  });
  await until("done", () => s.state(item.id)?.state === "done");
  assert.deepEqual(s.api.posts().map((p) => [p.conversation_id, p.content]), [[idOf(1), "hello"]]);
});

/** A start that finds a turn of somebody allowFrom does not list cut off by a crash at its last try, and gives it up. */
async function givenUpOrphan(t, config) {
  const item = queued({ peerId: `conv:${peerOf(1)}`, conversationId: peerOf(1), senderId: STRANGER, state: "processing", claimedAt: NOW - 30_000, attempts: 6, turnStart: { claimedAt: NOW - 30_000, objIndex: 0 } });
  const s = await start(t, {
    conversations: { [DM.id]: dmWith(OWNER, [row(0)]), [idOf(1)]: dmWith(STRANGER, [row(0, { creator: STRANGER })]) }, at: { [PEER]: 0, [peerOf(1)]: 0 },
    files: { "queue.json": { items: { [item.id]: item }, tombstones: [] } }, config,
  });
  await until("failed", () => s.state(item.id)?.state === "failed");
  await s.polls(2);
  return s.api.posts().filter((p) => p.conversation_id === idOf(1)).map((p) => p.content);
}

for (const [what, config] of [
  ["allowlist", { dmPolicy: "allowlist", allowFrom: [String(OWNER)] }],
  ["pairing", { dmPolicy: "pairing", allowFrom: [String(OWNER)] }],
  ['pairing with a "*"', { dmPolicy: "pairing", allowFrom: ["*", String(OWNER)] }],
  ['open without a "*"', { dmPolicy: "open", allowFrom: [String(OWNER)] }],
  ["no dmPolicy", { dmPolicy: undefined, allowFrom: [String(OWNER)] }],
])
  test(`677: a closed policy, ${what}: a turn of somebody not listed, given up after a crash, gets no apology`, { skip }, async (t) => {
    assert.deepEqual(await givenUpOrphan(t, config), []);
  });

// The other side of the cases above: the same turn, with DMs open to anybody, does get it.
test("700: open to anybody: a turn of somebody not listed, given up after a crash, gets its apology", { skip }, async (t) => {
  const said = await givenUpOrphan(t, { dmPolicy: "open", allowFrom: ["*", String(OWNER)] });
  assert.equal(said.length, 1);
  assert.match(said[0], /I hit an error answering this/);
});

test("677: dmPolicy disabled: a listed person's turn that was answered before a crash is found answered", { skip }, async (t) => {
  const { item, ...dm } = answeredOrphan();
  const s = await start(t, { ...dm, config: { dmPolicy: "disabled" } });
  await until("settled", () => s.state(item.id)?.state !== "processing");
  assert.deepEqual([s.state(item.id).state, s.turns, s.api.posts()], ["done", [], []]);
  assert.ok(s.logs.some((l) => l.includes(`boot recovery: ${item.id} -> done (reply found)`)));
});

test("677: openclaw's gate is told that only a bare * is the wildcard, as the plugin reads it", { skip }, async () => {
  const { isWildcardEntry } = (await import("../src/inbound.js")).commsIngressIdentity;
  assert.deepEqual(["*", " * ", "todoist-comms:*", "**", "1000003", "", null, undefined].map((e) => isWildcardEntry(e)), [true, true, false, false, false, false, false, false]);
});

test("683: a turn still running when its test stops is no part of the next start's turns", { skip }, async (t) => {
  let release;
  const held = new Promise((r) => { release = r; });
  let waiting = false;
  const conversation = dmWith(OWNER, [row(0), row(1)]);
  const late = await start(t, {
    conversations: { [DM.id]: conversation }, at: { [PEER]: 0 },
    over: { "conversation_messages/get": async ({ query }) => {
      if (query.order_by === "DESC") { waiting = true; await held; } // the turn's own read; a poll's is by index
      return conversation.rows.filter((r) => query.order_by === "DESC" || r.obj_index >= Number(query.from_obj_index)).reverse();
    } },
  });
  await until("the turn's read", () => waiting);
  late.stop();
  const next = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0), row(1), row(2)]) }, at: { [PEER]: 1 } });
  release();
  await until("both turns", () => late.turns.length + next.turns.length === 2);
  assert.deepEqual([late, next].map((s) => s.turns.map((c) => c.MessageSid)), [[idOf(101)], [idOf(102)]]);
});

test("683: a gap in the ops target's own DM asks for the message again; one in a teammate's DM asks for that person to send it", { skip }, async (t) => {
  const theirs = idOf(2);
  const gap = (who) => [row(0, { creator: who }), row(2, { creator: who })];
  const s = await start(t, {
    config: { dmPolicy: "open", allowFrom: ["*", String(OWNER)], criticalTo: `conv:${peerOf(2)}` }, // a gap is no Critical
    conversations: { [DM.id]: dmWith(OWNER, gap(OWNER)), [theirs]: dmWith(STRANGER, gap(STRANGER)) }, at: { [PEER]: 0, [peerOf(2)]: 0 },
  });
  const gaps = () => s.api.posts().filter((p) => p.content.includes("is gone"));
  await until("both alerts", () => gaps().length === 2);
  assert.deepEqual(gaps().map((p) => [p.conversation_id, p.content.split("the DM with ")[1]]).sort(), [
    [DM.id, "User B is gone, so the bot can't answer it. Send it again if you still need a reply."],
    [DM.id, "User C is gone, so the bot can't answer it. Ask that person to send it again if they still need a reply."],
  ]);
});
