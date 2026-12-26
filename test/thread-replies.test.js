// comms-plugin-576: a thread turn's answer, through the real monitor (the harness: thread-harness.js). The answer goes to
// its thread, to the trigger's author and the people the trigger told, never channel-wide; every case ends checking
// that no comment sent could reach the whole channel (assertNeverWide). Every wait here ends within 10 s.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { skip } from "./sdk-stubs.js";
import { BOT, OWNER, idOf } from "./fake-comms.js";
import { CHANNEL_PEER, MENTION, T0, THREAD, TPEER, assertNeverWide, closing, comment, dropping, fresh, lines, notTold, start } from "./thread-harness.js";

const OPEN = { groupPolicy: "open" };
const APOLOGY = "I hit an error answering this and have exhausted retries — it's been flagged for review.";
const sorted = (xs) => [...xs].sort((a, b) => a - b);
/** A thread item as the producer queues it, put in the queue file by hand. */
const queued = (over = {}) => ({
  id: "thread-comment:cmq", kind: "thread", peerId: `thread:${TPEER}`, threadId: TPEER, channelId: CHANNEL_PEER,
  messageId: "cmq", objIndex: 0, senderId: OWNER, senderName: "User B", content: `${MENTION} hello`, attachmentCount: 0,
  postedTs: T0 / 1000 - 5, firstSightBacklog: false, state: "queued", attempts: 0, nextAttemptAt: 0, enqueuedAt: T0,
  recipients: [], groups: [], ...over,
});
const settled = (h) => h.threadItems()[0]?.state === "done";

test("A1 a thread mention is answered in its thread, to its author and the people it told, and the item is done", { skip }, async (t) => {
  const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0, { recipients: [1000004], groups: ["g1"] })] }) }, config: OPEN });
  await h.until(() => settled(h), "the answer");
  const sent = h.api.commentAdds();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].thread_id, THREAD);
  assert.equal(sent[0].content, "hello");
  assert.deepEqual([sorted(sent[0].recipients), sent[0].groups], [[OWNER, 1000004], ["g1"]]);
  assert.ok(lines(h.api).includes("add ✅ comment cm0"), lines(h.api).join("\n"));
  assert.ok(!("reason" in h.threadItems()[0]), "641 D3 everyone told: no reason");
  assert.equal(h.count("conversation_messages/add"), 0, "nothing in the owner's DM");
  assert.ok(!h.ownPosts().includes(sent[0].id), "a reply, so a restart's probe can find it (task-4 TG2)");
  assertNeverWide(h.api);
});

test("641 A1b the thread's own recipients, groups and participants are never told: only the trigger's author and the people it told", { skip }, async (t) => {
  const over = { recipients: [1000005], groups: ["g9"], participants: [OWNER, BOT, 1000006] };
  const h = await start(t, { threads: { [THREAD]: fresh({ over, comments: [comment(0, { recipients: [1000004], groups: [] })] }) }, config: OPEN });
  await h.until(() => settled(h), "the answer");
  assert.deepEqual(h.api.commentAdds().map((c) => [sorted(c.recipients), c.groups]), [[[OWNER, 1000004], []]]);
  assertNeverWide(h.api);
});

test("A2 an EVERYONE trigger is answered to its author alone", { skip }, async (t) => {
  const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0, { recipients: [], groups: ["EVERYONE"] })] }) }, config: OPEN });
  await h.until(() => settled(h), "the answer");
  const [sent] = h.api.commentAdds();
  assert.deepEqual([sent.recipients, sent.groups], [[OWNER], []]);
  assertNeverWide(h.api);
});

test("A3 an opening post that mentions the bot is answered to its author and the thread's own recipients", { skip }, async (t) => {
  const h = await start(t, { threads: { [THREAD]: fresh({ content: `${MENTION} look`, over: { recipients: [1000005], groups: [] } }) }, config: OPEN });
  await h.until(() => settled(h), "the answer");
  const [sent] = h.api.commentAdds();
  assert.deepEqual([sorted(sent.recipients), sent.groups], [[OWNER, 1000005], []]);
  assertNeverWide(h.api);
});

