/**
 * LAN Peer Federation ID helpers & UDP LAN Scanner (`discoverLanBridges`).
 */
import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { DEFAULT_BRIDGE_PORT } from '@agy-remote/protocol';
import {
  DEFAULT_DISCOVERY_UDP_PORT,
  DISCOVERY_PROBE_MAGIC,
} from './lan-discovery-beacon.mjs';

export const FEDERATED_ID_PREFIX = 'peer:';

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

export function normalizePeerLanUrl(rawUrl) {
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

export function computeLanBroadcastTargets() {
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
