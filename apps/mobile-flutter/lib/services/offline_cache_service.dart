import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

import '../models/remote_models.dart';
import 'rpc_transport.dart';

/// Bounded local cache for instant 0ms cold launch and full offline reading of
/// sessions, steps, workspaces, pinned sessions, and Markdown plan artifacts.
class OfflineCacheService {
  static const String _pinnedKey = 'agy_cache_pinned_sessions_v1';
  static const String _machinePrefix = 'agy_cache_machine_v1_';
  static const String _detailLruKey = 'agy_cache_detail_lru_v1';
  static const String _detailPrefix = 'agy_cache_detail_v1_';
  static const String _artifactLruKey = 'agy_cache_artifact_lru_v1';
  static const String _artifactPrefix = 'agy_cache_artifact_v1_';
  static const String _draftsPrefix = 'agy_drafts_v1_';
  static const String _pendingPromptsPrefix = 'agy_pending_prompts_v1_';

  static const int maxCachedSessions = 18;
  static const int maxStepsPerCachedSession = 120;
  static const int maxCachedArtifacts = 30;
  static const int maxArtifactChars = 260000;
  static const int maxCachedDrafts = 30;
  static const int maxDraftChars = 16384;
  static const int maxCachedPendingPrompts = 25;

  final Map<String, String> _searchPreviewBySession = {};
  final Map<String, Future<void>> _draftWriteChains = {};
  final Map<String, Future<void>> _pendingWriteChains = <String, Future<void>>{};

  Future<Set<String>> loadPinnedSessions() async {
    final prefs = await SharedPreferences.getInstance();
    final list = prefs.getStringList(_pinnedKey) ?? const <String>[];
    return list.where((s) => s.isNotEmpty).toSet();
  }

