import 'package:flutter/material.dart';

import '../models/remote_models.dart';
import '../theme/telemetry_theme.dart';
import 'markdown_view.dart';

class LiveAgentWorkingCard extends StatefulWidget {
  final String activity;

  const LiveAgentWorkingCard({super.key, required this.activity});

  @override
  State<LiveAgentWorkingCard> createState() => _LiveAgentWorkingCardState();
}

class _LiveAgentWorkingCardState extends State<LiveAgentWorkingCard>
    with SingleTickerProviderStateMixin {
  late final AnimationController _pulseCtrl;

  @override
  void initState() {
    super.initState();
    _pulseCtrl = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 1100),
      value: 1.0,
    );
    if (!isFlutterTestRuntime) {
      _pulseCtrl.repeat(reverse: true);
    }
  }

  @override
  void dispose() {
    _pulseCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
      decoration: BoxDecoration(
        color: TelemetryColors.bgPanel,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: TelemetryColors.live.withValues(alpha: 0.35)),
      ),
      child: Row(
        children: [
          FadeTransition(
            opacity: Tween<double>(begin: 0.35, end: 1.0).animate(_pulseCtrl),
            child: Container(
              width: 8,
              height: 8,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: TelemetryColors.live,
                boxShadow: [
                  BoxShadow(
                    color: TelemetryColors.live.withValues(alpha: 0.65),
                    blurRadius: 8,
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              'Агент работает: ${widget.activity}',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(
                fontSize: 12.5,
                fontWeight: FontWeight.w600,
                color: TelemetryColors.live,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class LiveStreamPreviewCard extends StatelessWidget {
  final LiveStreamState stream;
  final String activity;

  const LiveStreamPreviewCard({
    super.key,
    required this.stream,
    required this.activity,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: TelemetryColors.bgPanel,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: TelemetryColors.live.withValues(alpha: 0.45)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 8,
                height: 8,
                decoration: const BoxDecoration(
                  shape: BoxShape.circle,
                  color: TelemetryColors.live,
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  stream.lastTool.isNotEmpty
                      ? 'В реальном времени: ${stream.lastTool}'
                      : (activity.isNotEmpty ? 'Поток: $activity' : 'Агент отвечает…'),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w700,
                    color: TelemetryColors.live,
                  ),
                ),
              ),
            ],
          ),
          if (stream.thinking.isNotEmpty) ...[
            const SizedBox(height: 8),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(9),
              decoration: BoxDecoration(
                color: TelemetryColors.bgElevated,
                borderRadius: BorderRadius.circular(9),
                border: Border.all(color: TelemetryColors.border),
              ),
              child: Text(
                stream.thinking.trim(),
                maxLines: 8,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  fontSize: 12,
                  fontStyle: FontStyle.italic,
                  color: TelemetryColors.textSecondary,
                  height: 1.38,
                ),
              ),
            ),
          ],
          if (stream.message.isNotEmpty) ...[
            const SizedBox(height: 8),
            MarkdownBodyView(
              data: stream.message.trim(),
              fontSize: 14,
            ),
          ],
        ],
      ),
    );
  }
}
