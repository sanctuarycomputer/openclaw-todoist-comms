// comms-plugin-483: the channel config schema (openclaw.plugin.json) against contract comms-channel 1.0 §3, and the
// loop guards' defaults. openclaw validates `channels.todoist-comms` with this schema; the suite has no openclaw, so
// a small draft-07 subset validator below checks it. It throws on any keyword it does not implement, so a schema
// change that uses a new keyword fails here instead of passing unchecked.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const lb = () => import("../src/loop-breaker.js");
import { createMuteList } from "../src/mutes.js";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("openclaw.plugin.json", root), "utf8"));
const schema = manifest.channelConfigs?.["todoist-comms"]?.schema;
// Contract 482's sample section, vendored byte for byte (bot-config-488 checks the copy against home's).
const sample = JSON.parse(readFileSync(new URL("test/fixtures/contract/channels-todoist-comms.sample.json", root), "utf8"));

// The contract sample's peer, built at runtime so no 32-hex literal sits in a test file.
const PEER = `${"0".repeat(12)}7000a${"0".repeat(14)}1`;
const KNOWN = new Set(["$schema", "type", "additionalProperties", "properties", "items", "anyOf", "enum", "pattern", "minimum", "maximum", "exclusiveMinimum", "minLength"]);

const typeOk = (t, v) =>
  t === "integer" ? Number.isInteger(v)
  : t === "number" ? typeof v === "number" && Number.isFinite(v)
  : t === "object" ? v !== null && typeof v === "object" && !Array.isArray(v)
  : t === "array" ? Array.isArray(v)
  : t === "null" ? v === null
  : typeof v === t;

/** Errors of `value` against draft-07 subset `s`, as "path: why" strings; [] when valid. */
function validate(s, value, path = "$") {
  for (const k of Object.keys(s)) if (!KNOWN.has(k)) throw new Error(`validator: unsupported keyword ${k} at ${path}`);
  const errs = [];
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((t) => typeOk(t, value))) return [`${path}: not ${types.join("|")}`];
  }
  if (s.anyOf && !s.anyOf.some((sub) => validate(sub, value, path).length === 0)) errs.push(`${path}: matches no anyOf branch`);
  if (s.enum && !s.enum.includes(value)) errs.push(`${path}: not one of ${s.enum.join(", ")}`);
  if (typeof value === "string") {
    if (s.pattern !== undefined && !new RegExp(s.pattern, "u").test(value)) errs.push(`${path}: does not match ${s.pattern}`);
    if (s.minLength !== undefined && value.length < s.minLength) errs.push(`${path}: shorter than ${s.minLength}`);
  }
  if (typeof value === "number") {
    if (s.minimum !== undefined && value < s.minimum) errs.push(`${path}: below ${s.minimum}`);
    if (s.maximum !== undefined && value > s.maximum) errs.push(`${path}: above ${s.maximum}`);
    if (s.exclusiveMinimum !== undefined && value <= s.exclusiveMinimum) errs.push(`${path}: not above ${s.exclusiveMinimum}`);
  }
  if (Array.isArray(value) && s.items) value.forEach((v, i) => errs.push(...validate(s.items, v, `${path}[${i}]`)));
  if (typeOk("object", value) && (s.properties || s.additionalProperties !== undefined)) {
    for (const [k, v] of Object.entries(value)) {
      if (s.properties && Object.hasOwn(s.properties, k)) errs.push(...validate(s.properties[k], v, `${path}.${k}`));
      else if (s.additionalProperties === false) errs.push(`${path}.${k}: not allowed`);
      else if (typeOk("object", s.additionalProperties)) errs.push(...validate(s.additionalProperties, v, `${path}.${k}`));
    }
  }
  return errs;
}
// One key at a time (every key is optional), so a check sees only its own rule.
const only = (over) => validate(schema, over);

test("483 S1: the schema accepts contract 482's sample section", () => {
  assert.deepEqual(validate(schema, sample), []);
});

test("C9 a groups entry holds requireMention only: enabled, systemPrompt and an unknown top-level key are refused", () => {
  assert.deepEqual(validate(schema, sample), [], "the 1.1 sample passes");
  for (const section of [{ groups: { "*": { enabled: true } } }, { groups: { "*": { systemPrompt: "x" } } }, { groupMention: true }]) {
    assert.equal(validate(schema, section).length, 1, JSON.stringify(section));
  }
  assert.deepEqual(validate(schema, { groups: { "*": { requireMention: false } } }), []);
});

test("483 S2: the schema's keys are exactly contract §3's", () => {
  assert.deepEqual(Object.keys(schema.properties).sort(), [
    "allowBots", "allowEmailDomains", "allowEmailDomainsDmOnly", "allowFrom", "botUserId", "botUserIds", "criticalTo", "defaultTo", "dmPolicy", "enabled", "groupAllowFrom",
    "groupPolicy", "groups", "loopBreaker", "mentionPatterns", "neverMute", "pollIntervalMs", "token", "tokenFile", "workspaceId",
  ]);
  assert.deepEqual(Object.keys(schema.properties.loopBreaker.properties).sort(), ["enabled", "maxTurns", "muteHours", "windowMinutes"]);
  assert.equal(schema.additionalProperties, false);
});

