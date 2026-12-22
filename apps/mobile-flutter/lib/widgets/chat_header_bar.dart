import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../models/remote_models.dart';
import '../services/bridge_controller.dart';
import '../theme/telemetry_theme.dart';
import 'model_picker_sheet.dart';
import 'navigation_sheets.dart';
import 'queue_and_mode_sheets.dart';
import 'sheet_chrome.dart';
import 'subagents_sheet.dart';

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
                  CompactHeaderChip(
                    icon: Icons.data_usage_rounded,
                    iconColor: tokens.contextFillRatio > 0.65
                        ? TelemetryColors.warn
                        : TelemetryColors.textSecondary,
                    label: '${(tokens.contextTokens / 1000).toStringAsFixed(0)}k tok',
                    fontFamily: 'monospace',
                    fillColor: tokens.contextFillRatio > 0.65
                        ? TelemetryColors.warn.withValues(alpha: 0.14)
                        : null,
                    borderColor: tokens.contextFillRatio > 0.65
                        ? TelemetryColors.warn.withValues(alpha: 0.45)
                        : null,
                    tooltip:
                        'Контекст: ${(tokens.contextTokens / 1000).round()}k / 1M · Отправлено ${tokens.input}, ответ ${tokens.output}. Нажмите для /compact',
                    onTap: () {
                      HapticFeedback.selectionClick();
                      onInsertIntoComposer('/compact');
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
