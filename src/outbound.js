// Outbound delivery for the Todoist Comms channel: the channel's outbound adapter (the `message` tool and cron
// deliveries). A target is "conv:<peer>" (parseTarget, routing.js).
import { createCommsClient } from "../comms-api/client.js";
import { resolveCommsAccount } from "./config.js";
import { createDms, ownersOf } from "./dms.js";
import { createOwnPosts } from "./own-posts.js";
import { OWN_POSTS_FILE } from "./paths.js";
import { assertOwnersDm, postToComms } from "./post.js";
import { findRecentSelfPost } from "./recap-receipt.js";
import { channelDefaultRecipients, isBareCronFailureAlert, isCronMetaRecap, resolveOutboundTarget, stripPreHeaderNarration, threadFallbackAudience } from "./routing.js";

// Cache: channelId → { recipients: Array|null, expiresAt: number }
const CHANNEL_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const _channelCache = new Map();

/** Channel default recipients for a channel id, cached (TTL 5 min); null when none configured. */
async function cachedChannelDefaults(client, channelId) {
  const cached = _channelCache.get(String(channelId));
  if (cached && Date.now() < cached.expiresAt) return cached.recipients;
  const channel = await client.getChannel(channelId);
  const recipients = channelDefaultRecipients(channel);
  _channelCache.set(String(channelId), { recipients, expiresAt: Date.now() + CHANNEL_CACHE_TTL_MS });
  return recipients;
}

/**
 * Who a post with nothing to mirror should notify, for a thread: the channel's configured
 * default recipients when it has them, else the thread's own audience (see
 * threadFallbackAudience) — never Twist's EVERYONE_IN_THREAD default. Returns null only
 * when even the thread cannot be read; the caller then omits the field and logs it.
 */
async function resolveThreadAudience(client, threadId, botUserId) {
  let thread;
  try {
    thread = await client.getThread(threadId);
  } catch (err) {
    console.warn(`[todoist-comms] thread ${threadId} unreadable while resolving the audience (${String(err).slice(0, 80)}) — posting with Twist's default`);
    return null;
  }
  if (thread?.channel_id) {
    try {
      const defaults = await cachedChannelDefaults(client, thread.channel_id);
      if (defaults) return { recipients: defaults, groups: [] };
    } catch {
      // channel unreadable — the thread's own audience still applies
    }
  }
  return threadFallbackAudience(thread, botUserId);
}

/**
 * Post text to a Twist thread or conversation. Returns { messageId } — or
 * { messageId: undefined, suppressed: true } for the redundant bare cron
 * failure alert (see isBareCronFailureAlert). Suppressions and strips are
 * logged loudly (console → gateway logs) so a wrongly-eaten message is
 * diagnosable, never a silent black hole.
 */
export async function postToTwist({ client, kind, id, text, audience, botUserId }) {
  if (isBareCronFailureAlert(text)) {
    console.warn(`[todoist-comms] suppressed bare cron failure alert to ${kind}:${id} (redundant with Job Failure Alert): ${String(text).slice(0, 160)}`);
    return { messageId: undefined, suppressed: true };
  }
  const body = stripPreHeaderNarration(text);
  if (body !== text) {
    console.warn(`[todoist-comms] stripped ${text.length - body.length} chars of pre-header narration from post to ${kind}:${id}`);
  }
  if (kind === "thread") {
    // `audience` mirrors the triggering post (see replyAudience); undefined means there is
    // nothing to mirror — a cron delivery or an agent-to-agent announce — so the channel's
    // configured defaults or the thread's own audience apply (resolveThreadAudience), never
    // Twist's EVERYONE_IN_THREAD default.
    const resolved = audience !== undefined ? audience : await resolveThreadAudience(client, id, botUserId);
    if (audience === undefined) {
      console.warn(`[todoist-comms] agent-initiated post to thread:${id} — audience ${resolved ? `recipients=${JSON.stringify(resolved.recipients)} groups=${JSON.stringify(resolved.groups)}` : "Twist default (thread unreadable)"}`);
    }
    const res = await client.addThreadComment(id, body, resolved ? { recipients: resolved.recipients, groups: resolved.groups } : {});
    return { messageId: res?.id != null ? String(res.id) : undefined };
  }
  const res = await client.addConversationMessage(id, body);
  return { messageId: res?.id != null ? String(res.id) : undefined };
}

/**
 * Send the agent's `message` tool call or a cron delivery to `to`, or to defaultTo without one. Both arrive here; a
 * turn's own reply doesn't (inbound.js posts it).
 *
 * A cron job's final message may only say its report was "already posted", minutes after the agent posted it with the
 * tool. That message is not sent. openclaw records the run as delivered only if it gets a message id, so it gets the id
 * of the bot's own recent post there, the one the message is about; with no such post the claim is unproven, there is
 * no id, and the run stays "not-delivered".
 */
export async function sendToComms({ cfg, to, text }, { fetchImpl = fetch, ownPostsPath = OWN_POSTS_FILE } = {}) {
  const account = resolveCommsAccount(cfg);
  if (!account.configured) throw new Error("todoist-comms: not configured (token/workspaceId/botUserId)");
  const { id: peer } = resolveOutboundTarget(to, account.defaultTo);
  const { token, workspaceId, botUserId } = account;
  const log = (m) => console.warn(`[todoist-comms] ${m}`);
  const client = createCommsClient({ token, workspaceId, fetchImpl });
  const dms = createDms({ client, botUserId, log });
  const owners = ownersOf(account.config);

  if (isCronMetaRecap(text)) {
    await assertOwnersDm({ dms, owners, peer });
    const prior = await findRecentSelfPost(client, { peer, botUserId });
    log(`suppressed cron meta-recap to conv:${peer} (${prior ? `deliverable already tool-posted as ${prior.messageId}` : "no recent bot post found — claim unverified, run reported not-delivered"}): ${String(text).slice(0, 160)}`);
    return { messageId: prior?.messageId, suppressed: true };
  }
  return postToComms({ client, dms, owners, ownPosts: createOwnPosts({ path: ownPostsPath, log }), peer, text, reply: false });
}

/** Outbound adapter shape for createChatChannelPlugin (message tool path). */
export const commsOutbound = {
  base: {
    deliveryMode: "direct",
    chunkerMode: "markdown",
    // NOTE: inert in openclaw 2026.7.1-2 — no `chunker` fn is set and core doesn't
    // default one, so sendText receives the FULL text in one unit. Kept as intent
    // for when a chunker is wired; multi-part delivery today only happens via the
    // inbound block dispatcher (one post per block).
    textChunkLimit: 9000,
  },
  attachedResults: {
    channel: "todoist-comms",
    sendText: ({ cfg, to, text }) => sendToComms({ cfg, to, text }),
  },
};
