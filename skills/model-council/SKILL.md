---
name: model-council
description: >-
  OPT-IN ONLY (OFF by default in every new conversation). Coordinate official local OpenAI Codex
  (`codex app-server`: `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-luna`, etc.) with
  the active Antigravity main model ONLY when the user explicitly invokes `/model-council`,
  explicitly requests GPT/Codex/模型议会 collaboration, or has already enabled ModelCouncil earlier
  in this same conversation and the current task qualifies by risk/complexity. Never activate from
  task complexity alone, quoted examples, plugin usage questions, OpenAI SDK coding, or subagents.
---

# ModelCouncil · 模型议会 (v4.5 · Session-Scoped Opt-In Peer Co-Design Edition)

## 0. Mandatory Session-Scoped Activation Gate

This skill is **session-scoped and OPT-IN ONLY** (governed by `rules/AGENTS.md`):

- **Default OFF**: Every new conversation starts with ModelCouncil **OFF**. Reading this file or facing a complex task **never** activates ModelCouncil on its own.
- **How a Conversation Enables It (`Session = ON`)**: Once the user invokes `/model-council` (at conversation start or mid-conversation) or explicitly asks to discuss/review/collaborate with GPT, Codex, or 模型议会, ModelCouncil becomes **ON** for the rest of that conversation (until the user disables it).
- **Smart Complexity Routing While `ON`**: On the explicit invocation turn, dispatch GPT for the user's actionable task (or if bare `/model-council` with no task yet, briefly confirm readiness without dispatching). On subsequent turns in that enabled conversation, automatically convene GPT for substantive research, architecture/feature/UI design, cross-module or high-risk coding, and pre-delivery review—while handling simple Q&A, command lookups, and low-risk `<20`-line deterministic edits directly without calling GPT.
- **Top-Level Agent Only**: Subagents (`invoke_subagent`, including `TypeName="self"`) and workflow workers must **never** dispatch ModelCouncil; all mandatory steps below apply **only** to authorized top-level turns.

## Entrypoints & Built-In Council Board

- **Official App-Server Dispatcher**: Resolve `scripts/council_dispatch.py` relative to this `SKILL.md` directory (default global install: `"$HOME/.gemini/config/plugins/model-council/skills/model-council/scripts/council_dispatch.py"`).
- **In-Antigravity Peer Council Board**: `[模型议会](sidecar://model-council/council_board/)`
  - Minimalist editorial **Left-List + Right-Detail split view** (`>= 440px`), displaying the **real active GPT account** (e.g. `dev@example.com · TEAM`), official direct status indicator, model-aware multi-bucket rate-limit bars, **`⚙` model routing & lifecycle sync popover**, **auto-expanding live pulse communication track** (collapsing to a clean 1-line summary on completed sessions), **exact Gemini & GPT models + reasoning effort**, **floating scroll-reveal quick-jump dots/arrows**, and **clean editorial consensus takeaways (`conclude`)**.
  - Surface `[模型议会](sidecar://model-council/council_board/)` once on the first GPT interaction in a conversation (default does not pop open Codex Desktop; pass `--open-desktop` only on explicit user request).
- **Prompt Templates**: [prompt-templates.md](./references/prompt-templates.md)
- **Visual Asset Generation**: Always use Antigravity's native `image-generator` subagent.

---

## 1. Dual-Model Cognitive Complementarity

| Dimension | **Main model (Gemini / Claude / …) — 意图对齐与化繁为简** | **GPT (`Astra` / `Sol` / `Terra` / `Luna`) — 严谨机制与边界猎手** |
| :--- | :--- | :--- |
| **Strength** | 读懂用户真实意图、产品/交互审美直觉、全局化繁为简、清晰直白归纳技术取舍 | 形式化状态机与字段契约推演、并发/锁/幂等/异常回滚盲区捕捉、严苛交叉找茬 |
| **Blind Spot to Guard** | 对极端并发或跨文件隐式契约偶尔偏乐观（靠 GPT 防御性推演兜底） | 表达偏晦涩机械、易防御过度叠床架屋（靠 Gemini 反向质询裁剪与清晰归纳） |
| **Mutual Burden of Proof** | 否决/裁剪 GPT 提议的防护机制前，必须说明**轻量方案如何覆盖该具体风险** | 提议新增任何机制/抽象前，必须指明**具体触发条件、失败后果，以及为何更简方案不够** |

