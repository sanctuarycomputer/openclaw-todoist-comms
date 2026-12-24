// The Todoist Comms ChannelPlugin object (forked from openclaw-twist), shared by the runtime entry (index.js) and the
// lightweight setup entry (setup-entry.js).
import { createChatChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { resolveLoggerBackedRuntime } from "openclaw/plugin-sdk/extension-shared";
import { createAccountStatusSink } from "openclaw/plugin-sdk/channel-outbound";
import { runStoppableMonitor } from "./stoppable-monitor.js";
import { getCommsRuntime } from "./runtime.js";
import { commsConfigAdapter, resolveCommsAccount, resolveRequireMention } from "./config.js";
import { commsOutbound } from "./outbound.js";
import { monitorCommsProvider } from "./monitor.js";
import { createCursorStore } from "./state.js";
import { statePaths } from "./paths.js";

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
  const paths = statePaths(); // throws on a state folder it refuses: the start fails before any file is touched
  const logger = core.logging.getChildLogger({ channel: "todoist-comms", accountId: ctx.accountId });
  const runtime = resolveLoggerBackedRuntime(ctx.runtime, logger);
  const statusSink = ctx.setStatus
    ? createAccountStatusSink({ accountId: ctx.accountId, setStatus: ctx.setStatus })
    : undefined;
  const cursors = createCursorStore(paths.cursors, { log: (m) => ctx.log?.info?.(`[${ctx.accountId}] todoist-comms: ${m}`) });
  await cursors.load(Date.now());
  ctx.log?.info?.(`[${ctx.accountId}] starting Todoist Comms poller (workspace ${account.workspaceId})`);
  await runStoppableMonitor({
    abortSignal: ctx.abortSignal,
    start: async () =>
      monitorCommsProvider({
        accountId: account.accountId,
        config: ctx.cfg,
        runtime,
        abortSignal: ctx.abortSignal,
        statusSink,
        cursors,
        queuePath: paths.queue,
        ownPostsPath: paths.ownPosts,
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
      isEnabled: (account) => account.enabled !== false,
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
