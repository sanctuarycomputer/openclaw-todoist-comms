import "../test/no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createCommsClient } from "./client.js";
import { newPostId } from "./ids.js";
import { scanSdkImports } from "../test/sdk-scan.js";

// 540's recorded calls (comms-api/fixtures/540/, home's scripts-540 fixtures byte for byte), every value synthetic:
// {request: {method, path, query, body}, response: {status, headers, body}}.
const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/540/${name}.json`, import.meta.url), "utf8"));
const BASE = "https://comms.todoist.com/api/v1.0/";
const TOKEN = ["made", "up", "for", "tests"].join("-");
const WORKSPACE = fixture("unread-before").request.query.workspace_id;
const THREAD = fixture("thread").request.query.id;

const answer = (status, body = {}, headers = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
const recorded = (name) => {
  const { status, body } = fixture(name).response;
  return answer(status, body);
};
/** A fetch that never answers; it rejects with its signal's reason, as fetch does. */
const hang = (_url, { signal }) =>
  new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));

/** A client on a recording fetch: one step per call, the last one repeated. */
function setup(...steps) {
  return setupWith({}, ...steps);
}
/** As setup, with more options for createCommsClient (a test's own loadSdk). */
function setupWith(extra, ...steps) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, ...init });
    const step = steps[Math.min(calls.length, steps.length) - 1];
    return typeof step === "function" ? step(url, init) : step.clone();
  };
  return { calls, client: createCommsClient({ token: TOKEN, workspaceId: WORKSPACE, fetchImpl, ...extra }) };
}

/** A sent call in the fixtures' request form, query values as strings. */
function asRequest({ url, method, body }) {
  const u = new URL(url);
  const query = Object.fromEntries(u.searchParams);
  return {
    method,
    path: `${u.origin}${u.pathname}`,
    query: Object.keys(query).length ? query : null,
    body: body === undefined || body === null ? null : JSON.parse(body),
  };
}
/** A fixture's request in that form; `extra` adds query keys the probe didn't send. */
const requestOf = (name, extra = {}) => {
  const r = fixture(name).request;
  const q = r.query && { ...r.query, ...extra };
  return {
    method: r.method,
    path: BASE + r.path,
    query: q && Object.fromEntries(Object.entries(q).map(([k, v]) => [k, String(v)])),
    body: r.body,
  };
};

/** Let every settled promise run; the mocked timers are then up to date. */
const settle = () => new Promise((r) => setImmediate(r));
/** Run a call under mocked timers, a second at a time, until it settles. */
async function drive(t, promise, max = 200) {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  for (let s = 0; !done; s++) {
    assert.ok(s < max, `nothing settled in ${max} s`);
    await settle();
    if (!done) t.mock.timers.tick(1000);
  }
  return promise;
}

const addFirst = fixture("add-first").request.body;
const audience = { recipients: [], groups: [] };
const add = (client, opts = {}) =>
  client.addComment(addFirst.thread_id, addFirst.content, { id: addFirst.id, ...audience, ...opts });
const indicesOf = (rows) => rows.map((c) => c.obj_index);

// ---- each method against 540's recorded call ----------------------------------------------------------------

const METHODS = [
  ["getUnreadThreads", "unread-before", (c, s) => c.getUnreadThreads(s), (body) => body.data],
  ["getThread", "thread", (c, s) => c.getThread(THREAD, s)],
  ["addComment", "add-first", (c, s) => add(c, { signal: s })],
  [
    "markThreadRead",
    "mark_read",
    (c, s) => {
      const { thread_id, obj_index } = fixture("mark_read").request.body;
      return c.markThreadRead(thread_id, obj_index, s);
    },
  ],
  ["getWorkspaceGroups", "groups", (c, s) => c.getWorkspaceGroups(s)],
];

for (const [method, name, call, parse = (body) => body] of METHODS) {
  test(`T1 ${method} sends 540's recorded ${name} request and returns its answer as Comms sent it`, async () => {
    const { calls, client } = setup(recorded(name));
    const result = await call(client);
    assert.deepEqual(calls.map(asRequest), [requestOf(name)]);
    assert.deepEqual(result, parse(fixture(name).response.body));
  });

  test(`T1 ${method} carries only the bot's bearer token, refuses redirects, and hands on the caller's signal`, async () => {
    const { calls, client } = setup(recorded(name));
    const controller = new AbortController();
    await call(client, controller.signal);
    assert.equal(calls.length, 1);
    const [{ headers, redirect, signal }] = calls;
    assert.equal(headers.Authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(Object.keys(headers).sort(), calls[0].body ? ["Authorization", "Content-Type"] : ["Authorization"]);
    assert.equal(redirect, "error");
    controller.abort(new Error("caller gone"));
    assert.equal(signal.aborted, true, "the caller's abort reaches the request");
  });
}

