// comms-plugin-555: thread comments through the real monitor, from the poll to the turn, with openclaw stubbed and the
// Comms API in memory (test/fake-comms.js). Threads are read only when groupPolicy is open or allowlist, and nothing is
// posted to a thread before comms-plugin-576. Every wait here ends within 10 s.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCursorStore } from "../src/state.js";
import { subjectOfPeer } from "../src/urgent-wakes.js";
import { skip, stubSdk } from "./sdk-stubs.js";
import { BOT, DM, OWNER, PEER, STRANGER, channelOf, fakeComms, idOf, peerOf, threadWith } from "./fake-comms.js";

const asked = (globalThis.askedOf555 = { ingress: [], route: [] });
const monitor = stubSdk({
  "openclaw/plugin-sdk/channel-ingress-runtime": `
    export const createChannelIngressResolver = () => ({ message: async (m) => {
      globalThis.askedOf555.ingress.push(m);
      return { ingress: { admission: "dispatch" }, commandAccess: { authorized: true } };
    } });
    export const defineStableChannelIngressIdentity = (x) => x;`,
  "openclaw/plugin-sdk/inbound-envelope": `
    export function resolveInboundRouteEnvelopeBuilderWithRuntime(r) {
      globalThis.askedOf555.route.push(r);
      return { route: { agentId: "main", sessionKey: "agent:main:todoist-comms:" + r.peer.kind + ":" + r.peer.id, accountId: "default" }, buildEnvelope: ({ body }) => ({ storePath: "/nonexistent", body }) };
    }`,
}) ? await import("../src/monitor.js") : null;
const runtimeStore = monitor && (await import("../src/runtime.js"));

const T0 = 1_785_900_000_000;
const MENTION = `[User A](comms-mention://${BOT})`;
const THREAD = idOf(1);
const TPEER = peerOf(1);
const CHANNEL_PEER = peerOf(901);
const comment = (i, over = {}) => ({
  id: `cm${i}`, thread_id: THREAD, obj_index: i, creator: OWNER, creator_name: "User B",
  posted_ts: T0 / 1000 - 5, content: `${MENTION} hello`, attachments: [], system_message: null, deleted: false, ...over,
});
const fresh = (over = {}) => threadWith({ title: "Plans", content: "the opening post", posted_ts: T0 / 1000 - 60, ...over });
const SECTION = { token: "fake", workspaceId: 1000002, botUserId: String(BOT), dmPolicy: "allowlist", allowFrom: [String(OWNER)], defaultTo: `conv:${PEER}`, pollIntervalMs: 20 };

/**
 * The real monitor over the fake. `config` is the section's thread keys; `h.setConfig` replaces the whole config with
 * a new object, as openclaw does. `dispatch(ctx, delivery)` is the agent's turn (default: it answers "hello").
 */
