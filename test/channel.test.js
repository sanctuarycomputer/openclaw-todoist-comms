// comms-plugin-516: the channel's gateway.startAccount, start to stop, with the monitor faked. channel.js loads with the
// SDK stubs (sdk-stubs.js: only names every supported OpenClaw exports). ./monitor.js and ./state.js are faked too: the
// real monitor polls a Comms account, and the cursor store would write the plugin's own .state folder.
import "./no-network.js";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { skip, stubSdk } from "./sdk-stubs.js";
import { tick, within } from "./waits.js";

/** What the fakes saw, reset for each test. */
let seen;
beforeEach(() => {
  seen = { monitorCalls: [], stops: 0, cursorPaths: [], cursorLoads: [], cursorStores: [], loadsAtMonitorStart: [] };
  globalThis.__comms516 = seen;
});

const FAKES = {
  "./monitor.js": `
    export async function monitorCommsProvider(opts) {
      const t = globalThis.__comms516;
      t.monitorCalls.push(opts);
      t.loadsAtMonitorStart.push(t.cursorLoads.length);
      if (t.startError) throw t.startError;
      return { stop: () => { t.stops++; } };
    }`,
  "./state.js": `
    export function createCursorStore(path) {
      const t = globalThis.__comms516;
      t.cursorPaths.push(path);
      // load finishes a tick later, so a start that doesn't await it reaches the monitor first.
      const store = { load: async (now) => { await new Promise((r) => setImmediate(r)); t.cursorLoads.push(now); } };
      t.cursorStores.push(store);
      return store;
    }`,
};
// The state files' real paths, which follow OPENCLAW_STATE_DIR; own-posts.test.js pins what they are, set and unset.
const { CURSORS_FILE, OWN_POSTS_FILE, QUEUE_FILE } = await import("../src/paths.js");
const channel = stubSdk(FAKES) ? await import("../src/channel.js") : null;
if (channel) (await import("../src/runtime.js")).setCommsRuntime({ logging: { getChildLogger: (b) => ({ bindings: b }) } });

const CFG = { channels: { "todoist-comms": { token: "tok-516", workspaceId: "11", botUserId: "22" } } };

function ctxFor(over = {}) {
  const ac = new AbortController();
  const statuses = [];
  const ctx = { cfg: CFG, accountId: "default", abortSignal: ac.signal, setStatus: (s) => statuses.push(s), log: { info: () => {} }, ...over };
  return { ctx, ac, statuses };
}
const start = (ctx) => channel.commsPlugin.base.gateway.startAccount(ctx);

test("516: startAccount starts the monitor, wires account status, and stops it once on abort", { skip }, async () => {
  const { ctx, ac, statuses } = ctxFor();
  let done = false;
  const run = start(ctx).then(() => { done = true; });
  await tick();
  await tick();
  assert.equal(seen.monitorCalls.length, 1);
  const opts = seen.monitorCalls[0];
  assert.equal(opts.accountId, "default");
  assert.equal(opts.config, CFG);
  assert.equal(opts.abortSignal, ctx.abortSignal, "the monitor gets the account's signal");
  assert.deepEqual(opts.runtime, { fallbackFor: { bindings: { channel: "todoist-comms", accountId: "default" } } });
  assert.deepEqual([opts.queuePath, opts.ownPostsPath, seen.cursorPaths[0]], [QUEUE_FILE, OWN_POSTS_FILE, CURSORS_FILE]);
  assert.equal(opts.cursors, seen.cursorStores[0], "the monitor gets the cursor store");
  assert.equal(seen.cursorLoads.length, 1, "the cursors are loaded once");
  assert.equal(typeof seen.cursorLoads[0], "number");
  assert.deepEqual(seen.loadsAtMonitorStart, [1], "the load finished before the monitor started");
  opts.statusSink({ running: true, lastStartAt: 5 });
  assert.deepEqual(statuses, [{ accountId: "default", running: true, lastStartAt: 5 }]);
  assert.equal(done, false, "pending while the monitor runs");
  assert.equal(seen.stops, 0, "no stop before the abort");
  ac.abort();
  await within(run, "the channel run after abort");
  assert.equal(seen.stops, 1);
});

test("516: an abort while the account is still starting stops the monitor once, and a second abort does nothing", { skip }, async () => {
  const { ctx, ac } = ctxFor();
  const run = start(ctx);
  assert.equal(seen.monitorCalls.length, 0, "the cursors are still loading");
  ac.abort();
  await within(run, "the channel run aborted while starting");
  ac.abort();
  ac.signal.dispatchEvent(new Event("abort"));
  await tick();
  assert.deepEqual([seen.monitorCalls.length, seen.stops], [1, 1]);
});

test("516: with no setStatus the monitor gets no status sink", { skip }, async () => {
  const { ctx, ac } = ctxFor({ setStatus: undefined });
  const run = start(ctx);
  await tick();
  await tick();
  assert.equal(seen.monitorCalls[0].statusSink, undefined);
  ac.abort();
  await within(run, "the channel run after abort");
});

test("516: the monitor gets the runtime the gateway gave the account", { skip }, async () => {
  const runtime = { log: () => {} };
  const { ctx, ac } = ctxFor({ runtime });
  const run = start(ctx);
  await tick();
  await tick();
  assert.equal(seen.monitorCalls[0].runtime, runtime);
  ac.abort();
  await within(run, "the channel run after abort");
});

test("516: a monitor that fails to start fails the account with its error", { skip }, async () => {
  const err = new Error("no workspace");
  seen.startError = err;
  await assert.rejects(within(start(ctxFor().ctx), "the account whose monitor failed"), (e) => e === err);
  assert.equal(seen.stops, 0);
});

test("516: an unconfigured account is refused before the monitor starts", { skip }, async (t) => {
  for (const k of ["TODOIST_API_TOKEN", "COMMS_WORKSPACE_ID", "COMMS_BOT_USER_ID"]) {
    const was = process.env[k];
    delete process.env[k];
    t.after(() => { if (was !== undefined) process.env[k] = was; });
  }
  const { ctx } = ctxFor({ cfg: { channels: { "todoist-comms": {} } } });
  await assert.rejects(within(start(ctx), "the unconfigured start"), /Todoist Comms is not configured for "default"/);
  assert.equal(seen.monitorCalls.length, 0);
});
