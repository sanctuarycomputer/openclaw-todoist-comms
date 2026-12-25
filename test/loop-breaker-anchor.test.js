// comms-plugin-553: the loop breaker's wake names the Critical the plugin really posted, through the real posters
// (src/posters.js) and the Comms API in memory, so the Urgent runner can adopt it (contracts comms-channel 1.1 §9, urgent 1.3 §4).
import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDms } from "../src/dms.js";
import { createLoopBreaker } from "../src/loop-breaker.js";
import { createMuteList } from "../src/mutes.js";
import { createOwnPosts } from "../src/own-posts.js";
import { createPosters } from "../src/posters.js";
import { BOT, OWNER, dmWith, fakeComms, idOf, peerOf, WORKSPACE } from "./fake-comms.js";

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-19T12:00:00Z");
const CRITICAL = 5; // the owner's DM that criticalTo names
const OPS = 6; // the owner's DM that defaultTo names
const LOOP = 7; // the conversation that loops

/** One trip of `conv:<LOOP>` (maxTurns 1). `fail` and `over` are the fake API's. → the one wake, and the API. */
async function trip({ fail, over } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "comms553-"));
  tempDirs.push(dir);
  const now = () => NOW;
  const log = () => {};
  const api = fakeComms({ conversations: { [idOf(CRITICAL)]: dmWith(OWNER, []), [idOf(OPS)]: dmWith(OWNER, []) }, now, fail, over });
  const posters = createPosters({
    client: api.client, dms: createDms({ client: api.client, workspaceId: WORKSPACE, botUserId: String(BOT), log, now }), owners: new Set([String(OWNER)]),
    ownPosts: createOwnPosts({ path: join(dir, "own-posts.json"), now, log }),
    guards: { criticalTo: `conv:${peerOf(CRITICAL)}` }, defaultTo: `conv:${peerOf(OPS)}`, botUserId: String(BOT), log, now,
  });
  const breaker = createLoopBreaker({
    mutes: createMuteList({ path: join(dir, "comms-muted.json"), log, now }), notify: posters.critical,
    config: { enabled: true, maxTurns: 1, windowMinutes: 30, muteHours: 6 }, log, now, env: { OPENCLAW_STATE_DIR: dir },
  });
  for (let i = 0; i < 2; i++) await breaker.admit({ id: `x${i}`, kind: "conv", peerId: `conv:${peerOf(LOOP)}`, senderId: 99, senderName: "Help Desk" }, { kind: "dm" });
  const urgent = join(dir, "urgent");
  const [file, ...others] = readdirSync(urgent);
  assert.deepEqual(others, []);
  const rows = readFileSync(join(urgent, file), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, 1, "one wake per trip");
  return { wake: rows[0], api };
}

const anchorOf = (w) => ({ dm_posted: w.dm_posted, dm_service: w.dm_service, anchors: w.anchors, message_id: w.message_id });
const NO_ANCHOR = { dm_posted: false, dm_service: undefined, anchors: undefined, message_id: null };

test("553: the wake's Comms anchor is the id of the Critical in the owner's DM", async () => {
  const { wake, api } = await trip();
  const [row] = api.conversations[idOf(CRITICAL)].rows;
  assert.match(row.content, /\nCritical: /);
  assert.deepEqual(anchorOf(wake), { dm_posted: true, dm_service: "comms", anchors: { comms: row.id }, message_id: undefined });
});

test("553: a Critical that failed to post, so its text went to the ops target, leaves no anchor", async () => {
  const toCritical = (c) => c.body.conversation_id === idOf(CRITICAL);
  const { wake, api } = await trip({ fail: { "conversation_messages/add": toCritical } });
  assert.equal(api.conversations[idOf(CRITICAL)].rows.length, 0);
  assert.equal(api.conversations[idOf(OPS)].rows.length, 1, "the fallback did post");
  assert.deepEqual(anchorOf(wake), NO_ANCHOR);
});

test("553: a Critical that Comms doesn't confirm leaves no anchor", async () => {
  // A 2xx with no message in it: the client answers with the post as sent, and post.js calls it unconfirmed.
  const { wake, api } = await trip({ over: { "conversation_messages/add": () => ({}) } });
  assert.ok(api.posts().length >= 1);
  assert.deepEqual(anchorOf(wake), NO_ANCHOR);
});
