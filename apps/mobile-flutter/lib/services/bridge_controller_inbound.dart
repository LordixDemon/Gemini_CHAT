part of 'bridge_controller.dart';

extension _BridgeControllerInbound on BridgeController {
  void _updateActiveMachine(SavedMachine Function(SavedMachine current) updater) {
    final cur = activeMachine;
    if (cur == null) return;
    final next = updater(cur);
    activeMachine = next;
    final idx = savedMachines.indexWhere((m) => m.machineId == next.machineId);
    if (idx != -1) {
      savedMachines[idx] = next;
      unawaited(_persistMachines());
    }
  }

  bool _resolveMapWaiter(
    Map<String, Completer<Map<String, dynamic>?>> waiters,
    String? reqId,
    Map<String, dynamic> payload,
  ) {
    if (reqId != null && waiters.containsKey(reqId)) {
      final waiter = waiters.remove(reqId)!;
      if (!waiter.isCompleted) waiter.complete(payload);
      return true;
    }
    if ((reqId == null || reqId.isEmpty) && waiters.length == 1) {
      final key = waiters.keys.first;
      final waiter = waiters.remove(key)!;
      if (!waiter.isCompleted) waiter.complete(payload);
      return true;
    }
    return false;
  }

  void _resolveArtifactWaiter(String? fileName, String? content) {
    if (fileName != null && _artifactWaiters.containsKey(fileName)) {
      final bucket = _artifactWaiters[fileName]!;
      if (bucket.isNotEmpty) {
        final waiter = bucket.removeAt(0);
        if (bucket.isEmpty) _artifactWaiters.remove(fileName);
        if (!waiter.isCompleted) waiter.complete(content);
        return;
      }
    }
    if (_artifactWaiters.isNotEmpty) {
      final firstKey = _artifactWaiters.keys.first;
      final bucket = _artifactWaiters[firstKey]!;
      if (bucket.isNotEmpty) {
        final waiter = bucket.removeAt(0);
        if (bucket.isEmpty) _artifactWaiters.remove(firstKey);
        if (!waiter.isCompleted) waiter.complete(content);
      }
    }
  }

  String _normPrompt(String text) => text
      .replaceAll('\r\n', '\n')
      .split('\n')
      .map((line) => line.replaceFirst(RegExp(r'[ \t]+$'), ''))
      .join('\n')
      .trim();

  List<AgentStep> _keepUnmatchedOptimistic(
    List<AgentStep> pendingOptimistic,
    Iterable<AgentStep> realSteps,
  ) {
    if (pendingOptimistic.isEmpty) return const [];
    final realUsers = realSteps
        .where((s) => !s.isOptimistic && s.role == 'user')
        .toList();
    final matchedRealSeqs = <int>{};
    final remaining = <AgentStep>[];

    for (final opt in pendingOptimistic) {
      final target = _normPrompt(opt.content);
      final baselineSeq = _optimisticBaselineSeq[opt.seq] ??
          (opt.seq >= AgentStep.optimisticStepIndex ? -1 : opt.seq - 100000);
      AgentStep? matched;
      for (final step in realUsers) {
        if (matchedRealSeqs.contains(step.seq)) continue;
        if (_normPrompt(step.content) != target) continue;
        if (step.seq > baselineSeq) {
          matched = step;
          break;
        }
      }
      if (matched != null) {
        matchedRealSeqs.add(matched.seq);
        _optimisticBaselineSeq.remove(opt.seq);
      } else {
        remaining.add(opt);
      }
    }
    return remaining;
  }

  void _updateOptimisticStepStatus(int? optimisticSeq, String nextStatus) {
    var updated = false;
    activeSteps = activeSteps.map((s) {
      if (s.isOptimistic && !updated && (optimisticSeq == null || s.seq == optimisticSeq)) {
        updated = true;
        return s.copyWith(status: nextStatus);
      }
      return s;
    }).toList();
  }

  PendingOutboundPrompt? _consumeMatchingPendingPrompt(String? reqId, String? convId) {
    if (_pendingPrompts.isEmpty) return null;
    var idx = -1;
    if (reqId != null && reqId.isNotEmpty) {
      idx = _pendingPrompts.indexWhere((x) => x.reqId == reqId);
    } else if (convId != null && convId.isNotEmpty) {
      idx = _pendingPrompts.indexWhere((x) => x.conversationId == convId);
    }
    if (idx == -1) return null;
    final item = _pendingPrompts.removeAt(idx);
    item.ackTimer?.cancel();
    item.ackTimer = null;
    _persistPendingPrompts();
    return item;
  }

