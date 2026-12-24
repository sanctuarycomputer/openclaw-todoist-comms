// Pure routing logic for the Comms channel. No SDK or network coupling so it can
// be unit-tested in isolation. These functions decide WHETHER and HOW Stacksbot
// should respond to a given Comms unread item, and how to advance read cursors.

/**
 * Parse an outbound target into {kind,id}, with or without "todoist-comms:" in front (contract comms-channel 1.2 §6):
 * "conv:<peer>" or "dm:<peer>" is a conversation, "thread:<peer>" a thread (comms-plugin-576). The peer is the id as 32
 * lowercase hex characters (§4). `dm:` stays because openclaw sends a DM turn's deliveries to its OriginatingTo, which
 * is "dm:<peer>" (src/inbound.js): §6 names it since 1.2, as the DM's other name.
 * @returns {{kind: "conv"|"thread", id: string}}
 */
export function parseTarget(to) {
  const raw = String(to).trim().replace(/^todoist-comms:/, "");
  const m = /^(conv|dm|thread):([0-9a-f]{32})$/.exec(raw);
  if (!m) throw new Error(`todoist-comms: invalid target "${to}" (expected conv:<peer> or thread:<peer>, the id as 32 lowercase hex characters)`);
  return { kind: m[1] === "thread" ? "thread" : "conv", id: m[2] };
}

/**
 * Resolve the outbound target: an explicit `to` wins; otherwise fall back to the
 * channel's configured `defaultTo`. Throws if neither is present. `defaultTo` is the ops target, so it is a
 * conversation, never a thread (contract comms-channel 1.1 §6).
 * @returns {{kind:"conv"|"thread", id:string}}
 */
export function resolveOutboundTarget(to, defaultTo) {
  const raw = to == null ? "" : String(to).trim();
  if (raw) return parseTarget(raw);
  const fallback = defaultTo == null ? "" : String(defaultTo).trim();
  if (fallback) return convOnly(parseTarget(fallback), "defaultTo", fallback);
  throw new Error("todoist-comms: no delivery target and no channels.todoist-comms.defaultTo configured");
}

/** A target that must be a conversation (defaultTo, criticalTo: contract comms-channel 1.1 §6), or an error naming it. */
export function convOnly(target, name, raw) {
  if (target.kind !== "conv") throw new Error(`todoist-comms: ${name} must be a conv: target, not "${raw}"`);
  return target;
}

/** Rewrite Comms mention markup `[Name](comms-mention://id)` to readable `@Name`. */
export function cleanCommsMarkup(text) {
  if (!text) return "";
  return text.replace(/\[([^\]]+)\]\(comms-(?:group-)?mention:\/\/\d+\)/g, "@$1");
}

/**
 * `text` with no mention markup Comms could act on (comms-plugin-641): a person's or group's whole markup becomes
 * `@Name`, whatever the id, and a mention link left over has its scheme replaced by `@`. For what the bot posts;
 * cleanCommsMarkup is for what it reads. A name is at most 200 characters, so a long line of brackets stays quick.
 */
export function stripMentionMarkup(text) {
  return text
    .replace(/\[((?:[^[\]\\\n]|\\.){0,200})\]\(\s*comms-(?:group-)?mention:\/\/[^)\s]*\s*\)/gi, "@$1")
    .replace(/comms-(?:group-)?mention:\/\//gi, "@");
}

/**
 * Classify a conversation (DM) by participant count.
 * Comms conversations carry a `user_ids` array; 2 participants (bot + one human)
 * is a 1:1 DM, more is a group DM.
 * @returns {"dm"|"groupdm"}
 */
export function classifyConversation(participantCount) {
  return participantCount > 2 ? "groupdm" : "dm";
}

/**
 * Whole mention markup, `[Name](comms-mention://<id>)`, its opening bracket not escaped; the id is group 1. A name holds
 * no unescaped bracket, so a run of `[` with no `]` is read once, never tried from each `[` (task-6 TK1: linear).
 */
const MENTION_MARKUP = /(?<!\\)\[(?:[^[\]\\\n]|\\.)+\]\(comms-mention:\/\/(\d+)\)/g;

