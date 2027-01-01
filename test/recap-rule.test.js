// What a recap is (src/recap-rule.js): a claim that something was delivered, naming the place, and nothing more. The
// recaps seen live are in routing.test.js; what a held send does is in outbound.test.js.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { isCronMetaRecap } from "../src/recap-rule.js";

/** One peer starting with a letter, one with a digit. */
const PEERS = ["a19b2f3a7c4d7e8fa1b2c3d4e5f60718", "01a2a0f37c4d7e8fa1b2c3d4e5f60718"];
/** Every text in every spelling of its place, `@` in the text. */
function each(texts, want) {
  for (const p of PEERS) for (const at of [`thread ${p}`, `conversation ${p}`, `thread:${p}`, `conv:${p}`]) for (const text of texts) {
    const said = text.replaceAll("@", at);
    assert.equal(isCronMetaRecap(said), want, said);
  }
}
/** The claim alone is held, so what posts the text is what comes with it. */
const posted = (...texts) => { each(["Digest posted to @."], true); each(texts, false); };
const held = (...texts) => each(texts, true);

test("683: a bare claim naming its place is held", () => {
  held(
    "Posted the digest to @.", "Posted the weekly report to @.", "I've posted the Q4 numbers to @.", "I have shared the Q4 budget in @.",
    "The final report was posted to @.", "Observations Digest delivered to @.", "Weekly review done and posted to @.", "Digest posted to @ ✅",
    "Digest posted to @\nRun complete", "Digest posted to @ as you asked.", "Q4 review posted to @.",
    "Meta ads review posted to @.", "Meta Ads: Weekly Report posted to @.", "Digest posted to `@`.", "Digest posted successfully to @.", "Digest posted to @ successfully.",
    "Digest posted to @ via the message tool.", "Task complete. Digest posted to @.", "❌ Digest posted to @.", "Run complete.\n\nDigest posted to @.", "Digest posted to the owner's DM. Already posted to @.",
    "❌ Run complete.\n\nDigest posted to @.", "Q4 budget shared with @.", "Digest posted to @. There is nothing to do.", "Digest posted to @. Nothing else was posted.",
  );
  assert.equal(isCronMetaRecap("Digest sent to Comms."), true);
});

test("683: a claim denied is posted, in the bot's own voice too", () => {
  posted(
    "Not posted to @.", "I have not posted the digest to @.", "I never posted the digest to @.", "Run complete. Not delivered to @.", "The digest was not posted to @.",
  );
});

test("683: news, a decision, a number or a question after the claim posts the whole text (652's finals; 641 FA8)", () => {
  posted(
    "Posted the weekly report to @. Two projects need a decision by Friday.",
    "Heads up: I've posted the Q4 numbers to @ and they look off by 12%.",
    "I have shared the Q4 budget in @. Can you review it by Friday?",
    "Shared the draft in @ — please review and tell me which option you want.",
    "I posted the notes in @. Hugh, please confirm the budget by Friday.",
    "I sent the invoice summary to @ as you asked, and flagged the two overdue ones.",
    "Digest posted to @. 3 findings filed.", "Digest posted to @: the launch moves to May.", "Digest posted to @?",
    "Digest posted to @.\n\nThe Stripe sync is down.", "Digest posted to @\nThe Stripe sync is down",
  );
});

test("683: a failure told by a status code or by a word nobody listed is posted (652's finals; 641 FA8, FB2)", () => {
  posted(
    "Run complete. Got a 403 from @ when posting the summary.", "Run complete. Got HTTP 500 from @ while posting.",
    "Run complete. Posting to @ hit timeouts.", "Run complete. Posting to @ kept timing out.", "Run complete. The post to @ glitched.",
    "Digest posted to @. 403.", "Digest posted to @ (403 Forbidden).", "Digest posted to @, partly.", "Digest posted to @ with two sections missing.",
    "Digest posted to @. Almost done.", "Digest posted to @. Digest Not Finished.",
    "The job failed. Digest posted to @.", "Digest posted to @. Not sent.", "Digest partially posted to @.", "⚠️ Digest posted to @.", "Digest posted to @ ❌",
    "Digest posted to @. Not done.", "Digest posted to @. Nothing was sent.", "Digest posted to @.\n❌ Run complete.",
  );
});

