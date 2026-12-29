// The answer openclaw's restart recovery sends to a thread tells whom the interrupted message's own answer would have told
// (comms-plugin-741). After a restart openclaw runs a cut-off turn again and sends its answer through the outbound adapter,
// which knows only the thread. Two of openclaw's hooks tie the two together: the first sees the recovery run's own input,
// where the message it answers is looked up in the queue; the second sees that run's answer on its way out, and gives it
// `replyToId: "recovered:<item id>"`, which openclaw hands to sendText, also when it sends again later. No openclaw SDK import.
import { readFileSync } from "node:fs";
import { statePaths } from "./paths.js";

const PREFIX = "recovered:";
/** openclaw's name for its restart recovery, in the provenance of the input it runs. */
const SOURCE_TOOL = "main_session_restart_recovery";
/** Runs remembered at most: a run's entry has no end of its own, since its answer can be several payloads. */
const RUNS_KEPT = 100;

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

/** Registers the two hooks. */
export function watchRecovery(api, { queuePath = () => statePaths().queue, log = (m) => console.warn(`[todoist-comms] ${m}`) } = {}) {
  const runs = new Map(); // recovery run id -> { to, replyToId }

  // The message a recovery run answers is the thread's last one whose turn had begun when the run starts: a thread has one
  // turn at a time, and a later message's turn may begin before the answer goes out.
  api.on("before_message_write", ({ message }, ctx) => {
    if (message?.provenance?.sourceTool !== SOURCE_TOOL) return;
    const run = /^(.+):user$/.exec(message.idempotencyKey ?? "")?.[1];
    const peer = /:todoist-comms:group:thread:([0-9a-f]{32})$/.exec(ctx?.sessionKey ?? "")?.[1];
    if (!run || !peer || runs.has(run)) return;
    let id = ""; // names no item, so the answer is refused rather than sent to more people
    try {
      const begun = threadItems(queuePath(), peer).filter((i) => Number.isFinite(i.turnStart?.claimedAt));
      if (begun.length === 0) return; // no message was being answered: the thread's usual audience
      id = begun.reduce((a, b) => (b.turnStart.claimedAt > a.turnStart.claimedAt ? b : a)).id;
    } catch (err) {
      log(`the queue can't be read, so the recovered answer to thread:${peer} won't be sent: ${String(err)}`);
    }
    runs.set(run, { to: `thread:${peer}`, replyToId: `${PREFIX}${id}` });
    if (runs.size > RUNS_KEPT) runs.delete(runs.keys().next().value);
  });

  api.on("reply_payload_sending", ({ payload, channel, runId }, ctx) => {
    const run = runs.get(runId);
    if (!run || channel !== "todoist-comms" || String(ctx?.conversationId).replace(/^todoist-comms:/, "") !== run.to) return;
    return { payload: { ...payload, replyToId: run.replyToId } };
  });
}
