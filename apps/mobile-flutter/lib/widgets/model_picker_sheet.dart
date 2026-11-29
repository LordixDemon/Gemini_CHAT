import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../models/remote_models.dart';
import '../services/bridge_controller.dart';
import '../theme/telemetry_theme.dart';

Future<void> showModelPickerSheet(
  BuildContext context,
  BridgeController ctrl, {
  String? currentSessionModel,
  VoidCallback? onStartNewChatWithModel,
}) async {
  HapticFeedback.selectionClick();
  if (ctrl.availableModels.isEmpty) {
    ctrl.refreshModels();
  }
  await showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    backgroundColor: TelemetryColors.bgPanel,
    builder: (ctx) => _ModelPickerSheetBody(
      controller: ctrl,
      currentSessionModel: currentSessionModel ?? '',
      onStartNewChatWithModel: onStartNewChatWithModel,
    ),
  );
}

class _ModelPickerSheetBody extends StatefulWidget {
  final BridgeController controller;
  final String currentSessionModel;
  final VoidCallback? onStartNewChatWithModel;

  const _ModelPickerSheetBody({
    required this.controller,
    required this.currentSessionModel,
    this.onStartNewChatWithModel,
  });

  @override
  State<_ModelPickerSheetBody> createState() => _ModelPickerSheetBodyState();
}

class _ModelPickerSheetBodyState extends State<_ModelPickerSheetBody> {
  final _searchCtrl = TextEditingController();
  String _query = '';
  late String _draftBaseId;
  late String _draftEffort;

  @override
  void initState() {
    super.initState();
    final initialModel = widget.currentSessionModel.trim().isNotEmpty
        ? widget.currentSessionModel.trim()
        : widget.controller.effectiveActiveModel;
    final split = splitModelIdAndEffort(initialModel);
    _draftBaseId = split.baseId;
    _draftEffort = split.effort.isNotEmpty ? split.effort : 'high';
  }

  @override
  void dispose() {
    _searchCtrl.dispose();
    super.dispose();
  }

  List<ModelFamily> _familiesWithDefaults(BridgeController ctrl) {
    final raw = ctrl.availableModels.isNotEmpty
        ? ctrl.availableModels
        : const [
            ModelOption(id: '', label: 'Авто (по умолчанию)', group: 'Режимы'),
            ModelOption(id: 'pro', label: 'Pro (мощная)', group: 'Режимы'),
            ModelOption(id: 'flash', label: 'Flash (быстрая)', group: 'Режимы'),
            ModelOption(id: 'flash_lite', label: 'Flash Lite (лёгкая)', group: 'Режимы'),
          ];
    return groupModelsIntoFamilies(raw);
  }

  void _applyModel(BuildContext ctx, BridgeController ctrl, String resolvedId) {
    final activeId = ctrl.activeConversationId;
    if (activeId != null && activeId.isNotEmpty) {
      ctrl.setSessionModel(resolvedId, conversationId: activeId);
    } else {
      ctrl.setDefaultModel(resolvedId);
    }
    Navigator.pop(ctx);
  }

