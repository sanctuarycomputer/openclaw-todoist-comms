// The one way the plugin posts a message to Comms: postToComms to a DM, postToThread to a thread. No openclaw SDK import.
import { fromPeer, newPostId } from "../comms-api/ids.js";
import { cleanAudience, droppedFrom } from "./audience.js";
import { isBareCronFailureAlert, stripMentionMarkup, stripPreHeaderNarration } from "./routing.js";

/** The API's id of a peer's conversation, or a throw unless it is the bot's DM with one of `owners` (dms.js postableTo, or answerableTo for an answer). */
export async function assertOwnersDm({ dms, owners, peer, signal }) {
  const conversationId = fromPeer(peer);
  const { dm, other, why } = await dms.check(conversationId, signal);
  if (dm) await owners.prime?.(other, signal); // the email rule asks who they are (comms-plugin-731)
  if (!dm || !owners.has(String(other))) {
    throw new Error(`todoist-comms: conv:${peer} is not the owner's DM: nothing was sent (${why ?? "the other person is not in allowFrom"})`);
  }
  return conversationId;
}

/**
 * Post `text` to a peer → `{ messageId }`, or `{ messageId: undefined, suppressed: true }` for the bare cron failure
 * alert, which repeats a report (isBareCronFailureAlert). Throws when the target is refused, the request fails, or the
 * answer doesn't show that the message landed, so a reply's turn runs again.
 *
 * `reply: true` is for a turn's reply only. Any other post has its id saved first (own-posts.js).
 * The id is made here, once per post: the client's own retries carry it, and Comms then keeps one message.
 * What is suppressed or cut is logged, so a message eaten by mistake can be found.
 * @param {{ client: any, dms: any, owners: any, ownPosts: any, peer: string, text: string, reply?: boolean, signal?: AbortSignal }} p
 */
export async function postToComms({ client, dms, owners, ownPosts, peer, text, reply, signal }) {
  if (isBareCronFailureAlert(text)) {
    console.warn(`[todoist-comms] suppressed bare cron failure alert to conv:${peer} (redundant with Job Failure Alert): ${String(text).slice(0, 160)}`);
    return { messageId: undefined, suppressed: true };
  }
  const conversationId = await assertOwnersDm({ dms, owners, peer, signal });
  const body = stripPreHeaderNarration(text);
  if (body !== text) {
    console.warn(`[todoist-comms] stripped ${text.length - body.length} chars of pre-header narration from post to conv:${peer}`);
  }
  const id = newPostId();
  if (reply !== true) await ownPosts.add(id);
  const answer = await client.addConversationMessage(conversationId, body, { id, signal });
  // The client answers a 2xx that has no message with the post as sent, which has no obj_index.
  if (answer.id !== id || !Number.isInteger(answer.obj_index)) {
    throw new Error(`todoist-comms: Comms didn't confirm the post to conv:${peer}`);
  }
  return { messageId: id };
}

/**
 * Throws unless the thread policy, read now, is "open" or "allowlist": threads are dark otherwise (contract
 * comms-channel 1.1 §3). A policy that throws, or none, is off. Every thread post is behind it, the outbound send's
 * reads too (comms-plugin-576).
 * @param {() => string} policy
 */
export function assertThreadsOn(policy) {
  let value;
  try {
    value = policy();
  } catch {
    value = "disabled";
  }
  if (value !== "open" && value !== "allowlist") throw new Error(`todoist-comms: threads are off (groupPolicy ${value}): nothing was sent`);
}

/** The error_code of the 403 Comms gives a comment on a closed thread (639 E7); other refusals may share it. */
const CLOSED_CODE = 109;

/**
 * A closed thread's refusal (comms-plugin-641). Nobody can comment there, so it is final: `skipReason` has the consumer
 * set the item aside, with no retry and no apology (consumer.js recordFailure).
 */
const closedError = (peer) => Object.assign(new Error(`todoist-comms: thread:${peer} is closed: nothing was sent`), { skipReason: "thread-closed" });

/** Throws closedError when `thread`, as Comms just gave it, is closed. */
export function assertThreadOpen(thread, peer) {
  if (thread?.closed === true) throw closedError(peer);
}

/** A refused comment's error: the final one when Comms' code says closed and the thread reads so, else `err` as it is. */
async function refusal(err, { client, threadId, signal }) {
  if (err?.status !== 403 || err.error_code !== CLOSED_CODE) return err;
  const thread = await client.getThread(fromPeer(threadId), signal).catch(() => null);
  return thread?.closed === true ? closedError(threadId) : err;
}

/**
 * Comment `text` on a thread (a peer) → `{ messageId }`, with `dropped` when Comms didn't notify everyone it names
 * (audience.js droppedFrom, comms-plugin-641), or `{ messageId: undefined, suppressed: true }` for the bare
 * cron failure alert. The plugin's one `addComment` (comms-plugin-576). Refused, with nothing sent or recorded:
 * - while threads are off: `policy()`, read at the call, is anything but "open" or "allowlist" (a policy that throws,
 *   or none, is off: a post fails safe);
 * - when the audience, cleaned (whole-number people other than the bot, named groups other than the markers), names
 *   nobody: a thread post always tells someone, and never the whole channel.
 * What is sent is the cleaned audience, both lists always, and the text without mention markup, which could notify
 * someone the audience leaves out (routing.js stripMentionMarkup). `reply` and the id are as postToComms's.
 * @param {{ client: any, ownPosts: any, policy: () => string, botUserId: string|number, threadId: string, text: string,
 *   audience: any, reply?: boolean, log?: (m: string) => void, signal?: AbortSignal }} p
 */
export async function postToThread({ client, ownPosts, policy, botUserId, threadId, text, audience, reply, signal, log = (m) => console.warn(`[todoist-comms] ${m}`) }) {
  assertThreadsOn(policy);
  const told = cleanAudience(audience, botUserId);
  if (told.recipients.length === 0) throw new TypeError("todoist-comms: a thread post needs a person to notify: nothing was sent");
  if (isBareCronFailureAlert(text)) {
    console.warn(`[todoist-comms] suppressed bare cron failure alert to thread:${threadId} (redundant with Job Failure Alert): ${String(text).slice(0, 160)}`);
    return { messageId: undefined, suppressed: true };
  }
  const report = stripPreHeaderNarration(text);
  if (report !== text) {
    console.warn(`[todoist-comms] stripped ${text.length - report.length} chars of pre-header narration from post to thread:${threadId}`);
  }
  const body = stripMentionMarkup(report);
  if (body !== report) log(`took mention markup out of a post to thread:${threadId}`);
  const id = newPostId();
  if (reply !== true) await ownPosts.add(id);
  let answer;
  try {
    answer = await client.addComment(fromPeer(threadId), body, { id, recipients: told.recipients, groups: told.groups, signal });
  } catch (err) {
    throw await refusal(err, { client, threadId, signal });
  }
  // The client has checked the answer is this comment, at this thread; an answer without its index (a 2xx with no
  // comment, which the client gives back as the post sent) shows nothing landed, as a DM's (spec Design 2).
  if (!Number.isInteger(answer?.obj_index)) throw new Error(`todoist-comms: Comms didn't confirm the post to thread:${threadId}`);
  // It has landed, so whom Comms left out is said and handed back, never thrown: a retry would be a second comment.
  const dropped = droppedFrom(told, answer);
  if (!dropped) return { messageId: id };
  log(`Comms didn't notify everyone comment ${id} on thread:${threadId} named: people [${dropped.recipients.join(", ")}], groups [${dropped.groups.join(", ")}]`);
  return { messageId: id, dropped };
}