async function start(t, { threads = {}, conversations = {}, config = {}, dispatch, fail = {}, over = {}, threadPhaseMs, loadSdk, at = {}, statusSink } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "commsti-"));
  const clock = { t: T0 };
  const now = () => clock.t;
  // The owner's DM, with no unread message: its last index matches its rows, so its sweep reports nothing.
  const api = fakeComms({ conversations: { [DM.id]: { getone: { ...DM, last_obj_index: -1 }, rows: [] }, ...conversations }, threads, now, fail, over });
  let current = { channels: { "todoist-comms": { ...SECTION, ...config } } };
  let broken = false;
  const contexts = [];
  const logs = [];
  asked.ingress.length = 0;
  asked.route.length = 0;
  runtimeStore.setCommsRuntime({
    config: { current: () => { if (broken) throw new Error(typeof broken === "string" ? broken : "the config is being rewritten"); return current; } },
    logging: { shouldLogVerbose: () => false },
    channel: {
      reply: { finalizeInboundContext: (c) => c, dispatchReplyWithBufferedBlockDispatcher() {} },
      inbound: { dispatchReply: async ({ ctxPayload, delivery }) => { contexts.push(ctxPayload); await (dispatch ? dispatch(ctxPayload, delivery) : delivery.deliver({ text: "hello" })); } },
      session: { recordInboundSession() {} },
    },
  });
  const cursors = createCursorStore(join(dir, "cursors.json"));
  await cursors.load();
  for (const [peer, i] of Object.entries(at)) await cursors.setCursor("threads", peer, i);
  const ended = new AbortController();
  const { stop } = await monitor.monitorCommsProvider({
    abortSignal: ended.signal, accountId: "default", config: current, cursors, queuePath: join(dir, "queue.json"), ownPostsPath: join(dir, "own-posts.json"),
    runtime: { log: (m) => logs.push(m), error: (m) => logs.push(m) }, fetchImpl: api.fetchImpl, now, env: { OPENCLAW_STATE_DIR: dir },
    ...(threadPhaseMs ? { threadPhaseMs } : {}), ...(loadSdk ? { loadSdk } : {}), ...(statusSink ? { statusSink } : {}),
  });
  t.after(() => {
    stop();
    ended.abort();
    rmSync(dir, { recursive: true, force: true });
  });
  const json = (name) => (existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), "utf8")) : {});
  const h = {
    dir, api, clock, logs, contexts, cursors, stop,
    setConfig: (section) => { current = { channels: { "todoist-comms": { ...SECTION, ...section } } }; },
    /** The whole config replaced, the section included or not. */
    setWholeConfig: (whole) => { current = whole; },
    /** Every later config read throws (with `on` as its message when a string), as one caught mid-rewrite might; `false` mends it. */
    breakConfig: (on = true) => { broken = on; },
    items: () => Object.values(json("queue.json").items ?? {}),
    threadItems: () => h.items().filter((i) => i.kind === "thread"),
    cursor: () => json("cursors.json").threads?.[TPEER],
    count: (path) => api.calls.filter((c) => c.path === path).length,
    /** Waits until `ok()` holds, at most 10 s. */
    async until(ok, what) {
      for (const from = Date.now(); !ok(); await new Promise((r) => setTimeout(r, 10))) {
        if (Date.now() - from > 10_000) assert.fail(`${what} not within 10 s: ${JSON.stringify({ calls: api.calls.map((c) => c.path), items: h.items(), logs })}`);
      }
    },
    /** Waits for `n` more cycles: each starts with one conversations/get_unread. */
    async cycles(n) {
      const want = h.count("conversations/get_unread") + n;
      await h.until(() => h.count("conversations/get_unread") >= want, `${n} cycles`);
    },
    /**
     * Walks the thread item down the retry ladder: each time it waits for a retry, the clock moves to just past it.
     * The clock never moves under a running turn, so no hung-turn alert is raised.
     */
    async ladder() {
      const item = () => h.threadItems()[0];
      for (let i = 0; i < 12 && item()?.state !== "failed"; i++) {
        await h.until(() => item() && item().attempts > 0 && item().state !== "processing", "a settled attempt");
        if (item().state === "queued") {
          const next = item().nextAttemptAt;
          h.clock.t = Math.max(h.clock.t, next + 1);
          await h.until(() => item().state !== "queued" || item().nextAttemptAt !== next, "the next attempt");
        }
      }
    },
    /** The thread mark_read answered as the fake does, after `then()` runs: a change between a sweep and the next tick. */
    onMark(then) {
      api.over["threads/mark_read"] = ({ body }) => {
        then?.(body);
        const th = api.threads[body.thread_id];
        th.marked = body.obj_index;
        const last = th.last ?? Math.max(-1, ...th.comments.map((c) => c.obj_index));
        if (!th.stayListed) {
          if (body.obj_index >= last) th.listed = false;
          else th.unreadAt = body.obj_index + 1;
        }
        return { status: "ok" };
      };
    },
  };
  return h;
}

