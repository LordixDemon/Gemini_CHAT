import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../models/remote_models.dart';
import '../services/bridge_controller.dart';
import '../theme/telemetry_theme.dart';
import 'agent_env_sheet.dart';
import 'schedules_sheet.dart';
import 'sheet_chrome.dart';

class SessionsView extends StatefulWidget {
  final BridgeController controller;
  final void Function(String sessionId) onSelectSession;
  final VoidCallback onStartNewSession;

  const SessionsView({
    super.key,
    required this.controller,
    required this.onSelectSession,
    required this.onStartNewSession,
  });

  @override
  State<SessionsView> createState() => _SessionsViewState();
}

class _SessionsViewState extends State<SessionsView> {
  final _searchCtrl = TextEditingController();
  String _query = '';
  String _statusFilter = 'all'; // 'all' | 'inbox' | 'working' | 'ask_question' | 'approval' | 'error' | 'pinned'
  String _hostFilter = 'all';   // 'all' | 'local' | <peerId>
  String? _lastMachineId;

  @override
  void initState() {
    super.initState();
    _lastMachineId = widget.controller.activeMachine?.machineId;
  }

  @override
  void didUpdateWidget(covariant SessionsView oldWidget) {
    super.didUpdateWidget(oldWidget);
    _resetFiltersIfMachineChanged(widget.controller.activeMachine?.machineId);
  }

  void _resetFiltersIfMachineChanged(String? currentMachineId) {
    if (currentMachineId != _lastMachineId) {
      _lastMachineId = currentMachineId;
      _query = '';
      _statusFilter = 'all';
      _hostFilter = 'all';
      if (_searchCtrl.text.isNotEmpty) {
        _searchCtrl.clear();
      }
    }
  }

  @override
  void dispose() {
    _searchCtrl.dispose();
    super.dispose();
  }

  List<String> _collectWorkspaceNames(BridgeController ctrl) {
    final score = <String, int>{};
    final latestMs = <String, int>{};
    final openInIde = <String>{};
    final activeName = ctrl.activeWorkspaceName;

    bool isHiddenOrNoise(String name) {
      final n = name.trim();
      if (n.isEmpty || n.startsWith('.')) return true;
      return false;
    }

    for (final w in ctrl.workspaces) {
      if (isHiddenOrNoise(w.name)) continue;
      score[w.name] = (score[w.name] ?? 0) + w.sessionCount;
      if (w.isOpenInHost) openInIde.add(w.name);
    }
    for (final s in ctrl.sessions) {
      if (isHiddenOrNoise(s.workspaceName)) continue;
      score[s.workspaceName] = (score[s.workspaceName] ?? 0) + 1;
      final prevMs = latestMs[s.workspaceName] ?? 0;
      if (s.updatedAtMs > prevMs) latestMs[s.workspaceName] = s.updatedAtMs;
    }

    final list = score.keys.toList();
    list.sort((a, b) {
      final aActive = a.toLowerCase() == activeName.toLowerCase();
      final bActive = b.toLowerCase() == activeName.toLowerCase();
      if (aActive != bActive) return aActive ? -1 : 1;
      final aOpen = openInIde.contains(a);
      final bOpen = openInIde.contains(b);
      if (aOpen != bOpen) return aOpen ? -1 : 1;
      final cDiff = (score[b] ?? 0).compareTo(score[a] ?? 0);
      if (cDiff != 0) return cDiff;
      final tDiff = (latestMs[b] ?? 0).compareTo(latestMs[a] ?? 0);
      if (tDiff != 0) return tDiff;
      return a.toLowerCase().compareTo(b.toLowerCase());
    });
    return list;
  }