test("A4 two blocks are two comments to one audience; a turn whose every post fails is tried again", { skip }, async (t) => {
  const two = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0, { recipients: [1000004], groups: [] })] }) }, config: OPEN,
    dispatch: async (_, d) => { await d.deliver({ text: "one" }); await d.deliver({ text: "two" }); },
  });
  await two.until(() => settled(two), "the answer");
  const sent = two.api.commentAdds();
  assert.deepEqual(sent.map((s) => s.content), ["one", "two"]);
  assert.deepEqual([sorted(sent[0].recipients), sent[0].groups], [sorted(sent[1].recipients), sent[1].groups]);
  assertNeverWide(two.api);

  const down = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: OPEN, fail: { "comments/add": true } });
  await down.until(() => down.threadItems()[0]?.attempts >= 1 && down.threadItems()[0]?.state === "queued", "the retry");
  const [item] = down.threadItems();
  assert.equal(item.attempts, 1);
  assert.ok(item.nextAttemptAt > T0, "on the ladder");
  assertNeverWide(down.api);
});

test("A4 an answer whose first block landed is delivered, as a DM's: the second block's failure is logged, not retried", { skip }, async (t) => {
  let posts = 0;
  const h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: OPEN,
    fail: { "comments/add": () => ++posts > 1 },
    dispatch: async (_, d) => { await d.deliver({ text: "one" }); await d.deliver({ text: "two" }); },
  });
  await h.until(() => settled(h), "the answer");
  assert.equal(h.api.threads[THREAD].comments.filter((c) => c.creator === BOT).length, 1, "one comment landed");
  assert.equal(h.logs.filter((l) => /reply delivery .*failed/.test(l)).length, 1, h.logs.join("\n"));
  h.clock.t += 31_000;
  await h.cycles(3);
  assert.equal(h.contexts.length, 1, "not retried");
  assertNeverWide(h.api);
});

test("a thread answer that reads like a cron recap is still posted: only an outbound send drops a recap (final-1 FA8)", { skip }, async (t) => {
  const text = `The report was already posted to thread:${TPEER} — delivered to the correct thread.`;
  const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: OPEN, dispatch: async (_, d) => d.deliver({ text }) });
  await h.until(() => settled(h), "the answer");
  assert.deepEqual(h.api.commentAdds().map((c) => c.content), [text]);
  assertNeverWide(h.api);
});

test("A4 a turn whose only output is openclaw's incomplete-turn placeholder is tried again, nothing posted (task-4b TH1)", { skip }, async (t) => {
  const h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: OPEN,
    dispatch: async (_, d) => d.deliver({ text: "⚠️ Agent couldn't generate a response. Please try again." }),
  });
  await h.until(() => h.threadItems()[0]?.attempts >= 1 && h.threadItems()[0]?.state === "queued", "the retry");
  assert.deepEqual(h.api.commentAdds(), []);
  assert.ok(h.threadItems()[0].nextAttemptAt > T0, "on the ladder");
});

test("A6 the turn keeps the thread's last index as it starts, so a restart's probe takes only a later comment for its reply (task-4b TH2)", { skip }, async (t) => {
  const earlier = comment(1, { id: "cb1", creator: BOT, creator_name: "User A", content: "an earlier answer" });
  const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0), earlier] }) }, config: OPEN });
  await h.until(() => settled(h), "the answer");
  const [item] = h.threadItems();
  assert.equal(item.turnStart.objIndex, 1, "the bot comment already there sits at or below it");
  assert.equal(item.turnStart.claimedAt, item.claimedAt);
});

