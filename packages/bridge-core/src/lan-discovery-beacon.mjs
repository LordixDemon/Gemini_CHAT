/**
 * Local Wi-Fi Discovery Beacon (`LanDiscoveryBeacon`):
 * 1. Responds to UDP LAN discovery probes (`AGY_REMOTE_DISCOVER_V1`) on port 7445 so phones
 *    automatically find the Mac (and heal DHCP IP changes) without re-scanning QR codes.
 * 2. Advertises `_agy-remote._tcp` via macOS native Bonjour (`/usr/bin/dns-sd -R`) when available.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const DEFAULT_DISCOVERY_UDP_PORT = 7445;
export const DISCOVERY_PROBE_MAGIC = 'AGY_REMOTE_DISCOVER_V1';

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function terminateStaleMdnsPid(pid, exactMachineRe) {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const escalateTimer = setTimeout(() => {
    try {
      if (!isPidAlive(pid)) return;
      const cmd = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], {
        encoding: 'utf-8',
        timeout: 1000,
      }).trim();
      if (cmd.includes('/usr/bin/dns-sd') && cmd.includes('_agy-remote._tcp') && exactMachineRe.test(cmd)) {
        process.kill(pid, 'SIGKILL');
      }
    } catch {}
  }, 150);
  escalateTimer.unref?.();
}

export class LanDiscoveryBeacon {
  /**
   * @param {{
   *   udpPort?: number,
   *   enableMdns?: boolean,
   *   stateDir?: string,
   *   getInfo: () => { machineId: string, machineName: string, port: number, lanIp: string }
   * }} opts
   */
  constructor(opts) {
    this.udpPort = opts.udpPort ?? DEFAULT_DISCOVERY_UDP_PORT;
    this.enableMdns = opts.enableMdns ?? process.platform === 'darwin';
    this.stateDir = opts.stateDir || '';
    this.pidFile = this.stateDir ? join(this.stateDir, 'mdns-dns-sd.pid') : '';
    this.getInfo = opts.getInfo;
    this.udpSocket = null;
    this._bindingUdpSocket = null;
    this.boundUdpPort = 0;
    this.mdnsProc = null;
    this._exitHookAttached = false;
    this._onProcessExit = () => {
      if (this.mdnsProc) {
        try {
          this.mdnsProc.kill('SIGTERM');
        } catch {}
        this.mdnsProc = null;
      }
      this._removePidFile();
    };
  }

  _attachExitHook() {
    if (this._exitHookAttached) return;
    this._exitHookAttached = true;
    process.on('exit', this._onProcessExit);
  }

  _detachExitHook() {
    if (!this._exitHookAttached) return;
    this._exitHookAttached = false;
    process.off('exit', this._onProcessExit);
  }

  _removePidFile() {
    if (!this.pidFile) return;
    try {
      if (existsSync(this.pidFile)) {
        unlinkSync(this.pidFile);
      }
    } catch {}
  }

  _reapStaleMdnsProcesses(machineId) {
    if (process.platform !== 'darwin') return;
    const cleanMachineId = typeof machineId === 'string' ? machineId.trim() : '';
    if (!cleanMachineId) return;
    const exactMachineRe = new RegExp(`(?:^|\\s)machineId=${escapeRegExp(cleanMachineId)}(?:\\s|$)`);
    const reaped = new Set();

    try {
      if (this.pidFile && existsSync(this.pidFile)) {
        try {
          const data = JSON.parse(readFileSync(this.pidFile, 'utf-8'));
          const pid = Number(data?.pid);
          if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
            const cmd = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], {
              encoding: 'utf-8',
              timeout: 1000,
            }).trim();
            if (
              cmd.includes('/usr/bin/dns-sd') &&
              cmd.includes('_agy-remote._tcp') &&
              exactMachineRe.test(cmd)
            ) {
              terminateStaleMdnsPid(pid, exactMachineRe);
              reaped.add(pid);
            }
          }
        } catch {}
        this._removePidFile();
      }

      const table = execFileSync('/bin/ps', ['-Ao', 'pid=,ppid=,command='], {
        encoding: 'utf-8',
        timeout: 1500,
      });
      for (const line of table.split(/\r?\n/)) {
        const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (!m) continue;
        const pid = Number(m[1]);
        const ppid = Number(m[2]);
        const cmd = m[3];
        if (
          Number.isInteger(pid) &&
          pid > 1 &&
          pid !== process.pid &&
          ppid === 1 &&
          !reaped.has(pid) &&
          cmd.includes('/usr/bin/dns-sd') &&
          cmd.includes('_agy-remote._tcp') &&
          exactMachineRe.test(cmd)
        ) {
          terminateStaleMdnsPid(pid, exactMachineRe);
        }
      }
    } catch {}
  }

  async start() {
    if (this.udpPort !== false && this.udpPort >= 0) {
      await this._startUdpResponder();
    }
    if (this.enableMdns) {
      this._startMdnsBonjour();
    }
  }

  getMdnsPid() {
    return this.mdnsProc && this.mdnsProc.exitCode === null && this.mdnsProc.signalCode === null
      ? (this.mdnsProc.pid ?? null)
      : null;
  }

  async stop() {
    this._detachExitHook();
    if (this._bindingUdpSocket && this._bindingUdpSocket !== this.udpSocket) {
      try {
        this._bindingUdpSocket.close();
      } catch {}
    }
    this._bindingUdpSocket = null;
    if (this.udpSocket) {
      try {
        this.udpSocket.close();
      } catch {}
      this.udpSocket = null;
      this.boundUdpPort = 0;
    }
    this._removePidFile();
    const proc = this.mdnsProc;
    this.mdnsProc = null;
    if (proc) {
      await new Promise((resolve) => {
        let done = false;
        let killTimer = null;
        const finish = () => {
          if (done) return;
          done = true;
          if (killTimer) {
            clearTimeout(killTimer);
            killTimer = null;
          }
          proc.off?.('exit', finish);
          proc.off?.('close', finish);
          resolve();
        };
        if (proc.exitCode !== null || proc.signalCode !== null || proc.killed) {
          finish();
          return;
        }
        proc.once?.('exit', finish);
        proc.once?.('close', finish);
        killTimer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {}
          finish();
        }, 300);
        killTimer.unref?.();
        try {
          proc.kill('SIGTERM');
        } catch {
          finish();
        }
      });
    }
  }

  _startUdpResponder() {
    if (this._bindingUdpSocket && this._bindingUdpSocket !== this.udpSocket) {
      try {
        this._bindingUdpSocket.close();
      } catch {}
    }
    this._bindingUdpSocket = null;
    if (this.udpSocket) {
      try {
        this.udpSocket.close();
      } catch {}
      this.udpSocket = null;
      this.boundUdpPort = 0;
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      try {
        const sock = createSocket({ type: 'udp4', reuseAddr: true });
        this._bindingUdpSocket = sock;
        sock.once('close', finish);
        sock.on('error', () => {
          if (this._bindingUdpSocket === sock) {
            this._bindingUdpSocket = null;
          }
          try {
            sock.close();
          } catch {}
          if (this.udpSocket === sock) {
            this.udpSocket = null;
            this.boundUdpPort = 0;
          }
          finish();
        });

        sock.on('message', (msg, rinfo) => {
          const text = msg.toString('utf-8').trim();
          if (!text.startsWith(DISCOVERY_PROBE_MAGIC)) return;
          const info = this.getInfo();
          if (!info?.port) return;
          const payload = JSON.stringify({
            v: 'arp.v1',
            type: 'bridge.beacon',
            machineId: info.machineId,
            machineName: info.machineName,
            port: info.port,
            lanIp: info.lanIp,
            lanUrl: `http://${info.lanIp}:${info.port}`,
            ts: Date.now(),
          });
          try {
            sock.send(Buffer.from(payload, 'utf-8'), rinfo.port, rinfo.address);
          } catch {}
        });

        sock.bind(this.udpPort, '0.0.0.0', () => {
          const isStale = this._bindingUdpSocket !== sock;
          if (this._bindingUdpSocket === sock) {
            this._bindingUdpSocket = null;
          }
          if (isStale || settled) {
            try {
              sock.close();
            } catch {}
            finish();
            return;
          }
          this.udpSocket = sock;
          const addr = sock.address();
          this.boundUdpPort = typeof addr === 'object' && addr ? addr.port : this.udpPort;
          sock.unref?.();
          finish();
        });
      } catch {
        finish();
      }
    });
  }

  _startMdnsBonjour() {
    const info = this.getInfo();
    if (!info?.port || info.port <= 0) return;
    const dnsSdBin = '/usr/bin/dns-sd';
    if (!existsSync(dnsSdBin)) return;

    if (this.mdnsProc) {
      const oldProc = this.mdnsProc;
      this.mdnsProc = null;
      this._detachExitHook();
      try {
        oldProc.removeAllListeners?.('exit');
        oldProc.removeAllListeners?.('close');
        oldProc.kill('SIGTERM');
      } catch {}
    }

    this._reapStaleMdnsProcesses(info.machineId);

    try {
      const cleanName = String(info.machineName || 'Antigravity-Mac')
        .replace(/\.local$/i, '')
        .slice(0, 48);
      const proc = spawn(
        dnsSdBin,
        [
          '-R',
          cleanName,
          '_agy-remote._tcp',
          'local',
          String(info.port),
          `machineId=${info.machineId}`,
          `lanIp=${info.lanIp}`,
          'v=1.2',
        ],
        { stdio: 'ignore', windowsHide: true },
      );
      this.mdnsProc = proc;
      this._attachExitHook();
      if (this.pidFile && proc.pid) {
        try {
          mkdirSync(dirname(this.pidFile), { recursive: true });
          writeFileSync(
            this.pidFile,
            JSON.stringify({ pid: proc.pid, machineId: info.machineId, port: info.port }),
            { mode: 0o600 },
          );
        } catch {}
      }
      const onDone = () => {
        if (this.mdnsProc === proc) {
          this.mdnsProc = null;
          this._detachExitHook();
          this._removePidFile();
        }
      };
      proc.on('error', onDone);
      proc.on('exit', onDone);
      proc.on('close', onDone);
      proc.unref?.();
    } catch {}
  }
}