const ONE = {
  "threads/getone": () => "threads/getone",
  "comments/get": () => "comments/get",
  "reactions/add": (c) => `add ${c.body.reaction} ${c.body.comment_id ? `comment ${c.body.comment_id}` : c.body.thread_id ? `thread ${c.body.thread_id}` : `message ${c.body.message_id}`}`,
  "reactions/remove": (c) => `remove ${c.body.reaction} ${c.body.comment_id ? `comment ${c.body.comment_id}` : c.body.thread_id ? `thread ${c.body.thread_id}` : `message ${c.body.message_id}`}`,
  "threads/mark_read": (c) => `mark ${c.body.obj_index}`,
};
const lines = (api) => api.calls.map((c) => ONE[c.path]?.(c) ?? c.path);
function inOrder(api, wants) {
  const calls = lines(api);
  let at = -1;
  for (const want of wants) {
    at = calls.indexOf(want, at + 1);
    assert.notEqual(at, -1, `"${want}" is missing, or out of order, in:\n${calls.join("\n")}`);
  }
}

test("C1 a thread mention reaches the agent: read, acked by comment id, marked, dispatched to the thread's group session", { skip }, async (t) => {
  const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: { groupPolicy: "open" } });
  await h.until(() => h.contexts.length === 1, "the dispatch");
  inOrder(h.api, ["threads/get_unread", "threads/getone", "comments/get", "add ⏳ comment cm0", "mark 0"]);
  const route = asked.route[0].peer;
  assert.deepEqual(route, { kind: "group", id: `thread:${TPEER}` });
  assert.equal(route.id, route.id.toLowerCase());
  const row = JSON.parse(readFileSync(new URL("./fixtures/contract/session-keys.json", import.meta.url), "utf8")).sessions.find((s) => s.channel === "todoist-comms" && s.session.includes(":group:thread:"));
  assert.equal(`agent:main:todoist-comms:${route.kind}:${route.id}`, row.session.replace(row.peer, TPEER));
  assert.ok(`agent:main:todoist-comms:${route.kind}:${route.id}`.endsWith(`:todoist-comms:group:thread:${TPEER}`));
  assert.equal(asked.ingress[0].conversation.kind, "group");
  assert.equal(asked.ingress[0].policy.activation.requireMention, true, "the channel's rule reaches openclaw's gate");
  const [ctx] = h.contexts;
  assert.match(ctx.BodyForAgent, /@User A hello/);
  assert.doesNotMatch(ctx.BodyForAgent, /comms-mention:\/\//);
  assert.match(ctx.BodyForAgent, /Conversation so far:\nUser B: the opening post\n/);
  assert.deepEqual([ctx.ChatType, ctx.GroupSubject, ctx.MessageSid], ["group", "Plans", "cm0"]);
  const [item] = h.threadItems();
  assert.equal(subjectOfPeer(item.peerId), `comms:thread:${TPEER}`);
});

test("C18 a thread turn runs once and posts nothing: no comment, no DM, no ✅ or ❌, one line naming 576, skipped no-thread-replies", { skip }, async (t) => {
  const outbound = [];
  const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: { groupPolicy: "open" }, statusSink: (s) => { if (s?.lastOutboundAt) outbound.push(s); } });
  await h.until(() => h.threadItems()[0]?.state === "skipped", "the skip");
  const [item] = h.threadItems();
  assert.equal(item.reason, "no-thread-replies");
  assert.deepEqual(h.api.commentAdds(), []);
  assert.equal(h.count("conversation_messages/add"), 0, JSON.stringify(h.api.posts()));
  assert.deepEqual(lines(h.api).filter((l) => /✅|❌/.test(l)), []);
  assert.ok(lines(h.api).includes("remove ⏳ comment cm0"));
  const held = h.logs.filter((l) => /576/.test(l));
  assert.equal(held.length, 1, h.logs.join("\n"));
  assert.match(held[0], /thread-comment:cm0/);
  assert.ok(held[0].includes(`thread:${TPEER}`), held[0]);
  assert.match(held[0], /\b1 block\b/);
  assert.equal(h.logs.filter((l) => /reply delivery .*failed/.test(l)).length, 0);
  assert.deepEqual(outbound, [], "nothing recorded as sent");
  h.clock.t += 31_000;
  await h.cycles(3);
  assert.equal(h.contexts.length, 1);
  assert.equal(h.count("conversation_messages/add"), 0, "no alert");
});

