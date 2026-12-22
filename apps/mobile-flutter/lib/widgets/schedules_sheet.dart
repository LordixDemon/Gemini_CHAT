import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../services/bridge_controller.dart';
import '../theme/telemetry_theme.dart';
import 'sheet_chrome.dart';

Future<void> showSchedulesSheet(BuildContext context, BridgeController ctrl) async {
  HapticFeedback.selectionClick();
  ctrl.refreshSchedules();
  await showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    builder: (ctx) => ListenableBuilder(
      listenable: ctrl,
      builder: (ctx, _) => DraggableScrollableSheet(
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
                  const Icon(Icons.schedule_rounded, size: 19, color: TelemetryColors.cyan),
                  const SizedBox(width: 8),
                  const Expanded(
                    child: Text(
                      'Запланированные задачи',
                      style: TextStyle(fontSize: 16.5, fontWeight: FontWeight.w700),
                    ),
                  ),
                  FilledButton.icon(
                    onPressed: () => _openCreateScheduleDialog(ctx, ctrl),
                    icon: const Icon(Icons.add_rounded, size: 16),
                    label: const Text('Создать'),
                  ),
                ],
              ),
              const SizedBox(height: 10),
              Expanded(
                child: ctrl.scheduledTasks.isEmpty
                    ? const Center(
                        child: Text(
                          'Нет регулярных задач. Нажмите «Создать» для запуска по расписанию (cron или интервал).',
                          textAlign: TextAlign.center,
                          style: TextStyle(color: TelemetryColors.textSecondary, fontSize: 13),
                        ),
                      )
                    : ListView.separated(
                        controller: scrollCtrl,
                        itemCount: ctrl.scheduledTasks.length,
                        separatorBuilder: (_, _) => const SizedBox(height: 8),
                        itemBuilder: (_, idx) {
                          final task = ctrl.scheduledTasks[idx];
                          final scheduleLabel = task.cronExpr.isNotEmpty
                              ? 'cron: ${task.cronExpr}'
                              : 'каждые ${task.intervalMinutes} мин';
                          return Container(
                            padding: const EdgeInsets.all(12),
                            decoration: BoxDecoration(
                              color: TelemetryColors.bgElevated,
                              borderRadius: BorderRadius.circular(14),
                              border: Border.all(color: TelemetryColors.border),
                            ),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Row(
                                  children: [
                                    Expanded(
                                      child: Text(
                                        task.name,
                                        style: const TextStyle(
                                          fontWeight: FontWeight.w700,
                                          fontSize: 14,
                                        ),
                                      ),
                                    ),
                                    Switch(
                                      value: task.enabled,
                                      onChanged: (v) => ctrl.toggleSchedule(task.id, v),
                                    ),
                                  ],
                                ),
                                Text(
                                  task.prompt,
                                  maxLines: 2,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(
                                    fontSize: 12.5,
                                    color: TelemetryColors.textSecondary,
                                  ),
                                ),
                                const SizedBox(height: 8),
                                Row(
                                  children: [
                                    Text(
                                      '$scheduleLabel • ${task.lastStatus}',
                                      style: const TextStyle(
                                        fontFamily: 'monospace',
                                        fontSize: 11,
                                        color: TelemetryColors.textDim,
                                      ),
                                    ),
                                    const Spacer(),
                                    TextButton.icon(
                                      onPressed: () {
                                        HapticFeedback.lightImpact();
                                        ctrl.runScheduleNow(task.id);
                                      },
                                      icon: const Icon(Icons.play_arrow_rounded, size: 16),
                                      label: const Text('Запуск'),
                                    ),
                                    IconButton(
                                      tooltip: 'Удалить',
                                      onPressed: () => ctrl.deleteSchedule(task.id),
                                      icon: const Icon(
                                        Icons.delete_outline_rounded,
                                        size: 18,
                                        color: TelemetryColors.danger,
                                      ),
                                    ),
                                  ],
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
      ),
    ),
  );
}

Future<void> _openCreateScheduleDialog(BuildContext context, BridgeController ctrl) async {
  final nameCtrl = TextEditingController();
  final promptCtrl = TextEditingController();
  final intervalCtrl = TextEditingController(text: '60');
  final cronCtrl = TextEditingController();
  await showDialog<void>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: const Text('Новое расписание'),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            TextField(
              controller: nameCtrl,
              decoration: const InputDecoration(labelText: 'Название (например, Ночной тест)'),
            ),
            const SizedBox(height: 8),
            TextField(
              controller: promptCtrl,
              minLines: 2,
              maxLines: 4,
              decoration: const InputDecoration(labelText: 'Промпт для агента'),
            ),
            const SizedBox(height: 8),
            TextField(
              controller: intervalCtrl,
              keyboardType: TextInputType.number,
              decoration: const InputDecoration(labelText: 'Интервал (минут)'),
            ),
            const SizedBox(height: 8),
            TextField(
              controller: cronCtrl,
              decoration: const InputDecoration(labelText: 'Или Cron (например */30 * * * *)'),
            ),
          ],
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Отмена')),
        FilledButton(
          onPressed: () {
            final prompt = promptCtrl.text.trim();
            if (prompt.isEmpty) return;
            final interval = int.tryParse(intervalCtrl.text.trim()) ?? 60;
            ctrl.createSchedule(
              name: nameCtrl.text.trim(),
              prompt: prompt,
              intervalMinutes: interval,
              cronExpr: cronCtrl.text.trim(),
            );
            Navigator.pop(ctx);
          },
          child: const Text('Сохранить'),
        ),
      ],
    ),
  );
  nameCtrl.dispose();
  promptCtrl.dispose();
  intervalCtrl.dispose();
  cronCtrl.dispose();
}
