import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createCommsClient } from "../comms-api/client.js";
import { cleanAudience, droppedFrom, outboundAudience, replyAudience } from "../src/audience.js";
import { BOT, OWNER } from "./fake-comms.js";

// comms-plugin-576: who a thread post tells. A reply's audience comes from the trigger through the SDK's own rule, an
// outbound post's from the channel's defaults, else the thread's own, else its participants; each is cleaned the same
// way whatever it came from: whole-number ids only, never the bot, never a broadcast marker.

const item = (over = {}) => ({ kind: "thread", senderId: OWNER, recipients: [], groups: [], ...over });
/** The real rule, the SDK's getDefaultReplyRecipients, through a client that sends nothing. */
const realRule = () =>
  createCommsClient({ token: ["made", "up"].join("-"), workspaceId: 1000002, fetchImpl: async () => { throw new Error("no request in these tests"); } }).replyRule();
const sorted = (a) => ({ recipients: [...a.recipients].sort(), groups: [...a.groups].sort() });

test("N3 whatever the rule returns, the reply's audience is whole-number people, never the bot, never a marker, and the author", () => {
  const stub = () => ({ recipients: [BOT, "1000004", 1000004, "1000005", 2.5], groups: ["EVERYONE", "EVERYONE_IN_THREAD", "g1", "g1", 7], notifyAudience: "channel" });
  const got = replyAudience(item(), String(BOT), stub);
  assert.deepEqual(got, { recipients: [1000004, 1000005, OWNER], groups: ["g1"] }, "the author added; the rest cleaned");
  assert.ok(!("notifyAudience" in got), "the rule's broadcast is never carried on");
});

test("N3 a rule that answers nothing usable leaves the author alone; a non-numeric author is dropped like any other id", () => {
  assert.deepEqual(replyAudience(item(), String(BOT), () => undefined), { recipients: [OWNER], groups: [] });
  assert.deepEqual(replyAudience(item(), String(BOT), () => ({ recipients: "x", groups: null })), { recipients: [OWNER], groups: [] });
  assert.deepEqual(replyAudience(item({ senderId: "not-a-number" }), String(BOT), () => ({ recipients: [], groups: [] })), { recipients: [], groups: [] });
});

test("A2 an EVERYONE trigger is answered to its author alone, with the SDK's own rule", async () => {
  const rule = await realRule();
  assert.deepEqual(replyAudience(item({ groups: ["EVERYONE"] }), String(BOT), rule), { recipients: [OWNER], groups: [] });
  assert.deepEqual(replyAudience(item({ groups: ["EVERYONE_IN_THREAD"] }), String(BOT), rule), { recipients: [OWNER], groups: [] });
});

test("A2 a trigger to named people and a group is answered to them, the author too, and never the bot", async () => {
  const rule = await realRule();
  const got = replyAudience(item({ recipients: [1000004, BOT], groups: ["g1"] }), String(BOT), rule);
  assert.deepEqual(sorted(got), sorted({ recipients: [OWNER, 1000004], groups: ["g1"] }));
});

test("the trigger's lists are cleaned before the SDK's rule reads them: no number made from a string, no throw on a group (final-1 FA7, final-1b FB3)", async () => {
  const rule = await realRule();
  const got = replyAudience(item({ recipients: ["1e3", " 12 ", "0x10", [5], "1000004"], groups: [null, 5, {}, "g1"] }), String(BOT), rule);
  assert.deepEqual(sorted(got), sorted({ recipients: [OWNER, 1000004], groups: ["g1"] }));
});

test("cleanAudience: numbers only, no bot, no marker, no repeat; lists that aren't lists are empty", () => {
  assert.deepEqual(cleanAudience({ recipients: [1, "2", "2x", " 3", 2.5, null, BOT, String(BOT), 1, 0, -5, 2 ** 53], groups: ["a", "", 3, "EVERYONE", "EVERYONE_IN_THREAD", "a"] }, String(BOT)), { recipients: [1, 2], groups: ["a"] }, "a digit string is its number (spec Design 1)");
  assert.deepEqual(cleanAudience({ recipients: "1", groups: { 0: "a" } }, String(BOT)), { recipients: [], groups: [] });
  assert.deepEqual(cleanAudience(undefined, String(BOT)), { recipients: [], groups: [] });
});

