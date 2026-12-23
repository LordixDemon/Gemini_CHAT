/**
 * Isolated ARP v1 Client RPC Router (`dispatchClientRpc`).
 * Decouples mobile WebSocket / Cloudflare Edge command handling from HTTP transport.
 */
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { APPROVAL_MODES, createEnvelope } from '@agy-remote/protocol';
import { sanitizePublicSettings } from './auth-manager.mjs';
import { isUserWorkspacePath } from './host-registry.mjs';
import { CONV_ID_RE, setCappedMap } from './internal-helpers.mjs';
import { parseFederatedId } from './peer-federation.mjs';
import { formatHandoffBriefFromDetail } from './transcript-helpers.mjs';

const IDEMPOTENT_CHAT_TTL_MS = 120_000;
const IDEMPOTENT_CHAT_MAX_ENTRIES = 200;
const LOCAL_COORDINATOR_TYPES = new Set([
  'client.ping',
  'peers.list',
  'peers.discover',
  'peers.pair',
  'peers.remove',
  'peers.update',
  'session.handoff',
  'devices.list',
  'devices.revoke',
]);

function scheduleBrainScan(brain, delayMs, opts = { emitEvents: true, full: false }) {
  if (typeof brain?.scheduleScan === 'function') {
    brain.scheduleScan(delayMs, opts);
    return;
  }
  if (typeof brain?.scanNow === 'function') {
    const t = setTimeout(() => brain.scanNow(opts?.emitEvents ?? true), delayMs);
    t.unref?.();
  }
}

/** @type {WeakMap<object, Map<string, { promise: Promise<any>, createdAt: number }>>} */
const _idempotentChatByDriver = new WeakMap();

function runIdempotentChat(driver, reqId, fn) {
  if (!driver || typeof driver !== 'object' || !reqId) {
    return fn();
  }
  let cache = _idempotentChatByDriver.get(driver);
  if (!cache) {
    cache = new Map();
    _idempotentChatByDriver.set(driver, cache);
  }
  const now = Date.now();
  for (const [key, entry] of cache.entries()) {
    if (now - entry.createdAt > IDEMPOTENT_CHAT_TTL_MS) {
      cache.delete(key);
    }
  }
  const existing = cache.get(reqId);
  if (existing) {
    return existing.promise;
  }
  const promise = Promise.resolve().then(fn);
  setCappedMap(cache, reqId, { promise, createdAt: now }, IDEMPOTENT_CHAT_MAX_ENTRIES);
  promise.catch(() => {
    const current = cache.get(reqId);
    if (current && current.promise === promise) {
      cache.delete(reqId);
    }
  });
  return promise;
}

async function tryProxyFederatedPeer(type, p, reqId, ctx, services) {
  const { approvals, peers } = services;
  if (!peers || ctx?.isFederationPeer || LOCAL_COORDINATOR_TYPES.has(type)) {
    return false;
  }

  if (type === 'approval.decide_batch' && Array.isArray(p.ids) && p.ids.length > 0) {
    const localIds = [];
    const byPeer = new Map();
    for (const rawId of p.ids) {
      const parsed = parseFederatedId(rawId);
      if (parsed && peers.hasPeer(parsed.peerId)) {
        if (!byPeer.has(parsed.peerId)) byPeer.set(parsed.peerId, []);
        byPeer.get(parsed.peerId).push(rawId);
      } else {
        localIds.push(rawId);
      }
    }
    if (byPeer.size > 0) {
      const results = [];
      if (localIds.length > 0 && approvals) {
        results.push(
          approvals.decideBatch({
            ids: localIds,
            decision: p.decision,
            reason: p.reason,
            byDevice: ctx.deviceName,
          }),
        );
      }
      for (const [targetPeerId, peerIds] of byPeer.entries()) {
        const replyEnv = await peers.proxyRpc(targetPeerId, 'approval.decide_batch', {
          ...p,
          ids: peerIds,
        });
        results.push(replyEnv.payload || {});
      }
      const decidedCount = results.reduce((sum, r) => sum + (Number(r?.decidedCount) || 0), 0);
      ctx.reply(
        createEnvelope(
          'approval.decide_batch.result',
          { ok: true, decidedCount, federated: true },
          reqId,
        ),
      );
      return true;
    }
  }

  const explicitPeer = String(p.peerId || p.hostId || '').trim();
  const convPeer = parseFederatedId(p.conversationId)?.peerId || '';
  const itemPeer = parseFederatedId(p.id)?.peerId || '';
  const targetPeerId =
    (explicitPeer && peers.hasPeer(explicitPeer) ? explicitPeer : '') ||
    (convPeer && peers.hasPeer(convPeer) ? convPeer : '') ||
    (itemPeer && peers.hasPeer(itemPeer) ? itemPeer : '');

  if (targetPeerId) {
    let proxyTimeout = 20_000;
    if (type === 'terminal.exec') {
      const reqTimeout = Math.max(1000, Math.min(60_000, Number(p.timeoutMs) || 25_000));
      proxyTimeout = Math.max(20_000, reqTimeout + 5_000);
    }
    const replyEnv = await peers.proxyRpc(targetPeerId, type, p, proxyTimeout);
    ctx.reply({ ...replyEnv, reqId });
    return true;
  }
  return false;
}

