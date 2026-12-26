// What a cron recap is (comms-plugin-683). A job posts its report with the message tool and then ends with a note that it
// did: "Digest posted to thread <peer>." Posted, that note is noise, so sendToComms holds it back.
//
// A recap is a claim that something was delivered, naming the place (or "already posted"), and nothing more. So the rule is a small grammar, and
// every clause of the text must fit it. One that doesn't (news, a question, a failure, a wording not known here) and the
// whole text is posted: it needs only one word that isn't a recap's own, so no list of failures has to be complete.
// Under the grammar the rule before it stays as a floor (heldBefore), which can only post more.
//
// The rule reads the text alone. A cron delivery and the agent's message tool reach sendToComms alike, and it holds for both.

const MAX_CHARS = 1500;

/** @param {string[]} forms */
const any = (...forms) => `(?:${forms.join("|")})`;

// A place is replaced by a mark before the text is cut into clauses, so that its own punctuation cuts nothing.
const PLACE = "\u0001"; // says which place
const VAGUE = "\u0002"; // "the thread", "the owner's DM": says no place, so a claim with this alone proves nothing
const COMMS = "\u0003"; // Comms, and no place in it
const WHERE = `[${PLACE}${VAGUE}${COMMS}]`;
const NAMES_PLACE = new RegExp(`[${PLACE}${COMMS}]`, "u");
const NAMES_PLACE_ALL = new RegExp(NAMES_PLACE, "gu");

const KIND = any("conversation", "conv", "dm", "thread");
const SERVICE = any("todoist comms", "comms");
const IS_COMMS = new RegExp(`^${SERVICE}$`, "iu");
const QUOTE = "[`\"'*]{0,3}";
/** A Comms peer, or the number the older service gave a place. A longer run of hex is neither. */
const ID = `${QUOTE}(?:[0-9a-f]{32}|\\d{6,})\\b${QUOTE}`;
/** A channel as they are named here: "G3D: Hiring". */
const CHANNEL = "(?-i:\\p{Lu}[\\p{Lu}\\p{N}]{1,2}: \\p{Lu}\\p{L}*(?: \\p{Lu}\\p{L}*){0,3})";
/** "thread:<id>", "todoist-comms:thread:<id>", "the Comms thread <id>", "Comms thread (<id>)", "G3D: Hiring thread <id>". */
const NAMED = `${QUOTE}(?:the )?(?:correct )?(?:[a-z-]+:|${SERVICE} |(?-i:\\p{Lu}\\p{L}*) |${CHANNEL} )?${KIND}[: ]{1,2}\\(?${ID}\\)?(?: \\(${CHANNEL}\\))?`;
/** "the correct destination", "the job's Deliver To field". */
const TARGET = `(?:the )?${any("(?:correct|designated) (?:destination|target|thread|conversation|dm)", "deliver[- ]to(?: (?:target|thread|field|destination))?")}`;
const PLACES = new RegExp(`(?<![\\w:/-])${any(`${TARGET}(?: \\(${NAMED}\\))?`, NAMED, `(?<=\\bto )${SERVICE}`)}(?![\\w/-])`, "giu");
const VAGUE_PLACES = new RegExp(`(?<![\\w:/-])the (?:owner['’]s )?${KIND}(?![\\w/-])`, "giu");

const REPORT = any("digest", "report", "summary", "recap", "message", "update", "review", "reminder", "brief", "post", "notes", "numbers", "budget", "results");
/**
 * The words a report or a job is called by here, from the jobs' own names. The list is closed: any other word there may say
 * something of the report ("the wrong report", "Partial Digest", "Error: Digest …"), and a capital doesn't tell a name from
 * that. A job named with a new word has its recaps posted until the word is added.
 */
const CALLED = `(?:${any(
  "daily", "weekly", "monthly", "quarterly", "q[1-4]", "final", "status", "team", "run", "job", "task", "sweep", "grading",
  "ads", "batch", "booking", "bug", "challenges?", "code", "creative", "github", "grade", "health", "hygiene", "leads?", "logs", "memory", "meta",
  "milestone", "movements", "network", "notion", "observations", "observe", "prune", "reconciliation", "resourcing", "signals", "system", "vercel", "vet",
)}:? )`;
/** What a job delivers: "the weekly report", "the Q4 numbers", "Observations Digest", "Meta Ads: Weekly Report". */
const THING = any(`(?:(?:the|this|that|your|my|an?|today['’]s) )?${CALLED}{0,6}${REPORT}`, "it", "this", "that");
/** A job: "Batch Grade Creative Network", "Weekly review", "the job", or an observer by the service it reads. */
const JOB = any(`(?:(?:the|this) )?(?:${CALLED}|${REPORT} ){1,8}`, "observe: \\p{L}+ ");
const OVER = any("done", "complete", "completed", "finished", "wrapped up");

