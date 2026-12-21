// comms-plugin-555: the thread rules of contract comms-channel 1.1 §3 in config.js: the policy (absent means
// disabled), who groupAllowFrom admits, and the ingress gate asked with the same policy. The modules load after the
// SDK stubs (openclaw is not installed here), as namespaces, so a missing export reads as undefined and the file runs.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { skip, stubSdk } from "./sdk-stubs.js";

const asked = (globalThis.askedOf555 = []);
const ready = stubSdk({
  "openclaw/plugin-sdk/channel-ingress-runtime": `
    export const createChannelIngressResolver = () => ({ message: async (m) => {
      globalThis.askedOf555.push(m);
      return { ingress: { admission: "dispatch" }, commandAccess: { authorized: false } };
    } });
    export const defineStableChannelIngressIdentity = (x) => x;`,
});
const config = ready ? await import("../src/config.js") : null;
const inbound = ready ? await import("../src/inbound.js") : null;
if (ready) (await import("../src/runtime.js")).setCommsRuntime({ channel: {}, logging: {} });

const account = (section) => ({ accountId: "default", config: section, botUserId: "1000001" });

test("555 groupPolicyOf: absent and anything but open or allowlist is disabled", { skip }, () => {
  for (const v of [undefined, "disabled", "pairing", null, "", "OPEN"]) {
    const section = v === undefined ? {} : { groupPolicy: v };
    assert.equal(config.groupPolicyOf?.(account(section)), "disabled", String(v));
  }
  assert.equal(config.groupPolicyOf(account({ groupPolicy: "open" })), "open");
  assert.equal(config.groupPolicyOf(account({ groupPolicy: "allowlist" })), "allowlist");
});

test("555 groupAdmits: open admits anyone and never reads groupAllowFrom", { skip }, () => {
  assert.equal(config.groupAdmits?.(account({ groupPolicy: "open" }), 100005), true);
  assert.equal(config.groupAdmits(account({ groupPolicy: "open", groupAllowFrom: [100003] }), 100005), true);
});

test("555 groupAdmits: allowlist admits only groupAllowFrom, read as the DM gate reads entries", { skip }, () => {
  const a = account({ groupPolicy: "allowlist", groupAllowFrom: [100003, "100004"], allowFrom: [100006] });
  assert.equal(config.groupAdmits?.(a, 100003), true);
  assert.equal(config.groupAdmits(a, "100004"), true);
  assert.equal(config.groupAdmits(a, 100005), false);
  assert.equal(config.groupAdmits(a, 100006), false, "allowFrom alone admits nobody to a thread");
});

test("555 groupAdmits: groupAllowFrom entries are read as allowFrom's are: either form, the prefix, padding", { skip }, () => {
  const a = account({ groupPolicy: "allowlist", groupAllowFrom: ["100003", 100004, "todoist-comms:100007", " 100008 "] });
  assert.equal(config.groupAdmits?.(a, 100003), true, "a string entry, a number sender");
  assert.equal(config.groupAdmits(a, "100004"), true, "a number entry, a string sender");
  assert.equal(config.groupAdmits(a, 100007), true, "a todoist-comms: entry");
  assert.equal(config.groupAdmits(a, 100008), true, "a padded entry");
});

test("555 groupAdmits: a missing sender is nobody, even against an entry that reads as nothing", { skip }, () => {
  const a = account({ groupPolicy: "allowlist", groupAllowFrom: [" ", "todoist-comms:"] });
  for (const sender of [undefined, null, " "]) assert.equal(config.groupAdmits?.(a, sender), false, String(sender));
});

test("555 groupAdmits: allowlist with groupAllowFrom absent or empty admits nobody; disabled admits nobody", { skip }, () => {
  // allowFrom holds the sender each time, so a fallback to it would admit them.
  assert.equal(config.groupAdmits?.(account({ groupPolicy: "allowlist", allowFrom: [100003] }), 100003), false);
  assert.equal(config.groupAdmits(account({ groupPolicy: "allowlist", groupAllowFrom: [], allowFrom: [100003] }), 100003), false);
  assert.equal(config.groupAdmits(account({ groupAllowFrom: [100003] }), 100003), false, "absent policy");
  assert.equal(config.groupAdmits(account({ groupPolicy: "disabled", groupAllowFrom: [100003] }), 100003), false);
});

test("C3b admissionVerdict reads an absent groupPolicy as disabled", { skip }, async () => {
  asked.length = 0;
  const message = { text: "hello", senderId: 100003, peerId: "thread:x", isGroup: true, groupId: "x", directMention: true };
  await inbound.admissionVerdict({ message, account: account({}), cfg: {} });
  assert.equal(asked.at(-1)?.groupPolicy, "disabled");
  await inbound.admissionVerdict({ message, account: account({ groupPolicy: "open" }), cfg: {} });
  assert.equal(asked.at(-1)?.groupPolicy, "open");
  await inbound.admissionVerdict({ message, account: account({ groupPolicy: "pairing" }), cfg: {} });
  assert.equal(asked.at(-1)?.groupPolicy, "disabled", "an unknown policy");
  await inbound.admissionVerdict({ message, account: account({ groupPolicy: "allowlist" }), cfg: {} });
  assert.equal(asked.at(-1)?.groupPolicy, "allowlist");
});
