import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createEnvelope } from '@agy-remote/protocol';
import {
  AgentDriver,
  ApprovalGate,
  BrainWatcher,
  BridgeServer,
  ScheduleManager,
  WorkspaceOps,
  buildWolMagicPacket,
  computeNextCronRunMs,
  dispatchClientRpc,
  getHostTelemetry,
  inspectAgentEnvironment,
} from '@agy-remote/bridge-core';

test('ApprovalGate per-session approvalMode overrides global mode and turbo flag cleanly', async () => {
  const gate = new ApprovalGate({
    getMode: () => 'ask-mobile',
    hasActiveMobileClients: () => false,
  });

  gate.markConversationTurbo('conv-1');
  assert.equal(gate.getSessionApprovalMode('conv-1'), 'turbo');
  let res = await gate.evaluateHook({
    conversationId: 'conv-1',
    toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf /tmp/x' } },
  });
  assert.equal(res.decision, 'allow');

  // Override conv-1 specifically to observe -> stops auto-allow in turbo
  gate.setSessionApprovalMode('conv-1', 'observe');
  assert.equal(gate.getSessionApprovalMode('conv-1'), 'observe');
  res = await gate.evaluateHook({
    conversationId: 'conv-1',
    toolCall: { name: 'run_command', args: { CommandLine: 'echo hi' } },
  });
  assert.equal(res.decision, 'ask');

  // Reset to default clears override
  gate.setSessionApprovalMode('conv-1', 'default');
  assert.equal(gate.getSessionApprovalMode('conv-1'), '');
});

