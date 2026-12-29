// The answer openclaw's restart recovery sends to a thread tells whom the interrupted message's own answer would have told
// (comms-plugin-741). After a restart openclaw runs a cut-off turn again and sends its answer through the outbound adapter,
// which knows only the thread. Two of openclaw's hooks tie the two together: the first sees the recovery run's own input; the
// second sees that run's answer on its way out, finds the message it answers, and gives the answer
// `replyToId: "recovered:<item id>"`, which openclaw hands to sendText, also when it sends again later. No openclaw SDK import.
import { readFileSync } from "node:fs";
import { statePaths } from "./paths.js";

const PREFIX = "recovered:";
/** openclaw's name for its restart recovery, in the provenance of the input it runs. */
const SOURCE_TOOL = "main_session_restart_recovery";
/** openclaw gives the second hook 15 s, then sends the answer as it was: the look-up ends before that. */
const LOOK_UP_MS = 10_000;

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

/** Registers the two hooks. */
export function watchRecovery(api, { queuePath = () => statePaths().queue, lookUpMs = LOOK_UP_MS, log = (m) => console.warn(`[todoist-comms] ${m}`) } = {}) {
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
    // The opening post has no message id: its turn goes by the item's (monitor.js).
    const named = (id) => items.find((i) => (i.messageId ?? i.id) === String(id).replace(/-retry-\d+$/, ""));
    const own = named(runId);
    if (own) return own.id;
    const entry = await api.runtime.agent.session.getSessionEntryAsync({ sessionKey, ...(agentId ? { agentId } : {}) });
    const earlier = [...new Set((entry?.restartRecoveryRuns ?? []).map((run) => named(run.runId)?.id).filter(Boolean))];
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
