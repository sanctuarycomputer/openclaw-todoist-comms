import "./no-network.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseTarget,
  resolveOutboundTarget,
  cleanCommsMarkup,
  buildTranscript,
  stripPreHeaderNarration,
  isBareCronFailureAlert,
  fastAckDecision,
  isIncompleteTurnFallback,
  stripIncompleteTurnFallback,
  turnDeliveryVerdict,
  classifyConversation,
  shouldRespondToConversation,
  shouldRespondToThread,
  isSelfAuthored,
  contentMentionsBot,
  newInboundItems,
  advanceCursor,
  firstSightCursor,
  routingPeer,
} from "../src/routing.js";
import { isCronMetaRecap } from "../src/recap-rule.js";

const BOT = 634870; // Stacksbot

test("classifyConversation: 2 participants is a 1:1 DM, more is a group", () => {
  assert.equal(classifyConversation(2), "dm");
  assert.equal(classifyConversation(3), "groupdm");
  assert.equal(classifyConversation(8), "groupdm");
});

test("1:1 DM responds regardless of mention; group DM only on mention", () => {
  assert.equal(shouldRespondToConversation({ kind: "dm", directMention: false }), true);
  assert.equal(shouldRespondToConversation({ kind: "groupdm", directMention: false }), false);
  assert.equal(shouldRespondToConversation({ kind: "groupdm", directMention: true }), true);
});

test("thread responds only when directly mentioned", () => {
  assert.equal(shouldRespondToThread({ directMention: false }), false);
  assert.equal(shouldRespondToThread({ directMention: true }), true);
});

test("self-loop guard: Stacksbot's own posts are ignored", () => {
  assert.equal(isSelfAuthored(634870, BOT), true);
  assert.equal(isSelfAuthored("634870", BOT), true);
  assert.equal(isSelfAuthored(427360, BOT), false);
});

const PEER = "01a26df1bf15742eb486521d76ee92f7";

test("targets: conv: or dm: and a peer, with or without todoist-comms:, is a conversation", () => {
  for (const to of [`conv:${PEER}`, `dm:${PEER}`, `todoist-comms:conv:${PEER}`, `todoist-comms:dm:${PEER}`, ` conv:${PEER}\n`]) {
    assert.deepEqual(parseTarget(to), { kind: "conv", id: PEER }, to);
  }
});

test("targets: a thread target is its peer, with or without the channel's name (contract comms-channel 1.1 §6)", () => {
  for (const to of [`thread:${PEER}`, `todoist-comms:thread:${PEER}`, ` thread:${PEER} `]) {
    assert.deepEqual(parseTarget(to), { kind: "thread", id: PEER }, to);
  }
  for (const to of ["thread:7882650", "thread:", `thread:${PEER.slice(1)}`, `thread:${PEER.toUpperCase()}`, `thread:${PEER}0`]) {
    assert.throws(() => parseTarget(to), /invalid target/, to);
  }
});

test("B7 dm:<peer> stays a DM target: openclaw sends DM deliveries to OriginatingTo, which is dm:<peer> (src/inbound.js; durable-delivery)", () => {
  for (const to of [`dm:${PEER}`, `todoist-comms:dm:${PEER}`]) assert.deepEqual(parseTarget(to), { kind: "conv", id: PEER }, to);
});

test("targets: only a 32-character lowercase hex peer is one", () => {
  const bad = [
    "conv:ChyCUp9UYyV81RghCT4za", // the API's own id: openclaw would lowercase it
    `conv:${PEER.toUpperCase()}`, "1349360", "conv:1349360", `conv:${PEER}0`, `conv:${PEER.slice(1)}`, `conversation:${PEER}`,
    PEER, "", "conv:", "user:1", `twist:conv:${PEER}`, `todoist-comms:todoist-comms:conv:${PEER}`, `conv:todoist-comms:${PEER}`, `Conv:${PEER}`, `conv: ${PEER}`, `xconv:${PEER}`, `conv:${PEER}\nconv:1`,
    undefined, null,
  ];
  for (const to of bad) assert.throws(() => parseTarget(to), /invalid target/, String(to));
});

test("buildTranscript excludes the trigger and keeps the other items in order", () => {
  const items = [
    { id: 1, creator_name: "Hugh", content: "https://github.com/org/repo" },
    { id: 2, creator_name: "Hugh", content: "need creds, how?" },
  ];
  // trigger = the latest (id 2) → transcript carries the earlier link message
  assert.deepEqual(buildTranscript(items, 2), [{ name: "Hugh", content: "https://github.com/org/repo" }]);
  // single message (only the trigger) → empty transcript
  assert.deepEqual(buildTranscript([{ id: 2, creator_name: "Hugh", content: "x" }], 2), []);
  // respects the limit (last N excluding trigger)
  const many = Array.from({ length: 20 }, (_, i) => ({ id: i, creator_name: "U", content: String(i) }));
  assert.equal(buildTranscript(many, 19, 5).length, 5);
  assert.deepEqual(buildTranscript(undefined, 1), []);
});

test("buildTranscript leaves out system rows and deleted ones, and counts its limit without them", () => {
  const row = (id, over = {}) => ({ id, obj_index: id, creator_name: "U", content: String(id), system_message: null, deleted: false, ...over });
  const rows = [row(4, { deleted: true }), row(3, { system_message: { type: "x" } }), row(2), row(1), row(0)];
  assert.deepEqual(buildTranscript(rows, 9, 2).map((t) => t.content), ["1", "2"]);
});

test("stripPreHeaderNarration drops leaked run narration before a report header", () => {
  const header = "# Observations Digest Job via [Stacksbot](https://app.notion.com/p/390131fea2c7811c9557cda134dccd30)";
  const body = `${header}\n\n*last 24h*\n\n- item one`;

  // Leaked preamble before the header is dropped; report survives intact.
  const leaked = `I now have the observations data. Let me compose the digest.\n\nBased on the query results, I have 20 observations.\n\n${body}`;
  assert.equal(stripPreHeaderNarration(leaked), body);

  // Header already first → untouched.
  assert.equal(stripPreHeaderNarration(body), body);

  // No report header at all (ordinary conversational reply) → untouched.
  const chat = "Sounds good — I'll get that vetting run started now.";
  assert.equal(stripPreHeaderNarration(chat), chat);

  // Header inside a fenced code block does not count as a report header.
  const quoted = "Here's what the report format looks like:\n```\n# Recall Skill via [Stacksbot](https://x)\n```\ndone";
  assert.equal(stripPreHeaderNarration(quoted), quoted);

  // Only whitespace before the header → normalized to header-first.
  assert.equal(stripPreHeaderNarration(`\n\n${body}`), body);

  // Empty/nullish input passes through.
  assert.equal(stripPreHeaderNarration(""), "");
});