test("C18 one line a turn: three blocks held back log one line counting 3; a turn with none logs one counting 0", { skip }, async (t) => {
  const three = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: { groupPolicy: "open" },
    dispatch: async (_, delivery) => { for (const text of ["one", "two", "three"]) await delivery.deliver({ text }); },
  });
  await three.until(() => three.threadItems()[0]?.state === "skipped", "the skip");
  const held = three.logs.filter((l) => /576/.test(l));
  assert.equal(held.length, 1, three.logs.join("\n"));
  assert.match(held[0], /\b3 blocks\b/);
  assert.deepEqual(three.api.commentAdds(), []);
  const none = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: { groupPolicy: "open" }, dispatch: async () => {} });
  await none.until(() => none.threadItems()[0]?.state === "skipped", "the skip");
  assert.equal(none.threadItems()[0].reason, "no-thread-replies");
  const quiet = none.logs.filter((l) => /576/.test(l));
  assert.equal(quiet.length, 1, none.logs.join("\n"));
  assert.match(quiet[0], /\b0 blocks\b/);
});

test("the producer reads the refreshed config: a comment after the policy goes to disabled is not read or queued, its cursor moves", { skip }, async (t) => {
  const th = fresh({ comments: [comment(0)] });
  const h = await start(t, { threads: { [THREAD]: th }, config: { groupPolicy: "open" } });
  let once = true;
  h.onMark(() => {
    if (!once) return;
    once = false;
    h.setConfig({ groupPolicy: "disabled" });
    th.comments.push(comment(1, { id: "cm1" }));
  });
  await h.until(() => h.cursor() === 1, "the cursor at 1");
  assert.equal(h.count("comments/get"), 1, "only the open sweep read comments");
  assert.ok(!lines(h.api).includes("add ⏳ comment cm1"));
  assert.ok(!h.items().some((i) => i.messageId === "cm1"));
});

test("the producer reads the refreshed config: allowlist without the sender drops a new comment at the sweep", { skip }, async (t) => {
  const th = fresh({ comments: [comment(0)] });
  const h = await start(t, { threads: { [THREAD]: th }, config: { groupPolicy: "open" } });
  let once = true;
  h.onMark(() => {
    if (!once) return;
    once = false;
    h.setConfig({ groupPolicy: "allowlist", groupAllowFrom: [String(STRANGER)] });
    th.comments.push(comment(1, { id: "cm1" }));
  });
  await h.until(() => h.cursor() === 1, "the cursor at 1");
  assert.ok(!lines(h.api).includes("add ⏳ comment cm1"));
  assert.ok(!h.items().some((i) => i.messageId === "cm1"));
  assert.ok(h.logs.some((l) => /not admitted by groupPolicy/.test(l)), h.logs.join("\n"));
});

test("the producer and the gate read the refreshed config: a channel that stops requiring the mention lets an unmentioned comment through", { skip }, async (t) => {
  const th = fresh({ creator: BOT, creator_name: "User A", comments: [comment(0)] });
  const h = await start(t, { threads: { [THREAD]: th }, config: { groupPolicy: "open" }, dispatch: async (ctx, d) => { if (ctx.MessageSid === "cm0") await d.deliver({ text: "one" }); } });
  let once = true;
  h.onMark(() => {
    if (!once) return;
    once = false;
    h.setConfig({ groupPolicy: "open", groups: { [CHANNEL_PEER]: { requireMention: false } } });
    th.comments.push(comment(1, { id: "cm1", content: "no mention" }));
  });
  await h.until(() => h.contexts.length === 2, "both dispatches");
  assert.equal(h.contexts[1].MessageSid, "cm1");
  assert.equal(asked.ingress[1].policy.activation.requireMention, false, "the gate is asked with the live config");
  await h.until(() => h.threadItems().every((i) => i.state === "skipped"), "both settled");
  const held = h.logs.filter((l) => /576/.test(l));
  assert.deepEqual(held.map((l) => [/cm0|cm1/.exec(l)?.[0], /\d+ blocks?/.exec(l)?.[0]]), [["cm0", "1 block"], ["cm1", "0 blocks"]], "each turn counts its own blocks");
});