---

## 2. `/swarm`-Style Full-Lifecycle Peer Council Flow

Always use the **latest returned `session_id`** when calling `resume` or `conclude` (so any auto-forked continuation preserves full context, while `root_session_id` groups the entire thread on the board):

1. **Round 1 — 立论对撞 (`discuss` or `plan-audit`, `--phase 立论对撞`)**:
   - Never forward the user's raw prompt empty-handed. State the user's goal, Gemini's concrete design proposal, trade-offs, and explicit anti-bloat boundaries; ask GPT to hunt failure modes and challenge assumptions.
2. **Round 2 — 交锋反刍 (`resume --session <latest_sid> --phase 交锋反刍`)**:
   - **Mandatory** whenever ANY of these 3 objective conditions holds:
     1. **Substantive Design Change**: GPT's feedback alters state transitions, API/DB contracts, data structures, permissions, concurrency handling, or user-visible behavior (even if Gemini agrees—the revised plan must be re-verified!).
     2. **Unresolved Concrete Risk**: GPT demonstrated a specific failure scenario not yet proven safe.
     3. **Trimming Disputed Mechanism**: Gemini plans to cut or simplify a mechanism GPT recommended and must verify the leaner alternative leaves no P0/P1 hole.
   - *Fast-path 1-round close*: Allowed only when GPT confirms the original plan with at most deterministic local fixes that do not alter contracts.
3. **Round 3 Budget & Deadlock Resolution (`resume`, max 3 rounds per issue)**:
   - Enter Round 3 **only** if Round 2 produced a **new counter-example** breaking the revised design or a **new untested alternative** (never burn Round 3 repeating arguments).
   - After 3 rounds: resolve code facts by running inspections/tests; pick the simplest design satisfying proven constraints; escalate genuine product/UX trade-offs via `ask_question` (and record `conclude --verdict pending_user`); **never** paper over unresolved data-safety or permission risks as "agreed".
4. **Consensus Takeaway on the Board (`conclude --session <latest_sid> --expected-dispatch-id <LATEST_DID>`)**:
   - Every settled discussion (or user-escalation checkpoint) writes a 0-token takeaway to `模型议会` (using independent `history.lock`, never blocked by other long-running sessions, and guarded against stale conclusions via `--expected-dispatch-id`; only run `conclude` when the preceding turn printed `history_saved: true`). Lead directly with the crisp 1-sentence conclusion on the first line (avoid redundant prefixes or meta-labels), followed by concise bullet points for adopted safeguards and trimmed complexity.
5. **Coding, Mid-Task Re-Consultation & Independent `review`**:
   - **Coding Execution**: Keep at most **1** serial Codex stream per conversation (`run -s workspace-write` carrying the settled consensus brief, or `resume --session <latest_sid> -s workspace-write --phase 编码协同`; write-mode turns never auto-replay once started); fan out parallel modules to **Gemini Neon** (`invoke_subagent(Model="flash")`) or `run_workflow`. Maintain `<Artifact Directory Path>/scratch/council-handoff.md` on long multi-stage tasks.
   - **Mid-Task Re-Consultation (`resume --session <latest_sid> --phase 执行磋商`)**: Trigger whenever real code invalidates a key design assumption, runtime/test behavior contradicts agreed expectations for unclear reasons, or fixing a bug requires breaking agreed file/contract boundaries.
   - **Pre-Delivery Independent Review (`review`)**: Always run in a **fresh read-only thread** before final delivery (automatically supports Git diffs in Git repos, directory file review in non-Git directories, or targeted `--path <file_or_dir>` review), then summarize clearly for the user.

---

## 3. Adaptive Model & Quota-Saving Strategy Routing

`council_dispatch.py` queries the active account's live `model/list` catalog and resolves models in priority order: **explicit CLI `-m / -e` > user `.data/settings.json` (`⚙` settings in panel) > dynamic account catalog cascade**.

