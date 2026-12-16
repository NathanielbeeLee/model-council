/**
 * ModelCouncil Board (模型议会 v4.7.1) — In-Antigravity Minimalist Sidecar Backend.
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..', '..');
const UI_VERSION = '4.7.1';
const HISTORY_RETENTION_SEC = 30 * 86400;
export const DEFAULT_ACCOUNT_CONCURRENCY = 1;
export const MAX_ACCOUNT_CONCURRENCY = 6;
const ACCOUNT_FP_SAFE_RE = /^[A-Za-z0-9_-]{3,64}$/;

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const V1_REALM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const V1_ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$/;
const V1_LEAF_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function isValidConversationId(id) {
  if (typeof id !== 'string') return false;
  const s = id.trim();
  if (!s) return false;
  if (UUID_RE.test(s)) return true;
  if (!s.startsWith('v1/') || s.includes('..')) return false;
  const parts = s.split('/');
  return parts.length === 4 && V1_REALM_RE.test(parts[1]) && V1_ACTOR_RE.test(parts[2]) && V1_LEAF_RE.test(parts[3]);
}

export function conversationScopeKey(id) {
  const s = String(id || '').trim();
  if (!s) return 'global';
  return createHash('sha256').update(s).digest('hex').slice(0, 16);
}

export function sessionMatchesConversation(session, convId) {
  const cid = String(convId || '').trim();
  if (!cid || !session) return false;
  if (session.agyConversationId === cid) return true;
  return Array.isArray(session.agyConversationIds) && session.agyConversationIds.includes(cid);
}

export function resolveBoundConversationId(requestConvId, hostConfigConvId) {
  const hostConv = String(hostConfigConvId || '').trim();
  const reqConv = String(requestConvId || '').trim();
  if (hostConv) {
    if (reqConv && reqConv !== hostConv) {
      return { ok: false, conversationId: '' };
    }
    return { ok: true, conversationId: hostConv };
  }
  return { ok: true, conversationId: reqConv };
}
const STRIP_CHILD_ENV_KEYS = new Set([
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_SIDECAR_UI_TOKEN',
]);

export const DEFAULT_SETTINGS = Object.freeze({
  strategy: 'auto',
  fixed_model: '',
  secondary_model: '',
  default_effort: '',
  auto_sync_lifecycle: true,
  default_account_concurrency: DEFAULT_ACCOUNT_CONCURRENCY,
  account_concurrency: Object.freeze({}),
});

export function parseConcurrencyLimit(rawVal, allowZero = false) {
  if (typeof rawVal === 'boolean' || rawVal === null || rawVal === undefined || rawVal === '') {
    return null;
  }
  const n = Number(rawVal);
  if (!Number.isInteger(n)) return null;
  if (allowZero && n === 0) return 0;
  if (n >= 1 && n <= MAX_ACCOUNT_CONCURRENCY) return n;
  return null;
}

export function getAccountConcurrencyLimit(settings, accountFp = '') {
  const cfg = settings && typeof settings === 'object' ? settings : DEFAULT_SETTINGS;
  const fp = String(accountFp || '').trim();
  const map = cfg.account_concurrency;
  if (fp && map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, fp)) {
    const ov = parseConcurrencyLimit(map[fp]);
    if (ov !== null) return ov;
  }
  const def = parseConcurrencyLimit(cfg.default_account_concurrency);
  return def !== null ? def : DEFAULT_ACCOUNT_CONCURRENCY;
}

export function resolveDataPaths(overrideDir) {
  const envDir = process.env.MODEL_COUNCIL_DATA_DIR || process.env.CODEX_ORCHESTRATOR_DATA_DIR;
  const dataDir = overrideDir
    ? resolve(overrideDir)
    : envDir
      ? resolve(envDir)
      : join(PLUGIN_ROOT, '.data');
  return {
    dataDir,
    historyFile: join(dataDir, 'history.jsonl'),
    quotaFile: join(dataDir, 'quota-cache.json'),
    activeFile: join(dataDir, 'active-turn.json'),
    activeDir: join(dataDir, 'active'),
    lockFile: join(dataDir, 'dispatch.lock'),
    locksDir: join(dataDir, 'locks'),
    settingsFile: join(dataDir, 'settings.json'),
  };
}

const DISPATCH_SCRIPT = join(
  PLUGIN_ROOT,
  'skills',
  'model-council',
  'scripts',
  'council_dispatch.py'
);

let cachedPythonLauncher = null;
let lastRefreshAt = 0;
let lastRefreshKey = '';
const inflightRefreshByKey = new Map();

let cachedHistoryKey = '';
let cachedHistoryNextExpirySec = Infinity;
let cachedHistoryData = null;
let cachedQuotaKey = '';
let cachedQuotaData = null;
let cachedSettingsKey = '';
let cachedSettingsData = null;

function invalidateRuntimeCaches() {
  cachedHistoryKey = '';
  cachedHistoryData = null;
  cachedHistoryNextExpirySec = Infinity;
  cachedQuotaKey = '';
  cachedQuotaData = null;
  cachedSettingsKey = '';
  cachedSettingsData = null;
}

export function resolveCodexAuthPath(env = process.env) {
  const codexHome = env && env.CODEX_HOME ? resolve(String(env.CODEX_HOME)) : join(homedir(), '.codex');
  return join(codexHome, 'auth.json');
}

export function computeCodexAuthSig(env = process.env) {
  const authPath = resolveCodexAuthPath(env);
  try {
    const st = statSync(authPath, { bigint: true });
    return `${st.mtimeNs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

export function buildCleanChildEnv(baseEnv = process.env) {
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (!STRIP_CHILD_ENV_KEYS.has(k) && v !== undefined) {
      clean[k] = v;
    }
  }
  return clean;
}

function shellQuoteArg(arg) {
  const s = String(arg || '');
  if (!s) return '""';
  if (/^[A-Za-z0-9_./:-]+$/.test(s)) return s;
  return `"${s.replace(/(["\\$`])/g, '\\$1')}"`;
}

export function resolvePythonLauncher() {
  if (cachedPythonLauncher) return cachedPythonLauncher;
  const childEnv = buildCleanChildEnv();

  if (process.env.PYTHON) {
    const explicit = { cmd: process.env.PYTHON, baseArgs: [] };
    try {
      const res = spawnSync(explicit.cmd, ['--version'], {
        timeout: 2500,
        stdio: 'ignore',
        env: childEnv,
      });
      if (res && res.status === 0) {
        cachedPythonLauncher = explicit;
        return explicit;
      }
    } catch {
      // fall through to standard discovery
    }
  }

  const candidates = [];
  if (process.platform === 'win32') {
    candidates.push(
      { cmd: 'py', baseArgs: ['-3'] },
      { cmd: 'python', baseArgs: [] },
      { cmd: 'python3', baseArgs: [] }
    );
  } else {
    candidates.push(
      { cmd: 'python3.13', baseArgs: [] },
      { cmd: 'python3.12', baseArgs: [] },
      { cmd: 'python3.11', baseArgs: [] },
      { cmd: 'python3.10', baseArgs: [] },
      { cmd: '/opt/homebrew/bin/python3', baseArgs: [] },
      { cmd: '/usr/local/bin/python3', baseArgs: [] },
      { cmd: 'python3', baseArgs: [] },
      { cmd: '/usr/bin/python3', baseArgs: [] },
      { cmd: 'python', baseArgs: [] }
    );
  }

  let fallback39 = null;
  for (const cand of candidates) {
    try {
      const res = spawnSync(
        cand.cmd,
        [...cand.baseArgs, '-c', 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}")'],
        {
          timeout: 2500,
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'ignore'],
          env: childEnv,
        }
      );
      if (res && res.status === 0) {
        const verStr = String(res.stdout || '').trim();
        const m = verStr.match(/^(\d+)\.(\d+)/);
        if (m) {
          const maj = Number(m[1]);
          const min = Number(m[2]);
          if (maj > 3 || (maj === 3 && min >= 10)) {
            cachedPythonLauncher = cand;
            return cand;
          }
          if (maj === 3 && min >= 9 && !fallback39) {
            fallback39 = cand;
          }
        } else if (!fallback39) {
          fallback39 = cand;
        }
      }
    } catch {
      // try next launcher
    }
  }
  cachedPythonLauncher = fallback39 || { cmd: process.platform === 'win32' ? 'python' : 'python3', baseArgs: [] };
  return cachedPythonLauncher;
}

export function formatDispatchCliPrefix() {
  const launcher = resolvePythonLauncher();
  const parts = [launcher.cmd, ...launcher.baseArgs, DISPATCH_SCRIPT];
  return parts.map(shellQuoteArg).join(' ');
}

export function formatFriendlyCliError(
  stderr,
  err,
  fallback = '操作失败',
  timeoutFallback = '请求超时，请检查网络后重试'
) {
  if (
    err &&
    (err.killed ||
      err.code === 'ETIMEDOUT' ||
      err.signal === 'SIGTERM' ||
      /timed?\s*out/i.test(String(err.message || '')))
  ) {
    return timeoutFallback;
  }
  const sanitizePath = (s) =>
    String(s || '')
      .replace(/(?:\/Users\/|\/home\/|\/private\/var\/|[A-Za-z]:\\)[^\s"'`)]+/g, '<path>')
      .replace(/^\[model-council\]\s*/i, '')
      .trim();

  const rawStderr = String(stderr || '').trim();
  const rawErr = String((err && err.message) || '').trim();
  const lines = (rawStderr || rawErr)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const meaningful = lines.filter((l) => !/^Command failed:/i.test(l));
  if (meaningful.length === 0) {
    if (lines.some((l) => /timed?\s*out|SIGTERM/i.test(l))) {
      return timeoutFallback;
    }
    return fallback;
  }
  const picked =
    [...meaningful].reverse().find((l) => /\[model-council\]|error:|status=/i.test(l)) ||
    meaningful[meaningful.length - 1];
  const cleaned = sanitizePath(picked).slice(0, 160);
  return cleaned || fallback;
}

