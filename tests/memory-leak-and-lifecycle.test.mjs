import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import test from 'node:test';

import {
  ApprovalGate,
  BrainWatcher,
  BridgeServer,
  CloudflareConnector,
  HostRegistry,
  LanDiscoveryBeacon,
  PeerFederationManager,
  WsPeer,
  readJsonBody,
} from '@agy-remote/bridge-core';
import { createEnvelope } from '@agy-remote/protocol';

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de' +
    '0000000c49444154789c636060600000000400012734270a0000000049454e44ae426082',
  'hex',
);

function makeTempBrain(prefix = 'agy-mem-test-') {
  const tmp = mkdtempSync(join(tmpdir(), prefix));
  const brainRoot = join(tmp, 'antigravity', 'brain');
  mkdirSync(brainRoot, { recursive: true });
  return { tmp, brainRoot };
}

function makeConv(brainRoot, convId) {
  const convDir = join(brainRoot, convId);
  const logsDir = join(convDir, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  return {
    convDir,
    logsDir,
    transcriptFile: join(logsDir, 'transcript.jsonl'),
    fullFile: join(logsDir, 'transcript_full.jsonl'),
  };
}

function jsonl(lines) {
  return lines.map((obj) => JSON.stringify(obj)).join('\n') + '\n';
}

function createDuplexPair() {
  let serverSocket;
  let clientSocket;
  const writtenByServer = [];

  serverSocket = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      writtenByServer.push(Buffer.from(chunk));
      if (!clientSocket.destroyed) clientSocket.push(chunk);
      cb();
    },
    final(cb) {
      if (!clientSocket.destroyed) clientSocket.push(null);
      cb();
    },
  });

  clientSocket = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      if (!serverSocket.destroyed) serverSocket.push(chunk);
      cb();
    },
    final(cb) {
      if (!serverSocket.destroyed) serverSocket.push(null);
      cb();
    },
  });

  return { serverSocket, clientSocket, writtenByServer };
}

function encodeClientFrame(opcode, payload, { fin = true, masked = true } = {}) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf-8');
  const len = body.length;
  const maskBit = masked ? 0x80 : 0x00;
  let header;

  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = maskBit | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  if (!masked) return Buffer.concat([header, body]);

  const maskKey = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const maskedBody = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    maskedBody[i] = body[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, maskedBody]);
}

function decodeServerFrame(buf) {
  const fin = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  return { fin, opcode, payload: buf.subarray(offset, offset + len) };
}

