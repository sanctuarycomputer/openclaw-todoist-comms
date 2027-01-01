// Outbound delivery for the Todoist Comms channel: the channel's outbound adapter (the `message` tool and cron
// deliveries). A target is "conv:<peer>" or "thread:<peer>" (parseTarget, routing.js).
import { createCommsClient } from "../comms-api/client.js";
import { fromPeer } from "../comms-api/ids.js";
import { outboundAudience, replyAudience } from "./audience.js";
import { groupPolicyOf, resolveCommsAccount } from "./config.js";
import { createDms, postableTo } from "./dms.js";
import { createOpsAlert } from "./ops-alert.js";
import { createOwnPosts } from "./own-posts.js";
import { statePaths } from "./paths.js";
import { assertOwnersDm, assertThreadOpen, assertThreadsOn, postToComms, postToThread } from "./post.js";
import { findRecentSelfPost } from "./recap-receipt.js";
import { isCronMetaRecap } from "./recap-rule.js";
import { noticedItem, recoveredItem } from "./recovery.js";
import { resolveOutboundTarget } from "./routing.js";
import { createTeller } from "./untold.js";

/** The alerts already sent about whom Comms didn't notify (untold.js): the hold outlives one send (comms-plugin-641). */
const HELD = new Map();

/**
 * Send the agent's `message` tool call or a cron delivery to `to`, or to defaultTo without one. Both arrive here; a
 * turn's own reply doesn't (inbound.js posts it).
 *
 * A cron job's final message may only say its report was "already posted", minutes after the agent posted it with the
 * tool. That message is not sent, if it says nothing more (recap-rule.js); openclaw calls both paths alike, so the same
 * holds for a tool send. openclaw records the run as delivered only if it gets a message id, so it gets the id
 * of the bot's own recent post there, the one the message is about; with no such post the claim is unproven, there is
 * no id, and the run stays "not-delivered".
 */
export async function sendToComms({ cfg, to, text, replyToId, sessionKey }, { fetchImpl = fetch, ownPostsPath = statePaths().ownPosts, queuePath = statePaths().queue, held = HELD } = {}) {
  const account = resolveCommsAccount(cfg);
  if (!account.configured) throw new Error("todoist-comms: not configured (token/workspaceId/botUserId)");
  const { kind, id: peer } = resolveOutboundTarget(to, account.defaultTo);
  const { token, workspaceId, botUserId } = account;
  const log = (m) => console.warn(`[todoist-comms] ${m}`);
  const client = createCommsClient({ token, workspaceId, fetchImpl });
  if (kind === "thread") return sendToThread({ cfg, account, client, log, peer, text, replyToId, sessionKey, ownPostsPath, queuePath, held });
  const dms = createDms({ client, botUserId, workspaceId, log });
  const owners = postableTo(account.config);

  if (isCronMetaRecap(text)) {
    await assertOwnersDm({ dms, owners, peer });
    const prior = await findRecentSelfPost(client, { peer, botUserId });
    log(`suppressed cron meta-recap to conv:${peer} (${prior ? `deliverable already tool-posted as ${prior.messageId}` : "no recent bot post found — claim unverified, run reported not-delivered"}): ${String(text).slice(0, 160)}`);
    return { messageId: prior?.messageId, suppressed: true };
  }
  return postToComms({ client, dms, owners, ownPosts: createOwnPosts({ path: ownPostsPath }), peer, text, reply: false });
}

/**
 * A send to a thread (comms-plugin-576, spec Design 7). Refused before any read while threads are off. A cron
 * meta-recap is dropped, the bot's newest comment there within the hour its receipt. Anything else is one comment, not
 * a reply, to the channel's default recipients, else the thread's audience (audience.js outboundAudience): never
 * channel-wide, never to nobody. A thread that can't be read, or is closed, is refused; a channel that can't be read is
 * logged and the thread's audience used. When Comms didn't notify everyone the comment names, the ops target gets an alert
 * (untold.js), which the send doesn't wait for: the comment has landed, and openclaw gives a send only so long.
 *
 * What openclaw sends about a restart is the exception to that audience (recovery.js): it tells whom the interrupted
 * message's own answer would have told. When that can't be read, the recovered answer is refused (comms-plugin-741), and a
 * notice goes to the audience above (comms-plugin-770).
 */
async function sendToThread({ cfg, account, client, log, peer, text, replyToId, sessionKey, ownPostsPath, queuePath, held }) {
  const policy = () => groupPolicyOf(account);
  assertThreadsOn(policy);
  const { botUserId, workspaceId } = account;
  if (isCronMetaRecap(text)) {
    const prior = await findRecentSelfPost(client, { peer, kind: "thread", botUserId });
    log(`suppressed cron meta-recap to thread:${peer} (${prior ? `deliverable already tool-posted as ${prior.messageId}` : "no recent bot post found — claim unverified, run reported not-delivered"}): ${String(text).slice(0, 160)}`);
    return { messageId: prior?.messageId, suppressed: true };
  }
  let thread;
  try {
    thread = await client.getThread(fromPeer(peer));
  } catch (err) {
    throw new Error(`todoist-comms: can't send to thread:${peer}: the thread can't be read (${err?.message ?? err}): nothing was sent`);
  }
  assertThreadOpen(thread, peer);
  const asked = recoveredItem(replyToId, peer, queuePath) ?? (await noticedItem({ cfg, accountId: account.accountId, peer, text, sessionKey }, { queuePath, log }));
  let audience;
  if (asked) audience = replyAudience(asked, botUserId, await client.replyRule());
  else {
    let channel = null;
    try {
      channel = await client.getChannel(thread.channel_id);
    } catch (err) {
      log(`the channel of thread:${peer} can't be read (${err?.message ?? err}): sending to the thread's own audience`);
    }
    audience = outboundAudience({ channel, thread }, botUserId);
  }
  if (!audience) throw new Error(`todoist-comms: can't send to thread:${peer}: nobody to notify (no default recipients, recipients or participants other than the bot): nothing was sent`);
  const ownPosts = createOwnPosts({ path: ownPostsPath });
  const { dropped, ...sent } = await postToThread({ client, ownPosts, policy, botUserId, threadId: peer, text, audience, reply: false, log });
  if (dropped) {
    const dms = createDms({ client, botUserId, workspaceId, log });
    const alert = createOpsAlert({
      target: () => resolveOutboundTarget(null, account.defaultTo),
      readRecent: async () => [], // never asked: the teller keeps its own hold
      post: ({ id, text: said }) => postToComms({ client, dms, owners: postableTo(account.config), ownPosts, peer: id, text: said, reply: false }),
      botUserId, log,
    });
    void createTeller({ client, alert, log, now: Date.now, held })({ peer, title: thread.title, dropped });
  }
  return sent;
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
    sendText: ({ cfg, to, text, replyToId, sessionKey }) => sendToComms({ cfg, to, text, replyToId, sessionKey }),
  },
};
