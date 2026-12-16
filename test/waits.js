// Bounded waits for the tests. Not a test file.
import "./no-network.js";

export const tick = () => new Promise((r) => setImmediate(r));

/** `p`, or a rejection naming `label` after `ms`: a wait that never ends fails its own test, not the whole run. */
export function within(p, label, ms = 2000) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: still pending after ${ms} ms`)), ms);
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}
