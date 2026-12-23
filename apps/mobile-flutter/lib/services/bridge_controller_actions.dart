part of 'bridge_controller.dart';

extension BridgeControllerActions on BridgeController {
  void openSession(String conversationId) {
    activeConversationId = conversationId;
    activeSessionModel = sessions
        .where((s) => s.id == conversationId)
        .map((s) => s.model.trim())
        .firstWhere((m) => m.isNotEmpty, orElse: () => '');
    activeSteps = [];
    activeArtifacts = [];
    _submittedQuestionStepSeqs.clear();
    _optimisticBaselineSeq.clear();
    _nextOptimisticSeq = AgentStep.optimisticStepIndex;
    activeMaxSteps = 250;
    activeVisibleStepCount = 0;
    activeHasMoreSteps = false;
    loadingOlderSteps = false;
    loadingSessionDetail = true;
    _emitChange();
    unawaited(_hydrateCachedSessionDetail(conversationId));
    sendRpc('session.detail', {'conversationId': conversationId, 'maxSteps': activeMaxSteps});
  }

  void loadOlderSteps() {
    final convId = activeConversationId;
    if (convId == null || convId.isEmpty || loadingOlderSteps || !activeHasMoreSteps) return;
    loadingOlderSteps = true;
    activeMaxSteps = (activeMaxSteps + 250).clamp(250, 2000);
    _emitChange();
    sendRpc('session.detail', {'conversationId': convId, 'maxSteps': activeMaxSteps});
  }

  Future<void> _hydrateCachedSessionDetail(String conversationId) async {
    final cached = await _cache.loadSessionDetail(conversationId);
    if (cached == null) return;
    if (activeConversationId != conversationId || activeSteps.isNotEmpty) return;
    activeSteps = cached.steps;
    activeArtifacts = cached.artifacts;
    if (cached.steps.isNotEmpty) {
      loadingSessionDetail = false;
    }
    _emitChange();
  }

  void prepareNewSession() {
    activeConversationId = null;
    activeSessionModel = '';
    activeSteps = [];
    activeArtifacts = [];
    newChatTurbo = true;
    _submittedQuestionStepSeqs.clear();
    _optimisticBaselineSeq.clear();
    _nextOptimisticSeq = AgentStep.optimisticStepIndex;
    activeMaxSteps = 250;
    activeVisibleStepCount = 0;
    activeHasMoreSteps = false;
    loadingOlderSteps = false;
    loadingSessionDetail = false;
    _emitChange();
  }

  /// Switches the active Mac workspace for Git Diff, Terminal, and new conversations.
  void selectWorkspace(String path) {
    final clean = path.trim();
    if (clean.isEmpty) return;
    activeWorkspace = clean;
    workspacePath = clean;
    workspaces = workspaces.map((w) => w.copyWith(isDefault: w.path == clean)).toList();
    _emitChange();
    sendRpc('workspace.select', {'path': clean});
    sendRpc('workspace.status', {'workspace': clean});
    unawaited(_persistMachineSnapshot());
  }

  /// Interrupts the currently open agent task (`chat.stop`).
  void stopActiveSession() => stopSession(activeConversationId ?? '');

  /// Interrupts a specific agent task (`chat.stop`), or all if [conversationId] is empty.
  void stopSession(String conversationId) {
    final convId = conversationId.trim();
    stoppingSession = true;
    if (convId.isEmpty || convId == '*') {
      _workingSessionIds.clear();
    } else {
      _workingSessionIds.remove(convId);
    }
    _markSessionStoppedLocally(convId);
    if (convId.isNotEmpty) {
      pendingApprovals.removeWhere((a) => a.conversationId == convId);
      final removedPending = _pendingPrompts.where((p) => p.conversationId == convId).toList();
      for (final item in removedPending) {
        item.ackTimer?.cancel();
        item.ackTimer = null;
      }
      _pendingPrompts.removeWhere((p) => p.conversationId == convId);
    } else {
      pendingApprovals = [];
      for (final item in _pendingPrompts) {
        item.ackTimer?.cancel();
        item.ackTimer = null;
      }
      _pendingPrompts.clear();
    }
    if (convId.isEmpty || convId == activeConversationId) {
      activeSteps = activeSteps
          .where((s) => !(s.isOptimistic && (s.status == 'SENDING' || s.status == 'QUEUED')))
          .toList();
    }
    if (lastError != null && lastError!.contains('очеред')) {
      lastError = null;
    }
    _persistPendingPrompts();
    unawaited(_persistMachineSnapshot());
    _emitChange();
    sendRpc('chat.stop', {'conversationId': convId});
    _stopResetTimer?.cancel();
    _stopResetTimer = Timer(const Duration(milliseconds: 1400), () {
      if (stoppingSession) {
        stoppingSession = false;
        _emitChange();
      }
    });
  }

  void removeAttachment(String id) {
    pendingAttachments = pendingAttachments.where((a) => a.id != id).toList();
    _emitChange();
  }

