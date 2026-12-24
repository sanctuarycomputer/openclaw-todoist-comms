// The alert that Comms didn't notify somebody a thread post named (comms-plugin-641). The post has landed and is never
// sent again; the owner is told, so they can add the person to the channel or tell them. No openclaw SDK import.
import { ALERT_HEADER, INCIDENT_REPEAT_MS } from "./consumer.js";

const oneLine = (x) => String(x ?? "").replace(/\s+/g, " ").trim();

/** Several posts' drops (audience.js droppedFrom) as one, each name once; null when there are none. */
export function mergeDropped(list) {
  const each = (key) => [...new Set(list.flatMap((d) => d[key]))];
  return list.length ? { recipients: each("recipients"), groups: each("groups") } : null;
}

/** `people`: the names of those not notified, undefined for one that isn't known. `groups`: how many groups weren't. */
export function notToldAlertText({ people, groups, title }) {
  const who = people.map(oneLine).filter(Boolean);
  const unnamed = people.length - who.length;
  if (unnamed) who.push(unnamed === 1 ? "someone" : `${unnamed} people`);
  if (groups) who.push(groups === 1 ? "1 group" : `${groups} groups`);
  const all = who.length > 1 ? `${who.slice(0, -1).join(", ")} and ${who.at(-1)}` : who[0];
  const where = oneLine(title) ? `“${oneLine(title)}”` : "a Comms thread";
  return `${ALERT_HEADER}\nNeeds Hugh: Comms didn't notify ${all} about the bot's post in ${where}. They may not be in that channel: add them, or tell them yourself.`;
}

/**
 * `tell({ peer, title, dropped })` alerts the owner that `dropped` weren't notified of a post in thread `peer`, unless it
 * did so for the same thread, people and groups in the last 6 hours. It never rejects.
 *
 * The hold is kept here, in `held`, and not by the alert's text as other incidents' is (ops-alert.js): that key masks
 * digits, so "Week 51" would hold back "Week 52". It ends at a restart, and only an alert that was posted starts it.
 * @param {{ client: any, alert: (text: string, opts?: object) => Promise<any>, log: (m: string) => void, now: () => number, held?: Map<string, number> }} deps
 */
export function createTeller({ client, alert, log, now, held = new Map() }) {
  return async ({ peer, title, dropped }) => {
    try {
      const key = JSON.stringify([peer, [...dropped.recipients].sort((a, b) => a - b), [...dropped.groups].sort()]);
      for (const [k, at] of held) if (now() - at >= INCIDENT_REPEAT_MS) held.delete(k);
      if (held.has(key)) return;
      const users = dropped.recipients.length ? await client.getWorkspaceUsers().catch(() => []) : [];
      const nameOf = (id) => (Array.isArray(users) ? users : []).find((u) => String(u?.id) === String(id))?.full_name;
      const text = notToldAlertText({ people: dropped.recipients.map(nameOf), groups: dropped.groups.length, title });
      await alert(text, { repeats: true, onResult: (result) => { if (result === "posted") held.set(key, now()); } });
    } catch (err) {
      log(`telling the owner whom Comms didn't notify in thread:${peer} failed: ${String(err)}`);
    }
  };
}
