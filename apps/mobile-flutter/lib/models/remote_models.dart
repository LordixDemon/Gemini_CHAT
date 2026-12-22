import 'dart:convert';
import 'dart:typed_data';

class PairingQrPayload {
  final String baseUrl;
  final String token;
  final String machineId;
  final String machineName;
  final String cloudflareUrl;
  final String sessionId;
  final bool hasPairPath;

  const PairingQrPayload({
    required this.baseUrl,
    required this.token,
    required this.machineId,
    required this.machineName,
    required this.cloudflareUrl,
    required this.sessionId,
    this.hasPairPath = false,
  });

  bool get looksLikePairingCode =>
      hasPairPath || token.isNotEmpty || machineId.isNotEmpty || cloudflareUrl.isNotEmpty;

  static PairingQrPayload? tryParse(String raw) {
    final trimmed = raw.trim();
    if (trimmed.isEmpty) return null;

    if (trimmed.startsWith('{')) {
      try {
        final decoded = jsonDecode(trimmed);
        if (decoded is! Map) return null;
        final rawBase = (decoded['baseUrl'] ?? '').toString().trim();
        final baseUri = Uri.tryParse(rawBase);
        if (baseUri == null || !baseUri.hasScheme || baseUri.host.isEmpty) return null;
        if (baseUri.scheme != 'http' && baseUri.scheme != 'https') return null;
        final origin = '${baseUri.scheme}://${baseUri.authority}';
        final machId = (decoded['machineId'] ?? '').toString();
        return PairingQrPayload(
          baseUrl: origin,
          token: (decoded['token'] ?? '').toString(),
          machineId: machId,
          machineName: (decoded['machineName'] ?? baseUri.host).toString(),
          cloudflareUrl: (decoded['cloudflareUrl'] ?? '').toString().replaceAll(RegExp(r'/+$'), ''),
          sessionId: (decoded['sessionId'] ?? machId).toString(),
          hasPairPath: true,
        );
      } catch (_) {
        return null;
      }
    }

    final uri = Uri.tryParse(trimmed);
    if (uri == null || !uri.hasScheme || uri.host.isEmpty) return null;
    if (uri.scheme != 'http' && uri.scheme != 'https') return null;

    final origin = '${uri.scheme}://${uri.authority}';
    return PairingQrPayload(
      baseUrl: origin,
      token: uri.queryParameters['t'] ?? '',
      machineId: uri.queryParameters['m'] ?? '',
      machineName: uri.queryParameters['n'] ?? uri.host,
      cloudflareUrl: (uri.queryParameters['cf'] ?? '').replaceAll(RegExp(r'/+$'), ''),
      sessionId: uri.queryParameters['s'] ?? uri.queryParameters['m'] ?? '',
      hasPairPath: uri.path.contains('/pair'),
    );
  }
}

class SavedMachine {
  final String machineId;
  final String machineName;
  final String lanUrl;
  final String cloudflareUrl;
  final String sessionId;
  final String deviceToken;
  final String edgeDeviceToken;
  final int lastConnectedAtMs;
  final String macAddress;

  const SavedMachine({
    required this.machineId,
    required this.machineName,
    required this.lanUrl,
    required this.cloudflareUrl,
    required this.sessionId,
    required this.deviceToken,
    this.edgeDeviceToken = '',
    required this.lastConnectedAtMs,
    this.macAddress = '',
  });

  SavedMachine copyWith({
    String? machineName,
    String? lanUrl,
    String? cloudflareUrl,
    String? sessionId,
    String? deviceToken,
    String? edgeDeviceToken,
    int? lastConnectedAtMs,
    String? macAddress,
  }) {
    return SavedMachine(
      machineId: machineId,
      machineName: machineName ?? this.machineName,
      lanUrl: lanUrl ?? this.lanUrl,
      cloudflareUrl: cloudflareUrl ?? this.cloudflareUrl,
      sessionId: sessionId ?? this.sessionId,
      deviceToken: deviceToken ?? this.deviceToken,
      edgeDeviceToken: edgeDeviceToken ?? this.edgeDeviceToken,
      lastConnectedAtMs: lastConnectedAtMs ?? this.lastConnectedAtMs,
      macAddress: macAddress ?? this.macAddress,
    );
  }

