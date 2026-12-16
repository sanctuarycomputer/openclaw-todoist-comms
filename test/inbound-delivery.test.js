// The delivery object handleCommsInbound hands to openclaw's dispatchReply. openclaw emits
// message_sent on this path only when delivery.observeMessageSent is set; that event is how
// deliveries get counted. The openclaw modules inbound.js reaches are stubs (sdk-stubs.js).
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { skip, stubSdk } from "./sdk-stubs.js";

const PEER = "01a26df1bf15742eb486521d76ee92f7";

let inbound, runtimeStore;
if (stubSdk()) {
  inbound = await import("../src/inbound.js");
  runtimeStore = await import("../src/runtime.js");
}

// One admitted DM through handleCommsInbound; returns what dispatchReply received, what was
// replied, and what onDelivery heard.
async function runDm({ reply = async () => ({ messageId: "m" }), message = {} } = {}) {
  let captured;
  const posts = [];
  const deliveries = [];
  runtimeStore.setCommsRuntime({
    channel: {
      reply: { finalizeInboundContext: (c) => c, dispatchReplyWithBufferedBlockDispatcher: () => {} },
      inbound: { dispatchReply: (p) => { captured = p; } },
      session: { recordInboundSession: () => {} },
    },
  });
  await inbound.handleCommsInbound({
    message: { kind: "dm", conversationId: PEER, peerId: `dm:${PEER}`, peerKind: "direct", isGroup: false, messageId: "ChyCUp9yBneaJuL6eZhxV", senderId: 1000003, text: "hello", ...message },
    account: { accountId: "default", botUserId: 1 },
    cfg: { session: {} },
    runtime: { log() {}, error() {} },
    reply: (peer, text) => { posts.push([peer, text]); return reply(); },
    verdict: { admit: true, commandAuthorized: false },
    onDelivery: (o) => deliveries.push(o),
  });
  return { captured, posts, deliveries };
}

test("the dispatchReply delivery sets observeMessageSent: true", { skip }, async () => {
  const { captured } = await runDm();
  assert.equal(captured.delivery.observeMessageSent, true);
});

test("the delivery object gains only observeMessageSent", { skip }, async () => {
  // No onDelivered, preparePayload, durable or provider-send variant: those would change delivery.
  const { captured } = await runDm();
  assert.deepEqual(Object.keys(captured.delivery).sort(), ["deliver", "observeMessageSent", "onError"]);
});

test("a DM reply is still posted once, as written", { skip }, async () => {
  const { captured, posts, deliveries } = await runDm();
  await captured.delivery.deliver({ text: "hi there" });
  assert.deepEqual(posts, [[PEER, "hi there"]]);
  assert.deepEqual(deliveries, [{ delivered: true }]);
});

test("a reply that throws is heard as failed, so the turn runs again", { skip }, async () => {
  const { captured, deliveries } = await runDm({ reply: async () => { throw new Error("503"); } });
  await captured.delivery.deliver({ text: "hi there" });
  assert.deepEqual(deliveries, [{ failed: true }]);
});

test("a reply that was held back is heard as suppressed, an empty payload not at all", { skip }, async () => {
  const { captured, posts, deliveries } = await runDm({ reply: async () => ({ messageId: undefined, suppressed: true }) });
  await captured.delivery.deliver({ text: "  " });
  assert.deepEqual([posts, deliveries], [[], []]);
  await captured.delivery.deliver("x");
  assert.deepEqual(deliveries, [{ suppressed: "cron-alert" }]);
});

test("what openclaw gets about a DM: its hex peer in every field, and the API's message id", { skip }, async () => {
  const { captured } = await runDm();
  const { From, To, OriginatingTo, MessageSid } = captured.ctxPayload;
  assert.deepEqual({ From, To, OriginatingTo, MessageSid }, { From: `todoist-comms:dm:${PEER}`, To: `todoist-comms:dm:${PEER}`, OriginatingTo: `dm:${PEER}`, MessageSid: "ChyCUp9yBneaJuL6eZhxV" });
});

// 507: a DM with no text and at least one file is dispatched with a fixed note as every body field; one with neither
// is not dispatched. A namespace read of fileOnlyBody would fail the whole file while it is missing, so the note is
// written out here.
const NOTE_2 = "[This message has no text, only 2 attached files. Files sent in Todoist Comms do not reach you, so ask what is in them if you need to know.]";
const bodiesOf = (captured) => {
  const { Body, BodyForAgent, RawBody, CommandBody } = captured?.ctxPayload ?? {};
  return { Body, BodyForAgent, RawBody, CommandBody };
};

test("507: a file-only DM (no text, 2 files) is dispatched with the fixed note as every body field", { skip }, async () => {
  const { captured } = await runDm({ message: { text: "", attachmentCount: 2 } });
  assert.ok(captured, "dispatchReply was called");
  assert.deepEqual(bodiesOf(captured), { Body: NOTE_2, BodyForAgent: NOTE_2, RawBody: NOTE_2, CommandBody: NOTE_2 });
});

test("507: text that cleans to nothing, with a file, counts as file-only", { skip }, async () => {
  const { captured } = await runDm({ message: { text: "  \n ", attachmentCount: 2 } });
  assert.equal(captured?.ctxPayload?.RawBody, NOTE_2);
});

test("507: a DM with no text and no file is not dispatched (a missing or odd count reads 0)", { skip }, async () => {
  for (const attachmentCount of [0, undefined, -1, 1.5, "2", null]) {
    const { captured } = await runDm({ message: { text: " ", attachmentCount } });
    assert.equal(captured, undefined, `attachmentCount ${String(attachmentCount)}`);
  }
});

test("507: a message with text and a file keeps its text as the body, unchanged", { skip }, async () => {
  const { captured } = await runDm({ message: { text: "see the attached", attachmentCount: 1 } });
  assert.deepEqual(bodiesOf(captured), { Body: "see the attached", BodyForAgent: "see the attached", RawBody: "see the attached", CommandBody: "see the attached" });
  // Still trimmed and cleaned as text always was (task-2 TB1).
  const padded = await runDm({ message: { text: "  [Bot](comms-mention://1) see the attached \n", attachmentCount: 1 } });
  assert.deepEqual(bodiesOf(padded.captured), { Body: "@Bot see the attached", BodyForAgent: "@Bot see the attached", RawBody: "@Bot see the attached", CommandBody: "@Bot see the attached" });
});
