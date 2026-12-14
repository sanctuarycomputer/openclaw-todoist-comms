// Reports about a DM whose messages can't be read: out of order, a stall, or a gap (see pages.js and producer.js).
// Each is logged every time. Only a DM with someone in allowFrom is also reported to the ops target: nobody else's
// messages would be answered. Built once per monitor, so its memory outlives the producer, which is made per poll.
import { ALERT_HEADER, INCIDENT_REPEAT_MS } from "./consumer.js";

const RETRY_MS = 10 * 60_000; // after a post that failed

const TEXTS = {
  "out-of-order": (name) =>
    `the bot can't read new Comms messages from ${name}, because Comms is sending them out of order. It keeps trying; if this is still happening in an hour, ask Claude to check the Comms plugin's log.`,
  stall: (name) => `Comms says ${name} has newer messages but won't send them to the bot. It keeps trying; send your message again if it hasn't been answered.`,
  gap: (name, n) =>
    n === 1
      ? `1 Comms message from the DM with ${name} is gone, so the bot can't answer it. Send it again if you still need a reply.`
      : `${n} Comms messages from the DM with ${name} are gone, so the bot can't answer them. Send them again if you still need a reply.`,
};

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./ops-alert.js").createOpsAlert>} deps.alert
 * @param {Set<string>} deps.owners who the bot answers (dms.js ownersOf)
 * @param {ReturnType<typeof import("./bot-senders.js").createBotSenders>} deps.botSenders names people
 */
export function createDmReports({ alert, owners, botSenders, log, now = Date.now }) {
  const last = new Map(); // `<kind> <peer>` -> { at, waitMs }: no new report of it before then

  return {
    /**
     * @param {{kind: "out-of-order"|"stall"|"gap", peer: string, other: number, from?: number, to?: number}} r
     *   `other` is the DM's other person; `from` and `to` are a gap's first and last missing index.
     *
     * Out of order and a stall last, so each is posted at most once per 6 hours per DM: from memory here, and across a
     * restart by the ops alert's own repeat rule. A gap is passed once, so every gap is posted.
     */
    async report({ kind, peer, other, from, to }) {
      log(`conv:${peer}: ${kind === "gap" ? `messages ${from} to ${to} are gone (gap)` : kind === "stall" ? "Comms has newer messages but sent none (stall)" : "a page came out of order"}`);
      if (!owners.has(String(other))) return;
      const post = async (options) => {
        await botSenders.prime([other]);
        await alert(`${ALERT_HEADER}\nNeeds Hugh: ${TEXTS[kind](botSenders.nameOf(other) ?? "someone", to - from + 1)}`, options);
      };
      if (kind === "gap") return post({ repeats: true });

      const key = `${kind} ${peer}`;
      const before = last.get(key);
      const age = now() - before?.at;
      if (age >= 0 && age < before.waitMs) return;
      const wait = (waitMs) => last.set(key, { at: now(), waitMs });
      wait(RETRY_MS); // also while this one is on its way
      await post({ onResult: (result) => wait(result === "failed" ? RETRY_MS : INCIDENT_REPEAT_MS) });
    },
  };
}
