// The state, mute, bots and wake names of contract comms-channel 1.1 (§8, §9, §11), on its hex peers.
import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MUTE_FILE_NAME, muteFilePath, createMuteList } from "../src/mutes.js";
import { writeBots, subjectOfPeer } from "../src/urgent-wakes.js";
import { createLoopBreaker, loopAlertText, LOOP_BREAKER_BY } from "../src/loop-breaker.js";
import { createQueueStore } from "../src/queue.js";
import { createConsumer, MAX_ATTEMPTS } from "../src/consumer.js";
import { parseTarget, resolveOutboundTarget } from "../src/routing.js";
import * as FL from "../src/failure-line.js";
import { createBotSenders, MISS_REFRESH_MS, USERS_TTL_MS } from "../src/bot-senders.js";

const tempDirs = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "comms483-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-11T12:00:00Z");
// A peer is 32 lowercase hex characters (contract comms-channel 1.0 §4); P(9) is a short way to write one.
const P = (n) => `0000000000007000a${String(n).padStart(15, "0")}`;

const fixtureWakes = readFileSync(new URL("./fixtures/contract/wakes-comms-sample.jsonl", import.meta.url), "utf8")
  .trim().split("\n").map((l) => JSON.parse(l));

/** Spy on process.stdout for STACKSBOT_FAILURE lines while `fn` runs. */
const FAILURE_PREFIX = "STACKSBOT_FAILURE ";

async function failureLinesDuring(fn) {
  const realWrite = process.stdout.write;
  const seen = [];
  process.stdout.write = function (chunk, ...rest) {
    // A failure line starts with the prefix (failure-line.js PREFIX). Matching anywhere in the chunk would also catch
    // the test runner's own report, which carries this file's test names, when it shares stdout (CI, Node 24).
    if (typeof chunk === "string" && chunk.startsWith(FAILURE_PREFIX)) { seen.push(chunk); return true; }
    return realWrite.call(this, chunk, ...rest);
  };
  try {
    await fn();
  } finally {
    process.stdout.write = realWrite;
  }
  return seen;
}

/** A loop breaker over a real mute file; `trip()` runs three turns 1 s apart, the third trips (maxTurns 2). */
function breaker({ neverMute, notify = async () => ({ messageId: "4242", dm: true }) } = {}) {
  const dir = tempDir();
  const clock = { t: NOW };
  const wakes = [];
  const mutes = createMuteList({ path: join(dir, MUTE_FILE_NAME), neverMute, log: () => {}, now: () => clock.t });
  const b = createLoopBreaker({
    mutes, notify, config: { enabled: true, maxTurns: 2, windowMinutes: 30, muteHours: 6 }, log: () => {}, now: () => clock.t,
    env: { OPENCLAW_STATE_DIR: dir }, appendWake: (row) => { wakes.push(row); return true; },
  });
  const trip = async (peerId) => {
    const verdicts = [];
    const [kind, peerKind] = peerId.startsWith("thread:") ? ["thread", "thread"] : ["conv", "dm"];
    for (let i = 0; i < 3; i++) {
      verdicts.push(await b.admit({ id: `x${i}`, kind, peerId, senderId: 99, senderName: "Help Desk" }, { kind: peerKind }));
      clock.t += 1000;
    }
    return verdicts;
  };
  return { dir, mutes, wakes, trip };
}

test("483 N1: the mute file is comms-muted.json", () => {
  assert.equal(MUTE_FILE_NAME, "comms-muted.json");
  assert.equal(muteFilePath({ OPENCLAW_STATE_DIR: "/data/.openclaw" }), "/data/.openclaw/comms-muted.json");
});

test("483 N2: the bots snapshot is urgent/bots-comms.json", () => {
  const dir = tempDir();
  assert.equal(writeBots(["Ab3x"], { env: { OPENCLAW_STATE_DIR: dir }, nowMs: NOW }), true);
  assert.deepEqual(readdirSync(join(dir, "urgent")), ["bots-comms.json"]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "urgent", "bots-comms.json"), "utf8")), { at: new Date(NOW).toISOString(), ids: ["Ab3x"] });
});

