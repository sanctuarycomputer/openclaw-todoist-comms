// comms-plugin-758: rules of the email domains (comms-plugin-731, comms-plugin-757; contract comms-channel 1.4 §3) that the
// code kept and no test held. Each test here fails when its rule alone is broken.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { domainsOf, judge } from "../src/access.js";
import { createBotSenders } from "../src/bot-senders.js";
import { createDmReports } from "../src/dm-reports.js";
import { answerableTo, createDms, gateSection } from "../src/dms.js";
import { MUTE_FILE_NAME } from "../src/mutes.js";
import { createOwnPosts } from "../src/own-posts.js";
import { createPosters } from "../src/posters.js";
import { skip } from "./sdk-stubs.js";
import { BOT, OWNER, STRANGER, WORKSPACE, dmWith, fakeComms, idOf, peerOf } from "./fake-comms.js";
import { MENTION, T0, THREAD, comment, fresh, start } from "./thread-harness.js";

const LOOKUP = "workspace_users/get";
const DOMAINS = ["one.example"];
const user = (id, email, over = {}) => ({ id, full_name: `User ${id}`, email, user_type: "USER", is_agent: false, removed: false, ...over });
const ME = user(BOT, "bot@one.example");
const row = (obj_index, creator) => ({ id: idOf(100 + obj_index), obj_index, creator, creator_name: `User ${creator}`, posted_ts: T0 / 1000 - 5, content: `text ${obj_index}`, system_message: null, deleted: false });
const RULE = { dmPolicy: "open", allowFrom: ["*", String(OWNER)], groupPolicy: "open", allowEmailDomains: DOMAINS };

test("758 lookup: a failed one is tried again 30 seconds later, and not a millisecond before", async () => {
  let asked = 0;
  let t = T0;
  const bots = createBotSenders({ client: { getWorkspaceUsers: async () => { asked++; throw new Error("503"); } }, log: () => {}, now: () => t, env: {} });
  const ask = () => bots.prime([5], undefined, { people: true });
  await ask();
  t += 29_999; // written out, as the contract has it: the constant itself would move with a wrong one
  await ask();
  assert.equal(asked, 1, "too early");
  t += 1;
  await ask();
  assert.equal(asked, 2, "too late");
});

test("758 rule: an entry with a * matches nobody", () => {
  for (const entry of ["*", "*.one.example", "*one.example", "one.*", "o*e.example", "one.*.example"]) {
    const domains = domainsOf({ allowEmailDomains: [entry] });
    for (const email of ["a@one.example", "a@mail.one.example", "a@one.mail.example", "a@elsewhere.example"]) {
      assert.equal(judge({ email, user_type: "USER" }, { listed: false, domains }), false, `${email} by ${entry}`);
    }
  }
});

test("758 gate: somebody not known yet is not told as let in, and a listed account that is removed is taken off the list", () => {
  const section = { dmPolicy: "open", allowFrom: ["*", 7], groupPolicy: "open", groupAllowFrom: [8], allowEmailDomains: DOMAINS };
  const told = (isGroup, senderId, person) => {
    const g = gateSection(section, { isGroup, senderId, person });
    return isGroup ? [g.allowFrom, g.groupAllowFrom] : g.allowFrom;
  };
  assert.deepEqual(told(false, 5, undefined), ["7"], "a DM, not known yet");
  assert.deepEqual(told(true, 5, undefined), [["7", "8"], ["7", "8"]], "a thread, not known yet");
  assert.deepEqual(told(false, 7, undefined), ["7"], "a listed one stays, known or not");
  const removed = { email: "a@one.example", user_type: "USER", removed: true };
  assert.deepEqual(told(false, 7, removed), [], "a DM, listed and removed");
  assert.deepEqual(told(true, 8, removed), [["7"], ["7"]], "a thread, listed and removed");
});

test("758 answer: a turn's answer is refused while Comms can't say who the DM's person is, and posted once it can", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "commsag-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = T0;
  const now = () => clock;
  const log = () => {};
  const api = fakeComms({ conversations: { [idOf(1)]: dmWith(STRANGER, []) }, users: [ME, user(STRANGER, "c@one.example")], fail: { [LOOKUP]: true }, now });
  const { reply } = createPosters({
    client: api.client, dms: createDms({ client: api.client, workspaceId: WORKSPACE, botUserId: String(BOT), log, now }), owners: new Set([String(OWNER)]),
    answered: answerableTo(RULE, createBotSenders({ client: api.client, log, now, env: {} })),
    ownPosts: createOwnPosts({ path: join(dir, "own-posts.json"), now, log }), guards: {}, botUserId: String(BOT), log, now,
  });
  await assert.rejects(reply(peerOf(1), "the answer"), /nothing was sent/, "the answer went out");
  assert.deepEqual(api.posts(), []);
  api.fail = {};
  clock += 10 * 60_000; // well past the next try, whose 30 seconds the lookup test holds
  await reply(peerOf(1), "the answer");
  assert.deepEqual(api.posts().map((p) => p.content), ["the answer"]);
});

