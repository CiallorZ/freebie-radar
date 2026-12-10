import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Hono } from "hono";

/**
 * 聚类池重建的**增量失效**（按组合指纹）。
 *
 * 旧行为：TTL（5 分钟）一到就把 107 个 `(kind, category)` 组合全部重算一遍 ——
 * 每个组合要跑 `TitleDeduper`（normalizeCnTitle / fuzzyTokens / extractTopicProfile），
 * 本机 350ms、2 核 VPS 约 600ms，而且是在请求路径上同步跑，整段时间事件循环被占满。
 *
 * 新行为：TTL 到期时先用一条 `GROUP BY` 拿到全部组合的指纹（条目数 / 最大 id /
 * 最近 last_seen_at / 分数总和 / 聚类归属总和），**只有指纹变了的组合才重算**，没变的只续期。
 *
 * 这里要钉死三件事：
 *  1. 什么都没改 → 过期后请求不重建（指纹相同的组合直接复用）；
 *  2. 只改一个组合里的数据 → 只有那个组合失效，其余复用；
 *  3. 改「分数」这种不新增行、不改 id 的编辑也要被指纹捕捉到（否则会返回旧分组）。
 *
 * TTL 通过 `CLUSTER_CACHE_TTL_MS` 调成 1ms：测的是「过期之后的行为」，不是等 5 分钟。
 */
process.env.CLUSTER_CACHE_TTL_MS = "1";
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { registerApi, resetClusterIndexCacheForTests, clusterBuildStats, clusterFingerprints } = await import(
  "../src/server/routes.ts"
);
const { ensureSources } = await import("../src/server/collectors/index.ts");

const app = new Hono();
const stamp = new Date().toISOString();

const insertItem = (id: number, title: string, category: string, kind = "freebie", score = 60) =>
  db.run(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, first_seen_at, last_seen_at, published_at)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, ?, ?, ?, 1, 'free', 'active', ?, ?, ?)`,
    id,
    `cw-${id}`,
    `https://example.com/cw/${id}`,
    `example.com/cw/${id}`,
    title,
    `cw-title-${id}`,
    category,
    kind,
    score,
    stamp,
    stamp,
    stamp,
  );

const listIds = async () => {
  const body = (await (await app.request("/api/items?limit=50")).json()) as { items: Array<{ id: number }> };
  return body.items.map((i) => i.id).sort((a, b) => a - b);
};

/** TTL 是 1ms，sleep 一下就保证「过期」。 */
const expire = () => new Promise((r) => setTimeout(r, 5));

before(() => {
  db.migrate();
  ensureSources();
  registerApi(app);
});

test("什么都没改：TTL 到期后不重建，只有数据真的变了才重建一次", async () => {
  db.run("DELETE FROM items");
  resetClusterIndexCacheForTests();

  insertItem(1, "Epic 喜加一 领取免费游戏", "game", "freebie", 70);
  insertItem(2, "某云服务商 免费试用一年", "cloud", "freebie", 65);
  insertItem(3, "同一福利 被别的源转发了一次", "cloud", "freebie", 66);

  // 第一次请求：缓存是空的，必须全部建一遍
  await listIds();
  const afterFirst = clusterBuildStats().builds;
  assert.ok(afterFirst >= 1, "冷缓存第一次请求必须建索引");

  // 什么都没改，等 TTL 过期再打：指纹一致 → 不重建
  await expire();
  await listIds();
  assert.equal(clusterBuildStats().builds, afterFirst, "数据没变时 TTL 过期不该重建（指纹相同只续期）");

  // 再打一次（缓存仍是热的）：依旧不重建
  await listIds();
  assert.equal(clusterBuildStats().builds, afterFirst);
});

test("只改一个组合：只有它失效并重建，其余组合复用", async () => {
  db.run("DELETE FROM items");
  resetClusterIndexCacheForTests();

  // 三个不同的 (kind, category) 组合
  insertItem(1, "Epic 喜加一 免费游戏", "game", "freebie", 70);
  insertItem(2, "云服务 免费试用一年", "cloud", "freebie", 65);
  insertItem(3, "开源项目 开源了", "opensource", "opensource", 55);

  await listIds();
  const base = clusterBuildStats().builds;
  await expire();
  await listIds();
  assert.equal(clusterBuildStats().builds, base, "前置条件：数据没变时不重建");

  // 只往 cloud 这个组合里加一条
  insertItem(4, "某云 又送了一台机器", "cloud", "freebie", 60);
  await expire();
  await listIds();

  const rebuilt = clusterBuildStats().lastRebuilt;
  assert.deepEqual(rebuilt, ["freebie::cloud"], `只有 cloud 组合该失效，实际重建了 ${JSON.stringify(rebuilt)}`);
  assert.equal(clusterBuildStats().builds, base + 1);
});

test("改分数（不新增行、不改 id）也必须让该组合失效", async () => {
  db.run("DELETE FROM items");
  resetClusterIndexCacheForTests();

  insertItem(1, "某产品 免费领取 一年", "game", "freebie", 50);
  insertItem(2, "某产品 免费领取 一年 (转载)", "game", "freebie", 40);
  await listIds();
  const base = clusterBuildStats().builds;

  // 只改分数：行数、id、last_seen_at 全都不变，只有 SUM(score) 会变
  db.run("UPDATE items SET score = 90 WHERE id = 2");

  const before = clusterFingerprints().get("freebie::game")!;
  db.run("UPDATE items SET score = 95 WHERE id = 2");
  const after = clusterFingerprints().get("freebie::game")!;
  assert.notEqual(before, after, "指纹必须捕捉到「只改分数」这种编辑");

  await expire();
  await listIds();
  assert.ok(clusterBuildStats().builds > base, "分数变了就必须重算这个组合（否则会显示旧的代表条目）");
  assert.deepEqual(clusterBuildStats().lastRebuilt, ["freebie::game"]);
});

test("组合空了再回来：指纹会变，重新出现时必须重算而不是复用空池", async () => {
  db.run("DELETE FROM items");
  resetClusterIndexCacheForTests();

  insertItem(1, "Epic 喜加一 免费游戏", "game", "freebie", 70);
  insertItem(2, "云服务 免费试用一年", "cloud", "freebie", 65);
  await listIds();
  const base = clusterBuildStats().builds;

  // 整组被关闭：列表里不该再有它
  db.run("UPDATE items SET status = 'expired' WHERE category = 'cloud'");
  await expire();
  assert.deepEqual(await listIds(), [1], "关闭之后列表不能还返回 cloud 那条");

  // 整组回来：空池的缓存条目必须因为指纹变化被重算，而不是继续返回空/旧结果
  db.run("UPDATE items SET status = 'active', score = 88 WHERE category = 'cloud'");
  await expire();
  const ids = await listIds();
  assert.ok(ids.includes(2), "重新激活后必须重新出现在列表里");
  assert.deepEqual(clusterBuildStats().lastRebuilt, ["freebie::cloud"], "重新出现的组合必须重算");
  assert.equal(clusterBuildStats().builds, base + 1);
});
