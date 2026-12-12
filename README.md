# openclaw-todoist-comms

The Todoist Comms channel plugin for [OpenCLAW](https://openclaw.ai). It lets an OpenCLAW agent act as a bot account in Todoist Comms: it answers direct messages, through a durable queue, with loop guards that stop it from talking to another bot forever.

Forked from [openclaw-twist](https://github.com/sanctuarycomputer/openclaw-twist), Sanctuary Computer's Twist channel plugin, whose queue, loop guards and tests it keeps. Built for Sanctuary Computer's Stacksbot assistant.

> **Status: 0.1.0-dev.** The plugin's identity, config, state and contract files are Todoist Comms'. Its transport is still openclaw-twist's: until 0.1.0 it talks to the Twist API, and peers are Twist ids (`conv:<digits>`). 0.1.0 moves the transport to the Comms API and peers to 32-hex ids. Nothing should run this version against a live workspace.

## What it does

- **Direct messages.** Every message in a 1:1 DM with the bot is queued and answered, one turn per conversation at a time and at most three at once. The session is kept per DM.
- **Reactions as status.** ⏳ when a message is durably queued (acknowledged, not yet answered), ✅ when it is answered, ❌ only when it has finally failed after its retries. The ⏳ stays through the retries and is cleared only by a final outcome.
- **A durable queue.** A producer polls for new messages and enqueues each one by id (idempotent); a consumer claims, answers and records a terminal state for every item (`done`, `skipped:<reason>`, `failed`). Every state change is written with a tmp file, fsync and rename, and a claim is written before its turn runs. A failed turn retries at 30s, 2m, 10m, 1h, 1h; a turn that delivered nothing counts as a failure. After the last attempt the item fails loudly: ❌, a reply telling the sender, and an alert. On boot, items left `processing` by a crash are probed and either marked done or requeued.
- **Loop guards** (below).

The channel polls from inside the gateway (`gateway.startAccount`); there is no separate service and no webhook.

## Loop guards

A reply that triggers a reply never stops on its own. Three guards, cheapest first:

1. **Bot senders.** A sender the user lookup flags as a bot is never answered (unless `allowBots` is true). A failed lookup keeps the last good set and treats unknown senders as people.
2. **Mute list**: `$OPENCLAW_STATE_DIR/comms-muted.json` (contract comms-channel 1.0 §8), shared with Stacksbot. An entry mutes its conversation while `until` is null or in the future; muted messages are dropped before they are queued. The file is re-read within seconds of a change. Peers listed in `neverMute` are never muted: a mute there is ignored with a warning. There is no built-in list.
3. **Loop breaker.** Turns are counted per conversation over a rolling window. The turn that takes a peer past `loopBreaker.maxTurns` (default 40) within `windowMinutes` (default 30) is not dispatched; the peer is written to the mute file for `muteHours` (default 6), `by: "comms-loop-breaker"`, and one Critical goes to `criticalTo` (or `defaultTo` when that is unset) saying where, how fast, until when, and how to undo it (`node scripts/twist-mute.mjs unmute <id> --channel comms` in the stacksbot repo, or edit `comms-muted.json`). A `neverMute` peer that trips is alerted, never muted.

Each trip also appends one wake for Stacksbot's Urgent runner to `$OPENCLAW_STATE_DIR/urgent/wakes-YYYY-MM-DD.jsonl` (contract comms-channel 1.0 §9, urgent 1.2): `source: "floor"`, `signal: 8`, subject `comms:conv:<peer>`, `dm_posted: false`, `facts.by: "comms-loop-breaker"`, and a `mute-conversation` lever with `{ channel: "comms", conversation }` when the trip wrote the mute, else `propose`. Each successful bot lookup replaces `urgent/bots-comms.json` (`{ at, ids }`).

This version writes no `STACKSBOT_FAILURE` lines (contract §11): the emitter is kept, with no sink. Alerts to the ops target still go out.

## Configuration

`channels.todoist-comms` in the OpenCLAW config (contract comms-channel 1.0 §3; see `openclaw.comms.example.json5`):

| Key | Type | Notes |
|---|---|---|
| `enabled` | boolean | |
| `token` / `tokenFile` | string | The bot account's API token. Prefer `TODOIST_API_TOKEN` or `tokenFile`; never commit it. |
| `workspaceId` | integer or non-empty string | `COMMS_WORKSPACE_ID` |
| `botUserId` | integer or non-empty string | The bot's own user id, so it skips its own messages. `COMMS_BOT_USER_ID` |
| `botUserIds` | array of ids | Other bot accounts. Accepted; read from 0.1.0. |
| `pollIntervalMs` | integer, 2000-600000 | Default 15000. `COMMS_POLL_INTERVAL_MS` |
| `dmPolicy` | `pairing`, `allowlist`, `open`, `disabled` | `open` needs `allowFrom: ["*"]` |
| `allowFrom`, `groupAllowFrom` | array of ids | |
| `groupPolicy`, `groups`, `mentionPatterns` | | Kept from openclaw-twist; group handling stays the Twist transport's until 0.1.0 |
| `defaultTo` | string, `conv:<peer>` | Where proactive posts go. `COMMS_DEFAULT_TO` |
| `criticalTo` | string, `conv:<peer>` | Where loop-breaker Criticals go; unset means `defaultTo` |
| `neverMute` | array of `conv:<32 lowercase hex>` | Peers that are never muted; no default |
| `allowBots` | boolean | Answer flagged bots |
| `loopBreaker` | `{ enabled, maxTurns, windowMinutes, muteHours }` | |

An unknown key is refused. The host treats the channel as configured when `TODOIST_API_TOKEN` and `COMMS_WORKSPACE_ID` are both set.

Outbound targets are `conv:<peer>`, optionally prefixed `todoist-comms:`.

## State files

- `.state/cursors.json`: per-conversation fetch cursors, a refetch bound only.
- `.state/queue.json`: the durable queue, the record of what was seen and its outcome. A corrupt file is quarantined and the queue starts empty.
- `$OPENCLAW_STATE_DIR/comms-muted.json`: the mute list.
- `$OPENCLAW_STATE_DIR/urgent/wakes-YYYY-MM-DD.jsonl` and `urgent/bots-comms.json`: for Stacksbot's Urgent runner.

The contract fixtures this plugin is tested against are vendored under `test/fixtures/contract/`.

## Requirements and install

- OpenCLAW 2026.6.6 or later; Node 20 or later (CI runs Node 24).
- From a local checkout: `openclaw plugins install --link .`, then add `plugins.entries["todoist-comms"]` and the channel section (see the example file).

## Development

```bash
node --test
```

The tests use only Node's built-in runner and have no dependencies. CI (`.github/workflows/test.yml`) runs them on every pull request and push to `main`, on Node 24, with read-only permissions and no secrets. Files that import the OpenCLAW SDK cannot load under the test runner; the identity tests check them as text.

`docs/` holds openclaw-twist's design and plan for the queue, kept as history.

## License

MIT. See [LICENSE](LICENSE).