test("a config read that throws keeps the last rules: the DM poll goes on, a comment is swept under them, one line", { skip }, async (t) => {
  const th = fresh({ comments: [comment(0)] });
  const h = await start(t, { threads: { [THREAD]: th }, config: { groupPolicy: "open" }, dispatch: async () => {} });
  let once = true;
  h.onMark(() => {
    if (!once) return;
    once = false;
    h.setConfig({ groupPolicy: "allowlist", groupAllowFrom: [String(OWNER)] });
  });
  await h.until(() => h.contexts.length === 1, "the first turn");
  await h.cycles(2); // the allowlist is now the live rule
  h.breakConfig();
  th.comments.push(comment(1, { id: "cm1" }), comment(2, { id: "cm2", creator: STRANGER, creator_name: "User C" }));
  Object.assign(th, { listed: true, unreadAt: 1 }); // listed again from 1, as Comms lists a thread with new comments
  await h.until(() => h.cursor() === 2, "the cursor at 2");
  await h.cycles(2);
  assert.ok(h.items().some((i) => i.messageId === "cm1"), `OWNER's comment queued under the kept allowlist: ${h.logs.join("\n")}`);
  assert.ok(!h.items().some((i) => i.messageId === "cm2"), "the stranger's dropped under it, not under the start account's open");
  const configLines = () => h.logs.filter((l) => /config could not be read/.test(l));
  assert.equal(configLines().length, 1, h.logs.join("\n"));
  assert.match(configLines()[0], /the config is being rewritten/);
  // TK1/TK2: the line is limited per error text, for 10 minutes.
  h.clock.t += 9 * 60_000;
  await h.cycles(2);
  assert.equal(configLines().length, 1, "not again within 10 minutes");
  h.breakConfig("another failure");
  await h.cycles(2);
  assert.equal(configLines().length, 2, "another error text is logged at once");
  h.breakConfig();
  h.clock.t += 2 * 60_000;
  await h.cycles(2);
  assert.deepEqual(configLines().map((l) => /being rewritten|another failure/.exec(l)[0]), ["being rewritten", "another failure", "being rewritten"], "again after 10 minutes");
});

test("a config with no section reads as no thread rules: the next comment is not read", { skip }, async (t) => {
  const th = fresh({ comments: [comment(0)] });
  const h = await start(t, { threads: { [THREAD]: th }, config: { groupPolicy: "open" }, dispatch: async () => {} });
  let once = true;
  h.onMark(() => {
    if (!once) return;
    once = false;
    h.setWholeConfig({ channels: {} });
    th.comments.push(comment(1, { id: "cm1" }));
  });
  await h.until(() => h.cursor() === 1, "the cursor at 1");
  assert.equal(h.count("comments/get"), 1, "only the open sweep read comments");
  assert.ok(!h.items().some((i) => i.messageId === "cm1"));
});

test("C20 a queued thread item is denied after the policy goes to disabled; allowlist at the claim denies a sender outside groupAllowFrom", { skip }, async (t) => {
  const off = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: { groupPolicy: "open" } });
  off.onMark(() => off.setConfig({ groupPolicy: "disabled" }));
  await off.until(() => off.threadItems()[0]?.state === "skipped", "the skip");
  assert.equal(off.threadItems()[0].reason, "admission:thread-policy");
  assert.ok(lines(off.api).includes("remove ⏳ comment cm0"));
  assert.equal(off.contexts.length, 0);

  const allow = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: { groupPolicy: "open" } });
  allow.onMark(() => allow.setConfig({ groupPolicy: "allowlist", groupAllowFrom: [String(STRANGER)] }));
  await allow.until(() => allow.threadItems()[0]?.state === "skipped", "the skip");
  assert.equal(allow.threadItems()[0].reason, "admission:not-in-groupAllowFrom");
  assert.equal(allow.contexts.length, 0);
});

