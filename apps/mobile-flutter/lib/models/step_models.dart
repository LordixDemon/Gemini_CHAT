import 'dart:typed_data';

import '../utils/media_and_formatters.dart';

class PendingAttachment {
  final String id;
  final String fileName;
  final String savedPath;
  final String relativePath;
  final int sizeBytes;
  final bool isImage;
  final Uint8List? previewBytes;
  final bool uploading;
  final String? error;

  const PendingAttachment({
    required this.id,
    required this.fileName,
    this.savedPath = '',
    this.relativePath = '',
    required this.sizeBytes,
    required this.isImage,
    this.previewBytes,
    this.uploading = false,
    this.error,
  });

  PendingAttachment copyWith({
    String? savedPath,
    String? relativePath,
    bool? isImage,
    bool? uploading,
    String? error,
    bool clearError = false,
  }) {
    return PendingAttachment(
      id: id,
      fileName: fileName,
      savedPath: savedPath ?? this.savedPath,
      relativePath: relativePath ?? this.relativePath,
      sizeBytes: sizeBytes,
      isImage: isImage ?? this.isImage,
      previewBytes: previewBytes,
      uploading: uploading ?? this.uploading,
      error: clearError ? null : (error ?? this.error),
    );
  }
}

class AgentQuestionItem {
  final String question;
  final List<String> options;
  final bool isMultiSelect;

  const AgentQuestionItem({
    required this.question,
    required this.options,
    this.isMultiSelect = false,
  });

  Map<String, dynamic> toJson() => {
    'question': question,
    'options': options,
    'isMultiSelect': isMultiSelect,
  };

  factory AgentQuestionItem.fromJson(Map<String, dynamic> json) => AgentQuestionItem(
    question: (json['question'] ?? '').toString().trim(),
    options: (json['options'] as List? ?? const [])
        .map((e) => e.toString().trim())
        .where((s) => s.isNotEmpty)
        .toList(),
    isMultiSelect: (json['isMultiSelect'] ?? json['is_multi_select']) == true,
  );
}

class AgentQuestionPrompt {
  final List<AgentQuestionItem> questions;
  final List<String> answers;
  final bool answered;

  const AgentQuestionPrompt({
    required this.questions,
    this.answers = const [],
    this.answered = false,
  });

  Map<String, dynamic> toJson() => {
    'questions': questions.map((q) => q.toJson()).toList(),
    'answers': answers,
    'answered': answered,
  };

  factory AgentQuestionPrompt.fromJson(Map<String, dynamic> json) => AgentQuestionPrompt(
    questions: (json['questions'] as List? ?? const [])
        .whereType<Map>()
        .map((e) => AgentQuestionItem.fromJson(Map<String, dynamic>.from(e)))
        .where((q) => q.question.isNotEmpty)
        .toList(),
    answers: (json['answers'] as List? ?? const []).map((e) => e.toString()).toList(),
    answered: json['answered'] == true,
  );
}

class ToolCallInfo {
  final String name;
  final String summary;
  final String? artifactFileName;
  final String? artifactSummary;
  final AgentQuestionPrompt? questionPrompt;

  const ToolCallInfo({
    required this.name,
    required this.summary,
    this.artifactFileName,
    this.artifactSummary,
    this.questionPrompt,
  });

  Map<String, dynamic> toJson() => {
    'name': name,
    'summary': summary,
    if (artifactFileName != null) 'artifactFileName': artifactFileName,
    if (artifactSummary != null) 'artifactSummary': artifactSummary,
    if (questionPrompt != null) 'questionPrompt': questionPrompt!.toJson(),
  };

  factory ToolCallInfo.fromJson(Map<String, dynamic> json) {
    final artFile = json['artifactFileName']?.toString().trim();
    final artSum = json['artifactSummary']?.toString().trim();
    final rawQ = json['questionPrompt'];
    AgentQuestionPrompt? qPrompt;
    if (rawQ is Map) {
      final parsedQ = AgentQuestionPrompt.fromJson(Map<String, dynamic>.from(rawQ));
      if (parsedQ.questions.isNotEmpty) qPrompt = parsedQ;
    }
    return ToolCallInfo(
      name: (json['name'] ?? 'tool').toString(),
      summary: (json['summary'] ?? json['name'] ?? 'Tool').toString(),
      artifactFileName: (artFile != null && artFile.isNotEmpty) ? artFile : null,
      artifactSummary: (artSum != null && artSum.isNotEmpty) ? artSum : null,
      questionPrompt: qPrompt,
    );
  }
}

class StepMediaItem {
  final String uri;
  final String path;
  final String fileName;
  final String mimeType;

  const StepMediaItem({
    required this.uri,
    required this.path,
    required this.fileName,
    required this.mimeType,
  });

  String get preferredRef => path.isNotEmpty ? path : uri;

