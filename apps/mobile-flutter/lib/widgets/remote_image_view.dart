import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../services/bridge_controller.dart';
import '../theme/telemetry_theme.dart';
import '../utils/media_and_formatters.dart';

export '../utils/media_and_formatters.dart' show normalizeMarkdownImageTarget;

class RemoteImageItem {
  final String path;
  final String caption;

  const RemoteImageItem({required this.path, this.caption = ''});
}

final RegExp _svgExtCheckRe = RegExp(r'\.svg(?:[?#].*)?$', caseSensitive: false);
final RegExp _userUploadPathRe = RegExp(
  r'(?:^|:\s*|`|\()((?:file://)?(?:/[^\s`\)\]]+|\.antigravity-uploads/[^\s`\)\]]+)\.(?:png|jpe?g|webp|gif|bmp|heic|heif|svg))(?=`|\s|$|\))',
  caseSensitive: false,
  multiLine: true,
);

bool isImagePathOrExt(String target) => isImagePath(target, allowHttp: false);

bool isSvgPath(String target) => _svgExtCheckRe.hasMatch(target.trim());

String fileNameFromImagePath(String rawPath) {
  final clean = normalizeMarkdownImageTarget(rawPath).replaceAll('\\', '/');
  final stripped = clean.replaceFirst(RegExp(r'^file://', caseSensitive: false), '');
  final noQuery = stripped.split('?').first.split('#').first;
  final parts = noQuery.split('/').where((e) => e.isNotEmpty).toList();
  return parts.isEmpty ? 'image' : parts.last;
}

List<RemoteImageItem> extractUploadedImageItems(String content) {
  if (content.trim().isEmpty) return const [];
  final out = <RemoteImageItem>[];
  final seen = <String>{};
  for (final m in _userUploadPathRe.allMatches(content)) {
    final raw = (m.group(1) ?? '').trim();
    if (raw.isEmpty || !seen.add(raw)) continue;
    out.add(RemoteImageItem(path: raw, caption: fileNameFromImagePath(raw)));
  }
  return out;
}

class RemoteImageThumbnail extends StatefulWidget {
  final BridgeController controller;
  final String path;
  final String caption;
  final String? conversationId;
  final List<RemoteImageItem>? gallery;
  final double maxHeight;
  final double? width;

  const RemoteImageThumbnail({
    super.key,
    required this.controller,
    required this.path,
    this.caption = '',
    this.conversationId,
    this.gallery,
    this.maxHeight = 230,
    this.width,
  });

  @override
  State<RemoteImageThumbnail> createState() => _RemoteImageThumbnailState();
}

class _RemoteImageThumbnailState extends State<RemoteImageThumbnail> {
  Future<Uint8List?>? _loadFuture;
  int _reloadTick = 0;

  @override
  void initState() {
    super.initState();
    _kickLoad();
  }

