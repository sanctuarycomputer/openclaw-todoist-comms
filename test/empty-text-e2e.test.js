// 507, through the real monitor as end-to-end.test.js runs it (481's recorded answers behind fetch, openclaw stubbed):
// a DM with no text and a file reaches the agent as the fixed note and is answered; one with no text and no file is
// set aside as `empty` with no reaction at all, so nothing shows it as answered.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCursorStore } from "../src/state.js";
import { routing, session, skip, stubSdk } from "./sdk-stubs.js";
import { DM, DM_ROWS, OWNER, PEER, fakeComms } from "./fake-comms.js";

const monitor = stubSdk({
  "openclaw/plugin-sdk/channel-ingress-runtime": `
    export const createChannelIngressResolver = () => ({ message: async () => ({ ingress: { admission: "dispatch" }, commandAccess: { authorized: true } }) });
    export const defineStableChannelIngressIdentity = (x) => x;`,
}) ? await import("../src/monitor.js") : null;
const runtimeStore = monitor && (await import("../src/runtime.js"));

const recorded = (name) => JSON.parse(readFileSync(new URL(`../comms-api/fixtures/${name}.json`, import.meta.url), "utf8")).response.body;
const FILE_NAME = "quarterly-plan.pdf";
const FILE = { attachment_id: "a1", title: FILE_NAME, url: `https://files.example.invalid/${FILE_NAME}`, url_type: "file", file_name: FILE_NAME, file_size: 21_000, underlying_type: "application/pdf", upload_state: "uploaded" };
const NOTE_1 = "[This message has no text, only 1 attached file. Files sent in Todoist Comms do not reach you, so ask what is in it if you need to know.]";

/** One poll and tick of the real monitor over the recorded DM, its newest message (obj_index 2) changed by `over`. */
async function pollOnce(t, over, done) {
  const dir = mkdtempSync(join(tmpdir(), "comms507-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows = structuredClone(DM_ROWS);
  const asking = rows.find((r) => r.obj_index === 2);
  Object.assign(asking, over);
  const now = () => (asking.posted_ts + 60) * 1000;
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
    token: "fake", workspaceId: 1000002, botUserId: "1000001", dmPolicy: "allowlist", allowFrom: [String(OWNER)],
    defaultTo: `conv:${PEER}`, pollIntervalMs: 60_000,
  } } };
  const contexts = [];
  runtimeStore.setCommsRuntime({
    config: { current: () => cfg },
    logging: { shouldLogVerbose: () => false },
    channel: {
      reply: { finalizeInboundContext: (c) => c, dispatchReplyWithBufferedBlockDispatcher() {} },
      inbound: { dispatchReply: async ({ ctxPayload, delivery }) => { contexts.push(ctxPayload); await delivery.deliver({ text: "What is in the file?" }); } },
      routing,
      session,
    },
  });
  const cursors = createCursorStore(join(dir, "cursors.json"));
  await cursors.load();
  await cursors.setCursor("conversations", PEER, 1);
  const logs = [];
  const ended = new AbortController();
  t.after(() => ended.abort());
  const { stop } = await monitor.monitorCommsProvider({
    abortSignal: ended.signal, accountId: "default", config: cfg, cursors, queuePath: join(dir, "queue.json"), ownPostsPath: join(dir, "own-posts.json"),
    runtime: { log: (m) => logs.push(m), error: (m) => logs.push(m) }, fetchImpl: api.fetchImpl, now, env: { OPENCLAW_STATE_DIR: dir },
  });
  const items = () => {
    const path = join(dir, "queue.json");
    return existsSync(path) ? Object.values(JSON.parse(readFileSync(path, "utf8")).items ?? {}) : [];
  };
  for (const from = Date.now(); !done({ api, items: items() }); await new Promise((r) => setTimeout(r, 20))) {
    if (Date.now() - from > 10_000) assert.fail(`not settled in 10 s: ${JSON.stringify({ calls: api.calls.map((c) => c.path), items: items(), logs })}`);
  }
  stop();
  return { api, contexts, items: items(), asking, logs, queueText: readFileSync(join(dir, "queue.json"), "utf8") };
}

test("507 end to end: a DM that is only a file is answered, the agent reading the fixed note", { skip }, async (t) => {
  const { api, contexts, items, asking, queueText } = await pollOnce(t, { content: "", attachments: [FILE] }, ({ items }) => items.some((i) => i.state === "done"));
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].RawBody, NOTE_1);
  assert.ok(contexts[0].BodyForAgent.endsWith(`\n${NOTE_1}`), contexts[0].BodyForAgent);
  assert.deepEqual(api.posts().map((p) => p.content), ["What is in the file?"]);
  const reactions = api.calls.filter((c) => c.path.startsWith("reactions/") && c.body.message_id === asking.id).map((c) => `${c.path.slice(10)} ${c.body.reaction}`);
  assert.equal(reactions.at(-1), "add ✅");
  assert.deepEqual(items.map((i) => [i.state, i.attachmentCount]), [["done", 1]]);
  assert.equal(queueText.includes(FILE_NAME), false, "no file name in queue.json");
});

test("507 end to end: a DM with no text and no file is set aside as empty: no turn, no post, no reaction", { skip }, async (t) => {
  const { api, contexts, items, logs } = await pollOnce(t, { content: "   ", attachments: [] }, ({ items }) => items.some((i) => i.state !== "queued"));
  assert.deepEqual(items.map((i) => [i.state, i.reason]), [["skipped", "empty"]]);
  assert.equal(contexts.length, 0);
  assert.deepEqual(api.posts(), []);
  assert.deepEqual(api.calls.filter((c) => c.path.startsWith("reactions/")), []);
  assert.ok(logs.some((l) => / empty$/.test(l)), logs.join("\n"));
});
