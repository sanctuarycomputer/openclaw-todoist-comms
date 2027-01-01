// The harness of the thread tests (comms-plugin-555, shared since comms-plugin-576): the real monitor, from the poll to
// the turn, with openclaw stubbed and the Comms API in memory (test/fake-comms.js). Not a test file: node --test loads
// it, and with no test of its own it counts as one passing file. Every wait here ends (until()).
import "./no-network.js";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCursorStore } from "../src/state.js";
import { ownRuntime, startOwn } from "./own-start.js";
import { session, stubSdk } from "./sdk-stubs.js";
import { BOT, DM, OWNER, PEER, fakeComms, idOf, peerOf, threadWith } from "./fake-comms.js";

/** What the latest start asked of openclaw. A turn left over from an earlier start writes to its own (own-start.js). */
export const asked = { ingress: [], route: [] };
globalThis.askedOf555 = () => ownRuntime().asked;
export const monitor = stubSdk({
  "openclaw/plugin-sdk/channel-ingress-runtime": `
    export const createChannelIngressResolver = () => ({ message: async (m) => {
      globalThis.askedOf555().ingress.push(m);
      return { ingress: { admission: "dispatch" }, commandAccess: { authorized: true } };
    } });
    export const defineStableChannelIngressIdentity = (x) => x;`,
}) ? await import("../src/monitor.js") : null;
export const runtimeStore = monitor && (await import("../src/runtime.js"));

export const T0 = 1_785_900_000_000;
export const MENTION = `[User A](comms-mention://${BOT})`;
export const THREAD = idOf(1);
export const TPEER = peerOf(1);
export const CHANNEL_PEER = peerOf(901);
export const comment = (i, over = {}) => ({
  id: `cm${i}`, thread_id: THREAD, obj_index: i, creator: OWNER, creator_name: "User B",
  posted_ts: T0 / 1000 - 5, content: `${MENTION} hello`, attachments: [], system_message: null, deleted: false, ...over,
});
/** 540's recorded comments/add answer: every key the SDK reads a comment with. */
const ADDED = JSON.parse(readFileSync(new URL("../comms-api/fixtures/540/add-first.json", import.meta.url), "utf8")).response.body;
/**
 * comments/add answered as 639 recorded: 200, whom Comms can't tell left out of the answer (comms-plugin-641). `drop`:
 * people and groups, or `(n) => those` of the nth post from 0.
 */
export function dropping(api, drop) {
  let posts = 0;
  api.over["comments/add"] = ({ body: { recipients, groups, id, thread_id, content } }) => {
    const gone = typeof drop === "function" ? drop(posts++) : drop;
    const { comments } = api.threads[thread_id];
    const row = { ...structuredClone(ADDED), obj_index: 1 + comments.length, posted_ts: T0 / 1000, id, thread_id, creator: BOT, creator_name: "User A", content, recipients: recipients.filter((r) => !gone.includes(r)), groups: groups.filter((g) => !gone.includes(g)) };
    comments.push(row);
    return row;
  };
}
/** comments/add refused as 639's E7 recorded it, the thread closed as it answers (comms-plugin-641). */
export const closing = (api, thread = THREAD) => () => {
  api.threads[thread].thread.closed = true;
  return new Response(JSON.stringify({ error_code: 109, error_string: "You can not comment on a closed thread." }), { status: 403 });
};
/** The alerts that Comms didn't notify somebody a thread post named (src/untold.js). */
export const notTold = (api) => api.posts().map((p) => p.content).filter((c) => c.includes("Comms didn't notify"));
export const fresh = (over = {}) => threadWith({ title: "Plans", content: "the opening post", posted_ts: T0 / 1000 - 60, ...over });
export const SECTION = { token: "fake", workspaceId: 1000002, botUserId: String(BOT), dmPolicy: "allowlist", allowFrom: [String(OWNER)], defaultTo: `conv:${PEER}`, pollIntervalMs: 20 };

/**
 * The real monitor over the fake. `config` is the section's thread keys; `h.setConfig` replaces the whole config with
 * a new object, as openclaw does. `dispatch(ctx, delivery)` is the agent's turn, which openclaw has claimed; one that takes
 * `lifecycle` too claims it itself (default: it claims, and answers "hello"). `queue`, items
 * by id, is the queue file as the monitor finds it at boot. `sweepFirst` holds every DM poll after the first, and so every
 * tick, until the first thread sweep has sent its mark: for a case about the sweep's own order (comms-plugin-626).
 * `users` replaces the fake's workspace users.
 */
