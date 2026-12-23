/**
 * Workspace Git Status, Unified Diff, Mobile File Uploads, and Bounded Shell Runner.
 *
 * Extracted from `AgentDriver` to keep workspace file/process operations isolated
 * from Language Server / ACP routing.
 */
import { execFile, spawn } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { getImageMimeType, terminateChildProcess } from './internal-helpers.mjs';

const execFileAsync = promisify(execFile);

export const MAX_DIFF_BYTES = 96 * 1024;
export const MAX_CMD_OUTPUT = 64 * 1024;
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MiB max mobile upload
export const MAX_READ_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB max text file read

const SENSITIVE_DIR_PATTERNS = [
  /(?:^|\/)\.ssh(?:\/|$)/,
  /(?:^|\/)\.aws(?:\/|$)/,
  /(?:^|\/)\.gnupg(?:\/|$)/,
  /(?:^|\/)\.kube\/config$/,
  /(?:^|\/)\.docker\/config\.json$/,
  /(?:^|\/)daemon\/hub_.*\.json$/,
];

const SENSITIVE_FILENAMES = new Set([
  'mcp_config.json',
  'bridge-runtime.json',
  'state.json',
  'peers.json',
  'hosts-runtime.json',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
]);

const ALLOWED_ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);
const SENSITIVE_EXT_RE = /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/;
const SERVICE_ACCOUNT_RE = /^service-account.*\.json$/;

const EXTENSION_LANGUAGE_MAP = {
  '.dart': 'dart',
  '.mjs': 'javascript',
  '.js': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascript',
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'typescript',
  '.py': 'python',
  '.rs': 'rust',
  '.json': 'json',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.sh': 'shell',
  '.bash': 'shell',
  '.zsh': 'shell',
  '.css': 'css',
  '.scss': 'css',
  '.html': 'html',
  '.htm': 'html',
  '.xml': 'xml',
  '.sql': 'sql',
  '.go': 'go',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.swift': 'swift',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
};

function isPathWithinRoot(targetPath, rootPath) {
  const rel = relative(rootPath, targetPath);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../');
}