test("T1 getComments sends 540's ASC read with its explicit limit, and returns the page oldest first", async () => {
  const { calls, client } = setup(recorded("asc"));
  const rows = await client.getComments(THREAD, { limit: 100 });
  assert.deepEqual(calls.map(asRequest), [requestOf("asc")]);
  const raw = fixture("asc").response.body;
  assert.deepEqual(indicesOf(raw), [2, 1, 0], "540 T3: ASC lists its page newest first");
  assert.deepEqual(rows, raw.toSorted((a, b) => a.obj_index - b.obj_index));
  await client.getComments(THREAD);
  assert.deepEqual(asRequest(calls[1]).query, { thread_id: THREAD, order_by: "ASC", limit: "30" }, "the default page");
});

test("T1 getComments with fromObjIndex reads forward from it, itself included, always with order_by=ASC", async () => {
  const { query } = fixture("from_obj_index").request;
  const { calls, client } = setup(recorded("from_obj_index"), answer(200, [{ obj_index: 0 }]));
  const rows = await client.getComments(THREAD, { limit: query.limit, fromObjIndex: query.from_obj_index });
  assert.deepEqual(calls.map(asRequest), [requestOf("from_obj_index", { order_by: "ASC" })]);
  assert.deepEqual(indicesOf(rows), [1, 2]);
  assert.deepEqual(rows, fixture("from_obj_index").response.body.toSorted((a, b) => a.obj_index - b.obj_index));
  await client.getComments(THREAD, { fromObjIndex: 0 });
  assert.equal(asRequest(calls[1]).query.from_obj_index, "0", "index 0 is a cursor, not an absent one");
});

test("T2 getComments: a page that doesn't start at its cursor throws with where it did start; an empty page is empty", async () => {
  const { client } = setup(answer(200, [{ obj_index: 3 }, { obj_index: 2 }]));
  await assert.rejects(client.getComments(THREAD, { fromObjIndex: 1 }), { name: "CommsError", firstObjIndex: 2 });
  assert.deepEqual(await setup(answer(200, [])).client.getComments(THREAD, { fromObjIndex: 4 }), []);
  await assert.rejects(setup(answer(200, [{ id: "x" }])).client.getComments(THREAD), { name: "CommsError", message: /obj_index/ });
  await assert.rejects(setup(answer(200, { data: [] })).client.getComments(THREAD), { name: "CommsError", message: /not a list/ });
});

test("T2 getComments refuses, before any request, a cursor of -1 or a limit that isn't a positive whole number", async () => {
  const { calls, client } = setup(recorded("asc"));
  for (const fromObjIndex of [-1, 1.5, "1", false]) {
    await assert.rejects(client.getComments(THREAD, { fromObjIndex }), TypeError, String(fromObjIndex));
  }
  for (const limit of [0, -1, 2.5, "30", null]) {
    await assert.rejects(client.getComments(THREAD, { limit }), TypeError, String(limit));
  }
  assert.equal(calls.length, 0);
});

// ---- addComment's audience ----------------------------------------------------------------------------------

