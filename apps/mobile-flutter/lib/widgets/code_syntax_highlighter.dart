import 'dart:collection';

import 'package:flutter/material.dart';

/// Fast single-pass regex syntax highlighter for Dart, JS/TS, Python, Rust, Bash,
/// JSON, YAML, SQL, Go, Kotlin, Swift, and C/C++.
class CodeSyntaxHighlighter {
  static const Color _commentColor = Color(0xFF64748B);
  static const Color _stringColor = Color(0xFF86EFAC);
  static const Color _keywordColor = Color(0xFFC084FC);
  static const Color _typeColor = Color(0xFF38BDF8);
  static const Color _numberColor = Color(0xFFFBBF24);
  static const Color _annotationColor = Color(0xFFF472B6);
  static const Color _keyColor = Color(0xFF93C5FD);

  static const Set<String> _keywords = {
    // Dart / JS / TS / Kotlin / Swift / Java / C++
    'abstract', 'as', 'assert', 'async', 'await', 'break', 'case', 'catch',
    'class', 'const', 'continue', 'covariant', 'default', 'deferred', 'do',
    'dynamic', 'else', 'enum', 'export', 'extends', 'extension', 'external',
    'factory', 'false', 'final', 'finally', 'for', 'from', 'function', 'get',
    'hide', 'if', 'implements', 'import', 'in', 'interface', 'is', 'late',
    'let', 'library', 'mixin', 'new', 'null', 'of', 'on', 'operator', 'override',
    'package', 'part', 'private', 'protected', 'public', 'readonly', 'required',
    'rethrow', 'return', 'sealed', 'set', 'show', 'static', 'struct', 'super',
    'switch', 'sync', 'this', 'throw', 'true', 'try', 'type', 'typedef',
    'typeof', 'undefined', 'var', 'void', 'when', 'while', 'with', 'yield',
    // Python / Rust / Go / Bash / SQL
    'and', 'def', 'del', 'elif', 'except', 'fn', 'func', 'global', 'go', 'impl',
    'nonlocal', 'not', 'or', 'pass', 'pub', 'raise', 'ref', 'self', 'Self',
    'crate', 'trait', 'unsafe', 'use', 'where', 'select', 'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'UPDATE',
    'DELETE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'GROUP', 'BY', 'ORDER', 'LIMIT',
    'CREATE', 'TABLE', 'ALTER', 'DROP', 'AND', 'OR', 'NOT', 'NULL', 'AS', 'ON',
    'then', 'fi', 'esac', 'done', 'echo', 'local', 'sudo',
  };

  static const Set<String> _hashCommentLangs = {
    'py', 'python', 'sh', 'bash', 'zsh', 'shell', 'yaml', 'yml', 'toml',
    'rb', 'ruby', 'perl', 'r', 'dockerfile', 'makefile', 'ini', 'conf', 'env',
    'ps1', 'powershell',
  };

  static const Set<String> _dashCommentLangs = {
    'sql', 'lua', 'hs', 'haskell', 'elm', 'ada', 'vhdl', 'plsql',
  };

  static const String _commonTokenPattern =
      r'|("(?:\\.|[^"\\])*"|\x27(?:\\.|[^\x27\\])*\x27|`(?:\\.|[^`\\])*`)' // 2: strings
      r'|(@[A-Za-z_]\w*)' // 3: annotations/decorators
      r'|(\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b)' // 4: numbers
      r'|([A-Za-z_]\w*(?=\s*:))' // 5: YAML/object property keys
      r'|(\b[A-Z][A-Za-z0-9_]*\b)' // 6: PascalCase types
      r'|(\b[a-z_][A-Za-z0-9_]*\b)'; // 7: identifiers / keywords

