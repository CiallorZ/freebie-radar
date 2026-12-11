/// 把接口里的摘要/正文渲染成控件。
///
/// 为什么不塞 WebView：`summary` / `content` 来自第三方源，里面真的有
/// `<a href='javascript:;' onclick="...">` 这种残留（NGA 的隐藏内容按钮就是这样被采进来的）。
/// WebView 渲染等于把外来源的脚本请进 App；这里改成「白名单解析成文本片段」，
/// 标签只保留加粗/斜体/等宽/链接/列表/引用/图片，其余一律丢标签留文字，
/// `script/style/iframe/svg` 连内容一起丢。
library;

import 'package:flutter/gestures.dart';
import 'package:material_ui/material_ui.dart';
/// 一段有样式（可带链接）的文字。
class ContentSpan {
  const ContentSpan(
    this.text, {
    this.bold = false,
    this.italic = false,
    this.monospace = false,
    this.link,
  });

  final String text;
  final bool bold;
  final bool italic;
  final bool monospace;

  /// 只可能是 http/https/mailto：其它协议在解析阶段就被丢掉了。
  final String? link;

  bool sameStyle(ContentSpan other) =>
      bold == other.bold && italic == other.italic && monospace == other.monospace && link == other.link;
}

enum ContentBlockKind { paragraph, bullet, number, quote, code, image, rule }

/// 一个块级元素。
class ContentBlock {
  const ContentBlock(this.kind, {this.spans = const [], this.imageUrl, this.depth = 0});

  final ContentBlockKind kind;
  final List<ContentSpan> spans;
  final String? imageUrl;
  final int depth;

  String get plainText => spans.map((span) => span.text).join();
}

/// 解析结果。纯文本输入也走同一套结构，调用方不用分支。
class ParsedContent {
  const ParsedContent({required this.blocks, required this.isHtml});

  final List<ContentBlock> blocks;

  /// 输入里有没有被识别成标签：调试与测试用。
  final bool isHtml;

  static const empty = ParsedContent(blocks: [], isHtml: false);

  bool get isEmpty => blocks.isEmpty;

  factory ParsedContent.parse(String? raw) {
    if (raw == null) return empty;
    final text = raw.trim();
    if (text.isEmpty) return empty;
    final limited = text.length > _maxInputLength ? text.substring(0, _maxInputLength) : text;
    if (!_tagPattern.hasMatch(limited)) {
      return ParsedContent(blocks: [_paragraphFromPlainText(limited)], isHtml: false);
    }
    return ParsedContent(blocks: _HtmlParser(limited).parse(), isHtml: true);
  }

  /// 纯文本：保留换行（服务端已经把 HTML 洗成文本了），整段一起渲染。
  static ContentBlock _paragraphFromPlainText(String text) {
    return ContentBlock(ContentBlockKind.paragraph, spans: [ContentSpan(_decodeEntities(text))]);
  }
}

const int _maxInputLength = 8000;
const int _maxBlocks = 400;

final RegExp _tagPattern = RegExp(r'<[a-zA-Z/!][^>]*>');
final RegExp _tagToken = RegExp(
  r'''<(/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(/?)>''',
);
final RegExp _attribute = RegExp(
  r'''([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))''',
);

/// 这些元素连内容一起丢：脚本、样式、内嵌文档、表单控件。
const Set<String> _dropWithContent = {
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'svg',
  'math',
  'template',
  'noscript',
  'form',
  'input',
  'textarea',
  'select',
  'button',
};

/// 这些标签代表「换一个块」，遇到就先收口当前段落。
const Set<String> _blockStart = {
  'p',
  'div',
  'section',
  'article',
  'header',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'tr',
  'table',
  'pre',
  'blockquote',
  'figure',
  'figcaption',
  'dl',
  'dt',
  'dd',
};

/// 行内样式快照。用「进标签时压栈、出标签时弹栈」而不是布尔量，
/// 这样 `<b><b>x</b>y</b>` 里外层的加粗不会被内层提前关掉。
class _InlineStyle {
  const _InlineStyle({this.bold = false, this.italic = false, this.mono = false, this.link});

  final bool bold;
  final bool italic;
  final bool mono;
  final String? link;

  _InlineStyle copyWith({bool? bold, bool? italic, bool? mono}) =>
      _InlineStyle(bold: bold ?? this.bold, italic: italic ?? this.italic, mono: mono ?? this.mono, link: link);

  /// 链接要能置空（`javascript:` 被拒时就是这么用的），所以单独开一个方法，不走 copyWith。
  _InlineStyle withLink(String? next) => _InlineStyle(bold: bold, italic: italic, mono: mono, link: next);

  ContentSpan span(String text) => ContentSpan(
        text,
        bold: bold,
        italic: italic,
        monospace: mono,
        link: link,
      );
}

