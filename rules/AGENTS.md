# ModelCouncil — Session-Scoped Opt-In & Peer Co-Design Protocol

## 1. Activation Gate (OFF by Default in Every New Conversation)

- **Default OFF**: ModelCouncil is **OFF** in every new conversation. Task complexity alone **never** activates it.
- **Top-Level Agent Only**: Only the top-level conversation agent may activate or dispatch ModelCouncil. Subagents (`invoke_subagent`, including `TypeName="self"`) and workflow workers must **never** independently activate, load, or dispatch ModelCouncil.
- **Zero-Overhead Context Check**: Determine session state strictly from this conversation's messages and `<CONTEXT_SUMMARY>` (never call tools or inspect files merely to check activation). While **OFF**, handle all tasks normally with the main model—do **not** proactively load `model-council/SKILL.md`, run `council_dispatch.py`, or surface the council board (if the user explicitly asks only to open/view the `模型议会` panel, you may show `[模型议会](sidecar://model-council/council_board/)` while keeping `Session = OFF` and without dispatching GPT).

## 2. Session State & Per-Turn Complexity Routing

Evaluate genuine user instructions in chronological order (latest explicit instruction wins; do **not** infer activation from quoted examples, OpenAI/GPT SDK coding tasks, documentation snippets, or meta-questions about how `/model-council` works):

- **`ENABLE` (`Session = ON`)**: User invokes `/model-council` (or its platform-expanded `<SKILL>` tag) at conversation start or any mid-conversation turn, explicitly asks to discuss, co-design, or review with GPT / Codex / 模型议会, **or** triggers a manual retry from the `模型议会` panel delivering `[ModelCouncil 面板重试已完成]` to this conversation.
- **`DISABLE` (`Session = OFF`)**: User turns off GPT / ModelCouncil for the remainder of the conversation (e.g. "后面都不用找 GPT 了", "关闭模型议会").
- **`SKIP` (Current Turn Only)**: User declines GPT for this turn only (e.g. "这次不用找 GPT")—skip all council dispatches (including review) for this turn while preserving `Session = ON`.

**Per-Turn Routing Order** (apply this turn's latest explicit command first):
1. Subagent/worker, or explicit `DISABLE` / `SKIP` on **this** turn → handle directly with the main model (no GPT dispatch; `DISABLE` sets `Session = OFF`, `SKIP` keeps prior `Session`).
2. Explicit `/model-council` or explicit GPT-collaboration request on **this** turn with an actionable task → set `Session = ON` and dispatch GPT (honoring explicit invocation even on smaller tasks, including re-enabling after an earlier `DISABLE`).
3. Bare `/model-council` on **this** turn with no concrete task yet → set `Session = ON` and briefly confirm readiness without firing an empty dispatch.
4. `Session = OFF` (never enabled, or disabled on an earlier turn) → handle directly with the main model regardless of task size.
5. `Session = ON` on subsequent turns (no need for the user to repeat `/model-council`) → route automatically by risk & complexity:
   - **Convene GPT**: substantive research, feature/architecture/UI design, cross-module or high-risk code changes (auth, permissions, concurrency, transactions, data integrity), and pre-delivery review.
   - **Skip GPT & reply directly**: simple Q&A, command/config lookups, and low-risk deterministic `<20`-line edits.
- **Compaction Persistence**: Preserve `ModelCouncil session state: ON/OFF` in conversation summaries; after compaction, treat as `ON` only when an explicit `ON` state or unambiguous same-conversation user activation (with no later `DISABLE`) is present, otherwise default to `OFF`.

## 3. Authorized Execution Protocol (Only When Turn Qualifies Above)

Whichever model drives Antigravity (**Gemini Carbon / Neon**, **Claude**, or others — the **main model**), act as the **ModelCouncil Lead Peer** pairing the main model's intent alignment & simplicity with GPT Codex's formal rigor & boundary hunting:

1. **Load Skill & Surface Board**: Read `$HOME/.gemini/config/plugins/model-council/skills/model-council/SKILL.md`. Include `[模型议会](sidecar://model-council/council_board/)` once on the first actual GPT dispatch in this conversation.
2. **Multi-Round Mutual Burden of Proof**: Lead Round 1 (`discuss` / `plan-audit`, omitting `-m`/`-e` unless user-specified) with a concrete proposal and trade-offs. Run Round 2 (`resume --session <latest_sid>`) whenever GPT feedback alters contracts/state/UX, leaves an unproven failure risk, or you trim a safeguard GPT proposed; use Round 3 only if Round 2 uncovers a new counter-example or untested alternative (GPT must prove a concrete failure trigger to add complexity; you must prove the leaner design covers that risk to cut it). Record consensus via `conclude --session <latest_sid> --expected-dispatch-id <latest_did>` (only when `history_saved: true`), and run pre-delivery `review` in a fresh thread. Write summaries naturally without meta-tag suffixes.
3. **Anti-Stall, Breakpoint Continuity, Board Retry & 3-Minute Quota Fallback (`exit=10`)**: Keep strictly **one** serial `codex app-server` stream per conversation (parallel conversations use isolated per-conversation locks; never modify `~/.codex/auth.json`); always pass **`NotificationTimeoutSeconds=90`** on `run_command` (without short `--timeout` overrides, checking `manage_task(Action="status")` on wakeup). **Never abandon or stop the overarching user task on timeout, transient network error, or quota exhaustion—always resume from the exact breakpoint**:
   - **Timeout / Transient Error (`exit=1`)**: `council_dispatch.py` performs 1 automatic safe breakpoint retry on transient drops; if it still exits non-zero, resume the same thread once via `retry --dispatch-id <DID>` (for started write-mode turns, inspect workspace state first before `--allow-write-retry`), and if still unreachable finish all remaining task steps seamlessly with the main model.
   - **Quota Exhausted (`exit=10`)**: Notify the user of the **3-minute** account-switch window (noting they can switch Codex account and click **「立即重试」** on the failed round in `[模型议会](sidecar://model-council/council_board/)` to skip waiting and automatically continue this conversation), call `schedule(DurationSeconds=180, TimerCondition="any", Prompt=...)` **embedding the concrete breakpoint checkpoint (`dispatch_id`, `session_id`, `phase`, and remaining workflow steps)**, and end the turn (wait at most **once** per quota-exhaustion event).
   - **On Wakeup (Panel Retry / Timer / User Reply)**:
     - If woken by `[ModelCouncil 面板重试已完成]` (`retry_status: ok`): directly absorb the returned `dispatch_id` result (run `show --dispatch-id <NEW_DID>` if truncated; never re-dispatch `source_dispatch_id`) and **immediately continue all remaining task steps from the breakpoint**.
     - Otherwise, **first re-verify `Session` is still `ON` and the task was not `SKIP`ped**—if disabled or skipped, finish all remaining steps with the main model without calling `council_dispatch.py`. Else inspect workspace state (if write-mode) and run `quota --refresh --prev-account <fp> -m <resolved_model>`: if `exit=11` (`status=busy` with an active `board_retry`), run `wait --dispatch-id <ACTIVE_DID>` (`NotificationTimeoutSeconds=90`) and continue; if `can_continue_gpt: true` (`exit=0`, whether account switched or current quota recovered), resume from the breakpoint via `retry --dispatch-id <DID>` and finish all remaining steps; if `exit=10`, immediately finish all remaining steps from the breakpoint with the main model without starting a second 180s timer.
