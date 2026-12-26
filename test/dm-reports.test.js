// Reports about a DM whose messages can't be read (src/dm-reports.js), through the real ops alert and the real
// producer. A new producer is made for every poll, as monitor.js does, over one shared createDmReports.
import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQueueStore } from "../src/queue.js";
import { createCursorStore } from "../src/state.js";
import { createProducer } from "../src/producer.js";
import { createBotSenders } from "../src/bot-senders.js";
import { createOpsAlert } from "../src/ops-alert.js";
import { createDmReports } from "../src/dm-reports.js";
import { createDms, ownersOf } from "../src/dms.js";
import { ALERT_HEADER } from "../src/consumer.js";
import { fakeComms, dmWith, DM, PEER, OWNER, BOT, STRANGER, WORKSPACE } from "./fake-comms.js";

const tempDirs = [];
after(() => { for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true }); });

const NOW = Date.parse("2031-01-01T00:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const row = (obj_index, over = {}) => ({ id: `m${obj_index}`, obj_index, creator: OWNER, creator_name: "User B", posted_ts: NOW / 1000 - 60, content: "hi", system_message: null, deleted: false, ...over });

const TEXT = {
  order: `${ALERT_HEADER}\nNeeds Hugh: the bot can't read new Comms messages from User B, because Comms is sending them out of order. It keeps trying; if this is still happening in an hour, ask Claude to check the Comms plugin's log.`,
  stall: `${ALERT_HEADER}\nNeeds Hugh: Comms says User B has newer messages but won't send them to the bot. It keeps trying; send your message again if it hasn't been answered.`,
  one: `${ALERT_HEADER}\nNeeds Hugh: 1 Comms message from the DM with User B is gone, so the bot can't answer it. Send it again if you still need a reply.`,
  two: `${ALERT_HEADER}\nNeeds Hugh: 2 Comms messages from the DM with User B are gone, so the bot can't answer them. Send them again if you still need a reply.`,
};

/** The same alerts about a teammate's DM: only that person can send the message again (comms-plugin-683). */
const THEIRS = {
  order: TEXT.order.replace("User B", "User C"),
  stall: `${ALERT_HEADER}\nNeeds Hugh: Comms says User C has newer messages but won't send them to the bot. It keeps trying; ask that person to send their message again if it hasn't been answered.`,
  one: `${ALERT_HEADER}\nNeeds Hugh: 1 Comms message from the DM with User C is gone, so the bot can't answer it. Ask that person to send it again if they still need a reply.`,
  two: `${ALERT_HEADER}\nNeeds Hugh: 2 Comms messages from the DM with User C are gone, so the bot can't answer them. Ask that person to send them again if they still need a reply.`,
};

/** `posts` is the ops target: what went out, as the recent read returns it (or throws, with `recentFails`). */
async function setup({ other = OWNER, recentFails = false, fail, allowBots, users, botUserIds, section = { allowFrom: [String(OWNER)] }, opsPeer = PEER, defaultTo = `conv:${opsPeer}` } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "commsr-"));
  tempDirs.push(dir);
  const s = { clock: { t: NOW }, logs: [], posts: [], attempts: 0, recentFails, postFails: false };
  const log = (m) => s.logs.push(m);
  const now = () => s.clock.t;
  s.conversation = dmWith(other, [row(0, { creator: other })]);
  s.api = fakeComms({ conversations: { [DM.id]: s.conversation }, fail, ...(users ? { users } : {}) });
  const queue = createQueueStore(join(dir, "queue.json"));
  s.cursors = createCursorStore(join(dir, "cursors.json"));
  await queue.load();
  await s.cursors.load();
  const owners = ownersOf(section);
  /** What one monitor builds once: the alert, the bot filter, the reports and the gate. */
  s.restart = () => {
    const botSenders = createBotSenders({ client: s.api.client, log, now, env: {}, allowBots, botUserIds });
    s.alert = createOpsAlert({
      target: () => ({ kind: "conv", id: opsPeer }),
      readRecent: async () => { if (s.recentFails) throw new Error("recent read down"); return s.posts; },
      post: async ({ text }) => { s.attempts++; if (s.postFails) throw new Error("503"); s.posts.push({ creator: BOT, posted_ts: now() / 1000, content: text }); },
      botUserId: BOT, log, now,
    });
    s.reports = createDmReports({ alert: s.alert, owners, botSenders, defaultTo, log, now });
    const dms = createDms({ client: s.api.client, workspaceId: WORKSPACE, botUserId: BOT, log, now });
    s.poll = () => createProducer({
      client: s.api.client, queue, cursors: s.cursors, botUserId: BOT, freshSinceTs: 0, now, log, dms, botSenders,
      admits: (id) => owners.has(String(id)), reports: s.reports,
    }).pollOnce();
  };
  s.restart();
  s.texts = () => s.posts.map((p) => p.content);
  return s;
}