const DELIVERED = any("delivered", "posted", "sent", "shared");
const ADVERB = "(?:(?:already|successfully|now|just) )?";
const ASKED = `(?: as (?:required|specified|you asked)(?: (?:by|in) the job['’]s (?:cron delivery contract|${WHERE}))?)?`;
const HOW = "(?: successfully| via the message tool| in my previous turn)?";
const TO = `(?: successfully)? (?:to|in|on|with) ${WHERE}${ASKED}${HOW}`;

/** "already posted": a claim even where it names no place, because it says the post was made before this one. */
const BEFORE = "already (?:been )?(?:posted|delivered)";
const EVIDENCE = new RegExp(`${NAMES_PLACE.source}|\\b${BEFORE}\\b`, "iu");

/** @param {string[]} forms */
const clause = (...forms) => new RegExp(`^${any(...forms)}$`, "iu");
/** The claim: "Digest posted to …", "The report's already been posted to …", "I've shared the digest in …". */
const CLAIM = clause(
  `${THING}(?:['’]s| is| was| has| have)? ${ADVERB}(?:been )?${ADVERB}${DELIVERED}${TO}`,
  `(?:I(?:['’]ve| have)? )?${ADVERB}${DELIVERED}(?: ${THING})?${TO}`,
  `(?:${THING}(?:['’]s| is| was| has| have)? )?${BEFORE}`,
);
/** What a recap says beside its claim: that the run is over, that the bot won't post twice, how many posts there were. */
const BESIDE = clause(
  "understood", "got it", "all done", DELIVERED,
  `(?:${JOB})?${OVER}(?: as (?:specified|required)| for this (?:cycle|run|week))?`,
  "that reply above completed the delivery",
  "(?:so )?no (?:separate|further|other) (?:message|post|reply) (?:is )?needed(?: here)?",
  "nothing (?:further|more|else) (?:was |is )?(?:sent|posted|needed)", "(?:so )?there is nothing(?: more| else)? to do",
  `(?:so )?(?:it was |i have )?not ${DELIVERED}(?: it)? again`, `(?:so )?i haven['’]t ${DELIVERED} it again`, "(?:so )?i won['’]t (?:post|send|deliver) it again",
  "\\d{1,4} (?:qualifying )?candidates posted individually", `plus ${THING}`,
);
/** The run's own tally, on a line after the claim: counts of what it did, or that it went well. Any other word there is news. */
const TALLY_LABEL = /^(?:(?:run )?(?:summary|recap)|result):\s*/iu;
const TALLY = clause(
  "success",
  `(?:\\d{1,6}|no) (?:(?:new|fresh|job-failure) |${CALLED}){0,4}(?:findings|proposals|candidates) (?:filed|graded|skipped)(?: this run)?`,
  `(?:graded|skipped) \\d{1,6}(?: candidates)?`, "queue \\d{1,6} remaining",
);
/** "(4⭐: 10, 3⭐: 12)": counts by grade. */
const BY_GRADE = / ?\((?:\d⭐: \d+(?:, )?)+\)/gu;

/** Where one clause ends: a mark or a dash, "and", or the colon after a place or at the end of the line. A "?" ends none. */
const CLAUSE_END = new RegExp(`[.!;,]+(?=\\s|$)|\\s+[—–-]+\\s+|[—–]|\\s+and\\s+|(?<=${WHERE}):|:$`, "u");

