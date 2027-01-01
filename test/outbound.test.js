// The message tool and cron deliveries: both reach the channel's outbound adapter (sendText → sendToComms).
import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createOwnPosts } from "../src/own-posts.js";
import { fromPeer, toPeer } from "../comms-api/ids.js";
import { skip, stubSdk } from "./sdk-stubs.js";
import { BOT, DM, OPEN_CHANNEL, OWNER, PEER, STRANGER, channelOf, dmWith, fakeComms, idOf, peerOf, threadWith } from "./fake-comms.js";
import { assertNeverWide, dropping, notTold } from "./thread-harness.js";

const outbound = stubSdk() ? await import("../src/outbound.js") : null;

const tempDirs = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "commst-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const RECAP = "Digest delivered to the owner's DM. Already posted to the Deliver To target.";
const GETONE = "conversations/getone";

function setup(t, { conversations = {}, section = {}, threads = {}, channels = {}, users, over } = {}) {
  const warned = t.mock.method(console, "warn", () => {});
  const api = fakeComms({ conversations: { [DM.id]: { getone: DM, rows: [] }, ...conversations }, threads, channels, over, ...(users ? { users } : {}) });
  const held = new Map(); // each case its own hold on repeated alerts (comms-plugin-641)
  const ownPostsPath = join(tempDir(), "own-posts.json");
  const cfg = { channels: { "todoist-comms": { token: "fake", workspaceId: 1000002, botUserId: BOT, dmPolicy: "allowlist", allowFrom: [String(OWNER)], defaultTo: `conv:${PEER}`, ...section } } };
  const send = (to, text = "hello") => outbound.sendToComms({ cfg, to, text }, { fetchImpl: api.fetchImpl, ownPostsPath, held });
  /** The ids a restart would find. */
  const recorded = (id) => {
    if (!existsSync(ownPostsPath)) return false;
    const copy = join(tempDir(), "own-posts.json");
    copyFileSync(ownPostsPath, copy);
    return createOwnPosts({ path: copy, now: Date.now, log() {} }).has(id);
  };
  return { api, send, recorded, ownPostsPath, warnings: () => warned.mock.calls.map((c) => c.arguments[0]) };
}

const botPost = (id, over = {}) => ({ id, obj_index: 0, creator: BOT, content: "# Digest", posted_ts: Math.floor(Date.now() / 1000) - 60, system_message: null, deleted: false, ...over });

test("send: a tool send posts to the DM it names, and its id is recorded as not a reply", { skip }, async (t) => {
  const s = setup(t);
  for (const to of [`conv:${PEER}`, `dm:${PEER}`, `todoist-comms:conv:${PEER}`]) {
    const { messageId } = await s.send(to);
    assert.deepEqual(s.api.posts().at(-1), { conversation_id: DM.id, content: "hello", id: messageId, notify: true });
    assert.equal(s.recorded(messageId), true);
  }
});