const STALL = (c) => { c.page = () => []; c.last = 5; };
const ORDER = (c) => { c.page = () => [row(1), row(1, { id: "again" })]; };

for (const [what, breakIt, text] of [["a stall", STALL, TEXT.stall], ["out of order", ORDER, TEXT.order]]) {
  test(`${what}: one post over three polls with a recent read that fails, and none after a restart that can read it`, async () => {
    const s = await setup({ recentFails: true });
    await s.poll(); // the owner's first row: read, queued
    breakIt(s.conversation);
    s.clock.t += 11 * MINUTE; // past the gate's kept answer, so last_obj_index is asked again
    for (let i = 0; i < 3; i++) { await s.poll(); s.clock.t += MINUTE; }
    assert.deepEqual(s.texts(), [text]);
    s.recentFails = false;
    s.restart();
    for (let i = 0; i < 3; i++) { await s.poll(); s.clock.t += MINUTE; }
    assert.deepEqual([s.posts.length, s.attempts], [1, 1], "the repeat rule holds it across the restart");
    s.recentFails = true;
    s.clock.t += 11 * MINUTE;
    await s.poll();
    assert.equal(s.attempts, 1, "a report held back waits 6 hours, not the 10 minutes of a failed one");
    assert.ok(s.logs.filter((l) => l.includes(PEER)).length >= 6, "logged every time");
  });

  test(`${what}: said again after 6 hours, not before`, async () => {
    const s = await setup({ recentFails: true });
    await s.poll();
    breakIt(s.conversation);
    s.clock.t += 11 * MINUTE;
    await s.poll();
    s.clock.t += 6 * HOUR - 1;
    await s.poll();
    assert.equal(s.posts.length, 1);
    s.clock.t += 1;
    await s.poll();
    assert.equal(s.posts.length, 2);
  });

  test(`${what}: a failed post is tried again 10 minutes later, not on the next poll`, async () => {
    const s = await setup();
    await s.poll();
    breakIt(s.conversation);
    s.clock.t += 11 * MINUTE;
    s.postFails = true;
    await s.poll();
    s.postFails = false;
    s.clock.t += 10 * MINUTE - 1;
    await s.poll();
    assert.deepEqual([s.attempts, s.posts.length], [1, 0]);
    s.clock.t += 1;
    await s.poll();
    assert.deepEqual(s.texts(), [text]);
  });
}

test("two different gaps a minute apart make two posts, the second with the first in its recent read", async () => {
  const s = await setup();
  await s.poll();
  s.conversation.rows.push(row(2));
  s.clock.t += MINUTE;
  await s.poll();
  s.conversation.rows.push(row(4));
  s.clock.t += MINUTE;
  await s.poll();
  await s.poll();
  assert.deepEqual(s.texts(), [TEXT.one, TEXT.one]);
});

test("a gap whose post fails is posted again 10 minutes later, once", async () => {
  const s = await setup();
  await s.poll();
  s.conversation.rows.push(row(2));
  s.postFails = true;
  await s.poll();
  s.postFails = false;
  s.clock.t += 10 * MINUTE - 1;
  await s.poll();
  assert.deepEqual([s.attempts, s.posts.length], [1, 0]);
  s.clock.t += 1;
  s.postFails = true;
  await s.poll();
  assert.equal(s.attempts, 2, "and again while it fails");
  s.postFails = false;
  s.clock.t += 10 * MINUTE;
  await Promise.all([s.poll(), s.poll()]);
  await s.poll();
  assert.deepEqual([s.attempts, s.texts()], [3, [TEXT.one]]);
});

