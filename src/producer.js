// Transport-only sweep of the unread conversations: every message for the bot is enqueued by id. The policy here is
// who is read and answered at all (the DM gate, the bot's own rows, other bots, allowFrom, muted peers); everything
// else is the consumer's.
// The API's base58 conversation id stays in this file's calls to the client: what is queued, stored or logged about a
// conversation carries its hex peer (contract comms-channel 1.0 §4).
// Cursor = refetch bound only. Invariant: it advances only after the enqueue batch is durably persisted, so nothing
// below a cursor is un-enqueued.
import { toPeer } from "../comms-api/ids.js";
import { newInboundItems, advanceCursor } from "./routing.js";
import { named } from "./dms.js";
import { PAGE_SIZE, readForward, readNewest } from "./pages.js";

// Bound on how much history one poll walks per conversation. A truncated poll is not lossy: the cursor only advances
// over pages that were fetched and enqueued, so the next poll resumes exactly where this one stopped.
export const MAX_PAGES_PER_POLL = 10;

// Link previews share the attachments list; only files count. A number only, so queue.json never holds a file name or link.
const fileCount = (attachments) => (Array.isArray(attachments) ? attachments.filter((a) => typeof a?.file_name === "string" && a.file_size != null).length : 0);

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./dms.js").createDms>} deps.dms the DM gate: nothing else is read
 * @param {(senderId: number) => boolean} deps.admits whether the bot answers this person
 * @param {ReturnType<typeof import("./dm-reports.js").createDmReports>} deps.reports pages that don't add up
 * @param {ReturnType<typeof import("./bot-senders.js").createBotSenders>} deps.botSenders
 * @param {ReturnType<typeof import("./mutes.js").createMuteList>} [deps.mutes] omitted = nothing is muted
 * @param {(item: object, signal?: AbortSignal) => Promise<void>} [deps.fastAck]
 *   Best-effort "we've seen you" side effect, fired once per newly-enqueued, non-backlog item right after its batch
 *   is durably persisted, so the ⏳ a person waits for doesn't depend on queue depth. The injected implementation
 *   decides which items get a reaction. Defaults to a no-op.
 */
export function createProducer({ client, queue, cursors, botUserId, freshSinceTs, now, log, abortSignal, dms, admits, reports, botSenders, mutes, fastAck = async () => {} }) {
  const isBacklog = (firstSight, postedTs) => firstSight && !(typeof postedTs === "number" && postedTs >= freshSinceTs);
  /** A call cut off by this poll's own signal: the client rejects it with the signal's reason (comms-api/client.js). */
  const isCutOff = (err) => abortSignal?.aborted === true && err === abortSignal.reason;

  /**
   * Drop what is never answered. The cursor still moves over it (advanceCursor reads the raw page). `member` is the
   * DM's one other person: a row by anyone else is nobody's, even an id in allowFrom.
   */
  async function answerable(items, member) {
    if (!items.length) return items;
    await botSenders.prime(items.map((it) => it.senderId), abortSignal);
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
      if (!admits(it.senderId)) {
        notAllowed.push(it.senderId);
        return false;
      }
      if (mutes?.isMuted(it.peerId)) {
        mutes.noteDropped(it);
        return false;
      }
      return true;
    });
    // One line per rule, so an id in allowFrom dropped by the member rule is never read as missing from allowFrom.
    for (const [ids, why] of [[notMember, "not the DM's member"], [notAllowed, "not in allowFrom"]]) {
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
  async function enqueueAcked(items, member) {
    const fresh = (await answerable(items, member)).filter((it) => !queue.has(it.id));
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
        log(`conversation ${named(id)} was not swept: ${String(err)}`);
      }
    }
    return 0;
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
  };
}
