import "../test/no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { inspect } from "node:util";
import { CommsError, createCommsClient, isOwnerDm } from "./client.js";
import { newPostId } from "./ids.js";

// 481's recorded calls, every value synthetic: {request: {method, path, query, body}, response: {status, headers, body}}.
const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
const BASE = "https://comms.todoist.com/api/v1.0/";
const TOKEN = ["made", "up", "for", "tests"].join("-");
const WORKSPACE = fixture("unread-before").request.query.workspace_id;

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
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, ...init });
    const step = steps[Math.min(calls.length, steps.length) - 1];
    return typeof step === "function" ? step(url, init) : step.clone();
  };
  return { calls, client: createCommsClient({ token: TOKEN, workspaceId: WORKSPACE, fetchImpl }) };
}

/** A recorded call in the fixtures' own request form, query values as strings. */
function asRequest({ url, method, body }) {
  const u = new URL(url);
  const query = Object.fromEntries(u.searchParams);
  return {
    method,
    path: `${u.origin}${u.pathname}`,
    query: Object.keys(query).length ? query : null,
    body: body === undefined ? null : JSON.parse(body),
  };
}
const requestOf = (name) => {
  const r = fixture(name).request;
  const q = r.query;
  return {
    method: r.method,
    path: BASE + r.path,
    query: q && Object.fromEntries(Object.entries(q).map(([k, v]) => [k, String(v)])),
    body: r.body,
  };
};

/** Let every settled promise run; the mocked timers are then up to date. */
const settle = () => new Promise((r) => setImmediate(r));
/** The waits, in seconds, between a call's attempts, under mocked timers. `max` bounds one wait. */
async function waits(t, calls, promise, max = 70) {
  const seen = [];
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  await settle();
  while (!done) {
    const before = calls.length;
    let s = 0;
    while (!done && calls.length === before) {
      assert.ok(s < max, `nothing happened for ${max} s`);
      t.mock.timers.tick(1000);
      await settle();
      s++;
    }
    if (calls.length > before) seen.push(s);
  }
  return seen;
}

const conversationId = fixture("getone").request.query.id;
const addFirst = fixture("add-first").request.body;
const add = (client, opts = {}) =>
  client.addConversationMessage(addFirst.conversation_id, addFirst.content, { id: addFirst.id, notify: false, ...opts });

// ---- each method against 481's recorded call -----------------------------------------------------------------

const METHODS = [
  ["getSessionUser", "session", (c, s) => c.getSessionUser(s)],
  ["getWorkspaceUsers", "members", (c, s) => c.getWorkspaceUsers(s)],
  ["getUnreadConversations", "unread-before", (c, s) => c.getUnreadConversations(s), (body) => body.data],
  ["getConversation", "getone", (c, s) => c.getConversation(conversationId, s)],
  ["addConversationMessage", "add-first", (c, s) => add(c, { signal: s })],
  [
    "markConversationRead",
    "mark_read",
    (c, s) => {
      const { id, obj_index } = fixture("mark_read").request.body;
      return c.markConversationRead(id, obj_index, s);
    },
  ],
  ...["add", "remove"].map((verb) => [
    `${verb}Reaction`,
    `reaction-${verb}`,
    (c, s) => {
      const { message_id, reaction } = fixture(`reaction-${verb}`).request.body;
      return c[`${verb}Reaction`]({ messageId: message_id, reaction }, s);
    },
  ]),
];

const MESSAGES = ["getConversationMessages", "desc", (c, s) => c.getConversationMessages(conversationId, { signal: s })];

for (const [method, name, call, parse = (body) => body] of METHODS) {
  test(`M1 ${method} sends 481's recorded ${name} request and returns its answer`, async () => {
    const { calls, client } = setup(recorded(name));
    const result = await call(client);
    assert.deepEqual(calls.map(asRequest), [requestOf(name)]);
    const expected = parse(fixture(name).response.body);
    if (method === "getSessionUser") delete expected.token; // S2
    assert.deepEqual(result, expected);
  });
}

const indicesOf = (rows) => rows.map((m) => m.obj_index);
// The same page listed both ways round: the API lists a page in the reverse of its order_by (481).
const bothWays = (rows) => [rows.toSorted((a, b) => a.obj_index - b.obj_index), rows.toSorted((a, b) => b.obj_index - a.obj_index)];