  @override
  Widget build(BuildContext context) {
    final ctrl = widget.controller;
    final maxH = MediaQuery.of(context).size.height * 0.84;
    final inExistingChat = ctrl.activeConversationId != null && ctrl.activeConversationId!.isNotEmpty;

    return SafeArea(
      child: ConstrainedBox(
        constraints: BoxConstraints(maxHeight: maxH),
        child: ListenableBuilder(
          listenable: ctrl,
          builder: (ctx, _) {
            final families = _familiesWithDefaults(ctrl);
            final selectedFamily = families.firstWhere(
              (f) => f.baseId == _draftBaseId,
              orElse: () => families.first,
            );
            final resolvedId = resolveFamilyModelId(selectedFamily, _draftEffort);
            final q = _query.trim().toLowerCase();
            final filtered = q.isEmpty
                ? families
                : families
                      .where(
                        (f) =>
                            f.displayName.toLowerCase().contains(q) ||
                            f.baseId.toLowerCase().contains(q) ||
                            f.group.toLowerCase().contains(q),
                      )
                      .toList();

            return Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(20, 14, 12, 8),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Center(
                        child: Container(
                          width: 36,
                          height: 4,
                          decoration: BoxDecoration(
                            color: TelemetryColors.borderStrong,
                            borderRadius: BorderRadius.circular(99),
                          ),
                        ),
                      ),
                      const SizedBox(height: 12),
                      Row(
                        children: [
                          const Expanded(
                            child: Text(
                              'Модель и мышление',
                              style: TextStyle(
                                fontSize: 17,
                                fontWeight: FontWeight.w700,
                                letterSpacing: -0.3,
                              ),
                            ),
                          ),
                          IconButton(
                            tooltip: 'Обновить список моделей с Mac',
                            onPressed: () {
                              HapticFeedback.selectionClick();
                              ctrl.refreshModels();
                            },
                            icon: const Icon(
                              Icons.refresh_rounded,
                              size: 20,
                              color: TelemetryColors.textSecondary,
                            ),
                          ),
                        ],
                      ),
                      if ((widget.currentSessionModel.trim().isNotEmpty
                              ? widget.currentSessionModel.trim()
                              : ctrl.effectiveActiveModel)
                          .isNotEmpty) ...[
                        const SizedBox(height: 2),
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                          decoration: BoxDecoration(
                            color: TelemetryColors.bgElevated,
                            borderRadius: BorderRadius.circular(9),
                            border: Border.all(color: TelemetryColors.border),
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              const Icon(
                                Icons.auto_awesome_outlined,
                                size: 13,
                                color: TelemetryColors.accentBright,
                              ),
                              const SizedBox(width: 6),
                              Flexible(
                                child: Text(
                                  'Текущая: ${ctrl.formatModelCompactPill(widget.currentSessionModel.trim().isNotEmpty ? widget.currentSessionModel.trim() : ctrl.effectiveActiveModel)}',
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(
                                    fontSize: 12,
                                    fontWeight: FontWeight.w600,
                                    color: TelemetryColors.textSecondary,
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ),
                      ],
                      const SizedBox(height: 8),
                      const Text(
                        'Уровень мышления (Thinking)',
                        style: TextStyle(
                          fontSize: 11.5,
                          fontWeight: FontWeight.w700,
                          color: TelemetryColors.textSecondary,
                        ),
                      ),
                      const SizedBox(height: 7),
                      Row(
                        children: [
                          for (var i = 0; i < modelEffortOrder.length; i++) ...[
                            if (i > 0) const SizedBox(width: 6),
                            Builder(
                              builder: (_) {
                                final eff = modelEffortOrder[i];
                                final supported = !selectedFamily.supportsEffort ||
                                    selectedFamily.efforts.containsKey(eff);
                                final active = selectedFamily.supportsEffort
                                    ? splitModelIdAndEffort(resolvedId).effort == eff
                                    : eff == _draftEffort;
                                return Expanded(
                                  child: InkWell(
                                    borderRadius: BorderRadius.circular(10),
                                    onTap: supported
                                        ? () {
                                            HapticFeedback.selectionClick();
                                            setState(() => _draftEffort = eff);
                                          }
                                        : null,
                                    child: Container(
                                      padding: const EdgeInsets.symmetric(vertical: 8),
                                      alignment: Alignment.center,
                                      decoration: BoxDecoration(
                                        color: active
                                            ? TelemetryColors.cyan.withValues(alpha: 0.18)
                                            : TelemetryColors.bgElevated,
                                        borderRadius: BorderRadius.circular(10),
                                        border: Border.all(
                                          color: active
                                              ? TelemetryColors.cyan.withValues(alpha: 0.65)
                                              : TelemetryColors.border,
                                        ),
                                      ),
                                      child: Text(
                                        effortDisplayLabel(eff),
                                        style: TextStyle(
                                          fontSize: 12.5,
                                          fontWeight: active ? FontWeight.w700 : FontWeight.w500,
                                          color: !supported
                                              ? TelemetryColors.textDim.withValues(alpha: 0.45)
                                              : active
                                                  ? TelemetryColors.cyan
                                                  : TelemetryColors.textPrimary,
                                        ),
                                      ),
                                    ),
                                  ),
                                );
                              },
                            ),
                          ],
                        ],
                      ),
                      if (!selectedFamily.supportsEffort && selectedFamily.baseId.isNotEmpty)
                        const Padding(
                          padding: EdgeInsets.only(top: 5),
                          child: Text(
                            'Эта модель использует фиксированный уровень мышления.',
                            style: TextStyle(fontSize: 11, color: TelemetryColors.textDim),
                          ),
                        ),
                      if (families.length > 10) ...[
                        const SizedBox(height: 10),
                        SizedBox(
                          height: 36,
                          child: TextField(
                            controller: _searchCtrl,
                            onChanged: (v) => setState(() => _query = v),
                            style: const TextStyle(fontSize: 13.5),
                            decoration: InputDecoration(
                              hintText: 'Поиск модели…',
                              prefixIcon: const Icon(
                                Icons.search_rounded,
                                size: 17,
                                color: TelemetryColors.textDim,
                              ),
                              suffixIcon: _query.isEmpty
                                  ? null
                                  : IconButton(
                                      visualDensity: VisualDensity.compact,
                                      padding: EdgeInsets.zero,
                                      onPressed: () {
                                        _searchCtrl.clear();
                                        setState(() => _query = '');
                                      },
                                      icon: const Icon(
                                        Icons.close_rounded,
                                        size: 16,
                                        color: TelemetryColors.textDim,
                                      ),
                                    ),
                              contentPadding: const EdgeInsets.symmetric(horizontal: 10),
                            ),
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                Flexible(
                  child: ListView(
                    shrinkWrap: true,
                    padding: const EdgeInsets.fromLTRB(16, 2, 16, 8),
                    children: [
                      if (filtered.isEmpty)
                        const Padding(
                          padding: EdgeInsets.symmetric(vertical: 20),
                          child: Center(
                            child: Text(
                              'Модели не найдены',
                              style: TextStyle(color: TelemetryColors.textSecondary),
                            ),
                          ),
                        )
                      else
                        for (final fam in filtered)
                          Padding(
                            padding: const EdgeInsets.only(bottom: 6),
                            child: Material(
                              color: selectedFamily.baseId == fam.baseId
                                  ? TelemetryColors.accent.withValues(alpha: 0.14)
                                  : TelemetryColors.bgElevated,
                              borderRadius: BorderRadius.circular(12),
                              child: InkWell(
                                borderRadius: BorderRadius.circular(12),
                                onTap: () {
                                  HapticFeedback.lightImpact();
                                  setState(() => _draftBaseId = fam.baseId);
                                },
                                child: Container(
                                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                                  decoration: BoxDecoration(
                                    borderRadius: BorderRadius.circular(12),
                                    border: Border.all(
                                      color: selectedFamily.baseId == fam.baseId
                                          ? TelemetryColors.accent.withValues(alpha: 0.55)
                                          : TelemetryColors.border,
                                    ),
                                  ),
                                  child: Row(
                                    children: [
                                      Expanded(
                                        child: Text(
                                          fam.displayName,
                                          style: TextStyle(
                                            fontSize: 13.5,
                                            fontWeight: selectedFamily.baseId == fam.baseId
                                                ? FontWeight.w700
                                                : FontWeight.w500,
                                          ),
                                        ),
                                      ),
                                      if (fam.effortSummary.isNotEmpty)
                                        Container(
                                          padding: const EdgeInsets.symmetric(
                                            horizontal: 7,
                                            vertical: 2,
                                          ),
                                          decoration: BoxDecoration(
                                            color: TelemetryColors.bgPanel,
                                            borderRadius: BorderRadius.circular(6),
                                            border: Border.all(color: TelemetryColors.border),
                                          ),
                                          child: Text(
                                            fam.effortSummary,
                                            style: const TextStyle(
                                              fontSize: 10.5,
                                              color: TelemetryColors.textSecondary,
                                            ),
                                          ),
                                        ),
                                      if (selectedFamily.baseId == fam.baseId) ...[
                                        const SizedBox(width: 8),
                                        const Icon(
                                          Icons.check_circle_rounded,
                                          size: 18,
                                          color: TelemetryColors.accentBright,
                                        ),
                                      ],
                                    ],
                                  ),
                                ),
                              ),
                            ),
                          ),
                    ],
                  ),
                ),
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 4, 16, 14),
                  child: Row(
                    children: [
                      if (inExistingChat && widget.onStartNewChatWithModel != null) ...[
                        Expanded(
                          child: SizedBox(
                            height: 44,
                            child: OutlinedButton.icon(
                              onPressed: () {
                                HapticFeedback.mediumImpact();
                                ctrl.setDefaultModel(resolvedId);
                                ctrl.setNewChatTurbo(true);
                                Navigator.pop(ctx);
                                widget.onStartNewChatWithModel!();
                              },
                              icon: const Icon(Icons.bolt_rounded, size: 17, color: TelemetryColors.live),
                              label: const Text('Новый Турбо'),
                            ),
                          ),
                        ),
                        const SizedBox(width: 8),
                      ],
                      Expanded(
                        child: SizedBox(
                          height: 44,
                          child: FilledButton.icon(
                            onPressed: () {
                              HapticFeedback.mediumImpact();
                              _applyModel(ctx, ctrl, resolvedId);
                            },
                            icon: const Icon(Icons.check_rounded, size: 18),
                            label: Text(
                              inExistingChat
                                  ? 'Применить (${ctrl.formatModelBaseName(resolvedId)})'
                                  : 'Выбрать',
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            );
          },
        ),
      ),
    );
  }
}
