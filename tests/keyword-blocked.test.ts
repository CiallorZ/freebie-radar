import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Hono } from "hono";

/**
 * v50：全局关键词屏蔽规则的命中持久化（表 `blocked_keyword_items`）。
 *
 * 旧行为：每条关键词规则都下推成一条 `LOWER(title || ' ' || summary) NOT LIKE ?`，
 * 成本 = 规则数 × 行数。生产 20555 行 + 30 条全局规则时，光这一组谓词就要 1.5 秒，
 * 而且列表 / 归档 / 统计 / RSS / 日报 / 热点**每个读接口各付一遍**。
 *
 * 新行为：写入时（新增 / 更新 / 标题变更 / 规则变更后重建）把命中落表，
 * 读路径退化成一次 `id NOT IN (SELECT item_id FROM blocked_keyword_items)`。
 *
 * 边界（本文件逐条断言）：
 *  - 只持久化 `scope='all'` 的全局规则；
 *  - `scope=<source_id>` 的规则仍走 `NOT LIKE`，**不能**变成全站屏蔽；
 *  - `user_block_rules`（每个用户自己的规则）永远不进共享表；
 *  - 规则被删/禁用后重建要把命中行清干净。
 */
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { registerApi, blockRuleWhere, resetClusterIndexCacheForTests } = await import("../src/server/routes.ts");
const { ensureSources } = await import("../src/server/collectors/index.ts");
const { loadActiveBlockRules } = await import("../src/server/enrich/blocklist.ts");
const { rebuildRegexBlocked, syncBlockedForItems, keywordBlockedItemCount } = await import(
  "../src/server/enrich/blocked-store.ts"
);

const app = new Hono();
const stamp = new Date().toISOString();

const insertItem = (id: number, title: string, summary = "", source = "rss-nodeseek") =>
  db.run(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, summary, first_seen_at, last_seen_at, published_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, 'other', 'freebie', 60, 1, 'free', 'active', ?, ?, ?, ?)`,
    id,
    source,
    `kw-${id}`,
    `https://example.com/kw/${id}`,
    `example.com/kw/${id}`,
    title,
    `kw-title-${id}`,
    summary,
    stamp,
    stamp,
    stamp,
  );

const keywordBlockedIds = () =>
  db.all<{ item_id: number }>("SELECT item_id FROM blocked_keyword_items ORDER BY item_id").map((r) => r.item_id);

const listIds = async (query = "limit=200&status=active") => {
  const body = (await (await app.request("/api/items?" + query)).json()) as { items: Array<{ id: number }> };
  return body.items.map((item) => item.id).sort((a, b) => a - b);
};

const reset = () => {
  db.run("DELETE FROM blocked_keyword_items");
  db.run("DELETE FROM blocked_items");
  db.run("DELETE FROM block_rules");
  db.run("DELETE FROM items");
  // 聚类索引缓存按 (kind, category) 存 5 分钟：不清掉会把上一个用例的 id 带进来
  resetClusterIndexCacheForTests();
};
before(() => {
  db.migrate();
  ensureSources();
  registerApi(app);
});

test("v50：全局关键词命中在写入时落表，读路径不再下推 NOT LIKE", async () => {
  reset();
  db.run(
    "INSERT INTO block_rules(id, pattern, mode, scope, enabled, created_at) VALUES(1, ?, 'keyword', 'all', 1, ?)",
    "测评",
    stamp,
  );
  insertItem(1, "某产品深度测评");
  insertItem(2, "Epic 喜加一免费领");

  const ruled = loadActiveBlockRules();
  // 读路径：一条 NOT IN 取代 N 条 NOT LIKE
  const { where } = blockRuleWhere(ruled);
  assert.deepEqual(where, ["id NOT IN (SELECT item_id FROM blocked_keyword_items)"]);
  assert.equal(
    where.some((clause) => clause.includes("NOT LIKE")),
    false,
    "全局关键词规则不应再生成 NOT LIKE（那是 规则数 × 行数 的那 1.5 秒）",
  );

  // 没有命中集合时什么都拦不住 —— 这正是「必须先写好再切读路径」的原因
  assert.deepEqual(await listIds(), [1, 2]);

  // 写入侧判定（采集/重采/人工改分类都走这里）
  syncBlockedForItems([{ id: 1, source_id: "rss-nodeseek", title: "某产品深度测评", summary: null }]);
  assert.deepEqual(keywordBlockedIds(), [1]);
  assert.deepEqual(await listIds(), [2], "命中的条目必须从列表消失");
});

