// comms-plugin-483: the plugin is named for Todoist Comms (contract comms-channel 1.0 §2, §3, §6), its webhook ingress
// is gone, and the repo ships a README, the MIT LICENSE and a read-only CI workflow. index.js, setup-entry.js,
// src/config.js, src/channel.js, src/runtime.js, src/inbound.js, src/outbound.js and src/monitor.js import the openclaw
// SDK, which the suite cannot load, so they are read as text.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
const text = (p) => readFileSync(new URL(p, root), "utf8");
const json = (p) => JSON.parse(text(p));
const ENV = ["TODOIST_API_TOKEN", "COMMS_WORKSPACE_ID", "COMMS_BOT_USER_ID", "COMMS_POLL_INTERVAL_MS", "COMMS_DEFAULT_TO"];
const configuredState = async () => (await import("../configured-state.js")).hasCommsConfiguredState;

test("483 I1: package.json is openclaw-todoist-comms 0.1.0-dev", () => {
  const pkg = json("package.json");
  assert.equal(pkg.name, "openclaw-todoist-comms");
  assert.equal(pkg.version, "0.1.0-dev");
});

test("483 I2: the package's openclaw.channel is todoist-comms, labelled Todoist Comms", () => {
  const ch = json("package.json").openclaw.channel;
  assert.equal(ch.id, "todoist-comms");
  assert.equal(ch.label, "Todoist Comms");
});

test("483 I2b: the package's configuredState is TODOIST_API_TOKEN and COMMS_WORKSPACE_ID, via hasCommsConfiguredState", () => {
  assert.deepEqual(json("package.json").openclaw.channel.configuredState, {
    env: { allOf: ["TODOIST_API_TOKEN", "COMMS_WORKSPACE_ID"] },
    specifier: "./configured-state.js",
    exportName: "hasCommsConfiguredState",
  });
});

test("483 I3: openclaw.plugin.json is the todoist-comms channel, Todoist Comms", () => {
  const m = json("openclaw.plugin.json");
  assert.equal(m.id, "todoist-comms");
  assert.equal(m.name, "Todoist Comms");
  assert.deepEqual(m.channels, ["todoist-comms"]);
  assert.deepEqual(Object.keys(m.channelConfigs), ["todoist-comms"]);
  assert.equal(m.channelConfigs["todoist-comms"].label, "Todoist Comms");
});

test("483 I3b: the manifest's env vars are exactly the five Comms ones", () => {
  assert.deepEqual(json("openclaw.plugin.json").channelEnvVars, { "todoist-comms": ENV });
});

test("483 I4: hasCommsConfiguredState is true with TODOIST_API_TOKEN and COMMS_WORKSPACE_ID set", async () => {
  const has = await configuredState();
  assert.equal(typeof has, "function", "configured-state.js exports hasCommsConfiguredState");
  assert.equal(has({ env: { TODOIST_API_TOKEN: "t", COMMS_WORKSPACE_ID: "1" } }), true);
});

test("483 I4b: hasCommsConfiguredState is false when either is missing or blank, for Twist's vars, and with no params", async () => {
  const has = await configuredState();
  for (const env of [
    {},
    { TODOIST_API_TOKEN: "t" },
    { COMMS_WORKSPACE_ID: "1" },
    { TODOIST_API_TOKEN: " ", COMMS_WORKSPACE_ID: "1" },
    { TODOIST_API_TOKEN: "t", COMMS_WORKSPACE_ID: "" },
    { TWIST_TOKEN: "t", TWIST_WORKSPACE_ID: "1" },
  ]) {
    assert.equal(has({ env }), false, JSON.stringify(env));
  }
  assert.equal(has(undefined), false);
});

