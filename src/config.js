// Account/config resolution for the single-account Todoist Comms channel (forked from openclaw-twist).
import { readFileSync } from "node:fs";
import { createTopLevelChannelConfigAdapter } from "openclaw/plugin-sdk/channel-config-helpers";
import { channelEnabled } from "./flag.js";
import { resolveLoopGuardConfig } from "./loop-breaker.js";
import { judge, threadDomainsOf } from "./access.js";
import { allowEntry, threadListed } from "./dms.js";

export const SECTION_KEY = "todoist-comms";
export const DEFAULT_ACCOUNT_ID = "default";
export const DEFAULT_POLL_INTERVAL_MS = 15000;

/** @typedef {{accountId:string, config:any, token?:string, workspaceId?:number|string, botUserId?:number|string, pollIntervalMs:number, enabled:boolean, configured:boolean, defaultTo?:string}} CommsAccount */

const firstNonEmpty = (...vals) => {
  for (const v of vals) {
    if (v === undefined || v === null) continue;
    const s = String(v).trim();
    if (s) return s;
  }
  return undefined;
};

/** Resolve a secret from an inline value, a *File path, or an env var (in that order). */
function resolveSecret({ value, file, envName }) {
  const inline = firstNonEmpty(value);
  if (inline) return inline;
  if (file) {
    try {
      const fromFile = readFileSync(file, "utf8").trim();
      if (fromFile) return fromFile;
    } catch {
      /* fall through to env */
    }
  }
  return firstNonEmpty(process.env[envName]);
}

/**
 * Resolve the account from `channels.todoist-comms`, with env-var / tokenFile
 * fallbacks so no secret needs to live in committed config:
 *   token       ← config.token | config.tokenFile | $TODOIST_API_TOKEN
 *   workspaceId ← config.workspaceId | $COMMS_WORKSPACE_ID
 *   botUserId   ← config.botUserId | $COMMS_BOT_USER_ID
 */
export function resolveCommsAccount(cfg) {
  const section = cfg?.channels?.[SECTION_KEY] ?? {};
  const token = resolveSecret({ value: section.token, file: section.tokenFile, envName: "TODOIST_API_TOKEN" });
  const workspaceId = firstNonEmpty(section.workspaceId, process.env.COMMS_WORKSPACE_ID);
  const botUserId = firstNonEmpty(section.botUserId, process.env.COMMS_BOT_USER_ID);
  const pollIntervalMs =
    Number(section.pollIntervalMs ?? process.env.COMMS_POLL_INTERVAL_MS) || DEFAULT_POLL_INTERVAL_MS;
  const defaultTo = firstNonEmpty(section.defaultTo, process.env.COMMS_DEFAULT_TO);
  return {
    accountId: DEFAULT_ACCOUNT_ID,
    config: section,
    token,
    workspaceId,
    botUserId,
    pollIntervalMs,
    defaultTo,
    // neverMute / criticalTo / loopBreaker, defaults applied (see loop-breaker.js).
    loopGuards: resolveLoopGuardConfig(section),
    enabled: channelEnabled(section),
    configured: Boolean(token && workspaceId && botUserId),
  };
}

export const commsConfigAdapter = createTopLevelChannelConfigAdapter({
  sectionKey: SECTION_KEY,
  resolveAccount: resolveCommsAccount,
  clearBaseFields: [
    "token",
    "workspaceId",
    "botUserId",
    "botUserIds",
    "pollIntervalMs",
    "allowFrom",
    "groupAllowFrom",
    "allowEmailDomains",
    "allowEmailDomainsDmOnly",
    "groups",
    "mentionPatterns",
    "dmPolicy",
    "groupPolicy",
    "defaultTo",
    "allowBots",
    "neverMute",
    "criticalTo",
    "loopBreaker",
  ],
  resolveAllowFrom: (account) => account.config.allowFrom,
  formatAllowFrom: (allowFrom) => (allowFrom ?? []).map((e) => String(e)),
});

/** Whether a channel group/thread requires an @mention (default: true). */
export function resolveRequireMention(account, groupId) {
  const groups = account.config.groups ?? {};
  const exact = groupId != null ? groups[String(groupId)] : undefined;
  const wildcard = groups["*"];
  const v = exact?.requireMention ?? wildcard?.requireMention;
  return v === undefined ? true : Boolean(v);
}

/**
 * The thread policy (contract comms-channel 1.1 §3): "open" or "allowlist" as given; absent or anything else is
 * "disabled", so no thread item is read before a config names a policy.
 */
export function groupPolicyOf(account) {
  const v = account?.config?.groupPolicy;
  return v === "open" || v === "allowlist" ? v : "disabled";
}

/**
 * Whether a thread sender may start a turn: under "open" anyone (groupAllowFrom is never read), under "allowlist"
 * only an id in groupAllowFrom (read as the DM gate reads entries; absent or [] admits nobody), under "disabled" nobody.
 * Where the email rule holds (`allowEmailDomains`, comms-plugin-731), under either of the first two: an id that allowFrom or
 * groupAllowFrom lists, or an email on one of the domains, by what `person` knows; undefined while that is nothing yet.
 */
export function groupAdmits(account, senderId, person) {
  const policy = groupPolicyOf(account);
  const domains = threadDomainsOf(account?.config);
  if (domains !== null) return policy !== "disabled" && judge(person?.(senderId), { listed: threadListed(account.config).has(String(senderId)), domains });
  if (policy === "open") return true;
  if (policy !== "allowlist") return false;
  const list = account.config.groupAllowFrom;
  if (!Array.isArray(list)) return false;
  const sender = allowEntry(senderId);
  return sender !== null && list.some((v) => allowEntry(v) === sender);
}
