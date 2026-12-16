<div align="center">

<img src="./assets/logo.svg" width="76" height="76" alt="ModelCouncil Logo" />

# ModelCouncil · 模型议会

**为 Google Antigravity 打造的异构双模型对等思辨、共识共创与交叉终审插件**

[![CI](https://github.com/NathanielbeeLee/model-council/actions/workflows/ci.yml/badge.svg)](https://github.com/NathanielbeeLee/model-council/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-4.7.0-4f46e5.svg)](./CHANGELOG.md)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-0d9488.svg)](#安装指南)
[![License: MIT](https://img.shields.io/badge/License-MIT-15803d.svg)](./LICENSE)

**简体中文** · [English](./README.en.md)

</div>

---

![ModelCouncil Light & Dark Preview](./assets/preview.png)

## 为什么做 ModelCouncil（模型议会）？

单一模型再强，也有天然的认知惯性：

- **Gemini (`Carbon` / `Neon`)** 擅长读懂用户真实意图、交互与审美直觉、全局化繁为简，但在极端并发或跨文件隐式契约上偶尔偏乐观；
- **GPT Codex (`gpt-6.3-astra` / `gpt-6.2-sol` / `gpt-6.1-terra` / `gpt-6-luna`)** 擅长严苛形式化状态机推演、抓并发/幂等/异常回滚盲区，但容易防御过度、叠床架屋。

**ModelCouncil** 不是把任务单向甩给另一个模型，而是在 Antigravity 内部建立**类 `/swarm` 的双向举证议会机制**——任何一方主张新增防护机制，必须指明具体触发条件与失败后果；任何一方主张裁剪复杂度，必须证明轻量方案已覆盖该风险，最终沉淀为清晰可读的共识结论。

---

## 核心特性

### 0. 会话级按需开启 + 会话级记录严格隔离（零无端打扰、零串记录）
- **一会话一独立记录池 + 分账号并发控制与实时运行计数**：`模型议会` 面板通过 Antigravity 会话 ID 与当前窗口对话严格绑定，互不串记录；底层采用**按账号隔离的 OS 并发槽位池**（默认单账号串行 `1`，可在面板 `⚙` 独立配置默认上限及每个 GPT 账号的专属并发上限 `1–6`，不同账号互不阻塞）。顶栏实时显示当前账号及全机运行中的 GPT 会话数（零跨会话内容泄漏）；当某账号并发已满时，新任务自动进入**排队等待**并在前序结束后自动启动，也可在右侧面板直接点击 **「立即开始（上限+1）」** 持久调高该账号上限，或点击 **「仅本次插队」** 临时运行。
- **新会话默认静默关闭**：任何新对话若从未输入 `/model-council`，也未口头提及“与 GPT 讨论 / 用模型议会”，主模型全程自行处理，**绝不擅自拉起 GPT 或消耗额度**。
- **一次开启，全会话智能分流**：在会话开头或中途任意一轮输入 `/model-council`（或明确要求与 GPT 讨论）后，当前会话即进入**议会激活态**——后续轮次无需重复敲 `/model-council`，主模型会自动对**方案调研、功能/UI 设计、跨模块或高风险编码、交付前终审**召集 GPT 互辩，而对**日常简单问答与低风险小改**直接回复。
- **收放自如**：激活后某轮说“这次不用找 GPT”可单次跳过；说“后面不用找 GPT 了 / 关闭模型议会”可随时退回静默模式。

### 1. 双席位对话画布与吸顶导航「模型议会」内置看板
- **常驻左右双栏（`>= 440px` 不跳页）**：左侧两行极简议题列表（带简洁类型标签与浮起选中态），右侧微灰阅读画布区分**主模型靛蓝提案席**与 **GPT 纯白回辩席**（支持一键临时收起左栏）；在 `450px` 紧凑边栏下首屏即可同时读到**议题、语义化共识决议卡与第一轮对话正文**。
- **双端真实模型与推理强度透明呈现**：自动识别并展示每一轮双方真实使用的模型与推理强度（如 `Claude Opus 5.5 · high` / `Gemini 4 Carbon · high ⇄ gpt-6.3-astra · high`）。
- **智能伸缩沟通流**：**进行中**自动展开双向细线脉冲拓扑与一键 `终止` 按钮；**已结束**自动收敛为清爽单行摘要，点击随时展开通信拓扑。
- **恒定 38px 发言人感知吸顶栏与富文本精排**：滚动长文时顶部毛玻璃常驻展示**轮次胶囊、当前正在阅读的发言模型徽章**与置顶 `↑` / 置底 `↓` 直达按钮；内置代码块一键复制、文件路径徽章点击即复制、实时流式增量回复渲染、一键导出完整议题纪要（Markdown）及键盘快捷导航（`/` 搜索、`Esc` 逐层关闭、侧栏 `↑/↓` 切换）。

### 2. 自适应模型目录与三档省额度路由策略
自动探测当前登录账号的 `model/list` 可用模型目录。即使账号没有 `gpt-6.3-astra`，也会自动顺延可用模型（`Astra → Sol → Terra → Luna → 账号默认模型`）。面板右上角内置策略设置（持久化至本地 `.data/settings.json`）：

| 选模策略 | 方案调研 / 多轮互辩 / 独立终审 | 编码协同 (`run` / 写模式 `resume`) | 适用人群 |
| :--- | :--- | :--- | :--- |
| **`auto`（自动旗舰 · 默认）** | 当前账号最高可用旗舰模型（`high`） | 当前账号最高可用旗舰模型（`high`） | 多账号或旗舰额度充裕用户 |
| **`balanced`（省流均衡）** | 当前账号最高可用旗舰模型（`high`） | 自动降档至次级省流模型如 `gpt-6.2-sol`（`medium`） | 单账号或希望把好钢用在设计/终审刀刃上的用户 |
| **`fixed`（指定固定模型）** | 全程锁定用户指定模型 | 全程锁定用户指定模型 | 明确指定特定模型全程省额度的用户 |

> 也可直接在对话中口头指定（如：“这次用 `6.2-sol` 写省点额度”）。

### 3. 基于官方 `codex app-server` 原生连接与多桶额度感知
- 直接通过本机官方 Codex CLI 启动 `codex app-server` 标准 JSON-RPC 进程通信，无需部署任何第三方反向代理网关，也不会修改你的 `~/.codex/auth.json`；
- **顶栏实时账号与零点击切号感知**：顶栏展示当前官方账号邮箱、直连配置校验状态与 5 小时 / 7 天窗口额度；本地切换 Codex 账号（`~/.codex/auth.json` 变更）且面板可见时，自动无感刷新至新账号额度，杜绝长任务回写旧账号缓存；
- **断点续接、满额 3 分钟切号与右侧一键重试自动续接主会话（`exit=1` / `exit=10`）**：网络波动/超时自动从断点续接不重头开始；额度耗尽时开启 3 分钟非阻塞切号等待窗口（携带精确断点检查点），也可在切换账号后直接点击右侧「模型议会」异常轮次上的 **「立即重试」**（无需等待 3 分钟），重试完成后自动唤醒左侧主会话无缝继续推进全部剩余任务（若仍满额不提前打断等待；超时或无号可切时由主模型从断点无缝接管完成）。

### 4. 会话生命周期自动同步 + 闲置零业务唤醒 + 防卡死自愈看门狗
- **归档与删除自动同步 + 单连接批量归档**：在 Antigravity 归档或取消归档会话时自动单连接批量双向同步，面板支持一键「归档其余已结项议题」；删除会话经连续 3 次本地核实后自动从面板隐藏并在 Codex 端执行安全归档（不覆盖用户手动归档，不物理误删历史文件）。
- **静默休眠、O(1) 追加落盘与自适应轮询**：`codex app-server` 与调度脚本平时 `0` 常驻（默认按需禁用本机全部外部 MCP 子进程，零额外后台开销）；历史记录日常采用 `O(1)` 原子追加 + 周期性整根会话压缩；`council_board` 面板折叠/隐藏时前端无周期轮询与秒表，可见空闲状态每约 4 秒检查一次新轮次（发现实时任务后切换至 1.5 秒高频刷新），后端无有效未决任务时自身不注册任何周期性业务定时器、不发起生命周期 RPC。
- **防卡死自愈保护**：内置 **180 秒无进展温和提醒 / 600 秒零事件流式看门狗**、**15 秒后台终端实时心跳**、进程组级孤儿进程清理 与面板一键 **`终止`** 协同中断保存部分进度。

---

## 议会协同工作流

```mermaid
flowchart LR
  A["1. 立论对撞<br/>discuss / plan-audit"] --> B["2. 交锋反刍 (1~3轮)<br/>resume · 双向举证"]
  B --> C["3. 共识落槌<br/>conclude · 0 Token 上板"]
  C --> D["4. 编码协同 & 执行磋商<br/>run / Neon 并行"]
  D --> E["5. 独立新线程终审<br/>review · 交付把关"]
```

---

## 安装指南

### 环境要求
1. **Google Antigravity** IDE
2. **Node.js >= 18**（驱动内置 `council_board` Sidecar 面板）
3. **Python >= 3.9**（兼容 macOS 自带 Python 3.9 与 Python 3.10~3.13+；仅使用 Python 标准库，**零 `pip` 第三方依赖**，原生支持 macOS / Linux / Windows）
4. **官方 OpenAI Codex CLI (`@openai/codex`)** 或内置 Codex CLI 的 **ChatGPT / Codex Desktop**（终端先完成一次官方 `codex login`）

### 一键克隆安装

将仓库直接克隆到 Antigravity 全局插件目录（或单个项目的 `.gemini/plugins/model-council`）：

```bash
# macOS / Linux
git clone https://github.com/NathanielbeeLee/model-council.git "$HOME/.gemini/config/plugins/model-council"

# Windows (PowerShell)
git clone https://github.com/NathanielbeeLee/model-council.git "$HOME\.gemini\config\plugins\model-council"
```

克隆完成后，在 Antigravity 的 **Customizations / Plugins** 页面确认 **ModelCouncil · 模型议会** 处于启用状态即可。每个新会话默认静默，需要双模型协同时在对话开头或中途输入 `/model-council`（或说“跟 GPT 讨论下”）即可开启当前会话的智能协同。

### 升级到最新版本

```bash
git -C "$HOME/.gemini/config/plugins/model-council" pull --ff-only
```

---

## 隐私与数据安全说明

- **本地私有存储**：所有协同历史记录（`history.jsonl`）、额度缓存（`quota-cache.json`）与个人策略（`settings.json`）均仅保存在你本机的 `.data/` 目录下（权限 `0700`/`0600`，且已在 `.gitignore` 中严格排除，绝不随 Git 提交）。
- **出站内容范围与自动脱敏**：发往本机官方 `codex app-server` 的讨论提示词与显式通过 `--context-file` 附加的参考文档会经过自动凭证脱敏（剥离常见 API Key、Bearer/CSRF Token、私钥块与连接串密码），并默认拦截 `.env*`、`.ssh`、`.aws`、`.kube`、`.codex`、`.git`、`.data` 等敏感目录。

---

## 目录结构与回归测试

```text
model-council/
├── plugin.json                                 # Antigravity 插件清单
├── rules/AGENTS.md                             # 双模型对等议会协同规则
├── assets/                                     # 插件图标与脱敏预览图
├── skills/model-council/
│   ├── SKILL.md                                # 议会流程、省流路由与切号回退规范
│   ├── references/prompt-templates.md          # 多阶段双向举证标准提示词模板
│   └── scripts/
│       ├── council_dispatch.py                 # 跨平台官方 App-Server 调度与看门狗内核
│       └── test_council_regression.py          # Python 调度、双锁、看门狗与跨平台单测
└── sidecars/council_board/
    ├── sidecar.json                            # 右侧辅助面板「模型议会」声明
    ├── main.mjs                                # 面板 API、设置持久化与生命周期自动同步
    ├── index.html / styles.css / app.js        # 极简杂志阅读风前端
    └── test_board.mjs                          # Node 面板状态与同步策略回归测试
```

本地运行全套自检与回归测试：

```bash
COUNCIL_DIR="$HOME/.gemini/config/plugins/model-council"

# 1. 检查本机 Codex 连接状态、当前账号额度与可用模型目录
python3 "$COUNCIL_DIR/skills/model-council/scripts/council_dispatch.py" doctor

# 2. 运行 Python 核心回归测试套件
python3 "$COUNCIL_DIR/skills/model-council/scripts/test_council_regression.py" -v

# 3. 运行 Sidecar 面板回归测试套件
node --test "$COUNCIL_DIR/sidecars/council_board/test_board.mjs"
```

---

## 致谢

动态沟通流与多轮时间轴交互在设计上汲取了 Antigravity `/swarm` 以及开源社区 `Maurdekye/claude-orgtree`、`Joakimpalm-Zen/xyntetik-dojo`、`Piebald-AI/splitrail` 与 `karpathy/llm-council` 的灵感。

## License

基于 [MIT License](./LICENSE) 开源。
