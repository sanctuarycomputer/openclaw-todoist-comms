// Which conversations the bot may read, and whom it may answer there (milestone 1: the owner's DM only).
//
// An unread row says nothing about who is in a conversation, so every conversation is looked up with
// conversations/getone before anything else is done with it. The rule itself is comms-api/client.js's isOwnerDm:
// private, untitled, and exactly two people. No openclaw SDK import, so the suite loads it directly.
import { isOwnerDm } from "../comms-api/client.js";
import { toPeer } from "../comms-api/ids.js";

/** A conversation as the log names it: its peer, or what the caller passed if that isn't an id. */
export const named = (id) => {
  try {
    return `conv:${toPeer(id)}`;
  } catch {
    return String(id);
  }
};

const ANSWER_TTL_MS = 10 * 60_000;

/** A user id's two forms: a number as the API gives it, or a string as config may hold it. */
const isId = (v) => typeof v === "number" || typeof v === "string";

/** The bot's own user id as the API gives it (an integer), or null. Config holds it as a string of digits. */
export function botIdOf(botUserId) {
  const text = isId(botUserId) ? String(botUserId) : "";
  const id = /^[1-9]\d*$/.test(text) ? Number(text) : NaN;
  return Number.isSafeInteger(id) ? id : null;
}

/** The user ids whose DM the bot may post to, as strings: `allowFrom`, whatever the DM policy. */
export function postableTo(section) {
  const allowFrom = section?.allowFrom;
  return new Set(Array.isArray(allowFrom) ? allowFrom.filter(isId).map(String) : []);
}

/**
 * The user ids the bot answers, as strings: `allowFrom`, whatever the DM policy, except that "disabled" answers
 * nobody. "*" is only an id nobody has: DMs from anyone else are milestone 2 (contract comms-channel 1.0 §1).
 */
export const ownersOf = (section) => (section?.dmPolicy === "disabled" ? new Set() : postableTo(section));

/** Why a conversation is not a DM, or null when it is one. */
function refusal(conversation, other, botId) {
  let dm = false;
  try {
    dm = isOwnerDm(conversation, { ownerId: other, botId });
  } catch (err) {
    // No other person, or an id that isn't an integer: not a DM, like any other odd list of people.
    if (!(err instanceof TypeError)) throw err;
  }
  if (dm) return null;
  if (conversation?.private !== true) return "not private";
  if (conversation.title !== null && conversation.title !== "") return "it has a title";
  return "not exactly two people, the bot and one other";
}

/**
 * The DM gate. `check(conversationId, signal)` takes the API's base58 id and gives
 * `{ dm, other, why, lastObjIndex }`: `other` is the other person's id in a DM, `why` is the reason it isn't one.
 * An answer is kept for 10 minutes. A failed lookup throws and is not kept, so nothing is decided on a guess.
 */
export function createDms({ client, botUserId, log, now = Date.now, ttlMs = ANSWER_TTL_MS }) {
  const botId = botIdOf(botUserId);
  const answers = new Map(); // conversation id -> { at, answer }
  /** The kept answer while it is under ttlMs old. One from the future (the clock was set back) is not kept. */
  const keptAnswer = (id) => {
    const { at, answer } = answers.get(id) ?? {};
    const age = now() - at;
    return age >= 0 && age < ttlMs ? answer : undefined;
  };

  return {
    async check(conversationId, signal) {
      if (botId === null) return { dm: false, other: null, why: "the bot's user id is not an integer", lastObjIndex: null };
      const kept = keptAnswer(conversationId);
      if (kept) return kept;

      const conversation = await client.getConversation(conversationId, signal);
      const meanwhile = keptAnswer(conversationId); // another check of it, running at the same time, answered first
      if (meanwhile) return meanwhile;
      const users = Array.isArray(conversation?.user_ids) ? conversation.user_ids : [];
      const other = users.find((id) => id !== botId);
      const why = refusal(conversation, other, botId);
      const answer = Object.freeze({
        dm: why === null,
        other: why === null ? other : null,
        why,
        lastObjIndex: Number.isInteger(conversation?.last_obj_index) && conversation.last_obj_index >= 0 ? conversation.last_obj_index : null,
      });
      answers.set(conversationId, { at: now(), answer });
      if (why) log(`conversation ${named(conversationId)} is not a DM with the bot (${why}): not read, not answered`);
      return answer;
    },
  };
}

/** What in the account's config leaves somebody unanswered, a line each, for the log at start. */
export function startNotes({ config, botUserId }) {
  const { dmPolicy } = config ?? {};
  const notes = [];
  if (dmPolicy === "disabled") notes.push("dmPolicy is disabled: the bot answers nobody");
  else if (dmPolicy !== "allowlist") notes.push(`dmPolicy is ${dmPolicy ?? "not set"}: the bot still answers only the people in allowFrom (DMs from anyone else are milestone 2)`);
  if (botIdOf(botUserId) === null) notes.push("the bot's user id in the config is not an integer: no conversation can be read or answered");
  return notes;
}
