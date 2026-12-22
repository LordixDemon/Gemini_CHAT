import 'package:flutter/material.dart';

import '../theme/telemetry_theme.dart';

class SheetDragHandle extends StatelessWidget {
  const SheetDragHandle({super.key});

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Container(
        width: 36,
        height: 4,
        decoration: BoxDecoration(
          color: TelemetryColors.borderStrong,
          borderRadius: BorderRadius.circular(99),
        ),
      ),
    );
  }
}

class CompactHeaderChip extends StatelessWidget {
  final IconData icon;
  final Color iconColor;
  final String label;
  final Color labelColor;
  final FontWeight fontWeight;
  final String? fontFamily;
  final Color? fillColor;
  final Color? borderColor;
  final IconData? trailingIcon;
  final Color? trailingColor;
  final VoidCallback? onTap;
  final String? tooltip;

  const CompactHeaderChip({
    super.key,
    required this.icon,
    required this.iconColor,
    required this.label,
    this.labelColor = TelemetryColors.textSecondary,
    this.fontWeight = FontWeight.w600,
    this.fontFamily,
    this.fillColor,
    this.borderColor,
    this.trailingIcon,
    this.trailingColor,
    this.onTap,
    this.tooltip,
  });

  @override
  Widget build(BuildContext context) {
    Widget chip = InkWell(
      borderRadius: BorderRadius.circular(8),
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
        decoration: BoxDecoration(
          color: fillColor ?? TelemetryColors.bgElevated,
          borderRadius: BorderRadius.circular(8),
          border: Border.all(color: borderColor ?? TelemetryColors.border),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 12.5, color: iconColor),
            const SizedBox(width: 4),
            Text(
              label,
              style: TextStyle(
                fontFamily: fontFamily,
                fontSize: 11.5,
                fontWeight: fontWeight,
                color: labelColor,
              ),
            ),
            if (trailingIcon != null) ...[
              const SizedBox(width: 2),
              Icon(
                trailingIcon,
                size: 14,
                color: trailingColor ?? TelemetryColors.textDim,
              ),
            ],
          ],
        ),
      ),
    );
    if (tooltip != null && tooltip!.isNotEmpty) {
      chip = Tooltip(message: tooltip!, child: chip);
    }
    return chip;
  }
}