test("the monitor's dark switch: absent, then disabled, reads no comment, acks nothing, queues nothing, marks at the end", { skip }, async (t) => {
  for (const config of [{}, { groupPolicy: "disabled" }]) {
    const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0), comment(1, { id: "cm1" })] }) }, config });
    await h.cycles(3);
    assert.equal(h.count("comments/get"), 0, JSON.stringify(config));
    assert.equal(h.count("reactions/add"), 0);
    assert.deepEqual(h.threadItems(), []);
    assert.ok(lines(h.api).includes("mark 1"));
  }
  const allow = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: { groupPolicy: "allowlist", groupAllowFrom: [String(STRANGER)] } });
  await allow.until(() => allow.cursor() === 0, "the cursor past the comment");
  await allow.cycles(1);
  assert.deepEqual(allow.threadItems(), []);
});

test("the dark switch at -1: marked at -1 and off the list; staying listed, one getone over five cycles inside a minute", { skip }, async (t) => {
  const off = await start(t, { threads: { [THREAD]: fresh() }, config: { groupPolicy: "disabled" } });
  await off.until(() => lines(off.api).includes("mark -1"), "the mark at -1");
  assert.equal(off.api.threads[THREAD].listed, false);
  const stay = await start(t, { threads: { [THREAD]: fresh({ stayListed: true }) }, config: { groupPolicy: "disabled" } });
  await stay.cycles(5);
  assert.equal(stay.count("threads/getone"), 1);
});

test("C4c an unmentioned comment in a no-mention channel reaches the agent: no ⏳ at ingestion, ⏳ at the claim", { skip }, async (t) => {
  // The bot opened the thread, so its opening post is no item and the comment is the one turn.
  const h = await start(t, { threads: { [THREAD]: fresh({ creator: BOT, creator_name: "User A", comments: [comment(0, { content: "no mention" })] }) }, config: { groupPolicy: "open", groups: { [CHANNEL_PEER]: { requireMention: false } } } });
  await h.until(() => h.contexts.length === 1, "the dispatch");
  const calls = lines(h.api);
  assert.ok(calls.indexOf("add ⏳ comment cm0") > calls.indexOf("mark 0"), calls.join("\n"));
  assert.equal(asked.ingress[0].policy.activation.requireMention, false, "the channel's rule reaches openclaw's gate");
});

test("the claim asks the channel's requireMention again: an unmentioned comment queued under false is skipped once the channel requires the mention", { skip }, async (t) => {
  const h = await start(t, { threads: { [THREAD]: fresh({ creator: BOT, creator_name: "User A", comments: [comment(0, { content: "no mention" })] }) }, config: { groupPolicy: "open", groups: { [CHANNEL_PEER]: { requireMention: false } } } });
  h.onMark(() => h.setConfig({ groupPolicy: "open" }));
  await h.until(() => h.threadItems()[0]?.state === "skipped", "the skip");
  assert.equal(h.threadItems()[0].reason, "no-mention");
  assert.equal(h.contexts.length, 0);
});

test("C4a's mark: a mentioned comment's ⏳ is added at ingestion, by comment id, before its mark", { skip }, async (t) => {
  const h = await start(t, { threads: { [THREAD]: fresh({ comments: [comment(0)] }) }, config: { groupPolicy: "open" } });
  await h.until(() => lines(h.api).includes("mark 0"), "the mark");
  const calls = lines(h.api);
  assert.ok(calls.indexOf("add ⏳ comment cm0") < calls.indexOf("mark 0"), calls.join("\n"));
});

