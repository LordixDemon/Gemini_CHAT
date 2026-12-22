import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../models/remote_models.dart';
import '../services/bridge_controller.dart';
import '../theme/telemetry_theme.dart';

typedef SlashCommandDef = ({String cmd, String desc});

const List<SlashCommandDef> defaultSlashCommands = [
  (cmd: '/plan', desc: 'Пошаговый план перед реализацией'),
  (cmd: '/boost', desc: 'Глубокий анализ и несколько перспектив'),
  (cmd: '/compact', desc: 'Сжать историю контекста'),
  (cmd: '/goal', desc: 'Долгая автономная задача до результата'),
  (cmd: '/schedule', desc: 'Настроить периодический запуск'),
  (cmd: '/grill-me', desc: 'Интервью по архитектурным решениям'),
  (cmd: '/learn', desc: 'Сохранить правило/паттерн на будущее'),
  (cmd: '/teamwork', desc: 'Команда автономных агентов'),
];

class ChatComposer extends StatelessWidget {
  final BridgeController controller;
  final TextEditingController promptController;
  final String? activeMentionToken;
  final bool slashMenuOpen;
  final bool isWorking;
  final bool canSend;
  final VoidCallback onToggleSlashMenu;
  final void Function(String cmd) onApplySlashCommand;
  final void Function(WorkspaceFileEntry entry) onApplyMention;
  final VoidCallback onPickAttachment;
  final VoidCallback onSend;
  final VoidCallback onStop;

  const ChatComposer({
    super.key,
    required this.controller,
    required this.promptController,
    required this.activeMentionToken,
    required this.slashMenuOpen,
    required this.isWorking,
    required this.canSend,
    required this.onToggleSlashMenu,
    required this.onApplySlashCommand,
    required this.onApplyMention,
    required this.onPickAttachment,
    required this.onSend,
    required this.onStop,
  });