test("A1 addComment refuses a call without both recipients and groups lists, before any request", async () => {
  const { calls, client } = setup(recorded("add-first"));
  const cases = [
    {},
    { recipients: [] },
    { groups: [] },
    { recipients: undefined, groups: [] },
    { recipients: [], groups: undefined },
    { recipients: null, groups: [] },
    { recipients: [], groups: null },
    { recipients: 1000003, groups: [] },
    { recipients: [], groups: "EVERYONE" },
    { recipients: { length: 0 }, groups: [] },
  ];
  for (const opts of cases) {
    await assert.rejects(
      client.addComment(addFirst.thread_id, "hi", { id: newPostId(), ...opts }),
      { name: "TypeError", message: /recipients and groups/ },
      JSON.stringify(opts),
    );
  }
  await assert.rejects(client.addComment(addFirst.thread_id, "hi"), { name: "TypeError" }, "no options at all");
  assert.equal(calls.length, 0);
});

test("A2 addComment sends empty lists as empty lists, and a chosen audience as given", async () => {
  const { calls, client } = setup(recorded("add-first"));
  await add(client);
  assert.deepEqual(JSON.parse(calls[0].body), addFirst, "540 T6: [] and [] post quietly");
  assert.ok(JSON.parse(calls[0].body).recipients && JSON.parse(calls[0].body).groups, "both keys present");
  await add(client, { recipients: [1000003, 1000001], groups: ["GroupA"] });
  const sent = JSON.parse(calls[1].body);
  assert.deepEqual([sent.recipients, sent.groups], [[1000003, 1000001], ["GroupA"]]);
});

test("A3 addComment never sends a channel-wide marker: EVERYONE or EVERYONE_IN_THREAD in groups is refused unsent", async () => {
  const { calls, client } = setup(recorded("add-first"));
  for (const marker of ["EVERYONE", "EVERYONE_IN_THREAD"]) {
    await assert.rejects(add(client, { groups: [marker] }), /EVERYONE/, marker);
  }
  assert.equal(calls.length, 0);
});

test("A4 addComment needs the caller's base58 UUIDv7 post id, and refuses before any request without one", async () => {
  const { calls, client } = setup(recorded("add-first"));
  for (const id of [undefined, "", "notanid", 7]) {
    await assert.rejects(add(client, { id }), TypeError, String(id));
  }
  assert.equal(calls.length, 0);
});

// ---- 555: the audience is the caller's at the call, the answer is the comment sent (554 FA1, FA7) ----------------

test("C10 addComment sends the audience named at the call: lists changed afterwards don't change who is told", async () => {
  let open;
  const gate = new Promise((r) => { open = r; });
  const loadSdk = async () => { await gate; return import("./comms-sdk.js"); };
  const { calls, client } = setupWith({ loadSdk }, recorded("add-first"));
  const recipients = [1000003];
  const groups = [];
  const sent = add(client, { recipients, groups });
  recipients.push(1000004); // after the call, while the SDK is still loading
  groups.push("someone-else");
  open();
  await sent;
  const body = JSON.parse(calls[0].body);
  assert.deepEqual([body.recipients, body.groups], [[1000003], []]);
});

test("C16 addComment refuses a 2xx holding another comment's id: the comment sent is not the one answered", async () => {
  const other = { ...fixture("add-first").response.body, id: newPostId() };
  await assert.rejects(add(setup(answer(200, other)).client), { name: "CommsError", status: 200, message: /the answer is another comment/ });
});

test("A9 addComment sends every group named: two groups, both in the body (554 FA2)", async () => {
  const { calls, client } = setup(recorded("add-first"));
  await add(client, { groups: ["GroupA", "GroupB"] });
  assert.deepEqual(JSON.parse(calls[0].body).groups, ["GroupA", "GroupB"]);
});

// ---- 555: the thread working mark, through the SDK ----------------------------------------------------------

