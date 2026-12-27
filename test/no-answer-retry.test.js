// A turn openclaw ends with no answer (comms-plugin-694): the message is asked again under a new id, once. The real
// monitor over the in-memory Comms (thread-harness.js), and a fake openclaw that, like the real one, refuses the id of
// a turn it has ended: it says nothing, and the plugin hears no error.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { BOT, DM, OWNER, PEER, dmWith, idOf } from "./fake-comms.js";
import { skip } from "./sdk-stubs.js";
import { CHANNEL_PEER, MENTION, T0, THREAD, comment, fresh, start } from "./thread-harness.js";
import { MAX_ATTEMPTS } from "../src/consumer.js";
import { createOwnPosts } from "../src/own-posts.js";

const PLACEHOLDER = "⚠️ Agent couldn't generate a response. Please try again.";
const OPEN = { groupPolicy: "open", groups: { [CHANNEL_PEER]: {} } };
const NOTHING = () => {};
const row = (i, over = {}) => ({ id: idOf(100 + i), obj_index: i, creator: OWNER, creator_name: "User B", posted_ts: T0 / 1000 - 5, content: `text ${i}`, attachments: [], system_message: null, deleted: false, ...over });

/** `noAnswer`: by message id, what happens while a turn that ends with `text` runs. Any other turn answers. */
function openclaw(noAnswer, text = PLACEHOLDER) {
  const ended = new Set();
  const turns = [];
  return {
    turns,
    async dispatch(ctx, delivery) {
      const id = ctx.MessageSid;
      turns.push(id);
      if (ended.has(id)) return;
      ended.add(id);
      await noAnswer[id]?.();
      await delivery.deliver({ text: noAnswer[id] ? text : `answer to ${id}` });
    },
  };
}

/** A DM or a thread with one message for the bot, and what a case does with either. */
const PLACES = {
  dm: (rows, member = OWNER) => {
    const conversations = { [DM.id]: dmWith(member, rows ?? [row(0)]) };
    return { id: idOf(100), item: `conv-msg:${idOf(100)}`, add: "conversation_messages/add", rows: conversations[DM.id].rows, options: { conversations }, next: (i) => row(i), nextItem: (i) => `conv-msg:${idOf(100 + i)}` };
  },
  thread: (rows) => {
    const threads = { [THREAD]: fresh({ comments: rows ?? [comment(0)] }) };
    return { id: "cm0", item: "thread-comment:cm0", add: "comments/add", rows: threads[THREAD].comments, options: { threads, config: OPEN }, next: (i) => comment(i), nextItem: (i) => `thread-comment:cm${i}` };
  },
};
const answers = (place) => place.rows.filter((r) => r.creator === BOT).map((r) => r.content);
/** A post by the bot that the plugin didn't make: a script's, dated `at` ms. */
const byScript = (place, content = "posted by a script", at = T0) => () => {
  const i = 1 + Math.max(...place.rows.map((r) => r.obj_index));
  place.rows.push({ ...place.next(i), id: `script${i}`, creator: BOT, creator_name: "User A", content, posted_ts: Math.floor(at / 1000) });
};
const itemOf = (h, id) => h.items().find((i) => i.id === id);
const run = (t, place, claw, over = {}) => start(t, { ...place.options, dispatch: claw.dispatch, ...over });
/** Until try `n` has ended and the message waits for the next. One settled in any other way fails the case at once. */
const waits = (h, id, n) => h.until(() => {
  const item = itemOf(h, id);
  assert.ok(!["done", "skipped", "failed"].includes(item?.state), `${id} is ${item?.state} after ${item?.attempts} tries, with ${JSON.stringify(h.contexts.map((c) => c.MessageSid))} asked`);
  return item?.state === "queued" && item.attempts === n;
}, `try ${n} of ${id} ends`);
/** Lets the time of the next try come, once the consumer has let go of the last one. */
async function due(h, id) {
  await h.cycles(1);
  h.clock.t = itemOf(h, id).nextAttemptAt + 1;
}
const done = (h, id) => h.until(() => {
  const item = itemOf(h, id);
  assert.ok(item?.state !== "failed" && !(item?.state === "queued" && item.nextAttemptAt > h.clock.t), `${id} is ${item?.state} again after ${item?.attempts} tries`);
  return item?.state === "done";
}, `${id} done`);
/** The process ends while a message waits; the next one starts from the queue file, once the wait is over. */
async function reboot(t, h, place, claw, id) {
  await h.cycles(1);
  h.stop();
  const queue = Object.fromEntries(h.items().map((i) => [i.id, i]));
  queue[id].nextAttemptAt = 0;
  return run(t, place, claw, { queue });
}