test("stripPreHeaderNarration fence tracking: mismatched closers and indented pseudo-fences", () => {
  const header = "# Recall Skill via [Stacksbot](https://x)";

  // A ~~~ line inside a backtick fence does NOT close it (CommonMark: closers must
  // match the opening character) — the header stays quoted, nothing is stripped.
  const tildeInside = "look at this format:\n```\n~~~\n" + header + "\n```\ndone";
  assert.equal(stripPreHeaderNarration(tildeInside), tildeInside);

  // An indented (≥4 spaces) ``` line is content, not a fence delimiter — it must
  // not close the surrounding fence and expose the quoted header.
  const indentedInside = "before\n```\n    ```\n" + header + "\n```\nafter";
  assert.equal(stripPreHeaderNarration(indentedInside), indentedInside);

  // A properly closed fence followed by a real header outside it still strips.
  const closedThenHeader = "narration\n```\nquoted stuff\n```\n" + header + "\n\nbody";
  assert.equal(stripPreHeaderNarration(closedThenHeader), `${header}\n\nbody`);
});

// The ack is a promise that a turn is coming, so it must never outrun what we'll answer.
// Without the horizon check, a resumed container after a >24h outage acks hundreds of items
// the consumer then condemns as stale — sequential reaction calls stalling the poll, and a
// ⏳ on every one of them.
test("fastAckDecision acknowledges only what the bot will actually answer", () => {
  const HORIZON = 24 * 3600 * 1000;
  const NOW = 1_785_900_000_000;
  const SEC = NOW / 1000;
  const decide = (over) => fastAckDecision(
    { kind: "thread", content: `[Bot](comms-mention://${BOT}) hi`, postedTs: SEC - 60, firstSightBacklog: false, ...over },
    { botUserId: BOT, nowMs: NOW, replayHorizonMs: HORIZON },
  );
  assert.equal(decide({}), "ack");                                     // fresh thread mention
  assert.equal(decide({ kind: "thread-post" }), "ack");                // a thread's opening post
  assert.equal(decide({ kind: "conv" }), "ack");                       // mention in any conversation
  assert.equal(decide({ postedTs: SEC - 25 * 3600 }), "none");         // past the replay horizon
  assert.equal(decide({ firstSightBacklog: true }), "none");           // never answered
  assert.equal(decide({ content: "just chatter" }), "none");           // threads are mention-only
  assert.equal(decide({ kind: "conv", content: "any news?" }), "peer-kind"); // 1:1 DM? must classify
  // A stale DM message must not even reach the (network) classification.
  assert.equal(decide({ kind: "conv", content: "any news?", postedTs: SEC - 25 * 3600 }), "none");
  assert.equal(decide({ postedTs: undefined }), "none");               // no timestamp reads as ancient
  // The ⏳ asks the one mention rule (task-6c TM1): never for a lookalike the agent won't be told is a mention.
  const me = `[Bot](comms-mention://${BOT})`;
  for (const content of [`> ${me} said`, `see \`${me}\``, `\`\`\`\n${me}\n\`\`\``, `[Bot](comms-mention://${BOT}5) hi`, `\\${me}`, `comms-mention://${BOT}`]) {
    assert.equal(decide({ content }), "none", content);
  }
  assert.equal(decide({ content: `> quoted\n${me} hi` }), "ack", "a mention after a quoted line");
});

// Delivered live as if it were the answer, which recorded the item `done` — a transient
// platform flake ate a user's request with no retry. The three emission sites in openclaw
// 2026.6.11 produce two standalone variants plus one that TRAILS real tool output.
const FALLBACK_SIDE_EFFECTS = "⚠️ Agent couldn't generate a response. Note: some tool actions may have already been executed — please verify before retrying.";
const FALLBACK_RETRY = "⚠️ Agent couldn't generate a response. Please try again.";

test("isIncompleteTurnFallback matches openclaw's placeholder line in every emitted form", () => {
  assert.equal(isIncompleteTurnFallback(FALLBACK_SIDE_EFFECTS), true);
  assert.equal(isIncompleteTurnFallback(FALLBACK_RETRY), true);
  assert.equal(isIncompleteTurnFallback("  ⚠️ Agent couldn't generate a response. Something new here."), true);
  assert.equal(isIncompleteTurnFallback("⚠ Agent couldn't generate a response. Please try again."), true); // no variation selector
  assert.equal(isIncompleteTurnFallback("⚠️ agent COULDN'T generate a response."), true);                  // openclaw's detector is /i
  assert.equal(isIncompleteTurnFallback("⚠️ Agent couldn’t generate a response."), true);                  // typographic apostrophe
});

// 693: recorded from openclaw 2026.12.17 (MISSING_REPLY_NOTICE_TEXT and MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT).
const NOTICE_1217 = "No answer was returned. Ask again if you still need one.";
const NOTICE_1217_SIDE_EFFECTS = `${NOTICE_1217} Note: some tool actions may have already been executed — please verify before retrying.`;

test("693: openclaw 2026.12.17's no-answer text is a placeholder, with and without its note", () => {
  assert.equal(isIncompleteTurnFallback(NOTICE_1217), true);
  assert.equal(isIncompleteTurnFallback(NOTICE_1217_SIDE_EFFECTS), true);
  assert.equal(isIncompleteTurnFallback(`  ${NOTICE_1217}\r`), true);
});