test("683: an answer that opens with the bot's own sharing is posted (641 TG3)", () => {
  posted(
    "I have shared your question in @ and she says yes.", "I've shared your question with Ada in @ and she says the budget is approved for 40k.",
    "Shared this with the team in @: the launch moves to May. Reasons below.",
  );
});

test("683: \"again\" excuses no denial; only a claim made beside it does (641 FB1, FB3)", () => {
  posted(
    "The digest was not posted to @ and I will not try again.", "The digest was not posted to @ and I won't try again.",
    "Nothing was posted to @. I have not tried again.", "The digest could not be posted to @; not trying again until Monday.",
    "The digest for @ was not delivered again.", "Digest posted to @. I have posted it again.",
    "No digest was sent again to @.", "Nobody was sent the digest again in @.", "None of the digest was sent again to @.",
    "Digest posted to @. No digest sent again.", "Digest posted to @. Nobody was told again.", "Digest posted to @. None was sent again.",
  );
  held("Digest posted to @, so not sent again.", "Digest posted to @. I haven't posted it again.", "Digest posted to @. Nothing further was sent.",
    "Digest posted to @, so I won't post it again.", "Digest already posted to @, so no further message is needed.");
});

test("683: a word that says something of the report or the job is news", () => {
  posted(
    "I posted the wrong report to @.", "Empty digest posted to @.", "Posted a partial summary to @.", "No Digest posted to @.",
    "Partial Digest posted to @.", "Posted the Wrong report to @.", "Error: Digest posted to @.", "Failed: Digest posted to @.", "Stripe Sync Partially Complete. Digest posted to @.",
    "Posted the report without the budget to @.", "Failed review done, posted to @.", "Digest posted to @. Half finished.",
  );
});

test("683: after the claim, a line labelled as the run's tally is held only while it is nothing but a tally", () => {
  held(
    "Digest posted to @.\n\nSummary: 3 fresh findings filed.", "Digest posted to @.\n\nRun summary: No new Challenge proposals filed this run.",
    "Digest posted to @.\n\n**Result:** ✅ Success.", "Digest posted to @.\nRun recap: graded 49 candidates (4⭐: 10, 3⭐: 12), skipped 0, queue 0 remaining.",
    "Digest posted to @.\n\nRecap: graded 0, skipped 49, queue 300 remaining.",
  );
  posted(
    "Digest posted to @.\n\nSummary: two projects need a decision by Friday.", "Digest posted to @.\n\nResult: 3 invoices failed.",
    "Digest posted to @.\n\nSummary: 3 findings filed, one is urgent.", "Digest posted to @.\n\nSummary: 3 lawsuits filed.", "Digest posted to @.\n\nSummary: 3 candidates failed.", "Digest posted to @.\n\nSummary: urgent findings filed.",
    "Digest posted to @.\n\nSummary: no digest sent.", "Digest posted to @.\n\nResult: 403.", "Digest posted to @.\n\nResult: Failed.", "Digest posted to @.\n\nResult: Partial.", "Digest posted to @.\n\nResult success", "Digest posted to @.\n\nResult: Success (after 3 retries).", "Digest posted to @.\n\nSummary: graded 9 candidates (4⭐: 8, one failed).", "Digest posted to @. Summary: 3 findings filed.",
    "Digest posted to @.\n\nSummary: 3 findings filed.\n\nThe Stripe sync is down.", "Summary: 3 findings filed.\n\nDigest posted to @.",
    "Digest posted to @: 9 invoices posted individually.",
  );
});

test("683: with no place named there is no claim to hold, however much it sounds like a recap", () => {
  for (const text of ["Run complete.", "Understood.", "Digest posted.", "The digest was sent.", "Digest posted to the thread.", "I've shared the digest in the thread.", "Digest posted to the owner's DM.", "Digest posted to everyone.", "Digest posted to thread 403.", "Digest posted to thread 40312.", undefined, 7, " "]) {
    assert.equal(isCronMetaRecap(text), false, String(text));
  }
});

