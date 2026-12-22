/**
 * Main Unified Bridge Server (`BridgeServer`):
 * - Serves LAN HTTP REST + RFC 6455 WebSocket (`/ws`)
 * - Serves embedded Mobile Web PWA (`/`, `/pair`, `/app`, `/client/*`)
 * - Serves local IPC endpoints (`/internal/*`, guarded by `X-Bridge-Secret`) for:
 *   - `PreToolUse` hook (`hooks/gatekeeper.mjs`)
 *   - Antigravity Sidecar UI Panel & VS Code Extension Control Panel
 * - Bridges bi-directionally with `CloudflareConnector` (`SessionRoomDO` or `cloudflared`)
 */
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APPROVAL_MODES,
  DEFAULT_BRIDGE_PORT,
  buildPairingUrl,
  createEnvelope,
  parseEnvelope,
} from '@agy-remote/protocol';
import { renderQrSvg, renderQrTerminal } from '@agy-remote/protocol/qr';
import { AgentDriver } from './agent-driver.mjs';
import { ApprovalGate } from './approval-gate.mjs';
import { AuthManager, discoverLanAddresses } from './auth-manager.mjs';
import { BrainWatcher } from './brain-watcher.mjs';
import { ChangeTracker } from './change-tracker.mjs';
import { CloudflareConnector } from './cloudflare-connector.mjs';
import {
  applyCorsHeaders,
  extractBearerToken,
  readJsonBody,
  sendJson,
  serveStaticAsset,
} from './http-helpers.mjs';
import { upgradeToWebSocket } from './rfc6455-ws.mjs';
import { dispatchClientRpc } from './rpc-router.mjs';
import { LanDiscoveryBeacon } from './lan-discovery-beacon.mjs';
import { PeerFederationManager, parseFederatedId } from './peer-federation.mjs';
import { ScheduleManager } from './schedule-manager.mjs';
import {
  collectMacAddresses,
  getHostTelemetry,
  inspectAgentEnvironment,
  sendWakeOnLan,
} from './host-telemetry.mjs';

const _currentDir =
  typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')
    ? dirname(fileURLToPath(import.meta.url))
    : process.cwd();

const CONV_ID_RE = /^[a-z0-9-]{8,64}$/i;

const STATIC_PWA_ROUTES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app', ['index.html', 'text/html; charset=utf-8']],
  ['/pair', ['index.html', 'text/html; charset=utf-8']],
  ['/manifest.json', ['manifest.json', 'application/manifest+json; charset=utf-8']],
  ['/sw.js', ['sw.js', 'application/javascript; charset=utf-8']],
  ['/client/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/client/app.js', ['app.js', 'application/javascript; charset=utf-8']],
]);

function resolveWebClientDir(customDir) {
  const candidates = [
    customDir,
    join(_currentDir, 'web-client'),
    join(_currentDir, '..', 'src', 'web-client'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) return dir;
  }
  return join(_currentDir, 'web-client');
}

