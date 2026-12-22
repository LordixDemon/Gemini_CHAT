import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  BridgeIpcClient,
  BridgeServer,
  discoverLanBridges,
  makeFederatedId,
  parseFederatedId,
} from '@agy-remote/bridge-core';
import { createMcpServerHandler } from '../apps/agy-plugin/mcp/remote-bridge-mcp.mjs';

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

test('Federated ID codecs makeFederatedId and parseFederatedId handle local and remote IDs cleanly', () => {
  const fid = makeFederatedId('mach_win1', '11111111-1111-1111-1111-111111111111');
  assert.equal(fid, 'peer:mach_win1:11111111-1111-1111-1111-111111111111');
  assert.equal(makeFederatedId('mach_win1', fid), fid); // idempotent

  const parsed = parseFederatedId(fid);
  assert.deepEqual(parsed, {
    peerId: 'mach_win1',
    remoteId: '11111111-1111-1111-1111-111111111111',
  });
  assert.equal(parseFederatedId('11111111-1111-1111-1111-111111111111'), null);
  assert.equal(parseFederatedId('peer:onlyone'), null);
});

test('E2E LAN Peer Federation (2 live BridgeServers, UDP discovery, bidirectional anti-loop, proxied images/artifacts/approvals/terminal, and MCP server)', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-fed-e2e-'));
  let hubA = null;
  let peerB = null;

  try {
    const brainA = join(tmp, 'brainA');
    const brainB = join(tmp, 'brainB');
    const wsA = join(tmp, 'wsA');
    const wsB = join(tmp, 'wsB');
    const stateA = join(tmp, 'stateA');
    const stateB = join(tmp, 'stateB');
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    const convA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const convB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const logsA = join(brainA, convA, '.system_generated', 'logs');
    const logsB = join(brainB, convB, '.system_generated', 'logs');
    mkdirSync(logsA, { recursive: true });
    mkdirSync(logsB, { recursive: true });

    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de' +
        '0000000c49444154789c636060600000000400012734270a0000000049454e44ae426082',
      'hex',
    );
    const imgPathB = join(brainB, convB, 'remote_shot.png');
    writeFileSync(imgPathB, pngBytes);
    writeFileSync(join(brainB, convB, 'report.md'), '# Remote Windows Report\n\n![Shot](remote_shot.png)\n');
    writeFileSync(join(wsB, 'hello.txt'), 'remote workspace file');

    writeFileSync(
      join(logsA, 'transcript.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', content: 'Local Mac Chat', step_index: 0 }) + '\n',
    );
    writeFileSync(
      join(logsB, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', content: `Workspace: ${wsB}\nRemote Windows Chat`, step_index: 0 }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: 'Working on Windows GPU build!',
          model: 'gemini-4-neon-high',
          step_index: 1,
        }),
        JSON.stringify({
          type: 'GENERIC',
          content: '',
          step_index: 2,
          media: [{ mime_type: 'image/png', uri: `file://${imgPathB}` }],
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
      discoveryPort: 0, // Bind ephemeral UDP port to test real UDP LAN discovery
      enableMdns: false,
      autoReconnectPeers: false,
      approvalTimeoutMs: 10_000,
    });
    peerB.auth.state.machineName = 'Windows-RTX-PC';

    await hubA.start();
    await peerB.start();

    // 1. UDP Discovery finds peerB's live beacon
    const udpPortB = peerB.beacon.boundUdpPort;
    assert.ok(udpPortB > 0);
    const discovered = await discoverLanBridges({
      timeoutMs: 500,
      udpPort: udpPortB,
      excludeMachineId: hubA.auth.state.machineId,
      extraTargets: ['127.0.0.1'],
    });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].machineId, peerB.auth.state.machineId);
    assert.equal(discovered[0].machineName, 'Windows-RTX-PC');

    // 2. Reject self-pairing
    const selfPair = await hubA.peers.pairPeer({
      lanUrl: `http://127.0.0.1:${hubA.port}`,
      pin: hubA.auth.getPairingInfo().pin,
    });
    assert.equal(selfPair.ok, false);

    // 3. Pair Hub A -> Peer B via Peer B's one-time 6-digit PIN
    const pairRes = await hubA.peers.pairPeer({
      lanUrl: `http://127.0.0.1:${peerB.port}`,
      pin: peerB.auth.getPairingInfo().pin,
    });
    assert.equal(pairRes.ok, true, pairRes.error);
    assert.equal(pairRes.peer.machineName, 'Windows-RTX-PC');

    // Wait until Hub A receives Peer B's initial snapshot with convB
    const fedConvId = makeFederatedId(peerB.auth.state.machineId, convB);
    await waitFor(() =>
      hubA._getMergedSessions(20, true).some((s) => s.id === fedConvId),
    );

    const mergedOnA = hubA._getMergedSessions(20, true);
    assert.equal(mergedOnA.length, 2);
    const remoteSummary = mergedOnA.find((s) => s.id === fedConvId);
    assert.equal(remoteSummary.isRemotePeer, true);
    assert.equal(remoteSummary.hostName, 'Windows-RTX-PC');
    assert.equal(remoteSummary.model, 'gemini-4-neon-high');

    // 4. Bidirectional anti-loop check: Pair Peer B -> Hub A as well!
    const pairBack = await peerB.peers.pairPeer({
      lanUrl: `http://127.0.0.1:${hubA.port}`,
      pin: hubA.auth.getPairingInfo().pin,
    });
    assert.equal(pairBack.ok, true, pairBack.error);
    const fedConvA = makeFederatedId(hubA.auth.state.machineId, convA);
    await waitFor(() =>
      peerB._getMergedSessions(20, true).some((s) => s.id === fedConvA),
    );
    // Peer B must see ONLY [convB (local), peer:hubA:convA (remote)] — NO duplicate echo of convB!
    const mergedOnB = peerB._getMergedSessions(20, true);
    assert.equal(mergedOnB.length, 2);
    assert.equal(
      mergedOnB.filter((s) => s.id.includes(convB)).length,
      1,
      'Anti-loop must prevent Peer B from seeing its own convB re-federated back from Hub A',
    );

    // 5. Mobile HTTP binary image proxy via Hub A -> Peer B
    const mobPair = hubA.auth.pairDevice({
      pin: hubA.auth.getPairingInfo().pin,
      deviceName: 'Phone on Mac',
      platform: 'android',
    });
    const imgHttpRes = await fetch(
      `http://127.0.0.1:${hubA.port}/api/mobile/image?path=remote_shot.png&conversationId=${encodeURIComponent(fedConvId)}`,
      { headers: { Authorization: `Bearer ${mobPair.deviceToken}` } },
    );
    assert.equal(imgHttpRes.status, 200);
    assert.equal(imgHttpRes.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await imgHttpRes.arrayBuffer()), pngBytes);

    // 6. Test BridgeIpcClient + MCP Server controlling Peer B through Hub A as if local!
    const ipcA = new BridgeIpcClient({
      port: hubA.port,
      ipcSecret: hubA.auth.state.ipcSecret,
      stateDir: stateA,
    });
    const mcp = createMcpServerHandler(async () => ipcA);

    const initResp = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(initResp.result.serverInfo.name, 'antigravity-remote-lan');

    const toolsResp = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.ok(toolsResp.result.tools.length >= 12);

    // MCP: list sessions filtered by hostName
    const listResp = await mcp({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'remote_list_sessions', arguments: { peerId: 'Windows-RTX' } },
    });
    const listed = JSON.parse(listResp.result.content[0].text);
    assert.equal(listed.count, 1);
    assert.equal(listed.sessions[0].conversationId, fedConvId);

    // MCP: read remote session detail
    const detailResp = await mcp({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'remote_get_session', arguments: { conversationId: fedConvId } },
    });
    const detail = JSON.parse(detailResp.result.content[0].text);
    assert.equal(detail.summary.id, fedConvId);
    assert.equal(detail.steps.length, 3);
    assert.equal(detail.steps[2].media[0].fileName, 'remote_shot.png');

    // MCP: read remote Markdown artifact
    const mdResp = await mcp({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'remote_read_artifact',
        arguments: { conversationId: fedConvId, fileNameOrPath: 'report.md' },
      },
    });
    assert.ok(mdResp.result.content[0].text.includes('Remote Windows Report'));

    // MCP: visually read remote PNG image (native MCP image block!)
    const imgMcpResp = await mcp({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'remote_read_artifact',
        arguments: { conversationId: fedConvId, fileNameOrPath: 'remote_shot.png' },
      },
    });
    assert.equal(imgMcpResp.result.isError, false);
    const imgBlock = imgMcpResp.result.content.find((c) => c.type === 'image');
    assert.ok(imgBlock);
    assert.equal(imgBlock.mimeType, 'image/png');
    assert.deepEqual(Buffer.from(imgBlock.data, 'base64'), pngBytes);

    // MCP: run chunked WS RPC `session.image` through Hub A -> Peer B (simulating Cloudflare Edge)
    const chunkRes = await ipcA.callRpc('session.image', {
      conversationId: fedConvId,
      path: 'remote_shot.png',
      chunkIndex: 0,
      chunkSize: 1024,
    });
    assert.equal(chunkRes.ok, true);
    assert.deepEqual(Buffer.from(chunkRes.payload.base64Data, 'base64'), pngBytes);

    // MCP: execute terminal command on Peer B
    const termResp = await mcp({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'remote_workspace_and_terminal',
        arguments: { action: 'exec', conversationId: fedConvId, command: 'echo hello_from_peer_b' },
      },
    });
    const termData = JSON.parse(termResp.result.content[0].text);
    assert.equal(termData.exitCode, 0);
    assert.ok(termData.output.includes('hello_from_peer_b'));

    // MCP: live PreToolUse approval raised on Peer B -> visible & approved through Hub A!
    const hookPromise = peerB.approvals.evaluateHook({
      conversationId: convB,
      cwd: wsB,
      toolCall: { name: 'run_command', args: { CommandLine: 'echo deploy_gpu' } },
    });
    const fedApr = await waitFor(() =>
      hubA.peers.listFederatedApprovals().find((a) => a.conversationId === fedConvId),
    );
    assert.equal(fedApr.hostName, 'Windows-RTX-PC');

    const aprResp = await mcp({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'remote_approvals_and_questions',
        arguments: { action: 'approve', id: fedApr.id },
      },
    });
    assert.equal(aprResp.result.isError, false);
    const hookDecision = await hookPromise;
    assert.equal(hookDecision.decision, 'allow');
  } finally {
    if (hubA) await hubA.stop().catch(() => {});
    if (peerB) await peerB.stop().catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('VS Code extension panel.ts webview inline script has zero template-literal syntax errors', async () => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { dirname, join: pathJoin } = await import('node:path');
  const root = pathJoin(dirname(fileURLToPath(import.meta.url)), '..');
  const panelSrc = readFileSync(pathJoin(root, 'apps/vscode-extension/src/panel.ts'), 'utf-8');
  const startMarker = 'return `<!doctype html>';
  const startIdx = panelSrc.indexOf(startMarker);
  const endIdx = panelSrc.indexOf('</html>`;', startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const templateExpr = panelSrc.slice(startIdx + 'return '.length, endIdx + '</html>`'.length);
  // Evaluate the exact JS template literal as runtime produces it
  const renderedHtml = new Function(`return ${templateExpr};`)();
  const scriptMatch = renderedHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Webview HTML must contain <script>');
  // Must parse cleanly as valid browser JS
  assert.doesNotThrow(() => new Function(scriptMatch[1]));
});
