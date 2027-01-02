// comms-plugin-757: what the email rule (comms-plugin-731) does while `workspace_users/get` fails or hangs. A message held for
// an hour writes one failure line per outage, a hanging lookup doesn't hold up the people the config lists, and a gap in the
// DM of somebody not known yet is reported once they are. The clock is the test's own; only the short wait for a lookup is real.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createBotSenders, HELD_ALERT_MS, LOOKUP_WAIT_MS, MISS_REFRESH_MS, UNSETTLED_RETRY_MS, USERS_TTL_MS } from "../src/bot-senders.js";
import { createDmReports } from "../src/dm-reports.js";
import { answerableTo } from "../src/dms.js";
import { PREFIX } from "../src/failure-line.js";
import { skip } from "./sdk-stubs.js";
import { BOT, DM, OWNER, STRANGER, dmWith, idOf, peerOf } from "./fake-comms.js";
import { MENTION, T0, THREAD, comment, fresh, start } from "./thread-harness.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const user = (id, email) => ({ id, full_name: `User ${id}`, email, user_type: "USER", is_agent: false, removed: false });
const ME = user(BOT, "bot@one.example");
const row = (obj_index, creator) => ({ id: idOf(100 + obj_index), obj_index, creator, creator_name: `User ${creator}`, posted_ts: T0 / 1000 - 5, content: `text ${obj_index}`, system_message: null, deleted: false });
const parsed = (lines) => lines.map((l) => JSON.parse(l.slice(PREFIX.length)));

// ------------------------------------------------------------------- the lookup alone

/** The lookup, answered by `s.answer()`: by default the users, or a 503 while `s.down`. */
function lookup({ waitMs = 10_000 } = {}) {
  const s = { users: [ME, user(5, "a@one.example")], down: false, asked: 0, logs: [], lines: [], t: T0 };
  s.answer = async () => { if (s.down) throw new Error("comms workspace_users/get: HTTP 503"); return s.users; };
  s.bots = createBotSenders({ client: { getWorkspaceUsers: () => { s.asked++; return s.answer(); } }, log: (m) => s.logs.push(m), now: () => s.t, env: {}, waitMs, failureSink: (l) => { s.lines.push(l); } });
  s.ask = (id) => s.bots.prime([id], undefined, { people: true });
  /** One poll that finds these messages of user 5 unread. */
  s.poll = async (...ids) => {
    await s.ask(5);
    if (s.bots.person(5) === undefined) for (const id of ids) s.bots.noteHeld({ id, senderId: 5, peerId: "conv:x" });
  };
  /** A lookup that answers only when the test says so. */
  s.hang = () => { let end; s.answer = () => new Promise((resolve, reject) => { end = { resolve, reject }; }); return { resolve: (v) => end.resolve(v), reject: (e) => end.reject(e) }; };
  return s;
}
const settled = () => new Promise((resolve) => setImmediate(resolve));

test("757 line: a message held for an hour writes one failure line, not before the hour, and none after it in the same outage", async () => {
  const s = lookup();
  s.down = true;
  for (; s.t < T0 + HOUR; s.t += MINUTE) await s.poll("m1", "m2");
  assert.deepEqual(s.lines, [], "not before the hour");
  for (; s.t < T0 + 5 * HOUR; s.t += MINUTE) await s.poll("m1", "m2");
  const lines = parsed(s.lines);
  assert.equal(lines.length, 1, "one per outage");
  const { fid: _fid, ...line } = lines[0];
  assert.deepEqual(line, { v: 1, at: new Date(T0 + HOUR).toISOString(), kind: "inbox", source: "comms-inbox-backlog", what: "backlog", class: "backlog", cause: "http-5xx", alerted: false });
});

test("757 line: a lookup that recovers writes nothing more, and the next outage counts its own hour", async () => {
  const s = lookup();
  s.down = true;
  for (; s.t <= T0 + HELD_ALERT_MS; s.t += MINUTE) await s.poll("m1");
  assert.equal(s.lines.length, 1);
  s.down = false;
  await s.poll("m1");
  assert.equal(s.bots.person(5)?.email, "a@one.example");
  assert.equal(s.lines.length, 1, "nothing on recovery");
  const again = s.t;
  s.down = true;
  s.users = [ME];
  const other = async () => { await s.ask(6); if (s.bots.person(6) === undefined) s.bots.noteHeld({ id: "m1", senderId: 6, peerId: "conv:y" }); };
  for (; s.t < again + HELD_ALERT_MS; s.t += MINUTE) await other();
  assert.equal(s.lines.length, 1, "the first outage's hour doesn't count");
  await other();
  assert.equal(s.lines.length, 2);
});