/// 极简 HTML 解析器：只认标签边界、白名单样式与链接，不建 DOM 树。
class _HtmlParser {
  _HtmlParser(this._input);

  final String _input;
  final List<ContentBlock> _blocks = [];
  final List<ContentSpan> _spans = [];
  final List<_InlineStyle> _styleStack = [];
  _InlineStyle _style = const _InlineStyle();

  int _quoteDepth = 0;

  /// 列表嵌套：true 表示这一层是 `<ol>`。
  final List<bool> _listStack = [];
  bool _inPre = false;

  /// `<li>` 打开时记下的块类型，直到这个 li 收口。
  ContentBlockKind? _pendingKind;

  List<ContentBlock> parse() {
    var index = 0;
    while (index < _input.length && _blocks.length < _maxBlocks) {
      final open = _input.indexOf('<', index);
      if (open < 0) {
        _addText(_input.substring(index));
        break;
      }
      if (open > index) _addText(_input.substring(index, open));

      if (_input.startsWith('<!--', open)) {
        final end = _input.indexOf('-->', open + 4);
        index = end < 0 ? _input.length : end + 3;
        continue;
      }

      final token = _tagToken.matchAsPrefix(_input, open);
      if (token == null) {
        // 不是合法标签（正文里一个孤零零的 `<`），当文字处理。
        _addText('<');
        index = open + 1;
        continue;
      }
      index = token.end;
      final closing = token.group(1) == '/';
      final name = token.group(2)!.toLowerCase();
      final attrText = token.group(3) ?? '';

      if (_dropWithContent.contains(name)) {
        if (!closing) index = _skipElement(name, index);
        continue;
      }
      if (_inPre && name != 'pre' && name != 'code' && name != 'br') continue;

      if (closing) {
        _handleClose(name);
      } else {
        _handleOpen(name, attrText, selfClosing: token.group(4) == '/');
      }
    }
    _flushBlock();
    return _blocks;
  }

  /// 跳过被禁用的元素：从当前位置找到同名闭合标签，支持同名嵌套。
  int _skipElement(String name, int from) {
    var depth = 1;
    var cursor = from;
    final open = RegExp('<$name\\b', caseSensitive: false);
    final close = RegExp('</$name\\s*>', caseSensitive: false);
    while (depth > 0) {
      final nextClose = close.firstMatch(_input.substring(cursor));
      if (nextClose == null) return _input.length;
      final closeAt = cursor + nextClose.start;
      final nextOpen = open.firstMatch(_input.substring(cursor));
      final nextOpenAt = nextOpen == null ? -1 : cursor + nextOpen.start;
      if (nextOpen != null && nextOpenAt < closeAt) {
        depth += 1;
        cursor = cursor + nextOpen.end;
        continue;
      }
      depth -= 1;
      cursor = closeAt + nextClose.group(0)!.length;
    }
    return cursor;
  }

  void _handleOpen(String name, String attrText, {required bool selfClosing}) {
    switch (name) {
      case 'br':
        _appendRaw('\n');
        return;
      case 'hr':
        _flushBlock();
        _blocks.add(const ContentBlock(ContentBlockKind.rule));
        return;
      case 'img':
        _handleImage(attrText);
        return;
      case 'a':
        _pushStyle(_style.withLink(_safeUrl(_attributeOf(attrText, 'href'))));
        return;
      case 'b':
      case 'strong':
        _pushStyle(_style.copyWith(bold: true));
        return;
      case 'i':
      case 'em':
        _pushStyle(_style.copyWith(italic: true));
        return;
      case 'code':
      case 'kbd':
      case 'samp':
        _pushStyle(_style.copyWith(mono: true));
        return;
      case 'pre':
        _flushBlock();
        _pushStyle(_style.copyWith(mono: true));
        _inPre = true;
        return;
      case 'blockquote':
        _flushBlock();
        _quoteDepth += 1;
        return;
      case 'ul':
      case 'ol':
        _flushBlock();
        _listStack.add(name == 'ol');
        return;
      case 'li':
        _flushBlock();
        _pendingKind = _listStack.isNotEmpty && _listStack.last ? ContentBlockKind.number : ContentBlockKind.bullet;
        return;
    }
    if (_blockStart.contains(name) && !selfClosing) _flushBlock();
  }

  void _handleClose(String name) {
    switch (name) {
      case 'a':
      case 'b':
      case 'strong':
      case 'i':
      case 'em':
      case 'code':
      case 'kbd':
      case 'samp':
        _popStyle();
        return;
      case 'pre':
        // 先收口再复位：块的类型要在 `_inPre` 还是 true 的时候定下来。
        _flushBlock();
        _popStyle();
        _inPre = false;
        return;
      case 'blockquote':
        _flushBlock();
        if (_quoteDepth > 0) _quoteDepth -= 1;
        return;
      case 'ul':
      case 'ol':
        _flushBlock();
        if (_listStack.isNotEmpty) _listStack.removeLast();
        return;
      case 'li':
        _flushBlock();
        return;
    }
    if (_blockStart.contains(name)) _flushBlock();
  }

