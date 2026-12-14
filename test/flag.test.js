// The channel's on/off switch, channels.todoist-comms.enabled: only false turns it off (contract comms-channel 1.0 §3).
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { channelEnabled } from "../src/flag.js";
import { skip, stubSdk } from "./sdk-stubs.js";

// Off is written one way, so a typo or a missing key can't turn the channel off unseen.
const CASES = [[undefined, true], [null, true], [{}, true], [{ enabled: true }, true], [{ enabled: null }, true], [{ enabled: undefined }, true], [{ enabled: "false" }, true], [{ enabled: 0 }, true], [{ enabled: false }, false]];

test("flag: only enabled: false turns the channel off", () => {
  for (const [section, on] of CASES) assert.equal(channelEnabled(section), on, JSON.stringify(section));
});

test("flag: the account's enabled and the plugin's config.isEnabled follow the config", { skip }, async () => {
  stubSdk();
  const { commsPlugin } = await import("../src/channel.js");
  const { resolveCommsAccount } = await import("../src/config.js");
  const { isEnabled } = commsPlugin.base.config;
  for (const [section, on] of CASES) {
    const account = resolveCommsAccount({ channels: { "todoist-comms": section } });
    assert.deepEqual([account.enabled, isEnabled(account)], [on, on], JSON.stringify(section));
  }
  assert.equal(resolveCommsAccount({}).enabled, true);
});
