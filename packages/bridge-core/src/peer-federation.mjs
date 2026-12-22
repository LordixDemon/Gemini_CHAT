/**
 * LAN Peer Federation Manager (`PeerFederationManager`) & UDP LAN Scanner (`discoverLanBridges`).
 * Enables any Antigravity Bridge to discover, securely pair (PIN / QR / token),
 * and maintain persistent bi-directional WebSocket links to other Bridges on the LAN,
 * exposing their chats, images, artifacts, approvals, questions, Git, and terminal
 * transparently via compound virtual IDs (`peer:<peerId>:<remoteId>`) with strict anti-loop guards.
 */
import { createSocket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DEFAULT_BRIDGE_PORT,
  createEnvelope,
  parseEnvelope,
  parsePairingInput,
} from '@agy-remote/protocol';
import {
  DEFAULT_DISCOVERY_UDP_PORT,
  DISCOVERY_PROBE_MAGIC,
} from './lan-discovery-beacon.mjs';

export const FEDERATED_ID_PREFIX = 'peer:';
const MAX_PEER_PENDING_ITEMS = 50;

/**
 * Builds a collision-free virtual ID referencing a resource on a LAN peer.
 * @param {string} peerId
 * @param {string} remoteId
 */
export function makeFederatedId(peerId, remoteId) {
  const p = String(peerId || '').trim();
  const r = String(remoteId || '').trim();
  if (!p || !r) return r;
  const prefix = `${FEDERATED_ID_PREFIX}${p}:`;
  if (r.startsWith(prefix)) return r;
  return `${prefix}${r}`;
}

/**
 * Parses a virtual federated ID (`peer:<peerId>:<remoteId>`) or returns `null` for local IDs.
 * @param {string} rawId
 * @returns {{ peerId: string, remoteId: string } | null}
 */
export function parseFederatedId(rawId) {
  const s = String(rawId || '').trim();
  if (!s.startsWith(FEDERATED_ID_PREFIX)) return null;
  const rest = s.slice(FEDERATED_ID_PREFIX.length);
  const sepIdx = rest.indexOf(':');
  if (sepIdx <= 0 || sepIdx === rest.length - 1) return null;
  return {
    peerId: rest.slice(0, sepIdx),
    remoteId: rest.slice(sepIdx + 1),
  };
}

function normalizePeerLanUrl(rawUrl) {
  let s = String(rawUrl || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) {
    s = `http://${s}`;
  }
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    const port = u.port || (u.protocol === 'http:' ? String(DEFAULT_BRIDGE_PORT) : '');
    const host = port ? `${u.hostname}:${port}` : u.hostname;
    return `${u.protocol}//${host}`;
  } catch {
    return '';
  }
}

function ipv4ToInt(ip) {
  const parts = String(ip || '').split('.').map((x) => Number(x));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return (((parts[0] << 24) >>> 0) + ((parts[1] << 16) >>> 0) + ((parts[2] << 8) >>> 0) + parts[3]) >>> 0;
}

function intToIpv4(num) {
  return [(num >>> 24) & 255, (num >>> 16) & 255, (num >>> 8) & 255, num & 255].join('.');
}

function computeLanBroadcastTargets() {
  const targets = new Set(['255.255.255.255']);
  try {
    const nets = networkInterfaces();
    for (const addrs of Object.values(nets || {})) {
      for (const addr of addrs || []) {
        if (addr.internal || (addr.family !== 'IPv4' && addr.family !== 4)) continue;
        const ipInt = ipv4ToInt(addr.address);
        const maskInt = ipv4ToInt(addr.netmask);
        if (ipInt !== null && maskInt !== null) {
          const bcast = ((ipInt & maskInt) | (~maskInt >>> 0)) >>> 0;
          targets.add(intToIpv4(bcast));
        }
      }
    }
  } catch {}
  return [...targets];
}

/**
 * Broadcasts `AGY_REMOTE_DISCOVER_V1` over UDP to locate live Antigravity Bridges on the LAN.
 * @param {{
 *   timeoutMs?: number,
 *   udpPort?: number,
 *   excludeMachineId?: string,
 *   extraTargets?: string[],
 * }} [opts]
 */
