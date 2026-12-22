// comms-plugin-555: thread comments through the real monitor, from the poll to the turn (the harness: thread-harness.js).
// Threads are read only when groupPolicy is open or allowlist; since comms-plugin-576 a turn's answer is posted in its
// thread, to the trigger's audience. Every wait here ends within 10 s.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { subjectOfPeer } from "../src/urgent-wakes.js";
import { skip } from "./sdk-stubs.js";
import { BOT, DM, OWNER, STRANGER, idOf } from "./fake-comms.js";
import { CHANNEL_PEER, MENTION, T0, THREAD, TPEER, asked, comment, fresh, inOrder, lines, start } from "./thread-harness.js";

/** A thread item as the producer queues it, put in the queue file by hand. */
const queuedItem = (over = {}) => ({
  id: "thread-comment:cmq", kind: "thread", peerId: `thread:${TPEER}`, threadId: TPEER, channelId: CHANNEL_PEER,
  messageId: "cmq", objIndex: 0, senderId: OWNER, senderName: "User B", content: `${MENTION} hello`, attachmentCount: 0,
  postedTs: T0 / 1000 - 5, firstSightBacklog: false, state: "queued", attempts: 0, nextAttemptAt: 0, enqueuedAt: T0,
  recipients: [], groups: [], ...over,
});
const QUOTED = `> ${MENTION} asked this earlier\nwhat do you all think?`;

test("C1 a thread mention reaches the agent: read, acked by comment id, marked, dispatched to the thread's group session", { skip }, async (t) => {
  const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: { groupPolicy: "open" } });
  await h.until(() => h.contexts.length === 1, "the dispatch");
  inOrder(h.api, ["threads/get_unread", "threads/getone", "comments/get", "add ⏳ comment cm0", "mark 0"]);
  const route = asked.route[0].peer;
  assert.deepEqual(route, { kind: "group", id: `thread:${TPEER}` });
  assert.equal(route.id, route.id.toLowerCase());
  const row = JSON.parse(readFileSync(new URL("./fixtures/contract/session-keys.json", import.meta.url), "utf8")).sessions.find((s) => s.channel === "todoist-comms" && s.session.includes(":group:thread:"));
  assert.equal(`agent:main:todoist-comms:${route.kind}:${route.id}`, row.session.replace(row.peer, TPEER));
  assert.ok(`agent:main:todoist-comms:${route.kind}:${route.id}`.endsWith(`:todoist-comms:group:thread:${TPEER}`));
  assert.equal(asked.ingress[0].conversation.kind, "group");
  assert.equal(asked.ingress[0].policy.activation.requireMention, true, "the channel's rule reaches openclaw's gate");
  const [ctx] = h.contexts;
  assert.match(ctx.BodyForAgent, /@User A hello/);
  assert.doesNotMatch(ctx.BodyForAgent, /comms-mention:\/\//);
  assert.match(ctx.BodyForAgent, /Conversation so far:\nUser B: the opening post\n/);
  assert.deepEqual([ctx.ChatType, ctx.GroupSubject, ctx.MessageSid], ["group", "Plans", "cm0"]);
  const [item] = h.threadItems();
  assert.equal(subjectOfPeer(item.peerId), `comms:thread:${TPEER}`);
});

test("C18 a thread turn runs once: one dispatch, one answer in the thread, the item done and never run again", { skip }, async (t) => {
  const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: { groupPolicy: "open" } });
  await h.until(() => h.threadItems()[0]?.state === "done", "the answer");
  assert.equal(h.contexts.length, 1);
  assert.deepEqual(h.api.commentAdds().map((c) => c.content), ["hello"]);
  assert.equal(h.count("conversation_messages/add"), 0, "nothing in the owner's DM");
  h.clock.t += 31_000;
  await h.cycles(3);
  assert.equal(h.contexts.length, 1, "not run again");
  assert.equal(h.api.commentAdds().length, 1);
});

test("the producer reads the refreshed config: a comment after the policy goes to disabled is not read or queued, its cursor moves", { skip }, async (t) => {
  const th = fresh({ comments: [comment(0)] });
  const h = await start(t, { threads: { [THREAD]: th }, config: { groupPolicy: "open" } });
  let once = true;
  h.onMark(() => {
    if (!once) return;
    once = false;
    h.setConfig({ groupPolicy: "disabled" });
    th.comments.push(comment(1, { id: "cm1" }));
  });
  await h.until(() => h.cursor() === 1, "the cursor at 1");
  assert.equal(h.count("comments/get"), 1, "only the open sweep read comments");
  assert.ok(!lines(h.api).includes("add ⏳ comment cm1"));
  assert.ok(!h.items().some((i) => i.messageId === "cm1"));
});

