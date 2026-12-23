import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../models/remote_models.dart';
import '../services/bridge_controller.dart';
import '../theme/telemetry_theme.dart';
import '../utils/media_and_formatters.dart';
import 'code_syntax_highlighter.dart';
import 'sheet_chrome.dart';

Future<void> showWorkspaceFileViewerSheet(
  BuildContext context, {
  required BridgeController ctrl,
  required String rawTarget,
  String? label,
  String? conversationId,
  String? peerId,
  VoidCallback? onOpenGitDiff,
}) async {
  HapticFeedback.selectionClick();
  await showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    backgroundColor: TelemetryColors.bgPanel,
    builder: (ctx) => _WorkspaceFileViewerSheet(
      ctrl: ctrl,
      rawTarget: rawTarget,
      label: label,
      conversationId: conversationId,
      peerId: peerId,
      onOpenGitDiff: onOpenGitDiff,
    ),
  );
}

class _WorkspaceFileViewerSheet extends StatefulWidget {
  final BridgeController ctrl;
  final String rawTarget;
  final String? label;
  final String? conversationId;
  final String? peerId;
  final VoidCallback? onOpenGitDiff;

  const _WorkspaceFileViewerSheet({
    required this.ctrl,
    required this.rawTarget,
    this.label,
    this.conversationId,
    this.peerId,
    this.onOpenGitDiff,
  });

  @override
  State<_WorkspaceFileViewerSheet> createState() => _WorkspaceFileViewerSheetState();
}

class _WorkspaceFileViewerSheetState extends State<_WorkspaceFileViewerSheet> {
  static const int _windowSize = 400;

  late final ParsedFileLinkTarget? _parsed;
  final ScrollController _verticalScrollCtrl = ScrollController();
  final GlobalKey _targetLineKey = GlobalKey();
  final Map<int, List<InlineSpan>> _highlightedLineCache = <int, List<InlineSpan>>{};

  bool _loading = true;
  bool _loadingAbove = false;
  bool _loadingBelow = false;
  int? _errorStatus;
  String? _errorMessage;
  bool _isBinaryError = false;

  String _resolvedPath = '';
  String _relativePath = '';
  String _fileName = '';
  String _language = 'text';
  int _totalLines = 0;
  int _loadedStart = 1;
  int _loadedEnd = 0;
  bool _truncated = false;
  List<String> _lines = const [];
  bool _didScrollToTarget = false;

  int? get _targetStart => _parsed?.startLine;
  int? get _targetEnd => _parsed?.endLine ?? _parsed?.startLine;

  @override
  void initState() {
    super.initState();
    _parsed = parseFileLinkTarget(widget.rawTarget);
    if (_parsed != null) {
      _resolvedPath = _parsed.path;
      _fileName = _basename(_parsed.path);
      _loadInitial();
    } else {
      _loading = false;
      _errorMessage = 'Некорректная ссылка на файл.';
    }
  }

  @override
  void dispose() {
    _verticalScrollCtrl.dispose();
    super.dispose();
  }