test("send: the monitor's own list, if it is open, keeps the monitor's log and clock", { skip }, async (t) => {
  const s = setup(t);
  const logs = [];
  const month = 30 * 24 * 3600_000;
  const own = createOwnPosts({ path: s.ownPostsPath, now: () => Date.now() - month, log: (m) => logs.push(m) });
  await own.add("posted a month ago");
  await s.send(undefined);
  assert.equal(own.has("posted a month ago"), true, "by the machine's clock it is too old to keep");
  rmSync(dirname(s.ownPostsPath), { recursive: true });
  writeFileSync(dirname(s.ownPostsPath), "a file where the folder was");
  t.after(() => rmSync(dirname(s.ownPostsPath), { force: true }));
  await s.send(undefined);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /can't be saved/);
  assert.equal(s.warnings().some((l) => /can't be saved/.test(l)), false);
});

test("731 send: allowEmailDomains lets no send into the DM of somebody allowFrom doesn't list", { skip }, async (t) => {
  const s = setup(t, { conversations: { [idOf(1)]: dmWith(STRANGER, []) }, users: [{ id: STRANGER, email: "c@one.example", is_agent: false, removed: false }], section: { dmPolicy: "open", allowFrom: ["*", String(OWNER)], allowEmailDomains: ["one.example"] } });
  await assert.rejects(s.send(`conv:${peerOf(1)}`), /nothing was sent/);
  assert.deepEqual(s.api.posts(), []);
});

test("send: dmPolicy disabled stops answers, not a delivery to somebody in allowFrom", { skip }, async (t) => {
  const s = setup(t, { section: { dmPolicy: "disabled" } });
  await s.send(undefined, "# Digest");
  assert.equal(s.api.posts().length, 1);
});

test("send: no target means defaultTo, and neither is an error", { skip }, async (t) => {
  const s = setup(t);
  await s.send(undefined);
  assert.equal(s.api.posts().length, 1);
  const none = setup(t, { section: { defaultTo: undefined } });
  await assert.rejects(none.send(undefined), /no delivery target/);
  assert.deepEqual(none.api.calls, []);
});

test("send: a channel that isn't configured is refused without a request", { skip }, async (t) => {
  const s = setup(t, { section: { botUserId: "" } });
  await assert.rejects(s.send(`conv:${PEER}`), /not configured/);
  assert.deepEqual(s.api.calls, []);
});

test("send: a conversation that isn't the owner's DM is refused, a recap there before any message is read", { skip }, async (t) => {
  const others = { [OPEN_CHANNEL.id]: { getone: OPEN_CHANNEL, rows: [botPost(idOf(1))] }, [idOf(7)]: dmWith(STRANGER, [botPost(idOf(2))]) };
  for (const id of Object.keys(others)) {
    for (const text of ["hello", RECAP]) {
      const s = setup(t, { conversations: others });
      await assert.rejects(s.send(`conv:${toPeer(id)}`, text), /not the owner's DM/, `${id}: ${text}`);
      assert.deepEqual(s.api.paths(), [GETONE]);
      assert.equal(existsSync(s.ownPostsPath), false);
    }
  }
});

test("send: a cron recap sends nothing and gives the id of the post it recaps", { skip }, async (t) => {
  const s = setup(t);
  s.api.conversations[DM.id].rows.push(botPost(idOf(1)));
  assert.deepEqual(await s.send(`conv:${PEER}`, RECAP), { messageId: idOf(1), suppressed: true });
  assert.deepEqual(s.api.posts(), []);
  assert.deepEqual(s.api.reads(), [null], "the newest page, no index");
  assert.ok(s.warnings().some((w) => w.includes("suppressed cron meta-recap") && w.includes(idOf(1))));
});

test("728 send: a bare recap with no target of its own is held, its receipt read in defaultTo's DM", { skip }, async (t) => {
  for (const to of [undefined, null, ""]) {
    const s = setup(t);
    s.api.conversations[DM.id].rows.push(botPost(idOf(1)));
    assert.deepEqual(await s.send(to, RECAP), { messageId: idOf(1), suppressed: true }, String(to));
    assert.deepEqual(s.api.posts(), []);
  }
});

test("send: a cron recap of nothing the bot posted has no id, so the run stays not delivered", { skip }, async (t) => {
  const s = setup(t);
  assert.deepEqual(await s.send(`conv:${PEER}`, RECAP), { messageId: undefined, suppressed: true });
  assert.deepEqual(s.api.posts(), []);
  assert.ok(s.warnings().some((w) => w.includes("no recent bot post found")));
});

test("send: a bare cron failure alert sends nothing", { skip }, async (t) => {
  const s = setup(t);
  assert.deepEqual(await s.send(`conv:${PEER}`, '⚠️ Cron job "x" failed: boom'), { messageId: undefined, suppressed: true });
  assert.deepEqual(s.api.calls, []);
});

test("send: sendText is one call of sendToComms, which by default keeps ids in the plugin's own file", () => {
  const source = readFileSync(new URL("../src/outbound.js", import.meta.url), "utf8");
  assert.match(source, /^ {4}sendText: \(\{ cfg, to, text, replyToId, sessionKey \}\) => sendToComms\(\{ cfg, to, text, replyToId, sessionKey \}\),$/m);
  assert.match(source, /export async function sendToComms\(\{ cfg, to, text, replyToId, sessionKey \}, \{ fetchImpl = fetch, ownPostsPath = statePaths\(\)\.ownPosts, queuePath = statePaths\(\)\.queue, held = HELD \} = \{\}\)/);
  assert.match(source, /import \{ statePaths \} from "\.\/paths\.js";/);
});

// ---- comms-plugin-576: a send to a thread (spec Design 7, B1-B6). Never channel-wide: every case ends with assertNeverWide.
const OPEN = { groupPolicy: "open" };
const TPEER = peerOf(1);
const NEW = 1000004;
const DEFAULTS = { use_default_recipients: true, default_recipients: [NEW, BOT], default_groups: ["g1"] };
const comment = (i, over = {}) => ({ id: `cb${i}`, thread_id: idOf(1), obj_index: i, creator: BOT, creator_name: "User A", posted_ts: Math.floor(Date.now() / 1000) - 600, content: "# Digest", system_message: null, deleted: false, ...over });

test("B1 a send to a thread, by either form, is one comment to the channel's default recipients, never its default groups", { skip }, async (t) => {
  const s = setup(t, { threads: { [idOf(1)]: threadWith() }, channels: { [channelOf(1)]: DEFAULTS }, section: OPEN });
  for (const to of [`thread:${TPEER}`, `todoist-comms:thread:${TPEER}`]) {
    const { messageId } = await s.send(to);
    const c = s.api.commentAdds().at(-1);
    assert.deepEqual([c.thread_id, c.recipients, c.groups, c.content, c.id], [idOf(1), [NEW], [], "hello", messageId], to);
    assert.equal(s.recorded(messageId), true, "not a reply: on own-posts");
  }
  assert.deepEqual(s.api.calls.map((c) => c.path), ["threads/getone", "channels/getone", "comments/add", "threads/getone", "channels/getone", "comments/add"]);
  assert.equal(s.api.calls[1].query.id, channelOf(1), "the thread's own channel");
  assert.equal(s.api.posts().length, 0, "nothing in a DM");
  assertNeverWide(s.api);
});

test("B2 without the channel's defaults: the thread's recipients and creator with its groups, else its participants, else refused", { skip }, async (t) => {
  const own = setup(t, { threads: { [idOf(1)]: threadWith({ over: { recipients: [1000005], groups: ["g2", "EVERYONE", "EVERYONE_IN_THREAD"] } }) }, channels: { [channelOf(1)]: { ...DEFAULTS, use_default_recipients: false } }, section: OPEN });
  await own.send(`thread:${TPEER}`);
  assert.deepEqual(own.api.commentAdds().map((c) => [c.recipients, c.groups]), [[[1000005, OWNER], ["g2"]]]);
  assertNeverWide(own.api);
  const bots = setup(t, { threads: { [idOf(1)]: threadWith({ creator: BOT, over: { recipients: [], groups: [], participants: [BOT, 1000006] } }) }, channels: { [channelOf(1)]: {} }, section: OPEN });
  await bots.send(`thread:${TPEER}`);
  assert.deepEqual(bots.api.commentAdds().map((c) => [c.recipients, c.groups]), [[[1000006], []]]);
  assertNeverWide(bots.api);
  const nobody = setup(t, { threads: { [idOf(1)]: threadWith({ creator: BOT, over: { recipients: [], groups: ["EVERYONE"], participants: [BOT] } }) }, channels: { [channelOf(1)]: DEFAULTS, ...{} }, section: OPEN });
  nobody.api.channels[channelOf(1)] = { ...DEFAULTS, default_recipients: [BOT] };
  await assert.rejects(nobody.send(`thread:${TPEER}`), /nobody to notify/);
  assert.equal(nobody.api.count("comments/add"), 0);
  assert.equal(existsSync(nobody.ownPostsPath), false, "nothing recorded");
});

test("B3 a channel that can't be read falls to the thread's audience with one log line; a thread that can't be read is refused", { skip }, async (t) => {
  const s = setup(t, { threads: { [idOf(1)]: threadWith({ over: { recipients: [1000005], groups: [] } }) }, section: OPEN });
  await s.send(`thread:${TPEER}`);
  assert.deepEqual(s.api.commentAdds().map((c) => [c.recipients, c.groups]), [[[1000005, OWNER], []]]);
  assert.equal(s.warnings().filter((w) => /channel/.test(w) && w.includes(`thread:${TPEER}`)).length, 1, JSON.stringify(s.warnings()));
  assertNeverWide(s.api);
  const gone = setup(t, { channels: { [channelOf(1)]: DEFAULTS }, section: OPEN });
  await assert.rejects(gone.send(`thread:${TPEER}`), /can't be read/);
  assert.deepEqual(gone.api.paths(), ["threads/getone"], "no channel read, no post");
});

test("B4 a cron recap to a thread posts nothing: the bot's comment there 10 minutes ago is its receipt; none, no id", { skip }, async (t) => {
  const s = setup(t, { threads: { [idOf(1)]: threadWith({ comments: [comment(0), comment(1, { id: "co1", creator: OWNER })] }) }, channels: { [channelOf(1)]: DEFAULTS }, section: OPEN });
  assert.deepEqual(await s.send(`thread:${TPEER}`, RECAP), { messageId: "cb0", suppressed: true });
  assert.deepEqual(s.api.paths(), ["threads/getone", "comments/get"]);
  const none = setup(t, { threads: { [idOf(1)]: threadWith({ comments: [comment(0, { creator: OWNER })] }) }, channels: { [channelOf(1)]: DEFAULTS }, section: OPEN });
  assert.deepEqual(await none.send(`thread:${TPEER}`, RECAP), { messageId: undefined, suppressed: true });
  for (const x of [s, none]) {
    assert.equal(x.api.count("comments/add"), 0);
    assertNeverWide(x.api);
  }
});

test("641 T5 a thread recap's receipt is within the hour, as a DM's: the bot's comment of 61 minutes ago is none", { skip }, async (t) => {
  const old = comment(0, { posted_ts: Math.floor(Date.now() / 1000) - 61 * 60 });
  const s = setup(t, { threads: { [idOf(1)]: threadWith({ comments: [old] }) }, channels: { [channelOf(1)]: DEFAULTS }, section: OPEN });
  assert.deepEqual(await s.send(`thread:${TPEER}`, RECAP), { messageId: undefined, suppressed: true });
  assert.equal(s.api.count("comments/add"), 0);
});

test("B4 a recap that names the thread it posted to, by its peer, posts nothing there, as a DM's does (final-1b FB1)", { skip }, async (t) => {
  // A peer that starts with a letter, so no Twist thread number ("thread" and six digits) can match by accident.
  const peer = "a19b2f3a7c4d7e8fa1b2c3d4e5f60718";
  const id = fromPeer(peer);
  const texts = [
    `✅ Batch Grade Creative Network done — posted the run summary to thread:${peer}`,
    `Observations Digest delivered to thread:${peer}.`,
    `Digest posted to todoist-comms:thread:${peer}.`,
  ];
  for (const text of texts) {
    const s = setup(t, { threads: { [id]: threadWith({ comments: [comment(0, { thread_id: id })] }) }, channels: { [channelOf(1)]: DEFAULTS }, section: OPEN });
    assert.deepEqual(await s.send(`thread:${peer}`, text), { messageId: "cb0", suppressed: true }, text);
    assert.equal(s.api.count("comments/add"), 0, text);
  }
});

test("B5 while threads are off (groupPolicy absent or disabled) a thread send is refused before any Comms call, a report and a recap alike", { skip }, async (t) => {
  for (const section of [{}, { groupPolicy: "disabled" }, { groupPolicy: "everyone" }]) {
    for (const text of ["# Report", RECAP]) {
      const s = setup(t, { threads: { [idOf(1)]: threadWith({ comments: [comment(0)] }) }, channels: { [channelOf(1)]: DEFAULTS }, section });
      await assert.rejects(s.send(`thread:${TPEER}`, text), /threads are off/, JSON.stringify([section, text]));
      assert.deepEqual(s.api.calls, [], JSON.stringify([section, text]));
    }
  }
});

test("641 B2 openclaw's restart notice to a thread: refused before any call while threads are off, one named-people comment once they are on", { skip }, async (t) => {
  const NOTICE = "I'm continuing your interrupted request now (the gateway has just restarted).";
  const threads = { [idOf(1)]: threadWith({ over: { recipients: [1000005], groups: ["EVERYONE"] } }) };
  for (const to of [`thread:${TPEER}`, `todoist-comms:thread:${TPEER}`]) {
    const off = setup(t, { threads, channels: { [channelOf(1)]: {} }, section: { groupPolicy: "disabled" } });
    await assert.rejects(off.send(to, NOTICE), /threads are off/, to);
    assert.deepEqual(off.api.calls, [], to);
    const on = setup(t, { threads, channels: { [channelOf(1)]: {} }, section: OPEN });
    await on.send(to, NOTICE);
    assert.deepEqual(on.api.commentAdds().map((c) => [c.content, c.recipients, c.groups]), [[NOTICE, [1000005, OWNER], []]], to);
    assertNeverWide(on.api);
  }
});

test("B6 defaultTo and criticalTo stay conv: targets: a thread there is refused (contract comms-channel 1.1 §6)", { skip }, async (t) => {
  const s = setup(t, { threads: { [idOf(1)]: threadWith() }, channels: { [channelOf(1)]: DEFAULTS }, section: { ...OPEN, defaultTo: `thread:${TPEER}` } });
  await assert.rejects(s.send(undefined), /defaultTo must be a conv: target/);
  assert.deepEqual(s.api.calls, []);
  const { criticalTarget } = await import("../src/loop-breaker.js");
  assert.throws(() => criticalTarget({ criticalTo: `thread:${TPEER}` }, `conv:${PEER}`), /criticalTo must be a conv: target/);
  assert.throws(() => criticalTarget({ criticalTo: undefined }, `thread:${TPEER}`), /defaultTo must be a conv: target/);
  assert.deepEqual(criticalTarget({ criticalTo: `conv:${PEER}` }, `conv:${PEER}`), { kind: "conv", id: PEER });
});

// ---- comms-plugin-641: an outbound send Comms didn't tell everyone of

const MISSED = { users: [{ id: OWNER, full_name: "User B" }, { id: 1000005, full_name: "Ben" }], channels: { [channelOf(1)]: {} }, section: OPEN };
const missed = () => ({ [idOf(1)]: threadWith({ title: "Plans", over: { recipients: [1000005], groups: [] } }) });
const soon = async (ok, what) => {
  for (const from = Date.now(); !ok(); await new Promise((r) => setTimeout(r, 5))) assert.ok(Date.now() - from < 10_000, `${what} not within 10 s`);
};

test("641 D4 an outbound send Comms didn't notify a person of: its id, one comment, one alert to the ops target", { skip }, async (t) => {
  const s = setup(t, { ...MISSED, threads: missed() });
  dropping(s.api, [1000005]);
  const answer = await s.send(`thread:${TPEER}`);
  assert.deepEqual(answer, { messageId: s.api.commentAdds()[0].id });
  await soon(() => notTold(s.api).length > 0, "the alert");
  assert.match(notTold(s.api)[0], /Comms didn't notify Ben about the bot's post in “Plans”\./);
  await s.send(`thread:${TPEER}`); // the same miss, held; its alert would go out before the next one's
  dropping(s.api, [1000005, OWNER]);
  await s.send(`thread:${TPEER}`);
  await soon(() => notTold(s.api).some((a) => a.includes("User B")), "the other miss's alert");
  assert.equal(s.api.commentAdds().length, 3);
  assert.equal(notTold(s.api).length, 2, "the same miss in the same thread is held across sends for 6 hours");
});

test("641 D6 the same people missed in another thread is another alert, outbound", { skip }, async (t) => {
  const both = { ...missed(), [idOf(2)]: threadWith({ title: "Budget", over: { recipients: [1000005], groups: [] } }) };
  const s = setup(t, { ...MISSED, threads: both });
  dropping(s.api, [1000005]);
  await s.send(`thread:${TPEER}`);
  await soon(() => notTold(s.api).length === 1, "the first alert");
  await s.send(`thread:${peerOf(2)}`);
  await soon(() => notTold(s.api).some((a) => a.includes("Budget")), "the second thread's alert");
});

test("641 D4 an alert that fails: the send still gives its id, and the failure is logged", { skip }, async (t) => {
  const s = setup(t, { ...MISSED, threads: missed(), over: { "conversation_messages/add": () => new Response("", { status: 500 }) } });
  dropping(s.api, [1000005]);
  const { messageId } = await s.send(`thread:${TPEER}`);
  assert.equal(messageId, s.api.commentAdds()[0].id);
  await soon(() => s.warnings().some((w) => /alert delivery failed/.test(w)), "the failure's line");
});

test("641 D4 an alert that never ends: the send doesn't wait for it", { skip }, async (t) => {
  let release;
  const s = setup(t, { ...MISSED, threads: missed(), over: { "conversation_messages/add": () => new Promise((r) => { release = () => r(new Response("", { status: 500 })); }) } });
  dropping(s.api, [1000005]);
  let timer;
  const late = new Promise((r) => { timer = setTimeout(() => r("still waiting after 2 s"), 2000); });
  const sent = s.send(`thread:${TPEER}`);
  const first = await Promise.race([sent, late]);
  clearTimeout(timer);
  await soon(() => release, "the alert's post");
  release();
  await sent;
  assert.deepEqual(first, { messageId: s.api.commentAdds()[0].id });
});

test("641 W1 a cron recap that names its place in words posts nothing there: a thread's and the owner's DM's", { skip }, async (t) => {
  const s = setup(t, { threads: { [idOf(1)]: threadWith({ comments: [comment(0)] }) }, channels: { [channelOf(1)]: DEFAULTS }, section: OPEN });
  assert.deepEqual(await s.send(`thread:${TPEER}`, `Observations Digest delivered to thread ${TPEER}.`), { messageId: "cb0", suppressed: true });
  assert.deepEqual(await s.send(`conv:${PEER}`, `Observations Digest delivered to conv ${PEER}.`), { messageId: undefined, suppressed: true });
  assert.deepEqual([s.api.count("comments/add"), s.api.posts().length], [0, 0]);
});

test("641 C5 an outbound send to a closed thread is refused, saying so, with nothing sent or recorded", { skip }, async (t) => {
  const s = setup(t, { threads: { [idOf(1)]: threadWith({ over: { closed: true } }) }, channels: { [channelOf(1)]: DEFAULTS }, section: OPEN });
  await assert.rejects(s.send(`thread:${TPEER}`, "# Report"), { message: `todoist-comms: thread:${TPEER} is closed: nothing was sent` });
  assert.deepEqual(s.api.paths(), ["threads/getone"]);
  assert.equal(existsSync(s.ownPostsPath), false, "nothing recorded");
});

test("641 D4 a suppressed send stays suppressed, with no alert", { skip }, async (t) => {
  const s = setup(t, { ...MISSED, threads: missed() });
  assert.deepEqual(await s.send(`thread:${TPEER}`, '⚠️ Cron job "x" failed: boom'), { messageId: undefined, suppressed: true });
  assert.deepEqual(notTold(s.api), []);
});

/** One send with no ownPostsPath, as openclaw makes it, from a folder of its own with OPENCLAW_STATE_DIR as `value`. */
async function sendAsOpenclaw(t, value) {
  const s = setup(t);
  const was = { cwd: process.cwd(), dir: process.env.OPENCLAW_STATE_DIR };
  const cwd = tempDir();
  process.chdir(cwd);
  process.env.OPENCLAW_STATE_DIR = value;
  t.after(() => {
    process.chdir(was.cwd);
    if (was.dir === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = was.dir;
  });
  const cfg = { channels: { "todoist-comms": { token: "fake", workspaceId: 1000002, botUserId: BOT, dmPolicy: "allowlist", allowFrom: [String(OWNER)] } } };
  return { s, cwd, sent: outbound.sendToComms({ cfg, to: `conv:${PEER}`, text: "hello" }, { fetchImpl: s.api.fetchImpl }) };
}

for (const value of ["rel/state", " "]) {
  test(`657: a tool send with OPENCLAW_STATE_DIR ${JSON.stringify(value)} is refused: nothing is posted, no folder is made`, { skip }, async (t) => {
    const { s, cwd, sent } = await sendAsOpenclaw(t, value);
    await assert.rejects(sent, /OPENCLAW_STATE_DIR is ".*", which is not an absolute path/);
    assert.deepEqual([s.api.calls, readdirSync(cwd)], [[], []]);
  });
}

test("657: after a tool send, comms-state/own-posts.json holds its id", { skip }, async (t) => {
  const state = tempDir();
  const { messageId } = await (await sendAsOpenclaw(t, state)).sent;
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(state, "comms-state", "own-posts.json"), "utf8")).posts), [messageId]);
});

// ------------------------------------------------------------------- comms-plugin-677

const ANYBODY = { dmPolicy: "open", allowFrom: ["*", String(OWNER)] };

test("677: open to anybody: a send still reaches only the DM of somebody allowFrom lists by id", { skip }, async (t) => {
  const conversations = { [idOf(7)]: dmWith(STRANGER, [botPost(idOf(2))]) };
  for (const text of ["hello", RECAP]) {
    const s = setup(t, { section: ANYBODY, conversations });
    await assert.rejects(s.send(`conv:${peerOf(7)}`, text), /not the owner's DM: nothing was sent \(the other person is not in allowFrom\)/, text);
    assert.deepEqual(s.api.paths(), [GETONE]);
  }
  const s = setup(t, { section: ANYBODY, conversations });
  await s.send(undefined);
  assert.deepEqual(s.api.posts().map((p) => p.conversation_id), [DM.id], "defaultTo, the listed owner's DM");
});

test('677: open to anybody with "*" alone: no send reaches a DM, the ops target\'s included', { skip }, async (t) => {
  const s = setup(t, { section: { dmPolicy: "open", allowFrom: ["*"] } });
  await assert.rejects(s.send(undefined), /not the owner's DM/);
  assert.deepEqual(s.api.posts(), []);
});

test("677: a listed person's DM in another workspace is refused", { skip }, async (t) => {
  const s = setup(t, { section: { allowFrom: [String(STRANGER)] }, conversations: { [idOf(7)]: dmWith(STRANGER, [], { workspace_id: 1000099 }) } });
  await assert.rejects(s.send(`conv:${peerOf(7)}`), /not the owner's DM.*not in the configured workspace/);
  assert.deepEqual(s.api.posts(), []);
});

test('677: open to anybody with "*" alone: the alert about a person Comms did not notify is refused too', { skip }, async (t) => {
  const s = setup(t, { ...MISSED, threads: missed(), section: { ...OPEN, dmPolicy: "open", allowFrom: ["*"] } });
  dropping(s.api, [1000005]);
  await s.send(`thread:${TPEER}`);
  await soon(() => s.warnings().some((w) => w.includes("not the owner's DM: nothing was sent")), "the refusal");
  assert.deepEqual(s.api.posts(), []);
});

// ------------------------------------------------------------------- comms-plugin-683

// openclaw calls sendText for a cron job's last message and for the agent's message tool alike, with nothing the plugin
// can tell them apart by, so the recap rule holds for both.
for (const [path, extra] of [["a cron delivery", {}], ["a message-tool send", { accountId: "default", threadId: null, replyToId: null }]]) {
  test(`683: ${path} through sendText: news after "posted to" is posted whole, a bare recap is held`, { skip }, async (t) => {
    const s = setup(t);
    const was = { fetch: globalThis.fetch, dir: process.env.OPENCLAW_STATE_DIR };
    globalThis.fetch = s.api.fetchImpl;
    process.env.OPENCLAW_STATE_DIR = tempDir();
    t.after(() => {
      globalThis.fetch = was.fetch;
      if (was.dir === undefined) delete process.env.OPENCLAW_STATE_DIR;
      else process.env.OPENCLAW_STATE_DIR = was.dir;
    });
    const threads = { [idOf(1)]: threadWith({ comments: [comment(0)] }) };
    Object.assign(s.api.threads, threads);
    s.api.channels[channelOf(1)] = DEFAULTS;
    const cfg = { channels: { "todoist-comms": { token: "fake", workspaceId: 1000002, botUserId: BOT, dmPolicy: "allowlist", allowFrom: [String(OWNER)], defaultTo: `conv:${PEER}`, ...OPEN } } };
    const send = (to, text) => outbound.commsOutbound.attachedResults.sendText({ cfg, to, text, ...extra });
    const bare = `Posted the digest to thread ${TPEER}.`;
    const news = `Posted the weekly report to thread ${TPEER}. Two projects need a decision by Friday.\n\nThe first is the launch.`;
    assert.equal((await send(`conv:${PEER}`, bare)).suppressed, true);
    assert.deepEqual(await send(`thread:${TPEER}`, bare), { messageId: "cb0", suppressed: true });
    assert.deepEqual([s.api.posts().length, s.api.count("comments/add")], [0, 0]);
    // News after a first paragraph, and after the first 160 characters, that are a bare recap.
    const late = `${bare}${" ".repeat(160 - bare.length)}\n\nThe Stripe sync is down.`;
    for (const text of [news, late]) { await send(`conv:${PEER}`, text); await send(`thread:${TPEER}`, text); }
    assert.deepEqual([s.api.posts().map((p) => p.content), s.api.commentAdds().map((c) => c.content)], [[news, late], [news, late]]);
    assertNeverWide(s.api);
  });
}