test("the producer reads the refreshed config: allowlist without the sender drops a new comment at the sweep", { skip }, async (t) => {
  const th = fresh({ comments: [comment(0)] });
  const h = await start(t, { threads: { [THREAD]: th }, config: { groupPolicy: "open" } });
  let once = true;
  h.onMark(() => {
    if (!once) return;
    once = false;
    h.setConfig({ groupPolicy: "allowlist", groupAllowFrom: [String(STRANGER)] });
    th.comments.push(comment(1, { id: "cm1" }));
  });
  await h.until(() => h.cursor() === 1, "the cursor at 1");
  assert.ok(!lines(h.api).includes("add ⏳ comment cm1"));
  assert.ok(!h.items().some((i) => i.messageId === "cm1"));
  assert.ok(h.logs.some((l) => /not admitted by groupPolicy/.test(l)), h.logs.join("\n"));
});

test("the producer and the gate read the refreshed config: a channel that stops requiring the mention lets an unmentioned comment through", { skip }, async (t) => {
  const th = fresh({ creator: BOT, creator_name: "User A", comments: [comment(0)] });
  const h = await start(t, { threads: { [THREAD]: th }, config: { groupPolicy: "open" }, dispatch: async (ctx, d) => { if (ctx.MessageSid === "cm0") await d.deliver({ text: "one" }); } });
  let once = true;
  h.onMark(() => {
    if (!once) return;
    once = false;
    h.setConfig({ groupPolicy: "open", groups: { [CHANNEL_PEER]: { requireMention: false } } });
    th.comments.push(comment(1, { id: "cm1", content: "no mention" }));
  });
  await h.until(() => h.contexts.length === 2, "both dispatches");
  assert.equal(h.contexts[1].MessageSid, "cm1");
  assert.equal(asked.ingress[1].policy.activation.requireMention, false, "the gate is asked with the live config");
  await h.until(() => h.threadItems().length === 2 && h.threadItems().every((i) => i.state === "done"), "both settled");
  // cm0's turn answered "one"; cm1's turn delivered nothing, so nothing was posted for it (comms-plugin-576).
  assert.deepEqual(h.api.commentAdds().map((c) => c.content), ["one"]);
});

test("a config read that throws keeps the last rules: the DM poll goes on, a comment is swept under them, one line", { skip }, async (t) => {
  const th = fresh({ comments: [comment(0)] });
  const h = await start(t, { threads: { [THREAD]: th }, config: { groupPolicy: "open" }, dispatch: async () => {} });
  let once = true;
  h.onMark(() => {
    if (!once) return;
    once = false;
    h.setConfig({ groupPolicy: "allowlist", groupAllowFrom: [String(OWNER)] });
  });
  await h.until(() => h.contexts.length === 1, "the first turn");
  await h.cycles(2); // the allowlist is now the live rule
  h.breakConfig();
  th.comments.push(comment(1, { id: "cm1" }), comment(2, { id: "cm2", creator: STRANGER, creator_name: "User C" }));
  Object.assign(th, { listed: true, unreadAt: 1 }); // listed again from 1, as Comms lists a thread with new comments
  await h.until(() => h.cursor() === 2, "the cursor at 2");
  await h.cycles(2);
  assert.ok(h.items().some((i) => i.messageId === "cm1"), `OWNER's comment queued under the kept allowlist: ${h.logs.join("\n")}`);
  assert.ok(!h.items().some((i) => i.messageId === "cm2"), "the stranger's dropped under it, not under the start account's open");
  const configLines = () => h.logs.filter((l) => /config could not be read/.test(l));
  assert.equal(configLines().length, 1, h.logs.join("\n"));
  assert.match(configLines()[0], /the config is being rewritten/);
  // TK1/TK2: the line is limited per error text, for 10 minutes.
  h.clock.t += 9 * 60_000;
  await h.cycles(2);
  assert.equal(configLines().length, 1, "not again within 10 minutes");
  h.breakConfig("another failure");
  await h.cycles(2);
  assert.equal(configLines().length, 2, "another error text is logged at once");
  h.breakConfig();
  h.clock.t += 2 * 60_000;
  await h.cycles(2);
  assert.deepEqual(configLines().map((l) => /being rewritten|another failure/.exec(l)[0]), ["being rewritten", "another failure", "being rewritten"], "again after 10 minutes");
});