export function discoverLanBridges(opts = {}) {
  const timeoutMs = Math.max(150, Math.min(5000, Number(opts.timeoutMs) || 1100));
  const udpPort = Number(opts.udpPort) || DEFAULT_DISCOVERY_UDP_PORT;
  const excludeMachineId = String(opts.excludeMachineId || '').trim();
  const extraTargets = Array.isArray(opts.extraTargets) ? opts.extraTargets : [];

  return new Promise((resolve) => {
    const found = new Map();
    let settled = false;
    let timer = null;
    let retryTimer = null;
    let sock = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (sock) {
        try {
          sock.close();
        } catch {}
        sock = null;
      }
      resolve([...found.values()].sort((a, b) => a.machineName.localeCompare(b.machineName)));
    };

    try {
      sock = createSocket({ type: 'udp4', reuseAddr: true });
      sock.on('error', () => finish());
      sock.on('message', (msg, rinfo) => {
        try {
          const obj = JSON.parse(msg.toString('utf-8'));
          if (obj?.type !== 'bridge.beacon' || !obj.machineId || !obj.port) return;
          const mId = String(obj.machineId).trim();
          if (excludeMachineId && mId === excludeMachineId) return;
          const lanIp = String(obj.lanIp || rinfo.address || '').trim() || rinfo.address;
          const lanUrl = normalizePeerLanUrl(obj.lanUrl || `http://${lanIp}:${obj.port}`);
          if (!lanUrl) return;
          found.set(mId, {
            machineId: mId,
            machineName: String(obj.machineName || lanIp),
            port: Number(obj.port) || DEFAULT_BRIDGE_PORT,
            lanIp,
            lanUrl,
            lastSeenAt: Date.now(),
          });
        } catch {}
      });

      sock.bind(0, '0.0.0.0', () => {
        try {
          sock.setBroadcast(true);
        } catch {}
        const probe = Buffer.from(DISCOVERY_PROBE_MAGIC, 'utf-8');
        const targets = new Set([...computeLanBroadcastTargets(), ...extraTargets]);
        const sendProbe = () => {
          if (!sock || settled) return;
          for (const target of targets) {
            try {
              sock.send(probe, udpPort, target);
            } catch {}
          }
        };
        sendProbe();
        retryTimer = setTimeout(() => {
          retryTimer = null;
          sendProbe();
        }, Math.min(350, Math.floor(timeoutMs / 3)));
        retryTimer.unref?.();
        timer = setTimeout(() => {
          timer = null;
          finish();
        }, timeoutMs);
        timer.unref?.();
      });
    } catch {
      finish();
    }
  });
}

function getExpectedReplyTypes(reqType) {
  if (reqType === 'chat.new') return new Set(['chat.send.result', 'error']);
  if (reqType === 'client.ping') return new Set(['server.pong', 'error']);
  return new Set([`${reqType}.result`, 'error']);
}

export class PeerFederationManager extends EventEmitter {
  /**
   * @param {{
   *   stateDir: string,
   *   getSelfInfo: () => { machineId: string, machineName: string },
   *   discoveryUdpPort?: number,
   *   fetchImpl?: typeof fetch,
   *   WebSocketImpl?: typeof WebSocket,
   *   autoReconnect?: boolean,
   * }} opts
   */
  constructor(opts) {
    super();
    this.stateDir = opts.stateDir;
    this.peersFile = join(this.stateDir, 'peers.json');
    this.getSelfInfo = opts.getSelfInfo;
    this.discoveryUdpPort = opts.discoveryUdpPort ?? DEFAULT_DISCOVERY_UDP_PORT;
    this.fetchImpl = opts.fetchImpl || globalThis.fetch.bind(globalThis);
    this.WebSocketImpl = opts.WebSocketImpl || globalThis.WebSocket;
    this.autoReconnect = opts.autoReconnect !== false;

    this._started = false;
    this._seq = 0;
    /** @type {Map<string, any>} */
    this._peers = new Map();
    this._loadPeers();
  }