test("483 I5: the runtime entry, the channel object and the config section carry the todoist-comms id", () => {
  assert.match(text("index.js"), /id: "todoist-comms",\n\s*name: "Todoist Comms",/);
  const channel = text("src/channel.js");
  assert.match(channel, /base: \{\n\s*id: "todoist-comms",/);
  assert.match(channel, /configPrefixes: \["channels\.todoist-comms"\]/);
  assert.match(channel, /channelKey: "todoist-comms",/);
  assert.match(text("src/config.js"), /export const SECTION_KEY = "todoist-comms";/);
});

test("483 I8: config.js reads exactly the five Comms env vars", () => {
  // config.js imports the openclaw SDK, so its env reads are checked as text: every `process.env.X` and
  // `envName: "X"` it holds, as a set, must be the manifest's five (I3b holds the manifest's list).
  const config = text("src/config.js");
  const read = new Set([...config.matchAll(/process\.env\.([A-Z0-9_]+)/g), ...config.matchAll(/envName: "([A-Z0-9_]+)"/g)].map((m) => m[1]));
  assert.deepEqual([...read].sort(), [...ENV].sort());
  // The token's env var is read through resolveSecret's one dynamic read.
  assert.match(config, /return firstNonEmpty\(process\.env\[envName\]\);/);
});

test("483 I9: channel.js's meta, logger channel and not-configured error are todoist-comms", () => {
  const channel = text("src/channel.js");
  assert.match(channel, /export const meta = \{\n\s*id: "todoist-comms",/);
  assert.match(channel, /getChildLogger\(\{ channel: "todoist-comms",/);
  assert.match(channel, /set channels\.todoist-comms\.token \+ workspaceId \+ botUserId/);
  // meta's labels, docs path and blurb are the package's channel block's (spec What changes 1).
  const block = channel.slice(channel.indexOf("export const meta = {"), channel.indexOf("};", channel.indexOf("export const meta = {")));
  const pkg = json("package.json").openclaw.channel;
  for (const k of ["label", "selectionLabel", "detailLabel", "docsPath", "blurb"]) {
    assert.equal(new RegExp(`\\n\\s*${k}: "([^"]*)",`).exec(block)?.[1], pkg[k], k);
  }
});

test("483 I10: posters.js posts the Critical to criticalTarget(guards, defaultTo), with the account's guards and defaultTo", () => {
  // D2b tests criticalTarget itself, and posters.test.js where a Critical goes; this holds monitor.js to passing both.
  assert.match(text("src/posters.js"), /post: async \(text\) => \{\n\s*const \{ kind, id \} = criticalTarget\(guards, defaultTo\);/);
  assert.match(text("src/monitor.js"), /createPosters\(\{[^}]*\bguards,[^}]*\bdefaultTo: account\.defaultTo,/);
});

test("483 I7: inbound, outbound and the runtime store carry the todoist-comms channel id", () => {
  const inbound = text("src/inbound.js");
  assert.match(inbound, /const CHANNEL_ID = "todoist-comms";/);
  assert.match(inbound, /key: "todoist-comms-id",/);
  assert.match(inbound, /From: `todoist-comms:\$\{message\.peerId\}`,\n\s*To: `todoist-comms:\$\{message\.peerId\}`,/);
  assert.match(text("src/runtime.js"), /channel: "todoist-comms",/);
  assert.match(text("src/outbound.js"), /channel: "todoist-comms",/);
  for (const f of ["src/inbound.js", "src/runtime.js", "src/outbound.js", "src/channel.js", "src/monitor.js"]) {
    assert.doesNotMatch(text(f), /["'`]twist["'`]|channels\.twist\b/, f);
    // Log and error prefixes name the channel too (spec What changes 3).
    assert.doesNotMatch(text(f), /\[twist\]|["'`(]twist[: ]/, f);
  }
  assert.match(text("src/agent-body.js"), /buildEnvelope\(\{ channel: "Todoist Comms",/);
  assert.match(text("src/queue.js"), /comms queue store used before load\(\)/);
  assert.match(text("src/state.js"), /comms cursor store used before load\(\)/);
});

test("483 I6: no Twist name in the identity files but comments citing openclaw-twist as the origin", () => {
  const files = ["package.json", "openclaw.plugin.json", "index.js", "setup-entry.js", "configured-state.js", "src/config.js", "src/channel.js"];
  const offending = [];
  for (const f of files) {
    text(f).split("\n").forEach((line, i) => {
      if (!/twist/i.test(line)) return;
      const comment = /^\s*(\/\/|\*|\/\*)/.test(line);
      const onlyOrigin = line.replace(/openclaw-twist/gi, "").search(/twist/i) === -1;
      if (!(comment && onlyOrigin)) offending.push(`${f}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offending, []);
});

test("483 W1: the webhook modules and their tests are gone", () => {
  const left = [
    ...readdirSync(new URL("src/", root)).filter((f) => /^webhook/.test(f)).map((f) => `src/${f}`),
    ...readdirSync(new URL("test/", root)).filter((f) => /^webhook/.test(f)).map((f) => `test/${f}`),
  ];
  assert.deepEqual(left, []);
});

test("483 W2: monitor.js and channel.js name no webhook and register no HTTP route", () => {
  for (const f of ["src/monitor.js", "src/channel.js", "src/config.js"]) {
    assert.doesNotMatch(text(f), /webhook|registerHttpRoute|registerPluginHttpRoute|WithPluginRoute|tracePath|TRACE_FILE/i, f);
  }
});

test("483 W2b: monitor.js passes no failure sink", () => {
  assert.doesNotMatch(text("src/monitor.js"), /failureSink/);
});

test("483 W3: Ada's id 2601 appears nowhere in src/", () => {
  const hits = [];
  for (const f of readdirSync(new URL("src/", root))) {
    text(`src/${f}`).split("\n").forEach((line, i) => { if (/2601/.test(line)) hits.push(`src/${f}:${i + 1}`); });
  }
  assert.deepEqual(hits, []);
});

test("483 R1: README describes the Comms channel; LICENSE is MIT", () => {
  const readme = text("README.md");
  assert.match(readme, /^# openclaw-todoist-comms\n/);
  assert.match(readme, /Todoist Comms/);
  assert.match(text("LICENSE"), /^MIT License\n\nCopyright \(c\) 2026 Sanctuary Computer\n/);
});

test("483 R1b: README credits openclaw-twist with a link", () => {
  assert.match(text("README.md"), /\[openclaw-twist\]\(https:\/\/github\.com\/sanctuarycomputer\/openclaw-twist\)/);
});

test("483 R2: CI runs node --test on Node 24, read-only, with no secrets", () => {
  const dir = new URL(".github/workflows/", root);
  assert.ok(existsSync(dir), ".github/workflows exists");
  assert.deepEqual(readdirSync(dir), ["test.yml"]);
  const wf = text(".github/workflows/test.yml");
  assert.match(wf, /^on:\n {2}pull_request:\n {2}push:\n {4}branches: \[main\]\n(?! )/m, "triggers: pull_request and push to main only");
  assert.match(wf, /^permissions:\n {2}contents: read\n(?! )/m, "top-level permissions are contents: read only");
  assert.equal((wf.match(/permissions:/g) ?? []).length, 1, "no job widens the permissions");
  assert.doesNotMatch(wf, /secrets|github\.token|GITHUB_TOKEN|write-all|: write\b/i);
  assert.doesNotMatch(wf, /pull_request_target|workflow_run/);
  assert.match(wf, /node-version: "24"\n/);
  assert.match(wf, /^\s+- run: node --test\n/m);
  assert.match(wf, /persist-credentials: false\n/);
});
