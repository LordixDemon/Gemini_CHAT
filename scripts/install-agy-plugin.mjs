/**
 * Bundles `@agy-remote/bridge-core` + `@agy-remote/protocol` into a single
 * zero-dependency ESM file for `apps/agy-plugin/sidecars/control-pane/bridge-bundle.mjs`
 * and optionally installs the complete plugin into `~/.gemini/config/plugins/antigravity-remote`.
 */
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { cpSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pluginSrc = join(root, 'apps/agy-plugin');
const sidecarDir = join(pluginSrc, 'sidecars/control-pane');
const webClientSrc = join(root, 'packages/bridge-core/src/web-client');

let bridgeVersion = '1.0.0';
try {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'));
  if (pkg?.version) bridgeVersion = String(pkg.version);
} catch {}

let gitCommit = '';
try {
  gitCommit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: root,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
} catch {}

await build({
  entryPoints: [join(root, 'packages/bridge-core/src/index.mjs')],
  outfile: join(sidecarDir, 'bridge-bundle.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  define: {
    __AGY_BRIDGE_VERSION__: JSON.stringify(bridgeVersion),
    __AGY_GIT_COMMIT__: JSON.stringify(gitCommit),
  },
});

cpSync(webClientSrc, join(sidecarDir, 'web-client'), { recursive: true, force: true });
console.log('[plugin] Bundled bridge-bundle.mjs + web-client into apps/agy-plugin');

if (!process.argv.includes('--local-only')) {
  const targetDir = join(homedir(), '.gemini', 'config', 'plugins', 'antigravity-remote');
  mkdirSync(targetDir, { recursive: true });
  cpSync(pluginSrc, targetDir, { recursive: true, force: true });
  console.log(`[plugin] Installed Antigravity plugin -> ${targetDir}`);
}

