import 'dart:async';
import 'dart:convert';

import 'package:antigravity_remote/models/remote_models.dart';
import 'package:antigravity_remote/services/bridge_controller.dart';
import 'package:antigravity_remote/services/offline_cache_service.dart';
import 'package:antigravity_remote/services/rpc_transport.dart';
import 'package:antigravity_remote/theme/telemetry_theme.dart';
import 'package:antigravity_remote/utils/media_and_formatters.dart';
import 'package:antigravity_remote/widgets/chat_view.dart';
import 'package:antigravity_remote/widgets/markdown_view.dart';
import 'package:antigravity_remote/widgets/workspace_file_viewer_sheet.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _FakeSocket implements RpcSocketTransport {
  final StreamController<dynamic> incoming = StreamController<dynamic>.broadcast();
  final List<Map<String, dynamic>> sent = [];
  final Completer<void>? readyGate;

  _FakeSocket({this.readyGate});

  @override
  Future<void> get ready => readyGate?.future ?? Future<void>.value();

  @override
  Stream<dynamic> get stream => incoming.stream;

  @override
  void send(String data) {
    sent.add(jsonDecode(data) as Map<String, dynamic>);
  }

  void emitServer(String type, Map<String, dynamic> payload, {String? reqId}) {
    if (incoming.isClosed) return;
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
  Future<void> close() async {
    if (!incoming.isClosed) {
      await incoming.close();
    }
  }
}

class _DelayedDraftCacheService extends OfflineCacheService {
  final Completer<Map<String, String>> draftsGate;
  final Completer<void> draftsStarted = Completer<void>();

  _DelayedDraftCacheService(this.draftsGate);

  @override
  Future<Map<String, String>> loadDrafts(String machineId) {
    if (!draftsStarted.isCompleted) {
      draftsStarted.complete();
    }
    return draftsGate.future;
  }
}

class _DelayedPendingCacheService extends OfflineCacheService {
  final Completer<List<PendingOutboundPrompt>> pendingGate;
  final Completer<void> pendingStarted = Completer<void>();

  _DelayedPendingCacheService(this.pendingGate);

  @override
  Future<List<PendingOutboundPrompt>> loadPendingPrompts(String machineId) {
    if (!pendingStarted.isCompleted) {
      pendingStarted.complete();
    }
    return pendingGate.future;
  }
}