test("M2 getConversationMessages without a cursor asks for the newest page and returns it newest first", async () => {
  const { calls, client } = setup(recorded("desc"));
  const [oldestFirst, newestFirst] = bothWays(fixture("desc").response.body);
  assert.ok(newestFirst.length > 1, "one message has no order");
  assert.deepEqual(await client.getConversationMessages(conversationId, { limit: 100 }), newestFirst);
  assert.deepEqual(calls.map(asRequest), [requestOf("desc")]);
  for (const listed of [oldestFirst, newestFirst]) {
    assert.deepEqual(await setup(answer(200, listed)).client.getConversationMessages(conversationId), newestFirst);
  }
  await client.getConversationMessages(conversationId);
  assert.equal(asRequest(calls[1]).query.limit, "30", "the default page");
});

test("M3 getConversationMessages with fromObjIndex pages forward from it, itself included, oldest first", async () => {
  const { query } = fixture("asc-from").request;
  const { calls, client } = setup(recorded("asc-from"), answer(200, [{ obj_index: 0 }]));
  const rows = await client.getConversationMessages(conversationId, { limit: query.limit, fromObjIndex: query.from_obj_index });
  assert.deepEqual(calls.map(asRequest), [requestOf("asc-from")]);
  assert.deepEqual(rows, fixture("asc-from").response.body);
  assert.deepEqual(indicesOf(rows), [query.from_obj_index], "481: the page starts at the bound itself");
  await client.getConversationMessages(conversationId, { fromObjIndex: 0 });
  assert.equal(asRequest(calls[1]).query.from_obj_index, "0", "index 0 is a cursor, not an absent one");
  for (const listed of bothWays([{ obj_index: 9 }, { obj_index: 10 }, { obj_index: 11 }])) {
    assert.deepEqual(indicesOf(await setup(answer(200, listed)).client.getConversationMessages(conversationId, { fromObjIndex: 9 })), [9, 10, 11]);
  }
});

// 481's Q3 table: a DM with messages at 0 to 3, read with each order and limit, as the API listed them.
const KEPT_END = { "DESC 1": [3], "ASC 1": [0], "DESC 2": [2, 3], "ASC 2": [1, 0] };

test("M6 a small limit keeps the newest messages without a cursor, and the oldest with one", async () => {
  const { client } = setup((url) => {
    const q = new URL(url).searchParams;
    return answer(200, KEPT_END[`${q.get("order_by")} ${q.get("limit")}`].map((obj_index) => ({ obj_index })));
  });
  const read = async (opts) => indicesOf(await client.getConversationMessages(conversationId, opts));
  assert.deepEqual(await read({ limit: 1 }), [3]);
  assert.deepEqual(await read({ limit: 2 }), [3, 2]);
  assert.deepEqual(await read({ limit: 1, fromObjIndex: 0 }), [0]);
  assert.deepEqual(await read({ limit: 2, fromObjIndex: 0 }), [0, 1]);
});

test("M7 a page that doesn't start at its cursor throws, and an empty one is empty", async () => {
  const read = (rows, from = 3) => setup(answer(200, rows)).client.getConversationMessages(conversationId, { fromObjIndex: from });
  assert.deepEqual(await read([]), []);
  await assert.rejects(read([{ obj_index: 1 }], 0), { name: "CommsError", error_string: /asked from obj_index 0/ });
  for (const start of [5, 4, 2]) {
    for (const listed of bothWays([{ obj_index: start }, { obj_index: start + 1 }])) {
      await assert.rejects(read(listed), { name: "CommsError", status: 200, error_string: `asked from obj_index 3, the page starts at ${start}`, firstObjIndex: start });
    }
  }
});

