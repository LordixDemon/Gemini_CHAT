class SessionTokenUsage {
  final int input;
  final int output;
  final int cacheRead;
  final int contextTokens;
  final int contextLimit;

  const SessionTokenUsage({
    this.input = 0,
    this.output = 0,
    this.cacheRead = 0,
    this.contextTokens = 0,
    this.contextLimit = 1000000,
  });

  double get contextFillRatio =>
      contextLimit > 0 ? (contextTokens / contextLimit).clamp(0.0, 1.0) : 0.0;

  Map<String, dynamic> toJson() => {
    'input': input,
    'output': output,
    'cacheRead': cacheRead,
    'contextTokens': contextTokens,
    'contextLimit': contextLimit,
  };

  factory SessionTokenUsage.fromJson(Map<String, dynamic> json) => SessionTokenUsage(
    input: (json['input'] as num?)?.toInt() ?? 0,
    output: (json['output'] as num?)?.toInt() ?? 0,
    cacheRead: (json['cacheRead'] as num?)?.toInt() ?? 0,
    contextTokens: (json['contextTokens'] as num?)?.toInt() ?? 0,
    contextLimit: (json['contextLimit'] as num?)?.toInt() ?? 1000000,
  );
}

class SessionSummary {
  final String id;
  final String title;
  final String status;
  final int stepCount;
  final String lastActivity;
  final int artifactCount;
  final int updatedAtMs;
  final String workspaceHint;
  final String workspaceName;
  final bool isSubagent;
  final bool hasPendingQuestion;
  final String model;
  final int subagentCount;
  final SessionTokenUsage? tokens;
  final String hostId;
  final String hostName;
  final bool isRemotePeer;

  const SessionSummary({
    required this.id,
    required this.title,
    required this.status,
    required this.stepCount,
    required this.lastActivity,
    required this.artifactCount,
    required this.updatedAtMs,
    this.workspaceHint = '',
    this.workspaceName = '',
    this.isSubagent = false,
    this.hasPendingQuestion = false,
    this.model = '',
    this.subagentCount = 0,
    this.tokens,
    this.hostId = '',
    this.hostName = '',
    this.isRemotePeer = false,
  });

  SessionSummary copyWith({
    String? status,
    String? lastActivity,
    bool? isSubagent,
    bool? hasPendingQuestion,
    String? model,
    int? subagentCount,
    SessionTokenUsage? tokens,
  }) =>
      SessionSummary(
        id: id,
        title: title,
        status: status ?? this.status,
        stepCount: stepCount,
        lastActivity: lastActivity ?? this.lastActivity,
        artifactCount: artifactCount,
        updatedAtMs: updatedAtMs,
        workspaceHint: workspaceHint,
        workspaceName: workspaceName,
        isSubagent: isSubagent ?? this.isSubagent,
        hasPendingQuestion: hasPendingQuestion ?? this.hasPendingQuestion,
        model: model ?? this.model,
        subagentCount: subagentCount ?? this.subagentCount,
        tokens: tokens ?? this.tokens,
        hostId: hostId,
        hostName: hostName,
        isRemotePeer: isRemotePeer,
      );

  Map<String, dynamic> toJson() => {
    'id': id,
    'title': title,
    'status': status,
    'stepCount': stepCount,
    'lastActivity': lastActivity,
    'artifactCount': artifactCount,
    'updatedAtMs': updatedAtMs,
    'workspaceHint': workspaceHint,
    'workspaceName': workspaceName,
    'isSubagent': isSubagent,
    'hasPendingQuestion': hasPendingQuestion,
    'model': model,
    'subagentCount': subagentCount,
    if (tokens != null) 'tokens': tokens!.toJson(),
    if (hostId.isNotEmpty) 'hostId': hostId,
    if (hostName.isNotEmpty) 'hostName': hostName,
    if (isRemotePeer) 'isRemotePeer': true,
  };