test("683: \"already posted\" is a claim with no place named too, and news beside it posts it", () => {
  for (const text of ["Already posted.", "Delivered — already posted.", "Run complete — the summary has already been posted.", "Understood. The message has already been delivered.", "The digest has already been posted to the thread."]) {
    assert.equal(isCronMetaRecap(text), true, text);
  }
  for (const text of ["Already posted. Two projects need a decision by Friday.", "The digest has already been posted, but Stripe is down.", "The digest has not already been posted.", "Already sent.", "The reminder was already sent."]) {
    assert.equal(isCronMetaRecap(text), false, text);
  }
});

test("683: a text over 1500 characters is never a recap, and a long one is read quickly", () => {
  const claim = `Digest posted to thread ${PEERS[0]}.`;
  const long = (n) => `${claim}\n\nSummary: 3 findings filed${" ".repeat(n - claim.length - 28)}.`;
  assert.equal(long(1500).length, 1500);
  assert.equal(isCronMetaRecap(long(1500)), true);
  assert.equal(isCronMetaRecap(long(1501)), false);
  const started = performance.now();
  for (const part of ["Digest ", "A ", "✅ ", "- ", "the thread ", "Observe: ", "G3D: Hiring ", "a", "`\"'"]) {
    isCronMetaRecap(`${claim}\n${part.repeat(Math.floor(1400 / part.length))}`);
  }
  assert.ok(performance.now() - started < 1000, "nine texts built to make the patterns retry");
});

test("683: a bare note posted before this rule is still posted, unless it is one of the five forms it was made to hold", () => {
  posted(
    "Digest posted to @.\nRun summary: No new Challenge proposals filed this run.", "Run complete.\n\nDigest posted to @.\nSummary: No new findings filed.",
    Array(12).fill("Digest posted to @.").join(" "), "Digest posted to @, so no further message is needed.", "No separate message needed. Digest posted to @.",
    "Digest shared in @.", "Digest shared to @.", "I won't post it again. Digest posted to @.", "Plus the summary. Digest posted to @.",
    "Observe: Not done. Digest posted to @.", Array(5).fill("digest posted to @").join(", "),
  );
  for (const p of PEERS) for (const text of [`Closed thread ${p}`, `No thread ${p}`, `G3D: Closed thread ${p}`, `error:thread:${p}`, `thread ${p} (ERR: Failed)`]) {
    assert.equal(isCronMetaRecap(`Digest posted to ${text}.`), false, text);
  }
  for (const text of ["Digest shared to Comms.", "I've delivered the digest to Comms.", "Digest posted in the correct destination.", "I've shared the digest in the correct destination.",
    "Digest sent to Comms conversation 7080480.", `Digest posted to Comms thread (${PEERS[0]}).`, "Sent — digest shared to Comms.", "Sent and shared to Comms.", "Posted\nDigest shared to Comms."]) assert.equal(isCronMetaRecap(text), false, text);
});

test("683: the five forms, each also beside another", () => {
  held(
    "Understood.\n\nDigest posted to @.", "Q4 budget shared with @.", "Digest posted to @. Nothing more is needed.", "There is nothing to do. Digest posted to @.",
    "Observe: Errors finished — report already delivered to @.", "Observe: Errors finished. Digest posted to @.",
    "Run complete.\n\nQ4 budget shared with @. Nothing else was posted.",
  );
  for (const text of ["Digest posted to Comms.", "I've sent the digest to Comms.", "Run complete.\n\nDigest sent to Todoist Comms.", "Digest sent to Comms. There is nothing to do."]) assert.equal(isCronMetaRecap(text), true, text);
});

