// The Comms API in memory, behind the real client (comms-api/client.js): pages are cut and listed as 481 recorded
// them, and a path the plugin has no business calling throws. Not a test file.
import "./no-network.js";
import { readFileSync } from "node:fs";
import { createCommsClient } from "../comms-api/client.js";
import { fromPeer, toPeer } from "../comms-api/ids.js";

const body = (name) => JSON.parse(readFileSync(new URL(`../comms-api/fixtures/${name}.json`, import.meta.url), "utf8")).response.body;
export const DM = body("getone");
export const DM_ROWS = body("desc");
export const OPEN_CHANNEL = body("open-channel")[0];
export const PEER = toPeer(DM.id);
export const OWNER = 1000003;
export const BOT = 1000001;
export const STRANGER = 1000009;
/** The workspace and the token every test's config names: the fake answers no other. */
export const WORKSPACE = 1000002;
export const TOKEN = "fake";

/** Another conversation, by a small number: its hex peer and the base58 id the API gives it. */
export const peerOf = (n) => `0000000000007000a${String(n).padStart(15, "0")}`;
export const idOf = (n) => fromPeer(peerOf(n));

/** A DM between the bot and `other`, with these rows. */
export const dmWith = (other, rows, over = {}) => ({ rows, getone: { workspace_id: WORKSPACE, private: true, title: null, user_ids: [other, BOT], ...over } });

/** The bot's channel for threads, by a small number like peerOf's: its base58 id. */
export const channelOf = (n) => idOf(900 + n);

/**
 * A thread (comms-plugin-555), by base58 id: `thread` is threads/getone's answer less `id` and `last_obj_index`,
 * `comments` its comments. Listed unread as 540 recorded (findings T5): a mark below the thread's last index keeps it
 * listed at the index after the mark, a mark at or past it takes it off, unless `stayListed` (the -1 backstop).
 * `unreadAt` is the row's obj_index (-1 by default), `directMention` its flag; `last` overrides last_obj_index; `page`
 * a comments answer; `gone` a thread still listed that answers every call 404 (540 T9).
 */
const THREAD_540 = (() => {
  const { id: _id, last_obj_index: _last, ...rest } = JSON.parse(readFileSync(new URL("../comms-api/fixtures/540/thread.json", import.meta.url), "utf8")).response.body;
  return rest; // every key the SDK reads a thread with, from 540's recorded answer
})();
/** 540's recorded channels/getone answer (comms-plugin-576): a channel case gives only the keys it changes. */
const CHANNEL_540 = JSON.parse(readFileSync(new URL("../comms-api/fixtures/540/channel.json", import.meta.url), "utf8")).response.body;
/** 540's recorded comments/add answer, every key the SDK reads a comment with (comms-plugin-576). */
const COMMENT_540 = JSON.parse(readFileSync(new URL("../comms-api/fixtures/540/add-first.json", import.meta.url), "utf8")).response.body;
export const threadWith = ({ channel = channelOf(1), creator = OWNER, creator_name = "User B", title = "A thread", content = "opening post", posted_ts = THREAD_540.posted_ts, comments = [], over = {}, ...rest } = {}) => ({
  thread: { ...structuredClone(THREAD_540), channel_id: channel, creator, creator_name, title, content, posted_ts, system_message: null, attachments: [], ...over },
  comments,
  ...rest,
});

/**
 * @param {Record<string, {rows: object[], getone: object|null|undefined, last?: number, page?: (query: object) => object[]}>} conversations
 *   by base58 id, every one of them unread. `last` overrides last_obj_index; `page` overrides a messages answer.
 * @param {Record<string, true|((call: object) => boolean)>} fail paths that answer HTTP 500
 * @param {Record<string, (call: object) => any>} over paths answered by this instead: a body, a whole Response, or a promise of either
 */
