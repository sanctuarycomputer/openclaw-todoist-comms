// Reports about a DM whose messages can't be read: out of order, a stall, or a gap (see pages.js and producer.js).
// Each is logged every time. Only a DM with someone the bot answers is also reported, and only to the ops target: nobody
// else's messages would be answered, nor a bot's. Built once per monitor, so its memory outlives the producer, which is made per poll.
import { ALERT_HEADER, INCIDENT_REPEAT_MS } from "./consumer.js";
import { resolveOutboundTarget } from "./routing.js";

const RETRY_MS = 10 * 60_000; // after a post that failed

// `own`: the DM is the one the alert is posted to, so its reader wrote the messages. Any other DM is somebody else's, and
// only that person can send them again.
const TEXTS = {
  "out-of-order": (name) =>
    `the bot can't read new Comms messages from ${name}, because Comms is sending them out of order. It keeps trying; if this is still happening in an hour, ask Claude to check the Comms plugin's log.`,
  stall: (name, own) =>
    `Comms says ${name} has newer messages but won't send them to the bot. It keeps trying; ${own ? "send your message again" : "ask that person to send their message again"} if it hasn't been answered.`,
  gap: (name, own, n) => {
    const again = (it) => (own ? `Send ${it} again if you still need a reply.` : `Ask that person to send ${it} again if they still need a reply.`);
    return n === 1
      ? `1 Comms message from the DM with ${name} is gone, so the bot can't answer it. ${again("it")}`
      : `${n} Comms messages from the DM with ${name} are gone, so the bot can't answer them. ${again("them")}`;
  },
};

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./ops-alert.js").createOpsAlert>} deps.alert
 * @param {{ has: (id: string) => boolean|undefined, prime?: (id: string|number) => Promise<void> }} deps.owners who the bot answers (dms.js ownersOf)
 * @param {ReturnType<typeof import("./bot-senders.js").createBotSenders>} deps.botSenders names people, and says who is a bot
 * @param {string} [deps.defaultTo] the ops target, where `alert` posts
 */
export function createDmReports({ alert, owners, botSenders, defaultTo, log, now = Date.now }) {
  const last = new Map(); // `<kind> <peer>` -> { at, waitMs }: no new report of it before then
  let unsent = []; // gaps whose post failed: { gap, at }
  let undecided = []; // gaps in the DM of somebody Comms hasn't told us of yet (the email rule, comms-plugin-757)

  // With no usable target the alert fails by itself (ops-alert.js), and no DM is the reader's.
  const opsPeer = () => {
    try {
      return resolveOutboundTarget(null, defaultTo).id;
    } catch {
      return null;
    }
  };
  const post = async ({ kind, peer, other, from, to }, options) => {
    // Under the email rule (`owners.prime`) Comms has been asked already, and a hanging lookup must not hold up the poll here.
    const name = (owners.prime ? botSenders.person(other)?.full_name : await botSenders.nameOf(other)) || "someone";
    await alert(`${ALERT_HEADER}\nNeeds Hugh: ${TEXTS[kind](name, peer === opsPeer(), to - from + 1)}`, options);
  };
  const postGap = (gap) => post(gap, { repeats: true, onResult: (result) => { if (result === "failed") unsent.push({ gap, at: now() }); } });

  /**
   * Whether the bot answers them, asking Comms if need be; undefined while Comms can't say who they are. A bot is settled
   * either way: one in `botUserIds` is never looked up, so nothing would ever say more of it.
   */
  async function answers(other) {
    await owners.prime?.(other);
    const admitted = owners.has(String(other));
    if (admitted && !owners.prime) await botSenders.prime([other]); // the email rule's own lookup says who is a bot too
    return botSenders.isBot(other) ? false : admitted;
  }
  const reportGap = async (gap) => {
    const answered = await answers(gap.other);
    if (answered === undefined) undecided.push(gap);
    else if (answered) await postGap(gap);
  };

  return {
    /**
     * @param {{kind: "out-of-order"|"stall"|"gap", peer: string, other: number, from?: number, to?: number}} r
     *   `other` is the DM's other person; `from` and `to` are a gap's first and last missing index.
     *
     * Out of order and a stall last, so each is posted at most once per 6 hours per DM: from memory here, and across a
     * restart by the ops alert's own repeat rule. A gap is passed once, so every gap is posted, and kept until it is, or
     * until Comms has said that its person is nobody the bot answers.
     */
    async report({ kind, peer, other, from, to }) {
      log(`conv:${peer}: ${kind === "gap" ? `messages ${from} to ${to} are gone (gap)` : kind === "stall" ? "Comms has newer messages but sent none (stall)" : "a page came out of order"}`);
      if (kind === "gap") return reportGap({ kind, peer, other, from, to });
      if (!(await answers(other))) return; // nor for somebody Comms can't tell us of: a stall is met again

      const key = `${kind} ${peer}`;
      const before = last.get(key);
      const age = now() - before?.at;
      if (age >= 0 && age < before.waitMs) return;
      const wait = (waitMs) => last.set(key, { at: now(), waitMs });
      wait(RETRY_MS); // also while this one is on its way
      await post({ kind, peer, other }, { onResult: (result) => wait(result === "failed" ? RETRY_MS : INCIDENT_REPEAT_MS) });
    },

    /**
     * Post again the gaps whose post failed 10 minutes ago or more, and ask again about those whose person wasn't known.
     * Nothing else would: the cursor is past them.
     */
    async retryGaps() {
      const again = undecided;
      undecided = [];
      for (const gap of again) await reportGap(gap);
      const due = unsent.filter(({ at }) => now() - at >= RETRY_MS);
      unsent = unsent.filter((u) => !due.includes(u));
      for (const { gap } of due) await postGap(gap);
    },
  };
}
