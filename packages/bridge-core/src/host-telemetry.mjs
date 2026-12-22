/**
 * Host System Telemetry, Wake-on-LAN UDP Magic Packet Sender,
 * and Antigravity Environment Inspector (MCP servers, plugins, skills).
 */
import { execFile } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let _batteryCache = { ts: 0, value: null };
let _prevCpuSnapshot = null;

function sampleCpuUsagePercent() {
  const cpus = os.cpus() || [];
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.irq + t.idle;
  }
  const prev = _prevCpuSnapshot;
  _prevCpuSnapshot = { idle, total };
  if (!prev || total <= prev.total) {
    const load1 = os.loadavg?.()[0] || 0;
    const count = Math.max(1, cpus.length);
    return Math.min(100, Math.round((load1 / count) * 100));
  }
  const dIdle = idle - prev.idle;
  const dTotal = total - prev.total;
  return dTotal > 0 ? Math.max(0, Math.min(100, Math.round((1 - dIdle / dTotal) * 100))) : 0;
}

export function collectNetworkInterfaces() {
  const ifaces = os.networkInterfaces();
  const out = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs || []) {
      if (addr.internal || addr.family !== 'IPv4') continue;
      out.push({
        name,
        address: addr.address,
        mac: addr.mac && addr.mac !== '00:00:00:00:00:00' ? addr.mac.toUpperCase() : '',
      });
    }
  }
  return out;
}

async function readBatteryStatus() {
  if (process.platform !== 'darwin') return null;
  const now = Date.now();
  if (_batteryCache.ts > 0 && now - _batteryCache.ts < 30_000) {
    return _batteryCache.value;
  }
  try {
    const { stdout } = await execFileAsync('pmset', ['-g', 'batt'], {
      timeout: 800,
      windowsHide: true,
    });
    const pctMatch = /(\d+)%/.exec(stdout);
    const powerSource = /'AC Power'/i.test(stdout)
      ? 'ac'
      : /'Battery Power'/i.test(stdout)
        ? 'battery'
        : 'unknown';
    const charging = /\bcharging\b/i.test(stdout) && !/\bnot charging\b/i.test(stdout);
    const val = pctMatch
      ? {
          percent: Number.parseInt(pctMatch[1], 10),
          powerSource,
          charging,
        }
      : null;
    _batteryCache = { ts: now, value: val };
    return val;
  } catch {
    _batteryCache = { ts: now, value: null };
    return null;
  }
}

export function collectMacAddresses(interfaces = collectNetworkInterfaces()) {
  return [...new Set(interfaces.map((i) => i.mac).filter(Boolean))];
}

export async function getHostTelemetry({ includeBattery = true } = {}) {
  const totalMemBytes = os.totalmem();
  const freeMemBytes = os.freemem();
  const usedMemBytes = Math.max(0, totalMemBytes - freeMemBytes);
  const cpus = os.cpus() || [];
  const interfaces = collectNetworkInterfaces();
  const macAddresses = collectMacAddresses(interfaces);
  const battery = includeBattery ? await readBatteryStatus() : null;

  return {
    ok: true,
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    uptimeSec: Math.round(os.uptime()),
    cpuCount: cpus.length,
    cpuModel: cpus[0]?.model || '',
    cpuPercent: sampleCpuUsagePercent(),
    loadAvg: (os.loadavg?.() || [0, 0, 0]).map((n) => Number(n.toFixed(2))),
    totalMemBytes,
    freeMemBytes,
    usedMemBytes,
    memPercent: totalMemBytes > 0 ? Math.round((usedMemBytes / totalMemBytes) * 100) : 0,
    interfaces,
    macAddresses,
    battery,
    capturedAtMs: Date.now(),
  };
}

export function buildWolMagicPacket(macAddress) {
  const cleanHex = String(macAddress || '').replace(/[^0-9a-fA-F]/g, '');
  if (cleanHex.length !== 12) {
    throw new Error('Invalid MAC address (expected 6 octets, e.g. AA:BB:CC:DD:EE:FF)');
  }
  const macBytes = Buffer.from(cleanHex, 'hex');
  const packet = Buffer.alloc(6 + 16 * 6);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i += 1) {
    macBytes.copy(packet, 6 + i * 6);
  }
  return { packet, normalizedMac: cleanHex.match(/.{2}/g).join(':').toUpperCase() };
}

export function sendWakeOnLan(macAddress, broadcastIp = '255.255.255.255', port = 9) {
  const { packet, normalizedMac } = buildWolMagicPacket(macAddress);
  const targetIp = String(broadcastIp || '255.255.255.255').trim() || '255.255.255.255';
  const targetPort = Number(port) > 0 && Number(port) <= 65535 ? Number(port) : 9;

  return new Promise((resolve, reject) => {
    const sock = createSocket('udp4');
    sock.once('error', (err) => {
      try {
        sock.close();
      } catch {}
      reject(err);
    });
    sock.bind(0, () => {
      try {
        sock.setBroadcast(true);
        sock.send(packet, 0, packet.length, targetPort, targetIp, (err) => {
          try {
            sock.close();
          } catch {}
          if (err) return reject(err);
          resolve({ ok: true, mac: normalizedMac, broadcastIp: targetIp, port: targetPort });
        });
      } catch (err) {
        try {
          sock.close();
        } catch {}
        reject(err);
      }
    });
  });
}