test("D1 the owner's DM is exactly owner and bot, private and untitled", async () => {
  const dm = fixture("getone").response.body;
  const botId = fixture("session").response.body.id;
  const ownerId = dm.user_ids.find((u) => u !== botId);
  const ids = { ownerId, botId };
  assert.equal(isOwnerDm(dm, ids), true);
  assert.equal(isOwnerDm({ ...dm, user_ids: dm.user_ids.toReversed(), title: "" }, ids), true);
  // 481's second conversation: the same two people in an open, titled channel. The client hands it over whole.
  const channel = { ...dm, private: false, title: "General" };
  const given = await setup(answer(200, channel)).client.getConversation(dm.id);
  assert.deepEqual(given, channel);
  assert.equal(isOwnerDm(given, ids), false);
  const without = (key) => Object.fromEntries(Object.entries(dm).filter(([k]) => k !== key));
  for (const [what, other] of [
    ["open", { ...dm, private: false }],
    ["private as text", { ...dm, private: "true" }],
    ["no private", without("private")],
    ["titled", { ...dm, title: "General" }],
    ["an odd title", { ...dm, title: 0 }],
    ["no title", without("title")],
    ["the bot alone", { ...dm, user_ids: [botId] }],
    ["a third person", { ...dm, user_ids: [ownerId, botId, 5] }],
    ["someone else and the bot", { ...dm, user_ids: [5, botId] }],
    ["the owner and someone else", { ...dm, user_ids: [ownerId, 5] }],
    ["ids as text", { ...dm, user_ids: `${ownerId},${botId}` }],
    ["a list of ids as text", { ...dm, user_ids: [String(ownerId), String(botId)] }],
    ["no user_ids", without("user_ids")],
    ["nothing", null],
  ]) assert.equal(isOwnerDm(other, ids), false, what);
  for (const bad of [{ ownerId: String(ownerId), botId }, { ownerId }, { ownerId: botId, botId }, { ownerId: NaN, botId }, { ownerId, botId: 1.5 }]) {
    assert.throws(() => isOwnerDm(dm, bad), TypeError);
  }
});

test("M4 a JSON body is sent as JSON, and a GET has none", async () => {
  const { calls, client } = setup(answer(200), answer(200, []));
  await add(client);
  await client.getWorkspaceUsers();
  assert.equal(calls[0].headers["Content-Type"], "application/json");
  assert.equal(calls[1].headers["Content-Type"], undefined);
  assert.equal(calls[1].body, undefined);
});

test("M5 an answer that can't be read is a CommsError, not an empty result", async () => {
  await assert.rejects(setup(answer(200, "<html>")).client.getWorkspaceUsers(), { name: "CommsError", status: 200 });
  for (const body of ["null", "[]", {}, ""]) await assert.rejects(setup(answer(200, body)).client.getSessionUser(), { name: "CommsError", status: 200 });
  for (const body of ["", "null", {}, { data: [] }]) {
    await assert.rejects(setup(answer(200, body)).client.getWorkspaceUsers(), { name: "CommsError", status: 200 }, `members ${JSON.stringify(body)}`);
    await assert.rejects(setup(answer(200, body)).client.getConversationMessages(conversationId), { name: "CommsError", status: 200 }, `messages ${JSON.stringify(body)}`);
  }
  await assert.rejects(setup(answer(200, "")).client.getConversation(conversationId), { name: "CommsError", status: 200 }, "a read answered with nothing");
  for (const row of [null, {}, { obj_index: "4" }, { obj_index: 4.5 }]) {
    for (const opts of [{}, { fromObjIndex: 3 }]) {
      await assert.rejects(setup(answer(200, [{ obj_index: 3 }, row])).client.getConversationMessages(conversationId, opts), { name: "CommsError", error_string: /no obj_index/ });
    }
  }
  for (const body of [[], {}, { data: null }, "null"]) {
    await assert.rejects(setup(answer(200, body)).client.getUnreadConversations(), { name: "CommsError", error_string: /no data list/ });
  }
});

// ---- the token -----------------------------------------------------------------------------------------------