  void _updateWorkingTrackerAndNotify(List<SessionSummary> nextSessions, {bool notify = true}) {
    final nextWorking = <String>{};
    final nextPendingQ = <String>{};
    for (final s in nextSessions) {
      if (s.status == 'working') {
        nextWorking.add(s.id);
      } else if (notify &&
          _workingSessionIds.contains(s.id) &&
          !_stoppedSessionStepCounts.containsKey(s.id) &&
          _appInBackground &&
          notificationsEnabled) {
        final title = TelemetryFormatters.cleanSessionTitle(s.title);
        unawaited(
          _invokeAndroidMethod<bool>('showNotification', {
            'id': 74432,
            'channel': 'tasks',
            'title': 'Задача завершена',
            'body': title,
            'conversationId': s.id,
          }),
        );
      }
      if (s.hasPendingQuestion) {
        nextPendingQ.add(s.id);
        if (notify &&
            !_pendingQuestionSessionIds.contains(s.id) &&
            _appInBackground &&
            notificationsEnabled) {
          final title = TelemetryFormatters.cleanSessionTitle(s.title);
          unawaited(
            _invokeAndroidMethod<bool>('showNotification', {
              'id': 74433,
              'channel': 'approvals',
              'title': 'Агент задал вопрос',
              'body': title,
              'conversationId': s.id,
            }),
          );
        }
      }
    }
    _workingSessionIds
      ..clear()
      ..addAll(nextWorking);
    _pendingQuestionSessionIds
      ..clear()
      ..addAll(nextPendingQ);
  }

  void _updateSingleWorkingTrackerAndNotify(SessionSummary s) {
    if (s.hasPendingQuestion) {
      final added = _pendingQuestionSessionIds.add(s.id);
      if (added && _appInBackground && notificationsEnabled) {
        final title = TelemetryFormatters.cleanSessionTitle(s.title);
        unawaited(
          _invokeAndroidMethod<bool>('showNotification', {
            'id': 74433,
            'channel': 'approvals',
            'title': 'Агент задал вопрос',
            'body': title,
            'conversationId': s.id,
          }),
        );
      }
    } else {
      _pendingQuestionSessionIds.remove(s.id);
    }

    if (s.status == 'working') {
      _workingSessionIds.add(s.id);
      return;
    }
    final wasWorking = _workingSessionIds.remove(s.id);
    if (wasWorking &&
        !_stoppedSessionStepCounts.containsKey(s.id) &&
        _appInBackground &&
        notificationsEnabled) {
      final title = TelemetryFormatters.cleanSessionTitle(s.title);
      unawaited(
        _invokeAndroidMethod<bool>('showNotification', {
          'id': 74432,
          'channel': 'tasks',
          'title': 'Задача завершена',
          'body': title,
          'conversationId': s.id,
        }),
      );
    }
  }

  void _applyWorkspacesPayload(Map<String, dynamic> p) {
    if (p['activeWorkspace'] != null) {
      activeWorkspace = p['activeWorkspace'].toString();
      if (workspacePath.isEmpty) {
        workspacePath = activeWorkspace;
      }
    }
    if (p['workspaces'] is List) {
      workspaces = (p['workspaces'] as List)
          .whereType<Map>()
          .map((e) => WorkspaceInfo.fromJson(Map<String, dynamic>.from(e)))
          .toList();
    }
  }

  void _handleSocketMessage(dynamic raw) {
    if (raw is! String) return;
    _lastInboundMs = DateTime.now().millisecondsSinceEpoch;
    _pongWatchdogTimer?.cancel();
    _pongWatchdogTimer = null;

    Map<String, dynamic> env;
    try {
      env = jsonDecode(raw) as Map<String, dynamic>;
    } catch (_) {
      return;
    }

    final reqId = env['reqId']?.toString();
    final type = (env['type'] ?? '').toString();
    final p = env['payload'] is Map
        ? Map<String, dynamic>.from(env['payload'] as Map)
        : <String, dynamic>{};

    if (_handleSessionInbound(type, p, reqId)) return;
    if (_handleChatInbound(type, p, reqId)) return;
    if (_handleApprovalAndQuestionInbound(type, p, reqId)) return;
    if (_handleWorkspaceAndChangesInbound(type, p, reqId)) return;
    if (_handleOperationsInbound(type, p, reqId)) return;
    _handlePeerAndDeviceInbound(type, p, reqId);
  }

