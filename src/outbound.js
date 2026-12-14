// Outbound delivery for the Todoist Comms channel: the channel's outbound adapter (the `message` tool and cron
// deliveries). A target is "conv:<peer>" (parseTarget, routing.js).
import { createCommsClient } from "../comms-api/client.js";
import { resolveCommsAccount } from "./config.js";
import { createDms, postableTo } from "./dms.js";
import { createOwnPosts } from "./own-posts.js";
import { OWN_POSTS_FILE } from "./paths.js";
import { assertOwnersDm, postToComms } from "./post.js";
import { findRecentSelfPost } from "./recap-receipt.js";
import { isCronMetaRecap, resolveOutboundTarget } from "./routing.js";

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
  const owners = postableTo(account.config);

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