export class BridgeServer extends EventEmitter {
  /**
   * @param {{
   *   port?: number,
   *   host?: string,
   *   stateDir?: string,
   *   brainRoots?: string[],
   *   defaultWorkspace?: string,
   *   webClientDir?: string,
   *   approvalTimeoutMs?: number
   * }} [opts]
   */
  constructor(opts = {}) {
    super();
    this.requestedPort = opts.port ?? DEFAULT_BRIDGE_PORT;
    this.host = opts.host || '0.0.0.0';
    this.port = this.requestedPort;
    this.webClientDir = resolveWebClientDir(opts.webClientDir);

    this.auth = new AuthManager({ stateDir: opts.stateDir });
    this.brain = new BrainWatcher({ brainRoots: opts.brainRoots });
    this._acpScanTimer = null;
    this._acpPendingConvIds = new Set();
    this._acpPendingForceAll = false;
    this.driver = new AgentDriver({
      defaultWorkspace: opts.defaultWorkspace,
      agentApiPath: opts.agentApiPath,
      agyPath: opts.agyPath,
      geminiDir: opts.geminiDir,
      acpIdleTimeoutMs: opts.acpIdleTimeoutMs,
      stateDir: this.auth.stateDir,
      isSessionStopped: (sid) => Boolean(this.approvals?.isConversationStopped(sid)),
      onTurnActivity: (info) => {
        const sid =
          typeof info === 'string'
            ? info.trim()
            : String(info?.sessionId || info?.conversationId || '').trim();
        if (sid && CONV_ID_RE.test(sid)) {
          this._acpPendingConvIds.add(sid);
        } else {
          this._acpPendingForceAll = true;
        }
        if (this._acpScanTimer) return;
        this._acpScanTimer = setTimeout(() => {
          this._acpScanTimer = null;
          const ids = [...this._acpPendingConvIds];
          const forceAll = this._acpPendingForceAll;
          this._acpPendingConvIds.clear();
          this._acpPendingForceAll = false;
          if (!forceAll && ids.length === 1) {
            this.brain.scanNow(true, { full: false, onlyConvId: ids[0] });
          } else {
            this.brain.scanNow(true, { full: false });
          }
        }, 200);
        this._acpScanTimer.unref?.();
      },
      onSessionUpdate: (params) => this._handleAcpStreamUpdate(params),
    });
    this.geminiDir = opts.geminiDir || '';
    this.changes = new ChangeTracker();
    this.cloudflare = new CloudflareConnector();
    this.schedules = new ScheduleManager({
      stateDir: this.auth.stateDir,
      executeTask: async (task) => {
        const res = await this.driver.createConversation(task.prompt, {
          workspaceHint: task.workspace || this.driver.defaultWorkspace,
          model: task.model || this.auth.getSettings().defaultModel || '',
          turbo: task.turbo !== false,
        });
        if (task.turbo !== false && res?.conversationId) {
          this.approvals?.markConversationTurbo?.(res.conversationId);
        }
        this.brain.scheduleScan(1200, { emitEvents: true, full: true });
        return res;
      },
    });

    this.driver.onQueueFlushed = ({ conversationId, result }) => {
      this.broadcast(
        createEnvelope('chat.send.result', {
          conversationId,
          ...result,
          flushedFromQueue: true,
        }),
      );
      if (typeof conversationId === 'string' && CONV_ID_RE.test(conversationId)) {
        this.brain.scheduleScan(400, {
          emitEvents: true,
          full: false,
          onlyConvId: conversationId,
        });
      } else {
        this.brain.scheduleScan(400, { emitEvents: true, full: true });
      }
    };

    this.lanPeers = new Set(); // Set<WsPeer>
    this._lastMobileSeenAtMs = 0;
    this.wsHeartbeatIntervalMs = opts.wsHeartbeatIntervalMs ?? 25_000;
    this.wsIdleTimeoutMs = opts.wsIdleTimeoutMs ?? 55_000;
    this._wsHeartbeatTimer = null;
    this._qrCache = { url: '', svg: '', terminal: '' };
    this.lastTaskCompletedAt = 0;
    this.lastStopRequestedAt = 0;
    this._prevSessionStatus = new Map();

    const enableDiscovery =
      opts.discoveryPort !== undefined ? opts.discoveryPort !== false : this.requestedPort !== 0;
    this.beacon = enableDiscovery
      ? new LanDiscoveryBeacon({
          udpPort: typeof opts.discoveryPort === 'number' ? opts.discoveryPort : undefined,
          enableMdns: opts.enableMdns ?? (this.requestedPort !== 0 && process.platform === 'darwin'),
          stateDir: this.auth.stateDir,
          getInfo: () => ({
            machineId: this.auth.state.machineId,
            machineName: this.auth.state.machineName,
            port: this.port,
            lanIp: this.getPrimaryLanIp(),
          }),
        })
      : null;

    this.approvals = new ApprovalGate({
      getMode: () => this.auth.getSettings().approvalMode || 'ask-mobile',
      hasActiveMobileClients: () =>
        this.lanPeers.size > 0 || this.cloudflare.hasConnectedEdgeMobiles(),
      hasRecentMobileClients: () =>
        this.lanPeers.size > 0 ||
        this.cloudflare.hasConnectedEdgeMobiles() ||
        Date.now() - this._lastMobileSeenAtMs <= 30_000,
      getFallbackQuestions: ({ conversationId }) => {
        if (!conversationId || conversationId === 'global') return [];
        const detail = this.brain.getSessionDetail(conversationId, 15);
        const steps = detail?.steps || [];
        for (let i = steps.length - 1; i >= 0; i--) {
          for (const tc of steps[i].toolCalls || []) {
            if (tc?.questionPrompt?.questions?.length > 0 && !tc.questionPrompt.answered) {
              return tc.questionPrompt.questions;
            }
          }
        }
        return [];
      },
      defaultTimeoutMs: opts.approvalTimeoutMs || 50_000,
      changeTracker: this.changes,
      getDefaultWorkspace: () => this.driver.defaultWorkspace,
    });

    this.httpServer = null;
    this.enablePeerFederation = opts.enablePeerFederation !== false;
    this.peers = new PeerFederationManager({
      stateDir: this.auth.stateDir,
      getSelfInfo: () => ({
        machineId: this.auth.state.machineId,
        machineName: this.auth.state.machineName,
      }),
      discoveryUdpPort: typeof opts.discoveryPort === 'number' ? opts.discoveryPort : undefined,
      autoReconnect: opts.autoReconnectPeers !== false,
    });
    this._wireEvents();
  }

  getConnectedDevicesSummary() {
    const onlineById = new Map();
    for (const peer of this.lanPeers) {
      const id = peer?.meta?.device?.id;
      if (id) {
        onlineById.set(id, {
          transport: 'lan',
          remoteAddress: peer.meta.remoteAddress || '',
        });
      }
    }
    return this.auth.listDevices().map((d) => {
      const live = onlineById.get(d.id);
      return {
        id: d.id,
        name: d.name,
        platform: d.platform,
        pairedAt: d.pairedAt,
        lastSeenAt: d.lastSeenAt,
        online: Boolean(live),
        transport: live ? live.transport : '',
        remoteAddress: live ? live.remoteAddress : '',
      };
    });
  }

  revokePairedDevice(deviceId) {
    const cleanId = String(deviceId || '').trim();
    if (!cleanId) return false;
    const ok = this.auth.revokeDevice(cleanId);
    for (const peer of this.lanPeers) {
      if (peer.meta?.device?.id === cleanId) {
        peer.close(4001, 'Device revoked');
      }
    }
    if (ok) {
      this.emit('status_changed', this.getControlStatus());
    }
    return ok;
  }