test("757 line: the hour is one message's own: a new one held after an older one went writes nothing", async () => {
  const s = lookup();
  s.down = true;
  for (; s.t < T0 + 59 * MINUTE; s.t += MINUTE) await s.poll("m1");
  for (; s.t < T0 + 100 * MINUTE; s.t += MINUTE) await s.poll("m2");
  assert.deepEqual(s.lines, []);
});

test("757 line: one the sink did not take is written again at the next poll", async () => {
  const lines = [];
  let broken = true;
  let t = T0;
  const bots = createBotSenders({ client: { getWorkspaceUsers: async () => { throw new Error("no"); } }, log: () => {}, now: () => t, env: {}, failureSink: (l) => { if (broken) throw new Error("EPIPE"); lines.push(l); } });
  const held = () => bots.noteHeld({ id: "m1", senderId: 5, peerId: "conv:x" });
  held();
  t += HELD_ALERT_MS;
  held();
  broken = false;
  held();
  held();
  assert.equal(lines.length, 1);
});

test("757 wait: a hanging lookup is waited for once, and briefly; whoever asks next doesn't wait, and no second one starts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = lookup({ waitMs: LOOKUP_WAIT_MS });
  s.hang();
  let done = false;
  const first = s.ask(5).then(() => { done = true; });
  t.mock.timers.tick(LOOKUP_WAIT_MS - 1);
  await settled();
  assert.equal(done, false, "a lookup that takes a moment is waited for");
  t.mock.timers.tick(1);
  await first;
  let next = 0;
  for (const id of [5, 6]) s.ask(id).then(() => { next++; });
  await settled();
  assert.equal(next, 2, "whoever asks next doesn't wait");
  assert.deepEqual([s.asked, s.bots.person(5)], [1, undefined]);
  assert.ok(LOOKUP_WAIT_MS <= 5_000);
});

test("757 wait: the 30 s to the next try count from the end of the one that failed", async () => {
  const s = lookup({ waitMs: 1 });
  const first = s.hang();
  await s.ask(5);
  s.t += 87_000; // the client's four tries of 20 s and its waits
  first.reject(new DOMException("comms workspace_users/get: no answer within 20000 ms", "TimeoutError"));
  await settled();
  s.t += UNSETTLED_RETRY_MS - 1;
  await s.ask(5);
  assert.equal(s.asked, 1);
  s.t += 1;
  await s.ask(5);
  assert.equal(s.asked, 2);
});

test("757 wait: the next hanging lookup is waited for again, briefly", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = lookup({ waitMs: 1_000 });
  const first = s.hang();
  const one = s.ask(5);
  t.mock.timers.tick(1_000);
  await one;
  first.reject(new Error("down"));
  await settled();
  s.t += UNSETTLED_RETRY_MS;
  let done = false;
  const two = s.ask(5).then(() => { done = true; });
  await settled();
  assert.deepEqual([s.asked, done], [2, false]);
  t.mock.timers.tick(1_000);
  await two;
});

test("757 wait: a lookup that answers in time leaves no timer behind to cut the next one's wait short", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = lookup({ waitMs: 1_000 });
  await s.ask(5);
  t.mock.timers.tick(999);
  s.hang();
  s.ask(6);
  t.mock.timers.tick(1); // 1 s since the first lookup began, 1 ms since this one did
  let done = false;
  const next = s.ask(7).then(() => { done = true; });
  await settled();
  assert.deepEqual([s.asked, done], [2, false], "the new lookup is still waited for");
  t.mock.timers.tick(1_000);
  await next;
});

test("757 wait: a lookup slower than the wait still settles everybody who asked, somebody Comms doesn't name too", async () => {
  const s = lookup({ waitMs: 1 });
  const slow = s.hang();
  await s.ask(5);
  await s.ask(6);
  slow.resolve(s.users);
  await settled();
  assert.deepEqual([s.bots.person(5)?.email, s.bots.person(6)], ["a@one.example", null]);
  await s.ask(6);
  assert.equal(s.asked, 1, "not asked again at every poll");
});

