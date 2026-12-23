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
  watch,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { getOrCreateThumbnail } from './image-thumbnails.mjs';
import {
  CONV_ID_RE,
  getImageMimeType,
  normalizeFileUriOrPath,
  setCappedMap,
} from './internal-helpers.mjs';
import {
  hydrateFromFullTranscriptChunked,
  scanJsonlFileChunked,
} from './jsonl-stream.mjs';
import {
  applyHydratedFullObj,
  computeConversationStatus,
  inferModelContextLimit,
  isStepTruncated,
  mapPlannerToolCalls,
  mergeDeltaSteps,
  mergeFullFields,
  normalizePromptForDedup,
  processTranscriptEntry,
} from './transcript-helpers.mjs';

const SUBAGENT_ID_PATTERNS = [
  /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi,
  /conversation:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi,
];
const ARTIFACT_MAX_BYTES = 8 * 1024 * 1024; // 8 MiB for large plans & architecture docs
const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MiB max per image transfer
const DEFAULT_IMAGE_CHUNK_BYTES = 240 * 1024; // 240 KiB raw -> ~320 KiB base64 JSON envelope
const MAX_WS_ROOT_CACHE = 2000;
const COLD_RESET_DELTA_TAIL = 50;
const STOPPED_TTL_MS = 24 * 60 * 60 * 1000;
const WORKSPACE_ROOT_MARKERS = [
  '.git',
  'package.json',
  'pubspec.yaml',
  'Cargo.toml',
  'pyproject.toml',
  'go.mod',
  'CMakeLists.txt',
];

export class BrainWatcher extends EventEmitter {
  /**
   * @param {{
   *   brainRoots?: string[],
   *   pollIntervalMs?: number,
   *   maxHotSessions?: number,
   *   maxVisibleSteps?: number,
   *   fullSweepIntervalMs?: number,
   *   enableFsWatch?: boolean,
   *   maxFsWatchers?: number,
   *   thumbCacheDir?: string,
   * }} [opts]
   */
  constructor(opts = {}) {
    super();
    this.customBrainRoots = opts.brainRoots || null;
    this.pollIntervalMs = opts.pollIntervalMs || 900;
    this.maxHotSessions = Math.max(1, Number(opts.maxHotSessions) || 24);
    this.maxVisibleSteps = Math.max(20, Number(opts.maxVisibleSteps) || 2000);
    this.fullSweepIntervalMs = Math.max(1000, Number(opts.fullSweepIntervalMs) || 15_000);
    this.enableFsWatch = opts.enableFsWatch !== false;
    this.maxFsWatchers = Math.max(0, Number(opts.maxFsWatchers ?? 16) || 0);
    this.thumbCacheDir = opts.thumbCacheDir || '';
    this._cache = new Map();
    this._wsRootCache = new Map();
    this._subagentIds = new Set();
    this._subagentParents = new Map(); // subagentConvId -> parentConvId
    this._subagentsByParent = new Map(); // parentConvId -> Set<subagentConvId>
    this._stoppedSessions = new Map(); // convId -> { stoppedAtMs: number, stepCount: number }
    this._hotOrder = new Map(); // convId -> timestamp
    this._brainRootMtimes = new Map(); // brainRoot -> mtimeMs
    this._activeWatchers = new Map(); // convId -> { logWatcher, dirWatcher, debounceTimer, lastEventAt }
    this._scanCount = 0;
    this._lastScanDurationMs = 0;
    this._timer = null;
    this._lastScanAt = 0;
    this._lastFullSweepAt = 0;
    this._scheduledScanTimers = new Set();
  }

  getMetrics() {
    return {
      cachedSessions: this._cache.size,
      hotSessions: this._hotOrder.size,
      maxHotSessions: this.maxHotSessions,
      activeFsWatchers: this._activeWatchers.size,
      subagentCount: this._subagentIds.size,
      wsRootCacheSize: this._wsRootCache.size,
      stoppedSessionsSize: this._stoppedSessions.size,
      scheduledTimers: this._scheduledScanTimers.size,
      lastScanDurationMs: this._lastScanDurationMs,
      scanCount: this._scanCount,
    };
  }

  _detachWatcher(convId) {
    const rec = this._activeWatchers.get(convId);
    if (!rec) return;
    this._activeWatchers.delete(convId);
    if (rec.debounceTimer) {
      clearTimeout(rec.debounceTimer);
      rec.debounceTimer = null;
    }
    try {
      rec.logWatcher?.close?.();
    } catch {}
    try {
      rec.dirWatcher?.close?.();
    } catch {}
  }