/** The real SDK, its reactions calls recorded as the client makes them. */
function spiedSdk() {
  const sdkCalls = [];
  const load = async () => {
    const { CommsApi } = await import("./comms-sdk.js");
    class Spied extends CommsApi {
      constructor(...args) {
        super(...args);
        const real = this.reactions;
        this.reactions = {
          add: (args) => { sdkCalls.push(["add", args]); return real.add(args); },
          remove: (args) => { sdkCalls.push(["remove", args]); return real.remove(args); },
        };
      }
    }
    return { CommsApi: Spied };
  };
  return { sdkCalls, load };
}

test("C11 thread reactions go through the SDK: by comment_id as 540 recorded, or by thread_id for an opening post", async () => {
  const { comment_id, reaction } = fixture("reaction-add").request.body;
  const spy = spiedSdk();
  const { calls, client } = setupWith({ loadSdk: spy.load }, recorded("reaction-add"), recorded("reaction-remove"), recorded("reaction-add"));
  await client.addThreadReaction({ commentId: comment_id, reaction });
  await client.removeThreadReaction({ commentId: comment_id, reaction });
  await client.addThreadReaction({ threadId: THREAD, reaction });
  assert.deepEqual(calls.slice(0, 2).map(asRequest), [requestOf("reaction-add"), requestOf("reaction-remove")]);
  assert.deepEqual(asRequest(calls[2]).body, { reaction, thread_id: THREAD });
  assert.deepEqual(spy.sdkCalls.map(([k]) => k), ["add", "remove", "add"], "each mark is the SDK's reactions call");
});

test("C11 a thread reaction names exactly one of threadId and commentId, else it is refused unsent", async () => {
  const { calls, client } = setup(recorded("reaction-add"));
  const reaction = "⏳";
  for (const which of [{}, { threadId: THREAD, commentId: fixture("reaction-add").request.body.comment_id }, { commentId: null }, { threadId: null }]) {
    await assert.rejects(client.addThreadReaction({ ...which, reaction }), TypeError, JSON.stringify(which));
    await assert.rejects(client.removeThreadReaction({ ...which, reaction }), TypeError, JSON.stringify(which));
  }
  assert.equal(calls.length, 0);
});

// ---- addComment's own retries keep its id -------------------------------------------------------------------

test("I1 every retry of addComment resends the identical body, same id: after 429, 502, 503 and no answer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, client } = setup(answer(429), answer(502), hang, recorded("add-first"));
  const result = await drive(t, add(client));
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls.map((c) => c.body)).size, 1, "one body for every try");
  assert.equal(JSON.parse(calls[3].body).id, addFirst.id);
  assert.deepEqual(result, fixture("add-first").response.body);
});

test("I2 a comment re-sent with its id is answered with the comment already there, and reads as delivered", async () => {
  const { calls, client } = setup(recorded("add-first"), recorded("add-repeat"));
  const first = await add(client);
  const again = await add(client);
  assert.equal(calls[0].body, calls[1].body, "the same request twice");
  assert.equal(first.id, addFirst.id);
  assert.equal(again.id, addFirst.id, "540 T7: one comment holds the id");
  assert.equal(again.obj_index, first.obj_index);
});

test("I3 the SDK never tries again on its own: no answer is 4 tries in all, a failed connection 1", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timedOut = setup(hang);
  await assert.rejects(drive(t, add(timedOut.client)), { name: "TimeoutError", message: /comments\/add: no answer within 20000 ms/ });
  assert.equal(timedOut.calls.length, 4);
  // Node's own failed connection: a TypeError whose cause carries a network code, which the SDK reads down the chain.
  const reset = () => new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
  const refused = setup(() => Promise.reject(reset()));
  const err = await drive(t, add(refused.client)).catch((e) => e);
  assert.equal(err.name, "TypeError");
  assert.equal(err.cause?.code, "ECONNRESET", "the error fetch threw, as the DM path throws it");
  assert.equal(refused.calls.length, 1);
  for (const [method, name, call] of METHODS) {
    const s = setup(hang);
    await assert.rejects(drive(t, call(s.client)), { name: "TimeoutError" }, method);
    assert.equal(s.calls.length, 4, `${method} (${name})`);
  }
});

