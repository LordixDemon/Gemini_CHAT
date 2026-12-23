import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../services/bridge_controller.dart';
import '../theme/telemetry_theme.dart';
import 'sheet_chrome.dart';

Future<String?> showSessionHandoffSheet(
  BuildContext context, {
  required BridgeController ctrl,
  required String sourceConversationId,
  String? preselectedArtifactFileName,
}) async {
  HapticFeedback.selectionClick();
  return showModalBottomSheet<String>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    builder: (ctx) => _SessionHandoffSheetBody(
      controller: ctrl,
      sourceConversationId: sourceConversationId,
      preselectedArtifactFileName: preselectedArtifactFileName,
    ),
  );
}

class _SessionHandoffSheetBody extends StatefulWidget {
  final BridgeController controller;
  final String sourceConversationId;
  final String? preselectedArtifactFileName;

  const _SessionHandoffSheetBody({
    required this.controller,
    required this.sourceConversationId,
    this.preselectedArtifactFileName,
  });

  @override
  State<_SessionHandoffSheetBody> createState() => _SessionHandoffSheetBodyState();
}

class _SessionHandoffSheetBodyState extends State<_SessionHandoffSheetBody> {
  final _extraPromptCtrl = TextEditingController();
  final _remoteWorkspaceCtrl = TextEditingController();
  late String _selectedPeerId;
  String _selectedWorkspace = '';
  bool _includeSummary = true;
  bool _includeGitPatch = false;
  bool _turbo = true;
  late final Set<String> _selectedArtifacts;
  late final List<String> _availableArtifacts;
  bool _submitting = false;
  String? _errorMessage;

  @override
  void initState() {
    super.initState();
    final ctrl = widget.controller;
    final currentSess = ctrl.sessions
        .where((s) => s.id == widget.sourceConversationId)
        .firstOrNull;
    final connectedPeers = ctrl.connectedLanPeers;
    if (connectedPeers.isNotEmpty && currentSess?.isRemotePeer != true) {
      _selectedPeerId = connectedPeers.first.peerId;
    } else {
      _selectedPeerId = '';
    }

    final mdNames = <String>[
      for (final a in ctrl.activeArtifacts)
        if (!a.isImage && a.fileName.toLowerCase().endsWith('.md')) a.fileName,
    ];
    final pre = widget.preselectedArtifactFileName?.trim() ?? '';
    if (pre.isNotEmpty && !mdNames.contains(pre)) {
      mdNames.insert(0, pre);
    }
    _availableArtifacts = mdNames;
    _selectedArtifacts = <String>{
      if (pre.isNotEmpty) pre,
    };
  }

