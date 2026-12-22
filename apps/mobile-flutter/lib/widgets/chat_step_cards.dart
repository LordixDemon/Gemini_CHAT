import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../models/remote_models.dart';
import '../services/bridge_controller.dart';
import '../theme/telemetry_theme.dart';
import 'interactive_question_card.dart';
import 'markdown_view.dart';
import 'remote_image_view.dart';

class ChatTimelineEntry {
  final List<AgentStep> steps;
  final bool isPureToolGroup;

  ChatTimelineEntry(this.steps, {required this.isPureToolGroup});
}

List<ChatTimelineEntry> buildChatTimelineEntries(List<AgentStep> visibleSteps) {
  final out = <ChatTimelineEntry>[];
  for (final step in visibleSteps) {
    final isPureTool =
        step.role != 'user' &&
        step.content.trim().isEmpty &&
        step.media.isEmpty &&
        step.toolCalls.every((t) => t.artifactFileName == null && t.questionPrompt == null);
    if (isPureTool && out.isNotEmpty && out.last.isPureToolGroup) {
      out.last.steps.add(step);
    } else {
      out.add(ChatTimelineEntry([step], isPureToolGroup: isPureTool));
    }
  }
  return out;
}

class ChatEmptyHero extends StatelessWidget {
  final bool isNew;
  final bool isLoading;
  final String workspaceName;
  final bool hasMultipleWorkspaces;
  final VoidCallback onSwitchWorkspace;
  final VoidCallback? onRefresh;
  final String modelLabel;
  final String effortLabel;
  final bool turboEnabled;
  final VoidCallback? onToggleTurbo;
  final VoidCallback? onSelectModel;

  const ChatEmptyHero({
    super.key,
    required this.isNew,
    this.isLoading = false,
    required this.workspaceName,
    required this.hasMultipleWorkspaces,
    required this.onSwitchWorkspace,
    this.onRefresh,
    this.modelLabel = '',
    this.effortLabel = '',
    this.turboEnabled = true,
    this.onToggleTurbo,
    this.onSelectModel,
  });

