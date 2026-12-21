// Thin Todoist Comms REST client for the plugin's DMs and, from 554, its threads. No openclaw coupling. Ids here are
// the API's base58 ids; callers convert peers with ./ids.js. Five thread calls are made by Doist's SDK
// (@todoist/comms-sdk, loaded through ./comms-sdk.js the first time one runs) under our own fetch: our tries,
// timeout and headers, and Comms' own answer returned. The DM calls and getComments are our own requests.
// The token goes in the Authorization header and nowhere else: never in an error, a URL or a returned object.
// Reading messages from an index expects a message at that index, or none after it. If Comms ever removes a row
// outright, every read from that index throws a CommsError whose `firstObjIndex` says where the page did start.
import { isPostId } from "./ids.js";

const BASE = "https://comms.todoist.com/api/v1.0";
// doctrine-exception(L-RESIL-3): no jitter. One process makes these calls, and the waits are the ticket's 1, 2, 4 s.
const RETRY_STATUSES = new Set([429, 502, 503]);
const MAX_RETRIES = 3;
// The API names no limits. Past a minute a wait outlives the callers' deadlines (the poll cycle's is 120 s), so a
// longer Retry-After fails the call instead of holding its slot.
const MAX_RETRY_AFTER_S = 60;
/** The broadcast markers (the SDK's GROUP_ID_MARKERS): a group naming one tells the whole channel or thread, so it is never sent. */
const BROADCAST_MARKERS = ["EVERYONE", "EVERYONE_IN_THREAD"];

/** An answer the API refused, or one the client can't read. `error_code` and `error_string` are null when absent. */
export class CommsError extends Error {
  constructor(path, { status, error_code = null, error_string = null }) {
    super(`comms ${path}: ${error_string ? `${error_string} (HTTP ${status})` : `HTTP ${status}`}`);
    this.name = "CommsError";
    this.status = status;
    this.error_code = error_code;
    this.error_string = error_string;
  }
}

/** A 422 has no error_string but `detail: [{loc, msg}]` (the OpenAPI spec's HTTPValidationError). */
function errorFields(body) {
  const detail = Array.isArray(body?.detail)
    ? body.detail.map((d) => `${[d?.loc].flat().join(".")}: ${d?.msg}`).join("; ")
    : null;
  return {
    error_code: typeof body?.error_code === "number" ? body.error_code : null,
    error_string: typeof body?.error_string === "string" ? body.error_string : detail,
  };
}

/**
 * A page of messages, sorted here: the API keeps the newest rows for DESC and the oldest for ASC, but lists each page
 * the other way round (481). A row without an index can't be placed, so it fails instead of landing anywhere.
 */
function sortedPage(path, rows, newestFirst) {
  if (!rows.every((m) => Number.isInteger(m?.obj_index))) {
    throw new CommsError(path, { status: 200, error_string: "a message has no obj_index" });
  }
  return rows.toSorted((a, b) => (newestFirst ? b.obj_index - a.obj_index : a.obj_index - b.obj_index));
}

/**
 * Whether a conversation is the owner's DM with the bot. `user_ids` alone can't say: an open channel of a two-person
 * workspace lists the same two people (481, Q11). So it must also be private and untitled, and a field that is missing
 * or of another type means no.
 */
export function isOwnerDm(conversation, { ownerId, botId }) {
  if (!Number.isInteger(ownerId) || !Number.isInteger(botId) || ownerId === botId) {
    throw new TypeError("isOwnerDm needs two different integer user ids");
  }
  const { user_ids: users, private: isPrivate, title } = conversation ?? {};
  if (isPrivate !== true) return false;
  if (title !== null && title !== "") return false;
  return Array.isArray(users) && users.length === 2 && users.includes(ownerId) && users.includes(botId);
}

/**
 * The last try got no answer (a timeout, an abort, a failed connection). Named so that the SDK, which tries again on a
 * TypeError, a TimeoutError, "network" in a message or a network code on an error or its causes, never does: our
 * ladder has tried already. The error is kept on `original`, not `cause`, so the SDK's look down the causes finds
 * nothing.
 */
class GaveUp extends Error {
  constructor(original) {
    super("comms: no answer");
    this.name = "CommsGaveUp";
    this.original = original;
  }
}

