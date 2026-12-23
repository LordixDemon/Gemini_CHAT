/**
 * HTTP route handlers extracted from `BridgeServer` (`lan-server.mjs`):
 * - `serveImageRequest`
 * - `routeMobileRest`
 * - `routeInternalIpc`
 */
import { APPROVAL_MODES, createEnvelope } from '@agy-remote/protocol';
import { sanitizePublicSettings } from './auth-manager.mjs';
import {
  extractBearerToken,
  readJsonBody,
  sendJson,
} from './http-helpers.mjs';
import { CONV_ID_RE } from './internal-helpers.mjs';
import { parseFederatedId } from './peer-federation.mjs';
import { dispatchClientRpc } from './rpc-router.mjs';

export async function serveImageRequest(server, res, url, req = null) {
  const rawPath = url.searchParams.get('path') || '';
  const convId = url.searchParams.get('conversationId') || '';
  const explicitPeer = (url.searchParams.get('peerId') || '').trim();
  const thumb =
    url.searchParams.get('thumb') === '1' || url.searchParams.get('thumb') === 'true';
  const rawWidth = Number(url.searchParams.get('w') || url.searchParams.get('maxWidth') || 0);
  const maxWidth = Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : undefined;
  const targetPeer =
    (explicitPeer && server.peers.hasPeer(explicitPeer) ? explicitPeer : '') ||
    (parseFederatedId(convId)?.peerId && server.peers.hasPeer(parseFederatedId(convId).peerId)
      ? parseFederatedId(convId).peerId
      : '');

  let img;
  if (targetPeer) {
    img = await server.peers.fetchPeerImage(targetPeer, {
      path: rawPath,
      conversationId: convId,
      thumb,
      maxWidth,
    });
  } else {
    const wsList = [
      server.driver?.defaultWorkspace,
      ...(server.driver?.listWorkspaces
        ? server.driver.listWorkspaces(server.brain.listSessions(40)).map((w) => w.path)
        : []),
    ].filter(Boolean);
    img =
      typeof server.brain.readImageFileAsync === 'function'
        ? await server.brain.readImageFileAsync({
            path: rawPath,
            conversationId: convId,
            allowedWorkspaces: wsList,
            thumb,
            maxWidth,
          })
        : server.brain.readImageFile({
            path: rawPath,
            conversationId: convId,
            allowedWorkspaces: wsList,
          });
  }

  if (!img.ok) {
    return sendJson(
      res,
      img.status || 404,
      {
        ok: false,
        error: img.error || 'Image unavailable',
      },
      req,
    );
  }
  res.writeHead(200, {
    'Content-Type': img.mimeType,
    'Content-Length': String(img.buffer.length),
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
    ...(img.isThumbnail ? { 'X-Image-Thumbnail': '1' } : {}),
  });
  res.end(img.buffer);
}

export async function routeMobileRest(server, req, res, url, pathname) {
  const token = extractBearerToken(req, url);
  const device = server.auth.verifyDeviceToken(token);
  if (!device) return sendJson(res, 401, { ok: false, error: 'Unauthorized device token' }, req);

  if (req.method === 'GET' && pathname === '/api/mobile/snapshot') {
    const includeFederated = device.platform !== 'bridge-peer';
    return sendJson(
      res,
      200,
      { ok: true, ...server.getSnapshotPayload({ includeFederated }) },
      req,
    );
  }
  if (req.method === 'GET' && pathname === '/api/mobile/image') {
    return serveImageRequest(server, res, url, req);
  }
  if (req.method === 'POST' && pathname === '/api/mobile/upload') {
    const body = await readJsonBody(req, 28 * 1024 * 1024);
    const targetPeer =
      (body.peerId && server.peers.hasPeer(body.peerId) ? String(body.peerId) : '') ||
      (parseFederatedId(body.conversationId)?.peerId &&
      server.peers.hasPeer(parseFederatedId(body.conversationId).peerId)
        ? parseFederatedId(body.conversationId).peerId
        : '');
    if (targetPeer) {
      const reply = await server.peers.proxyRpc(targetPeer, 'workspace.upload_file', {
        fileName: body.fileName,
        base64Data: body.base64Data,
        workspace: body.workspace,
      });
      return sendJson(res, reply.type === 'error' ? 502 : 200, reply.payload || { ok: false }, req);
    }
    const uploaded = server.driver.saveUploadedFile({
      fileName: body.fileName,
      base64Data: body.base64Data,
      workspacePath: body.workspace,
    });
    return sendJson(res, 200, uploaded, req);
  }
  return sendJson(res, 404, { ok: false, error: 'Not found' }, req);
}