test("693: an answer that only uses those words is still posted, whole", () => {
  for (const real of [
    "No answer was returned.",
    "No answer was returned. The API timed out twice.",
    `${NOTICE_1217} I can also look it up.`,
    `${NOTICE_1217_SIDE_EFFECTS} I checked: none were.`,
    `openclaw said: ${NOTICE_1217}`,
    `> ${NOTICE_1217}`,
    NOTICE_1217.toLowerCase(),
    NOTICE_1217.slice(0, -1),
    NOTICE_1217.replaceAll(".", "!"),
    NOTICE_1217.replace(". ", ".  "),
    NOTICE_1217_SIDE_EFFECTS.replace(" Note:", " I looked again. Note:"),
    NOTICE_1217_SIDE_EFFECTS.slice(NOTICE_1217.length + 1), // the note alone
    NOTICE_1217_SIDE_EFFECTS.toLowerCase(),
    NOTICE_1217_SIDE_EFFECTS.replace(" Note:", "  Note:"),
    NOTICE_1217_SIDE_EFFECTS.slice(0, -1),
    NOTICE_1217_SIDE_EFFECTS.replace("—", "-"),
    `**${NOTICE_1217}**`,
    `**${NOTICE_1217_SIDE_EFFECTS}**`,
  ]) {
    assert.equal(isIncompleteTurnFallback(real), false, real);
    assert.deepEqual(stripIncompleteTurnFallback(real), { body: real, hadFallback: false });
  }
});

test("693: 2026.12.17's notice after real tool output is dropped and the output kept", () => {
  const output = "Found 3 open tasks:\n\n- Ship the queue\n- Fix the cursor";
  for (const notice of [NOTICE_1217, NOTICE_1217_SIDE_EFFECTS]) {
    assert.deepEqual(stripIncompleteTurnFallback(`${output}\n\n${notice}`), { body: output, hadFallback: true });
    assert.deepEqual(stripIncompleteTurnFallback(notice), { body: "", hadFallback: true });
  }
});

test("isIncompleteTurnFallback leaves real replies alone", () => {
  assert.equal(isIncompleteTurnFallback("Sure — the Q3 number is 41%."), false);
  assert.equal(isIncompleteTurnFallback("⚠️ I couldn't find that thread — can you link it?"), false);
  assert.equal(isIncompleteTurnFallback("The gateway said: ⚠️ Agent couldn't generate a response."), false); // not line-leading
  assert.equal(isIncompleteTurnFallback(""), false);
  assert.equal(isIncompleteTurnFallback(undefined), false);
});

// openclaw's third site is `terminalToolPresentation.concat("\n\n", placeholder)` — real tool
// output with the placeholder bolted on. Suppressing the whole payload there would throw away
// work the human is owed; delivering it verbatim posts the scary warning under a real answer.
test("stripIncompleteTurnFallback keeps real content and drops only the placeholder line", () => {
  const presentation = "Ran `notion.query` and found 3 open tasks:\n\n- Ship the queue\n- Fix the cursor";
  const mixed = presentation.concat("\n\n", FALLBACK_RETRY);
  assert.deepEqual(stripIncompleteTurnFallback(mixed), { body: presentation, hadFallback: true });

  // Placeholder-only payloads leave nothing behind — that's what marks the turn unanswered.
  assert.deepEqual(stripIncompleteTurnFallback(FALLBACK_SIDE_EFFECTS), { body: "", hadFallback: true });
  assert.deepEqual(stripIncompleteTurnFallback(`\n${FALLBACK_RETRY}\n`), { body: "", hadFallback: true });

  // Untouched (and returned byte-identical) when there is no placeholder at all.
  const real = "Here's the Q3 number: 41%.\n\nWant the breakdown?";
  assert.deepEqual(stripIncompleteTurnFallback(real), { body: real, hadFallback: false });
  assert.deepEqual(stripIncompleteTurnFallback(""), { body: "", hadFallback: false });
  assert.deepEqual(stripIncompleteTurnFallback(undefined), { body: "", hadFallback: false });
});

test("turnDeliveryVerdict retries only when the turn delivered NOTHING", () => {
  const fallback = { suppressed: "incomplete-turn" };
  assert.deepEqual(turnDeliveryVerdict([fallback]), { delivered: false, retry: "incomplete-turn" });
  // A post that threw is a LOST real message — the more serious reason, so it wins.
  assert.deepEqual(turnDeliveryVerdict([{ failed: true }]), { delivered: false, retry: "delivery-failed" });
  assert.deepEqual(turnDeliveryVerdict([fallback, { failed: true }]), { delivered: false, retry: "delivery-failed" });
  // Anything actually delivered: no retry, or the human gets the answer twice.
  assert.deepEqual(turnDeliveryVerdict([{ delivered: true }, fallback]), { delivered: true, retry: null });
  assert.deepEqual(turnDeliveryVerdict([{ delivered: true }, { failed: true }]), { delivered: true, retry: null });
  assert.deepEqual(turnDeliveryVerdict([{ delivered: true }]), { delivered: true, retry: null });
  // A deliberately suppressed bare cron alert IS the intended outcome, not a failed turn.
  assert.deepEqual(turnDeliveryVerdict([{ suppressed: "cron-alert" }]), { delivered: true, retry: null });
  // No payloads at all (e.g. an empty reply) is not this failure mode — unchanged behavior.
  assert.deepEqual(turnDeliveryVerdict([]), { delivered: false, retry: null });
  assert.deepEqual(turnDeliveryVerdict(undefined), { delivered: false, retry: null });
});

test("isBareCronFailureAlert: quoted-alert replies and oversized messages are NOT suppressed", () => {
  // An agent reply that OPENS by quoting the alert verbatim, then explains —
  // structured (blank line) content must never be swallowed.
  const quotedReply =
    '⚠️ Cron job "notion:3ac1" failed: exec error — here is what happened and how I fixed it:\n\n1. The filter file was malformed\n2. Re-ran with the corrected body';
  assert.equal(isBareCronFailureAlert(quotedReply), false);

  // Oversized "alert" (way past any real gateway alert) fails open → posts.
  const huge = '⚠️ Cron job "x" failed: ' + "e".repeat(700);
  assert.equal(isBareCronFailureAlert(huge), false);

  // A genuine bare alert with a short multiline error (no blank line) still matches.
  assert.equal(isBareCronFailureAlert('⚠️ Cron job "x" failed: line one\nline two'), true);
});