test("S1 every request carries Authorization: Bearer <token> and refuses redirects", async () => {
  for (const [method, name, call] of [...METHODS, MESSAGES]) {
    const { calls, client } = setup(recorded(name));
    await call(client);
    assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`, method);
    assert.equal(calls[0].redirect, "error", method);
    assert.ok(!calls[0].url.includes(TOKEN), method);
  }
});

test("S2 getSessionUser drops the token field the API can send back", async () => {
  const { client } = setup(answer(200, { id: 7, token: TOKEN }));
  assert.deepEqual(await client.getSessionUser(), { id: 7 });
});

test("S3 an error never shows the token, even when the answer echoes it", async () => {
  const token = `${TOKEN}"\\/x`; // characters JSON escapes
  for (const status of [400, 401, 403, 404, 409, 422, 429, 500, 503]) {
    for (const body of [{ error_string: `bad ${token}` }, { detail: [{ loc: ["header"], msg: token }] }, token]) {
      const reply = answer(status, body, { "retry-after": "999" });
      const client = createCommsClient({ token, workspaceId: 1, fetchImpl: async () => reply });
      const err = await client.getWorkspaceUsers().catch((e) => e);
      assert.equal(err.status, status);
      assert.ok(!inspect(err, { depth: null, showHidden: true }).includes(TOKEN), `${status} ${err.message}`);
      if (body.error_string) assert.equal(err.error_string, "bad <token>");
    }
  }
});

test("S4 a token fetch would refuse (and quote in its error) is refused first, unquoted", () => {
  for (const token of [undefined, "", 7, `${TOKEN}\n`, ` ${TOKEN}`, `Bearer ${TOKEN}`, `${TOKEN}é`]) {
    assert.throws(() => createCommsClient({ token, workspaceId: 1 }), { message: "comms: token is missing or malformed" });
  }
  assert.throws(() => createCommsClient({ token: TOKEN }), { message: "comms: workspaceId is required" });
});

// ---- posting -------------------------------------------------------------------------------------------------

test("P1 addConversationMessage throws before any request without the caller's base58 UUIDv7", async () => {
  const { calls, client } = setup(answer(200));
  for (const id of [undefined, null, "", "notanid", 7]) {
    await assert.rejects(add(client, { id }), { name: "TypeError", message: /needs the caller's post id/ }, String(id));
  }
  await assert.rejects(client.addConversationMessage(conversationId, "hi"), { name: "TypeError" });
  assert.equal(calls.length, 0);
});

test("P2 addConversationMessage always sends notify: true unless the caller says false", async () => {
  const { calls, client } = setup(answer(200));
  await add(client, { notify: undefined });
  await add(client, { notify: true });
  await add(client, { notify: false });
  assert.deepEqual(calls.map((c) => asRequest(c).body.notify), [true, true, false]);
  for (const notify of [null, "false", 0]) await assert.rejects(add(client, { notify }), { message: /notify must be/ });
  assert.equal(calls.length, 3);
});

test("P3 a post that landed and is sent again answers with the message already there", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, client } = setup(hang, recorded("add-repeat"));
  const posted = add(client);
  assert.deepEqual(await waits(t, calls, posted), [21], "sent again after the timeout");
  const message = await posted;
  assert.deepEqual(
    { id: message.id, conversation_id: message.conversation_id, content: message.content },
    { id: addFirst.id, conversation_id: addFirst.conversation_id, content: addFirst.content },
  );
  assert.equal(fixture("add-repeat").response.status, 200, "481: a repeated id is answered as a success");
});

test("P4 a write that is answered 2xx without a message still landed", async () => {
  const sent = { id: addFirst.id, conversation_id: addFirst.conversation_id, content: addFirst.content };
  for (const body of ["", "null", { status: "ok" }]) assert.deepEqual(await add(setup(answer(200, body)).client), sent);
  assert.equal(await setup(answer(200, "")).client.markConversationRead(conversationId, 1), null);
  await assert.rejects(add(setup(answer(200, "<html>")).client), { name: "CommsError" }, "a page is no answer of the API's");
});

test("P5 a write refused with an empty body is thrown with its status, never read as landed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const status of [400, 401, 403, 404, 409, 429, 500, 502, 503]) {
    const { calls, client } = setup(answer(status, ""));
    const call = add(client);
    await waits(t, calls, call);
    await assert.rejects(call, { name: "CommsError", status }, String(status));
    const marking = setup(answer(status, ""));
    const marked = marking.client.markConversationRead(conversationId, 1);
    await waits(t, marking.calls, marked);
    await assert.rejects(marked, { status }, `mark_read ${status}`);
    const reacting = setup(answer(status, ""));
    const reacted = reacting.client.addReaction({ messageId: addFirst.id, reaction: "⏳" });
    await waits(t, reacting.calls, reacted);
    await assert.rejects(reacted, { status }, `reactions/add ${status}`);
  }
});

// ---- retries -------------------------------------------------------------------------------------------------

