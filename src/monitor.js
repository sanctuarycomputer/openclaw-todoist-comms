// Poll-based monitor. Thin wiring layer over the durable ingestion pipeline:
//
//   producer.pollOnce()  → sweeps the unread DMs and ENQUEUES everything new (transport only)
//   consumer.tick()      → claims queued items, applies policy, runs the agent turn
//   producer.pollThreads() → sweeps the unread channel threads under THREAD_PHASE_MS, when groupPolicy lets them in;
//                            started after the tick, never waited for
//   queue.prune(now)     → tombstones long-finished items
//
// The old at-most-once path (cursor advanced before dispatch, fire-and-forget
// dispatch, no retry) lived here and lost messages six different ways. It is gone:
// the cursor is now only a refetch bound, and the queue file is the delivery record.
// This module owns nothing but the effects the consumer needs (config, SDK): all decision logic lives in
// producer.js / consumer.js / routing.js, and every post and reaction in posters.js.
import { createCommsClient } from "../comms-api/client.js";
import { fromPeer } from "../comms-api/ids.js";
import { groupAdmits, groupPolicyOf, resolveCommsAccount, resolveRequireMention } from "./config.js";
import { contentMentionsBot, routingPeer, buildTranscript, turnDeliveryVerdict, fastAckDecision } from "./routing.js";
import { admissionVerdict, handleCommsInbound } from "./inbound.js";
import { createQueueStore } from "./queue.js";
import { createProducer, createThreadState, LIST_LOG_MS } from "./producer.js";
import { answerableTo, botIdOf, createDms, ownersOf, postableTo, startNotes } from "./dms.js";
import { createDmReports } from "./dm-reports.js";
import { createOwnPosts } from "./own-posts.js";
import { createPosters } from "./posters.js";
import { assertThreadOpen } from "./post.js";
import { mergeDropped } from "./untold.js";
import { readCommentsForward, readNewest } from "./pages.js";
import { createBotSenders } from "./bot-senders.js";
import { domainsOf, threadDomainsOf, whyNot } from "./access.js";
import { createMuteList, muteFilePath } from "./mutes.js";
import { createLoopBreaker } from "./loop-breaker.js";
import { createConsumer, NoAnswerError, REPLAY_HORIZON_MS } from "./consumer.js";
import { CYCLE_DEADLINE_MS, composeCycleSignal } from "./cycle.js";
import { getCommsRuntime } from "./runtime.js";

// On first sight of a DM, items posted within this window before boot still
// count as "fresh" (answerable) — covers a message sent while the bot was down for a
// deploy/restart/short outage. Older items are enqueued but marked firstSightBacklog and
// skipped by the consumer. Sized to span a realistic outage (not just a deploy): a
// 10-minute window silently swallowed messages that landed during longer downtime.
const FIRST_SIGHT_GRACE_MS = 2 * 60 * 60 * 1000;

/**
 * The thread phase's budget (comms-plugin-555, spec Design 1): threads are swept after the DM tick, under a signal of
 * their own and off the cycle chain (comms-plugin-626), so a failing or hanging thread call never delays a DM answer,
 * this cycle's or the next's. One thread call can take 87 s on the client's ladder; the budget bounds the phase.
 */
export const THREAD_PHASE_MS = 45_000;
/** How long a phase may take to end once its signal has fired, before the next cycle may start another. */
export const THREAD_PHASE_GRACE_MS = 5_000;
/** Comments read before a thread comment for its turn's transcript (buildTranscript keeps the last 15). */
const THREAD_CONTEXT_ROWS = 15;

