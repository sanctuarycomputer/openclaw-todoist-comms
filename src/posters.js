// Everything the plugin posts or reads back for its own use, outside the producer: which call is a turn's reply is said
// here and nowhere else (post.js, own-posts.js). monitor.js only hands these on. No openclaw SDK import.
import { createCriticalNotifier, criticalTarget } from "./loop-breaker.js";
import { createOpsAlert } from "./ops-alert.js";
import { replyLanded } from "./own-posts.js";
import { readNewest } from "./pages.js";
import { assertOwnersDm, postToComms } from "./post.js";
import { resolveOutboundTarget } from "./routing.js";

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
    /** Tells the sender, in place, that their message won't be answered. */
    apology: (item, text) => send(item.conversationId, text, { reply: false }),
    /** A turn's answer. */
    reply: (peer, text) => send(peer, text, { reply: true }),

    /** Add or remove an emoji on the item's message. Best effort: a reaction must never fail, and so repeat, a turn. */
    async react(item, verb, reaction, signal = stopped) {
      const target = { messageId: item.messageId, reaction };
      try {
        if (verb === "add") await client.addReaction(target, signal);
        else await client.removeReaction(target, signal);
      } catch (err) {
        log(`reaction ${verb} ${reaction} failed for ${item.id}: ${String(err)}`);
      }
    },

    /**
     * Boot recovery: was this item answered before the process died? Throws when that can't be read, and the item is then
     * answered again. Recovery runs once per process, so a stop doesn't cut its reads short.
     */
    probe: async (item) => replyLanded(await recent(item.conversationId), {
      claimedAt: item.claimedAt,
      // Only the index kept for this claim: one from an earlier attempt sits below that attempt's own posts.
      after: item.turnStart && item.turnStart.claimedAt === item.claimedAt ? item.turnStart.objIndex : undefined,
      botUserId,
      ownPosts,
    }),
  };
}