  @override
  void didUpdateWidget(covariant RemoteImageThumbnail oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.path != widget.path ||
        oldWidget.conversationId != widget.conversationId ||
        oldWidget.controller != widget.controller) {
      _kickLoad();
    }
  }

  void _kickLoad() {
    if (isSvgPath(widget.path)) {
      _loadFuture = Future.value(null);
      return;
    }
    _loadFuture = widget.controller.fetchImageBytes(
      widget.path,
      conversationId: widget.conversationId,
      thumb: true,
      maxWidth: 480,
    );
  }

  void _retry() {
    setState(() {
      _reloadTick++;
      _loadFuture = widget.controller.fetchImageBytes(
        widget.path,
        conversationId: widget.conversationId,
        thumb: true,
        maxWidth: 480,
      );
    });
  }

  void _openViewer() {
    HapticFeedback.selectionClick();
    showFullscreenImageViewer(
      context,
      widget.controller,
      initialPath: widget.path,
      initialCaption: widget.caption,
      gallery: widget.gallery,
      conversationId: widget.conversationId,
    );
  }

  @override
  Widget build(BuildContext context) {
    final fileName = fileNameFromImagePath(widget.path);
    final label = widget.caption.trim().isNotEmpty ? widget.caption.trim() : fileName;

    if (isSvgPath(widget.path)) {
      return InkWell(
        borderRadius: BorderRadius.circular(11),
        onTap: () {
          Clipboard.setData(ClipboardData(text: widget.path));
          ScaffoldMessenger.maybeOf(context)?.showSnackBar(
            SnackBar(
              content: Text('Путь SVG скопирован: $fileName'),
              duration: const Duration(milliseconds: 1200),
              behavior: SnackBarBehavior.floating,
            ),
          );
        },
        child: Container(
          width: widget.width ?? double.infinity,
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          decoration: BoxDecoration(
            color: TelemetryColors.bgPanel,
            borderRadius: BorderRadius.circular(11),
            border: Border.all(color: TelemetryColors.border),
          ),
          child: Row(
            children: [
              const Icon(Icons.image_outlined, size: 18, color: TelemetryColors.cyan),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 12.5, color: TelemetryColors.textPrimary),
                ),
              ),
              const Text(
                'SVG',
                style: TextStyle(
                  fontFamily: 'monospace',
                  fontSize: 10.5,
                  color: TelemetryColors.textDim,
                ),
              ),
            ],
          ),
        ),
      );
    }

    return Container(
      width: widget.width ?? double.infinity,
      decoration: BoxDecoration(
        color: TelemetryColors.bgCode,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: TelemetryColors.border),
      ),
      clipBehavior: Clip.antiAlias,
      child: FutureBuilder<Uint8List?>(
        key: ValueKey('${widget.path}_$_reloadTick'),
        future: _loadFuture,
        builder: (context, snapshot) {
          if (snapshot.connectionState == ConnectionState.waiting) {
            return SizedBox(
              height: 128,
              child: Center(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    SizedBox(
                      width: 20,
                      height: 20,
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        value: isFlutterTestRuntime ? 0.6 : null,
                        color: TelemetryColors.accentBright,
                      ),
                    ),
                    const SizedBox(height: 8),
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 12),
                      child: Text(
                        fileName,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 11, color: TelemetryColors.textDim),
                      ),
                    ),
                  ],
                ),
              ),
            );
          }

          final bytes = snapshot.data;
          if (bytes == null || bytes.isEmpty) {
            return InkWell(
              onTap: _retry,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
                child: Row(
                  children: [
                    const Icon(
                      Icons.broken_image_outlined,
                      size: 18,
                      color: TelemetryColors.textDim,
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        'Не удалось загрузить $fileName',
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 12, color: TelemetryColors.textSecondary),
                      ),
                    ),
                    const Icon(Icons.refresh_rounded, size: 17, color: TelemetryColors.accentBright),
                  ],
                ),
              ),
            );
          }

          return InkWell(
            onTap: _openViewer,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                ConstrainedBox(
                  constraints: BoxConstraints(maxHeight: widget.maxHeight),
                  child: Container(
                    color: const Color(0xFF0A0D16),
                    child: Image.memory(
                      bytes,
                      fit: BoxFit.contain,
                      gaplessPlayback: true,
                      errorBuilder: (_, _, _) => const SizedBox(
                        height: 110,
                        child: Center(
                          child: Icon(
                            Icons.broken_image_outlined,
                            color: TelemetryColors.textDim,
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                  decoration: const BoxDecoration(
                    color: TelemetryColors.bgPanel,
                    border: Border(top: BorderSide(color: TelemetryColors.border)),
                  ),
                  child: Row(
                    children: [
                      const Icon(Icons.image_outlined, size: 13.5, color: TelemetryColors.cyan),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(
                          label,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            fontSize: 11.5,
                            color: TelemetryColors.textSecondary,
                          ),
                        ),
                      ),
                      const SizedBox(width: 6),
                      Text(
                        formatBytesLabel(bytes.length, kbFractionDigits: 0),
                        style: const TextStyle(
                          fontFamily: 'monospace',
                          fontSize: 10.5,
                          color: TelemetryColors.textDim,
                        ),
                      ),
                      const SizedBox(width: 4),
                      const Icon(
                        Icons.fullscreen_rounded,
                        size: 15,
                        color: TelemetryColors.textDim,
                      ),
                    ],
                  ),
                ),
              ],
            ),
          );
        },
      ),
    );
  }
}

Future<void> showFullscreenImageViewer(
  BuildContext context,
  BridgeController controller, {
  required String initialPath,
  String? initialCaption,
  List<RemoteImageItem>? gallery,
  String? conversationId,
}) {
  final items = (gallery != null && gallery.isNotEmpty)
      ? gallery
      : [RemoteImageItem(path: initialPath, caption: initialCaption ?? '')];
  final initialIdx = items.indexWhere((e) => e.path == initialPath).clamp(0, items.length - 1);

  return showDialog<void>(
    context: context,
    useSafeArea: false,
    barrierColor: const Color(0xF205070D),
    builder: (ctx) => _FullscreenImageGalleryDialog(
      controller: controller,
      items: items,
      initialIndex: initialIdx,
      conversationId: conversationId,
    ),
  );
}

