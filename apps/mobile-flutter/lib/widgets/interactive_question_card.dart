import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../models/remote_models.dart';
import '../theme/telemetry_theme.dart';

typedef QuestionResponseDraft = ({
  String question,
  List<String> selectedOptions,
  String customAnswer,
});

class InteractiveQuestionCard extends StatefulWidget {
  final AgentQuestionPrompt prompt;
  final bool locallySubmitted;
  final bool waitingOnDesktop;
  final void Function(List<QuestionResponseDraft> responses) onSubmit;
  final double fontScale;

  const InteractiveQuestionCard({
    super.key,
    required this.prompt,
    required this.locallySubmitted,
    required this.onSubmit,
    this.waitingOnDesktop = false,
    this.fontScale = 1.0,
  });

  @override
  State<InteractiveQuestionCard> createState() => _InteractiveQuestionCardState();
}

class _InteractiveQuestionCardState extends State<InteractiveQuestionCard> {
  static final RegExp _recommendedPrefixRe =
      RegExp(r'^\(Recommended\)\s*', caseSensitive: false);

  final Map<int, Set<int>> _selectedByQuestion = {};
  final Map<int, bool> _customOpenByQuestion = {};
  final Map<int, TextEditingController> _customCtrls = {};
  bool _expandedHistory = true;

  @override
  void initState() {
    super.initState();
    _initControllers();
    _expandedHistory = widget.prompt.questions.length <= 2;
  }

