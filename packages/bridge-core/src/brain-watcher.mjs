/**
 * Real-time Antigravity Brain & Conversation Transcript Watcher.
 * Discovers sessions across Antigravity 2.0, Antigravity IDE, and Antigravity CLI:
 *   ~/.gemini/<surface>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *   ~/.gemini/<surface>/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl
 * Hydrates middle-truncated steps from `transcript_full.jsonl`, parses remote `agentapi`
 * user messages, tracks live Markdown artifacts, and emits step + artifact deltas.
 */
import { EventEmitter } from 'node:events';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cleanArgsObject,
  extractRemoteSystemPrompt,
  extractUserPrompt,
  parseAskQuestionAnswers,
  parseAskQuestionArgs,
  summarizeToolCall,
} from '@agy-remote/protocol';

const CONV_ID_RE = /^[a-z0-9-]{8,64}$/i;
const SUBAGENT_ID_PATTERNS = [
  /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi,
  /conversation:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi,
];
const ARTIFACT_MAX_BYTES = 8 * 1024 * 1024; // 8 MiB for large plans & architecture docs
const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MiB max per image transfer
const DEFAULT_IMAGE_CHUNK_BYTES = 240 * 1024; // 240 KiB raw -> ~320 KiB base64 JSON envelope
const JSONL_READ_CHUNK_BYTES = 256 * 1024; // 256 KiB streaming chunk size
const MAX_JSONL_LINE_BYTES = 16 * 1024 * 1024; // 16 MiB single JSONL line cap
const MAX_WS_ROOT_CACHE = 2000;
const MAX_PENDING_DELTA_STEPS = 200;
const MAX_RECENT_USER_STEPS = 8;
const COLD_RESET_DELTA_TAIL = 50;
const STOPPED_TTL_MS = 24 * 60 * 60 * 1000;
const IMAGE_MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.svg': 'image/svg+xml',
};