/** One muting trip of one DM whose Critical posted a DM with an id. → its wake. */
async function mutingWake() {
  const s = breaker();
  await s.trip(`conv:${P(1349360)}`);
  assert.equal(s.wakes.length, 1, "one wake per trip");
  return s.wakes[0];
}

test("483 N3: a muting trip's wake is a floor, signal 8 row for comms:conv:<id>", async () => {
  const w = await mutingWake();
  assert.equal(w.subject, `comms:conv:${P(1349360)}`);
  assert.equal(w.id, `8:comms:conv:${P(1349360)}:${Date.parse(w.at)}`);
  assert.equal(w.source, "floor");
  assert.equal(w.signal, 8);
});

test("553 N3b: the wake names the Critical's DM as its Comms anchor, and no Twist message", async () => {
  const w = await mutingWake();
  assert.deepEqual([w.dm_posted, w.dm_service, w.anchors], [true, "comms", { comms: "4242" }]);
  assert.equal("message_id" in w, false, "message_id is Twist's (comms-channel 1.1 §10)");
});

test("483 N3c: the wake's writer is comms-loop-breaker", async () => {
  const w = await mutingWake();
  assert.equal(w.facts.by, "comms-loop-breaker");
  assert.equal(LOOP_BREAKER_BY, "comms-loop-breaker");
});

test("483 N3d: the wake's lever is mute-conversation with channel comms, and its fields are the fixture's", async () => {
  const w = await mutingWake();
  assert.equal(w.facts.lever, "mute-conversation");
  assert.deepEqual(w.facts.lever_args, { channel: "comms", conversation: P(1349360) });
  const muting = fixtureWakes[2];
  assert.deepEqual(Object.keys(w).sort(), Object.keys(muting).sort(), "the contract fixture's fields");
  assert.deepEqual(Object.keys(w.facts).sort(), Object.keys(muting.facts).sort());
});

test("483 N4: a protected trip's wake proposes, with nothing to undo, as the fixture's second row", async () => {
  const s = breaker({ neverMute: [`conv:${P(1349360)}`] });
  await s.trip(`conv:${P(1349360)}`);
  const [w] = s.wakes;
  const protectedRow = fixtureWakes[1];
  assert.deepEqual([w.facts.by, w.facts.lever, w.facts.lever_args, w.facts.outcome, w.anchors], ["comms-loop-breaker", "propose", {}, "protected", { comms: "4242" }]);
  assert.deepEqual([protectedRow.facts.lever, protectedRow.facts.lever_args], ["propose", {}]);
});

test("483 N5: subjects are comms:", () => {
  assert.equal(subjectOfPeer(`conv:${P(1349360)}`), `comms:conv:${P(1349360)}`);
});

test("483 N6: alert text names comms-muted.json, the mute CLI's comms channel and channels.todoist-comms", () => {
  const muted = loopAlertText({ peerId: `conv:${P(5)}`, kind: "dm", senderName: "A", turns: 41, minutes: 30, outcome: "muted", untilMs: NOW });
  assert.match(muted, /comms-muted\.json/);
  assert.match(muted, new RegExp(`node scripts/twist-mute\\.mjs unmute ${P(5)} --channel comms`));
  assert.match(loopAlertText({ peerId: `conv:${P(5)}`, kind: "dm", turns: 41, minutes: 30, outcome: "protected" }), /channels\.todoist-comms\.neverMute/);
  for (const outcome of ["muted", "memory-only", "held", "protected"]) {
    const t = loopAlertText({ peerId: `conv:${P(5)}`, kind: "dm", turns: 41, minutes: 30, outcome, untilMs: NOW, why: "x", heldSince: "y" });
    assert.doesNotMatch(t, /twist-muted|channels\.twist/, outcome);
  }
});

test("483 N6b: the mute list's warning and refusal name channels.todoist-comms.neverMute", () => {
  const dir = tempDir();
  const path = join(dir, MUTE_FILE_NAME);
  const entry = { kind: "dm", reason: "x", mutedAt: new Date(NOW).toISOString(), until: null, by: "spend-guard" };
  writeFileSync(path, JSON.stringify({ version: 1, conversations: { [P(5)]: entry }, threads: {} }));
  const logs = [];
  const mutes = createMuteList({ path, neverMute: [`conv:${P(5)}`], log: (m) => logs.push(m), now: () => NOW });
  assert.equal(mutes.isMuted(`conv:${P(5)}`), false);
  assert.match(logs.find((l) => l.startsWith("WARNING")) ?? "", /it is in channels\.todoist-comms\.neverMute and is always answered/);
  assert.equal(mutes.mute(`conv:${P(5)}`, entry).why, "protected (channels.todoist-comms.neverMute)");
});

