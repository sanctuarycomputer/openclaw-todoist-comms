// comms-plugin-731: who the bot answers, by the domain of their workspace email (contract comms-channel 1.4 §3). The rule
// itself (src/access.js), what the lookup knows (src/bot-senders.js), what openclaw's gate is told (src/dms.js), and the
// real monitor from the poll to the answer, in DMs and in channel threads, with openclaw stubbed.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { domainOf, domainsOf, judge } from "../src/access.js";
import { createBotSenders, MISS_REFRESH_MS, UNSETTLED_RETRY_MS, USERS_TTL_MS } from "../src/bot-senders.js";
import { answerableTo, gateSection, startNotes } from "../src/dms.js";
import { skip } from "./sdk-stubs.js";
import { BOT, DM, OWNER, STRANGER, dmWith, idOf, peerOf } from "./fake-comms.js";
import { MENTION, T0, THREAD, asked, comment, fresh, start } from "./thread-harness.js";

const DOMAINS = ["one.example", "two.example"];
const user = (id, email, over = {}) => ({ id, full_name: `User ${id}`, email, user_type: "USER", is_agent: false, removed: false, ...over });
const ME = user(BOT, "bot@one.example");
const row = (obj_index, creator, over = {}) => ({ id: idOf(100 + obj_index), obj_index, creator, creator_name: `User ${creator}`, posted_ts: T0 / 1000 - 5, content: `text ${obj_index}`, system_message: null, deleted: false, ...over });

// ------------------------------------------------------------------- the rule

for (const [email, allowed] of [
  ["a@one.example", true],
  ["a@two.example", true],
  ["A.B+c@ONE.Example", true],
  ["a@elsewhere.example@one.example", true],
  ["a@one.example@elsewhere.example", false],
  ["a@mail.one.example", false],
  ["a@notone.example", false],
  ["a@one.example.evil.example", false],
  ["a@one.example.", false],
  ["a@one.example ", false],
  ["a@one", false],
  ["one.example", false],
  ["@one.example", false],
  ["a@", false],
  ["", false],
  [null, false],
  [undefined, false],
  [["a@one.example"], false],
]) {
  test(`731 rule: ${JSON.stringify(email)} is ${allowed ? "let in" : "kept out"}`, () => {
    assert.equal(judge({ email, user_type: "USER" }, { listed: false, domains: DOMAINS }), allowed);
  });
}

test("731 rule: a letter that only folds to an ASCII one is not that one", () => {
  assert.equal(domainOf("a@\u212Aite.example"), "\u212Aite.example");
});

test("731 rule: nobody known: a listed id is let in, anybody else is undecided; Comms naming nobody by the id keeps them out", () => {
  assert.deepEqual([true, false].map((listed) => judge(undefined, { listed, domains: DOMAINS })), [true, undefined]);
  assert.deepEqual([true, false].map((listed) => judge(null, { listed, domains: DOMAINS })), [true, false]);
});

test("731 rule: an entry of white space alone is none, so an address that ends in @ matches nothing", () => {
  const domains = domainsOf({ allowEmailDomains: ["  ", "one.example"] });
  assert.deepEqual(domains, ["one.example"]);
  assert.equal(judge({ email: "c@", user_type: "USER" }, { listed: false, domains }), false);
});

test("731 rule: a removed account is kept out, on an allowed domain or listed", () => {
  assert.deepEqual([true, false].map((listed) => judge(user(1, "a@one.example", { removed: true }), { listed, domains: DOMAINS })), [false, false]);
});

// ------------------------------------------------------------------- the lookup

function people({ users = [ME], allowBots = false, botUserIds = [] } = {}) {
  const s = { users, down: false, asked: 0, logs: [], t: T0 };
  s.bots = createBotSenders({ client: { getWorkspaceUsers: async () => { s.asked++; if (s.down) throw new Error("503"); return s.users; } }, log: (m) => s.logs.push(m), now: () => s.t, env: {}, allowBots, botUserIds });
  s.ask = (id) => s.bots.prime([id], undefined, { people: true });
  return s;
}

test("731 lookup: a failed one leaves everybody undecided, and is tried again after 30 s, not at once", async () => {
  const s = people({ users: [ME, user(5, "a@one.example")] });
  s.down = true;
  await s.ask(5);
  await s.ask(5);
  assert.deepEqual([s.asked, s.bots.person(5)], [1, undefined]);
  s.down = false;
  s.t += UNSETTLED_RETRY_MS - 1;
  await s.ask(5);
  assert.equal(s.asked, 1);
  s.t += 1;
  await s.ask(5);
  assert.deepEqual([s.asked, s.bots.person(5)?.email], [2, "a@one.example"]);
});