function normalizeFileUriOrPath(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  if (s.startsWith('<') && s.endsWith('>')) {
    s = s.slice(1, -1).trim();
  }
  const hashIdx = s.indexOf('#');
  if (hashIdx >= 0) s = s.slice(0, hashIdx);
  if (s.startsWith('file://')) {
    try {
      return fileURLToPath(s);
    } catch {
      return decodeURIComponent(s.replace(/^file:\/\//i, '').replace(/\?.*$/, ''));
    }
  }
  return s;
}

function getImageMimeType(filePath) {
  const ext = extname(String(filePath || '')).toLowerCase();
  return IMAGE_MIME_TYPES[ext] || '';
}

function extractStepMedia(obj) {
  const raw = Array.isArray(obj?.media) ? obj.media : [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rawUri =
      typeof item.uri === 'string'
        ? item.uri
        : typeof item.path === 'string'
          ? item.path
          : '';
    const filePath = normalizeFileUriOrPath(rawUri);
    const mimeType =
      (typeof item.mime_type === 'string' && item.mime_type.trim()) ||
      (typeof item.mimeType === 'string' && item.mimeType.trim()) ||
      getImageMimeType(filePath);
    if (!filePath && !rawUri) continue;
    if (mimeType && !mimeType.toLowerCase().startsWith('image/')) continue;
    if (!mimeType && !getImageMimeType(filePath)) continue;
    out.push({
      uri: rawUri || filePath,
      path: filePath,
      fileName: basename(filePath || rawUri),
      mimeType: mimeType || 'image/png',
    });
  }
  return out;
}
const WORKSPACE_ROOT_MARKERS = [
  '.git',
  'package.json',
  'pubspec.yaml',
  'Cargo.toml',
  'pyproject.toml',
  'go.mod',
  'CMakeLists.txt',
];
const ACTIVE_WS_RE = /Active Workspaces:\s*\r?\n-\s*([^\r\n]+)/;

function normalizePromptForDedup(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim();
}

function compactToolArgs(cleanArgs) {
  if (!cleanArgs || typeof cleanArgs !== 'object' || Array.isArray(cleanArgs)) {
    return {};
  }
  const out = {};
  const keys = Object.keys(cleanArgs);
  const limit = Math.min(keys.length, 16);
  for (let i = 0; i < limit; i++) {
    const k = keys[i];
    const v = cleanArgs[k];
    if (v === null || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    } else if (typeof v === 'string') {
      out[k] = v.length > 512 ? `${v.slice(0, 512)}…` : v;
    } else if (typeof v === 'object') {
      try {
        out[k] = JSON.stringify(v).length <= 1024 ? v : '[omitted]';
      } catch {
        out[k] = '[omitted]';
      }
    }
  }
  return out;
}

function mergeDeltaSteps(prevPending, updatedSteps, appendedSteps) {
  const bySeq = new Map();
  const push = (list) => {
    if (!Array.isArray(list)) return;
    for (const s of list) {
      if (s && Number.isFinite(s.seq)) {
        bySeq.set(s.seq, s);
      }
    }
  };
  push(prevPending);
  push(appendedSteps);
  push(updatedSteps);
  const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return merged.length > MAX_PENDING_DELTA_STEPS
    ? merged.slice(-MAX_PENDING_DELTA_STEPS)
    : merged;
}

/**
 * Checks whether an incoming Antigravity prompt duplicates a recently recorded mobile prompt
 * even when an intermediate tool-call / planner step appeared between `SYSTEM_MESSAGE` and its
 * `SYSTEM_SDK` echo. Matches 1-to-1 using `dedupConsumed`.
 */
function findRecentMobileMirrorStep(
  lastVisibleStepRef,
  recentMobileUserSteps,
  normalizedPrompt,
  curTs,
  { isSystemSdk = false } = {},
) {
  if (
    lastVisibleStepRef &&
    lastVisibleStepRef.role === 'user' &&
    !lastVisibleStepRef.dedupConsumed &&
    (lastVisibleStepRef.source === 'mobile' || isSystemSdk) &&
    lastVisibleStepRef.normalizedContent === normalizedPrompt &&
    Math.abs(curTs - lastVisibleStepRef.createdAtMs) <= 120_000
  ) {
    return lastVisibleStepRef;
  }

  if (!isSystemSdk) return null;

  for (let k = recentMobileUserSteps.length - 1; k >= 0; k--) {
    const rec = recentMobileUserSteps[k];
    if (Math.abs(curTs - rec.createdAtMs) > 120_000) break;
    if (
      !rec.dedupConsumed &&
      rec.source === 'mobile' &&
      rec.normalizedContent === normalizedPrompt
    ) {
      return rec;
    }
  }
  return null;
}

function isStepTruncated(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (Array.isArray(obj.truncated_fields) && obj.truncated_fields.length > 0) {
    return true;
  }
  if (typeof obj.content === 'string' && obj.content.includes('<truncated ')) {
    return true;
  }
  if (typeof obj.thinking === 'string' && obj.thinking.includes('<truncated ')) {
    return true;
  }
  if (Array.isArray(obj.tool_calls)) {
    for (const tc of obj.tool_calls) {
      if (tc?.name === 'ask_question') {
        const rawArgs = tc.args ? JSON.stringify(tc.args) : '';
        if (rawArgs.includes('<truncated ')) return true;
      }
    }
  }
  return false;
}

export class BrainWatcher extends EventEmitter {
  /**
   * @param {{
   *   brainRoots?: string[],
   *   pollIntervalMs?: number,
   *   maxHotSessions?: number,
   *   maxVisibleSteps?: number,
   *   fullSweepIntervalMs?: number,
   * }} [opts]
   */
  constructor(opts = {}) {
    super();
    this.customBrainRoots = opts.brainRoots || null;
    this.pollIntervalMs = opts.pollIntervalMs || 900;
    this.maxHotSessions = Math.max(1, Number(opts.maxHotSessions) || 24);
    this.maxVisibleSteps = Math.max(20, Number(opts.maxVisibleSteps) || 2000);
    this.fullSweepIntervalMs = Math.max(1000, Number(opts.fullSweepIntervalMs) || 15_000);
    this._cache = new Map();
    this._wsRootCache = new Map();
    this._subagentIds = new Set();
    this._subagentParents = new Map(); // subagentConvId -> parentConvId
    this._subagentsByParent = new Map(); // parentConvId -> Set<subagentConvId>
    this._stoppedSessions = new Map(); // convId -> { stoppedAtMs: number, stepCount: number }
    this._hotOrder = new Map(); // convId -> timestamp
    this._brainRootMtimes = new Map(); // brainRoot -> mtimeMs
    this._timer = null;
    this._lastScanAt = 0;
    this._lastFullSweepAt = 0;
    this._scheduledScanTimers = new Set();
  }

  /**
   * Schedules a deferred scan without cancelling earlier scheduled scans.
   */
  scheduleScan(delayMs = 250, { emitEvents = true, full = false, onlyConvId = '' } = {}) {
    const ms = Math.max(0, Number(delayMs) || 0);
    const timer = setTimeout(() => {
      this._scheduledScanTimers.delete(timer);
      this.scanNow(emitEvents, { full, onlyConvId });
    }, ms);
    timer.unref?.();
    this._scheduledScanTimers.add(timer);
    return timer;
  }

  /**
   * Explicitly marks `conversationId` (or `'*'` for all working sessions) as stopped (`idle`)
   * so stale/aborted transcripts never bounce back to `working` until a new user prompt arrives.
   */
  markSessionStopped(conversationId = '') {
    const now = Date.now();
    let changed = false;
    if (!conversationId || conversationId === '*') {
      for (const [id, entry] of this._cache.entries()) {
        this._stoppedSessions.set(id, { stoppedAtMs: now, stepCount: entry.stepCount });
        if (entry.summary.status === 'working') {
          entry.summary = { ...entry.summary, status: 'idle', lastActivity: 'Stopped' };
          changed = true;
        }
      }
      return changed;
    }
    if (!CONV_ID_RE.test(conversationId)) return false;
    const entry = this._cache.get(conversationId);
    this._stoppedSessions.set(conversationId, {
      stoppedAtMs: now,
      stepCount: entry ? entry.stepCount : -1,
    });
    if (entry && entry.summary.status === 'working') {
      entry.summary = { ...entry.summary, status: 'idle', lastActivity: 'Stopped' };
      changed = true;
    }
    return changed;
  }

  clearSessionStopped(conversationId = '') {
    if (!conversationId || conversationId === '*') {
      this._stoppedSessions.clear();
      return;
    }
    this._stoppedSessions.delete(conversationId);
  }

  _setWsRootCache(key, value) {
    if (this._wsRootCache.has(key)) {
      this._wsRootCache.delete(key);
    } else if (this._wsRootCache.size >= MAX_WS_ROOT_CACHE) {
      const oldest = this._wsRootCache.keys().next().value;
      if (oldest !== undefined) this._wsRootCache.delete(oldest);
    }
    this._wsRootCache.set(key, value);
  }

  _inferWorkspaceRoot(rawPath) {
    if (!rawPath || typeof rawPath !== 'string') return '';
    const norm = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
    const homeNorm = homedir().replace(/\\/g, '/').replace(/\/+$/, '');
    if (
      norm.length < 4 ||
      norm === homeNorm ||
      norm.startsWith(`${homeNorm}/.`) ||
      norm.startsWith(`${homeNorm}/Library/`) ||
      norm.includes('/.gemini/') ||
      norm.startsWith('/tmp/')
    ) {
      return '';
    }
    if (this._wsRootCache.has(norm)) {
      return this._wsRootCache.get(norm);
    }

    let cur = norm;
    try {
      if (existsSync(cur) && statSync(cur).isFile()) {
        cur = dirname(cur).replace(/\\/g, '/');
      }
    } catch {
      cur = dirname(cur).replace(/\\/g, '/');
    }

    let probe = cur;
    for (let depth = 0; depth < 8 && probe && probe !== '/' && probe !== homeNorm && !/^[A-Za-z]:$/.test(probe); depth++) {
      try {
        if (WORKSPACE_ROOT_MARKERS.some((m) => existsSync(join(probe, m)))) {
          this._setWsRootCache(norm, probe);
          return probe;
        }
      } catch {}
      const parent = dirname(probe).replace(/\\/g, '/');
      if (parent === probe) break;
      probe = parent;
    }

    const parts = cur.split('/');
    const fallback = parts.length >= 4 ? parts.slice(0, Math.min(5, parts.length)).join('/') : cur;
    this._setWsRootCache(norm, fallback);
    return fallback;
  }

  start() {
    if (this._timer) return;
    this.scanNow(false, { full: true });
    this._timer = setInterval(() => {
      const roots = this.discoverBrainRoots();
      let rootChanged = roots.length !== this._brainRootMtimes.size;
      if (!rootChanged) {
        for (const r of roots) {
          try {
            const m = statSync(r).mtimeMs;
            if (this._brainRootMtimes.get(r) !== m) {
              rootChanged = true;
              break;
            }
          } catch {
            rootChanged = true;
            break;
          }
        }
      }
      const isFullSweepDue =
        rootChanged ||
        this._cache.size <= 80 ||
        Date.now() - this._lastFullSweepAt >= this.fullSweepIntervalMs;
      this.scanNow(true, { full: isFullSweepDue });
    }, this.pollIntervalMs);
    this._timer.unref?.();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    for (const t of this._scheduledScanTimers) {
      clearTimeout(t);
    }
    this._scheduledScanTimers.clear();
  }

  _removeFromCache(convId) {
    const removed = this._cache.get(convId);
    this._cache.delete(convId);
    this._stoppedSessions.delete(convId);
    this._hotOrder.delete(convId);
    this._subagentIds.delete(convId);
    const parentId = this._subagentParents.get(convId);
    if (parentId) {
      this._subagentParents.delete(convId);
      const siblings = this._subagentsByParent.get(parentId);
      if (siblings) {
        siblings.delete(convId);
        if (siblings.size === 0) this._subagentsByParent.delete(parentId);
      }
    }
    const children = this._subagentsByParent.get(convId);
    if (children) {
      for (const childId of children) {
        if (this._subagentParents.get(childId) === convId) {
          this._subagentParents.delete(childId);
        }
      }
      this._subagentsByParent.delete(convId);
    }
    return removed;
  }

  _touchHotSession(convId) {
    if (!convId) return;
    if (this._hotOrder.has(convId)) {
      this._hotOrder.delete(convId);
    }
    this._hotOrder.set(convId, Date.now());
    const evictEntry = (id) => {
      const e = this._cache.get(id);
      if (e) {
        e.visibleSteps = [];
        e.stepsLoaded = false;
        e.unresolvedTruncated = [];
      }
      this._hotOrder.delete(id);
    };
    if (this._hotOrder.size > this.maxHotSessions) {
      for (const id of [...this._hotOrder.keys()]) {
        if (this._hotOrder.size <= this.maxHotSessions) break;
        if (id === convId) continue;
        const e = this._cache.get(id);
        if (e && e.summary?.status === 'working') continue;
        evictEntry(id);
      }
    }
    const hardCap = this.maxHotSessions * 2;
    if (this._hotOrder.size > hardCap) {
      for (const id of [...this._hotOrder.keys()]) {
        if (this._hotOrder.size <= hardCap) break;
        if (id === convId) continue;
        evictEntry(id);
      }
    }
  }

  _hydrateSessionDetail(convId, entry) {
    const logsDir = join(entry.convDir, '.system_generated', 'logs');
    const transcriptFile = join(logsDir, 'transcript.jsonl');
    const fullTranscriptFile = join(logsDir, 'transcript_full.jsonl');
    let st;
    try {
      st = statSync(transcriptFile);
    } catch {
      return entry;
    }
    let fullMtimeMs = 0;
    let fullSize = 0;
    if (existsSync(fullTranscriptFile)) {
      try {
        const fst = statSync(fullTranscriptFile);
        fullMtimeMs = fst.mtimeMs;
        fullSize = fst.size;
      } catch {}
    }
    const meta = {
      fullMtimeMs,
      fullSize,
      artifacts: entry.artifacts,
      artifactsKey: entry.artifactsKey,
      convDirMtimeMs: entry.convDirMtimeMs || 0,
    };
    const hydrated = this._parseConversation(
      convId,
      entry.convDir,
      transcriptFile,
      fullTranscriptFile,
      st,
      meta,
      null,
      { hydrateDetail: true },
    );
    if (!hydrated) return entry;
    hydrated.pendingDeltaEmit = entry.pendingDeltaEmit;
    hydrated.pendingDeltaSteps = entry.pendingDeltaSteps;
    this._cache.set(convId, hydrated);
    this._touchHotSession(convId);
    return hydrated;
  }

  discoverBrainRoots() {
    if (this.customBrainRoots) return this.customBrainRoots.filter((p) => existsSync(p));
    const geminiDir = join(homedir(), '.gemini');
    if (!existsSync(geminiDir)) return [];
    const roots = [];
    try {
      for (const entry of readdirSync(geminiDir)) {
        const candidate = join(geminiDir, entry, 'brain');
        if (existsSync(candidate)) roots.push(candidate);
      }
    } catch {}
    return roots;
  }

  /**
   * Scans brain directories (all, active subset, or a single conversation), updates modified
   * transcripts/artifacts, and emits explicit deltas if `emitEvents` is true.
   */
  scanNow(emitEvents = true, { full = true, onlyConvId = '' } = {}) {
    const cleanOnlyId = String(onlyConvId || '').trim();
    if (cleanOnlyId && !CONV_ID_RE.test(cleanOnlyId)) return;

    const roots = this.discoverBrainRoots();
    let listChanged = false;

    const processConversation = (convId, convDir) => {
      const logsDir = join(convDir, '.system_generated', 'logs');
      const transcriptFile = join(logsDir, 'transcript.jsonl');
      let st;
      try {
        st = statSync(transcriptFile);
      } catch {
        return false;
      }

      const fullTranscriptFile = join(logsDir, 'transcript_full.jsonl');
      let fullMtimeMs = 0;
      let fullSize = 0;
      if (existsSync(fullTranscriptFile)) {
        try {
          const fst = statSync(fullTranscriptFile);
          fullMtimeMs = fst.mtimeMs;
          fullSize = fst.size;
        } catch {}
      }

      const prev = this._cache.get(convId);
      const { artifacts, convDirMtimeMs } = this._listArtifacts(convDir, prev);
      const artifactsKey = artifacts
        .map((a) => `${a.fileName}:${a.sizeBytes}:${Math.trunc(a.updatedAtMs)}`)
        .join('|');

      if (
        prev &&
        prev.mtimeMs === st.mtimeMs &&
        prev.size === st.size &&
        prev.fullMtimeMs === fullMtimeMs &&
        prev.fullSize === fullSize &&
        prev.artifactsKey === artifactsKey
      ) {
        prev.convDirMtimeMs = convDirMtimeMs;
        prev.artifacts = artifacts;
        if (this._subagentIds.has(convId) && !prev.isSubagent && !prev.isUserRoot) {
          prev.isSubagent = true;
          prev.summary = { ...prev.summary, isSubagent: true };
          listChanged = true;
          return true;
        }
        let agedOut = false;
        if (!prev.isSubagent && prev.summary.status === 'working') {
          const latestMtimeMs = Math.max(st.mtimeMs, fullMtimeMs || 0);
          const isStopped = this._stoppedSessions.has(convId);
          const isAgedOut = Date.now() - latestMtimeMs >= 90_000;
          if (isStopped || isAgedOut) {
            prev.summary = {
              ...prev.summary,
              status: 'idle',
              lastActivity: isStopped ? 'Stopped' : prev.summary.lastActivity,
            };
            listChanged = true;
            agedOut = true;
          }
        }
        if (emitEvents && !prev.isSubagent && (prev.pendingDeltaEmit || agedOut)) {
          const deltaSteps = prev.pendingDeltaEmit ? (prev.pendingDeltaSteps || []) : [];
          prev.pendingDeltaEmit = false;
          prev.pendingDeltaSteps = [];
          this.emit('steps_delta', {
            conversationId: convId,
            summary: prev.summary,
            artifacts: prev.artifacts,
            steps: deltaSteps,
          });
        }
        return true;
      }

      const parsed = this._parseConversation(
        convId,
        convDir,
        transcriptFile,
        fullTranscriptFile,
        st,
        { fullMtimeMs, fullSize, artifacts, artifactsKey, convDirMtimeMs },
        prev,
      );
      if (!parsed) return false;

      if (emitEvents && prev && !parsed.isSubagent) {
        const deltaSteps = mergeDeltaSteps(
          prev.pendingDeltaSteps,
          parsed.updatedSteps,
          parsed.appendedVisibleSteps,
        );
        parsed.pendingDeltaEmit = false;
        parsed.pendingDeltaSteps = [];
        this._cache.set(convId, parsed);
        if (!parsed.isSubagent || !prev.isSubagent) {
          listChanged = true;
        }
        this.emit('steps_delta', {
          conversationId: convId,
          summary: parsed.summary,
          artifacts: parsed.artifacts,
          steps: deltaSteps,
        });
      } else {
        parsed.pendingDeltaSteps = prev
          ? mergeDeltaSteps(
              prev.pendingDeltaSteps,
              parsed.updatedSteps,
              parsed.appendedVisibleSteps,
            )
          : [];
        parsed.pendingDeltaEmit = Boolean(
          prev &&
            !parsed.isSubagent &&
            (prev.pendingDeltaEmit ||
              parsed.appendedVisibleSteps.length > 0 ||
              parsed.updatedSteps.length > 0 ||
              parsed.stepCount > prev.stepCount ||
              prev.artifactsKey !== artifactsKey ||
              prev.summary.status !== parsed.summary.status),
        );
        this._cache.set(convId, parsed);
        if (!parsed.isSubagent || (prev && !prev.isSubagent)) {
          listChanged = true;
        }
      }
      return true;
    };

    if (cleanOnlyId) {
      let found = false;
      for (const brainRoot of roots) {
        const convDir = join(brainRoot, cleanOnlyId);
        if (processConversation(cleanOnlyId, convDir)) {
          found = true;
          break;
        }
      }
      if (!found && this._cache.has(cleanOnlyId)) {
        const removed = this._removeFromCache(cleanOnlyId);
        if (!removed?.isSubagent) {
          listChanged = true;
        }
      }
      if (emitEvents && listChanged) {
        this.emit('sessions_updated', this.listSessions(50, { skipScan: true }));
      }
      return;
    }

    if (!full) {
      const targetIds = new Set();
      for (const id of this._hotOrder.keys()) targetIds.add(id);
      for (const [id, entry] of this._cache.entries()) {
        if (entry.summary.status === 'working' || entry.pendingDeltaEmit) {
          targetIds.add(id);
        }
      }
      const recentTop = [...this._cache.entries()]
        .filter(([, entry]) => !entry.isSubagent)
        .sort((a, b) => (b[1].summary.updatedAtMs || 0) - (a[1].summary.updatedAtMs || 0))
        .slice(0, 40);
      for (const [id] of recentTop) targetIds.add(id);

      for (const id of targetIds) {
        const prev = this._cache.get(id);
        let found = false;
        if (prev?.convDir && processConversation(id, prev.convDir)) {
          found = true;
        } else {
          for (const brainRoot of roots) {
            if (processConversation(id, join(brainRoot, id))) {
              found = true;
              break;
            }
          }
        }
        if (!found && prev) {
          const removed = this._removeFromCache(id);
          if (!removed?.isSubagent) {
            listChanged = true;
          }
        }
      }

      for (const id of targetIds) {
        const entry = this._cache.get(id);
        if (entry && this._subagentIds.has(id) && !entry.isSubagent && !entry.isUserRoot) {
          entry.isSubagent = true;
          entry.summary = { ...entry.summary, isSubagent: true };
          listChanged = true;
        }
      }

      this._lastScanAt = Date.now();
      if (emitEvents && listChanged) {
        this.emit('sessions_updated', this.listSessions(50, { skipScan: true }));
      }
      return;
    }

    const seenConvIds = new Set();
    const nextRootMtimes = new Map();

    for (const brainRoot of roots) {
      try {
        nextRootMtimes.set(brainRoot, statSync(brainRoot).mtimeMs);
      } catch {}
      let convIds = [];
      try {
        convIds = readdirSync(brainRoot).filter((name) => CONV_ID_RE.test(name));
      } catch {
        continue;
      }

      for (const convId of convIds) {
        const convDir = join(brainRoot, convId);
        if (processConversation(convId, convDir)) {
          seenConvIds.add(convId);
        }
      }
    }

    // Reconcile any cached parent/child subagent relationships discovered later in the same scan pass
    for (const [cachedId, entry] of this._cache.entries()) {
      if (this._subagentIds.has(cachedId) && !entry.isSubagent && !entry.isUserRoot) {
        entry.isSubagent = true;
        entry.summary = { ...entry.summary, isSubagent: true };
        listChanged = true;
      }
    }

    for (const cachedId of [...this._cache.keys()]) {
      if (!seenConvIds.has(cachedId)) {
        const removed = this._removeFromCache(cachedId);
        if (!removed?.isSubagent) {
          listChanged = true;
        }
      }
    }

    if (this._stoppedSessions.size > 200) {
      const cutoff = Date.now() - STOPPED_TTL_MS;
      for (const [id, info] of [...this._stoppedSessions.entries()]) {
        if ((info?.stoppedAtMs || 0) < cutoff) {
          this._stoppedSessions.delete(id);
        }
      }
    }

    this._brainRootMtimes = nextRootMtimes;
    const now = Date.now();
    this._lastFullSweepAt = now;
    this._lastScanAt = now;
    if (emitEvents && listChanged) {
      this.emit('sessions_updated', this.listSessions(50, { skipScan: true }));
    }
  }

  _scanSubagentIds(content, parentConvId) {
    if (typeof content !== 'string' || !content) return;
    for (const re of SUBAGENT_ID_PATTERNS) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(content)) !== null) {
        const subId = match[1];
        if (subId && subId !== parentConvId) {
          this._subagentIds.add(subId);
          if (!this._subagentParents.has(subId)) {
            this._subagentParents.set(subId, parentConvId);
            let children = this._subagentsByParent.get(parentConvId);
            if (!children) {
              children = new Set();
              this._subagentsByParent.set(parentConvId, children);
            }
            children.add(subId);
          }
        }
      }
    }
  }

  _countSubagents(parentConvId) {
    const children = this._subagentsByParent.get(parentConvId);
    if (!children || children.size === 0) return 0;
    let count = 0;
    for (const subId of children) {
      if (this._cache.has(subId)) count += 1;
    }
    return count;
  }

  _maybeScanForRead(skipScan) {
    if (skipScan) return;
    if (!this._timer) {
      this.scanNow(false);
    } else if (
      this._cache.size === 0 ||
      Date.now() - this._lastScanAt >= Math.max(this.pollIntervalMs * 2, 2000)
    ) {
      this.scanNow(false, { full: this._cache.size === 0 });
    }
  }

  listSubagents(parentConvId = '', { skipScan = false } = {}) {
    this._maybeScanForRead(skipScan);
    const cleanParent = String(parentConvId || '').trim();
    const out = [];
    if (cleanParent) {
      const children = this._subagentsByParent.get(cleanParent);
      if (children) {
        for (const subId of children) {
          const entry = this._cache.get(subId);
          if (!entry) continue;
          out.push({
            ...entry.summary,
            parentId: cleanParent,
          });
        }
      }
    } else {
      for (const [id, entry] of this._cache.entries()) {
        const parentId = this._subagentParents.get(id) || '';
        if (!entry.isSubagent && !parentId) continue;
        out.push({
          ...entry.summary,
          parentId,
        });
      }
    }
    return out.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
  }

  listSessions(limit = 50, { skipScan = false } = {}) {
    this._maybeScanForRead(skipScan);
    return [...this._cache.values()]
      .filter((entry) => !entry.isSubagent)
      .map((entry) => ({
        ...entry.summary,
        subagentCount: this._countSubagents(entry.summary.id),
      }))
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
      .slice(0, limit);
  }

  getSessionDetail(conversationId, maxSteps = 250) {
    if (!CONV_ID_RE.test(String(conversationId || ''))) return null;
    this.scanNow(false, { onlyConvId: conversationId });
    let entry = this._cache.get(conversationId);
    if (!entry) return null;
    if (!entry.stepsLoaded) {
      entry = this._hydrateSessionDetail(conversationId, entry);
    } else {
      this._touchHotSession(conversationId);
    }
    const childIds = this._subagentsByParent.get(conversationId);
    if (childIds) {
      for (const subId of [...childIds]) {
        this.scanNow(false, { onlyConvId: subId });
      }
    }
    const subagents = this.listSubagents(conversationId, { skipScan: true });
    const limit = Math.max(20, Math.min(2000, Number(maxSteps) || 250));
    const steps = entry.visibleSteps.slice(-limit);
    return {
      summary: {
        ...entry.summary,
        subagentCount: subagents.length,
      },
      artifacts: entry.artifacts,
      subagents,
      totalSteps: entry.stepCount,
      visibleStepCount: entry.visibleSteps.length,
      hasMoreSteps: entry.visibleSteps.length > steps.length,
      steps,
    };
  }

  setSessionModelOverride(conversationId, modelId) {
    const cleanId = String(conversationId || '').trim();
    const cleanModel = String(modelId || '').trim();
    if (!cleanId || !cleanModel) return false;
    const entry = this._cache.get(cleanId);
    if (!entry) return false;
    entry.lastModel = cleanModel;
    entry.summary = { ...entry.summary, model: cleanModel };
    this.emit('sessions_updated', this.listSessions(50, { skipScan: true }));
    return true;
  }

  getSessionWorkspaceHint(conversationId) {
    if (!CONV_ID_RE.test(String(conversationId || ''))) return '';
    const entry = this._cache.get(conversationId);
    return entry?.summary?.workspaceHint || '';
  }

  getArtifactContent(conversationId, fileName) {
    if (!CONV_ID_RE.test(String(conversationId || ''))) return null;
    const safeName = basename(String(fileName || ''));
    if (!safeName || safeName.startsWith('.') || safeName !== fileName) return null;
    this.scanNow(false, { onlyConvId: conversationId });
    const entry = this._cache.get(conversationId);
    if (!entry) return null;
    const fullPath = join(entry.convDir, safeName);
    if (!existsSync(fullPath)) return null;
    try {
      const st = statSync(fullPath);
      if (!st.isFile() || st.size > ARTIFACT_MAX_BYTES) return null;
      return {
        fileName: safeName,
        content: readFileSync(fullPath, 'utf-8'),
        updatedAtMs: st.mtimeMs,
      };
    } catch {
      return null;
    }
  }

  /**
   * Resolves `rawPath` (absolute path, `file://` URI, or relative filename inside session/workspace)
   * against authorized brain & workspace roots, enforcing verified image extensions and realpath containment.
   */
  resolveAllowedImagePath({ path: rawPath, conversationId = '', allowedWorkspaces = [] } = {}) {
    const normalized = normalizeFileUriOrPath(rawPath);
    if (!normalized) {
      return { ok: false, status: 400, error: 'Image path is required' };
    }

    const cleanConvId = String(conversationId || '').trim();
    if (cleanConvId && CONV_ID_RE.test(cleanConvId) && !this._cache.has(cleanConvId)) {
      this.scanNow(false, { onlyConvId: cleanConvId });
    }
    const convEntry =
      cleanConvId && CONV_ID_RE.test(cleanConvId) ? this._cache.get(cleanConvId) : null;

    const rawRootSet = new Set();
    for (const root of this.discoverBrainRoots()) {
      rawRootSet.add(root);
    }
    if (convEntry?.convDir) {
      rawRootSet.add(convEntry.convDir);
    }
    for (const entry of this._cache.values()) {
      if (entry.summary?.workspaceHint) {
        rawRootSet.add(entry.summary.workspaceHint);
        rawRootSet.add(join(entry.summary.workspaceHint, '.antigravity-uploads'));
      }
    }
    if (Array.isArray(allowedWorkspaces)) {
      for (const ws of allowedWorkspaces) {
        if (typeof ws === 'string' && ws.trim()) {
          const cleanWs = ws.trim();
          rawRootSet.add(cleanWs);
          rawRootSet.add(join(cleanWs, '.antigravity-uploads'));
        }
      }
    }

    const allowedRealRoots = [];
    const seenRoots = new Set();
    for (const r of rawRootSet) {
      try {
        const rr = realpathSync(r);
        if (!seenRoots.has(rr)) {
          seenRoots.add(rr);
          allowedRealRoots.push(rr);
        }
      } catch {}
    }

    const candidates = [];
    if (isAbsolute(normalized)) {
      candidates.push(normalized);
    } else {
      const searchBases = [];
      if (convEntry?.convDir) searchBases.push(convEntry.convDir);
      if (convEntry?.summary?.workspaceHint) searchBases.push(convEntry.summary.workspaceHint);
      if (Array.isArray(allowedWorkspaces)) {
        for (const ws of allowedWorkspaces) {
          if (typeof ws === 'string' && ws.trim()) searchBases.push(ws.trim());
        }
      }
      for (const baseDir of searchBases) {
        candidates.push(resolve(baseDir, normalized));
      }
    }

    let resolvedCandidate = '';
    for (const cand of candidates) {
      if (existsSync(cand)) {
        resolvedCandidate = cand;
        break;
      }
    }
    if (!resolvedCandidate) {
      return { ok: false, status: 404, error: 'Image file not found' };
    }

    let realFile = '';
    try {
      realFile = realpathSync(resolvedCandidate);
    } catch {
      return { ok: false, status: 404, error: 'Image file not accessible' };
    }

    const isInsideAllowedRoot = allowedRealRoots.some(
      (root) => realFile === root || realFile.startsWith(`${root}${sep}`),
    );
    if (!isInsideAllowedRoot) {
      return { ok: false, status: 403, error: 'Image path is outside authorized directories' };
    }

    const mimeType = getImageMimeType(realFile);
    if (!mimeType) {
      return { ok: false, status: 403, error: 'Unsupported image file extension' };
    }

    try {
      const st = statSync(realFile);
      if (!st.isFile()) {
        return { ok: false, status: 404, error: 'Image path is not a file' };
      }
      if (st.size <= 0 || st.size > MAX_IMAGE_BYTES) {
        return { ok: false, status: 413, error: 'Image file exceeds size limit' };
      }
      return {
        ok: true,
        path: realFile,
        fileName: basename(realFile),
        mimeType,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
      };
    } catch {
      return { ok: false, status: 404, error: 'Failed to stat image file' };
    }
  }

  readImageFile(opts = {}) {
    const resolved = this.resolveAllowedImagePath(opts);
    if (!resolved.ok) return resolved;
    try {
      const buffer = readFileSync(resolved.path);
      return {
        ...resolved,
        buffer,
      };
    } catch {
      return { ok: false, status: 500, error: 'Failed to read image file' };
    }
  }

  readImageChunk({
    path: rawPath,
    conversationId = '',
    allowedWorkspaces = [],
    chunkIndex = 0,
    chunkSize = DEFAULT_IMAGE_CHUNK_BYTES,
  } = {}) {
    const resolved = this.resolveAllowedImagePath({
      path: rawPath,
      conversationId,
      allowedWorkspaces,
    });
    if (!resolved.ok) return resolved;

    const safeChunkSize = Math.max(
      16,
      Math.min(512 * 1024, Math.floor(Number(chunkSize) || DEFAULT_IMAGE_CHUNK_BYTES)),
    );
    const totalBytes = resolved.sizeBytes;
    const totalChunks = Math.max(1, Math.ceil(totalBytes / safeChunkSize));
    const safeChunkIndex = Math.max(0, Math.min(totalChunks - 1, Math.floor(Number(chunkIndex) || 0)));
    const start = safeChunkIndex * safeChunkSize;
    const len = Math.max(0, Math.min(safeChunkSize, totalBytes - start));

    const buf = Buffer.allocUnsafe(len);
    let fd = null;
    try {
      fd = openSync(resolved.path, 'r');
      let offset = 0;
      while (offset < len) {
        const bytesRead = readSync(fd, buf, offset, len - offset, start + offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      return {
        ok: true,
        path: resolved.path,
        fileName: resolved.fileName,
        mimeType: resolved.mimeType,
        totalBytes,
        chunkSize: safeChunkSize,
        chunkIndex: safeChunkIndex,
        totalChunks,
        base64Data: buf.subarray(0, offset).toString('base64'),
      };
    } catch {
      return { ok: false, status: 500, error: 'Failed to read image chunk' };
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {}
      }
    }
  }

  /**
   * Streams a JSONL file in 256 KiB byte chunks, preserving UTF-8 across chunk boundaries,
   * dropping oversized lines (>16 MiB) while keeping raw line indices aligned, and handling
   * trailing EOF writes with or without `\n`.
   */
  _scanJsonlFileChunked(
    filePath,
    {
      startByteOffset = 0,
      endByteOffset = Infinity,
      startRawLineIdx = 0,
      endedWithoutNewline = false,
      onLine,
    },
  ) {
    let fd;
    let fileOffset = Math.max(0, startByteOffset);
    let consumedBytes = fileOffset;
    let rawIdx = Math.max(0, startRawLineIdx);
    let lastNewlineOffset = fileOffset;
    let lastNewlineLineCount = rawIdx;
    let outEndedWithoutNewline = endedWithoutNewline;

    try {
      fd = openSync(filePath, 'r');
    } catch {
      return null;
    }

    try {
      if (endedWithoutNewline && fileOffset < endByteOffset) {
        const probe = Buffer.allocUnsafe(1);
        const pn = readSync(fd, probe, 0, 1, fileOffset);
        if (pn === 1 && probe[0] === 10) {
          fileOffset += 1;
          consumedBytes = fileOffset;
          lastNewlineOffset = fileOffset;
          lastNewlineLineCount = rawIdx;
          outEndedWithoutNewline = false;
        }
      }

      const readBuf = Buffer.allocUnsafe(JSONL_READ_CHUNK_BYTES);
      let lineChunks = [];
      let lineByteLen = 0;
      let droppingLine = false;
      let stopped = false;

      while (fileOffset < endByteOffset && !stopped) {
        const maxRead = Number.isFinite(endByteOffset)
          ? Math.min(JSONL_READ_CHUNK_BYTES, endByteOffset - fileOffset)
          : JSONL_READ_CHUNK_BYTES;
        if (maxRead <= 0) break;
        const n = readSync(fd, readBuf, 0, maxRead, fileOffset);
        if (n <= 0) break;

        const chunkBaseOffset = fileOffset;
        fileOffset += n;
        let pos = 0;

        while (pos < n) {
          const nl = readBuf.indexOf(10, pos);
          const hasNl = nl !== -1 && nl < n;
          const sliceEnd = hasNl ? nl : n;
          const segLen = sliceEnd - pos;

          if (!droppingLine && segLen > 0) {
            if (lineByteLen + segLen > MAX_JSONL_LINE_BYTES) {
              lineChunks = [];
              lineByteLen = 0;
              droppingLine = true;
            } else {
              lineChunks.push(Buffer.from(readBuf.subarray(pos, sliceEnd)));
              lineByteLen += segLen;
            }
          }

          if (!hasNl) {
            break;
          }

          const nlAbsOffset = chunkBaseOffset + nl;
          if (droppingLine) {
            droppingLine = false;
            lineByteLen = 0;
            lineChunks = [];
          } else {
            const lineStr =
              lineChunks.length === 0
                ? ''
                : (lineChunks.length === 1 ? lineChunks[0] : Buffer.concat(lineChunks, lineByteLen))
                    .toString('utf-8')
                    .trim();
            lineChunks = [];
            lineByteLen = 0;
            if (lineStr) {
              const res = onLine({
                rawIdx,
                lineStr,
                hasNewline: true,
                lineEndOffset: nlAbsOffset + 1,
              });
              consumedBytes = nlAbsOffset + 1;
              rawIdx += 1;
              lastNewlineOffset = consumedBytes;
              lastNewlineLineCount = rawIdx;
              outEndedWithoutNewline = false;
              if (res === 'stop') {
                stopped = true;
                break;
              }
              pos = nl + 1;
              continue;
            }
          }
          consumedBytes = nlAbsOffset + 1;
          rawIdx += 1;
          lastNewlineOffset = consumedBytes;
          lastNewlineLineCount = rawIdx;
          outEndedWithoutNewline = false;
          pos = nl + 1;
        }
      }

      if (!stopped && !Number.isFinite(endByteOffset) && !droppingLine && lineByteLen > 0) {
        const lineStr = (
          lineChunks.length === 1 ? lineChunks[0] : Buffer.concat(lineChunks, lineByteLen)
        )
          .toString('utf-8')
          .trim();
        lineChunks = [];
        lineByteLen = 0;
        if (!lineStr) {
          consumedBytes = fileOffset;
          rawIdx += 1;
          outEndedWithoutNewline = true;
        } else {
          const res = onLine({
            rawIdx,
            lineStr,
            hasNewline: false,
            lineEndOffset: fileOffset,
          });
          if (res === 'incomplete') {
            outEndedWithoutNewline = false;
          } else {
            consumedBytes = fileOffset;
            rawIdx += 1;
            outEndedWithoutNewline = true;
          }
        }
      }

      return {
        consumedBytes,
        nextRawLineCount: rawIdx,
        lastNewlineOffset,
        lastNewlineLineCount,
        endedWithoutNewline: outEndedWithoutNewline,
      };
    } catch {
      return null;
    } finally {
      try {
        closeSync(fd);
      } catch {}
    }
  }

  /**
   * Hydrates truncated targets (`rawTargets` and/or `unresolvedTruncated`) from
   * `transcript_full.jsonl` via 256 KiB chunked streaming without loading the whole file.
   * Mutates `cursor.byteOffset` and `cursor.lineCount` after the forward pass even if
   * some targets remain unresolved.
   */
  _hydrateFromFullTranscriptChunked(targets, fullTranscriptFile, cursor) {
    if (!Array.isArray(targets) || targets.length === 0 || !existsSync(fullTranscriptFile)) {
      return Array.isArray(targets) ? targets : [];
    }

    let fullSize = 0;
    try {
      fullSize = statSync(fullTranscriptFile).size;
    } catch {
      return targets;
    }

    const unresolved = new Set(targets);
    const byRawIdx = new Map();
    const byStepTypeKey = new Map();
    const byStepKey = new Map();
    let minNeededRawIdx = Infinity;

    const addToMap = (map, key, item) => {
      let arr = map.get(key);
      if (!arr) {
        arr = [];
        map.set(key, arr);
      }
      arr.push(item);
    };
    const removeFromMap = (map, key, item) => {
      const arr = map.get(key);
      if (!arr) return;
      const idx = arr.indexOf(item);
      if (idx !== -1) arr.splice(idx, 1);
      if (arr.length === 0) map.delete(key);
    };

    for (const t of targets) {
      if (Number.isFinite(t.rawIdx)) {
        addToMap(byRawIdx, t.rawIdx, t);
      }
      const stKey = `${t.stepIndex}|${t.createdAt || ''}|${t.type || ''}`;
      addToMap(byStepTypeKey, stKey, t);
      const sKey = `${t.stepIndex}|${t.createdAt || ''}`;
      addToMap(byStepKey, sKey, t);
      if (!t.scannedFromZero && Number.isFinite(t.rawIdx) && t.rawIdx < minNeededRawIdx) {
        minNeededRawIdx = t.rawIdx;
      }
    }

    const removeTarget = (t) => {
      unresolved.delete(t);
      if (Number.isFinite(t.rawIdx)) {
        removeFromMap(byRawIdx, t.rawIdx, t);
      }
      removeFromMap(byStepTypeKey, `${t.stepIndex}|${t.createdAt || ''}|${t.type || ''}`, t);
      removeFromMap(byStepKey, `${t.stepIndex}|${t.createdAt || ''}`, t);
    };

    const matchLine = ({ rawIdx, lineStr }) => {
      let parsedObj;
      let parsedAttempted = false;
      const parseOnce = () => {
        if (!parsedAttempted) {
          parsedAttempted = true;
          try {
            parsedObj = JSON.parse(lineStr);
          } catch {
            parsedObj = null;
          }
        }
        return parsedObj;
      };

      const rawList = byRawIdx.get(rawIdx);
      if (rawList && rawList.length > 0) {
        const fullObj = parseOnce();
        if (fullObj && typeof fullObj === 'object') {
          for (const t of [...rawList]) {
            if (
              fullObj.step_index === t.stepIndex &&
              (!t.type || fullObj.type === t.type)
            ) {
              t.onMatch(fullObj);
              removeTarget(t);
            }
          }
        }
      }
      if (unresolved.size === 0) return 'stop';

      if (
        (byStepTypeKey.size > 0 || byStepKey.size > 0) &&
        (lineStr.includes('PLANNER_RESPONSE') ||
          lineStr.includes('USER_INPUT') ||
          lineStr.includes('SYSTEM_MESSAGE'))
      ) {
        const fullObj = parseOnce();
        if (fullObj && typeof fullObj === 'object') {
          const stKey = `${fullObj.step_index}|${fullObj.created_at || ''}|${fullObj.type || ''}`;
          const exactList = byStepTypeKey.get(stKey);
          if (exactList && exactList.length > 0) {
            for (const t of [...exactList]) {
              t.onMatch(fullObj);
              removeTarget(t);
            }
          }
          const sKey = `${fullObj.step_index}|${fullObj.created_at || ''}`;
          const compatList = byStepKey.get(sKey);
          if (compatList && compatList.length > 0) {
            for (const t of [...compatList]) {
              if (!t.type || !fullObj.type || fullObj.type === t.type) {
                t.onMatch(fullObj);
                removeTarget(t);
              }
            }
          }
        }
      }
      return unresolved.size === 0 ? 'stop' : undefined;
    };

    const canStartFromCursor =
      cursor &&
      cursor.byteOffset > 0 &&
      cursor.byteOffset <= fullSize &&
      cursor.lineCount <= minNeededRawIdx;
    const startOffset = canStartFromCursor ? cursor.byteOffset : 0;
    const startLine = canStartFromCursor ? cursor.lineCount : 0;

    const fwdRes = this._scanJsonlFileChunked(fullTranscriptFile, {
      startByteOffset: startOffset,
      startRawLineIdx: startLine,
      onLine: matchLine,
    });
    if (fwdRes && cursor) {
      cursor.byteOffset = fwdRes.lastNewlineOffset;
      cursor.lineCount = fwdRes.lastNewlineLineCount;
    }

    if (unresolved.size > 0) {
      if (startOffset > 0) {
        const needsBackfill = [...unresolved].some((t) => !t.scannedFromZero);
        if (needsBackfill) {
          this._scanJsonlFileChunked(fullTranscriptFile, {
            startByteOffset: 0,
            endByteOffset: startOffset,
            startRawLineIdx: 0,
            onLine: matchLine,
          });
        }
      }
      for (const t of unresolved) {
        t.scannedFromZero = true;
      }
    }

    return [...unresolved];
  }

  _mergeFullFields(compactObj, fullObj) {
    if (typeof fullObj.content === 'string') {
      compactObj.content = fullObj.content;
    }
    if (typeof fullObj.thinking === 'string') {
      compactObj.thinking = fullObj.thinking;
    }
    if (Array.isArray(fullObj.tool_calls)) {
      compactObj.tool_calls = fullObj.tool_calls;
    }
  }

  _mapPlannerToolCalls(rawTools, convDirNorm, state = null) {
    let hasQuestionPrompt = false;
    const toolCalls = rawTools.map((tc) => {
      const cleanArgs = cleanArgsObject(tc.args);
      if (state && tc.name === 'invoke_subagent') {
        state.pendingSubagentOutputScan = true;
      }
      const p =
        cleanArgs.Path ||
        cleanArgs.TargetFile ||
        cleanArgs.DirectoryPath ||
        cleanArgs.SearchPath ||
        '';
      const normPath = typeof p === 'string' ? p.replace(/\\/g, '/') : '';
      if (state && !state.workspaceHint && normPath.length > 3) {
        const inferred = this._inferWorkspaceRoot(normPath);
        if (inferred) state.workspaceHint = inferred;
      }

      let artifactFileName;
      let artifactSummary;
      if (
        (tc.name === 'write_file' || tc.name === 'edit_file') &&
        normPath.toLowerCase().endsWith('.md') &&
        (normPath.startsWith(`${convDirNorm}/`) || Boolean(cleanArgs.ArtifactMetadata))
      ) {
        const base = basename(normPath);
        if (base && !base.startsWith('.')) {
          artifactFileName = base;
          const rawMeta = cleanArgs.ArtifactMetadata;
          if (rawMeta && typeof rawMeta === 'object' && typeof rawMeta.Summary === 'string') {
            artifactSummary = rawMeta.Summary;
          } else if (typeof rawMeta === 'string') {
            try {
              const parsedMeta = JSON.parse(rawMeta);
              if (typeof parsedMeta?.Summary === 'string') {
                artifactSummary = parsedMeta.Summary;
              }
            } catch {}
          }
        }
      }

      let questionPrompt;
      if (tc.name === 'ask_question') {
        const parsedQuestions = parseAskQuestionArgs(cleanArgs);
        if (parsedQuestions.length > 0) {
          hasQuestionPrompt = true;
          questionPrompt = {
            questions: parsedQuestions,
            answers: [],
            answered: false,
          };
        }
      }

      const summary = summarizeToolCall(tc);
      const outTc = {
        name: tc.name || 'tool',
        summary,
        args: compactToolArgs(cleanArgs),
      };
      if (artifactFileName) outTc.artifactFileName = artifactFileName;
      if (artifactSummary) outTc.artifactSummary = artifactSummary;
      if (questionPrompt) outTc.questionPrompt = questionPrompt;
      return outTc;
    });
    return { toolCalls, hasQuestionPrompt };
  }

  _applyHydratedFullObj(
    existingStep,
    fullObj,
    convDirNorm,
    { canReopenPendingQuestion = false, resolvedAnswers = [] } = {},
  ) {
    const clonedStep = { ...existingStep };
    let reopenedQuestion = false;
    const fullType = fullObj?.type || '';

    if (fullType === 'USER_INPUT' && !String(fullObj.content || '').includes('[Message] timestamp=')) {
      clonedStep.content = extractUserPrompt(fullObj.content || '');
    } else if (fullType === 'SYSTEM_MESSAGE' || fullType === 'USER_INPUT') {
      const remote = extractRemoteSystemPrompt(fullObj.content || '');
      if (remote) {
        clonedStep.content = remote;
      }
    } else if (fullType === 'PLANNER_RESPONSE') {
      if (typeof fullObj.content === 'string') {
        clonedStep.content = fullObj.content.trim();
      }
      if (typeof fullObj.thinking === 'string') {
        clonedStep.thinking = fullObj.thinking.trim();
      }
      if (Array.isArray(fullObj.tool_calls)) {
        const { toolCalls, hasQuestionPrompt } = this._mapPlannerToolCalls(
          fullObj.tool_calls,
          convDirNorm,
        );
        const existingPrompts = Array.isArray(existingStep.toolCalls)
          ? existingStep.toolCalls.filter((tc) => tc?.questionPrompt)
          : [];
        let promptIdx = 0;
        clonedStep.toolCalls = toolCalls.map((tc) => {
          if (!tc.questionPrompt) return tc;
          const prevTc = existingPrompts[promptIdx++] || null;
          if (!canReopenPendingQuestion) {
            return {
              ...tc,
              questionPrompt: {
                ...tc.questionPrompt,
                answered: true,
                answers: prevTc?.questionPrompt?.answers?.length
                  ? prevTc.questionPrompt.answers
                  : (Array.isArray(resolvedAnswers) ? resolvedAnswers : []),
              },
            };
          }
          return tc;
        });
        if (canReopenPendingQuestion && hasQuestionPrompt) {
          reopenedQuestion = true;
        }
      }
    }

    return { clonedStep, reopenedQuestion };
  }

  _parseConversation(
    convId,
    convDir,
    transcriptFile,
    fullTranscriptFile,
    st,
    meta,
    prev = null,
    opts = {},
  ) {
    const transcriptReset =
      !prev ||
      !Number.isFinite(prev.parsedByteOffset) ||
      st.size < prev.parsedByteOffset ||
      st.size < prev.size ||
      (prev.ino && st.ino && prev.ino !== st.ino);
    const fullShrank = Boolean(prev?.fullSize > 0 && (meta.fullSize || 0) < prev.fullSize);
    const canReuseParsed = !transcriptReset && !fullShrank && st.size === prev.parsedByteOffset;
    const canAppend =
      !transcriptReset &&
      !fullShrank &&
      prev.parsedByteOffset > 0 &&
      st.size > prev.parsedByteOffset;

    const continuing = canReuseParsed || canAppend;
    const keepDetail = opts.hydrateDetail ? true : Boolean(prev?.stepsLoaded);
    const tailCap = continuing
      ? (keepDetail ? this.maxVisibleSteps : 0)
      : (keepDetail ? this.maxVisibleSteps : (prev ? COLD_RESET_DELTA_TAIL : 0));

    const convDirNorm = convDir.replace(/\\/g, '/').replace(/\/+$/, '');
    const fullCursor = continuing
      ? {
          byteOffset: prev.fullParsedByteOffset || 0,
          lineCount: prev.fullParsedLineCount || 0,
        }
      : { byteOffset: 0, lineCount: 0 };

    let parsedByteOffset = continuing ? prev.parsedByteOffset : 0;
    let rawLineCount = continuing ? (prev.rawLineCount || 0) : 0;
    let endedWithoutNewline = continuing ? Boolean(prev.endedWithoutNewline) : false;

    let stepCount = continuing ? (prev.stepCount || 0) : 0;
    let lastStepMeta = continuing ? (prev.lastStepMeta ? { ...prev.lastStepMeta } : null) : null;
    let title = continuing ? prev.title : '';
    let workspaceHint = continuing ? prev.workspaceHint : '';
    let lastActivity = continuing ? prev.lastActivity : '';
    let lastModel = continuing ? (prev.lastModel || '') : '';
    let totalInputTokens = continuing ? (prev.totalInputTokens || 0) : 0;
    let totalOutputTokens = continuing ? (prev.totalOutputTokens || 0) : 0;
    let totalCacheReadTokens = continuing ? (prev.totalCacheReadTokens || 0) : 0;
    let contextTokens = continuing ? (prev.contextTokens || 0) : 0;
    let pendingSubagentOutputScan = continuing ? Boolean(prev.pendingSubagentOutputScan) : false;
    let pendingQuestionStep = continuing ? prev.pendingQuestionStep || null : null;
    let isUserRoot = continuing ? Boolean(prev.isUserRoot) : false;
    let isSubagentStart = continuing ? Boolean(prev.isSubagentStart) : false;
    let sawFirstObj = continuing;

    const recentMobileUserSteps = continuing
      ? (prev.recentMobileUserSteps || []).map((r) => ({ ...r }))
      : [];
    let lastVisibleStepRef = null;
    if (continuing && prev.lastVisibleStepRef) {
      if (prev.lastVisibleStepRef.role === 'user') {
        lastVisibleStepRef =
          recentMobileUserSteps.find((r) => r.seq === prev.lastVisibleStepRef.seq) ||
          { ...prev.lastVisibleStepRef };
      } else {
        lastVisibleStepRef = { ...prev.lastVisibleStepRef };
      }
    }

    let visibleSteps = keepDetail && continuing ? [...(prev.visibleSteps || [])] : [];
    let activeVisibleList = visibleSteps;
    let unresolvedTruncated =
      keepDetail && continuing ? (prev.unresolvedTruncated || []).map((u) => ({ ...u })) : [];
    const appendedVisibleSteps = [];
    const updatedSteps = [];

    const resolvePendingQuestion = (answers = []) => {
      if (!pendingQuestionStep) return;
      const targetStep = pendingQuestionStep;
      if (!Array.isArray(targetStep.toolCalls)) {
        pendingQuestionStep = null;
        return;
      }
      const resolvedAnswers = Array.isArray(answers)
        ? answers.filter((a) => typeof a === 'string')
        : [];
      const nextToolCalls = targetStep.toolCalls.map((tc) => {
        if (!tc?.questionPrompt) return tc;
        return {
          ...tc,
          questionPrompt: {
            ...tc.questionPrompt,
            answered: true,
            answers:
              resolvedAnswers.length > 0 ? resolvedAnswers : (tc.questionPrompt.answers || []),
          },
        };
      });
      const clonedStep = { ...targetStep, toolCalls: nextToolCalls };
      if (activeVisibleList.length > 0) {
        const vIdx = activeVisibleList.findIndex((s) => s.seq === clonedStep.seq);
        if (vIdx !== -1) {
          activeVisibleList[vIdx] = clonedStep;
        }
      }
      if (continuing) {
        updatedSteps.push(clonedStep);
      }
      pendingQuestionStep = null;
    };

    const applyPrevUnresolvedMatches = (matches) => {
      if (matches.length === 0 || visibleSteps.length === 0) return;
      for (const { metaEntry, fullObj } of matches) {
        const vIdx = visibleSteps.findIndex((s) => s.seq === metaEntry.seq);
        if (vIdx === -1) continue;
        const existingStep = visibleSteps[vIdx];
        const hasAnsweredQuestion =
          Array.isArray(existingStep.toolCalls) &&
          existingStep.toolCalls.some((tc) => tc?.questionPrompt?.answered);
        const canReopenPendingQuestion =
          !hasAnsweredQuestion &&
          !metaEntry.askClosed &&
          ((pendingQuestionStep && pendingQuestionStep.seq === existingStep.seq) ||
            (!pendingQuestionStep && existingStep.seq === stepCount - 1));
        const { clonedStep, reopenedQuestion } = this._applyHydratedFullObj(
          existingStep,
          fullObj,
          convDirNorm,
          { canReopenPendingQuestion, resolvedAnswers: metaEntry.resolvedAnswers || [] },
        );
        visibleSteps[vIdx] = clonedStep;
        updatedSteps.push(clonedStep);
        if (clonedStep.role === 'user') {
          const uRec = recentMobileUserSteps.find((r) => r.seq === clonedStep.seq);
          if (uRec) {
            uRec.content = clonedStep.content;
            uRec.normalizedContent = normalizePromptForDedup(clonedStep.content);
          }
        }
        if (reopenedQuestion || pendingQuestionStep?.seq === clonedStep.seq) {
          pendingQuestionStep = clonedStep;
        }
      }
    };

    const canRetryPrevUnresolved =
      Boolean(prev?.stepsLoaded) &&
      Array.isArray(prev?.unresolvedTruncated) &&
      prev.unresolvedTruncated.length > 0 &&
      (meta.fullSize || 0) > (prev.fullSize || 0);

    const recordVisibleUserRef = (userStep, createdAt) => {
      const rec = {
        seq: userStep.seq,
        role: 'user',
        source: userStep.source || '',
        content: userStep.content,
        normalizedContent: normalizePromptForDedup(userStep.content),
        createdAtMs: Date.parse(createdAt) || 0,
        dedupConsumed: false,
      };
      recentMobileUserSteps.push(rec);
      if (recentMobileUserSteps.length > MAX_RECENT_USER_STEPS) {
        recentMobileUserSteps.shift();
      }
      lastVisibleStepRef = rec;
    };

    const processEntryObj = (obj, rawIdx, callbacks = {}) => {
      if (!sawFirstObj) {
        sawFirstObj = true;
        isUserRoot = Boolean(
          (obj.type === 'USER_INPUT' &&
            !String(obj.content || '').includes('[Message] timestamp=')) ||
            Boolean(extractRemoteSystemPrompt(obj.content || '')),
        );
        isSubagentStart = Boolean(
          !isUserRoot &&
            (obj.type === 'SYSTEM_MESSAGE' ||
              obj.source === 'SYSTEM' ||
              Number(obj.step_index) > 0 ||
              (obj.type === 'USER_INPUT' &&
                String(obj.content || '').includes('[Message] timestamp='))),
        );
        if (isSubagentStart) {
          this._subagentIds.add(convId);
        }
      }

      const type = obj.type || 'GENERIC';
      const seq = stepCount;
      const stepIndex = Number.isFinite(obj.step_index) ? obj.step_index : seq;
      const createdAt = obj.created_at || new Date(st.mtimeMs).toISOString();
      stepCount += 1;

      const emitStep = (stepObj, { hasToolCalls = false, isOrphanBgTaskNotice = false } = {}) => {
        lastStepMeta = {
          role: stepObj.role,
          type: stepObj.type,
          status: stepObj.status,
          createdAt: stepObj.createdAt,
          hasToolCalls,
          isOrphanBgTaskNotice,
        };
        if (stepObj.role !== 'tool_result') {
          if (stepObj.role === 'user') {
            recordVisibleUserRef(stepObj, createdAt);
          } else {
            lastVisibleStepRef = { role: stepObj.role, dedupConsumed: true };
          }
          callbacks.onVisibleStep?.(stepObj, rawIdx, type, stepIndex, createdAt);
        }
      };

      if (type === 'USER_INPUT' && !String(obj.content || '').includes('[Message] timestamp=')) {
        resolvePendingQuestion([]);
        callbacks.onInvalidateAsk?.([]);
        if (!workspaceHint && typeof obj.content === 'string') {
          const wsMatch = ACTIVE_WS_RE.exec(obj.content);
          if (wsMatch?.[1]) {
            workspaceHint = wsMatch[1].trim().replace(/\\/g, '/').replace(/\/+$/, '');
          }
        }
        const cleanPrompt = extractUserPrompt(obj.content || '');
        if (!title && cleanPrompt) {
          title = cleanPrompt.split('\n')[0].slice(0, 90);
        }
        const curTs = Date.parse(createdAt) || 0;
        const normalizedPrompt = normalizePromptForDedup(cleanPrompt);
        const mirroredStep = findRecentMobileMirrorStep(
          lastVisibleStepRef,
          recentMobileUserSteps,
          normalizedPrompt,
          curTs,
          { isSystemSdk: obj.source === 'SYSTEM_SDK' },
        );
        if (mirroredStep) {
          mirroredStep.dedupConsumed = true;
          emitStep({
            seq,
            stepIndex,
            role: 'tool_result',
            type,
            status: obj.status || 'DONE',
            createdAt,
            content: cleanPrompt,
          });
        } else {
          const userStep = {
            seq,
            stepIndex,
            role: 'user',
            type,
            status: obj.status || 'DONE',
            createdAt,
            content: cleanPrompt,
          };
          const userMedia = extractStepMedia(obj);
          if (userMedia.length > 0) {
            userStep.media = userMedia;
          }
          if (obj.source === 'SYSTEM_SDK') {
            userStep.source = 'mobile';
          }
          emitStep(userStep);
          lastActivity = 'User prompt received';
        }
      } else if (type === 'SYSTEM_MESSAGE' || type === 'USER_INPUT') {
        const remotePrompt = extractRemoteSystemPrompt(obj.content || '');
        if (remotePrompt) {
          resolvePendingQuestion([]);
          callbacks.onInvalidateAsk?.([]);
          if (!title) {
            title = remotePrompt.split('\n')[0].slice(0, 90);
          }
          const curTs = Date.parse(createdAt) || 0;
          const normalizedRemote = normalizePromptForDedup(remotePrompt);
          const duplicateStep = findRecentMobileMirrorStep(
            lastVisibleStepRef,
            recentMobileUserSteps,
            normalizedRemote,
            curTs,
            { isSystemSdk: true },
          );
          if (duplicateStep) {
            duplicateStep.dedupConsumed = true;
            emitStep({
              seq,
              stepIndex,
              role: 'tool_result',
              type,
              status: obj.status || 'DONE',
              createdAt,
              content: remotePrompt,
            });
          } else {
            emitStep({
              seq,
              stepIndex,
              role: 'user',
              type: 'USER_INPUT',
              source: 'mobile',
              status: obj.status || 'DONE',
              createdAt,
              content: remotePrompt,
            });
            lastActivity = 'Mobile prompt received';
          }
        } else {
          if (pendingSubagentOutputScan) {
            this._scanSubagentIds(obj.content, convId);
          }
          const snippet = typeof obj.content === 'string' ? obj.content.slice(0, 1200) : '';
          emitStep(
            {
              seq,
              stepIndex,
              role: 'tool_result',
              type,
              status: obj.status || 'DONE',
              createdAt,
              content: snippet,
            },
            {
              isOrphanBgTaskNotice: type === 'SYSTEM_MESSAGE' && snippet.includes('finished with result:'),
            },
          );
        }
      } else if (type === 'PLANNER_RESPONSE') {
        resolvePendingQuestion([]);
        callbacks.onInvalidateAsk?.([]);
        if (typeof obj.model === 'string') {
          const mClean = obj.model.trim();
          if (mClean && mClean !== '\\') {
            lastModel = mClean;
          }
        }
        const rawTools = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
        const plannerState = { pendingSubagentOutputScan: false, workspaceHint };
        const { toolCalls, hasQuestionPrompt } = this._mapPlannerToolCalls(
          rawTools,
          convDirNorm,
          plannerState,
        );
        pendingSubagentOutputScan = plannerState.pendingSubagentOutputScan;
        workspaceHint = plannerState.workspaceHint;

        if (toolCalls.length > 0) {
          lastActivity = toolCalls[toolCalls.length - 1].summary;
        } else if (obj.content) {
          lastActivity = 'Replied';
        }

        const inTok = Number(obj.input_tokens) || 0;
        const outTok = Number(obj.output_tokens) || 0;
        const cacheTok =
          Number(obj.cache_read_input_tokens ?? obj.cache_read_tokens ?? obj.cached_tokens) || 0;
        totalInputTokens += inTok;
        totalOutputTokens += outTok;
        totalCacheReadTokens += cacheTok;
        if (inTok + cacheTok > 0) {
          contextTokens = inTok + cacheTok;
        }

        const plannerMedia = extractStepMedia(obj);
        const assistantStep = {
          seq,
          stepIndex,
          role: 'assistant',
          type,
          status: obj.status || 'DONE',
          createdAt,
          thinking: typeof obj.thinking === 'string' ? obj.thinking.trim() : '',
          content: typeof obj.content === 'string' ? obj.content.trim() : '',
          toolCalls,
          ...(plannerMedia.length > 0 ? { media: plannerMedia } : {}),
          tokens: {
            input: inTok,
            output: outTok,
            cacheRead: cacheTok,
          },
        };
        emitStep(assistantStep, { hasToolCalls: toolCalls.length > 0 });
        if (hasQuestionPrompt) {
          pendingQuestionStep = assistantStep;
        } else if (
          callbacks.onTruncatedAsk &&
          isStepTruncated(obj) &&
          rawTools.some((tc) => tc?.name === 'ask_question')
        ) {
          callbacks.onTruncatedAsk(assistantStep, {
            rawIdx,
            seq,
            stepIndex,
            type,
            createdAt,
          });
        }
      } else {
        // Tool execution output / system event
        if (
          typeof obj.content === 'string' &&
          (pendingQuestionStep !== null || callbacks.hasPendingTruncatedAsk?.())
        ) {
          const parsedAnswers = parseAskQuestionAnswers(obj.content);
          if (parsedAnswers.some((a) => a.trim().length > 0)) {
            if (pendingQuestionStep !== null) {
              resolvePendingQuestion(parsedAnswers);
            }
            callbacks.onInvalidateAsk?.(parsedAnswers);
          }
        }
        if (pendingSubagentOutputScan) {
          this._scanSubagentIds(obj.content, convId);
        }
        const media = extractStepMedia(obj);
        const snippet = typeof obj.content === 'string' ? obj.content.slice(0, 1200) : '';
        if (media.length > 0) {
          lastActivity = media.length === 1 ? `Image: ${media[0].fileName}` : `${media.length} images`;
          emitStep({
            seq,
            stepIndex,
            role: 'assistant',
            type: type && type !== 'GENERIC' ? type : 'GENERATED_MEDIA',
            status: obj.status || 'DONE',
            createdAt,
            thinking: '',
            content: snippet,
            toolCalls: [],
            media,
          });
        } else {
          emitStep(
            {
              seq,
              stepIndex,
              role: 'tool_result',
              type,
              status: obj.status || 'DONE',
              createdAt,
              content: snippet,
            },
            {
              isOrphanBgTaskNotice: type === 'SYSTEM_MESSAGE' && snippet.includes('finished with result:'),
            },
          );
        }
      }
    };

    if (canReuseParsed) {
      if (canRetryPrevUnresolved) {
        const matchedPrev = [];
        const targets = prev.unresolvedTruncated.map((u) => {
          const t = {
            rawIdx: u.rawIdx,
            stepIndex: u.stepIndex,
            type: u.type,
            createdAt: u.createdAt,
            scannedFromZero: Boolean(u.scannedFromZero),
            metaEntry: u,
            onMatch: (fullObj) => matchedPrev.push({ metaEntry: u, fullObj }),
          };
          return t;
        });
        const remaining = this._hydrateFromFullTranscriptChunked(
          targets,
          fullTranscriptFile,
          fullCursor,
        );
        applyPrevUnresolvedMatches(matchedPrev);
        unresolvedTruncated = remaining.map((t) => ({
          ...t.metaEntry,
          scannedFromZero: Boolean(t.scannedFromZero),
        }));
      }
    } else if (canAppend) {
      const entries = [];
      const neededRawIndices = new Set();
      const scanRes = this._scanJsonlFileChunked(transcriptFile, {
        startByteOffset: prev.parsedByteOffset,
        startRawLineIdx: prev.rawLineCount || 0,
        endedWithoutNewline: Boolean(prev.endedWithoutNewline),
        onLine: ({ rawIdx, lineStr, hasNewline }) => {
          let obj;
          try {
            obj = JSON.parse(lineStr);
          } catch {
            return hasNewline ? undefined : 'incomplete';
          }
          entries.push({ rawIdx, obj });
          const t = obj.type || 'GENERIC';
          if (
            (t === 'PLANNER_RESPONSE' || t === 'USER_INPUT' || t === 'SYSTEM_MESSAGE') &&
            isStepTruncated(obj)
          ) {
            neededRawIndices.add(rawIdx);
          }
          return undefined;
        },
      });
      if (!scanRes) return null;
      parsedByteOffset = scanRes.consumedBytes;
      rawLineCount = scanRes.nextRawLineCount;
      endedWithoutNewline = scanRes.endedWithoutNewline;

      const combinedTargets = [];
      const matchedPrev = [];
      if (canRetryPrevUnresolved) {
        for (const u of prev.unresolvedTruncated) {
          const t = {
            kind: 'prev',
            rawIdx: u.rawIdx,
            stepIndex: u.stepIndex,
            type: u.type,
            createdAt: u.createdAt,
            scannedFromZero: Boolean(u.scannedFromZero),
            metaEntry: u,
            onMatch: (fullObj) => matchedPrev.push({ metaEntry: u, fullObj }),
          };
          combinedTargets.push(t);
        }
      }

      const newEntryTargets = [];
      for (const e of entries) {
        if (!neededRawIndices.has(e.rawIdx)) continue;
        const t = {
          kind: 'new',
          rawIdx: e.rawIdx,
          stepIndex: e.obj.step_index,
          type: e.obj.type || 'GENERIC',
          createdAt: e.obj.created_at || '',
          scannedFromZero: false,
          onMatch: (fullObj) => this._mergeFullFields(e.obj, fullObj),
        };
        combinedTargets.push(t);
        newEntryTargets.push(t);
      }

      const unresolvedNewRawIndices = new Set();
      if (combinedTargets.length > 0) {
        const remaining = this._hydrateFromFullTranscriptChunked(
          combinedTargets,
          fullTranscriptFile,
          fullCursor,
        );
        if (canRetryPrevUnresolved) {
          unresolvedTruncated = [];
        }
        for (const t of remaining) {
          if (t.kind === 'prev') {
            unresolvedTruncated.push({
              ...t.metaEntry,
              scannedFromZero: Boolean(t.scannedFromZero),
            });
          } else if (t.kind === 'new') {
            unresolvedNewRawIndices.add(t.rawIdx);
          }
        }
      }

      applyPrevUnresolvedMatches(matchedPrev);

      const getActiveTruncatedAskItem = () => {
        for (let i = unresolvedTruncated.length - 1; i >= 0; i -= 1) {
          const item = unresolvedTruncated[i];
          if (item.isTruncatedAsk && !item.askClosed && !item.resolvedAnswers?.length) {
            return item;
          }
        }
        return null;
      };

      for (const { rawIdx, obj } of entries) {
        processEntryObj(obj, rawIdx, {
          onVisibleStep: (stepObj, rIdx, origType, stepIndex, createdAt) => {
            appendedVisibleSteps.push(stepObj);
            if (keepDetail) {
              visibleSteps.push(stepObj);
              if (unresolvedNewRawIndices.has(rIdx)) {
                unresolvedTruncated.push({
                  seq: stepObj.seq,
                  rawIdx: rIdx,
                  stepIndex,
                  type: origType,
                  createdAt,
                  scannedFromZero: true,
                  isTruncatedAsk: false,
                  resolvedAnswers: [],
                  askClosed: false,
                });
              }
            }
          },
          hasPendingTruncatedAsk: () => getActiveTruncatedAskItem() !== null,
          onInvalidateAsk: (parsedAnswers = []) => {
            const hasAnswers = Array.isArray(parsedAnswers) && parsedAnswers.length > 0;
            const active = getActiveTruncatedAskItem();
            if (active && hasAnswers && !active.resolvedAnswers?.length) {
              active.resolvedAnswers = parsedAnswers;
            }
            for (const item of unresolvedTruncated) {
              if (item.isTruncatedAsk && !item.askClosed) {
                item.askClosed = true;
              }
            }
          },
          onTruncatedAsk: (_stepObj, askMeta) => {
            if (!keepDetail || !unresolvedNewRawIndices.has(askMeta.rawIdx)) return;
            const metaItem = unresolvedTruncated.find((u) => u.seq === askMeta.seq);
            if (metaItem) {
              metaItem.isTruncatedAsk = true;
              metaItem.resolvedAnswers = [];
              metaItem.askClosed = false;
            }
          },
        });
      }

      if (keepDetail && visibleSteps.length > this.maxVisibleSteps) {
        visibleSteps = visibleSteps.slice(-this.maxVisibleSteps);
        const minSeq = visibleSteps[0].seq;
        unresolvedTruncated = unresolvedTruncated.filter((u) => u.seq >= minSeq);
      }
    } else {
      // Full streaming parse (cold initial index, detail hydration, transcript reset, or fullShrank)
      const tailSteps = [];
      activeVisibleList = tailSteps;
      const tailTruncatedMeta = new Map();
      let lastTruncatedAskStep = null;
      let lastTruncatedAskMeta = null;

      const scanRes = this._scanJsonlFileChunked(transcriptFile, {
        startByteOffset: 0,
        startRawLineIdx: 0,
        onLine: ({ rawIdx, lineStr, hasNewline }) => {
          let obj;
          try {
            obj = JSON.parse(lineStr);
          } catch {
            return hasNewline ? undefined : 'incomplete';
          }
          const origType = obj.type || 'GENERIC';
          const truncated =
            (origType === 'PLANNER_RESPONSE' ||
              origType === 'USER_INPUT' ||
              origType === 'SYSTEM_MESSAGE') &&
            isStepTruncated(obj);

          processEntryObj(obj, rawIdx, {
            onVisibleStep: (stepObj, rIdx, tType, stepIndex, createdAt) => {
              if (tailCap > 0) {
                tailSteps.push(stepObj);
                if (truncated) {
                  tailTruncatedMeta.set(stepObj.seq, {
                    seq: stepObj.seq,
                    rawIdx: rIdx,
                    stepIndex,
                    type: tType,
                    createdAt,
                    scannedFromZero: false,
                    isTruncatedAsk: false,
                    resolvedAnswers: [],
                    askClosed: false,
                  });
                }
                while (tailSteps.length > tailCap) {
                  const dropped = tailSteps.shift();
                  tailTruncatedMeta.delete(dropped.seq);
                }
              }
            },
            hasPendingTruncatedAsk: () => lastTruncatedAskMeta !== null,
            onInvalidateAsk: (parsedAnswers = []) => {
              if (lastTruncatedAskMeta) {
                const metaItem = tailTruncatedMeta.get(lastTruncatedAskMeta.seq);
                if (metaItem) {
                  if (
                    Array.isArray(parsedAnswers) &&
                    parsedAnswers.length > 0 &&
                    !metaItem.resolvedAnswers?.length
                  ) {
                    metaItem.resolvedAnswers = parsedAnswers;
                  }
                  if (metaItem.isTruncatedAsk) {
                    metaItem.askClosed = true;
                  }
                }
              }
              lastTruncatedAskStep = null;
              lastTruncatedAskMeta = null;
            },
            onTruncatedAsk: (stepObj, askMeta) => {
              lastTruncatedAskStep = stepObj;
              lastTruncatedAskMeta = askMeta;
              const metaItem = tailTruncatedMeta.get(askMeta.seq);
              if (metaItem) {
                metaItem.isTruncatedAsk = true;
                metaItem.resolvedAnswers = [];
                metaItem.askClosed = false;
              }
            },
          });
          return undefined;
        },
      });
      if (!scanRes) return null;
      parsedByteOffset = scanRes.consumedBytes;
      rawLineCount = scanRes.nextRawLineCount;
      endedWithoutNewline = scanRes.endedWithoutNewline;

      if (tailCap > 0 && tailTruncatedMeta.size > 0) {
        const matchedTail = [];
        const targets = [...tailTruncatedMeta.values()].map((m) => ({
          rawIdx: m.rawIdx,
          stepIndex: m.stepIndex,
          type: m.type,
          createdAt: m.createdAt,
          scannedFromZero: false,
          metaEntry: m,
          onMatch: (fullObj) => matchedTail.push({ metaEntry: m, fullObj }),
        }));
        const remaining = this._hydrateFromFullTranscriptChunked(
          targets,
          fullTranscriptFile,
          fullCursor,
        );
        for (const { metaEntry, fullObj } of matchedTail) {
          const vIdx = tailSteps.findIndex((s) => s.seq === metaEntry.seq);
          if (vIdx === -1) continue;
          const existingStep = tailSteps[vIdx];
          const hasAnsweredQuestion =
            Array.isArray(existingStep.toolCalls) &&
            existingStep.toolCalls.some((tc) => tc?.questionPrompt?.answered);
          const canReopen =
            !hasAnsweredQuestion &&
            !metaEntry.askClosed &&
            ((pendingQuestionStep && pendingQuestionStep.seq === existingStep.seq) ||
              (!pendingQuestionStep && existingStep.seq === stepCount - 1));
          const { clonedStep, reopenedQuestion } = this._applyHydratedFullObj(
            existingStep,
            fullObj,
            convDirNorm,
            { canReopenPendingQuestion: canReopen, resolvedAnswers: metaEntry.resolvedAnswers || [] },
          );
          tailSteps[vIdx] = clonedStep;
          if (reopenedQuestion || pendingQuestionStep?.seq === clonedStep.seq) {
            pendingQuestionStep = clonedStep;
          }
          if (clonedStep.role === 'user') {
            const uRec = recentMobileUserSteps.find((r) => r.seq === clonedStep.seq);
            if (uRec) {
              uRec.content = clonedStep.content;
              uRec.normalizedContent = normalizePromptForDedup(clonedStep.content);
            }
          }
        }
        if (keepDetail) {
          unresolvedTruncated = remaining.map((t) => ({
            ...t.metaEntry,
            scannedFromZero: true,
          }));
        }
      } else if (
        tailCap === 0 &&
        lastTruncatedAskMeta &&
        lastTruncatedAskStep &&
        !pendingQuestionStep &&
        lastTruncatedAskMeta.seq === stepCount - 1
      ) {
        let matchedAskObj = null;
        this._hydrateFromFullTranscriptChunked(
          [
            {
              rawIdx: lastTruncatedAskMeta.rawIdx,
              stepIndex: lastTruncatedAskMeta.stepIndex,
              type: lastTruncatedAskMeta.type,
              createdAt: lastTruncatedAskMeta.createdAt,
              scannedFromZero: false,
              onMatch: (fullObj) => {
                matchedAskObj = fullObj;
              },
            },
          ],
          fullTranscriptFile,
          fullCursor,
        );
        if (matchedAskObj) {
          const { clonedStep, reopenedQuestion } = this._applyHydratedFullObj(
            lastTruncatedAskStep,
            matchedAskObj,
            convDirNorm,
            { canReopenPendingQuestion: true },
          );
          if (reopenedQuestion) {
            pendingQuestionStep = clonedStep;
          }
        }
      }

      if (keepDetail) {
        visibleSteps = tailSteps;
        if (prev) {
          appendedVisibleSteps.push(...tailSteps);
        }
      } else {
        visibleSteps = [];
        unresolvedTruncated = [];
        if (prev && tailSteps.length > 0) {
          appendedVisibleSteps.push(...tailSteps);
        }
      }
    }

    // Determine live conversation run status from newest step metadata & mtime recency
    const latestMtimeMs = Math.max(st.mtimeMs, meta.fullMtimeMs || 0);
    const stoppedInfo = this._stoppedSessions.get(convId);
    if (stoppedInfo !== undefined && lastStepMeta?.role === 'user') {
      const stepTs = Date.parse(lastStepMeta.createdAt || '') || latestMtimeMs;
      const isNewerUserStep =
        stoppedInfo.stepCount >= 0
          ? stepCount > stoppedInfo.stepCount
          : stepTs > stoppedInfo.stoppedAtMs;
      if (isNewerUserStep) {
        this._stoppedSessions.delete(convId);
      }
    }

    const hasPendingQuestion = pendingQuestionStep !== null;
    let status = 'idle';
    if (lastStepMeta) {
      if (lastStepMeta.status === 'ERROR') {
        status = 'error';
      } else if (!this._stoppedSessions.has(convId) && !hasPendingQuestion) {
        const ageMs = Date.now() - latestMtimeMs;
        const endedWithFinalReply =
          lastStepMeta.role === 'assistant' && !lastStepMeta.hasToolCalls;
        if (!endedWithFinalReply && !lastStepMeta.isOrphanBgTaskNotice && ageMs < 90_000) {
          status = 'working';
        }
      }
    }

    const artifactsInfo = meta.artifacts
      ? { artifacts: meta.artifacts, convDirMtimeMs: meta.convDirMtimeMs || 0 }
      : this._listArtifacts(convDir, prev);
    const artifacts = artifactsInfo.artifacts;
    const convDirMtimeMs = meta.convDirMtimeMs ?? artifactsInfo.convDirMtimeMs;
    const surface = basename(join(convDir, '..', '..')); // e.g. antigravity, antigravity-ide

    const isSubagent = !isUserRoot && (isSubagentStart || this._subagentIds.has(convId));

    const summary = {
      id: convId,
      title: title || `Session ${convId.slice(0, 8)}`,
      surface,
      status,
      stepCount,
      lastActivity: lastActivity || 'Idle',
      workspaceHint,
      workspaceName: workspaceHint ? basename(workspaceHint) : '',
      artifactCount: artifacts.length,
      updatedAtMs: latestMtimeMs,
      updatedAt: new Date(latestMtimeMs).toISOString(),
      isSubagent,
      parentId: this._subagentParents.get(convId) || '',
      subagentCount: this._countSubagents(convId),
      hasPendingQuestion,
      model: lastModel,
      tokens: {
        input: totalInputTokens,
        output: totalOutputTokens,
        cacheRead: totalCacheReadTokens,
        contextTokens,
        contextLimit: 1_000_000,
      },
    };

    return {
      convDir,
      convDirMtimeMs,
      isUserRoot,
      isSubagent,
      isSubagentStart,
      ino: st.ino || 0,
      mtimeMs: st.mtimeMs,
      size: st.size,
      parsedByteOffset,
      rawLineCount,
      endedWithoutNewline,
      fullParsedByteOffset: fullCursor.byteOffset,
      fullParsedLineCount: fullCursor.lineCount,
      unresolvedTruncated: keepDetail ? unresolvedTruncated : [],
      stepsLoaded: keepDetail,
      stepCount,
      lastStepMeta,
      recentMobileUserSteps,
      lastVisibleStepRef,
      pendingQuestionStep,
      title,
      workspaceHint,
      lastActivity,
      lastModel,
      totalInputTokens,
      totalOutputTokens,
      totalCacheReadTokens,
      contextTokens,
      pendingSubagentOutputScan,
      fullMtimeMs: meta.fullMtimeMs || 0,
      fullSize: meta.fullSize || 0,
      artifactsKey: meta.artifactsKey || '',
      visibleSteps: keepDetail ? visibleSteps : [],
      artifacts,
      summary,
      appendedVisibleSteps,
      updatedSteps,
      pendingDeltaEmit: prev ? Boolean(prev.pendingDeltaEmit) : false,
      pendingDeltaSteps: prev ? (prev.pendingDeltaSteps || []) : [],
    };
  }

  _listArtifacts(convDir, prev = null) {
    let dirMtimeMs = 0;
    try {
      dirMtimeMs = statSync(convDir).mtimeMs;
    } catch {
      return { artifacts: [], convDirMtimeMs: 0 };
    }
    if (prev && prev.convDirMtimeMs === dirMtimeMs && Date.now() - dirMtimeMs >= 2000) {
      if (prev.artifacts.length === 0) {
        return { artifacts: prev.artifacts, convDirMtimeMs: dirMtimeMs };
      }
      const refreshed = [];
      let allPresent = true;
      for (const a of prev.artifacts) {
        try {
          const st = statSync(join(convDir, a.fileName));
          if (!st.isFile()) {
            allPresent = false;
            break;
          }
          refreshed.push({
            ...a,
            sizeBytes: st.size,
            updatedAtMs: st.mtimeMs,
          });
        } catch {
          allPresent = false;
          break;
        }
      }
      if (allPresent) {
        refreshed.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
        return { artifacts: refreshed, convDirMtimeMs: dirMtimeMs };
      }
    }

    const out = [];
    try {
      for (const name of readdirSync(convDir)) {
        if (name.startsWith('.')) continue;
        const lower = name.toLowerCase();
        const isMd = lower.endsWith('.md');
        const mimeType = isMd ? 'text/markdown' : getImageMimeType(name);
        if (!isMd && !mimeType) continue;
        const full = join(convDir, name);
        const st = statSync(full);
        if (st.isFile()) {
          out.push({
            fileName: name,
            kind: isMd ? 'markdown' : 'image',
            mimeType,
            sizeBytes: st.size,
            updatedAtMs: st.mtimeMs,
          });
        }
      }
    } catch {}
    out.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return { artifacts: out, convDirMtimeMs: dirMtimeMs };
  }
}