test("758 DM: somebody listed only in groupAllowFrom, on no allowed domain, gets nothing in a DM", { skip }, async (t) => {
  const s = await start(t, { conversations: { [idOf(1)]: dmWith(STRANGER, [row(0, STRANGER)]) }, users: [ME, user(STRANGER, "c@evil.example")], config: { ...RULE, groupAllowFrom: [String(STRANGER)] } });
  await s.until(() => s.cursors.getCursor("conversations", peerOf(1)) === 0, "the DM's cursor past the message");
  await s.polls(2);
  assert.deepEqual([s.contexts, s.api.posts(), s.api.reactions(), s.items()], [[], [], [], []], "they were answered");
});

for (const [where, list, unread, muted, cursor] of [
  ["DM", "conversations/get_unread", { conversations: { [idOf(1)]: dmWith(STRANGER, [row(0, STRANGER)]) } }, "conversations", (s) => s.cursors.getCursor("conversations", peerOf(1))],
  ["thread", "threads/get_unread", { threads: { [THREAD]: fresh({ creator: OWNER, comments: [comment(0, { creator: STRANGER, creator_name: "User C", content: `${MENTION} hello` })] }) } }, "threads", (s) => s.cursor()],
]) {
  test(`758 mute: in a muted ${where} a message from somebody not known yet is dropped, not held`, { skip }, async (t) => {
    // Nothing is listed unread until the mute file is there: the folder is made by start().
    const s = await start(t, { ...unread, users: [ME], config: RULE, fail: { [LOOKUP]: true }, over: { [list]: () => ({ data: [], version: 1 }) } });
    const entry = { kind: "dm", reason: "spend", mutedAt: "2026-11-10T00:00:00Z", until: null, by: "spend-guard" };
    writeFileSync(join(s.dir, MUTE_FILE_NAME), JSON.stringify({ version: 1, conversations: {}, threads: {}, [muted]: { [peerOf(1)]: entry } }));
    s.clock.t += 10_000; // the file is looked at again at most this often
    delete s.api.over[list];
    await s.until(() => cursor(s) === 0 || s.logs.some((l) => /\bheld /.test(l)), "dropped or held");
    assert.deepEqual(s.logs.filter((l) => /\bheld /.test(l)), [], "held");
    assert.ok(s.logs.some((l) => l.includes(" in muted ")), s.logs.join("\n"));
    assert.deepEqual([cursor(s), s.items()], [0, []]);
  });
}

for (const [what, before, once] of [
  ["whose person wasn't known", (g) => { g.known = undefined; }, (g) => { g.known = true; }],
  ["whose post failed", (g) => { g.result = "failed"; }, (g) => { g.result = "sent"; g.t += 10 * 60_000; }],
]) {
  test(`758 reports: two retryGaps at once post each gap ${what} once`, async () => {
    const g = { known: true, result: "sent", t: T0, posts: [] };
    const turn = () => new Promise((resolve) => setImmediate(resolve)); // so that both are under way before either is done
    const reports = createDmReports({
      alert: async (text, { onResult }) => { await turn(); g.posts.push(/\d+(?= Comms message)/.exec(text)[0]); onResult(g.result); },
      owners: { has: () => g.known, prime: turn }, botSenders: { isBot: () => false, person: () => undefined }, defaultTo: null, log: () => {}, now: () => g.t,
    });
    before(g);
    // Two, since the second is still waiting while the first is posted.
    for (const to of [1, 2]) await reports.report({ kind: "gap", peer: "p", other: 5, from: 1, to });
    g.posts = [];
    once(g);
    await Promise.all([reports.retryGaps(), reports.retryGaps()]);
    assert.deepEqual(g.posts.sort(), ["1", "2"], "posted by both"); // how many messages each gap has
    await reports.retryGaps();
    assert.equal(g.posts.length, 2, "nor again later");
  });
}