test("757 wait: without the email rule a lookup is waited for to its end, and asked again 10 minutes after its start", async () => {
  const s = lookup({ waitMs: 1 });
  const slow = s.hang();
  let done = false;
  const asking = s.bots.prime([5]).then(() => { done = true; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(done, false);
  s.t += 87_000;
  slow.reject(new Error("down"));
  await asking;
  s.t = T0 + MISS_REFRESH_MS - 1;
  await s.bots.prime([5]);
  assert.equal(s.asked, 1);
  s.t += 1;
  s.answer = async () => s.users;
  await s.bots.prime([5]);
  assert.equal(s.asked, 2);
});

// ------------------------------------------------------------------- the real monitor

const RULE = { dmPolicy: "open", allowFrom: ["*", String(OWNER)], groupPolicy: "open", allowEmailDomains: ["one.example"] };
const LOOKUP = "workspace_users/get";
/** No answer until the call is cut off, as a server that took the request and says nothing. */
const silence = ({ signal }) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); });

/** The failure lines written to process.stdout from now to the test's end. */
function stdoutLines(t) {
  const lines = [];
  const real = process.stdout.write;
  process.stdout.write = function (chunk, ...rest) {
    if (!String(chunk).startsWith(PREFIX)) return real.call(this, chunk, ...rest);
    lines.push(String(chunk));
    return true;
  };
  t.after(() => { process.stdout.write = real; });
  return lines;
}

for (const [where, unread, holds] of [
  ["a DM", { conversations: { [idOf(1)]: dmWith(STRANGER, [row(0, STRANGER)]) } }, /\bheld conv-msg/],
  ["a thread mention", { threads: { [THREAD]: fresh({ creator: OWNER, comments: [comment(0, { creator: STRANGER, creator_name: "User C", content: `${MENTION} hello` })] }) } }, /\bheld thread-comment/],
]) {
  test(`757 monitor: ${where} held for an hour writes one line; once the lookup works it is answered, and nothing more is written`, { skip }, async (t) => {
    const lines = stdoutLines(t);
    const s = await start(t, { ...unread, users: [ME, user(STRANGER, "c@one.example")], config: RULE, fail: { [LOOKUP]: true } });
    await s.until(() => s.logs.some((l) => holds.test(l)), "held");
    await s.cycles(2);
    assert.deepEqual(lines, []);
    s.clock.t += HELD_ALERT_MS;
    await s.until(() => lines.length > 0, "the line");
    s.clock.t += 10 * MINUTE;
    await s.cycles(3);
    assert.deepEqual(parsed(lines).map((l) => [l.source, l.cause, l.alerted]), [["comms-inbox-backlog", "http-5xx", false]]);
    s.api.fail = {};
    s.clock.t += UNSETTLED_RETRY_MS;
    await s.until(() => s.items().some((i) => i.state === "done" && i.senderId === STRANGER), "answered");
    await s.cycles(2);
    assert.deepEqual([lines.length, s.api.posts().filter((p) => p.conversation_id === DM.id)], [1, []]);
  });
}

test("757 monitor: a listed person's DM is answered while the lookup hangs for somebody else's", { skip }, async (t) => {
  const s = await start(t, {
    conversations: { [idOf(1)]: dmWith(STRANGER, [row(0, STRANGER)]), [DM.id]: dmWith(OWNER, [{ ...row(0, OWNER), id: idOf(200) }]) },
    users: [ME], config: RULE, over: { [LOOKUP]: silence }, lookupWaitMs: 50,
  });
  await s.until(() => s.items().some((i) => i.senderId === OWNER && i.state === "done"), "the listed person answered");
  assert.deepEqual([s.count(LOOKUP), s.clock.t], [1, T0], "the first lookup is still waited for by nobody");
  assert.equal(s.items().some((i) => i.senderId === STRANGER), false);
});

