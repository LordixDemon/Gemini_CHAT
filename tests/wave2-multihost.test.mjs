/**
 * Wave 2 multi-host verification test suite:
 *   #5 WorkspaceOps.readFile, isSensitiveFilePath, getWorkspaceDiffPatch & MCP tools
 *   #6 formatHandoffBriefFromDetail & Cross-Host Handoff E2E (2 live BridgeServers)
 *   #7 Fleet Health (server.hello / server.pong) & Fail-Closed Remote Update
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  BridgeIpcClient,
  BridgeServer,
  WorkspaceOps,
  dispatchClientRpc,
  isSensitiveFilePath,
  makeFederatedId,
} from '@agy-remote/bridge-core';
import { formatHandoffBriefFromDetail } from '../packages/bridge-core/src/transcript-helpers.mjs';
import { createEnvelope } from '@agy-remote/protocol';
import {
  MCP_TOOLS,
  createMcpServerHandler,
} from '../apps/agy-plugin/mcp/remote-bridge-mcp.mjs';

function waitFor(predicate, timeoutMs = 4000, intervalMs = 25) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        const val = predicate();
        if (val) return resolve(val);
      } catch {}
      if (Date.now() - start >= timeoutMs) {
        return reject(new Error('Timed out waiting for condition'));
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function initTempGitRepo(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Wave2 Tester'], { cwd: dir, stdio: 'pipe' });
}

test('#5 WorkspaceOps.readFile, isSensitiveFilePath, and getWorkspaceDiffPatch enforce security and correctness', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-w2-wsops-'));
  const ws = join(tmp, 'ws');
  const outside = join(tmp, 'outside');
  const blockedDir = join(ws, 'blocked-secret-dir');
  mkdirSync(ws, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(blockedDir, { recursive: true });
  mkdirSync(join(ws, 'daemon'), { recursive: true });

  t.after(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const ops = new WorkspaceOps({ getDefaultWorkspace: () => ws });

  // Multi-line Dart file for line windowing & language detection
  const sampleLines = Array.from({ length: 12 }, (_, i) => `final line${i + 1} = ${i + 1};`);
  const sampleFile = join(ws, 'sample.dart');
  writeFileSync(sampleFile, sampleLines.join('\n'), 'utf-8');

  // Outside secret file + symlink pointing outside authorizedRoots
  const outsideFile = join(outside, 'secret.txt');
  writeFileSync(outsideFile, 'TOP_SECRET_OUTSIDE', 'utf-8');
  const escapeLink = join(ws, 'escape_link.txt');
  symlinkSync(outsideFile, escapeLink);

  // Denylist files & allowed .env templates
  const blockedNames = [
    '.env',
    '.ENV',
    '.env.local',
    '.npmrc',
    'id_rsa',
    'cert.PEM',
    'credentials.json',
    'mcp_config.json',
    'state.json',
  ];
  for (const name of blockedNames) {
    writeFileSync(join(ws, name), 'sensitive-value', 'utf-8');
  }
  writeFileSync(join(ws, 'daemon', 'hub_123.json'), '{"secret":true}', 'utf-8');
  writeFileSync(join(blockedDir, 'internal.txt'), 'blocked-root-data', 'utf-8');

  const allowedTemplates = ['.env.example', '.env.sample', '.env.template'];
  for (const name of allowedTemplates) {
    writeFileSync(join(ws, name), 'API_KEY=changeme\n', 'utf-8');
  }

  // Binary file (NUL byte) and oversized file (> 2 MiB)
  const binFile = join(ws, 'binary.dat');
  writeFileSync(binFile, Buffer.from([0x61, 0x62, 0x00, 0x63, 0x64]));
  const bigFile = join(ws, 'oversize.txt');
  writeFileSync(bigFile, Buffer.alloc(2 * 1024 * 1024 + 10, 0x41));

  // 1. isSensitiveFilePath case-insensitive denylist & allowlist
  for (const name of blockedNames) {
    assert.equal(isSensitiveFilePath(join(ws, name)), true, `Expected sensitive: ${name}`);
  }
  assert.equal(isSensitiveFilePath(join(ws, 'daemon', 'hub_123.json')), true);
  assert.equal(isSensitiveFilePath('daemon/hub_123.json'), true);
  assert.equal(isSensitiveFilePath(join(blockedDir, 'internal.txt'), [blockedDir]), true);
  assert.equal(
    isSensitiveFilePath('/Users/test/.ssh/config'),
    true,
  );
  for (const name of allowedTemplates) {
    assert.equal(isSensitiveFilePath(join(ws, name)), false, `Expected allowed template: ${name}`);
  }

  // 2. readFile windowing, totalLines, truncated, language
  const readRes = ops.readFile({
    path: 'sample.dart',
    workspacePath: ws,
    startLine: 3,
    endLine: 6,
    authorizedRoots: [ws],
    blockedRoots: [blockedDir],
  });
  assert.equal(readRes.ok, true, `readFile failed: ${JSON.stringify(readRes)}`);
  assert.equal(readRes.totalLines, 12);
  assert.equal(readRes.startLine, 3);
  assert.equal(readRes.endLine, 6);
  assert.equal(readRes.truncated, true);
  assert.equal(readRes.language, 'dart');
  assert.equal(readRes.content, sampleLines.slice(2, 6).join('\n'));

  // 3. Traversal, symlink escape, and workspacePath: '/etc' outside authorizedRoots
  const travRes = ops.readFile({
    path: '../outside/secret.txt',
    workspacePath: ws,
    authorizedRoots: [ws],
  });
  assert.equal(travRes.ok, false);
  assert.equal(travRes.status, 403);

  const symRes = ops.readFile({
    path: 'escape_link.txt',
    workspacePath: ws,
    authorizedRoots: [ws],
  });
  assert.equal(symRes.ok, false);
  assert.equal(symRes.status, 403);

  const etcRelRes = ops.readFile({
    path: 'passwd',
    workspacePath: '/etc',
    authorizedRoots: [ws],
  });
  assert.equal(etcRelRes.ok, false);
  assert.equal(etcRelRes.status, 403);

  // Unauthorized workspacePath with a relative filename that EXISTS in ws must NOT fall back to ws
  for (const badWs of ['/etc', outside]) {
    const noFallbackRes = ops.readFile({
      path: 'sample.dart',
      workspacePath: badWs,
      authorizedRoots: [ws],
    });
    assert.equal(noFallbackRes.ok, false, `Expected blocked fallback for workspacePath=${badWs}`);
    assert.equal(noFallbackRes.status, 403, `Expected 403 for workspacePath=${badWs}`);
  }

  const etcAbsRes = ops.readFile({
    path: '/etc/passwd',
    workspacePath: '/etc',
    authorizedRoots: [ws],
  });
  assert.equal(etcAbsRes.ok, false);
  assert.equal(etcAbsRes.status, 403);

  // 4. Denylist & blockedRoots enforced by readFile
  for (const rel of [...blockedNames, 'daemon/hub_123.json', 'blocked-secret-dir/internal.txt']) {
    const r = ops.readFile({
      path: rel,
      workspacePath: ws,
      authorizedRoots: [ws],
      blockedRoots: [blockedDir],
    });
    assert.equal(r.ok, false, `Expected blocked readFile for ${rel}`);
    assert.equal(r.status, 403, `Expected 403 for ${rel}, got ${r.status}`);
  }

  // .env templates remain readable
  for (const rel of allowedTemplates) {
    const r = ops.readFile({
      path: rel,
      workspacePath: ws,
      authorizedRoots: [ws],
      blockedRoots: [blockedDir],
    });
    assert.equal(r.ok, true, `Expected readable template ${rel}: ${JSON.stringify(r)}`);
    assert.equal(r.content, 'API_KEY=changeme\n');
  }

  // 5. Binary file -> 415 isBinary: true; oversized > 2 MiB -> 413
  const binRes = ops.readFile({
    path: 'binary.dat',
    workspacePath: ws,
    authorizedRoots: [ws],
  });
  assert.equal(binRes.ok, false);
  assert.equal(binRes.status, 415);
  assert.equal(binRes.isBinary, true);

  const bigRes = ops.readFile({
    path: 'oversize.txt',
    workspacePath: ws,
    authorizedRoots: [ws],
  });
  assert.equal(bigRes.ok, false);
  assert.equal(bigRes.status, 413);

  // 6. workspace.read_file RPC ignores client-supplied authorizedRoots
  let rpcReply = null;
  await dispatchClientRpc(
    createEnvelope(
      'workspace.read_file',
      {
        path: '/etc/passwd',
        workspace: '/etc',
        authorizedRoots: ['/etc'],
      },
      'req_rf_1',
    ),
    {
      deviceName: 'Test Client',
      reply: (env) => {
        rpcReply = env;
      },
    },
    {
      brain: { listSessions: () => [], discoverBrainRoots: () => [] },
      driver: {
        defaultWorkspace: ws,
        listWorkspaces: () => [{ path: ws }],
        readWorkspaceFile: (opts) => ops.readFile(opts),
      },
      auth: { stateDir: blockedDir },
    },
  );
  assert.equal(rpcReply?.type, 'workspace.read_file.result');
  assert.equal(rpcReply?.payload?.ok, false);
  assert.equal(rpcReply?.payload?.status, 403);

  // 7. getWorkspaceDiffPatch in a real temporary git repo
  const gitRepo = join(tmp, 'git-repo');
  mkdirSync(gitRepo, { recursive: true });
  initTempGitRepo(gitRepo);
  const trackedFile = join(gitRepo, 'app.txt');
  writeFileSync(trackedFile, 'alpha\nbeta\ngamma\n', 'utf-8');
  execFileSync('git', ['add', 'app.txt'], { cwd: gitRepo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'initial'], { cwd: gitRepo, stdio: 'pipe' });
  writeFileSync(trackedFile, 'alpha\nbeta-updated\ngamma\ndelta\n', 'utf-8');

  const patchRes = await ops.getWorkspaceDiffPatch(gitRepo);
  assert.equal(patchRes.ok, true);
  assert.equal(patchRes.truncated, false);
  assert.ok(patchRes.patch.includes('diff --git a/app.txt b/app.txt'));
  assert.ok(patchRes.patch.includes('-beta'));
  assert.ok(patchRes.patch.includes('+beta-updated'));
  assert.ok(patchRes.patch.includes('+delta'));
});

test('#5 MCP tools expose all 17 tools, enforce fail-closed resolvePeerTarget, and forward RPCs by case-insensitive peer name', async () => {
  const rpcCalls = [];
  const fakePeers = [
    { peerId: 'mach_win_rtx', machineName: 'Windows-RTX-PC', status: 'connected' },
    { peerId: 'mach_linux_box', machineName: 'Linux-Dev', status: 'connected' },
  ];
  const mockClient = {
    async listPeers() {
      return { ok: true, peers: fakePeers };
    },
    async callRpc(type, payload, deviceName) {
      rpcCalls.push({ type, payload, deviceName });
      return { ok: true, type: `${type}.result`, payload: { ok: true, echoed: payload } };
    },
  };
  const mcp = createMcpServerHandler(async () => mockClient);

  // 1. tools/list contains all 12 previous + 5 new tools
  const listResp = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = listResp.result.tools.map((tool) => tool.name);
  assert.equal(names.length, MCP_TOOLS.length);
  assert.equal(names.length, 17);
  const expectedTools = [
    // 12 previous
    'lan_discover_machines',
    'lan_pair_machine',
    'lan_remove_machine',
    'remote_list_sessions',
    'remote_get_session',
    'remote_send_message',
    'remote_new_chat',
    'remote_stop_session',
    'remote_set_model',
    'remote_read_artifact',
    'remote_approvals_and_questions',
    'remote_workspace_and_terminal',
    // 5 new Wave 2 tools
    'remote_read_file',
    'remote_search_files',
    'remote_git_status_diff',
    'remote_exec',
    'remote_handoff_session',
  ];
  for (const name of expectedTools) {
    assert.ok(names.includes(name), `Missing MCP tool: ${name}`);
  }

  // 2. Fail-closed resolvePeerTarget: unknown peer returns isError: true and does NOT call callRpc
  const badPeerResp = await mcp({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'remote_read_file',
      arguments: { peer: 'nonexistent-host', path: 'a.txt' },
    },
  });
  assert.equal(badPeerResp.result.isError, true);
  assert.ok(badPeerResp.result.content[0].text.includes('nonexistent-host'));
  assert.equal(rpcCalls.length, 0, 'Must never call RPC on local host for unknown peer');

  // 3. Forward all 5 new tools by case-insensitive peer name
  const readResp = await mcp({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'remote_read_file',
      arguments: {
        peer: 'windows-rtx-pc',
        path: 'src/index.mjs',
        workspace: '/work',
        startLine: 10,
        endLine: 40,
      },
    },
  });
  assert.equal(readResp.result.isError, false);
  assert.deepEqual(rpcCalls.at(-1), {
    type: 'workspace.read_file',
    payload: {
      peerId: 'mach_win_rtx',
      path: 'src/index.mjs',
      workspace: '/work',
      startLine: 10,
      endLine: 40,
    },
    deviceName: 'Antigravity MCP Agent',
  });

  const searchResp = await mcp({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'remote_search_files',
      arguments: {
        peer: 'LINUX-DEV',
        query: 'router',
        limit: 12,
      },
    },
  });
  assert.equal(searchResp.result.isError, false);
  assert.deepEqual(rpcCalls.at(-1), {
    type: 'workspace.search_files',
    payload: {
      peerId: 'mach_linux_box',
      query: 'router',
      limit: 12,
    },
    deviceName: 'Antigravity MCP Agent',
  });

  const patchResp = await mcp({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'remote_git_status_diff',
      arguments: {
        peer: 'Windows-RTX-PC',
        mode: 'patch',
        workspace: 'C:/repo',
      },
    },
  });
  assert.equal(patchResp.result.isError, false);
  assert.deepEqual(rpcCalls.at(-1), {
    type: 'workspace.patch',
    payload: {
      peerId: 'mach_win_rtx',
      workspace: 'C:/repo',
    },
    deviceName: 'Antigravity MCP Agent',
  });

  const execResp = await mcp({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {
      name: 'remote_exec',
      arguments: {
        peer: 'windows-RTX-pc',
        command: 'echo hi',
        timeoutMs: 45000,
      },
    },
  });
  assert.equal(execResp.result.isError, false);
  assert.deepEqual(rpcCalls.at(-1), {
    type: 'terminal.exec',
    payload: {
      peerId: 'mach_win_rtx',
      command: 'echo hi',
      timeoutMs: 45000,
    },
    deviceName: 'Antigravity MCP Agent',
  });

  const handoffResp = await mcp({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {
      name: 'remote_handoff_session',
      arguments: {
        sourceConversationId: 'conv-local-1',
        targetPeer: 'linux-dev',
        targetWorkspace: '/srv/app',
        includeSummary: true,
        artifactFileNames: ['plan.md'],
        includeGitPatch: true,
        imagePaths: ['/tmp/shot.png'],
        extraPrompt: 'Finish verification',
        model: 'gemini-4-neon-high',
        turbo: true,
      },
    },
  });
  assert.equal(handoffResp.result.isError, false);
  assert.deepEqual(rpcCalls.at(-1), {
    type: 'session.handoff',
    payload: {
      sourceConversationId: 'conv-local-1',
      targetPeerId: 'mach_linux_box',
      targetWorkspace: '/srv/app',
      includeSummary: true,
      artifactFileNames: ['plan.md'],
      includeGitPatch: true,
      imagePaths: ['/tmp/shot.png'],
      extraPrompt: 'Finish verification',
      model: 'gemini-4-neon-high',
      turbo: true,
    },
    deviceName: 'Antigravity MCP Agent',
  });
});

test('#6 formatHandoffBriefFromDetail formats metadata, artifacts, steps and enforces maxChars', () => {
  const detail = {
    summary: {
      id: 'conv-123',
      title: 'Refactor Auth Pipeline',
      workspaceHint: '/Users/dev/app',
      model: 'gemini-4-neon-high',
      isRemotePeer: false,
    },
    artifacts: [{ fileName: 'plan.md' }, 'walkthrough.md'],
    steps: [
      { role: 'user', content: 'Please inspect token rotation.' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ summary: 'read_file auth.mjs' }, { summary: 'edit_file auth.mjs' }],
      },
      { role: 'assistant', content: 'Token rotation updated cleanly.' },
    ],
  };

  const fullBrief = formatHandoffBriefFromDetail(detail, {
    sourceHostName: 'MacBook-Hub',
    maxSteps: 10,
    maxChars: 12_000,
  });
  assert.ok(fullBrief.includes('## Session Handoff Context'));
  assert.ok(fullBrief.includes('**Source Host:** MacBook-Hub'));
  assert.ok(fullBrief.includes('**Title:** Refactor Auth Pipeline'));
  assert.ok(fullBrief.includes('**Workspace:** /Users/dev/app'));
  assert.ok(fullBrief.includes('**Model:** gemini-4-neon-high'));
  assert.ok(fullBrief.includes('**Artifacts:** plan.md, walkthrough.md'));
  assert.ok(fullBrief.includes('Please inspect token rotation.'));
  assert.ok(fullBrief.includes('read_file auth.mjs'));
  assert.ok(fullBrief.includes('Token rotation updated cleanly.'));

  const longDetail = {
    ...detail,
    steps: Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Step ${i}: ${'x'.repeat(250)}`,
    })),
  };
  const capped = formatHandoffBriefFromDetail(longDetail, { maxChars: 600 });
  assert.ok(capped.length <= 600, `Expected <= 600 chars, got ${capped.length}`);
  assert.ok(capped.includes('## Session Handoff Context'));
  assert.ok(capped.includes('Step 19:'), 'Should keep most recent steps within budget');
});

test('#6 & #7 E2E Cross-Host Handoff, Fleet Health, and Fail-Closed Remote Update', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-w2-e2e-'));
  const prevAllowUpdate = process.env.AGY_ALLOW_REMOTE_UPDATE;
  const prevRepoDir = process.env.AGY_BRIDGE_REPO_DIR;
  delete process.env.AGY_ALLOW_REMOTE_UPDATE;
  delete process.env.AGY_BRIDGE_REPO_DIR;

  let hubA = null;
  let peerB = null;

  t.after(async () => {
    if (prevAllowUpdate === undefined) delete process.env.AGY_ALLOW_REMOTE_UPDATE;
    else process.env.AGY_ALLOW_REMOTE_UPDATE = prevAllowUpdate;
    if (prevRepoDir === undefined) delete process.env.AGY_BRIDGE_REPO_DIR;
    else process.env.AGY_BRIDGE_REPO_DIR = prevRepoDir;
    if (hubA) await hubA.stop().catch(() => {});
    if (peerB) await peerB.stop().catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  });

  const brainA = join(tmp, 'brainA');
  const brainB = join(tmp, 'brainB');
  const wsA = join(tmp, 'wsA');
  const wsB = join(tmp, 'wsB');
  const stateA = join(tmp, 'stateA');
  const stateB = join(tmp, 'stateB');
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });

  const convA = '11111111-2222-3333-4444-555555555555';
  const createdConvB = 'dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb';
  const logsA = join(brainA, convA, '.system_generated', 'logs');
  mkdirSync(logsA, { recursive: true });
  mkdirSync(brainB, { recursive: true });

  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de' +
      '0000000c49444154789c636060600000000400012734270a0000000049454e44ae426082',
    'hex',
  );
  const artifactContent = '# Handoff Plan\n\nComplete migration on Peer B.\n';
  writeFileSync(join(brainA, convA, 'handoff_plan.md'), artifactContent, 'utf-8');
  const imgPathA = join(brainA, convA, 'diagram.png');
  writeFileSync(imgPathA, pngBytes);
  writeFileSync(
    join(logsA, 'transcript.jsonl'),
    [
      JSON.stringify({
        type: 'USER_INPUT',
        content: `Active Workspaces:\n- ${wsA}\nPrepare cross-host handoff`,
        step_index: 0,
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        content: 'Artifact and diagram are ready for handoff.',
        model: 'gemini-4-neon-high',
        step_index: 1,
      }),
    ].join('\n') + '\n',
  );

  hubA = new BridgeServer({
    port: 0,
    host: '127.0.0.1',
    stateDir: stateA,
    brainRoots: [brainA],
    defaultWorkspace: wsA,
    discoveryPort: false,
    enableMdns: false,
    autoReconnectPeers: false,
  });
  hubA.auth.state.machineName = 'MacBook-Hub';

  peerB = new BridgeServer({
    port: 0,
    host: '127.0.0.1',
    stateDir: stateB,
    brainRoots: [brainB],
    defaultWorkspace: wsB,
    discoveryPort: false,
    enableMdns: false,
    autoReconnectPeers: false,
  });
  peerB.auth.state.machineName = 'Linux-Peer-B';

  const peerBCreatedChats = [];
  peerB.driver.createConversation = async (prompt, opts) => {
    peerBCreatedChats.push({ prompt, opts });
    return { ok: true, conversationId: createdConvB, delivery: 'direct' };
  };

  await hubA.start();
  await peerB.start();

  const pairRes = await hubA.peers.pairPeer({
    lanUrl: `http://127.0.0.1:${peerB.port}`,
    pin: peerB.auth.getPairingInfo().pin,
  });
  assert.equal(pairRes.ok, true, pairRes.error);

  const peerBId = peerB.auth.state.machineId;
  await waitFor(() => Boolean(hubA.peers.listPeers()[0]?.health));

  // #7.1 Fleet health populated right after server.hello
  const peerEntryAfterHello = hubA.peers.listPeers()[0];
  assert.equal(peerEntryAfterHello.peerId, peerBId);
  assert.ok(peerEntryAfterHello.health);
  assert.equal(typeof peerEntryAfterHello.health.bridgeVersion, 'string');
  assert.ok(peerEntryAfterHello.health.bridgeVersion.length > 0);
  assert.equal(typeof peerEntryAfterHello.health.rssMb, 'number');
  assert.equal(typeof peerEntryAfterHello.health.ramAlert, 'boolean');
  assert.equal(peerEntryAfterHello.health.canRemoteUpdate, false);

  // #7.1b server.pong updates peer health dynamically
  const rtB = hubA.peers._peers.get(peerBId);
  rtB.pingSentAt = Date.now() - 12;
  hubA.peers._handlePeerEnvelope(
    rtB,
    createEnvelope('server.pong', {
      serverTs: Date.now(),
      bridgeHealth: {
        ...peerEntryAfterHello.health,
        rssMb: 512.5,
        ramAlert: true,
        cloudflaredStatus: 'connected',
      },
    }),
  );
  const peerEntryAfterPong = hubA.peers.listPeers()[0];
  assert.equal(peerEntryAfterPong.health.rssMb, 512.5);
  assert.equal(peerEntryAfterPong.health.ramAlert, true);
  assert.equal(peerEntryAfterPong.health.cloudflaredStatus, 'connected');
  assert.equal(peerEntryAfterPong.health.canRemoteUpdate, false);

  // #7.1c _normalizePeerHealth coerces hostile/non-numeric rssMb to 0
  hubA.peers._handlePeerEnvelope(
    rtB,
    createEnvelope('server.pong', {
      serverTs: Date.now(),
      bridgeHealth: {
        rssMb: '<img src=x onerror=1>',
        gitCommit: 'abc',
        ramAlert: true,
      },
    }),
  );
  assert.strictEqual(rtB.health.rssMb, 0);
  assert.equal(typeof rtB.health.rssMb, 'number');
  assert.equal(rtB.health.gitCommit, 'abc');
  assert.equal(rtB.health.ramAlert, true);
  assert.strictEqual(hubA.peers.listPeers()[0].health.rssMb, 0);

  // #6.1 Cross-host handoff from Hub A (with .md artifact + .png image) -> Peer B
  const ipcA = new BridgeIpcClient({
    port: hubA.port,
    ipcSecret: hubA.auth.state.ipcSecret,
    stateDir: stateA,
  });
  const handoffRes = await ipcA.callRpc('session.handoff', {
    sourceConversationId: convA,
    targetPeerId: peerBId,
    targetWorkspace: wsB,
    includeSummary: true,
    artifactFileNames: ['handoff_plan.md'],
    imagePaths: [imgPathA],
    extraPrompt: 'Continue implementation on Peer B',
    turbo: true,
  });
  assert.equal(handoffRes.ok, true, JSON.stringify(handoffRes));
  assert.equal(handoffRes.payload.ok, true, JSON.stringify(handoffRes.payload));
  assert.equal(handoffRes.payload.targetPeerId, peerBId);

  const expectedFedId = makeFederatedId(peerBId, createdConvB);
  assert.equal(handoffRes.payload.targetConversationId, expectedFedId);
  assert.ok(handoffRes.payload.targetConversationId.startsWith(`peer:${peerBId}:`));
  assert.ok(!handoffRes.payload.targetConversationId.startsWith('peer:peer:'));

  // Verify artifact & image landed in Peer B's .antigravity-uploads/ with exact bytes
  const uploadsDirB = join(wsB, '.antigravity-uploads');
  const uploadedEntries = readdirSync(uploadsDirB);
  const mdFile = uploadedEntries.find((f) => f.endsWith('_handoff_plan.md'));
  const imgFile = uploadedEntries.find((f) => f.endsWith('_diagram.png'));
  assert.ok(mdFile, `Expected uploaded markdown artifact in ${uploadsDirB}, found: ${uploadedEntries}`);
  assert.ok(imgFile, `Expected uploaded png image in ${uploadsDirB}, found: ${uploadedEntries}`);
  assert.equal(readFileSync(join(uploadsDirB, mdFile), 'utf-8'), artifactContent);
  assert.deepEqual(readFileSync(join(uploadsDirB, imgFile)), pngBytes);

  assert.equal(peerBCreatedChats.length, 1);
  assert.ok(peerBCreatedChats[0].prompt.includes('## Session Handoff Context'));
  assert.ok(peerBCreatedChats[0].prompt.includes('Artifact and diagram are ready for handoff.'));
  assert.ok(peerBCreatedChats[0].prompt.includes('Continue implementation on Peer B'));
  assert.ok(peerBCreatedChats[0].prompt.includes(mdFile));
  assert.ok(peerBCreatedChats[0].prompt.includes(imgFile));

  // #6.2 Anti-loop: session.handoff from a federation peer with targetPeerId is rejected
  let antiLoopReply = null;
  await dispatchClientRpc(
    createEnvelope(
      'session.handoff',
      {
        sourceConversationId: convA,
        targetPeerId: peerBId,
      },
      'req_loop_1',
    ),
    {
      deviceName: 'Remote Peer',
      isFederationPeer: true,
      reply: (env) => {
        antiLoopReply = env;
      },
    },
    hubA._rpcServices(),
  );
  assert.equal(antiLoopReply?.type, 'session.handoff.result');
  assert.equal(antiLoopReply?.payload?.ok, false);
  assert.match(antiLoopReply?.payload?.error || '', /chain handoff/i);

  // #6.2b Anti-loop: session.handoff from federation peer with federated sourceConversationId & empty targetPeerId is rejected
  let antiLoopSourceReply = null;
  await dispatchClientRpc(
    createEnvelope(
      'session.handoff',
      {
        sourceConversationId: 'peer:peerX:conv1',
        targetPeerId: '',
      },
      'req_loop_src_1',
    ),
    {
      deviceName: 'Remote Peer',
      isFederationPeer: true,
      reply: (env) => {
        antiLoopSourceReply = env;
      },
    },
    hubA._rpcServices(),
  );
  assert.equal(antiLoopSourceReply?.type, 'session.handoff.result');
  assert.equal(antiLoopSourceReply?.payload?.ok, false);
  assert.match(antiLoopSourceReply?.payload?.error || '', /chain handoff/i);

  // #6.2c Anti-loop: peers.update from federation peer is rejected
  let antiLoopUpdateReply = null;
  await dispatchClientRpc(
    createEnvelope('peers.update', { peerId: peerBId }, 'req_loop_upd_1'),
    {
      deviceName: 'Remote Peer',
      isFederationPeer: true,
      reply: (env) => {
        antiLoopUpdateReply = env;
      },
    },
    hubA._rpcServices(),
  );
  assert.equal(antiLoopUpdateReply?.type, 'peers.update.result');
  assert.equal(antiLoopUpdateReply?.payload?.ok, false);

  // #6.3 terminal.exec timeout clamp (local runQuickCommand -> 60000, proxyRpc -> 65000)
  let capturedLocalTimeout = null;
  let localExecReply = null;
  await dispatchClientRpc(
    createEnvelope('terminal.exec', { command: 'echo ok', timeoutMs: 999999 }, 'req_exec_local'),
    { deviceName: 'Test Client', reply: (env) => { localExecReply = env; } },
    {
      driver: {
        runQuickCommand: async (_cmd, _ws, timeoutMs) => {
          capturedLocalTimeout = timeoutMs;
          return { ok: true, stdout: 'ok\n', stderr: '', exitCode: 0 };
        },
      },
    },
  );
  assert.equal(localExecReply?.type, 'terminal.exec.result');
  assert.equal(capturedLocalTimeout, 60_000);

  let capturedProxyTimeout = null;
  let proxyExecReply = null;
  await dispatchClientRpc(
    createEnvelope(
      'terminal.exec',
      { peerId: 'peerX', command: 'echo ok', timeoutMs: 999999 },
      'req_exec_proxy',
    ),
    { deviceName: 'Test Client', reply: (env) => { proxyExecReply = env; } },
    {
      peers: {
        hasPeer: (id) => id === 'peerX',
        proxyRpc: async (_peerId, _type, _payload, timeoutMs) => {
          capturedProxyTimeout = timeoutMs;
          return createEnvelope('terminal.exec.result', { ok: true, stdout: 'ok\n' });
        },
      },
    },
  );
  assert.equal(proxyExecReply?.type, 'terminal.exec.result');
  assert.equal(capturedProxyTimeout, 65_000);

  // #6.4 session.handoff rejects traversal / hidden / non-.md artifactFileNames and caps at 10
  const requestedArtifacts = [];
  const uploadedArtifacts = [];
  let artFilterReply = null;
  await dispatchClientRpc(
    createEnvelope(
      'session.handoff',
      {
        sourceConversationId: convA,
        includeSummary: false,
        artifactFileNames: [
          '../secret.md',
          'sub/evil.md',
          'sub\\evil.md',
          '.hidden.md',
          'notes.txt',
          'handoff_plan.md',
        ],
      },
      'req_art_filter',
    ),
    { deviceName: 'Test Client', reply: (env) => { artFilterReply = env; } },
    {
      brain: {
        getArtifactContent: (_cid, name) => {
          requestedArtifacts.push(name);
          return { content: `# ${name}` };
        },
      },
      driver: {
        defaultWorkspace: wsA,
        saveUploadedFile: ({ fileName }) => {
          uploadedArtifacts.push(fileName);
          return { savedPath: join(wsA, fileName) };
        },
        createConversation: async () => ({ ok: true, conversationId: 'local-new-1' }),
      },
    },
  );
  assert.equal(artFilterReply?.type, 'session.handoff.result');
  assert.equal(artFilterReply?.payload?.ok, true);
  assert.deepEqual(requestedArtifacts, ['handoff_plan.md']);
  assert.deepEqual(uploadedArtifacts, ['handoff_plan.md']);

  const capRequested = [];
  const capUploaded = [];
  let artCapReply = null;
  const twelveValidMd = Array.from({ length: 12 }, (_, i) => `doc_${i}.md`);
  await dispatchClientRpc(
    createEnvelope(
      'session.handoff',
      {
        sourceConversationId: convA,
        includeSummary: false,
        artifactFileNames: twelveValidMd,
      },
      'req_art_cap',
    ),
    { deviceName: 'Test Client', reply: (env) => { artCapReply = env; } },
    {
      brain: {
        getArtifactContent: (_cid, name) => {
          capRequested.push(name);
          return { content: `# ${name}` };
        },
      },
      driver: {
        defaultWorkspace: wsA,
        saveUploadedFile: ({ fileName }) => {
          capUploaded.push(fileName);
          return { savedPath: join(wsA, fileName) };
        },
        createConversation: async () => ({ ok: true, conversationId: 'local-new-2' }),
      },
    },
  );
  assert.equal(artCapReply?.type, 'session.handoff.result');
  assert.equal(artCapReply?.payload?.ok, true);
  assert.equal(capRequested.length, 10);
  assert.deepEqual(capRequested, twelveValidMd.slice(0, 10));
  assert.deepEqual(capUploaded, twelveValidMd.slice(0, 10));

  // #7.2 Network settings.set cannot enable allowRemoteUpdate or overwrite repoDir
  await dispatchClientRpc(
    createEnvelope(
      'settings.set',
      {
        approvalMode: 'turbo',
        allowRemoteUpdate: true,
        repoDir: '/tmp/evil-repo',
      },
      'req_set_1',
    ),
    {
      deviceName: 'Untrusted Network Client',
      reply: () => {},
    },
    peerB._rpcServices(),
  );
  const settingsAfterNet = peerB.auth.getSettings();
  assert.equal(settingsAfterNet.approvalMode, 'turbo');
  assert.notEqual(settingsAfterNet.allowRemoteUpdate, true);
  assert.notEqual(settingsAfterNet.repoDir, '/tmp/evil-repo');

  // #7.2b WS broadcast settings.updated from settings.set, session.set_model, and /internal/settings
  // must NEVER leak allowRemoteUpdate, repoDir, or cloudflareEdgeSecret
  const sensitiveFields = ['allowRemoteUpdate', 'repoDir', 'cloudflareEdgeSecret'];
  const capturedBroadcasts = [];
  const origBroadcast = peerB.broadcast.bind(peerB);
  peerB.broadcast = (env, opts) => {
    if (env?.type === 'settings.updated') {
      capturedBroadcasts.push(env.payload);
    }
    return origBroadcast(env, opts);
  };
  try {
    peerB.auth.updateSettings({
      allowRemoteUpdate: true,
      repoDir: '/tmp/repo',
      cloudflareEdgeSecret: 'super-secret',
    });

    await dispatchClientRpc(
      createEnvelope('settings.set', { approvalMode: 'ask-mobile' }, 'req_bc_set'),
      { deviceName: 'Test Client', reply: () => {} },
      peerB._rpcServices(),
    );

    await dispatchClientRpc(
      createEnvelope('session.set_model', { model: 'gemini-4-neon-high' }, 'req_bc_model'),
      { deviceName: 'Test Client', reply: () => {} },
      peerB._rpcServices(),
    );

    const internalRes = await fetch(`http://127.0.0.1:${peerB.port}/internal/settings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Secret': peerB.auth.state.ipcSecret,
      },
      body: JSON.stringify({
        approvalMode: 'turbo',
        allowRemoteUpdate: true,
        repoDir: '/tmp/repo',
        cloudflareEdgeSecret: 'super-secret',
      }),
    });
    assert.equal(internalRes.status, 200);

    assert.equal(
      capturedBroadcasts.length,
      3,
      `Expected 3 settings.updated broadcasts, got ${capturedBroadcasts.length}`,
    );
    for (let i = 0; i < capturedBroadcasts.length; i += 1) {
      const payload = capturedBroadcasts[i];
      for (const field of sensitiveFields) {
        assert.equal(
          Object.hasOwn(payload, field),
          false,
          `settings.updated broadcast #${i} leaked sensitive field: ${field}`,
        );
      }
    }
  } finally {
    peerB.broadcast = origBroadcast;
    peerB.auth.updateSettings({
      allowRemoteUpdate: false,
      repoDir: '',
      cloudflareEdgeSecret: '',
    });
  }

  // #7.3 Fail-closed remote update: allowRemoteUpdate=false
  const selfUpDisabled = await ipcA.callRpc('host.self_update', {});
  assert.equal(selfUpDisabled.payload.ok, false);
  assert.match(selfUpDisabled.payload.error, /disabled|not configured/i);

  const peerUpDisabled = await ipcA.callRpc('peers.update', { peerId: peerBId });
  assert.equal(peerUpDisabled.type, 'peers.update.result');
  assert.equal(peerUpDisabled.payload.ok, false);
  assert.match(peerUpDisabled.payload.error, /disabled|not configured/i);

  // #7.4 Fail-closed remote update: allowRemoteUpdate=true with invalid repoDir
  peerB.auth.updateSettings({ allowRemoteUpdate: true, repoDir: join(tmp, 'does-not-exist') });
  const peerUpBadRepo = await ipcA.callRpc('peers.update', { peerId: peerBId });
  assert.equal(peerUpBadRepo.payload.ok, false);
  assert.match(peerUpBadRepo.payload.error, /disabled|not configured/i);
  assert.equal(peerB.getBridgeHealth().canRemoteUpdate, false);

  // #7.5 Fail-closed remote update: valid monorepo structure but dirty git working tree
  const dirtyRepo = join(tmp, 'dirty-monorepo');
  mkdirSync(join(dirtyRepo, 'scripts'), { recursive: true });
  initTempGitRepo(dirtyRepo);
  writeFileSync(
    join(dirtyRepo, 'package.json'),
    JSON.stringify({ name: 'antigravity-remote-monorepo' }),
    'utf-8',
  );
  writeFileSync(join(dirtyRepo, 'scripts', 'install-agy-plugin.mjs'), 'export {};\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: dirtyRepo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init monorepo'], { cwd: dirtyRepo, stdio: 'pipe' });
  // Make working tree dirty
  writeFileSync(join(dirtyRepo, 'dirty.txt'), 'uncommitted change\n', 'utf-8');

  peerB.auth.updateSettings({ allowRemoteUpdate: true, repoDir: dirtyRepo });
  assert.equal(peerB.getBridgeHealth().canRemoteUpdate, true);
  const peerUpDirty = await ipcA.callRpc('peers.update', { peerId: peerBId });
  assert.equal(peerUpDirty.type, 'peers.update.result');
  assert.equal(peerUpDirty.payload.ok, false);
  assert.match(peerUpDirty.payload.error, /Dirty working tree/i);

  // #7.6 Fail-closed remote update: foreign package.json.name
  const foreignRepo = join(tmp, 'foreign-monorepo');
  mkdirSync(join(foreignRepo, 'scripts'), { recursive: true });
  initTempGitRepo(foreignRepo);
  writeFileSync(
    join(foreignRepo, 'package.json'),
    JSON.stringify({ name: 'totally-different-package' }),
    'utf-8',
  );
  writeFileSync(join(foreignRepo, 'scripts', 'install-agy-plugin.mjs'), 'export {};\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: foreignRepo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init foreign repo'], { cwd: foreignRepo, stdio: 'pipe' });

  peerB.auth.updateSettings({ allowRemoteUpdate: true, repoDir: foreignRepo });
  assert.equal(peerB.getBridgeHealth().canRemoteUpdate, false);
  const foreignUpdateRes = await peerB.runSelfUpdate();
  assert.equal(foreignUpdateRes.ok, false);
  assert.match(foreignUpdateRes.error, /disabled|not configured/i);

  // #7.7 runSelfUpdate() rejects concurrent invocation while _updateInProgress is true
  peerB.auth.updateSettings({ allowRemoteUpdate: true, repoDir: dirtyRepo });
  peerB._updateInProgress = true;
  try {
    const busyRes = await peerB.runSelfUpdate();
    assert.equal(busyRes.ok, false);
    assert.match(busyRes.error, /already in progress/i);
  } finally {
    peerB._updateInProgress = false;
  }
});