test("683: what the rule before this one let through, and only the grammar stops", () => {
  // Each was held: an "already", a "not … again" or a "Delivered —" beside it excused it.
  posted(
    "Digest already posted to @. Not sent.", "Digest already posted to @. Not done.", "Digest already posted to @. Nothing was sent.", "Digest already posted to @. Nobody was told again.",
    "The digest was not posted to @ and not sent again.", "I have not posted the digest to @ and I have not posted it again.",
    "Warning: Digest posted to @.", "Digest posted to @. The job stalled.", "Result: Success\nDigest posted to @.",
  );
  for (const text of ["Delivered — all done.", "Delivered — already sent.", "Delivered — digest posted to the thread.", "Delivered — digest posted to thread 40312.", "Delivered — digest posted to thread:0123abcd.", "Digest posted to thread 7080480abc."]) {
    assert.equal(isCronMetaRecap(text), false, text);
  }
});

test("683: only Comms named means Comms and no place in it, however the place is spelled (finals FB1, FB2)", () => {
  const p = PEERS[0];
  for (const text of [
    "Digest sent to Comms  conversation 7080480.", `Digest sent to Comms  thread (${p}).`, "Digest posted to Comms  dm 7080480.", "Digest sent to Comms\tconversation 7080480.",
    "Digest sent to comms:conversation 7080480.", "Digest sent to comms:dm:7080480.", `Digest posted to comms:thread (${p}).`,
    "Sent\n**shared** to Comms.", "Posted in the thread:\nI've **delivered** it to Comms.", "Posted in the thread:\nI've delivered it to Comms.", "Posted\nI've delivered the digest to Comms.",
    "Digest posted **to the correct destination**. Nothing else was posted.",
  ]) assert.equal(isCronMetaRecap(text), false, text);
});

test("683: \"nothing else was posted\" taken out leaves no evidence of its own (finals FA2)", () => {
  for (const text of ["Digest posted to conversation 7080480. Delivered — nothing else was posted.", "Digest posted to conversation 7080480. Delivered — nothing else was posted. Run complete.",
    `Plus the summary. Nothing more is needed — the digest was posted to thread ${PEERS[0]}.`, `Digest posted to Comms thread (${PEERS[0]}). Delivered — there is nothing to do.`]) {
    assert.equal(isCronMetaRecap(text), false, text);
  }
});

test("683: a later paragraph excuses nothing in the one before it (finals FA1, FB3)", () => {
  posted(
    "Digest posted to @.\nRun summary: No new Challenge proposals filed this run.\n\nAlready posted.", "Digest posted to @.\nRun summary: No new Challenge proposals filed this run.\n\nI won't post it again.",
    "Digest posted to @, so no further message is needed.\n\nAlready delivered.", "Digest posted to @, so no further message is needed.\n\nNot sent again.", "Digest shared in @\n\nRun complete",
    "No further message is needed.\n\nDigest already posted to @.", "Run complete.\n\nDigest shared in @.", "I won't post it again.\n\nDigest posted to @.",
    "Not sent again.\n\nDigest posted to @.", "Plus the summary.\n\nDigest posted to @.", "Plus the summary. Nothing else was posted\n\nDigest posted to @.", "Q4 budget shared with @.\n\nSummary: No new findings filed.",
  );
  for (const text of ["Digest posted to the thread.\n\nAlready posted.", "Run complete.\n\nAlready posted."]) assert.equal(isCronMetaRecap(text), false, text);
  held("Run complete.\n\nUnderstood.\n\nDigest posted to @.", "✅ Run complete.\n\nDigest posted to @ ✅\n\n**Result:** ✅ Success.", "❌ Run complete.\n\n✅ Digest posted to @.");
  posted("**Run complete.**\n\nDigest posted to @.", "❌ . Run complete.\n\nDigest posted to @.");
});

test("683: a long note posted for its length stays posted when a form is in it", () => {
  const over400 = `${Array(6).fill(`Weekly digest posted to thread ${PEERS[0]}.`).join(" ")} Nothing else was posted.`;
  assert.ok(over400.length > 400 && over400.length - 25 <= 400, String(over400.length));
  assert.equal(isCronMetaRecap(over400), false);
  const over200 = `${Array(3).fill(`weekly digest posted to thread ${PEERS[0]}`).join(", ")}, nothing else was posted.`;
  assert.ok(over200.length > 200 && over200.length - 26 <= 200, String(over200.length));
  assert.equal(isCronMetaRecap(over200), false);
});

