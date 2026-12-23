#!/usr/bin/env node
/**
 * Unified Antigravity Remote Control background daemon (`bridge-daemon.mjs`).
 * Self-contained so it can be copied directly to `~/.gemini/antigravity-remote/bridge-daemon.mjs`
 * and supervised by launchd (macOS), systemd --user (Linux), or Task Scheduler (Windows).
 *
 * CLI flags:
 *   --log-file <path>   Redirect console.* exclusively to a size-rotated log file (5 MiB x 3)
 *   --bundle <path>     Path to bundled `bridge-bundle.mjs` (watches mtimeMs -> exit 75)
 *   --port <n>          Override Bridge listen port
 *   --workspace <path>  Default workspace path
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { format } from 'node:util';

export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_LOG_MAX_BACKUPS = 2;
export const BUNDLE_UPDATE_EXIT_CODE = 75;

/**
 * Rotates `logFilePath` -> `.1` -> ... -> `.${maxBackups}` (dropping older `.${maxBackups}`)
 * when `force` is true or file size >= `maxBytes`.
 */
export function rotateLogFiles(
  logFilePath,
  maxBytes = DEFAULT_LOG_MAX_BYTES,
  maxBackups = DEFAULT_LOG_MAX_BACKUPS,
  { force = false } = {},
) {
  if (!logFilePath || !existsSync(logFilePath)) return false;
  let size = 0;
  try {
    size = statSync(logFilePath).size;
  } catch {
    return false;
  }
  if (!force && size < maxBytes) return false;

  const backups = Math.max(0, Math.floor(maxBackups));
  if (backups === 0) {
    try {
      unlinkSync(logFilePath);
    } catch {
      return false;
    }
    return true;
  }

  const oldest = `${logFilePath}.${backups}`;
  try {
    if (existsSync(oldest)) unlinkSync(oldest);
  } catch {}
  for (let i = backups - 1; i >= 1; i -= 1) {
    const src = `${logFilePath}.${i}`;
    const dst = `${logFilePath}.${i + 1}`;
    try {
      if (existsSync(src)) renameSync(src, dst);
    } catch {}
  }
  try {
    renameSync(logFilePath, `${logFilePath}.1`);
  } catch {
    return false;
  }
  return true;
}

/**
 * Creates a synchronous size-rotating file logger with ISO timestamps.
 * Calling `installConsole()` redirects `console.log`/`warn`/`error` exclusively to the file
 * (no duplication to stdout/stderr).
 */
export function createRotatingFileLogger({
  logFilePath,
  maxBytes = DEFAULT_LOG_MAX_BYTES,
  maxBackups = DEFAULT_LOG_MAX_BACKUPS,
} = {}) {
  const target = resolve(String(logFilePath || ''));
  mkdirSync(dirname(target), { recursive: true });

  let fd = null;
  let currentSize = 0;
  let closed = false;

  const openTarget = () => {
    fd = openSync(target, 'a', 0o600);
    try {
      currentSize = statSync(target).size;
    } catch {
      currentSize = 0;
    }
  };

  openTarget();

  const write = (level, ...args) => {
    if (closed) return;
    const line = `[${new Date().toISOString()}] [${level}] ${format(...args)}\n`;
    const buf = Buffer.from(line, 'utf-8');
    try {
      if (currentSize >= maxBytes || (currentSize > 0 && currentSize + buf.length > maxBytes)) {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {}
          fd = null;
        }
        rotateLogFiles(target, maxBytes, maxBackups, { force: true });
        currentSize = 0;
        openTarget();
      }
      if (fd !== null) {
        writeSync(fd, buf);
        currentSize += buf.length;
      }
    } catch {}
  };

  const installConsole = () => {
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    console.log = (...args) => write('INFO', ...args);
    console.warn = (...args) => write('WARN', ...args);
    console.error = (...args) => write('ERROR', ...args);
    return () => {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
    };
  };

  const close = () => {
    if (closed) return;
    closed = true;
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
      fd = null;
    }
  };

  return { path: target, write, installConsole, close };
}