class _FullscreenImageGalleryDialog extends StatefulWidget {
  final BridgeController controller;
  final List<RemoteImageItem> items;
  final int initialIndex;
  final String? conversationId;

  const _FullscreenImageGalleryDialog({
    required this.controller,
    required this.items,
    required this.initialIndex,
    this.conversationId,
  });

  @override
  State<_FullscreenImageGalleryDialog> createState() => _FullscreenImageGalleryDialogState();
}

class _FullscreenImageGalleryDialogState extends State<_FullscreenImageGalleryDialog> {
  late final PageController _pageCtrl;
  late int _currentIndex;
  final Map<int, Future<Uint8List?>> _futures = {};

  @override
  void initState() {
    super.initState();
    _currentIndex = widget.initialIndex;
    _pageCtrl = PageController(initialPage: widget.initialIndex);
    _futureFor(_currentIndex);
  }

  @override
  void dispose() {
    _pageCtrl.dispose();
    super.dispose();
  }

  Future<Uint8List?> _futureFor(int idx) {
    return _futures.putIfAbsent(
      idx,
      () => widget.controller.fetchImageBytes(
        widget.items[idx].path,
        conversationId: widget.conversationId,
        thumb: false,
      ),
    );
  }

  Widget _buildZoomableImage(Uint8List bytes) {
    return InteractiveViewer(
      minScale: 0.8,
      maxScale: 6.0,
      child: Center(
        child: Image.memory(
          bytes,
          fit: BoxFit.contain,
          gaplessPlayback: true,
        ),
      ),
    );
  }

