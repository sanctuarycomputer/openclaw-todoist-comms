import "./no-network.js";
import { fileURLToPath } from "node:url";
import { createMuteList } from "../src/mutes.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQueueStore } from "../src/queue.js";
import { createConsumer, BACKOFF_MS, MAX_ATTEMPTS, MAX_GLOBAL_TURNS, HIGH_WATER, HUNG_TURN_ALERT_MS, REPLAY_HORIZON_MS, NoAnswerError, isPermanentError, syncSkipReason } from "../src/consumer.js";
import { storageAlertText, isRepeatIncident, incidentKey, ALERT_HEADER, backlogAlertText, hungTurnAlertText } from "../src/consumer.js";

// twist-plugin-399: every temp folder this file makes is removed after its tests, pass or fail.
const tempDirs = [];
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  const errors = [];
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      errors.push(err);
    }
  }
  if (errors.length) throw new AggregateError(errors, `twist-plugin-399: ${errors.length} temp folder(s) not removed`);
});

const BOT = 634870;
const T0 = 1_785_900_000_000;
const SEC = T0 / 1000; // "now" in Comms' seconds — items are dated relative to this
const MENTION = `[Bot](comms-mention://${BOT}) hello`;

function baseItem(id, over = {}) {
  return {
    id, kind: "conv", peerId: "conv:1", conversationId: 1, messageId: 500,
    objIndex: 0, senderId: 427360, senderName: "Hugh", content: MENTION, postedTs: 1785900000,
    firstSightBacklog: false, state: "queued", attempts: 0, nextAttemptAt: 0, enqueuedAt: T0, ...over,
  };
}
async function harness({ items = [], clock = { t: T0 }, runTurn, probe, classifyPeer, admission, queue: sharedQueue, inFlight, calls: sharedCalls, isBotSender, isMuted, loopBreaker, threadNeedsMention, log = () => {} } = {}) {
  const dir = tempDir("twistc-");
  const queue = sharedQueue ?? createQueueStore(join(dir, "queue.json"));
  if (!sharedQueue) await queue.load();
  await queue.enqueueAll(items, clock.t);
  const calls = sharedCalls ?? { turns: [], reacts: [], alerts: [], replies: [] };
  const consumer = createConsumer({
    queue, botUserId: BOT, now: () => clock.t, log,
    ...(inFlight ? { inFlight } : {}),
    ...(isBotSender ? { isBotSender } : {}),
    ...(isMuted ? { isMuted } : {}),
    ...(loopBreaker ? { loopBreaker } : {}),
    ...(threadNeedsMention ? { threadNeedsMention } : {}),
    classifyPeer: classifyPeer ?? (async () => "groupdm"),
    admission: admission ?? (async () => ({ admit: true, admission: "dispatch", commandAuthorized: false })),
    runTurn: runTurn ?? (async (item) => { calls.turns.push(item.id); }),
    probe: probe ?? (async () => false),
    react: async (item, verb, emoji) => { calls.reacts.push([item.id, verb, emoji]); },
    alert: async (text) => { calls.alerts.push(text); },
    replyInPlace: async (item, text) => { calls.replies.push([item.id, text]); },
    failureSink: () => {},
  });
  return { queue, consumer, calls, clock };
}
async function drain(consumer) { await consumer.tick(); await consumer.idle(); await consumer.tick(); await consumer.idle(); } // claim pass + settle pass
// Flush pending microtasks without waiting on any promise to settle. Needed where a
// claimed item's settle() is deliberately left in-flight (blocked on an external gate) —
// consumer.idle() would hang in that case since it awaits ALL tracked settle promises.
const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

test("happy path: mention dispatched, reactions cycled, item done", async () => {
  const { queue, consumer, calls } = await harness({ items: [baseItem("conv-msg:500")] });
  await drain(consumer);
  assert.deepEqual(calls.turns, ["conv-msg:500"]);
  assert.equal(queue.get("conv-msg:500").state, "done");
  assert.deepEqual(calls.reacts.map((r) => `${r[1]}:${r[2]}`), ["add:⏳", "remove:⏳", "add:✅"]);
});

test("policy skips are terminal and reasoned: no-mention / backlog / admission", async () => {
  const { queue, consumer, calls } = await harness({
    items: [
      baseItem("conv-msg:1", { content: "no mention here" }),
      baseItem("conv-msg:2", { peerId: "conv:2", firstSightBacklog: true }),
      baseItem("conv-msg:3", { peerId: "conv:3" }),
    ],
    admission: async (item) => ({ admit: item.id !== "conv-msg:3", admission: item.id === "conv-msg:3" ? "deny" : "dispatch", commandAuthorized: false }),
  });
  await drain(consumer); await drain(consumer);
  assert.equal(queue.get("conv-msg:1").reason, "no-mention");
  assert.equal(queue.get("conv-msg:2").reason, "backlog");
  assert.equal(queue.get("conv-msg:3").reason, "admission:deny");
  for (const id of ["conv-msg:1", "conv-msg:2", "conv-msg:3"]) assert.equal(queue.get(id).state, "skipped");
  assert.equal(calls.turns.length, 0); // none of these should ever have reached runTurn
});

// Forward pagination drains a whole cursor gap, so a long outage can enqueue day-old
// mentions. Answering those publicly on the way back up would be worse than not answering:
// anything older than the replay horizon when it is CLAIMED is recorded skipped:stale.
test("replay horizon: items older than 24h at claim time are skipped, fresher ones dispatch", async () => {
  const { queue, consumer, calls } = await harness({
    items: [
      baseItem("conv-msg:old", { peerId: "conv:old", postedTs: SEC - 25 * 3600 }),
      baseItem("conv-msg:recent", { peerId: "conv:recent", postedTs: SEC - 23 * 3600 }),
    ],
  });
  await drain(consumer); await drain(consumer);
  assert.equal(queue.get("conv-msg:old").state, "skipped");
  assert.equal(queue.get("conv-msg:old").reason, "stale");
  assert.deepEqual(calls.turns, ["conv-msg:recent"]); // the 25h item never reached runTurn
  assert.equal(queue.get("conv-msg:recent").state, "done");
  assert.equal(REPLAY_HORIZON_MS, 24 * 3600 * 1000);
});

test("dms bypass the mention requirement", async () => {
  const { queue, consumer, calls } = await harness({
    items: [baseItem("conv-msg:9", { content: "plain question" })],
    classifyPeer: async () => "dm",
  });
  await drain(consumer);
  assert.deepEqual(calls.turns, ["conv-msg:9"]);
  assert.equal(queue.get("conv-msg:9").state, "done");
});

test("transient failure rides the backoff ladder then dead-letters loudly", async () => {
  const clock = { t: T0 };
  const { queue, consumer, calls } = await harness({
    clock, runTurn: async () => { throw new Error("model exploded"); },
    items: [baseItem("conv-msg:500")],
  });
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    await drain(consumer);
    const it = queue.get("conv-msg:500");
    if (attempt < MAX_ATTEMPTS) {
      assert.equal(it.state, "queued", `attempt ${attempt}`);
      assert.equal(it.nextAttemptAt, clock.t + BACKOFF_MS[attempt - 1]);
      clock.t = it.nextAttemptAt;
    } else {
      assert.equal(it.state, "failed");
    }
  }
  assert.equal(calls.replies.length, 1);            // in-place apology
  assert.equal(calls.alerts.length, 1);             // ops alert
  assert.ok(calls.reacts.some((r) => r[2] === "❌"));
});

