import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../models/remote_models.dart';
import '../services/bridge_controller.dart';
import '../theme/telemetry_theme.dart';
import '../utils/media_and_formatters.dart';
import 'sheet_chrome.dart';

String _formatBridgeUptime(int totalSeconds) {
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

Future<void> showAgentEnvironmentSheet(BuildContext context, BridgeController ctrl) async {
  HapticFeedback.selectionClick();
  ctrl.refreshAgentEnvironment();
  ctrl.refreshHostTelemetry();
  ctrl.requestBridgeMetrics();
  await showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    builder: (ctx) => DefaultTabController(
      length: 4,
      child: ListenableBuilder(
        listenable: ctrl,
        builder: (ctx, _) {
          final env = ctrl.agentEnvironment;
          final telem = ctrl.hostTelemetry;
          final metrics = ctrl.bridgeMetrics;
          return DraggableScrollableSheet(
            expand: false,
            initialChildSize: 0.78,
            maxChildSize: 0.95,
            builder: (_, scrollCtrl) => Padding(
              padding: const EdgeInsets.fromLTRB(18, 12, 18, 18),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const SheetDragHandle(),
                  const SizedBox(height: 10),
                  Row(
                    children: [
                      const Icon(Icons.memory_rounded, size: 19, color: TelemetryColors.accentBright),
                      const SizedBox(width: 8),
                      const Expanded(
                        child: Text(
                          'Среда агента и хост Mac',
                          style: TextStyle(fontSize: 16.5, fontWeight: FontWeight.w700),
                        ),
                      ),
                      IconButton(
                        onPressed: () {
                          ctrl.refreshAgentEnvironment();
                          ctrl.refreshHostTelemetry();
                          ctrl.requestBridgeMetrics();
                        },
                        icon: const Icon(Icons.refresh_rounded, size: 19),
                      ),
                    ],
                  ),
                  if (telem != null) ...[
                    const SizedBox(height: 6),
                    Container(
                      padding: const EdgeInsets.all(10),
                      decoration: BoxDecoration(
                        color: TelemetryColors.bgElevated,
                        borderRadius: BorderRadius.circular(12),
                        border: Border.all(color: TelemetryColors.border),
                      ),
                      child: Wrap(
                        spacing: 12,
                        runSpacing: 6,
                        children: [
                          _StatChip('CPU', '${telem.cpuPercent}% (${telem.cpuCount} ядер)'),
                          _StatChip(
                            'RAM',
                            '${(telem.usedMemBytes / (1024 * 1024 * 1024)).toStringAsFixed(1)} / ${(telem.totalMemBytes / (1024 * 1024 * 1024)).toStringAsFixed(0)} ГБ (${telem.memPercent}%)',
                          ),
                          if (telem.batteryPercent != null)
                            _StatChip(
                              'Батарея',
                              '${telem.batteryPercent}%${telem.batteryCharging ? ' ⚡' : ''}',
                            ),
                          if (telem.macAddresses.isNotEmpty)
                            _StatChip('MAC (WoL)', telem.macAddresses.first),
                        ],
                      ),
                    ),
                  ],
                  if (metrics != null) ...[
                    const SizedBox(height: 6),
                    _BridgeMetricsCard(metrics: metrics),
                  ],
                  const SizedBox(height: 8),
                  TabBar(
                    isScrollable: true,
                    tabAlignment: TabAlignment.start,
                    tabs: [
                      Tab(text: 'MCP (${env?.mcpServers.length ?? 0})'),
                      Tab(text: 'Скиллы (${env?.skills.length ?? 0})'),
                      Tab(text: 'Плагины (${env?.plugins.length ?? 0})'),
                      Tab(text: 'Правила (${env?.rules.length ?? 0})'),
                    ],
                  ),
                  const SizedBox(height: 8),
                  Expanded(
                    child: (ctrl.loadingEnvironment && env == null)
                        ? const Center(child: CircularProgressIndicator())
                        : TabBarView(
                            children: [
                              _EnvList(
                                items: (env?.mcpServers ?? const [])
                                    .map(
                                      (m) => (
                                        title: m.name,
                                        subtitle: '${m.transport} · ${m.command}',
                                        badge: m.disabled ? 'Выкл' : 'Активен',
                                        color: m.disabled
                                            ? TelemetryColors.textDim
                                            : TelemetryColors.live,
                                      ),
                                    )
                                    .toList(),
                                emptyText: 'MCP-серверы не настроены.',
                              ),
                              _EnvList(
                                items: (env?.skills ?? const [])
                                    .map(
                                      (s) => (
                                        title: s.name,
                                        subtitle: s.description.isNotEmpty ? s.description : s.id,
                                        badge: s.source,
                                        color: TelemetryColors.cyan,
                                      ),
                                    )
                                    .toList(),
                                emptyText: 'Скиллы не найдены.',
                              ),
                              _EnvList(
                                items: (env?.plugins ?? const [])
                                    .map(
                                      (p) => (
                                        title: p.name,
                                        subtitle: p.description.isNotEmpty
                                            ? p.description
                                            : 'Скиллов: ${p.skillsCount}',
                                        badge: p.version.isNotEmpty ? 'v${p.version}' : 'plugin',
                                        color: TelemetryColors.accentBright,
                                      ),
                                    )
                                    .toList(),
                                emptyText: 'Плагины не найдены.',
                              ),
                              _EnvList(
                                items: (env?.rules ?? const [])
                                    .map(
                                      (r) => (
                                        title: r.name,
                                        subtitle: formatBytesLabel(r.sizeBytes, kbFractionDigits: 1),
                                        badge: 'rule',
                                        color: TelemetryColors.warn,
                                      ),
                                    )
                                    .toList(),
                                emptyText: 'Правила не найдены.',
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
    ),
  );
}

class _BridgeMetricsCard extends StatelessWidget {
  final BridgeMetricsInfo metrics;
  const _BridgeMetricsCard({required this.metrics});

  @override
  Widget build(BuildContext context) {
    final versionParts = <String>[
      if (metrics.bridgeVersion.trim().isNotEmpty) 'v${metrics.bridgeVersion.trim()}',
      if (metrics.gitCommit.trim().isNotEmpty) metrics.gitCommit.trim(),
    ];
    final versionLabel = versionParts.join(' · ');
    final cfStatus = metrics.cloudflaredStatus.trim();
    final cfLabel = metrics.cloudflaredPid != null
        ? '${cfStatus.isNotEmpty ? cfStatus : 'active'} · PID ${metrics.cloudflaredPid}'
        : (cfStatus.isNotEmpty ? cfStatus : 'off');
    final mdnsLabel = metrics.mdnsPid != null ? 'PID ${metrics.mdnsPid}' : '—';

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: TelemetryColors.bgElevated,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(
          color: metrics.ramAlertActive
              ? TelemetryColors.danger.withValues(alpha: 0.55)
              : TelemetryColors.border,
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              const Icon(Icons.monitor_heart_outlined, size: 14, color: TelemetryColors.cyan),
              const SizedBox(width: 6),
              const Text(
                'Состояние Bridge',
                style: TextStyle(
                  fontSize: 12,
                  fontWeight: FontWeight.w700,
                  color: TelemetryColors.textPrimary,
                ),
              ),
              if (versionLabel.isNotEmpty) ...[
                const Spacer(),
                Text(
                  versionLabel,
                  style: const TextStyle(
                    fontFamily: 'monospace',
                    fontSize: 10.5,
                    color: TelemetryColors.textDim,
                  ),
                ),
              ],
            ],
          ),
          if (metrics.ramAlertActive) ...[
            const SizedBox(height: 6),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
              decoration: BoxDecoration(
                color: TelemetryColors.danger.withValues(alpha: 0.16),
                borderRadius: BorderRadius.circular(8),
                border: Border.all(color: TelemetryColors.danger.withValues(alpha: 0.55)),
              ),
              child: Row(
                children: [
                  const Icon(
                    Icons.warning_amber_rounded,
                    size: 14,
                    color: TelemetryColors.danger,
                  ),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      'RAM ALERT: ${metrics.ramAlertRssMb.toStringAsFixed(0)} МБ (порог ${metrics.ramAlertThresholdMb} МБ)',
                      style: const TextStyle(
                        fontFamily: 'monospace',
                        fontSize: 11,
                        fontWeight: FontWeight.w700,
                        color: TelemetryColors.danger,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ],
          const SizedBox(height: 6),
          Wrap(
            spacing: 12,
            runSpacing: 5,
            children: [
              _StatChip('RSS', formatBytesLabel(metrics.rssBytes)),
              _StatChip('V8 Heap', formatBytesLabel(metrics.heapUsedBytes)),
              _StatChip(
                'Hot LRU',
                '${metrics.hotSessions}/${metrics.maxHotSessions} (из ${metrics.cachedSessions})',
              ),
              _StatChip('Watchers', '${metrics.activeFsWatchers}'),
              _StatChip('dns-sd', mdnsLabel),
              _StatChip('cloudflared', cfLabel),
              _StatChip('Uptime', _formatBridgeUptime(metrics.uptimeSec)),
            ],
          ),
        ],
      ),
    );
  }
}

class _StatChip extends StatelessWidget {
  final String label;
  final String value;
  const _StatChip(this.label, this.value);

  @override
  Widget build(BuildContext context) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Text(
          '$label: ',
          style: const TextStyle(fontSize: 11.5, color: TelemetryColors.textDim),
        ),
        Text(
          value,
          style: const TextStyle(
            fontFamily: 'monospace',
            fontSize: 11.5,
            fontWeight: FontWeight.w700,
            color: TelemetryColors.textPrimary,
          ),
        ),
      ],
    );
  }
}

class _EnvList extends StatelessWidget {
  final List<({String title, String subtitle, String badge, Color color})> items;
  final String emptyText;

  const _EnvList({required this.items, required this.emptyText});

  @override
  Widget build(BuildContext context) {
    if (items.isEmpty) {
      return Center(
        child: Text(emptyText, style: const TextStyle(color: TelemetryColors.textSecondary)),
      );
    }
    return ListView.separated(
      itemCount: items.length,
      separatorBuilder: (_, _) => const SizedBox(height: 6),
      itemBuilder: (_, idx) {
        final item = items[idx];
        return Container(
          padding: const EdgeInsets.all(11),
          decoration: BoxDecoration(
            color: TelemetryColors.bgElevated,
            borderRadius: BorderRadius.circular(11),
            border: Border.all(color: TelemetryColors.border),
          ),
          child: Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      item.title,
                      style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700),
                    ),
                    if (item.subtitle.isNotEmpty) ...[
                      const SizedBox(height: 3),
                      Text(
                        item.subtitle,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontSize: 11.5,
                          color: TelemetryColors.textSecondary,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
              const SizedBox(width: 8),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                decoration: BoxDecoration(
                  color: item.color.withValues(alpha: 0.14),
                  borderRadius: BorderRadius.circular(6),
                ),
                child: Text(
                  item.badge,
                  style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w700, color: item.color),
                ),
              ),
            ],
          ),
        );
      },
    );
  }
}