async function handlePeerRpc(type, p, reqId, ctx, services) {
  const { peers, onStatusChanged } = services;
  switch (type) {
    case 'client.ping': {
      const bridgeHealth = services.getBridgeHealth ? services.getBridgeHealth() : undefined;
      ctx.reply(
        createEnvelope(
          'server.pong',
          { serverTs: Date.now(), ...(bridgeHealth ? { bridgeHealth } : {}) },
          reqId,
        ),
      );
      return true;
    }
    case 'peers.list': {
      ctx.reply(
        createEnvelope('peers.list.result', { peers: peers ? peers.listPeers() : [] }, reqId),
      );
      return true;
    }
    case 'peers.discover': {
      const discovered = peers ? await peers.discoverLan(p) : [];
      ctx.reply(
        createEnvelope(
          'peers.discover.result',
          { ok: true, discovered, peers: peers ? peers.listPeers() : [] },
          reqId,
        ),
      );
      return true;
    }
    case 'peers.pair': {
      if (!peers) throw new Error('LAN peer federation unavailable');
      const res = await peers.pairPeer(p);
      ctx.reply(
        createEnvelope('peers.pair.result', { ...res, peers: peers.listPeers() }, reqId),
      );
      if (res.ok) onStatusChanged?.();
      return true;
    }
    case 'peers.remove': {
      if (!peers) throw new Error('LAN peer federation unavailable');
      const ok = peers.removePeer(p.peerId);
      ctx.reply(
        createEnvelope(
          'peers.remove.result',
          { ok, peerId: p.peerId, peers: peers.listPeers() },
          reqId,
        ),
      );
      if (ok) onStatusChanged?.();
      return true;
    }
    case 'peers.update': {
      if (ctx?.isFederationPeer) {
        ctx.reply(
          createEnvelope(
            'peers.update.result',
            { ok: false, error: 'Federation peer cannot trigger peer updates' },
            reqId,
          ),
        );
        return true;
      }
      if (!peers) throw new Error('LAN peer federation unavailable');
      const targetPeerId = String(p.peerId || '').trim();
      if (!targetPeerId) {
        ctx.reply(
          createEnvelope('peers.update.result', { ok: false, error: 'peerId is required' }, reqId),
        );
        return true;
      }
      let payload;
      try {
        const replyEnv = await peers.proxyRpc(targetPeerId, 'host.self_update', {}, 135_000);
        payload =
          replyEnv?.type === 'error'
            ? { ok: false, peerId: targetPeerId, error: replyEnv.payload?.message || 'Peer update failed' }
            : { ...(replyEnv?.payload || {}), peerId: targetPeerId };
      } catch (err) {
        payload = {
          ok: false,
          peerId: targetPeerId,
          error: err?.message || 'Peer update failed',
        };
      }
      ctx.reply(createEnvelope('peers.update.result', payload, reqId));
      return true;
    }
    default:
      return false;
  }
}

