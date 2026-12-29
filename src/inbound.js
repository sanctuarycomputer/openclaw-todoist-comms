// Inbound handler: takes a normalized Comms message, runs OpenCLAW's ingress
// gate (DM policy / group mention), routes it to a session, dispatches an agent
// turn, and delivers the reply back to Comms. Mirrors the bundled IRC channel's
// handleIrcInbound, adapted for Comms' poll model.
import {
  createChannelIngressResolver,
  defineStableChannelIngressIdentity,
} from "openclaw/plugin-sdk/channel-ingress-runtime";
import { createChannelInboundEnvelopeBuilderAsync } from "openclaw/plugin-sdk/channel-inbound";
import { getCommsRuntime } from "./runtime.js";
import { groupPolicyOf, resolveRequireMention } from "./config.js";
import { contentMentionsBot, cleanCommsMarkup, commandAfterMention, stripIncompleteTurnFallback } from "./routing.js";
import { buildInboundBodies, fileOnlyBody } from "./agent-body.js";
import { allowEntry, gateSection } from "./dms.js";

const CHANNEL_ID = "todoist-comms";

// Entries are read as the plugin's own gate reads them (dms.js allowEntry), so both name the same person for an entry;
// a bare "*" is openclaw's wildcard (isWildcardEntry), which the plugin's gate takes only with dmPolicy "open".
export const commsIngressIdentity = defineStableChannelIngressIdentity({
  key: "todoist-comms-id",
  normalizeEntry: (v) => {
    const e = allowEntry(v);
    return e && e !== "*" ? e : null;
  },
  normalizeSubject: (v) => String(v ?? "").trim(),
  isWildcardEntry: (e) => String(e ?? "").trim() === "*",
  sensitivity: "pii",
});

/**
 * Runs OpenCLAW's ingress gate (DM policy / group mention / command auth) for
 * a normalized Comms message, without side effects beyond the resolver's own
 * reads. Self-contained given ({message, account, cfg}) so it can be invoked
 * ahead of dispatch (e.g. to record a denial) or inline within
 * handleCommsInbound.
 *
 * @param {object} p
 * @param {object} p.message normalized: {messageId,kind,conversationId,threadId,groupId,peerKind,peerId,isGroup,senderId,senderName,text,attachmentCount,timestamp,directMention}
 * @param {object} p.account resolved Comms account
 * @param {object} p.cfg     live OpenCLAW config
 * @param {object|null} [p.person] who Comms says the sender is (bot-senders.js person), for the email rule; none lets nobody in by it
 * @returns {Promise<{admit: boolean, admission: string, commandAuthorized: boolean}>}
 */
export async function admissionVerdict({ message, account: given, cfg, person }) {
  const account = { ...given, config: gateSection(given.config, { isGroup: message.isGroup, senderId: message.senderId, person }) };
  const core = getCommsRuntime();
  const rawBody = cleanCommsMarkup((message.text ?? "").trim());

  const dmPolicy = account.config.dmPolicy ?? "open";
  const groupPolicy = groupPolicyOf(account); // absent is "disabled" (contract comms-channel 1.1 §3)
  const allowTextCommands =
    core.channel?.commands?.shouldHandleTextCommands?.({ cfg, surface: CHANNEL_ID }) ?? false;
  const hasControlCommand = core.channel?.text?.hasControlCommand?.(rawBody, cfg) ?? false;

  // The raw text, as the producer and the consumer read it: the cleaned one has no markup left, or markup the cleaning made.
  const wasMentioned = Boolean(message.directMention) || contentMentionsBot(message.text, account.botUserId);
  const requireMention = message.isGroup ? resolveRequireMention(account, message.groupId) : false;

  const access = await createChannelIngressResolver({
    channelId: CHANNEL_ID,
    accountId: account.accountId,
    identity: commsIngressIdentity,
    cfg,
    readStoreAllowFrom: async () => [],
  }).message({
    subject: { stableId: String(message.senderId) },
    conversation: { kind: message.isGroup ? "group" : "direct", id: message.peerId },
    route: [],
    mentionFacts: message.isGroup
      ? { canDetectMention: true, wasMentioned, hasAnyMention: wasMentioned }
      : undefined,
    dmPolicy,
    groupPolicy,
    policy: {
      groupAllowFromFallbackToAllowFrom: false,
      activation: { requireMention: message.isGroup && requireMention, allowTextCommands },
    },
    allowFrom: account.config.allowFrom,
    groupAllowFrom: account.config.groupAllowFrom,
    command: { allowTextCommands, hasControlCommand },
  });

  return {
    admit: access.ingress.admission === "dispatch",
    admission: access.ingress.admission,
    commandAuthorized: access.commandAccess?.authorized ?? false,
  };
}

