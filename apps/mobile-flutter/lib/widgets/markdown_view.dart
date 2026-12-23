import 'dart:collection';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../theme/telemetry_theme.dart';
import '../utils/media_and_formatters.dart';
import 'code_syntax_highlighter.dart';

export 'code_syntax_highlighter.dart' show CodeSyntaxHighlighter;

part 'markdown_parser.dart';

/// Lightweight, 120fps native Markdown renderer tailored for Antigravity messages & plans:
/// - Headings (`#`, `##`, `###`, `####`)
/// - Fenced code blocks (` ```lang ... ``` `) with multi-language syntax highlighting,
///   non-copied line numbers, horizontal scroll, one-tap copy, and folding >28 lines
/// - GitHub-Flavored Markdown Tables (`| Col | Col |`) with horizontal scroll
/// - GitHub-Flavored Alerts (`> [!IMPORTANT]`, `> [!NOTE]`, `> [!TIP]`, `> [!WARNING]`, `> [!CAUTION]`) & Blockquotes
/// - Bullet & numbered lists (`- `, `* `, `1. `)
/// - Inline `**bold**`, `*italic*`, `` `code` ``, and clickable `[file](file:///...)` / `[url](https://...)` chips!
class MarkdownHeadingItem {
  final int index;
  final int level;
  final String text;

  const MarkdownHeadingItem({
    required this.index,
    required this.level,
    required this.text,
  });
}

List<MarkdownHeadingItem> extractMarkdownHeadings(String raw) {
  final lines = raw.replaceAll('\r\n', '\n').split('\n');
  final out = <MarkdownHeadingItem>[];
  var inFence = false;
  for (final line in lines) {
    final trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    final m = RegExp(r'^(#{1,3})\s+(.+)$').firstMatch(trimmed);
    if (m != null) {
      out.add(
        MarkdownHeadingItem(
          index: out.length,
          level: m.group(1)!.length,
          text: m.group(2)!.trim(),
        ),
      );
    }
  }
  return out;
}

typedef MarkdownImageBuilder =
    Widget Function(BuildContext context, String target, String alt);

class MarkdownBodyView extends StatelessWidget {
  static const int _maxBlockCacheEntries = 96;
  static final LinkedHashMap<String, List<_MdBlock>> _blockCache =
      LinkedHashMap<String, List<_MdBlock>>();

  final String data;
  final double fontSize;
  final Color textColor;
  final void Function(String target, String label)? onTapLink;
  final MarkdownImageBuilder? imageBuilder;
  final Map<int, GlobalKey>? headingKeys;

  const MarkdownBodyView({
    super.key,
    required this.data,
    this.fontSize = 14.5,
    this.textColor = TelemetryColors.textPrimary,
    this.onTapLink,
    this.imageBuilder,
    this.headingKeys,
  });

  List<_MdBlock> _getCachedBlocks(String raw) {
    final existing = _blockCache.remove(raw);
    if (existing != null) {
      _blockCache[raw] = existing;
      return existing;
    }
    final parsed = List<_MdBlock>.unmodifiable(_parseBlocks(raw));
    if (_blockCache.length >= _maxBlockCacheEntries) {
      _blockCache.remove(_blockCache.keys.first);
    }
    _blockCache[raw] = parsed;
    return parsed;
  }

  @override
  Widget build(BuildContext context) {
    final blocks = _getCachedBlocks(data);
    var headingIdx = 0;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        for (var i = 0; i < blocks.length; i++) ...[
          if (i > 0) SizedBox(height: blocks[i].topSpacing),
          if (blocks[i] is _HeadingBlock && (blocks[i] as _HeadingBlock).level <= 3)
            Container(
              key: headingKeys?.putIfAbsent(headingIdx++, () => GlobalKey()),
              child: blocks[i].build(
                context,
                fontSize: fontSize,
                textColor: textColor,
                onTapLink: onTapLink,
                imageBuilder: imageBuilder,
              ),
            )
          else
            blocks[i].build(
              context,
              fontSize: fontSize,
              textColor: textColor,
              onTapLink: onTapLink,
              imageBuilder: imageBuilder,
            ),
        ],
      ],
    );
  }
}
