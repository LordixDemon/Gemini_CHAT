import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../services/bridge_controller.dart';
import '../theme/telemetry_theme.dart';
import '../utils/media_and_formatters.dart';
import '../widgets/approval_gate_card.dart';
import '../widgets/chat_view.dart';
import '../widgets/connected_devices_sheet.dart';
import '../widgets/git_diff_view.dart';
import '../widgets/handoff_sheet.dart';
import '../widgets/interactive_question_card.dart';
import '../widgets/markdown_view.dart';
import '../widgets/model_picker_sheet.dart';
import '../widgets/remote_image_view.dart';
import '../widgets/roadmap_sheets.dart';
import '../widgets/sessions_view.dart';
import '../widgets/sheet_chrome.dart';
import '../widgets/terminal_view.dart';
import '../widgets/workspace_file_viewer_sheet.dart';

class CockpitScreen extends StatefulWidget {
  final BridgeController controller;

  const CockpitScreen({super.key, required this.controller});

  @override
  State<CockpitScreen> createState() => _CockpitScreenState();
}

class _CockpitScreenState extends State<CockpitScreen> {
  int _tabIndex = 0;
  bool _creatingNewSession = false;
  String? _lastMachineId;

  @override
  void initState() {
    super.initState();
    _lastMachineId = widget.controller.activeMachine?.machineId;
    widget.controller.addListener(_handleMachineChanged);
    widget.controller.notificationOpenSessionNotifier.addListener(_handleNotificationRoute);
    widget.controller.sharedTextDraftNotifier.addListener(_handleSharedContentRoute);
    _handleNotificationRoute();
    _handleSharedContentRoute();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) {
        unawaited(widget.controller.consumeInitialNativeShare());
      }
    });
  }

  @override
  void dispose() {
    widget.controller.removeListener(_handleMachineChanged);
    widget.controller.notificationOpenSessionNotifier.removeListener(_handleNotificationRoute);
    widget.controller.sharedTextDraftNotifier.removeListener(_handleSharedContentRoute);
    super.dispose();
  }

  void _handleSharedContentRoute() {
    final draft = widget.controller.sharedTextDraftNotifier.value;
    if (draft == null || draft.isEmpty) return;
    if (mounted) {
      setState(() {
        _tabIndex = 1;
      });
    }
  }

  void _handleMachineChanged() {
    final nextId = widget.controller.activeMachine?.machineId;
    if (nextId != _lastMachineId) {
      _lastMachineId = nextId;
      if (mounted) {
        setState(() {
          _tabIndex = 0;
          _creatingNewSession = false;
        });
      }
    }
  }

  void _handleNotificationRoute() {
    final targetId = widget.controller.notificationOpenSessionNotifier.value;
    if (targetId == null || targetId.isEmpty) return;
    widget.controller.notificationOpenSessionNotifier.value = null;
    if (mounted) {
      setState(() {
        _creatingNewSession = false;
        _tabIndex = 1;
      });
    }
  }

  (String, IconData, Color) _modeMeta(String mode) {
    switch (mode) {
      case 'turbo':
        return ('Турбо', Icons.bolt_rounded, TelemetryColors.live);
      case 'auto-safe':
        return ('Авто-безоп.', Icons.verified_user_outlined, TelemetryColors.cyan);
      case 'observe':
        return ('Наблюдение', Icons.visibility_outlined, TelemetryColors.textSecondary);
      default:
        return ('Спросить', Icons.shield_outlined, TelemetryColors.warn);
    }
  }

  void _selectSession(String id) {
    _creatingNewSession = false;
    widget.controller.openSession(id);
    setState(() => _tabIndex = 1);
  }

  void _startNewSession() {
    _creatingNewSession = true;
    widget.controller.prepareNewSession();
    setState(() => _tabIndex = 1);
  }

  Widget _buildSessionsTab(BridgeController ctrl, {bool isActive = true}) {
    return _ActiveTabScope(
      listenable: ctrl,
      isActive: isActive,
      builder: (_) => SessionsView(
        controller: ctrl,
        onSelectSession: _selectSession,
        onStartNewSession: _startNewSession,
      ),
    );
  }

  List<Widget> _buildDetailTabs(BridgeController ctrl, int activeDetailIndex) {
    return [
      _ActiveTabScope(
        listenable: ctrl,
        isActive: activeDetailIndex == 1,
        builder: (_) => AgentChatView(
          controller: ctrl,
          onOpenArtifact: _openArtifactModal,
          onOpenFileDiff: (path) {
            ctrl.requestFileDiff(path);
            setState(() => _tabIndex = 2);
          },
          onStartNewSession: _startNewSession,
          isActiveTab: activeDetailIndex == 1,
        ),
      ),
      _ActiveTabScope(
        listenable: ctrl,
        isActive: activeDetailIndex == 2,
        builder: (_) => GitDiffView(controller: ctrl),
      ),
      _ActiveTabScope(
        listenable: ctrl,
        isActive: activeDetailIndex == 3,
        builder: (_) => TerminalView(controller: ctrl),
      ),
    ];
  }

  Future<void> _showApprovalModeSheet() async {
    HapticFeedback.selectionClick();
    final ctrl = widget.controller;
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      builder: (ctx) {
        return SafeArea(
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(20, 14, 20, 20),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const SheetDragHandle(),
                const SizedBox(height: 16),
                const Text(
                  'Режим проверки PreToolUse',
                  style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700, letterSpacing: -0.3),
                ),
                const SizedBox(height: 4),
                const Text(
                  'Управляет тем, когда команды и запись файлов требуют вашего подтверждения с телефона.',
                  style: TextStyle(fontSize: 13, color: TelemetryColors.textSecondary),
                ),
                const SizedBox(height: 16),
                for (final opt in const [
                  (
                    'turbo',
                    'Турбо (авто)',
                    'Команды и правки выполняются автоматически без подтверждений (вопросы агента приходят на телефон)',
                    Icons.bolt_rounded,
                    TelemetryColors.live,
                  ),
                  (
                    'ask-mobile',
                    'Спросить телефон',
                    'Каждая команда и запись файла запрашивает разрешение на телефоне',
                    Icons.shield_outlined,
                    TelemetryColors.warn,
                  ),
                  (
                    'auto-safe',
                    'Авто-безопасный',
                    'Безопасные чтения и тесты выполняются сразу, запись — через телефон',
                    Icons.verified_user_outlined,
                    TelemetryColors.cyan,
                  ),
                  (
                    'observe',
                    'Наблюдение',
                    'Только мониторинг и чат без задержки десктопных инструментов',
                    Icons.visibility_outlined,
                    TelemetryColors.accentBright,
                  ),
                ]) ...[
                  _ModeOptionTile(
                    selected: ctrl.approvalMode == opt.$1,
                    title: opt.$2,
                    subtitle: opt.$3,
                    icon: opt.$4,
                    accent: opt.$5,
                    onTap: () {
                      HapticFeedback.lightImpact();
                      ctrl.setApprovalMode(opt.$1);
                      if (mounted) setState(() {});
                      Navigator.pop(ctx);
                    },
                  ),
                  const SizedBox(height: 8),
                ],
              ],
            ),
          ),
        );
      },
    );
  }

  Future<void> _openArtifactModal(String fileName) async {
    HapticFeedback.selectionClick();
    if (isImagePathOrExt(fileName)) {
      final imageGallery = widget.controller.activeArtifacts
          .where((a) => a.isImage)
          .map((a) => RemoteImageItem(path: a.fileName, caption: a.fileName))
          .toList();
      await showFullscreenImageViewer(
        context,
        widget.controller,
        initialPath: fileName,
        initialCaption: fileName,
        gallery: imageGallery.isNotEmpty ? imageGallery : null,
      );
      return;
    }
    final content = await widget.controller.fetchArtifactMarkdown(fileName);
    if (!mounted) return;
    final text = content ?? 'Не удалось загрузить содержимое документа.';
    final headings = extractMarkdownHeadings(text);
    final headingKeys = <int, GlobalKey>{};

    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      builder: (ctx) => DraggableScrollableSheet(
        expand: false,
        initialChildSize: 0.82,
        maxChildSize: 0.95,
        builder: (_, scroll) => Padding(
          padding: const EdgeInsets.fromLTRB(20, 12, 20, 20),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const SheetDragHandle(),
              const SizedBox(height: 10),
              Row(
                children: [
                  const Icon(Icons.article_outlined, size: 18, color: TelemetryColors.accentBright),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      fileName,
                      style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16),
                    ),
                  ),
                  if (headings.length >= 2)
                    TextButton.icon(
                      onPressed: () => showMarkdownTocSheet(
                        ctx,
                        headings: headings,
                        onSelectHeading: (h) {
                          final targetCtx = headingKeys[h.index]?.currentContext;
                          if (targetCtx != null) {
                            Scrollable.ensureVisible(
                              targetCtx,
                              duration: const Duration(milliseconds: 280),
                              curve: Curves.easeOutCubic,
                            );
                          }
                        },
                      ),
                      icon: const Icon(Icons.toc_rounded, size: 18),
                      label: const Text('Разделы'),
                    ),
                  if (widget.controller.activeConversationId != null)
                    IconButton(
                      tooltip: 'Перебросить на ПК',
                      onPressed: () async {
                        final convId = widget.controller.activeConversationId;
                        if (convId == null || convId.isEmpty) return;
                        Navigator.pop(ctx);
                        await showSessionHandoffSheet(
                          context,
                          ctrl: widget.controller,
                          sourceConversationId: convId,
                          preselectedArtifactFileName: fileName,
                        );
                      },
                      icon: const Icon(Icons.drive_file_move_outlined, size: 20),
                    ),
                  IconButton(
                    onPressed: () => Navigator.pop(ctx),
                    icon: const Icon(Icons.close_rounded),
                  ),
                ],
              ),
              const Divider(height: 16),
              Expanded(
                child: SingleChildScrollView(
                  controller: scroll,
                  padding: const EdgeInsets.only(bottom: 24),
                  child: MarkdownBodyView(
                    data: text,
                    headingKeys: headingKeys,
                    imageBuilder: (_, target, alt) => RemoteImageThumbnail(
                      controller: widget.controller,
                      path: normalizeMarkdownImageTarget(target),
                      caption: alt,
                    ),
                    onTapLink: (target, label) {
                      final parsedFile = parseFileLinkTarget(target);
                      final imagePath = parsedFile?.path ?? normalizeMarkdownImageTarget(target);
                      if (isImagePathOrExt(imagePath)) {
                        showFullscreenImageViewer(
                          ctx,
                          widget.controller,
                          initialPath: imagePath,
                          initialCaption: label,
                        );
                      } else if (parsedFile != null) {
                        showWorkspaceFileViewerSheet(
                          ctx,
                          ctrl: widget.controller,
                          rawTarget: target,
                          label: label,
                          conversationId: widget.controller.activeConversationId,
                        );
                      } else {
                        Clipboard.setData(ClipboardData(text: target));
                        ScaffoldMessenger.maybeOf(ctx)?.showSnackBar(
                          SnackBar(
                            content: Text('Ссылка скопирована: $label'),
                            duration: const Duration(milliseconds: 1100),
                            behavior: SnackBarBehavior.floating,
                          ),
                        );
                      }
                    },
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> _confirmDisconnect(String hostName) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('Отключиться от $hostName?'),
        content: const Text('Вы вернётесь на экран выбора компьютера.'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('Отмена'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('Отключиться'),
          ),
        ],
      ),
    );
    if (confirmed == true) {
      await widget.controller.disconnect();
    }
  }

  Future<void> _showSettingsSheet() async {
    HapticFeedback.selectionClick();
    final ctrl = widget.controller;
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      builder: (ctx) {
        return ListenableBuilder(
          listenable: ctrl,
          builder: (ctx, _) => SafeArea(
            child: SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(20, 14, 20, 22),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const SheetDragHandle(),
                  const SizedBox(height: 14),
                  const Text(
                    'Настройки пульта',
                    style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700, letterSpacing: -0.3),
                  ),
                  const SizedBox(height: 14),
                  const Text(
                    'Размер шрифта в чате и коде',
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                      color: TelemetryColors.textSecondary,
                    ),
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      for (final opt in const [
                        (0.85, 'Мелкий'),
                        (1.0, 'Обычный'),
                        (1.15, 'Крупный'),
                        (1.25, 'Макс'),
                      ])
                        Expanded(
                          child: Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 3),
                            child: InkWell(
                              borderRadius: BorderRadius.circular(10),
                              onTap: () {
                                HapticFeedback.selectionClick();
                                ctrl.setChatFontScale(opt.$1);
                              },
                              child: Container(
                                padding: const EdgeInsets.symmetric(vertical: 8),
                                alignment: Alignment.center,
                                decoration: BoxDecoration(
                                  color: (ctrl.chatFontScale - opt.$1).abs() < 0.03
                                      ? TelemetryColors.accent.withValues(alpha: 0.2)
                                      : TelemetryColors.bgElevated,
                                  borderRadius: BorderRadius.circular(10),
                                  border: Border.all(
                                    color: (ctrl.chatFontScale - opt.$1).abs() < 0.03
                                        ? TelemetryColors.accent
                                        : TelemetryColors.border,
                                  ),
                                ),
                                child: Text(
                                  opt.$2,
                                  style: TextStyle(
                                    fontSize: 12,
                                    fontWeight: (ctrl.chatFontScale - opt.$1).abs() < 0.03
                                        ? FontWeight.w700
                                        : FontWeight.w500,
                                    color: (ctrl.chatFontScale - opt.$1).abs() < 0.03
                                        ? TelemetryColors.accentBright
                                        : TelemetryColors.textPrimary,
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                    ],
                  ),
                  const SizedBox(height: 14),
                  SwitchListTile(
                    contentPadding: EdgeInsets.zero,
                    title: const Text('Не гасить экран', style: TextStyle(fontSize: 14.5)),
                    subtitle: const Text(
                      'Удерживать дисплей включённым во время наблюдения за агентом',
                      style: TextStyle(fontSize: 12, color: TelemetryColors.textSecondary),
                    ),
                    value: ctrl.keepScreenOn,
                    onChanged: (v) {
                      HapticFeedback.selectionClick();
                      ctrl.setKeepScreenOn(v);
                    },
                  ),
                  SwitchListTile(
                    contentPadding: EdgeInsets.zero,
                    title: const Text('Уведомления в фоне', style: TextStyle(fontSize: 14.5)),
                    subtitle: const Text(
                      'Пуш при запросах PreToolUse и завершении задач',
                      style: TextStyle(fontSize: 12, color: TelemetryColors.textSecondary),
                    ),
                    value: ctrl.notificationsEnabled,
                    onChanged: (v) {
                      HapticFeedback.selectionClick();
                      ctrl.setNotificationsEnabled(v);
                    },
                  ),
                  ListTile(
                    contentPadding: EdgeInsets.zero,
                    leading: const Icon(
                      Icons.auto_awesome_outlined,
                      color: TelemetryColors.accentBright,
                    ),
                    title: const Text('Модель по умолчанию', style: TextStyle(fontSize: 14.5)),
                    subtitle: Text(
                      ctrl.selectedModelLabel,
                      style: const TextStyle(fontSize: 12, color: TelemetryColors.textSecondary),
                    ),
                    trailing: const Icon(Icons.chevron_right_rounded, color: TelemetryColors.textDim),
                      onTap: () {
                      Navigator.pop(ctx);
                      showModelPickerSheet(
                        context,
                        ctrl,
                        onStartNewChatWithModel: _startNewSession,
                      );
                    },
                  ),
                  ListTile(
                    contentPadding: EdgeInsets.zero,
                    leading: const Icon(
                      Icons.schedule_rounded,
                      color: TelemetryColors.cyan,
                    ),
                    title: const Text('Расписание задач (Cron)', style: TextStyle(fontSize: 14.5)),
                    subtitle: Text(
                      'Настроено задач: ${ctrl.scheduledTasks.length}',
                      style: const TextStyle(fontSize: 12, color: TelemetryColors.textSecondary),
                    ),
                    trailing: const Icon(Icons.chevron_right_rounded, color: TelemetryColors.textDim),
                    onTap: () {
                      Navigator.pop(ctx);
                      showSchedulesSheet(context, ctrl);
                    },
                  ),
                  ListTile(
                    contentPadding: EdgeInsets.zero,
                    leading: const Icon(
                      Icons.memory_rounded,
                      color: TelemetryColors.live,
                    ),
                    title: const Text('Среда агента и хост Mac', style: TextStyle(fontSize: 14.5)),
                    subtitle: const Text(
                      'MCP-серверы, скиллы, плагины, CPU/RAM и батарея',
                      style: TextStyle(fontSize: 12, color: TelemetryColors.textSecondary),
                    ),
                    trailing: const Icon(Icons.chevron_right_rounded, color: TelemetryColors.textDim),
                    onTap: () {
                      Navigator.pop(ctx);
                      showAgentEnvironmentSheet(context, ctrl);
                    },
                  ),
                  ListTile(
                    contentPadding: EdgeInsets.zero,
                    leading: const Icon(
                      Icons.queue_rounded,
                      color: TelemetryColors.warn,
                    ),
                    title: const Text('Очередь отправки', style: TextStyle(fontSize: 14.5)),
                    subtitle: Text(
                      'Сообщений в очереди: ${ctrl.totalQueuedCount}',
                      style: const TextStyle(fontSize: 12, color: TelemetryColors.textSecondary),
                    ),
                    trailing: const Icon(Icons.chevron_right_rounded, color: TelemetryColors.textDim),
                    onTap: () {
                      Navigator.pop(ctx);
                      showPromptQueueSheet(context, ctrl);
                    },
                  ),
                ],
              ),
            ),
          ),
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final ctrl = widget.controller;
    return PopScope(
      canPop: _tabIndex == 0,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && _tabIndex != 0) {
          HapticFeedback.selectionClick();
          setState(() => _tabIndex = 0);
        }
      },
      child: Scaffold(
        appBar: PreferredSize(
          preferredSize: const Size.fromHeight(53),
          child: ListenableBuilder(
            listenable: ctrl,
            builder: (context, _) {
              final cleanHost = TelemetryFormatters.cleanMachineName(
                ctrl.activeMachine?.machineName ?? 'Antigravity Mac',
              );
              final isLive = ctrl.phase == ConnectionPhase.connected;
              final hasConnError = !isLive && ctrl.lastError != null && ctrl.lastError!.isNotEmpty;
              final (modeLabel, modeIcon, modeColor) = _modeMeta(ctrl.approvalMode);

              return AppBar(
                toolbarHeight: 52,
                titleSpacing: 14,
                bottom: const PreferredSize(
                  preferredSize: Size.fromHeight(1),
                  child: Divider(height: 1, color: TelemetryColors.border),
                ),
                title: InkWell(
                  borderRadius: BorderRadius.circular(10),
                  onTap: () => showConnectedDevicesSheet(context, ctrl),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(vertical: 2),
                    child: Row(
                      children: [
                        Container(
                          width: 34,
                          height: 34,
                          decoration: BoxDecoration(
                            color: TelemetryColors.bgPanel,
                            borderRadius: BorderRadius.circular(10),
                            border: Border.all(color: TelemetryColors.border),
                          ),
                          child: Center(
                            child: Container(
                              width: 9,
                              height: 9,
                              decoration: BoxDecoration(
                                shape: BoxShape.circle,
                                color: isLive
                                    ? TelemetryColors.live
                                    : (hasConnError
                                          ? TelemetryColors.danger
                                          : TelemetryColors.warn),
                                boxShadow: [
                                  BoxShadow(
                                    color: (isLive
                                            ? TelemetryColors.live
                                            : (hasConnError
                                                  ? TelemetryColors.danger
                                                  : TelemetryColors.warn))
                                        .withValues(alpha: 0.65),
                                    blurRadius: 8,
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                        const SizedBox(width: 11),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Row(
                                children: [
                                  Flexible(
                                    child: Text(
                                      cleanHost,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: const TextStyle(
                                        fontSize: 15,
                                        fontWeight: FontWeight.w700,
                                        letterSpacing: -0.25,
                                      ),
                                    ),
                                  ),
                                  const SizedBox(width: 2),
                                  const Icon(
                                    Icons.keyboard_arrow_down_rounded,
                                    size: 16,
                                    color: TelemetryColors.textDim,
                                  ),
                                ],
                              ),
                              Row(
                                children: [
                                  Flexible(
                                    child: isLive
                                        ? ValueListenableBuilder<int?>(
                                            valueListenable: ctrl.latencyNotifier,
                                            builder: (context, latency, _) {
                                              if (ctrl.loadingSessions) {
                                                return Text(
                                                  '${ctrl.activeTransport} · Загрузка…',
                                                  maxLines: 1,
                                                  overflow: TextOverflow.ellipsis,
                                                  style: const TextStyle(
                                                    fontSize: 11.5,
                                                    color: TelemetryColors.textSecondary,
                                                  ),
                                                );
                                              }
                                              final latencyTag =
                                                  latency != null ? ' · $latency мс' : '';
                                              return Text(
                                                '${ctrl.activeTransport}$latencyTag',
                                                maxLines: 1,
                                                overflow: TextOverflow.ellipsis,
                                                style: const TextStyle(
                                                  fontSize: 11.5,
                                                  color: TelemetryColors.textSecondary,
                                                ),
                                              );
                                            },
                                          )
                                        : Text(
                                            hasConnError
                                                ? 'Ошибка подключения'
                                                : (ctrl.sessions.isNotEmpty &&
                                                          ctrl.sessionsFromCache
                                                      ? 'Кэш · Подключение…'
                                                      : 'Подключение…'),
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                            style: TextStyle(
                                              fontSize: 11.5,
                                              color: hasConnError
                                                  ? TelemetryColors.danger
                                                  : TelemetryColors.warn,
                                            ),
                                          ),
                                  ),
                                  if (!isLive) ...[
                                    const SizedBox(width: 4),
                                    Icon(
                                      hasConnError
                                          ? Icons.error_outline_rounded
                                          : Icons.refresh_rounded,
                                      size: 13,
                                      color: hasConnError
                                          ? TelemetryColors.danger
                                          : TelemetryColors.warn,
                                    ),
                                  ],
                                ],
                              ),
                            ],
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                actions: [
                  // Tactile Mode Selector Pill
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 11),
                    child: InkWell(
                      borderRadius: BorderRadius.circular(10),
                      onTap: _showApprovalModeSheet,
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                        decoration: BoxDecoration(
                          color: modeColor.withValues(alpha: 0.12),
                          borderRadius: BorderRadius.circular(10),
                          border: Border.all(color: modeColor.withValues(alpha: 0.35)),
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Icon(modeIcon, size: 14, color: modeColor),
                            const SizedBox(width: 5),
                            Text(
                              modeLabel,
                              style: TextStyle(
                                color: modeColor,
                                fontSize: 12,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                  IconButton(
                    tooltip: 'Настройки',
                    icon: const Icon(
                      Icons.tune_rounded,
                      size: 19,
                      color: TelemetryColors.textSecondary,
                    ),
                    onPressed: _showSettingsSheet,
                  ),
                  IconButton(
                    tooltip: 'Сменить компьютер',
                    icon: const Icon(
                      Icons.power_settings_new_rounded,
                      size: 20,
                      color: TelemetryColors.textSecondary,
                    ),
                    onPressed: () => _confirmDisconnect(cleanHost),
                  ),
                  const SizedBox(width: 4),
                ],
              );
            },
          ),
        ),
        body: LayoutBuilder(
          builder: (context, constraints) {
            final isWideLayout = constraints.maxWidth >= 840;
            final detailPaneIndex = _tabIndex == 0 ? 1 : _tabIndex;

            return Stack(
              children: [
                if (isWideLayout)
                  Row(
                    children: [
                      SizedBox(
                        width: 340,
                        child: Container(
                          decoration: const BoxDecoration(
                            border: Border(right: BorderSide(color: TelemetryColors.border)),
                          ),
                          child: _buildSessionsTab(ctrl),
                        ),
                      ),
                      Expanded(
                        child: Column(
                          children: [
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
                              decoration: const BoxDecoration(
                                color: TelemetryColors.bgPanel,
                                border: Border(bottom: BorderSide(color: TelemetryColors.border)),
                              ),
                              child: Row(
                                children: [
                                  _WidePaneTab(
                                    label: 'Агент',
                                    icon: Icons.auto_awesome_rounded,
                                    selected: detailPaneIndex == 1,
                                    onTap: () => setState(() => _tabIndex = 1),
                                  ),
                                  const SizedBox(width: 8),
                                  _WidePaneTab(
                                    label: 'Git Diff (${ctrl.gitFiles.length})',
                                    icon: Icons.difference_outlined,
                                    selected: detailPaneIndex == 2,
                                    onTap: () {
                                      setState(() => _tabIndex = 2);
                                      ctrl.sendRpc('workspace.status', const {});
                                    },
                                  ),
                                  const SizedBox(width: 8),
                                  _WidePaneTab(
                                    label: 'Терминал',
                                    icon: Icons.terminal_rounded,
                                    selected: detailPaneIndex == 3,
                                    onTap: () => setState(() => _tabIndex = 3),
                                  ),
                                ],
                              ),
                            ),
                            Expanded(
                              child: IndexedStack(
                                index: detailPaneIndex - 1,
                                children: _buildDetailTabs(ctrl, detailPaneIndex),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  )
                else
                  IndexedStack(
                    index: _tabIndex,
                    children: [
                      _buildSessionsTab(ctrl, isActive: _tabIndex == 0),
                      ..._buildDetailTabs(ctrl, _tabIndex),
                    ],
                  ),
                ListenableBuilder(
                  listenable: ctrl,
                  builder: (context, _) {
                    if (ctrl.pendingApprovals.isEmpty && ctrl.pendingQuestions.isEmpty) {
                      return const SizedBox.shrink();
                    }
                    final activeQ = ctrl.pendingQuestions.isEmpty
                        ? null
                        : ctrl.pendingQuestions.firstWhere(
                            (q) => q.conversationId == ctrl.activeConversationId,
                            orElse: () => ctrl.pendingQuestions.first,
                          );
                    return Positioned(
                      left: isWideLayout ? 352 : 12,
                      right: 12,
                      bottom: 12,
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          if (activeQ != null)
                            PendingQuestionOverlayCard(
                              question: activeQ,
                              pendingTotal: ctrl.pendingQuestions.length,
                              fontScale: ctrl.chatFontScale,
                              onSubmit: (responses) =>
                                  ctrl.answerPendingQuestion(activeQ.id, responses),
                              onForwardDesktop: () =>
                                  ctrl.forwardQuestionToDesktop(activeQ.id),
                            ),
                          if (activeQ != null && ctrl.pendingApprovals.isNotEmpty)
                            const SizedBox(height: 10),
                          if (ctrl.pendingApprovals.isNotEmpty)
                            ApprovalGateCard(
                              request: ctrl.pendingApprovals.first,
                              queue: ctrl.pendingApprovals,
                              pendingTotal: ctrl.pendingApprovals.length,
                              onDecide: (decision) =>
                                  ctrl.decideApproval(ctrl.pendingApprovals.first.id, decision),
                              onDecideItem: ctrl.decideApproval,
                              onDecideAll: ctrl.decideAllApprovals,
                            ),
                        ],
                      ),
                    );
                  },
                ),
              ],
            );
          },
        ),
        bottomNavigationBar: MediaQuery.sizeOf(context).width >= 840
            ? null
            : ListenableBuilder(
                listenable: ctrl,
                builder: (context, _) => _ModernBottomBar(
                  selectedIndex: _tabIndex,
                  workingCount: ctrl.sessions.where((s) => s.status == 'working').length,
                  gitCount: ctrl.gitFiles.length,
                  hasPendingApproval:
                      ctrl.pendingApprovals.isNotEmpty || ctrl.pendingQuestions.isNotEmpty,
                  onSelect: (idx) {
                    HapticFeedback.selectionClick();
                    if (idx == 1 &&
                        !_creatingNewSession &&
                        ctrl.activeConversationId == null &&
                        ctrl.sessions.isNotEmpty) {
                      ctrl.openSession(ctrl.sessions.first.id);
                    }
                    setState(() => _tabIndex = idx);
                    if (idx == 0) ctrl.sendRpc('sessions.list', const {});
                    if (idx == 2) ctrl.sendRpc('workspace.status', const {});
                  },
                ),
              ),
      ),
    );
  }
}

class _ActiveTabScope extends StatefulWidget {
  final Listenable listenable;
  final bool isActive;
  final WidgetBuilder builder;

  const _ActiveTabScope({
    required this.listenable,
    required this.isActive,
    required this.builder,
  });

  @override
  State<_ActiveTabScope> createState() => _ActiveTabScopeState();
}

class _ActiveTabScopeState extends State<_ActiveTabScope> {
  void _onChanged() {
    if (widget.isActive && mounted) {
      setState(() {});
    }
  }

  @override
  void initState() {
    super.initState();
    if (widget.isActive) {
      widget.listenable.addListener(_onChanged);
    }
  }

  @override
  void didUpdateWidget(covariant _ActiveTabScope oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.listenable != widget.listenable) {
      if (oldWidget.isActive) {
        oldWidget.listenable.removeListener(_onChanged);
      }
      if (widget.isActive) {
        widget.listenable.addListener(_onChanged);
      }
      return;
    }
    if (!oldWidget.isActive && widget.isActive) {
      widget.listenable.addListener(_onChanged);
    } else if (oldWidget.isActive && !widget.isActive) {
      widget.listenable.removeListener(_onChanged);
    }
  }

  @override
  void dispose() {
    if (widget.isActive) {
      widget.listenable.removeListener(_onChanged);
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => widget.builder(context);
}

class _ModernBottomBar extends StatelessWidget {
  final int selectedIndex;
  final int workingCount;
  final int gitCount;
  final bool hasPendingApproval;
  final void Function(int) onSelect;

  const _ModernBottomBar({
    required this.selectedIndex,
    required this.workingCount,
    required this.gitCount,
    required this.hasPendingApproval,
    required this.onSelect,
  });

  @override
  Widget build(BuildContext context) {
    final items = [
      (Icons.grid_view_rounded, Icons.grid_view_outlined, 'Сессии', workingCount, TelemetryColors.live),
      (
        Icons.auto_awesome_rounded,
        Icons.auto_awesome_outlined,
        'Чат',
        hasPendingApproval ? -1 : 0,
        TelemetryColors.warn,
      ),
      (
        Icons.difference_rounded,
        Icons.difference_outlined,
        'Git Diff',
        gitCount,
        TelemetryColors.textSecondary,
      ),
      (
        Icons.terminal_rounded,
        Icons.terminal_outlined,
        'Терминал',
        0,
        TelemetryColors.textSecondary,
      ),
    ];

    return Container(
      decoration: const BoxDecoration(
        color: TelemetryColors.bgPanel,
        border: Border(top: BorderSide(color: TelemetryColors.border)),
      ),
      child: SafeArea(
        top: false,
        child: SizedBox(
          height: 62,
          child: Row(
            children: [
              for (var i = 0; i < items.length; i++)
                Expanded(
                  child: InkWell(
                    onTap: () => onSelect(i),
                    child: _buildItem(
                      active: selectedIndex == i,
                      activeIcon: items[i].$1,
                      inactiveIcon: items[i].$2,
                      label: items[i].$3,
                      countOrDot: items[i].$4,
                      badgeColor: items[i].$5,
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildItem({
    required bool active,
    required IconData activeIcon,
    required IconData inactiveIcon,
    required String label,
    required int countOrDot,
    required Color badgeColor,
  }) {
    final fg = active ? TelemetryColors.textPrimary : TelemetryColors.textDim;

    return Column(
      mainAxisAlignment: MainAxisAlignment.center,
      children: [
        Stack(
          clipBehavior: Clip.none,
          children: [
            AnimatedContainer(
              duration: const Duration(milliseconds: 180),
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 4),
              decoration: BoxDecoration(
                color: active ? TelemetryColors.accent.withValues(alpha: 0.18) : Colors.transparent,
                borderRadius: BorderRadius.circular(99),
              ),
              child: Icon(
                active ? activeIcon : inactiveIcon,
                size: 21,
                color: active ? TelemetryColors.accentBright : fg,
              ),
            ),
            if (countOrDot > 0)
              Positioned(
                right: 0,
                top: -2,
                child: Container(
                  padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                  decoration: BoxDecoration(
                    color: TelemetryColors.bgHover,
                    borderRadius: BorderRadius.circular(99),
                    border: Border.all(color: TelemetryColors.borderStrong),
                  ),
                  child: Text(
                    '$countOrDot',
                    style: TextStyle(
                      fontSize: 9.5,
                      fontWeight: FontWeight.w700,
                      color: badgeColor,
                    ),
                  ),
                ),
              )
            else if (countOrDot == -1)
              Positioned(
                right: 4,
                top: 0,
                child: Container(
                  width: 8,
                  height: 8,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: badgeColor,
                  ),
                ),
              ),
          ],
        ),
        const SizedBox(height: 3),
        Text(
          label,
          style: TextStyle(
            fontSize: 11,
            fontWeight: active ? FontWeight.w600 : FontWeight.w500,
            color: fg,
          ),
        ),
      ],
    );
  }
}

class _ModeOptionTile extends StatelessWidget {
  final bool selected;
  final String title;
  final String subtitle;
  final IconData icon;
  final Color accent;
  final VoidCallback onTap;

  const _ModeOptionTile({
    required this.selected,
    required this.title,
    required this.subtitle,
    required this.icon,
    required this.accent,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return Material(
      color: selected ? accent.withValues(alpha: 0.12) : TelemetryColors.bgElevated,
      borderRadius: BorderRadius.circular(14),
      child: InkWell(
        borderRadius: BorderRadius.circular(14),
        onTap: onTap,
        child: Container(
          padding: const EdgeInsets.all(14),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(14),
            border: Border.all(
              color: selected ? accent.withValues(alpha: 0.55) : TelemetryColors.border,
            ),
          ),
          child: Row(
            children: [
              Icon(icon, color: accent, size: 22),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      title,
                      style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 14.5),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      subtitle,
                      style: const TextStyle(fontSize: 12, color: TelemetryColors.textSecondary),
                    ),
                  ],
                ),
              ),
              if (selected) Icon(Icons.check_circle_rounded, color: accent, size: 20),
            ],
          ),
        ),
      ),
    );
  }
}

class _WidePaneTab extends StatelessWidget {
  final String label;
  final IconData icon;
  final bool selected;
  final VoidCallback onTap;

  const _WidePaneTab({
    required this.label,
    required this.icon,
    required this.selected,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(10),
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
        decoration: BoxDecoration(
          color: selected
              ? TelemetryColors.accent.withValues(alpha: 0.16)
              : TelemetryColors.bgElevated,
          borderRadius: BorderRadius.circular(10),
          border: Border.all(
            color: selected
                ? TelemetryColors.accent.withValues(alpha: 0.5)
                : TelemetryColors.border,
          ),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              icon,
              size: 15,
              color: selected ? TelemetryColors.accentBright : TelemetryColors.textSecondary,
            ),
            const SizedBox(width: 6),
            Text(
              label,
              style: TextStyle(
                fontSize: 12.5,
                fontWeight: selected ? FontWeight.w700 : FontWeight.w500,
                color: selected ? TelemetryColors.textPrimary : TelemetryColors.textSecondary,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