/**
 * Whether `content` mentions the bot (comms-plugin-576; 555 TE6, FA2): whole mention markup whose id is the bot's
 * exactly, outside a fenced code block, an inline code span and a line starting `>` (a quote), with neither bracket
 * escaped. A quote is a line, as written, whose first non-space character is `>`. A fence is ``` or ~~~, to its
 * match or, unclosed, to the end; a span is one line. Code is replaced by a
 * space, never joined to what follows, and an escaped backslash is a backslash, so `\\[` opens markup (task-6 TK3).
 * The one mention rule: the producer, the consumer, the ⏳ and the agent's WasMentioned all ask it, so they agree.
 * Independent of Comms' `direct_mention` flag.
 */
export function contentMentionsBot(content, botUserId) {
  if (typeof content !== "string" || !content) return false; // not text: no mention, and never a throw
  const bot = String(botUserId ?? "");
  if (!bot) return false;
  // Quoted lines go first, read as written: stripping code first could make a line look quoted, or hide a quote
  // (task-6b TL1).
  const said = content
    .split("\n")
    .filter((line) => !/^\s*>/.test(line))
    .join("\n")
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/\\\\/g, "  ");
  for (const m of said.matchAll(MENTION_MARKUP)) if (m[1] === bot) return true;
  return false;
}

/**
 * Decide whether to respond to an unread CONVERSATION item.
 * - 1:1 DM  → respond to every new human message (option A: persistent session).
 * - group DM → respond only when Stacksbot is @mentioned.
 * @param {{ kind: "dm"|"groupdm", directMention: boolean }} p
 */
export function shouldRespondToConversation({ kind, directMention }) {
  if (kind === "dm") return true;
  return Boolean(directMention);
}

/**
 * Decide whether to respond to an unread channel THREAD item.
 * Threads are public; respond only when Stacksbot is @mentioned.
 * @param {{ directMention: boolean }} p
 */
export function shouldRespondToThread({ directMention }) {
  return Boolean(directMention);
}

/**
 * Build a transcript (chronological, excluding the trigger item) of recent messages, so the agent gets the
 * surrounding context, not just the one it answers. System rows and deleted ones are left out.
 * The rows come newest first (pages.js), so they are sorted by obj_index before the newest `limit` are taken.
 * @param {Array<{id:any,obj_index?:number,creator_name?:string,content?:string}>} items
 * @param {string|number} triggerId  id of the item being dispatched (excluded)
 */
export function buildTranscript(items, triggerId, limit = 15) {
  return [...(items ?? [])]
    .sort((a, b) => (a.obj_index ?? 0) - (b.obj_index ?? 0))
    .filter((it) => isMessage(it) && String(it.id) !== String(triggerId))
    .slice(-limit)
    .map((it) => ({ name: it.creator_name, content: it.content }));
}

/**
 * Enforce the report-delivery contract: generated posts must OPEN with their
 * `# <Producer> … via [Stacksbot](<url>)` header. Models routinely leak run
 * narration ("I now have the data. Let me compose…") before that header, and
 * prompt discipline has not stopped it — so the outbound path drops anything
 * preceding the first report-header line. Messages with no such header (ordinary
 * conversational replies) pass through untouched, as does a header quoted inside
 * a fenced code block (fences close only on a matching ``` / ~~~ character, and
 * lines indented ≥4 spaces are content, not delimiters — per CommonMark).
 *
 * Known, ACCEPTED alteration: a conversational reply that intros a re-posted
 * report ("Here's the digest you asked about:\n\n# … via [Stacksbot](…)") loses
 * the intro line — the header-first contract is enforced even on re-posts. The
 * report body itself always survives, and the strip is logged by the caller.
 */
export function stripPreHeaderNarration(text) {
  if (!text) return text;
  const lines = text.split("\n");
  let fenceChar = null; // "`" or "~" while inside a fence, else null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const ch = fence[1][0];
      if (fenceChar === null) fenceChar = ch; // open
      else if (ch === fenceChar) fenceChar = null; // matching close only
      continue;
    }
    if (fenceChar === null && /^#\s.*via \[Stacksbot\]\(/.test(line)) {
      if (i === 0) return text;
      return lines.slice(i).join("\n");
    }
  }
  return text;
}

// A real gateway alert is one short paragraph. Anything longer or containing a
// blank line is treated as NOT the bare alert — e.g. an agent reply that OPENS by
// quoting the alert verbatim and then explains. Both bounds fail toward posting
// (worst case: a duplicate alert), never toward losing a message.
const BARE_ALERT_MAX_CHARS = 600;