function truncateUtf8Safe(text, maxBytes) {
  const raw = Buffer.from(String(text || ''), 'utf-8');
  if (raw.length <= maxBytes) return { text: String(text || ''), truncated: false, byteLength: raw.length };
  let cut = raw.subarray(0, maxBytes);
  // Drop any incomplete trailing UTF-8 multibyte sequence
  let i = cut.length - 1;
  while (i >= 0 && (cut[i] & 0xc0) === 0x80) i -= 1;
  if (i >= 0 && (cut[i] & 0x80) !== 0) {
    const lead = cut[i];
    const seqLen =
      (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
    if (cut.length - i < seqLen) {
      cut = cut.subarray(0, i);
    }
  }
  return { text: cut.toString('utf-8'), truncated: true, byteLength: raw.length };
}

/**
 * Fail-closed check for sensitive credential, key, config, and internal state files.
 */
export function isSensitiveFilePath(realPath, extraBlockedRoots = []) {
  const norm = String(realPath || '').replace(/\\/g, '/').toLowerCase();
  if (!norm) return true;

  if (Array.isArray(extraBlockedRoots)) {
    for (const rawRoot of extraBlockedRoots) {
      const root = String(rawRoot || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (!root || root === '/') continue;
      if (norm === root || norm.startsWith(`${root}/`)) return true;
    }
  }

  for (const pat of SENSITIVE_DIR_PATTERNS) {
    if (pat.test(norm)) return true;
  }

  const slashIdx = norm.lastIndexOf('/');
  const base = slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm;

  if (SENSITIVE_FILENAMES.has(base)) return true;
  if (base === '.env' || (base.startsWith('.env.') && !ALLOWED_ENV_TEMPLATES.has(base))) {
    return true;
  }
  if (SENSITIVE_EXT_RE.test(base)) return true;
  if (SERVICE_ACCOUNT_RE.test(base)) return true;
  if (base.includes('credentials')) return true;

  return false;
}

export class WorkspaceOps {
  #activeCommandProcs = new Set();

  /**
   * @param {{ getDefaultWorkspace: () => string }} opts
   */
  constructor(opts) {
    this.getDefaultWorkspace = opts.getDefaultWorkspace;
  }

  resolveWorkspace(wsPath) {
    const fallback = this.getDefaultWorkspace();
    const target = normalize(wsPath || fallback);
    return existsSync(target) ? resolve(target) : fallback;
  }

  _terminateProc(proc) {
    terminateChildProcess(proc, { graceMs: 2000, processGroup: true });
  }

  killActiveCommands() {
    let killed = 0;
    for (const proc of [...this.#activeCommandProcs]) {
      this._terminateProc(proc);
      killed += 1;
    }
    return killed;
  }

  clearActiveCommands() {
    this.killActiveCommands();
    this.#activeCommandProcs.clear();
  }

  /**
   * Saves a mobile photo or file upload into `<workspace>/.antigravity-uploads/`.
   */
  saveUploadedFile({ fileName, base64Data, workspacePath } = {}) {
    const rawStr = String(base64Data || '').trim();
    if (!rawStr) {
      throw new Error('base64Data is required');
    }
    const cleanB64 = rawStr.includes(',') ? rawStr.slice(rawStr.indexOf(',') + 1) : rawStr;
    const buf = Buffer.from(cleanB64, 'base64');
    if (buf.length === 0) {
      throw new Error('Uploaded file is empty');
    }
    if (buf.length > MAX_UPLOAD_BYTES) {
      throw new Error('File exceeds 20 MiB upload limit');
    }

    const cwd = this.resolveWorkspace(workspacePath);
    const uploadsDir = join(cwd, '.antigravity-uploads');
    mkdirSync(uploadsDir, { recursive: true });

    const rawBase = basename(String(fileName || 'attachment.bin').replace(/\\/g, '/'));
    const safeName =
      rawBase
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^_+/, '')
        .slice(0, 120) || 'attachment.bin';
    const stampedName = `${Date.now()}_${safeName}`;
    const savedPath = join(uploadsDir, stampedName);
    writeFileSync(savedPath, buf);

    return {
      ok: true,
      fileName: safeName,
      savedPath,
      relativePath: relative(cwd, savedPath).replace(/\\/g, '/'),
      workspace: cwd,
      sizeBytes: buf.length,
      isImage: Boolean(getImageMimeType(safeName)),
    };
  }

  /**
   * Inspects workspace Git branch & modified/untracked files for mobile code review.
   */
  async getWorkspaceStatus(workspacePath) {
    const cwd = this.resolveWorkspace(workspacePath);
    try {
      const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1', '-b'], {
        cwd,
        timeout: 6000,
        windowsHide: true,
      });
      const lines = stdout.split(/\r?\n/).filter(Boolean);
      let branch = 'main';
      const files = [];
      for (const line of lines) {
        if (line.startsWith('## ')) {
          branch = line.slice(3).split('...')[0].trim();
          continue;
        }
        const status = line.slice(0, 2).trim() || 'M';
        const filePath = line.slice(3).trim();
        files.push({ status, path: filePath });
      }
      return { ok: true, workspace: cwd, isGitRepo: true, branch, files };
    } catch {
      return { ok: true, workspace: cwd, isGitRepo: false, branch: null, files: [] };
    }
  }

  /**
   * Returns a unified diff for a specific file inside the workspace.
   */
  async getFileDiff(filePath, workspacePath) {
    const cwd = this.resolveWorkspace(workspacePath);
    const fullTarget = resolve(cwd, String(filePath || ''));
    const rel = relative(cwd, fullTarget);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error('File path outside workspace is not allowed');
    }
    if (existsSync(fullTarget)) {
      const realCwd = realpathSync(cwd);
      const realTarget = realpathSync(fullTarget);
      const realRel = relative(realCwd, realTarget);
      if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) {
        throw new Error('File path outside workspace is not allowed');
      }
    }

    try {
      const { stdout } = await execFileAsync('git', ['diff', 'HEAD', '--', rel], {
        cwd,
        timeout: 6000,
        maxBuffer: MAX_DIFF_BYTES * 2,
        windowsHide: true,
      });
      if (stdout.trim()) {
        return { ok: true, path: rel, diff: stdout.slice(0, MAX_DIFF_BYTES) };
      }
    } catch {}

    if (existsSync(fullTarget)) {
      const st = statSync(fullTarget);
      if (st.isFile() && st.size <= MAX_DIFF_BYTES) {
        const text = readFileSync(fullTarget, 'utf-8');
        const body = text
          .split(/\r?\n/)
          .slice(0, 400)
          .map((l) => `+${l}`)
          .join('\n');
        return {
          ok: true,
          path: rel,
          diff: `--- /dev/null\n+++ b/${rel.replace(/\\/g, '/')}\n@@ -0,0 +1 @@\n${body}`,
        };
      }
    }
    return { ok: true, path: rel, diff: '(No diff or binary file)' };
  }

  /**
   * Fail-closed text file reader restricted to server-computed `authorizedRoots`.
   */
  readFile({
    path: rawPath,
    workspacePath = '',
    startLine = 1,
    endLine = 0,
    maxBytes = 128 * 1024,
    authorizedRoots = [],
    blockedRoots = [],
  } = {}) {
    const cleanPath = String(rawPath || '').trim();
    if (!cleanPath) {
      return { ok: false, status: 400, error: 'File path is required' };
    }
    if (!Array.isArray(authorizedRoots) || authorizedRoots.length === 0) {
      return { ok: false, status: 403, error: 'No authorized directories available' };
    }

    const realRoots = [];
    const seenRoots = new Set();
    for (const r of authorizedRoots) {
      if (!r || typeof r !== 'string') continue;
      try {
        const real = realpathSync(normalize(r));
        if (!seenRoots.has(real)) {
          seenRoots.add(real);
          realRoots.push(real);
        }
      } catch {}
    }
    if (realRoots.length === 0) {
      return { ok: false, status: 403, error: 'No authorized directories available' };
    }

    const realBlockedRoots = [];
    const seenBlocked = new Set();
    if (Array.isArray(blockedRoots)) {
      for (const r of blockedRoots) {
        if (!r || typeof r !== 'string') continue;
        const resolvedRoot = resolve(normalize(r));
        if (!seenBlocked.has(resolvedRoot)) {
          seenBlocked.add(resolvedRoot);
          realBlockedRoots.push(resolvedRoot);
        }
        try {
          const real = realpathSync(resolvedRoot);
          if (!seenBlocked.has(real)) {
            seenBlocked.add(real);
            realBlockedRoots.push(real);
          }
        } catch {}
      }
    }

    let baseWs = realRoots[0];
    if (workspacePath !== undefined && workspacePath !== null && String(workspacePath).trim() !== '') {
      let realWs;
      try {
        realWs = realpathSync(normalize(String(workspacePath).trim()));
      } catch {
        return { ok: false, status: 403, error: 'Workspace path is outside authorized directories' };
      }
      if (!realRoots.some((r) => isPathWithinRoot(realWs, r))) {
        return { ok: false, status: 403, error: 'Workspace path is outside authorized directories' };
      }
      baseWs = realWs;
    } else {
      try {
        const realDefault = realpathSync(normalize(this.getDefaultWorkspace()));
        if (realRoots.some((r) => isPathWithinRoot(realDefault, r))) {
          baseWs = realDefault;
        }
      } catch {}
    }

    const candidate = isAbsolute(cleanPath) ? resolve(cleanPath) : resolve(baseWs, cleanPath);
    let realFile;
    try {
      realFile = realpathSync(candidate);
    } catch (err) {
      if (err?.code === 'EACCES' || err?.code === 'EPERM') {
        return { ok: false, status: 403, error: 'Access denied' };
      }
      return { ok: false, status: 404, error: 'File not found' };
    }

    const matchedRoot = realRoots.find((r) => isPathWithinRoot(realFile, r));
    if (!matchedRoot) {
      return { ok: false, status: 403, error: 'File path is outside authorized directories' };
    }
    if (isSensitiveFilePath(realFile, realBlockedRoots)) {
      return { ok: false, status: 403, error: 'Sensitive file blocked' };
    }

    let fd = null;
    let st;
    let buf;
    try {
      fd = openSync(realFile, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      st = fstatSync(fd);
      if (!st.isFile()) {
        return { ok: false, status: 404, error: 'Path is not a regular file' };
      }
      if (st.size > MAX_READ_FILE_BYTES) {
        return { ok: false, status: 413, error: 'File exceeds 2 MiB read limit' };
      }
      const maxAllowed = MAX_READ_FILE_BYTES + 1;
      const chunks = [];
      let totalRead = 0;
      while (totalRead < maxAllowed) {
        const toRead = Math.min(64 * 1024, maxAllowed - totalRead);
        const chunk = Buffer.allocUnsafe(toRead);
        const n = readSync(fd, chunk, 0, toRead, totalRead);
        if (n <= 0) break;
        const slice = n < toRead ? chunk.subarray(0, n) : chunk;
        if (totalRead < 8192) {
          if (slice.subarray(0, Math.min(slice.length, 8192 - totalRead)).includes(0)) {
            return {
              ok: false,
              status: 415,
              isBinary: true,
              error: 'Binary file cannot be displayed as text',
            };
          }
        }
        chunks.push(slice);
        totalRead += n;
        if (totalRead > MAX_READ_FILE_BYTES) {
          return { ok: false, status: 413, error: 'File exceeds 2 MiB read limit' };
        }
      }
      buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalRead);
    } catch (err) {
      if (err?.code === 'ELOOP') {
        return { ok: false, status: 403, error: 'Symlink target is not allowed' };
      }
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        return { ok: false, status: 404, error: 'File not found' };
      }
      if (err?.code === 'EACCES' || err?.code === 'EPERM') {
        return { ok: false, status: 403, error: 'File is not readable' };
      }
      return { ok: false, status: 500, error: err?.message || 'Failed to read file' };
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {}
      }
    }

    const text = buf.toString('utf-8');
    const lines = text.length === 0 ? [] : text.split(/\r?\n/);
    const totalLines = lines.length;
    const maxLines = 1000;
    const defaultWindow = 400;
    const sLine = Math.max(1, Math.min(totalLines || 1, Math.floor(Number(startLine) || 1)));
    const rawEnd = Number(endLine) || 0;
    const eLine =
      rawEnd > 0
        ? Math.min(totalLines, Math.max(sLine, Math.floor(rawEnd)), sLine + maxLines - 1)
        : Math.min(totalLines, sLine + defaultWindow - 1);

    const selected = totalLines === 0 ? [] : lines.slice(sLine - 1, eLine);
    let truncated = eLine < totalLines;
    let actualEndLine = totalLines === 0 ? 0 : sLine + selected.length - 1;

    const safeMaxBytes = Math.max(1024, Math.min(256 * 1024, Number(maxBytes) || 128 * 1024));
    let content = selected.join('\n');
    if (Buffer.byteLength(content, 'utf-8') > safeMaxBytes) {
      truncated = true;
      const kept = [];
      let bytes = 0;
      for (const line of selected) {
        const lineBytes = Buffer.byteLength(line, 'utf-8') + (kept.length > 0 ? 1 : 0);
        if (bytes + lineBytes > safeMaxBytes) {
          if (kept.length === 0) {
            kept.push(truncateUtf8Safe(line, safeMaxBytes).text);
          }
          break;
        }
        kept.push(line);
        bytes += lineBytes;
      }
      content = kept.join('\n');
      actualEndLine = kept.length > 0 ? sLine + kept.length - 1 : sLine;
    }

    const relRoot = isPathWithinRoot(realFile, baseWs) ? baseWs : matchedRoot;
    const relativePath = relative(relRoot, realFile).replace(/\\/g, '/');
    const fileName = basename(realFile);
    const language = EXTENSION_LANGUAGE_MAP[extname(fileName).toLowerCase()] || 'text';

    return {
      ok: true,
      path: realFile,
      relativePath,
      fileName,
      language,
      totalLines,
      startLine: sLine,
      endLine: actualEndLine,
      truncated,
      sizeBytes: st.size,
      content,
    };
  }

  /**
   * Returns a full workspace unified Git diff patch (`git diff HEAD`, fallback `git diff`).
   */
  async getWorkspaceDiffPatch(workspacePath, { maxBytes = MAX_DIFF_BYTES } = {}) {
    const ws = this.resolveWorkspace(workspacePath);
    const safeMaxBytes = Math.max(1024, Number(maxBytes) || MAX_DIFF_BYTES);
    let stdout = '';
    try {
      ({ stdout } = await execFileAsync('git', ['diff', 'HEAD'], {
        cwd: ws,
        timeout: 10_000,
        maxBuffer: safeMaxBytes * 2,
        windowsHide: true,
      }));
    } catch {
      try {
        ({ stdout } = await execFileAsync('git', ['diff'], {
          cwd: ws,
          timeout: 10_000,
          maxBuffer: safeMaxBytes * 2,
          windowsHide: true,
        }));
      } catch (err) {
        return {
          ok: false,
          workspace: ws,
          patch: '',
          truncated: false,
          byteLength: 0,
          error: err?.message || 'Git diff unavailable',
        };
      }
    }

    const { text: patch, truncated, byteLength } = truncateUtf8Safe(stdout || '', safeMaxBytes);
    return {
      ok: true,
      workspace: ws,
      patch,
      truncated,
      byteLength,
    };
  }

  /**
   * Executes an explicit user-triggered command from an authenticated mobile session.
   */
  runQuickCommand(command, workspacePath, timeoutMs = 25000) {
    const cwd = this.resolveWorkspace(workspacePath);
    const cmdStr = String(command || '').trim();
    if (!cmdStr) return Promise.reject(new Error('Empty command'));

    const isWin = process.platform === 'win32';
    const shell = isWin ? 'powershell.exe' : '/bin/sh';
    const args = isWin ? ['-NoProfile', '-Command', cmdStr] : ['-c', cmdStr];

    return new Promise((resolvePromise) => {
      const startedAt = Date.now();
      const proc = spawn(shell, args, {
        cwd,
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      this.#activeCommandProcs.add(proc);
      let output = '';
      let truncated = false;
      let killedByTimeout = false;

      const timer = setTimeout(() => {
        killedByTimeout = true;
        this._terminateProc(proc);
      }, timeoutMs);

      const append = (chunk) => {
        if (truncated) return;
        const text = chunk.toString('utf-8');
        if (output.length + text.length > MAX_CMD_OUTPUT) {
          const remaining = Math.max(0, MAX_CMD_OUTPUT - output.length);
          output += text.slice(0, remaining) + '\n...[output truncated]';
          truncated = true;
        } else {
          output += text;
        }
      };

      proc.stdout.on('data', append);
      proc.stderr.on('data', append);
      proc.on('error', (err) => {
        this.#activeCommandProcs.delete(proc);
        clearTimeout(timer);
        resolvePromise({
          ok: false,
          exitCode: -1,
          durationMs: Date.now() - startedAt,
          output: err.message,
        });
      });
      proc.on('close', (code) => {
        this.#activeCommandProcs.delete(proc);
        clearTimeout(timer);
        resolvePromise({
          ok: code === 0 && !killedByTimeout,
          exitCode: code ?? -1,
          timedOut: killedByTimeout,
          durationMs: Date.now() - startedAt,
          output: output.trim(),
        });
      });
    });
  }

  /**
   * Searches files & directories inside `workspacePath` for composer `@`-mention autocomplete.
   */
  searchFiles(query = '', workspacePath = '', limit = 25) {
    const cwd = this.resolveWorkspace(workspacePath);
    const q = String(query || '').trim().toLowerCase();
    const maxResults = Math.max(1, Math.min(50, Number(limit) || 25));
    const IGNORED_DIRS = new Set([
      '.git',
      'node_modules',
      '.dart_tool',
      'build',
      'dist',
      '.next',
      'target',
      '.antigravity-uploads',
      '.gradle',
      '.idea',
    ]);
    const candidates = [];
    const maxScan = 2500;
    let scanned = 0;

    const walk = (dir, relPrefix, depth) => {
      if (scanned >= maxScan || depth > 6) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (scanned >= maxScan) break;
        const name = entry.name;
        if (!name || name === '.' || name === '..') continue;
        if (entry.isDirectory() && IGNORED_DIRS.has(name)) continue;
        if (name.startsWith('.') && name !== '.env.example' && !name.startsWith('.gemini')) {
          if (entry.isDirectory()) continue;
        }
        scanned += 1;
        const relPath = relPrefix ? `${relPrefix}/${name}` : name;
        const lowerName = name.toLowerCase();
        const lowerPath = relPath.toLowerCase();
        let score = 0;
        if (!q) {
          score = entry.isDirectory() ? 2 : 3;
        } else if (lowerName === q) {
          score = 100;
        } else if (lowerName.startsWith(q)) {
          score = 80;
        } else if (lowerName.includes(q)) {
          score = 60;
        } else if (lowerPath.includes(q)) {
          score = 40;
        }
        if (score > 0) {
          candidates.push({
            path: relPath,
            name,
            isDir: entry.isDirectory(),
            score,
          });
        }
        if (entry.isDirectory()) {
          walk(join(dir, name), relPath, depth + 1);
        }
      }
    };

    walk(cwd, '', 0);
    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.path.length !== b.path.length) return a.path.length - b.path.length;
      return a.path.localeCompare(b.path);
    });

    return {
      ok: true,
      workspace: cwd,
      query,
      files: candidates.slice(0, maxResults).map(({ path, name, isDir }) => ({ path, name, isDir })),
    };
  }
}