test("683: a word more in a claim's own slots is news (finals FA3)", () => {
  posted("Digest posted to @ as a draft.", "Digest posted to @ late.", "Digest posted to @ incomplete.", "Digest posted to @, plus two invoices are overdue.", "Digest already posted to @. No digest posted to @.");
  assert.equal(isCronMetaRecap("Digest delivered to the designated thread."), true);
});

test("683: a mark the rule before counted keeps a note posted: only one before the first word, or a tick at the end, says nothing", () => {
  posted(
    "❌ . Understood. Digest posted to @.", "✅ . Got it. Digest posted to @.", "❌ ✅ I've shared the digest in @.", "Digest ✅ posted to @. Nothing else was posted.", "Digest posted to @ ✅. Nothing else was posted.",
    "Digest ✔ posted to @. Nothing else was posted.", "Digest ☑ posted to @. Nothing else was posted.",
  );
  for (const text of ["❌ . Already posted.", `Digest posted to thread ✅ \`${PEERS[0]}\`.`, "Digest posted to conversation 7080480. Delivered ✅ — all done.", "Digest delivered to \u0001. I've shared it to Comms.", "**Digest sent to Comms.**",
    "Digest sent to Comms.\n\nDelivered to \u0001.", "Digest delivered to \u0002. Digest posted to Comms.", "Digest delivered to \u0003. Digest posted to Comms."]) {
    assert.equal(isCronMetaRecap(text), false, text);
  }
  held("✅ Digest posted to @. Nothing else was posted.", "❌ Digest posted to @. Nothing else was posted ✅");
  for (const text of ["✅ Digest sent to Comms.", "Digest sent to Comms ✅"]) assert.equal(isCronMetaRecap(text), true, text);
});

test("683: each place goes back to its own clause", () => {
  assert.equal(isCronMetaRecap("Digest delivered to conversation 7080480. Shared to Comms."), false);
  assert.equal(isCronMetaRecap("I've shared the digest in the thread. Digest posted to Comms."), true);
});

test("683: a blank before an empty line counts toward the old limits, as it did", () => {
  const claim = `digest posted to thread ${PEERS[0]}`;
  const paragraph = `❌ ${`q1 q1 q1 ${claim}. `.repeat(5)}q1 q1 ${claim}.`, sentence = `❌ ${`q1 q1 q1 ${claim}, `.repeat(2)}q1 q1 ${claim} ✅`;
  assert.deepEqual([paragraph.length, sentence.length], [400, 200]);
  for (const text of [paragraph, sentence]) {
    assert.equal(isCronMetaRecap(`${text}\n\n✅`), true, text);
    assert.equal(isCronMetaRecap(`${text} \n\n✅`), false, text);
  }
  // A claim split over paragraphs is as long as its paragraphs together, the marks counted.
  const split = [3, 3, 2, 2, 2, 2].map((n) => `${"q1 ".repeat(n)}${claim}.`).join(" ");
  assert.equal(`Understood ${split}`.length, 400);
  assert.equal(isCronMetaRecap(`Understood\n\n${split}`), true);
  assert.equal(isCronMetaRecap(`❌ Understood\n\n${split}`), false);
  // Beside a form too: the mark before the first word and the tick at the end count (task review 1, pass 6).
  const s199 = `${claim}, q1 q1 q1 q1 q1 ${claim}, q1 q1 q1 q1 ${claim}`;
  assert.equal(s199.length, 199);
  assert.equal(isCronMetaRecap(`Nothing else was posted. ${s199}`), true);
  for (const text of [`Nothing else was posted. ${s199} ✅`, `❌ Nothing else was posted. ${s199}`, `Run complete.\n\nNothing else was posted. ${s199} ✅`, `Nothing else was posted. ${s199.replace("posted to", "shared with")}`]) {
    assert.equal(isCronMetaRecap(text), false, text);
  }
});

