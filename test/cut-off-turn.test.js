// A turn openclaw cuts off as it stops (twist-plugin-710): the message is answered once, whether or not openclaw had
// claimed it, by the next process and by the same one. The real monitor over the in-memory Comms (thread-harness.js),
// and a fake openclaw that ends a turn, claims a message and refuses one as openclaw 2026.10.35 was seen to.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQueueStore } from "../src/queue.js";
import { BOT, DM, OWNER, dmWith, idOf } from "./fake-comms.js";
import { skip } from "./sdk-stubs.js";
import * as consumer from "../src/consumer.js";
import { CHANNEL_PEER, T0, THREAD, comment, fresh, lines, start } from "./thread-harness.js";

const ID = idOf(100);
const ITEM = `conv-msg:${ID}`;
const row = (i, over = {}) => ({ id: idOf(100 + i), obj_index: i, creator: OWNER, creator_name: "User B", posted_ts: T0 / 1000 - 5, content: `text ${i}`, attachments: [], system_message: null, deleted: false, ...over });

/**
 * openclaw over its stops. It remembers in memory each id it was given, and on disk each it claimed, and refuses either
 * without a word. `stop()` ends every turn with nothing. It forgets the id of a turn it so ends only when the plugin
 * passed it a lifecycle and it had not claimed the message. `next(sameProcess)` is openclaw after the stop: its own
 * recovery finishes each turn it had claimed (`owed`).
 */
function openclaw({ holdAt }) {
  const claimed = new Set();
  const owed = [];
  const turns = [];
  let memory = new Set();
  let cut = Promise.withResolvers();
  let hold = holdAt;
  return {
    turns, owed, claimed,
    get memory() { return memory; },
    async dispatch(ctx, delivery, lifecycle) {
      const id = ctx.MessageSid;
      turns.push(id);
      if (memory.has(id) || claimed.has(id)) return;
      memory.add(id);
      const stopped = cut.promise;
      if (hold === "before the claim") {
        await stopped;
        if (lifecycle) memory.delete(id);
        return;
      }
      claimed.add(id);
      await lifecycle?.onAdopted();
      if (hold === "after the claim") {
        await stopped;
        owed.push(id);
        return;
      }
      await delivery.deliver({ text: `answer to ${id}` });
    },
    stop() { cut.resolve(); },
    next(sameProcess) {
      cut = Promise.withResolvers();
      hold = undefined;
      if (!sameProcess) memory = new Set();
    },
  };
}

for (const [how, sameProcess, killed] of [["a restart in the same process", true], ["a deploy: a new process", false], ["a deploy whose process died first", false, true]]) {
  for (const holdAt of ["before the claim", "after the claim"]) {
    test(`710: a DM cut off ${holdAt} is answered once, over ${how}`, { skip }, async (t) => {
      const conversations = { [DM.id]: dmWith(OWNER, [row(0)]) };
      const { rows } = conversations[DM.id];
      const claw = openclaw({ holdAt });
      const h = await start(t, { conversations, dispatch: claw.dispatch });
      await h.until(() => (holdAt === "before the claim" ? claw.memory : claw.claimed).has(ID), "openclaw has the DM");
      const saved = () => Object.fromEntries(h.items().map((i) => [i.id, i]));
      const claimedAtDeath = saved();
      claw.stop();
      // openclaw cuts its turns off before it stops the channel: time for the plugin to save the row.
      if (holdAt === "after the claim") await h.until(() => h.items().find((i) => i.id === ITEM).state === "done", "the claimed turn is saved");
      else await h.cycles(3);
      const atDeath = holdAt === "after the claim" ? claimedAtDeath : saved(); // the process can end before the channel is told to stop
      h.stop();
      if (holdAt === "before the claim") await h.until(() => saved()[ITEM].state !== "processing", "the row is let go");
      const queue = killed ? atDeath : saved();
      if (killed) assert.equal(queue[ITEM].state, "processing");
      if (holdAt === "before the claim") assert.ok(!lines(h.api).some((l) => l.includes(ID) && l.startsWith("add ✅")), "no check mark on a message nobody has answered");
      claw.next(sameProcess);
      const after = await start(t, { conversations, dispatch: claw.dispatch, queue, unclaimedHoldMs: 100 });
      for (const id of claw.owed) rows.push(row(1, { id: "recovered", creator: BOT, creator_name: "User A", content: `answer to ${id}` }));
      await after.cycles(3);
      await after.until(() => after.items().find((i) => i.id === ITEM)?.state === "done", "the DM done");
      assert.deepEqual(rows.filter((r) => r.creator === BOT).map((r) => r.content), [`answer to ${ID}`], `turns asked for: ${claw.turns.join(", ")}`);
    });
  }
}

