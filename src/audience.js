// Who a thread post tells (comms-plugin-576). No openclaw SDK import, no request: every answer here is worked out
// from what Comms already gave us. Whatever a source holds, what comes out is cleaned the same way: people by
// whole-number user id, never the bot, groups by name, never a broadcast marker, so nothing is ever sent channel-wide.

/** The broadcast markers (the SDK's GROUP_ID_MARKERS): a group naming one tells the whole channel or thread. */
export const MARKERS = ["EVERYONE", "EVERYONE_IN_THREAD"];

/** A list as given, or [] for anything that isn't one: every list read from Comms or the queue goes through this. */
export const arr = (x) => (Array.isArray(x) ? x : []);

/**
 * `{recipients, groups}` with only user ids (safe whole numbers above 0, a digit string read as its number) other than the bot's, and only named groups other than the
 * markers, each once, in their first order. Anything else is dropped, so the result can always be sent as it is.
 */
export function cleanAudience(audience, botUserId) {
  const bot = Number(botUserId);
  const asId = (r) => (typeof r === "string" && /^[0-9]+$/.test(r) ? Number(r) : r); // a digit string is its number
  const recipients = [...new Set(arr(audience?.recipients).map(asId).filter((r) => Number.isSafeInteger(r) && r > 0 && r !== bot))];
  const groups = [...new Set(arr(audience?.groups).filter((g) => typeof g === "string" && g !== "" && !MARKERS.includes(g)))];
  return { recipients, groups };
}

/**
 * Whom a post named and Comms didn't notify (comms-plugin-641): Comms answers 200 and leaves out a person who isn't in
 * a private channel, or a group it doesn't know (639). `told` is what was sent, `answer` the comment as Comms gave it
 * back. Null when nobody is missing; an answer without a list says nothing about that list.
 * @returns {{ recipients: number[], groups: string[] } | null}
 */
export function droppedFrom(told, answer) {
  const missing = (sent, got) => {
    if (!Array.isArray(got)) return [];
    const kept = new Set(got.map(String));
    return sent.filter((x) => !kept.has(String(x)));
  };
  const recipients = missing(told.recipients, answer?.recipients);
  const groups = missing(told.groups, answer?.groups);
  return recipients.length || groups.length ? { recipients, groups } : null;
}

/**
 * A reply's audience: whom the SDK's own reply rule (`rule`, getDefaultReplyRecipients) would tell for a reply to
 * this trigger, its author always among them. The rule sees the trigger alone, as the newest comment of a thread by
 * its author; its `notifyAudience` (a broadcast, for an EVERYONE trigger) is dropped, so such a trigger is answered to
 * its author. The author is added before cleaning, so an author that isn't a whole-number id is dropped too. The
 * trigger's own lists are cleaned before the rule sees them: the rule reads a recipient with Number() ("1e3" would be
 * user 1000) and throws on a group that isn't a string (final-1 FA7, final-1b FB3).
 */
export function replyAudience(item, botUserId, rule) {
  const author = item?.senderId;
  const told = cleanAudience({ recipients: item?.recipients, groups: item?.groups }, botUserId);
  const answer = rule({
    thread: { creator: author, recipients: [], groups: [], closed: false },
    comments: [{ creator: author, recipients: told.recipients, groups: told.groups, deleted: false, systemMessage: null }],
    currentUserId: Number(botUserId),
  });
  return cleanAudience({ recipients: [...arr(answer?.recipients), author], groups: arr(answer?.groups) }, botUserId);
}

/**
 * An outbound post's audience, the first of these that names a person: the channel's default recipients, when it
 * uses them (its default groups are never read); the thread's own recipients and creator, with its groups; its
 * participants. Null when none does: the post is refused rather than sent to nobody.
 * @param {{ channel?: any, thread?: any }} sources the channel (or null) and the thread, as Comms answered them
 * @param {string|number} botUserId
 */
export function outboundAudience({ channel, thread } = {}, botUserId) {
  const tries = [];
  if (channel?.use_default_recipients === true) tries.push({ recipients: arr(channel.default_recipients), groups: [] });
  tries.push({ recipients: [...arr(thread?.recipients), thread?.creator], groups: arr(thread?.groups) });
  tries.push({ recipients: arr(thread?.participants), groups: [] });
  for (const t of tries) {
    const clean = cleanAudience(t, botUserId);
    if (clean.recipients.length > 0) return clean;
  }
  return null;
}