export function fakeComms({ conversations = {}, threads = {}, channels = {}, over = {}, now = Date.now, users = [{ id: OWNER, full_name: "User B", is_agent: false }, { id: BOT, full_name: "User A", is_agent: true }, { id: STRANGER, full_name: "User C", is_agent: false }], fail = {} } = {}) {
  const api = { conversations, threads, channels, users, fail, over, calls: [], sessionUser: BOT };
  const notFound = () => new Response(JSON.stringify({ error_code: 110, error_string: "no such thread" }), { status: 404 });
  const lastOf = (t) => t.last ?? Math.max(-1, ...t.comments.map((c) => c.obj_index));
  const answers = {
    "conversations/get_unread": () => ({ data: Object.keys(api.conversations).map((id) => ({ conversation_id: id, obj_index: 0, direct_mention: false })), version: 1 }),
    "conversations/getone": ({ query }) => {
      const c = api.conversations[query.id];
      if (!c) return new Response(JSON.stringify({ error_code: 110, error_string: "no such conversation" }), { status: 404 });
      if (!c.getone) return null;
      return { id: query.id, workspace_id: WORKSPACE, last_obj_index: c.last ?? Math.max(-1, ...c.rows.map((r) => r.obj_index)), ...c.getone };
    },
    "conversation_messages/get": ({ query }) => {
      const c = api.conversations[query.conversation_id];
      if (c.page) return c.page(query);
      const rows = [...c.rows].sort((a, b) => a.obj_index - b.obj_index);
      const limit = Number(query.limit);
      if (query.order_by === "DESC") return rows.slice(-limit);
      return rows.filter((r) => r.obj_index >= Number(query.from_obj_index)).slice(0, limit).reverse();
    },
    // A repeated id is answered with the message already there (481, Q7).
    "conversation_messages/add": ({ body: { id, conversation_id, content } }) => {
      const { rows } = api.conversations[conversation_id];
      let posted = rows.find((r) => r.id === id);
      if (!posted) {
        const obj_index = 1 + Math.max(-1, ...rows.map((r) => r.obj_index));
        posted = { id, conversation_id, obj_index, creator: BOT, creator_name: "User A", content, posted_ts: Math.floor(now() / 1000), system_message: null, deleted: false };
        rows.push(posted);
      }
      return posted;
    },
    "conversations/mark_read": () => ({ status: "ok" }),
    // By message_id, comment_id or thread_id: the answer names the one sent (540 T8, the -1 probe).
    "reactions/add": ({ body: { reaction, ...target } }) => ({ reactions: { [reaction]: [BOT] }, version: 1, ...target }),
    "reactions/remove": ({ body: { reaction: _r, ...target } }) => ({ reactions: {}, version: 2, ...target }),
    // ---- threads (comms-plugin-555), from 540's recorded shapes ----
    "threads/get_unread": () => ({
      data: Object.entries(api.threads)
        .filter(([, t]) => t.listed !== false)
        .map(([id, t]) => ({ channel_id: t.thread.channel_id, thread_id: id, obj_index: t.unreadAt ?? -1, direct_mention: t.directMention === true })),
      version: 1,
      inbox_unread: 0,
    }),
    "threads/getone": ({ query }) => {
      const t = api.threads[query.id];
      if (!t || t.gone) return notFound(); // `gone`: listed, but deleted since
      return { id: query.id, ...t.thread, last_obj_index: lastOf(t) };
    },
    // ASC from from_obj_index with a limit, answered newest first as 540 recorded (the client sorts).
    "comments/get": ({ query }) => {
      const t = api.threads[query.thread_id];
      if (!t || t.gone) return notFound();
      if (t.page) return t.page(query);
      const from = query.from_obj_index === undefined ? 0 : Number(query.from_obj_index);
      const rows = [...t.comments].sort((a, b) => a.obj_index - b.obj_index).filter((c) => c.obj_index >= from);
      return rows.slice(0, Number(query.limit)).reverse();
    },
    // At any index, -1 included (the -1 probe); no thread_id is the 400 the first probe met.
    "threads/mark_read": ({ body }) => {
      if (!body?.thread_id) return new Response(JSON.stringify({ error_code: 19, error_string: "Argument `thread_id` is required" }), { status: 400 });
      const t = api.threads[body.thread_id];
      if (!t || t.gone) return notFound();
      t.marked = body.obj_index;
      if (t.stayListed) return { status: "ok" };
      if (body.obj_index >= lastOf(t)) t.listed = false;
      else t.unreadAt = body.obj_index + 1;
      return { status: "ok" };
    },
    // Answered in 540's recorded shape (comms-plugin-576), the comment as sent: its id, content and audience.
    "comments/add": ({ body: { id, thread_id, content, recipients, groups } }) => {
      const t = api.threads[thread_id];
      if (!t || t.gone) return notFound();
      const obj_index = 1 + lastOf(t);
      const posted = { ...structuredClone(COMMENT_540), id, thread_id, channel_id: t.thread.channel_id, obj_index, creator: BOT, creator_name: "User A", content, recipients, groups, posted_ts: Math.floor(now() / 1000), system_message: null, deleted: false };
      t.comments.push(posted);
      return posted;
    },
    // A channel by base58 id, in 540's recorded shape with the case's keys over it; an unknown one is a 404.
    "channels/getone": ({ query }) => (api.channels[query.id] ? { ...structuredClone(CHANNEL_540), id: query.id, ...api.channels[query.id] } : notFound()),
    "workspace_users/get": () => api.users,
    // The token's own user: the bot, unless a case says otherwise (comms-plugin-510).
    "users/get_session_user": () => ({ id: api.sessionUser, full_name: "User A", is_agent: true }),
  };
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace("/api/v1.0/", "");
    const call = { path, query: Object.fromEntries(u.searchParams), body: init.body ? JSON.parse(init.body) : null, signal: init.signal };
    api.calls.push(call);
    if (!answers[path]) throw new Error(`fake Comms: ${path} is not a path this plugin calls`);
    if (init.headers?.Authorization !== `Bearer ${TOKEN}`) return new Response(JSON.stringify({ error_code: 401, error_string: "not this token" }), { status: 401 });
    // The two reads that name a workspace: the plugin's own, and no other.
    const workspace = { "conversations/get_unread": "workspace_id", "threads/get_unread": "workspace_id", "workspace_users/get": "id" }[path];
    if (workspace && call.query[workspace] !== String(WORKSPACE)) return new Response(JSON.stringify({ error_code: 403, error_string: "not this workspace" }), { status: 403 });
    const f = api.fail[path];
    if (typeof f === "function" ? f(call) : f) return new Response(JSON.stringify({ error_string: "down" }), { status: 500 });
    const answer = await (api.over[path] ?? answers[path])(call);
    init.signal?.throwIfAborted(); // a real fetch is cut off too
    return answer instanceof Response ? answer : new Response(JSON.stringify(answer), { status: 200 });
  };
  api.fetchImpl = fetchImpl;
  api.client = createCommsClient({ token: TOKEN, workspaceId: WORKSPACE, fetchImpl });
  api.paths = () => [...new Set(api.calls.map((c) => c.path))];
  /** The messages reads: the index each asked from, null for the newest page. */
  api.reads = () => api.calls.filter((c) => c.path === "conversation_messages/get").map((c) => (c.query.order_by === "DESC" ? null : Number(c.query.from_obj_index)));
  api.marked = () => api.calls.filter((c) => c.path === "conversations/mark_read").map((c) => [c.body.id, c.body.obj_index]);
  /** The reactions asked for, as [add or remove, emoji, message id]; a thread's carry its comment or thread id instead. */
  api.reactions = () => api.calls.filter((c) => c.path.startsWith("reactions/")).map((c) => [c.path.slice("reactions/".length), c.body.reaction, c.body.message_id ?? c.body.comment_id ?? c.body.thread_id]);
  /** The thread reactions only, as [add or remove, emoji, "comment" or "thread", id]. */
  api.threadReactions = () => api.calls.filter((c) => c.path.startsWith("reactions/") && !c.body.message_id).map((c) => [c.path.slice("reactions/".length), c.body.reaction, c.body.comment_id ? "comment" : "thread", c.body.comment_id ?? c.body.thread_id]);
  /** Thread calls (comms-plugin-555): marks as [thread id, index], comment reads as the index asked from, comments sent. */
  api.threadMarked = () => api.calls.filter((c) => c.path === "threads/mark_read").map((c) => [c.body.thread_id, c.body.obj_index]);
  api.commentReads = () => api.calls.filter((c) => c.path === "comments/get").map((c) => (c.query.from_obj_index === undefined ? null : Number(c.query.from_obj_index)));
  api.commentAdds = () => api.calls.filter((c) => c.path === "comments/add").map((c) => c.body);
  api.count = (path) => api.calls.filter((c) => c.path === path).length;
  /** The bodies of the posts sent, retries included. */
  api.posts = () => api.calls.filter((c) => c.path === "conversation_messages/add").map((c) => c.body);
  return api;
}