  _loadPeers() {
    if (!existsSync(this.peersFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.peersFile, 'utf-8'));
      const list = Array.isArray(parsed?.peers) ? parsed.peers : [];
      for (const item of list) {
        if (!item?.peerId || !item?.lanUrl || !item?.deviceToken) continue;
        this._peers.set(item.peerId, this._createPeerRuntime(item));
      }
    } catch {}
  }

  _savePeers() {
    mkdirSync(dirname(this.peersFile), { recursive: true });
    const serialized = [...this._peers.values()].map((rt) => ({
      peerId: rt.peerId,
      machineName: rt.machineName,
      lanUrl: rt.lanUrl,
      deviceToken: rt.deviceToken,
      addedAt: rt.addedAt,
      enabled: rt.enabled !== false,
    }));
    writeFileSync(this.peersFile, JSON.stringify({ peers: serialized }, null, 2), { mode: 0o600 });
  }

  _createPeerRuntime(config) {
    return {
      peerId: String(config.peerId),
      machineName: String(config.machineName || config.peerId),
      lanUrl: normalizePeerLanUrl(config.lanUrl),
      deviceToken: String(config.deviceToken),
      addedAt: Number(config.addedAt) || Date.now(),
      enabled: config.enabled !== false,
      status: 'disconnected', // 'connected' | 'connecting' | 'disconnected'
      latencyMs: null,
      lastConnectedAt: 0,
      lastError: '',
      reconnectAttempts: 0,
      ws: null,
      reconnectTimer: null,
      pingTimer: null,
      pingSentAt: 0,
      pendingRpc: new Map(),
      // Live cached remote snapshot
      sessions: [],
      workspaces: [],
      activeWorkspace: '',
      availableModels: [],
      defaultModel: '',
      resolvedDefaultModel: '',
      approvalMode: 'ask-mobile',
      sessionApprovalModes: {},
      pendingApprovals: [],
      pendingQuestions: [],
      pendingChanges: [],
      queuedMessages: [],
      macAddresses: [],
    };
  }

  start() {
    if (this._started) return;
    this._started = true;
    for (const rt of this._peers.values()) {
      if (rt.enabled) {
        this._connectPeer(rt);
      }
    }
  }

  stop() {
    this._started = false;
    for (const rt of this._peers.values()) {
      this._disconnectPeer(rt, 'Federation stopped');
    }
  }

  hasPeer(peerId) {
    return this._peers.has(String(peerId || '').trim());
  }

  async discoverLan({ timeoutMs = 1100, extraTargets = [] } = {}) {
    const self = this.getSelfInfo();
    const discovered = await discoverLanBridges({
      timeoutMs,
      udpPort: this.discoveryUdpPort,
      excludeMachineId: self?.machineId || '',
      extraTargets,
    });
    // Opportunistically heal DHCP IP changes for saved peers
    let ipChanged = false;
    for (const item of discovered) {
      const existing = this._peers.get(item.machineId);
      if (existing && item.lanUrl && existing.lanUrl !== item.lanUrl) {
        existing.lanUrl = item.lanUrl;
        if (item.machineName) existing.machineName = item.machineName;
        ipChanged = true;
        if (this._started && existing.status !== 'connected') {
          this._connectPeer(existing);
        }
      }
    }
    if (ipChanged) {
      this._savePeers();
      this.emit('peers_updated', this.listPeers());
    }
    return discovered.map((item) => {
      const paired = this._peers.get(item.machineId);
      return {
        ...item,
        alreadyPaired: Boolean(paired),
        status: paired ? paired.status : 'discovered',
      };
    });
  }

  listPeers() {
    return [...this._peers.values()]
      .map((rt) => ({
        peerId: rt.peerId,
        machineName: rt.machineName,
        lanUrl: rt.lanUrl,
        enabled: rt.enabled,
        status: rt.status,
        latencyMs: rt.latencyMs,
        lastConnectedAt: rt.lastConnectedAt,
        lastError: rt.lastError,
        sessionCount: rt.sessions.length,
        workspaces: rt.workspaces,
        activeWorkspace: rt.activeWorkspace,
        availableModels: rt.availableModels,
        defaultModel: rt.defaultModel,
        resolvedDefaultModel: rt.resolvedDefaultModel || rt.defaultModel,
        approvalMode: rt.approvalMode,
        pendingApprovalsCount: rt.pendingApprovals.length,
        pendingQuestionsCount: rt.pendingQuestions.length,
      }))
      .sort((a, b) => a.machineName.localeCompare(b.machineName));
  }

  /**
   * Pairs with another LAN Antigravity Bridge via:
   * - `pairingInput` (QR URL or JSON copied from the other machine's Remote Control pane)
   * - `lanUrl` + 6-digit `pin` (or `token`)
   * - `lanUrl` + existing `deviceToken`
   */
  async pairPeer({ pairingInput = '', lanUrl = '', pin = '', token = '', deviceToken = '', machineName = '' } = {}) {
    const self = this.getSelfInfo();
    let targetUrl = normalizePeerLanUrl(lanUrl);
    let pairToken = String(token || '').trim();
    const pairPin = String(pin || '').replace(/\s+/g, '').trim();
    const explicitDeviceToken = String(deviceToken || '').trim();
    let hintedName = String(machineName || '').trim();

    if (pairingInput && String(pairingInput).trim()) {
      const parsed = parsePairingInput(pairingInput);
      if (!parsed) {
        return { ok: false, error: 'Не удалось распознать QR-ссылку или JSON подключения.' };
      }
      targetUrl = normalizePeerLanUrl(parsed.baseUrl) || targetUrl;
      if (parsed.token) pairToken = parsed.token;
      if (parsed.machineName) hintedName = parsed.machineName;
    }

    if (!targetUrl) {
      return { ok: false, error: 'Укажите адрес LAN-машины (например, http://192.168.1.50:7443).' };
    }

    let finalPeerId = '';
    let finalMachineName = hintedName;
    let finalToken = explicitDeviceToken;

    if (finalToken) {
      let snapRes;
      try {
        snapRes = await this.fetchImpl(`${targetUrl}/api/mobile/snapshot`, {
          headers: { Authorization: `Bearer ${finalToken}` },
        });
      } catch (err) {
        return { ok: false, error: `Машина ${targetUrl} недоступна: ${err.message}` };
      }
      const snap = await snapRes.json().catch(() => null);
      if (!snapRes.ok || !snap?.ok || !snap.machineId) {
        return { ok: false, error: snap?.error || `Ошибка проверки токена (${snapRes.status})` };
      }
      finalPeerId = String(snap.machineId);
      finalMachineName = String(snap.machineName || hintedName || targetUrl);
    } else {
      if (!pairPin && !pairToken) {
        return { ok: false, error: 'Введите 6-значный PIN с другой машины или вставьте QR-ссылку.' };
      }
      let pairRes;
      try {
        pairRes = await this.fetchImpl(`${targetUrl}/api/pair`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...(pairPin ? { pin: pairPin } : {}),
            ...(pairToken ? { token: pairToken } : {}),
            deviceName: `${self?.machineName || 'Antigravity'} (LAN Peer)`,
            platform: 'bridge-peer',
          }),
        });
      } catch (err) {
        return { ok: false, error: `Не удалось подключиться к ${targetUrl}: ${err.message}` };
      }
      const data = await pairRes.json().catch(() => null);
      if (!pairRes.ok || !data?.ok || !data.deviceToken) {
        return { ok: false, error: data?.error || `Ошибка сопряжения (${pairRes.status})` };
      }
      finalPeerId = String(data.machineId || '');
      finalMachineName = String(data.machineName || hintedName || targetUrl);
      finalToken = String(data.deviceToken);
    }

    if (!finalPeerId) {
      return { ok: false, error: 'Удалённый Bridge не вернул machineId.' };
    }
    if (self?.machineId && finalPeerId === self.machineId) {
      return { ok: false, error: 'Нельзя подключить машину саму к себе.' };
    }

    const existing = this._peers.get(finalPeerId);
    if (existing) {
      this._disconnectPeer(existing, 'Re-pairing');
    }

    const rt = this._createPeerRuntime({
      peerId: finalPeerId,
      machineName: finalMachineName,
      lanUrl: targetUrl,
      deviceToken: finalToken,
      addedAt: Date.now(),
      enabled: true,
    });
    this._peers.set(finalPeerId, rt);
    this._savePeers();
    this.emit('peers_updated', this.listPeers());

    if (this._started) {
      await this._connectPeerAndWait(rt, 3500);
    }

    return {
      ok: true,
      peer: this.listPeers().find((p) => p.peerId === finalPeerId),
    };
  }

  removePeer(peerId) {
    const cleanId = String(peerId || '').trim();
    const rt = this._peers.get(cleanId);
    if (!rt) return false;
    this._disconnectPeer(rt, 'Peer removed');
    this._peers.delete(cleanId);
    this._savePeers();
    this.emit('peers_updated', this.listPeers());
    this.emit('sessions_updated');
    return true;
  }

  _disconnectPeer(rt, reason = '') {
    if (rt.reconnectTimer) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = null;
    }
    if (rt.pingTimer) {
      clearInterval(rt.pingTimer);
      rt.pingTimer = null;
    }
    if (rt.ws) {
      const oldWs = rt.ws;
      rt.ws = null;
      try {
        oldWs.close(1000, reason || 'Disconnect');
      } catch {}
    }
    for (const [, waiter] of rt.pendingRpc.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(reason || 'Peer disconnected'));
    }
    rt.pendingRpc.clear();
    rt.status = 'disconnected';
  }

  _connectPeerAndWait(rt, timeoutMs = 3000) {
    return new Promise((resolve) => {
      if (rt.status === 'connected') return resolve(true);
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.off('peers_updated', onUpdate);
        resolve(ok);
      };
      const onUpdate = () => {
        if (rt.status === 'connected') finish(true);
      };
      const timer = setTimeout(() => finish(rt.status === 'connected'), timeoutMs);
      timer.unref?.();
      this.on('peers_updated', onUpdate);
      this._connectPeer(rt);
    });
  }

  _connectPeer(rt) {
    if (!this._started || !rt.enabled) return;
    if (!this.WebSocketImpl) {
      rt.lastError = 'WebSocket client unavailable in this Node runtime';
      return;
    }
    if (rt.reconnectTimer) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = null;
    }
    if (rt.ws) {
      const prev = rt.ws;
      rt.ws = null;
      try {
        prev.close();
      } catch {}
    }

    rt.status = 'connecting';
    this.emit('peers_updated', this.listPeers());

    const wsBase = rt.lanUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    const wsUrl = `${wsBase}/ws?token=${encodeURIComponent(rt.deviceToken)}&federation=peer`;

    let ws;
    try {
      ws = new this.WebSocketImpl(wsUrl);
    } catch (err) {
      rt.status = 'disconnected';
      rt.lastError = err?.message || 'Failed to open peer WebSocket';
      this.emit('peers_updated', this.listPeers());
      this._scheduleReconnect(rt);
      return;
    }
    rt.ws = ws;

    ws.addEventListener('open', () => {
      if (rt.ws !== ws) return;
      rt.status = 'connected';
      rt.lastConnectedAt = Date.now();
      rt.lastError = '';
      rt.reconnectAttempts = 0;
      this.emit('peers_updated', this.listPeers());

      // Ping loop to keep connection fresh and measure LAN latency
      if (rt.pingTimer) clearInterval(rt.pingTimer);
      rt.pingTimer = setInterval(() => {
        if (rt.ws !== ws || ws.readyState !== 1) return;
        rt.pingSentAt = Date.now();
        try {
          ws.send(JSON.stringify(createEnvelope('client.ping', {}, `peer_ping_${++this._seq}`)));
        } catch {}
      }, 25_000);
      rt.pingTimer.unref?.();
    });

    ws.addEventListener('message', (evt) => {
      if (rt.ws !== ws) return;
      const env = parseEnvelope(typeof evt.data === 'string' ? evt.data : String(evt.data || ''));
      if (!env) return;
      this._handlePeerEnvelope(rt, env);
    });

    ws.addEventListener('error', () => {
      if (rt.ws !== ws) return;
      if (!rt.lastError) rt.lastError = `Не удалось связаться с ${rt.lanUrl}`;
    });

    ws.addEventListener('close', (evt) => {
      if (rt.ws !== ws) return;
      rt.ws = null;
      if (rt.pingTimer) {
        clearInterval(rt.pingTimer);
        rt.pingTimer = null;
      }
      const wasConnected = rt.status === 'connected';
      rt.status = 'disconnected';
      if (evt?.code === 4001) {
        rt.lastError = 'Доступ отозван на удалённой машине — привяжите заново';
      } else if (!rt.lastError) {
        rt.lastError = evt?.reason || `Отключено (${evt?.code || 1006})`;
      }
      for (const [, waiter] of rt.pendingRpc.entries()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`Peer ${rt.machineName} disconnected`));
      }
      rt.pendingRpc.clear();
      this.emit('peers_updated', this.listPeers());
      if (wasConnected) {
        this.emit('sessions_updated');
      }
      if (evt?.code !== 4001) {
        this._scheduleReconnect(rt);
      }
    });
  }

  _scheduleReconnect(rt) {
    if (!this._started || !this.autoReconnect || !rt.enabled) return;
    if (rt.reconnectTimer) return;
    rt.reconnectAttempts = Math.min(rt.reconnectAttempts + 1, 6);
    const delayMs = Math.min(15_000, 1200 * Math.pow(1.7, rt.reconnectAttempts - 1));
    rt.reconnectTimer = setTimeout(async () => {
      rt.reconnectTimer = null;
      if (!this._started || !rt.enabled || !this._peers.has(rt.peerId)) return;
      if (rt.reconnectAttempts >= 2) {
        // Attempt DHCP IP self-heal via LAN UDP discovery before retrying
        await this.discoverLan({ timeoutMs: 650 }).catch(() => {});
      }
      if (rt.status === 'disconnected') {
        this._connectPeer(rt);
      }
    }, delayMs);
    rt.reconnectTimer.unref?.();
  }

  _tagSessionSummary(rt, s) {
    if (!s || typeof s !== 'object') return null;
    // Strict anti-loop guard: never re-federate an already federated session
    if (s.isRemotePeer || parseFederatedId(s.id)) return null;
    return {
      ...s,
      id: makeFederatedId(rt.peerId, s.id),
      remoteId: s.id,
      hostId: rt.peerId,
      hostName: rt.machineName,
      isRemotePeer: true,
      ...(s.parentId ? { parentId: makeFederatedId(rt.peerId, s.parentId) } : {}),
    };
  }

  _tagApproval(rt, item) {
    if (!item || typeof item !== 'object') return null;
    if (item.isRemotePeer || parseFederatedId(item.id)) return null;
    return {
      ...item,
      id: makeFederatedId(rt.peerId, item.id),
      remoteId: item.id,
      conversationId: item.conversationId
        ? makeFederatedId(rt.peerId, item.conversationId)
        : '',
      hostId: rt.peerId,
      hostName: rt.machineName,
      isRemotePeer: true,
    };
  }

  _tagQuestion(rt, item) {
    if (!item || typeof item !== 'object') return null;
    if (item.isRemotePeer || parseFederatedId(item.id)) return null;
    return {
      ...item,
      id: makeFederatedId(rt.peerId, item.id),
      remoteId: item.id,
      conversationId: item.conversationId
        ? makeFederatedId(rt.peerId, item.conversationId)
        : '',
      hostId: rt.peerId,
      hostName: rt.machineName,
      isRemotePeer: true,
    };
  }

  _handlePeerEnvelope(rt, env) {
    const p = env.payload || {};

    // Resolve awaiting RPC first
    if (env.reqId && rt.pendingRpc.has(env.reqId)) {
      const waiter = rt.pendingRpc.get(env.reqId);
      if (waiter.expectedTypes.has(env.type)) {
        rt.pendingRpc.delete(env.reqId);
        clearTimeout(waiter.timer);
        waiter.resolve(env);
        return;
      }
    }

    switch (env.type) {
      case 'server.pong': {
        if (rt.pingSentAt) {
          rt.latencyMs = Math.max(1, Date.now() - rt.pingSentAt);
          rt.pingSentAt = 0;
        }
        break;
      }
      case 'server.hello':
      case 'host.snapshot': {
        if (p.machineName && p.machineName !== rt.machineName) {
          rt.machineName = String(p.machineName);
          this._savePeers();
        }
        if (Array.isArray(p.sessions)) {
          rt.sessions = p.sessions.filter((s) => !s?.isRemotePeer && !parseFederatedId(s?.id));
        }
        if (Array.isArray(p.workspaces)) rt.workspaces = p.workspaces;
        if (typeof p.activeWorkspace === 'string') rt.activeWorkspace = p.activeWorkspace;
        if (Array.isArray(p.availableModels)) rt.availableModels = p.availableModels;
        if (typeof p.defaultModel === 'string') rt.defaultModel = p.defaultModel;
        if (typeof p.resolvedDefaultModel === 'string') rt.resolvedDefaultModel = p.resolvedDefaultModel;
        if (typeof p.approvalMode === 'string') rt.approvalMode = p.approvalMode;
        if (p.sessionApprovalModes && typeof p.sessionApprovalModes === 'object') {
          rt.sessionApprovalModes = p.sessionApprovalModes;
        }
        if (Array.isArray(p.pendingApprovals)) {
          rt.pendingApprovals = p.pendingApprovals
            .filter((a) => !a?.isRemotePeer && !parseFederatedId(a?.id))
            .slice(-MAX_PEER_PENDING_ITEMS);
        }
        if (Array.isArray(p.pendingQuestions)) {
          rt.pendingQuestions = p.pendingQuestions
            .filter((q) => !q?.isRemotePeer && !parseFederatedId(q?.id))
            .slice(-MAX_PEER_PENDING_ITEMS);
        }
        if (Array.isArray(p.pendingChanges)) rt.pendingChanges = p.pendingChanges;
        if (Array.isArray(p.queuedMessages)) rt.queuedMessages = p.queuedMessages;
        if (Array.isArray(p.macAddresses)) rt.macAddresses = p.macAddresses;
        this.emit('peers_updated', this.listPeers());
        this.emit('sessions_updated');
        break;
      }
      case 'sessions.updated':
      case 'sessions.list.result': {
        if (Array.isArray(p.sessions)) {
          rt.sessions = p.sessions.filter((s) => !s?.isRemotePeer && !parseFederatedId(s?.id));
          this.emit('sessions_updated');
          this.emit('peers_updated', this.listPeers());
        }
        break;
      }
      case 'session.steps_delta': {
        if (!p.conversationId || parseFederatedId(p.conversationId)) break;
        const taggedSummary = p.summary ? this._tagSessionSummary(rt, p.summary) : undefined;
        this.emit(
          'peer_event',
          createEnvelope('session.steps_delta', {
            ...p,
            conversationId: makeFederatedId(rt.peerId, p.conversationId),
            ...(taggedSummary ? { summary: taggedSummary } : {}),
            hostId: rt.peerId,
            hostName: rt.machineName,
            isRemotePeer: true,
          }),
        );
        break;
      }
      case 'session.stream_chunk': {
        if (!p.conversationId || parseFederatedId(p.conversationId)) break;
        this.emit(
          'peer_event',
          createEnvelope('session.stream_chunk', {
            ...p,
            conversationId: makeFederatedId(rt.peerId, p.conversationId),
            hostId: rt.peerId,
            hostName: rt.machineName,
            isRemotePeer: true,
          }),
        );
        break;
      }
      case 'session.stopped': {
        if (p.conversationId && !parseFederatedId(p.conversationId)) {
          const conv =
            p.conversationId === '*' ? '*' : makeFederatedId(rt.peerId, p.conversationId);
          this.emit(
            'peer_event',
            createEnvelope('session.stopped', {
              ...p,
              conversationId: conv,
              hostId: rt.peerId,
              hostName: rt.machineName,
              isRemotePeer: true,
            }),
          );
        }
        break;
      }
      case 'approval.requested': {
        if (!p.id || p.isRemotePeer || parseFederatedId(p.id)) break;
        rt.pendingApprovals = rt.pendingApprovals.filter((a) => a.id !== p.id);
        rt.pendingApprovals.push(p);
        if (rt.pendingApprovals.length > MAX_PEER_PENDING_ITEMS) {
          rt.pendingApprovals.splice(0, rt.pendingApprovals.length - MAX_PEER_PENDING_ITEMS);
        }
        const tagged = this._tagApproval(rt, p);
        if (tagged) this.emit('peer_event', createEnvelope('approval.requested', tagged));
        this.emit('peers_updated', this.listPeers());
        break;
      }
      case 'approval.resolved': {
        if (!p.id || parseFederatedId(p.id)) break;
        rt.pendingApprovals = rt.pendingApprovals.filter((a) => a.id !== p.id);
        this.emit(
          'peer_event',
          createEnvelope('approval.resolved', {
            ...p,
            id: makeFederatedId(rt.peerId, p.id),
            hostId: rt.peerId,
            hostName: rt.machineName,
          }),
        );
        this.emit('peers_updated', this.listPeers());
        break;
      }
      case 'question.requested': {
        if (!p.id || p.isRemotePeer || parseFederatedId(p.id)) break;
        rt.pendingQuestions = rt.pendingQuestions.filter((q) => q.id !== p.id);
        rt.pendingQuestions.push(p);
        if (rt.pendingQuestions.length > MAX_PEER_PENDING_ITEMS) {
          rt.pendingQuestions.splice(0, rt.pendingQuestions.length - MAX_PEER_PENDING_ITEMS);
        }
        const tagged = this._tagQuestion(rt, p);
        if (tagged) this.emit('peer_event', createEnvelope('question.requested', tagged));
        this.emit('peers_updated', this.listPeers());
        break;
      }
      case 'question.resolved': {
        if (!p.id || parseFederatedId(p.id)) break;
        rt.pendingQuestions = rt.pendingQuestions.filter((q) => q.id !== p.id);
        this.emit(
          'peer_event',
          createEnvelope('question.resolved', {
            ...p,
            id: makeFederatedId(rt.peerId, p.id),
            hostId: rt.peerId,
            hostName: rt.machineName,
          }),
        );
        this.emit('peers_updated', this.listPeers());
        break;
      }
      case 'models.list.result': {
        if (Array.isArray(p.models)) rt.availableModels = p.models;
        if (typeof p.defaultModel === 'string') rt.defaultModel = p.defaultModel;
        this.emit('peers_updated', this.listPeers());
        break;
      }
      case 'workspace.selected':
      case 'workspaces.list.result': {
        if (Array.isArray(p.workspaces)) rt.workspaces = p.workspaces;
        if (typeof p.activeWorkspace === 'string') rt.activeWorkspace = p.activeWorkspace;
        this.emit('peers_updated', this.listPeers());
        break;
      }
      case 'settings.updated': {
        if (typeof p.approvalMode === 'string') rt.approvalMode = p.approvalMode;
        if (typeof p.defaultModel === 'string') rt.defaultModel = p.defaultModel;
        this.emit('peers_updated', this.listPeers());
        break;
      }
      case 'session.approval_mode.updated': {
        if (p.sessionApprovalModes && typeof p.sessionApprovalModes === 'object') {
          rt.sessionApprovalModes = p.sessionApprovalModes;
          this.emit('peers_updated', this.listPeers());
        }
        break;
      }
      default:
        break;
    }
  }

  listFederatedSessions() {
    const out = [];
    for (const rt of this._peers.values()) {
      if (rt.status !== 'connected') continue;
      for (const s of rt.sessions) {
        const tagged = this._tagSessionSummary(rt, s);
        if (tagged) out.push(tagged);
      }
    }
    return out;
  }

  listFederatedApprovals() {
    const out = [];
    for (const rt of this._peers.values()) {
      if (rt.status !== 'connected') continue;
      for (const a of rt.pendingApprovals) {
        const tagged = this._tagApproval(rt, a);
        if (tagged) out.push(tagged);
      }
    }
    return out;
  }

  listFederatedQuestions() {
    const out = [];
    for (const rt of this._peers.values()) {
      if (rt.status !== 'connected') continue;
      for (const q of rt.pendingQuestions) {
        const tagged = this._tagQuestion(rt, q);
        if (tagged) out.push(tagged);
      }
    }
    return out;
  }

  listFederatedSessionApprovalModes() {
    const merged = {};
    for (const rt of this._peers.values()) {
      if (rt.status !== 'connected') continue;
      for (const [convId, mode] of Object.entries(rt.sessionApprovalModes || {})) {
        merged[makeFederatedId(rt.peerId, convId)] = mode;
      }
    }
    return merged;
  }

  /**
   * Sends a raw ARP v1 RPC envelope to a connected LAN peer and awaits its reply.
   */
  callPeerRpc(peerId, type, payload = {}, timeoutMs = 20_000) {
    const rt = this._peers.get(String(peerId || '').trim());
    if (!rt) {
      return Promise.reject(new Error(`Unknown LAN peer: ${peerId}`));
    }
    if (!rt.ws || rt.ws.readyState !== 1) {
      return Promise.reject(new Error(`LAN peer "${rt.machineName}" is offline`));
    }
    const reqId = `fed_${Date.now()}_${++this._seq}`;
    const expectedTypes = getExpectedReplyTypes(type);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        rt.pendingRpc.delete(reqId);
        reject(new Error(`RPC ${type} to LAN peer "${rt.machineName}" timed out`));
      }, timeoutMs);
      timer.unref?.();

      rt.pendingRpc.set(reqId, { resolve, reject, timer, expectedTypes });
      try {
        rt.ws.send(JSON.stringify(createEnvelope(type, payload, reqId)));
      } catch (err) {
        clearTimeout(timer);
        rt.pendingRpc.delete(reqId);
        reject(err);
      }
    });
  }

  /**
   * Translates a federated RPC (`peer:<peerId>:...` or explicit `peerId`) into a clean peer RPC,
   * executes it over LAN WS, and translates all returned IDs back into federated space.
   */
  async proxyRpc(peerId, type, rawPayload = {}, timeoutMs = 20_000) {
    const rt = this._peers.get(String(peerId || '').trim());
    if (!rt) {
      return createEnvelope('error', { message: `Неизвестная LAN-машина: ${peerId}` });
    }

    const clean = { ...(rawPayload || {}) };
    delete clean.peerId;
    delete clean.hostId;
    if (typeof clean.conversationId === 'string') {
      const parsed = parseFederatedId(clean.conversationId);
      if (parsed && parsed.peerId === rt.peerId) {
        clean.conversationId = parsed.remoteId;
      }
    }
    if (typeof clean.id === 'string') {
      const parsed = parseFederatedId(clean.id);
      if (parsed && parsed.peerId === rt.peerId) {
        clean.id = parsed.remoteId;
      }
    }
    if (Array.isArray(clean.ids)) {
      clean.ids = clean.ids.map((item) => {
        const parsed = parseFederatedId(item);
        return parsed && parsed.peerId === rt.peerId ? parsed.remoteId : item;
      });
    }

    const reply = await this.callPeerRpc(rt.peerId, type, clean, timeoutMs);
    const rp = reply.payload && typeof reply.payload === 'object' ? { ...reply.payload } : {};

    if (reply.type === 'session.detail.result' && rp.detail) {
      const d = { ...rp.detail };
      if (d.summary) d.summary = this._tagSessionSummary(rt, d.summary) || d.summary;
      if (Array.isArray(d.subagents)) {
        d.subagents = d.subagents.map((s) => this._tagSessionSummary(rt, s)).filter(Boolean);
      }
      rp.detail = d;
    } else if (reply.type === 'session.subagents.result') {
      if (rp.conversationId) rp.conversationId = makeFederatedId(rt.peerId, rp.conversationId);
      if (Array.isArray(rp.subagents)) {
        rp.subagents = rp.subagents.map((s) => this._tagSessionSummary(rt, s)).filter(Boolean);
      }
    } else if (
      reply.type === 'chat.send.result' ||
      reply.type === 'chat.stop.result' ||
      reply.type === 'session.set_model.result'
    ) {
      if (rp.conversationId && rp.conversationId !== '*') {
        rp.conversationId = makeFederatedId(rt.peerId, rp.conversationId);
      }
    } else if (reply.type === 'session.set_approval_mode.result' && rp.sessionApprovalModes) {
      const mapped = {};
      for (const [k, v] of Object.entries(rp.sessionApprovalModes)) {
        mapped[makeFederatedId(rt.peerId, k)] = v;
      }
      rp.sessionApprovalModes = mapped;
    } else if (reply.type === 'sessions.list.result' && Array.isArray(rp.sessions)) {
      rp.sessions = rp.sessions.map((s) => this._tagSessionSummary(rt, s)).filter(Boolean);
    }

    return createEnvelope(reply.type, {
      ...rp,
      hostId: rt.peerId,
      hostName: rt.machineName,
      isRemotePeer: true,
    });
  }

  /**
   * Fetches binary image bytes directly from a LAN peer's `/api/mobile/image` endpoint.
   */
  async fetchPeerImage(peerId, { path: rawPath, conversationId = '' } = {}) {
    const rt = this._peers.get(String(peerId || '').trim());
    if (!rt) return { ok: false, status: 404, error: 'Unknown LAN peer' };

    const parsedConv = parseFederatedId(conversationId);
    const remoteConvId =
      parsedConv && parsedConv.peerId === rt.peerId ? parsedConv.remoteId : conversationId;

    const u = new URL('/api/mobile/image', rt.lanUrl);
    u.searchParams.set('path', String(rawPath || ''));
    if (remoteConvId) u.searchParams.set('conversationId', String(remoteConvId));

    try {
      const res = await this.fetchImpl(u.toString(), {
        headers: { Authorization: `Bearer ${rt.deviceToken}` },
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => null);
        return { ok: false, status: res.status, error: errJson?.error || `Peer image HTTP ${res.status}` };
      }
      const ab = await res.arrayBuffer();
      return {
        ok: true,
        status: 200,
        mimeType: res.headers.get('content-type') || 'image/png',
        buffer: Buffer.from(ab),
      };
    } catch (err) {
      return { ok: false, status: 502, error: `Peer image fetch failed: ${err.message}` };
    }
  }
}
