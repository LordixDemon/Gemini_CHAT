import 'dart:convert';

final RegExp imageFileNameRe = RegExp(
  r'\.(png|jpe?g|webp|gif|bmp|heic|heif|svg)$',
  caseSensitive: false,
);

final RegExp imagePathExtRe = RegExp(
  r'\.(png|jpe?g|webp|gif|bmp|heic|heif|svg)(?:[?#].*)?$',
  caseSensitive: false,
);

final RegExp _markdownImageTitleRe = RegExp(r'^(.+?)\s+"[^"]*"$');
final RegExp _lineHashSuffixRe = RegExp(r'#L(\d+)(?:-L?(\d+))?$', caseSensitive: false);
final RegExp _lineColonSuffixRe = RegExp(r':(\d+)(?:-(\d+))?$');
final RegExp _winFileUriRe = RegExp(r'^file:///?[a-zA-Z]:[/\\]', caseSensitive: false);
final RegExp _winAbsPathRe = RegExp(r'^[a-zA-Z]:[/\\]');
final RegExp _relativeExtPathRe = RegExp(r'^[^\s]+\.[A-Za-z0-9_]{1,12}$');
final RegExp _dotsOnlyRe = RegExp(r'^\.+$');

class ParsedFileLinkTarget {
  final String path;
  final int? startLine;
  final int? endLine;

  const ParsedFileLinkTarget({
    required this.path,
    this.startLine,
    this.endLine,
  });
}

bool _isHexCodeUnit(int c) =>
    (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);

String _safePercentDecode(String input) {
  if (!input.contains('%')) return input;
  final buf = StringBuffer();
  final byteBuf = <int>[];

  void flushBytes() {
    if (byteBuf.isEmpty) return;
    buf.write(utf8.decode(byteBuf, allowMalformed: true));
    byteBuf.clear();
  }

  var i = 0;
  while (i < input.length) {
    if (input.codeUnitAt(i) == 0x25 && i + 2 < input.length) {
      final c1 = input.codeUnitAt(i + 1);
      final c2 = input.codeUnitAt(i + 2);
      if (_isHexCodeUnit(c1) && _isHexCodeUnit(c2)) {
        byteBuf.add(int.parse(input.substring(i + 1, i + 3), radix: 16));
        i += 3;
        continue;
      }
    }
    flushBytes();
    buf.writeCharCode(input.codeUnitAt(i));
    i++;
  }
  flushBytes();
  return buf.toString();
}

String _trimTrailingFileLinkPunctuation(String input) {
  var s = input;
  while (s.isNotEmpty) {
    final last = s[s.length - 1];
    if (last == ',' || last == ';') {
      s = s.substring(0, s.length - 1);
      continue;
    }
    if (last == '.') {
      if (s == '.' ||
          s == '..' ||
          s.endsWith('/.') ||
          s.endsWith('/..') ||
          s.endsWith(r'\.') ||
          s.endsWith(r'\..')) {
        break;
      }
      s = s.substring(0, s.length - 1);
      continue;
    }
    if (last == ')') {
      final opens = '('.allMatches(s).length;
      final closes = ')'.allMatches(s).length;
      if (closes > opens) {
        s = s.substring(0, s.length - 1);
        continue;
      }
    }
    break;
  }
  return s;
}

({int? startLine, int? endLine}) _normalizeLineRange(String? rawStart, String? rawEnd) {
  final s = rawStart == null ? null : int.tryParse(rawStart);
  if (s == null || s <= 0) {
    return (startLine: null, endLine: null);
  }
  final e = rawEnd == null ? null : int.tryParse(rawEnd);
  if (e == null || e <= 0) {
    return (startLine: s, endLine: null);
  }
  if (e < s) {
    return (startLine: e, endLine: s);
  }
  return (startLine: s, endLine: e);
}