test("a config with no section reads as no thread rules: the next comment is not read", { skip }, async (t) => {
  const th = fresh({ comments: [comment(0)] });
  const h = await start(t, { threads: { [THREAD]: th }, config: { groupPolicy: "open" }, dispatch: async () => {} });
  let once = true;
  h.onMark(() => {
    if (!once) return;
    once = false;
    h.setWholeConfig({ channels: {} });
    th.comments.push(comment(1, { id: "cm1" }));
  });
  await h.until(() => h.cursor() === 1, "the cursor at 1");
  assert.equal(h.count("comments/get"), 1, "only the open sweep read comments");
  assert.ok(!h.items().some((i) => i.messageId === "cm1"));
});

test("C20 a queued thread item is denied after the policy goes to disabled; allowlist at the claim denies a sender outside groupAllowFrom", { skip }, async (t) => {
  const off = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: { groupPolicy: "open" } });
  off.onMark(() => off.setConfig({ groupPolicy: "disabled" }));
  await off.until(() => off.threadItems()[0]?.state === "skipped", "the skip");
  assert.equal(off.threadItems()[0].reason, "admission:thread-policy");
  assert.ok(lines(off.api).includes("remove ⏳ comment cm0"));
  assert.equal(off.contexts.length, 0);

  const allow = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: { groupPolicy: "open" } });
  allow.onMark(() => allow.setConfig({ groupPolicy: "allowlist", groupAllowFrom: [String(STRANGER)] }));
  await allow.until(() => allow.threadItems()[0]?.state === "skipped", "the skip");
  assert.equal(allow.threadItems()[0].reason, "admission:not-in-groupAllowFrom");
  assert.equal(allow.contexts.length, 0);
});

test("the monitor's dark switch: absent, then disabled, reads no comment, acks nothing, queues nothing, marks at the end", { skip }, async (t) => {
  for (const config of [{}, { groupPolicy: "disabled" }]) {
    const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0), comment(1, { id: "cm1" })] }) }, config });
    await h.cycles(3);
    assert.equal(h.count("comments/get"), 0, JSON.stringify(config));
    assert.equal(h.count("reactions/add"), 0);
    assert.deepEqual(h.threadItems(), []);
    assert.ok(lines(h.api).includes("mark 1"));
  }
  const allow = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: { groupPolicy: "allowlist", groupAllowFrom: [String(STRANGER)] } });
  await allow.until(() => allow.cursor() === 0, "the cursor past the comment");
  await allow.cycles(1);
  assert.deepEqual(allow.threadItems(), []);
});

test("the dark switch at -1: marked at -1 and off the list; staying listed, one getone over five cycles inside a minute", { skip }, async (t) => {
  const off = await start(t, { threads: { [THREAD]: fresh() }, config: { groupPolicy: "disabled" } });
  await off.until(() => lines(off.api).includes("mark -1"), "the mark at -1");
  assert.equal(off.api.threads[THREAD].listed, false);
  const stay = await start(t, { threads: { [THREAD]: fresh({ stayListed: true }) }, config: { groupPolicy: "disabled" } });
  await stay.cycles(5);
  assert.equal(stay.count("threads/getone"), 1);
});

test("C4c an unmentioned comment in a no-mention channel reaches the agent: no ⏳ at ingestion, ⏳ at the claim", { skip }, async (t) => {
  // The bot opened the thread, so its opening post is no item and the comment is the one turn.
  const h = await start(t, { threads: { [THREAD]: fresh({ creator: BOT, creator_name: "User A", comments: [comment(0, { content: "no mention" })] }) }, config: { groupPolicy: "open", groups: { [CHANNEL_PEER]: { requireMention: false } } } });
  await h.until(() => h.contexts.length === 1, "the dispatch");
  const calls = lines(h.api);
  assert.ok(calls.indexOf("add ⏳ comment cm0") > calls.indexOf("mark 0"), calls.join("\n"));
  assert.equal(asked.ingress[0].policy.activation.requireMention, false, "the channel's rule reaches openclaw's gate");
});