async function handleSessionRpc(type, p, reqId, ctx, services) {
  const { brain, driver, approvals, auth, broadcast, onStatusChanged } = services;
  switch (type) {
    case 'sessions.list': {
      const includeFederated = !ctx?.isFederationPeer;
      const sessions = services.getMergedSessions
        ? services.getMergedSessions(50, includeFederated)
        : brain.listSessions(50);
      ctx.reply(createEnvelope('sessions.list.result', { sessions }, reqId));
      return true;
    }
    case 'session.detail': {
      let detail = brain.getSessionDetail(p.conversationId, p.maxSteps || 300);
      if (detail?.summary && !detail.summary.model) {
        const fallbackModel =
          auth?.getSettings?.().defaultModel ||
          brain.listSessions(20).find((s) => s.model)?.model ||
          '';
        if (fallbackModel) {
          detail = {
            ...detail,
            summary: { ...detail.summary, model: fallbackModel },
          };
        }
      }
      ctx.reply(createEnvelope('session.detail.result', { detail }, reqId));
      return true;
    }
    case 'session.artifact': {
      const artifact = brain.getArtifactContent(p.conversationId, p.fileName);
      ctx.reply(createEnvelope('session.artifact.result', { artifact }, reqId));
      return true;
    }
    case 'session.set_model': {
      const convId = typeof p.conversationId === 'string' ? p.conversationId.trim() : '';
      const modelId = typeof p.model === 'string' ? p.model.trim() : '';
      if (auth?.updateSettings) {
        const next = auth.updateSettings({ defaultModel: modelId });
        broadcast(createEnvelope('settings.updated', sanitizePublicSettings(next)));
        onStatusChanged?.();
      }
      let applyRes = { ok: true, appliedVia: 'default-only' };
      if (convId && modelId) {
        const wsHint = brain?.getSessionWorkspaceHint?.(convId) || '';
        if (typeof driver?.setSessionModel === 'function') {
          applyRes = await driver.setSessionModel(convId, modelId, { workspaceHint: wsHint });
        }
        brain?.setSessionModelOverride?.(convId, modelId);
      }
      ctx.reply(
        createEnvelope(
          'session.set_model.result',
          { ok: true, conversationId: convId, model: modelId, ...applyRes },
          reqId,
        ),
      );
      return true;
    }
    case 'session.set_approval_mode': {
      const convId = String(p.conversationId || '').trim();
      const mode = String(p.mode || '').trim();
      if (mode && mode !== 'default' && !APPROVAL_MODES.includes(mode)) {
        ctx.reply(
          createEnvelope('error', { message: `Invalid approval mode: ${mode}` }, reqId),
        );
        return true;
      }
      const res = approvals?.setSessionApprovalMode
        ? approvals.setSessionApprovalMode(convId, mode)
        : { ok: false, error: 'Approval gate unavailable' };
      const sessionApprovalModes = approvals?.listSessionApprovalModes?.() || {};
      ctx.reply(
        createEnvelope(
          'session.set_approval_mode.result',
          { ...res, sessionApprovalModes },
          reqId,
        ),
      );
      broadcast(createEnvelope('session.approval_mode.updated', { sessionApprovalModes }));
      return true;
    }
    case 'session.subagents': {
      const subagents = brain?.listSubagents ? brain.listSubagents(p.conversationId || '') : [];
      ctx.reply(
        createEnvelope(
          'session.subagents.result',
          { conversationId: p.conversationId || '', subagents },
          reqId,
        ),
      );
      return true;
    }
    case 'session.image': {
      const wsList = [
        driver?.defaultWorkspace,
        ...(driver?.listWorkspaces
          ? driver.listWorkspaces(brain.listSessions(40)).map((w) => w.path)
          : []),
      ].filter(Boolean);
      const imgOpts = {
        path: p.path,
        conversationId: p.conversationId,
        chunkIndex: p.chunkIndex,
        chunkSize: p.chunkSize,
        allowedWorkspaces: wsList,
        thumb: Boolean(p.thumb),
        maxWidth: p.maxWidth || p.w,
      };
      const res =
        typeof brain.readImageChunkAsync === 'function'
          ? await brain.readImageChunkAsync(imgOpts)
          : brain.readImageChunk(imgOpts);
      ctx.reply(createEnvelope('session.image.result', res, reqId));
      return true;
    }
    default:
      return false;
  }
}