for (const where of ["dm", "thread"]) {
  test(`694: a message is asked again under a new id each time and answered once, over restarts (${where})`, { skip }, async (t) => {
    const place = PLACES[where]();
    // An old answer of the bot's, before the message: it stands for nothing.
    place.rows.forEach((r) => (r.obj_index += 1));
    place.rows.unshift({ ...place.next(0), id: "old", creator: BOT, content: "an old answer" });
    const { id, item } = place;
    const claw = openclaw({ [id]: NOTHING, [`${id}-retry-1`]: NOTHING });
    const one = await run(t, place, claw);
    await waits(one, item, 1);
    const two = await reboot(t, one, place, claw, item);
    await waits(two, item, 2);
    const three = await reboot(t, two, place, claw, item);
    await done(three, item);
    assert.deepEqual(claw.turns, [id, `${id}-retry-1`, `${id}-retry-2`]);
    assert.deepEqual(answers(place), ["an old answer", `answer to ${id}-retry-2`]);
  });

  test(`694: an answer Comms didn't take is asked for again under a new id (${where})`, { skip }, async (t) => {
    const place = PLACES[where]();
    const claw = openclaw({});
    const h = await run(t, place, claw, { fail: { [place.add]: ({ body }) => body.content === `answer to ${place.id}` } });
    await waits(h, place.item, 1);
    await due(h, place.item);
    await done(h, place.item);
    assert.deepEqual(claw.turns, [place.id, `${place.id}-retry-1`]);
    assert.deepEqual(answers(place), [`answer to ${place.id}-retry-1`]);
  });

  test(`694: an answer that landed, though Comms didn't confirm it, is not asked for again (${where})`, { skip }, async (t) => {
    const place = PLACES[where]();
    const claw = openclaw({});
    const h = await run(t, place, claw, { over: { [place.add]: ({ body }) => { byScript(place, body.content)(); return {}; } } });
    await waits(h, place.item, 1);
    await due(h, place.item);
    await done(h, place.item);
    assert.deepEqual(claw.turns, [place.id]);
    assert.deepEqual(answers(place), [`answer to ${place.id}`]);
  });

  test(`694: a try in which the agent posted by a script is not asked again, and gets the check mark (${where})`, { skip }, async (t) => {
    const place = PLACES[where]();
    const claw = openclaw({ [place.id]: byScript(place) });
    const h = await run(t, place, claw);
    await waits(h, place.item, 1);
    await due(h, place.item);
    await done(h, place.item);
    assert.deepEqual(claw.turns, [place.id]);
    assert.deepEqual(answers(place), ["posted by a script"]);
    assert.deepEqual(h.api.reactions().slice(-2), [["remove", "⏳", place.id], ["add", "✅", place.id]]);
  });

  for (const ms of [0, 1000]) test(`694: the answer to a later message, dated ${ms ? "a second later" : "in the second this try ended"}, does not stand for this one (${where})`, { skip }, async (t) => {
    const place = PLACES[where]();
    const claw = openclaw({ [place.id]: NOTHING });
    const h = await run(t, place, claw);
    await waits(h, place.item, 1);
    h.clock.t += ms;
    const next = place.next(1);
    if (where === "dm") place.rows.push(next);
    else await h.addComment(next);
    await done(h, place.nextItem(1));
    await due(h, place.item);
    await done(h, place.item);
    assert.deepEqual(answers(place), [`answer to ${next.id}`, `answer to ${place.id}-retry-1`]);
  });
}

test("694: openclaw 2026.12.17's no-answer text earns a new id too", { skip }, async (t) => {
  const place = PLACES.dm();
  const claw = openclaw({ [place.id]: NOTHING }, "No answer was returned. Ask again if you still need one.");
  const h = await run(t, place, claw);
  await waits(h, place.item, 1);
  await due(h, place.item);
  await done(h, place.item);
  assert.deepEqual([claw.turns, answers(place)], [[place.id, `${place.id}-retry-1`], [`answer to ${place.id}-retry-1`]]);
});

test("694: the look works in the DM of a member allowFrom doesn't list, when anybody may DM the bot", { skip }, async (t) => {
  const MEMBER = 1000099;
  const place = PLACES.dm([row(0, { creator: MEMBER })], MEMBER);
  const claw = openclaw({ [place.id]: byScript(place) });
  const h = await run(t, place, claw, { config: { dmPolicy: "open", allowFrom: ["*"] } });
  await waits(h, place.item, 1);
  await due(h, place.item);
  await done(h, place.item);
  assert.deepEqual([claw.turns, answers(place)], [[place.id], ["posted by a script"]]);
});

test("694: an opening post is asked again under its item's id with the try's number", { skip }, async (t) => {
  const threads = { [THREAD]: fresh({ content: `${MENTION} look` }) };
  const turns = [];
  const h = await start(t, { threads, config: OPEN, dispatch: async (ctx, d) => { turns.push(ctx.MessageSid); await d.deliver({ text: turns.length === 1 ? PLACEHOLDER : "hello" }); } });
  await h.until(() => h.threadItems()[0]?.lastError, "the first try ends");
  const [{ id }] = h.threadItems();
  await due(h, id);
  await done(h, id);
  assert.deepEqual(turns, [id, `${id}-retry-1`]);
  assert.deepEqual(threads[THREAD].comments.map((c) => c.content), ["hello"]);
});