/**
 * Per-process, per-queue-file ingestion state: one store, one in-flight map, one boot
 * recovery. Keyed by queue path because that is what identifies the durable queue.
 *
 * OpenCLAW hot-reload (`channels.todoist-comms` → restart-channel:todoist-comms) calls stopChannel() then
 * startChannel() in the SAME process, and stop() does not drain in-flight settle() work.
 * So an outgoing monitor's turns keep running against the queue while the incoming monitor
 * builds a fresh producer and consumer. Three things must therefore outlive a restart:
 *
 *   - `store` — STATE VISIBILITY + single-writer. Two stores over one file would keep two
 *     independent in-memory snapshots and clobber each other's writes; one store means the
 *     outgoing settle()'s verdict (done / retry / failed) lands where the incoming consumer
 *     reads it, and `writeChain` still serializes every persist.
 *   - `inFlight` — CONCURRENCY ACCOUNTING. This is the one the store cannot cover: a live
 *     turn's own item is `processing` (so selectClaimable skips it), but OTHER queued items
 *     on that same peer still look claimable to a consumer with an empty in-flight map.
 *     Sharing it keeps per-peer exclusion AND MAX_GLOBAL_TURNS process-wide, instead of
 *     letting a restart run two turns in one conversation and 2× the global cap.
 *   - `recovery` — recoverOrphans() must run ONCE per process. Re-running it on a restart
 *     would probe items a live turn is mid-way through and requeue them: duplicate turn,
 *     double reply. Genuine orphans come only from a process crash, which by definition
 *     drops this Map, so the next process does recover them.
 */
const QUEUE_STORES = new Map(); // queuePath -> { store, ready, recovery, inFlight, log }

function acquireQueueStore(queuePath, log, now) {
  let entry = QUEUE_STORES.get(queuePath);
  if (entry) {
    entry.log = log; // a restart brings a fresh logger; the store keeps writing to the live one
    return entry;
  }
  entry = { log, store: null, ready: null, recovery: null, inFlight: new Map() };
  entry.store = createQueueStore(queuePath, { log: (m) => entry.log?.(m) });
  // Cache the load PROMISE (not its result) so two concurrent starts share one load; evict
  // on failure so a transient IO fault doesn't wedge the account until process restart.
  entry.ready = entry.store.load(now()).catch((err) => {
    QUEUE_STORES.delete(queuePath);
    throw err;
  });
  QUEUE_STORES.set(queuePath, entry);
  return entry;
}

/**
 * @param {object} p
 * @param {object} p.cursors  loaded cursor store (refetch bound only)
 * @param {string} p.queuePath  path to the durable queue file (sibling of the cursors file)
 * @param {string} p.ownPostsPath  path to the list of the bot's posts that are not replies (own-posts.js); it must be
 *   the one outbound.js writes, or a tool send counts as a reply after a restart
 * @param {typeof fetch} [p.fetchImpl]
 * @param {() => number} [p.now]
 * @param {object} [p.env]  names the folder of the files shared with Stacksbot ($OPENCLAW_STATE_DIR)
 * @returns {Promise<{stop: () => void}>}
 */