export function parseDaemonArgs(argv = []) {
  const out = {
    logFile: '',
    bundle: '',
    port: undefined,
    workspace: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    if (arg === '--log-file' && argv[i + 1]) {
      out.logFile = String(argv[++i]);
    } else if (arg.startsWith('--log-file=')) {
      out.logFile = arg.slice('--log-file='.length);
    } else if (arg === '--bundle' && argv[i + 1]) {
      out.bundle = String(argv[++i]);
    } else if (arg.startsWith('--bundle=')) {
      out.bundle = arg.slice('--bundle='.length);
    } else if (arg === '--port' && argv[i + 1]) {
      const p = Number(argv[++i]);
      if (Number.isInteger(p) && p >= 0 && p <= 65535) out.port = p;
    } else if (arg.startsWith('--port=')) {
      const raw = arg.slice('--port='.length).trim();
      if (raw) {
        const p = Number(raw);
        if (Number.isInteger(p) && p >= 0 && p <= 65535) out.port = p;
      }
    } else if (arg === '--workspace' && argv[i + 1]) {
      out.workspace = String(argv[++i]);
    } else if (arg.startsWith('--workspace=')) {
      out.workspace = arg.slice('--workspace='.length);
    }
  }
  return out;
}

export function resolveBridgeModulePath(explicitBundle, scriptDir) {
  const repoDir =
    typeof process.env.AGY_BRIDGE_REPO_DIR === 'string'
      ? process.env.AGY_BRIDGE_REPO_DIR.trim()
      : '';
  const candidates = [
    explicitBundle ? resolve(explicitBundle) : '',
    join(scriptDir, 'bridge-bundle.mjs'),
    join(scriptDir, '..', 'src', 'index.mjs'),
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
    ...(repoDir
      ? [
          join(repoDir, 'apps', 'agy-plugin', 'sidecars', 'control-pane', 'bridge-bundle.mjs'),
          join(repoDir, 'packages', 'bridge-core', 'src', 'index.mjs'),
        ]
      : []),
  ].filter(Boolean);

  for (const cand of candidates) {
    if (existsSync(cand)) return cand;
  }
  throw new Error(`Could not locate BridgeServer module (tried: ${candidates.join(', ')})`);
}

async function runDaemon() {
  const opts = parseDaemonArgs(process.argv.slice(2));
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const logger = opts.logFile
    ? createRotatingFileLogger({ logFilePath: opts.logFile })
    : null;
  if (logger) {
    logger.installConsole();
  }

  const modulePath = resolveBridgeModulePath(opts.bundle, scriptDir);
  const watchTarget = opts.bundle ? resolve(opts.bundle) : modulePath;
  const initialBundleMtimeMs = existsSync(watchTarget) ? statSync(watchTarget).mtimeMs : 0;

  const mod = await import(pathToFileURL(modulePath).href);
  const BridgeServer = mod.BridgeServer;
  if (typeof BridgeServer !== 'function') {
    throw new Error(`Module ${modulePath} does not export BridgeServer`);
  }

  const server = new BridgeServer({
    ...(opts.port !== undefined ? { port: opts.port } : {}),
    ...(opts.workspace ? { defaultWorkspace: opts.workspace } : {}),
  });

  let shuttingDown = false;
  let watchTimer = null;

  const shutdown = async (reason = 'signal', exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
    console.log(`[bridge-daemon] Shutting down (${reason}, exit=${exitCode})`);
    const hardTimeout = setTimeout(() => {
      try {
        logger?.close();
      } catch {}
      process.exit(exitCode);
    }, 3000);
    hardTimeout.unref?.();
    try {
      await server.stop();
    } catch (err) {
      console.error('[bridge-daemon] Shutdown error:', err);
    } finally {
      clearTimeout(hardTimeout);
      try {
        logger?.close();
      } catch {}
    }
    process.exit(exitCode);
  };

  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      void shutdown(sig, 0);
    });
  }

  process.on('uncaughtException', (err) => {
    console.error('[bridge-daemon] Uncaught exception:', err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[bridge-daemon] Unhandled rejection:', reason);
  });

  const status = await server.start();
  console.log(
    `[bridge-daemon] Started pid=${process.pid} port=${status.port} machine=${status.machineName} (${status.machineId}) module=${modulePath}`,
  );

  if (initialBundleMtimeMs > 0) {
    watchTimer = setInterval(() => {
      if (shuttingDown) return;
      try {
        if (!existsSync(watchTarget)) return;
        const currentMtime = statSync(watchTarget).mtimeMs;
        if (currentMtime !== initialBundleMtimeMs) {
          void shutdown('bundle-updated', BUNDLE_UPDATE_EXIT_CODE);
        }
      } catch {}
    }, 5000);
    watchTimer.unref?.();
  }
}

const isDirectRun =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  runDaemon().catch((err) => {
    console.error('[bridge-daemon] Fatal startup error:', err);
    process.exit(1);
  });
}
