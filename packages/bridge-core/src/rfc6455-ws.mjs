/**
 * Zero-dependency RFC 6455 WebSocket Server implementation over Node `node:http` & `node:crypto`.
 * Designed so `@agy-remote/bridge-core` runs cleanly inside Antigravity's bundled Node runtime,
 * VS Code's Extension Host, or standalone CLI without native addons or external npm packages.
 */
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { constants as zlibConstants, deflateRawSync, inflateRawSync } from 'node:zlib';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 8 * 1024 * 1024; // 8 MiB incoming client->server cap (server->client is unbounded 64-bit)
const MAX_OUTBOUND_BUFFER_BYTES = 16 * 1024 * 1024;
const DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);
const COMPRESS_MIN_BYTES = 1024;

/**
 * Negotiates RFC 7692 `permessage-deflate` (§7.1) with strict parameter validation
 * and `no_context_takeover` in both directions.
 */
export function negotiatePermessageDeflate(extHeader) {
  const raw = Array.isArray(extHeader) ? extHeader.join(', ') : extHeader;
  if (!raw || typeof raw !== 'string') {
    return { enabled: false, header: '' };
  }

  for (const rawOffer of raw.split(',')) {
    const parts = rawOffer.trim().split(';');
    const name = (parts[0] || '').trim().toLowerCase();
    if (name !== 'permessage-deflate') continue;

    const seen = new Set();
    let valid = true;
    let hasServerMaxWindowBits = false;
    for (let i = 1; i < parts.length; i++) {
      const param = parts[i].trim();
      if (!param) {
        valid = false;
        break;
      }
      const eqIdx = param.indexOf('=');
      const hasVal = eqIdx >= 0;
      const key = (hasVal ? param.slice(0, eqIdx) : param).trim().toLowerCase();
      let val = hasVal ? param.slice(eqIdx + 1).trim() : '';
      if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
        val = val.slice(1, -1).trim();
      }
      if (!key || seen.has(key)) {
        valid = false;
        break;
      }
      seen.add(key);

      if (key === 'server_no_context_takeover' || key === 'client_no_context_takeover') {
        if (hasVal) {
          valid = false;
          break;
        }
      } else if (key === 'server_max_window_bits') {
        if (!hasVal || val !== '15') {
          valid = false;
          break;
        }
        hasServerMaxWindowBits = true;
      } else if (key === 'client_max_window_bits') {
        if (hasVal && !/^(?:[89]|1[0-5])$/.test(val)) {
          valid = false;
          break;
        }
      } else {
        valid = false;
        break;
      }
    }

    if (valid) {
      return {
        enabled: true,
        header: hasServerMaxWindowBits
          ? 'permessage-deflate; server_no_context_takeover; client_no_context_takeover; server_max_window_bits=15'
          : 'permessage-deflate; server_no_context_takeover; client_no_context_takeover',
      };
    }
  }

  return { enabled: false, header: '' };
}

export class WsPeer extends EventEmitter {
  /**
   * @param {import('node:stream').Duplex} socket
   * @param {Record<string, any>} meta
   * @param {{ permessageDeflate?: boolean }} [opts]
   */
  constructor(socket, meta = {}, opts = {}) {
    super();
    this.socket = socket;
    this.meta = meta;
    this.permessageDeflate = Boolean(opts?.permessageDeflate ?? meta?.permessageDeflate);
    this.readyState = 1; // OPEN
    this._buf = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = 0;
    this._fragmentCompressed = false;
    this._closeTimer = null;
    this._destroyTimer = null;
    this.lastPongAt = Date.now();
    this.lastActivityAt = Date.now();

    socket.setNoDelay?.(true);
    socket.setKeepAlive?.(true, 10_000);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => {
      if (this._destroyTimer) {
        clearTimeout(this._destroyTimer);
        this._destroyTimer = null;
      }
      this._markClosed(1006, 'socket_closed');
    });
    socket.on('end', () => {
      try {
        socket.end();
      } catch {}
      if (this._destroyTimer) clearTimeout(this._destroyTimer);
      this._destroyTimer = setTimeout(() => {
        this._destroyTimer = null;
        try {
          socket.destroy();
        } catch {}
      }, 150);
      this._destroyTimer.unref?.();
      this._markClosed(1000, 'socket_end');
    });
    socket.on('error', (err) => {
      if (this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
      this._markClosed(1011, err.message);
    });
  }