test("556 F1: a dead letter writes one comms-inbox-dead-letter line to stdout", async () => {
  const dir = tempDir();
  const queue = createQueueStore(join(dir, "queue.json"));
  await queue.load();
  await queue.enqueueAll([{
    id: "conv-msg:1", kind: "conv", peerId: `conv:${P(1)}`, conversationId: 1, messageId: 500, objIndex: 0, senderId: 7, senderName: "A",
    content: "hi", postedTs: NOW / 1000, firstSightBacklog: false, state: "queued", attempts: MAX_ATTEMPTS - 1, nextAttemptAt: 0, enqueuedAt: NOW,
  }], NOW);
  const alerts = [];
  const consumer = createConsumer({
    queue, botUserId: 1, now: () => NOW, log: () => {},
    classifyPeer: async () => "dm",
    admission: async () => ({ admit: true, admission: "dispatch", commandAuthorized: false }),
    runTurn: async () => { throw new Error("socket hang up"); },
    probe: async () => false,
    react: async () => {},
    alert: async (text) => { alerts.push(text); },
    replyInPlace: async () => {},
  });
  const lines = await failureLinesDuring(async () => { await consumer.tick(); await consumer.idle(); });
  assert.equal(queue.itemsInState("failed").length, 1, "the item was dead-lettered");
  assert.equal(alerts.length, 1, "and alerted, as before");
  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith(FAILURE_PREFIX));
  const parsed = FL.parseFailureLines([{ timestamp: new Date(NOW).toISOString(), message: lines[0] }]);
  assert.equal(parsed.malformed.count, 0, JSON.stringify(parsed.malformed));
  assert.equal(parsed.lines.length, 1);
  assert.equal(parsed.lines[0].line.source, "comms-inbox-dead-letter");
});

test("556 F2: a loop-breaker trip writes one comms-inbox-loop-breaker line to stdout", async () => {
  const s = breaker();
  const lines = await failureLinesDuring(() => s.trip(`conv:${P(1349360)}`));
  assert.equal(s.wakes.length, 1, "the trip happened");
  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith(FAILURE_PREFIX));
  const parsed = FL.parseFailureLines([{ timestamp: new Date(NOW + 1000).toISOString(), message: lines[0] }]);
  assert.equal(parsed.malformed.count, 0, JSON.stringify(parsed.malformed));
  assert.equal(parsed.lines.length, 1);
  assert.equal(parsed.lines[0].line.source, "comms-inbox-loop-breaker");
});

