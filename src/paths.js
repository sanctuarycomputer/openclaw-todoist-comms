// The plugin's own state files, in one folder so they survive, or are lost, together. The queue is the delivery
// record; the cursors are only a refetch bound; the own posts are what recovery must not take for a reply.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `$OPENCLAW_STATE_DIR/comms-state` (contract comms-channel §7). Never beside this module when that is set: openclaw
 * runs the plugin from a copy it makes anew at each boot, so a file kept beside the code is gone at the next one.
 * With the env var unset or empty (CI, a laptop) it is `.state` in the plugin's own folder.
 */
export const stateDir = (env) =>
  env.OPENCLAW_STATE_DIR ? join(env.OPENCLAW_STATE_DIR, "comms-state") : join(dirname(fileURLToPath(import.meta.url)), "..", ".state");

const STATE_DIR = stateDir(process.env);

export const CURSORS_FILE = join(STATE_DIR, "cursors.json");
export const QUEUE_FILE = join(STATE_DIR, "queue.json");
export const OWN_POSTS_FILE = join(STATE_DIR, "own-posts.json");