  bool _handleSessionInbound(String type, Map<String, dynamic> p, String? reqId) {
    switch (type) {
      case 'server.hello':
      case 'host.snapshot':
        final advertisedLan = (p['lanUrl'] ?? '').toString().trim();
        final advertisedCf = (p['cloudflareUrl'] ?? '').toString().trim();
        final macList = p['macAddresses'] is List
            ? (p['macAddresses'] as List)
                  .map((e) => e.toString().trim())
                  .where((s) => s.isNotEmpty)
                  .toList()
            : const <String>[];
        final advertisedMac = macList.isNotEmpty ? macList.first : '';
        final curMachine = activeMachine;
        if (curMachine != null &&
            ((advertisedLan.isNotEmpty && advertisedLan != curMachine.lanUrl) ||
                (advertisedCf.isNotEmpty && advertisedCf != curMachine.cloudflareUrl) ||
                (advertisedMac.isNotEmpty && advertisedMac != curMachine.macAddress))) {
          _updateActiveMachine(
            (m) => m.copyWith(
              lanUrl: advertisedLan.isNotEmpty ? advertisedLan : null,
              cloudflareUrl: advertisedCf.isNotEmpty ? advertisedCf : null,
              macAddress: advertisedMac.isNotEmpty ? advertisedMac : null,
            ),
          );
        }
        if (p['approvalMode'] != null) approvalMode = p['approvalMode'].toString();
        if (p['sessionApprovalModes'] is Map) {
          sessionApprovalModes = Map<String, String>.fromEntries(
            (p['sessionApprovalModes'] as Map).entries.map(
              (e) => MapEntry(e.key.toString(), e.value.toString()),
            ),
          );
        }
        if (p['queuedMessages'] is List) {
          bridgeQueuedMessages = (p['queuedMessages'] as List)
              .whereType<Map>()
              .map((e) => QueuedOutboundItem.fromJson(Map<String, dynamic>.from(e)))
              .toList();
        }
        if (p['schedules'] is List) {
          scheduledTasks = (p['schedules'] as List)
              .whereType<Map>()
              .map((e) => ScheduledTaskItem.fromJson(Map<String, dynamic>.from(e)))
              .toList();
        }
        if (p['defaultModel'] != null) selectedModel = p['defaultModel'].toString().trim();
        if (p['availableModels'] is List) {
          availableModels = (p['availableModels'] as List)
              .whereType<Map>()
              .map((e) => ModelOption.fromJson(Map<String, dynamic>.from(e)))
              .toList();
        }
        if (p['sessions'] is List) {
          sessions = (p['sessions'] as List)
              .whereType<Map>()
              .map((e) => _applyStoppedMask(SessionSummary.fromJson(Map<String, dynamic>.from(e))))
              .where((s) => !s.isSubagent)
              .toList();
          loadingSessions = false;
          sessionsFromCache = false;
          _updateWorkingTrackerAndNotify(sessions, notify: false);
        }
        if (p['lanPeers'] is List) {
          lanPeers = (p['lanPeers'] as List)
              .whereType<Map>()
              .map((e) => LanPeerInfo.fromJson(Map<String, dynamic>.from(e)))
              .toList();
          if (newChatPeerId.isNotEmpty &&
              !lanPeers.any((x) => x.peerId == newChatPeerId && x.isConnected)) {
            newChatPeerId = '';
          }
        }
        final resolvedHostModel = (p['resolvedDefaultModel'] ?? '').toString().trim();
        if (resolvedHostModel.isNotEmpty) {
          hostDefaultModel = resolvedHostModel;
        } else if (hostDefaultModel.isEmpty) {
          hostDefaultModel = sessions
              .map((s) => s.model.trim())
              .firstWhere((m) => m.isNotEmpty, orElse: () => '');
        }
        if (activeConversationId != null && activeSessionModel.isEmpty) {
          activeSessionModel = sessions
              .where((s) => s.id == activeConversationId)
              .map((s) => s.model.trim())
              .firstWhere((m) => m.isNotEmpty, orElse: () => '');
        }
        if (lastError != null &&
            (lastError!.contains('WebSocket') || lastError!.contains('подключ'))) {
          lastError = null;
        }
        _applyWorkspacesPayload(p);
        if (p['pendingApprovals'] is List) {
          pendingApprovals = (p['pendingApprovals'] as List)
              .whereType<Map>()
              .map((e) => ApprovalRequest.fromJson(Map<String, dynamic>.from(e)))
              .toList();
        }
        if (p['pendingQuestions'] is List) {
          pendingQuestions = (p['pendingQuestions'] as List)
              .whereType<Map>()
              .map((e) => PendingQuestion.fromJson(Map<String, dynamic>.from(e)))
              .toList();
        }
        if (p['pendingChanges'] is List) {
          pendingChanges = (p['pendingChanges'] as List)
              .whereType<Map>()
              .map((e) => PendingFileChange.fromJson(Map<String, dynamic>.from(e)))
              .toList();
        }
        if (p['currentDeviceId'] != null) {
          final devId = p['currentDeviceId'].toString().trim();
          if (devId.isNotEmpty) currentDeviceId = devId;
        }
        if (p['pairedDevices'] is List) {
          pairedDevices = (p['pairedDevices'] as List)
              .whereType<Map>()
              .map((e) => PairedMobileDevice.fromJson(Map<String, dynamic>.from(e)))
              .toList();
        }
        unawaited(_persistMachineSnapshot());
        _emitChange();
        return true;

      case 'sessions.list.result':
      case 'sessions.updated':
        if (p['sessions'] is List) {
          sessions = (p['sessions'] as List)
              .whereType<Map>()
              .map((e) => _applyStoppedMask(SessionSummary.fromJson(Map<String, dynamic>.from(e))))
              .where((s) => !s.isSubagent)
              .toList();
          loadingSessions = false;
          sessionsFromCache = false;
          if (hostDefaultModel.isEmpty) {
            hostDefaultModel = sessions
                .map((s) => s.model.trim())
                .firstWhere((m) => m.isNotEmpty, orElse: () => '');
          }
          if (activeConversationId != null) {
            final matched = sessions
                .where((s) => s.id == activeConversationId)
                .map((s) => s.model.trim())
                .firstWhere((m) => m.isNotEmpty, orElse: () => '');
            if (matched.isNotEmpty) {
              activeSessionModel = matched;
            }
          }
          if (lastError != null &&
              (lastError!.contains('WebSocket') || lastError!.contains('подключ'))) {
            lastError = null;
          }
          _updateWorkingTrackerAndNotify(sessions, notify: true);
          unawaited(_persistMachineSnapshot());
          _emitChange();
        }
        return true;

      case 'session.detail.result':
        if (reqId != null && _subagentDetailReqIds.remove(reqId)) {
          loadingSubagentDetail = false;
          final subDetail = p['detail'];
          if (subDetail is Map) {
            inspectingSubagentSteps = (subDetail['steps'] as List? ?? const [])
                .whereType<Map>()
                .map((e) => AgentStep.fromJson(Map<String, dynamic>.from(e)))
                .toList();
          }
          _emitChange();
          return true;
        }
        loadingOlderSteps = false;
        loadingSessionDetail = false;
        final detail = p['detail'];
        if (detail is Map) {
          final prevConvId = activeConversationId;
          final map = Map<String, dynamic>.from(detail);
          if (map['subagents'] is List) {
            activeSubagents = (map['subagents'] as List)
                .whereType<Map>()
                .map((e) => SessionSummary.fromJson(Map<String, dynamic>.from(e)))
                .toList();
          } else {
            activeSubagents = [];
          }
          final summary = map['summary'] is Map
              ? SessionSummary.fromJson(Map<String, dynamic>.from(map['summary'] as Map))
              : null;
          if (summary != null) {
            activeConversationId = summary.id;
            if (summary.model.trim().isNotEmpty) {
              activeSessionModel = summary.model.trim();
            }
            _upsertSessionSummary(summary);
            _updateSingleWorkingTrackerAndNotify(summary);
          }
          final loadedSteps = (map['steps'] as List? ?? const [])
              .whereType<Map>()
              .map((e) => AgentStep.fromJson(Map<String, dynamic>.from(e)))
              .toList();
          activeVisibleStepCount =
              (map['visibleStepCount'] as num?)?.toInt() ?? loadedSteps.length;
          activeHasMoreSteps = map['hasMoreSteps'] == true ||
              activeVisibleStepCount > loadedSteps.length;
          if (prevConvId != null && prevConvId == activeConversationId) {
            final pendingOptimistic = activeSteps.where((s) => s.isOptimistic).toList();
            loadedSteps.addAll(_keepUnmatchedOptimistic(pendingOptimistic, loadedSteps));
          }
          activeSteps = loadedSteps;
          activeArtifacts = (map['artifacts'] as List? ?? const [])
              .whereType<Map>()
              .map((e) => ArtifactInfo.fromJson(Map<String, dynamic>.from(e)))
              .toList();
          if (activeConversationId != null) {
            unawaited(
              _cache.saveSessionDetail(
                conversationId: activeConversationId!,
                steps: activeSteps,
                artifacts: activeArtifacts,
              ),
            );
          }
          _emitChange();
        } else {
          _emitChange();
        }
        return true;

      case 'session.steps_delta':
        final deltaConvId = p['conversationId']?.toString();
        if (deltaConvId != null && deltaConvId.isNotEmpty) {
          _liveStreams.remove(deltaConvId);
        }
        if (p['summary'] is Map) {
          final summary = SessionSummary.fromJson(Map<String, dynamic>.from(p['summary'] as Map));
          if (summary.id == activeConversationId && summary.model.trim().isNotEmpty) {
            activeSessionModel = summary.model.trim();
          }
          _upsertSessionSummary(summary);
          _updateSingleWorkingTrackerAndNotify(summary);
        }
        if (deltaConvId == activeConversationId) {
          if (p['artifacts'] is List) {
            activeArtifacts = (p['artifacts'] as List)
                .whereType<Map>()
                .map((e) => ArtifactInfo.fromJson(Map<String, dynamic>.from(e)))
                .toList();
          }
          if (p['steps'] is List) {
            final pendingOptimistic = activeSteps.where((s) => s.isOptimistic).toList();
            final bySeq = <int, AgentStep>{
              for (final s in activeSteps)
                if (!s.isOptimistic) s.seq: s,
            };
            for (final item in p['steps'] as List) {
              if (item is Map) {
                final step = AgentStep.fromJson(Map<String, dynamic>.from(item));
                bySeq[step.seq] = step;
              }
            }
            final merged = bySeq.values.toList()..sort((a, b) => a.seq.compareTo(b.seq));
            merged.addAll(_keepUnmatchedOptimistic(pendingOptimistic, merged));
            activeSteps = merged;
          }
          if (activeConversationId != null) {
            unawaited(
              _cache.saveSessionDetail(
                conversationId: activeConversationId!,
                steps: activeSteps,
                artifacts: activeArtifacts,
              ),
            );
          }
          _emitChange();
        } else if (p['summary'] is Map) {
          _emitChange();
        }
        return true;

      case 'session.artifact.result':
        final art = p['artifact'];
        if (art is Map) {
          _resolveArtifactWaiter(art['fileName']?.toString(), (art['content'] ?? '').toString());
        } else {
          _resolveArtifactWaiter(null, null);
        }
        return true;

      case 'session.stream_chunk':
        final sConvId = (p['conversationId'] ?? '').toString().trim();
        final sKind = (p['kind'] ?? '').toString().trim();
        final sText = (p['text'] ?? '').toString();
        if (sConvId.isNotEmpty && sText.isNotEmpty) {
          final prevStream = _liveStreams[sConvId] ?? const LiveStreamState();
          final nowMs = DateTime.now().millisecondsSinceEpoch;
          if (sKind == 'thought') {
            _liveStreams[sConvId] = LiveStreamState(
              thinking: '${prevStream.thinking}$sText',
              message: prevStream.message,
              lastTool: prevStream.lastTool,
              updatedAtMs: nowMs,
            );
          } else if (sKind == 'message') {
            _liveStreams[sConvId] = LiveStreamState(
              thinking: prevStream.thinking,
              message: '${prevStream.message}$sText',
              lastTool: prevStream.lastTool,
              updatedAtMs: nowMs,
            );
          } else if (sKind == 'tool') {
            _liveStreams[sConvId] = LiveStreamState(
              thinking: prevStream.thinking,
              message: prevStream.message,
              lastTool: sText,
              updatedAtMs: nowMs,
            );
          }
          if (sConvId == activeConversationId) {
            _emitChange();
          }
        }
        return true;

      case 'session.set_approval_mode.result':
      case 'session.approval_mode.updated':
        if (p['sessionApprovalModes'] is Map) {
          sessionApprovalModes = Map<String, String>.fromEntries(
            (p['sessionApprovalModes'] as Map).entries.map(
              (e) => MapEntry(e.key.toString(), e.value.toString()),
            ),
          );
          _emitChange();
        }
        return true;

      case 'session.handoff.result':
        _resolveMapWaiter(_handoffWaiters, reqId, p);
        if (p['ok'] == true) {
          final targetId = (p['targetConversationId'] ?? '').toString().trim();
          statusNotice = 'Чат переброшен на выбранный ПК.';
          if (targetId.isNotEmpty) {
            requestSessions();
          }
        } else {
          lastError = (p['error'] ?? p['message'] ?? 'Не удалось перебросить чат.').toString();
        }
        _emitChange();
        return true;

      case 'session.subagents.result':
        loadingSubagents = false;
        final sParent = (p['conversationId'] ?? '').toString();
        if (sParent.isEmpty || sParent == activeConversationId) {
          activeSubagents = (p['subagents'] as List? ?? const [])
              .whereType<Map>()
              .map((e) => SessionSummary.fromJson(Map<String, dynamic>.from(e)))
              .toList();
        }
        _emitChange();
        return true;

      default:
        return false;
    }
  }