/** A DM of STRANGER's where only the bot has written, so nothing had Comms asked who they are; then a message is gone. */
async function gapWhileDown(t, email, config = {}) {
  const s = await start(t, { conversations: { [idOf(1)]: dmWith(STRANGER, [row(0, BOT)]) }, users: [ME, user(STRANGER, email)], config: { ...RULE, ...config }, fail: { [LOOKUP]: true } });
  await s.until(() => s.cursors.getCursor("conversations", peerOf(1)) === 0, "the first row passed");
  s.api.conversations[idOf(1)].rows.push(row(2, BOT));
  await s.until(() => s.cursors.getCursor("conversations", peerOf(1)) === 2, "the gap passed");
  s.gaps = () => s.api.posts().filter((p) => /\bgone, so the bot can't answer/.test(p.content));
  return s;
}

test("757 monitor: a gap in the DM of somebody not known yet is posted once the lookup works, once, to the ops target", { skip }, async (t) => {
  const s = await gapWhileDown(t, "c@one.example");
  await s.polls(3);
  assert.deepEqual(s.gaps(), []);
  s.api.fail = {};
  s.clock.t += UNSETTLED_RETRY_MS;
  await s.until(() => s.gaps().length > 0, "the gap's report");
  await s.polls(3);
  assert.deepEqual(s.gaps().map((p) => p.conversation_id), [DM.id]);
  assert.match(s.gaps()[0].content, new RegExp(`1 Comms message from the DM with User ${STRANGER} is gone`));
});

test("757 monitor: a gap kept for somebody who turns out to be let in by nothing is not posted", { skip }, async (t) => {
  const s = await gapWhileDown(t, "c@evil.example");
  s.api.fail = {};
  s.clock.t += UNSETTLED_RETRY_MS;
  const asked = s.count(LOOKUP);
  await s.until(() => s.count(LOOKUP) > asked, "asked again");
  await s.polls(3);
  assert.deepEqual([s.gaps(), s.count(LOOKUP)], [[], asked + 1], "and Comms isn't asked about them again");
});

test("757 reports: a report about somebody known starts no lookup of its own while the last one hung, so the poll goes on", async () => {
  const s = lookup({ waitMs: 1 });
  await s.ask(5);
  s.t += USERS_TTL_MS; // the list is old, and asking again hangs
  const tried = s.t;
  const slow = s.hang();
  await s.ask(5);
  s.t += 87_000;
  slow.reject(new Error("down"));
  await settled();
  s.t = tried + MISS_REFRESH_MS; // 10 minutes from its start, not yet from its end
  const texts = [];
  const reports = createDmReports({ alert: async (text) => { texts.push(text); }, owners: answerableTo({ allowEmailDomains: ["one.example"] }, s.bots), botSenders: s.bots, defaultTo: null, log: () => {}, now: () => s.t });
  reports.report({ kind: "stall", peer: "p", other: 5 });
  await settled();
  assert.equal(s.asked, 2, "no lookup started by the report");
  assert.match(texts[0] ?? "", /Comms says User 5 has newer messages/);
});

test("757 reports: a gap in the DM of a bot the config lists is not kept: nobody ever looks that bot up", async () => {
  let asks = 0;
  const reports = createDmReports({
    alert: async () => assert.fail("posted"), owners: { has: () => { asks++; return undefined; }, prime: async () => {} },
    botSenders: { isBot: () => true, prime: async () => {}, nameOf: async () => "x" }, defaultTo: null, log: () => {},
  });
  await reports.report({ kind: "gap", peer: "p", other: 8, from: 1, to: 1 });
  await reports.retryGaps();
  assert.equal(asks, 1);
});

test("757 alert: the owner's alert about a message given up says who isn't known, and not that the message still waits", { skip }, async (t) => {
  const item = {
    id: `conv-msg:${idOf(100)}`, kind: "conv", peerId: `conv:${peerOf(1)}`, conversationId: peerOf(1), messageId: idOf(100), objIndex: 0, senderId: STRANGER, senderName: "User C",
    content: "text 0", attachmentCount: 0, postedTs: T0 / 1000 - 5, firstSightBacklog: false, state: "queued", attempts: 5, nextAttemptAt: 0, enqueuedAt: T0 - 1000,
  };
  stdoutLines(t); // the dead letter's own line
  const s = await start(t, { conversations: { [idOf(1)]: dmWith(STRANGER, [row(0, STRANGER)]) }, users: [ME], config: RULE, queue: { [item.id]: item }, fail: { [LOOKUP]: true } });
  await s.until(() => s.deadLetters().length === 1, "the alert");
  assert.match(s.deadLetters()[0].content, new RegExp(`Comms has not said who user ${STRANGER} is$`));
});
