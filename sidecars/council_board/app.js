(function () {
  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  const ICONS = {
    info: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8.2" x2="12.01" y2="8.2"/></svg>',
    more: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/></svg>',
    copy: '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    check: '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
    file: '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
    image: '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
    chevDown: '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>',
    chevUp: '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polyline points="18 15 12 9 6 15"/></svg>',
  };

  function tokenizeInlineCode(rawLine, inlineCodes) {
    return String(rawLine ?? '').replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = inlineCodes.length;
      inlineCodes.push(`<code>${esc(code)}</code>`);
      return `\u0000INLINECODE_${idx}\u0000`;
    });
  }

  function formatTokenizedInline(tokenized, inlineCodes) {
    let out = esc(tokenized);
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/\u0000INLINECODE_(\d+)\u0000/g, (_, idx) => inlineCodes[Number(idx)] || '');
    return out;
  }

  function splitTableCells(tokenizedLine) {
    let s = tokenizedLine.trim();
    if (!s.includes('|')) return null;
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    const cells = [];
    let cur = '';
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\' && i + 1 < s.length && s[i + 1] === '|') {
        cur += '|';
        i++;
      } else if (s[i] === '|') {
        cells.push(cur.trim());
        cur = '';
      } else {
        cur += s[i];
      }
    }
    cells.push(cur.trim());
    return cells;
  }

  function parseTableAlignments(sepLine, expectedCols) {
    const cells = splitTableCells(sepLine);
    if (!cells || cells.length !== expectedCols || expectedCols < 1) return null;
    const aligns = [];
    for (const c of cells) {
      if (!/^:?-{3,}:?$/.test(c)) return null;
      if (c.startsWith(':') && c.endsWith(':')) aligns.push('center');
      else if (c.endsWith(':')) aligns.push('right');
      else aligns.push('left');
    }
    return aligns;
  }

  function renderMarkdown(raw) {
    const text = String(raw ?? '').trim();
    if (!text) return '<p class="muted">（暂无内容）</p>';

    const codeBlocks = [];
    const inlineCodes = [];
    const withCodeBlocks = text.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeBlocks.length;
      const cleanLang = String(lang || '').trim();
      const preLangAttr = cleanLang ? ` data-lang="${esc(cleanLang)}"` : '';
      codeBlocks.push(`<pre${preLangAttr}><code data-lang="${esc(cleanLang)}">${esc(code.replace(/\n$/, ''))}</code></pre>`);
      return `\u0000CODEBLOCK_${idx}\u0000`;
    });

    const lines = withCodeBlocks.split('\n');
    const html = [];
    let listTag = null;
    let quoteLines = [];

    function closeList() {
      if (listTag) {
        html.push(`</${listTag}>`);
        listTag = null;
      }
    }

    function flushQuote() {
      if (quoteLines.length > 0) {
        const inner = quoteLines
          .map((ql) => `<p>${formatTokenizedInline(tokenizeInlineCode(ql, inlineCodes), inlineCodes)}</p>`)
          .join('');
        html.push(`<blockquote>${inner}</blockquote>`);
        quoteLines = [];
      }
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trimEnd();
      const trimmed = line.trim();

      const mCode = trimmed.match(/^\u0000CODEBLOCK_(\d+)\u0000$/);
      if (mCode) {
        closeList();
        flushQuote();
        html.push(codeBlocks[Number(mCode[1])] || '');
        continue;
      }

      if (!trimmed) {
        closeList();
        flushQuote();
        continue;
      }

      const mQuote = line.match(/^\s*>\s?(.*)$/);
      if (mQuote) {
        closeList();
        quoteLines.push(mQuote[1]);
        continue;
      }
      flushQuote();

      if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
        closeList();
        html.push('<hr>');
        continue;
      }

      if (line.includes('|') && i + 1 < lines.length) {
        const tokHead = tokenizeInlineCode(line, inlineCodes);
        const headCells = splitTableCells(tokHead);
        const aligns = headCells ? parseTableAlignments(lines[i + 1].trimEnd(), headCells.length) : null;
        if (headCells && aligns) {
          closeList();
          const ths = headCells
            .map((c, ci) => `<th style="text-align:${aligns[ci]}">${formatTokenizedInline(c, inlineCodes)}</th>`)
            .join('');
          const bodyRows = [];
          i += 2;
          while (i < lines.length) {
            const rLine = lines[i].trimEnd();
            if (!rLine.trim() || !rLine.includes('|') || /^\u0000CODEBLOCK_\d+\u0000$/.test(rLine.trim())) {
              i--;
              break;
            }
            const tokRow = tokenizeInlineCode(rLine, inlineCodes);
            const rCells = splitTableCells(tokRow);
            if (!rCells) {
              i--;
              break;
            }
            const tds = headCells
              .map((_, ci) => `<td style="text-align:${aligns[ci]}">${formatTokenizedInline(rCells[ci] ?? '', inlineCodes)}</td>`)
              .join('');
            bodyRows.push(`<tr>${tds}</tr>`);
            i++;
          }
          html.push(
            `<div class="table-wrap"><table class="md-table"><thead><tr>${ths}</tr></thead><tbody>${bodyRows.join('')}</tbody></table></div>`
          );
          continue;
        }
      }

      const mHead = line.match(/^(#{1,4})\s+(.+)$/);
      if (mHead) {
        closeList();
        const lvl = Math.min(4, mHead[1].length);
        const tok = tokenizeInlineCode(mHead[2], inlineCodes);
        html.push(`<h${lvl}>${formatTokenizedInline(tok, inlineCodes)}</h${lvl}>`);
        continue;
      }

      const mOl = line.match(/^\s*(\d{1,9})\.\s+(.+)$/);
      if (mOl) {
        if (listTag !== 'ol') {
          closeList();
          const startNum = Number(mOl[1]);
          html.push(startNum > 1 ? `<ol start="${startNum}">` : '<ol>');
          listTag = 'ol';
        }
        const tok = tokenizeInlineCode(mOl[2], inlineCodes);
        html.push(`<li>${formatTokenizedInline(tok, inlineCodes)}</li>`);
        continue;
      }

      const mUl = line.match(/^\s*[-*+]\s+(.+)$/);
      if (mUl) {
        if (listTag !== 'ul') {
          closeList();
          html.push('<ul>');
          listTag = 'ul';
        }
        const tok = tokenizeInlineCode(mUl[1], inlineCodes);
        html.push(`<li>${formatTokenizedInline(tok, inlineCodes)}</li>`);
        continue;
      }

      closeList();
      const tok = tokenizeInlineCode(line, inlineCodes);
      const probe = tok.trim();
      const isSubhead = trimmed.length <= 96 && /^\*\*[^*\n]+\*\*$/.test(probe);
      const isCodeLine = /^\u0000INLINECODE_\d+\u0000$/.test(probe);
      const pCls = isSubhead ? ' class="md-subhead"' : isCodeLine ? ' class="md-code-line"' : '';
      html.push(`<p${pCls}>${formatTokenizedInline(tok, inlineCodes)}</p>`);
    }
    closeList();
    flushQuote();

    return html
      .join('')
      .replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_, idx) => codeBlocks[Number(idx)] || '');
  }

  const GENERIC_PREFIX_RE = /^\[([^\[\]]{2,16})\]\s*/;

  function parseCleanTitle(rawTitle, mode) {
    const raw = String(rawTitle || '').trim();
    const m = raw.match(GENERIC_PREFIX_RE);
    const tag = m ? m[1].trim() : '';
    const isSeverityTag = /^P[0-3]$/i.test(tag);
    const cleanTitle = m && !isSeverityTag ? raw.slice(m[0].length).trim() || raw : raw;
    const catMap = {
      discuss: '方案研讨',
      'plan-audit': '架构压测',
      run: '编码协同',
      review: '独立终审',
      resume: '协同研讨',
    };
    const category = (!isSeverityTag && tag) || catMap[mode] || '协同研讨';
    return { cleanTitle, category };
  }

  function shortCategoryLabel(mode) {
    if (mode === 'review') return '终审';
    if (mode === 'run') return '编码';
    if (mode === 'plan-audit') return '压测';
    return '研讨';
  }

  function formatModelWithEffort(modelName, effort, fallbackLabel = '') {
    const m = String(modelName || '').trim() || String(fallbackLabel || '').trim();
    const e = String(effort || '').trim();
    if (!m) return '';
    return e ? `${m} · ${e}` : m;
  }

  function callerLabel(model) {
    const m = String(model || '').trim();
    return !m || m === 'Gemini' ? '主模型' : m;
  }

  function peerMonogram(role, modelName) {
    if (role === 'gpt') return '✦';
    if (role === 'verdict') return '✓';
    const m = String(modelName || '');
    if (/claude/i.test(m)) return 'C';
    if (/gemini|carbon|neon/i.test(m)) return 'G';
    return 'M';
  }

  function stripInlineMarkdown(text) {
    return String(text || '')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/\*\*([^*]*)\*\*/g, '$1')
      .replace(/\*\*|__/g, '')
      .replace(/^\s*>+\s*/, '')
      .replace(/^\s*(?:[-*•]|\d+\.)\s+/, '')
      .replace(/^(?:用户(?:指示|反馈|需求|直言[^：:]{0,12})|背景|任务)\s*[：:]\s*/, '')
      .replace(/^[“"「]+/, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function stripLeadVerdictPrefix(line) {
    return String(line || '')
      .replace(/^\s*[-*•]\s+/, '')
      .replace(/^\*\*(?:最终(?:落地)?结论|核心结论|审美会诊共识[^*]*)\*\*\s*[:：]\s*/, '')
      .replace(/^(?:最终(?:落地)?结论|核心结论)\s*[:：]\s*/, '')
      .trim();
  }

  const STRUCTURAL_HEADING_RE = /^#{1,4}\s*(?:核心结论|最终(?:落地)?结论|共识结论|总结|结论)\s*[:：]?\s*$/;

  function splitVerdictLeadAndRest(rawText) {
    const src = String(rawText ?? '');
    if (!src.trim()) {
      return { canSplit: false, leadMd: '', restMd: '', fullMd: '' };
    }
    const origLines = src.split('\n');
    let leadIdx = -1;
    for (let i = 0; i < origLines.length; i++) {
      const t = origLines[i].trim();
      if (!t) continue;
      if (STRUCTURAL_HEADING_RE.test(t)) continue;
      leadIdx = i;
      break;
    }
    if (leadIdx < 0) {
      return { canSplit: false, leadMd: '', restMd: '', fullMd: src };
    }
    const leadTrim = origLines[leadIdx].trim();
    const nextTrim = leadIdx + 1 < origLines.length ? origLines[leadIdx + 1].trim() : '';
    const isCodeFence = leadTrim.startsWith('```');
    const isNumberedList = /^\d{1,9}\.\s+/.test(leadTrim);
    const tokLead = tokenizeInlineCode(leadTrim, []);
    const headCells = leadTrim.includes('|') ? splitTableCells(tokLead) : null;
    const isTableStart = Boolean(headCells && parseTableAlignments(nextTrim, headCells.length));
    if (isCodeFence || isTableStart || isNumberedList) {
      return { canSplit: false, leadMd: '', restMd: '', fullMd: origLines.slice(leadIdx).join('\n') };
    }
    const withoutHashes = leadTrim.replace(/^#{1,4}\s+/, '');
    const cleanLead = stripLeadVerdictPrefix(withoutHashes) || withoutHashes;
    const tailExact = origLines.slice(leadIdx + 1).join('\n');
    const restRaw = tailExact.replace(/^\n+/, '');
    const preservedLines = [cleanLead, ...origLines.slice(leadIdx + 1)];
    const canSplit = Boolean(restRaw.trim()) && src.length > 120;
    return {
      canSplit,
      leadMd: cleanLead,
      restMd: restRaw,
      fullMd: preservedLines.join('\n'),
    };
  }

  function extractPromptIntentPreview(promptText) {
    const AUTO_SCOPE_RE =
      /^(?:当前目录\s+`?.+`?\s+不是\s+Git\s+仓库|请先在只读沙箱中检查当前仓库|请在只读沙箱中对当前工作目录|请以严苛架构合作者身份与我)/;
    const lines = String(promptText || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(
        (l) =>
          l &&
          !l.startsWith('```') &&
          !/^【.+】$/.test(l) &&
          !/^#{1,4}\s/.test(l) &&
          !AUTO_SCOPE_RE.test(l)
      );
    if (lines.length === 0) return '';
    const joined = lines
      .slice(0, 4)
      .map(stripInlineMarkdown)
      .filter(Boolean)
      .join(' ');
    return joined.length > 160 ? `${joined.slice(0, 160)}…` : joined;
  }

  globalThis.__councilCallerLabel = callerLabel;
  function fmtCompactAge(epochSec, nowMs = Date.now()) {
    if (!epochSec) return '';
    const diff = Math.max(0, Math.floor(nowMs / 1000 - epochSec));
    if (diff < 60) return '刚刚';
    if (diff < 3600) return `${Math.floor(diff / 60)}m`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
    const d = new Date(epochSec * 1000);
    return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function refreshCompactAgeNodes(nodes, nowMs = Date.now()) {
    if (!nodes) return 0;
    let updated = 0;
    for (const el of nodes) {
      const ts = Number(
        (typeof el.getAttribute === 'function' ? el.getAttribute('data-age-ts') : el.dataset && el.dataset.ageTs) || 0
      );
      if (ts > 0) {
        const next = fmtCompactAge(ts, nowMs);
        if (el.textContent !== next) {
          el.textContent = next;
          updated += 1;
        }
      }
    }
    return updated;
  }

  /**
   * Visibility-aware, single-flight adaptive poll & timer controller:
   * - Zero business timers (poll, live 1s ticker, or transient UI timers) while hidden (`document.hidden` or `0x0` iframe).
   * - Synchronous conversation identity switch runs BEFORE hidden/single-flight guards so stale DOM never leaks across switches.
   * - Drain-loop single-flight with 8s AbortController timeout and full waiter release on hide/cancel.
   */
  function createBoardPollScheduler(hooks = {}) {
    const isHidden = typeof hooks.isHidden === 'function' ? hooks.isHidden : () => false;
    const getConversationId =
      typeof hooks.getConversationId === 'function' ? hooks.getConversationId : () => '';
    const onConversationChanged =
      typeof hooks.onConversationChanged === 'function' ? hooks.onConversationChanged : () => {};
    const fetchState = hooks.fetchState;
    const applyPayload = typeof hooks.applyPayload === 'function' ? hooks.applyPayload : () => ({});
    const refreshAges = typeof hooks.refreshAges === 'function' ? hooks.refreshAges : () => {};
    const tickLive = typeof hooks.tickLive === 'function' ? hooks.tickLive : () => {};
    const hasActiveTurn =
      typeof hooks.hasActiveTurn === 'function' ? hooks.hasActiveTurn : () => false;
    const setTimer = typeof hooks.setTimeout === 'function' ? hooks.setTimeout : setTimeout;
    const clearTimer = typeof hooks.clearTimeout === 'function' ? hooks.clearTimeout : clearTimeout;
    const setTickInterval =
      typeof hooks.setInterval === 'function' ? hooks.setInterval : setInterval;
    const clearTickInterval =
      typeof hooks.clearInterval === 'function' ? hooks.clearInterval : clearInterval;

    const ACTIVE_POLL_MS = hooks.activePollMs ?? 1500;
    const IDLE_POLL_MS = hooks.idlePollMs ?? 4000;
    const REQUEST_TIMEOUT_MS = hooks.requestTimeoutMs ?? 8000;
    const LIVE_TICK_MS = hooks.liveTickMs ?? 1000;
    const BURST_FAST_POLLS = hooks.burstFastPolls ?? 4;

    let trackedConvId = null;
    let convGen = 0;
    let wasHidden = Boolean(isHidden());
    let needsForcePoll = wasHidden;
    let stoppedForReload = false;
    let pollTimer = null;
    let pollTimerDueFast = false;
    let liveInterval = null;
    let activeAbort = null;
    let activeTimeoutTimer = null;
    let drainPromise = null;
    let pendingPoll = false;
    let pendingForce = false;
    let pendingIsBackground = true;
    let fastBurstRemaining = BURST_FAST_POLLS;
    const transientTimers = new Map();

    function clearPollTimer() {
      if (pollTimer !== null) {
        clearTimer(pollTimer);
        pollTimer = null;
        pollTimerDueFast = false;
      }
    }

    function stopLiveTicker() {
      if (liveInterval !== null) {
        clearTickInterval(liveInterval);
        liveInterval = null;
      }
    }

    function syncLiveTicker() {
      if (!stoppedForReload && !isHidden() && hasActiveTurn()) {
        if (liveInterval === null) {
          liveInterval = setTickInterval(() => {
            if (stoppedForReload || isHidden() || !hasActiveTurn()) {
              stopLiveTicker();
              return;
            }
            tickLive();
          }, LIVE_TICK_MS);
        }
      } else {
        stopLiveTicker();
      }
    }

    function abortInFlight() {
      if (activeTimeoutTimer !== null) {
        clearTimer(activeTimeoutTimer);
        activeTimeoutTimer = null;
      }
      if (activeAbort) {
        const ctrl = activeAbort;
        activeAbort = null;
        try {
          ctrl.abort();
        } catch {
          // ignore abort errors
        }
      }
    }

    function clearTransientTimers() {
      for (const [key, entry] of Array.from(transientTimers.entries())) {
        clearTimer(entry.id);
        if (entry.forcePollOnHide) {
          needsForcePoll = true;
        }
        transientTimers.delete(key);
      }
    }

    function scheduleTransient(key, fn, delayMs, { forcePollOnHide = false } = {}) {
      if (stoppedForReload) return;
      if (transientTimers.has(key)) {
        clearTimer(transientTimers.get(key).id);
        transientTimers.delete(key);
      }
      if (isHidden()) {
        if (forcePollOnHide) {
          needsForcePoll = true;
        }
        return;
      }
      const id = setTimer(() => {
        transientTimers.delete(key);
        if (stoppedForReload || isHidden()) {
          if (forcePollOnHide) {
            needsForcePoll = true;
          }
          return;
        }
        fn();
      }, delayMs);
      transientTimers.set(key, { id, forcePollOnHide });
    }

    function parkForHidden() {
      wasHidden = true;
      clearPollTimer();
      stopLiveTicker();
      clearTransientTimers();
      abortInFlight();
    }

    function syncConversationIdentity(nextRawConvId) {
      const nextCid = String(nextRawConvId ?? '').trim();
      if (trackedConvId === nextCid) {
        return false;
      }
      const hadPrior = trackedConvId !== null;
      trackedConvId = nextCid;
      convGen += 1;
      fastBurstRemaining = BURST_FAST_POLLS;
      needsForcePoll = true;
      clearPollTimer();
      stopLiveTicker();
      clearTransientTimers();
      abortInFlight();
      if (hadPrior) {
        onConversationChanged(nextCid);
      }
      return hadPrior;
    }

    function scheduleNextPoll() {
      clearPollTimer();
      if (stoppedForReload || drainPromise !== null) return;
      if (isHidden()) {
        parkForHidden();
        return;
      }
      const useFast = Boolean(hasActiveTurn() || fastBurstRemaining > 0);
      if (!hasActiveTurn() && fastBurstRemaining > 0) {
        fastBurstRemaining -= 1;
      }
      const delayMs = useFast ? ACTIVE_POLL_MS : IDLE_POLL_MS;
      pollTimerDueFast = useFast;
      pollTimer = setTimer(() => {
        pollTimer = null;
        pollTimerDueFast = false;
        void poll(false, { isBackground: true });
      }, delayMs);
    }

    function raceAbort(promise, signal) {
      if (!signal) return Promise.resolve(promise);
      if (signal.aborted) return Promise.reject(new Error('aborted'));
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(new Error('aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(promise).then(
          (val) => {
            signal.removeEventListener('abort', onAbort);
            resolve(val);
          },
          (err) => {
            signal.removeEventListener('abort', onAbort);
            reject(err);
          }
        );
      });
    }

    async function executeOnePoll(runForce, runIsBackground) {
      const reqConvId = trackedConvId ?? '';
      const reqGen = convGen;
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const sig = ctrl ? ctrl.signal : undefined;
      activeAbort = ctrl;
      if (ctrl) {
        activeTimeoutTimer = setTimer(() => {
          activeTimeoutTimer = null;
          if (activeAbort === ctrl) {
            activeAbort = null;
            try {
              ctrl.abort();
            } catch {
              // ignore
            }
          }
        }, REQUEST_TIMEOUT_MS);
      }
      try {
        const res = await raceAbort(
          fetchState({
            convId: reqConvId,
            force: runForce,
            signal: sig,
            isBackground: Boolean(runIsBackground && !runForce),
          }),
          sig
        );
        if (reqGen !== convGen || reqConvId !== String(getConversationId() ?? '').trim()) {
          return;
        }
        if (isHidden()) {
          if (runForce) needsForcePoll = true;
          return;
        }
        if (!res || !res.ok) {
          refreshAges();
          return;
        }
        const data = await raceAbort(res.json(), sig);
        if (reqGen !== convGen || reqConvId !== String(getConversationId() ?? '').trim()) {
          return;
        }
        if (isHidden()) {
          if (runForce) needsForcePoll = true;
          return;
        }
        const outcome = applyPayload(data, { convId: reqConvId, force: runForce }) || {};
        if (outcome.reloaded) {
          stoppedForReload = true;
          pendingPoll = false;
          return;
        }
        if (outcome.changed) {
          fastBurstRemaining = BURST_FAST_POLLS;
        }
        refreshAges();
      } catch {
        if (!isHidden() && reqGen === convGen) {
          refreshAges();
        }
      } finally {
        if (activeTimeoutTimer !== null) {
          clearTimer(activeTimeoutTimer);
          activeTimeoutTimer = null;
        }
        if (activeAbort === ctrl) {
          activeAbort = null;
        }
      }
    }

    function poll(force = false, { isBackground = false } = {}) {
      if (stoppedForReload) return Promise.resolve();
      clearPollTimer();
      const switched = syncConversationIdentity(getConversationId());
      if (switched) {
        force = true;
      }
      if (isHidden()) {
        if (force) needsForcePoll = true;
        parkForHidden();
        return drainPromise || Promise.resolve();
      }
      wasHidden = false;
      pendingPoll = true;
      if (force || needsForcePoll) {
        pendingForce = true;
        needsForcePoll = false;
      }
      if (!isBackground) {
        pendingIsBackground = false;
      }
      if (!drainPromise) {
        drainPromise = (async () => {
          try {
            while (pendingPoll && !stoppedForReload && !isHidden()) {
              const runForce = pendingForce;
              const runBg = pendingIsBackground && !runForce;
              pendingPoll = false;
              pendingForce = false;
              pendingIsBackground = true;
              await executeOnePoll(runForce, runBg);
            }
          } finally {
            const leftForce = pendingForce;
            pendingPoll = false;
            pendingForce = false;
            pendingIsBackground = true;
            drainPromise = null;
            if (stoppedForReload) {
              clearPollTimer();
              stopLiveTicker();
              clearTransientTimers();
            } else if (isHidden()) {
              if (leftForce) needsForcePoll = true;
              parkForHidden();
            } else {
              syncLiveTicker();
              scheduleNextPoll();
            }
          }
        })();
      }
      return drainPromise;
    }

    function wakeIfVisible() {
      if (stoppedForReload) return false;
      const switched = syncConversationIdentity(getConversationId());
      if (isHidden()) {
        parkForHidden();
        return false;
      }
      if (!wasHidden && !switched) {
        return false;
      }
      wasHidden = false;
      fastBurstRemaining = BURST_FAST_POLLS;
      refreshAges();
      syncLiveTicker();
      void poll(true, { isBackground: false });
      return true;
    }

    function noteUserInteraction() {
      if (stoppedForReload || isHidden()) return;
      fastBurstRemaining = BURST_FAST_POLLS;
      refreshAges();
      if (!drainPromise && pollTimer !== null && !pollTimerDueFast) {
        scheduleNextPoll();
      }
    }

    function start() {
      const initialCid = String(getConversationId() ?? '').trim();
      trackedConvId = initialCid;
      onConversationChanged(initialCid);
      if (isHidden()) {
        needsForcePoll = true;
        parkForHidden();
        return Promise.resolve();
      }
      wasHidden = false;
      return poll(true, { isBackground: false });
    }

    function getDebugSnapshot() {
      return {
        trackedConvId,
        convGen,
        wasHidden,
        needsForcePoll,
        hasPollTimer: pollTimer !== null,
        pollTimerDueFast,
        hasLiveTicker: liveInterval !== null,
        hasInFlight: drainPromise !== null,
        hasActiveTimeout: activeTimeoutTimer !== null,
        transientCount: transientTimers.size,
      };
    }

    return {
      start,
      poll,
      wakeIfVisible,
      noteUserInteraction,
      scheduleTransient,
      syncLiveTicker,
      getDebugSnapshot,
    };
  }

  globalThis.__councilPromptPreview = extractPromptIntentPreview;
  globalThis.__councilSplitVerdict = splitVerdictLeadAndRest;
  globalThis.__councilFmtCompactAge = fmtCompactAge;
  globalThis.__councilRefreshCompactAgeNodes = refreshCompactAgeNodes;
  globalThis.__councilCreatePollScheduler = createBoardPollScheduler;

  globalThis.__codexRenderMarkdown = renderMarkdown;
  globalThis.__codexParseCleanTitle = parseCleanTitle;
  globalThis.__codexFormatModelWithEffort = formatModelWithEffort;
  globalThis.__councilStripLeadPrefix = stripLeadVerdictPrefix;
  if (typeof document === 'undefined') {
    return;
  }

  function syncHostTheme() {
    const params = new URLSearchParams(window.location.search);
    const forced = params.get('theme');
    if (forced === 'dark' || forced === 'light') {
      document.documentElement.setAttribute('data-theme', forced);
      return;
    }
    const bg = getComputedStyle(document.body).backgroundColor || '';
    const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (m) {
      const lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
      document.documentElement.setAttribute('data-theme', lum < 0.45 ? 'dark' : 'light');
    }
  }
  syncHostTheme();

  const UI_VERSION = '4.4.1';
  const apiFetch =
    window.sidecar && typeof window.sidecar.fetch === 'function'
      ? window.sidecar.fetch.bind(window.sidecar)
      : fetch.bind(window);

  let hasHostPushedConversationId = false;
  let hostPushedConversationId = '';
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || !event.data || typeof event.data !== 'object') return;
    if (event.data.type === 'conversation-change' && 'conversationId' in (event.data.payload || {})) {
      const rawCid = event.data.payload.conversationId;
      const nextCid = typeof rawCid === 'string' ? rawCid.trim() : '';
      if (!hasHostPushedConversationId || nextCid !== hostPushedConversationId) {
        hasHostPushedConversationId = true;
        hostPushedConversationId = nextCid;
        pollState(true);
      }
    }
  });

  function currentConversationId() {
    if (hasHostPushedConversationId) return hostPushedConversationId;
    const injected =
      typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object' &&
      window.__ANTIGRAVITY_SIDECAR_CONFIG__ !== null
        ? window.__ANTIGRAVITY_SIDECAR_CONFIG__
        : null;
    const rawSearch =
      (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
        window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
      window.location.search ||
      '';
    const search = rawSearch && !rawSearch.startsWith('?') ? `?${rawSearch}` : rawSearch;
    const params = new URLSearchParams(search);
    return String(
      (window.sidecar && window.sidecar.conversationId) ||
        (injected && injected.conversationId) ||
        params.get('conversationId') ||
        ''
    ).trim();
  }

  let state = {
    conversationId: null,
    etag: '',
    quota: null,
    settings: {
      strategy: 'auto',
      fixed_model: '',
      secondary_model: '',
      default_effort: '',
      auto_sync_lifecycle: true,
    },
    activeTurn: null,
    searchOpen: false,
    quotaDrawerOpen: false,
    settingsDrawerOpen: false,
    sidebarCollapsed: false,
    topologyOverrideByRoot: {},
    openDetailsKeys: new Set(),
    techInfoOpen: false,
    menuOpen: false,
    pendingConfirm: null,
    refreshError: '',
    refreshNotice: '',
    sessions: [],
    selectedRootId: null,
    userReadingHistory: false,
    lastAutoFocusedDispatchId: '',
    followingDispatchId: '',
    modeFilter: 'all',
    searchQuery: '',
    mobileDetailOpen: false,
    pollSeq: 0,
    appliedSeq: 0,
    quotaSig: '',
    settingsSig: '',
    activeSig: '',
    listSig: '',
    detailSig: '',
    stickySpeakerSig: '',
  };

  const els = {
    shell: document.getElementById('shell'),
    statusDot: document.getElementById('status-dot'),
    directBadge: document.getElementById('direct-badge'),
    acctToggle: document.getElementById('acct-toggle'),
    acctShort: document.getElementById('acct-short'),
    miniFill: document.getElementById('mini-fill'),
    miniPct: document.getElementById('mini-pct'),
    btnSearchToggle: document.getElementById('btn-search-toggle'),
    searchDrawer: document.getElementById('search-drawer'),
    btnSettingsToggle: document.getElementById('btn-settings-toggle'),
    strategyDot: document.getElementById('strategy-dot'),
    quotaDrawer: document.getElementById('quota-drawer'),
    settingsDrawer: document.getElementById('settings-drawer'),
    settingsSaveStatus: document.getElementById('settings-save-status'),
    selStrategy: document.getElementById('sel-strategy'),
    fieldTargetModel: document.getElementById('field-target-model'),
    lblTargetModel: document.getElementById('lbl-target-model'),
    selTargetModel: document.getElementById('sel-target-model'),
    selDefaultEffort: document.getElementById('sel-default-effort'),
    chkAutoSync: document.getElementById('chk-auto-sync'),
    acctFull: document.getElementById('acct-full'),
    resetLabel: document.getElementById('reset-label'),
    q5Title: document.getElementById('q5-title'),
    q5Val: document.getElementById('q5-val'),
    q5Fill: document.getElementById('q5-fill'),
    q7Title: document.getElementById('q7-title'),
    q7Val: document.getElementById('q7-val'),
    q7Fill: document.getElementById('q7-fill'),
    activeBanner: document.getElementById('active-banner'),
    btnRefresh: document.getElementById('btn-refresh'),
    btnSidebarToggle: document.getElementById('btn-sidebar-toggle'),
    cntAll: document.getElementById('cnt-all'),
    tabArchived: document.getElementById('tab-archived'),
    cntArch: document.getElementById('cnt-arch'),
    modeTabs: document.getElementById('mode-tabs'),
    searchInput: document.getElementById('search-input'),
    workspace: document.getElementById('workspace'),
    sessionList: document.getElementById('session-list'),
    detailPane: document.getElementById('detail-pane'),
    btnBack: document.getElementById('btn-back'),
    actionConfirmSlot: document.getElementById('action-confirm-slot'),
    detailHistory: document.getElementById('detail-history'),
  };

  function fmtShortTime(isoStr) {
    const s = String(isoStr || '').trim();
    const m = s.match(/(\d{2}:\d{2})(?::\d{2})?$/);
    return m ? m[1] : s;
  }

  function fmtDuration(sec) {
    const n = Math.round(Number(sec || 0));
    if (n <= 0) return '';
    if (n < 60) return `${n}s`;
    return `${Math.floor(n / 60)}m${String(n % 60).padStart(2, '0')}s`;
  }

  function fmtElapsed(startedAt) {
    if (!startedAt) return '0s';
    return fmtDuration(Math.max(0, Math.floor(Date.now() / 1000 - startedAt))) || '0s';
  }

  function fmtBytes(bytes) {
    const b = Number(bytes || 0);
    if (b < 1024) return `${b} B`;
    return `${(b / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
  }

  function fmtWindowTitle(mins, fallback) {
    const n = Number(mins);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    if (n % 1440 === 0) {
      const days = n / 1440;
      return days === 7 ? '7d 周额度' : `${days}d 额度`;
    }
    if (n % 60 === 0) return `${n / 60}h 额度`;
    return `${n}m 额度`;
  }

  function setBar(fillEl, valEl, pct) {
    const num = typeof pct === 'number' && Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : null;
    if (valEl) valEl.textContent = num === null ? '--%' : `${num}%`;
    if (fillEl) {
      fillEl.style.width = num === null ? '0%' : `${num}%`;
      fillEl.classList.toggle('warn', num !== null && num >= 75 && num < 95);
      fillEl.classList.toggle('danger', num !== null && num >= 95);
    }
  }

  function selectQuotaBucketForDisplay(q) {
    if (!q || !q.buckets_by_id || typeof q.buckets_by_id !== 'object') return q;
    const fixedPref =
      state.settings && state.settings.strategy === 'fixed' ? state.settings.fixed_model : '';
    const focusModel = String(
      (state.activeTurn && state.activeTurn.model) ||
        fixedPref ||
        (state.sessions.find((s) => s.rootSessionId === state.selectedRootId) || {}).model ||
        ''
    )
      .trim()
      .toLowerCase();
    if (!focusModel) return q;
    for (const [lid, b] of Object.entries(q.buckets_by_id)) {
      if (!b || typeof b !== 'object') continue;
      const slug = String(b.normal_model_slug || '').trim().toLowerCase();
      if (lid.toLowerCase() === focusModel || (slug && slug === focusModel)) {
        return Object.assign({}, q, b);
      }
    }
    return q;
  }

  function getAvailableModelOptions() {
    const qModels =
      state.quota && Array.isArray(state.quota.available_models) ? state.quota.available_models : [];
    if (qModels.length > 0) {
      return qModels.map((m) => ({
        id: String(m.id || ''),
        label:
          m.display_name && m.display_name !== m.id
            ? `${m.id} (${m.display_name})`
            : String(m.id || ''),
      }));
    }
    return [
      { id: 'gpt-6.3-astra', label: 'gpt-6.3-astra' },
      { id: 'gpt-6.2-sol', label: 'gpt-6.2-sol' },
      { id: 'gpt-6.1-terra', label: 'gpt-6.1-terra' },
      { id: 'gpt-6-luna', label: 'gpt-6-luna' },
    ];
  }

  function renderSettings(force = false) {
    const cfg = state.settings || {};
    const avail = getAvailableModelOptions();
    const sig = JSON.stringify([cfg, state.settingsDrawerOpen, state.searchOpen, avail.map((m) => m.id)]);
    if (!force && sig === state.settingsSig) return;
    state.settingsSig = sig;

    const showSearch = Boolean(state.searchOpen || state.searchQuery);
    els.searchDrawer.classList.toggle('hidden', !showSearch);
    els.btnSearchToggle.classList.toggle('active', showSearch);
    els.btnSearchToggle.setAttribute('aria-expanded', String(showSearch));

    const strat = cfg.strategy || 'auto';
    els.strategyDot.classList.toggle('hidden', strat === 'auto');
    els.btnSettingsToggle.classList.toggle('active', state.settingsDrawerOpen);
    els.btnSettingsToggle.setAttribute('aria-expanded', String(state.settingsDrawerOpen));
    els.settingsDrawer.classList.toggle('hidden', !state.settingsDrawerOpen);

    els.selStrategy.value = strat;
    els.selDefaultEffort.value = cfg.default_effort || 'auto';
    els.chkAutoSync.checked = cfg.auto_sync_lifecycle !== false;

    if (strat === 'auto') {
      els.fieldTargetModel.classList.add('hidden');
    } else {
      els.fieldTargetModel.classList.remove('hidden');
      const isFixed = strat === 'fixed';
      els.lblTargetModel.textContent = isFixed ? '固定使用模型' : '编码省流模型';
      const curVal = isFixed ? String(cfg.fixed_model || '') : String(cfg.secondary_model || '');
      const opts = [];
      if (!isFixed) {
        opts.push('<option value="">自动选择次级模型（推荐 Sol）</option>');
      }
      const idsSeen = new Set();
      for (const item of avail) {
        if (!item.id) continue;
        idsSeen.add(item.id);
        opts.push(`<option value="${esc(item.id)}">${esc(item.label)}</option>`);
      }
      if (curVal && !idsSeen.has(curVal)) {
        opts.push(`<option value="${esc(curVal)}">${esc(curVal)}（当前保存）</option>`);
      }
      els.selTargetModel.innerHTML = opts.join('');
      if (curVal) {
        els.selTargetModel.value = curVal;
      } else if (isFixed && avail[0]) {
        els.selTargetModel.value = avail[0].id;
      } else {
        els.selTargetModel.value = '';
      }
    }
  }

  async function saveUserSettingsPatch(patch) {
    els.settingsSaveStatus.textContent = '保存中…';
    els.settingsSaveStatus.className = 'save-hint';
    try {
      const res = await apiFetch('/api/settings', {
        method: 'POST',
        body: JSON.stringify(patch),
      });
      const data = res.ok ? await res.json() : { ok: false, error: `HTTP ${res.status}` };
      if (!data.ok) {
        els.settingsSaveStatus.textContent = data.error || '保存失败';
        els.settingsSaveStatus.className = 'save-hint err-text';
        return;
      }
      if (data.settings) {
        state.settings = data.settings;
      }
      els.settingsSaveStatus.textContent = '✓ 已生效';
      els.settingsSaveStatus.className = 'save-hint saved';
      renderSettings(true);
      renderQuota(true);
    } catch {
      els.settingsSaveStatus.textContent = '请求异常';
      els.settingsSaveStatus.className = 'save-hint err-text';
    }
  }

  function renderQuota(force = false) {
    const q = selectQuotaBucketForDisplay(state.quota);
    const isRunning = Boolean(state.activeTurn);
    const sig = JSON.stringify([
      q ? q.checked_at : 0,
      q ? q.account_fp : '',
      q ? q.bucket_id : '',
      q ? q.direct_clean : null,
      q ? q.primary_used_percent : null,
      q ? q.secondary_used_percent : null,
      state.refreshError,
      state.refreshNotice,
      state.quotaDrawerOpen,
      isRunning,
    ]);
    if (!force && sig === state.quotaSig) return;
    state.quotaSig = sig;

    els.acctToggle.classList.toggle('active', state.quotaDrawerOpen);

    if (!q) {
      els.statusDot.className = isRunning ? 'conn-dot running' : 'conn-dot';
      els.directBadge.className = 'direct-tag';
      els.directBadge.textContent = '待检测';
      els.acctShort.textContent = '账号额度';
      els.miniPct.textContent = '--%';
      setBar(els.miniFill, null, null);
      els.acctFull.textContent = '尚未读取账号额度';
      els.resetLabel.textContent = state.refreshError || state.refreshNotice || '点击刷新读取实时官方额度';
      els.resetLabel.className = state.refreshError ? 'pop-sub err-text' : 'pop-sub';
      els.quotaDrawer.classList.toggle('hidden', !state.quotaDrawerOpen && !state.refreshError);
      return;
    }

    const exhausted = Boolean(q.exhausted);
    const proxyWarn = q.direct_clean === false;
    els.statusDot.className = isRunning
      ? 'conn-dot running'
      : exhausted
        ? 'conn-dot exhausted'
        : proxyWarn
          ? 'conn-dot warn'
          : 'conn-dot';

    if (q.direct_clean === true) {
      els.directBadge.className = 'direct-tag ok';
      els.directBadge.textContent = '· 官方直连';
    } else if (proxyWarn) {
      els.directBadge.className = 'direct-tag warn';
      els.directBadge.textContent = '· 代理覆盖';
    } else {
      els.directBadge.className = 'direct-tag';
      els.directBadge.textContent = '';
    }

    const plan = String(q.plan_type || 'unknown').toUpperCase();
    const fp = q.account_fp || 'unknown';
    const acctDisplay = String(q.account_label || q.account_email || `#${fp}`).trim();
    const pPct = typeof q.primary_used_percent === 'number' ? q.primary_used_percent : null;

    els.acctShort.textContent = exhausted ? `${acctDisplay} · 已满` : acctDisplay;
    els.miniPct.textContent = pPct === null ? '--%' : `${pPct}%`;
    setBar(els.miniFill, null, pPct);

    const bucketTag = q.bucket_id && q.bucket_id !== 'codex' ? ` · ${q.bucket_id}` : '';
    els.acctFull.textContent = `${acctDisplay} · ${plan}${bucketTag}`;

    els.q5Title.textContent = fmtWindowTitle(q.primary_window_mins, '5h 额度');
    els.q7Title.textContent = fmtWindowTitle(q.secondary_window_mins, '7d 周额度');

    const resetShort = String(q.primary_resets_local || q.next_reset_local || '').replace(/\s+[+-]\d{4}$/, '');
    if (state.refreshError) {
      els.resetLabel.textContent = `提示: ${state.refreshError.slice(0, 60)}`;
      els.resetLabel.className = 'pop-sub err-text';
    } else if (state.refreshNotice) {
      els.resetLabel.textContent = state.refreshNotice;
      els.resetLabel.className = 'pop-sub warn-text';
    } else {
      els.resetLabel.textContent = resetShort && resetShort !== 'unknown' ? `下次重置 ${resetShort}` : '';
      els.resetLabel.className = 'pop-sub';
    }

    setBar(els.q5Fill, els.q5Val, q.primary_used_percent);
    setBar(els.q7Fill, els.q7Val, q.secondary_used_percent);

    const autoAlert = exhausted || Boolean(state.refreshError) || (pPct !== null && pPct >= 90);
    els.quotaDrawer.classList.toggle('hidden', !(state.quotaDrawerOpen || autoAlert));
    els.acctToggle.setAttribute('aria-expanded', String(state.quotaDrawerOpen || autoAlert));
  }

  function matchesMode(session, filter) {
    if (filter === 'archived') return Boolean(session.archived);
    if (session.archived) return false;
    if (filter === 'all') return true;
    if (Array.isArray(session.modesPresent) && session.modesPresent.includes(filter)) {
      return true;
    }
    if (filter === 'discuss') return session.mode === 'discuss' || session.mode === 'plan-audit' || session.mode === 'resume';
    return session.mode === filter;
  }

  function matchesSearch(session, query) {
    if (!query) return true;
    const q = query.toLowerCase();
    if (
      session.title.toLowerCase().includes(q) ||
      session.workspaceName.toLowerCase().includes(q) ||
      String(session.model || '').toLowerCase().includes(q) ||
      String(session.callerModel || '').toLowerCase().includes(q) ||
      String(session.accountLabel || '').toLowerCase().includes(q)
    ) {
      return true;
    }
    return session.turns.some(
      (t) => t.prompt.toLowerCase().includes(q) || t.response.toLowerCase().includes(q)
    );
  }

  function filteredSessions() {
    return state.sessions.filter(
      (s) => matchesMode(s, state.modeFilter) && matchesSearch(s, state.searchQuery)
    );
  }

  function renderActiveState(force = false) {
    const act = state.activeTurn;
    const viewingLive =
      act &&
      state.sessions.some(
        (s) => s.liveDispatchId === act.dispatchId && s.rootSessionId === state.selectedRootId
      );
    const sig = act
      ? `${act.dispatchId}|${act.state}|${act.activity}|${act.waitingLong}|${viewingLive}|${act.model}`
      : 'idle';
    if (!force && sig === state.activeSig) return;
    state.activeSig = sig;

    if (!act) {
      els.activeBanner.classList.add('hidden');
      els.activeBanner.innerHTML = '';
      return;
    }

    const { cleanTitle } = parseCleanTitle(act.title, act.mode);
    const waitHint = act.waitingLong ? '（等待响应…）' : '';
    const jumpHint = viewingLive ? '' : ' · 查看';
    els.activeBanner.classList.remove('hidden');
    els.activeBanner.innerHTML = `
      <div class="active-strip-left">
        <span class="live-pulse"></span>
        <span class="active-strip-text"><strong>${esc(act.phase)}</strong> · ${esc(cleanTitle)} — ${esc(act.activity)}${esc(waitHint)}${jumpHint}</span>
      </div>
      <div class="active-strip-right">
        <span class="num" data-live-started="${esc(act.startedAt)}">${esc(fmtElapsed(act.startedAt))}</span>
        <button type="button" class="btn-abort" id="btn-cancel-active" data-dispatch-id="${esc(act.dispatchId)}" title="安全中断当前等待并释放调度锁">终止</button>
      </div>
    `;
  }

  function describeSessionDotState(s) {
    if (s.isLive) {
      return { cls: 'live', label: '进行中' };
    }
    if (s.activeVerdict === 'pending_user') {
      return { cls: 'warn', label: '待拍板' };
    }
    if (s.activeVerdict === 'compromise' || s.activeVerdict === 'agreed') {
      if (s.lastExecStatus && s.lastExecStatus !== 'ok') {
        return { cls: 'warn', label: '执行异常' };
      }
      return { cls: 'ok', label: '已共识' };
    }
    if (s.status !== 'ok') {
      return { cls: 'err', label: s.status === 'quota_exhausted' ? '额度已满' : '已中断' };
    }
    if (s.mode === 'review') {
      return { cls: 'ok', label: '已终审' };
    }
    return { cls: '', label: '' };
  }

  function renderList(force = false) {
    const activeCount = state.sessions.filter((s) => !s.archived).length;
    const archivedCount = state.sessions.filter((s) => s.archived).length;
    els.cntAll.textContent = String(activeCount);
    els.cntArch.textContent = String(archivedCount);
    els.tabArchived.classList.toggle('hidden', archivedCount === 0 && state.modeFilter !== 'archived');

    els.workspace.classList.toggle('list-collapsed', state.sidebarCollapsed);
    els.btnSidebarToggle.classList.toggle('active', !state.sidebarCollapsed);

    const list = filteredSessions();
    if (!state.selectedRootId && list.length > 0) {
      state.selectedRootId = list[0].rootSessionId;
    } else if (
      state.selectedRootId &&
      !list.some((s) => s.rootSessionId === state.selectedRootId) &&
      list.length > 0
    ) {
      state.selectedRootId = list[0].rootSessionId;
    }

    const sig = JSON.stringify([
      state.selectedRootId,
      state.modeFilter,
      list.map((s) => [
        s.rootSessionId,
        s.updatedAt,
        s.turns.length,
        s.dialogueRounds,
        s.isLive,
        s.liveActivity,
        s.activeVerdict,
        s.lastExecStatus,
        s.archived,
        s.status,
        s.title,
      ]),
    ]);
    if (!force && sig === state.listSig) return;
    state.listSig = sig;

    if (list.length === 0) {
      els.sessionList.innerHTML =
        '<div class="empty-state" style="padding:26px 8px"><p class="empty-sub">无匹配议题</p></div>';
      return;
    }

    els.sessionList.innerHTML = list
      .map((s) => {
        const active = s.rootSessionId === state.selectedRootId ? 'active' : '';
        const { cleanTitle } = parseCleanTitle(s.title, s.mode);
        const rounds = typeof s.dialogueRounds === 'number' ? s.dialogueRounds : s.turns.length;
        const roundText = rounds > 0 ? `${rounds} 轮` : '准备中';
        const dot = describeSessionDotState(s);
        const showDot = dot.cls === 'live' || dot.cls === 'warn' || dot.cls === 'err';
        const shortCat = shortCategoryLabel(s.mode);
        const timeText = fmtCompactAge(s.updatedAt);
        const headMeta = [showDot ? dot.label : shortCat, roundText].filter(Boolean).join(' · ');
        const ageHtml = s.updatedAt
          ? `${headMeta ? ' · ' : ''}<span data-age-ts="${esc(s.updatedAt)}">${esc(timeText)}</span>`
          : '';

        return `
          <button type="button" class="session-item ${active}" data-root-id="${esc(s.rootSessionId)}" title="${esc(cleanTitle)}">
            <div class="s-title">${esc(cleanTitle)}</div>
            <div class="s-meta">
              ${showDot ? `<span class="status-dot ${dot.cls}" aria-hidden="true"></span>` : ''}
              <span>${esc(headMeta)}${ageHtml}</span>
            </div>
          </button>
        `;
      })
      .join('');
  }

  function isTopologyExpanded(session) {
    const override = state.topologyOverrideByRoot[session.rootSessionId];
    if (typeof override === 'boolean') {
      return override;
    }
    return Boolean(session.isLive);
  }

  function renderCouncilBar(session, dialogueTurns) {
    const roundsCount = typeof session.dialogueRounds === 'number' ? session.dialogueRounds : dialogueTurns.length;
    const latestDialogue = dialogueTurns[dialogueTurns.length - 1] || null;
    const geminiModel = callerLabel(latestDialogue ? latestDialogue.callerModel : session.callerModel);
    const geminiEffort =
      geminiModel === '主模型'
        ? ''
        : (latestDialogue ? latestDialogue.callerEffort : session.callerEffort) || '';
    const gptModel =
      (latestDialogue && latestDialogue.model) ||
      session.model ||
      (session.isLive ? '路由中…' : 'GPT Codex');
    const gptEffort = (latestDialogue && latestDialogue.effort) || session.effort || '';
    const totalDur = fmtDuration(session.totalElapsedSec);

    const expanded = isTopologyExpanded(session);
    if (!expanded) {
      const gemEffortHtml = geminiEffort ? `<span class="effort-inline"> · ${esc(geminiEffort)}</span>` : '';
      const gptEffortHtml = gptEffort ? `<span class="effort-inline"> · ${esc(gptEffort)}</span>` : '';
      const durPart = totalDur ? ` · ${esc(totalDur)}` : '';
      return `
        <div class="council-bar">
          <button type="button" class="council-summary-btn" id="btn-topo-toggle" aria-expanded="false" title="点击展开双模型实时通信拓扑">
            <span class="role-pip caller"></span>
            <span class="cs-model">${esc(geminiModel)}${gemEffortHtml}</span>
            <span class="cs-fixed" aria-hidden="true">⇄</span>
            <span class="role-pip gpt"></span>
            <span class="cs-model">${esc(gptModel)}${gptEffortHtml}</span>
            <span class="cs-fixed">· ${roundsCount} 轮${durPart}</span>
            ${ICONS.chevDown}
          </button>
        </div>
      `;
    }

    const isResponding = Boolean(session.isLive && session.liveState === 'responding');
    const isForwardLive = Boolean(session.isLive && !isResponding);
    const headCaption = session.isLive
      ? `${latestDialogue ? latestDialogue.phase : '议会进行中'} · 第 ${roundsCount} 轮`
      : `议会通信拓扑 · 共 ${roundsCount} 轮${totalDur ? ` · 总耗时 ${totalDur}` : ''}`;

    return `
      <div class="council-bar">
        <div class="council-expanded">
          <div class="council-exp-head">
            <span>${esc(headCaption)}</span>
            <button type="button" class="council-summary-btn" id="btn-topo-toggle" aria-expanded="true" title="收起为单行摘要">收起 ${ICONS.chevUp}</button>
          </div>
          <div class="council-track">
            <div class="peer-col">
              <div class="peer-name" title="${esc(geminiModel)}"><span class="role-pip caller"></span>${esc(geminiModel)}</div>
              <div class="peer-sub">${esc(geminiEffort ? `推理强度 ${geminiEffort}` : '意图对齐 · 综合收敛')}</div>
            </div>
            <div class="flow-bridge">
              <svg class="flow-svg" viewBox="0 0 74 22" aria-hidden="true">
                <line class="flow-line" x1="2" y1="6.5" x2="67" y2="6.5" />
                <polygon class="flow-arrow" points="72,6.5 66.5,3.8 66.5,9.2" />
                <line class="flow-line" x1="72" y1="15.5" x2="7" y2="15.5" />
                <polygon class="flow-arrow" points="2,15.5 7.5,12.8 7.5,18.2" />
                ${isForwardLive ? '<circle class="flow-packet-fwd" cx="4" cy="6.5" r="2.8" />' : ''}
                ${isResponding ? '<circle class="flow-packet-rev" cx="4" cy="15.5" r="2.8" />' : ''}
              </svg>
            </div>
            <div class="peer-col right">
              <div class="peer-name" title="${esc(gptModel)}">${esc(gptModel)}<span class="role-pip gpt"></span></div>
              <div class="peer-sub">${esc(gptEffort ? `推理强度 ${gptEffort}` : '边界压测 · 严谨核查')}</div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function describeVerdictMeta(session) {
    if (session.isLive && session.liveReopeningDebate) {
      return {
        hasHero: true,
        pillFull: '讨论中',
        pillShort: '讨论',
        pillCls: 'is-verdict',
        speakerText: '新一轮讨论',
        speakerShort: '讨论中',
        speakerCls: 'role-verdict',
        mono: '●',
      };
    }
    const c = session.activeConclusion;
    if (!c) {
      return { hasHero: false };
    }
    if (c.verdict === 'pending_user') {
      return {
        hasHero: true,
        pillFull: '待拍板',
        pillShort: '待决',
        pillCls: 'is-verdict is-pending',
        speakerText: '待你拍板',
        speakerShort: '待拍板',
        speakerCls: 'role-verdict is-pending',
        mono: '?',
      };
    }
    if (c.verdict === 'compromise') {
      return {
        hasHero: true,
        pillFull: '折中共识',
        pillShort: '折中',
        pillCls: 'is-verdict is-compromise',
        speakerText: '折中共识',
        speakerShort: '折中',
        speakerCls: 'role-verdict',
        mono: '✓',
      };
    }
    return {
      hasHero: true,
      pillFull: '✓ 共识',
      pillShort: '共识',
      pillCls: 'is-verdict',
      speakerText: '议会共识',
      speakerShort: '共识',
      speakerCls: 'role-verdict',
      mono: '✓',
    };
  }

  function renderStickyContextBar(session, dialogueTurns, cleanTitle, category) {
    if (dialogueTurns.length === 0 && !session.activeConclusion) {
      return '';
    }
    const vMeta = describeVerdictMeta(session);
    const navItems = [];
    if (vMeta.hasHero) {
      navItems.push({
        id: 'result-hero-anchor',
        full: vMeta.pillFull,
        short: vMeta.pillShort,
        cls: vMeta.pillCls,
      });
    }
    const showPhaseInPill = dialogueTurns.length <= 3;
    dialogueTurns.forEach((t, idx) => {
      const full = t.roundNumber
        ? showPhaseInPill && t.phase
          ? `第 ${t.roundNumber} 轮 · ${t.phase}`
          : `第 ${t.roundNumber} 轮`
        : '额度拦截';
      const short = t.roundNumber ? `第 ${t.roundNumber} 轮` : '拦截';
      navItems.push({
        id: `round-${idx + 1}`,
        full,
        short,
        cls: t.isLive ? 'is-live' : '',
      });
    });

    const forceTopicCls = state.sidebarCollapsed || window.innerWidth < 440 ? 'force-topic' : '';
    let navInnerHtml = '';
    if (navItems.length >= 2) {
      navInnerHtml = navItems
        .map(
          (item, i) => `
          <button type="button" class="nav-pill ${item.cls} ${i === 0 ? 'active' : ''}" data-jump-id="${esc(item.id)}"${i === 0 ? ' aria-current="location"' : ''}>
            <span class="pill-full">${esc(item.full)}</span>
            <span class="pill-short">${esc(item.short)}</span>
          </button>`
        )
        .join('');
    } else {
      const onlyTurn = dialogueTurns[0];
      const staticLabel = onlyTurn
        ? onlyTurn.roundNumber
          ? `第 ${onlyTurn.roundNumber} 轮 · ${onlyTurn.phase || category}`
          : '额度拦截'
        : category;
      navInnerHtml = `<span class="sticky-static-round">${esc(staticLabel)}</span>`;
    }

    const firstTurn = dialogueTurns[0] || null;
    const initCaller = firstTurn ? callerLabel(firstTurn.callerModel) : '主模型';
    const initMono = peerMonogram('caller', initCaller);
    const initHideCls = vMeta.hasHero ? 'hidden' : '';

    return `
      <div class="sticky-sentinel" id="sticky-sentinel" aria-hidden="true"></div>
      <nav class="sticky-context-bar" id="sticky-context-bar" aria-label="议会轮次与发言导航" title="${esc(cleanTitle)}">
        <div class="sticky-left">
          <span class="sticky-topic ${forceTopicCls}" id="sticky-topic">${esc(cleanTitle)}</span>
          <div class="sticky-pills" id="sticky-pills">${navInnerHtml}</div>
        </div>
        <div class="sticky-right">
          <span class="sticky-speaker role-caller ${initHideCls}" id="sticky-speaker">
            <span class="peer-avatar sm caller" id="sticky-sp-avatar" aria-hidden="true">${esc(initMono)}</span>
            <span class="sp-full" id="sticky-sp-full">${esc(initCaller)}</span>
            <span class="sp-short" id="sticky-sp-short">主模型</span>
          </span>
          <button type="button" class="sticky-jump-btn at-edge" id="btn-jump-top" data-scroll-edge="top" title="回到顶部" aria-label="回到顶部">${ICONS.chevUp}</button>
          <button type="button" class="sticky-jump-btn" id="btn-jump-bottom" data-scroll-edge="bottom" title="直达底部" aria-label="直达底部">${ICONS.chevDown}</button>
        </div>
      </nav>
    `;
  }

  function renderResultCallout(session) {
    if (session.isLive && session.liveReopeningDebate) {
      const priorKey = `prior-verdict:${session.rootSessionId}`;
      const priorOpen = state.openDetailsKeys.has(priorKey) ? ' open' : '';
      const priorNote = session.priorConclusion
        ? `<details class="quiet-details verdict-details" data-detail-key="${esc(priorKey)}"${priorOpen}><summary>查看上一版结论</summary><div class="msg-body" style="margin-top:6px">${renderMarkdown(session.priorConclusion.text)}</div></details>`
        : '';
      return `
        <section class="verdict-callout live" id="result-hero-anchor" data-nav-anchor="result-hero-anchor">
          <div class="verdict-head">
            <span class="verdict-label"><span class="live-pulse"></span><span>新一轮交锋进行中</span></span>
          </div>
          <div class="verdict-body msg-body"><p>双方正在结合最新反馈补充论据与边界核验。</p>${priorNote}</div>
        </section>
      `;
    }

    const c = session.activeConclusion;
    if (!c) return '';

    const isPending = c.verdict === 'pending_user';
    const isCompromise = c.verdict === 'compromise';
    const execNote =
      !session.isLive && session.lastExecStatus && session.lastExecStatus !== 'ok'
        ? ` · 编码${session.lastExecStatus === 'timeout' ? '超时' : '中断'}`
        : session.isLive && session.liveExecutingCode
          ? ' · 正在按共识编码'
          : '';
    const cls = isPending
      ? 'verdict-callout pending'
      : isCompromise
        ? 'verdict-callout compromise'
        : 'verdict-callout';
    const badgeText = isPending
      ? '待你拍板决定'
      : isCompromise
        ? `已达成折中方案${execNote}`
        : `已达成共识${execNote}`;

    const parts = splitVerdictLeadAndRest(c.text);
    const detKey = `verdict:${session.rootSessionId}`;
    const detOpen = state.openDetailsKeys.has(detKey) ? ' open' : '';
    let bodyHtml = '';
    if (!isPending && parts.canSplit) {
      bodyHtml = `
        <div class="verdict-lead msg-body">${renderMarkdown(parts.leadMd)}</div>
        <details class="quiet-details verdict-details" data-detail-key="${esc(detKey)}"${detOpen}>
          <summary>查看技术依据与取舍</summary>
          <div class="msg-body" style="margin-top:7px">${renderMarkdown(parts.restMd)}</div>
        </details>
      `;
    } else {
      bodyHtml = `<div class="msg-body">${renderMarkdown(parts.fullMd)}</div>`;
    }

    return `
      <section class="${cls}" id="result-hero-anchor" data-nav-anchor="result-hero-anchor">
        <div class="verdict-head">
          <span class="verdict-label">${isPending ? '' : ICONS.check}<span>${esc(badgeText)}</span></span>
          <span class="muted num" style="font-size:11px">${esc(fmtShortTime(c.isoTime))}</span>
        </div>
        <div class="verdict-body">${bodyHtml}</div>
      </section>
    `;
  }

  function renderActionConfirm() {
    const pc = state.pendingConfirm;
    if (!pc) {
      els.actionConfirmSlot.innerHTML = '';
      return;
    }
    els.actionConfirmSlot.innerHTML = `
      <div class="confirm-bar">
        <div><strong>确认从面板移除「${esc(pc.cleanTitle)}」的本地记录？</strong></div>
        <div class="muted" style="margin-top:3px">不会误删 Codex 端原始线程。若希望后续可恢复查看，建议改用「归档」。</div>
        <div class="confirm-actions">
          <button type="button" class="btn-danger" id="btn-confirm-del">确认移除</button>
          <button type="button" class="btn-quiet" id="btn-cancel-del">取消</button>
        </div>
      </div>
    `;
  }

  let scrollRafPending = false;
  let lastUserPillScrollAt = 0;
  let pinnedJumpId = '';
  let pinnedJumpUntil = 0;

  function scheduleStickySync() {
    if (scrollRafPending) return;
    scrollRafPending = true;
    window.requestAnimationFrame(() => {
      scrollRafPending = false;
      syncStickyContextState();
    });
  }

  function syncStickyContextState() {
    if (!els.detailPane) return;
    const stickyBar = document.getElementById('sticky-context-bar');
    if (!stickyBar) return;

    const scTop = els.detailPane.scrollTop;
    const maxScroll = Math.max(0, els.detailPane.scrollHeight - els.detailPane.clientHeight);
    const paneRect = els.detailPane.getBoundingClientRect();

    const sentinel = document.getElementById('sticky-sentinel');
    const isStuck = sentinel ? sentinel.getBoundingClientRect().top < paneRect.top + 1 : scTop > 48;
    stickyBar.classList.toggle('is-stuck', isStuck);

    const topicEl = document.getElementById('sticky-topic');
    if (topicEl) {
      topicEl.classList.toggle('force-topic', Boolean(state.sidebarCollapsed || window.innerWidth < 440));
    }

    const btnTop = document.getElementById('btn-jump-top');
    const btnBottom = document.getElementById('btn-jump-bottom');
    if (btnTop) btnTop.classList.toggle('at-edge', scTop <= 10);
    if (btnBottom) btnBottom.classList.toggle('at-edge', maxScroll <= 10 || scTop >= maxScroll - 12);

    const anchors = Array.from(els.detailHistory.querySelectorAll('[data-nav-anchor]'));
    if (anchors.length === 0) return;

    const barHeight = stickyBar.getBoundingClientRect().height || 38;
    const probeLine = paneRect.top + barHeight + 16;
    const atBottom = maxScroll > 20 && scTop >= maxScroll - 12;
    const jumpPinned = Boolean(pinnedJumpId && Date.now() < pinnedJumpUntil);

    let activeAnchorEl = anchors[0];
    if (jumpPinned) {
      const pinnedEl = anchors.find((a) => a.getAttribute('data-nav-anchor') === pinnedJumpId);
      if (pinnedEl) activeAnchorEl = pinnedEl;
    } else {
      for (const a of anchors) {
        if (a.getBoundingClientRect().top <= probeLine) {
          activeAnchorEl = a;
        } else {
          break;
        }
      }
      const lastAnchor = anchors[anchors.length - 1];
      if (atBottom && lastAnchor.getBoundingClientRect().top <= paneRect.top + paneRect.height * 0.55) {
        activeAnchorEl = lastAnchor;
      }
    }
    const activeId = activeAnchorEl.getAttribute('data-nav-anchor') || '';

    const pillsEl = document.getElementById('sticky-pills');
    if (pillsEl) {
      let activePill = null;
      for (const pill of pillsEl.querySelectorAll('.nav-pill')) {
        const match = pill.getAttribute('data-jump-id') === activeId;
        pill.classList.toggle('active', match);
        if (match) {
          pill.setAttribute('aria-current', 'location');
          activePill = pill;
        } else {
          pill.removeAttribute('aria-current');
        }
      }
      if (activePill && Date.now() - lastUserPillScrollAt > 1200) {
        const pLeft = activePill.offsetLeft - pillsEl.offsetLeft;
        const pRight = pLeft + activePill.offsetWidth;
        if (pLeft < pillsEl.scrollLeft + 6) {
          pillsEl.scrollTo({ left: Math.max(0, pLeft - 10), behavior: 'smooth' });
        } else if (pRight > pillsEl.scrollLeft + pillsEl.clientWidth - 6) {
          pillsEl.scrollTo({ left: pRight - pillsEl.clientWidth + 10, behavior: 'smooth' });
        }
      }
    }

    // Scoped speaker detection within activeAnchorEl so round jumps never leak the previous round's speaker
    const spChip = document.getElementById('sticky-speaker');
    const spAvatar = document.getElementById('sticky-sp-avatar');
    const spFull = document.getElementById('sticky-sp-full');
    const spShort = document.getElementById('sticky-sp-short');
    if (!spChip || !spAvatar || !spFull || !spShort) return;

    let nextRoleCls = 'role-caller';
    let nextAvatarCls = 'caller';
    let nextMono = 'M';
    let nextFull = '主模型';
    let nextShort = '主模型';

    if (activeId === 'result-hero-anchor') {
      const spSig = 'hidden-on-verdict';
      if (spSig !== state.stickySpeakerSig) {
        state.stickySpeakerSig = spSig;
        spChip.classList.add('hidden');
      }
      return;
    }

    const speakers = Array.from(activeAnchorEl.querySelectorAll('.speaker-turn[data-speaker-role]'));
    if (speakers.length > 0) {
      let activeSp = speakers[0];
      const speakerProbe = !jumpPinned && atBottom ? paneRect.top + paneRect.height * 0.55 : probeLine;
      for (const sp of speakers) {
        if (sp.getBoundingClientRect().top > speakerProbe) break;
        activeSp = sp;
      }
      const role = activeSp.getAttribute('data-speaker-role') || 'caller';
      nextRoleCls = role === 'gpt' ? 'role-gpt' : 'role-caller';
      nextAvatarCls = role === 'gpt' ? 'gpt' : 'caller';
      nextMono = activeSp.getAttribute('data-speaker-mono') || (role === 'gpt' ? '✦' : 'M');
      nextFull = activeSp.getAttribute('data-speaker-name') || (role === 'gpt' ? 'GPT' : '主模型');
      nextShort = activeSp.getAttribute('data-speaker-short') || (role === 'gpt' ? 'GPT' : '主模型');
    }

    const spSig = `${nextRoleCls}|${nextMono}|${nextFull}|${nextShort}`;
    if (spSig !== state.stickySpeakerSig) {
      state.stickySpeakerSig = spSig;
      spChip.className = `sticky-speaker ${nextRoleCls}`;
      spAvatar.className = `peer-avatar sm ${nextAvatarCls}`;
      spAvatar.textContent = nextMono;
      spFull.textContent = nextFull;
      spShort.textContent = nextShort;
    }
  }

  function jumpToDetailAnchor(anchorId) {
    if (!anchorId || !els.detailPane) return;
    const target = document.getElementById(anchorId);
    if (!target) return;
    pinnedJumpId = anchorId;
    pinnedJumpUntil = Date.now() + 850;
    const stickyBar = document.getElementById('sticky-context-bar');
    const barHeight = stickyBar ? stickyBar.getBoundingClientRect().height : 0;
    const paneRect = els.detailPane.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const nextTop = Math.max(0, els.detailPane.scrollTop + (targetRect.top - paneRect.top) - barHeight - 8);
    els.detailPane.scrollTo({ top: nextTop, behavior: 'smooth' });
    scheduleStickySync();
  }

  function renderDetail(force = false) {
    els.workspace.classList.toggle('mobile-detail', state.mobileDetailOpen);
    renderActionConfirm();

    const list = filteredSessions();
    const session = list.find((s) => s.rootSessionId === state.selectedRootId);
    const completedTurns = session ? session.turns.filter((t) => !t.isLive) : [];
    const liveTurn = session ? session.turns.find((t) => t.isLive) : null;
    const topoExp = session ? isTopologyExpanded(session) : false;
    const structureSig = session
      ? [
          session.rootSessionId,
          completedTurns.length,
          completedTurns
            .map((t) => `${t.dispatchId}:${t.ts}:${t.callerModel}:${t.callerEffort}:${t.model}:${t.effort}`)
            .join(','),
          session.activeVerdict,
          session.archived,
          session.title,
          liveTurn
            ? `${liveTurn.dispatchId}:${liveTurn.liveState}:${liveTurn.callerModel}:${liveTurn.callerEffort}:${liveTurn.model}:${liveTurn.effort}`
            : 'nolive',
          topoExp,
          state.techInfoOpen,
          state.menuOpen,
        ].join('|')
      : 'empty';

    if (!force && structureSig === state.detailSig) {
      if (session && liveTurn) {
        const sidEl = els.detailHistory.querySelector('[data-detail-sid]');
        if (sidEl) sidEl.textContent = session.displaySessionId || session.latestSessionId;
        const liveActEl = els.detailHistory.querySelector('[data-live-activity]');
        if (liveActEl) liveActEl.textContent = liveTurn.liveActivity || 'GPT 正在处理任务…';
        const livePartEl = els.detailHistory.querySelector('[data-live-partial]');
        if (livePartEl) {
          const nextLen = String((liveTurn.partialResponse || '').length);
          if (livePartEl.getAttribute('data-len') !== nextLen) {
            livePartEl.setAttribute('data-len', nextLen);
            livePartEl.innerHTML = liveTurn.partialResponse ? renderMarkdown(liveTurn.partialResponse) : '';
            scheduleStickySync();
          }
        }
      }
      return;
    }
    state.detailSig = structureSig;
    state.stickySpeakerSig = '';

    if (!session) {
      els.detailHistory.innerHTML =
        state.sessions.length === 0
          ? '<div class="empty-state"><p class="empty-title">当前会话暂无议会记录</p><p class="empty-sub">交互记录与当前会话独立绑定。在对话中输入 /model-council（或提到“与 GPT 讨论”），触发双模型协同后记录将实时呈现在这里。</p></div>'
          : '<div class="empty-state"><p class="empty-title">暂无选中的议题</p><p class="empty-sub">从左侧选择一条讨论，或清空筛选条件查看本会话历史记录。</p></div>';
      return;
    }

    const { cleanTitle, category } = parseCleanTitle(session.title, session.mode);
    const dialogueTurns = session.turns.filter((t) => !t.isConclude && t.mode !== 'conclude');

    const shownSid = session.displaySessionId || session.latestSessionId;
    const acctText =
      Array.isArray(session.accountHistory) && session.accountHistory.length > 1
        ? session.accountHistory.join(' → ')
        : session.accountLabel || (session.accountFp ? `#${session.accountFp}` : '');

    const techDrawerHtml = state.techInfoOpen
      ? `
        <div class="tech-drawer">
          <div class="tech-row"><span>类型：${esc(category)}${session.hasWriteAccess ? ' · 允许修改工作区' : ' · 只读沙箱'}</span></div>
          <div class="tech-row"><span>会话 ID：<code class="mono" data-detail-sid>${esc(shownSid)}</code></span><button type="button" class="btn-quiet" data-copy-text="${esc(shownSid)}">复制</button></div>
          <div class="tech-row"><span>目录：<code class="mono">${esc(session.workdir)}</code></span></div>
          ${acctText ? `<div class="tech-row"><span>账号：<code class="mono">${esc(acctText)}</code></span></div>` : ''}
        </div>
      `
      : '';

    const canManage = !session.isLive && !String(session.rootSessionId).startsWith('live-');
    const autoSyncEnabled = !state.settings || state.settings.auto_sync_lifecycle !== false;
    const menuHtml = state.menuOpen
      ? `
        <div class="action-menu" role="menu">
          ${
            canManage
              ? session.archived
                ? '<button type="button" class="menu-item" data-session-act="unarchive">取消归档（同步 Codex）</button>'
                : '<button type="button" class="menu-item" data-session-act="archive">归档此议题（同步 Codex）</button>'
              : '<button type="button" class="menu-item" disabled>议题进行中，完成后可归档</button>'
          }
          ${
            canManage
              ? '<button type="button" class="menu-item danger" data-session-act="ask_remove_local">移除本地面板记录…</button>'
              : ''
          }
          <div class="menu-note">${autoSyncEnabled ? '已开启 Antigravity 会话归档与删除自动同步' : '自动同步已关闭'}</div>
        </div>
      `
      : '';

    const roundsHtml = dialogueTurns
      .map((t, dIdx) => {
        const origIdx = session.turns.indexOf(t);
        const anchorId = `round-${dIdx + 1}`;
        const turnKeyBase = t.dispatchId || `${session.rootSessionId}:${origIdx}`;
        const promptDetKey = `prompt:${turnKeyBase}`;
        const promptOpen = state.openDetailsKeys.has(promptDetKey) ? ' open' : '';

        const promptLines = t.prompt.split('\n').length;
        const collapsePrompt = t.prompt.length > 220 || promptLines > 5;
        const intentPreview = collapsePrompt ? extractPromptIntentPreview(t.prompt) : '';

        const attachItems = [];
        for (const cf of t.contextFiles || []) {
          if (cf && cf.name) {
            attachItems.push(`<span class="ref-tag">${ICONS.file}<span>${esc(cf.name)} · ${esc(fmtBytes(cf.bytes))}</span></span>`);
          }
        }
        for (const img of t.images || []) {
          attachItems.push(`<span class="ref-tag">${ICONS.image}<span>${esc(img)}</span></span>`);
        }
        const refsHtml = attachItems.length > 0 ? `<div class="ref-list">${attachItems.join('')}</div>` : '';

        const promptBlockHtml = collapsePrompt
          ? `
            ${intentPreview ? `<p class="intent-preview">${esc(intentPreview)}</p>` : ''}
            ${refsHtml}
            <details class="quiet-details prompt-details" data-detail-key="${esc(promptDetKey)}"${promptOpen}>
              <summary>展开完整提问（${t.prompt.length} 字）</summary>
              <div class="msg-body">${renderMarkdown(t.prompt)}</div>
            </details>
          `
          : `${refsHtml}<div class="msg-body">${renderMarkdown(t.prompt)}</div>`;

        const roundTitle = t.roundNumber ? `第 ${t.roundNumber} 轮` : '额度拦截';
        const statusTagText =
          t.status === 'timeout'
            ? '已超时'
            : t.status === 'quota_exhausted'
              ? (t.roundNumber ? '额度已满' : '')
              : t.status && t.status !== 'ok' && !t.isLive
                ? '已中断'
                : '';
        const roundLabelHtml = `
          <span class="round-label">
            <strong>${esc(roundTitle)}</strong>
            ${t.phase ? `<span class="round-phase">${esc(t.phase)}</span>` : ''}
            ${statusTagText ? `<span class="round-tag">${esc(statusTagText)}</span>` : ''}
            ${t.sandbox && t.sandbox !== 'read-only' ? '<span class="round-tag neutral">可写工作区</span>' : ''}
          </span>`;

        const callerName = callerLabel(t.callerModel);
        const callerEffort = callerName === '主模型' ? '' : t.callerEffort || '';
        const callerMono = peerMonogram('caller', callerName);
        const gptName = t.model || session.model || (t.isLive ? '自动路由中…' : 'GPT');
        const gptEffort = t.effort || '';
        const gptMono = peerMonogram('gpt', gptName);

        const speakerMeta = (role, mono, name, effort) => `
          <div class="speaker-meta">
            <span class="peer-avatar ${role}" aria-hidden="true">${esc(mono)}</span>
            <span class="speaker-name" title="${esc(name)}">${esc(name)}</span>
            ${effort ? `<span class="speaker-model">· ${esc(effort)}</span>` : ''}
          </div>`;

        if (t.isLive) {
          const partialHtml = t.partialResponse ? renderMarkdown(t.partialResponse) : '';
          return `
            <article class="round-section" id="${anchorId}" data-nav-anchor="${anchorId}">
              <div class="round-divider">
                ${roundLabelHtml}
                <span class="num" data-live-started="${esc(t.startedAt)}">已运行 ${esc(fmtElapsed(t.startedAt))}</span>
              </div>

              <div class="speaker-turn caller" data-speaker-role="caller" data-speaker-name="${esc(callerName)}" data-speaker-short="主模型" data-speaker-mono="${esc(callerMono)}">
                <div class="speaker-line">
                  ${speakerMeta('caller', callerMono, callerName, callerEffort)}
                  <button type="button" class="btn-copy-ico btn-copy" data-turn-idx="${origIdx}" data-field="prompt" title="复制提问" aria-label="复制提问">${ICONS.copy}</button>
                </div>
                ${promptBlockHtml}
              </div>

              <div class="speaker-turn gpt" data-speaker-role="gpt" data-speaker-name="${esc(gptName)}" data-speaker-short="GPT" data-speaker-mono="${esc(gptMono)}">
                <div class="speaker-line">
                  ${speakerMeta('gpt', gptMono, gptName, gptEffort)}
                </div>
                <div class="msg-body" data-live-partial data-len="${(t.partialResponse || '').length}">${partialHtml}</div>
                <p class="muted" style="margin:7px 0 0;display:flex;align-items:center;gap:7px;font-size:12px">
                  <span class="live-pulse"></span>
                  <span data-live-activity>${esc(t.liveActivity || 'GPT 正在处理任务…')}</span>
                </p>
              </div>
            </article>
          `;
        }

        const failed = Boolean(t.status && t.status !== 'ok');
        const hasResponse = Boolean(String(t.response || '').trim());
        const isPreflightQuotaBlock = !t.roundNumber && t.status === 'quota_exhausted' && !hasResponse;

        let failNoteHtml = '';
        if (failed) {
          const durForNote = fmtDuration(t.elapsedSec);
          const baseNote =
            t.status === 'timeout'
              ? `本轮${durForNote ? `在 ${durForNote} 时` : ''}超时中断`
              : t.status === 'quota_exhausted'
                ? (isPreflightQuotaBlock ? '派发前检测到当前账号额度已满，未启动 GPT 轮次' : '额度已满，本轮未能完成')
                : '本轮异常中断';
          const noteText = hasResponse ? `${baseNote}，以下是已收到的部分回复` : baseNote;
          const canResume = t.status !== 'quota_exhausted' && /^[0-9a-f-]{36}$/i.test(String(t.sessionId || ''));
          const resumeCmd = `python3 "$COUNCIL_PY" resume --session ${t.sessionId} "接续上一轮未完成的分析，保留已有结果，继续输出剩余内容。"`;
          const errDetKey = `err:${turnKeyBase}`;
          const errOpen = state.openDetailsKeys.has(errDetKey) ? ' open' : '';
          failNoteHtml = `
            <div class="turn-note">
              <span>${esc(noteText)}</span>
              ${canResume ? `<button type="button" class="note-link" data-copy-text="${esc(resumeCmd)}">复制续接命令</button>` : ''}
              ${t.error ? `<details class="quiet-details note-raw" data-detail-key="${esc(errDetKey)}"${errOpen}><summary>原始错误</summary><code>${esc(t.error)}</code></details>` : ''}
            </div>`;
        }

        const durTxt = fmtDuration(t.elapsedSec);
        const timeMeta = [durTxt, fmtShortTime(t.isoTime)].filter(Boolean).join(' · ');

        if (isPreflightQuotaBlock) {
          return `
            <article class="round-section" id="${anchorId}" data-nav-anchor="${anchorId}">
              <div class="round-divider">
                ${roundLabelHtml}
                <span class="num">${esc(timeMeta)}</span>
              </div>
              <div class="speaker-turn caller" data-speaker-role="caller" data-speaker-name="${esc(callerName)}" data-speaker-short="主模型" data-speaker-mono="${esc(callerMono)}">
                <div class="speaker-line">
                  ${speakerMeta('caller', callerMono, callerName, callerEffort)}
                  <button type="button" class="btn-copy-ico btn-copy" data-turn-idx="${origIdx}" data-field="prompt" title="复制提问" aria-label="复制提问">${ICONS.copy}</button>
                </div>
                ${failNoteHtml}
                ${promptBlockHtml}
              </div>
            </article>
          `;
        }

        const responseHtml = hasResponse || !failed ? `<div class="msg-body">${renderMarkdown(t.response)}</div>` : '';

        return `
          <article class="round-section" id="${anchorId}" data-nav-anchor="${anchorId}">
            <div class="round-divider">
              ${roundLabelHtml}
              <span class="num">${esc(timeMeta)}</span>
            </div>

            <div class="speaker-turn caller" data-speaker-role="caller" data-speaker-name="${esc(callerName)}" data-speaker-short="主模型" data-speaker-mono="${esc(callerMono)}">
              <div class="speaker-line">
                ${speakerMeta('caller', callerMono, callerName, callerEffort)}
                <button type="button" class="btn-copy-ico btn-copy" data-turn-idx="${origIdx}" data-field="prompt" title="复制提问" aria-label="复制提问">${ICONS.copy}</button>
              </div>
              ${promptBlockHtml}
            </div>

            <div class="speaker-turn gpt" data-speaker-role="gpt" data-speaker-name="${esc(gptName)}" data-speaker-short="GPT" data-speaker-mono="${esc(gptMono)}">
              <div class="speaker-line">
                ${speakerMeta('gpt', gptMono, gptName, gptEffort)}
                ${hasResponse ? `<button type="button" class="btn-copy-ico btn-copy" data-turn-idx="${origIdx}" data-field="response" title="复制回复" aria-label="复制回复">${ICONS.copy}</button>` : ''}
              </div>
              ${failNoteHtml}
              ${responseHtml}
            </div>
          </article>
        `;
      })
      .join('');

    els.detailHistory.innerHTML = `
      <header class="detail-top" id="detail-top">
        <div class="topic-head">
          <div class="topic-title-stack">
            <div class="topic-eyebrow">
              <span class="cat-badge">${esc(category)}</span>
              ${session.hasWriteAccess ? '<span class="cat-sub">可写工作区</span>' : ''}
            </div>
            <h2 class="topic-title">${esc(cleanTitle)}</h2>
          </div>
          <div class="topic-tools">
            <button type="button" class="icon-trigger ${state.techInfoOpen ? 'active' : ''}" id="btn-tech-toggle" title="查看会话 ID 与工作目录" aria-label="会话技术信息">${ICONS.info}</button>
            <button type="button" class="icon-trigger ${state.menuOpen ? 'active' : ''}" id="btn-menu-toggle" title="归档或清理此议题" aria-label="更多操作">${ICONS.more}</button>
            ${menuHtml}
          </div>
        </div>
        ${renderCouncilBar(session, dialogueTurns)}
        ${techDrawerHtml}
      </header>

      ${renderStickyContextBar(session, dialogueTurns, cleanTitle, category)}
      ${renderResultCallout(session)}
      ${roundsHtml}
    `;

    const pillsEl = document.getElementById('sticky-pills');
    if (pillsEl) {
      pillsEl.addEventListener(
        'wheel',
        () => {
          lastUserPillScrollAt = Date.now();
        },
        { passive: true }
      );
      pillsEl.addEventListener(
        'touchmove',
        () => {
          lastUserPillScrollAt = Date.now();
        },
        { passive: true }
      );
    }

    scheduleStickySync();
  }

  function tickLiveTimers() {
    if (!state.activeTurn) return;
    for (const el of document.querySelectorAll('[data-live-started]')) {
      const st = Number(el.getAttribute('data-live-started') || 0);
      if (st > 0) {
        const prefix = el.closest('.round-section') ? '已运行 ' : '';
        el.textContent = `${prefix}${fmtElapsed(st)}`;
      }
    }
  }

  function refreshCompactAges() {
    refreshCompactAgeNodes(document.querySelectorAll('[data-age-ts]'));
  }

  // Closed or pre-warmed sidecar iframes in Antigravity have 0x0 bounds while document.hidden stays false.
  function isPaneHidden() {
    return Boolean(document.hidden || window.innerWidth === 0 || window.innerHeight === 0);
  }

  function resetConversationScopedState(nextConvId) {
    state.conversationId = nextConvId;
    state.etag = '';
    state.sessions = [];
    state.activeTurn = null;
    state.selectedRootId = null;
    state.userReadingHistory = false;
    state.lastAutoFocusedDispatchId = '';
    state.followingDispatchId = '';
    state.openDetailsKeys.clear();
    state.topologyOverrideByRoot = {};
    state.menuOpen = false;
    state.techInfoOpen = false;
    state.pendingConfirm = null;
    state.refreshError = '';
    state.refreshNotice = '';
    state.modeFilter = 'all';
    state.searchQuery = '';
    state.searchOpen = false;
    if (els.searchInput) els.searchInput.value = '';
    if (els.modeTabs) {
      for (const el of els.modeTabs.querySelectorAll('.filter-tab')) {
        el.classList.toggle('active', (el.getAttribute('data-mode') || 'all') === 'all');
      }
    }
    state.listSig = '';
    state.detailSig = '';
    state.activeSig = '';
    renderSettings(true);
    renderList(true);
    renderActiveState(true);
    renderDetail(true);
  }

  const pollScheduler = createBoardPollScheduler({
    isHidden: isPaneHidden,
    getConversationId: currentConversationId,
    onConversationChanged: resetConversationScopedState,
    hasActiveTurn: () => Boolean(state.activeTurn),
    tickLive: tickLiveTimers,
    refreshAges: refreshCompactAges,
    fetchState: ({ convId, force, signal, isBackground }) => {
      const qp = new URLSearchParams();
      if (convId) qp.set('conversationId', convId);
      if (!force && state.etag) qp.set('etag', state.etag);
      const qs = qp.toString() ? `?${qp.toString()}` : '';
      const opts = {};
      if (signal) opts.signal = signal;
      if (isBackground) opts.headers = { 'X-Sidecar-Background-Poll': '1' };
      return apiFetch(`/api/state${qs}`, opts);
    },
    applyPayload: (data, { convId, force }) => {
      if (data.uiVersion && data.uiVersion !== UI_VERSION) {
        window.location.reload();
        return { reloaded: true, changed: false };
      }
      if (
        typeof data.conversationId === 'string' &&
        data.conversationId &&
        data.conversationId !== convId
      ) {
        return { reloaded: false, changed: false };
      }
      if (data.unchanged) {
        return { reloaded: false, changed: false };
      }

      const hadNoSessions = state.sessions.length === 0;
      state.etag = data.etag || '';
      state.quota = data.quota || null;
      if (data.settings && typeof data.settings === 'object') {
        state.settings = data.settings;
      }
      state.activeTurn = data.activeTurn || null;
      state.sessions = Array.isArray(data.sessions) ? data.sessions : [];

      if (state.activeTurn && state.activeTurn.dispatchId) {
        const liveGroup = state.sessions.find((s) => s.liveDispatchId === state.activeTurn.dispatchId);
        if (state.activeTurn.dispatchId !== state.lastAutoFocusedDispatchId) {
          state.lastAutoFocusedDispatchId = state.activeTurn.dispatchId;
          if (!state.userReadingHistory || hadNoSessions) {
            state.followingDispatchId = state.activeTurn.dispatchId;
            if (liveGroup) state.selectedRootId = liveGroup.rootSessionId;
          }
        } else if (state.followingDispatchId === state.activeTurn.dispatchId && liveGroup) {
          state.selectedRootId = liveGroup.rootSessionId;
        }
      } else if (state.followingDispatchId) {
        const finishedGroup = state.sessions.find(
          (s) => Array.isArray(s.turns) && s.turns.some((t) => t.dispatchId === state.followingDispatchId)
        );
        if (finishedGroup) state.selectedRootId = finishedGroup.rootSessionId;
        state.followingDispatchId = '';
      } else if (hadNoSessions && state.sessions[0]) {
        state.selectedRootId = state.sessions[0].rootSessionId;
      }

      renderSettings(force);
      renderList(force);
      renderActiveState(force);
      renderQuota(force);
      renderDetail(force);
      return { reloaded: false, changed: true };
    },
  });

  function pollState(force = false) {
    return pollScheduler.poll(force, { isBackground: !force });
  }

  els.acctToggle.addEventListener('click', () => {
    state.quotaDrawerOpen = !state.quotaDrawerOpen;
    if (state.quotaDrawerOpen) state.settingsDrawerOpen = false;
    renderSettings(true);
    renderQuota(true);
  });

  els.btnSearchToggle.addEventListener('click', () => {
    state.searchOpen = !state.searchOpen;
    if (!state.searchOpen && state.searchQuery) {
      state.searchQuery = '';
      els.searchInput.value = '';
      renderList(true);
      renderDetail(true);
    }
    renderSettings(true);
    if (state.searchOpen) {
      pollScheduler.scheduleTransient('search-focus', () => els.searchInput.focus(), 20);
    }
  });

  els.btnSettingsToggle.addEventListener('click', () => {
    state.settingsDrawerOpen = !state.settingsDrawerOpen;
    if (state.settingsDrawerOpen) state.quotaDrawerOpen = false;
    renderQuota(true);
    renderSettings(true);
  });

  els.selStrategy.addEventListener('change', () => {
    const strat = els.selStrategy.value;
    const avail = getAvailableModelOptions();
    const patch = { strategy: strat };
    if (strat === 'fixed') {
      const curFixed = state.settings.fixed_model || (avail[0] ? avail[0].id : 'gpt-6.2-sol');
      patch.fixed_model = curFixed;
    }
    saveUserSettingsPatch(patch);
  });

  els.selTargetModel.addEventListener('change', () => {
    const strat = els.selStrategy.value;
    const val = els.selTargetModel.value;
    if (strat === 'fixed') {
      if (val) saveUserSettingsPatch({ strategy: 'fixed', fixed_model: val });
    } else if (strat === 'balanced') {
      saveUserSettingsPatch({ strategy: 'balanced', secondary_model: val });
    }
  });

  els.selDefaultEffort.addEventListener('change', () => {
    saveUserSettingsPatch({ default_effort: els.selDefaultEffort.value || 'auto' });
  });

  els.chkAutoSync.addEventListener('change', () => {
    saveUserSettingsPatch({ auto_sync_lifecycle: Boolean(els.chkAutoSync.checked) });
  });

  els.btnSidebarToggle.addEventListener('click', () => {
    state.sidebarCollapsed = !state.sidebarCollapsed;
    renderList(true);
    scheduleStickySync();
  });

  if (els.btnBack) {
    els.btnBack.addEventListener('click', () => {
      state.mobileDetailOpen = false;
      state.menuOpen = false;
      els.workspace.classList.remove('mobile-detail');
    });
  }

  els.activeBanner.addEventListener('click', async (e) => {
    const cancelBtn = e.target.closest('#btn-cancel-active');
    if (cancelBtn) {
      e.stopPropagation();
      cancelBtn.disabled = true;
      cancelBtn.textContent = '终止中…';
      try {
        const did = cancelBtn.getAttribute('data-dispatch-id') || '';
        const res = await apiFetch('/api/cancel-active', {
          method: 'POST',
          body: JSON.stringify({ dispatchId: did, conversationId: currentConversationId() }),
        });
        const data = res.ok ? await res.json() : { ok: false, error: `HTTP ${res.status}` };
        if (!data.ok) {
          state.refreshError = data.error || '终止失败';
          renderQuota(true);
        }
        pollScheduler.scheduleTransient('cancel-refresh', () => void pollState(true), 450, {
          forcePollOnHide: true,
        });
      } catch {
        state.refreshError = '终止请求异常';
        renderQuota(true);
      }
      return;
    }

    const act = state.activeTurn;
    if (!act) return;
    const liveGroup = state.sessions.find((s) => s.liveDispatchId === act.dispatchId);
    if (liveGroup) {
      state.selectedRootId = liveGroup.rootSessionId;
      state.followingDispatchId = act.dispatchId;
      state.userReadingHistory = false;
      state.mobileDetailOpen = true;
      renderList(true);
      renderActiveState(true);
      renderDetail(true);
    }
  });

  els.sessionList.addEventListener('click', (e) => {
    const btn = e.target.closest('.session-item');
    if (!btn) return;
    const clickedRoot = btn.getAttribute('data-root-id');
    const changed = state.selectedRootId !== clickedRoot;
    const isTopSession = state.sessions[0] && state.sessions[0].rootSessionId === clickedRoot;
    state.selectedRootId = clickedRoot;
    state.userReadingHistory = !isTopSession;
    state.menuOpen = false;
    state.pendingConfirm = null;
    const liveGroup = state.activeTurn
      ? state.sessions.find((s) => s.liveDispatchId === state.activeTurn.dispatchId)
      : null;
    state.followingDispatchId =
      liveGroup && liveGroup.rootSessionId === clickedRoot ? state.activeTurn.dispatchId : '';
    state.mobileDetailOpen = true;
    renderList(true);
    renderActiveState(true);
    renderQuota(false);
    renderDetail(true);
    if (changed && els.detailPane) {
      els.detailPane.scrollTop = 0;
      scheduleStickySync();
    }
  });

  els.detailPane.addEventListener(
    'wheel',
    () => {
      pinnedJumpUntil = 0;
    },
    { passive: true }
  );
  els.detailPane.addEventListener(
    'touchmove',
    () => {
      pinnedJumpUntil = 0;
    },
    { passive: true }
  );

  els.detailPane.addEventListener(
    'scroll',
    () => {
      scheduleStickySync();
    },
    { passive: true }
  );

  // Native <details> toggle does NOT bubble: capture=true persists open state & updates sticky spy
  els.detailPane.addEventListener(
    'toggle',
    (e) => {
      const det = e.target;
      if (det && det.tagName === 'DETAILS') {
        const key = det.getAttribute('data-detail-key');
        if (key) {
          if (det.open) state.openDetailsKeys.add(key);
          else state.openDetailsKeys.delete(key);
        }
        scheduleStickySync();
      }
    },
    true
  );

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      pollScheduler.wakeIfVisible();
      if (!isPaneHidden()) scheduleStickySync();
    });
    if (document.documentElement) ro.observe(document.documentElement);
    ro.observe(els.detailPane);
    ro.observe(els.detailHistory);
  }

  async function executeSessionAction(sessionId, action, confirmDelete = false) {
    const res = await apiFetch('/api/session-action', {
      method: 'POST',
      body: JSON.stringify({ sessionId, action, confirmDelete, conversationId: currentConversationId() }),
    });
    const data = res.ok ? await res.json() : { ok: false, error: `HTTP ${res.status}` };
    if (!data.ok) {
      state.refreshError = data.error || '会话操作失败';
      renderQuota(true);
      return;
    }
    state.menuOpen = false;
    state.pendingConfirm = null;
    if (action === 'remove_local' || action === 'delete_both' || (action === 'archive' && state.modeFilter !== 'archived')) {
      state.selectedRootId = null;
    }
    await pollState(true);
  }

  document.addEventListener('click', (e) => {
    if (state.menuOpen && !e.target.closest('.topic-tools')) {
      state.menuOpen = false;
      renderDetail(true);
    }
  });

  els.detailPane.addEventListener('click', (e) => {
    const edgeBtn = e.target.closest('[data-scroll-edge]');
    if (edgeBtn) {
      const dir = edgeBtn.getAttribute('data-scroll-edge');
      els.detailPane.scrollTo({
        top: dir === 'top' ? 0 : els.detailPane.scrollHeight,
        behavior: 'smooth',
      });
      return;
    }

    const jumpBtn = e.target.closest('[data-jump-id]');
    if (jumpBtn) {
      jumpToDetailAnchor(jumpBtn.getAttribute('data-jump-id'));
      return;
    }

    if (e.target.closest('#btn-topo-toggle')) {
      const cur = state.sessions.find((s) => s.rootSessionId === state.selectedRootId);
      if (cur) {
        state.topologyOverrideByRoot[cur.rootSessionId] = !isTopologyExpanded(cur);
        renderDetail(true);
      }
      return;
    }

    if (e.target.closest('#btn-tech-toggle')) {
      state.techInfoOpen = !state.techInfoOpen;
      state.menuOpen = false;
      renderDetail(true);
      return;
    }
    if (e.target.closest('#btn-menu-toggle')) {
      state.menuOpen = !state.menuOpen;
      renderDetail(true);
      return;
    }
    if (e.target.closest('#btn-cancel-del')) {
      state.pendingConfirm = null;
      renderActionConfirm();
      return;
    }
    if (e.target.closest('#btn-confirm-del')) {
      const pc = state.pendingConfirm;
      if (pc) {
        executeSessionAction(pc.rootSessionId, 'remove_local', false);
      }
      return;
    }

    const actBtn = e.target.closest('[data-session-act]');
    if (actBtn) {
      const act = actBtn.getAttribute('data-session-act');
      const cur = state.sessions.find((s) => s.rootSessionId === state.selectedRootId);
      if (!cur) return;
      state.menuOpen = false;
      if (act === 'ask_remove_local') {
        const { cleanTitle } = parseCleanTitle(cur.title, cur.mode);
        state.pendingConfirm = { rootSessionId: cur.rootSessionId, cleanTitle };
        renderDetail(true);
      } else {
        executeSessionAction(cur.rootSessionId, act, false);
      }
      return;
    }

    const rawCopyBtn = e.target.closest('[data-copy-text]');
    if (rawCopyBtn) {
      const txt = rawCopyBtn.getAttribute('data-copy-text') || '';
      const orig = rawCopyBtn.textContent;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(txt).then(() => {
          rawCopyBtn.textContent = '已复制';
          pollScheduler.scheduleTransient('raw-copy-reset', () => {
            rawCopyBtn.textContent = orig;
          }, 1100);
        });
      }
      return;
    }

    const copyBtn = e.target.closest('.btn-copy');
    if (!copyBtn) return;
    const session = state.sessions.find((s) => s.rootSessionId === state.selectedRootId);
    const tIdx = Number(copyBtn.getAttribute('data-turn-idx'));
    const field = copyBtn.getAttribute('data-field');
    const turn = session && Array.isArray(session.turns) ? session.turns[tIdx] : null;
    const text = turn ? (field === 'prompt' ? turn.prompt : turn.response || turn.error || '') : '';
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => {
        copyBtn.innerHTML = ICONS.check;
        copyBtn.classList.add('copied');
        pollScheduler.scheduleTransient(`turn-copy-${tIdx}-${field}`, () => {
          copyBtn.innerHTML = ICONS.copy;
          copyBtn.classList.remove('copied');
        }, 1200);
      });
    }
  });

  els.modeTabs.addEventListener('click', (e) => {
    const tab = e.target.closest('.filter-tab');
    if (!tab) return;
    state.modeFilter = tab.getAttribute('data-mode') || 'all';
    for (const el of els.modeTabs.querySelectorAll('.filter-tab')) {
      el.classList.toggle('active', el === tab);
    }
    renderList(true);
    renderActiveState(true);
    renderDetail(true);
  });

  els.searchInput.addEventListener('input', () => {
    state.searchQuery = els.searchInput.value.trim();
    renderList(true);
    renderActiveState(true);
    renderDetail(true);
  });

  els.searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      state.searchQuery = '';
      state.searchOpen = false;
      els.searchInput.value = '';
      renderSettings(true);
      renderList(true);
      renderDetail(true);
    }
  });

  els.btnRefresh.addEventListener('click', async () => {
    els.btnRefresh.disabled = true;
    const orig = els.btnRefresh.textContent;
    els.btnRefresh.textContent = '刷新中…';
    try {
      const targetModel =
        state.settings && state.settings.strategy === 'fixed' ? state.settings.fixed_model : '';
      const res = await apiFetch('/api/refresh-quota', {
        method: 'POST',
        body: JSON.stringify(targetModel ? { model: targetModel } : {}),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.ok === false) {
          state.refreshError = String(data.error || '刷新失败');
          state.refreshNotice = '';
        } else {
          state.refreshError = '';
          state.refreshNotice = data.busy || data.throttled ? String(data.notice || '') : '';
        }
        if (data.quota) state.quota = data.quota;
        renderSettings(true);
        renderQuota(true);
        await pollState(false);
      } else {
        state.refreshError = `HTTP ${res.status}`;
        renderQuota(true);
      }
    } catch {
      state.refreshError = '请求异常';
      renderQuota(true);
    } finally {
      els.btnRefresh.disabled = false;
      els.btnRefresh.textContent = orig;
    }
  });

  document.addEventListener('visibilitychange', () => {
    pollScheduler.wakeIfVisible();
  });
  window.addEventListener(
    'resize',
    () => {
      const woke = pollScheduler.wakeIfVisible();
      if (!woke && !isPaneHidden()) scheduleStickySync();
    },
    { passive: true }
  );
  window.addEventListener('focus', () => {
    if (!pollScheduler.wakeIfVisible()) {
      pollScheduler.noteUserInteraction();
    }
  });
  window.addEventListener('pageshow', () => {
    pollScheduler.wakeIfVisible();
  });
  document.addEventListener(
    'pointerdown',
    () => {
      pollScheduler.noteUserInteraction();
    },
    { passive: true }
  );
  document.addEventListener(
    'keydown',
    () => {
      pollScheduler.noteUserInteraction();
    },
    { passive: true }
  );

  void pollScheduler.start();
})();
