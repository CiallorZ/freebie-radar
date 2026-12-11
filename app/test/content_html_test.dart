import 'package:flutter_test/flutter_test.dart';
import 'package:radar/content_html.dart';

void main() {
  test('纯文本原样保留换行，不当 HTML 解析', () {
    final parsed = ParsedContent.parse('第一行\n第二行 &amp; 转义');
    expect(parsed.isHtml, isFalse);
    expect(parsed.blocks, hasLength(1));
    expect(parsed.blocks.single.plainText, '第一行\n第二行 & 转义');
  });

  test('script/style/iframe 连内容一起丢，标签本身不出现', () {
    final parsed = ParsedContent.parse(
      '<p>正文</p><script>alert("xss")</script><style>.a{color:red}</style>'
      '<iframe src="https://evil.example"></iframe><p>结尾</p>',
    );
    final all = parsed.blocks.map((block) => block.plainText).join('\n');
    expect(all, contains('正文'));
    expect(all, contains('结尾'));
    expect(all, isNot(contains('alert')));
    expect(all, isNot(contains('color:red')));
    expect(all, isNot(contains('evil.example')));
  });

  test('javascript: 链接被拒：文字保留但不可点击', () {
    // 真实来源里就有这种残留（NGA 的隐藏内容按钮）。
    final parsed = ParsedContent.parse(
      '''<p>隐藏内容，<a href='javascript:;' onclick="var s=this.parentNode;" class="showhide-btn">点此展开</a></p>''',
    );
    final span = parsed.blocks.single.spans.firstWhere((item) => item.text.contains('点此展开'));
    expect(span.link, isNull);
    expect(parsed.blocks.single.plainText, isNot(contains('javascript')));
    expect(parsed.blocks.single.plainText, isNot(contains('onclick')));
  });

  test('http(s) 链接保留，mailto 也允许，data: 拒绝', () {
    final parsed = ParsedContent.parse(
      '<a href="https://example.com/a?b=1">站内</a>'
      '<a href="mailto:hi@example.com">邮件</a>'
      '<a href="data:text/html,<script>alert(1)</script>">坏链</a>',
    );
    final links = parsed.blocks.expand((block) => block.spans).map((span) => span.link).toList();
    expect(links, contains('https://example.com/a?b=1'));
    expect(links, contains('mailto:hi@example.com'));
    expect(links.where((link) => link != null && link.startsWith('data:')), isEmpty);
  });

  test('加粗/斜体/等宽是同一行内的多个片段，不拆成多个段落', () {
    final parsed = ParsedContent.parse('<p>普通<b>加粗</b><i>斜体</i><code>代码</code></p>');
    expect(parsed.blocks, hasLength(1));
    final spans = parsed.blocks.single.spans;
    expect(spans.map((span) => span.text).join(), '普通加粗斜体代码');
    expect(spans.firstWhere((span) => span.text == '加粗').bold, isTrue);
    expect(spans.firstWhere((span) => span.text == '斜体').italic, isTrue);
    expect(spans.firstWhere((span) => span.text == '代码').monospace, isTrue);
  });

  test('嵌套同名标签不会提前关掉外层样式', () {
    final parsed = ParsedContent.parse('<b><b>里</b>外</b>');
    expect(parsed.blocks.single.spans.map((span) => span.text).join(), '里外');
    expect(parsed.blocks.single.spans.every((span) => span.bold), isTrue);
  });

  test('列表按 li 拆块，有序列表编号；<br> 变成换行', () {
    final parsed = ParsedContent.parse('<ul><li>甲</li><li>乙</li></ul><ol><li>丙</li></ol><p>一行<br>两行</p>');
    final kinds = parsed.blocks.map((block) => block.kind).toList();
    expect(kinds, [
      ContentBlockKind.bullet,
      ContentBlockKind.bullet,
      ContentBlockKind.number,
      ContentBlockKind.paragraph,
    ]);
    expect(parsed.blocks.first.depth, 0);
    expect(parsed.blocks.last.plainText, '一行\n两行');
  });

  test('<pre> 保留换行且整块是等宽', () {
    final parsed = ParsedContent.parse('<pre>line1\nline2</pre>');
    expect(parsed.blocks.single.kind, ContentBlockKind.code);
    expect(parsed.blocks.single.plainText, 'line1\nline2');
    expect(parsed.blocks.single.spans.single.monospace, isTrue);
  });

  test('引用块单独成块', () {
    final parsed = ParsedContent.parse('<blockquote>引用的话</blockquote><p>正文</p>');
    expect(parsed.blocks.map((block) => block.kind), [ContentBlockKind.quote, ContentBlockKind.paragraph]);
    expect(parsed.blocks.first.plainText, '引用的话');
  });

  test('图片只认 http(s)，并且只有 src 没有 alt 时不产生多余文字', () {
    final httpImage = ParsedContent.parse('<img src="https://img.example/a.png" alt="图">');
    expect(httpImage.blocks.single.kind, ContentBlockKind.image);
    expect(httpImage.blocks.single.imageUrl, 'https://img.example/a.png');

    final dataImage = ParsedContent.parse('<img src="data:image/png;base64,AAAA">');
    expect(dataImage.blocks, isEmpty);
  });

  test('实体解码覆盖数字与命名实体', () {
    final parsed = ParsedContent.parse('价格 &lt; 100 &amp;&amp; &#65;&#x42; &mdash; 结束');
    expect(parsed.blocks.single.plainText, '价格 < 100 && AB — 结束');
  });

  test('孤立的小于号按文字处理，不当成标签', () {
    final parsed = ParsedContent.parse('价格 < 100 元，<b>不是标签');
    expect(parsed.blocks.single.plainText, contains('价格 < 100 元'));
  });

  test('超长输入被截断，不会无限膨胀', () {
    final raw = '<p>${'字' * 20000}</p>';
    final parsed = ParsedContent.parse(raw);
    expect(parsed.blocks.single.plainText.length, lessThanOrEqualTo(8100));
  });
}
