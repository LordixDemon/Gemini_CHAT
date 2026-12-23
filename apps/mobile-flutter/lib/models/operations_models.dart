import 'step_models.dart';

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

class BridgeMetricsInfo {
  final int pid;
  final String nodeVersion;
  final String platform;
  final String arch;
  final String bridgeVersion;
  final String gitCommit;
  final int uptimeSec;
  final int rssBytes;
  final int heapUsedBytes;
  final int heapTotalBytes;
  final bool ramAlertActive;
  final double ramAlertRssMb;
  final int ramAlertThresholdMb;
  final int mobileLanClients;
  final int inboundFederationPeers;
  final int edgeMobiles;
  final int outboundPeersConnected;
  final int outboundPeersTotal;
  final int? mdnsPid;
  final int? cloudflaredPid;
  final String cloudflaredStatus;
  final int cachedSessions;
  final int hotSessions;
  final int maxHotSessions;
  final int activeFsWatchers;
  final int lastScanDurationMs;
  final int capturedAtMs;

  const BridgeMetricsInfo({
    this.pid = 0,
    this.nodeVersion = '',
    this.platform = '',
    this.arch = '',
    this.bridgeVersion = '',
    this.gitCommit = '',
    this.uptimeSec = 0,
    this.rssBytes = 0,
    this.heapUsedBytes = 0,
    this.heapTotalBytes = 0,
    this.ramAlertActive = false,
    this.ramAlertRssMb = 0.0,
    this.ramAlertThresholdMb = 0,
    this.mobileLanClients = 0,
    this.inboundFederationPeers = 0,
    this.edgeMobiles = 0,
    this.outboundPeersConnected = 0,
    this.outboundPeersTotal = 0,
    this.mdnsPid,
    this.cloudflaredPid,
    this.cloudflaredStatus = '',
    this.cachedSessions = 0,
    this.hotSessions = 0,
    this.maxHotSessions = 0,
    this.activeFsWatchers = 0,
    this.lastScanDurationMs = 0,
    this.capturedAtMs = 0,
  });

  static int _asInt(dynamic v) => v is num ? v.toInt() : 0;
  static int? _asNullableInt(dynamic v) => v is num ? v.toInt() : null;
  static double _asDouble(dynamic v) => v is num ? v.toDouble() : 0.0;

  factory BridgeMetricsInfo.fromJson(Map<String, dynamic> json) {
    final mem = json['memory'] is Map
        ? Map<String, dynamic>.from(json['memory'] as Map)
        : const <String, dynamic>{};
    final ram = json['ramAlert'] is Map
        ? Map<String, dynamic>.from(json['ramAlert'] as Map)
        : const <String, dynamic>{};
    final ws = json['ws'] is Map
        ? Map<String, dynamic>.from(json['ws'] as Map)
        : const <String, dynamic>{};
    final cp = json['childProcesses'] is Map
        ? Map<String, dynamic>.from(json['childProcesses'] as Map)
        : const <String, dynamic>{};
    final brain = json['brain'] is Map
        ? Map<String, dynamic>.from(json['brain'] as Map)
        : const <String, dynamic>{};
    return BridgeMetricsInfo(
      pid: _asInt(json['pid']),
      nodeVersion: (json['nodeVersion'] ?? '').toString(),
      platform: (json['platform'] ?? '').toString(),
      arch: (json['arch'] ?? '').toString(),
      bridgeVersion: (json['bridgeVersion'] ?? '').toString(),
      gitCommit: (json['gitCommit'] ?? '').toString(),
      uptimeSec: _asInt(json['uptimeSec']),
      rssBytes: _asInt(mem['rssBytes'] ?? json['rssBytes']),
      heapUsedBytes: _asInt(mem['heapUsedBytes'] ?? json['heapUsedBytes']),
      heapTotalBytes: _asInt(mem['heapTotalBytes'] ?? json['heapTotalBytes']),
      ramAlertActive: ram['active'] == true || json['ramAlertActive'] == true,
      ramAlertRssMb: _asDouble(ram['rssMb'] ?? json['ramAlertRssMb']),
      ramAlertThresholdMb: _asInt(ram['thresholdMb'] ?? json['ramAlertThresholdMb']),
      mobileLanClients: _asInt(ws['mobileLanClients'] ?? json['mobileLanClients']),
      inboundFederationPeers: _asInt(ws['inboundFederationPeers'] ?? json['inboundFederationPeers']),
      edgeMobiles: _asInt(ws['edgeMobiles'] ?? json['edgeMobiles']),
      outboundPeersConnected: _asInt(ws['outboundPeersConnected'] ?? json['outboundPeersConnected']),
      outboundPeersTotal: _asInt(ws['outboundPeersTotal'] ?? json['outboundPeersTotal']),
      mdnsPid: _asNullableInt(cp['mdnsPid'] ?? json['mdnsPid']),
      cloudflaredPid: _asNullableInt(cp['cloudflaredPid'] ?? json['cloudflaredPid']),
      cloudflaredStatus: (cp['cloudflaredStatus'] ?? json['cloudflaredStatus'] ?? '').toString(),
      cachedSessions: _asInt(brain['cachedSessions'] ?? json['cachedSessions']),
      hotSessions: _asInt(brain['hotSessions'] ?? json['hotSessions']),
      maxHotSessions: _asInt(brain['maxHotSessions'] ?? json['maxHotSessions']),
      activeFsWatchers: _asInt(brain['activeFsWatchers'] ?? json['activeFsWatchers']),
      lastScanDurationMs: _asInt(brain['lastScanDurationMs'] ?? json['lastScanDurationMs']),
      capturedAtMs: _asInt(json['capturedAtMs']),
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