for (const status of [429, 502, 503]) {
  test(`R1 ${status} is retried after 1, 2 and 4 s, then thrown`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { calls, client } = setup(answer(status));
    const call = client.getWorkspaceUsers();
    assert.deepEqual(await waits(t, calls, call), [1, 2, 4]);
    await assert.rejects(call, { name: "CommsError", status });
    assert.equal(calls.length, 4);
  });
}

test("R2 Retry-After sets the wait; 0, a date or rubbish leaves the ladder", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ladder = [1, 2];
  for (const status of [429, 502, 503]) for (const [value, expected] of [["7", [7, 7]], ["60", [60, 60]], ["0", ladder], ["-5", ladder], ["Wed, 21 Oct 2026 07:28:00 GMT", ladder], ["soon", ladder]]) {
    const limited = answer(status, {}, { "retry-after": value });
    const { calls, client } = setup(limited, limited, answer(200, []));
    const call = client.getWorkspaceUsers();
    assert.deepEqual(await waits(t, calls, call), expected, `${status} ${value}`);
    assert.deepEqual(await call, []);
  }
});

test("R3 a Retry-After over a minute fails the call at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const status of [429, 502, 503]) for (const value of ["61", "86400", "99999999999"]) {
    const { calls, client } = setup(answer(status, {}, { "retry-after": value }));
    const call = client.getWorkspaceUsers();
    assert.deepEqual(await waits(t, calls, call), [], `${status} ${value}`);
    await assert.rejects(call, { name: "CommsError", status }, value);
  }
});

test("R4 no answer in 20 s is retried on the same ladder, then thrown as a TimeoutError", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, client } = setup(hang);
  const call = client.getWorkspaceUsers();
  assert.deepEqual(await waits(t, calls, call), [21, 22, 24]);
  await assert.rejects(call, { name: "TimeoutError", message: "comms workspace_users/get: no answer within 20000 ms" });
  assert.equal(calls.length, 4);
});

test("R5 a body that stalls after its headers times out too", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stalled = (url, init) => ({ status: 200, ok: true, headers: new Headers(), text: () => hang(url, init) });
  const { calls, client } = setup(stalled, answer(200, []));
  const call = client.getWorkspaceUsers();
  assert.deepEqual(await waits(t, calls, call), [21]);
  assert.deepEqual(await call, []);
});

test("R6 every retry of a post resends the identical body, same id", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, client } = setup(answer(429), hang, answer(503), recorded("add-first"));
  const posted = client.addConversationMessage(conversationId, "hi", { id: newPostId() });
  await waits(t, calls, posted);
  await posted;
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls.map((c) => c.body)).size, 1);
  assert.equal(new Set(calls.map((c) => c.method)).size, 1);
});

test("R7 an abort stops the call: in flight, in a backoff, or before it starts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [step, sent] of [[hang, 1], [answer(429, {}, { "retry-after": "30" }), 1]]) {
    const controller = new AbortController();
    const { calls, client } = setup(step);
    const call = client.getWorkspaceUsers(controller.signal);
    call.catch(() => {});
    await settle();
    controller.abort(new Error("deadline"));
    await settle();
    await assert.rejects(Promise.race([call, settle().then(() => "still waiting")]), /deadline/);
    t.mock.timers.tick(60_000);
    await settle();
    assert.equal(calls.length, sent, "no attempt after the abort");
  }
  const { calls, client } = setup(answer(200));
  await assert.rejects(client.getWorkspaceUsers(AbortSignal.abort(new Error("already gone"))), /already gone/);
  assert.equal(calls.length, 0);
});

test("R8 every method hands its caller's signal to the request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [method, , call] of [...METHODS, MESSAGES]) {
    const controller = new AbortController();
    const { client } = setup(hang);
    const pending = call(client, controller.signal);
    pending.catch(() => {});
    controller.abort(new Error("stop"));
    await assert.rejects(Promise.race([pending, settle().then(() => "ignored the signal")]), /stop/, method);
  }
});

test("R9 a finished call leaves no timer behind", async (t) => {
  const cleared = t.mock.method(globalThis, "clearTimeout");
  const set = t.mock.method(globalThis, "setTimeout");
  await setup(answer(200, [])).client.getWorkspaceUsers();
  assert.equal(set.mock.callCount(), 1);
  assert.ok(cleared.mock.calls.some((c) => c.arguments[0] === set.mock.calls[0].result));
});

// ---- refusals ------------------------------------------------------------------------------------------------

