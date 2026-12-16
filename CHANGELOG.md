# Changelog

All notable changes to **ModelCouncil · 模型议会** are documented in this file.

## [4.7.1] - 2026-12-16

### Fixed
- **Write-mode retry safety & pre-RPC crash/disk-full protection (`council_dispatch.py`, `council_board/main.mjs`)**:
  - Added `turn_start_uncertain` and `write_retry_risk` chain inheritance (plus legacy `retried_from_dispatch_id` ancestor walk & `missing_turn_id_in_start_response` detection in both Python and Node), strict `allowWriteRetry === true` backend validation, and JSON parse error handling (`JSONDecodeError` / malformed app-server lines) on `turn/start`, `review/start`, and `wait_for_turn`.
  - Persisted an atomic pre-RPC write-guard recovery snapshot (`recover-<dispatch_id>.json`) before launching write-mode `turn/start` (refusing to launch if persistence fails), leaving a detached recovery record when `append_history_record` fails and reclaiming predecessor snapshots under `serial_dispatch_lock` even if an exited predecessor PID is still an unreaped zombie.
  - Hardened `_validate_retry_target_locked` (shared pre-lock and post-lock inside `serial_dispatch_lock` + `history_file_lock`) to prevent duplicate concurrent replays (`status=already_superseded` / `superseded_by_write_risk`), ensure `--force` never bypasses `--allow-write-retry` after subsequent writes, and keep `workdir_verified` strictly truthful (preventing unverified read-only `resume` records or stale caller `cwd` from poisoning subsequent write-mode resumes).
- **Targeted atomic concurrency bump, hard 6-slot physical ceiling & auth-switch guard (`council_dispatch.py`, `council_board/main.mjs`, `app.js`)**:
  - Upgraded queued instant-start to protocol v2 (`queue_protocol: 2`) using atomic JSON `bypass-<dispatch_id>.req` payloads (`action`, `account_fp`, `dispatch_id`, `ts`) claimed inside `acct-<fp>-gate.lock`, preventing slot stealing across queued conversations, never downgrading or double-bumping concurrent manual limit raises (`mode="at_least"` inside `settings.lock`), and re-checking `expected_auth_sig` inside both `gate.lock` and `settings.lock` so mid-wait Codex account switches never mutate the previous account's limit.
  - Enforced `6` as a hard physical concurrency ceiling (eliminating lockless 7th handles and disabling queue start buttons with clear status at `6/6` or on legacy v1 processes), tracked explicit `slot_acquired` so pre-flight turns do not inflate running counts, suppressed misleading forward-pulse animations while queued, and added a 5-second bounded safety unlock (`onCancel` zero-wakeup compliant) for queue action buttons.
- **Non-blocking async cancellation, >140 KB CRLF handoff integrity & notification safety (`council_board/main.mjs`, `app.js`)**:
  - Converted `cancelVerifiedActiveTurn` (including `ps` / `powershell.exe` / `taskkill` checks and wait ticks) to fully non-blocking async I/O.
  - Replaced single-buffer stdout capture in `createBoardRetryController` with `StringDecoder('utf8')` + separate 16 KB head / 48 KB body buffers + UTF-16 surrogate-safe slicing (`sliceSafeUtf16`), blocking fake success notifications (`incomplete_handoff`) when truncated output is unsaved, ensuring error guard snapshots never masquerade as saved `ok` records, keeping `inflightByConv` locked through notification completion, lowering Windows handoff budget to 12,000 UTF-16 units, and restricting compact retry fallback strictly to verified spawn/arg-length errors (`E2BIG` / `ENAMETOOLONG` — never matching response text or ambiguous Windows timeouts).
  - Persisted `reason: queue_timeout` to distinguish concurrency queue timeouts from connection/RPC timeouts and session-lock busy, reset `started_at` on dequeue, prepared inputs before marking `turn_start_uncertain`, excluded queued wait from `cmd_wait`'s default execution budget while scanning all active files for locked `dispatch_id`, and omitted round numbers on unstarted pre-turn failures with status-aware UI/brief labels.

## [4.7.0] - 2026-12-16

