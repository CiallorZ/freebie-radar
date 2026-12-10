import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Hono } from "hono";

/**
 * 列表读路径的两处修正（v1.7.1 最后一轮）。
 *
 * ① 合并视图的外查询原来只有 `id IN (SELECT id FROM radar_list_reps)`，
 *    最左前缀 `status` 没有等值条件，部分索引
 *    `idx_items_active_time(status, COALESCE(published_at, first_seen_at) DESC) WHERE deleted_at IS NULL`
 *    用不上（v48 就建好了，一直没被这条查询选中）。补上同样的两个谓词后：
 *    47ms / `USE TEMP B-TREE FOR ORDER BY` → 0.8ms / 顺索引扫到 LIMIT 就停。
 *
 * ② 代表集只依赖「过滤条件 + 数据版本」，与 limit/offset/sort 无关。
 *    原来每个请求都重建 1.4-1.7 万行（RN 上 93-119ms），现在同一 revision 内复用。
 */
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { registerApi, feedOuterWhere, resetFeedRepsCacheForTests, resetClusterIndexCacheForTests } = await import(
  "../src/server/routes.ts"
);
const { ensureSources } = await import("../src/server/collectors/index.ts");

const app = new Hono();
const stamp = new Date().toISOString();

const insertItem = (id: number, title: string, titleKey: string, category: string, at: string, status = "active") =>
  db.run(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, summary, category, kind, score,
                        is_free, obtain, status, first_seen_at, last_seen_at, published_at)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, '摘要内容', ?, 'freebie', 60, 1, 'free', ?, ?, ?, ?)`,
    id,
    `fr-${id}`,
    `https://example.com/fr/${id}`,
    `example.com/fr/${id}`,
    title,
    titleKey,
    category,
    status,
    at,
    at,
    at,
  );

before(() => {
  db.migrate();
  ensureSources();
  registerApi(app);
  db.run("DELETE FROM items");
  // 60 条：一部分共用 title_key（会被折叠），时间分散
  for (let i = 1; i <= 60; i += 1) {
    const at = new Date(Date.UTC(2026, 0, 1, 0, (60 - i) % 60)).toISOString();
    insertItem(i, `福利 ${i} 免费领取`, i % 3 === 0 ? `shared-${i % 6}` : `uniq-${i}`, i % 2 === 0 ? "ai" : "cloud", at);
  }
  resetClusterIndexCacheForTests();
  resetFeedRepsCacheForTests();
});

const list = async (query: string) => {
  const res = await app.request("/api/items?" + query, { headers: { "cache-control": "no-cache" } });
  const body = (await res.json()) as { items: Array<{ id: number; title: string }>; total: number };
  return body.items.map((i) => i.id);
};

test("外查询在 active-only 视图上补 status/deleted_at，其它视图不补", () => {
  const activeOnly = ["status = 'active'", "items.deleted_at IS NULL"];
  const merged = feedOuterWhere(activeOnly, true);
  assert.match(merged, /^WHERE status = 'active' AND deleted_at IS NULL AND id IN \(SELECT id FROM radar_list_reps\)$/);

  // status=all / 管理员视图：代表集含非 active 行，补上去会错杀
  const all = feedOuterWhere([], true);
  assert.equal(all, "WHERE id IN (SELECT id FROM radar_list_reps)");

  // 非合并视图逐字节不变
  assert.equal(feedOuterWhere([], false), "");
  assert.equal(feedOuterWhere(activeOnly, false), "WHERE status = 'active' AND items.deleted_at IS NULL");
});

test("合并视图的列表查询确实走 idx_items_active_time，不再整表排序", () => {
  // 先让临时表有内容：真跑一次请求，确保 EXPLAIN 的对象与线上一致
  resetFeedRepsCacheForTests();
  const ids = db.all<{ id: number }>("SELECT id FROM items WHERE status = 'active' AND deleted_at IS NULL ORDER BY id");
  assert.ok(ids.length > 0);
  return list("limit=5").then(() => {
    const clause = feedOuterWhere(["status = 'active'", "items.deleted_at IS NULL"], true);
    const plan = db
      .all<{ detail: string }>(
        `EXPLAIN QUERY PLAN SELECT id FROM items ${clause} ORDER BY COALESCE(published_at, first_seen_at) DESC LIMIT 5`,
      )
      .map((r) => r.detail)
      .join("\n");
    assert.match(plan, /idx_items_active_time/, `必须走 idx_items_active_time，实际计划：\n${plan}`);
    assert.doesNotMatch(plan, /TEMP B-TREE FOR ORDER BY/, `不该再整表排序，实际计划：\n${plan}`);
    assert.doesNotMatch(plan, /SCAN items/, `不该全表扫描，实际计划：\n${plan}`);
  });
});

test("同一 revision 内代表集复用：第二次请求不再重建临时表", async () => {
  resetFeedRepsCacheForTests();
  const before = db.totalChanges();
  await list("limit=5");
  const afterFirst = db.totalChanges();
  assert.ok(afterFirst > before, "第一次要建临时表（会有写入）");

  await list("limit=5");
  await list("limit=20&offset=0");
  assert.equal(db.totalChanges(), afterFirst, "同一 revision 内不应再写临时表");

  // 数据一变（模拟采集写入）→ 签名失效 → 必须重建
  db.run("UPDATE items SET score = 61 WHERE id = 1");
  await list("limit=5");
  assert.ok(db.totalChanges() > afterFirst, "数据变了要重建代表集，不能返回旧集合");
});

test("代表集复用不影响结果：折叠与排序与首次一致", async () => {
  resetFeedRepsCacheForTests();
  const first = await list("limit=10");
  const second = await list("limit=10");
  assert.deepEqual(second, first, "复用必须返回同一份结果");
  // 排序仍然是 COALESCE(published_at, first_seen_at) DESC：第一条的 published_at 最新
  const newest = db.get<{ at: string }>(
    "SELECT COALESCE(published_at, first_seen_at) AS at FROM items WHERE id = ?",
    first[0]!,
  )?.at;
  const maxAt = db.get<{ at: string }>(
    "SELECT MAX(COALESCE(published_at, first_seen_at)) AS at FROM items WHERE status = 'active' AND deleted_at IS NULL",
  )?.at;
  assert.equal(newest, maxAt, "第一条必须是最新那条");
});

test("非 active 视图不受影响：status=expired 仍能看到过期条目", async () => {
  db.run("UPDATE items SET status = 'expired' WHERE id = 59");
  resetFeedRepsCacheForTests();
  resetClusterIndexCacheForTests();
  const expired = await list("limit=200&status=expired");
  assert.deepEqual(expired, [59], "过期视图里必须还能看到过期条目（补谓词不能错杀）");
  db.run("UPDATE items SET status = 'active' WHERE id = 59");
});