async function handleChatRpc(type, p, reqId, ctx, services) {
  const { brain, driver, approvals, auth, broadcast } = services;
  switch (type) {
    case 'chat.send': {
      approvals?.clearStop?.(p.conversationId);
      brain?.clearSessionStopped?.(p.conversationId);
      const sessionWs = brain?.getSessionWorkspaceHint?.(p.conversationId) || '';
      const clientWs = typeof p.workspace === 'string' ? p.workspace.trim() : '';
      const workspaceHint =
        (isUserWorkspacePath(sessionWs) ? sessionWs : '') ||
        (isUserWorkspacePath(clientWs) ? clientWs : '');
      const res = await runIdempotentChat(driver, reqId, () =>
        driver.sendMessage(p.conversationId, p.prompt, { workspaceHint }),
      );
      ctx.reply(
        createEnvelope('chat.send.result', { conversationId: p.conversationId, ...res }, reqId),
      );
      const scanOpts =
        typeof p.conversationId === 'string' && CONV_ID_RE.test(p.conversationId)
          ? { emitEvents: true, full: false, onlyConvId: p.conversationId }
          : { emitEvents: true, full: false };
      scheduleBrainScan(brain, 350, scanOpts);
      scheduleBrainScan(brain, 1400, scanOpts);
      return true;
    }
    case 'chat.new': {
      approvals?.clearStop?.('');
      brain?.clearSessionStopped?.('');
      const turbo = p.turbo !== false;
      const requestedModel = typeof p.model === 'string' ? p.model.trim() : '';
      const model = requestedModel || (auth?.getSettings?.().defaultModel || '');
      if (turbo && approvals?.armPendingTurboNewSession) {
        const existingIds = brain ? brain.listSessions(200).map((s) => s.id) : [];
        approvals.armPendingTurboNewSession(30_000, existingIds);
      }
      const res = await runIdempotentChat(driver, reqId, () =>
        driver.createConversation(p.prompt, {
          workspaceHint: p.workspace,
          model,
          turbo,
        }),
      );
      if (turbo && res?.conversationId) {
        approvals?.markConversationTurbo?.(res.conversationId);
      }
      ctx.reply(createEnvelope('chat.send.result', { ...res, model, turbo }, reqId));
      if (p.workspace) {
        const sessions = brain ? brain.listSessions(60) : [];
        broadcast(
          createEnvelope('workspace.selected', {
            activeWorkspace: driver.defaultWorkspace,
            workspaces: driver.listWorkspaces(sessions),
          }),
        );
      }
      scheduleBrainScan(brain, 1200, { emitEvents: true, full: true });
      return true;
    }
    case 'chat.stop': {
      const convId = typeof p.conversationId === 'string' ? p.conversationId.trim() : '';
      const gateRes = approvals
        ? approvals.requestStop(convId, ctx.deviceName)
        : { ok: true, conversationId: convId || '*', abortedApprovals: 0 };
      const drvRes = driver
        ? driver.stopConversation(convId)
        : { ok: true, clearedQueued: 0, killedCommands: 0 };
      brain?.markSessionStopped?.(convId);
      services.onStopRequested?.(convId);
      const payload = { ...gateRes, ...drvRes, conversationId: convId || '*' };
      ctx.reply(createEnvelope('chat.stop.result', payload, reqId));
      broadcast(
        createEnvelope('session.stopped', { conversationId: convId || '*', byDevice: ctx.deviceName }),
      );
      if (brain?.listSessions) {
        broadcast(createEnvelope('sessions.updated', { sessions: brain.listSessions(50) }));
      }
      return true;
    }
    case 'queue.list': {
      const items = driver.listQueuedMessages(p.conversationId || '');
      ctx.reply(createEnvelope('queue.list.result', { items }, reqId));
      return true;
    }
    case 'queue.update': {
      const updated = driver.updateQueuedMessage(p.id, p.prompt);
      const items = driver.listQueuedMessages();
      ctx.reply(
        createEnvelope(
          'queue.update.result',
          { ok: Boolean(updated), item: updated, items },
          reqId,
        ),
      );
      broadcast(createEnvelope('queue.updated', { items }));
      return true;
    }
    case 'queue.cancel': {
      const res = driver.cancelQueuedMessage(p.id);
      const items = driver.listQueuedMessages();
      ctx.reply(createEnvelope('queue.cancel.result', { ...res, items }, reqId));
      broadcast(createEnvelope('queue.updated', { items }));
      return true;
    }
    default:
      return false;
  }
}

async function handleWorkspaceRpc(type, p, reqId, ctx, services) {
  const { brain, driver, auth, broadcast, onStatusChanged } = services;
  switch (type) {
    case 'workspaces.list': {
      const sessions = brain ? brain.listSessions(60) : [];
      ctx.reply(
        createEnvelope(
          'workspaces.list.result',
          {
            workspaces: driver.listWorkspaces(sessions),
            activeWorkspace: driver.defaultWorkspace,
          },
          reqId,
        ),
      );
      return true;
    }
    case 'workspace.select': {
      if (p.path) {
        driver.setDefaultWorkspace(String(p.path));
      }
      const sessions = brain ? brain.listSessions(60) : [];
      const wsPayload = {
        workspaces: driver.listWorkspaces(sessions),
        activeWorkspace: driver.defaultWorkspace,
      };
      ctx.reply(createEnvelope('workspaces.list.result', wsPayload, reqId));
      broadcast(createEnvelope('workspace.selected', wsPayload));
      onStatusChanged?.();
      return true;
    }
    case 'workspace.upload_file': {
      const uploaded = driver.saveUploadedFile({
        fileName: p.fileName,
        base64Data: p.base64Data,
        workspacePath: p.workspace,
      });
      ctx.reply(createEnvelope('workspace.upload_file.result', uploaded, reqId));
      return true;
    }
    case 'workspace.status': {
      const res = await driver.getWorkspaceStatus(p.workspace);
      ctx.reply(createEnvelope('workspace.status.result', res, reqId));
      return true;
    }
    case 'workspace.diff': {
      const res = await driver.getFileDiff(p.path, p.workspace);
      ctx.reply(createEnvelope('workspace.diff.result', res, reqId));
      return true;
    }
    case 'workspace.search_files': {
      const res = driver.searchWorkspaceFiles(p.query || '', p.workspace || '', p.limit || 25);
      ctx.reply(createEnvelope('workspace.search_files.result', res, reqId));
      return true;
    }
    case 'workspace.read_file': {
      // Strictly server-computed authorizedRoots and blockedRoots (never trust p.authorizedRoots)
      const authorizedRoots = [
        driver?.defaultWorkspace,
        ...(driver?.listWorkspaces
          ? driver.listWorkspaces(brain ? brain.listSessions(40) : []).map((w) => w.path)
          : []),
        ...(brain?.discoverBrainRoots ? brain.discoverBrainRoots() : []),
      ].filter(Boolean);
      const blockedRoots = [
        auth?.stateDir,
        join(homedir(), '.gemini', 'antigravity-remote'),
      ].filter(Boolean);
      const res = driver.readWorkspaceFile({
        path: p.path,
        workspacePath: p.workspace || '',
        startLine: p.startLine,
        endLine: p.endLine,
        maxBytes: p.maxBytes,
        authorizedRoots,
        blockedRoots,
      });
      ctx.reply(createEnvelope('workspace.read_file.result', res, reqId));
      return true;
    }
    case 'workspace.patch': {
      const res = await driver.getWorkspaceDiffPatch(p.workspace);
      ctx.reply(createEnvelope('workspace.patch.result', res, reqId));
      return true;
    }
    case 'terminal.exec': {
      const timeoutMs = Math.max(1000, Math.min(60_000, Number(p.timeoutMs) || 25_000));
      const res = await driver.runQuickCommand(p.command, p.workspace, timeoutMs);
      ctx.reply(
        createEnvelope('terminal.exec.result', { command: p.command, ...res }, reqId),
      );
      return true;
    }
    default:
      return false;
  }
}