test("A5 a thread turn that never succeeds ends in an apology to its author alone, and the alert says they were told", { skip }, async (t) => {
  const h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0, { recipients: [1000004], groups: ["g1"] })] }) }, config: OPEN,
    dispatch: async () => { throw new Error("the agent failed"); },
  });
  await h.ladder();
  await h.until(() => h.threadItems()[0]?.state === "failed", "the dead letter");
  await h.until(() => h.deadLetters().length >= 1, "the dead-letter alert");
  const sent = h.api.commentAdds();
  assert.equal(sent.length, 1, JSON.stringify(sent));
  assert.deepEqual([sent[0].recipients, sent[0].groups, sent[0].content], [[OWNER], [], APOLOGY], "the author alone, not the trigger's audience");
  assert.ok(h.ownPosts().includes(sent[0].id), "the apology is not a reply: it is on the own-posts list");
  assert.match(h.deadLetters()[0].content, /they were told/);
  assertNeverWide(h.api);
});

test("A5 an apology that can't be posted leaves the alert saying nobody was told", { skip }, async (t) => {
  const h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: OPEN, fail: { "comments/add": true },
    dispatch: async () => { throw new Error("the agent failed"); },
  });
  await h.ladder();
  await h.until(() => h.threadItems()[0]?.state === "failed", "the dead letter");
  await h.until(() => h.deadLetters().length >= 1, "the dead-letter alert");
  assert.ok(h.count("comments/add") >= 1, "the apology was tried");
  assert.doesNotMatch(h.deadLetters()[0].content, /they were told/);
});

test("M4 a turn whose context page comes back out of order logs the lost context, and still runs", { skip }, async (t) => {
  let reads = 0;
  const th = fresh({ comments: [comment(0, { content: "before" }), comment(1, { id: "cm1" })] });
  const h = await start(t, {
    threads: { [THREAD]: th }, config: OPEN,
    over: {
      "comments/get": ({ query }) => {
        reads++;
        const rows = th.comments.filter((c) => c.obj_index >= Number(query.from_obj_index ?? 0)).slice(0, Number(query.limit));
        return (reads === 1 ? rows : [...rows, rows[0]]).reverse(); // the turn's read repeats a row: out of order
      },
    },
  });
  await h.until(() => h.contexts.length >= 1, "the dispatch");
  await h.until(() => h.logs.some((l) => /out of order/.test(l)), "the log line");
  const line = h.logs.find((l) => /out of order/.test(l));
  assert.match(line, /context came out of order: the turn has the opening post only/);
  assert.ok(line.includes("thread-comment:cm1") && line.includes(`thread:${TPEER}`), line);
});

test("A8 while threads are off nothing is posted: not a boot-recovery apology, not an answer the config turned off mid-turn", { skip }, async (t) => {
  const orphan = queued({ state: "processing", attempts: 6, claimedAt: T0 - 60_000, messageId: "cm0", id: "thread-comment:cm0" });
  const boot = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: { groupPolicy: "disabled" }, queue: { [orphan.id]: orphan } });
  await boot.until(() => boot.threadItems()[0]?.state === "failed", "the dead letter");
  await boot.until(() => boot.deadLetters().length >= 1, "the dead-letter alert");
  assert.ok(lines(boot.api).includes("add ❌ comment cm0"));
  assert.deepEqual(boot.api.commentAdds(), []);
  assert.doesNotMatch(boot.deadLetters()[0].content, /they were told/);

  let h;
  h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: OPEN,
    dispatch: async (_, d) => { h.setConfig({ groupPolicy: "disabled" }); await d.deliver({ text: "too late" }); },
  });
  await h.until(() => h.threadItems()[0]?.attempts >= 1 && h.threadItems()[0]?.state === "queued", "the failed delivery, back on the ladder");
  assert.deepEqual(h.api.commentAdds(), [], "refused, unsent");
  h.clock.t = h.threadItems()[0].nextAttemptAt + 1;
  await h.until(() => h.threadItems()[0]?.state === "skipped", "the skip");
  assert.equal(h.threadItems()[0].reason, "admission:thread-policy");
  assert.deepEqual(h.api.commentAdds(), []);
});

