# Changelog

All notable user-facing changes are recorded here. This project follows semantic versioning while it is in the `0.x` development series.

## [Unreleased]

## [0.3.4] - 2026-12-23

### Fixed

- **OpenCode 2.x Async Subagent Family Tracking (`OpenCodeServerRunner`)**:
  - Fixed `session.created` child-session discovery to read OpenCode 2.x's `data.sessionID` (in addition to legacy `data.id` / `data.session.id`), ensuring spawned subagents and grandchildren are reliably tracked and interrupted on cancel/timeout/interaction blocks.
  - Waited for the entire spawned session family (all active child/grandchild sessions and pending `session.inbox.enqueued` wakeups) to finish before marking the task `done` and releasing its `batch_id` lock, preventing multi-stage async workflows (e.g., `turn → write → kb-qa`) from settling prematurely on the root session's first idle while keeping single-session tasks at zero added latency.

## [0.3.3] - 2026-12-09

### Changed

- **Web Dashboard Spatial Continuity & Keyboard Ergonomics**:
  - Clicking or navigating (`J`/`K`) any task, schedule, or run row now highlights `.row-active` and slides open the right Inspector drawer immediately with a pre-filled header and lightweight skeleton while details load (clearing stale actions/tabs, ignoring SSE overview refreshes mid-load, closing cleanly on error, and adding `data-template-id` active-row tracking on `/templates`).
  - Separated `J`/`K` keyboard row focus (`.row-focused`) from checkbox multi-selection (`.row-selected`) and extended keyboard row navigation (`J`/`K`/`Enter`) across `/`, `/templates`, and `/runs` (allowing `J`/`K` directly after ticking a row checkbox).
  - Updated `Escape` inside `#task-search-input` to clear an active search query first (or blur when empty) without accidentally closing an open Inspector, and added `Cmd/Ctrl+Enter` form submission inside the task and schedule dialogs.
- **High-Intent Row Actions & Disabled Schedule Clarity**:
  - Prioritized **Retry** as the primary row action for `failed` / `dead_letter` tasks even when a historical `sessionId` exists (moving **Resume** to the row overflow menu and keeping **Resume** primary for `done` tasks).
  - Rendered **Next run** as `—` for disabled schedules in both the `/templates` table and the Schedule Inspector so paused or completed one-off schedules never display misleading countdowns or "Due now".
- **Actionable Empty States & Mobile Readability**:
  - Extended `emptyState` with contextual actions: filtered empty views on `/` and `/runs` provide a project-scoped **Clear** filter link (preserving `cwd`), while genuinely empty `/` and `/templates` queues offer direct **New task** / **New schedule** CTAs.
  - Hid desktop `.kbd-hint` badges on mobile viewports (`<=860px`) and displayed a compact `aria-hidden` status pill inline beside each task title so status is visible without horizontal scrolling while keeping desktop layouts unchanged.

## [0.3.2] - 2026-12-05

### Added

- **Expand-Only Session Lookup Index (`drizzle/0011_mature_wild_child.sql`)**:
  - Added non-unique index `task_runs_session_id_idx (session_id, id)` (`PRAGMA user_version = 12`, N-1 rollback compatible) so `GET /api/runs/by-session/:sessionId` avoids full table scans.
- **Template Pagination & Scoped Session Lookup**:
  - Added `offset` and `page` pagination parameters (with `total` and `totalPages`) to `GET /api/templates`.
  - Added optional `?cwd=` workspace scoping to `GET /api/runs/by-session/:sessionId` and separated `runStatus` / `taskStatus` (inferring terminal state for legacy `status=NULL` rows with non-null `finished_at`) so failed historical runs are never masked as `done` by a later retry.

### Fixed

- **Security & Auth Surface Hardening**:
  - Extended `SUPERTASK_API_TOKEN` Bearer authentication in `src/web/index.tsx` to protect SSR pages (`/`, `/templates`, `/runs`, `/system`) alongside `/api/*`, keeping `/health` and `/assets/*` public (returning `401` + `WWW-Authenticate: Bearer` when unauthenticated).
  - Updated `supertask logs --follow` (`src/cli/logs.ts`) to forward `Authorization: Bearer` after verifying `/health` against the local fresh ready `gateway_lock`, and updated both `src/cli/logs.ts` and `src/cli/gateway-wake.ts` to enforce `redirect: 'error'` and mandatory canonical `dbPath` matching before sending Bearer tokens.
  - Centralized child-process secret stripping in `src/core/env-sanitize.ts` (stripping `SUPERTASK_API_TOKEN`, `SUPERTASK_WEBHOOK_SECRET`, `SUPERTASK_WEBHOOK_URL`, `OPENCODE_PASSWORD`, and `OPENCODE_SERVER_PASSWORD`) across Worker spawns, OpenCode version probes (`src/core/opencode-cli.ts`), and catalog probes (`src/core/opencode-catalog.ts`).
  - Updated `refreshGatewayExecutionEnvironment()` (`src/daemon/pm2-cli.ts`) so explicit `install`/`upgrade`/`upgrade --force` can update or clear platform env keys (`SUPERTASK_API_TOKEN`, `SUPERTASK_WEBHOOK_URL`, `SUPERTASK_WEBHOOK_SECRET`, `SUPERTASK_RUNNER`, `SUPERTASK_DEFAULT_MODEL`, `SUPERTASK_ALLOW_INSECURE_HTTP`) when passed in the shell while preserving saved values when omitted and keeping DB/config/PM2 scope pinned.
