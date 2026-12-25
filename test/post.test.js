import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDms } from "../src/dms.js";
import { createOwnPosts } from "../src/own-posts.js";
import { assertOwnersDm, postToComms, postToThread } from "../src/post.js";
import { createOpsAlert } from "../src/ops-alert.js";
import { createConsumer } from "../src/consumer.js";
import { createQueueStore } from "../src/queue.js";
import { stripMentionMarkup } from "../src/routing.js";
import { isPostId, toPeer } from "../comms-api/ids.js";
import { BOT, DM, OPEN_CHANNEL, OWNER, PEER, STRANGER, dmWith, fakeComms, idOf, threadWith, WORKSPACE } from "./fake-comms.js";

const tempDirs = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "commsw-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const T0 = 1_785_900_000_000;
const OWNERS = new Set([String(OWNER)]);
const ADD = "conversation_messages/add";
const GETONE = "conversations/getone";

/** The plugin's one post function over the fake API. `post(opts)` posts "hello" to the owner's DM unless told otherwise. */
function setup({ conversations = {}, fail, over, ownPosts, owners = OWNERS, path = join(tempDir(), "own-posts.json") } = {}) {
  const api = fakeComms({ conversations: { [DM.id]: { getone: DM, rows: [] }, ...conversations }, fail, over });
  const logs = [];
  const log = (m) => logs.push(m);
  const dms = createDms({ client: api.client, workspaceId: WORKSPACE, botUserId: String(BOT), log });
  ownPosts ??= createOwnPosts({ path, now: Date.now, log });
  const post = (opts = {}) => postToComms({ client: api.client, dms, owners, ownPosts, peer: PEER, text: "hello", reply: true, ...opts });
  return { api, logs, dms, owners, ownPosts, path, post };
}

const REFUSED = {
  "481's second conversation (titled, the same two people)": [OPEN_CHANNEL.id, { getone: OPEN_CHANNEL, rows: [] }],
  "a private DM of the bot and somebody else": [idOf(7), dmWith(STRANGER, [])],
  "a group": [idOf(8), dmWith(OWNER, [], { user_ids: [OWNER, BOT, STRANGER] })],
  "a conversation Comms doesn't have": [idOf(9), { getone: null, rows: [] }],
};

test("post: one message to the owner's DM, with a fresh id, and the id it landed under comes back", async () => {
  const s = setup();
  const { messageId, ...rest } = await s.post();
  assert.deepEqual(rest, {});
  assert.equal(isPostId(messageId), true);
  assert.deepEqual(s.api.posts(), [{ conversation_id: DM.id, content: "hello", id: messageId, notify: true }]);
});

