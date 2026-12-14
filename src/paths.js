// The plugin's own state files, in one folder so they survive, or are lost, together. The queue is the delivery
// record; the cursors are only a refetch bound; the own posts are what recovery must not take for a reply.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const STATE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", ".state");

export const CURSORS_FILE = join(STATE_DIR, "cursors.json");
export const QUEUE_FILE = join(STATE_DIR, "queue.json");
export const OWN_POSTS_FILE = join(STATE_DIR, "own-posts.json");