test("A8 a config that can't be read when a block is posted counts as off: not sent, and sent once it reads again", { skip }, async (t) => {
  let h;
  let once = true;
  h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: OPEN,
    dispatch: async (_, d) => {
      if (once) { once = false; h.breakConfig(); await d.deliver({ text: "while broken" }).finally(() => h.breakConfig(false)); return; }
      await d.deliver({ text: "mended" });
    },
  });
  await h.until(() => h.threadItems()[0]?.attempts >= 1 && h.threadItems()[0]?.state === "queued", "the refused post, back on the ladder");
  assert.deepEqual(h.api.commentAdds(), [], "refused, unsent");
  h.clock.t = h.threadItems()[0].nextAttemptAt + 1;
  await h.until(() => h.threadItems()[0]?.state === "done", "the answer");
  assert.deepEqual(h.api.commentAdds().map((c) => c.content), ["mended"]);
  assertNeverWide(h.api);
});

test("A9 a trigger with no person to tell is skipped before the agent runs: no dispatch, no comment", { skip }, async (t) => {
  const odd = queued({ senderId: "not-a-number" });
  const h = await start(t, {
    // Not listed unread: the producer never reads it, so any thread read is the turn's (task-4 TG3).
    threads: { [THREAD]: fresh({ listed: false }) }, config: OPEN, queue: { [odd.id]: odd },
    loadSdk: () => import("../comms-api/comms-sdk.js"),
  });
  await h.until(() => h.threadItems()[0]?.state === "skipped", "the skip");
  assert.equal(h.threadItems()[0].reason, "no-audience");
  assert.equal(h.contexts.length, 0);
  assert.deepEqual(h.api.commentAdds(), []);
  assert.deepEqual([h.count("threads/getone"), h.count("comments/get")], [0, 0], "skipped before the thread is read");
});

// ---- comms-plugin-641: Comms answers 200 to a post that names somebody it can't notify, and leaves the name out (639)

const [OTHER, AWAY] = [1000004, 1000005];
const USERS = [[OWNER, "User B"], [BOT, "User A"], [OTHER, "Ada"], [AWAY, "Ben"]].map(([id, full_name]) => ({ id, full_name, is_agent: id === BOT }));
/** A turn whose answer's blocks are `texts`, asked by a comment that told `told`, with `drop` left out of Comms' answers. */
async function untold(t, told, drop, texts = ["one"]) {
  let h;
  h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0, { recipients: [], groups: [], ...told })] }) }, config: OPEN, users: USERS,
    dispatch: async (_, d) => { dropping(h.api, drop); for (const text of texts) await d.deliver({ text }); },
  });
  await h.until(() => ["done", "failed", "skipped"].includes(h.threadItems()[0]?.state) || h.threadItems()[0]?.attempts > 1, "the settle");
  return h;
}
const outcome = (h) => { const [{ state, reason, attempts }] = h.threadItems(); return { state, reason, attempts, posts: h.api.commentAdds().length, runs: h.contexts.length }; };

test("641 D1 an answer Comms told nobody of lands once, is done as not-told, and the owner is alerted once, by name", { skip }, async (t) => {
  const h = await untold(t, { recipients: [AWAY] }, [OWNER, AWAY], ["one", "two"]);
  assert.deepEqual(outcome(h), { state: "done", reason: "not-told", attempts: 1, posts: 2, runs: 1 });
  assert.equal(notTold(h.api).length, 1, "one alert for the turn");
  assert.match(notTold(h.api)[0], /Comms didn't notify (User B and Ben|Ben and User B) about the bot's post in “Plans”\./);
  assert.ok(lines(h.api).includes("add ✅ comment cm0"));
  assertNeverWide(h.api);
});

