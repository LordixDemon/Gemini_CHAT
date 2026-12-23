/**
 * Main Unified Bridge Server (`BridgeServer`):
 * - Serves LAN HTTP REST + RFC 6455 WebSocket (`/ws`)
 * - Serves embedded Mobile Web PWA (`/`, `/pair`, `/app`, `/client/*`)
 * - Serves local IPC endpoints (`/internal/*`, guarded by `X-Bridge-Secret`) for:
 *   - `PreToolUse` hook (`hooks/gatekeeper.mjs`)
 *   - Antigravity Sidecar UI Panel & VS Code Extension Control Panel
 * - Bridges bi-directionally with `CloudflareConnector` (`SessionRoomDO` or `cloudflared`)
 */
import { execFile, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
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
import { CONV_ID_RE } from './internal-helpers.mjs';
import {
  routeInternalIpc,
  routeMobileRest,
  serveImageRequest,
} from './lan-http-routes.mjs';
import { LanDiscoveryBeacon } from './lan-discovery-beacon.mjs';
import { PeerFederationManager } from './peer-federation.mjs';
import { ScheduleManager } from './schedule-manager.mjs';
import {
  collectMacAddresses,
  getHostTelemetry,
  inspectAgentEnvironment,
  sendWakeOnLan,
} from './host-telemetry.mjs';

const execFileAsync = promisify(execFile);

const _currentDir =
  typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')
    ? dirname(fileURLToPath(import.meta.url))
    : process.cwd();

const STATIC_PWA_ROUTES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app', ['index.html', 'text/html; charset=utf-8']],
  ['/pair', ['index.html', 'text/html; charset=utf-8']],
  ['/manifest.json', ['manifest.json', 'application/manifest+json; charset=utf-8']],
  ['/sw.js', ['sw.js', 'application/javascript; charset=utf-8']],
  ['/client/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/client/app.js', ['app.js', 'application/javascript; charset=utf-8']],
]);

let _cachedBuildInfo = null;

