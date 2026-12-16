import "./no-network.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildContextBlock, buildAgentBody, buildInboundBodies } from "../src/agent-body.js";

const TRANSCRIPT = [
  { name: "Hugh Francis", content: "Woop" },
  { name: "Stacksbot", content: "🚨 Critical, needs you today: PR #1066 is sitting open." },
];

test("buildContextBlock: a 1:1 DM gets the transcript with no header", () => {
  const block = buildContextBlock({ kind: "dm", transcript: TRANSCRIPT });
  assert.equal(block, "\nConversation so far:\nHugh Francis: Woop\nStacksbot: 🚨 Critical, needs you today: PR #1066 is sitting open.");
});

test("buildContextBlock: thread and group headers, and nothing at all without a transcript", () => {
  assert.match(
    buildContextBlock({ kind: "thread", threadTitle: "Standup", channelName: "ops", threadId: 7882650, transcript: TRANSCRIPT }),
    /^\[Comms thread: "Standup" in #ops · thread_id 7882650\]\n\nConversation so far:/,
  );
  assert.match(buildContextBlock({ kind: "groupdm", conversationId: 42, transcript: TRANSCRIPT }), /^\[Comms group conversation · conversation_id 42\]/);
  assert.equal(buildContextBlock({ kind: "dm", transcript: [] }), "");
  assert.equal(buildContextBlock({ kind: "dm" }), "");
});

test("buildAgentBody: context first, then the new message; raw alone when there is no context", () => {
  assert.equal(buildAgentBody({ contextBlock: "CTX", fromLabel: "Hugh Francis", rawBody: "If I merge that PR will it deploy?" }), "CTX\n\nNew message from Hugh Francis:\nIf I merge that PR will it deploy?");
  assert.equal(buildAgentBody({ contextBlock: "", fromLabel: "Hugh Francis", rawBody: "hi" }), "hi");
});

test("buildInboundBodies: the MODEL's body carries the transcript; command/raw bodies stay bare (the 2026-09-14 DM regression)", () => {
  const calls = [];
  const buildEnvelope = (p) => {
    calls.push(p);
    return { storePath: "/tmp/store", body: `[Comms ${p.from}] ${p.body}` };
  };
  const { storePath, bodies } = buildInboundBodies({
    message: { kind: "dm", transcript: TRANSCRIPT },
    rawBody: "If I merge that PR will it deploy?",
    fromLabel: "Hugh Francis",
    timestamp: 1789000000000,
    buildEnvelope,
  });
  assert.equal(storePath, "/tmp/store");
  assert.match(bodies.BodyForAgent, /Conversation so far:[\s\S]*PR #1066[\s\S]*New message from Hugh Francis:\nIf I merge that PR will it deploy\?$/);
  assert.equal(bodies.RawBody, "If I merge that PR will it deploy?");
  assert.equal(bodies.CommandBody, "If I merge that PR will it deploy?");
  assert.equal(bodies.Body, `[Comms Hugh Francis] ${bodies.BodyForAgent}`);
  assert.deepEqual(calls, [{ channel: "Todoist Comms", from: "Hugh Francis", timestamp: 1789000000000, body: bodies.BodyForAgent }]);
});

test("buildInboundBodies: without context every body is the raw message", () => {
  const { bodies } = buildInboundBodies({
    message: { kind: "dm", transcript: [] },
    rawBody: "yo",
    fromLabel: "Hugh Francis",
    timestamp: 1,
    buildEnvelope: (p) => ({ storePath: "s", body: p.body }),
  });
  assert.deepEqual(bodies, { Body: "yo", BodyForAgent: "yo", RawBody: "yo", CommandBody: "yo" });
});

// 507: a Comms DM with no text and at least one file reaches the agent as a fixed note. The count is its only
// variable: no file name, link or anything the sender wrote. A namespace read, so the file's other tests run while
// the function is missing.
test("507: fileOnlyBody says in fixed words that the message has no text and how many files it has", async () => {
  const { fileOnlyBody } = await import("../src/agent-body.js");
  assert.equal(
    fileOnlyBody(1),
    "[This message has no text, only 1 attached file. Files sent in Todoist Comms do not reach you, so ask what is in it if you need to know.]",
  );
  assert.equal(
    fileOnlyBody(3),
    "[This message has no text, only 3 attached files. Files sent in Todoist Comms do not reach you, so ask what is in them if you need to know.]",
  );
});
