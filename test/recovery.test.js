// comms-plugin-741: openclaw's restart recovery answers a cut-off thread turn through the outbound adapter. That answer tells
// whom the interrupted message's own answer would have told, and every other send tells whom it did before. The turn is the
// real monitor's, stopped mid-way (thread-harness.js); openclaw's part after the restart is recover(), below, with the
// plugin's own entry, hooks and adapter, and what openclaw 2026.10.35 gives them (the ticket's spec has the lines).
import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STUBS, skip, stubSdk } from "./sdk-stubs.js";
import { OWNER, channelOf, fakeComms, idOf, peerOf, threadWith } from "./fake-comms.js";
import { MENTION, SECTION, T0, THREAD, TPEER, assertNeverWide, comment, fresh, start } from "./thread-harness.js";

const entry = stubSdk({
  "openclaw/plugin-sdk/channel-core": `${STUBS["openclaw/plugin-sdk/channel-core"]}
    export const defineChannelPluginEntry = ({ plugin, registerFull }) => ({ plugin, register: (api) => registerFull?.(api) });`,
}) ? (await import("../index.js")).default : null;

const ASKED = 1000004; // told by the message that asks
const THREADS = 1000005; // told by the thread
const DEFAULT = 1000006; // the channel's default recipient
const LATER = 1000007;
const OPEN = { groupPolicy: "open" };
const cfg = { channels: { "todoist-comms": { ...SECTION, ...OPEN } } };
const SESSION = `agent:main:todoist-comms:group:thread:${TPEER}`;
const TARGET = `thread:${TPEER}`;
const RECOVERY = { kind: "internal_system", sourceSessionKey: SESSION, sourceTool: "main_session_restart_recovery" };
const sorted = (xs) => [...xs].sort((a, b) => a - b);
const told = (api) => api.commentAdds().map((c) => [sorted(c.recipients), c.groups]);
const wide = [[DEFAULT], []];
const narrow = [[OWNER, ASKED], ["g1"]];