  Map<String, dynamic> toJson() => {
    'uri': uri,
    'path': path,
    'fileName': fileName,
    'mimeType': mimeType,
  };

  factory StepMediaItem.fromJson(Map<String, dynamic> json) {
    final uri = (json['uri'] ?? '').toString().trim();
    final path = (json['path'] ?? '').toString().trim();
    final rawName = (json['fileName'] ?? '').toString().trim();
    final rawTarget = path.isNotEmpty ? path : uri;
    final fallbackName = rawTarget.split('/').where((s) => s.isNotEmpty).lastOrNull ?? 'image';
    return StepMediaItem(
      uri: uri,
      path: path,
      fileName: rawName.isNotEmpty ? rawName : fallbackName,
      mimeType: (json['mimeType'] ?? json['mime_type'] ?? 'image/png').toString(),
    );
  }
}

class AgentStep {
  static const int optimisticStepIndex = 999999;

  final int seq;
  final int stepIndex;
  final String role;
  final String status;
  final String source;
  final String thinking;
  final String content;
  final List<ToolCallInfo> toolCalls;
  final List<StepMediaItem> media;

  const AgentStep({
    int? seq,
    required this.stepIndex,
    required this.role,
    required this.status,
    this.source = '',
    required this.thinking,
    required this.content,
    required this.toolCalls,
    this.media = const [],
  }) : seq = seq ?? stepIndex;

  bool get isOptimistic => stepIndex == optimisticStepIndex;

  AgentStep copyWith({String? status, String? content, List<StepMediaItem>? media}) => AgentStep(
    seq: seq,
    stepIndex: stepIndex,
    role: role,
    status: status ?? this.status,
    source: source,
    thinking: thinking,
    content: content ?? this.content,
    toolCalls: toolCalls,
    media: media ?? this.media,
  );

  Map<String, dynamic> toJson() => {
    'seq': seq,
    'stepIndex': stepIndex,
    'role': role,
    'status': status,
    'source': source,
    'thinking': thinking,
    'content': content,
    'toolCalls': toolCalls.map((t) => t.toJson()).toList(),
    if (media.isNotEmpty) 'media': media.map((m) => m.toJson()).toList(),
  };

  factory AgentStep.fromJson(Map<String, dynamic> json) {
    final rawTools = json['toolCalls'];
    final tools = rawTools is List
        ? rawTools
              .whereType<Map>()
              .map((e) => ToolCallInfo.fromJson(Map<String, dynamic>.from(e)))
              .toList()
        : <ToolCallInfo>[];
    final rawMedia = json['media'];
    final media = rawMedia is List
        ? rawMedia
              .whereType<Map>()
              .map((e) => StepMediaItem.fromJson(Map<String, dynamic>.from(e)))
              .toList()
        : <StepMediaItem>[];
    final stepIdx = (json['stepIndex'] as num?)?.toInt() ?? 0;
    final seqVal = (json['seq'] as num?)?.toInt() ?? stepIdx;
    return AgentStep(
      seq: seqVal,
      stepIndex: stepIdx,
      role: (json['role'] ?? 'assistant').toString(),
      status: (json['status'] ?? 'DONE').toString(),
      source: (json['source'] ?? '').toString(),
      thinking: (json['thinking'] ?? '').toString(),
      content: (json['content'] ?? '').toString(),
      toolCalls: tools,
      media: media,
    );
  }
}

class ArtifactInfo {
  final String fileName;
  final String kind;
  final String mimeType;
  final int sizeBytes;

  const ArtifactInfo({
    required this.fileName,
    this.kind = 'markdown',
    this.mimeType = 'text/markdown',
    required this.sizeBytes,
  });

  bool get isImage => kind == 'image' || mimeType.toLowerCase().startsWith('image/');

  Map<String, dynamic> toJson() => {
    'fileName': fileName,
    'kind': kind,
    'mimeType': mimeType,
    'sizeBytes': sizeBytes,
  };

  factory ArtifactInfo.fromJson(Map<String, dynamic> json) {
    final name = (json['fileName'] ?? '').toString();
    final rawKind = (json['kind'] ?? '').toString().trim();
    final rawMime = (json['mimeType'] ?? '').toString().trim();
    final isImgByExt = imageFileNameRe.hasMatch(name);
    final resolvedKind = rawKind.isNotEmpty
        ? rawKind
        : (isImgByExt ? 'image' : 'markdown');
    final resolvedMime = rawMime.isNotEmpty
        ? rawMime
        : (resolvedKind == 'image' ? 'image/png' : 'text/markdown');
    return ArtifactInfo(
      fileName: name,
      kind: resolvedKind,
      mimeType: resolvedMime,
      sizeBytes: (json['sizeBytes'] as num?)?.toInt() ?? 0,
    );
  }
}
