// comms-plugin-778: a guest's message starts no turn, and so no job or skill, wherever the email rule holds (contract
// comms-channel 1.5 §3). The rule (src/access.js), what openclaw's gate is told (src/dms.js), and the real monitor from
// the poll on, in DMs and in channel threads, with openclaw stubbed. Each guest here has an email on an allowed domain,
// so only their user type keeps them out; one in the log's test has none.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { judge, whyNot } from "../src/access.js";
import { gateSection } from "../src/dms.js";
import { skip } from "./sdk-stubs.js";
import { BOT, OWNER, STRANGER, dmWith, idOf, peerOf } from "./fake-comms.js";
import { MENTION, T0, THREAD, comment, fresh, start } from "./thread-harness.js";

const DOMAINS = ["one.example"];
const user = (id, user_type, over = {}) => ({ id, full_name: `User ${id}`, email: `u${id}@one.example`, user_type, is_agent: false, removed: false, ...over });
const ME = user(BOT, "ADMIN");
const RULE = { dmPolicy: "open", allowFrom: ["*", String(OWNER)], groupPolicy: "open", allowEmailDomains: DOMAINS };
const WHY = `from ${STRANGER}: they are a guest in Comms`;

test("778 rule: by email a member is let in, and a guest, or somebody of no type or one we don't know, is not", () => {
  const may = (user_type) => judge(user(1, user_type), { listed: false, domains: DOMAINS });
  assert.deepEqual(["USER", "ADMIN", "GUEST", undefined, null, "", "OTHER"].map(may), [true, true, false, false, false, false, false]);
});

test("778 rule: a guest listed by id is kept out; a listed person of no known type is let in", () => {
  const may = (user_type) => judge(user(1, user_type), { listed: true, domains: DOMAINS });
  assert.deepEqual(["GUEST", "USER", undefined].map(may), [false, true, true]);
});

test("778 why: the log's reason tells a guest, and a row with no type, from an email on another domain", () => {
  for (const email of ["a@one.example", undefined]) assert.equal(whyNot(user(1, "GUEST", { email })), "they are a guest in Comms");
  assert.equal(whyNot(user(1, undefined)), "not in allowFrom, and Comms doesn't say they are a member");
  assert.equal(whyNot(user(1, "USER")), "not in allowFrom, and their email is not on an allowed domain");
});

test("778 gate: openclaw, which decides who may use text commands, isn't told a guest may, listed or not", () => {
  const section = { ...RULE, allowFrom: ["*", 7], groupAllowFrom: [8] };
  const told = (isGroup, senderId, user_type) => gateSection(section, { isGroup, senderId, person: user(senderId, user_type) });
  assert.deepEqual([told(false, 5, "GUEST").allowFrom, told(false, 7, "GUEST").allowFrom, told(false, 5, "USER").allowFrom], [["7"], [], ["7", "5"]]);
  assert.deepEqual([told(true, 5, "GUEST").groupAllowFrom, told(true, 8, "GUEST").groupAllowFrom, told(true, 5, "USER").groupAllowFrom], [["7", "8"], ["7"], ["7", "8", "5"]]);
});

// ------------------------------------------------------------------- the monitor

const row = { id: idOf(100), obj_index: 0, creator: STRANGER, creator_name: "User C", posted_ts: T0 / 1000 - 5, content: "run the weekly job", system_message: null, deleted: false };
const mention = comment(0, { creator: STRANGER, creator_name: "User C", content: `${MENTION} run the weekly job` });
/** Each place STRANGER can write to the bot in: what is unread there, the cursor, and the item a restart left queued. */
const PLACES = [
  ["a DM", { conversations: { [idOf(1)]: dmWith(STRANGER, [row]) } }, (s) => s.cursors.getCursor("conversations", peerOf(1)), "admission:not-in-allowFrom", {
    id: `conv-msg:${idOf(100)}`, kind: "conv", peerId: `conv:${peerOf(1)}`, conversationId: peerOf(1), messageId: idOf(100), content: row.content,
  }],
  ["a thread", { threads: { [THREAD]: fresh({ creator: OWNER, comments: [mention] }) } }, (s) => s.cursor(), "admission:not-allowed", {
    id: "thread-comment:cm0", kind: "thread", peerId: `thread:${peerOf(1)}`, threadId: peerOf(1), channelId: peerOf(901), messageId: "cm0", content: mention.content, recipients: [], groups: [],
  }],
];
const monitored = (t, unread, user_type, { config = {}, ...rest } = {}) => start(t, { ...structuredClone(unread), users: [ME, user(STRANGER, user_type)], config: { ...RULE, ...config }, ...rest });
/** No turn ran, and nothing was posted or reacted to; a skip takes off the hourglass the message may have had. */
function silent(s) {
  assert.deepEqual(s.contexts.map((c) => c.RawBody), [], "a turn ran");
  assert.deepEqual([s.api.posts(), s.api.commentAdds(), s.api.reactions().filter(([verb]) => verb === "add")], [[], [], []]);
}

for (const [where, unread, cursor, reason, item] of PLACES) {
  test(`778 monitor: in ${where} a guest's message starts no turn and gets no word, listed by id or not; the log says why`, { skip }, async (t) => {
    for (const allowFrom of [RULE.allowFrom, ["*", String(OWNER), String(STRANGER)]]) {
      const s = await monitored(t, unread, "GUEST", { config: { allowFrom } });
      await s.until(() => cursor(s) === 0 || s.contexts.length, "the message passed, or a turn");
      await s.cycles(2);
      await s.idle();
      silent(s);
      assert.deepEqual(s.items(), []);
      assert.ok(s.logs.some((l) => l.endsWith(WHY)), s.logs.join("\n"));
      s.stop();
    }
  });

  test(`778 monitor: in ${where} a member's message starts a turn`, { skip }, async (t) => {
    const s = await monitored(t, unread, "USER");
    await s.until(() => s.items().some((i) => i.state === "done"), "answered");
    assert.equal(s.contexts.length, 1);
  });

  test(`778 claim: a guest's message that a restart left queued in ${where} is skipped, and the log says why`, { skip }, async (t) => {
    const queued = { objIndex: 0, senderId: STRANGER, senderName: "User C", attachmentCount: 0, postedTs: T0 / 1000 - 5, firstSightBacklog: false, state: "queued", attempts: 0, nextAttemptAt: 0, enqueuedAt: T0 - 1000, ...item };
    const s = await monitored(t, unread, "GUEST", { queue: { [item.id]: queued } });
    await s.until(() => s.contexts.length || s.items()[0]?.state === "skipped", "skipped, or a turn");
    silent(s);
    assert.equal(s.items()[0].reason, reason);
    assert.ok(s.logs.some((l) => l.includes(`${reason} (they are a guest in Comms)`)), s.logs.join("\n"));
  });
}
