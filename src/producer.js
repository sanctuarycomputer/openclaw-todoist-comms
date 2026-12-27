// Transport-only sweep of the unread conversations: every message for the bot is enqueued by id. The policy here is
// who is read and answered at all (the DM gate, the bot's own rows, other bots, allowFrom, muted peers); everything
// else is the consumer's.
// The API's base58 conversation id stays in this file's calls to the client: what is queued, stored or logged about a
// conversation carries its hex peer (contract comms-channel 1.0 §4).
// Cursor = refetch bound only. Invariant: it advances only after the enqueue batch is durably persisted, so nothing
// below a cursor is un-enqueued.
import { toPeer } from "../comms-api/ids.js";
import { newInboundItems, advanceCursor, isSelfAuthored, contentMentionsBot } from "./routing.js";
import { named } from "./dms.js";
import { whyNot } from "./access.js";
import { PAGE_SIZE, readCommentsForward, readForward, readNewest } from "./pages.js";

// Bound on how much history one poll walks per conversation. A truncated poll is not lossy: the cursor only advances
// over pages that were fetched and enqueued, so the next poll resumes exactly where this one stopped.
export const MAX_PAGES_PER_POLL = 10;

// ---- threads (comms-plugin-555): limits of the thread phase, and the state that outlives each cycle's producer ----
export const MAX_THREADS_PER_POLL = 20;
/** A row still listed at -1 after its mark is read again at most this often (spec Design 3's backstop). */
export const RECHECK_MENTIONED_MS = 60_000;
export const RECHECK_QUIET_MS = 600_000;
/** The thread list failing, and the "threads left" line: at most one line per this long. */
export const LIST_LOG_MS = 600_000;
/** A listed thread that answers 404: at most one line per thread per this long. */
export const GONE_LOG_MS = 3_600_000;

/** A page with a message from somebody Comms hasn't said who they are: its cursor stays, and it is read again next poll. */
class HeldError extends Error {}

/** Made once by the monitor and handed to every cycle's producer: the round robin's place, rechecks, log limits. */
export function createThreadState() {
  return { last: null, rechecks: new Map(), logged: new Map() };
}

// Link previews share the attachments list; only files count. A number only, so queue.json never holds a file name or link.
const fileCount = (attachments) => (Array.isArray(attachments) ? attachments.filter((a) => typeof a?.file_name === "string" && a.file_size != null).length : 0);

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./dms.js").createDms>} deps.dms the DM gate: nothing else is read
 * @param {(senderId: number) => boolean|undefined} deps.admits whether the bot answers this person; undefined while Comms hasn't said who they are
 * @param {boolean} [deps.byEmail] `admits` goes by the email rule, so the senders are looked up for it (comms-plugin-731)
 * @param {ReturnType<typeof import("./dm-reports.js").createDmReports>} deps.reports pages that don't add up
 * @param {ReturnType<typeof import("./bot-senders.js").createBotSenders>} deps.botSenders
 * @param {ReturnType<typeof import("./mutes.js").createMuteList>} [deps.mutes] omitted = nothing is muted
 * @param {(item: object, signal?: AbortSignal) => Promise<void>} [deps.fastAck]
 *   Best-effort "we've seen you" side effect, fired once per newly-enqueued, non-backlog item right after its batch
 *   is durably persisted, so the ⏳ a person waits for doesn't depend on queue depth. The injected implementation
 *   decides which items get a reaction. Defaults to a no-op.
 * @param {{ policy: () => string, admits: (senderId: number) => boolean|undefined, byEmail?: boolean, mentionRequired: (channelPeer: string) => boolean,
 *   state: ReturnType<typeof createThreadState> }} [deps.threads] the thread rules, as the monitor reads them each cycle;
 *   omitted = pollThreads reads nothing (comms-plugin-555)
 */