  bool _handleChatInbound(String type, Map<String, dynamic> p, String? reqId) {
    switch (type) {
      case 'chat.stop.result':
      case 'session.stopped':
        _stopResetTimer?.cancel();
        stoppingSession = false;
        final stoppedId = (p['conversationId'] ?? '').toString();
        if (stoppedId == '*') {
          _liveStreams.clear();
        } else if (stoppedId.isNotEmpty) {
          _liveStreams.remove(stoppedId);
        }
        _markSessionStoppedLocally(stoppedId);
        if (stoppedId.isNotEmpty && stoppedId != '*') {
          pendingApprovals.removeWhere((a) => a.conversationId == stoppedId);
        } else {
          pendingApprovals = [];
        }
        unawaited(_persistMachineSnapshot());
        _emitChange();
        return true;

      case 'chat.send.result':
        final newId = p['conversationId']?.toString();
        final flushedFromQueue = p['flushedFromQueue'] == true;
        final matchedPrompt = flushedFromQueue ? null : _consumeMatchingPendingPrompt(reqId, newId);
        if (p['ok'] == false) {
          if (matchedPrompt?.optimisticSeq != null) {
            _updateOptimisticStepStatus(matchedPrompt!.optimisticSeq, 'FAILED');
          }
          lastError = (p['error'] ?? 'Не удалось доставить сообщение в Antigravity').toString();
          _emitChange();
          return true;
        }
        if (p['delivery'] == 'queued') {
          if (matchedPrompt?.optimisticSeq != null) {
            _updateOptimisticStepStatus(matchedPrompt!.optimisticSeq, 'QUEUED');
          }
          lastError = 'Окно Antigravity пробуждается — сообщение в очереди на доставку.';
          _emitChange();
        } else {
          if (flushedFromQueue && (newId == null || newId == activeConversationId)) {
            activeSteps = activeSteps
                .map((s) => s.isOptimistic && s.status == 'QUEUED' ? s.copyWith(status: 'SENT') : s)
                .toList();
          } else if (matchedPrompt?.optimisticSeq != null) {
            _updateOptimisticStepStatus(matchedPrompt!.optimisticSeq, 'SENT');
          }
          final targetId = newId != null && newId.isNotEmpty ? newId : activeConversationId;
          if (targetId != null && targetId.isNotEmpty) {
            _stoppedSessionStepCounts.remove(targetId);
            sessions = sessions
                .map((s) => s.id == targetId ? s.copyWith(status: 'working') : s)
                .toList();
          }
          if (lastError != null &&
              (lastError!.contains('очеред') || lastError!.contains('WebSocket'))) {
            lastError = null;
          }
          _emitChange();
        }
        if (newId != null && newId.isNotEmpty && activeConversationId == null) {
          final carriedOptimistic = activeSteps.where((s) => s.isOptimistic).toList();
          final carriedBaseline = Map<int, int>.from(_optimisticBaselineSeq);
          openSession(newId);
          if (carriedOptimistic.isNotEmpty) {
            _optimisticBaselineSeq.addAll(carriedBaseline);
            activeSteps = carriedOptimistic;
            _emitChange();
          }
        }
        return true;

      default:
        return false;
    }
  }