test("683: a letter that only the flag u reads as s or k is another letter, as it was (finals FA1, FB1)", () => {
  posted("Digest po\u017fted to @.", "Report \u017fent to @.", "I've po\u017fted the digest to @.", "Digest posted to @. Nothing el\u017fe was posted.", "Digest posted to @. There i\u017f nothing to do.",
    "Digest already \u017fhared to @. No further message is needed.", "Weekly review fini\u017fhed. Digest shared in @.");
  held("Digest posted to Clo\u017fed @.");
  for (const text of ["Digest po\u017fted to Comms.", "Digest \u017fent to Comms.", "DIGEST PO\u017fTED TO THREAD 7080480.", "Wee\u212aly report posted to Comms.", "Digest already po\u017fted to the thread."]) assert.equal(isCronMetaRecap(text), false, text);
});

test("683: a cross on a later paragraph, six digits, a semicolon and blanks around the note (finals FA3, FB3)", () => {
  posted("Digest posted to @.\n\n❌ Run complete.");
  held("Digest posted to @; run complete", " **Understood**. Digest posted to @.\n");
  assert.equal(isCronMetaRecap("Digest delivered to thread 123456."), true);
});

test("683: forms one and four together are posted where only the claim's opening makes it a recap (finals FB2)", () => {
  posted("There is nothing to do.\n\nI have shared the digest in @.", "There is nothing to do.\n\nGot it. Digest posted to @.");
});

test("683: a job's name and what opens a note are read as the rule before read them", () => {
  assert.equal(isCronMetaRecap(`It shared in thread ${PEERS[0]} as required. Observe: Errors finished — report already delivered.`), false);
  assert.equal(isCronMetaRecap(`It shared in thread ${PEERS[0]}. Observe: Errors finished — report already delivered.`), true);
  posted("Just shared the digest in @.", "Run complete. Digest already po\u017fted.", "Delivered — digest already \u017fent to @, no further message needed.");
});

