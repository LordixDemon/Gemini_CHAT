import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:antigravity_remote/models/remote_models.dart';
import 'package:antigravity_remote/screens/cockpit_screen.dart';
import 'package:antigravity_remote/services/bridge_controller.dart';
import 'package:antigravity_remote/services/offline_cache_service.dart';
import 'package:antigravity_remote/theme/telemetry_theme.dart';
import 'package:antigravity_remote/widgets/chat_header_bar.dart';
import 'package:antigravity_remote/widgets/chat_view.dart';
import 'package:antigravity_remote/widgets/connected_devices_sheet.dart';
import 'package:antigravity_remote/widgets/markdown_view.dart';
import 'package:antigravity_remote/widgets/remote_image_view.dart';
import 'package:antigravity_remote/widgets/sessions_view.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _FakeSocket implements RpcSocketTransport {
  final StreamController<dynamic> incoming = StreamController<dynamic>.broadcast();
  final List<Map<String, dynamic>> sent = [];

  @override
  Future<void> get ready => Future<void>.value();

  @override
  Stream<dynamic> get stream => incoming.stream;

  @override
  void send(String data) {
    sent.add(jsonDecode(data) as Map<String, dynamic>);
  }

  void emitServer(String type, Map<String, dynamic> payload, {String? reqId}) {
    incoming.add(
      jsonEncode({
        'v': 'arp.v1',
        'type': type,
        'reqId': ?reqId,
        'ts': DateTime.now().millisecondsSinceEpoch,
        'payload': payload,
      }),
    );
  }

  @override
  Future<void> close([int? code, String? reason]) async {
    await incoming.close();
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  test('Controller tracks live stream chunks, per-session approvalMode, tokens, mentions, schedules, and env', () async {
    final socket = _FakeSocket();
    final ctrl = BridgeController(
      httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
      socketFactory: (_) => socket,
      cacheService: OfflineCacheService(),
      lanScanner: () async => const [],
    );
    addTearDown(ctrl.dispose);

    const machine = SavedMachine(
      machineId: 'm-1',
      machineName: 'MacBook Pro',
      lanUrl: 'http://192.168.1.10:7443',
      cloudflareUrl: '',
      sessionId: 'm-1',
      deviceToken: 'tok-1',
      lastConnectedAtMs: 1000,
    );
    ctrl.savedMachines = [machine];
    await ctrl.connectToMachine(machine);

    socket.emitServer('host.snapshot', {
      'machineId': 'm-1',
      'machineName': 'MacBook Pro',
      'approvalMode': 'ask-mobile',
      'sessionApprovalModes': {'conv-1': 'turbo'},
      'macAddresses': ['AA:BB:CC:DD:EE:FF'],
      'sessions': [
        {
          'id': 'conv-1',
          'title': 'Roadmap Task',
          'status': 'working',
          'stepCount': 4,
          'lastActivity': 'Editing code',
          'artifactCount': 1,
          'updatedAtMs': 2000,
          'subagentCount': 2,
          'tokens': {
            'input': 10000,
            'output': 500,
            'cacheRead': 2000,
            'contextTokens': 12000,
            'contextLimit': 1000000,
          },
        },
      ],
    });
    await Future<void>.delayed(Duration.zero);

    expect(ctrl.activeMachine?.macAddress, 'AA:BB:CC:DD:EE:FF');
    expect(ctrl.effectiveApprovalModeFor('conv-1'), 'turbo');
    expect(ctrl.sessions.first.subagentCount, 2);
    expect(ctrl.sessions.first.tokens?.contextTokens, 12000);

    ctrl.openSession('conv-1');
    socket.emitServer('session.stream_chunk', {
      'conversationId': 'conv-1',
      'kind': 'thought',
      'text': 'Analyzing files...',
    });
    socket.emitServer('session.stream_chunk', {
      'conversationId': 'conv-1',
      'kind': 'message',
      'text': 'Working on it.',
    });
    await Future<void>.delayed(Duration.zero);
    expect(ctrl.activeLiveStream?.thinking, 'Analyzing files...');
    expect(ctrl.activeLiveStream?.message, 'Working on it.');

    // Delta flush clears ephemeral live stream
    socket.emitServer('session.steps_delta', {
      'conversationId': 'conv-1',
      'steps': [
        {'seq': 0, 'stepIndex': 0, 'role': 'assistant', 'status': 'DONE', 'thinking': '', 'content': 'Done!', 'toolCalls': const []},
      ],
    });
    await Future<void>.delayed(Duration.zero);
    expect(ctrl.activeLiveStream, isNull);

    // Per-session approvalMode update
    ctrl.setSessionApprovalMode('conv-1', 'observe');
    expect(ctrl.effectiveApprovalModeFor('conv-1'), 'observe');
    expect(socket.sent.any((e) => e['type'] == 'session.set_approval_mode'), isTrue);

    // Mentions
    ctrl.searchWorkspaceFiles('chat');
    socket.emitServer('workspace.search_files.result', {
      'files': [
        {'path': 'lib/widgets/chat_view.dart', 'name': 'chat_view.dart', 'isDir': false},
      ],
    });
    await Future<void>.delayed(Duration.zero);
    expect(ctrl.mentionSuggestions.length, 1);

    // Environment & host telemetry
    ctrl.refreshAgentEnvironment();
    socket.emitServer('env.list.result', {
      'ok': true,
      'mcpServers': [
        {'name': 'dart-mcp-server', 'command': 'dart', 'transport': 'stdio', 'disabled': false, 'envKeys': const []},
      ],
      'plugins': const [],
      'skills': const [],
      'rules': const [],
    });
    await Future<void>.delayed(Duration.zero);
    expect(ctrl.agentEnvironment?.mcpServers.first.name, 'dart-mcp-server');

    // Markdown TOC extractor skips headings inside fenced code blocks
    final headings = extractMarkdownHeadings('# Overview\n```md\n# Code Comment\n```\n## Details\n');
    expect(headings.length, 2);
    expect(headings[0].text, 'Overview');
    expect(headings[1].text, 'Details');
  });

  testWidgets('CockpitScreen renders split-view tablet layout at >=840px width and hides bottom bar', (tester) async {
    final socket = _FakeSocket();
    final ctrl = BridgeController(
      httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
      socketFactory: (_) => socket,
      cacheService: OfflineCacheService(),
      lanScanner: () async => const [],
    );
    addTearDown(ctrl.dispose);

    const machine = SavedMachine(
      machineId: 'm-wide',
      machineName: 'Mac Studio',
      lanUrl: 'http://192.168.1.20:7443',
      cloudflareUrl: '',
      sessionId: 'm-wide',
      deviceToken: 'tok-w',
      lastConnectedAtMs: 1000,
    );
    ctrl.savedMachines = [machine];
    ctrl.activeMachine = machine;
    ctrl.phase = ConnectionPhase.connected;
    ctrl.sessions = [
      const SessionSummary(
        id: 'conv-wide',
        title: 'Tablet Split Session',
        status: 'idle',
        stepCount: 2,
        lastActivity: 'Idle',
        artifactCount: 0,
        updatedAtMs: 3000,
      ),
    ];

    tester.view.physicalSize = const Size(1100, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    await tester.pumpWidget(
      MaterialApp(
        theme: buildTelemetryTheme(),
        home: CockpitScreen(controller: ctrl),
      ),
    );
    await tester.pump();

    expect(find.byType(SessionsView), findsOneWidget);
    expect(find.byType(AgentChatView), findsOneWidget);
    expect(find.text('Tablet Split Session'), findsOneWidget);
  });

  test('TelemetryFormatters.compactConnectionError and connectToMachine(preserveError: true)', () async {
    expect(
      TelemetryFormatters.compactConnectionError(
        'Ошибка WebSocket: WebSocketChannelException: SocketException: Connection refused (OS Error: Connection refused, errno = 111)',
      ),
      'Сервер на ПК не отвечает (порт закрыт)',
    );

    final ctrl = BridgeController(
      httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
      socketFactory: (_) => _FakeSocket(),
      cacheService: OfflineCacheService(),
      lanScanner: () async => const [],
    );
    addTearDown(ctrl.dispose);

    const m1 = SavedMachine(
      machineId: 'm-pc',
      machineName: 'DESKTOP-A25J4HA',
      lanUrl: 'http://192.168.3.155:7443',
      cloudflareUrl: '',
      sessionId: 'm-pc',
      deviceToken: 'tok-1',
      lastConnectedAtMs: 1000,
    );
    ctrl.savedMachines = [m1];
    ctrl.activeMachine = m1;
    ctrl.lastError = 'SocketException: Connection refused';
    final f = ctrl.connectToMachine(m1, preserveError: true);
    expect(ctrl.lastError, 'SocketException: Connection refused');
    await f;
    expect(ctrl.lastError, isNull);
  });

  testWidgets('ConnectedDevicesSheet puts Quick Switcher first with zero vertical shift on error', (tester) async {
    final ctrl = BridgeController(
      httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
      socketFactory: (_) => _FakeSocket(),
      cacheService: OfflineCacheService(),
      lanScanner: () async => const [],
    );
    addTearDown(ctrl.dispose);

    const m1 = SavedMachine(
      machineId: 'm-pc',
      machineName: 'DESKTOP-A25J4HA',
      lanUrl: 'http://192.168.3.155:7443',
      cloudflareUrl: '',
      sessionId: 'm-pc',
      deviceToken: 'tok-1',
      lastConnectedAtMs: 1000,
    );
    const m2 = SavedMachine(
      machineId: 'm-mac',
      machineName: 'M4s-MacBook-Pro',
      lanUrl: 'http://192.168.1.10:7443',
      cloudflareUrl: '',
      sessionId: 'm-mac',
      deviceToken: 'tok-2',
      lastConnectedAtMs: 900,
    );
    ctrl.savedMachines = [m1, m2];
    ctrl.activeMachine = m1;
    ctrl.phase = ConnectionPhase.disconnected;
    ctrl.lastError = 'SocketException: Connection refused';

    await tester.pumpWidget(
      MaterialApp(
        theme: buildTelemetryTheme(),
        home: Scaffold(
          body: Builder(
            builder: (ctx) => ElevatedButton(
              onPressed: () => showConnectedDevicesSheet(ctx, ctrl),
              child: const Text('Open'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('Open'));
    await tester.pumpAndSettle();

    expect(find.text('БЫСТРОЕ ПЕРЕКЛЮЧЕНИЕ'), findsOneWidget);
    expect(find.text('Сервер на ПК не отвечает (порт закрыт)'), findsOneWidget);
    final macTopWithError = tester.getTopLeft(find.text('M4s-MacBook-Pro')).dy;

    ctrl.clearError();
    await tester.pump();
    final macTopWithoutError = tester.getTopLeft(find.text('M4s-MacBook-Pro')).dy;

    expect(macTopWithoutError, equals(macTopWithError));
  });

  test('Remote image models parse media & uploaded paths cleanly', () {
    final step = AgentStep.fromJson({
      'seq': 4,
      'stepIndex': 4,
      'role': 'assistant',
      'status': 'DONE',
      'content': '',
      'media': [
        {
          'uri': 'file:///Users/m4/.gemini/antigravity/brain/conv-1/preview.jpg',
          'path': '/Users/m4/.gemini/antigravity/brain/conv-1/preview.jpg',
          'fileName': 'preview.jpg',
          'mimeType': 'image/jpeg',
        },
      ],
    });
    expect(step.media.length, 1);
    expect(step.media.first.fileName, 'preview.jpg');
    expect(step.media.first.mimeType, 'image/jpeg');

    final imgArt = ArtifactInfo.fromJson({
      'fileName': 'after_1.png',
      'kind': 'image',
      'mimeType': 'image/png',
      'sizeBytes': 12345,
    });
    expect(imgArt.isImage, isTrue);

    final mdArt = ArtifactInfo.fromJson({'fileName': 'walkthrough.md', 'sizeBytes': 800});
    expect(mdArt.isImage, isFalse);

    final extracted = extractUploadedImageItems(
      '[Прикреплено с телефона]\n- Изображение `shot.jpg`: `/Users/m4/Gemini_CHAT/.antigravity-uploads/123_shot.jpg`',
    );
    expect(extracted.length, 1);
    expect(extracted.first.path, '/Users/m4/Gemini_CHAT/.antigravity-uploads/123_shot.jpg');
  });

  test('BridgeController.fetchImageBytes uses LAN HTTP fast path and chunked WS RPC over Edge', () async {
    // 1x1 transparent PNG
    final validPngBytes = base64Decode(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    );
    var httpHits = 0;
    late _FakeSocket fakeSock;
    final ctrl = BridgeController(
      httpClient: MockClient((req) async {
        if (req.url.path == '/api/mobile/image') {
          httpHits++;
          expect(req.headers['Authorization'], 'Bearer tok-img');
          expect(req.url.queryParameters['path'], 'shot_lan.png');
          return http.Response.bytes(validPngBytes, 200, headers: {'content-type': 'image/png'});
        }
        return http.Response('{"ok":true}', 200);
      }),
      socketFactory: (_) {
        fakeSock = _FakeSocket();
        return fakeSock;
      },
      cacheService: OfflineCacheService(),
      lanScanner: () async => const [],
    );
    addTearDown(ctrl.dispose);

    const m = SavedMachine(
      machineId: 'm-img',
      machineName: 'Mac',
      lanUrl: 'http://192.168.1.5:7443',
      cloudflareUrl: 'https://edge.workers.dev',
      sessionId: 'm-img',
      deviceToken: 'tok-img',
      lastConnectedAtMs: 1000,
    );
    ctrl.savedMachines = [m];
    ctrl.activeMachine = m;
    await ctrl.connectToMachine(m);

    // LAN HTTP path + in-memory cache hit
    ctrl.activeTransport = 'LAN';
    ctrl.phase = ConnectionPhase.connected;
    final b1 = await ctrl.fetchImageBytes('shot_lan.png', conversationId: 'conv-1');
    final b2 = await ctrl.fetchImageBytes('shot_lan.png', conversationId: 'conv-1');
    expect(b1, equals(validPngBytes));
    expect(b2, equals(validPngBytes));
    expect(httpHits, 1);

    // Cloudflare Edge chunked WS RPC path (2 chunks)
    ctrl.activeTransport = 'CF EDGE';
    final split = validPngBytes.length ~/ 2;
    final c0 = base64Encode(validPngBytes.sublist(0, split));
    final c1 = base64Encode(validPngBytes.sublist(split));

    final future = ctrl.fetchImageBytes('/Users/m4/edge_pic.png', conversationId: 'conv-1');
    await Future<void>.delayed(Duration.zero);
    final req0 = fakeSock.sent.lastWhere((e) => e['type'] == 'session.image');
    expect((req0['payload'] as Map)['chunkIndex'], 0);
    fakeSock.emitServer('session.image.result', {
      'ok': true,
      'path': '/Users/m4/edge_pic.png',
      'fileName': 'edge_pic.png',
      'mimeType': 'image/png',
      'totalBytes': validPngBytes.length,
      'chunkIndex': 0,
      'totalChunks': 2,
      'base64Data': c0,
    }, reqId: req0['reqId'] as String);

    await Future<void>.delayed(Duration.zero);
    final req1 = fakeSock.sent.lastWhere((e) => e['type'] == 'session.image');
    expect((req1['payload'] as Map)['chunkIndex'], 1);
    fakeSock.emitServer('session.image.result', {
      'ok': true,
      'path': '/Users/m4/edge_pic.png',
      'fileName': 'edge_pic.png',
      'mimeType': 'image/png',
      'totalBytes': validPngBytes.length,
      'chunkIndex': 1,
      'totalChunks': 2,
      'base64Data': c1,
    }, reqId: req1['reqId'] as String);

    final edgeBytes = await future;
    expect(edgeBytes, equals(validPngBytes));
  });

  testWidgets('MarkdownBodyView renders images & carousels and opens fullscreen viewer on tap', (tester) async {
    final validPngBytes = base64Decode(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    );
    final ctrl = BridgeController(
      httpClient: MockClient(
        (_) async => http.Response.bytes(validPngBytes, 200, headers: {'content-type': 'image/png'}),
      ),
      socketFactory: (_) => _FakeSocket(),
      cacheService: OfflineCacheService(),
      lanScanner: () async => const [],
    );
    addTearDown(ctrl.dispose);

    const m = SavedMachine(
      machineId: 'm-ui',
      machineName: 'Mac',
      lanUrl: 'http://192.168.1.5:7443',
      cloudflareUrl: '',
      sessionId: 'm-ui',
      deviceToken: 'tok-ui',
      lastConnectedAtMs: 1000,
    );
    ctrl.savedMachines = [m];
    ctrl.activeMachine = m;
    ctrl.activeTransport = 'LAN';
    ctrl.phase = ConnectionPhase.connected;

    const md = '''
# Preview

````carousel
![First Slide](/Users/m4/.gemini/antigravity/brain/conv-1/slide1.png)
<!-- slide -->
![Second Slide](/Users/m4/.gemini/antigravity/brain/conv-1/slide2.png)
````
''';

    await tester.pumpWidget(
      MaterialApp(
        theme: buildTelemetryTheme(),
        home: Scaffold(
          body: SingleChildScrollView(
            child: MarkdownBodyView(
              data: md,
              imageBuilder: (_, target, alt) => RemoteImageThumbnail(
                controller: ctrl,
                path: normalizeMarkdownImageTarget(target),
                caption: alt,
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('First Slide'), findsOneWidget);
    expect(find.text('Second Slide'), findsOneWidget);
    expect(find.byType(Image), findsNWidgets(2));

    await tester.tap(find.text('First Slide'));
    await tester.pumpAndSettle();

    expect(find.byType(InteractiveViewer), findsOneWidget);
    expect(find.text('slide1.png'), findsOneWidget);
  });

  testWidgets('Federated LAN peer sessions render host badge and new chat sends peerId', (tester) async {
    late _FakeSocket fakeSock;
    final ctrl = BridgeController(
      httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
      socketFactory: (_) {
        fakeSock = _FakeSocket();
        return fakeSock;
      },
      cacheService: OfflineCacheService(),
      lanScanner: () async => const [],
    );
    addTearDown(ctrl.dispose);

    const m = SavedMachine(
      machineId: 'm-mac',
      machineName: 'MacBook-Hub',
      lanUrl: 'http://192.168.1.5:7443',
      cloudflareUrl: '',
      sessionId: 'm-mac',
      deviceToken: 'tok-mac',
      lastConnectedAtMs: 1000,
    );
    ctrl.savedMachines = [m];
    ctrl.activeMachine = m;
    await ctrl.connectToMachine(m);

    fakeSock.emitServer('server.hello', {
      'machineId': 'm-mac',
      'machineName': 'MacBook-Hub',
      'lanPeers': [
        {
          'peerId': 'mach_win',
          'machineName': 'DESKTOP-A25J4HA',
          'lanUrl': 'http://192.168.1.50:7443',
          'status': 'connected',
          'latencyMs': 3,
          'sessionCount': 1,
        },
      ],
      'sessions': [
        {
          'id': 'peer:mach_win:conv-win-1',
          'title': 'Windows RTX Training',
          'status': 'working',
          'stepCount': 5,
          'lastActivity': 'Running shader',
          'artifactCount': 1,
          'updatedAtMs': 2000,
          'hostId': 'mach_win',
          'hostName': 'DESKTOP-A25J4HA',
          'isRemotePeer': true,
        },
      ],
    });
    await tester.pump();

    expect(ctrl.connectedLanPeers.length, 1);
    expect(ctrl.sessions.first.isRemotePeer, isTrue);
    expect(ctrl.sessions.first.hostName, 'DESKTOP-A25J4HA');

    await tester.pumpWidget(
      MaterialApp(
        theme: buildTelemetryTheme(),
        home: Scaffold(
          body: SessionsView(
            controller: ctrl,
            onSelectSession: (_) {},
            onStartNewSession: () {},
          ),
        ),
      ),
    );
    await tester.pump();

    expect(find.text('Windows RTX Training'), findsOneWidget);
    expect(find.text('DESKTOP-A25J4HA'), findsOneWidget);

    // Selecting remote LAN peer for a new chat forwards peerId in chat.new RPC
    ctrl.activeConversationId = null;
    ctrl.setNewChatPeerId('mach_win');
    ctrl.sendPrompt('Check GPU utilization');
    final sentNew = fakeSock.sent.lastWhere((e) => e['type'] == 'chat.new');
    expect((sentNew['payload'] as Map)['peerId'], 'mach_win');
  });

  test('BridgeMetricsInfo.fromJson parses real nested host.metrics payload and resets on machine switch', () async {
    final realBackendMetrics = {
      'pid': 4242,
      'nodeVersion': 'v22.13.0',
      'platform': 'darwin',
      'arch': 'arm64',
      'bridgeVersion': '1.0.0',
      'gitCommit': 'abc1234',
      'uptimeSec': 125,
      'memory': {
        'rssBytes': 681574400,
        'heapUsedBytes': 52428800,
        'heapTotalBytes': 83886080,
        'externalBytes': 1024,
        'arrayBuffersBytes': 256,
      },
      'ramAlert': {
        'active': true,
        'rssMb': 650.0,
        'thresholdMb': 600,
      },
      'ws': {
        'mobileLanClients': 2,
        'inboundFederationPeers': 1,
        'edgeMobiles': 3,
        'outboundPeersConnected': 1,
        'outboundPeersTotal': 2,
      },
      'childProcesses': {
        'mdnsPid': 1111,
        'cloudflaredPid': 2222,
        'cloudflaredStatus': 'connected',
      },
      'brain': {
        'cachedSessions': 18,
        'hotSessions': 6,
        'maxHotSessions': 24,
        'activeFsWatchers': 4,
        'lastScanDurationMs': 7,
      },
      'capturedAtMs': 1700000000000,
    };

    final parsed = BridgeMetricsInfo.fromJson(realBackendMetrics);
    expect(parsed.pid, 4242);
    expect(parsed.rssBytes, 681574400);
    expect(parsed.ramAlertActive, isTrue);
    expect(parsed.ramAlertRssMb, 650.0);
    expect(parsed.ramAlertThresholdMb, 600);
    expect(parsed.mobileLanClients, 2);
    expect(parsed.inboundFederationPeers, 1);
    expect(parsed.mdnsPid, 1111);
    expect(parsed.cloudflaredPid, 2222);
    expect(parsed.cloudflaredStatus, 'connected');
    expect(parsed.cachedSessions, 18);
    expect(parsed.hotSessions, 6);
    expect(parsed.maxHotSessions, 24);
    expect(parsed.activeFsWatchers, 4);
    expect(parsed.lastScanDurationMs, 7);

    var socketIdx = 0;
    final sockets = <_FakeSocket>[];
    final ctrl = BridgeController(
      httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
      socketFactory: (_) {
        final s = _FakeSocket();
        sockets.add(s);
        socketIdx++;
        return s;
      },
      cacheService: OfflineCacheService(),
      lanScanner: () async => const [],
    );
    addTearDown(ctrl.dispose);

    const m1 = SavedMachine(
      machineId: 'm-1',
      machineName: 'Mac One',
      lanUrl: 'http://192.168.1.10:7443',
      cloudflareUrl: '',
      sessionId: 'm-1',
      deviceToken: 'tok-1',
      lastConnectedAtMs: 1000,
    );
    const m2 = SavedMachine(
      machineId: 'm-2',
      machineName: 'Mac Two',
      lanUrl: 'http://192.168.1.11:7443',
      cloudflareUrl: '',
      sessionId: 'm-2',
      deviceToken: 'tok-2',
      lastConnectedAtMs: 2000,
    );
    ctrl.savedMachines = [m1, m2];
    await ctrl.connectToMachine(m1);

    sockets.first.emitServer('host.metrics.result', {
      'ok': true,
      'metrics': realBackendMetrics,
    });
    await Future<void>.delayed(Duration.zero);
    expect(ctrl.bridgeMetrics, isNotNull);
    expect(ctrl.bridgeMetrics!.pid, 4242);

    // Switching machines clears bridgeMetrics
    await ctrl.connectToMachine(m2);
    expect(socketIdx, 2);
    expect(ctrl.bridgeMetrics, isNull);
  });

  test('fetchImageBytes separates thumb and full cache keys and query params', () async {
    final requestedUris = <Uri>[];
    final thumbBytes = Uint8List.fromList([0xFF, 0xD8, 0x01, 0x02]);
    final fullBytes = Uint8List.fromList([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A]);

    final socket = _FakeSocket();
    final ctrl = BridgeController(
      httpClient: MockClient((req) async {
        requestedUris.add(req.url);
        if (req.url.path == '/api/mobile/image') {
          if (req.url.queryParameters['thumb'] == '1') {
            return http.Response.bytes(thumbBytes, 200);
          }
          return http.Response.bytes(fullBytes, 200);
        }
        return http.Response('{"ok":true}', 200);
      }),
      socketFactory: (_) => socket,
      cacheService: OfflineCacheService(),
      lanScanner: () async => const [],
    );
    addTearDown(ctrl.dispose);

    const machine = SavedMachine(
      machineId: 'm-img',
      machineName: 'Mac Image',
      lanUrl: 'http://192.168.1.30:7443',
      cloudflareUrl: '',
      sessionId: 'm-img',
      deviceToken: 'tok-img',
      lastConnectedAtMs: 1000,
    );
    ctrl.savedMachines = [machine];
    await ctrl.connectToMachine(machine);
    ctrl.activeTransport = 'LAN';

    final fetchedThumb = await ctrl.fetchImageBytes(
      '/tmp/screen.png',
      conversationId: 'conv-img',
      thumb: true,
      maxWidth: 480,
    );
    expect(fetchedThumb, equals(thumbBytes));
    expect(requestedUris.last.path, '/api/mobile/image');
    expect(requestedUris.last.queryParameters['thumb'], '1');
    expect(requestedUris.last.queryParameters['w'], '480');
    expect(
      ctrl.getCachedImageBytesSync(
        '/tmp/screen.png',
        conversationId: 'conv-img',
        thumb: true,
        maxWidth: 480,
      ),
      equals(thumbBytes),
    );
    expect(
      ctrl.getCachedImageBytesSync(
        '/tmp/screen.png',
        conversationId: 'conv-img',
        thumb: false,
      ),
      isNull,
    );

    final fetchedFull = await ctrl.fetchImageBytes(
      '/tmp/screen.png',
      conversationId: 'conv-img',
      thumb: false,
    );
    expect(fetchedFull, equals(fullBytes));
    expect(requestedUris.last.path, '/api/mobile/image');
    expect(requestedUris.last.queryParameters.containsKey('thumb'), isFalse);
    expect(requestedUris.last.queryParameters.containsKey('w'), isFalse);
    expect(
      ctrl.getCachedImageBytesSync(
        '/tmp/screen.png',
        conversationId: 'conv-img',
        thumb: false,
      ),
      equals(fullBytes),
    );
    expect(
      ctrl.getCachedImageBytesSync(
        '/tmp/screen.png',
        conversationId: 'conv-img',
        thumb: true,
        maxWidth: 480,
      ),
      equals(thumbBytes),
    );
  });

  test('PeerHealthInfo.fromJson and LanPeerInfo.fromJson parse nested health cleanly', () {
    final health = PeerHealthInfo.fromJson({
      'bridgeVersion': '1.2.3',
      'gitCommit': 'deadbeef',
      'platform': 'linux',
      'uptimeSec': '3600',
      'rssMb': '512.75',
      'heapUsedMb': 128.5,
      'ramAlert': true,
      'ramAlertThresholdMb': 600,
      'cloudflaredStatus': 'connected',
      'canRemoteUpdate': true,
    });
    expect(health.bridgeVersion, '1.2.3');
    expect(health.gitCommit, 'deadbeef');
    expect(health.platform, 'linux');
    expect(health.uptimeSec, 3600);
    expect(health.rssMb, 512.75);
    expect(health.heapUsedMb, 128.5);
    expect(health.ramAlert, isTrue);
    expect(health.ramAlertThresholdMb, 600);
    expect(health.cloudflaredStatus, 'connected');
    expect(health.canRemoteUpdate, isTrue);

    final peerWithHealth = LanPeerInfo.fromJson({
      'peerId': 'mach_linux',
      'machineName': 'Linux-RTX',
      'lanUrl': 'http://192.168.1.99:7443',
      'status': 'connected',
      'latencyMs': 7,
      'sessionCount': 3,
      'health': {
        'bridgeVersion': '1.2.3',
        'rssMb': 256.2,
        'ramAlert': false,
        'canRemoteUpdate': false,
      },
    });
    expect(peerWithHealth.isConnected, isTrue);
    expect(peerWithHealth.health, isNotNull);
    expect(peerWithHealth.health!.bridgeVersion, '1.2.3');
    expect(peerWithHealth.health!.rssMb, 256.2);
    expect(peerWithHealth.health!.ramAlert, isFalse);
    expect(peerWithHealth.health!.canRemoteUpdate, isFalse);

    final peerNoHealth = LanPeerInfo.fromJson({
      'peerId': 'mach_old',
      'machineName': 'Old-Peer',
      'lanUrl': 'http://192.168.1.88:7443',
      'status': 'disconnected',
    });
    expect(peerNoHealth.health, isNull);
    expect(peerNoHealth.isConnected, isFalse);
  });

  test('triggerPeerUpdate and handoffSession handle outbound RPCs and inbound results', () async {
    final socket = _FakeSocket();
    final ctrl = BridgeController(
      httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
      socketFactory: (_) => socket,
      cacheService: OfflineCacheService(),
      lanScanner: () async => const [],
    );
    addTearDown(ctrl.dispose);

    const machine = SavedMachine(
      machineId: 'm-hub',
      machineName: 'MacBook-Hub',
      lanUrl: 'http://192.168.1.10:7443',
      cloudflareUrl: '',
      sessionId: 'm-hub',
      deviceToken: 'tok-hub',
      lastConnectedAtMs: 1000,
    );
    ctrl.savedMachines = [machine];
    await ctrl.connectToMachine(machine);

    // triggerPeerUpdate success path
    final updateFuture = ctrl.triggerPeerUpdate('mach_linux');
    await Future<void>.delayed(Duration.zero);
    final updateReq = socket.sent.lastWhere((e) => e['type'] == 'peers.update');
    expect((updateReq['payload'] as Map)['peerId'], 'mach_linux');
    socket.emitServer(
      'peers.update.result',
      {
        'ok': true,
        'peerId': 'mach_linux',
        'previousCommit': '0000000',
        'newCommit': 'abc1234',
        'restarting': true,
        'output': 'Already up to date.',
      },
      reqId: updateReq['reqId'] as String,
    );
    final updateRes = await updateFuture;
    expect(updateRes, isNotNull);
    expect(updateRes!['ok'], isTrue);
    expect(updateRes['previousCommit'], '0000000');
    expect(updateRes['newCommit'], 'abc1234');
    expect(updateRes['restarting'], isTrue);
    expect(updateRes['output'], 'Already up to date.');
    expect(ctrl.statusNotice, 'Мост пира обновлён.');

    // triggerPeerUpdate failure path
    final failUpdateFuture = ctrl.triggerPeerUpdate('mach_linux');
    await Future<void>.delayed(Duration.zero);
    final failUpdateReq = socket.sent.lastWhere((e) => e['type'] == 'peers.update');
    socket.emitServer(
      'peers.update.result',
      {
        'ok': false,
        'peerId': 'mach_linux',
        'error': 'Dirty working tree, update aborted',
      },
      reqId: failUpdateReq['reqId'] as String,
    );
    final failUpdateRes = await failUpdateFuture;
    expect(failUpdateRes?['ok'], isFalse);
    expect(ctrl.lastError, 'Dirty working tree, update aborted');

    // handoffSession success path triggers requestSessions()
    final sessionsCountBefore = socket.sent.where((e) => e['type'] == 'sessions.list').length;
    final handoffFuture = ctrl.handoffSession(
      sourceConversationId: 'conv-src-1',
      targetPeerId: 'mach_linux',
      targetWorkspace: '/srv/repo',
      includeSummary: true,
      artifactFileNames: const ['plan.md'],
      includeGitPatch: true,
      imagePaths: const ['/tmp/diag.png'],
      extraPrompt: 'Continue here',
      model: 'gemini-4-neon-high',
      turbo: true,
    );
    await Future<void>.delayed(Duration.zero);
    final handoffReq = socket.sent.lastWhere((e) => e['type'] == 'session.handoff');
    final hp = handoffReq['payload'] as Map;
    expect(hp['sourceConversationId'], 'conv-src-1');
    expect(hp['targetPeerId'], 'mach_linux');
    expect(hp['targetWorkspace'], '/srv/repo');
    expect(hp['includeSummary'], isTrue);
    expect(hp['artifactFileNames'], ['plan.md']);
    expect(hp['includeGitPatch'], isTrue);
    expect(hp['imagePaths'], ['/tmp/diag.png']);
    expect(hp['extraPrompt'], 'Continue here');
    expect(hp['model'], 'gemini-4-neon-high');
    expect(hp['turbo'], isTrue);

    socket.emitServer(
      'session.handoff.result',
      {
        'ok': true,
        'targetPeerId': 'mach_linux',
        'targetConversationId': 'peer:mach_linux:conv-dst-1',
      },
      reqId: handoffReq['reqId'] as String,
    );
    final handoffRes = await handoffFuture;
    expect(handoffRes?['ok'], isTrue);
    expect(handoffRes?['targetConversationId'], 'peer:mach_linux:conv-dst-1');
    expect(ctrl.statusNotice, 'Чат переброшен на выбранный ПК.');
    final sessionsCountAfter = socket.sent.where((e) => e['type'] == 'sessions.list').length;
    expect(sessionsCountAfter, greaterThan(sessionsCountBefore));

    // handoffSession failure path sets lastError
    final failHandoffFuture = ctrl.handoffSession(
      sourceConversationId: 'conv-src-1',
      targetPeerId: 'mach_missing',
    );
    await Future<void>.delayed(Duration.zero);
    final failHandoffReq = socket.sent.lastWhere((e) => e['type'] == 'session.handoff');
    socket.emitServer(
      'session.handoff.result',
      {
        'ok': false,
        'error': 'Unknown target LAN peer: mach_missing',
      },
      reqId: failHandoffReq['reqId'] as String,
    );
    final failHandoffRes = await failHandoffFuture;
    expect(failHandoffRes?['ok'], isFalse);
    expect(ctrl.lastError, 'Unknown target LAN peer: mach_missing');
  });

  test('#9 BridgeController.filterAndSortSessions handles hostFilter, inbox urgency over pinned, approvals/questions (ignoring global), and attention counts', () {
    final ctrl = BridgeController(
      httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
      socketFactory: (_) => _FakeSocket(),
      cacheService: OfflineCacheService(),
      lanScanner: () async => const [],
    );
    addTearDown(ctrl.dispose);

    const sPinnedIdle = SessionSummary(
      id: 'local-pinned-idle',
      title: 'Pinned Idle Local',
      status: 'idle',
      stepCount: 3,
      lastActivity: 'Done',
      artifactCount: 0,
      updatedAtMs: 9000,
    );
    const sWorking = SessionSummary(
      id: 'local-working',
      title: 'Working Local',
      status: 'working',
      stepCount: 5,
      lastActivity: 'Running tests',
      artifactCount: 0,
      updatedAtMs: 8000,
    );
    const sError = SessionSummary(
      id: 'local-error',
      title: 'Error Local',
      status: 'error',
      stepCount: 4,
      lastActivity: 'Failed build',
      artifactCount: 0,
      updatedAtMs: 7000,
    );
    const sQuestionField = SessionSummary(
      id: 'peer-question-field',
      title: 'Beast Question Field',
      status: 'idle',
      stepCount: 2,
      lastActivity: 'Waiting',
      artifactCount: 0,
      updatedAtMs: 6000,
      hasPendingQuestion: true,
      hostId: 'mach_beast',
      hostName: 'beast',
      isRemotePeer: true,
    );
    const sQuestionList = SessionSummary(
      id: 'local-question-list',
      title: 'Local Question List',
      status: 'idle',
      stepCount: 2,
      lastActivity: 'Waiting',
      artifactCount: 0,
      updatedAtMs: 5000,
    );
    const sApproval = SessionSummary(
      id: 'peer-approval',
      title: 'Beast Approval',
      status: 'idle',
      stepCount: 6,
      lastActivity: 'Awaiting approval',
      artifactCount: 0,
      updatedAtMs: 4000,
      hostId: 'mach_beast',
      hostName: 'beast',
      isRemotePeer: true,
    );
    const sGlobalOnlyIdle = SessionSummary(
      id: 'local-global-only-idle',
      title: 'Global Only Idle',
      status: 'idle',
      stepCount: 1,
      lastActivity: 'Idle',
      artifactCount: 0,
      updatedAtMs: 3000,
    );

    ctrl.sessions = [
      sPinnedIdle,
      sWorking,
      sError,
      sQuestionField,
      sQuestionList,
      sApproval,
      sGlobalOnlyIdle,
    ];
    ctrl.pinnedSessionIds = {'local-pinned-idle', 'local-working'};
    ctrl.pendingApprovals = const [
      ApprovalRequest(
        id: 'apr-global',
        conversationId: 'global',
        toolName: 'run_command',
        summary: 'Global command',
        commandLine: 'ls',
        cwd: '/',
        expiresAtMs: 9999999,
      ),
      ApprovalRequest(
        id: 'apr-peer-global',
        conversationId: 'peer:mach_beast:global',
        toolName: 'run_command',
        summary: 'Peer global command',
        commandLine: 'ls',
        cwd: '/',
        expiresAtMs: 9999999,
      ),
      ApprovalRequest(
        id: 'apr-beast',
        conversationId: 'peer-approval',
        toolName: 'run_command',
        summary: 'Run deploy',
        commandLine: 'echo ok',
        cwd: '/srv',
        expiresAtMs: 9999999,
      ),
    ];
    ctrl.pendingQuestions = const [
      PendingQuestion(
        id: 'q-global',
        conversationId: 'global',
        summary: 'Global question',
        questions: [],
        expiresAtMs: 9999999,
      ),
      PendingQuestion(
        id: 'q-peer-global',
        conversationId: 'peer:mach_beast:global',
        summary: 'Peer global question',
        questions: [],
        expiresAtMs: 9999999,
      ),
      PendingQuestion(
        id: 'q-local',
        conversationId: 'local-question-list',
        summary: 'Choose branch',
        questions: [],
        expiresAtMs: 9999999,
      ),
    ];

    const sEmptyId = SessionSummary(
      id: '',
      title: 'Empty Id',
      status: 'idle',
      stepCount: 1,
      lastActivity: 'Idle',
      artifactCount: 0,
      updatedAtMs: 2500,
    );
    const sGlobalId = SessionSummary(
      id: 'global',
      title: 'Global Id',
      status: 'idle',
      stepCount: 1,
      lastActivity: 'Idle',
      artifactCount: 0,
      updatedAtMs: 2400,
    );
    const sPeerGlobalId = SessionSummary(
      id: 'peer:mach_beast:global',
      title: 'Peer Global Id',
      status: 'idle',
      stepCount: 1,
      lastActivity: 'Idle',
      artifactCount: 0,
      updatedAtMs: 2300,
      hostId: 'mach_beast',
      hostName: 'beast',
      isRemotePeer: true,
    );
    const sPeerOtherIdle = SessionSummary(
      id: 'peer:mach_beast:conv-idle',
      title: 'Peer Other Idle',
      status: 'idle',
      stepCount: 1,
      lastActivity: 'Idle',
      artifactCount: 0,
      updatedAtMs: 2200,
      hostId: 'mach_beast',
      hostName: 'beast',
      isRemotePeer: true,
    );

    expect(ctrl.hasPendingApprovalFor(''), isFalse);
    expect(ctrl.hasPendingApprovalFor('global'), isFalse);
    expect(ctrl.hasPendingApprovalFor('peer:mach_beast:global'), isFalse);
    expect(ctrl.hasPendingApprovalFor(sPeerOtherIdle.id), isFalse);
    expect(ctrl.hasPendingApprovalFor('local-global-only-idle'), isFalse);
    expect(ctrl.hasPendingApprovalFor('peer-approval'), isTrue);
    expect(ctrl.hasPendingQuestionFor(sEmptyId), isFalse);
    expect(ctrl.hasPendingQuestionFor(sGlobalId), isFalse);
    expect(ctrl.hasPendingQuestionFor(sPeerGlobalId), isFalse);
    expect(ctrl.hasPendingQuestionFor(sPeerOtherIdle), isFalse);
    expect(ctrl.hasPendingQuestionFor(sGlobalOnlyIdle), isFalse);
    expect(ctrl.hasPendingQuestionFor(sQuestionField), isTrue);
    expect(ctrl.hasPendingQuestionFor(sQuestionList), isTrue);

    // hostFilter
    expect(
      ctrl.filterAndSortSessions(hostFilter: 'all').length,
      7,
    );
    expect(
      ctrl.filterAndSortSessions(hostFilter: 'local').every((s) => !s.isRemotePeer),
      isTrue,
    );
    expect(
      ctrl.filterAndSortSessions(hostFilter: 'local').length,
      5,
    );
    expect(
      ctrl.filterAndSortSessions(hostFilter: 'mach_beast').map((s) => s.id).toList(),
      ['peer-question-field', 'peer-approval'],
    );

    // statusFilter: 'inbox' excludes idle/global-only and sorts urgency ABOVE pinned
    final inboxIds = ctrl.filterAndSortSessions(statusFilter: 'inbox').map((s) => s.id).toList();
    expect(inboxIds, [
      'peer-question-field', // priority 0, updatedAtMs 6000
      'local-question-list', // priority 0, updatedAtMs 5000
      'peer-approval',       // priority 0, updatedAtMs 4000
      'local-error',         // priority 1, updatedAtMs 7000
      'local-working',       // priority 2, updatedAtMs 8000 (pinned, still below urgency 0/1!)
    ]);

    // Pinned remains prioritized in non-inbox view
    final allIds = ctrl.filterAndSortSessions(statusFilter: 'all').map((s) => s.id).toList();
    expect(allIds.take(2).toList(), ['local-pinned-idle', 'local-working']);

    // Specific status filters
    expect(
      ctrl.filterAndSortSessions(statusFilter: 'approval').map((s) => s.id).toList(),
      ['peer-approval'],
    );
    expect(
      ctrl.filterAndSortSessions(statusFilter: 'ask_question').map((s) => s.id).toList(),
      ['peer-question-field', 'local-question-list'],
    );
    expect(
      ctrl.filterAndSortSessions(statusFilter: 'error').map((s) => s.id).toList(),
      ['local-error'],
    );

    // Exact attention counts
    expect(ctrl.inboxCount, 5);
    expect(ctrl.countAttentionForHost('all'), 5);
    expect(ctrl.countAttentionForHost('local'), 3); // working, error, local-question-list
    expect(ctrl.countAttentionForHost('mach_beast'), 2); // question field + approval
    expect(ctrl.countAttentionForHost('mach_unknown'), 0);
  });

  testWidgets('#9 SessionsView renders host chips, Inbox chip, Approval badge, and resets hostFilter on activeMachine change', (tester) async {
    tester.view.physicalSize = const Size(1100, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final ctrl = BridgeController(
      httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
      socketFactory: (_) => _FakeSocket(),
      cacheService: OfflineCacheService(),
      lanScanner: () async => const [],
    );
    addTearDown(ctrl.dispose);

    const m1 = SavedMachine(
      machineId: 'm-local-1',
      machineName: 'MacHub',
      lanUrl: 'http://192.168.1.10:7443',
      cloudflareUrl: '',
      sessionId: 'm-local-1',
      deviceToken: 'tok-1',
      lastConnectedAtMs: 1000,
    );
    const m2 = SavedMachine(
      machineId: 'm-local-2',
      machineName: 'MiniServer',
      lanUrl: 'http://192.168.1.11:7443',
      cloudflareUrl: '',
      sessionId: 'm-local-2',
      deviceToken: 'tok-2',
      lastConnectedAtMs: 900,
    );
    ctrl.savedMachines = [m1, m2];
    ctrl.activeMachine = m1;
    ctrl.phase = ConnectionPhase.connected;
    ctrl.lanPeers = const [
      LanPeerInfo(
        peerId: 'mach_beast',
        machineName: 'beast',
        lanUrl: 'http://192.168.1.50:7443',
        status: 'connected',
        latencyMs: 2,
        sessionCount: 1,
      ),
    ];
    ctrl.sessions = const [
      SessionSummary(
        id: 'conv-local',
        title: 'Local Refactor Task',
        status: 'idle',
        stepCount: 3,
        lastActivity: 'Idle',
        artifactCount: 0,
        updatedAtMs: 5000,
      ),
      SessionSummary(
        id: 'peer:mach_beast:conv-remote',
        title: 'Beast Approval Task',
        status: 'idle',
        stepCount: 4,
        lastActivity: 'Awaiting approval',
        artifactCount: 0,
        updatedAtMs: 4000,
        hostId: 'mach_beast',
        hostName: 'beast',
        isRemotePeer: true,
      ),
    ];
    ctrl.pendingApprovals = const [
      ApprovalRequest(
        id: 'apr-remote-1',
        conversationId: 'peer:mach_beast:conv-remote',
        toolName: 'run_command',
        summary: 'Approve deploy',
        commandLine: 'ls',
        cwd: '/srv',
        expiresAtMs: 9999999,
      ),
    ];

    final rebuildTick = ValueNotifier<int>(0);
    addTearDown(rebuildTick.dispose);

    await tester.pumpWidget(
      MaterialApp(
        theme: buildTelemetryTheme(),
        home: Scaffold(
          body: ValueListenableBuilder<int>(
            valueListenable: rebuildTick,
            builder: (_, _, _) => SessionsView(
              controller: ctrl,
              onSelectSession: (_) {},
              onStartNewSession: () {},
            ),
          ),
        ),
      ),
    );
    await tester.pump();

    expect(find.text('Все ПК (1)'), findsOneWidget);
    expect(find.text('MacHub'), findsWidgets);
    expect(find.text('beast (1)'), findsOneWidget);
    expect(find.text('Входящие (1)'), findsOneWidget);
    expect(find.text('Approval'), findsOneWidget);
    expect(find.text('Local Refactor Task'), findsOneWidget);
    expect(find.text('Beast Approval Task'), findsOneWidget);

    // Filter to beast host -> local session hidden
    await tester.tap(find.text('beast (1)'));
    await tester.pump();
    expect(find.text('Local Refactor Task'), findsNothing);
    expect(find.text('Beast Approval Task'), findsOneWidget);

    // Switching activeMachine resets _hostFilter back to 'all'
    ctrl.activeMachine = m2;
    rebuildTick.value++;
    await tester.pump();
    expect(find.text('Local Refactor Task'), findsOneWidget);
    expect(find.text('Beast Approval Task'), findsOneWidget);

    // Re-select beast chip, then remove peer and its sessions WITHOUT changing activeMachine
    await tester.tap(find.text('beast (1)'));
    await tester.pump();
    expect(find.text('Local Refactor Task'), findsNothing);
    expect(find.text('Beast Approval Task'), findsOneWidget);

    ctrl.lanPeers = const [];
    ctrl.sessions = const [
      SessionSummary(
        id: 'conv-local',
        title: 'Local Refactor Task',
        status: 'idle',
        stepCount: 3,
        lastActivity: 'Idle',
        artifactCount: 0,
        updatedAtMs: 5000,
      ),
    ];
    ctrl.pendingApprovals = const [];
    rebuildTick.value++;
    await tester.pump();

    // effectiveHostFilter falls back to 'all' so the local session stays visible
    expect(find.text('Local Refactor Task'), findsOneWidget);
    expect(find.text('Beast Approval Task'), findsNothing);
    expect(find.text('beast (1)'), findsNothing);
  });

  testWidgets('#21 ChatHeaderBar shows dynamic context limit, warns >75%, sends /compact, and preserves targetPeerId on handoff', (tester) async {
    tester.view.physicalSize = const Size(1400, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    late _FakeSocket fakeSock;
    final ctrl = BridgeController(
      httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
      socketFactory: (_) {
        fakeSock = _FakeSocket();
        return fakeSock;
      },
      cacheService: OfflineCacheService(),
      lanScanner: () async => const [],
    );
    addTearDown(ctrl.dispose);

    const machine = SavedMachine(
      machineId: 'm-hub-ctx',
      machineName: 'MacHub',
      lanUrl: 'http://192.168.1.10:7443',
      cloudflareUrl: '',
      sessionId: 'm-hub-ctx',
      deviceToken: 'tok-ctx',
      lastConnectedAtMs: 1000,
    );
    ctrl.savedMachines = [machine];
    await ctrl.connectToMachine(machine);

    const remoteSess = SessionSummary(
      id: 'peer:mach_beast:conv-claude-1',
      title: 'Claude Context Session',
      status: 'idle',
      stepCount: 10,
      lastActivity: 'Replied',
      artifactCount: 0,
      updatedAtMs: 5000,
      workspaceHint: '/srv/beast-repo',
      workspaceName: 'beast-repo',
      model: 'claude-sonnet-4',
      hostId: 'mach_beast',
      hostName: 'beast',
      isRemotePeer: true,
      tokens: SessionTokenUsage(
        input: 120000,
        output: 4000,
        cacheRead: 40000,
        contextTokens: 160000,
        contextLimit: 200000,
      ),
    );
    ctrl.sessions = [remoteSess];
    ctrl.activeConversationId = remoteSess.id;
    ctrl.activeSessionModel = remoteSess.model;

    final searchCtrl = TextEditingController();
    addTearDown(searchCtrl.dispose);

    await tester.pumpWidget(
      MaterialApp(
        theme: buildTelemetryTheme(),
        home: Scaffold(
          body: ChatHeaderBar(
            ctrl: ctrl,
            currentSession: remoteSess,
            isWorking: false,
            searchOpen: false,
            searchQuery: '',
            filteredCount: 0,
            totalEntriesCount: 0,
            hasTimelineEntries: false,
            userBookmarkItems: const [],
            chatSearchCtrl: searchCtrl,
            onToggleSearch: () {},
            onSearchChanged: (_) {},
            onClearSearch: () {},
            onJumpToTimelineIndex: (_) {},
            onSwitchWorkspace: () {},
            onOpenArtifact: (_) {},
            onInsertIntoComposer: (_) {},
          ),
        ),
      ),
    );
    await tester.pump();

    // Dynamic chip renders 200k limit (never hardcoded / 1M)
    final ctxChip = find.text('160k / 200k · 80%');
    expect(ctxChip, findsOneWidget);
    expect(find.textContaining('/ 1M'), findsNothing);

    // Tap chip -> opens 'Контекст сессии' sheet with > 75% warning
    await tester.tap(ctxChip);
    await tester.pumpAndSettle();
    expect(find.text('Контекст сессии'), findsOneWidget);
    expect(
      find.textContaining('более чем на 75%'),
      findsOneWidget,
    );

    // Tap 'Сжать контекст (/compact)' -> sends chat.send with /compact
    await tester.tap(find.text('Сжать контекст (/compact)'));
    await tester.pumpAndSettle();
    final compactReq = fakeSock.sent.lastWhere((e) => e['type'] == 'chat.send');
    final compactPayload = compactReq['payload'] as Map;
    expect(compactPayload['conversationId'], 'peer:mach_beast:conv-claude-1');
    expect(compactPayload['prompt'], '/compact');

    // Re-open context sheet and tap 'Продолжить в новом чате с саммари'
    await tester.tap(ctxChip);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Продолжить в новом чате с саммари'));
    await tester.pump();

    final handoffReq = fakeSock.sent.lastWhere((e) => e['type'] == 'session.handoff');
    final handoffPayload = handoffReq['payload'] as Map;
    expect(handoffPayload['sourceConversationId'], 'peer:mach_beast:conv-claude-1');
    expect(handoffPayload['targetPeerId'], 'mach_beast');
    expect(handoffPayload['targetWorkspace'], '/srv/beast-repo');
    expect(handoffPayload['includeSummary'], isTrue);
    expect(handoffPayload['model'], 'claude-sonnet-4');

    fakeSock.emitServer(
      'session.handoff.result',
      {
        'ok': true,
        'targetPeerId': 'mach_beast',
        'targetConversationId': 'peer:mach_beast:conv-claude-2',
      },
      reqId: handoffReq['reqId'] as String,
    );
    await tester.pumpAndSettle();

    expect(ctrl.activeConversationId, 'peer:mach_beast:conv-claude-2');
    final detailReq = fakeSock.sent.lastWhere((e) => e['type'] == 'session.detail');
    expect(
      (detailReq['payload'] as Map)['conversationId'],
      'peer:mach_beast:conv-claude-2',
    );

    // contextLimit == 0 must render chip and context sheet cleanly without NaN / div-by-zero
    const zeroLimitSess = SessionSummary(
      id: 'conv-zero-limit',
      title: 'Zero Limit Session',
      status: 'idle',
      stepCount: 2,
      lastActivity: 'Idle',
      artifactCount: 0,
      updatedAtMs: 6000,
      tokens: SessionTokenUsage(
        input: 40000,
        output: 10000,
        cacheRead: 0,
        contextTokens: 50000,
        contextLimit: 0,
      ),
    );
    ctrl.sessions = [zeroLimitSess];
    ctrl.activeConversationId = zeroLimitSess.id;

    await tester.pumpWidget(
      MaterialApp(
        theme: buildTelemetryTheme(),
        home: Scaffold(
          body: ChatHeaderBar(
            ctrl: ctrl,
            currentSession: zeroLimitSess,
            isWorking: false,
            searchOpen: false,
            searchQuery: '',
            filteredCount: 0,
            totalEntriesCount: 0,
            hasTimelineEntries: false,
            userBookmarkItems: const [],
            chatSearchCtrl: searchCtrl,
            onToggleSearch: () {},
            onSearchChanged: (_) {},
            onClearSearch: () {},
            onJumpToTimelineIndex: (_) {},
            onSwitchWorkspace: () {},
            onOpenArtifact: (_) {},
            onInsertIntoComposer: (_) {},
          ),
        ),
      ),
    );
    await tester.pump();
    expect(tester.takeException(), isNull);

    final zeroChip = find.text('50k');
    expect(zeroChip, findsOneWidget);
    expect(find.textContaining('NaN'), findsNothing);
    expect(find.textContaining('Infinity'), findsNothing);
    expect(
      tester.widget<LinearProgressIndicator>(find.byType(LinearProgressIndicator)).value,
      0.0,
    );

    await tester.tap(zeroChip);
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    expect(find.text('Контекст сессии'), findsOneWidget);
    expect(find.text('—'), findsOneWidget);
    expect(find.textContaining('NaN'), findsNothing);
    expect(find.textContaining('Infinity'), findsNothing);
    expect(find.textContaining('более чем на 75%'), findsNothing);
    for (final bar in tester.widgetList<LinearProgressIndicator>(
      find.byType(LinearProgressIndicator),
    )) {
      expect(bar.value, 0.0);
    }
  });
}