test("694: when every try gives no answer the person gets the failure note, never a check mark alone", { skip }, async (t) => {
  const place = PLACES.dm();
  const ids = [place.id, ...[1, 2, 3, 4, 5].map((n) => `${place.id}-retry-${n}`)];
  const claw = openclaw(Object.fromEntries(ids.map((id) => [id, NOTHING])));
  const h = await run(t, place, claw);
  for (let n = 1; n < MAX_ATTEMPTS; n++) {
    await waits(h, place.item, n);
    await due(h, place.item);
  }
  await h.until(() => itemOf(h, place.item).state === "failed" && answers(place).length === 2, "the note and the alert");
  assert.deepEqual(claw.turns, ids);
  assert.match(answers(place)[0], /^I hit an error answering this and have exhausted retries/);
  assert.equal(h.api.reactions().some(([verb, emoji]) => verb === "add" && emoji === "✅"), false);
});

test("694: a script's post in the fifth try stops the sixth", { skip }, async (t) => {
  const place = PLACES.dm();
  const ids = [place.id, ...[1, 2, 3, 4].map((n) => `${place.id}-retry-${n}`)];
  let h;
  const claw = openclaw(Object.fromEntries(ids.map((id, i) => [id, i < 4 ? NOTHING : () => byScript(place, "posted by a script", h.clock.t)()])));
  h = await run(t, place, claw);
  for (let n = 1; n < MAX_ATTEMPTS; n++) {
    await waits(h, place.item, n);
    await due(h, place.item);
  }
  await done(h, place.item);
  assert.deepEqual([claw.turns, answers(place)], [ids, ["posted by a script"]]);
});

for (const [when, ms, turns] of [["in the second the try ended counts", 0, 1], ["after the try ended, such as a scheduled report, does not stand for an answer", 1000, 2]]) {
  test(`694: a script's post ${when}`, { skip }, async (t) => {
    const place = PLACES.dm();
    const claw = openclaw({ [place.id]: () => {} });
    const h = await run(t, place, claw);
    await waits(h, place.item, 1);
    byScript(place, "a report", h.clock.t + ms)();
    await due(h, place.item);
    await done(h, place.item);
    assert.deepEqual(claw.turns, [place.id, `${place.id}-retry-1`].slice(0, turns));
  });
}

test("694: the answer to the message before, and an alert of the bot's, do not stand for this one", { skip }, async (t) => {
  const place = PLACES.dm([row(0), row(1)]);
  const second = place.rows[1];
  let h;
  const alert = async () => {
    byScript(place, "an alert")();
    h.clock.t += 2000; // the first message's turn is over well before this one ends
    await createOwnPosts({ path: join(h.dir, "own-posts.json") }).add(place.rows.at(-1).id);
  };
  const claw = openclaw({ [second.id]: alert });
  h = await run(t, place, claw);
  await waits(h, place.nextItem(1), 1);
  await due(h, place.nextItem(1));
  await done(h, place.nextItem(1));
  assert.deepEqual(answers(place), [`answer to ${place.id}`, "an alert", `answer to ${second.id}-retry-1`]);
});

test("694: a script's post counts when it is the last message there as the next one's turn starts", { skip }, async (t) => {
  const place = PLACES.dm([row(0), row(1)]);
  const next = place.rows[1];
  const claw = openclaw({ [place.id]: byScript(place) });
  const h = await run(t, place, claw);
  await waits(h, place.item, 1);
  await done(h, place.nextItem(1));
  await due(h, place.item);
  await done(h, place.item);
  assert.deepEqual([claw.turns, answers(place)], [[place.id, next.id], ["posted by a script", `answer to ${next.id}`]]);
});

test("694: a second try cut off by a stop goes again under its own id, so openclaw can tell it has it", { skip }, async (t) => {
  const place = PLACES.dm();
  const { id, item } = place;
  const queue = { [item]: { id: item, kind: "conv", peerId: `conv:${PEER}`, conversationId: PEER, messageId: id, objIndex: 0, senderId: OWNER, senderName: "User B", content: "text 0", postedTs: T0 / 1000 - 90, state: "processing", attempts: 2, claimedAt: T0 - 1000, enqueuedAt: T0 - 90_000, nextAttemptAt: 0, turnStart: { claimedAt: T0 - 1000, objIndex: 0 }, noAnswer: { tries: 1, after: 0, to: T0 - 50_000 } } };
  const claw = openclaw({});
  const h = await run(t, place, claw, { queue });
  await done(h, item);
  assert.deepEqual(claw.turns, [`${id}-retry-1`]);
});