  void _pushStyle(_InlineStyle next) {
    _styleStack.add(_style);
    _style = next;
  }

  void _popStyle() {
    if (_styleStack.isEmpty) {
      _style = const _InlineStyle();
      return;
    }
    _style = _styleStack.removeLast();
  }

  void _handleImage(String attrText) {
    final src = _safeUrl(_attributeOf(attrText, 'src'));
    final alt = _attributeOf(attrText, 'alt');
    _flushBlock();
    if (src != null) {
      _blocks.add(ContentBlock(ContentBlockKind.image, imageUrl: src));
    } else if (alt != null && alt.trim().isNotEmpty) {
      _blocks.add(ContentBlock(ContentBlockKind.paragraph, spans: [ContentSpan(alt.trim())]));
    }
  }

  void _addText(String raw) {
    if (raw.isEmpty) return;
    final text = _inPre ? raw.replaceAll('\r\n', '\n') : _collapse(raw);
    if (text.isEmpty) return;
    _appendRaw(text);
  }

  /// 追加一段文字到当前块；样式相同的相邻文字合并成一个 span。
  void _appendRaw(String text) {
    if (text.isEmpty) return;
    final span = _style.span(text);
    if (_spans.isNotEmpty && _spans.last.sameStyle(span)) {
      _spans[_spans.length - 1] = ContentSpan(
        '${_spans.last.text}$text',
        bold: span.bold,
        italic: span.italic,
        monospace: span.monospace,
        link: span.link,
      );
      return;
    }
    _spans.add(span);
  }

  void _flushBlock() {
    final spans = _spans.map((span) => ContentSpan(span.text.trimRight(), bold: span.bold, italic: span.italic, monospace: span.monospace, link: span.link)).toList();
    _spans.clear();
    final pending = _pendingKind;
    _pendingKind = null;
    if (spans.isEmpty || spans.every((span) => span.text.trim().isEmpty)) return;

    final kind = pending ??
        (_inPre
            ? ContentBlockKind.code
            : _quoteDepth > 0
                ? ContentBlockKind.quote
                : ContentBlockKind.paragraph);
    _blocks.add(ContentBlock(
      kind,
      spans: spans,
      depth: _listStack.isEmpty ? 0 : _listStack.length - 1,
    ));
  }

  /// 空白折叠：标签之间的换行/缩进在浏览器里也不显示。
  static String _collapse(String raw) => raw.replaceAll(RegExp(r'[\t\r\n ]+'), ' ');
}

/// `href/src` 属性值；同名属性重复时取第一个。
String? _attributeOf(String attrText, String name) {
  for (final match in _attribute.allMatches(attrText)) {
    if (match.group(1)?.toLowerCase() != name) continue;
    final value = match.group(2) ?? match.group(3) ?? match.group(4) ?? '';
    return value.trim();
  }
  return null;
}

/// 只允许 http / https / mailto：`javascript:`、`data:`、`intent:` 之类一律丢弃。
String? _safeUrl(String? raw) {
  if (raw == null) return null;
  final value = raw.trim().replaceAll('\\', '');
  if (value.isEmpty) return null;
  final lower = value.toLowerCase();
  const allowed = ['http://', 'https://', 'mailto:'];
  if (!allowed.any(lower.startsWith)) return null;
  return value;
}

/// HTML 实体。服务端 `enrich/normalize.ts` 里也有一份，这里只需要展示用的那几个。
String _decodeEntities(String input) {
  return input.replaceAllMapped(RegExp(r'&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);'), (match) {
    final body = match.group(1)!;
    if (body.startsWith('#x') || body.startsWith('#X')) {
      final code = int.tryParse(body.substring(2), radix: 16);
      return code == null ? match.group(0)! : String.fromCharCode(code);
    }
    if (body.startsWith('#')) {
      final code = int.tryParse(body.substring(1));
      return code == null ? match.group(0)! : String.fromCharCode(code);
    }
    return _namedEntities[body.toLowerCase()] ?? match.group(0)!;
  });
}

const Map<String, String> _namedEntities = {
  'amp': '&',
  'lt': '<',
  'gt': '>',
  'quot': '"',
  'apos': "'",
  'nbsp': ' ',
  'mdash': '—',
  'ndash': '–',
  'hellip': '…',
  'ldquo': '“',
  'rdquo': '”',
  'lsquo': '‘',
  'rsquo': '’',
  'middot': '·',
  'times': '×',
  'bull': '•',
};