async function handleHandoffRpc(type, p, reqId, ctx, services) {
  if (type !== 'session.handoff') return false;
  const { brain, driver, approvals, peers, auth } = services;
  const sourceConversationId = String(p.sourceConversationId || '').trim();
  const targetPeerId = String(p.targetPeerId || '').trim();
  const targetWorkspace = String(p.targetWorkspace || '').trim();
  const includeSummary = p.includeSummary !== false;
  const includeGitPatch = Boolean(p.includeGitPatch);
  const artifactFileNames = Array.isArray(p.artifactFileNames)
    ? p.artifactFileNames.slice(0, 10)
    : [];
  const imagePaths = Array.isArray(p.imagePaths) ? p.imagePaths.slice(0, 5) : [];
  const extraPrompt = String(p.extraPrompt || '').trim();
  const requestedModel = typeof p.model === 'string' ? p.model.trim() : '';
  const turbo = p.turbo !== false;

  const parsedSource = parseFederatedId(sourceConversationId);
  const sourcePeerId = parsedSource?.peerId || '';
  const rawSourceId = parsedSource?.remoteId || sourceConversationId;

  if (ctx?.isFederationPeer && (targetPeerId || sourcePeerId)) {
    ctx.reply(
      createEnvelope(
        'session.handoff.result',
        { ok: false, error: 'Federation peer cannot chain handoff to another remote peer' },
        reqId,
      ),
    );
    return true;
  }

  if (targetPeerId && (!peers || !peers.hasPeer(targetPeerId))) {
    ctx.reply(
      createEnvelope(
        'session.handoff.result',
        { ok: false, error: `Unknown target LAN peer: ${targetPeerId}` },
        reqId,
      ),
    );
    return true;
  }

  if (sourcePeerId && (!peers || !peers.hasPeer(sourcePeerId))) {
    ctx.reply(
      createEnvelope(
        'session.handoff.result',
        { ok: false, error: `Unknown source LAN peer: ${sourcePeerId}` },
        reqId,
      ),
    );
    return true;
  }

  let detail = null;
  if (rawSourceId && (includeSummary || includeGitPatch)) {
    if (sourcePeerId) {
      const replyEnv = await peers.proxyRpc(sourcePeerId, 'session.detail', {
        conversationId: rawSourceId,
        maxSteps: 40,
      });
      if (replyEnv?.type !== 'error') {
        detail = replyEnv?.payload?.detail || null;
      }
    } else if (brain) {
      detail = brain.getSessionDetail(rawSourceId, 40);
    }
  }

  const sourceHostName = sourcePeerId
    ? detail?.summary?.hostName ||
      peers?.listPeers?.().find((x) => x.peerId === sourcePeerId)?.machineName ||
      sourcePeerId
    : 'local';
  const brief =
    includeSummary && detail ? formatHandoffBriefFromDetail(detail, { sourceHostName }) : '';

  const uploadToTarget = async (fileName, base64Data) => {
    if (targetPeerId) {
      const up = await peers.uploadFileToPeer(targetPeerId, {
        fileName,
        base64Data,
        workspace: targetWorkspace,
      });
      if (!up?.ok) {
        throw new Error(up?.error || `Failed to upload ${fileName} to target peer`);
      }
      return up.savedPath || up.relativePath || fileName;
    }
    const up = driver.saveUploadedFile({
      fileName,
      base64Data,
      workspacePath: targetWorkspace,
    });
    return up.savedPath || up.relativePath || fileName;
  };

  const uploadedFiles = [];

  // Transfer safe Markdown artifacts (cap <= 10)
  if (rawSourceId && artifactFileNames.length > 0) {
    for (const rawName of artifactFileNames) {
      if (typeof rawName !== 'string') continue;
      if (rawName.includes('/') || rawName.includes('\\')) continue;
      if (basename(rawName) !== rawName || rawName.startsWith('.') || !rawName.toLowerCase().endsWith('.md')) {
        continue;
      }
      let content = '';
      if (sourcePeerId) {
        const replyEnv = await peers.proxyRpc(sourcePeerId, 'session.artifact', {
          conversationId: rawSourceId,
          fileName: rawName,
        });
        content = replyEnv?.type !== 'error' ? String(replyEnv?.payload?.artifact?.content || '') : '';
      } else if (brain) {
        const art = brain.getArtifactContent(rawSourceId, rawName);
        content = art?.content ? String(art.content) : '';
      }
      if (!content) continue;
      const savedPath = await uploadToTarget(
        rawName,
        Buffer.from(content, 'utf-8').toString('base64'),
      );
      uploadedFiles.push({ fileName: rawName, savedPath, kind: 'artifact' });
    }
  }

  // Transfer workspace Git patch if requested and non-empty
  if (includeGitPatch) {
    const sourceWs = detail?.summary?.workspaceHint || '';
    let patchRes = null;
    if (sourcePeerId) {
      const replyEnv = await peers.proxyRpc(sourcePeerId, 'workspace.patch', {
        workspace: sourceWs,
      });
      if (replyEnv?.type !== 'error') {
        patchRes = replyEnv?.payload || null;
      }
    } else if (driver) {
      patchRes = await driver.getWorkspaceDiffPatch(sourceWs);
    }
    if (patchRes?.ok && typeof patchRes.patch === 'string' && patchRes.patch.trim().length > 0) {
      const savedPath = await uploadToTarget(
        'handoff_changes.patch',
        Buffer.from(patchRes.patch, 'utf-8').toString('base64'),
      );
      uploadedFiles.push({ fileName: 'handoff_changes.patch', savedPath, kind: 'patch' });
    }
  }

  // Transfer referenced images (cap <= 5)
  if (imagePaths.length > 0) {
    const wsList = [
      driver?.defaultWorkspace,
      ...(driver?.listWorkspaces && brain
        ? driver.listWorkspaces(brain.listSessions(40)).map((w) => w.path)
        : []),
    ].filter(Boolean);
    for (const rawImgPath of imagePaths) {
      if (typeof rawImgPath !== 'string' || !rawImgPath.trim()) continue;
      const cleanImgPath = rawImgPath.trim();
      let img = null;
      if (sourcePeerId) {
        img = await peers.fetchPeerImage(sourcePeerId, {
          path: cleanImgPath,
          conversationId: rawSourceId,
        });
      } else if (brain) {
        img = brain.readImageFile({
          path: cleanImgPath,
          conversationId: rawSourceId,
          allowedWorkspaces: wsList,
        });
      }
      if (!img?.ok || !img.buffer) continue;
      const fileName = basename(cleanImgPath.replace(/\\/g, '/')) || 'handoff_image.png';
      const savedPath = await uploadToTarget(fileName, img.buffer.toString('base64'));
      uploadedFiles.push({ fileName, savedPath, kind: 'image' });
    }
  }

  const promptSections = [
    `# Cross-Host Task Handoff${sourceConversationId ? ` (${sourceHostName}: \`${rawSourceId}\`)` : ''}`,
  ];
  if (brief) {
    promptSections.push(brief);
  }
  if (uploadedFiles.length > 0) {
    const fileLines = uploadedFiles.map((f) => `- [${f.kind}] ${f.savedPath}`).join('\n');
    promptSections.push(`## Attached Handoff Files\n${fileLines}`);
  }
  if (extraPrompt) {
    promptSections.push(`## Next Instructions\n${extraPrompt}`);
  }
  const handoffPrompt = promptSections.join('\n\n').trim() || 'Continue the handed-off task.';

  let targetConversationId = '';
  if (!targetPeerId) {
    const model = requestedModel || (auth?.getSettings?.().defaultModel || '');
    if (turbo && approvals?.armPendingTurboNewSession) {
      const existingIds = brain ? brain.listSessions(200).map((s) => s.id) : [];
      approvals.armPendingTurboNewSession(30_000, existingIds);
    }
    const res = await driver.createConversation(handoffPrompt, {
      workspaceHint: targetWorkspace,
      model,
      turbo,
    });
    if (turbo && res?.conversationId) {
      approvals?.markConversationTurbo?.(res.conversationId);
    }
    targetConversationId = res?.conversationId || '';
    scheduleBrainScan(brain, 1200, { emitEvents: true, full: true });
  } else {
    const replyEnv = await peers.proxyRpc(
      targetPeerId,
      'chat.new',
      {
        prompt: handoffPrompt,
        workspace: targetWorkspace,
        model: requestedModel,
        turbo,
      },
      30_000,
    );
    if (replyEnv?.type === 'error') {
      ctx.reply(
        createEnvelope(
          'session.handoff.result',
          { ok: false, error: replyEnv.payload?.message || 'Remote handoff chat.new failed' },
          reqId,
        ),
      );
      return true;
    }
    // `proxyRpc` already prefixes `conversationId` with `peer:<targetPeerId>:`
    targetConversationId = replyEnv?.payload?.conversationId || '';
  }

  ctx.reply(
    createEnvelope(
      'session.handoff.result',
      {
        ok: true,
        targetConversationId,
        targetPeerId,
        uploadedFiles,
        summaryChars: brief.length,
      },
      reqId,
    ),
  );
  return true;
}