test("I4 an abort ends an SDK call before, during or between tries, with the caller's reason", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const step of [hang, answer(503)]) {
    const controller = new AbortController();
    const { calls, client } = setup(step);
    const call = add(client, { signal: controller.signal });
    call.catch(() => {});
    await settle();
    controller.abort(new Error("deadline"));
    await assert.rejects(drive(t, call), /deadline/);
    assert.equal(calls.length, 1, "no try after the abort");
  }
  const { calls, client } = setup(recorded("add-first"));
  await assert.rejects(add(client, { signal: AbortSignal.abort(new Error("already gone")) }), /already gone/);
  assert.equal(calls.length, 0);
});

// ---- refusals and answers that can't be read ----------------------------------------------------------------

test("E1 a refused comment is a CommsError with 540's status and code, thrown at once: 404/110, 409/217", async () => {
  const gone = setup(recorded("add-refused"));
  await assert.rejects(gone.client.addComment(fixture("add-refused").request.body.thread_id, "x", { id: newPostId(), ...audience }), {
    name: "CommsError",
    status: 404,
    error_code: 110,
  });
  assert.equal(gone.calls.length, 1);
  const bad = setup(recorded("malformed"));
  await assert.rejects(bad.client.getThread(THREAD), { name: "CommsError", status: 409, error_code: 217 });
  assert.equal(bad.calls.length, 1);
});

test("E2 an error never shows the token, even when the answer echoes it", async () => {
  const echo = { error_string: `bad ${TOKEN} and ${TOKEN}`, error_code: 1 };
  for (const [method, , call] of METHODS) {
    const err = await call(setup(answer(400, echo)).client).catch((e) => e);
    assert.equal(err.name, "CommsError", method);
    assert.ok(!`${err.message} ${err.error_string} ${err.stack}`.includes(TOKEN), method);
  }
});

test("E3 a 2xx the SDK can't read is a CommsError, never an empty result", async () => {
  for (const [method, , call] of METHODS) {
    for (const body of ["not json", '{"id": 5}', "[1]"]) {
      await assert.rejects(call(setup(answer(200, body)).client), { name: "CommsError", status: 200 }, `${method} ${body}`);
    }
  }
});

test("E4 a comment answered for another thread is a CommsError: a reused id landed elsewhere", async () => {
  const other = { ...fixture("add-first").response.body, thread_id: fixture("add-refused").request.body.thread_id };
  await assert.rejects(add(setup(answer(200, other)).client), { name: "CommsError", message: /another thread/ });
});

test("E5 a write that landed with an empty 2xx is taken as landed", async () => {
  assert.deepEqual(await add(setup(answer(200, "")).client), { id: addFirst.id, thread_id: addFirst.thread_id, content: addFirst.content });
  const { thread_id, obj_index } = fixture("mark_read").request.body;
  assert.equal(await setup(answer(200, "")).client.markThreadRead(thread_id, obj_index), null);
});


test("E6 a thread id the SDK refuses is a CommsError with status 0, and nothing is sent", async () => {
  const { calls, client } = setup(recorded("add-first"));
  await assert.rejects(client.addComment("notanid", "hi", { id: newPostId(), ...audience }), {
    name: "CommsError",
    status: 0,
    message: /base58 UUIDv7/,
  });
  assert.equal(calls.length, 0);
});

// ---- 555: 554's undecided cases (FA3, FA4, FB1) --------------------------------------------------------------

test("T3 getComments: a page sorted from [2, 1] asked from 2 starts at 1, so it throws with firstObjIndex 1 (554 FA3)", async () => {
  const { client } = setup(answer(200, [{ obj_index: 2 }, { obj_index: 1 }]));
  await assert.rejects(client.getComments(THREAD, { fromObjIndex: 2 }), { name: "CommsError", firstObjIndex: 1 });
});