  /// Opens the native Android picker (`image` or `file`) and uploads the selected file to Mac.
  Future<bool> pickAndUploadAttachment({required String kind}) async {
    try {
      final res = await BridgeController._androidChannel.invokeMethod<Map<dynamic, dynamic>>(
        'pickAttachment',
        {'kind': kind},
      );
      if (res == null) return false;
      final fileName = (res['fileName'] ?? 'attachment.bin').toString();
      final mimeType = (res['mimeType'] ?? '').toString();
      final rawBytes = res['bytes'];
      final Uint8List bytes;
      if (rawBytes is Uint8List) {
        bytes = rawBytes;
      } else if (rawBytes is List<int>) {
        bytes = Uint8List.fromList(rawBytes);
      } else {
        lastError = 'Не удалось получить байты выбранного файла.';
        _emitChange();
        return false;
      }
      return await uploadAttachmentBytes(fileName: fileName, bytes: bytes, mimeType: mimeType);
    } on PlatformException catch (e) {
      lastError = e.message ?? 'Не удалось открыть выбор файла.';
      _emitChange();
      return false;
    } catch (e) {
      lastError = 'Ошибка выбора вложения: $e';
      _emitChange();
      return false;
    }
  }

  /// Uploads raw file/photo bytes to `<workspace>/.antigravity-uploads/` via LAN HTTP (up to 20 MiB)
  /// or WebSocket fallback (`workspace.upload_file`).
  Future<bool> uploadAttachmentBytes({
    required String fileName,
    required Uint8List bytes,
    String mimeType = '',
  }) async {
    if (bytes.isEmpty) {
      lastError = 'Выбранный файл пуст.';
      _emitChange();
      return false;
    }
    final isImg =
        mimeType.toLowerCase().startsWith('image/') ||
        imageFileNameRe.hasMatch(fileName);
    final attId = 'att_${DateTime.now().microsecondsSinceEpoch}_${++_outboundSeq}';
    final placeholder = PendingAttachment(
      id: attId,
      fileName: fileName,
      sizeBytes: bytes.length,
      isImage: isImg,
      previewBytes: isImg ? bytes : null,
      uploading: true,
    );
    pendingAttachments = [...pendingAttachments, placeholder];
    lastError = null;
    _emitChange();

    final currentSess = sessions
        .where((s) => s.id == activeConversationId)
        .cast<SessionSummary?>()
        .firstWhere((_) => true, orElse: () => null);
    final targetWs = (currentSess != null && currentSess.workspaceHint.isNotEmpty)
        ? currentSess.workspaceHint
        : (activeWorkspace.isNotEmpty ? activeWorkspace : workspacePath);

    final b64 = base64Encode(bytes);
    Map<String, dynamic>? uploaded;

    final machine = activeMachine;
    if (machine != null &&
        machine.lanUrl.isNotEmpty &&
        machine.deviceToken.isNotEmpty &&
        activeTransport == 'LAN') {
      try {
        final cleanBase = machine.lanUrl.replaceAll(RegExp(r'/+$'), '');
        final res = await _httpClient
            .post(
              Uri.parse('$cleanBase/api/mobile/upload'),
              headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ${machine.deviceToken}',
              },
              body: jsonEncode({
                'fileName': fileName,
                'base64Data': b64,
                if (targetWs.isNotEmpty) 'workspace': targetWs,
              }),
            )
            .timeout(const Duration(seconds: 25));
        if (res.statusCode == 200) {
          final parsed = jsonDecode(res.body) as Map<String, dynamic>;
          if (parsed['ok'] == true) {
            uploaded = parsed;
          }
        }
      } catch (_) {
        // Fall through to WebSocket RPC fallback below
      }
    }

    if (uploaded == null && _socket != null && phase == ConnectionPhase.connected) {
      if (bytes.length > 5 * 1024 * 1024) {
        _removeFailedAttachment(
          attId,
          'Через Cloudflare Edge лимит файла 5 МБ (по Wi‑Fi LAN — до 20 МБ).',
        );
        return false;
      }
      final reqId = 'up_${DateTime.now().microsecondsSinceEpoch}_${++_outboundSeq}';
      final completer = Completer<Map<String, dynamic>?>();
      _uploadWaiters[reqId] = completer;
      sendRpc('workspace.upload_file', {
        'fileName': fileName,
        'base64Data': b64,
        if (targetWs.isNotEmpty) 'workspace': targetWs,
      }, reqId: reqId);
      uploaded = await completer.future.timeout(
        const Duration(seconds: 20),
        onTimeout: () {
          _uploadWaiters.remove(reqId);
          return null;
        },
      );
    }

    if (uploaded == null || uploaded['ok'] != true) {
      _removeFailedAttachment(attId, 'Не удалось загрузить «$fileName» на компьютер.');
      return false;
    }

