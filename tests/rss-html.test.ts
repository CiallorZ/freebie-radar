import assert from "node:assert/strict";
import { test } from "node:test";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { buildRssXml, type RssItem, type RssFeedOptions } from "../src/server/rss.ts";

/**
 * issue #20：Feishu / Folo 这类阅读器把 `<description>` 当 HTML 渲染，
 * 以前 describe() 拼的是纯文本，`\n` 全被折叠成空格——多条信息挤成一段、链接点不动、封面图不显示。
 * 这里钉住新契约：description 是 HTML 片段（`<br/>` 分段、`<a>` 可点、`<img>` 出图），
 * 而且先转义再拼标签，源站文本里的标签活不下来。
 */

const opts: RssFeedOptions = {
  title: "资源雷达 · 测试",
  link: "https://radar.example.com/",
  description: "免费福利聚合",
  selfUrl: "https://radar.example.com/rss.xml",
  limit: 50,
};

const stamp = "2026-11-30T03:00:00.000Z";

function item(patch: Partial<RssItem> = {}): RssItem {
  return {
    id: 183692,
    source_id: "rss-nga",
    title: "拼多多3人团东方树叶9瓶27.5元",
    url: "https://bbs.nga.cn/read.php?tid=48011127",
    summary: null,
    category: "trade",
    kind: "deal",
    score: 45,
    price: null,
    is_free: 0,
    obtain: null,
    codes: "[]",
    published_at: stamp,
    first_seen_at: stamp,
    expires_at: null,
    image_url: null,
    ai: null,
    ...patch,
  };
}

/** 取出 `<description>` 里的 CDATA 原文（就是那段 HTML） */
function descriptionOf(xml: string): string {
  const match = /<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/.exec(xml);
  assert.ok(match, "item 的 description 必须还是 CDATA");
  return match![1]!;
}

function render(patch: Partial<RssItem> = {}): { xml: string; html: string } {
  const xml = buildRssXml([item(patch)], opts);
  return { xml, html: descriptionOf(xml) };
}

test("换行变 <br/>，空行不再把三段挤成一行", () => {
  // 分类行 / 摘要 / 原文链接 之间原本各有一个空行
  const { html } = render({ summary: "第一行\n第二行\n\n第三段", score: 0 });
  assert.ok(html.includes("第一行<br/>第二行<br/><br/>第三段"), html);
  assert.ok(html.includes("<br/><br/>"), "段落之间必须有 <br/><br/>");
  assert.equal(html.includes("\n"), false, "description 里不能留裸换行，阅读器会折叠成空格");
});

test("摘要里的裸 URL 包成 <a>，href 里的 & 仍然转义", () => {
  const { html } = render({ summary: "直达 https://example.com/x?a=1&b=2 看看" });
  assert.ok(html.includes('<a href="https://example.com/x?a=1&amp;b=2">'), html);
  assert.ok(html.includes("</a> 看看"), "链接两侧的文字要留在标签外");
  // 结尾那条原文链接同样可点（enclosure/guid 那些字段不动）
  assert.ok(html.includes('<a href="https://bbs.nga.cn/read.php?tid=48011127">'), html);
});

test("摘要里的 HTML 被转义，不会出现裸 <script", () => {
  const { xml, html } = render({ summary: "<script>alert(1)</script> 免费领" });
  assert.equal(html.includes("<script"), false, html);
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), html);
  assert.equal(xml.includes("<script"), false);
});

test("源站的 ANSI 逃逸与残留 SGR 片段一律剔掉", () => {
  // 线上 item 183692 的摘要长这样：ESC[1m 标题 ESC[0m，另有一处 ESC 已被吃掉、只剩 [36m
  const summary = "\u001b[1m限时白嫖\u001b[0m [36m内含兑换码[0m\nhttps://example.com/ansi";
  const { xml, html } = render({ summary });
  for (const junk of ["\u001b", "[1m", "[36m", "[0m"]) {
    assert.equal(xml.includes(junk), false, `输出里不该有 ${JSON.stringify(junk)}`);
  }
  assert.ok(html.includes("限时白嫖"), html);
  assert.ok(html.includes("内含兑换码"), html);
});

test("封面图在开头插入 <img>，enclosure 保持原样", () => {
  const { html, xml } = render({ image_url: "https://example.com/cover.jpg" });
  assert.ok(html.startsWith('<p><img src="https://example.com/cover.jpg" alt=""/></p>'), html);
  assert.ok(xml.includes('<enclosure url="https://example.com/cover.jpg" type="image/jpeg" length="0"/>'));
  // 非 http(s) 的图不出现
  assert.equal(render({ image_url: "data:image/png;base64,AAA" }).html.includes("<img"), false);
  assert.equal(render().html.includes("<img"), false, "没有封面时不能凭空多一个空 img");
});

test("整体 XML 能被严格解析，description 回读就是那段 HTML", () => {
  const { xml } = render({
    summary: "免费领取，附兑换码\n\n见 https://example.com/claim?a=1&b=2",
    image_url: "https://example.com/cover.jpg",
    codes: '["CODE-9"]',
    score: 88,
    is_free: 1,
    ai: '{"reason":"模型理由","quality":5}',
  });
  assert.equal(XMLValidator.validate(xml), true, "整份 RSS 必须是合法 XML");

  const parsed = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" }).parse(xml) as {
    rss: { channel: { item: { title: string; description: string; guid: { "#text": string } } } };
  };
  const parsedItem = parsed.rss.channel.item;
  assert.equal(parsedItem.guid["#text"], "radar-183692", "guid 算法不动");
  assert.ok(parsedItem.description.includes("<br/>"), parsedItem.description);
  assert.ok(parsedItem.description.includes('<a href="https://example.com/claim?a=1&amp;b=2">'));
  assert.ok(parsedItem.description.includes("💡 模型理由"));
  assert.ok(parsedItem.description.includes("兑换码：CODE-9"));
});

test("摘要里出现 ]]> 也不会把 CDATA 提前截断", () => {
  const { xml, html } = render({ summary: "可疑序列 ]]> 之后还有字" });
  assert.equal(XMLValidator.validate(xml), true);
  assert.ok(html.includes("可疑序列"), html);
  assert.ok(html.includes("之后还有字"), html);
});
