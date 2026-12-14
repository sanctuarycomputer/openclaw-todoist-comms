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
async function runDm({ reply = async () => ({ messageId: "m" }) } = {}) {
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
    message: { kind: "dm", conversationId: PEER, peerId: `dm:${PEER}`, peerKind: "direct", isGroup: false, messageId: "ChyCUp9yBneaJuL6eZhxV", senderId: 1000003, text: "hello" },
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