  @override
  Widget build(BuildContext context) {
    final String heading;
    final String subtitle;
    if (isNew) {
      heading = turboEnabled ? 'Новый чат · Турбо' : 'Запустите новую задачу';
      subtitle = turboEnabled
          ? 'Команды и правки в новом чате выполняются автоматически без лишних подтверждений.'
          : 'Агент выполнит задачу локально на вашем Mac и пришлёт запрос подтверждения на телефон.';
    } else if (isLoading) {
      heading = 'Загрузка истории шагов…';
      subtitle = 'Синхронизируем историю и артефакты диалога с вашим Mac.';
    } else {
      heading = 'В этой сессии пока нет шагов';
      subtitle = 'Отправьте сообщение ниже или обновите историю сессии.';
    }

    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(28),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              width: 54,
              height: 54,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                gradient: LinearGradient(
                  colors: [
                    (isNew && turboEnabled ? TelemetryColors.live : TelemetryColors.accent)
                        .withValues(alpha: 0.25),
                    TelemetryColors.cyan.withValues(alpha: 0.12),
                  ],
                ),
                border: Border.all(
                  color: (isNew && turboEnabled ? TelemetryColors.live : TelemetryColors.accent)
                      .withValues(alpha: 0.35),
                ),
              ),
              child: !isNew && isLoading
                  ? Padding(
                      padding: const EdgeInsets.all(14),
                      child: CircularProgressIndicator(
                        strokeWidth: 2.2,
                        value: isFlutterTestRuntime ? 0.65 : null,
                        color: TelemetryColors.accentBright,
                      ),
                    )
                  : Icon(
                      isNew && turboEnabled ? Icons.bolt_rounded : Icons.auto_awesome_rounded,
                      color: isNew && turboEnabled
                          ? TelemetryColors.live
                          : TelemetryColors.accentBright,
                      size: 26,
                    ),
            ),
            const SizedBox(height: 16),
            Text(
              heading,
              style: const TextStyle(
                fontSize: 16,
                fontWeight: FontWeight.w700,
                letterSpacing: -0.3,
              ),
            ),
            const SizedBox(height: 6),
            Text(
              subtitle,
              textAlign: TextAlign.center,
              style: const TextStyle(
                fontSize: 13,
                color: TelemetryColors.textSecondary,
                height: 1.45,
              ),
            ),
            if (!isNew && !isLoading && onRefresh != null) ...[
              const SizedBox(height: 14),
              OutlinedButton.icon(
                onPressed: onRefresh,
                icon: const Icon(Icons.refresh_rounded, size: 17),
                label: const Text('Обновить'),
              ),
            ],
            if (isNew) ...[
              const SizedBox(height: 14),
              Wrap(
                alignment: WrapAlignment.center,
                spacing: 8,
                runSpacing: 8,
                children: [
                  if (onToggleTurbo != null)
                    InkWell(
                      borderRadius: BorderRadius.circular(10),
                      onTap: onToggleTurbo,
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 6),
                        decoration: BoxDecoration(
                          color: turboEnabled
                              ? TelemetryColors.live.withValues(alpha: 0.14)
                              : TelemetryColors.bgPanel,
                          borderRadius: BorderRadius.circular(10),
                          border: Border.all(
                            color: turboEnabled
                                ? TelemetryColors.live.withValues(alpha: 0.55)
                                : TelemetryColors.borderStrong,
                          ),
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Icon(
                              Icons.bolt_rounded,
                              size: 15,
                              color: turboEnabled
                                  ? TelemetryColors.live
                                  : TelemetryColors.textSecondary,
                            ),
                            const SizedBox(width: 4),
                            Text(
                              turboEnabled ? 'Турбо: ВКЛ' : 'Турбо: ВЫКЛ',
                              style: TextStyle(
                                fontSize: 12.5,
                                fontWeight: FontWeight.w700,
                                color: turboEnabled
                                    ? TelemetryColors.live
                                    : TelemetryColors.textSecondary,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  if (onSelectModel != null) ...[
                    InkWell(
                      borderRadius: BorderRadius.circular(10),
                      onTap: onSelectModel,
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 6),
                        decoration: BoxDecoration(
                          color: TelemetryColors.bgPanel,
                          borderRadius: BorderRadius.circular(10),
                          border: Border.all(color: TelemetryColors.borderStrong),
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            const Icon(
                              Icons.auto_awesome_outlined,
                              size: 14,
                              color: TelemetryColors.accentBright,
                            ),
                            const SizedBox(width: 5),
                            Text(
                              'Модель: ${modelLabel.isNotEmpty ? modelLabel : 'Авто'}',
                              style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600),
                            ),
                            const SizedBox(width: 2),
                            const Icon(
                              Icons.unfold_more_rounded,
                              size: 14,
                              color: TelemetryColors.textDim,
                            ),
                          ],
                        ),
                      ),
                    ),
                    InkWell(
                      borderRadius: BorderRadius.circular(10),
                      onTap: onSelectModel,
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 6),
                        decoration: BoxDecoration(
                          color: TelemetryColors.bgPanel,
                          borderRadius: BorderRadius.circular(10),
                          border: Border.all(color: TelemetryColors.borderStrong),
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            const Icon(
                              Icons.psychology_outlined,
                              size: 14.5,
                              color: TelemetryColors.cyan,
                            ),
                            const SizedBox(width: 5),
                            Text(
                              'Мышление: ${effortLabel.isNotEmpty ? effortLabel : 'Авто'}',
                              style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600),
                            ),
                            const SizedBox(width: 2),
                            const Icon(
                              Icons.unfold_more_rounded,
                              size: 14,
                              color: TelemetryColors.textDim,
                            ),
                          ],
                        ),
                      ),
                    ),
                  ],
                  if (workspaceName != 'Проект')
                    InkWell(
                      borderRadius: BorderRadius.circular(10),
                      onTap: hasMultipleWorkspaces ? onSwitchWorkspace : null,
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 6),
                        decoration: BoxDecoration(
                          color: TelemetryColors.bgPanel,
                          borderRadius: BorderRadius.circular(10),
                          border: Border.all(color: TelemetryColors.borderStrong),
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            const Icon(
                              Icons.folder_outlined,
                              size: 15,
                              color: TelemetryColors.cyan,
                            ),
                            const SizedBox(width: 6),
                            Text(
                              'Проект: $workspaceName',
                              style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600),
                            ),
                            if (hasMultipleWorkspaces) ...[
                              const SizedBox(width: 4),
                              const Icon(
                                Icons.unfold_more_rounded,
                                size: 14,
                                color: TelemetryColors.textDim,
                              ),
                            ],
                          ],
                        ),
                      ),
                    ),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class ChatStepCard extends StatefulWidget {
  final ChatTimelineEntry entry;
  final BridgeController controller;
  final void Function(String fileName) onOpenArtifact;
  final void Function(String text)? onCopyToComposer;
  final void Function(String target, String label)? onTapLink;
  final double fontScale;

  const ChatStepCard({
    super.key,
    required this.entry,
    required this.controller,
    required this.onOpenArtifact,
    this.onCopyToComposer,
    this.onTapLink,
    this.fontScale = 1.0,
  });

  @override
  State<ChatStepCard> createState() => _ChatStepCardState();
}

