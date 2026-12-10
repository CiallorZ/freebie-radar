import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";

/**
 * 候选池必须走 `idx_items_active_group_time` —— 而且这件事不能交给规划器去猜。
 *
 * 事故现场（RN，v41 生产备份库 20555 条升级到 v48）：
 *   - 索引建出来了，`EXPLAIN QUERY PLAN` 却选了 `idx_items_kind`（单列 `kind`，
 *     `kind='deal'` 有 3284 行），等于每组池子都要回表过滤再排序；
 *   - 单池 30ms 量级 × 108 个池 = 3.6 秒，和改之前一个量级；
 *   - 同一份谓词在本地（完全没有 `sqlite_stat1`）规划器就选对了 —— 说明这个选择随分布漂移。
 *
 * 所以 `loadClusterPool` 用 `INDEXED BY` 把索引钉死（见 routes.ts 的 poolIndexHint），
 * 这里钉三件事：
 *   1. 生产形状的库上，候选池 SQL 的计划**必须**是 `idx_items_active_group_time`，
 *      不能是 `idx_items_kind` / `idx_items_status_time`；
 *   2. 生成的 SQL 里带 `INDEXED BY`（否则计划对不对就靠运气）；
 *   3. 索引不存在时（老库还没跑到 v48）退回不带提示的 SQL —— `INDEXED BY` 在索引缺失时是硬报错。
 *
 * 计划断言比「耗时 < 300ms」稳：它不随机器负载漂移。
 */

const dir = mkdtempSync(join(tmpdir(), "radar-pool-plan-"));
process.env.DATABASE_PATH = join(dir, "plan.db");
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const routes = await import("../src/server/routes.ts");

/** 生产形状：`kind='deal'` 占多数、大量 (kind, category) 组合、时间集中在最近 3 天。 */
function seed(): void {
  const now = Date.now();
  const kinds = ["freebie", "deal", "opensource", "news", "info"];
  const categories = [
    "ai", "cloud", "vps", "domain", "software", "dev", "design", "security", "hardware", "media",
    "game", "carpool", "trade", "finance", "stock", "tech", "news", "goods", "lottery", "offline",
    "invite", "edu", "pan", "course", "other",
  ];
  const combos: { kind: string; category: string; weight: number }[] = [];
  for (const kind of kinds) for (const category of categories) combos.push({ kind, category, weight: 0 });
  // 让 deal 这一类占绝对多数：规划器想走 idx_items_kind 时，代价会显得「便宜」
  combos.forEach((c, i) => {
    c.weight = c.kind === "deal" ? 200 : Math.max(2, 60 - i);
  });

  const stmt = db.getDb().prepare(
    `INSERT INTO items(source_id, external_id, url, url_key, title, title_key, summary, category, kind, tags, score,
                        published_at, status, is_free, obtain, ai_keep, first_seen_at, last_seen_at)
     VALUES('mock-source',?,?,?,?,?,?,?,?,'[]',?,?,'active',1,'paid',1,?,?)`,
  );
  let n = 0;
  db.tx(() => {
    for (const combo of combos) {
      for (let k = 0; k < combo.weight; k += 1) {
        n += 1;
        const at = new Date(now - ((n * 7919) % (3 * 86_400_000))).toISOString();
        const summary = "线报正文：限时免费额度，注册即领，附领取入口与失败原因。".repeat(20).slice(0, 640);
        stmt.run(`pool-${n}`, `https://e.com/pool/${n}`, `e.com/pool/${n}`, `候选池样本 ${n} ${combo.category}`,
          `poolkey-${n}`, summary, combo.category, combo.kind, (n * 37) % 101, at, at, at);
      }
    }
  });
}

