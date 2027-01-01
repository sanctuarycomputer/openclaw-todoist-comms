// State-machine orchestration. All effects are injected; nothing here touches
// the network or the SDK directly, so the whole delivery guarantee is testable.
import { contentMentionsBot, fastAckDecision, isEmptyMessage } from "./routing.js";
import { createRateLimiter, emitFailure, failureCause, stdoutSink } from "./failure-line.js";

export const BACKOFF_MS = [30_000, 120_000, 600_000, 3_600_000, 3_600_000];
export const MAX_ATTEMPTS = 6;
/**
 * How long a turn that ended with nothing, and that openclaw never claimed, waits for a stop before it is done. openclaw's
 * stop ends the running turns, with nothing, before it stops the channel; its limits on the steps between come to 12 s.
 */
export const UNCLAIMED_HOLD_MS = 60_000;
export const MAX_GLOBAL_TURNS = 3;
export const HIGH_WATER = 50;
export const HUNG_TURN_ALERT_MS = 30 * 60_000;
// Ops alerts about the inbox itself open with the report header (the Observe sensor skips its own output by it)
// and say in plain words what is affected and who is waiting (Stacksbot reader contract, 2026-09-29: the
// full-disk night posted 11 alerts of the old queue's, each a "… persist failed for conv-msg:… — stranded until restart" line,
// about old backlog nobody was waiting on).
export const ALERT_HEADER = "# Twist Inbox via [Stacksbot](https://app.notion.com/p/329131fea2c780718aa8f222b25c76e8)";
const ago = (ms) => {
  const m = Math.max(1, Math.round(ms / 60_000));
  return m < 90 ? `${m} min` : `${Math.round(m / 60)} hours`;
};
const names = (items) => {
  const ns = [...new Set(items.map((i) => i.senderName || "someone"))];
  return ns.length <= 3 ? ns.join(", ").replace(/, ([^,]*)$/, " and $1") : `${ns.slice(0, 3).join(", ")} and ${ns.length - 3} others`;
};
/** The inbox can't be saved: one alert per incident, naming who is actually waiting (or saying nobody is). */
export function storageAlertText(waiting) {
  const who = waiting.length
    ? `${names(waiting)} ${waiting.length === 1 && new Set(waiting.map((i) => i.senderName)).size === 1 ? "is" : "are"} waiting for a reply until it's fixed.`
    : "Nobody is waiting yet (only old messages it was setting aside were affected), but new messages will stall until it's fixed.";
  return `${ALERT_HEADER}\nNeeds Hugh: the bot can't save its Twist inbox (the disk may be full). ${who}`;
}
export const INCIDENT_REPEAT_MS = 6 * 3600_000;
/** An incident alert's identity: header + first sentence, numbers masked ("247 messages" ≡ "251 messages"). */
export const incidentKey = (text) => {
  const [head, body = ""] = String(text ?? "").split("\n");
  return `${head}\n${(body.split(/(?<=\.)\s/)[0] ?? "").replace(/\d+/g, "#")}`;
};
/**
 * Did the bot already post this incident alert in the last INCIDENT_REPEAT_MS? `comments` are the target thread's
 * recent comments. The in-process flags reset on every restart (the high-water alert posted 6 times in an hour
 * on 2026-09-29, once per restart), so the thread itself is the memory. Only header-carrying incident alerts dedupe.
 */
export function isRepeatIncident(comments, text, { botUserId, nowMs, windowMs = INCIDENT_REPEAT_MS } = {}) {
  if (!String(text ?? "").startsWith(ALERT_HEADER)) return false;
  const key = incidentKey(text);
  return (comments ?? []).some((c) => String(c.creator) === String(botUserId) && nowMs - Number(c.posted_ts) * 1000 < windowMs && incidentKey(c.content) === key);
}
/**
 * Too many messages waiting for a reply: one alert per incident, with the oldest, and what to do (Stacksbot
 * alerts-thread diet, 2026-09-30: every post in the ops thread says who acts and how).
 */