test("a gap whose post failed is posted again by a poll that finds nothing unread", async () => {
  const s = await setup();
  await s.poll();
  s.conversation.rows.push(row(2));
  s.postFails = true;
  await s.poll();
  s.postFails = false;
  s.clock.t += 10 * MINUTE;
  s.api.over["conversations/get_unread"] = () => ({ data: [], version: 1 });
  await s.poll();
  assert.deepEqual(s.texts(), [TEXT.one]);
});

test("a gap of two says so", async () => {
  const s = await setup();
  await s.poll();
  s.conversation.rows.push(row(3));
  await s.poll();
  assert.deepEqual(s.texts(), [TEXT.two]);
});

test("a stall and an out-of-order page in one DM are reported each on its own", async () => {
  const s = await setup();
  await s.poll();
  STALL(s.conversation);
  s.clock.t += 11 * MINUTE;
  await s.poll();
  ORDER(s.conversation);
  await s.poll();
  assert.deepEqual(s.texts(), [TEXT.stall, TEXT.order]);
});

for (const [what, breakIt] of [["a stall", STALL], ["out of order", ORDER], ["a gap", (c) => c.rows.push(row(2, { creator: STRANGER }))]]) {
  test(`${what} in a stranger's DM is logged, never reported`, async () => {
    const s = await setup({ other: STRANGER });
    await s.poll();
    breakIt(s.conversation);
    s.clock.t += 11 * MINUTE;
    s.logs.length = 0;
    await s.poll();
    assert.equal(s.attempts, 0);
    assert.equal(s.logs.filter((l) => l.startsWith(`conv:${PEER}: `)).length, 1);
  });
}

test("the name is looked up with allowBots on too", async () => {
  const s = await setup({ allowBots: true });
  await s.reports.report({ kind: "stall", peer: PEER, other: OWNER });
  assert.deepEqual(s.texts(), [TEXT.stall]);
});

test("the name is the workspace's, not the message's, and 'someone' when the lookup fails", async () => {
  const named = await setup();
  named.conversation.rows[0].creator_name = "Nickname";
  await named.reports.report({ kind: "stall", peer: PEER, other: OWNER });
  assert.deepEqual(named.texts(), [TEXT.stall], "looked up for the report itself, before any message was seen");
  const down = await setup({ fail: { "workspace_users/get": true } });
  await down.reports.report({ kind: "stall", peer: PEER, other: OWNER });
  assert.deepEqual(down.texts(), [TEXT.stall.replace("User B", "someone")]);
});

test("two reports of one stall at once make one post", async () => {
  const s = await setup({ recentFails: true });
  await Promise.all([1, 2].map(() => s.reports.report({ kind: "stall", peer: PEER, other: OWNER })));
  assert.equal(s.attempts, 1);
});

test("one DM's report does not hold back another's", async () => {
  const s = await setup({ recentFails: true });
  await s.reports.report({ kind: "stall", peer: PEER, other: OWNER });
  await s.reports.report({ kind: "stall", peer: "0".repeat(32), other: OWNER });
  assert.equal(s.attempts, 2);
});

// ------------------------------------------------------------------- comms-plugin-677

const OPEN = { dmPolicy: "open", allowFrom: ["*"] };
const people = (isAgent) => [{ id: STRANGER, full_name: "User C", is_agent: isAgent }];
const BREAKS = [["a stall", STALL], ["out of order", ORDER], ["a gap", (c) => c.rows.push(row(2, { creator: STRANGER }))]];