- **SSE Cross-Project Isolation (`GET /api/events?cwd=`)**:
  - Made `?cwd=` event filtering strictly fail-closed (delivering only matching `cwd`, `health:changed`, and explicit `broadcast: true` global resets like `database_cleared`).
  - Emitted per-`cwd` scoped events for batch retry/cancel/delete (using `batchIdMatchCondition` for whitespace-normalized batch retries) and emitted separate old/new `cwd` template events when a template moves workspaces, ensuring no cross-project paths or task IDs ever leak across subscribers.
- **Webhook Completeness, Safety & Graceful Drain**:
  - Added `redirect: 'error'`, final 5xx/429 retry-exhaustion warning logs, OpenCode 2.4.3 `tool_use` error extraction (`part.state.error`), and `drainPendingWebhooks()` invoked during Gateway shutdown (`src/gateway/index.ts`).
  - Wired webhook delivery for non-running task cancellations (`POST /api/tasks/:id/cancel`, `POST /api/tasks/batch/cancel`), atomic budget-exhaustion dead letters (`PUT /api/tasks/:id` via `TaskService.update` `onExhaustedDeadLetter`), Watchdog recoveries (using the committed task snapshot and covering stale runs of already-cancelled tasks), Worker `FORBIDDEN_AGENT` dead letters, and recursively cascaded downstream `dead_letter` dependents.
- **Worker Pre-Check, HTTP Runner & Stats Accuracy**:
  - Fixed Worker pre-check `failRun()` races (`FORBIDDEN_AGENT`, invalid `cwd`, `OpenCodeInvocationError`) to close the run row when concurrent cancellation wins (preventing orphaned `running` runs from wedging concurrency) and to suppress false `task.dead_letter` webhooks.
  - Hardened `OpenCodeServerRunner` (`OPENCODE_SERVER_PASSWORD` fallback, chunk-boundary-safe LF/CRLF/CR SSE framing, remote interrupt confirmation) and Watchdog/Worker quarantine when remote `POST /api/session/:id/interrupt` returns a non-404 error.
  - Fixed `GET /api/stats` (`NULL` + `pending` status accumulation, `finished_at >= started_at` average duration, full-history streaming `peakConcurrency` without 50K truncation or same-second serial inflation) and `GET /api/tasks` `displayStatus` for legacy `status=NULL` running tasks.

## [0.3.1] - 2026-12-05

### Added

- **Persistent OpenCode 2.x Server Runner (`SUPERTASK_RUNNER=opencode-server`)**:
  - Wired `OpenCodeServerRunner` into `WorkerEngine` behind the opt-in `SUPERTASK_RUNNER=opencode-server` switch (keeping `opencode-cli` as the zero-breaking default), using `OPENCODE_URL`, `OPENCODE_PASSWORD`, and optional `SUPERTASK_DEFAULT_MODEL`.
  - Aligned `OpenCodeServerRunner` with the real OpenCode 2.x HTTP/SSE protocol (verified against `v2.0.32` and `v2.4.x`): `GET /api/agent` verification, `POST /api/session` + `PATCH /api/session/:id` title, `POST /api/session/:id/model` (strict validation for explicit model/variant), pre-prompt `GET /api/event` SSE subscription with `text/event-stream` validation and CRLF/LF framing, `POST /api/session/:id/prompt`, and bounded `POST /api/session/:id/interrupt` on cancel/timeout/disconnect.
  - Added subagent session tree tracking (`session.created` `parentID`) so non-interactive `permission.asked` and `form.created` events triggered by subagents immediately interrupt both child and root sessions.
  - Registered `runner:opencode-server` (`HTTP_RUNNER_LAUNCH_PROTOCOL`) in Watchdog heartbeat recovery (`src/gateway/watchdog/heartbeat.ts`) so stale runs left by a crashed Gateway recover cleanly without permanently wedging concurrency slots.