function handleApprovalQuestionRpc(type, p, reqId, ctx, services) {
  const { approvals } = services;
  switch (type) {
    case 'approval.decide': {
      const res = approvals.decide({
        id: p.id,
        decision: p.decision,
        reason: p.reason,
        byDevice: ctx.deviceName,
      });
      ctx.reply(createEnvelope('approval.decide.result', res, reqId));
      return true;
    }
    case 'approval.decide_batch': {
      const res = approvals.decideBatch({
        ids: p.ids,
        decision: p.decision,
        reason: p.reason,
        byDevice: ctx.deviceName,
      });
      ctx.reply(createEnvelope('approval.decide_batch.result', res, reqId));
      return true;
    }
    case 'question.answer': {
      const res = approvals.answerQuestion({
        id: p.id,
        answers: p.answers,
        formattedText: p.formattedText,
        byDevice: ctx.deviceName,
      });
      ctx.reply(createEnvelope('question.answer.result', res, reqId));
      return true;
    }
    case 'question.forward_desktop': {
      const res = approvals.forwardQuestionToDesktop({
        id: p.id,
        byDevice: ctx.deviceName,
      });
      ctx.reply(createEnvelope('question.forward_desktop.result', res, reqId));
      return true;
    }
    default:
      return false;
  }
}