  void _showSessionActionsSheet(BuildContext context, BridgeController ctrl, SessionSummary sess) {
    final isPinned = ctrl.isSessionPinned(sess.id);
    final isWorking = sess.status == 'working';
    HapticFeedback.mediumImpact();
    showModalBottomSheet<void>(
      context: context,
      builder: (ctx) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const SheetDragHandle(),
              const SizedBox(height: 12),
              Text(
                TelemetryFormatters.cleanSessionTitle(sess.title),
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 15.5, fontWeight: FontWeight.w700),
              ),
              const SizedBox(height: 10),
              ListTile(
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                leading: Icon(
                  isPinned ? Icons.push_pin_rounded : Icons.push_pin_outlined,
                  color: TelemetryColors.warn,
                ),
                title: Text(isPinned ? 'Открепить сессию' : 'Закрепить сессию'),
                onTap: () {
                  Navigator.pop(ctx);
                  ctrl.togglePinSession(sess.id);
                },
              ),
              if (isWorking)
                ListTile(
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                  leading: const Icon(Icons.stop_circle_outlined, color: TelemetryColors.danger),
                  title: const Text('Остановить задачу'),
                  onTap: () {
                    Navigator.pop(ctx);
                    ctrl.stopSession(sess.id);
                  },
                ),
              ListTile(
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                leading: const Icon(Icons.copy_rounded, color: TelemetryColors.textSecondary),
                title: const Text('Скопировать ID сессии'),
                subtitle: Text(
                  sess.id,
                  style: const TextStyle(fontFamily: 'monospace', fontSize: 11.5),
                ),
                onTap: () {
                  Navigator.pop(ctx);
                  Clipboard.setData(ClipboardData(text: sess.id));
                  ScaffoldMessenger.maybeOf(context)?.showSnackBar(
                    const SnackBar(
                      content: Text('ID сессии скопирован'),
                      duration: Duration(milliseconds: 1100),
                      behavior: SnackBarBehavior.floating,
                    ),
                  );
                },
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final ctrl = widget.controller;
    _resetFiltersIfMachineChanged(ctrl.activeMachine?.machineId);
    final q = _query.trim();
    final hasMultiHost =
        ctrl.lanPeers.isNotEmpty || ctrl.sessions.any((s) => s.isRemotePeer);
    final hostEntries = <({String key, String label, bool online, int attention})>[];
    if (hasMultiHost) {
      hostEntries.add((
        key: 'all',
        label: 'Все ПК',
        online: ctrl.phase == ConnectionPhase.connected,
        attention: ctrl.inboxCount,
      ));
      hostEntries.add((
        key: 'local',
        label: TelemetryFormatters.cleanMachineName(
          ctrl.activeMachine?.machineName ?? 'Этот ПК',
        ),
        online: ctrl.phase == ConnectionPhase.connected,
        attention: ctrl.countAttentionForHost('local'),
      ));
      final seenPeerIds = <String>{};
      for (final peer in ctrl.lanPeers) {
        if (peer.peerId.isEmpty || !seenPeerIds.add(peer.peerId)) continue;
        hostEntries.add((
          key: peer.peerId,
          label: TelemetryFormatters.cleanMachineName(peer.machineName),
          online: peer.isConnected,
          attention: ctrl.countAttentionForHost(peer.peerId),
        ));
      }
      for (final s in ctrl.sessions) {
        if (!s.isRemotePeer || s.hostId.isEmpty || !seenPeerIds.add(s.hostId)) {
          continue;
        }
        hostEntries.add((
          key: s.hostId,
          label: TelemetryFormatters.cleanMachineName(
            s.hostName.isNotEmpty ? s.hostName : s.hostId,
          ),
          online: false,
          attention: ctrl.countAttentionForHost(s.hostId),
        ));
      }
    }
    final effectiveHostFilter = (_hostFilter == 'all' ||
            (hasMultiHost && hostEntries.any((e) => e.key == _hostFilter)))
        ? _hostFilter
        : 'all';
    final filtered = ctrl.filterAndSortSessions(
      query: q,
      statusFilter: _statusFilter,
      hostFilter: effectiveHostFilter,
    );
    final hostScoped = effectiveHostFilter == 'all'
        ? ctrl.sessions
        : ctrl.sessions.where((s) {
            if (effectiveHostFilter == 'local') return !s.isRemotePeer;
            return s.isRemotePeer && s.hostId == effectiveHostFilter;
          }).toList();
    final inboxCount = hostScoped.where(ctrl.isInboxSession).length;
    final workingCount = hostScoped.where((s) => s.status == 'working').length;
    final questionCount = hostScoped.where(ctrl.hasPendingQuestionFor).length;
    final approvalCount = hostScoped.where((s) => ctrl.hasPendingApprovalFor(s.id)).length;
    final errorCount = hostScoped.where((s) => s.status == 'error').length;
    final pinnedCount = hostScoped.where((s) => ctrl.isSessionPinned(s.id)).length;
    final wsNames = _collectWorkspaceNames(ctrl);
    final isOffline = ctrl.phase != ConnectionPhase.connected;
    final cleanHost = TelemetryFormatters.cleanMachineName(ctrl.activeMachine?.machineName ?? 'ПК');
    final hasConnError = ctrl.lastError != null && ctrl.lastError!.isNotEmpty;
    final inTest = isFlutterTestRuntime;
    final isDefaultFilter = q.isEmpty &&
        _statusFilter == 'all' &&
        effectiveHostFilter == 'all' &&
        ctrl.selectedWorkspaceFilter.isEmpty;

    return Column(
      children: [
        if (ctrl.savedMachines.length > 1)
          SizedBox(
            height: 44,
            child: ListView.separated(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.fromLTRB(16, 6, 16, 4),
              itemCount: ctrl.savedMachines.length,
              separatorBuilder: (_, _) => const SizedBox(width: 8),
              itemBuilder: (_, idx) {
                final m = ctrl.savedMachines[idx];
                final isCurrent = ctrl.activeMachine?.machineId == m.machineId;
                final lanOk = ctrl.machineLanReachable[m.machineId] == true;
                return InkWell(
                  borderRadius: BorderRadius.circular(11),
                  onTap: isCurrent
                      ? null
                      : () {
                          HapticFeedback.selectionClick();
                          ctrl.connectToMachine(m);
                        },
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
                    decoration: BoxDecoration(
                      color: isCurrent
                          ? TelemetryColors.accent.withValues(alpha: 0.16)
                          : TelemetryColors.bgPanel,
                      borderRadius: BorderRadius.circular(11),
                      border: Border.all(
                        color: isCurrent
                            ? TelemetryColors.accent.withValues(alpha: 0.5)
                            : TelemetryColors.border,
                      ),
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Container(
                          width: 7,
                          height: 7,
                          decoration: BoxDecoration(
                            shape: BoxShape.circle,
                            color: (isCurrent && ctrl.phase == ConnectionPhase.connected) || lanOk
                                ? TelemetryColors.live
                                : TelemetryColors.textDim,
                          ),
                        ),
                        const SizedBox(width: 7),
                        Text(
                          TelemetryFormatters.cleanMachineName(m.machineName),
                          style: TextStyle(
                            fontSize: 12.5,
                            fontWeight: isCurrent ? FontWeight.w700 : FontWeight.w500,
                            color: isCurrent
                                ? TelemetryColors.textPrimary
                                : TelemetryColors.textSecondary,
                          ),
                        ),
                      ],
                    ),
                  ),
                );
              },
            ),
          ),
        // Search + New Session Bar
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 10, 16, 6),
          child: Row(
            children: [
              Expanded(
                child: SizedBox(
                  height: 42,
                  child: TextField(
                    controller: _searchCtrl,
                    onChanged: (v) => setState(() => _query = v),
                    style: const TextStyle(fontSize: 14),
                    decoration: InputDecoration(
                      hintText: 'Поиск сессий и текста…',
                      prefixIcon: const Icon(
                        Icons.search_rounded,
                        size: 19,
                        color: TelemetryColors.textDim,
                      ),
                      suffixIcon: q.isEmpty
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
                                size: 17,
                                color: TelemetryColors.textDim,
                              ),
                            ),
                      contentPadding: const EdgeInsets.symmetric(horizontal: 12),
                      filled: true,
                      fillColor: TelemetryColors.bgPanel,
                      enabledBorder: OutlineInputBorder(
                        borderRadius: BorderRadius.circular(12),
                        borderSide: const BorderSide(color: TelemetryColors.border),
                      ),
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 10),
              SizedBox(
                height: 42,
                child: FilledButton.icon(
                  onPressed: () {
                    HapticFeedback.selectionClick();
                    widget.onStartNewSession();
                  },
                  style: FilledButton.styleFrom(
                    padding: const EdgeInsets.symmetric(horizontal: 14),
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                  ),
                  icon: const Icon(Icons.add_rounded, size: 19),
                  label: const Text('Новый'),
                ),
              ),
            ],
          ),
        ),

        // Host Filter Chips (multi-host inbox #9)
        if (hostEntries.isNotEmpty)
          SizedBox(
            height: 36,
            child: ListView.separated(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.fromLTRB(16, 2, 16, 6),
              itemCount: hostEntries.length,
              separatorBuilder: (_, _) => const SizedBox(width: 6),
              itemBuilder: (_, idx) {
                final entry = hostEntries[idx];
                final hasAttention = entry.attention > 0;
                final chipLabel = hasAttention ? '${entry.label} (${entry.attention})' : entry.label;
                return _FilterChipPill(
                  icon: entry.key == 'all'
                      ? Icons.hub_outlined
                      : (entry.key == 'local' ? Icons.laptop_mac_rounded : Icons.lan_rounded),
                  iconColor: entry.key == 'all'
                      ? TelemetryColors.accentBright
                      : (entry.key == 'local' ? TelemetryColors.cyan : TelemetryColors.live),
                  dotColor: entry.key == 'all'
                      ? null
                      : (entry.online ? TelemetryColors.live : TelemetryColors.textDim),
                  label: chipLabel,
                  attentionHighlight: hasAttention,
                  active: effectiveHostFilter == entry.key,
                  onTap: () {
                    HapticFeedback.selectionClick();
                    setState(() {
                      _hostFilter =
                          (effectiveHostFilter == entry.key && entry.key != 'all')
                              ? 'all'
                              : entry.key;
                    });
                  },
                );
              },
            ),
          ),

        // Status / Inbox Filter Chips (#9)
        if (ctrl.sessions.isNotEmpty ||
            wsNames.isNotEmpty ||
            _statusFilter != 'all' ||
            effectiveHostFilter != 'all')
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 2, 16, 6),
            child: Align(
              alignment: Alignment.centerLeft,
              child: Wrap(
                spacing: 6,
                runSpacing: 6,
                children: [
                  _FilterChipPill(
                    label: 'Все (${hostScoped.length})',
                    active: _statusFilter == 'all' && ctrl.selectedWorkspaceFilter.isEmpty,
                    onTap: () {
                      HapticFeedback.selectionClick();
                      setState(() {
                        _statusFilter = 'all';
                        _hostFilter = 'all';
                      });
                      ctrl.setWorkspaceFilter('');
                    },
                  ),
                  _FilterChipPill(
                    icon: Icons.inbox_rounded,
                    iconColor: inboxCount > 0 ? TelemetryColors.warn : TelemetryColors.textSecondary,
                    label: 'Входящие ($inboxCount)',
                    attentionHighlight: inboxCount > 0,
                    active: _statusFilter == 'inbox',
                    onTap: () {
                      HapticFeedback.selectionClick();
                      setState(() {
                        _statusFilter = _statusFilter == 'inbox' ? 'all' : 'inbox';
                      });
                    },
                  ),
                  _FilterChipPill(
                    icon: Icons.bolt_rounded,
                    iconColor: TelemetryColors.live,
                    label: 'В работе ($workingCount)',
                    active: _statusFilter == 'working',
                    onTap: () {
                      HapticFeedback.selectionClick();
                      setState(() {
                        _statusFilter = _statusFilter == 'working' ? 'all' : 'working';
                      });
                    },
                  ),
                  if (questionCount > 0 || _statusFilter == 'ask_question')
                    _FilterChipPill(
                      icon: Icons.quiz_outlined,
                      iconColor: TelemetryColors.cyan,
                      label: 'Вопросы ($questionCount)',
                      active: _statusFilter == 'ask_question',
                      onTap: () {
                        HapticFeedback.selectionClick();
                        setState(() {
                          _statusFilter = _statusFilter == 'ask_question' ? 'all' : 'ask_question';
                        });
                      },
                    ),
                  if (approvalCount > 0 || _statusFilter == 'approval')
                    _FilterChipPill(
                      icon: Icons.verified_user_outlined,
                      iconColor: TelemetryColors.warn,
                      label: 'Апрувы ($approvalCount)',
                      attentionHighlight: approvalCount > 0,
                      active: _statusFilter == 'approval',
                      onTap: () {
                        HapticFeedback.selectionClick();
                        setState(() {
                          _statusFilter = _statusFilter == 'approval' ? 'all' : 'approval';
                        });
                      },
                    ),
                  if (errorCount > 0 || _statusFilter == 'error')
                    _FilterChipPill(
                      icon: Icons.error_outline_rounded,
                      iconColor: TelemetryColors.danger,
                      label: 'Ошибки ($errorCount)',
                      active: _statusFilter == 'error',
                      onTap: () {
                        HapticFeedback.selectionClick();
                        setState(() {
                          _statusFilter = _statusFilter == 'error' ? 'all' : 'error';
                        });
                      },
                    ),
                  _FilterChipPill(
                    icon: Icons.push_pin_rounded,
                    iconColor: TelemetryColors.warn,
                    label: 'Закреплённые ($pinnedCount)',
                    active: _statusFilter == 'pinned',
                    onTap: () {
                      HapticFeedback.selectionClick();
                      setState(() {
                        _statusFilter = _statusFilter == 'pinned' ? 'all' : 'pinned';
                      });
                    },
                  ),
                ],
              ),
            ),
          ),

        // Workspace Filter & Quick Actions Row (#20 & #21)
        if (ctrl.sessions.isNotEmpty || wsNames.isNotEmpty)
          SizedBox(
            height: 34,
            child: ListView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 6),
              children: [
                for (var i = 0; i < wsNames.length; i++)
                  Padding(
                    padding: EdgeInsets.only(left: i == 0 ? 0 : 6),
                    child: _FilterChipPill(
                      icon: Icons.folder_outlined,
                      iconColor: TelemetryColors.cyan,
                      label: wsNames[i],
                      active: ctrl.selectedWorkspaceFilter.toLowerCase() ==
                          wsNames[i].toLowerCase(),
                      onTap: () {
                        HapticFeedback.selectionClick();
                        final already = ctrl.selectedWorkspaceFilter.toLowerCase() ==
                            wsNames[i].toLowerCase();
                        ctrl.setWorkspaceFilter(already ? '' : wsNames[i]);
                      },
                    ),
                  ),
                Padding(
                  padding: EdgeInsets.only(left: wsNames.isEmpty ? 0 : 6),
                  child: _FilterChipPill(
                    icon: Icons.schedule_rounded,
                    iconColor: TelemetryColors.cyan,
                    label: ctrl.scheduledTasks.isEmpty
                        ? 'Расписание'
                        : 'Расписание (${ctrl.scheduledTasks.length})',
                    active: false,
                    onTap: () => showSchedulesSheet(context, ctrl),
                  ),
                ),
                Padding(
                  padding: const EdgeInsets.only(left: 6),
                  child: _FilterChipPill(
                    icon: Icons.memory_rounded,
                    iconColor: TelemetryColors.accentBright,
                    label: 'Среда',
                    active: false,
                    onTap: () => showAgentEnvironmentSheet(context, ctrl),
                  ),
                ),
              ],
            ),
          ),

        if ((hasConnError || isOffline || ctrl.loadingSessions) &&
            (filtered.isNotEmpty || !isOffline))
          _StableConnectionStrip(
            isOffline: isOffline,
            hasConnError: hasConnError,
            sessionsFromCache: ctrl.sessionsFromCache,
            cleanHost: cleanHost,
            rawError: ctrl.lastError,
            inTest: inTest,
            onRetry: ctrl.reconnectNow,
            onSwitchHost: ctrl.disconnect,
            onDismissError: ctrl.clearError,
          ),

        Expanded(
          child: RefreshIndicator(
            color: TelemetryColors.accentBright,
            backgroundColor: TelemetryColors.bgElevated,
            onRefresh: () async {
              if (ctrl.phase != ConnectionPhase.connected) {
                ctrl.reconnectNow();
              }
              ctrl.sendRpc('sessions.list', const {});
              ctrl.sendRpc('workspaces.list', const {});
              await Future<void>.delayed(const Duration(milliseconds: 350));
            },
            child: filtered.isEmpty
                ? ListView(
                    physics: const AlwaysScrollableScrollPhysics(),
                    children: [
                      SizedBox(height: MediaQuery.of(context).size.height * 0.16),
                      if (isDefaultFilter && hasConnError && isOffline) ...[
                        const Icon(
                          Icons.cloud_off_rounded,
                          size: 42,
                          color: TelemetryColors.danger,
                        ),
                        const SizedBox(height: 14),
                        Text(
                          'Не удалось подключиться к $cleanHost',
                          textAlign: TextAlign.center,
                          style: const TextStyle(
                            fontSize: 15,
                            fontWeight: FontWeight.w600,
                            color: TelemetryColors.textPrimary,
                          ),
                        ),
                        const SizedBox(height: 6),
                        Padding(
                          padding: const EdgeInsets.symmetric(horizontal: 32),
                          child: Text(
                            TelemetryFormatters.compactConnectionError(ctrl.lastError),
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            textAlign: TextAlign.center,
                            style: const TextStyle(fontSize: 12.5, color: TelemetryColors.textSecondary),
                          ),
                        ),
                        const SizedBox(height: 16),
                        Wrap(
                          alignment: WrapAlignment.center,
                          spacing: 10,
                          runSpacing: 8,
                          children: [
                            FilledButton.icon(
                              onPressed: ctrl.reconnectNow,
                              icon: const Icon(Icons.refresh_rounded, size: 17),
                              label: const Text('Повторить'),
                            ),
                            OutlinedButton.icon(
                              onPressed: ctrl.disconnect,
                              icon: const Icon(Icons.devices_rounded, size: 17),
                              label: const Text('Выбрать другой ПК'),
                            ),
                          ],
                        ),
                      ] else if (isDefaultFilter && (isOffline || ctrl.loadingSessions)) ...[
                        Center(
                          child: SizedBox(
                            width: 30,
                            height: 30,
                            child: CircularProgressIndicator(
                              strokeWidth: 2.6,
                              value: inTest ? 0.65 : null,
                              color: TelemetryColors.accentBright,
                            ),
                          ),
                        ),
                        const SizedBox(height: 14),
                        Text(
                          isOffline ? 'Подключение к $cleanHost…' : 'Загрузка чатов…',
                          textAlign: TextAlign.center,
                          style: const TextStyle(
                            fontSize: 15,
                            fontWeight: FontWeight.w600,
                            color: TelemetryColors.textPrimary,
                          ),
                        ),
                        const SizedBox(height: 6),
                        const Padding(
                          padding: EdgeInsets.symmetric(horizontal: 40),
                          child: Text(
                            'Получаем список сессий с компьютера.',
                            textAlign: TextAlign.center,
                            style: TextStyle(fontSize: 13, color: TelemetryColors.textSecondary),
                          ),
                        ),
                      ] else ...[
                        Icon(
                          isDefaultFilter
                              ? Icons.auto_awesome_mosaic_outlined
                              : Icons.search_off_rounded,
                          size: 42,
                          color: TelemetryColors.textDim,
                        ),
                        const SizedBox(height: 14),
                        Text(
                          isDefaultFilter
                              ? 'Сессий пока нет'
                              : (q.isNotEmpty
                                  ? 'По запросу «$_query» ничего не найдено'
                                  : 'По выбранному фильтру ничего не найдено'),
                          textAlign: TextAlign.center,
                          style: const TextStyle(
                            fontSize: 15,
                            fontWeight: FontWeight.w600,
                            color: TelemetryColors.textPrimary,
                          ),
                        ),
                        const SizedBox(height: 6),
                        Padding(
                          padding: const EdgeInsets.symmetric(horizontal: 40),
                          child: Text(
                            isDefaultFilter
                                ? 'Нажмите «Новый», чтобы запустить новую задачу Antigravity с телефона.'
                                : 'Попробуйте сбросить фильтры или изменить поисковый запрос.',
                            textAlign: TextAlign.center,
                            style: const TextStyle(fontSize: 13, color: TelemetryColors.textSecondary),
                          ),
                        ),
                      ],
                    ],
                  )
                : ListView.separated(
                    physics: const AlwaysScrollableScrollPhysics(),
                    padding: const EdgeInsets.fromLTRB(16, 4, 16, 92),
                    itemCount: filtered.length,
                    separatorBuilder: (_, _) => const SizedBox(height: 8),
                    itemBuilder: (_, idx) {
                      final sess = filtered[idx];
                      return _SessionTile(
                        session: sess,
                        modelLabel: sess.model.isNotEmpty
                            ? ctrl.formatModelCompactPill(sess.model)
                            : '',
                        isSelected: sess.id == ctrl.activeConversationId,
                        isPinned: ctrl.isSessionPinned(sess.id),
                        hasPendingApproval: ctrl.hasPendingApprovalFor(sess.id),
                        hasPendingQuestion: ctrl.hasPendingQuestionFor(sess),
                        showCachedBadge: isOffline && ctrl.isSessionCached(sess.id),
                        onTogglePin: () {
                          HapticFeedback.selectionClick();
                          ctrl.togglePinSession(sess.id);
                        },
                        onStop: sess.status == 'working'
                            ? () {
                                HapticFeedback.mediumImpact();
                                ctrl.stopSession(sess.id);
                              }
                            : null,
                        onLongPress: () => _showSessionActionsSheet(context, ctrl, sess),
                        onTap: () {
                          HapticFeedback.selectionClick();
                          widget.onSelectSession(sess.id);
                        },
                      );
                    },
                  ),
          ),
        ),
      ],
    );
  }
}

