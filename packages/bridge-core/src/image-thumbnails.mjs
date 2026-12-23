/**
 * On-the-fly image thumbnail generator with disk LRU cache, single-flight deduplication,
 * concurrency cap, and strict no-upscale / size-regression guards.
 * Uses macOS `/usr/bin/sips` when available, falling back to `ffmpeg`.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const THUMB_MIN_WIDTH = 64;
export const THUMB_MAX_WIDTH = 1024;
export const THUMB_DEFAULT_WIDTH = 480;
export const THUMB_BYPASS_BYTES = 48 * 1024;
export const THUMB_MAX_CACHE_FILES = 150;
export const THUMB_MAX_CACHE_BYTES = 48 * 1024 * 1024;
export const THUMB_MAX_CONCURRENCY = 3;

const inFlightThumbs = new Map();
const waitQueue = [];
let activeJobs = 0;

export function clampThumbWidth(raw) {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return THUMB_DEFAULT_WIDTH;
  return Math.max(THUMB_MIN_WIDTH, Math.min(THUMB_MAX_WIDTH, n));
}

function runWithThumbLimit(fn) {
  return new Promise((resolvePromise, rejectPromise) => {
    const execute = () => {
      activeJobs += 1;
      Promise.resolve()
        .then(fn)
        .then(resolvePromise, rejectPromise)
        .finally(() => {
          activeJobs -= 1;
          const next = waitQueue.shift();
          if (next) next();
        });
    };
    if (activeJobs < THUMB_MAX_CONCURRENCY) {
      execute();
    } else {
      waitQueue.push(execute);
    }
  });
}

function findFfmpegBin() {
  if (process.platform === 'darwin') {
    if (existsSync('/opt/homebrew/bin/ffmpeg')) return '/opt/homebrew/bin/ffmpeg';
    if (existsSync('/usr/local/bin/ffmpeg')) return '/usr/local/bin/ffmpeg';
  }
  return 'ffmpeg';
}

function readCachedThumb(cacheFile, originalSizeBytes) {
  try {
    const st = statSync(cacheFile);
    if (st.isFile() && st.size > 0 && st.size < originalSizeBytes) {
      const now = new Date();
      try {
        utimesSync(cacheFile, now, now);
      } catch {}
      return {
        path: cacheFile,
        mimeType: 'image/jpeg',
        sizeBytes: st.size,
        isThumbnail: true,
      };
    }
  } catch {}
  return null;
}

function pruneThumbCache(cacheDir) {
  try {
    const entries = [];
    let totalBytes = 0;
    for (const name of readdirSync(cacheDir)) {
      if (name.startsWith('.tmp-') || !name.endsWith('.jpg')) continue;
      const fullPath = join(cacheDir, name);
      try {
        const st = statSync(fullPath);
        if (!st.isFile()) continue;
        entries.push({ fullPath, size: st.size, mtimeMs: st.mtimeMs });
        totalBytes += st.size;
      } catch {}
    }
    if (entries.length <= THUMB_MAX_CACHE_FILES && totalBytes <= THUMB_MAX_CACHE_BYTES) {
      return;
    }
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let remaining = entries.length;
    for (const item of entries) {
      if (remaining <= THUMB_MAX_CACHE_FILES && totalBytes <= THUMB_MAX_CACHE_BYTES) break;
      try {
        unlinkSync(item.fullPath);
        remaining -= 1;
        totalBytes -= item.size;
      } catch {}
    }
  } catch {}
}

async function generateWithSips(realPath, width, tmpFile) {
  const { stdout } = await execFileAsync(
    '/usr/bin/sips',
    ['-g', 'pixelWidth', '-g', 'pixelHeight', realPath],
    { timeout: 4000, windowsHide: true },
  );
  const wMatch = /pixelWidth:\s*(\d+)/.exec(stdout || '');
  const hMatch = /pixelHeight:\s*(\d+)/.exec(stdout || '');
  const pixelWidth = wMatch ? Number(wMatch[1]) : 0;
  const pixelHeight = hMatch ? Number(hMatch[1]) : 0;
  const maxDim = Math.max(pixelWidth, pixelHeight);
  if (maxDim > 0 && maxDim <= width) {
    return 'no-upscale';
  }
  await execFileAsync(
    '/usr/bin/sips',
    [
      '-s',
      'format',
      'jpeg',
      '-s',
      'formatOptions',
      '82',
      '-Z',
      String(width),
      realPath,
      '--out',
      tmpFile,
    ],
    { timeout: 6000, windowsHide: true },
  );
  return 'ok';
}

async function generateWithFfmpeg(realPath, width, tmpFile) {
  const ffmpegBin = findFfmpegBin();
  await execFileAsync(
    ffmpegBin,
    [
      '-nostdin',
      '-v',
      'error',
      '-y',
      '-protocol_whitelist',
      'file',
      '-i',
      realPath,
      '-vf',
      `scale='min(${width},iw)':-2`,
      '-frames:v',
      '1',
      '-q:v',
      '4',
      tmpFile,
    ],
    { timeout: 6000, windowsHide: true },
  );
}

/**
 * Returns a cached or freshly generated JPEG thumbnail metadata object,
 * or `null` when the original image should be served unchanged.
 */