test("post: a target that isn't the owner's DM is refused before anything is posted or recorded, as a reply and as an ops alert", async () => {
  for (const [what, [id, conversation]] of Object.entries(REFUSED)) {
    const s = setup({ conversations: { [id]: conversation } });
    const peer = toPeer(id);
    await assert.rejects(s.post({ peer }), /not the owner's DM: nothing was sent/, what);
    const alert = createOpsAlert({ target: () => ({ kind: "conv", id: peer }), readRecent: async () => [], post: ({ id, text }) => s.post({ peer: id, text, reply: false }), botUserId: BOT, log: (m) => s.logs.push(m) });
    await alert("disk full");
    assert.match(s.logs.at(-1), /alert delivery failed: .*not the owner's DM/, what);
    assert.deepEqual(s.api.paths(), [GETONE], what);
    assert.equal(existsSync(s.path), false, what);
  }
});

test("post: with nobody in allowFrom, the bot's DM with anyone is refused", async () => {
  const s = setup({ owners: new Set() });
  await assert.rejects(s.post(), /not the owner's DM/);
  assert.deepEqual(s.api.posts(), []);
});

test("post: a target whose lookup fails is not posted to, and the next post asks again", async () => {
  const s = setup({ fail: { [GETONE]: true } });
  await assert.rejects(s.post(), /HTTP 500/);
  await assert.rejects(s.post({ reply: false }), /HTTP 500/);
  assert.deepEqual(s.api.paths(), [GETONE]);
  assert.equal(existsSync(s.path), false);
  s.api.fail = {};
  await s.post();
  assert.equal(s.api.posts().length, 1);
});

test("post: assertOwnersDm gives the API's id, and refuses what is not a peer without a request", async () => {
  const s = setup();
  assert.equal(await assertOwnersDm({ ...s, peer: PEER }), DM.id);
  const before = s.api.calls.length;
  for (const peer of [DM.id, PEER.toUpperCase(), undefined]) await assert.rejects(assertOwnersDm({ ...s, peer }), /not a peer/);
  assert.equal(s.api.calls.length, before);
  const gate = { check: async () => ({ dm: false, other: OWNER, why: "it has a title" }) };
  await assert.rejects(assertOwnersDm({ dms: gate, owners: OWNERS, peer: PEER }), /it has a title/, "not a DM, whoever the gate names");
});

test("post: two posts carry two ids; a 503 then a 200 sends the same body twice", async () => {
  const s = setup();
  const first = await s.post();
  const second = await s.post();
  assert.notEqual(first.messageId, second.messageId);

  let tries = 0;
  const busy = setup();
  busy.api.over[ADD] = ({ body }) => (tries++ === 0 ? new Response("{}", { status: 503, headers: { "retry-after": "0.01" } }) : { id: body.id, obj_index: 0 });
  const { messageId } = await busy.post();
  const sent = busy.api.posts();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(sent[0].id, messageId);
});

test("post: an answer that doesn't show the post landed counts as not landed", async () => {
  const answers = {
    "{}": () => ({}),
    "null": () => null,
    "nothing": () => new Response("", { status: 200 }),
    "an error in a 200": () => ({ error_code: 1, error_string: "no" }),
    "no obj_index": ({ body }) => ({ id: body.id }),
    "an obj_index that isn't a whole number": ({ body }) => ({ id: body.id, obj_index: "4" }),
    "another message's id": () => ({ id: idOf(3), obj_index: 4 }),
  };
  for (const [what, answer] of Object.entries(answers)) {
    const s = setup({ over: { [ADD]: answer } });
    await assert.rejects(s.post(), /Comms didn't confirm the post/, what);
    assert.equal(s.api.posts().length, 1, what);
  }
});

test("post: the id of a post that is not a reply is on disk before the request goes out; a reply's never is", async () => {
  const s = setup();
  const onDisk = [];
  s.api.over[ADD] = ({ body }) => {
    // A copy at a new path is what a restart would read.
    const copy = join(tempDir(), "own-posts.json");
    const there = existsSync(s.path);
    if (there) copyFileSync(s.path, copy);
    onDisk.push(there && createOwnPosts({ path: copy, now: Date.now, log() {} }).has(body.id));
    return { id: body.id, obj_index: 0 };
  };
  await s.post({ reply: true });
  await s.post({ reply: false });
  await s.post({ reply: undefined }); // a caller that doesn't say is not a reply
  const last = await s.post({ reply: true });
  assert.deepEqual(onDisk, [false, true, true, false]);
  assert.equal(s.ownPosts.has(last.messageId), false);
});

test("post: a list of own posts that can't be written doesn't hold a post back", async () => {
  // Its folder is a file, so every write fails.
  const s = setup({ path: new URL("../package.json/own-posts.json", import.meta.url).pathname });
  const { messageId } = await s.post({ reply: false });
  assert.equal(s.api.posts().length, 1);
  assert.equal(s.ownPosts.has(messageId), true);
  assert.equal(s.logs.filter((l) => l.startsWith("the list of the bot's own posts can't be saved")).length, 1);
});

test("post: a bare cron failure alert is not sent: no request, no id recorded", async (t) => {
  const warned = t.mock.method(console, "warn", () => {});
  const s = setup();
  assert.deepEqual(await s.post({ text: '⚠️ Cron job "x" failed: boom', reply: false }), { messageId: undefined, suppressed: true });
  assert.deepEqual(s.api.calls, []);
  assert.equal(existsSync(s.path), false);
  assert.match(warned.mock.calls[0].arguments[0], /suppressed bare cron failure alert/);
});

test("post: narration before a report's header is stripped", async (t) => {
  const warned = t.mock.method(console, "warn", () => {});
  const s = setup();
  const report = "# Digest via [Stacksbot](https://x)\n\nbody";
  await s.post({ text: `Let me compose it.\n\n${report}` });
  assert.equal(s.api.posts()[0].content, report);
  assert.match(warned.mock.calls[0].arguments[0], /stripped 20 chars/);
});

test("post: an abort stops a post that is waiting, at the lookup and at the add", async () => {
  for (const path of [GETONE, ADD]) {
    const stop = new AbortController();
    const s = setup();
    s.api.over[path] = () => {
      stop.abort(new Error("stopped"));
      return new Response("{}", { status: 503 });
    };
    await assert.rejects(s.post({ signal: stop.signal }), /stopped/, path);
  }
});

test("post: a turn the consumer runs again after a failed post sends a new id", async () => {
  const s = setup({ over: { [ADD]: () => ({}) } });
  const clock = { t: T0 };
  const queue = createQueueStore(join(tempDir(), "queue.json"));
  await queue.load();
  await queue.enqueueAll([{ id: `conv-msg:${idOf(1)}`, kind: "conv", peerId: `conv:${PEER}`, conversationId: PEER, messageId: idOf(1), objIndex: 0, senderId: OWNER, senderName: "User B", content: "hi", postedTs: T0 / 1000, firstSightBacklog: false }], clock.t);
  const consumer = createConsumer({
    queue, botUserId: BOT, now: () => clock.t, log() {}, failureSink() {},
    classifyPeer: async () => "dm",
    admission: async () => ({ admit: true, admission: "dispatch", commandAuthorized: false }),
    runTurn: () => s.post(),
    probe: async () => false,
    react: async () => {}, alert: async () => {}, replyInPlace: async () => {},
  });
  for (let i = 0; i < 3; i++) {
    if (i === 2) s.api.over = {};
    await consumer.tick();
    await consumer.idle();
    clock.t += 10 * 60_000;
  }
  const ids = s.api.posts().map((p) => p.id);
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 3);
  assert.equal(queue.get(`conv-msg:${idOf(1)}`).state, "done");
});

test("post: src/post.js and src/own-posts.js don't import openclaw", () => {
  for (const f of ["post", "own-posts", "paths", "recap-receipt"]) assert.doesNotMatch(readFileSync(new URL(`../src/${f}.js`, import.meta.url), "utf8"), /from "openclaw/, f);
});

// ---- comms-plugin-576: postToThread, the plugin's one thread post ----

const THREAD_ID = idOf(41);
const THREAD_PEER = toPeer(THREAD_ID);
const BOT_ID = String(BOT);
/** A thread to post to over the fake API; `post(opts)` posts "hello" to OWNER as a reply unless told otherwise. */
function threadSetup({ fail, over } = {}) {
  const api = fakeComms({ threads: { [THREAD_ID]: threadWith({ over }) }, fail });
  const events = [];
  const ownPosts = { add: async (id) => { events.push(["own-post", id, api.count("comments/add")]); } };
  const post = (opts = {}) =>
    postToThread({ client: api.client, ownPosts, policy: () => "open", botUserId: BOT_ID, threadId: THREAD_PEER, text: "hello", audience: { recipients: [OWNER], groups: [] }, reply: true, ...opts });
  return { api, events, post };
}

test("A8 postToThread refuses while threads are off: any policy but open or allowlist, read at the call, sends nothing", async () => {
  const s = threadSetup();
  for (const value of ["disabled", undefined, "x", "OPEN"]) {
    await assert.rejects(s.post({ policy: () => value }), { message: `todoist-comms: threads are off (groupPolicy ${value}): nothing was sent` }, String(value));
  }
  await assert.rejects(s.post({ policy: () => { throw new Error("config unreadable"); } }), /threads are off \(groupPolicy disabled\)/, "a policy that throws is off");
  await assert.rejects(s.post({ policy: undefined }), /threads are off/, "no policy is off");
  assert.equal(s.api.count("comments/add"), 0);
  for (const value of ["open", "allowlist"]) {
    const { messageId } = await s.post({ policy: () => value });
    assert.ok(isPostId(messageId), value);
  }
  assert.equal(s.api.count("comments/add"), 2);
});

test("N1 postToThread refuses an audience of no person, the bot alone included, before anything is sent", async () => {
  const s = threadSetup();
  const cases = [
    { recipients: [], groups: ["g1"] },
    { recipients: [BOT], groups: [] },
    { recipients: ["user-3", String(BOT)], groups: [] },
    { recipients: undefined, groups: undefined },
  ];
  for (const audience of cases) {
    await assert.rejects(s.post({ audience }), { name: "TypeError", message: "todoist-comms: a thread post needs a person to notify: nothing was sent" }, JSON.stringify(audience));
  }
  await assert.rejects(s.post({ audience: null }), { name: "TypeError" }, "no audience at all");
  assert.equal(s.api.count("comments/add"), 0);
  assert.deepEqual(s.events, [], "nothing recorded either");
});

test("N1 postToThread posts one comment to the cleaned audience, under its own id, narration stripped", async (t) => {
  t.mock.method(console, "warn", () => {});
  const s = threadSetup();
  const report = "# Digest via [Stacksbot](https://x)\n\nbody";
  const { messageId } = await s.post({ text: `Let me compose it.\n\n${report}`, audience: { recipients: [OWNER, BOT, OWNER, 1000004], groups: ["g1", "EVERYONE"] } });
  const [sent] = s.api.commentAdds();
  assert.equal(s.api.count("comments/add"), 1);
  assert.equal(sent.thread_id, THREAD_ID);
  assert.equal(sent.id, messageId);
  assert.deepEqual([sent.recipients, sent.groups], [[OWNER, 1000004], ["g1"]], "the bot, the repeat and the marker taken out");
  assert.equal(sent.content, report);
});

test("N1 postToThread: a bare cron failure alert is suppressed, unsent; a post that isn't a reply is recorded before it goes out", async (t) => {
  t.mock.method(console, "warn", () => {});
  const s = threadSetup();
  const alert = '⚠️ Cron job "x" failed: boom';
  const quiet = await s.post({ text: alert });
  assert.deepEqual(quiet, { messageId: undefined, suppressed: true });
  assert.equal(s.api.count("comments/add"), 0);
  const { messageId } = await s.post({ reply: false });
  assert.deepEqual(s.events, [["own-post", messageId, 0]], "on the list before the request");
  await s.post();
  assert.equal(s.events.length, 1, "a reply's id is never recorded");
});

test("N1 postToThread: a post that can't be recorded is not sent; the refusals come before the alert check", async (t) => {
  t.mock.method(console, "warn", () => {});
  const s = threadSetup();
  const failing = { add: async () => { throw new Error("disk full"); } };
  await assert.rejects(s.post({ reply: false, ownPosts: failing }), /disk full/);
  assert.equal(s.api.count("comments/add"), 0, "recorded first, or not sent");
  const alert = '⚠️ Cron job "x" failed: boom';
  await assert.rejects(s.post({ text: alert, policy: () => "disabled" }), /threads are off/, "off is refused, never quietly suppressed");
  await assert.rejects(s.post({ text: alert, audience: { recipients: [], groups: [] } }), /needs a person to notify/);
});

test("N1 postToThread: an answer that doesn't show the comment landed (no obj_index) is refused, as a DM's", async () => {
  const s = threadSetup();
  s.api.over["comments/add"] = () => new Response("", { status: 200 });
  await assert.rejects(s.post(), /didn't confirm the post to thread:/);
  assert.equal(s.api.count("comments/add"), 1);
});

test("N1 postToThread: only reply: true skips the own-posts list; an abort reaches the add (task-2b TE1, TE2)", async () => {
  const s = threadSetup();
  const { messageId } = await s.post({ reply: undefined });
  assert.deepEqual(s.events, [["own-post", messageId, 0]], "a post not marked as a reply is recorded");
  await assert.rejects(s.post({ signal: AbortSignal.abort(new Error("turn deadline")) }), /turn deadline/);
  assert.equal(s.api.count("comments/add"), 1, "only the first post went out");
});

test("641 G1 postToThread sends a group whose name only looks like a marker as it was given", async () => {
  const s = threadSetup();
  await s.post({ audience: { recipients: [OWNER], groups: ["everyone", " EVERYONE"] } });
  assert.deepEqual(s.api.commentAdds().map((c) => c.groups), [["everyone", " EVERYONE"]]);
});

test("641 T4 postToThread cleans the groups it is handed: no marker, each once", async () => {
  const s = threadSetup();
  await s.post({ audience: { recipients: [OWNER], groups: ["g1", "EVERYONE_IN_THREAD", "g1"] } });
  assert.deepEqual(s.api.commentAdds().map((c) => c.groups), [["g1"]]);
});

test("641 C3 a refused comment is final only when Comms says 403 with code 109 and the thread reads as closed", async () => {
  const refuse = (error_code, status = 403) => () => new Response(JSON.stringify({ error_code, error_string: "refused" }), { status });
  const plain = [
    ["the thread is open", { over: { closed: false } }, refuse(109)],
    ["another code", { over: { closed: true } }, refuse(110)],
    ["another status", { over: { closed: true } }, refuse(109, 400)],
    ["the thread can't be read", { over: { closed: true }, fail: { "threads/getone": true } }, refuse(109)],
  ];
  for (const [what, opts, answer] of plain) {
    const s = threadSetup(opts);
    s.api.over["comments/add"] = answer;
    await assert.rejects(s.post(), (err) => err.name === "CommsError" && /comments\/add/.test(err.message) && !("skipReason" in err), what);
    assert.equal(s.api.count("comments/add"), 1, what);
  }
  const closed = threadSetup({ over: { closed: true } });
  closed.api.over["comments/add"] = refuse(109);
  await assert.rejects(closed.post(), { message: `todoist-comms: thread:${THREAD_PEER} is closed: nothing was sent`, skipReason: "thread-closed" });
  assert.deepEqual(closed.api.paths(), ["comments/add", "threads/getone"]);
});

test("641 K1 mention markup in a thread post goes out as plain names: it would notify people the audience leaves out", async (t) => {
  t.mock.method(console, "warn", () => {});
  const sent = async (text) => {
    const s = threadSetup();
    await s.post({ text });
    return s.api.commentAdds()[0].content;
  };
  for (const [text, want, why] of [
    ["Ask [Ada](comms-mention://1000004) or [Ops](comms-group-mention://CiDQio4q2xcZYpa1hiXSM).", "Ask @Ada or @Ops.", "a person and a group"],
    ["[A \\] B](comms-mention://1)", "@A \\] B", "an escaped bracket in the name"],
    ["[Ada](COMMS-MENTION://1)", "@Ada", "whole markup in capitals"],
    ["see comms-mention://1000004", "see @1000004", "a bare link"],
    ["see COMMS-MENTION://5", "see @5", "a bare link in capitals"],
    ["see comms-group-mention://CiDQio4q2xcZYpa1hiXSM", "see @CiDQio4q2xcZYpa1hiXSM", "a group's bare link"],
    ["[](comms-mention://5)", "@", "no name: something is still sent"],
    ["[Ada]( comms-mention://5 )", "@Ada", "spaces around the link"],
    [`[${"a".repeat(300)}](comms-mention://5)`, `[${"a".repeat(300)}](@5)`, "a name too long to be one: the link still goes"],
  ]) {
    const got = await sent(text);
    assert.equal(got, want, why);
    assert.doesNotMatch(got, /comms-(group-)?mention:\/\//i, why);
  }
  for (const text of ["no markup at all", "[a link](https://example.com/a) and ada@example.com", "@Ada, [see] (this)"]) assert.equal(await sent(text), text);
});

test("641 K1 taking the markup out is logged, and is quick on a long line of brackets", async () => {
  const s = threadSetup();
  const logs = [];
  await s.post({ text: "Ask [Ada](comms-mention://5).", log: (m) => logs.push(m) });
  assert.deepEqual(logs, [`took mention markup out of a post to thread:${THREAD_PEER}`]);
  const long = "\\[x\\] ".repeat(40_000); // 240,000 characters: 39 s when a name had no length limit
  const t0 = performance.now();
  assert.equal(stripMentionMarkup(long), long);
  assert.ok(performance.now() - t0 < 5000, "under 5 s");
});

test("N1 641 T7 the one addComment in src/, however it is reached, is postToThread's", () => {
  const dir = new URL("../src/", import.meta.url);
  const code = (f) => readFileSync(new URL(f, dir), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "");
  const found = readdirSync(dir)
    .filter((f) => f.endsWith(".js"))
    .flatMap((f) => (code(f).match(/\baddComment\b/g) ?? []).map(() => f));
  assert.deepEqual(found, ["post.js"]);
});