test("isBareCronFailureAlert matches the gateway's bare cron alert and nothing else", () => {
  // The redundant bare alert observed in the thread (duplicates the reconciler's
  // formatted Job Failure Alert ~13 min later).
  assert.equal(
    isBareCronFailureAlert('⚠️ Cron job "notion:3ac131fea2c7812f92e1fdc1f7b5de02" failed: ⚠️ 🛠️ Exec failed: `ntn api …`'),
    true,
  );
  assert.equal(isBareCronFailureAlert('⚠️ Cron job "stacksbot-resync" failed: boom'), true);
  // The reconciler's formatted alert opens with the report header — never matched.
  assert.equal(
    isBareCronFailureAlert('# Job Failure Alert via [Stacksbot](https://x)\n\n⚠️ Job **"Observe: Twist"** failed — …'),
    false,
  );
  // Auto-disable notices and conversational mentions pass through.
  assert.equal(isBareCronFailureAlert('⚠️ Cron job "x" has been auto-disabled after 5 consecutive schedule errors.'), false);
  assert.equal(isBareCronFailureAlert('fyi: ⚠️ Cron job "x" failed: y'), false);
  assert.equal(isBareCronFailureAlert(""), false);
});

test("buildTranscript keeps the NEWEST items in chronological order given a descending fetch", () => {
  // comments/get and conversation_messages/get return DESCENDING (newest first)
  // when called without from_obj_index — exactly how buildContext fetches. The
  // transcript must still carry the newest window, oldest→newest.
  const descending = Array.from({ length: 30 }, (_, i) => ({
    id: 30 - i,
    obj_index: 30 - i,
    creator_name: "U",
    content: `msg ${30 - i}`,
  }));
  // trigger = the newest (id 30); the message posted just before it (id 29) MUST survive
  const transcript = buildTranscript(descending, 30, 15);
  assert.equal(transcript.length, 15);
  assert.deepEqual(
    transcript.map((t) => t.content),
    Array.from({ length: 15 }, (_, i) => `msg ${15 + i}`), // 15..29, chronological
  );
});

test("cleanCommsMarkup rewrites mention markup to @Name", () => {
  assert.equal(
    cleanCommsMarkup("hey [Stacksbot](comms-mention://634870) vet [Acme](comms-group-mention://9)"),
    "hey @Stacksbot vet @Acme",
  );
  assert.equal(cleanCommsMarkup("plain text"), "plain text");
  assert.equal(cleanCommsMarkup(""), "");
});

test("765: cleanCommsMarkup takes a name from its first [ to its first ], and leaves all else as written", () => {
  for (const [text, cleaned] of [
    ["see [1] and [Al](comms-mention://5)", "see [1] and @Al"],
    ["[draft [Al](comms-mention://5)", "@draft [Al"],
    ["[Al\nice](comms-mention://5)", "@Al\nice"],
    ["[$1 $&](comms-mention://5)", "@$1 $&"],
    ["[Al](comms-mention://5", "[Al](comms-mention://5"],
    ["[doc](https://example.com)", "[doc](https://example.com)"],
    ["[Al](comms-mention://x)", "[Al](comms-mention://x)"],
    ["[Al](comms-mention://)", "[Al](comms-mention://)"],
    ["[Al](COMMS-MENTION://5)", "[Al](COMMS-MENTION://5)"],
    ["[Al]( comms-mention://5)", "[Al]( comms-mention://5)"],
    ["[Al](comms-mention://5 )", "[Al](comms-mention://5 )"],
    ["[Al\\]ice](comms-mention://5)", "[Al\\]ice](comms-mention://5)"],
    ["[](comms-mention://5)", "[](comms-mention://5)"],
    ["[[[", "[[["],
    [undefined, ""],
    [null, ""],
  ]) assert.equal(cleanCommsMarkup(text), cleaned, String(text));
});

test("765: cleanCommsMarkup is quick on a long run of [", () => {
  const run = "[".repeat(80_000); // many seconds when each [ is tried on its own, about 1 ms when read once
  for (const [what, text, cleaned] of [
    ["never closed", run, run],
    ["closed, with no mention", `${run}]`, `${run}]`],
    ["a mention's name", `[${run}](comms-mention://5)`, `@${run}`],
  ]) {
    const start = performance.now();
    const got = cleanCommsMarkup(text);
    const ms = performance.now() - start;
    assert.ok(got === cleaned, `${what}: the text came out wrong`); // not equal(), which would print all of it
    assert.ok(ms < 400, `${what}: took ${Math.round(ms)} ms, over the 400 ms bound`);
  }
});

test("content mention backstop matches comms-mention markup", () => {
  assert.equal(contentMentionsBot("hey [Stacksbot](comms-mention://634870) help", BOT), true);
  assert.equal(contentMentionsBot("hey [Hugh](comms-mention://427360)", BOT), false);
  assert.equal(contentMentionsBot("", BOT), false);
});

test("a recap naming a Comms thread target is a recap, as one naming a DM is (final-1b FB1)", () => {
  const peer = "a19b2f3a7c4d7e8fa1b2c3d4e5f60718";
  for (const to of [`thread:${peer}`, `todoist-comms:thread:${peer}`, `conv:${peer}`]) {
    assert.equal(isCronMetaRecap(`Digest posted to ${to}.`), true, to);
  }
  assert.equal(isCronMetaRecap(`Digest posted to thread:${peer.slice(1)}.`), false, "not a peer: no evidence");
});

