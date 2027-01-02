// Who may talk to the bot by their email's domain (comms-plugin-731; contract comms-channel 1.4 §3). No openclaw SDK
// import and no request: `person(id)` is what bot-senders.js knows of somebody: their row in the workspace, null when
// Comms was asked and names nobody by that id, undefined while no lookup has settled it.
//
// Every answer here is true, false, or undefined for "not known yet". Only true lets anybody in.

const lower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase()); // ASCII only: no other letter folds into a domain's

/** The allowed domains, or null when the config sets none. An empty list is a rule that lets nobody in by email. */
export function domainsOf(section) {
  const given = section?.allowEmailDomains;
  if (given === undefined || given === null) return null;
  return (Array.isArray(given) ? given : []).filter((d) => typeof d === "string").map((d) => lower(d.trim())).filter(Boolean);
}

/** The domains threads go by, or null when threads are left to groupPolicy alone. */
export const threadDomainsOf = (section) => (section?.allowEmailDomainsDmOnly === true ? null : domainsOf(section));

/** What follows the last "@", in lower case; null for anything that isn't an address. */
export function domainOf(email) {
  const at = typeof email === "string" ? email.lastIndexOf("@") : -1;
  return at > 0 ? lower(email.slice(at + 1)) : null;
}

/** Comms's user types whose people are members. The third, "GUEST", is not, and one we don't know isn't taken for one. */
const MEMBER_TYPES = ["USER", "ADMIN"];
const isGuest = (person) => person?.user_type === "GUEST";

/**
 * Whether `person` may talk to the bot. `listed`: the config names them by id, so their email isn't asked about. A guest
 * never may: any turn can start a job or a skill, and guests may start neither (comms-plugin-778).
 */
export function judge(person, { listed, domains }) {
  if (person?.removed || isGuest(person)) return false;
  if (listed) return true;
  if (person === undefined) return undefined;
  return MEMBER_TYPES.includes(person?.user_type) && domains.includes(domainOf(person?.email));
}

/** Why somebody is kept out, for the log. Never the address. `disabled`: the DMs are closed, so nobody was judged. */
export function whyNot(person, { disabled = false } = {}) {
  if (disabled) return "dmPolicy is disabled";
  if (person?.removed) return "their account is removed";
  if (isGuest(person)) return "they are a guest in Comms";
  if (domainOf(person?.email) === null) return "not in allowFrom, and Comms gives no email for them";
  if (!MEMBER_TYPES.includes(person.user_type)) return "not in allowFrom, and Comms doesn't say they are a member";
  return "not in allowFrom, and their email is not on an allowed domain";
}

/** An entry as the log may show it: an address put there by mistake loses its name. */
export const shown = (domain) => domain.replace(/^[^]+@/, "...@");

/** Entries that don't look like a domain, so a typo in the config is said at start instead of leaving people out silently. */
export const oddDomains = (section) => (domainsOf(section) ?? []).filter((d) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d));