ParsedFileLinkTarget? parseFileLinkTarget(String raw) {
  var s = _trimTrailingFileLinkPunctuation(raw.trim()).trim();
  if (s.startsWith('<') && s.endsWith('>') && s.length > 2) {
    s = s.substring(1, s.length - 1).trim();
  }
  if (s.isEmpty) return null;

  final lowerInit = s.toLowerCase();
  if (lowerInit.startsWith('http://') ||
      lowerInit.startsWith('https://') ||
      lowerInit.startsWith('mailto:') ||
      lowerInit.startsWith('sidecar://') ||
      lowerInit.startsWith('customization://')) {
    return null;
  }

  s = _trimTrailingFileLinkPunctuation(s).trim();
  if (s.isEmpty) return null;

  final lower = s.toLowerCase();
  if (lower.startsWith('http://') ||
      lower.startsWith('https://') ||
      lower.startsWith('mailto:') ||
      lower.startsWith('sidecar://') ||
      lower.startsWith('customization://')) {
    return null;
  }

  int? startLine;
  int? endLine;
  var withoutFrag = s;

  final hashMatch = _lineHashSuffixRe.firstMatch(withoutFrag);
  if (hashMatch != null) {
    final range = _normalizeLineRange(hashMatch.group(1), hashMatch.group(2));
    startLine = range.startLine;
    endLine = range.endLine;
    withoutFrag = withoutFrag.substring(0, hashMatch.start);
  }

  if (lower.startsWith('file://')) {
    final hashIdx = withoutFrag.indexOf('#');
    if (hashIdx != -1) {
      withoutFrag = withoutFrag.substring(0, hashIdx);
    }
    final isWinPath = _winFileUriRe.hasMatch(withoutFrag);
    String decodedPath;
    try {
      decodedPath = Uri.parse(withoutFrag).toFilePath(windows: isWinPath);
    } catch (_) {
      var fallback = withoutFrag.substring(7);
      if (fallback.toLowerCase().startsWith('localhost/')) {
        fallback = fallback.substring('localhost'.length);
      }
      if (isWinPath && fallback.startsWith('/')) {
        fallback = fallback.substring(1);
      }
      decodedPath = _safePercentDecode(fallback);
      if (isWinPath) {
        decodedPath = decodedPath.replaceAll('/', r'\');
      }
    }

    if (startLine == null) {
      final colonMatch = _lineColonSuffixRe.firstMatch(decodedPath);
      if (colonMatch != null) {
        final range = _normalizeLineRange(colonMatch.group(1), colonMatch.group(2));
        if (range.startLine != null) {
          startLine = range.startLine;
          endLine = range.endLine;
          decodedPath = decodedPath.substring(0, colonMatch.start);
        }
      }
    }

    decodedPath = decodedPath.trim();
    if (decodedPath.isEmpty || decodedPath == '/' || decodedPath == r'\') {
      return null;
    }
    return ParsedFileLinkTarget(
      path: decodedPath,
      startLine: startLine,
      endLine: endLine,
    );
  }

  var candidate = withoutFrag;
  if (startLine == null) {
    final colonMatch = _lineColonSuffixRe.firstMatch(candidate);
    if (colonMatch != null) {
      final range = _normalizeLineRange(colonMatch.group(1), colonMatch.group(2));
      if (range.startLine != null) {
        startLine = range.startLine;
        endLine = range.endLine;
        candidate = candidate.substring(0, colonMatch.start);
      }
    }
  }

  candidate = candidate.trim();
  if (candidate.isEmpty || candidate.contains('://') || _dotsOnlyRe.hasMatch(candidate)) {
    return null;
  }

  final isAbsPosix = candidate.startsWith('/') && candidate.length > 1;
  final isAbsWin = _winAbsPathRe.hasMatch(candidate) && candidate.length > 3;
  final isRelWithSegmentOrExt =
      candidate.contains('/') || candidate.contains(r'\') || _relativeExtPathRe.hasMatch(candidate);

  if (!isAbsPosix && !isAbsWin && !isRelWithSegmentOrExt) {
    return null;
  }

  return ParsedFileLinkTarget(
    path: candidate,
    startLine: startLine,
    endLine: endLine,
  );
}

String normalizeMarkdownImageTarget(String raw) {
  var s = raw.trim();
  if (s.startsWith('<') && s.endsWith('>') && s.length > 2) {
    s = s.substring(1, s.length - 1).trim();
  }
  final titleMatch = _markdownImageTitleRe.firstMatch(s);
  if (titleMatch != null) {
    s = titleMatch.group(1)!.trim();
  }
  return s;
}

bool isImagePath(String rawTarget, {bool allowHttp = true}) {
  final clean = normalizeMarkdownImageTarget(rawTarget);
  if (clean.isEmpty) return false;
  if (!allowHttp) {
    final lower = clean.toLowerCase();
    if (lower.startsWith('http://') || lower.startsWith('https://')) {
      return false;
    }
  }
  return imagePathExtRe.hasMatch(clean);
}

String formatBytesLabel(int bytes, {int kbFractionDigits = 1}) {
  if (bytes < 1024) return '$bytes Б';
  if (bytes < 1024 * 1024) {
    final kb = bytes / 1024;
    return kbFractionDigits == 0
        ? '${kb.round()} КБ'
        : '${kb.toStringAsFixed(kbFractionDigits)} КБ';
  }
  if (bytes < 1024 * 1024 * 1024) {
    return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} МБ';
  }
  return '${(bytes / (1024 * 1024 * 1024)).toStringAsFixed(2)} ГБ';
}