test("M1 a mention is whole markup with the bot's exact id, outside quotes, code and escapes (comms-plugin-576; 555 TE6, FA2)", () => {
  const me = `[User A](comms-mention://${BOT})`;
  const not = [
    [`hey [User D](comms-mention://${BOT}5) look`, "a longer id that starts with the bot's"],
    [`hey [User D](comms-mention://5${BOT}) look`, "a longer id that ends with the bot's"],
    [`> ${me} said this`, "a quoted line"],
    [`   > ${me} said this`, "a quoted line, indented"],
    [`see \`${me}\` here`, "an inline code span"],
    [`\`\`\`\n${me}\n\`\`\``, "a fenced block"],
    [`text\n\`\`\`js\nfoo ${me}\n\`\`\`\nmore`, "a fenced block with a language"],
    [`\\[User A\\](comms-mention://${BOT})`, "both brackets escaped"],
    [`\\[User A](comms-mention://${BOT})`, "the opening bracket alone escaped"],
    [`comms-mention://${BOT}`, "a bare link"],
    [`(comms-mention://${BOT})`, "a link with no name"],
    [`[User A](comms-group-mention://${BOT})`, "a group mention"],
    [`[User A\\](comms-mention://${BOT})`, "the closing bracket alone escaped"],
    [`[User A](comms-mention://${BOT}x)`, "an id with a letter after it (final-1 FA5)"],
    [`[User A](comms-mention://${BOT}`, "no closing parenthesis (final-1 FA5)"],
    [`[User A](comms-mention://0${BOT})`, "a leading zero: not the same id as written (final-1 FA5)"],
    [`[User A](comms-mention://${String(BOT).slice(0, -1)})`, "a shorter id the bot's starts with (final-1b FB4)"],
    [`[User D](comms-mention://${String(BOT).slice(1)})`, "641 T3 a shorter id the bot's ends with"],
    [`[](comms-mention://${BOT})`, "641 T3 an empty name"],
    [`[User\nA](comms-mention://${BOT})`, "641 T3 a name across two lines"],
    [`a\\\\\\${me}`, "three backslashes: an escaped backslash, then an escaped bracket"],
    [`\`\`\` \`\n${me}\n\` \`\`\``, "a fence holding backticks: fences go before spans (task-6c TM2)"],
    [`a \`\`\`\n> b \`\`\` ${me}`, "on a quoted line, though a fence opens on the line before it"],
    [`> quoted \`x\` ${me}`, "on a quoted line with code on it"],
    [`\`\`\`\nopen ${me}`, "an unclosed fence: code to the end"],
    [`~~~\n${me}\n~~~`, "a ~~~ fence"],
    [`${"[".repeat(5)}x](comms-mention://${BOT}5)`, "brackets before a lookalike id"],
  ];
  for (const [content, why] of not) assert.equal(contentMentionsBot(content, BOT), false, why);
  const yes = [
    [`hey ${me} help`, "plain markup"],
    [`> a quoted line\n${me} help`, "markup after a quoted line"],
    [`[User B](comms-mention://427360) and ${me}`, "the bot's id among other mentions"],
    [`\`code\` then ${me}`, "markup after a code span"],
    [`\`\`\`\nblock\n\`\`\`\n${me}`, "markup after a fenced block"],
    [`[User \\] A](comms-mention://${BOT})`, "an escaped bracket inside the name"],
    [`\`a\n${me}\nb\``, "backticks on different lines are no span"],
    [`\`\`\`\nx\n\`\`\`\n${me}\n\`\`\`\ny\n\`\`\``, "between two fenced blocks"],
    [`a\\\\${me}`, "after an escaped backslash"],
    [`a\\\\\\\\${me}`, "after four backslashes: two escaped backslashes"],
    [`\`x\`> ${me}`, "after code and a >: the line, as written, is not a quote"],
    [`a\\\`x\`${me}`, "code between a backslash and the markup: the code leaves a space, so the bracket is not escaped"],
    [`\`x\`${me}`, "straight after a code span"],
    [`[[User A](comms-mention://${BOT})`, "after a stray opening bracket: no name holds a bracket, so the markup starts at the second"],
  ];
  for (const [content, why] of yes) assert.equal(contentMentionsBot(content, BOT), true, why);
  assert.equal(contentMentionsBot(`hey ${me}`, String(BOT)), true, "the id as a string");
  // Linear on adversarial text (task-6 TK1): 20,000 of each kind in well under a second (a name that may hold a bracket
  // takes seconds on 20,000 `[`, and 32 s on 40,000).
  for (const junk of ["[".repeat(20_000), "[\\a".repeat(20_000), "\\".repeat(20_000) + me, "```".repeat(20_000)]) {
    const t0 = performance.now();
    contentMentionsBot(junk, BOT);
    assert.ok(performance.now() - t0 < 1000, `${junk.slice(0, 6)}… took ${Math.round(performance.now() - t0)} ms`);
  }
});

test("newInboundItems returns only newer, non-self items in order", () => {
  const items = [
    { obj_index: 9, creator: 427360, content: "c" },
    { obj_index: 7, creator: 427360, content: "a" },
    { obj_index: 8, creator: 634870, content: "bot reply" }, // self
    { obj_index: 6, creator: 427360, content: "old" }, // <= cursor
  ];
  const fresh = newInboundItems(items, 6, BOT);
  assert.deepEqual(fresh.map((i) => i.obj_index), [7, 9]);
});

test("newInboundItems drops system messages and deleted rows, not rows without those fields", () => {
  const items = [
    { obj_index: 1, creator: 427360, system_message: { type: "USER_ADDED" } },
    { obj_index: 2, creator: 427360, system_message: "" },
    { obj_index: 3, creator: 427360, deleted: true },
    { obj_index: 4, creator: 427360, system_message: null, deleted: false },
    { obj_index: 5, creator: 427360 },
  ];
  assert.deepEqual(newInboundItems(items, 0, BOT).map((i) => i.obj_index), [4, 5]);
});

test("advanceCursor takes the highest obj_index seen (including self posts)", () => {
  const items = [
    { obj_index: 7, creator: 427360 },
    { obj_index: 8, creator: 634870 },
  ];
  assert.equal(advanceCursor(6, items), 8);
  assert.equal(advanceCursor(10, items), 10); // never goes backwards
  assert.equal(advanceCursor(-Infinity, []), -Infinity);
});

test("firstSightCursor: pre-boot backlog is baselined, post-boot mention stays fresh", () => {
  const items = [
    { obj_index: 5, creator: 427360, posted_ts: 900, content: "old chatter" },
    { obj_index: 6, creator: 427360, posted_ts: 950, content: "more old chatter" },
    { obj_index: 7, creator: 427360, posted_ts: 1100, content: "[Stacksbot](comms-mention://634870) u there?" },
  ];
  // boot/cutoff at 1000 → baseline to the last pre-boot item (6); the live mention (7) stays fresh
  const cursor = firstSightCursor(items, 0, 1000);
  assert.equal(cursor, 6);
  assert.deepEqual(newInboundItems(items, cursor, BOT).map((i) => i.obj_index), [7]);
});

