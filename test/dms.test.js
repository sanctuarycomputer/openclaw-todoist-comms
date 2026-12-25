// Which conversations the bot may read and answer (src/dms.js), on 481's recorded answers.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { answerableTo, botIdOf, createDms, ownersOf, postableTo, startNotes } from "../src/dms.js";
import { toPeer } from "../comms-api/ids.js";

const body = (name) => JSON.parse(readFileSync(new URL(`../comms-api/fixtures/${name}.json`, import.meta.url), "utf8")).response.body;
const DM = body("getone");
const OPEN_CHANNEL = body("open-channel")[0];
const OWNER = 1000003;
const BOT = 1000001;
const THIRD = 1000009;
const MINUTE = 60_000;

/** A gate on a fake client: `answers` are given in order, the last one repeated; a function is called. */
function setup({ botUserId = String(BOT), workspaceId = DM.workspace_id, answers = [DM] } = {}) {
  const s = { asked: [], logs: [], t: 1_700_000_000_000 };
  const client = {
    getConversation: async (id, signal) => {
      s.asked.push([id, signal]);
      const a = answers[Math.min(s.asked.length, answers.length) - 1];
      return typeof a === "function" ? a() : a;
    },
  };
  s.dms = createDms({ client, botUserId, workspaceId, log: (m) => s.logs.push(m), now: () => s.t });
  return s;
}

test("481's recorded DM is a DM, with the other person and the last index", async () => {
  const s = setup();
  const signal = new AbortController().signal;
  assert.deepEqual(await s.dms.check(DM.id, signal), { dm: true, other: OWNER, why: null, field: null, lastObjIndex: 2 });
  assert.deepEqual(s.asked, [[DM.id, signal]]);
  assert.deepEqual(s.logs, []);
});

test("a DM with someone else is a DM, and says who", async () => {
  const s = setup({ answers: [{ ...DM, user_ids: [BOT, THIRD], title: "" }] });
  const { dm, other } = await s.dms.check(DM.id);
  assert.deepEqual([dm, other], [true, THIRD]);
});

const { private: _private, ...noPrivate } = DM;
const { user_ids: _users, ...noUsers } = DM;
const { title: _title, ...noTitle } = DM;
for (const [what, conversation, why] of [
  ["481's second conversation (titled, open, the same two people)", OPEN_CHANNEL, /not private/],
  ["the same, but private", { ...OPEN_CHANNEL, private: true }, /title/],
  ["the same, but untitled", { ...OPEN_CHANNEL, title: null }, /not private/],
  ["a third member", { ...DM, user_ids: [OWNER, BOT, THIRD] }, /two people/],
  ["the bot alone", { ...DM, user_ids: [BOT] }, /two people/],
  ["the bot twice", { ...DM, user_ids: [BOT, BOT] }, /two people/],
  ["two people without the bot", { ...DM, user_ids: [OWNER, THIRD] }, /two people/],
  ["user_ids null", { ...DM, user_ids: null }, /two people/],
  ["user_ids missing", noUsers, /two people/],
  ["user_ids a string", { ...DM, user_ids: `${OWNER},${BOT}` }, /two people/],
  ["the other id a string", { ...DM, user_ids: [String(OWNER), BOT] }, /two people/],
  ["the bot's id a string", { ...DM, user_ids: [OWNER, String(BOT)] }, /two people/],
  ["private missing", noPrivate, /not private/],
  ['private "true"', { ...DM, private: "true" }, /not private/],
  ['title "x"', { ...DM, title: "x" }, /title/],
  ["title missing", noTitle, /title/],
  ["title a number", { ...DM, title: 0 }, /title/],
  ["an answer that is null", null, /not private/],
]) {
  test(`not a DM: ${what}`, async () => {
    const s = setup({ answers: [conversation] });
    const got = await s.dms.check("ChyCUp9UYyV81RghCT4za");
    assert.equal(got.dm, false);
    assert.equal(got.other, null);
    assert.match(got.why, why);
  });
}

