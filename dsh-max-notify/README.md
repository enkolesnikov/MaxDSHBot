# dsh-max-notify

[![npm version](https://img.shields.io/npm/v/dsh-max-notify)](https://www.npmjs.com/package/dsh-max-notify)
[![npm downloads](https://img.shields.io/npm/dm/dsh-max-notify)](https://www.npmjs.com/package/dsh-max-notify)
[![CI](https://github.com/enkolesnikov/MaxDSHBot/actions/workflows/ci.yml/badge.svg)](https://github.com/enkolesnikov/MaxDSHBot/actions/workflows/ci.yml)
[![license](https://img.shields.io/github/license/enkolesnikov/MaxDSHBot)](https://github.com/enkolesnikov/MaxDSHBot/blob/main/LICENSE)

DSH (DeepSeek Harness) plugin: forward **the last assistant message of every
agent turn** to **MAX messenger** (max.ru) through a bot — and drive the agent
from MAX ("Пульт"): chat, commands, approvals, questions, live progress and
file deliverables.

Published on npm: https://www.npmjs.com/package/dsh-max-notify

- Zero runtime dependencies (relative imports + `node:` builtins only — required
  for `link:`-installed DSH plugins, which cannot import `@deepseek-ai/*`).
- Reads DSH `session/event` (`assistant/message` + `turn/end`), so exactly one
  MAX message per user-visible turn, not per tool step.
- Ships the Russian Trusted Root CA chain: `platform-api2.max.ru` is not trusted
  by the system store (Node/curl fail verification by default).
- Handles MAX limits: 4000 chars (paragraph-aware chunking), 2 messages/second
  per chat, 429 `Retry-After`, 5xx/network retries.
- Skips subagent child sessions by default; skips `interrupted`/`forked` turn
  endings (restore-time stale closers) by default.
- Never breaks the profile: a bad/missing config only logs a warning and leaves
  the plugin inert.
- Remote control: long-polls `GET /updates` and injects your messages into the
  active session via `sessionController.prompt`; commands `/status`, `/stop`,
  `/sessions`, `/use N`, `/current`, `/help`; inline buttons under answers.
- Approvals and agent questions (`ask_user_question`) are answered from MAX
  buttons or free text: the plugin prepends to the host waterfalls, delegates to
  the Web GUI immediately and races both channels (`Promise.race`).
- Live progress card (edited in place, `typing_on`) and `present` deliverables
  uploaded as MAX attachments.
- Images from the final answer and from tool results: assistant/tool image
  blocks plus images referenced in the visible markdown (local paths relative
  to the session cwd, or http(s) URLs) are uploaded and attached to the MAX
  message; code samples are ignored and files already sent by `present` are not
  duplicated.
- Incoming files: an attachment sent by the allowlisted owner in MAX is
  downloaded into `<session cwd>/max-inbox/` (safe names, per-file and count
  limits) and handed to the agent as a prompt listing the local paths.
- Observability: subagent/job/goal/error notifications, TODO progress, daily
  digest, notification modes (`/mode`, `/mute`, `/unmute`) and quiet hours.
- **Reliability (v0.6)**: durable outbox (failed replies are queued and retried
  with backoff; de-duplicated by turn/event seq), at-least-once long polling
  (marker advances after handling, update ids are persisted), a global rate
  limiter (2 req/s per chat, 30/s overall, critical lane for approvals/errors).
- **Approval hygiene**: unanswered approvals are rejected after
  `approvalTimeoutMs` (120 s by default) instead of hanging; an optional
  «remember for this tool» button stores a TTL-scoped rule for tools listed in
  `approvalRememberTools`; every decision is written to a local audit log.
- **Safe defaults**: remote control is fail-closed — without
  `allowedUserIds`/`allowedChatIds` commands, approvals and polling are disabled
  (notifications still work); `allowUnlistedUsers: true` is the explicit escape.
- **Health & secrets**: `/health`, `/version`, `/ping`, optional heartbeat file,
  token/upload-credential redaction in logs, incoming flood protection.
- **Session control (v0.7)**: `/model` (catalog + `selectModel`), `/rename`,
  `/fork`, `/compact` (via `commands.execute`), `/plan`/`/plan off`, `/search`,
  `/archive`, `/pin`/`/unpin`, `/workspace` (list/select/add), `/approve`
  policy with two-step confirmation, and configurable preset buttons.
- **Plan review in MAX**: a `user-questions` request with
  `intent.kind === 'plan-review'` is rendered as a dedicated card; the complete
  plan is attached as `plan.md` and the agent receives either an approval or
  free-text feedback.
- `/sessions` resolves titles of cold sessions through the projection cache.
- **Webhook transport (v0.9, opt-in)**: `transport: webhook` registers an exact
  route in DSH's `webServer`, verifies `X-Max-Bot-Api-Secret` in constant time,
  persists each update to a durable state queue before answering `200`, processes
  it idempotently (shared dedupe with long polling), and manages the MAX
  subscription (`webhookPublicUrl`, `webhookSecret`, `webhookAutoSubscribe`).
  `tools/webhook.mjs status|subscribe|unsubscribe` manages it manually; if the
  web server/secret/URL is unavailable the plugin falls back to long polling.
- **Cost & budget (v0.8)**: `/budget` (`/cost`) reads the `dsh-cost-meter`
  ledger read-only and reports spend today/month/total plus budget
  spent/remaining/percent; `/status` and the daily digest include cost lines;
  budget alerts (80/100 by default) fire once per period and survive reloads.
  `costMeterFile`, `budgetAlertEnabled`, `budgetAlertThresholds` configure it.

## DSH compatibility

- Supports DSH 0.2.2-rc.1+ (0.2.x), 0.3.0-rc.4+ (0.3.x) and 0.4.0-rc.2+
  (0.4.x); verified on **0.4.0-rc.2**, **0.3.0-rc.4** and **0.2.3-alpha.2**.
  On 0.4 workspace directories come from
  `workspaceRegistry.environments.mainDirectory()`, `/new` passes `workspaceId`
  (not `cwd`), and search uses `sessionController.searchStream` (falling back
  to `search` on 0.2/0.3). On 0.3+ the webhook route declares
  `auth: 'anonymous'` (the handler authenticates the MAX secret).

## MAX API 2026

MAX changed a lot in 2026: `platform-api2.max.ru` plus the Russian Trusted
(Минцифры) CA since 2026-07-19, the token only in the `Authorization` header,
`GET /chats` removed (June 2026), HTTPS-only webhooks without self-signed
certificates (2026-05-25), HTTP 200 responses carrying `success: false` and a
`code` field (November 2026), upload limits with a resumable mode,
`PATCH /me/commands`, the comments API, `description` in `PATCH /chats/{id}`,
`disable_link_preview` on `POST /answers`, 30 rps, the OpenAPI schema and the
official MAX Agent Skill.

Full dated summary with links — in Russian, together with what this plugin
already does and what it intentionally does not use:
[docs/max-api-2026.md](https://github.com/enkolesnikov/MaxDSHBot/blob/main/docs/max-api-2026.md).

What v1.11 changed in the client:

- HTTP 200 with `success: false` is now an error (`MaxApiError` with `code` and
  `message`) instead of a success.
- New client methods `getMessage(messageId)` (`GET /messages/{messageId}`) and
  `getVideo(videoToken)` (`GET /videos/{videoToken}`).
- Uploaded file names are capped at 200 characters with the extension kept.
- `bot_admin_permissions_changed` (webhook-only) is logged as `warn` and exposed
  through health.

## Tech-debt 1.10

- Full P2 closure: index 2018→1711 lines (as of 1.10; 1705 in 1.11.1),
  webhook-runtime/deliver/fs-safe modules, single workspace store, 0700 dirs,
  warn logs, shared test fakes, CDN test.
- 618 tests on Node 20/22/24 (current tree; 515 at 1.10).

## Tech-debt 1.9

- P2 audit 17.11: dedupe, LRU caches, observability, limiter, transport,
  config validation, full dryRun, teardown tests, CI TLS requirement.
- 618 tests on Node 20/22/24 (current tree; 490 at 1.9).

## Tech-debt 1.8

- P1 audit 17.11: webhook byte caps + redaction, deliverable path boundary,
  strict autonomy matching, outbox race, lifecycle/HMR, CI leak guard.
- 618 tests on Node 20/22/24 (current tree; 435 at 1.8).

## Tech-debt 1.7

- `index.js` 2051 → 1870 lines: config/forwarding modules extracted.
- Dead standalone HTML settings page removed (~360 lines).
- State/outbox future-schema guard, fsync, corrupt backups, 0600/0700.
- CI Node 20/22/24 with SHA-pinned actions; 38 transport contract tests, 400
  total at 1.7.

## Audit 1.6: rc.2 and hardening

- DSH 0.2.2-rc.2: routes are registered after `webServer` activation through
  `ctx.inject`, with polling fallback and health diagnostics.
- Allowlist applies to every outbound path; the bot token is limited to
  MAX-owned HTTPS hosts; webhook secrets are 32+ chars; GUI cannot redirect
  STT/TTS endpoints; state/outbox/inbox files are 0600/0700.
- Durable webhook queue before 200, poison dead-letter, in-flight dedupe,
  separate `stopPolling`, deduplicated pending outbox.

## Briefing and status (v1.5)

- `/brief`: compact briefing with running sessions, pending approvals/questions,
  money/budget and the next schedules. The menu has 13 commands.
- `/status`: title ≤30 chars, folder basename, two-decimal money and a
  "сессия всего" label when the session cost exceeds today's spend.

## Compact UX (v1.4)

- 13 core commands in the MAX menu (`/brief` added the 13th in v1.5); `/help` is
  short, `/help all` is complete.
- Final header: `🕒 20:03 · title` (`messageStyle: detailed` restores the old one).
- Quiet defaults: subagent/job/goal/TODO notifications off; final, errors,
  approvals/questions and budget alerts stay on.
- Approval cards hide call IDs; results are one line; GUI answers edit the card
  instead of adding a new one; digest is a four-part briefing.
- Advanced commands are hidden from the menu but still work; see
  [docs/ux.md](https://github.com/enkolesnikov/MaxDSHBot/blob/main/docs/ux.md).

## Autonomous schedules (v1.3)

`/schedules mode N inherit|read-only|auto` attaches a policy to one schedule.
During that schedule's run approvals are answered without a MAX card:
`read-only` allows only read tools and rejects side effects, `auto` allows
everything (two-step confirmation), `inherit` keeps normal approvals. Decisions
are audited (`kind: autonomy`); policies survive reloads and are shown in
`/schedules`. `auto`/`read-only` matching uses the target/involved session and,
for per-run `new` sessions, the title plus a recent delivery receipt.

## Voice, files and live settings (v1.2)

- **TTS**: `voiceTts` + OpenAI-compatible `/audio/speech`; `/say <text>` and
  optional auto-speech for short final answers (`voiceTtsMode: off|short|always`).
  Audio is sent as a separate MAX message; TTS errors never block text.
- **`/diff [--staged] [path]`**: git diff of the session cwd as `diff.patch`.
- **`/send <path>`**: send a file from the session cwd (outside the cwd is
  rejected by default; 25 MiB limit; image/audio/file detected by extension).
- **Live settings**: allowlisted GUI changes apply without a row restart;
  transport/webhook/secrets still require a reload.

## Package layout

Everything below except the two **repo only** rows is included in the npm
tarball (`npm pack`, 55 files).

| File | Role |
|---|---|
| `index.js` | cordis plugin: config wiring, lifecycle, sessions, final dedupe |
| `lib/transport.mjs` | MAX Bot API client over `node:https` with bundled CA and `success:false` envelope errors |
| `lib/bot.mjs` | long polling, command router, MAX menu, update routing |
| `lib/interactions.mjs` | approvals/questions, plan review, MAX↔GUI race |
| `lib/deliver.mjs`, `lib/deliverables.mjs`, `lib/forwarding.mjs` | final-delivery pipeline, `present` files, image forwarding |
| `lib/outbox.mjs`, `lib/limits.mjs`, `lib/lru.mjs` | durable outbox, global limiter, bounded caches |
| `lib/state.mjs`, `lib/health.mjs`, `lib/audit.mjs`, `lib/redact.mjs`, `lib/fs-safe.mjs` | `state.json`, health/heartbeat, JSONL audit, secret redaction, 0600/0700 writes |
| `lib/webhook.mjs`, `lib/webhook-runtime.mjs` | webhook handler + route lifecycle and MAX subscription |
| `lib/progress.mjs`, `lib/cards.mjs`, `lib/format.mjs`, `lib/extract.mjs` | live progress card, message cards, header/body formatting, final-text extraction |
| `lib/cost-meter.mjs`, `lib/policy.mjs`, `lib/observer.mjs` | cost ledger adapter, notification policy/quiet hours, events/digest/budget alerts |
| `lib/tables.mjs`, `lib/images.mjs`, `lib/media.mjs`, `lib/incoming.mjs` | Markdown tables → CSV/MD, outgoing image collection, native incoming images, incoming files |
| `lib/voice.mjs`, `lib/tts.mjs` | optional STT and TTS |
| `lib/settings.mjs`, `lib/settings-validate.mjs` | GUI settings API/overlay and shared validators |
| `lib/config.mjs` | `DEFAULTS` + `normalizeConfig` |
| `lib/autonomy.mjs`, `lib/schedules.mjs` | schedule autonomy policies, `/schedules` helpers |
| `lib/workspace-tools.mjs`, `lib/sessions.mjs`, `lib/session-kind.mjs`, `lib/target.mjs`, `lib/create-session.mjs` | git diff/safe file send, archived-session filtering, top-level filter, target query, `/new` directory resolution |
| `client/client.js` | hand-written settings page bundle (no build step) |
| `certs/ca-chain.pem` | Russian Trusted Sub CA + Root CA (PEM) |
| `cordis.patch.yml` | bundle patch: inserts the `max-notify` row + config |
| `icon.svg`, `locale/*.json`, `package.json` | icon, locale strings, package manifest |
| `tools/pair.mjs` | long-poll `GET /updates` to discover `chat_id` |
| `tools/send-test.mjs` | manual send test |
| `tools/smoke.mjs` | read-only check: `GET /me`, state, outbox |
| `tools/webhook.mjs` | `status` / `subscribe` / `unsubscribe` CLI |
| `README.md`, `CHANGELOG.md`, `LICENSE` | docs and MIT license |
| `install.sh` | **repo only** (not in the npm tarball): `dsh plugin --profile <p> add link:<dir>` |
| `test/*.test.mjs` | **repo only** (not shipped): `node --test`, 618 tests |

## Config

Set in `cordis.patch.yml` (or override the row by id from the profile's own
`cordis.patch.yml`; an override replaces the whole config object):

| Key | Default | Meaning |
|---|---|---|
| `botToken` / `botTokenFile` | env `MAX_BOT_TOKEN` | Bot token, or a file containing it / `MAX_BOT_TOKEN=...` |
| `chatId` / `userId` | env `MAX_CHAT_ID` | Target chat or user id (one of them) |
| `format` | `markdown` | `markdown` \| `html` \| plain |
| `notify` | `true` | Push notifications |
| `disableLinkPreview` | `true` | sent as a **query** param (MAX requirement) |
| `includeHeader` | `true` | `**DSH** · 22:15 · <title>` line |
| `includeTitle` | `true` | Session title via `ctx.get('sessionTitle')`, fallback cwd |
| `includeSessionId` | `false` | Append short session tag |
| `includeSubagents` | `false` | Also forward child agent sessions |
| `allowedUserIds` | env `MAX_ALLOWED_USER_IDS` | **Recipient allowlist**: only send to these MAX user ids; a dialog must belong to one of them |
| `allowedChatIds` | env `MAX_ALLOWED_CHAT_IDS` | Explicit chat allowlist (skips the dialog check) |
| `skipReasons` | `['interrupted','forked']` | Turn endings never forwarded |
| `maxChars` | `3800` | Sanity clamp (API hard limit 4000) |
| `enabled` | `true` | Master switch |
| `dryRun` | `false` | Log instead of sending |
| `requestTimeoutMs` / `maxRetries` / `minIntervalMs` | `15000` / `3` / `600` | Transport tuning |
| `notifyOnStart` | `false` | One-shot "plugin connected" message |
| `polling` / `pollTimeoutSec` | `true` / `25` | Long polling `GET /updates` (one poller per token) |
| `interactive` | `true` | Accept chats/callbacks and commands |
| `approvalChannel` / `questionChannel` | `both` | `both` (MAX+GUI race), `max`, `gui` |
| `buttons` / `webUrl` | `true` / `DSH_WEB_URL` | Quick-action buttons + GUI link |
| `buttonsPresets` | `[]` | Preset buttons under the final reply: `[{label, prompt}]` (up to 4) |
| `progress` / `progressDelayMs` / `progressThrottleMs` / `typing` | `true` / `2500` / `2000` / `true` | Live progress card |
| `deliverables` | `true` | Send `present` files as attachments |
| `forwardImages` / `forwardToolImages` / `maxImages` | `true` / `true` / `4` | Attach images from the final answer and tool results |
| `newSessionDir` | — | Default folder for `/new` (active session cwd when unset) |
| `receiveFiles` / `inboxDir` / `maxIncomingFiles` / `maxIncomingBytes` | `true` / `<cwd>/max-inbox` / `4` / `25 MiB` | Incoming MAX attachments |
| `registerCommands` / `greetOnStart` | `true` / `true` | MAX command menu and Start greeting |
| `stateFile` | `$DSH_HOME/max-notify/state.json` | Polling marker, active session, mode, digest date |
| `messageStyle` | `compact` | Compact or detailed message header |
| `notifySubagents` / `notifyJobs` / `notifyGoals` | `false` | Event notifications (quiet by default) |
| `notifyErrors` / `todoProgress` | `true` / `false` | Agent errors and TODO progress (off by default) |
| `notifyAwaitedJobs` | `false` | Also notify jobs the agent already waited for |
| `quietHours` | — | `{start, end}`: non-critical delivered without push |
| `mode` / `digestEnabled` / `digestTime` | `all` / `false` / `21:00` | Notification mode and daily digest |
| `outboxEnabled` / `outboxMaxItems` / `outboxTtlHours` | `true` / `200` / `48` | Durable queue for undelivered messages |
| `ratePerChatPerSecond` / `rateGlobalPerSecond` | `2` / `30` | Global MAX API rate limiter |
| `approvalTimeoutMs` | `120000` | Reject an unanswered approval after this timeout (`0` = wait forever) |
| `questionTimeoutMs` | falls back to `approvalTimeoutMs` | Expire an unanswered agent question (`0` = no timer; pending is still cleaned on dispose) |
| `approvalRememberTools` / `approvalRememberMs` | `[]` / `3600000` | Tools for which «allow and remember» is offered, and its TTL |
| `allowUnlistedUsers` | `false` | Allow remote control without an allowlist (unsafe) |
| `incomingPerMinute` / `incomingBurst` | `30` / `10` | Incoming flood protection |
| `auditLog` / `auditFile` | `true` / `$DSH_HOME/max-notify/audit.jsonl` | Local audit of approvals/questions/commands |
| `heartbeatFile` | — | JSON health snapshot for external monitoring |
| `costMeterEnabled` / `costMeterFile` | `true` / `$DSH_HOME/storages/cost-meter/ledger.json` | Read-only cost ledger adapter |
| `budgetAlertEnabled` / `budgetAlertThresholds` | `true` / `[80, 100]` | Budget threshold alerts (once per period) |
| `transport` | `polling` | `polling` or `webhook` |
| `webhookPath` / `webhookPublicUrl` | `/max/webhook` / — | Route and public HTTPS URL |
| `webhookSecret` | env `MAX_NOTIFY_WEBHOOK_SECRET` | Required secret header for webhook mode |
| `webhookUpdateTypes` | message_created,… | Subscription update types |
| `webhookAutoSubscribe` / `webhookRemoveOnStop` | `true` / `false` | Automatic subscription management |
| `webhookQueueMax` | `200` | Durable incoming-update queue limit |
| `threads` | `true` | Reply threads for session answers |
| `tableFiles` / `tableMaxFiles` | `true` / `4` | Markdown tables as CSV/MD attachments |
| `nativeIncomingImages` | `true` | Incoming images as native image parts |
| `voiceTranscribe` / `voiceEndpoint` / `voiceApiKey` | `false` / — / env | Optional STT for MAX audio |
| `insecureVoiceEndpoint` | `false` | Allow an `http:` STT endpoint (debug only; the key travels in clear text) |
| `readOnlyNetwork` | `false` | Allow `web_search`/`web_fetch` in read-only schedules |
| `settingsPage` / `settingsFile` | `true` / `$DSH_HOME/max-notify/config.json` | GUI settings overlay |
| `voiceTts` / `voiceTtsMode` | `false` / `short` | Auto TTS mode |
| `voiceTtsEndpoint` / `voiceTtsApiKey` | env `MAX_NOTIFY_TTS_*` | OpenAI-compatible TTS |
| `voiceTtsVoice` / `voiceTtsModel` / `voiceTtsMaxChars` | `alloy` / `gpt-4o-mini-tts` / `600` | Voice/model/limit |
| `fileSendAllowOutside` | `false` | Allow `/send` outside the session cwd |
| `autonomyEnabled` | `true` | Autonomous schedule policies |

## Remote control ("Пульт")

Core 1.2 commands: `/say <text>`, `/diff [--staged] [path]`, `/send <path>`; in 1.4 they are hidden from the compact menu and available via `/help all`.

Write to the bot in MAX — the text becomes the next prompt of the active
session (default: most recent session; `/use N` to switch). Commands:

| Command | Action |
|---|---|
| `/status` | Active session, state, model, folder, last update |
| `/stop` | Cancel the active turn |
| `/sessions` | List sessions (numbered); archived sessions are hidden |
| `/use N` | Switch the active session |
| `/current` | Show the active session |
| `/help` | Command help |
| `/mode [all\|errors\|mute]` | Notification mode |
| `/mute [30m\|2h]`, `/unmute` | Mute/unmute non-critical notifications |
| `/digest` | Send the digest now |
| `/new [folder]` | Create a new session (folder is created if missing; relative to the active session's cwd) |
| `/model [N\|provider/model]` | List models or select one |
| `/rename <title>` | Rename the active session |
| `/fork` | Fork the active session (the fork becomes active) |
| `/compact` | Condense the session history |
| `/plan`, `/plan off`, `/plan status` | Toggle/show plan mode |
| `/search <query>` | Search session content; results work with `/use N` |
| `/archive` | Archive the active session and switch to the next one |
| `/pin`, `/unpin` | Pin/unpin the active session |
| `/workspace [N\|add <path>]` | List/select workspaces or register a new folder |
| `/approve` | Show/change the approval policy (`ask`/`never`, two-step) |
| `/budget`, `/cost` | Spend today/month/total and budget status |
| `/schedules [pause\|resume\|cancel N]` | Manage DSH scheduled tasks |
| `/settings` | Effective plugin settings |
| `/health` | Polling/outbox/limiter/health snapshot |
| `/version` | Plugin version |
| `/ping` | Round-trip check |

Approvals and `ask_user_question` cards carry inline buttons; free text answers
questions too (option number, option label or custom text; multiple questions —
numbers separated by spaces). The plugin solves on the first channel to answer
(MAX or Web GUI) and marks the other card accordingly.

## Recipient allowlist ("only me")

Set `allowedUserIds: [987654321]` (numbers from YAML are accepted; and/or
`allowedChatIds`) to pin the recipient.
Before the first send the plugin resolves `GET /chats/{chatId}`; the chat must be
a personal `dialog` whose `dialog_with_user.user_id` is allowlisted, otherwise
nothing is sent and a warning is logged (**fail closed**). If `userId` is the
target, it must be in `allowedUserIds` directly.
Since v0.6 the allowlist is also required for **remote control**: with both
lists empty, commands/approvals/polling stay off (notifications still send).
Set `allowUnlistedUsers: true` only when you intentionally want anyone in the
target chat to drive the agent.

## Install (into a DSH profile)

### From npm (recommended)

```bash
dsh plugin --profile web add dsh-max-notify
```

DSH resolves the published package, records it in `dsh.profile.bundles`, and the
bundle's `cordis.patch.yml` inserts the `max-notify` row. Set the private config
(token file, chat id, allowlist) through the profile's own `cordis.patch.yml`
override (see the root README).

### From a local checkout

`install.sh` ships only in the git checkout, not in the npm tarball:

```bash
./install.sh                 # profile web
./install.sh tui             # another profile
```

This runs `dsh plugin --profile <p> add link:<this dir>`, which records the
`link:` dependency and appends the package to `dsh.profile.bundles`. Verify with:

```bash
dsh --profile web --dump-config | grep -A12 'id: max-notify'
```

A CLI package add usually reconciles the running profile through HMR; if not,
restart the profile's app (`systemctl restart dsh-web`). Remove with
`dsh plugin --profile web remove dsh-max-notify`.

## Notes / limits

- MAX markdown has no lists/tables: `- item` renders literally.
- 4000 chars per message; the plugin chunks long replies (up to 8 chunks).
- Receiving uses long polling: one poller per bot token (do not run
  `tools/pair.mjs` while the plugin is polling). For production MAX recommends a
  webhook (public HTTPS :443 + trusted cert) — then set `polling: false`.
- The live progress card is deleted at turn end; if deletion fails it is edited
  to "✅ Готово".
- The allowlist check is cached per process; changing the recipient requires a
  plugin reload/restart of the profile.
- `interrupted`/`forked` are skipped because they are restore-time synthetic
  closers that can carry stale text from a crashed run.