SavedMachine _machine(String id, {String lanUrl = 'http://192.168.1.10:7443'}) {
  return SavedMachine(
    machineId: id,
    machineName: 'PC $id',
    lanUrl: lanUrl,
    cloudflareUrl: '',
    sessionId: id,
    deviceToken: 'tok-$id',
    lastConnectedAtMs: 1000,
  );
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  group('#18 parseFileLinkTarget', () {
    test('parses file:// URI with #L start-end range', () {
      final parsed = parseFileLinkTarget('file:///Users/dev/app.dart#L120-L145');
      expect(parsed, isNotNull);
      expect(parsed!.path, '/Users/dev/app.dart');
      expect(parsed.startLine, 120);
      expect(parsed.endLine, 145);
    });

    test('decodes percent-encoded file:// path with single #L line', () {
      final parsed = parseFileLinkTarget('file:///Users/dev/my%20app/foo.dart#L42');
      expect(parsed, isNotNull);
      expect(parsed!.path, '/Users/dev/my app/foo.dart');
      expect(parsed.startLine, 42);
      expect(parsed.endLine, isNull);
    });

    test('strips angle brackets and trailing comma with :start-end suffix', () {
      final parsed = parseFileLinkTarget('</Users/dev/c#-proj/file.dart:15-20>,');
      expect(parsed, isNotNull);
      expect(parsed!.path, '/Users/dev/c#-proj/file.dart');
      expect(parsed.startLine, 15);
      expect(parsed.endLine, 20);
    });

    test('does not throw on malformed percent-encoding', () {
      expect(() => parseFileLinkTarget('file://%ZZ/broken.dart'), returnsNormally);
      final parsed = parseFileLinkTarget('file://%ZZ/broken.dart');
      expect(parsed, isNotNull);
      expect(parsed!.path, contains('broken.dart'));
    });

    test('rejects non-file URIs, empty strings, and plain words', () {
      const rejected = [
        'https://example.com/a.dart',
        'http://example.com/b.dart',
        'mailto:a@b.c',
        'sidecar://foo',
        'customization://bar',
        '',
        'plainword',
      ];
      for (final raw in rejected) {
        expect(parseFileLinkTarget(raw), isNull, reason: 'Expected null for "$raw"');
      }
    });
  });

  group('#18 MarkdownBodyView file:/// autolink & viewer sheet', () {
    testWidgets('autolinks bare file:/// without trailing dot and ignores inline code', (tester) async {
      final taps = <({String target, String label})>[];

      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData.dark(),
          home: Scaffold(
            body: MarkdownBodyView(
              data: 'Смотри file:///Users/dev/main.dart#L12. И `file:///ignored.dart`.',
              onTapLink: (target, label) => taps.add((target: target, label: label)),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      // Trailing dot remains plain text outside the chip label.
      expect(find.text('main.dart#L12'), findsOneWidget);
      expect(find.text('main.dart#L12.'), findsNothing);
      final richText = tester.widget<SelectableText>(find.byType(SelectableText));
      expect(richText.textSpan!.toPlainText(), contains('. И '));

      // Tapping the bare link fires exact target without the trailing dot.
      await tester.tap(find.text('main.dart#L12'));
      await tester.pump();
      expect(taps, hasLength(1));
      expect(taps.first.target, 'file:///Users/dev/main.dart#L12');
      expect(taps.first.label, 'main.dart#L12');

      // Inline code containing file:/// is rendered as monospace code and not autolinked.
      expect(find.text('file:///ignored.dart'), findsOneWidget);
      await tester.tap(find.text('file:///ignored.dart'));
      await tester.pump();
      expect(taps, hasLength(1));
    });

    test('readWorkspaceFile extracts peerId from peer: conversationId', () async {
      final socket = _FakeSocket();
      final ctrl = BridgeController(
        httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
        socketFactory: (_) => socket,
        cacheService: OfflineCacheService(),
        lanScanner: () async => const [],
      );
      addTearDown(ctrl.dispose);

      await ctrl.connectToMachine(_machine('m-host'));
      socket.sent.clear();

      final fut = ctrl.readWorkspaceFile(
        '/srv/beast/a.dart',
        conversationId: 'peer:mach_beast:conv-1',
      );
      final req = socket.sent.singleWhere((e) => e['type'] == 'workspace.read_file');
      final payload = req['payload'] as Map<String, dynamic>;
      expect(payload['path'], '/srv/beast/a.dart');
      expect(payload['peerId'], 'mach_beast');
      expect(payload['startLine'], 1);

      socket.emitServer(
        'workspace.read_file.result',
        {
          'ok': true,
          'path': '/srv/beast/a.dart',
          'fileName': 'a.dart',
          'language': 'dart',
          'content': 'void main() {}',
          'startLine': 1,
          'endLine': 1,
          'totalLines': 1,
        },
        reqId: req['reqId'] as String,
      );

      final res = await fut;
      expect(res?['ok'], isTrue);
      expect(res?['fileName'], 'a.dart');
    });

    testWidgets('showWorkspaceFileViewerSheet shows numbered lines, highlights target, and paginates', (tester) async {
      tester.view.physicalSize = const Size(1080, 2400);
      tester.view.devicePixelRatio = 2.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final socket = _FakeSocket();
      final ctrl = BridgeController(
        httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
        socketFactory: (_) => socket,
        cacheService: OfflineCacheService(),
        lanScanner: () async => const [],
      );
      addTearDown(ctrl.dispose);

      await ctrl.connectToMachine(_machine('m-view'));
      ctrl.activeWorkspace = '/repo';
      socket.sent.clear();

      late BuildContext hostContext;
      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData.dark(),
          home: Scaffold(
            body: Builder(
              builder: (ctx) {
                hostContext = ctx;
                return const SizedBox.shrink();
              },
            ),
          ),
        ),
      );

      unawaited(
        showWorkspaceFileViewerSheet(
          hostContext,
          ctrl: ctrl,
          rawTarget: 'file:///repo/big.dart#L120-L121',
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));

      final initialReq = socket.sent.singleWhere((e) => e['type'] == 'workspace.read_file');
      final initialPayload = initialReq['payload'] as Map<String, dynamic>;
      expect(initialPayload['path'], '/repo/big.dart');
      expect(initialPayload['startLine'], 80);

      final lines = List<String>.generate(400, (i) => 'line_${80 + i}');
      socket.emitServer(
        'workspace.read_file.result',
        {
          'ok': true,
          'path': '/repo/big.dart',
          'relativePath': 'big.dart',
          'fileName': 'big.dart',
          'language': 'dart',
          'content': lines.join('\n'),
          'startLine': 80,
          'endLine': 479,
          'totalLines': 900,
          'truncated': true,
        },
        reqId: initialReq['reqId'] as String,
      );
      await tester.pumpAndSettle();

      // Line numbers, range badge, and pagination buttons.
      expect(find.text('120'), findsOneWidget);
      expect(find.text('121'), findsOneWidget);
      expect(find.text('L120–L121'), findsOneWidget);
      expect(find.text('Загрузить строки выше (1–79)'), findsOneWidget);
      expect(find.text('Загрузить строки ниже (480–900)'), findsOneWidget);

      // Exactly 2 lines (120 and 121) carry the target highlight background & left accent border.
      final highlightedRows = tester.widgetList<Container>(find.byType(Container)).where((c) {
        final dec = c.decoration;
        if (dec is! BoxDecoration) return false;
        final border = dec.border;
        return dec.color == TelemetryColors.accent.withValues(alpha: 0.18) &&
            border is Border &&
            border.left.color == TelemetryColors.accentBright;
      }).toList();
      expect(highlightedRows, hasLength(2));

      // Trigger loading lines above and verify request bounds & merged output.
      await tester.ensureVisible(find.text('Загрузить строки выше (1–79)'));
      await tester.tap(find.text('Загрузить строки выше (1–79)'));
      await tester.pump();
      final readReqs = socket.sent.where((e) => e['type'] == 'workspace.read_file').toList();
      expect(readReqs, hasLength(2));
      expect((readReqs.last['payload'] as Map)['startLine'], 1);
      expect((readReqs.last['payload'] as Map)['endLine'], 79);

      final aboveLines = List<String>.generate(79, (i) => 'line_${1 + i}');
      socket.emitServer(
        'workspace.read_file.result',
        {
          'ok': true,
          'path': '/repo/big.dart',
          'fileName': 'big.dart',
          'language': 'dart',
          'content': aboveLines.join('\n'),
          'startLine': 1,
          'endLine': 79,
          'totalLines': 900,
        },
        reqId: readReqs.last['reqId'] as String,
      );
      await tester.pumpAndSettle();

      expect(find.text('Загрузить строки выше (1–79)'), findsNothing);
      expect(find.text('Загрузить строки ниже (480–900)'), findsOneWidget);
      expect(find.text('L1–L479 из 900'), findsOneWidget);
    });

    testWidgets('showWorkspaceFileViewerSheet renders 403 and 415 errors', (tester) async {
      tester.view.physicalSize = const Size(1080, 2400);
      tester.view.devicePixelRatio = 2.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final socket = _FakeSocket();
      final ctrl = BridgeController(
        httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
        socketFactory: (_) => socket,
        cacheService: OfflineCacheService(),
        lanScanner: () async => const [],
      );
      addTearDown(ctrl.dispose);

      await ctrl.connectToMachine(_machine('m-err'));
      socket.sent.clear();

      late BuildContext hostContext;
      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData.dark(),
          home: Scaffold(
            body: Builder(
              builder: (ctx) {
                hostContext = ctx;
                return const SizedBox.shrink();
              },
            ),
          ),
        ),
      );

      // 403 Forbidden
      unawaited(
        showWorkspaceFileViewerSheet(
          hostContext,
          ctrl: ctrl,
          rawTarget: 'file:///etc/shadow',
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));

      final req403 = socket.sent.lastWhere((e) => e['type'] == 'workspace.read_file');
      socket.emitServer(
        'workspace.read_file.result',
        {
          'ok': false,
          'status': 403,
          'error': 'Доступ вне workspace запрещён',
        },
        reqId: req403['reqId'] as String,
      );
      await tester.pumpAndSettle();

      expect(find.text('Доступ к файлу запрещён'), findsOneWidget);
      expect(find.text('Доступ вне workspace запрещён'), findsOneWidget);

      Navigator.of(hostContext).pop();
      await tester.pumpAndSettle();

      // 415 Unsupported Media Type (binary file)
      unawaited(
        showWorkspaceFileViewerSheet(
          hostContext,
          ctrl: ctrl,
          rawTarget: 'file:///repo/blob.bin',
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));

      final req415 = socket.sent.lastWhere((e) => e['type'] == 'workspace.read_file');
      socket.emitServer(
        'workspace.read_file.result',
        {
          'ok': false,
          'status': 415,
          'isBinary': true,
          'error': 'Обнаружены бинарные байты',
        },
        reqId: req415['reqId'] as String,
      );
      await tester.pumpAndSettle();

      expect(find.text('Бинарный файл'), findsOneWidget);
      expect(find.text('Обнаружены бинарные байты'), findsOneWidget);
    });
  });

  group('#17 PendingOutboundPrompt & OfflineCacheService', () {
    test('PendingOutboundPrompt.toJson/fromJson preserves metadata and resets optimisticSeq', () {
      final original = PendingOutboundPrompt(
        reqId: 'req-42',
        conversationId: 'conv-7',
        prompt: 'Ship Wave 4',
        workspace: '/repo/app',
        optimisticSeq: 999999,
        model: 'gemini-4-neon-xhigh',
        turbo: false,
        peerId: 'mach_beast',
        machineId: 'm-A',
        createdAtMs: 1734900000000,
      );

      final json = original.toJson();
      expect(json.containsKey('optimisticSeq'), isFalse);

      final restored = PendingOutboundPrompt.fromJson(json);
      expect(restored.reqId, 'req-42');
      expect(restored.conversationId, 'conv-7');
      expect(restored.prompt, 'Ship Wave 4');
      expect(restored.workspace, '/repo/app');
      expect(restored.model, 'gemini-4-neon-xhigh');
      expect(restored.turbo, isFalse);
      expect(restored.peerId, 'mach_beast');
      expect(restored.machineId, 'm-A');
      expect(restored.createdAtMs, 1734900000000);
      expect(restored.optimisticSeq, isNull);
    });

    test('OfflineCacheService drafts enforce cap 30, char cap 16384, and empty deletion', () async {
      final cache = OfflineCacheService();

      for (var i = 0; i < 35; i++) {
        await cache.saveDraft('m-draft', 's-$i', 'text $i');
      }
      final capped = await cache.loadDrafts('m-draft');
      expect(capped.length, 30);
      expect(capped.containsKey('s-0'), isFalse);
      expect(capped.containsKey('s-4'), isFalse);
      expect(capped['s-34'], 'text 34');

      // Char cap 16384
      final oversized = 'x' * 20000;
      await cache.saveDraft('m-draft', 's-big', oversized);
      final afterBig = await cache.loadDrafts('m-draft');
      expect(afterBig['s-big']!.length, 16384);

      // Empty string deletes draft; clearing all removes SharedPreferences key.
      await cache.saveDraft('m-single', 's-1', 'hello');
      await cache.saveDraft('m-single', 's-1', '   ');
      final afterDelete = await cache.loadDrafts('m-single');
      expect(afterDelete, isEmpty);
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.containsKey('agy_drafts_v1_m-single'), isFalse);
    });

    test('OfflineCacheService pending prompts enforce cap 25 and remove key when empty', () async {
      final cache = OfflineCacheService();
      final items = List<PendingOutboundPrompt>.generate(
        30,
        (i) => PendingOutboundPrompt(
          reqId: 'req-$i',
          conversationId: 'conv-$i',
          prompt: 'prompt $i',
          optimisticSeq: i,
          peerId: 'peer-$i',
          machineId: 'm-q',
          createdAtMs: 1000 + i,
        ),
      );

      await cache.savePendingPrompts('m-q', items);
      final loaded = await cache.loadPendingPrompts('m-q');
      expect(loaded.length, 25);
      expect(loaded.first.reqId, 'req-5');
      expect(loaded.last.reqId, 'req-29');
      expect(loaded.last.optimisticSeq, isNull);

      await cache.savePendingPrompts('m-q', const []);
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.containsKey('agy_pending_prompts_v1_m-q'), isFalse);
      expect(await cache.loadPendingPrompts('m-q'), isEmpty);
    });
  });

  group('#17 BridgeController queue persistence, replay, matching, and drafts', () {
    test('switching Machine A -> B preserves A queue; fresh controller hydrates before ready and sends once', () async {
      final cache = OfflineCacheService();
      final machineA = _machine('m-A', lanUrl: 'http://192.168.1.10:7443');
      final machineB = _machine('m-B', lanUrl: 'http://192.168.1.20:7443');

      final gateA1 = Completer<void>();
      final sockA1 = _FakeSocket(readyGate: gateA1);
      final sockB = _FakeSocket();

      final ctrl1 = BridgeController(
        httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
        socketFactory: (uri) => uri.host == '192.168.1.10' ? sockA1 : sockB,
        cacheService: cache,
        lanScanner: () async => const [],
      );
      addTearDown(ctrl1.dispose);

      // Connect to A (socket.ready intentionally paused), enqueue prompt with peerId.
      final connA1 = ctrl1.connectToMachine(machineA);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      ctrl1.setNewChatPeerId('mach_beast');
      ctrl1.sendPrompt('Queued on A while offline');
      await Future<void>.delayed(const Duration(milliseconds: 20));

      final queuedA = await cache.loadPendingPrompts('m-A');
      expect(queuedA, hasLength(1));
      expect(queuedA.first.peerId, 'mach_beast');
      final queuedReqId = queuedA.first.reqId;

      // Switch to Machine B; Machine A's persisted queue MUST remain on disk untouched.
      await ctrl1.connectToMachine(machineB);
      gateA1.complete();
      await connA1;

      expect(ctrl1.activeMachine?.machineId, 'm-B');
      expect(ctrl1.pendingOutboundPrompts, isEmpty);
      expect(
        sockB.sent.where((e) => e['type'] == 'chat.new' || e['type'] == 'chat.send'),
        isEmpty,
      );
      final stillOnDisk = await cache.loadPendingPrompts('m-A');
      expect(stillOnDisk, hasLength(1));
      expect(stillOnDisk.first.reqId, queuedReqId);
      expect(stillOnDisk.first.peerId, 'mach_beast');

      // Fresh controller connecting to A must hydrate BEFORE socket.ready and dispatch EXACTLY ONCE.
      final gateA2 = Completer<void>();
      final sockA2 = _FakeSocket(readyGate: gateA2);
      final ctrl2 = BridgeController(
        httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
        socketFactory: (_) => sockA2,
        cacheService: cache,
        lanScanner: () async => const [],
      );
      addTearDown(ctrl2.dispose);

      final connA2 = ctrl2.connectToMachine(machineA);
      await Future<void>.delayed(const Duration(milliseconds: 20));

      expect(gateA2.isCompleted, isFalse);
      expect(ctrl2.phase, ConnectionPhase.connecting);
      expect(ctrl2.pendingOutboundPrompts, hasLength(1));
      expect(ctrl2.pendingOutboundPrompts.first.reqId, queuedReqId);
      expect(ctrl2.pendingOutboundPrompts.first.peerId, 'mach_beast');
      expect(sockA2.sent, isEmpty);

      gateA2.complete();
      await connA2;

      final dispatched = sockA2.sent.where((e) => e['type'] == 'chat.new').toList();
      expect(dispatched, hasLength(1));
      expect(dispatched.first['reqId'], queuedReqId);
      expect((dispatched.first['payload'] as Map)['prompt'], 'Queued on A while offline');
      expect((dispatched.first['payload'] as Map)['peerId'], 'mach_beast');

      // Resuming while already connected does not duplicate dispatch.
      ctrl2.onAppResumed();
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(sockA2.sent.where((e) => e['type'] == 'chat.new'), hasLength(1));
    });

    test('chat.send.result with mismatched reqId does not drop another pending prompt', () async {
      final socket = _FakeSocket();
      final ctrl = BridgeController(
        httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
        socketFactory: (_) => socket,
        cacheService: OfflineCacheService(),
        lanScanner: () async => const [],
      );
      addTearDown(ctrl.dispose);

      await ctrl.connectToMachine(_machine('m-match'));
      ctrl.activeConversationId = 'conv-1';
      ctrl.sendPrompt('First prompt');
      ctrl.sendPrompt('Second prompt');
      expect(ctrl.pendingOutboundPrompts, hasLength(2));

      final firstReqId = ctrl.pendingOutboundPrompts[0].reqId;
      final secondReqId = ctrl.pendingOutboundPrompts[1].reqId;

      // Mismatched reqId (even with matching conversationId!) must leave queue untouched.
      socket.emitServer(
        'chat.send.result',
        {'ok': true, 'conversationId': 'conv-1'},
        reqId: 'unknown-req-999',
      );
      await Future<void>.delayed(Duration.zero);
      expect(ctrl.pendingOutboundPrompts.map((p) => p.reqId).toList(), [firstReqId, secondReqId]);

      // Matching second reqId removes only the second entry.
      socket.emitServer(
        'chat.send.result',
        {'ok': true, 'conversationId': 'conv-1'},
        reqId: secondReqId,
      );
      await Future<void>.delayed(Duration.zero);
      expect(ctrl.pendingOutboundPrompts.map((p) => p.reqId).toList(), [firstReqId]);
    });

    test('flushDraftNow persists draft and fresh controller restores without overwriting dirty draft', () async {
      final cache = OfflineCacheService();
      final machine = _machine('m-drafts');

      final ctrl1 = BridgeController(
        httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
        socketFactory: (_) => _FakeSocket(),
        cacheService: cache,
        lanScanner: () async => const [],
      );
      addTearDown(ctrl1.dispose);

      await ctrl1.connectToMachine(machine);
      ctrl1.setDraftForSession('conv-1', 'Persisted draft 1');
      ctrl1.setDraftForSession('conv-2', 'Persisted draft 2');
      ctrl1.flushDraftNow('conv-1');
      ctrl1.flushDraftNow('conv-2');
      await Future<void>.delayed(const Duration(milliseconds: 20));

      final onDisk = await cache.loadDrafts('m-drafts');
      expect(onDisk['conv-1'], 'Persisted draft 1');
      expect(onDisk['conv-2'], 'Persisted draft 2');

      // Deterministic race test: user edits conv-1 before async loadDrafts returns.
      final draftsGate = Completer<Map<String, String>>();
      final delayedCache = _DelayedDraftCacheService(draftsGate);
      final ctrl2 = BridgeController(
        httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
        socketFactory: (_) => _FakeSocket(),
        cacheService: delayedCache,
        lanScanner: () async => const [],
      );
      addTearDown(ctrl2.dispose);

      final connFuture = ctrl2.connectToMachine(machine);
      await delayedCache.draftsStarted.future;
      ctrl2.setDraftForSession('conv-1', 'Dirty user draft');
      draftsGate.complete(onDisk);
      await connFuture;
      await Future<void>.delayed(const Duration(milliseconds: 20));

      expect(ctrl2.draftForSession('conv-1'), 'Dirty user draft');
      expect(ctrl2.draftForSession('conv-2'), 'Persisted draft 2');
    });
  });

  group('#17 ChatView offline banner and queue bar', () {
    testWidgets('shows offline cache banner and local queue bar with working cancel button', (tester) async {
      tester.view.physicalSize = const Size(1080, 2400);
      tester.view.devicePixelRatio = 2.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final gate = Completer<void>();
      final ctrl = BridgeController(
        httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
        socketFactory: (_) => _FakeSocket(readyGate: gate),
        cacheService: OfflineCacheService(),
        lanScanner: () async => const [],
      );
      var disposed = false;
      addTearDown(() {
        if (!gate.isCompleted) gate.complete();
        if (!disposed) ctrl.dispose();
      });

      final conn = ctrl.connectToMachine(_machine('m-offline'));
      await tester.pump(const Duration(milliseconds: 25));

      ctrl.activeConversationId = 'conv-off';
      ctrl.activeSteps = const [
        AgentStep(
          seq: 1,
          stepIndex: 1,
          role: 'assistant',
          status: 'DONE',
          thinking: '',
          content: 'Закэшированный ответ',
          toolCalls: [],
        ),
      ];
      ctrl.sendPrompt('Отложенное сообщение');

      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData.dark(),
          home: Scaffold(
            body: ListenableBuilder(
              listenable: ctrl,
              builder: (_, _) => AgentChatView(
                controller: ctrl,
                onOpenArtifact: (_) {},
              ),
            ),
          ),
        ),
      );
      await tester.pump();

      expect(ctrl.phase, isNot(ConnectionPhase.connected));
      expect(ctrl.isShowingOfflineCache, isTrue);
      expect(find.textContaining('Офлайн-кэш'), findsOneWidget);
      expect(find.text('В офлайн-очереди: 1'), findsOneWidget);
      expect(find.text('Отложенное сообщение'), findsWidgets);

      final cancelBtn = find.byTooltip('Отменить отправку');
      expect(cancelBtn, findsOneWidget);
      await tester.tap(cancelBtn);
      await tester.pump();

      expect(ctrl.pendingOutboundPrompts, isEmpty);
      expect(find.text('В офлайн-очереди: 1'), findsNothing);

      await tester.pumpWidget(const SizedBox.shrink());
      gate.complete();
      await tester.pump();
      await conn;
      disposed = true;
      ctrl.dispose();
    });
  });

  group('Wave 4 regression fixes', () {
    testWidgets('(1) mounted AgentChatView switches Machine A -> B without leaking Draft A or overwriting Draft B', (tester) async {
      tester.view.physicalSize = const Size(1080, 2400);
      tester.view.devicePixelRatio = 2.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final cache = OfflineCacheService();
      final machineA = _machine('m-A', lanUrl: 'http://192.168.1.10:7443');
      final machineB = _machine('m-B', lanUrl: 'http://192.168.1.20:7443');
      await cache.saveDraft('m-B', '', 'Draft B');

      final sockA = _FakeSocket();
      final sockB = _FakeSocket();
      final ctrl = BridgeController(
        httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
        socketFactory: (uri) => uri.host == '192.168.1.10' ? sockA : sockB,
        cacheService: cache,
        lanScanner: () async => const [],
      );
      addTearDown(ctrl.dispose);

      await ctrl.connectToMachine(machineA);
      expect(ctrl.activeConversationId, isNull);

      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData.dark(),
          home: Scaffold(
            body: ListenableBuilder(
              listenable: ctrl,
              builder: (_, _) => AgentChatView(
                controller: ctrl,
                onOpenArtifact: (_) {},
              ),
            ),
          ),
        ),
      );
      await tester.pump();

      final composer = find.byType(TextField);
      expect(composer, findsOneWidget);
      await tester.enterText(composer, 'Draft A');
      await tester.pump();
      expect(tester.widget<TextField>(composer).controller!.text, 'Draft A');
      expect(ctrl.draftForSession(''), 'Draft A');

      await ctrl.connectToMachine(machineB);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      await tester.pump();

      expect(ctrl.activeMachine?.machineId, 'm-B');
      expect(ctrl.activeConversationId, isNull);
      expect(tester.takeException(), isNull);
      expect(tester.widget<TextField>(composer).controller!.text, 'Draft B');
      expect(tester.widget<TextField>(composer).controller!.text, isNot('Draft A'));
      expect(ctrl.draftForSession(''), 'Draft B');

      final persistedB = await cache.loadDrafts('m-B');
      final persistedA = await cache.loadDrafts('m-A');
      expect(persistedB[''], 'Draft B');
      expect(persistedA[''], 'Draft A');

      // Also verify switching to Machine C with an empty draft clears Draft B.
      final machineC = _machine('m-C', lanUrl: 'http://192.168.1.30:7443');
      await ctrl.connectToMachine(machineC);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      await tester.pump();

      expect(tester.takeException(), isNull);
      expect(tester.widget<TextField>(composer).controller!.text, isEmpty);
      expect((await cache.loadDrafts('m-C')).containsKey(''), isFalse);

      await tester.pumpWidget(const SizedBox.shrink());
    });

    testWidgets('(1) switching activeConversationId to session with /plan draft emits zero FlutterErrors', (tester) async {
      tester.view.physicalSize = const Size(1080, 2400);
      tester.view.devicePixelRatio = 2.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final ctrl = BridgeController(
        httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
        socketFactory: (_) => _FakeSocket(),
        cacheService: OfflineCacheService(),
        lanScanner: () async => const [],
      );
      addTearDown(ctrl.dispose);

      await ctrl.connectToMachine(_machine('m-plan'));
      ctrl.setDraftForSession('conv-plan', '/plan', immediate: true);

      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData.dark(),
          home: Scaffold(
            body: ListenableBuilder(
              listenable: ctrl,
              builder: (_, _) => AgentChatView(
                controller: ctrl,
                onOpenArtifact: (_) {},
              ),
            ),
          ),
        ),
      );
      await tester.pump();
      expect(tester.takeException(), isNull);

      ctrl.openSession('conv-plan');
      await tester.pump();
      expect(tester.takeException(), isNull);
      await tester.pump(const Duration(milliseconds: 50));
      expect(tester.takeException(), isNull);

      final composer = find.byType(TextField);
      expect(composer, findsOneWidget);
      expect(tester.widget<TextField>(composer).controller!.text, '/plan');

      await tester.pumpWidget(const SizedBox.shrink());
      expect(tester.takeException(), isNull);
    });

    testWidgets('(2) WorkspaceFileViewerSheet uses implicit peerId from activeConversationId', (tester) async {
      tester.view.physicalSize = const Size(1080, 2400);
      tester.view.devicePixelRatio = 2.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final socket = _FakeSocket();
      final ctrl = BridgeController(
        httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
        socketFactory: (_) => socket,
        cacheService: OfflineCacheService(),
        lanScanner: () async => const [],
      );
      addTearDown(ctrl.dispose);

      await ctrl.connectToMachine(_machine('m-peer'));
      ctrl.activeConversationId = 'peer:mach_beast:conv-9';
      ctrl.activeWorkspace = '/host/should-not-leak';
      socket.sent.clear();

      late BuildContext hostContext;
      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData.dark(),
          home: Scaffold(
            body: Builder(
              builder: (ctx) {
                hostContext = ctx;
                return const SizedBox.shrink();
              },
            ),
          ),
        ),
      );

      unawaited(
        showWorkspaceFileViewerSheet(
          hostContext,
          ctrl: ctrl,
          rawTarget: 'file:///srv/beast/main.dart',
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));

      final req = socket.sent.singleWhere((e) => e['type'] == 'workspace.read_file');
      final payload = req['payload'] as Map<String, dynamic>;
      expect(payload['peerId'], 'mach_beast');
      expect(payload['path'], '/srv/beast/main.dart');
      expect(payload.containsKey('workspace'), isFalse);

      socket.emitServer(
        'workspace.read_file.result',
        {
          'ok': true,
          'path': '/srv/beast/main.dart',
          'fileName': 'main.dart',
          'language': 'dart',
          'content': 'void main() {}',
          'startLine': 1,
          'endLine': 1,
          'totalLines': 1,
        },
        reqId: req['reqId'] as String,
      );
      await tester.pumpAndSettle();

      expect(find.text('L1–L1 из 1'), findsOneWidget);
      Navigator.of(hostContext).pop();
      await tester.pumpAndSettle();
    });

    testWidgets('(2) WorkspaceFileViewerSheet _loadBelow deduplicates overlap and preserves single empty line numbering', (tester) async {
      tester.view.physicalSize = const Size(1080, 2400);
      tester.view.devicePixelRatio = 2.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final socket = _FakeSocket();
      final ctrl = BridgeController(
        httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
        socketFactory: (_) => socket,
        cacheService: OfflineCacheService(),
        lanScanner: () async => const [],
      );
      addTearDown(ctrl.dispose);

      await ctrl.connectToMachine(_machine('m-below'));
      socket.sent.clear();

      late BuildContext hostContext;
      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData.dark(),
          home: Scaffold(
            body: Builder(
              builder: (ctx) {
                hostContext = ctx;
                return const SizedBox.shrink();
              },
            ),
          ),
        ),
      );

      unawaited(
        showWorkspaceFileViewerSheet(
          hostContext,
          ctrl: ctrl,
          rawTarget: 'file:///repo/overlap.dart',
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));

      final initReq = socket.sent.singleWhere((e) => e['type'] == 'workspace.read_file');
      final initLines = List<String>.generate(10, (i) => 'row_${i + 1}');
      socket.emitServer(
        'workspace.read_file.result',
        {
          'ok': true,
          'path': '/repo/overlap.dart',
          'fileName': 'overlap.dart',
          'language': 'dart',
          'content': initLines.join('\n'),
          'startLine': 1,
          'endLine': 10,
          'totalLines': 12,
          'truncated': true,
        },
        reqId: initReq['reqId'] as String,
      );
      await tester.pumpAndSettle();

      // Trigger _loadBelow and reply with overlapping range 9..11.
      await tester.ensureVisible(find.text('Загрузить строки ниже (11–12)'));
      await tester.tap(find.text('Загрузить строки ниже (11–12)'));
      await tester.pump();

      final belowReq1 = socket.sent.where((e) => e['type'] == 'workspace.read_file').last;
      expect((belowReq1['payload'] as Map)['startLine'], 11);
      expect((belowReq1['payload'] as Map)['endLine'], 12);

      socket.emitServer(
        'workspace.read_file.result',
        {
          'ok': true,
          'path': '/repo/overlap.dart',
          'fileName': 'overlap.dart',
          'language': 'dart',
          'content': 'row_9\nrow_10\nrow_11',
          'startLine': 9,
          'endLine': 11,
          'totalLines': 12,
        },
        reqId: belowReq1['reqId'] as String,
      );
      await tester.pumpAndSettle();

      // No duplicate rows for overlapped lines 9 and 10; line 11 appended once.
      final renderedTexts = tester
          .widgetList<SelectableText>(find.byType(SelectableText))
          .map((w) => w.textSpan?.toPlainText() ?? w.data ?? '')
          .toList();
      expect(renderedTexts.where((t) => t == 'row_9'), hasLength(1));
      expect(renderedTexts.where((t) => t == 'row_10'), hasLength(1));
      expect(renderedTexts.where((t) => t == 'row_11'), hasLength(1));
      expect(find.text('L1–L11 из 12'), findsOneWidget);
      expect(find.text('Загрузить строки ниже (12–12)'), findsOneWidget);

      // Load final single empty line (startLine == endLine == 12, content: '').
      await tester.ensureVisible(find.text('Загрузить строки ниже (12–12)'));
      await tester.tap(find.text('Загрузить строки ниже (12–12)'));
      await tester.pump();

      final belowReq2 = socket.sent.where((e) => e['type'] == 'workspace.read_file').last;
      expect((belowReq2['payload'] as Map)['startLine'], 12);
      expect((belowReq2['payload'] as Map)['endLine'], 12);

      socket.emitServer(
        'workspace.read_file.result',
        {
          'ok': true,
          'path': '/repo/overlap.dart',
          'fileName': 'overlap.dart',
          'language': 'dart',
          'content': '',
          'startLine': 12,
          'endLine': 12,
          'totalLines': 12,
        },
        reqId: belowReq2['reqId'] as String,
      );
      await tester.pumpAndSettle();

      expect(find.text('11'), findsOneWidget);
      expect(find.text('12'), findsOneWidget);
      expect(find.text('L1–L12 из 12'), findsOneWidget);
      expect(find.text('Загрузить строки ниже (12–12)'), findsNothing);

      Navigator.of(hostContext).pop();
      await tester.pumpAndSettle();
    });

    testWidgets('(2) WorkspaceFileViewerSheet _loadAbove retries contiguous slice on maxBytes gap', (tester) async {
      tester.view.physicalSize = const Size(1080, 2400);
      tester.view.devicePixelRatio = 2.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final socket = _FakeSocket();
      final ctrl = BridgeController(
        httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
        socketFactory: (_) => socket,
        cacheService: OfflineCacheService(),
        lanScanner: () async => const [],
      );
      addTearDown(ctrl.dispose);

      await ctrl.connectToMachine(_machine('m-above-gap'));
      socket.sent.clear();

      late BuildContext hostContext;
      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData.dark(),
          home: Scaffold(
            body: Builder(
              builder: (ctx) {
                hostContext = ctx;
                return const SizedBox.shrink();
              },
            ),
          ),
        ),
      );

      unawaited(
        showWorkspaceFileViewerSheet(
          hostContext,
          ctrl: ctrl,
          rawTarget: 'file:///repo/wide.dart#L405',
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));

      final initReq = socket.sent.singleWhere((e) => e['type'] == 'workspace.read_file');
      final initLines = List<String>.generate(10, (i) => 'tail_${401 + i}');
      socket.emitServer(
        'workspace.read_file.result',
        {
          'ok': true,
          'path': '/repo/wide.dart',
          'fileName': 'wide.dart',
          'language': 'dart',
          'content': initLines.join('\n'),
          'startLine': 401,
          'endLine': 410,
          'totalLines': 410,
          'truncated': true,
        },
        reqId: initReq['reqId'] as String,
      );
      await tester.pumpAndSettle();

      await tester.ensureVisible(find.text('Загрузить строки выше (1–400)'));
      await tester.tap(find.text('Загрузить строки выше (1–400)'));
      await tester.pump();

      // First _loadAbove request asks for 1..400; server truncates by maxBytes to 1..100.
      final aboveReq1 = socket.sent.where((e) => e['type'] == 'workspace.read_file').last;
      expect((aboveReq1['payload'] as Map)['startLine'], 1);
      expect((aboveReq1['payload'] as Map)['endLine'], 400);

      final gapLines = List<String>.generate(100, (i) => 'early_${1 + i}');
      socket.emitServer(
        'workspace.read_file.result',
        {
          'ok': true,
          'path': '/repo/wide.dart',
          'fileName': 'wide.dart',
          'language': 'dart',
          'content': gapLines.join('\n'),
          'startLine': 1,
          'endLine': 100,
          'totalLines': 410,
          'truncated': true,
        },
        reqId: aboveReq1['reqId'] as String,
      );
      await tester.pump();

      // Retry must request the contiguous slice 301..400.
      final readReqs = socket.sent.where((e) => e['type'] == 'workspace.read_file').toList();
      expect(readReqs, hasLength(3));
      final aboveReq2 = readReqs.last;
      expect((aboveReq2['payload'] as Map)['startLine'], 301);
      expect((aboveReq2['payload'] as Map)['endLine'], 400);

      final contiguousLines = List<String>.generate(100, (i) => 'mid_${301 + i}');
      socket.emitServer(
        'workspace.read_file.result',
        {
          'ok': true,
          'path': '/repo/wide.dart',
          'fileName': 'wide.dart',
          'language': 'dart',
          'content': contiguousLines.join('\n'),
          'startLine': 301,
          'endLine': 400,
          'totalLines': 410,
        },
        reqId: aboveReq2['reqId'] as String,
      );
      await tester.pumpAndSettle();

      expect(find.text('L301–L410 из 410'), findsOneWidget);
      expect(find.text('Загрузить строки выше (1–300)'), findsOneWidget);
      expect(find.text('301'), findsOneWidget);
      expect(find.text('400'), findsOneWidget);
      expect(find.text('401'), findsOneWidget);
      expect(find.textContaining('Не удалось загрузить'), findsNothing);

      Navigator.of(hostContext).pop();
      await tester.pumpAndSettle();
    });

    test('(3) sendPrompt before delayed loadPendingPrompts finishes keeps FIFO [P1, P2] and persists both', () async {
      final pendingGate = Completer<List<PendingOutboundPrompt>>();
      final delayedCache = _DelayedPendingCacheService(pendingGate);
      final socketGate = Completer<void>();

      final ctrl = BridgeController(
        httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
        socketFactory: (_) => _FakeSocket(readyGate: socketGate),
        cacheService: delayedCache,
        lanScanner: () async => const [],
      );
      addTearDown(() {
        if (!socketGate.isCompleted) socketGate.complete();
        ctrl.dispose();
      });

      final conn = ctrl.connectToMachine(_machine('m-A'));
      await delayedCache.pendingStarted.future;

      ctrl.sendPrompt('P2');
      expect(ctrl.pendingOutboundPrompts.map((p) => p.prompt).toList(), ['P2']);

      pendingGate.complete([
        PendingOutboundPrompt(
          reqId: 'req-p1',
          conversationId: null,
          prompt: 'P1',
          optimisticSeq: null,
          machineId: 'm-A',
          createdAtMs: 1000,
        ),
      ]);
      await Future<void>.delayed(const Duration(milliseconds: 25));

      expect(ctrl.pendingOutboundPrompts.map((p) => p.prompt).toList(), ['P1', 'P2']);

      final persisted = await OfflineCacheService().loadPendingPrompts('m-A');
      expect(persisted.map((p) => p.prompt).toList(), ['P1', 'P2']);

      socketGate.complete();
      await conn;
    });

    test('(3) rapid Machine A -> B -> A switch waits for m-A draft write and restores it', () async {
      final cache = OfflineCacheService();
      final machineA = _machine('m-A', lanUrl: 'http://192.168.1.10:7443');
      final machineB = _machine('m-B', lanUrl: 'http://192.168.1.20:7443');
      final sockA = _FakeSocket();
      final sockB = _FakeSocket();

      final ctrl = BridgeController(
        httpClient: MockClient((_) async => http.Response('{"ok":true}', 200)),
        socketFactory: (uri) => uri.host == '192.168.1.10' ? sockA : sockB,
        cacheService: cache,
        lanScanner: () async => const [],
      );
      addTearDown(ctrl.dispose);

      await ctrl.connectToMachine(machineA);
      ctrl.setDraftForSession('', 'Draft A rapid');

      // Switch A -> B -> A synchronously before debounced/async save finishes.
      final switchToB = ctrl.connectToMachine(machineB);
      final switchBackToA = ctrl.connectToMachine(machineA);
      await Future.wait([switchToB, switchBackToA]);
      await Future<void>.delayed(const Duration(milliseconds: 25));

      expect(ctrl.activeMachine?.machineId, 'm-A');
      expect(ctrl.draftForSession(''), 'Draft A rapid');
      expect((await cache.loadDrafts('m-A'))[''], 'Draft A rapid');
    });

    testWidgets('(3) MarkdownBodyView strips trailing colon on bare file:///a.dart: while preserving file:///a.dart:42', (tester) async {
      final taps = <({String target, String label})>[];

      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData.dark(),
          home: Scaffold(
            body: MarkdownBodyView(
              data: 'см. file:///a.dart: и ещё file:///a.dart:42',
              onTapLink: (target, label) => taps.add((target: target, label: label)),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('a.dart'), findsOneWidget);
      expect(find.text('a.dart:'), findsNothing);
      expect(find.text('a.dart#L42'), findsOneWidget);

      final richText = tester.widget<SelectableText>(find.byType(SelectableText));
      expect(richText.textSpan!.toPlainText(), contains(': и ещё '));

      await tester.tap(find.text('a.dart'));
      await tester.pump();
      await tester.tap(find.text('a.dart#L42'));
      await tester.pump();

      expect(taps, hasLength(2));
      expect(taps[0].target, 'file:///a.dart');
      expect(taps[0].label, 'a.dart');
      expect(taps[1].target, 'file:///a.dart:42');
      expect(taps[1].label, 'a.dart#L42');
    });
  });
}