test("per-source 关键词规则不落共享表，仍按来源生效（不许变成全站屏蔽）", async () => {
  reset();
  // 只屏蔽 rss-nodeseek 这个来源里的「测评」
  db.run(
    "INSERT INTO block_rules(id, pattern, mode, scope, enabled, created_at) VALUES(2, ?, 'keyword', 'rss-nodeseek', 1, ?)",
    "测评",
    stamp,
  );
  insertItem(1, "某产品深度测评", "", "rss-nodeseek");
  insertItem(2, "某产品深度测评", "", "rss-other");

  const { where } = blockRuleWhere(loadActiveBlockRules());
  assert.equal(where.length, 1);
  assert.match(where[0]!, /source_id != \?/, "per-source 规则必须保留来源判定");
  assert.match(where[0]!, /NOT LIKE/);

  assert.deepEqual(keywordBlockedIds(), [], "per-source 规则不许进全局命中表");
  assert.deepEqual(await listIds(), [2], "只屏蔽指定来源：另一个来源的同名条目必须还在");
});

test("用户自己的屏蔽词（user_block_rules）不进共享表", async () => {
  reset();
  db.run(
    "INSERT INTO users (id, linuxdo_id, username, rss_token, created_at, last_login_at) VALUES (7, ?, ?, ?, ?, ?)",
    7,
    "kw-user",
    "kw-token-7",
    stamp,
    stamp,
  );
  db.run(
    "INSERT INTO user_block_rules(user_id, pattern, mode, scope, enabled, created_at) VALUES(7, ?, 'keyword', 'all', 1, ?)",
    "测评",
    stamp,
  );
  insertItem(1, "某产品深度测评");
  await rebuildRegexBlocked();

  // 全局规则表是空的：个人规则既不该影响全局命中集合，也不该影响游客列表
  assert.deepEqual(keywordBlockedIds(), [], "个人屏蔽词绝不能广播给所有访客");
  const visible = await listIds();
  const rows = db.all<{ id: number; title: string; title_key: string; status: string }>(
    "SELECT id, title, title_key, status FROM items ORDER BY id",
  );
  const again = await listIds();
  assert.deepEqual(visible, again, `同一请求连打两次不一致：${JSON.stringify([visible, again])}`);
  assert.deepEqual(visible, rows.map((r) => r.id), `库里是 ${JSON.stringify(rows)}，列表返回 ${JSON.stringify(visible)}`);
});

test("规则删除/禁用后重建把关键词命中行清干净", async () => {
  reset();
  db.run(
    "INSERT INTO block_rules(id, pattern, mode, scope, enabled, created_at) VALUES(3, ?, 'keyword', 'all', 1, ?)",
    "测评",
    stamp,
  );
  insertItem(1, "某产品深度测评");
  insertItem(2, "免费领会员");

  await rebuildRegexBlocked();
  assert.deepEqual(keywordBlockedIds(), [1]);

  db.run("UPDATE block_rules SET enabled = 0 WHERE id = 3");
  await rebuildRegexBlocked();
  assert.deepEqual(keywordBlockedIds(), [], "禁用规则后命中行必须清掉，否则会继续拦");
  assert.deepEqual(await listIds(), [1, 2]);

  // 删掉规则也一样
  db.run("UPDATE block_rules SET enabled = 1 WHERE id = 3");
  await rebuildRegexBlocked();
  assert.deepEqual(keywordBlockedIds(), [1]);
  db.run("DELETE FROM block_rules WHERE id = 3");
  await rebuildRegexBlocked();
  assert.equal(keywordBlockedItemCount(), 0);
});

test("v50 迁移幂等：回拨 user_version 重放不重复建表、不丢数据", async () => {
  reset();
  db.run(
    "INSERT INTO block_rules(id, pattern, mode, scope, enabled, created_at) VALUES(4, ?, 'keyword', 'all', 1, ?)",
    "测评",
    stamp,
  );
  insertItem(1, "某产品深度测评");
  await rebuildRegexBlocked();
  assert.deepEqual(keywordBlockedIds(), [1]);

  const version = db.get<{ user_version: number }>("PRAGMA user_version")!.user_version;
  db.run("PRAGMA user_version = 49");
  db.migrate();
  assert.equal(db.get<{ user_version: number }>("PRAGMA user_version")!.user_version, version);
  assert.deepEqual(keywordBlockedIds(), [1], "重放迁移不许清空命中集合");
  db.run(`PRAGMA user_version = ${version}`);
});

test("生产形状：30 条全局关键词规则 / 2 万行，列表查询里不含 NOT LIKE 谓词", () => {
  // 这条断言与机器性能无关：只要读路径还在下推关键词 NOT LIKE，就是「规则数 × 行数」的成本，
  // 2 核 VPS 上实测 1.5 秒。改完之后读路径只剩一次 NOT IN 子查询。
  reset();
  for (let i = 1; i <= 30; i += 1) {
    db.run(
      "INSERT INTO block_rules(id, pattern, mode, scope, enabled, created_at) VALUES(?, ?, 'keyword', 'all', 1, ?)",
      i,
      `屏蔽词${i}`,
      stamp,
    );
  }
  const { where, params } = blockRuleWhere(loadActiveBlockRules());
  assert.equal(params.length, 0, "全局关键词规则不该再往 SQL 里塞参数");
  assert.equal(where.length, 1, "30 条规则应当收敛成 1 个子查询");
  assert.equal(where[0], "id NOT IN (SELECT item_id FROM blocked_keyword_items)");
});