/**
 * The gateway's bare per-occurrence cron failure alert
 * (`⚠️ Cron job "<name>" failed: <error>` — emitted by openclaw's
 * dispatchCronFailureDestinationNotifications). It is fully redundant: the
 * jobs-status reconciler posts a formatted, deduped `# Job Failure Alert` for the
 * same failure (with job name, link, and transition-based dedup), and repeat
 * failures are already surfaced via the Jobs DB status fields, the Logs ledger,
 * and the daily health review. The outbound path drops this shape — bounded to
 * short, single-paragraph messages so a reply merely QUOTING an alert (followed
 * by structured explanation) can never be swallowed.
 */
export function isBareCronFailureAlert(text) {
  const s = text ?? "";
  if (s.length > BARE_ALERT_MAX_CHARS || s.includes("\n\n")) return false;
  return /^⚠️ Cron job "[^"]+" failed: /.test(s);
}

/**
 * A message with nothing to answer (comms-plugin-507): no text once trimmed and its mention markup cleaned, and no
 * file attached. A count that is not a positive integer is no file, and so is a missing one (an item queued before
 * the count was stored). It is never acked and is skipped as `empty`, so nothing shows it as answered. Content that is
 * not a string is no text: this runs for every queued item at the top of each tick, so it must never throw.
 */
export function isEmptyMessage(item) {
  const text = typeof item?.content === "string" ? item.content : "";
  return !cleanCommsMarkup(text.trim()) && !(Number.isInteger(item?.attachmentCount) && item.attachmentCount > 0);
}

/**
 * The synchronous half of the fast-ack rule: should this freshly-enqueued item get the ⏳
 * that tells a human "seen", and can that be decided without a network lookup?
 *
 * - "ack"       → acknowledge it (the bot is @mentioned, so it will be answered wherever it is)
 * - "none"      → never acknowledge it
 * - "peer-kind" → depends on whether the conversation is a 1:1 DM (open, so acked) or a group
 *                 DM (mention-only, so not) — the caller must await its peer classification.
 *
 * The "none" cases are all forms of "we are not going to answer this, so do not claim we
 * will": first-sight backlog, anything past the replay horizon, and an empty message (no text,
 * no file: the consumer skips it as `empty`). The horizon matters most:
 * paging forward from a stale cursor after a long outage can enqueue hundreds of items the
 * consumer will immediately condemn as `stale`, and in a 1:1 DM (no mention needed) that would
 * otherwise be one sequential reaction call each, run in front of the consumer's tick.
 */
export function fastAckDecision(item, { botUserId, nowMs, replayHorizonMs }) {
  if (item.firstSightBacklog) return "none";
  if (nowMs - (item.postedTs ?? 0) * 1000 > replayHorizonMs) return "none"; // postedTs is seconds
  if (isEmptyMessage(item)) return "none";
  if (contentMentionsBot(item.content, botUserId)) return "ack";
  return item.kind === "conv" ? "peer-kind" : "none"; // threads are mention-only
}

/**
 * One LINE of openclaw's `incomplete_turn` fallback — the placeholder it substitutes when an
 * attempt produced no usable assistant turn (empty response, reasoning-only, length-terminal,
 * provider error). Deliberately the same shape openclaw uses to detect its own placeholder
 * (`normalizeSearchQueryText`, `dist/extensions/active-memory/index.js`): anchored per line,
 * case-insensitive, with the emoji's variation selector optional.
 *
 * openclaw 2026.6.11 emits it from three sites, and the third is why this is per-LINE rather
 * than per-payload:
 *
 *   resolveIncompleteTurnPayloadText (dist/selection-*.js) — the whole payload is either
 *     "⚠️ Agent couldn't generate a response. Note: some tool actions may have already been
 *      executed — please verify before retrying."   (side effects possible)
 *     "⚠️ Agent couldn't generate a response. Please try again."
 *   the reasoning-only-retries-exhausted path (dist/embedded-agent-*.js) —
 *     `terminalToolPresentation.concat("\n\n", "⚠️ Agent couldn't generate a response. …")`,
 *     i.e. REAL tool-presentation text with the placeholder TRAILING it. A `^`-anchored
 *     whole-payload test misses this one entirely.
 *
 * The placeholder is diagnostic scaffolding, not an answer. Delivering it consumes the
 * user's request — the queue records the item `done` because a payload WAS produced — so a
 * transient platform flake silently costs a real message. The apostrophe class is a
 * belt-and-braces widening of openclaw's own regex, in case the host's copy is ever
 * typographic.
 */