export async function routeInternalIpc(server, req, res, url, pathname) {
  const secret = req.headers['x-bridge-secret'] || url.searchParams.get('secret') || '';
  if (!server.auth.verifyIpcSecret(String(secret))) {
    return sendJson(res, 403, { ok: false, error: 'Invalid X-Bridge-Secret' }, req);
  }

  if (req.method === 'GET' && pathname === '/internal/status') {
    return sendJson(res, 200, server.getControlStatus(), req);
  }

  if (req.method === 'GET' && pathname === '/internal/metrics') {
    return sendJson(res, 200, { ok: true, metrics: server.getBridgeMetrics() }, req);
  }

  if (req.method === 'GET' && pathname === '/internal/image') {
    return serveImageRequest(server, res, url, req);
  }

  if (req.method === 'GET' && pathname === '/internal/peers') {
    return sendJson(res, 200, { ok: true, peers: server.peers.listPeers() }, req);
  }

  if (req.method === 'POST' && pathname === '/internal/peers/discover') {
    const body = await readJsonBody(req).catch(() => ({}));
    const discovered = await server.peers.discoverLan(body || {});
    return sendJson(res, 200, { ok: true, discovered, peers: server.peers.listPeers() }, req);
  }

  if (req.method === 'POST' && pathname === '/internal/peers/pair') {
    const body = await readJsonBody(req);
    const result = await server.peers.pairPeer(body || {});
    return sendJson(
      res,
      result.ok ? 200 : 400,
      {
        ...result,
        peers: server.peers.listPeers(),
        status: server.getControlStatus(),
      },
      req,
    );
  }

  if (req.method === 'POST' && pathname === '/internal/peers/remove') {
    const body = await readJsonBody(req);
    const ok = server.peers.removePeer(body.peerId);
    return sendJson(
      res,
      200,
      {
        ok,
        peers: server.peers.listPeers(),
        status: server.getControlStatus(),
      },
      req,
    );
  }

  if (req.method === 'POST' && pathname === '/internal/rpc') {
    const body = await readJsonBody(req, 12 * 1024 * 1024);
    const rpcType = String(body?.type || '').trim();
    if (!rpcType) {
      return sendJson(res, 400, { ok: false, error: 'RPC type is required' }, req);
    }
    const reqId = String(body.reqId || `ipc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
    let replyEnv = null;
    await dispatchClientRpc(
      createEnvelope(rpcType, body.payload || {}, reqId),
      {
        deviceId: 'local-ipc',
        deviceName: String(body.deviceName || 'Antigravity Local'),
        isFederationPeer: false,
        reply: (respEnv) => {
          replyEnv = respEnv;
        },
      },
      server._rpcServices(),
    );
    if (!replyEnv) {
      return sendJson(res, 200, { ok: true, type: `${rpcType}.ok`, payload: {} }, req);
    }
    return sendJson(
      res,
      replyEnv.type === 'error' ? 400 : 200,
      {
        ok: replyEnv.type !== 'error',
        type: replyEnv.type,
        payload: replyEnv.payload || {},
      },
      req,
    );
  }

  if (req.method === 'POST' && pathname === '/internal/shutdown') {
    sendJson(res, 200, { ok: true, shuttingDown: true }, req);
    setImmediate(() => {
      void server.stop();
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/internal/rotate-pin') {
    const pInfo = server.auth.rotatePairing();
    void server.cloudflare.syncEdgePairing(pInfo, server.auth.getSettings().cloudflareEdgeSecret);
    const st = server.getControlStatus();
    server.emit('status_changed', st);
    return sendJson(res, 200, st, req);
  }

  if (req.method === 'POST' && pathname === '/internal/revoke-device') {
    const body = await readJsonBody(req);
    server.auth.revokeDevice(body.deviceId);
    for (const peer of server.lanPeers) {
      if (peer.meta.device.id === body.deviceId) {
        peer.close(4001, 'Device revoked');
      }
    }
    const st = server.getControlStatus();
    server.emit('status_changed', st);
    return sendJson(res, 200, st, req);
  }

  if (req.method === 'POST' && pathname === '/internal/settings') {
    const body = await readJsonBody(req);
    const patch = {};
    if (body.approvalMode && APPROVAL_MODES.includes(body.approvalMode)) {
      patch.approvalMode = body.approvalMode;
    }
    if (typeof body.preferredLanIp === 'string') patch.preferredLanIp = body.preferredLanIp;
    if (typeof body.cloudflareMode === 'string') patch.cloudflareMode = body.cloudflareMode;
    if (typeof body.cloudflareEdgeUrl === 'string') {
      patch.cloudflareEdgeUrl = body.cloudflareEdgeUrl.trim();
    }
    if (typeof body.cloudflareEdgeSecret === 'string') {
      patch.cloudflareEdgeSecret = body.cloudflareEdgeSecret;
    }
    if (typeof body.allowRemoteUpdate === 'boolean') {
      patch.allowRemoteUpdate = body.allowRemoteUpdate;
    }
    if (typeof body.repoDir === 'string') {
      patch.repoDir = body.repoDir.trim();
    }

    const nextSettings = server.auth.updateSettings(patch);
    if ('cloudflareMode' in patch || 'cloudflareEdgeUrl' in patch || 'cloudflareEdgeSecret' in patch) {
      server._applyCloudflareConfig(nextSettings);
    }
    server.broadcast(createEnvelope('settings.updated', sanitizePublicSettings(nextSettings)));
    const st = server.getControlStatus();
    server.emit('status_changed', st);
    return sendJson(res, 200, st, req);
  }

  if (req.method === 'POST' && pathname === '/internal/approval-decide') {
    const body = await readJsonBody(req);
    if (body.all === true || Array.isArray(body.ids)) {
      const result = server.approvals.decideBatch({
        ids: body.ids,
        decision: body.decision,
        reason: body.reason,
        byDevice: 'Desktop IDE',
      });
      if (body.all === true) {
        for (const p of server.peers.listPeers()) {
          if (p.status === 'connected' && p.pendingApprovalsCount > 0) {
            await server.peers
              .proxyRpc(p.peerId, 'approval.decide_batch', {
                decision: body.decision,
                reason: body.reason,
              })
              .catch(() => {});
          }
        }
      } else if (Array.isArray(body.ids)) {
        const byPeer = new Map();
        for (const rawId of body.ids) {
          const parsed = parseFederatedId(rawId);
          if (parsed && server.peers.hasPeer(parsed.peerId)) {
            if (!byPeer.has(parsed.peerId)) byPeer.set(parsed.peerId, []);
            byPeer.get(parsed.peerId).push(rawId);
          }
        }
        for (const [peerId, ids] of byPeer.entries()) {
          await server.peers
            .proxyRpc(peerId, 'approval.decide_batch', {
              ids,
              decision: body.decision,
              reason: body.reason,
            })
            .catch(() => {});
        }
      }
      return sendJson(res, 200, { ...result, status: server.getControlStatus() }, req);
    }
    const parsedId = parseFederatedId(body.id);
    if (parsedId && server.peers.hasPeer(parsedId.peerId)) {
      const reply = await server.peers.proxyRpc(parsedId.peerId, 'approval.decide', body);
      return sendJson(res, 200, { ...(reply.payload || {}), status: server.getControlStatus() }, req);
    }
    const result = server.approvals.decide({
      id: body.id,
      decision: body.decision,
      reason: body.reason,
      byDevice: 'Desktop IDE',
    });
    return sendJson(res, 200, result, req);
  }

  if (req.method === 'POST' && pathname === '/internal/changes-action') {
    const body = await readJsonBody(req);
    if (body.action === 'revert') {
      server.changes.revertChanges({ paths: body.paths, all: Boolean(body.all) });
    } else {
      server.changes.saveChanges({ paths: body.paths });
    }
    return sendJson(res, 200, server.getControlStatus(), req);
  }

  if (req.method === 'POST' && pathname === '/internal/hook/pre-tool') {
    const hookPayload = await readJsonBody(req);
    server.driver.registerHookContext(hookPayload);
    const decisionObj = await server.approvals.evaluateHook(hookPayload);
    return sendJson(res, 200, decisionObj, req);
  }

  if (req.method === 'POST' && pathname === '/internal/hook/post-tool') {
    const hookPayload = await readJsonBody(req);
    server.driver.registerHookContext(hookPayload);
    const recorded = server.changes.recordAfterWrite(
      hookPayload,
      server.driver.defaultWorkspace,
    );
    return sendJson(res, 200, { ok: true, recorded }, req);
  }

  if (req.method === 'POST' && pathname === '/internal/hook/lifecycle') {
    const hookPayload = await readJsonBody(req);
    const isStop = hookPayload?.hookEventName === 'Stop';
    const isWorkspaceHeartbeat = hookPayload?.hookEventName === 'WorkspaceHeartbeat';
    if (isStop) {
      server._completeTaskAndSaveAll();
    }
    if (
      hookPayload?.hookEventName === 'PreInvocation' &&
      typeof hookPayload.conversationId === 'string' &&
      hookPayload.conversationId
    ) {
      server.approvals.clearStop(hookPayload.conversationId);
      server.brain.clearSessionStopped(hookPayload.conversationId);
      const queued = server.driver.consumeQueuedMessages(hookPayload.conversationId);
      const mirrors =
        server.driver.consumeDesktopMirrorMessages?.(hookPayload.conversationId) || [];
      server.driver.registerHookContext(hookPayload);
      const combinedPrompts = [];
      const seenPrompts = new Set();
      for (const item of [...mirrors, ...queued]) {
        const text = typeof item?.prompt === 'string' ? item.prompt : '';
        const trimmed = text.trim();
        if (!trimmed || seenPrompts.has(trimmed)) continue;
        seenPrompts.add(trimmed);
        combinedPrompts.push(text);
      }
      if (combinedPrompts.length > 0) {
        return sendJson(
          res,
          200,
          {
            injectSteps: combinedPrompts.map((userMessage) => ({ userMessage })),
          },
          req,
        );
      }
    } else {
      server.driver.registerHookContext(hookPayload);
    }
    if (!isWorkspaceHeartbeat) {
      const hookConvId =
        typeof hookPayload?.conversationId === 'string' ? hookPayload.conversationId.trim() : '';
      if (hookConvId && hookConvId !== 'global' && CONV_ID_RE.test(hookConvId)) {
        server.brain.scheduleScan(250, {
          emitEvents: true,
          full: false,
          onlyConvId: hookConvId,
        });
      } else {
        server.brain.scheduleScan(250, {
          emitEvents: true,
          full: hookPayload?.hookEventName === 'SessionStart',
        });
      }
    }
    return sendJson(res, 200, isStop ? { decision: 'allow' } : {}, req);
  }

  return sendJson(res, 404, { ok: false, error: 'Unknown internal route' }, req);
}