test("firstSightCursor: all items pre-boot → baseline to latest, nothing fresh (backlog never answered)", () => {
  const items = [
    { obj_index: 5, creator: 427360, posted_ts: 900 },
    { obj_index: 6, creator: 427360, posted_ts: 950 },
  ];
  const cursor = firstSightCursor(items, 0, 1000);
  assert.equal(cursor, 6);
  assert.deepEqual(newInboundItems(items, cursor, BOT), []);
});

test("firstSightCursor: items with no usable posted_ts are treated as backlog", () => {
  const items = [
    { obj_index: 5, creator: 427360 }, // no timestamp → backlog (safe default)
    { obj_index: 6, creator: 427360, posted_ts: 1100 }, // post-boot → fresh
  ];
  const cursor = firstSightCursor(items, 0, 1000);
  assert.equal(cursor, 5);
  assert.deepEqual(newInboundItems(items, cursor, BOT).map((i) => i.obj_index), [6]);
});

test("firstSightCursor: empty/undefined items fall back to the read-marker index", () => {
  assert.equal(firstSightCursor([], 4, 1000), 4);
  assert.equal(firstSightCursor(undefined, 4, 1000), 4);
});

test("firstSightCursor: brand-new conversation — fresh first message at obj_index 0 is answered", () => {
  // Regression (2026-08-05): a just-created group DM's only message sits at obj_index 0,
  // which equals the conversation's read-marker. Folding that marker into the baseline
  // swallowed the very mention that created the conversation.
  const items = [
    { obj_index: 0, creator: 427360, posted_ts: 1100, content: "[Stacksbot](comms-mention://634870) financial state?" },
  ];
  const cursor = firstSightCursor(items, 0, 1000);
  assert.equal(cursor, -1);
  assert.deepEqual(newInboundItems(items, cursor, BOT).map((i) => i.obj_index), [0]);
});

test("firstSightCursor: read-marker above backlog does not swallow fresh items when items are present", () => {
  const items = [
    { obj_index: 5, creator: 427360, posted_ts: 900 }, // backlog
    { obj_index: 6, creator: 427360, posted_ts: 1100, content: "[Stacksbot](comms-mention://634870) hi" }, // fresh
  ];
  // read-marker points at the latest item (6); baseline must still stop at the backlog (5)
  const cursor = firstSightCursor(items, 6, 1000);
  assert.equal(cursor, 5);
  assert.deepEqual(newInboundItems(items, cursor, BOT).map((i) => i.obj_index), [6]);
});

test("resolveOutboundTarget: explicit target wins, else falls back to defaultTo, else throws", () => {
  const other = "0000000000007000a000000000000001";
  assert.deepEqual(resolveOutboundTarget(`conv:${PEER}`, `conv:${other}`), { kind: "conv", id: PEER });
  assert.deepEqual(resolveOutboundTarget("", `conv:${other}`), { kind: "conv", id: other });
  assert.deepEqual(resolveOutboundTarget(undefined, ` conv:${other} `), { kind: "conv", id: other });
  assert.throws(() => resolveOutboundTarget("thread:5", `conv:${other}`), /invalid target/, "a bad target never falls back");
  assert.deepEqual(resolveOutboundTarget(`thread:${PEER}`, `conv:${other}`), { kind: "thread", id: PEER }, "a thread named by the sender");
  for (const fallback of [`thread:${PEER}`, `todoist-comms:thread:${PEER}`]) {
    assert.throws(() => resolveOutboundTarget(undefined, fallback), /defaultTo must be a conv: target/, fallback);
  }
  assert.throws(() => resolveOutboundTarget("", ""), /no delivery target/);
  assert.throws(() => resolveOutboundTarget(undefined, undefined), /no delivery target/);
});

test("routingPeer produces the documented session-key peer shapes", () => {
  assert.deepEqual(routingPeer({ kind: "dm", conversationId: 1367817 }), {
    peerKind: "direct",
    peerId: "dm:1367817",
    isGroup: false,
  });
  assert.deepEqual(routingPeer({ kind: "groupdm", conversationId: 555 }), {
    peerKind: "group",
    peerId: "conv:555",
    isGroup: true,
  });
  assert.deepEqual(routingPeer({ kind: "thread", threadId: 3424981 }), {
    peerKind: "group",
    peerId: "thread:3424981",
    isGroup: true,
  });
});

/** Two peers: one starting with a letter, one with a digit (a number after "thread" was evidence before). */
const RECAP_PEERS = ["a19b2f3a7c4d7e8fa1b2c3d4e5f60718", "01a2a0f37c4d7e8fa1b2c3d4e5f60718"];

test("641 W1 a recap that names its thread or conversation in words is a recap", () => {
  const recaps = [
    (p) => `Observations Digest delivered to thread ${p}.`,
    (p) => `Observations Digest delivered to thread: ${p}.`,
    (p) => `Digest posted to the Comms thread ${p}.`,
    (p) => `Digest posted to thread \`${p}\`.`,
    (p) => `Digest posted to conv ${p}.`,
    (p) => `Digest posted to the conversation ${p}.`,
    (p) => `I've shared the digest in thread:${p}.`,
    (p) => `I’ve shared the digest in thread:${p}.`,
    (p) => `I have shared the digest in thread ${p}.`,
    (p) => `I shared the digest in thread ${p}.`,
    (p) => `✅ Shared the digest in thread:${p}.`,
    (p) => `Digest posted to thread "${p}".`,
    (p) => `Digest posted to thread '${p}'.`,
    (p) => `Digest posted to thread **${p}**.`,
  ];
  for (const p of RECAP_PEERS) for (const text of recaps) assert.equal(isCronMetaRecap(text(p)), true, text(p));
});