### Security

- Rejected cleartext `http://` Basic auth to non-loopback hosts in `OpenCodeServerRunner` unless `SUPERTASK_ALLOW_INSECURE_HTTP=1` is explicitly set.
- Redacted sensitive headers/tokens/keys (`Authorization`, `Basic`, `Bearer`, `token`, `secret`, `password`, `sk-*`) from upstream HTTP and SSE failure messages before persisting logs or dispatching webhooks.

## [0.3.0] - 2026-12-05

### Added

- **Platform-Grade HTTP / SSE / Webhook Contract**:
  - Added optional Bearer token authentication (`SUPERTASK_API_TOKEN`, constant-time verification) protecting all `/api/*` endpoints while keeping `GET /health` public and exposing `maxConcurrency` directly in `/health`. CLI gateway wake calls (`src/cli/gateway-wake.ts`) automatically attach the Bearer token when configured.
  - Added workspace-scoped REST endpoints: `GET /api/templates?cwd=&enabled=&limit=`, `GET /api/stats?cwd=` (queue status breakdown, active runs, peak concurrency, and average duration), `GET /api/runs/by-session/:sessionId` (session-to-task reverse lookup), and `GET /api/events?cwd=` (workspace-isolated global SSE stream).
  - Enriched `GET /api/tasks` responses with `actualRetries` and `displayStatus` (including `cancelling`).
- **Opaque Task & Template Metadata (`drizzle/0010_task_metadata.sql`)**:
  - Added expand-only `metadata` JSON text columns to `tasks` and `task_templates` (validated up to 16 KB JSON object via `src/core/metadata.ts`), automatically inherited when scheduled or manually triggered tasks are cloned from templates.
- **Lifecycle Webhooks (`src/gateway/webhook.ts`)**:
  - Added asynchronous best-effort webhook notifications (`SUPERTASK_WEBHOOK_URL`) on terminal task transitions (`task.done`, `task.failed`, `task.dead_letter`, `task.cancelled`) with optional HMAC-SHA256 signing (`SUPERTASK_WEBHOOK_SECRET` → `X-SuperTask-Timestamp` & `X-SuperTask-Signature`), retry backoff, and clean JSONL output summary extraction.
- **Pluggable Runner Abstraction (`src/worker/runners/`)**:
  - Introduced the `AgentRunner` interface (`src/worker/runners/types.ts`) and `OpenCodeServerRunner` (`src/worker/runners/opencode-server.ts`) for connecting to a persistent OpenCode 2.x HTTP server, laying the foundation for multi-agent runtime adapters while keeping `opencode-cli` as the default zero-breaking runner.

### Security

- Stripped `SUPERTASK_API_TOKEN`, `SUPERTASK_WEBHOOK_SECRET`, and `SUPERTASK_WEBHOOK_URL` from child process environments before spawning task launchers in `src/worker/index.ts`, preventing task commands from reading gateway-level secrets.

## [0.2.1] - 2026-12-05

### Added

- **Declarative Multi-Language Web Dashboard (`zh-CN`, `en`, `es`)**:
  - Replaced binary `zh-CN`/`en` branching with a declarative locale registry (`src/web/locales/index.ts`) and per-locale message files (`en.ts`, `zh-CN.ts`, `es.ts`) with automatic fallback to `en`, `Accept-Language` `q`-weight negotiation, auto-registered `/assets/i18n-<locale>.js` ETag bundles, and a scalable sidebar `#lang-select` dropdown.
  - Added full Spanish (`es`) Web Dashboard localization adapted from PR #1 by `@xunilzita-git` and extended for the `v0.2.0` workbench. Adding another language now requires only a single file under `src/web/locales/` plus one registry entry.

## [0.2.0] - 2026-12-05

### Added

- **OpenCode 2.x (tested through v2.4.3) support alongside 1.x (1.2.20+)**:
  - The plugin default export carries both the 1.x `server` and the 2.x `setup` entry and now registers **12 native tools** (`add`, `next`, `status`, `retry`, `cancel`, `edit`, `clone`, `list`, `get`, `logs`, `schedule`, `upgrade`), locking project-scoped tools to `context.directory` / `ctx.location.directory` (`supertask_status(batchId)` also reports cross-project batch occupancy and `supertask_upgrade` manages the shared installation) while keeping `start`/`done`/`fail` strictly Gateway-owned. `supertask_clone` clears `dependsOn` by default unless explicitly specified.
  - Workers detect the OpenCode major version before claiming work. On 2.x they invoke `opencode run --standalone --title=<name> ... -- <prompt>` (preventing `-`-prefixed titles or Markdown prompts from being parsed as flags) and pass variants via `-m provider/model#variant` (`provider/model#variant` also works on 1.x); variant-only tasks without a model fail fast to `dead_letter`.
  - The Dashboard catalog, `supertask doctor`, and `supertask upgrade` understand 2.x (`api agent.list`/`model.list` with `enabled === false` filtering and 30s caching, `debug config` source arrays, `plugin add`, and `npm/<spec>/<generation>` cache layout).
  - `scripts/opencode-compat-smoke.ts` verifies plugin registration, Gateway execution, `--title=`/`--` handling, session capture, and session resume against real OpenCode binaries with isolated XDG directories and a local fake model.
