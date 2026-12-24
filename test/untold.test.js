// comms-plugin-641: the alert that Comms didn't notify somebody a thread post named (src/untold.js), and its 6-hour hold.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { ALERT_HEADER, INCIDENT_REPEAT_MS } from "../src/consumer.js";
import { createTeller, mergeDropped, notToldAlertText } from "../src/untold.js";
import { peerOf } from "./fake-comms.js";

const HOUR = 3600_000;
/** A teller over a clock and a recording alert, which answers `result` ("posted" unless told otherwise). */
function setup({ result = () => "posted", users = async () => [{ id: 1, full_name: "Ada" }, { id: 2, full_name: "Ben" }, { id: 3 }], alert } = {}) {
  const clock = { t: 1_785_900_000_000 };
  const [sent, logs] = [[], []];
  alert ??= async (text, { repeats, onResult } = {}) => { sent.push({ text, repeats }); onResult?.(result(sent.length)); return true; };
  const tell = createTeller({ client: { getWorkspaceUsers: users }, alert, log: (m) => logs.push(m), now: () => clock.t });
  const drop = (over = {}) => tell({ peer: peerOf(1), title: "Week 51", dropped: { recipients: [1], groups: [] }, ...over });
  return { clock, sent, logs, drop };
}

test("641 the alert's text", () => {
  assert.equal(
    notToldAlertText({ people: ["Ada"], groups: 1, title: "Plans" }),
    `${ALERT_HEADER}\nNeeds Hugh: Comms didn't notify Ada and 1 group about the bot's post in “Plans”. They may not be in that channel: add them, or tell them yourself.`,
  );
  const who = (people, groups) => /notify (.*) about/.exec(notToldAlertText({ people, groups, title: "Plans" }))[1];
  assert.equal(who(["Ada", "Ben"], 0), "Ada and Ben");
  assert.equal(who(["Ada", "Ben"], 2), "Ada, Ben and 2 groups");
  assert.equal(who([undefined], 0), "someone");
  assert.equal(who([undefined, undefined], 0), "2 people");
  assert.equal(who(["Ada", undefined], 1), "Ada, someone and 1 group");
  assert.equal(who([], 1), "1 group");
});

test("641 mergeDropped: each name once, in first order; null for nothing", () => {
  assert.deepEqual(mergeDropped([{ recipients: [2], groups: ["a"] }, { recipients: [1, 2], groups: ["a", "b"] }]), { recipients: [2, 1], groups: ["a", "b"] });
  assert.equal(mergeDropped([]), null);
});

test("641 D6 the same miss again is held for 6 hours; another person, thread or group is alerted at once", async () => {
  const s = setup();
  await s.drop();
  await s.drop();
  assert.equal(s.sent.length, 1, "the same miss, held");
  assert.equal(s.sent[0].repeats, true, "the hold is this one's alone, never the text's own (its digits are masked)");
  assert.match(s.sent[0].text, /didn't notify Ada about the bot's post in “Week 51”/);
  await s.drop({ dropped: { recipients: [2], groups: [] } });
  assert.equal(s.sent.length, 2, "another person");
  await s.drop({ peer: peerOf(2), title: "Week 52" });
  assert.equal(s.sent.length, 3, "the same person in another thread");
  await s.drop({ dropped: { recipients: [1], groups: ["g1"] } });
  assert.equal(s.sent.length, 4, "a group beside them");
  s.clock.t += INCIDENT_REPEAT_MS - HOUR;
  await s.drop();
  assert.equal(s.sent.length, 4, "still held after 5 hours");
  s.clock.t += HOUR;
  await s.drop();
  assert.equal(s.sent.length, 5, "alerted again after 6 hours");
});

test("641 D6 the same people in another order are the same miss", async () => {
  const s = setup();
  await s.drop({ dropped: { recipients: [1, 2], groups: ["a", "b"] } });
  await s.drop({ dropped: { recipients: [2, 1], groups: ["b", "a"] } });
  assert.equal(s.sent.length, 1);
});

test("641 D6 an alert that failed starts no hold", async () => {
  const s = setup({ result: (n) => (n === 1 ? "failed" : "posted") });
  await s.drop();
  await s.drop();
  await s.drop();
  assert.equal(s.sent.length, 2, "the failed one tried again, the posted one held");
});

test("641 D6 names that can't be read are someone; an alert that throws reaches nobody's caller", async () => {
  const s = setup({ users: async () => { throw new Error("down"); } });
  await s.drop();
  assert.match(s.sent[0].text, /didn't notify someone about/);
  const nameless = setup();
  await nameless.drop({ dropped: { recipients: [3, 4], groups: [] } });
  assert.match(nameless.sent[0].text, /didn't notify 2 people about/, "a user with no name, and none at all");
  const thrown = setup({ alert: async () => { throw new Error("boom"); } });
  await thrown.drop();
  assert.ok(thrown.logs.some((l) => /boom/.test(l)), thrown.logs.join("\n"));
});

test("641 a thread with no title is called one", () => {
  assert.match(notToldAlertText({ people: ["Ada"], groups: 0, title: "" }), /about the bot's post in a Comms thread\./);
});