  Future<void> savePinnedSessions(Set<String> ids) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setStringList(_pinnedKey, ids.toList());
  }

  Future<({List<SessionSummary> sessions, List<WorkspaceInfo> workspaces, String activeWorkspace})>
      loadMachineSnapshot(String machineId) async {
    if (machineId.isEmpty) {
      return (
        sessions: const <SessionSummary>[],
        workspaces: const <WorkspaceInfo>[],
        activeWorkspace: '',
      );
    }
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString('$_machinePrefix$machineId');
    if (raw == null || raw.isEmpty) {
      return (
        sessions: const <SessionSummary>[],
        workspaces: const <WorkspaceInfo>[],
        activeWorkspace: '',
      );
    }
    try {
      final map = jsonDecode(raw) as Map<String, dynamic>;
      final sessions = (map['sessions'] as List? ?? const [])
          .whereType<Map>()
          .map((e) => SessionSummary.fromJson(Map<String, dynamic>.from(e)))
          .where((s) => !s.isSubagent)
          .toList();
      final workspaces = (map['workspaces'] as List? ?? const [])
          .whereType<Map>()
          .map((e) => WorkspaceInfo.fromJson(Map<String, dynamic>.from(e)))
          .toList();
      final activeWs = (map['activeWorkspace'] ?? '').toString();
      return (sessions: sessions, workspaces: workspaces, activeWorkspace: activeWs);
    } catch (_) {
      return (
        sessions: const <SessionSummary>[],
        workspaces: const <WorkspaceInfo>[],
        activeWorkspace: '',
      );
    }
  }

  Future<void> saveMachineSnapshot({
    required String machineId,
    required List<SessionSummary> sessions,
    required List<WorkspaceInfo> workspaces,
    required String activeWorkspace,
  }) async {
    if (machineId.isEmpty) return;
    final prefs = await SharedPreferences.getInstance();
    final payload = jsonEncode({
      'updatedAtMs': DateTime.now().millisecondsSinceEpoch,
      'activeWorkspace': activeWorkspace,
      'sessions': sessions.take(60).map((s) => s.toJson()).toList(),
      'workspaces': workspaces.take(25).map((w) => w.toJson()).toList(),
    });
    await prefs.setString('$_machinePrefix$machineId', payload);
  }

  Future<({List<AgentStep> steps, List<ArtifactInfo> artifacts})?> loadSessionDetail(
    String conversationId,
  ) async {
    if (conversationId.isEmpty) return null;
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString('$_detailPrefix$conversationId');
    if (raw == null || raw.isEmpty) return null;
    try {
      final map = jsonDecode(raw) as Map<String, dynamic>;
      final steps = (map['steps'] as List? ?? const [])
          .whereType<Map>()
          .map((e) => AgentStep.fromJson(Map<String, dynamic>.from(e)))
          .toList();
      final artifacts = (map['artifacts'] as List? ?? const [])
          .whereType<Map>()
          .map((e) => ArtifactInfo.fromJson(Map<String, dynamic>.from(e)))
          .toList();
      _indexSessionSearchPreview(conversationId, steps);
      return (steps: steps, artifacts: artifacts);
    } catch (_) {
      return null;
    }
  }

  Future<void> saveSessionDetail({
    required String conversationId,
    required List<AgentStep> steps,
    required List<ArtifactInfo> artifacts,
  }) async {
    if (conversationId.isEmpty) return;
    final persistedSteps = steps
        .where((s) => s.stepIndex != 999999)
        .toList();
    final tail = persistedSteps.length > maxStepsPerCachedSession
        ? persistedSteps.sublist(persistedSteps.length - maxStepsPerCachedSession)
        : persistedSteps;
    _indexSessionSearchPreview(conversationId, tail);

    final prefs = await SharedPreferences.getInstance();
    final raw = jsonEncode({
      'updatedAtMs': DateTime.now().millisecondsSinceEpoch,
      'steps': tail.map((s) => s.toJson()).toList(),
      'artifacts': artifacts.map((a) => a.toJson()).toList(),
    });
    await prefs.setString('$_detailPrefix$conversationId', raw);

    final lru = (prefs.getStringList(_detailLruKey) ?? <String>[]).toList();
    lru.remove(conversationId);
    lru.insert(0, conversationId);
    while (lru.length > maxCachedSessions) {
      final evicted = lru.removeLast();
      _searchPreviewBySession.remove(evicted);
      await prefs.remove('$_detailPrefix$evicted');
    }
    await prefs.setStringList(_detailLruKey, lru);
  }

  Future<void> warmSearchIndex() async {
    final prefs = await SharedPreferences.getInstance();
    final lru = prefs.getStringList(_detailLruKey) ?? const <String>[];
    for (final convId in lru) {
      if (_searchPreviewBySession.containsKey(convId)) continue;
      await loadSessionDetail(convId);
    }
  }

  bool hasCachedDetailSync(String conversationId) =>
      _searchPreviewBySession.containsKey(conversationId);

  String getCachedSearchText(String conversationId) =>
      _searchPreviewBySession[conversationId] ?? '';

  void _indexSessionSearchPreview(String conversationId, List<AgentStep> steps) {
    final buf = StringBuffer();
    final start = steps.length > 24 ? steps.length - 24 : 0;
    for (var i = start; i < steps.length; i++) {
      final content = steps[i].content.trim();
      if (content.isEmpty) continue;
      buf.write(content.length > 400 ? content.substring(0, 400) : content);
      buf.write(' ');
    }
    _searchPreviewBySession[conversationId] = buf.toString().toLowerCase();
  }

  Future<String?> loadArtifactMarkdown(String conversationId, String fileName) async {
    if (conversationId.isEmpty || fileName.isEmpty) return null;
    final prefs = await SharedPreferences.getInstance();
    return prefs.getString('$_artifactPrefix$conversationId::$fileName');
  }

  Future<void> saveArtifactMarkdown(
    String conversationId,
    String fileName,
    String content,
  ) async {
    if (conversationId.isEmpty || fileName.isEmpty || content.isEmpty) return;
    final keyId = '$conversationId::$fileName';
    final clipped =
        content.length > maxArtifactChars ? content.substring(0, maxArtifactChars) : content;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString('$_artifactPrefix$keyId', clipped);

    final lru = (prefs.getStringList(_artifactLruKey) ?? <String>[]).toList();
    lru.remove(keyId);
    lru.insert(0, keyId);
    while (lru.length > maxCachedArtifacts) {
      final evicted = lru.removeLast();
      await prefs.remove('$_artifactPrefix$evicted');
    }
    await prefs.setStringList(_artifactLruKey, lru);
  }

  Future<Map<String, String>> loadDrafts(String machineId) async {
    if (machineId.isEmpty) return <String, String>{};
    await (_draftWriteChains[machineId] ?? Future<void>.value()).catchError((_) {});
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString('$_draftsPrefix$machineId');
    if (raw == null || raw.isEmpty) return <String, String>{};
    try {
      final decoded = jsonDecode(raw);
      if (decoded is! Map) return <String, String>{};
      final out = <String, String>{};
      for (final entry in decoded.entries) {
        final key = entry.key.toString();
        final value = entry.value?.toString() ?? '';
        if (value.trim().isEmpty) continue;
        out[key] = value.length > maxDraftChars ? value.substring(0, maxDraftChars) : value;
      }
      return out;
    } catch (_) {
      return <String, String>{};
    }
  }

  Future<void> saveDraft(String machineId, String sessionKey, String text) {
    if (machineId.isEmpty) return Future.value();
    final prev = _draftWriteChains[machineId] ?? Future<void>.value();
    final next = prev.catchError((_) {}).then((_) async {
      final key = '$_draftsPrefix$machineId';
      final prefs = await SharedPreferences.getInstance();
      final current = <String, String>{};
      final raw = prefs.getString(key);
      if (raw != null && raw.isNotEmpty) {
        try {
          final decoded = jsonDecode(raw);
          if (decoded is Map) {
            for (final entry in decoded.entries) {
              final k = entry.key.toString();
              final v = entry.value?.toString() ?? '';
              if (v.trim().isNotEmpty) {
                current[k] = v.length > maxDraftChars ? v.substring(0, maxDraftChars) : v;
              }
            }
          }
        } catch (_) {}
      }

      if (text.trim().isEmpty) {
        current.remove(sessionKey);
      } else {
        final clipped = text.length > maxDraftChars ? text.substring(0, maxDraftChars) : text;
        current.remove(sessionKey);
        current[sessionKey] = clipped;
      }
      while (current.length > maxCachedDrafts) {
        current.remove(current.keys.first);
      }
      if (current.isEmpty) {
        await prefs.remove(key);
      } else {
        await prefs.setString(key, jsonEncode(current));
      }
    });
    _draftWriteChains[machineId] = next;
    return next.whenComplete(() {
      if (identical(_draftWriteChains[machineId], next)) {
        _draftWriteChains.remove(machineId);
      }
    });
  }

  Future<List<PendingOutboundPrompt>> loadPendingPrompts(String machineId) async {
    if (machineId.isEmpty) return const <PendingOutboundPrompt>[];
    await (_pendingWriteChains[machineId] ?? Future<void>.value()).catchError((_) {});
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString('$_pendingPromptsPrefix$machineId');
    if (raw == null || raw.isEmpty) return const <PendingOutboundPrompt>[];
    try {
      final decoded = jsonDecode(raw);
      if (decoded is! List) return const <PendingOutboundPrompt>[];
      final seen = <String>{};
      final out = <PendingOutboundPrompt>[];
      for (final item in decoded.whereType<Map>()) {
        final parsed = PendingOutboundPrompt.fromJson(Map<String, dynamic>.from(item));
        if (parsed.reqId.isEmpty || parsed.prompt.trim().isEmpty) continue;
        if (!seen.add(parsed.reqId)) continue;
        out.add(parsed);
      }
      if (out.length > maxCachedPendingPrompts) {
        return out.sublist(out.length - maxCachedPendingPrompts);
      }
      return out;
    } catch (_) {
      return const <PendingOutboundPrompt>[];
    }
  }

  Future<void> savePendingPrompts(String machineId, List<PendingOutboundPrompt> items) {
    if (machineId.isEmpty) return Future.value();
    final snapshot = List<PendingOutboundPrompt>.from(items);
    final prev = _pendingWriteChains[machineId] ?? Future<void>.value();
    final next = prev.catchError((_) {}).then((_) async {
      final key = '$_pendingPromptsPrefix$machineId';
      final prefs = await SharedPreferences.getInstance();
      if (snapshot.isEmpty) {
        await prefs.remove(key);
        return;
      }
      final tail = snapshot.length > maxCachedPendingPrompts
          ? snapshot.sublist(snapshot.length - maxCachedPendingPrompts)
          : snapshot;
      await prefs.setString(key, jsonEncode(tail.map((e) => e.toJson()).toList()));
    });
    _pendingWriteChains[machineId] = next;
    return next.whenComplete(() {
      if (identical(_pendingWriteChains[machineId], next)) {
        _pendingWriteChains.remove(machineId);
      }
    });
  }
}