function handleChangesRpc(type, p, reqId, ctx, services) {
  const { changes } = services;
  switch (type) {
    case 'changes.list': {
      const files = changes ? changes.listPending() : [];
      ctx.reply(createEnvelope('changes.list.result', { files }, reqId));
      return true;
    }
    case 'changes.diff': {
      const res = changes
        ? changes.getPendingDiff(p.path)
        : { ok: false, path: String(p.path || ''), diff: '' };
      ctx.reply(createEnvelope('changes.diff.result', res, reqId));
      return true;
    }
    case 'changes.save_all': {
      const res = changes
        ? changes.saveChanges({ paths: p.paths })
        : { ok: true, savedCount: 0, files: [] };
      ctx.reply(createEnvelope('changes.save_all.result', res, reqId));
      return true;
    }
    case 'changes.revert': {
      const res = changes
        ? changes.revertChanges({ paths: p.paths, all: Boolean(p.all) })
        : { ok: true, revertedCount: 0, files: [] };
      ctx.reply(createEnvelope('changes.revert.result', res, reqId));
      return true;
    }
    default:
      return false;
  }
}

async function handleControlAndMediaRpc(type, p, reqId, ctx, services) {
  const { driver, auth, broadcast, onStatusChanged } = services;
  switch (type) {
    case 'models.list': {
      const models = await driver.listModels({ refresh: Boolean(p.refresh) });
      const defaultModel = auth?.getSettings?.().defaultModel || '';
      ctx.reply(createEnvelope('models.list.result', { models, defaultModel }, reqId));
      return true;
    }
    case 'settings.set': {
      // Strictly whitelist network-writable settings (never allow allowRemoteUpdate or repoDir)
      const patch = {};
      if (p.approvalMode && APPROVAL_MODES.includes(p.approvalMode)) {
        patch.approvalMode = p.approvalMode;
      }
      if (typeof p.defaultModel === 'string') {
        patch.defaultModel = p.defaultModel.trim();
      }
      if (Object.keys(patch).length > 0) {
        const next = auth.updateSettings(patch);
        broadcast(createEnvelope('settings.updated', sanitizePublicSettings(next)));
        onStatusChanged();
      }
      return true;
    }
    case 'devices.list': {
      const devices = services.getConnectedDevicesSummary
        ? services.getConnectedDevicesSummary()
        : [];
      ctx.reply(
        createEnvelope(
          'devices.list.result',
          { currentDeviceId: ctx.deviceId || '', devices },
          reqId,
        ),
      );
      return true;
    }
    case 'devices.revoke': {
      const targetId = String(p.deviceId || '').trim();
      const ok = services.revokeDevice ? Boolean(services.revokeDevice(targetId)) : false;
      const devices = services.getConnectedDevicesSummary
        ? services.getConnectedDevicesSummary()
        : [];
      ctx.reply(
        createEnvelope('devices.revoke.result', { ok, deviceId: targetId, devices }, reqId),
      );
      broadcast(createEnvelope('devices.updated', { devices }));
      return true;
    }
    case 'schedules.list':
    case 'schedules.create':
    case 'schedules.toggle':
    case 'schedules.delete':
    case 'schedules.run': {
      if (!services.schedules) {
        if (type === 'schedules.list') {
          ctx.reply(createEnvelope('schedules.list.result', { schedules: [] }, reqId));
          return true;
        }
        throw new Error('Schedules service unavailable');
      }
      let extra = {};
      if (type === 'schedules.create') {
        const task = services.schedules.create({
          name: p.name,
          prompt: p.prompt,
          workspace: p.workspace || driver.defaultWorkspace,
          intervalMinutes: p.intervalMinutes,
          cronExpr: p.cronExpr,
          model: p.model || auth?.getSettings?.().defaultModel || '',
          turbo: p.turbo !== false,
        });
        extra = { ok: true, task };
      } else if (type === 'schedules.toggle') {
        const task = services.schedules.toggle(p.id, p.enabled);
        extra = { ok: Boolean(task), task };
      } else if (type === 'schedules.delete') {
        extra = { ok: services.schedules.remove(p.id) };
      } else if (type === 'schedules.run') {
        extra = await services.schedules.runNow(p.id);
      }
      ctx.reply(
        createEnvelope(
          `${type}.result`,
          { ...extra, schedules: services.schedules.list() },
          reqId,
        ),
      );
      return true;
    }
    case 'host.telemetry': {
      const telemetry = services.getHostTelemetry
        ? await services.getHostTelemetry()
        : { ok: false };
      ctx.reply(createEnvelope('host.telemetry.result', telemetry, reqId));
      return true;
    }
    case 'host.metrics': {
      const metrics = services.getBridgeMetrics ? services.getBridgeMetrics() : null;
      ctx.reply(createEnvelope('host.metrics.result', { ok: true, metrics }, reqId));
      return true;
    }
    case 'host.self_update': {
      const res = services.runSelfUpdate
        ? await services.runSelfUpdate()
        : { ok: false, error: 'Remote update is not available on this host' };
      ctx.reply(createEnvelope('host.self_update.result', res, reqId));
      return true;
    }
    case 'host.wol': {
      const res = services.sendWakeOnLan
        ? await services.sendWakeOnLan(p.mac, p.broadcastIp, p.port)
        : { ok: false };
      ctx.reply(createEnvelope('host.wol.result', res, reqId));
      return true;
    }
    case 'env.list': {
      const envInfo = services.inspectEnvironment
        ? services.inspectEnvironment(p.workspace || driver.defaultWorkspace)
        : { ok: true, mcpServers: [], plugins: [], skills: [], rules: [] };
      ctx.reply(createEnvelope('env.list.result', envInfo, reqId));
      return true;
    }
    default:
      return false;
  }
}

