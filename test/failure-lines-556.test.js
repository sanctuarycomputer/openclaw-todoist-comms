// 556: the Comms plugin writes its failure lines to stdout by default (contract failure-line 1.5 §5; comms-channel 1.1
// §11). Each case captures what reaches process.stdout with the consumer and the loop breaker built as monitor.js
// builds them (no failureSink), and validates it with the plugin's vendored parser.
import "./no-network.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQueueStore } from "../src/queue.js";
import { createConsumer, MAX_ATTEMPTS, HIGH_WATER, HUNG_TURN_ALERT_MS } from "../src/consumer.js";
import { createLoopBreaker } from "../src/loop-breaker.js";
import { createMuteList } from "../src/mutes.js";
import * as FL from "../src/failure-line.js";

const BOT = 634870;
const T0 = Date.now();
const SECRET = ["tok", "a1".repeat(12)].join(""); // secret-shaped to the formatter (a 20+ run with a letter and a digit), low entropy for gitleaks
const TEXT = "please wire the deposit to Ada today";
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const P = (n) => `0000000000007000a${String(n).padStart(15, "0")}`;

/** Rows `{ timestamp, message }` for lines written to process.stdout while `fn` runs, stamped with the harness clock at the write, as Render stamps a row when it reads it (spec-1 S1). */
async function stdoutLines(fn, clock) {
  const real = process.stdout.write;
  const seen = [];
  process.stdout.write = function (chunk, ...rest) {
    if (typeof chunk === "string" && chunk.startsWith("STACKSBOT_FAILURE ")) { seen.push({ timestamp: new Date(clock.t).toISOString(), message: chunk }); return true; }
    return real.call(this, chunk, ...rest);
  };
  try { await fn(); } finally { process.stdout.write = real; }
  return seen;
}
/** The rows through the vendored 1.5 parser: every one a valid line, none malformed. */
function valid(rows) {
  const { lines: ok, malformed } = FL.parseFailureLines(rows);
  assert.equal(malformed.count, 0, JSON.stringify(malformed));
  return ok.map((l) => l.line);
}
const item = (id, over = {}) => ({
  id, kind: "conv", peerId: `conv:${P(1)}`, conversationId: 1, messageId: 500, objIndex: 0, senderId: 427360, senderName: "Ada",
  content: `[Bot](comms-mention://${BOT}) ${TEXT} ${SECRET}`, postedTs: T0 / 1000, firstSightBacklog: false, state: "queued",
  attempts: 0, nextAttemptAt: 0, enqueuedAt: T0, ...over,
});
async function consumerWith({ items, runTurn, clock = { t: T0 } }) {
  const dir = mkdtempSync(join(tmpdir(), "red556-"));
  dirs.push(dir);
  const queue = createQueueStore(join(dir, "queue.json"));
  await queue.load();
  await queue.enqueueAll(items, clock.t);
  const consumer = createConsumer({
    queue, botUserId: BOT, now: () => clock.t, log: () => {},
    classifyPeer: async () => "dm",
    admission: async () => ({ admit: true, admission: "dispatch", commandAuthorized: false }),
    runTurn, probe: async () => false, react: async () => {}, alert: async () => true, replyInPlace: async () => {},
  });
  return { queue, consumer, clock };
}
const fail = async () => { throw new Error(`socket hang up ${TEXT} ${SECRET}`); };
const one = (lines, source) => {
  const parsed = valid(lines);
  assert.equal(parsed.length, 1, `one line, got ${parsed.length}`);
  assert.equal(parsed[0].source, source);
  return parsed[0];
};

