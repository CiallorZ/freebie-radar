import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Hono } from "hono";
import type { RssItem } from "../src/server/rss.ts";
import type { BlockRule } from "../src/server/enrich/blocklist.ts";

/**
 * 阶段 5 的两处纯性能浪费：
 *  - B4：RSS 查询以前把整篇正文也选出来，还喂进 ETag 的 SHA-256；description 其实只用 summary。
 *  - B7：/api/block-rules 以前把「每条规则的命中数」和「合计挡掉多少条」分两遍跑（R×I × 2）。
 */
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { registerApi, blockRuleStatsComputationCount } = await import("../src/server/routes.ts");
const { ensureSources } = await import("../src/server/collectors/index.ts");
const { buildRssXml } = await import("../src/server/rss.ts");
const { compileRule } = await import("../src/server/enrich/blocklist.ts");

const app = new Hono();
const stamp = new Date().toISOString();
/** 正文里的唯一标记：RSS 输出里出现它就说明还在读正文。 */
const CONTENT_MARKER = "【正文明文标记-CONTENT-MARKER-7f21】";

const insertItem = (id: number, title: string, summary: string, category = "software", extra?: Partial<{ content: string; kind: string }>) =>
  db.run(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, content, summary, codes, price, published_at, first_seen_at, last_seen_at)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, ?, ?, 88, 1, 'free', 'active', ?, ?, '["CODE-9"]', 12.5, ?, ?, ?)`,
    id,
    `perf-${id}`,
    `https://example.com/perf/${id}`,
    `example.com/perf/${id}`,
    title,
    `perf-title-${id}`,
    category,
    extra?.kind ?? "freebie",
    extra?.content ?? CONTENT_MARKER.repeat(500),
    summary,
    stamp,
    stamp,
    stamp,
  );

before(() => {
  db.migrate();
  ensureSources();
  registerApi(app);
  insertItem(1, "免费领取软件授权（RSS 用例）", "这是摘要：免费领取，附兑换码。");
  insertItem(2, "免费领取云服务额度（RSS 用例）", "第二条摘要", "cloud");
});

test("B4：RSS 查询不再读正文，输出只有摘要", async () => {
  const response = await app.request("/rss.xml?limit=50");
  assert.equal(response.status, 200);
  const xml = await response.text();
  assert.ok(xml.includes("这是摘要：免费领取，附兑换码。"), "摘要必须还在");
  assert.equal(xml.includes(CONTENT_MARKER), false, "RSS 输出不能带正文");
});

test("B4：正文不再进入 ETag——只改 content 不会让订阅者全量重拉", async () => {
  const first = (await app.request("/rss.xml?limit=50")).headers.get("etag");
  assert.ok(first, "RSS 必须带 ETag");
  // 只改正文（摘要、标题、时间、评分都不动）：ETag 不应变化，否则每个订阅者都会白拉一次
  db.run("UPDATE items SET content = ? WHERE id = 1", "改过的正文，摘要不变");
  const second = (await app.request("/rss.xml?limit=50")).headers.get("etag");
  assert.equal(second, first);
  // 改摘要则必须变化（摘要参与 description 渲染）
  db.run("UPDATE items SET summary = '换了摘要' WHERE id = 2");
  const third = (await app.request("/rss.xml?limit=50")).headers.get("etag");
  assert.notEqual(third, first);
});

test("B4：describe 渲染与「带 content 的旧输入」逐字节一致（除 ETag/lastBuildDate）", () => {
  const base: RssItem = {
    id: 42,
    source_id: "rss-nodeseek",
    title: "免费领取软件授权",
    url: "https://example.com/perf/42",
    summary: "摘要文本",
    category: "software",
    kind: "freebie",
    score: 88,
    price: 12.5,
    is_free: 1,
    obtain: "free",
    codes: '["CODE-9"]',
    published_at: stamp,
    first_seen_at: stamp,
    expires_at: null,
    image_url: null,
    ai: '{"reason":"模型理由"}',
  };
  const opts = { title: "资源雷达 · 测试", link: "http://localhost/", description: "描述", selfUrl: "http://localhost/rss.xml", limit: 50 };
  // 只比较条目部分：head 里的 lastBuildDate 是当前时间，两次调用必然不同
  const bodyOf = (xml: string) => xml.split("<item>").slice(1).join("<item>");
  const withoutContent = bodyOf(buildRssXml([base], opts));
  const withContent = bodyOf(buildRssXml([{ ...base, content: CONTENT_MARKER.repeat(500) }], opts));
  assert.equal(withoutContent, withContent, "正文不参与渲染，带不带 content 输出必须一样");
  // 分类/形态/价格/评分/兑换码都还在（describe 的字段一个没少）
  assert.ok(withoutContent.includes("软件") || withoutContent.includes("软件授权") || withoutContent.includes("免费"));
  assert.ok(withoutContent.includes("免费"), "is_free=1 时价格标签应该是「免费」");
  assert.ok(withoutContent.includes("88 分"));
  assert.ok(withoutContent.includes("兑换码：CODE-9"));
  assert.ok(withoutContent.includes("💡 模型理由"));
});