- **100x+ SQLite Dispatch & Event-Driven Engine**:
  - Added expand-only migration `drizzle/0009_little_weapon_omega.sql` (7 composite/covering indexes) and rewrote `claimNext`/`next` using a `MATERIALIZED` CTE + `COALESCE(retry_after, 0) <= ?` (`next()` 0.067 ms / 77,000x+, `claimNext()` 0.336 ms / 15,351x on a 10K-task / 50K-run DB).
  - Added `GatewayEventBus` (`src/gateway/events.ts`) and loopback `POST /api/internal/wake` for zero-poll-wait dispatch (~33 ms p50 launch), global SSE (`/api/events`), and per-run live log SSE (`/api/runs/:id/stream`) with bounded ring-buffer replay.
  - Added `TaskService.dashboardOverview()`, `TaskService.clone()`, `TaskService.cancelBatch()`, `TaskService.retryIds()`, `TaskService.deleteBatch()`, `TaskRunService.listMeta()`, and `TaskRunService.getLogById()`.
- **Three-Pane Control Plane Dashboard**:
  - Rebuilt Web Dashboard with a 244px project sidebar (7-day metrics, Gateway pulse & language/theme controls), single-row topbar with server-side search, segmented status strip, non-modal right Inspector drawer (J/K keyboard navigation with stale-request guards, dependency topology, live SSE log stream), multi-select batch actions, one-click clone, embedded 4-component health grid on `/system`, ETag-cached `/assets/app.css`, `/assets/app.js`, and locale-split `/assets/i18n-*.js`, and OpenCode 2.4.3 structured log presentation (completed steps, tokens, cost, tool calls & errors).
  - Slimmed `GET /` SSR HTML by **68.8%** (down to **83.6 KB**) via SVG Sprite `<use>`, a shared floating `#global-row-menu`, externalized `/assets/i18n-*.js`, minimal boot JSON (<300 B), and 240-char `title` truncation; `/runs` renders metadata-only first paint (-83.4% HTML, 38x faster SSR) and loads full logs on demand via `/api/runs/:id/log`.
  - Added Top Layer `#toast-region` (`popover="manual"`) with nested `<dialog>` close-return handling, SSE disconnect indicator with automatic reconnect resync (plus retry on transient resync failure and open-dialog draft protection), viewport-clamped scrollable floating menus, and full-database agent/batch facet selects.
- **SQLite Hot-Path & Reliability Hardening (Cycle 2)**:
  - Added `PRAGMA user_version` migration fast-path (`src/core/db/index.ts`) guarded by core-table existence checks, unconditional `PRAGMA foreign_key_check` on slow-path/upgrade/post-`restore()` opens, and `restore()` `user_version = 0` reset.
  - Added in-process `TaskService.dashboardOverview()` snapshot caching (`WeakMap<Database>` + `BEGIN DEFERRED` single read-snapshot `PRAGMA data_version` / `total_changes()` + 7-day `next7dExpirySec` expiry tracking, skipping cache inside outer transactions) and narrowed `batchIdMatchCondition` whitespace range scans (with automatic UTF-16LE/BE fallback).
- **Expanded CLI & Lazy Loading**:
  - Added `supertask logs [--id|--run-id] [--tail] [--follow]`, `supertask clone`, `supertask list --search/--agent/--template/--all`, `supertask add/edit --prompt-file`, and `supertask template edit/trigger`.
  - Enabled tsup code-splitting and lazy command imports (`dist/cli/index.js` reduced from 992 KB to 181 KB, `-81.7%`; `--version` startup `-39%`) plus compact TTY human-readable output preserving JSON for non-TTY and `--json`.
- **Daemon & Workflow Cleanup**:
  - Split `src/daemon/pm2.ts` into acyclic `pm2-cli.ts`, `pm2-scope.ts`, `pm2-startup.ts`, and `pm2-lifecycle.ts`, extracted `executeUpgrade()`, removed unused `glob` dependency and ad-hoc `scripts/batch-translate.ts` / `scripts/reset-status.ts`, and removed `.github/workflows/ci.yml` (`publish.yml` remains release-only).