test("641 D1b blocks that miss different people are one alert, which names each once", { skip }, async (t) => {
  const h = await untold(t, { recipients: [OTHER, AWAY] }, (n) => [[AWAY], [OTHER], [AWAY]][n], ["one", "two", "three"]);
  assert.equal(outcome(h).reason, "not-told");
  assert.equal(notTold(h.api).length, 1);
  assert.match(notTold(h.api)[0], /didn't notify Ben and Ada about/);
  assert.equal(h.logs.filter((l) => l.includes(`thread:${TPEER}`) && l.includes("didn't notify")).length, 3, "each block's drop is logged as it lands");
});

test("641 D6 the same people missed in another thread is another alert, in a turn", { skip }, async (t) => {
  let h;
  const told = { recipients: [AWAY], groups: [] };
  h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0, told)] }), [idOf(2)]: fresh({ title: "Budget", comments: [comment(0, { ...told, id: "cx0", thread_id: idOf(2) })] }) }, config: OPEN, users: USERS,
    dispatch: async (_, d) => { dropping(h.api, [AWAY]); await d.deliver({ text: "one" }); },
  });
  await h.until(() => h.threadItems().filter((i) => i.state === "done").length === 2, "both settled");
  assert.deepEqual(notTold(h.api).map((a) => /“(\w+)”/.exec(a)?.[1]).sort(), ["Budget", "Plans"]);
});

test("641 D2 a post that told some names only whom it missed: a person", { skip }, async (t) => {
  const h = await untold(t, { recipients: [OTHER, AWAY] }, [AWAY]);
  assert.deepEqual(outcome(h), { state: "done", reason: "not-told", attempts: 1, posts: 1, runs: 1 });
  assert.equal(notTold(h.api).length, 1);
  assert.match(notTold(h.api)[0], /didn't notify Ben about/);
  assert.doesNotMatch(notTold(h.api)[0], /Ada|User B/);
});

test("641 D2 a post that told some names only whom it missed: a group", { skip }, async (t) => {
  const h = await untold(t, { recipients: [OTHER], groups: ["everyone"] }, ["everyone"]);
  assert.equal(outcome(h).reason, "not-told");
  assert.equal(notTold(h.api).length, 1);
  assert.match(notTold(h.api)[0], /didn't notify 1 group about/);
});

test("641 D2 a drop, then a dispatch that fails: the drop is still logged", { skip }, async (t) => {
  let h;
  h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0, { recipients: [AWAY] })] }) }, config: OPEN, users: USERS,
    dispatch: async (_, d) => { dropping(h.api, [AWAY]); await d.deliver({ text: "one" }); throw new Error("the agent failed"); },
  });
  await h.until(() => h.threadItems()[0]?.attempts >= 1 && h.threadItems()[0].state === "queued", "the retry");
  assert.equal(h.logs.filter((l) => l.includes(`didn't notify`) && l.includes(String(AWAY))).length, 1, h.logs.join("\n"));
});

test("641 D5 an apology whose author Comms didn't notify is not called told, and is no alert of its own", { skip }, async (t) => {
  const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: OPEN, users: USERS, dispatch: async () => { throw new Error("the agent failed"); } });
  dropping(h.api, [OWNER]);
  await h.ladder();
  await h.until(() => h.deadLetters().length >= 1, "the dead-letter alert");
  assert.match(h.deadLetters()[0].content, /nobody has told them/);
  assert.deepEqual(notTold(h.api), []);
  assert.ok(h.logs.some((l) => l.includes("didn't notify") && l.includes(String(OWNER))), h.logs.join("\n"));
});

// ---- comms-plugin-641: a closed thread takes no comment (639: 403, code 109). The refusal is final.

/** Settled for good, or waiting for another try. */
const ended = (h) => h.threadItems()[0]?.attempts >= 1 && h.threadItems()[0].state !== "processing";

test("641 C1 a thread closed while the agent runs: one refused post, one run, the item set aside as thread-closed, nobody alerted", { skip }, async (t) => {
  let h;
  h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: OPEN,
    dispatch: async (_, d) => { h.api.over["comments/add"] = closing(h.api); await d.deliver({ text: "one" }); await d.deliver({ text: "two" }); },
  });
  await h.until(() => ended(h), "the settle");
  assert.deepEqual(outcome(h), { state: "skipped", reason: "thread-closed", attempts: 1, posts: 1, runs: 1 });
  assert.ok(lines(h.api).includes("remove ⏳ comment cm0"), lines(h.api).join("\n"));
  await h.idle();
  h.clock.t += 2 * 3600_000;
  await h.cycles(3);
  assert.deepEqual([h.contexts.length, h.api.commentAdds().length, h.api.posts().length], [1, 1, 0], "not run again, no apology, no alert");
});

