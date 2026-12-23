import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../models/remote_models.dart';
import '../services/bridge_controller.dart';
import '../theme/telemetry_theme.dart';
import '../utils/media_and_formatters.dart';
import 'chat_composer.dart';
import 'chat_header_bar.dart';
import 'chat_live_cards.dart';
import 'chat_step_cards.dart';
import 'model_picker_sheet.dart';
import 'remote_image_view.dart';
import 'sheet_chrome.dart';
import 'workspace_file_viewer_sheet.dart';
import 'workspace_picker_sheet.dart';

export 'workspace_picker_sheet.dart' show showWorkspacePickerSheet;

class AgentChatView extends StatefulWidget {
  final BridgeController controller;
  final void Function(String fileName) onOpenArtifact;
  final void Function(String path)? onOpenFileDiff;
  final VoidCallback? onStartNewSession;
  final bool isActiveTab;

  const AgentChatView({
    super.key,
    required this.controller,
    required this.onOpenArtifact,
    this.onOpenFileDiff,
    this.onStartNewSession,
    this.isActiveTab = true,
  });

  @override
  State<AgentChatView> createState() => _AgentChatViewState();
}

class _AgentChatViewState extends State<AgentChatView> {
  final _promptCtrl = TextEditingController();
  final _chatSearchCtrl = TextEditingController();
  final _scrollCtrl = ScrollController();
  bool _suppressDraftListener = false;
  bool _pendingDraftSyncScheduled = false;
  int _lastRenderedCount = 0;
  String? _lastMachineId;
  String? _lastConvId;
  bool _wasActiveTab = false;
  bool _hasText = false;
  bool _showJumpToLatest = false;
  bool _searchOpen = false;
  bool _slashMenuOpen = false;
  String? _activeMentionToken;
  Timer? _mentionDebounce;
  String _chatSearchQuery = '';
  List<AgentStep>? _memoSourceSteps;
  String? _memoConvId;
  List<AgentStep> _memoVisibleSteps = const [];
  List<ChatTimelineEntry> _memoTimelineEntries = const [];

  @override
  void initState() {
    super.initState();
    _wasActiveTab = widget.isActiveTab;
    _lastMachineId = widget.controller.activeMachine?.machineId;
    _lastConvId = widget.controller.activeConversationId;
    final initialDraft = widget.controller.draftForSession(_lastConvId ?? '');
    if (initialDraft.isNotEmpty) {
      _setPromptTextSilently(initialDraft);
    }
    widget.controller.sharedTextDraftNotifier.addListener(_consumeSharedTextDraft);
    _consumeSharedTextDraft();
    _promptCtrl.addListener(_onPromptChanged);
    _scrollCtrl.addListener(() {
      if (!_scrollCtrl.hasClients) return;
      final shouldShow = _scrollCtrl.offset > 220;
      if (shouldShow != _showJumpToLatest && mounted) {
        setState(() => _showJumpToLatest = shouldShow);
      }
    });
  }

  void _onPromptChanged() {
    if (_suppressDraftListener) return;
    final raw = _promptCtrl.text;
    final nonEmpty = raw.trim().isNotEmpty;
    widget.controller.setDraftForSession(_lastConvId ?? '', raw);
    if (nonEmpty != _hasText && mounted) {
      setState(() => _hasText = nonEmpty);
    }
    _inspectComposerTriggers(raw);
  }

  void _setPromptTextSilently(String value, {bool notifyState = false}) {
    final nonEmpty = value.trim().isNotEmpty;
    _suppressDraftListener = true;
    _promptCtrl.value = TextEditingValue(
      text: value,
      selection: TextSelection.collapsed(offset: value.length),
    );
    _suppressDraftListener = false;
    if (notifyState && nonEmpty != _hasText && mounted) {
      setState(() => _hasText = nonEmpty);
    } else {
      _hasText = nonEmpty;
    }
  }