### Fixed

- **Cycle 2 & Round 3 adversarial review hardening**:
  - `src/worker/launcher.ts`: ensured ignored `SIGPIPE` child termination always maps to a non-zero exit code, caught synchronous `spawn()` exceptions (covering Bun 1.1.45 missing-executable `ENOENT` and restricted `ps` `EPERM`) so drain proof & exit-code handling remain intact, added `sawSelf` verification on fallback `ps -axo`, and re-scanned Linux `/proc` on `ENOENT`/`ESRCH` race before declaring the process group drained.
  - `src/gateway/index.ts` & `src/gateway/scheduler/index.ts`: moved `loadConfig()` ahead of `acquireLock()`, re-checked `shuttingDown` / `stopped` across async startup/init awaits, and added `createLockHeartbeatTracker()` tolerating transient `SQLITE_BUSY`/`SQLITE_LOCKED` contention within the stale threshold while immediately stopping on missing lock rows or fatal DB errors (such as `no such table: gateway_lock`).
  - `plugin/supertask.ts` & `src/core/services/task-run.service.ts`: made `supertask_logs` authorize `cwd` and read log slices in a single joined SQL query (eliminating cross-project Oracle and concurrent `restore()` TOCTOU), prevented `SUPERTASK_MANAGED_RUN=1` plugin initialization from calling `ensureGateway()` against its host Gateway, blocked writes on hot sessions when a fresh ready lock has `version = NULL` or drifted version, avoided locking the current session on same-version CLI repair upgrades, and switched numeric SemVer comparison (`src/core/semver.ts`) to `BigInt`.
  - `src/core/services/task.service.ts`, `src/cli/doctor-smoke.ts`, `src/daemon/pm2-startup.ts`, & `src/web/*`: included `tasks.status IS NULL` rows with active running runs in `countRunning()` and `dashboardOverview()`, re-evaluated final status in `doctor --smoke` if `cancel()` returns `null` after a deadline-edge completion, matched exact resolved `PM2_HOME` assignments in Linux systemd units (rejecting prefix collisions like `/srv/pm2-old`), and emitted explicit `<option value>` when batch/agent names contain tabs or collapsible whitespace.
- **Cross-family review & concurrency/SSE/security hardening (`deb6705`)**:
  - Gateway embedded `Bun.serve` now configures `idleTimeout: 60`, preventing Bun's 10s default timeout from dropping idle SSE connections before the 15s keepalive.
  - `GET /api/runs/:id/stream` re-checks SQLite immediately and periodically when a subscription is not active in memory (`sub.finished`, DB-transitioned between read and subscribe, or externally settled via `run abandon`), supports optional `tail` slicing and atomic `expectedPid`/`expectedReadyAt`/`expectedDb` validation, and closes cleanly with `done`.
  - Linux `/proc` process-group scan in `src/worker/launcher.ts` requires observing `process.pid` (`sawSelf`) before trusting an empty scan (falling back to `ps` otherwise); `WorkerEngine.handleChildClose()` re-verifies kernel process-tree absence after guardian exit, clears `guardianDrained` on lingering groups, and `killEntry()` re-checks kernel presence before trusting `guardianDrained`.
  - Gateway startup runs `assertNoOrphanRunningTaskRuns()` unconditionally before recovery, failing closed if legacy/corrupted DBs contain orphan `running` rows in `task_runs` with no parent task.
  - `supertask logs --follow` verifies target Gateway `pid`, `dbPath`, and `lock.readyAt` via `/health` and atomically on `/api/runs/:id/stream` against the local fresh ready `gateway_lock`, and falls back to local DB polling without losing or duplicating output if SSE drops before `done`.
  - Fixed `/runs` expanded long single-line command (`.log-pre.command`) stretching the table past `.table-wrap` (`contain: inline-size` + `max-width: 0` on `.run-log-row td`), switched task/run log previews to trailing 512 chars so `supertask_command` headers no longer mask task error summaries, fixed `/runs?cwd=__supertask_legacy__` legacy-project filtering, prevented rapid `J`/`K` Inspector navigation from racing or leaking `EventSource` handles, fixed plugin `supertask_upgrade` duplicate rollback error text, tightened client-side tool-error deduplication so distinct Provider errors are preserved, corrected System page PID tooltip to `Worker › Guardian`, and improved zero-count KPI pill contrast.
  - Fixed Worker idle backoff shrinking intervals when `pollIntervalMs > 2500`, `PUT /api/config` concurrent lost-update window, shutdown stalling on already-exited unreleased launchers, cancel-vs-fail race emitting `status: 'failed'`, selection-order sensitivity in `cancelBatch`/`retryIds`, non-transactional two-step `TaskService.next()`, blank `cwd` accepted by `POST /api/tasks/:id/clone`, leaked `EventSource` handles during Dashboard soft refresh/fast collapse, retained references in evicted ring-buffer slots, contradictory/duplicated dual-rollback upgrade error text, and top-level `gateway.pm_cwd` fallback in legacy lock discovery.