  Widget _buildStatusPill({required Widget child}) {
    return Positioned(
      left: 0,
      right: 0,
      bottom: 72,
      child: Center(
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
          decoration: BoxDecoration(
            color: const Color(0xCC0B0F1A),
            borderRadius: BorderRadius.circular(20),
            border: Border.all(color: TelemetryColors.border),
          ),
          child: child,
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final current = widget.items[_currentIndex];
    final fileName = fileNameFromImagePath(current.path);
    final caption = current.caption.trim();

    return Scaffold(
      backgroundColor: const Color(0xFF05070D),
      body: SafeArea(
        child: Stack(
          children: [
            PageView.builder(
              controller: _pageCtrl,
              itemCount: widget.items.length,
              onPageChanged: (idx) => setState(() {
                _currentIndex = idx;
                _futureFor(idx);
              }),
              itemBuilder: (_, idx) {
                final item = widget.items[idx];
                if (isSvgPath(item.path)) {
                  return Center(
                    child: Text(
                      'SVG предпросмотр: ${fileNameFromImagePath(item.path)}',
                      style: const TextStyle(color: TelemetryColors.textSecondary),
                    ),
                  );
                }
                final cachedFull = widget.controller.getCachedImageBytesSync(
                  item.path,
                  conversationId: widget.conversationId,
                  thumb: false,
                );
                final cachedThumb = (cachedFull == null || cachedFull.isEmpty)
                    ? widget.controller.getCachedImageBytesSync(
                        item.path,
                        conversationId: widget.conversationId,
                        thumb: true,
                        maxWidth: 480,
                      )
                    : null;
                return FutureBuilder<Uint8List?>(
                  future: _futureFor(idx),
                  initialData: cachedFull,
                  builder: (_, snap) {
                    if (snap.connectionState == ConnectionState.waiting) {
                      if (cachedFull != null && cachedFull.isNotEmpty) {
                        return _buildZoomableImage(cachedFull);
                      }
                      if (cachedThumb != null && cachedThumb.isNotEmpty) {
                        return Stack(
                          fit: StackFit.expand,
                          children: [
                            _buildZoomableImage(cachedThumb),
                            _buildStatusPill(
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  SizedBox(
                                    width: 13,
                                    height: 13,
                                    child: CircularProgressIndicator(
                                      strokeWidth: 1.8,
                                      value: isFlutterTestRuntime ? 0.6 : null,
                                      color: TelemetryColors.accentBright,
                                    ),
                                  ),
                                  const SizedBox(width: 8),
                                  const Text(
                                    'Загрузка оригинала…',
                                    style: TextStyle(
                                      fontSize: 11.5,
                                      color: TelemetryColors.textSecondary,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ],
                        );
                      }
                      return Center(
                        child: CircularProgressIndicator(
                          strokeWidth: 2.2,
                          value: isFlutterTestRuntime ? 0.6 : null,
                          color: TelemetryColors.accentBright,
                        ),
                      );
                    }
                    final bytes = snap.data;
                    if (bytes == null || bytes.isEmpty) {
                      if (cachedThumb != null && cachedThumb.isNotEmpty) {
                        return Stack(
                          fit: StackFit.expand,
                          children: [
                            _buildZoomableImage(cachedThumb),
                            _buildStatusPill(
                              child: InkWell(
                                onTap: () {
                                  setState(() {
                                    _futures[idx] = widget.controller.fetchImageBytes(
                                      item.path,
                                      conversationId: widget.conversationId,
                                      thumb: false,
                                    );
                                  });
                                },
                                child: const Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    Icon(
                                      Icons.refresh_rounded,
                                      size: 14,
                                      color: TelemetryColors.warn,
                                    ),
                                    SizedBox(width: 6),
                                    Text(
                                      'Оригинал не загружен · Повторить',
                                      style: TextStyle(
                                        fontSize: 11.5,
                                        color: TelemetryColors.textPrimary,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ),
                          ],
                        );
                      }
                      return Center(
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            const Icon(
                              Icons.broken_image_outlined,
                              size: 42,
                              color: TelemetryColors.textDim,
                            ),
                            const SizedBox(height: 10),
                            Text(
                              'Не удалось загрузить ${fileNameFromImagePath(item.path)}',
                              style: const TextStyle(color: TelemetryColors.textSecondary),
                            ),
                            const SizedBox(height: 10),
                            OutlinedButton.icon(
                              onPressed: () {
                                setState(() {
                                  _futures[idx] = widget.controller.fetchImageBytes(
                                    item.path,
                                    conversationId: widget.conversationId,
                                    thumb: false,
                                  );
                                });
                              },
                              icon: const Icon(Icons.refresh_rounded, size: 16),
                              label: const Text('Повторить'),
                            ),
                          ],
                        ),
                      );
                    }
                    return _buildZoomableImage(bytes);
                  },
                );
              },
            ),
            Positioned(
              top: 8,
              left: 8,
              right: 8,
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
                decoration: BoxDecoration(
                  color: const Color(0xBB0B0F1A),
                  borderRadius: BorderRadius.circular(14),
                  border: Border.all(color: TelemetryColors.border),
                ),
                child: Row(
                  children: [
                    IconButton(
                      onPressed: () => Navigator.of(context).pop(),
                      icon: const Icon(Icons.close_rounded, color: TelemetryColors.textPrimary),
                      tooltip: 'Закрыть',
                    ),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            fileName,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 13.5,
                              fontWeight: FontWeight.w700,
                              color: TelemetryColors.textPrimary,
                            ),
                          ),
                          if (widget.items.length > 1)
                            Text(
                              '${_currentIndex + 1} из ${widget.items.length}',
                              style: const TextStyle(
                                fontSize: 11,
                                color: TelemetryColors.textSecondary,
                              ),
                            ),
                        ],
                      ),
                    ),
                    IconButton(
                      onPressed: () {
                        Clipboard.setData(ClipboardData(text: current.path));
                        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
                          SnackBar(
                            content: Text('Путь скопирован: $fileName'),
                            duration: const Duration(milliseconds: 1100),
                            behavior: SnackBarBehavior.floating,
                          ),
                        );
                      },
                      icon: const Icon(
                        Icons.copy_rounded,
                        size: 19,
                        color: TelemetryColors.textSecondary,
                      ),
                      tooltip: 'Копировать путь',
                    ),
                  ],
                ),
              ),
            ),
            if (caption.isNotEmpty && caption != fileName)
              Positioned(
                left: 14,
                right: 14,
                bottom: 14,
                child: Container(
                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                  decoration: BoxDecoration(
                    color: const Color(0xBB0B0F1A),
                    borderRadius: BorderRadius.circular(10),
                    border: Border.all(color: TelemetryColors.border),
                  ),
                  child: Text(
                    caption,
                    maxLines: 3,
                    overflow: TextOverflow.ellipsis,
                    textAlign: TextAlign.center,
                    style: const TextStyle(
                      fontSize: 12.5,
                      color: TelemetryColors.textPrimary,
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}
