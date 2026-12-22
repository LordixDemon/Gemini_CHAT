import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../services/bridge_controller.dart';
import '../theme/telemetry_theme.dart';
import 'sheet_chrome.dart';

Future<void> showPromptQueueSheet(BuildContext context, BridgeController ctrl) async {
  HapticFeedback.selectionClick();
  ctrl.refreshQueue();
  await showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    builder: (ctx) => ListenableBuilder(
      listenable: ctrl,
      builder: (ctx, _) {
        final localPending = ctrl.pendingOutboundPrompts;
        final remoteQueued = ctrl.bridgeQueuedMessages;
        final empty = localPending.isEmpty && remoteQueued.isEmpty;

        return SafeArea(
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
                    const Icon(Icons.queue_rounded, size: 19, color: TelemetryColors.warn),
                    const SizedBox(width: 8),
                    const Expanded(
                      child: Text(
                        'Очередь сообщений',
                        style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700),
                      ),
                    ),
                    IconButton(
                      tooltip: 'Обновить',
                      onPressed: () => ctrl.refreshQueue(),
                      icon: const Icon(Icons.refresh_rounded, size: 19),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                if (empty)
                  const Padding(
                    padding: EdgeInsets.symmetric(vertical: 20),
                    child: Center(
                      child: Text(
                        'Очередь отправки пуста',
                        style: TextStyle(fontSize: 13, color: TelemetryColors.textSecondary),
                      ),
                    ),
                  )
                else
                  ConstrainedBox(
                    constraints: const BoxConstraints(maxHeight: 360),
                    child: ListView(
                      shrinkWrap: true,
                      children: [
                        for (final item in localPending)
                          _QueueItemTile(
                            title: item.prompt,
                            badge: item.sentOnCurrentSocket ? 'Отправка…' : 'Ожидание сети',
                            badgeColor: TelemetryColors.warn,
                            onEdit: () => _editPromptDialog(
                              ctx,
                              initial: item.prompt,
                              onSave: (v) => ctrl.updateLocalPendingPrompt(item.reqId, v),
                            ),
                            onCancel: () => ctrl.cancelLocalPendingPrompt(item.reqId),
                          ),
                        for (final item in remoteQueued)
                          _QueueItemTile(
                            title: item.prompt,
                            badge: 'На ПК',
                            badgeColor: TelemetryColors.cyan,
                            onEdit: () => _editPromptDialog(
                              ctx,
                              initial: item.prompt,
                              onSave: (v) => ctrl.updateBridgeQueuedPrompt(item.id, v),
                            ),
                            onCancel: () => ctrl.cancelBridgeQueuedPrompt(item.id),
                          ),
                      ],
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

Future<void> _editPromptDialog(
  BuildContext context, {
  required String initial,
  required void Function(String) onSave,
}) async {
  final textCtrl = TextEditingController(text: initial);
  final next = await showDialog<String>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: const Text('Изменить сообщение'),
      content: TextField(
        controller: textCtrl,
        minLines: 2,
        maxLines: 6,
        autofocus: true,
        decoration: const InputDecoration(hintText: 'Текст промпта…'),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Отмена')),
        FilledButton(
          onPressed: () => Navigator.pop(ctx, textCtrl.text.trim()),
          child: const Text('Сохранить'),
        ),
      ],
    ),
  );
  textCtrl.dispose();
  if (next != null && next.isNotEmpty) {
    onSave(next);
  }
}

class _QueueItemTile extends StatelessWidget {
  final String title;
  final String badge;
  final Color badgeColor;
  final VoidCallback onEdit;
  final VoidCallback onCancel;

  const _QueueItemTile({
    required this.title,
    required this.badge,
    required this.badgeColor,
    required this.onEdit,
    required this.onCancel,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.fromLTRB(12, 10, 8, 10),
      decoration: BoxDecoration(
        color: TelemetryColors.bgElevated,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: TelemetryColors.border),
      ),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                  decoration: BoxDecoration(
                    color: badgeColor.withValues(alpha: 0.14),
                    borderRadius: BorderRadius.circular(6),
                  ),
                  child: Text(
                    badge,
                    style: TextStyle(fontSize: 10, fontWeight: FontWeight.w700, color: badgeColor),
                  ),
                ),
                const SizedBox(height: 5),
                Text(
                  title,
                  maxLines: 3,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 13),
                ),
              ],
            ),
          ),
          IconButton(
            tooltip: 'Редактировать',
            onPressed: onEdit,
            icon: const Icon(Icons.edit_outlined, size: 18, color: TelemetryColors.textSecondary),
          ),
          IconButton(
            tooltip: 'Отменить отправку',
            onPressed: onCancel,
            icon: const Icon(Icons.delete_outline_rounded, size: 19, color: TelemetryColors.danger),
          ),
        ],
      ),
    );
  }
}