  sendText(str) {
    if (this.readyState !== 1) return false;
    const payload = Buffer.from(String(str), 'utf-8');
    return this._writeFrame(0x1, payload, { compress: true });
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  ping() {
    if (this.readyState !== 1) return false;
    return this._writeFrame(0x9, Buffer.alloc(0));
  }

  close(code = 1000, reason = '') {
    if (this.readyState !== 1) return;
    this.readyState = 2; // CLOSING
    const reasonBuf = Buffer.from(String(reason).slice(0, 120), 'utf-8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this._writeFrame(0x8, payload);
    if (this._closeTimer) clearTimeout(this._closeTimer);
    this._closeTimer = setTimeout(() => {
      this._closeTimer = null;
      try {
        this.socket.destroy();
      } catch {}
      this._markClosed(code, reason);
    }, 150);
    this._closeTimer.unref?.();
  }

  _writeFrame(opcode, payload, { compress = false } = {}) {
    if (this.socket.destroyed) return false;
    if ((opcode & 0x08) === 0 && (this.socket.writableLength || 0) > MAX_OUTBOUND_BUFFER_BYTES) {
      this.close(1008, 'Slow consumer');
      return false;
    }
    let outPayload = payload;
    let rsv1 = 0;
    if (
      compress &&
      this.permessageDeflate &&
      (opcode & 0x08) === 0 &&
      payload.length >= COMPRESS_MIN_BYTES
    ) {
      try {
        const deflated = deflateRawSync(payload, {
          level: zlibConstants.Z_BEST_SPEED,
          finishFlush: zlibConstants.Z_SYNC_FLUSH,
        });
        if (
          deflated.length >= 4 &&
          deflated.subarray(deflated.length - 4).equals(DEFLATE_TAIL)
        ) {
          const trimmed = deflated.subarray(0, deflated.length - 4);
          if (trimmed.length < payload.length) {
            outPayload = trimmed;
            rsv1 = 0x40;
          }
        }
      } catch {}
    }
    const len = outPayload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | rsv1 | (opcode & 0x0f);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | rsv1 | (opcode & 0x0f);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | rsv1 | (opcode & 0x0f);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, outPayload]));
      return true;
    } catch {
      return false;
    }
  }

  _inflateMessage(raw) {
    try {
      const input = Buffer.concat([raw, DEFLATE_TAIL]);
      return inflateRawSync(input, {
        finishFlush: zlibConstants.Z_SYNC_FLUSH,
        maxOutputLength: MAX_FRAME_BYTES,
      });
    } catch (err) {
      if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
        this.close(1009, 'Decompressed frame too large');
      } else {
        this.close(1007, 'Invalid compressed payload');
      }
      return null;
    }
  }

  _onData(chunk) {
    if (this.readyState !== 1) return;
    this.lastActivityAt = Date.now();
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;

    while (this._buf.length >= 2) {
      if (this.readyState !== 1) return;
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv1 = (b0 & 0x40) !== 0;
      const rsv23 = (b0 & 0x30) !== 0;
      const opcode = b0 & 0x0f;
      if (rsv23) {
        this.close(1002, 'Unsupported RSV bits');
        return;
      }
      if (rsv1 && (!this.permessageDeflate || opcode === 0x0 || (opcode & 0x08) !== 0)) {
        this.close(1002, 'Invalid RSV1 usage');
        return;
      }
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buf.length < 4) return;
        payloadLen = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buf.length < 10) return;
        const bigLen = this._buf.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          this.close(1009, 'Frame too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        this.close(1009, 'Frame too large');
        return;
      }

      const maskBytes = masked ? 4 : 0;
      const frameTotal = offset + maskBytes + payloadLen;
      if (this._buf.length < frameTotal) return;

      let payload = this._buf.subarray(offset + maskBytes, frameTotal);
      if (masked) {
        const mask = this._buf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }

      this._buf = frameTotal >= this._buf.length ? Buffer.alloc(0) : this._buf.subarray(frameTotal);
      if (
        this._buf.length > 0 &&
        this._buf.buffer.byteLength > 256 * 1024 &&
        this._buf.length < 64 * 1024
      ) {
        this._buf = Buffer.from(this._buf);
      }
      this._handleFrame(fin, opcode, payload, rsv1);
      if (this.readyState !== 1) return;
    }
  }

  _handleFrame(fin, opcode, payload, rsv1 = false) {
    if (opcode === 0x8) {
      // Close frame
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      const reason = payload.length > 2 ? payload.subarray(2).toString('utf-8') : '';
      if (this.readyState === 1) {
        this.readyState = 2;
        this._writeFrame(0x8, payload.subarray(0, Math.min(payload.length, 125)));
      }
      try {
        this.socket.end();
      } catch {}
      if (this._destroyTimer) clearTimeout(this._destroyTimer);
      this._destroyTimer = setTimeout(() => {
        this._destroyTimer = null;
        try {
          this.socket.destroy();
        } catch {}
      }, 150);
      this._destroyTimer.unref?.();
      this._markClosed(code, reason);
      return;
    }

    if (opcode === 0x9) {
      // Ping -> Pong
      this._writeFrame(0x0a, payload);
      return;
    }

    if (opcode === 0x0a) {
      // Pong
      this.lastPongAt = Date.now();
      this.emit('pong');
      return;
    }

    if (opcode === 0x0) {
      // Continuation frame
      if (this._fragmentOpcode === 0) {
        this.close(1002, 'Unexpected continuation frame');
        return;
      }
      this._fragments.push(payload);
      const total = this._fragments.reduce((acc, b) => acc + b.length, 0);
      if (total > MAX_FRAME_BYTES) {
        this.close(1009, 'Message too large');
        return;
      }
      if (fin) {
        let full = Buffer.concat(this._fragments);
        const origOpcode = this._fragmentOpcode;
        const wasCompressed = this._fragmentCompressed;
        this._fragments = [];
        this._fragmentOpcode = 0;
        this._fragmentCompressed = false;
        if (wasCompressed) {
          full = this._inflateMessage(full);
          if (!full) return;
        }
        if (origOpcode === 0x1) {
          this.emit('message', full.toString('utf-8'));
        } else {
          this.emit('binary', full);
        }
      }
      return;
    }

    if (opcode === 0x1 || opcode === 0x2) {
      if (this._fragmentOpcode !== 0) {
        this.close(1002, 'Unexpected new data frame');
        return;
      }
      if (!fin) {
        this._fragmentOpcode = opcode;
        this._fragmentCompressed = rsv1;
        this._fragments = [payload];
        return;
      }
      let data = payload;
      if (rsv1) {
        data = this._inflateMessage(data);
        if (!data) return;
      }
      if (opcode === 0x1) {
        this.emit('message', data.toString('utf-8'));
      } else {
        this.emit('binary', data);
      }
    }
  }

  _markClosed(code, reason) {
    if (this._closeTimer) {
      clearTimeout(this._closeTimer);
      this._closeTimer = null;
    }
    this._buf = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = 0;
    this._fragmentCompressed = false;
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', { code, reason });
  }
}

/**
 * Completes an HTTP -> RFC 6455 WebSocket upgrade and returns a `WsPeer`.
 */
export function upgradeToWebSocket(req, socket, head, meta = {}) {
  const key = req.headers['sec-websocket-key'];
  if (!key || typeof key !== 'string') {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = createHash('sha1').update(key.trim() + WS_GUID).digest('base64');
  const ext = negotiatePermessageDeflate(req.headers?.['sec-websocket-extensions']);
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
  ];
  if (ext.enabled) {
    headers.push(`Sec-WebSocket-Extensions: ${ext.header}`);
  }
  headers.push('\r\n');
  socket.write(headers.join('\r\n'));

  const peer = new WsPeer(
    socket,
    { ...meta, permessageDeflate: ext.enabled },
    { permessageDeflate: ext.enabled },
  );
  if (head && head.length > 0) {
    peer._onData(head);
  }
  return peer;
}

