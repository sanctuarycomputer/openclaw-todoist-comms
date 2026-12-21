import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createCommsClient } from "../comms-api/client.js";
import { readFileSync } from "node:fs";
import { fakeComms, threadWith, idOf, TOKEN, WORKSPACE } from "./fake-comms.js";

// The fake stands in for Comms in every test, so it must refuse what Comms would: a read of another workspace, or a
// call with another token. Then a plugin that polled the wrong workspace would read nothing, and its tests would fail.
test("fake Comms: it answers the config's workspace and token, and no other", async () => {
  const api = fakeComms();
  const as = (token, workspaceId) => createCommsClient({ token, workspaceId, fetchImpl: api.fetchImpl });
  assert.deepEqual(await as(TOKEN, WORKSPACE).getUnreadConversations(), []);
  assert.equal((await as(TOKEN, WORKSPACE).getWorkspaceUsers()).length, 3);
  for (const call of ["getUnreadConversations", "getWorkspaceUsers"]) {
    await assert.rejects(as(TOKEN, WORKSPACE + 1)[call](), { status: 403 }, call);
    await assert.rejects(as("other", WORKSPACE)[call](), { status: 401 }, call);
  }
});

// comms-plugin-555: the thread routes answer as 540 recorded them (comms-api/fixtures/540), at the HTTP level, so the
// client's own sorting cannot hide a fake that answers in another order.
const fixture = (name) => JSON.parse(readFileSync(new URL(`../comms-api/fixtures/540/${name}.json`, import.meta.url), "utf8")).response;
const call = async (api, path, { query, body, token = TOKEN } = {}) => {
  const url = new URL(`https://comms.invalid/api/v1.0/${path}`);
  for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, String(v));
  const res = await api.fetchImpl(String(url), { method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const keys = (o) => Object.keys(o).sort();
const comment = (i) => ({ ...fixture("asc").body[0], id: `c${i}`, obj_index: i });

test("fake Comms threads: get_unread, getone and comments/get have 540's keys; comments come newest first", async () => {
  const api = fakeComms({ threads: { [idOf(1)]: threadWith({ comments: [comment(0), comment(1), comment(2)] }) } });
  const unread = await call(api, "threads/get_unread", { query: { workspace_id: WORKSPACE } });
  assert.deepEqual(keys(unread.body), keys(fixture("unread-before").body));
  assert.deepEqual(keys(unread.body.data[0]), keys(fixture("unread-before").body.data[0]));
  assert.deepEqual(unread.body.data.map((r) => [r.thread_id, r.obj_index]), [[idOf(1), -1]]);
  const thread = await call(api, "threads/getone", { query: { id: idOf(1) } });
  assert.deepEqual(keys(thread.body), keys(fixture("thread").body));
  assert.equal(thread.body.last_obj_index, 2);
  const page = await call(api, "comments/get", { query: { thread_id: idOf(1), order_by: "ASC", from_obj_index: 1, limit: 30 } });
  assert.deepEqual(page.body.map((c) => c.obj_index), [2, 1], "ASC asked, answered newest first as 540 recorded");
  assert.deepEqual(keys(page.body[0]), keys(fixture("asc").body[0]));
});

test("fake Comms threads: a mark below the end keeps the thread listed after it, at the end takes it off (540 T5)", async () => {
  const api = fakeComms({ threads: { [idOf(1)]: threadWith({ comments: [comment(0), comment(1), comment(2)] }) } });
  const listed = async () => (await call(api, "threads/get_unread", { query: { workspace_id: WORKSPACE } })).body.data.map((r) => r.obj_index);
  assert.deepEqual((await call(api, "threads/mark_read", { body: { thread_id: idOf(1), obj_index: 0 } })).body, fixture("mark_read").body);
  assert.deepEqual(await listed(), [fixture("unread-after-mark_read").body.data[0].obj_index]);
  await call(api, "threads/mark_read", { body: { thread_id: idOf(1), obj_index: 2 } });
  assert.deepEqual(await listed(), []);
});

test("fake Comms threads: a mark with no thread_id is 400 error_code 19; another workspace 403; a gone thread 404 on every route", async () => {
  const api = fakeComms({ threads: { [idOf(1)]: { ...threadWith(), gone: true } } });
  const bad = await call(api, "threads/mark_read", { body: { id: idOf(1), obj_index: -1 } });
  assert.deepEqual([bad.status, bad.body.error_code], [400, 19]);
  assert.equal((await call(api, "threads/get_unread", { query: { workspace_id: WORKSPACE + 1 } })).status, 403);
  assert.equal((await call(api, "threads/get_unread", { query: { workspace_id: WORKSPACE } })).body.data.length, 1, "still listed");
  for (const [path, opts] of [["threads/getone", { query: { id: idOf(1) } }], ["comments/get", { query: { thread_id: idOf(1), order_by: "ASC", limit: 30 } }], ["threads/mark_read", { body: { thread_id: idOf(1), obj_index: 0 } }], ["comments/add", { body: { thread_id: idOf(1), id: "c9", content: "x", recipients: [], groups: [] } }]]) {
    assert.equal((await call(api, path, opts)).status, 404, path);
  }
});