export function isIncompleteTurnFallback(line) {
  return /^⚠️?\s*Agent couldn['’]t generate a response/i.test(String(line ?? "").trim());
}

/**
 * Split a delivery payload into what should actually be posted and whether a placeholder was
 * present. A payload that MIXES real content with a trailing placeholder keeps the real
 * content (the human is owed the tool output that did happen) and loses only the placeholder
 * line; a payload that is placeholder-only leaves an empty body, which the caller treats as
 * "this turn produced no answer".
 *
 * Known, ACCEPTED alteration: a genuine reply that quotes the placeholder on its own line
 * loses that line. The rest of the reply is still delivered and the turn still counts as
 * answered, so the cost is one quoted line — against silently burning a request every time
 * openclaw trails the placeholder onto real output.
 *
 * @returns {{body: string, hadFallback: boolean}}
 */
export function stripIncompleteTurnFallback(text) {
  const src = String(text ?? "");
  const lines = src.split("\n");
  const kept = lines.filter((line) => !isIncompleteTurnFallback(line));
  if (kept.length === lines.length) return { body: src, hadFallback: false };
  return { body: kept.join("\n").trim(), hadFallback: true };
}

/**
 * Fold one turn's per-payload delivery outcomes into a verdict: did the human get anything,
 * and if not, is this worth another attempt?
 *
 * Retry ONLY when nothing at all was delivered. A turn that answered and then trailed a
 * placeholder (or lost one block of several) has already served the human, and retrying it
 * would post the real answer a second time — at-least-once beats at-most-once for delivery,
 * but not at the price of duplicate replies to a message that was answered.
 *
 * `failed` outranks `incomplete-turn` as the retry reason: a post that threw is a lost real
 * message, which is the more serious of the two. A payload suppressed for any OTHER reason
 * (the redundant bare cron alert) counts as delivered — dropping it was the intended outcome.
 *
 * @param {Array<{delivered?: boolean, suppressed?: string, failed?: boolean}>} outcomes
 * @returns {{delivered: boolean, retry: null | "delivery-failed" | "incomplete-turn"}}
 */
export function turnDeliveryVerdict(outcomes) {
  let delivered = false;
  let sawIncompleteTurn = false;
  let sawFailure = false;
  for (const outcome of outcomes ?? []) {
    if (outcome?.failed) sawFailure = true;
    else if (outcome?.suppressed === "incomplete-turn") sawIncompleteTurn = true;
    else delivered = true;
  }
  if (delivered) return { delivered: true, retry: null };
  if (sawFailure) return { delivered: false, retry: "delivery-failed" };
  if (sawIncompleteTurn) return { delivered: false, retry: "incomplete-turn" };
  return { delivered: false, retry: null }; // no payloads at all — not this failure mode
}

/** True when a message/comment was authored by Stacksbot itself (self-loop guard). */
export function isSelfAuthored(creatorId, botUserId) {
  return String(creatorId) === String(botUserId);
}

/** Whether a row is a message somebody wrote and Comms still shows: not a system row, not deleted. */
export const isMessage = (row) => (row.system_message ?? null) === null && row.deleted !== true;

/**
 * Given fetched conversation_messages and the last-processed cursor, return the new
 * ones a person wrote, in chronological order: not the bot's own, not a system message,
 * not a deleted one. Comms numbers them by `obj_index`, rising by one per conversation.
 * @param {Array<{obj_index:number, creator:any}>} items
 * @param {number} cursorObjIndex  last processed obj_index (-Infinity for none)
 * @param {string|number} botUserId
 */
export function newInboundItems(items, cursorObjIndex, botUserId) {
  return items
    .filter((it) => typeof it.obj_index === "number" && it.obj_index > cursorObjIndex)
    .filter((it) => !isSelfAuthored(it.creator, botUserId))
    .filter(isMessage)
    .sort((a, b) => a.obj_index - b.obj_index);
}

/** Next cursor value after processing items (highest obj_index seen, incl. self). */
export function advanceCursor(prevCursor, items) {
  return items.reduce(
    (max, it) => (typeof it.obj_index === "number" && it.obj_index > max ? it.obj_index : max),
    prevCursor,
  );
}

/**
 * Cursor to seed on the FIRST sight of a thread/conversation. A thread is only polled
 * once it has a direct @mention, so naively baselining to the latest obj_index swallows
 * that very first mention (it gets treated as backlog and is never answered). Instead,
 * baseline only over items that predate the poller coming online — everything posted at
 * or after `freshSinceTs` stays above the returned cursor and is processed normally, so
 * the first mention in a brand-new thread IS answered. Older backlog (and items with no
 * usable posted_ts, treated as backlog for safety) is still baselined away, so a fresh
 * boot never replies to a pile of historical mentions.
 *
 * `fallbackObjIndex` (the conversation's read-marker index) applies ONLY when no items
 * were fetched: it points at the latest item, so folding it into the baseline when items
 * ARE present swallows a fresh message that shares that index — a brand-new conversation's
 * first message sits at obj_index 0 and must beat the cursor, so the baseline over fetched
 * items starts below 0.
 */
export function firstSightCursor(items, fallbackObjIndex, freshSinceTs) {
  if (!items || items.length === 0) return fallbackObjIndex;
  const backlog = items.filter(
    (it) => !(typeof it.posted_ts === "number" && it.posted_ts >= freshSinceTs),
  );
  return advanceCursor(-1, backlog);
}

/**
 * Build the OpenCLAW routing peer for the envelope/session-key builder. Milestone 1 builds only the first
 * (contract comms-channel 1.0 §5); the group shapes are for milestone 2. `<peer>` is the 32-hex peer.
 *   dm       → direct  : agent:<id>:todoist-comms:direct:dm:<peer>  (persistent, option A)
 *   groupdm  → group   : agent:<id>:todoist-comms:group:conv:<peer>
 *   thread   → group   : agent:<id>:todoist-comms:group:thread:<id>
 * @param {{ kind:"dm"|"groupdm"|"thread", conversationId?:string|number, threadId?:string|number }} p
 * @returns {{ peerKind:"direct"|"group", peerId:string, isGroup:boolean }}
 */
export function routingPeer({ kind, conversationId, threadId }) {
  if (kind === "dm") {
    return { peerKind: "direct", peerId: `dm:${conversationId}`, isGroup: false };
  }
  if (kind === "groupdm") {
    return { peerKind: "group", peerId: `conv:${conversationId}`, isGroup: true };
  }
  return { peerKind: "group", peerId: `thread:${threadId}`, isGroup: true };
}

// A cron-delivered final message is the deliverable itself (AGENTS.md: "whatever
// you end with IS what gets posted"). The recurring leak is the agent tool-posting
// the real report mid-run and then ending with a meta-recap about having done so —
// "Delivered — already posted…", "Run complete — the summary has already been
// posted…", "Understood. The message has already been delivered…" — which the cron
// announce path then posts to the thread as noise (10 in the 9 days to 2026-09-03).
// Bounded the same way as isBareCronFailureAlert: header-less, short, and the FIRST
// paragraph must be about the delivery having already happened. A report (opens with
// the signature header), a one-line "nothing today" deliverable, or an answer that
// merely starts with "Understood —" all fall through and post.
const META_RECAP_MAX_CHARS = 1500;
// The opener tolerates a leading status marker (✅ / ❌ / ⚠️ …) and a short job label
// before a "done|complete|finished — posted|delivered|already" clause: live 2026-09-05
// the cron delivery re-posted "✅ Batch Grade Creative Network done — posted the run
// summary to G3D: Hiring thread 7080480" four seconds after the job's own summary.
const META_RECAP_OPENER = /^(?:[^\p{L}\p{N}\s]+\s*)?(?:(?:Delivered|Run complete|Understood|Got it|Digest delivered|Report delivered|Summary delivered|Already (?:posted|delivered)|The (?:report|digest|summary|message)(?:'s| is| was| has been)? already)\b|[^\n—–-]{0,80}?\b(?:done|complete|completed|finished)\b\s*[—–:-]\s*(?:posted|delivered|already|report (?:already )?(?:posted|delivered)|summary (?:already )?(?:posted|delivered)))/iu;
// A Comms place is evidence as a target ("thread:<peer>") and in words ("thread <peer>", "conversation `<peer>`"); a
// longer run of hex is no peer (comms-plugin-641).
const META_RECAP_EVIDENCE = /\b(already (been )?(posted|delivered)|delivered to (the )?(correct|designated|deliver[- ]to)|posted to (the )?(correct|designated|deliver[- ]to)|Deliver[- ]To (target|thread|field|destination)|delivered — |delivered to (todoist )?comms\b|(?:conv(?:ersation)?|dm|thread)[:\s\x60"'*]{1,4}[0-9a-f]{32}\b|thread:? ?\d{6,})/i;

/**
 * True for a header-less cron final message whose first paragraph says the real
 * deliverable was ALREADY posted (the double-post recap). Fails toward posting.
 */
export function isCronMetaRecap(text) {
  const s = typeof text === "string" ? text.trim() : "";
  if (!s || s.length > META_RECAP_MAX_CHARS) return false;
  if (/^#\s.*via \[Stacksbot\]\(/m.test(s)) return false; // carries (or contains) a real report header
  const first = s.split(/\n\s*\n/)[0].replace(/\s+/g, " ");
  if (first.length > 400) return false; // real content, not a recap line
  if (!META_RECAP_EVIDENCE.test(first)) return false;
  if (META_RECAP_FAILURE.test(first)) return false;
  if (META_RECAP_DENIAL.test(first) && !META_RECAP_NOT_TWICE.test(first)) return false;
  if (META_RECAP_OPENER.test(first)) return true;
  // Live 2026-09-05 14:03Z: "✅ <job> done — grading run complete for this cycle. Delivered
  // to <the service> thread 7080480 …" — the completion clause and the delivery evidence sat in
  // different sentences. A first SENTENCE that declares completion, with delivery evidence
  // anywhere in the (short) first paragraph, is the same recap.
  const firstSentence = first.split(/(?<=[.!])\s+/)[0];
  if (META_RECAP_COMPLETION.test(firstSentence)) return true;
  // Live 2026-09-06 12:03Z: "Observations Digest delivered to thread 7882650." — opens with
  // the job name, no completion word; the first sentence IS the delivery claim. A short first
  // sentence whose verb is delivered/posted/sent, with the evidence already matched, is the
  // recap. (A real report never starts by saying where it was delivered; it carries a header.)
  return firstSentence.length <= 200 && (META_RECAP_DELIVERY_VERB.test(firstSentence) || META_RECAP_SHARED.test(firstSentence));
}
const META_RECAP_COMPLETION = /\b(?:done|complete|completed|finished|wrapped up)\b/i;
const META_RECAP_DELIVERY_VERB = /\b(?:delivered|posted|sent)\b/i;
/** "Shared the digest in thread …", "I've shared it to …": an opening that says what was shared and where (comms-plugin-641). */
const META_RECAP_SHARED = /^(?:[^\p{L}\p{N}\s]+\s*)?(?:I(?:['’]ve| have)? )?shared (?:the|this|that|it|your|a|an|today['’]s)\b[^,;:]*\b(?:in|to|with|on) (?:the )?(?:todoist )?(?:comms )?(?:conv(?:ersation)?|dm|thread)\b/iu;
/**
 * A delivery that didn't happen must be heard, so a first paragraph with any word of failure or denial is no recap,
 * whatever it opens with (comms-plugin-641). A denial is excused where the text says it was already posted, or where
 * "again" or "further" comes within two plain words of it ("so not sent again"; "not posted — I'll try again" is a
 * failure). A word of failure never is. The price is that a recap saying "no new findings" is posted.
 */
const META_RECAP_FAILURE = /\b(?:fail\w*|error\w*|timed?[- ]?out|aborted|crashed|bounced|closed|refused|rejected|declined|denied|forbidden|blocked|unable|unsuccessful|undelivered|unsent|cannot)\b/i;
const META_RECAP_DENIAL = /\b(?:no|not|never|nothing|nobody|none)\b|n['’]t\b/i;
const META_RECAP_NOT_TWICE = /\balready (?:been )?(?:delivered|posted|sent|shared)\b|(?:\b(?:not|never|nothing)|n['’]t)(?: \w+){0,2} (?:again|further)\b/i;