/** Moves the clock past the wait for the next try, once the consumer has let go of the last one. */
async function due(h, id) {
  await h.until(() => h.items().find((i) => i.id === id)?.nextAttemptAt > h.clock.t, `${id} waits for its next try`);
  await h.cycles(1);
  h.clock.t = h.items().find((i) => i.id === id).nextAttemptAt + 1;
}
const doneOnce = async (h, id) => {
  await h.until(() => h.items().find((i) => i.id === id)?.state === "done", `${id} done`);
  await h.cycles(2);
};
const botPosts = (rows) => rows.filter((r) => r.creator === BOT).map((r) => r.content);

test("710: a DM whose turn ends, unclaimed, only after the channel was told to stop is asked again and answered once", { skip }, async (t) => {
  const conversations = { [DM.id]: dmWith(OWNER, [row(0)]) };
  const claw = openclaw({ holdAt: "before the claim" });
  const h = await start(t, { conversations, dispatch: claw.dispatch });
  await h.until(() => claw.memory.has(ID), "openclaw has the DM");
  h.stop();
  claw.stop();
  await h.until(() => h.items()[0].state !== "processing", "the row is let go");
  assert.equal(h.items()[0].state, "queued");
  claw.next(true);
  const after = await start(t, { conversations, dispatch: claw.dispatch, queue: Object.fromEntries(h.items().map((i) => [i.id, i])) });
  await doneOnce(after, ITEM);
  assert.deepEqual(botPosts(conversations[DM.id].rows), [`answer to ${ID}`]);
});

test("710: a thread mention cut off before the claim is asked again under its own id and answered once", { skip }, async (t) => {
  const threads = { [THREAD]: fresh({ comments: [comment(0)] }) };
  const config = { groupPolicy: "open", groups: { [CHANNEL_PEER]: {} } };
  const claw = openclaw({ holdAt: "before the claim" });
  const h = await start(t, { threads, config, dispatch: claw.dispatch });
  await h.until(() => claw.memory.has("cm0"), "openclaw has the mention");
  claw.stop();
  await h.cycles(3);
  h.stop();
  await h.until(() => h.items()[0].state === "queued", "the row is queued again: recovery runs once per process");
  const queue = Object.fromEntries(h.items().map((i) => [i.id, i]));
  claw.next(true);
  const after = await start(t, { threads, config, dispatch: claw.dispatch, queue });
  await doneOnce(after, "thread-comment:cm0");
  assert.deepEqual(claw.turns, ["cm0", "cm0"]);
  assert.deepEqual(botPosts(threads[THREAD].comments), ["answer to cm0"]);
});

// openclaw ends some turns with nothing and no claim on purpose: a command from a person who may not give it, a message
// that answers a question it had asked, one it had already taken.
test("710: a turn that ended with nothing, unclaimed, is done once no stop has followed, and is not asked again", { skip }, async (t) => {
  const turns = [];
  const h = await start(t, { conversations: { [DM.id]: dmWith(OWNER, [row(0)]) }, unclaimedHoldMs: 2000, dispatch: async (ctx, _delivery, _lifecycle) => { turns.push(ctx.MessageSid); } });
  await h.until(() => turns.length === 1, "the turn");
  await h.cycles(3);
  assert.equal(h.items()[0].state, "processing", "held while a stop may follow");
  await doneOnce(h, ITEM);
  assert.deepEqual(turns, [ID]);
  assert.equal(h.items()[0].attempts, 1);
  assert.deepEqual(lines(h.api).filter((l) => l.includes(ID) && /⏳|✅/.test(l)).slice(-2).map((l) => l.split(" ").slice(0, 2).join(" ")), ["remove ⏳", "add ✅"]);
});