test("731 lookup: an answer that names nobody is a failed one", async () => {
  const s = people({ users: [] });
  await s.ask(5);
  assert.equal(s.bots.person(5), undefined);
  assert.ok(s.logs.some((l) => l.includes("the answer names nobody")));
});

test("731 lookup: an empty answer to a bot lookup already under way settles nobody either", async () => {
  const s = people({ users: [] });
  await Promise.all([s.bots.prime([5]), s.ask(5)]);
  assert.deepEqual([s.asked, s.bots.person(5)], [1, undefined]);
});

test("731 lookup: somebody who joined just after a lookup is asked about at once; somebody Comms doesn't name, once in 10 minutes", async () => {
  const s = people();
  await s.ask(BOT);
  s.users = [ME, user(5, "a@one.example")];
  await s.ask(5);
  assert.equal(s.bots.person(5)?.email, "a@one.example");
  await s.ask(6);
  await s.ask(6);
  assert.deepEqual([s.asked, s.bots.person(6)], [3, null]);
  s.users = [...s.users, user(6, "b@one.example")];
  s.t += MISS_REFRESH_MS;
  await s.ask(6);
  assert.deepEqual([s.asked, s.bots.person(6)?.email], [4, "b@one.example"]);
});

test("731 lookup: once stale it is asked again; a failure then keeps who was known", async () => {
  const s = people({ users: [ME, user(5, "a@one.example")] });
  await s.ask(5);
  s.t += USERS_TTL_MS;
  s.down = true;
  await s.ask(5);
  assert.deepEqual([s.asked, s.bots.person(5)?.email], [2, "a@one.example"]);
  await s.ask(5);
  assert.equal(s.asked, 2, "not every poll");
  s.down = false;
  s.users = [];
  s.t += MISS_REFRESH_MS;
  await s.bots.prime([5]); // a bot lookup, answered with nobody
  assert.deepEqual([s.asked, s.bots.person(5)?.email], [3, "a@one.example"]);
});

test("731 lookup: somebody the next lookup no longer names is no longer known", async () => {
  const s = people({ users: [ME, user(5, "a@one.example")] });
  await s.ask(5);
  s.users = [ME];
  s.t += USERS_TTL_MS;
  await s.ask(5);
  assert.deepEqual([s.asked, s.bots.person(5)], [2, null]);
});

test("731 lookup: an answer that names nobody, with the key or without: a flagged bot stays one, and Comms is asked again in 10 minutes", async () => {
  const s = people({ users: [ME, user(8, "b@one.example", { is_agent: true })] });
  await s.bots.prime([8]);
  s.users = [];
  s.t += USERS_TTL_MS;
  await s.bots.prime([8]);
  assert.deepEqual([s.asked, s.bots.isBot(8)], [2, true]);
  s.t += MISS_REFRESH_MS;
  await s.bots.prime([8]);
  assert.equal(s.asked, 3);
});

test("731 lookup: with allowBots people are still looked up", async () => {
  const s = people({ allowBots: true, botUserIds: ["5"] });
  await s.ask(BOT);
  s.users = [ME, user(5, "a@one.example")];
  await s.ask(5);
  assert.equal(s.bots.person(5)?.email, "a@one.example");
});

// ------------------------------------------------------------------- what openclaw's gate is told

test("731 gate: without the key the section is given as it is", () => {
  const section = { dmPolicy: "open", allowFrom: ["*"], groupPolicy: "open" };
  for (const isGroup of [false, true]) assert.equal(gateSection(section, { isGroup, senderId: 5, person: null }), section);
});

test("731 gate: a sender the rule lets in is listed; one it doesn't is not, and no * is left", () => {
  const section = { dmPolicy: "open", allowFrom: ["*", 7], groupPolicy: "open", groupAllowFrom: [8], allowEmailDomains: DOMAINS };
  const told = (isGroup, senderId, email) => {
    const g = gateSection(section, { isGroup, senderId, person: { email, user_type: "USER" } });
    return isGroup ? [g.groupPolicy, g.allowFrom, g.groupAllowFrom] : [g.dmPolicy, g.allowFrom];
  };
  assert.deepEqual(told(false, 5, "a@one.example"), ["allowlist", ["7", "5"]]);
  assert.deepEqual(told(false, 5, "a@evil.example"), ["allowlist", ["7"]]);
  assert.deepEqual(told(true, 5, "a@one.example"), ["allowlist", ["7", "8", "5"], ["7", "8", "5"]]);
  assert.deepEqual(told(true, 5, "a@evil.example"), ["allowlist", ["7", "8"], ["7", "8"]]);
  assert.deepEqual(told(false, 7, "a@evil.example"), ["allowlist", ["7"]], "a listed id, whatever their email");
  assert.deepEqual(told(true, "*", "a@evil.example"), ["allowlist", ["7", "8"], ["7", "8"]], "a sender by the name of *");
  assert.notEqual(answerableTo(section, { person: () => undefined }).has("*"), true);
  const closed = gateSection({ ...section, dmPolicy: "allowlist", allowFrom: [7] }, { isGroup: false, senderId: 5, person: { email: "a@one.example", user_type: "USER" } });
  assert.deepEqual([closed.dmPolicy, closed.allowFrom], ["allowlist", ["7", "5"]], "also where the policy was allowlist already");
});