test("683: only the forms are undone, where they stand; every other character counts as written (task review 1, pass 7)", () => {
  const claim = `digest posted to thread ${PEERS[0]}`;
  // A blank before an end, at the opener's 80 characters: no form in the first, one paragraph more in the second.
  const shared = (/** @type {string} */ end) => `It shared in thread ${PEERS[0]} as required${end} Observe: Bugs finished — report already delivered.`;
  assert.deepEqual([shared("."), shared(" ."), `Run complete.\n\n${shared(" .")}`].map(isCronMetaRecap), [true, false, false]);
  // And at the 200 of a first sentence, behind the fourth form.
  const parts = [claim, `q1 q1 q1 q1 q1 ${claim}`, `q1 q1 q1 q1 ${claim}`];
  assert.equal(isCronMetaRecap(`Nothing else was posted. ${parts.join(", ")}`), true);
  assert.equal(isCronMetaRecap(`Nothing else was posted. ${parts.join(" , ")}`), false);
  // A form cut out of a sentence doesn't make two of it; one that stood between two doesn't make one.
  const [a, b] = [`${claim}, q1 q1 q1 q1 q1 ${claim}`, `q1 q1 q1 q1 ${claim}, q1 q1 ${claim}`];
  for (const end of [", ", " and ", "\n"]) assert.equal(isCronMetaRecap(`Nothing else was posted. ${a}${end}nothing more is needed${end}${b}`), false, end);
  assert.deepEqual([`${a}, nothing more is needed. ${b}`, `${a}. Nothing more is needed, ${b}`, `${a}. Nothing more is needed. ${b}`].map(isCronMetaRecap), [false, false, true]);
  posted("Q4 budget shared in @ — There is nothing to do, Observe: Bugs finished", "Report shared in @:\nUnderstood\nNothing else was posted — Run complete.");
  // What stays when a sentence at the start goes must be plain.
  posted("✅ Nothing more is needed. — Understood. Digest posted to @.", "✅ There is nothing to do. — I've shared the digest in @.");
  held("✅ Nothing more is needed. Understood. Digest posted to @.", "Nothing more is needed. There is nothing to do. Digest posted to @.", "✅\nDigest shared with @.",
    "Digest posted to @, nothing else was posted, run complete.", "Digest posted to @. Nothing else was posted. There is nothing to do. ✅");
  // The blank before an empty line, with a form in a paragraph of 400.
  const full = `Nothing else was posted. ${["", "ads ", "q1 q1 ", "q1 q1 ", "q1 q1 ", "q1 q1 "].map((name) => `${name}${claim}.`).join(" ")}`;
  assert.equal(full.length, 400);
  assert.deepEqual([`${full}\n\n✅`, `${full} \n\n✅`].map(isCronMetaRecap), [true, false]);
  // With u, the denial words' ends move too.
  posted("Observe: No\u017f finished. Digest posted to @.");
  // Four sentences of the fourth form at most, over the whole text.
  const more = "\n\nGot it. There is nothing to do. Understood.";
  held(`Digest posted to @. Nothing else was posted. Got it.${more.repeat(3)}`);
  posted(`Digest posted to @. Nothing else was posted. Got it.${more.repeat(4)}`);
  // A tick between two clauses, and the character that stands for Comms after a real one.
  posted("Digest posted to @ ✔. Nothing else was posted.", "Digest posted to @ ☑. Nothing else was posted.");
  assert.equal(isCronMetaRecap("Digest posted to Comms. Digest delivered to \u0003."), false);
  // A mark counts unless a blank and the first word come after it.
  for (const text of ["❌Digest sent to Comms.", "❌ ; Digest sent to Comms.", "✅Digest sent to Comms."]) assert.equal(isCronMetaRecap(text), false, text);
  held("❌ Digest shared with @.");
  // The end after a sentence cut out at the start: held only when the old rule held what follows with that end and without it.
  posted("✅ Nothing more is needed — Understood. Digest posted to @.", "✅ There is nothing to do, understood. Digest posted to @.");
  held("Nothing more is needed — Understood. Digest posted to @.", "There is nothing to do, digest posted to @.", "✅ There is nothing to do, digest posted to @.");
  // A mark inside a clause of a later paragraph; around one, or in a tally, it says nothing.
  posted("Run complete.\n\nDigest posted to @.\n\nReport no✅w sent to @.", "Run complete.\n\nDigest posted to @.\n\nNot **sent** again.");
  held("Run complete.\n\nDigest posted to @.\n\n**Understood.** ✅ Got it.");
  posted("Digest shared with @.\n\n**Summary:** ✅ No new findings filed.\nNothing else was posted.");
  // A blank at a paragraph's start is one more character that stays.
  posted("Run complete.\n\n Understood. Digest posted to @.");
  // Two places in one clause.
  held("Digest shared with @ as required by the job's Deliver To field.");
});

test("728: a dash with no blanks and an exclamation mark each end a clause", () => {
  held("Run complete—posted to @.", "Digest posted to @—run complete.", "Digest posted to @–run complete.", "Digest posted to @! Run complete.");
});

test("728: the fourth form alone in a paragraph before the claim's denies nothing", () => {
  held("Nothing more is needed.\n\nDigest posted to @.", "There is nothing to do.\n\nRun complete. Digest posted to @.");
});

test("728: a first sentence of 200 characters as written, the fourth form in it, is held, and one of 201 is posted", () => {
  const claim = `digest posted to thread ${PEERS[0]}`;
  const sentence = (/** @type {string} */ name) => `${name}${"weekly ".repeat(4)}${claim}, nothing else was posted, ${"weekly ".repeat(4)}${claim}.`;
  const [fits, over] = [sentence("ads "), sentence("team ")];
  assert.deepEqual([fits.length, over.length], [200, 201]);
  assert.deepEqual([fits, over].map(isCronMetaRecap), [true, false]);
});

test("728: \"so\" before \"nothing else was posted\" is no form, and the note is posted", () => {
  posted("Digest posted to @, so nothing else was posted.", "Digest posted to @. So nothing more is needed.", "Already posted to @, so nothing else was posted.");
  held("Digest posted to @, so there is nothing to do.");
});