test("483 N7: the guard and alert modules name no Twist file, config key, subject or writer", () => {
  // The alert header and the inbox alert bodies keep their Twist words until milestone 2: home's failure-log selectors
  // (test/fixtures/failure-log/twist-selectors.json) pin them, and milestone 2 moves them with the Comms sources.
  // identity.test.js holds every file in src/ to those pinned strings.
  const files = ["consumer.js", "ops-alert.js", "loop-breaker.js", "mutes.js", "bot-senders.js", "urgent-wakes.js", "monitor.js"];
  const banned = /twist-muted|channels\.twist\b|["'`]bots\.json|`twist:|["'`]twist:|twist-loop-breaker|TWIST_[A-Z_]+/;
  const offending = [];
  for (const f of files) {
    readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8").split("\n").forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (banned.test(line)) offending.push(`src/${f}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offending, []);
});

test("483 N8: targets take the todoist-comms: prefix (contract §6), not twist:, and the no-target error names channels.todoist-comms", () => {
  const id = P(1349360);
  assert.deepEqual(parseTarget(`todoist-comms:conv:${id}`), { kind: "conv", id });
  assert.deepEqual(parseTarget(`conv:${id}`), { kind: "conv", id });
  assert.throws(() => parseTarget(`twist:conv:${id}`), /invalid target/);
  assert.throws(() => resolveOutboundTarget(undefined, undefined), /channels\.todoist-comms\.defaultTo/);
});

test("483 N9: no sender is denied by id: with the lookup down, and with allowBots, 2601 is not a bot", async () => {
  const down = createBotSenders({ client: { getWorkspaceUsers: async () => { throw new Error("503"); } }, log: () => {}, now: () => NOW, env: {} });
  await down.prime([2601]);
  assert.equal(down.isBot(2601), false, "lookup down");
  const allow = createBotSenders({ client: { getWorkspaceUsers: async () => [{ id: 2601, is_agent: true }] }, log: () => {}, now: () => NOW, allowBots: true, env: {} });
  await allow.prime([2601]);
  assert.equal(allow.isBot(2601), false, "allowBots");
});

const SAMPLE_PEER = fixtureWakes[0].facts.lever_args.conversation; // the hex peer of 482's muting wake

test("loop breaker: a trip writes comms-muted.json", async () => {
  const s = breaker();
  await s.trip(`conv:${SAMPLE_PEER}`);
  assert.deepEqual(readdirSync(s.dir), [MUTE_FILE_NAME]);
});

test("loop breaker: the written key is the hex peer", async () => {
  const s = breaker();
  await s.trip(`conv:${SAMPLE_PEER}`);
  const path = join(s.dir, MUTE_FILE_NAME);
  const file = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { conversations: {} };
  assert.deepEqual(Object.keys(file.conversations), [SAMPLE_PEER]);
});

/** What a wake must share with a fixture row: its keys and its named values, not its words, counts or times. */
const named = (r) => ({
  keys: Object.keys(r).sort(), factKeys: Object.keys(r.facts).sort(), source: r.source, signal: r.signal, subject: r.subject, dm_posted: r.dm_posted,
  dm_service: r.dm_service, anchors: r.anchors, message_id: r.message_id, by: r.facts.by, lever: r.facts.lever, lever_args: r.facts.lever_args, outcome: r.facts.outcome,
});

// Each muting row of the 1.1 fixture, written by a real trip on its peer: what the Critical's post gave back, and the row.
const DELIVERED = [
  ["a DM whose Critical failed (1.0's row)", fixtureWakes[0], `conv:${SAMPLE_PEER}`, null],
  ["a DM whose Critical posted", fixtureWakes[2], `conv:${SAMPLE_PEER}`, { messageId: "CommsMsgA", dm: true }],
  ["a thread whose Critical posted", fixtureWakes[3], `thread:${fixtureWakes[3].facts.lever_args.thread}`, { messageId: "CommsMsgB", dm: true }],
];
for (const [what, row, peerId, sent] of DELIVERED) {
  test(`553: a trip's wake has the keys and the named values of the fixture's row: ${what}`, async () => {
    const s = breaker({ notify: async () => sent });
    await s.trip(peerId);
    const [w] = s.wakes;
    assert.deepEqual(named(w), named(row));
    assert.equal(w.id, `8:${row.subject}:${Date.parse(w.at)}`);
  });
}

test("neverMute: a hex peer with a live mute is still answered; a trip on it leaves the file's bytes and proposes", async () => {
  const s = breaker({ neverMute: [`conv:${SAMPLE_PEER}`] });
  const path = join(s.dir, MUTE_FILE_NAME);
  const entry = { kind: "dm", reason: "x", mutedAt: new Date(NOW).toISOString(), until: null, by: "spend-guard" };
  writeFileSync(path, JSON.stringify({ version: 1, conversations: { [SAMPLE_PEER]: entry }, threads: {} }));
  const before = readFileSync(path);
  assert.equal(s.mutes.isMuted(`conv:${SAMPLE_PEER}`), false);
  assert.deepEqual(await s.trip(`conv:${SAMPLE_PEER}`), [true, true, true], "the tripping turn is answered too");
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual([s.wakes[0].facts.lever, s.wakes[0].facts.lever_args], ["propose", {}]);
  // Without neverMute the same file does mute it, so the protection decided the case.
  assert.equal(createMuteList({ path, log: () => {}, now: () => NOW }).isMuted(`conv:${SAMPLE_PEER}`), true);
});

/** A bot filter over a fake user lookup and a real urgent folder. `ids()` reads bots-comms.json (null: no file). */
function botFilter({ users, botUserIds, allowBots }) {
  const dir = tempDir();
  const state = { users, t: NOW, lookups: 0 };
  const client = { getWorkspaceUsers: async () => { state.lookups++; if (!state.users) throw new Error("503"); return state.users; } };
  const bots = createBotSenders({ client, log: () => {}, now: () => state.t, env: { OPENCLAW_STATE_DIR: dir }, botUserIds, allowBots });
  const path = join(dir, "urgent", "bots-comms.json");
  return { bots, state, ids: () => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).ids : null) };
}