/**
 * @param {object} p
 * @param {object} p.message normalized: {messageId,kind,conversationId,threadId,groupId,peerKind,peerId,isGroup,senderId,senderName,text,attachmentCount,timestamp,directMention}, and optional turnId: the id openclaw is given in place of messageId when the message is asked again
 * @param {object} p.account resolved Comms account
 * @param {object} p.cfg     live OpenCLAW config
 * @param {object} p.runtime logger-backed runtime
 * @param {(peer: string, text: string) => Promise<{suppressed?: boolean}>} p.reply  posts the answer (posters.js)
 * @param {(u:object)=>void} [p.statusSink]
 * @param {{admit: boolean, admission: string, commandAuthorized: boolean}} [p.verdict] pre-computed admission verdict; when omitted, computed internally
 * @param {(outcome:{delivered?: boolean, suppressed?: string, failed?: boolean})=>void} [p.onDelivery]
 *   Called once per non-empty payload the dispatcher produces, AFTER the deliver decision:
 *   `{delivered:true}` for a real post, `{suppressed:"incomplete-turn"}` for a payload that
 *   was ONLY openclaw's incomplete_turn placeholder (never posted — see
 *   stripIncompleteTurnFallback), `{failed:true}` when the post threw. The caller owns what
 *   that means for the turn: the queue consumer fails-and-retries a turn that delivered
 *   nothing, instead of recording the item answered. See turnDeliveryVerdict.
 * @returns {Promise<{unclaimed: boolean} | undefined>} `unclaimed`: openclaw ended the turn with nothing and never claimed
 *   the message, so if its stop did that, nobody but the plugin has the message (consumer.js)
 */