test("the claim asks the channel's requireMention again: an unmentioned comment queued under false is skipped once the channel requires the mention", { skip }, async (t) => {
  const h = await start(t, { threads: { [THREAD]: fresh({ creator: BOT, creator_name: "User A", comments: [comment(0, { content: "no mention" })] }) }, config: { groupPolicy: "open", groups: { [CHANNEL_PEER]: { requireMention: false } } } });
  h.onMark(() => h.setConfig({ groupPolicy: "open" }));
  await h.until(() => h.threadItems()[0]?.state === "skipped", "the skip");
  assert.equal(h.threadItems()[0].reason, "no-mention");
  assert.equal(h.contexts.length, 0);
});

test("C4a's mark: a mentioned comment's ⏳ is added at ingestion, by comment id, before its mark", { skip }, async (t) => {
  const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: { groupPolicy: "open" } });
  await h.until(() => lines(h.api).includes("mark 0"), "the mark");
  const calls = lines(h.api);
  assert.ok(calls.indexOf("add ⏳ comment cm0") < calls.indexOf("mark 0"), calls.join("\n"));
});

test("an opening-post trigger: dispatched with no comment read in its turn and no transcript, ⏳ by thread id, MessageSid thread-post:<peer>", { skip }, async (t) => {
  // One unmentioned comment: the sweep reads it (and drops it); the turn reads nothing.
  const h = await start(t, { threads: { [THREAD]: fresh({ content: `${MENTION} look at this`, comments: [comment(0, { content: "an aside" })] }) }, config: { groupPolicy: "open" } });
  await h.until(() => h.contexts.length === 1, "the dispatch");
  assert.equal(h.count("comments/get"), 1, "the sweep's read only");
  assert.doesNotMatch(h.contexts[0].BodyForAgent, /Conversation so far/);
  assert.ok(lines(h.api).includes(`add ⏳ thread ${THREAD}`));
  assert.equal(h.contexts[0].MessageSid, `thread-post:${TPEER}`);
  assert.match(h.contexts[0].BodyForAgent, /@User A look at this/);
});

test("a comment's transcript: the opening post first, then the 15 comments before the trigger in order, nothing after it", { skip }, async (t) => {
  const quiet = Array.from({ length: 20 }, (_, i) => comment(i, { id: `cm${i}`, content: `comment ${i}` }));
  quiet[18] = comment(18, { id: "cm18", content: `${MENTION} what about this?` });
  // No creator_name on the thread: the opening post's poster is named by the workspace's users (the bot is "User A").
  const h = await start(t, { threads: { [THREAD]: fresh({ creator: BOT, over: { creator_name: undefined }, comments: quiet }) }, config: { groupPolicy: "open" } });
  await h.until(() => h.contexts.length === 1, "the dispatch");
  assert.equal(h.contexts[0].MessageSid, "cm18");
  const before = Array.from({ length: 15 }, (_, k) => `User B: comment ${k + 3}`);
  const block = ["Conversation so far:", "User A: the opening post", ...before].join("\n");
  assert.ok(h.contexts[0].BodyForAgent.includes(`${block}\n\nNew message from User B:`), h.contexts[0].BodyForAgent);
  assert.doesNotMatch(h.contexts[0].BodyForAgent, /comment 19/);
  assert.deepEqual(h.api.commentReads(), [0, 3], "the sweep from 0, the turn from 18 - 15");
});

// ---------------------------------------------------------------- C21: threads never stop DMs

const dmRow = { id: "dmq1", obj_index: 0, creator: OWNER, creator_name: "User B", posted_ts: T0 / 1000 - 5, content: "a question", system_message: null, deleted: false };
const dmAnswered = (h) => h.api.posts().some((p) => p.conversation_id === DM.id && p.content === "hello");
const dmState = (h) => h.items().find((i) => i.kind === "conv")?.state;
const claimed = (s) => s === "processing" || s === "done";

test("C21 a failing thread list: the DM is claimed before the list is asked, and answered; one line in 10 minutes", { skip }, async (t) => {
  let seen;
  let h;
  h = await start(t, {
    conversations: { [DM.id]: { getone: { ...DM, last_obj_index: 0 }, rows: [{ ...dmRow }] } },
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) },
    config: { groupPolicy: "open" },
    fail: { "threads/get_unread": () => { if (seen === undefined) seen = (h && dmState(h)) ?? "absent"; return true; } },
  });
  await h.until(() => dmAnswered(h), "the DM's answer");
  await h.cycles(2);
  assert.ok(claimed(seen), String(seen));
  assert.equal(h.logs.filter((l) => /unread threads could not be read/.test(l)).length, 1, h.logs.join("\n"));
});