function execDispatchScript(scriptArgs, timeoutMs = 24000) {
  const launcher = resolvePythonLauncher();
  const fullArgs = [...launcher.baseArgs, DISPATCH_SCRIPT, ...scriptArgs];
  const childEnv = buildCleanChildEnv();
  return new Promise((resolvePromise) => {
    execFile(launcher.cmd, fullArgs, { timeout: timeoutMs, env: childEnv }, (err, stdout, stderr) => {
      const code = err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
      resolvePromise({
        code,
        err,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

function safeStatSig(filePath) {
  try {
    const s = statSync(filePath, { bigint: true });
    return `${s.size}:${s.mtimeNs}`;
  } catch {
    return '0:0';
  }
}

export function readLockMetadataSafe(lockFilePath) {
  if (!existsSync(lockFilePath)) return '';
  let fd = null;
  try {
    fd = openSync(lockFilePath, 'r');
    const buf = Buffer.alloc(512);
    // Read starting at offset 1 so Windows msvcrt mandatory byte-0 lock is never touched
    const bytesRead = readSync(fd, buf, 0, buf.length, 1);
    if (bytesRead <= 0) return '';
    return buf.subarray(0, bytesRead).toString('utf-8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

export function readQuota(paths = resolveDataPaths()) {
  if (!existsSync(paths.quotaFile)) return null;
  try {
    return JSON.parse(readFileSync(paths.quotaFile, 'utf-8'));
  } catch {
    return null;
  }
}

export function readSettings(paths = resolveDataPaths()) {
  const out = { ...DEFAULT_SETTINGS, account_concurrency: {} };
  if (!existsSync(paths.settingsFile)) return out;
  try {
    const raw = JSON.parse(readFileSync(paths.settingsFile, 'utf-8'));
    if (raw && typeof raw === 'object') {
      const strat = String(raw.strategy || 'auto').trim().toLowerCase();
      if (['auto', 'balanced', 'fixed'].includes(strat)) {
        out.strategy = strat;
      }
      out.fixed_model = String(raw.fixed_model || '').trim().slice(0, 64);
      out.secondary_model = String(raw.secondary_model || '').trim().slice(0, 64);
      const eff = String(raw.default_effort || '').trim().toLowerCase();
      if (['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(eff)) {
        out.default_effort = eff;
      }
      if (typeof raw.auto_sync_lifecycle === 'boolean') {
        out.auto_sync_lifecycle = raw.auto_sync_lifecycle;
      }
      const defConc = parseConcurrencyLimit(raw.default_account_concurrency);
      if (defConc !== null) {
        out.default_account_concurrency = defConc;
      }
      if (raw.account_concurrency && typeof raw.account_concurrency === 'object' && !Array.isArray(raw.account_concurrency)) {
        const cleanMap = {};
        for (const [k, v] of Object.entries(raw.account_concurrency)) {
          const ks = String(k || '').trim();
          const lv = parseConcurrencyLimit(v);
          if (ACCOUNT_FP_SAFE_RE.test(ks) && lv !== null) {
            cleanMap[ks] = lv;
          }
        }
        out.account_concurrency = cleanMap;
      }
    }
  } catch {
    // keep safe defaults
  }
  return out;
}

const PRETURN_SAFE_ERR_RE =
  /app-server start failed|pre-flight rpc failed|thread\/(?:read|resume|start|fork) failed|account concurrency/i;
const UNCERTAIN_START_ERR_RE = /missing_turn_id_in_start_response|write_turn_unconfirmed_outcome/i;

function turnNeedsWriteConfirm(t, sbx) {
  if (!sbx || sbx === 'read-only') return false;
  if (t.write_retry_risk === true || t.turn_started === true || t.start_uncertain === true) {
    return true;
  }
  if (UNCERTAIN_START_ERR_RE.test(String(t.error || ''))) {
    return true;
  }
  if (t.start_uncertain === undefined && t.write_retry_risk === undefined) {
    const st = String(t.status || '');
    if (st === 'quota_exhausted') return false;
    if (PRETURN_SAFE_ERR_RE.test(String(t.error || ''))) return false;
    if (UUID_RE.test(String(t.session_id || '').trim()) && ['timeout', 'error', 'interrupted'].includes(st)) {
      return true;
    }
  }
  return false;
}

function resolveGroupChainWriteRisk(groupTurns, rawByDid) {
  for (const turn of groupTurns) {
    if (!turn || turn.isConclude || !turn.sandbox || turn.sandbox === 'read-only') continue;
    if (turn.writeRetryRisk) {
      turn.needsWriteConfirm = true;
      continue;
    }
    const rawSelf = turn.dispatchId ? rawByDid.get(turn.dispatchId) : null;
    if (!rawSelf) continue;
    const visited = new Set();
    if (turn.dispatchId) visited.add(turn.dispatchId);
    let cur = rawSelf;
    let risky = false;
    while (true) {
      const parentDid = String(cur.retried_from_dispatch_id || '').trim();
      if (!parentDid) break;
      const curIsLegacy = cur.write_retry_risk === undefined;
      if (visited.has(parentDid)) {
        if (curIsLegacy) risky = true;
        break;
      }
      visited.add(parentDid);
      const parent = rawByDid.get(parentDid);
      if (!parent) {
        if (curIsLegacy) risky = true;
        break;
      }
      if (turnNeedsWriteConfirm(parent, String(parent.sandbox || turn.sandbox))) {
        risky = true;
        break;
      }
      cur = parent;
    }
    if (risky) {
      turn.writeRetryRisk = true;
      turn.needsWriteConfirm = true;
    }
  }
}

export function occupiesAccountSlot(t) {
  return Boolean(t && typeof t === 'object' && t.state !== 'queued' && t.slotAcquired !== false);
}

function defaultPhaseForMode(mode, sandbox) {
  if (mode === 'resume') return sandbox === 'read-only' ? '交锋反刍' : '编码追补';
  const map = {
    discuss: '立论对撞',
    'plan-audit': '架构压测',
    run: '编码协同',
    review: '独立终审',
    conclude: '共识结论',
  };
  return map[mode] || '协同研讨';
}

function inferVerdict(turn) {
  if (turn.verdict && ['agreed', 'compromise', 'pending_user'].includes(String(turn.verdict))) {
    return String(turn.verdict);
  }
  const ph = String(turn.phase || '');
  if (/拍板|待定|分歧|升级/.test(ph)) return 'pending_user';
  if (/折中|妥协|裁剪/.test(ph)) return 'compromise';
  return 'agreed';
}

function readDeadRecoveryRecords(paths = resolveDataPaths(), pidCheck = isPidAlive) {
  if (!paths || !paths.activeDir || !existsSync(paths.activeDir)) return [];
  const out = [];
  try {
    const files = readdirSync(paths.activeDir)
      .filter((f) => /^recover-[a-zA-Z0-9_-]+\.json$/.test(f))
      .sort();
    for (const f of files) {
      try {
        const raw = JSON.parse(readFileSync(join(paths.activeDir, f), 'utf-8'));
        if (!raw || typeof raw !== 'object') continue;
        const pid = Number(raw.pid || 0);
        if (pid > 0 && pidCheck(pid)) continue;
        if (raw.record && typeof raw.record === 'object' && raw.record.session_id) {
          out.push(raw.record);
        }
      } catch {
        // ignore unreadable recovery file
      }
    }
  } catch {
    return [];
  }
  return out;
}

function computeRecoverDirSig(paths = resolveDataPaths(), pidCheck = isPidAlive) {
  if (!paths || !paths.activeDir || !existsSync(paths.activeDir)) return 'none';
  try {
    const files = readdirSync(paths.activeDir)
      .filter((f) => /^recover-[a-zA-Z0-9_-]+\.json$/.test(f))
      .sort();
    if (files.length === 0) return 'none';
    return files
      .map((f) => {
        const fp = join(paths.activeDir, f);
        let alive = 0;
        try {
          const raw = JSON.parse(readFileSync(fp, 'utf-8'));
          alive = raw && raw.pid && pidCheck(Number(raw.pid)) ? 1 : 0;
        } catch {
          alive = 0;
        }
        return `${f}:${safeStatSig(fp)}:${alive}`;
      })
      .join(',');
  } catch {
    return 'none';
  }
}

export function readSessions(
  quota,
  paths = resolveDataPaths(),
  nowSec = Date.now() / 1000,
  pidCheck = isPidAlive
) {
  const knownDispatchIds = new Set();
  const recoveredRecords = readDeadRecoveryRecords(paths, pidCheck);
  if (!existsSync(paths.historyFile) && recoveredRecords.length === 0) {
    return {
      sessions: [],
      allSessions: [],
      totalTurns: 0,
      knownDispatchIds,
      nextExpirySec: Infinity,
    };
  }
  let lines = [];
  if (existsSync(paths.historyFile)) {
    try {
      lines = readFileSync(paths.historyFile, 'utf-8')
        .split('\n')
        .filter((l) => l.trim().length > 0);
    } catch {
      if (recoveredRecords.length === 0) {
        return {
          sessions: [],
          allSessions: [],
          totalTurns: 0,
          knownDispatchIds,
          nextExpirySec: Infinity,
        };
      }
    }
  }

  const cutoffSec = nowSec - HISTORY_RETENTION_SEC;
  let earliestTsSec = Infinity;
  const turns = [];
  for (const line of lines) {
    try {
      const rec = JSON.parse(line);
      if (rec && typeof rec === 'object') {
        if (rec.dispatch_id) {
          knownDispatchIds.add(String(rec.dispatch_id));
        }
        const recTs = Number(rec.ts);
        if (Number.isFinite(recTs) && recTs > 0) {
          if (recTs < cutoffSec) {
            continue;
          }
          if (recTs < earliestTsSec) {
            earliestTsSec = recTs;
          }
        }
        turns.push(rec);
      }
    } catch {
      // ignore malformed line
    }
  }
  for (const rRec of recoveredRecords) {
    const rDid = rRec.dispatch_id ? String(rRec.dispatch_id) : '';
    if (rDid && knownDispatchIds.has(rDid)) continue;
    if (rDid) knownDispatchIds.add(rDid);
    const recTs = Number(rRec.ts);
    if (Number.isFinite(recTs) && recTs > 0) {
      if (recTs < cutoffSec) continue;
      if (recTs < earliestTsSec) earliestTsSec = recTs;
    }
    turns.push(rRec);
  }
  const nextExpirySec = Number.isFinite(earliestTsSec)
    ? earliestTsSec + HISTORY_RETENTION_SEC
    : Infinity;

  const parentMap = new Map();
  const explicitRootMap = new Map();
  const directConvBySid = new Map();
  const convSetByRoot = new Map();
  for (const t of turns) {
    const sid = t.session_id ? String(t.session_id) : '';
    const psid = t.parent_session_id ? String(t.parent_session_id) : '';
    const rsid = t.root_session_id ? String(t.root_session_id) : '';
    const cid = t.agy_conversation_id ? String(t.agy_conversation_id).trim() : '';
    if (sid && psid && sid !== psid) {
      parentMap.set(sid, psid);
    }
    if (sid && rsid) {
      explicitRootMap.set(sid, rsid);
    }
    if (
      sid &&
      cid &&
      String(t.mode || '') !== 'lifecycle' &&
      String(t.mode || '') !== 'conclude' &&
      !directConvBySid.has(sid)
    ) {
      directConvBySid.set(sid, cid);
    }
  }

  function resolveRoot(sid, recRoot) {
    if (recRoot) return String(recRoot);
    let cur = sid || 'unknown';
    if (explicitRootMap.has(cur)) return explicitRootMap.get(cur);
    const seen = new Set();
    while (parentMap.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = parentMap.get(cur);
      if (explicitRootMap.has(cur)) return explicitRootMap.get(cur);
    }
    return cur;
  }

  for (const t of turns) {
    const m = String(t.mode || '');
    if (m === 'lifecycle' || m === 'conclude') continue;
    const sid = String(t.session_id || '');
    const cid = t.agy_conversation_id ? String(t.agy_conversation_id).trim() : '';
    if (!cid) continue;
    const rId = resolveRoot(sid, t.root_session_id);
    if (!convSetByRoot.has(rId)) convSetByRoot.set(rId, new Set());
    convSetByRoot.get(rId).add(cid);
  }

  const quotaFp = quota && quota.account_fp ? String(quota.account_fp) : '';
  const quotaLabel =
    quota && (quota.account_label || quota.account_email)
      ? String(quota.account_label || quota.account_email)
      : '';

  const grouped = new Map();
  const groupsByRoot = new Map();
  let visibleTurnCount = 0;

  for (let idx = 0; idx < turns.length; idx++) {
    const t = turns[idx];
    const sid = String(t.session_id || `turn-${idx}`);
    const rootId = resolveRoot(sid, t.root_session_id);
    const tMode = String(t.mode || 'discuss');

    if (tMode === 'lifecycle') {
      const applyLifecycle = (g) => {
        const act = String(t.lifecycle_action || '');
        const src = String(t.lifecycle_source || 'manual');
        if (act === 'archived') {
          g.archived = true;
          g.hidden = false;
          g.lifecycleSource = src;
        } else if (act === 'hidden') {
          g.hidden = true;
          g.archived = false;
          g.lifecycleSource = src;
        } else if (act === 'unarchived') {
          g.archived = false;
          g.hidden = false;
          g.lifecycleSource = src;
        }
      };
      const recLifeConv = t.agy_conversation_id ? String(t.agy_conversation_id).trim() : '';
      if (recLifeConv) {
        const target = grouped.get(`${recLifeConv}::${rootId}`) || grouped.get(rootId);
        if (target && sessionMatchesConversation(target, recLifeConv)) {
          applyLifecycle(target);
        }
      } else {
        // Never broadcast an unscoped lifecycle record across split multi-conversation shared roots
        const singleGroup = grouped.get(rootId);
        if (singleGroup && !singleGroup.isSharedRoot) {
          applyLifecycle(singleGroup);
        }
      }
      continue;
    }

    visibleTurnCount += 1;
    const sbx = String(t.sandbox || '');
    const isConclude = tMode === 'conclude';
    const turnStatus = String(t.status || 'ok');
    const fp = String(t.account_fp || '');
    const lbl = String(
      t.account_label || t.account_email || (fp && fp === quotaFp ? quotaLabel : '')
    );
    const plan = String(t.plan_type || '');
    const wd = String(t.workdir || '');
    const recCallerModel = String(t.caller_model || '').trim();
    const recCallerEffort = String(t.caller_effort || '').trim();
    const recModel = String(t.model || '').trim();
    const recEffort = String(t.effort || '').trim();

    const rootConvs = convSetByRoot.get(rootId);
    const inferredConv =
      String(t.agy_conversation_id || '').trim() ||
      directConvBySid.get(sid) ||
      (rootConvs && rootConvs.size === 1 ? Array.from(rootConvs)[0] : '');
    const recConvId = inferredConv;
    let groupKey = rootConvs && rootConvs.size > 1 ? `${recConvId || 'unassigned'}::${rootId}` : rootId;
    let group = grouped.get(groupKey);
    if (group && group.agyConversationId && recConvId && group.agyConversationId !== recConvId) {
      groupKey = `${recConvId}::${rootId}`;
      group = grouped.get(groupKey);
    }
    if (!group) {
      if (isConclude) {
        // Never materialize an orphan conclude record without an active dialogue turn in this (root, conv) group!
        visibleTurnCount -= 1;
        continue;
      }
      group = {
        rootSessionId: rootId,
        latestSessionId: sid,
        latestValidSessionId: !isConclude && turnStatus === 'ok' ? sid : '',
        latestValidDispatchId: !isConclude && turnStatus === 'ok' ? String(t.dispatch_id || '') : '',
        displaySessionId: sid,
        archived: false,
        hidden: false,
        lifecycleSource: '',
        title: String(t.title || '[协同] GPT 会话'),
        mode: isConclude ? 'discuss' : tMode,
        modesPresent: [],
        callerModel: recCallerModel,
        callerEffort: recCallerEffort,
        model: isConclude ? '' : recModel,
        effort: isConclude ? '' : recEffort,
        sandbox: sbx || 'read-only',
        hasWriteAccess: Boolean(!isConclude && sbx && sbx !== 'read-only'),
        workdir: wd,
        workspaceName: wd ? basename(wd) || wd : 'idea',
        accountFp: fp,
        accountLabel: lbl,
        accountHistory: [],
        planType: plan,
        agyConversationId: recConvId,
        agyConversationIds: recConvId ? [recConvId] : [],
        isSharedRoot: Boolean(rootConvs && rootConvs.size > 1),
        status: turnStatus,
        lastExecStatus: null,
        startedAt: Number(t.ts || 0),
        updatedAt: Number(t.ts || 0),
        totalElapsedSec: 0,
        dialogueRounds: 0,
        discussionRounds: 0,
        hasConclusion: false,
        activeVerdict: null,
        activeConclusion: null,
        priorConclusion: null,
        turns: [],
      };
      grouped.set(groupKey, group);
      if (!groupsByRoot.has(rootId)) groupsByRoot.set(rootId, []);
      groupsByRoot.get(rootId).push(group);
    }

    const ts = Number(t.ts || 0);
    const effCategory =
      tMode === 'run' || (tMode === 'resume' && sbx && sbx !== 'read-only')
        ? 'run'
        : tMode === 'review'
          ? 'review'
          : 'discuss';
    if (!isConclude && !group.modesPresent.includes(effCategory)) {
      group.modesPresent.push(effCategory);
    }
    if (!isConclude && sbx && sbx !== 'read-only') {
      group.hasWriteAccess = true;
    }

    const phaseStr = String(t.phase || defaultPhaseForMode(tMode, sbx));

    if (isConclude) {
      const basedDid = String(t.based_on_dispatch_id || '');
      const matchesLatestTurn =
        Boolean(group.latestValidSessionId) &&
        sid === group.latestValidSessionId &&
        (!basedDid || !group.latestValidDispatchId || basedDid === group.latestValidDispatchId);
      if (!group.latestValidSessionId) {
        // Ignore conclude attached to a group with zero completed ok dialogue turns
        visibleTurnCount -= 1;
        continue;
      }
      group.hasConclusion = true;
      const verdict = inferVerdict(t);
      const cObj = {
        verdict,
        phase: phaseStr,
        text: String(t.response || ''),
        isoTime: String(t.iso_time || ''),
        turnIndex: group.turns.length + 1,
      };
      if (matchesLatestTurn) {
        group.activeVerdict = verdict;
        group.activeConclusion = cObj;
        group.lastExecStatus = null;
      } else if (!group.priorConclusion) {
        group.priorConclusion = cObj;
      }
    } else {
      // Pre-flight quota blocks, queue timeouts, and unstarted pre-turn failures never reached GPT and are not numbered
      const countsAsRound =
        t.turn_started === true || t.start_uncertain === true
          ? true
          : t.turn_started === false
            ? false
            : turnStatus !== 'quota_exhausted';
      if (countsAsRound) {
        group.dialogueRounds += 1;
      }
      if (turnStatus === 'ok') {
        group.archived = false;
        group.hidden = false;
        group.lifecycleSource = '';
        const reopensDebate = effCategory === 'discuss' || phaseStr.includes('磋商');
        if (reopensDebate) {
          if (group.activeConclusion) {
            group.priorConclusion = group.activeConclusion;
          }
          group.activeVerdict = null;
          group.activeConclusion = null;
          group.lastExecStatus = null;
        }
        group.latestValidSessionId = sid;
        group.latestValidDispatchId = String(t.dispatch_id || '');
        if (effCategory === 'discuss') {
          group.discussionRounds += 1;
        }
        if (wd) {
          group.workdir = wd;
          group.workspaceName = basename(wd) || wd;
        }
      }
      if (effCategory === 'run') {
        group.lastExecStatus = turnStatus;
      }
      group.totalElapsedSec = Math.round((group.totalElapsedSec + Number(t.elapsed_sec || 0)) * 10) / 10;
      if (fp) {
        group.accountFp = fp;
        group.accountLabel = lbl;
        if (plan) group.planType = plan;
        const acctDisp = lbl || `#${fp}`;
        if (!group.accountHistory.includes(acctDisp)) {
          group.accountHistory.push(acctDisp);
        }
      }
    }

    if (t.agy_conversation_id) {
      const acid = String(t.agy_conversation_id);
      if (!group.agyConversationId) group.agyConversationId = acid;
      if (!group.agyConversationIds.includes(acid)) group.agyConversationIds.push(acid);
    }

    if (recCallerModel && (!group.callerModel || ts >= group.updatedAt)) {
      group.callerModel = recCallerModel;
      group.callerEffort = recCallerEffort;
    }

    if (ts >= group.updatedAt) {
      group.updatedAt = ts;
      if (!isConclude) {
        group.latestSessionId = sid;
        if (recModel) {
          group.model = recModel;
          group.effort = recEffort;
        }
        if (t.status) group.status = turnStatus;
        if (sbx) group.sandbox = sbx;
      }
      const canUpdateTitle =
        Boolean(t.title) &&
        (Boolean(t.title_explicit) ||
          (tMode !== 'resume' && tMode !== 'conclude' && !String(t.title).startsWith('[续接研讨]')));
      if (canUpdateTitle) {
        group.title = String(t.title);
      }
    }
    group.displaySessionId = group.latestValidSessionId || group.latestSessionId;

    const roundCounts =
      !isConclude &&
      (t.turn_started === true || t.start_uncertain === true
        ? true
        : t.turn_started === false
          ? false
          : turnStatus !== 'quota_exhausted');
    const roundNumber = roundCounts ? group.dialogueRounds : null;
    // Each turn keeps the caller identity recorded at that time (never inherit a later model)
    const turnCallerModel = recCallerModel;
    const turnCallerEffort = recCallerModel ? recCallerEffort : '';

    group.turns.push({
      index: group.turns.length + 1,
      dispatchId: String(t.dispatch_id || ''),
      basedOnDispatchId: String(t.based_on_dispatch_id || ''),
      roundNumber,
      isConclude,
      verdict: isConclude ? inferVerdict(t) : null,
      sessionId: sid,
      parentSessionId: t.parent_session_id && t.parent_session_id !== sid ? t.parent_session_id : null,
      mode: tMode,
      phase: phaseStr,
      status: turnStatus,
      reason: String(t.reason || ''),
      title: String(t.title || ''),
      callerModel: turnCallerModel,
      callerEffort: turnCallerEffort,
      model: recModel,
      effort: recEffort,
      sandbox: sbx,
      accountFp: fp,
      accountLabel: lbl,
      elapsedSec: Number(t.elapsed_sec || 0),
      isoTime: String(t.iso_time || ''),
      ts,
      images: Array.isArray(t.images) ? t.images : [],
      contextFiles: Array.isArray(t.context_files) ? t.context_files : [],
      prompt: String(t.prompt || ''),
      response: String(t.response || ''),
      error: String(t.error || ''),
      turnStarted: Boolean(t.turn_started),
      startUncertain: Boolean(t.start_uncertain),
      writeRetryRisk: turnNeedsWriteConfirm(t, sbx),
      retriedFromDispatchId: String(t.retried_from_dispatch_id || ''),
      initiatedBy: String(t.initiated_by || ''),
      hasRetryablePayload: Boolean(
        t.dispatch_id &&
          !isConclude &&
          turnStatus !== 'ok' &&
          (String(t.prompt || '').trim() ||
            (t.retry_spec && typeof t.retry_spec === 'object' && t.retry_spec.review_target))
      ),
      isLatestFailedTurn: false,
      needsWriteConfirm: turnNeedsWriteConfirm(t, sbx),
    });
    if (t.dispatch_id) {
      if (!group._rawByDid) group._rawByDid = new Map();
      group._rawByDid.set(String(t.dispatch_id), t);
    }
  }

  const allSessions = Array.from(grouped.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  for (const g of allSessions) {
    if (g._rawByDid) {
      resolveGroupChainWriteRisk(g.turns, g._rawByDid);
      delete g._rawByDid;
    }
    let lastDialogue = null;
    for (let i = g.turns.length - 1; i >= 0; i--) {
      if (!g.turns[i].isConclude) {
        lastDialogue = g.turns[i];
        break;
      }
    }
    if (lastDialogue && lastDialogue.status !== 'ok' && lastDialogue.hasRetryablePayload) {
      lastDialogue.isLatestFailedTurn = true;
    }
  }
  const sessions = allSessions.filter((s) => !s.hidden);
  return { sessions, allSessions, totalTurns: visibleTurnCount, knownDispatchIds, nextExpirySec };
}

function parseSingleActiveFile(activeFilePath, lockFilePath, knownDispatchIds, pidCheck) {
  if (!existsSync(activeFilePath)) return null;
  let obj = null;
  try {
    obj = JSON.parse(readFileSync(activeFilePath, 'utf-8'));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;

  const did = String(obj.dispatch_id || '');
  if (did && knownDispatchIds.has(did)) {
    return null;
  }

  const pid = Number(obj.pid || 0);
  if (!pidCheck(pid)) {
    return null;
  }

  if (lockFilePath && existsSync(lockFilePath)) {
    const lockRaw = readLockMetadataSafe(lockFilePath);
    const mPid = lockRaw.match(/\bpid=(\d+)/);
    const mDid = lockRaw.match(/\bdispatch_id=([^\s]+)/);
    if (mPid && Number(mPid[1]) !== pid) {
      return null;
    }
    if (mDid && mDid[1] !== 'probe' && did && mDid[1] !== did) {
      return null;
    }
  }

  const startedAt = Number(obj.started_at || 0);
  const updatedAt = Number(obj.updated_at || startedAt || 0);
  const fileIdleSec = updatedAt > 0 ? Math.max(0, Math.floor(Date.now() / 1000 - updatedAt)) : 0;
  const reportedStreamIdle =
    typeof obj.stream_idle_sec === 'number' && Number.isFinite(obj.stream_idle_sec)
      ? Math.max(0, Math.floor(obj.stream_idle_sec)) + fileIdleSec
      : fileIdleSec;
  const wd = String(obj.workdir || '');
  const sbx = String(obj.sandbox || 'read-only');
  const mode = String(obj.mode || 'discuss');

  const partialResponse = String(obj.partial_response || '');
  const partialSig = partialResponse
    ? `${partialResponse.length}:${createHash('sha256').update(partialResponse).digest('hex').slice(0, 12)}`
    : '0';
  const liveStateStr = String(obj.state || 'working');
  const queueLimitRaw = Number(obj.queue_limit || 0);
  const queueActiveRaw = Number(obj.queue_active_count);
  const queueProtoRaw = Number(obj.queue_protocol || 1);

  return {
    dispatchId: did,
    pid,
    mode,
    phase: String(obj.phase || defaultPhaseForMode(mode, sbx)),
    state: liveStateStr,
    slotAcquired: obj.slot_acquired !== false,
    queueProtocol: Number.isFinite(queueProtoRaw) && queueProtoRaw >= 1 ? Math.floor(queueProtoRaw) : 1,
    activity: String(obj.activity || 'GPT 正在处理任务…'),
    streamIdleSec: reportedStreamIdle,
    waitingLong: liveStateStr !== 'queued' && reportedStreamIdle >= 30,
    queueAccountFp: String(obj.queue_account_fp || '').trim(),
    queueAccountLabel: String(obj.queue_account_label || '').trim(),
    queueLimit: Number.isFinite(queueLimitRaw) && queueLimitRaw > 0 ? Math.floor(queueLimitRaw) : 0,
    queueActiveCount:
      Number.isFinite(queueActiveRaw) && queueActiveRaw >= 0 ? Math.floor(queueActiveRaw) : 0,
    queuedAt: Number(obj.queued_at || 0),
    sessionId: String(obj.session_id || ''),
    rootSessionId: String(obj.root_session_id || obj.session_id || ''),
    retriedFromDispatchId: String(obj.retried_from_dispatch_id || ''),
    initiatedBy: String(obj.initiated_by || ''),
    title: String(obj.title || '[进行中] GPT 协同任务'),
    workdir: wd,
    workspaceName: wd ? basename(wd) || wd : 'idea',
    callerModel: String(obj.caller_model || '').trim(),
    callerEffort: String(obj.caller_effort || '').trim(),
    model: String(obj.model || '').trim(),
    effort: String(obj.effort || '').trim(),
    sandbox: sbx,
    accountFp: String(obj.account_fp || ''),
    accountLabel: String(obj.account_label || ''),
    planType: String(obj.plan_type || ''),
    agyConversationId: String(obj.agy_conversation_id || '').trim(),
    startedAt,
    updatedAt,
    isoTime: String(obj.iso_time || ''),
    prompt: String(obj.prompt || ''),
    contextFiles: Array.isArray(obj.context_files) ? obj.context_files : [],
    partialResponse,
    partialSig,
    _activeFilePath: activeFilePath || '',
    _lockFilePath: lockFilePath || '',
  };
}

export function listAllLiveActiveTurns(
  knownDispatchIds = new Set(),
  paths = resolveDataPaths(),
  pidCheck = isPidAlive
) {
  const out = [];
  const seenDids = new Set();
  if (paths.activeDir && existsSync(paths.activeDir)) {
    try {
      const files = readdirSync(paths.activeDir).filter((f) => /^turn-[0-9a-f]+\.json$/.test(f)).sort();
      for (const f of files) {
        const key = f.slice(5, -5);
        const lockP = paths.locksDir ? join(paths.locksDir, `dispatch-${key}.lock`) : '';
        const act = parseSingleActiveFile(join(paths.activeDir, f), lockP, knownDispatchIds, pidCheck);
        if (act && (!act.dispatchId || !seenDids.has(act.dispatchId))) {
          if (act.dispatchId) seenDids.add(act.dispatchId);
          out.push(act);
        }
      }
    } catch {
      // ignore transient activeDir scan error
    }
  }
  const legacy = parseSingleActiveFile(paths.activeFile, paths.lockFile, knownDispatchIds, pidCheck);
  if (legacy && (!legacy.dispatchId || !seenDids.has(legacy.dispatchId))) {
    out.push(legacy);
  }
  return out;
}

export function readActiveTurnForConversation(
  conversationId,
  knownDispatchIds = new Set(),
  paths = resolveDataPaths(),
  pidCheck = isPidAlive
) {
  const cid = String(conversationId || '').trim();
  if (!isValidConversationId(cid)) return null;
  const key = conversationScopeKey(cid);
  const scopedFile = paths.activeDir ? join(paths.activeDir, `turn-${key}.json`) : '';
  const scopedLock = paths.locksDir ? join(paths.locksDir, `dispatch-${key}.lock`) : '';
  if (scopedFile) {
    const scoped = parseSingleActiveFile(scopedFile, scopedLock, knownDispatchIds, pidCheck);
    if (scoped && (!scoped.agyConversationId || scoped.agyConversationId === cid)) {
      return scoped;
    }
  }
  const legacy = parseSingleActiveFile(paths.activeFile, paths.lockFile, knownDispatchIds, pidCheck);
  if (legacy && legacy.agyConversationId === cid) {
    return legacy;
  }
  return null;
}

export function readActiveTurn(
  knownDispatchIds = new Set(),
  paths = resolveDataPaths(),
  pidCheck = isPidAlive
) {
  const legacy = parseSingleActiveFile(paths.activeFile, paths.lockFile, knownDispatchIds, pidCheck);
  if (legacy) return legacy;
  const all = listAllLiveActiveTurns(knownDispatchIds, paths, pidCheck);
  return all.length > 0 ? all[0] : null;
}

export function mergeActiveTurnIntoSessions(baseSessions, activeTurn, quota) {
  if (!activeTurn) return baseSessions;
  const sessions = baseSessions.slice();
  const quotaFp = quota && quota.account_fp ? String(quota.account_fp) : '';
  const quotaLabel =
    quota && (quota.account_label || quota.account_email)
      ? String(quota.account_label || quota.account_email)
      : '';
  const effCategory =
    activeTurn.mode === 'run' ||
    (activeTurn.mode === 'resume' && activeTurn.sandbox && activeTurn.sandbox !== 'read-only')
      ? 'run'
      : activeTurn.mode === 'review'
        ? 'review'
        : 'discuss';
  const reopensDebate = effCategory === 'discuss' || String(activeTurn.phase || '').includes('磋商');
  const waitHint = activeTurn.waitingLong ? '（等待 Codex 响应…）' : '';
  const liveActivityText = `${activeTurn.activity}${waitHint}`;
  const fallbackResponse = activeTurn.partialResponse
    ? `${activeTurn.partialResponse}\n\n---\n⏳ ${liveActivityText}`
    : `⏳ ${liveActivityText}`;
  const nowSec = Date.now() / 1000;
  const elapsedSec = activeTurn.startedAt > 0 ? Math.max(0, Math.floor(nowSec - activeTurn.startedAt)) : 0;
  const acctFp = activeTurn.accountFp || quotaFp;
  const acctLbl = activeTurn.accountLabel || (acctFp && acctFp === quotaFp ? quotaLabel : '');

  const matchIdx = sessions.findIndex(
    (s) =>
      (activeTurn.rootSessionId && s.rootSessionId === activeTurn.rootSessionId) ||
      (activeTurn.sessionId &&
        (s.rootSessionId === activeTurn.sessionId ||
          s.latestSessionId === activeTurn.sessionId ||
          s.displaySessionId === activeTurn.sessionId))
  );

  if (matchIdx !== -1) {
    const orig = sessions[matchIdx];
    const nextRound = (typeof orig.dialogueRounds === 'number' ? orig.dialogueRounds : orig.turns.length) + 1;
    const liveCallerModel = activeTurn.callerModel || '';
    const liveCallerEffort = activeTurn.callerModel ? activeTurn.callerEffort : '';
    const liveTurn = {
      index: orig.turns.length + 1,
      dispatchId: activeTurn.dispatchId,
      roundNumber: nextRound,
      isLive: true,
      liveState: activeTurn.state,
      isConclude: false,
      verdict: null,
      sessionId: activeTurn.sessionId || orig.displaySessionId || orig.latestSessionId,
      parentSessionId: null,
      mode: activeTurn.mode,
      phase: activeTurn.phase,
      status: 'ok',
      title: activeTurn.title,
      callerModel: liveCallerModel,
      callerEffort: liveCallerEffort,
      model: activeTurn.model || orig.model || '',
      effort: activeTurn.model ? activeTurn.effort : (activeTurn.effort || orig.effort || ''),
      sandbox: activeTurn.sandbox,
      accountFp: acctFp || orig.accountFp,
      accountLabel: acctLbl || orig.accountLabel,
      startedAt: activeTurn.startedAt,
      elapsedSec,
      isoTime: activeTurn.isoTime || '进行中',
      ts: activeTurn.startedAt || nowSec,
      images: [],
      contextFiles: activeTurn.contextFiles || [],
      prompt: activeTurn.prompt,
      partialResponse: activeTurn.partialResponse,
      partialSig: activeTurn.partialSig || String((activeTurn.partialResponse || '').length),
      liveActivity: liveActivityText,
      slotAcquired: activeTurn.slotAcquired !== false,
      queueProtocol: activeTurn.queueProtocol || 1,
      queueAccountFp: activeTurn.queueAccountFp || '',
      queueAccountLabel: activeTurn.queueAccountLabel || '',
      queueLimit: activeTurn.queueLimit || 0,
      queueActiveCount: activeTurn.queueActiveCount || 0,
      queuedAt: activeTurn.queuedAt || 0,
      response: fallbackResponse,
      error: '',
      retriedFromDispatchId: activeTurn.retriedFromDispatchId || '',
      initiatedBy: activeTurn.initiatedBy || '',
      isLatestFailedTurn: false,
      needsWriteConfirm: false,
    };
    const modesPresent = Array.isArray(orig.modesPresent) ? orig.modesPresent.slice() : [];
    if (!modesPresent.includes(effCategory)) modesPresent.push(effCategory);
    const baseTurns = orig.turns.map((t) =>
      t.isLatestFailedTurn ? Object.assign({}, t, { isLatestFailedTurn: false }) : t
    );
    const updatedGroup = Object.assign({}, orig, {
      archived: false,
      hidden: false,
      isLive: true,
      liveState: activeTurn.state,
      liveReopeningDebate: reopensDebate,
      liveExecutingCode: effCategory === 'run',
      liveDispatchId: activeTurn.dispatchId,
      callerModel: liveCallerModel,
      callerEffort: liveCallerEffort,
      model: activeTurn.model || orig.model || '',
      effort: activeTurn.model ? activeTurn.effort : (activeTurn.effort || orig.effort || ''),
      sandbox: activeTurn.sandbox || orig.sandbox,
      hasWriteAccess: orig.hasWriteAccess || Boolean(activeTurn.sandbox && activeTurn.sandbox !== 'read-only'),
      modesPresent,
      priorConclusion: reopensDebate && orig.activeConclusion ? orig.activeConclusion : orig.priorConclusion,
      activeVerdict: reopensDebate ? null : orig.activeVerdict,
      activeConclusion: reopensDebate ? null : orig.activeConclusion,
      dialogueRounds: nextRound,
      discussionRounds:
        (typeof orig.discussionRounds === 'number' ? orig.discussionRounds : 0) +
        (effCategory === 'discuss' ? 1 : 0),
      updatedAt: Math.max(orig.updatedAt || 0, activeTurn.updatedAt || activeTurn.startedAt || nowSec),
      turns: baseTurns.concat([liveTurn]),
    });
    sessions[matchIdx] = updatedGroup;
    return sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  const liveRootId = activeTurn.rootSessionId || activeTurn.sessionId || `live-${activeTurn.dispatchId}`;
  const dispSid = activeTurn.sessionId || '正在分配会话…';
  const liveTurn = {
    index: 1,
    dispatchId: activeTurn.dispatchId,
    roundNumber: 1,
    isLive: true,
    liveState: activeTurn.state,
    isConclude: false,
    verdict: null,
    sessionId: dispSid,
    parentSessionId: null,
    mode: activeTurn.mode,
    phase: activeTurn.phase,
    status: 'ok',
    title: activeTurn.title,
    callerModel: activeTurn.callerModel || '',
    callerEffort: activeTurn.callerEffort || '',
    model: activeTurn.model || '',
    effort: activeTurn.effort || '',
    sandbox: activeTurn.sandbox,
    accountFp: acctFp,
    accountLabel: acctLbl,
    startedAt: activeTurn.startedAt,
    elapsedSec,
    isoTime: activeTurn.isoTime || '进行中',
    ts: activeTurn.startedAt || nowSec,
    images: [],
    contextFiles: activeTurn.contextFiles || [],
    prompt: activeTurn.prompt,
    partialResponse: activeTurn.partialResponse,
    partialSig: activeTurn.partialSig || String((activeTurn.partialResponse || '').length),
    liveActivity: liveActivityText,
    slotAcquired: activeTurn.slotAcquired !== false,
    queueProtocol: activeTurn.queueProtocol || 1,
    queueAccountFp: activeTurn.queueAccountFp || '',
    queueAccountLabel: activeTurn.queueAccountLabel || '',
    queueLimit: activeTurn.queueLimit || 0,
    queueActiveCount: activeTurn.queueActiveCount || 0,
    queuedAt: activeTurn.queuedAt || 0,
    response: fallbackResponse,
    error: '',
    retriedFromDispatchId: activeTurn.retriedFromDispatchId || '',
    initiatedBy: activeTurn.initiatedBy || '',
    isLatestFailedTurn: false,
    needsWriteConfirm: false,
  };
  const newGroup = {
    rootSessionId: liveRootId,
    latestSessionId: dispSid,
    latestValidSessionId: activeTurn.sessionId || '',
    displaySessionId: dispSid,
    archived: false,
    hidden: false,
    lifecycleSource: '',
    isLive: true,
    liveState: activeTurn.state,
    liveReopeningDebate: reopensDebate,
    liveExecutingCode: effCategory === 'run',
    liveDispatchId: activeTurn.dispatchId,
    title: activeTurn.title,
    mode: activeTurn.mode,
    modesPresent: [effCategory],
    callerModel: activeTurn.callerModel || '',
    callerEffort: activeTurn.callerEffort || '',
    model: activeTurn.model || '',
    effort: activeTurn.effort || '',
    sandbox: activeTurn.sandbox,
    hasWriteAccess: Boolean(activeTurn.sandbox && activeTurn.sandbox !== 'read-only'),
    workdir: activeTurn.workdir,
    workspaceName: activeTurn.workspaceName,
    accountFp: acctFp,
    accountLabel: acctLbl,
    accountHistory: acctLbl ? [acctLbl] : acctFp ? [`#${acctFp}`] : [],
    planType: activeTurn.planType || '',
    agyConversationId: activeTurn.agyConversationId || '',
    agyConversationIds: activeTurn.agyConversationId ? [activeTurn.agyConversationId] : [],
    status: 'ok',
    lastExecStatus: null,
    startedAt: activeTurn.startedAt || nowSec,
    updatedAt: activeTurn.updatedAt || activeTurn.startedAt || nowSec,
    totalElapsedSec: elapsedSec,
    dialogueRounds: 1,
    discussionRounds: effCategory === 'discuss' ? 1 : 0,
    hasConclusion: false,
    activeVerdict: null,
    activeConclusion: null,
    priorConclusion: null,
    turns: [liveTurn],
  };
  sessions.unshift(newGroup);
  return sessions;
}

function applyQuotaLabelFallback(sessionsList, quota) {
  const quotaFp = quota && quota.account_fp ? String(quota.account_fp) : '';
  const quotaLabel =
    quota && (quota.account_label || quota.account_email)
      ? String(quota.account_label || quota.account_email)
      : '';
  if (!quotaFp || !quotaLabel || !Array.isArray(sessionsList) || sessionsList.length === 0) {
    return sessionsList;
  }
  let changed = false;
  const mapped = sessionsList.map((s) => {
    if (!s || s.accountLabel || s.accountFp !== quotaFp) return s;
    changed = true;
    const hist = Array.isArray(s.accountHistory) ? s.accountHistory.slice() : [];
    const hashTag = `#${quotaFp}`;
    const hIdx = hist.indexOf(hashTag);
    if (hIdx !== -1) hist[hIdx] = quotaLabel;
    else if (!hist.includes(quotaLabel)) hist.push(quotaLabel);
    return Object.assign({}, s, { accountLabel: quotaLabel, accountHistory: hist });
  });
  return changed ? mapped : sessionsList;
}

function getParsedHistoryAndQuota(paths = resolveDataPaths(), pidCheck = isPidAlive) {
  const nowSec = Date.now() / 1000;
  const histStat = safeStatSig(paths.historyFile);
  const recoverSig = computeRecoverDirSig(paths, pidCheck);
  const quotaStat = safeStatSig(paths.quotaFile);
  const settingsStat = safeStatSig(paths.settingsFile);

  const histKey = `${paths.historyFile}|${histStat}|${recoverSig}`;
  if (!cachedHistoryData || cachedHistoryKey !== histKey || nowSec >= cachedHistoryNextExpirySec) {
    const parsed = readSessions(null, paths, nowSec, pidCheck);
    cachedHistoryKey = histKey;
    cachedHistoryNextExpirySec = parsed.nextExpirySec;
    cachedHistoryData = parsed;
  }

  const quotaKey = `${paths.quotaFile}|${quotaStat}`;
  if (cachedQuotaKey !== quotaKey) {
    cachedQuotaData = readQuota(paths);
    cachedQuotaKey = quotaKey;
  }

  const settingsKey = `${paths.settingsFile}|${settingsStat}`;
  if (!cachedSettingsData || cachedSettingsKey !== settingsKey) {
    cachedSettingsData = readSettings(paths);
    cachedSettingsKey = settingsKey;
  }

  const diskSig = `${histStat}|${recoverSig}|${quotaStat}|${settingsStat}`;
  return {
    diskSig,
    histStat,
    quotaStat,
    settingsStat,
    quota: cachedQuotaData,
    settings: cachedSettingsData,
    sessions: cachedHistoryData.sessions,
    allSessions: cachedHistoryData.allSessions,
    totalTurns: cachedHistoryData.totalTurns,
    knownDispatchIds: cachedHistoryData.knownDispatchIds,
  };
}

function stripInternalActiveFields(activeTurn) {
  if (!activeTurn) return null;
  const out = Object.assign({}, activeTurn);
  delete out._lockFilePath;
  delete out._activeFilePath;
  return out;
}

export function isQuotaMatchingAuthSig(quotaObj, authSig) {
  if (!quotaObj || typeof quotaObj !== 'object') return false;
  const sig = String(authSig || '').trim();
  if (sig && sig !== 'missing') {
    return Boolean(quotaObj.auth_sig) && String(quotaObj.auth_sig) === sig;
  }
  return !quotaObj.auth_sig;
}

export function computeConcurrencySnapshot(
  allLiveTurns = [],
  settings = DEFAULT_SETTINGS,
  quota = null,
  currentActiveTurn = null
) {
  const cfg = settings && typeof settings === 'object' ? settings : DEFAULT_SETTINGS;
  const overrides =
    cfg.account_concurrency && typeof cfg.account_concurrency === 'object'
      ? cfg.account_concurrency
      : {};
  const defaultLimit =
    parseConcurrencyLimit(cfg.default_account_concurrency) || DEFAULT_ACCOUNT_CONCURRENCY;

  const byFp = new Map();
  let totalRunning = 0;
  let totalQueued = 0;

  for (const t of Array.isArray(allLiveTurns) ? allLiveTurns : []) {
    if (!t || typeof t !== 'object') continue;
    const isQueued = t.state === 'queued';
    const isOccupyingSlot = occupiesAccountSlot(t);
    if (!isQueued && !isOccupyingSlot) continue;
    const fp = String((isQueued ? t.queueAccountFp || t.accountFp : t.accountFp) || '').trim();
    const key = fp || 'unknown';
    const lbl = String((isQueued ? t.queueAccountLabel || t.accountLabel : t.accountLabel) || '').trim();
    if (!byFp.has(key)) {
      byFp.set(key, {
        accountFp: fp,
        accountLabel: lbl || (fp ? `#${fp}` : '当前账号'),
        running: 0,
        queued: 0,
        limit: getAccountConcurrencyLimit(cfg, fp),
        hasOverride: Boolean(fp && Object.prototype.hasOwnProperty.call(overrides, fp)),
      });
    }
    const entry = byFp.get(key);
    if (lbl && (!entry.accountLabel || entry.accountLabel.startsWith('#'))) {
      entry.accountLabel = lbl;
    }
    if (isQueued) {
      entry.queued += 1;
      totalQueued += 1;
    } else if (isOccupyingSlot) {
      entry.running += 1;
      totalRunning += 1;
    }
  }

  const quotaFp = quota && quota.account_fp ? String(quota.account_fp).trim() : '';
  const quotaLbl =
    quota && (quota.account_label || quota.account_email)
      ? String(quota.account_label || quota.account_email).trim()
      : '';
  const actFp =
    currentActiveTurn && currentActiveTurn.state === 'queued'
      ? String(currentActiveTurn.queueAccountFp || currentActiveTurn.accountFp || '').trim()
      : String((currentActiveTurn && currentActiveTurn.accountFp) || '').trim();
  const actLbl =
    currentActiveTurn && currentActiveTurn.state === 'queued'
      ? String(currentActiveTurn.queueAccountLabel || currentActiveTurn.accountLabel || '').trim()
      : String((currentActiveTurn && currentActiveTurn.accountLabel) || '').trim();

  const currentAccountFp =
    currentActiveTurn && currentActiveTurn.state === 'queued' && actFp
      ? actFp
      : quotaFp || actFp || '';
  const curEntry = currentAccountFp ? byFp.get(currentAccountFp) : null;
  const currentAccountLabel =
    (currentAccountFp && currentAccountFp === quotaFp && quotaLbl) ||
    (currentAccountFp && currentAccountFp === actFp && actLbl) ||
    (curEntry && curEntry.accountLabel) ||
    (currentAccountFp ? `#${currentAccountFp}` : '');

  const currentAccountLimit = getAccountConcurrencyLimit(cfg, currentAccountFp);
  const currentAccountHasOverride = Boolean(
    currentAccountFp && Object.prototype.hasOwnProperty.call(overrides, currentAccountFp)
  );
  const currentAccountRunning = curEntry ? curEntry.running : 0;
  const currentAccountQueued = curEntry ? curEntry.queued : 0;

  const byAccount = Array.from(byFp.values()).sort((a, b) => {
    if (a.accountFp === currentAccountFp && b.accountFp !== currentAccountFp) return -1;
    if (b.accountFp === currentAccountFp && a.accountFp !== currentAccountFp) return 1;
    return b.running + b.queued - (a.running + a.queued);
  });

  return {
    totalRunning,
    totalQueued,
    defaultLimit,
    maxLimit: MAX_ACCOUNT_CONCURRENCY,
    currentAccountFp,
    currentAccountLabel,
    currentAccountRunning,
    currentAccountQueued,
    currentAccountLimit,
    currentAccountHasOverride,
    byAccount,
  };
}

function formatConcurrencySig(c) {
  if (!c) return '0:0';
  const accts = Array.isArray(c.byAccount)
    ? c.byAccount.map((a) => `${a.accountFp || 'u'}=${a.running}/${a.queued}/${a.limit}`).join(',')
    : '';
  return `${c.totalRunning}:${c.totalQueued}:${c.currentAccountFp}:${c.currentAccountRunning}:${c.currentAccountQueued}:${c.currentAccountLimit}:${c.defaultLimit}:${accts}`;
}

export function buildBoardState(
  clientEtag = '',
  paths = resolveDataPaths(),
  pidCheck = isPidAlive,
  options = {}
) {
  const {
    diskSig,
    quotaStat,
    settingsStat,
    quota: rawQuota,
    settings,
    sessions: allVisibleSessions,
    totalTurns,
    knownDispatchIds,
  } = getParsedHistoryAndQuota(paths, pidCheck);

  const authEnv = (options && options.env) || process.env;
  const currentAuthSig = computeCodexAuthSig(authEnv);
  const authSwitched = Boolean(rawQuota && rawQuota.auth_sig && rawQuota.auth_sig !== currentAuthSig);
  const quotaStale =
    authSwitched ||
    (!rawQuota && currentAuthSig !== 'missing') ||
    !isQuotaMatchingAuthSig(rawQuota, currentAuthSig);
  const effectiveQuota = quotaStale ? null : rawQuota;
  const cliPrefix = formatDispatchCliPrefix();

  const strictScope = Boolean(options && options.strictConversationScope);
  const convId = String((options && options.conversationId) || '').trim();
  const retryStatus = (options && options.retryStatus) || null;
  const retrySig = retryStatus
    ? `${retryStatus.inFlight ? 1 : 0}:${retryStatus.sourceDispatchId || ''}:${
        retryStatus.lastOutcome
          ? `${retryStatus.lastOutcome.id}:${retryStatus.lastOutcome.ok ? 1 : 0}:${retryStatus.lastOutcome.status || ''}:${retryStatus.lastOutcome.notified ? 1 : 0}`
          : 'none'
      }`
    : '';
  const allLiveTurns = listAllLiveActiveTurns(knownDispatchIds, paths, pidCheck);
  const sharedMetaSig = `${quotaStat}|${settingsStat}|${currentAuthSig}`;

  if (strictScope || convId) {
    if (!isValidConversationId(convId)) {
      const concurrency = computeConcurrencySnapshot(allLiveTurns, settings, effectiveQuota, null);
      const concSig = formatConcurrencySig(concurrency);
      const emptyEtag = createHash('sha256')
        .update(`${UI_VERSION}|conv:none|${sharedMetaSig}|${concSig}`)
        .digest('hex')
        .slice(0, 20);
      if (clientEtag && clientEtag === emptyEtag) {
        return {
          unchanged: true,
          etag: emptyEtag,
          uiVersion: UI_VERSION,
          conversationId: '',
          authSig: currentAuthSig,
          quotaStale,
          authSwitched,
        };
      }
      return {
        unchanged: false,
        etag: emptyEtag,
        uiVersion: UI_VERSION,
        conversationId: '',
        authSig: currentAuthSig,
        quotaStale,
        authSwitched,
        cliPrefix,
        quota: effectiveQuota,
        settings,
        concurrency,
        activeTurn: null,
        sessions: [],
        totalTurns: 0,
        serverTime: Date.now(),
      };
    }

    const scopedBaseSessions = applyQuotaLabelFallback(
      allVisibleSessions.filter((s) => sessionMatchesConversation(s, convId)),
      effectiveQuota
    );
    const scopedHistorySig = scopedBaseSessions
      .map(
        (s) =>
          `${s.rootSessionId}:${s.updatedAt}:${s.turns.length}:${s.dialogueRounds}:${s.activeVerdict || ''}:${s.archived ? 1 : 0}:${s.isSharedRoot ? 1 : 0}:${s.status || ''}:${s.accountLabel || ''}`
      )
      .join(',');
    const activeTurn = stripInternalActiveFields(
      readActiveTurnForConversation(convId, knownDispatchIds, paths, pidCheck)
    );
    const concurrency = computeConcurrencySnapshot(allLiveTurns, settings, effectiveQuota, activeTurn);
    const concSig = formatConcurrencySig(concurrency);
    const activeSig = activeTurn
      ? `${activeTurn.dispatchId}:${activeTurn.state}:${activeTurn.slotAcquired ? 1 : 0}:${activeTurn.queueProtocol || 1}:${activeTurn.activity}:${activeTurn.waitingLong ? 1 : 0}:${activeTurn.queueAccountFp || ''}:${activeTurn.queueActiveCount || 0}/${activeTurn.queueLimit || 0}:${activeTurn.sessionId}:${activeTurn.model}:${activeTurn.effort}:${activeTurn.callerModel}:${activeTurn.callerEffort}:${activeTurn.partialSig || activeTurn.partialResponse.length}`
      : 'idle';
    const etagInput = `${UI_VERSION}|conv:${convId}|${sharedMetaSig}|${scopedHistorySig}|${activeSig}|${concSig}${retrySig ? `|${retrySig}` : ''}`;
    const etag = createHash('sha256')
      .update(etagInput)
      .digest('hex')
      .slice(0, 20);
    if (clientEtag && clientEtag === etag) {
      return {
        unchanged: true,
        etag,
        uiVersion: UI_VERSION,
        conversationId: convId,
        authSig: currentAuthSig,
        quotaStale,
        authSwitched,
      };
    }
    const sessions = mergeActiveTurnIntoSessions(scopedBaseSessions, activeTurn, effectiveQuota);
    const scopedTurnCount =
      scopedBaseSessions.reduce((acc, s) => acc + (Array.isArray(s.turns) ? s.turns.length : 0), 0) +
      (activeTurn ? 1 : 0);
    return {
      unchanged: false,
      etag,
      uiVersion: UI_VERSION,
      conversationId: convId,
      authSig: currentAuthSig,
      quotaStale,
      authSwitched,
      cliPrefix,
      quota: effectiveQuota,
      settings,
      concurrency,
      activeTurn,
      retryStatus,
      sessions,
      totalTurns: scopedTurnCount,
      serverTime: Date.now(),
    };
  }

  const activeTurn = stripInternalActiveFields(readActiveTurn(knownDispatchIds, paths, pidCheck));
  const concurrency = computeConcurrencySnapshot(allLiveTurns, settings, effectiveQuota, activeTurn);
  const concSig = formatConcurrencySig(concurrency);
  const activeSig = activeTurn
    ? `${activeTurn.dispatchId}:${activeTurn.state}:${activeTurn.slotAcquired ? 1 : 0}:${activeTurn.queueProtocol || 1}:${activeTurn.activity}:${activeTurn.waitingLong ? 1 : 0}:${activeTurn.queueAccountFp || ''}:${activeTurn.queueActiveCount || 0}/${activeTurn.queueLimit || 0}:${activeTurn.sessionId}:${activeTurn.model}:${activeTurn.effort}:${activeTurn.callerModel}:${activeTurn.callerEffort}:${activeTurn.partialSig || activeTurn.partialResponse.length}`
    : 'idle';
  const unscopedExpirySig = `${allVisibleSessions.length}:${totalTurns}`;
  const etag = createHash('sha256')
    .update(`${UI_VERSION}|${diskSig}|${unscopedExpirySig}|${currentAuthSig}|${activeSig}|${concSig}${retrySig ? `|${retrySig}` : ''}`)
    .digest('hex')
    .slice(0, 20);

  if (clientEtag && clientEtag === etag) {
    return {
      unchanged: true,
      etag,
      uiVersion: UI_VERSION,
      authSig: currentAuthSig,
      quotaStale,
      authSwitched,
    };
  }
  const baseWithLabels = applyQuotaLabelFallback(allVisibleSessions, effectiveQuota);
  const sessions = mergeActiveTurnIntoSessions(baseWithLabels, activeTurn, effectiveQuota);
  return {
    unchanged: false,
    etag,
    uiVersion: UI_VERSION,
    authSig: currentAuthSig,
    quotaStale,
    authSwitched,
    cliPrefix,
    quota: effectiveQuota,
    settings,
    concurrency,
    activeTurn,
    retryStatus,
    sessions,
    totalTurns: totalTurns + (activeTurn ? 1 : 0),
    serverTime: Date.now(),
  };
}

export function triggerQuotaRefresh(
  targetModelOverride = '',
  paths = resolveDataPaths(),
  runner = execDispatchScript,
  env = process.env
) {
  const startAuthSig = computeCodexAuthSig(env);
  const settings = readSettings(paths);
  const focusModel =
    String(targetModelOverride || '').trim() ||
    (settings.strategy === 'fixed' && settings.fixed_model ? settings.fixed_model : '');
  const refreshKey = `${startAuthSig}|${focusModel}`;

  if (inflightRefreshByKey.has(refreshKey)) {
    return inflightRefreshByKey.get(refreshKey);
  }

  const now = Date.now();
  const cachedNow = readQuota(paths);
  const cacheMatchesAuth = isQuotaMatchingAuthSig(cachedNow, startAuthSig);
  if (
    !targetModelOverride &&
    cacheMatchesAuth &&
    lastRefreshKey === refreshKey &&
    now - lastRefreshAt < 10000
  ) {
    return Promise.resolve({
      ok: true,
      throttled: true,
      busy: false,
      cached: true,
      authSig: startAuthSig,
      quota: cachedNow,
      notice: '刚刚已刷新，展示最新额度',
    });
  }

  const args = ['quota', '--refresh', '--lock-timeout', '0.8'];
  if (focusModel) {
    args.push('-m', focusModel);
  }

  const promise = runner(args, 22000)
    .then(({ code, err, stderr }) => {
      const endAuthSig = computeCodexAuthSig(env);
      const latestQuota = readQuota(paths);
      const validQuota = isQuotaMatchingAuthSig(latestQuota, endAuthSig) ? latestQuota : null;
      if (code === 11) {
        return {
          ok: true,
          busy: true,
          cached: Boolean(validQuota),
          exitCode: 11,
          authSig: endAuthSig,
          quota: validQuota,
          notice: validQuota
            ? '正在执行协同任务，当前显示最近一次额度'
            : '正在执行协同任务，待当前轮次释放后自动同步新账号额度',
          error: '',
        };
      }
      const ok = code === 0 || code === 10;
      if (ok && endAuthSig === startAuthSig) {
        lastRefreshAt = Date.now();
        lastRefreshKey = refreshKey;
      }
      cachedQuotaKey = '';
      return {
        ok,
        busy: false,
        cached: false,
        exitCode: code,
        authSig: endAuthSig,
        quota: validQuota,
        notice: '',
        error: ok
          ? ''
          : formatFriendlyCliError(stderr, err, '刷新额度失败', '查询额度超时，请检查网络后重试'),
      };
    })
    .finally(() => {
      inflightRefreshByKey.delete(refreshKey);
    });

  inflightRefreshByKey.set(refreshKey, promise);
  return promise;
}

async function updateBoardSettings(payload = {}) {
  const args = ['settings'];
  if (payload.strategy !== undefined) {
    const st = String(payload.strategy || '').trim().toLowerCase();
    if (!['auto', 'balanced', 'fixed'].includes(st)) {
      return { ok: false, error: '无效的模型策略' };
    }
    if (st === 'fixed') {
      const fm = String(payload.fixed_model ?? readSettings().fixed_model ?? '').trim();
      if (!fm) {
        return { ok: false, error: '固定模型策略需要选择一个具体 GPT 模型' };
      }
    }
    args.push('--strategy', st);
  }
  if (payload.fixed_model !== undefined) {
    args.push('--fixed-model', String(payload.fixed_model || '').trim().slice(0, 64));
  }
  if (payload.secondary_model !== undefined) {
    args.push('--secondary-model', String(payload.secondary_model || '').trim().slice(0, 64));
  }
  if (payload.default_effort !== undefined) {
    const eff = String(payload.default_effort || '').trim().toLowerCase() || 'auto';
    if (!['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(eff)) {
      return { ok: false, error: '无效的推理强度配置' };
    }
    args.push('--default-effort', eff);
  }
  if (payload.auto_sync_lifecycle !== undefined) {
    args.push('--auto-sync-lifecycle', payload.auto_sync_lifecycle ? 'true' : 'false');
  }
  if (payload.default_account_concurrency !== undefined) {
    const defLim = parseConcurrencyLimit(payload.default_account_concurrency);
    if (defLim === null) {
      return { ok: false, error: `默认并发数必须为 1–${MAX_ACCOUNT_CONCURRENCY} 的整数` };
    }
    args.push('--default-concurrency', String(defLim));
  }
  if (payload.account_concurrency_limit !== undefined) {
    const acctFp = String(payload.account_concurrency_fp || '').trim();
    if (!ACCOUNT_FP_SAFE_RE.test(acctFp)) {
      return { ok: false, error: '无效的账号标识，无法保存专属并发设置' };
    }
    const acctLim = parseConcurrencyLimit(payload.account_concurrency_limit, true);
    if (acctLim === null) {
      return { ok: false, error: `账号并发数必须为 0（跟随默认）或 1–${MAX_ACCOUNT_CONCURRENCY}` };
    }
    args.push('--account-fp', acctFp, '--account-concurrency', String(acctLim));
  }
  if (payload.bump_account_fp !== undefined) {
    const bumpFp = String(payload.bump_account_fp || '').trim();
    if (!ACCOUNT_FP_SAFE_RE.test(bumpFp)) {
      return { ok: false, error: '无效的账号标识，无法调高并发上限' };
    }
    args.push('--bump-account-concurrency', bumpFp);
    const minLim = parseConcurrencyLimit(payload.min_limit);
    if (minLim !== null) {
      args.push('--min-limit', String(minLim));
    }
  }

  const { code, stdout, stderr, err } = await execDispatchScript(args, 10000);
  cachedSettingsKey = '';
  if (code !== 0) {
    return {
      ok: false,
      error: formatFriendlyCliError(stderr, err, '保存设置失败', '保存设置超时，请稍后再试'),
    };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    // fallback to readSettings()
  }
  const settings = (parsed && parsed.settings) || readSettings();
  return {
    ok: true,
    settings,
    bumpedLimit: parsed && typeof parsed.bumped_limit === 'number' ? parsed.bumped_limit : null,
  };
}

let settingsWriteChain = Promise.resolve();

export function enqueueBoardSettingsUpdate(
  payload = {},
  onSaved = null,
  updater = updateBoardSettings
) {
  const run = settingsWriteChain.then(async () => {
    const res = await updater(payload);
    if (res && res.ok && res.settings && typeof onSaved === 'function') {
      onSaved(res.settings);
    }
    return res;
  });
  settingsWriteChain = run.catch(() => {});
  return run;
}

export async function runSessionCleanupAction(
  payload,
  source = 'manual',
  lockTimeoutSec = '2.5',
  paths = resolveDataPaths(),
  runner = execDispatchScript
) {
  const rawList = Array.isArray(payload && payload.sessionIds)
    ? payload.sessionIds
    : payload && payload.sessionId
      ? [payload.sessionId]
      : [];
  const sids = [];
  for (const rawS of rawList) {
    const st = String(rawS || '').trim();
    if (!st || st.startsWith('live-')) {
      return { ok: false, error: '无效的会话或操作类型' };
    }
    if (!sids.includes(st)) sids.push(st);
  }
  const action = String((payload && payload.action) || '').trim();
  const allowed =
    source === 'agy_sync'
      ? ['archive', 'unarchive', 'hide', 'unhide']
      : ['archive', 'unarchive', 'remove_local'];
  if (sids.length === 0 || !allowed.includes(action)) {
    return { ok: false, error: '无效的会话或操作类型' };
  }
  if (sids.length > 1 && !['archive', 'unarchive', 'hide', 'unhide'].includes(action)) {
    return { ok: false, error: '批量操作仅支持归档与恢复，拒绝执行破坏性移除' };
  }

  let reqConv = '';
  if (source === 'manual' && payload && (payload.enforceConversationScope || payload.conversationId)) {
    reqConv = String(payload.conversationId || '').trim();
    if (!isValidConversationId(reqConv)) {
      return { ok: false, error: '未识别到当前会话上下文，拒绝执行操作' };
    }
    const { allSessions } = getParsedHistoryAndQuota(paths);
    for (const sid of sids) {
      const targetGroup = (allSessions || []).find(
        (g) =>
          sessionMatchesConversation(g, reqConv) &&
          (g.rootSessionId === sid || g.latestSessionId === sid || g.displaySessionId === sid)
      );
      if (!targetGroup) {
        return { ok: false, error: '该议题不属于当前会话，拒绝跨会话操作' };
      }
      if (sids.length > 1 && targetGroup.isSharedRoot) {
        return { ok: false, error: '批量归档不可包含跨会话共享议题' };
      }
    }
  } else if (source === 'agy_sync' && payload && payload.conversationId) {
    const syncConv = String(payload.conversationId || '').trim();
    if (isValidConversationId(syncConv)) {
      reqConv = syncConv;
    }
  }

  const args = ['cleanup'];
  for (const sid of sids) {
    args.push('--session', sid);
  }
  args.push(
    '--action',
    action,
    '--source',
    source,
    '--lock-timeout',
    String(lockTimeoutSec),
    '--json'
  );
  if (reqConv) {
    args.push('--conversation', reqConv);
  }
  if (payload && payload.onlySettled && action === 'archive') {
    args.push('--only-settled');
  }
  const timeoutMs = Math.min(60000, 20000 + sids.length * 2500);
  const { code, stdout, stderr, err } = await runner(args, timeoutMs);
  invalidateRuntimeCaches();

  let parsed = null;
  try {
    const lines = String(stdout || '').trim().split('\n');
    parsed = lines.length > 0 ? JSON.parse(lines[lines.length - 1]) : null;
  } catch {
    parsed = null;
  }
  const results = parsed && Array.isArray(parsed.results) ? parsed.results : null;
  const succeededCount = results
    ? results.filter((r) => r && r.ok).length
    : code === 0
      ? sids.length
      : 0;

  if (code === 0) {
    return {
      ok: true,
      action,
      sessionId: sids[0],
      sessionIds: sids,
      results,
      succeededCount,
      totalCount: sids.length,
    };
  }
  if (code === 11) {
    return {
      ok: false,
      busy: true,
      action,
      sessionId: sids[0],
      sessionIds: sids,
      results,
      succeededCount,
      totalCount: sids.length,
      error:
        sids.length > 1 && succeededCount > 0
          ? `已完成 ${succeededCount}/${sids.length} 项，其余议题当前繁忙，请稍后再试`
          : '当前有任务正在运行，请稍后再试',
    };
  }
  return {
    ok: false,
    action,
    sessionId: sids[0],
    sessionIds: sids,
    results,
    succeededCount,
    totalCount: sids.length,
    error: formatFriendlyCliError(stderr, err, '操作失败', '操作超时，请稍后再试'),
  };
}

/**
 * Validate Antigravity LS address strictly to loopback origins before attaching CSRF token.
 */
export function resolveLoopbackLsOrigin(rawAddr = process.env.ANTIGRAVITY_LS_ADDRESS || '') {
  const s = String(rawAddr || '').trim();
  if (!s) return null;
  const withScheme = /^https?:\/\//i.test(s) ? s : `http://${s}`;
  let u = null;
  try {
    u = new URL(withScheme);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
    return null;
  }
  if (!u.port || !/^\d+$/.test(u.port)) return null;
  return `${u.protocol}//${u.host}`;
}

function isConvsDirHealthy(convsDir) {
  try {
    if (!existsSync(convsDir)) return false;
    const entries = readdirSync(convsDir);
    return entries.some((f) => f.endsWith('.db'));
  } catch {
    return false;
  }
}

async function probeAntigravityConversation(cid, lsOrigin, csrfToken, convsDir, dirHealthy) {
  if (!UUID_RE.test(cid)) return { state: 'unknown' };
  try {
    const res = await fetch(`${lsOrigin}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'connect-protocol-version': '1',
        'x-codeium-csrf-token': csrfToken,
      },
      body: JSON.stringify({ conversationId: cid }),
      redirect: 'error',
      signal: AbortSignal.timeout(2500),
    });

    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }

    if (res.ok && body && typeof body === 'object' && !body.code) {
      const conv = body.conversation && typeof body.conversation === 'object' ? body.conversation : body;
      const annotations = conv.annotations && typeof conv.annotations === 'object' ? conv.annotations : {};
      return { state: 'alive', archived: Boolean(annotations.archived) };
    }

    if (
      body &&
      typeof body === 'object' &&
      String(body.code || '').toLowerCase() === 'not_found' &&
      /does not exist|not found/i.test(String(body.message || ''))
    ) {
      const dbFile = join(convsDir, `${cid}.db`);
      if (dirHealthy && !existsSync(dbFile)) {
        return { state: 'confirmed_missing' };
      }
    }
    return { state: 'unknown' };
  } catch {
    return { state: 'unknown' };
  }
}

/**
 * Pure decision helper for lifecycle synchronization (unit-tested in test_board.mjs).
 */
export function decideGroupLifecycleSync(group, probeResults, missingStrikesMap) {
  if (
    !group ||
    group.isLive ||
    !group.rootSessionId ||
    String(group.rootSessionId).startsWith('live-') ||
    !Array.isArray(probeResults) ||
    probeResults.length === 0
  ) {
    return null;
  }
  if (probeResults.some((r) => !r || r.state === 'unknown')) {
    missingStrikesMap.delete(group.rootSessionId);
    return null;
  }

  const aliveList = probeResults.filter((r) => r.state === 'alive');
  if (aliveList.length > 0) {
    missingStrikesMap.delete(group.rootSessionId);
    const allArchived = aliveList.every((r) => Boolean(r.archived));
    if (allArchived) {
      if (!group.archived && !group.hidden) {
        return 'archive';
      }
      return null;
    }
    // At least one linked Antigravity conversation is active & unarchived
    if ((group.archived || group.hidden) && group.lifecycleSource === 'agy_sync') {
      return group.hidden ? 'unhide' : 'unarchive';
    }
    return null;
  }

  // Respect user's manual archive: never overwrite manual archive with agy_sync hide
  if (group.archived && group.lifecycleSource === 'manual') {
    missingStrikesMap.delete(group.rootSessionId);
    return null;
  }

  // All linked conversations returned confirmed_missing
  if (probeResults.every((r) => r.state === 'confirmed_missing') && !group.hidden) {
    const nextStrikes = Math.min(3, (missingStrikesMap.get(group.rootSessionId) || 0) + 1);
    missingStrikesMap.set(group.rootSessionId, nextStrikes);
    if (nextStrikes >= 3) {
      return 'hide';
    }
  }
  return null;
}

/**
 * Request-driven lifecycle sync controller:
 * - Zero periodic business timers and zero LS RPCs when idle with no pending 3-strike/busy work.
 * - Full scans run once on boot (4s), on re-enable (1.2s), and on `/api/state` demand (>=60s cooldown).
 * - 18s fast follow-ups scan ONLY `pendingRoots` (sub-3 missing strikes or bounded per-root busy retries).
 */
export function createLifecycleSyncController(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const setTimer = typeof deps.setTimeout === 'function' ? deps.setTimeout : setTimeout;
  const clearTimer = typeof deps.clearTimeout === 'function' ? deps.clearTimeout : clearTimeout;
  const getPaths =
    typeof deps.resolveDataPaths === 'function' ? deps.resolveDataPaths : resolveDataPaths;
  const loadSettings = typeof deps.readSettings === 'function' ? deps.readSettings : readSettings;
  const loadParsed =
    typeof deps.getParsedHistoryAndQuota === 'function'
      ? deps.getParsedHistoryAndQuota
      : getParsedHistoryAndQuota;
  const loadLiveTurns =
    typeof deps.listAllLiveActiveTurns === 'function'
      ? deps.listAllLiveActiveTurns
      : (knownIds, paths) => listAllLiveActiveTurns(knownIds, paths, isPidAlive);
  const getLsEnv =
    typeof deps.getLsEnv === 'function'
      ? deps.getLsEnv
      : () => ({
          lsOrigin: resolveLoopbackLsOrigin(process.env.ANTIGRAVITY_LS_ADDRESS),
          csrfToken: String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim(),
          convsDir: join(
            process.env.ANTIGRAVITY_APP_DATA_DIR
              ? resolve(process.env.ANTIGRAVITY_APP_DATA_DIR)
              : join(homedir(), '.gemini', 'antigravity'),
            'conversations'
          ),
        });
  const checkConvsDir =
    typeof deps.isConvsDirHealthy === 'function' ? deps.isConvsDirHealthy : isConvsDirHealthy;
  const probeConv =
    typeof deps.probeConversation === 'function'
      ? deps.probeConversation
      : probeAntigravityConversation;
  const execCleanup =
    typeof deps.runCleanup === 'function'
      ? deps.runCleanup
      : (payload) => runSessionCleanupAction(payload, 'agy_sync', '0.8', getPaths());

  const INITIAL_DELAY_MS = deps.initialDelayMs ?? 4000;
  const DEMAND_DELAY_MS = deps.demandDelayMs ?? 1200;
  const FAST_RETRY_DELAY_MS = deps.fastRetryDelayMs ?? 18000;
  const FULL_SYNC_COOLDOWN_MS = deps.fullSyncCooldownMs ?? 60000;
  const MAX_BUSY_RETRIES = deps.maxBusyRetries ?? 3;

  const strikes = new Map();
  const busyRetries = new Map();
  let pendingRoots = new Set();
  let timer = null;
  let timerMode = null; // 'full' | 'fast' | null
  let running = false;
  let enabled = null;
  let generation = 0;
  let lastFullSyncFinishedAt = 0;
  let pendingEnableWake = false;

  function clearScheduledTimer() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
      timerMode = null;
    }
  }

  function resetPendingState() {
    clearScheduledTimer();
    strikes.clear();
    busyRetries.clear();
    pendingRoots = new Set();
    pendingEnableWake = false;
  }

  function schedule(delayMs, mode = 'full') {
    if (!enabled) return;
    if (timer !== null) {
      if (timerMode === 'fast' && mode === 'full' && delayMs < FAST_RETRY_DELAY_MS) {
        clearScheduledTimer();
      } else {
        return;
      }
    }
    const scheduledGen = generation;
    timerMode = mode;
    timer = setTimer(() => {
      const runMode = timerMode || mode;
      timer = null;
      timerMode = null;
      void runCycle(scheduledGen, runMode);
    }, delayMs);
    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  function syncEnabled(nextEnabled, { fromBootstrap = false } = {}) {
    const boolNext = Boolean(nextEnabled);
    if (enabled === null) {
      enabled = boolNext;
      if (enabled) {
        schedule(fromBootstrap ? INITIAL_DELAY_MS : DEMAND_DELAY_MS, 'full');
      }
      return;
    }
    if (enabled === boolNext) {
      return;
    }
    enabled = boolNext;
    generation += 1;
    resetPendingState();
    if (enabled) {
      if (running) {
        pendingEnableWake = true;
      } else {
        schedule(DEMAND_DELAY_MS, 'full');
      }
    }
  }

  async function runCycle(expectedGen, mode = 'full') {
    if (running || !enabled || expectedGen !== generation) return;
    running = true;
    const isFast = mode === 'fast';
    const nextPendingRoots = new Set();
    const rootOrder = [];
    let cycleValid = false;

    try {
      const paths = getPaths();
      const persisted = loadSettings(paths);
      if (!persisted.auto_sync_lifecycle) {
        syncEnabled(false);
        return;
      }
      if (!enabled || expectedGen !== generation) return;

      const { lsOrigin, csrfToken, convsDir } = getLsEnv();
      if (!lsOrigin || !csrfToken) {
        cycleValid = true;
        return;
      }

      const dirHealthy = checkConvsDir(convsDir);
      const { allSessions, knownDispatchIds } = loadParsed(paths);
      if (!Array.isArray(allSessions) || allSessions.length === 0) {
        cycleValid = true;
        return;
      }

      const liveTurns = loadLiveTurns(knownDispatchIds, paths);
      const busyRoots = new Set(
        liveTurns.map((lt) => lt.rootSessionId || lt.sessionId).filter(Boolean)
      );
      const busyConvs = new Set(liveTurns.map((lt) => lt.agyConversationId).filter(Boolean));

      const rootGroupCounts = new Map();
      for (const g of allSessions) {
        if (g && g.rootSessionId) {
          const rid = String(g.rootSessionId);
          rootOrder.push(rid);
          rootGroupCounts.set(rid, (rootGroupCounts.get(rid) || 0) + 1);
        }
      }

      const convProbeCache = new Map();
      const actionBuckets = new Map();

      for (const group of allSessions) {
        if (!enabled || expectedGen !== generation) return;
        const rootId = String((group && group.rootSessionId) || '');
        if (!rootId) continue;
        if (isFast && !pendingRoots.has(rootId)) continue;

        if (group.isSharedRoot || (rootGroupCounts.get(rootId) || 0) > 1) {
          strikes.delete(rootId);
          busyRetries.delete(rootId);
          continue;
        }
        if (group.lifecycleSource === 'manual' && (group.hidden || group.archived)) {
          strikes.delete(rootId);
          busyRetries.delete(rootId);
          continue;
        }

        const cids = Array.isArray(group.agyConversationIds)
          ? group.agyConversationIds.filter((c) => UUID_RE.test(String(c || '')))
          : [];
        if (
          cids.length === 0 ||
          group.isLive ||
          busyRoots.has(rootId) ||
          cids.some((c) => busyConvs.has(c))
        ) {
          strikes.delete(rootId);
          busyRetries.delete(rootId);
          continue;
        }

        const results = [];
        for (const cid of cids) {
          if (!convProbeCache.has(cid)) {
            const probeRes = await probeConv(cid, lsOrigin, csrfToken, convsDir, dirHealthy);
            if (!enabled || expectedGen !== generation) return;
            convProbeCache.set(cid, probeRes);
          }
          results.push(convProbeCache.get(cid));
        }

        const desiredAction = decideGroupLifecycleSync(group, results, strikes);
        if (!desiredAction) {
          busyRetries.delete(rootId);
          const curStrike = strikes.get(rootId) || 0;
          if (curStrike > 0 && curStrike < 3) {
            nextPendingRoots.add(rootId);
          }
          continue;
        }

        const targetConv = cids.length === 1 ? cids[0] : '';
        const bucketKey = `${targetConv}::${desiredAction}`;
        if (!actionBuckets.has(bucketKey)) {
          actionBuckets.set(bucketKey, {
            action: desiredAction,
            conversationId: targetConv,
            rootIds: [],
          });
        }
        const b = actionBuckets.get(bucketKey);
        if (!b.rootIds.includes(rootId)) {
          b.rootIds.push(rootId);
        }
      }

      const applyOutcomeToRoot = (rId, itemOk, itemBusy) => {
        if (itemOk) {
          strikes.delete(rId);
          busyRetries.delete(rId);
        } else if (itemBusy) {
          const tries = (busyRetries.get(rId) || 0) + 1;
          if (tries <= MAX_BUSY_RETRIES) {
            busyRetries.set(rId, tries);
            nextPendingRoots.add(rId);
          } else {
            busyRetries.delete(rId);
            strikes.delete(rId);
          }
        } else {
          // Permanent/non-busy cleanup failure: drop from fast retry and wait for next full scan
          strikes.delete(rId);
          busyRetries.delete(rId);
        }
      };

      for (const bucket of actionBuckets.values()) {
        if (!enabled || expectedGen !== generation) return;
        const reqPayload =
          bucket.rootIds.length === 1
            ? {
                sessionId: bucket.rootIds[0],
                action: bucket.action,
                conversationId: bucket.conversationId,
              }
            : {
                sessionIds: bucket.rootIds,
                sessionId: bucket.rootIds[0],
                action: bucket.action,
                conversationId: bucket.conversationId,
              };
        const res = await execCleanup(reqPayload);
        if (!enabled || expectedGen !== generation) return;

        if (res && Array.isArray(res.results) && res.results.length > 0) {
          const byId = new Map();
          for (const item of res.results) {
            if (item && item.session_id) byId.set(String(item.session_id), item);
            if (item && item.root_session_id) byId.set(String(item.root_session_id), item);
          }
          for (const rId of bucket.rootIds) {
            const it = byId.get(rId);
            if (it) {
              const isBusy =
                it.exit_code === 11 ||
                ['active_busy', 'remote_active', 'skipped_deadline'].includes(String(it.status || ''));
              applyOutcomeToRoot(rId, Boolean(it.ok), isBusy);
            } else {
              applyOutcomeToRoot(rId, Boolean(res.ok), Boolean(res.busy));
            }
          }
        } else {
          for (const rId of bucket.rootIds) {
            applyOutcomeToRoot(rId, Boolean(res && res.ok), Boolean(res && res.busy));
          }
        }
      }

      cycleValid = Boolean(enabled) && expectedGen === generation;
    } catch {
      // Never crash sidecar on background sync check; treat attempt as completed so polls don't hot-loop
      cycleValid = Boolean(enabled) && expectedGen === generation;
    } finally {
      running = false;
      if (!enabled) {
        clearScheduledTimer();
      } else if (pendingEnableWake) {
        pendingEnableWake = false;
        schedule(DEMAND_DELAY_MS, 'full');
      } else if (expectedGen === generation && cycleValid) {
        if (!isFast) {
          lastFullSyncFinishedAt = now();
        }
        const orderedPending = new Set();
        for (const rid of rootOrder) {
          if (nextPendingRoots.has(rid)) orderedPending.add(rid);
        }
        for (const rid of nextPendingRoots) {
          orderedPending.add(rid);
        }
        for (const k of Array.from(strikes.keys())) {
          if (!orderedPending.has(k)) strikes.delete(k);
        }
        for (const k of Array.from(busyRetries.keys())) {
          if (!orderedPending.has(k)) busyRetries.delete(k);
        }
        pendingRoots = orderedPending;
        if (pendingRoots.size > 0) {
          schedule(FAST_RETRY_DELAY_MS, 'fast');
        }
      }
    }
  }

  function start() {
    const s = loadSettings(getPaths());
    syncEnabled(Boolean(s.auto_sync_lifecycle), { fromBootstrap: true });
  }

  function noteStatePoll(currentSettings = null) {
    const s = currentSettings || loadSettings(getPaths());
    const wasNull = enabled === null;
    syncEnabled(Boolean(s.auto_sync_lifecycle), { fromBootstrap: false });
    if (wasNull || !enabled || running) return;
    if (now() - lastFullSyncFinishedAt >= FULL_SYNC_COOLDOWN_MS) {
      schedule(DEMAND_DELAY_MS, 'full');
    }
  }

  function getDebugSnapshot() {
    return {
      enabled,
      running,
      hasTimer: timer !== null,
      timerMode,
      generation,
      lastFullSyncFinishedAt,
      pendingRoots: Array.from(pendingRoots),
      strikes: Object.fromEntries(strikes.entries()),
      busyRetries: Object.fromEntries(busyRetries.entries()),
    };
  }

  return {
    start,
    noteStatePoll,
    syncEnabled,
    runCycle,
    getDebugSnapshot,
  };
}

function execFileTextAsync(file, args, opts = {}) {
  return new Promise((resolvePromise) => {
    try {
      execFile(
        file,
        args,
        Object.assign({ encoding: 'utf-8', maxBuffer: 512 * 1024 }, opts),
        (err, stdout, stderr) => {
          resolvePromise({
            status: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
            stdout: String(stdout || ''),
            stderr: String(stderr || ''),
            error: err || null,
          });
        }
      );
    } catch (syncErr) {
      resolvePromise({
        status: 1,
        stdout: '',
        stderr: String((syncErr && syncErr.message) || ''),
        error: syncErr,
      });
    }
  });
}

export async function cancelVerifiedActiveTurn(
  payload = {},
  paths = resolveDataPaths(),
  pidCheck = isPidAlive,
  hooks = {}
) {
  const reqDid = String(payload.dispatchId || '').trim();
  const reqConv = String(payload.conversationId || '').trim();
  const enforceScope = Boolean(payload.enforceConversationScope || reqConv);
  if (enforceScope && !isValidConversationId(reqConv)) {
    return { ok: false, error: '未识别到当前会话上下文，拒绝跨会话终止' };
  }
  const active = enforceScope
    ? readActiveTurnForConversation(reqConv, new Set(), paths, pidCheck)
    : readActiveTurn(new Set(), paths, pidCheck);
  if (!active || !active.pid) {
    return { ok: false, error: '当前会话没有正在运行的协同任务' };
  }
  if (!reqDid || !active.dispatchId || reqDid !== active.dispatchId) {
    return { ok: false, error: '该任务已结束或调度标识不匹配' };
  }
  const targetActiveFile = active._activeFilePath || paths.activeFile;
  const targetLockFile = active._lockFilePath || paths.lockFile;
  if (!targetLockFile || !existsSync(targetLockFile)) {
    return { ok: false, error: '未检测到活动调度锁' };
  }
  const lockRaw = readLockMetadataSafe(targetLockFile);
  if (!lockRaw) {
    return { ok: false, error: '读取调度锁失败' };
  }
  const mPid = lockRaw.match(/\bpid=(\d+)/);
  const mDid = lockRaw.match(/\bdispatch_id=([^\s]+)/);
  if (!mPid || Number(mPid[1]) !== active.pid) {
    return { ok: false, error: '锁持有进程与活动记录不一致，拒绝误杀' };
  }
  if (!mDid || mDid[1] !== active.dispatchId) {
    return { ok: false, error: '调度 ID 不匹配，拒绝误杀' };
  }

  const childEnv = buildCleanChildEnv();
  const safeDid = String(active.dispatchId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  const writeCoopCancelMarker = () => {
    if (!safeDid || !paths.activeDir) return;
    try {
      mkdirSync(paths.activeDir, { recursive: true });
      writeFileSync(join(paths.activeDir, `cancel-${safeDid}.req`), `${Date.now()}\n`, 'utf-8');
    } catch {
      // best-effort marker; OS signal / taskkill below still enforces termination
    }
  };

  const lockStillOwnedByActive = () => {
    const latestLock = readLockMetadataSafe(targetLockFile);
    const mp = latestLock.match(/\bpid=(\d+)/);
    const md = latestLock.match(/\bdispatch_id=([^\s]+)/);
    return Boolean(mp && Number(mp[1]) === active.pid && md && md[1] === active.dispatchId);
  };
  const isSavingCancellation = () => {
    try {
      const curRaw = JSON.parse(readFileSync(targetActiveFile, 'utf-8'));
      return Boolean(
        curRaw &&
          curRaw.dispatch_id === active.dispatchId &&
          Number(curRaw.pid) === active.pid &&
          curRaw.state === 'cancelling'
      );
    } catch {
      return false;
    }
  };
  const sleep100ms =
    typeof hooks.onWaitTick === 'function'
      ? async () => await hooks.onWaitTick(100)
      : () =>
          new Promise((resolveWait) => {
            const t = setTimeout(resolveWait, 100);
            if (t && typeof t.unref === 'function') t.unref();
          });
  const waitCooperativeExit = async (maxTicks100ms, savingGraceTicks100ms = 25) => {
    for (let i = 0; i < maxTicks100ms && pidCheck(active.pid); i++) {
      await sleep100ms();
    }
    for (
      let g = 0;
      g < savingGraceTicks100ms && pidCheck(active.pid) && isSavingCancellation();
      g++
    ) {
      await sleep100ms();
    }
  };

  if (process.platform === 'win32') {
    const cmdLine =
      typeof hooks.inspectCmdLine === 'function'
        ? String((await hooks.inspectCmdLine(active.pid)) || '')
        : String(
            (
              await execFileTextAsync(
                'powershell.exe',
                [
                  '-NoProfile',
                  '-Command',
                  `(Get-CimInstance Win32_Process -Filter "ProcessId=${active.pid}").CommandLine`,
                ],
                { timeout: 3000, env: childEnv }
              )
            ).stdout || ''
          );
    if (!cmdLine.includes('council_dispatch.py') && !cmdLine.includes('codex_dispatch.py')) {
      return { ok: false, error: '进程命令行校验未通过，拒绝终止非调度进程' };
    }
    writeCoopCancelMarker();
    // Give Python up to 2.8s + 2.5s saving grace to cooperatively interrupt turn and archive partial history
    await waitCooperativeExit(28);
    if (pidCheck(active.pid) && lockStillOwnedByActive()) {
      const tk =
        typeof hooks.killProcess === 'function'
          ? await hooks.killProcess(active.pid)
          : await execFileTextAsync('taskkill', ['/F', '/PID', String(active.pid), '/T'], {
              timeout: 4000,
              env: childEnv,
            });
      if ((!tk || tk.status !== 0) && pidCheck(active.pid)) {
        return {
          ok: false,
          error: String((tk && (tk.stderr || tk.stdout)) || 'taskkill 执行失败').trim().slice(0, 160),
        };
      }
    }
  } else {
    const cmdLine =
      typeof hooks.inspectCmdLine === 'function'
        ? String((await hooks.inspectCmdLine(active.pid)) || '')
        : String(
            (
              await execFileTextAsync('ps', ['-p', String(active.pid), '-o', 'command='], {
                timeout: 2500,
                env: childEnv,
              })
            ).stdout || ''
          );
    if (!cmdLine.includes('council_dispatch.py') && !cmdLine.includes('codex_dispatch.py')) {
      return { ok: false, error: '进程命令行校验未通过，拒绝终止非调度进程' };
    }
    writeCoopCancelMarker();
    // Prefer cooperative cancel marker first (800ms + up to 2.5s saving grace); only send SIGTERM if still alive
    await waitCooperativeExit(8);
    if (pidCheck(active.pid) && lockStillOwnedByActive()) {
      try {
        if (typeof hooks.killProcess === 'function') {
          await hooks.killProcess(active.pid);
        } else {
          process.kill(active.pid, 'SIGTERM');
        }
      } catch (err) {
        if (!err || err.code !== 'ESRCH') {
          return { ok: false, error: String((err && err.message) || '发送终止信号失败') };
        }
      }
    }
  }
  invalidateRuntimeCaches();
  return { ok: true, dispatchId: active.dispatchId, pid: active.pid };
}

function writeAtomicQueueActionReq(paths, dispatchId, payloadObj) {
  const safeDid = String(dispatchId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  if (!safeDid || !paths || !paths.activeDir) {
    throw new Error('无效的调度标识，无法写入排队控制指令');
  }
  mkdirSync(paths.activeDir, { recursive: true });
  const target = join(paths.activeDir, `bypass-${safeDid}.req`);
  const tmp = join(
    paths.activeDir,
    `.bypass-${safeDid}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.tmp`
  );
  try {
    writeFileSync(tmp, `${JSON.stringify(payloadObj)}\n`, { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export async function handleQueuedTurnAction(
  payload = {},
  paths = resolveDataPaths(),
  pidCheck = isPidAlive,
  _deps = {}
) {
  const action = String(payload.action || '').trim();
  if (action !== 'bump_and_start' && action !== 'bypass_once') {
    return { ok: false, error: '不支持的排队操作类型' };
  }
  const reqDid = String(payload.dispatchId || '').trim();
  const reqConv = String(payload.conversationId || '').trim();
  const expectedAccountFp = String(payload.expectedAccountFp || '').trim();
  const enforceScope = Boolean(payload.enforceConversationScope || reqConv);
  if (enforceScope && !isValidConversationId(reqConv)) {
    return { ok: false, error: '未识别到当前会话上下文，拒绝执行排队操作' };
  }

  const active = enforceScope
    ? readActiveTurnForConversation(reqConv, new Set(), paths, pidCheck)
    : readActiveTurn(new Set(), paths, pidCheck);
  if (!active || !active.pid) {
    return { ok: false, error: '当前会话没有排队中的协同任务' };
  }
  if (!reqDid || !active.dispatchId || reqDid !== active.dispatchId) {
    return { ok: false, error: '该排队任务已变化或调度标识不匹配' };
  }

  const targetLockFile = active._lockFilePath || paths.lockFile;
  if (!targetLockFile || !existsSync(targetLockFile)) {
    return { ok: false, error: '未检测到活动调度锁' };
  }
  const lockRaw = readLockMetadataSafe(targetLockFile);
  if (!lockRaw) {
    return { ok: false, error: '读取调度锁失败' };
  }
  const mPid = lockRaw.match(/\bpid=(\d+)/);
  const mDid = lockRaw.match(/\bdispatch_id=([^\s]+)/);
  if (!mPid || Number(mPid[1]) !== active.pid || !mDid || mDid[1] !== active.dispatchId) {
    return { ok: false, error: '调度锁校验未通过，拒绝操作' };
  }

  if (active.state !== 'queued') {
    return { ok: true, alreadyStarted: true, dispatchId: active.dispatchId, message: '该任务已开始执行' };
  }

  if (Number(active.queueProtocol || 1) < 2) {
    return {
      ok: false,
      legacyProtocol: true,
      error: '该排队任务由旧版调度进程发起，请等待其自动出队；新发起的轮次将支持新版并发控制',
    };
  }

  const accountFp = String(active.queueAccountFp || active.accountFp || '').trim();
  if (!ACCOUNT_FP_SAFE_RE.test(accountFp)) {
    return { ok: false, error: '未识别到排队账号指纹，请刷新后重试' };
  }
  if (expectedAccountFp && expectedAccountFp !== accountFp) {
    return { ok: false, accountChanged: true, error: '排队账号已变化，请刷新后重试' };
  }

  // Hard physical 6-slot ceiling guard (using only slot-occupying live turns, never pre-flight probes)
  const allLive = listAllLiveActiveTurns(new Set(), paths, pidCheck);
  const liveRunningOnAcct = allLive.filter(
    (t) => occupiesAccountSlot(t) && String(t.accountFp || '').trim() === accountFp
  ).length;
  const observedRunning = Math.max(liveRunningOnAcct, Number(active.queueActiveCount || 0));
  if (observedRunning >= MAX_ACCOUNT_CONCURRENCY) {
    return {
      ok: false,
      atMaxCeiling: true,
      error: `该账号已达物理并发上限（${MAX_ACCOUNT_CONCURRENCY}/${MAX_ACCOUNT_CONCURRENCY}），请等待任一会话结束后自动启动`,
    };
  }

  try {
    writeAtomicQueueActionReq(paths, active.dispatchId, {
      action,
      account_fp: accountFp,
      dispatch_id: active.dispatchId,
      ts: Date.now(),
    });
  } catch (err) {
    return { ok: false, error: formatFriendlyCliError('', err, '发送排队启动指令失败') };
  }
  invalidateRuntimeCaches();
  return {
    ok: true,
    queuedCmd: true,
    action,
    dispatchId: active.dispatchId,
    accountFp,
    message:
      action === 'bump_and_start'
        ? '已请求调高该账号并发上限并立即启动本轮…'
        : '已请求仅本次插队启动，正在分配槽位…',
  };
}

const MAX_HANDOFF_RESPONSE_CHARS_POSIX = 24000;
const MAX_HANDOFF_RESPONSE_CHARS_WIN32 = 12000;
const MAX_CAPTURED_HEADER_CHARS = 16384;
const MAX_CAPTURED_BODY_CHARS = 48000;
const RETRY_OUTCOME_TTL_MS = 5 * 60 * 1000;

export function sliceSafeUtf16(str, maxUnits) {
  const s = String(str || '');
  if (s.length <= maxUnits) return s;
  let end = Math.max(0, maxUnits);
  if (end > 0) {
    const code = s.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return s.slice(0, end);
}

export function buildRetryHandoffMessage(
  sourceDispatchId,
  completedTurn,
  cliPrefix = '',
  options = {}
) {
  const newDid = String((completedTurn && completedTurn.dispatchId) || '').trim();
  const sid = String((completedTurn && completedTurn.sessionId) || '').trim();
  const rootSid = String((completedTurn && completedTurn.rootSessionId) || sid).trim();
  const mode = String((completedTurn && completedTurn.mode) || 'resume').trim();
  const phase = String((completedTurn && completedTurn.phase) || '').trim();
  const sandbox = String((completedTurn && completedTurn.sandbox) || 'read-only').trim();
  const model = String((completedTurn && completedTurn.model) || '').trim();
  const effort = String((completedTurn && completedTurn.effort) || '').trim();
  const account = String(
    (completedTurn && (completedTurn.accountLabel || (completedTurn.accountFp ? `#${completedTurn.accountFp}` : ''))) || ''
  ).trim();
  const rawResp = String((completedTurn && completedTurn.response) || '').trim();
  const historySaved = options.historySaved !== false;
  const compactOnly = Boolean(options.compactOnly);
  const defaultBudget =
    (options.platform || process.platform) === 'win32'
      ? MAX_HANDOFF_RESPONSE_CHARS_WIN32
      : MAX_HANDOFF_RESPONSE_CHARS_POSIX;
  const maxChars =
    typeof options.maxResponseChars === 'number' && options.maxResponseChars > 0
      ? options.maxResponseChars
      : defaultBudget;
  const showCmd = `${cliPrefix || 'python3 council_dispatch.py'} show --dispatch-id ${newDid}`;

  let bodyResp = '';
  if (compactOnly) {
    bodyResp = historySaved
      ? `[结果已保存至本地历史，完整回复请执行：${showCmd}]`
      : '';
  } else if (rawResp) {
    if (rawResp.length > maxChars) {
      bodyResp =
        `${sliceSafeUtf16(rawResp, maxChars)}\n\n` +
        (historySaved
          ? `[回复较长已截断，完整内容请执行：${showCmd}]`
          : '[回复较长已截断，且本次未写入本地历史]');
    } else {
      bodyResp = rawResp;
    }
  }

  const metaLines = [
    '[ModelCouncil 面板重试已完成] 用户已在右侧「模型议会」面板手动重试并完成了之前中断的 GPT 轮次，请立即接续主会话上次中断的任务进度，切勿中断任务或重复派发同一轮次。',
    '',
    '- retry_status: ok',
    `- source_dispatch_id: ${sourceDispatchId || 'unknown'}`,
    `- dispatch_id: ${newDid || 'unknown'}`,
    `- session_id: ${sid || 'unknown'}`,
    `- root_session_id: ${rootSid || 'unknown'}`,
    `- mode: ${mode}${phase ? ` | phase: ${phase}` : ''} | sandbox: ${sandbox}`,
    `- model: ${model || 'default'}${effort ? ` (effort=${effort})` : ''}${account ? ` | account: ${account}` : ''}`,
    `- history_saved: ${historySaved ? 'true' : 'false'}`,
  ];

  if (bodyResp) {
    metaLines.push('', '--- CODEX RESPONSE ---', bodyResp, '--- END CODEX RESPONSE ---');
  }

  metaLines.push(
    '',
    '[接续指令]',
    '1. 若主会话此前因额度满设置了 3 分钟等待定时器，本通知已自动唤醒主会话（无需再等待或重新执行 quota 轮询）。',
    historySaved
      ? `2. 若此前尚未处理 dispatch_id=${newDid || '本次重试'} 的结果，请直接吸收上述 GPT 回复，从上次断点继续推进剩余任务步骤（如继续下一轮交锋、conclude 落槌、代码修改验证或最终交付）。`
      : `2. 注意本轮未写入本地 history.jsonl（history_saved=false），请直接吸收上述完整 GPT 回复推进剩余步骤，切勿对本轮调用 conclude。`,
    `3. 若主会话已通过 wait 读取并处理过 dispatch_id=${newDid || '本次重试'}，请忽略本条重复通知；切勿重复重跑 source_dispatch_id=${sourceDispatchId || '原轮次'}。`
  );

  return metaLines.join('\n');
}

async function resolveConversationProjectId(conversationId, lsOrigin, csrfToken) {
  if (!lsOrigin || !csrfToken || !isValidConversationId(conversationId)) return '';
  try {
    const res = await fetch(`${lsOrigin}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'connect-protocol-version': '1',
        'x-antigravity-csrf-token': csrfToken,
        'x-codeium-csrf-token': csrfToken,
      },
      body: JSON.stringify({ conversationId }),
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return '';
    const body = await res.json();
    const conv = body && typeof body.conversation === 'object' ? body.conversation : body;
    const meta = conv && typeof conv.metadata === 'object' ? conv.metadata : null;
    return String((meta && (meta.projectId || meta.project_id)) || '').trim();
  } catch {
    return '';
  }
}

function isDefiniteArgTooLongError(err, stderr = '') {
  if (!err || err.killed) return false;
  const errCode = String(err.code || '').toUpperCase();
  if (errCode === 'ETIMEDOUT') return false;
  if (errCode === 'E2BIG' || errCode === 'ENAMETOOLONG') return true;
  // Never scan `err.message` broadly: Node's execFile embeds the full command line (including GPT
  // response text!) in `err.message`, so a reply discussing "E2BIG" must not trigger a resend.
  const safeStderr = String(stderr || '');
  if (/timed?\s*out/i.test(safeStderr)) return false;
  if (typeof err.code === 'number') {
    return /the command line is too long|argument list too long/i.test(safeStderr);
  }
  const syscall = String(err.syscall || '').toLowerCase();
  if (syscall.startsWith('spawn') && /E2BIG|ENAMETOOLONG|command line is too long/i.test(String(err.message || ''))) {
    return true;
  }
  return /the command line is too long|argument list too long/i.test(safeStderr);
}

export async function sendConversationResumeNotification(
  conversationId,
  message,
  { title = 'ModelCouncil 重试完成', env = process.env, execRunner = execFile } = {}
) {
  const cid = String(conversationId || '').trim();
  const msg = String(message || '').trim();
  if (!isValidConversationId(cid) || !msg) {
    return { ok: false, error: 'invalid_conversation_or_message' };
  }
  const lsOrigin = resolveLoopbackLsOrigin(env.ANTIGRAVITY_LS_ADDRESS || '');
  const csrfToken = String(env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsOrigin || !csrfToken) {
    return { ok: false, error: 'standalone_no_ls' };
  }

  const projectId = await resolveConversationProjectId(cid, lsOrigin, csrfToken);
  const exe = String(env.ANTIGRAVITY_AGENTAPI_EXE || '').trim();
  const file = exe || 'agentapi';
  const safeTitle = String(title || 'ModelCouncil 重试完成').replace(/[\r\n]/g, ' ').slice(0, 80);
  const safeMsg = msg.startsWith('-') ? `[ModelCouncil] ${msg}` : msg;
  const args = [
    ...(exe ? ['agentapi'] : []),
    'send-message',
    '--title',
    safeTitle,
    cid,
    safeMsg,
  ];
  const childEnv = Object.assign({}, env);
  if (projectId) {
    childEnv.ANTIGRAVITY_PROJECT_ID = projectId;
  }

  return await new Promise((resolvePromise) => {
    const resolveFailure = (err, stderr = '') => {
      resolvePromise({
        ok: false,
        argTooLong: isDefiniteArgTooLongError(err, stderr),
        error: formatFriendlyCliError(stderr, err, '通知主会话失败', '通知主会话超时'),
      });
    };
    try {
      execRunner(file, args, { timeout: 12000, env: childEnv, maxBuffer: 1024 * 1024 }, (err, _stdout, stderr) => {
        if (err) {
          resolveFailure(err, stderr);
          return;
        }
        resolvePromise({ ok: true, argTooLong: false, error: '' });
      });
    } catch (syncErr) {
      resolveFailure(syncErr, '');
    }
  });
}

function createStdoutTurnCollector() {
  const decoder = new StringDecoder('utf8');
  const MARKER_RE = /(?:^|\r?\n)--- CODEX RESPONSE ---\r?\n/;
  let inBody = false;
  let headerBuf = '';
  let bodyBuf = '';
  let bodyTruncated = false;

  const pushText = (text) => {
    if (!text) return;
    if (!inBody) {
      headerBuf += text;
      const m = MARKER_RE.exec(headerBuf);
      if (m) {
        const headPart = headerBuf.slice(0, m.index);
        const bodyPart = headerBuf.slice(m.index + m[0].length);
        headerBuf = headPart.length > MAX_CAPTURED_HEADER_CHARS ? headPart.slice(0, MAX_CAPTURED_HEADER_CHARS) : headPart;
        inBody = true;
        if (bodyPart.length > MAX_CAPTURED_BODY_CHARS) {
          bodyBuf = sliceSafeUtf16(bodyPart, MAX_CAPTURED_BODY_CHARS);
          bodyTruncated = true;
        } else {
          bodyBuf = bodyPart;
        }
      } else if (headerBuf.length > MAX_CAPTURED_HEADER_CHARS + 64) {
        // Keep the head (metadata lines live at the very top!) and a small tail overlap for marker split safety
        const tailOverlap = headerBuf.slice(-48);
        headerBuf = headerBuf.slice(0, MAX_CAPTURED_HEADER_CHARS) + '\n' + tailOverlap;
      }
    } else if (!bodyTruncated) {
      const remaining = MAX_CAPTURED_BODY_CHARS - bodyBuf.length;
      if (text.length > remaining) {
        bodyBuf += sliceSafeUtf16(text, remaining);
        bodyTruncated = true;
      } else {
        bodyBuf += text;
      }
    }
  };

  return {
    push(chunk) {
      if (chunk === null || chunk === undefined) return;
      const str = typeof chunk === 'string' ? chunk : decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      pushText(str);
    },
    finish() {
      const tail = decoder.end();
      if (tail) pushText(tail);
      return { header: headerBuf, body: bodyBuf, bodyTruncated };
    },
  };
}

function parseDispatchStdoutFields(headerText, bodyText = '') {
  const out = {
    status: '',
    reason: '',
    dispatchId: '',
    sessionId: '',
    rootSessionId: '',
    historySaved: null,
    response: '',
    error: '',
  };
  const s = String(headerText || '').replace(/\r\n/g, '\n');
  const mSt = s.match(/\[model-council\][^\n]*\bstatus=([a-zA-Z0-9_-]+)/);
  if (mSt) out.status = mSt[1];
  const mReason = s.match(/^reason:\s*(\S+)/m);
  if (mReason) out.reason = mReason[1].trim();
  const mDid = s.match(/^dispatch_id:\s*(\S+)/m);
  if (mDid) out.dispatchId = mDid[1].trim();
  const mSid = s.match(/^session_id:\s*(\S+)/m);
  if (mSid) out.sessionId = mSid[1].trim();
  const mRoot = s.match(/^root_session_id:\s*(\S+)/m);
  if (mRoot) out.rootSessionId = mRoot[1].trim();
  const mSaved = s.match(/^history_saved:\s*(true|false)\b/im);
  if (mSaved) out.historySaved = mSaved[1].toLowerCase() === 'true';
  const mErr = s.match(/^error:\s*(.+)$/m);
  if (mErr) out.error = mErr[1].trim();
  if (bodyText) {
    out.response = String(bodyText).replace(/\r\n/g, '\n').trim();
  } else {
    const marker = '--- CODEX RESPONSE ---\n';
    const mIdx = s.indexOf(marker);
    if (mIdx !== -1) {
      out.response = s.slice(mIdx + marker.length).trim();
    }
  }
  return out;
}

function findTurnRecordByDispatchId(paths, dispatchId, convId, pidCheck = isPidAlive) {
  if (!dispatchId) return null;
  invalidateRuntimeCaches();
  const { allSessions } = getParsedHistoryAndQuota(paths, pidCheck);
  for (const g of allSessions || []) {
    if (convId && !sessionMatchesConversation(g, convId)) continue;
    for (let i = (g.turns || []).length - 1; i >= 0; i--) {
      const t = g.turns[i];
      if (t && t.dispatchId === dispatchId) {
        return Object.assign({}, t, { rootSessionId: g.rootSessionId });
      }
    }
  }
  return null;
}

export function createBoardRetryController(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const getPaths =
    typeof deps.resolveDataPaths === 'function' ? deps.resolveDataPaths : resolveDataPaths;
  const pidCheck = typeof deps.isPidAlive === 'function' ? deps.isPidAlive : isPidAlive;
  const loadParsed =
    typeof deps.getParsedHistoryAndQuota === 'function'
      ? deps.getParsedHistoryAndQuota
      : (paths) => getParsedHistoryAndQuota(paths, pidCheck);
  const loadActiveForConv =
    typeof deps.readActiveTurnForConversation === 'function'
      ? deps.readActiveTurnForConversation
      : (cid, knownIds, paths) => readActiveTurnForConversation(cid, knownIds, paths, pidCheck);
  const spawnRetry =
    typeof deps.spawnRetry === 'function'
      ? deps.spawnRetry
      : (scriptArgs, convId) => {
          const launcher = resolvePythonLauncher();
          const fullArgs = [...launcher.baseArgs, DISPATCH_SCRIPT, ...scriptArgs];
          const childEnv = Object.assign(buildCleanChildEnv(), {
            ANTIGRAVITY_CONVERSATION_ID: convId,
          });
          return spawn(launcher.cmd, fullArgs, {
            env: childEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        };
  const notifyConversation =
    typeof deps.notifyConversation === 'function'
      ? deps.notifyConversation
      : sendConversationResumeNotification;
  const findSavedTurn =
    typeof deps.findTurnRecord === 'function'
      ? deps.findTurnRecord
      : (paths, did, cid) => findTurnRecordByDispatchId(paths, did, cid, pidCheck);
  const getCliPrefix =
    typeof deps.formatDispatchCliPrefix === 'function'
      ? deps.formatDispatchCliPrefix
      : formatDispatchCliPrefix;

  const inflightByConv = new Map();
  const lastOutcomeByConv = new Map();
  let seq = 1;

  function getStatusForConversation(convId) {
    const cid = String(convId || '').trim();
    if (!cid) return null;
    const inflight = inflightByConv.get(cid) || null;
    let outcome = lastOutcomeByConv.get(cid) || null;
    if (outcome && now() - outcome.ts > RETRY_OUTCOME_TTL_MS) {
      lastOutcomeByConv.delete(cid);
      outcome = null;
    }
    if (!inflight && !outcome) {
      return { inFlight: false, sourceDispatchId: '', lastOutcome: null };
    }
    return {
      inFlight: Boolean(inflight),
      sourceDispatchId: inflight ? inflight.sourceDispatchId : '',
      lastOutcome: outcome ? Object.assign({}, outcome) : null,
    };
  }

  function startRetry(payload = {}) {
    const cid = String(payload.conversationId || '').trim();
    const did = String(payload.dispatchId || '').trim();
    const allowWriteRetry = payload.allowWriteRetry === true;
    if (!isValidConversationId(cid)) {
      return { ok: false, error: '未识别到当前会话上下文，拒绝执行重试' };
    }
    if (!did) {
      return { ok: false, error: '缺少待重试轮次的调度标识' };
    }
    if (inflightByConv.has(cid)) {
      return { ok: false, busy: true, error: '当前会话已有重试任务正在运行，请稍候' };
    }

    const paths = getPaths();
    invalidateRuntimeCaches();
    const { allSessions, knownDispatchIds } = loadParsed(paths);
    const live = loadActiveForConv(cid, knownDispatchIds, paths);
    if (live) {
      return { ok: false, busy: true, error: '当前会话已有任务正在运行，请等待完成或先终止后再重试' };
    }

    let targetGroup = null;
    let targetTurn = null;
    for (const g of allSessions || []) {
      if (!sessionMatchesConversation(g, cid)) continue;
      const found = (g.turns || []).find((t) => t && t.dispatchId === did);
      if (found) {
        targetGroup = g;
        targetTurn = found;
        break;
      }
    }
    if (!targetGroup || !targetTurn) {
      return { ok: false, error: '未在当前会话中找到该记录，拒绝跨会话重试' };
    }
    if (targetGroup.archived || targetGroup.hidden) {
      return { ok: false, error: '该议题已归档，请先取消归档后再重试' };
    }
    if (targetTurn.isConclude || targetTurn.status === 'ok') {
      return { ok: false, error: '仅支持重试未完成或中断的轮次' };
    }
    if (!targetTurn.isLatestFailedTurn) {
      return { ok: false, error: '该轮次之后已有新的已完成轮次，无需重复重试' };
    }
    if (targetTurn.needsWriteConfirm && !allowWriteRetry) {
      return {
        ok: false,
        needsWriteConfirm: true,
        error: '该轮次拥有可写工作区权限且已启动执行，请确认后从断点接续重试',
      };
    }

    const scriptArgs = [
      'retry',
      '--dispatch-id',
      did,
      '--conversation',
      cid,
      '--initiated-by',
      'board_retry',
      '--no-record-preflight-quota',
      '--lock-timeout',
      '1.5',
    ];
    if (allowWriteRetry) {
      scriptArgs.push('--allow-write-retry');
    }

    let child = null;
    try {
      child = spawnRetry(scriptArgs, cid);
    } catch (err) {
      return {
        ok: false,
        error: formatFriendlyCliError('', err, '启动重试进程失败'),
      };
    }

    const token = `retry-${now()}-${seq++}`;
    const entry = {
      token,
      sourceDispatchId: did,
      startedAt: now(),
      pid: child && child.pid ? child.pid : 0,
    };
    inflightByConv.set(cid, entry);

    const stdoutCollector = createStdoutTurnCollector();
    const stderrDecoder = new StringDecoder('utf8');
    let stderrBuf = '';
    const appendBounded = (cur, chunk, limit = 32768) => {
      const str =
        typeof chunk === 'string'
          ? chunk
          : stderrDecoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const next = cur + str;
      return next.length > limit ? next.slice(next.length - limit) : next;
    };
    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => {
        stdoutCollector.push(chunk);
      });
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => {
        stderrBuf = appendBounded(stderrBuf, chunk, 32768);
      });
    }

    let settled = false;
    const finishRetry = async (exitCode, spawnErr = null) => {
      if (settled) return;
      settled = true;
      try {
        stderrBuf += stderrDecoder.end();
        const collected = stdoutCollector.finish();
        invalidateRuntimeCaches();

        if (spawnErr) {
          lastOutcomeByConv.set(cid, {
            id: token,
            ts: now(),
            ok: false,
            status: 'error',
            sourceDispatchId: did,
            newDispatchId: '',
            notified: false,
            message: `重试启动失败：${formatFriendlyCliError(stderrBuf, spawnErr, '进程异常')}`,
          });
          return;
        }

        const parsed = parseDispatchStdoutFields(collected.header, collected.body);
        const newDid = parsed.dispatchId || '';

        if (exitCode === 0) {
          const rawSavedTurn = newDid ? findSavedTurn(paths, newDid, cid) : null;
          // Only a confirmed completed record (`status === 'ok'` with non-empty response) may serve
          // as a persisted handoff source; never mistake a pre-write error guard snapshot for success!
          const verifiedSavedTurn =
            rawSavedTurn &&
            rawSavedTurn.status === 'ok' &&
            Boolean(String(rawSavedTurn.response || '').trim())
              ? rawSavedTurn
              : null;
          const historySaved = Boolean(verifiedSavedTurn) || parsed.historySaved === true;
          const fallbackResp = parsed.response || '';
          const effectiveResp =
            (verifiedSavedTurn && String(verifiedSavedTurn.response || '').trim()) || fallbackResp;
          const completeStdoutBody = Boolean(fallbackResp) && !collected.bodyTruncated;
          const platformForBudget = deps.platform || process.platform;
          const handoffBudget =
            platformForBudget === 'win32'
              ? MAX_HANDOFF_RESPONSE_CHARS_WIN32
              : MAX_HANDOFF_RESPONSE_CHARS_POSIX;
          const handoffTruncated = effectiveResp.length > handoffBudget;
          const canNotifySuccess = Boolean(
            newDid &&
              (verifiedSavedTurn ||
                (parsed.historySaved === true && Boolean(effectiveResp)) ||
                (completeStdoutBody && !handoffTruncated))
          );

          if (!canNotifySuccess) {
            lastOutcomeByConv.set(cid, {
              id: token,
              ts: now(),
              ok: false,
              status: 'incomplete_handoff',
              sourceDispatchId: did,
              newDispatchId: newDid,
              notified: false,
              message: 'GPT 执行已完成，但结果未能完整落盘或回传，请先核查面板记录后再继续（切勿盲目重复执行）',
            });
            return;
          }

          const handoffTurn = verifiedSavedTurn || {
            dispatchId: newDid,
            sessionId: parsed.sessionId || targetTurn.sessionId || '',
            rootSessionId: parsed.rootSessionId || targetGroup.rootSessionId || '',
            mode: targetTurn.mode || 'resume',
            phase: targetTurn.phase || '',
            sandbox: targetTurn.sandbox || 'read-only',
            model: targetTurn.model || targetGroup.model || '',
            effort: targetTurn.effort || targetGroup.effort || '',
            accountLabel: '',
            accountFp: '',
            response: effectiveResp,
          };
          const handoffMsg = buildRetryHandoffMessage(did, handoffTurn, getCliPrefix(), {
            historySaved,
            platform: platformForBudget,
          });
          let notifyRes = { ok: false, argTooLong: false, error: 'notify_failed' };
          try {
            notifyRes = await notifyConversation(cid, handoffMsg, {
              title: 'ModelCouncil 重试完成',
            });
          } catch (nErr) {
            notifyRes = {
              ok: false,
              argTooLong: isDefiniteArgTooLongError(nErr, ''),
              error: formatFriendlyCliError('', nErr, '通知主会话失败'),
            };
          }
          // Compact fallback ONLY on definite arg-length / spawn-limit failure when history is confirmed saved
          // (never re-send on ambiguous timeout where the first notification may already have been delivered).
          if ((!notifyRes || !notifyRes.ok) && historySaved && Boolean(notifyRes && notifyRes.argTooLong)) {
            const compactMsg = buildRetryHandoffMessage(did, handoffTurn, getCliPrefix(), {
              historySaved: true,
              compactOnly: true,
              platform: platformForBudget,
            });
            try {
              const fbRes = await notifyConversation(cid, compactMsg, {
                title: 'ModelCouncil 重试完成',
              });
              if (fbRes && fbRes.ok) {
                notifyRes = fbRes;
              }
            } catch {
              // keep original failure
            }
          }
          lastOutcomeByConv.set(cid, {
            id: token,
            ts: now(),
            ok: true,
            status: 'ok',
            sourceDispatchId: did,
            newDispatchId: newDid,
            notified: Boolean(notifyRes && notifyRes.ok),
            message:
              notifyRes && notifyRes.ok
                ? '重试完成，已自动通知左侧主会话继续'
                : '重试执行已完成，但自动通知左侧主会话失败，请切回主会话继续（勿重复重试）',
          });
          return;
        }

        if (exitCode === 10) {
          lastOutcomeByConv.set(cid, {
            id: token,
            ts: now(),
            ok: false,
            status: 'quota_exhausted',
            sourceDispatchId: did,
            newDispatchId: newDid,
            notified: false,
            message: '当前账号额度仍已满，请先切换 Codex 账号后再点击重试',
          });
          return;
        }

        if (exitCode === 130) {
          lastOutcomeByConv.set(cid, {
            id: token,
            ts: now(),
            ok: false,
            status: 'interrupted',
            sourceDispatchId: did,
            newDispatchId: newDid,
            notified: false,
            message: '已中止本次重试，可随时再次重试',
          });
          return;
        }

        if (exitCode === 11) {
          const isQueueTimeout = parsed.reason === 'queue_timeout' || parsed.status === 'timeout';
          lastOutcomeByConv.set(cid, {
            id: token,
            ts: now(),
            ok: false,
            status: isQueueTimeout ? 'queue_timeout' : 'busy',
            sourceDispatchId: did,
            newDispatchId: newDid,
            notified: false,
            message: isQueueTimeout
              ? '该账号并发排队超时，请稍后重试或在设置中调高并发上限'
              : '当前会话已有任务正在运行，请稍后再试',
          });
          return;
        }

        const failStatus = parsed.status || 'error';
        const nonHeartbeatStderr = String(stderrBuf || '')
          .split(/\r?\n/)
          .filter((l) => !/\[model-council\]\s*(?:started\s+mode=|\[\+\d+s\]\s*state=)/i.test(l))
          .join('\n')
          .trim();
        const detail = formatFriendlyCliError(parsed.error || nonHeartbeatStderr, null, '重试未完成');
        lastOutcomeByConv.set(cid, {
          id: token,
          ts: now(),
          ok: false,
          status: failStatus,
          sourceDispatchId: did,
          newDispatchId: newDid,
          notified: false,
          message:
            failStatus === 'timeout'
              ? '本次重试超时，已保留进度，可点击重试继续'
              : failStatus === 'already_superseded'
                ? '该轮次已由后续完成记录覆盖，无需重复重试'
                : `重试未完成：${detail}`,
        });
      } finally {
        if (inflightByConv.get(cid) === entry) {
          inflightByConv.delete(cid);
        }
      }
    };

    if (typeof child.on === 'function') {
      child.on('error', (err) => {
        void finishRetry(1, err);
      });
      child.on('close', (code) => {
        void finishRetry(typeof code === 'number' ? code : 1, null);
      });
    }

    return {
      ok: true,
      started: true,
      retryToken: token,
      sourceDispatchId: did,
    };
  }

  function getDebugSnapshot() {
    return {
      inflightCount: inflightByConv.size,
      inflightConvs: Array.from(inflightByConv.keys()),
      outcomesCount: lastOutcomeByConv.size,
    };
  }

  return {
    startRetry,
    getStatusForConversation,
    getDebugSnapshot,
  };
}

if (process.env.COUNCIL_BOARD_TEST !== '1' && process.env.CODEX_BOARD_TEST !== '1') {
  const { SidecarApp, Response } = await import('sidecar_sdk');
  const app = new SidecarApp();
  const lifecycleController = createLifecycleSyncController();
  const retryController = createBoardRetryController();

  app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));
  app.page(
    '/styles.css',
    () =>
      new Response(readFileSync(join(__dirname, 'styles.css'), 'utf-8'), {
        contentType: 'text/css; charset=utf-8',
      })
  );
  app.page(
    '/app.js',
    () =>
      new Response(readFileSync(join(__dirname, 'app.js'), 'utf-8'), {
        contentType: 'application/javascript; charset=utf-8',
      })
  );

  app.api(
    '/api/state',
    (data) => {
      const paths = resolveDataPaths();
      const bound = resolveBoundConversationId(data && data.conversationId, app.config.conversationId);
      const cid = bound.ok ? bound.conversationId : '';
      const res = buildBoardState(data && data.etag ? String(data.etag) : '', paths, isPidAlive, {
        conversationId: cid,
        strictConversationScope: true,
        retryStatus: cid ? retryController.getStatusForConversation(cid) : null,
      });
      lifecycleController.noteStatePoll(res.settings || readSettings(paths));
      return res;
    },
    'GET'
  );

  app.api(
    '/api/refresh-quota',
    async (data) =>
      await triggerQuotaRefresh(data && data.model ? String(data.model) : ''),
    'POST'
  );

  app.api(
    '/api/settings',
    async (data) =>
      await enqueueBoardSettingsUpdate(data || {}, (savedSettings) => {
        lifecycleController.syncEnabled(Boolean(savedSettings.auto_sync_lifecycle));
      }),
    'POST'
  );

  app.api(
    '/api/session-action',
    async (data) => {
      const bound = resolveBoundConversationId(data && data.conversationId, app.config.conversationId);
      if (!bound.ok) {
        return { ok: false, error: '请求会话标识与当前宿主会话不一致，已拒绝' };
      }
      return await runSessionCleanupAction(
        Object.assign({}, data || {}, { conversationId: bound.conversationId, enforceConversationScope: true }),
        'manual',
        '2.5'
      );
    },
    'POST'
  );

  app.api(
    '/api/cancel-active',
    async (data) => {
      const bound = resolveBoundConversationId(data && data.conversationId, app.config.conversationId);
      if (!bound.ok) {
        return { ok: false, error: '请求会话标识与当前宿主会话不一致，已拒绝' };
      }
      return await cancelVerifiedActiveTurn(
        Object.assign({}, data || {}, { conversationId: bound.conversationId, enforceConversationScope: true })
      );
    },
    'POST'
  );

  app.api(
    '/api/retry-turn',
    (data) => {
      const bound = resolveBoundConversationId(data && data.conversationId, app.config.conversationId);
      if (!bound.ok) {
        return { ok: false, error: '请求会话标识与当前宿主会话不一致，已拒绝' };
      }
      return retryController.startRetry(
        Object.assign({}, data || {}, { conversationId: bound.conversationId })
      );
    },
    'POST'
  );

  app.api(
    '/api/queue-action',
    async (data) => {
      const bound = resolveBoundConversationId(data && data.conversationId, app.config.conversationId);
      if (!bound.ok) {
        return { ok: false, error: '请求会话标识与当前宿主会话不一致，已拒绝' };
      }
      return await handleQueuedTurnAction(
        Object.assign({}, data || {}, { conversationId: bound.conversationId, enforceConversationScope: true })
      );
    },
    'POST'
  );

  lifecycleController.start();
  app.run();
}
