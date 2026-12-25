// Which conversations the bot may read, and whom it may answer there: 1:1 DMs, with the people the config lets in.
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

const PREFIX = "todoist-comms:";

/**
 * An `allowFrom` entry as this plugin reads it, and as it tells openclaw's gate to (inbound.js normalizeEntry): trimmed,
 * a leading `todoist-comms:` removed, trimmed again; empty is nothing. Exactly that prefix, never case-folded, and the id is compared as
 * String(id): contract comms-channel 1.0 §4. The config is never rewritten.
 * @returns {string|null}
 */
export function allowEntry(v) {
  if (!isId(v)) return null;
  let s = String(v).trim();
  if (s.startsWith(PREFIX)) s = s.slice(PREFIX.length).trim();
  return s || null;
}

const entriesOf = (section) => (Array.isArray(section?.allowFrom) ? section.allowFrom : []);

/**
 * The people whose DM the bot may post to of its own accord (the message tool, a cron delivery, an alert), as strings:
 * those `allowFrom` lists, whatever the DM policy. A "*" is only an id nobody has: it opens answers, never a send
 * (contract comms-channel 1.3 §3).
 */
export const postableTo = (section) => new Set(entriesOf(section).map(allowEntry).filter((e) => e !== null));

/** Everybody. Asked only about the other person of a DM createDms let through, one in this workspace; bots are the bot rule's. */
const ANYONE = Object.freeze({ has: () => true });

/**
 * Whether anybody may DM the bot (contract comms-channel 1.3 §3): "*" in `allowFrom`, with dmPolicy "open" and no other.
 * openclaw's gate lets everybody in for a "*" under "allowlist" and "pairing" too, so this rule is the one that keeps
 * them out. The "*" is read as that gate reads it (inbound.js isWildcardEntry): with nothing beside it but white space.
 */
const isOpen = (section) => section?.dmPolicy === "open" && entriesOf(section).some((v) => isId(v) && String(v).trim() === "*");

/**
 * The people a turn's answer may go to, in their own DM, by `has(id)`, an id as a string: anybody when the DMs are open
 * (isOpen), else those `allowFrom` lists. "disabled" doesn't hold back the answer of a turn that already runs.
 * @returns {{ has: (id: string) => boolean }}
 */
export const answerableTo = (section) => (isOpen(section) ? ANYONE : postableTo(section));

/**
 * The people the bot answers ("owners" in monitor.js, producer.js and dm-reports.js; contract comms-channel 1.3 §3): those of
 * answerableTo, except that "disabled" answers nobody.
 * @returns {{ has: (id: string) => boolean }}
 */
export const ownersOf = (section) => (section?.dmPolicy === "disabled" ? new Set() : answerableTo(section));

/** Why a conversation is not a DM and the getone field that decided it, or null when it is one. */
function refusal(conversation, other, botId, workspaceId) {
  let dm = false;
  try {
    dm = isOwnerDm(conversation, { ownerId: other, botId });
  } catch (err) {
    // No other person, or an id that isn't an integer: not a DM, like any other odd list of people.
    if (!(err instanceof TypeError)) throw err;
  }
  if (dm && workspaceId != null && String(conversation.workspace_id) === String(workspaceId)) return null;
  if (dm) return { why: "not in the configured workspace", field: "workspace_id" };
  if (conversation?.private !== true) return { why: "not private", field: "private" };
  if (conversation.title !== null && conversation.title !== "") return { why: "it has a title", field: "title" };
  return { why: "not exactly two people, the bot and one other", field: "user_ids" };
}

/**
 * The DM gate. `check(conversationId, signal)` takes the API's base58 id and gives
 * `{ dm, other, why, field, lastObjIndex }`: `other` is the other person's id in a DM, `why` is the reason it isn't one
 * and `field` what decided it (a getone field, or `botUserId`; null for a DM).
 * Comms is asked by id alone, and the bot's account may be in other workspaces, so a DM of another one is refused here:
 * open DMs let anybody in (comms-plugin-677).
 * An answer is kept for 10 minutes. A failed lookup throws and is not kept, so nothing is decided on a guess.
 */
export function createDms({ client, botUserId, workspaceId, log, now = Date.now, ttlMs = ANSWER_TTL_MS }) {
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
      if (botId === null) return { dm: false, other: null, why: "the bot's user id is not an integer", field: "botUserId", lastObjIndex: null };
      const kept = keptAnswer(conversationId);
      if (kept) return kept;

      const conversation = await client.getConversation(conversationId, signal);
      const meanwhile = keptAnswer(conversationId); // another check of it, running at the same time, answered first
      if (meanwhile) return meanwhile;
      const users = Array.isArray(conversation?.user_ids) ? conversation.user_ids : [];
      const other = users.find((id) => id !== botId);
      const { why, field } = refusal(conversation, other, botId, workspaceId) ?? { why: null, field: null };
      const answer = Object.freeze({
        dm: why === null,
        other: why === null ? other : null,
        why,
        field,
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
  else if (dmPolicy !== "allowlist" && !isOpen(config)) notes.push(`dmPolicy is ${dmPolicy ?? "not set"}: the bot answers only the people in allowFrom (anyone else needs dmPolicy open and "*" in allowFrom)`);
  // Entries that name no Comms user id (empty, "*", another channel's) leave the bot nobody to answer, or, with the DMs
  // open, nobody an alert may reach, silently.
  if (dmPolicy !== "disabled" && ![...postableTo(config)].some((e) => /^[1-9]\d*$/.test(e))) {
    notes.push(isOpen(config)
      ? "allowFrom lists nobody by id: the bot answers anybody's DM, but no alert, tool send or cron delivery can reach a DM (list the ops target's person beside \"*\")"
      : "allowFrom names nobody the bot can answer (no entry is a Comms user id): the bot answers nobody");
  }
  if (botIdOf(botUserId) === null) notes.push("the bot's user id in the config is not an integer: no conversation can be read or answered");
  return notes;
}
