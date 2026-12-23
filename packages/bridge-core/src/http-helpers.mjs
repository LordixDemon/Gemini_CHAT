/**
 * Reusable HTTP utility helpers for `@agy-remote/bridge-core`:
 * CORS headers, JSON body parsing with size limits, Bearer token extraction,
 * and path-traversal-safe static PWA asset serving.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { constants as zlibConstants, gzipSync } from 'node:zlib';

export const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB
const GZIP_MIN_BYTES = 1024;

export function acceptsGzip(req) {
  const header = req?.headers?.['accept-encoding'];
  if (!header || typeof header !== 'string') return false;
  for (const rawPart of header.split(',')) {
    const parts = rawPart.trim().split(';');
    const coding = (parts[0] || '').trim().toLowerCase();
    if (coding !== 'gzip' && coding !== 'x-gzip') continue;
    let q = 1;
    let qInvalid = false;
    for (let i = 1; i < parts.length; i++) {
      const kv = parts[i].trim().split('=');
      if (kv[0]?.trim().toLowerCase() === 'q') {
        const parsed = Number(kv[1]?.trim());
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          qInvalid = true;
        } else {
          q = parsed;
        }
      }
    }
    if (!qInvalid && q > 0) return true;
  }
  return false;
}

export function applyCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Bridge-Secret');
}

export function sendJson(res, status, data, req = null) {
  const raw = Buffer.from(JSON.stringify(data), 'utf-8');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  let body = raw;
  if (req && raw.length >= GZIP_MIN_BYTES && acceptsGzip(req)) {
    const compressed = gzipSync(raw, { level: zlibConstants.Z_BEST_SPEED });
    if (compressed.length < raw.length) {
      body = compressed;
      headers['Content-Encoding'] = 'gzip';
      headers['Vary'] = 'Accept-Encoding';
    }
  }
  headers['Content-Length'] = String(body.length);
  res.writeHead(status, headers);
  res.end(body);
}

export function extractBearerToken(req, url) {
  const authHeader = req?.headers?.authorization || '';
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return url?.searchParams?.get('token') || '';
}

export function readJsonBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      rejectPromise(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf-8');
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        chunks.length = 0;
        fail(new Error('Payload too large'));
        req.destroy?.();
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = totalBytes > 0 ? Buffer.concat(chunks, totalBytes).toString('utf-8') : '';
      chunks.length = 0;
      if (!raw.trim()) {
        resolvePromise({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectPromise(new Error('JSON body must be an object'));
          return;
        }
        resolvePromise(parsed);
      } catch {
        rejectPromise(new Error('Invalid JSON body'));
      }
    });

    req.on('error', fail);
  });
}

export function serveStaticAsset(res, rootDir, fileName, contentType, req = null) {
  const resolvedRoot = resolve(rootDir);
  const fullTarget = resolve(resolvedRoot, String(fileName || ''));
  const rel = relative(resolvedRoot, fullTarget);

  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return sendJson(res, 403, { ok: false, error: 'Forbidden asset path' }, req);
  }

  if (!existsSync(fullTarget) || !statSync(fullTarget).isFile()) {
    return sendJson(res, 404, { ok: false, error: `Missing asset ${fileName}` }, req);
  }

  const content = readFileSync(fullTarget);
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': 'no-cache',
  };
  let body = content;
  if (req && content.length >= GZIP_MIN_BYTES && acceptsGzip(req)) {
    const compressed = gzipSync(content, { level: zlibConstants.Z_BEST_SPEED });
    if (compressed.length < content.length) {
      body = compressed;
      headers['Content-Encoding'] = 'gzip';
      headers['Vary'] = 'Accept-Encoding';
    }
  }
  headers['Content-Length'] = String(body.length);
  res.writeHead(200, headers);
  res.end(body);
}

