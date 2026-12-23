import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../models/remote_models.dart';
import '../services/bridge_controller.dart';
import '../theme/telemetry_theme.dart';
import 'sheet_chrome.dart';

Future<void> showConnectedDevicesSheet(
  BuildContext context,
  BridgeController ctrl,
) async {
  HapticFeedback.selectionClick();
  ctrl.requestDevicesList();
  ctrl.requestBridgeMetrics();
  ctrl.sendRpc('peers.list', const {});
  await showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    builder: (ctx) => DraggableScrollableSheet(
      expand: false,
      initialChildSize: 0.74,
      minChildSize: 0.45,
      maxChildSize: 0.94,
      builder: (_, scrollController) => _ConnectedDevicesSheetBody(
        controller: ctrl,
        scrollController: scrollController,
        onClose: () => Navigator.of(ctx).pop(),
      ),
    ),
  );
}

String _formatPeerUptime(int totalSeconds) {
  final sec = totalSeconds < 0 ? 0 : totalSeconds;
  if (sec < 60) return '$secс';
  final min = sec ~/ 60;
  if (min < 60) return '$minм';
  final hr = min ~/ 60;
  final remMin = min % 60;
  if (hr < 24) return remMin > 0 ? '$hrч $remMinм' : '$hrч';
  final days = hr ~/ 24;
  final remHr = hr % 24;
  return remHr > 0 ? '$daysд $remHrч' : '$daysд';
}

class _ConnectedDevicesSheetBody extends StatefulWidget {
  final BridgeController controller;
  final ScrollController scrollController;
  final VoidCallback onClose;

  const _ConnectedDevicesSheetBody({
    required this.controller,
    required this.scrollController,
    required this.onClose,
  });

  @override
  State<_ConnectedDevicesSheetBody> createState() => _ConnectedDevicesSheetBodyState();
}

class _ConnectedDevicesSheetBodyState extends State<_ConnectedDevicesSheetBody> {
  final Set<String> _updatingPeerIds = <String>{};

  BridgeController get controller => widget.controller;
  ScrollController get scrollController => widget.scrollController;
  VoidCallback get onClose => widget.onClose;

  IconData _platformIcon(String platform) {
    final p = platform.toLowerCase();
    if (p.contains('ios') || p.contains('iphone') || p.contains('ipad')) {
      return Icons.phone_iphone_rounded;
    }
    if (p.contains('web') || p.contains('browser')) {
      return Icons.language_rounded;
    }
    return Icons.phone_android_rounded;
  }