export async function monitorCommsProvider({ accountId, config, runtime, abortSignal, statusSink, cursors, queuePath, ownPostsPath, fetchImpl = fetch, now = Date.now, threadPhaseMs = THREAD_PHASE_MS, threadPhaseGraceMs = THREAD_PHASE_GRACE_MS, unclaimedHoldMs, lookupWaitMs, loadSdk, env = process.env }) {
  const core = getCommsRuntime();
  const cfg = config ?? core.config.current();
  const account = resolveCommsAccount(cfg);
  if (!account.configured) {
    throw new Error("todoist-comms: not configured (need token, workspaceId, botUserId in channels.todoist-comms)");
  }
  if (!queuePath) throw new Error("todoist-comms: queuePath is required (durable ingestion queue)");
  if (!ownPostsPath) throw new Error("todoist-comms: ownPostsPath is required (the posts recovery must not take for replies)");
  const client = createCommsClient({ token: account.token, workspaceId: account.workspaceId, loadSdk, fetchImpl });
  const { botUserId, loopGuards: guards } = account;
  const log = (m) => runtime.log?.(`[todoist-comms] ${m}`);
  // Anything posted at/after this (seconds) is "fresh" on first sight; older is backlog.
  const freshSinceTs = Math.floor((now() - FIRST_SIGHT_GRACE_MS) / 1000);

  let stopped = false;
  let timer = null;
  let cycle = 0;
  // Cancels everything this monitor has in flight. The account's own abortSignal is not
  // enough: stop() is also called directly (channel hot reload) WITHOUT the host aborting
  // ctx.abortSignal, and in that case nothing would cancel an in-flight cycle — it would
  // keep hitting the API on behalf of a monitor that no longer exists. Cycles compose
  // their deadlines from this, so both routes to shutdown cancel them.
  const lifecycle = new AbortController();
  abortSignal?.addEventListener?.("abort", () => lifecycle.abort(), { once: true });

  const queueEntry = acquireQueueStore(queuePath, log, now);
  await queueEntry.ready;
  const queue = queueEntry.store;
  for (const note of startNotes(account)) log(note);

  // The thread rules read the section each cycle takes from openclaw's config (runCycle), so a policy changed there is
  // seen at the next cycle, at the claim and by the gate, and by the next thread phase to start. Only the section is taken: the token and ids
  // stay the start account's, and no token file is read again.
  let live = account;
  // These outlive the producer, which is rebuilt per cycle: each holds what it has learned or said so far.
  const threadState = createThreadState();
  const dms = createDms({ client, botUserId, workspaceId: account.workspaceId, log, now });
  const botSenders = createBotSenders({ client, log, now, env, allowBots: account.config.allowBots === true, botUserIds: account.config.botUserIds, waitMs: lookupWaitMs });
  const owners = ownersOf(account.config, botSenders);
  // The shared mute list (Spend Guard + loop breaker). Re-read cheaply on change, so an
  // unmute in the file takes effect within seconds without a restart.
  const mutes = createMuteList({ path: muteFilePath(env), neverMute: guards.neverMute, log, now });
  const ownPosts = createOwnPosts({ path: ownPostsPath, log, now });
  // The thread policy as openclaw's config holds it now, read at each thread post (comms-plugin-576): the section only, so
  // no token file is read. A config that can't be read is off: a post fails safe (the sweep keeps its last rules, `live`).
  const livePolicy = () => {
    try {
      return groupPolicyOf({ config: (core.config.current() ?? cfg)?.channels?.["todoist-comms"] ?? {} });
    } catch {
      return "disabled";
    }
  };
  /** Whom an apology in a thread may name: anybody, but under the email rule only somebody it lets in, as in a DM. */
  const answeredInThreads = {
    prime: async (id) => { if (threadDomainsOf(live.config) !== null) await botSenders.prime([id], undefined, { people: true }); },
    has: (id) => threadDomainsOf(live.config) === null || groupAdmits(live, id, botSenders.person) === true,
  };
  const { alert, critical, apology, reply, react, probe, threadAudience, threadReply, tellOwner } = createPosters({ client, dms, owners: postableTo(account.config), answered: answerableTo(account.config, botSenders), answeredInThreads, ownPosts, guards, defaultTo: account.defaultTo, botUserId, log, now, signal: abortSignal, policy: livePolicy });
  const reports = createDmReports({ alert, owners, botSenders, defaultTo: account.defaultTo, log, now });
  // Monitor-lived: a restart resets the windows (at most one more window of turns); the
  // mutes it writes persist in the file.
  const loopBreaker = createLoopBreaker({ mutes, notify: critical, config: guards.loopBreaker, log, now, env });

  // ---------------------------------------------------------------- helpers

  /**
   * "Conversation so far" must be STRICTLY PRIOR to the trigger. selectClaimable claims the
   * OLDEST queued item, so same-peer siblings still in the queue are FUTURE messages — each
   * gets its own turn, in order, with its own prior context. Already-answered earlier items
   * are fine to include (they come from the same fresh fetch and are what the human sees).
   */
  function transcriptBefore(item, rows) {
    return buildTranscript(rows.filter((row) => row.obj_index < item.objIndex), item.messageId);
  }

  /**
   * Queue item → the normalized message `handleCommsInbound` documents.
   * NOTE: `message.peerId` is the SESSION routing key from routingPeer (dm:<peer>) — deliberately not
   * `item.peerId`, which is the queue's per-peer concurrency key (conv:<peer>).
   */
  const toNormalizedMessage = (item, transcript) => ({
    messageId: item.messageId,
    kind: "dm",
    conversationId: item.conversationId,
    ...routingPeer({ kind: "dm", conversationId: item.conversationId }),
    senderId: item.senderId,
    senderName: item.senderName,
    text: item.content,
    attachmentCount: item.attachmentCount,
    timestamp: item.postedTs ? item.postedTs * 1000 : now(),
    directMention: contentMentionsBot(item.content, botUserId),
    transcript,
  });

  /** A thread item → the normalized message, with the thread read for its turn (comms-plugin-555). */
  const toThreadMessage = (item, thread, transcript) => ({
    // A comment's own id; the opening post has none of its own, so its item id (never the base58 thread id).
    messageId: item.messageId ?? item.id,
    kind: "thread",
    threadId: item.threadId,
    groupId: item.channelId,
    threadTitle: thread?.title ?? undefined,
    ...routingPeer({ kind: "thread", threadId: item.threadId }),
    senderId: item.senderId,
    senderName: item.senderName,
    text: item.content,
    attachmentCount: item.attachmentCount,
    timestamp: item.postedTs ? item.postedTs * 1000 : now(),
    directMention: contentMentionsBot(item.content, botUserId),
    transcript,
  });

  /** The message under the id its try goes by: its own at first, a new one after each try with no answer (NoAnswerError). */
  const askedAs = (message, retryNo) => (retryNo ? { ...message, turnId: `${message.messageId}-retry-${retryNo}` } : message);

  /** Whether a thread item needs the bot's mention: its channel's requireMention, read from the live config. */
  const threadNeedsMention = (item) => (item.kind === "thread" ? resolveRequireMention(live, item.channelId) : true);

  // ---------------------------------------------------- injected consumer effects

  // Asked of conversation items only (the consumer takes every other kind for a thread): the producer reads 1:1 DMs.
  const classifyPeer = async () => "dm";

  // An item may have waited in the queue while the conversation or the config changed, so the plugin's own two rules are
  // asked again before openclaw's. The consumer's skip branch logs every denial.
  const admission = async (item) => {
    const denied = (why, detail) => ({ admit: false, admission: why, commandAuthorized: false, detail });
    // Nothing is decided about somebody Comms can't tell us of: the throw puts the item back for a later try.
    const settled = (answer) => {
      if (answer === undefined) throw new Error(`Comms has not said who user ${item.senderId} is`);
      return answer;
    };
    if (item.kind === "thread") {
      // The policy is asked again: the item may have waited while the config changed (C20).
      const policy = groupPolicyOf(live);
      if (policy !== "open" && policy !== "allowlist") return denied("thread-policy", `groupPolicy ${policy}`);
      const byEmail = threadDomainsOf(live.config) !== null;
      if (byEmail) await botSenders.prime([item.senderId], abortSignal, { people: true });
      const person = botSenders.person(item.senderId);
      if (!settled(groupAdmits(live, item.senderId, botSenders.person))) return byEmail ? denied("not-allowed", whyNot(person)) : denied("not-in-groupAllowFrom");
      return admissionVerdict({ message: toThreadMessage(item, null, []), account: live, cfg: core.config.current() ?? cfg, person });
    }
    const { dm, other, why, field } = await dms.check(fromPeer(item.conversationId), abortSignal);
    if (!dm) return denied("not-a-dm", `${field}: ${why}`); // the field, so the log says what changed; never the text
    if (item.senderId !== other) return denied("sender-not-in-dm");
    await owners.prime?.(item.senderId, abortSignal);
    const person = botSenders.person(item.senderId);
    if (!settled(owners.has(String(item.senderId)))) return denied("not-in-allowFrom", domainsOf(account.config) === null ? undefined : whyNot(person, { disabled: account.config.dmPolicy === "disabled" }));
    return admissionVerdict({ message: toNormalizedMessage(item), account, cfg: core.config.current() ?? cfg, person });
  };

  /**
   * A thread's turn (comms-plugin-576): whom its answer tells, worked out once before the agent runs; the thread (its
   * title, and its opening post as the transcript's first row), and for a comment the comments before it. Each block of
   * the answer is one comment to that audience (posters.js threadReply); a turn with nothing delivered is retried, as a
   * DM's (turnDeliveryVerdict). An answer that landed but that Comms didn't notify everyone of is never retried: the
   * owner gets one alert for the turn, and the item is done as "not-told" (comms-plugin-641). A closed thread takes no
   * comment: it is set aside before the agent runs, or, closed while it ran, once the dispatch ends with nothing landed.
   */
  async function runThreadTurn(item, { commandAuthorized, retry: retryNo = 0 }) {
    const audience = await threadAudience(item);
    if (audience.recipients.length === 0) {
      log(`thread turn for ${item.id} in ${item.peerId} has nobody to tell: not run`);
      throw Object.assign(new Error("a thread answer needs a person to tell"), { skipReason: "no-audience" });
    }
    const threadId = fromPeer(item.threadId);
    const thread = await client.getThread(threadId, abortSignal);
    assertThreadOpen(thread, item.threadId);
    let rows = [];
    if (item.messageId != null) {
      const page = await readCommentsForward(client, threadId, Math.max(0, item.objIndex - THREAD_CONTEXT_ROWS), abortSignal);
      if (!page.inOrder) log(`context came out of order: the turn has the opening post only (${item.id} in ${item.peerId})`);
      rows = page.rows.filter((row) => row.obj_index < item.objIndex);
    }
    const lastIndex = Number.isInteger(thread?.last_obj_index) ? thread.last_obj_index : item.objIndex;
    // The probe asks whether a reply landed after this, as a DM's (posters.js).
    await queue.transition(item.id, { turnStart: { claimedAt: item.claimedAt, objIndex: Math.max(item.objIndex, lastIndex) } }, now());
    const transcript = buildTranscript(rows, item.messageId);
    if (item.messageId != null) {
      // The opening post goes first, after buildTranscript's cut, so the thread's question is never cut away.
      const poster = thread?.creator_name ?? (await botSenders.nameOf(thread?.creator)) ?? String(thread?.creator);
      transcript.unshift({ name: poster, content: thread?.content ?? "" });
    }
    const message = askedAs(toThreadMessage(item, thread, transcript), retryNo);
    log(`dispatching ${message.kind} ${message.peerId} from ${message.senderName}`);
    const deliveries = [];
    const drops = [];
    let final; // the refusal no other block or try can change; the dispatcher swallows what `reply` throws
    const ended = await handleCommsInbound({
      message,
      account: live,
      cfg: core.config.current() ?? cfg,
      runtime,
      reply: async (_conversationId, text) => {
        if (final) throw final;
        try {
          const { dropped, ...posted } = await threadReply(item, audience, text);
          if (dropped) drops.push(dropped);
          return posted;
        } catch (err) {
          if (err?.skipReason) final = err;
          throw err;
        }
      },
      statusSink,
      verdict: { admit: true, admission: "dispatch", commandAuthorized },
      onDelivery: (outcome) => deliveries.push(outcome),
    });
    if (ended?.unclaimed) return { unclaimed: true };
    const { retry } = turnDeliveryVerdict(deliveries);
    if (retry === "incomplete-turn") throw new NoAnswerError("incomplete-turn fallback suppressed — retrying");
    if (retry === "delivery-failed" && final) throw final;
    if (retry === "delivery-failed") throw new NoAnswerError("reply delivery to Comms failed — retrying");
    const dropped = mergeDropped(drops);
    if (!dropped) return;
    await tellOwner({ peer: item.threadId, title: thread?.title, dropped });
    return { reason: "not-told" };
  }

  const runTurn = async (item, { commandAuthorized, retry: retryNo = 0 }) => {
    if (item.kind === "thread") return runThreadTurn(item, { commandAuthorized, retry: retryNo });
    const rows = await readNewest(client, fromPeer(item.conversationId), abortSignal);
    // The client sorts the page, so a disorder shows only as an index that repeats (555 FA4). The rows are kept.
    if (new Set(rows.map((r) => r.obj_index)).size < rows.length) {
      log(`context came out of order: an index repeats, so the conversation so far may be wrong (${item.id} in ${item.peerId})`);
    }
    // The DM's last index as the turn starts, kept with this claim before the turn runs: recovery then tells this turn's
    // reply from an earlier one by Comms's own order (posters.js probe). A failed write fails the turn before it runs.
    const objIndex = Math.max(item.objIndex, ...rows.map((r) => r.obj_index).filter(Number.isInteger));
    await queue.transition(item.id, { turnStart: { claimedAt: item.claimedAt, objIndex } }, now());
    const message = askedAs(toNormalizedMessage(item, transcriptBefore(item, rows)), retryNo);
    log(`dispatching ${message.kind} ${message.peerId} from ${message.senderName}`);
    // A turn whose ONLY output was openclaw's incomplete_turn placeholder produced no
    // answer. Delivery already dropped the placeholder (see handleCommsInbound), so the
    // human sees nothing — and if we returned normally the consumer would record the item
    // `done` and the request would be gone. Fail instead: the item goes back on the retry
    // ladder (30s/2m/10m/1h…) and, only if every attempt burns, dead-letters loudly with
    // the in-place apology and the ops alert. Observed live: a transient flake consumed a
    // user's mention, with the placeholder posted as if it were the reply.
    const deliveries = [];
    const ended = await handleCommsInbound({
      message,
      account,
      cfg: core.config.current() ?? cfg,
      runtime,
      reply,
      statusSink,
      verdict: { admit: true, admission: "dispatch", commandAuthorized },
      onDelivery: (outcome) => deliveries.push(outcome),
    });
    if (ended?.unclaimed) return { unclaimed: true };
    const { retry } = turnDeliveryVerdict(deliveries);
    if (retry === "incomplete-turn") throw new NoAnswerError("incomplete-turn fallback suppressed — retrying");
    if (retry === "delivery-failed") throw new NoAnswerError("reply delivery to Comms failed — retrying");
  };

  // ---------------------------------------------------- injected producer effects

  /**
   * Fast ack: the ⏳ that tells a human "seen" is added at INGESTION, not at claim: the consumer takes one item per peer
   * per tick, so a message behind others would wait that long for it.
   *
   * Only messages the bot would actually answer get one — an ack we don't honor is worse than none. The producer
   * queues only such messages from a DM, so what is left to check is the age (and, comms-plugin-507, that the message
   * has text or a file: an empty one is skipped, so it gets none): paging forward from a stale cursor
   * after a long outage can enqueue hundreds of items the consumer will immediately condemn as `stale`, and a reaction
   * call each, in front of consumer.tick(), would be both a lie and a self-inflicted stall.
   *
   * The consumer adds ⏳ again when it claims (a repeated reaction changes nothing) and its remove-⏳ → ✅ / ❌ clears
   * this one. A SKIP has no reaction step of its own, so the consumer clears the ack there (see `wasFastAcked`).
   *
   * `signal` is the sweep's (its cycle's, or its thread phase's), not the account's: a hung reaction ends with it.
   */
  async function fastAck(item, signal) {
    if (fastAckDecision(item, { botUserId, nowMs: now(), replayHorizonMs: REPLAY_HORIZON_MS }) === "none") return;
    // A thread sweep overlaps the ticks (startThreadPhase): an item one has already claimed or set aside gets no ⏳ here.
    if (queue.get(item.id)?.state !== "queued") return;
    const sent = react(item, "add", "⏳", signal);
    acking.set(item.id, sent);
    try {
      await sent;
    } finally {
      acking.delete(item.id);
    }
  }
  const acking = new Map(); // item id -> its ingestion ⏳ on the way to Comms

  /** The consumer's reactions: after the item's ingestion ⏳, so a late one never lands on top of what follows it. */
  async function reactInTurn(item, ...rest) {
    await acking.get(item.id);
    await react(item, ...rest);
  }

  // Built PER CYCLE rather than once, so each cycle's reads carry that cycle's
  // deadline signal (see runCycle). The factory is pure closure construction — no I/O, no
  // state of its own — so one allocation per poll is free.
  // `rules` is the section its thread rules read: a phase keeps the one it started with (startThreadPhase).
  const makeProducer = (signal, rules = live) =>
    createProducer({
      client, queue, cursors, botUserId, freshSinceTs, now, log, abortSignal: signal, dms, admits: (senderId) => owners.has(String(senderId)), byEmail: domainsOf(account.config) !== null, dmsDisabled: account.config?.dmPolicy === "disabled", reports, fastAck, botSenders, mutes,
      threads: {
        policy: () => groupPolicyOf(rules),
        admits: (senderId) => groupAdmits(rules, senderId, botSenders.person),
        byEmail: threadDomainsOf(rules.config) !== null,
        mentionRequired: (channelPeer) => resolveRequireMention(rules, channelPeer),
        state: threadState,
      },
    });

  const consumer = createConsumer({
    queue, botUserId, now, log,
    classifyPeer, admission, runTurn, probe, react: reactInTurn, alert, replyInPlace: apology,
    inFlight: queueEntry.inFlight, // shared across restarts — see QUEUE_STORES
    isBotSender: (item) => botSenders.isBot(item.senderId),
    isMuted: (item) => mutes.isMuted(item.peerId),
    threadNeedsMention,
    loopBreaker,
    stopSignal: lifecycle.signal,
    ...(unclaimedHoldMs ? { unclaimedHoldMs } : {}),
  });

  // ------------------------------------------------------------------ poll loop
  //
  // Every cycle goes through `runExclusive`, which chains cycles onto a single promise, so at
  // most one cycle body runs at a time. A thread phase runs beside them (startThreadPhase).
  let cycleChain = Promise.resolve();

  /**
   * Takes this cycle's section from openclaw's config for the thread rules; an absent section is no rules (disabled). A
   * read that throws keeps the last rules, and the DM poll goes on; its line is logged at most once in LIST_LOG_MS.
   */
  function refreshLive() {
    try {
      live = { ...account, config: (core.config.current() ?? cfg)?.channels?.["todoist-comms"] ?? {} };
    } catch (err) {
      // Limited per error text, as the unread-list line is: another failure is logged at once.
      const key = `config:${String(err)}`;
      const at = threadState.logged.get(key);
      if (at !== undefined && now() - at < LIST_LOG_MS) return;
      threadState.logged.set(key, now());
      log(`the config could not be read; the thread rules stay as they were: ${String(err)}`);
    }
  }

  /**
   * Starts the thread phase and returns at once (555 FA3): the cycle, and the next cycles' DMs, never wait for it. One
   * phase at a time, since every phase shares threadState. It ends by its own budget or a stop, and never rejects; it
   * logs its own cut-off line, and what it did not reach waits for the next one. Overlapping a DM sweep is safe: see
   * enqueueAcked (producer.js) and setCursor (state.js). One stuck on something its signal doesn't reach (the SDK's
   * load) is abandoned after a grace, as a cycle is at its deadline: its signal has fired, so it starts no other sweep.
   */
  let threadPhase = null;
  function startThreadPhase() {
    if (threadPhase) return;
    const { signal } = composeCycleSignal(lifecycle.signal, { deadlineMs: threadPhaseMs });
    const phase = makeProducer(signal)
      .pollThreads()
      .catch((err) => log(`thread phase failed: ${String(err)}`))
      .finally(() => { if (threadPhase === phase) threadPhase = null; });
    threadPhase = phase;
    const abandon = () => {
      if (threadPhase !== phase || lifecycle.signal.aborted) return;
      threadPhase = null;
      log(`thread phase still running ${threadPhaseGraceMs}ms after its cut-off — abandoned; the next cycle sweeps again`);
    };
    signal.addEventListener("abort", () => { if (threadPhase === phase) setTimeout(abandon, threadPhaseGraceMs).unref?.(); }, { once: true });
  }

  async function runCycle({ signal }) {
    cycle++;
    refreshLive();
    // This cycle's producer carries this cycle's deadline, so a stalling read is actively
    // cancelled rather than merely abandoned.
    const producer = makeProducer(signal);
    await producer.pollOnce();
    if (stopped) return;
    await consumer.tick();
    if (stopped) return;
    // Threads after the DMs are swept and ticked (spec Design 1).
    startThreadPhase();
    // Pruning walks the whole queue and rewrites the file; it is housekeeping, not
    // latency-critical, so it rides the scheduled poll.
    await queue.prune(now());
    if (core.logging?.shouldLogVerbose?.()) {
      log(`poll #${cycle}: queue depth ${queue.nonTerminalCount()}, ${consumer.inFlightCount()} turn(s) in flight`);
    }
  }

  /**
   * Run one cycle under a hard wall-clock deadline.
   *
   * The composed signal cancels the producer's in-flight reads, which is where a stalling
   * Comms API actually bites. The race is the backstop: it guarantees the exclusive chain
   * is RELEASED at the deadline even if something the signal doesn't reach is slow, so a
   * single bad cycle can never stop the bot answering anyone.
   *
   * Abandoning a cycle mid-flight is safe by construction: cursors advance only over
   * batches already durably enqueued, enqueue is idempotent by item id, and `tick()` has
   * its own reentrancy guard — so the next cycle simply re-sweeps.
   */
  async function runCycleWithDeadline() {
    const { signal, deadline } = composeCycleSignal(lifecycle.signal, { deadlineMs: CYCLE_DEADLINE_MS });
    let done = false;
    let failure = null;
    // Always settles, so abandoning it below can never leave an unhandled rejection.
    const body = runCycle({ signal }).then(
      () => { done = true; },
      (err) => { done = true; failure = err; },
    );
    if (deadline) {
      const blown = new Promise((resolve) => {
        if (deadline.aborted) resolve();
        else deadline.addEventListener("abort", () => resolve(), { once: true });
      });
      await Promise.race([body, blown]);
      if (!done) {
        // Loud on purpose: this means Comms stalled past two minutes, which is never normal
        // and is the difference between "slow" and "the bot has gone quiet".
        log(
          `poll cycle #${cycle} exceeded the ${CYCLE_DEADLINE_MS}ms deadline — abandoning it and releasing the poll chain; the next cycle re-sweeps (cursor + queue dedup make that safe)`,
        );
        return;
      }
    } else {
      await body;
    }
    if (failure) throw failure;
  }

  /** Run a cycle with global mutual exclusion; never rejects (failures are logged). */
  function runExclusive() {
    const run = cycleChain.then(async () => {
      if (stopped) return;
      try {
        await runCycleWithDeadline();
      } catch (err) {
        log(`poll cycle failed: ${String(err)}`);
      }
    });
    // Chain off the settled promise so one failed cycle cannot poison every later one.
    cycleChain = run.catch(() => {});
    return run;
  }

  async function loop() {
    if (stopped) return;
    await runExclusive();
    if (stopped) return;
    timer = setTimeout(loop, account.pollIntervalMs);
  }

  function shutdown() {
    stopped = true;
    if (timer) clearTimeout(timer);
    lifecycle.abort(); // cancel the running cycle, if any
  }

  abortSignal?.addEventListener?.("abort", shutdown);

  // Boot-only: items left "processing" by a CRASHED process are probed and either marked
  // done (the reply landed) or requeued. MUST complete before the first tick(), and must
  // run at most once per queue file per process — see QUEUE_STORES above for why an
  // in-process channel restart must NOT re-recover.
  // Not for an account already stopped (the listeners above were too late to hear it): the next start recovers.
  if (abortSignal?.aborted) {
    shutdown();
    return { stop: shutdown };
  }
  // A botUserId that is an integer but not the token's own user would pass the owner's messages over as the bot's and
  // mark them read, and recovery would take the owner's later message for the bot's reply. So Comms is asked who the
  // token is before recovery or any read, and asked again at the poll interval until it answers or the account stops.
  // (One that isn't an integer reads nothing already: startNotes says so.)
  if (botIdOf(botUserId) !== null) {
    let own = null;
    while (own === null) {
      try {
        own = botIdOf((await client.getSessionUser(lifecycle.signal)).id);
        if (own === null) throw new Error("the answer has no user id");
      } catch (err) {
        if (stopped) return { stop: shutdown }; // a stop, also one that cut this ask off, is no failure and ends the wait
        log(`asking Comms for the bot's own user failed (${String(err)}): nothing is read until it answers; asking again in ${account.pollIntervalMs}ms`);
        await new Promise((resolve) => {
          const onStop = () => (clearTimeout(wait), resolve());
          const wait = setTimeout(() => (lifecycle.signal.removeEventListener("abort", onStop), resolve()), account.pollIntervalMs);
          lifecycle.signal.addEventListener("abort", onStop, { once: true });
        });
        if (stopped) return { stop: shutdown };
      }
    }
    if (own !== botIdOf(botUserId)) {
      log(`botUserId ${botUserId} in the config is not the bot's own id (Comms says the token is user ${own}): nothing is read or answered until the config names the bot`);
      return { stop: shutdown };
    }
  }
  if (!queueEntry.recovery) {
    queueEntry.recovery = consumer.recoverOrphans().catch((err) => {
      queueEntry.recovery = null; // let a later start retry recovery
      throw err;
    });
  }
  await queueEntry.recovery;
  if (stopped) return { stop: shutdown };

  log(`polling workspace ${account.workspaceId} every ${account.pollIntervalMs}ms (bot ${botUserId})`);
  void loop();

  return { stop: shutdown };
}