test("641 C1 a thread closed after a block landed: the answer stands, and the rest isn't tried", { skip }, async (t) => {
  let h;
  h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: OPEN,
    dispatch: async (_, d) => { await d.deliver({ text: "one" }); h.api.over["comments/add"] = closing(h.api); await d.deliver({ text: "two" }); await d.deliver({ text: "three" }); },
  });
  await h.until(() => ended(h), "the settle");
  assert.deepEqual(outcome(h), { state: "done", reason: undefined, attempts: 1, posts: 2, runs: 1 });
});

test("641 C1 a failure that isn't final stops no later block: one refused, the next lands, and the item is done", { skip }, async (t) => {
  let h;
  h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: OPEN,
    dispatch: async (_, d) => {
      h.api.over["comments/add"] = () => new Response("{}", { status: 400 });
      await d.deliver({ text: "one" });
      delete h.api.over["comments/add"];
      await d.deliver({ text: "two" });
    },
  });
  await h.until(() => ended(h), "the settle");
  assert.deepEqual(outcome(h), { state: "done", reason: undefined, attempts: 1, posts: 2, runs: 1 });
});

test("641 C2 a thread that doesn't say whether it is closed is answered", { skip }, async (t) => {
  const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)], over: { closed: undefined } }) }, config: OPEN });
  await h.until(() => ended(h), "the settle");
  assert.deepEqual(outcome(h), { state: "done", reason: undefined, attempts: 1, posts: 1, runs: 1 });
});

test("641 C2 a thread already closed when its turn starts: the agent never runs, and nothing is posted", { skip }, async (t) => {
  const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)], over: { closed: true } }) }, config: OPEN });
  await h.until(() => ended(h), "the settle");
  assert.deepEqual(outcome(h), { state: "skipped", reason: "thread-closed", attempts: 1, posts: 0, runs: 0 });
  assert.ok(h.logs.some((l) => l.includes("thread-closed")), h.logs.join("\n"));
});

test("641 C3 a refusal whose thread can't be read is tried again, and the closed thread then stops it before the agent", { skip }, async (t) => {
  let h;
  h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: OPEN,
    dispatch: async (_, d) => {
      const refuse = closing(h.api);
      h.api.over["comments/add"] = () => { h.api.fail["threads/getone"] = true; return refuse(); };
      await d.deliver({ text: "one" });
    },
  });
  await h.until(() => ended(h), "the first try's end");
  assert.equal(h.threadItems()[0].state, "queued", "on the ladder");
  h.api.fail["threads/getone"] = false;
  h.clock.t = h.threadItems()[0].nextAttemptAt + 1;
  await h.until(() => h.threadItems()[0].attempts === 2 && ended(h), "the second try's end");
  assert.deepEqual(outcome(h), { state: "skipped", reason: "thread-closed", attempts: 2, posts: 1, runs: 1 });
});

test("641 C4 a dead letter in a closed thread: no apology is tried there, and the alert says nobody told them", { skip }, async (t) => {
  const orphan = queued({ id: "thread-comment:cm0", messageId: "cm0", state: "processing", attempts: 6, claimedAt: T0 - 60_000 });
  const h = await start(t, { threads: { [THREAD]: fresh({ listed: false, comments: [comment(0)], over: { closed: true } }) }, config: OPEN, queue: { [orphan.id]: orphan } });
  await h.until(() => h.deadLetters().length >= 1, "the dead-letter alert");
  assert.equal(h.api.commentAdds().length, 0);
  assert.match(h.deadLetters()[0].content, /nobody has told them/);
});
