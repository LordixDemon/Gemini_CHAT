/**
 * Antigravity Remote Control — Sidecar Backend (`control-pane`).
 * Uses `sidecar_sdk` (`SidecarApp`) when launched by Antigravity 2.0 / IDE,
 * with a clean standalone HTTP fallback for local testing.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const bundledFile = join(__dirname, 'bridge-bundle.mjs');
const initialBundleMtimeMs = existsSync(bundledFile) ? statSync(bundledFile).mtimeMs : 0;

// Load bundled zero-dep BridgeCore when installed in ~/.gemini/config/plugins,
// or workspace source during monorepo development.
const bridgeModulePath = initialBundleMtimeMs
  ? './bridge-bundle.mjs'
  : '../../../../packages/bridge-core/src/index.mjs';

const { readJsonBody, sendJson, startOrAttachBridge } = await import(bridgeModulePath);

const bridgeOpts = {
  webClientDir: existsSync(join(__dirname, 'web-client')) ? join(__dirname, 'web-client') : undefined,
};

let bridgeHandle = await startOrAttachBridge(bridgeOpts);

let shuttingDown = false;
let heartbeatTimer = null;

async function gracefulShutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  const hardTimeout = new Promise((resolve) => {
    const t = setTimeout(resolve, 3000);
    t.unref?.();
  });
  try {
    await Promise.race([
      Promise.resolve().then(() => bridgeHandle?.server?.stop?.()),
      hardTimeout,
    ]);
  } catch {}
  process.exit(exitCode);
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    void gracefulShutdown(0);
  });
}

// Keep this Antigravity window's LS registered across Bridge restarts and auto-revive if Bridge exited
let heartbeatBusy = false;
heartbeatTimer = setInterval(async () => {
  if (heartbeatBusy || shuttingDown) return;
  heartbeatBusy = true;
  try {
    if (initialBundleMtimeMs && existsSync(bundledFile)) {
      const currentMtime = statSync(bundledFile).mtimeMs;
      if (currentMtime !== initialBundleMtimeMs) {
        await gracefulShutdown(75);
        return;
      }
    }
    await bridgeHandle.client.registerSelfHost();
  } catch {
    if (shuttingDown) return;
    try {
      bridgeHandle = await startOrAttachBridge(bridgeOpts);
    } catch {}
  } finally {
    heartbeatBusy = false;
  }
}, 4000);
heartbeatTimer.unref?.();

async function dispatchAction(body = {}) {
  const client = bridgeHandle.client;
  switch (body.action) {
    case 'rotatePin':
      return client.rotatePin();
    case 'revokeDevice':
      return client.revokeDevice(body.deviceId);
    case 'updateSettings':
      return client.updateSettings(body.settings || {});
    case 'decideApproval':
      return client.decideApproval(body);
    case 'saveChanges':
      return client.saveChanges(body.paths);
    case 'revertChanges':
      return client.revertChanges({ paths: body.paths, all: Boolean(body.all) });
    case 'discoverPeers':
      return client.discoverPeers({ timeoutMs: body.timeoutMs || 1100 });
    case 'pairPeer':
      return client.pairPeer({
        lanUrl: body.lanUrl || '',
        pin: body.pin || '',
        pairingInput: body.pairingInput || '',
        deviceToken: body.deviceToken || '',
      });
    case 'removePeer':
      return client.removePeer(body.peerId);
    case 'rpc':
      return client.callRpc(body.type, body.payload || {}, 'Antigravity Sidecar');
    case 'fetchImage': {
      const img = await client.fetchImage({
        path: body.path || '',
        conversationId: body.conversationId || '',
        peerId: body.peerId || '',
        thumb: Boolean(body.thumb),
        maxWidth: body.maxWidth || body.w,
      });
      if (!img.ok) {
        return { ok: false, error: img.error || 'Image unavailable' };
      }
      return {
        ok: true,
        mimeType: img.mimeType,
        sizeBytes: img.buffer.length,
        isThumbnail: Boolean(img.isThumbnail),
        base64Data: img.buffer.toString('base64'),
      };
    }
    default:
      return client.getControlStatus();
  }
}

let sidecarSdk = null;
try {
  sidecarSdk = await import('sidecar_sdk');
} catch {
  sidecarSdk = null;
}

if (sidecarSdk?.SidecarApp) {
  const { SidecarApp, Response } = sidecarSdk;
  const app = new SidecarApp();

  app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));
  app.api(
    '/styles.css',
    () => new Response(readFileSync(join(__dirname, 'styles.css'), 'utf-8'), { contentType: 'text/css' }),
    'GET',
  );
  app.api(
    '/pane.js',
    () => new Response(readFileSync(join(__dirname, 'pane.js'), 'utf-8'), { contentType: 'application/javascript' }),
    'GET',
  );
  app.api('/api/status', async () => bridgeHandle.client.getControlStatus(), 'GET');
  app.api('/api/action', async (data) => dispatchAction(data), 'POST');

  app.run();
} else {
  // Standalone fallback if run outside Antigravity LS
  const uiPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 7444);
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(readFileSync(join(__dirname, 'index.html'), 'utf-8'));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end('/* standalone fallback */');
      return;
    }
    if (req.method === 'GET' && u.pathname === '/styles.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(readFileSync(join(__dirname, 'styles.css'), 'utf-8'));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/pane.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(readFileSync(join(__dirname, 'pane.js'), 'utf-8'));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/status') {
      try {
        const st = await bridgeHandle.client.getControlStatus();
        sendJson(res, 200, st);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err?.message || String(err) });
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/action') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const status = err?.message === 'Payload too large' ? 413 : 400;
        sendJson(res, status, { ok: false, error: err?.message || 'Invalid JSON body' });
        return;
      }
      try {
        const out = await dispatchAction(body);
        sendJson(res, 200, out);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err?.message || String(err) });
      }
      return;
    }
    res.writeHead(404).end('Not found');
  });
  srv.listen(uiPort, '127.0.0.1', () => {
    console.log(`[control-pane] Standalone UI listening on http://127.0.0.1:${uiPort}`);
  });
}