  factory SessionSummary.fromJson(Map<String, dynamic> json) {
    final hint = (json['workspaceHint'] ?? '').toString();
    var wsName = (json['workspaceName'] ?? '').toString();
    if (wsName.isEmpty && hint.isNotEmpty) {
      final parts = hint.replaceAll('\\', '/').split('/').where((s) => s.isNotEmpty).toList();
      if (parts.isNotEmpty) wsName = parts.last;
    }
    return SessionSummary(
      id: (json['id'] ?? '').toString(),
      title: (json['title'] ?? 'Session').toString(),
      status: (json['status'] ?? 'idle').toString(),
      stepCount: (json['stepCount'] as num?)?.toInt() ?? 0,
      lastActivity: (json['lastActivity'] ?? '').toString(),
      artifactCount: (json['artifactCount'] as num?)?.toInt() ?? 0,
      updatedAtMs: (json['updatedAtMs'] as num?)?.toInt() ?? 0,
      workspaceHint: hint,
      workspaceName: wsName,
      isSubagent: json['isSubagent'] == true,
      hasPendingQuestion: json['hasPendingQuestion'] == true,
      model: (json['model'] ?? '').toString(),
      subagentCount: (json['subagentCount'] as num?)?.toInt() ?? 0,
      tokens: json['tokens'] is Map
          ? SessionTokenUsage.fromJson(Map<String, dynamic>.from(json['tokens'] as Map))
          : null,
      hostId: (json['hostId'] ?? '').toString(),
      hostName: (json['hostName'] ?? '').toString(),
      isRemotePeer: json['isRemotePeer'] == true,
    );
  }
}

class ModelOption {
  final String id;
  final String label;
  final String group;

  const ModelOption({
    required this.id,
    required this.label,
    this.group = 'Другие',
  });

  Map<String, dynamic> toJson() => {'id': id, 'label': label, 'group': group};

  factory ModelOption.fromJson(Map<String, dynamic> json) => ModelOption(
    id: (json['id'] ?? '').toString(),
    label: (json['label'] ?? json['id'] ?? '').toString(),
    group: (json['group'] ?? 'Другие').toString(),
  );
}

const List<String> modelEffortOrder = ['low', 'medium', 'high', 'xhigh'];

final RegExp _modelEffortSuffixRe = RegExp(r'-(xhigh|high|medium|low)$');
final RegExp _tieredSuffixRe = RegExp(r'-tiered$');
final RegExp _labelEffortSuffixRe = RegExp(
  r'\s*\((?:Low|Medium|High|XHigh|Extra|по умолчанию)\)\s*$',
  caseSensitive: false,
);

({String baseId, String effort}) splitModelIdAndEffort(String modelId) {
  final clean = modelId.trim();
  if (clean.isEmpty) return (baseId: '', effort: '');
  final m = _modelEffortSuffixRe.firstMatch(clean);
  if (m == null) {
    return (baseId: clean.replaceFirst(_tieredSuffixRe, ''), effort: '');
  }
  final effort = m.group(1)!;
  final baseId = clean.substring(0, m.start).replaceFirst(_tieredSuffixRe, '');
  return (baseId: baseId, effort: effort);
}

String effortDisplayLabel(String effort) {
  switch (effort) {
    case 'low':
      return 'Low';
    case 'medium':
      return 'Medium';
    case 'high':
      return 'High';
    case 'xhigh':
      return 'Extra';
    default:
      return '';
  }
}

String cleanModelBaseDisplayName(String rawLabel) {
  var out = rawLabel.trim();
  for (var i = 0; i < 2; i++) {
    out = out.replaceFirst(_labelEffortSuffixRe, '').trim();
  }
  return out;
}

class ModelFamily {
  final String baseId;
  final String displayName;
  final String group;
  final Map<String, String> efforts;
  final String standaloneId;

  const ModelFamily({
    required this.baseId,
    required this.displayName,
    required this.group,
    required this.efforts,
    this.standaloneId = '',
  });

  bool get supportsEffort => efforts.isNotEmpty;

  String get effortSummary {
    if (efforts.isEmpty) return '';
    final ordered = modelEffortOrder.where(efforts.containsKey).toList();
    if (ordered.isEmpty) return '';
    if (ordered.length == 1) return effortDisplayLabel(ordered.first);
    return '${effortDisplayLabel(ordered.first)}–${effortDisplayLabel(ordered.last)}';
  }
}

class _MutableFamily {
  final String baseId;
  final String displayName;
  final String group;
  final Map<String, String> efforts = {};
  String standaloneId = '';

  _MutableFamily({
    required this.baseId,
    required this.displayName,
    required this.group,
  });