export function createProducer({ client, queue, cursors, botUserId, freshSinceTs, now, log, abortSignal, dms, admits, byEmail = false, dmsDisabled = false, reports, botSenders, mutes, fastAck = async () => {}, threads = null }) {
  const isBacklog = (firstSight, postedTs) => firstSight && !(typeof postedTs === "number" && postedTs >= freshSinceTs);
  /** A call cut off by this poll's own signal: the client rejects it with the signal's reason (comms-api/client.js). */
  const isCutOff = (err) => abortSignal?.aborted === true && err === abortSignal.reason;

  /** Keeps an item out of the queue without passing it: `held` stops the cursor (enqueueAcked). */
  function hold(item, held) {
    botSenders.noteHeld(item);
    held.push(item);
    return false;
  }

  /** Those not let in, by why: under the email rule each person's own reason, else the one `why`. → [ids, why][] */
  function refusals(ids, emailRule, why, disabled = false) {
    if (!emailRule) return [[ids, why]];
    const by = new Map();
    for (const id of ids) {
      const reason = whyNot(botSenders.person(id), { disabled });
      by.set(reason, [...(by.get(reason) ?? []), id]);
    }
    return [...by].map(([reason, whose]) => [whose, reason]);
  }

  /**
   * Drop what is never answered. The cursor still moves over it (advanceCursor reads the raw page). `member` is the
   * DM's one other person: a row by anyone else is nobody's, even an id in allowFrom.
   */
  async function answerable(items, member, held) {
    if (!items.length) return items;
    await botSenders.prime(items.map((it) => it.senderId), abortSignal, { people: byEmail });
    const notMember = [];
    const notAllowed = [];
    const kept = items.filter((it) => {
      if (botSenders.isBot(it.senderId)) {
        botSenders.noteDropped(it);
        return false;
      }
      // A creator that is not the API's integer is nobody, whatever strings allowFrom holds.
      if (!Number.isInteger(it.senderId) || it.senderId !== member) {
        notMember.push(it.senderId);
        return false;
      }
      const admitted = admits(it.senderId);
      if (admitted === false) {
        notAllowed.push(it.senderId);
        return false;
      }
      if (mutes?.isMuted(it.peerId)) {
        mutes.noteDropped(it);
        return false;
      }
      return admitted === true || hold(it, held);
    });
    if (held.length) return kept; // the page is read again, and its drops are logged when it passes
    // One line per rule, so an id in allowFrom dropped by the member rule is never read as missing from allowFrom.
    for (const [ids, why] of [[notMember, "not the DM's member"], ...refusals(notAllowed, byEmail, "not in allowFrom", dmsDisabled)]) {
      if (ids.length) log(`dropped ${ids.length} message(s) in ${items[0].peerId} from ${[...new Set(ids)].join(", ")}: ${why}`);
    }
    return kept;
  }

  /**
   * Persist a batch, THEN ack it: a ⏳ on a message that never made it into the queue is a promise we can't keep.
   *
   * "Newly enqueued" is knowable without changing enqueueAll's `added` count return: `queue.has` is exactly
   * enqueueAll's dedup predicate (live items OR tombstones), and nothing awaits between this filter and the enqueue,
   * so the filtered list IS the set enqueueAll adds. A re-seen item is filtered out here and never re-acked.
   *
   * Acks are awaited in order: a burst of reaction calls is what a rate limiter punishes. Each one is contained, and
   * the loop checks the abort signal, because on shutdown the items are already durable.
   */
  async function enqueueAcked(items, member, keep = (its, held) => answerable(its, member, held)) {
    const held = [];
    const fresh = (await keep(items, held)).filter((it) => !queue.has(it.id));
    await queue.enqueueAll(fresh, now());
    // Unconditionally, including when we added nothing. The caller advances the cursor right after this returns, and
    // when two sweeps overlap (a cycle past its deadline still winding down) "we added nothing" can mean "the other
    // sweep added them and its fsync is still in flight". Advancing the cursor then would commit a small, fast
    // cursors.json write ahead of the queue.json write it depends on, and a crash in that window drops the messages
    // silently. queue.whenPersisted() is the happens-before edge; it also rejects if the write failed, which aborts
    // the sweep before the cursor moves. See queue.js.
    await queue.whenPersisted?.();
    for (const item of fresh) {
      if (abortSignal?.aborted) break;
      if (item.firstSightBacklog) continue; // never answered → never acknowledged
      try {
        await fastAck(item, abortSignal);
      } catch (err) {
        if (!isCutOff(err)) log(`fast-ack failed for ${item.id}: ${String(err)}`); // a cut-off is the poll's stop line's
      }
    }
    // Only now: what the same page has from people Comms does know is not kept waiting.
    if (held.length) throw new HeldError(`${held.length} message(s) wait until Comms says who sent them`);
  }

  async function sweepConversation(conversationId) {
    const peer = toPeer(conversationId);
    const cursor = cursors.getCursor("conversations", peer);
    if (cursor === "bad") {
      log(`conv:${peer} is not read: its cursor in the cursor file is not an integer from -1 up`);
      return;
    }
    const { dm, other, lastObjIndex } = await dms.check(conversationId, abortSignal);
    if (!dm) return; // the gate has logged why

    const firstSight = cursors.isFirstSight("conversations", peer);
    /** A row without an id can't be told from the next one, so it stops the sweep instead of being dropped as a repeat. */
    const withId = (raw) => {
      if (typeof raw.id !== "string" || raw.id === "") throw new Error(`the message at ${raw.obj_index} has no id`);
      return raw;
    };
    const toItem = (raw) => ({
      id: `conv-msg:${raw.id}`,
      kind: "conv", peerId: `conv:${peer}`, conversationId: peer,
      messageId: raw.id, objIndex: raw.obj_index,
      senderId: raw.creator, senderName: raw.creator_name ?? String(raw.creator),
      content: raw.content ?? "", attachmentCount: fileCount(raw.attachments), postedTs: raw.posted_ts ?? 0,
      firstSightBacklog: isBacklog(firstSight, raw.posted_ts),
      state: "queued", attempts: 0, nextAttemptAt: 0, enqueuedAt: now(),
    });
    /** Queue a page, then save the cursor past all of it, then report its gaps. → the new cursor */
    const take = async (rows, at, gaps = []) => {
      await enqueueAcked(newInboundItems(rows, at, botUserId).map(withId).map(toItem), other);
      const next = advanceCursor(at, rows);
      const moved = await cursors.setCursor("conversations", peer, next);
      // Only by the poll that moved the cursor past them: another one running at the same time reads the same gaps.
      if (moved) for (const gap of gaps) await reports.report({ kind: "gap", peer, other, ...gap });
      return next;
    };

    let at = firstSight ? -1 : cursor;
    const start = at;

    /**
     * Page forward from the cursor, queueing each page before the cursor moves over it. A crash anywhere loses
     * nothing: at worst the next boot refetches one page.
     */
    async function walkForward() {
      for (let page = 0; page < MAX_PAGES_PER_POLL; page++) {
        const { rows, gaps, inOrder } = await readForward(client, conversationId, at + 1, abortSignal);
        if (!inOrder) {
          await reports.report({ kind: "out-of-order", peer, other });
          return;
        }
        if (rows.length === 0) {
          // lastObjIndex is older than this page, so a message that landed in between can't look like a stall.
          if (lastObjIndex !== null && lastObjIndex > at) await reports.report({ kind: "stall", peer, other });
          else if (at >= 0 && (lastObjIndex === null || lastObjIndex < at)) await setBackPastEnd();
          return;
        }
        at = await take(rows, at, gaps);
        if (rows.length < PAGE_SIZE) return; // caught up
      }
      log(`conv:${peer} hit the ${MAX_PAGES_PER_POLL}-page cap at cursor ${at}: resuming next poll`);
    }

    /**
     * A cursor past the conversation's last message (a hand edit, a file from another conversation) would skip every
     * message up to it without a word. The gate's kept index may be up to 10 minutes old, so Comms is asked afresh
     * (that answer is not kept) and only its own last index, below the cursor, sets the cursor back. A message at or
     * below that index that the bad cursor skipped is not read: nothing tells which were. A cursor at -1 is never past
     * the end, so an empty unread DM costs no ask.
     */
    async function setBackPastEnd() {
      const last = (await client.getConversation(conversationId, abortSignal))?.last_obj_index;
      // resetCursor moves it only to an integer from -1 up and below the cursor it holds, so it is the one test here.
      if (!(await cursors.resetCursor("conversations", peer, last))) return;
      log(`conv:${peer}: its cursor ${at} is past the conversation's last message (${last}): set back to ${last}`);
      at = last;
    }

    async function markRead(index) {
      try {
        await client.markConversationRead(conversationId, index, abortSignal);
      } catch (err) {
        if (!isCutOff(err)) log(`conv:${peer} could not be marked read at ${index}: ${String(err)}`); // the stop line's
      }
    }

    try {
      // First sight IS the backlog baseline: take the newest page and start there.
      if (firstSight) at = await take(await readNewest(client, conversationId, abortSignal), at);
      else await walkForward();
    } finally {
      if (at > start) await markRead(at);
    }
  }

  /**
   * The poll's one line once its signal has fired: shutdown, or the cycle's own timeout, never one taken for the
   * other. A timeout rejects with its reason, so the cycle is still seen as failed; a shutdown resolves.
   */
  function stopPoll(left) {
    const reason = abortSignal.reason;
    const timedOut = reason?.name === "TimeoutError";
    log(`${timedOut ? "poll stopped, it timed out" : "poll stopped by shutdown"} (${String(reason)}): ${left}`);
    if (timedOut) throw reason;
  }

  /**
   * Sweep each unread conversation until the signal fires. A sweep may reach no Comms call (a conversation the gate
   * keeps as not a DM) or swallow its cut-off (mark-read, fast-ack), so the signal is checked before each one.
   * @returns {Promise<number>} the sweeps cut off or never started: 0 when none was
   */
  async function sweepEach(rows) {
    for (let i = 0; i < rows.length; i++) {
      if (abortSignal?.aborted) return rows.length - i;
      const id = rows[i]?.conversation_id;
      try {
        await sweepConversation(id);
      } catch (err) {
        if (isCutOff(err)) return rows.length - i;
        if (err instanceof HeldError) continue; // said already (noteHeld)
        log(`conversation ${named(id)} was not swept: ${String(err)}`);
      }
    }
    return 0;
  }

  // ---------------------------------------------------------------- threads (comms-plugin-555)
  //
  // A thread's cursor is the last obj_index taken, the opening post -1 (540 T1, T10). Thread and channel ids stay base58
  // in the client calls; what is queued, stored or logged carries their hex peers (contract comms-channel 1.1 §4).

  /** One line per `key` per `everyMs`, kept in the thread state so it outlives this cycle's producer. */
  function logLimited(key, everyMs, line) {
    const at = threads.state.logged.get(key);
    if (at !== undefined && now() - at < everyMs) return;
    threads.state.logged.set(key, now());
    log(line);
  }

  /**
   * What is never answered in a thread is dropped before it is queued (spec Design 5), in this order: a bot sender, a
   * sender the policy does not admit, a missing mention where the channel requires one, a muted thread. The cursor
   * moves over every drop (the caller advances over the raw page). The policy itself was asked before any read.
   */
  async function answerableInThread(items, channelPeer, held) {
    if (!items.length) return items;
    await botSenders.prime(items.map((it) => it.senderId), abortSignal, { people: threads.byEmail });
    const needsMention = threads.mentionRequired(channelPeer);
    const notAllowed = [];
    const unmentioned = [];
    const kept = items.filter((it) => {
      if (botSenders.isBot(it.senderId)) {
        botSenders.noteDropped(it); // its own line, limited per sender
        return false;
      }
      const admitted = threads.admits(it.senderId);
      if (admitted === false) {
        notAllowed.push(it.senderId);
        return false;
      }
      if (needsMention && !contentMentionsBot(it.content, botUserId)) {
        unmentioned.push(it.senderId);
        return false;
      }
      if (mutes?.isMuted(it.peerId)) {
        mutes.noteDropped(it); // its own line, limited per thread
        return false;
      }
      return admitted === true || hold(it, held);
    });
    if (held.length) return kept; // as in a DM
    // One line per rule per page, with a count and the sender ids, never the text (as the DM rules).
    for (const [ids, why] of [...refusals(notAllowed, threads.byEmail, "not admitted by groupPolicy"), [unmentioned, "no @mention of the bot"]]) {
      if (ids.length) log(`dropped ${ids.length} comment(s) in ${items[0].peerId} from ${[...new Set(ids)].join(", ")}: ${why}`);
    }
    return kept;
  }

  async function sweepThread(row) {
    const threadId = row?.thread_id;
    const peer = toPeer(threadId);
    const channelPeer = toPeer(row.channel_id);
    const cursor = cursors.getCursor("threads", peer);
    if (cursor === "bad") {
      log(`thread:${peer} is not read: its cursor in the cursor file is not an integer from -1 up`);
      return;
    }
    const firstSight = cursors.isFirstSight("threads", peer);
    let at = firstSight ? null : cursor;

    /** Mark read where the sweep ended, -1 included (the -1 probe); a listed thread is unread, so it is sent again. */
    async function markRead() {
      if (at === null) return;
      try {
        await client.markThreadRead(threadId, at, abortSignal);
      } catch (err) {
        if (!isCutOff(err)) log(`thread:${peer} could not be marked read at ${at}: ${String(err)}`);
      }
    }

    const policy = threads.policy();
    try {
      if (policy !== "open" && policy !== "allowlist") {
        // Disabled reads no comment: the cursor goes to the thread's end, so only what is posted after a policy opens is read.
        const last = (await client.getThread(threadId, abortSignal))?.last_obj_index;
        if (!Number.isInteger(last) || last < -1) throw new Error(`thread:${peer} has no last_obj_index`);
        if (firstSight || last > at) {
          await cursors.setCursor("threads", peer, last);
          at = last;
        }
        return;
      }
      const withId = (raw) => {
        if (typeof raw.id !== "string" || raw.id === "") throw new Error(`the comment at ${raw.obj_index} has no id`);
        return raw;
      };
      const base = { kind: "thread", peerId: `thread:${peer}`, threadId: peer, channelId: channelPeer };
      // Whom the trigger told, kept as Comms gave it (copies; [] when absent): the reply's audience is worked out from
      // it at the turn (src/audience.js, comms-plugin-576), and cleaned there.
      const audienceOf = (raw) => ({ recipients: Array.isArray(raw.recipients) ? [...raw.recipients] : [], groups: Array.isArray(raw.groups) ? [...raw.groups] : [] });
      const toItem = (raw) => ({
        id: `thread-comment:${raw.id}`, ...base,
        messageId: raw.id, objIndex: raw.obj_index,
        senderId: raw.creator, senderName: raw.creator_name ?? String(raw.creator),
        content: raw.content ?? "", attachmentCount: fileCount(raw.attachments), postedTs: raw.posted_ts ?? 0,
        firstSightBacklog: isBacklog(firstSight, raw.posted_ts),
        state: "queued", attempts: 0, nextAttemptAt: 0, enqueuedAt: now(),
        ...audienceOf(raw),
      });
      const keep = (its, held) => answerableInThread(its, channelPeer, held);

      if (firstSight) {
        // One batch: the opening post and the newest page of comments are queued together before the cursor moves.
        const thread = await client.getThread(threadId, abortSignal);
        const last = thread?.last_obj_index;
        if (!Number.isInteger(last) || last < -1) throw new Error(`thread:${peer} has no last_obj_index`);
        const items = [];
        if (!isSelfAuthored(thread.creator, botUserId) && thread.system_message == null) {
          items.push({
            id: `thread-post:${peer}`, ...base,
            messageId: null, objIndex: -1,
            senderId: thread.creator,
            senderName: thread.creator_name ?? (await botSenders.nameOf?.(thread.creator)) ?? String(thread.creator),
            content: thread.content ?? "", attachmentCount: fileCount(thread.attachments), postedTs: thread.posted_ts ?? 0,
            firstSightBacklog: isBacklog(true, thread.posted_ts),
            state: "queued", attempts: 0, nextAttemptAt: 0, enqueuedAt: now(),
            ...audienceOf(thread),
          });
        }
        let rows = [];
        if (last >= 0) {
          const page = await readCommentsForward(client, threadId, Math.max(0, last - (PAGE_SIZE - 1)), abortSignal);
          if (!page.inOrder) {
            logLimited(`order:${peer}`, LIST_LOG_MS, `thread:${peer}: its newest comments came out of order: read again next poll`);
            return;
          }
          rows = page.rows;
          logGaps(peer, page.gaps);
        }
        items.push(...newInboundItems(rows, -1, botUserId).map(withId).map(toItem));
        await enqueueAcked(items, null, keep);
        const next = advanceCursor(-1, rows);
        await cursors.setCursor("threads", peer, next);
        at = next;
        return;
      }

      // A row still listed at -1 after its cursor was set is a recheck (spec Design 3's backstop): the thread is asked
      // for its end, and comments are read only when the end has passed the cursor.
      if (row.obj_index === -1) {
        const last = (await client.getThread(threadId, abortSignal))?.last_obj_index;
        if (!Number.isInteger(last) || last < -1) throw new Error(`thread:${peer} has no last_obj_index`);
        if (last <= at) return;
      }

      for (let page = 0; page < MAX_PAGES_PER_POLL; page++) {
        const { rows, gaps, inOrder } = await readCommentsForward(client, threadId, at + 1, abortSignal);
        if (!inOrder) {
          logLimited(`order:${peer}`, LIST_LOG_MS, `thread:${peer}: comments from ${at + 1} came out of order: read again next poll`);
          return;
        }
        if (rows.length === 0) return;
        await enqueueAcked(newInboundItems(rows, at, botUserId).map(withId).map(toItem), null, keep);
        const next = advanceCursor(at, rows);
        await cursors.setCursor("threads", peer, next);
        at = next;
        logGaps(peer, gaps);
        if (rows.length < PAGE_SIZE) return;
      }
      log(`thread:${peer} hit the ${MAX_PAGES_PER_POLL}-page cap at cursor ${at}: resuming next poll`);
    } catch (err) {
      // A sweep that threw sends no mark: the thread stays listed and is read again, and a thread gone since (404 on
      // every call, 540 T9) is not sent a mark, nor logged for it, every poll.
      at = null;
      throw err;
    } finally {
      await markRead();
    }
  }

  /** Comments Comms no longer has: logged, never posted (the DM reports name a DM's person). */
  function logGaps(peer, gaps) {
    if (gaps.length) log(`thread:${peer}: comments missing at ${gaps.map((g) => (g.from === g.to ? g.from : `${g.from}-${g.to}`)).join(", ")}`);
  }

  /** A row's place in the round robin: its thread peer, or its id as given after every peer when it is not one. */
  function rowKey(row) {
    try {
      return toPeer(row?.thread_id);
    } catch {
      return `~${String(row?.thread_id)}`;
    }
  }

  /**
   * Whether a row is due. Only a row listed at -1 whose cursor is already set waits: it is the backstop of spec Design
   * 3, rechecked at most once a RECHECK_MENTIONED_MS while it has direct_mention, else once a RECHECK_QUIET_MS, timed
   * from its last sweep. A check that failed or was cut counts as the check (the time is kept when a sweep starts), so
   * a row that answers 404 or hangs is not asked every poll; after one such check a quiet row may wait twice the time.
   */
  function isDue(row, key) {
    if (row?.obj_index !== -1) return true;
    if (!Number.isInteger(cursors.getCursor("threads", key))) return true;
    const last = threads.state.rechecks.get(key);
    if (!last) return true;
    return now() - last.at >= (row.direct_mention === true ? RECHECK_MENTIONED_MS : RECHECK_QUIET_MS);
  }

  /**
   * The listed rows in sweep order: by thread peer, starting after the one swept last (threads.state.last), wrapping
   * round; a row waiting for its recheck is passed over and takes no place.
   */
  function sweepOrder(rows) {
    const keyed = rows.map((row) => ({ row, key: rowKey(row) })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const listed = new Set(keyed.map((k) => k.key));
    for (const key of threads.state.rechecks.keys()) if (!listed.has(key)) threads.state.rechecks.delete(key);
    const last = threads.state.last;
    const after = last === null ? 0 : keyed.findIndex((k) => k.key > last);
    const start = after === -1 ? 0 : after;
    return [...keyed.slice(start), ...keyed.slice(0, start)].filter(({ row, key }) => isDue(row, key));
  }

  /**
   * Sweep the due rows, at most MAX_THREADS_PER_POLL, until the signal fires. A row counts as taken when its sweep
   * starts, so one the budget cuts is not first again. → the sweeps cut off or never started
   */
  async function sweepThreads(rows) {
    const due = sweepOrder(rows);
    const take = due.slice(0, MAX_THREADS_PER_POLL);
    const leftOver = due.length - take.length;
    for (let i = 0; i < take.length; i++) {
      if (abortSignal?.aborted) return take.length - i;
      const { row, key } = take[i];
      threads.state.last = key;
      threads.state.rechecks.set(key, { at: now(), mentioned: row?.direct_mention === true });
      try {
        await sweepThread(row);
      } catch (err) {
        if (isCutOff(err)) return take.length - i;
        if (err instanceof HeldError) continue; // said already (noteHeld)
        if (err?.status === 404) {
          logLimited(`gone:${row?.thread_id}`, GONE_LOG_MS, `thread ${threadName(row?.thread_id)} is listed unread but answers 404 (deleted since): skipped`);
        } else {
          // At most one line per thread per LIST_LOG_MS: a thread that cannot heal (a comment with no id) stays listed.
          logLimited(`failed:${row?.thread_id}`, LIST_LOG_MS, `thread ${threadName(row?.thread_id)} was not swept: ${String(err)}`);
        }
      }
    }
    // A cut the last mark swallowed ends the loop by itself: the stop line is the phase's one line then (TH2).
    if (leftOver > 0 && !abortSignal?.aborted) logLimited("left", LIST_LOG_MS, `${leftOver} ${leftOver === 1 ? "thread" : "threads"} left for the next poll (at most ${MAX_THREADS_PER_POLL} a poll)`);
    return 0;
  }

  /** A thread named by its peer, or as given when it is not an id Comms makes. */
  function threadName(id) {
    try {
      return `thread:${toPeer(id)}`;
    } catch {
      return `"${String(id).slice(0, 40)}" (not a thread id)`;
    }
  }

  return {
    /**
     * One sweep of the unread conversations. Once the signal has fired, no further sweep starts, no gap is posted
     * again, the cut sweep moves no cursor past what it had queued, and the whole poll logs one line (stopPoll). The
     * unread list needs no check of its own: the client rejects any call after the signal with its reason.
     */
    async pollOnce() {
      let rows;
      try {
        rows = await client.getUnreadConversations(abortSignal);
      } catch (err) {
        if (isCutOff(err)) return stopPoll("unread conversations not read");
        throw err;
      }
      const left = await sweepEach(rows);
      if (abortSignal?.aborted) return stopPoll(`${left} conversation ${left === 1 ? "sweep" : "sweeps"} left`);
      await reports.retryGaps();
    },

    /**
     * One sweep of the unread threads (comms-plugin-555), after the DM tick. Once the signal fires, no further sweep
     * starts and the phase logs one line; a cut sweep moves no cursor past what it had queued.
     */
    async pollThreads() {
      if (!threads) return;
      let rows;
      try {
        rows = await client.getUnreadThreads(abortSignal);
      } catch (err) {
        if (isCutOff(err)) return stopThreads("unread threads not read");
        // Contained (spec Design 1): a 5xx after the ladder, an SDK refusal, the package missing. DMs go on.
        logLimited(`list:${String(err)}`, LIST_LOG_MS, `the unread threads could not be read: ${String(err)}`);
        return;
      }
      const left = await sweepThreads(Array.isArray(rows) ? rows : []);
      if (abortSignal?.aborted) stopThreads(`${left} thread ${left === 1 ? "sweep" : "sweeps"} left`);
    },
  };

  /** The thread phase's one line once its signal has fired: its budget, or shutdown. */
  function stopThreads(left) {
    log(`thread phase stopped (${String(abortSignal.reason)}): ${left}`);
  }
}
