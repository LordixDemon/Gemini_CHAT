/**
 * Isolated ARP v1 Client RPC Router (`dispatchClientRpc`).
 * Decouples mobile WebSocket / Cloudflare Edge command handling from HTTP transport.
 */
import { APPROVAL_MODES, createEnvelope } from '@agy-remote/protocol';
import { isUserWorkspacePath } from './host-registry.mjs';

const IDEMPOTENT_CHAT_TTL_MS = 120_000;
const IDEMPOTENT_CHAT_MAX_ENTRIES = 200;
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
  cache.set(reqId, { promise, createdAt: now });
  if (cache.size > IDEMPOTENT_CHAT_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  promise.catch(() => {
    const current = cache.get(reqId);
    if (current && current.promise === promise) {
      cache.delete(reqId);
    }
  });
  return promise;
}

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
  const p = env?.payload || {};
  const reqId = env?.reqId;
  const { brain, driver, approvals, changes, auth, broadcast, onStatusChanged } = services;

  try {
    switch (env?.type) {
      case 'client.ping': {
        ctx.reply(createEnvelope('server.pong', { serverTs: Date.now() }, reqId));
        break;
      }
      case 'sessions.list': {
        ctx.reply(
          createEnvelope('sessions.list.result', { sessions: brain.listSessions(50) }, reqId),
        );
        break;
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
        break;
      }
      case 'session.artifact': {
        const artifact = brain.getArtifactContent(p.conversationId, p.fileName);
        ctx.reply(createEnvelope('session.artifact.result', { artifact }, reqId));
        break;
      }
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
        if (brain?.scanNow) {
          const fastScan = setTimeout(() => brain.scanNow(true), 350);
          const followScan = setTimeout(() => brain.scanNow(true), 1400);
          fastScan.unref?.();
          followScan.unref?.();
        }
        break;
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
        const scanTimer = setTimeout(() => brain.scanNow(true), 1200);
        scanTimer.unref?.();
        break;
      }
      case 'chat.stop': {
        const convId = typeof p.conversationId === 'string' ? p.conversationId.trim() : '';
        const gateRes = approvals
          ? approvals.requestStop(convId, ctx.deviceName)
          : { ok: true, conversationId: convId || '*', abortedApprovals: 0 };
        const drvRes = driver ? driver.stopConversation(convId) : { ok: true, clearedQueued: 0, killedCommands: 0 };
        brain?.markSessionStopped?.(convId);
        services.onStopRequested?.(convId);
        const payload = { ...gateRes, ...drvRes, conversationId: convId || '*' };
        ctx.reply(createEnvelope('chat.stop.result', payload, reqId));
        broadcast(createEnvelope('session.stopped', { conversationId: convId || '*', byDevice: ctx.deviceName }));
        if (brain?.listSessions) {
          broadcast(createEnvelope('sessions.updated', { sessions: brain.listSessions(50) }));
        }
        break;
      }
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
        break;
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
        break;
      }
      case 'workspace.upload_file': {
        const uploaded = driver.saveUploadedFile({
          fileName: p.fileName,
          base64Data: p.base64Data,
          workspacePath: p.workspace,
        });
        ctx.reply(createEnvelope('workspace.upload_file.result', uploaded, reqId));
        break;
      }
      case 'approval.decide': {
        const res = approvals.decide({
          id: p.id,
          decision: p.decision,
          reason: p.reason,
          byDevice: ctx.deviceName,
        });
        ctx.reply(createEnvelope('approval.decide.result', res, reqId));
        break;
      }
      case 'approval.decide_batch': {
        const res = approvals.decideBatch({
          ids: p.ids,
          decision: p.decision,
          reason: p.reason,
          byDevice: ctx.deviceName,
        });
        ctx.reply(createEnvelope('approval.decide_batch.result', res, reqId));
        break;
      }

      case 'question.answer': {
        const res = approvals.answerQuestion({
          id: p.id,
          answers: p.answers,
          formattedText: p.formattedText,
          byDevice: ctx.deviceName,
        });
        ctx.reply(createEnvelope('question.answer.result', res, reqId));
        break;
      }

      case 'question.forward_desktop': {
        const res = approvals.forwardQuestionToDesktop({
          id: p.id,
          byDevice: ctx.deviceName,
        });
        ctx.reply(createEnvelope('question.forward_desktop.result', res, reqId));
        break;
      }
      case 'changes.list': {
        const files = changes ? changes.listPending() : [];
        ctx.reply(createEnvelope('changes.list.result', { files }, reqId));
        break;
      }
      case 'changes.diff': {
        const res = changes
          ? changes.getPendingDiff(p.path)
          : { ok: false, path: String(p.path || ''), diff: '' };
        ctx.reply(createEnvelope('changes.diff.result', res, reqId));
        break;
      }
      case 'changes.save_all': {
        const res = changes
          ? changes.saveChanges({ paths: p.paths })
          : { ok: true, savedCount: 0, files: [] };
        ctx.reply(createEnvelope('changes.save_all.result', res, reqId));
        break;
      }
      case 'changes.revert': {
        const res = changes
          ? changes.revertChanges({ paths: p.paths, all: Boolean(p.all) })
          : { ok: true, revertedCount: 0, files: [] };
        ctx.reply(createEnvelope('changes.revert.result', res, reqId));
        break;
      }
      case 'models.list': {
        const models = await driver.listModels({ refresh: Boolean(p.refresh) });
        const defaultModel = auth?.getSettings?.().defaultModel || '';
        ctx.reply(createEnvelope('models.list.result', { models, defaultModel }, reqId));
        break;
      }
      case 'session.set_model': {
        const convId = typeof p.conversationId === 'string' ? p.conversationId.trim() : '';
        const modelId = typeof p.model === 'string' ? p.model.trim() : '';
        if (auth?.updateSettings) {
          const next = auth.updateSettings({ defaultModel: modelId });
          broadcast(createEnvelope('settings.updated', next));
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
        break;
      }
      case 'settings.set': {
        const patch = {};
        if (p.approvalMode && APPROVAL_MODES.includes(p.approvalMode)) {
          patch.approvalMode = p.approvalMode;
        }
        if (typeof p.defaultModel === 'string') {
          patch.defaultModel = p.defaultModel.trim();
        }
        if (Object.keys(patch).length > 0) {
          const next = auth.updateSettings(patch);
          broadcast(createEnvelope('settings.updated', next));
          onStatusChanged();
        }
        break;
      }
      case 'workspace.status': {
        const res = await driver.getWorkspaceStatus(p.workspace);
        ctx.reply(createEnvelope('workspace.status.result', res, reqId));
        break;
      }
      case 'workspace.diff': {
        const res = await driver.getFileDiff(p.path, p.workspace);
        ctx.reply(createEnvelope('workspace.diff.result', res, reqId));
        break;
      }
      case 'terminal.exec': {
        const res = await driver.runQuickCommand(p.command, p.workspace);
        ctx.reply(
          createEnvelope('terminal.exec.result', { command: p.command, ...res }, reqId),
        );
        break;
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
        break;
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
        break;
      }
      default: {
        if (reqId) {
          ctx.reply(
            createEnvelope('error', { message: `Unsupported RPC type: ${env?.type}` }, reqId),
          );
        }
        break;
      }
    }
  } catch (err) {
    ctx.reply(createEnvelope('error', { message: err?.message || String(err) }, reqId));
  }
}