  Map<String, dynamic> toJson() => {
    'machineId': machineId,
    'machineName': machineName,
    'lanUrl': lanUrl,
    'cloudflareUrl': cloudflareUrl,
    'sessionId': sessionId,
    'deviceToken': deviceToken,
    'edgeDeviceToken': edgeDeviceToken,
    'lastConnectedAtMs': lastConnectedAtMs,
    if (macAddress.isNotEmpty) 'macAddress': macAddress,
  };

  factory SavedMachine.fromJson(Map<String, dynamic> json) => SavedMachine(
    machineId: (json['machineId'] ?? '').toString(),
    machineName: (json['machineName'] ?? 'Antigravity PC').toString(),
    lanUrl: (json['lanUrl'] ?? '').toString(),
    cloudflareUrl: (json['cloudflareUrl'] ?? '').toString(),
    sessionId: (json['sessionId'] ?? '').toString(),
    deviceToken: (json['deviceToken'] ?? '').toString(),
    edgeDeviceToken: (json['edgeDeviceToken'] ?? '').toString(),
    lastConnectedAtMs: (json['lastConnectedAtMs'] as num?)?.toInt() ?? 0,
    macAddress: (json['macAddress'] ?? '').toString(),
  );
}

class PairedMobileDevice {
  final String id;
  final String name;
  final String platform;
  final int pairedAtMs;
  final int lastSeenAtMs;
  final bool online;
  final String transport;
  final String remoteAddress;

  const PairedMobileDevice({
    required this.id,
    required this.name,
    this.platform = 'mobile',
    this.pairedAtMs = 0,
    this.lastSeenAtMs = 0,
    this.online = false,
    this.transport = '',
    this.remoteAddress = '',
  });

  factory PairedMobileDevice.fromJson(Map<String, dynamic> json) => PairedMobileDevice(
    id: (json['id'] ?? '').toString(),
    name: (json['name'] ?? 'Mobile Device').toString(),
    platform: (json['platform'] ?? 'mobile').toString(),
    pairedAtMs: (json['pairedAt'] as num?)?.toInt() ?? 0,
    lastSeenAtMs: (json['lastSeenAt'] as num?)?.toInt() ?? 0,
    online: json['online'] == true,
    transport: (json['transport'] ?? '').toString(),
    remoteAddress: (json['remoteAddress'] ?? '').toString(),
  );
}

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

class LanPeerInfo {
  final String peerId;
  final String machineName;
  final String lanUrl;
  final String status;
  final int? latencyMs;
  final int sessionCount;

  const LanPeerInfo({
    required this.peerId,
    required this.machineName,
    required this.lanUrl,
    this.status = 'disconnected',
    this.latencyMs,
    this.sessionCount = 0,
  });

  bool get isConnected => status == 'connected';