test("B7：屏蔽规则统计单次遍历，与两遍实现逐字段一致", async () => {
  db.run("DELETE FROM block_rules");
  db.run("DELETE FROM items");
  db.run("DELETE FROM user_item_states");
  insertItem(11, "免费领取白嫖码", "关键词命中一", "software");
  insertItem(12, "付费课程促销", "正文含【regex-marker】", "edu");
  insertItem(13, "普通资讯", "都不命中", "news");
  db.run("INSERT INTO block_rules(id, pattern, mode, scope, enabled, created_at) VALUES(1,'白嫖','keyword','all',1,?)", stamp);
  db.run("INSERT INTO block_rules(id, pattern, mode, scope, enabled, created_at) VALUES(2,'付费','keyword','all',0,?)", stamp);
  db.run("INSERT INTO block_rules(id, pattern, mode, scope, enabled, created_at) VALUES(3,'regex-marker','keyword','all',1,?)", stamp);

  // 参考实现：就是改动前的两遍逻辑，逐字照抄
  const rules = db.all<BlockRule>("SELECT id, pattern, mode, scope, enabled, created_at FROM block_rules ORDER BY id DESC");
  const activeItems = db.all<{ id: number; source_id: string; title: string; summary: string | null }>(
    "SELECT id, source_id, title, summary FROM items WHERE status = 'active'",
  );
  const expectedEnriched = rules.map((r) => {
    const matcher = compileRule(r);
    let hits = 0;
    for (const it of activeItems) if (matcher(it.title + " " + (it.summary ?? ""), it.source_id)) hits += 1;
    return { id: r.id, enabled: r.enabled === 1, hits };
  });
  const enabledMatchers = rules.filter((r) => r.enabled === 1).map((r) => compileRule(r));
  let expectedTotalBlocked = 0;
  for (const it of activeItems) {
    const text = it.title + " " + (it.summary ?? "");
    if (enabledMatchers.some((m) => m(text, it.source_id))) expectedTotalBlocked += 1;
  }

  const response = await app.request("/api/block-rules");
  assert.equal(response.status, 200);
  const body = (await response.json()) as { rules: Array<{ id: number; enabled: boolean; hits: number }>; totalBlocked: number };
  assert.deepEqual(
    body.rules.map((r) => ({ id: r.id, enabled: r.enabled, hits: r.hits })),
    expectedEnriched,
  );
  assert.equal(body.totalBlocked, expectedTotalBlocked);
  // 具体数值也钉一下：规则 1 命中 11，规则 2 命中 12（停用但 hits 仍然统计），规则 3 命中 12
  assert.deepEqual(body.rules.map((r) => [r.id, r.hits]), [[3, 1], [2, 1], [1, 1]]);
  assert.equal(body.totalBlocked, 2, "11 与 12 各被一条启用规则命中");
});

test("B7：缓存按 dbRevision 失效——同样数据不重算，写入后立刻重算", async () => {
  // 先制造一次写入，让 revision 变化 → 下一条请求必然重算（不依赖前面用例是否已经填过缓存）
  db.run("UPDATE items SET summary = summary WHERE id = 11");
  const before = blockRuleStatsComputationCount();
  await app.request("/api/block-rules");
  await app.request("/api/block-rules");
  await app.request("/api/block-rules");
  const afterCached = blockRuleStatsComputationCount();
  assert.equal(afterCached - before, 1, "三次请求只应计算一次");

  // 写一条会命中规则 3 的条目：revision 变化 → 立刻重算，并反映到 hits
  insertItem(14, "新条目带 regex-marker", "再来一条", "ai");
  const fresh = (await (await app.request("/api/block-rules")).json()) as { rules: Array<{ id: number; hits: number }>; totalBlocked: number };
  assert.equal(blockRuleStatsComputationCount() - afterCached, 1, "写入后必须重算一次");
  assert.equal(fresh.rules.find((r) => r.id === 3)!.hits, 2);
  assert.equal(fresh.totalBlocked, 3);
});
