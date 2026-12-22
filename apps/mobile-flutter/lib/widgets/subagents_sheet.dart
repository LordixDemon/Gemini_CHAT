import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../services/bridge_controller.dart';
import '../theme/telemetry_theme.dart';
import 'chat_step_cards.dart';
import 'sheet_chrome.dart';

Future<void> showSubagentsSheet(BuildContext context, BridgeController ctrl) async {
  HapticFeedback.selectionClick();
  ctrl.closeSubagentInspector();
  ctrl.refreshSubagents();
  await showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    builder: (ctx) => ListenableBuilder(
      listenable: ctrl,
      builder: (ctx, _) {
        final inspecting = ctrl.inspectingSubagentId;
        return DraggableScrollableSheet(
          expand: false,
          initialChildSize: 0.72,
          maxChildSize: 0.94,
          builder: (_, scrollCtrl) => Padding(
            padding: const EdgeInsets.fromLTRB(20, 12, 20, 20),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const SheetDragHandle(),
                const SizedBox(height: 10),
                Row(
                  children: [
                    if (inspecting != null)
                      IconButton(
                        onPressed: ctrl.closeSubagentInspector,
                        icon: const Icon(Icons.arrow_back_rounded, size: 20),
                      )
                    else
                      const Icon(Icons.account_tree_outlined, size: 19, color: TelemetryColors.cyan),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        inspecting != null
                            ? 'Субагент ${inspecting.substring(0, 8)}'
                            : 'Субагенты сессии (${ctrl.activeSubagents.length})',
                        style: const TextStyle(fontSize: 16.5, fontWeight: FontWeight.w700),
                      ),
                    ),
                    if (inspecting != null)
                      TextButton.icon(
                        onPressed: () {
                          HapticFeedback.mediumImpact();
                          ctrl.stopSession(inspecting);
                        },
                        icon: const Icon(Icons.stop_rounded, size: 17, color: TelemetryColors.danger),
                        label: const Text(
                          'Стоп',
                          style: TextStyle(color: TelemetryColors.danger),
                        ),
                      )
                    else
                      IconButton(
                        onPressed: () => ctrl.refreshSubagents(),
                        icon: const Icon(Icons.refresh_rounded, size: 19),
                      ),
                  ],
                ),
                const Divider(height: 12),
                Expanded(
                  child: inspecting != null
                      ? (ctrl.loadingSubagentDetail
                          ? const Center(child: CircularProgressIndicator())
                          : ctrl.inspectingSubagentSteps.isEmpty
                              ? const Center(
                                  child: Text(
                                    'У субагента пока нет шагов.',
                                    style: TextStyle(color: TelemetryColors.textSecondary),
                                  ),
                                )
                              : ListView.separated(
                                  controller: scrollCtrl,
                                  itemCount: ctrl.inspectingSubagentSteps.length,
                                  separatorBuilder: (_, _) => const SizedBox(height: 8),
                                  itemBuilder: (_, idx) => ChatStepCard(
                                    entry: ChatTimelineEntry(
                                      [ctrl.inspectingSubagentSteps[idx]],
                                      isPureToolGroup: false,
                                    ),
                                    controller: ctrl,
                                    onOpenArtifact: (_) {},
                                    fontScale: ctrl.chatFontScale,
                                  ),
                                ))
                      : (ctrl.loadingSubagents && ctrl.activeSubagents.isEmpty
                          ? const Center(child: CircularProgressIndicator())
                          : ctrl.activeSubagents.isEmpty
                              ? const Center(
                                  child: Text(
                                    'В этой сессии субагенты не запускались.',
                                    style: TextStyle(color: TelemetryColors.textSecondary),
                                  ),
                                )
                              : ListView.separated(
                                  controller: scrollCtrl,
                                  itemCount: ctrl.activeSubagents.length,
                                  separatorBuilder: (_, _) => const SizedBox(height: 8),
                                  itemBuilder: (_, idx) {
                                    final sub = ctrl.activeSubagents[idx];
                                    final working = sub.status == 'working';
                                    return Container(
                                      padding: const EdgeInsets.all(12),
                                      decoration: BoxDecoration(
                                        color: TelemetryColors.bgElevated,
                                        borderRadius: BorderRadius.circular(14),
                                        border: Border.all(
                                          color: working
                                              ? TelemetryColors.live.withValues(alpha: 0.45)
                                              : TelemetryColors.border,
                                        ),
                                      ),
                                      child: Row(
                                        children: [
                                          Expanded(
                                            child: InkWell(
                                              onTap: () => ctrl.openSubagentInspector(sub.id),
                                              child: Column(
                                                crossAxisAlignment: CrossAxisAlignment.start,
                                                children: [
                                                  Row(
                                                    children: [
                                                      Container(
                                                        width: 7,
                                                        height: 7,
                                                        decoration: BoxDecoration(
                                                          shape: BoxShape.circle,
                                                          color: working
                                                              ? TelemetryColors.live
                                                              : TelemetryColors.textDim,
                                                        ),
                                                      ),
                                                      const SizedBox(width: 6),
                                                      Expanded(
                                                        child: Text(
                                                          sub.title,
                                                          maxLines: 1,
                                                          overflow: TextOverflow.ellipsis,
                                                          style: const TextStyle(
                                                            fontSize: 13.5,
                                                            fontWeight: FontWeight.w700,
                                                          ),
                                                        ),
                                                      ),
                                                    ],
                                                  ),
                                                  const SizedBox(height: 4),
                                                  Text(
                                                    '${sub.stepCount} шагов • ${TelemetryFormatters.cleanActivity(sub.lastActivity)}',
                                                    maxLines: 1,
                                                    overflow: TextOverflow.ellipsis,
                                                    style: const TextStyle(
                                                      fontSize: 12,
                                                      color: TelemetryColors.textSecondary,
                                                    ),
                                                  ),
                                                ],
                                              ),
                                            ),
                                          ),
                                          if (working)
                                            IconButton(
                                              tooltip: 'Остановить субагента',
                                              onPressed: () {
                                                HapticFeedback.mediumImpact();
                                                ctrl.stopSession(sub.id);
                                                ctrl.refreshSubagents();
                                              },
                                              icon: const Icon(
                                                Icons.stop_circle_outlined,
                                                color: TelemetryColors.danger,
                                              ),
                                            )
                                          else
                                            IconButton(
                                              tooltip: 'Открыть лог',
                                              onPressed: () => ctrl.openSubagentInspector(sub.id),
                                              icon: const Icon(
                                                Icons.chevron_right_rounded,
                                                color: TelemetryColors.textDim,
                                              ),
                                            ),
                                        ],
                                      ),
                                    );
                                  },
                                )),
                ),
              ],
            ),
          ),
        );
      },
    ),
  );
}