### Added
- **Crash-safe per-account concurrency slot pool & automatic queueing (`council_dispatch.py`)**: introduced per-account OS slot locks (`.data/locks/acct-<fp>-gate.lock` + `acct-<fp>-slot-0..5.lock`, defaulting to **`1`** concurrent GPT session per account, configurable globally via `--default-concurrency 1..6` and independently per account via `--account-fp <fp> --account-concurrency 0..6` or atomic `--bump-account-concurrency <fp>`). Different Codex accounts never block each other; when an account's slots are full, new turns close the idle `codex app-server`, enter `state=queued` with live queue telemetry, auto-start as soon as a slot frees (or on Codex account switch via `auth.json` detection), and support instant wakeup via saved limit bump or one-time `.data/active/bypass-<dispatch_id>.req` override (bypassed turns still occupy an OS slot so subsequent turns respect concurrency limits).
- **Live running session counter & queued instant-start controls in `模型议会` (`council_board/main.mjs`, `index.html`, `app.js`, `styles.css`)**:
  - Topbar displays a live running/queued pill (`运行 X/Y`, `并发 X/Y · 排队 Q`, or `运行 X/Y · 全机 Z`) across all open Antigravity conversations on this machine without leaking any titles, prompts, or conversation IDs across conversations.
  - Queued turns show an inline warm-amber queue card (and top-strip controls) with **「立即开始（上限+1）」** (atomically raises that account's persisted concurrency limit via `POST /api/queue-action` and starts immediately, with automatic bypass fallback at the max ceiling of `6`) and **「仅本次插队」** (starts this turn immediately via a one-time bypass marker without changing the saved account limit).
  - Settings drawer (`⚙`) adds **默认账号并发上限** (`1..6`) and **当前账号并发上限** (`跟随默认 / 1..6`) selectors plus a live per-account concurrency summary line.

## [4.6.0] - 2026-12-16

### Added
- **One-click board retry & automatic left-conversation continuation (`council_board/main.mjs`, `app.js`, `styles.css`, `council_dispatch.py`)**: failed, timed-out, interrupted, and quota-exhausted latest turns in `模型议会` now show an inline **「立即重试」** button (with explicit confirmation for started write-mode turns). Clicking Retry immediately runs `council_dispatch.py retry --dispatch-id <DID>` from the exact breakpoint (same Codex thread or same board topic `root_session_id`, zero duplicate pre-flight quota rows if still exhausted), streams live progress in the panel, and upon success automatically sends a high-priority `[ModelCouncil 面板重试已完成]` handoff notification via Antigravity `agentapi send-message` to cancel any pending 3-minute timer and automatically wake and continue the left main conversation.
- **Breakpoint continuation CLI commands (`retry`, `wait`, `show`) & pre-turn failure persistence**: added `council_dispatch.py retry` (with cross-account model fallback, missing-thread recovery fallback, and write-mode confirmation guard), `wait` (bridges the race when a 3-minute timer fires while a board-triggered retry is already streaming), and `show` (reads full >24 KB retried responses with 0 GPT tokens); pre-turn RPC/network/thread-start errors now persist cleanly to `history.jsonl` with `retry_hint` instead of disappearing from the board.

### Changed
- **Seamless recovery without dropping the overarching task (`rules/AGENTS.md`, `skills/model-council/SKILL.md`, `council_dispatch.py`)**:
  - `dispatch_turn` now performs 1 safe automatic breakpoint retry on transient remote network/5xx drops for read-only turns (preserving partial output if retry fails).
  - Fixed `quota --refresh --prev-account` so same-account quota resets or credit top-ups during the 3-minute wait return `can_continue_gpt: true` (`exit=0`) instead of falsely staying blocked as `unchanged_account`, and enhanced `quota` lock-busy output with `active_dispatch_id` / `wait_hint`.
  - Updated `rules/AGENTS.md` and `SKILL.md` so 3-minute timers carry explicit breakpoint checkpoints (`dispatch_id`, `session_id`, `phase`, remaining workflow steps) and main conversations always resume from the breakpoint upon automatic retry, 3-minute wakeup, or right-panel retry completion without stopping mid-task.
  - Replaced raw `Command failed: python3.12 /Users/...` errors in the quota drawer and sidecar actions with clean path-redacted friendly Chinese error messages (`formatFriendlyCliError`).

## [4.5.0] - 2026-12-12

### Added
- **Rich editorial Markdown, code-block copy & clickable file chips (`council_board/app.js`, `styles.css`)**: single-pass inline tokenizer supporting cross-token emphasis (e.g. `**fix \`a*b\` logic**`), external `https?://` links, 1-click copyable local file/line reference chips (`[file.py:42](/abs/path/file.py#L42)`), code-fence header bars with language labels (`c++`, `c#`, unclosed streaming fences) and 1-click code copy, task checkboxes, 2-level nested lists, strikethrough, and word-boundary italics.
- **Real-time streaming token deltas & cooperative turn cancellation**: `wait_for_turn` now accumulates `item/agentMessage/delta` and `item/plan/delta` chunks for live board streaming (throttled to `>=0.5s` disk writes with idle-quiet trailing flush while keeping full in-memory partial output), distinguishes incomplete commentary-only turns from valid final answers, and supports cooperative `.data/active/cancel-<dispatch_id>.req` cancellation preserving partial output and `resume_hint`.
- **Zero-click visible Codex account-switch detection (`auth_sig`)**: nanosecond `auth.json` signature tracking (`st_mtime_ns:st_size` / `bigint` `mtimeNs:size`) across Python and Node detects external Codex account switches immediately when the panel is visible (zero background probes while hidden) and prevents in-flight turns on a previous account from overwriting a newly switched account's quota cache.
- **Single-connection batch session archiving & full Markdown brief export**: `council_dispatch.py cleanup` supports repeatable `--session` batching over one shared `codex app-server` connection with per-item short `history.lock` windows; `council_board` adds 1-click *"归档其余已结项议题 (N)"*, *"复制完整议题纪要 (Markdown)"*, verdict copy button, independent operation toast bar, runnable copy-resume commands, filter counts/reset, live host theme observer, and keyboard shortcuts (`/` search, `Esc` layered dismiss, `↑/↓` topic navigation).

### Changed
- **O(1) history append + root-whole periodic compaction & dynamic MCP isolation**: replaced full-file rewrite on every turn with `O(1)` newline-verified atomic append + periodic root-coherent compaction (`MAX_HISTORY_ROOTS = 120`, preserving live & `pending_user` roots, pruning orphan `conclude`/`lifecycle` records on both read and compaction), dynamically discovered all configured `[mcp_servers.*]` entries from `config.toml` (`Python 3.9+` compatible) so headless council turns spawn zero unnecessary MCP subprocesses, isolated `app-server` in its own process group for clean teardown, decoupled Node `history` / `quota` / `settings` caches with 30-day expiry tracking, and guarded scoped `resume` against untracked threads.

## [4.4.1] - 2026-12-12

### Changed
- **Demand-driven backend lifecycle reconciliation (`council_board/main.mjs`)**: replaced the permanent 18s background timer loop with a request-driven lifecycle controller (`createLifecycleSyncController`) that performs routine checks on `/api/state` demand (>=60s cooldown), restricts 18s fast follow-ups strictly to `pendingRoots` with per-root `busyRetries` caps, prunes redundant Language Server RPCs on manually archived/hidden sessions, serializes `/api/settings` writes with generation-guarded auto-sync toggling, and registers zero periodic business timers when idle.
- **Visibility-aware single-flight adaptive frontend polling (`council_board/app.js`)**: replaced permanent `2.5s` poll and `1s` ticker intervals with `createBoardPollScheduler`—pausing all business timers and aborting in-flight `/api/state` fetches when hidden (`document.hidden` or `0x0` sidecar iframe bounds), decoupling synchronous `conversationId` resets ahead of hidden/single-flight guards, polling at `1.5s` during live turns and `~4s` when visibly idle, and refreshing `[data-age-ts]` relative timestamps in place across `unchanged` responses.
- **Scoped lifecycle replay & shared-root safety**: prevented conversation-scoped `lifecycle` records from falling back to unrelated conversations sharing a `rootSessionId`, and guarded multi-conversation shared roots against single-scan 3-strike accumulation.

## [4.4.0] - 2026-12-12

### Changed
- **Strict per-conversation board isolation**: `council_board` now binds to the host pane's active Antigravity `conversationId` (`window.sidecar.conversationId` / `app.config.conversationId`), returning only discussions and live turns belonging to that conversation (never leaking records or in-flight banners from other conversations, and isolating ETags and mutation actions per conversation).
- **Per-conversation dispatch locks & active-turn tracking**: `council_dispatch.py` now partitions dispatch locks (`.data/locks/dispatch-<conv>.lock`) and live turn state (`.data/active/turn-<conv>.json`) by Antigravity conversation ID (with a separate `quota.lock` for quota probes), allowing multiple open Antigravity conversations to consult GPT concurrently without blocking each other or clobbering live state.
- **Cross-conversation session guard & terminal inheritance**: `resume` and `conclude` automatically inherit `agy_conversation_id` when invoked manually in a terminal without `ANTIGRAVITY_CONVERSATION_ID`, and reject accidental cross-conversation `--session` references.

## [4.3.0] - 2026-12-12

### Changed
- **Session-scoped `/model-council` opt-in + smart complexity routing**: every new conversation now starts with ModelCouncil **OFF by default** (zero unsolicited GPT dispatches or quota usage). Invoking `/model-council` at conversation start or mid-conversation (or explicitly requesting GPT/Codex/模型议会 collaboration) activates ModelCouncil for the remainder of that conversation—subsequent turns automatically convene GPT for substantive design, research, high-risk/cross-module coding, and delivery review while handling simple Q&A and trivial low-risk edits directly.
- **Skill catalog & subagent activation guards**: updated `SKILL.md` frontmatter `description` (`OPT-IN ONLY`) and `rules/AGENTS.md` to prevent unactivated skill auto-matching, restrict orchestration strictly to the top-level conversation agent (excluding `self` subagents), handle bare `/model-council` readiness confirmation, support single-turn skip and session disable, and re-verify authorization on background timer wakeups.
- **Board onboarding guidance**: updated static and runtime empty-state hints in `council_board` to explain `/model-council` session activation clearly.

## [4.2.0] - 2026-12-12

### Changed
- **Dual-surface peer council canvas**: redesigned the right detail pane on a soft studio canvas with distinct peer surfaces—cool indigo proposal cards (`G`/`C`/`M` monogram) for the Antigravity main model and crisp elevated response cards (`✦` monogram) for GPT Codex, plus semantic consensus decision cards (`agreed` / `compromise` / `pending_user`).
- **Constant-height 38px speaker-aware sticky bar**: added a zero-jitter frosted-glass sticky navigation bar showing interactive round/consensus pills, the currently speaking peer as you scroll mid-document, and quick top/bottom jump buttons (replacing redundant triple navigation and adapting gracefully down to narrow `280px` containers).
- **Renderer-level Markdown readability**: `renderMarkdown()` now promotes standalone bold lines to structured subheadings (`md-subhead`), renders standalone code/path lines as cohesive wrapping code chips (`md-code-line`), preserves interrupted `<ol start="N">` numbering, displays code-fence language labels (`pre[data-lang]`), and preserves blank lines and indentation inside consensus takeaways.
- **Persistent disclosure & narrow-pane resilience**: `<details>` open/closed states persist across background polls and action toggles, and sidebar collapse is scoped to `>= 440px` so narrow single-column viewports never blank out.

## [4.1.0] - 2026-12-12

### Changed
- **Trustworthy round history**: every dispatched turn is numbered continuously (timeouts and errors included; pre-flight quota blocks are not), so a timed-out first round no longer makes the follow-up look like "round 1".
- **Calm failure notes**: the red monospace error box is replaced by a one-line amber note ("本轮在 2m34s 时超时中断，以下是已收到的部分回复"), a one-click "复制续接命令" button, and the raw error folded away.
- **Main-model aware identity**: the speaker line now shows the real model that spoke (e.g. `Claude Opus 5.5 · high`, `gpt-6.3-astra · medium`); colors mark the role (main model vs GPT), not the brand. Each turn keeps the identity recorded at that time, detection failures show "主模型" instead of a fake "Gemini", and `conclude` records the current main model.
- **Lighter reading**: prompt previews are plain text clamped to two lines (no leaked `**` or backticks); only live, abnormal, or pending-decision sessions show a sidebar status dot; scrollbars are thin and appear on hover; the topbar truncates the email before any icon can be clipped.
- **Progress-aware watchdog**: only thread/turn-scoped `item/*` and `turn/*` events count as progress; 180s without progress raises a soft warning, 600s aborts; turn caps relaxed to 900s (read-only) / 1200s (write). Timed-out turns print a `resume_hint` to continue the same thread.

## [4.0.0] - 2026-12-12

### Added
- **Rebranded to `ModelCouncil · 模型议会` (`model-council`)**: Unified plugin manifest, skill (`skills/model-council`), dispatcher (`council_dispatch.py`), and sidecar (`sidecars/council_board`) with automatic one-time non-destructive `.data/` migration from legacy installations.
- **Minimalist Editorial Reading UI**: Redesigned side-pane board inspired by Linear, Claude, and Apple Notes—single-row 38px topbar, calm two-line sidebar items, borderless document-style dialogue stream, `2px` vertical-rule consensus callout, `1.5px` inline SVG icons, hover-reveal copy actions, and zero-width scroll-reveal quick-jump dots & arrows.
- **Smart Expandable Pulse Communication Track**: Automatically expands live bidirectional pulse track with 1-click safe turn cancellation during active dispatches, and collapses to a 1-line dual-model summary once completed.
- **Dual-Model & Reasoning Effort Telemetry**: Displays concrete caller model & effort (`Gemini 4 Carbon · high`, `Gemini 4 Neon · medium`) alongside GPT model & effort (`gpt-6.3-astra · high`, `gpt-6.2-sol · medium`).
- **Quota-Saving Model Strategies (`auto` / `balanced` / `fixed`)**: Dynamic `model/list` catalog cascade supporting accounts without `gpt-6.3-astra` and secondary coding model downgrade.
- **Automatic Lifecycle Sync & Anti-Stall Watchdog**: Background archive/delete synchronization with Antigravity conversations, 180s zero-event stream idle watchdog, 15s terminal heartbeats, and 3-OS GitHub Actions CI (`ubuntu-latest`, `macos-latest`, `windows-latest`).
