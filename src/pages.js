// The two ways the plugin reads messages, kept apart. The newest page takes no index, ever. A forward page takes an
// index and is checked row by row, because what it skips would never be read again.

import { toPeer } from "../comms-api/ids.js";

export const PAGE_SIZE = 30;

/** The newest messages of a conversation (the API's base58 id), newest first. */
export const readNewest = (client, conversationId, signal) => client.getConversationMessages(conversationId, { limit: PAGE_SIZE, signal });

/**
 * A thread's newest comments (the API's base58 id; comms-plugin-576): its last index from getThread, then the page of
 * PAGE_SIZE up to it, oldest first. None when it has none. A page that starts later than asked (a row Comms no longer
 * has) is read again from where it starts, as forward() does (final-1 FA3). Throws when the thread can't be read.
 */
export async function readNewestComments(client, threadId, signal) {
  const thread = await client.getThread(threadId, signal);
  const last = thread?.last_obj_index;
  if (!Number.isInteger(last)) throw new Error(`todoist-comms: thread:${toPeer(threadId)} has no last_obj_index`);
  if (last < 0) return [];
  const from = Math.max(0, last - (PAGE_SIZE - 1));
  const read = (fromObjIndex) => client.getComments(threadId, { limit: PAGE_SIZE, fromObjIndex, signal });
  try {
    return await read(from);
  } catch (err) {
    if (!Number.isInteger(err?.firstObjIndex) || err.firstObjIndex <= from) throw err;
    return read(err.firstObjIndex);
  }
}

/**
 * One page forward from `from`, oldest first → `{ rows, gaps, inOrder }`.
 *
 * The rows should rise by one from `from`. An index that is missing is taken as a row Comms no longer has: it is one
 * of `gaps` (`{ from, to }`, both included) and the rows after it are kept. A row that repeats an index, or starts
 * below `from`, makes the page `inOrder: false`, with no rows.
 *
 * The client throws when a page doesn't start at `from`, and says where it starts (`firstObjIndex`); the page is then
 * read once more from there. A second wrong start throws: the conversation waits for the next poll.
 */
export const readForward = (client, conversationId, from, signal) =>
  forward((fromObjIndex) => client.getConversationMessages(conversationId, { limit: PAGE_SIZE, fromObjIndex, signal }), from);

/** A thread's comments, one page forward from `from` (comms-plugin-555): readForward's rules, over getComments. */
export const readCommentsForward = (client, threadId, from, signal) =>
  forward((fromObjIndex) => client.getComments(threadId, { limit: PAGE_SIZE, fromObjIndex, signal }), from);

async function forward(read, from) {
  if (!Number.isInteger(from) || from < 0) throw new TypeError("comms: a forward page needs an index, an integer from 0");
  const outOfOrder = { rows: [], gaps: [], inOrder: false };
  let rows;
  try {
    rows = await read(from);
  } catch (err) {
    if (!Number.isInteger(err?.firstObjIndex)) throw err;
    if (err.firstObjIndex < from) return outOfOrder;
    rows = await read(err.firstObjIndex);
  }
  const gaps = [];
  let next = from;
  for (const { obj_index: index } of rows) {
    if (index < next) return outOfOrder;
    if (index > next) gaps.push({ from: next, to: index - 1 });
    next = index + 1;
  }
  return { rows, gaps, inOrder: true };
}
