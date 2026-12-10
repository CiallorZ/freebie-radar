import assert from "node:assert/strict";
import { before, test } from "node:test";

/**
 * v48 读路径索引的回归测试：数据量一上来，列表读路径必须走索引，不能退化成全表扫。
 *
 * 事故现场（生产，19522 条 items）：`/api/items?limit=1` 6.03s → 40s 超时、`/health` 连测 5 次全超时，
 * 但 `/rss.xml` 仍是 200/0.29s。生产给的查询计划是
 * `SELECT * FROM items WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1` → `SCAN items`。
 *
 * 这里断言的是**查询计划**而不是耗时：耗时受机器影响（CI/本机差 5-10 倍），
 * 而「SCAN items」是确定性的退化信号 —— 它就是生产那条 EXPLAIN 的原话。
 * 计划不依赖 `ANALYZE` / `sqlite_stat1`：部分索引的谓词与查询条件逐字相同，规划器按语法就能用。
 */
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { repairItemsReadPathIndexes } = db;
const { ensureSources } = await import("../src/server/collectors/index.ts");

const TOTAL = 20_000;

/** v48 新增的读路径索引：一个都不能少（少了只是「悄悄变慢」，不会报错，所以必须断言）。 */
const READ_PATH_INDEXES = [
  "idx_items_active_time",
  "idx_items_active_score",
  "idx_items_active_category",
  "idx_items_active_group_time",
  "idx_items_live_id",
];

function indexNames(): string[] {
  return db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'items'").map((r) => r.name);
}

function plan(sql: string, ...params: string[]): string {
  return db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((r) => r.detail).join(" | ");
}

/** 「真的全表扫」——排除 `SCAN items USING INDEX xxx` 这种走索引的扫描。 */
function isPlainTableScan(details: string): boolean {
  return /(^|\| )SCAN items( \||$)/.test(details);
}

const now = Date.now();

before(() => {
  db.migrate();
  ensureSources();
  const sources = db.all<{ id: string }>("SELECT id FROM sources").map((r) => r.id);
  const categories = ["ai", "software", "game", "cloud", "vps", "pan", "course", "news", "tech", "other"];
  const kinds = ["freebie", "deal", "info"];
  const summary = "限时免费资源说明：注册即可领取，覆盖个人版与团队版一年期订阅，附赠教程与社区权益。".repeat(12).slice(0, 600);
  db.tx(() => {
    const stmt = db.getDb().prepare(
      `INSERT INTO items(source_id, external_id, url, url_key, title, title_key, summary, category, kind, tags, score,
                          expires_at, published_at, raw, content, codes, price, is_free, obtain, status, ai_keep, ai,
                          liked, ignored_by, deleted_at, first_seen_at, last_seen_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (let i = 1; i <= TOTAL; i += 1) {
      const publishedAt = new Date(now - ((i * 7919) % 90) * 86_400_000).toISOString();
      stmt.run(
        sources[i % sources.length]!,
        `perf-${i}`,
        `https://example.com/perf/${i}`,
        `example.com/perf/${i}`,
        `第 ${i} 条：免费领取正版授权（索引用例）`,
        (i * 13) % 10 === 0 ? `shared-key-${i % 20}` : `perf-title-key-${i}`,
        summary,
        categories[i % categories.length]!,
        kinds[i % kinds.length]!,
        JSON.stringify(["免费"]),
        i % 100,
        null,
        publishedAt,
        "{}",
        null,
        "[]",
        i % 2 === 0 ? 0 : 99,
        i % 2 === 0 ? 1 : 0,
        "free",
        "active",
        1,
        "{}",
        0,
        null,
        null,
        publishedAt,
        publishedAt,
      );
    }
  });
});

test("v48：读路径索引全部建出来了，且迁移体可重复执行", () => {
  const names = indexNames();
  for (const name of READ_PATH_INDEXES) assert.ok(names.includes(name), `缺少索引 ${name}`);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items")!.n, TOTAL);
  // 幂等：v48 迁移体与「结构修复迁移」共用同一个索引函数，重复执行只能空转。
  // （不 closeDb()：本文件用 :memory: 库，关掉连接等于把数据丢掉。）
  repairItemsReadPathIndexes(db.getDb());
  repairItemsReadPathIndexes(db.getDb());
  assert.equal(db.migrate(), db.MIGRATION_VERSION);
  for (const name of READ_PATH_INDEXES) assert.ok(indexNames().includes(name), `重放后缺少索引 ${name}`);
});

test("v48：2 万行的 active 计数走索引，不逐行回表", () => {
  const countSql = "SELECT COUNT(*) AS n FROM items WHERE status = 'active' AND items.deleted_at IS NULL";
  const details = plan(countSql);
  assert.equal(isPlainTableScan(details), false, `计数退化成了全表扫：${details}`);
    // v49 的 idx_items_title_bucket 也以 (status, …) 开头、同样是 covering 的部分索引，
  // 规划器选它同样算「在索引里数完」；这里只要求不是全表扫、且走的是某个部分索引。
  assert.match(details, /USING (COVERING )?INDEX idx_items_(active|title_bucket)/, `计数没有走 v48 的部分索引：${details}`);

  // 索引里就能数完：2 万行应当在个位毫秒；退化成逐行回表时本机实测 27.8ms
  const stmt = db.getDb().prepare(countSql);
  stmt.get();
  const started = performance.now();
  for (let i = 0; i < 5; i += 1) stmt.get();
  const elapsed = (performance.now() - started) / 5;
  assert.ok(elapsed < 20, `计数 ${elapsed.toFixed(1)}ms 太慢，索引没有生效（逐行回表约 28ms）`);
});

test("v48：列表按时间排序顺着索引读，不需要临时 B-Tree", () => {
  const newest = plan(
    "SELECT id FROM items WHERE status = 'active' AND deleted_at IS NULL ORDER BY COALESCE(published_at, first_seen_at) DESC LIMIT 240",
  );
  assert.match(newest, /idx_items_active_time/, `sort=newest 没走索引：${newest}`);
  assert.equal(newest.includes("TEMP B-TREE"), false, `sort=newest 需要额外排序：${newest}`);
});

test("v48：列表按分数排序走 idx_items_active_score", () => {
  const score = plan(
    "SELECT id FROM items WHERE status = 'active' AND deleted_at IS NULL ORDER BY score DESC, COALESCE(published_at, first_seen_at) DESC LIMIT 240",
  );
  assert.match(score, /idx_items_active_score/, `sort=score 没走索引：${score}`);
});

test("v48：生产那条 EXPLAIN（deleted_at IS NULL ORDER BY id DESC）不再裸扫全表", () => {
  const details = plan("SELECT * FROM items WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1");
  assert.equal(isPlainTableScan(details), false, `仍在裸扫全表：${details}`);
  assert.match(details, /idx_items_live_id/, `没走 idx_items_live_id：${details}`);
});

test("v48：/api/stats 的分类聚合走索引，不回表", () => {
  const details = plan("SELECT category, COUNT(*) AS n FROM items WHERE status='active' AND deleted_at IS NULL GROUP BY category");
  assert.match(details, /idx_items_active_category/, `分类聚合没走索引：${details}`);
  assert.equal(isPlainTableScan(details), false, `分类聚合退化成全表扫：${details}`);
});