test("生产形状的库上，候选池 SQL 的计划必须钉在 idx_items_active_group_time", () => {
  db.migrate();
  seed();
  const since = new Date(Date.now() - 14 * 86_400_000).toISOString();

  // 这条查询的形状就是线上跑的那条：四个前缀等值 + 表达式排序 + LIMIT
  const hinted = routes.clusterPoolQuery("deal", "trade", since, `INDEXED BY ${routes.CLUSTER_POOL_INDEX}`);
  const plan = db
    .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${hinted.sql}`, ...hinted.params)
    .map((r) => r.detail)
    .join(" | ");

  assert.match(plan, /idx_items_active_group_time/, `没走候选池索引：${plan}`);
  assert.doesNotMatch(plan, /idx_items_kind/, `退回单列 kind 索引（线上 3.6 秒那个计划）：${plan}`);
  assert.doesNotMatch(plan, /idx_items_status_time/, `退回时间轴索引（每次扫到大半张表）：${plan}`);
  assert.doesNotMatch(plan, /SCAN (TABLE )?items/, `退化成全表扫：${plan}`);

  // 结果集也得对：150 条上限、按时间倒序
  const rows = db.all<{ category: string; kind: string }>(hinted.sql, ...hinted.params);
  assert.equal(rows.length, 150);
  assert.ok(rows.every((r) => r.kind === "deal" && r.category === "trade"));
});

test("索引存在时生成的 SQL 带 INDEXED BY，不存在时退回不带提示（硬报错会打死接口）", () => {
  const since = new Date(Date.now() - 14 * 86_400_000).toISOString();
  const hasIndex = db.get<{ one: number }>(
    "SELECT 1 AS one FROM sqlite_master WHERE type = 'index' AND name = ?",
    routes.CLUSTER_POOL_INDEX,
  );
  assert.ok(hasIndex, "迁移到 v48 之后索引必须存在");

  const hinted = routes.clusterPoolQuery("deal", "trade", since, `INDEXED BY ${routes.CLUSTER_POOL_INDEX}`);
  assert.match(hinted.sql, /FROM items INDEXED BY idx_items_active_group_time/);

  const plain = routes.clusterPoolQuery("deal", "trade", since, "");
  assert.doesNotMatch(plain.sql, /INDEXED BY/);
  assert.doesNotThrow(() => db.all(plain.sql, ...plain.params));
});

test("候选池 SQL 的谓词与索引列顺序对齐：status / kind / category / 时间表达式", () => {
  const since = new Date(Date.now() - 14 * 86_400_000).toISOString();
  const q = routes.clusterPoolQuery("deal", "trade", since, "");
  assert.match(q.sql, /status = 'active'/);
  assert.match(q.sql, /deleted_at IS NULL/);
  assert.match(q.sql, /kind = \?/);
  assert.match(q.sql, /category = \?/);
  assert.match(q.sql, /ORDER BY COALESCE\(published_at, first_seen_at\) DESC LIMIT \?/);
  // NULL 分支仍然是 IS NULL（`x IS ?` 用不了索引，这是原始 bug）
  const nullKind = routes.clusterPoolQuery(null, "trade", since, "");
  assert.match(nullKind.sql, /kind IS NULL/);
});

test("ANALYZE 之后统计落库，且不改变「候选池走复合索引」这个结论", () => {
  const since = new Date(Date.now() - 14 * 86_400_000).toISOString();
  db.migrate(); // 已是最新版本，只会跑 PRAGMA optimize
  const hinted = routes.clusterPoolQuery("deal", "trade", since, `INDEXED BY ${routes.CLUSTER_POOL_INDEX}`);
  for (let i = 0; i < 3; i += 1) {
    const plan = db
      .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${hinted.sql}`, ...hinted.params)
      .map((r) => r.detail)
      .join(" | ");
    assert.match(plan, /idx_items_active_group_time/, `第 ${i + 1} 次计划漂了：${plan}`);
  }
  routes.resetClusterPoolIndexCache();
});

test.after(() => {
  db.closeDb();
  rmSync(dir, { recursive: true, force: true });
});