  @override
  void dispose() {
    _extraPromptCtrl.dispose();
    _remoteWorkspaceCtrl.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_submitting) return;
    HapticFeedback.lightImpact();
    setState(() {
      _submitting = true;
      _errorMessage = null;
    });
    final targetWs = _selectedPeerId.isEmpty
        ? _selectedWorkspace.trim()
        : _remoteWorkspaceCtrl.text.trim();
    final res = await widget.controller.handoffSession(
      sourceConversationId: widget.sourceConversationId,
      targetPeerId: _selectedPeerId,
      targetWorkspace: targetWs,
      includeSummary: _includeSummary,
      artifactFileNames: _selectedArtifacts.toList(),
      includeGitPatch: _includeGitPatch,
      extraPrompt: _extraPromptCtrl.text.trim(),
      turbo: _turbo,
    );
    if (!mounted) return;
    if (res != null && res['ok'] == true) {
      final targetId = (res['targetConversationId'] ?? '').toString().trim();
      if (targetId.isNotEmpty) {
        widget.controller.openSession(targetId);
        Navigator.of(context).pop(targetId);
        return;
      }
      setState(() {
        _submitting = false;
        _errorMessage = 'Сервер не вернул идентификатор нового чата.';
      });
      return;
    }
    setState(() {
      _submitting = false;
      _errorMessage =
          (res?['error'] ??
                  res?['message'] ??
                  'Не удалось перебросить чат. Проверьте связь с целевым ПК.')
              .toString();
    });
  }

  @override
  Widget build(BuildContext context) {
    final ctrl = widget.controller;
    final bottomInset = MediaQuery.viewInsetsOf(context).bottom;
    final hostName = TelemetryFormatters.cleanMachineName(
      ctrl.activeMachine?.machineName ?? 'Этот ПК',
    );
    final connectedPeers = ctrl.connectedLanPeers;
    final localWorkspaces = ctrl.workspaces
        .where((ws) => ws.isDefault || ws.isOpenInHost || !ws.name.startsWith('.'))
        .toList();

    return Padding(
      padding: EdgeInsets.fromLTRB(18, 12, 18, 18 + bottomInset),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const SheetDragHandle(),
            const SizedBox(height: 12),
            Row(
              children: [
                const Icon(
                  Icons.swap_horiz_rounded,
                  size: 20,
                  color: TelemetryColors.accentBright,
                ),
                const SizedBox(width: 8),
                const Expanded(
                  child: Text(
                    'Перебросить чат на другой ПК',
                    style: TextStyle(fontSize: 16.5, fontWeight: FontWeight.w700),
                  ),
                ),
                IconButton(
                  visualDensity: VisualDensity.compact,
                  onPressed: _submitting ? null : () => Navigator.of(context).pop(),
                  icon: const Icon(Icons.close_rounded, size: 20),
                ),
              ],
            ),
            const SizedBox(height: 10),
            const Text(
              'ЦЕЛЕВАЯ МАШИНА',
              style: TextStyle(
                fontSize: 11,
                fontWeight: FontWeight.w700,
                letterSpacing: 0.8,
                color: TelemetryColors.textDim,
              ),
            ),
            const SizedBox(height: 8),
            _TargetMachineTile(
              selected: _selectedPeerId.isEmpty,
              icon: Icons.laptop_mac_rounded,
              title: hostName,
              subtitle: 'Текущий локальный хост',
              accent: TelemetryColors.cyan,
              onTap: _submitting
                  ? null
                  : () => setState(() {
                      _selectedPeerId = '';
                    }),
            ),
            for (final peer in connectedPeers) ...[
              const SizedBox(height: 6),
              _TargetMachineTile(
                selected: _selectedPeerId == peer.peerId,
                icon: Icons.lan_rounded,
                title: TelemetryFormatters.cleanMachineName(peer.machineName),
                subtitle: peer.lanUrl.isNotEmpty ? peer.lanUrl : 'LAN пир (подключён)',
                accent: TelemetryColors.live,
                onTap: _submitting
                    ? null
                    : () => setState(() {
                        _selectedPeerId = peer.peerId;
                      }),
              ),
            ],
            const SizedBox(height: 12),
            const Text(
              'ЦЕЛЕВОЙ WORKSPACE (НЕОБЯЗАТЕЛЬНО)',
              style: TextStyle(
                fontSize: 11,
                fontWeight: FontWeight.w700,
                letterSpacing: 0.8,
                color: TelemetryColors.textDim,
              ),
            ),
            const SizedBox(height: 6),
            if (_selectedPeerId.isEmpty)
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: [
                  ChoiceChip(
                    label: const Text('По умолчанию'),
                    selected: _selectedWorkspace.isEmpty,
                    onSelected: _submitting
                        ? null
                        : (_) => setState(() => _selectedWorkspace = ''),
                  ),
                  for (final ws in localWorkspaces)
                    ChoiceChip(
                      label: Text(ws.name),
                      selected: _selectedWorkspace == ws.path,
                      onSelected: _submitting
                          ? null
                          : (_) => setState(() => _selectedWorkspace = ws.path),
                    ),
                ],
              )
            else
              TextField(
                controller: _remoteWorkspaceCtrl,
                enabled: !_submitting,
                decoration: const InputDecoration(
                  hintText: 'Путь проекта на целевом ПК (или пусто для авто)',
                  prefixIcon: Icon(Icons.folder_outlined, size: 18),
                ),
              ),
            const SizedBox(height: 10),
            CheckboxListTile(
              contentPadding: EdgeInsets.zero,
              dense: true,
              controlAffinity: ListTileControlAffinity.leading,
              title: const Text('Включить саммари чата', style: TextStyle(fontSize: 13.5)),
              value: _includeSummary,
              onChanged: _submitting
                  ? null
                  : (v) => setState(() => _includeSummary = v ?? true),
            ),
            CheckboxListTile(
              contentPadding: EdgeInsets.zero,
              dense: true,
              controlAffinity: ListTileControlAffinity.leading,
              title: const Text(
                'Приложить Git-патч (git diff HEAD)',
                style: TextStyle(fontSize: 13.5),
              ),
              value: _includeGitPatch,
              onChanged: _submitting
                  ? null
                  : (v) => setState(() => _includeGitPatch = v ?? false),
            ),
            if (_availableArtifacts.isNotEmpty) ...[
              const SizedBox(height: 6),
              const Text(
                'АРТЕФАКТЫ (.MD)',
                style: TextStyle(
                  fontSize: 11,
                  fontWeight: FontWeight.w700,
                  letterSpacing: 0.8,
                  color: TelemetryColors.textDim,
                ),
              ),
              const SizedBox(height: 6),
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: [
                  for (final name in _availableArtifacts)
                    FilterChip(
                      avatar: const Icon(Icons.article_outlined, size: 15),
                      label: Text(name),
                      selected: _selectedArtifacts.contains(name),
                      onSelected: _submitting
                          ? null
                          : (sel) => setState(() {
                              if (sel) {
                                _selectedArtifacts.add(name);
                              } else {
                                _selectedArtifacts.remove(name);
                              }
                            }),
                    ),
                ],
              ),
            ],
            const SizedBox(height: 10),
            TextField(
              controller: _extraPromptCtrl,
              enabled: !_submitting,
              minLines: 1,
              maxLines: 3,
              decoration: const InputDecoration(
                labelText: 'Дополнительная инструкция',
                hintText: 'Например: продолжи реализацию и прогони тесты',
              ),
            ),
            const SizedBox(height: 4),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Режим Турбо', style: TextStyle(fontSize: 13.5)),
              subtitle: const Text(
                'Запустить новый чат без запросов подтверждения',
                style: TextStyle(fontSize: 11.5, color: TelemetryColors.textSecondary),
              ),
              value: _turbo,
              onChanged: _submitting ? null : (v) => setState(() => _turbo = v),
            ),
            if (_errorMessage != null) ...[
              const SizedBox(height: 6),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
                decoration: BoxDecoration(
                  color: TelemetryColors.danger.withValues(alpha: 0.14),
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: TelemetryColors.danger.withValues(alpha: 0.45)),
                ),
                child: Text(
                  _errorMessage!,
                  style: const TextStyle(fontSize: 12, color: TelemetryColors.danger),
                ),
              ),
            ],
            const SizedBox(height: 12),
            SizedBox(
              height: 48,
              child: FilledButton.icon(
                onPressed: _submitting ? null : _submit,
                icon: _submitting
                    ? const SizedBox(
                        width: 16,
                        height: 16,
                        child: CircularProgressIndicator(
                          strokeWidth: 2,
                          color: Colors.white,
                        ),
                      )
                    : const Icon(Icons.send_rounded, size: 18),
                label: Text(_submitting ? 'Перебрасываем…' : 'Перебросить и открыть чат'),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _TargetMachineTile extends StatelessWidget {
  final bool selected;
  final IconData icon;
  final String title;
  final String subtitle;
  final Color accent;
  final VoidCallback? onTap;

  const _TargetMachineTile({
    required this.selected,
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.accent,
    this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return Material(
      color: selected ? accent.withValues(alpha: 0.12) : TelemetryColors.bgElevated,
      borderRadius: BorderRadius.circular(12),
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: onTap,
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(12),
            border: Border.all(
              color: selected ? accent.withValues(alpha: 0.55) : TelemetryColors.border,
            ),
          ),
          child: Row(
            children: [
              Icon(icon, size: 19, color: selected ? accent : TelemetryColors.textSecondary),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700),
                    ),
                    Text(
                      subtitle,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 11, color: TelemetryColors.textDim),
                    ),
                  ],
                ),
              ),
              Icon(
                selected ? Icons.check_circle_rounded : Icons.radio_button_unchecked_rounded,
                size: 19,
                color: selected ? accent : TelemetryColors.textDim,
              ),
            ],
          ),
        ),
      ),
    );
  }
}
