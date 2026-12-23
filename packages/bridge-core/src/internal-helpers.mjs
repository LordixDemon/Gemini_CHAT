/**
 * Shared zero-dependency internal helpers for `@agy-remote/bridge-core`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CONV_ID_RE = /^[a-z0-9-]{8,64}$/i;

export const IMAGE_MIME_TYPES = {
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

export function getImageMimeType(filePath) {
  const ext = extname(String(filePath || '')).toLowerCase();
  return IMAGE_MIME_TYPES[ext] || '';
}

/**
 * Strict `file://` URI -> filesystem path converter (`host-registry.mjs` semantics).
 * Does NOT strip `<...>` or `#fragment`; returns `''` on invalid `file://` URIs.
 */
export function uriToFsPath(uriOrPath) {
  if (!uriOrPath || typeof uriOrPath !== 'string') return '';
  const trimmed = uriOrPath.trim();
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return '';
    }
  }
  return trimmed;
}

/**
 * Lenient URI / markdown path normalizer (`brain-watcher.mjs` semantics).
 * Strips wrapping `<...>` and `#fragment`, and safely decodes fallback `file://` strings
 * without throwing `URIError` on malformed percent-encoding.
 */
export function normalizeFileUriOrPath(raw) {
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
      const stripped = s.replace(/^file:\/\//i, '').replace(/\?.*$/, '');
      try {
        return decodeURIComponent(stripped);
      } catch {
        return stripped;
      }
    }
  }
  return s;
}

/**
 * Inserts/updates a Map entry with promote-on-write and FIFO eviction at `maxSize`.
 */
export function setCappedMap(map, key, value, maxSize) {
  if (maxSize <= 0) return;
  if (map.has(key)) {
    map.delete(key);
  } else {
    while (map.size >= maxSize) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

/**
 * Inserts a Set value with promote-on-write and FIFO eviction at `maxSize`.
 */
export function addCappedSet(set, value, maxSize) {
  if (maxSize <= 0) return;
  if (set.has(value)) {
    set.delete(value);
  } else {
    while (set.size >= maxSize) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }
  set.add(value);
}

/**
 * Gracefully terminates a child process (or POSIX process group when `processGroup: true`),
 * sending `SIGTERM` followed by `SIGKILL` after `graceMs`, and clearing the timer on `exit`/`close`.
 */
export function terminateChildProcess(proc, { graceMs = 1500, processGroup = false } = {}) {
  if (!proc) return;
  const sendSignal = (sig) => {
    if (
      processGroup &&
      process.platform !== 'win32' &&
      Number.isInteger(proc.pid) &&
      proc.pid > 0
    ) {
      try {
        process.kill(-proc.pid, sig);
        return true;
      } catch {}
    }
    try {
      proc.kill(sig);
      return true;
    } catch {
      return false;
    }
  };

  if (!sendSignal('SIGTERM')) return;
  if (proc.exitCode !== null || proc.signalCode !== null) return;

  let killTimer = null;
  const clearKillTimer = () => {
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    proc.off?.('exit', clearKillTimer);
    proc.off?.('close', clearKillTimer);
  };
  proc.once?.('exit', clearKillTimer);
  proc.once?.('close', clearKillTimer);
  killTimer = setTimeout(() => {
    killTimer = null;
    proc.off?.('exit', clearKillTimer);
    proc.off?.('close', clearKillTimer);
    if (proc.exitCode === null && proc.signalCode === null) {
      sendSignal('SIGKILL');
    }
  }, graceMs);
  killTimer.unref?.();
}

export function readJsonFileSafe(filePath, fallback = null) {
  if (!filePath || !existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return fallback;
  }
}

export function writeJsonFile(filePath, data, { mode } = {}) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    JSON.stringify(data, null, 2),
    mode !== undefined ? { mode } : undefined,
  );
}