/* global __AGY_BRIDGE_VERSION__, __AGY_GIT_COMMIT__ */
function resolveBridgeBuildInfo() {
  if (_cachedBuildInfo) return _cachedBuildInfo;
  let bridgeVersion = '1.0.0';
  let gitCommit = '';
  try {
    if (typeof __AGY_BRIDGE_VERSION__ !== 'undefined' && __AGY_BRIDGE_VERSION__) {
      bridgeVersion = String(__AGY_BRIDGE_VERSION__);
    }
  } catch {}
  try {
    if (typeof __AGY_GIT_COMMIT__ !== 'undefined' && __AGY_GIT_COMMIT__) {
      gitCommit = String(__AGY_GIT_COMMIT__);
    }
  } catch {}
  if (!gitCommit) {
    try {
      gitCommit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: _currentDir,
        encoding: 'utf-8',
        timeout: 1000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {}
  }
  _cachedBuildInfo = { bridgeVersion, gitCommit };
  return _cachedBuildInfo;
}

function resolveRamAlertThresholdMb() {
  const raw =
    typeof process.env.AGY_BRIDGE_RAM_ALERT_MB === 'string'
      ? process.env.AGY_BRIDGE_RAM_ALERT_MB.trim()
      : '';
  if (!raw) return 600;
  const v = Number(raw);
  if (Number.isFinite(v) && v > 0) {
    return Math.floor(Math.max(128, Math.min(16384, v)));
  }
  return 600;
}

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
    this.brain = new BrainWatcher({
      brainRoots: opts.brainRoots,
      thumbCacheDir: join(this.auth.stateDir, 'thumb-cache'),
    });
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
    this._updateInProgress = false;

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
      getBridgeMetrics: () => this.getBridgeMetrics(),
      getBridgeHealth: () => this.getBridgeHealth(),
      runSelfUpdate: () => this.runSelfUpdate(),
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

  getBridgeMetrics() {
    const { bridgeVersion, gitCommit } = resolveBridgeBuildInfo();
    const mem = process.memoryUsage();
    const rssBytes = mem.rss;
    const thresholdMb = resolveRamAlertThresholdMb();
    const rssMb = +(rssBytes / 1048576).toFixed(1);
    let mobileLanClients = 0;
    let inboundFederationPeers = 0;
    for (const p of this.lanPeers) {
      if (p?.meta?.isFederationPeer) inboundFederationPeers += 1;
      else mobileLanClients += 1;
    }
    const cfState = this.cloudflare.getState();
    const outboundPeers = this.peers ? this.peers.listPeers() : [];
    const outboundPeersConnected = outboundPeers.filter((p) => p.status === 'connected').length;
    return {
      pid: process.pid,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      bridgeVersion,
      gitCommit,
      uptimeSec: Math.floor(process.uptime()),
      memory: {
        rssBytes,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
        externalBytes: mem.external,
        arrayBuffersBytes: mem.arrayBuffers || 0,
      },
      ramAlert: {
        active: rssBytes >= thresholdMb * 1048576,
        rssMb,
        thresholdMb,
      },
      ws: {
        mobileLanClients,
        inboundFederationPeers,
        edgeMobiles: cfState.edgeMobileCount || 0,
        outboundPeersConnected,
        outboundPeersTotal: outboundPeers.length,
      },
      childProcesses: {
        mdnsPid: this.beacon?.getMdnsPid?.() ?? null,
        cloudflaredPid: this.cloudflare?.getTunnelPid?.() ?? null,
        cloudflaredStatus: cfState.status,
      },
      brain: this.brain.getMetrics(),
      capturedAtMs: Date.now(),
    };
  }

  _resolveValidatedRepoDir() {
    const settings = this.auth?.getSettings?.() || {};
    const allowed =
      process.env.AGY_ALLOW_REMOTE_UPDATE === '1' || settings.allowRemoteUpdate === true;
    if (!allowed) return '';
    const repoDir = String(process.env.AGY_BRIDGE_REPO_DIR || settings.repoDir || '').trim();
    if (!repoDir || !existsSync(repoDir)) return '';
    const pkgPath = join(repoDir, 'package.json');
    const gitDir = join(repoDir, '.git');
    const installerPath = join(repoDir, 'scripts', 'install-agy-plugin.mjs');
    if (!existsSync(pkgPath) || !existsSync(gitDir) || !existsSync(installerPath)) return '';
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
      if (pkg?.name !== 'antigravity-remote-monorepo') return '';
    } catch {
      return '';
    }
    return repoDir;
  }

  _canRemoteUpdate() {
    return Boolean(this._resolveValidatedRepoDir());
  }

  getBridgeHealth() {
    const metrics = this.getBridgeMetrics();
    return {
      bridgeVersion: metrics.bridgeVersion,
      gitCommit: metrics.gitCommit,
      platform: metrics.platform,
      uptimeSec: metrics.uptimeSec,
      rssMb: metrics.ramAlert.rssMb,
      heapUsedMb: +(metrics.memory.heapUsedBytes / 1048576).toFixed(1),
      ramAlert: metrics.ramAlert.active,
      ramAlertThresholdMb: metrics.ramAlert.thresholdMb,
      cloudflaredStatus: metrics.childProcesses.cloudflaredStatus,
      canRemoteUpdate: this._canRemoteUpdate(),
    };
  }

  async runSelfUpdate() {
    const repoDir = this._resolveValidatedRepoDir();
    if (!repoDir) {
      return {
        ok: false,
        error: 'Remote update is disabled or repository is not configured on this host',
      };
    }
    if (this._updateInProgress) {
      return { ok: false, error: 'Update already in progress' };
    }
    this._updateInProgress = true;
    try {
      let previousCommit = '';
      try {
        const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
          cwd: repoDir,
          timeout: 5000,
          windowsHide: true,
        });
        previousCommit = stdout.trim();
      } catch {}

      const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain'], {
        cwd: repoDir,
        timeout: 10_000,
        windowsHide: true,
      });
      if (statusOut.trim().length > 0) {
        return { ok: false, error: 'Dirty working tree, update aborted' };
      }

      const pullRes = await execFileAsync('git', ['pull', '--ff-only', 'origin', 'main'], {
        cwd: repoDir,
        timeout: 60_000,
        windowsHide: true,
      });
      const installRes = await execFileAsync(
        process.execPath,
        [join(repoDir, 'scripts', 'install-agy-plugin.mjs')],
        {
          cwd: repoDir,
          timeout: 60_000,
          windowsHide: true,
        },
      );
      const { stdout: newCommitOut } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: repoDir,
        timeout: 5000,
        windowsHide: true,
      });
      const newCommit = newCommitOut.trim();
      _cachedBuildInfo = null;
      const output = [pullRes.stdout, pullRes.stderr, installRes.stdout, installRes.stderr]
        .filter(Boolean)
        .join('\n')
        .trim()
        .slice(0, 8000);
      return {
        ok: true,
        previousCommit,
        newCommit,
        restarting: true,
        output,
      };
    } catch (err) {
      return {
        ok: false,
        error: String(err?.stderr || err?.message || err).trim().slice(0, 2000),
      };
    } finally {
      this._updateInProgress = false;
    }
  }

  async start() {
    if (this.httpServer) return this.getControlStatus();

    this.brain.start();
    this.schedules.start();

    this.httpServer = createServer((req, res) => {
      this._handleHttp(req, res).catch((err) => {
        const status = err?.message === 'Payload too large' ? 413 : 400;
        sendJson(res, status, { ok: false, error: err.message }, req);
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
      bridgeHealth: this.getBridgeHealth(),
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
      bridgeHealth: this.getBridgeHealth(),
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
      return sendJson(
        res,
        200,
        {
          ok: true,
          protocol: 'arp.v1',
          machineId: this.auth.state.machineId,
          machineName: this.auth.state.machineName,
          ts: Date.now(),
        },
        req,
      );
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
        return sendJson(res, 401, result, req);
      }
      this.emit('status_changed', this.getControlStatus());
      const cfState = this.cloudflare.getState();
      return sendJson(
        res,
        200,
        {
          ...result,
          port: this.port,
          lanIp: this.getPrimaryLanIp(),
          cloudflareUrl:
            cfState.publicPairBaseUrl ||
            cfState.edgeUrl ||
            this.auth.getSettings().cloudflareEdgeUrl ||
            '',
        },
        req,
      );
    }

    if (pathname.startsWith('/api/mobile/')) {
      return this._routeMobileRest(req, res, url, pathname);
    }

    if (pathname.startsWith('/internal/')) {
      return this._routeInternalIpc(req, res, url, pathname);
    }

    if (req.method === 'GET' && STATIC_PWA_ROUTES.has(pathname)) {
      const [fileName, contentType] = STATIC_PWA_ROUTES.get(pathname);
      return serveStaticAsset(res, this.webClientDir, fileName, contentType, req);
    }

    return sendJson(res, 404, { ok: false, error: 'Not found' }, req);
  }

  _serveImageRequest(res, url, req = null) {
    return serveImageRequest(this, res, url, req);
  }

  _routeMobileRest(req, res, url, pathname) {
    return routeMobileRest(this, req, res, url, pathname);
  }

  _routeInternalIpc(req, res, url, pathname) {
    return routeInternalIpc(this, req, res, url, pathname);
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
