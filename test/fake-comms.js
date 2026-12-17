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
export const dmWith = (other, rows, over = {}) => ({ rows, getone: { private: true, title: null, user_ids: [other, BOT], ...over } });

/**
 * @param {Record<string, {rows: object[], getone: object|null|undefined, last?: number, page?: (query: object) => object[]}>} conversations
 *   by base58 id, every one of them unread. `last` overrides last_obj_index; `page` overrides a messages answer.
 * @param {Record<string, true|((call: object) => boolean)>} fail paths that answer HTTP 500
 * @param {Record<string, (call: object) => any>} over paths answered by this instead: a body, a whole Response, or a promise of either
 */
export function fakeComms({ conversations = {}, over = {}, now = Date.now, users = [{ id: OWNER, full_name: "User B", is_agent: false }, { id: BOT, full_name: "User A", is_agent: true }, { id: STRANGER, full_name: "User C", is_agent: false }], fail = {} } = {}) {
  const api = { conversations, users, fail, over, calls: [], sessionUser: BOT };
  const answers = {
    "conversations/get_unread": () => ({ data: Object.keys(api.conversations).map((id) => ({ conversation_id: id, obj_index: 0, direct_mention: false })), version: 1 }),
    "conversations/getone": ({ query }) => {
      const c = api.conversations[query.id];
      if (!c) return new Response(JSON.stringify({ error_code: 110, error_string: "no such conversation" }), { status: 404 });
      if (!c.getone) return null;
      return { id: query.id, last_obj_index: c.last ?? Math.max(-1, ...c.rows.map((r) => r.obj_index)), ...c.getone };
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
    "reactions/add": ({ body: { message_id, reaction } }) => ({ reactions: { [reaction]: [BOT] }, version: 1, message_id }),
    "reactions/remove": ({ body: { message_id } }) => ({ reactions: {}, version: 2, message_id }),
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
    const workspace = { "conversations/get_unread": "workspace_id", "workspace_users/get": "id" }[path];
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
  /** The reactions asked for, as [add or remove, emoji, message id]. */
  api.reactions = () => api.calls.filter((c) => c.path.startsWith("reactions/")).map((c) => [c.path.slice("reactions/".length), c.body.reaction, c.body.message_id]);
  /** The bodies of the posts sent, retries included. */
  api.posts = () => api.calls.filter((c) => c.path === "conversation_messages/add").map((c) => c.body);
  return api;
}
