#!/usr/bin/env node
/**
 * Cross-platform installer for the unified Antigravity Remote Control Bridge daemon.
 * Supports macOS (launchd LaunchAgent), Linux (systemd --user), and Windows (Task Scheduler).
 *
 * Flags:
 *   --dry-run              Print generated config and actions without modifying the system
 *   --uninstall            Stop and remove the installed daemon service
 *   --port <n>             Explicit Bridge listen port
 *   --workspace <dir>      Default workspace path
 *   --allow-remote-update  Set AGY_ALLOW_REMOTE_UPDATE=1 in daemon environment
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAC_LABEL = 'com.antigravity.remote-bridge';
const LEGACY_MAC_LABELS = ['dev.antigravity.remote-bridge'];
const LINUX_UNIT = 'antigravity-remote-bridge.service';
const WIN_TASK = 'AntigravityRemoteBridge';

function xmlEscape(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function systemdQuote(arg) {
  const s = String(arg ?? '');
  if (/^[A-Za-z0-9_./:=+-]+$/.test(s)) return s;
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function detectRepoDir(candidateRoot) {
  try {
    if (!existsSync(join(candidateRoot, '.git'))) return '';
    const pkgPath = join(candidateRoot, 'package.json');
    if (!existsSync(pkgPath)) return '';
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
    if (pkg?.name === 'antigravity-remote-monorepo') {
      return resolve(candidateRoot);
    }
  } catch {}
  return '';
}

function buildDaemonArgs({
  daemonScript,
  logFile = '',
  bundlePath = '',
  port,
  workspace = '',
}) {
  const args = [daemonScript];
  if (logFile) args.push('--log-file', logFile);
  if (bundlePath) args.push('--bundle', bundlePath);
  if (port !== undefined && port !== null && String(port) !== '') {
    args.push('--port', String(port));
  }
  if (workspace) args.push('--workspace', workspace);
  return args;
}

export function renderMacLaunchAgentPlist({
  nodeBin,
  daemonScript,
  stateDir,
  bundlePath = '',
  port,
  workspace = '',
  repoDir = '',
  allowRemoteUpdate = false,
}) {
  const logFile = join(stateDir, 'bridge-daemon.log');
  const stderrLog = join(stateDir, 'launchd-stderr.log');
  const programArgs = [
    nodeBin,
    ...buildDaemonArgs({ daemonScript, logFile, bundlePath, port, workspace }),
  ];
  const geminiBin = join(homedir(), '.gemini', 'bin');
  const envEntries = {
    PATH: `${geminiBin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
  };
  if (repoDir) envEntries.AGY_BRIDGE_REPO_DIR = repoDir;
  if (allowRemoteUpdate) envEntries.AGY_ALLOW_REMOTE_UPDATE = '1';

  const argsXml = programArgs
    .map((a) => `      <string>${xmlEscape(a)}</string>`)
    .join('\n');
  const envXml = Object.entries(envEntries)
    .map(([k, v]) => `      <key>${xmlEscape(k)}</key>\n      <string>${xmlEscape(v)}</string>`)
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${MAC_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
${argsXml}
    </array>
    <key>WorkingDirectory</key>
    <string>${xmlEscape(stateDir)}</string>
    <key>EnvironmentVariables</key>
    <dict>
${envXml}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>3</integer>
    <key>StandardOutPath</key>
    <string>/dev/null</string>
    <key>StandardErrorPath</key>
    <string>${xmlEscape(stderrLog)}</string>
  </dict>
</plist>
`;
}

export function renderLinuxSystemdUnit({
  nodeBin,
  daemonScript,
  stateDir,
  bundlePath = '',
  port,
  workspace = '',
  repoDir = '',
  allowRemoteUpdate = false,
}) {
  // Intentionally omit --log-file so systemd journal captures stdout/stderr directly
  const execParts = [
    nodeBin,
    ...buildDaemonArgs({ daemonScript, logFile: '', bundlePath, port, workspace }),
  ];
  const home = homedir();
  const linuxPath = `${join(home, '.gemini', 'bin')}:${join(home, '.local', 'bin')}:/usr/local/bin:/usr/bin:/bin`;
  const envLines = [
    `Environment=${systemdQuote(`PATH=${linuxPath}`)}`,
  ];
  if (repoDir) envLines.push(`Environment=${systemdQuote(`AGY_BRIDGE_REPO_DIR=${repoDir}`)}`);
  if (allowRemoteUpdate) envLines.push('Environment=AGY_ALLOW_REMOTE_UPDATE=1');

  return `[Unit]
Description=Antigravity Remote Control Bridge Daemon
After=network.target

[Service]
Type=simple
WorkingDirectory=${systemdQuote(stateDir)}
ExecStart=${execParts.map(systemdQuote).join(' ')}
Restart=always
RestartSec=3
StandardOutput=journal
StandardError=journal
${envLines.join('\n')}${envLines.length ? '\n' : ''}
[Install]
WantedBy=default.target
`;
}

export function renderWindowsLauncherCmd({
  nodeBin,
  daemonScript,
  stateDir,
  bundlePath = '',
  port,
  workspace = '',
  repoDir = '',
  allowRemoteUpdate = false,
}) {
  const logFile = join(stateDir, 'bridge-daemon.log');
  const args = buildDaemonArgs({ daemonScript, logFile, bundlePath, port, workspace });
  const lines = ['@echo off', 'setlocal'];
  if (repoDir) lines.push(`set "AGY_BRIDGE_REPO_DIR=${repoDir}"`);
  if (allowRemoteUpdate) lines.push('set "AGY_ALLOW_REMOTE_UPDATE=1"');
  lines.push(':loop');
  lines.push(`"${nodeBin}" ${args.map((a) => (a.startsWith('--') ? a : `"${a}"`)).join(' ')}`);
  lines.push('if %ERRORLEVEL% EQU 75 goto loop');
  lines.push('exit /b %ERRORLEVEL%');
  return `${lines.join('\r\n')}\r\n`;
}

export function parseInstallerArgs(argv = []) {
  const out = {
    dryRun: false,
    uninstall: false,
    allowRemoteUpdate: false,
    port: undefined,
    workspace: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--uninstall') out.uninstall = true;
    else if (arg === '--allow-remote-update') out.allowRemoteUpdate = true;
    else if (arg === '--port' && argv[i + 1]) {
      const p = Number(argv[++i]);
      if (Number.isInteger(p) && p > 0 && p <= 65535) out.port = p;
    } else if (arg.startsWith('--port=')) {
      const p = Number(arg.slice('--port='.length));
      if (Number.isInteger(p) && p > 0 && p <= 65535) out.port = p;
    } else if (arg === '--workspace' && argv[i + 1]) {
      out.workspace = String(argv[++i]);
    } else if (arg.startsWith('--workspace=')) {
      out.workspace = arg.slice('--workspace='.length);
    }
  }
  return out;
}

function main() {
  const opts = parseInstallerArgs(process.argv.slice(2));
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, '..');
  const repoDir = detectRepoDir(repoRoot);
  const stateDir = join(homedir(), '.gemini', 'antigravity-remote');
  const srcDaemon = join(repoRoot, 'packages', 'bridge-core', 'bin', 'bridge-daemon.mjs');
  const installedDaemon = join(stateDir, 'bridge-daemon.mjs');
  const bundleCandidates = [
    join(
      homedir(),
      '.gemini',
      'config',
      'plugins',
      'antigravity-remote',
      'sidecars',
      'control-pane',
      'bridge-bundle.mjs',
    ),
    join(repoRoot, 'apps', 'agy-plugin', 'sidecars', 'control-pane', 'bridge-bundle.mjs'),
    join(repoRoot, 'packages', 'bridge-core', 'src', 'index.mjs'),
  ];
  const bundlePath = bundleCandidates.find((cand) => existsSync(cand)) || '';

  const resolveStableNodeBin = () => {
    if (process.platform === 'darwin' && process.execPath.includes('/Cellar/node/')) {
      for (const stable of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
        if (existsSync(stable)) return stable;
      }
    }
    return process.execPath;
  };

  const renderOpts = {
    nodeBin: resolveStableNodeBin(),
    daemonScript: installedDaemon,
    stateDir,
    bundlePath,
    port: opts.port,
    workspace: opts.workspace,
    repoDir,
    allowRemoteUpdate: opts.allowRemoteUpdate,
  };

  if (process.platform === 'darwin') {
    const launchAgentsDir = join(homedir(), 'Library', 'LaunchAgents');
    const plistPath = join(launchAgentsDir, `${MAC_LABEL}.plist`);
    const uid = typeof process.getuid === 'function' ? process.getuid() : '';
    const domainTarget = `gui/${uid}`;
    const retireLegacyAgents = () => {
      for (const legacyLabel of LEGACY_MAC_LABELS) {
        const legacyPlist = join(launchAgentsDir, `${legacyLabel}.plist`);
        try {
          execFileSync('launchctl', ['bootout', `${domainTarget}/${legacyLabel}`], {
            stdio: 'ignore',
          });
        } catch {}
        try {
          if (existsSync(legacyPlist)) {
            unlinkSync(legacyPlist);
            console.log(`[install-daemon] Retired legacy LaunchAgent: ${legacyPlist}`);
          }
        } catch {}
      }
    };
    if (opts.uninstall) {
      if (opts.dryRun) {
        console.log(`[dry-run] Would unload and remove ${plistPath}`);
        return;
      }
      retireLegacyAgents();
      try {
        execFileSync('launchctl', ['bootout', `${domainTarget}/${MAC_LABEL}`], { stdio: 'ignore' });
      } catch {}
      try {
        if (existsSync(plistPath)) unlinkSync(plistPath);
      } catch {}
      console.log(`[install-daemon] Removed macOS LaunchAgent: ${plistPath}`);
      return;
    }
    const plistContent = renderMacLaunchAgentPlist(renderOpts);
    if (opts.dryRun) {
      console.log(`[dry-run] Target daemon: ${installedDaemon}`);
      console.log(`[dry-run] Target plist : ${plistPath}`);
      console.log(plistContent);
      return;
    }
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(launchAgentsDir, { recursive: true });
    copyFileSync(srcDaemon, installedDaemon);
    chmodSync(installedDaemon, 0o755);
    writeFileSync(plistPath, plistContent, 'utf-8');
    retireLegacyAgents();
    try {
      execFileSync('launchctl', ['bootout', `${domainTarget}/${MAC_LABEL}`], { stdio: 'ignore' });
    } catch {}
    execFileSync('launchctl', ['bootstrap', domainTarget, plistPath], { stdio: 'inherit' });
    execFileSync('launchctl', ['kickstart', '-k', `${domainTarget}/${MAC_LABEL}`], {
      stdio: 'inherit',
    });
    console.log(`[install-daemon] Installed & started macOS LaunchAgent: ${plistPath}`);
    return;
  }

  if (process.platform === 'linux') {
    const unitPath = join(homedir(), '.config', 'systemd', 'user', LINUX_UNIT);
    if (opts.uninstall) {
      if (opts.dryRun) {
        console.log(`[dry-run] Would disable and remove ${unitPath}`);
        return;
      }
      try {
        execFileSync('systemctl', ['--user', 'disable', '--now', LINUX_UNIT], { stdio: 'ignore' });
      } catch {}
      try {
        if (existsSync(unitPath)) unlinkSync(unitPath);
      } catch {}
      try {
        execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
      } catch {}
      console.log(`[install-daemon] Removed systemd user unit: ${unitPath}`);
      return;
    }
    const unitContent = renderLinuxSystemdUnit(renderOpts);
    if (opts.dryRun) {
      console.log(`[dry-run] Target daemon: ${installedDaemon}`);
      console.log(`[dry-run] Target unit  : ${unitPath}`);
      console.log(unitContent);
      return;
    }
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(dirname(unitPath), { recursive: true });
    copyFileSync(srcDaemon, installedDaemon);
    chmodSync(installedDaemon, 0o755);
    writeFileSync(unitPath, unitContent, 'utf-8');
    execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
    execFileSync('systemctl', ['--user', 'enable', LINUX_UNIT], { stdio: 'inherit' });
    execFileSync('systemctl', ['--user', 'restart', LINUX_UNIT], { stdio: 'inherit' });
    console.log(`[install-daemon] Installed & started systemd user unit: ${unitPath}`);
    return;
  }

  if (process.platform === 'win32') {
    const cmdPath = join(stateDir, 'start-bridge.cmd');
    if (opts.uninstall) {
      if (opts.dryRun) {
        console.log(`[dry-run] Would delete scheduled task ${WIN_TASK} and ${cmdPath}`);
        return;
      }
      try {
        execFileSync('schtasks', ['/End', '/TN', WIN_TASK], { stdio: 'ignore' });
      } catch {}
      try {
        execFileSync('schtasks', ['/Delete', '/F', '/TN', WIN_TASK], { stdio: 'ignore' });
      } catch {}
      try {
        if (existsSync(cmdPath)) unlinkSync(cmdPath);
      } catch {}
      console.log(`[install-daemon] Removed Windows scheduled task: ${WIN_TASK}`);
      return;
    }
    const cmdContent = renderWindowsLauncherCmd(renderOpts);
    if (opts.dryRun) {
      console.log(`[dry-run] Target daemon  : ${installedDaemon}`);
      console.log(`[dry-run] Target launcher: ${cmdPath}`);
      console.log(cmdContent);
      return;
    }
    mkdirSync(stateDir, { recursive: true });
    copyFileSync(srcDaemon, installedDaemon);
    writeFileSync(cmdPath, cmdContent, 'utf-8');
    execFileSync(
      'schtasks',
      ['/Create', '/F', '/SC', 'ONLOGON', '/TN', WIN_TASK, '/TR', `"${cmdPath}"`],
      { stdio: 'inherit' },
    );
    execFileSync('schtasks', ['/Run', '/TN', WIN_TASK], { stdio: 'inherit' });
    console.log(`[install-daemon] Installed & started Windows task: ${WIN_TASK}`);
    return;
  }

  throw new Error(`Unsupported platform: ${process.platform}`);
}

const isDirectRun =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main();
}