- Plugin `ensureInit()` no longer permanently locks out subsequent tool calls after a transient initialization failure.
- `PUT /api/config` properly normalizes v1→v2 configs when persisting changes.
- "Continue session" now copies reliably: the clipboard write starts inside the click (Safari and embedded browsers rejected the old write-after-fetch), falls back to `execCommand`, then to a pre-selected manual-copy dialog. The command now enters the run's directory and uses the exact OpenCode executable that ran it.
- The Worker takes the session ID from the first top-level stdout event only, instead of rescanning a sliding output tail where subagent session IDs could overwrite it; stderr chunks no longer splice into stdout JSON lines.
- Run logs now show OpenCode error events from both versions (structured `error` objects were previously dropped), and the reproducible command always comes from the first recorded metadata line.
- A missing or unrecognizable OpenCode no longer consumes task retries: the Worker reports itself unhealthy without claiming work.
- The Dashboard catalog no longer offers 1.x hidden built-in agents (`compaction`, `title`, `summary`) and sets `PWD` to the selected project.
- `@opencode-ai/plugin` is bundled, so the peer dependency is now optional and no longer pulls its runtime tree into every OpenCode plugin cache.
- Guardian identity checks no longer fail when the install path or OpenCode path contains spaces; previously every cancel, timeout, and Watchdog recovery left such runs quarantined forever.
- A quarantined run now blocks only its own batch and concurrency slot instead of stopping dispatch for the whole queue.
- Legacy-project (no `cwd`) filters in the Dashboard respect status and batch conditions; an unparenthesized SQL `OR` previously ignored them.
- Re-enabling a disabled cron or recurring template resumes the schedule instead of firing a missed slot immediately, and recurring templates advance from their scheduled slot so scheduler latency no longer accumulates.
- Lowering `maxRetries` also dead-letters pending tasks that were re-queued by recovery with an exhausted budget.
- `parseDuration` rejects empty ISO 8601 durations (`P`, `PT`, `P.D`) and rounds to whole milliseconds, so values like `12.345s` are accepted.
- Dashboard task/template edits and system settings save values such as 12.345 s, 1.5 min, or 0.5 h instead of silently failing native form validation, form limits now come from the same bounds as `validateConfig`, and an invalid field inside a collapsed section opens it.
- Editing a task keeps its saved Agent selected while the catalog loads or when the catalog fails.
- All Dashboard API requests, including GETs, reject cross-site `Sec-Fetch-Site`; a cross-site `<img>` could previously make the Gateway start OpenCode (and its project plugins) in an arbitrary directory.
- `supertask delete` and `supertask template delete` exit non-zero when nothing was deleted, and `--lang zh` is accepted.
- Late `error` events from a launcher (for example an IPC send after exit) are logged instead of being misreported as a startup failure or crashing the Gateway.
- An older plugin never replaces a Gateway whose lock records a newer version, even while that Gateway is restarting and not yet ready.
- On Bun 1.1.x a launcher whose Gateway died before releasing it now exits instead of lingering forever (the IPC handle kept its event loop alive); OpenCode was never started in that window.
- `supertask db clear` / `db restore` refuse running work **before** stopping a PM2 Gateway. Previously the Gateway's graceful stop interrupted running tasks and reset them to pending, so the refusal never fired and the interrupted work was deleted. A run started between the check and the stop also aborts the maintenance and restores the Gateway, and a failed `pm2 stop` no longer leaves the Gateway stopped.
- Stopping or replacing a PM2 Gateway whose saved `kill_timeout` is shorter than shutdown grace + 15 s is refused while tasks are running, instead of letting PM2 SIGKILL it mid-shutdown.
- A failed Gateway replacement always attempts to restore the previous Gateway and reports every cleanup error alongside the original one; a new Gateway that becomes ready with a different version than the target is rolled back.
- Processes opening a new or not-yet-migrated database at the same time (Gateway, plugin, CLI after an upgrade) no longer fail with `database is locked` or duplicate-migration errors.
- `bun run package:smoke` understands npm 12's `npm pack --json` output.

### Pre-Release Verification Summary (All Gaps Cleared)

