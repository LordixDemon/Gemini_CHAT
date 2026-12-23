/**
 * Wave 1 runtime verification test suite:
 *   #10 fs.watch immediate delta emission & watcher lifecycle cleanup
 *   #11 RFC 7692 permessage-deflate negotiation/framing & HTTP gzip helpers
 *   #12 image-thumbnails.mjs & BrainWatcher async image/chunk thumbnailing
 *   #14 /internal/metrics auth/schema/redaction, host.metrics RPC, & ramAlert
 *   #8  bridge-daemon.mjs rotating logger & install-daemon.mjs service renderers
 */
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import { constants as zlibConstants, deflateRawSync, deflateSync, gunzipSync, inflateRawSync } from 'node:zlib';

import {
  BrainWatcher,
  BridgeServer,
  WsPeer,
  acceptsGzip,
  negotiatePermessageDeflate,
  sendJson,
} from '../packages/bridge-core/src/index.mjs';
import {
  clampThumbWidth,
  getOrCreateThumbnail,
} from '../packages/bridge-core/src/image-thumbnails.mjs';
import {
  createRotatingFileLogger,
  parseDaemonArgs,
  resolveBridgeModulePath,
  rotateLogFiles,
} from '../packages/bridge-core/bin/bridge-daemon.mjs';
import {
  renderLinuxSystemdUnit,
  renderMacLaunchAgentPlist,
  renderWindowsLauncherCmd,
} from '../scripts/install-daemon.mjs';

const DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);

function createDuplexPair() {
  let sideA;
  let sideB;
  const writtenByServer = [];

  sideA = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      writtenByServer.push(Buffer.from(chunk));
      if (!sideB.destroyed) sideB.push(chunk);
      cb();
    },
    final(cb) {
      if (!sideB.destroyed) sideB.push(null);
      cb();
    },
  });

  sideB = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      if (!sideA.destroyed) sideA.push(chunk);
      cb();
    },
    final(cb) {
      if (!sideA.destroyed) sideA.push(null);
      cb();
    },
  });

  return { serverSocket: sideA, clientSocket: sideB, writtenByServer };
}

function encodeClientFrame(opcode, payload, { fin = true, masked = true, rsv = 0 } = {}) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf-8');
  const len = body.length;
  const maskBit = masked ? 0x80 : 0x00;
  let header;

  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = (fin ? 0x80 : 0x00) | (rsv & 0x70) | (opcode & 0x0f);
    header[1] = maskBit | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0x00) | (rsv & 0x70) | (opcode & 0x0f);
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0x00) | (rsv & 0x70) | (opcode & 0x0f);
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  if (!masked) {
    return Buffer.concat([header, body]);
  }

  const maskKey = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const maskedBody = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    maskedBody[i] = body[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, maskedBody]);
}

function decodeServerFrame(buf) {
  const fin = (buf[0] & 0x80) !== 0;
  const rsv1 = (buf[0] & 0x40) !== 0;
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
  return {
    fin,
    rsv1,
    opcode,
    payload: buf.subarray(offset, offset + len),
    totalBytes: offset + len,
  };
}

function deflateNoTail(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf-8');
  const compressed = deflateRawSync(buf, {
    level: zlibConstants.Z_BEST_SPEED,
    finishFlush: zlibConstants.Z_SYNC_FLUSH,
  });
  assert.ok(compressed.length >= 4 && compressed.subarray(compressed.length - 4).equals(DEFLATE_TAIL));
  return compressed.subarray(0, compressed.length - 4);
}

function makeMockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: Buffer.alloc(0),
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = { ...headers };
    },
    end(chunk) {
      this.body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ''), 'utf-8');
    },
  };
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function generateNoisyPng(width, height) {
  const rowStride = 1 + width * 3;
  const raw = Buffer.allocUnsafe(rowStride * height);
  let seed = 0x12345678;
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowStride;
    raw[rowStart] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      // Deterministic pseudo-random pixels so PNG > 60 KiB and JPEG thumbnail is much smaller
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const off = rowStart + 1 + x * 3;
      const block = ((x >> 2) ^ (y >> 2)) & 0xff;
      raw[off] = ((seed >>> 24) & 0x3f) ^ block;
      raw[off + 1] = ((seed >>> 16) & 0x3f) ^ ((x * 255) / width);
      raw[off + 2] = ((seed >>> 8) & 0x3f) ^ ((y * 255) / height);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = deflateSync(raw);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function httpGetJson(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8');
        resolve({ status: res.statusCode || 0, headers: res.headers, text, json: JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function connectRawWs({ port, path, token }) {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host: '127.0.0.1', port });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const messages = [];
    const waiters = [];

    const drainFrames = () => {
      while (buf.length >= 2) {
        const frame = decodeServerFrame(buf);
        if (buf.length < frame.totalBytes) break;
        buf = buf.subarray(frame.totalBytes);
        if (frame.opcode === 0x1) {
          const text = frame.rsv1
            ? inflateRawSync(Buffer.concat([frame.payload, DEFLATE_TAIL]), {
                finishFlush: zlibConstants.Z_SYNC_FLUSH,
              }).toString('utf-8')
            : frame.payload.toString('utf-8');
          const msg = JSON.parse(text);
          messages.push(msg);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].pred(msg)) {
              const w = waiters.splice(i, 1)[0];
              clearTimeout(w.timer);
              w.resolve(msg);
            }
          }
        }
      }
    };

    sock.on('error', reject);
    sock.on('connect', () => {
      const key = Buffer.from('wave1-test-key-01').toString('base64');
      sock.write(
        [
          `GET ${path} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          `Authorization: Bearer ${token}`,
          '\r\n',
        ].join('\r\n'),
      );
    });
    sock.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const headText = buf.subarray(0, idx).toString('utf-8');
        if (!headText.startsWith('HTTP/1.1 101')) {
          sock.destroy();
          reject(new Error(`WS upgrade failed: ${headText}`));
          return;
        }
        upgraded = true;
        buf = buf.subarray(idx + 4);
        resolve({
          socket: sock,
          sendJson(obj) {
            sock.write(encodeClientFrame(0x1, JSON.stringify(obj)));
          },
          waitFor(pred, timeoutMs = 4000) {
            const existing = messages.find(pred);
            if (existing) return Promise.resolve(existing);
            return new Promise((resWait, rejWait) => {
              const timer = setTimeout(() => {
                rejWait(new Error('Timed out waiting for WS message'));
              }, timeoutMs);
              waiters.push({ pred, resolve: resWait, timer });
            });
          },
          close() {
            return new Promise((resClose) => {
              if (sock.destroyed) return resClose();
              sock.once('close', resClose);
              sock.destroy();
            });
          },
        });
      }
      drainFrames();
    });
  });
}

test('#10 fs.watch emits steps_delta in <400ms with 60s pollIntervalMs and cleans up watchers', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-w1-fswatch-'));
  const brainRoot = join(tempRoot, 'brain');
  const convId = 'aaaaaaaa-1111-2222-3333-444444444444';
  const logsDir = join(brainRoot, convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });

  const transcriptFile = join(logsDir, 'transcript.jsonl');
  writeFileSync(
    transcriptFile,
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date().toISOString(),
      content: '<USER_REQUEST>\nWatch me\n</USER_REQUEST>',
    }) + '\n',
  );

  const watcher = new BrainWatcher({
    brainRoots: [brainRoot],
    pollIntervalMs: 60_000,
    enableFsWatch: true,
    maxFsWatchers: 8,
  });

  t.after(() => {
    watcher.stop();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  // Before start() -> zero active watchers
  assert.equal(watcher._activeWatchers.size, 0);

  watcher.start();
  assert.ok(watcher._activeWatchers.size >= 1, 'Expected active fs.watch for working session');

  // Allow macOS FSEvents/kqueue registration to settle before measuring append-to-delta latency
  await new Promise((r) => setTimeout(r, 40));

  let tAppend = 0;
  const deltaPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('steps_delta did not fire via fs.watch within 1500ms')), 1500);
    watcher.once('steps_delta', (ev) => {
      clearTimeout(timer);
      resolve({ ev, elapsedMs: Date.now() - tAppend });
    });
  });

  tAppend = Date.now();
  appendFileSync(
    transcriptFile,
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date().toISOString(),
      thinking: 'Fast fs.watch update',
      content: 'Live delta arrived',
    }) + '\n',
  );

  const { ev, elapsedMs } = await deltaPromise;
  assert.equal(ev.conversationId, convId);
  assert.ok(elapsedMs < 400, `Expected fs.watch latency < 400ms, got ${elapsedMs}ms`);

  // _removeFromCache detaches watcher
  watcher._removeFromCache(convId);
  assert.equal(watcher._activeWatchers.size, 0);

  // Append a working step, re-discover, and confirm stop() detaches all watchers
  appendFileSync(
    transcriptFile,
    JSON.stringify({
      step_index: 2,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date().toISOString(),
      content: '<USER_REQUEST>\nKeep watching\n</USER_REQUEST>',
    }) + '\n',
  );
  watcher.scanNow(false, { full: true });
  assert.ok(watcher._activeWatchers.size >= 1);
  watcher.stop();
  assert.equal(watcher._activeWatchers.size, 0);
});

test('#11 negotiatePermessageDeflate enforces RFC 7692 parameter validation', () => {
  assert.deepEqual(negotiatePermessageDeflate('permessage-deflate'), {
    enabled: true,
    header: 'permessage-deflate; server_no_context_takeover; client_no_context_takeover',
  });
  assert.equal(
    negotiatePermessageDeflate(
      'permessage-deflate; client_max_window_bits=12; server_max_window_bits=15; client_no_context_takeover; server_no_context_takeover',
    ).enabled,
    true,
  );
  assert.equal(
    negotiatePermessageDeflate('permessage-deflate; client_max_window_bits').enabled,
    true,
  );

  // Reject invalid server_max_window_bits=10, duplicates, unknown params, and valued no_context_takeover
  assert.equal(
    negotiatePermessageDeflate('permessage-deflate; server_max_window_bits=10').enabled,
    false,
  );
  assert.equal(
    negotiatePermessageDeflate('permessage-deflate; client_no_context_takeover; client_no_context_takeover').enabled,
    false,
  );
  assert.equal(
    negotiatePermessageDeflate('permessage-deflate; unknown_param=1').enabled,
    false,
  );
  assert.equal(
    negotiatePermessageDeflate('permessage-deflate; server_no_context_takeover=1').enabled,
    false,
  );
  // Skip invalid first offer, accept valid second offer
  assert.equal(
    negotiatePermessageDeflate('permessage-deflate; server_max_window_bits=10, permessage-deflate').enabled,
    true,
  );

  // Echo server_max_window_bits=15 when offered; reject leading-zero 015
  const srvMax15 = negotiatePermessageDeflate('permessage-deflate; server_max_window_bits=15');
  assert.equal(srvMax15.enabled, true);
  assert.ok(
    srvMax15.header.includes('server_max_window_bits=15'),
    `Expected header to include server_max_window_bits=15, got: ${srvMax15.header}`,
  );
  assert.equal(
    negotiatePermessageDeflate('permessage-deflate; server_max_window_bits=015').enabled,
    false,
  );
});

test('#11 WsPeer permessage-deflate round-trip, fragmentation, empty, small, and error codes', async () => {
  // 1. Valid negotiated session
  const pair = createDuplexPair();
  const peer = new WsPeer(pair.serverSocket, {}, { permessageDeflate: true });
  const received = [];
  peer.on('message', (m) => received.push(m));

  // Outbound >= 1024 B compressed with RSV1 and stripped 00 00 ff ff tail
  const largeText = 'Wave1-deflate-payload-'.repeat(120);
  assert.ok(Buffer.byteLength(largeText) >= 1024);
  assert.equal(peer.sendText(largeText), true);
  const outLarge = decodeServerFrame(pair.writtenByServer[0]);
  assert.equal(outLarge.rsv1, true);
  assert.equal(outLarge.opcode, 0x1);
  assert.ok(!outLarge.payload.subarray(outLarge.payload.length - 4).equals(DEFLATE_TAIL));
  const inflatedOut = inflateRawSync(Buffer.concat([outLarge.payload, DEFLATE_TAIL]), {
    finishFlush: zlibConstants.Z_SYNC_FLUSH,
  }).toString('utf-8');
  assert.equal(inflatedOut, largeText);

  // Outbound < 1024 B stays uncompressed
  pair.writtenByServer.length = 0;
  const smallText = 'tiny-uncompressed';
  assert.equal(peer.sendText(smallText), true);
  const outSmall = decodeServerFrame(pair.writtenByServer[0]);
  assert.equal(outSmall.rsv1, false);
  assert.equal(outSmall.payload.toString('utf-8'), smallText);

  // Inbound compressed message (>= 1024 B)
  const inLarge = 'Inbound-compressed-'.repeat(100);
  pair.clientSocket.write(encodeClientFrame(0x1, deflateNoTail(inLarge), { rsv: 0x40 }));

  // Inbound fragmented compressed message (RSV1 only on first frame)
  const inFrag = 'Fragmented-deflate-'.repeat(90);
  const fragDeflated = deflateNoTail(inFrag);
  const mid = Math.floor(fragDeflated.length / 2);
  pair.clientSocket.write(encodeClientFrame(0x1, fragDeflated.subarray(0, mid), { fin: false, rsv: 0x40 }));
  pair.clientSocket.write(encodeClientFrame(0x0, fragDeflated.subarray(mid), { fin: true, rsv: 0 }));

  // Inbound empty compressed message (0x00)
  pair.clientSocket.write(encodeClientFrame(0x1, Buffer.from([0x00]), { rsv: 0x40 }));

  await new Promise((r) => setImmediate(r));
  assert.deepEqual(received, [inLarge, inFrag, '']);

  // 2. close(1002) on RSV2 and RSV3
  for (const rsvBit of [0x20, 0x10]) {
    const p = createDuplexPair();
    new WsPeer(p.serverSocket, {}, { permessageDeflate: true });
    p.clientSocket.write(encodeClientFrame(0x1, 'bad', { rsv: rsvBit }));
    await new Promise((r) => setImmediate(r));
    const close = decodeServerFrame(p.writtenByServer[0]);
    assert.equal(close.opcode, 0x8);
    assert.equal(close.payload.readUInt16BE(0), 1002);
  }

  // 3. close(1002) on RSV1 without negotiation
  {
    const p = createDuplexPair();
    new WsPeer(p.serverSocket, {}, { permessageDeflate: false });
    p.clientSocket.write(encodeClientFrame(0x1, Buffer.from([0x00]), { rsv: 0x40 }));
    await new Promise((r) => setImmediate(r));
    const close = decodeServerFrame(p.writtenByServer[0]);
    assert.equal(close.opcode, 0x8);
    assert.equal(close.payload.readUInt16BE(0), 1002);
  }

  // 4. close(1002) on RSV1 on continuation frame
  {
    const p = createDuplexPair();
    new WsPeer(p.serverSocket, {}, { permessageDeflate: true });
    p.clientSocket.write(encodeClientFrame(0x1, 'part1', { fin: false }));
    p.clientSocket.write(encodeClientFrame(0x0, 'part2', { fin: true, rsv: 0x40 }));
    await new Promise((r) => setImmediate(r));
    const close = decodeServerFrame(p.writtenByServer[0]);
    assert.equal(close.opcode, 0x8);
    assert.equal(close.payload.readUInt16BE(0), 1002);
  }

  // 5. close(1009) on zip-bomb (> 8 MiB after decompression)
  {
    const p = createDuplexPair();
    new WsPeer(p.serverSocket, {}, { permessageDeflate: true });
    const bomb = deflateNoTail(Buffer.alloc(9 * 1024 * 1024, 0x41));
    assert.ok(bomb.length < 128 * 1024, 'Bomb compressed payload should be compact');
    p.clientSocket.write(encodeClientFrame(0x2, bomb, { rsv: 0x40 }));
    await new Promise((r) => setImmediate(r));
    const close = decodeServerFrame(p.writtenByServer[0]);
    assert.equal(close.opcode, 0x8);
    assert.equal(close.payload.readUInt16BE(0), 1009);
  }

  // 6. close(1007) on corrupted deflate payload
  {
    const p = createDuplexPair();
    new WsPeer(p.serverSocket, {}, { permessageDeflate: true });
    p.clientSocket.write(encodeClientFrame(0x1, Buffer.from([0xff, 0xff, 0xde, 0xad]), { rsv: 0x40 }));
    await new Promise((r) => setImmediate(r));
    const close = decodeServerFrame(p.writtenByServer[0]);
    assert.equal(close.opcode, 0x8);
    assert.equal(close.payload.readUInt16BE(0), 1007);
  }
});

test('#11 acceptsGzip and sendJson gzip compression behavior', () => {
  assert.equal(acceptsGzip({ headers: { 'accept-encoding': 'gzip' } }), true);
  assert.equal(acceptsGzip({ headers: { 'accept-encoding': 'br, gzip;q=0.5' } }), true);
  assert.equal(acceptsGzip({ headers: { 'accept-encoding': 'gzip;q=0' } }), false);
  assert.equal(acceptsGzip({ headers: { 'accept-encoding': 'gzip;q=0.000' } }), false);
  assert.equal(acceptsGzip({ headers: { 'accept-encoding': 'br, deflate' } }), false);

  const bigPayload = { data: 'compressible-text-'.repeat(120) };
  const gzipReq = { headers: { 'accept-encoding': 'gzip' } };

  // Large payload + gzip header -> valid gzip + Vary
  const resGz = makeMockRes();
  sendJson(resGz, 200, bigPayload, gzipReq);
  assert.equal(resGz.statusCode, 200);
  assert.equal(resGz.headers['Content-Encoding'], 'gzip');
  assert.equal(resGz.headers['Vary'], 'Accept-Encoding');
  assert.deepEqual(JSON.parse(gunzipSync(resGz.body).toString('utf-8')), bigPayload);

  // req = null -> no Content-Encoding
  const resNull = makeMockRes();
  sendJson(resNull, 200, bigPayload, null);
  assert.equal(resNull.headers['Content-Encoding'], undefined);
  assert.deepEqual(JSON.parse(resNull.body.toString('utf-8')), bigPayload);

  // Small payload (< 1024 B) -> no Content-Encoding
  const resSmall = makeMockRes();
  sendJson(resSmall, 200, { ok: true }, gzipReq);
  assert.equal(resSmall.headers['Content-Encoding'], undefined);
  assert.deepEqual(JSON.parse(resSmall.body.toString('utf-8')), { ok: true });
});

test('#12 image-thumbnails.mjs & BrainWatcher async image/chunk thumbnailing', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-w1-thumbs-'));
  const brainRoot = join(tempRoot, 'brain');
  const cacheDir = join(tempRoot, 'thumb-cache');
  const convId = 'bbbbbbbb-1111-2222-3333-444444444444';
  const convDir = join(brainRoot, convId);
  const logsDir = join(convDir, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date().toISOString(),
      content: '<USER_REQUEST>\nThumb test\n</USER_REQUEST>',
    }) + '\n',
  );

  t.after(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  // clampThumbWidth
  assert.equal(clampThumbWidth(undefined), 480);
  assert.equal(clampThumbWidth(0), 480);
  assert.equal(clampThumbWidth(-100), 480);
  assert.equal(clampThumbWidth(12), 64);
  assert.equal(clampThumbWidth(5000), 1024);
  assert.equal(clampThumbWidth(320.9), 320);

  // Bypass rules: SVG, <= 48 KiB, relative path, dash-prefixed path
  assert.equal(
    await getOrCreateThumbnail({
      path: join(convDir, 'x.svg'),
      mimeType: 'image/svg+xml',
      sizeBytes: 100_000,
      cacheDir,
    }),
    null,
  );
  assert.equal(
    await getOrCreateThumbnail({
      path: join(convDir, 'small.png'),
      mimeType: 'image/png',
      sizeBytes: 48 * 1024,
      cacheDir,
    }),
    null,
  );
  assert.equal(
    await getOrCreateThumbnail({
      path: 'relative/pic.png',
      mimeType: 'image/png',
      sizeBytes: 100_000,
      cacheDir,
    }),
    null,
  );
  assert.equal(
    await getOrCreateThumbnail({
      path: '-leading-dash.png',
      mimeType: 'image/png',
      sizeBytes: 100_000,
      cacheDir,
    }),
    null,
  );

  // Generate a real 900x900 noisy PNG (> 60 KiB)
  const pngPath = join(convDir, 'large-noise.png');
  const pngBuf = generateNoisyPng(900, 900);
  assert.ok(pngBuf.length > 60 * 1024, `Expected PNG > 60 KiB, got ${pngBuf.length}`);
  writeFileSync(pngPath, pngBuf);
  const pngStat = statSync(pngPath);

  const thumb1 = await getOrCreateThumbnail({
    path: pngPath,
    mimeType: 'image/png',
    sizeBytes: pngStat.size,
    mtimeMs: pngStat.mtimeMs,
    maxWidth: 320,
    cacheDir,
  });
  assert.ok(thumb1, 'Expected real JPEG thumbnail to be generated');
  assert.equal(thumb1.isThumbnail, true);
  assert.equal(thumb1.mimeType, 'image/jpeg');
  assert.ok(thumb1.sizeBytes > 0 && thumb1.sizeBytes < pngStat.size);
  const thumbBytes = readFileSync(thumb1.path);
  assert.equal(thumbBytes[0], 0xff);
  assert.equal(thumbBytes[1], 0xd8);

  // Cache hit on second call
  const thumb2 = await getOrCreateThumbnail({
    path: pngPath,
    mimeType: 'image/png',
    sizeBytes: pngStat.size,
    mtimeMs: pngStat.mtimeMs,
    maxWidth: 320,
    cacheDir,
  });
  assert.deepEqual(thumb2, thumb1);

  // Concurrent deduplication with Promise.all on fresh width (256)
  const concurrent = await Promise.all(
    Array.from({ length: 5 }, () =>
      getOrCreateThumbnail({
        path: pngPath,
        mimeType: 'image/png',
        sizeBytes: pngStat.size,
        mtimeMs: pngStat.mtimeMs,
        maxWidth: 256,
        cacheDir,
      }),
    ),
  );
  assert.ok(concurrent[0]?.isThumbnail);
  for (const item of concurrent) {
    assert.deepEqual(item, concurrent[0]);
  }

  // BrainWatcher.readImageFileAsync & readImageChunkAsync with thumb: true
  const watcher = new BrainWatcher({ brainRoots: [brainRoot], thumbCacheDir: cacheDir });
  const imgRes = await watcher.readImageFileAsync({
    path: pngPath,
    conversationId: convId,
    thumb: true,
    maxWidth: 320,
  });
  assert.equal(imgRes.ok, true);
  assert.equal(imgRes.isThumbnail, true);
  assert.equal(imgRes.mimeType, 'image/jpeg');
  assert.ok(imgRes.sizeBytes < pngStat.size);
  assert.equal(imgRes.buffer[0], 0xff);
  assert.equal(imgRes.buffer[1], 0xd8);

  const chunkParts = [];
  let chunkIndex = 0;
  let totalChunks = 1;
  let totalBytes = 0;
  while (chunkIndex < totalChunks) {
    const ch = await watcher.readImageChunkAsync({
      path: pngPath,
      conversationId: convId,
      thumb: true,
      maxWidth: 320,
      chunkSize: 1024,
      chunkIndex,
    });
    assert.equal(ch.ok, true);
    assert.equal(ch.isThumbnail, true);
    assert.equal(ch.mimeType, 'image/jpeg');
    totalChunks = ch.totalChunks;
    totalBytes = ch.totalBytes;
    chunkParts.push(Buffer.from(ch.base64Data, 'base64'));
    chunkIndex += 1;
  }
  const assembled = Buffer.concat(chunkParts);
  assert.equal(assembled.length, totalBytes);
  assert.equal(assembled[0], 0xff);
  assert.equal(assembled[1], 0xd8);

  // Inaccessible cacheDir (existing regular file -> ENOTDIR on mkdirSync) returns null without unhandledRejection
  const blockedCacheDir = join(tempRoot, 'cache-is-a-file');
  writeFileSync(blockedCacheDir, 'blocker');
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const blockedThumb = await getOrCreateThumbnail({
      path: pngPath,
      mimeType: 'image/png',
      sizeBytes: pngStat.size,
      mtimeMs: pngStat.mtimeMs,
      maxWidth: 200,
      cacheDir: blockedCacheDir,
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(blockedThumb, null);
    assert.equal(unhandled.length, 0, `Unexpected unhandledRejection: ${unhandled.join(', ')}`);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('#14 /internal/metrics auth, schema, secret redaction, ramAlert, and host.metrics RPC', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-w1-metrics-'));
  const stateDir = join(tempRoot, 'state');
  const brainRoot = join(tempRoot, 'brain');
  const convId = 'cccccccc-1111-2222-3333-444444444444';
  const logsDir = join(brainRoot, convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date().toISOString(),
      content: '<USER_REQUEST>\nMetrics test\n</USER_REQUEST>',
    }) + '\n',
  );

  const prevCanary = process.env.AGY_TEST_CANARY_SECRET;
  const prevRamLimit = process.env.AGY_BRIDGE_RAM_ALERT_MB;
  const canarySecret = 'SUPER_SECRET_CANARY_987654321';
  process.env.AGY_TEST_CANARY_SECRET = canarySecret;
  process.env.AGY_BRIDGE_RAM_ALERT_MB = '128';

  const server = new BridgeServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    brainRoots: [brainRoot],
    defaultWorkspace: tempRoot,
    enableMdns: false,
  });

  const status = await server.start();
  let mobileWs = null;
  let fedWs = null;
  t.after(async () => {
    if (mobileWs) await mobileWs.close();
    if (fedWs) await fedWs.close();
    await server.stop();
    if (prevCanary === undefined) delete process.env.AGY_TEST_CANARY_SECRET;
    else process.env.AGY_TEST_CANARY_SECRET = prevCanary;
    if (prevRamLimit === undefined) delete process.env.AGY_BRIDGE_RAM_ALERT_MB;
    else process.env.AGY_BRIDGE_RAM_ALERT_MB = prevRamLimit;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;

  // 1. Without X-Bridge-Secret -> 403
  const unauth = await httpGetJson(`${baseUrl}/internal/metrics`);
  assert.equal(unauth.status, 403);

  // Pair one mobile client and one inbound federation peer (pairing rotates PIN after each call)
  const mobilePair = server.auth.pairDevice({
    pin: server.auth.getPairingInfo().pin,
    deviceName: 'TestPhone',
    platform: 'android',
  });
  const fedPair = server.auth.pairDevice({
    pin: server.auth.getPairingInfo().pin,
    deviceName: 'PeerMac',
    platform: 'bridge-peer',
  });
  assert.ok(mobilePair.ok && fedPair.ok);

  mobileWs = await connectRawWs({
    port: server.port,
    path: '/ws',
    token: mobilePair.deviceToken,
  });
  fedWs = await connectRawWs({
    port: server.port,
    path: '/ws?federation=peer',
    token: fedPair.deviceToken,
  });
  await new Promise((r) => setTimeout(r, 30));

  // 2. With X-Bridge-Secret -> 200
  const ipcSecret = server.auth.state.ipcSecret;
  const authRes = await httpGetJson(`${baseUrl}/internal/metrics`, {
    'X-Bridge-Secret': ipcSecret,
  });
  assert.equal(authRes.status, 200);
  assert.equal(authRes.json.ok, true);

  const m = authRes.json.metrics;
  assert.ok(m.memory.rssBytes > 0);
  assert.ok(m.memory.heapUsedBytes > 0);
  assert.ok(m.memory.heapTotalBytes > 0);
  assert.equal(typeof m.ramAlert.active, 'boolean');
  assert.equal(m.ramAlert.thresholdMb, 128);
  assert.equal(m.ramAlert.active, m.memory.rssBytes >= 128 * 1048576);
  assert.equal(m.ws.mobileLanClients, 1);
  assert.equal(m.ws.inboundFederationPeers, 1);
  assert.ok(m.brain.cachedSessions >= 1);

  // Must not leak secrets or env
  assert.ok(!authRes.text.includes(ipcSecret));
  assert.ok(!authRes.text.includes(canarySecret));
  assert.ok(!authRes.text.includes('ipcSecret'));
  assert.ok(!authRes.text.includes('csrfToken'));
  assert.ok(!authRes.text.includes('process.env'));

  // 3. RPC host.metrics -> host.metrics.result
  mobileWs.sendJson({
    v: 'arp.v1',
    type: 'host.metrics',
    reqId: 'req-metrics-1',
    ts: Date.now(),
    payload: {},
  });
  const rpcRes = await mobileWs.waitFor(
    (msg) => msg.type === 'host.metrics.result' && msg.reqId === 'req-metrics-1',
  );
  assert.equal(rpcRes.payload.ok, true);
  assert.equal(rpcRes.payload.metrics.ws.mobileLanClients, 1);
  assert.equal(rpcRes.payload.metrics.ws.inboundFederationPeers, 1);
  assert.ok(rpcRes.payload.metrics.memory.rssBytes > 0);
  assert.equal(rpcRes.payload.metrics.ramAlert.thresholdMb, 128);
  assert.equal(rpcRes.payload.metrics.brain.cachedSessions, m.brain.cachedSessions);

  // 4. AGY_BRIDGE_RAM_ALERT_MB edge cases: empty/whitespace/non-positive -> default 600; fractional -> floored int
  const savedRamEnv = process.env.AGY_BRIDGE_RAM_ALERT_MB;
  try {
    for (const invalidVal of ['', '   ', '0', '-500']) {
      process.env.AGY_BRIDGE_RAM_ALERT_MB = invalidVal;
      const edgeRes = await httpGetJson(`${baseUrl}/internal/metrics`, {
        'X-Bridge-Secret': ipcSecret,
      });
      assert.equal(edgeRes.status, 200);
      assert.equal(
        edgeRes.json.metrics.ramAlert.thresholdMb,
        600,
        `Expected default 600 for AGY_BRIDGE_RAM_ALERT_MB=${JSON.stringify(invalidVal)}`,
      );
    }
    process.env.AGY_BRIDGE_RAM_ALERT_MB = '256.9';
    const fracRes = await httpGetJson(`${baseUrl}/internal/metrics`, {
      'X-Bridge-Secret': ipcSecret,
    });
    assert.equal(fracRes.status, 200);
    assert.equal(fracRes.json.metrics.ramAlert.thresholdMb, 256);
  } finally {
    if (savedRamEnv === undefined) delete process.env.AGY_BRIDGE_RAM_ALERT_MB;
    else process.env.AGY_BRIDGE_RAM_ALERT_MB = savedRamEnv;
  }
});

test('#8 bridge-daemon rotating logger and install-daemon renderers', (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-w1-daemon-'));
  t.after(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  // 1. rotateLogFiles direct behavior (.log -> .log.1 -> .log.2)
  const directLog = join(tempRoot, 'direct.log');
  writeFileSync(directLog, 'small');
  assert.equal(rotateLogFiles(directLog, 100), false);

  writeFileSync(directLog, 'A'.repeat(120));
  assert.equal(rotateLogFiles(directLog, 100), true);
  assert.equal(readFileSync(`${directLog}.1`, 'utf-8'), 'A'.repeat(120));

  writeFileSync(directLog, 'B'.repeat(120));
  assert.equal(rotateLogFiles(directLog, 100), true);
  assert.equal(readFileSync(`${directLog}.1`, 'utf-8'), 'B'.repeat(120));
  assert.equal(readFileSync(`${directLog}.2`, 'utf-8'), 'A'.repeat(120));

  // 2. createRotatingFileLogger rolls over across .log -> .log.1 -> .log.2
  const logFile = join(tempRoot, 'bridge-daemon.log');
  const logger = createRotatingFileLogger({ logFilePath: logFile, maxBytes: 120 });
  try {
    logger.write('INFO', '1'.repeat(100));
    logger.write('INFO', '2'.repeat(100));
    logger.write('INFO', '3'.repeat(100));
    logger.write('INFO', '4'.repeat(100));
  } finally {
    logger.close();
  }
  assert.ok(statSync(logFile).size > 0);
  assert.ok(statSync(`${logFile}.1`).size >= 120);
  assert.ok(statSync(`${logFile}.2`).size >= 120);

  // 2b. Boundary rotation: two ~70 B entries at maxBytes: 120 rotate on entry #2 (force: true)
  const boundaryLog = join(tempRoot, 'boundary.log');
  const boundaryLogger = createRotatingFileLogger({ logFilePath: boundaryLog, maxBytes: 120 });
  try {
    // "[ISO] [INFO] " (34 B) + 35 B + "\n" (1 B) = 70 B per entry
    boundaryLogger.write('INFO', 'X'.repeat(35));
    boundaryLogger.write('INFO', 'Y'.repeat(35));
  } finally {
    boundaryLogger.close();
  }
  const rotatedSize = statSync(`${boundaryLog}.1`).size;
  const activeSize = statSync(boundaryLog).size;
  assert.ok(rotatedSize > 0 && rotatedSize <= 120, `Expected .1 size in (0, 120], got ${rotatedSize}`);
  assert.ok(activeSize > 0 && activeSize <= 120, `Expected active .log size in (0, 120], got ${activeSize}`);
  assert.ok(readFileSync(`${boundaryLog}.1`, 'utf-8').includes('X'.repeat(35)));
  assert.ok(readFileSync(boundaryLog, 'utf-8').includes('Y'.repeat(35)));

  // 2c. resolveBridgeModulePath uses AGY_BRIDGE_REPO_DIR fallback; parseDaemonArgs(['--port=']) keeps default 7443
  const emptyScriptDir = join(tempRoot, 'empty-script');
  const fakeHome = join(tempRoot, 'empty-home');
  const fakeRepo = join(tempRoot, 'fake-repo');
  const fakeRepoIndex = join(fakeRepo, 'packages', 'bridge-core', 'src', 'index.mjs');
  mkdirSync(emptyScriptDir, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(join(fakeRepo, 'packages', 'bridge-core', 'src'), { recursive: true });
  writeFileSync(fakeRepoIndex, 'export class BridgeServer {}\n');

  const prevRepoDir = process.env.AGY_BRIDGE_REPO_DIR;
  const prevHome = process.env.HOME;
  try {
    process.env.HOME = fakeHome;
    process.env.AGY_BRIDGE_REPO_DIR = fakeRepo;
    assert.equal(resolveBridgeModulePath('', emptyScriptDir), fakeRepoIndex);
  } finally {
    if (prevRepoDir === undefined) delete process.env.AGY_BRIDGE_REPO_DIR;
    else process.env.AGY_BRIDGE_REPO_DIR = prevRepoDir;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }

  const emptyPortArgs = parseDaemonArgs(['--port=']);
  assert.equal(emptyPortArgs.port, undefined);
  const defaultPortServer = new BridgeServer({
    port: emptyPortArgs.port,
    host: '127.0.0.1',
    stateDir: join(tempRoot, 'port-state'),
    brainRoots: [],
    enableMdns: false,
  });
  assert.equal(defaultPortServer.requestedPort, 7443);

  // 3. Service config renderers
  const common = {
    nodeBin: '/usr/local/bin/node',
    daemonScript: '/home/user/.gemini/antigravity-remote/bridge-daemon.mjs',
    stateDir: '/home/user/.gemini/antigravity-remote',
    port: 7443,
    workspace: '/home/user/project',
  };

  const plist = renderMacLaunchAgentPlist(common);
  assert.ok(plist.includes('<string>--log-file</string>'));
  assert.ok(plist.includes('<key>StandardOutPath</key>\n    <string>/dev/null</string>'));
  assert.ok(plist.includes('launchd-stderr.log'));

  const unit = renderLinuxSystemdUnit(common);
  assert.ok(unit.includes('StandardOutput=journal'));
  assert.ok(!unit.includes('--log-file'));

  const cmd = renderWindowsLauncherCmd(common);
  assert.ok(cmd.includes('if %ERRORLEVEL% EQU 75 goto loop'));
  assert.ok(cmd.includes('--log-file'));
});