  @override
  void didUpdateWidget(covariant InteractiveQuestionCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.prompt.questions.length != widget.prompt.questions.length) {
      _disposeControllers();
      _selectedByQuestion.clear();
      _customOpenByQuestion.clear();
      _initControllers();
    }
  }

  void _initControllers() {
    for (var i = 0; i < widget.prompt.questions.length; i++) {
      _customCtrls[i] = TextEditingController();
    }
  }

  void _disposeControllers() {
    for (final c in _customCtrls.values) {
      c.dispose();
    }
    _customCtrls.clear();
  }

  @override
  void dispose() {
    _disposeControllers();
    super.dispose();
  }

  bool _isRecommendedOption(String raw) => _recommendedPrefixRe.hasMatch(raw.trim());

  String _cleanOptionLabel(String raw) {
    final cleaned = raw.trim().replaceFirst(_recommendedPrefixRe, '').trim();
    return cleaned.isEmpty ? raw.trim() : cleaned;
  }

  bool get _hasAnyRecommended => widget.prompt.questions.any(
        (q) => q.options.any(_isRecommendedOption),
      );

  bool _isQuestionAnswered(int qIdx) {
    if ((_selectedByQuestion[qIdx]?.isNotEmpty ?? false)) return true;
    final customOpen = _customOpenByQuestion[qIdx] ?? false;
    final customText = _customCtrls[qIdx]?.text.trim() ?? '';
    return customOpen && customText.isNotEmpty;
  }

  int get _answeredCount {
    var count = 0;
    for (var i = 0; i < widget.prompt.questions.length; i++) {
      if (_isQuestionAnswered(i)) count++;
    }
    return count;
  }

  void _selectAllRecommended() {
    HapticFeedback.selectionClick();
    setState(() {
      for (var i = 0; i < widget.prompt.questions.length; i++) {
        final q = widget.prompt.questions[i];
        final recIdx = q.options.indexWhere(_isRecommendedOption);
        if (recIdx != -1) {
          _selectedByQuestion[i] = {recIdx};
          _customOpenByQuestion[i] = false;
        }
      }
    });
  }

  void _toggleOption(int qIdx, int optIdx, bool isMultiSelect) {
    HapticFeedback.selectionClick();
    setState(() {
      final current = _selectedByQuestion.putIfAbsent(qIdx, () => <int>{});
      if (isMultiSelect) {
        if (current.contains(optIdx)) {
          current.remove(optIdx);
        } else {
          current.add(optIdx);
        }
      } else {
        if (current.contains(optIdx) && current.length == 1) {
          current.clear();
        } else {
          current
            ..clear()
            ..add(optIdx);
          _customOpenByQuestion[qIdx] = false;
        }
      }
    });
  }

  void _handleSubmit() {
    if (_answeredCount == 0) return;
    HapticFeedback.lightImpact();
    FocusScope.of(context).unfocus();
    final responses = <QuestionResponseDraft>[];
    for (var i = 0; i < widget.prompt.questions.length; i++) {
      final q = widget.prompt.questions[i];
      final selectedIndices = (_selectedByQuestion[i] ?? const <int>{}).toList()..sort();
      final selectedOptions = [
        for (final idx in selectedIndices)
          if (idx >= 0 && idx < q.options.length) _cleanOptionLabel(q.options[idx]),
      ];
      final customOpen = _customOpenByQuestion[i] ?? false;
      final customText = customOpen ? (_customCtrls[i]?.text.trim() ?? '') : '';
      responses.add((
        question: q.question,
        selectedOptions: selectedOptions,
        customAnswer: customText,
      ));
    }
    widget.onSubmit(responses);
  }

  @override
  Widget build(BuildContext context) {
    final questions = widget.prompt.questions;
    if (questions.isEmpty) return const SizedBox.shrink();

    final isResolved = widget.prompt.answered || widget.locallySubmitted;
    if (isResolved) {
      return _buildResolvedCard(questions);
    }
    if (widget.waitingOnDesktop) {
      return _buildWaitingOnDesktopCard(questions);
    }
    return _buildPendingCard(questions);
  }

  Widget _buildWaitingOnDesktopCard(List<AgentQuestionItem> questions) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: TelemetryColors.bgElevated,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: TelemetryColors.warn.withValues(alpha: 0.45)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 28,
                height: 28,
                decoration: BoxDecoration(
                  color: TelemetryColors.warn.withValues(alpha: 0.14),
                  borderRadius: BorderRadius.circular(8),
                ),
                child: const Icon(
                  Icons.desktop_windows_outlined,
                  size: 16,
                  color: TelemetryColors.warn,
                ),
              ),
              const SizedBox(width: 9),
              Expanded(
                child: Text(
                  questions.length == 1
                      ? 'Вопрос от агента'
                      : 'Вопросы от агента (${questions.length})',
                  style: const TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w700,
                    color: TelemetryColors.textPrimary,
                  ),
                ),
              ),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2.5),
                decoration: BoxDecoration(
                  color: TelemetryColors.warn.withValues(alpha: 0.15),
                  borderRadius: BorderRadius.circular(99),
                ),
                child: const Text(
                  'Ожидает на ПК',
                  style: TextStyle(
                    fontSize: 10.5,
                    fontWeight: FontWeight.w700,
                    color: TelemetryColors.warn,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          for (var i = 0; i < questions.length; i++) ...[
            if (i > 0) const SizedBox(height: 6),
            Text(
              questions.length == 1
                  ? questions[i].question
                  : '${i + 1}. ${questions[i].question}',
              style: TextStyle(
                fontSize: 12.5 * widget.fontScale,
                fontWeight: FontWeight.w600,
                color: TelemetryColors.textSecondary,
              ),
            ),
          ],
          const SizedBox(height: 6),
          const Text(
            'Агент ждёт ответа в окне Antigravity на компьютере.',
            style: TextStyle(fontSize: 11, color: TelemetryColors.textDim),
          ),
        ],
      ),
    );
  }

  Widget _buildResolvedCard(List<AgentQuestionItem> questions) {
    final answers = widget.prompt.answers;
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: TelemetryColors.bgElevated,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: TelemetryColors.live.withValues(alpha: 0.35)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          InkWell(
            borderRadius: BorderRadius.circular(8),
            onTap: questions.length > 1
                ? () {
                    HapticFeedback.selectionClick();
                    setState(() => _expandedHistory = !_expandedHistory);
                  }
                : null,
            child: Row(
              children: [
                Container(
                  width: 28,
                  height: 28,
                  decoration: BoxDecoration(
                    color: TelemetryColors.live.withValues(alpha: 0.14),
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: const Icon(
                    Icons.check_circle_outline_rounded,
                    size: 16,
                    color: TelemetryColors.live,
                  ),
                ),
                const SizedBox(width: 9),
                Expanded(
                  child: Text(
                    questions.length == 1
                        ? 'Вопрос от агента'
                        : 'Вопросы от агента (${questions.length})',
                    style: const TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w700,
                      color: TelemetryColors.textPrimary,
                    ),
                  ),
                ),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2.5),
                  decoration: BoxDecoration(
                    color: TelemetryColors.live.withValues(alpha: 0.15),
                    borderRadius: BorderRadius.circular(99),
                  ),
                  child: const Text(
                    'Отвечено',
                    style: TextStyle(
                      fontSize: 10.5,
                      fontWeight: FontWeight.w700,
                      color: TelemetryColors.live,
                    ),
                  ),
                ),
                if (questions.length > 1) ...[
                  const SizedBox(width: 4),
                  Icon(
                    _expandedHistory ? Icons.expand_less_rounded : Icons.expand_more_rounded,
                    size: 18,
                    color: TelemetryColors.textDim,
                  ),
                ],
              ],
            ),
          ),
          if (_expandedHistory) ...[
            const SizedBox(height: 10),
            for (var i = 0; i < questions.length; i++) ...[
              if (i > 0) const SizedBox(height: 8),
              Container(
                width: double.infinity,
                padding: const EdgeInsets.fromLTRB(10, 8, 10, 8),
                decoration: BoxDecoration(
                  color: TelemetryColors.bgPanel,
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: TelemetryColors.border),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      questions.length > 1
                          ? '${i + 1}. ${questions[i].question}'
                          : questions[i].question,
                      style: TextStyle(
                        fontSize: 12.5 * widget.fontScale,
                        fontWeight: FontWeight.w600,
                        color: TelemetryColors.textSecondary,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        const Padding(
                          padding: EdgeInsets.only(top: 2),
                          child: Icon(
                            Icons.subdirectory_arrow_right_rounded,
                            size: 14,
                            color: TelemetryColors.live,
                          ),
                        ),
                        const SizedBox(width: 5),
                        Expanded(
                          child: Text(
                            (i < answers.length && answers[i].trim().isNotEmpty)
                                ? answers[i].trim()
                                : 'Ответ отправлен в чате',
                            style: TextStyle(
                              fontSize: 12.5 * widget.fontScale,
                              fontWeight: FontWeight.w600,
                              color: TelemetryColors.textPrimary,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ],
          ],
        ],
      ),
    );
  }

  Widget _buildPendingCard(List<AgentQuestionItem> questions) {
    final total = questions.length;
    final answered = _answeredCount;

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(13),
      decoration: BoxDecoration(
        color: TelemetryColors.bgElevated,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: TelemetryColors.cyan.withValues(alpha: 0.45), width: 1.1),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Container(
                width: 30,
                height: 30,
                decoration: BoxDecoration(
                  color: TelemetryColors.cyan.withValues(alpha: 0.15),
                  borderRadius: BorderRadius.circular(9),
                ),
                child: const Icon(Icons.quiz_outlined, size: 17, color: TelemetryColors.cyan),
              ),
              const SizedBox(width: 9),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      total == 1 ? 'Вопрос от агента' : 'Вопросы от агента ($total)',
                      style: const TextStyle(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w700,
                        color: TelemetryColors.textPrimary,
                      ),
                    ),
                    const Text(
                      'Ждёт ответа · выберите варианты ниже',
                      style: TextStyle(fontSize: 11, color: TelemetryColors.cyan),
                    ),
                  ],
                ),
              ),
            ],
          ),
          if (_hasAnyRecommended) ...[
            const SizedBox(height: 10),
            Align(
              alignment: Alignment.centerLeft,
              child: InkWell(
                borderRadius: BorderRadius.circular(9),
                onTap: _selectAllRecommended,
                child: Container(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                  decoration: BoxDecoration(
                    color: TelemetryColors.live.withValues(alpha: 0.13),
                    borderRadius: BorderRadius.circular(9),
                    border: Border.all(color: TelemetryColors.live.withValues(alpha: 0.35)),
                  ),
                  child: const Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(Icons.auto_awesome_rounded, size: 14, color: TelemetryColors.live),
                      SizedBox(width: 6),
                      Text(
                        'Выбрать рекомендуемые',
                        style: TextStyle(
                          fontSize: 11.5,
                          fontWeight: FontWeight.w700,
                          color: TelemetryColors.live,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ],
          const SizedBox(height: 12),
          for (var qIdx = 0; qIdx < total; qIdx++) ...[
            if (qIdx > 0) ...[
              const SizedBox(height: 14),
              const Divider(height: 1, color: TelemetryColors.border),
              const SizedBox(height: 12),
            ],
            _buildSingleQuestion(qIdx, questions[qIdx], total > 1),
          ],
          const SizedBox(height: 14),
          SizedBox(
            height: 44,
            child: FilledButton.icon(
              onPressed: answered > 0 ? _handleSubmit : null,
              icon: const Icon(Icons.send_rounded, size: 17),
              label: Text(
                total == 1
                    ? 'Отправить ответ'
                    : 'Отправить ответы ($answered/$total)',
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildSingleQuestion(int qIdx, AgentQuestionItem q, bool numbered) {
    final selected = _selectedByQuestion[qIdx] ?? const <int>{};
    final customOpen = _customOpenByQuestion[qIdx] ?? false;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          numbered ? '${qIdx + 1}. ${q.question}' : q.question,
          style: TextStyle(
            fontSize: 13.5 * widget.fontScale,
            fontWeight: FontWeight.w700,
            height: 1.35,
            color: TelemetryColors.textPrimary,
          ),
        ),
        if (q.isMultiSelect)
          const Padding(
            padding: EdgeInsets.only(top: 3),
            child: Text(
              'Можно выбрать несколько вариантов',
              style: TextStyle(fontSize: 11, color: TelemetryColors.textDim),
            ),
          ),
        const SizedBox(height: 8),
        for (var optIdx = 0; optIdx < q.options.length; optIdx++) ...[
          Builder(
            builder: (_) {
              final raw = q.options[optIdx];
              final isSelected = selected.contains(optIdx);
              final isRec = _isRecommendedOption(raw);
              final label = _cleanOptionLabel(raw);
              return Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: Material(
                  color: isSelected
                      ? TelemetryColors.accent.withValues(alpha: 0.16)
                      : TelemetryColors.bgPanel,
                  borderRadius: BorderRadius.circular(11),
                  child: InkWell(
                    borderRadius: BorderRadius.circular(11),
                    onTap: () => _toggleOption(qIdx, optIdx, q.isMultiSelect),
                    child: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 9),
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(11),
                        border: Border.all(
                          color: isSelected
                              ? TelemetryColors.accent.withValues(alpha: 0.75)
                              : TelemetryColors.border,
                          width: isSelected ? 1.2 : 1.0,
                        ),
                      ),
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Padding(
                            padding: const EdgeInsets.only(top: 1.5),
                            child: Icon(
                              q.isMultiSelect
                                  ? (isSelected
                                        ? Icons.check_box_rounded
                                        : Icons.check_box_outline_blank_rounded)
                                  : (isSelected
                                        ? Icons.radio_button_checked_rounded
                                        : Icons.radio_button_off_rounded),
                              size: 18,
                              color: isSelected
                                  ? TelemetryColors.accentBright
                                  : TelemetryColors.textDim,
                            ),
                          ),
                          const SizedBox(width: 9),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                if (isRec) ...[
                                  Container(
                                    margin: const EdgeInsets.only(bottom: 4),
                                    padding: const EdgeInsets.symmetric(
                                      horizontal: 6,
                                      vertical: 1.5,
                                    ),
                                    decoration: BoxDecoration(
                                      color: TelemetryColors.live.withValues(alpha: 0.15),
                                      borderRadius: BorderRadius.circular(99),
                                    ),
                                    child: const Text(
                                      'Рекомендуется',
                                      style: TextStyle(
                                        fontSize: 10,
                                        fontWeight: FontWeight.w700,
                                        color: TelemetryColors.live,
                                      ),
                                    ),
                                  ),
                                ],
                                Text(
                                  label,
                                  style: TextStyle(
                                    fontSize: 12.8 * widget.fontScale,
                                    height: 1.35,
                                    color: isSelected
                                        ? TelemetryColors.textPrimary
                                        : TelemetryColors.textSecondary,
                                    fontWeight: isSelected ? FontWeight.w600 : FontWeight.w400,
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              );
            },
          ),
        ],
        Material(
          color: customOpen
              ? TelemetryColors.cyan.withValues(alpha: 0.12)
              : TelemetryColors.bgPanel,
          borderRadius: BorderRadius.circular(11),
          child: InkWell(
            borderRadius: BorderRadius.circular(11),
            onTap: () {
              HapticFeedback.selectionClick();
              setState(() {
                final next = !customOpen;
                _customOpenByQuestion[qIdx] = next;
                if (next && !q.isMultiSelect) {
                  _selectedByQuestion[qIdx]?.clear();
                }
              });
            },
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(11),
                border: Border.all(
                  color: customOpen
                      ? TelemetryColors.cyan.withValues(alpha: 0.55)
                      : TelemetryColors.border,
                ),
              ),
              child: Row(
                children: [
                  Icon(
                    Icons.edit_outlined,
                    size: 16,
                    color: customOpen ? TelemetryColors.cyan : TelemetryColors.textDim,
                  ),
                  const SizedBox(width: 9),
                  Text(
                    'Свой вариант…',
                    style: TextStyle(
                      fontSize: 12.5 * widget.fontScale,
                      fontWeight: FontWeight.w600,
                      color: customOpen ? TelemetryColors.cyan : TelemetryColors.textSecondary,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
        if (customOpen) ...[
          const SizedBox(height: 8),
          TextField(
            controller: _customCtrls[qIdx],
            minLines: 1,
            maxLines: 3,
            onChanged: (_) => setState(() {}),
            style: TextStyle(fontSize: 13 * widget.fontScale),
            decoration: const InputDecoration(
              hintText: 'Введите свой ответ…',
              contentPadding: EdgeInsets.symmetric(horizontal: 12, vertical: 10),
            ),
          ),
        ],
      ],
    );
  }
}

class PendingQuestionOverlayCard extends StatefulWidget {
  final PendingQuestion question;
  final int pendingTotal;
  final void Function(List<QuestionResponseDraft> responses) onSubmit;
  final VoidCallback onForwardDesktop;
  final double fontScale;

  const PendingQuestionOverlayCard({
    super.key,
    required this.question,
    required this.pendingTotal,
    required this.onSubmit,
    required this.onForwardDesktop,
    this.fontScale = 1.0,
  });

  @override
  State<PendingQuestionOverlayCard> createState() => _PendingQuestionOverlayCardState();
}

class _PendingQuestionOverlayCardState extends State<PendingQuestionOverlayCard> {
  Timer? _countdownTimer;

  @override
  void initState() {
    super.initState();
    _countdownTimer = Timer.periodic(const Duration(seconds: 1), (_) {
      if (mounted) setState(() {});
    });
  }

  @override
  void dispose() {
    _countdownTimer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final nowMs = DateTime.now().millisecondsSinceEpoch;
    final totalMs = widget.question.totalDurationMs;
    final remainMs = (widget.question.expiresAtMs - nowMs).clamp(0, totalMs);
    final remainSec = (remainMs / 1000).ceil();
    final progress = (remainMs / totalMs).clamp(0.0, 1.0);
    final maxH = MediaQuery.of(context).size.height * 0.62;

    return Container(
      decoration: BoxDecoration(
        color: TelemetryColors.bgPanel,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: TelemetryColors.cyan.withValues(alpha: 0.6), width: 1.2),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: 0.45),
            blurRadius: 18,
            offset: const Offset(0, 6),
          ),
        ],
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          LinearProgressIndicator(
            value: progress,
            minHeight: 3,
            backgroundColor: TelemetryColors.border,
            valueColor: const AlwaysStoppedAnimation<Color>(TelemetryColors.cyan),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 8, 8, 4),
            child: Row(
              children: [
                const Icon(Icons.bolt_rounded, size: 16, color: TelemetryColors.cyan),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    widget.pendingTotal > 1
                        ? 'Ожидает ответа (${widget.pendingTotal}) · $remainSecс'
                        : 'Агент ждёт ответа · $remainSecс',
                    style: const TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w700,
                      color: TelemetryColors.cyan,
                    ),
                  ),
                ),
                TextButton.icon(
                  onPressed: widget.onForwardDesktop,
                  icon: const Icon(Icons.desktop_windows_outlined, size: 15),
                  label: const Text('На ПК'),
                  style: TextButton.styleFrom(
                    foregroundColor: TelemetryColors.textSecondary,
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                    minimumSize: const Size(0, 30),
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                ),
              ],
            ),
          ),
          ConstrainedBox(
            constraints: BoxConstraints(maxHeight: maxH),
            child: SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(10, 2, 10, 10),
              child: InteractiveQuestionCard(
                key: ValueKey('pending_q_${widget.question.id}'),
                prompt: AgentQuestionPrompt(
                  questions: widget.question.questions,
                  answered: false,
                ),
                locallySubmitted: false,
                fontScale: widget.fontScale,
                onSubmit: widget.onSubmit,
              ),
            ),
          ),
        ],
      ),
    );
  }
}