function parseSkillFrontmatter(skillMdPath) {
  try {
    const raw = readFileSync(skillMdPath, 'utf-8').slice(0, 2048);
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
    if (!fmMatch) return {};
    const body = fmMatch[1];
    const nameMatch = /^name:\s*(.+)$/m.exec(body);
    const descMatch = /^description:\s*(.+)$/m.exec(body);
    return {
      name: nameMatch ? nameMatch[1].trim().replace(/^['"]|['"]$/g, '') : '',
      description: descMatch ? descMatch[1].trim().replace(/^['"]|['"]$/g, '').slice(0, 220) : '',
    };
  } catch {
    return {};
  }
}

function scanSkillsDir(dir, sourceLabel) {
  if (!dir || !existsSync(dir)) return [];
  const out = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith('.')) continue;
      const skillMd = join(dir, entry.name, 'SKILL.md');
      if (!existsSync(skillMd)) continue;
      const meta = parseSkillFrontmatter(skillMd);
      out.push({
        id: entry.name,
        name: meta.name || entry.name,
        description: meta.description || '',
        source: sourceLabel,
        path: skillMd,
      });
    }
  } catch {}
  return out;
}

export function inspectAgentEnvironment({ geminiDir = '', workspacePath = '' } = {}) {
  const home = os.homedir();
  const baseGemini = geminiDir || join(home, '.gemini');
  const configDir = join(baseGemini, 'config');

  // 1. MCP Servers (sanitize env values — expose keys/metadata only, NEVER secret values)
  const mcpServers = [];
  const mcpCandidates = [
    join(configDir, 'mcp_config.json'),
    join(baseGemini, 'antigravity', 'mcp_config.json'),
  ];
  const seenMcp = new Set();
  for (const cfgPath of mcpCandidates) {
    if (!existsSync(cfgPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf-8'));
      const servers = parsed?.mcpServers || {};
      for (const [name, def] of Object.entries(servers)) {
        if (seenMcp.has(name) || !def || typeof def !== 'object') continue;
        seenMcp.add(name);
        mcpServers.push({
          name,
          command: String(def.command || def.url || ''),
          argsCount: Array.isArray(def.args) ? def.args.length : 0,
          disabled: Boolean(def.disabled),
          envKeys: def.env && typeof def.env === 'object' ? Object.keys(def.env) : [],
          transport: def.url ? 'http' : 'stdio',
        });
      }
    } catch {}
  }

  // 2. Installed Plugins
  const plugins = [];
  const pluginDir = join(configDir, 'plugins');
  if (existsSync(pluginDir)) {
    try {
      for (const entry of readdirSync(pluginDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const full = join(pluginDir, entry.name);
        let version = '';
        let description = '';
        for (const metaRel of ['.claude-plugin/plugin.json', 'plugin.json', 'package.json']) {
          const mf = join(full, metaRel);
          if (!existsSync(mf)) continue;
          try {
            const j = JSON.parse(readFileSync(mf, 'utf-8'));
            version = version || String(j.version || '');
            description = description || String(j.description || '').slice(0, 180);
          } catch {}
        }
        const subSkills = scanSkillsDir(join(full, 'skills'), `plugin:${entry.name}`);
        plugins.push({
          id: entry.name,
          name: entry.name,
          version,
          description,
          skillsCount: subSkills.length,
        });
        // Also fold plugin skills into unified skills list below
        plugins[plugins.length - 1]._skills = subSkills;
      }
    } catch {}
  }

  // 3. Skills across user config, builtin, plugins, and current workspace
  const skills = [
    ...scanSkillsDir(join(configDir, 'skills'), 'user'),
    ...scanSkillsDir(join(baseGemini, 'antigravity', 'builtin', 'skills'), 'builtin'),
    ...(workspacePath
      ? scanSkillsDir(join(workspacePath, '.gemini', 'skills'), `workspace:${basename(workspacePath)}`)
      : []),
  ];
  for (const pl of plugins) {
    if (Array.isArray(pl._skills)) {
      skills.push(...pl._skills);
      delete pl._skills;
    }
  }

  // 4. Rules
  const rules = [];
  const rulesDir = join(configDir, 'rules');
  if (existsSync(rulesDir)) {
    try {
      for (const entry of readdirSync(rulesDir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        const full = join(rulesDir, entry.name);
        const st = statSync(full);
        rules.push({ name: entry.name, sizeBytes: st.size, path: full });
      }
    } catch {}
  }
  const geminiMd = join(configDir, 'GEMINI.md');
  if (existsSync(geminiMd)) {
    try {
      rules.unshift({ name: 'GEMINI.md', sizeBytes: statSync(geminiMd).size, path: geminiMd });
    } catch {}
  }

  return {
    ok: true,
    mcpServers,
    plugins,
    skills: skills.sort((a, b) => a.name.localeCompare(b.name)),
    rules,
  };
}