  ModelFamily freeze() => ModelFamily(
    baseId: baseId,
    displayName: displayName,
    group: group,
    efforts: Map.unmodifiable(efforts),
    standaloneId: standaloneId,
  );
}

List<ModelFamily> groupModelsIntoFamilies(List<ModelOption> rawModels) {
  final byBase = <String, _MutableFamily>{};
  for (final m in rawModels) {
    final split = splitModelIdAndEffort(m.id);
    final cleanLabel = cleanModelBaseDisplayName(m.label);
    final fam = byBase.putIfAbsent(
      split.baseId,
      () => _MutableFamily(
        baseId: split.baseId,
        displayName: cleanLabel.isNotEmpty ? cleanLabel : (m.id.isEmpty ? 'Авто' : split.baseId),
        group: m.group,
      ),
    );
    if (split.effort.isNotEmpty) {
      fam.efforts[split.effort] = m.id;
    } else if (fam.standaloneId.isEmpty) {
      fam.standaloneId = m.id;
    }
  }
  return byBase.values.map((f) => f.freeze()).toList();
}

String resolveFamilyModelId(ModelFamily family, String preferredEffort) {
  if (!family.supportsEffort) return family.standaloneId;
  if (preferredEffort.isNotEmpty && family.efforts.containsKey(preferredEffort)) {
    return family.efforts[preferredEffort]!;
  }
  const fallback = ['high', 'xhigh', 'medium', 'low'];
  final idx = modelEffortOrder.indexOf(preferredEffort);
  if (idx != -1) {
    // Prefer closest neighbor downward first, then upward
    for (var d = 1; d < modelEffortOrder.length; d++) {
      if (idx - d >= 0) {
        final e = modelEffortOrder[idx - d];
        if (family.efforts.containsKey(e)) return family.efforts[e]!;
      }
      if (idx + d < modelEffortOrder.length) {
        final e = modelEffortOrder[idx + d];
        if (family.efforts.containsKey(e)) return family.efforts[e]!;
      }
    }
  }
  for (final e in fallback) {
    if (family.efforts.containsKey(e)) return family.efforts[e]!;
  }
  return family.efforts.values.first;
}

class WorkspaceInfo {
  final String path;
  final String name;
  final bool isDefault;
  final bool isOpenInHost;
  final int sessionCount;

  const WorkspaceInfo({
    required this.path,
    required this.name,
    this.isDefault = false,
    this.isOpenInHost = false,
    this.sessionCount = 0,
  });

  WorkspaceInfo copyWith({
    bool? isDefault,
    bool? isOpenInHost,
    int? sessionCount,
  }) =>
      WorkspaceInfo(
        path: path,
        name: name,
        isDefault: isDefault ?? this.isDefault,
        isOpenInHost: isOpenInHost ?? this.isOpenInHost,
        sessionCount: sessionCount ?? this.sessionCount,
      );

  Map<String, dynamic> toJson() => {
    'path': path,
    'name': name,
    'isDefault': isDefault,
    'isOpenInHost': isOpenInHost,
    'sessionCount': sessionCount,
  };

  factory WorkspaceInfo.fromJson(Map<String, dynamic> json) {
    final rawPath = (json['path'] ?? '').toString();
    var rawName = (json['name'] ?? '').toString();
    if (rawName.isEmpty && rawPath.isNotEmpty) {
      final parts = rawPath.replaceAll('\\', '/').split('/').where((s) => s.isNotEmpty).toList();
      if (parts.isNotEmpty) rawName = parts.last;
    }
    return WorkspaceInfo(
      path: rawPath,
      name: rawName.isEmpty ? 'workspace' : rawName,
      isDefault: json['isDefault'] == true,
      isOpenInHost: json['isOpenInHost'] == true,
      sessionCount: (json['sessionCount'] as num?)?.toInt() ?? 0,
    );
  }
}

class LiveStreamState {
  final String thinking;
  final String message;
  final String lastTool;
  final int updatedAtMs;

  const LiveStreamState({
    this.thinking = '',
    this.message = '',
    this.lastTool = '',
    this.updatedAtMs = 0,
  });

  bool get isEmpty => thinking.isEmpty && message.isEmpty && lastTool.isEmpty;
}