// A suppressed incomplete_turn placeholder makes runTurn throw so the item retries instead
// of being recorded answered. That failure lands while the ⏳ is on the message, and the
// next attempt can be an hour out — clearing it in the meantime tells the human "nothing is
// happening here" and then flickers it back. It stays until the item is genuinely terminal.
test("retryable failure keeps the ⏳ on the message; only a terminal outcome clears it", async () => {
  const clock = { t: T0 };
  const { queue, consumer, calls } = await harness({
    clock,
    runTurn: async () => { throw new Error("incomplete-turn fallback suppressed — retrying"); },
    items: [baseItem("conv-msg:500")],
  });
  await drain(consumer);
  assert.equal(queue.get("conv-msg:500").state, "queued");
  assert.equal(queue.get("conv-msg:500").nextAttemptAt, T0 + BACKOFF_MS[0]);
  assert.deepEqual(calls.reacts.map((r) => `${r[1]}:${r[2]}`), ["add:⏳"]); // nothing removed

  for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++) {
    clock.t = queue.get("conv-msg:500").nextAttemptAt;
    await drain(consumer);
  }
  assert.equal(queue.get("conv-msg:500").state, "failed");
  assert.equal(calls.reacts.filter((r) => r[1] === "remove" && r[2] === "⏳").length, 1); // exactly once, at the end
  assert.ok(calls.reacts.some((r) => r[2] === "❌"));
  assert.equal(calls.replies.length, 1); // the sender is told, rather than left with a stale ⏳
});

test("permanent errors classify to skipped:gone without retries", async () => {
  const err = Object.assign(new Error("Message not found"), { status: 404 });
  const { queue, consumer } = await harness({ runTurn: async () => { throw err; }, items: [baseItem("conv-msg:500")] });
  await drain(consumer);
  assert.equal(queue.get("conv-msg:500").state, "skipped");
  assert.equal(queue.get("conv-msg:500").reason, "gone");
  assert.equal(isPermanentError(err), true);
  // Ruling: generic 400s are NOT permanent — they ride the retry ladder like anything else.
  assert.equal(isPermanentError(Object.assign(new Error("bad request"), { status: 400 })), false);
});

test("per-peer serialization: second item in same peer waits, then runs", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { queue, consumer, calls } = await harness({
    runTurn: async (item) => { calls.turns.push(item.id); if (item.id === "conv-msg:1") await gate; },
    items: [baseItem("conv-msg:1", { postedTs: SEC - 200 }), baseItem("conv-msg:2", { postedTs: SEC - 100 })],
  });
  await consumer.tick();
  await flushMicrotasks();
  assert.deepEqual(calls.turns, ["conv-msg:1", "conv-msg:1"].slice(0, 1)); // only first claimed
  await consumer.tick();
  await flushMicrotasks();
  assert.equal(calls.turns.length, 1); // still waiting on same peer
  release(); await Promise.resolve(); await drain(consumer);
  assert.equal(calls.turns.length, 2);
  assert.equal(queue.get("conv-msg:2").state, "done");
});

test("boot recovery: orphan with reply-after-claim is done; silent orphan requeues", async () => {
  const { queue, consumer } = await harness({
    items: [baseItem("conv-msg:1", { peerId: "conv:1" }), baseItem("conv-msg:2", { peerId: "conv:2" })],
    probe: async (item) => item.id === "conv-msg:1",
  });
  await queue.transition("conv-msg:1", { state: "processing", claimedAt: T0, attempts: 1 });
  await queue.transition("conv-msg:2", { state: "processing", claimedAt: T0, attempts: 2 });
  await consumer.recoverOrphans();
  assert.equal(queue.get("conv-msg:1").state, "done");
  assert.equal(queue.get("conv-msg:2").state, "queued");
  assert.equal(queue.get("conv-msg:2").attempts, 2); // attempts preserved
});

// The reply is already in Comms by the time we mark the item done. If THAT write fails and
// the generic failure path requeues the item, the turn re-runs and the human gets a second
// answer. Recording success is therefore not retryable — the item is left "processing" for
// boot recovery, which probes Comms, sees our reply, and settles it without re-dispatching.
test("recorded-success failure does not re-dispatch the turn (no duplicate reply)", async () => {
  const { queue, consumer, calls } = await harness({ items: [baseItem("conv-msg:500")] });
  const realTransition = queue.transition.bind(queue);
  let failed = false;
  queue.transition = async (id, patch, now) => {
    if (patch.state === "done" && !failed) { failed = true; throw new Error("ENOSPC recording done"); }
    return realTransition(id, patch, now);
  };
  await drain(consumer);
  assert.deepEqual(calls.turns, ["conv-msg:500"]);   // ran exactly once
  assert.equal(queue.get("conv-msg:500").state, "processing"); // NOT requeued
  assert.equal(calls.alerts.length, 1);
  assert.match(calls.alerts[0], /^Comms queue: item conv-msg:500 \([^)]+\) answered but could not be recorded done: /);

  await drain(consumer); // a later tick must not pick it up either
  assert.deepEqual(calls.turns, ["conv-msg:500"]);
});