test("an opening-post trigger: dispatched with no comment read in its turn and no transcript, ⏳ by thread id, MessageSid thread-post:<peer>", { skip }, async (t) => {
  // One unmentioned comment: the sweep reads it (and drops it); the turn reads nothing.
  const h = await start(t, { threads: { [THREAD]: fresh({ content: `${MENTION} look at this`, comments: [comment(0, { content: "an aside" })] }) }, config: { groupPolicy: "open" } });
  await h.until(() => h.contexts.length === 1, "the dispatch");
  assert.equal(h.count("comments/get"), 1, "the sweep's read only");
  assert.doesNotMatch(h.contexts[0].BodyForAgent, /Conversation so far/);
  assert.ok(lines(h.api).includes(`add ⏳ thread ${THREAD}`));
  assert.equal(h.contexts[0].MessageSid, `thread-post:${TPEER}`);
  assert.match(h.contexts[0].BodyForAgent, /@User A look at this/);
});

test("a comment's transcript: the opening post first, then the 15 comments before the trigger in order, nothing after it", { skip }, async (t) => {
  const quiet = Array.from({ length: 20 }, (_, i) => comment(i, { id: `cm${i}`, content: `comment ${i}` }));
  quiet[18] = comment(18, { id: "cm18", content: `${MENTION} what about this?` });
  // No creator_name on the thread: the opening post's poster is named by the workspace's users (the bot is "User A").
  const h = await start(t, { threads: { [THREAD]: fresh({ creator: BOT, over: { creator_name: undefined }, comments: quiet }) }, config: { groupPolicy: "open" } });
  await h.until(() => h.contexts.length === 1, "the dispatch");
  assert.equal(h.contexts[0].MessageSid, "cm18");
  const before = Array.from({ length: 15 }, (_, k) => `User B: comment ${k + 3}`);
  const block = ["Conversation so far:", "User A: the opening post", ...before].join("\n");
  assert.ok(h.contexts[0].BodyForAgent.includes(`${block}\n\nNew message from User B:`), h.contexts[0].BodyForAgent);
  assert.doesNotMatch(h.contexts[0].BodyForAgent, /comment 19/);
  assert.deepEqual(h.api.commentReads(), [0, 3], "the sweep from 0, the turn from 18 - 15");
});

// ---------------------------------------------------------------- C21: threads never stop DMs

const dmRow = { id: "dmq1", obj_index: 0, creator: OWNER, creator_name: "User B", posted_ts: T0 / 1000 - 5, content: "a question", system_message: null, deleted: false };
const dmAnswered = (h) => h.api.posts().some((p) => p.conversation_id === DM.id && p.content === "hello");
const dmState = (h) => h.items().find((i) => i.kind === "conv")?.state;
const claimed = (s) => s === "processing" || s === "done";

test("C21 a failing thread list: the DM is claimed before the list is asked, and answered; one line in 10 minutes", { skip }, async (t) => {
  let seen;
  let h;
  h = await start(t, {
    conversations: { [DM.id]: { getone: { ...DM, last_obj_index: 0 }, rows: [{ ...dmRow }] } },
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) },
    config: { groupPolicy: "open" },
    fail: { "threads/get_unread": () => { if (seen === undefined) seen = (h && dmState(h)) ?? "absent"; return true; } },
  });
  await h.until(() => dmAnswered(h), "the DM's answer");
  await h.cycles(2);
  assert.ok(claimed(seen), String(seen));
  assert.equal(h.logs.filter((l) => /unread threads could not be read/.test(l)).length, 1, h.logs.join("\n"));
});

test("C21 an SDK that will not load: the DM is claimed before the load is asked, and answered", { skip }, async (t) => {
  let seen;
  let h;
  h = await start(t, {
    conversations: { [DM.id]: { getone: { ...DM, last_obj_index: 0 }, rows: [{ ...dmRow }] } },
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) },
    config: { groupPolicy: "open" },
    loadSdk: async () => { if (seen === undefined) seen = (h && dmState(h)) ?? "absent"; throw new Error("no @todoist/comms-sdk on this box"); },
  });
  await h.until(() => dmAnswered(h), "the DM's answer");
  await h.cycles(2);
  assert.ok(claimed(seen), String(seen));
});