  void _consumeSharedTextDraft() {
    final draft = widget.controller.sharedTextDraftNotifier.value;
    if (draft == null || draft.isEmpty) return;
    widget.controller.sharedTextDraftNotifier.value = null;
    final cur = _promptCtrl.text;
    final merged = cur.trim().isEmpty ? draft : '$cur\n$draft';
    _promptCtrl.text = merged;
    _promptCtrl.selection = TextSelection.collapsed(offset: merged.length);
  }

  void _inspectComposerTriggers(String raw) {
    final sel = _promptCtrl.selection;
    final cursor = (sel.isValid && sel.baseOffset >= 0 && sel.baseOffset <= raw.length)
        ? sel.baseOffset
        : raw.length;
    final beforeCursor = raw.substring(0, cursor);
    final mentionMatch = RegExp(r'(?:^|\s)@([^\s@]{0,40})$').firstMatch(beforeCursor);
    final nextToken = mentionMatch?.group(1);

    if (nextToken != null) {
      if (_slashMenuOpen && mounted) {
        setState(() => _slashMenuOpen = false);
      }
      if (_activeMentionToken != nextToken) {
        _activeMentionToken = nextToken;
        _mentionDebounce?.cancel();
        _mentionDebounce = Timer(const Duration(milliseconds: 220), () {
          if (mounted && _activeMentionToken != null) {
            widget.controller.searchWorkspaceFiles(_activeMentionToken!);
          }
        });
      }
    } else if (_activeMentionToken != null) {
      _activeMentionToken = null;
      _mentionDebounce?.cancel();
      widget.controller.clearMentionSuggestions();
    }

    final shouldAutoSlash = raw.startsWith('/') && !raw.contains(' ') && !raw.contains('\n');
    if (shouldAutoSlash && !_slashMenuOpen && mounted) {
      setState(() => _slashMenuOpen = true);
    }
  }

  void _applyMentionSuggestion(WorkspaceFileEntry entry) {
    final raw = _promptCtrl.text;
    final sel = _promptCtrl.selection;
    final cursor = (sel.isValid && sel.baseOffset >= 0 && sel.baseOffset <= raw.length)
        ? sel.baseOffset
        : raw.length;
    final beforeCursor = raw.substring(0, cursor);
    final afterCursor = raw.substring(cursor);
    final atIdx = beforeCursor.lastIndexOf('@');
    if (atIdx == -1) return;
    final replaced = '${beforeCursor.substring(0, atIdx)}@${entry.path} $afterCursor';
    _activeMentionToken = null;
    widget.controller.clearMentionSuggestions();
    _promptCtrl.text = replaced;
    final nextCaret = atIdx + entry.path.length + 2;
    _promptCtrl.selection = TextSelection.collapsed(offset: nextCaret.clamp(0, replaced.length));
  }

  void _applySlashCommand(String cmd) {
    HapticFeedback.selectionClick();
    final cur = _promptCtrl.text;
    final next = cur.trimLeft().startsWith('/')
        ? '$cmd ${cur.replaceFirst(RegExp(r'^/\S*\s*'), '')}'
        : '$cmd $cur';
    setState(() => _slashMenuOpen = false);
    _promptCtrl.text = next;
    _promptCtrl.selection = TextSelection.collapsed(offset: next.length);
  }