test('BrainWatcher tracks cumulative/context tokens and parent-child subagent mapping', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-bw-roadmap-'));
  try {
    const brainRoot = join(tmp, 'antigravity', 'brain');
    const parentId = '11111111-1111-1111-1111-111111111111';
    const subId = '22222222-2222-2222-2222-222222222222';

    const parentLogs = join(brainRoot, parentId, '.system_generated', 'logs');
    const subLogs = join(brainRoot, subId, '.system_generated', 'logs');
    mkdirSync(parentLogs, { recursive: true });
    mkdirSync(subLogs, { recursive: true });

    writeFileSync(
      join(parentLogs, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'Analyze repo', step_index: 0 }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: 'Spawning subagent',
          model: 'MODEL_PLACEHOLDER_M26',
          input_tokens: 12000,
          output_tokens: 450,
          cache_read_input_tokens: 4000,
          tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Reader' } }],
          step_index: 1,
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          content: `Subagent launched: {"conversationId":"${subId}"}`,
          step_index: 2,
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: 'Done!',
          model: 'MODEL_PLACEHOLDER_M26',
          input_tokens: 18000,
          output_tokens: 600,
          cache_read_tokens: 8000,
          step_index: 3,
        }),
      ].join('\n') + '\n',
    );

    writeFileSync(
      join(subLogs, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'Subagent task prompt', step_index: 0 }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Subagent findings', step_index: 1 }),
      ].join('\n') + '\n',
    );

    const bw = new BrainWatcher({ brainRoots: [brainRoot] });
    bw.scanNow(false);

    const sessions = bw.listSessions(20);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].id, parentId);
    assert.equal(sessions[0].subagentCount, 1);
    assert.deepEqual(sessions[0].tokens, {
      input: 30000,
      output: 1050,
      cacheRead: 12000,
      contextTokens: 26000,
      contextLimit: 1_000_000,
    });

    const subs = bw.listSubagents(parentId);
    assert.equal(subs.length, 1);
    assert.equal(subs[0].id, subId);
    assert.equal(subs[0].parentId, parentId);

    const detail = bw.getSessionDetail(parentId);
    assert.equal(detail.subagents.length, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('WorkspaceOps.searchFiles ranks exact/prefix matches and skips ignored dirs', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-ws-search-'));
  try {
    mkdirSync(join(tmp, 'src'), { recursive: true });
    mkdirSync(join(tmp, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(tmp, 'src', 'chat_view.dart'), '// chat');
    writeFileSync(join(tmp, 'src', 'chat_step_cards.dart'), '// cards');
    writeFileSync(join(tmp, 'node_modules', 'pkg', 'chat_noise.js'), '// noise');

    const ops = new WorkspaceOps({ getDefaultWorkspace: () => tmp });
    const res = ops.searchFiles('chat_', tmp, 10);
    assert.equal(res.ok, true);
    assert.equal(res.files.length, 2);
    assert.ok(res.files.every((f) => !f.path.includes('node_modules')));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('AgentDriver manages queued messages CRUD & dispatchClientRpc exposes new endpoints', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-drv-queue-'));
  try {
    const drv = new AgentDriver({
      defaultWorkspace: tmp,
      agentApiPath: 'nonexistent-agentapi-bin-xyz',
      agyPath: false,
      stateDir: tmp,
    });
    const sent = await drv.sendMessage('conv-q', 'Initial queued prompt');
    assert.equal(sent.delivery, 'queued');

    let list = drv.listQueuedMessages('conv-q');
    assert.equal(list.length, 1);
    assert.equal(list[0].prompt, 'Initial queued prompt');

    const updated = drv.updateQueuedMessage(list[0].id, 'Edited prompt');
    assert.equal(updated.prompt, 'Edited prompt');

    const replies = [];
    await dispatchClientRpc(
      createEnvelope('queue.list', { conversationId: 'conv-q' }, 'req_1'),
      { deviceName: 'TestPhone', reply: (env) => replies.push(env) },
      { brain: null, driver: drv, approvals: null, auth: null, broadcast: () => {}, onStatusChanged: () => {} },
    );
    assert.equal(replies[0].type, 'queue.list.result');
    assert.equal(replies[0].payload.items[0].prompt, 'Edited prompt');

    const canceled = drv.cancelQueuedMessage(list[0].id);
    assert.equal(canceled.ok, true);
    assert.equal(drv.listQueuedMessages('conv-q').length, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('ScheduleManager, HostTelemetry, WoL packet builder, and Environment Inspector work cleanly', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-sched-'));
  try {
    let executed = 0;
    const mgr = new ScheduleManager({
      stateDir: tmp,
      executeTask: async (task) => {
        executed += 1;
        return { ok: true, conversationId: `conv-${task.id}` };
      },
    });
    const task = mgr.create({
      name: 'Morning Audit',
      prompt: 'Check git status & tests',
      intervalMinutes: 15,
    });
    assert.ok(task.id.startsWith('sch_'));
    assert.equal(mgr.list().length, 1);
    assert.ok(computeNextCronRunMs('*/5 * * * *') > Date.now());

    const runRes = await mgr.runNow(task.id);
    assert.equal(runRes.ok, true);
    assert.equal(executed, 1);
    mgr.toggle(task.id, false);
    assert.equal(mgr.list()[0].enabled, false);
    assert.equal(mgr.remove(task.id), true);

    const { packet, normalizedMac } = buildWolMagicPacket('aa-bb-cc-dd-ee-ff');
    assert.equal(normalizedMac, 'AA:BB:CC:DD:EE:FF');
    assert.equal(packet.length, 102);

    const telem = await getHostTelemetry({ includeBattery: false });
    assert.equal(telem.ok, true);
    assert.ok(telem.totalMemBytes > 0);
    assert.ok(telem.cpuCount >= 1);

    const geminiDir = join(tmp, 'gemini');
    mkdirSync(join(geminiDir, 'config', 'skills', 'demo-skill'), { recursive: true });
    writeFileSync(
      join(geminiDir, 'config', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          demoMcp: { command: 'node', args: ['srv.js'], env: { SECRET_API_KEY: 'super-secret' } },
        },
      }),
    );
    writeFileSync(
      join(geminiDir, 'config', 'skills', 'demo-skill', 'SKILL.md'),
      '---\nname: Demo Skill\ndescription: Helps test inspection\n---\nBody\n',
    );
    const envInfo = inspectAgentEnvironment({ geminiDir });
    assert.equal(envInfo.mcpServers.length, 1);
    assert.equal(envInfo.mcpServers[0].name, 'demoMcp');
    assert.deepEqual(envInfo.mcpServers[0].envKeys, ['SECRET_API_KEY']);
    assert.ok(!JSON.stringify(envInfo).includes('super-secret'));
    assert.equal(envInfo.skills[0].name, 'Demo Skill');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('BrainWatcher media parsing, artifact image listing, chunked WS session.image RPC, and LAN HTTP image route', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-img-test-'));
  let srv = null;
  try {
    const brainRoot = join(tmp, 'brain');
    const convId = '55555555-5555-5555-5555-555555555555';
    const convDir = join(brainRoot, convId);
    const logsDir = join(convDir, '.system_generated', 'logs');
    const wsDir = join(tmp, 'workspace');
    const uploadDir = join(wsDir, '.antigravity-uploads');
    const outsideDir = join(tmp, 'outside');
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(uploadDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    // Valid minimal binary payload masquerading as PNG (> 40 bytes to exercise multi-chunk)
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de' +
        '0000000c49444154789c636060600000000400012734270a0000000049454e44ae426082',
      'hex',
    );
    const artPngPath = join(convDir, 'render_preview.png');
    const uploadJpgPath = join(uploadDir, 'phone_shot.jpg');
    const secretOutsidePng = join(outsideDir, 'secret.png');
    const secretTextInConv = join(convDir, 'notes.txt');
    writeFileSync(artPngPath, pngBytes);
    writeFileSync(uploadJpgPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    writeFileSync(secretOutsidePng, pngBytes);
    writeFileSync(secretTextInConv, 'not an image');
    writeFileSync(join(convDir, 'walkthrough.md'), '# Walkthrough\n\n![Preview](render_preview.png)\n');

    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: `Workspace: ${wsDir}\nShow screenshot: ${uploadJpgPath}`,
          step_index: 0,
        }),
        JSON.stringify({
          type: 'GENERIC',
          content: '',
          step_index: 1,
          media: [
            {
              mime_type: 'image/png',
              uri: `file://${artPngPath}`,
            },
          ],
        }),
      ].join('\n') + '\n',
    );

    const bw = new BrainWatcher({ brainRoots: [brainRoot] });
    const detail = bw.getSessionDetail(convId);
    assert.ok(detail);
    assert.equal(detail.steps.length, 2);
    assert.equal(detail.steps[1].role, 'assistant');
    assert.equal(detail.steps[1].type, 'GENERATED_MEDIA');
    assert.equal(detail.steps[1].media.length, 1);
    assert.equal(detail.steps[1].media[0].fileName, 'render_preview.png');

    const artNames = detail.artifacts.map((a) => `${a.kind}:${a.fileName}`).sort();
    assert.deepEqual(artNames, ['image:render_preview.png', 'markdown:walkthrough.md']);

    // Multi-chunk WS RPC reassembly
    const replies = [];
    const driver = new AgentDriver({ defaultWorkspace: wsDir, stateDir: join(tmp, 'state') });
    for (let c = 0; ; c++) {
      replies.length = 0;
      await dispatchClientRpc(
        createEnvelope(
          'session.image',
          { path: 'render_preview.png', conversationId: convId, chunkIndex: c, chunkSize: 20 },
          `req-${c}`,
        ),
        { deviceName: 'TestPhone', reply: (env) => replies.push(env) },
        { brain: bw, driver, approvals: null, auth: null, broadcast: () => {}, onStatusChanged: () => {} },
      );
      const res = replies[0].payload;
      assert.equal(res.ok, true);
      assert.equal(res.mimeType, 'image/png');
      assert.equal(res.totalBytes, pngBytes.length);
      if (c === 0) assert.ok(res.totalChunks >= 3);
      if (c === res.totalChunks - 1) break;
    }

    // Reassemble all chunks completely and match bytes
    const assembled = [];
    let totalChunks = 1;
    for (let c = 0; c < totalChunks; c++) {
      replies.length = 0;
      await dispatchClientRpc(
        createEnvelope(
          'session.image',
          { path: `file://${artPngPath}`, conversationId: convId, chunkIndex: c, chunkSize: 24 },
          `reasm-${c}`,
        ),
        { deviceName: 'TestPhone', reply: (env) => replies.push(env) },
        { brain: bw, driver, approvals: null, auth: null, broadcast: () => {}, onStatusChanged: () => {} },
      );
      const res = replies[0].payload;
      totalChunks = res.totalChunks;
      assembled.push(Buffer.from(res.base64Data, 'base64'));
    }
    assert.deepEqual(Buffer.concat(assembled), pngBytes);

    // Security rejections
    assert.equal(
      bw.resolveAllowedImagePath({ path: secretOutsidePng, conversationId: convId, allowedWorkspaces: [wsDir] }).ok,
      false,
    );
    assert.equal(
      bw.resolveAllowedImagePath({ path: secretTextInConv, conversationId: convId, allowedWorkspaces: [wsDir] }).ok,
      false,
    );
    assert.equal(
      bw.resolveAllowedImagePath({ path: '../../outside/secret.png', conversationId: convId, allowedWorkspaces: [wsDir] }).ok,
      false,
    );
    assert.equal(
      bw.resolveAllowedImagePath({ path: uploadJpgPath, conversationId: convId, allowedWorkspaces: [wsDir] }).ok,
      true,
    );

    // LAN HTTP binary endpoint test
    srv = new BridgeServer({
      port: 0,
      host: '127.0.0.1',
      stateDir: join(tmp, 'srv-state'),
      brainRoots: [brainRoot],
      defaultWorkspace: wsDir,
    });
    await srv.start();
    const port = srv.port;
    const pairing = srv.auth.getPairingInfo();
    const { deviceToken } = srv.auth.pairDevice({
      pin: pairing.pin,
      deviceName: 'Pixel Test',
      platform: 'android',
    });

    const unauthRes = await fetch(`http://127.0.0.1:${port}/api/mobile/image?path=${encodeURIComponent(artPngPath)}`);
    assert.equal(unauthRes.status, 401);

    const imgRes = await fetch(
      `http://127.0.0.1:${port}/api/mobile/image?path=${encodeURIComponent('render_preview.png')}&conversationId=${convId}`,
      { headers: { Authorization: `Bearer ${deviceToken}` } },
    );
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
    const fetchedBuf = Buffer.from(await imgRes.arrayBuffer());
    assert.deepEqual(fetchedBuf, pngBytes);

    const forbiddenRes = await fetch(
      `http://127.0.0.1:${port}/api/mobile/image?path=${encodeURIComponent(secretOutsidePng)}`,
      { headers: { Authorization: `Bearer ${deviceToken}` } },
    );
    assert.equal(forbiddenRes.status, 403);
  } finally {
    if (srv) {
      await srv.stop().catch(() => {});
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});