test("C21 an SDK that will not load: the DM is claimed before the load is asked, and answered", { skip }, async (t) => {
  let seen;
  let h;
  h = await start(t, {
    conversations: { [DM.id]: { getone: { ...DM, last_obj_index: 0 }, rows: [{ ...dmRow }] } },
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) },
    config: { groupPolicy: "open" },
    loadSdk: async () => { if (seen === undefined) seen = (h && dmState(h)) ?? "absent"; throw new Error("no @todoist/comms-sdk on this box"); },
  });
  await h.until(() => dmAnswered(h), "the DM's answer");
  await h.cycles(2);
  assert.ok(claimed(seen), String(seen));
});

test("C21 a hanging thread call: the DM is answered before the phase's cut-off, the next cycle comes, and starts with the next thread", { skip }, async (t) => {
  let seen;
  const second = idOf(2);
  let h;
  h = await start(t, {
    conversations: { [DM.id]: { getone: { ...DM, last_obj_index: 0 }, rows: [{ ...dmRow }] } },
    threads: { [THREAD]: fresh({ comments: [comment(0)] }), [second]: fresh({ comments: [{ ...comment(0), id: "cx0", thread_id: second }] }) },
    config: { groupPolicy: "open" },
    threadPhaseMs: 1000,
    over: {
      "threads/getone": (call) => {
        if (call.query.id !== THREAD) return { id: call.query.id, ...h.api.threads[call.query.id].thread, last_obj_index: 0 };
        if (seen === undefined) seen = (h && dmState(h)) ?? "absent";
        return new Promise((_, reject) => call.signal?.addEventListener("abort", () => reject(call.signal.reason), { once: true }));
      },
    },
  });
  await h.until(() => h.logs.some((l) => /thread phase stopped/.test(l)), "the cut-off line");
  const cut = h.logs.findIndex((l) => /thread phase stopped/.test(l));
  assert.ok(claimed(seen), String(seen));
  assert.ok(dmAnswered(h), "answered before the cut-off");
  const getones = () => h.api.calls.filter((c) => c.path === "threads/getone").map((c) => c.query.id);
  assert.deepEqual(getones(), [THREAD]);
  await h.until(() => getones().length >= 2, "the next cycle's sweep");
  assert.equal(getones()[1], second, "the cut row counted as taken");
  assert.equal(h.logs.slice(0, cut + 1).filter((l) => /thread phase stopped/.test(l)).length, 1);
});

test("a stop during a hanging thread call ends the phase at once, well before its budget", { skip }, async (t) => {
  let hanging = false;
  const h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) },
    config: { groupPolicy: "open" },
    threadPhaseMs: 20_000,
    over: {
      "threads/getone": (call) => {
        hanging = true;
        return new Promise((_, reject) => call.signal?.addEventListener("abort", () => reject(call.signal.reason), { once: true }));
      },
    },
  });
  await h.until(() => hanging, "the hanging call");
  h.stop();
  await h.until(() => h.logs.some((l) => /thread phase stopped/.test(l)), "the stop line");
});

// ---------------------------------------------------------------- C25: the thread dead letter

test("C25 a thread dead letter: getThread failing at every turn → ❌ by comment id, the apology to its author, one alert saying they were told", { skip }, async (t) => {
  let turns = false;
  const h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) },
    config: { groupPolicy: "open" },
    fail: { "threads/getone": () => turns },
  });
  h.onMark(() => { turns = true; });
  await h.ladder();
  await h.until(() => h.threadItems()[0]?.state === "failed", "the dead letter");
  await h.until(() => h.deadLetters().length >= 1, "the dead-letter alert");
  assert.ok(lines(h.api).includes("add ❌ comment cm0"));
  assert.deepEqual(h.api.commentAdds().map((c) => [c.recipients, c.groups]), [[[OWNER], []]], "one apology, to its author (comms-plugin-576)");
  assert.equal(h.deadLetters().length, 1, JSON.stringify(h.api.posts().map((x) => x.content)));
  assert.match(h.deadLetters()[0].content, /they were told/);
});