class _ChatStepCardState extends State<ChatStepCard> {
  static const int _toolCollapseThreshold = 4;
  static const int _collapsedTailTools = 2;

  bool _thinkingOpen = false;
  bool _toolsExpanded = false;

  void _copyText(String text, String snackLabel) {
    Clipboard.setData(ClipboardData(text: text));
    HapticFeedback.selectionClick();
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      SnackBar(
        content: Text(snackLabel),
        duration: const Duration(milliseconds: 1100),
        behavior: SnackBarBehavior.floating,
      ),
    );
  }

  IconData _iconForTool(String name) {
    final n = name.toLowerCase();
    if (n.contains('command')) return Icons.terminal_rounded;
    if (n.contains('read') || n.contains('view')) return Icons.visibility_outlined;
    if (n.contains('edit') || n.contains('write')) return Icons.code_rounded;
    if (n.contains('search') || n.contains('grep')) return Icons.manage_search_rounded;
    return Icons.build_circle_outlined;
  }

  @override
  Widget build(BuildContext context) {
    final steps = widget.entry.steps;
    final step = steps.first;

    if (step.role == 'user') {
      final isOptimistic = step.isOptimistic;
      final isSending = isOptimistic && step.status == 'SENDING';
      final isQueued = isOptimistic && step.status == 'QUEUED';
      final isSent = isOptimistic && step.status == 'SENT';
      final isFailed = isOptimistic && step.status == 'FAILED';
      final seenUserImgPaths = <String>{};
      final userImages = <RemoteImageItem>[
        for (final m in step.media)
          if (m.preferredRef.isNotEmpty && seenUserImgPaths.add(m.preferredRef))
            RemoteImageItem(path: m.preferredRef, caption: m.fileName),
        for (final item in extractUploadedImageItems(step.content))
          if (seenUserImgPaths.add(item.path)) item,
      ];
      return Align(
        alignment: Alignment.centerRight,
        child: Container(
          constraints: BoxConstraints(maxWidth: MediaQuery.of(context).size.width * 0.82),
          padding: const EdgeInsets.fromLTRB(14, 10, 14, 8),
          decoration: BoxDecoration(
            gradient: const LinearGradient(
              begin: Alignment.topLeft,
              end: Alignment.bottomRight,
              colors: [Color(0xFF283054), Color(0xFF1E2440)],
            ),
            borderRadius: const BorderRadius.only(
              topLeft: Radius.circular(18),
              topRight: Radius.circular(18),
              bottomLeft: Radius.circular(18),
              bottomRight: Radius.circular(4),
            ),
            border: Border.all(
              color: isFailed
                  ? TelemetryColors.danger.withValues(alpha: 0.55)
                  : TelemetryColors.accent.withValues(alpha: 0.35),
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            mainAxisSize: MainAxisSize.min,
            children: [
              if (userImages.isNotEmpty) ...[
                for (var idx = 0; idx < userImages.length; idx++) ...[
                  if (idx > 0) const SizedBox(height: 6),
                  RemoteImageThumbnail(
                    controller: widget.controller,
                    path: userImages[idx].path,
                    caption: userImages[idx].caption,
                    gallery: userImages,
                    maxHeight: 180,
                  ),
                ],
                if (step.content.trim().isNotEmpty) const SizedBox(height: 8),
              ],
              SelectableText(
                step.content,
                style: TextStyle(
                  fontSize: 14.5 * widget.fontScale,
                  height: 1.42,
                  color: TelemetryColors.textPrimary,
                ),
              ),
              const SizedBox(height: 5),
              Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  if (isSending) ...[
                    const Text(
                      'Отправка…',
                      style: TextStyle(fontSize: 10.5, color: TelemetryColors.textDim),
                    ),
                    const SizedBox(width: 8),
                  ] else if (isQueued) ...[
                    const Text(
                      'В очереди окна…',
                      style: TextStyle(fontSize: 10.5, color: TelemetryColors.warn),
                    ),
                    const SizedBox(width: 8),
                  ] else if (isSent) ...[
                    const Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(Icons.done_all_rounded, size: 12, color: TelemetryColors.live),
                        SizedBox(width: 3),
                        Text(
                          'Доставлено',
                          style: TextStyle(fontSize: 10.5, color: TelemetryColors.live),
                        ),
                      ],
                    ),
                    const SizedBox(width: 8),
                  ] else if (isFailed) ...[
                    InkWell(
                      borderRadius: BorderRadius.circular(6),
                      onTap: () => widget.controller.retryFailedPrompt(step.seq),
                      child: const Padding(
                        padding: EdgeInsets.symmetric(horizontal: 4, vertical: 2),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Icon(Icons.refresh_rounded, size: 12, color: TelemetryColors.danger),
                            SizedBox(width: 4),
                            Text(
                              'Не отправлено · Повторить',
                              style: TextStyle(
                                fontSize: 11,
                                fontWeight: FontWeight.w600,
                                color: TelemetryColors.danger,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                  ],
                  InkWell(
                    borderRadius: BorderRadius.circular(6),
                    onTap: () => _copyText(step.content, 'Сообщение скопировано'),
                    child: const Padding(
                      padding: EdgeInsets.all(3),
                      child: Icon(Icons.copy_rounded, size: 13, color: TelemetryColors.textDim),
                    ),
                  ),
                  if (widget.onCopyToComposer != null) ...[
                    const SizedBox(width: 4),
                    InkWell(
                      borderRadius: BorderRadius.circular(6),
                      onTap: () {
                        HapticFeedback.selectionClick();
                        widget.onCopyToComposer!(step.content);
                      },
                      child: const Padding(
                        padding: EdgeInsets.all(3),
                        child: Icon(Icons.replay_rounded, size: 13.5, color: TelemetryColors.textDim),
                      ),
                    ),
                  ],
                ],
              ),
            ],
          ),
        ),
      );
    }

    final thinkingBlocks = <String>[];
    final regularTools = <ToolCallInfo>[];
    final artifactTools = <String, ToolCallInfo>{};
    final questionTools = <ToolCallInfo>[];
    final assistantMedia = <RemoteImageItem>[];
    final seenMediaPaths = <String>{};
    for (final s in steps) {
      if (s.thinking.trim().isNotEmpty) {
        thinkingBlocks.add(s.thinking.trim());
      }
      for (final m in s.media) {
        final ref = m.preferredRef;
        if (ref.isEmpty || !seenMediaPaths.add(ref)) continue;
        assistantMedia.add(RemoteImageItem(path: ref, caption: m.fileName));
      }
      for (final tc in s.toolCalls) {
        if (tc.artifactFileName != null) {
          artifactTools[tc.artifactFileName!] = tc;
        } else if (tc.questionPrompt != null) {
          questionTools.add(tc);
        } else {
          regularTools.add(tc);
        }
      }
    }
    final combinedThinking = thinkingBlocks.join('\n\n───\n\n');
    final finalContent = steps.last.content;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (combinedThinking.isNotEmpty) ...[
          InkWell(
            borderRadius: BorderRadius.circular(8),
            onTap: () => setState(() => _thinkingOpen = !_thinkingOpen),
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 2),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const Icon(Icons.psychology_outlined, size: 14, color: TelemetryColors.textDim),
                  const SizedBox(width: 5),
                  const Text(
                    'Размышление',
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w500,
                      color: TelemetryColors.textDim,
                    ),
                  ),
                  if (thinkingBlocks.length > 1) ...[
                    const SizedBox(width: 4),
                    Text(
                      '· ${thinkingBlocks.length}',
                      style: const TextStyle(fontSize: 11, color: TelemetryColors.textDim),
                    ),
                  ],
                  const SizedBox(width: 3),
                  Icon(
                    _thinkingOpen
                        ? Icons.keyboard_arrow_up_rounded
                        : Icons.keyboard_arrow_down_rounded,
                    size: 15,
                    color: TelemetryColors.textDim,
                  ),
                ],
              ),
            ),
          ),
          if (_thinkingOpen)
            Container(
              width: double.infinity,
              margin: const EdgeInsets.only(top: 3, bottom: 6),
              padding: const EdgeInsets.fromLTRB(11, 7, 10, 7),
              decoration: BoxDecoration(
                color: TelemetryColors.bgPanel.withValues(alpha: 0.65),
                borderRadius: const BorderRadius.only(
                  topRight: Radius.circular(10),
                  bottomRight: Radius.circular(10),
                ),
                border: const Border(
                  left: BorderSide(color: TelemetryColors.borderStrong, width: 2),
                ),
              ),
              child: SelectableText(
                combinedThinking,
                style: const TextStyle(
                  fontSize: 12,
                  height: 1.44,
                  color: TelemetryColors.textSecondary,
                ),
              ),
            ),
        ],
        if (regularTools.isNotEmpty) ...[
          Builder(
            builder: (context) {
              final canCollapse = regularTools.length > _toolCollapseThreshold;
              final visibleTools = (canCollapse && !_toolsExpanded)
                  ? regularTools.sublist(regularTools.length - _collapsedTailTools)
                  : regularTools;
              return Container(
                margin: const EdgeInsets.only(top: 2, bottom: 4),
                decoration: BoxDecoration(
                  color: TelemetryColors.bgPanel,
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: TelemetryColors.border),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    if (canCollapse) ...[
                      InkWell(
                        borderRadius: const BorderRadius.vertical(top: Radius.circular(9)),
                        onTap: () {
                          HapticFeedback.selectionClick();
                          setState(() => _toolsExpanded = !_toolsExpanded);
                        },
                        child: Padding(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                          child: Row(
                            children: [
                              const Icon(
                                Icons.layers_outlined,
                                size: 13.5,
                                color: TelemetryColors.accentBright,
                              ),
                              const SizedBox(width: 7),
                              Expanded(
                                child: Text(
                                  _toolsExpanded
                                      ? 'Выполнено ${regularTools.length} шагов · свернуть'
                                      : 'Выполнено ${regularTools.length} шагов · показать все',
                                  style: const TextStyle(
                                    fontSize: 11.5,
                                    fontWeight: FontWeight.w600,
                                    color: TelemetryColors.accentBright,
                                  ),
                                ),
                              ),
                              Icon(
                                _toolsExpanded
                                    ? Icons.expand_less_rounded
                                    : Icons.expand_more_rounded,
                                size: 16,
                                color: TelemetryColors.accentBright,
                              ),
                            ],
                          ),
                        ),
                      ),
                      const Divider(height: 1, color: TelemetryColors.border),
                    ],
                    for (var i = 0; i < visibleTools.length; i++) ...[
                      if (i > 0) const Divider(height: 1, color: TelemetryColors.border),
                      Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                        child: Row(
                          children: [
                            Icon(
                              _iconForTool(visibleTools[i].name),
                              size: 13.5,
                              color: TelemetryColors.cyan,
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                visibleTools[i].summary,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(
                                  fontFamily: 'monospace',
                                  fontSize: 11.5,
                                  color: TelemetryColors.textSecondary,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ],
                ),
              );
            },
          ),
        ],
        for (final artTc in artifactTools.values)
          Padding(
            padding: const EdgeInsets.only(top: 2, bottom: 6),
            child: InlineArtifactPlanCard(
              toolCall: artTc,
              controller: widget.controller,
              onOpenFullScreen: () => widget.onOpenArtifact(artTc.artifactFileName!),
              fontScale: widget.fontScale,
              onTapLink: widget.onTapLink,
            ),
          ),
        if (assistantMedia.isNotEmpty) ...[
          const SizedBox(height: 4),
          for (var idx = 0; idx < assistantMedia.length; idx++) ...[
            if (idx > 0) const SizedBox(height: 8),
            RemoteImageThumbnail(
              controller: widget.controller,
              path: assistantMedia[idx].path,
              caption: assistantMedia[idx].caption,
              gallery: assistantMedia,
              maxHeight: 240,
            ),
          ],
          const SizedBox(height: 4),
        ],
        if (finalContent.isNotEmpty) ...[
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: MarkdownBodyView(
              data: finalContent,
              fontSize: 14.5 * widget.fontScale,
              onTapLink: widget.onTapLink,
              imageBuilder: (_, target, alt) => RemoteImageThumbnail(
                controller: widget.controller,
                path: normalizeMarkdownImageTarget(target),
                caption: alt,
              ),
            ),
          ),
          const SizedBox(height: 4),
          Row(
            children: [
              InkWell(
                borderRadius: BorderRadius.circular(7),
                onTap: () => _copyText(finalContent, 'Ответ скопирован'),
                child: const Padding(
                  padding: EdgeInsets.symmetric(horizontal: 6, vertical: 4),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(Icons.copy_rounded, size: 13, color: TelemetryColors.textDim),
                      SizedBox(width: 4),
                      Text(
                        'Копировать',
                        style: TextStyle(fontSize: 11, color: TelemetryColors.textDim),
                      ),
                    ],
                  ),
                ),
              ),
              if (widget.onCopyToComposer != null) ...[
                const SizedBox(width: 6),
                InkWell(
                  borderRadius: BorderRadius.circular(7),
                  onTap: () {
                    HapticFeedback.selectionClick();
                    final snippet = finalContent.length > 280
                        ? '${finalContent.substring(0, 280).trim()}…'
                        : finalContent.trim();
                    widget.onCopyToComposer!('> $snippet\n\n');
                  },
                  child: const Padding(
                    padding: EdgeInsets.symmetric(horizontal: 6, vertical: 4),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(
                          Icons.format_quote_rounded,
                          size: 14,
                          color: TelemetryColors.textDim,
                        ),
                        SizedBox(width: 3),
                        Text(
                          'Цитировать',
                          style: TextStyle(fontSize: 11, color: TelemetryColors.textDim),
                        ),
                      ],
                    ),
                  ),
                ),
              ],
            ],
          ),
        ],
        for (final qTc in questionTools)
          if (qTc.questionPrompt!.answered ||
              !widget.controller.pendingQuestions.any(
                (q) => q.conversationId == widget.controller.activeConversationId,
              ))
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: InteractiveQuestionCard(
                prompt: qTc.questionPrompt!,
                locallySubmitted: widget.controller.isQuestionStepSubmitted(steps.last.seq),
                waitingOnDesktop: !qTc.questionPrompt!.answered,
                fontScale: widget.fontScale,
                onSubmit: (responses) => widget.controller.submitQuestionAnswers(
                  stepSeq: steps.last.seq,
                  responses: responses,
                ),
              ),
            ),
      ],
    );
  }
}