- **Omit `-m` and `-e` by default** so the user's saved strategy (`auto` flagship, `balanced` flagship-for-debate + secondary-model-for-coding to save quota, or `fixed` single model) works seamlessly—even on accounts without `gpt-6.3-astra`!
- Pass `-m <slug_or_alias>` / `-e <effort>` **only** when the user explicitly requests a specific model/effort or when a task specifically needs `500k` whole-repo context (`-m auto-sol`) while strategy is `auto`.

| Strategy (`settings.json`) | Research / Debate / Independent `review` | Scoped Coding (`run` / write `resume`) | Best For |
| :--- | :--- | :--- | :--- |
| **`auto` (默认自动旗舰)** | Highest available flagship (`Astra` → `Sol` → `Terra` → `Luna` → account default), `high` | Highest available flagship, `high` | 多账号或旗舰额度充裕用户 |
| **`balanced` (省流均衡)** | Highest available flagship, `high` | Secondary quota-saving model (`Sol` / user-chosen secondary), `medium` | 单账号或希望把好钢用在设计/终审刀刃上的用户 |
| **`fixed` (指定固定模型)** | User's chosen `fixed_model` | User's chosen `fixed_model` | 明确锁定如 `gpt-6.2-sol` 全程省额度的用户 |

---

## 4. Mandatory 3-Minute Account Switch & Fallback Protocol (`exit=10`)

Never modify `~/.codex/auth.json` or account-switcher storage yourself. When `council_dispatch.py` exits with **`10`** (`status=quota_exhausted`):

1. **Start Non-Blocking 3-Minute Timer** (never use `ask_question`, which blocks indefinitely):
   - Call `schedule(DurationSeconds=180, TimerCondition="any", Prompt="ModelCouncil 3-minute account-switch wait finished. First re-verify ModelCouncil Session is still ON and this pending task was not skipped (SKIP) by the user; if disabled or skipped, continue with the main model only without calling council_dispatch.py. Otherwise inspect workspace state (git status --short + git diff in Git repos, or target files in non-Git dirs), then run council_dispatch.py quota --refresh --prev-account <ACCOUNT_FP> -m <RESOLVED_MODEL>: continue with GPT if switched to an account with quota, otherwise finish seamlessly with the current main model.")`.
   - Tell the user clearly which GPT account (`<account_label>`, e.g. `dev@example.com`) hit its quota limit and `<next_reset_local>` (3 minutes to switch local Codex account via e.g. `Cockpit Tools` native mode or `codex login`, or reply `继续` to skip waiting; auto-continues with Carbon/Neon on timeout) and **end the turn**.
2. **On Wakeup**:
   - **First re-verify** `Session` is still `ON` and the user did not ask to skip GPT for this task during the wait; if disabled or skipped, finish directly with the current main model without calling `council_dispatch.py`.
   - Otherwise inspect workspace state (`git status --short`, `git diff`, and `git diff --cached` in Git repos; modified target files and `scratch/council-handoff.md` in non-Git workspaces).
   - Run `council_dispatch.py quota --refresh --prev-account <ACCOUNT_FP> -m <RESOLVED_MODEL>`: resume GPT if `can_continue_gpt: true`; if `quota` exits `10` (account unchanged or new account also exhausted), **do not start a second 180s timer**—finish immediately and seamlessly with the current main model.

---

## 5. Standard Commands

Set `COUNCIL_PY` to `scripts/council_dispatch.py` inside this skill's directory (default `"$HOME/.gemini/config/plugins/model-council/skills/model-council/scripts/council_dispatch.py"`):