test("E1 404, 409 and 422 throw at once, with status, error_code and error_string", async () => {
  for (const name of ["not-found", "malformed"]) {
    const { status, body } = fixture(name).response;
    await assert.rejects(setup(recorded(name)).client.getConversation(conversationId), { name: "CommsError", status, error_code: body.error_code ?? null }, name);
  }
  const cases = [
    [answer(404, { error_code: 1, error_string: "gone" }), { error_code: 1, error_string: "gone" }, 404],
    [answer(409, { error_code: 217, error_string: "bad id" }), { error_code: 217, error_string: "bad id" }, 409],
    [answer(422, { error_code: 5, error_string: "no" }), { error_code: 5, error_string: "no" }, 422],
  ];
  for (const [step, body, status] of cases) {
    const { calls, client } = setup(step);
    const err = await add(client).catch((e) => e);
    assert.ok(err instanceof CommsError);
    assert.deepEqual({ ...err }, { name: "CommsError", status, error_code: body.error_code, error_string: body.error_string });
    assert.equal(err.message, `comms conversation_messages/add: ${body.error_string} (HTTP ${status})`);
    assert.equal(calls.length, 1, "not retried");
  }
});

test("E2 a 422's detail list becomes its error_string", async () => {
  const detail = [{ loc: ["query", "limit"], msg: "too big", type: "x" }, { loc: ["body"], msg: "missing" }];
  const { client } = setup(answer(422, { detail }));
  await assert.rejects(client.getWorkspaceUsers(), { status: 422, error_code: null, error_string: "query.limit: too big; body: missing" });
});

test("E3 an error answer with no JSON, or odd JSON, still throws a CommsError with its status", async () => {
  for (const body of ["", "<html>", "null", '"x"', '{"error_code":"9","error_string":4}']) {
    await assert.rejects(setup(answer(500, body)).client.getWorkspaceUsers(), { name: "CommsError", status: 500, error_code: null, error_string: null, message: "comms workspace_users/get: HTTP 500" }, body);
  }
});

test("E4 a failed connection or a refused redirect is thrown as fetch threw it, not retried", async () => {
  const { calls, client } = setup(async () => { throw new TypeError("fetch failed"); });
  await assert.rejects(client.getWorkspaceUsers(), { name: "TypeError", message: "fetch failed" });
  assert.equal(calls.length, 1);
});

// ---- cases from the task reviews -----------------------------------------------------------------------------

test("S1 every retry carries the same Authorization header and refuses redirects", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, client } = setup(answer(503), hang, answer(429), answer(200, []));
  const call = client.getWorkspaceUsers();
  await waits(t, calls, call);
  await call;
  assert.equal(calls.length, 4);
  for (const c of calls) {
    assert.equal(c.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(c.redirect, "error");
  }
});

test("S3 every echo of the token is hidden, not only the first", async () => {
  const client = createCommsClient({ token: TOKEN, workspaceId: 1, fetchImpl: async () => answer(400, { error_string: `${TOKEN} then ${TOKEN}` }) });
  const err = await client.getWorkspaceUsers().catch((e) => e);
  assert.equal(err.error_string, "<token> then <token>");
});

test("M5 an unreadable 2xx is not quoted in its error", async () => {
  const text = "<html>message text from the page</html>";
  const err = await setup(answer(200, text)).client.getWorkspaceUsers().catch((e) => e);
  assert.equal(err.name, "CommsError");
  assert.ok(!inspect(err, { depth: null, showHidden: true }).includes("message text"));
});

test("E1 other statuses are thrown at once, never retried", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const status of [400, 401, 403, 500, 504]) {
    const { calls, client } = setup(answer(status));
    const call = client.getWorkspaceUsers();
    assert.deepEqual(await waits(t, calls, call), [], String(status));
    await assert.rejects(call, { name: "CommsError", status });
  }
});

test("R7 an abort in the wait after a timeout ends the call", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const { calls, client } = setup(hang);
  const call = client.getWorkspaceUsers(controller.signal);
  call.catch(() => {});
  await settle();
  t.mock.timers.tick(20_000);
  await settle();
  controller.abort(new Error("deadline"));
  await settle();
  await assert.rejects(Promise.race([call, settle().then(() => "still waiting")]), /deadline/);
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(calls.length, 1, "no attempt after the abort");
});