    pendingAttachments = pendingAttachments.map((a) {
      if (a.id != attId) return a;
      return a.copyWith(
        savedPath: (uploaded!['savedPath'] ?? '').toString(),
        relativePath: (uploaded['relativePath'] ?? '').toString(),
        isImage: uploaded['isImage'] == true || a.isImage,
        uploading: false,
        clearError: true,
      );
    }).toList();
    _emitChange();
    return true;
  }

  void _removeFailedAttachment(String attId, String message) {
    pendingAttachments = pendingAttachments.where((a) => a.id != attId).toList();
    lastError = message;
    _emitChange();
  }

  void sendPrompt(String prompt) {
    final clean = prompt.trim();
    final readyAttachments = pendingAttachments
        .where((a) => !a.uploading && a.savedPath.isNotEmpty)
        .toList();
    if (clean.isEmpty && readyAttachments.isEmpty) return;

    String composed = clean;
    if (readyAttachments.isNotEmpty) {
      final attLines = readyAttachments
          .map((a) {
            final kindTag = a.isImage ? 'Изображение' : 'Файл';
            return '- $kindTag `${a.fileName}`: `${a.savedPath}`';
          })
          .join('\n');
      final header = '[Прикреплено с телефона]\n$attLines';
      final defaultAsk = readyAttachments.every((a) => a.isImage)
          ? 'Посмотри прикреплённое изображение через read_file и помоги по нему.'
          : 'Прочитай прикреплённый файл через read_file и выполни задачу.';
      composed = clean.isEmpty ? '$header\n\n$defaultAsk' : '$header\n\n$clean';
      final consumedIds = readyAttachments.map((a) => a.id).toSet();
      pendingAttachments = pendingAttachments.where((a) => !consumedIds.contains(a.id)).toList();
    }

    lastError = null;
    final reqId = 'chat_${DateTime.now().microsecondsSinceEpoch}_${++_outboundSeq}';
    final currentSess = activeConversationId == null
        ? null
        : sessions
              .where((s) => s.id == activeConversationId)
              .cast<SessionSummary?>()
              .firstWhere((_) => true, orElse: () => null);
    final rawTargetWs = activeConversationId != null
        ? (currentSess != null && currentSess.workspaceHint.isNotEmpty
              ? currentSess.workspaceHint
              : '')
        : activeWorkspace;
    final normTargetWs = rawTargetWs.replaceAll('\\', '/');
    final targetWs =
        (rawTargetWs.isNotEmpty &&
            !normTargetWs.contains('/.gemini/') &&
            !normTargetWs.endsWith('/.gemini'))
        ? rawTargetWs
        : null;

    if (activeConversationId != null) {
      _stoppedSessionStepCounts.remove(activeConversationId);
      final realBaselineSeq = activeSteps
          .where((s) => !s.isOptimistic)
          .fold<int>(-1, (prev, s) => s.seq > prev ? s.seq : prev);
      final nextOptimisticSeq = _nextOptimisticSeq++;
      _optimisticBaselineSeq[nextOptimisticSeq] = realBaselineSeq;
      activeSteps = [
        ...activeSteps,
        AgentStep(
          seq: nextOptimisticSeq,
          stepIndex: AgentStep.optimisticStepIndex,
          role: 'user',
          status: 'SENDING',
          source: 'mobile',
          thinking: '',
          content: composed,
          toolCalls: const [],
        ),
      ];
      final pending = PendingOutboundPrompt(
        reqId: reqId,
        conversationId: activeConversationId,
        prompt: composed,
        workspace: targetWs,
        optimisticSeq: nextOptimisticSeq,
        machineId: activeMachine?.machineId ?? '',
        createdAtMs: DateTime.now().millisecondsSinceEpoch,
      );
      _pendingPrompts.add(pending);
      _persistPendingPrompts();
      _emitChange();
      _dispatchOrQueuePrompt(pending);
    } else {
      final nextOptimisticSeq = _nextOptimisticSeq++;
      _optimisticBaselineSeq[nextOptimisticSeq] = -1;
      activeSteps = [
        AgentStep(
          seq: nextOptimisticSeq,
          stepIndex: AgentStep.optimisticStepIndex,
          role: 'user',
          status: 'SENDING',
          source: 'mobile',
          thinking: '',
          content: composed,
          toolCalls: const [],
        ),
      ];
      final pending = PendingOutboundPrompt(
        reqId: reqId,
        conversationId: null,
        prompt: composed,
        workspace: targetWs,
        optimisticSeq: nextOptimisticSeq,
        model: selectedModel,
        turbo: newChatTurbo,
        peerId: newChatPeerId,
        machineId: activeMachine?.machineId ?? '',
        createdAtMs: DateTime.now().millisecondsSinceEpoch,
      );
      _pendingPrompts.add(pending);
      _persistPendingPrompts();
      _emitChange();
      _dispatchOrQueuePrompt(pending);
    }
  }

  void submitQuestionAnswers({
    required int stepSeq,
    required List<({String question, List<String> selectedOptions, String customAnswer})> responses,
  }) {
    final formattedItems = <({String question, List<String> values})>[];
    for (final r in responses) {
      final values = <String>[
        for (final opt in r.selectedOptions)
          if (opt.trim().isNotEmpty) opt.trim(),
        if (r.customAnswer.trim().isNotEmpty) r.customAnswer.trim(),
      ];
      if (values.isNotEmpty) {
        formattedItems.add((question: r.question.trim(), values: values));
      }
    }
    if (formattedItems.isEmpty) return;

    final String composed;
    if (formattedItems.length == 1) {
      final single = formattedItems.first;
      final ans = single.values.length == 1
          ? single.values.first
          : single.values.map((v) => '- $v').join('\n');
      composed = 'Ответ на «${single.question}»:\n$ans';
    } else {
      final buf = StringBuffer('Ответы на вопросы:\n\n');
      for (var i = 0; i < formattedItems.length; i++) {
        final item = formattedItems[i];
        final ans = item.values.join('; ');
        buf.writeln('${i + 1}. ${item.question}');
        buf.writeln('Ответ: $ans');
        if (i < formattedItems.length - 1) buf.writeln();
      }
      composed = buf.toString().trim();
    }

    _submittedQuestionStepSeqs.add(stepSeq);
    _emitChange();
    sendPrompt(composed);
  }

  void retryFailedPrompt(int optimisticSeq) {
    final idx = activeSteps.indexWhere((s) => s.isOptimistic && s.seq == optimisticSeq);
    if (idx == -1) return;
    final step = activeSteps[idx];
    activeSteps = List<AgentStep>.from(activeSteps)..removeAt(idx);
    sendPrompt(step.content);
  }

  void setApprovalMode(String mode) {
    if (!BridgeController.validApprovalModes.contains(mode)) return;
    approvalMode = mode;
    _emitChange();
    sendRpc('settings.set', {'approvalMode': mode});
  }

  void cycleApprovalMode() {
    final idx = BridgeController.validApprovalModes.indexOf(approvalMode);
    final next =
        BridgeController.validApprovalModes[(idx + 1) % BridgeController.validApprovalModes.length];
    setApprovalMode(next);
  }

  void setDefaultModel(String modelId) {
    final clean = modelId.trim();
    selectedModel = clean;
    _emitChange();
    sendRpc('settings.set', {'defaultModel': clean});
  }

  void setSessionModel(String modelId, {String? conversationId}) {
    final clean = modelId.trim();
    selectedModel = clean;
    final targetConv = (conversationId ?? activeConversationId ?? '').trim();
    if (targetConv.isNotEmpty && clean.isNotEmpty) {
      if (targetConv == activeConversationId) {
        activeSessionModel = clean;
      }
      sessions = sessions
          .map((s) => s.id == targetConv ? s.copyWith(model: clean) : s)
          .toList();
      _emitChange();
      sendRpc('session.set_model', {'conversationId': targetConv, 'model': clean});
    } else {
      _emitChange();
      sendRpc('settings.set', {'defaultModel': clean});
    }
  }

  void setNewChatTurbo(bool enabled) {
    if (newChatTurbo == enabled) return;
    newChatTurbo = enabled;
    _emitChange();
  }

  void refreshModels() => sendRpc('models.list', {'refresh': true});

  String effectiveApprovalModeFor([String? convId]) {
    final target = (convId ?? activeConversationId ?? '').trim();
    if (target.isNotEmpty && sessionApprovalModes.containsKey(target)) {
      return sessionApprovalModes[target]!;
    }
    return approvalMode;
  }

  void setSessionApprovalMode(String conversationId, String mode) {
    final cleanConv = conversationId.trim();
    final cleanMode = mode.trim();
    if (cleanConv.isEmpty) return;
    if (cleanMode.isEmpty || cleanMode == 'default') {
      sessionApprovalModes = Map<String, String>.from(sessionApprovalModes)..remove(cleanConv);
    } else if (BridgeController.validApprovalModes.contains(cleanMode)) {
      sessionApprovalModes = Map<String, String>.from(sessionApprovalModes)
        ..[cleanConv] = cleanMode;
    } else {
      return;
    }
    _emitChange();
    sendRpc('session.set_approval_mode', {
      'conversationId': cleanConv,
      'mode': cleanMode.isEmpty ? 'default' : cleanMode,
    });
  }

  void searchWorkspaceFiles(String query) {
    searchingMentions = true;
    _emitChange();
    sendRpc('workspace.search_files', {
      'query': query.trim(),
      'workspace': activeWorkspace,
      'limit': 25,
    });
  }

  void clearMentionSuggestions() {
    if (mentionSuggestions.isEmpty && !searchingMentions) return;
    mentionSuggestions = [];
    searchingMentions = false;
    _emitChange();
  }

  void refreshQueue([String? conversationId]) {
    sendRpc('queue.list', {'conversationId': (conversationId ?? '').trim()});
  }

  int get totalQueuedCount {
    final remoteIds = bridgeQueuedMessages.map((q) => q.id).toSet();
    final localOnly = _pendingPrompts.where((p) => !remoteIds.contains(p.reqId)).length;
    return bridgeQueuedMessages.length + localOnly;
  }

  List<PendingOutboundPrompt> get pendingOutboundPrompts => List.unmodifiable(_pendingPrompts);

  void updateLocalPendingPrompt(String reqId, String nextPrompt) {
    final clean = nextPrompt.trim();
    if (clean.isEmpty) return;
    final idx = _pendingPrompts.indexWhere((p) => p.reqId == reqId);
    if (idx == -1) return;
    final prev = _pendingPrompts[idx];
    prev.ackTimer?.cancel();
    final seq = prev.optimisticSeq;
    final updated = PendingOutboundPrompt(
      reqId: prev.reqId,
      conversationId: prev.conversationId,
      prompt: clean,
      workspace: prev.workspace,
      model: prev.model,
      turbo: prev.turbo,
      peerId: prev.peerId,
      optimisticSeq: seq,
      machineId: prev.machineId,
      createdAtMs: prev.createdAtMs,
    )..sentOnCurrentSocket = prev.sentOnCurrentSocket;
    _pendingPrompts[idx] = updated;
    activeSteps = activeSteps
        .map((s) => (s.isOptimistic && s.seq == seq) ? s.copyWith(content: clean) : s)
        .toList();
    _persistPendingPrompts();
    _emitChange();
  }

  void cancelLocalPendingPrompt(String reqId) {
    final idx = _pendingPrompts.indexWhere((p) => p.reqId == reqId);
    if (idx == -1) return;
    final removed = _pendingPrompts.removeAt(idx);
    removed.ackTimer?.cancel();
    activeSteps = activeSteps
        .where((s) => !(s.isOptimistic && s.seq == removed.optimisticSeq))
        .toList();
    _persistPendingPrompts();
    _emitChange();
  }

  void updateBridgeQueuedPrompt(String id, String nextPrompt) {
    final clean = nextPrompt.trim();
    if (id.isEmpty || clean.isEmpty) return;
    sendRpc('queue.update', {'id': id, 'prompt': clean});
  }

  void cancelBridgeQueuedPrompt(String id) {
    if (id.isEmpty) return;
    sendRpc('queue.cancel', {'id': id});
  }

  void refreshSubagents([String? parentConvId]) {
    loadingSubagents = true;
    _emitChange();
    sendRpc('session.subagents', {'conversationId': parentConvId ?? activeConversationId ?? ''});
  }

  void openSubagentInspector(String subagentId) {
    final clean = subagentId.trim();
    if (clean.isEmpty) return;
    inspectingSubagentId = clean;
    inspectingSubagentSteps = [];
    loadingSubagentDetail = true;
    _emitChange();
    final reqId = 'sub_${DateTime.now().microsecondsSinceEpoch}_${++_outboundSeq}';
    _subagentDetailReqIds.add(reqId);
    sendRpc('session.detail', {'conversationId': clean, 'maxSteps': 150}, reqId: reqId);
  }

  void closeSubagentInspector() {
    inspectingSubagentId = null;
    inspectingSubagentSteps = [];
    loadingSubagentDetail = false;
    _emitChange();
  }

  void refreshSchedules() {
    loadingSchedules = true;
    _emitChange();
    sendRpc('schedules.list', const {});
  }

  void createSchedule({
    required String name,
    required String prompt,
    int intervalMinutes = 60,
    String cronExpr = '',
    bool turbo = true,
  }) {
    sendRpc('schedules.create', {
      'name': name.trim(),
      'prompt': prompt.trim(),
      'workspace': activeWorkspace,
      'intervalMinutes': intervalMinutes,
      'cronExpr': cronExpr.trim(),
      'model': effectiveActiveModel,
      'turbo': turbo,
    });
  }

  void toggleSchedule(String id, bool enabled) {
    sendRpc('schedules.toggle', {'id': id, 'enabled': enabled});
  }

  void deleteSchedule(String id) {
    sendRpc('schedules.delete', {'id': id});
  }

  void runScheduleNow(String id) {
    sendRpc('schedules.run', {'id': id});
  }

  void refreshHostTelemetry() {
    loadingTelemetry = true;
    _emitChange();
    sendRpc('host.telemetry', const {});
  }

  void requestBridgeMetrics({String? peerId}) {
    final cleanPeer = peerId?.trim() ?? '';
    sendRpc('host.metrics', {
      if (cleanPeer.isNotEmpty) 'peerId': cleanPeer,
    });
  }

  void refreshAgentEnvironment() {
    loadingEnvironment = true;
    _emitChange();
    sendRpc('env.list', {'workspace': activeWorkspace});
  }

  static List<int>? buildWolMagicPacket(String macAddress) {
    final cleanHex = macAddress.trim().replaceAll(RegExp(r'[^0-9a-fA-F]'), '');
    if (cleanHex.length != 12) return null;
    final macBytes = List<int>.generate(
      6,
      (i) => int.parse(cleanHex.substring(i * 2, i * 2 + 2), radix: 16),
    );
    return <int>[
      ...List<int>.filled(6, 0xFF),
      for (var i = 0; i < 16; i++) ...macBytes,
    ];
  }

  Future<bool> wakeMachine(SavedMachine machine) async {
    final mac = machine.macAddress.trim();
    final packet = buildWolMagicPacket(mac);
    if (packet == null) return false;
    if (!kIsWeb) {
      try {
        final sock = await RawDatagramSocket.bind(InternetAddress.anyIPv4, 0);
        sock.broadcastEnabled = true;
        sock.send(packet, InternetAddress('255.255.255.255'), 9);
        final hostIp = Uri.tryParse(machine.lanUrl)?.host ?? '';
        final octets = hostIp.split('.');
        if (octets.length == 4 && int.tryParse(octets[3]) != null) {
          sock.send(packet, InternetAddress('${octets[0]}.${octets[1]}.${octets[2]}.255'), 9);
        }
        sock.close();
        return true;
      } catch (_) {}
    }
    if (phase == ConnectionPhase.connected) {
      sendRpc('host.wol', {'mac': mac});
      return true;
    }
    return false;
  }

  void decideApproval(String id, String decision) {
    sendRpc('approval.decide', {'id': id, 'decision': decision});
    pendingApprovals.removeWhere((a) => a.id == id);
    _emitChange();
  }

  void answerPendingQuestion(
    String id,
    List<({String question, List<String> selectedOptions, String customAnswer})> responses,
  ) {
    final answersList = <String>[];
    final lines = <String>[];
    for (var i = 0; i < responses.length; i++) {
      final item = responses[i];
      final values = <String>[
        ...item.selectedOptions.where((e) => e.trim().isNotEmpty),
        if (item.customAnswer.trim().isNotEmpty) item.customAnswer.trim(),
      ];
      final answerStr = values.isEmpty ? '—' : values.join(', ');
      answersList.add(answerStr);
      lines.add('Q${i + 1} (${item.question}): $answerStr');
    }

    sendRpc('question.answer', {
      'id': id,
      'answers': answersList,
      'formattedText': lines.join('\n'),
    });
    pendingQuestions.removeWhere((q) => q.id == id);
    _emitChange();
  }

  void forwardQuestionToDesktop(String id) {
    sendRpc('question.forward_desktop', {'id': id});
    pendingQuestions.removeWhere((q) => q.id == id);
    _emitChange();
  }

  void decideAllApprovals(String decision) {
    if (pendingApprovals.isEmpty) return;
    final ids = pendingApprovals.map((a) => a.id).toList();
    sendRpc('approval.decide_batch', {'ids': ids, 'decision': decision});
    pendingApprovals = [];
    _emitChange();
  }

  void saveAllChanges({List<String>? paths}) {
    if (paths == null || paths.isEmpty) {
      sendRpc('changes.save_all', const {});
      pendingChanges = [];
      pendingChangeDiffPath = null;
      pendingChangeDiffContent = '';
    } else {
      sendRpc('changes.save_all', {'paths': paths});
      final pathSet = paths.toSet();
      pendingChanges.removeWhere((f) => pathSet.contains(f.path));
      if (pendingChangeDiffPath != null && pathSet.contains(pendingChangeDiffPath)) {
        pendingChangeDiffPath = null;
        pendingChangeDiffContent = '';
      }
    }
    sendRpc('workspace.status', const {});
    _emitChange();
  }

  void revertChanges({List<String>? paths, bool all = false}) {
    if (all) {
      sendRpc('changes.revert', const {'all': true});
      pendingChanges = [];
      pendingChangeDiffPath = null;
      pendingChangeDiffContent = '';
    } else if (paths != null && paths.isNotEmpty) {
      sendRpc('changes.revert', {'paths': paths});
      final pathSet = paths.toSet();
      pendingChanges.removeWhere((f) => pathSet.contains(f.path));
      if (pendingChangeDiffPath != null && pathSet.contains(pendingChangeDiffPath)) {
        pendingChangeDiffPath = null;
        pendingChangeDiffContent = '';
      }
    }
    sendRpc('workspace.status', const {});
    _emitChange();
  }

  void requestPendingChangeDiff(String path) {
    if (pendingChangeDiffPath == path) {
      pendingChangeDiffPath = null;
      pendingChangeDiffContent = '';
      _emitChange();
      return;
    }
    pendingChangeDiffPath = path;
    pendingChangeDiffContent = 'Загрузка diff…';
    _emitChange();
    sendRpc('changes.diff', {'path': path});
  }

  void requestFileDiff(String path) {
    selectedDiffPath = path;
    selectedDiffContent = 'Загрузка diff…';
    _emitChange();
    sendRpc('workspace.diff', {'path': path});
  }

  void runQuickCommand(String cmd) {
    final clean = cmd.trim();
    if (clean.isEmpty) return;
    terminalBusy = true;
    final nextHistory = [
      clean,
      ...terminalHistory.where((h) => h != clean),
    ];
    terminalHistory = nextHistory.length > BridgeController._maxTerminalHistory
        ? nextHistory.sublist(0, BridgeController._maxTerminalHistory)
        : nextHistory;
    unawaited(
      SharedPreferences.getInstance().then(
        (prefs) => prefs.setStringList(BridgeController._terminalHistoryKey, terminalHistory),
      ),
    );
    final pendingBlock = '\$ $clean\nВыполнение…';
    if (terminalOutput == '# Удалённый терминал готов к работе' ||
        terminalOutput == '# Вывод терминала очищен') {
      terminalOutput = pendingBlock;
    } else {
      final combined = '$terminalOutput\n\n$pendingBlock';
      terminalOutput = combined.length > BridgeController._maxTerminalOutputChars
          ? combined.substring(combined.length - BridgeController._maxTerminalOutputChars)
          : combined;
    }
    _emitChange();
    sendRpc('terminal.exec', {'command': clean});
  }

  Future<String?> fetchArtifactMarkdown(String fileName) async {
    final conv = activeConversationId;
    if (conv == null || fileName.trim().isEmpty) return null;

    if (_socket == null || phase != ConnectionPhase.connected) {
      return _cache.loadArtifactMarkdown(conv, fileName);
    }

    final completer = Completer<String?>();
    final bucket = _artifactWaiters.putIfAbsent(fileName, () => <Completer<String?>>[]);
    bucket.add(completer);
    sendRpc('session.artifact', {'conversationId': conv, 'fileName': fileName});
    final liveContent = await completer.future.timeout(
      const Duration(seconds: 15),
      onTimeout: () {
        bucket.remove(completer);
        if (bucket.isEmpty) _artifactWaiters.remove(fileName);
        return null;
      },
    );
    if (liveContent != null && liveContent.isNotEmpty) {
      unawaited(_cache.saveArtifactMarkdown(conv, fileName, liveContent));
      return liveContent;
    }
    return _cache.loadArtifactMarkdown(conv, fileName);
  }

  String _buildImageCacheKey(
    String cleanPath,
    String convId, {
    bool thumb = false,
    int? safeWidth,
  }) {
    final machineKey = activeMachine?.machineId ?? 'local';
    return '$machineKey|$convId|$cleanPath|${thumb ? 't$safeWidth' : 'full'}';
  }

  Uint8List? getCachedImageBytesSync(
    String rawPath, {
    String? conversationId,
    bool thumb = false,
    int? maxWidth,
  }) {
    final cleanPath = rawPath.trim();
    if (cleanPath.isEmpty) return null;
    final convId = (conversationId ?? activeConversationId ?? '').trim();
    final int? safeWidth = thumb ? (maxWidth ?? 480).clamp(64, 1024) : null;
    final cacheKey = _buildImageCacheKey(
      cleanPath,
      convId,
      thumb: thumb,
      safeWidth: safeWidth,
    );
    return _imageMemoryCache[cacheKey];
  }

  /// Fetches remote image bytes via fast LAN HTTP GET when on LAN, and falls back
  /// seamlessly to chunked WebSocket RPC (`session.image`) over Cloudflare Edge.
  Future<Uint8List?> fetchImageBytes(
    String rawPath, {
    String? conversationId,
    bool thumb = false,
    int? maxWidth,
  }) {
    final cleanPath = rawPath.trim();
    if (cleanPath.isEmpty) return Future.value(null);
    final convId = (conversationId ?? activeConversationId ?? '').trim();
    final int? safeWidth = thumb ? (maxWidth ?? 480).clamp(64, 1024) : null;
    final cacheKey = _buildImageCacheKey(
      cleanPath,
      convId,
      thumb: thumb,
      safeWidth: safeWidth,
    );

    final cached = _imageMemoryCache[cacheKey];
    if (cached != null) {
      // Touch LRU position
      _imageMemoryCache.remove(cacheKey);
      _imageMemoryCache[cacheKey] = cached;
      return Future.value(cached);
    }

    final existing = _imageInFlight[cacheKey];
    if (existing != null) return existing;

    final future = _fetchImageBytesImpl(
      cleanPath,
      convId,
      cacheKey,
      thumb: thumb,
      safeWidth: safeWidth,
    );
    _imageInFlight[cacheKey] = future;
    future.whenComplete(() {
      if (identical(_imageInFlight[cacheKey], future)) {
        _imageInFlight.remove(cacheKey);
      }
    });
    return future;
  }

  Future<Uint8List?> _fetchImageBytesImpl(
    String cleanPath,
    String convId,
    String cacheKey, {
    required bool thumb,
    int? safeWidth,
  }) async {
    Uint8List? bytes;

    // 1. Fast binary HTTP path when connected via LAN
    final machine = activeMachine;
    final lanUrl = machine?.lanUrl.trim() ?? '';
    final token = machine?.deviceToken.trim() ?? '';
    if (activeTransport == 'LAN' && lanUrl.isNotEmpty && token.isNotEmpty) {
      try {
        final baseUri = Uri.parse(lanUrl);
        final imgUri = baseUri.replace(
          path: '/api/mobile/image',
          queryParameters: {
            'path': cleanPath,
            if (convId.isNotEmpty) 'conversationId': convId,
            if (thumb && safeWidth != null) 'thumb': '1',
            if (thumb && safeWidth != null) 'w': '$safeWidth',
          },
        );
        final res = await _httpClient
            .get(imgUri, headers: {'Authorization': 'Bearer $token'})
            .timeout(const Duration(seconds: 12));
        if (res.statusCode == 200 && res.bodyBytes.isNotEmpty) {
          bytes = res.bodyBytes;
        }
      } catch (_) {
        // Fall through to chunked WebSocket RPC below
      }
    }

    // 2. Chunked WebSocket RPC path (works through Cloudflare Edge DO & LAN WS)
    if (bytes == null && _socket != null && phase == ConnectionPhase.connected) {
      try {
        final builder = BytesBuilder(copy: false);
        var chunkIndex = 0;
        var totalChunks = 1;
        while (chunkIndex < totalChunks) {
          final reqId = 'img_${DateTime.now().microsecondsSinceEpoch}_${++_outboundSeq}';
          final completer = Completer<Map<String, dynamic>?>();
          _imageWaiters[reqId] = completer;
          sendRpc('session.image', {
            'path': cleanPath,
            if (convId.isNotEmpty) 'conversationId': convId,
            'chunkIndex': chunkIndex,
            if (thumb && safeWidth != null) 'thumb': true,
            if (thumb && safeWidth != null) 'maxWidth': safeWidth,
          }, reqId: reqId);
          final chunkRes = await completer.future.timeout(
            const Duration(seconds: 15),
            onTimeout: () {
              _imageWaiters.remove(reqId);
              return null;
            },
          );
          if (chunkRes == null || chunkRes['ok'] != true) {
            bytes = null;
            break;
          }
          totalChunks = ((chunkRes['totalChunks'] as num?)?.toInt() ?? 1).clamp(1, 512);
          final b64 = (chunkRes['base64Data'] ?? '').toString();
          if (b64.isNotEmpty) {
            builder.add(base64Decode(b64));
          }
          chunkIndex++;
          if (chunkIndex >= totalChunks) {
            final assembled = builder.takeBytes();
            if (assembled.isNotEmpty) bytes = assembled;
          }
        }
      } catch (_) {
        bytes = null;
      }
    }

    if (bytes != null && bytes.isNotEmpty) {
      _storeImageCache(cacheKey, bytes);
    }
    return bytes;
  }

  void _storeImageCache(String cacheKey, Uint8List bytes) {
    _imageMemoryCache.remove(cacheKey);
    _imageMemoryCache[cacheKey] = bytes;
    const maxItems = 40;
    const maxTotalBytes = 48 * 1024 * 1024;
    var totalBytes = _imageMemoryCache.values.fold<int>(0, (sum, b) => sum + b.length);
    while (_imageMemoryCache.length > maxItems ||
        (totalBytes > maxTotalBytes && _imageMemoryCache.length > 1)) {
      final oldestKey = _imageMemoryCache.keys.first;
      final removed = _imageMemoryCache.remove(oldestKey);
      if (removed != null) totalBytes -= removed.length;
    }
  }

  void requestSessions() => sendRpc('sessions.list', const {});

  void requestDevicesList() => sendRpc('devices.list', const {});

  Future<Map<String, dynamic>?> _sendRpcWithWaiter(
    String type,
    Map<String, dynamic> payload,
    Map<String, Completer<Map<String, dynamic>?>> waiters, {
    required String prefix,
    required Duration timeout,
  }) {
    if (_socket == null || phase != ConnectionPhase.connected) {
      return Future.value(null);
    }
    final reqId = '${prefix}_${DateTime.now().microsecondsSinceEpoch}_${++_outboundSeq}';
    final completer = Completer<Map<String, dynamic>?>();
    waiters[reqId] = completer;
    sendRpc(type, payload, reqId: reqId);
    return completer.future.timeout(
      timeout,
      onTimeout: () {
        waiters.remove(reqId);
        return null;
      },
    );
  }

  Future<Map<String, dynamic>?> readWorkspaceFile(
    String path, {
    int startLine = 1,
    int endLine = 0,
    String? workspace,
    String? conversationId,
    String? peerId,
  }) {
    final cleanPath = path.trim();
    if (cleanPath.isEmpty) return Future.value(null);
    var effPeerId = (peerId ?? '').trim();
    if (effPeerId.isEmpty) {
      final conv = (conversationId ?? '').trim();
      if (conv.startsWith('peer:')) {
        final rest = conv.substring(5);
        final sep = rest.indexOf(':');
        if (sep > 0) {
          effPeerId = rest.substring(0, sep).trim();
        }
      }
    }
    final cleanWs = (workspace ?? '').trim();
    return _sendRpcWithWaiter(
      'workspace.read_file',
      {
        'path': cleanPath,
        'startLine': startLine < 1 ? 1 : startLine,
        if (endLine > 0) 'endLine': endLine,
        if (cleanWs.isNotEmpty) 'workspace': cleanWs,
        if (effPeerId.isNotEmpty) 'peerId': effPeerId,
      },
      _fileReadWaiters,
      prefix: 'fread',
      timeout: const Duration(seconds: 20),
    );
  }

  Future<Map<String, dynamic>?> triggerPeerUpdate(String peerId) {
    final cleanPeerId = peerId.trim();
    if (cleanPeerId.isEmpty) return Future.value(null);
    return _sendRpcWithWaiter(
      'peers.update',
      {'peerId': cleanPeerId},
      _peerUpdateWaiters,
      prefix: 'pupd',
      timeout: const Duration(seconds: 140),
    );
  }

  Future<Map<String, dynamic>?> handoffSession({
    required String sourceConversationId,
    String targetPeerId = '',
    String targetWorkspace = '',
    bool includeSummary = true,
    List<String> artifactFileNames = const [],
    bool includeGitPatch = false,
    List<String> imagePaths = const [],
    String extraPrompt = '',
    String model = '',
    bool turbo = true,
  }) {
    final cleanSource = sourceConversationId.trim();
    if (cleanSource.isEmpty) return Future.value(null);
    final cleanPeer = targetPeerId.trim();
    final cleanWs = targetWorkspace.trim();
    final cleanExtra = extraPrompt.trim();
    final cleanModel = model.trim();
    return _sendRpcWithWaiter(
      'session.handoff',
      {
        'sourceConversationId': cleanSource,
        if (cleanPeer.isNotEmpty) 'targetPeerId': cleanPeer,
        if (cleanWs.isNotEmpty) 'targetWorkspace': cleanWs,
        'includeSummary': includeSummary,
        if (artifactFileNames.isNotEmpty) 'artifactFileNames': artifactFileNames,
        'includeGitPatch': includeGitPatch,
        if (imagePaths.isNotEmpty) 'imagePaths': imagePaths,
        if (cleanExtra.isNotEmpty) 'extraPrompt': cleanExtra,
        if (cleanModel.isNotEmpty) 'model': cleanModel,
        'turbo': turbo,
      },
      _handoffWaiters,
      prefix: 'hoff',
      timeout: const Duration(seconds: 35),
    );
  }

  void setNewChatPeerId(String peerId) {
    final clean = peerId.trim();
    if (newChatPeerId == clean) return;
    newChatPeerId = clean;
    _emitChange();
  }

  void revokePairedDevice(String deviceId) {
    final cleanId = deviceId.trim();
    if (cleanId.isEmpty) return;
    pairedDevices = pairedDevices.where((d) => d.id != cleanId).toList();
    _emitChange();
    sendRpc('devices.revoke', {'deviceId': cleanId});
  }
}