```bash
COUNCIL_PY="$HOME/.gemini/config/plugins/model-council/skills/model-council/scripts/council_dispatch.py"

# 0. Official-direct audit, live account/quota check & model strategy configuration
python3 "$COUNCIL_PY" doctor
python3 "$COUNCIL_PY" quota
python3 "$COUNCIL_PY" settings --strategy balanced --secondary-model gpt-6.2-sol

# 1. Round 1 — 立论对撞 (returns session_id <SID> and dispatch_id <DID>)
cat <<'EOF' | python3 "$COUNCIL_PY" discuss \
  -C /abs/path/to/project --title "[功能设计] 订单状态流转与幂等设计" --phase "立论对撞" -
<Gemini 方案主张 + 核心取舍 + 举证要求>
EOF

# 2. Round 2 — 交锋反刍 / 执行期回炉磋商 (always pass latest session_id)
cat <<'EOF' | python3 "$COUNCIL_PY" resume \
  --session <LATEST_SID> --phase "交锋反刍" -
<采纳的硬伤最小改法 + 对重型建议的轻量替代方案与风险覆盖证明>
EOF

# 3. 共识落槌上板 (0 tokens, first line states the core conclusion directly)
cat <<'EOF' | python3 "$COUNCIL_PY" conclude \
  --session <LATEST_SID> --expected-dispatch-id <LATEST_DID> --stance "共识落槌" --verdict agreed -
采用双锁分离架构与状态幂等校验，兼顾零阻塞落槌与并发安全。
- 采纳的防护与修复：...
- 精简与取舍：...
EOF

# 4. 编码协同 + 交付前独立新线程终审（支持 Git 仓库、非 Git 目录全量或 --path 指定路径）
cat <<'EOF' | python3 "$COUNCIL_PY" run \
  -C /abs/path/to/project --title "[编码协同] 实现核心模块与校验" -s workspace-write -
<已收敛共识摘要 + 文件边界 + 防膨胀约束 + 验证命令>
EOF

python3 "$COUNCIL_PY" review \
  -C /abs/path/to/project --title "[独立终审] 交付前核心链路审查" \
  "重点排查：真实逻辑/并发 Bug、跨模块字段契约不一致、未兜底异常与未跟踪遗漏文件；忽略纯风格偏好。"

# 5. 外部引用文档注入 (--context-file) 与手动会话归档/本地清理 (cleanup)
python3 "$COUNCIL_PY" discuss \
  -C /abs/path/to/project --context-file /abs/path/to/external-spec.md "结合附带规格文档核验状态流转"

python3 "$COUNCIL_PY" cleanup --session <ROOT_SID> --action archive
```

## Security, Anti-Stall & Hygiene Guardrails

- **Anti-Stall Execution (`NotificationTimeoutSeconds` + Idle Watchdog)**:
  - Always pass `NotificationTimeoutSeconds=90` on `run_command` when dispatching `council_dispatch.py` (`discuss`, `plan-audit`, `resume`, `run`, `review`) or external verification tools so Antigravity never sits silent indefinitely if a subprocess stalls.
  - `council_dispatch.py` emits live 15s stderr heartbeats (`[+15s] state=...`), counts only thread/turn-scoped `item/*` and `turn/*` events as progress, raises a soft warning after 180s without progress, aborts after `--idle-timeout` (default 600s) without progress, and caps turns at 900s (read-only) / 1200s (write). **Do not pass short `--timeout` values** for normal work—long audits legitimately stream for several minutes. It also handles `SIGTERM` (including the panel's `终止` button) by calling `turn/interrupt` and releasing `dispatch.lock`.
  - When a turn times out or is interrupted, the output contains `resume_hint:`; continue the same thread with `resume --session <sid> "接续上一轮未完成的分析，保留已有结果，继续输出剩余内容。"` instead of starting over. Never auto-retry write-mode turns; inspect the workspace first.
- **Sensitive Output Redaction**: Always strip real database passwords, kubeconfigs, API keys, bearer/CSRF tokens, private keys, and unrelated public/source IPs before sending prompts, logs, or `--context-file` attachments to Codex (`council_dispatch.py` also enforces automatic secret pattern redaction and blocks protected directories like `.ssh`, `.aws`, `.kube`, `.codex`, `.git`, `.data`, and `.env*`).
- **Maintainer Two-Way GitHub Sync (When Evolving `model-council` Itself)**:
  - When modifying this plugin itself (note: in a Git repo, use `review --path .` for full-repo review or `review --uncommitted` for uncommitted diffs), check whether maintainer auto-sync is explicitly enabled via `git -C <PLUGIN_ROOT> config --local --bool modelcouncil.autoPush` (`true`).
  - Only when `modelcouncil.autoPush` is `true`, on branch `main`, after passing `test_council_regression.py` + `node --test test_board.mjs`, verifying `git ls-files -- .data` is empty, and scanning `git diff --cached` for zero personal paths/emails/tokens, stage the specific modified files, commit cleanly, and `git push origin main` (never `--force`) so local Antigravity and GitHub stay synchronized.