  Future<void> _confirmRevoke(BuildContext context, PairedMobileDevice dev) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Отвязать устройство?'),
        content: Text('Отключить и отозвать доступ для «${dev.name}»?'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('Отмена'),
          ),
          FilledButton(
            style: FilledButton.styleFrom(
              backgroundColor: TelemetryColors.danger,
              foregroundColor: Colors.white,
            ),
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('Отвязать'),
          ),
        ],
      ),
    );
    if (confirmed == true) {
      controller.revokePairedDevice(dev.id);
    }
  }

  Future<void> _confirmRemotePeerUpdate(BuildContext context, LanPeerInfo peer) async {
    final cleanName = TelemetryFormatters.cleanMachineName(peer.machineName);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('Обновить мост на «$cleanName»?'),
        content: const Text(
          'Будет запущено удалённое обновление и перезапуск моста. Во время процесса пир может временно отключиться (до 2 минут).',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('Отмена'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('Обновить'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    final messenger = ScaffoldMessenger.maybeOf(this.context);
    setState(() => _updatingPeerIds.add(peer.peerId));
    try {
      final res = await controller.triggerPeerUpdate(peer.peerId);
      final ok = res != null && res['ok'] == true;
      final text = ok
          ? (res['message'] ?? 'Мост на «$cleanName» обновлён').toString()
          : (res?['error'] ?? res?['message'] ?? 'Не удалось обновить мост на «$cleanName»')
                .toString();
      messenger?.showSnackBar(
        SnackBar(
          content: Text(text),
          backgroundColor: ok ? TelemetryColors.live : TelemetryColors.danger,
          behavior: SnackBarBehavior.floating,
        ),
      );
    } finally {
      if (mounted) {
        setState(() => _updatingPeerIds.remove(peer.peerId));
      }
    }
  }

  void _copyEndpoint(BuildContext context, String label, String value) {
    Clipboard.setData(ClipboardData(text: value));
    HapticFeedback.selectionClick();
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      SnackBar(
        content: Text('$label скопирован'),
        duration: const Duration(milliseconds: 1100),
        behavior: SnackBarBehavior.floating,
      ),
    );
  }

  Future<void> _showErrorDetailDialog(BuildContext context, String rawError) async {
    await showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Детали подключения'),
        content: SelectableText(
          rawError,
          style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('Закрыть'),
          ),
          FilledButton.icon(
            onPressed: () {
              Navigator.of(ctx).pop();
              controller.reconnectNow();
            },
            icon: const Icon(Icons.refresh_rounded, size: 17),
            label: const Text('Повторить'),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: controller,
      builder: (context, _) {
        final machine = controller.activeMachine;
        final cleanHost = TelemetryFormatters.cleanMachineName(
          machine?.machineName ?? 'Antigravity Mac',
        );
        final isLive = controller.phase == ConnectionPhase.connected;
        final hasConnError =
            !isLive && controller.lastError != null && controller.lastError!.isNotEmpty;
        final statusColor = isLive
            ? TelemetryColors.live
            : (hasConnError ? TelemetryColors.danger : TelemetryColors.warn);
        final otherMachines = controller.savedMachines
            .where((m) => m.machineId != machine?.machineId)
            .toList();
        final devices = controller.pairedDevices;

        return Padding(
          padding: const EdgeInsets.fromLTRB(18, 12, 18, 18),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const SheetDragHandle(),
              const SizedBox(height: 12),
              Row(
                children: [
                  const Expanded(
                    child: Text(
                      'Устройства и подключение',
                      style: TextStyle(
                        fontSize: 17,
                        fontWeight: FontWeight.w700,
                        letterSpacing: -0.3,
                      ),
                    ),
                  ),
                  IconButton(
                    visualDensity: VisualDensity.compact,
                    tooltip: 'Обновить список',
                    onPressed: () {
                      controller.requestDevicesList();
                      controller.requestBridgeMetrics();
                      controller.sendRpc('peers.list', const {});
                    },
                    icon: const Icon(Icons.refresh_rounded, size: 20),
                  ),
                  IconButton(
                    visualDensity: VisualDensity.compact,
                    onPressed: onClose,
                    icon: const Icon(Icons.close_rounded, size: 21),
                  ),
                ],
              ),
              const SizedBox(height: 10),
              Expanded(
                child: ListView(
                  controller: scrollController,
                  children: [
                    // 1. Current Active Computer (fixed geometry: never expands/shrinks during reconnect ticks)
                    Container(
                      padding: const EdgeInsets.all(14),
                      decoration: BoxDecoration(
                        color: TelemetryColors.bgElevated,
                        borderRadius: BorderRadius.circular(16),
                        border: Border.all(
                          color: statusColor.withValues(alpha: 0.45),
                        ),
                      ),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          SizedBox(
                            height: 44,
                            child: Row(
                              children: [
                                Container(
                                  width: 40,
                                  height: 40,
                                  decoration: BoxDecoration(
                                    color: statusColor.withValues(alpha: 0.14),
                                    borderRadius: BorderRadius.circular(11),
                                  ),
                                  child: Icon(
                                    Icons.laptop_mac_rounded,
                                    size: 21,
                                    color: statusColor,
                                  ),
                                ),
                                const SizedBox(width: 11),
                                Expanded(
                                  child: Column(
                                    mainAxisAlignment: MainAxisAlignment.center,
                                    crossAxisAlignment: CrossAxisAlignment.start,
                                    children: [
                                      Text(
                                        cleanHost,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: const TextStyle(
                                          fontSize: 15,
                                          fontWeight: FontWeight.w700,
                                        ),
                                      ),
                                      const SizedBox(height: 2),
                                      ValueListenableBuilder<int?>(
                                        valueListenable: controller.latencyNotifier,
                                        builder: (_, latency, _) {
                                          final pingStr = latency != null ? ' · $latency мс' : '';
                                          final lineText = isLive
                                              ? '${controller.activeTransport}$pingStr • Подключён'
                                              : (hasConnError
                                                    ? TelemetryFormatters.compactConnectionError(
                                                        controller.lastError,
                                                      )
                                                    : 'Подключение…');
                                          return Text(
                                            lineText,
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                            style: TextStyle(
                                              fontSize: 12,
                                              fontWeight: FontWeight.w600,
                                              color: statusColor,
                                            ),
                                          );
                                        },
                                      ),
                                    ],
                                  ),
                                ),
                                const SizedBox(width: 4),
                                if (hasConnError)
                                  IconButton(
                                    tooltip: 'Детали ошибки',
                                    padding: EdgeInsets.zero,
                                    visualDensity: VisualDensity.compact,
                                    style: IconButton.styleFrom(
                                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                      minimumSize: const Size(34, 34),
                                    ),
                                    onPressed: () =>
                                        _showErrorDetailDialog(context, controller.lastError!),
                                    icon: Icon(
                                      Icons.info_outline_rounded,
                                      size: 18,
                                      color: statusColor,
                                    ),
                                  ),
                                TextButton.icon(
                                  style: TextButton.styleFrom(
                                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                    minimumSize: const Size(0, 36),
                                    padding: const EdgeInsets.symmetric(horizontal: 10),
                                    foregroundColor: TelemetryColors.accentBright,
                                  ),
                                  onPressed: controller.reconnectNow,
                                  icon: const Icon(Icons.sync_rounded, size: 17),
                                  label: const Text('Повтор', style: TextStyle(fontSize: 12.5)),
                                ),
                              ],
                            ),
                          ),
                          if (machine != null &&
                              (machine.lanUrl.isNotEmpty || machine.cloudflareUrl.isNotEmpty)) ...[
                            const SizedBox(height: 10),
                            const Divider(height: 1, color: TelemetryColors.border),
                            const SizedBox(height: 8),
                            if (machine.lanUrl.isNotEmpty)
                              InkWell(
                                borderRadius: BorderRadius.circular(8),
                                onTap: () => _copyEndpoint(context, 'LAN адрес', machine.lanUrl),
                                child: Padding(
                                  padding: const EdgeInsets.symmetric(vertical: 4),
                                  child: Row(
                                    children: [
                                      const Icon(
                                        Icons.lan_outlined,
                                        size: 14,
                                        color: TelemetryColors.live,
                                      ),
                                      const SizedBox(width: 7),
                                      Expanded(
                                        child: Text(
                                          machine.lanUrl,
                                          maxLines: 1,
                                          overflow: TextOverflow.ellipsis,
                                          style: const TextStyle(
                                            fontFamily: 'monospace',
                                            fontSize: 11.5,
                                            color: TelemetryColors.textSecondary,
                                          ),
                                        ),
                                      ),
                                      const Icon(
                                        Icons.copy_rounded,
                                        size: 14,
                                        color: TelemetryColors.textDim,
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            if (machine.cloudflareUrl.isNotEmpty)
                              InkWell(
                                borderRadius: BorderRadius.circular(8),
                                onTap: () => _copyEndpoint(
                                  context,
                                  'Cloudflare URL',
                                  machine.cloudflareUrl,
                                ),
                                child: Padding(
                                  padding: const EdgeInsets.symmetric(vertical: 4),
                                  child: Row(
                                    children: [
                                      const Icon(
                                        Icons.cloud_outlined,
                                        size: 14,
                                        color: TelemetryColors.cyan,
                                      ),
                                      const SizedBox(width: 7),
                                      Expanded(
                                        child: Text(
                                          machine.cloudflareUrl,
                                          maxLines: 1,
                                          overflow: TextOverflow.ellipsis,
                                          style: const TextStyle(
                                            fontFamily: 'monospace',
                                            fontSize: 11.5,
                                            color: TelemetryColors.textSecondary,
                                          ),
                                        ),
                                      ),
                                      const Icon(
                                        Icons.copy_rounded,
                                        size: 14,
                                        color: TelemetryColors.textDim,
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                          ],
                        ],
                      ),
                    ),

                    // 2. Quick Switcher (placed right below the fixed active card so tap targets never drift!)
                    if (otherMachines.isNotEmpty) ...[
                      const SizedBox(height: 18),
                      const Text(
                        'БЫСТРОЕ ПЕРЕКЛЮЧЕНИЕ',
                        style: TextStyle(
                          fontSize: 11,
                          fontWeight: FontWeight.w700,
                          letterSpacing: 0.8,
                          color: TelemetryColors.textDim,
                        ),
                      ),
                      const SizedBox(height: 8),
                      for (final m in otherMachines) ...[
                        Padding(
                          padding: const EdgeInsets.only(bottom: 8),
                          child: Material(
                            color: TelemetryColors.bgElevated,
                            borderRadius: BorderRadius.circular(14),
                            child: InkWell(
                              borderRadius: BorderRadius.circular(14),
                              onTap: () {
                                HapticFeedback.lightImpact();
                                onClose();
                                controller.connectToMachine(m);
                              },
                              child: Container(
                                constraints: const BoxConstraints(minHeight: 54),
                                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                                decoration: BoxDecoration(
                                  borderRadius: BorderRadius.circular(14),
                                  border: Border.all(color: TelemetryColors.border),
                                ),
                                child: Row(
                                  children: [
                                    Container(
                                      width: 34,
                                      height: 34,
                                      decoration: BoxDecoration(
                                        color: TelemetryColors.accent.withValues(alpha: 0.14),
                                        borderRadius: BorderRadius.circular(9),
                                      ),
                                      child: const Icon(
                                        Icons.laptop_mac_rounded,
                                        size: 18,
                                        color: TelemetryColors.accentBright,
                                      ),
                                    ),
                                    const SizedBox(width: 11),
                                    Expanded(
                                      child: Column(
                                        crossAxisAlignment: CrossAxisAlignment.start,
                                        mainAxisSize: MainAxisSize.min,
                                        children: [
                                          Text(
                                            TelemetryFormatters.cleanMachineName(m.machineName),
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                            style: const TextStyle(
                                              fontSize: 14,
                                              fontWeight: FontWeight.w700,
                                            ),
                                          ),
                                          if (m.lanUrl.isNotEmpty)
                                            Text(
                                              m.lanUrl.replaceFirst(RegExp(r'^https?://'), ''),
                                              maxLines: 1,
                                              overflow: TextOverflow.ellipsis,
                                              style: const TextStyle(
                                                fontFamily: 'monospace',
                                                fontSize: 11,
                                                color: TelemetryColors.textDim,
                                              ),
                                            ),
                                        ],
                                      ),
                                    ),
                                    if (m.macAddress.isNotEmpty)
                                      IconButton(
                                        tooltip: 'Разбудить (WoL)',
                                        onPressed: () {
                                          HapticFeedback.lightImpact();
                                          controller.wakeMachine(m);
                                        },
                                        icon: const Icon(
                                          Icons.bolt_rounded,
                                          size: 18,
                                          color: TelemetryColors.live,
                                        ),
                                      ),
                                    Container(
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 11,
                                        vertical: 7,
                                      ),
                                      decoration: BoxDecoration(
                                        color: TelemetryColors.accent.withValues(alpha: 0.16),
                                        borderRadius: BorderRadius.circular(9),
                                      ),
                                      child: const Text(
                                        'Войти',
                                        style: TextStyle(
                                          fontSize: 12.5,
                                          fontWeight: FontWeight.w700,
                                          color: TelemetryColors.accentBright,
                                        ),
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ),
                          ),
                        ),
                      ],
                    ],

                    if (controller.lanPeers.isNotEmpty) ...[
                      const SizedBox(height: 14),
                      Text(
                        'LAN-ПИРЫ (${controller.lanPeers.length})',
                        style: const TextStyle(
                          fontSize: 11,
                          fontWeight: FontWeight.w700,
                          letterSpacing: 0.8,
                          color: TelemetryColors.textDim,
                        ),
                      ),
                      const SizedBox(height: 8),
                      for (final peer in controller.lanPeers) ...[
                        Padding(
                          padding: const EdgeInsets.only(bottom: 8),
                          child: _LanPeerCard(
                            peer: peer,
                            hostMetrics: controller.bridgeMetrics,
                            updating: _updatingPeerIds.contains(peer.peerId),
                            onUpdatePressed: () => _confirmRemotePeerUpdate(context, peer),
                          ),
                        ),
                      ],
                    ],

                    const SizedBox(height: 14),

                    // 3. Paired Mobile Devices on This Mac
                    Text(
                      'ПОДКЛЮЧЁННЫЕ УСТРОЙСТВА (${devices.length})',
                      style: const TextStyle(
                        fontSize: 11,
                        fontWeight: FontWeight.w700,
                        letterSpacing: 0.8,
                        color: TelemetryColors.textDim,
                      ),
                    ),
                    const SizedBox(height: 8),
                    if (devices.isEmpty)
                      Container(
                        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 15),
                        decoration: BoxDecoration(
                          color: TelemetryColors.bgElevated,
                          borderRadius: BorderRadius.circular(14),
                          border: Border.all(color: TelemetryColors.border),
                        ),
                        child: const Text(
                          'Список устройств загружается или пока пуст.',
                          style: TextStyle(fontSize: 12.5, color: TelemetryColors.textSecondary),
                        ),
                      )
                    else
                      Container(
                        decoration: BoxDecoration(
                          color: TelemetryColors.bgElevated,
                          borderRadius: BorderRadius.circular(14),
                          border: Border.all(color: TelemetryColors.border),
                        ),
                        clipBehavior: Clip.antiAlias,
                        child: Column(
                          children: [
                            for (var i = 0; i < devices.length; i++) ...[
                              if (i > 0) const Divider(height: 1, color: TelemetryColors.border),
                              _PairedDeviceRow(
                                dev: devices[i],
                                isThisDevice:
                                    devices[i].id.isNotEmpty &&
                                    devices[i].id == controller.currentDeviceId,
                                platformIcon: _platformIcon(devices[i].platform),
                                onRevoke: () => _confirmRevoke(context, devices[i]),
                              ),
                            ],
                          ],
                        ),
                      ),

                    const SizedBox(height: 16),
                    SizedBox(
                      height: 48,
                      child: OutlinedButton.icon(
                        onPressed: () {
                          onClose();
                          controller.disconnect();
                        },
                        icon: const Icon(Icons.add_to_queue_rounded, size: 18),
                        label: const Text('К списку компьютеров / Добавить ПК'),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        );
      },
    );
  }
}

class _PairedDeviceRow extends StatelessWidget {
  final PairedMobileDevice dev;
  final bool isThisDevice;
  final IconData platformIcon;
  final VoidCallback onRevoke;

  const _PairedDeviceRow({
    required this.dev,
    required this.isThisDevice,
    required this.platformIcon,
    required this.onRevoke,
  });

  @override
  Widget build(BuildContext context) {
    final seen = TelemetryFormatters.relativeTime(dev.lastSeenAtMs);
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 10, 8, 10),
      child: Row(
        children: [
          Container(
            width: 34,
            height: 34,
            decoration: BoxDecoration(
              color: (dev.online ? TelemetryColors.live : TelemetryColors.bgPanel)
                  .withValues(alpha: dev.online ? 0.14 : 1.0),
              borderRadius: BorderRadius.circular(9),
            ),
            child: Icon(
              platformIcon,
              size: 18,
              color: dev.online ? TelemetryColors.live : TelemetryColors.textSecondary,
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Flexible(
                      child: Text(
                        dev.name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
                      ),
                    ),
                    if (isThisDevice) ...[
                      const SizedBox(width: 6),
                      _DeviceBadgeChip(
                        label: 'Это устройство',
                        color: TelemetryColors.accentBright,
                        fillAlpha: 0.18,
                      ),
                    ],
                    if (dev.online) ...[
                      const SizedBox(width: 6),
                      _DeviceBadgeChip(
                        label: 'Онлайн',
                        color: TelemetryColors.live,
                        fillAlpha: 0.15,
                      ),
                    ],
                  ],
                ),
                const SizedBox(height: 2),
                Text(
                  [
                    dev.platform,
                    if (dev.remoteAddress.isNotEmpty) dev.remoteAddress,
                    if (seen.isNotEmpty) seen,
                  ].join(' · '),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 11.5, color: TelemetryColors.textDim),
                ),
              ],
            ),
          ),
          if (!isThisDevice)
            IconButton(
              visualDensity: VisualDensity.compact,
              tooltip: 'Отвязать устройство',
              onPressed: onRevoke,
              icon: const Icon(
                Icons.link_off_rounded,
                size: 18,
                color: TelemetryColors.danger,
              ),
            ),
        ],
      ),
    );
  }
}

class _LanPeerCard extends StatelessWidget {
  final LanPeerInfo peer;
  final BridgeMetricsInfo? hostMetrics;
  final bool updating;
  final VoidCallback onUpdatePressed;

  const _LanPeerCard({
    required this.peer,
    required this.hostMetrics,
    required this.updating,
    required this.onUpdatePressed,
  });

  @override
  Widget build(BuildContext context) {
    final h = peer.health;
    final cleanName = TelemetryFormatters.cleanMachineName(peer.machineName);
    final statusColor = peer.isConnected ? TelemetryColors.live : TelemetryColors.textDim;
    final versionMismatch =
        h != null &&
        hostMetrics != null &&
        h.gitCommit.isNotEmpty &&
        hostMetrics!.gitCommit.isNotEmpty &&
        h.gitCommit != hostMetrics!.gitCommit;
    final statusParts = <String>[
      peer.isConnected ? 'Подключён' : 'Отключён',
      if (peer.latencyMs != null) '${peer.latencyMs} мс',
      if (peer.sessionCount > 0) '${peer.sessionCount} сес.',
    ];

    final healthParts = h == null
        ? const <String>[]
        : <String>[
            if (h.bridgeVersion.isNotEmpty) 'v${h.bridgeVersion}',
            if (h.gitCommit.isNotEmpty) h.gitCommit,
            '${h.rssMb.toStringAsFixed(0)} МБ RAM',
            _formatPeerUptime(h.uptimeSec),
            if (h.cloudflaredStatus.isNotEmpty) 'CF: ${h.cloudflaredStatus}',
          ];

    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: TelemetryColors.bgElevated,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(
          color: (h?.ramAlert == true)
              ? TelemetryColors.danger.withValues(alpha: 0.5)
              : (versionMismatch
                    ? TelemetryColors.warn.withValues(alpha: 0.45)
                    : TelemetryColors.border),
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 34,
                height: 34,
                decoration: BoxDecoration(
                  color: statusColor.withValues(alpha: peer.isConnected ? 0.14 : 0.08),
                  borderRadius: BorderRadius.circular(9),
                ),
                child: Icon(Icons.lan_rounded, size: 18, color: statusColor),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      cleanName,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700),
                    ),
                    const SizedBox(height: 1),
                    Text(
                      statusParts.join(' · '),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 11.5, color: statusColor),
                    ),
                  ],
                ),
              ),
              if (peer.isConnected && h != null && h.canRemoteUpdate)
                OutlinedButton.icon(
                  style: OutlinedButton.styleFrom(
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    minimumSize: const Size(0, 32),
                    padding: const EdgeInsets.symmetric(horizontal: 10),
                    textStyle: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600),
                  ),
                  onPressed: updating ? null : onUpdatePressed,
                  icon: updating
                      ? const SizedBox(
                          width: 12,
                          height: 12,
                          child: CircularProgressIndicator(strokeWidth: 1.8),
                        )
                      : const Icon(Icons.system_update_alt_rounded, size: 14),
                  label: const Text('Обновить мост'),
                ),
            ],
          ),
          if (peer.lanUrl.isNotEmpty) ...[
            const SizedBox(height: 5),
            Text(
              peer.lanUrl,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(
                fontFamily: 'monospace',
                fontSize: 11,
                color: TelemetryColors.textDim,
              ),
            ),
          ],
          if (h != null) ...[
            const SizedBox(height: 6),
            Text(
              healthParts.join(' · '),
              style: const TextStyle(
                fontFamily: 'monospace',
                fontSize: 11,
                color: TelemetryColors.textSecondary,
              ),
            ),
            if (versionMismatch || h.ramAlert) ...[
              const SizedBox(height: 6),
              Wrap(
                spacing: 6,
                runSpacing: 4,
                children: [
                  if (versionMismatch)
                    const _DeviceBadgeChip(
                      label: 'Версия отличается',
                      color: TelemetryColors.warn,
                      fillAlpha: 0.16,
                    ),
                  if (h.ramAlert)
                    const _DeviceBadgeChip(
                      label: 'RAM ALERT',
                      color: TelemetryColors.danger,
                      fillAlpha: 0.18,
                    ),
                ],
              ),
            ],
          ],
        ],
      ),
    );
  }
}

class _DeviceBadgeChip extends StatelessWidget {
  final String label;
  final Color color;
  final double fillAlpha;

  const _DeviceBadgeChip({
    required this.label,
    required this.color,
    required this.fillAlpha,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
      decoration: BoxDecoration(
        color: color.withValues(alpha: fillAlpha),
        borderRadius: BorderRadius.circular(99),
      ),
      child: Text(
        label,
        style: TextStyle(fontSize: 10, fontWeight: FontWeight.w700, color: color),
      ),
    );
  }
}