test("641 W2 a longer id is no peer, and somebody else's sharing is no recap", () => {
  const [p] = RECAP_PEERS;
  for (const text of [
    `Digest posted to thread:${p}a.`,
    `Digest posted to thread ${p}a.`,
    `Hugh shared the draft in thread:${p} — please review.`,
    `The contract was shared by Ada in thread:${p}.`,
    `Shared services cost 4% more this month.`,
    "I've shared the agenda in the thread.", // no peer: no evidence
    `Shared inbox triage: 3 new leads, see thread:${p}.`,
    `I have shared concerns about the plan in thread:${p}: the dates are too tight.`,
    `Shared the draft with Ada: her notes are above, and thread:${p} has the rest.`,
    `Shared the draft with Ada as you asked; her reply is in thread ${p}.`,
    `I shared the numbers with Ben, who wants a call; context in thread ${p}.`,
  ]) assert.equal(isCronMetaRecap(text), false, text);
});

test("641 W4 a recap that says it won't post twice is still a recap", () => {
  for (const p of RECAP_PEERS) for (const text of [
    `Observations Digest delivered to thread ${p}, so not sent again.`,
    `Digest posted to thread:${p}. Nothing further was sent.`,
    `Digest posted to thread:${p}. I haven't posted it again.`,
    `Understood. The digest was already delivered to thread ${p}, so there is nothing to do.`,
    `Understood. The digest was already delivered to thread ${p}, so it was not posted again.`,
  ]) assert.equal(isCronMetaRecap(text), true, text);
});

test("641 W3 a note that something was not delivered is no recap: holding it back would hide the failure", () => {
  const notes = [
    (at) => `Digest not delivered: ${at} is closed.`,
    (at) => `Not done yet. The ${at} is closed, so nothing was posted.`,
    (at) => `Nothing was sent: the ${at} is closed.`,
    (at) => `The digest wasn't posted to ${at}.`,
    (at) => `The digest wasn’t posted to ${at}.`,
    (at) => `I couldn't get the digest delivered to ${at}.`,
    (at) => `The send failed — todoist-comms: ${at} is closed: nothing was sent.`,
    (at) => `Delivery to ${at} failed, so the digest was never posted.`,
    (at) => `Failed to get the digest posted to ${at}.`,
    (at) => `Digest finished. It was not posted: ${at} is closed.`,
    (at) => `Digest finished. Delivery to ${at} failed.`,
    (at) => `No digest was sent to ${at}.`,
    (at) => `Posted nothing to ${at}.`,
    (at) => `Digest sent to ${at} but Comms refused it (403).`,
    (at) => `The message sent to ${at} failed with 403.`,
    (at) => `Digest done, but the post to ${at} was refused.`,
    (at) => `Finished the review, but ${at} is closed so I could not post it.`,
    // Behind an opening that is a recap's otherwise.
    (at) => `Run complete. The summary was not posted to ${at}.`,
    (at) => `Run complete. The summary couldn't be delivered to ${at}.`,
    (at) => `Understood. Nothing to add: ${at} is closed.`,
    (at) => `Weekly review finished, but I couldn't post it to ${at}.`,
    (at) => `Run complete, but I couldn’t post the summary to ${at}.`,
    (at) => `Run complete. Delivery to ${at} failed.`,
    (at) => `Run complete. Failure posting to ${at}.`,
    (at) => `Run complete. Nothing was posted to ${at}.`,
    (at) => `Run complete. No summary went to ${at}.`,
    (at) => `Run complete. The summary has not been posted to ${at}.`,
    (at) => `Run complete. The summary never reached ${at}.`,
    (at) => `Run complete. I was unable to post to ${at}.`,
    (at) => `Run complete. I cannot post to ${at}.`,
    (at) => `Run complete. The post to ${at}: refused with a 403.`,
    (at) => `Run complete. The post to ${at}: rejected with a 403.`,
    // "Already" and "again" excuse a denial, not a failure.
    (at) => `Run complete. The ${at} was already closed, so nothing was posted.`,
    (at) => `Run complete. The post to ${at} failed again.`,
    (at) => `The digest was not posted to ${at}; I'll try again in an hour.`,
    (at) => `Digest not sent to ${at}. Please run it again.`,
    (at) => `Run complete. Tried again, but nothing was posted to ${at}.`,
    (at) => `Run complete. The ${at} is closed.`,
    (at) => `Run complete. Error posting to ${at}: 500.`,
    (at) => `Run complete. Posting to ${at} timed out.`,
    (at) => `Run complete. Posting to ${at} hit a timeout.`,
    (at) => `Run complete. Posting to ${at} timed-out.`,
    ...["aborted", "declined"].map((word) => (at) => `Run complete. The post to ${at} was ${word}.`),
    (at) => `Run complete. The job crashed while posting to ${at}.`,
    (at) => `Run complete. The message to ${at} bounced.`,
    (at) => `Run complete. Nobody was told in ${at}.`,
    (at) => `Run complete. None of it was posted to ${at}.`,
    // A retry right after the denial: only "again" or "further" within two plain words of it says the bot won't post twice.
    (at) => `The digest for ${at} was not posted — I'll try again in an hour.`,
    (at) => `The digest for ${at} was not sent; trying again.`,
    (at) => `The digest for ${at} was not sent, trying again.`,
    (at) => `The digest for ${at} was not sent: trying again.`,
    (at) => `The digest for ${at} was not sent. Trying again.`,
    (at) => `The digest for ${at} was not sent (trying again).`,
    (at) => `The digest for ${at} was not sent so trying again.`,
    (at) => `The digest for ${at} was not posted and I will try again.`,
    ...["denied", "forbidden", "blocked", "unsuccessful"].map((word) => (at) => `Run complete. The post to ${at} was ${word}.`),
    ...["undelivered", "unsent"].map((word) => (at) => `Run complete. The digest for ${at} is ${word}.`),
    (at) => `Run complete. It was already late, so nothing went to ${at}.`,
    // The price: a real recap that denies anything is posted, as noise.
    (at) => `Digest delivered to ${at}. No new findings this week.`,
  ];
  for (const p of RECAP_PEERS) for (const at of [`thread:${p}`, `thread ${p}`, `conversation ${p}`]) for (const note of notes) assert.equal(isCronMetaRecap(note(at)), false, note(at));
});

