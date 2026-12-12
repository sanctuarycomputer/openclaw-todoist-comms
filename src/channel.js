// The Todoist Comms ChannelPlugin object (forked from openclaw-twist), shared by the runtime entry (index.js) and the
// lightweight setup entry (setup-entry.js).
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createChatChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import {
  runStoppablePassiveMonitor,
  resolveLoggerBackedRuntime,
} from "openclaw/plugin-sdk/extension-shared";
import { createAccountStatusSink } from "openclaw/plugin-sdk/channel-lifecycle";
import { getCommsRuntime } from "./runtime.js";
import { commsConfigAdapter, resolveCommsAccount, resolveRequireMention } from "./config.js";
import { commsOutbound } from "./outbound.js";
import { monitorCommsProvider } from "./monitor.js";
import { createCursorStore } from "./state.js";

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STATE_DIR = join(PLUGIN_ROOT, ".state");
const STATE_FILE = join(STATE_DIR, "cursors.json");
// Durable ingestion queue — lives alongside the cursors file so both survive (or are
// lost) together; the cursor is only a refetch bound, the queue is the delivery record.
const QUEUE_FILE = join(STATE_DIR, "queue.json");
// Webhook latency breadcrumbs. Pure diagnostics: never read back by the pipeline, bounded
// by rotation, and safe to delete at any time.
const TRACE_FILE = join(STATE_DIR, "webhook-trace.jsonl");

export const meta = {
  id: "todoist-comms",
  label: "Todoist Comms",
  selectionLabel: "Todoist Comms (Workspace + Token)",
  detailLabel: "Todoist Comms",
  docsPath: "/channels/todoist-comms",
  blurb: "Todoist Comms direct messages for a bot account.",
  markdownCapable: true,
  quickstartAllowFrom: true,
};

async function startCommsAccount(ctx) {
  const core = getCommsRuntime();
  const account = resolveCommsAccount(ctx.cfg);
  if (!account.configured) {
    throw new Error(
      `Todoist Comms is not configured for "${ctx.accountId}" — set channels.todoist-comms.token + workspaceId + botUserId ` +
        "(or TODOIST_API_TOKEN / COMMS_WORKSPACE_ID / COMMS_BOT_USER_ID env vars).",
    );
  }
  const logger = core.logging.getChildLogger({ channel: "todoist-comms", accountId: ctx.accountId });
  const runtime = resolveLoggerBackedRuntime(ctx.runtime, logger);
  const statusSink = ctx.setStatus
    ? createAccountStatusSink({ accountId: ctx.accountId, setStatus: ctx.setStatus })
    : undefined;
  const cursors = createCursorStore(STATE_FILE, { log: (m) => ctx.log?.info?.(`[${ctx.accountId}] todoist-comms: ${m}`) });
  await cursors.load(Date.now());
  ctx.log?.info?.(`[${ctx.accountId}] starting Todoist Comms poller (workspace ${account.workspaceId})`);
  await runStoppablePassiveMonitor({
    abortSignal: ctx.abortSignal,
    start: async () =>
      monitorCommsProvider({
        accountId: account.accountId,
        config: ctx.cfg,
        runtime,
        abortSignal: ctx.abortSignal,
        statusSink,
        cursors,
        queuePath: QUEUE_FILE,
        tracePath: TRACE_FILE,
      }),
  });
}

export const commsPlugin = createChatChannelPlugin({
  base: {
    id: "todoist-comms",
    meta,
    capabilities: { chatTypes: ["direct", "group"], media: false, blockStreaming: true },
    reload: { configPrefixes: ["channels.todoist-comms"] },
    config: {
      ...commsConfigAdapter,
      isConfigured: (account) => account.configured,
      hasConfiguredState: ({ cfg }) => resolveCommsAccount(cfg).configured,
      describeAccount: (account) => ({
        configured: account.configured,
        extra: { workspaceId: account.workspaceId, botUserId: account.botUserId },
      }),
    },
    groups: {
      resolveRequireMention: ({ cfg, groupId }) =>
        resolveRequireMention(resolveCommsAccount(cfg), groupId),
    },
    gateway: { startAccount: startCommsAccount },
  },
  security: {
    dm: {
      channelKey: "todoist-comms",
      resolvePolicy: (account) => account.config.dmPolicy,
      resolveAllowFrom: (account) => account.config.allowFrom,
      defaultPolicy: "open",
    },
  },
  outbound: commsOutbound,
});