for (const [what, breakIt] of BREAKS) {
  const run = async (over) => {
    const s = await setup({ other: STRANGER, section: OPEN, users: people(false), opsPeer: "0".repeat(32), ...over });
    await s.poll();
    breakIt(s.conversation);
    s.clock.t += 11 * MINUTE;
    await s.poll();
    return s;
  };

  test(`677: open to anybody: ${what} in any member's DM is reported, to the ops target`, async () => {
    const s = await run();
    assert.equal(s.posts.length, 1);
    assert.match(s.texts()[0], /User C/);
  });

  test(`677: open to anybody: ${what} in a bot's DM is logged, never reported: its messages are never answered`, async () => {
    for (const over of [{ users: people(true) }, { botUserIds: [STRANGER] }]) {
      const s = await run(over);
      assert.equal(s.attempts, 0, JSON.stringify(over));
      assert.ok(s.logs.some((l) => l.startsWith(`conv:${PEER}: `)), "logged");
    }
  });
}

test("677: a bot's stall is known for one before the bot has sent anything this process has seen", async () => {
  const s = await setup({ section: OPEN, users: people(true) });
  await s.reports.report({ kind: "stall", peer: PEER, other: STRANGER });
  assert.equal(s.attempts, 0);
});

test("677: with allowBots a bot is answered, so its DM is reported like anybody's", async () => {
  const s = await setup({ section: OPEN, allowBots: true, users: people(true) });
  await s.reports.report({ kind: "stall", peer: PEER, other: STRANGER });
  assert.equal(s.posts.length, 1);
});

test("677: a bot that allowFrom lists is never answered either, so its DM is not reported under a closed policy", async () => {
  const s = await setup({ section: { dmPolicy: "allowlist", allowFrom: [String(STRANGER)] }, users: people(true) });
  await s.reports.report({ kind: "stall", peer: PEER, other: STRANGER });
  assert.equal(s.attempts, 0);
});

// ------------------------------------------------------------------- comms-plugin-683

for (const [what, breakIt, text] of [["a stall", STALL, THEIRS.stall], ["out of order", ORDER, THEIRS.order], ["a gap of one", (c) => c.rows.push(row(2, { creator: STRANGER })), THEIRS.one], ["a gap of two", (c) => c.rows.push(row(3, { creator: STRANGER })), THEIRS.two]]) {
  test(`683: ${what} in a teammate's DM asks the reader to ask that person, not to send it themselves`, async () => {
    const s = await setup({ other: STRANGER, section: OPEN, users: people(false), opsPeer: "0".repeat(32) });
    await s.poll();
    breakIt(s.conversation);
    s.clock.t += 11 * MINUTE;
    await s.poll();
    assert.deepEqual(s.texts(), [text]);
  });
}

test("683: a teammate's gap whose post fails keeps its words when it is posted again", async () => {
  const s = await setup({ other: STRANGER, section: OPEN, users: people(false), opsPeer: "0".repeat(32) });
  await s.poll();
  s.conversation.rows.push(row(2, { creator: STRANGER }));
  s.postFails = true;
  await s.poll();
  s.postFails = false;
  s.clock.t += 10 * MINUTE;
  await s.poll();
  assert.deepEqual(s.texts(), [THEIRS.one]);
});

test("683: the ops target's own DM keeps its words however the config names it", async () => {
  for (const defaultTo of [`conv:${PEER}`, `dm:${PEER}`, `todoist-comms:conv:${PEER}`, `todoist-comms:dm:${PEER}`]) {
    const s = await setup({ defaultTo });
    await s.reports.report({ kind: "stall", peer: PEER, other: OWNER });
    assert.deepEqual(s.texts(), [TEXT.stall], defaultTo);
  }
});

test("683: a teammate allowFrom lists by id is still a teammate: the conversation decides, not the person", async () => {
  const s = await setup({ section: { dmPolicy: "allowlist", allowFrom: [String(STRANGER), String(OWNER)] }, users: people(false), opsPeer: "0".repeat(32) });
  await s.reports.report({ kind: "stall", peer: PEER, other: STRANGER });
  assert.deepEqual(s.texts(), [THEIRS.stall]);
});

test("683: with no usable ops target no DM is taken for the reader's own, and the report still goes to the alert", async () => {
  for (const defaultTo of [null, "", "nowhere", `thread:${PEER}`]) {
    const s = await setup({ defaultTo });
    await s.reports.report({ kind: "stall", peer: PEER, other: OWNER });
    assert.deepEqual(s.texts(), [THEIRS.stall.replace("User C", "User B")], String(defaultTo));
  }
});
