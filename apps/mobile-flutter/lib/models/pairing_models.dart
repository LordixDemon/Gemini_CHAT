import 'dart:convert';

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

class PeerHealthInfo {
  final String bridgeVersion;
  final String gitCommit;
  final String platform;
  final int uptimeSec;
  final double rssMb;
  final double heapUsedMb;
  final bool ramAlert;
  final int ramAlertThresholdMb;
  final String cloudflaredStatus;
  final bool canRemoteUpdate;

  const PeerHealthInfo({
    this.bridgeVersion = '',
    this.gitCommit = '',
    this.platform = '',
    this.uptimeSec = 0,
    this.rssMb = 0.0,
    this.heapUsedMb = 0.0,
    this.ramAlert = false,
    this.ramAlertThresholdMb = 0,
    this.cloudflaredStatus = '',
    this.canRemoteUpdate = false,
  });

  static int _asInt(dynamic v) =>
      v is num ? v.toInt() : (int.tryParse((v ?? '').toString()) ?? 0);

  static double _asDouble(dynamic v) =>
      v is num ? v.toDouble() : (double.tryParse((v ?? '').toString()) ?? 0.0);

  factory PeerHealthInfo.fromJson(Map<String, dynamic> json) => PeerHealthInfo(
    bridgeVersion: (json['bridgeVersion'] ?? '').toString(),
    gitCommit: (json['gitCommit'] ?? '').toString(),
    platform: (json['platform'] ?? '').toString(),
    uptimeSec: _asInt(json['uptimeSec']),
    rssMb: _asDouble(json['rssMb']),
    heapUsedMb: _asDouble(json['heapUsedMb']),
    ramAlert: json['ramAlert'] == true,
    ramAlertThresholdMb: _asInt(json['ramAlertThresholdMb']),
    cloudflaredStatus: (json['cloudflaredStatus'] ?? '').toString(),
    canRemoteUpdate: json['canRemoteUpdate'] == true,
  );
}

class LanPeerInfo {
  final String peerId;
  final String machineName;
  final String lanUrl;
  final String status;
  final int? latencyMs;
  final int sessionCount;
  final PeerHealthInfo? health;

  const LanPeerInfo({
    required this.peerId,
    required this.machineName,
    required this.lanUrl,
    this.status = 'disconnected',
    this.latencyMs,
    this.sessionCount = 0,
    this.health,
  });

  bool get isConnected => status == 'connected';

  factory LanPeerInfo.fromJson(Map<String, dynamic> json) => LanPeerInfo(
    peerId: (json['peerId'] ?? '').toString(),
    machineName: (json['machineName'] ?? json['peerId'] ?? 'LAN PC').toString(),
    lanUrl: (json['lanUrl'] ?? '').toString(),
    status: (json['status'] ?? 'disconnected').toString(),
    latencyMs: (json['latencyMs'] as num?)?.toInt(),
    sessionCount: (json['sessionCount'] as num?)?.toInt() ?? 0,
    health: json['health'] is Map
        ? PeerHealthInfo.fromJson(Map<String, dynamic>.from(json['health'] as Map))
        : null,
  );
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
