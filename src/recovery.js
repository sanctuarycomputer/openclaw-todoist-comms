// The answer openclaw's restart recovery sends to a thread tells whom the interrupted message's own answer would have told
// (comms-plugin-741). After a restart openclaw runs a cut-off turn again and sends its answer through the outbound adapter,
// which knows only the thread. Two of openclaw's hooks tie the two together: the first sees the recovery run's own input; the
// second sees that run's answer on its way out, finds the message it answers, and gives the answer
// `replyToId: "recovered:<item id>"`, which openclaw hands to sendText, also when it sends again later. No openclaw SDK import.
//
// openclaw's own notices about a restart come with no run and no hook (comms-plugin-770). sendText knows one by its exact text
// and by the session key it lacks, and the session's entry names the run, and so the message, it is about (noticedItem).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { statePaths } from "./paths.js";

const PREFIX = "recovered:";
/** openclaw's name for its restart recovery, in the provenance of the input it runs. */
const SOURCE_TOOL = "main_session_restart_recovery";
/** openclaw gives the second hook 15 s, then sends the answer as it was: the look-up ends before that. */
const LOOK_UP_MS = 10_000;
/** openclaw gives a notice 10 s in all, the post included: its look-up ends well before that. */
const NOTICE_LOOK_UP_MS = 3_000;

/** The run openclaw's claim on the session says was cut off. */
const claimed = (entry) => entry.restartRecoveryDeliverySourceRunId;
/** The run whose answer may not have arrived: the one of the final answer the notice is for, or once openclaw has settled that, the last it ended. */
function unconfirmed({ pendingDeliveryNotice: owed, pendingFinalDelivery: final, restartRecoveryTerminalRunIds: ended }) {
  if (owed?.state !== "owed") return undefined;
  return final ? (final.intentId === owed.intentId ? final.sourceRunId : undefined) : ended?.at(-1);
}
/** When an item's message was first begun; a row an older plugin wrote has only its last try's time. */
const since = ({ begunAt, claimedAt }) => begunAt ?? claimedAt;
/**
 * Whether the reply the third notice is for must be `item`'s. One openclaw still holds names its own run. Once it is settled,
 * the run openclaw ended last can be another message's, or, as openclaw lists none for a reply that no message asked for (a
 * subagent's report), an older one's. A thread's turns run one at a time, so the reply is this item's when it was made after the
 * item was first begun and before it was finished, and no other item was being answered from the one time to the other.
 */
function madeFor({ pendingDeliveryNotice: { createdAt }, pendingFinalDelivery: final }, item, items) {
  if (final) return true;
  const between = (other) => other !== item && since(other) <= createdAt && other.claimedAt >= since(item);
  return since(item) < createdAt && !(item.finishedAt <= createdAt) && !items.some(between);
}
/** openclaw 2026.10.35's three notices, word for word with each run of white space as one space, and the run each is about. */
const NOTICES = [
  {
    says: /^I'm continuing your interrupted request now \(the gateway has just restarted\)\. Don't be concerned with the lack of typing; I am working behind the scenes and I'll send a message when I'm done!$/,
    run: (entry) => (entry.restartRecoveryDeliveryRunId ? claimed(entry) : undefined),
  },
  {
    says: /^I couldn't continue this session after a gateway restart: .+\. Your transcript is safe\. In WebChat, use Resume in new session to continue it; in other channels, use \/new or \/reset to start a replacement session\.$/,
    run: (entry) => (entry.status === "failed" ? claimed(entry) : undefined),
  },
  {
    says: /^I couldn’t confirm whether my previous reply reached this chat, so I won’t resend it automatically\. Please ask for any missing remainder\.$/,
    run: unconfirmed,
    fits: madeFor,
  },
];

/** openclaw's runtime, from the plugin's registration in the gateway; null anywhere else, where no notice is sent. */
let runtime = null;

/** The thread items of the queue file, as last saved. Throws when the file is there and can't be read. */
function threadItems(queuePath, peer) {
  let raw;
  try {
    raw = readFileSync(queuePath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  return Object.values(JSON.parse(raw).items ?? {}).filter((i) => i.kind === "thread" && i.threadId === peer);
}

/**
 * The item whose turn had the run id `id`, its MessageSid (inbound.js), or `<id>-retry-<n>` on the plugin's second try. The
 * opening post has no message id: its turn goes by the item's (monitor.js).
 */
const named = (items, id) => items.find((i) => (i.messageId ?? i.id) === String(id).replace(/-retry-\d+$/, ""));

/** openclaw 2026.10.35's own id for a channel's turn, made from what inbound.js gives it (AccountId, OriginatingTo, MessageSid). */
const channelTurnId = (accountId, to, messageSid) => `channel-user:v1:${createHash("sha256").update(JSON.stringify(["todoist-comms", accountId, to, messageSid])).digest("hex")}`;

/** The item of the turn the session's entry names: by openclaw's own id, or by its run id when it was cut off before openclaw claimed it. */
function claimedFor(items, run, accountId, to) {
  const sids = ({ id, messageId = id, noAnswer }) => [messageId, ...Array.from({ length: noAnswer?.tries ?? 0 }, (_, n) => `${messageId}-retry-${n + 1}`)];
  return named(items, run) ?? items.find((i) => sids(i).some((sid) => channelTurnId(accountId, to, sid) === run));
}

/** The item of a "recovered:<item id>" `replyToId`, null for any other. Throws when it is not among this thread's, or can't be read. */
export function recoveredItem(replyToId, peer, queuePath) {
  if (typeof replyToId !== "string" || !replyToId.startsWith(PREFIX)) return null;
  let item, cause;
  try {
    item = threadItems(queuePath, peer).find((i) => i.id === replyToId.slice(PREFIX.length));
  } catch (err) {
    cause = err;
  }
  if (!item) throw new Error(`todoist-comms: can't tell whom the interrupted message in thread:${peer} told: its recovered answer was not sent`, { cause });
  return item;
}

/** What `promise` gives, or an error after `ms`. */
async function within(ms, promise) {
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms)));
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The item a send is openclaw's restart notice about; null for any other send, and when the message can't be told, with a line
 * in the log: a notice says nothing of the conversation, and one not sent would leave who asked waiting. Never throws.
 */