test('BrainWatcher incremental append hydrates simultaneous transcript_full.jsonl growth without resetting offsets', () => {
  const { tmp, brainRoot } = makeTempBrain();
  const watcher = new BrainWatcher({ brainRoots: [brainRoot] });
  try {
    const convId = '11111111-1111-1111-1111-000000000001';
    const { transcriptFile, fullFile } = makeConv(brainRoot, convId);
    const t0 = '2026-12-20T10:00:00.000Z';
    const t1 = '2026-12-20T10:00:05.000Z';

    const line0Trunc = {
      type: 'USER_INPUT',
      step_index: 0,
      created_at: t0,
      content: '<USER_REQUEST>\nInitial <truncated 10 bytes>\n</USER_REQUEST>',
      truncated_fields: ['content'],
    };
    const line0Full = {
      type: 'USER_INPUT',
      step_index: 0,
      created_at: t0,
      content: '<USER_REQUEST>\nInitial complete prompt\n</USER_REQUEST>',
    };
    writeFileSync(transcriptFile, jsonl([line0Trunc]));
    writeFileSync(fullFile, jsonl([line0Full]));

    const detail0 = watcher.getSessionDetail(convId, 50);
    assert.ok(detail0);
    assert.equal(detail0.steps[0].content, 'Initial complete prompt');

    const entry0 = watcher._cache.get(convId);
    const prevTranscriptOffset = entry0.parsedByteOffset;
    const prevFullOffset = entry0.fullParsedByteOffset;
    assert.ok(prevTranscriptOffset > 0);
    assert.ok(prevFullOffset > 0);

    const scanCalls = [];
    const origScan = watcher._scanJsonlFileChunked.bind(watcher);
    watcher._scanJsonlFileChunked = (filePath, opts) => {
      scanCalls.push({ filePath, startByteOffset: opts.startByteOffset, endByteOffset: opts.endByteOffset });
      return origScan(filePath, opts);
    };

    const deltas = [];
    watcher.on('steps_delta', (d) => deltas.push(d));

    const line1Trunc = {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      created_at: t1,
      content: 'Partial <truncated 42 bytes>',
      thinking: 'Think <truncated 12 bytes>',
      truncated_fields: ['content', 'thinking'],
    };
    const line1Full = {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      created_at: t1,
      content: 'Complete incremental hydrated reply!',
      thinking: 'Complete incremental thinking text!',
    };
    writeFileSync(transcriptFile, jsonl([line0Trunc, line1Trunc]));
    writeFileSync(fullFile, jsonl([line0Full, line1Full]));

    watcher.scanNow(true, { full: false, onlyConvId: convId });

    const entry1 = watcher._cache.get(convId);
    assert.ok(entry1.parsedByteOffset > prevTranscriptOffset);
    assert.ok(entry1.fullParsedByteOffset > prevFullOffset);
    assert.equal(entry1.unresolvedTruncated.length, 0);

    const transcriptCall = scanCalls.find((c) => c.filePath === transcriptFile);
    const fullCall = scanCalls.find((c) => c.filePath === fullFile);
    assert.ok(transcriptCall, 'should scan transcript.jsonl');
    assert.equal(transcriptCall.startByteOffset, prevTranscriptOffset, 'must append from prev parsedByteOffset');
    assert.ok(fullCall, 'should scan transcript_full.jsonl');
    assert.equal(fullCall.startByteOffset, prevFullOffset, 'must advance from prev fullParsedByteOffset');

    assert.equal(deltas.length, 1);
    assert.equal(deltas[0].steps.length, 1);
    assert.equal(deltas[0].steps[0].content, 'Complete incremental hydrated reply!');
    assert.equal(deltas[0].steps[0].thinking, 'Complete incremental thinking text!');
    assert.ok(!deltas[0].steps[0].content.includes('<truncated '));
  } finally {
    watcher.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('BrainWatcher delayed transcript_full.jsonl flush hydrates USER_INPUT, SYSTEM_MESSAGE, and PLANNER_RESPONSE via canReuseParsed and canAppend', () => {
  const { tmp, brainRoot } = makeTempBrain();
  const watcher = new BrainWatcher({ brainRoots: [brainRoot] });
  try {
    // Subcase A: canReuseParsed (transcript unchanged, transcript_full.jsonl flushed later)
    const convA = '22222222-2222-2222-2222-000000000001';
    const filesA = makeConv(brainRoot, convA);
    const linesATrunc = [
      {
        type: 'USER_INPUT',
        step_index: 0,
        created_at: '2026-12-20T10:01:00.000Z',
        content: '<USER_REQUEST>\nUser <truncated 20 bytes>\n</USER_REQUEST>',
        truncated_fields: ['content'],
      },
      {
        type: 'SYSTEM_MESSAGE',
        step_index: 1,
        created_at: '2026-12-20T10:01:01.000Z',
        content: '[Message] timestamp=2026-12-20T10:01:01Z sender=system content=Remote <truncated 15 bytes>',
        truncated_fields: ['content'],
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: '2026-12-20T10:01:02.000Z',
        content: 'Plan <truncated 30 bytes>',
        thinking: 'Deep <truncated 10 bytes>',
        truncated_fields: ['content', 'thinking'],
      },
    ];
    const linesAFull = [
      {
        type: 'USER_INPUT',
        step_index: 0,
        created_at: '2026-12-20T10:01:00.000Z',
        content: '<USER_REQUEST>\nUser full prompt text\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
      },
      {
        type: 'SYSTEM_MESSAGE',
        step_index: 1,
        created_at: '2026-12-20T10:01:01.000Z',
        content: '[Message] timestamp=2026-12-20T10:01:01Z sender=system content=Remote full mobile prompt',
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: '2026-12-20T10:01:02.000Z',
        content: 'Plan completely hydrated',
        thinking: 'Deep completely hydrated',
      },
    ];

    writeFileSync(filesA.transcriptFile, jsonl(linesATrunc));
    const initA = watcher.getSessionDetail(convA, 50);
    assert.equal(initA.steps.length, 3);
    assert.equal(watcher._cache.get(convA).unresolvedTruncated.length, 3);

    const deltasA = [];
    watcher.on('steps_delta', (d) => {
      if (d.conversationId === convA) deltasA.push(d);
    });

    // Now flush transcript_full.jsonl without touching transcript.jsonl -> canReuseParsed path
    writeFileSync(filesA.fullFile, jsonl(linesAFull));
    watcher.scanNow(true, { full: false, onlyConvId: convA });

    assert.equal(deltasA.length, 1);
    assert.equal(deltasA[0].steps.length, 3);
    assert.equal(deltasA[0].steps[0].content, 'User full prompt text');
    assert.ok(!deltasA[0].steps[0].content.includes('<USER_REQUEST>'));
    assert.ok(!deltasA[0].steps[0].content.includes('<ADDITIONAL_METADATA>'));
    assert.equal(deltasA[0].steps[1].content, 'Remote full mobile prompt');
    assert.ok(!deltasA[0].steps[1].content.includes('[Message]'));
    assert.equal(deltasA[0].steps[2].content, 'Plan completely hydrated');
    assert.equal(deltasA[0].steps[2].thinking, 'Deep completely hydrated');
    assert.equal(watcher._cache.get(convA).unresolvedTruncated.length, 0);

    // Subcase B: canAppend (new line appended to transcript.jsonl at same time previous unresolved flushes)
    const convB = '22222222-2222-2222-2222-000000000002';
    const filesB = makeConv(brainRoot, convB);
    const b0 = {
      type: 'USER_INPUT',
      step_index: 0,
      created_at: '2026-12-20T10:02:00.000Z',
      content: '<USER_REQUEST>\nSeed message\n</USER_REQUEST>',
    };
    const b1Trunc = {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      created_at: '2026-12-20T10:02:01.000Z',
      content: 'Delayed <truncated 20 bytes>',
      truncated_fields: ['content'],
    };
    const b1Full = {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      created_at: '2026-12-20T10:02:01.000Z',
      content: 'Delayed step flushed during append!',
    };
    const b2 = {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      created_at: '2026-12-20T10:02:02.000Z',
      content: 'Newest appended step',
    };
    writeFileSync(filesB.transcriptFile, jsonl([b0]));
    writeFileSync(filesB.fullFile, jsonl([b0]));
    watcher.getSessionDetail(convB, 50);

    // Append truncated b1 before full flush
    writeFileSync(filesB.transcriptFile, jsonl([b0, b1Trunc]));
    watcher.scanNow(false, { full: false, onlyConvId: convB });
    assert.equal(watcher._cache.get(convB).unresolvedTruncated.length, 1);

    const deltasB = [];
    watcher.on('steps_delta', (d) => {
      if (d.conversationId === convB) deltasB.push(d);
    });

    // Now simultaneously append b2 to transcript.jsonl AND flush b1 + b2 to transcript_full.jsonl
    writeFileSync(filesB.transcriptFile, jsonl([b0, b1Trunc, b2]));
    writeFileSync(filesB.fullFile, jsonl([b0, b1Full, b2]));
    watcher.scanNow(true, { full: false, onlyConvId: convB });

    assert.equal(deltasB.length, 1);
    const bySeq = new Map(deltasB[0].steps.map((s) => [s.seq, s]));
    assert.equal(bySeq.get(1)?.content, 'Delayed step flushed during append!');
    assert.equal(bySeq.get(2)?.content, 'Newest appended step');
    assert.equal(watcher._cache.get(convB).unresolvedTruncated.length, 0);
  } finally {
    watcher.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('BrainWatcher delayed hydration does not resurrect answered ask_question, marks missing full entries scannedFromZero, and matches shifted indices', () => {
  const { tmp, brainRoot } = makeTempBrain();
  const watcher = new BrainWatcher({ brainRoots: [brainRoot] });
  try {
    // 1. Answered ask_question must stay answered after delayed hydration
    const convAsk = '33333333-3333-3333-3333-000000000001';
    const askFiles = makeConv(brainRoot, convAsk);
    const askTool = {
      name: 'ask_question',
      args: {
        questions: [{ question: 'Choose target?', options: ['macOS', 'Linux'] }],
      },
    };
    const askLinesTrunc = [
      {
        type: 'USER_INPUT',
        step_index: 0,
        created_at: '2026-12-20T10:03:00.000Z',
        content: '<USER_REQUEST>\nStart\n</USER_REQUEST>',
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-20T10:03:01.000Z',
        content: 'Question intro <truncated 10 bytes>',
        truncated_fields: ['content'],
        tool_calls: [askTool],
      },
      {
        type: 'GENERIC',
        step_index: 2,
        created_at: '2026-12-20T10:03:02.000Z',
        content: 'A1: macOS',
      },
    ];
    const askLinesFull = [
      askLinesTrunc[0],
      {
        ...askLinesTrunc[1],
        content: 'Question intro complete text',
        truncated_fields: undefined,
      },
      askLinesTrunc[2],
    ];
    writeFileSync(askFiles.transcriptFile, jsonl(askLinesTrunc));
    const askInit = watcher.getSessionDetail(convAsk, 50);
    assert.equal(askInit.summary.hasPendingQuestion, false);
    assert.equal(askInit.steps[1].toolCalls[0].questionPrompt.answered, true);
    assert.deepEqual(askInit.steps[1].toolCalls[0].questionPrompt.answers, ['macOS']);

    writeFileSync(askFiles.fullFile, jsonl(askLinesFull));
    watcher.scanNow(true, { full: false, onlyConvId: convAsk });

    const askAfter = watcher.getSessionDetail(convAsk, 50);
    assert.equal(askAfter.summary.hasPendingQuestion, false);
    assert.equal(askAfter.steps[1].content, 'Question intro complete text');
    assert.equal(askAfter.steps[1].toolCalls[0].questionPrompt.answered, true);
    assert.deepEqual(askAfter.steps[1].toolCalls[0].questionPrompt.answers, ['macOS']);

    // 2. Permanently missing line in transcript_full.jsonl sets scannedFromZero=true and skips repeated byte-0 scans
    const convMiss = '33333333-3333-3333-3333-000000000002';
    const missFiles = makeConv(brainRoot, convMiss);
    const m0 = {
      type: 'USER_INPUT',
      step_index: 0,
      created_at: '2026-12-20T10:04:00.000Z',
      content: '<USER_REQUEST>\nLine zero\n</USER_REQUEST>',
    };
    const m1Missing = {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      created_at: '2026-12-20T10:04:01.000Z',
      content: 'Forever missing <truncated 5 bytes>',
      truncated_fields: ['content'],
    };
    const m2Other = {
      type: 'GENERIC',
      step_index: 2,
      created_at: '2026-12-20T10:04:02.000Z',
      content: 'Unrelated later full entry',
    };
    writeFileSync(missFiles.transcriptFile, jsonl([m0, m1Missing]));
    writeFileSync(missFiles.fullFile, jsonl([m0]));
    watcher.getSessionDetail(convMiss, 50);

    const missEntry = watcher._cache.get(convMiss);
    assert.equal(missEntry.unresolvedTruncated.length, 1);
    assert.equal(missEntry.unresolvedTruncated[0].scannedFromZero, true);
    assert.ok(missEntry.fullParsedByteOffset > 0);

    const fullCalls = [];
    const origScan = watcher._scanJsonlFileChunked.bind(watcher);
    watcher._scanJsonlFileChunked = (filePath, opts) => {
      if (filePath === missFiles.fullFile) {
        fullCalls.push({ startByteOffset: opts.startByteOffset, endByteOffset: opts.endByteOffset });
      }
      return origScan(filePath, opts);
    };

    const prevFullOffset = missEntry.fullParsedByteOffset;
    writeFileSync(missFiles.fullFile, jsonl([m0, m2Other]));
    watcher.scanNow(true, { full: false, onlyConvId: convMiss });

    assert.equal(fullCalls.length, 1, 'should only run forward pass without backfill from 0');
    assert.equal(fullCalls[0].startByteOffset, prevFullOffset);
    assert.equal(watcher._cache.get(convMiss).unresolvedTruncated[0].scannedFromZero, true);

    // 3. Fallback matching by step_index|created_at when transcript_full.jsonl indices are shifted (+1)
    const convShift = '33333333-3333-3333-3333-000000000003';
    const shiftFiles = makeConv(brainRoot, convShift);
    const shiftCompact = [
      {
        type: 'USER_INPUT',
        step_index: 0,
        created_at: '2026-12-20T10:05:00.000Z',
        content: '<USER_REQUEST>\nShift start\n</USER_REQUEST>',
      },
      {
        type: 'SYSTEM_MESSAGE',
        step_index: 1,
        created_at: '2026-12-20T10:05:01.000Z',
        content: '[Message] timestamp=2026-12-20T10:05:01Z sender=system content=Remote <truncated 8 bytes>',
        truncated_fields: ['content'],
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: '2026-12-20T10:05:02.000Z',
        content: 'Short <truncated 8 bytes>',
        truncated_fields: ['content'],
      },
    ];
    const shiftFull = [
      {
        type: 'GENERIC',
        step_index: 99,
        created_at: '2026-12-20T10:04:59.000Z',
        content: 'Extra leading line shifting rawIdx by +1',
      },
      shiftCompact[0],
      {
        type: 'SYSTEM_MESSAGE',
        step_index: 1,
        created_at: '2026-12-20T10:05:01.000Z',
        content: '[Message] timestamp=2026-12-20T10:05:01Z sender=system content=Remote full shifted prompt',
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: '2026-12-20T10:05:02.000Z',
        content: 'Short full shifted reply',
      },
    ];
    writeFileSync(shiftFiles.transcriptFile, jsonl(shiftCompact));
    writeFileSync(shiftFiles.fullFile, jsonl(shiftFull));

    const shiftDetail = watcher.getSessionDetail(convShift, 50);
    assert.equal(shiftDetail.steps[1].content, 'Remote full shifted prompt');
    assert.ok(!shiftDetail.steps[1].content.includes('[Message]'));
    assert.equal(shiftDetail.steps[2].content, 'Short full shifted reply');
    assert.equal(watcher._cache.get(convShift).unresolvedTruncated.length, 0);
  } finally {
    watcher.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('BrainWatcher _scanJsonlFileChunked handles multibyte UTF-8 at 256 KiB boundary, EOF without newline, and incomplete JSON', () => {
  const { tmp, brainRoot } = makeTempBrain();
  const watcher = new BrainWatcher({ brainRoots: [brainRoot] });
  try {
    // 1. Multibyte Cyrillic + 4-byte emoji straddling exact 256 * 1024 byte chunk boundary
    const convUtf8 = '44444444-4444-4444-4444-000000000001';
    const utf8Files = makeConv(brainRoot, convUtf8);
    const prefixObj = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 0,
      created_at: '2026-12-20T11:00:00.000Z',
      content: '',
    });
    const contentKeyPos = prefixObj.indexOf('""') + 1;
    // Place 'Ж' (2 bytes) + '🚀' (4 bytes) so the multibyte char splits across 262144 bytes
    const padLen = 256 * 1024 - 1 - contentKeyPos;
    assert.ok(padLen > 0);
    const payloadStr = `${'a'.repeat(padLen)}Ж🚀ПриветМир`;
    const utf8Line = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 0,
      created_at: '2026-12-20T11:00:00.000Z',
      content: payloadStr,
    }) + '\n';
    const rawBuf = Buffer.from(utf8Line, 'utf-8');
    assert.ok(rawBuf.length > 256 * 1024);
    assert.ok((rawBuf[256 * 1024 - 1] & 0x80) !== 0, 'boundary byte must be inside a multibyte UTF-8 char');
    writeFileSync(utf8Files.transcriptFile, rawBuf);

    const utf8Detail = watcher.getSessionDetail(convUtf8, 50);
    assert.equal(utf8Detail.steps.length, 1);
    assert.equal(utf8Detail.steps[0].content, payloadStr);
    assert.ok(!utf8Detail.steps[0].content.includes('\uFFFD'), 'no replacement chars across 256 KiB boundary');

    // 2. EOF line without trailing '\n', followed by '\n' + new line (no duplicate / no rawLineCount drift)
    const convNoNl = '44444444-4444-4444-4444-000000000002';
    const noNlFiles = makeConv(brainRoot, convNoNl);
    const line0 = JSON.stringify({
      type: 'USER_INPUT',
      step_index: 0,
      created_at: '2026-12-20T11:01:00.000Z',
      content: '<USER_REQUEST>\nFirst no-newline line\n</USER_REQUEST>',
    });
    const line1 = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      created_at: '2026-12-20T11:01:01.000Z',
      content: 'Second line after newline',
    });
    writeFileSync(noNlFiles.transcriptFile, line0); // no trailing \n
    const firstRead = watcher.getSessionDetail(convNoNl, 50);
    assert.equal(firstRead.steps.length, 1);
    assert.equal(watcher._cache.get(convNoNl).rawLineCount, 1);
    assert.equal(watcher._cache.get(convNoNl).endedWithoutNewline, true);

    writeFileSync(noNlFiles.transcriptFile, `${line0}\n${line1}\n`);
    const secondRead = watcher.getSessionDetail(convNoNl, 50);
    assert.equal(secondRead.steps.length, 2);
    assert.equal(secondRead.totalSteps, 2);
    assert.equal(watcher._cache.get(convNoNl).rawLineCount, 2);
    assert.equal(watcher._cache.get(convNoNl).endedWithoutNewline, false);
    assert.equal(secondRead.steps[0].content, 'First no-newline line');
    assert.equal(secondRead.steps[1].content, 'Second line after newline');

    // 3. Incomplete truncated JSON at EOF waits until write completes
    const convInc = '44444444-4444-4444-4444-000000000003';
    const incFiles = makeConv(brainRoot, convInc);
    const good0 = JSON.stringify({
      type: 'USER_INPUT',
      step_index: 0,
      created_at: '2026-12-20T11:02:00.000Z',
      content: '<USER_REQUEST>\nGood line\n</USER_REQUEST>',
    });
    const full1 = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      created_at: '2026-12-20T11:02:01.000Z',
      content: 'Completed JSON reply',
    });
    const partial1 = full1.slice(0, Math.floor(full1.length / 2));

    writeFileSync(incFiles.transcriptFile, `${good0}\n${partial1}`);
    const incFirst = watcher.getSessionDetail(convInc, 50);
    assert.equal(incFirst.steps.length, 1);
    assert.equal(watcher._cache.get(convInc).rawLineCount, 1);
    const offsetBeforeComplete = watcher._cache.get(convInc).parsedByteOffset;

    writeFileSync(incFiles.transcriptFile, `${good0}\n${full1}\n`);
    const incSecond = watcher.getSessionDetail(convInc, 50);
    assert.equal(incSecond.steps.length, 2);
    assert.equal(incSecond.steps[1].content, 'Completed JSON reply');
    assert.equal(watcher._cache.get(convInc).rawLineCount, 2);
    assert.ok(watcher._cache.get(convInc).parsedByteOffset > offsetBeforeComplete);
  } finally {
    watcher.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('BrainWatcher Cold/Hot LRU, maxVisibleSteps, compactToolArgs, pagination, fast-scan, cleanup, scheduleScan, and uncached image lookup', async () => {
  const { tmp, brainRoot } = makeTempBrain();
  const watcher = new BrainWatcher({
    brainRoots: [brainRoot],
    maxHotSessions: 2,
    maxVisibleSteps: 25,
  });
  try {
    const wsDir = join(tmp, 'my-workspace');
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, 'package.json'), '{}');

    const parentId = '55555555-5555-5555-5555-000000000001';
    const subId = '55555555-5555-5555-5555-000000000099';
    const workingId = '55555555-5555-5555-5555-000000000002';
    const idle3 = '55555555-5555-5555-5555-000000000003';
    const idle4 = '55555555-5555-5555-5555-000000000004';
    const lateImgConv = '55555555-5555-5555-5555-000000000005';

    const parentFiles = makeConv(brainRoot, parentId);
    const subFiles = makeConv(brainRoot, subId);
    const workingFiles = makeConv(brainRoot, workingId);
    const idle3Files = makeConv(brainRoot, idle3);
    const idle4Files = makeConv(brainRoot, idle4);

    const longContent = 'X'.repeat(1200);
    const longArtifactSummary = 'S'.repeat(700);
    const longQuestion = 'Q'.repeat(700);
    const parentLines = [
      {
        type: 'USER_INPUT',
        step_index: 0,
        created_at: '2026-12-20T12:00:00.000Z',
        content: `Active Workspaces:\n- ${wsDir}\n<USER_REQUEST>\nParent task\n</USER_REQUEST>`,
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-20T12:00:01.000Z',
        content: 'Spawning subagent and writing artifact',
        tool_calls: [
          { name: 'invoke_subagent', args: { Role: 'Worker' } },
          {
            name: 'write_file',
            args: {
              Path: join(parentFiles.convDir, 'plan.md'),
              Content: longContent,
              ArtifactMetadata: { Summary: longArtifactSummary },
            },
          },
          {
            name: 'ask_question',
            args: {
              questions: [{ question: longQuestion, options: ['A', 'B'] }],
            },
          },
        ],
      },
      {
        type: 'GENERIC',
        step_index: 2,
        created_at: '2026-12-20T12:00:02.000Z',
        content: `{"conversationId":"${subId}"}`,
      },
    ];
    for (let i = 3; i < 40; i++) {
      parentLines.push({
        type: 'PLANNER_RESPONSE',
        step_index: i,
        created_at: `2026-12-20T12:00:${String(i).padStart(2, '0')}.000Z`,
        content: `Assistant step ${i}`,
      });
    }
    writeFileSync(parentFiles.transcriptFile, jsonl(parentLines));
    writeFileSync(
      subFiles.transcriptFile,
      jsonl([
        {
          type: 'SYSTEM_MESSAGE',
          step_index: 0,
          created_at: '2026-12-20T12:00:02.000Z',
          content: '[Message] timestamp=2026-12-20T12:00:02Z sender=parent content=Subagent job',
        },
      ]),
    );

    // workingId ends with USER_INPUT and fresh mtime -> status === 'working'
    writeFileSync(
      workingFiles.transcriptFile,
      jsonl([
        {
          type: 'USER_INPUT',
          step_index: 0,
          created_at: new Date().toISOString(),
          content: '<USER_REQUEST>\nStill running\n</USER_REQUEST>',
        },
      ]),
    );
    writeFileSync(
      idle3Files.transcriptFile,
      jsonl([
        {
          type: 'PLANNER_RESPONSE',
          step_index: 0,
          created_at: '2026-12-20T12:01:00.000Z',
          content: 'Idle 3 done',
        },
      ]),
    );
    writeFileSync(
      idle4Files.transcriptFile,
      jsonl([
        {
          type: 'PLANNER_RESPONSE',
          step_index: 0,
          created_at: '2026-12-20T12:02:00.000Z',
          content: 'Idle 4 done',
        },
      ]),
    );

    // 1. Cold initial scan keeps visibleSteps unloaded while populating summary, stepCount, workspaceHint, and O(1) subagent index
    watcher.scanNow(false, { full: true });
    const coldParent = watcher._cache.get(parentId);
    assert.equal(coldParent.stepsLoaded, false);
    assert.equal(coldParent.visibleSteps.length, 0);
    assert.equal(coldParent.stepCount, 40);
    assert.equal(coldParent.summary.workspaceHint, wsDir);
    assert.equal(coldParent.summary.title, 'Parent task');
    assert.equal(watcher._countSubagents(parentId), 1);

    // Preserve pendingDeltaEmit/pendingDeltaSteps across lazy hydration
    const sentinelDelta = [{ seq: 999, role: 'assistant', content: 'pending-delta' }];
    coldParent.pendingDeltaEmit = true;
    coldParent.pendingDeltaSteps = sentinelDelta;

    // 2. getSessionDetail hydrates up to maxVisibleSteps (25), preserves pending delta, and matches Flutter pagination contract
    const detail20 = watcher.getSessionDetail(parentId, 20);
    const hotParent = watcher._cache.get(parentId);
    assert.equal(hotParent.stepsLoaded, true);
    assert.equal(hotParent.pendingDeltaEmit, true);
    assert.deepEqual(hotParent.pendingDeltaSteps, sentinelDelta);
    assert.equal(detail20.visibleStepCount, 25);
    assert.equal(detail20.steps.length, 20);
    assert.equal(detail20.hasMoreSteps, true);
    assert.equal(detail20.totalSteps, 40);

    const detail25 = watcher.getSessionDetail(parentId, 25);
    assert.equal(detail25.visibleStepCount, 25);
    assert.equal(detail25.steps.length, 25);
    assert.equal(detail25.hasMoreSteps, false);

    // 3. compactToolArgs truncates Content > 512 chars, preserves artifactFileName, artifactSummary, workspaceHint, questionPrompt
    // Re-test with a fresh watcher whose maxVisibleSteps covers step 1
    const bigWatcher = new BrainWatcher({ brainRoots: [brainRoot], maxVisibleSteps: 100 });
    try {
      const fullParent = bigWatcher.getSessionDetail(parentId, 100);
      assert.equal(fullParent.summary.workspaceHint, wsDir);
      const step1 = fullParent.steps.find((s) => s.stepIndex === 1);
      const writeTc = step1.toolCalls.find((tc) => tc.name === 'write_file');
      const askTc = step1.toolCalls.find((tc) => tc.name === 'ask_question');
      assert.ok(writeTc.args.Content.length <= 513 && writeTc.args.Content.endsWith('…'));
      assert.equal(writeTc.artifactFileName, 'plan.md');
      assert.equal(writeTc.artifactSummary, longArtifactSummary);
      assert.equal(askTc.questionPrompt.questions[0].question, longQuestion);
    } finally {
      bigWatcher.stop();
    }

    // 4. Hot LRU evicts oldest non-working sessions beyond maxHotSessions (2), keeping workingId hot
    const wDetail = watcher.getSessionDetail(workingId, 20);
    assert.equal(wDetail.summary.status, 'working');
    watcher.getSessionDetail(idle3, 20);
    // At this point hotOrder should have dropped parentId (oldest non-working), keeping workingId + idle3
    assert.equal(watcher._cache.get(parentId).stepsLoaded, false);
    assert.equal(watcher._cache.get(parentId).visibleSteps.length, 0);
    assert.equal(watcher._cache.get(workingId).stepsLoaded, true);
    assert.equal(watcher._cache.get(idle3).stepsLoaded, true);

    watcher.getSessionDetail(idle4, 20);
    // Now idle3 evicted, workingId stays hot, idle4 hot
    assert.equal(watcher._cache.get(workingId).stepsLoaded, true);
    assert.equal(watcher._cache.get(idle3).stepsLoaded, false);
    assert.equal(watcher._cache.get(idle4).stepsLoaded, true);

    // 5. onlyConvId does not advance _lastScanAt/_lastFullSweepAt and neither onlyConvId nor full:false deletes other entries
    const prevLastScanAt = watcher._lastScanAt;
    const prevLastFullSweepAt = watcher._lastFullSweepAt;
    watcher.scanNow(false, { onlyConvId: idle4 });
    assert.equal(watcher._lastScanAt, prevLastScanAt);
    assert.equal(watcher._lastFullSweepAt, prevLastFullSweepAt);
    assert.ok(watcher._cache.has(parentId));
    assert.ok(watcher._cache.has(idle3));

    watcher.scanNow(true, { full: false });
    assert.ok(watcher._cache.has(parentId));
    assert.ok(watcher._cache.has(subId));

    // 6. Full scan after deleting subId folder cleans _subagentIds, _subagentParents, _subagentsByParent, _stoppedSessions, _hotOrder
    watcher.markSessionStopped(subId);
    watcher.getSessionDetail(subId, 20);
    assert.ok(watcher._subagentIds.has(subId));
    assert.equal(watcher._subagentParents.get(subId), parentId);
    assert.ok(watcher._subagentsByParent.get(parentId)?.has(subId));
    assert.ok(watcher._stoppedSessions.has(subId));
    assert.ok(watcher._hotOrder.has(subId));

    rmSync(subFiles.convDir, { recursive: true, force: true });
    watcher.scanNow(true, { full: true });
    assert.equal(watcher._cache.has(subId), false);
    assert.equal(watcher._subagentIds.has(subId), false);
    assert.equal(watcher._subagentParents.has(subId), false);
    assert.equal(watcher._subagentsByParent.has(parentId), false);
    assert.equal(watcher._stoppedSessions.has(subId), false);
    assert.equal(watcher._hotOrder.has(subId), false);

    // 7. resolveAllowedImagePath finds image for uncached conversationId via targeted onlyConvId
    const lateFiles = makeConv(brainRoot, lateImgConv);
    writeFileSync(lateFiles.transcriptFile, jsonl([{ type: 'USER_INPUT', step_index: 0, content: '<USER_REQUEST>\nImg\n</USER_REQUEST>' }]));
    const shotPath = join(lateFiles.convDir, 'preview.png');
    writeFileSync(shotPath, PNG_1X1);
    assert.equal(watcher._cache.has(lateImgConv), false);
    const imgRes = watcher.resolveAllowedImagePath({
      path: 'preview.png',
      conversationId: lateImgConv,
    });
    assert.equal(imgRes.ok, true);
    assert.equal(imgRes.fileName, 'preview.png');
    assert.equal(watcher._cache.has(lateImgConv), true);

    // 8. scheduleScan supports multiple independent timers and stop() cancels all pending timers
    const scanCalls = [];
    const origScanNow = watcher.scanNow.bind(watcher);
    watcher.scanNow = (emit, opts) => {
      scanCalls.push(opts?.onlyConvId || '');
      return origScanNow(emit, opts);
    };
    watcher.scheduleScan(30, { emitEvents: false, onlyConvId: idle3 });
    watcher.scheduleScan(90, { emitEvents: false, onlyConvId: idle4 });
    await new Promise((r) => setTimeout(r, 140));
    assert.deepEqual(scanCalls, [idle3, idle4]);

    const cancelledCalls = [];
    watcher.scanNow = (_emit, opts) => cancelledCalls.push(opts?.onlyConvId || '');
    watcher.scheduleScan(60, { emitEvents: false, onlyConvId: idle3 });
    watcher.scheduleScan(100, { emitEvents: false, onlyConvId: idle4 });
    watcher.stop();
    await new Promise((r) => setTimeout(r, 140));
    assert.deepEqual(cancelledCalls, []);
  } finally {
    watcher.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('LanDiscoveryBeacon lifecycle: repeated start/stop, pidFile hygiene, fail-closed stale reaping, and zero exit-listener leaks', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-beacon-test-'));
  const machineId = `test_mach_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const beacon = new LanDiscoveryBeacon({
    udpPort: 0,
    enableMdns: process.platform === 'darwin',
    stateDir: tmp,
    getInfo: () => ({
      machineId,
      machineName: 'Test-Beacon-Unit',
      port: 17443,
      lanIp: '127.0.0.1',
    }),
  });

  // Spawn an unrelated benign child process to verify _reapStaleMdnsProcesses never kills foreign PIDs
  const foreignChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
    stdio: 'ignore',
  });
  const baseExitListeners = process.listenerCount('exit');
  try {
    // Wait briefly so foreign PID is registered in ps
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(foreignChild.pid > 0);

    // Empty machineId must fail-closed and leave pidFile untouched
    writeFileSync(beacon.pidFile, JSON.stringify({ pid: foreignChild.pid, machineId: '' }));
    beacon._reapStaleMdnsProcesses('');
    assert.equal(existsSync(beacon.pidFile), true, 'empty machineId must return early without touching pidFile');
    assert.doesNotThrow(() => process.kill(foreignChild.pid, 0));

    // Foreign process PID in pidFile must NOT be killed, while stale pidFile is cleaned up
    beacon._reapStaleMdnsProcesses(machineId);
    assert.doesNotThrow(() => process.kill(foreignChild.pid, 0), 'foreign process must survive stale reaper');
    assert.equal(existsSync(beacon.pidFile), false, 'stale foreign pidFile entry should be removed');

    // Repeated start()/stop() cycles must not leak process 'exit' listeners
    await beacon.start();
    assert.ok(beacon.boundUdpPort > 0);
    if (process.platform === 'darwin' && existsSync('/usr/bin/dns-sd')) {
      assert.equal(existsSync(beacon.pidFile), true);
      const written = JSON.parse(readFileSync(beacon.pidFile, 'utf-8'));
      assert.equal(written.machineId, machineId);
      assert.ok(process.listenerCount('exit') <= baseExitListeners + 1);
    }

    // Repeated start() while already running replaces old mdnsProc cleanly without adding a second listener
    await beacon.start();
    assert.ok(process.listenerCount('exit') <= baseExitListeners + 1);
    await beacon.stop();
    assert.equal(existsSync(beacon.pidFile), false);
    assert.equal(process.listenerCount('exit'), baseExitListeners);

    await beacon.start();
    await beacon.stop();
    assert.equal(existsSync(beacon.pidFile), false);
    assert.equal(process.listenerCount('exit'), baseExitListeners);
  } finally {
    await beacon.stop().catch(() => {});
    try {
      foreignChild.kill('SIGKILL');
    } catch {}
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CloudflareConnector.isEdgeWsConnected works with mock WS lacking readyState', () => {
  const cf = new CloudflareConnector();
  assert.equal(cf.isEdgeWsConnected(), false);

  cf.mode = 'edge-worker';
  cf.status = 'connected';
  cf._ws = { send() {}, close() {} }; // intentionally no readyState property
  assert.equal(cf.isEdgeWsConnected(), true);

  cf.status = 'connecting';
  assert.equal(cf.isEdgeWsConnected(), false);

  cf.status = 'connected';
  cf.mode = 'cloudflared';
  assert.equal(cf.isEdgeWsConnected(), false);

  cf.mode = 'edge-worker';
  cf._ws = null;
  assert.equal(cf.isEdgeWsConnected(), false);
});

test('ApprovalGate uses finite expiresAt without timeoutMs and caps sessionAllowRules and turboConversations at 500 FIFO', async () => {
  const gate = new ApprovalGate({
    getMode: () => 'ask-mobile',
    hasActiveMobileClients: () => true,
    hasRecentMobileClients: () => true,
  });

  const capturedApprovals = [];
  const capturedQuestions = [];
  gate.on('approval_requested', (item) => {
    capturedApprovals.push(item);
    setImmediate(() => gate.decide({ id: item.id, decision: 'allow' }));
  });
  gate.on('question_requested', (item) => {
    capturedQuestions.push(item);
    setImmediate(() => gate.answerQuestion({ id: item.id, answers: ['Yes'] }));
  });

  const aprRes = await gate.evaluateHook({
    conversationId: 'conv-apr-1',
    toolCall: { name: 'run_command', args: { CommandLine: 'npm run build' } },
  });
  assert.equal(aprRes.decision, 'allow');
  assert.equal(capturedApprovals.length, 1);
  assert.equal(Number.isFinite(capturedApprovals[0].expiresAt), true);
  assert.ok(capturedApprovals[0].expiresAt > capturedApprovals[0].createdAt);

  const qRes = await gate.evaluateHook({
    conversationId: 'conv-qst-1',
    toolCall: {
      name: 'ask_question',
      args: { questions: [{ question: 'Proceed?', options: ['Yes', 'No'] }] },
    },
  });
  assert.equal(qRes.decision, 'deny');
  assert.equal(capturedQuestions.length, 1);
  assert.equal(Number.isFinite(capturedQuestions[0].expiresAt), true);
  assert.ok(capturedQuestions[0].expiresAt > capturedQuestions[0].createdAt);

  // FIFO cap 500 on turboConversations
  for (let i = 0; i < 505; i++) {
    gate.markConversationTurbo(`turbo-${i}`);
  }
  assert.equal(gate.turboConversations.size, 500);
  assert.equal(gate.turboConversations.has('turbo-0'), false);
  assert.equal(gate.turboConversations.has('turbo-4'), false);
  assert.equal(gate.turboConversations.has('turbo-5'), true);
  assert.equal(gate.turboConversations.has('turbo-504'), true);

  // FIFO cap 500 on sessionAllowRules
  for (let i = 0; i < 505; i++) {
    const convId = `rule-conv-${i}`;
    const p = gate.evaluateHook({
      conversationId: convId,
      toolCall: { name: 'run_command', args: { CommandLine: 'echo hi' } },
    });
    const last = [...gate.pending.keys()].at(-1);
    gate.decide({ id: last, decision: 'allow_session' });
    await p;
  }
  assert.equal(gate.sessionAllowRules.size, 500);
  assert.equal(gate.sessionAllowRules.has('rule-conv-0:run_command'), false);
  assert.equal(gate.sessionAllowRules.has('rule-conv-4:run_command'), false);
  assert.equal(gate.sessionAllowRules.has('rule-conv-5:run_command'), true);
  assert.equal(gate.sessionAllowRules.has('rule-conv-504:run_command'), true);
});

test('HostRegistry evicts dead PIDs from pidInfoCache and caps verifiedProjectIds at 500 FIFO', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-hostreg-test-'));
  try {
    const geminiDir = join(tmp, '.gemini');
    const stateDir = join(geminiDir, 'antigravity-remote');
    const daemonDir = join(geminiDir, 'antigravity', 'daemon');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(daemonDir, { recursive: true });

    writeFileSync(
      join(daemonDir, 'hub_12345.json'),
      JSON.stringify({ pid: 12345, httpPort: 41234, csrfToken: 'tok-1' }),
    );

    let alive = true;
    let inspectCount = 0;
    const reg = new HostRegistry({
      stateDir,
      geminiDir,
      discoverSystemHubs: true,
      isProcessAlive: (pid) => pid === 12345 && alive,
      inspectProcessArgs: (pid) => {
        inspectCount += 1;
        return `/Applications/Antigravity --hub --pid=${pid}`;
      },
    });
    assert.equal(inspectCount, 1);
    assert.equal(reg.hasKnownHost('127.0.0.1:41234'), true);

    // While alive, pidInfoCache prevents re-inspecting
    reg.refreshDaemonHubs({ force: true });
    assert.equal(inspectCount, 1);

    // When PID dies, cache entry is deleted and dead host is pruned
    alive = false;
    reg.refreshDaemonHubs({ force: true });
    assert.equal(reg.hasKnownHost('127.0.0.1:41234'), false);

    // If PID appears alive again later, cache miss forces fresh inspectProcessArgs
    alive = true;
    reg.refreshDaemonHubs({ force: true });
    assert.equal(inspectCount, 2);

    // Cap 500 on verifiedProjectIds (in-memory and persisted reload)
    for (let i = 0; i < 505; i++) {
      reg.setVerifiedProjectId(`conv-${i}`, `proj-${i}`, { persist: i === 504 });
    }
    assert.equal(reg.getVerifiedProjectId('conv-0'), '');
    assert.equal(reg.getVerifiedProjectId('conv-4'), '');
    assert.equal(reg.getVerifiedProjectId('conv-5'), 'proj-5');
    assert.equal(reg.getVerifiedProjectId('conv-504'), 'proj-504');

    const reloaded = new HostRegistry({
      stateDir,
      geminiDir,
      discoverSystemHubs: false,
    });
    assert.equal(reloaded.getVerifiedProjectId('conv-0'), '');
    assert.equal(reloaded.getVerifiedProjectId('conv-5'), 'proj-5');
    assert.equal(reloaded.getVerifiedProjectId('conv-504'), 'proj-504');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('PeerFederationManager caps pendingApprovals and pendingQuestions at 50', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-peer-cap-test-'));
  const mgr = new PeerFederationManager({
    stateDir: tmp,
    getSelfInfo: () => ({ machineId: 'self-1', machineName: 'Self' }),
    autoReconnect: false,
  });
  try {
    const rt = mgr._createPeerRuntime({
      peerId: 'peer-1',
      machineName: 'Peer One',
      lanUrl: 'http://127.0.0.1:17444',
      deviceToken: 'tok',
    });
    rt.status = 'connected';
    mgr._peers.set('peer-1', rt);

    for (let i = 0; i < 65; i++) {
      mgr._handlePeerEnvelope(rt, createEnvelope('approval.requested', { id: `a-${i}`, conversationId: 'c1' }));
      mgr._handlePeerEnvelope(rt, createEnvelope('question.requested', { id: `q-${i}`, conversationId: 'c1' }));
    }
    assert.equal(rt.pendingApprovals.length, 50);
    assert.equal(rt.pendingApprovals[0].id, 'a-15');
    assert.equal(rt.pendingApprovals[49].id, 'a-64');
    assert.equal(rt.pendingQuestions.length, 50);
    assert.equal(rt.pendingQuestions[0].id, 'q-15');
    assert.equal(rt.pendingQuestions[49].id, 'q-64');
  } finally {
    mgr.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('WsPeer handles _destroyTimer on end/close, slow-consumer close(1008), and _buf compaction', async () => {
  // 1. _destroyTimer fires after socket.emit('end') even after _markClosed()
  const pair1 = createDuplexPair();
  const peer1 = new WsPeer(pair1.serverSocket);
  let destroyed1 = false;
  const origDestroy1 = pair1.serverSocket.destroy.bind(pair1.serverSocket);
  pair1.serverSocket.destroy = (...args) => {
    destroyed1 = true;
    return origDestroy1(...args);
  };
  pair1.serverSocket.emit('end');
  assert.equal(peer1.readyState, 3);
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(destroyed1, true);

  // 2. socket.emit('close') clears _destroyTimer
  const pair2 = createDuplexPair();
  const peer2 = new WsPeer(pair2.serverSocket);
  let destroyed2 = false;
  pair2.serverSocket.destroy = () => {
    destroyed2 = true;
  };
  pair2.serverSocket.emit('end');
  assert.ok(peer2._destroyTimer);
  pair2.serverSocket.emit('close');
  assert.equal(peer2._destroyTimer, null);
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(destroyed2, false);

  // 3. Slow consumer (> 16 MiB writableLength) closes with code 1008
  const pair3 = createDuplexPair();
  const peer3 = new WsPeer(pair3.serverSocket);
  Object.defineProperty(pair3.serverSocket, 'writableLength', {
    get: () => 17 * 1024 * 1024,
    configurable: true,
  });
  const sent = peer3.sendText('blocked');
  assert.equal(sent, false);
  assert.equal(peer3.readyState, 2);
  const closeFrame = decodeServerFrame(pair3.writtenByServer[0]);
  assert.equal(closeFrame.opcode, 0x8);
  assert.equal(closeFrame.payload.readUInt16BE(0), 1008);
  peer3._markClosed(1008, 'Slow consumer');

  // 4. _buf compacts small tail after a large chunk (> 256 KiB backing buffer, < 64 KiB remaining)
  const pair4 = createDuplexPair();
  const peer4 = new WsPeer(pair4.serverSocket);
  const bigFrame = encodeClientFrame(0x1, 'Z'.repeat(300 * 1024));
  const tailPartial = encodeClientFrame(0x1, 'tail-fragment').subarray(0, 5);
  const combined = Buffer.concat([bigFrame, tailPartial]);
  assert.ok(combined.buffer.byteLength > 256 * 1024);
  peer4._onData(combined);
  assert.equal(peer4._buf.length, 5);
  assert.notEqual(peer4._buf.buffer, combined.buffer, 'small tail must be detached from large backing slab');
  assert.ok(
    peer4._buf.buffer.byteLength < combined.buffer.byteLength && peer4._buf.buffer.byteLength <= 128 * 1024,
    'small tail must reside on a compact buffer/pool slab (Node 26 Buffer pool slab is 65600 bytes)',
  );
  peer4._markClosed(1000, 'done');
});

test('http-helpers readJsonBody preserves split multibyte UTF-8 and rejects oversized payloads immediately', async () => {
  // 1. Multibyte UTF-8 Cyrillic + emoji split across Buffer chunks
  const req1 = new PassThrough();
  const payload = JSON.stringify({ msg: 'Привет 🚀 мир' });
  const buf = Buffer.from(payload, 'utf-8');
  const emojiStart = buf.indexOf(Buffer.from('🚀', 'utf-8'));
  const bodyPromise = readJsonBody(req1);
  req1.write(buf.subarray(0, emojiStart + 2));
  req1.write(buf.subarray(emojiStart + 2));
  req1.end();
  const parsed = await bodyPromise;
  assert.deepEqual(parsed, { msg: 'Привет 🚀 мир' });

  // 2. Oversized body rejects with 'Payload too large' and destroys request
  const req2 = new PassThrough();
  let destroyed = false;
  const origDestroy = req2.destroy.bind(req2);
  req2.destroy = (...args) => {
    destroyed = true;
    return origDestroy(...args);
  };
  const errPromise = assert.rejects(() => readJsonBody(req2, 32), {
    message: 'Payload too large',
  });
  req2.write(Buffer.alloc(40, 'a'));
  await errPromise;
  assert.equal(destroyed, true);
});

test('BridgeServer.broadcast skips serialization with 0 targets and filters federation peers by event type', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-bcast-test-'));
  const srv = new BridgeServer({
    port: 0,
    host: '127.0.0.1',
    stateDir: tmp,
    brainRoots: [],
    defaultWorkspace: tmp,
    discoveryPort: false,
    enableMdns: false,
    autoReconnectPeers: false,
  });
  try {
    // 1. Zero clients + disconnected edge -> must never serialize envelope
    let toJsonCalled = 0;
    const trapEnv = {
      type: 'noop',
      toJSON() {
        toJsonCalled += 1;
        throw new Error('Must not serialize when no targets');
      },
    };
    assert.doesNotThrow(() => srv.broadcast(trapEnv));
    assert.equal(toJsonCalled, 0);

    // 2. Normal client receives changes.updated, schedules.updated, and session.steps_delta;
    //    federation peer receives ONLY session.steps_delta.
    const normalMsgs = [];
    const fedMsgs = [];
    srv.lanPeers.add({
      meta: { isFederationPeer: false, device: { id: 'dev-1', name: 'Phone', platform: 'ios' } },
      sendText: (raw) => normalMsgs.push(JSON.parse(raw)),
    });
    srv.lanPeers.add({
      meta: { isFederationPeer: true, device: { id: 'peer-1', name: 'Peer', platform: 'bridge-peer' } },
      sendText: (raw) => fedMsgs.push(JSON.parse(raw)),
    });

    srv.changes.emit('changes_updated', [{ path: 'a.js' }]);
    srv.schedules.emit('updated', [{ id: 'sch-1' }]);
    srv.brain.emit('steps_delta', { conversationId: 'conv-1', steps: [] });

    assert.deepEqual(
      normalMsgs.map((m) => m.type),
      ['changes.updated', 'schedules.updated', 'session.steps_delta'],
    );
    assert.deepEqual(
      fedMsgs.map((m) => m.type),
      ['session.steps_delta'],
    );
  } finally {
    srv.lanPeers.clear();
    srv.brain.stop();
    srv.schedules.stop();
    srv.changes.clearTimers();
    srv.cloudflare.stop();
    srv.peers.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('BrainWatcher hot session retains stepsLoaded across incomplete line 0 completion, transcriptReset, and fullShrank', () => {
  const { tmp, brainRoot } = makeTempBrain();
  const watcher = new BrainWatcher({ brainRoots: [brainRoot], maxHotSessions: 4 });
  try {
    // 1. Hot session opened when parsedByteOffset === 0 (incomplete line 0) -> line 0 finishes -> scanNow(true)
    const convInc0 = '66666666-6666-6666-6666-000000000001';
    const inc0Files = makeConv(brainRoot, convInc0);
    const fullLine0 = JSON.stringify({
      type: 'USER_INPUT',
      step_index: 0,
      created_at: '2026-12-20T13:00:00.000Z',
      content: '<USER_REQUEST>\nCompleted line zero prompt\n</USER_REQUEST>',
    });
    writeFileSync(inc0Files.transcriptFile, fullLine0.slice(0, Math.floor(fullLine0.length / 2)));

    const inc0Init = watcher.getSessionDetail(convInc0, 50);
    assert.ok(inc0Init);
    const inc0EntryBefore = watcher._cache.get(convInc0);
    assert.equal(inc0EntryBefore.parsedByteOffset, 0);
    assert.equal(inc0EntryBefore.stepsLoaded, true);
    assert.equal(inc0EntryBefore.visibleSteps.length, 0);
    assert.equal(watcher._hotOrder.has(convInc0), true);

    writeFileSync(inc0Files.transcriptFile, `${fullLine0}\n`);
    watcher.scanNow(true);

    const inc0EntryAfter = watcher._cache.get(convInc0);
    assert.equal(inc0EntryAfter.stepsLoaded, true);
    assert.equal(inc0EntryAfter.visibleSteps.length, 1);
    assert.equal(inc0EntryAfter.visibleSteps[0].content, 'Completed line zero prompt');
    assert.ok(inc0EntryAfter.parsedByteOffset > 0);
    assert.equal(watcher._hotOrder.has(convInc0), true);
    assert.equal(watcher._hotOrder.size, 1);

    // 2. transcriptReset (file rewritten shorter) on hot session
    const convReset = '66666666-6666-6666-6666-000000000002';
    const resetFiles = makeConv(brainRoot, convReset);
    const longLines = [
      {
        type: 'USER_INPUT',
        step_index: 0,
        created_at: '2026-12-20T13:01:00.000Z',
        content: `<USER_REQUEST>\nInitial long prompt ${'L'.repeat(300)}\n</USER_REQUEST>`,
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-20T13:01:01.000Z',
        content: `Initial long reply ${'R'.repeat(300)}`,
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: '2026-12-20T13:01:02.000Z',
        content: `Extra step ${'E'.repeat(300)}`,
      },
    ];
    writeFileSync(resetFiles.transcriptFile, jsonl(longLines));
    const resetInit = watcher.getSessionDetail(convReset, 50);
    assert.equal(resetInit.steps.length, 3);
    const prevResetSize = watcher._cache.get(convReset).size;
    assert.equal(watcher._cache.get(convReset).stepsLoaded, true);

    const shortResetLines = [
      {
        type: 'USER_INPUT',
        step_index: 0,
        created_at: '2026-12-20T13:02:00.000Z',
        content: '<USER_REQUEST>\nShort reset prompt\n</USER_REQUEST>',
      },
    ];
    const shortResetPayload = jsonl(shortResetLines);
    assert.ok(Buffer.byteLength(shortResetPayload, 'utf-8') < prevResetSize);
    writeFileSync(resetFiles.transcriptFile, shortResetPayload);
    watcher.scanNow(true);

    const resetAfter = watcher._cache.get(convReset);
    assert.equal(resetAfter.stepsLoaded, true);
    assert.equal(resetAfter.visibleSteps.length, 1);
    assert.equal(resetAfter.visibleSteps[0].content, 'Short reset prompt');
    assert.equal(watcher._hotOrder.has(convReset), true);

    // 3. fullShrank (transcript_full.jsonl rewritten shorter) on hot session
    const convFullShrink = '66666666-6666-6666-6666-000000000003';
    const fullShrinkFiles = makeConv(brainRoot, convFullShrink);
    const fsTrunc = [
      {
        type: 'USER_INPUT',
        step_index: 0,
        created_at: '2026-12-20T13:03:00.000Z',
        content: '<USER_REQUEST>\nTrunc <truncated 50 bytes>\n</USER_REQUEST>',
        truncated_fields: ['content'],
      },
    ];
    const fsFullLong = [
      {
        type: 'USER_INPUT',
        step_index: 0,
        created_at: '2026-12-20T13:03:00.000Z',
        content: `<USER_REQUEST>\nOriginal full prompt ${'F'.repeat(400)}\n</USER_REQUEST>`,
      },
      {
        type: 'GENERIC',
        step_index: 1,
        created_at: '2026-12-20T13:03:01.000Z',
        content: `Padding entry ${'P'.repeat(400)}`,
      },
    ];
    writeFileSync(fullShrinkFiles.transcriptFile, jsonl(fsTrunc));
    writeFileSync(fullShrinkFiles.fullFile, jsonl(fsFullLong));

    const fsInit = watcher.getSessionDetail(convFullShrink, 50);
    assert.equal(fsInit.steps.length, 1);
    assert.ok(fsInit.steps[0].content.startsWith('Original full prompt '));
    const prevFullSize = watcher._cache.get(convFullShrink).fullSize;
    assert.ok(prevFullSize > 0);
    assert.equal(watcher._cache.get(convFullShrink).stepsLoaded, true);

    const fsFullShort = jsonl([
      {
        type: 'USER_INPUT',
        step_index: 0,
        created_at: '2026-12-20T13:03:00.000Z',
        content: '<USER_REQUEST>\nHydrated after fullShrank\n</USER_REQUEST>',
      },
    ]);
    assert.ok(Buffer.byteLength(fsFullShort, 'utf-8') < prevFullSize);
    writeFileSync(fullShrinkFiles.fullFile, fsFullShort);
    watcher.scanNow(true);

    const fsAfter = watcher._cache.get(convFullShrink);
    assert.equal(fsAfter.stepsLoaded, true);
    assert.equal(fsAfter.visibleSteps.length, 1);
    assert.equal(fsAfter.visibleSteps[0].content, 'Hydrated after fullShrank');
    assert.ok(fsAfter.fullSize < prevFullSize);
    assert.equal(watcher._hotOrder.has(convFullShrink), true);
  } finally {
    watcher.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('BrainWatcher cold scan does not set phantom hasPendingQuestion for answered truncated ask_question, but sets it when unanswered at tail', () => {
  const { tmp, brainRoot } = makeTempBrain();
  const watcher = new BrainWatcher({ brainRoots: [brainRoot] });
  try {
    const fullAskTool = {
      name: 'ask_question',
      args: {
        questions: [{ question: 'Choose platform?', options: ['macOS', 'Linux'] }],
      },
    };
    const truncatedAskTool = {
      name: 'ask_question',
      args: {
        questions: '<truncated 80 bytes>',
      },
    };

    // 1. Answered truncated ask_question must NOT produce phantom hasPendingQuestion
    const convAnswered = '77777777-7777-7777-7777-000000000001';
    const ansFiles = makeConv(brainRoot, convAnswered);
    const ansCompact = [
      {
        type: 'USER_INPUT',
        step_index: 0,
        created_at: '2026-12-20T14:00:00.000Z',
        content: '<USER_REQUEST>\nStart\n</USER_REQUEST>',
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-20T14:00:01.000Z',
        content: 'Asking user',
        truncated_fields: ['tool_calls'],
        tool_calls: [truncatedAskTool],
      },
      {
        type: 'GENERIC',
        step_index: 2,
        created_at: '2026-12-20T14:00:02.000Z',
        content: 'A1: macOS',
      },
    ];
    const ansFull = [
      ansCompact[0],
      {
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-20T14:00:01.000Z',
        content: 'Asking user',
        tool_calls: [fullAskTool],
      },
      ansCompact[2],
    ];
    writeFileSync(ansFiles.transcriptFile, jsonl(ansCompact));
    writeFileSync(ansFiles.fullFile, jsonl(ansFull));

    // 2. Positive case: unanswered truncated ask_question at the tail MUST set hasPendingQuestion: true
    const convPending = '77777777-7777-7777-7777-000000000002';
    const pendFiles = makeConv(brainRoot, convPending);
    const pendCompact = [
      {
        type: 'USER_INPUT',
        step_index: 0,
        created_at: '2026-12-20T14:01:00.000Z',
        content: '<USER_REQUEST>\nStart pending\n</USER_REQUEST>',
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-20T14:01:01.000Z',
        content: 'Waiting on user',
        truncated_fields: ['tool_calls'],
        tool_calls: [truncatedAskTool],
      },
    ];
    const pendFull = [
      pendCompact[0],
      {
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-20T14:01:01.000Z',
        content: 'Waiting on user',
        tool_calls: [fullAskTool],
      },
    ];
    writeFileSync(pendFiles.transcriptFile, jsonl(pendCompact));
    writeFileSync(pendFiles.fullFile, jsonl(pendFull));

    // 3. Non-answer step after truncated ask_question must mark it answered with empty answers (must NOT capture later GENERIC)
    const convNonAnswer = '77777777-7777-7777-7777-000000000003';
    const nonAnsFiles = makeConv(brainRoot, convNonAnswer);
    const nonAnsCompact = [
      {
        type: 'USER_INPUT',
        step_index: 0,
        created_at: '2026-12-20T14:02:00.000Z',
        content: '<USER_REQUEST>\nStart non-answer\n</USER_REQUEST>',
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-20T14:02:01.000Z',
        content: 'Asking before cancel',
        truncated_fields: ['tool_calls'],
        tool_calls: [truncatedAskTool],
      },
      {
        type: 'USER_INPUT',
        step_index: 2,
        created_at: '2026-12-20T14:02:02.000Z',
        content: '<USER_REQUEST>\nnever mind\n</USER_REQUEST>',
      },
      {
        type: 'GENERIC',
        step_index: 3,
        created_at: '2026-12-20T14:02:03.000Z',
        content: 'A1: unrelated',
      },
    ];
    const nonAnsFull = [
      nonAnsCompact[0],
      {
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-20T14:02:01.000Z',
        content: 'Asking before cancel',
        tool_calls: [fullAskTool],
      },
      nonAnsCompact[2],
      nonAnsCompact[3],
    ];
    writeFileSync(nonAnsFiles.transcriptFile, jsonl(nonAnsCompact));
    writeFileSync(nonAnsFiles.fullFile, jsonl(nonAnsFull));

    watcher.scanNow(false);

    const ansCold = watcher._cache.get(convAnswered);
    assert.ok(ansCold);
    assert.equal(ansCold.stepsLoaded, false);
    assert.equal(ansCold.summary.hasPendingQuestion, false);

    const pendCold = watcher._cache.get(convPending);
    assert.ok(pendCold);
    assert.equal(pendCold.stepsLoaded, false);
    assert.equal(pendCold.summary.hasPendingQuestion, true);

    const nonAnsCold = watcher._cache.get(convNonAnswer);
    assert.ok(nonAnsCold);
    assert.equal(nonAnsCold.stepsLoaded, false);
    assert.equal(nonAnsCold.summary.hasPendingQuestion, false);

    const ansDetail = watcher.getSessionDetail(convAnswered, 50);
    assert.equal(ansDetail.summary.hasPendingQuestion, false);
    assert.equal(ansDetail.steps[1].toolCalls[0].questionPrompt.answered, true);
    assert.deepEqual(ansDetail.steps[1].toolCalls[0].questionPrompt.answers, ['macOS']);

    const pendDetail = watcher.getSessionDetail(convPending, 50);
    assert.equal(pendDetail.summary.hasPendingQuestion, true);
    assert.equal(pendDetail.steps[1].toolCalls[0].questionPrompt.answered, false);

    const nonAnsDetail = watcher.getSessionDetail(convNonAnswer, 50);
    assert.equal(nonAnsDetail.summary.hasPendingQuestion, false);
    assert.equal(nonAnsDetail.steps[1].toolCalls[0].questionPrompt.answered, true);
    assert.deepEqual(nonAnsDetail.steps[1].toolCalls[0].questionPrompt.answers, []);
  } finally {
    watcher.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('BrainWatcher delayed hydration (canAppend) marks truncated ask_question answered with answers when answer arrives before transcript_full.jsonl flushes', () => {
  const { tmp, brainRoot } = makeTempBrain();
  const watcher = new BrainWatcher({ brainRoots: [brainRoot] });
  try {
    const convId = '77777777-7777-7777-7777-000000000004';
    const files = makeConv(brainRoot, convId);
    const fullAskTool = {
      name: 'ask_question',
      args: {
        questions: [{ question: 'Choose platform?', options: ['macOS', 'Linux'] }],
      },
    };
    const truncatedAskTool = {
      name: 'ask_question',
      args: {
        questions: '<truncated 80 bytes>',
      },
    };

    const h0 = {
      type: 'USER_INPUT',
      step_index: 0,
      created_at: '2026-12-20T14:05:00.000Z',
      content: '<USER_REQUEST>\nStart delayed ask\n</USER_REQUEST>',
    };
    const h1Trunc = {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      created_at: '2026-12-20T14:05:01.000Z',
      content: 'Asking user delayed',
      truncated_fields: ['tool_calls'],
      tool_calls: [truncatedAskTool],
    };
    const h1Full = {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      created_at: '2026-12-20T14:05:01.000Z',
      content: 'Asking user delayed',
      tool_calls: [fullAskTool],
    };
    const h2Answer = {
      type: 'GENERIC',
      step_index: 2,
      created_at: '2026-12-20T14:05:02.000Z',
      content: 'A1: Linux',
    };

    writeFileSync(files.transcriptFile, jsonl([h0]));
    writeFileSync(files.fullFile, jsonl([h0]));

    const init = watcher.getSessionDetail(convId, 50);
    assert.equal(init.steps.length, 1);
    assert.equal(watcher._hotOrder.has(convId), true);

    const deltas = [];
    watcher.on('steps_delta', (d) => {
      if (d.conversationId === convId) deltas.push(d);
    });

    // Tick 1: truncated ask_question appended to transcript.jsonl; transcript_full.jsonl not flushed yet
    appendFileSync(files.transcriptFile, jsonl([h1Trunc]));
    watcher.scanNow(true);
    assert.equal(watcher._cache.get(convId).stepsLoaded, true);
    assert.equal(watcher._cache.get(convId).unresolvedTruncated.length, 1);

    // Tick 2: answer arrives in transcript.jsonl before transcript_full.jsonl flushes
    appendFileSync(files.transcriptFile, jsonl([h2Answer]));
    watcher.scanNow(true);
    assert.equal(watcher._cache.get(convId).stepsLoaded, true);
    assert.equal(watcher._cache.get(convId).unresolvedTruncated.length, 1);

    // Tick 3: transcript_full.jsonl finally flushes the full ask_question line
    const deltasBeforeTick3 = deltas.length;
    appendFileSync(files.fullFile, jsonl([h1Full]));
    watcher.scanNow(true);

    const tick3Deltas = deltas.slice(deltasBeforeTick3);
    const emittedStep1 = tick3Deltas.flatMap((d) => d.steps).find((s) => s.seq === 1);
    assert.ok(emittedStep1, 'Tick 3 must emit hydrated step 1 in steps_delta');
    assert.equal(emittedStep1.toolCalls?.[0]?.questionPrompt?.answered, true);
    assert.deepEqual(emittedStep1.toolCalls?.[0]?.questionPrompt?.answers, ['Linux']);

    assert.equal(watcher._cache.get(convId).unresolvedTruncated.length, 0);
    assert.equal(watcher._cache.get(convId).summary.hasPendingQuestion, false);

    const detail = watcher.getSessionDetail(convId, 50);
    assert.equal(detail.summary.hasPendingQuestion, false);
    assert.equal(detail.steps[1].toolCalls[0].questionPrompt.answered, true);
    assert.deepEqual(detail.steps[1].toolCalls[0].questionPrompt.answers, ['Linux']);
  } finally {
    watcher.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('LanDiscoveryBeacon duplicate start closes previous udpSocket and whitespace machineId fails closed in _reapStaleMdnsProcesses', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-beacon-dup-test-'));
  const beacon = new LanDiscoveryBeacon({
    udpPort: 0,
    enableMdns: false,
    stateDir: tmp,
    getInfo: () => ({
      machineId: 'dup-socket-test-id',
      machineName: 'Test-Beacon-Dup',
      port: 17443,
      lanIp: '127.0.0.1',
    }),
  });

  const waitForClose = (sock, label) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for ${label} close event`));
      }, 500);
      timer.unref?.();
      sock.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });

  try {
    // Whitespace-only machineId must fail closed and leave pidFile intact
    const sentinelPidContent = JSON.stringify({ pid: 99999, machineId: '   ' });
    writeFileSync(beacon.pidFile, sentinelPidContent);
    beacon._reapStaleMdnsProcesses('   ');
    assert.equal(existsSync(beacon.pidFile), true, 'whitespace-only machineId must not delete pidFile');
    assert.equal(readFileSync(beacon.pidFile, 'utf-8'), sentinelPidContent);

    await beacon.start();
    const firstSock = beacon.udpSocket;
    assert.ok(firstSock);
    let firstClosed = false;
    const firstClosePromise = waitForClose(firstSock, 'first udpSocket').then(() => {
      firstClosed = true;
    });

    await beacon.start();
    const secondSock = beacon.udpSocket;
    assert.ok(secondSock);
    assert.notEqual(secondSock, firstSock);
    await firstClosePromise;
    assert.equal(firstClosed, true);

    let secondClosed = false;
    const secondClosePromise = waitForClose(secondSock, 'second udpSocket').then(() => {
      secondClosed = true;
    });

    await beacon.stop();
    await secondClosePromise;
    assert.equal(secondClosed, true);
    assert.equal(beacon.udpSocket, null);
  } finally {
    await beacon.stop().catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  }
});