  bool _handleApprovalAndQuestionInbound(String type, Map<String, dynamic> p, String? reqId) {
    switch (type) {
      case 'approval.requested':
        final req = ApprovalRequest.fromJson(p);
        pendingApprovals.removeWhere((a) => a.id == req.id);
        pendingApprovals.add(req);
        final nowMs = DateTime.now().millisecondsSinceEpoch;
        if (nowMs - _lastApprovalHapticMs >= 1500) {
          _lastApprovalHapticMs = nowMs;
          HapticFeedback.mediumImpact();
        }
        if (_appInBackground && notificationsEnabled) {
          final body = req.commandLine.isNotEmpty ? req.commandLine : req.summary;
          unawaited(
            _invokeAndroidMethod<bool>('showNotification', {
              'id': 74431,
              'channel': 'approvals',
              'title': 'Запрос разрешения: ${req.toolName}',
              'body': body,
              'conversationId': req.conversationId,
            }),
          );
        }
        _emitChange();
        return true;

      case 'approval.resolved':
        final rid = p['id']?.toString();
        pendingApprovals.removeWhere((a) => a.id == rid);
        _emitChange();
        return true;

      case 'question.requested':
        final pq = PendingQuestion.fromJson(p);
        pendingQuestions.removeWhere((q) => q.id == pq.id);
        pendingQuestions.add(pq);
        final qNowMs = DateTime.now().millisecondsSinceEpoch;
        if (qNowMs - _lastApprovalHapticMs >= 1500) {
          _lastApprovalHapticMs = qNowMs;
          HapticFeedback.mediumImpact();
        }
        if (_appInBackground && notificationsEnabled) {
          final firstQ = pq.questions.isNotEmpty ? pq.questions.first.question : pq.summary;
          unawaited(
            _invokeAndroidMethod<bool>('showNotification', {
              'id': 74433,
              'channel': 'approvals',
              'title': 'Агент задаёт вопрос',
              'body': firstQ,
              'conversationId': pq.conversationId,
            }),
          );
        }
        _emitChange();
        return true;

      case 'question.resolved':
        final qid = p['id']?.toString();
        pendingQuestions.removeWhere((q) => q.id == qid);
        _emitChange();
        return true;

      default:
        return false;
    }
  }