export function backlogAlertText(waiting, nowMs) {
  const oldest = [...waiting].sort((a, b) => (a.postedTs ?? 0) - (b.postedTs ?? 0))[0];
  return `${ALERT_HEADER}\nNeeds Hugh: the bot has stopped keeping up with Twist: ${waiting.length} messages are waiting for a reply (more than ${HIGH_WATER}). The oldest is from ${oldest?.senderName || "someone"}, waiting ${ago(nowMs - (oldest?.postedTs ?? 0) * 1000)}. If it hasn't drained in 30 minutes, restart the service on Render.`;
}

/**
 * A message that will never be answered (retries exhausted): one alert per message. `told`: whether the in-place apology
 * landed (comms-plugin-576), so the alert says the sender knows only when they do.
 */
export function deadLetterAlertText(item, attempts, errText, { told = true } = {}) {
  const error = String(errText ?? "").replace(/\s+/g, " ").slice(0, 240);
  const knows = told ? " (they were told it's flagged)" : " (telling them failed: nobody has told them)";
  return `${ALERT_HEADER}\nNeeds Hugh: the bot couldn't answer ${item?.senderName || "someone"}'s message after ${attempts} tries and has given up on it${knows}. Error: ${error}`;
}

/** One reply has been running too long: the bot may be stuck. One alert per incident. */
export function hungTurnAlertText(minutes) {
  return `${ALERT_HEADER}\nNeeds Hugh: a reply has been running for over ${minutes} minutes, so the bot may be stuck. If it hasn't finished in another 30 minutes, restart the service on Render.`;
}
// Replay horizon: an item older than this WHEN IT IS CLAIMED is never answered, only
// recorded as skipped:stale. Forward pagination means a lagging cursor (or a long outage)
// now drains its entire gap instead of silently truncating it — correct for delivery, but
// without a horizon it would also mean publicly answering day-old mentions after a deploy.
// Distinct from firstSightBacklog (the 2h grace applied once, when a thread/conversation is
// first seen): this guard applies at every encounter, however the item got queued.
export const REPLAY_HORIZON_MS = 24 * 3600 * 1000;

/**
 * openclaw ended the turn and nothing of it reached the person (comms-plugin-694). openclaw remembers the id of every
 * turn it has ended and refuses that id again, so the next try must go under a new one (`retry` in runTurn's options).
 * Only this error earns a new id. After any other one openclaw may still hold the turn, and finish it after a boot;
 * a second id would then get the person two answers.
 */
export class NoAnswerError extends Error {}

// Permanent = the message/target is gone; retrying can never help. Generic 400s (bad
// request) are NOT included — they may be transient (rate-limit-shaped, malformed by a
// retry-able upstream hiccup, etc.) and should ride the backoff ladder like anything else.
export function isPermanentError(err) {
  const status = err?.status ?? err?.statusCode;
  if (status === 404 || status === 410) return true;
  return /not found|does not exist|deleted/i.test(String(err?.message ?? ""));
}

/**
 * The part of the policy that needs NO async work and NO peer classification:
 * backlog, past the replay horizon, or a thread item with no @mention. Returns the skip
 * reason, or null when the item needs the full (awaited) verdict.
 *
 * Split out so tick() can drain condemned items INLINE, without paying a peer slot and a
 * turn budget slot each. Per-peer serialization means one claimed item blocks its peer for
 * the whole tick, so a cold thread carrying 15 unanswerable comments used to take 15 ticks
 * to walk past them — and the @mention behind them waited every one of those ticks. These
 * checks are exactly the ones that can be decided from the item alone.
 *
 * Conversation items are deliberately NOT decided here beyond backlog/stale/empty: the mention
 * requirement depends on whether the conversation is a 1:1 DM (open) or a group DM
 * (mention-only), and that is an awaited lookup.
 *
 * `bot-sender` comes first: the producer already drops bot posts, so this only catches what
 * was queued before it did (or by a producer without the guard). `muted` is the same for a
 * peer in the mute list (mutes.js): items queued before the mute landed.
 *
 * `empty` comes last: a message with no text and no file (routing.js isEmptyMessage) has nothing to answer, so it is
 * set aside with no turn and no ✅, after every reason that would have set it aside anyway.
 */