test("731 gate: disabled stays disabled; DMs only leaves a thread's section as it is", () => {
  const off = { dmPolicy: "disabled", allowEmailDomains: DOMAINS };
  assert.equal(gateSection(off, { isGroup: false, senderId: 5, person: { email: "a@one.example", user_type: "USER" } }).dmPolicy, "disabled");
  assert.equal(gateSection(off, { isGroup: true, senderId: 5, person: { email: "a@one.example", user_type: "USER" } }).groupPolicy, "disabled");
  const dms = { groupPolicy: "open", allowEmailDomains: DOMAINS, allowEmailDomainsDmOnly: true };
  assert.equal(gateSection(dms, { isGroup: true, senderId: 5, person: null }), dms);
});

// ------------------------------------------------------------------- the start notes

test("731 start notes: the domains and where they hold, and entries that don't look like a domain", () => {
  const notes = (over) => startNotes({ config: { dmPolicy: "open", allowFrom: ["*", OWNER], ...over }, botUserId: String(BOT) });
  assert.deepEqual(notes({ allowEmailDomains: DOMAINS }), ["allowEmailDomains is set (DMs and channel threads): the bot answers people whose email is at one.example, two.example, and those listed by id, but no guest"]);
  assert.match(notes({ allowEmailDomains: DOMAINS, allowEmailDomainsDmOnly: true })[0], /\(DMs only\)/);
  assert.match(notes({ allowEmailDomains: [] })[0], /at no domain, since the list is empty/);
  assert.match(notes({ allowEmailDomains: ["@one.example", "*.two.example", "ok.example"] })[1], /let nobody in: "@one\.example", "\*\.two\.example" \(/);
  assert.match(notes({ allowEmailDomains: DOMAINS, allowFrom: ["*"] })[1], /lists nobody by id: the bot answers the DMs of people at those domains, but no alert/);
  const slip = startNotes({ config: { dmPolicy: "open", allowFrom: ["5"], allowEmailDomains: ["jane@one.example", "jane\nroe@one.example"] }, botUserId: BOT }).join("\n");
  assert.ok(slip.includes("...@one.example") && !/jane|roe/.test(slip), "an address listed by mistake is not logged");
});

// ------------------------------------------------------------------- the monitor: DMs

const RULE = { dmPolicy: "open", allowFrom: ["*", String(OWNER)], groupPolicy: "open", allowEmailDomains: ["One.Example ", "two.example"] };
/** A DM with STRANGER, whose account is `them`, and nothing else unread. */
const theirDm = (t, them, { config = {}, ...rest } = {}) =>
  start(t, { conversations: { [idOf(1)]: dmWith(STRANGER, [row(0, STRANGER)]) }, users: [ME, ...(them ? [them] : [])], config: { ...RULE, ...config }, ...rest });
const passedDm = (s) => s.until(() => s.cursors.getCursor("conversations", peerOf(1)) === 0, "the DM's cursor past the message");
const silent = (s) => assert.deepEqual([s.contexts, s.api.posts(), s.api.reactions(), s.items()], [[], [], [], []]);

test("731 DM: somebody on an allowed domain, listed nowhere, is answered in their DM, and openclaw's gate is told so", { skip }, async (t) => {
  const s = await theirDm(t, user(STRANGER, "c@TWO.example"));
  await s.until(() => s.items().some((i) => i.state === "done"), "done");
  assert.deepEqual(s.api.posts().map((p) => [p.conversation_id, p.content]), [[idOf(1), "hello"]]);
  const told = asked.ingress.at(-1);
  assert.deepEqual([told.dmPolicy, told.allowFrom], ["allowlist", [String(OWNER), String(STRANGER)]]);
});

for (const [what, them, why] of [
  ["on another domain", user(STRANGER, "c@evil.example"), /not on an allowed domain/],
  ["on a subdomain", user(STRANGER, "c@mail.one.example"), /not on an allowed domain/],
  ["with no email", user(STRANGER, undefined), /Comms gives no email for them/],
  ["Comms doesn't name", null, /Comms gives no email for them/],
  ["whose account is removed", user(STRANGER, "c@one.example", { removed: true }), /their account is removed/],
]) {
  test(`731 DM: somebody ${what} gets nothing though the DMs are open to "*"; it is logged, without the address`, { skip }, async (t) => {
    const s = await theirDm(t, them);
    await passedDm(s);
    await s.polls(2);
    silent(s);
    const line = s.logs.find((l) => l.includes(`dropped 1 message(s) in conv:${peerOf(1)} from ${STRANGER}`));
    assert.match(line ?? "", why);
    assert.equal(s.logs.some((l) => /c@/.test(l)), false);
  });
}

test("731 DM: an id in allowFrom is answered whatever their email, a lookup down included", { skip }, async (t) => {
  for (const fail of [{}, { "workspace_users/get": true }]) {
    const s = await theirDm(t, user(STRANGER, "c@evil.example"), { config: { allowFrom: [String(STRANGER)] }, fail });
    await s.until(() => s.items().some((i) => i.state === "done"), "done");
    assert.equal(s.api.posts().length, 1);
    s.stop();
  }
});

test("731 DM: another bot on an allowed domain, listed in botUserIds, gets nothing, even listed in allowFrom", { skip }, async (t) => {
  for (const allowFrom of [["*", String(OWNER)], [String(STRANGER)]]) {
    const s = await theirDm(t, user(STRANGER, "c@one.example"), { config: { allowFrom, botUserIds: [String(STRANGER)] } });
    await passedDm(s);
    await s.polls(2);
    silent(s);
    assert.ok(s.logs.some((l) => l.includes(`from bot User ${STRANGER}`)));
    s.stop();
  }
});

test("731 DM: dmPolicy disabled answers nobody on an allowed domain either", { skip }, async (t) => {
  const s = await theirDm(t, user(STRANGER, "c@one.example"), { config: { dmPolicy: "disabled" } });
  await passedDm(s);
  await s.polls(2);
  silent(s);
  assert.ok(s.logs.some((l) => l.endsWith(`from ${STRANGER}: dmPolicy is disabled`)), s.logs.join("\n"));
});

for (const dmPolicy of ["allowlist", "pairing", undefined]) {
  test(`731 DM: dmPolicy ${dmPolicy ?? "not set"} with the key: a domain's people are answered, listed or not, and others aren't`, { skip }, async (t) => {
    for (const [email, posts] of [["c@one.example", 1], ["c@evil.example", 0]]) {
      const s = await theirDm(t, user(STRANGER, email), { config: { dmPolicy, allowFrom: [String(OWNER)] } });
      await (posts ? s.until(() => s.items().some((i) => i.state === "done"), "done") : passedDm(s));
      await s.polls(2);
      assert.equal(s.api.posts().length, posts);
      s.stop();
    }
  });
}

test("731 sends: an alert reaches a DM only when allowFrom lists its person, on an allowed domain or not", { skip }, async (t) => {
  for (const [allowFrom, posts] of [[["*", String(OWNER)], 0], [["*", String(STRANGER)], 1]]) {
    const s = await theirDm(t, user(STRANGER, "c@one.example"), { config: { allowFrom, defaultTo: `conv:${peerOf(1)}` }, conversations: { [idOf(1)]: { ...dmWith(STRANGER, [row(0, STRANGER)]), page: () => [], last: 5 } } });
    await s.until(() => s.logs.some((l) => l.includes("(stall)")), "a stall");
    await s.polls(3);
    assert.equal(s.api.posts().length, posts, s.logs.join("\n"));
    s.stop();
  }
});

test("731 DM: an empty list of domains answers the listed ids only", { skip }, async (t) => {
  const s = await theirDm(t, user(STRANGER, "c@one.example"), { config: { allowEmailDomains: [] } });
  await passedDm(s);
  await s.polls(2);
  silent(s);
});

test("731 DM: a failed lookup with nothing known answers nobody, says so once, and leaves the message unread; once it works the message is answered", { skip }, async (t) => {
  const s = await theirDm(t, user(STRANGER, "c@one.example"), { fail: { "workspace_users/get": true } });
  await s.polls(5);
  silent(s);
  assert.equal(s.cursors.getCursor("conversations", peerOf(1)) === 0, false, "the cursor is not past it");
  assert.equal(s.count("conversations/mark_read"), 0);
  assert.equal(s.logs.filter((l) => /\bheld conv-msg/.test(l)).length, 1, s.logs.join("\n"));
  assert.equal(s.logs.some((l) => l.includes("was not swept")), false);
  s.api.fail = {};
  s.clock.t += UNSETTLED_RETRY_MS;
  await s.until(() => s.items().some((i) => i.state === "done"), "answered");
  assert.equal(s.api.posts().length, 1);
});

/** STRANGER's message as an earlier process left it in the queue file. */
const left = (over = {}) => ({
  id: `conv-msg:${idOf(100)}`, kind: "conv", peerId: `conv:${peerOf(1)}`, conversationId: peerOf(1), messageId: idOf(100), objIndex: 0, senderId: STRANGER, senderName: "User C",
  content: "text 0", attachmentCount: 0, postedTs: T0 / 1000 - 5, firstSightBacklog: false, state: "queued", attempts: 0, nextAttemptAt: 0, enqueuedAt: T0 - 1000, ...over,
});
const inQueue = (item) => ({ [item.id]: item });

test("731 claim: a queued message of somebody who may no longer be answered is skipped, with why", { skip }, async (t) => {
  const s = await theirDm(t, user(STRANGER, "c@evil.example"), { queue: inQueue(left()) });
  await s.until(() => s.items()[0]?.state === "skipped", "skipped");
  assert.deepEqual([s.items()[0].reason, s.contexts, s.api.posts()], ["admission:not-in-allowFrom", [], []]);
  assert.ok(s.logs.some((l) => l.includes("admission:not-in-allowFrom (not in allowFrom, and their email is not on an allowed domain)")));
});

test("731 claim: with dmPolicy disabled a queued message is skipped, and the log says that is why", { skip }, async (t) => {
  const s = await theirDm(t, user(STRANGER, "c@one.example"), { queue: inQueue(left()), over: notListed, config: { dmPolicy: "disabled" } });
  await s.until(() => s.items()[0]?.state === "skipped", "skipped");
  assert.ok(s.logs.some((l) => l.includes("admission:not-in-allowFrom (dmPolicy is disabled)")), s.logs.join("\n"));
});

test("731 claim: a queued message waits, and is not skipped, while Comms can't say who sent it", { skip }, async (t) => {
  const s = await theirDm(t, user(STRANGER, "c@one.example"), { queue: inQueue(left()), fail: { "workspace_users/get": true } });
  const item = () => s.items()[0];
  await s.until(() => item()?.attempts === 1 && item().state === "queued", "put back");
  assert.deepEqual([s.contexts, s.api.posts()], [[], []]);
  s.api.fail = {};
  s.clock.t = item().nextAttemptAt + UNSETTLED_RETRY_MS;
  await s.until(() => item().state === "done", "answered");
  assert.equal(s.api.posts().length, 1);
});

/** The DM is not listed unread, so no sweep has asked who STRANGER is: what follows has to ask for itself. */
const notListed = { "conversations/get_unread": () => ({ data: [], version: 1 }) };

test("731 claim: with nothing unread, the claim itself has Comms asked who sent a queued message", { skip }, async (t) => {
  const s = await theirDm(t, user(STRANGER, "c@one.example"), { queue: inQueue(left()), over: notListed });
  await s.until(() => s.items()[0]?.state === "done" || s.items()[0]?.lastError, "settled");
  assert.deepEqual([s.items()[0].state, s.api.posts().length], ["done", 1]);
});

test("731 recovery: a message given up after a crash gets its apology when its sender is let in, and none when not, or while Comms can't say", { skip }, async (t) => {
  for (const [email, told, fail] of [["c@one.example", 1, {}], ["c@evil.example", 0, {}], ["c@one.example", 0, { "workspace_users/get": true }]]) {
    const item = left({ state: "processing", claimedAt: T0 - 30_000, attempts: 6, turnStart: { claimedAt: T0 - 30_000, objIndex: 0 } });
    const s = await theirDm(t, user(STRANGER, email), { queue: inQueue(item), fail, over: notListed, conversations: { [DM.id]: dmWith(OWNER, []), [idOf(1)]: dmWith(STRANGER, [row(0, STRANGER)]) } });
    await s.until(() => s.deadLetters().length === 1, "the alert");
    assert.equal(s.api.posts().filter((p) => p.conversation_id === idOf(1)).length, told);
    s.stop();
  }
});

for (const [what, fail] of [["", {}], [" while Comms can't say who they are", { "workspace_users/get": true }]]) {
  test(`731 recovery: a turn answered before a crash is found answered${what}, not run again`, { skip }, async (t) => {
    const item = left({ state: "processing", claimedAt: T0 - 30_000, attempts: 1, turnStart: { claimedAt: T0 - 30_000, objIndex: 0 } });
    const answer = row(1, BOT, { content: "the answer", posted_ts: T0 / 1000 - 2 });
    const s = await theirDm(t, user(STRANGER, "c@one.example"), { queue: inQueue(item), fail, conversations: { [idOf(1)]: dmWith(STRANGER, [row(0, STRANGER), answer]) } });
    await s.until(() => s.items()[0]?.state === "done", "settled");
    assert.deepEqual([s.contexts, s.api.posts()], [[], []]);
  });
}

test("731 reports: the DM of somebody kept out, or not known yet, that stalls is not reported; of somebody let in it is, to the ops target", { skip }, async (t) => {
  for (const [email, reported, fail] of [["c@evil.example", 0, {}], ["c@one.example", 0, { "workspace_users/get": true }], ["c@one.example", 1, {}]]) {
    const s = await theirDm(t, user(STRANGER, email), { fail, conversations: { [idOf(1)]: { ...dmWith(STRANGER, [row(0, STRANGER)]), page: () => [], last: 5 } } });
    await s.until(() => s.logs.some((l) => l.includes("(stall)")), "a stall");
    await s.polls(3);
    const alerts = s.api.posts().filter((p) => p.content.includes("has newer messages"));
    assert.deepEqual(alerts.map((p) => p.conversation_id), Array(reported).fill(DM.id));
    s.stop();
  }
});

// ------------------------------------------------------------------- the monitor: channel threads

test("731 thread rule: groupPolicy disabled, or none, admits nobody, on a domain or listed", { skip }, async () => {
  const { groupAdmits } = await import("../src/config.js");
  const ask = (groupPolicy, id) => groupAdmits({ config: { groupPolicy, allowFrom: [OWNER], allowEmailDomains: DOMAINS } }, id, () => ({ email: "a@one.example", user_type: "USER" }));
  assert.deepEqual(["disabled", undefined, "allowlist", "open"].map((p) => [ask(p, STRANGER), ask(p, OWNER)]), [[false, false], [false, false], [true, true], [true, true]]);
});

const at = (i, creator, content = `${MENTION} hello`) => comment(i, { creator, creator_name: `User ${creator}`, content });
/** A thread whose opening post names nobody, with these comments. */
const mentions = (t, comments, { users, config = {}, ...rest } = {}) => start(t, { threads: { [THREAD]: fresh({ creator: OWNER, comments }) }, users: [ME, ...users], config: { ...RULE, ...config }, ...rest });
const passedThread = (s, last) => s.until(() => s.cursor() === last, "the thread's cursor past the comments");
const doneThread = (s) => s.until(() => s.threadItems().some((i) => i.state === "done"), "done");

test("731 thread: a mention by somebody on an allowed domain is answered, and openclaw's gate is told so", { skip }, async (t) => {
  const s = await mentions(t, [at(0, STRANGER)], { users: [user(STRANGER, "c@one.example")] });
  await doneThread(s);
  assert.equal(s.contexts.length, 1);
  const told = asked.ingress.at(-1);
  assert.deepEqual([told.groupPolicy, told.allowFrom, told.groupAllowFrom], ["allowlist", [String(OWNER), String(STRANGER)], [String(OWNER), String(STRANGER)]]);
});

for (const [what, them] of [["on another domain", user(STRANGER, "c@evil.example")], ["removed", user(STRANGER, "c@one.example", { removed: true })], ["Comms doesn't name", null]]) {
  test(`731 thread: a mention by somebody ${what} gets nothing though groupPolicy is open; it is logged`, { skip }, async (t) => {
    const s = await mentions(t, [at(0, STRANGER)], { users: them ? [them] : [] });
    await passedThread(s, 0);
    await s.cycles(2);
    silent(s);
    assert.ok(s.logs.some((l) => l.includes(`from ${STRANGER}: `) && /removed|not in allowFrom, and/.test(l)), s.logs.join("\n"));
  });
}

for (const key of ["allowFrom", "groupAllowFrom"]) {
  for (const groupPolicy of ["open", "allowlist"]) {
    test(`731 thread: an id in ${key} is answered whatever their email, under ${groupPolicy}`, { skip }, async (t) => {
      const s = await mentions(t, [at(0, STRANGER)], { users: [user(STRANGER, "c@evil.example")], config: { groupPolicy, [key]: [String(STRANGER)] } });
      await doneThread(s);
      assert.equal(s.contexts.length, 1);
    });
  }
}

test("731 thread: groupPolicy allowlist with the key: a mention by somebody on an allowed domain is answered, listed or not", { skip }, async (t) => {
  const s = await mentions(t, [at(0, STRANGER)], { users: [user(STRANGER, "c@one.example")], config: { groupPolicy: "allowlist" } });
  await doneThread(s);
  assert.equal(s.contexts.length, 1);
});

test("731 thread: another bot on an allowed domain, listed in botUserIds, gets nothing", { skip }, async (t) => {
  const s = await mentions(t, [at(0, STRANGER)], { users: [user(STRANGER, "c@one.example")], config: { botUserIds: [String(STRANGER)] } });
  await passedThread(s, 0);
  await s.cycles(2);
  silent(s);
});

test("731 thread: groupPolicy disabled answers nobody on an allowed domain", { skip }, async (t) => {
  const s = await mentions(t, [at(0, STRANGER)], { users: [user(STRANGER, "c@one.example")], config: { groupPolicy: "disabled" } });
  await passedThread(s, 0);
  await s.cycles(2);
  silent(s);
});

test("731 thread: with allowEmailDomainsDmOnly a mention by anybody is answered, and their DM is not", { skip }, async (t) => {
  const s = await mentions(t, [at(0, STRANGER)], { users: [user(STRANGER, "c@evil.example")], config: { allowEmailDomainsDmOnly: true }, conversations: { [idOf(1)]: dmWith(STRANGER, [row(0, STRANGER)]) } });
  await doneThread(s);
  await passedDm(s);
  await s.cycles(2);
  assert.deepEqual([s.contexts.length, s.api.posts()], [1, []]);
});

test("731 thread: a failed lookup holds the mention and not a listed person's beside it; once it works the mention is answered, each once", { skip }, async (t) => {
  const s = await mentions(t, [at(0, STRANGER), at(1, OWNER), at(2, OWNER, "no mention")], { users: [user(STRANGER, "c@one.example")], fail: { "workspace_users/get": true } });
  await doneThread(s);
  await s.cycles(3);
  assert.deepEqual(s.threadItems().map((i) => i.id), ["thread-comment:cm1"]);
  assert.equal(s.logs.filter((l) => l.includes(`held thread-comment:cm0 from ${STRANGER}`)).length, 1, s.logs.join("\n"));
  assert.equal(s.logs.some((l) => l.includes("was not swept") || l.includes("no @mention")), false, "nothing else is said of the page while it is held");
  assert.equal(s.cursor(), undefined);
  s.api.fail = {};
  s.clock.t += UNSETTLED_RETRY_MS;
  await s.until(() => s.threadItems().filter((i) => i.state === "done").length === 2, "both done");
  assert.equal(s.contexts.length, 2);
});

test("731 thread: a comment that doesn't mention the bot holds nothing while the lookup is down", { skip }, async (t) => {
  const s = await mentions(t, [at(0, STRANGER, "no mention")], { users: [], fail: { "workspace_users/get": true } });
  await passedThread(s, 0);
  assert.equal(s.logs.some((l) => /\bheld thread/.test(l)), false);
});

/** A mention by STRANGER as an earlier process left it in the queue file. */
const leftMention = (over = {}) => ({ "thread-comment:cm0": {
    id: "thread-comment:cm0", kind: "thread", peerId: `thread:${peerOf(1)}`, threadId: peerOf(1), channelId: peerOf(901), messageId: "cm0", objIndex: 0, senderId: STRANGER, senderName: "User C",
    content: `${MENTION} hello`, attachmentCount: 0, postedTs: T0 / 1000 - 5, firstSightBacklog: false, recipients: [], groups: [], state: "queued", attempts: 0, nextAttemptAt: 0, enqueuedAt: T0 - 1000,
    ...over,
} });

test("731 thread claim: a queued mention is judged again: skipped once its sender is kept out", { skip }, async (t) => {
  const s = await mentions(t, [at(0, STRANGER)], { users: [user(STRANGER, "c@evil.example")], at: { [peerOf(1)]: 0 }, queue: leftMention() });
  await s.until(() => s.threadItems()[0]?.state === "skipped", "skipped");
  assert.deepEqual([s.threadItems()[0].reason, s.contexts], ["admission:not-allowed", []]);
  assert.ok(s.logs.some((l) => l.includes("admission:not-allowed (not in allowFrom, and their email is not on an allowed domain)")));
});

test("731 thread claim: a key set while the mention waited counts", { skip }, async (t) => {
  const s = await mentions(t, [at(0, STRANGER)], { users: [user(STRANGER, "c@evil.example")], at: { [peerOf(1)]: 0 }, config: { allowEmailDomains: undefined }, queue: leftMention({ nextAttemptAt: T0 + 1000 }) });
  s.setConfig(RULE);
  await s.cycles(2); // the monitor reads the config again at each thread phase
  s.clock.t += 1000;
  await s.until(() => s.threadItems()[0]?.state === "skipped", "skipped");
  assert.deepEqual([s.threadItems()[0].reason, s.contexts], ["admission:not-allowed", []]);
});

test("731 thread claim: a queued mention waits, and is not skipped, while Comms can't say who sent it", { skip }, async (t) => {
  const s = await mentions(t, [at(0, STRANGER)], { users: [user(STRANGER, "c@one.example")], at: { [peerOf(1)]: 0 }, queue: leftMention(), fail: { "workspace_users/get": true } });
  const item = () => s.threadItems()[0];
  await s.until(() => item()?.attempts === 1 && item().state === "queued", "put back");
  assert.deepEqual(s.contexts, []);
  s.api.fail = {};
  s.clock.t = item().nextAttemptAt + UNSETTLED_RETRY_MS;
  await s.until(() => item().state === "done", "answered");
  assert.equal(s.contexts.length, 1);
});

test("731 thread recovery: a mention given up after a crash gets its apology when its author is let in, and none when not, or while Comms can't say", { skip }, async (t) => {
  for (const [email, told, fail, config] of [
    ["c@one.example", 1, {}, {}], ["c@evil.example", 0, {}, {}], ["c@one.example", 0, { "workspace_users/get": true }, {}],
    ["c@evil.example", 1, { "workspace_users/get": true }, { allowEmailDomains: undefined, groupPolicy: "allowlist" }],
    ["c@evil.example", 1, { "workspace_users/get": true }, { allowEmailDomainsDmOnly: true, groupPolicy: "allowlist" }],
  ]) {
    const queue = leftMention({ state: "processing", claimedAt: T0 - 30_000, attempts: 6, turnStart: { claimedAt: T0 - 30_000, objIndex: 0 } });
    const s = await mentions(t, [at(0, STRANGER)], { users: [user(STRANGER, email)], at: { [peerOf(1)]: 0 }, queue, fail, config });
    await s.until(() => s.deadLetters().length === 1, "the alert");
    assert.equal(s.api.commentAdds().length, told, `${email} ${JSON.stringify(fail)}`);
    s.stop();
  }
});

test("731 thread apology: a key set while the turn ran counts", { skip }, async (t) => {
  const s = await mentions(t, [at(0, STRANGER)], {
    users: [user(STRANGER, "c@evil.example")], at: { [peerOf(1)]: 0 }, queue: leftMention({ attempts: 5, nextAttemptAt: T0 + 1000 }), config: { allowEmailDomains: undefined },
    dispatch: async () => {
      s.setConfig(RULE);
      await s.cycles(2); // the monitor reads the config again at each thread phase
      throw new Error("the turn fails");
    },
  });
  s.clock.t += 1000;
  await s.until(() => s.deadLetters().length === 1, "the alert");
  assert.deepEqual([s.contexts.length, s.api.commentAdds()], [1, []]);
});

test("731 thread apology: where no email rule holds in threads, Comms isn't asked who the author is", { skip }, async (t) => {
  for (const config of [{ allowEmailDomains: undefined }, { allowEmailDomainsDmOnly: true }]) {
    const queue = leftMention({ state: "processing", claimedAt: T0 - 30_000, attempts: 6, turnStart: { claimedAt: T0 - 30_000, objIndex: 0 } });
    const nothingUnread = () => ({ data: [], version: 1 });
    const s = await mentions(t, [at(0, STRANGER)], { users: [], at: { [peerOf(1)]: 0 }, queue, config: { ...config, groupPolicy: "allowlist" }, over: { "threads/get_unread": nothingUnread, "conversations/get_unread": nothingUnread } });
    await s.until(() => s.deadLetters().length === 1, "the alert");
    assert.deepEqual([s.api.commentAdds().length, s.count("workspace_users/get")], [1, 0]);
    s.stop();
  }
});

test("731 thread: a key set after the start counts in the sweep: an outsider's mention is dropped, not held", { skip }, async (t) => {
  const s = await mentions(t, [at(0, STRANGER)], { users: [user(STRANGER, "c@evil.example")], config: { allowEmailDomains: undefined }, fail: { "threads/get_unread": true } });
  s.setConfig(RULE);
  await s.cycles(2);
  s.api.fail = {};
  await passedThread(s, 0);
  assert.deepEqual([s.contexts, s.threadItems()], [[], []]);
  assert.ok(s.logs.some((l) => l.endsWith("their email is not on an allowed domain")), s.logs.join("\n"));
});

test("731: without the key nothing asks who a person is before a mention or a DM is answered", { skip }, async (t) => {
  const s = await mentions(t, [at(0, STRANGER)], { users: [], config: { allowEmailDomains: undefined }, conversations: { [idOf(1)]: dmWith(STRANGER, [row(0, STRANGER)]) }, fail: { "workspace_users/get": true } });
  await s.until(() => s.items().filter((i) => i.state === "done").length === 2, "both answered");
  assert.equal(s.contexts.length, 2);
});
