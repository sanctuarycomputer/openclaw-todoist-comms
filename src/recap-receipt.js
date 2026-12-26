// Receipt for a suppressed cron meta-recap.
//
// The outbound adapter drops a header-less final message that only recaps "already
// posted" (see isCronMetaRecap in recap-rule.js). openclaw counts a cron delivery as
// delivered only when the channel returns at least one message id
// (run-delivery: `delivered = deliveryResults.length > 0`), so a bare suppression is
// recorded as deliveryStatus "not-delivered" even though the report is sitting in the
// thread. Live 2026-09-07: System Health Review 12:20 and Observe: GitHub Code 12:40
// both tool-posted to thread 7882650, both logged as silent successes for that reason.
//
// The truthful receipt for a suppressed recap is the bot's own post it recaps: look it
// up and hand THAT id back. No such post → the recap's claim is unverified → suppress
// without a receipt, so the ledger keeps saying not-delivered (which is then correct).
// This module has no openclaw-SDK imports so it is testable in the plugin's own suite.
import { fromPeer } from "../comms-api/ids.js";
import { readNewest, readNewestComments } from "./pages.js";
import { isMessage } from "./routing.js";

/** How far back a bot post still counts as "the deliverable this recap refers to". */
export const RECENT_SELF_POST_WINDOW_MS = 60 * 60 * 1000;
// Tolerate a little clock skew between Comms and the gateway.
const FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * Newest item authored by the bot within the window, as { messageId, postedMs }, or
 * null. Items are the API's message rows; a system row or a deleted one delivered nothing.
 * Pure: no I/O, no clock reads unless nowMs is omitted.
 */
export function newestSelfPost(items, { botUserId, nowMs = Date.now(), windowMs = RECENT_SELF_POST_WINDOW_MS } = {}) {
  if (!Array.isArray(items) || botUserId == null || botUserId === "") return null;
  const bot = String(botUserId);
  let best = null;
  for (const it of items) {
    if (!it || it.id == null || String(it.creator) !== bot || !isMessage(it)) continue;
    const postedMs = Number(it.posted_ts) * 1000;
    if (!Number.isFinite(postedMs)) continue;
    if (nowMs - postedMs > windowMs || postedMs - nowMs > FUTURE_SKEW_MS) continue;
    if (!best || postedMs > best.postedMs) best = { messageId: String(it.id), postedMs };
  }
  return best;
}

/**
 * The bot's newest recent post in a peer's conversation, or with `kind: "thread"` among a thread's newest comments
 * (comms-plugin-576). Any error resolves to null: a failed lookup must never become a made-up receipt, nor a thrown
 * delivery error.
 * @param {any} client
 * @param {{ peer?: string, kind?: "conv"|"thread", botUserId?: string|number, nowMs?: number, windowMs?: number }} [options]
 */
export async function findRecentSelfPost(client, { peer, kind = "conv", botUserId, nowMs, windowMs } = {}) {
  try {
    const items = kind === "thread" ? await readNewestComments(client, fromPeer(peer)) : await readNewest(client, fromPeer(peer));
    return newestSelfPost(items, { botUserId, nowMs, windowMs });
  } catch {
    return null;
  }
}
