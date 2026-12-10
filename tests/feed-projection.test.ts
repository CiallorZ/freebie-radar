import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Hono } from "hono";

/**
 * 列表投影与预热（v1.7.1 最后一轮）。
 *
 * 1. `/api/items` 的摘要只要 200 字：生产实测主列表 SELECT 271ms，
 *    240 行 × 30 列 × 1200 字符摘要 ≈ 288KB，而卡片上只显示两行预览。
 *    导出 / 日报正文那条路仍用完整摘要（LIST_COLUMNS）。
 * 2. 预热必须在 listen 之前跑完并留下 `[warm] cluster cache …` 日志：
 *    留在后台的结果是「容器起来第一击自己触发全量构建」（生产实测 1.13s）。
 */
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { registerApi, resetClusterIndexCacheForTests, warmClusterCache } = await import("../src/server/routes.ts");
const { ensureSources } = await import("../src/server/collectors/index.ts");

const app = new Hono();
const stamp = new Date().toISOString();
const LONG_SUMMARY = "线报正文".repeat(500); // 2000 字

const insertItem = (id: number, title: string, category: string, summary: string) =>
  db.run(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, summary, category, kind, score, is_free, obtain, status, first_seen_at, last_seen_at, published_at)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, ?, ?, 'freebie', 60, 1, 'free', 'active', ?, ?, ?)`,
    id,
    `fd-${id}`,
    `https://example.com/fd/${id}`,
    `example.com/fd/${id}`,
    title,
    `fd-title-${id}`,
    summary,
    category,
    stamp,
    stamp,
    stamp,
  );

const listBody = async () => {
  const res = await app.request("/api/items?limit=5", { headers: { "cache-control": "no-cache" } });
  return (await res.json()) as { items: Array<{ id: number; summary: string | null }> };
};

before(() => {
  db.migrate();
  ensureSources();
  registerApi(app);
  db.run("DELETE FROM items");
  insertItem(1, "长摘要条目 免费领取", "software", LONG_SUMMARY);
  resetClusterIndexCacheForTests();
});

test("列表摘要截 200 字，库里仍是全文", async () => {
  const body = await listBody();
  const item = body.items.find((i) => i.id === 1);
  assert.ok(item, "列表里必须有这条");
  assert.equal(item.summary?.length, 200, "列表摘要截 200 字（1200 字 × 240 行 ≈ 288KB 纯浪费）");
  // 截断只发生在列表投影上：导出 / 日报正文用的 LIST_COLUMNS 不受影响
  assert.equal(
    db.get<{ n: number }>("SELECT LENGTH(summary) AS n FROM items WHERE id = 1")?.n,
    LONG_SUMMARY.length,
    "库里不能真的被截断",
  );
});

test("预热返回真实统计并打出固定格式的启动日志", async () => {
  resetClusterIndexCacheForTests();
  const logs: string[] = [];
  const first = await warmClusterCache((m) => logs.push(m));
  assert.ok(first.combos >= 1, `预热要报告组合数，实际 ${JSON.stringify(first)}`);
  assert.equal(first.built, first.combos, "空缓存时应当每个组合都建");
  assert.ok(logs[0]?.startsWith("[warm] cluster cache"), `启动日志格式固定，实际 ${JSON.stringify(logs)}`);
  assert.match(logs[0]!, /combos, built \d+, reused \d+, \d+ms/);

  // 刚预热过再预热一次：指纹没变 → 全部复用，不重算
  const second = await warmClusterCache(() => {});
  assert.equal(second.built, 0, "数据没变时第二次预热不该重建");
  assert.equal(second.reused, second.combos);
});
