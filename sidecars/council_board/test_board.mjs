/**
 * Automated Node regression tests for ModelCouncil sidecars/council_board (v4.0.0).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

process.env.COUNCIL_BOARD_TEST = '1';

const {
  buildBoardState,
  buildCleanChildEnv,
  cancelVerifiedActiveTurn,
  conversationScopeKey,
  decideGroupLifecycleSync,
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
} = await import('./main.mjs');
await import('./app.js');
const renderMarkdown = globalThis.__codexRenderMarkdown;
const parseCleanTitle = globalThis.__codexParseCleanTitle;
const formatModelWithEffort = globalThis.__codexFormatModelWithEffort;
const stripLeadVerdictPrefix = globalThis.__councilStripLeadPrefix;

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

test('v3.0.0: Dual model/effort formatting, hidden lifecycle filtering, loopback security & 3-strike auto-sync', () => {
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
    const cancelRes = cancelVerifiedActiveTurn({ dispatchId: 'd-cancel-guard' }, paths);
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

    const badCancel = cancelVerifiedActiveTurn(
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