export async function getOrCreateThumbnail({
  path: realPath,
  mimeType = '',
  sizeBytes = 0,
  mtimeMs = 0,
  maxWidth = THUMB_DEFAULT_WIDTH,
  cacheDir = '',
} = {}) {
  if (!realPath || !isAbsolute(realPath) || realPath.startsWith('-')) return null;
  if (!cacheDir) return null;
  if (mimeType === 'image/svg+xml' || !Number.isFinite(sizeBytes) || sizeBytes <= THUMB_BYPASS_BYTES) {
    return null;
  }

  const width = clampThumbWidth(maxWidth);
  const resolvedCacheDir = resolve(cacheDir);
  const key = createHash('sha256')
    .update(`${realPath}|${mtimeMs}|${sizeBytes}|${width}`)
    .digest('hex')
    .slice(0, 24);
  const cacheFile = join(resolvedCacheDir, `${key}.jpg`);

  const cached = readCachedThumb(cacheFile, sizeBytes);
  if (cached) return cached;

  if (inFlightThumbs.has(key)) {
    return inFlightThumbs.get(key);
  }

  const promise = runWithThumbLimit(async () => {
    let tmpFile = '';
    try {
      const secondCheck = readCachedThumb(cacheFile, sizeBytes);
      if (secondCheck) return secondCheck;

      mkdirSync(resolvedCacheDir, { recursive: true });
      tmpFile = join(
        resolvedCacheDir,
        `.tmp-${key}-${process.pid}-${randomBytes(4).toString('hex')}.jpg`,
      );

      let generated = false;
      if (process.platform === 'darwin' && existsSync('/usr/bin/sips')) {
        try {
          const outcome = await generateWithSips(realPath, width, tmpFile);
          if (outcome === 'no-upscale') {
            return null;
          }
          generated = outcome === 'ok';
        } catch {
          generated = false;
        }
      }
      if (!generated) {
        try {
          await generateWithFfmpeg(realPath, width, tmpFile);
          generated = true;
        } catch {
          return null;
        }
      }

      if (!existsSync(tmpFile)) return null;
      const st = statSync(tmpFile);
      if (!st.isFile() || st.size <= 0 || st.size >= sizeBytes) {
        return null;
      }

      renameSync(tmpFile, cacheFile);
      pruneThumbCache(resolvedCacheDir);
      return {
        path: cacheFile,
        mimeType: 'image/jpeg',
        sizeBytes: st.size,
        isThumbnail: true,
      };
    } catch {
      return null;
    } finally {
      if (tmpFile) {
        try {
          if (existsSync(tmpFile)) unlinkSync(tmpFile);
        } catch {}
      }
      inFlightThumbs.delete(key);
    }
  });

  inFlightThumbs.set(key, promise);
  return promise;
}