// The rule before this one read a text's first paragraph for these. It stays as a floor: a bare note it posted is still
// posted, but for the five forms below. Holding more of what is posted needs the owner's word first.
const OPENED = /^(?:[^\p{L}\p{N}\s]+\s*)?(?:(?:Delivered|Run complete|Understood|Got it|Digest delivered|Report delivered|Summary delivered|Already (?:posted|delivered)|The (?:report|digest|summary|message)(?:'s| is| was| has been)? already)\b|[^\n—–-]{0,80}?\b(?:done|complete|completed|finished)\b\s*[—–:-]\s*(?:posted|delivered|already|report (?:already )?(?:posted|delivered)|summary (?:already )?(?:posted|delivered)))/iu;
const NAMED_BEFORE = /\b(already (been )?(posted|delivered)|delivered to (the )?(correct|designated|deliver[- ]to)|posted to (the )?(correct|designated|deliver[- ]to)|Deliver[- ]To (target|thread|field|destination)|delivered — |delivered to (todoist )?comms\b|(?:conv(?:ersation)?|dm|thread)[:\s\x60"'*]{1,4}[0-9a-f]{32}\b|thread:? ?\d{6,})/i;
const FAILED = /\b(?:fail\w*|error\w*|timed?[- ]?out|aborted|crashed|bounced|closed|refused|rejected|declined|denied|forbidden|blocked|unable|unsuccessful|undelivered|unsent|cannot)\b/i;
const DENIED = /\b(?:no|not|never|nothing|nobody|none)\b|n['’]t\b/i;
const NOT_TWICE = /\balready (?:been )?(?:delivered|posted|sent|shared)\b|(?:\b(?:not|never|nothing)|n['’]t)(?: \w+){0,2} (?:again|further)\b/i;
const OVER_FIRST = /\b(?:done|complete|completed|finished|wrapped up)\b/i;
// Apart, for their flags differ: with u, i also reads a long s as an s.
const SAID_FIRST = /\b(?:delivered|posted|sent)\b/i;
const SHARED_FIRST = /^(?:[^\p{L}\p{N}\s]+\s*)?(?:I(?:['’]ve| have)? )?shared (?:the|this|that|it|your|a|an|today['’]s)\b[^,;:]*\b(?:in|to|with|on) (?:the )?(?:todoist )?(?:comms )?(?:conv(?:ersation)?|dm|thread)\b/iu;

/** @param {string} text */
const firstSentence = (text) => text.split(/(?<=[.!])\s+/)[0];
/**
 * Whether the rule before this one held `text`, for a text that the grammar above accepts.
 * @param {string} text
 * @param {number} left how many characters of the text as written `text` has left out; they count toward the lengths
 */
function heldBefore(text, left = 0) {
  const first = text.split(/\n\s*\n/)[0].replace(/\s+/g, " ");
  if (first.length + left > 400 || !NAMED_BEFORE.test(first) || FAILED.test(first)) return false;
  if (DENIED.test(first) && !NOT_TWICE.test(first)) return false;
  const sentence = firstSentence(first);
  return OPENED.test(first) || OVER_FIRST.test(sentence) || (sentence.length + left <= 200 && (SAID_FIRST.test(sentence) || SHARED_FIRST.test(sentence)));
}

/** The five forms this rule holds and the rule before it posted, each as that rule would have known it; the first is in isCronMetaRecap. */
const NOTHING_ELSE = clause("(?:so )?nothing (?:more|else) (?:was |is )?(?:sent|posted|needed)", "(?:so )?there is nothing(?: more| else)? to do");
const ONLY_COMMS = new RegExp(`\\b(posted|sent)\\b(.*) to ${COMMS}`, "iu");
const NAMED_FAILED = new RegExp(`^(observe: )((?=${FAILED.source})\\p{L}+) `, "iu");
/** One clause of the grammar, its places still marks; never shorter than it was, for the lengths. @param {string} words */
const asBefore = (words) => words
  .replace(ONLY_COMMS, `$1$2, delivered to ${COMMS}`)
  .replace(/\bshared with\b(.*)/iu, "posted to$1 x")
  .replace(NAMED_FAILED, (_, observe, name) => `${observe}${"x".repeat(name.length)} `);

/** A paragraph without the one mark before its first word and the tick at its end. @param {string} paragraph */
const bare = (paragraph) => paragraph.replace(/\s+/g, " ").trim().replace(/^[❌✅✔☑]\u{FE0F}? (?=\p{L})/u, "").replace(/ ?[✅✔☑]\u{FE0F}?$/u, "");
/**
 * Whether a paragraph has no mark that the grammar passes over and the rule before read: bold, a tick, a cross. One mark before the
 * first word and a tick at the end said nothing to that rule either.
 * @param {string} paragraph
 */
const unmarked = (paragraph) => !["**", "✅", "✔", "☑", "❌"].some((mark) => bare(paragraph).includes(mark));

/**
 * Reads one paragraph by the grammar: null when a clause says more than a recap does. `was` is the paragraph as the rule before
 * would have known it.
 * @param {string} paragraph
 * @param {boolean} claimed whether a paragraph before made the claim
 */
function read(paragraph, claimed) {
  let place = false, was = "", end = "";
  for (const line of paragraph.split("\n")) {
    const plain = line.replace(/\*\*|[✅✔☑]\u{FE0F}?/gu, "").replace(/\s+/g, " ").trim();
    const label = claimed ? TALLY_LABEL.exec(plain)?.[0] : undefined;
    if (label) {
      if (!plain.slice(label.length).replace(BY_GRADE, "").split(CLAUSE_END).every((part) => !part.trim() || TALLY.test(part.trim()))) return null;
      was += `${end} ${plain}`;
      end = "";
      continue;
    }
    /** @type {string[]} */
    const places = [];
    /** @type {string[]} */
    const vague = [];
    const said = plain
      .replace(PLACES, (name) => { places.push(name); return IS_COMMS.test(name) ? COMMS : PLACE; })
      .replace(VAGUE_PLACES, (name) => { vague.push(name); return VAGUE; });
    const ends = [...said.matchAll(new RegExp(CLAUSE_END, "gu"))].map((m) => m[0]);
    for (const [i, part] of said.split(CLAUSE_END).entries()) {
      const words = part.trim();
      if (words && !BESIDE.test(words)) {
        if (!CLAIM.test(words)) return null;
        if (EVIDENCE.test(words)) claimed = true;
        if (NAMES_PLACE.test(words)) place = true;
      }
      // "Nothing else was posted" is left out and a full stop stands for it, so that what was apart stays apart.
      if (NOTHING_ELSE.test(words)) { end = was ? "." : ""; continue; }
      was += `${end} ${asBefore(words).replace(NAMES_PLACE_ALL, () => places.shift() ?? "").replaceAll(VAGUE, () => vague.shift() ?? "")}`;
      end = ends[i] ?? "";
    }
  }
  return { claimed, place, was: (was + end).trim() };
}

/**
 * Whether a send only says that something was already delivered, and where. Any clause that says more makes it false, and
 * the send is posted whole. So does a bare note the rule before this one posted, outside the five forms.
 * @param {unknown} text
 */
export function isCronMetaRecap(text) {
  const s = typeof text === "string" ? text.trim() : "";
  if (!s || s.length > MAX_CHARS) return false;
  const paragraphs = s.split(/\n\s*\n/);
  const all = [];
  for (const p of paragraphs) {
    const one = read(all.length ? p : p.replace(/^❌\s*/u, ""), all.at(-1)?.claimed ?? false);
    if (!one) return false;
    all.push(one);
  }
  const at = all.findIndex((one) => one.claimed);
  if (at < 0) return false;
  if (heldBefore(s)) return true;
  // A text with one of the characters that places are swapped for can't be put back as it was.
  if ([PLACE, VAGUE, COMMS].some((mark) => s.includes(mark))) return false;
  // The long s and the Kelvin sign: the patterns of the forms read them as s and k, most of the rule before's didn't.
  if (/[\u017f\u212a]/.test(s)) return false;
  // The lengths are read on the text as written: neither a form nor a mark taken out makes a long one short.
  const own = paragraphs[at].replace(/\s+/g, " ");
  if (!paragraphs.slice(0, at + 1).every(unmarked) || own.length > 400 || firstSentence(own).length > 200) return false;
  // The first form: the claim's paragraph comes after others. It names a place and is a recap by itself, and they deny nothing.
  if (at > 0 && (!all[at].place || all.slice(0, at).some((one) => DENIED.test(one.was)))) return false;
  const left = paragraphs.slice(0, at + 1).reduce((n, p) => n + p.replace(/\s+/g, " ").length - bare(p).length, 0);
  return heldBefore(all[at].was, left) && heldBefore(all.map((one) => one.was).join(" "), left);
}