  static String _formatBytes(int bytes) {
    if (bytes < 1024) return '$bytes Б';
    if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} КБ';
    return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} МБ';
  }

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.fromLTRB(12, 5, 12, 8),
      decoration: const BoxDecoration(
        color: TelemetryColors.bgCanvas,
        border: Border(top: BorderSide(color: TelemetryColors.border)),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (activeMentionToken != null &&
              (controller.mentionSuggestions.isNotEmpty || controller.searchingMentions))
            _MentionSuggestionsPanel(
              searching: controller.searchingMentions,
              suggestions: controller.mentionSuggestions,
              onSelect: onApplyMention,
            ),
          if (slashMenuOpen)
            _SlashCommandsPanel(onSelect: onApplySlashCommand),
          if (controller.pendingAttachments.isNotEmpty)
            _PendingAttachmentsBar(
              attachments: controller.pendingAttachments,
              onRemove: controller.removeAttachment,
              formatBytes: _formatBytes,
            ),
          Container(
            padding: const EdgeInsets.fromLTRB(5, 5, 5, 5),
            decoration: BoxDecoration(
              color: TelemetryColors.bgPanel,
              borderRadius: BorderRadius.circular(24),
              border: Border.all(
                color: canSend
                    ? TelemetryColors.accent.withValues(alpha: 0.55)
                    : TelemetryColors.borderStrong,
              ),
            ),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: [
                SizedBox(
                  width: 34,
                  height: 34,
                  child: IconButton(
                    padding: EdgeInsets.zero,
                    tooltip: 'Прикрепить фото или файл',
                    onPressed: onPickAttachment,
                    icon: const Icon(
                      Icons.add_circle_outline_rounded,
                      size: 21,
                      color: TelemetryColors.textSecondary,
                    ),
                  ),
                ),
                SizedBox(
                  width: 30,
                  height: 34,
                  child: IconButton(
                    padding: EdgeInsets.zero,
                    tooltip: 'Slash-команды',
                    onPressed: () {
                      HapticFeedback.selectionClick();
                      onToggleSlashMenu();
                    },
                    icon: Text(
                      '/',
                      style: TextStyle(
                        fontFamily: 'monospace',
                        fontSize: 16,
                        fontWeight: FontWeight.w800,
                        color: slashMenuOpen
                            ? TelemetryColors.accentBright
                            : TelemetryColors.textSecondary,
                      ),
                    ),
                  ),
                ),
                const SizedBox(width: 4),
                Expanded(
                  child: TextField(
                    controller: promptController,
                    minLines: 1,
                    maxLines: 5,
                    textInputAction: TextInputAction.newline,
                    style: const TextStyle(fontSize: 14.5, height: 1.36),
                    decoration: InputDecoration(
                      hintText: isWorking
                          ? 'Добавить сообщение в очередь…'
                          : 'Сообщение для Antigravity…',
                      filled: false,
                      isDense: true,
                      contentPadding: const EdgeInsets.symmetric(vertical: 7),
                      border: InputBorder.none,
                      enabledBorder: InputBorder.none,
                      focusedBorder: InputBorder.none,
                    ),
                  ),
                ),
                const SizedBox(width: 6),
                if (isWorking && !canSend)
                  Material(
                    color: TelemetryColors.danger,
                    borderRadius: BorderRadius.circular(99),
                    child: InkWell(
                      borderRadius: BorderRadius.circular(99),
                      onTap: onStop,
                      child: const SizedBox(
                        height: 34,
                        child: Padding(
                          padding: EdgeInsets.symmetric(horizontal: 12),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(Icons.stop_rounded, size: 17, color: Colors.white),
                              SizedBox(width: 3),
                              Text(
                                'Стоп',
                                style: TextStyle(
                                  fontSize: 12.5,
                                  fontWeight: FontWeight.w700,
                                  color: Colors.white,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                  )
                else ...[
                  if (isWorking) ...[
                    Container(
                      width: 34,
                      height: 34,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: TelemetryColors.danger.withValues(alpha: 0.16),
                        border: Border.all(
                          color: TelemetryColors.danger.withValues(alpha: 0.55),
                        ),
                      ),
                      child: IconButton(
                        padding: EdgeInsets.zero,
                        tooltip: 'Остановить агента',
                        onPressed: onStop,
                        icon: const Icon(
                          Icons.stop_rounded,
                          size: 18,
                          color: TelemetryColors.danger,
                        ),
                      ),
                    ),
                    const SizedBox(width: 6),
                  ],
                  AnimatedContainer(
                    duration: const Duration(milliseconds: 160),
                    width: 34,
                    height: 34,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: canSend ? TelemetryColors.accent : TelemetryColors.bgElevated,
                    ),
                    child: IconButton(
                      padding: EdgeInsets.zero,
                      tooltip: isWorking ? 'Отправить в очередь' : 'Отправить',
                      onPressed: canSend ? onSend : null,
                      icon: Icon(
                        Icons.arrow_upward_rounded,
                        size: 19,
                        color: canSend ? Colors.white : TelemetryColors.textDim,
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _MentionSuggestionsPanel extends StatelessWidget {
  final bool searching;
  final List<WorkspaceFileEntry> suggestions;
  final void Function(WorkspaceFileEntry) onSelect;

  const _MentionSuggestionsPanel({
    required this.searching,
    required this.suggestions,
    required this.onSelect,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      constraints: const BoxConstraints(maxHeight: 168),
      margin: const EdgeInsets.only(bottom: 6),
      decoration: BoxDecoration(
        color: TelemetryColors.bgPanel,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: TelemetryColors.borderStrong),
      ),
      child: searching && suggestions.isEmpty
          ? const Padding(
              padding: EdgeInsets.all(10),
              child: Row(
                children: [
                  SizedBox(
                    width: 13,
                    height: 13,
                    child: CircularProgressIndicator(strokeWidth: 1.8),
                  ),
                  SizedBox(width: 8),
                  Text(
                    'Поиск файлов в проекте…',
                    style: TextStyle(fontSize: 12, color: TelemetryColors.textSecondary),
                  ),
                ],
              ),
            )
          : ListView.separated(
              shrinkWrap: true,
              padding: const EdgeInsets.symmetric(vertical: 4),
              itemCount: suggestions.length,
              separatorBuilder: (_, _) =>
                  const Divider(height: 1, color: TelemetryColors.border),
              itemBuilder: (_, idx) {
                final item = suggestions[idx];
                return InkWell(
                  onTap: () => onSelect(item),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                    child: Row(
                      children: [
                        Icon(
                          item.isDir
                              ? Icons.folder_outlined
                              : Icons.insert_drive_file_outlined,
                          size: 14,
                          color: item.isDir
                              ? TelemetryColors.cyan
                              : TelemetryColors.accentBright,
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            item.path,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
                          ),
                        ),
                      ],
                    ),
                  ),
                );
              },
            ),
    );
  }
}

class _SlashCommandsPanel extends StatelessWidget {
  final void Function(String cmd) onSelect;

  const _SlashCommandsPanel({required this.onSelect});

  @override
  Widget build(BuildContext context) {
    return Container(
      constraints: const BoxConstraints(maxHeight: 196),
      margin: const EdgeInsets.only(bottom: 6),
      decoration: BoxDecoration(
        color: TelemetryColors.bgPanel,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: TelemetryColors.borderStrong),
      ),
      child: ListView(
        shrinkWrap: true,
        padding: const EdgeInsets.symmetric(vertical: 4),
        children: [
          for (final sc in defaultSlashCommands)
            InkWell(
              onTap: () => onSelect(sc.cmd),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                child: Row(
                  children: [
                    Text(
                      sc.cmd,
                      style: const TextStyle(
                        fontFamily: 'monospace',
                        fontSize: 12.5,
                        fontWeight: FontWeight.w700,
                        color: TelemetryColors.accentBright,
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Text(
                        sc.desc,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontSize: 12,
                          color: TelemetryColors.textSecondary,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _PendingAttachmentsBar extends StatelessWidget {
  final List<PendingAttachment> attachments;
  final void Function(String id) onRemove;
  final String Function(int bytes) formatBytes;

  const _PendingAttachmentsBar({
    required this.attachments,
    required this.onRemove,
    required this.formatBytes,
  });

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: SizedBox(
        height: 50,
        child: ListView.separated(
          scrollDirection: Axis.horizontal,
          itemCount: attachments.length,
          separatorBuilder: (_, _) => const SizedBox(width: 8),
          itemBuilder: (_, idx) {
            final att = attachments[idx];
            return Container(
              padding: const EdgeInsets.fromLTRB(6, 5, 6, 5),
              decoration: BoxDecoration(
                color: TelemetryColors.bgElevated,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: TelemetryColors.borderStrong),
              ),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  ClipRRect(
                    borderRadius: BorderRadius.circular(8),
                    child: att.isImage && att.previewBytes != null
                        ? Image.memory(
                            att.previewBytes!,
                            width: 36,
                            height: 36,
                            fit: BoxFit.cover,
                            errorBuilder: (_, _, _) => _AttachmentFallbackThumb(isImage: true),
                          )
                        : _AttachmentFallbackThumb(isImage: att.isImage),
                  ),
                  const SizedBox(width: 8),
                  ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 130),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: [
                        Text(
                          att.fileName,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600),
                        ),
                        const SizedBox(height: 2),
                        Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            if (att.uploading) ...[
                              const SizedBox(
                                width: 10,
                                height: 10,
                                child: CircularProgressIndicator(
                                  strokeWidth: 1.6,
                                  color: TelemetryColors.accentBright,
                                ),
                              ),
                              const SizedBox(width: 4),
                              const Text(
                                'Загрузка…',
                                style: TextStyle(fontSize: 10.5, color: TelemetryColors.textDim),
                              ),
                            ] else ...[
                              const Icon(
                                Icons.check_circle_rounded,
                                size: 11,
                                color: TelemetryColors.live,
                              ),
                              const SizedBox(width: 3),
                              Text(
                                formatBytes(att.sizeBytes),
                                style: const TextStyle(
                                  fontSize: 10.5,
                                  color: TelemetryColors.textSecondary,
                                ),
                              ),
                            ],
                          ],
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 4),
                  InkWell(
                    borderRadius: BorderRadius.circular(99),
                    onTap: () => onRemove(att.id),
                    child: const Padding(
                      padding: EdgeInsets.all(4),
                      child: Icon(Icons.close_rounded, size: 15, color: TelemetryColors.textDim),
                    ),
                  ),
                ],
              ),
            );
          },
        ),
      ),
    );
  }
}

class _AttachmentFallbackThumb extends StatelessWidget {
  final bool isImage;
  const _AttachmentFallbackThumb({required this.isImage});

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 36,
      height: 36,
      color: TelemetryColors.bgPanel,
      child: Icon(
        isImage ? Icons.image_outlined : Icons.insert_drive_file_outlined,
        size: 18,
        color: isImage ? TelemetryColors.accentBright : TelemetryColors.cyan,
      ),
    );
  }
}