test("641 G1 a group whose name only looks like a marker, by case or a space, is a named group and is kept", () => {
  assert.deepEqual(cleanAudience({ recipients: [OWNER], groups: ["everyone", " EVERYONE", "EVERYONE", "EVERYONE_IN_THREAD"] }, String(BOT)).groups, ["everyone", " EVERYONE"]);
});

test("641 D3 droppedFrom: whom the answer leaves out; nobody for the same names in another order, or an answer without lists", () => {
  const told = { recipients: [1, 2], groups: ["a"] };
  assert.equal(droppedFrom(told, { recipients: [2, 1], groups: ["a"] }), null, "another order");
  assert.equal(droppedFrom(told, {}), null, "no lists");
  assert.equal(droppedFrom(told, undefined), null, "no answer");
  assert.equal(droppedFrom(told, { recipients: null, groups: "a" }), null, "lists that aren't lists");
  assert.deepEqual(droppedFrom(told, { recipients: [2], groups: [] }), { recipients: [1], groups: ["a"] });
  assert.deepEqual(droppedFrom(told, { recipients: [1, 2], groups: [] }), { recipients: [], groups: ["a"] }, "a group alone");
  assert.equal(droppedFrom(told, { recipients: ["1", "2"], groups: ["a"] }), null, "the same ids as strings");
});

test("outboundAudience: the channel's default recipients first, and only its recipients", () => {
  const channel = { use_default_recipients: true, default_recipients: [1000004, BOT], default_groups: ["g1"] };
  const thread = { creator: OWNER, recipients: [1000005], groups: ["g2"], participants: [1000006] };
  assert.deepEqual(outboundAudience({ channel, thread }, String(BOT)), { recipients: [1000004], groups: [] }, "default_groups never read");
});

test("outboundAudience: defaults that are off, or name only the bot, give way to the thread's own audience", () => {
  const thread = { creator: OWNER, recipients: [1000005], groups: ["EVERYONE"], participants: [1000006] };
  const want = { recipients: [1000005, OWNER], groups: [] };
  assert.deepEqual(outboundAudience({ channel: { use_default_recipients: true, default_recipients: [BOT] }, thread }, String(BOT)), want, "defaults of only the bot");
  assert.deepEqual(outboundAudience({ channel: { use_default_recipients: false, default_recipients: [1000004] }, thread }, String(BOT)), want, "defaults off");
  for (const on of ["true", 1, {}]) {
    assert.deepEqual(outboundAudience({ channel: { use_default_recipients: on, default_recipients: [1000004] }, thread }, String(BOT)), want, `${JSON.stringify(on)} is not true (final-1 FA9)`);
  }
  assert.deepEqual(outboundAudience({ channel: null, thread }, String(BOT)), want, "no channel read");
  assert.deepEqual(outboundAudience({ channel: null, thread: { ...thread, groups: ["g2"] } }, String(BOT)), { recipients: [1000005, OWNER], groups: ["g2"] }, "a named group kept");
});

test("outboundAudience: a bot-made thread telling nobody goes to its participants; nobody at all is null", () => {
  assert.deepEqual(outboundAudience({ channel: null, thread: { creator: BOT, recipients: [], groups: [], participants: [BOT, 1000006] } }, String(BOT)), { recipients: [1000006], groups: [] });
  assert.deepEqual(outboundAudience({ channel: null, thread: { creator: BOT, recipients: [], groups: ["g1"], participants: [BOT, 1000006] } }, String(BOT)), { recipients: [1000006], groups: [] }, "participants carry no groups");
  assert.deepEqual(outboundAudience({ channel: null, thread: { creator: BOT, recipients: [], groups: ["g1"], participants: [BOT] } }, String(BOT)), null);
  assert.equal(outboundAudience({ channel: null, thread: null }, String(BOT)), null);
});