  String _basename(String rawPath) {
    final parts = rawPath.replaceAll(r'\', '/').split('/').where((s) => s.isNotEmpty).toList();
    return parts.isEmpty ? rawPath : parts.last;
  }

  String _effectivePeerId() {
    final explicit = (widget.peerId ?? '').trim();
    if (explicit.isNotEmpty) return explicit;
    final conv = (widget.conversationId ?? widget.ctrl.activeConversationId ?? '').trim();
    if (conv.startsWith('peer:')) {
      final rest = conv.substring(5);
      final sep = rest.indexOf(':');
      if (sep > 0) return rest.substring(0, sep).trim();
    }
    return '';
  }

  String? _resolveWorkspaceHint() {
    final convId = (widget.conversationId ?? widget.ctrl.activeConversationId ?? '').trim();
    final matched = convId.isEmpty
        ? null
        : widget.ctrl.sessions
            .where((s) => s.id == convId)
            .cast<SessionSummary?>()
            .firstWhere((_) => true, orElse: () => null);
    if (matched != null && matched.workspaceHint.trim().isNotEmpty) {
      return matched.workspaceHint.trim();
    }
    if (_effectivePeerId().isNotEmpty) {
      return null;
    }
    final activeWs = widget.ctrl.activeWorkspace.trim();
    return activeWs.isNotEmpty ? activeWs : null;
  }

  Future<Map<String, dynamic>?> _fetchWindow(int startLine, int endLine) {
    return widget.ctrl.readWorkspaceFile(
      _parsed!.path,
      startLine: startLine,
      endLine: endLine,
      workspace: _resolveWorkspaceHint(),
      conversationId: widget.conversationId ?? widget.ctrl.activeConversationId,
      peerId: _effectivePeerId(),
    );
  }

  List<String> _splitWindowLines(
    String rawContent,
    int respStart,
    int respEnd,
    int total,
  ) {
    if (total <= 0 || respEnd < respStart) {
      return const <String>[];
    }
    if (rawContent.isEmpty) {
      return const <String>[''];
    }
    return rawContent.split('\n');
  }

  Future<void> _loadInitial() async {
    final parsed = _parsed;
    if (parsed == null) return;
    setState(() {
      _loading = true;
      _errorStatus = null;
      _errorMessage = null;
      _isBinaryError = false;
      _didScrollToTarget = false;
    });

    final start = parsed.startLine != null ? math.max(1, parsed.startLine! - 40) : 1;
    final end = start + _windowSize - 1;
    final res = await _fetchWindow(start, end);
    if (!mounted) return;

    if (res == null || res['ok'] != true) {
      setState(() {
        _loading = false;
        _errorStatus = (res?['status'] as num?)?.toInt();
        _isBinaryError = res?['isBinary'] == true || _errorStatus == 415;
        _errorMessage = (res?['error'] ?? '').toString().trim();
      });
      return;
    }

    final rawContent = (res['content'] ?? '').toString();
    final total = (res['totalLines'] as num?)?.toInt() ?? 0;
    final respStart = (res['startLine'] as num?)?.toInt() ?? start;
    final respEndRaw = (res['endLine'] as num?)?.toInt();
    final respEnd = respEndRaw ??
        (total <= 0
            ? respStart - 1
            : (rawContent.isEmpty
                  ? respStart
                  : respStart + rawContent.split('\n').length - 1));
    final parsedLines = _splitWindowLines(rawContent, respStart, respEnd, total);
    final effectiveEnd = parsedLines.isEmpty ? 0 : respStart + parsedLines.length - 1;

    _highlightedLineCache.clear();
    setState(() {
      _loading = false;
      _resolvedPath = (res['path'] ?? parsed.path).toString();
      _relativePath = (res['relativePath'] ?? '').toString();
      _fileName = (res['fileName'] ?? _basename(_resolvedPath)).toString();
      _language = (res['language'] ?? 'text').toString();
      _totalLines = total;
      _loadedStart = respStart;
      _loadedEnd = effectiveEnd;
      _truncated = res['truncated'] == true || respStart > 1 || effectiveEnd < total;
      _lines = parsedLines;
    });

    if (_targetStart != null && !_didScrollToTarget) {
      _didScrollToTarget = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        final targetCtx = _targetLineKey.currentContext;
        if (targetCtx != null) {
          Scrollable.ensureVisible(
            targetCtx,
            alignment: 0.22,
            duration: const Duration(milliseconds: 220),
            curve: Curves.easeOutCubic,
          );
        }
      });
    }
  }

  Future<void> _loadAbove() async {
    if (_loadingAbove || _loadedStart <= 1 || _parsed == null) return;
    var reqEnd = _loadedStart - 1;
    var reqStart = math.max(1, reqEnd - _windowSize + 1);
    var prevStep = reqEnd - reqStart + 1;
    setState(() => _loadingAbove = true);

    int respStart = reqStart;
    int respEnd = reqEnd;
    int total = _totalLines;
    List<String> prepended = const <String>[];
    var contiguous = false;

    for (var attempt = 0; attempt < 3; attempt++) {
      final res = await _fetchWindow(reqStart, reqEnd);
      if (!mounted) return;

      if (res == null || res['ok'] != true) {
        setState(() => _loadingAbove = false);
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          SnackBar(
            content: Text((res?['error'] ?? 'Не удалось загрузить строки выше').toString()),
            behavior: SnackBarBehavior.floating,
          ),
        );
        return;
      }

      final rawContent = (res['content'] ?? '').toString();
      total = (res['totalLines'] as num?)?.toInt() ?? _totalLines;
      respStart = (res['startLine'] as num?)?.toInt() ?? reqStart;
      final respEndRaw = (res['endLine'] as num?)?.toInt();
      if (respEndRaw != null) {
        respEnd = respEndRaw;
      } else if (total <= 0) {
        respEnd = respStart - 1;
      } else if (rawContent.isEmpty) {
        respEnd = respStart;
      } else {
        respEnd = respStart + rawContent.split('\n').length - 1;
      }
      prepended = _splitWindowLines(rawContent, respStart, respEnd, total);

      if (prepended.isNotEmpty && respEnd >= _loadedStart - 1) {
        contiguous = true;
        break;
      }
      if (attempt == 2) break;
      final returnedSpan = math.max(1, respEnd - respStart + 1);
      final nextStep = attempt == 0
          ? math.max(1, math.min(returnedSpan, prevStep > 1 ? prevStep - 1 : 1))
          : math.max(1, math.min(returnedSpan, prevStep ~/ 2));
      if (nextStep == prevStep && reqStart == 1) {
        break;
      }
      prevStep = nextStep;
      reqEnd = _loadedStart - 1;
      reqStart = math.max(1, reqEnd - nextStep + 1);
    }

    if (!contiguous) {
      setState(() => _loadingAbove = false);
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        const SnackBar(
          content: Text('Не удалось загрузить смежные строки выше (окно обрезано по размеру)'),
          behavior: SnackBarBehavior.floating,
        ),
      );
      return;
    }

    final keepCount = respEnd >= _loadedStart
        ? (_loadedStart - respStart).clamp(0, prepended.length)
        : prepended.length;
    final toPrepend = prepended.sublist(0, keepCount);
    if (toPrepend.isNotEmpty) {
      final shifted = <int, List<InlineSpan>>{};
      for (final entry in _highlightedLineCache.entries) {
        shifted[entry.key + toPrepend.length] = entry.value;
      }
      _highlightedLineCache
        ..clear()
        ..addAll(shifted);
    }

    setState(() {
      _loadingAbove = false;
      _totalLines = math.max(_totalLines, total);
      _loadedStart = _loadedStart - keepCount;
      _lines = [...toPrepend, ..._lines];
      _truncated = _loadedStart > 1 || _loadedEnd < _totalLines;
    });
  }

  Future<void> _loadBelow() async {
    if (_loadingBelow || _loadedEnd >= _totalLines || _parsed == null) return;
    final reqStart = _loadedEnd + 1;
    final reqEnd = math.min(_totalLines, reqStart + _windowSize - 1);
    setState(() => _loadingBelow = true);
    final res = await _fetchWindow(reqStart, reqEnd);
    if (!mounted) return;

    if (res == null || res['ok'] != true) {
      setState(() => _loadingBelow = false);
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        SnackBar(
          content: Text((res?['error'] ?? 'Не удалось загрузить строки ниже').toString()),
          behavior: SnackBarBehavior.floating,
        ),
      );
      return;
    }

    final rawContent = (res['content'] ?? '').toString();
    final total = (res['totalLines'] as num?)?.toInt() ?? _totalLines;
    final respStart = (res['startLine'] as num?)?.toInt() ?? reqStart;
    final respEndRaw = (res['endLine'] as num?)?.toInt();
    final respEnd = respEndRaw ??
        (total <= 0
            ? respStart - 1
            : (rawContent.isEmpty
                  ? respStart
                  : respStart + rawContent.split('\n').length - 1));
    final appended = _splitWindowLines(rawContent, respStart, respEnd, total);

    if (respStart > _loadedEnd + 1) {
      setState(() => _loadingBelow = false);
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        const SnackBar(
          content: Text('Не удалось загрузить смежные строки ниже'),
          behavior: SnackBarBehavior.floating,
        ),
      );
      return;
    }

    final List<String> toAdd;
    if (respStart <= _loadedEnd) {
      final overlap = _loadedEnd - respStart + 1;
      toAdd = overlap >= appended.length ? const <String>[] : appended.sublist(overlap);
    } else {
      toAdd = appended;
    }

    setState(() {
      _loadingBelow = false;
      final nextLines = [..._lines, ...toAdd];
      _lines = nextLines;
      _loadedEnd = nextLines.isEmpty ? 0 : _loadedStart + nextLines.length - 1;
      _totalLines = total > 0 ? total : _totalLines;
      _truncated = _loadedStart > 1 || _loadedEnd < _totalLines;
    });
  }

  List<InlineSpan> _highlightLineCached(int listIndex, String line) {
    final existing = _highlightedLineCache[listIndex];
    if (existing != null) return existing;
    final spans = CodeSyntaxHighlighter.highlight(line, _language);
    _highlightedLineCache[listIndex] = spans;
    return spans;
  }

  void _copyText(String text, String snackLabel) {
    Clipboard.setData(ClipboardData(text: text));
    HapticFeedback.selectionClick();
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      SnackBar(
        content: Text(snackLabel),
        duration: const Duration(milliseconds: 1200),
        behavior: SnackBarBehavior.floating,
      ),
    );
  }

  bool _isTargetLine(int lineNo) {
    final start = _targetStart;
    final end = _targetEnd;
    if (start == null || end == null) return false;
    return lineNo >= start && lineNo <= end;
  }

  Widget _buildErrorView() {
    final offline = widget.ctrl.phase != ConnectionPhase.connected;
    final IconData icon;
    final String title;
    final String detail;
    final Color color;

    if (_parsed == null) {
      icon = Icons.error_outline_rounded;
      title = 'Не удалось загрузить файл';
      detail = _errorMessage?.isNotEmpty == true
          ? _errorMessage!
          : 'Некорректная ссылка на файл.';
      color = TelemetryColors.danger;
    } else if (offline) {
      icon = Icons.wifi_off_rounded;
      title = 'Нет подключения к ПК';
      detail = 'Восстановите соединение, чтобы прочитать файл.';
      color = TelemetryColors.warn;
    } else if (_isBinaryError || _errorStatus == 415) {
      icon = Icons.data_object_rounded;
      title = 'Бинарный файл';
      detail = _errorMessage?.isNotEmpty == true
          ? _errorMessage!
          : 'Этот файл нельзя отобразить как текст.';
      color = TelemetryColors.cyan;
    } else if (_errorStatus == 413) {
      icon = Icons.insert_drive_file_outlined;
      title = 'Файл превышает лимит 2 МБ';
      detail = _errorMessage?.isNotEmpty == true
          ? _errorMessage!
          : 'Чтение ограничено размером 2 MiB.';
      color = TelemetryColors.warn;
    } else if (_errorStatus == 403) {
      icon = Icons.lock_outline_rounded;
      title = 'Доступ к файлу запрещён';
      detail = _errorMessage?.isNotEmpty == true
          ? _errorMessage!
          : 'Файл находится вне разрешённых директорий или защищён.';
      color = TelemetryColors.danger;
    } else if (_errorStatus == 404) {
      icon = Icons.search_off_rounded;
      title = 'Файл не найден';
      detail = _errorMessage?.isNotEmpty == true
          ? _errorMessage!
          : 'Файл был перемещён или удалён.';
      color = TelemetryColors.textSecondary;
    } else {
      icon = Icons.error_outline_rounded;
      title = 'Не удалось загрузить файл';
      detail = _errorMessage?.isNotEmpty == true
          ? _errorMessage!
          : 'Истекло время ожидания ответа от компьютера.';
      color = TelemetryColors.danger;
    }

    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 40, color: color),
            const SizedBox(height: 12),
            Text(
              title,
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
            ),
            const SizedBox(height: 6),
            Text(
              detail,
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 13, color: TelemetryColors.textSecondary),
            ),
            const SizedBox(height: 16),
            Wrap(
              spacing: 10,
              runSpacing: 8,
              alignment: WrapAlignment.center,
              children: [
                if (_parsed != null)
                  FilledButton.icon(
                    onPressed: _loadInitial,
                    icon: const Icon(Icons.refresh_rounded, size: 17),
                    label: const Text('Повторить'),
                  ),
                OutlinedButton.icon(
                  onPressed: () => _copyText(
                    _resolvedPath.isNotEmpty ? _resolvedPath : widget.rawTarget,
                    'Путь скопирован',
                  ),
                  icon: const Icon(Icons.copy_rounded, size: 16),
                  label: const Text('Копировать путь'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildCodeContent() {
    if (_lines.isEmpty && _totalLines == 0) {
      return const Center(
        child: Text(
          'Файл пуст',
          style: TextStyle(fontSize: 13.5, color: TelemetryColors.textSecondary),
        ),
      );
    }

    final fontSize = (12.0 * widget.ctrl.chatFontScale).clamp(10.5, 16.0).toDouble();
    final maxLineNum = math.max(_totalLines, _loadedEnd);
    final digits = math.max(2, maxLineNum.toString().length);
    final gutterWidth = digits * (fontSize * 0.64) + 18;
    final hasAbove = _loadedStart > 1;
    final hasBelow = _loadedEnd < _totalLines;

    return SingleChildScrollView(
      controller: _verticalScrollCtrl,
      padding: const EdgeInsets.only(bottom: 20),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (hasAbove)
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 8, 12, 6),
              child: OutlinedButton.icon(
                onPressed: _loadingAbove ? null : _loadAbove,
                icon: _loadingAbove
                    ? SizedBox(
                        width: 14,
                        height: 14,
                        child: CircularProgressIndicator(
                          strokeWidth: 1.8,
                          value: isFlutterTestRuntime ? 0.65 : null,
                        ),
                      )
                    : const Icon(Icons.arrow_upward_rounded, size: 15),
                label: Text(
                  _loadingAbove ? 'Загрузка…' : 'Загрузить строки выше (1–${_loadedStart - 1})',
                  style: const TextStyle(fontSize: 12),
                ),
              ),
            ),
          Container(
            margin: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
            decoration: BoxDecoration(
              color: TelemetryColors.bgCode,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: TelemetryColors.border),
            ),
            clipBehavior: Clip.antiAlias,
            child: SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.symmetric(vertical: 8),
              child: IntrinsicWidth(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    for (var i = 0; i < _lines.length; i++)
                      _buildCodeLineRow(
                        index: i,
                        lineNo: _loadedStart + i,
                        lineText: _lines[i],
                        fontSize: fontSize,
                        gutterWidth: gutterWidth,
                      ),
                  ],
                ),
              ),
            ),
          ),
          if (hasBelow)
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 6, 12, 8),
              child: OutlinedButton.icon(
                onPressed: _loadingBelow ? null : _loadBelow,
                icon: _loadingBelow
                    ? SizedBox(
                        width: 14,
                        height: 14,
                        child: CircularProgressIndicator(
                          strokeWidth: 1.8,
                          value: isFlutterTestRuntime ? 0.65 : null,
                        ),
                      )
                    : const Icon(Icons.arrow_downward_rounded, size: 15),
                label: Text(
                  _loadingBelow
                      ? 'Загрузка…'
                      : 'Загрузить строки ниже (${_loadedEnd + 1}–$_totalLines)',
                  style: const TextStyle(fontSize: 12),
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildCodeLineRow({
    required int index,
    required int lineNo,
    required String lineText,
    required double fontSize,
    required double gutterWidth,
  }) {
    final highlighted = _isTargetLine(lineNo);
    final isFirstTarget = _targetStart != null && lineNo == _targetStart;
    final row = Container(
      key: isFirstTarget ? _targetLineKey : null,
      padding: const EdgeInsets.only(right: 14, top: 1, bottom: 1),
      decoration: BoxDecoration(
        color: highlighted ? TelemetryColors.accent.withValues(alpha: 0.18) : null,
        border: highlighted
            ? const Border(left: BorderSide(color: TelemetryColors.accentBright, width: 3))
            : const Border(left: BorderSide(color: Colors.transparent, width: 3)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          ExcludeSemantics(
            child: SizedBox(
              width: gutterWidth,
              child: Padding(
                padding: const EdgeInsets.only(right: 10),
                child: Text(
                  '$lineNo',
                  textAlign: TextAlign.right,
                  style: TextStyle(
                    fontFamily: 'monospace',
                    fontSize: fontSize,
                    height: 1.42,
                    fontFeatures: const [FontFeature.tabularFigures()],
                    fontWeight: highlighted ? FontWeight.w700 : FontWeight.w400,
                    color: highlighted ? TelemetryColors.accentBright : const Color(0xFF4B5568),
                  ),
                ),
              ),
            ),
          ),
          SelectableText.rich(
            TextSpan(
              style: TextStyle(
                fontFamily: 'monospace',
                fontSize: fontSize,
                height: 1.42,
                color: const Color(0xFFE2E8F0),
              ),
              children: _highlightLineCached(index, lineText),
            ),
          ),
        ],
      ),
    );
    return row;
  }

  @override
  Widget build(BuildContext context) {
    final displayPath = _relativePath.isNotEmpty
        ? _relativePath
        : (_resolvedPath.isNotEmpty ? _resolvedPath : widget.rawTarget);
    final rangeLabel = _targetStart != null
        ? (_targetEnd != null && _targetEnd != _targetStart
              ? 'L$_targetStart–L$_targetEnd'
              : 'L$_targetStart')
        : null;
    final loadedRangeLabel = _totalLines > 0
        ? 'L$_loadedStart–L$_loadedEnd из $_totalLines'
        : (_lines.isEmpty ? null : 'L$_loadedStart–L$_loadedEnd');

    return DraggableScrollableSheet(
      expand: false,
      initialChildSize: 0.86,
      minChildSize: 0.45,
      maxChildSize: 0.96,
      builder: (ctx, _) => Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 10, 10, 8),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const SheetDragHandle(),
                const SizedBox(height: 10),
                Row(
                  children: [
                    const Icon(
                      Icons.insert_drive_file_outlined,
                      size: 18,
                      color: TelemetryColors.accentBright,
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        _fileName.isNotEmpty
                            ? _fileName
                            : (widget.label?.trim().isNotEmpty == true
                                  ? widget.label!.trim()
                                  : 'Файл'),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
                      ),
                    ),
                    IconButton(
                      tooltip: 'Закрыть',
                      onPressed: () => Navigator.of(ctx).pop(),
                      icon: const Icon(Icons.close_rounded),
                    ),
                  ],
                ),
                Padding(
                  padding: const EdgeInsets.only(right: 8),
                  child: Text(
                    displayPath,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontFamily: 'monospace',
                      fontSize: 11.5,
                      color: TelemetryColors.textSecondary,
                    ),
                  ),
                ),
                const SizedBox(height: 8),
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    if (!_loading && _errorMessage == null && _language.isNotEmpty)
                      CompactHeaderChip(
                        icon: Icons.code_rounded,
                        iconColor: TelemetryColors.cyan,
                        label: _language,
                        fontFamily: 'monospace',
                      ),
                    if (!_loading && _errorMessage == null && loadedRangeLabel != null)
                      CompactHeaderChip(
                        icon: Icons.format_list_numbered_rounded,
                        iconColor: TelemetryColors.textSecondary,
                        label: loadedRangeLabel,
                      ),
                    if (rangeLabel != null)
                      CompactHeaderChip(
                        icon: Icons.my_location_rounded,
                        iconColor: TelemetryColors.accentBright,
                        label: rangeLabel,
                        labelColor: TelemetryColors.accentBright,
                        fillColor: TelemetryColors.accent.withValues(alpha: 0.14),
                        borderColor: TelemetryColors.accent.withValues(alpha: 0.35),
                      ),
                    if (!_loading &&
                        _errorMessage == null &&
                        (_loadedStart > 1 || _loadedEnd < _totalLines || _truncated))
                      const CompactHeaderChip(
                        icon: Icons.unfold_more_rounded,
                        iconColor: TelemetryColors.warn,
                        label: 'Часть файла',
                        labelColor: TelemetryColors.warn,
                      ),
                  ],
                ),
                const SizedBox(height: 8),
                SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: Row(
                    children: [
                      OutlinedButton.icon(
                        style: OutlinedButton.styleFrom(
                          visualDensity: VisualDensity.compact,
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                        ),
                        onPressed: () => _copyText(
                          _resolvedPath.isNotEmpty ? _resolvedPath : widget.rawTarget,
                          'Путь скопирован',
                        ),
                        icon: const Icon(Icons.link_rounded, size: 15),
                        label: const Text('Копировать путь', style: TextStyle(fontSize: 12)),
                      ),
                      const SizedBox(width: 8),
                      OutlinedButton.icon(
                        style: OutlinedButton.styleFrom(
                          visualDensity: VisualDensity.compact,
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                        ),
                        onPressed: _lines.isEmpty
                            ? null
                            : () => _copyText(_lines.join('\n'), 'Код скопирован'),
                        icon: const Icon(Icons.copy_rounded, size: 15),
                        label: const Text('Копировать код', style: TextStyle(fontSize: 12)),
                      ),
                      if (widget.onOpenGitDiff != null) ...[
                        const SizedBox(width: 8),
                        FilledButton.tonalIcon(
                          style: FilledButton.styleFrom(
                            visualDensity: VisualDensity.compact,
                            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                          ),
                          onPressed: widget.onOpenGitDiff,
                          icon: const Icon(Icons.difference_outlined, size: 15),
                          label: const Text('Git Diff', style: TextStyle(fontSize: 12)),
                        ),
                      ],
                    ],
                  ),
                ),
              ],
            ),
          ),
          const Divider(height: 1, color: TelemetryColors.border),
          Expanded(
            child: _loading
                ? Center(
                    child: CircularProgressIndicator(
                      strokeWidth: 2.2,
                      value: isFlutterTestRuntime ? 0.65 : null,
                      color: TelemetryColors.accentBright,
                    ),
                  )
                : (_errorMessage != null ? _buildErrorView() : _buildCodeContent()),
          ),
        ],
      ),
    );
  }
}