const state = mkdtempSync(join(tmpdir(), "commsr-"));
const was = process.env.OPENCLAW_STATE_DIR;
process.env.OPENCLAW_STATE_DIR = state;
mkdirSync(join(state, "comms-state"));
const QUEUE = join(state, "comms-state", "queue.json");
after(() => {
  if (was === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = was;
  rmSync(state, { recursive: true, force: true });
});

/** A thread item whose turn began at `claimedAt`, as the queue file holds it. */
const begun = (id, claimedAt, over = {}) => ({
  id: `thread-comment:${id}`, kind: "thread", peerId: TARGET, threadId: TPEER, channelId: peerOf(901), messageId: id, objIndex: 0, senderId: OWNER,
  senderName: "User B", content: `${MENTION} hello`, attachmentCount: 0, postedTs: T0 / 1000 - 5, state: "processing", attempts: 1, nextAttemptAt: 0,
  enqueuedAt: T0, claimedAt, begunAt: claimedAt, turnStart: { claimedAt, objIndex: 0 }, recipients: [ASKED], groups: ["g1"], ...over,
});
const queueOf = (...items) => JSON.stringify({ items: Object.fromEntries(items.map((i) => [i.id, i])), tombstones: [] });

/** openclaw's route of a thread to its agent and session. */
const routed = ({ cfg: given, channel, accountId, peer }) => {
  assert.deepEqual([given, channel, accountId, peer], [cfg, "todoist-comms", "default", { kind: "group", id: TARGET }]);
  return { agentId: "main", accountId, sessionKey: SESSION };
};

/** The gateway after the restart: the plugin registered anew over `queue`, the Comms its sends reach, and openclaw's entry for the session. */
function boot(t, queue, session = async () => assert.fail("the session was read")) {
  if (queue === null) rmSync(QUEUE, { force: true });
  else writeFileSync(QUEUE, queue);
  const warned = t.mock.method(console, "warn", () => {});
  const other = threadWith({ over: { recipients: [THREADS], groups: [] } });
  const api = fakeComms({
    threads: { [THREAD]: fresh({ over: { recipients: [THREADS], groups: ["g9"], participants: [OWNER, THREADS] } }), [idOf(2)]: other },
    channels: { [channelOf(1)]: { use_default_recipients: true, default_recipients: [DEFAULT], default_groups: [] } },
  });
  t.mock.method(globalThis, "fetch", api.fetchImpl);
  const hooks = {};
  entry.register({ on: (name, handler) => (hooks[name] = handler), runtime: { agent: { session: { getSessionEntryAsync: session } }, channel: { routing: { resolveAgentRoute: routed } } } });
  const { sendText } = entry.plugin.outbound.attachedResults;
  /** openclaw saves the input a run answers. */
  const input = (runId, { provenance = RECOVERY, sessionKey = SESSION } = {}) =>
    assert.equal(hooks.before_message_write?.({ message: { role: "user", content: "go on", idempotencyKey: `${runId}:user`, provenance } }, { agentId: "main", sessionKey }), undefined, "the saved input stays as it is");
  /** The payload of a run's answer, once the hook has seen it. */
  const prepared = async (runId, { to = TARGET, channel = "todoist-comms", text = "the recovered answer", ...rest } = {}) => {
    const payload = { text, ...rest };
    const result = await hooks.reply_payload_sending?.({ payload, kind: "final", channel, sessionKey: SESSION, runId }, { channelId: channel, conversationId: to, sessionKey: SESSION, runId });
    return result?.payload ?? payload;
  };
  const send = (payload, to = TARGET) => sendText({ cfg, to, text: payload.text, replyToId: payload.replyToId ?? null });
  /** openclaw's own notice: no hook sees it, and it comes with no session key. */
  const notify = (text, over = {}) => sendText({ cfg, to: TARGET, text, replyToId: null, sessionKey: undefined, ...over });
  const recover = async (runId) => (input(runId), send(await prepared(runId)));
  return { api, input, prepared, send, notify, recover, warnings: () => warned.mock.calls.map((c) => c.arguments[0]) };
}
const REFUSED = /can't tell whom the interrupted message in thread:[0-9a-f]{32} told: its recovered answer was not sent/;
/** openclaw's entry for a session whose recovery has the runs `ids`. */
const runsOf = (ids, over = {}) => async ({ sessionKey, agentId }) => {
  assert.deepEqual([sessionKey, agentId], [SESSION, "main"]);
  return { sessionId: "s1", restartRecoverySourceIngress: "channel", restartRecoveryRuns: ids.map((runId) => ({ runId, lifecycleGeneration: "g" })), ...over };
};

test("741 R1 the gateway stops mid-turn: the recovered answer tells whom the interrupted message's answer would have told", { skip }, async (t) => {
  // The turn hangs in the agent, and the process ends there: what is left is the queue file.
  const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0, { recipients: [ASKED], groups: ["g1"] })] }) }, config: OPEN, dispatch: () => new Promise(() => {}) });
  await h.until(() => h.contexts.length === 1, "the turn");
  const left = readFileSync(join(h.dir, "queue.json"), "utf8");
  assert.equal(h.threadItems()[0].state, "processing");
  h.stop();
  assert.equal(h.contexts[0].OriginatingTo, TARGET, "where openclaw sends the recovered answer");
  const runId = h.contexts[0].MessageSid; // openclaw's id for the first recovery of that turn

  const g = boot(t, left);
  const { messageId } = await g.recover(runId);
  assert.deepEqual(told(g.api), [narrow]);
  const [sent] = g.api.commentAdds();
  assert.deepEqual([sent.thread_id, sent.content, sent.id], [THREAD, "the recovered answer", messageId]);
  assert.ok(messageId in JSON.parse(readFileSync(join(state, "comms-state", "own-posts.json"), "utf8")).posts, "on own-posts, as every outbound send");
  assertNeverWide(g.api);
});

test("741 R2 every payload of the run, and one openclaw sends again after another restart, tells the same people", { skip }, async (t) => {
  const g = boot(t, queueOf(begun("cm1", T0)));
  g.input("cm1");
  const first = await g.prepared("cm1", { text: "one" });
  await g.send(first);
  await g.send(await g.prepared("cm1", { text: "two", to: `todoist-comms:${TARGET}` }), `todoist-comms:${TARGET}`);
  await g.send(await g.prepared("cm1", { text: "three", replyToId: "cm1" })); // one that already names what it replies to
  const again = boot(t, queueOf(begun("cm1", T0, { state: "done" })));
  await again.send(first);
  assert.deepEqual([...told(g.api), ...told(again.api)], [narrow, narrow, narrow, narrow]);
});