class InlineArtifactPlanCard extends StatefulWidget {
  final ToolCallInfo toolCall;
  final BridgeController controller;
  final VoidCallback onOpenFullScreen;
  final double fontScale;
  final void Function(String target, String label)? onTapLink;

  const InlineArtifactPlanCard({
    super.key,
    required this.toolCall,
    required this.controller,
    required this.onOpenFullScreen,
    this.fontScale = 1.0,
    this.onTapLink,
  });

  @override
  State<InlineArtifactPlanCard> createState() => _InlineArtifactPlanCardState();
}

class _InlineArtifactPlanCardState extends State<InlineArtifactPlanCard> {
  bool _expanded = false;
  bool _loading = false;
  String? _markdown;

  Future<void> _toggleInline() async {
    if (_expanded) {
      setState(() => _expanded = false);
      return;
    }
    setState(() {
      _expanded = true;
      if (_markdown == null) _loading = true;
    });
    if (_markdown == null) {
      final fetched = await widget.controller.fetchArtifactMarkdown(
        widget.toolCall.artifactFileName!,
      );
      if (!mounted) return;
      setState(() {
        _loading = false;
        _markdown = fetched ?? 'Не удалось загрузить содержимое документа.';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final fileName = widget.toolCall.artifactFileName ?? 'plan.md';
    final summary = widget.toolCall.artifactSummary;

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: TelemetryColors.bgElevated,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: TelemetryColors.accent.withValues(alpha: 0.35)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 30,
                height: 30,
                decoration: BoxDecoration(
                  color: TelemetryColors.accent.withValues(alpha: 0.16),
                  borderRadius: BorderRadius.circular(8),
                ),
                child: const Icon(
                  Icons.article_outlined,
                  size: 16,
                  color: TelemetryColors.accentBright,
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      fileName,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w700,
                        color: TelemetryColors.textPrimary,
                      ),
                    ),
                    const Text(
                      'Документ / план сессии',
                      style: TextStyle(fontSize: 11, color: TelemetryColors.textDim),
                    ),
                  ],
                ),
              ),
            ],
          ),
          if (summary != null && summary.isNotEmpty && !_expanded) ...[
            const SizedBox(height: 8),
            Text(
              summary,
              maxLines: 3,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(
                fontSize: 12.5,
                color: TelemetryColors.textSecondary,
                height: 1.4,
              ),
            ),
          ],
          const SizedBox(height: 8),
          Wrap(
            spacing: 8,
            runSpacing: 4,
            children: [
              TextButton.icon(
                style: TextButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                  minimumSize: Size.zero,
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                onPressed: _toggleInline,
                icon: Icon(
                  _expanded ? Icons.expand_less_rounded : Icons.expand_more_rounded,
                  size: 16,
                ),
                label: Text(
                  _expanded ? 'Свернуть план' : 'Развернуть полный план',
                  style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600),
                ),
              ),
              TextButton.icon(
                style: TextButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                  minimumSize: Size.zero,
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  foregroundColor: TelemetryColors.textSecondary,
                ),
                onPressed: widget.onOpenFullScreen,
                icon: const Icon(Icons.open_in_full_rounded, size: 14),
                label: const Text(
                  'Весь экран',
                  style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600),
                ),
              ),
            ],
          ),
          if (_expanded) ...[
            const Divider(height: 18, color: TelemetryColors.border),
            if (_loading)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 14),
                child: Center(
                  child: SizedBox(
                    width: 20,
                    height: 20,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                ),
              )
            else if (_markdown != null)
              MarkdownBodyView(
                data: _markdown!,
                fontSize: 13.5,
                onTapLink: widget.onTapLink,
                imageBuilder: (_, target, alt) => RemoteImageThumbnail(
                  controller: widget.controller,
                  path: normalizeMarkdownImageTarget(target),
                  caption: alt,
                ),
              ),
          ],
        ],
      ),
    );
  }
}