test("a rejected dispatch takes the ladder: one dispatch per attempt, then the same dead letter, its apology posted", { skip }, async (t) => {
  const h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) },
    config: { groupPolicy: "open" },
    dispatch: async () => { throw new Error("the agent failed"); },
  });
  await h.ladder();
  await h.until(() => h.threadItems()[0]?.state === "failed", "the dead letter");
  // The apology is posted after the item is failed, and the alert after the apology: wait for the alert.
  await h.until(() => h.deadLetters().length >= 1, "the dead-letter alert");
  assert.equal(h.contexts.length, 6);
  assert.ok(lines(h.api).includes("add ❌ comment cm0"));
  assert.deepEqual(h.api.commentAdds().map((c) => [c.recipients, c.groups]), [[[OWNER], []]], "one apology, to its author");
  assert.equal(h.deadLetters().length, 1, JSON.stringify(h.api.posts().map((x) => x.content)));
  assert.match(h.deadLetters()[0].content, /they were told/);
});

test("M2 the producer and the consumer agree: a comment whose only mention is quoted is not queued, and skipped no-mention when queued by hand", { skip }, async (t) => {
  const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0, { content: QUOTED })] }) }, config: { groupPolicy: "open" } });
  await h.until(() => h.cursor() >= 0, "the cursor past it");
  await h.cycles(2);
  assert.deepEqual(h.threadItems(), [], "not queued");
  assert.equal(h.contexts.length, 0);
  const q = await start(t, { threads: { [THREAD]: fresh({ listed: false }) }, config: { groupPolicy: "open" }, queue: { "thread-comment:cmq": queuedItem({ content: QUOTED }) } });
  await q.until(() => q.threadItems()[0]?.state === "skipped", "the skip");
  assert.equal(q.threadItems()[0].reason, "no-mention");
  assert.equal(q.contexts.length, 0);
  assert.equal(q.api.count("comments/add"), 0);
});

test("M3 a hung thread call never holds the next cycle's DM: a DM posted during cycle 1's thread phase is answered in cycle 2 (555 FA3)", { skip }, async (t) => {
  const h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: { groupPolicy: "open" }, threadPhaseMs: 200,
    over: { "threads/getone": (call) => new Promise((_, reject) => call.signal?.addEventListener("abort", () => reject(call.signal.reason), { once: true })) },
  });
  await h.until(() => h.count("threads/getone") >= 1, "cycle 1's hung thread read");
  assert.equal(h.count("threads/get_unread"), 1, "still in cycle 1's thread phase");
  const dm = h.api.conversations[DM.id];
  dm.rows.push({ ...dmRow });
  dm.getone.last_obj_index = 0;
  // Every thread read hangs, so the one turn is the DM's: counted as it starts, not when its post lands (task-6 TK6).
  await h.until(() => h.contexts.length >= 1, "the DM's turn");
  assert.ok(h.count("threads/get_unread") < 3, `started in cycle 2, before a third thread list (${h.count("threads/get_unread")})`);
  await h.until(() => dmAnswered(h), "the DM answered");
});

test("WasMentioned asks the raw content, as the producer and the consumer do, never the cleaned text (task-6 TK4)", { skip }, async (t) => {
  // Cleaning rewrites the inner markup to "@[x" and leaves markup with the bot's id the raw text doesn't have.
  const odd = `[[x](comms-mention://1000004)](comms-mention://${BOT}) hello`;
  const plain = `${MENTION} hello`;
  const h = await start(t, {
    // The bot's own opening post: no turn of its own, so the two turns are the two comments'.
    threads: { [THREAD]: fresh({ creator: BOT, creator_name: "User A", comments: [comment(0, { content: odd }), comment(1, { id: "cm1", content: plain })] }) },
    config: { groupPolicy: "open", groups: { [CHANNEL_PEER]: { requireMention: false } } },
  });
  const of = (sid) => h.contexts.find((c) => c.MessageSid === sid);
  await h.until(() => of("cm0") && of("cm1"), "both comments' turns");
  assert.deepEqual([of("cm0").WasMentioned, of("cm1").WasMentioned], [false, true]);
  assert.deepEqual(h.contexts.map((c) => c.MessageSid), ["cm0", "cm1"]);
  // openclaw's gate is told the same at admission (inbound.js admissionVerdict; task-6b TL3), one ask a turn.
  assert.deepEqual(asked.ingress.map((m) => m.mentionFacts?.wasMentioned), [false, true], "start() clears the record");
  assert.match(of("cm0").BodyForAgent, /\[x\]\(comms-mention:\/\/1000001\)/, "the cleaned text the old rule read: markup with the bot's id");
});
