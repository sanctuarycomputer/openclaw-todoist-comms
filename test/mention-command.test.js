// comms-plugin-755: in a channel thread, the bot's mention and then a text command is that command. openclaw answers
// commands from CommandBody, and takes a text for one only when it starts with "/". The openclaw modules are stubs
// (sdk-stubs.js); that a real gateway then answers the command is shown in stacksbot, by the ticket's tools/gateway.sh.
import "./no-network.js";
import test from "node:test";
import assert from "node:assert/strict";
import { commandAfterMention } from "../src/routing.js";
import { routing, session, skip, stubSdk } from "./sdk-stubs.js";

const BOT = 1000001;
const PEER = "01a26df1bf15742eb486521d76ee92f7";
const ME = `[Stacksbot](comms-mention://${BOT})`;
const ALICE = "[Alice](comms-mention://1000005)";

const loaded = stubSdk();
const inbound = loaded && (await import("../src/inbound.js"));
const runtimeStore = loaded && (await import("../src/runtime.js"));

/** The body fields openclaw is handed for one admitted message. */
async function bodies(text, { commandAuthorized = true, where = "thread" } = {}) {
  let ctx;
  runtimeStore.setCommsRuntime({
    channel: {
      reply: { finalizeInboundContext: (c) => c, dispatchReplyWithBufferedBlockDispatcher() {} },
      inbound: { dispatchReply: (p) => { ctx = p.ctxPayload; } },
      routing,
      session,
    },
  });
  const place = where === "thread"
    ? { kind: "thread", threadId: PEER, threadTitle: "Plans", channelName: "general", peerId: `thread:${PEER}`, peerKind: "group", isGroup: true }
    : { kind: "dm", peerId: `dm:${PEER}`, peerKind: "direct", isGroup: false };
  await inbound.handleCommsInbound({
    message: { ...place, conversationId: PEER, messageId: "cm0", senderId: 1000003, senderName: "User B", text },
    account: { accountId: "default", botUserId: BOT },
    cfg: { session: {} },
    runtime: { log() {}, error() {} },
    reply: async () => ({ messageId: "m" }),
    verdict: { admit: true, admission: "dispatch", commandAuthorized },
  });
  const { CommandBody, RawBody, BodyForAgent, CommandAuthorized } = ctx;
  return { CommandBody, RawBody, BodyForAgent, CommandAuthorized };
}

test("755: in a thread, the bot's mention and then a command is that command, for a sender allowed commands", { skip }, async () => {
  const got = await bodies(`${ME} /status`);
  assert.equal(got.CommandBody, "/status");
  assert.equal(got.CommandAuthorized, true);
  // What the model would read, and the message as sent, keep the mention.
  assert.equal(got.RawBody, "@Stacksbot /status");
  assert.match(got.BodyForAgent, /New message from User B:\n@Stacksbot \/status$/);
});

test("755: a sender not allowed commands has their message read as text, as before", { skip }, async () => {
  const got = await bodies(`${ME} /status`, { commandAuthorized: false });
  assert.equal(got.CommandBody, "@Stacksbot /status");
  assert.equal(got.CommandAuthorized, false);
});

test("755: in a thread, any other text is handed over whole", { skip }, async () => {
  for (const [text, whole] of [[`${ALICE} /status`, "@Alice /status"], [`${ME} please run /status`, "@Stacksbot please run /status"], [`${ME} hello`, "@Stacksbot hello"], ["/status", "/status"]])
    assert.equal((await bodies(text)).CommandBody, whole, text);
});

test("755: a DM's command body is its text, a mention in it included", { skip }, async () => {
  assert.equal((await bodies("/status", { where: "dm" })).CommandBody, "/status");
  assert.equal((await bodies(`${ME} /status`, { where: "dm" })).CommandBody, "@Stacksbot /status");
});

test("755: commandAfterMention finds the command, with its arguments", () => {
  for (const [text, command] of [
    [`${ME} /status`, "/status"],
    [`  ${ME}\u00a0  /status \n`, "/status"],
    [`${ME}/status`, "/status"],
    [`${ME} /Think high`, "/Think high"],
    [`[Stacks \\[bot\\]](comms-mention://${BOT}) /new`, "/new"],
    [`${ME} /btw ask ${ALICE}\nand wait`, "/btw ask @Alice\nand wait"],
  ]) assert.equal(commandAfterMention(text, BOT), command, text);
  assert.equal(commandAfterMention(`${ME} /status`, String(BOT)), "/status", "the id as text, as config holds it");
});

test("755: commandAfterMention takes nothing else for a command", () => {
  for (const [what, text] of [
    ["somebody else's mention", `${ALICE} /status`],
    ["an id that only starts as the bot's", `[Stacksbot](comms-mention://${BOT}1) /status`],
    ["somebody else's mention between", `${ME} ${ALICE} /status`],
    ["somebody else's mention first", `${ALICE} ${ME} /status`],
    ["somebody else's command, which names the bot", `${ALICE} /btw ask ${ME}`],
    ["the same id with more digits, in a message that names the bot too", `[Stacksbot](comms-mention://${BOT}1) /btw ask ${ME}`],
    ["a group's mention", `[Team](comms-group-mention://${BOT}) /status`],
    ["a group's mention, in a message that names the bot too", `[Team](comms-group-mention://${BOT}) /btw ask ${ME}`],
    ["markup Comms doesn't write, in a message that names the bot too", `[Stacksbot](COMMS-MENTION://${BOT}) /btw ask ${ME}`],
    ["the bot's name with no markup", "@Stacksbot /status"],
    ["words between", `${ME} please run /status`],
    ["words before", `hi ${ME} /status`],
    ["a quote", `> ${ME} /status`],
    ["an escaped mention", `\\${ME} /status`],
    ["a line break between, which openclaw's session reset doesn't read past", `${ME}\n/new`],
    ["a line break between, as Windows writes it", `${ME}\r\n/new`],
    ["a lone carriage return between", `${ME}\r/new`],
    ["a line break in the mention's name, in a message that names the bot again", `[Stacks\nbot](comms-mention://${BOT}) /btw ask ${ME}`],
    ["code that starts in the mention", `[Stacks\`bot](comms-mention://${BOT}) /status\``],
    ["markup Comms doesn't write", `[Stacksbot](COMMS-MENTION://${BOT}) /status`],
    ["a mention in code", `\`${ME}\` /status`],
    ["a command in code", `${ME} \`/status\``],
    ["a slash and no name", `${ME} / status`],
    ["two slashes", `${ME} //status`],
    ["no mention", "/status"],
    ["a mention alone", ME],
    ["no text", ""],
    ["not text", undefined],
  ]) assert.equal(commandAfterMention(text, BOT), null, what);
  assert.equal(commandAfterMention(`${ME} /status`, undefined), null, "no bot id");
});
