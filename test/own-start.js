// Each start of the monitor under test keeps openclaw's runtime as it was given it (comms-plugin-683). Not a test file.
// The plugin keeps one runtime for the process, and stop() leaves a running turn to end by itself. So a turn that
// outlived its test asked for the runtime after the next test had set its own, and was counted as one of that test's.
import "./no-network.js";
import { AsyncLocalStorage } from "node:async_hooks";

const own = new AsyncLocalStorage();

/** The runtime of the start this code runs under, however late; undefined outside any. */
export const ownRuntime = () => own.getStore();

/**
 * Runs `go` (the monitor's start) with `runtime` as openclaw's. All that comes of it, its timers and turns included,
 * keeps this runtime after a later start has set another.
 */
export function startOwn(setRuntime, runtime, go) {
  const mine = () => own.getStore() ?? runtime;
  setRuntime({
    get config() { return mine().config; },
    get logging() { return mine().logging; },
    get channel() { return mine().channel; },
  });
  return own.run(runtime, go);
}