- **Minimum Bun `1.1.45` runtime verified**: Executed in an isolated `bun-v1.1.45` (`bun-darwin-aarch64.zip`, SHA256 verified) environment without touching `~/.bun`: `scripts/launcher-ipc-smoke.ts dist/worker/launcher.js` (`launcher IPC compatible with Bun 1.1.45`), 6 representative suites (`90 pass / 0 fail`), and `scripts/package-install-smoke.ts` (`installed package smoke passed`). This real run also caught and fixed a Bun 1.1.45 synchronous `spawn()` `ENOENT` difference in `src/worker/launcher.ts`.
- **Cross-family multi-round adversarial review completed**: Completed with `zai-coding-plan/glm-5.4#low` plus **3 rounds of Codex CLI (`--sandbox read-only`) adversarial review**; every confirmed finding was fixed with targeted regression tests (`598 pass / 0 fail`, line coverage **88.97%**, function coverage **90.46%**).

[0.2.1]: https://github.com/vbgate/opencode-supertask/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/vbgate/opencode-supertask/compare/v0.1.41...v0.2.0

## [0.1.41] - 2026-07-19

### Added

- Release gates now cover source and test typechecking, lint, coverage, Chromium interaction smoke, native macOS verification, minimum-Bun representative tests, and isolated installation of the packed npm artifact; the MIT license text is included in the package.

### Fixed

- Worker task selection and the `running` transition are now one immediate transaction, preventing concurrent edits from changing a claimed task or bypassing batch serialization.
- Lowering an exhausted retry budget now recursively closes blocked dependents in the same transaction.
- Dashboard requests now require a loopback Host, and PM2/systemd diagnostics run asynchronously in a bounded helper process instead of blocking the Gateway event loop.
- Transient run-settlement failures retain ownership and the known exit outcome, retry quickly and then at a low frequency while the Gateway remains alive, and hand the run to Watchdog only during shutdown.
- OS process inspection remains bounded on Bun 1.1.45, fails closed on timeout or output overflow, and cleans up its managed Unix process group without leaking descendants or risking reused process-group IDs.
- npm releases now install-test and publish the exact same retained tarball instead of repacking after verification.

[0.1.41]: https://github.com/vbgate/opencode-supertask/compare/v0.1.40...v0.1.41

## [0.1.40] - 2026-07-19

### Added

- Tasks and scheduled templates now accept an optional OpenCode model `variant` through plugin tools, CLI commands, smoke diagnostics, and the Dashboard; Workers pass it as `--variant` and snapshot it in every run.
- The Dashboard now reads `opencode models --verbose` and offers only the variants declared by the selected model while preserving historical custom values.

[0.1.40]: https://github.com/vbgate/opencode-supertask/compare/v0.1.39...v0.1.40

## [0.1.39] - 2026-07-18

### Fixed

- `supertask upgrade` now exits without reinstalling or restarting when the CLI, effective plugin configuration, plugin cache, and ready PM2 Gateway already match npm `latest`.
- Added `supertask upgrade --force` for intentionally reinstalling the current version, refreshing the Gateway environment, and restarting PM2.
- The OpenCode `supertask_upgrade` tool now reports an up-to-date no-op instead of restarting an already converged Gateway.

[0.1.39]: https://github.com/vbgate/opencode-supertask/compare/v0.1.38...v0.1.39

## [0.1.38] - 2026-07-18

### Fixed

- `supertask doctor` now reads large resolved OpenCode configurations through a private temporary file, avoiding truncated JSON when OpenCode exits before a captured stdout pipe is fully drained.
- Successful runs no longer label truncated or unstructured JSONL fragments as failure reasons in task details and execution logs.

[0.1.38]: https://github.com/vbgate/opencode-supertask/compare/v0.1.37...v0.1.38

## [0.1.37] - 2026-07-18

### Fixed

- Gateway-managed OpenCode runs now set `PWD` to the task working directory, preventing OpenCode server errors when PM2's saved `PWD` differs from the task's `cwd`.

[0.1.37]: https://github.com/vbgate/opencode-supertask/compare/v0.1.36...v0.1.37

## [0.1.36] - 2026-07-18

### Added

- `supertask doctor --smoke` now queues a real Gateway-managed OpenCode task and verifies its exact response. Agent, model, project directory, and timeout are selectable; ordinary `doctor` remains free of model calls.
- Task, scheduled-task, and run details now open as labeled, human-readable summaries. Raw JSON remains available in a collapsed troubleshooting section and can still be copied.

### Fixed