const scenarios = {
  async retry() {
    const { consumer, clock } = await consumerWith({ items: [item("a", { attempts: 1 })], runTurn: fail });
    return stdoutLines(async () => { await consumer.tick(); await consumer.idle(); }, clock);
  },
  async deadLetter() {
    const { consumer, clock } = await consumerWith({ items: [item("a", { attempts: MAX_ATTEMPTS - 1 })], runTurn: fail });
    return stdoutLines(async () => { await consumer.tick(); await consumer.idle(); }, clock);
  },
  async storage() {
    const { queue, consumer, clock } = await consumerWith({ items: [item("a")], runTurn: async () => {} });
    const real = queue.transition.bind(queue);
    queue.transition = async (id, patch, now) => { if (patch.state === "processing") throw new Error(`ENOSPC ${SECRET}`); return real(id, patch, now); };
    return stdoutLines(async () => { await consumer.tick(); await new Promise((r) => setImmediate(r)); await consumer.idle(); }, clock);
  },
  async backlog() {
    const items = Array.from({ length: HIGH_WATER + 1 }, (_, i) => item(`hw-${i}`, { peerId: `conv:${P(2)}` }));
    const { consumer, clock } = await consumerWith({ items, runTurn: async () => {} });
    return stdoutLines(async () => { await consumer.tick(); await consumer.idle(); }, clock);
  },
  async hung() {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { consumer, clock } = await consumerWith({ items: [item("a")], runTurn: async () => { await gate; } });
    return stdoutLines(async () => {
      await consumer.tick(); await new Promise((r) => setImmediate(r));
      clock.t += HUNG_TURN_ALERT_MS + 1;
      await consumer.tick(); await new Promise((r) => setImmediate(r));
      release(); await consumer.idle();
    }, clock);
  },
  async loop() {
    const dir = mkdtempSync(join(tmpdir(), "red556-"));
    dirs.push(dir);
    const clock = { t: T0 };
    const mutes = createMuteList({ path: join(dir, "comms-muted.json"), log: () => {}, now: () => clock.t });
    const b = createLoopBreaker({
      mutes, notify: async () => ({ messageId: "1", dm: true }), config: { enabled: true, maxTurns: 1, windowMinutes: 30, muteHours: 6 },
      log: () => {}, now: () => clock.t, env: {}, appendWake: () => true,
    });
    return stdoutLines(async () => {
      for (let i = 0; i < 2; i++) { await b.admit({ id: `x${i}`, kind: "conv", peerId: `conv:${P(3)}`, senderId: 2601, senderName: `Ada ${SECRET}` }, { kind: "dm" }); clock.t += 1000; }
    }, clock);
  },
};

test("556 C1 retry: one comms-inbox-retry line on stdout, valid", async () => {
  const l = one(await scenarios.retry(), "comms-inbox-retry");
  assert.deepEqual([l.what, l.class, l.alerted, l.attempt], ["consumer", "retry", false, 2]);
});
test("556 C2 dead letter: one comms-inbox-dead-letter line", async () => {
  const l = one(await scenarios.deadLetter(), "comms-inbox-dead-letter");
  assert.deepEqual([l.what, l.class, l.alerted], ["dead-letter", "dead-letter", true]);
});
test("556 C3 storage alert: one comms-inbox-storage line", async () => {
  const l = one(await scenarios.storage(), "comms-inbox-storage");
  assert.deepEqual([l.what, l.class, l.alerted], ["storage", "storage", true]);
});
test("556 C4 backlog alert: one comms-inbox-backlog line", async () => {
  const l = one(await scenarios.backlog(), "comms-inbox-backlog");
  assert.deepEqual([l.what, l.class, l.alerted], ["backlog", "backlog", true]);
});
test("556 C5 hung-turn alert: one comms-inbox-hung-turn line", async () => {
  const l = one(await scenarios.hung(), "comms-inbox-hung-turn");
  assert.deepEqual([l.what, l.class, l.alerted], ["watchdog", "hung-turn", true]);
});
test("556 C6 loop-breaker Critical: one comms-inbox-loop-breaker line", async () => {
  const l = one(await scenarios.loop(), "comms-inbox-loop-breaker");
  assert.deepEqual([l.what, l.class, l.alerted], ["loop-breaker", "loop-trip", true]);
});
test("556 C9 no line carries message text, a sender name, error text or a token", async () => {
  // Each scenario's rows are kept apart: the parser drops a repeated fid, and two scenarios' lines can share a clock ms.
  const runs = [];
  for (const run of Object.values(scenarios)) runs.push(await run());
  const all = runs.flat();
  // Needles first, over each line's JSON without its random fid and its time (a short needle can sit in a fid), lowercased
  // as checkWhat lowercases what; then the set of six sources by the parser.
  for (const { message } of all) {
    const o = JSON.parse(message.slice(FL.PREFIX.length));
    delete o.fid;
    delete o.at;
    const low = JSON.stringify(o).toLowerCase();
    for (const s of [TEXT, SECRET, "Ada", "socket hang up", "ENOSPC", "deposit", P(1), P(2), P(3)]) assert.ok(!low.includes(s.toLowerCase()), `${s} in ${low}`);
  }
  assert.deepEqual([...new Set(runs.flatMap((rows) => valid(rows).map((l) => l.source)))].sort(), ["comms-inbox-backlog", "comms-inbox-dead-letter", "comms-inbox-hung-turn", "comms-inbox-loop-breaker", "comms-inbox-retry", "comms-inbox-storage"]);
});
test("556 C9b the formatter keeps a token and message text out of every field", () => {
  const line = FL.failureLine({ kind: "inbox", source: "comms-inbox-retry", what: SECRET, class: "retry", cause: TEXT, alerted: false, note: TEXT });
  for (const s of [TEXT, SECRET]) assert.ok(!line.includes(s), `${s} in ${line}`);
});