test("C21 a hanging thread call: the DM is answered before the phase's cut-off, the next cycle comes, and starts with the next thread", { skip }, async (t) => {
  let seen;
  const second = idOf(2);
  let h;
  h = await start(t, {
    conversations: { [DM.id]: { getone: { ...DM, last_obj_index: 0 }, rows: [{ ...dmRow }] } },
    threads: { [THREAD]: fresh({ comments: [comment(0)] }), [second]: fresh({ comments: [{ ...comment(0), id: "cx0", thread_id: second }] }) },
    config: { groupPolicy: "open" },
    threadPhaseMs: 1000,
    over: {
      "threads/getone": (call) => {
        if (call.query.id !== THREAD) return { id: call.query.id, ...h.api.threads[call.query.id].thread, last_obj_index: 0 };
        if (seen === undefined) seen = (h && dmState(h)) ?? "absent";
        return new Promise((_, reject) => call.signal?.addEventListener("abort", () => reject(call.signal.reason), { once: true }));
      },
    },
  });
  await h.until(() => h.logs.some((l) => /thread phase stopped/.test(l)), "the cut-off line");
  const cut = h.logs.findIndex((l) => /thread phase stopped/.test(l));
  assert.ok(claimed(seen), String(seen));
  assert.ok(dmAnswered(h), "answered before the cut-off");
  const getones = () => h.api.calls.filter((c) => c.path === "threads/getone").map((c) => c.query.id);
  assert.deepEqual(getones(), [THREAD]);
  await h.until(() => getones().length >= 2, "the next cycle's sweep");
  assert.equal(getones()[1], second, "the cut row counted as taken");
  assert.equal(h.logs.slice(0, cut + 1).filter((l) => /thread phase stopped/.test(l)).length, 1);
});

test("a stop during a hanging thread call ends the phase at once, well before its budget", { skip }, async (t) => {
  let hanging = false;
  const h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) },
    config: { groupPolicy: "open" },
    threadPhaseMs: 20_000,
    over: {
      "threads/getone": (call) => {
        hanging = true;
        return new Promise((_, reject) => call.signal?.addEventListener("abort", () => reject(call.signal.reason), { once: true }));
      },
    },
  });
  await h.until(() => hanging, "the hanging call");
  h.stop();
  await h.until(() => h.logs.some((l) => /thread phase stopped/.test(l)), "the stop line");
});

// ---------------------------------------------------------------- C25: the thread dead letter

test("C25 a thread dead letter: getThread failing at every turn → ❌ by comment id, no comment, one alert without 'they were told'", { skip }, async (t) => {
  let turns = false;
  const h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) },
    config: { groupPolicy: "open" },
    fail: { "threads/getone": () => turns },
  });
  h.onMark(() => { turns = true; });
  await h.ladder();
  await h.until(() => h.threadItems()[0]?.state === "failed", "the dead letter");
  await h.until(() => h.count("conversation_messages/add") >= 1, "the alert");
  assert.ok(lines(h.api).includes("add ❌ comment cm0"));
  assert.deepEqual(h.api.commentAdds(), []);
  assert.equal(h.count("conversation_messages/add"), 1, JSON.stringify(h.api.posts().map((x) => x.content)));
  assert.doesNotMatch(h.api.posts()[0].content, /they were told/);
});

test("a rejected dispatch takes the ladder: one dispatch per attempt, then the same dead letter", { skip }, async (t) => {
  const h = await start(t, {
    threads: { [THREAD]: fresh({ comments: [comment(0)] }) },
    config: { groupPolicy: "open" },
    dispatch: async () => { throw new Error("the agent failed"); },
  });
  await h.ladder();
  await h.until(() => h.threadItems()[0]?.state === "failed", "the dead letter");
  assert.equal(h.contexts.length, 6);
  assert.ok(lines(h.api).includes("add ❌ comment cm0"));
  assert.deepEqual(h.api.commentAdds(), []);
  await h.until(() => h.count("conversation_messages/add") >= 1, "the alert");
  assert.equal(h.count("conversation_messages/add"), 1, JSON.stringify(h.api.posts().map((x) => x.content)));
});