  bool _handleWorkspaceAndChangesInbound(String type, Map<String, dynamic> p, String? reqId) {
    switch (type) {
      case 'workspaces.list.result':
      case 'workspace.selected':
        _applyWorkspacesPayload(p);
        unawaited(_persistMachineSnapshot());
        _emitChange();
        return true;

      case 'workspace.upload_file.result':
        if (reqId != null && _uploadWaiters.containsKey(reqId)) {
          final waiter = _uploadWaiters.remove(reqId)!;
          if (!waiter.isCompleted) waiter.complete(p);
        }
        return true;

      case 'workspace.read_file.result':
        _resolveMapWaiter(_fileReadWaiters, reqId, p);
        return true;

      case 'changes.updated':
      case 'changes.list.result':
      case 'changes.save_all.result':
      case 'changes.revert.result':
        if (p['files'] is List) {
          pendingChanges = (p['files'] as List)
              .whereType<Map>()
              .map((e) => PendingFileChange.fromJson(Map<String, dynamic>.from(e)))
              .toList();
          if (pendingChangeDiffPath != null &&
              !pendingChanges.any((f) => f.path == pendingChangeDiffPath)) {
            pendingChangeDiffPath = null;
            pendingChangeDiffContent = '';
          }
          _emitChange();
        }
        return true;

      case 'changes.diff.result':
        final diffPath = (p['path'] ?? '').toString();
        if (pendingChangeDiffPath == null || pendingChangeDiffPath == diffPath) {
          pendingChangeDiffPath = diffPath;
          pendingChangeDiffContent = (p['diff'] ?? '').toString();
          _emitChange();
        }
        return true;

      case 'workspace.status.result':
        gitBranch = (p['branch'] ?? 'workspace').toString();
        workspacePath = (p['workspace'] ?? '').toString();
        if (activeWorkspace.isEmpty && workspacePath.isNotEmpty) {
          activeWorkspace = workspacePath;
        }
        gitFiles = (p['files'] as List? ?? const [])
            .whereType<Map>()
            .map((e) => GitFileChange.fromJson(Map<String, dynamic>.from(e)))
            .toList();
        _emitChange();
        return true;

      case 'workspace.diff.result':
        selectedDiffPath = (p['path'] ?? '').toString();
        selectedDiffContent = (p['diff'] ?? '').toString();
        _emitChange();
        return true;

      case 'workspace.search_files.result':
        searchingMentions = false;
        mentionSuggestions = (p['files'] as List? ?? const [])
            .whereType<Map>()
            .map((e) => WorkspaceFileEntry.fromJson(Map<String, dynamic>.from(e)))
            .toList();
        _emitChange();
        return true;

      case 'terminal.exec.result':
        terminalBusy = false;
        final cmd = (p['command'] ?? '').toString();
        final out = (p['output'] ?? '').toString();
        final code = p['exitCode'] ?? 0;
        final dur = p['durationMs'] ?? 0;
        final resultBlock = '\$ $cmd\n${out.isEmpty ? '(пусто)' : out}\n\n[exit $code • ${dur}ms]';
        final pendingTag = '\$ $cmd\nВыполнение…';
        String nextOutput;
        if (terminalOutput.endsWith(pendingTag)) {
          nextOutput =
              '${terminalOutput.substring(0, terminalOutput.length - pendingTag.length)}$resultBlock';
        } else if (terminalOutput == '# Удалённый терминал готов к работе' ||
            terminalOutput == '# Вывод терминала очищен') {
          nextOutput = resultBlock;
        } else {
          nextOutput = '$terminalOutput\n\n$resultBlock';
        }
        if (nextOutput.length > BridgeController._maxTerminalOutputChars) {
          nextOutput = nextOutput.substring(
            nextOutput.length - BridgeController._maxTerminalOutputChars,
          );
        }
        terminalOutput = nextOutput;
        _emitChange();
        return true;

      default:
        return false;
    }
  }

