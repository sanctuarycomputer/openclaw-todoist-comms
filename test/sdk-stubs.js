// Stubs for the openclaw modules src/ imports: openclaw isn't installed here, so an in-thread loader hook (node:module
// registerHooks, Node >=22.15) answers for them. Not a test file. Call stubSdk before importing the module under test,
// and pass `{ skip }` to its tests: on an older Node they skip.
import "./no-network.js";
import module from "node:module";

const canHook = typeof module.registerHooks === "function";
export const skip = canHook ? false : "needs node:module registerHooks (Node >=22.15)";

// Only names every OpenClaw version in test/fixtures/plugin-sdk-exports.json exports (sdk-exports.test.js checks them).
export const STUBS = {
  "openclaw/plugin-sdk/channel-core": `
    export const createChatChannelPlugin = (x) => x;`,
  "openclaw/plugin-sdk/extension-shared": `
    export const resolveLoggerBackedRuntime = (runtime, logger) => runtime ?? { fallbackFor: logger };`,
  "openclaw/plugin-sdk/channel-outbound": `
    export const createAccountStatusSink = ({ accountId, setStatus }) => (s) => { setStatus({ accountId, ...s }); };`,
  "openclaw/plugin-sdk/channel-ingress-runtime": `
    export function createChannelIngressResolver() { throw new Error("stub: admission is passed in"); }
    export const defineStableChannelIngressIdentity = (x) => x;`,
  "openclaw/plugin-sdk/channel-inbound": `
    export const createChannelInboundEnvelopeBuilderAsync = async () => ({ body }) => body;`,
  "openclaw/plugin-sdk/runtime-store": `
    export function createPluginRuntimeStore({ errorMessage }) {
      let rt = null;
      return {
        setRuntime: (r) => { rt = r; },
        getRuntime: () => { if (!rt) throw new Error(errorMessage); return rt; },
        clearRuntime: () => { rt = null; },
      };
    }`,
  "openclaw/plugin-sdk/channel-config-helpers": `
    export const createTopLevelChannelConfigAdapter = (o) => o;`,
};

/** What inbound.js asks of openclaw's channel runtime before the turn: a route, and where its sessions are kept. */
export const routing = { resolveAgentRoute: () => ({ agentId: "main", sessionKey: "agent:main:todoist-comms:direct:u1", accountId: "default" }) };
export const session = { resolveStorePath: () => "/nonexistent", recordInboundSession() {} };

/** @param {Record<string, string>} [overrides] module source by specifier, in place of a stub above, or of a
 *   module of the plugin's own, by the specifier it is imported with ("./monitor.js"). False when it can't. */
export function stubSdk(overrides = {}) {
  if (!canHook) return false;
  const stubs = { ...STUBS, ...overrides };
  module.registerHooks({
    resolve(spec, ctx, next) {
      if (spec in stubs) return { url: `stub:${spec}`, shortCircuit: true };
      // A new SDK import fails here, loudly, instead of resolving to nothing.
      if (spec.startsWith("openclaw/")) throw new Error(`unstubbed openclaw specifier: ${spec}`);
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url.startsWith("stub:")) return { format: "module", source: stubs[url.slice(5)], shortCircuit: true };
      return next(url, ctx);
    },
  });
  return true;
}