test("741 R3 the message is the one the run is named for, whatever its state, and whoever wrote before or after it", { skip }, async (t) => {
  // As a deploy leaves it: the cut-off message is done, and the plugin has begun a later one before openclaw's recovery starts.
  const others = [begun("cm1", T0 - 1000, { state: "done", recipients: [LATER] }), begun("cm3", T0 + 5000, { recipients: [LATER] })];
  const g = boot(t, queueOf(others[0], begun("cm2", T0, { state: "done" }), others[1]));
  await g.recover("cm2");
  const retried = boot(t, queueOf(others[0], begun("cm2", T0, { state: "queued" }), others[1]));
  await retried.recover("cm2-retry-1"); // the plugin's own second try has this id (monitor.js)
  assert.deepEqual([...told(g.api), ...told(retried.api)], [narrow, narrow]);
});

test("741 R4 a recovery that a further restart needs has a new id: the message is the one the session's earlier runs name", { skip }, async (t) => {
  const queue = queueOf(begun("cm1", T0, { state: "done" }), begun("cm3", T0 + 5000, { recipients: [LATER] }));
  const g = boot(t, queue, runsOf(["an-ordinary-run", "cm1", "cm1-retry-1", "new-id"]));
  await g.recover("new-id");
  const retried = boot(t, queue, runsOf(["cm1-retry-1", "new-id"])); // the plugin's second try was cut off, then its recovery
  await retried.recover("new-id");
  assert.deepEqual([...told(g.api), ...told(retried.api)], [narrow, narrow]);
});