  static final RegExp _cStyleTokenRe = RegExp(
    r'(//[^\n]*|/\*[\s\S]*?\*/)' + _commonTokenPattern,
    multiLine: true,
  );
  static final RegExp _hashCommentTokenRe = RegExp(
    r'(#[^\n]*)' + _commonTokenPattern,
    multiLine: true,
  );
  static final RegExp _dashCommentTokenRe = RegExp(
    r'(--[^\n]*|/\*[\s\S]*?\*/)' + _commonTokenPattern,
    multiLine: true,
  );

  static const int _maxHighlightCacheEntries = 128;
  static final LinkedHashMap<String, List<InlineSpan>> _highlightCache =
      LinkedHashMap<String, List<InlineSpan>>();

  static RegExp _tokenRegexFor(String lang) {
    if (_hashCommentLangs.contains(lang)) return _hashCommentTokenRe;
    if (_dashCommentLangs.contains(lang)) return _dashCommentTokenRe;
    return _cStyleTokenRe;
  }

  static List<InlineSpan> highlight(String code, String language) {
    if (code.isEmpty) return const [TextSpan(text: '')];
    final lang = language.trim().toLowerCase();
    if (lang == 'text' || lang == 'plaintext' || lang == 'txt') {
      return [TextSpan(text: code)];
    }

    final cacheKey = '$lang\u0000$code';
    final cached = _highlightCache.remove(cacheKey);
    if (cached != null) {
      _highlightCache[cacheKey] = cached;
      return cached;
    }

    final regex = _tokenRegexFor(lang);
    final spans = <InlineSpan>[];
    var cursor = 0;

    for (final m in regex.allMatches(code)) {
      if (m.start > cursor) {
        spans.add(TextSpan(text: code.substring(cursor, m.start)));
      }
      final full = m.group(0)!;
      if (m.group(1) != null) {
        spans.add(TextSpan(
          text: full,
          style: const TextStyle(color: _commentColor, fontStyle: FontStyle.italic),
        ));
      } else if (m.group(2) != null) {
        // In JSON, `"key":` is a string followed by `:`
        final afterIdx = m.end;
        final isJsonKey = (lang == 'json' || lang == 'jsonc') &&
            afterIdx < code.length &&
            RegExp(r'^\s*:').hasMatch(code.substring(afterIdx));
        spans.add(TextSpan(
          text: full,
          style: TextStyle(color: isJsonKey ? _keyColor : _stringColor),
        ));
      } else if (m.group(3) != null) {
        spans.add(TextSpan(
          text: full,
          style: const TextStyle(color: _annotationColor),
        ));
      } else if (m.group(4) != null) {
        spans.add(TextSpan(
          text: full,
          style: const TextStyle(color: _numberColor),
        ));
      } else if (m.group(5) != null) {
        if (_keywords.contains(full)) {
          spans.add(TextSpan(
            text: full,
            style: const TextStyle(color: _keywordColor, fontWeight: FontWeight.w600),
          ));
        } else {
          spans.add(TextSpan(
            text: full,
            style: const TextStyle(color: _keyColor),
          ));
        }
      } else if (m.group(6) != null) {
        if (_keywords.contains(full)) {
          spans.add(TextSpan(
            text: full,
            style: const TextStyle(color: _keywordColor, fontWeight: FontWeight.w600),
          ));
        } else {
          spans.add(TextSpan(
            text: full,
            style: const TextStyle(color: _typeColor),
          ));
        }
      } else if (m.group(7) != null) {
        if (_keywords.contains(full)) {
          spans.add(TextSpan(
            text: full,
            style: const TextStyle(color: _keywordColor, fontWeight: FontWeight.w600),
          ));
        } else {
          spans.add(TextSpan(text: full));
        }
      } else {
        spans.add(TextSpan(text: full));
      }
      cursor = m.end;
    }

    if (cursor < code.length) {
      spans.add(TextSpan(text: code.substring(cursor)));
    }
    final frozen = List<InlineSpan>.unmodifiable(spans);
    if (_highlightCache.length >= _maxHighlightCacheEntries) {
      _highlightCache.remove(_highlightCache.keys.first);
    }
    _highlightCache[cacheKey] = frozen;
    return frozen;
  }
}