- PM2 install, upgrade, and stale-Gateway replacement now execute `opencode --version` using the exact target Gateway environment before stopping the old process. A broken saved `PATH`, executable, or cwd fails closed without disrupting the working Gateway.
- `supertask doctor` now diagnoses terminal OpenCode and PM2/Gateway OpenCode separately, preventing a successful interactive shell check from hiding a broken daemon environment.
- Execution logs now expand directly beneath the run that was clicked instead of appearing at the bottom of the page.

[0.1.36]: https://github.com/vbgate/opencode-supertask/compare/v0.1.35...v0.1.36

## [0.1.35] - 2026-07-18

### Added

- Task and scheduled-task forms now include a server-side project folder browser. After a project is selected, the Dashboard runs that project's local `opencode agent list` and `opencode models` commands and exposes only directly runnable Agents plus the models actually available on the machine.
- Retry delays, run timeouts, and recurring intervals now use common human-readable presets. Number-and-unit input is shown only after choosing “Custom”; one-time schedules continue to use a local date/time picker.
- New Worker runs record the exact executable, argument array, and working directory. Execution Logs present the reproducible shell command, model text, failure diagnostics, and tool activity while retaining the complete raw OpenCode JSONL.

### Fixed

- The model selector now explains that “default” follows the selected Agent/OpenCode configuration and does not pass `-m`, and splits large model catalogs into provider and model selectors.
- OpenCode subagents are no longer offered as direct `opencode run --agent` choices, avoiding silent fallback to a default primary Agent. Existing task values remain editable for compatibility.

[0.1.35]: https://github.com/vbgate/opencode-supertask/compare/v0.1.34...v0.1.35

## [0.1.34] - 2026-07-18

### Fixed

- Explicit `supertask install` and `supertask upgrade` now refresh the Gateway's OpenCode, XDG, and model-provider execution environment from the invoking terminal. PM2 identity, Bun, `HOME`, `PATH`, all `SUPERTASK_*` scope, database/config paths, and the complete rollback runtime remain pinned.
- Failed Worker runs now record the effective Agent, model source, and working directory next to the OpenCode exit code, making terminal-vs-Gateway differences diagnosable.
- `supertask doctor` now fails when the global CLI, exact OpenCode plugin, PM2 Gateway package, and ready-lock versions do not all match.

### Added

- CLI help and interactive `doctor` / database summaries support `auto`, `zh-CN`, and `en` through `--lang` or `SUPERTASK_LANG`.
- Upgrade now detects whether the installed global CLI came from npm or Bun and synchronizes it to the same exact version after the plugin and Gateway are ready.
- README and operations guidance now cover custom primary Agent troubleshooting and execution-environment refresh behavior in both user languages.

### Compatibility

- JSON field names and raw backend diagnostic errors are unchanged; language selection only affects human-facing help and summaries.

## [0.1.33] - 2026-07-18

This release contains the full 0.1.32 change set plus a deterministic database-restore concurrency regression test. It is the stable upgrade target after 0.1.31.

### Fixed

- Pinned plugin installation and Gateway launch to one exact npm version, rejecting stale floating `@latest` / `@next` cache entries and invalid file-as-directory working paths.
- Recorded and validated task working directories before queueing so Gateway-launched OpenCode runs execute in the submitting project.
- Hardened launcher/Worker IPC with a per-run guardian token and bidirectional drain proof; unknown or still-live managed process groups remain quarantined instead of being settled or retried unsafely.
- Made database clear/restore backup-first, transactional, WAL-consistent, schema-compatible across expand-only N/N-1 releases, and safe against concurrent successful writes.
- Hardened PM2 replacement, rollback, lifecycle locking, kill timeouts, macOS restart supervision, and Bun 1.1.45 IPC compatibility.

### Added

- Project-directory grouping, project statistics, task creation/editing, priority/model controls, and project running-state visibility in the Web Dashboard.
- Web creation/editing for cron, delayed, and recurring tasks; “Run now” always creates a normal queued task and waits behind the global concurrency limit.
- PM2-backed “save and restart” configuration flow, light/dark/system themes, Chinese/English Web UI, and mobile layout.
- Global same-`batchId` serialization across projects and Gateway restarts, while independent batches can execute concurrently.
- Safe task deletion, dependency-aware retry, legacy quarantined-run recovery tooling, and stronger end-to-end diagnostics.

[0.3.2]: https://github.com/vbgate/opencode-supertask/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/vbgate/opencode-supertask/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/vbgate/opencode-supertask/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/vbgate/opencode-supertask/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/vbgate/opencode-supertask/compare/v0.1.34...v0.2.0
[0.1.34]: https://github.com/vbgate/opencode-supertask/compare/v0.1.33...v0.1.34
[0.1.33]: https://github.com/vbgate/opencode-supertask/compare/v0.1.31...v0.1.33