test("741 R5 when the message can't be told, the answer is refused, never sent to more people", { skip }, async (t) => {
  const one = queueOf(begun("cm1", T0), begun("cm3", T0 + 5000, { recipients: [LATER] }));
  const cases = [
    ["a queue that can't be read", "not a queue", "cm1"],
    ["a channel message's turn that no run names", one, "new-id", runsOf(["new-id"])],
    ["runs that name two messages", one, "new-id", runsOf(["cm1", "cm3"])],
    ["no entry for the session", one, "new-id", async () => undefined],
    ["an entry that can't be read", one, "new-id", async () => { throw new Error("no store"); }],
    ["a message no longer in the queue", queueOf(begun("cm9", T0)), "cm1", runsOf(["cm1"])],
  ];
  for (const [what, queue, runId, session] of cases) {
    const g = boot(t, queue, session);
    await assert.rejects(g.recover(runId), REFUSED, what);
    assert.equal(g.warnings().filter((w) => /can't tell which message the recovered answer to thread:/.test(w)).length, 1, what);
    assert.deepEqual(told(g.api), [], what);
  }
  // Found when the answer was prepared, and gone from the queue when it is sent.
  const gone = boot(t, one);
  gone.input("cm1");
  const payload = await gone.prepared("cm1");
  writeFileSync(QUEUE, queueOf(begun("cm9", T0)));
  await assert.rejects(gone.send(payload), REFUSED);
  assert.deepEqual(told(gone.api), []);
});

test("741 R6 a session that isn't read in time refuses the answer before openclaw gives the hook up", { skip }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const g = boot(t, queueOf(begun("cm1", T0)), () => new Promise(() => {}));
  g.input("new-id");
  let payload = "nothing yet"; // not awaited: with no limit in time the test fails, and doesn't hang
  void g.prepared("new-id").then((p) => (payload = p));
  t.mock.timers.tick(14_000); // openclaw waits 15 s
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(payload, { text: "the recovered answer", replyToId: "recovered:" });
});

test("741 R7 the thread's opening post asked: its people are told, on its first try, on its second, and by a later recovery", { skip }, async (t) => {
  const asking = fresh({ content: `${MENTION} hello`, over: { recipients: [ASKED], groups: ["g1"] } });
  const h = await start(t, { threads: { [THREAD]: asking }, config: OPEN, dispatch: () => new Promise(() => {}) });
  await h.until(() => h.contexts.length === 1, "the turn");
  const left = readFileSync(join(h.dir, "queue.json"), "utf8");
  h.stop();
  const runId = h.contexts[0].MessageSid;
  const first = boot(t, left);
  await first.recover(runId);
  await first.recover(`${runId}-retry-1`);
  const later = [];
  for (const earlier of [runId, `${runId}-retry-1`]) {
    const g = boot(t, left, runsOf([earlier, "new-id"]));
    await g.recover("new-id");
    later.push(...told(g.api));
  }
  assert.deepEqual([...told(first.api), ...later], [narrow, narrow, narrow, narrow]);
});

test("741 S1 every other send to the thread tells whom it did: a tool's, another run's, a recovery's own tool send", { skip }, async (t) => {
  const g = boot(t, queueOf(begun("cm1", T0)));
  g.input("cm1");
  await g.send({ text: "a tool send, or a restart notice" });
  await g.send({ text: "a tool send that names a message", replyToId: "cm1" });
  const person = boot(t, queueOf(begun("cm1", T0)));
  person.input("cm1", { provenance: null }); // a person's message
  await person.send(await person.prepared("cm1"));
  const other = boot(t, queueOf(begun("cm1", T0)));
  other.input("cm1", { provenance: { kind: "inter_session", sourceTool: "subagent_announce" } });
  await other.send(await other.prepared("cm1"));
  await other.send(await other.prepared(undefined));
  assert.deepEqual([g, person, other].flatMap((x) => told(x.api)), [wide, wide, wide, wide, wide]);
  assertNeverWide(g.api);
  const held = boot(t, queueOf(begun("cm1", T0)));
  await held.send({ text: "a tool send whose id only holds the mark", replyToId: "not recovered:thread-comment:cm1" });
  assert.deepEqual(told(held.api), [wide]);
});

test("741 S2 a recovery in another session, to another place, or of a run no message started, is as before", { skip }, async (t) => {
  const queue = queueOf(begun("cm1", T0));
  for (const sessionKey of ["agent:main:cron:job-1", `agent:main:twist:group:thread:${TPEER}`, `agent:main:todoist-comms:direct:dm:${TPEER}`, `${SESSION}:more`]) {
    const g = boot(t, queue);
    g.input("cm1", { sessionKey });
    await g.send(await g.prepared("cm1"));
    assert.deepEqual(told(g.api), [wide], sessionKey);
  }
  const g = boot(t, queue);
  g.input("cm1");
  await g.send(await g.prepared("cm1", { to: `thread:${peerOf(2)}` }), `thread:${peerOf(2)}`);
  assert.deepEqual(await g.prepared("cm1", { channel: "twist" }), { text: "the recovered answer" });
  // A subagent's report to the thread's session, cut off: openclaw marks it internal, or not at all.
  const reported = [];
  for (const [left, ingress] of [[queue, "internal"], [queue, undefined], [null, "internal"]]) { // null: no queue file yet
    const r = boot(t, left, runsOf(["new-id"], { restartRecoverySourceIngress: ingress }));
    await r.recover("new-id");
    reported.push(...told(r.api));
  }
  assert.deepEqual([...told(g.api), ...reported], [wide, wide, wide, wide]);
});

test("741 S3 a recovered: id that names another thread's message, or a DM's, is refused", { skip }, async (t) => {
  const elsewhere = begun("cm4", T0, { threadId: peerOf(2), peerId: `thread:${peerOf(2)}` });
  const dm = begun("cm5", T0, { kind: "dm" });
  const g = boot(t, queueOf(elsewhere, dm));
  for (const item of [elsewhere, dm]) await assert.rejects(g.send({ text: "x", replyToId: `recovered:${item.id}` }), REFUSED, item.id);
  assert.deepEqual(told(g.api), []);
});

test("741 S4 a recovered answer to a closed thread is refused, as every send to one", { skip }, async (t) => {
  const g = boot(t, queueOf(begun("cm1", T0)));
  g.api.threads[THREAD].thread.closed = true;
  await assert.rejects(g.recover("cm1"), /closed/);
  assert.deepEqual(told(g.api), []);
});

// comms-plugin-770: openclaw 2026.10.35's own notices about a restart, word for word, and its entry for the session as each goes out.
const CONTINUING = "I'm continuing your interrupted request now (the gateway has just restarted).  Don't be concerned with the lack of typing; I am working behind the scenes and I'll send a message when I'm done!";
const COULDNT = (why) => `I couldn't continue this session after a gateway restart: ${why}. Your transcript is safe. In WebChat, use Resume in new session to continue it; in other channels, use /new or /reset to start a replacement session.`;
const UNCONFIRMED = "I couldn\u2019t confirm whether my previous reply reached this chat, so I won\u2019t resend it automatically. Please ask for any missing remainder.";
const entryOf = (over) => async ({ sessionKey, agentId, readConsistency }) => {
  assert.deepEqual([sessionKey, agentId, readConsistency], [SESSION, "main", "latest"]);
  return { sessionId: "s1", ...over };
};
/** openclaw's own id for the turn of a message (its buildChannelSourceTurnId): the entry names a claimed turn by it. */
const turn = (sid) => `channel-user:v1:${createHash("sha256").update(JSON.stringify(["todoist-comms", "default", TARGET, sid])).digest("hex")}`;
const resumed = (source, over = {}) => entryOf({ restartRecoveryDeliveryRunId: "new-id", restartRecoveryDeliverySourceRunId: source, restartRecoverySourceIngress: "channel", ...over });
const gaveUp = (source, over = {}) => entryOf({ status: "failed", restartRecoveryDeliverySourceRunId: source, ...over });
const OWED = { intentId: "i1", createdAt: T0 + 1000, state: "owed" };
const settled = (ended, over = {}) => entryOf({ pendingDeliveryNotice: OWED, restartRecoveryTerminalRunIds: ended, ...over });
const unsettled = (final, over = {}) => settled([turn("cm3")], { pendingFinalDelivery: final, ...over });
/** The thread's queue: the message a notice is about, and a later one that tells somebody else. */
const two = (over = {}) => queueOf(begun("cm1", T0, { state: "done", ...over }), begun("cm3", T0 + 5000, { recipients: [LATER] }));
const PLACED = /can't tell which message openclaw's restart notice to thread:/;
/** Whom `text` tells, over `queue` and openclaw's entry `session`, and how many lines say its message can't be told. */
async function toldBy(t, text, session, { queue = two(), ...over } = {}) {
  const g = boot(t, queue, session);
  await g.notify(text, over);
  assertNeverWide(g.api);
  return [...told(g.api), g.warnings().filter((w) => PLACED.test(w)).length];
}

test("770 N1 'I'm continuing your interrupted request' tells whom the interrupted message's answer would have told", { skip }, async (t) => {
  assert.deepEqual(await toldBy(t, CONTINUING, resumed(turn("cm1"))), [narrow, 0]);
  const again = { queue: two({ noAnswer: { tries: 2 } }) };
  for (const sid of ["cm1", "cm1-retry-1", "cm1-retry-2"]) assert.deepEqual(await toldBy(t, CONTINUING, resumed(turn(sid)), again), [narrow, 0], `the plugin's own later try: ${sid}`);
  for (const sid of ["cm1", "cm1-retry-1"]) assert.deepEqual(await toldBy(t, CONTINUING, resumed(sid), again), [narrow, 0], `a turn cut off before openclaw claimed it: ${sid}`);
  assert.deepEqual(await toldBy(t, CONTINUING, resumed(turn("thread-comment:cm1")), { queue: two({ messageId: undefined }) }), [narrow, 0], "the thread's opening post");
});

test("770 N2 'I couldn't continue this session' tells whom the interrupted message's answer would have told", { skip }, async (t) => {
  assert.deepEqual(await toldBy(t, COULDNT("blocked after 3 automatic attempts; use /new"), gaveUp(turn("cm1"))), [narrow, 0]);
  assert.deepEqual(await toldBy(t, COULDNT("one line\nand another"), gaveUp(turn("cm1"))), [narrow, 0]);
});

test("770 N3 'I couldn't confirm my previous reply' tells whom that reply was for", { skip }, async (t) => {
  assert.deepEqual(await toldBy(t, UNCONFIRMED, unsettled({ intentId: "i1", sourceRunId: turn("cm1") })), [narrow, 0], "while openclaw still holds the reply");
  const done = (at) => ({ queue: two({ finishedAt: T0 + at }) });
  const again = { queue: two({ claimedAt: T0 + 3000 }) };
  assert.deepEqual(await toldBy(t, UNCONFIRMED, unsettled({ intentId: "i1", sourceRunId: turn("cm1") }), done(500)), [narrow, 0], "a recovery's reply, held, for a message the plugin had closed");
  assert.deepEqual(await toldBy(t, UNCONFIRMED, unsettled({ intentId: "i1", sourceRunId: turn("cm1") }), { queue: two({ claimedAt: T0 + 3000, begunAt: T0 + 3000 }) }), [narrow, 0], "held, and its message begun again by a plugin that kept no first time");
  assert.deepEqual(await toldBy(t, UNCONFIRMED, settled([turn("cm0"), turn("cm1")])), [narrow, 0], "once openclaw has settled it");
  assert.deepEqual(await toldBy(t, UNCONFIRMED, settled([turn("cm1")]), again), [narrow, 0], "settled, and its message begun again");
  assert.deepEqual(await toldBy(t, UNCONFIRMED, settled([turn("cm1")]), { queue: two({ begunAt: undefined }) }), [narrow, 0], "a row an older plugin wrote");
  const earlier = { queue: queueOf(begun("cm0", T0 - 5000, { recipients: [LATER], state: "done", finishedAt: T0 - 1 }), begun("cm1", T0), begun("cm4", undefined, { state: "queued" })) };
  assert.deepEqual(await toldBy(t, UNCONFIRMED, settled([turn("cm0"), turn("cm1")]), earlier), [narrow, 0], "after an earlier message, and with one not begun yet");
  assert.deepEqual(await toldBy(t, UNCONFIRMED, settled([turn("cm0"), turn("cm1")]), done(1500)), [narrow, 0], "and the message is closed");
});

test("770 N4 a notice whose message can't be told goes to today's audience, and the log says so", { skip }, async (t) => {
  const cases = [
    ["no entry", CONTINUING, async () => undefined],
    ["an entry that can't be read", CONTINUING, async () => { throw new Error("no store"); }],
    ["a claim nothing holds any more", CONTINUING, resumed(turn("cm1"), { restartRecoveryDeliveryRunId: undefined })],
    ["a run no message started", CONTINUING, resumed("announce:x")],
    ["a later try than the queue has", CONTINUING, resumed(turn("cm1-retry-1"))],
    ["no run", CONTINUING, resumed(undefined)],
    ["a message that left the queue", CONTINUING, resumed(turn("cm1")), { queue: null }],
    ["a queue that can't be read", CONTINUING, resumed(turn("cm1")), { queue: "not a queue" }],
    ["another turn since the recovery gave up", COULDNT("why"), gaveUp(turn("cm3"), { status: undefined })],
    ["no notice owed", UNCONFIRMED, settled([turn("cm1")], { pendingDeliveryNotice: { ...OWED, state: "acknowledged" } })],
    ["another reply held", UNCONFIRMED, unsettled({ intentId: "i2", sourceRunId: turn("cm1") })],
    ["a held reply with no run", UNCONFIRMED, unsettled({ intentId: "i1" }, { restartRecoveryTerminalRunIds: [turn("cm1")] })],
    ["no run ended", UNCONFIRMED, settled(undefined)],
    ["a later message's run ended last", UNCONFIRMED, settled([turn("cm1"), turn("cm3")])],
    ["a reply no message asked for, after the last message was answered", UNCONFIRMED, settled([turn("cm1")]), { queue: two({ finishedAt: T0 + 500 }) }],
    // cm1's first try failed; cm3 was answered while it waited; cm1's next try ended last. The reply is cm3's.
    ["another message answered between its tries, the next under a new id", UNCONFIRMED, settled([turn("cm3"), turn("cm1-retry-1")]), { queue: queueOf(begun("cm1", T0, { claimedAt: T0 + 3000, noAnswer: { tries: 1 } }), begun("cm3", T0 + 500, { recipients: [LATER] })) }],
    ["another message answered between its tries, the next under the same id", UNCONFIRMED, settled([turn("cm3"), turn("cm1")]), { queue: queueOf(begun("cm1", T0, { claimedAt: T0 + 3000 }), begun("cm3", T0 + 500, { recipients: [LATER] })) }],
    ["a later message on a row an older plugin wrote", UNCONFIRMED, settled([turn("cm3")]), { queue: queueOf(begun("cm1", T0), begun("cm3", T0 + 5000, { begunAt: undefined, recipients: [LATER] })) }],
    ["a message asked again and finished before the reply was made", UNCONFIRMED, settled([turn("cm1")]), { queue: two({ claimedAt: T0 + 300, finishedAt: T0 + 500 }) }],
    ["a later message begun as the reply was made", UNCONFIRMED, settled([turn("cm3")]), { queue: queueOf(begun("cm1", T0), begun("cm3", T0 + 1000, { recipients: [LATER] })) }],
    ["a message finished as the reply was made", UNCONFIRMED, settled([turn("cm1")]), { queue: two({ finishedAt: T0 + 1000 }) }],
    ["a recovery's own run ended last", UNCONFIRMED, settled([turn("cm1"), "new-id"])],
  ];
  for (const [what, text, session, over] of cases) assert.deepEqual(await toldBy(t, text, session, over), [wide, 1], what);
});

test("770 N6 a message asked again keeps the time it was first begun, so the notice about its first reply tells its people", { skip }, async (t) => {
  const threads = () => ({ [THREAD]: fresh({ comments: [comment(0, { recipients: [ASKED], groups: ["g1"] })] }) });
  const begin = async (row) => {
    const h = await start(t, { threads: threads(), config: OPEN, dispatch: () => new Promise(() => {}), ...(row ? { queue: { [row.id]: row } } : {}) });
    await h.until(() => h.contexts.length === 1, "the turn");
    const [item] = h.threadItems(), left = readFileSync(join(h.dir, "queue.json"), "utf8");
    h.stop();
    return { item, left, sid: h.contexts[0].MessageSid };
  };
  const { item: row } = await begin();
  const reply = (sid) => settled([turn(sid)], { pendingDeliveryNotice: { ...OWED, createdAt: T0 - 20_000 } });
  const waited = await begin({ ...row, state: "queued", attempts: 0, enqueuedAt: T0 - 30_000, claimedAt: undefined, begunAt: undefined, turnStart: undefined });
  assert.equal(waited.item.begunAt, T0, "the first try's time, not the time it was queued");
  // The process died with the turn running; at boot the plugin finds no answer and asks again.
  const cut = await begin({ ...row, claimedAt: T0 - 30_000, begunAt: T0 - 30_000 });
  assert.deepEqual([cut.item.begunAt, cut.item.claimedAt], [T0 - 30_000, T0], "the time of its first try");
  assert.deepEqual(await toldBy(t, UNCONFIRMED, reply(cut.sid), { queue: cut.left }), [narrow, 0]);
  const old = await begin({ ...row, claimedAt: T0 - 30_000, begunAt: undefined });
  assert.deepEqual(await toldBy(t, UNCONFIRMED, reply(old.sid), { queue: old.left }), [wide, 1], "a row an older plugin wrote, asked again");
});

test("770 N5 a session that isn't read in time doesn't hold a notice up", { skip }, async (t) => {
  let asked;
  const reading = new Promise((r) => (asked = r));
  const g = boot(t, two(), () => (asked(), new Promise(() => {})));
  const late = new Promise((_, reject) => setTimeout(reject, 5000, new Error("the notice still waits")).unref()); // a real timer, set before the clock is mocked
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent = g.notify(CONTINUING);
  await reading;
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(3000); // openclaw gives the whole send 10 s
  await Promise.race([sent, late]);
  assert.deepEqual(told(g.api), [wide]);
});

test("770 S1 every other send to the thread tells whom it did, and the session isn't read for it", { skip }, async (t) => {
  for (const text of [CONTINUING, COULDNT("why"), UNCONFIRMED]) {
    assert.deepEqual(await toldBy(t, text, undefined, { sessionKey: SESSION }), [wide, 0], "the agent's own send of the same words");
    assert.deepEqual(await toldBy(t, `${text} And more.`, undefined), [wide, 0], "words after it");
    assert.deepEqual(await toldBy(t, `They said: ${text}`, undefined), [wide, 0], "words before it");
  }
  assert.deepEqual(await toldBy(t, "the daily report", undefined), [wide, 0]);
});
