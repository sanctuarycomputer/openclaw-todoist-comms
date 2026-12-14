// The ids of the bot's posts that are not a turn's reply: alerts, the Critical, the dead-letter apology, the message
// tool's sends and cron deliveries. After a restart, recovery looks for a bot post to tell whether an interrupted turn
// was answered, and these must not count. An id is saved before its post is sent, so a crash between the two leaves an
// id that matches nothing, never a post that looks like a reply.
import { readFileSync } from "node:fs";
import { mkdir, open, rename } from "node:fs/promises";
import { dirname } from "node:path";

const KEEP_MS = 7 * 24 * 3600_000;

// One store per file: the message tool and the poll loop both add to it, and two would overwrite each other's ids.
const STORES = new Map(); // path -> store
let tmpCounter = 0; // a staged file of its own per write, as in queue.js

/** The ids in the file, each with when it was added. Throws when the file is there but isn't such a list. */
function load(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return new Map(); // nothing recorded yet
    throw err;
  }
  const posts = JSON.parse(raw)?.posts;
  if (!posts || typeof posts !== "object" || Array.isArray(posts)) throw new Error("it has no list of posts");
  const entries = Object.entries(posts);
  if (!entries.every(([, at]) => Number.isFinite(at))) throw new Error("a post in it has no time");
  return new Map(entries);
}

async function save(path, posts) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${tmpCounter++}.tmp`;
  const file = await open(tmp, "w");
  try {
    await file.writeFile(JSON.stringify({ posts: Object.fromEntries(posts) }, null, 1));
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(tmp, path);
}

/**
 * The store for this file, shared by everyone in the process who opens it; the last to open it lends its log and clock.
 * - `add(id)` resolves once the id is on disk, or once the failure is logged: it never rejects, and the id is kept in
 *   memory either way.
 * - `has(id)`: whether the bot posted it as something other than a reply.
 * - `readable`: false, until the process ends, when the file was there at first open and couldn't be read. What it held
 *   is then unknown, so no bot post can be called a reply.
 */
export function createOwnPosts({ path, now = Date.now, log }) {
  const shared = STORES.get(path);
  if (shared) {
    Object.assign(shared.deps, { now, log });
    return shared.store;
  }
  const deps = { now, log };
  let posts = new Map();
  let readable = true;
  try {
    posts = load(path);
  } catch (err) {
    readable = false;
    deps.log(`the list of the bot's own posts can't be read, so after this restart no post counts as a reply: ${String(err)}`);
  }
  let writes = Promise.resolve();
  const store = {
    readable,
    has: (id) => posts.has(id),
    add(id) {
      posts.set(id, deps.now());
      writes = writes.then(async () => {
        for (const [old, at] of posts) if (deps.now() - at > KEEP_MS) posts.delete(old);
        await save(path, posts);
      }).catch((err) => deps.log(`the list of the bot's own posts can't be saved: ${String(err)}`));
      return writes;
    },
  };
  STORES.set(path, { store, deps });
  return store;
}
