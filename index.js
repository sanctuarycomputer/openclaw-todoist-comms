// Todoist Comms channel plugin — runtime entry (forked from openclaw-twist). Gateway-managed: the
// poll loop runs inside the gateway via the plugin's gateway.startAccount lifecycle.
import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { commsPlugin } from "./src/channel.js";
import { watchRecovery } from "./src/recovery.js";
import { setCommsRuntime } from "./src/runtime.js";

export default defineChannelPluginEntry({
  id: "todoist-comms",
  name: "Todoist Comms",
  description: "Todoist Comms channel plugin for OpenCLAW: poll-based direct messages for a bot account.",
  plugin: commsPlugin,
  setRuntime: setCommsRuntime,
  registerFull: (api) => watchRecovery(api),
});