test("I5 an SDK call answered 503 every time is tried 4 times on the real 1, 2, 4 s waits, then one CommsError 503 (554 FA4)", { timeout: 30_000 }, async () => {
  const { calls, client } = setup(answer(503));
  await assert.rejects(client.getThread(THREAD), { name: "CommsError", status: 503 });
  assert.equal(calls.length, 4);
});

test("L5 client.js imports comms-sdk.js only lazily: no static import or re-export of it (554 FB1)", () => {
  const client = fs.readFileSync(new URL("./client.js", import.meta.url), "utf8").replace(/^\s*(\/\/|\*).*$/gm, "");
  assert.doesNotMatch(client, /import\s[^;(]*?from\s*["']\.\/comms-sdk\.js["']/, "no import … from");
  assert.doesNotMatch(client, /import\s*["']\.\/comms-sdk\.js["']/, "no bare import");
  assert.doesNotMatch(client, /export\s[^;]*?from\s*["']\.\/comms-sdk\.js["']/, "no re-export");
  assert.match(client, /import\("\.\/comms-sdk\.js"\)/, "the lazy load is there");
});

// ---- the SDK as loaded: a stand-in module through createCommsClient's loadSdk -----------------------------

/** A stand-in for the SDK module: its CommsApi records its token and fetches what `go` says. */
function fakeSdk(go) {
  const made = [];
  class CommsApi {
    constructor(token, options) {
      made.push(token);
      this.groups = { getGroups: () => go(options.customFetch) };
    }
  }
  return { made, load: async () => ({ CommsApi }) };
}

test("C1 two calls at once each return their own answer, even when one lands while the other waits", async () => {
  // The stand-in SDK fetches for groups, then waits on a gate; a thread read lands meanwhile; then the gate opens.
  let open;
  const gate = new Promise((r) => { open = r; });
  class CommsApi {
    constructor(_token, { customFetch }) {
      this.groups = { getGroups: async () => { await customFetch(`${BASE}groups/get?workspace_id=${WORKSPACE}`, { method: "GET" }); await gate; } };
      this.threads = { getThread: async (id) => { await customFetch(`${BASE}threads/getone?id=${id}`, { method: "GET" }); } };
    }
  }
  const { client } = setupWith({ loadSdk: async () => ({ CommsApi }) }, (url) =>
    (new URL(url).pathname.endsWith("groups/get") ? recorded("groups") : recorded("thread")));
  const groups = client.getWorkspaceGroups();
  await settle();
  const thread = await client.getThread(THREAD);
  open();
  assert.deepEqual(thread, fixture("thread").response.body);
  assert.deepEqual(await groups, fixture("groups").response.body, "the groups call reads its own answer, not the thread's");
});

test("L1 the SDK never holds the bot's token: our fetch sets the header itself", async () => {
  const sdk = fakeSdk((f) => f(`${BASE}groups/get?workspace_id=${WORKSPACE}`, { method: "GET", headers: { Authorization: "Bearer x" } }));
  const { calls, client } = setupWith({ loadSdk: sdk.load }, recorded("groups"));
  await client.getWorkspaceGroups();
  assert.equal(sdk.made.length, 1);
  assert.ok(!sdk.made.some((t) => String(t).includes(TOKEN)), "a placeholder, not the token");
  assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
});

test("L2 our fetch sends to the Comms API only: any other URL is refused unsent", async () => {
  for (const url of ["https://example.com/api/v1.0/groups/get", "https://comms.todoist.com/api/v1.0x/groups/get", "https://comms.todoist.com/api/v2/groups/get", "http://comms.todoist.com/api/v1.0/groups/get",
    // The base inside another host's URL: in its query, its path, and as userinfo.
    "https://example.com/groups/get?next=https://comms.todoist.com/api/v1.0/groups/get",
    "https://example.com/https://comms.todoist.com/api/v1.0/groups/get",
    "https://comms.todoist.com@example.com/api/v1.0/groups/get"]) {
    const sdk = fakeSdk((f) => f(url, { method: "GET", headers: {} }));
    const { calls, client } = setupWith({ loadSdk: sdk.load }, recorded("groups"));
    await assert.rejects(client.getWorkspaceGroups(), { name: "CommsError", message: /not the Comms API/ }, url);
    assert.equal(calls.length, 0, url);
  }
  // The real SDK wraps an error its fetch throws (CommsRequestError, cause the error); the client throws ours unwrapped.
  const wrapping = fakeSdk(async (f) => {
    try {
      await f("https://example.com/api/v1.0/groups/get", { method: "GET" });
    } catch (err) {
      throw Object.assign(new Error("Request failed", { cause: err }), { name: "CommsRequestError" });
    }
  });
  const w = setupWith({ loadSdk: wrapping.load }, recorded("groups"));
  await assert.rejects(w.client.getWorkspaceGroups(), { name: "CommsError", message: /not the Comms API/ });
  assert.equal(w.calls.length, 0);
});

test("L3 an SDK that won't load fails the call, is tried again next call, and leaves the DM path working", async () => {
  let tries = 0;
  const load = async () => {
    tries++;
    if (tries === 1) throw new Error("Cannot find package '@todoist/comms-sdk'");
    return fakeSdk((f) => f(`${BASE}groups/get?workspace_id=${WORKSPACE}`, { method: "GET", headers: {} })).load();
  };
  const { client } = setupWith({ loadSdk: load }, recorded("groups"));
  await assert.rejects(client.getWorkspaceGroups(), /Cannot find package/);
  assert.deepEqual(await client.getWorkspaceGroups(), []);
  assert.deepEqual(await client.getWorkspaceGroups(), []);
  assert.equal(tries, 2, "a failed load is not kept, a good one is: one load per client");
  let loads = 0;
  const dm = setupWith({ loadSdk: async () => { loads++; throw new Error("not installed"); } }, answer(200, []));
  assert.deepEqual(await dm.client.getWorkspaceUsers(), [], "a DM-path call needs no SDK");
  assert.equal(loads, 0, "nothing is loaded until an SDK call runs");
});

test("L4 the SDK is loaded through comms-sdk.js, whose static re-export the plugin's import scan accepts", () => {
  const root = new URL("..", import.meta.url).pathname;
  const found = scanSdkImports(root); // throws on a dynamic import of a bare package anywhere in the plugin
  assert.ok(Array.isArray(found));
  assert.ok(!found.some((i) => i.file.startsWith("comms-api/")), "no openclaw import in comms-api/");
  const client = fs.readFileSync(new URL("./client.js", import.meta.url), "utf8");
  const shim = fs.readFileSync(new URL("./comms-sdk.js", import.meta.url), "utf8");
  assert.match(client, /import\("\.\/comms-sdk\.js"\)/, "client.js loads the SDK lazily, by its relative file");
  assert.ok(!/@todoist\/comms-sdk/.test(client.replace(/^\s*(\/\/|\*).*$/gm, "")), "client.js names the package nowhere but comments");
  assert.match(shim, /^export \{ CommsApi \} from "@todoist\/comms-sdk";$/m);
  // Its code is the package's re-exports and nothing else (576 task-1b TB1): replyRule is then the SDK's own function.
  const code = shim.split("\n").filter((l) => l.trim() && !/^\s*\/\//.test(l));
  assert.deepEqual(code, ['export { CommsApi } from "@todoist/comms-sdk";', 'export { getDefaultReplyRecipients } from "@todoist/comms-sdk";']);
});

test("576 B8 getChannel reads channels/getone through the SDK, and returns Comms' answer as sent", async () => {
  const { calls, client } = setup(recorded("channel"));
  const id = fixture("channel").request.query.id;
  const got = await client.getChannel(id);
  assert.equal(calls.length, 1);
  assert.deepEqual(asRequest(calls[0]), requestOf("channel"));
  assert.deepEqual(got, fixture("channel").response.body);
  for (const key of ["default_recipients", "default_groups", "use_default_recipients"]) assert.ok(key in got, key);
});

test("576 N2 addComment refuses, unsent, a recipient that isn't a whole number or a group that isn't a named group (554 FA6)", async () => {
  const { calls, client } = setup(recorded("add-first"));
  const cases = [
    { recipients: ["1000003"], groups: [] },
    { recipients: [1.5], groups: [] },
    { recipients: [null], groups: [] },
    { recipients: [0], groups: [] },
    { recipients: [-1000003], groups: [] },
    { recipients: [2 ** 53], groups: [] },
    { recipients: [], groups: [1] },
    { recipients: [], groups: [""] },
    { recipients: [], groups: ["EVERYONE"] },
    { recipients: [], groups: ["EVERYONE_IN_THREAD"] },
    // A good one first: every element is checked, not the first alone (task-1b TB2).
    { recipients: [1000003, "1000004"], groups: [] },
    { recipients: [1000003, 0], groups: [] },
    { recipients: [], groups: ["g1", "EVERYONE"] },
    { recipients: [], groups: ["g1", 2] },
  ];
  for (const opts of cases) {
    await assert.rejects(add(client, opts), { name: "TypeError" }, JSON.stringify(opts));
  }
  assert.equal(calls.length, 0);
});

test("576 replyRule is the SDK's own getDefaultReplyRecipients, loaded with the SDK", async () => {
  const { calls, client } = setup(recorded("add-first"));
  const rule = await client.replyRule();
  assert.equal(rule, (await import("./comms-sdk.js")).getDefaultReplyRecipients, "the SDK's function itself, not a copy");
  const thread = { creator: 1000003, recipients: [], groups: ["EVERYONE"], closed: false };
  const comments = [{ creator: 1000003, recipients: [], groups: ["EVERYONE"], deleted: false, systemMessage: null }];
  assert.deepEqual(rule({ thread, comments, currentUserId: 1000001 }), { recipients: [1000003], groups: [], notifyAudience: "channel" });
  const named = [{ creator: 1000003, recipients: [1000004], groups: ["g1"], deleted: false, systemMessage: null }];
  assert.deepEqual(rule({ thread, comments: named, currentUserId: 1000001 }), { recipients: [1000003, 1000004], groups: ["g1"], notifyAudience: null }, "a comment to named people: S12 B");
  assert.equal(calls.length, 0, "the rule is local: no request");
});

test("576 replyRule refuses an SDK without getDefaultReplyRecipients, and getChannel's refusal names channels/getone", async () => {
  const { CommsApi } = await import("./comms-sdk.js");
  const bare = setupWith({ loadSdk: async () => ({ CommsApi }) }, recorded("add-first"));
  await assert.rejects(bare.client.replyRule(), { name: "TypeError", message: /no getDefaultReplyRecipients/ });
  const refused = setup(answer(200, { not: "a channel" }));
  await assert.rejects(refused.client.getChannel(fixture("channel").request.query.id), /channels\/getone: the answer is not a channel/, "a 2xx the SDK can't read names what it isn't");
  const aborted = setup(recorded("channel"));
  await assert.rejects(aborted.client.getChannel(fixture("channel").request.query.id, AbortSignal.abort(new Error("caller gone"))), /caller gone/, "getChannel ends on its caller's abort");
  assert.equal(aborted.calls.length, 0);
  const { client } = setup(answer(404, { error_code: 110, error_string: "no such channel" }));
  await assert.rejects(client.getChannel(fixture("channel").request.query.id), (err) => {
    assert.match(err.message, /channels\/getone/);
    assert.equal(err.status, 404);
    return true;
  });
});
