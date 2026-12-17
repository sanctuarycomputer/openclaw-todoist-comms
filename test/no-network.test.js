import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../", import.meta.url);

test("no network: a test that reaches the real fetch fails, for Comms and Twist alike, even if the code swallows the error", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "commsn-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { NODE_TEST_CONTEXT: _outer, ...env } = process.env; // or the inner run would report to this one
  // Without the guard the inner run gets this harmless fetch, so breaking the guard can't send a request either. It leaves a
  // mark, so a guard that hands a call on to it is seen too.
  const mark = join(dir, "reached");
  env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(`import { writeFileSync } from "node:fs"; globalThis.fetch = async () => { writeFileSync(${JSON.stringify(mark)}, "x"); return new Response(); };`)}`;
  const run = (line) => {
    const file = join(dir, "inner.test.mjs");
    writeFileSync(file, `import ${JSON.stringify(new URL("no-network.js", import.meta.url).href)};
import test from "node:test";
test("inner", async () => { ${line}; await new Promise((r) => setTimeout(r, 50)); });
`);
    return spawnSync(process.execPath, ["--test", "--test-reporter=tap", file], { env, encoding: "utf8" });
  };
  assert.equal(run("").status, 0, "a test that calls nothing passes");
  for (const url of ["https://comms.todoist.com/x", "https://api.twist.com/x", "https://example.com/x", "http://example.com/x", "http://127.0.0.1:9/x"]) {
    const { status, stdout } = run(`await fetch("${url}").catch(() => {})`);
    assert.equal(status, 1, url);
    assert.ok(stdout.includes(`a test called the real fetch: ${new URL(url).host}`), stdout);
    assert.equal(existsSync(mark), false, `${url}: the call went no further than the guard`);
  }
});

/** What `node --test` runs with no arguments (Node's default patterns), node_modules and .git aside. */
export const runByNodeTest = (f) => /(^|\/)test\//.test(f) || /(\.test|-test|_test)\.[cm]?[jt]s$|(^|\/)test(-[^/]*)?\.[cm]?[jt]s$/.test(f);
const firstStatement = (src) => src.replace(/^(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/, "");

/** The files under `dir` that node --test runs and that don't import the guard first. */
export function unguardedIn(dir) {
  const all = readdirSync(dir, { recursive: true }).filter((f) => !/^(node_modules|\.git)(\/|$)/.test(f) && /\.[cm]?[jt]s$/.test(f));
  const guarded = (f) => /^import "(\.|\.\.\/test)\/no-network\.js";/.test(firstStatement(readFileSync(join(dir, f), "utf8")));
  return all.filter(runByNodeTest).filter((f) => f !== "test/no-network.js" && !guarded(f));
}

test("no network: every file node --test runs imports the guard before anything else", () => {
  const files = readdirSync(root, { recursive: true }).filter(runByNodeTest);
  assert.ok(files.includes("test/monitor.test.js") && files.includes("comms-api/client.test.js") && files.includes("test/fake-comms.js"));
  assert.deepEqual(unguardedIn(root.pathname), []);
  // The check itself: names node --test runs, and guards that aren't the first statement.
  for (const f of ["test/zz-extra.js", "src/zz.test.js", "zz.test.js", "test/zz-extra.test.cjs", "a/b-test.mjs", "test-x.js", "test.js"]) assert.ok(runByNodeTest(f), f);
  for (const f of ["src/routing.js", "comms-api/ids.js", "index.js", "contest.js"]) assert.ok(!runByNodeTest(f), f);
  for (const src of ['/*\nimport "./no-network.js";\n*/\nimport test from "node:test";', 'import test from "node:test";\nimport "./no-network.js";', 'const x = 1;\nimport "./no-network.js";']) assert.ok(!/^import "\.\/no-network\.js";/.test(firstStatement(src)), src);
  assert.ok(/^import "\.\/no-network\.js";/.test(firstStatement('// a note\n/* more */\nimport "./no-network.js";')));
});

test("510: the scan covers TypeScript too: node --test on Node 24 runs .ts, .mts and .cts test files", (t) => {
  for (const f of ["test/zz.test.ts", "src/zz.test.mts", "a/b-test.cts", "test.ts", "test/helper.mts"]) assert.ok(runByNodeTest(f), f);
  const dir = mkdtempSync(join(tmpdir(), "commsn-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "a.test.ts"), 'import test from "node:test";\n');
  writeFileSync(join(dir, "b.test.mts"), 'import "./no-network.js";\n');
  writeFileSync(join(dir, "c.test.cts"), 'import test from "node:test";\n');
  assert.deepEqual(unguardedIn(dir).sort(), ["a.test.ts", "c.test.cts"]);
});