  _detachAllWatchers() {
    for (const convId of [...this._activeWatchers.keys()]) {
      this._detachWatcher(convId);
    }
  }

  _attachWatcher(convId, entry) {
    if (!this._timer || !this.enableFsWatch || this.maxFsWatchers <= 0) return;
    if (!entry?.convDir || this._activeWatchers.has(convId)) return;

    const rec = {
      logWatcher: null,
      dirWatcher: null,
      debounceTimer: null,
      lastEventAt: 0,
    };
    this._activeWatchers.set(convId, rec);

    const onChange = () => {
      if (!this._timer || !this._activeWatchers.has(convId)) return;
      rec.lastEventAt = Date.now();
      if (rec.debounceTimer) clearTimeout(rec.debounceTimer);
      rec.debounceTimer = setTimeout(() => {
        rec.debounceTimer = null;
        if (!this._timer || !this._activeWatchers.has(convId)) return;
        this.scanNow(true, { full: false, onlyConvId: convId });
      }, 35);
      rec.debounceTimer.unref?.();
    };

    const logsDir = join(entry.convDir, '.system_generated', 'logs');
    try {
      const logWatcher = watch(logsDir, { persistent: false }, onChange);
      logWatcher.unref?.();
      logWatcher.on('error', () => this._detachWatcher(convId));
      rec.logWatcher = logWatcher;
    } catch {
      this._detachWatcher(convId);
      return;
    }

    try {
      const dirWatcher = watch(entry.convDir, { persistent: false }, onChange);
      dirWatcher.unref?.();
      dirWatcher.on('error', () => this._detachWatcher(convId));
      rec.dirWatcher = dirWatcher;
    } catch {
      this._detachWatcher(convId);
    }
  }

  _syncFsWatchers() {
    if (!this._timer || !this.enableFsWatch || this.maxFsWatchers <= 0) {
      this._detachAllWatchers();
      return;
    }
    const desired = new Set();
    for (const [id, entry] of this._cache.entries()) {
      if (desired.size >= this.maxFsWatchers) break;
      if (!entry.isSubagent && entry.summary?.status === 'working') {
        desired.add(id);
      }
    }
    if (desired.size < this.maxFsWatchers) {
      const mruHot = [...this._hotOrder.keys()].reverse();
      for (const id of mruHot) {
        if (desired.size >= this.maxFsWatchers) break;
        if (this._cache.has(id)) desired.add(id);
      }
    }
    for (const id of [...this._activeWatchers.keys()]) {
      if (!desired.has(id)) this._detachWatcher(id);
    }
    for (const id of desired) {
      if (!this._activeWatchers.has(id)) {
        const entry = this._cache.get(id);
        if (entry) this._attachWatcher(id, entry);
      }
    }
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
    setCappedMap(this._wsRootCache, key, value, MAX_WS_ROOT_CACHE);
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
    this._syncFsWatchers();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this._detachAllWatchers();
    for (const t of this._scheduledScanTimers) {
      clearTimeout(t);
    }
    this._scheduledScanTimers.clear();
  }