test("bots: is_agent makes a sender a bot, listed in bots-comms.json", async () => {
  const s = botFilter({ users: [{ id: 1000001, is_agent: true }, { id: 1000003, is_agent: false }] });
  await s.bots.prime([1000001]);
  assert.equal(s.bots.isBot(1000001), true);
  assert.equal(s.bots.isBot(1000003), false);
  assert.deepEqual(s.ids(), ["1000001"]);
});

test("bots: an id in botUserIds is a bot, listed beside the is_agent ones, once", async () => {
  const s = botFilter({ users: [{ id: 1000001, is_agent: true }, { id: 1000003, is_agent: false }, { id: 5, is_agent: false }, { id: 7, is_agent: true }], botUserIds: ["1000003", "1000001"] });
  await s.bots.prime([1000003]);
  assert.equal(s.bots.isBot(1000003), true);
  assert.equal(s.bots.isBot(7), true, "flagged and not listed");
  assert.equal(s.bots.isBot(5), false);
  assert.deepEqual(s.ids().sort(), ["1000001", "1000003", "7"]);
});

test("bots: an id in botUserIds is a bot when the user lookup fails, a number in the list or not; allowBots still answers it", async () => {
  const down = botFilter({ users: null, botUserIds: [1000003] });
  await down.bots.prime([1000003]);
  assert.equal(down.bots.isBot(1000003), true);
  assert.equal(down.bots.isBot("1000003"), true);
  assert.equal(down.ids(), null, "no good lookup yet: the watcher's last file is left alone");
  const allowed = botFilter({ users: [], botUserIds: ["1000003"], allowBots: true });
  assert.equal(allowed.bots.isBot(1000003), false);
});

test("bots: a listed id no good lookup names is still a bot and still listed, in the API's own form", async () => {
  const s = botFilter({ users: [{ id: 1000003, is_agent: false }], botUserIds: ["1000009", "Ab3x"] });
  await s.bots.prime([1000003]);
  assert.deepEqual([1000009, "Ab3x", "ab3x", 1000003].map((id) => s.bots.isBot(id)), [true, true, false, false]);
  assert.deepEqual(s.ids().sort(), ["1000009", "Ab3x"]);
});

test("bots: a sender the last lookup didn't name asks again after 10 minutes; a known or a listed one waits the 6 hours", async () => {
  const s = botFilter({ users: [{ id: 1000003, is_agent: false }], botUserIds: ["1000009"] });
  await s.bots.prime([1000003]);
  s.state.t += MISS_REFRESH_MS;
  await s.bots.prime([1000003, "1000003", 1000009]);
  assert.equal(s.state.lookups, 1);
  s.state.users = [...s.state.users, { id: 7, is_agent: true }];
  await s.bots.prime([1000009, 7]); // a listed one beside it does not stop the asking
  assert.equal(s.state.lookups, 2);
  assert.equal(s.bots.isBot(7), true, "a bot that joined since");
  s.state.t += USERS_TTL_MS;
  await s.bots.prime([1000003]);
  assert.equal(s.state.lookups, 3);
});

test("bots: nameOf gives the workspace's full_name, or undefined", async () => {
  const s = botFilter({ users: [{ id: 1000003, full_name: "User B", is_agent: false }, { id: 7, full_name: "", is_agent: false }, { id: 8, is_agent: false }] });
  const names = [];
  for (const id of [1000003, "1000003", 7, 8, 9]) names.push(await s.bots.nameOf(id));
  assert.deepEqual(names, ["User B", "User B", undefined, undefined, undefined]);
  assert.equal(s.state.lookups, 1, "its own lookup, once: an unknown id waits out MISS_REFRESH_MS");
  assert.equal(await botFilter({ users: null }).bots.nameOf(1000003), undefined, "the lookup fails");
});