  @override
  void didUpdateWidget(covariant AgentChatView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.isActiveTab && !_wasActiveTab) {
      _jumpToLatest();
    }
    _wasActiveTab = widget.isActiveTab;
  }

  @override
  void dispose() {
    _mentionDebounce?.cancel();
    widget.controller.flushDraftNow(_lastConvId ?? '');
    widget.controller.sharedTextDraftNotifier.removeListener(_consumeSharedTextDraft);
    _promptCtrl.removeListener(_onPromptChanged);
    _promptCtrl.dispose();
    _chatSearchCtrl.dispose();
    _scrollCtrl.dispose();
    super.dispose();
  }

  void _jumpToLatest({bool animated = false, bool fromBuild = false}) {
    if (!fromBuild && _scrollCtrl.hasClients) {
      if (animated) {
        _scrollCtrl.animateTo(
          0.0,
          duration: const Duration(milliseconds: 200),
          curve: Curves.easeOutCubic,
        );
      } else {
        _scrollCtrl.jumpTo(0.0);
      }
    }
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!_scrollCtrl.hasClients || animated) return;
      _scrollCtrl.jumpTo(0.0);
    });
  }

  void _handleSend() {
    final ctrl = widget.controller;
    final text = _promptCtrl.text.trim();
    if (text.isEmpty && !ctrl.hasReadyAttachments) return;
    if (ctrl.hasUploadingAttachments) return;
    final hasUnuploadedAttachments = ctrl.pendingAttachments.any((a) => a.savedPath.isEmpty);
    if (ctrl.phase != ConnectionPhase.connected && hasUnuploadedAttachments) {
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        SnackBar(
          content: Text(
            text.isNotEmpty
                ? 'Незагруженные вложения требуют подключения к ПК — текстовое сообщение сохранено в офлайн-очередь'
                : 'Незагруженные вложения требуют подключения к ПК',
          ),
          duration: const Duration(milliseconds: 2600),
          behavior: SnackBarBehavior.floating,
        ),
      );
      if (text.isEmpty && !ctrl.hasReadyAttachments) return;
    }
    HapticFeedback.lightImpact();
    final key = ctrl.activeConversationId ?? '';
    ctrl.setDraftForSession(key, '', immediate: true);
    _setPromptTextSilently('', notifyState: true);
    FocusScope.of(context).unfocus();
    ctrl.sendPrompt(text);
    _jumpToLatest(animated: true);
  }

  void _insertIntoComposer(String snippet) {
    _promptCtrl.text = snippet;
    _promptCtrl.selection = TextSelection.collapsed(offset: snippet.length);
  }

  void _handleLinkTap(String target, String label) {
    final ctrl = widget.controller;
    final lower = target.toLowerCase();
    if (lower.startsWith('http://') || lower.startsWith('https://')) {
      ctrl.openExternalUrl(target).then((opened) {
        if (!opened && mounted) {
          Clipboard.setData(ClipboardData(text: target));
          ScaffoldMessenger.maybeOf(context)?.showSnackBar(
            const SnackBar(
              content: Text('Ссылка скопирована'),
              duration: Duration(milliseconds: 1200),
              behavior: SnackBarBehavior.floating,
            ),
          );
        }
      });
      return;
    }

    final parsedFile = parseFileLinkTarget(target);
    final cleanPath = parsedFile?.path ?? target;
    final normTarget = cleanPath.replaceAll(r'\', '/');
    if (isImagePathOrExt(normTarget)) {
      showFullscreenImageViewer(
        context,
        ctrl,
        initialPath: cleanPath,
        initialCaption: label,
      );
      return;
    }
    if (parsedFile != null) {
      GitFileChange? matchedGitFile;
      for (final gf in ctrl.gitFiles) {
        final normGf = gf.path.replaceAll(r'\', '/');
        if (normTarget == normGf || normTarget.endsWith('/$normGf')) {
          matchedGitFile = gf;
          break;
        }
      }
      showWorkspaceFileViewerSheet(
        context,
        ctrl: ctrl,
        rawTarget: target,
        label: label,
        conversationId: ctrl.activeConversationId,
        onOpenGitDiff: matchedGitFile != null && widget.onOpenFileDiff != null
            ? () {
                Navigator.of(context).pop();
                widget.onOpenFileDiff!(matchedGitFile!.path);
              }
            : null,
      );
      return;
    }
    Clipboard.setData(ClipboardData(text: target));
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      SnackBar(
        content: Text('Ссылка скопирована: $label'),
        duration: const Duration(milliseconds: 1200),
        behavior: SnackBarBehavior.floating,
      ),
    );
  }

  bool _entryMatchesSearch(ChatTimelineEntry entry, String queryLower) {
    for (final s in entry.steps) {
      if (s.content.toLowerCase().contains(queryLower)) return true;
      if (s.thinking.toLowerCase().contains(queryLower)) return true;
      for (final tc in s.toolCalls) {
        if (tc.summary.toLowerCase().contains(queryLower) ||
            (tc.artifactFileName?.toLowerCase().contains(queryLower) ?? false)) {
          return true;
        }
      }
    }
    return false;
  }

  void _handleStop() {
    HapticFeedback.mediumImpact();
    widget.controller.stopActiveSession();
  }

  Future<void> _showAttachmentPickerSheet() async {
    HapticFeedback.selectionClick();
    final chosen = await showModalBottomSheet<String>(
      context: context,
      backgroundColor: TelemetryColors.bgPanel,
      builder: (ctx) {
        return SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 18),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const SheetDragHandle(),
                const SizedBox(height: 14),
                const Text(
                  'Отправить вложение агенту',
                  style: TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
                ),
                const SizedBox(height: 4),
                const Text(
                  'Файл сохранится в папку .antigravity-uploads на вашем Mac и будет передан агенту.',
                  style: TextStyle(fontSize: 12.5, color: TelemetryColors.textSecondary),
                ),
                const SizedBox(height: 14),
                ListTile(
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                  tileColor: TelemetryColors.bgElevated,
                  leading: const Icon(
                    Icons.photo_library_outlined,
                    color: TelemetryColors.accentBright,
                  ),
                  title: const Text(
                    'Фото или скриншот',
                    style: TextStyle(fontWeight: FontWeight.w600),
                  ),
                  subtitle: const Text(
                    'Отправить снимок бага, макет или фото для анализа',
                    style: TextStyle(fontSize: 12, color: TelemetryColors.textSecondary),
                  ),
                  onTap: () => Navigator.pop(ctx, 'image'),
                ),
                const SizedBox(height: 8),
                ListTile(
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                  tileColor: TelemetryColors.bgElevated,
                  leading: const Icon(Icons.attach_file_rounded, color: TelemetryColors.cyan),
                  title: const Text('Файл или лог', style: TextStyle(fontWeight: FontWeight.w600)),
                  subtitle: const Text(
                    'JSON, лог, ТЗ, PDF, архив или исходный код (до 20 МБ)',
                    style: TextStyle(fontSize: 12, color: TelemetryColors.textSecondary),
                  ),
                  onTap: () => Navigator.pop(ctx, 'file'),
                ),
              ],
            ),
          ),
        );
      },
    );
    if (chosen == null || !mounted) return;
    await widget.controller.pickAndUploadAttachment(kind: chosen);
  }

  Future<void> _showWorkspacePickerSheet() => showWorkspacePickerSheet(context, widget.controller);

  @override
  Widget build(BuildContext context) {
    final ctrl = widget.controller;
    if (!identical(ctrl.activeSteps, _memoSourceSteps) ||
        ctrl.activeConversationId != _memoConvId) {
      _memoSourceSteps = ctrl.activeSteps;
      _memoConvId = ctrl.activeConversationId;
      _memoVisibleSteps = ctrl.activeSteps.where((s) => s.role != 'tool_result').toList();
      _memoTimelineEntries = buildChatTimelineEntries(_memoVisibleSteps);
    }
    final visibleSteps = _memoVisibleSteps;

    final curMachineId = ctrl.activeMachine?.machineId;
    final machineChanged = curMachineId != _lastMachineId;
    final convChanged = ctrl.activeConversationId != _lastConvId;
    if (machineChanged || convChanged) {
      if (convChanged && !machineChanged) {
        ctrl.flushDraftNow(_lastConvId ?? '');
      }
      _lastMachineId = curMachineId;
      _lastConvId = ctrl.activeConversationId;
      _lastRenderedCount = ctrl.activeSteps.length;
      final expectedMachineId = curMachineId;
      final expectedKey = ctrl.activeConversationId ?? '';
      _mentionDebounce?.cancel();
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        if (widget.controller.activeMachine?.machineId != expectedMachineId) return;
        if ((widget.controller.activeConversationId ?? '') != expectedKey) return;
        final restoredDraft = widget.controller.draftForSession(expectedKey);
        if (_promptCtrl.text != restoredDraft) {
          _setPromptTextSilently(restoredDraft, notifyState: true);
        }
        widget.controller.clearMentionSuggestions();
        if (_slashMenuOpen || _activeMentionToken != null) {
          setState(() {
            _slashMenuOpen = false;
            _activeMentionToken = null;
          });
        }
      });
      _jumpToLatest(fromBuild: true);
    } else {
      final currentKey = ctrl.activeConversationId ?? '';
      final persistedDraft = ctrl.draftForSession(currentKey);
      if (_promptCtrl.text.isEmpty &&
          persistedDraft.isNotEmpty &&
          !_pendingDraftSyncScheduled) {
        _pendingDraftSyncScheduled = true;
        final expectedMachineId = curMachineId;
        final expectedKey = currentKey;
        WidgetsBinding.instance.addPostFrameCallback((_) {
          _pendingDraftSyncScheduled = false;
          if (!mounted) return;
          if (widget.controller.activeMachine?.machineId != expectedMachineId) return;
          if ((widget.controller.activeConversationId ?? '') != expectedKey) return;
          if (_promptCtrl.text.isNotEmpty) return;
          final latest = widget.controller.draftForSession(expectedKey);
          if (latest.isNotEmpty) {
            _setPromptTextSilently(latest, notifyState: true);
          }
        });
      }
      if (visibleSteps.length != _lastRenderedCount) {
        final wasEmpty = _lastRenderedCount == 0;
        _lastRenderedCount = visibleSteps.length;
        if (wasEmpty || (visibleSteps.isNotEmpty && visibleSteps.last.role == 'user')) {
          _jumpToLatest(fromBuild: true);
        }
      }
    }

    final currentSession = ctrl.sessions
        .where((s) => s.id == ctrl.activeConversationId)
        .cast<SessionSummary?>()
        .firstWhere((_) => true, orElse: () => null);
    final isWorking = currentSession?.status == 'working';
    final canSend = (_hasText || ctrl.hasReadyAttachments) && !ctrl.hasUploadingAttachments;
    final effectiveChatModel = ctrl.effectiveActiveModel;
    final timelineEntries = _memoTimelineEntries;
    final sq = _chatSearchQuery.trim().toLowerCase();
    final filteredEntries = sq.isEmpty
        ? timelineEntries
        : timelineEntries.where((e) => _entryMatchesSearch(e, sq)).toList();
    final liveStream = ctrl.activeLiveStream;
    final hasLiveStream = liveStream != null && !liveStream.isEmpty && sq.isEmpty;
    final hasWorkingIndicator =
        (isWorking && sq.isEmpty && timelineEntries.isNotEmpty) || hasLiveStream;
    final hasLoadOlderButton = ctrl.activeHasMoreSteps && sq.isEmpty && timelineEntries.isNotEmpty;
    final totalListItems =
        filteredEntries.length + (hasWorkingIndicator ? 1 : 0) + (hasLoadOlderButton ? 1 : 0);

    final userBookmarkItems = <({int timelineIndex, AgentStep step})>[];
    for (var i = 0; i < filteredEntries.length; i++) {
      final e = filteredEntries[i];
      if (!e.isPureToolGroup && e.steps.isNotEmpty && e.steps.first.role == 'user') {
        userBookmarkItems.add((timelineIndex: i, step: e.steps.first));
      }
    }

    return Column(
      children: [
        ChatHeaderBar(
          ctrl: ctrl,
          currentSession: currentSession,
          isWorking: isWorking,
          searchOpen: _searchOpen,
          searchQuery: _chatSearchQuery,
          filteredCount: filteredEntries.length,
          totalEntriesCount: timelineEntries.length,
          hasTimelineEntries: timelineEntries.isNotEmpty,
          userBookmarkItems: userBookmarkItems,
          chatSearchCtrl: _chatSearchCtrl,
          onStartNewSession: widget.onStartNewSession,
          onToggleSearch: () {
            setState(() {
              _searchOpen = !_searchOpen;
              if (!_searchOpen) {
                _chatSearchCtrl.clear();
                _chatSearchQuery = '';
              }
            });
          },
          onSearchChanged: (v) => setState(() => _chatSearchQuery = v),
          onClearSearch: () {
            _chatSearchCtrl.clear();
            setState(() => _chatSearchQuery = '');
          },
          onJumpToTimelineIndex: (tIdx) {
            if (!_scrollCtrl.hasClients || filteredEntries.isEmpty) return;
            final maxExtent = _scrollCtrl.position.maxScrollExtent;
            final ratio = 1.0 - (tIdx / filteredEntries.length).clamp(0.0, 1.0);
            _scrollCtrl.animateTo(
              (maxExtent * ratio).clamp(0.0, maxExtent),
              duration: const Duration(milliseconds: 260),
              curve: Curves.easeOutCubic,
            );
          },
          onSwitchWorkspace: _showWorkspacePickerSheet,
          onOpenArtifact: widget.onOpenArtifact,
          onInsertIntoComposer: _insertIntoComposer,
        ),

        if (ctrl.isShowingOfflineCache)
          Container(
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
            decoration: BoxDecoration(
              color: TelemetryColors.warn.withValues(alpha: 0.1),
              border: const Border(bottom: BorderSide(color: TelemetryColors.border)),
            ),
            child: const Row(
              children: [
                Icon(Icons.cloud_off_rounded, size: 14, color: TelemetryColors.warn),
                SizedBox(width: 7),
                Expanded(
                  child: Text(
                    'Офлайн-кэш · черновики и сообщения уйдут при восстановлении связи',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 11.5, color: TelemetryColors.textSecondary),
                  ),
                ),
              ],
            ),
          ),

        // Conversation Timeline (reverse: true guarantees offset 0.0 is ALWAYS the latest message)
        Expanded(
          child: timelineEntries.isEmpty
              ? ChatEmptyHero(
                  isNew: ctrl.activeConversationId == null,
                  isLoading: ctrl.loadingSessionDetail,
                  workspaceName: ctrl.activeWorkspaceName,
                  hasMultipleWorkspaces: ctrl.workspaces.length > 1,
                  onSwitchWorkspace: _showWorkspacePickerSheet,
                  onRefresh: ctrl.activeConversationId == null
                      ? null
                      : () => ctrl.openSession(ctrl.activeConversationId!),
                  modelLabel: ctrl.formatModelBaseName(effectiveChatModel),
                  effortLabel: ctrl.formatModelEffortLabel(effectiveChatModel),
                  turboEnabled: ctrl.newChatTurbo,
                  onToggleTurbo: () {
                    HapticFeedback.selectionClick();
                    ctrl.setNewChatTurbo(!ctrl.newChatTurbo);
                  },
                  onSelectModel: () => showModelPickerSheet(
                    context,
                    ctrl,
                    currentSessionModel: effectiveChatModel,
                  ),
                )
              : filteredEntries.isEmpty
                  ? Center(
                      child: Padding(
                        padding: const EdgeInsets.all(24),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            const Icon(
                              Icons.search_off_rounded,
                              size: 36,
                              color: TelemetryColors.textDim,
                            ),
                            const SizedBox(height: 10),
                            Text(
                              'В чате ничего не найдено по «$_chatSearchQuery»',
                              textAlign: TextAlign.center,
                              style: const TextStyle(
                                fontSize: 13.5,
                                color: TelemetryColors.textSecondary,
                              ),
                            ),
                          ],
                        ),
                      ),
                    )
                  : Stack(
                      children: [
                        ListView.separated(
                          controller: _scrollCtrl,
                          reverse: true,
                          padding: const EdgeInsets.fromLTRB(14, 12, 14, 16),
                          itemCount: totalListItems,
                          separatorBuilder: (_, _) => const SizedBox(height: 10),
                          itemBuilder: (_, idx) {
                            if (hasWorkingIndicator && idx == 0) {
                              if (hasLiveStream) {
                                return LiveStreamPreviewCard(
                                  stream: liveStream,
                                  activity: TelemetryFormatters.cleanActivity(
                                    currentSession?.lastActivity ?? '',
                                  ),
                                );
                              }
                              return LiveAgentWorkingCard(
                                activity: TelemetryFormatters.cleanActivity(
                                  currentSession?.lastActivity ?? '',
                                ),
                              );
                            }
                            final entrySlot = idx - (hasWorkingIndicator ? 1 : 0);
                            if (hasLoadOlderButton && entrySlot == filteredEntries.length) {
                              final remaining =
                                  (ctrl.activeVisibleStepCount - ctrl.activeSteps.length).clamp(0, 9999);
                              return Center(
                                child: ctrl.loadingOlderSteps
                                    ? Padding(
                                        padding: const EdgeInsets.symmetric(vertical: 8),
                                        child: SizedBox(
                                          width: 20,
                                          height: 20,
                                          child: CircularProgressIndicator(
                                            strokeWidth: 2,
                                            value: isFlutterTestRuntime ? 0.65 : null,
                                            color: TelemetryColors.accentBright,
                                          ),
                                        ),
                                      )
                                    : OutlinedButton.icon(
                                        onPressed: () {
                                          HapticFeedback.selectionClick();
                                          ctrl.loadOlderSteps();
                                        },
                                        icon: const Icon(Icons.history_rounded, size: 16),
                                        label: Text(
                                          remaining > 0
                                              ? 'Загрузить ранние шаги (+$remaining)'
                                              : 'Загрузить ранние шаги',
                                          style: const TextStyle(fontSize: 12.5),
                                        ),
                                      ),
                              );
                            }
                            final entry =
                                filteredEntries[filteredEntries.length - 1 - entrySlot];
                            final firstStep = entry.steps.first;
                            return ChatStepCard(
                              key: ValueKey('entry_${firstStep.seq}_${firstStep.stepIndex}'),
                              entry: entry,
                              controller: ctrl,
                              onOpenArtifact: widget.onOpenArtifact,
                              onCopyToComposer: _insertIntoComposer,
                              onTapLink: _handleLinkTap,
                              fontScale: ctrl.chatFontScale,
                            );
                          },
                        ),
                    if (_showJumpToLatest)
                      Positioned(
                        right: 14,
                        bottom: 12,
                        child: Material(
                          color: TelemetryColors.bgElevated,
                          elevation: 6,
                          borderRadius: BorderRadius.circular(99),
                          child: InkWell(
                            borderRadius: BorderRadius.circular(99),
                            onTap: () {
                              HapticFeedback.selectionClick();
                              _jumpToLatest(animated: true);
                            },
                            child: Container(
                              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
                              decoration: BoxDecoration(
                                borderRadius: BorderRadius.circular(99),
                                border: Border.all(
                                  color: TelemetryColors.accent.withValues(alpha: 0.45),
                                ),
                              ),
                              child: const Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Icon(
                                    Icons.keyboard_arrow_down_rounded,
                                    size: 17,
                                    color: TelemetryColors.accentBright,
                                  ),
                                  SizedBox(width: 4),
                                  Text(
                                    'К последним',
                                    style: TextStyle(
                                      fontSize: 12,
                                      fontWeight: FontWeight.w600,
                                      color: TelemetryColors.textPrimary,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
        ),

        if (ctrl.lastError != null && ctrl.lastError!.isNotEmpty)
          Container(
            width: double.infinity,
            padding: const EdgeInsets.fromLTRB(14, 6, 8, 6),
            decoration: BoxDecoration(
              color: TelemetryColors.warn.withValues(alpha: 0.12),
              border: const Border(top: BorderSide(color: TelemetryColors.border)),
            ),
            child: Row(
              children: [
                const Icon(Icons.info_outline_rounded, size: 15, color: TelemetryColors.warn),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    TelemetryFormatters.compactConnectionError(ctrl.lastError),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 12, color: TelemetryColors.textSecondary),
                  ),
                ),
                IconButton(
                  visualDensity: VisualDensity.compact,
                  padding: EdgeInsets.zero,
                  constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
                  tooltip: 'Скрыть ошибку',
                  onPressed: ctrl.clearError,
                  icon: const Icon(
                    Icons.close_rounded,
                    size: 16,
                    color: TelemetryColors.textSecondary,
                  ),
                ),
              ],
            ),
          ),

        if (ctrl.pendingOutboundPrompts.isNotEmpty &&
            ctrl.phase != ConnectionPhase.connected)
          Container(
            width: double.infinity,
            padding: const EdgeInsets.fromLTRB(12, 6, 12, 6),
            decoration: BoxDecoration(
              color: TelemetryColors.bgPanel,
              border: const Border(top: BorderSide(color: TelemetryColors.border)),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  children: [
                    const Icon(
                      Icons.schedule_send_rounded,
                      size: 13.5,
                      color: TelemetryColors.warn,
                    ),
                    const SizedBox(width: 6),
                    Text(
                      'В офлайн-очереди: ${ctrl.pendingOutboundPrompts.length}',
                      style: const TextStyle(
                        fontSize: 11.5,
                        fontWeight: FontWeight.w600,
                        color: TelemetryColors.warn,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 5),
                SizedBox(
                  height: 30,
                  child: ListView.separated(
                    scrollDirection: Axis.horizontal,
                    itemCount: ctrl.pendingOutboundPrompts.length,
                    separatorBuilder: (_, _) => const SizedBox(width: 6),
                    itemBuilder: (_, idx) {
                      final item = ctrl.pendingOutboundPrompts[idx];
                      final preview = item.prompt.replaceAll('\n', ' ').trim();
                      return Container(
                        constraints: const BoxConstraints(maxWidth: 210),
                        padding: const EdgeInsets.fromLTRB(8, 2, 2, 2),
                        decoration: BoxDecoration(
                          color: TelemetryColors.bgElevated,
                          borderRadius: BorderRadius.circular(8),
                          border: Border.all(
                            color: TelemetryColors.warn.withValues(alpha: 0.35),
                          ),
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Flexible(
                              child: Text(
                                preview.isEmpty ? 'Сообщение' : preview,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(
                                  fontSize: 11.5,
                                  color: TelemetryColors.textPrimary,
                                ),
                              ),
                            ),
                            IconButton(
                              visualDensity: VisualDensity.compact,
                              padding: EdgeInsets.zero,
                              constraints: const BoxConstraints(minWidth: 24, minHeight: 24),
                              tooltip: 'Отменить отправку',
                              onPressed: () {
                                HapticFeedback.selectionClick();
                                ctrl.cancelLocalPendingPrompt(item.reqId);
                              },
                              icon: const Icon(
                                Icons.close_rounded,
                                size: 14,
                                color: TelemetryColors.textSecondary,
                              ),
                            ),
                          ],
                        ),
                      );
                    },
                  ),
                ),
              ],
            ),
          ),

        ChatComposer(
          controller: ctrl,
          promptController: _promptCtrl,
          activeMentionToken: _activeMentionToken,
          slashMenuOpen: _slashMenuOpen,
          isWorking: isWorking,
          canSend: canSend,
          onToggleSlashMenu: () => setState(() => _slashMenuOpen = !_slashMenuOpen),
          onApplySlashCommand: _applySlashCommand,
          onApplyMention: _applyMentionSuggestion,
          onPickAttachment: _showAttachmentPickerSheet,
          onSend: _handleSend,
          onStop: _handleStop,
        ),
      ],
    );
  }
}
