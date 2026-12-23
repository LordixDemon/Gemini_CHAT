/**
 * Chunked JSONL streaming & `transcript_full.jsonl` hydration utilities.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';

export const JSONL_READ_CHUNK_BYTES = 256 * 1024; // 256 KiB streaming chunk size
export const MAX_JSONL_LINE_BYTES = 16 * 1024 * 1024; // 16 MiB single JSONL line cap

/**
 * Streams a JSONL file in 256 KiB byte chunks, preserving UTF-8 across chunk boundaries,
 * dropping oversized lines (>16 MiB) while keeping raw line indices aligned, and handling
 * trailing EOF writes with or without `\n`.
 */
export function scanJsonlFileChunked(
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
 * Hydrates truncated targets from `transcript_full.jsonl` via 256 KiB chunked streaming
 * without loading the whole file. Mutates `cursor.byteOffset` and `cursor.lineCount`
 * after the forward pass even if some targets remain unresolved.
 */
export function hydrateFromFullTranscriptChunked(
  fullTranscriptFile,
  targets,
  cursor,
  { allowZeroFallback = true, scanFn = scanJsonlFileChunked } = {},
) {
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
          if (fullObj.step_index === t.stepIndex && (!t.type || fullObj.type === t.type)) {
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

  const fwdRes = scanFn(fullTranscriptFile, {
    startByteOffset: startOffset,
    startRawLineIdx: startLine,
    onLine: matchLine,
  });
  if (fwdRes && cursor) {
    cursor.byteOffset = fwdRes.lastNewlineOffset;
    cursor.lineCount = fwdRes.lastNewlineLineCount;
  }

  if (unresolved.size > 0) {
    if (allowZeroFallback && startOffset > 0) {
      const needsBackfill = [...unresolved].some((t) => !t.scannedFromZero);
      if (needsBackfill) {
        scanFn(fullTranscriptFile, {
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
