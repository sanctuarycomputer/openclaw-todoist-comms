// One DM from the poll to the answer, through the real monitor: 481's recorded answers behind fetch, openclaw stubbed.
// Comms must only ever see its own base58 ids, and openclaw only hex peers, which survive the lowercasing it does.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPostId } from "../comms-api/ids.js";
import { createCursorStore } from "../src/state.js";
import { skip, stubSdk } from "./sdk-stubs.js";
import { BOT, DM, DM_ROWS, OWNER, PEER, fakeComms } from "./fake-comms.js";

// What openclaw's gate and its router are asked about, kept where the test can read it.
const asked = (globalThis.askedOfOpenclaw = { ingress: [], route: [] });
const monitor = stubSdk({
  "openclaw/plugin-sdk/channel-ingress-runtime": `
    export const createChannelIngressResolver = () => ({ message: async (m) => {
      globalThis.askedOfOpenclaw.ingress.push(m);
      return { ingress: { admission: "dispatch" }, commandAccess: { authorized: true } };
    } });
    export const defineStableChannelIngressIdentity = (x) => x;`,
  "openclaw/plugin-sdk/inbound-envelope": `
    export function resolveInboundRouteEnvelopeBuilderWithRuntime(r) {
      globalThis.askedOfOpenclaw.route.push(r);
      return { route: { agentId: "main", sessionKey: "agent:main:todoist-comms:direct:u1", accountId: "default" }, buildEnvelope: ({ body }) => ({ storePath: "/nonexistent", body }) };
    }`,
}) ? await import("../src/monitor.js") : null;
const runtimeStore = monitor && (await import("../src/runtime.js"));

const recorded = (name) => JSON.parse(readFileSync(new URL(`../comms-api/fixtures/${name}.json`, import.meta.url), "utf8")).response.body;

test("end to end: one DM is read, queued, acked, marked read, answered and ticked off", { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "commse-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows = structuredClone(DM_ROWS);
  const asking = rows.find((r) => r.obj_index === 2);
  const now = () => (asking.posted_ts + 60) * 1000; // a minute after the last message
  const api = fakeComms({
    conversations: { [DM.id]: { rows, getone: DM } },
    now,
    users: recorded("members"),
    over: {
      "conversations/get_unread": () => recorded("unread-before"),
      "conversation_messages/add": ({ body: { id, conversation_id, content } }) => {
        const posted = { ...recorded("add-first"), id, conversation_id, content, obj_index: rows.length, posted_ts: now() / 1000 };
        rows.push(posted);
        return posted;
      },
    },
  });
  const cfg = { channels: { "todoist-comms": {
    token: "fake", workspaceId: 1000002, botUserId: String(BOT), dmPolicy: "allowlist", allowFrom: [String(OWNER)],
    defaultTo: `conv:${PEER}`, pollIntervalMs: 60_000, // one poll
  } } };
  const contexts = [];
  runtimeStore.setCommsRuntime({
    config: { current: () => cfg },
    logging: { shouldLogVerbose: () => false },
    channel: {
      reply: { finalizeInboundContext: (c) => c, dispatchReplyWithBufferedBlockDispatcher() {} },
      inbound: { dispatchReply: async ({ ctxPayload, delivery }) => { contexts.push(ctxPayload); await delivery.deliver({ text: "hello" }); } },
      session: { recordInboundSession() {} },
    },
  });
  const cursors = createCursorStore(join(dir, "cursors.json"));
  await cursors.load();
  await cursors.setCursor("conversations", PEER, 1);
  const logs = [];
  const ended = new AbortController(); // stops the poll loop however the test ends
  t.after(() => ended.abort());
  const { stop } = await monitor.monitorCommsProvider({
    abortSignal: ended.signal, accountId: "default", config: cfg, cursors, queuePath: join(dir, "queue.json"), ownPostsPath: join(dir, "own-posts.json"),
    runtime: { log: (m) => logs.push(m), error: (m) => logs.push(m) }, fetchImpl: api.fetchImpl, now, env: { OPENCLAW_STATE_DIR: dir },
  });

  const json = (name) => (existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), "utf8")) : {});
  const items = () => Object.values(json("queue.json").items ?? {});
  const finished = () => api.reactions().some(([verb, emoji]) => verb === "add" && emoji === "✅") && items().some((i) => i.state === "done");
  for (const from = Date.now(); !finished(); await new Promise((r) => setTimeout(r, 20))) {
    if (Date.now() - from > 10_000) assert.fail(`not answered in 10 s: ${JSON.stringify({ calls: api.calls.map((c) => c.path), items: items(), logs })}`);
  }
  stop();

  // The calls that matter, in order. Others between them are no fault: the names, the claim's own ⏳, the transcript.
  const ONE = { // each call as one line
    "conversations/getone": (c) => `getone ${c.query.id}`,
    "conversation_messages/get": (c) => `messages ${c.query.conversation_id} ${c.query.order_by === "DESC" ? "newest" : `from ${c.query.from_obj_index}`}`,
    "reactions/add": (c) => `add ${c.body.reaction} ${c.body.message_id}`,
    "reactions/remove": (c) => `remove ${c.body.reaction} ${c.body.message_id}`,
    "conversations/mark_read": (c) => `mark_read ${c.body.id} ${c.body.obj_index}`,
    "conversation_messages/add": (c) => `post ${c.body.conversation_id} ${c.body.content}`,
  };
  const calls = api.calls.map((c) => ONE[c.path]?.(c) ?? c.path);
  let at = -1;
  for (const want of [
    "conversations/get_unread", `getone ${DM.id}`, `messages ${DM.id} from 2`, `add ⏳ ${asking.id}`, `mark_read ${DM.id} 2`,
    `post ${DM.id} hello`, `remove ⏳ ${asking.id}`, `add ✅ ${asking.id}`,
  ]) {
    at = calls.indexOf(want, at + 1);
    assert.notEqual(at, -1, `"${want}" is missing, or out of order, in:\n${calls.join("\n")}`);
  }
  for (const once of ["conversations/get_unread", "conversations/mark_read", "conversation_messages/add"]) assert.equal(api.calls.filter((c) => c.path === once).length, 1, once);

  // Comms: its own ids, never the hex form.
  for (const { path, query, body } of api.calls) assert.doesNotMatch(JSON.stringify({ path, query, body }), /[0-9a-f]{32}/i);
  assert.ok(isPostId(api.posts()[0].id));

  // openclaw: the hex peer everywhere it keeps one, and the message's own id untouched.
  assert.deepEqual([asked.ingress.length, asked.route.length, contexts.length], [1, 1, 1]);
  const [ctx] = contexts;
  const peers = { route: asked.route[0].peer.id, ingress: asked.ingress[0].conversation.id, From: ctx.From, To: ctx.To, OriginatingTo: ctx.OriginatingTo };
  for (const [field, id] of Object.entries(peers)) {
    assert.equal(id, id.toLowerCase(), field);
    assert.ok(id.endsWith(PEER), `${field}: ${id}`);
  }
  assert.equal(ctx.MessageSid, asking.id);
  assert.equal(ctx.SenderId, String(OWNER));

  // The files.
  assert.deepEqual(items().map((i) => [i.state, i.messageId, i.conversationId, i.peerId]), [["done", asking.id, PEER, `conv:${PEER}`]]);
  assert.deepEqual(json("cursors.json").conversations, { [PEER]: 2 });
  assert.equal(existsSync(join(dir, "own-posts.json")), false, "an answer is not listed as another kind of post");
});