for (const [write, stopSignal] of [["done", undefined], ["queued", AbortSignal.abort()]]) {
  test(`710: a disk that can't save "${write}" after the hold leaves the row for boot recovery, and nothing is thrown at the gateway`, { skip }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "cut-off-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const queue = createQueueStore(join(dir, "queue.json"));
    await queue.load();
    const now = Date.now();
    await queue.enqueueAll([{ id: ITEM, kind: "conv", peerId: "conv:1", conversationId: 1, messageId: ID, objIndex: 0, senderId: 1, senderName: "A", content: "hello", postedTs: Math.floor(now / 1000), firstSightBacklog: false, state: "queued", attempts: 0, nextAttemptAt: 0, enqueuedAt: now }], now);
    const save = queue.transition;
    queue.transition = async (id, patch, at) => { if (patch.state === write) throw new Error("ENOSPC"); return save(id, patch, at); };
    const log = [];
    const c = consumer.createConsumer({
      queue, stopSignal, botUserId: 2, now: () => now, log: (l) => log.push(l), classifyPeer: async () => "dm",
      admission: async () => ({ admit: true, admission: "dispatch", commandAuthorized: false }),
      runTurn: async () => ({ unclaimed: true }), probe: async () => false, react: async () => {}, alert: async () => {}, replyInPlace: async () => {}, failureSink: () => {},
    });
    await c.tick();
    await c.idle();
    await c.idle();
    assert.deepEqual(queue.itemsInState("processing").map((i) => i.id), [ITEM]);
    assert.equal(log.filter((l) => l.includes("ENOSPC") && l.includes("boot recovery")).length, 1);
  });
}

test("710: nobody waits for a turn that ended with nothing, unclaimed: the person's next message is answered during the hold", { skip }, async (t) => {
  const conversations = { [DM.id]: dmWith(OWNER, [row(0), row(1)]) };
  const h = await start(t, { conversations, dispatch: async (ctx, delivery, lifecycle) => {
    if (ctx.MessageSid === ID) return;
    await lifecycle?.onAdopted();
    await delivery.deliver({ text: `answer to ${ctx.MessageSid}` });
  } });
  await doneOnce(h, `conv-msg:${idOf(101)}`);
  assert.deepEqual(botPosts(conversations[DM.id].rows), [`answer to ${idOf(101)}`]);
  assert.equal(h.items().find((i) => i.id === ITEM).state, "processing", "still held");
});

test("710: a turn that answered without a claim, such as a command's, is done at once", { skip }, async (t) => {
  const conversations = { [DM.id]: dmWith(OWNER, [row(0)]) };
  const h = await start(t, { conversations, dispatch: async (_ctx, delivery, _lifecycle) => delivery.deliver({ text: "the status" }) });
  await doneOnce(h, ITEM);
  assert.deepEqual(botPosts(conversations[DM.id].rows), ["the status"]);
});

test("710: the hold outlasts openclaw's own limits on the steps between ending its turns and stopping the channel: 5, 2 and 5 s", () => {
  assert.ok(consumer.UNCLAIMED_HOLD_MS >= 4 * 12_000);
});

// openclaw calls onDeferred before it puts a message for a busy conversation in its own queue. Unless that throws, it
// ends the plugin's turn with nothing and answers later, or not at all if it is stopped first. When it returns false,
// openclaw posts a failure text.
test("710: a DM for a busy conversation is not left in openclaw's queue: the plugin asks again, and it is answered once", { skip }, async (t) => {
  const conversations = { [DM.id]: dmWith(OWNER, [row(0)]) };
  let busy = true;
  let queued = 0;
  const dispatch = async (ctx, delivery, lifecycle) => {
    if (busy) {
      if (!lifecycle) throw new Error("the session changed while starting work");
      if (lifecycle.onDeferred?.() === false) await delivery.deliver({ text: "⚠️ OpenClaw couldn't produce or deliver a reply. Please try again. If this keeps happening, ask the operator to check the gateway logs." });
      else queued++;
      return;
    }
    await lifecycle?.onAdopted();
    await delivery.deliver({ text: `answer to ${ctx.MessageSid}` });
  };
  const h = await start(t, { conversations, dispatch, unclaimedHoldMs: 100 });
  await h.until(() => h.items().find((i) => i.id === ITEM)?.attempts === 1 && h.items()[0].state !== "processing", "the first try has ended");
  assert.equal(queued, 0);
  busy = false;
  await due(h, ITEM);
  await doneOnce(h, ITEM);
  assert.deepEqual(botPosts(conversations[DM.id].rows), [`answer to ${ID}`]);
});
