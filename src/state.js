// Cursor persistence for the Comms channel. The cursor (highest obj_index swept per
// thread / conversation) is a REFETCH BOUND only — dedup and the delivery guarantee
// live in the queue store (queue.js), which records every item id ever enqueued. The
// cursor advances only after a sweep's items are durably enqueued (see producer.js).
// The producer ALSO marks the conversation read in Comms after sweeping it (a scale
// bound, so the unread list can't grow unbounded).
import { readFile, rename, mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";

// Unique tmp file per write — see queue.js. The cursor store is NOT memoized per path, so
// an in-process channel restart really can have two live stores over one file; a shared
// `${filePath}.tmp` would let one truncate the other's staged snapshot mid-rename.
let tmpCounter = 0;
const tmpName = (filePath) => `${filePath}.${process.pid}.${tmpCounter++}.tmp`;

export function createCursorStore(filePath, { log } = {}) {
  /** @type {{threads:Record<string,number>, conversations:Record<string,number>}} */
  let data = { threads: {}, conversations: {} };
  let loaded = false;
  let writeChain = Promise.resolve();
  const moving = new Map(); // a cursor being saved -> its write

  /**
   * @param {number} [now] epoch ms, used only to name a quarantined corrupt file.
   *   Passed in (never read from the clock here) so this module stays deterministic.
   */
  async function load(now = 0) {
    let raw;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (err) {
      if (err.code !== "ENOENT") throw err; // real IO fault: fail loudly, don't invent empty cursors
    }
    if (raw !== undefined) {
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("cursor file is not an object");
        // Read as empty, a bad field would quietly make every conversation first sight; quarantined, it is said once.
                const { conversations } = parsed;
        if (conversations != null && Object.prototype.toString.call(conversations) !== "[object Object]") throw new Error("its conversations field is not an object");
        // A bad threads field (comms-plugin-555) is read as empty, said once: the good conversations are kept, since
        // quarantining the file would make every DM first sight to save thread cursors.
        let { threads } = parsed;
        if (threads != null && Object.prototype.toString.call(threads) !== "[object Object]") {
          log?.(`cursor store at ${filePath}: its threads field is not an object, read as empty (every thread is first sight)`);
          threads = undefined;
        }
        data = {
          threads: threads ?? {},
          conversations: parsed.conversations ?? {},
        };
      } catch (err) {
        // Same treatment as the queue store: an unreadable file (half-written before a hard
        // crash, hand-edited) must not boot-loop the account. Quarantine it and start empty
        // — every thread/conv then reads as first sight, so the grace window baselines the
        // backlog away instead of replying to history.
        const quarantine = `${filePath}.corrupt-${now}`;
        try {
          await rename(filePath, quarantine);
          log?.(`cursor store at ${filePath} is corrupt (${String(err)}) — quarantined to ${quarantine}, starting empty`);
        } catch (renameErr) {
          log?.(`cursor store at ${filePath} is corrupt (${String(err)}) and could not be quarantined (${String(renameErr)}) — starting empty; it will be overwritten on the next write`);
        }
        data = { threads: {}, conversations: {} };
      }
    }
    loaded = true;
  }

  function persist() {
    const snapshot = JSON.stringify(data, null, 2);
    // tmp + fsync + atomic rename: a crash mid-write must never leave a half-written cursor
    // file behind. A rejected write is also swallowed for CHAINING purposes only (this
    // call's own promise still rejects), so one transient ENOSPC can't poison every later
    // persist by leaving writeChain permanently rejected.
    const p = writeChain.catch(() => {}).then(async () => {
      await mkdir(dirname(filePath), { recursive: true });
      const tmp = tmpName(filePath);
      const fh = await open(tmp, "w");
      try {
        await fh.writeFile(snapshot);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await rename(tmp, filePath);
    });
    writeChain = p.catch(() => {});
    return p;
  }

  function ensureLoaded() {
    if (!loaded) throw new Error("comms cursor store used before load()");
  }

  const isCursor = (v) => Number.isInteger(v) && v >= -1;

  /** Set and persist; a failed write puts the old value back and rejects. Callers have waited on `moving`. */
  async function save(kind, key, slot, cur, objIndex) {
    data[kind][key] = objIndex;
    const write = persist();
    moving.set(slot, write);
    try {
      await write;
    } catch (err) {
      if (cur === undefined) delete data[kind][key];
      else data[kind][key] = cur;
      throw err;
    } finally {
      moving.delete(slot);
    }
  }

  return {
    load,
    /** @returns {boolean} true if this thread/conv has never been seen. */
    isFirstSight(kind, id) {
      ensureLoaded();
      return data[kind][String(id)] === undefined;
    },
    /** @returns {number|"bad"} -Infinity at first sight; "bad" when the file holds anything but an integer from -1 up. */
    getCursor(kind, id) {
      ensureLoaded();
      const v = data[kind][String(id)];
      if (v === undefined) return -Infinity;
      return isCursor(v) ? v : "bad";
    },
    /**
     * Move the cursor up, never down, and not over a bad one: that is a person's to fix.
     * @returns {Promise<boolean>} whether this call moved it. A write that fails rejects and puts the cursor back, so
     *   the next poll reads the same page again and nothing that waits for the save is skipped. Two polls can run at
     *   once, so a call waits for an earlier one on the same cursor, and fails with it.
     */
    async setCursor(kind, id, objIndex) {
      ensureLoaded();
      const key = String(id);
      const slot = `${kind} ${key}`;
      while (moving.has(slot)) await moving.get(slot);
      const cur = data[kind][key];
      if (!Number.isFinite(objIndex) || !(cur === undefined || (isCursor(cur) && objIndex > cur))) return false;
      await save(kind, key, slot, cur, objIndex);
      return true;
    },
    /**
     * Move a valid cursor down to `objIndex` (an integer from -1 up), the one way a cursor goes down: only for a cursor
     * past the conversation's end (producer.js). A bad cursor stays a person's to fix.
     * @returns {Promise<boolean>} whether this call moved it; a failed write rejects as setCursor's does.
     */
    async resetCursor(kind, id, objIndex) {
      ensureLoaded();
      const key = String(id);
      const slot = `${kind} ${key}`;
      while (moving.has(slot)) await moving.get(slot);
      const cur = data[kind][key];
      if (!isCursor(objIndex) || !isCursor(cur) || objIndex >= cur) return false;
      await save(kind, key, slot, cur, objIndex);
      return true;
    },
  };
}