export function syncSkipReason(item, nowMs, botUserId, isBotSender = () => false, isMuted = () => false, threadNeedsMention = () => true) {
  if (isBotSender(item)) return "bot-sender";
  if (isMuted(item)) return "muted";
  if (item.firstSightBacklog) return "backlog";
  // postedTs is in seconds.
  if (nowMs - (item.postedTs ?? 0) * 1000 > REPLAY_HORIZON_MS) return "stale";
  // A thread's channel may not require the mention (comms-plugin-555: requireMention false); anything else not a DM does.
  if (item.kind !== "conv" && threadNeedsMention(item) && !contentMentionsBot(item.content, botUserId)) return "no-mention";
  if (isEmptyMessage(item)) return "empty";
  return null;
}

/**
 * @param {object} deps
 * @param {Map<string, {id:string, startedAt:number, hungAlerted:boolean}>} [deps.inFlight]
 *   peerId -> live turn. Injectable because per-peer exclusion and MAX_GLOBAL_TURNS must
 *   hold across CONSUMER INSTANCES, not just within one: an in-process channel restart
 *   builds a new consumer over the same queue file while the outgoing instance's settle()
 *   calls are still running. Sharing the store alone is not enough — a claimed item is
 *   `processing` in the store, but OTHER queued items on that same peer would still look
 *   claimable to a consumer whose own inFlight map is empty. Defaults to a private Map.
 * @param {(item: object) => boolean} [deps.isMuted] the item's peer is in the mute list
 * @param {ReturnType<typeof import("./loop-breaker.js").createLoopBreaker>} [deps.loopBreaker]
 *   Asked once per turn, right before it is dispatched; `false` means this turn tripped it and
 *   the peer is now muted, so the item is skipped as `muted` instead. Omitted = no breaker.
 * @param {(line: string) => unknown} [deps.failureSink] where the failure lines go (failure-line.js); stdout by default
 *   (contract failure-line §5; comms-channel 1.1 §11).
 * @param {ReturnType<typeof createRateLimiter>} [deps.failureLimiter] rate-limits the retry lines; a fresh one by default.
 */
