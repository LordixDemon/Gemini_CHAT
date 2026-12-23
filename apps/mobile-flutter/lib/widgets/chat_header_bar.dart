import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../models/remote_models.dart';
import '../services/bridge_controller.dart';
import '../theme/telemetry_theme.dart';
import 'handoff_sheet.dart';
import 'model_picker_sheet.dart';
import 'navigation_sheets.dart';
import 'queue_and_mode_sheets.dart';
import 'sheet_chrome.dart';
import 'subagents_sheet.dart';

String _formatTokenCount(int n) {
  if (n <= 0) return '0';
  if (n >= 1000000) {
    return '${(n / 1000000).toStringAsFixed(n % 1000000 == 0 ? 0 : 1)}M';
  }
  if (n >= 1000) {
    return '${(n / 1000).round()}k';
  }
  return '$n';
}

Color _contextThresholdColor(double ratio) {
  if (ratio > 0.75) return TelemetryColors.danger;
  if (ratio >= 0.65) return TelemetryColors.warn;
  return TelemetryColors.textSecondary;
}

class ChatHeaderBar extends StatelessWidget {
  final BridgeController ctrl;
  final SessionSummary? currentSession;
  final bool isWorking;
  final bool searchOpen;
  final String searchQuery;
  final int filteredCount;
  final int totalEntriesCount;
  final bool hasTimelineEntries;
  final List<({int timelineIndex, AgentStep step})> userBookmarkItems;
  final TextEditingController chatSearchCtrl;
  final VoidCallback? onStartNewSession;
  final VoidCallback onToggleSearch;
  final void Function(String) onSearchChanged;
  final VoidCallback onClearSearch;
  final void Function(int timelineIndex) onJumpToTimelineIndex;
  final VoidCallback onSwitchWorkspace;
  final void Function(String fileName) onOpenArtifact;
  final void Function(String snippet) onInsertIntoComposer;

  const ChatHeaderBar({
    super.key,
    required this.ctrl,
    required this.currentSession,
    required this.isWorking,
    required this.searchOpen,
    required this.searchQuery,
    required this.filteredCount,
    required this.totalEntriesCount,
    required this.hasTimelineEntries,
    required this.userBookmarkItems,
    required this.chatSearchCtrl,
    this.onStartNewSession,
    required this.onToggleSearch,
    required this.onSearchChanged,
    required this.onClearSearch,
    required this.onJumpToTimelineIndex,
    required this.onSwitchWorkspace,
    required this.onOpenArtifact,
    required this.onInsertIntoComposer,
  });

  String _sessionModeShortLabel(String mode) {
    switch (mode) {
      case 'turbo':
        return 'Турбо';
      case 'auto-safe':
        return 'Авто';
      case 'observe':
        return 'Набл.';
      default:
        return 'Права';
    }
  }