/// 渲染解析结果。链接点击交给 [onLinkTap]（由页面注入「用外部浏览器打开」）。
class RichContentView extends StatefulWidget {
  const RichContentView(
    this.raw, {
    super.key,
    this.baseStyle,
    this.onLinkTap,
    this.maxImageHeight = 220,
    this.selectable = true,
  });

  final String? raw;
  final TextStyle? baseStyle;
  final ValueChanged<String>? onLinkTap;
  final double maxImageHeight;
  final bool selectable;

  @override
  State<RichContentView> createState() => _RichContentViewState();
}

class _RichContentViewState extends State<RichContentView> {
  ParsedContent _content = ParsedContent.empty;
  final List<TapGestureRecognizer> _recognizers = [];

  @override
  void initState() {
    super.initState();
    _parse();
  }

  @override
  void didUpdateWidget(RichContentView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.raw != widget.raw) _parse();
  }

  @override
  void dispose() {
    _disposeRecognizers();
    super.dispose();
  }

  void _parse() {
    _disposeRecognizers();
    _content = ParsedContent.parse(widget.raw);
  }

  void _disposeRecognizers() {
    for (final recognizer in _recognizers) {
      recognizer.dispose();
    }
    _recognizers.clear();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    if (_content.isEmpty) return const SizedBox.shrink();
    final base = widget.baseStyle ?? theme.textTheme.bodyMedium ?? const TextStyle();
    final children = <Widget>[];
    for (final block in _content.blocks) {
      final child = _buildBlock(context, block, base);
      if (child == null) continue;
      if (children.isNotEmpty) children.add(const SizedBox(height: 8));
      children.add(child);
    }
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: children);
  }

  Widget? _buildBlock(BuildContext context, ContentBlock block, TextStyle base) {
    final theme = Theme.of(context);
    switch (block.kind) {
      case ContentBlockKind.image:
        final url = block.imageUrl;
        if (url == null) return null;
        return ClipRRect(
          borderRadius: BorderRadius.circular(10),
          child: Image.network(
            url,
            fit: BoxFit.cover,
            height: widget.maxImageHeight,
            width: double.infinity,
            errorBuilder: (_, _, _) => const SizedBox.shrink(),
          ),
        );
      case ContentBlockKind.rule:
        return const Divider(height: 9);
      case ContentBlockKind.code:
        return Container(
          width: double.infinity,
          padding: const EdgeInsets.all(10),
          decoration: BoxDecoration(
            color: theme.colorScheme.surfaceContainerHighest,
            borderRadius: BorderRadius.circular(8),
          ),
          child: _textSpan(context, block, base.copyWith(fontFamily: 'monospace', fontSize: (base.fontSize ?? 14) - 1)),
        );
      default:
        final text = _textSpan(context, block, base);
        if (block.kind == ContentBlockKind.bullet || block.kind == ContentBlockKind.number) {
          return Padding(
            padding: EdgeInsets.only(left: 4.0 + block.depth * 14),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SizedBox(
                  width: 20,
                  child: Text(
                    block.kind == ContentBlockKind.number ? '${_indexOf(block)}.' : '•',
                    style: base,
                  ),
                ),
                Expanded(child: text),
              ],
            ),
          );
        }
        if (block.kind == ContentBlockKind.quote) {
          return Container(
            padding: const EdgeInsets.only(left: 10),
            decoration: BoxDecoration(
              border: Border(left: BorderSide(color: theme.colorScheme.outlineVariant, width: 3)),
            ),
            child: text,
          );
        }
        return text;
    }
  }

  /// 有序列表的序号：按同层出现顺序数一遍。
  int _indexOf(ContentBlock block) {
    var index = 0;
    for (final other in _content.blocks) {
      if (other.kind == ContentBlockKind.number && other.depth == block.depth) {
        index += 1;
        if (identical(other, block)) return index;
      }
    }
    return 1;
  }

  Widget _textSpan(BuildContext context, ContentBlock block, TextStyle base) {
    final span = TextSpan(children: [
      for (final part in block.spans)
        TextSpan(
          text: part.text,
          style: TextStyle(
            fontWeight: part.bold ? FontWeight.w600 : null,
            fontStyle: part.italic ? FontStyle.italic : null,
            fontFamily: part.monospace ? 'monospace' : null,
            decoration: part.link == null ? null : TextDecoration.underline,
            color: part.link == null ? null : Theme.of(context).colorScheme.primary,
          ),
          recognizer: _recognizerFor(part.link),
        ),
    ]);
    final text = Text.rich(span, style: base);
    return widget.selectable ? SelectionArea(child: text) : text;
  }

  GestureRecognizer? _recognizerFor(String? link) {
    final handler = widget.onLinkTap;
    if (link == null || handler == null) return null;
    final recognizer = TapGestureRecognizer()..onTap = () => handler(link);
    _recognizers.add(recognizer);
    return recognizer;
  }
}
