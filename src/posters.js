// Everything the plugin posts or reads back for its own use, outside the producer: which call is a turn's reply is said
// here and nowhere else (post.js, own-posts.js). monitor.js only hands these on. No openclaw SDK import.
import { createCriticalNotifier, criticalTarget } from "./loop-breaker.js";
import { createOpsAlert } from "./ops-alert.js";
import { replyLanded } from "./own-posts.js";
import { readNewest } from "./pages.js";
import { assertOwnersDm, postToComms } from "./post.js";
import { resolveOutboundTarget } from "./routing.js";
import { fromPeer } from "../comms-api/ids.js";

/** Until comms-plugin-576 nothing is posted to a thread: not an answer, not an apology. */
const NO_THREAD_POSTS = "todoist-comms: no thread replies before comms-plugin-576";

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./dms.js").createDms>} deps.dms
 * @param {Set<string>} deps.owners whose DM it may post to (dms.js postableTo)
 * @param {ReturnType<typeof import("./own-posts.js").createOwnPosts>} deps.ownPosts
 * @param {{criticalTo?: string}} deps.guards the account's loop guards
 * @param {string} [deps.defaultTo] the ops target
 * @param {AbortSignal} [deps.signal] stops a reaction or an alert's read; a post and a probe are always finished
 */
export function createPosters({ client, dms, owners, ownPosts, guards, defaultTo, botUserId, log, now, signal: stopped }) {
  const send = (peer, text, { reply }) => postToComms({ client, dms, owners, ownPosts, peer, text, reply });
  /** The newest messages of the owner's DM. Another conversation is refused, as a post to it would be. */
  const recent = async (peer, signal) => readNewest(client, await assertOwnersDm({ dms, owners, peer, signal }), signal);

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
    /** Tells the sender, in place, that their message won't be answered. Never in a thread until 576. */
    apology: (item, text) => (item.kind === "thread" ? Promise.reject(new Error(NO_THREAD_POSTS)) : send(item.conversationId, text, { reply: false })),
    /** A turn's answer. */
    reply: (peer, text) => send(peer, text, { reply: true }),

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
     * answered again. Recovery runs once per process, so a stop doesn't cut its reads short. A thread item was never
     * answered (no thread replies before 576), so it is false with no read.
     */
    probe: async (item) => item.kind === "thread" ? false : replyLanded(await recent(item.conversationId), {
      claimedAt: item.claimedAt,
      // Only the index kept for this claim: one from an earlier attempt sits below that attempt's own posts.
      after: item.turnStart && item.turnStart.claimedAt === item.claimedAt ? item.turnStart.objIndex : undefined,
      botUserId,
      ownPosts,
    }),
  };
}