  @override
  Widget build(BuildContext context) {
    final effectiveChatModel = ctrl.effectiveActiveModel;
    final headerBaseModelLabel = ctrl.formatModelBaseName(effectiveChatModel);
    final headerEffortLabel = ctrl.formatModelEffortLabel(effectiveChatModel);
    final headerWorkspaceLabel =
        (currentSession != null &&
            currentSession!.workspaceName.isNotEmpty &&
            !currentSession!.workspaceName.startsWith('.'))
        ? currentSession!.workspaceName
        : ctrl.activeWorkspaceName;

    final effectiveSessionMode = ctrl.effectiveApprovalModeFor(ctrl.activeConversationId);
    final hasSessionModeOverride =
        ctrl.activeConversationId != null &&
        ctrl.sessionApprovalModes.containsKey(ctrl.activeConversationId);
    final tokens = currentSession?.tokens;
    final subCount = (currentSession?.subagentCount ?? 0) > ctrl.activeSubagents.length
        ? currentSession!.subagentCount
        : ctrl.activeSubagents.length;
    final queuedCount = ctrl.totalQueuedCount;
    final sq = searchQuery.trim();

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.fromLTRB(14, 6, 12, 6),
      decoration: const BoxDecoration(
        color: TelemetryColors.bgCanvas,
        border: Border(bottom: BorderSide(color: TelemetryColors.border)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              if (isWorking)
                Container(
                  width: 8,
                  height: 8,
                  margin: const EdgeInsets.only(right: 8, left: 2),
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: TelemetryColors.live,
                    boxShadow: [
                      BoxShadow(
                        color: TelemetryColors.live.withValues(alpha: 0.65),
                        blurRadius: 7,
                      ),
                    ],
                  ),
                )
              else ...[
                Icon(
                  currentSession == null ? Icons.edit_square : Icons.chat_bubble_outline_rounded,
                  size: 14,
                  color: TelemetryColors.accentBright,
                ),
                const SizedBox(width: 7),
              ],
              Expanded(
                child: Text(
                  TelemetryFormatters.cleanSessionTitle(currentSession?.title),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    fontSize: 13.5,
                    fontWeight: FontWeight.w600,
                    color: TelemetryColors.textPrimary,
                  ),
                ),
              ),
              if (ctrl.activeConversationId != null && onStartNewSession != null) ...[
                const SizedBox(width: 6),
                CompactHeaderChip(
                  icon: Icons.add_rounded,
                  iconColor: TelemetryColors.live,
                  label: 'Новый',
                  labelColor: TelemetryColors.live,
                  fontWeight: FontWeight.w700,
                  fillColor: TelemetryColors.live.withValues(alpha: 0.14),
                  borderColor: TelemetryColors.live.withValues(alpha: 0.45),
                  tooltip: 'Новый Турбо-чат',
                  onTap: () {
                    HapticFeedback.selectionClick();
                    onStartNewSession!();
                  },
                ),
              ],
              if (userBookmarkItems.isNotEmpty) ...[
                const SizedBox(width: 4),
                _HeaderIconBtn(
                  icon: Icons.bookmarks_outlined,
                  tooltip: 'Промпты чата (${userBookmarkItems.length})',
                  onTap: () => showChatBookmarksSheet(
                    context,
                    userMessages: userBookmarkItems.reversed.toList(),
                    onJumpToTimelineIndex: onJumpToTimelineIndex,
                  ),
                ),
              ],
              if (hasTimelineEntries) ...[
                const SizedBox(width: 4),
                _HeaderIconBtn(
                  icon: Icons.search_rounded,
                  active: searchOpen,
                  tooltip: 'Поиск в чате',
                  onTap: () {
                    HapticFeedback.selectionClick();
                    onToggleSearch();
                  },
                ),
              ],
              if (ctrl.activeConversationId != null) ...[
                const SizedBox(width: 4),
                PopupMenuButton<String>(
                  tooltip: 'Действия чата',
                  padding: EdgeInsets.zero,
                  color: TelemetryColors.bgElevated,
                  onSelected: (value) {
                    if (value == 'handoff') {
                      final convId = ctrl.activeConversationId;
                      if (convId == null || convId.isEmpty) return;
                      showSessionHandoffSheet(
                        context,
                        ctrl: ctrl,
                        sourceConversationId: convId,
                      );
                    }
                  },
                  itemBuilder: (_) => const [
                    PopupMenuItem<String>(
                      value: 'handoff',
                      child: Row(
                        children: [
                          Icon(
                            Icons.swap_horiz_rounded,
                            size: 18,
                            color: TelemetryColors.accentBright,
                          ),
                          SizedBox(width: 10),
                          Text('Перебросить на другой ПК'),
                        ],
                      ),
                    ),
                  ],
                  child: Container(
                    padding: const EdgeInsets.all(5),
                    decoration: BoxDecoration(
                      color: TelemetryColors.bgElevated,
                      borderRadius: BorderRadius.circular(8),
                      border: Border.all(color: TelemetryColors.border),
                    ),
                    child: const Icon(
                      Icons.more_vert_rounded,
                      size: 14,
                      color: TelemetryColors.textSecondary,
                    ),
                  ),
                ),
              ],
            ],
          ),
          const SizedBox(height: 6),
          SizedBox(
            height: 28,
            child: ListView(
              scrollDirection: Axis.horizontal,
              children: [
                if (currentSession != null &&
                    currentSession!.isRemotePeer &&
                    currentSession!.hostName.isNotEmpty) ...[
                  CompactHeaderChip(
                    icon: Icons.lan_rounded,
                    iconColor: TelemetryColors.live,
                    label: currentSession!.hostName,
                    labelColor: TelemetryColors.live,
                    fontWeight: FontWeight.w700,
                    fillColor: TelemetryColors.live.withValues(alpha: 0.14),
                    borderColor: TelemetryColors.live.withValues(alpha: 0.45),
                  ),
                  const SizedBox(width: 6),
                ],
                if (ctrl.activeConversationId == null && ctrl.connectedLanPeers.isNotEmpty) ...[
                  CompactHeaderChip(
                    icon: Icons.lan_rounded,
                    iconColor: ctrl.newChatPeerId.isNotEmpty
                        ? TelemetryColors.live
                        : TelemetryColors.cyan,
                    label: ctrl.newChatPeerId.isEmpty
                        ? 'Этот ПК'
                        : (ctrl.connectedLanPeers
                                .where((p) => p.peerId == ctrl.newChatPeerId)
                                .map((p) => p.machineName)
                                .firstOrNull ??
                            'LAN ПК'),
                    labelColor: ctrl.newChatPeerId.isNotEmpty
                        ? TelemetryColors.live
                        : TelemetryColors.textPrimary,
                    fontWeight: FontWeight.w600,
                    fillColor: ctrl.newChatPeerId.isNotEmpty
                        ? TelemetryColors.live.withValues(alpha: 0.14)
                        : null,
                    borderColor: ctrl.newChatPeerId.isNotEmpty
                        ? TelemetryColors.live.withValues(alpha: 0.45)
                        : null,
                    trailingIcon: Icons.swap_horiz_rounded,
                    onTap: () {
                      HapticFeedback.selectionClick();
                      final options = ['', ...ctrl.connectedLanPeers.map((p) => p.peerId)];
                      final curIdx = options.indexOf(ctrl.newChatPeerId);
                      final next = options[(curIdx + 1) % options.length];
                      ctrl.setNewChatPeerId(next);
                    },
                  ),
                  const SizedBox(width: 6),
                ],
                CompactHeaderChip(
                  icon: Icons.auto_awesome_outlined,
                  iconColor: TelemetryColors.accentBright,
                  label: headerBaseModelLabel,
                  labelColor: TelemetryColors.textPrimary,
                  trailingIcon: Icons.arrow_drop_down_rounded,
                  onTap: () => showModelPickerSheet(
                    context,
                    ctrl,
                    currentSessionModel: effectiveChatModel,
                    onStartNewChatWithModel: onStartNewSession,
                  ),
                ),
                const SizedBox(width: 6),
                CompactHeaderChip(
                  icon: Icons.psychology_outlined,
                  iconColor: TelemetryColors.cyan,
                  label: headerEffortLabel.isNotEmpty ? headerEffortLabel : 'Мышление',
                  labelColor: TelemetryColors.cyan,
                  fillColor: TelemetryColors.cyan.withValues(alpha: 0.1),
                  borderColor: TelemetryColors.cyan.withValues(alpha: 0.35),
                  trailingIcon: Icons.arrow_drop_down_rounded,
                  trailingColor: TelemetryColors.cyan,
                  onTap: () => showModelPickerSheet(
                    context,
                    ctrl,
                    currentSessionModel: effectiveChatModel,
                    onStartNewChatWithModel: onStartNewSession,
                  ),
                ),
                if (ctrl.activeConversationId == null) ...[
                  const SizedBox(width: 6),
                  CompactHeaderChip(
                    icon: Icons.bolt_rounded,
                    iconColor: ctrl.newChatTurbo ? TelemetryColors.live : TelemetryColors.textDim,
                    label: ctrl.newChatTurbo ? 'Турбо' : 'Обычный',
                    labelColor: ctrl.newChatTurbo
                        ? TelemetryColors.live
                        : TelemetryColors.textSecondary,
                    fontWeight: FontWeight.w700,
                    fillColor: ctrl.newChatTurbo ? TelemetryColors.live.withValues(alpha: 0.14) : null,
                    borderColor: ctrl.newChatTurbo
                        ? TelemetryColors.live.withValues(alpha: 0.45)
                        : null,
                    onTap: () {
                      HapticFeedback.selectionClick();
                      ctrl.setNewChatTurbo(!ctrl.newChatTurbo);
                    },
                  ),
                ],
                if (ctrl.workspaces.isNotEmpty || headerWorkspaceLabel != 'Проект') ...[
                  const SizedBox(width: 6),
                  CompactHeaderChip(
                    icon: Icons.folder_outlined,
                    iconColor: TelemetryColors.cyan,
                    label: headerWorkspaceLabel,
                    trailingIcon: ctrl.workspaces.length > 1 ? Icons.arrow_drop_down_rounded : null,
                    onTap: onSwitchWorkspace,
                  ),
                ],
                if (ctrl.activeConversationId != null) ...[
                  const SizedBox(width: 6),
                  CompactHeaderChip(
                    icon: effectiveSessionMode == 'turbo'
                        ? Icons.bolt_rounded
                        : Icons.shield_outlined,
                    iconColor: effectiveSessionMode == 'turbo'
                        ? TelemetryColors.live
                        : TelemetryColors.warn,
                    label: _sessionModeShortLabel(effectiveSessionMode),
                    labelColor: hasSessionModeOverride
                        ? TelemetryColors.warn
                        : TelemetryColors.textSecondary,
                    fillColor: hasSessionModeOverride
                        ? TelemetryColors.warn.withValues(alpha: 0.14)
                        : null,
                    borderColor: hasSessionModeOverride
                        ? TelemetryColors.warn.withValues(alpha: 0.45)
                        : null,
                    onTap: () => showSessionApprovalModeSheet(
                      context,
                      ctrl,
                      ctrl.activeConversationId!,
                    ),
                  ),
                ],
                if (tokens != null && (tokens.contextTokens > 0 || tokens.output > 0)) ...[
                  const SizedBox(width: 6),
                  _ContextUsageChip(
                    tokens: tokens,
                    onTap: () {
                      HapticFeedback.selectionClick();
                      _showSessionContextSheet(
                        context,
                        ctrl: ctrl,
                        session: currentSession,
                        tokens: tokens,
                      );
                    },
                  ),
                ],
                if (subCount > 0) ...[
                  const SizedBox(width: 6),
                  CompactHeaderChip(
                    icon: Icons.account_tree_outlined,
                    iconColor: TelemetryColors.cyan,
                    label: 'Субагенты ($subCount)',
                    labelColor: TelemetryColors.cyan,
                    fillColor: TelemetryColors.cyan.withValues(alpha: 0.12),
                    borderColor: TelemetryColors.cyan.withValues(alpha: 0.4),
                    onTap: () => showSubagentsSheet(context, ctrl),
                  ),
                ],
                if (queuedCount > 0) ...[
                  const SizedBox(width: 6),
                  CompactHeaderChip(
                    icon: Icons.queue_rounded,
                    iconColor: TelemetryColors.warn,
                    label: 'Очередь ($queuedCount)',
                    labelColor: TelemetryColors.warn,
                    fontWeight: FontWeight.w700,
                    fillColor: TelemetryColors.warn.withValues(alpha: 0.14),
                    borderColor: TelemetryColors.warn.withValues(alpha: 0.45),
                    onTap: () => showPromptQueueSheet(context, ctrl),
                  ),
                ],
              ],
            ),
          ),
          if (searchOpen) ...[
            const SizedBox(height: 6),
            Row(
              children: [
                Expanded(
                  child: SizedBox(
                    height: 34,
                    child: TextField(
                      controller: chatSearchCtrl,
                      autofocus: true,
                      onChanged: onSearchChanged,
                      style: const TextStyle(fontSize: 13),
                      decoration: InputDecoration(
                        hintText: 'Поиск по сообщениям чата…',
                        prefixIcon: const Icon(
                          Icons.search_rounded,
                          size: 16,
                          color: TelemetryColors.textDim,
                        ),
                        suffixIcon: sq.isEmpty
                            ? null
                            : IconButton(
                                visualDensity: VisualDensity.compact,
                                padding: EdgeInsets.zero,
                                onPressed: onClearSearch,
                                icon: const Icon(
                                  Icons.close_rounded,
                                  size: 15,
                                  color: TelemetryColors.textDim,
                                ),
                              ),
                        contentPadding: const EdgeInsets.symmetric(horizontal: 10),
                      ),
                    ),
                  ),
                ),
                if (sq.isNotEmpty) ...[
                  const SizedBox(width: 8),
                  Text(
                    '$filteredCount/$totalEntriesCount',
                    style: const TextStyle(
                      fontFamily: 'monospace',
                      fontSize: 11.5,
                      color: TelemetryColors.textSecondary,
                    ),
                  ),
                ],
              ],
            ),
          ],
          if (ctrl.activeArtifacts.isNotEmpty) ...[
            const SizedBox(height: 6),
            SizedBox(
              height: 26,
              child: ListView.separated(
                scrollDirection: Axis.horizontal,
                itemCount: ctrl.activeArtifacts.length,
                separatorBuilder: (_, _) => const SizedBox(width: 6),
                itemBuilder: (_, idx) {
                  final art = ctrl.activeArtifacts[idx];
                  return CompactHeaderChip(
                    icon: art.isImage ? Icons.image_outlined : Icons.article_outlined,
                    iconColor: art.isImage ? TelemetryColors.cyan : TelemetryColors.accentBright,
                    label: art.fileName,
                    labelColor: TelemetryColors.textPrimary,
                    fontWeight: FontWeight.w500,
                    onTap: () => onOpenArtifact(art.fileName),
                  );
                },
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class _HeaderIconBtn extends StatelessWidget {
  final IconData icon;
  final String tooltip;
  final bool active;
  final VoidCallback onTap;

  const _HeaderIconBtn({
    required this.icon,
    required this.tooltip,
    this.active = false,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(8),
      onTap: onTap,
      child: Tooltip(
        message: tooltip,
        child: Container(
          padding: const EdgeInsets.all(5),
          decoration: BoxDecoration(
            color: active
                ? TelemetryColors.accent.withValues(alpha: 0.18)
                : TelemetryColors.bgElevated,
            borderRadius: BorderRadius.circular(8),
            border: Border.all(
              color: active ? TelemetryColors.accent.withValues(alpha: 0.5) : TelemetryColors.border,
            ),
          ),
          child: Icon(
            icon,
            size: 14,
            color: active ? TelemetryColors.accentBright : TelemetryColors.textSecondary,
          ),
        ),
      ),
    );
  }
}

class _ContextUsageChip extends StatelessWidget {
  final SessionTokenUsage tokens;
  final VoidCallback onTap;

  const _ContextUsageChip({
    required this.tokens,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final ratio = tokens.contextFillRatio;
    final pct = (ratio * 100).round();
    final hasLimit = tokens.contextLimit > 0;
    final fgColor = _contextThresholdColor(ratio);
    final isElevated = ratio >= 0.65;
    final barColor = isElevated ? fgColor : TelemetryColors.accent;
    final label = hasLimit
        ? '${_formatTokenCount(tokens.contextTokens)} / ${_formatTokenCount(tokens.contextLimit)} · $pct%'
        : _formatTokenCount(tokens.contextTokens);
    final tooltip = hasLimit
        ? 'Контекст: ${_formatTokenCount(tokens.contextTokens)} / ${_formatTokenCount(tokens.contextLimit)} ($pct%) · Нажмите для подробностей'
        : 'Контекст: ${_formatTokenCount(tokens.contextTokens)} · Нажмите для подробностей';

    return Tooltip(
      message: tooltip,
      child: InkWell(
        borderRadius: BorderRadius.circular(8),
        onTap: onTap,
        child: Container(
          padding: const EdgeInsets.fromLTRB(8, 2.5, 8, 2.5),
          decoration: BoxDecoration(
            color: isElevated
                ? fgColor.withValues(alpha: 0.14)
                : TelemetryColors.bgElevated,
            borderRadius: BorderRadius.circular(8),
            border: Border.all(
              color: isElevated
                  ? fgColor.withValues(alpha: 0.45)
                  : TelemetryColors.border,
            ),
          ),
          child: IntrinsicWidth(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              mainAxisAlignment: MainAxisAlignment.center,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(Icons.data_usage_rounded, size: 11.5, color: fgColor),
                    const SizedBox(width: 4),
                    Text(
                      label,
                      maxLines: 1,
                      softWrap: false,
                      style: TextStyle(
                        fontFamily: 'monospace',
                        fontSize: 10.5,
                        height: 1.05,
                        fontWeight: FontWeight.w600,
                        color: fgColor,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 2),
                ClipRRect(
                  borderRadius: BorderRadius.circular(99),
                  child: SizedBox(
                    height: 2.5,
                    child: LinearProgressIndicator(
                      value: hasLimit ? ratio : 0.0,
                      minHeight: 2.5,
                      backgroundColor: TelemetryColors.borderStrong,
                      color: barColor,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

Future<void> _showSessionContextSheet(
  BuildContext context, {
  required BridgeController ctrl,
  required SessionSummary? session,
  required SessionTokenUsage tokens,
}) {
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    builder: (_) => _SessionContextSheetBody(
      ctrl: ctrl,
      session: session,
      tokens: tokens,
    ),
  );
}

class _SessionContextSheetBody extends StatefulWidget {
  final BridgeController ctrl;
  final SessionSummary? session;
  final SessionTokenUsage tokens;

  const _SessionContextSheetBody({
    required this.ctrl,
    required this.session,
    required this.tokens,
  });

  @override
  State<_SessionContextSheetBody> createState() => _SessionContextSheetBodyState();
}

class _SessionContextSheetBodyState extends State<_SessionContextSheetBody> {
  bool _handoffBusy = false;
  String? _errorMessage;

  Future<void> _continueInNewChat(SessionSummary session) async {
    if (_handoffBusy) return;
    HapticFeedback.lightImpact();
    setState(() {
      _handoffBusy = true;
      _errorMessage = null;
    });
    final res = await widget.ctrl.handoffSession(
      targetPeerId: session.isRemotePeer ? session.hostId : '',
      sourceConversationId: session.id,
      targetWorkspace: session.workspaceHint,
      includeSummary: true,
      model: session.model,
      turbo: true,
    );
    if (!mounted) return;
    final targetId = (res?['targetConversationId'] ?? '').toString().trim();
    if (res != null && res['ok'] == true && targetId.isNotEmpty) {
      Navigator.of(context).pop();
      widget.ctrl.openSession(targetId);
      return;
    }
    setState(() {
      _handoffBusy = false;
      _errorMessage = (res?['error'] ??
              res?['message'] ??
              'Не удалось продолжить в новом чате. Проверьте связь с хостом.')
          .toString();
    });
  }

  @override
  Widget build(BuildContext context) {
    final tokens = widget.tokens;
    final session = widget.session;
    final ratio = tokens.contextFillRatio;
    final pct = (ratio * 100).round();
    final hasLimit = tokens.contextLimit > 0;
    final thresholdColor = _contextThresholdColor(ratio);
    final barColor = ratio >= 0.65 ? thresholdColor : TelemetryColors.accent;
    final overThreshold = ratio > 0.75;

    return Padding(
      padding: const EdgeInsets.fromLTRB(18, 12, 18, 20),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const SheetDragHandle(),
            const SizedBox(height: 12),
            Row(
              children: [
                Icon(Icons.data_usage_rounded, size: 20, color: barColor),
                const SizedBox(width: 8),
                const Expanded(
                  child: Text(
                    'Контекст сессии',
                    style: TextStyle(fontSize: 16.5, fontWeight: FontWeight.w700),
                  ),
                ),
                IconButton(
                  visualDensity: VisualDensity.compact,
                  onPressed: _handoffBusy ? null : () => Navigator.of(context).pop(),
                  icon: const Icon(Icons.close_rounded, size: 20),
                ),
              ],
            ),
            const SizedBox(height: 10),
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                Text(
                  hasLimit
                      ? '${_formatTokenCount(tokens.contextTokens)} / ${_formatTokenCount(tokens.contextLimit)}'
                      : _formatTokenCount(tokens.contextTokens),
                  style: const TextStyle(
                    fontFamily: 'monospace',
                    fontSize: 14,
                    fontWeight: FontWeight.w700,
                    color: TelemetryColors.textPrimary,
                  ),
                ),
                Text(
                  hasLimit ? '$pct%' : '—',
                  style: TextStyle(
                    fontFamily: 'monospace',
                    fontSize: 14,
                    fontWeight: FontWeight.w700,
                    color: ratio >= 0.65 ? thresholdColor : TelemetryColors.accentBright,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            ClipRRect(
              borderRadius: BorderRadius.circular(99),
              child: SizedBox(
                height: 8,
                child: LinearProgressIndicator(
                  value: hasLimit ? ratio : 0.0,
                  minHeight: 8,
                  backgroundColor: TelemetryColors.bgElevated,
                  color: barColor,
                ),
              ),
            ),
            if (overThreshold) ...[
              const SizedBox(height: 12),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                decoration: BoxDecoration(
                  color: TelemetryColors.danger.withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(
                    color: TelemetryColors.danger.withValues(alpha: 0.4),
                  ),
                ),
                child: const Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Icon(
                      Icons.warning_amber_rounded,
                      size: 18,
                      color: TelemetryColors.danger,
                    ),
                    SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        'Контекст заполнен более чем на 75% — рекомендуем сжать или продолжить в новом чате',
                        style: TextStyle(
                          fontSize: 12.5,
                          height: 1.3,
                          color: TelemetryColors.textPrimary,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ],
            const SizedBox(height: 14),
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: TelemetryColors.bgElevated,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: TelemetryColors.border),
              ),
              child: Column(
                children: [
                  _TokenBreakdownRow(
                    label: 'Контекст',
                    value: _formatTokenCount(tokens.contextTokens),
                  ),
                  const Divider(height: 14),
                  _TokenBreakdownRow(
                    label: 'Input',
                    value: _formatTokenCount(tokens.input),
                  ),
                  const Divider(height: 14),
                  _TokenBreakdownRow(
                    label: 'Output',
                    value: _formatTokenCount(tokens.output),
                  ),
                  const Divider(height: 14),
                  _TokenBreakdownRow(
                    label: 'Cache Read',
                    value: _formatTokenCount(tokens.cacheRead),
                  ),
                ],
              ),
            ),
            if (_errorMessage != null) ...[
              const SizedBox(height: 10),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
                decoration: BoxDecoration(
                  color: TelemetryColors.danger.withValues(alpha: 0.14),
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(
                    color: TelemetryColors.danger.withValues(alpha: 0.45),
                  ),
                ),
                child: Text(
                  _errorMessage!,
                  style: const TextStyle(fontSize: 12, color: TelemetryColors.danger),
                ),
              ),
            ],
            const SizedBox(height: 14),
            SizedBox(
              height: 46,
              child: OutlinedButton.icon(
                onPressed: _handoffBusy
                    ? null
                    : () {
                        HapticFeedback.lightImpact();
                        Navigator.of(context).pop();
                        widget.ctrl.sendPrompt('/compact');
                      },
                icon: const Icon(Icons.compress_rounded, size: 18),
                label: const Text('Сжать контекст (/compact)'),
              ),
            ),
            if (session != null) ...[
              const SizedBox(height: 8),
              SizedBox(
                height: 46,
                child: FilledButton.icon(
                  onPressed: _handoffBusy ? null : () => _continueInNewChat(session),
                  icon: _handoffBusy
                      ? const SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(
                            strokeWidth: 2,
                            color: Colors.white,
                          ),
                        )
                      : const Icon(Icons.auto_awesome_rounded, size: 18),
                  label: Text(
                    _handoffBusy
                        ? 'Создаём новый чат…'
                        : 'Продолжить в новом чате с саммари',
                  ),
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _TokenBreakdownRow extends StatelessWidget {
  final String label;
  final String value;

  const _TokenBreakdownRow({
    required this.label,
    required this.value,
  });

  @override
  Widget build(BuildContext context) {
    return Row(
      mainAxisAlignment: MainAxisAlignment.spaceBetween,
      children: [
        Text(
          label,
          style: const TextStyle(
            fontSize: 13,
            color: TelemetryColors.textSecondary,
          ),
        ),
        Text(
          value,
          style: const TextStyle(
            fontFamily: 'monospace',
            fontSize: 13,
            fontWeight: FontWeight.w700,
            color: TelemetryColors.textPrimary,
          ),
        ),
      ],
    );
  }
}