  _handleAcpStreamUpdate(params) {
    const conversationId = String(params?.sessionId || '').trim();
    if (!conversationId) return;
    const upd = params?.update || params;
    const kindRaw = String(upd?.sessionUpdate || upd?.type || '').toLowerCase();
    let kind = '';
    let text = '';
    if (kindRaw.includes('thought')) {
      kind = 'thought';
      text = String(upd?.content?.text ?? upd?.text ?? '');
    } else if (kindRaw.includes('message') || kindRaw.includes('chunk')) {
      kind = 'message';
      text = String(upd?.content?.text ?? upd?.text ?? '');
    } else if (kindRaw.includes('tool_call')) {
      kind = 'tool';
      text = String(upd?.title || upd?.name || upd?.toolName || upd?.status || 'Executing tool...');
    }
    if (!kind || !text) return;
    this.broadcast(
      createEnvelope('session.stream_chunk', {
        conversationId,
        kind,
        text,
        ts: Date.now(),
      }),
    );
  }

  _getMergedSessions(limit = 50, includeFederated = true, precomputedLocal = null) {
    const local = precomputedLocal ?? this.brain.listSessions(limit);
    if (!includeFederated || !this.peers) return local;
    const remote = this.peers.listFederatedSessions();
    if (remote.length === 0) return local;
    return [...local, ...remote]
      .sort((a, b) => (Number(b.updatedAtMs) || 0) - (Number(a.updatedAtMs) || 0))
      .slice(0, limit);
  }

  _rpcServices() {
    return {
      brain: this.brain,
      driver: this.driver,
      approvals: this.approvals,
      changes: this.changes,
      auth: this.auth,
      peers: this.peers,
      schedules: this.schedules,
      getMergedSessions: (limit, includeFederated) =>
        this._getMergedSessions(limit, includeFederated),
      getHostTelemetry: () => getHostTelemetry(),
      sendWakeOnLan: (mac, broadcastIp, port) => sendWakeOnLan(mac, broadcastIp, port),
      inspectEnvironment: (wsPath) =>
        inspectAgentEnvironment({
          geminiDir: this.geminiDir,
          workspacePath: wsPath || this.driver.defaultWorkspace,
        }),
      getConnectedDevicesSummary: () => this.getConnectedDevicesSummary(),
      revokeDevice: (deviceId) => this.revokePairedDevice(deviceId),
      broadcast: (envelope) => this.broadcast(envelope),
      onStatusChanged: () => this.emit('status_changed', this.getControlStatus()),
      onStopRequested: () => {
        this.lastStopRequestedAt = Date.now();
        this.emit('status_changed', this.getControlStatus());
      },
    };
  }

  _completeTaskAndSaveAll() {
    this.lastTaskCompletedAt = Date.now();
    this.changes.saveChanges();
    this.emit('status_changed', this.getControlStatus());
  }

  _wireEvents() {
    this.brain.on('sessions_updated', (sessions) => {
      const activeIds = new Set();
      let anyFinished = false;
      for (const s of sessions) {
        activeIds.add(s.id);
        const prev = this._prevSessionStatus.get(s.id);
        this._prevSessionStatus.delete(s.id);
        this._prevSessionStatus.set(s.id, s.status);
        if (prev === 'working' && s.status === 'idle') {
          anyFinished = true;
        }
      }
      if (this._prevSessionStatus.size > 200) {
        for (const k of [...this._prevSessionStatus.keys()]) {
          if (this._prevSessionStatus.size <= 200) break;
          if (!activeIds.has(k)) {
            this._prevSessionStatus.delete(k);
          }
        }
      }
      if (anyFinished) {
        this._completeTaskAndSaveAll();
      }
      // Send local-only sessions to peer bridges (anti-loop) and merged sessions to end clients
      this.broadcast(
        createEnvelope('sessions.updated', {
          sessions: this._getMergedSessions(50, true, sessions),
        }),
        { excludeFederationPeers: true },
      );
      this.broadcast(createEnvelope('sessions.updated', { sessions }), {
        onlyFederationPeers: true,
      });
    });

    this.peers.on('sessions_updated', () => {
      this.broadcast(
        createEnvelope('sessions.updated', { sessions: this._getMergedSessions(50, true) }),
        { excludeFederationPeers: true },
      );
      this.emit('status_changed', this.getControlStatus());
    });

    this.peers.on('peers_updated', (lanPeers) => {
      this.broadcast(createEnvelope('peers.updated', { peers: lanPeers }), {
        excludeFederationPeers: true,
      });
      this.emit('status_changed', this.getControlStatus());
    });

    this.peers.on('peer_event', (envelope) => {
      this.broadcast(envelope, { excludeFederationPeers: true });
      if (
        envelope.type === 'approval.requested' ||
        envelope.type === 'approval.resolved' ||
        envelope.type === 'question.requested' ||
        envelope.type === 'question.resolved'
      ) {
        this.emit('status_changed', this.getControlStatus());
      }
    });

    this.brain.on('steps_delta', (delta) => {
      this.broadcast(createEnvelope('session.steps_delta', delta));
    });

    this.approvals.on('approval_requested', (item) => {
      this.broadcast(createEnvelope('approval.requested', item));
      this.emit('status_changed', this.getControlStatus());
    });

    this.approvals.on('approval_resolved', (res) => {
      this.broadcast(createEnvelope('approval.resolved', res));
      this.emit('status_changed', this.getControlStatus());
    });

    this.approvals.on('question_requested', (item) => {
      this.broadcast(createEnvelope('question.requested', item));
      this.emit('status_changed', this.getControlStatus());
    });

    this.approvals.on('question_resolved', (res) => {
      this.broadcast(createEnvelope('question.resolved', res));
      this.emit('status_changed', this.getControlStatus());
    });

    this.changes.on('changes_updated', (files) => {
      this.broadcast(createEnvelope('changes.updated', { files }), {
        excludeFederationPeers: true,
      });
      this.emit('status_changed', this.getControlStatus());
    });

    this.cloudflare.on('state_changed', () => {
      this.emit('status_changed', this.getControlStatus());
    });

    this.schedules.on('updated', (items) => {
      this.broadcast(createEnvelope('schedules.updated', { schedules: items }), {
        excludeFederationPeers: true,
      });
    });

    this.cloudflare.on('edge_message', (env) => {
      this._lastMobileSeenAtMs = Date.now();
      void dispatchClientRpc(
        env,
        {
          deviceName: env.payload?.__deviceName || 'Cloudflare Mobile',
          reply: (respEnv) => {
            if (env.payload?.__edgeClientId) {
              respEnv.payload.__targetClientId = env.payload.__edgeClientId;
            }
            this.cloudflare.sendToEdge(respEnv);
          },
        },
        this._rpcServices(),
      );
    });
  }

