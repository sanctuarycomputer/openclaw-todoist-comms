// Bot-sender guard: never answer another bot. Two bots that each reply to everything the
// other posts never stop: under openclaw-twist, "Ada Bot" auto-replied to every DM message, and from
// 2026-10-02 it and Stacksbot traded ~748k messages in one DM before anyone noticed.
// Self-post exclusion (isSelfAuthored) cannot catch this; only who the sender is can: a user
// Comms flags `is_agent`, or one listed in `channels.todoist-comms.botUserIds`.
//
// For Stacksbot's Urgent tier (urgent-wakes.js) it also writes the looked-up bot ids to
// bots-comms.json (urgent 1.2), which the watcher's signal 3 reads when Stacksbot does answer one of them.
// A drop itself raises no Urgent wake (openclaw-twist ticket 402): a dropped message got no reply and
// no model turn, so it is the filter working, not a loop. A bot that posts into a muted DM
// (Ada's team-membership notices) would otherwise DM Hugh once per notice. What does show a
// loop wakes elsewhere: the loop breaker on Stacksbot's own turns, signal 3 on its replies to a
// bot, and Spend Guard on spend. Nothing is posted.
import { writeBots } from "./urgent-wakes.js";

export const USERS_TTL_MS = 6 * 3600_000; // bot flags almost never change
export const MISS_REFRESH_MS = 10 * 60_000; // an unknown sender may refresh early, this often at most
export const DROP_LOG_MS = 60_000; // one drop line per sender per minute; the rest are counted
export const UNSETTLED_RETRY_MS = 30_000; // after a failed lookup, while somebody waits to be known (comms-plugin-731)

/**
 * @param {object} deps
 * @param {{getWorkspaceUsers: (signal?: AbortSignal) => Promise<any>}} deps.client
 * @param {boolean} [deps.allowBots] `channels.todoist-comms.allowBots`: true answers bots again.
 * @param {Array<string|number>} [deps.botUserIds] `channels.todoist-comms.botUserIds`: bots Comms does not flag
 * @param {object} [deps.env] where bots-comms.json goes ($OPENCLAW_STATE_DIR); process.env by default
 *
 * A failed lookup keeps the last good set and treats unknown senders as human: failing
 * closed would silence every person in the workspace whenever `workspace_users/get` blips;
 * the loop breaker stops a loop the lookup misses. A listed id is a bot either way.
 *
 * Who somebody is, for the email rule (access.js), fails the other way (comms-plugin-731): `person` says undefined until a
 * lookup has settled it, and only a known person is let in.
 */