class _FilterChipPill extends StatelessWidget {
  final IconData? icon;
  final Color? iconColor;
  final Color? dotColor;
  final String label;
  final bool attentionHighlight;
  final bool active;
  final VoidCallback onTap;

  const _FilterChipPill({
    this.icon,
    this.iconColor,
    this.dotColor,
    required this.label,
    this.attentionHighlight = false,
    required this.active,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final bgColor = active
        ? TelemetryColors.accent.withValues(alpha: 0.18)
        : attentionHighlight
            ? TelemetryColors.warn.withValues(alpha: 0.10)
            : TelemetryColors.bgPanel;
    final borderColor = active
        ? TelemetryColors.accent.withValues(alpha: 0.6)
        : attentionHighlight
            ? TelemetryColors.warn.withValues(alpha: 0.42)
            : TelemetryColors.border;
    return Material(
      color: bgColor,
      borderRadius: BorderRadius.circular(99),
      child: InkWell(
        borderRadius: BorderRadius.circular(99),
        onTap: onTap,
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(99),
            border: Border.all(color: borderColor),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (dotColor != null) ...[
                Container(
                  width: 6,
                  height: 6,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: dotColor,
                  ),
                ),
                const SizedBox(width: 5),
              ] else if (icon != null) ...[
                Icon(
                  icon,
                  size: 13,
                  color: active ? TelemetryColors.accentBright : (iconColor ?? TelemetryColors.textSecondary),
                ),
                const SizedBox(width: 4),
              ],
              Text(
                label,
                style: TextStyle(
                  fontSize: 11.5,
                  fontWeight: active ? FontWeight.w700 : FontWeight.w500,
                  color: active
                      ? TelemetryColors.textPrimary
                      : (attentionHighlight ? TelemetryColors.warn : TelemetryColors.textSecondary),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _SessionTile extends StatelessWidget {
  final SessionSummary session;
  final String modelLabel;
  final bool isSelected;
  final bool isPinned;
  final bool hasPendingApproval;
  final bool hasPendingQuestion;
  final bool showCachedBadge;
  final VoidCallback onTogglePin;
  final VoidCallback? onStop;
  final VoidCallback? onLongPress;
  final VoidCallback onTap;

  const _SessionTile({
    required this.session,
    this.modelLabel = '',
    required this.isSelected,
    required this.isPinned,
    this.hasPendingApproval = false,
    this.hasPendingQuestion = false,
    required this.showCachedBadge,
    required this.onTogglePin,
    this.onStop,
    this.onLongPress,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final isWorking = session.status == 'working';
    final isError = session.status == 'error';
    final effectiveQuestion = hasPendingQuestion || session.hasPendingQuestion;
    final statusColor = hasPendingApproval
        ? TelemetryColors.warn
        : isError
            ? TelemetryColors.danger
            : (effectiveQuestion
                ? TelemetryColors.cyan
                : (isWorking ? TelemetryColors.live : TelemetryColors.textDim));

    final timeStr = TelemetryFormatters.relativeTime(session.updatedAtMs);
    final activityStr = TelemetryFormatters.cleanActivity(session.lastActivity);
    final displayTitle = TelemetryFormatters.cleanSessionTitle(session.title);

    return Material(
      color: isSelected ? TelemetryColors.bgElevated : TelemetryColors.bgPanel,
      borderRadius: BorderRadius.circular(15),
      child: InkWell(
        borderRadius: BorderRadius.circular(15),
        onTap: onTap,
        onLongPress: onLongPress,
        child: Container(
          padding: const EdgeInsets.fromLTRB(14, 11, 10, 11),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(15),
            border: Border.all(
              color: isSelected
                  ? TelemetryColors.accent.withValues(alpha: 0.65)
                  : hasPendingApproval
                      ? TelemetryColors.warn.withValues(alpha: 0.45)
                      : isPinned
                          ? TelemetryColors.warn.withValues(alpha: 0.35)
                          : TelemetryColors.border,
              width: isSelected ? 1.2 : 1.0,
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Padding(
                    padding: const EdgeInsets.only(top: 5, right: 9),
                    child: Container(
                      width: 8,
                      height: 8,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: statusColor,
                        boxShadow: isWorking
                            ? [
                                BoxShadow(
                                  color: TelemetryColors.live.withValues(alpha: 0.6),
                                  blurRadius: 8,
                                ),
                              ]
                            : null,
                      ),
                    ),
                  ),
                  Expanded(
                    child: Text(
                      displayTitle,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w600,
                        height: 1.3,
                        letterSpacing: -0.2,
                        color: TelemetryColors.textPrimary,
                      ),
                    ),
                  ),
                  if (timeStr.isNotEmpty) ...[
                    const SizedBox(width: 8),
                    Padding(
                      padding: const EdgeInsets.only(top: 3),
                      child: Text(
                        timeStr,
                        style: const TextStyle(
                          fontSize: 11,
                          color: TelemetryColors.textDim,
                        ),
                      ),
                    ),
                  ],
                  if (isWorking && onStop != null) ...[
                    const SizedBox(width: 4),
                    Tooltip(
                      message: 'Остановить сессию',
                      child: InkWell(
                        borderRadius: BorderRadius.circular(8),
                        onTap: onStop,
                        child: Container(
                          padding: const EdgeInsets.all(4),
                          decoration: BoxDecoration(
                            color: TelemetryColors.danger.withValues(alpha: 0.14),
                            borderRadius: BorderRadius.circular(7),
                            border: Border.all(
                              color: TelemetryColors.danger.withValues(alpha: 0.45),
                            ),
                          ),
                          child: const Icon(
                            Icons.stop_rounded,
                            size: 14,
                            color: TelemetryColors.danger,
                          ),
                        ),
                      ),
                    ),
                  ],
                  const SizedBox(width: 4),
                  InkWell(
                    borderRadius: BorderRadius.circular(8),
                    onTap: onTogglePin,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
                      child: Icon(
                        isPinned ? Icons.push_pin_rounded : Icons.push_pin_outlined,
                        size: 16,
                        color: isPinned ? TelemetryColors.warn : TelemetryColors.textDim,
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 6),
              Padding(
                padding: const EdgeInsets.only(left: 17, right: 4),
                child: Text(
                  activityStr,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 12,
                    color: isWorking ? TelemetryColors.live : TelemetryColors.textSecondary,
                  ),
                ),
              ),
              const SizedBox(height: 8),
              Padding(
                padding: const EdgeInsets.only(left: 17, right: 4),
                child: Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    if (session.isRemotePeer && session.hostName.isNotEmpty)
                      _MetaPill(
                        icon: Icons.lan_rounded,
                        label: session.hostName,
                        accent: TelemetryColors.live,
                      ),
                    if (session.workspaceName.isNotEmpty)
                      _MetaPill(
                        icon: Icons.folder_outlined,
                        label: session.workspaceName,
                        accent: TelemetryColors.cyan,
                      ),
                    if (modelLabel.isNotEmpty)
                      _MetaPill(
                        icon: Icons.auto_awesome_outlined,
                        label: modelLabel,
                        accent: TelemetryColors.accentBright,
                      ),
                    _MetaPill(
                      icon: Icons.bolt_rounded,
                      label: '${session.stepCount} шагов',
                    ),
                    if (session.artifactCount > 0)
                      _MetaPill(
                        icon: Icons.description_outlined,
                        label: '${session.artifactCount} док.',
                        accent: TelemetryColors.accentBright,
                      ),
                    if (session.subagentCount > 0)
                      _MetaPill(
                        icon: Icons.account_tree_outlined,
                        label: '${session.subagentCount} субаг.',
                        accent: TelemetryColors.cyan,
                      ),
                    if (session.tokens != null && session.tokens!.contextTokens > 0)
                      _MetaPill(
                        icon: Icons.data_usage_rounded,
                        label: '${(session.tokens!.contextTokens / 1000).round()}k tok',
                      ),
                    if (hasPendingApproval)
                      const _MetaPill(
                        icon: Icons.verified_user_outlined,
                        label: 'Approval',
                        accent: TelemetryColors.warn,
                        highlighted: true,
                      ),
                    if (effectiveQuestion)
                      const _MetaPill(
                        icon: Icons.quiz_outlined,
                        label: 'Ждёт ответа',
                        accent: TelemetryColors.cyan,
                      ),
                    if (showCachedBadge)
                      const _MetaPill(
                        icon: Icons.offline_pin_outlined,
                        label: 'Офлайн-кэш',
                        accent: TelemetryColors.live,
                      ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _MetaPill extends StatelessWidget {
  final IconData icon;
  final String label;
  final Color? accent;
  final bool highlighted;

  const _MetaPill({
    required this.icon,
    required this.label,
    this.accent,
    this.highlighted = false,
  });

  @override
  Widget build(BuildContext context) {
    final c = accent ?? TelemetryColors.textSecondary;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
      decoration: BoxDecoration(
        color: highlighted
            ? c.withValues(alpha: 0.14)
            : TelemetryColors.bgCanvas.withValues(alpha: 0.65),
        borderRadius: BorderRadius.circular(7),
        border: Border.all(
          color: highlighted ? c.withValues(alpha: 0.45) : TelemetryColors.border,
        ),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 12, color: c),
          const SizedBox(width: 4),
          Text(
            label,
            style: TextStyle(fontSize: 11, color: c, fontWeight: FontWeight.w500),
          ),
        ],
      ),
    );
  }
}

class _StableConnectionStrip extends StatelessWidget {
  final bool isOffline;
  final bool hasConnError;
  final bool sessionsFromCache;
  final String cleanHost;
  final String? rawError;
  final bool inTest;
  final VoidCallback onRetry;
  final VoidCallback onSwitchHost;
  final VoidCallback onDismissError;

  const _StableConnectionStrip({
    required this.isOffline,
    required this.hasConnError,
    required this.sessionsFromCache,
    required this.cleanHost,
    required this.rawError,
    required this.inTest,
    required this.onRetry,
    required this.onSwitchHost,
    required this.onDismissError,
  });

  void _showErrorDetails(BuildContext context) {
    final err = rawError?.trim() ?? '';
    if (err.isEmpty) return;
    showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Ошибка подключения'),
        content: SelectableText(
          err,
          style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('Закрыть'),
          ),
          FilledButton(
            onPressed: () {
              Navigator.of(ctx).pop();
              onRetry();
            },
            child: const Text('Повторить'),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final accent = hasConnError ? TelemetryColors.danger : TelemetryColors.accentBright;
    final prefix = (isOffline && sessionsFromCache) ? 'Кэш · ' : '';
    final label = hasConnError
        ? '$prefix${TelemetryFormatters.compactConnectionError(rawError)}'
        : (isOffline
              ? '$prefixПодключение к $cleanHost…'
              : 'Обновление списка чатов…');

    return Container(
      height: 44,
      margin: const EdgeInsets.fromLTRB(16, 4, 16, 6),
      padding: const EdgeInsets.only(left: 12, right: 6),
      decoration: BoxDecoration(
        color: hasConnError
            ? TelemetryColors.danger.withValues(alpha: 0.11)
            : TelemetryColors.bgPanel,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(
          color: hasConnError
              ? TelemetryColors.danger.withValues(alpha: 0.38)
              : TelemetryColors.borderStrong,
        ),
      ),
      child: Row(
        children: [
          if (hasConnError)
            Icon(Icons.error_outline_rounded, size: 16, color: accent)
          else
            SizedBox(
              width: 14,
              height: 14,
              child: CircularProgressIndicator(
                strokeWidth: 2,
                value: inTest ? 0.65 : null,
                color: accent,
              ),
            ),
          const SizedBox(width: 9),
          Expanded(
            child: InkWell(
              onTap: hasConnError ? () => _showErrorDetails(context) : null,
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: 12,
                  fontWeight: FontWeight.w500,
                  color: hasConnError
                      ? const Color(0xFFFECDD3)
                      : TelemetryColors.textSecondary,
                ),
              ),
            ),
          ),
          if (isOffline) ...[
            TextButton(
              style: TextButton.styleFrom(
                visualDensity: VisualDensity.compact,
                minimumSize: const Size(0, 34),
                padding: const EdgeInsets.symmetric(horizontal: 8),
                foregroundColor: TelemetryColors.accentBright,
              ),
              onPressed: onRetry,
              child: const Text('Повтор', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600)),
            ),
            TextButton(
              style: TextButton.styleFrom(
                visualDensity: VisualDensity.compact,
                minimumSize: const Size(0, 34),
                padding: const EdgeInsets.symmetric(horizontal: 8),
                foregroundColor: TelemetryColors.textSecondary,
              ),
              onPressed: onSwitchHost,
              child: const Text('ПК', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600)),
            ),
          ] else if (hasConnError)
            IconButton(
              visualDensity: VisualDensity.compact,
              constraints: const BoxConstraints(minWidth: 34, minHeight: 34),
              onPressed: onDismissError,
              icon: const Icon(
                Icons.close_rounded,
                size: 16,
                color: TelemetryColors.textSecondary,
              ),
            ),
        ],
      ),
    );
  }
}