  _removeFromCache(convId) {
    this._detachWatcher(convId);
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
      this._detachWatcher(id);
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
    if (this._timer !== null) {
      this._syncFsWatchers();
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

    const t0 = Date.now();
    try {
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
        const checkedAt = Date.now();

        if (
          prev &&
          prev.mtimeMs === st.mtimeMs &&
          prev.size === st.size &&
          prev.fullMtimeMs === fullMtimeMs &&
          prev.fullSize === fullSize &&
          prev.artifactsKey === artifactsKey
        ) {
          prev._lastCheckedAt = checkedAt;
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
        parsed._lastCheckedAt = checkedAt;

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
        if (this._timer !== null) {
          this._syncFsWatchers();
        }
        return;
      }

      if (!full) {
        const now = Date.now();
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
          if (
            prev &&
            !prev.pendingDeltaEmit &&
            this._activeWatchers.has(id) &&
            now - (prev._lastCheckedAt || 0) < 3000
          ) {
            continue;
          }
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
        if (this._timer !== null) {
          this._syncFsWatchers();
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
      if (this._timer !== null) {
        this._syncFsWatchers();
      }
    } finally {
      this._scanCount += 1;
      this._lastScanDurationMs = Date.now() - t0;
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
    const nextTokens = entry.summary.tokens
      ? { ...entry.summary.tokens, contextLimit: inferModelContextLimit(cleanModel) }
      : entry.summary.tokens;
    entry.summary = {
      ...entry.summary,
      model: cleanModel,
      ...(nextTokens ? { tokens: nextTokens } : {}),
    };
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

  async readImageFileAsync(opts = {}) {
    const resolved = this.resolveAllowedImagePath(opts);
    if (!resolved.ok) return resolved;

    let targetPath = resolved.path;
    let mimeType = resolved.mimeType;
    let sizeBytes = resolved.sizeBytes;
    let isThumbnail = false;

    if (opts.thumb && this.thumbCacheDir) {
      try {
        const thumb = await getOrCreateThumbnail({
          path: resolved.path,
          mimeType: resolved.mimeType,
          sizeBytes: resolved.sizeBytes,
          mtimeMs: resolved.mtimeMs,
          maxWidth: opts.maxWidth,
          cacheDir: this.thumbCacheDir,
        });
        if (thumb) {
          targetPath = thumb.path;
          mimeType = thumb.mimeType;
          sizeBytes = thumb.sizeBytes;
          isThumbnail = true;
        }
      } catch {}
    }

    try {
      const buffer = readFileSync(targetPath);
      return {
        ...resolved,
        mimeType,
        sizeBytes: buffer.length,
        buffer,
        isThumbnail,
      };
    } catch {
      if (isThumbnail) {
        try {
          const buffer = readFileSync(resolved.path);
          return {
            ...resolved,
            mimeType: resolved.mimeType,
            sizeBytes: buffer.length,
            buffer,
            isThumbnail: false,
          };
        } catch {}
      }
      return { ok: false, status: 500, error: 'Failed to read image file' };
    }
  }

  async readImageChunkAsync({
    path: rawPath,
    conversationId = '',
    allowedWorkspaces = [],
    chunkIndex = 0,
    chunkSize = DEFAULT_IMAGE_CHUNK_BYTES,
    thumb = false,
    maxWidth,
  } = {}) {
    const resolved = this.resolveAllowedImagePath({
      path: rawPath,
      conversationId,
      allowedWorkspaces,
    });
    if (!resolved.ok) return resolved;

    let targetPath = resolved.path;
    let targetMimeType = resolved.mimeType;
    let targetSizeBytes = resolved.sizeBytes;
    let isThumbnail = false;

    if (thumb && this.thumbCacheDir) {
      try {
        const thumbMeta = await getOrCreateThumbnail({
          path: resolved.path,
          mimeType: resolved.mimeType,
          sizeBytes: resolved.sizeBytes,
          mtimeMs: resolved.mtimeMs,
          maxWidth,
          cacheDir: this.thumbCacheDir,
        });
        if (thumbMeta) {
          targetPath = thumbMeta.path;
          targetMimeType = thumbMeta.mimeType;
          targetSizeBytes = thumbMeta.sizeBytes;
          isThumbnail = true;
        }
      } catch {}
    }

    const readFrom = (filePath, mime, totalBytes, isThumbFlag) => {
      const safeChunkSize = Math.max(
        16,
        Math.min(512 * 1024, Math.floor(Number(chunkSize) || DEFAULT_IMAGE_CHUNK_BYTES)),
      );
      const totalChunks = Math.max(1, Math.ceil(totalBytes / safeChunkSize));
      const safeChunkIndex = Math.max(
        0,
        Math.min(totalChunks - 1, Math.floor(Number(chunkIndex) || 0)),
      );
      const start = safeChunkIndex * safeChunkSize;
      const len = Math.max(0, Math.min(safeChunkSize, totalBytes - start));
      const buf = Buffer.allocUnsafe(len);
      let fd = null;
      try {
        fd = openSync(filePath, 'r');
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
          mimeType: mime,
          totalBytes,
          chunkSize: safeChunkSize,
          chunkIndex: safeChunkIndex,
          totalChunks,
          base64Data: buf.subarray(0, offset).toString('base64'),
          isThumbnail: isThumbFlag,
        };
      } finally {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {}
        }
      }
    };

    try {
      return readFrom(targetPath, targetMimeType, targetSizeBytes, isThumbnail);
    } catch {
      if (isThumbnail) {
        try {
          return readFrom(resolved.path, resolved.mimeType, resolved.sizeBytes, false);
        } catch {}
      }
      return { ok: false, status: 500, error: 'Failed to read image chunk' };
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
  _scanJsonlFileChunked(filePath, opts) {
    return scanJsonlFileChunked(filePath, opts);
  }

  /**
   * Hydrates truncated targets (`rawTargets` and/or `unresolvedTruncated`) from
   * `transcript_full.jsonl` via 256 KiB chunked streaming without loading the whole file.
   * Delegates line scanning to `this._scanJsonlFileChunked` so test spies observe all passes.
   */
  _hydrateFromFullTranscriptChunked(targets, fullTranscriptFile, cursor) {
    return hydrateFromFullTranscriptChunked(fullTranscriptFile, targets, cursor, {
      scanFn: (fp, o) => this._scanJsonlFileChunked(fp, o),
    });
  }

  _mergeFullFields(compactObj, fullObj) {
    mergeFullFields(compactObj, fullObj);
  }

  _mapPlannerToolCalls(rawTools, convDirNorm, state = null) {
    return mapPlannerToolCalls(
      rawTools,
      convDirNorm,
      state,
      (rawPath) => this._inferWorkspaceRoot(rawPath),
    );
  }

  _applyHydratedFullObj(existingStep, fullObj, convDirNorm, opts = {}) {
    return applyHydratedFullObj(existingStep, fullObj, convDirNorm, opts);
  }

  _applyPrevUnresolvedMatches(ctx, matches) {
    if (matches.length === 0 || ctx.visibleSteps.length === 0) return;
    for (const { metaEntry, fullObj } of matches) {
      const vIdx = ctx.visibleSteps.findIndex((s) => s.seq === metaEntry.seq);
      if (vIdx === -1) continue;
      const existingStep = ctx.visibleSteps[vIdx];
      const hasAnsweredQuestion =
        Array.isArray(existingStep.toolCalls) &&
        existingStep.toolCalls.some((tc) => tc?.questionPrompt?.answered);
      const canReopenPendingQuestion =
        !hasAnsweredQuestion &&
        !metaEntry.askClosed &&
        ((ctx.pendingQuestionStep && ctx.pendingQuestionStep.seq === existingStep.seq) ||
          (!ctx.pendingQuestionStep && existingStep.seq === ctx.stepCount - 1));
      const { clonedStep, reopenedQuestion } = this._applyHydratedFullObj(
        existingStep,
        fullObj,
        ctx.convDirNorm,
        { canReopenPendingQuestion, resolvedAnswers: metaEntry.resolvedAnswers || [] },
      );
      ctx.visibleSteps[vIdx] = clonedStep;
      ctx.updatedSteps.push(clonedStep);
      if (clonedStep.role === 'user') {
        const uRec = ctx.recentMobileUserSteps.find((r) => r.seq === clonedStep.seq);
        if (uRec) {
          uRec.content = clonedStep.content;
          uRec.normalizedContent = normalizePromptForDedup(clonedStep.content);
        }
      }
      if (reopenedQuestion || ctx.pendingQuestionStep?.seq === clonedStep.seq) {
        ctx.pendingQuestionStep = clonedStep;
      }
    }
  }

  _parseReuse(ctx, prev, fullTranscriptFile, fullCursor, canRetryPrevUnresolved) {
    if (!canRetryPrevUnresolved) return;
    const matchedPrev = [];
    const targets = prev.unresolvedTruncated.map((u) => ({
      rawIdx: u.rawIdx,
      stepIndex: u.stepIndex,
      type: u.type,
      createdAt: u.createdAt,
      scannedFromZero: Boolean(u.scannedFromZero),
      metaEntry: u,
      onMatch: (fullObj) => matchedPrev.push({ metaEntry: u, fullObj }),
    }));
    const remaining = this._hydrateFromFullTranscriptChunked(
      targets,
      fullTranscriptFile,
      fullCursor,
    );
    this._applyPrevUnresolvedMatches(ctx, matchedPrev);
    ctx.unresolvedTruncated = remaining.map((t) => ({
      ...t.metaEntry,
      scannedFromZero: Boolean(t.scannedFromZero),
    }));
  }

  _parseAppend(
    ctx,
    prev,
    transcriptFile,
    fullTranscriptFile,
    fullCursor,
    canRetryPrevUnresolved,
    keepDetail,
  ) {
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
    if (!scanRes) return false;
    ctx.parsedByteOffset = scanRes.consumedBytes;
    ctx.rawLineCount = scanRes.nextRawLineCount;
    ctx.endedWithoutNewline = scanRes.endedWithoutNewline;

    const combinedTargets = [];
    const matchedPrev = [];
    if (canRetryPrevUnresolved) {
      for (const u of prev.unresolvedTruncated) {
        combinedTargets.push({
          kind: 'prev',
          rawIdx: u.rawIdx,
          stepIndex: u.stepIndex,
          type: u.type,
          createdAt: u.createdAt,
          scannedFromZero: Boolean(u.scannedFromZero),
          metaEntry: u,
          onMatch: (fullObj) => matchedPrev.push({ metaEntry: u, fullObj }),
        });
      }
    }

    for (const e of entries) {
      if (!neededRawIndices.has(e.rawIdx)) continue;
      combinedTargets.push({
        kind: 'new',
        rawIdx: e.rawIdx,
        stepIndex: e.obj.step_index,
        type: e.obj.type || 'GENERIC',
        createdAt: e.obj.created_at || '',
        scannedFromZero: false,
        onMatch: (fullObj) => mergeFullFields(e.obj, fullObj),
      });
    }

    const unresolvedNewRawIndices = new Set();
    if (combinedTargets.length > 0) {
      const remaining = this._hydrateFromFullTranscriptChunked(
        combinedTargets,
        fullTranscriptFile,
        fullCursor,
      );
      if (canRetryPrevUnresolved) {
        ctx.unresolvedTruncated = [];
      }
      for (const t of remaining) {
        if (t.kind === 'prev') {
          ctx.unresolvedTruncated.push({
            ...t.metaEntry,
            scannedFromZero: Boolean(t.scannedFromZero),
          });
        } else if (t.kind === 'new') {
          unresolvedNewRawIndices.add(t.rawIdx);
        }
      }
    }

    this._applyPrevUnresolvedMatches(ctx, matchedPrev);

    const getActiveTruncatedAskItem = () => {
      for (let i = ctx.unresolvedTruncated.length - 1; i >= 0; i -= 1) {
        const item = ctx.unresolvedTruncated[i];
        if (item.isTruncatedAsk && !item.askClosed && !item.resolvedAnswers?.length) {
          return item;
        }
      }
      return null;
    };

    for (const { rawIdx, obj } of entries) {
      processTranscriptEntry(ctx, obj, rawIdx, {
        onVisibleStep: (stepObj, rIdx, origType, stepIndex, createdAt) => {
          ctx.appendedVisibleSteps.push(stepObj);
          if (keepDetail) {
            ctx.visibleSteps.push(stepObj);
            if (unresolvedNewRawIndices.has(rIdx)) {
              ctx.unresolvedTruncated.push({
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
          for (const item of ctx.unresolvedTruncated) {
            if (item.isTruncatedAsk && !item.askClosed) {
              item.askClosed = true;
            }
          }
        },
        onTruncatedAsk: (_stepObj, askMeta) => {
          if (!keepDetail || !unresolvedNewRawIndices.has(askMeta.rawIdx)) return;
          const metaItem = ctx.unresolvedTruncated.find((u) => u.seq === askMeta.seq);
          if (metaItem) {
            metaItem.isTruncatedAsk = true;
            metaItem.resolvedAnswers = [];
            metaItem.askClosed = false;
          }
        },
      });
    }

    if (keepDetail && ctx.visibleSteps.length > this.maxVisibleSteps) {
      ctx.visibleSteps = ctx.visibleSteps.slice(-this.maxVisibleSteps);
      const minSeq = ctx.visibleSteps[0].seq;
      ctx.unresolvedTruncated = ctx.unresolvedTruncated.filter((u) => u.seq >= minSeq);
    }
    return true;
  }

  _parseFull(ctx, prev, transcriptFile, fullTranscriptFile, fullCursor, keepDetail, tailCap) {
    const tailSteps = [];
    ctx.activeVisibleList = tailSteps;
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

        processTranscriptEntry(ctx, obj, rawIdx, {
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
    if (!scanRes) return false;
    ctx.parsedByteOffset = scanRes.consumedBytes;
    ctx.rawLineCount = scanRes.nextRawLineCount;
    ctx.endedWithoutNewline = scanRes.endedWithoutNewline;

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
          ((ctx.pendingQuestionStep && ctx.pendingQuestionStep.seq === existingStep.seq) ||
            (!ctx.pendingQuestionStep && existingStep.seq === ctx.stepCount - 1));
        const { clonedStep, reopenedQuestion } = this._applyHydratedFullObj(
          existingStep,
          fullObj,
          ctx.convDirNorm,
          { canReopenPendingQuestion: canReopen, resolvedAnswers: metaEntry.resolvedAnswers || [] },
        );
        tailSteps[vIdx] = clonedStep;
        if (reopenedQuestion || ctx.pendingQuestionStep?.seq === clonedStep.seq) {
          ctx.pendingQuestionStep = clonedStep;
        }
        if (clonedStep.role === 'user') {
          const uRec = ctx.recentMobileUserSteps.find((r) => r.seq === clonedStep.seq);
          if (uRec) {
            uRec.content = clonedStep.content;
            uRec.normalizedContent = normalizePromptForDedup(clonedStep.content);
          }
        }
      }
      if (keepDetail) {
        ctx.unresolvedTruncated = remaining.map((t) => ({
          ...t.metaEntry,
          scannedFromZero: true,
        }));
      }
    } else if (
      tailCap === 0 &&
      lastTruncatedAskMeta &&
      lastTruncatedAskStep &&
      !ctx.pendingQuestionStep &&
      lastTruncatedAskMeta.seq === ctx.stepCount - 1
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
          ctx.convDirNorm,
          { canReopenPendingQuestion: true },
        );
        if (reopenedQuestion) {
          ctx.pendingQuestionStep = clonedStep;
        }
      }
    }

    if (keepDetail) {
      ctx.visibleSteps = tailSteps;
      if (prev) {
        ctx.appendedVisibleSteps.push(...tailSteps);
      }
    } else {
      ctx.visibleSteps = [];
      ctx.unresolvedTruncated = [];
      if (prev && tailSteps.length > 0) {
        ctx.appendedVisibleSteps.push(...tailSteps);
      }
    }
    return true;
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

    const visibleSteps = keepDetail && continuing ? [...(prev.visibleSteps || [])] : [];
    const ctx = {
      convId,
      convDirNorm,
      stMtimeMs: st.mtimeMs,
      continuing,
      inferWorkspaceRoot: (rawPath) => this._inferWorkspaceRoot(rawPath),
      scanSubagentIds: (content, parentConvId) => this._scanSubagentIds(content, parentConvId),
      markSubagentId: (id) => this._subagentIds.add(id),
      parsedByteOffset: continuing ? prev.parsedByteOffset : 0,
      rawLineCount: continuing ? (prev.rawLineCount || 0) : 0,
      endedWithoutNewline: continuing ? Boolean(prev.endedWithoutNewline) : false,
      stepCount: continuing ? (prev.stepCount || 0) : 0,
      lastStepMeta: continuing ? (prev.lastStepMeta ? { ...prev.lastStepMeta } : null) : null,
      title: continuing ? prev.title : '',
      workspaceHint: continuing ? prev.workspaceHint : '',
      lastActivity: continuing ? prev.lastActivity : '',
      lastModel: continuing ? (prev.lastModel || '') : '',
      totalInputTokens: continuing ? (prev.totalInputTokens || 0) : 0,
      totalOutputTokens: continuing ? (prev.totalOutputTokens || 0) : 0,
      totalCacheReadTokens: continuing ? (prev.totalCacheReadTokens || 0) : 0,
      contextTokens: continuing ? (prev.contextTokens || 0) : 0,
      pendingSubagentOutputScan: continuing ? Boolean(prev.pendingSubagentOutputScan) : false,
      pendingQuestionStep: continuing ? prev.pendingQuestionStep || null : null,
      isUserRoot: continuing ? Boolean(prev.isUserRoot) : false,
      isSubagentStart: continuing ? Boolean(prev.isSubagentStart) : false,
      sawFirstObj: continuing,
      recentMobileUserSteps,
      lastVisibleStepRef,
      visibleSteps,
      activeVisibleList: visibleSteps,
      unresolvedTruncated:
        keepDetail && continuing ? (prev.unresolvedTruncated || []).map((u) => ({ ...u })) : [],
      appendedVisibleSteps: [],
      updatedSteps: [],
    };

    const canRetryPrevUnresolved =
      Boolean(prev?.stepsLoaded) &&
      Array.isArray(prev?.unresolvedTruncated) &&
      prev.unresolvedTruncated.length > 0 &&
      (meta.fullSize || 0) > (prev.fullSize || 0);

    if (canReuseParsed) {
      this._parseReuse(ctx, prev, fullTranscriptFile, fullCursor, canRetryPrevUnresolved);
    } else if (canAppend) {
      if (
        !this._parseAppend(
          ctx,
          prev,
          transcriptFile,
          fullTranscriptFile,
          fullCursor,
          canRetryPrevUnresolved,
          keepDetail,
        )
      ) {
        return null;
      }
    } else {
      if (
        !this._parseFull(
          ctx,
          prev,
          transcriptFile,
          fullTranscriptFile,
          fullCursor,
          keepDetail,
          tailCap,
        )
      ) {
        return null;
      }
    }

    // Determine live conversation run status from newest step metadata & mtime recency
    const latestMtimeMs = Math.max(st.mtimeMs, meta.fullMtimeMs || 0);
    const { status, hasPendingQuestion } = computeConversationStatus(
      ctx,
      latestMtimeMs,
      this._stoppedSessions,
    );

    const artifactsInfo = meta.artifacts
      ? { artifacts: meta.artifacts, convDirMtimeMs: meta.convDirMtimeMs || 0 }
      : this._listArtifacts(convDir, prev);
    const artifacts = artifactsInfo.artifacts;
    const convDirMtimeMs = meta.convDirMtimeMs ?? artifactsInfo.convDirMtimeMs;
    const surface = basename(join(convDir, '..', '..')); // e.g. antigravity, antigravity-ide

    const isSubagent = !ctx.isUserRoot && (ctx.isSubagentStart || this._subagentIds.has(convId));

    const summary = {
      id: convId,
      title: ctx.title || `Session ${convId.slice(0, 8)}`,
      surface,
      status,
      stepCount: ctx.stepCount,
      lastActivity: ctx.lastActivity || 'Idle',
      workspaceHint: ctx.workspaceHint,
      workspaceName: ctx.workspaceHint ? basename(ctx.workspaceHint) : '',
      artifactCount: artifacts.length,
      updatedAtMs: latestMtimeMs,
      updatedAt: new Date(latestMtimeMs).toISOString(),
      isSubagent,
      parentId: this._subagentParents.get(convId) || '',
      subagentCount: this._countSubagents(convId),
      hasPendingQuestion,
      model: ctx.lastModel,
      tokens: {
        input: ctx.totalInputTokens,
        output: ctx.totalOutputTokens,
        cacheRead: ctx.totalCacheReadTokens,
        contextTokens: ctx.contextTokens,
        contextLimit: inferModelContextLimit(ctx.lastModel),
      },
    };

    return {
      convDir,
      convDirMtimeMs,
      isUserRoot: ctx.isUserRoot,
      isSubagent,
      isSubagentStart: ctx.isSubagentStart,
      ino: st.ino || 0,
      mtimeMs: st.mtimeMs,
      size: st.size,
      parsedByteOffset: ctx.parsedByteOffset,
      rawLineCount: ctx.rawLineCount,
      endedWithoutNewline: ctx.endedWithoutNewline,
      fullParsedByteOffset: fullCursor.byteOffset,
      fullParsedLineCount: fullCursor.lineCount,
      unresolvedTruncated: keepDetail ? ctx.unresolvedTruncated : [],
      stepsLoaded: keepDetail,
      stepCount: ctx.stepCount,
      lastStepMeta: ctx.lastStepMeta,
      recentMobileUserSteps: ctx.recentMobileUserSteps,
      lastVisibleStepRef: ctx.lastVisibleStepRef,
      pendingQuestionStep: ctx.pendingQuestionStep,
      title: ctx.title,
      workspaceHint: ctx.workspaceHint,
      lastActivity: ctx.lastActivity,
      lastModel: ctx.lastModel,
      totalInputTokens: ctx.totalInputTokens,
      totalOutputTokens: ctx.totalOutputTokens,
      totalCacheReadTokens: ctx.totalCacheReadTokens,
      contextTokens: ctx.contextTokens,
      pendingSubagentOutputScan: ctx.pendingSubagentOutputScan,
      fullMtimeMs: meta.fullMtimeMs || 0,
      fullSize: meta.fullSize || 0,
      artifactsKey: meta.artifactsKey || '',
      visibleSteps: keepDetail ? ctx.visibleSteps : [],
      artifacts,
      summary,
      appendedVisibleSteps: ctx.appendedVisibleSteps,
      updatedSteps: ctx.updatedSteps,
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