export function createConsumer({ queue, botUserId, now, log, classifyPeer, admission, runTurn, probe, react, alert, replyInPlace, inFlight = new Map(), stopSignal, unclaimedHoldMs = UNCLAIMED_HOLD_MS, isBotSender = () => false, isMuted = () => false, threadNeedsMention = () => true, loopBreaker, failureSink = stdoutSink, failureLimiter = createRateLimiter() }) {
  const settlePromises = new Set(); // test-only visibility into in-flight settle() work; see idle()
  let highWaterAlerted = false;
  let storageAlerted = false; // one storage alert per process; monitor's alert() dedupes across restarts

  // One failure line (contract docs/contracts/failure-line.md): fixed fields only, never an id, a name or error text
  // (`cause` is the closed class failureCause reads from it). Best effort: a broken sink or limiter changes nothing.
  // Only the retry lines pass the limiter; alert lines are never limited (contract §7).
  const emitLine = (fields, limiter) => {
    try {
      emitFailure({ kind: "inbox", ...fields }, { sink: failureSink, now, limiter });
    } catch {
      // emitFailure never throws; nothing to do if it ever did
    }
  };

  /** Queued items someone is actually waiting on: not backlog, stale, unmentioned or empty (those are only set aside). */
  const waitingItems = () => queue.itemsInState("queued").filter((i) => !syncSkipReason(i, now(), botUserId, isBotSender, isMuted, threadNeedsMention));

  /**
   * A turn that ended with nothing and no claim: a stop's cut-off, or silent on purpose (a command openclaw refuses). Only
   * the stop that follows tells them apart. It runs outside the turn's slot, so nobody waits for it. Cut off, the message
   * goes back in the queue under its own id, due at once: boot recovery alone would not do, as it runs once per process
   * and a channel can restart in one. If the process dies first the row is still "processing", for boot recovery.
   */
  async function finishUnclaimed(item) {
    if (stopSignal && !stopSignal.aborted) {
      await new Promise((resolve) => {
        const stop = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => { stopSignal.removeEventListener("abort", stop); resolve(); }, unclaimedHoldMs);
        timer.unref?.();
        stopSignal.addEventListener("abort", stop, { once: true });
      });
    }
    try {
      if (stopSignal?.aborted) {
        await queue.transition(item.id, { state: "queued", nextAttemptAt: 0 }, now());
        log(`turn for ${item.id} (${item.peerId}) was cut off by a stop before openclaw had claimed it -> requeued`);
        return;
      }
      await safeReact(item, "remove", "⏳");
      await safeReact(item, "add", "✅");
      await queue.transition(item.id, { state: "done" }, now());
    } catch (err) {
      log(`recording ${item.id} (${item.peerId}) failed, leaving in "processing" for boot recovery: ${String(err)}`);
    }
  }

  async function storageFailed(err, item) {
    log(`queue persist failed${item ? ` for ${item.id}` : ""}: ${String(err)}`);
    if (storageAlerted) return;
    storageAlerted = true;
    const at = now();
    const waiting = waitingItems();
    if (item && !syncSkipReason(item, now(), botUserId, isBotSender, isMuted, threadNeedsMention) && !waiting.some((w) => w.id === item.id)) waiting.push(item);
    const alerted = (await safeAlert(storageAlertText(waiting))) !== false;
    emitLine({ source: "comms-inbox-storage", what: "storage", class: "storage", cause: failureCause(String(err)), alerted, at });
  }
  let ticking = false; // reentrancy guard: tick() must never run two claim passes concurrently

  // Best-effort reaction: never let a reaction failure (network blip, sync throw from a
  // misbehaving injected `react`, etc.) block the transition/reply/alert that must follow it.
  async function safeReact(item, verb, emoji, signal) {
    try {
      await react(item, verb, emoji, ...(signal === undefined ? [] : [signal]));
    } catch (err) {
      log(`reaction ${verb}:${emoji} failed for ${item.id}: ${String(err)}`);
    }
  }

  // Same contract as safeReact, for the ops alert: a failing alert channel must never
  // escape settle() (tick() fires it and forgets). Returns the alert's result, and true when it threw: an alert
  // that was tried and failed still counts as alerted (failure-line contract §8); only `false` means held back.
  async function safeAlert(text) {
    try {
      return await alert(text);
    } catch (err) {
      log(`alert delivery failed: ${String(err)}`);
      return true;
    }
  }

  // Defense in depth: tick() already drains anything syncSkipReason condemns, but this path
  // must stand alone — it is what boot-recovered and requeued items come back through, and
  // the sync checks are cheap. They run BEFORE the (network-hitting) peer classification and
  // the mention test: a backlog or stale item costs nothing to drop.
  async function policyVerdict(item) {
    const sync = syncSkipReason(item, now(), botUserId, isBotSender, isMuted, threadNeedsMention);
    if (sync) return { skip: sync };
    const kind = item.kind === "conv" ? await classifyPeer(item) : "thread";
    const needsMention = kind === "thread" ? threadNeedsMention(item) : kind !== "dm"; // a group DM keeps today's rule
    if (needsMention && !contentMentionsBot(item.content, botUserId)) return { skip: "no-mention", kind };
    const adm = await admission(item);
    if (!adm.admit) return { skip: `admission:${adm.admission}`, kind, detail: adm.detail };
    return { commandAuthorized: adm.commandAuthorized, kind };
  }

  /**
   * Is this item plausibly already wearing an ingestion-time ⏳? Mirrors the producer's
   * fast-ack rule (any @mention, or any message in a 1:1 DM; never backlog). A skip is the
   * one terminal outcome with no reaction step of its own, so without this a mention that is
   * acked at ingestion and then DENIED (or skipped as stale) would wear "seen, working on
   * it" forever.
   *
   * `kind` (dm vs groupdm) is only known once the peer has been classified, and NO sync-skip
   * path classifies — so an unknown kind on a conversation item is treated as possibly-acked.
   * That deliberately fails toward removing: a 1:1 DM message needs no mention to be acked,
   * so without this a plain DM message skipped as stale keeps its ⏳ forever. The cost of
   * guessing wrong (a group DM item that was never acked) is one swallowed API call.
   *
   * @param {string} [kind] "dm" | "groupdm" | "thread", when the peer has been classified
   */
  const wasFastAcked = (item, kind) => {
    // Re-run the producer's own rule AS OF INGESTION — `enqueuedAt`, not now(). That is the
    // moment the ack decision was made, and it matters: an item that was already past the
    // replay horizon when it arrived was never acked, so after a long outage a mass `stale`
    // drain issues zero futile reaction calls instead of one per item.
    // An item queued before comms-plugin-507 has no attachmentCount. It was acked under the old rule, which never
    // looked at emptiness, so the rule is asked about it as it saw it then: a count of 1 makes isEmptyMessage false,
    // and backlog, the horizon and the peer kind decide as they did. For an item with text this changes nothing.
    const asQueued = item.attachmentCount === undefined ? { ...item, attachmentCount: 1 } : item;
    const decision = fastAckDecision(asQueued, {
      botUserId,
      nowMs: item.enqueuedAt ?? now(),
      replayHorizonMs: REPLAY_HORIZON_MS,
    });
    if (decision !== "peer-kind") return decision === "ack";
    return kind === undefined || kind === "dm";
  };

  /**
   * Terminal failure: the item will never be tried again. Loud on purpose — ❌ reaction,
   * an in-place apology to the sender, and an ops alert. Shared by the retries-exhausted
   * branch of settle() and the poison-orphan branch of recoverOrphans().
   */
  async function deadLetter(item, errText, attempts, signal) {
    const at = now();
    await safeReact(item, "add", "❌", signal);
    await queue.transition(item.id, { state: "failed", lastError: errText }, now());
    const told = await replyInPlace(item, "I hit an error answering this and have exhausted retries — it's been flagged for review.").then(() => true, () => false);
    const alerted = await alert(deadLetterAlertText(item, attempts, errText, { told })).then((r) => r !== false, () => true);
    emitLine({ source: "comms-inbox-dead-letter", what: "dead-letter", class: "dead-letter", cause: failureCause(errText), alerted, at });
  }

  // Bookkeeping ON TOP OF an already-failed turn: classify the error and record the verdict
  // (gone / dead-letter / retry with backoff). May throw — settle() contains it.
  async function recordFailure(item, err) {
    // A turn that must not be retried says why: nobody to tell (comms-plugin-576), or a closed thread (641). Settled at once.
    if (typeof err?.skipReason === "string" && err.skipReason) {
      log(`skip ${item.id} (${item.peerId}): ${err.skipReason}`);
      await safeReact(item, "remove", "⏳");
      await queue.transition(item.id, { state: "skipped", reason: err.skipReason }, now());
      return;
    }
    if (isPermanentError(err)) {
      await safeReact(item, "remove", "⏳"); // terminal: nothing is coming, don't leave it pending
      await queue.transition(item.id, { state: "skipped", reason: "gone", lastError: String(err) }, now());
      return;
    }
    const attempts = queue.get(item.id)?.attempts ?? item.attempts;
    if (attempts >= MAX_ATTEMPTS) {
      await safeReact(item, "remove", "⏳"); // terminal: deadLetter replaces it with ❌
      await deadLetter(item, String(err), attempts);
      return;
    }
    // RETRYABLE: the ⏳ deliberately STAYS. The item is still going to be answered — the
    // next attempt is up to an hour out, and clearing the marker in the meantime tells the
    // human "nothing is happening here" for the whole gap, then flickers it back. The
    // reaction is idempotent, so the retry's claim-time add is a no-op.
    const delay = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
    log(`turn failed for ${item.id} (attempt ${attempts}), retrying in ${delay}ms: ${String(err)}`);
    emitLine({ source: "comms-inbox-retry", what: "consumer", class: "retry", cause: failureCause(String(err)), alerted: false, attempt: attempts, at: now() }, failureLimiter);
    // Kept in the row: a boot before the next try must not send the old id again. `after` and `to` say when this try
    // ran: the place's last index as it started, and the time it ended.
    const noAnswer = err instanceof NoAnswerError ? { noAnswer: { tries: (item.noAnswer?.tries ?? 0) + 1, after: queue.get(item.id).turnStart?.objIndex, to: now() } } : {};
    await queue.transition(item.id, { state: "queued", nextAttemptAt: now() + delay, lastError: String(err), ...noAnswer }, now());
  }

  /**
   * Did the bot post here while the last try ran, though openclaw gave no answer? The agent can post with a script, and a
   * post Comms never confirmed can still have landed; asking again would answer the person twice. Only that try's own
   * time counts: a later post answers a later message, or is a report or an alert that a script sends to the same DM.
   * Comms dates posts in whole seconds, so a later turn's answer can carry the second this try ended in: a post above
   * the index a later turn started from is that turn's.
   */
  async function lastTryPosted(item) {
    if (!item.noAnswer) return false;
    try {
      const { after, to } = item.noAnswer;
      const later = queue.itemsOfPeer(item.peerId).filter((i) => i.id !== item.id && i.turnStart?.claimedAt >= to).map((i) => i.turnStart.objIndex);
      return await probe(item, { after, upTo: Math.min(...later), until: to });
    } catch (err) {
      log(`probe failed for ${item.id}: ${String(err)}`);
      return false;
    }
  }

  async function settle(item) {
    try {
      let answered;
      try {
        const verdict = await policyVerdict(item);
        if (!verdict.skip && (await lastTryPosted(item))) {
          log(`${item.id} (${item.peerId}): the last try had posted, not asking again`);
          await safeReact(item, "remove", "⏳");
          await safeReact(item, "add", "✅");
          await queue.transition(item.id, { state: "done" }, now());
          return;
        }
        // The breaker counts turns about to run, so it is asked only once every other policy
        // has said yes. A trip mutes the peer and this item becomes its first `muted` skip.
        if (!verdict.skip && loopBreaker && !(await loopBreaker.admit(item, { kind: verdict.kind }))) verdict.skip = "muted";
        if (verdict.skip) {
          // Every silently-dropped message is a support ticket waiting to happen: log the
          // reason (backlog / no-mention / admission:<verdict>) for ALL skips, not just denials.
          log(`skip ${item.id} (${item.peerId}): ${verdict.skip}${verdict.detail ? ` (${verdict.detail})` : ""}`);
          // attempts counts this claim: above 1, an earlier claim may have put the ⏳ on, whatever the ingestion rule says.
          if (item.attempts > 1 || wasFastAcked(item, verdict.kind)) await safeReact(item, "remove", "⏳");
          await queue.transition(item.id, { state: "skipped", reason: verdict.skip }, now());
          return;
        }
        await safeReact(item, "add", "⏳");
        answered = await runTurn(item, { commandAuthorized: verdict.commandAuthorized, retry: item.noAnswer?.tries ?? 0 });
      } catch (err) {
        // None of this may throw out of settle(): settle() is fired-and-forgotten by tick(),
        // so an escaping rejection would become an unhandled rejection and (Node >=20) kill
        // the process. If persisting the verdict fails (e.g. disk full), log and leave the
        // item "processing" — boot recovery (recoverOrphans) picks it up on restart.
        try {
          await recordFailure(item, err);
        } catch (bookkeepingErr) {
          log(`settle bookkeeping failed for ${item.id} (${item.peerId}), leaving in "processing" for boot recovery: ${String(bookkeepingErr)}`);
        }
        return;
      }
      if (answered?.unclaimed) {
        const held = finishUnclaimed(item).finally(() => settlePromises.delete(held));
        settlePromises.add(held);
        return;
      }
      // THE TURN SUCCEEDED — the reply is already in Comms. Everything from here is
      // record-keeping, and it is deliberately NOT covered by the retry path above: if
      // marking the item done fails (disk full, etc.), requeueing it would re-run the turn
      // and post a SECOND reply. Leave it "processing" instead; boot recovery probes Comms,
      // finds our reply, and settles it as done without re-dispatching.
      try {
        await safeReact(item, "remove", "⏳");
        await safeReact(item, "add", "✅");
        // A turn may say how it ended when that isn't simply "answered" (a thread's "not-told", comms-plugin-641).
        const reason = answered?.reason;
        await queue.transition(item.id, { state: "done", ...(reason ? { reason } : {}) }, now());
      } catch (err) {
        log(`turn for ${item.id} (${item.peerId}) succeeded but recording it failed — leaving in "processing" for boot recovery (NOT retrying: the reply already went out): ${String(err)}`);
        await safeAlert(`Comms queue: item ${item.id} (${item.peerId}) answered but could not be recorded done: ${String(err).slice(0, 300)}`);
      }
    } finally {
      inFlight.delete(item.peerId);
    }
  }

  /**
   * PRE-PASS, run before any claiming: settle every queued item the sync-cheap policy
   * already condemns.
   *
   * Deliberately outside the claim loop, and therefore outside BOTH of its gates. The claim
   * loop can only look at items `selectClaimable` will hand it, which excludes busy peers and
   * returns nothing at all once the global turn budget is spent — precisely the conditions
   * this drain exists for. Under 3 in-flight turns, or behind a claimed mention on the same
   * peer, a claim-loop drain would settle nothing while a cold thread's history piled up.
   *
   * Dropping those gates is safe because a skip is not a turn: it touches no session, posts
   * nothing, and runs no agent. Per-peer serialization protects a peer's conversational
   * ordering and the global cap protects the box — a terminal transition threatens neither.
   * The one gate that IS kept is `nextAttemptAt`: an item waiting out its backoff is not yet
   * due, and short-circuiting its ladder here would change retry semantics.
   */
  async function drainSyncSkippable() {
    let botSkips = 0;
    const mutedSkips = new Map(); // peerId -> count
    for (const item of queue.itemsInState("queued")) {
      if (item.nextAttemptAt > now()) continue;
      const reason = syncSkipReason(item, now(), botUserId, isBotSender, isMuted, threadNeedsMention);
      if (!reason) continue;
      // Bot items can be queued by the thousand (a bot loop), so they get one summary line
      // and no ⏳ cleanup: nobody is watching a bot's message, and a reaction call per item
      // is exactly the burst a rate limiter punishes.
      // A muted peer was muted for flooding, so its items are summarized the same way.
      const quiet = reason === "bot-sender" || reason === "muted";
      if (reason === "bot-sender") botSkips++;
      else if (reason === "muted") mutedSkips.set(item.peerId, (mutedSkips.get(item.peerId) ?? 0) + 1);
      else log(`skip ${item.id} (${item.peerId}): ${reason}`);
      // A stale item may be wearing an ingestion ⏳ (backlog is never acked, and an
      // unmentioned thread item was never ack-worthy) — clear it so it doesn't leak.
      // An item claimed before may wear the ⏳ its claim added (555 U3), so it is cleared whatever the reason, a mute
      // included: those are at most the turns that ran, never a flood.
      if (item.attempts > 0 || (!quiet && wasFastAcked(item))) await safeReact(item, "remove", "⏳");
      try {
        await queue.transition(item.id, { state: "skipped", reason }, now());
      } catch (err) {
        // The item is still `queued`, so the next pass would hand it straight back. Bail out
        // like a failed claim rather than hammering a store that can't persist this tick. The item itself was
        // being set aside (nobody is waiting on it): the alert is about the STORE, once, not about this item.
        await storageFailed(err, null);
        return false;
      }
    }
    if (botSkips) log(`skipped ${botSkips} queued item(s) from bots: bots are never answered`);
    for (const [peerId, n] of mutedSkips) log(`skipped ${n} queued item(s) in muted ${peerId}`);
    return true;
  }

  return {
    inFlightCount: () => inFlight.size,
    // Test-only: await all settle() work currently tracked. NOT for production use —
    // if a claimed item's runTurn never resolves (e.g. hung upstream call), this hangs
    // forever. tick()'s own claim loop never awaits this.
    async idle() { await Promise.allSettled([...settlePromises]); },
    // Boot-only: sweeps items stuck in "processing" from a previous process's crash. Must
    // never run while tick()/settle() has turns in flight — it would race the same items'
    // reactions and transitions against the live consumer loop.
    async recoverOrphans() {
      for (const item of queue.itemsInState("processing")) {
        const answered = await probe(item).catch((err) => { log(`probe failed for ${item.id}: ${String(err)}`); return false; });
        // The original claim added ⏳; that reaction cycle never completed normally, so
        // clear it here regardless of outcome (otherwise it leaks forever on the done
        // branch, or gets double-added when the requeued item is retried). With no signal (null): recovery runs once per
        // process, so a stop must not leave the ⏳ on a message it found answered.
        await safeReact(item, "remove", "⏳", null);
        if (answered) {
          await safeReact(item, "add", "✅", null);
          await queue.transition(item.id, { state: "done" }, now());
          log(`boot recovery: ${item.id} -> done (reply found)`);
          continue;
        }
        // Poison message: this item has burned every attempt and the process died mid-turn
        // again. Requeueing it unconditionally would re-claim it on every boot forever — a
        // crash loop that also blocks its peer. Dead-letter it like any other exhausted item.
        if ((item.attempts ?? 0) >= MAX_ATTEMPTS) {
          log(`boot recovery: ${item.id} -> dead-lettered (poison: ${item.attempts} attempts, process died mid-turn)`);
          await deadLetter(item, `orphaned mid-turn after ${item.attempts} attempts (process died during the turn)`, item.attempts, null);
          continue;
        }
        await queue.transition(item.id, { state: "queued", nextAttemptAt: 0 }, now());
        log(`boot recovery: ${item.id} -> requeued`);
      }
    },
    async tick() {
      if (ticking) return; // a concurrent tick() call is a no-op, not a second claim pass
      ticking = true;
      try {
        // Depth counts only messages someone is waiting on: 247 queued backlog items on 2026-09-29 were old
        // messages the drain could not set aside (the disk was full), not a wedged consumer.
        const waiting = waitingItems();
        if (!highWaterAlerted && waiting.length > HIGH_WATER) {
          highWaterAlerted = true;
          const at = now();
          const alerted = (await safeAlert(backlogAlertText(waiting, at))) !== false;
          emitLine({ source: "comms-inbox-backlog", what: "backlog", class: "backlog", cause: "none", alerted, at });
        }
        for (const [peerId, f] of inFlight) {
          if (!f.hungAlerted && now() - f.startedAt > HUNG_TURN_ALERT_MS) {
            f.hungAlerted = true;
            const at = now();
            log(`turn for ${f.id} (${peerId}) running > ${HUNG_TURN_ALERT_MS / 60000}min`);
            const alerted = await alert(hungTurnAlertText(HUNG_TURN_ALERT_MS / 60000)).then((r) => r !== false, () => true);
            emitLine({ source: "comms-inbox-hung-turn", what: "watchdog", class: "hung-turn", cause: "none", alerted, at });
          }
        }
        // Drain first, claim second: the whole point is that an unanswerable backlog never
        // stands between a mention and its turn, so the mention is claimable in THIS tick.
        // A store that can't persist a skip can't persist a claim either: don't claim this tick. (On 2026-09-29
        // the drain bailed and the claim loop then picked up the very backlog it had failed to set aside.)
        if (!(await drainSyncSkippable())) return;
        const passed = new Set();
        while (true) {
          const item = queue.selectClaimable(now(), new Set([...inFlight.keys(), ...passed]), MAX_GLOBAL_TURNS - inFlight.size);
          if (!item) break;
          // Never claim what the drain would set aside (it can reappear here if it became skippable mid-tick).
          if (syncSkipReason(item, now(), botUserId, isBotSender, isMuted, threadNeedsMention)) { passed.add(item.peerId); continue; }
          // Reserve the peer slot BEFORE the (awaited) claim persist, so a claim that's slow
          // to persist can't let another loop iteration double-claim the same peer.
          inFlight.set(item.peerId, { id: item.id, startedAt: now(), hungAlerted: false });
          let claimed;
          try {
            claimed = await queue.transition(item.id, { state: "processing", claimedAt: now(), begunAt: item.begunAt ?? now(), attempts: item.attempts + 1 });
          } catch (err) {
            inFlight.delete(item.peerId);
            await storageFailed(err, item);
            break; // don't keep hammering a store that's failing to persist this tick
          }
          const p = settle(claimed)
            .catch((err) => log(`settle crashed unexpectedly for ${claimed.id}: ${String(err)}`)) // belt-and-suspenders: settle() shouldn't reject, but tick() never awaits it, so guard anyway
            .finally(() => settlePromises.delete(p));
          settlePromises.add(p);
        }
      } finally {
        ticking = false;
      }
    },
  };
}