export function createBotSenders({ client, log, now = Date.now, allowBots = false, env = process.env, botUserIds = [] }) {
  const listed = new Set((botUserIds ?? []).map(String));
  let botIds = new Set(listed);
  let users = new Map(); // user id -> the workspace's row
  let fetchedAt = -Infinity; // last SUCCESSFUL lookup
  let attemptedAt = -Infinity; // last lookup of any outcome
  let inFlight = null;
  let lookups = 0; // successful ones
  let failed = false; // the last one did
  const absent = new Map(); // user id -> when a lookup last named nobody by it
  const drops = new Map(); // senderId -> {loggedAt, suppressed}
  const holds = new Map(); // senderId -> when its hold was last logged

  async function refresh(signal) {
    attemptedAt = now();
    try {
      const res = await client.getWorkspaceUsers(signal);
      const rows = Array.isArray(res) ? res : res?.users ?? [];
      // The bot itself is always there, so nobody at all is a broken answer: it would shut everybody out for hours.
      if (!rows.length) throw new Error("the answer names nobody");
      botIds = new Set([...rows.filter((u) => u?.is_agent).map((u) => String(u.id)), ...listed]);
      users = new Map(rows.map((u) => [String(u?.id), u]));
      fetchedAt = now();
      failed = false;
      lookups++;
      writeBots(botIds, { env, nowMs: now() }); // a failed write leaves the watcher its last good copy
    } catch (err) {
      failed = true;
      // Retried after MISS_REFRESH_MS (lookUp), or UNSETTLED_RETRY_MS while the email rule waits for somebody
      // (lookUpPeople): not every poll while the endpoint is down,
      // and not 6h later either, so one aborted cycle can't hide every bot for hours.
      log(`bot-sender lookup failed (keeping ${botIds.size} known bot(s)): ${String(err)}`);
    }
  }

  /** Ask for the workspace's users if what is known is old, or lacks one of these. Never throws. */
  async function lookUp(userIds, signal) {
    const due = now() - fetchedAt >= USERS_TTL_MS || userIds.some((id) => !users.has(String(id)) && !listed.has(String(id)));
    if (!due || now() - attemptedAt < MISS_REFRESH_MS) return;
    inFlight ??= refresh(signal).finally(() => { inFlight = null; });
    await inFlight;
  }

  /** The person's row, null when Comms names nobody by this id, undefined while no lookup has settled it. */
  function person(userId) {
    const id = String(userId);
    if (users.has(id)) return users.get(id);
    return now() - (absent.get(id) ?? -Infinity) < MISS_REFRESH_MS ? null : undefined;
  }

  /**
   * lookUp for the email rule: somebody nobody has asked about yet is asked about at once, so a person who has just joined
   * isn't left out, and a failed lookup is tried again after UNSETTLED_RETRY_MS while anybody waits for it. Never throws.
   */
  async function lookUpPeople(userIds, signal) {
    const ids = userIds.map(String).filter((id) => allowBots || !listed.has(id));
    const unsettled = ids.some((id) => person(id) === undefined);
    if (!unsettled && now() - fetchedAt < USERS_TTL_MS) return;
    if (failed && now() - attemptedAt < (unsettled ? UNSETTLED_RETRY_MS : MISS_REFRESH_MS)) return;
    const before = lookups;
    inFlight ??= refresh(signal).finally(() => { inFlight = null; });
    await inFlight;
    if (lookups > before) for (const id of ids) if (!users.has(id)) absent.set(id, now());
  }

  return {
    /**
     * Make sure the bot set is fresh enough to judge these senders, and with `people` that `person` knows them if Comms
     * can say. Never throws.
     */
    async prime(senderIds = [], signal, { people = false } = {}) {
      if (people) await lookUpPeople(senderIds, signal);
      else if (!allowBots) await lookUp(senderIds, signal);
    },

    person,

    /** One log line per sender per DROP_LOG_MS: their message waits until Comms says who they are. */
    noteHeld(item) {
      const key = String(item.senderId);
      if (now() - (holds.get(key) ?? -Infinity) < DROP_LOG_MS) return;
      holds.set(key, now());
      log(`held ${item.id} from ${key} in ${item.peerId}: Comms has not said who they are, so it is not answered; asked again next poll`);
    },

    isBot(senderId) {
      const id = String(senderId);
      return !allowBots && botIds.has(id);
    },

    /** The user's name in the workspace, or undefined when the lookup fails or doesn't name them. Never throws. */
    async nameOf(userId) {
      await lookUp([userId]);
      return users.get(String(userId))?.full_name || undefined;
    },

    /** One log line per sender per DROP_LOG_MS, carrying how many drops it stood for. */
    noteDropped(item) {
      const key = String(item.senderId);
      const d = drops.get(key) ?? { loggedAt: -Infinity, suppressed: 0 };
      drops.set(key, d);
      if (now() - d.loggedAt < DROP_LOG_MS) { d.suppressed++; return; }
      const more = d.suppressed ? ` (+${d.suppressed} more since the last line)` : "";
      log(`dropped ${item.id} from bot ${item.senderName ?? key} (${key}) in ${item.peerId}: bots are never answered${more}`);
      d.loggedAt = now();
      d.suppressed = 0;
    },
  };
}
