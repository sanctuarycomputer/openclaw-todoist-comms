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

test("483 I1: package.json is openclaw-todoist-comms 0.1.0, and its package holds every file the plugin loads", () => {
  const pkg = json("package.json");
  assert.equal(pkg.name, "openclaw-todoist-comms");
  assert.equal(pkg.version, "0.1.0");
  assert.deepEqual(pkg.files, ["index.js", "setup-entry.js", "configured-state.js", "src", "comms-api/client.js", "comms-api/comms-sdk.js", "comms-api/ids.js", "openclaw.plugin.json", "README.md", "LICENSE"]);
  // Every relative import from a packed file lands on a packed file.
  const packed = pkg.files.flatMap((f) => (f === "src" ? readdirSync(new URL("src/", root)).map((x) => `src/${x}`) : [f])).filter((f) => f.endsWith(".js"));
  for (const f of packed) {
    // from "…", a bare import "…" and import("…"), in either quote.
    for (const [, , to] of text(f).matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.[^"']+)\1/g)) {
      const path = new URL(to, new URL(f, root)).href.slice(root.href.length);
      assert.ok(packed.includes(path), `${f} imports ${path}`);
    }
  }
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

// Comments that start a line. One after code stays in, so a "//" inside a string can't hide the rest of its line; such
// a comment that names a banned thing fails a check, which is the safe side.
const COMMENTS = /^\s*\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm;
/** The text checks' files keep every template literal on one line, so a line that starts with // inside one can't be taken for a comment. */
const oneLineTemplates = (f) => text(f).split("\n").flatMap((l, i) => ((l.match(/`/g) ?? []).length % 2 ? [`${f}:${i + 1}`] : []));

test("483 I8: config.js reads exactly the five Comms env vars", () => {
  // Read as text, so that a sixth read fails however it is written: every `process` and `env` in the code is listed, and
  // every `envName` handed to resolveSecret's one dynamic read.
  assert.deepEqual(oneLineTemplates("src/config.js"), []);
  const config = text("src/config.js").replace(COMMENTS, "");
  // resolveSecret is defined once and called once: a second call could bring a name in an object no line here spells.
  assert.equal(config.match(/\bresolveSecret\b/g).length, 2);
  const reads = [...config.matchAll(/\bprocess\b[^\s,);]*|(?<!process\.)\benv\b/g)].map((m) => m[0]);
  assert.deepEqual(reads.sort(), ["process.env.COMMS_BOT_USER_ID", "process.env.COMMS_DEFAULT_TO", "process.env.COMMS_POLL_INTERVAL_MS", "process.env.COMMS_WORKSPACE_ID", "process.env[envName]"]);
  // Every line that names envName, however it is written: a shorthand, a default or a quoted key would add a line.
  assert.deepEqual(config.split("\n").filter((l) => /envName/.test(l)).map((l) => l.trim()), [
    "function resolveSecret({ value, file, envName }) {",
    "return firstNonEmpty(process.env[envName]);",
    'const token = resolveSecret({ value: section.token, file: section.tokenFile, envName: "TODOIST_API_TOKEN" });',
  ]);
});

test("483 I8b: clearing the channel's config clears every key its schema has, but enabled and tokenFile", () => {
  // enabled is openclaw's own switch; tokenFile, a path and not a secret, stays, as in openclaw-twist.
  const [, list] = /clearBaseFields: \[([^\]]*)\]/.exec(text("src/config.js"));
  const cleared = [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(cleared.includes("botUserIds"));
  const keys = Object.keys(json("openclaw.plugin.json").channelConfigs["todoist-comms"].schema.properties);
  assert.deepEqual(cleared.sort(), keys.filter((k) => !["enabled", "tokenFile"].includes(k)).sort());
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

// What may still say Twist, each in the files named and nowhere else: what Stacksbot's failure-log selectors pin until
// milestone 2, and the real name of its mute command.
const PINNED = {
  "src/consumer.js": ["# Twist Inbox via [Stacksbot]", "can't save its Twist inbox", "keeping up with Twist", "twist-inbox-"],
  "src/failure-line.js": ["twist-inbox-"],
  "src/loop-breaker.js": ["twist-inbox-", "scripts/twist-mute.mjs"],
};

test("485: no Twist name in src/ or index.js but the pinned strings, each in its own file, and comments citing openclaw-twist", () => {
  const left = (f, body) => body.split("\n").flatMap((line, i) => {
    let rest = line;
    for (const s of PINNED[f] ?? []) rest = rest.replaceAll(s, "");
    // Only a line that is all comment: one that opens with a block comment and goes on as code is code.
    if (/^\s*(\/\/|\*(?!\/)|\/\*(?!.*\*\/\s*\S))/.test(line)) rest = rest.replaceAll("openclaw-twist", "");
    return /twist/i.test(rest) ? [`${f}:${i + 1}: ${line.trim()}`] : [];
  });
  const files = ["index.js", ...readdirSync(new URL("src/", root), { recursive: true }).map((f) => `src/${f}`)];
  assert.deepEqual(files.flatMap((f) => left(f, text(f))), []);
  // A pin nobody uses any more goes from the list.
  for (const [f, strings] of Object.entries(PINNED)) for (const s of strings) assert.ok(text(f).includes(s), `${f}: ${s}`);
  // The check itself, on lines it must refuse.
  for (const [f, line] of [["src/mutes.js", "// see scripts/twist-mute.mjs"], ["src/dms.js", 'const s = "twist-inbox-retry";'], ["src/dms.js", 'const s = "openclaw-twist";'], ["src/consumer.js", "log(`twist queue`);"], ["src/pages.js", '/* origin */ export const ORIGIN = "openclaw-twist";'], ["src/pages.js", ' */ const o = "openclaw-twist";']]) assert.equal(left(f, line).length, 1, line);
  for (const line of ["// from openclaw-twist", " * from openclaw-twist", "/** from openclaw-twist */"]) assert.equal(left("src/pages.js", line).length, 0, line);
});

test("485: every call goes through the client: fetch is only ever handed to createCommsClient", () => {
  const uses = (f) => text(f).replace(COMMENTS, "").split("\n").filter((l) => /\bfetch(Impl)?\b/.test(l)).map((l) => l.trim());
  const files = ["index.js", "setup-entry.js", "configured-state.js", ...readdirSync(new URL("src/", root)).map((f) => `src/${f}`)];
  const lines = files.flatMap((f) => uses(f).map((l) => [f, l]));
  // A default for the injected fetch, and the one place each module hands it on.
  const allowed = (l) => /^export async function \w+\(.*\bfetchImpl = fetch\b(?!\s*\().*\) \{$/.test(l) || /^const client = createCommsClient\(\{ [^}]*\bfetchImpl \}\);$/.test(l);
  assert.deepEqual(lines.filter(([, l]) => !allowed(l)), []);
  assert.deepEqual(lines.filter(([, l]) => l.startsWith("const client")).map(([f]) => f), ["src/monitor.js", "src/outbound.js"]);
  // The check itself, on lines it must refuse.
  for (const l of ["await fetchImpl(url);", "const r = await fetch(`${BASE}/x`);", "const f = fetchImpl;", "export async function x({ fetchImpl = fetch }) { fetch(1); }"]) assert.equal(allowed(l), false, l);
});

test("485: the Twist client is gone", async () => {
  await assert.rejects(import("../src/twist-client.js"), { code: "ERR_MODULE_NOT_FOUND" });
  const read = [...readdirSync(new URL("src/", root)).map((f) => `src/${f}`), "index.js", "setup-entry.js", "configured-state.js"].map(text).join("\n");
  // comms-plugin-555: markThreadRead, threads/get and comments/get are Comms' own thread calls now, so the rule names
  // only what is Twist's: its API host and its client module.
  const TWIST = /api\.twist\.com|twist-client/;
  assert.doesNotMatch(read, TWIST);
  for (const sample of ["const BASE = \"https://api.twist.com/x\";", "import \"./twist-client.js\";"]) assert.match(sample, TWIST, sample);
});

test("485: the README says what 0.1.0 does", () => {
  const readme = text("README.md");
  assert.match(readme, /\*\*Status: 0\.1\.0\.\*\*/);
  assert.doesNotMatch(readme, /0\.1\.0-dev|until 0\.1\.0|read from 0\.1\.0|talks to the Twist API/);
  for (const f of ["openclaw.plugin.json", "openclaw.comms.example.json5"]) assert.doesNotMatch(text(f), /from 0\.1\.0/, f);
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

test("483 W2c: of openclaw's runtime, monitor.js uses its config and its logging, and nothing else", () => {
  // A list of what is allowed, so a new use is a choice someone makes here: a webhook, a tool or a session reached through
  // the runtime fails whatever it is called.
  assert.deepEqual(oneLineTemplates("src/monitor.js"), []);
  const source = text("src/monitor.js").replace(COMMENTS, "");
  const uses = [...source.matchAll(/\bcore\b(?!")(\??\.\w+|[^\n]*)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(uses)].sort(), [" = getCommsRuntime();", ".config", ".logging"]);
  assert.equal(source.match(/getCommsRuntime\b/g).length, 2, "imported once and called once");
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