Future<void> showSessionApprovalModeSheet(
  BuildContext context,
  BridgeController ctrl,
  String conversationId,
) async {
  HapticFeedback.selectionClick();
  await showModalBottomSheet<void>(
    context: context,
    useSafeArea: true,
    builder: (ctx) => ListenableBuilder(
      listenable: ctrl,
      builder: (ctx, _) {
        final explicitOverride = ctrl.sessionApprovalModes[conversationId] ?? '';
        final options = [
          (
            id: 'default',
            title: 'Как в глобальных настройках (${ctrl.approvalMode})',
            icon: Icons.public_rounded,
            color: TelemetryColors.textSecondary,
          ),
          (
            id: 'turbo',
            title: 'Турбо (всё разрешать в этом чате)',
            icon: Icons.bolt_rounded,
            color: TelemetryColors.live,
          ),
          (
            id: 'ask-mobile',
            title: 'Спросить с телефона',
            icon: Icons.shield_outlined,
            color: TelemetryColors.warn,
          ),
          (
            id: 'auto-safe',
            title: 'Авто-безопасный',
            icon: Icons.verified_user_outlined,
            color: TelemetryColors.cyan,
          ),
          (
            id: 'observe',
            title: 'Только наблюдение',
            icon: Icons.visibility_outlined,
            color: TelemetryColors.textSecondary,
          ),
        ];

        return SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(20, 14, 20, 22),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const SheetDragHandle(),
                const SizedBox(height: 12),
                const Text(
                  'Права инструментов для этой сессии',
                  style: TextStyle(fontSize: 16.5, fontWeight: FontWeight.w700),
                ),
                const SizedBox(height: 10),
                for (final opt in options)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 8),
                    child: Material(
                      color: ((explicitOverride.isEmpty && opt.id == 'default') ||
                              explicitOverride == opt.id)
                          ? opt.color.withValues(alpha: 0.14)
                          : TelemetryColors.bgElevated,
                      borderRadius: BorderRadius.circular(12),
                      child: InkWell(
                        borderRadius: BorderRadius.circular(12),
                        onTap: () {
                          HapticFeedback.selectionClick();
                          ctrl.setSessionApprovalMode(conversationId, opt.id);
                          Navigator.pop(ctx);
                        },
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
                          decoration: BoxDecoration(
                            borderRadius: BorderRadius.circular(12),
                            border: Border.all(color: TelemetryColors.border),
                          ),
                          child: Row(
                            children: [
                              Icon(opt.icon, size: 19, color: opt.color),
                              const SizedBox(width: 10),
                              Expanded(
                                child: Text(
                                  opt.title,
                                  style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
                                ),
                              ),
                              if ((explicitOverride.isEmpty && opt.id == 'default') ||
                                  explicitOverride == opt.id)
                                Icon(Icons.check_circle_rounded, size: 18, color: opt.color),
                            ],
                          ),
                        ),
                      ),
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