  async start() {
    if (this.httpServer) return this.getControlStatus();

    this.brain.start();
    this.schedules.start();

    this.httpServer = createServer((req, res) => {
      this._handleHttp(req, res).catch((err) => {
        const status = err?.message === 'Payload too large' ? 413 : 400;
        sendJson(res, status, { ok: false, error: err.message });
      });
    });

    this.httpServer.on('upgrade', (req, socket, head) => {
      this._handleUpgrade(req, socket, head);
    });

    await new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.requestedPort, this.host, () => {
        const addr = this.httpServer.address();
        this.port = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
        resolve();
      });
    });

    this.auth.writeRuntimeDiscovery(this.port);
    if (this.beacon) {
      await this.beacon.start();
    }
    if (this.enablePeerFederation) {
      this.peers.start();
    }

    const settings = this.auth.getSettings();
    if (settings.cloudflareMode && settings.cloudflareMode !== 'disabled') {
      this._applyCloudflareConfig(settings);
    }

    if (!this._wsHeartbeatTimer && this.wsHeartbeatIntervalMs > 0) {
      this._wsHeartbeatTimer = setInterval(() => this._sweepLanPeers(), this.wsHeartbeatIntervalMs);
      this._wsHeartbeatTimer.unref?.();
    }

    void this.driver.listModels().catch(() => {});

    return this.getControlStatus();
  }

  _sweepLanPeers() {
    const now = Date.now();
    for (const peer of [...this.lanPeers]) {
      if (now - (peer.lastActivityAt || 0) > this.wsIdleTimeoutMs) {
        peer.close(1001, 'Idle heartbeat timeout');
      } else {
        peer.ping();
      }
    }
  }

  async stop() {
    if (this._acpScanTimer) {
      clearTimeout(this._acpScanTimer);
      this._acpScanTimer = null;
    }
    this._acpPendingConvIds?.clear();
    this._acpPendingForceAll = false;
    if (this._wsHeartbeatTimer) {
      clearInterval(this._wsHeartbeatTimer);
      this._wsHeartbeatTimer = null;
    }
    if (this.beacon) {
      await this.beacon.stop();
    }
    this.peers.stop();
    await this.driver.shutdown();
    this.schedules.stop();
    this.brain.stop();
    this.changes.clearTimers();
    this.cloudflare.stop();
    for (const peer of this.lanPeers) {
      peer.close(1001, 'Server shutting down');
    }
    this.lanPeers.clear();
    this.auth.clearRuntimeDiscovery();

    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(() => resolve()));
    }
  }

  broadcast(envelope, { excludeFederationPeers = false, onlyFederationPeers = false } = {}) {
    let hasLanTarget = false;
    for (const peer of this.lanPeers) {
      const isFed = Boolean(peer?.meta?.isFederationPeer);
      if (excludeFederationPeers && isFed) continue;
      if (onlyFederationPeers && !isFed) continue;
      hasLanTarget = true;
      break;
    }
    const sendEdge = !onlyFederationPeers && this.cloudflare.isEdgeWsConnected();
    if (!hasLanTarget && !sendEdge) return;
    const raw = JSON.stringify(envelope);
    if (hasLanTarget) {
      for (const peer of this.lanPeers) {
        const isFed = Boolean(peer?.meta?.isFederationPeer);
        if (excludeFederationPeers && isFed) continue;
        if (onlyFederationPeers && !isFed) continue;
        peer.sendText(raw);
      }
    }
    if (sendEdge) {
      this.cloudflare.sendToEdge(envelope);
    }
  }

  getPrimaryLanIp() {
    const settings = this.auth.getSettings();
    const candidates = discoverLanAddresses();
    if (settings.preferredLanIp && candidates.some((c) => c.address === settings.preferredLanIp)) {
      return settings.preferredLanIp;
    }
    return candidates[0]?.address || '127.0.0.1';
  }

  getControlStatus() {
    const pairing = this.auth.getPairingInfo();
    const settings = this.auth.getSettings();
    const lanInterfaces = discoverLanAddresses();
    const lanIp = this.getPrimaryLanIp();
    const lanBaseUrl = `http://${lanIp}:${this.port}`;
    const cfState = this.cloudflare.getState();

    const activeBaseUrl =
      cfState.status === 'connected' && cfState.publicPairBaseUrl
        ? cfState.publicPairBaseUrl
        : lanBaseUrl;

    const pairingUrl = buildPairingUrl({
      baseUrl: activeBaseUrl,
      token: pairing.token,
      pin: pairing.pin,
      machineId: pairing.machineId,
      machineName: pairing.machineName,
      cloudflareUrl: cfState.edgeUrl || settings.cloudflareEdgeUrl || '',
      sessionId: pairing.machineId,
    });

    if (this._qrCache.url !== pairingUrl) {
      this._qrCache = {
        url: pairingUrl,
        svg: renderQrSvg(pairingUrl, { sizePx: 220, margin: 4 }),
        terminal: renderQrTerminal(pairingUrl),
      };
    }

    const connectedLanDevices = [...this.lanPeers].map((p) => ({
      id: p.meta.device.id,
      name: p.meta.device.name,
      platform: p.meta.device.platform,
      transport: 'lan',
      remoteAddress: p.meta.remoteAddress,
    }));
    const localSessions = this.brain.listSessions(40);

    return {
      ok: true,
      port: this.port,
      machineId: pairing.machineId,
      machineName: pairing.machineName,
      lanIp,
      lanBaseUrl,
      lanInterfaces,
      pairing: {
        pin: pairing.pin,
        formattedPin: `${pairing.pin.slice(0, 3)} ${pairing.pin.slice(3)}`,
        expiresAt: pairing.expiresAt,
        pairingUrl,
        qrSvg: this._qrCache.svg,
        qrTerminal: this._qrCache.terminal,
      },
      settings,
      cloudflare: cfState,
      connectedClients: {
        lanCount: connectedLanDevices.length,
        edgeCount: cfState.edgeMobileCount,
        total: connectedLanDevices.length + cfState.edgeMobileCount,
        lanDevices: connectedLanDevices,
      },
      pairedDevices: this.auth.listDevices(),
      defaultModel: settings.defaultModel || '',
      resolvedDefaultModel: this._resolveDefaultModel(settings, localSessions),
      availableModels: this.driver.getCachedModels(),
      pendingApprovals: [
        ...this.approvals.listPending(),
        ...this.peers.listFederatedApprovals(),
      ],
      pendingQuestions: [
        ...this.approvals.listPendingQuestions(),
        ...this.peers.listFederatedQuestions(),
      ],
      pendingChanges: this.changes.listPending(),
      registeredHosts: this.driver.getRegisteredHostsSummary(),
      lanPeers: this.peers.listPeers(),
      lastTaskCompletedAt: this.lastTaskCompletedAt,
      lastStopRequestedAt: this.lastStopRequestedAt,
      recentApprovals: this.approvals.listHistory(10),
      sessions: this._getMergedSessions(40, true, localSessions),
      workspaces: this.driver.listWorkspaces(localSessions),
      activeWorkspace: this.driver.defaultWorkspace,
      macAddresses: collectMacAddresses(),
      schedulesCount: this.schedules.list().length,
    };
  }

  _resolveDefaultModel(settings = {}, sessions = []) {
    const explicit = typeof settings.defaultModel === 'string' ? settings.defaultModel.trim() : '';
    if (explicit) return explicit;
    const fromRecent = Array.isArray(sessions)
      ? sessions.find((s) => typeof s?.model === 'string' && s.model.trim())?.model?.trim()
      : '';
    if (fromRecent) return fromRecent;
    const cached = this.driver.getCachedModels();
    const concrete = cached.find(
      (m) => m.id && !['pro', 'flash', 'flash_lite'].includes(m.id),
    );
    return concrete?.id || '';
  }

  getSnapshotPayload({ includeFederated = true } = {}) {
    const localSessions = this.brain.listSessions(40);
    const sessions = includeFederated
      ? this._getMergedSessions(50, true, localSessions)
      : localSessions;
    const cfState = this.cloudflare.getState();
    const settings = this.auth.getSettings();
    const macAddresses = collectMacAddresses();
    return {
      machineId: this.auth.state.machineId,
      machineName: this.auth.state.machineName,
      lanUrl: `http://${this.getPrimaryLanIp()}:${this.port}`,
      cloudflareUrl:
        cfState.publicPairBaseUrl || cfState.edgeUrl || settings.cloudflareEdgeUrl || '',
      approvalMode: settings.approvalMode || 'ask-mobile',
      sessionApprovalModes: includeFederated
        ? {
            ...this.approvals.listSessionApprovalModes(),
            ...this.peers.listFederatedSessionApprovalModes(),
          }
        : this.approvals.listSessionApprovalModes(),
      defaultModel: settings.defaultModel || '',
      resolvedDefaultModel: this._resolveDefaultModel(settings, localSessions),
      availableModels: this.driver.getCachedModels(),
      sessions,
      lanPeers: includeFederated ? this.peers.listPeers() : [],
      workspaces: this.driver.listWorkspaces(localSessions),
      activeWorkspace: this.driver.defaultWorkspace,
      pendingApprovals: includeFederated
        ? [...this.approvals.listPending(), ...this.peers.listFederatedApprovals()]
        : this.approvals.listPending(),
      pendingQuestions: includeFederated
        ? [...this.approvals.listPendingQuestions(), ...this.peers.listFederatedQuestions()]
        : this.approvals.listPendingQuestions(),
      pendingChanges: this.changes.listPending(),
      queuedMessages: this.driver.listQueuedMessages(),
      schedules: this.schedules.list(),
      macAddresses,
    };
  }

  _applyCloudflareConfig(settings) {
    this.cloudflare.configure({
      mode: settings.cloudflareMode || 'disabled',
      edgeUrl: settings.cloudflareEdgeUrl || '',
      edgeSecret: settings.cloudflareEdgeSecret || '',
      machineId: this.auth.state.machineId,
      machineName: this.auth.state.machineName,
      localPort: this.port,
      getInitialSnapshot: () => this.getSnapshotPayload(),
      getPairing: () => this.auth.getPairingInfo(),
    });
  }

  async _handleHttp(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    applyCorsHeaders(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    if (req.method === 'GET' && pathname === '/api/ping') {
      return sendJson(res, 200, {
        ok: true,
        protocol: 'arp.v1',
        machineId: this.auth.state.machineId,
        machineName: this.auth.state.machineName,
        ts: Date.now(),
      });
    }

    if (req.method === 'POST' && pathname === '/api/pair') {
      const body = await readJsonBody(req);
      const result = this.auth.pairDevice({
        token: body.token,
        pin: body.pin,
        deviceName: body.deviceName,
        platform: body.platform,
      });
      if (!result.ok) {
        return sendJson(res, 401, result);
      }
      this.emit('status_changed', this.getControlStatus());
      const cfState = this.cloudflare.getState();
      return sendJson(res, 200, {
        ...result,
        port: this.port,
        lanIp: this.getPrimaryLanIp(),
        cloudflareUrl:
          cfState.publicPairBaseUrl ||
          cfState.edgeUrl ||
          this.auth.getSettings().cloudflareEdgeUrl ||
          '',
      });
    }

    if (pathname.startsWith('/api/mobile/')) {
      return this._routeMobileRest(req, res, url, pathname);
    }

    if (pathname.startsWith('/internal/')) {
      return this._routeInternalIpc(req, res, url, pathname);
    }

    if (req.method === 'GET' && STATIC_PWA_ROUTES.has(pathname)) {
      const [fileName, contentType] = STATIC_PWA_ROUTES.get(pathname);
      return serveStaticAsset(res, this.webClientDir, fileName, contentType);
    }

    return sendJson(res, 404, { ok: false, error: 'Not found' });
  }

  async _serveImageRequest(res, url) {
    const rawPath = url.searchParams.get('path') || '';
    const convId = url.searchParams.get('conversationId') || '';
    const explicitPeer = (url.searchParams.get('peerId') || '').trim();
    const targetPeer =
      (explicitPeer && this.peers.hasPeer(explicitPeer) ? explicitPeer : '') ||
      (parseFederatedId(convId)?.peerId && this.peers.hasPeer(parseFederatedId(convId).peerId)
        ? parseFederatedId(convId).peerId
        : '');

    let img;
    if (targetPeer) {
      img = await this.peers.fetchPeerImage(targetPeer, {
        path: rawPath,
        conversationId: convId,
      });
    } else {
      const wsList = [
        this.driver?.defaultWorkspace,
        ...(this.driver?.listWorkspaces
          ? this.driver.listWorkspaces(this.brain.listSessions(40)).map((w) => w.path)
          : []),
      ].filter(Boolean);
      img = this.brain.readImageFile({
        path: rawPath,
        conversationId: convId,
        allowedWorkspaces: wsList,
      });
    }

    if (!img.ok) {
      return sendJson(res, img.status || 404, {
        ok: false,
        error: img.error || 'Image unavailable',
      });
    }
    res.writeHead(200, {
      'Content-Type': img.mimeType,
      'Content-Length': String(img.buffer.length),
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(img.buffer);
  }

  async _routeMobileRest(req, res, url, pathname) {
    const token = extractBearerToken(req, url);
    const device = this.auth.verifyDeviceToken(token);
    if (!device) return sendJson(res, 401, { ok: false, error: 'Unauthorized device token' });

    if (req.method === 'GET' && pathname === '/api/mobile/snapshot') {
      const includeFederated = device.platform !== 'bridge-peer';
      return sendJson(res, 200, { ok: true, ...this.getSnapshotPayload({ includeFederated }) });
    }
    if (req.method === 'GET' && pathname === '/api/mobile/image') {
      return this._serveImageRequest(res, url);
    }
    if (req.method === 'POST' && pathname === '/api/mobile/upload') {
      const body = await readJsonBody(req, 28 * 1024 * 1024);
      const targetPeer =
        (body.peerId && this.peers.hasPeer(body.peerId) ? String(body.peerId) : '') ||
        (parseFederatedId(body.conversationId)?.peerId &&
        this.peers.hasPeer(parseFederatedId(body.conversationId).peerId)
          ? parseFederatedId(body.conversationId).peerId
          : '');
      if (targetPeer) {
        const reply = await this.peers.proxyRpc(targetPeer, 'workspace.upload_file', {
          fileName: body.fileName,
          base64Data: body.base64Data,
          workspace: body.workspace,
        });
        return sendJson(res, reply.type === 'error' ? 502 : 200, reply.payload || { ok: false });
      }
      const uploaded = this.driver.saveUploadedFile({
        fileName: body.fileName,
        base64Data: body.base64Data,
        workspacePath: body.workspace,
      });
      return sendJson(res, 200, uploaded);
    }
    return sendJson(res, 404, { ok: false, error: 'Not found' });
  }

  async _routeInternalIpc(req, res, url, pathname) {
    const secret = req.headers['x-bridge-secret'] || url.searchParams.get('secret') || '';
    if (!this.auth.verifyIpcSecret(String(secret))) {
      return sendJson(res, 403, { ok: false, error: 'Invalid X-Bridge-Secret' });
    }

    if (req.method === 'GET' && pathname === '/internal/status') {
      return sendJson(res, 200, this.getControlStatus());
    }

    if (req.method === 'GET' && pathname === '/internal/image') {
      return this._serveImageRequest(res, url);
    }

    if (req.method === 'GET' && pathname === '/internal/peers') {
      return sendJson(res, 200, { ok: true, peers: this.peers.listPeers() });
    }

    if (req.method === 'POST' && pathname === '/internal/peers/discover') {
      const body = await readJsonBody(req).catch(() => ({}));
      const discovered = await this.peers.discoverLan(body || {});
      return sendJson(res, 200, { ok: true, discovered, peers: this.peers.listPeers() });
    }

    if (req.method === 'POST' && pathname === '/internal/peers/pair') {
      const body = await readJsonBody(req);
      const result = await this.peers.pairPeer(body || {});
      return sendJson(res, result.ok ? 200 : 400, {
        ...result,
        peers: this.peers.listPeers(),
        status: this.getControlStatus(),
      });
    }

    if (req.method === 'POST' && pathname === '/internal/peers/remove') {
      const body = await readJsonBody(req);
      const ok = this.peers.removePeer(body.peerId);
      return sendJson(res, 200, {
        ok,
        peers: this.peers.listPeers(),
        status: this.getControlStatus(),
      });
    }

    if (req.method === 'POST' && pathname === '/internal/rpc') {
      const body = await readJsonBody(req, 12 * 1024 * 1024);
      const rpcType = String(body?.type || '').trim();
      if (!rpcType) {
        return sendJson(res, 400, { ok: false, error: 'RPC type is required' });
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
        this._rpcServices(),
      );
      if (!replyEnv) {
        return sendJson(res, 200, { ok: true, type: `${rpcType}.ok`, payload: {} });
      }
      return sendJson(res, replyEnv.type === 'error' ? 400 : 200, {
        ok: replyEnv.type !== 'error',
        type: replyEnv.type,
        payload: replyEnv.payload || {},
      });
    }

    if (req.method === 'POST' && pathname === '/internal/shutdown') {
      sendJson(res, 200, { ok: true, shuttingDown: true });
      setImmediate(() => {
        void this.stop();
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/internal/rotate-pin') {
      const pInfo = this.auth.rotatePairing();
      void this.cloudflare.syncEdgePairing(pInfo, this.auth.getSettings().cloudflareEdgeSecret);
      const st = this.getControlStatus();
      this.emit('status_changed', st);
      return sendJson(res, 200, st);
    }

    if (req.method === 'POST' && pathname === '/internal/revoke-device') {
      const body = await readJsonBody(req);
      this.auth.revokeDevice(body.deviceId);
      for (const peer of this.lanPeers) {
        if (peer.meta.device.id === body.deviceId) {
          peer.close(4001, 'Device revoked');
        }
      }
      const st = this.getControlStatus();
      this.emit('status_changed', st);
      return sendJson(res, 200, st);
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

      const nextSettings = this.auth.updateSettings(patch);
      if ('cloudflareMode' in patch || 'cloudflareEdgeUrl' in patch || 'cloudflareEdgeSecret' in patch) {
        this._applyCloudflareConfig(nextSettings);
      }
      this.broadcast(createEnvelope('settings.updated', nextSettings));
      const st = this.getControlStatus();
      this.emit('status_changed', st);
      return sendJson(res, 200, st);
    }

    if (req.method === 'POST' && pathname === '/internal/approval-decide') {
      const body = await readJsonBody(req);
      if (body.all === true || Array.isArray(body.ids)) {
        const result = this.approvals.decideBatch({
          ids: body.ids,
          decision: body.decision,
          reason: body.reason,
          byDevice: 'Desktop IDE',
        });
        if (body.all === true) {
          for (const p of this.peers.listPeers()) {
            if (p.status === 'connected' && p.pendingApprovalsCount > 0) {
              await this.peers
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
            if (parsed && this.peers.hasPeer(parsed.peerId)) {
              if (!byPeer.has(parsed.peerId)) byPeer.set(parsed.peerId, []);
              byPeer.get(parsed.peerId).push(rawId);
            }
          }
          for (const [peerId, ids] of byPeer.entries()) {
            await this.peers
              .proxyRpc(peerId, 'approval.decide_batch', {
                ids,
                decision: body.decision,
                reason: body.reason,
              })
              .catch(() => {});
          }
        }
        return sendJson(res, 200, { ...result, status: this.getControlStatus() });
      }
      const parsedId = parseFederatedId(body.id);
      if (parsedId && this.peers.hasPeer(parsedId.peerId)) {
        const reply = await this.peers.proxyRpc(parsedId.peerId, 'approval.decide', body);
        return sendJson(res, 200, { ...(reply.payload || {}), status: this.getControlStatus() });
      }
      const result = this.approvals.decide({
        id: body.id,
        decision: body.decision,
        reason: body.reason,
        byDevice: 'Desktop IDE',
      });
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && pathname === '/internal/changes-action') {
      const body = await readJsonBody(req);
      if (body.action === 'revert') {
        this.changes.revertChanges({ paths: body.paths, all: Boolean(body.all) });
      } else {
        this.changes.saveChanges({ paths: body.paths });
      }
      return sendJson(res, 200, this.getControlStatus());
    }

    if (req.method === 'POST' && pathname === '/internal/hook/pre-tool') {
      const hookPayload = await readJsonBody(req);
      this.driver.registerHookContext(hookPayload);
      const decisionObj = await this.approvals.evaluateHook(hookPayload);
      return sendJson(res, 200, decisionObj);
    }

    if (req.method === 'POST' && pathname === '/internal/hook/post-tool') {
      const hookPayload = await readJsonBody(req);
      this.driver.registerHookContext(hookPayload);
      const recorded = this.changes.recordAfterWrite(
        hookPayload,
        this.driver.defaultWorkspace,
      );
      return sendJson(res, 200, { ok: true, recorded });
    }

    if (req.method === 'POST' && pathname === '/internal/hook/lifecycle') {
      const hookPayload = await readJsonBody(req);
      const isStop = hookPayload?.hookEventName === 'Stop';
      const isWorkspaceHeartbeat = hookPayload?.hookEventName === 'WorkspaceHeartbeat';
      if (isStop) {
        this._completeTaskAndSaveAll();
      }
      if (
        hookPayload?.hookEventName === 'PreInvocation' &&
        typeof hookPayload.conversationId === 'string' &&
        hookPayload.conversationId
      ) {
        this.approvals.clearStop(hookPayload.conversationId);
        this.brain.clearSessionStopped(hookPayload.conversationId);
        const queued = this.driver.consumeQueuedMessages(hookPayload.conversationId);
        const mirrors =
          this.driver.consumeDesktopMirrorMessages?.(hookPayload.conversationId) || [];
        this.driver.registerHookContext(hookPayload);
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
          return sendJson(res, 200, {
            injectSteps: combinedPrompts.map((userMessage) => ({ userMessage })),
          });
        }
      } else {
        this.driver.registerHookContext(hookPayload);
      }
      if (!isWorkspaceHeartbeat) {
        const hookConvId =
          typeof hookPayload?.conversationId === 'string' ? hookPayload.conversationId.trim() : '';
        if (hookConvId && hookConvId !== 'global' && CONV_ID_RE.test(hookConvId)) {
          this.brain.scheduleScan(250, {
            emitEvents: true,
            full: false,
            onlyConvId: hookConvId,
          });
        } else {
          this.brain.scheduleScan(250, {
            emitEvents: true,
            full: hookPayload?.hookEventName === 'SessionStart',
          });
        }
      }
      return sendJson(res, 200, isStop ? { decision: 'allow' } : {});
    }

    return sendJson(res, 404, { ok: false, error: 'Unknown internal route' });
  }

  _handleUpgrade(req, socket, head) {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname !== '/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }

      const token = extractBearerToken(req, url);
      const device = this.auth.verifyDeviceToken(token);
      if (!device) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      const isFederationPeer =
        device.platform === 'bridge-peer' || url.searchParams.get('federation') === 'peer';

      const peer = upgradeToWebSocket(req, socket, head, {
        device,
        isFederationPeer,
        remoteAddress: req.socket.remoteAddress || '',
      });
      if (!peer) return;

      this.lanPeers.add(peer);
      this._lastMobileSeenAtMs = Date.now();
      this.emit('status_changed', this.getControlStatus());

      peer.sendJson(
        createEnvelope('server.hello', {
          ...this.getSnapshotPayload({ includeFederated: !isFederationPeer }),
          currentDeviceId: device.id,
          pairedDevices: this.getConnectedDevicesSummary(),
        }),
      );
      this.broadcast(createEnvelope('devices.updated', { devices: this.getConnectedDevicesSummary() }));

      peer.on('message', (rawText) => {
        this._lastMobileSeenAtMs = Date.now();
        const env = parseEnvelope(rawText);
        if (!env) return;
        void dispatchClientRpc(
          env,
          {
            deviceId: device.id,
            deviceName: device.name,
            isFederationPeer,
            reply: (respEnv) => peer.sendJson(respEnv),
          },
          this._rpcServices(),
        );
      });

      peer.on('close', () => {
        this._lastMobileSeenAtMs = Date.now();
        this.lanPeers.delete(peer);
        this.emit('status_changed', this.getControlStatus());
        this.broadcast(createEnvelope('devices.updated', { devices: this.getConnectedDevicesSummary() }));
      });
    } catch {
      try {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
      } catch {}
    }
  }
}