export async function noticedItem({ cfg, accountId, peer, text, sessionKey }, { queuePath, log, lookUpMs = NOTICE_LOOK_UP_MS }) {
  if (sessionKey) return null; // the agent's own words, a tool's or a recovered answer's
  const said = String(text).replace(/\s+/g, " ").trim();
  const notice = NOTICES.find(({ says }) => says.test(said));
  if (!notice) return null;
  try {
    const to = `thread:${peer}`;
    const route = runtime.channel.routing.resolveAgentRoute({ cfg, channel: "todoist-comms", accountId, peer: { kind: "group", id: to } });
    const read = runtime.agent.session.getSessionEntryAsync({ sessionKey: route.sessionKey, agentId: route.agentId, readConsistency: "latest" });
    const entry = (await within(lookUpMs, read)) ?? {};
    const run = notice.run(entry);
    const items = run ? threadItems(queuePath, peer) : [];
    const item = run && claimedFor(items, run, route.accountId, to);
    if (item && (!notice.fits || notice.fits(entry, item, items))) return item;
    log(`can't tell which message openclaw's restart notice to thread:${peer} is about: sending it to the thread's usual audience`);
  } catch (err) {
    log(`can't tell which message openclaw's restart notice to thread:${peer} is about: sending it to the thread's usual audience: ${String(err)}`);
  }
  return null;
}

/** Registers the two hooks, and keeps openclaw's runtime for the notices. */
export function watchRecovery(api, { queuePath = () => statePaths().queue, lookUpMs = LOOK_UP_MS, log = (m) => console.warn(`[todoist-comms] ${m}`) } = {}) {
  runtime = api.runtime;
  // Recovery run id -> { peer, sessionKey, agentId }. Kept while the process runs: an answer can be several payloads, and
  // openclaw only starts such runs for the turns a restart cut off.
  const runs = new Map();

  /**
   * The item id of the message this run answers; null when no message of the thread started what was cut off, as when a
   * subagent reported to it. openclaw gives the first recovery the id the message's turn had (MessageSid, inbound.js), and
   * one that a further restart needs an id of its own, with the earlier ones in the session's entry.
   */
  async function answered(runId, { peer, sessionKey, agentId }) {
    const items = threadItems(queuePath(), peer);
    const own = named(items, runId);
    if (own) return own.id;
    const entry = await api.runtime.agent.session.getSessionEntryAsync({ sessionKey, ...(agentId ? { agentId } : {}) });
    const earlier = [...new Set((entry?.restartRecoveryRuns ?? []).map((run) => named(items, run.runId)?.id).filter(Boolean))];
    if (earlier.length === 1) return earlier[0];
    if (earlier.length > 1 || !entry || entry.restartRecoverySourceIngress === "channel") throw new Error("the session's entry doesn't say which message it is");
    return null;
  }

  api.on("before_message_write", ({ message }, ctx) => {
    if (message?.provenance?.sourceTool !== SOURCE_TOOL) return;
    const run = /^(.+):user$/.exec(message.idempotencyKey ?? "")?.[1];
    const peer = /:todoist-comms:group:thread:([0-9a-f]{32})$/.exec(ctx?.sessionKey ?? "")?.[1];
    if (run && peer) runs.set(run, { peer, sessionKey: ctx.sessionKey, agentId: ctx.agentId });
  });

  api.on("reply_payload_sending", async ({ payload, channel, runId }, ctx) => {
    const run = runs.get(runId);
    if (!run || channel !== "todoist-comms" || String(ctx?.conversationId).replace(/^todoist-comms:/, "") !== `thread:${run.peer}`) return;
    let id;
    try {
      id = await within(lookUpMs, answered(runId, run));
    } catch (err) {
      log(`can't tell which message the recovered answer to thread:${run.peer} is for, so it won't be sent: ${String(err)}`);
      id = ""; // names no item: the send refuses it
    }
    if (id === null) return;
    return { payload: { ...payload, replyToId: `${PREFIX}${id}` } };
  });
}
