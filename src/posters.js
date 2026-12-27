// Everything the plugin posts or reads back for its own use, outside the producer: which call is a turn's reply is said
// here and nowhere else (post.js, own-posts.js). monitor.js only hands these on. No openclaw SDK import.
import { createCriticalNotifier, criticalTarget } from "./loop-breaker.js";
import { createOpsAlert } from "./ops-alert.js";
import { replyLanded } from "./own-posts.js";
import { readNewest, readNewestComments } from "./pages.js";
import { assertOwnersDm, assertThreadOpen, assertThreadsOn, postToComms, postToThread } from "./post.js";
import { replyAudience } from "./audience.js";
import { resolveOutboundTarget } from "./routing.js";
import { createTeller } from "./untold.js";
import { fromPeer } from "../comms-api/ids.js";


/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./dms.js").createDms>} deps.dms
 * @param {Set<string>} deps.owners whose DM it may post an alert to (dms.js postableTo)
 * @param {{ has: (id: string) => boolean|undefined, prime?: (id: string|number, signal?: AbortSignal) => Promise<void> }} [deps.answered] whose own
 *   DM a turn's answer or apology may go to, and the probe read (dms.js answerableTo); `owners` without it
 * @param {{ has: (id: string|number) => boolean, prime: (id: string|number, signal?: AbortSignal) => Promise<void> }} [deps.answeredInThreads] whom
 *   an apology in a thread may name; anybody without it (comms-plugin-731)
 * @param {ReturnType<typeof import("./own-posts.js").createOwnPosts>} deps.ownPosts
 * @param {{criticalTo?: string}} deps.guards the account's loop guards
 * @param {string} [deps.defaultTo] the ops target
 * @param {AbortSignal} [deps.signal] stops a reaction or an alert's read; a post and a probe are always finished
 * @param {() => string} [deps.policy] the thread policy, read at each thread post (comms-plugin-576); none is off
 */
export function createPosters({ client, dms, owners, answered = owners, answeredInThreads = null, ownPosts, guards, defaultTo, botUserId, log, now, signal: stopped, policy = () => "disabled" }) {
  const send = (peer, text, { reply, to = owners }) => postToComms({ client, dms, owners: to, ownPosts, peer, text, reply });
  /** A comment on the item's thread, to `audience`: postToThread, the one thread post (comms-plugin-576). */
  const comment = (item, text, audience, { reply }) =>
    postToThread({ client, ownPosts, policy, botUserId, threadId: item.threadId, text, audience, reply, log });
  /** The newest messages of a DM with one of `among`. Another conversation is refused, as a post to it would be. */
  const recent = async (peer, signal, among = owners) => readNewest(client, await assertOwnersDm({ dms, owners: among, peer, signal }), signal);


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

  /**
   * In a thread, to its author alone. The thread is read first, and nothing is tried where it is closed or can't be
   * read; Comms not notifying the author means nobody was told, so that fails too (comms-plugin-641).
   */
  const threadApology = async (item, text) => {
    assertThreadsOn(policy);
    await answeredInThreads?.prime(item.senderId, stopped);
    if (answeredInThreads && !answeredInThreads.has(item.senderId)) throw new Error("todoist-comms: the author is not somebody the bot answers: nothing was sent");
    assertThreadOpen(await client.getThread(fromPeer(item.threadId)), item.threadId);
    const posted = await comment(item, text, { recipients: [item.senderId], groups: [] }, { reply: false });
    if (posted.dropped) throw new Error("todoist-comms: Comms didn't notify the author");
    return posted;
  };

  /**
   * Whose DM the probe reads: also somebody Comms can't tell us of right now (comms-plugin-731). It posts nothing, and an
   * unread DM would count as unanswered, so a person who had their answer would get a second one.
   */
  const readable = { has: (id) => answered.has(id) !== false, prime: (id, signal) => answered.prime?.(id, signal) };

  return {
    alert,
    critical,
    /** Tells the owner whom Comms didn't notify of a turn's answer (untold.js). Never rejects. */
    tellOwner: createTeller({ client, alert, log, now }),
    /** Tells the sender, in place, that their message won't be answered: in a thread, to its author alone. */
    apology: (item, text) =>
      item.kind === "thread" ? threadApology(item, text) : send(item.conversationId, text, { reply: false, to: answered }),
    /** A turn's answer. */
    reply: (peer, text) => send(peer, text, { reply: true, to: answered }),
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
     * comments (comms-plugin-576), a DM's its newest messages. Before a message is asked again the consumer asks the same of
     * the last try, naming the indexes to look `after` and `upTo`, and the time to look `until`, in ms (comms-plugin-694).
     */
    probe: async (item, { after, upTo, until } = {}) => replyLanded(item.kind === "thread" ? await readNewestComments(client, fromPeer(item.threadId)) : await recent(item.conversationId, undefined, readable), {
      claimedAt: item.claimedAt,
      // Only the index kept for this claim: one from an earlier attempt sits below that attempt's own posts.
      after: after ?? (item.turnStart && item.turnStart.claimedAt === item.claimedAt ? item.turnStart.objIndex : undefined),
      upTo,
      until,
      botUserId,
      ownPosts,
    }),
  };
}