  bool _handleOperationsInbound(String type, Map<String, dynamic> p, String? reqId) {
    switch (type) {
      case 'settings.updated':
        var settingsChanged = false;
        if (p['approvalMode'] != null) {
          approvalMode = p['approvalMode'].toString();
          settingsChanged = true;
        }
        if (p['defaultModel'] != null) {
          selectedModel = p['defaultModel'].toString().trim();
          settingsChanged = true;
        }
        if (settingsChanged) {
          _emitChange();
        }
        return true;

      case 'models.list.result':
        if (p['models'] is List) {
          availableModels = (p['models'] as List)
              .whereType<Map>()
              .map((e) => ModelOption.fromJson(Map<String, dynamic>.from(e)))
              .toList();
        }
        if (p['defaultModel'] != null) {
          selectedModel = p['defaultModel'].toString().trim();
        }
        _emitChange();
        return true;

      case 'queue.list.result':
      case 'queue.update.result':
      case 'queue.cancel.result':
      case 'queue.updated':
        if (p['items'] is List) {
          bridgeQueuedMessages = (p['items'] as List)
              .whereType<Map>()
              .map((e) => QueuedOutboundItem.fromJson(Map<String, dynamic>.from(e)))
              .toList();
          _emitChange();
        }
        return true;

      case 'schedules.list.result':
      case 'schedules.create.result':
      case 'schedules.toggle.result':
      case 'schedules.delete.result':
      case 'schedules.run.result':
      case 'schedules.updated':
        loadingSchedules = false;
        if (p['schedules'] is List) {
          scheduledTasks = (p['schedules'] as List)
              .whereType<Map>()
              .map((e) => ScheduledTaskItem.fromJson(Map<String, dynamic>.from(e)))
              .toList();
        }
        _emitChange();
        return true;

      case 'host.telemetry.result':
        loadingTelemetry = false;
        if (p['ok'] == true) {
          final info = HostTelemetryInfo.fromJson(p);
          hostTelemetry = info;
          if (info.macAddresses.isNotEmpty &&
              info.macAddresses.first != activeMachine?.macAddress) {
            _updateActiveMachine((m) => m.copyWith(macAddress: info.macAddresses.first));
          }
        }
        _emitChange();
        return true;

      case 'host.metrics.result':
        final rawMetrics = p['metrics'];
        if (rawMetrics is Map) {
          bridgeMetrics = BridgeMetricsInfo.fromJson(Map<String, dynamic>.from(rawMetrics));
          _emitChange();
        }
        return true;

      case 'env.list.result':
        loadingEnvironment = false;
        agentEnvironment = AgentEnvironmentInfo.fromJson(p);
        _emitChange();
        return true;

      default:
        return false;
    }
  }

