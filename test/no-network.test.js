import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../", import.meta.url);

test("no network: a test that reaches the real fetch fails, for Comms and Twist alike, even if the code swallows the error", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "commsn-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { NODE_TEST_CONTEXT: _outer, ...env } = process.env; // or the inner run would report to this one
  // Without the guard the inner run gets this harmless fetch, so breaking the guard can't send a request either.
  env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent("globalThis.fetch = async () => new Response();")}`;
  const run = (line) => {
    const file = join(dir, "inner.test.mjs");
    writeFileSync(file, `import ${JSON.stringify(new URL("no-network.js", import.meta.url).href)};
import test from "node:test";
test("inner", async () => { ${line}; await new Promise((r) => setTimeout(r, 50)); });
`);
    return spawnSync(process.execPath, ["--test", "--test-reporter=tap", file], { env, encoding: "utf8" });
  };
  assert.equal(run("").status, 0, "a test that calls nothing passes");
  for (const host of ["comms.todoist.com", "api.twist.com"]) {
    const { status, stdout } = run(`await fetch("https://${host}/x").catch(() => {})`);
    assert.equal(status, 1, host);
    assert.ok(stdout.includes(`a test called the real fetch: ${host}`), stdout);
  }
});

test("no network: every test file imports the guard before anything else", () => {
  const files = ["test/", "comms-api/"].flatMap((d) => readdirSync(new URL(d, root), { recursive: true }).filter((f) => /\.test\.m?js$/.test(f)).map((f) => d + f));
  assert.ok(files.includes("test/monitor.test.js") && files.includes("comms-api/client.test.js"));
  const without = files.filter((f) => !/^import "(\.|\.\.\/test)\/no-network\.js";$/.test(/^import .*$/m.exec(readFileSync(new URL(f, root), "utf8"))?.[0]));
  assert.deepEqual(without, []);
});