/** What the SDK is given as a token. It never sends it: our fetch sets the Authorization header itself. */
const SDK_TOKEN = "unused-our-fetch-sets-the-header";

/** Abortable delay; rejects with the signal's own reason. */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * @param {object} opts
 * @param {string} opts.token          the bot's Todoist API token, as Todoist shows it (no "oauth2:" or "Bearer")
 * @param {number|string} opts.workspaceId
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {number} [opts.timeoutMs]    per attempt; four attempts and the 1, 2, 4 s waits fit the 120 s poll deadline
 * @param {() => Promise<{CommsApi: Function}>} [opts.loadSdk] how Doist's SDK is loaded; a test's stand-in, else ./comms-sdk.js
 */
export function createCommsClient({ token, workspaceId, fetchImpl = fetch, timeoutMs = 20_000, loadSdk = () => import("./comms-sdk.js") }) {
  // fetch quotes a bad header value in its error, so a token it would refuse is refused here, unquoted.
  if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) throw new Error("comms: token is missing or malformed");
  if (!workspaceId) throw new Error("comms: workspaceId is required");

  /** One attempt: the answer's status, headers and text, or a throw. A timeout throws a TimeoutError. */
  async function attemptOnce(url, init, path, signal) {
    const own = new AbortController();
    const timer = setTimeout(
      () => own.abort(new DOMException(`comms ${path}: no answer within ${timeoutMs} ms`, "TimeoutError")),
      timeoutMs,
    );
    try {
      const res = await fetchImpl(url, { ...init, signal: signal ? AbortSignal.any([signal, own.signal]) : own.signal });
      return { res, text: await res.text() };
    } catch (err) {
      if (own.signal.aborted) return { timeout: own.signal.reason };
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The tries of one request: 429/502/503 and no answer tried again on the ladder, an abort ending it. Every try sends
   * the same init, so a retried post keeps its body and id. → the last answer and its text; throws a timeout's
   * TimeoutError, an abort's reason or fetch's own error.
   */
  async function exchange(url, init, path, signal) {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const { res, text, timeout } = await attemptOnce(url, init, path, signal);
      const backoffS = 2 ** attempt;
      if (timeout) {
        if (attempt === MAX_RETRIES) throw timeout;
        await sleep(backoffS * 1000, signal);
        continue;
      }
      if (RETRY_STATUSES.has(res.status) && attempt < MAX_RETRIES) {
        const asked = Number(res.headers.get("retry-after"));
        const waitS = asked > 0 ? asked : backoffS; // absent, 0 or a date: the ladder
        if (waitS <= MAX_RETRY_AFTER_S) {
          await sleep(waitS * 1000, signal);
          continue;
        }
      }
      return { res, text };
    }
  }

  /** The answer as the API gave it, or the CommsError it amounts to. A POST answered 2xx and empty landed: null. */
  function read(path, { res, text }, { method = "GET", list = false } = {}) {
    if (res.ok && method === "POST" && text === "") return null; // the write landed; it has nothing to say
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new CommsError(path, { status: res.status, error_string: res.ok ? "the answer is not JSON" : null });
    }
    // A list read answered with anything else would read as "no rows".
    if (res.ok && list && !Array.isArray(parsed)) throw new CommsError(path, { status: res.status, error_string: "the answer is not a list" });
    if (!res.ok) {
      const { error_code, error_string } = errorFields(parsed);
      // Replaced after parsing: JSON escapes would hide the token in the raw text.
      throw new CommsError(path, { status: res.status, error_code, error_string: error_string?.replaceAll(token, "<token>") });
    }
    return parsed;
  }

  /** Our init: the bot's token, JSON only with a body. redirect: a followed 302 would turn a POST into a GET and read as success. */
  function initOf(method, body) {
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return { method, headers, body, redirect: "error" };
  }

  async function request(path, { method = "GET", query, body, signal, list = false } = {}) {
    const url = query ? `${BASE}/${path}?${new URLSearchParams(query)}` : `${BASE}/${path}`;
    // Serialised once: every attempt sends the same bytes, so a retried post keeps its id.
    const answered = await exchange(url, initOf(method, body && JSON.stringify(body)), path, signal);
    return read(path, answered, { method, list });
  }

  /** The SDK module, loaded the first time a call needs it; a failed load is forgotten, so the next call loads again. */
  let sdkLoad;
  function sdkModule() {
    sdkLoad ??= Promise.resolve()
      .then(loadSdk)
      .catch((err) => {
        sdkLoad = undefined;
        throw err;
      });
    return sdkLoad;
  }

  /**
   * One call made by Doist's SDK: it builds the request and checks the answer against its schema, while the request
   * itself is ours (our tries, timeout, abort, headers) and the answer returned is Comms' own, every key as sent.
   * Each call has its own CommsApi, so two calls at once never read each other's answer. The SDK holds a placeholder,
   * never the token: our fetch sets the header. Some checks here (an SDK that returns without a request, a 2xx it
   * accepts but that is not what we read) are refused by SDK 7.1.0 first; they stay for a later SDK that doesn't.
   */
  async function viaSdk(path, thing, { method = "GET", list = false, signal, landed = null }, run) {
    signal?.throwIfAborted();
    const { CommsApi } = await sdkModule();
    let last;
    const customFetch = async (url, init = {}) => {
      if (typeof url !== "string" || !url.startsWith(`${BASE}/`)) {
        throw new CommsError(String(url).split("?")[0], { status: 0, error_string: "not the Comms API" });
      }
      try {
        last = await exchange(url, initOf(init.method ?? method, init.body), path, signal);
      } catch (err) {
        throw new GaveUp(err); // the SDK would try a failed connection or a timeout again; ours already has
      }
      const { res, text } = last;
      return { ok: res.ok, status: res.status, statusText: "", headers: res.headers, text: async () => text, json: async () => JSON.parse(text) };
    };
    try {
      await run(new CommsApi(SDK_TOKEN, { customFetch }));
    } catch (err) {
      if (err instanceof GaveUp) throw err.original;
      if (err?.cause instanceof GaveUp) throw err.cause.original;
      if (err instanceof CommsError) throw err;
      if (err?.cause instanceof CommsError) throw err.cause; // our fetch's own refusal, wrapped by the SDK
      if (last && !last.res.ok) return read(path, last, { method }); // throws the refusal as every call does
      if (last && last.res.ok && method === "POST" && last.text === "") return landed;
      if (last) throw new CommsError(path, { status: last.res.status, error_string: `the answer is not ${thing}` });
      if (err?.name === "UuidV7Error") throw new CommsError(path, { status: 0, error_string: "the SDK refuses an id that is not a base58 UUIDv7" });
      throw err; // refused before any request (a broadcast marker in groups): the caller's own input
    }
    const answer = read(path, last, { method, list });
    return answer === null ? landed : answer;
  }

  const post = (path, body, signal) => request(path, { method: "POST", body, signal });

  /** A reaction on a thread item through the SDK: one of `threadId`, `commentId` (base58), else refused unsent. */
  async function threadReaction(path, verb, { threadId, commentId, reaction }, signal) {
    // null counts as not named, so a caller's missing id is our TypeError, not the SDK's own refusal.
    if ((threadId == null) === (commentId == null)) {
      throw new TypeError("comms: a thread reaction names exactly one of threadId and commentId");
    }
    const target = threadId == null ? { commentId } : { threadId };
    return viaSdk(path, "a status", { method: "POST", signal }, (api) => api.reactions[verb]({ ...target, reaction }));
  }

  return {
    /** The token's own user (id, names, is_agent), without the `token` field the API can send back. */
    async getSessionUser(signal) {
      const path = "users/get_session_user";
      const body = await request(path, { signal });
      if (!body?.id) throw new CommsError(path, { status: 200, error_string: "the answer has no user" });
      const { token: _secret, ...user } = body;
      return user;
    },

    /** Workspace members, each with `id`, `is_agent` and `removed`. */
    getWorkspaceUsers: (signal) => request("workspace_users/get", { query: { id: workspaceId }, signal, list: true }),

    /** Unread conversations: [{conversation_id, obj_index, direct_mention}]. `obj_index` is the first unread message (481, Q4). */
    async getUnreadConversations(signal) {
      const path = "conversations/get_unread";
      const body = await request(path, { query: { workspace_id: workspaceId }, signal });
      // An empty list would read as "nothing to answer", so a changed shape fails instead.
      if (!Array.isArray(body?.data)) throw new CommsError(path, { status: 200, error_string: "the answer has no data list" });
      return body.data;
    },

    /** One conversation as the API gives it, `user_ids`, `private` and `title` included (isOwnerDm reads them). */
    getConversation: (id, signal) => request("conversations/getone", { query: { id }, signal }),

    /**
     * Messages in a conversation. Without `fromObjIndex`: the newest `limit`, newest first. With it: the oldest
     * `limit` whose obj_index is at or after it, oldest first (a page forward from a cursor).
     */
    async getConversationMessages(conversationId, { limit = 30, fromObjIndex = null, signal } = {}) {
      const path = "conversation_messages/get";
      const rows = await request(path, {
        query: {
          conversation_id: conversationId,
          limit,
          ...(fromObjIndex === null ? { order_by: "DESC" } : { order_by: "ASC", from_obj_index: fromObjIndex }),
        },
        signal,
        list: true,
      });
      const page = sortedPage(path, rows, fromObjIndex === null);
      // Nothing at or after the cursor is an empty page. A page that starts anywhere else has skipped messages.
      if (fromObjIndex !== null && page.length > 0 && page[0].obj_index !== fromObjIndex) {
        const firstObjIndex = page[0].obj_index;
        const err = new CommsError(path, { status: 200, error_string: `asked from obj_index ${fromObjIndex}, the page starts at ${firstObjIndex}` });
        throw Object.assign(err, { firstObjIndex }); // where the caller can read on from
      }
      return page;
    },

    /**
     * Post a message. `id` is the caller's (newPostId), one per post; `notify: false` posts quietly.
     * The API answers a repeated id with the message already there, so a retry of a post that landed succeeds.
     * A 2xx without a message still means it landed, so the post is returned as sent.
     */
    async addConversationMessage(conversationId, content, { id, notify = true, signal } = {}) {
      if (!isPostId(id)) throw new TypeError("comms: addConversationMessage needs the caller's post id (newPostId)");
      if (typeof notify !== "boolean") throw new TypeError("comms: notify must be true or false");
      const answer = await post("conversation_messages/add", { conversation_id: conversationId, content, id, notify }, signal);
      return answer?.id ? answer : { id, conversation_id: conversationId, content };
    },

    /** Mark a conversation read up to and including obj_index. */
    markConversationRead: (id, objIndex, signal) => post("conversations/mark_read", { id, obj_index: objIndex }, signal),

    /** Add or remove the bot's emoji reaction on a message. */
    addReaction: ({ messageId, reaction }, signal) => post("reactions/add", { reaction, message_id: messageId }, signal),
    removeReaction: ({ messageId, reaction }, signal) =>
      post("reactions/remove", { reaction, message_id: messageId }, signal),

    // ---- threads (554). Ids are the API's base58 strings; answers are Comms' own, snake_case, every key. ----

    /** Unread threads: [{channel_id, thread_id, obj_index, direct_mention}]; obj_index is the first unread item, -1 the opening post (540 T1, T5). */
    async getUnreadThreads(signal) {
      const path = "threads/get_unread";
      const body = await viaSdk(path, "an unread list", { signal }, (api) => api.threads.getUnread(workspaceId));
      if (!Array.isArray(body?.data)) throw new CommsError(path, { status: 200, error_string: "the answer has no data list" });
      return body.data;
    },

    /** One thread, its opening post (`content`) and `last_obj_index` included. */
    getThread: (threadId, signal) => viaSdk("threads/getone", "a thread", { signal }, (api) => api.threads.getThread(threadId)),

    /** One channel, its default audience (`default_recipients`, `default_groups`, `use_default_recipients`) included (576). */
    getChannel: (channelId, signal) => viaSdk("channels/getone", "a channel", { signal }, (api) => api.channels.getChannel(channelId)),

    /**
     * The SDK's own reply rule, `getDefaultReplyRecipients({thread, comments, currentUserId})`, loaded with the SDK:
     * who a reply to the newest comment would tell. Its `notifyAudience` (a broadcast) is the caller's to drop (576).
     */
    async replyRule() {
      const { getDefaultReplyRecipients } = await sdkModule();
      if (typeof getDefaultReplyRecipients !== "function") throw new TypeError("comms: the SDK has no getDefaultReplyRecipients");
      return getDefaultReplyRecipients;
    },

    /**
     * A thread's comments, oldest first: from the start, or from `fromObjIndex` (inclusive, 0 or more). Always
     * order_by=ASC with an explicit limit, which the SDK can't send (540 T2, T3), so this one is our own request.
     */
    async getComments(threadId, { limit = 30, fromObjIndex = null, signal } = {}) {
      if (!Number.isInteger(limit) || limit < 1) throw new TypeError("comms: getComments needs a whole-number limit of 1 or more");
      if (fromObjIndex !== null && (!Number.isInteger(fromObjIndex) || fromObjIndex < 0)) {
        throw new TypeError("comms: getComments reads from a whole-number index of 0 or more (the opening post is getThread's)");
      }
      const path = "comments/get";
      const rows = await request(path, {
        query: { thread_id: threadId, order_by: "ASC", limit, ...(fromObjIndex !== null && { from_obj_index: fromObjIndex }) },
        signal,
        list: true,
      });
      const page = sortedPage(path, rows, false);
      if (fromObjIndex !== null && page.length > 0 && page[0].obj_index !== fromObjIndex) {
        const firstObjIndex = page[0].obj_index;
        const err = new CommsError(path, { status: 200, error_string: `asked from obj_index ${fromObjIndex}, the page starts at ${firstObjIndex}` });
        throw Object.assign(err, { firstObjIndex });
      }
      return page;
    },

    /**
     * Comment on a thread, to exactly `recipients` and `groups`: both lists always, [] notifying nobody, so Comms never
     * picks a default audience. `id` is the caller's (newPostId); every try sends it, and Comms keeps one comment per id
     * (540 T7). A recipient that isn't a whole number, a group that isn't a named group, and the broadcast markers
     * are refused here, unsent (576).
     */
    async addComment(threadId, content, { id, recipients, groups, signal } = {}) {
      if (!isPostId(id)) throw new TypeError("comms: addComment needs the caller's post id (newPostId)");
      if (!Array.isArray(recipients) || !Array.isArray(groups)) {
        throw new TypeError("comms: addComment needs recipients and groups lists ([] notifies nobody)");
      }
      // Each one checked, not only the lists (554 FA6): a person is a user id (a safe whole number above 0), a group a named group,
      // and a broadcast marker is never sent, whatever the SDK we run on would let through.
      for (const r of recipients) {
        if (!Number.isSafeInteger(r) || r <= 0) throw new TypeError(`comms: addComment recipients are user ids, whole numbers above 0 (got ${JSON.stringify(r)})`);
      }
      for (const g of groups) {
        if (typeof g !== "string" || g === "" || BROADCAST_MARKERS.includes(g)) {
          throw new TypeError(`comms: addComment groups are named groups, never EVERYONE or EVERYONE_IN_THREAD (got ${JSON.stringify(g)})`);
        }
      }
      const path = "comments/add";
      // Copied now, before any await: the audience is the one named at the call, whatever the caller does after.
      const audience = { recipients: [...recipients], groups: [...groups] };
      const answer = await viaSdk(
        path,
        "a comment",
        { method: "POST", signal, landed: { id, thread_id: threadId, content } },
        (api) => api.comments.createComment({ threadId, content, id, ...audience }),
      );
      // A repeated id gets the comment already there, so an id used at two threads would land at the first alone.
      if (answer.thread_id !== threadId) throw new CommsError(path, { status: 200, error_string: "the answer is another thread's comment" });
      if (answer.id !== id) throw new CommsError(path, { status: 200, error_string: "the answer is another comment" });
      return answer;
    },

    /** Mark a thread read up to and including obj_index, the last item read (540 T5). */
    markThreadRead: (threadId, objIndex, signal) =>
      viaSdk("threads/mark_read", "a status", { method: "POST", signal }, (api) => api.threads.markRead({ id: threadId, objIndex })),

    /** Add the bot's emoji reaction to a thread comment (`commentId`) or a thread's opening post (`threadId`), exactly one. */
    addThreadReaction: ({ threadId, commentId, reaction }, signal) => threadReaction("reactions/add", "add", { threadId, commentId, reaction }, signal),
    /** Remove it, named the same way. */
    removeThreadReaction: ({ threadId, commentId, reaction }, signal) =>
      threadReaction("reactions/remove", "remove", { threadId, commentId, reaction }, signal),

    /** The workspace's user groups. */
    getWorkspaceGroups: (signal) =>
      viaSdk("groups/get", "a list of groups", { list: true, signal }, (api) => api.groups.getGroups(workspaceId)),
  };
}
