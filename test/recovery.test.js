// comms-plugin-741: openclaw's restart recovery answers a cut-off thread turn through the outbound adapter. That answer tells
// whom the interrupted message's own answer would have told, and every other send tells whom it did before. The turn is the
// real monitor's, stopped mid-way (thread-harness.js); openclaw's part after the restart is recover(), below, with the
// plugin's own entry, hooks and adapter, and what openclaw 2026.10.35 gives them (the ticket's spec has the lines).
import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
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
  enqueuedAt: T0, claimedAt, turnStart: { claimedAt, objIndex: 0 }, recipients: [ASKED], groups: ["g1"], ...over,
});
const queueOf = (...items) => JSON.stringify({ items: Object.fromEntries(items.map((i) => [i.id, i])), tombstones: [] });

/** The gateway after the restart: the plugin registered anew over `queue`, and the Comms its sends reach. */
function boot(t, queue) {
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
  entry.register({ on: (name, handler) => (hooks[name] = handler) });
  const { sendText } = entry.plugin.outbound.attachedResults;
  /** openclaw saves the input a run answers. */
  const input = (runId, { provenance = RECOVERY, sessionKey = SESSION, role = "user" } = {}) =>
    assert.equal(hooks.before_message_write?.({ message: { role, content: "go on", idempotencyKey: `${runId}:user`, provenance } }, { agentId: "main", sessionKey }), undefined, "the saved input stays as it is");
  /** The payload of a run's answer, once the hook has seen it. */
  const prepared = async (runId, { to = TARGET, channel = "todoist-comms", text = "the recovered answer" } = {}) => {
    const payload = { text };
    const result = await hooks.reply_payload_sending?.({ payload, kind: "final", channel, sessionKey: SESSION, runId }, { channelId: channel, conversationId: to, sessionKey: SESSION, runId });
    return result?.payload ?? payload;
  };
  const send = (payload, to = TARGET) => sendText({ cfg, to, text: payload.text, replyToId: payload.replyToId ?? null });
  const recover = async (runId = "run-1", to = TARGET) => (input(runId), send(await prepared(runId, { to }), to));
  return { api, input, prepared, send, recover, warnings: () => warned.mock.calls.map((c) => c.arguments[0]) };
}

test("741 R1 the gateway stops mid-turn: the recovered answer tells whom the interrupted message's answer would have told", { skip }, async (t) => {
  // The turn hangs in the agent, and the process ends there: what is left is the queue file.
  const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0, { recipients: [ASKED], groups: ["g1"] })] }) }, config: OPEN, dispatch: () => new Promise(() => {}) });
  await h.until(() => h.contexts.length === 1, "the turn");
  const left = readFileSync(join(h.dir, "queue.json"), "utf8");
  assert.equal(h.threadItems()[0].state, "processing");
  h.stop();
  assert.equal(h.contexts[0].OriginatingTo, TARGET, "where openclaw sends the recovered answer");

  const g = boot(t, left);
  const { messageId } = await g.recover();
  assert.deepEqual(told(g.api), [narrow]);
  const [sent] = g.api.commentAdds();
  assert.deepEqual([sent.thread_id, sent.content, sent.id], [THREAD, "the recovered answer", messageId]);
  assert.ok(messageId in JSON.parse(readFileSync(join(state, "comms-state", "own-posts.json"), "utf8")).posts, "on own-posts, as every outbound send");
  assertNeverWide(g.api);
});

test("741 R2 every payload of the run, and one openclaw sends again after another restart, tells the same people", { skip }, async (t) => {
  const g = boot(t, queueOf(begun("cm1", T0)));
  g.input("run-1");
  const first = await g.prepared("run-1", { text: "one" });
  await g.send(first);
  await g.send(await g.prepared("run-1", { text: "two", to: `todoist-comms:${TARGET}` }), `todoist-comms:${TARGET}`);
  const again = boot(t, queueOf(begun("cm1", T0, { state: "done" })));
  await again.send(first);
  assert.deepEqual([...told(g.api), ...told(again.api)], [narrow, narrow, narrow]);
});

test("741 R3 the message is the thread's last begun when the recovery starts, whatever came before, waits, or begins after", { skip }, async (t) => {
  const before = begun("cm1", T0 - 1000, { state: "done", recipients: [LATER], groups: [] });
  const cut = begun("cm2", T0, { state: "queued" });
  const { turnStart: _t, claimedAt: _c, ...waiting } = begun("cm3", 0, { state: "queued", recipients: [LATER], groups: [] });
  const elsewhere = begun("cm4", T0 + 1000, { threadId: peerOf(2), peerId: `thread:${peerOf(2)}`, recipients: [LATER], groups: [] });
  const dm = { ...elsewhere, id: "conv:1", kind: "dm", threadId: TPEER };
  const g = boot(t, queueOf(cut, before, waiting, elsewhere, dm));
  g.input("run-1");
  const later = { ...waiting, state: "processing", claimedAt: T0 + 2000, turnStart: { claimedAt: T0 + 2000, objIndex: 1 } };
  writeFileSync(QUEUE, queueOf(cut, before, later, elsewhere, dm));
  g.input("run-1"); // openclaw may save an input twice
  await g.send(await g.prepared("run-1"));
  assert.deepEqual(told(g.api), [narrow]);
});

test("741 R4 a queue that can't be read, or no longer holds the message: the answer is refused, never sent to more people", { skip }, async (t) => {
  const g = boot(t, "not a queue");
  await assert.rejects(g.recover(), /can't tell whom the interrupted message in thread:[0-9a-f]{32} told: its recovered answer was not sent/);
  assert.equal(g.warnings().filter((w) => /the queue can't be read/.test(w)).length, 1);
  const gone = boot(t, queueOf(begun("cm1", T0)));
  gone.input("run-1");
  const payload = await gone.prepared("run-1");
  writeFileSync(QUEUE, queueOf(begun("cm9", T0)));
  await assert.rejects(gone.send(payload), /was not sent/);
  assert.deepEqual([told(g.api), told(gone.api)], [[], []]);
});

test("741 S1 every other send to the thread tells whom it did: a tool's, another run's, a recovery's own tool send", { skip }, async (t) => {
  const g = boot(t, queueOf(begun("cm1", T0)));
  g.input("run-1");
  await g.send({ text: "a tool send, or a restart notice" });
  await g.send({ text: "a tool send that names a message", replyToId: "cm1" });
  g.input("run-2", { provenance: null }); // a person's message
  await g.send(await g.prepared("run-2"));
  g.input("run-3", { provenance: { kind: "inter_session", sourceTool: "subagent_announce" } });
  await g.send(await g.prepared("run-3"));
  await g.send(await g.prepared(undefined));
  assert.deepEqual(told(g.api), [wide, wide, wide, wide, wide]);
  assertNeverWide(g.api);
});

test("741 S2 a recovery of another session, to another place, or in a thread nobody's message began a turn in, is as before", { skip }, async (t) => {
  const g = boot(t, queueOf(begun("cm1", T0)));
  g.input("cron", { sessionKey: "agent:main:cron:job-1" });
  await g.send(await g.prepared("cron"));
  g.input("run-1");
  await g.send(await g.prepared("run-1", { to: `thread:${peerOf(2)}` }), `thread:${peerOf(2)}`);
  assert.deepEqual(await g.prepared("run-1", { channel: "twist" }), { text: "the recovered answer" });
  const none = boot(t, null);
  await none.recover();
  assert.deepEqual([...told(g.api), ...told(none.api)], [wide, wide, wide]);
});
