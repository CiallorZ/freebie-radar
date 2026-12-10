import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Hono } from "hono";

/**
 * 列表热路径的回归测试（v1.7.0 上线事故）：
 *   1. 合并视图的「计数」不能再把过滤条件跑两遍；
 *   2. 聚类候选池不能用 `列 IS 绑定参数`（那种写法 SQLite 用不上索引，每一组都要扫全表）；
 *   3. 端到端：2 万行时，不筛选的列表请求不能再是秒级。
 *
 * 事故现场：`/api/items?limit=1` 6.03s → 40s 超时，`/health` 全超时，而 `/rss.xml` 仍 200/0.29s。
 * 差别就在「扫描遍数 × 行数 × 屏蔽词条数 × 摘要长度」—— 见 docs/perf.md。
 */
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { registerApi, clusterPoolPredicate } = await import("../src/server/routes.ts");
const { ensureSources } = await import("../src/server/collectors/index.ts");

const TOTAL = 20_000;
const app = new Hono();
const now = Date.now();

function plan(sql: string, ...params: string[]): string {
  return db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((r) => r.detail).join(" | ");
}

before(() => {
  db.migrate();
  ensureSources();
  registerApi(app);
  const sources = db.all<{ id: string }>("SELECT id FROM sources").map((r) => r.id);
  const categories = ["ai", "software", "game", "cloud", "vps", "pan", "course", "news", "tech", "other"];
  const kinds = ["freebie", "deal", "info"];
  // 摘要按 RSS 实际长度（约 600 字符）：屏蔽词下推的成本与它成正比，20 字的假摘要测不出问题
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
        `第 ${i} 条：免费领取正版授权（热路径用例）`,
        // 10% 的行共享 title_key，用来覆盖合并视图的分组计数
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

test("聚类候选池的谓词：非 NULL 用 =、NULL 用 IS NULL（不再用索引吃不到的 IS ?）", () => {
  const normal = clusterPoolPredicate("freebie", "ai");
  assert.equal(normal.where.includes("kind IS ?"), false, "kind 不应该是 IS ?（索引失效）");
  assert.equal(normal.where.includes("category IS ?"), false, "category 不应该是 IS ?（索引失效）");
  assert.match(normal.where, /kind = \?/);
  assert.match(normal.where, /category = \?/);
  assert.match(normal.where, /deleted_at IS NULL/, "候选池也要排除软删行");
  assert.deepEqual(normal.params, ["freebie", "ai"]);

  const nullKind = clusterPoolPredicate(null, undefined);
  assert.match(nullKind.where, /kind IS NULL/);
  assert.match(nullKind.where, /category IS NULL/);
  assert.deepEqual(nullKind.params, [], "NULL 不该占位参数");

  const details = plan(
    `SELECT id FROM items WHERE ${normal.where} ORDER BY COALESCE(published_at, first_seen_at) DESC LIMIT 150`,
    ...normal.params,
  );
  assert.match(details, /idx_items_active_group_time/, `候选池没走索引：${details}`);
});

test("合并视图的计数：新的单扫写法与旧的「外层 + 窗口函数」写法逐行相同", () => {
  const groupKey = "CASE WHEN category = 'game' THEN 'game' ELSE CAST(julianday(COALESCE(published_at, first_seen_at)) / 2 AS INTEGER) END";
  const keyOk = "LENGTH(CAST(title_key AS BLOB)) >= 6";
  const inner = "items.deleted_at IS NULL AND status = 'active'";
  // 旧写法：外层扫一遍，内层窗口函数再扫一遍（同一条请求里列表查询还会再跑一遍这两遍）
  const legacy = `SELECT COUNT(*) AS n FROM items WHERE ${inner} AND (title_key IS NULL OR title_key = '' OR ${keyOk} = 0
      OR id IN (SELECT rid FROM (SELECT id AS rid, ROW_NUMBER() OVER (PARTITION BY title_key, ${groupKey} ORDER BY score DESC, id ASC) AS rn
                                  FROM items WHERE ${inner} AND ${keyOk}) WHERE rn = 1))`;
  // 新写法：一次扫描 + 分组，代表条目直接数出来
  const current = `SELECT COUNT(*) AS n FROM (
      SELECT CASE WHEN ${keyOk} THEN 1 ELSE 0 END AS keyed,
             ROW_NUMBER() OVER (PARTITION BY title_key, ${groupKey} ORDER BY score DESC, id ASC) AS rn
        FROM items WHERE ${inner}) WHERE keyed = 0 OR rn = 1`;
  const legacyCount = db.get<{ n: number }>(legacy)!.n;
  const currentCount = db.get<{ n: number }>(current)!.n;
  assert.ok(legacyCount > 0 && legacyCount < TOTAL, `前置条件：合并后应当比总行数少（${legacyCount} vs ${TOTAL}）`);
  assert.equal(currentCount, legacyCount, "计数口径必须与改动前一致");
});

test("端到端：2 万行、无屏蔽词时，不筛选的列表请求是百毫秒级", async () => {
  const request = () => app.request("/api/items?limit=1", { headers: { "cache-control": "no-cache" } });
  // 第一次含聚类索引冷建，取第二次才是稳态
  await (await request()).text();
  const started = performance.now();
  const res = await request();
  const body = (await res.json()) as { total: number };
  const elapsed = performance.now() - started;
  assert.equal(res.status, 200);
  assert.ok(body.total > 0, "总数不能为 0");
  // 事故现场：同样这条请求在生产 6.03s → 40s。修复前本机（2 万行、无屏蔽词）179ms，修复后 105ms。
  // 阈值 400ms 只用来拦住「回到百毫秒以上一个量级」的退化。
  assert.ok(elapsed < 400, `/api/items?limit=1 用了 ${elapsed.toFixed(0)}ms，已经不是百毫秒级了`);
});

test("端到端：带 8 条屏蔽词时仍在秒级以内（屏蔽词下推是 O(行数×规则数)，这里只拦量级退化）", async () => {
  for (let i = 0; i < 8; i += 1) {
    db.run("INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES(?,?,?,?,?)", `噪音词${i}`, "keyword", "all", 1, new Date().toISOString());
  }
  const request = () => app.request("/api/items?limit=1", { headers: { "cache-control": "no-cache" } });
  await (await request()).text();
  const started = performance.now();
  const res = await request();
  await res.text();
  const elapsed = performance.now() - started;
  assert.equal(res.status, 200);
  // 每条屏蔽词要为每一行算一次 `LOWER(title || ' ' || summary) NOT LIKE ?`，
  // 成本与「行数 × 摘要长度 × 规则数」成正比 —— 这不是索引能解决的问题（见 docs/perf.md 第 5 节）。
  assert.ok(elapsed < 3000, `8 条屏蔽词下 /api/items?limit=1 用了 ${elapsed.toFixed(0)}ms`);
  db.run("DELETE FROM block_rules");
});
