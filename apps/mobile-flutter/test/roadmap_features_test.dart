import 'dart:async';
import 'dart:convert';

import 'package:antigravity_remote/models/remote_models.dart';
import 'package:antigravity_remote/screens/cockpit_screen.dart';
import 'package:antigravity_remote/services/bridge_controller.dart';
import 'package:antigravity_remote/services/offline_cache_service.dart';
import 'package:antigravity_remote/theme/telemetry_theme.dart';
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
}