  factory LanPeerInfo.fromJson(Map<String, dynamic> json) => LanPeerInfo(
    peerId: (json['peerId'] ?? '').toString(),
    machineName: (json['machineName'] ?? json['peerId'] ?? 'LAN PC').toString(),
    lanUrl: (json['lanUrl'] ?? '').toString(),
    status: (json['status'] ?? 'disconnected').toString(),
    latencyMs: (json['latencyMs'] as num?)?.toInt(),
    sessionCount: (json['sessionCount'] as num?)?.toInt() ?? 0,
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

class DiscoveredLanBridge {
  final String machineId;
  final String machineName;
  final String lanUrl;
  final String lanIp;
  final int port;
  final String source; // 'udp' | 'mdns'

  const DiscoveredLanBridge({
    required this.machineId,
    required this.machineName,
    required this.lanUrl,
    required this.lanIp,
    required this.port,
    this.source = 'udp',
  });
}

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
    final isImgByExt = RegExp(
      r'\.(png|jpe?g|webp|gif|bmp|heic|heif|svg)$',
      caseSensitive: false,
    ).hasMatch(name);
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

class ApprovalRequest {
  final String id;
  final String conversationId;
  final String toolName;
  final String summary;
  final String commandLine;
  final String cwd;
  final int createdAtMs;
  final int expiresAtMs;

  const ApprovalRequest({
    required this.id,
    required this.conversationId,
    required this.toolName,
    required this.summary,
    required this.commandLine,
    required this.cwd,
    this.createdAtMs = 0,
    required this.expiresAtMs,
  });

  int get totalDurationMs =>
      createdAtMs > 0 ? (expiresAtMs - createdAtMs).clamp(5000, 300000) : 45000;

  factory ApprovalRequest.fromJson(Map<String, dynamic> json) {
    final args = json['args'] is Map ? Map<String, dynamic>.from(json['args'] as Map) : const {};
    final nowMs = DateTime.now().millisecondsSinceEpoch;
    final created = (json['createdAt'] as num?)?.toInt() ?? nowMs;
    return ApprovalRequest(
      id: (json['id'] ?? '').toString(),
      conversationId: (json['conversationId'] ?? '').toString(),
      toolName: (json['toolName'] ?? 'tool').toString(),
      summary: (json['summary'] ?? '').toString(),
      commandLine: (args['CommandLine'] ?? args['Path'] ?? json['summary'] ?? '').toString(),
      cwd: (json['cwd'] ?? '').toString(),
      createdAtMs: created,
      expiresAtMs: (json['expiresAt'] as num?)?.toInt() ?? (nowMs + 45000),
    );
  }
}

class PendingQuestion {
  final String id;
  final String conversationId;
  final String summary;
  final List<AgentQuestionItem> questions;
  final int createdAtMs;
  final int expiresAtMs;

  const PendingQuestion({
    required this.id,
    required this.conversationId,
    required this.summary,
    required this.questions,
    this.createdAtMs = 0,
    required this.expiresAtMs,
  });

  int get totalDurationMs =>
      createdAtMs > 0 ? (expiresAtMs - createdAtMs).clamp(5000, 300000) : 165000;

  factory PendingQuestion.fromJson(Map<String, dynamic> json) {
    final rawQ = json['questions'];
    final parsedQ = rawQ is List
        ? rawQ
              .whereType<Map>()
              .map((e) => AgentQuestionItem.fromJson(Map<String, dynamic>.from(e)))
              .where((q) => q.question.isNotEmpty)
              .toList()
        : <AgentQuestionItem>[];
    final nowMs = DateTime.now().millisecondsSinceEpoch;
    final created = (json['createdAt'] as num?)?.toInt() ?? nowMs;
    return PendingQuestion(
      id: (json['id'] ?? '').toString(),
      conversationId: (json['conversationId'] ?? '').toString(),
      summary: (json['summary'] ?? 'Вопрос от агента').toString(),
      questions: parsedQ,
      createdAtMs: created,
      expiresAtMs: (json['expiresAt'] as num?)?.toInt() ?? (nowMs + 165000),
    );
  }
}

class GitFileChange {
  final String status;
  final String path;

  const GitFileChange({required this.status, required this.path});

  factory GitFileChange.fromJson(Map<String, dynamic> json) => GitFileChange(
    status: (json['status'] ?? 'M').toString(),
    path: (json['path'] ?? '').toString(),
  );
}

class PendingFileChange {
  final String path;
  final String status; // 'NEW' | 'MOD' | 'DEL'
  final int additions;
  final int deletions;
  final String conversationId;
  final int updatedAtMs;

  const PendingFileChange({
    required this.path,
    required this.status,
    required this.additions,
    required this.deletions,
    required this.conversationId,
    required this.updatedAtMs,
  });

  factory PendingFileChange.fromJson(Map<String, dynamic> json) => PendingFileChange(
    path: (json['path'] ?? '').toString(),
    status: (json['status'] ?? 'MOD').toString(),
    additions: (json['additions'] as num?)?.toInt() ?? 0,
    deletions: (json['deletions'] as num?)?.toInt() ?? 0,
    conversationId: (json['conversationId'] ?? '').toString(),
    updatedAtMs: (json['updatedAt'] as num?)?.toInt() ?? 0,
  );
}

class WorkspaceFileEntry {
  final String path;
  final String name;
  final bool isDir;

  const WorkspaceFileEntry({
    required this.path,
    required this.name,
    this.isDir = false,
  });

  factory WorkspaceFileEntry.fromJson(Map<String, dynamic> json) => WorkspaceFileEntry(
    path: (json['path'] ?? '').toString(),
    name: (json['name'] ?? '').toString(),
    isDir: json['isDir'] == true,
  );
}

class QueuedOutboundItem {
  final String id;
  final String conversationId;
  final String prompt;
  final String workspaceHint;
  final String model;
  final int createdAtMs;

  const QueuedOutboundItem({
    required this.id,
    required this.conversationId,
    required this.prompt,
    this.workspaceHint = '',
    this.model = '',
    this.createdAtMs = 0,
  });

  factory QueuedOutboundItem.fromJson(Map<String, dynamic> json) => QueuedOutboundItem(
    id: (json['id'] ?? '').toString(),
    conversationId: (json['conversationId'] ?? '').toString(),
    prompt: (json['prompt'] ?? '').toString(),
    workspaceHint: (json['workspaceHint'] ?? '').toString(),
    model: (json['model'] ?? '').toString(),
    createdAtMs: (json['createdAt'] as num?)?.toInt() ?? 0,
  );
}

class ScheduledTaskItem {
  final String id;
  final String name;
  final String prompt;
  final String workspace;
  final int intervalMinutes;
  final String cronExpr;
  final String model;
  final bool turbo;
  final bool enabled;
  final int createdAtMs;
  final int lastRunAtMs;
  final int nextRunAtMs;
  final String lastStatus;
  final String lastConversationId;

  const ScheduledTaskItem({
    required this.id,
    required this.name,
    required this.prompt,
    this.workspace = '',
    this.intervalMinutes = 60,
    this.cronExpr = '',
    this.model = '',
    this.turbo = true,
    this.enabled = true,
    this.createdAtMs = 0,
    this.lastRunAtMs = 0,
    this.nextRunAtMs = 0,
    this.lastStatus = 'never',
    this.lastConversationId = '',
  });

  factory ScheduledTaskItem.fromJson(Map<String, dynamic> json) => ScheduledTaskItem(
    id: (json['id'] ?? '').toString(),
    name: (json['name'] ?? 'Задача').toString(),
    prompt: (json['prompt'] ?? '').toString(),
    workspace: (json['workspace'] ?? '').toString(),
    intervalMinutes: (json['intervalMinutes'] as num?)?.toInt() ?? 60,
    cronExpr: (json['cronExpr'] ?? '').toString(),
    model: (json['model'] ?? '').toString(),
    turbo: json['turbo'] != false,
    enabled: json['enabled'] != false,
    createdAtMs: (json['createdAt'] as num?)?.toInt() ?? 0,
    lastRunAtMs: (json['lastRunAt'] as num?)?.toInt() ?? 0,
    nextRunAtMs: (json['nextRunAt'] as num?)?.toInt() ?? 0,
    lastStatus: (json['lastStatus'] ?? 'never').toString(),
    lastConversationId: (json['lastConversationId'] ?? '').toString(),
  );
}

class HostTelemetryInfo {
  final String hostname;
  final String platform;
  final String arch;
  final int uptimeSec;
  final int cpuCount;
  final String cpuModel;
  final int cpuPercent;
  final int memPercent;
  final int totalMemBytes;
  final int usedMemBytes;
  final List<String> macAddresses;
  final int? batteryPercent;
  final String batteryPowerSource;
  final bool batteryCharging;

  const HostTelemetryInfo({
    required this.hostname,
    this.platform = '',
    this.arch = '',
    this.uptimeSec = 0,
    this.cpuCount = 0,
    this.cpuModel = '',
    this.cpuPercent = 0,
    this.memPercent = 0,
    this.totalMemBytes = 0,
    this.usedMemBytes = 0,
    this.macAddresses = const [],
    this.batteryPercent,
    this.batteryPowerSource = '',
    this.batteryCharging = false,
  });

  factory HostTelemetryInfo.fromJson(Map<String, dynamic> json) {
    final batt = json['battery'] is Map ? Map<String, dynamic>.from(json['battery'] as Map) : null;
    final macs = json['macAddresses'] is List
        ? (json['macAddresses'] as List).map((e) => e.toString()).where((s) => s.isNotEmpty).toList()
        : <String>[];
    return HostTelemetryInfo(
      hostname: (json['hostname'] ?? 'Mac').toString(),
      platform: (json['platform'] ?? '').toString(),
      arch: (json['arch'] ?? '').toString(),
      uptimeSec: (json['uptimeSec'] as num?)?.toInt() ?? 0,
      cpuCount: (json['cpuCount'] as num?)?.toInt() ?? 0,
      cpuModel: (json['cpuModel'] ?? '').toString(),
      cpuPercent: (json['cpuPercent'] as num?)?.toInt() ?? 0,
      memPercent: (json['memPercent'] as num?)?.toInt() ?? 0,
      totalMemBytes: (json['totalMemBytes'] as num?)?.toInt() ?? 0,
      usedMemBytes: (json['usedMemBytes'] as num?)?.toInt() ?? 0,
      macAddresses: macs,
      batteryPercent: (batt?['percent'] as num?)?.toInt(),
      batteryPowerSource: (batt?['powerSource'] ?? '').toString(),
      batteryCharging: batt?['charging'] == true,
    );
  }
}

class McpServerInfo {
  final String name;
  final String command;
  final String transport;
  final bool disabled;
  final List<String> envKeys;

  const McpServerInfo({
    required this.name,
    this.command = '',
    this.transport = 'stdio',
    this.disabled = false,
    this.envKeys = const [],
  });

  factory McpServerInfo.fromJson(Map<String, dynamic> json) => McpServerInfo(
    name: (json['name'] ?? '').toString(),
    command: (json['command'] ?? '').toString(),
    transport: (json['transport'] ?? 'stdio').toString(),
    disabled: json['disabled'] == true,
    envKeys: json['envKeys'] is List
        ? (json['envKeys'] as List).map((e) => e.toString()).toList()
        : const [],
  );
}

class AgentPluginInfo {
  final String id;
  final String name;
  final String version;
  final String description;
  final int skillsCount;

  const AgentPluginInfo({
    required this.id,
    required this.name,
    this.version = '',
    this.description = '',
    this.skillsCount = 0,
  });

  factory AgentPluginInfo.fromJson(Map<String, dynamic> json) => AgentPluginInfo(
    id: (json['id'] ?? '').toString(),
    name: (json['name'] ?? '').toString(),
    version: (json['version'] ?? '').toString(),
    description: (json['description'] ?? '').toString(),
    skillsCount: (json['skillsCount'] as num?)?.toInt() ?? 0,
  );
}

class AgentSkillInfo {
  final String id;
  final String name;
  final String description;
  final String source;

  const AgentSkillInfo({
    required this.id,
    required this.name,
    this.description = '',
    this.source = 'user',
  });

  factory AgentSkillInfo.fromJson(Map<String, dynamic> json) => AgentSkillInfo(
    id: (json['id'] ?? '').toString(),
    name: (json['name'] ?? '').toString(),
    description: (json['description'] ?? '').toString(),
    source: (json['source'] ?? 'user').toString(),
  );
}

class AgentRuleInfo {
  final String name;
  final int sizeBytes;

  const AgentRuleInfo({required this.name, this.sizeBytes = 0});

  factory AgentRuleInfo.fromJson(Map<String, dynamic> json) => AgentRuleInfo(
    name: (json['name'] ?? '').toString(),
    sizeBytes: (json['sizeBytes'] as num?)?.toInt() ?? 0,
  );
}

class AgentEnvironmentInfo {
  final List<McpServerInfo> mcpServers;
  final List<AgentPluginInfo> plugins;
  final List<AgentSkillInfo> skills;
  final List<AgentRuleInfo> rules;

  const AgentEnvironmentInfo({
    this.mcpServers = const [],
    this.plugins = const [],
    this.skills = const [],
    this.rules = const [],
  });

  factory AgentEnvironmentInfo.fromJson(Map<String, dynamic> json) => AgentEnvironmentInfo(
    mcpServers: (json['mcpServers'] as List? ?? const [])
        .whereType<Map>()
        .map((e) => McpServerInfo.fromJson(Map<String, dynamic>.from(e)))
        .toList(),
    plugins: (json['plugins'] as List? ?? const [])
        .whereType<Map>()
        .map((e) => AgentPluginInfo.fromJson(Map<String, dynamic>.from(e)))
        .toList(),
    skills: (json['skills'] as List? ?? const [])
        .whereType<Map>()
        .map((e) => AgentSkillInfo.fromJson(Map<String, dynamic>.from(e)))
        .toList(),
    rules: (json['rules'] as List? ?? const [])
        .whereType<Map>()
        .map((e) => AgentRuleInfo.fromJson(Map<String, dynamic>.from(e)))
        .toList(),
  );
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
