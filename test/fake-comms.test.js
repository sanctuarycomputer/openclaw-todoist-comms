import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createCommsClient } from "../comms-api/client.js";
import { fakeComms, TOKEN, WORKSPACE } from "./fake-comms.js";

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
