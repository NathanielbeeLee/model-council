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
    retry: '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
    play: '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
  };

  function parseSafeHttpUrl(rawTarget) {
    const s = String(rawTarget ?? '').trim();
    if (!/^https?:\/\//i.test(s)) return null;
    try {
      const u = new URL(s);
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return null;
      return u.href;
    } catch {
      return null;
    }
  }

  function parseSafeLocalFileRef(labelText, rawTarget) {
    const t = String(rawTarget ?? '').trim();
    if (!t || /[\u0000-\u001f\s]/.test(t)) return null;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(t) && !/^file:\/\//i.test(t)) {
      return null;
    }
    let clean = t;
    if (/^file:\/\//i.test(clean)) {
      clean = clean.replace(/^file:\/\/(?:localhost)?/i, '');
      if (/^\/[A-Za-z]:\//.test(clean)) clean = clean.slice(1);
      try {
        clean = decodeURIComponent(clean);
      } catch {
        // keep raw path
      }
      if (/[\u0000-\u001f]/.test(clean)) return null;
    }
    let lineSuffix = '';
    const mHash = clean.match(/^(.*?)#L(\d+)(?:-L?(\d+))?$/i);
    if (mHash) {
      clean = mHash[1];
      lineSuffix = mHash[3] ? `:${mHash[2]}-${mHash[3]}` : `:${mHash[2]}`;
    } else {
      const mCol = clean.match(/^(.*?):(\d+)(?::\d+)?$/);
      if (mCol && !/^[A-Za-z]$/.test(mCol[1])) {
        clean = mCol[1];
        lineSuffix = `:${mCol[2]}`;
      }
    }
    const looksLikeFile =
      /^(?:\/|~\/|\.\.?\/|[A-Za-z]:[\\/])/.test(clean) ||
      clean.includes('/') ||
      /\.[A-Za-z0-9]{1,10}$/.test(clean);
    if (!clean || !looksLikeFile) return null;

    const copyText = `${clean}${lineSuffix}`;
    let chipLabel = String(labelText || '').trim() || copyText;
    if (
      lineSuffix &&
      !/:\d+(?:-\d+)?$/.test(chipLabel) &&
      !/#L\d+/i.test(chipLabel)
    ) {
      chipLabel = `${chipLabel}${lineSuffix}`;
    }
    if (chipLabel.length > 52 && (chipLabel.startsWith('/') || /^[A-Za-z]:[\\/]/.test(chipLabel))) {
      const parts = clean.split(/[\\/]/).filter(Boolean);
      const tail = parts.slice(-2).join('/');
      chipLabel = `${tail || clean}${lineSuffix}`;
    }
    return { chipLabel, copyText };
  }

  function tokenizeInlineCode(rawLine, inlineTokens) {
    let s = String(rawLine ?? '').replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = inlineTokens.length;
      inlineTokens.push({
        html: `<code>${esc(code)}</code>`,
        rawText: String(code),
      });
      return `\u0000INLINECODE_${idx}\u0000`;
    });

    s = s.replace(/\[([^\[\]\n]+)\]\(([^()\s]+)\)/g, (fullMatch, rawLabel, rawTarget) => {
      const plainLabel = String(rawLabel).replace(/\u0000INLINECODE_(\d+)\u0000/g, (_, idx) => {
        const entry = inlineTokens[Number(idx)];
        return entry ? entry.rawText : '';
      });
      const httpHref = parseSafeHttpUrl(rawTarget);
      if (httpHref) {
        const labelHtml = formatTokenizedInline(rawLabel, inlineTokens);
        const idx = inlineTokens.length;
        inlineTokens.push({
          html: `<a class="md-link" href="${esc(httpHref)}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`,
          rawText: plainLabel,
        });
        return `\u0000INLINELINK_${idx}\u0000`;
      }
      const fileRef = parseSafeLocalFileRef(plainLabel, rawTarget);
      if (fileRef) {
        const idx = inlineTokens.length;
        inlineTokens.push({
          html: `<button type="button" class="md-file-ref" data-copy-text="${esc(fileRef.copyText)}" title="点击复制：${esc(fileRef.copyText)}"><code>${esc(fileRef.chipLabel)}</code></button>`,
          rawText: fileRef.chipLabel,
        });
        return `\u0000INLINELINK_${idx}\u0000`;
      }
      return fullMatch;
    });

    return s;
  }

  function formatTokenizedInline(tokenized, inlineTokens) {
    let out = esc(tokenized);
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    out = out.replace(
      /(^|[\s([{"'“‘，。；：！？、])\*([^*\s][^*\n]*?)\*(?=$|[\s)\]}"'”’，。；：！？、.,;:!?])/g,
      '$1<em>$2</em>'
    );
    out = out.replace(/\u0000INLINELINK_(\d+)\u0000/g, (_, idx) => {
      const entry = inlineTokens[Number(idx)];
      return entry ? entry.html : '';
    });
    out = out.replace(/\u0000INLINECODE_(\d+)\u0000/g, (_, idx) => {
      const entry = inlineTokens[Number(idx)];
      return entry ? entry.html : '';
    });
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

  function buildCodeBlockHtml(rawInfo, codeBody) {
    const firstToken = String(rawInfo || '').trim().split(/\s+/)[0] || '';
    const cleanLang = firstToken.replace(/[^a-zA-Z0-9_+#.-]/g, '').slice(0, 28);
    const preLangAttr = cleanLang ? ` data-lang="${esc(cleanLang)}"` : '';
    const headLabel = cleanLang ? esc(cleanLang) : 'code';
    return `<div class="code-block"><div class="code-head"><span class="code-lang">${headLabel}</span><button type="button" class="btn-code-copy" title="复制代码" aria-label="复制代码">复制</button></div><pre${preLangAttr}><code data-lang="${esc(cleanLang)}">${esc(String(codeBody || '').replace(/\n$/, ''))}</code></pre></div>`;
  }

  function renderMarkdown(raw) {
    const text = String(raw ?? '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim();
    if (!text) return '<p class="muted">（暂无内容）</p>';

    const codeBlocks = [];
    const inlineCodes = [];
    let withCodeBlocks = text.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push(buildCodeBlockHtml(lang, code));
      return `\u0000CODEBLOCK_${idx}\u0000`;
    });
    // Support unclosed streaming code fence at tail of partialResponse
    withCodeBlocks = withCodeBlocks.replace(/```([^\n`]*)\n([\s\S]*)$/, (_, lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push(buildCodeBlockHtml(lang, code));
      return `\u0000CODEBLOCK_${idx}\u0000`;
    });

    const lines = withCodeBlocks.split('\n');
    const html = [];
    const listStack = [];
    let quoteLines = [];

    function closeListToDepth(targetDepth = 0) {
      while (listStack.length > targetDepth) {
        const top = listStack.pop();
        if (top.liOpen) {
          html.push('</li>');
        }
        html.push(`</${top.tag}>`);
      }
    }

    function openOrAdvanceList(tag, rawIndent, startNum, liHtml, liClass = '') {
      const indent = rawIndent.replace(/\t/g, '  ').length;
      const clsAttr = liClass ? ` class="${liClass}"` : '';
      while (listStack.length > 1 && indent < listStack[listStack.length - 1].indent) {
        const popped = listStack.pop();
        if (popped.liOpen) html.push('</li>');
        html.push(`</${popped.tag}>`);
      }
      if (listStack.length === 0) {
        const openTag = tag === 'ol' && startNum > 1 ? `<ol start="${startNum}">` : `<${tag}>`;
        html.push(openTag);
        listStack.push({ tag, indent, liOpen: true });
        html.push(`<li${clsAttr}>${liHtml}`);
        return;
      }
      const cur = listStack[listStack.length - 1];
      if (indent >= cur.indent + 2 && listStack.length < 2) {
        const openTag = tag === 'ol' && startNum > 1 ? `<ol start="${startNum}">` : `<${tag}>`;
        html.push(openTag);
        listStack.push({ tag, indent, liOpen: true });
        html.push(`<li${clsAttr}>${liHtml}`);
        return;
      }
      if (cur.tag !== tag) {
        closeListToDepth(listStack.length - 1);
        const openTag = tag === 'ol' && startNum > 1 ? `<ol start="${startNum}">` : `<${tag}>`;
        html.push(openTag);
        listStack.push({ tag, indent, liOpen: true });
        html.push(`<li${clsAttr}>${liHtml}`);
        return;
      }
      if (cur.liOpen) {
        html.push('</li>');
      }
      cur.liOpen = true;
      html.push(`<li${clsAttr}>${liHtml}`);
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
        closeListToDepth(0);
        flushQuote();
        html.push(codeBlocks[Number(mCode[1])] || '');
        continue;
      }

      if (!trimmed) {
        closeListToDepth(0);
        flushQuote();
        continue;
      }

      const mQuote = line.match(/^\s*>\s?(.*)$/);
      if (mQuote) {
        closeListToDepth(0);
        quoteLines.push(mQuote[1]);
        continue;
      }
      flushQuote();

      if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
        closeListToDepth(0);
        html.push('<hr>');
        continue;
      }

      if (line.includes('|') && i + 1 < lines.length) {
        const tokHead = tokenizeInlineCode(line, inlineCodes);
        const headCells = splitTableCells(tokHead);
        const aligns = headCells ? parseTableAlignments(lines[i + 1].trimEnd(), headCells.length) : null;
        if (headCells && aligns) {
          closeListToDepth(0);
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
        closeListToDepth(0);
        const lvl = Math.min(4, mHead[1].length);
        const tok = tokenizeInlineCode(mHead[2], inlineCodes);
        html.push(`<h${lvl}>${formatTokenizedInline(tok, inlineCodes)}</h${lvl}>`);
        continue;
      }

      const mOl = line.match(/^(\s*)(\d{1,9})\.\s+(.+)$/);
      if (mOl) {
        const tok = tokenizeInlineCode(mOl[3], inlineCodes);
        openOrAdvanceList('ol', mOl[1], Number(mOl[2]), formatTokenizedInline(tok, inlineCodes));
        continue;
      }

      const mUl = line.match(/^(\s*)[-*+]\s+(.+)$/);
      if (mUl) {
        const mTask = mUl[2].match(/^\[([ xX])\]\s+([\s\S]+)$/);
        if (mTask) {
          const checked = mTask[1].toLowerCase() === 'x';
          const tok = tokenizeInlineCode(mTask[2], inlineCodes);
          const taskHtml = `<span class="md-task-box${checked ? ' checked' : ''}" aria-hidden="true">${checked ? '✓' : ''}</span><span>${formatTokenizedInline(tok, inlineCodes)}</span>`;
          openOrAdvanceList('ul', mUl[1], 1, taskHtml, 'md-task-item');
        } else {
          const tok = tokenizeInlineCode(mUl[2], inlineCodes);
          openOrAdvanceList('ul', mUl[1], 1, formatTokenizedInline(tok, inlineCodes));
        }
        continue;
      }

      closeListToDepth(0);
      const tok = tokenizeInlineCode(line, inlineCodes);
      const probe = tok.trim();
      const isSubhead = trimmed.length <= 96 && /^\*\*[^*\n]+\*\*$/.test(probe);
      const isCodeLine = /^\u0000INLINECODE_\d+\u0000$/.test(probe);
      const pCls = isSubhead ? ' class="md-subhead"' : isCodeLine ? ' class="md-code-line"' : '';
      html.push(`<p${pCls}>${formatTokenizedInline(tok, inlineCodes)}</p>`);
    }
    closeListToDepth(0);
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
        if (typeof entry.onCancel === 'function') {
          try {
            entry.onCancel();
          } catch {
            // ignore cleanup errors
          }
        }
        transientTimers.delete(key);
      }
    }

    function scheduleTransient(key, fn, delayMs, { forcePollOnHide = false, onCancel = null } = {}) {
      if (stoppedForReload) return;
      if (transientTimers.has(key)) {
        clearTimer(transientTimers.get(key).id);
        transientTimers.delete(key);
      }
      if (isHidden()) {
        if (forcePollOnHide) {
          needsForcePoll = true;
        }
        if (typeof onCancel === 'function') {
          try {
            onCancel();
          } catch {
            // ignore
          }
        }
        return;
      }
      const id = setTimer(() => {
        transientTimers.delete(key);
        if (stoppedForReload || isHidden()) {
          if (forcePollOnHide) {
            needsForcePoll = true;
          }
          if (typeof onCancel === 'function') {
            try {
              onCancel();
            } catch {
              // ignore
            }
          }
          return;
        }
        fn();
      }, delayMs);
      transientTimers.set(key, { id, forcePollOnHide, onCancel });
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

  const copyFeedbackState = new WeakMap();
  let nextCopyBtnSeq = 1;

  function triggerCopyFeedback(btn, scheduleFn) {
    if (!btn || typeof btn !== 'object') return;
    let meta = copyFeedbackState.get(btn);
    if (!meta) {
      meta = {
        id: nextCopyBtnSeq++,
        active: false,
        origText: '',
        origHtml: '',
      };
      copyFeedbackState.set(btn, meta);
    }
    const isIconBtn = Boolean(btn.classList && btn.classList.contains('btn-copy-ico'));
    const hasElementChildren = Boolean(btn.children && btn.children.length > 0);
    if (isIconBtn) {
      if (!meta.active) {
        meta.origHtml = btn.innerHTML;
      }
      meta.active = true;
      btn.innerHTML = ICONS.check;
      if (btn.classList) btn.classList.add('copied');
    } else if (hasElementChildren) {
      // Preserve child DOM nodes (e.g. `<code>` inside `.md-file-ref`) without mutating textContent!
      meta.active = true;
      if (btn.classList) btn.classList.add('copied');
      if (typeof btn.setAttribute === 'function') {
        btn.setAttribute('data-copied', ' ✓ 已复制');
      }
    } else {
      if (!meta.active) {
        meta.origText = btn.textContent || '复制';
      }
      meta.active = true;
      btn.textContent = '已复制';
      if (btn.classList) btn.classList.add('copied');
    }

    const reset = () => {
      meta.active = false;
      if (btn.classList) btn.classList.remove('copied');
      if (isIconBtn) {
        btn.innerHTML = meta.origHtml || ICONS.copy;
      } else if (hasElementChildren) {
        if (typeof btn.removeAttribute === 'function') {
          btn.removeAttribute('data-copied');
        }
      } else {
        btn.textContent = meta.origText || '复制';
      }
    };

    if (typeof scheduleFn === 'function') {
      scheduleFn(`copy-fb-${meta.id}`, reset, 1200, { onCancel: reset });
    }
    return reset;
  }

  function getBatchArchivableSessions(sessionsList, selectedRootId = '') {
    if (!Array.isArray(sessionsList)) return [];
    const sel = String(selectedRootId || '');
    return sessionsList.filter((s) => {
      if (!s || !s.rootSessionId) return false;
      const rid = String(s.rootSessionId);
      if (rid === sel || rid.startsWith('live-')) return false;
      if (s.isLive || s.archived || s.hidden || s.isSharedRoot) return false;
      if (s.activeVerdict !== 'agreed' && s.activeVerdict !== 'compromise') return false;
      if (s.status && s.status !== 'ok') return false;
      if (s.lastExecStatus && s.lastExecStatus !== 'ok') return false;
      return true;
    });
  }

  function isQueueTimeoutTurn(t) {
    if (!t || String(t.status || '') !== 'timeout') return false;
    if (String(t.reason || '') === 'queue_timeout') return true;
    return /account concurrency|queue[\s_]+(?:wait\s+)?timeout/i.test(String(t.error || ''));
  }

  function describeUnstartedTurnLabel(t) {
    const st = String((t && t.status) || '');
    if (st === 'quota_exhausted') {
      return { full: '额度拦截', short: '拦截', brief: '派发前额度拦截' };
    }
    if (st === 'timeout') {
      if (isQueueTimeoutTurn(t)) {
        return { full: '排队超时', short: '超时', brief: '排队等待超时' };
      }
      return { full: '启动超时', short: '超时', brief: '派发前连接超时' };
    }
    return { full: '启动失败', short: '未启', brief: '派发前启动失败' };
  }

  function buildSessionMarkdownBrief(session) {
    if (!session) return '';
    const { cleanTitle, category } = parseCleanTitle(session.title, session.mode);
    const dialogueTurns = (session.turns || []).filter((t) => !t.isConclude && t.mode !== 'conclude');
    const latestTurn = dialogueTurns[dialogueTurns.length - 1] || null;
    const caller = callerLabel(latestTurn ? latestTurn.callerModel : session.callerModel);
    const callerEff = caller === '主模型' ? '' : (latestTurn ? latestTurn.callerEffort : session.callerEffort) || '';
    const gpt = (latestTurn && latestTurn.model) || session.model || 'GPT Codex';
    const gptEff = (latestTurn && latestTurn.effort) || session.effort || '';
    const rounds = typeof session.dialogueRounds === 'number' ? session.dialogueRounds : dialogueTurns.length;
    const verdictLabel =
      session.activeVerdict === 'agreed'
        ? '已达成共识'
        : session.activeVerdict === 'compromise'
          ? '折中共识'
          : session.activeVerdict === 'pending_user'
            ? '待用户拍板'
            : session.isLive
              ? '进行中'
              : '未落槌';

    const lines = [
      `# ${cleanTitle}`,
      '',
      `- **议题类型**：${category}${session.workspaceName ? ` · 工作区 \`${session.workspaceName}\`` : ''}`,
      `- **参与模型**：${formatModelWithEffort(caller, callerEff)} ⇄ ${formatModelWithEffort(gpt, gptEff)}`,
      `- **交锋轮次**：${rounds} 轮 · **状态**：${verdictLabel}`,
    ];

    if (session.activeConclusion && session.activeConclusion.text) {
      lines.push('', '## 议会共识结论', '', String(session.activeConclusion.text).trim());
    }

    for (const t of dialogueTurns) {
      const rHead = t.roundNumber ? `第 ${t.roundNumber} 轮` : describeUnstartedTurnLabel(t).brief;
      const phasePart = t.phase ? ` · ${t.phase}` : '';
      const stPart = t.status && t.status !== 'ok' && !t.isLive ? ` (${t.status})` : '';
      lines.push('', `## ${rHead}${phasePart}${stPart}`);
      const cName = callerLabel(t.callerModel);
      const gName = t.model || session.model || 'GPT Codex';
      if (t.prompt) {
        lines.push('', `### ${formatModelWithEffort(cName, cName === '主模型' ? '' : t.callerEffort)}`, '', String(t.prompt).trim());
      }
      if (t.response) {
        lines.push('', `### ${formatModelWithEffort(gName, t.effort)}`, '', String(t.response).trim());
      } else if (t.error) {
        lines.push('', `> 中断原因：\`${String(t.error).trim()}\``);
      }
    }
    return lines.join('\n').trim() + '\n';
  }

  function isQuotaValidForAuth(quotaObj, authSig) {
    if (!quotaObj || typeof quotaObj !== 'object') return false;
    const sig = String(authSig || '').trim();
    if (sig && sig !== 'missing') {
      return Boolean(quotaObj.auth_sig) && String(quotaObj.auth_sig) === sig;
    }
    return !quotaObj.auth_sig;
  }

  function createQuotaAutoRefreshController(deps = {}) {
    const isHidden = typeof deps.isHidden === 'function' ? deps.isHidden : () => false;
    const getAuthSig = typeof deps.getAuthSig === 'function' ? deps.getAuthSig : () => '';
    const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    const requestRefresh = deps.requestRefresh;
    const onApplied = typeof deps.onApplied === 'function' ? deps.onApplied : () => {};
    const BUSY_COOLDOWN_MS = deps.busyCooldownMs ?? 3500;
    const ERROR_COOLDOWN_MS = deps.errorCooldownMs ?? 15000;

    let inFlightSig = '';
    let reqGen = 0;
    let lastSyncedSig = '';
    const cooldownUntilBySig = new Map();

    async function maybeRefresh({ authSig, quotaStale, targetModel = '' } = {}) {
      if (isHidden()) return false;
      const sig = String(authSig || '').trim();
      if (!quotaStale || !sig || sig === 'missing') return false;
      if (inFlightSig === sig) return false;
      const until = cooldownUntilBySig.get(sig) || 0;
      if (now() < until) return false;

      inFlightSig = sig;
      const myGen = ++reqGen;
      try {
        const data = await requestRefresh(targetModel);
        const curSig = String(getAuthSig() || sig).trim();
        // R08: Drop out-of-order response or response sampled under an older auth.json signature!
        if (myGen !== reqGen || curSig !== sig) {
          return false;
        }
        if (data && data.authSig && String(data.authSig) !== curSig) {
          return false;
        }
        const safeData =
          data && data.quota && !isQuotaValidForAuth(data.quota, curSig)
            ? { ...data, quota: null }
            : data;
        if (safeData && safeData.busy) {
          cooldownUntilBySig.set(sig, now() + BUSY_COOLDOWN_MS);
          onApplied(safeData, { status: 'busy', authSig: sig });
          return true;
        }
        if (!safeData || safeData.ok === false || !safeData.quota) {
          cooldownUntilBySig.set(sig, now() + ERROR_COOLDOWN_MS);
          onApplied(safeData || { ok: false }, { status: 'error', authSig: sig });
          return false;
        }
        cooldownUntilBySig.delete(sig);
        lastSyncedSig = sig;
        onApplied(safeData, { status: 'ok', authSig: sig });
        return true;
      } catch {
        if (myGen === reqGen) {
          cooldownUntilBySig.set(sig, now() + ERROR_COOLDOWN_MS);
        }
        return false;
      } finally {
        if (inFlightSig === sig) {
          inFlightSig = '';
        }
      }
    }

    function bumpGeneration() {
      reqGen += 1;
      inFlightSig = '';
      return reqGen;
    }

    function getDebugSnapshot() {
      return {
        inFlightSig,
        reqGen,
        lastSyncedSig,
        cooldowns: Object.fromEntries(cooldownUntilBySig.entries()),
      };
    }

    return {
      maybeRefresh,
      bumpGeneration,
      getDebugSnapshot,
    };
  }

  globalThis.__councilPromptPreview = extractPromptIntentPreview;
  globalThis.__councilSplitVerdict = splitVerdictLeadAndRest;
  globalThis.__councilFmtCompactAge = fmtCompactAge;
  globalThis.__councilRefreshCompactAgeNodes = refreshCompactAgeNodes;
  globalThis.__councilCreatePollScheduler = createBoardPollScheduler;
  globalThis.__councilTriggerCopyFeedback = triggerCopyFeedback;
  globalThis.__councilGetBatchArchivableSessions = getBatchArchivableSessions;
  globalThis.__councilBuildMarkdownBrief = buildSessionMarkdownBrief;
  globalThis.__councilCreateQuotaAutoRefreshController = createQuotaAutoRefreshController;

  globalThis.__codexRenderMarkdown = renderMarkdown;
  globalThis.__codexParseCleanTitle = parseCleanTitle;
  globalThis.__codexFormatModelWithEffort = formatModelWithEffort;
  globalThis.__councilStripLeadPrefix = stripLeadVerdictPrefix;
  if (typeof document === 'undefined') {
    return;
  }

  function parseCssLuminance(bg) {
    const s = String(bg || '').trim();
    const mRgb = s.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?/i);
    if (mRgb) {
      const alpha = mRgb[4] !== undefined ? Number(mRgb[4]) : 1;
      if (alpha === 0) return null;
      return (0.299 * Number(mRgb[1]) + 0.587 * Number(mRgb[2]) + 0.114 * Number(mRgb[3])) / 255;
    }
    const mSrgb = s.match(/color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?/i);
    if (mSrgb) {
      const alpha = mSrgb[4] !== undefined ? Number(mSrgb[4]) : 1;
      if (alpha === 0) return null;
      return 0.299 * Number(mSrgb[1]) + 0.587 * Number(mSrgb[2]) + 0.114 * Number(mSrgb[3]);
    }
    return null;
  }

  function syncHostTheme() {
    const params = new URLSearchParams(window.location.search);
    const forced = params.get('theme');
    if (forced === 'dark' || forced === 'light') {
      document.documentElement.setAttribute('data-theme', forced);
      return;
    }
    const bg = getComputedStyle(document.body).backgroundColor || '';
    const lum = parseCssLuminance(bg);
    const nextTheme =
      lum !== null
        ? lum < 0.45
          ? 'dark'
          : 'light'
        : window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light';
    if (document.documentElement.getAttribute('data-theme') !== nextTheme) {
      document.documentElement.setAttribute('data-theme', nextTheme);
    }
  }
  syncHostTheme();

  let themeSyncRaf = false;
  function scheduleHostThemeSync() {
    if (themeSyncRaf) return;
    themeSyncRaf = true;
    window.requestAnimationFrame(() => {
      themeSyncRaf = false;
      syncHostTheme();
    });
  }
  if (typeof MutationObserver !== 'undefined' && document.documentElement) {
    const themeObs = new MutationObserver(() => scheduleHostThemeSync());
    themeObs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'class'],
    });
  }
  if (window.matchMedia) {
    const darkMq = window.matchMedia('(prefers-color-scheme: dark)');
    if (typeof darkMq.addEventListener === 'function') {
      darkMq.addEventListener('change', () => scheduleHostThemeSync());
    }
  }

  function preferredScrollBehavior() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ? 'auto'
      : 'smooth';
  }

  const UI_VERSION = '4.7.1';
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
    convEpoch: 0,
    etag: '',
    authSig: '',
    quotaStale: false,
    authSwitched: false,
    cliPrefix: '',
    quota: null,
    settings: {
      strategy: 'auto',
      fixed_model: '',
      secondary_model: '',
      default_effort: '',
      auto_sync_lifecycle: true,
      default_account_concurrency: 1,
      account_concurrency: {},
    },
    concurrency: null,
    activeTurn: null,
    retryStatus: null,
    retrySubmittingDispatchId: '',
    queueActionSubmittingId: '',
    queueActionAccountFp: '',
    queueActionToken: 0,
    seenRetryOutcomeId: '',
    searchOpen: false,
    quotaDrawerOpen: false,
    dismissedQuotaAlertKey: '',
    settingsDrawerOpen: false,
    sidebarCollapsed: false,
    topologyOverrideByRoot: {},
    openDetailsKeys: new Set(),
    techInfoOpen: false,
    menuOpen: false,
    pendingConfirm: null,
    pendingRetryConfirm: null,
    opToastText: '',
    opToastKind: 'ok',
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
    concSig: '',
    activeSig: '',
    listSig: '',
    detailSig: '',
    stickySpeakerSig: '',
  };

  const els = {
    shell: document.getElementById('shell'),
    statusDot: document.getElementById('status-dot'),
    concBadge: document.getElementById('conc-badge'),
    concDot: document.getElementById('conc-dot'),
    concText: document.getElementById('conc-text'),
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
    selDefaultConc: document.getElementById('sel-default-conc'),
    fieldAcctConc: document.getElementById('field-acct-conc'),
    lblAcctConc: document.getElementById('lbl-acct-conc'),
    selAcctConc: document.getElementById('sel-acct-conc'),
    concSummaryLine: document.getElementById('conc-summary-line'),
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
    opToast: document.getElementById('op-toast'),
    btnRefresh: document.getElementById('btn-refresh'),
    btnSidebarToggle: document.getElementById('btn-sidebar-toggle'),
    cntAll: document.getElementById('cnt-all'),
    cntDiscuss: document.getElementById('cnt-discuss'),
    cntRun: document.getElementById('cnt-run'),
    cntReview: document.getElementById('cnt-review'),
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

  function getSupportedExtraEfforts() {
    const qModels =
      state.quota && Array.isArray(state.quota.available_models) ? state.quota.available_models : [];
    const extras = new Set();
    for (const m of qModels) {
      if (m && Array.isArray(m.efforts)) {
        for (const e of m.efforts) {
          if (e === 'max' || e === 'ultra') extras.add(e);
        }
      }
    }
    if (state.settings && (state.settings.default_effort === 'max' || state.settings.default_effort === 'ultra')) {
      extras.add(state.settings.default_effort);
    }
    return extras;
  }

  function showOpToast(text, kind = 'ok', autoClearMs = 3800) {
    state.opToastText = String(text || '').trim();
    state.opToastKind = kind;
    if (!els.opToast) return;
    if (!state.opToastText) {
      els.opToast.className = 'op-toast hidden';
      els.opToast.innerHTML = '';
      return;
    }
    const cls = kind === 'error' ? 'op-toast is-error' : kind === 'warn' ? 'op-toast is-warn' : 'op-toast';
    els.opToast.className = cls;
    els.opToast.innerHTML = `<span>${esc(state.opToastText)}</span><button type="button" class="op-toast-close" id="btn-toast-close" aria-label="关闭提示">×</button>`;
    if (autoClearMs > 0) {
      pollScheduler.scheduleTransient('op-toast-clear', () => {
        showOpToast('', 'ok', 0);
      }, autoClearMs);
    }
  }

  function getCurrentAccountContextForSettings() {
    const c = state.concurrency || null;
    const q = state.quota || null;
    const act = state.activeTurn || null;
    const fp = String(
      (c && c.currentAccountFp) ||
        (q && q.account_fp) ||
        (act && (act.queueAccountFp || act.accountFp)) ||
        ''
    ).trim();
    const label = String(
      (c && c.currentAccountLabel) ||
        (q && (q.account_label || q.account_email)) ||
        (act && (act.queueAccountLabel || act.accountLabel)) ||
        (fp ? `#${fp}` : '')
    ).trim();
    return { fp, label };
  }

  function renderConcurrency(force = false) {
    const c = state.concurrency || null;
    const cfg = state.settings || {};
    const sig = JSON.stringify([c, cfg.default_account_concurrency, cfg.account_concurrency, state.settingsDrawerOpen]);
    if (!force && sig === state.concSig) return;
    state.concSig = sig;

    const totalRunning = c ? Number(c.totalRunning || 0) : 0;
    const totalQueued = c ? Number(c.totalQueued || 0) : 0;
    const curFp = c ? String(c.currentAccountFp || '') : '';
    const curLbl = c ? String(c.currentAccountLabel || '') : '';
    const curRun = c ? Number(c.currentAccountRunning || 0) : 0;
    const curQueued = c ? Number(c.currentAccountQueued || 0) : 0;
    const defLim = Number(cfg.default_account_concurrency || 1) || 1;
    const curLim = c ? Number(c.currentAccountLimit || defLim) : defLim;

    if (els.concBadge && els.concText && els.concDot) {
      const showPill = totalRunning > 0 || totalQueued > 0;
      els.concBadge.classList.toggle('hidden', !showPill);
      if (showPill) {
        const isQueued = totalQueued > 0;
        els.concBadge.classList.toggle('is-queued', isQueued);
        els.concBadge.classList.toggle('active', state.settingsDrawerOpen);
        els.concDot.className = isQueued ? 'conc-dot queued' : 'conc-dot';
        let label = '';
        if (curFp) {
          if (curQueued > 0) {
            label = `并发 ${curRun}/${curLim} · 排队 ${curQueued}`;
          } else if (totalRunning > curRun) {
            label = `运行 ${curRun}/${curLim} · 全机 ${totalRunning}`;
          } else if (totalQueued > 0) {
            label = `运行 ${totalRunning} · 排队 ${totalQueued}`;
          } else {
            label = `运行 ${curRun}/${curLim}`;
          }
        } else {
          label = totalQueued > 0 ? `运行 ${totalRunning} · 排队 ${totalQueued}` : `运行 ${totalRunning}`;
        }
        els.concText.textContent = label;
        const tipLines = [];
        if (curFp) {
          tipLines.push(
            `当前账号 ${curLbl || `#${curFp}`}：运行 ${curRun}/${curLim}${curQueued > 0 ? `，排队 ${curQueued}` : ''}`
          );
        }
        tipLines.push(`全机运行中 GPT 会话：${totalRunning}${totalQueued > 0 ? `（排队 ${totalQueued}）` : ''}`);
        if (c && Array.isArray(c.byAccount) && c.byAccount.length > 1) {
          for (const item of c.byAccount) {
            tipLines.push(
              `· ${item.accountLabel || `#${item.accountFp || 'unknown'}`}：${item.running}/${item.limit}${item.queued > 0 ? `（排队 ${item.queued}）` : ''}`
            );
          }
        }
        tipLines.push('点击配置默认及分账号并发上限');
        els.concBadge.title = tipLines.join('\n');
      }
    }

    if (els.concSummaryLine) {
      if (totalRunning === 0 && totalQueued === 0) {
        const curNote = curFp ? ` · 当前账号上限 ${curLim}` : ` · 默认上限 ${defLim}`;
        els.concSummaryLine.textContent = `当前全机运行 0 个 GPT 会话${curNote}（不同账号彼此独立，互不阻塞）`;
      } else {
        const parts = [`全机运行 ${totalRunning} 个 GPT 会话`];
        if (totalQueued > 0) parts.push(`排队 ${totalQueued} 个`);
        if (c && Array.isArray(c.byAccount) && c.byAccount.length > 0) {
          const acctBits = c.byAccount.slice(0, 3).map((item) => {
            const name = String(item.accountLabel || `#${item.accountFp || 'acct'}`);
            const shortName = name.length > 20 ? `${name.slice(0, 19)}…` : name;
            return `${shortName} ${item.running}/${item.limit}${item.queued > 0 ? `(+${item.queued}排队)` : ''}`;
          });
          parts.push(acctBits.join(' · '));
        }
        els.concSummaryLine.textContent = parts.join(' · ');
      }
    }
  }

  function renderSettings(force = false) {
    const cfg = state.settings || {};
    const avail = getAvailableModelOptions();
    const extraEfforts = Array.from(getSupportedExtraEfforts());
    const acctCtx = getCurrentAccountContextForSettings();
    const sig = JSON.stringify([
      cfg,
      state.settingsDrawerOpen,
      state.searchOpen,
      avail.map((m) => m.id),
      extraEfforts,
      acctCtx.fp,
      acctCtx.label,
    ]);
    if (!force && sig === state.settingsSig) return;
    state.settingsSig = sig;

    const showSearch = Boolean(state.searchOpen || state.searchQuery);
    els.searchDrawer.classList.toggle('hidden', !showSearch);
    els.btnSearchToggle.classList.toggle('active', showSearch);
    els.btnSearchToggle.setAttribute('aria-expanded', String(showSearch));

    const strat = cfg.strategy || 'auto';
    const defConc = Number(cfg.default_account_concurrency || 1) || 1;
    const acctOverrides =
      cfg.account_concurrency && typeof cfg.account_concurrency === 'object' ? cfg.account_concurrency : {};
    const hasCustomSettings =
      strat !== 'auto' || defConc !== 1 || Object.keys(acctOverrides).length > 0;
    els.strategyDot.classList.toggle('hidden', !hasCustomSettings);
    els.btnSettingsToggle.classList.toggle('active', state.settingsDrawerOpen);
    els.btnSettingsToggle.setAttribute('aria-expanded', String(state.settingsDrawerOpen));
    els.settingsDrawer.classList.toggle('hidden', !state.settingsDrawerOpen);

    els.selStrategy.value = strat;
    for (const extra of ['max', 'ultra']) {
      const existingOpt = els.selDefaultEffort.querySelector(`option[value="${extra}"]`);
      if (extraEfforts.includes(extra) && !existingOpt) {
        const opt = document.createElement('option');
        opt.value = extra;
        opt.textContent = extra === 'ultra' ? 'ultra（旗舰极境）' : 'max（超深推演）';
        els.selDefaultEffort.appendChild(opt);
      } else if (!extraEfforts.includes(extra) && existingOpt) {
        existingOpt.remove();
      }
    }
    els.selDefaultEffort.value = cfg.default_effort || 'auto';
    if (els.selDefaultConc) {
      els.selDefaultConc.value = String(defConc);
    }
    if (els.fieldAcctConc && els.selAcctConc) {
      if (acctCtx.fp) {
        els.fieldAcctConc.classList.remove('hidden');
        if (els.lblAcctConc) {
          const shortLbl = acctCtx.label.length > 22 ? `${acctCtx.label.slice(0, 21)}…` : acctCtx.label;
          els.lblAcctConc.textContent = `当前账号并发（${shortLbl}）`;
          els.lblAcctConc.title = `仅针对 ${acctCtx.label} 单独生效，可覆盖默认并发上限`;
        }
        const defOpt = els.selAcctConc.querySelector('option[value="0"]');
        if (defOpt) {
          defOpt.textContent = `跟随默认（${defConc} 个）`;
        }
        const ovVal = Object.prototype.hasOwnProperty.call(acctOverrides, acctCtx.fp)
          ? Number(acctOverrides[acctCtx.fp] || 0)
          : 0;
        els.selAcctConc.value = String(ovVal >= 1 && ovVal <= 6 ? ovVal : 0);
      } else {
        els.fieldAcctConc.classList.add('hidden');
      }
    }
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
    renderConcurrency(force);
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
      void pollState(true);
    } catch {
      els.settingsSaveStatus.textContent = '请求异常';
      els.settingsSaveStatus.className = 'save-hint err-text';
    }
  }

  function computeQuotaAlertKey(q) {
    if (!q) {
      return state.refreshError ? `noq:${state.refreshError}` : '';
    }
    const exhausted = Boolean(q.exhausted);
    const pPct = typeof q.primary_used_percent === 'number' ? q.primary_used_percent : null;
    const sPct = typeof q.secondary_used_percent === 'number' ? q.secondary_used_percent : null;
    const highWarn = (pPct !== null && pPct >= 90) || (sPct !== null && sPct >= 95);
    if (!exhausted && !state.refreshError && !highWarn) return '';
    return `${q.account_fp || ''}:${q.bucket_id || ''}:${exhausted ? 'ex' : 'warn'}:${state.refreshError || ''}`;
  }

  function formatQuotaResetDisplay(q) {
    const stripTz = (s) => String(s || '').replace(/\s+[+-]\d{4}$/, '').trim();
    const pPct = typeof q.primary_used_percent === 'number' ? q.primary_used_percent : null;
    const sPct = typeof q.secondary_used_percent === 'number' ? q.secondary_used_percent : null;
    const pEx = pPct !== null && pPct >= 100;
    const sEx = sPct !== null && sPct >= 100;
    const pLocal = stripTz(q.primary_resets_local);
    const sLocal = stripTz(q.secondary_resets_local);
    const nextLocal = stripTz(q.next_reset_local);

    if (pEx && sEx) {
      const pEpoch = Number(q.primary_resets_at || 0);
      const sEpoch = Number(q.secondary_resets_at || 0);
      const laterLocal = sEpoch >= pEpoch ? (sLocal || pLocal) : (pLocal || sLocal);
      return laterLocal && laterLocal !== 'unknown' ? `恢复可用时间 ${laterLocal}` : '';
    }
    if (sEx && !pEx) {
      const winName = fmtWindowTitle(q.secondary_window_mins, '7d 周额度');
      const target = sLocal && sLocal !== 'unknown' ? sLocal : nextLocal;
      return target && target !== 'unknown' ? `${winName}重置 ${target}` : '';
    }
    if (pEx) {
      const winName = fmtWindowTitle(q.primary_window_mins, '5h 额度');
      const target = pLocal && pLocal !== 'unknown' ? pLocal : nextLocal;
      return target && target !== 'unknown' ? `${winName}重置 ${target}` : '';
    }
    const defReset = pLocal && pLocal !== 'unknown' ? pLocal : nextLocal;
    return defReset && defReset !== 'unknown' ? `下次重置 ${defReset}` : '';
  }

  function renderQuota(force = false) {
    const q = selectQuotaBucketForDisplay(state.quota);
    const isRunning = Boolean(state.activeTurn);
    const alertKey = computeQuotaAlertKey(q);
    if (!alertKey && state.dismissedQuotaAlertKey) {
      state.dismissedQuotaAlertKey = '';
    }
    const sig = JSON.stringify([
      q ? q.checked_at : 0,
      q ? q.account_fp : '',
      q ? q.bucket_id : '',
      q ? q.direct_clean : null,
      q ? q.primary_used_percent : null,
      q ? q.secondary_used_percent : null,
      state.authSwitched,
      state.quotaStale,
      state.refreshError,
      state.refreshNotice,
      state.quotaDrawerOpen,
      state.dismissedQuotaAlertKey,
      isRunning,
    ]);
    if (!force && sig === state.quotaSig) return;
    state.quotaSig = sig;

    if (!q) {
      const showNoQ = Boolean(
        state.quotaDrawerOpen || (alertKey && state.dismissedQuotaAlertKey !== alertKey)
      );
      els.acctToggle.classList.toggle('active', showNoQ);
      els.acctToggle.setAttribute('aria-expanded', String(showNoQ));
      els.statusDot.className = isRunning || state.authSwitched ? 'conn-dot running' : 'conn-dot';
      els.directBadge.className = 'direct-tag';
      els.directBadge.textContent = state.authSwitched ? '同步中' : '待检测';
      els.acctShort.textContent = state.authSwitched ? '账号已切换，同步中…' : '账号额度';
      els.miniPct.textContent = '--%';
      setBar(els.miniFill, null, null);
      setBar(els.q5Fill, els.q5Val, null);
      setBar(els.q7Fill, els.q7Val, null);
      els.acctFull.textContent = state.authSwitched ? '检测到 Codex 账号已切换' : '尚未读取账号额度';
      els.resetLabel.textContent =
        state.refreshError ||
        state.refreshNotice ||
        (state.authSwitched ? '正在自动拉取新账号实时额度…' : '点击刷新读取实时官方额度');
      els.resetLabel.className = state.refreshError ? 'pop-sub err-text' : 'pop-sub';
      els.quotaDrawer.classList.toggle('hidden', !showNoQ);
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

    if (state.refreshError) {
      els.resetLabel.textContent = `提示: ${state.refreshError.slice(0, 140)}`;
      els.resetLabel.className = 'pop-sub err-text';
    } else if (state.refreshNotice) {
      els.resetLabel.textContent = state.refreshNotice;
      els.resetLabel.className = 'pop-sub warn-text';
    } else {
      els.resetLabel.textContent = formatQuotaResetDisplay(q);
      els.resetLabel.className = 'pop-sub';
    }

    setBar(els.q5Fill, els.q5Val, q.primary_used_percent);
    setBar(els.q7Fill, els.q7Val, q.secondary_used_percent);

    const autoAlert = Boolean(alertKey && state.dismissedQuotaAlertKey !== alertKey);
    const shouldShowDrawer = Boolean(state.quotaDrawerOpen || autoAlert);
    els.acctToggle.classList.toggle('active', shouldShowDrawer);
    els.quotaDrawer.classList.toggle('hidden', !shouldShowDrawer);
    els.acctToggle.setAttribute('aria-expanded', String(shouldShowDrawer));
  }

  function matchesMode(session, filter) {
    if (filter === 'archived') return Boolean(session.archived);
    if (session.archived) return false;
    if (filter === 'all') return true;
    if (Array.isArray(session.modesPresent) && session.modesPresent.length > 0) {
      return session.modesPresent.includes(filter);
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

  function getQueuedTurnControlState(turnLike) {
    const maxLim = (state.concurrency && state.concurrency.maxLimit) || 6;
    const qFp = String((turnLike && (turnLike.queueAccountFp || turnLike.accountFp)) || '').trim();
    const byAcct =
      state.concurrency && Array.isArray(state.concurrency.byAccount)
        ? state.concurrency.byAccount.find((a) => a && a.accountFp === qFp)
        : null;
    const runningOnAcct = Math.max(
      Number((turnLike && turnLike.queueActiveCount) || 0),
      byAcct ? Number(byAcct.running || 0) : 0
    );
    const queueLim = Number((turnLike && turnLike.queueLimit) || (byAcct && byAcct.limit) || 0);
    const queueProto = Number((turnLike && turnLike.queueProtocol) || 1);
    const isLegacyProto = queueProto < 2;
    const atPhysicalCeiling = runningOnAcct >= maxLim;
    const atLimitCeiling = queueLim >= maxLim;
    return {
      maxLim,
      qFp,
      runningOnAcct,
      queueLim,
      queueProto,
      isLegacyProto,
      atPhysicalCeiling,
      atLimitCeiling,
    };
  }

  function renderActiveState(force = false) {
    const act = state.activeTurn;
    const actQCtl = act ? getQueuedTurnControlState(act) : null;
    const viewingLive =
      act &&
      state.sessions.some(
        (s) => s.liveDispatchId === act.dispatchId && s.rootSessionId === state.selectedRootId
      );
    const sig = act
      ? `${act.dispatchId}|${act.state}|${act.queueProtocol || 1}|${act.queueAccountFp || ''}|${act.activity}|${act.waitingLong}|${viewingLive}|${act.model}|${act.queueActiveCount || 0}/${act.queueLimit || 0}|${(actQCtl && actQCtl.runningOnAcct) || 0}|${state.queueActionSubmittingId}`
      : 'idle';
    if (!force && sig === state.activeSig) return;
    state.activeSig = sig;

    if (!act) {
      els.activeBanner.classList.add('hidden');
      els.activeBanner.classList.remove('is-queued');
      els.activeBanner.innerHTML = '';
      return;
    }

    const { cleanTitle } = parseCleanTitle(act.title, act.mode);
    const isQueued = act.state === 'queued';
    const isSubmitting = Boolean(state.queueActionSubmittingId && state.queueActionSubmittingId === act.dispatchId);
    const waitHint = !isQueued && act.waitingLong ? '（等待响应…）' : '';
    const jumpHint = viewingLive ? '' : ' · 查看';
    const timerStart = isQueued ? act.queuedAt || act.startedAt : act.startedAt;
    let queueBtnsHtml = '';
    if (isQueued && actQCtl) {
      const btnDisabled = isSubmitting || actQCtl.atPhysicalCeiling || actQCtl.isLegacyProto;
      const bumpLabel = isSubmitting
        ? '启动中…'
        : actQCtl.isLegacyProto
          ? '旧版等待中'
          : actQCtl.atPhysicalCeiling
            ? `已达上限 ${actQCtl.maxLim}/${actQCtl.maxLim}`
            : actQCtl.atLimitCeiling
              ? '立即开始(插队)'
              : '立即开始(+1)';
      const bumpTitle = actQCtl.isLegacyProto
        ? '旧版调度进程排队中，将自动等待空槽位'
        : actQCtl.atPhysicalCeiling
          ? `该账号已达物理并发上限（${actQCtl.maxLim}/${actQCtl.maxLim}），请等待任一会话结束`
          : '将该账号并发上限 +1 并立即启动';
      const bypassTitle = actQCtl.isLegacyProto
        ? '旧版调度进程暂不支持远程排队控制'
        : actQCtl.atPhysicalCeiling
          ? `该账号已达物理并发上限（${actQCtl.maxLim}/${actQCtl.maxLim}），无法继续插队`
          : '不改账号上限，仅本次临时插队启动';
      queueBtnsHtml = `
        <button type="button" class="btn-queue-inline" data-queue-act="bump_and_start" data-dispatch-id="${esc(act.dispatchId)}" data-queue-acct-fp="${esc(actQCtl.qFp)}" title="${esc(bumpTitle)}"${btnDisabled ? ' disabled' : ''}>${esc(bumpLabel)}</button>
        <button type="button" class="btn-queue-inline-ghost" data-queue-act="bypass_once" data-dispatch-id="${esc(act.dispatchId)}" data-queue-acct-fp="${esc(actQCtl.qFp)}" title="${esc(bypassTitle)}"${btnDisabled ? ' disabled' : ''}>插队</button>
      `;
    }

    els.activeBanner.classList.remove('hidden');
    els.activeBanner.classList.toggle('is-queued', isQueued);
    els.activeBanner.innerHTML = `
      <div class="active-strip-left">
        <span class="live-pulse${isQueued ? ' queued' : ''}"></span>
        <span class="active-strip-text"><strong>${esc(isQueued ? '排队中' : act.phase)}</strong> · ${esc(cleanTitle)} — ${esc(act.activity)}${esc(waitHint)}${jumpHint}</span>
      </div>
      <div class="active-strip-right">
        <span class="num" data-live-started="${esc(timerStart)}">${esc(fmtElapsed(timerStart))}</span>
        ${queueBtnsHtml}
        <button type="button" class="btn-abort" id="btn-cancel-active" data-dispatch-id="${esc(act.dispatchId)}" title="安全中断当前等待并释放调度锁">终止</button>
      </div>
    `;
  }

  function describeSessionDotState(s) {
    if (s.isLive) {
      if (s.liveState === 'queued') {
        return { cls: 'warn', label: '排队中' };
      }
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

  function resetFilters() {
    state.modeFilter = 'all';
    state.searchQuery = '';
    state.searchOpen = false;
    if (els.searchInput) els.searchInput.value = '';
    if (els.modeTabs) {
      for (const el of els.modeTabs.querySelectorAll('.filter-tab')) {
        el.classList.toggle('active', (el.getAttribute('data-mode') || 'all') === 'all');
      }
    }
    renderSettings(true);
    renderList(true);
    renderActiveState(true);
    renderDetail(true);
  }

  function renderList(force = false) {
    const activeCount = state.sessions.filter((s) => !s.archived).length;
    const archivedCount = state.sessions.filter((s) => s.archived).length;
    const discussCount = state.sessions.filter((s) => matchesMode(s, 'discuss')).length;
    const runCount = state.sessions.filter((s) => matchesMode(s, 'run')).length;
    const reviewCount = state.sessions.filter((s) => matchesMode(s, 'review')).length;

    els.cntAll.textContent = String(activeCount);
    if (els.cntDiscuss) els.cntDiscuss.textContent = discussCount > 0 ? String(discussCount) : '';
    if (els.cntRun) els.cntRun.textContent = runCount > 0 ? String(runCount) : '';
    if (els.cntReview) els.cntReview.textContent = reviewCount > 0 ? String(reviewCount) : '';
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

    const hasFilter = state.modeFilter !== 'all' || Boolean(state.searchQuery);
    const sig = JSON.stringify([
      state.selectedRootId,
      state.modeFilter,
      state.searchQuery,
      list.map((s) => [
        s.rootSessionId,
        s.updatedAt,
        s.turns.length,
        s.dialogueRounds,
        s.isLive,
        s.liveState,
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
      const resetBtn = hasFilter && state.sessions.length > 0
        ? '<button type="button" class="btn-quiet" data-reset-filter="1" style="margin-top:8px">重置筛选</button>'
        : '';
      els.sessionList.innerHTML = `<div class="empty-state" style="padding:26px 8px"><p class="empty-sub">无匹配议题</p>${resetBtn}</div>`;
      return;
    }

    els.sessionList.innerHTML = list
      .map((s) => {
        const active = s.rootSessionId === state.selectedRootId ? 'active' : '';
        const { cleanTitle } = parseCleanTitle(s.title, s.mode);
        const rounds = typeof s.dialogueRounds === 'number' ? s.dialogueRounds : s.turns.length;
        const roundText =
          rounds > 0
            ? `${rounds} 轮`
            : s.isLive
              ? s.liveState === 'queued'
                ? '排队中'
                : '准备中'
              : '未启动';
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

    const isQueuedLive = Boolean(session.isLive && session.liveState === 'queued');
    const isResponding = Boolean(session.isLive && session.liveState === 'responding');
    const isForwardLive = Boolean(session.isLive && !isResponding && !isQueuedLive);
    const headCaption = session.isLive
      ? isQueuedLive
        ? `排队等待并发槽位 · 第 ${roundsCount} 轮`
        : `${latestDialogue ? latestDialogue.phase : '议会进行中'} · 第 ${roundsCount} 轮`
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
      const unstarted = t.roundNumber ? null : describeUnstartedTurnLabel(t);
      const full = t.roundNumber
        ? showPhaseInPill && t.phase
          ? `第 ${t.roundNumber} 轮 · ${t.phase}`
          : `第 ${t.roundNumber} 轮`
        : unstarted.full;
      const short = t.roundNumber ? `第 ${t.roundNumber} 轮` : unstarted.short;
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
          : describeUnstartedTurnLabel(onlyTurn).full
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
          <span class="verdict-head-right">
            <button type="button" class="btn-copy-ico" data-copy-verdict="1" title="复制结论全文" aria-label="复制结论全文">${ICONS.copy}</button>
            <span class="muted num" style="font-size:11px">${esc(fmtShortTime(c.isoTime))}</span>
          </span>
        </div>
        <div class="verdict-body">${bodyHtml}</div>
      </section>
    `;
  }

  function renderActionConfirm() {
    const pc = state.pendingConfirm;
    const rc = state.pendingRetryConfirm;
    if (!pc && !rc) {
      els.actionConfirmSlot.innerHTML = '';
      return;
    }
    if (rc) {
      els.actionConfirmSlot.innerHTML = `
        <div class="confirm-bar is-warn">
          <div><strong>确认从断点接续重试可写任务「${esc(rc.cleanTitle)}」？</strong></div>
          <div class="muted" style="margin-top:3px">中断前 GPT 可能已修改部分工作区文件。接续重试会要求 GPT 先核查工作区现状再完成剩余工作，完成后自动通知左侧主会话继续。</div>
          <div class="confirm-actions">
            <button type="button" class="btn-retry-primary" id="btn-confirm-retry">确认接续重试</button>
            <button type="button" class="btn-quiet" id="btn-cancel-retry">取消</button>
          </div>
        </div>
      `;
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
          pillsEl.scrollTo({ left: Math.max(0, pLeft - 10), behavior: preferredScrollBehavior() });
        } else if (pRight > pillsEl.scrollLeft + pillsEl.clientWidth - 6) {
          pillsEl.scrollTo({ left: pRight - pillsEl.clientWidth + 10, behavior: preferredScrollBehavior() });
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
    els.detailPane.scrollTo({ top: nextTop, behavior: preferredScrollBehavior() });
    scheduleStickySync();
  }

  function renderDetail(force = false) {
    els.workspace.classList.toggle('mobile-detail', state.mobileDetailOpen);
    renderActionConfirm();

    const list = filteredSessions();
    const session = list.find((s) => s.rootSessionId === state.selectedRootId);
    const completedTurns = session ? session.turns.filter((t) => !t.isLive) : [];
    const liveTurn = session ? session.turns.find((t) => t.isLive) : null;
    const liveQCtl = liveTurn ? getQueuedTurnControlState(liveTurn) : null;
    const topoExp = session ? isTopologyExpanded(session) : false;
    const batchTargets = session ? getBatchArchivableSessions(state.sessions, session.rootSessionId) : [];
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
            ? `${liveTurn.dispatchId}:${liveTurn.liveState}:${liveTurn.queueProtocol || 1}:${liveTurn.queueAccountFp || ''}:${liveTurn.queueActiveCount || 0}/${liveTurn.queueLimit || 0}:${(liveQCtl && liveQCtl.runningOnAcct) || 0}:${liveTurn.callerModel}:${liveTurn.callerEffort}:${liveTurn.model}:${liveTurn.effort}`
            : 'nolive',
          topoExp,
          state.techInfoOpen,
          state.menuOpen,
          batchTargets.length,
          Boolean(state.activeTurn),
          Boolean(state.retryStatus && state.retryStatus.inFlight),
          (state.retryStatus && state.retryStatus.sourceDispatchId) || '',
          state.retrySubmittingDispatchId,
          state.queueActionSubmittingId,
        ].join('|')
      : `empty:${state.sessions.length}:${state.modeFilter}:${state.searchQuery}`;

    if (!force && structureSig === state.detailSig) {
      if (session && liveTurn) {
        const sidEl = els.detailHistory.querySelector('[data-detail-sid]');
        if (sidEl) sidEl.textContent = session.displaySessionId || session.latestSessionId;
        const liveActEl = els.detailHistory.querySelector('[data-live-activity]');
        if (liveActEl) liveActEl.textContent = liveTurn.liveActivity || 'GPT 正在处理任务…';
        const livePartEl = els.detailHistory.querySelector('[data-live-partial]');
        if (livePartEl) {
          const nextSig = String(liveTurn.partialSig || (liveTurn.partialResponse || '').length);
          if (livePartEl.getAttribute('data-sig') !== nextSig) {
            livePartEl.setAttribute('data-sig', nextSig);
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
      const hasFilter = state.modeFilter !== 'all' || Boolean(state.searchQuery);
      const resetBtn = hasFilter && state.sessions.length > 0
        ? '<div style="margin-top:10px"><button type="button" class="btn-quiet" data-reset-filter="1">重置筛选条件</button></div>'
        : '';
      els.detailHistory.innerHTML =
        state.sessions.length === 0
          ? '<div class="empty-state"><p class="empty-title">当前会话暂无议会记录</p><p class="empty-sub">交互记录与当前会话独立绑定。在对话中输入 /model-council（或提到“与 GPT 讨论”），触发双模型协同后记录将实时呈现在这里。</p></div>'
          : `<div class="empty-state"><p class="empty-title">暂无匹配的议题</p><p class="empty-sub">当前筛选条件下没有议题记录，可从左侧切换分类或一键重置筛选。</p>${resetBtn}</div>`;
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
          <button type="button" class="menu-item" data-session-act="copy_brief">复制完整议题纪要 (Markdown)</button>
          ${
            canManage
              ? session.archived
                ? '<button type="button" class="menu-item" data-session-act="unarchive">取消归档（同步 Codex）</button>'
                : '<button type="button" class="menu-item" data-session-act="archive">归档此议题（同步 Codex）</button>'
              : '<button type="button" class="menu-item" disabled>议题进行中，完成后可归档</button>'
          }
          ${
            batchTargets.length > 0 && state.modeFilter !== 'archived'
              ? `<button type="button" class="menu-item" data-session-act="batch_archive_settled">归档其余已结项议题（${batchTargets.length}）</button>`
              : ''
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

        const unstartedMeta = t.roundNumber ? null : describeUnstartedTurnLabel(t);
        const roundTitle = t.roundNumber ? `第 ${t.roundNumber} 轮` : unstartedMeta.full;
        const statusTagText =
          t.status === 'timeout'
            ? (t.roundNumber ? '已超时' : '')
            : t.status === 'quota_exhausted'
              ? (t.roundNumber ? '额度已满' : '')
              : t.status && t.status !== 'ok' && !t.isLive
                ? (t.roundNumber ? '已中断' : '')
                : '';
        const roundLabelHtml = `
          <span class="round-label">
            <strong>${esc(roundTitle)}</strong>
            ${t.phase ? `<span class="round-phase">${esc(t.phase)}</span>` : ''}
            ${statusTagText ? `<span class="round-tag">${esc(statusTagText)}</span>` : ''}
            ${t.retriedFromDispatchId ? `<span class="round-tag neutral">${t.initiatedBy === 'board_retry' ? '面板重试' : '接续重试'}</span>` : ''}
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
          const isQueued = t.liveState === 'queued';
          const partialHtml = t.partialResponse ? renderMarkdown(t.partialResponse) : '';
          const liveStart = isQueued ? t.queuedAt || t.startedAt : t.startedAt;
          const livePrefix = isQueued ? '已排队 ' : '已运行 ';
          const isSubmittingQueue = Boolean(
            state.queueActionSubmittingId && state.queueActionSubmittingId === t.dispatchId
          );
          const qCtl = getQueuedTurnControlState(t);
          const btnDisabled = isSubmittingQueue || qCtl.atPhysicalCeiling || qCtl.isLegacyProto;
          const startBtnText = isSubmittingQueue
            ? '正在启动…'
            : qCtl.isLegacyProto
              ? '旧版调度等待中'
              : qCtl.atPhysicalCeiling
                ? `已达物理上限（${qCtl.maxLim}/${qCtl.maxLim}）`
                : qCtl.atLimitCeiling
                  ? '立即开始（插队）'
                  : '立即开始（上限+1）';
          const queueSubText = qCtl.isLegacyProto
            ? '该排队任务由旧版调度进程发起，将在前一会话结束后自动开始；新发起的轮次将支持实时调高并发上限与插队。'
            : qCtl.atPhysicalCeiling
              ? `该账号已达物理并发上限（${qCtl.maxLim}/${qCtl.maxLim}），请等待任一运行中的会话结束后自动启动。`
              : '前一会话结束后会自动开始；也可以直接调高该账号并发上限，或仅让本轮临时插队。';
          const startBtnTitle = qCtl.isLegacyProto
            ? '旧版调度进程暂不支持远程排队控制'
            : qCtl.atPhysicalCeiling
              ? `该账号已达物理并发上限（${qCtl.maxLim}/${qCtl.maxLim}），无法继续增加并发`
              : '持久化调高该账号并发上限并立即启动本轮';
          const bypassBtnTitle = qCtl.isLegacyProto
            ? '旧版调度进程暂不支持远程排队控制'
            : qCtl.atPhysicalCeiling
              ? `该账号已达物理并发上限（${qCtl.maxLim}/${qCtl.maxLim}），无法继续插队`
              : '保持该账号保存的并发上限不变，仅本轮临时插队运行';
          const liveBodyHtml = isQueued
            ? `
                <div class="queue-box">
                  <div class="queue-box-head">
                    <span class="live-pulse queued"></span>
                    <span class="queue-box-title" data-live-activity>${esc(t.liveActivity || '当前账号并发已满，排队等待空槽位…')}</span>
                  </div>
                  <p class="queue-box-sub">${esc(queueSubText)}</p>
                  <div class="queue-box-actions">
                    <button type="button" class="btn-queue-start" data-queue-act="bump_and_start" data-dispatch-id="${esc(t.dispatchId)}" data-queue-acct-fp="${esc(qCtl.qFp)}" title="${esc(startBtnTitle)}"${btnDisabled ? ' disabled' : ''}>${ICONS.play}<span>${esc(startBtnText)}</span></button>
                    <button type="button" class="btn-queue-bypass" data-queue-act="bypass_once" data-dispatch-id="${esc(t.dispatchId)}" data-queue-acct-fp="${esc(qCtl.qFp)}" title="${esc(bypassBtnTitle)}"${btnDisabled ? ' disabled' : ''}>仅本次插队</button>
                  </div>
                </div>
              `
            : `
                <div class="msg-body" data-live-partial data-sig="${esc(t.partialSig || (t.partialResponse || '').length)}">${partialHtml}</div>
                <p class="muted" style="margin:7px 0 0;display:flex;align-items:center;gap:7px;font-size:12px">
                  <span class="live-pulse"></span>
                  <span data-live-activity>${esc(t.liveActivity || 'GPT 正在处理任务…')}</span>
                </p>
              `;
          return `
            <article class="round-section" id="${anchorId}" data-nav-anchor="${anchorId}">
              <div class="round-divider">
                ${roundLabelHtml}
                <span class="num" data-live-started="${esc(liveStart)}" data-live-label="${esc(livePrefix)}">${esc(livePrefix)}${esc(fmtElapsed(liveStart))}</span>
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
                ${liveBodyHtml}
              </div>
            </article>
          `;
        }

        const failed = Boolean(t.status && t.status !== 'ok');
        const hasResponse = Boolean(String(t.response || '').trim());
        const isUnstartedPreTurnFail = !t.roundNumber && !hasResponse;

        let failNoteHtml = '';
        if (failed) {
          const durForNote = fmtDuration(t.elapsedSec);
          const baseNote =
            t.status === 'timeout'
              ? !t.roundNumber
                ? isQueueTimeoutTurn(t)
                  ? `排队等待并发槽位${durForNote ? `在 ${durForNote} 后` : ''}超时，未启动 GPT 轮次`
                  : `派发前连接${durForNote ? `在 ${durForNote} 后` : ''}超时，未启动 GPT 轮次`
                : `本轮${durForNote ? `在 ${durForNote} 时` : ''}超时中断`
              : t.status === 'quota_exhausted'
                ? (!t.roundNumber ? '派发前检测到当前账号额度已满，未启动 GPT 轮次' : '额度已满，本轮未能完成')
                : !t.roundNumber
                  ? '派发前未能启动 GPT 轮次'
                  : '本轮异常中断';
          const noteText = hasResponse ? `${baseNote}，以下是已收到的部分回复` : baseNote;
          const canRetryTurn = Boolean(t.isLatestFailedTurn && !session.archived && !session.isLive && t.dispatchId);
          const retryInFlight = Boolean(state.retryStatus && state.retryStatus.inFlight);
          const isThisRetrying = Boolean(
            (retryInFlight && state.retryStatus.sourceDispatchId === t.dispatchId) ||
              state.retrySubmittingDispatchId === t.dispatchId
          );
          const isOtherBusy = Boolean(!isThisRetrying && (state.activeTurn || retryInFlight));
          const retryTitle =
            t.status === 'quota_exhausted'
              ? '使用当前 Codex 账号立即重试本轮，完成后自动唤醒左侧主会话继续'
              : '从上次断点接续重试本轮，完成后自动唤醒左侧主会话继续';
          const retryBtnHtml = canRetryTurn
            ? `<button type="button" class="btn-turn-retry" data-retry-dispatch-id="${esc(t.dispatchId)}" data-needs-write-confirm="${t.needsWriteConfirm ? '1' : '0'}" title="${esc(retryTitle)}"${isThisRetrying || isOtherBusy ? ' disabled' : ''}>${ICONS.retry}<span>${isThisRetrying ? '重试中…' : '立即重试'}</span></button>`
            : '';
          const canResume = t.status !== 'quota_exhausted' && /^[0-9a-f-]{36}$/i.test(String(t.sessionId || ''));
          const cliBase = state.cliPrefix || 'python3 council_dispatch.py';
          const resumeCmd = `${cliBase} resume --session ${t.sessionId} "接续上一轮未完成的分析，保留已有结果，继续输出剩余内容。"`;
          const errDetKey = `err:${turnKeyBase}`;
          const errOpen = state.openDetailsKeys.has(errDetKey) ? ' open' : '';
          failNoteHtml = `
            <div class="turn-note">
              <span class="turn-note-text">${esc(noteText)}</span>
              ${retryBtnHtml ? `<span class="turn-note-actions">${retryBtnHtml}${canResume ? `<button type="button" class="note-link" data-copy-text="${esc(resumeCmd)}">复制续接命令</button>` : ''}</span>` : canResume ? `<button type="button" class="note-link" data-copy-text="${esc(resumeCmd)}">复制续接命令</button>` : ''}
              ${t.error ? `<details class="quiet-details note-raw" data-detail-key="${esc(errDetKey)}"${errOpen}><summary>原始错误</summary><code>${esc(t.error)}</code></details>` : ''}
            </div>`;
        }

        const durTxt = fmtDuration(t.elapsedSec);
        const timeMeta = [durTxt, fmtShortTime(t.isoTime)].filter(Boolean).join(' · ');

        if (isUnstartedPreTurnFail) {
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
        const customPrefix = el.getAttribute('data-live-label');
        const prefix = customPrefix !== null ? customPrefix : el.closest('.round-section') ? '已运行 ' : '';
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
    state.convEpoch += 1;
    state.etag = '';
    state.sessions = [];
    state.activeTurn = null;
    state.retryStatus = null;
    state.retrySubmittingDispatchId = '';
    state.queueActionSubmittingId = '';
    state.queueActionAccountFp = '';
    state.queueActionToken += 1;
    state.seenRetryOutcomeId = '';
    state.selectedRootId = null;
    state.userReadingHistory = false;
    state.lastAutoFocusedDispatchId = '';
    state.followingDispatchId = '';
    state.openDetailsKeys.clear();
    state.topologyOverrideByRoot = {};
    state.menuOpen = false;
    state.techInfoOpen = false;
    state.pendingConfirm = null;
    state.pendingRetryConfirm = null;
    showOpToast('', 'ok', 0);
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

  const quotaAutoRefresh = createQuotaAutoRefreshController({
    isHidden: isPaneHidden,
    getAuthSig: () => state.authSig,
    requestRefresh: async (targetModel) => {
      const res = await apiFetch('/api/refresh-quota', {
        method: 'POST',
        body: JSON.stringify(targetModel ? { model: targetModel } : {}),
      });
      if (!res || !res.ok) {
        return { ok: false, error: res ? `HTTP ${res.status}` : '请求异常' };
      }
      return await res.json();
    },
    onApplied: (data, { status, authSig }) => {
      if (authSig && state.authSig && authSig !== state.authSig) return;
      if (status === 'ok') {
        state.refreshError = '';
        state.refreshNotice = '';
        if (isQuotaValidForAuth(data.quota, state.authSig)) {
          state.quota = data.quota;
          state.quotaStale = false;
          state.authSwitched = false;
        }
        renderSettings(true);
        renderQuota(true);
        void pollState(false);
      } else if (status === 'busy') {
        state.refreshNotice = String(data.notice || '正在执行协同任务，待完成后自动同步额度');
        if (isQuotaValidForAuth(data.quota, state.authSig)) {
          state.quota = data.quota;
        }
        renderQuota(true);
      }
    },
  });

  function maybeScheduleVisibleQuotaSync() {
    if (isPaneHidden() || !state.quotaStale || !state.authSig || state.authSig === 'missing') return;
    const targetModel =
      state.settings && state.settings.strategy === 'fixed' ? state.settings.fixed_model : '';
    void quotaAutoRefresh.maybeRefresh({
      authSig: state.authSig,
      quotaStale: state.quotaStale,
      targetModel,
    });
  }

  const pollScheduler = createBoardPollScheduler({
    isHidden: isPaneHidden,
    getConversationId: currentConversationId,
    onConversationChanged: resetConversationScopedState,
    hasActiveTurn: () => Boolean(state.activeTurn || (state.retryStatus && state.retryStatus.inFlight)),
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
      if (typeof data.authSig === 'string') {
        state.authSig = data.authSig;
      }
      if (typeof data.quotaStale === 'boolean') {
        state.quotaStale = data.quotaStale;
      }
      if (typeof data.authSwitched === 'boolean') {
        state.authSwitched = data.authSwitched;
      }
      if (typeof data.cliPrefix === 'string' && data.cliPrefix) {
        state.cliPrefix = data.cliPrefix;
      }
      if (data.unchanged) {
        maybeScheduleVisibleQuotaSync();
        return { reloaded: false, changed: false };
      }

      const hadNoSessions = state.sessions.length === 0;
      state.etag = data.etag || '';
      state.quota = data.quota || null;
      if (data.settings && typeof data.settings === 'object') {
        state.settings = data.settings;
      }
      state.activeTurn = data.activeTurn || null;
      state.concurrency = data.concurrency || null;
      state.retryStatus = data.retryStatus || null;
      state.sessions = Array.isArray(data.sessions) ? data.sessions : [];

      if (state.queueActionSubmittingId) {
        const curAct = state.activeTurn;
        const curQCtl = curAct ? getQueuedTurnControlState(curAct) : null;
        const acctChanged = Boolean(
          state.queueActionAccountFp &&
            curQCtl &&
            curQCtl.qFp &&
            curQCtl.qFp !== state.queueActionAccountFp
        );
        if (
          !curAct ||
          curAct.dispatchId !== state.queueActionSubmittingId ||
          curAct.state !== 'queued' ||
          acctChanged ||
          (curQCtl && (curQCtl.atPhysicalCeiling || curQCtl.isLegacyProto))
        ) {
          state.queueActionSubmittingId = '';
          state.queueActionAccountFp = '';
        }
      }

      if (state.activeTurn || !(state.retryStatus && state.retryStatus.inFlight)) {
        if (state.retrySubmittingDispatchId) {
          const outcomeMatchesSub = Boolean(
            state.retryStatus &&
              state.retryStatus.lastOutcome &&
              state.retryStatus.lastOutcome.sourceDispatchId === state.retrySubmittingDispatchId
          );
          if (state.activeTurn || outcomeMatchesSub) {
            state.retrySubmittingDispatchId = '';
          }
        }
      }

      const retryOutcome = state.retryStatus && state.retryStatus.lastOutcome;
      if (retryOutcome && retryOutcome.id && retryOutcome.id !== state.seenRetryOutcomeId) {
        state.seenRetryOutcomeId = retryOutcome.id;
        state.retrySubmittingDispatchId = '';
        const toastKind = retryOutcome.ok
          ? 'ok'
          : retryOutcome.status === 'quota_exhausted' ||
              retryOutcome.status === 'busy' ||
              retryOutcome.status === 'queue_timeout' ||
              retryOutcome.status === 'already_superseded' ||
              retryOutcome.status === 'interrupted'
            ? 'warn'
            : 'error';
        if (retryOutcome.message) {
          showOpToast(retryOutcome.message, toastKind, retryOutcome.ok ? 5200 : 6200);
        }
        if (retryOutcome.status === 'quota_exhausted') {
          state.dismissedQuotaAlertKey = '';
        }
      }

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
      renderConcurrency(force);
      renderList(force);
      renderActiveState(force);
      renderQuota(force);
      renderDetail(force);
      maybeScheduleVisibleQuotaSync();
      return { reloaded: false, changed: true };
    },
  });

  function pollState(force = false) {
    return pollScheduler.poll(force, { isBackground: !force });
  }

  els.acctToggle.addEventListener('click', () => {
    const q = selectQuotaBucketForDisplay(state.quota);
    const alertKey = computeQuotaAlertKey(q);
    const isCurrentlyShown = !els.quotaDrawer.classList.contains('hidden');
    if (isCurrentlyShown) {
      state.quotaDrawerOpen = false;
      if (alertKey) state.dismissedQuotaAlertKey = alertKey;
    } else {
      state.quotaDrawerOpen = true;
      state.dismissedQuotaAlertKey = '';
      state.settingsDrawerOpen = false;
    }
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

  if (els.concBadge) {
    els.concBadge.addEventListener('click', () => {
      state.settingsDrawerOpen = !state.settingsDrawerOpen;
      if (state.settingsDrawerOpen) state.quotaDrawerOpen = false;
      renderQuota(true);
      renderSettings(true);
    });
  }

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

  if (els.selDefaultConc) {
    els.selDefaultConc.addEventListener('change', () => {
      const val = Number(els.selDefaultConc.value || 1);
      if (Number.isInteger(val) && val >= 1 && val <= 6) {
        saveUserSettingsPatch({ default_account_concurrency: val });
      }
    });
  }

  if (els.selAcctConc) {
    els.selAcctConc.addEventListener('change', () => {
      const acctCtx = getCurrentAccountContextForSettings();
      const val = Number(els.selAcctConc.value);
      if (acctCtx.fp && Number.isInteger(val) && val >= 0 && val <= 6) {
        saveUserSettingsPatch({
          account_concurrency_fp: acctCtx.fp,
          account_concurrency_limit: val,
        });
      }
    });
  }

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

  if (els.opToast) {
    els.opToast.addEventListener('click', (e) => {
      if (e.target.closest('#btn-toast-close')) {
        showOpToast('', 'ok', 0);
      }
    });
  }

  els.activeBanner.addEventListener('click', async (e) => {
    const queueBtn = e.target.closest('[data-queue-act]');
    if (queueBtn) {
      e.stopPropagation();
      if (queueBtn.disabled) return;
      const did = queueBtn.getAttribute('data-dispatch-id') || '';
      const qAct = queueBtn.getAttribute('data-queue-act') || '';
      const expectedFp = queueBtn.getAttribute('data-queue-acct-fp') || '';
      if (did && qAct) {
        void triggerQueuedTurnAction(did, qAct, expectedFp);
      }
      return;
    }

    const cancelBtn = e.target.closest('#btn-cancel-active');
    if (cancelBtn) {
      e.stopPropagation();
      cancelBtn.disabled = true;
      cancelBtn.textContent = '终止中…';
      const reqConv = currentConversationId();
      const reqEpoch = state.convEpoch;
      try {
        const did = cancelBtn.getAttribute('data-dispatch-id') || '';
        const res = await apiFetch('/api/cancel-active', {
          method: 'POST',
          body: JSON.stringify({ dispatchId: did, conversationId: reqConv }),
        });
        const data = res.ok ? await res.json() : { ok: false, error: `HTTP ${res.status}` };
        if (state.convEpoch !== reqEpoch || currentConversationId() !== reqConv) return;
        if (!data.ok) {
          showOpToast(data.error || '终止失败', 'error', 5000);
        } else {
          showOpToast('已发送终止信号，正在保存当前进度并释放锁…', 'ok', 3500);
        }
        pollScheduler.scheduleTransient('cancel-refresh', () => void pollState(true), 450, {
          forcePollOnHide: true,
        });
      } catch {
        if (state.convEpoch === reqEpoch && currentConversationId() === reqConv) {
          showOpToast('终止请求异常', 'error', 5000);
        }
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
    if (e.target.closest('[data-reset-filter]')) {
      resetFilters();
      return;
    }
    const btn = e.target.closest('.session-item');
    if (!btn) return;
    const clickedRoot = btn.getAttribute('data-root-id');
    const changed = state.selectedRootId !== clickedRoot;
    const isTopSession = state.sessions[0] && state.sessions[0].rootSessionId === clickedRoot;
    state.selectedRootId = clickedRoot;
    state.userReadingHistory = !isTopSession;
    state.menuOpen = false;
    state.pendingConfirm = null;
    state.pendingRetryConfirm = null;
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

  async function executeSessionAction(sessionOrIds, action, confirmDelete = false, extraOpts = null) {
    const reqConv = currentConversationId();
    const reqEpoch = state.convEpoch;
    const isBatch = Array.isArray(sessionOrIds);
    const onlySettled = Boolean(extraOpts && extraOpts.onlySettled);
    const body = isBatch
      ? { sessionIds: sessionOrIds, action, confirmDelete, onlySettled, conversationId: reqConv }
      : { sessionId: sessionOrIds, action, confirmDelete, conversationId: reqConv };
    try {
      const res = await apiFetch('/api/session-action', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      const data = res.ok ? await res.json() : { ok: false, error: `HTTP ${res.status}` };
      if (state.convEpoch !== reqEpoch || currentConversationId() !== reqConv) return;
      if (!data.ok) {
        showOpToast(data.error || '会话操作失败', data.busy ? 'warn' : 'error', 5200);
        if (isBatch && data.succeededCount > 0) {
          await pollState(true);
        }
        return;
      }
      state.menuOpen = false;
      state.pendingConfirm = null;
      if (isBatch) {
        const cnt = data.succeededCount || sessionOrIds.length;
        showOpToast(`已批量归档 ${cnt} 条已结项议题`, 'ok', 3600);
      } else {
        if (
          action === 'remove_local' ||
          action === 'delete_both' ||
          (action === 'archive' && state.modeFilter !== 'archived')
        ) {
          if (state.selectedRootId === sessionOrIds) {
            state.selectedRootId = null;
          }
        }
        const msgMap = {
          archive: '议题已归档（已同步 Codex）',
          unarchive: '已取消归档（已同步 Codex）',
          remove_local: '已移除本地面板记录',
        };
        if (msgMap[action]) showOpToast(msgMap[action], 'ok', 3200);
      }
      await pollState(true);
    } catch {
      if (state.convEpoch === reqEpoch && currentConversationId() === reqConv) {
        showOpToast('会话操作请求异常', 'error', 5000);
      }
    }
  }

  async function triggerQueuedTurnAction(dispatchId, action, expectedAccountFp = '') {
    const did = String(dispatchId || '').trim();
    const act = String(action || '').trim();
    const expectedFp = String(
      expectedAccountFp ||
        (state.activeTurn && (state.activeTurn.queueAccountFp || state.activeTurn.accountFp)) ||
        ''
    ).trim();
    if (!did || (act !== 'bump_and_start' && act !== 'bypass_once') || state.queueActionSubmittingId) {
      return;
    }
    const reqConv = currentConversationId();
    const reqEpoch = state.convEpoch;
    const myToken = ++state.queueActionToken;
    state.queueActionSubmittingId = did;
    state.queueActionAccountFp = expectedFp;
    renderActiveState(true);
    renderDetail(true);

    const releaseSubmitting = () => {
      if (state.queueActionToken !== myToken) return;
      if (!state.queueActionSubmittingId) return;
      state.queueActionSubmittingId = '';
      state.queueActionAccountFp = '';
      if (state.convEpoch === reqEpoch && currentConversationId() === reqConv) {
        renderActiveState(true);
        renderDetail(true);
      }
    };

    // Bounded 5s safety unlock registered BEFORE apiFetch so stalled POST, ceiling rejection,
    // account switch, or pane hide (via onCancel) can never leave buttons permanently locked.
    pollScheduler.scheduleTransient(
      'queue-action-unlock',
      () => {
        if (state.queueActionToken !== myToken || !state.queueActionSubmittingId) return;
        releaseSubmitting();
        if (state.convEpoch === reqEpoch && currentConversationId() === reqConv) {
          void pollState(true);
        }
      },
      5000,
      { forcePollOnHide: true, onCancel: releaseSubmitting }
    );

    try {
      const res = await apiFetch('/api/queue-action', {
        method: 'POST',
        body: JSON.stringify({
          dispatchId: did,
          action: act,
          conversationId: reqConv,
          expectedAccountFp: expectedFp,
        }),
      });
      const data = res.ok ? await res.json() : { ok: false, error: `HTTP ${res.status}` };
      if (
        state.convEpoch !== reqEpoch ||
        currentConversationId() !== reqConv ||
        state.queueActionToken !== myToken
      ) {
        return;
      }
      if (!data.ok) {
        releaseSubmitting();
        const kind = data.atMaxCeiling || data.accountChanged || data.legacyProtocol ? 'warn' : 'error';
        showOpToast(data.error || '启动排队任务失败', kind, 5000);
        void pollState(true);
        return;
      }
      if (data.settings && typeof data.settings === 'object') {
        state.settings = data.settings;
        renderSettings(true);
      }
      showOpToast(data.message || '已触发立即启动，正在连接 Codex…', 'ok', 4000);
      if (data.alreadyStarted) {
        releaseSubmitting();
      }
      void pollState(true);
      pollScheduler.scheduleTransient('queue-act-kick', () => void pollState(true), 420, {
        forcePollOnHide: true,
      });
    } catch {
      if (
        state.convEpoch === reqEpoch &&
        currentConversationId() === reqConv &&
        state.queueActionToken === myToken
      ) {
        releaseSubmitting();
        showOpToast('排队启动请求异常', 'error', 5000);
      }
    }
  }

  async function triggerTurnRetry(dispatchId, allowWriteRetry = false) {
    const did = String(dispatchId || '').trim();
    if (!did || state.retrySubmittingDispatchId) return;
    const reqConv = currentConversationId();
    const reqEpoch = state.convEpoch;
    state.retrySubmittingDispatchId = did;
    state.pendingRetryConfirm = null;
    renderDetail(true);
    try {
      const res = await apiFetch('/api/retry-turn', {
        method: 'POST',
        body: JSON.stringify({
          dispatchId: did,
          conversationId: reqConv,
          allowWriteRetry: Boolean(allowWriteRetry),
        }),
      });
      const data = res.ok ? await res.json() : { ok: false, error: `HTTP ${res.status}` };
      if (state.convEpoch !== reqEpoch || currentConversationId() !== reqConv) return;
      if (!data.ok) {
        state.retrySubmittingDispatchId = '';
        if (data.needsWriteConfirm) {
          const cur = state.sessions.find((s) => s.rootSessionId === state.selectedRootId);
          const { cleanTitle } = cur ? parseCleanTitle(cur.title, cur.mode) : { cleanTitle: '当前任务' };
          state.pendingRetryConfirm = { dispatchId: did, cleanTitle };
          renderDetail(true);
          return;
        }
        renderDetail(true);
        showOpToast(data.error || '发起重试失败', data.busy ? 'warn' : 'error', 5200);
        return;
      }
      state.userReadingHistory = false;
      showOpToast('已发起重试，完成后将自动继续左侧主会话', 'ok', 4200);
      void pollState(true);
      pollScheduler.scheduleTransient('retry-poll-kick', () => void pollState(true), 400, {
        forcePollOnHide: true,
      });
    } catch {
      if (state.convEpoch === reqEpoch && currentConversationId() === reqConv) {
        state.retrySubmittingDispatchId = '';
        renderDetail(true);
        showOpToast('重试请求异常', 'error', 5000);
      }
    }
  }

  function closeTopmostTransientLayer() {
    if (state.menuOpen) {
      state.menuOpen = false;
      renderDetail(true);
      return true;
    }
    if (state.pendingRetryConfirm) {
      state.pendingRetryConfirm = null;
      renderActionConfirm();
      return true;
    }
    if (state.pendingConfirm) {
      state.pendingConfirm = null;
      renderActionConfirm();
      return true;
    }
    if (state.settingsDrawerOpen) {
      state.settingsDrawerOpen = false;
      renderSettings(true);
      return true;
    }
    const quotaVisible = els.quotaDrawer && !els.quotaDrawer.classList.contains('hidden');
    if (state.quotaDrawerOpen || quotaVisible) {
      state.quotaDrawerOpen = false;
      const q = selectQuotaBucketForDisplay(state.quota);
      const alertKey = computeQuotaAlertKey(q);
      if (alertKey) state.dismissedQuotaAlertKey = alertKey;
      renderQuota(true);
      return true;
    }
    if (state.techInfoOpen) {
      state.techInfoOpen = false;
      renderDetail(true);
      return true;
    }
    if (state.searchOpen || state.searchQuery) {
      state.searchQuery = '';
      state.searchOpen = false;
      if (els.searchInput) els.searchInput.value = '';
      renderSettings(true);
      renderList(true);
      renderDetail(true);
      return true;
    }
    return false;
  }

  document.addEventListener('click', (e) => {
    if (state.menuOpen && !e.target.closest('.topic-tools')) {
      state.menuOpen = false;
      renderDetail(true);
    }
    if (
      state.settingsDrawerOpen &&
      !e.target.closest('#settings-drawer') &&
      !e.target.closest('#btn-settings-toggle') &&
      !e.target.closest('#conc-badge')
    ) {
      state.settingsDrawerOpen = false;
      renderSettings(true);
    }
    const quotaVisible = els.quotaDrawer && !els.quotaDrawer.classList.contains('hidden');
    if (
      quotaVisible &&
      !e.target.closest('#quota-drawer') &&
      !e.target.closest('#acct-toggle')
    ) {
      state.quotaDrawerOpen = false;
      const q = selectQuotaBucketForDisplay(state.quota);
      const alertKey = computeQuotaAlertKey(q);
      if (alertKey) state.dismissedQuotaAlertKey = alertKey;
      renderQuota(true);
    }
  });

  function copyTextToClipboard(text, feedbackBtn) {
    if (!text || !navigator.clipboard || !navigator.clipboard.writeText) return;
    const reqEpoch = state.convEpoch;
    navigator.clipboard
      .writeText(text)
      .then(() => {
        if (state.convEpoch !== reqEpoch) return;
        if (feedbackBtn) {
          triggerCopyFeedback(feedbackBtn, (k, fn, ms, opts) =>
            pollScheduler.scheduleTransient(k, fn, ms, opts)
          );
        }
      })
      .catch(() => {
        if (state.convEpoch === reqEpoch) {
          showOpToast('复制到剪贴板失败', 'warn', 3000);
        }
      });
  }

  els.detailPane.addEventListener('click', (e) => {
    if (e.target.closest('[data-reset-filter]')) {
      resetFilters();
      return;
    }

    const edgeBtn = e.target.closest('[data-scroll-edge]');
    if (edgeBtn) {
      const dir = edgeBtn.getAttribute('data-scroll-edge');
      els.detailPane.scrollTo({
        top: dir === 'top' ? 0 : els.detailPane.scrollHeight,
        behavior: preferredScrollBehavior(),
      });
      return;
    }

    const jumpBtn = e.target.closest('[data-jump-id]');
    if (jumpBtn) {
      jumpToDetailAnchor(jumpBtn.getAttribute('data-jump-id'));
      return;
    }

    const codeCopyBtn = e.target.closest('.btn-code-copy');
    if (codeCopyBtn) {
      const block = codeCopyBtn.closest('.code-block');
      const codeEl = block ? block.querySelector('pre > code') : null;
      const codeTxt = codeEl ? codeEl.textContent || '' : '';
      copyTextToClipboard(codeTxt, codeCopyBtn);
      return;
    }

    const verdictCopyBtn = e.target.closest('[data-copy-verdict]');
    if (verdictCopyBtn) {
      const cur = state.sessions.find((s) => s.rootSessionId === state.selectedRootId);
      const vTxt = cur && cur.activeConclusion ? cur.activeConclusion.text || '' : '';
      copyTextToClipboard(vTxt, verdictCopyBtn);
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
    if (e.target.closest('#btn-cancel-retry')) {
      state.pendingRetryConfirm = null;
      renderActionConfirm();
      return;
    }
    if (e.target.closest('#btn-confirm-retry')) {
      const rc = state.pendingRetryConfirm;
      if (rc && rc.dispatchId) {
        void triggerTurnRetry(rc.dispatchId, true);
      }
      return;
    }

    const queueBtn = e.target.closest('[data-queue-act]');
    if (queueBtn) {
      if (queueBtn.disabled) return;
      const did = queueBtn.getAttribute('data-dispatch-id') || '';
      const qAct = queueBtn.getAttribute('data-queue-act') || '';
      const expectedFp = queueBtn.getAttribute('data-queue-acct-fp') || '';
      if (did && qAct) {
        void triggerQueuedTurnAction(did, qAct, expectedFp);
      }
      return;
    }

    const retryBtn = e.target.closest('[data-retry-dispatch-id]');
    if (retryBtn) {
      if (retryBtn.disabled) return;
      const did = retryBtn.getAttribute('data-retry-dispatch-id') || '';
      const needsWrite = retryBtn.getAttribute('data-needs-write-confirm') === '1';
      if (needsWrite) {
        const cur = state.sessions.find((s) => s.rootSessionId === state.selectedRootId);
        const { cleanTitle } = cur ? parseCleanTitle(cur.title, cur.mode) : { cleanTitle: '当前任务' };
        state.pendingRetryConfirm = { dispatchId: did, cleanTitle };
        state.pendingConfirm = null;
        renderActionConfirm();
        if (els.detailPane) {
          els.detailPane.scrollTo({ top: 0, behavior: preferredScrollBehavior() });
        }
        return;
      }
      void triggerTurnRetry(did, false);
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
        void executeSessionAction(pc.rootSessionId, 'remove_local', false);
      }
      return;
    }

    const actBtn = e.target.closest('[data-session-act]');
    if (actBtn) {
      const act = actBtn.getAttribute('data-session-act');
      const cur = state.sessions.find((s) => s.rootSessionId === state.selectedRootId);
      if (!cur) return;
      state.menuOpen = false;
      if (act === 'copy_brief') {
        renderDetail(true);
        const briefMd = buildSessionMarkdownBrief(cur);
        const reqEpoch = state.convEpoch;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard
            .writeText(briefMd)
            .then(() => {
              if (state.convEpoch === reqEpoch) showOpToast('已复制完整议题纪要 (Markdown)', 'ok', 3200);
            })
            .catch(() => {
              if (state.convEpoch === reqEpoch) showOpToast('复制纪要失败', 'warn', 3200);
            });
        }
      } else if (act === 'batch_archive_settled') {
        renderDetail(true);
        const targets = getBatchArchivableSessions(state.sessions, cur.rootSessionId);
        if (targets.length > 0) {
          void executeSessionAction(
            targets.map((s) => s.rootSessionId),
            'archive',
            false,
            { onlySettled: true }
          );
        }
      } else if (act === 'ask_remove_local') {
        const { cleanTitle } = parseCleanTitle(cur.title, cur.mode);
        state.pendingConfirm = { rootSessionId: cur.rootSessionId, cleanTitle };
        renderDetail(true);
      } else {
        void executeSessionAction(cur.rootSessionId, act, false);
      }
      return;
    }

    const rawCopyBtn = e.target.closest('[data-copy-text]');
    if (rawCopyBtn) {
      const txt = rawCopyBtn.getAttribute('data-copy-text') || '';
      copyTextToClipboard(txt, rawCopyBtn);
      return;
    }

    const copyBtn = e.target.closest('.btn-copy');
    if (!copyBtn) return;
    const session = state.sessions.find((s) => s.rootSessionId === state.selectedRootId);
    const tIdx = Number(copyBtn.getAttribute('data-turn-idx'));
    const field = copyBtn.getAttribute('data-field');
    const turn = session && Array.isArray(session.turns) ? session.turns[tIdx] : null;
    const text = turn ? (field === 'prompt' ? turn.prompt : turn.response || turn.error || '') : '';
    copyTextToClipboard(text, copyBtn);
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

  els.btnRefresh.addEventListener('click', async () => {
    els.btnRefresh.disabled = true;
    const orig = els.btnRefresh.textContent;
    els.btnRefresh.textContent = '刷新中…';
    const manualAuthSig = state.authSig;
    quotaAutoRefresh.bumpGeneration();
    try {
      const targetModel =
        state.settings && state.settings.strategy === 'fixed' ? state.settings.fixed_model : '';
      const res = await apiFetch('/api/refresh-quota', {
        method: 'POST',
        body: JSON.stringify(targetModel ? { model: targetModel } : {}),
      });
      if (res.ok) {
        const data = await res.json();
        if (manualAuthSig && data.authSig && data.authSig !== state.authSig && state.authSig !== manualAuthSig) {
          return;
        }
        const freshValidQuota = isQuotaValidForAuth(data.quota, state.authSig) ? data.quota : null;
        if (data.ok === false) {
          state.refreshError = String(data.error || '刷新失败');
          state.refreshNotice = '';
        } else {
          state.refreshError = '';
          state.refreshNotice = data.busy || data.throttled ? String(data.notice || '') : '';
          if (!data.busy && freshValidQuota) {
            state.quotaStale = false;
            state.authSwitched = false;
          }
        }
        if (freshValidQuota) state.quota = freshValidQuota;
        state.dismissedQuotaAlertKey = '';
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

  function selectAdjacentTopic(delta) {
    const list = filteredSessions();
    if (list.length === 0) return false;
    const curIdx = list.findIndex((s) => s.rootSessionId === state.selectedRootId);
    const nextIdx =
      curIdx === -1 ? 0 : Math.min(list.length - 1, Math.max(0, curIdx + delta));
    if (nextIdx === curIdx) return false;
    const target = list[nextIdx];
    const isTopSession = state.sessions[0] && state.sessions[0].rootSessionId === target.rootSessionId;
    state.selectedRootId = target.rootSessionId;
    state.userReadingHistory = !isTopSession;
    state.menuOpen = false;
    state.pendingConfirm = null;
    state.pendingRetryConfirm = null;
    const liveGroup = state.activeTurn
      ? state.sessions.find((s) => s.liveDispatchId === state.activeTurn.dispatchId)
      : null;
    state.followingDispatchId =
      liveGroup && liveGroup.rootSessionId === target.rootSessionId ? state.activeTurn.dispatchId : '';
    renderList(true);
    renderActiveState(true);
    renderDetail(true);
    if (els.detailPane) {
      els.detailPane.scrollTop = 0;
      scheduleStickySync();
    }
    const itemBtn = Array.from(els.sessionList.querySelectorAll('.session-item')).find(
      (el) => el.getAttribute('data-root-id') === target.rootSessionId
    );
    if (itemBtn) {
      itemBtn.focus({ preventScroll: true });
      itemBtn.scrollIntoView({ block: 'nearest' });
    }
    return true;
  }

  document.addEventListener('keydown', (e) => {
    pollScheduler.noteUserInteraction();
    const target = e.target;
    const tag = target && target.tagName ? target.tagName.toUpperCase() : '';
    const inEditable =
      tag === 'INPUT' ||
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      Boolean(target && target.isContentEditable);

    if (e.key === 'Escape') {
      if (closeTopmostTransientLayer()) {
        e.preventDefault();
      }
      return;
    }
    if (inEditable || e.metaKey || e.ctrlKey) return;

    if (e.key === '/' && !e.altKey) {
      e.preventDefault();
      state.searchOpen = true;
      renderSettings(true);
      pollScheduler.scheduleTransient('search-focus', () => els.searchInput && els.searchInput.focus(), 20);
      return;
    }

    const inSidebar = Boolean(target && target.closest && target.closest('#sidebar'));
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && (inSidebar || e.altKey)) {
      const moved = selectAdjacentTopic(e.key === 'ArrowUp' ? -1 : 1);
      if (moved) e.preventDefault();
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

  void pollScheduler.start();
})();