  bool _handlePeerAndDeviceInbound(String type, Map<String, dynamic> p, String? reqId) {
    switch (type) {
      case 'server.pong':
        if (_lastPingSentMs > 0) {
          latencyMs = DateTime.now().millisecondsSinceEpoch - _lastPingSentMs;
        }
        return true;

      case 'session.image.result':
        if (reqId != null && _imageWaiters.containsKey(reqId)) {
          final waiter = _imageWaiters.remove(reqId)!;
          if (!waiter.isCompleted) waiter.complete(p);
        }
        return true;

      case 'devices.list.result':
      case 'devices.revoke.result':
      case 'devices.updated':
        if (p['currentDeviceId'] != null) {
          final devId = p['currentDeviceId'].toString().trim();
          if (devId.isNotEmpty) currentDeviceId = devId;
        }
        if (p['devices'] is List) {
          pairedDevices = (p['devices'] as List)
              .whereType<Map>()
              .map((e) => PairedMobileDevice.fromJson(Map<String, dynamic>.from(e)))
              .toList();
        }
        _emitChange();
        return true;

      case 'peers.updated':
      case 'peers.list.result':
      case 'peers.pair.result':
      case 'peers.remove.result':
        if (p['peers'] is List) {
          lanPeers = (p['peers'] as List)
              .whereType<Map>()
              .map((e) => LanPeerInfo.fromJson(Map<String, dynamic>.from(e)))
              .toList();
          if (newChatPeerId.isNotEmpty &&
              !lanPeers.any((x) => x.peerId == newChatPeerId && x.isConnected)) {
            newChatPeerId = '';
          }
          _emitChange();
        }
        return true;

      case 'peers.update.result':
        _resolveMapWaiter(_peerUpdateWaiters, reqId, p);
        if (p['peers'] is List) {
          lanPeers = (p['peers'] as List)
              .whereType<Map>()
              .map((e) => LanPeerInfo.fromJson(Map<String, dynamic>.from(e)))
              .toList();
        }
        if (p['ok'] == true) {
          statusNotice = (p['message'] ?? 'Мост пира обновлён.').toString();
        } else {
          lastError = (p['error'] ?? p['message'] ?? 'Не удалось обновить мост пира.').toString();
        }
        _emitChange();
        return true;

      case 'error':
        terminalBusy = false;
        loadingOlderSteps = false;
        loadingSessionDetail = false;
        loadingSessions = false;
        final errMsg = (p['message'] ?? 'Ошибка запроса').toString();
        if (reqId != null && _uploadWaiters.containsKey(reqId)) {
          final waiter = _uploadWaiters.remove(reqId)!;
          if (!waiter.isCompleted) waiter.complete(null);
        }
        if (reqId != null && _imageWaiters.containsKey(reqId)) {
          final waiter = _imageWaiters.remove(reqId)!;
          if (!waiter.isCompleted) waiter.complete(null);
        }
        if (reqId != null && _peerUpdateWaiters.containsKey(reqId)) {
          final waiter = _peerUpdateWaiters.remove(reqId)!;
          if (!waiter.isCompleted) waiter.complete({'ok': false, 'error': errMsg});
        }
        if (reqId != null && _handoffWaiters.containsKey(reqId)) {
          final waiter = _handoffWaiters.remove(reqId)!;
          if (!waiter.isCompleted) waiter.complete({'ok': false, 'error': errMsg});
        }
        if (reqId != null && _fileReadWaiters.containsKey(reqId)) {
          final waiter = _fileReadWaiters.remove(reqId)!;
          if (!waiter.isCompleted) waiter.complete({'ok': false, 'error': errMsg});
        }
        if (reqId != null && reqId.isNotEmpty && _pendingPrompts.any((x) => x.reqId == reqId)) {
          final failedPrompt = _consumeMatchingPendingPrompt(reqId, null);
          if (failedPrompt?.optimisticSeq != null) {
            _updateOptimisticStepStatus(failedPrompt!.optimisticSeq, 'FAILED');
          }
        }
        lastError = errMsg;
        _emitChange();
        return true;

      default:
        return false;
    }
  }
}