test("isCronMetaRecap: header-less 'already delivered' recaps are recognised, reports and answers are not", () => {
  const recaps = [
    "Delivered — already posted to the correct destination (Twist thread 7882650) in my previous turn.\n\n**Run summary:** No new Challenge proposals filed this run.",
    "Run complete — the summary has already been posted to the Deliver To target (Twist thread 7882650).\n\n**Result:** ✅ Success.",
    "Understood. The message has already been delivered to the correct Twist thread (7882650) as specified in the job's Deliver To field.",
    "Got it. The digest has been successfully delivered to Twist thread 7882650. The job completed as specified:",
    "The report's already been posted to twist:thread:7882650 as required by the job's Deliver To — that reply above completed the delivery.",
    "Digest delivered to Twist thread:7882650 — sweep complete.\n\nSummary: 3 fresh job-failure findings filed.",
    "Run complete. Summary already posted to the Deliver-To thread (twist:thread:7882650) as required by the job's cron delivery contract — no separate message needed here.",
    // Live 2026-09-05 08:07Z, hiring thread: the job tool-posted its summary, then the cron
    // delivery posted this recap 4 seconds later. A leading status emoji and a "<job> done —
    // posted …" opener must not slip past.
    "✅ Batch Grade Creative Network done — posted the run summary to G3D: Hiring thread 7080480.\n\nRun recap: graded 49 candidates (4⭐: 10, 3⭐: 12, 2⭐: 15, 1⭐: 12), skipped 0, queue 0 remaining.",
    "❌ Observe: Twist finished — report already delivered to twist:thread:7882650.",
    // Live 2026-09-05 14:03Z: 0.5.5 missed this one — the completion clause and the delivery
    // evidence sit in different sentences of the first paragraph.
    "✅ Batch Grade Creative Network done — grading run complete for this cycle.  Delivered to Twist thread 7080480 (G3D: Hiring): 9 qualifying candidates posted individually, plus the run summary.",
    // Live 2026-09-06 12:03Z: the recap opened with the job name, so no opener matched and the
    // first sentence carried no completion word — only the delivery claim itself.
    "Observations Digest delivered to thread 7882650.",
    "Weekly report posted to twist:thread:7882650 as required.",
    "Digest delivered to Comms.\n\nSummary: 3 fresh findings filed.",
    "Digest delivered to Todoist Comms — all done.",
    `Run complete. Weekly report sent to conv:${PEER}.`,
    `Run complete. Weekly report sent to dm:${PEER}.`,
  ];
  for (const r of recaps) assert.equal(isCronMetaRecap(r), true, r.slice(0, 40));

  const keep = [
    // A peer must be a whole one: a short hex id is no evidence.
    "Run complete. Weekly report sent to conv:0123abcd.",
    // A real report: opens with the signature header.
    "# Observations Digest via [Stacksbot](https://app.notion.com/p/x)\n\nDelivered — already posted elsewhere? No: this IS the report.",
    // A one-line "nothing today" deliverable.
    "No new observations today.",
    // The REAL summary the job posts itself — same emoji opener, but it carries the counts and no delivery talk.
    "✅ Batch Grade Creative Network Graded 49 candidates (4⭐: 10, 3⭐: 12, 2⭐: 15, 1⭐: 12). Skipped 0. Stopped at ~35 min; queue: 0 ungraded remaining.",
    "✅ Batch Grade Creative Network — queue empty (0 ungraded).",
    // A genuine answer that happens to start with a recap-ish word.
    "Understood — I'll treat the investor-vetting rule as a standing policy and apply it on the next lead.",
    // Long-form content whose first paragraph merely mentions delivery.
    "Delivered the QBR deck to the client folder this morning; here is what changed and why.\n\n## Changes\n- Slide 4 rewritten\n- Budget table refreshed",
    "",
    null,
  ];
  for (const k of keep) assert.equal(isCronMetaRecap(k), false, String(k).slice(0, 40));
});

// 507: a message with no text and no file is never answered, so it never gets the ⏳ that promises an answer. One with
// a file is a DM like any other.
test("507: fastAckDecision never puts ⏳ on an empty message; a file-only DM is decided like text", () => {
  const NOW = 1_785_900_000_000;
  const decide = (over) => fastAckDecision(
    { kind: "conv", content: "any news?", postedTs: NOW / 1000 - 60, firstSightBacklog: false, attachmentCount: 0, ...over },
    { botUserId: BOT, nowMs: NOW, replayHorizonMs: 24 * 3600 * 1000 },
  );
  assert.equal(decide({}), "peer-kind");                                       // text
  assert.equal(decide({ content: "", attachmentCount: 1 }), "peer-kind");     // a file, no text
  assert.equal(decide({ content: "see this", attachmentCount: 2 }), "peer-kind"); // text and files
  assert.equal(decide({ content: "" }), "none");                              // neither
  assert.equal(decide({ content: " \n ", attachmentCount: undefined }), "none"); // queued before 507: no count reads 0
});

test("507: isEmptyMessage: no text after cleaning and no file; an odd count is no file", async () => {
  const { isEmptyMessage } = await import("../src/routing.js");
  assert.equal(typeof isEmptyMessage, "function", "isEmptyMessage is exported");
  const empty = (over) => isEmptyMessage({ content: "", attachmentCount: 0, ...over });
  assert.equal(empty({}), true);
  assert.equal(empty({ content: "  \t\n" }), true);
  assert.equal(empty({ content: undefined, attachmentCount: undefined }), true);
  for (const attachmentCount of [-1, 1.5, "2", null, Number.NaN]) assert.equal(empty({ attachmentCount }), true, String(attachmentCount));
  assert.equal(empty({ attachmentCount: 1 }), false);
  assert.equal(empty({ content: "x" }), false);
  assert.equal(empty({ content: `[Bot](comms-mention://${BOT})` }), false); // a mention alone cleans to "@Bot": text
  assert.equal(isEmptyMessage(undefined), true);
  // Content that is not text is no text, and never a throw (task-3 TC1): this runs for every queued item each tick.
  for (const content of [5, {}, ["x"], true]) {
    assert.equal(empty({ content }), true, JSON.stringify(content));
    assert.equal(contentMentionsBot(content, BOT), false, JSON.stringify(content));
  }
  assert.equal(empty({ content: 5, attachmentCount: 1 }), false);
});