test("731: allowEmailDomains takes a list of strings, allowEmailDomainsDmOnly a boolean, and nothing else", () => {
  assert.deepEqual(only({ allowEmailDomains: ["one.example"], allowEmailDomainsDmOnly: true }), []);
  assert.deepEqual(only({ allowEmailDomains: [] }), []);
  for (const bad of ["one.example", [1], null, { "one.example": true }]) assert.equal(only({ allowEmailDomains: bad }).length, 1, JSON.stringify(bad));
  for (const bad of ["true", 1, null]) assert.equal(only({ allowEmailDomainsDmOnly: bad }).length, 1, JSON.stringify(bad));
});

test("483 S3: neverMute takes conv: plus 32 lowercase hex characters", () => {
  assert.deepEqual(only({ neverMute: [`conv:${PEER}`, `conv:${"0123456789abcdef".repeat(2)}`] }), []);
});

test("483 S3b: neverMute refuses anything else (conv:0OIl, upper case, 31 or 33 characters, thread:, a prefix, a bare peer, a Twist id, a newline)", () => {
  for (const bad of [
    "conv:0OIl",
    `conv:${PEER.toUpperCase().replace(/0/g, "A")}`,
    `conv:${PEER.slice(1)}`,
    `conv:${PEER}0`,
    `thread:${PEER}`,
    `todoist-comms:conv:${PEER}`,
    PEER,
    "conv:1367817",
    `conv:${PEER}\n`,
  ]) {
    assert.notDeepEqual(only({ neverMute: [bad] }), [], JSON.stringify(bad));
  }
});

test("483 S4: no webhook or webhookToken key", () => {
  assert.deepEqual(only({ webhook: "/twist/events" }), ["$.webhook: not allowed"]);
  assert.deepEqual(only({ webhookToken: "x".repeat(40) }), ["$.webhookToken: not allowed"]);
});

test("483 S5: botUserIds takes an array of ids (an integer or a non-empty string)", () => {
  assert.deepEqual(only({ botUserIds: [] }), []);
  assert.deepEqual(only({ botUserIds: [100002, "Ab3x"] }), []);
});

test("483 S5b: botUserIds refuses a non-array, an empty string, a float, null and an object", () => {
  for (const bad of ["100002", 100002, [""], [1.5], [null], [{}]]) {
    assert.notDeepEqual(only({ botUserIds: bad }), [], JSON.stringify(bad));
  }
});

test("483 S7: workspaceId, botUserId, allowFrom and groupAllowFrom take ids only (an integer or a non-empty string)", () => {
  assert.deepEqual(only({ workspaceId: 1, botUserId: "Ab3x", allowFrom: [1, "*"], groupAllowFrom: ["Ab3x"] }), []);
  for (const bad of [{ workspaceId: "" }, { workspaceId: 1.5 }, { botUserId: "" }, { botUserId: 1.5 }, { allowFrom: [""] }, { allowFrom: [1.5] }, { groupAllowFrom: [""] }, { groupAllowFrom: [1.5] }, { groupAllowFrom: [null] }, { workspaceId: null }, { botUserId: null }, { allowFrom: [null] }]) {
    assert.notDeepEqual(only(bad), [], JSON.stringify(bad));
  }
});

test("483 S6: the validator refuses what it cannot check", () => {
  assert.throws(() => validate({ type: "object", required: ["x"] }, {}), /unsupported keyword required/);
});

test("483 D1: no built-in neverMute: unset, the loop guards protect no peer", async () => {
  const { resolveLoopGuardConfig } = await lb();
  assert.deepEqual(resolveLoopGuardConfig({}).neverMute, []);
});

test("483 D1b: a mute list built without neverMute protects no peer", () => {
  const mutes = createMuteList({ path: null, log: () => {} });
  for (const peer of ["conv:1367817", "thread:7882650", `conv:${PEER}`]) assert.equal(mutes.isProtected(peer), false, peer);
});

test("483 D2: no built-in criticalTo: unset or blank, it is undefined", async () => {
  const { resolveLoopGuardConfig } = await lb();
  assert.equal(resolveLoopGuardConfig({ defaultTo: `conv:${PEER}` }).criticalTo, undefined);
  assert.equal(resolveLoopGuardConfig({ criticalTo: "  " }).criticalTo, undefined);
});

test("483 D2b: criticalTarget sends a Critical to defaultTo when criticalTo is unset, and to criticalTo when set", async () => {
  const { resolveLoopGuardConfig, criticalTarget } = await lb();
  assert.equal(typeof criticalTarget, "function", "loop-breaker.js exports criticalTarget");
  assert.deepEqual(criticalTarget({ criticalTo: undefined }, `conv:${PEER}`), { kind: "conv", id: PEER });
  const second = "0123456789abcdef".repeat(2);
  assert.deepEqual(criticalTarget(resolveLoopGuardConfig({ criticalTo: `conv:${second}` }), `conv:${PEER}`), { kind: "conv", id: second });
  assert.throws(() => criticalTarget(resolveLoopGuardConfig({ criticalTo: "conv:abc" }), `conv:${PEER}`), /invalid target/);
});