export async function start(t, { threads = {}, conversations = {}, config = {}, dispatch, fail = {}, over = {}, threadPhaseMs, threadPhaseGraceMs, unclaimedHoldMs, lookupWaitMs, loadSdk, at = {}, statusSink, queue, sweepFirst = false, users } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "commsti-"));
  // `queue`: items by id, on disk before the monitor starts, as a process that died left them (src/queue.js's shape).
  if (queue) writeFileSync(join(dir, "queue.json"), JSON.stringify({ items: queue, tombstones: [] }));
  const clock = { t: T0 };
  const now = () => clock.t;
  // The owner's DM, with no unread message: its last index matches its rows, so its sweep reports nothing.
  const api = fakeComms({ conversations: { [DM.id]: { getone: { ...DM, last_obj_index: -1 }, rows: [] }, ...conversations }, threads, now, fail, over, ...(users ? { users } : {}) });
  if (sweepFirst) {
    let lists = 0;
    api.over["conversations/get_unread"] = async () => {
      if (++lists > 1) for (const from = Date.now(); !api.calls.some((c) => c.path === "threads/mark_read") && Date.now() - from < 10_000; ) await new Promise((r) => setTimeout(r, 5));
      return { data: Object.keys(api.conversations).map((id) => ({ conversation_id: id, obj_index: 0, direct_mention: false })), version: 1 };
    };
  }
  let current = { channels: { "todoist-comms": { ...SECTION, ...config } } };
  let broken = false;
  let verbose = false; // each poll logs how many turns run (idle())
  const contexts = [];
  const logs = [];
  Object.assign(asked, { ingress: [], route: [] });
  const runtime = {
    asked: { ...asked },
    config: { current: () => { if (broken) throw new Error(typeof broken === "string" ? broken : "the config is being rewritten"); return current; } },
    logging: { shouldLogVerbose: () => verbose },
    channel: {
      reply: { finalizeInboundContext: (c) => c, dispatchReplyWithBufferedBlockDispatcher() {} },
      inbound: { dispatchReply: async ({ ctxPayload, delivery, turnAdoptionLifecycle }) => { contexts.push(ctxPayload); if (!(dispatch?.length > 2)) await turnAdoptionLifecycle?.onAdopted(); await (dispatch ? dispatch(ctxPayload, delivery, turnAdoptionLifecycle) : delivery.deliver({ text: "hello" })); } },
      routing: { resolveAgentRoute: (r) => { runtime.asked.route.push(r); return { agentId: "main", sessionKey: `agent:main:todoist-comms:${r.peer.kind}:${r.peer.id}`, accountId: "default" }; } },
      session,
    },
  };
  const cursors = createCursorStore(join(dir, "cursors.json"));
  await cursors.load();
  for (const [peer, i] of Object.entries(at)) await cursors.setCursor("threads", peer, i);
  const ended = new AbortController();
  const { stop } = await startOwn(runtimeStore.setCommsRuntime, runtime, () => monitor.monitorCommsProvider({
    abortSignal: ended.signal, accountId: "default", config: current, cursors, queuePath: join(dir, "queue.json"), ownPostsPath: join(dir, "own-posts.json"),
    runtime: { log: (m) => logs.push(m), error: (m) => logs.push(m) }, fetchImpl: api.fetchImpl, now, env: { OPENCLAW_STATE_DIR: dir },
    ...(threadPhaseMs ? { threadPhaseMs } : {}), ...(threadPhaseGraceMs ? { threadPhaseGraceMs } : {}), ...(unclaimedHoldMs ? { unclaimedHoldMs } : {}), ...(lookupWaitMs ? { lookupWaitMs } : {}), ...(loadSdk ? { loadSdk } : {}), ...(statusSink ? { statusSink } : {}),
  }));
  t.after(() => {
    stop();
    ended.abort();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); // a write stop() let finish (task-4 TG5)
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
    /** The ids on the bot's own-posts list (src/own-posts.js): posts that are not a turn's reply. */
    ownPosts: () => Object.keys(json("own-posts.json").posts ?? {}),
    /** The dead-letter alerts sent to the ops DM, known by their own words: never another alert (a hung turn's). */
    deadLetters: () => api.posts().filter((p) => /has given up on it/.test(p.content)),
    /** Waits until `ok()` holds: at most 10 s, and at least 200 looks, so a host that froze the process isn't a failure. */
    async until(ok, what) {
      let looks = 0;
      for (const from = Date.now(); !ok(); await new Promise((r) => setTimeout(r, 10))) {
        if (++looks > 200 && Date.now() - from > 10_000) assert.fail(`${what} not within 10 s: ${JSON.stringify({ calls: api.calls.map((c) => c.path), items: h.items(), logs })}`);
      }
    },
    /** Waits for `n` more DM polls and `n` more thread phases, which run beside each other (comms-plugin-626). */
    async cycles(n) {
      const lists = ["conversations/get_unread", "threads/get_unread"];
      const want = lists.map((path) => h.count(path) + n);
      await h.until(() => lists.every((path, i) => h.count(path) >= want[i]), `${n} cycles`);
    },
    /**
     * Waits until no turn runs, by the consumer's own count. The queue says an item is settled before the consumer has let
     * go of its turn, and a clock moved in between makes that turn look hung, which posts an alert (comms-plugin-683).
     */
    async idle() {
      const from = logs.length;
      verbose = true;
      await h.until(() => logs.slice(from).some((l) => l.includes(", 0 turn(s) in flight")), "no turn in flight");
      verbose = false;
    },
    /** Waits for `n` more DM polls, whatever the thread phase does. */
    async polls(n) {
      const want = h.count("conversations/get_unread") + n;
      await h.until(() => h.count("conversations/get_unread") >= want, `${n} DM polls`);
    },
    /** A new comment on the thread, listed unread from it, once every running phase has the config as it is now. */
    async addComment(row) {
      await h.cycles(3);
      const th = api.threads[THREAD];
      th.comments.push(row);
      Object.assign(th, { listed: true, unreadAt: row.obj_index });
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
          // One more cycle first: the queue says queued before the consumer has let go of the turn, and a clock moved
          // under a turn it still counts as running raises a hung-turn alert (task-4 TG1).
          await h.cycles(1);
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

export const ONE = {
  "threads/getone": () => "threads/getone",
  "comments/get": () => "comments/get",
  "reactions/add": (c) => `add ${c.body.reaction} ${c.body.comment_id ? `comment ${c.body.comment_id}` : c.body.thread_id ? `thread ${c.body.thread_id}` : `message ${c.body.message_id}`}`,
  "reactions/remove": (c) => `remove ${c.body.reaction} ${c.body.comment_id ? `comment ${c.body.comment_id}` : c.body.thread_id ? `thread ${c.body.thread_id}` : `message ${c.body.message_id}`}`,
  "threads/mark_read": (c) => `mark ${c.body.obj_index}`,
};
export const lines = (api) => api.calls.map((c) => ONE[c.path]?.(c) ?? c.path);
export function inOrder(api, wants) {
  const calls = lines(api);
  let at = -1;
  for (const want of wants) {
    at = calls.indexOf(want, at + 1);
    assert.notEqual(at, -1, `"${want}" is missing, or out of order, in:\n${calls.join("\n")}`);
  }
}


const MARKERS = ["EVERYONE", "EVERYONE_IN_THREAD"];
/**
 * Every comment sent tells named people and never the channel (done-when 3): non-empty `recipients` of whole numbers above
 * 0, `groups` of named groups with no broadcast marker, and no audience key of the SDK's (`notify_audience`).
 */
export function assertNeverWide(api) {
  for (const body of api.commentAdds()) {
    const where = JSON.stringify(body);
    assert.ok(Array.isArray(body.recipients) && body.recipients.length > 0, `a comment to nobody: ${where}`);
    assert.ok(body.recipients.every((r) => Number.isSafeInteger(r) && r > 0), `a recipient that isn't a user id: ${where}`);
    assert.ok(Array.isArray(body.groups) && body.groups.every((g) => typeof g === "string" && g !== "" && !MARKERS.includes(g)), `a channel-wide group: ${where}`);
    assert.ok(!("notify_audience" in body) && !("notifyAudience" in body), `an SDK broadcast: ${where}`);
  }
}
