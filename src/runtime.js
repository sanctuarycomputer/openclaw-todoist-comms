// Stores the PluginRuntime injected by the gateway so inbound/outbound code can
// reach core.channel.* helpers (inbound dispatch, session recording, mentions).
// Mirrors the bundled channels' runtime-store pattern.
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";

const store = createPluginRuntimeStore({
  channel: "todoist-comms",
  errorMessage: "Todoist Comms runtime not initialized",
});

export const setCommsRuntime = store.setRuntime;
export const getCommsRuntime = store.getRuntime;
export const clearCommsRuntime = store.clearRuntime;
