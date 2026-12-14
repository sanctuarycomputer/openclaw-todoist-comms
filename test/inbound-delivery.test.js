// The delivery object handleTwistInbound hands to openclaw's dispatchReply. openclaw emits
// message_sent on this path only when delivery.observeMessageSent is set; that event is how
// deliveries get counted. The openclaw modules inbound.js reaches are stubs (sdk-stubs.js).
import test from "node:test";
import assert from "node:assert/strict";
import { skip, stubSdk } from "./sdk-stubs.js";

let inbound, runtimeStore;
if (stubSdk()) {
  inbound = await import("../src/inbound.js");
  runtimeStore = await import("../src/runtime.js");
}

// One admitted DM through handleTwistInbound; returns what dispatchReply received, what was
// posted to Twist, and what onDelivery heard.
async function runDm() {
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
  await inbound.handleTwistInbound({
    message: { kind: "conv", conversationId: 77, peerId: "u1", peerKind: "direct", isGroup: false, text: "hello" },
    account: { accountId: "default", botUserId: 1 },
    cfg: { session: {} },
    runtime: { log() {}, error() {} },
    client: { addConversationMessage: async (id, body) => { posts.push([id, body]); return { id: 1 }; } },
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
  assert.deepEqual(posts, [[77, "hi there"]]);
  assert.deepEqual(deliveries, [{ delivered: true }]);
});