export async function handleCommsInbound({ message, account, cfg, runtime, reply, statusSink, verdict, onDelivery }) {
  const core = getCommsRuntime();
  // A message with no text but files is answered with the fixed note; one with neither is not dispatched.
  const cleaned = cleanCommsMarkup((message.text ?? "").trim());
  const files = Number.isInteger(message.attachmentCount) && message.attachmentCount > 0 ? message.attachmentCount : 0;
  if (!cleaned && !files) return;
  const rawBody = cleaned || fileOnlyBody(files);
  statusSink?.({ lastInboundAt: message.timestamp });

  if (!verdict) verdict = await admissionVerdict({ message, account, cfg });

  if (!verdict.admit) {
    runtime.log?.(
      `todoist-comms: drop ${message.kind} ${message.peerId} (admission=${verdict.admission})`,
    );
    return;
  }
  const commandAuthorized = verdict.commandAuthorized;
  const wasMentioned = Boolean(message.directMention) || contentMentionsBot(message.text, account.botUserId);

  const route = core.channel.routing.resolveAgentRoute({
    cfg,
    channel: CHANNEL_ID,
    accountId: account.accountId,
    peer: { kind: message.peerKind, id: message.peerId },
  });
  const sessionStorePath = core.channel.session.resolveStorePath(cfg.session?.store, { agentId: route.agentId });
  // Prepared once per message: it reads when the session was last active, so the envelope can say how long ago that was.
  const formatEnvelope = await createChannelInboundEnvelopeBuilderAsync({ cfg, route });
  const buildEnvelope = (input) => ({ storePath: sessionStorePath, body: formatEnvelope(input) });

  const fromLabel = message.senderName || String(message.senderId);
  // Body (envelope) AND BodyForAgent (what the model reads) both carry the context block;
  // RawBody/CommandBody stay bare. openclaw's finalizer falls back to CommandBody for the
  // prompt when BodyForAgent is unset — which is how the transcript silently never reached
  // the model before 0.5.10. See agent-body.js.
  // `@Bot /status` in a thread is that command, for a sender openclaw's gate allows commands from. Anybody else's stays
  // the text it was: openclaw drops a command it refuses without a word, and the model answers a text.
  const command = message.isGroup && commandAuthorized ? commandAfterMention(message.text, account.botUserId) : null;
  const { storePath, bodies } = buildInboundBodies({
    message,
    rawBody,
    command,
    fromLabel,
    timestamp: message.timestamp,
    buildEnvelope,
  });

  const ctxPayload = core.channel.reply.finalizeInboundContext({
    ...bodies,
    From: `todoist-comms:${message.peerId}`,
    To: `todoist-comms:${message.peerId}`,
    SessionKey: route.sessionKey,
    AccountId: route.accountId,
    ChatType: message.isGroup ? "group" : "direct",
    ConversationLabel: message.threadTitle || fromLabel,
    GroupSubject: message.isGroup ? (message.threadTitle || message.channelName || undefined) : undefined,
    SenderName: message.senderName || undefined,
    SenderId: String(message.senderId),
    Provider: CHANNEL_ID,
    Surface: CHANNEL_ID,
    WasMentioned: message.isGroup ? wasMentioned : undefined,
    MessageSid: message.turnId ?? message.messageId, // openclaw refuses an id whose turn it has ended
    Timestamp: message.timestamp,
    OriginatingChannel: CHANNEL_ID,
    OriginatingTo: message.peerId,
    CommandAuthorized: commandAuthorized,
  });

  let claimed = false;
  let said = false;
  const delivered = (outcome) => { said = true; onDelivery?.(outcome); };
  await core.channel.inbound.dispatchReply({
    cfg,
    channel: CHANNEL_ID,
    accountId: account.accountId,
    agentId: route.agentId,
    routeSessionKey: route.sessionKey,
    storePath,
    ctxPayload,
    recordInboundSession: core.channel.session.recordInboundSession,
    // With this, openclaw says when it has claimed the message, and forgets the id of one it had not when its stop cut
    // the turn off. It would also put a message for a busy conversation in its own queue, in memory only, and end the
    // turn with nothing: the throw comes before anything is queued, and the plugin's own ladder asks again.
    turnAdoptionLifecycle: {
      onAdopted: () => { claimed = true; },
      onDeferred: () => { throw new Error("the conversation is busy"); },
    },
    dispatchReplyWithBufferedBlockDispatcher: core.channel.reply.dispatchReplyWithBufferedBlockDispatcher,
    delivery: {
      deliver: async (payload) => {
        const text = typeof payload === "string" ? payload : (payload?.text ?? "");
        if (!text.trim()) return;
        // openclaw's incomplete_turn placeholder is NOT an answer — posting it burns the
        // user's request (the item records `done`) over what is usually a transient flake.
        const { body, hadFallback } = stripIncompleteTurnFallback(text);
        if (hadFallback && !body) {
          // Placeholder-only: nothing to say. Tell the caller, which fails the turn so the
          // consumer's retry ladder takes over instead of recording it answered.
          runtime.log?.(`todoist-comms: suppressed incomplete_turn fallback for ${message.peerId} (not delivered): ${text.slice(0, 120)}`);
          delivered({ suppressed: "incomplete-turn" });
          return;
        }
        if (hadFallback) {
          // Mixed payload (openclaw's `terminalToolPresentation + placeholder` shape): the
          // tool output really happened, so it ships — minus the placeholder. The turn counts
          // as delivered; retrying it would re-post that output.
          runtime.log?.(`todoist-comms: stripped an incomplete_turn placeholder from a mixed payload to ${message.peerId} (delivering the remaining ${body.length} chars, not retrying)`);
        }
        try {
          const res = await reply(message.conversationId, body);
          if (!res?.suppressed) statusSink?.({ lastOutboundAt: Date.now() });
          delivered(res?.suppressed ? { suppressed: "cron-alert" } : { delivered: true });
        } catch (err) {
          // The dispatcher swallows a rejecting deliver (it routes to onError and resolves),
          // so an unrecorded failure here means the turn returns clean, the item records
          // `done`, and the reply is simply GONE. Record it: the caller retries the turn when
          // nothing else in it landed.
          runtime.error?.(`todoist-comms reply delivery to ${message.peerId} failed: ${String(err)}`);
          delivered({ failed: true });
        }
      },
      observeMessageSent: true,
      onError: (err, info) => {
        runtime.error?.(`todoist-comms ${info?.kind ?? "reply"} delivery failed: ${String(err)}`);
      },
    },
    replyPipeline: {},
    replyOptions: {},
    record: {
      onRecordError: (err) => runtime.error?.(`todoist-comms: session meta update failed: ${String(err)}`),
    },
  });
  return { unclaimed: !claimed && !said };
}