for (const botUserId of ["1e6", "01000001", "abc", "", " 1000001", "1000001.0", "-5", "0", "99999999999999999999", undefined, 1.5]) {
  test(`no conversation is a DM when the bot's id is ${JSON.stringify(botUserId)}`, async () => {
    const s = setup({ botUserId: botUserId === undefined ? null : botUserId });
    const got = await s.dms.check(DM.id);
    assert.equal(got.dm, false);
    assert.match(got.why, /bot's user id/);
    assert.deepEqual(s.asked, [], "nothing to ask for");
  });
}

test("botIdOf takes an integer, or its digits as config gives them", () => {
  assert.equal(botIdOf(BOT), BOT);
  assert.equal(botIdOf("1000001"), BOT);
  assert.equal(botIdOf([BOT]), null, "a list is neither");
  assert.equal(botIdOf(BigInt(BOT)), null);
});

test("an answer is kept for 10 minutes, then asked again: a DM that gained a title is refused", async () => {
  const s = setup({ answers: [DM, { ...DM, title: "x" }] });
  assert.equal((await s.dms.check(DM.id)).dm, true);
  s.t += 10 * MINUTE - 1;
  assert.equal((await s.dms.check(DM.id)).dm, true);
  assert.equal(s.asked.length, 1);
  s.t += 1;
  assert.equal((await s.dms.check(DM.id)).dm, false);
  assert.equal(s.asked.length, 2);
});

test("a refusal is kept, and logged, once per 10 minutes", async () => {
  const s = setup({ answers: [OPEN_CHANNEL] });
  for (let i = 0; i < 3; i++) await s.dms.check(OPEN_CHANNEL.id);
  assert.deepEqual([s.asked.length, s.logs.length], [1, 1]);
  assert.match(s.logs[0], new RegExp(`^conversation conv:${toPeer(OPEN_CHANNEL.id)} is not a DM.*not private`));
  s.t += 10 * MINUTE;
  await s.dms.check(OPEN_CHANNEL.id);
  assert.deepEqual([s.asked.length, s.logs.length], [2, 2]);
});

for (const [what, user_ids] of [["a string id", [String(OWNER), BOT]], ["the bot twice", [BOT, BOT]], ["the bot alone", [BOT]], ["no user_ids", null]]) {
  test(`a refusal for ${what} is kept, and logged once, like any other`, async () => {
    const s = setup({ answers: [{ ...DM, user_ids }] });
    for (let i = 0; i < 3; i++) await s.dms.check(DM.id);
    assert.deepEqual([s.asked.length, s.logs.length], [1, 1]);
  });
}

test("two checks of one conversation at once give one answer and one log line", async () => {
  const s = setup({ answers: [OPEN_CHANNEL] });
  const [a, b] = await Promise.all([s.dms.check(OPEN_CHANNEL.id), s.dms.check(OPEN_CHANNEL.id)]);
  assert.equal(a, b);
  assert.equal(s.logs.length, 1);
});

test("a clock set back does not keep an answer for longer", async () => {
  const s = setup();
  await s.dms.check(DM.id);
  s.t -= 1;
  await s.dms.check(DM.id);
  assert.equal(s.asked.length, 2);
});

test("a kept answer can't be changed by whoever was given it", async () => {
  const s = setup();
  const got = await s.dms.check(DM.id);
  assert.throws(() => { got.other = THIRD; }, TypeError);
  assert.equal((await s.dms.check(DM.id)).other, OWNER);
});

test("each conversation has its own answer", async () => {
  const s = setup({ answers: [OPEN_CHANNEL, DM] });
  assert.equal((await s.dms.check(OPEN_CHANNEL.id)).dm, false);
  assert.equal((await s.dms.check(DM.id)).dm, true);
});

test("a failed lookup throws and is not kept", async () => {
  const s = setup({ answers: [() => { throw new Error("503"); }, DM] });
  await assert.rejects(s.dms.check(DM.id), /503/);
  assert.equal((await s.dms.check(DM.id)).dm, true);
  assert.equal(s.asked.length, 2);
});

test("a failed refresh does not fall back on the old answer", async () => {
  const s = setup({ answers: [DM, () => { throw new Error("503"); }] });
  await s.dms.check(DM.id);
  s.t += 10 * MINUTE;
  await assert.rejects(s.dms.check(DM.id), /503/);
});

test("lastObjIndex is null unless the answer has an index, an integer from 0", async () => {
  for (const [last_obj_index, want] of [["2", null], [1.5, null], [-4, null], [null, null], [undefined, null], [0, 0]]) {
    const s = setup({ answers: [{ ...DM, last_obj_index }] });
    assert.equal((await s.dms.check(DM.id)).lastObjIndex, want, String(last_obj_index));
  }
});

test("owners: allowFrom under every policy but disabled, as strings", () => {
  for (const dmPolicy of ["allowlist", "open", "pairing", undefined]) {
    assert.deepEqual([...ownersOf({ dmPolicy, allowFrom: [OWNER, "1000009"] })], ["1000003", "1000009"], String(dmPolicy));
  }
  assert.equal(ownersOf({ dmPolicy: "disabled", allowFrom: [OWNER] }).size, 0);
  for (const allowFrom of [undefined, null, [], "*"]) {
    assert.equal(ownersOf({ dmPolicy: "open", allowFrom }).has(String(OWNER)), false, JSON.stringify(allowFrom));
  }
  assert.equal(ownersOf(undefined).size, 0);
  assert.deepEqual([...ownersOf({ allowFrom: [null, undefined, OWNER, [BOT]] })], ["1000003"], "an entry that is no id names nobody");
});

test("postableTo: the people in allowFrom, whatever dmPolicy says, as strings", () => {
  for (const dmPolicy of ["allowlist", "open", "disabled", undefined]) assert.deepEqual([...postableTo({ dmPolicy, allowFrom: [1000003, "7", null] })], ["1000003", "7"]);
  for (const section of [undefined, {}, { allowFrom: "1000003" }]) assert.deepEqual([...postableTo(section)], []);
});

test("startNotes: what in the config means someone gets no answer, a line each", () => {
  // Each config names the owner, so the note for an allowFrom that names nobody (comms-plugin-510) stays out of these.
  const notes = (config, botUserId = "1000001") => startNotes({ config: { allowFrom: ["1000003"], ...config }, botUserId });
  assert.deepEqual(notes({ dmPolicy: "allowlist" }), []);
  for (const dmPolicy of ["open", "pairing", undefined]) {
    assert.deepEqual(notes({ dmPolicy }), [`dmPolicy is ${dmPolicy ?? "not set"}: the bot answers only the people in allowFrom (anyone else needs dmPolicy open and "*" in allowFrom)`]);
  }
  assert.deepEqual(notes({ dmPolicy: "disabled" }), ["dmPolicy is disabled: the bot answers nobody"]);
  assert.deepEqual(notes({ dmPolicy: "allowlist" }, "stacksbot"), ["the bot's user id in the config is not an integer: no conversation can be read or answered"]);
  assert.equal(notes({ dmPolicy: "open" }, "1e6").length, 2);
});

// ------------------------------------------------------------------- comms-plugin-510

test("510: allowFrom entries are trimmed and a todoist-comms: prefix stripped, in ownersOf and postableTo alike", () => {
  const allowFrom = [` ${OWNER} `, `todoist-comms:${THIRD}`, " todoist-comms: 7 ", "todoist-comms:", "  ", "*"];
  assert.deepEqual([...ownersOf({ allowFrom })], ["1000003", "1000009", "7", "*"]);
  assert.deepEqual([...postableTo({ allowFrom })], ["1000003", "1000009", "7", "*"]);
  assert.deepEqual([...ownersOf({ allowFrom: [OWNER, "slack:1000003", "Todoist-Comms:9"] })], ["1000003", "slack:1000003", "Todoist-Comms:9"], "another prefix, or this one in other letters, is kept: nothing is case-folded (contract 1.0 §4)");
});

test("510: when no usable entry is left in allowFrom, the start log says the bot answers nobody", () => {
  const NOBODY = "allowFrom names nobody the bot can answer (no entry is a Comms user id): the bot answers nobody";
  const notes = (config) => startNotes({ config: { dmPolicy: "allowlist", ...config }, botUserId: String(BOT) });
  for (const allowFrom of [undefined, null, [], ["*"], ["  "], ["todoist-comms:"], ["todoist-comms:*"], ["abc", "1e6", "-3", "01000003"], "1000003"]) {
    assert.deepEqual(notes({ allowFrom }), [NOBODY], JSON.stringify(allowFrom));
  }
  for (const allowFrom of [[OWNER], [" 1000003 "], ["*", "todoist-comms:1000003"]]) assert.deepEqual(notes({ allowFrom }), [], JSON.stringify(allowFrom));
  // disabled already says the bot answers nobody, once.
  assert.deepEqual(startNotes({ config: { dmPolicy: "disabled", allowFrom: [] }, botUserId: String(BOT) }), ["dmPolicy is disabled: the bot answers nobody"]);
});

test("510: a refusal names the getone field that decided it", async () => {
  for (const [conversation, field] of [
    [{ ...DM, private: false }, "private"],
    [noPrivate, "private"],
    [null, "private"],
    [{ ...DM, title: "x" }, "title"],
    [{ ...DM, user_ids: [OWNER, BOT, THIRD] }, "user_ids"],
    [noUsers, "user_ids"],
  ]) {
    const s = setup({ answers: [conversation] });
    assert.equal((await s.dms.check(DM.id)).field, field, JSON.stringify(conversation));
  }
  assert.equal((await setup({ botUserId: "abc" }).dms.check(DM.id)).field, "botUserId");
  assert.equal((await setup().dms.check(DM.id)).field, null, "a DM has none");
});

// ------------------------------------------------------------------- comms-plugin-677

const ANYONE = [["*"], [" * "], ["*", OWNER]];

test("677: dmPolicy open with * in allowFrom: the bot answers anybody", () => {
  for (const allowFrom of ANYONE) {
    for (const rule of [ownersOf, answerableTo]) {
      const people = rule({ dmPolicy: "open", allowFrom });
      for (const id of [OWNER, THIRD]) assert.equal(people.has(String(id)), true, `${rule.name} ${JSON.stringify(allowFrom)} ${id}`);
    }
  }
});

for (const dmPolicy of ["allowlist", "pairing", "disabled", undefined, "OPEN"]) {
  test(`677: * names nobody when dmPolicy is ${dmPolicy}`, () => {
    for (const allowFrom of ANYONE) {
      for (const rule of [ownersOf, answerableTo]) assert.equal(rule({ dmPolicy, allowFrom }).has(String(THIRD)), false, `${rule.name} ${JSON.stringify(allowFrom)}`);
    }
  });
}

test("677: open without a bare * answers the listed people only; openclaw's gate takes no prefixed * either", () => {
  for (const allowFrom of [[OWNER], ["todoist-comms:*"], ["**"], [["*"]], "*"]) {
    for (const rule of [ownersOf, answerableTo]) assert.equal(rule({ dmPolicy: "open", allowFrom }).has(String(THIRD)), false, `${rule.name} ${JSON.stringify(allowFrom)}`);
  }
});

test('677: a "*" is never somebody to post to, whatever the policy', () => {
  for (const dmPolicy of ["open", "allowlist", "disabled", undefined]) {
    for (const allowFrom of ANYONE) assert.equal(postableTo({ dmPolicy, allowFrom }).has(String(THIRD)), false, `${dmPolicy} ${JSON.stringify(allowFrom)}`);
  }
  assert.equal(postableTo({ dmPolicy: "open", allowFrom: ["*", OWNER] }).has(String(OWNER)), true);
});

test("677: disabled answers nobody, and lets the answer of a running turn out to the listed people only", () => {
  const section = { dmPolicy: "disabled", allowFrom: ["*", OWNER] };
  assert.deepEqual([OWNER, THIRD].map((id) => [ownersOf(section).has(String(id)), answerableTo(section).has(String(id))]), [[false, true], [false, false]]);
});

test("677: the start notes of open DMs: none with an id listed, and that no alert can arrive without one", () => {
  const notes = (allowFrom) => startNotes({ config: { dmPolicy: "open", allowFrom }, botUserId: String(BOT) });
  assert.deepEqual(notes(["*", OWNER]), []);
  assert.deepEqual(notes(["*"]), ['allowFrom lists nobody by id: the bot answers anybody\'s DM, but no alert, tool send or cron delivery can reach a DM (list the ops target\'s person beside "*")']);
  assert.equal(notes(["todoist-comms:*"]).length, 2);
});

for (const [what, workspace_id] of [["another workspace", Number(`${DM.workspace_id}9`)], ["no workspace named", undefined], ["null for its workspace", null]]) {
  test(`677: a DM with ${what} is refused, and says which field decided it`, async () => {
    const s = setup({ answers: [{ ...DM, workspace_id }] });
    const { dm, other, why, field } = await s.dms.check(DM.id);
    assert.deepEqual([dm, other, why, field], [false, null, "not in the configured workspace", "workspace_id"]);
  });
}

test("677: the workspace is compared as text, since config may hold it as a string", async () => {
  assert.equal((await setup({ workspaceId: String(DM.workspace_id) }).dms.check(DM.id)).dm, true);
});

test("677: a gate that was given no workspace lets no DM in, one that names none included", async () => {
  for (const workspaceId of [null, undefined]) {
    for (const workspace_id of [null, undefined, DM.workspace_id]) {
      const dms = createDms({ client: { getConversation: async () => ({ ...DM, workspace_id }) }, botUserId: String(BOT), workspaceId, log: () => {} });
      assert.equal((await dms.check(DM.id)).dm, false, `${workspaceId} ${workspace_id}`);
    }
  }
});