const RPC_HANDLERS = [
  handlePeerRpc,
  handleSessionRpc,
  handleChatRpc,
  handleWorkspaceRpc,
  handleHandoffRpc,
  handleApprovalQuestionRpc,
  handleChangesRpc,
  handleControlAndMediaRpc,
];

/**
 * @param {{ type: string, reqId?: string, payload?: Record<string, any> }} env
 * @param {{ deviceName: string, reply: (envelope: any) => void }} ctx
 * @param {{
 *   brain: import('./brain-watcher.mjs').BrainWatcher,
 *   driver: import('./agent-driver.mjs').AgentDriver,
 *   approvals: import('./approval-gate.mjs').ApprovalGate,
 *   changes?: import('./change-tracker.mjs').ChangeTracker,
 *   auth: import('./auth-manager.mjs').AuthManager,
 *   broadcast: (envelope: any) => void,
 *   onStatusChanged: () => void
 * }} services
 */
export async function dispatchClientRpc(env, ctx, services) {
  const type = env?.type;
  const p = env?.payload || {};
  const reqId = env?.reqId;

  try {
    if (await tryProxyFederatedPeer(type, p, reqId, ctx, services)) {
      return;
    }
    for (const handler of RPC_HANDLERS) {
      if (await handler(type, p, reqId, ctx, services)) {
        return;
      }
    }
    if (reqId) {
      ctx.reply(
        createEnvelope('error', { message: `Unsupported RPC type: ${type}` }, reqId),
      );
    }
  } catch (err) {
    ctx.reply(createEnvelope('error', { message: err?.message || String(err) }, reqId));
  }
}
