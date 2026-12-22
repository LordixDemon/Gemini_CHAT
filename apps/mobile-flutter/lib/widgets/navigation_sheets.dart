import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../models/remote_models.dart';
import '../theme/telemetry_theme.dart';
import 'markdown_view.dart';
import 'sheet_chrome.dart';

Future<void> showChatBookmarksSheet(
  BuildContext context, {
  required List<({int timelineIndex, AgentStep step})> userMessages,
  required void Function(int timelineIndex) onJumpToTimelineIndex,
}) async {
  HapticFeedback.selectionClick();
  await showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    builder: (ctx) => SafeArea(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(20, 14, 20, 22),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const SheetDragHandle(),
            const SizedBox(height: 12),
            Row(
              children: [
                const Icon(Icons.bookmarks_outlined, size: 19, color: TelemetryColors.accentBright),
                const SizedBox(width: 8),
                Text(
                  'Навигация по промптам (${userMessages.length})',
                  style: const TextStyle(fontSize: 16.5, fontWeight: FontWeight.w700),
                ),
              ],
            ),
            const SizedBox(height: 10),
            if (userMessages.isEmpty)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 16),
                child: Text(
                  'В этом чате пока нет сообщений пользователя.',
                  style: TextStyle(color: TelemetryColors.textSecondary),
                ),
              )
            else
              ConstrainedBox(
                constraints: const BoxConstraints(maxHeight: 380),
                child: ListView.separated(
                  shrinkWrap: true,
                  itemCount: userMessages.length,
                  separatorBuilder: (_, _) => const SizedBox(height: 6),
                  itemBuilder: (_, idx) {
                    final item = userMessages[idx];
                    return InkWell(
                      borderRadius: BorderRadius.circular(11),
                      onTap: () {
                        Navigator.pop(ctx);
                        onJumpToTimelineIndex(item.timelineIndex);
                      },
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                        decoration: BoxDecoration(
                          color: TelemetryColors.bgElevated,
                          borderRadius: BorderRadius.circular(11),
                          border: Border.all(color: TelemetryColors.border),
                        ),
                        child: Row(
                          children: [
                            Text(
                              '#${idx + 1}',
                              style: const TextStyle(
                                fontFamily: 'monospace',
                                fontSize: 11.5,
                                fontWeight: FontWeight.w700,
                                color: TelemetryColors.accentBright,
                              ),
                            ),
                            const SizedBox(width: 10),
                            Expanded(
                              child: Text(
                                item.step.content.replaceAll('\n', ' ').trim(),
                                maxLines: 2,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(fontSize: 13),
                              ),
                            ),
                          ],
                        ),
                      ),
                    );
                  },
                ),
              ),
          ],
        ),
      ),
    ),
  );
}

Future<void> showMarkdownTocSheet(
  BuildContext context, {
  required List<MarkdownHeadingItem> headings,
  required void Function(MarkdownHeadingItem item) onSelectHeading,
}) async {
  HapticFeedback.selectionClick();
  await showModalBottomSheet<void>(
    context: context,
    useSafeArea: true,
    builder: (ctx) => SafeArea(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(20, 14, 20, 22),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const SheetDragHandle(),
            const SizedBox(height: 12),
            Text(
              'Оглавление документа (${headings.length})',
              style: const TextStyle(fontSize: 16.5, fontWeight: FontWeight.w700),
            ),
            const SizedBox(height: 10),
            ConstrainedBox(
              constraints: const BoxConstraints(maxHeight: 360),
              child: ListView.builder(
                shrinkWrap: true,
                itemCount: headings.length,
                itemBuilder: (_, idx) {
                  final h = headings[idx];
                  return InkWell(
                    borderRadius: BorderRadius.circular(8),
                    onTap: () {
                      Navigator.pop(ctx);
                      onSelectHeading(h);
                    },
                    child: Padding(
                      padding: EdgeInsets.fromLTRB((h.level - 1) * 14.0 + 4, 8, 8, 8),
                      child: Text(
                        h.text,
                        style: TextStyle(
                          fontSize: h.level == 1 ? 14.5 : 13,
                          fontWeight: h.level <= 2 ? FontWeight.w700 : FontWeight.w500,
                          color: h.level == 1
                              ? TelemetryColors.textPrimary
                              : TelemetryColors.textSecondary,
                        ),
                      ),
                    ),
                  );
                },
              ),
            ),
          ],
        ),
      ),
    ),
  );
}
