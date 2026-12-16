<div align="center">

<img src="./assets/logo.svg" width="76" height="76" alt="ModelCouncil Logo" />

# ModelCouncil

**Heterogeneous Dual-Model Peer Debate, Consensus Co-Design & Adversarial Review Plugin for Google Antigravity**

[![CI](https://github.com/NathanielbeeLee/model-council/actions/workflows/ci.yml/badge.svg)](https://github.com/NathanielbeeLee/model-council/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-4.7.0-4f46e5.svg)](./CHANGELOG.md)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-0d9488.svg)](#installation)
[![License: MIT](https://img.shields.io/badge/License-MIT-15803d.svg)](./LICENSE)

[简体中文](./README.md) · **English**

</div>

---

![ModelCouncil Light & Dark Preview](./assets/preview.png)

## Why ModelCouncil?

Every frontier model family has distinct cognitive strengths and blind spots:

- **Gemini (`Carbon` / `Neon`)** excels at user-intent alignment, product & UI intuition, and architectural simplicity, while occasionally under-guarding rare cross-file or concurrency edge cases.
- **GPT Codex (`gpt-6.3-astra` / `gpt-6.2-sol` / `gpt-6.1-terra` / `gpt-6-luna`)** excels at formal state-machine verification and defensive boundary hunting, while occasionally over-engineering redundant abstractions.

Instead of treating GPT as a one-way task dump, **ModelCouncil** establishes a `/swarm`-inspired **peer council with mutual burden of proof** directly inside Google Antigravity: GPT must prove a concrete failure trigger before adding complexity, and Gemini must prove its leaner design covers that risk before trimming it.

---

## Key Features

0. **Session-Scoped Opt-In, Per-Conversation Record Isolation & Smart Routing**
   - **Strict Per-Conversation Isolation & Per-Account Concurrency Control**: Each Antigravity conversation sees only its own council discussions, live in-flight status, and consensus records—while crash-safe per-account OS slot locks control max concurrent GPT sessions independently per account (default `1`, configurable globally and per account up to `6` in `⚙` settings; different accounts never block each other). The board topbar displays live running/queued session counts across open conversations without leaking cross-conversation content, and queued turns provide **Start Now (Limit +1)** and **Bypass Once** controls right inside the panel.
   - **OFF by Default in Every New Conversation**: Never calls GPT or consumes quota unless you opt in within that conversation.
   - **Enable Once, Auto-Route Thereafter**: Type `/model-council` (at the start or mid-conversation) or ask to discuss/review with GPT to enable ModelCouncil for that conversation. Subsequent turns automatically convene GPT for substantive design, research, high-risk/cross-module coding, and pre-delivery review while answering simple Q&A and trivial edits directly. Say *"skip GPT this turn"* to bypass once, or *"disable ModelCouncil"* to turn it off for the rest of the session.

1. **Dual-Surface Council Board (`模型议会`)**
   - Persistent **Left-List + Right-Detail split layout** (`>= 440px`), distinct main-model indigo proposal surfaces vs. crisp GPT response cards, semantic consensus decision cards, and a **constant-height 38px speaker-aware sticky round bar** with top/bottom jump controls, 1-click code-fence & file-path chip copy, live token-delta streaming, full Markdown topic brief export, and keyboard shortcuts (`/` search, `Esc` dismiss, `↑/↓` sidebar navigation).
   - **Transparent Dual-Model Telemetry**: Shows exact models and reasoning efforts on both sides of every round (e.g., `Claude Opus 5.5 · high` / `Gemini 4 Carbon · high ⇄ gpt-6.3-astra · high`).
   - **Smart Expandable Pulse Track**: Auto-expands live bidirectional communication pulse & 1-click `Cancel` button during active turns; collapses cleanly to a 1-line summary once settled.

2. **Adaptive Model Catalog & Quota-Saving Routing Strategies**
   - Dynamically queries your account's `model/list` catalog (automatically cascading across available models if `gpt-6.3-astra` is absent on Plus/single-account plans).
   - Built-in Settings popover (`auto` flagship / `balanced` flagship-for-debate + secondary-model-for-coding / `fixed` chosen model).

3. **Native Official `codex app-server` Connection & 3-Minute Fallback**
   - Drives your local official OpenAI Codex CLI (`codex app-server`) directly over stdio JSON-RPC—no third-party reverse-proxy gateways required, and `~/.codex/auth.json` is never modified.
   - Displays active account email and multi-bucket 5h / 7d official rate limits, with automatic zero-click visible quota refresh whenever `~/.codex/auth.json` changes (guarded against stale cross-account cache overwrites). On network drops or quota exhaustion (`exit=10`), preserves breakpoint context, supports 1-click **Retry** directly on the failed turn inside the `模型议会` panel (automatically waking and continuing the left main conversation once GPT finishes so you never have to wait out the 3-minute timer), or seamlessly resumes from the breakpoint after the 3-minute check without dropping the overarching task.

4. **Automatic Conversation Archive/Delete Sync, Quiet Idle Sleep & Anti-Stall Watchdog**
   - Automatically syncs archive/unarchive states via single-connection batch RPCs (plus 1-click *"Archive settled topics"* in the panel) and hides deleted Antigravity conversations (after 3 consecutive local confirmations, without overriding manual user archives).
   - **Quiet Idle Lifecycle & O(1) Storage**: `codex app-server` and the Python dispatcher run strictly on-demand (`0` idle processes, automatically disabling configured external MCP subprocesses during headless council turns) with `O(1)` atomic history appends and periodic root-whole compaction. When the `council_board` pane is closed or hidden, the frontend runs zero poll or live-clock timers; when visible and idle it checks approximately every 4s (switching to 1.5s during live turns), and when no lifecycle verification is pending the backend schedules zero periodic business timers or Language Server RPCs.
   - Built-in **180s soft progress warning / 600s zero-event stream watchdog**, **15s live stderr heartbeats**, process-group cleanup, and cooperative turn cancellation preserving partial progress.

---

## Installation

### Prerequisites
- **Google Antigravity** IDE
- **Node.js >= 18**
- **Python >= 3.9** (compatible with macOS system Python 3.9 through Python 3.13+; 100% Python standard library, **zero `pip` dependencies**, cross-platform on macOS / Linux / Windows)
- **Official OpenAI Codex CLI (`@openai/codex`)** or **ChatGPT / Codex Desktop** (authenticated once via `codex login`)

### Clone & Enable

```bash
# macOS / Linux
git clone https://github.com/NathanielbeeLee/model-council.git "$HOME/.gemini/config/plugins/model-council"

# Windows (PowerShell)
git clone https://github.com/NathanielbeeLee/model-council.git "$HOME\.gemini\config\plugins\model-council"
```

Confirm **ModelCouncil · 模型议会** is enabled in Antigravity's **Customizations / Plugins** page. Each new conversation starts with ModelCouncil off by default—enter `/model-council` (or explicitly ask to discuss with GPT) whenever you want to enable peer collaboration for that conversation. To update later:

```bash
git -C "$HOME/.gemini/config/plugins/model-council" pull --ff-only
```

---

## Verification & Tests

```bash
COUNCIL_DIR="$HOME/.gemini/config/plugins/model-council"

python3 "$COUNCIL_DIR/skills/model-council/scripts/council_dispatch.py" doctor
python3 "$COUNCIL_DIR/skills/model-council/scripts/test_council_regression.py" -v
node --test "$COUNCIL_DIR/sidecars/council_board/test_board.mjs"
```

## License

Released under the [MIT License](./LICENSE).
