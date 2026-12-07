import test from "node:test";
import assert from "node:assert/strict";
import { rssCollector, dateFromUrl } from "../src/server/collectors/rss.ts";

const FEED_NO_DATE = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>MeituanTech</title>
  <item><title>Agent 评测白皮书</title><link>https://tech.meituan.com/2026/09/10/Agent-Evaluation-White-Paper-01.html</link></item>
  <item><title>小语言模型实践</title><link>https://tech.meituan.com/2026/10/15/Small-Language-Model-in-meituan.html</link></item>
</channel></rss>`;

const FEED_WITH_DATE = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>WithDate</title>
  <item><title>有 pubDate 的条目</title><link>https://tech.meituan.com/2026/09/10/slug.html</link><pubDate>Mon, 02 Nov 2026 08:00:00 GMT</pubDate></item>
</channel></rss>`;

const FEED_BAD_DATE = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>BadDate</title>
  <item><title>不存在的日期</title><link>https://example.com/2026/02/30/nope.html</link></item>
  <item><title>链接里没日期</title><link>https://example.com/articles/hello-world</link></item>
</channel></rss>`;

function fakeHttp(body: string) {
  return {
    text: async (url: string) => {
      return { status: 200, url, body, headers: new Headers(), bytes: Buffer.alloc(0), contentType: "application/xml" };
    },
    json: async () => {
      throw new Error("unused");
    },
    raw: async () => {
      throw new Error("unused");
    },
  };
}

const BASE_CTX = {
  sourceId: "rss-test-pubdate",
  maxItems: 10,
  log: () => {},
} as const;

test("E21：dateFromUrl 从 /YYYY/MM/DD/ 和 /YYYY-MM-DD/ 抠日期", () => {
  assert.equal(dateFromUrl("https://tech.meituan.com/2026/09/10/Agent-Evaluation-White-Paper-01.html"), "2026-09-10T00:00:00.000Z");
  assert.equal(dateFromUrl("https://example.com/2026-10-15/slug"), "2026-10-15T00:00:00.000Z");
  assert.equal(dateFromUrl("https://example.com/2026/9/5/x"), "2026-09-05T00:00:00.000Z");
});

test("E21：dateFromUrl 非法日期、未来日期、无日期返回空串", () => {
  assert.equal(dateFromUrl("https://example.com/2026/02/30/nope.html"), "");
  assert.equal(dateFromUrl("https://example.com/2026/13/01/nope.html"), "");
  assert.equal(dateFromUrl("https://example.com/articles/hello-world"), "");
  assert.equal(dateFromUrl("https://example.com/2099/01/01/future.html"), "");
  assert.equal(dateFromUrl("https://example.com/1999/01/01/old.html"), "");
});

test("E21：无 pubDate 的 item 用链接日期作 publishedAt（美团式 feed）", async () => {
  const out = await rssCollector.collect({
    ...BASE_CTX,
    cursor: null,
    config: { feeds: [{ id: "t", url: "https://example.com/rss.xml" }] },
    http: fakeHttp(FEED_NO_DATE) as never,
  });
  assert.equal(out.items.length, 2);
  assert.equal(out.items[0]?.publishedAt, "2026-09-10T00:00:00.000Z");
  assert.equal(out.items[1]?.publishedAt, "2026-10-15T00:00:00.000Z");
});

test("E21：有 pubDate 时 pubDate 优先，不用链接日期", async () => {
  const out = await rssCollector.collect({
    ...BASE_CTX,
    cursor: null,
    config: { feeds: [{ id: "t", url: "https://example.com/rss.xml" }] },
    http: fakeHttp(FEED_WITH_DATE) as never,
  });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0]?.publishedAt, "2026-11-02T08:00:00.000Z");
});

test("E21：链接日期非法或缺失时 publishedAt 仍为 null", async () => {
  const out = await rssCollector.collect({
    ...BASE_CTX,
    cursor: null,
    config: { feeds: [{ id: "t", url: "https://example.com/rss.xml" }] },
    http: fakeHttp(FEED_BAD_DATE) as never,
  });
  assert.equal(out.items.length, 2);
  assert.equal(out.items[0]?.publishedAt, null);
  assert.equal(out.items[1]?.publishedAt, null);
});
