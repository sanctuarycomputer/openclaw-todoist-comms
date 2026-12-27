// The ids of the bot's posts that are not a turn's reply: alerts, the Critical, the dead-letter apology, the message
// tool's sends and cron deliveries. After a restart, recovery looks for a bot post to tell whether an interrupted turn
// was answered, and these must not count. An id is saved before its post is sent, so a crash between the two leaves an
// id that matches nothing, never a post that looks like a reply.
import { readFileSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { ALERT_HEADER } from "./consumer.js";
import { isMessage, isSelfAuthored } from "./routing.js";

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
  try {
    const file = await open(tmp, "w");
    try {
      await file.writeFile(JSON.stringify({ posts: Object.fromEntries(posts) }, null, 1));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * The store for this file, shared by everyone in the process who opens it. The last to bring a log or a clock lends it.
 * - `add(id)` resolves once the id is on disk, or once the failure is logged: it never rejects, and the id is kept in
 *   memory either way.
 * - `has(id)`: whether the bot posted it as something other than a reply.
 * - `readable`: false, until the process ends, when the file was there at first open and couldn't be read. What it held
 *   is then unknown, so no bot post can be called a reply.
 * @param {{ path: string, now?: () => number, log?: (m: string) => void }} options
 */
export function createOwnPosts({ path: anyPath, now, log }) {
  const path = resolve(anyPath);
  const shared = STORES.get(path);
  if (shared) {
    Object.assign(shared.deps, now && { now }, log && { log });
    return shared.store;
  }
  const deps = { now: now ?? Date.now, log: log ?? ((m) => console.warn(`[todoist-comms] ${m}`)) };
  const say = (line) => {
    try {
      deps.log(line);
    } catch {
      // a broken log must not hold a post back
    }
  };
  let posts = new Map();
  let readable = true;
  try {
    posts = load(path);
  } catch (err) {
    readable = false;
    say(`the list of the bot's own posts can't be read, so after this restart no post counts as a reply: ${String(err)}`);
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
      }).catch((err) => say(`the list of the bot's own posts can't be saved: ${String(err)}`));
      return writes;
    },
  };
  STORES.set(path, { store, deps });
  return store;
}

/**
 * Is a reply of the bot's among these messages, sent since the turn started?
 * With `after`, the conversation's last message index as the turn started (kept for this claim), a reply is a post above
 * it: Comms's own order, which no clock can skew. That leans on Comms showing a post to a read made after the post
 * returned, the same thing this check needs to find a reply at all. Without it, a post counts when Comms's time for it
 * is past the box's time of the claim: two clocks that must agree, and a Comms clock ahead takes the answer to the
 * message before for this one's. Comms times are whole seconds, so a post in the claim's own second may be the answer
 * to the message before, and is not counted. One above the index `upTo`, or dated after `until`, in ms, is not one (comms-plugin-694).
 * A post in the list is not one, nor is an alert, known by its header even when its id couldn't be saved. When the list
 * couldn't be read nothing is: a possible second answer beats a lost one.
 */
export function replyLanded(posts, { claimedAt, after, upTo = Infinity, until = Infinity, botUserId, ownPosts }) {
  const since = (claimedAt ?? 0) / 1000;
  const sinceTurn = Number.isInteger(after) ? (p) => Number.isInteger(p.obj_index) && p.obj_index > after && p.obj_index <= upTo : (p) => p.posted_ts > since;
  return ownPosts.readable && posts.some((p) =>
    isSelfAuthored(p.creator, botUserId) && sinceTurn(p) && !(p.posted_ts * 1000 > until) && isMessage(p) && !ownPosts.has(p.id) && !String(p.content ?? "").startsWith(ALERT_HEADER));
}
