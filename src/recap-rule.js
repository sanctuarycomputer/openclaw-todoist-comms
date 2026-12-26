// What a cron recap is (comms-plugin-683). A job posts its report with the message tool and then ends with a note that it
// did: "Digest posted to thread <peer>." Posted, that note is noise, so sendToComms holds it back.
//
// A recap is a claim that something was delivered, naming the place (or "already posted"), and nothing more. So the rule is a small grammar, and
// every clause of the text must fit it. One that doesn't (news, a question, a failure, a wording not known here) and the
// whole text is posted. Nothing here lists failures: to be posted, a text needs only one word that isn't a recap's own.
//
// The rule reads the text alone. A cron delivery and the agent's message tool reach sendToComms alike, and it holds for both.

const MAX_CHARS = 1500;

/** @param {string[]} forms */
const any = (...forms) => `(?:${forms.join("|")})`;

// A place is replaced by a mark before the text is cut into clauses, so that its own punctuation cuts nothing.
const PLACE = "\u0001"; // says which place
const VAGUE = "\u0002"; // "the thread", "the owner's DM": says no place, so a claim with this alone proves nothing
const WHERE = `[${PLACE}${VAGUE}]`;

const KIND = any("conversation", "conv", "dm", "thread");
const SERVICE = any("todoist comms", "comms");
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
const EVIDENCE = new RegExp(`${PLACE}|\\b${BEFORE}\\b`, "iu");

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

/**
 * Whether a send only says that something was already delivered, and where. Any clause that says more makes it false, and
 * the send is posted whole.
 * @param {unknown} text
 */
export function isCronMetaRecap(text) {
  const s = typeof text === "string" ? text.trim() : "";
  if (!s || s.length > MAX_CHARS) return false;
  let claimed = false;
  for (const line of s.replace(/^❌\s*/u, "").split("\n")) {
    const plain = line.replace(/\*\*|[✅✔☑]\u{FE0F}?/gu, "").replace(/\s+/g, " ").trim();
    const label = claimed ? TALLY_LABEL.exec(plain)?.[0] : undefined;
    const said = label ? plain.slice(label.length).replace(BY_GRADE, "") : plain.replace(PLACES, PLACE).replace(VAGUE_PLACES, VAGUE);
    for (const part of said.split(CLAUSE_END)) {
      const words = part.trim();
      if (!words) continue;
      if (label ? TALLY.test(words) : BESIDE.test(words)) continue;
      if (label || !CLAIM.test(words)) return false;
      if (EVIDENCE.test(words)) claimed = true;
    }
  }
  return claimed;
}
