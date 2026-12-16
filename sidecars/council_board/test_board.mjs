/**
 * Automated Node regression tests for ModelCouncil sidecars/council_board (v4.0.0).
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

process.env.COUNCIL_BOARD_TEST = '1';

const {
  buildBoardState,
  buildCleanChildEnv,
  buildRetryHandoffMessage,
  cancelVerifiedActiveTurn,
  computeCodexAuthSig,
  computeConcurrencySnapshot,
  conversationScopeKey,
  createBoardRetryController,
  createLifecycleSyncController,
  decideGroupLifecycleSync,
  enqueueBoardSettingsUpdate,
  formatDispatchCliPrefix,
  formatFriendlyCliError,
  getAccountConcurrencyLimit,
  handleQueuedTurnAction,
  isValidConversationId,
  mergeActiveTurnIntoSessions,
  readActiveTurn,
  readLockMetadataSafe,
  readSessions,
  readSettings,
  resolveDataPaths,
  resolveBoundConversationId,
  resolveLoopbackLsOrigin,
  runSessionCleanupAction,
  sendConversationResumeNotification,
  sliceSafeUtf16,
  triggerQuotaRefresh,
} = await import('./main.mjs');
await import('./app.js');
const renderMarkdown = globalThis.__codexRenderMarkdown;
const parseCleanTitle = globalThis.__codexParseCleanTitle;
const formatModelWithEffort = globalThis.__codexFormatModelWithEffort;
const stripLeadVerdictPrefix = globalThis.__councilStripLeadPrefix;
const fmtCompactAge = globalThis.__councilFmtCompactAge;
const refreshCompactAgeNodes = globalThis.__councilRefreshCompactAgeNodes;
const createBoardPollScheduler = globalThis.__councilCreatePollScheduler;
const triggerCopyFeedback = globalThis.__councilTriggerCopyFeedback;
const getBatchArchivableSessions = globalThis.__councilGetBatchArchivableSessions;
const buildSessionMarkdownBrief = globalThis.__councilBuildMarkdownBrief;
const createQuotaAutoRefreshController = globalThis.__councilCreateQuotaAutoRefreshController;

test('Markdown renderer: GFM tables with escaped pipes & inline code, blockquotes, hr, ol/ul, and XSS safety', () => {
  const md = [
    '# 标题 `<script>alert(1)</script>`',
    '',
    '> 引用第一行 `**not bold**`',
    '> 引用第二行 <img src=x onerror=alert(1)>',
    '',
    '---',
    '',
    '| 字段 | 对齐 | 说明 |',
    '| :--- | :---: | ---: |',
    '| A | Carbon \\| Neon | `a|b` 且 **加粗** |',
    '| B | <svg onload=1> | 普通值 |',
    '',
    '1. 第一步',
    '2. 第二步',
    '- 无序项',
  ].join('\n');

  const html = renderMarkdown(md);
  assert.ok(html.includes('<div class="table-wrap"><table class="md-table">'));
  assert.ok(html.includes('Carbon | Neon'));
  assert.ok(html.includes('<code>a|b</code>'));
  assert.ok(html.includes('<strong>加粗</strong>'));
  // Inline code content must NOT have **not bold** converted into <strong>!
  assert.ok(html.includes('<code>**not bold**</code>'));
  assert.ok(html.includes('<blockquote>'));
  assert.ok(html.includes('<hr>'));
  assert.ok(html.includes('<ol><li>第一步</li><li>第二步</li></ol>'));
  assert.ok(html.includes('<ul><li>无序项</li></ul>'));
  // Zero unescaped HTML tags from user input
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('<svg'));

  // Known prefix stripped into category; meaningful [P0] preserved in title!
  const t1 = parseCleanTitle('[独立终审] [P0] 订单并发锁核验', 'review');
  assert.equal(t1.category, '独立终审');
  assert.equal(t1.cleanTitle, '[P0] 订单并发锁核验');
});

test('Active turn deduplication by dispatch_id, dead PID eviction in ETag, and coding-keeps-consensus', () => {
  const td = mkdtempSync(join(tmpdir(), 'codex-board-test-'));
  try {
    const paths = resolveDataPaths(td);
    writeFileSync(
      paths.quotaFile,
      JSON.stringify({
        checked_at: Date.now() / 1000,
        account_fp: 'fp1',
        account_label: 'user@example.com',
        plan_type: 'team',
        direct_clean: true,
        primary_used_percent: 10,
        secondary_used_percent: 2,
      })
    );

    // 1. Live active turn (pid alive) produces activeTurn in buildBoardState
    writeFileSync(
      paths.activeFile,
      JSON.stringify({
        dispatch_id: 'did-live',
        pid: process.pid,
        mode: 'discuss',
        phase: '立论对撞',
        state: 'reasoning',
        activity: 'GPT 正在深度推理…',
        session_id: 'sid-1',
        root_session_id: 'sid-1',
        started_at: Math.floor(Date.now() / 1000) - 12,
        updated_at: Math.floor(Date.now() / 1000) - 2,
      })
    );

    const stAlive = buildBoardState('', paths, () => true);
    assert.equal(stAlive.unchanged, false);
    assert.equal(stAlive.activeTurn.dispatchId, 'did-live');
    assert.equal(stAlive.sessions.length, 1, 'In-flight new session must immediately appear in sessions[0]');
    assert.equal(stAlive.sessions[0].isLive, true);
    assert.equal(stAlive.sessions[0].turns.length, 1);
    assert.equal(stAlive.sessions[0].turns[0].isLive, true);

    // 2. If Python is SIGKILLed (file unchanged on disk, pidCheck flips to false), ETag MUST change!
    const stDead = buildBoardState(stAlive.etag, paths, () => false);
    assert.equal(stDead.unchanged, false, 'Dead PID must invalidate client ETag even without file write');
    assert.equal(stDead.activeTurn, null);

    // 3. Once history.jsonl contains `did-live`, active-turn.json is deduplicated even if pid is still alive
    const now = Date.now() / 1000;
    const rows = [
      {
        ts: now - 30,
        dispatch_id: 'did-live',
        mode: 'discuss',
        status: 'ok',
        session_id: 'sid-1',
        root_session_id: 'sid-1',
        title: '[设计] 核心协议',
        title_explicit: true,
        workdir: '/tmp/projA',
        model: 'gpt-6.3-astra',
        account_fp: 'fp1',
        prompt: 'p1',
        response: 'r1',
      },
      {
        ts: now - 20,
        dispatch_id: 'conclude-1',
        mode: 'conclude',
        phase: '共识落槌',
        verdict: 'agreed',
        status: 'ok',
        session_id: 'sid-1',
        root_session_id: 'sid-1',
        title: '[设计] 核心协议',
        prompt: '',
        response: '达成共识',
      },
      {
        ts: now - 10,
        dispatch_id: 'did-code',
        mode: 'resume',
        phase: '编码协同',
        sandbox: 'workspace-write',
        status: 'ok',
        session_id: 'sid-1',
        root_session_id: 'sid-1',
        title: '[续接研讨] code',
        workdir: '/tmp/projB',
        model: 'gpt-6.3-astra',
        account_fp: 'fp1',
        prompt: 'implement',
        response: 'implemented',
      },
      {
        ts: now - 5,
        dispatch_id: 'did-fail-fork',
        mode: 'resume',
        sandbox: 'read-only',
        status: 'error',
        session_id: 'sid-failed-fork',
        parent_session_id: 'sid-1',
        root_session_id: 'sid-1',
        title: '[续接研讨] err',
        workdir: '/tmp/projB',
        model: 'gpt-6.3-astra',
        account_fp: 'fp1',
        prompt: 'retry',
        response: '',
        error: 'rpc error',
      },
    ];
    writeFileSync(paths.historyFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

    const { sessions, knownDispatchIds } = readSessions({ account_fp: 'fp1', account_label: 'user@example.com' }, paths);
    assert.equal(readActiveTurn(knownDispatchIds, paths, () => true), null, 'Completed dispatch_id must hide active record');
    assert.equal(sessions.length, 1);
    const s = sessions[0];
    assert.equal(s.title, '[设计] 核心协议');
    assert.equal(s.activeVerdict, 'agreed', 'Scoped coding execution and failed turns must NOT clear settled consensus');
    assert.equal(s.displaySessionId, 'sid-1', 'Failed fork must not replace resumable displaySessionId');
    assert.equal(s.workdir, '/tmp/projB', 'Valid newer turn workdir should update session workdir');
    assert.equal(s.accountLabel, 'user@example.com');

    // 4. Resuming an existing session mid-flight appends live round N+1 directly onto that session
    const mergedResume = mergeActiveTurnIntoSessions(
      sessions,
      {
        dispatchId: 'did-resume-live',
        pid: process.pid,
        mode: 'resume',
        phase: '交锋反刍',
        state: 'responding',
        activity: 'GPT 正在输出阶段进展…',
        waitingLong: false,
        sessionId: 'sid-1',
        rootSessionId: 'sid-1',
        title: '[设计] 核心协议',
        workdir: '/tmp/projB',
        workspaceName: 'projB',
        model: 'gpt-6.3-astra',
        effort: 'high',
        sandbox: 'read-only',
        accountFp: 'fp1',
        accountLabel: 'user@example.com',
        startedAt: now,
        updatedAt: now,
        isoTime: '进行中',
        prompt: 'full second round prompt text',
        partialResponse: '我会先核对两把锁的顺序…',
      },
      { account_fp: 'fp1', account_label: 'user@example.com' }
    );
    assert.equal(mergedResume.length, 1);
    assert.equal(mergedResume[0].isLive, true);
    assert.equal(mergedResume[0].turns.at(-1).isLive, true);
    assert.equal(mergedResume[0].turns.at(-1).prompt, 'full second round prompt text');
    assert.ok(mergedResume[0].turns.at(-1).response.includes('我会先核对两把锁的顺序'));
    assert.equal(sessions[0].turns.length, 4, 'Cached baseSessions must remain unmutated');
  } finally {
    rmSync(td, { recursive: true, force: true });
  }
});

test('v3.0.0: Dual model/effort formatting, hidden lifecycle filtering, loopback security & 3-strike auto-sync', async () => {
  assert.equal(formatModelWithEffort('Gemini 4 Carbon', 'high'), 'Gemini 4 Carbon · high');
  assert.equal(formatModelWithEffort('gpt-6.2-sol', ''), 'gpt-6.2-sol');
  assert.equal(formatModelWithEffort('', 'high', 'Gemini'), 'Gemini · high');
  assert.equal(stripLeadVerdictPrefix('- **最终结论**：采用极简阅读流'), '采用极简阅读流');
  assert.equal(stripLeadVerdictPrefix('核心结论：无框设计'), '无框设计');

  // Loopback origin guard: never send CSRF token to remote origins
  assert.equal(resolveLoopbackLsOrigin('127.0.0.1:51234'), 'http://127.0.0.1:51234');
  assert.equal(resolveLoopbackLsOrigin('http://localhost:8080'), 'http://localhost:8080');
  assert.equal(resolveLoopbackLsOrigin('http://192.168.1.9:8080'), null);
  assert.equal(resolveLoopbackLsOrigin('https://evil.example.com:443'), null);

  // Child process env strips Antigravity tokens
  const cleaned = buildCleanChildEnv({
    PATH: '/usr/bin',
    ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
    ANTIGRAVITY_SIDECAR_UI_TOKEN: 'secret-ui',
  });
  assert.equal(cleaned.PATH, '/usr/bin');
  assert.equal(cleaned.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.equal(cleaned.ANTIGRAVITY_SIDECAR_UI_TOKEN, undefined);

  // 3-strike deletion hide & manual archive precedence
  const strikes = new Map();
  const baseGroup = { rootSessionId: 'r1', isLive: false, archived: false, hidden: false, lifecycleSource: '' };
  assert.equal(decideGroupLifecycleSync(baseGroup, [{ state: 'alive', archived: true }], strikes), 'archive');

  // Manual archive is NOT undone by alive unarchived conversation NOR overwritten by missing hide!
  const manualArchived = { ...baseGroup, archived: true, lifecycleSource: 'manual' };
  assert.equal(decideGroupLifecycleSync(manualArchived, [{ state: 'alive', archived: false }], strikes), null);
  assert.equal(decideGroupLifecycleSync(manualArchived, [{ state: 'confirmed_missing' }], strikes), null);
  assert.equal(decideGroupLifecycleSync(manualArchived, [{ state: 'confirmed_missing' }], strikes), null);
  assert.equal(decideGroupLifecycleSync(manualArchived, [{ state: 'confirmed_missing' }], strikes), null);

  // agy_sync archive IS undone when conversation is unarchived
  const autoArchived = { ...baseGroup, archived: true, lifecycleSource: 'agy_sync' };
  assert.equal(decideGroupLifecycleSync(autoArchived, [{ state: 'alive', archived: false }], strikes), 'unarchive');

  // Confirmed missing requires 3 strictly consecutive checks (an intermediate unknown resets strikes!)
  assert.equal(decideGroupLifecycleSync(baseGroup, [{ state: 'confirmed_missing' }], strikes), null);
  assert.equal(decideGroupLifecycleSync(baseGroup, [{ state: 'confirmed_missing' }], strikes), null);
  assert.equal(decideGroupLifecycleSync(baseGroup, [{ state: 'unknown' }], strikes), null);
  assert.equal(decideGroupLifecycleSync(baseGroup, [{ state: 'confirmed_missing' }], strikes), null);
  assert.equal(decideGroupLifecycleSync(baseGroup, [{ state: 'confirmed_missing' }], strikes), null);
  assert.equal(decideGroupLifecycleSync(baseGroup, [{ state: 'confirmed_missing' }], strikes), 'hide');

  // Hidden sessions are excluded from UI `sessions` but retained in `allSessions`
  const td = mkdtempSync(join(tmpdir(), 'codex-board-v30-'));
  try {
    const paths = resolveDataPaths(td);
    writeFileSync(
      paths.settingsFile,
      JSON.stringify({ strategy: 'balanced', secondary_model: 'gpt-6.2-sol', default_effort: 'medium', auto_sync_lifecycle: true })
    );
    assert.equal(readSettings(paths).strategy, 'balanced');
    assert.equal(readSettings(paths).secondary_model, 'gpt-6.2-sol');

    const now = Date.now() / 1000;
    const rows = [
      {
        ts: now - 20,
        dispatch_id: 'd1',
        mode: 'discuss',
        status: 'ok',
        session_id: 's-vis',
        root_session_id: 's-vis',
        caller_model: 'Gemini 4 Neon',
        caller_effort: 'medium',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        title: '[研讨] 可见会话',
        prompt: 'p',
        response: 'r',
      },
      {
        ts: now - 15,
        dispatch_id: 'd2',
        mode: 'discuss',
        status: 'ok',
        session_id: 's-hid',
        root_session_id: 's-hid',
        title: '[研讨] 已删自动隐藏会话',
        prompt: 'p2',
        response: 'r2',
      },
      {
        ts: now - 10,
        dispatch_id: 'lc-1',
        mode: 'lifecycle',
        lifecycle_action: 'hidden',
        lifecycle_source: 'agy_sync',
        status: 'ok',
        session_id: 's-hid',
        root_session_id: 's-hid',
      },
    ];
    writeFileSync(paths.historyFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const parsed = readSessions(null, paths);
    assert.equal(parsed.sessions.length, 1);
    assert.equal(parsed.allSessions.length, 2);
    assert.equal(parsed.sessions[0].callerModel, 'Gemini 4 Neon');
    assert.equal(parsed.sessions[0].callerEffort, 'medium');
    assert.equal(parsed.sessions[0].model, 'gpt-6.2-sol');
    assert.equal(parsed.sessions[0].effort, 'medium');

    // cancelVerifiedActiveTurn refuses to kill non-codex_dispatch PIDs (prevents PID reuse accidents)
    writeFileSync(
      paths.activeFile,
      JSON.stringify({
        dispatch_id: 'd-cancel-guard',
        pid: process.pid,
        mode: 'discuss',
        started_at: now,
        updated_at: now,
      })
    );
    writeFileSync(paths.lockFile, `L pid=${process.pid} dispatch_id=d-cancel-guard\n`);
    assert.ok(readLockMetadataSafe(paths.lockFile).includes(`pid=${process.pid}`), 'Must read lock metadata past byte-0 Windows lock');
    const cancelRes = await cancelVerifiedActiveTurn({ dispatchId: 'd-cancel-guard' }, paths);
    assert.equal(cancelRes.ok, false, 'Must refuse killing node test runner PID that is not codex_dispatch.py');
    assert.ok(cancelRes.error.includes('进程命令行校验未通过'), cancelRes.error);
  } finally {
    rmSync(td, { recursive: true, force: true });
  }
});

test('v4.1: continuous round numbering, per-turn caller identity, caller label & plain-text prompt preview', () => {
  const callerLabel = globalThis.__councilCallerLabel;
  const promptPreview = globalThis.__councilPromptPreview;
  assert.equal(callerLabel('Claude Opus 5.5'), 'Claude Opus 5.5');
  assert.equal(callerLabel(''), '主模型');
  assert.equal(callerLabel('Gemini'), '主模型', 'legacy literal fallback must not masquerade as a real model');

  const preview = promptPreview('用户指示：**“最后检查一遍 `/model-council` 有没有要整改的”**\n请看截图');
  assert.ok(!preview.includes('**') && !preview.includes('`'), preview);
  assert.ok(preview.startsWith('最后检查一遍 /model-council'), preview);

  const td = mkdtempSync(join(tmpdir(), 'council-board-v41-'));
  try {
    const paths = resolveDataPaths(td);
    const now = Date.now() / 1000;
    const rows = [
      { ts: now - 40, dispatch_id: 'q0', mode: 'discuss', status: 'quota_exhausted', session_id: 's1', root_session_id: 's1', prompt: 'blocked', response: '' },
      { ts: now - 30, dispatch_id: 't1', mode: 'discuss', status: 'timeout', session_id: 's1', root_session_id: 's1', caller_model: 'Gemini 4 Carbon', caller_effort: 'high', prompt: 'p1', response: 'partial', error: 'Turn exceeded timeout (150s)' },
      { ts: now - 20, dispatch_id: 't2', mode: 'resume', status: 'ok', session_id: 's1', root_session_id: 's1', caller_model: 'Claude Opus 5.5', caller_effort: 'high', prompt: 'p2', response: 'r2' },
      { ts: now - 10, dispatch_id: 't3', mode: 'resume', status: 'ok', session_id: 's1', root_session_id: 's1', prompt: 'p3', response: 'r3' },
      { ts: now - 5, dispatch_id: 'q4', mode: 'resume', status: 'quota_exhausted', turn_started: true, session_id: 's1', root_session_id: 's1', prompt: 'p4', response: 'partial-before-quota' },
    ];
    writeFileSync(paths.historyFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const { sessions } = readSessions(null, paths);
    const s = sessions[0];
    assert.deepEqual(s.turns.map((t) => t.roundNumber), [null, 1, 2, 3, 4]);
    assert.equal(s.dialogueRounds, 4);
    assert.equal(s.turns[1].callerModel, 'Gemini 4 Carbon');
    assert.equal(s.turns[2].callerModel, 'Claude Opus 5.5');
    assert.equal(s.turns[3].callerModel, '', 'rows without caller identity must not inherit a later model');
  } finally {
    rmSync(td, { recursive: true, force: true });
  }
});

test('v4.2: standalone bold subheads, standalone code lines, ol start numbering, pre data-lang & indentation-preserving verdict split', () => {
  const splitVerdict = globalThis.__councilSplitVerdict;

  const md = [
    '**3. 额度拦截仍会占用导航显示编号。**',
    '',
    '`sidecars/council_board/app.js:896,1043`',
    '',
    '**修复 `a*b` 的计算逻辑**',
    '',
    '`**这是代码，不是标题**`',
    '',
    '**第一个重点** 和 **第二个重点**',
    '',
    '3. 第三项',
    '',
    '中间隔了一段说明。',
    '',
    '4. 第四项',
    '',
    '```python',
    'if ok:',
    '    run()',
    '',
    '    done()',
    '```',
  ].join('\n');

  const html = renderMarkdown(md);
  assert.ok(html.includes('<p class="md-subhead"><strong>3. 额度拦截仍会占用导航显示编号。</strong></p>'), html);
  assert.ok(html.includes('<p class="md-code-line"><code>sidecars/council_board/app.js:896,1043</code></p>'), html);
  assert.ok(html.includes('<p class="md-subhead"><strong>修复 <code>a*b</code> 的计算逻辑</strong></p>'), html);
  assert.ok(html.includes('<p class="md-code-line"><code>**这是代码，不是标题**</code></p>'), html);
  assert.ok(html.includes('<p><strong>第一个重点</strong> 和 <strong>第二个重点</strong></p>'), html);
  assert.ok(html.includes('<ol start="3"><li>第三项</li></ol>'), html);
  assert.ok(html.includes('<ol start="4"><li>第四项</li></ol>'), html);
  assert.ok(html.includes('<pre data-lang="python"><code data-lang="python">if ok:\n    run()\n\n    done()</code></pre>'), html);

  const rawVerdict = [
    '## 核心结论',
    '',
    '最终结论：采用双表面对话画布与恒定 38px 吸顶导航，彻底消除滚动迷失与纯白平铺感。',
    '',
    '```python',
    'if ok:',
    '    run()',
    '',
    '    done()',
    '```',
    '- 额外补充足够长度以触发折叠依据展示，确保四空格缩进与代码块内空行一丝不差地完整保留。',
  ].join('\n');

  const sp = splitVerdict(rawVerdict);
  assert.equal(sp.canSplit, true);
  assert.ok(sp.leadMd.startsWith('采用双表面对话画布与恒定 38px 吸顶导航'), sp.leadMd);
  assert.ok(sp.restMd.includes('    run()\n\n    done()'), 'Verdict restMd must preserve 4-space indentation and blank lines');

  // Guard P2-1 & P2-2: negative numbers, bold markers, tables with inline-code pipes, and numbered lists
  assert.equal(stripLeadVerdictPrefix('-5%（相对基线）'), '-5%（相对基线）');
  assert.equal(stripLeadVerdictPrefix('**禁止上线**'), '**禁止上线**');
  const tblVerdict = splitVerdict('## 结论\n| 指标 | 值 |\n| :--- | :--- |\n| `a|b` | -5% |');
  assert.equal(tblVerdict.canSplit, false);
  assert.ok(renderMarkdown(tblVerdict.fullMd).includes('<table class="md-table">'));
  const olVerdict = splitVerdict('1. 第一项\n1. 第二项\n1. 第三项');
  assert.equal(olVerdict.canSplit, false);
  assert.equal(renderMarkdown(olVerdict.fullMd), '<ol><li>第一项</li><li>第二项</li><li>第三项</li></ol>');
});

test('v4.4: strict per-conversation isolation for sessions, active turns, ETags & mutation guards', async () => {
  const convA = 'f9563369-2989-4bc1-9e21-098d8da5d245';
  const convB = '11a7c1d4-e285-448b-9367-9af4f3c1eaab';
  const convRemote = 'v1/prod/dev@example.com/conv_99';

  assert.equal(isValidConversationId(convA), true);
  assert.equal(isValidConversationId(convRemote), true);
  assert.equal(isValidConversationId(''), false);
  assert.equal(isValidConversationId('v1/../evil/leaf'), false);

  const td = mkdtempSync(join(tmpdir(), 'council-board-v44-'));
  try {
    const paths = resolveDataPaths(td);
    const now = Date.now() / 1000;
    const rows = [
      {
        ts: now - 30,
        dispatch_id: 'd-a1',
        mode: 'discuss',
        status: 'ok',
        session_id: 'sid-a',
        root_session_id: 'sid-a',
        agy_conversation_id: convA,
        title: '[研讨] 会话 A 的议题',
        prompt: 'prompt A',
        response: 'resp A',
      },
      {
        ts: now - 20,
        dispatch_id: 'd-b1',
        mode: 'review',
        status: 'ok',
        session_id: 'sid-b',
        root_session_id: 'sid-b',
        agy_conversation_id: convB,
        title: '[终审] 会话 B 的议题',
        prompt: 'prompt B',
        response: 'resp B',
      },
    ];
    writeFileSync(paths.historyFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

    // Conversation A also has an active in-flight turn in `.data/active/turn-<hash>.json`
    const { mkdirSync } = await import('node:fs');
    mkdirSync(paths.activeDir, { recursive: true });
    const keyA = conversationScopeKey(convA);
    writeFileSync(
      join(paths.activeDir, `turn-${keyA}.json`),
      JSON.stringify({
        dispatch_id: 'd-a-live',
        pid: process.pid,
        mode: 'resume',
        phase: '交锋反刍',
        state: 'responding',
        activity: 'GPT 正在输出…',
        session_id: 'sid-a',
        root_session_id: 'sid-a',
        agy_conversation_id: convA,
        started_at: now - 5,
        updated_at: now - 1,
        prompt: 'round 2 A',
        partial_response: 'streaming A',
      })
    );

    // 1. Conversation B sees ONLY sid-b and NO activeTurn from Conversation A!
    const stB = buildBoardState('', paths, () => true, {
      conversationId: convB,
      strictConversationScope: true,
    });
    assert.equal(stB.sessions.length, 1);
    assert.equal(stB.sessions[0].rootSessionId, 'sid-b');
    assert.equal(stB.activeTurn, null, 'Conversation A live turn must never leak into Conversation B');
    assert.equal(stB.totalTurns, 1);

    // 2. Conversation A sees ONLY sid-a (with its live round merged) and zero records from B!
    const stA = buildBoardState('', paths, () => true, {
      conversationId: convA,
      strictConversationScope: true,
    });
    assert.equal(stA.sessions.length, 1);
    assert.equal(stA.sessions[0].rootSessionId, 'sid-a');
    assert.equal(stA.activeTurn?.dispatchId, 'd-a-live');
    assert.equal(stA.sessions[0].turns.length, 2);
    assert.notEqual(stA.etag, stB.etag, 'ETags must be isolated per conversationId');

    // 3. Brand-new conversation C (or missing conversationId under strict scope) sees 0 sessions!
    const stNew = buildBoardState('', paths, () => true, {
      conversationId: convRemote,
      strictConversationScope: true,
    });
    assert.equal(stNew.sessions.length, 0);
    assert.equal(stNew.activeTurn, null);

    const stMissing = buildBoardState('', paths, () => true, {
      conversationId: '',
      strictConversationScope: true,
    });
    assert.equal(stMissing.sessions.length, 0);
    assert.equal(stMissing.activeTurn, null);

    // 4. Cross-conversation mutations are rejected!
    const badCleanup = await runSessionCleanupAction(
      { sessionId: 'sid-a', action: 'archive', conversationId: convB, enforceConversationScope: true },
      'manual',
      '1.0',
      paths
    );
    assert.equal(badCleanup.ok, false);
    assert.ok(badCleanup.error.includes('不属于当前会话'), badCleanup.error);

    const badCancel = await cancelVerifiedActiveTurn(
      { dispatchId: 'd-a-live', conversationId: convB, enforceConversationScope: true },
      paths
    );
    assert.equal(badCancel.ok, false);

    // 5. Bound host conversation overrides/rejects mismatched request parameter, and Conv B history append keeps Conv A ETag stable!
    assert.deepEqual(resolveBoundConversationId(convB, convA), { ok: false, conversationId: '' });
    assert.deepEqual(resolveBoundConversationId('', convA), { ok: true, conversationId: convA });
    assert.deepEqual(resolveBoundConversationId(convB, ''), { ok: true, conversationId: convB });

    rows.push({
      ts: now - 1,
      dispatch_id: 'd-b2',
      mode: 'discuss',
      status: 'ok',
      session_id: 'sid-b2',
      root_session_id: 'sid-b2',
      agy_conversation_id: convB,
      title: '[研讨] 会话 B 新增议题',
      prompt: 'p',
      response: 'r',
    });
    writeFileSync(paths.historyFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const stAAfterBAppend = buildBoardState(stA.etag, paths, () => true, {
      conversationId: convA,
      strictConversationScope: true,
    });
    assert.equal(stAAfterBAppend.unchanged, true, 'Appending turns in Conversation B must not invalidate Conversation A ETag');
  } finally {
    rmSync(td, { recursive: true, force: true });
  }
});

function createFakeTimerHarness(startMs = 1_700_000_000_000) {
  let nowMs = startMs;
  let nextId = 0; // Deliberately starts at 0 to verify `timer !== null` handling!
  const tasks = new Map();

  function scheduleTask(fn, delayMs, repeat = false) {
    const id = nextId++;
    tasks.set(id, { id, fn, due: nowMs + Math.max(0, Number(delayMs) || 0), delayMs, repeat });
    return id;
  }

  function clearTask(id) {
    tasks.delete(id);
  }

  async function flushMicrotasks() {
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
  }

  async function advance(ms) {
    await flushMicrotasks();
    const target = nowMs + ms;
    while (true) {
      let earliest = null;
      for (const t of tasks.values()) {
        if (t.due <= target && (!earliest || t.due < earliest.due || (t.due === earliest.due && t.id < earliest.id))) {
          earliest = t;
        }
      }
      if (!earliest) break;
      nowMs = earliest.due;
      if (earliest.repeat) {
        earliest.due = nowMs + Math.max(1, Number(earliest.delayMs) || 1);
      } else {
        tasks.delete(earliest.id);
      }
      await earliest.fn();
      await flushMicrotasks();
    }
    nowMs = target;
    await flushMicrotasks();
  }

  return {
    now: () => nowMs,
    setTimeout: (fn, ms) => scheduleTask(fn, ms, false),
    clearTimeout: clearTask,
    setInterval: (fn, ms) => scheduleTask(fn, ms, true),
    clearInterval: clearTask,
    activeTimerCount: () => tasks.size,
    advance,
  };
}

test('v4.4.1 Backend zero-wakeup lifecycle controller: B1-B7 scoped replay, shared-root guard, fast-retry convergence & toggle races', async () => {
  const convA = '11111111-1111-4111-8111-111111111111';
  const convB = '22222222-2222-4222-8222-222222222222';
  const convC = '33333333-3333-4333-8333-333333333333';

  // B1: Lifecycle record specifying convB when only convA has a group MUST NOT hide convA!
  const td = mkdtempSync(join(tmpdir(), 'council-board-v441-b1-'));
  try {
    const paths = resolveDataPaths(td);
    const ts = Date.now() / 1000;
    const rows = [
      {
        ts: ts - 10,
        dispatch_id: 'd-a',
        mode: 'discuss',
        status: 'ok',
        session_id: 'root-r',
        root_session_id: 'root-r',
        agy_conversation_id: convA,
        title: '[研讨] 会话 A',
        prompt: 'p',
        response: 'r',
      },
      {
        ts: ts - 5,
        dispatch_id: 'life-b',
        mode: 'lifecycle',
        lifecycle_action: 'hidden',
        lifecycle_source: 'manual',
        session_id: 'root-r',
        root_session_id: 'root-r',
        agy_conversation_id: convB,
      },
    ];
    writeFileSync(paths.historyFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const parsed1 = readSessions({}, paths);
    assert.equal(parsed1.sessions.length, 1, 'Orphan lifecycle record for convB must never hide convA');
    assert.equal(parsed1.sessions[0].hidden, false);
    assert.equal(parsed1.sessions[0].isSharedRoot, false);

    // Three conversations sharing one rootSessionId are marked isSharedRoot and skipped by auto-sync
    const sharedRows = [convA, convB, convC].map((cid, i) => ({
      ts: ts - 30 + i,
      dispatch_id: `d-sh-${i}`,
      mode: 'discuss',
      status: 'ok',
      session_id: 'root-shared',
      root_session_id: 'root-shared',
      agy_conversation_id: cid,
      title: `[研讨] 共享 ${i}`,
      prompt: 'p',
      response: 'r',
    }));
    writeFileSync(paths.historyFile, sharedRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const parsedShared = readSessions({}, paths);
    assert.equal(parsedShared.allSessions.length, 3);
    assert.ok(parsedShared.allSessions.every((g) => g.isSharedRoot === true));

    // P1-3 regression: an unscoped legacy lifecycle `hidden` record on a multi-conversation shared root MUST NOT hide A, B, or C!
    const sharedWithUnscopedHide = [
      ...sharedRows,
      {
        ts: ts - 1,
        dispatch_id: 'life-unscoped',
        mode: 'lifecycle',
        lifecycle_action: 'hidden',
        lifecycle_source: 'agy_sync',
        session_id: 'root-shared',
        root_session_id: 'root-shared',
      },
    ];
    writeFileSync(paths.historyFile, sharedWithUnscopedHide.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const parsedSharedAfterUnscoped = readSessions({}, paths);
    assert.equal(
      parsedSharedAfterUnscoped.sessions.length,
      3,
      'Unscoped lifecycle hidden record must never broadcast across multi-conversation shared roots'
    );

    // P1 isolation regression: a lifecycle record carrying `agy_conversation_id` MUST NEVER retroactively bind unowned legacy history to convB!
    const unownedRows = [
      {
        ts: ts - 10,
        dispatch_id: 'd-legacy',
        mode: 'discuss',
        status: 'ok',
        session_id: 'legacy-unowned-sid',
        root_session_id: 'legacy-unowned-sid',
        title: '[研讨] 旧版无会话归属历史',
        prompt: 'secret legacy prompt',
        response: 'legacy resp',
      },
      {
        ts: ts - 2,
        dispatch_id: 'life-claim-b',
        mode: 'lifecycle',
        lifecycle_action: 'unarchived',
        lifecycle_source: 'manual',
        session_id: 'legacy-unowned-sid',
        root_session_id: 'legacy-unowned-sid',
        agy_conversation_id: convB,
      },
    ];
    writeFileSync(paths.historyFile, unownedRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const stConvB = buildBoardState('', paths, () => false, {
      conversationId: convB,
      strictConversationScope: true,
    });
    assert.equal(
      stConvB.sessions.length,
      0,
      'Lifecycle record must never retroactively assign unowned legacy history to convB'
    );
  } finally {
    rmSync(td, { recursive: true, force: true });
  }

  // Controller tests: idle zero-timer parking, manual RPC skip, shared-root skip, B2 staggered permanent failures, B3 per-root busy isolation
  {
    const clock = createFakeTimerHarness();
    let autoSync = true;
    let sessions = [
      {
        rootSessionId: 'r-shared',
        isSharedRoot: true,
        isLive: false,
        archived: false,
        hidden: false,
        lifecycleSource: '',
        agyConversationIds: [convA],
      },
      {
        rootSessionId: 'r-shared',
        isSharedRoot: true,
        isLive: false,
        archived: false,
        hidden: false,
        lifecycleSource: '',
        agyConversationIds: [convB],
      },
      {
        rootSessionId: 'r-shared',
        isSharedRoot: true,
        isLive: false,
        archived: false,
        hidden: false,
        lifecycleSource: '',
        agyConversationIds: [convC],
      },
      {
        rootSessionId: 'r-manual-arch',
        isSharedRoot: false,
        isLive: false,
        archived: true,
        hidden: false,
        lifecycleSource: 'manual',
        agyConversationIds: ['44444444-4444-4444-8444-444444444444'],
      },
      {
        rootSessionId: 'r-alive',
        isSharedRoot: false,
        isLive: false,
        archived: false,
        hidden: false,
        lifecycleSource: '',
        agyConversationIds: [convA],
      },
    ];
    const probeCalls = [];
    const cleanupCalls = [];
    let probeBehavior = () => ({ state: 'alive', archived: false });
    let cleanupBehavior = () => ({ ok: true });

    const ctrl = createLifecycleSyncController({
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      resolveDataPaths: () => ({}),
      readSettings: () => ({ auto_sync_lifecycle: autoSync }),
      getParsedHistoryAndQuota: () => ({ allSessions: sessions, knownDispatchIds: new Set() }),
      listAllLiveActiveTurns: () => [],
      getLsEnv: () => ({ lsOrigin: 'http://127.0.0.1:50000', csrfToken: 'tok', convsDir: '/tmp' }),
      isConvsDirHealthy: () => true,
      probeConversation: async (cid) => {
        probeCalls.push(cid);
        return await probeBehavior(cid);
      },
      runCleanup: async (payload) => {
        cleanupCalls.push(payload);
        return await cleanupBehavior(payload);
      },
    });

    ctrl.start();
    assert.equal(ctrl.getDebugSnapshot().hasTimer, true);
    await clock.advance(4000);

    // Only `r-alive` (convA) was probed! Shared root & manual-archived session made 0 RPCs, and 0 timers remain!
    assert.deepEqual(probeCalls, [convA]);
    assert.equal(cleanupCalls.length, 0);
    assert.equal(ctrl.getDebugSnapshot().hasTimer, false);
    assert.equal(clock.activeTimerCount(), 0, 'Idle backend must register zero business timers');

    // Continuous `/api/state` polling within 60s schedules nothing; after 60s schedules one 1200ms demand sync without postponing it
    ctrl.noteStatePoll({ auto_sync_lifecycle: true });
    assert.equal(ctrl.getDebugSnapshot().hasTimer, false);
    await clock.advance(60_000);
    ctrl.noteStatePoll({ auto_sync_lifecycle: true });
    assert.equal(ctrl.getDebugSnapshot().hasTimer, true);
    await clock.advance(600);
    ctrl.noteStatePoll({ auto_sync_lifecycle: true }); // Must NOT postpone remaining 600ms!
    await clock.advance(600);
    assert.equal(probeCalls.length, 2);
    assert.equal(ctrl.getDebugSnapshot().hasTimer, false);

    // B2: Two staggered permanent non-busy hide failures (`r-fail-a` at strike 2, `r-fail-b` at strike 1) MUST converge to 0 timers!
    sessions = [
      {
        rootSessionId: 'r-fail-a',
        isLive: false,
        archived: false,
        hidden: false,
        lifecycleSource: '',
        agyConversationIds: [convA],
      },
      {
        rootSessionId: 'r-fail-b',
        isLive: false,
        archived: false,
        hidden: false,
        lifecycleSource: '',
        agyConversationIds: [convB],
      },
    ];
    let bStartedMissing = false;
    probeBehavior = (cid) => {
      if (cid === convA) return { state: 'confirmed_missing' };
      return bStartedMissing ? { state: 'confirmed_missing' } : { state: 'alive', archived: false };
    };
    cleanupBehavior = () => ({ ok: false, busy: false, error: 'permanent failure' });

    await clock.advance(60_000);
    ctrl.noteStatePoll({ auto_sync_lifecycle: true });
    await clock.advance(1200); // Cycle 1 (full): A=1, B=alive
    assert.deepEqual(ctrl.getDebugSnapshot().strikes, { 'r-fail-a': 1 });

    await clock.advance(18_000); // Cycle 2 (fast): A=2 (38.8s elapsed since last full scan)
    assert.deepEqual(ctrl.getDebugSnapshot().strikes, { 'r-fail-a': 2 });

    // Before the next 18s fast timer fires, 60s full-scan cooldown expires if A hit 1 busy deferral first:
    // Let A hit 1 busy deferral at strike 3 (+18s -> 37.2s), keeping A pending, then at +24s (>=60s since full scan)
    // `/api/state` upgrades to a full scan where A permanently fails AND B enters at strike 1!
    let aOnceBusy = true;
    cleanupBehavior = (payload) => {
      if (payload.sessionId === 'r-fail-a' && aOnceBusy) {
        aOnceBusy = false;
        return { ok: false, busy: true };
      }
      return { ok: false, busy: false, error: 'permanent failure' };
    };
    await clock.advance(18_000); // Cycle 3 (fast): A=3 -> busy #1 -> A stays pending (36s since full scan)
    assert.deepEqual(ctrl.getDebugSnapshot().pendingRoots, ['r-fail-a']);

    // Advance 25s: at +18s A permanently fails & drops, then at +25s (>60s since full scan) trigger full scan with both A & B missing -> A=1, B=1;
    // Better yet, trigger `syncEnabled(false)`? No — upgrade fast timer at +24s? At +18s fast timer runs first.
    // Let's make A busy twice (18s + 18s + 18s = 54s), then 7s later (61s since full scan!) noteStatePoll upgrades the pending 18s fast timer to a 1.2s FULL scan where A permanently fails and B gets strike 1!
    aOnceBusy = true;
    await clock.advance(18_000); // Cycle 4 (fast, 54s since full scan): A busy #2 -> schedules 18s fast timer (due at 72s)
    bStartedMissing = true;
    await clock.advance(7_000); // Now 61s since full scan, while fast timer is still 11s away!
    ctrl.noteStatePoll({ auto_sync_lifecycle: true }); // Upgrades pending fast timer to 1.2s FULL scan!
    await clock.advance(1200); // Full scan runs: A hits permanent failure & drops; B gets strike 1!
    assert.deepEqual(ctrl.getDebugSnapshot().strikes, { 'r-fail-b': 1 });

    await clock.advance(18_000); // Fast scan: ONLY B is scanned (B=2); A is NOT re-probed!
    assert.deepEqual(ctrl.getDebugSnapshot().strikes, { 'r-fail-b': 2 });

    await clock.advance(18_000); // Fast scan: B=3 -> permanent failure -> dropped!
    assert.deepEqual(ctrl.getDebugSnapshot().strikes, {});
    assert.equal(ctrl.getDebugSnapshot().hasTimer, false, 'Staggered permanent hide failures must converge to 0 timers');
    assert.equal(clock.activeTimerCount(), 0);

    // B3: A hits busy beyond maxBusyRetries (3), while B gets its first missing strike -> B still completes 3-strike hide!
    sessions = [
      {
        rootSessionId: 'r-busy-a',
        isLive: false,
        archived: false,
        hidden: false,
        lifecycleSource: '',
        agyConversationIds: [convA],
      },
      {
        rootSessionId: 'r-miss-b',
        isLive: false,
        archived: false,
        hidden: false,
        lifecycleSource: '',
        agyConversationIds: [convB],
      },
    ];
    let bMissingNow = false;
    probeBehavior = (cid) => {
      if (cid === convA) return { state: 'confirmed_missing' };
      return bMissingNow ? { state: 'confirmed_missing' } : { state: 'alive', archived: false };
    };
    const bHides = [];
    cleanupBehavior = (payload) => {
      if (payload.sessionId === 'r-busy-a') return { ok: false, busy: true };
      bHides.push(payload);
      return { ok: true };
    };

    await clock.advance(60_000);
    ctrl.noteStatePoll({ auto_sync_lifecycle: true });
    await clock.advance(1200); // Full scan (T=0): A strike #1
    await clock.advance(18_000); // Fast #1 (T=18s): A strike #2
    await clock.advance(18_000); // Fast #2 (T=36s): A strike #3 -> hide returns busy #1
    await clock.advance(18_000); // Fast #3 (T=54s): A strike #3 -> hide returns busy #2 (schedules Fast #4 at T=72s)
    // At T=61s (>60s since full scan, before T=72s fast timer!), B turns missing and `/api/state` upgrades to FULL scan!
    bMissingNow = true;
    await clock.advance(7_000);
    ctrl.noteStatePoll({ auto_sync_lifecycle: true });
    await clock.advance(1200); // Full scan (T=62.2s): A hits busy #3, B gets strike #1
    assert.deepEqual(ctrl.getDebugSnapshot().pendingRoots, ['r-busy-a', 'r-miss-b']);
    await clock.advance(18_000); // Fast (T=80.2s): A hits busy #4 (>3 -> evicted!), B gets strike #2!
    assert.deepEqual(ctrl.getDebugSnapshot().pendingRoots, ['r-miss-b']);
    await clock.advance(18_000); // Fast (T=98.2s): B gets strike #3 -> hide succeeds!
    assert.equal(bHides.length, 1);
    assert.equal(bHides[0].action, 'hide');
    assert.equal(bHides[0].conversationId, convB, 'Auto-sync cleanup must pass target conversationId');
    assert.equal(ctrl.getDebugSnapshot().hasTimer, false);

    // P1-2 regression: A and B simultaneously need `archive`, A returns `busy` while B is free -> B MUST still archive immediately!
    sessions = [
      {
        rootSessionId: 'r-sim-busy-a',
        isLive: false,
        archived: false,
        hidden: false,
        lifecycleSource: '',
        agyConversationIds: [convA],
      },
      {
        rootSessionId: 'r-sim-free-b',
        isLive: false,
        archived: false,
        hidden: false,
        lifecycleSource: '',
        agyConversationIds: [convB],
      },
    ];
    probeBehavior = () => ({ state: 'alive', archived: true });
    const simArchived = [];
    cleanupBehavior = (payload) => {
      if (payload.sessionId === 'r-sim-busy-a') return { ok: false, busy: true };
      simArchived.push(payload.sessionId);
      return { ok: true };
    };
    await clock.advance(60_000);
    ctrl.noteStatePoll({ auto_sync_lifecycle: true });
    await clock.advance(1200);
    assert.deepEqual(simArchived, ['r-sim-free-b'], 'Busy lock on A must never skip or starve B cleanup');
    assert.deepEqual(ctrl.getDebugSnapshot().pendingRoots, ['r-sim-busy-a']);
  }

  // B4, B5, B6 & B7: In-flight probe generation cancellation (off->on & off->on->off), serialized settings writes, and throw recovery
  {
    const clock = createFakeTimerHarness();
    let autoSync = true;
    let releaseProbe = null;
    let cleanupCount = 0;
    let shouldThrow = false;

    const ctrl = createLifecycleSyncController({
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      resolveDataPaths: () => ({}),
      readSettings: () => ({ auto_sync_lifecycle: autoSync }),
      getParsedHistoryAndQuota: () => {
        if (shouldThrow) throw new Error('simulated parse failure');
        return {
          allSessions: [
            {
              rootSessionId: 'r-toggle',
              isLive: false,
              archived: false,
              hidden: false,
              lifecycleSource: '',
              agyConversationIds: [convA],
            },
          ],
          knownDispatchIds: new Set(),
        };
      },
      listAllLiveActiveTurns: () => [],
      getLsEnv: () => ({ lsOrigin: 'http://127.0.0.1:50000', csrfToken: 'tok', convsDir: '/tmp' }),
      isConvsDirHealthy: () => true,
      probeConversation: () =>
        new Promise((resolve) => {
          releaseProbe = resolve;
        }),
      runCleanup: async () => {
        cleanupCount += 1;
        return { ok: true };
      },
    });

    ctrl.start();
    await clock.advance(4000); // Cycle 1 starts and pauses inside `probeConversation`
    assert.equal(ctrl.getDebugSnapshot().running, true);

    // B4: Toggle off -> on while old probe is in-flight
    autoSync = false;
    ctrl.syncEnabled(false);
    autoSync = true;
    ctrl.syncEnabled(true);
    ctrl.noteStatePoll({ auto_sync_lifecycle: true }); // Must not double-schedule while running!

    // Resolve old probe with archive-triggering result: old generation must NOT run cleanup, and must schedule exactly 1 new 1200ms cycle
    releaseProbe({ state: 'alive', archived: true });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(cleanupCount, 0, 'Invalidated generation must never submit cleanup');
    assert.equal(ctrl.getDebugSnapshot().running, false);
    assert.equal(ctrl.getDebugSnapshot().hasTimer, true);
    assert.equal(clock.activeTimerCount(), 1);

    // Start the newly scheduled cycle, then test B5: off -> on -> off mid-probe
    await clock.advance(1200);
    assert.equal(ctrl.getDebugSnapshot().running, true);
    autoSync = false;
    ctrl.syncEnabled(false);
    autoSync = true;
    ctrl.syncEnabled(true);
    autoSync = false;
    ctrl.syncEnabled(false);
    releaseProbe({ state: 'confirmed_missing' });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(ctrl.getDebugSnapshot().running, false);
    assert.equal(ctrl.getDebugSnapshot().hasTimer, false);
    assert.deepEqual(ctrl.getDebugSnapshot().strikes, {});
    assert.equal(clock.activeTimerCount(), 0);

    // B6: Concurrent `/api/settings` updates serialize cleanly via enqueueBoardSettingsUpdate
    const order = [];
    let resolveFirstSave;
    const firstGate = new Promise((r) => {
      resolveFirstSave = r;
    });
    const fakeUpdater = async (payload) => {
      order.push(`start:${payload.auto_sync_lifecycle}`);
      if (payload.auto_sync_lifecycle === false) {
        await firstGate;
      }
      autoSync = payload.auto_sync_lifecycle;
      order.push(`done:${payload.auto_sync_lifecycle}`);
      return { ok: true, settings: { auto_sync_lifecycle: autoSync } };
    };
    const pOff = enqueueBoardSettingsUpdate(
      { auto_sync_lifecycle: false },
      (s) => ctrl.syncEnabled(s.auto_sync_lifecycle),
      fakeUpdater
    );
    const pOn = enqueueBoardSettingsUpdate(
      { auto_sync_lifecycle: true },
      (s) => ctrl.syncEnabled(s.auto_sync_lifecycle),
      fakeUpdater
    );
    resolveFirstSave();
    await Promise.all([pOff, pOn]);
    assert.deepEqual(order, ['start:false', 'done:false', 'start:true', 'done:true']);
    assert.equal(ctrl.getDebugSnapshot().enabled, true);

    // B7: Exception inside cycle releases `running` and leaves no zombie timer
    shouldThrow = true;
    await clock.advance(1200);
    assert.equal(ctrl.getDebugSnapshot().running, false);
    assert.equal(ctrl.getDebugSnapshot().hasTimer, false);
  }
});

test('v4.4.1 Frontend zero-wakeup poll scheduler: 0x0 boot, hidden A->B->C, F1-F5 single-flight/timeout/wake & 3m unchanged age refresh', async () => {
  const clock = createFakeTimerHarness();
  let hidden = true; // Boot in pre-warmed 0x0 hidden state!
  let currentConv = 'conv-a';
  let activeTurnPresent = false;
  const resetHistory = [];
  const fetchCalls = [];
  const appliedPayloads = [];
  let liveTicks = 0;
  let reloaded = false;
  let fetchResponder = async ({ convId, force, isBackground }) => ({
    ok: true,
    status: 200,
    json: async () => ({ unchanged: false, conversationId: convId, force, isBackground }),
  });

  const ageNodes = [{ dataset: { ageTs: String(Math.floor(clock.now() / 1000) - 10) }, textContent: '刚刚' }];

  const sched = createBoardPollScheduler({
    isHidden: () => hidden,
    getConversationId: () => currentConv,
    onConversationChanged: (cid) => {
      resetHistory.push(cid);
    },
    hasActiveTurn: () => activeTurnPresent,
    tickLive: () => {
      liveTicks += 1;
    },
    refreshAges: () => {
      refreshCompactAgeNodes(ageNodes, clock.now());
    },
    fetchState: (req) => {
      fetchCalls.push(req);
      return fetchResponder(req);
    },
    applyPayload: (data) => {
      if (data.uiVersion && data.uiVersion !== '4.4.1') {
        reloaded = true;
        return { reloaded: true, changed: false };
      }
      if (data.unchanged) {
        return { reloaded: false, changed: false };
      }
      appliedPayloads.push(data);
      return { reloaded: false, changed: true };
    },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
  });

  // 1. 0x0 pre-warmed boot: zero fetches, zero timers!
  await sched.start();
  assert.equal(fetchCalls.length, 0, 'Pre-warmed 0x0 iframe must issue zero /api/state requests');
  assert.equal(clock.activeTimerCount(), 0, 'Hidden pane must have zero timers');

  // 2. Hidden conversation switches A -> B -> C clear state immediately without network polling
  currentConv = 'conv-b';
  await sched.poll(true);
  currentConv = 'conv-c';
  await sched.poll(true);
  assert.deepEqual(resetHistory, ['conv-a', 'conv-b', 'conv-c']);
  assert.equal(fetchCalls.length, 0);
  assert.equal(clock.activeTimerCount(), 0);

  // 3. F5: Burst of resize + focus + pageshow on wakeup issues ONLY ONE forced fetch for conv-c!
  hidden = false;
  assert.equal(sched.wakeIfVisible(), true);
  assert.equal(sched.wakeIfVisible(), false);
  assert.equal(sched.wakeIfVisible(), false);
  await clock.advance(0);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].convId, 'conv-c');
  assert.equal(fetchCalls[0].force, true);
  assert.equal(fetchCalls[0].isBackground, false);
  assert.equal(appliedPayloads.length, 1);
  assert.equal(appliedPayloads[0].conversationId, 'conv-c');

  // 4. Relative age updates from '刚刚' to '3m' across `unchanged: true` polls without rebuilding list
  fetchResponder = async ({ convId }) => ({
    ok: true,
    status: 200,
    json: async () => ({ unchanged: true, conversationId: convId, uiVersion: '4.4.1' }),
  });
  await clock.advance(180_000);
  assert.equal(ageNodes[0].textContent, '3m');
  assert.ok(fetchCalls.at(-1).isBackground, 'Automated background polls must mark isBackground=true');

  // 5. Live 1s ticker runs ONLY while activeTurnPresent && !hidden
  assert.equal(sched.getDebugSnapshot().hasLiveTicker, false);
  activeTurnPresent = true;
  sched.syncLiveTicker();
  assert.equal(sched.getDebugSnapshot().hasLiveTicker, true);
  await clock.advance(2100);
  assert.ok(liveTicks >= 2);
  activeTurnPresent = false;
  sched.syncLiveTicker();
  assert.equal(sched.getDebugSnapshot().hasLiveTicker, false);

  // 6. F1 & F3 & F4: In-flight poll + queued forced poll + transient cancel timer -> hide aborts, clears timeout, resolves all waiters & leaves 0 timers!
  let abortedCount = 0;
  fetchResponder = ({ signal }) =>
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => {
        abortedCount += 1;
        reject(new Error('aborted'));
      });
    });
  const pFlight = sched.poll(false, { isBackground: true });
  const pQueuedForce = sched.poll(true);
  sched.scheduleTransient('cancel-refresh', () => void sched.poll(true), 450, { forcePollOnHide: true });
  assert.equal(sched.getDebugSnapshot().hasActiveTimeout, true);
  assert.equal(sched.getDebugSnapshot().transientCount, 1);

  hidden = true;
  sched.wakeIfVisible(); // parks for hidden
  await Promise.all([pFlight, pQueuedForce]);
  assert.equal(abortedCount, 1);
  assert.equal(sched.getDebugSnapshot().hasActiveTimeout, false);
  assert.equal(sched.getDebugSnapshot().transientCount, 0);
  assert.equal(sched.getDebugSnapshot().needsForcePoll, true);
  assert.equal(clock.activeTimerCount(), 0, 'Hiding mid-request must leave zero active timers');

  // 7. Request that hangs forever while visible times out at 8000ms and unblocks subsequent polls
  hidden = false;
  fetchResponder = ({ signal }) =>
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('timeout abort')));
    });
  sched.wakeIfVisible(); // triggers hung wake poll
  await clock.advance(8000); // 8s timeout fires!
  assert.equal(sched.getDebugSnapshot().hasInFlight, false);

  // 8. F2: A -> B -> A where stale A1 ignores abort and resolves AFTER A2 must NEVER overwrite A2!
  fetchResponder = async ({ convId }) => ({
    ok: true,
    status: 200,
    json: async () => ({ unchanged: false, conversationId: convId, marker: 'init-a' }),
  });
  currentConv = 'conv-a';
  await sched.poll(true);
  let resolveStaleA1;
  fetchResponder = () =>
    new Promise((resolve) => {
      resolveStaleA1 = resolve;
    });
  const pA1 = sched.poll(true);
  currentConv = 'conv-b';
  fetchResponder = async ({ convId }) => ({
    ok: true,
    status: 200,
    json: async () => ({ unchanged: false, conversationId: convId, marker: 'fresh-b' }),
  });
  await sched.poll(true);
  currentConv = 'conv-a';
  fetchResponder = async ({ convId }) => ({
    ok: true,
    status: 200,
    json: async () => ({ unchanged: false, conversationId: convId, marker: 'fresh-a2' }),
  });
  const pA2 = sched.poll(true);
  // Now resolve stale A1 (which ignored abort):
  resolveStaleA1({
    ok: true,
    status: 200,
    json: async () => ({ unchanged: false, conversationId: 'conv-a', marker: 'STALE-A1' }),
  });
  await Promise.all([pA1, pA2]);
  assert.ok(!appliedPayloads.some((p) => p.marker === 'STALE-A1'), 'Stale A1 generation must be dropped');
  assert.equal(appliedPayloads.at(-1).marker, 'fresh-a2');

  // 8b. P1-1 regression: while ALREADY visible, if focus/resize (`wakeIfVisible()`) detects a conversationId change first, it MUST immediately poll the new conversation and keep polling alive!
  currentConv = 'conv-visible-switch';
  fetchResponder = async ({ convId }) => ({
    ok: true,
    status: 200,
    json: async () => ({ unchanged: false, conversationId: convId, marker: 'switched-via-wake' }),
  });
  assert.equal(sched.wakeIfVisible(), true, 'Visible conversation switch via wakeIfVisible must trigger refresh');
  await clock.advance(0);
  assert.equal(appliedPayloads.at(-1).marker, 'switched-via-wake');
  assert.equal(sched.getDebugSnapshot().hasPollTimer, true, 'Polling timer must remain active after visible conversation switch');

  // 9. `unchanged: true` carrying newer `uiVersion` triggers reload and stops all timers
  fetchResponder = async ({ convId }) => ({
    ok: true,
    status: 200,
    json: async () => ({ unchanged: true, conversationId: convId, uiVersion: '4.5.0' }),
  });
  await sched.poll(false, { isBackground: true });
  assert.equal(reloaded, true);
  assert.equal(clock.activeTimerCount(), 0);
});

test('v4.5.0 R02/R03/R05/R06: 30d retention expiry, orphan conclude guard, strict convId, batch archive eligibility & single-call sync batching', async () => {
  const convA = '11111111-1111-4111-8111-111111111111';
  assert.equal(isValidConversationId('deadbeef'), false, 'Short hex strings must not pass strict UUID/v1 validation');
  assert.equal(isValidConversationId(convA), true);

  const td = mkdtempSync(join(tmpdir(), 'council-board-v45-r02-'));
  try {
    const paths = resolveDataPaths(td);
    const nowSec = 1_800_000_000;
    const rows = [
      // Expired >30d dialogue + recent orphan conclude pointing to it -> BOTH must be dropped!
      {
        ts: nowSec - 31 * 86400,
        dispatch_id: 'd-expired',
        mode: 'discuss',
        status: 'ok',
        session_id: 'sid-orphan',
        root_session_id: 'sid-orphan',
        agy_conversation_id: convA,
        title: '[研讨] 过期议题',
        prompt: 'old',
        response: 'old',
      },
      {
        ts: nowSec - 60,
        dispatch_id: 'c-orphan',
        based_on_dispatch_id: 'd-expired',
        mode: 'conclude',
        verdict: 'agreed',
        status: 'ok',
        session_id: 'sid-orphan',
        root_session_id: 'sid-orphan',
        agy_conversation_id: convA,
        response: '孤儿结论不应生成幽灵卡片',
      },
      // Failed-only group (0 ok dialogue turns) + accidental conclude -> conclude must NOT mark failed group as agreed!
      {
        ts: nowSec - 50,
        dispatch_id: 'd-failed-only',
        mode: 'discuss',
        status: 'error',
        session_id: 'sid-fail-only',
        root_session_id: 'sid-fail-only',
        agy_conversation_id: convA,
        title: '[研讨] 仅失败轮次',
        prompt: 'p',
        response: '',
        error: 'failed',
      },
      {
        ts: nowSec - 45,
        dispatch_id: 'c-on-failed',
        mode: 'conclude',
        verdict: 'agreed',
        status: 'ok',
        session_id: 'sid-fail-only',
        root_session_id: 'sid-fail-only',
        agy_conversation_id: convA,
        response: '不应生效',
      },
      // Expiring-soon valid group (at 30d - 10s)
      {
        ts: nowSec - 30 * 86400 + 10,
        dispatch_id: 'd-soon',
        mode: 'discuss',
        status: 'ok',
        session_id: 'sid-soon',
        root_session_id: 'sid-soon',
        agy_conversation_id: convA,
        title: '[研讨] 即将到期议题',
        prompt: 'p',
        response: 'r',
      },
    ];
    writeFileSync(paths.historyFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

    const parsedNow = readSessions(null, paths, nowSec);
    assert.deepEqual(
      parsedNow.sessions.map((s) => s.rootSessionId),
      ['sid-fail-only', 'sid-soon'],
      'Orphan conclude without surviving dialogue turn must never materialize a phantom topic'
    );
    assert.equal(parsedNow.sessions[0].activeVerdict, null, 'Failed-only group must reject conclude');
    assert.equal(parsedNow.nextExpirySec, (nowSec - 30 * 86400 + 10) + 30 * 86400);

    // R03: Advancing 15s past nextExpirySec drops sid-soon without any file write!
    const parsedLater = readSessions(null, paths, nowSec + 15);
    assert.deepEqual(parsedLater.sessions.map((s) => s.rootSessionId), ['sid-fail-only']);
  } finally {
    rmSync(td, { recursive: true, force: true });
  }

  // R05: Batch archive eligibility strictly selects only non-selected, settled (agreed/compromise), non-failed, non-shared, non-live topics
  const candidates = [
    { rootSessionId: 'sel-current', activeVerdict: 'agreed', status: 'ok' },
    { rootSessionId: 'ok-agreed', activeVerdict: 'agreed', status: 'ok', lastExecStatus: null },
    { rootSessionId: 'ok-compromise', activeVerdict: 'compromise', status: 'ok', lastExecStatus: 'ok' },
    { rootSessionId: 'skip-pending', activeVerdict: 'pending_user', status: 'ok' },
    { rootSessionId: 'skip-unconcluded', activeVerdict: null, status: 'ok' },
    { rootSessionId: 'skip-exec-err', activeVerdict: 'agreed', status: 'ok', lastExecStatus: 'timeout' },
    { rootSessionId: 'skip-live', activeVerdict: 'agreed', status: 'ok', isLive: true },
    { rootSessionId: 'skip-shared', activeVerdict: 'agreed', status: 'ok', isSharedRoot: true },
    { rootSessionId: 'skip-archived', activeVerdict: 'agreed', status: 'ok', archived: true },
  ];
  const eligible = getBatchArchivableSessions(candidates, 'sel-current');
  assert.deepEqual(
    eligible.map((s) => s.rootSessionId),
    ['ok-agreed', 'ok-compromise']
  );

  // R04/R06: Lifecycle controller batches multiple roots of the SAME conversation into ONE runCleanup({ sessionIds }) call and isolates per-item busy!
  const clock = createFakeTimerHarness();
  const batchPayloads = [];
  const ctrl = createLifecycleSyncController({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    resolveDataPaths: () => ({}),
    readSettings: () => ({ auto_sync_lifecycle: true }),
    getParsedHistoryAndQuota: () => ({
      allSessions: ['r-1', 'r-2', 'r-3'].map((rid) => ({
        rootSessionId: rid,
        isLive: false,
        archived: false,
        hidden: false,
        lifecycleSource: '',
        agyConversationIds: [convA],
      })),
      knownDispatchIds: new Set(),
    }),
    listAllLiveActiveTurns: () => [],
    getLsEnv: () => ({ lsOrigin: 'http://127.0.0.1:50000', csrfToken: 'tok', convsDir: '/tmp' }),
    isConvsDirHealthy: () => true,
    probeConversation: async () => ({ state: 'alive', archived: true }),
    runCleanup: async (payload) => {
      batchPayloads.push(payload);
      return {
        ok: false,
        busy: true,
        results: [
          { session_id: 'r-1', ok: true, status: 'ok', exit_code: 0 },
          { session_id: 'r-2', ok: false, status: 'remote_active', exit_code: 11 },
          { session_id: 'r-3', ok: true, status: 'ok', exit_code: 0 },
        ],
      };
    },
  });
  ctrl.start();
  await clock.advance(4000);
  assert.equal(batchPayloads.length, 1, '3 topics in convA must batch into a SINGLE runCleanup invocation');
  assert.deepEqual(batchPayloads[0].sessionIds, ['r-1', 'r-2', 'r-3']);
  assert.deepEqual(ctrl.getDebugSnapshot().pendingRoots, ['r-2'], 'Only busy r-2 should remain scheduled for fast retry');
});

test('v4.5.0 R08/R15: BigInt auth_sig detection, hidden zero-probe guarantee, and out-of-order stale response rejection', async () => {
  const td = mkdtempSync(join(tmpdir(), 'council-board-v45-auth-'));
  try {
    const codexHome = join(td, 'codex_home');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(codexHome, { recursive: true });
    const authFile = join(codexHome, 'auth.json');
    writeFileSync(authFile, '{"account":"A"}\n');
    const envObj = { CODEX_HOME: codexHome };
    const sigA = computeCodexAuthSig(envObj);
    assert.match(sigA, /^\d+:\d+$/);

    const paths = resolveDataPaths(td);
    const convA = '11111111-1111-4111-8111-111111111111';
    writeFileSync(
      paths.quotaFile,
      JSON.stringify({
        checked_at: Date.now() / 1000,
        auth_sig: sigA,
        account_fp: 'fpa',
        account_label: 'a@example.com',
        plan_type: 'team',
      })
    );
    const st1 = buildBoardState('', paths, () => false, {
      conversationId: convA,
      strictConversationScope: true,
      env: envObj,
    });
    assert.equal(st1.quotaStale, false);
    assert.equal(st1.authSwitched, false);
    assert.equal(st1.quota.account_label, 'a@example.com');
    assert.ok(!st1.cliPrefix.includes('$COUNCIL_PY'), 'cliPrefix must be a directly runnable command');
    assert.ok(formatDispatchCliPrefix().includes('council_dispatch.py'));

    // External switch to Account B updates auth.json -> ETag MUST invalidate immediately and hide stale Account A quota!
    writeFileSync(authFile, '{"account":"B_switched_payload"}\n');
    const sigB = computeCodexAuthSig(envObj);
    assert.notEqual(sigA, sigB);
    const st2 = buildBoardState(st1.etag, paths, () => false, {
      conversationId: convA,
      strictConversationScope: true,
      env: envObj,
    });
    assert.equal(st2.unchanged, false, 'auth.json change must immediately bust /api/state ETag');
    assert.equal(st2.authSwitched, true);
    assert.equal(st2.quotaStale, true);
    assert.equal(st2.quota, null, 'Stale Account A quota must not display after switching to Account B');
  } finally {
    rmSync(td, { recursive: true, force: true });
  }

  // R15 & R08 controller tests: hidden pane makes 0 calls; visible pane refreshes; stale Account A response dropped after switch to Account B
  let hidden = true;
  let currentSig = '100:10';
  let nowMs = 1_000_000;
  const refreshCalls = [];
  const applied = [];
  let pendingResolvers = [];

  const qCtrl = createQuotaAutoRefreshController({
    isHidden: () => hidden,
    getAuthSig: () => currentSig,
    now: () => nowMs,
    requestRefresh: () => {
      refreshCalls.push(currentSig);
      return new Promise((resolve) => {
        pendingResolvers.push(resolve);
      });
    },
    onApplied: (data, meta) => {
      applied.push({ data, meta });
    },
  });

  // R15: Hidden pane -> zero /api/refresh-quota calls!
  assert.equal(await qCtrl.maybeRefresh({ authSig: currentSig, quotaStale: true }), false);
  assert.equal(refreshCalls.length, 0);

  // Visible pane starts refresh #1 for sig '100:10'
  hidden = false;
  const p1 = qCtrl.maybeRefresh({ authSig: '100:10', quotaStale: true });
  assert.equal(refreshCalls.length, 1);

  // Mid-flight, user switches to sig '200:20' and refresh #2 starts!
  currentSig = '200:20';
  const p2 = qCtrl.maybeRefresh({ authSig: '200:20', quotaStale: true });
  assert.equal(refreshCalls.length, 2);

  // Stale refresh #1 resolves first -> MUST be dropped!
  pendingResolvers[0]({ ok: true, authSig: '100:10', quota: { account_fp: 'oldA', auth_sig: '100:10' } });
  await p1;
  assert.equal(applied.length, 0, 'Out-of-order response from old account must never overwrite switched account');

  // Fresh refresh #2 resolves -> applied cleanly!
  pendingResolvers[1]({ ok: true, authSig: '200:20', quota: { account_fp: 'newB', auth_sig: '200:20' } });
  await p2;
  assert.equal(applied.length, 1);
  assert.equal(applied[0].data.quota.account_fp, 'newB');
});

test('v4.5.0 R13/R14/R16: Rich safe Markdown (links, file chips, code-head, tasks, nested lists, cross-token bold) & WeakMap copy safety', () => {
  const md = [
    '**修复 `a*b` 的计算逻辑**',
    '',
    '参考 [官方仓库](https://github.com/NathanielbeeLee/model-council) 与本地文件 [rules/AGENTS.md](/Users/demo/model-council/rules/AGENTS.md#L33) 以及危险链接 [点我](javascript:alert(1)) [数据](data:text/html,<script>1</script>)。',
    '',
    '算式 `2*3*4` 与正文 2*3*4 不误判，但支持 *轻量斜体* 与 ~~废弃方案~~。',
    '',
    '- [x] 已完成 **核心锁改造**',
    '- [ ] 待验证跨平台 CI',
    '  - 子项一 `python 3.9`',
    '  - 子项二 `python 3.12`',
    '',
    '```c++',
    'int main() { return 0; }',
    '```',
    '',
    '```ts',
    'const streaming = true;',
  ].join('\r\n');

  const html = renderMarkdown(md);
  // R14: Cross-token bold containing `*` inside backticks
  assert.ok(html.includes('<p class="md-subhead"><strong>修复 <code>a*b</code> 的计算逻辑</strong></p>'), html);
  // R13: External https link + clickable local file chip + zero javascript:/data: anchors
  assert.ok(
    html.includes('<a class="md-link" href="https://github.com/NathanielbeeLee/model-council" target="_blank" rel="noopener noreferrer">官方仓库</a>'),
    html
  );
  assert.ok(
    html.includes('<button type="button" class="md-file-ref" data-copy-text="/Users/demo/model-council/rules/AGENTS.md:33"'),
    html
  );
  assert.ok(html.includes('<code>rules/AGENTS.md:33</code></button>'), html);
  assert.ok(!html.includes('href="javascript:'), 'javascript: scheme must never render an anchor');
  assert.ok(!html.includes('href="data:'), 'data: scheme must never render an anchor');

  // Arithmetic 2*3*4 untouched while *italic* and ~~del~~ work
  assert.ok(html.includes('2*3*4'), html);
  assert.ok(html.includes('<em>轻量斜体</em>'), html);
  assert.ok(html.includes('<del>废弃方案</del>'), html);

  // Task items + 2-level nested list + c++ code block + unclosed streaming ts fence
  assert.ok(html.includes('class="md-task-box checked"'), html);
  assert.ok(html.includes('<ul><li>子项一 <code>python 3.9</code></li><li>子项二 <code>python 3.12</code></li></ul>'), html);
  assert.ok(html.includes('<div class="code-block"><div class="code-head"><span class="code-lang">c++</span><button type="button" class="btn-code-copy"'), html);
  assert.ok(html.includes('<span class="code-lang">ts</span>') && html.includes('const streaming = true;'), html);

  // R16: WeakMap copy feedback preserves child <code> DOM on rich buttons and never sticks on '已复制' during rapid double-click
  const scheduled = new Map();
  const fakeSchedule = (k, fn) => scheduled.set(k, fn);

  const plainBtn = {
    textContent: '复制',
    children: [],
    classList: {
      _s: new Set(),
      add(c) { this._s.add(c); },
      remove(c) { this._s.delete(c); },
      contains(c) { return this._s.has(c); },
    },
  };
  triggerCopyFeedback(plainBtn, fakeSchedule);
  assert.equal(plainBtn.textContent, '已复制');
  // Rapid second click BEFORE timer fires must remember original '复制', NOT '已复制'!
  const resetPlain = triggerCopyFeedback(plainBtn, fakeSchedule);
  resetPlain();
  assert.equal(plainBtn.textContent, '复制');

  const childCodeNode = { tagName: 'CODE', textContent: 'rules/AGENTS.md:33' };
  const attrs = new Map();
  const fileChipBtn = {
    textContent: 'rules/AGENTS.md:33',
    children: [childCodeNode],
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: (k) => attrs.delete(k),
    classList: {
      _s: new Set(),
      add(c) { this._s.add(c); },
      remove(c) { this._s.delete(c); },
      contains(c) { return this._s.has(c); },
    },
  };
  const resetChip = triggerCopyFeedback(fileChipBtn, fakeSchedule);
  assert.equal(fileChipBtn.children[0], childCodeNode, 'Child <code> node must remain intact');
  assert.equal(fileChipBtn.textContent, 'rules/AGENTS.md:33', 'Rich button textContent must not be overwritten');
  assert.equal(attrs.get('data-copied'), ' ✓ 已复制');
  resetChip();
  assert.equal(attrs.has('data-copied'), false);

  // Exported Markdown brief excludes email, account_fp, and full host path
  const brief = buildSessionMarkdownBrief({
    title: '[架构压测] v4.5 全链路优化',
    mode: 'plan-audit',
    workspaceName: 'model-council',
    workdir: '/Users/secret_user/private/model-council',
    accountFp: '9e4859c8',
    accountLabel: 'secret@example.com',
    callerModel: 'Gemini 4 Carbon',
    callerEffort: 'high',
    model: 'gpt-6.3-astra',
    effort: 'high',
    dialogueRounds: 1,
    activeVerdict: 'agreed',
    activeConclusion: { text: '采用 O(1) 追加与单连接批量归档。' },
    turns: [
      {
        roundNumber: 1,
        phase: '架构压测',
        status: 'ok',
        callerModel: 'Gemini 4 Carbon',
        callerEffort: 'high',
        model: 'gpt-6.3-astra',
        effort: 'high',
        prompt: '请核验锁顺序',
        response: '锁顺序安全无死锁。',
      },
    ],
  });
  assert.ok(brief.includes('# v4.5 全链路优化'));
  assert.ok(brief.includes('采用 O(1) 追加与单连接批量归档。'));
  assert.ok(!brief.includes('secret@example.com'));
  assert.ok(!brief.includes('9e4859c8'));
  assert.ok(!brief.includes('/Users/secret_user'));
});

test('v4.5.0 Post-Review P1-09 / P2-01 / P2-02 / P2-03 / P2-06 hardening assertions', async () => {
  const convA = '11111111-1111-4111-8111-111111111111';
  const convB = '22222222-2222-4222-8222-222222222222';
  const td = mkdtempSync(join(tmpdir(), 'council-board-v45-postrev-'));
  try {
    const codexHome = join(td, 'codex_home');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, 'auth.json'), '{"acct":"current"}\n');
    const envObj = { CODEX_HOME: codexHome };
    const paths = resolveDataPaths(td);

    // P1-09: Legacy quota.json without `auth_sig` MUST NOT display unverified account data when auth.json exists
    writeFileSync(
      paths.quotaFile,
      JSON.stringify({
        checked_at: Date.now() / 1000,
        account_fp: 'legacyfp',
        account_label: 'legacy@example.com',
        plan_type: 'plus',
      })
    );
    // P2-02: Orphan conclude carrying convB on a root owned solely by convA MUST NOT mark convA's group as isSharedRoot
    const nowSec = Math.floor(Date.now() / 1000);
    const rows = [
      {
        ts: nowSec - 20,
        dispatch_id: 'd-only-a',
        mode: 'discuss',
        status: 'ok',
        session_id: 'sid-pure-a',
        root_session_id: 'sid-pure-a',
        agy_conversation_id: convA,
        title: '[研讨] 纯 A 议题',
        prompt: 'p',
        response: 'r',
      },
      {
        ts: nowSec - 10,
        dispatch_id: 'c-rogue-b',
        mode: 'conclude',
        verdict: 'agreed',
        status: 'ok',
        session_id: 'sid-pure-a',
        root_session_id: 'sid-pure-a',
        agy_conversation_id: convB,
        response: '不应污染共享根状态',
      },
    ];
    writeFileSync(paths.historyFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

    const st = buildBoardState('', paths, () => false, {
      conversationId: convA,
      strictConversationScope: true,
      env: envObj,
    });
    assert.equal(st.quotaStale, true, 'Legacy quota cache missing auth_sig must be marked stale');
    assert.equal(st.quota, null, 'Unverified legacy quota cache must be hidden until refreshed');
    assert.equal(st.sessions.length, 1);
    assert.equal(st.sessions[0].isSharedRoot, false, 'Orphan cross-conv conclude must not mark convA root as shared');

    // Round-2 P1-02: If `/api/refresh-quota` hits dispatch busy (`code === 11`) while unsigned legacy quota.json sits on disk,
    // `triggerQuotaRefresh` AND `createQuotaAutoRefreshController` MUST still return/keep `quota: null` (never resurrect legacy account!)
    const busyRefreshRes = await triggerQuotaRefresh(
      '',
      paths,
      async () => ({ code: 11, stdout: '', stderr: 'busy' }),
      envObj
    );
    assert.equal(busyRefreshRes.busy, true);
    assert.equal(busyRefreshRes.quota, null, 'triggerQuotaRefresh must never return unsigned legacy quota on busy exit=11');

    let appliedBusyQuota = 'unset';
    const autoQ = createQuotaAutoRefreshController({
      isHidden: () => false,
      getAuthSig: () => st.authSig,
      requestRefresh: async () => ({
        ok: true,
        busy: true,
        authSig: st.authSig,
        // Even if a buggy caller injected unsigned quota, controller strips it!
        quota: { account_fp: 'legacyfp', account_label: 'legacy@example.com' },
      }),
      onApplied: (d) => {
        appliedBusyQuota = d.quota;
      },
    });
    await autoQ.maybeRefresh({ authSig: st.authSig, quotaStale: true });
    assert.equal(appliedBusyQuota, null, 'Frontend auto-refresh controller must strip unsigned quota payloads');

    // Round-2 P1-05 parity fixture: agreed conclusion followed by `resume -s workspace-write --phase 执行磋商` clears activeVerdict in Node too!
    const parityRows = [
      ...rows.slice(0, 1),
      {
        ts: nowSec - 9,
        dispatch_id: 'c-valid-a',
        based_on_dispatch_id: 'd-only-a',
        mode: 'conclude',
        verdict: 'agreed',
        status: 'ok',
        session_id: 'sid-pure-a',
        root_session_id: 'sid-pure-a',
        agy_conversation_id: convA,
        response: '已达成共识',
      },
      {
        ts: nowSec - 5,
        dispatch_id: 'd-reconsult-a',
        mode: 'resume',
        phase: '执行磋商',
        sandbox: 'workspace-write',
        status: 'ok',
        session_id: 'sid-pure-a',
        root_session_id: 'sid-pure-a',
        agy_conversation_id: convA,
        title: '[研讨] 纯 A 议题',
        prompt: 'reconsult',
        response: 'reopened',
      },
    ];
    writeFileSync(paths.historyFile, parityRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const stReconsult = buildBoardState('', paths, () => false, {
      conversationId: convA,
      strictConversationScope: true,
      env: envObj,
    });
    assert.equal(stReconsult.sessions[0].activeVerdict, null, 'Write-mode 执行磋商 must clear activeVerdict in Node');

    // P2-03: runSessionCleanupAction forwards `--only-settled` when `onlySettled: true` is passed for archive
    let capturedArgs = null;
    const actRes = await runSessionCleanupAction(
      {
        sessionIds: ['sid-pure-a'],
        action: 'archive',
        onlySettled: true,
        conversationId: convA,
      },
      'manual',
      '2.5',
      paths,
      async (args) => {
        capturedArgs = args;
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            results: [{ session_id: 'sid-pure-a', root_session_id: 'sid-pure-a', ok: true, status: 'ok' }],
          }),
          stderr: '',
        };
      }
    );
    assert.equal(actRes.ok, true);
    assert.ok(capturedArgs && capturedArgs.includes('--only-settled'), 'onlySettled must pass --only-settled to Python');

    // Round-3 P1-06a: `cancelVerifiedActiveTurn` MUST honor `state === 'cancelling'` extra 25-tick saving grace window
    // and avoid force-killing when Python finishes saving within the grace window!
    mkdirSync(paths.activeDir, { recursive: true });
    mkdirSync(paths.locksDir, { recursive: true });
    const convKey = conversationScopeKey(convA);
    const activeTurnFile = join(paths.activeDir, `turn-${convKey}.json`);
    const lockTurnFile = join(paths.locksDir, `dispatch-${convKey}.lock`);
    const fakePid = 424242;
    writeFileSync(
      activeTurnFile,
      JSON.stringify({
        dispatch_id: 'did-cancelling-grace',
        pid: fakePid,
        mode: 'discuss',
        state: 'cancelling',
        activity: '正在保存已生成内容并安全终止…',
        session_id: 'sid-grace',
        root_session_id: 'sid-grace',
        agy_conversation_id: convA,
        started_at: nowSec - 3,
        updated_at: nowSec,
      })
    );
    writeFileSync(lockTurnFile, `L pid=${fakePid} dispatch_id=did-cancelling-grace phase=discuss\n`);
    let waitTicks = 0;
    let alive = true;
    let forceKillCount = 0;
    const baseTicks = process.platform === 'win32' ? 28 : 8;
    const cancelRes = await cancelVerifiedActiveTurn(
      { dispatchId: 'did-cancelling-grace', conversationId: convA, enforceConversationScope: true },
      paths,
      () => alive,
      {
        inspectCmdLine: () => 'python3 /path/to/council_dispatch.py discuss',
        onWaitTick: () => {
          waitTicks += 1;
          // Finish saving 6 ticks INTO the extra `state === 'cancelling'` grace window!
          if (waitTicks >= baseTicks + 6) {
            alive = false;
          }
        },
        killProcess: () => {
          forceKillCount += 1;
          return { status: 0 };
        },
      }
    );
    assert.equal(cancelRes.ok, true);
    assert.equal(waitTicks, baseTicks + 6, 'isSavingCancellation() must read targetActiveFile and extend grace ticks');
    assert.equal(forceKillCount, 0, 'Process exiting during saving grace window must NOT be force-killed');

    // Round-3 P1-06b: Dead-PID `recover-<did>.json` snapshot appears immediately in `buildBoardState` even before Python folds it!
    writeFileSync(
      join(paths.activeDir, 'recover-did-killed-midlock.json'),
      JSON.stringify({
        pid: 777777,
        ts: nowSec,
        record: {
          ts: nowSec,
          dispatch_id: 'did-killed-midlock',
          mode: 'discuss',
          status: 'interrupted',
          turn_started: true,
          session_id: 'sid-recovered-ui',
          root_session_id: 'sid-recovered-ui',
          agy_conversation_id: convA,
          title: '[研讨] 锁繁忙期间中断恢复',
          prompt: 'q',
          response: '已通过恢复日志兜底保留',
          error: 'interrupted_by_signal',
        },
      })
    );
    const stWithRec = buildBoardState('', paths, () => false, {
      conversationId: convA,
      strictConversationScope: true,
      env: envObj,
    });
    assert.ok(
      stWithRec.sessions.some((s) => s.rootSessionId === 'sid-recovered-ui'),
      'Dead-PID recover-*.json must materialize immediately on the board'
    );
  } finally {
    rmSync(td, { recursive: true, force: true });
  }

  // P2-01: Percent-encoded NUL/control placeholder in file:/// URI must be rejected and NEVER expand code-block placeholders
  const maliciousMd = [
    '查看 [伪造文件](file:///tmp/%00CODEBLOCK_0%00.py) 链接',
    '',
    '```js',
    'const onlyOneBlock = 1;',
    '```',
  ].join('\n');
  const safeHtml = renderMarkdown(maliciousMd);
  assert.equal((safeHtml.match(/class="code-block"/g) || []).length, 1, 'Percent-encoded NUL must never duplicate code blocks');
  assert.ok(!safeHtml.includes('data-copy-text="/tmp/'), 'Control-char file URI must not become a file-ref button');

  // P2-06: Hiding pane while copy feedback transient timer is pending immediately runs onCancel reset so button never sticks on '已复制'
  const clock = createFakeTimerHarness();
  let hidden = false;
  const sched = createBoardPollScheduler({
    isHidden: () => hidden,
    getConversationId: () => convA,
    onConversationChanged: () => {},
    hasActiveTurn: () => false,
    tickLive: () => {},
    refreshAges: () => {},
    fetchState: async () => ({ ok: true, status: 200, json: async () => ({ unchanged: true, conversationId: convA }) }),
    applyPayload: () => ({ reloaded: false, changed: false }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
  });
  await sched.start();
  const btn = {
    textContent: '复制',
    children: [],
    classList: {
      _s: new Set(),
      add(c) { this._s.add(c); },
      remove(c) { this._s.delete(c); },
      contains(c) { return this._s.has(c); },
    },
  };
  triggerCopyFeedback(btn, sched.scheduleTransient);
  assert.equal(btn.textContent, '已复制');
  hidden = true;
  sched.wakeIfVisible(); // parks & cancels transient timers -> must trigger onCancel reset!
  assert.equal(btn.textContent, '复制', 'Hiding pane must reset transient copy feedback immediately');
});

test('v4.6.0: friendly CLI error formatting, retry metadata, handoff message & board retry controller with auto-resume notification', async () => {
  const { EventEmitter } = await import('node:events');

  // 1) formatFriendlyCliError must never leak local python paths or raw "Command failed: python3.12 /Users/..."
  assert.equal(
    formatFriendlyCliError('', { killed: true, message: 'Command failed: python3.12 /Users/secret/council_dispatch.py quota' }, '刷新失败', '查询额度超时，请检查网络后重试'),
    '查询额度超时，请检查网络后重试'
  );
  const cleanedPathErr = formatFriendlyCliError('[model-council] cannot read /Users/alice/private/spec.md', null, '操作失败');
  assert.ok(!cleanedPathErr.includes('/Users/alice'), cleanedPathErr);
  assert.ok(cleanedPathErr.includes('<path>'), cleanedPathErr);

  // 2) buildRetryHandoffMessage includes full context and cleanly truncates >24KB responses with show command
  const bigResp = 'X'.repeat(25000);
  const handoffBig = buildRetryHandoffMessage(
    'did-old-1',
    {
      dispatchId: 'did-new-2',
      sessionId: '01a26c00-0000-7000-8000-000000000010',
      rootSessionId: '01a26c00-0000-7000-8000-000000000010',
      mode: 'resume',
      phase: '终审签核',
      sandbox: 'read-only',
      model: 'gpt-6.3-astra',
      effort: 'high',
      accountLabel: 'b@example.com',
      response: bigResp,
    },
    'python3 council_dispatch.py'
  );
  assert.ok(handoffBig.includes('[ModelCouncil 面板重试已完成]'));
  assert.ok(handoffBig.includes('source_dispatch_id: did-old-1'));
  assert.ok(handoffBig.includes('dispatch_id: did-new-2'));
  assert.ok(handoffBig.includes('python3 council_dispatch.py show --dispatch-id did-new-2'));

  // 3) readSessions marks only the latest failed turn as isLatestFailedTurn & flags started write-mode turns
  const td = mkdtempSync(join(tmpdir(), 'mc-v46-retry-'));
  try {
    const paths = resolveDataPaths(td);
    const convA = '11111111-1111-4111-8111-111111111111';
    const convB = '22222222-2222-4222-8222-222222222222';
    const nowSec = Math.floor(Date.now() / 1000);
    const rows = [
      // Topic 1: Turn 1 failed (superseded) -> Turn 2 ok -> Turn 3 failed (latest, read-only)
      {
        ts: nowSec - 300,
        dispatch_id: 'did-t1-fail-old',
        mode: 'discuss',
        phase: '立论对撞',
        status: 'timeout',
        turn_started: true,
        session_id: '01a26c00-1111-7000-8000-000000000001',
        root_session_id: '01a26c00-1111-7000-8000-000000000001',
        agy_conversation_id: convA,
        title: '[研讨] 主题一',
        sandbox: 'read-only',
        prompt: 'prompt 1',
        response: '',
        error: 'timeout',
      },
      {
        ts: nowSec - 200,
        dispatch_id: 'did-t1-ok',
        mode: 'resume',
        phase: '立论对撞',
        status: 'ok',
        turn_started: true,
        session_id: '01a26c00-1111-7000-8000-000000000001',
        root_session_id: '01a26c00-1111-7000-8000-000000000001',
        agy_conversation_id: convA,
        title: '[研讨] 主题一',
        sandbox: 'read-only',
        prompt: 'prompt 2',
        response: 'ok reply',
        error: '',
      },
      {
        ts: nowSec - 100,
        dispatch_id: 'did-t1-fail-latest',
        mode: 'resume',
        phase: '终审签核',
        status: 'quota_exhausted',
        turn_started: true,
        session_id: '01a26c00-1111-7000-8000-000000000001',
        root_session_id: '01a26c00-1111-7000-8000-000000000001',
        agy_conversation_id: convA,
        title: '[研讨] 主题一',
        sandbox: 'read-only',
        prompt: 'prompt 3',
        response: '部分回复',
        error: 'usageLimitExceeded',
      },
      // Topic 2: Started write-mode failed turn
      {
        ts: nowSec - 50,
        dispatch_id: 'did-write-fail',
        mode: 'run',
        phase: '编码协同',
        status: 'timeout',
        turn_started: true,
        session_id: '01a26c00-2222-7000-8000-000000000002',
        root_session_id: '01a26c00-2222-7000-8000-000000000002',
        agy_conversation_id: convA,
        title: '[编码] 主题二',
        sandbox: 'workspace-write',
        prompt: 'edit code',
        response: '',
        error: 'timeout',
      },
    ];
    writeFileSync(paths.historyFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');

    const parsed = readSessions(null, paths);
    const topic1 = parsed.sessions.find((s) => s.rootSessionId === '01a26c00-1111-7000-8000-000000000001');
    const topic2 = parsed.sessions.find((s) => s.rootSessionId === '01a26c00-2222-7000-8000-000000000002');
    assert.equal(topic1.turns[0].isLatestFailedTurn, false, 'Superseded failed turn must NOT be retryable');
    assert.equal(topic1.turns[1].isLatestFailedTurn, false);
    assert.equal(topic1.turns[2].isLatestFailedTurn, true, 'Latest failed turn must be retryable');
    assert.equal(topic1.turns[2].needsWriteConfirm, false);
    assert.equal(topic2.turns[0].isLatestFailedTurn, true);
    assert.equal(topic2.turns[0].needsWriteConfirm, true, 'Started write-mode turn must require confirmation');

    // mergeActiveTurnIntoSessions clears isLatestFailedTurn while live
    const merged = mergeActiveTurnIntoSessions(parsed.sessions, {
      dispatchId: 'did-live-now',
      mode: 'resume',
      phase: '终审签核',
      state: 'reasoning',
      activity: 'GPT 正在重试…',
      sessionId: '01a26c00-1111-7000-8000-000000000001',
      rootSessionId: '01a26c00-1111-7000-8000-000000000001',
      title: '[研讨] 主题一',
      sandbox: 'read-only',
      startedAt: nowSec,
      updatedAt: nowSec,
      prompt: 'retry',
      partialResponse: '',
    }, null);
    const liveTopic1 = merged.find((s) => s.rootSessionId === '01a26c00-1111-7000-8000-000000000001');
    assert.equal(liveTopic1.turns[2].isLatestFailedTurn, false, 'Live topic must suppress retry button on prior turn');

    // 4) createBoardRetryController: guards, write confirm, quota-exhausted (no notify), success (notifies left conv)
    const spawnedCalls = [];
    const notifyCalls = [];
    let currentFakeChild = null;
    const fakeNow = () => 1_700_000_000_000;

    const retryCtrl = createBoardRetryController({
      now: fakeNow,
      resolveDataPaths: () => paths,
      isPidAlive: () => false,
      spawnRetry: (scriptArgs, cid) => {
        const ch = new EventEmitter();
        ch.stdout = new EventEmitter();
        ch.stderr = new EventEmitter();
        ch.pid = 42424;
        currentFakeChild = ch;
        spawnedCalls.push({ scriptArgs, cid });
        return ch;
      },
      notifyConversation: async (cid, msg, opts) => {
        notifyCalls.push({ cid, msg, opts });
        return { ok: true, error: '' };
      },
      formatDispatchCliPrefix: () => 'python3 council_dispatch.py',
    });

    // Cross-conv & superseded guards
    assert.equal(retryCtrl.startRetry({ conversationId: convB, dispatchId: 'did-t1-fail-latest' }).ok, false);
    assert.equal(retryCtrl.startRetry({ conversationId: convA, dispatchId: 'did-t1-fail-old' }).ok, false);

    // Write-mode confirm gate
    const wGate = retryCtrl.startRetry({ conversationId: convA, dispatchId: 'did-write-fail' });
    assert.equal(wGate.ok, false);
    assert.equal(wGate.needsWriteConfirm, true);

    // Case A: Quota still exhausted (exit 10) -> MUST NOT notify left conversation!
    const rQuota = retryCtrl.startRetry({ conversationId: convA, dispatchId: 'did-t1-fail-latest' });
    assert.equal(rQuota.ok, true);
    assert.equal(retryCtrl.getStatusForConversation(convA).inFlight, true);
    // Duplicate retry while inFlight must be rejected as busy
    const rBusy = retryCtrl.startRetry({ conversationId: convA, dispatchId: 'did-t1-fail-latest' });
    assert.equal(rBusy.ok, false);
    assert.equal(rBusy.busy, true);

    // State ETag must change when retryStatus transitions from inFlight to outcome
    const stInFlight = buildBoardState('', paths, () => false, {
      conversationId: convA,
      strictConversationScope: true,
      retryStatus: retryCtrl.getStatusForConversation(convA),
    });
    assert.equal(stInFlight.retryStatus.inFlight, true);

    currentFakeChild.emit('close', 10);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(notifyCalls.length, 0, 'Quota-exhausted retry must NEVER cancel/wake left conversation');
    const stQuotaFail = retryCtrl.getStatusForConversation(convA);
    assert.equal(stQuotaFail.inFlight, false);
    assert.equal(stQuotaFail.lastOutcome.status, 'quota_exhausted');
    const stBoardAfterQuota = buildBoardState(stInFlight.etag, paths, () => false, {
      conversationId: convA,
      strictConversationScope: true,
      retryStatus: stQuotaFail,
    });
    assert.equal(stBoardAfterQuota.unchanged, false, 'ETag must invalidate when retry finishes');

    // Case B: Successful retry (exit 0) -> MUST notify left conversation with handoff message!
    const rOk = retryCtrl.startRetry({ conversationId: convA, dispatchId: 'did-t1-fail-latest' });
    assert.equal(rOk.ok, true);
    assert.ok(spawnedCalls[1].scriptArgs.includes('--no-record-preflight-quota'));
    assert.ok(spawnedCalls[1].scriptArgs.includes('board_retry'));
    currentFakeChild.stdout.emit(
      'data',
      '[model-council] mode=resume status=ok elapsed=12.4s\nsession_id: 01a26c00-1111-7000-8000-000000000001\nroot_session_id: 01a26c00-1111-7000-8000-000000000001\ndispatch_id: did-retried-ok\n--- CODEX RESPONSE ---\n终审签核通过，可以合并发布。\n'
    );
    currentFakeChild.emit('close', 0);
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(notifyCalls.length, 1, 'Successful retry must wake left main conversation');
    assert.equal(notifyCalls[0].cid, convA);
    assert.ok(notifyCalls[0].msg.includes('[ModelCouncil 面板重试已完成]'));
    assert.ok(notifyCalls[0].msg.includes('did-retried-ok'));
    assert.ok(notifyCalls[0].msg.includes('终审签核通过，可以合并发布。'));
    const stDone = retryCtrl.getStatusForConversation(convA);
    assert.equal(stDone.inFlight, false);
    assert.equal(stDone.lastOutcome.ok, true);
    assert.equal(stDone.lastOutcome.notified, true);
  } finally {
    rmSync(td, { recursive: true, force: true });
  }
});

test('v4.7.0: per-account concurrency snapshot, ETag invalidation, settings overrides & queue-action bump/bypass', async () => {
  const td = mkdtempSync(join(tmpdir(), 'mc-v47-conc-'));
  try {
    const paths = resolveDataPaths(td);
    mkdirSync(paths.activeDir, { recursive: true });
    mkdirSync(paths.locksDir, { recursive: true });

    const convA = '11111111-4700-4111-8111-111111111111';
    const convB = '22222222-4700-4222-8222-222222222222';
    const convC = '33333333-4700-4333-8333-333333333333';

    // 1) Settings parsing & sanitization for default_account_concurrency & account_concurrency
    writeFileSync(
      paths.settingsFile,
      JSON.stringify({
        strategy: 'auto',
        default_account_concurrency: 1,
        account_concurrency: {
          fp_acct_b: 3,
          bad_high: 99,
          '../bad': 2,
        },
      }),
      'utf-8'
    );
    const settings = readSettings(paths);
    assert.equal(settings.default_account_concurrency, 1);
    assert.deepEqual(settings.account_concurrency, { fp_acct_b: 3 });
    assert.equal(getAccountConcurrencyLimit(settings, 'fp_acct_a'), 1);
    assert.equal(getAccountConcurrencyLimit(settings, 'fp_acct_b'), 3);

    // 2) Live turns across 3 conversations on 2 accounts (Account A: 1 running + 1 queued; Account B: 1 running)
    const keyA = conversationScopeKey(convA);
    const keyB = conversationScopeKey(convB);
    const keyC = conversationScopeKey(convC);
    const nowSec = Math.floor(Date.now() / 1000);

    const writeLive = (key, convId, obj) => {
      writeFileSync(join(paths.activeDir, `turn-${key}.json`), JSON.stringify({ agy_conversation_id: convId, ...obj }), 'utf-8');
      writeFileSync(
        join(paths.locksDir, `dispatch-${key}.lock`),
        ` pid=${obj.pid} ts=${nowSec} dispatch_id=${obj.dispatch_id} phase=discuss\n`,
        'utf-8'
      );
    };

    writeLive(keyA, convA, {
      dispatch_id: 'did-run-a',
      pid: 70001,
      mode: 'discuss',
      phase: '立论对撞',
      state: 'reasoning',
      activity: 'GPT 正在深度推理…',
      title: '机密标题 A（不得泄漏到 B）',
      account_fp: 'fp_acct_a',
      account_label: 'a@example.com',
      started_at: nowSec - 10,
      updated_at: nowSec,
      prompt: 'secret prompt A',
      partial_response: '',
    });
    writeLive(keyB, convB, {
      dispatch_id: 'did-queue-b',
      pid: 70002,
      mode: 'discuss',
      phase: '立论对撞',
      state: 'queued',
      slot_acquired: false,
      queue_protocol: 2,
      activity: '账号 a@example.com 并发已满（1/1），排队等待空槽位…',
      title: '排队中的主题 B',
      account_fp: 'fp_acct_a',
      account_label: 'a@example.com',
      queue_account_fp: 'fp_acct_a',
      queue_account_label: 'a@example.com',
      queue_limit: 1,
      queue_active_count: 1,
      queued_at: nowSec - 5,
      started_at: nowSec - 6,
      updated_at: nowSec,
      prompt: 'prompt B',
      partial_response: '',
    });
    writeLive(keyC, convC, {
      dispatch_id: 'did-run-c',
      pid: 70003,
      mode: 'run',
      phase: '编码协同',
      state: 'editing',
      activity: 'GPT 正在修改工作区文件…',
      title: '机密标题 C',
      account_fp: 'fp_acct_b',
      account_label: 'b@example.com',
      started_at: nowSec - 4,
      updated_at: nowSec,
      prompt: 'secret prompt C',
      partial_response: '',
    });

    const alivePids = new Set([70001, 70002, 70003]);
    const pidCheck = (p) => alivePids.has(Number(p));

    // Build board state for convB (queued turn) — must see concurrency counts cleanly without leaking convA/convC titles or prompts!
    const stB1 = buildBoardState('', paths, pidCheck, {
      conversationId: convB,
      strictConversationScope: true,
    });
    assert.equal(stB1.unchanged, false);
    assert.equal(stB1.activeTurn.state, 'queued');
    assert.equal(stB1.activeTurn.queueAccountFp, 'fp_acct_a');
    assert.equal(stB1.activeTurn.queueLimit, 1);
    assert.equal(stB1.activeTurn.queueActiveCount, 1);
    assert.equal(stB1.concurrency.totalRunning, 2);
    assert.equal(stB1.concurrency.totalQueued, 1);
    assert.equal(stB1.concurrency.currentAccountFp, 'fp_acct_a');
    assert.equal(stB1.concurrency.currentAccountRunning, 1);
    assert.equal(stB1.concurrency.currentAccountQueued, 1);
    assert.equal(stB1.concurrency.currentAccountLimit, 1);
    assert.equal(stB1.concurrency.byAccount[0].accountFp, 'fp_acct_a');
    assert.equal(stB1.concurrency.byAccount[1].accountFp, 'fp_acct_b');
    assert.equal(stB1.concurrency.byAccount[1].limit, 3);
    const serializedConc = JSON.stringify(stB1.concurrency);
    assert.ok(!serializedConc.includes('机密标题'), 'Concurrency snapshot must never leak cross-conversation titles');
    assert.ok(!serializedConc.includes('secret prompt'), 'Concurrency snapshot must never leak cross-conversation prompts');

    // Merged liveTurn preserves queue metadata for detail card rendering
    assert.equal(stB1.sessions.length, 1);
    assert.equal(stB1.sessions[0].turns[0].liveState, 'queued');
    assert.equal(stB1.sessions[0].turns[0].queueLimit, 1);
    assert.equal(stB1.sessions[0].turns[0].queueActiveCount, 1);

    // When convC finishes (PID 70003 exits), convB's ETag MUST invalidate because totalRunning drops 2 -> 1!
    alivePids.delete(70003);
    const stB2 = buildBoardState(stB1.etag, paths, pidCheck, {
      conversationId: convB,
      strictConversationScope: true,
    });
    assert.equal(stB2.unchanged, false, 'Cross-conversation running count drop must invalidate ETag');
    assert.equal(stB2.concurrency.totalRunning, 1);
    assert.equal(stB2.concurrency.totalQueued, 1);

    // 3) handleQueuedTurnAction guards, bypass_once, bump_and_start, and ceiling fallback
    assert.equal(
      (await handleQueuedTurnAction({ action: 'bad', dispatchId: 'did-queue-b', conversationId: convB, enforceConversationScope: true }, paths, pidCheck)).ok,
      false
    );
    assert.equal(
      (await handleQueuedTurnAction({ action: 'bypass_once', dispatchId: 'did-queue-b', conversationId: convA, enforceConversationScope: true }, paths, pidCheck)).ok,
      false,
      'Cross-conversation queue action must be rejected'
    );
    const alreadyRunning = await handleQueuedTurnAction(
      { action: 'bump_and_start', dispatchId: 'did-run-a', conversationId: convA, enforceConversationScope: true },
      paths,
      pidCheck
    );
    assert.equal(alreadyRunning.ok, true);
    assert.equal(alreadyRunning.alreadyStarted, true);

    // bypass_once writes atomic JSON bypass-<did>.req without touching settings
    const bypassRes = await handleQueuedTurnAction(
      {
        action: 'bypass_once',
        dispatchId: 'did-queue-b',
        conversationId: convB,
        expectedAccountFp: 'fp_acct_a',
        enforceConversationScope: true,
      },
      paths,
      pidCheck
    );
    assert.equal(bypassRes.ok, true);
    assert.equal(bypassRes.queuedCmd, true);
    assert.equal(bypassRes.action, 'bypass_once');
    const bypassMarker = join(paths.activeDir, 'bypass-did-queue-b.req');
    assert.ok(existsSync(bypassMarker), 'bypass_once must create bypass-<did>.req marker');
    const bypassReqJson = JSON.parse(readFileSync(bypassMarker, 'utf-8'));
    assert.equal(bypassReqJson.action, 'bypass_once');
    assert.equal(bypassReqJson.account_fp, 'fp_acct_a');
    assert.equal(bypassReqJson.dispatch_id, 'did-queue-b');
    rmSync(bypassMarker, { force: true });

    // v4.7.1: bump_and_start delegates atomic bump+claim to the targeted queued Python process via JSON .req
    const bumpRes = await handleQueuedTurnAction(
      {
        action: 'bump_and_start',
        dispatchId: 'did-queue-b',
        conversationId: convB,
        expectedAccountFp: 'fp_acct_a',
        enforceConversationScope: true,
      },
      paths,
      pidCheck
    );
    assert.equal(bumpRes.ok, true);
    assert.equal(bumpRes.queuedCmd, true);
    assert.equal(bumpRes.action, 'bump_and_start');
    assert.equal(bumpRes.accountFp, 'fp_acct_a');
    assert.ok(existsSync(bypassMarker), 'bump_and_start must write targeted JSON .req for the queued process');
    const bumpReqJson = JSON.parse(readFileSync(bypassMarker, 'utf-8'));
    assert.equal(bumpReqJson.action, 'bump_and_start');
    assert.equal(bumpReqJson.account_fp, 'fp_acct_a');
    assert.equal(bumpReqJson.dispatch_id, 'did-queue-b');
    rmSync(bypassMarker, { force: true });

    // v4.7.1 P1-06: Hard 6-slot physical ceiling rejects BOTH bump_and_start and bypass_once without writing .req!
    writeLive(keyB, convB, {
      dispatch_id: 'did-queue-b',
      pid: 70002,
      mode: 'discuss',
      phase: '立论对撞',
      state: 'queued',
      slot_acquired: false,
      queue_protocol: 2,
      activity: '账号 a@example.com 并发已满（6/6），排队等待空槽位…',
      title: '排队中的主题 B',
      account_fp: 'fp_acct_a',
      account_label: 'a@example.com',
      queue_account_fp: 'fp_acct_a',
      queue_account_label: 'a@example.com',
      queue_limit: 6,
      queue_active_count: 6,
      queued_at: nowSec - 5,
      started_at: nowSec - 6,
      updated_at: nowSec,
      prompt: 'prompt B',
      partial_response: '',
    });
    const ceilBump = await handleQueuedTurnAction(
      { action: 'bump_and_start', dispatchId: 'did-queue-b', conversationId: convB, enforceConversationScope: true },
      paths,
      pidCheck
    );
    assert.equal(ceilBump.ok, false);
    assert.equal(ceilBump.atMaxCeiling, true);
    assert.ok(!existsSync(bypassMarker), 'bump_and_start at ceiling=6 must NOT write bypass marker');

    const ceilBypass = await handleQueuedTurnAction(
      { action: 'bypass_once', dispatchId: 'did-queue-b', conversationId: convB, enforceConversationScope: true },
      paths,
      pidCheck
    );
    assert.equal(ceilBypass.ok, false);
    assert.equal(ceilBypass.atMaxCeiling, true);
    assert.ok(!existsSync(bypassMarker), 'bypass_once at ceiling=6 must NOT write bypass marker');

    // Direct unit check on computeConcurrencySnapshot with empty turns
    const emptySnap = computeConcurrencySnapshot([], settings, { account_fp: 'fp_acct_b', account_label: 'b@example.com' }, null);
    assert.equal(emptySnap.totalRunning, 0);
    assert.equal(emptySnap.totalQueued, 0);
    assert.equal(emptySnap.currentAccountLimit, 3);
    assert.equal(emptySnap.currentAccountHasOverride, true);
  } finally {
    rmSync(td, { recursive: true, force: true });
  }
});

test('v4.7.1: P1/P2 hardening (write safety, slot_acquired, queue protocol v2, CRLF/>140KB handoff, inflight race & unstarted rounds)', async () => {
  const { EventEmitter } = await import('node:events');
  const td = mkdtempSync(join(tmpdir(), 'mc-v471-hardening-'));
  try {
    const paths = resolveDataPaths(td);
    mkdirSync(paths.activeDir, { recursive: true });
    mkdirSync(paths.locksDir, { recursive: true });

    const convA = '11111111-4710-4111-8111-111111111111';
    const convB = '22222222-4710-4222-8222-222222222222';
    const keyA = conversationScopeKey(convA);
    const keyB = conversationScopeKey(convB);
    const nowSec = Math.floor(Date.now() / 1000);

    // 1) P1-01 & P2: start_uncertain, inherited write_retry_risk, legacy fallback & unstarted round numbering
    const rows = [
      // Topic 1: start_uncertain on workspace-write -> counts as round 1 AND needsWriteConfirm=true
      {
        ts: nowSec - 100,
        dispatch_id: 'did-w-uncertain',
        mode: 'run',
        phase: '编码协同',
        status: 'timeout',
        turn_started: false,
        start_uncertain: true,
        write_retry_risk: true,
        session_id: '01a27000-1111-7000-8000-000000000001',
        root_session_id: '01a27000-1111-7000-8000-000000000001',
        agy_conversation_id: convA,
        title: '[编码] 不确定启动写入',
        sandbox: 'workspace-write',
        prompt: 'apply patch',
        response: '',
        error: 'RPC timeout waiting for turn/start',
      },
      // Topic 2: inherited write_retry_risk on a pre-flight failed retry -> roundNumber=null AND needsWriteConfirm=true!
      {
        ts: nowSec - 90,
        dispatch_id: 'did-w-orig',
        mode: 'run',
        phase: '编码协同',
        status: 'timeout',
        turn_started: true,
        write_retry_risk: true,
        session_id: '01a27000-2222-7000-8000-000000000002',
        root_session_id: '01a27000-2222-7000-8000-000000000002',
        agy_conversation_id: convA,
        title: '[编码] 链式写入风险继承',
        sandbox: 'workspace-write',
        prompt: 'edit file',
        response: '',
        error: 'timeout',
      },
      {
        ts: nowSec - 80,
        dispatch_id: 'did-w-chain-preflight',
        mode: 'resume',
        phase: '编码协同',
        status: 'timeout',
        turn_started: false,
        start_uncertain: false,
        write_retry_risk: true,
        retried_from_dispatch_id: 'did-w-orig',
        session_id: '01a27000-2222-7000-8000-000000000002',
        root_session_id: '01a27000-2222-7000-8000-000000000002',
        agy_conversation_id: convA,
        title: '[编码] 链式写入风险继承',
        sandbox: 'workspace-write',
        prompt: 'retry edit',
        response: '',
        error: 'queue wait timeout',
      },
      // Topic 3: Legacy workspace-write record without write_retry_risk/turn_started -> conservative needsWriteConfirm=true
      {
        ts: nowSec - 70,
        dispatch_id: 'did-w-legacy',
        mode: 'run',
        phase: '编码协同',
        status: 'error',
        session_id: '01a27000-3333-7000-8000-000000000003',
        root_session_id: '01a27000-3333-7000-8000-000000000003',
        agy_conversation_id: convA,
        title: '[编码] 旧版记录兜底',
        sandbox: 'workspace-write',
        prompt: 'legacy edit',
        response: '',
        error: 'connection dropped',
      },
      // Topic 4: Read-only pre-turn failures (queue timeout + startup error with turn_started: false) -> roundNumber=null
      {
        ts: nowSec - 60,
        dispatch_id: 'did-ro-qtimeout',
        mode: 'discuss',
        phase: '立论对撞',
        status: 'timeout',
        reason: 'queue_timeout',
        turn_started: false,
        session_id: '01a27000-4444-7000-8000-000000000004',
        root_session_id: '01a27000-4444-7000-8000-000000000004',
        agy_conversation_id: convA,
        title: '[研讨] 未启动轮次不编号',
        sandbox: 'read-only',
        prompt: 'discuss q1',
        response: '',
        error: 'queue wait timeout',
      },
      {
        ts: nowSec - 50,
        dispatch_id: 'did-ro-startfail',
        mode: 'discuss',
        phase: '立论对撞',
        status: 'error',
        turn_started: false,
        session_id: '01a27000-4444-7000-8000-000000000004',
        root_session_id: '01a27000-4444-7000-8000-000000000004',
        agy_conversation_id: convA,
        title: '[研讨] 未启动轮次不编号',
        sandbox: 'read-only',
        prompt: 'discuss q2',
        response: '',
        error: 'app-server failed to start',
      },
    ];
    writeFileSync(paths.historyFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');

    const parsed = readSessions(null, paths);
    const tUncertain = parsed.sessions.find((s) => s.rootSessionId === '01a27000-1111-7000-8000-000000000001');
    const tChain = parsed.sessions.find((s) => s.rootSessionId === '01a27000-2222-7000-8000-000000000002');
    const tLegacy = parsed.sessions.find((s) => s.rootSessionId === '01a27000-3333-7000-8000-000000000003');
    const tRo = parsed.sessions.find((s) => s.rootSessionId === '01a27000-4444-7000-8000-000000000004');

    assert.equal(tUncertain.dialogueRounds, 1);
    assert.equal(tUncertain.turns[0].roundNumber, 1);
    assert.equal(tUncertain.turns[0].needsWriteConfirm, true);

    assert.equal(tChain.dialogueRounds, 1, 'Pre-flight failed retry must not increment dialogueRounds');
    assert.equal(tChain.turns[0].roundNumber, 1);
    assert.equal(tChain.turns[1].roundNumber, null);
    assert.equal(tChain.turns[1].isLatestFailedTurn, true);
    assert.equal(tChain.turns[1].needsWriteConfirm, true, 'Inherited write_retry_risk must still require write confirmation');

    assert.equal(tLegacy.turns[0].needsWriteConfirm, true, 'Legacy write record without flags must conservatively require confirmation');

    assert.equal(tRo.dialogueRounds, 0, 'Unstarted pre-turn failures must not increment dialogueRounds');
    assert.deepEqual(tRo.turns.map((t) => t.roundNumber), [null, null]);
    const briefMd = buildSessionMarkdownBrief(tRo);
    assert.ok(briefMd.includes('## 排队等待超时'), briefMd);
    assert.ok(briefMd.includes('## 派发前启动失败'), briefMd);
    assert.ok(!briefMd.includes('派发前额度拦截'), briefMd);

    // 2) P1-05 & P1-07: slot_acquired=false excluded from running count; protocol v1 & expectedAccountFp mismatch rejected
    const writeLive = (key, convId, obj) => {
      writeFileSync(join(paths.activeDir, `turn-${key}.json`), JSON.stringify({ agy_conversation_id: convId, ...obj }), 'utf-8');
      writeFileSync(
        join(paths.locksDir, `dispatch-${key}.lock`),
        ` pid=${obj.pid} ts=${nowSec} dispatch_id=${obj.dispatch_id} phase=discuss\n`,
        'utf-8'
      );
    };
    // Conv A: pre-flight turn (slot_acquired: false, state: 'connecting') must NOT inflate running count!
    writeLive(keyA, convA, {
      dispatch_id: 'did-preflight-a',
      pid: 81001,
      mode: 'discuss',
      state: 'connecting',
      slot_acquired: false,
      queue_protocol: 2,
      account_fp: 'fp_acct_x',
      account_label: 'x@example.com',
      started_at: nowSec - 1,
      updated_at: nowSec,
      prompt: 'connecting',
    });
    // Conv B: legacy protocol v1 queued turn (no queue_protocol field)
    writeLive(keyB, convB, {
      dispatch_id: 'did-legacy-q',
      pid: 81002,
      mode: 'discuss',
      state: 'queued',
      account_fp: 'fp_acct_x',
      queue_account_fp: 'fp_acct_x',
      queue_limit: 1,
      queue_active_count: 1,
      started_at: nowSec - 5,
      updated_at: nowSec,
      prompt: 'legacy queued',
    });
    const alivePids = new Set([81001, 81002]);
    const pidCheck = (p) => alivePids.has(Number(p));
    const stPreflight = buildBoardState('', paths, pidCheck, {
      conversationId: convA,
      strictConversationScope: true,
    });
    assert.equal(stPreflight.concurrency.totalRunning, 0, 'slot_acquired=false pre-flight turn must not count as running');
    assert.equal(stPreflight.concurrency.totalQueued, 1);

    const legacyProtoRes = await handleQueuedTurnAction(
      { action: 'bump_and_start', dispatchId: 'did-legacy-q', conversationId: convB, enforceConversationScope: true },
      paths,
      pidCheck
    );
    assert.equal(legacyProtoRes.ok, false);
    assert.equal(legacyProtoRes.legacyProtocol, true);

    // Upgrade Conv B to protocol v2 -> mismatched expectedAccountFp must be rejected
    writeLive(keyB, convB, {
      dispatch_id: 'did-v2-q',
      pid: 81002,
      mode: 'discuss',
      state: 'queued',
      slot_acquired: false,
      queue_protocol: 2,
      account_fp: 'fp_acct_y',
      queue_account_fp: 'fp_acct_y',
      queue_limit: 1,
      queue_active_count: 1,
      started_at: nowSec - 5,
      updated_at: nowSec,
      prompt: 'v2 queued',
    });
    const mismatchRes = await handleQueuedTurnAction(
      {
        action: 'bump_and_start',
        dispatchId: 'did-v2-q',
        conversationId: convB,
        expectedAccountFp: 'fp_acct_x',
        enforceConversationScope: true,
      },
      paths,
      pidCheck
    );
    assert.equal(mismatchRes.ok, false);
    assert.equal(mismatchRes.accountChanged, true);
    assert.ok(!existsSync(join(paths.activeDir, 'bypass-did-v2-q.req')));

    // 3) P1-01 strict allowWriteRetry + P1-08 UTF-16 surrogate safety, >140KB CRLF stdout, incomplete_handoff, Windows compact fallback, inflight-until-notified, queue_timeout
    const surrogateStr = `abc🚀def`;
    // 'a','b','c' (3) + high surrogate (1) -> slicing at 4 must back off to 3 instead of leaving a lone high surrogate!
    const sliced = sliceSafeUtf16(surrogateStr, 4);
    assert.equal(sliced, 'abc');

    let fakeChild = null;
    const notifyCalls = [];
    let notifyResolver = null;
    let notifyBehavior = 'ok';
    let fakePlatform = 'darwin';

    const retryCtrl = createBoardRetryController({
      now: () => 1_700_000_000_000,
      resolveDataPaths: () => paths,
      isPidAlive: () => false,
      platform: 'darwin',
      spawnRetry: () => {
        const ch = new EventEmitter();
        ch.stdout = new EventEmitter();
        ch.stderr = new EventEmitter();
        ch.pid = 51515;
        fakeChild = ch;
        return ch;
      },
      notifyConversation: async (cid, msg, opts) => {
        notifyCalls.push({ cid, msg, opts });
        if (notifyBehavior === 'pending') {
          return await new Promise((resolve) => {
            notifyResolver = resolve;
          });
        }
        if (notifyBehavior === 'argTooLongOnce') {
          notifyBehavior = 'ok';
          return { ok: false, argTooLong: true, error: 'E2BIG' };
        }
        return { ok: true, argTooLong: false, error: '' };
      },
      formatDispatchCliPrefix: () => 'python3 council_dispatch.py',
    });

    // Strict allowWriteRetry === true: string "false" must NOT bypass write confirm!
    const strFalseRes = retryCtrl.startRetry({
      conversationId: convA,
      dispatchId: 'did-w-chain-preflight',
      allowWriteRetry: 'false',
    });
    assert.equal(strFalseRes.ok, false);
    assert.equal(strFalseRes.needsWriteConfirm, true, 'allowWriteRetry="false" must NOT be coerced to true');

    // Case 3a: >140KB CRLF stdout with history_saved=false -> truncated body MUST NOT notify fake success!
    assert.equal(retryCtrl.startRetry({ conversationId: convA, dispatchId: 'did-ro-startfail' }).ok, true);
    const bigBody = `${'中文测试段落🚀'.repeat(20000)}\r\n`; // >140KB
    const crlfHead =
      '[model-council] mode=discuss status=ok elapsed=9.1s\r\n' +
      'session_id: 01a27000-4444-7000-8000-000000000004\r\n' +
      'root_session_id: 01a27000-4444-7000-8000-000000000004\r\n' +
      'dispatch_id: did-big-unsaved\r\n' +
      'history_saved: false\r\n' +
      '--- CODEX RESPONSE ---\r\n';
    // Split raw UTF-8 Buffer mid-character to exercise StringDecoder('utf8')
    const rawBuf = Buffer.from(crlfHead + bigBody, 'utf-8');
    fakeChild.stdout.emit('data', rawBuf.subarray(0, crlfHead.length + 1));
    fakeChild.stdout.emit('data', rawBuf.subarray(crlfHead.length + 1));
    fakeChild.emit('close', 0);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(notifyCalls.length, 0, 'Truncated stdout with history_saved=false must NOT notify as success');
    assert.equal(retryCtrl.getStatusForConversation(convA).lastOutcome.status, 'incomplete_handoff');
    assert.equal(retryCtrl.getStatusForConversation(convA).lastOutcome.ok, false);

    // Case 3b: >140KB CRLF stdout with history_saved=true -> header metadata retained, argTooLong triggers compact show fallback,
    // AND inflightByConv stays busy until notifyConversation finishes!
    // Append saved turn to history so findSavedTurn locates it
    const savedBigRec = {
      ts: nowSec - 10,
      dispatch_id: 'did-big-saved',
      mode: 'discuss',
      phase: '立论对撞',
      status: 'ok',
      turn_started: true,
      session_id: '01a27000-4444-7000-8000-000000000004',
      root_session_id: '01a27000-4444-7000-8000-000000000004',
      agy_conversation_id: convA,
      title: '[研讨] 未启动轮次不编号',
      sandbox: 'read-only',
      prompt: 'discuss q2',
      response: 'A'.repeat(60000),
      error: '',
    };
    // Test pending inflight lock during notify first
    notifyBehavior = 'pending';
    assert.equal(retryCtrl.startRetry({ conversationId: convA, dispatchId: 'did-ro-startfail' }).ok, true);
    writeFileSync(
      paths.historyFile,
      [...rows, savedBigRec].map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf-8'
    );
    const savedHead =
      '[model-council] mode=discuss status=ok elapsed=8.2s\r\n' +
      'session_id: 01a27000-4444-7000-8000-000000000004\r\n' +
      'root_session_id: 01a27000-4444-7000-8000-000000000004\r\n' +
      'dispatch_id: did-big-saved\r\n' +
      'history_saved: true\r\n' +
      '--- CODEX RESPONSE ---\r\n';
    fakeChild.stdout.emit('data', Buffer.from(savedHead + 'A'.repeat(160000), 'utf-8'));
    fakeChild.emit('close', 0);
    await new Promise((r) => setTimeout(r, 15));
    // While notifyConversation is awaiting, convA MUST still report inFlight=true and reject concurrent retries!
    assert.equal(retryCtrl.getStatusForConversation(convA).inFlight, true, 'inflightByConv must stay locked until notify settles');
    const overlapRes = retryCtrl.startRetry({ conversationId: convA, dispatchId: 'did-w-uncertain', allowWriteRetry: true });
    assert.equal(overlapRes.ok, false);
    assert.equal(overlapRes.busy, true);
    // Resolve notification with argTooLong -> triggers compact fallback automatically!
    notifyBehavior = 'ok';
    notifyResolver({ ok: false, argTooLong: true, error: 'E2BIG' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(retryCtrl.getStatusForConversation(convA).inFlight, false);
    assert.equal(retryCtrl.getStatusForConversation(convA).lastOutcome.ok, true);
    assert.equal(retryCtrl.getStatusForConversation(convA).lastOutcome.notified, true);
    assert.equal(notifyCalls.length, 2, 'argTooLong must trigger compact show-only fallback notification');
    assert.ok(notifyCalls[0].msg.includes('history_saved: true'));
    assert.ok(notifyCalls[1].msg.includes('show --dispatch-id did-big-saved'));
    assert.ok(notifyCalls[1].msg.length < 2500, 'Compact fallback must stay small');

    // Case 3c: Windows 12,000-char handoff budget
    const winMsg = buildRetryHandoffMessage(
      'did-src',
      { dispatchId: 'did-win', sessionId: 's1', rootSessionId: 's1', response: 'W'.repeat(20000) },
      'python3 council_dispatch.py',
      { platform: 'win32', historySaved: true }
    );
    assert.ok(winMsg.length < 13500, `Windows handoff budget must cap around 12000 chars, got ${winMsg.length}`);
    assert.ok(winMsg.includes('show --dispatch-id did-win'));

    // Case 3d: Exit code 11 with reason: queue_timeout -> distinct queue_timeout outcome!
    assert.equal(retryCtrl.startRetry({ conversationId: convA, dispatchId: 'did-w-uncertain', allowWriteRetry: true }).ok, true);
    fakeChild.stdout.emit(
      'data',
      '[model-council] mode=run status=timeout elapsed=30.0s\nreason: queue_timeout\ndispatch_id: did-qto-1\n'
    );
    fakeChild.emit('close', 11);
    await new Promise((r) => setTimeout(r, 15));
    const qtoOutcome = retryCtrl.getStatusForConversation(convA).lastOutcome;
    assert.equal(qtoOutcome.status, 'queue_timeout');
    assert.ok(qtoOutcome.message.includes('排队超时'), qtoOutcome.message);

    // Case 3e: Exit code 2 with status=already_superseded -> friendly already_superseded outcome
    assert.equal(retryCtrl.startRetry({ conversationId: convA, dispatchId: 'did-w-uncertain', allowWriteRetry: true }).ok, true);
    fakeChild.stdout.emit(
      'data',
      '[model-council] mode=retry status=already_superseded\nsuperseded_by_dispatch_id: did-later-ok\n'
    );
    fakeChild.emit('close', 2);
    await new Promise((r) => setTimeout(r, 15));
    const supOutcome = retryCtrl.getStatusForConversation(convA).lastOutcome;
    assert.equal(supOutcome.status, 'already_superseded');
    assert.ok(supOutcome.message.includes('无需重复重试'), supOutcome.message);

    // 4) Post-review P0-01, P1-05, P2-01 regressions:
    // P0-01: Legacy v4.7.0 write retry chain (D1 write timeout -> D2 legacy quota_exhausted) & pruned legacy parent
    const legacyChainRows = [
      {
        ts: nowSec - 40,
        dispatch_id: 'did-leg-w1',
        mode: 'run',
        phase: '编码协同',
        status: 'timeout',
        turn_started: true,
        session_id: '01a27000-5555-7000-8000-000000000005',
        root_session_id: '01a27000-5555-7000-8000-000000000005',
        agy_conversation_id: convA,
        title: '[编码] 旧版重试链',
        sandbox: 'workspace-write',
        prompt: 'write a',
        response: '',
        error: 'timeout',
      },
      {
        ts: nowSec - 35,
        dispatch_id: 'did-leg-w2',
        mode: 'resume',
        phase: '编码协同',
        status: 'quota_exhausted',
        turn_started: false,
        retried_from_dispatch_id: 'did-leg-w1',
        session_id: '01a27000-5555-7000-8000-000000000005',
        root_session_id: '01a27000-5555-7000-8000-000000000005',
        agy_conversation_id: convA,
        title: '[编码] 旧版重试链',
        sandbox: 'workspace-write',
        prompt: 'write a',
        response: '',
        error: 'usageLimitExceeded',
      },
      {
        ts: nowSec - 30,
        dispatch_id: 'did-leg-pruned',
        mode: 'resume',
        phase: '编码协同',
        status: 'quota_exhausted',
        turn_started: false,
        retried_from_dispatch_id: 'did-missing-ancestor',
        session_id: '01a27000-6666-7000-8000-000000000006',
        root_session_id: '01a27000-6666-7000-8000-000000000006',
        agy_conversation_id: convA,
        title: '[编码] 已裁剪旧版祖先',
        sandbox: 'workspace-write',
        prompt: 'write b',
        response: '',
        error: 'usageLimitExceeded',
      },
      // P2-01: Non-queue pre-flight RPC timeout must NOT be labeled as queue timeout
      {
        ts: nowSec - 25,
        dispatch_id: 'did-preflight-rpc-to',
        mode: 'discuss',
        phase: '立论对撞',
        status: 'timeout',
        turn_started: false,
        session_id: '01a27000-7777-7000-8000-000000000007',
        root_session_id: '01a27000-7777-7000-8000-000000000007',
        agy_conversation_id: convA,
        title: '[研讨] 连接超时非排队',
        sandbox: 'read-only',
        prompt: 'hello',
        response: '',
        error: 'pre-flight RPC failed: JSON-RPC call account/read timed out after 30s',
      },
    ];
    writeFileSync(
      paths.historyFile,
      [...rows, ...legacyChainRows].map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf-8'
    );
    const parsedLeg = readSessions(null, paths);
    const sLegChain = parsedLeg.sessions.find((s) => s.rootSessionId === '01a27000-5555-7000-8000-000000000005');
    const sLegPruned = parsedLeg.sessions.find((s) => s.rootSessionId === '01a27000-6666-7000-8000-000000000006');
    const sRpcTo = parsedLeg.sessions.find((s) => s.rootSessionId === '01a27000-7777-7000-8000-000000000007');
    assert.equal(sLegChain.turns[1].needsWriteConfirm, true, 'P0-01: legacy quota retry of started write must require confirm');
    assert.equal(sLegPruned.turns[0].needsWriteConfirm, true, 'P0-01: legacy write retry with missing ancestor must conservatively require confirm');
    const rpcToBrief = buildSessionMarkdownBrief(sRpcTo);
    assert.ok(rpcToBrief.includes('## 派发前连接超时'), rpcToBrief);
    assert.ok(!rpcToBrief.includes('排队等待超时'), rpcToBrief);

    // P1-05: Sync E2BIG sets argTooLong=true; Windows timeout sets argTooLong=false and MUST NOT double-send!
    const fakeLsEnv = {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      ANTIGRAVITY_CSRF_TOKEN: 'tok',
    };
    const syncE2Big = await sendConversationResumeNotification(convA, 'hello', {
      env: fakeLsEnv,
      execRunner: () => {
        const e = new Error('spawn E2BIG');
        e.code = 'E2BIG';
        throw e;
      },
    });
    assert.equal(syncE2Big.ok, false);
    assert.equal(syncE2Big.argTooLong, true, 'P1-05: sync E2BIG must classify as argTooLong=true');

    const winTimeoutNotify = await sendConversationResumeNotification(convA, 'hello', {
      env: fakeLsEnv,
      execRunner: (_f, _a, _o, cb) => {
        const e = new Error('Command timed out');
        e.killed = true;
        e.code = 'ETIMEDOUT';
        cb(e, '', '');
      },
    });
    assert.equal(winTimeoutNotify.ok, false);
    assert.equal(winTimeoutNotify.argTooLong, false, 'P1-05: killed timeout must NEVER classify as argTooLong');

    const winNotifyCalls = [];
    let winChild = null;
    const winRetryCtrl = createBoardRetryController({
      now: () => 1_700_000_000_000,
      resolveDataPaths: () => paths,
      isPidAlive: () => false,
      platform: 'win32',
      spawnRetry: () => {
        const ch = new EventEmitter();
        ch.stdout = new EventEmitter();
        ch.stderr = new EventEmitter();
        ch.pid = 52525;
        winChild = ch;
        return ch;
      },
      notifyConversation: async (cid, msg) => {
        winNotifyCalls.push({ cid, msg });
        return { ok: false, argTooLong: false, error: '通知主会话超时' };
      },
      formatDispatchCliPrefix: () => 'python3 council_dispatch.py',
    });
    assert.equal(winRetryCtrl.startRetry({ conversationId: convA, dispatchId: 'did-preflight-rpc-to' }).ok, true);
    winChild.stdout.emit(
      'data',
      '[model-council] mode=discuss status=ok elapsed=2.1s\r\nsession_id: 01a27000-7777-7000-8000-000000000007\r\nroot_session_id: 01a27000-7777-7000-8000-000000000007\r\ndispatch_id: did-win-timeout-test\r\nhistory_saved: true\r\n--- CODEX RESPONSE ---\r\nok body\r\n'
    );
    winChild.emit('close', 0);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(winNotifyCalls.length, 1, 'P1-05: Windows timeout failure must NOT re-send a second notification');

    // 5) Round 2 review edge regressions:
    // - P0-01: Legacy quota_exhausted with error=missing_turn_id_in_start_response + child quota retry BOTH need write confirm!
    const missingTidRows = [
      {
        ts: nowSec - 20,
        dispatch_id: 'did-miss-tid-1',
        mode: 'run',
        phase: '编码协同',
        status: 'quota_exhausted',
        turn_started: false,
        session_id: '01a27000-8888-7000-8000-000000000008',
        root_session_id: '01a27000-8888-7000-8000-000000000008',
        agy_conversation_id: convA,
        title: '[编码] 缺 turnId 遗留记录',
        sandbox: 'workspace-write',
        prompt: 'edit z',
        response: '',
        error: 'missing_turn_id_in_start_response',
      },
      {
        ts: nowSec - 15,
        dispatch_id: 'did-miss-tid-2',
        mode: 'resume',
        phase: '编码协同',
        status: 'quota_exhausted',
        turn_started: false,
        retried_from_dispatch_id: 'did-miss-tid-1',
        session_id: '01a27000-8888-7000-8000-000000000008',
        root_session_id: '01a27000-8888-7000-8000-000000000008',
        agy_conversation_id: convA,
        title: '[编码] 缺 turnId 遗留记录',
        sandbox: 'workspace-write',
        prompt: 'edit z',
        response: '',
        error: 'usageLimitExceeded',
      },
    ];
    writeFileSync(
      paths.historyFile,
      [...rows, ...legacyChainRows, ...missingTidRows].map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf-8'
    );
    const parsedMiss = readSessions(null, paths);
    const sMiss = parsedMiss.sessions.find((s) => s.rootSessionId === '01a27000-8888-7000-8000-000000000008');
    assert.equal(sMiss.turns[0].needsWriteConfirm, true, 'P0-01 R2: missing_turn_id_in_start_response must require confirm');
    assert.equal(sMiss.turns[1].needsWriteConfirm, true, 'P0-01 R2: child retry of missing_turn_id must inherit confirm');

    // - P1-05 R2: Normal exit-1 error whose err.message embeds GPT reply containing "E2BIG" must NOT classify as argTooLong!
    const bodyWithE2Big = await sendConversationResumeNotification(
      convA,
      '本次修复了 E2BIG 与 ENAMETOOLONG 及 command line is too long 误判',
      {
        env: fakeLsEnv,
        execRunner: (_f, args, _o, cb) => {
          const e = new Error(`Command failed: agentapi ${args.join(' ')}`);
          e.code = 1;
          cb(e, '', 'temporary server 500');
        },
      }
    );
    assert.equal(bodyWithE2Big.ok, false);
    assert.equal(bodyWithE2Big.argTooLong, false, 'P1-05 R2: "E2BIG" in GPT reply body must NOT trigger argTooLong');

    // - New P1 R2: Pre-write guard recover-<did>.json (status=error, response="") must NEVER masquerade as
    //   a verified saved ok turn or override stdout / bypass incomplete_handoff!
    const guardRecoverPath = join(paths.activeDir, 'recover-did-guard-short.json');
    const guardRecoverTruncPath = join(paths.activeDir, 'recover-did-guard-trunc.json');
    const guardNotifyCalls = [];
    let guardChild = null;
    const guardCtrl = createBoardRetryController({
      now: () => 1_700_000_000_000,
      resolveDataPaths: () => paths,
      isPidAlive: () => false,
      spawnRetry: () => {
        const ch = new EventEmitter();
        ch.stdout = new EventEmitter();
        ch.stderr = new EventEmitter();
        ch.pid = 53535;
        guardChild = ch;
        return ch;
      },
      notifyConversation: async (cid, msg) => {
        guardNotifyCalls.push({ cid, msg });
        return { ok: true, argTooLong: false, error: '' };
      },
      formatDispatchCliPrefix: () => 'python3 council_dispatch.py',
    });
    // Short complete stdout with history_saved=false + guard error snapshot written during child run:
    // MUST preserve stdout response AND keep history_saved: false!
    assert.equal(guardCtrl.startRetry({ conversationId: convA, dispatchId: 'did-preflight-rpc-to' }).ok, true);
    writeFileSync(
      guardRecoverPath,
      JSON.stringify({
        pid: 0,
        ts: nowSec,
        record: {
          ts: nowSec,
          dispatch_id: 'did-guard-short',
          mode: 'run',
          phase: '编码协同',
          status: 'error',
          turn_started: false,
          start_uncertain: true,
          write_retry_risk: true,
          session_id: '01a27000-7777-7000-8000-000000000007',
          root_session_id: '01a27000-7777-7000-8000-000000000007',
          agy_conversation_id: convA,
          sandbox: 'workspace-write',
          prompt: 'write short',
          response: '',
          error: 'write_turn_unconfirmed_outcome',
        },
      }),
      'utf-8'
    );
    guardChild.stdout.emit(
      'data',
      '[model-council] mode=run status=ok elapsed=3.1s\nsession_id: 01a27000-7777-7000-8000-000000000007\nroot_session_id: 01a27000-7777-7000-8000-000000000007\ndispatch_id: did-guard-short\nhistory_saved: false\n--- CODEX RESPONSE ---\n完整短正文不应被空保护快照覆盖\n'
    );
    guardChild.emit('close', 0);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(guardNotifyCalls.length, 1);
    assert.ok(guardNotifyCalls[0].msg.includes('history_saved: false'), guardNotifyCalls[0].msg);
    assert.ok(guardNotifyCalls[0].msg.includes('完整短正文不应被空保护快照覆盖'), guardNotifyCalls[0].msg);
    rmSync(guardRecoverPath, { force: true });

    // Truncated 50k stdout with history_saved=false + guard error snapshot written during child run:
    // MUST return incomplete_handoff (NOT fake success)!
    assert.equal(guardCtrl.startRetry({ conversationId: convA, dispatchId: 'did-preflight-rpc-to' }).ok, true);
    writeFileSync(
      guardRecoverTruncPath,
      JSON.stringify({
        pid: 0,
        ts: nowSec,
        record: {
          ts: nowSec,
          dispatch_id: 'did-guard-trunc',
          mode: 'run',
          phase: '编码协同',
          status: 'error',
          turn_started: false,
          start_uncertain: true,
          write_retry_risk: true,
          session_id: '01a27000-7777-7000-8000-000000000007',
          root_session_id: '01a27000-7777-7000-8000-000000000007',
          agy_conversation_id: convA,
          sandbox: 'workspace-write',
          prompt: 'write long',
          response: '',
          error: 'write_turn_unconfirmed_outcome',
        },
      }),
      'utf-8'
    );
    guardChild.stdout.emit(
      'data',
      `[model-council] mode=run status=ok elapsed=3.1s\nsession_id: 01a27000-7777-7000-8000-000000000007\nroot_session_id: 01a27000-7777-7000-8000-000000000007\ndispatch_id: did-guard-trunc\nhistory_saved: false\n--- CODEX RESPONSE ---\n${'X'.repeat(55000)}\n`
    );
    guardChild.emit('close', 0);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(guardNotifyCalls.length, 1, 'New P1 R2: guard error snapshot must NOT bypass incomplete_handoff');
    assert.equal(guardCtrl.getStatusForConversation(convA).lastOutcome.status, 'incomplete_handoff');
    rmSync(guardRecoverTruncPath, { force: true });
  } finally {
    rmSync(td, { recursive: true, force: true });
  }
});
