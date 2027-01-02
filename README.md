# openclaw-todoist-comms

The Todoist Comms channel plugin for [OpenCLAW](https://openclaw.ai). It lets an OpenCLAW agent act as a bot account in Todoist Comms: it answers direct messages, through a durable queue, with loop guards that stop it from talking to another bot forever.

Forked from [openclaw-twist](https://github.com/sanctuarycomputer/openclaw-twist), Sanctuary Computer's Twist channel plugin, whose queue, loop guards and tests it keeps. Built for Sanctuary Computer's Stacksbot assistant.

> **Status: 0.1.0.** Direct messages between the bot and the people in `allowFrom`, or anybody in the workspace when the DMs are open, over the Comms API. Channel threads are read only when `groupPolicy` is `open` or `allowlist` (absent means `disabled`): a mention there reaches the agent, but its answer is not posted until comms-plugin-576. Group DMs are not read: they come with milestone 2.

## What it does

- **Direct messages.** A conversation is read only when Comms says it is private, has no title and holds exactly the bot and one other person. Every message there from someone the bot answers (`dmPolicy` and `allowFrom`, below) is queued and answered, one turn per conversation at a time and at most three at once. The session is kept per DM.
- **Peers.** OpenCLAW knows a conversation by its Comms id as 32 lowercase hex characters (`conv:<peer>`), because it lowercases ids; the base58 ids the API uses are turned into that form and back at the edge.
- **One post per message.** Every post carries an id the plugin made, so a retried request can't post twice, and it counts only when Comms answers with that id. An answer goes to the DM it answers. Any other post (an alert, a tool send, a cron delivery) goes only to a DM the bot already has in `workspaceId` with someone `allowFrom` lists by id; the plugin never starts a conversation.
- **What can't be read is said.** When Comms skips messages, or stops sending them, the DM is reported to `defaultTo` and nowhere else, if it is with someone the bot answers. The DM of a bot it doesn't answer is only logged.
- **Reactions as status.** ⏳ when a message is durably queued (acknowledged, not yet answered), ✅ when it is answered, ❌ only when it has finally failed after its retries. The ⏳ stays through the retries and is cleared only by a final outcome. A message with no text and no file gets no ⏳: it is skipped as `empty`, so nothing shows it as answered.
- **Messages that are only files.** A message with no text and at least one file attached reaches the agent as a fixed note saying it has no text and how many files it has; the files themselves, their names and links don't reach it.
- **A durable queue.** A producer polls for new messages and enqueues each one by id (idempotent); a consumer claims, answers and records a terminal state for every item (`done`, `skipped:<reason>`, `failed`). Every state change is written with a tmp file, fsync and rename, and a claim is written before its turn runs. A failed turn retries at 30s, 2m, 10m, 1h, 1h; a turn that delivered nothing counts as a failure. OpenCLAW refuses a message id whose turn it has ended, so each try after such a turn goes under a new one, `<message id>-retry-<n>`; before it, the plugin looks for a post of the bot's made while the last try ran (the agent can post with a script), and if there is one the message counts as answered. After the last attempt the item fails loudly: ❌, a reply telling the sender, and an alert. On boot, an item left `processing` by a crash is marked done when the bot has replied in that DM since it was claimed, and is requeued otherwise; alerts, apologies and tool posts don't count as a reply.
- **Loop guards** (below).

The channel polls from inside the gateway (`gateway.startAccount`); there is no separate service and no webhook.

## Loop guards

A reply that triggers a reply never stops on its own. Three guards, cheapest first:

1. **Bot senders.** A sender Comms flags as a bot, or listed in `botUserIds`, is never answered (unless `allowBots` is true). A failed lookup keeps the last good set and treats unknown senders as people (the email rule, below, doesn't let them in). Comms flags no account as a bot today, so list the others in `botUserIds`.
2. **Mute list**: `$OPENCLAW_STATE_DIR/comms-muted.json` (contract comms-channel 1.0 §8), shared with Stacksbot. An entry mutes its conversation while `until` is null or in the future; muted messages are dropped before they are queued. The file is re-read within seconds of a change. Peers listed in `neverMute` are never muted: a mute there is ignored with a warning. There is no built-in list.
3. **Loop breaker.** Turns are counted per conversation over a rolling window. The turn that takes a peer past `loopBreaker.maxTurns` (default 40) within `windowMinutes` (default 30) is not dispatched; the peer is written to the mute file for `muteHours` (default 6), `by: "comms-loop-breaker"`, and one Critical goes to `criticalTo` (or `defaultTo` when that is unset) saying where, how fast, until when, and how to undo it (`node scripts/twist-mute.mjs unmute <id> --channel comms` in the stacksbot repo, or edit `comms-muted.json`). A `neverMute` peer that trips is alerted, never muted.

Each trip also appends one wake for Stacksbot's Urgent runner to `$OPENCLAW_STATE_DIR/urgent/wakes-YYYY-MM-DD.jsonl` (contract comms-channel 1.1 §9, urgent 1.3): `source: "floor"`, `signal: 8`, subject `comms:conv:<peer>`, `facts.by: "comms-loop-breaker"`, and a `mute-conversation` lever with `{ channel: "comms", conversation }` when the trip wrote the mute, else `propose`. When the Critical posted as a DM, the wake names it (`dm_posted: true`, `dm_service: "comms"`, `anchors: { comms: <message id> }`), so the runner adopts that DM instead of sending the owner a second one in Comms; otherwise `dm_posted` is `false`. Each successful bot lookup replaces `urgent/bots-comms.json` (`{ at, ids }`).

A retry, a dead letter, the storage, backlog and hung-turn alerts and a loop-breaker trip each write a `STACKSBOT_FAILURE` line to the gateway's stdout (contract failure-line 1.5; comms-channel 1.1 §11), with the sources `comms-inbox-retry`, `-dead-letter`, `-storage`, `-backlog`, `-hung-turn` and `-loop-breaker`; retries are rate-limited (one per cause a minute). A message held for an hour because Comms can't say who sent it writes a `-backlog` line too, with the cause of the failed lookup and no alert. No line holds message text, a person's name, a message or conversation id, or a token. Alerts to the ops target still go out.

## Configuration

`channels.todoist-comms` in the OpenCLAW config (contract comms-channel 1.0 §3; see `openclaw.comms.example.json5`):

| Key | Type | Notes |
|---|---|---|
| `enabled` | boolean | Only `false` turns the channel off |
| `token` / `tokenFile` | string | The bot account's API token. Prefer `TODOIST_API_TOKEN` or `tokenFile`; never commit it. |
| `workspaceId` | integer or non-empty string | `COMMS_WORKSPACE_ID` |
| `botUserId` | integer or non-empty string | The bot's own user id, so it skips its own messages. `COMMS_BOT_USER_ID` |
| `botUserIds` | array of ids | Other bot accounts, never answered |
| `pollIntervalMs` | integer, 2000-600000 | Default 15000. `COMMS_POLL_INTERVAL_MS` |
| `dmPolicy` | `pairing`, `allowlist`, `open`, `disabled` | `disabled` answers nobody. `open` with `"*"` in `allowFrom` answers anybody in the workspace but bots. Anything else answers only the people in `allowFrom` |
| `allowFrom` | array of ids | Who is answered, and whose DM may be posted to unasked. An entry that is just `"*"` means anybody is answered with `dmPolicy: "open"`, and nobody with any other; in channel threads it gives everybody text commands, whatever `dmPolicy` is. It never lets a post out, so list the person of `defaultTo` and `criticalTo` beside it |
| `groupPolicy` | `open`, `allowlist`, `disabled` | Channel threads. Absent means `disabled`: no comment is read and the threads are marked read at their end. `allowlist` answers only the people in `groupAllowFrom`. Replies come with comms-plugin-576 |
| `groupAllowFrom`, `groups` | array of ids; `{ "<channel peer>" or "*": { "requireMention": false } }` | Who is answered in threads under `allowlist`; the channels (32-hex peer, or `*` for all) whose threads need no @mention of the bot |
| `allowEmailDomains` | array of strings | Answer only people whose workspace email is at one of these domains, exactly, and those listed by id in `allowFrom`, or in threads in either `allowFrom` or `groupAllowFrom`. A guest (`user_type` `GUEST`) is never answered, whatever their email and even when listed, and somebody at those domains whose user type Comms doesn't give is not let in by it. The key alone decides: while it is set, `open` and `"*"` let nobody else in, and under any other policy but `disabled` everybody at those domains is let in, though no list names them. So setting it opens the bot to those domains at once. Somebody Comms can't tell us of yet waits, unread, until it can; once a message has waited an hour, one failure line is written per outage. A lookup that hangs is waited for 5 seconds, so it doesn't hold up the people listed by id. The note that a message was given up after its retries goes only to somebody let in, in a thread as in a DM (contract comms-channel 1.5 §3) |
| `allowEmailDomainsDmOnly` | boolean | `true` leaves channel threads to `groupPolicy` alone |
| `mentionPatterns` | | Kept from openclaw-twist; unused |
| `defaultTo` | string, `conv:<peer>` | Where proactive posts go. `COMMS_DEFAULT_TO` |
| `criticalTo` | string, `conv:<peer>` | Where loop-breaker Criticals go; unset means `defaultTo` |
| `neverMute` | array of `conv:<32 lowercase hex>` | Peers that are never muted; no default |
| `allowBots` | boolean | Answer flagged bots |
| `loopBreaker` | `{ enabled, maxTurns, windowMinutes, muteHours }` | |

An unknown key is refused. The host treats the channel as configured when `TODOIST_API_TOKEN` and `COMMS_WORKSPACE_ID` are both set.

Outbound targets are `conv:<peer>` or `dm:<peer>`, optionally prefixed `todoist-comms:`, where `<peer>` is 32 lowercase hex characters. Anything else is refused.

## State files

The first three are in `$OPENCLAW_STATE_DIR/comms-state/`, or in the plugin's own `.state/` when that variable is unset or empty. Any other value must be an absolute path: with a relative or blank one (`~/…` counts as relative) the channel does not start, and a message-tool send is refused, each with an error that names the value. openclaw runs the plugin from a copy it makes anew at each boot, so nothing is kept beside the code there.

- `cursors.json`: per-conversation fetch cursors, a refetch bound only.
- `own-posts.json`: the ids of the bot's posts that were not replies, kept 7 days, so a restart can tell a reply from an alert. After a message-tool send it holds that post's id.
- `queue.json`: the durable queue, the record of what was seen and its outcome. A corrupt file is quarantined and the queue starts empty. Finished rows are kept 30 days, then only their ids.
- `$OPENCLAW_STATE_DIR/comms-muted.json`: the mute list.
- `$OPENCLAW_STATE_DIR/urgent/wakes-YYYY-MM-DD.jsonl` and `urgent/bots-comms.json`: for Stacksbot's Urgent runner.

A `cursors.json` or `queue.json` that is there but can't be read (its permissions, or a folder of that name) stops the channel from starting, with the file system's error; it is never taken for an empty one. An `own-posts.json` that can't be read is logged, and after that restart no post counts as a reply.

After an unclean stop OpenCLAW checks the agent's database while the channel is already polling. A message kept in the queue then waits inside its first turn until the agent is up, for about 6 minutes at most, and spends no retry.

A message OpenCLAW had taken but not claimed when it stops is asked again after the stop. To tell, the plugin holds a turn that ended with no reply and no claim for up to a minute, so its ✅ comes that much later.

The contract fixtures this plugin is tested against are vendored under `test/fixtures/contract/`.

## Requirements and install

- OpenCLAW 2026.10.35 or later; Node 20 or later (CI runs Node 24). Going back to OpenCLAW 2026.9.6 needs the plugin pinned back too: its import of `createChannelInboundEnvelopeBuilderAsync` fails to load there.
- From a local checkout: `openclaw plugins install --link .`, then add `plugins.entries["todoist-comms"]` and the channel section (see the example file).

## Development

```bash
node --test
```

The tests use only Node's built-in runner and have no dependencies. CI (`.github/workflows/test.yml`) runs them on every pull request and push to `main`, on Node 24, with read-only permissions and no secrets. No test reaches the network: each one imports `test/no-network.js`, which fails it if it tries. The OpenCLAW SDK isn't installed for them; `test/sdk-stubs.js` stands in for it.

`test/sdk-exports.test.js` checks that every `openclaw/plugin-sdk` name the plugin imports is exported by OpenCLAW 2026.10.35 and 2026.12.6, against `test/fixtures/plugin-sdk-exports.json`. An import from a subpath the fixture doesn't cover fails it until the fixture is rebuilt from the npm packages. The builder is in stacksbot: `docs/devteam/project/tickets/comms-plugin-516-plugin-sdk-imports/build-sdk-exports.mjs`.

`docs/` holds openclaw-twist's design and plan for the queue, kept as history.

## License

MIT. See [LICENSE](LICENSE).