// An item whose turn kills the process is poison: recoverOrphans requeuing it
// unconditionally means it re-claims (and re-crashes) on every single boot, forever.
test("boot recovery dead-letters a poison orphan instead of requeueing it forever", async () => {
  const { queue, consumer, calls } = await harness({
    items: [baseItem("conv-msg:1", { attempts: MAX_ATTEMPTS })],
    probe: async () => false,
  });
  await queue.transition("conv-msg:1", { state: "processing", claimedAt: T0, attempts: MAX_ATTEMPTS });
  await consumer.recoverOrphans();
  assert.equal(queue.get("conv-msg:1").state, "failed"); // not "queued"
  assert.equal(calls.alerts.length, 1);
  assert.match(calls.alerts[0], /^# Twist Inbox via \[Stacksbot\]\(.*\)\nNeeds Hugh: the bot couldn't answer .* message after 6 tries and has given up on it/);
  assert.equal(calls.replies.length, 1);                 // in-place apology
  assert.ok(calls.reacts.some((r) => r[2] === "❌"));
});

test("recoverOrphans: a rejecting probe requeues the item rather than throwing", async () => {
  const { queue, consumer } = await harness({
    items: [baseItem("conv-msg:1")],
    probe: async () => { throw new Error("probe blew up"); },
  });
  await queue.transition("conv-msg:1", { state: "processing", claimedAt: T0, attempts: 1 });
  await assert.doesNotReject(() => consumer.recoverOrphans());
  assert.equal(queue.get("conv-msg:1").state, "queued");
});

test("MAX_GLOBAL_TURNS caps concurrent claims across distinct peers", async () => {
  const gates = [];
  const items = [1, 2, 3, 4].map((n) => baseItem(`g-${n}`, { peerId: `conv:g-${n}` }));
  const { consumer, calls } = await harness({
    items,
    runTurn: async (item) => { calls.turns.push(item.id); await new Promise((resolve) => gates.push(resolve)); },
  });
  await consumer.tick();
  await flushMicrotasks();
  assert.equal(calls.turns.length, MAX_GLOBAL_TURNS); // only 3 of the 4 distinct-peer items started
  assert.equal(consumer.inFlightCount(), MAX_GLOBAL_TURNS);
  gates.forEach((g) => g());
  await consumer.idle();
});

// An in-process channel restart (stopChannel + startChannel, no drain) leaves the outgoing
// consumer's turns running while a NEW consumer is built over the same queue file. The
// shared store alone does not protect the invariants — a live turn's own item is
// "processing" (so it can't be re-claimed), but OTHER queued items on that peer would still
// look claimable to a consumer whose in-flight map is empty. The shared map is what makes
// per-peer exclusion and the global cap span instances.
test("restart overlap: a second consumer sharing queue+inFlight respects per-peer exclusion", async () => {
  const gates = [];
  const inFlight = new Map();
  const calls = { turns: [], reacts: [], alerts: [], replies: [] };
  const runTurn = async (item) => { calls.turns.push(item.id); await new Promise((resolve) => gates.push(resolve)); };
  // Instance A ("outgoing"): claims peer P's oldest item; its turn never settles.
  const a = await harness({
    inFlight, calls, runTurn,
    items: [baseItem("conv-msg:1", { peerId: "conv:P", postedTs: SEC - 200 }), baseItem("conv-msg:2", { peerId: "conv:P", postedTs: SEC - 100 })],
  });
  await a.consumer.tick();
  await flushMicrotasks();
  assert.deepEqual(calls.turns, ["conv-msg:1"]);

  // Instance B ("incoming"): same queue store, same in-flight map, fresh consumer.
  const b = await harness({ queue: a.queue, inFlight, calls, runTurn });
  await b.consumer.tick();
  await flushMicrotasks();
  assert.deepEqual(calls.turns, ["conv-msg:1"]); // conv-msg:2 NOT claimed — peer P is busy
  assert.equal(b.consumer.inFlightCount(), 1);   // B sees A's turn

  gates.forEach((g) => g());
  await a.consumer.idle();
  await b.consumer.tick(); // peer freed: B now runs the second item
  await flushMicrotasks();
  assert.deepEqual(calls.turns, ["conv-msg:1", "conv-msg:2"]);
  gates.forEach((g) => g()); // release the second turn's gate too
  await b.consumer.idle();
  assert.equal(b.queue.get("conv-msg:2").state, "done");
});

test("restart overlap: MAX_GLOBAL_TURNS spans consumer instances via the shared inFlight map", async () => {
  const gates = [];
  const inFlight = new Map();
  const calls = { turns: [], reacts: [], alerts: [], replies: [] };
  const runTurn = async (item) => { calls.turns.push(item.id); await new Promise((resolve) => gates.push(resolve)); };
  const a = await harness({
    inFlight, calls, runTurn,
    items: Array.from({ length: MAX_GLOBAL_TURNS }, (_, i) => baseItem(`g-${i}`, { peerId: `conv:g-${i}` })),
  });
  await a.consumer.tick();
  await flushMicrotasks();
  assert.equal(calls.turns.length, MAX_GLOBAL_TURNS);

  // Fresh consumer, distinct peers still queued — but every global slot is already taken.
  const b = await harness({
    queue: a.queue, inFlight, calls, runTurn,
    items: [baseItem("g-extra", { peerId: "conv:g-extra" })],
  });
  await b.consumer.tick();
  await flushMicrotasks();
  assert.equal(calls.turns.length, MAX_GLOBAL_TURNS); // no 2×cap during the overlap
  assert.equal(b.queue.get("g-extra").state, "queued");

  gates.forEach((g) => g());
  await a.consumer.idle(); await b.consumer.idle();
});

test("HIGH_WATER alert fires once when queue depth exceeds the threshold, not again next tick", async () => {
  const gates = [];
  const items = Array.from({ length: HIGH_WATER + 1 }, (_, i) => baseItem(`hw-${i}`, { peerId: `conv:hw-${i}` }));
  const { consumer, calls } = await harness({
    items,
    runTurn: async () => new Promise((resolve) => gates.push(resolve)), // never settles: items stay non-terminal
  });
  await consumer.tick();
  await flushMicrotasks();
  const backlog = calls.alerts.filter((a) => a.includes("messages are waiting for a reply"));
  assert.equal(backlog.length, 1);
  assert.match(backlog[0], /^# Twist Inbox via \[Stacksbot\]\(/);
  assert.match(backlog[0], /Needs Hugh: the bot has stopped keeping up with Twist: 51 messages are waiting for a reply \(more than 50\)\. The oldest is from Hugh/);
  assert.match(backlog[0], /restart the service on Render\.$/);
  await consumer.tick();
  await flushMicrotasks();
  assert.equal(calls.alerts.filter((a) => a.includes("messages are waiting for a reply")).length, 1); // no re-alert
  gates.forEach((g) => g());
  await consumer.idle();
});

// ------------------------------------------------------------------- skip-drain

// A thread item, for the drain tests: the flavor decides which sync-cheap check condemns it.
const histItem = (id, i, over = {}) =>
  baseItem(id, { kind: "thread", peerId: "thread:7", threadId: 7, messageId: 900 + i, objIndex: i, postedTs: SEC - 900 + i, ...over });

test("syncSkipReason decides exactly the checks that need no peer lookup", () => {
  const at = (over) => syncSkipReason(histItem("x", 0, over), T0, BOT);
  assert.equal(at({ firstSightBacklog: true }), "backlog");
  assert.equal(at({ postedTs: SEC - 25 * 3600 }), "stale");
  assert.equal(at({ content: "no mention here" }), "no-mention");
  assert.equal(at({}), null);                                            // a fresh thread mention
  assert.equal(at({ kind: "conv", content: "no mention here" }), null);  // dm-vs-groupdm is async
});

// One claim per peer per tick is the right guard for TURNS, but it used to apply to items
// that were never going to get one: a cold thread's history walked past at one item per
// 5s tick, and the @mention sitting behind it waited every one of those ticks for even a ⏳.
test("skip-drain: a whole unanswerable history clears in ONE tick and the mention is claimed in the same pass", async () => {
  const history = Array.from({ length: 15 }, (_, i) => {
    const flavor = i % 3;
    return histItem(`hist-${i}`, i,
      flavor === 0 ? { content: "just chatter" }              // no-mention
      : flavor === 1 ? { firstSightBacklog: true }            // backlog
      : { postedTs: SEC - 25 * 3600 + i });                   // stale
  });
  const mention = histItem("hist-mention", 99, { postedTs: SEC - 10 });
  const { queue, consumer, calls } = await harness({ items: [...history, mention] });

  await consumer.tick();
  await flushMicrotasks();

  const reasons = history.map((h) => queue.get(h.id));
  assert.equal(reasons.every((r) => r.state === "skipped"), true);
  assert.deepEqual(reasons.map((r) => r.reason).filter((r, i, a) => a.indexOf(r) === i).sort(), ["backlog", "no-mention", "stale"]);
  assert.equal(reasons.every((r) => r.attempts === 0), true); // never claimed: no attempt burned
  assert.deepEqual(calls.turns, ["hist-mention"]);            // claimed in the SAME tick
  await consumer.idle();
  assert.equal(queue.get("hist-mention").state, "done");
});

test("inline skips cost neither a peer slot nor turn budget: other peers still fill the global cap", async () => {
  const gates = [];
  const history = Array.from({ length: 15 }, (_, i) => histItem(`hist-${i}`, i, { content: "just chatter" }));
  const mentions = ["A", "B", "C", "D"].map((p, i) =>
    baseItem(`m-${p}`, { kind: "thread", peerId: `thread:${p}`, threadId: p, messageId: 700 + i, objIndex: 99, postedTs: SEC - 100 + i }));
  const { queue, consumer, calls } = await harness({
    items: [...history, ...mentions],
    runTurn: async (item) => { calls.turns.push(item.id); await new Promise((resolve) => gates.push(resolve)); },
  });

  await consumer.tick();
  await flushMicrotasks();

  assert.equal(history.every((h) => queue.get(h.id).state === "skipped"), true);
  assert.deepEqual(calls.turns, ["m-A", "m-B", "m-C"]);  // 15 skips later, all 3 slots still available
  assert.equal(queue.get("m-D").state, "queued");        // and the global cap still bites
  gates.forEach((g) => g());
  await consumer.idle();
});

// dm-vs-groupdm decides whether a mention is even required, and it is an awaited lookup —
// so conversation items must keep going the long way round.
test("conversation items still take the async path (classifyPeer is consulted)", async () => {
  const seen = [];
  const { queue, consumer, calls } = await harness({
    items: [baseItem("conv-msg:1", { content: "plain, no mention" })],
    classifyPeer: async (item) => { seen.push(item.id); return "groupdm"; },
  });
  await drain(consumer);
  assert.deepEqual(seen, ["conv-msg:1"]); // NOT decided inline
  assert.equal(queue.get("conv-msg:1").state, "skipped");
  assert.equal(queue.get("conv-msg:1").reason, "no-mention");
  assert.equal(calls.turns.length, 0);
});

// The drain must not inherit the claim loop's gates: `selectClaimable` returns NOTHING once
// the global turn budget is spent, which is exactly the load this was built for.
test("skip-drain runs with every turn slot occupied: 10 items settle, no turn started", async () => {
  const gates = [];
  const busy = Array.from({ length: MAX_GLOBAL_TURNS }, (_, i) => baseItem(`busy-${i}`, { peerId: `conv:busy-${i}` }));
  const { queue, consumer, calls } = await harness({
    items: busy,
    runTurn: async (item) => { calls.turns.push(item.id); await new Promise((resolve) => gates.push(resolve)); },
  });
  await consumer.tick();
  await flushMicrotasks();
  assert.equal(calls.turns.length, MAX_GLOBAL_TURNS); // every slot taken, nothing free

  const skippable = Array.from({ length: 10 }, (_, i) => histItem(`late-${i}`, i, { content: "just chatter" }));
  await queue.enqueueAll(skippable, T0);
  await consumer.tick();
  await flushMicrotasks();

  assert.equal(skippable.every((s) => queue.get(s.id).state === "skipped"), true);
  assert.equal(calls.turns.length, MAX_GLOBAL_TURNS); // still no new turn — a skip is not a turn
  gates.forEach((g) => g());
  await consumer.idle();
});

// ...nor the per-peer gate: a claimed mention makes its peer busy, and the siblings queued
// behind it are precisely the history we want gone.
test("skip-drain clears siblings on a peer that is already busy with a claimed turn", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { queue, consumer, calls } = await harness({
    items: [histItem("hist-mention", 50)],
    runTurn: async (item) => { calls.turns.push(item.id); await gate; },
  });
  await consumer.tick();
  await flushMicrotasks();
  assert.deepEqual(calls.turns, ["hist-mention"]); // peer thread:7 is now busy

  const siblings = Array.from({ length: 5 }, (_, i) => histItem(`sib-${i}`, 60 + i, { content: "just chatter" }));
  await queue.enqueueAll(siblings, T0);
  await consumer.tick();
  await flushMicrotasks();

  assert.equal(siblings.every((s) => queue.get(s.id).state === "skipped"), true);
  assert.equal(queue.get("hist-mention").state, "processing"); // the live turn is untouched
  release();
  await consumer.idle();
});

// The ingestion ⏳ (added by the producer's fast-ack) has no owner on the skip path — the
// remove-⏳ → ✅/❌ cycle only runs for items that reach a turn. Without this, a mention that
// is acked and then DENIED wears "seen, working on it" forever.
test("a skip clears the ingestion ⏳ — but only for items that could have been acked", async () => {
  const { queue, consumer, calls } = await harness({
    items: [
      baseItem("conv-msg:denied"),                                                    // mention → acked, then denied
      histItem("thread-comment:stale", 1, { postedTs: SEC - 25 * 3600, enqueuedAt: T0 - 25 * 3600 * 1000 }), // mention → acked when fresh, now stale
      baseItem("conv-msg:quiet", { peerId: "conv:quiet", content: "no mention" }),     // never ack-worthy
      histItem("thread-comment:backlog", 2, { firstSightBacklog: true }),              // mention, but backlog is never acked
      // A plain 1:1 DM message: enqueued fresh and fast-acked with NO mention (DMs need
      // none), still queued 25h later, now skipped as stale. No sync-skip path classifies the
      // peer, so `kind` is unknown — treating an unclassified conv item as possibly-acked is
      // the only thing that clears this ⏳.
      baseItem("conv-msg:dm-stale", { peerId: "conv:dm", content: "any news?", postedTs: SEC - 25 * 3600, enqueuedAt: T0 - 25 * 3600 * 1000 }),
      // ...whereas one that was ALREADY stale when it arrived was never acked: no futile
      // reaction call, however many of them an outage drains.
      baseItem("conv-msg:dm-born-stale", { peerId: "conv:born", content: "any news?", postedTs: SEC - 25 * 3600, enqueuedAt: T0 }),
    ],
    admission: async () => ({ admit: false, admission: "deny", commandAuthorized: false }),
  });
  await drain(consumer);
  const cleared = calls.reacts.filter((r) => r[1] === "remove" && r[2] === "⏳").map((r) => r[0]).sort();
  assert.deepEqual(cleared, ["conv-msg:denied", "conv-msg:dm-stale", "thread-comment:stale"]);
  assert.equal(calls.reacts.some((r) => ["conv-msg:quiet", "thread-comment:backlog", "conv-msg:dm-born-stale"].includes(r[0])), false);
  assert.equal(queue.get("conv-msg:denied").reason, "admission:deny");
});

test("hung-turn alert fires once after HUNG_TURN_ALERT_MS, not again next tick", async () => {
  const clock = { t: T0 };
  let release;
  const gate = new Promise((r) => { release = r; });
  const { consumer, calls } = await harness({
    clock, items: [baseItem("conv-msg:1")],
    runTurn: async () => { await gate; },
  });
  await consumer.tick();
  await flushMicrotasks();
  clock.t += HUNG_TURN_ALERT_MS + 1;
  await consumer.tick();
  await flushMicrotasks();
  assert.equal(calls.alerts.filter((a) => a.includes("has been running for over 30 minutes")).length, 1);
  assert.match(calls.alerts.find((a) => a.includes("has been running")), /^# Twist Inbox via \[Stacksbot\]\(.*\)\nNeeds Hugh: /);
  await consumer.tick();
  await flushMicrotasks();
  assert.equal(calls.alerts.filter((a) => a.includes("has been running for over 30 minutes")).length, 1); // no re-alert
  release();
  await consumer.idle();
});

// ------------------------------------------------------------------- alert noise (2026-09-29, the full-disk night)

test("a deep queue of old backlog is not 'waiting for a reply': no backlog alert", async () => {
  const items = Array.from({ length: HIGH_WATER + 10 }, (_, i) => baseItem(`bl-${i}`, { peerId: `conv:bl-${i}`, firstSightBacklog: true }));
  const { queue, consumer, calls } = await harness({ items });
  queue.transition = async () => { throw new Error("ENOSPC: no space left on device"); }; // the drain can't set them aside
  await consumer.tick();
  await flushMicrotasks();
  assert.equal(calls.alerts.filter((a) => a.includes("waiting for a reply")).length, 0);
});

test("a full disk while setting aside backlog: ONE plain storage alert saying nobody is waiting, and no claims that tick", async () => {
  const items = [baseItem("old-1", { peerId: "conv:o1", firstSightBacklog: true }), baseItem("old-2", { peerId: "conv:o2", firstSightBacklog: true })];
  const { queue, consumer, calls } = await harness({ items });
  const real = queue.transition.bind(queue);
  let attempts = 0;
  queue.transition = async (...a) => { attempts++; throw new Error("ENOSPC: no space left on device"); };
  await consumer.tick(); await flushMicrotasks();
  await consumer.tick(); await flushMicrotasks();
  assert.equal(calls.alerts.length, 1, calls.alerts.join("\n---\n"));
  assert.match(calls.alerts[0], /^# Twist Inbox via \[Stacksbot\]/);
  assert.match(calls.alerts[0], /Needs Hugh: the bot can't save its Twist inbox \(the disk may be full\)\. Nobody is waiting yet/);
  assert.doesNotMatch(calls.alerts[0], /conv-msg|stranded|persist|old-1/);
  assert.equal(attempts, 2, "one failed skip per tick, and no claim attempts after it");
  assert.equal(calls.turns.length, 0);
  queue.transition = real;
});

test("a full disk while claiming a real mention: the storage alert names who is waiting", async () => {
  const { queue, consumer, calls } = await harness({ items: [baseItem("m-1", { senderName: "Leyna Chiang" })] });
  queue.transition = async () => { throw new Error("ENOSPC"); };
  await consumer.tick(); await flushMicrotasks();
  assert.equal(calls.alerts.length, 1);
  assert.match(calls.alerts[0], /Leyna Chiang is waiting for a reply until it's fixed\./);
});

test("isRepeatIncident: the same incident within 6h is not posted again, even with different counts; others always post", () => {
  const nowMs = T0;
  const a = storageAlertText([]);
  const b = backlogAlertText([{ senderName: "X", postedTs: nowMs / 1000 - 3 * 3600 }, ...Array.from({ length: 246 }, () => ({ senderName: "X", postedTs: nowMs / 1000 }))], nowMs);
  const b2 = b.replace("247", "251").replace("3 hours", "4 hours").replace("from X", "from Y");
  assert.match(b, /247 messages/);
  const h = hungTurnAlertText(30);
  assert.equal(isRepeatIncident([{ creator: BOT, posted_ts: nowMs / 1000 - 600, content: h }], hungTurnAlertText(30), { botUserId: BOT, nowMs }), true, "a hung turn alerts once per incident, across restarts");
  const posted = [{ creator: BOT, posted_ts: nowMs / 1000 - 3600, content: a }, { creator: BOT, posted_ts: nowMs / 1000 - 600, content: b }];
  assert.equal(isRepeatIncident(posted, a, { botUserId: BOT, nowMs }), true);
  assert.equal(isRepeatIncident(posted, b2, { botUserId: BOT, nowMs }), true, "counts and names don't make it a new incident");
  assert.equal(isRepeatIncident(posted, a, { botUserId: BOT, nowMs: nowMs + 7 * 3600_000 }), false, "after 6h it may speak again");
  assert.equal(isRepeatIncident([{ ...posted[0], creator: 427360 }], a, { botUserId: BOT, nowMs }), false, "a person quoting it doesn't count");
  assert.equal(isRepeatIncident(posted, "Comms queue: turn for x running > 30min", { botUserId: BOT, nowMs }), false, "non-incident alerts never dedupe");
  assert.equal(incidentKey(b), incidentKey(b2));
});

// ------------------------------------------------------------------- bot senders

// Items a bot loop queued before the producer guard existed must drain, not be answered —
// and quietly: no per-item reaction call, since there can be thousands.
test("bot-sender: queued items from a bot are skipped in the drain with no turn and no reactions; humans still answered", async () => {
  const { queue, consumer, calls } = await harness({
    classifyPeer: async () => "dm",
    isBotSender: (item) => String(item.senderId) === "2601",
    items: [
      baseItem("conv-msg:1", { senderId: 2601, senderName: "Ada Bot", content: "Sorry, I don't know the answer" }),
      baseItem("conv-msg:2", { senderId: 2601, senderName: "Ada Bot", content: "X was added to garden3d" }),
      baseItem("conv-msg:3", { peerId: "conv:3" }),
    ],
  });
  await drain(consumer);
  assert.equal(queue.get("conv-msg:1").reason, "bot-sender");
  assert.equal(queue.get("conv-msg:2").reason, "bot-sender");
  assert.deepEqual(calls.turns, ["conv-msg:3"]);
  assert.equal(calls.reacts.some(([id]) => id !== "conv-msg:3"), false);
});

test("syncSkipReason: bot-sender wins over every other reason; no predicate = never a bot", () => {
  const item = baseItem("conv-msg:1", { firstSightBacklog: true });
  assert.equal(syncSkipReason(item, T0, BOT, () => true), "bot-sender");
  assert.equal(syncSkipReason(item, T0, BOT), "backlog");
});

// ------------------------------------------------------------------- mutes + loop breaker

// Items queued before their peer was muted drain as skipped:muted, quietly (one summary line
// per peer, no reaction calls): a muted peer is usually muted because it was flooding.
test("muted: queued items in a muted peer drain as skipped:muted with no turn and no reactions; other peers answered", async () => {
  const { queue, consumer, calls } = await harness({
    classifyPeer: async () => "dm",
    isMuted: (item) => item.peerId === "conv:9",
    items: [
      baseItem("conv-msg:1", { peerId: "conv:9", conversationId: 9 }),
      baseItem("conv-msg:2", { peerId: "conv:9", conversationId: 9 }),
      baseItem("conv-msg:3", { peerId: "conv:3" }),
    ],
  });
  await drain(consumer);
  assert.equal(queue.get("conv-msg:1").reason, "muted");
  assert.equal(queue.get("conv-msg:2").reason, "muted");
  assert.deepEqual(calls.turns, ["conv-msg:3"]);
  assert.equal(calls.reacts.some(([id]) => id !== "conv-msg:3"), false);
});

test("muted: an item queued for 482's muted peer is skipped as muted; one for its expired peer is answered", async () => {
  const mutes = createMuteList({ path: fileURLToPath(new URL("./fixtures/contract/comms-muted.sample.json", import.meta.url)), log: () => {}, now: () => Date.parse("2026-12-11T13:00:00Z") });
  const { queue, consumer, calls } = await harness({
    classifyPeer: async () => "dm",
    isMuted: (item) => mutes.isMuted(item.peerId),
    items: [
      baseItem("conv-msg:1", { peerId: "conv:0000000000007000a0000000000000fc" }),
      baseItem("conv-msg:2", { peerId: "conv:0000000000007000a0000000000000fd" }),
    ],
  });
  await drain(consumer);
  assert.equal(queue.get("conv-msg:1").reason, "muted");
  assert.deepEqual(calls.turns, ["conv-msg:2"]);
});

test("syncSkipReason: muted comes right after bot-sender", () => {
  const item = baseItem("conv-msg:1", { firstSightBacklog: true });
  assert.equal(syncSkipReason(item, T0, BOT, () => false, () => true), "muted");
  assert.equal(syncSkipReason(item, T0, BOT, () => true, () => true), "bot-sender");
});

test("loop breaker: a turn it refuses is skipped as muted, never dispatched; admitted turns run", async () => {
  const asked = [];
  const { queue, consumer, calls } = await harness({
    classifyPeer: async () => "dm",
    loopBreaker: { admit: async (item, { kind }) => { asked.push([item.id, kind]); return item.id !== "conv-msg:2"; } },
    items: [baseItem("conv-msg:1"), baseItem("conv-msg:2", { peerId: "conv:2" })],
  });
  await drain(consumer);
  assert.deepEqual(calls.turns, ["conv-msg:1"]);
  assert.equal(queue.get("conv-msg:2").state, "skipped");
  assert.equal(queue.get("conv-msg:2").reason, "muted");
  assert.deepEqual(asked.sort(), [["conv-msg:1", "dm"], ["conv-msg:2", "dm"]], "asked with the classified kind");
});

test("loop breaker: never asked about an item another policy already skips", async () => {
  const asked = [];
  const { consumer } = await harness({
    loopBreaker: { admit: async (item) => { asked.push(item.id); return true; } },
    items: [baseItem("conv-msg:1", { content: "no mention" })], // groupdm without a mention
  });
  await drain(consumer);
  assert.deepEqual(asked, []);
});

// ------------------------------------------------- 507: no text, with or without a file

const DM_TEXT = "any news?";
const empty = (id, over = {}) => baseItem(id, { content: "", attachmentCount: 0, peerId: `conv:${id}`, ...over });
const fileOnly = (id, over = {}) => baseItem(id, { content: "", attachmentCount: 1, peerId: `conv:${id}`, ...over });

test("507: an empty DM message (no text, no file) is skipped as empty, with no turn and no reaction", async () => {
  const { queue, consumer, calls } = await harness({
    classifyPeer: async () => "dm",
    items: [empty("conv-msg:1"), empty("conv-msg:2", { content: " \n\t" })],
  });
  await drain(consumer);
  assert.deepEqual(calls.turns, []);
  assert.deepEqual([queue.get("conv-msg:1").state, queue.get("conv-msg:1").reason], ["skipped", "empty"]);
  assert.deepEqual([queue.get("conv-msg:2").state, queue.get("conv-msg:2").reason], ["skipped", "empty"]);
  assert.deepEqual(calls.reacts, []);
});

// Queued before 507: no attachmentCount, which reads as no file. Such an item was fast-acked under the old rule (every
// fresh 1:1 DM message got ⏳), so its empty skip takes that ⏳ off; one that was never acked (backlog, or already past
// the horizon when it was queued) costs no call.
test("507: an empty item queued before 507 is skipped as empty and loses the ⏳ the old rule gave it, and only that", async () => {
  const old = (id, over) => baseItem(id, { content: "", peerId: `conv:${id}`, ...over });
  const { queue, consumer, calls } = await harness({
    classifyPeer: async () => "dm",
    items: [
      old("conv-msg:acked"),
      old("conv-msg:backlog", { firstSightBacklog: true }),
      old("conv-msg:born-stale", { postedTs: SEC - 25 * 3600 }),
      // Acked when it was queued, fresh, a day ago; now past the horizon, so skipped as stale, not empty: its ⏳ goes too.
      old("conv-msg:acked-then-stale", { postedTs: SEC - 25 * 3600 - 60, enqueuedAt: T0 - 25 * 3600 * 1000 }),
    ],
  });
  await drain(consumer);
  assert.equal(queue.get("conv-msg:acked").reason, "empty");
  assert.equal(queue.get("conv-msg:acked-then-stale").reason, "stale");
  assert.deepEqual(calls.reacts.sort(), [["conv-msg:acked", "remove", "⏳"], ["conv-msg:acked-then-stale", "remove", "⏳"]]);
});

test("507: an empty skip is logged like every skip", async () => {
  const lines = [];
  const { consumer } = await harness({ classifyPeer: async () => "dm", log: (m) => lines.push(m), items: [empty("conv-msg:1")] });
  await drain(consumer);
  assert.ok(lines.includes("skip conv-msg:1 (conv:conv-msg:1): empty"), lines.join("\n"));
});

test("507: a file-only DM message starts a turn and ends ✅ like text", async () => {
  const { queue, consumer, calls } = await harness({ classifyPeer: async () => "dm", items: [fileOnly("conv-msg:1")] });
  await drain(consumer);
  assert.deepEqual(calls.turns, ["conv-msg:1"]);
  assert.equal(queue.get("conv-msg:1").state, "done");
  assert.deepEqual(calls.reacts.map((r) => `${r[1]}:${r[2]}`), ["add:⏳", "remove:⏳", "add:✅"]);
});

test("507: syncSkipReason keeps bot-sender, muted, backlog, stale and no-mention ahead of empty", () => {
  const at = (item, bot = false, muted = false) => syncSkipReason(item, T0, BOT, () => bot, () => muted);
  assert.equal(at(empty("e")), "empty");
  assert.equal(at(empty("e"), true), "bot-sender");
  assert.equal(at(empty("e"), false, true), "muted");
  assert.equal(at(empty("e", { firstSightBacklog: true })), "backlog");
  assert.equal(at(empty("e", { postedTs: SEC - 25 * 3600 })), "stale");
  // Milestone 1 queues no thread items, but the thread rule keeps its place ahead of empty.
  assert.equal(at(empty("e", { kind: "thread" })), "no-mention");
  assert.equal(at(fileOnly("f")), null);
  assert.equal(at(baseItem("t", { content: DM_TEXT, attachmentCount: 0 })), null);
});

test("507: sender checks, mutes and the loop breaker apply to a file-only message as to text", async () => {
  const asked = [];
  const { queue, consumer, calls } = await harness({
    classifyPeer: async () => "dm",
    isBotSender: (item) => item.id === "conv-msg:bot",
    isMuted: (item) => item.id === "conv-msg:muted",
    admission: async (item) => (item.id === "conv-msg:stranger" ? { admit: false, admission: "not-in-allowFrom", commandAuthorized: false } : { admit: true, admission: "dispatch", commandAuthorized: false }),
    loopBreaker: { admit: async (item) => { asked.push(item.id); return item.id !== "conv-msg:looping"; } },
    items: ["bot", "muted", "stranger", "looping", "ok"].map((n) => fileOnly(`conv-msg:${n}`)),
  });
  await drain(consumer);
  const reason = (n) => queue.get(`conv-msg:${n}`).reason;
  assert.deepEqual([reason("bot"), reason("muted"), reason("stranger"), reason("looping")], ["bot-sender", "muted", "admission:not-in-allowFrom", "muted"]);
  assert.deepEqual(calls.turns, ["conv-msg:ok"]);
  assert.deepEqual(asked.sort(), ["conv-msg:looping", "conv-msg:ok"], "the breaker is asked about each file-only turn, as about text");
});

test("507: an empty message is never counted by the loop breaker: no turn runs for it", async () => {
  const asked = [];
  const { consumer } = await harness({
    classifyPeer: async () => "dm",
    loopBreaker: { admit: async (item) => { asked.push(item.id); return true; } },
    items: [empty("conv-msg:1")],
  });
  await drain(consumer);
  assert.deepEqual(asked, []);
});

// task-3 TC1: the empty check runs for every queued item at the top of each tick, so an item whose content is not
// text must not stop the tick: it is set aside, and the next peer's message is still answered.
test("507: a queued item whose content is not text is skipped as empty and stops no one else's turn", async () => {
  const { queue, consumer, calls } = await harness({
    classifyPeer: async () => "dm",
    items: [baseItem("conv-msg:odd", { content: 5, attachmentCount: 0, peerId: "conv:odd" }), baseItem("conv-msg:ok", { content: DM_TEXT, attachmentCount: 0, peerId: "conv:ok" })],
  });
  await drain(consumer);
  assert.equal(queue.get("conv-msg:odd").reason, "empty");
  assert.deepEqual(calls.turns, ["conv-msg:ok"]);
});

// A skip whose write fails is tried again next tick (drainSyncSkippable bails on a store that can't persist). However
// often it is tried, an empty item gets no reaction added; one queued before 507 only ever has its ⏳ removed.
test("507: a retried empty skip adds no reaction", async () => {
  const { queue, consumer, calls } = await harness({
    classifyPeer: async () => "dm",
    items: [empty("conv-msg:new"), baseItem("conv-msg:old", { content: "", peerId: "conv:old" })],
  });
  const real = queue.transition.bind(queue);
  let failures = 2;
  queue.transition = async (...a) => {
    if (failures > 0) { failures--; throw new Error("ENOSPC: no space left on device"); }
    return real(...a);
  };
  for (let i = 0; i < 4; i++) await drain(consumer);
  queue.transition = real;
  assert.deepEqual([queue.get("conv-msg:new").reason, queue.get("conv-msg:old").reason], ["empty", "empty"]);
  assert.deepEqual(calls.turns, []);
  assert.deepEqual(calls.reacts.filter((r) => r[1] !== "remove" || r[0] !== "conv-msg:old" || r[2] !== "⏳"), []);
  assert.ok(calls.reacts.length >= 1, "the old item's ⏳ is removed");
});

// ---------------------------------------------------------------- comms-plugin-555: thread items

const PEER_HEX = (n) => `0000000000007000a${String(n).padStart(15, "0")}`;
const threadItem = (id, over = {}) => baseItem(id, { kind: "thread", peerId: `thread:${PEER_HEX(1)}`, threadId: PEER_HEX(1), channelId: PEER_HEX(901), messageId: id.split(":")[1], ...over });

test("C8 a thread loop trips the breaker: the third turn is skipped muted, the file mutes the thread, the wake names it", async () => {
  const { createLoopBreaker } = await import("../src/loop-breaker.js");
  const { readFileSync, readdirSync } = await import("node:fs");
  const dir = tempDir("twistc-");
  const clock = { t: T0 };
  const mutes = createMuteList({ path: join(dir, "comms-muted.json"), log: () => {}, now: () => clock.t });
  const wakes = [];
  const loopBreaker = createLoopBreaker({
    mutes, notify: async () => ({ kind: "conv", messageId: "m1" }), config: { enabled: true, maxTurns: 2, windowMinutes: 10, muteHours: 6 },
    log: () => {}, now: () => clock.t, env: { OPENCLAW_STATE_DIR: dir }, appendWake: (row) => { wakes.push(row); return true; }, failureSink: () => {},
  });
  const items = [1, 2, 3].map((n) => threadItem(`thread-comment:c${n}`, { objIndex: n }));
  const { queue, consumer, calls } = await harness({ items, loopBreaker, isMuted: (item) => mutes.isMuted(item.peerId) });
  for (let i = 0; i < 4; i++) { await drain(consumer); clock.t += 1000; }
  assert.deepEqual(calls.turns, ["thread-comment:c1", "thread-comment:c2"]);
  assert.equal(queue.get("thread-comment:c3").reason, "muted");
  const file = JSON.parse(readFileSync(join(dir, "comms-muted.json"), "utf8"));
  assert.equal(file.threads[PEER_HEX(1)].by, "comms-loop-breaker");
  assert.equal(file.threads[PEER_HEX(1)].kind, "thread");
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].subject, `comms:thread:${PEER_HEX(1)}`);
  assert.deepEqual(wakes[0].facts.lever_args, { channel: "comms", thread: PEER_HEX(1) });
  assert.ok(readdirSync(dir).length > 0);
});

test("threadNeedsMention false keeps an unmentioned thread item, at syncSkipReason and at the policy", async () => {
  const quiet = threadItem("thread-comment:q1", { content: "no mention" });
  assert.equal(syncSkipReason(quiet, T0, BOT), "no-mention");
  assert.equal(syncSkipReason(quiet, T0, BOT, () => false, () => false, () => false), null);
  assert.equal(syncSkipReason(quiet, T0, BOT, () => false, () => false, () => true), "no-mention");
  const { queue, consumer, calls } = await harness({ items: [quiet], threadNeedsMention: (item) => item.kind !== "thread" });
  await drain(consumer);
  assert.deepEqual(calls.turns, ["thread-comment:q1"]);
  assert.equal(queue.get("thread-comment:q1").state, "done");
  const kept = await harness({ items: [threadItem("thread-comment:q2", { content: "no mention" })] });
  await drain(kept.consumer);
  assert.equal(kept.queue.get("thread-comment:q2").reason, "no-mention", "the default still needs the mention");
});

/** One item claimed once and failed; `then` changes the world before its retry comes due and is skipped (555 U3). */
async function skippedRetry(item, then) {
  const world = { admit: true, muted: false, needsMention: false };
  const s = await harness({
    items: [item], classifyPeer: async () => "dm", runTurn: async () => { throw new Error("the agent failed"); },
    admission: async () => ({ admit: world.admit, admission: "thread-policy", commandAuthorized: false }),
    isMuted: () => world.muted, threadNeedsMention: () => world.needsMention,
  });
  await s.consumer.tick();
  await s.consumer.idle();
  assert.equal(s.queue.get(item.id).state, "queued", "claimed once, waiting for its retry");
  then(world, s.clock);
  s.clock.t += BACKOFF_MS[0] + 1;
  await drain(s.consumer);
  assert.equal(s.queue.get(item.id).state, "skipped");
  return [s.queue.get(item.id).reason, s.calls.reacts.map((r) => `${r[1]}:${r[2]}`)];
}
const unmentioned = () => threadItem("thread-comment:u3", { content: "no mention" });
for (const [what, item, then, reason] of [
  ["its policy closed (at the claim)", unmentioned, (w) => { w.admit = false; }, "admission:thread-policy"],
  ["its channel now needs the mention (in the drain)", unmentioned, (w) => { w.needsMention = true; }, "no-mention"],
  ["its thread was muted (in the quiet drain)", unmentioned, (w) => { w.muted = true; }, "muted"],
  ["a DM muted meanwhile", () => baseItem("conv-msg:u3", { content: "any news?" }), (w) => { w.muted = true; }, "muted"],
]) {
  test(`626: a skipped retry loses the ⏳ its claim added: ${what}`, async () => {
    assert.deepEqual(await skippedRetry(item(), then), [reason, ["add:⏳", "remove:⏳"]]);
  });
}

test("626: an unmentioned comment denied at its first claim never wore a ⏳, so none is removed", async () => {
  const { queue, consumer, calls } = await harness({
    items: [unmentioned()], threadNeedsMention: () => false, admission: async () => ({ admit: false, admission: "thread-policy", commandAuthorized: false }),
  });
  await drain(consumer);
  assert.equal(queue.get("thread-comment:u3").state, "skipped");
  assert.deepEqual(calls.reacts, []);
});

test("a group DM still needs its mention whatever threadNeedsMention says", async () => {
  const { queue, consumer, calls } = await harness({ items: [baseItem("conv-msg:7", { content: "no mention here" })], threadNeedsMention: () => false });
  await drain(consumer);
  assert.equal(queue.get("conv-msg:7").reason, "no-mention");
  assert.deepEqual(calls.turns, []);
});

test("an error with skipReason is settled at once: skipped with that reason, ⏳ removed, no ❌, apology or alert, not retried", async () => {
  const clock = { t: T0 };
  let runs = 0;
  const { queue, consumer, calls } = await harness({
    clock, items: [threadItem("thread-comment:s1")],
    runTurn: async () => { runs++; throw Object.assign(new Error("not run"), { skipReason: "no-audience" }); },
  });
  await drain(consumer);
  clock.t += 2 * 3600_000;
  await drain(consumer);
  assert.equal(runs, 1);
  const done = queue.get("thread-comment:s1");
  assert.deepEqual([done.state, done.reason], ["skipped", "no-audience"]);
  assert.deepEqual(calls.reacts.map((r) => `${r[1]}:${r[2]}`), ["add:⏳", "remove:⏳"]);
  assert.deepEqual([calls.alerts, calls.replies], [[], []]);
});

test("C25 a dead letter's alert says they were told only when the apology landed, a thread's as a DM's (comms-plugin-576)", async () => {
  const { deadLetterAlertText } = await import("../src/consumer.js");
  for (const it of [threadItem("thread-comment:d1"), baseItem("conv-msg:d2")]) {
    assert.match(deadLetterAlertText(it, 6, "boom", { told: true }), /they were told/, it.id);
    assert.doesNotMatch(deadLetterAlertText(it, 6, "boom", { told: false }), /they were told/, it.id);
    assert.match(deadLetterAlertText(it, 6, "boom", { told: false }), /nobody has told them/, it.id);
  }
  assert.match(deadLetterAlertText(baseItem("conv-msg:d3"), 6, "boom"), /they were told/, "told unless said otherwise");
});

test("641 a turn that gives a reason is done with it, and ✅; one that gives none is done without a reason", async () => {
  const told = await harness({ items: [baseItem("conv-msg:1")], runTurn: async () => ({ reason: "not-told" }) });
  await drain(told.consumer);
  const { state, reason } = told.queue.get("conv-msg:1");
  assert.deepEqual({ state, reason }, { state: "done", reason: "not-told" });
  assert.ok(told.calls.reacts.some(([, verb, emoji]) => verb === "add" && emoji === "✅"));
  const plain = await harness({ items: [baseItem("conv-msg:1")], runTurn: async () => undefined });
  await drain(plain.consumer);
  assert.equal(plain.queue.get("conv-msg:1").state, "done");
  assert.ok(!("reason" in plain.queue.get("conv-msg:1")));
});

/** A turn that fails the way monitor.js reports no answer, having kept its start as monitor.js does. */
const startsAt = (queue, objIndex) => (item) => queue.transition(item.id, { turnStart: { claimedAt: item.claimedAt, objIndex } });
async function ticks(h, clock, waits) {
  for (const ms of waits) {
    await h.consumer.tick();
    await h.consumer.idle();
    clock.t += ms;
  }
}

test("694: a try that failed any other way keeps its id: openclaw may still finish that turn itself", async () => {
  const clock = { t: T0 };
  const retries = [];
  const errors = [new Error("GatewayDrainingError"), new NoAnswerError("no answer"), new Error("GatewayDrainingError")];
  const h = await harness({
    clock, items: [baseItem("conv-msg:500")],
    runTurn: async (item, { retry }) => { await startsAt(h.queue, 0)(item); retries.push(retry); const err = errors.shift(); if (err) throw err; },
  });
  await ticks(h, clock, BACKOFF_MS.slice(0, 4));
  assert.deepEqual(retries, [0, 0, 1, 1]);
});

test("694: the look for a post of the last try starts where that try did, and one that fails does not stop the retry", async () => {
  const clock = { t: T0 };
  const looks = [];
  let turns = 0;
  const h = await harness({
    clock, items: [baseItem("conv-msg:500")],
    probe: async (_item, between) => { looks.push(between); throw new Error("Comms is down"); },
    runTurn: async (item) => { await startsAt(h.queue, 7 + turns)(item); clock.t += 5000; if (++turns < 3) throw new NoAnswerError("no answer"); },
  });
  await ticks(h, clock, BACKOFF_MS.slice(0, 3));
  // Each look is of the try before it, from the index it started at to the time it ended.
  assert.deepEqual(looks, [{ after: 7, upTo: Infinity, until: T0 + 5000 }, { after: 8, upTo: Infinity, until: T0 + 5000 + BACKOFF_MS[0] + 5000 }]);
  assert.equal(turns, 3);
  assert.equal(h.queue.get("conv-msg:500").state, "done");
});

test("694: that look ends where the first later turn in the same place began, not where an earlier one or another place's did", async () => {
  const clock = { t: T0 };
  const looks = [];
  const starts = { "conv-msg:400": 3, "conv-msg:500": 7, "conv-msg:600": 12, "conv-msg:700": 11, "conv-msg:300": 9, "conv-msg:900": 8 };
  const h = await harness({
    clock, items: [baseItem("conv-msg:400", { objIndex: -1 }), baseItem("conv-msg:500")],
    probe: async (_item, between) => { looks.push(between); return true; },
    runTurn: async (item) => { await startsAt(h.queue, starts[item.id])(item); if (item.id === "conv-msg:500") throw new NoAnswerError("no answer"); if (item.id === "conv-msg:300") throw new Error("Comms is down"); },
  });
  await ticks(h, clock, [1000, 0]);
  await h.queue.enqueueAll([baseItem("conv-msg:600", { objIndex: 1 }), baseItem("conv-msg:300", { objIndex: -2 }), baseItem("conv-msg:700", { objIndex: 2 }), baseItem("conv-msg:900", { peerId: "conv:2" })], clock.t);
  await ticks(h, clock, [0, 0, 0, 0, BACKOFF_MS[0], 0, 0]);
  assert.deepEqual(looks, [{ after: 7, upTo: 9, until: T0 + 1000 }]);
});

test("694: that look is not bounded by a later claim that ran no turn", async () => {
  const clock = { t: T0 };
  const looks = [];
  const starts = { "conv-msg:400": 3, "conv-msg:500": 7 };
  const h = await harness({
    clock, items: [baseItem("conv-msg:400", { objIndex: -1 }), baseItem("conv-msg:500")],
    probe: async (item, between) => { looks.push([item.id, between]); return true; },
    runTurn: async (item) => { await startsAt(h.queue, starts[item.id])(item); clock.t += 1000; throw new NoAnswerError("no answer"); },
  });
  await ticks(h, clock, [1000, BACKOFF_MS[0], 0, 0]);
  assert.deepEqual(looks, [
    ["conv-msg:400", { after: 3, upTo: 7, until: T0 + 1000 }], // closed by its look, so claimed after the second's try, with an older turn's index
    ["conv-msg:500", { after: 7, upTo: Infinity, until: T0 + 3000 }],
  ]);
});

test("694: a message whose last try had posted is not counted by the loop breaker, since no turn runs", async () => {
  const clock = { t: T0 };
  let asked = 0;
  const h = await harness({
    clock, items: [baseItem("conv-msg:500")], probe: async () => true,
    loopBreaker: { admit: async () => ++asked < 2 },
    runTurn: async (item) => { await startsAt(h.queue, 0)(item); throw new NoAnswerError("no answer"); },
  });
  await ticks(h, clock, [BACKOFF_MS[0], 0]);
  assert.deepEqual([h.queue.get("conv-msg:500").state, asked], ["done", 1]);
});

test("694: a message whose last try had posted, but whose sender is now denied, is skipped, not done", async () => {
  const clock = { t: T0 };
  let turns = 0;
  const h = await harness({
    clock, items: [baseItem("conv-msg:500")], probe: async () => true,
    admission: async () => ({ admit: turns === 0, admission: "dispatch", commandAuthorized: false }),
    runTurn: async (item) => { turns++; await startsAt(h.queue, 0)(item); throw new NoAnswerError("no answer"); },
  });
  await ticks(h, clock, BACKOFF_MS.slice(0, 2));
  assert.equal(turns, 1);
  assert.equal(h.queue.get("conv-msg:500").state, "skipped");
  assert.equal(h.calls.reacts.some(([, , emoji]) => emoji === "✅"), false);
});
