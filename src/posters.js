// Everything the plugin posts or reads back for its own use, outside the producer: which call is a turn's reply is said
// here and nowhere else (post.js, own-posts.js). monitor.js only hands these on. No openclaw SDK import.
import { createCriticalNotifier, criticalTarget } from "./loop-breaker.js";
import { createOpsAlert } from "./ops-alert.js";
import { replyLanded } from "./own-posts.js";
import { readNewest } from "./pages.js";
import { assertOwnersDm, postToComms, postToThread } from "./post.js";
import { replyAudience } from "./audience.js";
import { resolveOutboundTarget } from "./routing.js";
import { fromPeer } from "../comms-api/ids.js";

/** The newest comments a thread probe reads, as a DM's newest page (pages.js PAGE_SIZE). */
const PROBE_COMMENTS = 30;

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./dms.js").createDms>} deps.dms
 * @param {Set<string>} deps.owners whose DM it may post to (dms.js postableTo)
 * @param {ReturnType<typeof import("./own-posts.js").createOwnPosts>} deps.ownPosts
 * @param {{criticalTo?: string}} deps.guards the account's loop guards
 * @param {string} [deps.defaultTo] the ops target
 * @param {AbortSignal} [deps.signal] stops a reaction or an alert's read; a post and a probe are always finished
 * @param {() => string} [deps.policy] the thread policy, read at each thread post (comms-plugin-576); none is off
 */
export function createPosters({ client, dms, owners, ownPosts, guards, defaultTo, botUserId, log, now, signal: stopped, policy = () => "disabled" }) {
  const send = (peer, text, { reply }) => postToComms({ client, dms, owners, ownPosts, peer, text, reply });
  /** A comment on the item's thread, to `audience`: postToThread, the one thread post (comms-plugin-576). */
  const comment = (item, text, audience, { reply }) =>
    postToThread({ client, ownPosts, policy, botUserId, threadId: item.threadId, text, audience, reply });
  /** The newest messages of the owner's DM. Another conversation is refused, as a post to it would be. */
  const recent = async (peer, signal) => readNewest(client, await assertOwnersDm({ dms, owners, peer, signal }), signal);

  /** A thread's newest comments: its last index from getThread, then the page up to it. */
  const newestComments = async (threadPeer) => {
    const threadId = fromPeer(threadPeer);
    const thread = await client.getThread(threadId);
    const last = thread?.last_obj_index;
    if (!Number.isInteger(last)) throw new Error(`todoist-comms: thread:${threadPeer} has no last_obj_index`);
    if (last < 0) return [];
    return client.getComments(threadId, { limit: PROBE_COMMENTS, fromObjIndex: Math.max(0, last - (PROBE_COMMENTS - 1)) });
  };

  /** To the ops target. An incident alert already there within 6 hours is held back; a failed read never holds it. */
  const alert = createOpsAlert({
    target: () => resolveOutboundTarget(null, defaultTo),
    readRecent: (_kind, peer) => recent(peer, stopped),
    post: ({ id, text }) => send(id, text, { reply: false }),
    botUserId, log, now,
  });

  /** The loop breaker's alert: to criticalTo, or defaultTo without one. If that fails it goes out as an ordinary alert. */
  const critical = createCriticalNotifier({
    to: guards.criticalTo ?? defaultTo,
    log,
    fallback: alert,
    post: async (text) => {
      const { kind, id } = criticalTarget(guards, defaultTo);
      return { ...(await send(id, text, { reply: false })), kind };
    },
  });

  return {
    alert,
    critical,
    /** Tells the sender, in place, that their message won't be answered: in a thread, to its author alone. */
    apology: (item, text) =>
      item.kind === "thread"
        ? comment(item, text, { recipients: [item.senderId], groups: [] }, { reply: false })
        : send(item.conversationId, text, { reply: false }),
    /** A turn's answer. */
    reply: (peer, text) => send(peer, text, { reply: true }),
    /** Whom a thread turn's answer tells (audience.js replyAudience, with the SDK's own rule): worked out once a turn. */
    threadAudience: async (item) => replyAudience(item, botUserId, await client.replyRule()),
    /** One block of a thread turn's answer, to the audience the turn worked out. */
    threadReply: (item, audience, text) => comment(item, text, audience, { reply: true }),

    /**
     * Add or remove an emoji on the item's message: a DM's by message id, a thread comment by comment id, an opening
     * post by its thread (comms-plugin-555; 540 T8). Best effort: a reaction must never fail, and so repeat, a turn.
     */
    async react(item, verb, reaction, signal = stopped) {
      try {
        if (item.kind === "thread") {
          const target = item.messageId == null ? { threadId: fromPeer(item.threadId), reaction } : { commentId: item.messageId, reaction };
          if (verb === "add") await client.addThreadReaction(target, signal);
          else await client.removeThreadReaction(target, signal);
          return;
        }
        const target = { messageId: item.messageId, reaction };
        if (verb === "add") await client.addReaction(target, signal);
        else await client.removeReaction(target, signal);
      } catch (err) {
        log(`reaction ${verb} ${reaction} failed for ${item.id}: ${String(err)}`);
      }
    },

    /**
     * Boot recovery: was this item answered before the process died? Throws when that can't be read, and the item is then
     * answered again. Recovery runs once per process, so a stop doesn't cut its reads short. A thread's are its newest
     * comments (comms-plugin-576), a DM's its newest messages.
     */
    probe: async (item) => replyLanded(item.kind === "thread" ? await newestComments(item.threadId) : await recent(item.conversationId), {
      claimedAt: item.claimedAt,
      // Only the index kept for this claim: one from an earlier attempt sits below that attempt's own posts.
      after: item.turnStart && item.turnStart.claimedAt === item.claimedAt ? item.turnStart.objIndex : undefined,
      botUserId,
      ownPosts,
    }),
  };
}
