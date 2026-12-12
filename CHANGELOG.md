# Changelog

All notable changes to **ModelCouncil · 模型议会** are documented in this file.

## [4.0.0] - 2026-12-12

### Added
- **Rebranded to `ModelCouncil · 模型议会` (`model-council`)**: Unified plugin manifest, skill (`skills/model-council`), dispatcher (`council_dispatch.py`), and sidecar (`sidecars/council_board`) with automatic one-time non-destructive `.data/` migration from legacy installations.
- **Minimalist Editorial Reading UI**: Redesigned side-pane board inspired by Linear, Claude, and Apple Notes—single-row 38px topbar, calm two-line sidebar items, borderless document-style dialogue stream, `2px` vertical-rule consensus callout, `1.5px` inline SVG icons, hover-reveal copy actions, and zero-width scroll-reveal quick-jump dots & arrows.
- **Smart Expandable Pulse Communication Track**: Automatically expands live bidirectional pulse track with 1-click safe turn cancellation during active dispatches, and collapses to a 1-line dual-model summary once completed.
- **Dual-Model & Reasoning Effort Telemetry**: Displays concrete caller model & effort (`Gemini 4 Carbon · high`, `Gemini 4 Neon · medium`) alongside GPT model & effort (`gpt-6.3-astra · high`, `gpt-6.2-sol · medium`).
- **Quota-Saving Model Strategies (`auto` / `balanced` / `fixed`)**: Dynamic `model/list` catalog cascade supporting accounts without `gpt-6.3-astra` and secondary coding model downgrade.
- **Automatic Lifecycle Sync & Anti-Stall Watchdog**: Background archive/delete synchronization with Antigravity conversations, 180s zero-event stream idle watchdog, 15s terminal heartbeats, and 3-OS GitHub Actions CI (`ubuntu-latest`, `macos-latest`, `windows-latest`).
