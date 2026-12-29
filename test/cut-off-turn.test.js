// A turn openclaw cuts off as it stops (twist-plugin-710): the message is answered once, whether or not openclaw had
// claimed it, by the next process and by the same one. The real monitor over the in-memory Comms (thread-harness.js),
// and a fake openclaw that ends a turn, claims a message and refuses one as openclaw 2026.10.35 was seen to.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { BOT, DM, OWNER, dmWith, idOf } from "./fake-comms.js";
import { skip } from "./sdk-stubs.js";
import { T0, start } from "./thread-harness.js";
import { BACKOFF_MS } from "../src/consumer.js";

const ID = idOf(100);
const ITEM = `conv-msg:${ID}`;
const row = (i, over = {}) => ({ id: idOf(100 + i), obj_index: i, creator: OWNER, creator_name: "User B", posted_ts: T0 / 1000 - 5, content: `text ${i}`, attachments: [], system_message: null, deleted: false, ...over });

/**
 * openclaw over its stops. It remembers in memory each id it was given, and on disk each it claimed, and refuses either
 * without a word. `stop()` ends every turn with nothing. It forgets the id of a turn it so ends only when the plugin
 * passed it a lifecycle and it had not claimed the message. `next(sameProcess)` is openclaw after the stop: its own
 * recovery finishes each turn it had claimed (`owed`).
 */
function openclaw({ holdAt }) {
  const claimed = new Set();
  const owed = [];
  const turns = [];
  let memory = new Set();
  let cut = Promise.withResolvers();
  let hold = holdAt;
  return {
    turns, owed, claimed,
    get memory() { return memory; },
    async dispatch(ctx, delivery, lifecycle) {
      const id = ctx.MessageSid;
      turns.push(id);
      if (memory.has(id) || claimed.has(id)) return;
      memory.add(id);
      const stopped = cut.promise;
      if (hold === "before the claim") {
        await stopped;
        if (lifecycle) memory.delete(id);
        return;
      }
      claimed.add(id);
      await lifecycle?.onAdopted();
      if (hold === "after the claim") {
        await stopped;
        owed.push(id);
        return;
      }
      await delivery.deliver({ text: `answer to ${id}` });
    },
    stop() { cut.resolve(); },
    next(sameProcess) {
      cut = Promise.withResolvers();
      hold = undefined;
      if (!sameProcess) memory = new Set();
    },
  };
}

for (const [how, sameProcess] of [["a restart in the same process", true], ["a deploy: a new process", false]]) {
  for (const holdAt of ["before the claim", "after the claim"]) {
    test(`710: a DM cut off ${holdAt} is answered once, over ${how}`, { skip }, async (t) => {
      const conversations = { [DM.id]: dmWith(OWNER, [row(0)]) };
      const { rows } = conversations[DM.id];
      const claw = openclaw({ holdAt });
      const h = await start(t, { conversations, dispatch: claw.dispatch });
      await h.until(() => (holdAt === "before the claim" ? claw.memory : claw.claimed).has(ID), "openclaw has the DM");
      claw.stop();
      // openclaw cuts its turns off 0.2 to 0.4 s before it stops the channel: time for the plugin to save the row.
      await h.until(() => h.items().find((i) => i.id === ITEM).state !== "processing", "the cut-off turn is saved");
      h.stop();
      const queue = Object.fromEntries(h.items().map((i) => [i.id, i]));
      claw.next(sameProcess);
      const after = await start(t, { conversations, dispatch: claw.dispatch, queue });
      after.clock.t += BACKOFF_MS[0] + 1; // past the wait for the next try
      for (const id of claw.owed) rows.push(row(1, { id: "recovered", creator: BOT, creator_name: "User A", content: `answer to ${id}` }));
      await after.cycles(3);
      await after.until(() => after.items().find((i) => i.id === ITEM)?.state === "done", "the DM done");
      assert.deepEqual(rows.filter((r) => r.creator === BOT).map((r) => r.content), [`answer to ${ID}`], `turns asked for: ${claw.turns.join(", ")}`);
    });
  }
}
