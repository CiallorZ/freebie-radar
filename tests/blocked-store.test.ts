import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Hono } from "hono";

/**
 * B6：正则屏蔽命中持久化（blocked_items）。
 *
 * 旧行为：列表请求里拉 status='active' 全表跑 JS 正则，缓存键 = 规则签名 + active 条数 + maxId，
 * 所以插入任意一条条目就让缓存失效，下一次请求重算 5-6 秒。
 * 新行为：命中落表，查询只做 `id NOT IN (SELECT item_id FROM blocked_items)`；
 * 新条目由 persist() 增量匹配，规则变动后异步全量重建。
 */
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { registerApi } = await import("../src/server/routes.ts");
const { ensureSources, ingestItems } = await import("../src/server/collectors/index.ts");
const { matchBlockRules, loadActiveBlockRules } = await import("../src/server/enrich/blocklist.ts");
const {
  blocklistBackfillNeedsAwait,
  blockRebuildStats,
  ensureBlockedItemsBackfill,
  rebuildRegexBlocked,
  syncBlockedForItems,
} = await import("../src/server/enrich/blocked-store.ts");

const app = new Hono();
const stamp = new Date().toISOString();
const REGEX_MARKER = "patreon-拼车-slot";

const insertItem = (id: number, title: string, summary = "", status = "active", category = "other") =>
  db.run(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, summary, first_seen_at, last_seen_at, published_at)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, ?, 'freebie', 60, 1, 'free', ?, ?, ?, ?, ?)`,
    id,
    `blk-${id}`,
    `https://example.com/blk/${id}`,
    `example.com/blk/${id}`,
    title,
    `blk-title-${id}`,
    category,
    status,
    summary,
    stamp,
    stamp,
    stamp,
  );

const blockedIds = () =>
  db.all<{ item_id: number }>("SELECT item_id FROM blocked_items ORDER BY item_id").map((r) => r.item_id);

const listIds = async (query = "limit=200&status=active") => {
  const body = (await (await app.request("/api/items?" + query)).json()) as { items: Array<{ id: number }> };
  return body.items.map((item) => item.id).sort((a, b) => a - b);
};

/** 对拍用的参考实现：完全按「实时全量匹配」算一遍应当被屏蔽的集合。 */
const expectedBlocked = (): number[] => {
  const allRules = loadActiveBlockRules();
  const regexRules = allRules.filter((r) => r.mode === "regex");
  if (!regexRules.length) return [];
  const rows = db.all<{ id: number; source_id: string; title: string; summary: string | null }>(
    "SELECT id, source_id, title, summary FROM items WHERE status = 'active' ORDER BY id",
  );
  return rows.filter((row) => matchBlockRules(row, regexRules) !== null).map((row) => row.id);
};

before(() => {
  db.migrate();
  ensureSources();
  registerApi(app);
});

test("插入新条目不会触发全表重算，且新条目立刻被屏蔽", async () => {
  db.run("DELETE FROM blocked_items");
  db.run("DELETE FROM block_rules");
  db.run("DELETE FROM items");
  // 一条正则规则（正是「不能下推 SQL」的那类）+ 四条已存在条目
  db.run(
    "INSERT INTO block_rules(id, pattern, mode, scope, enabled, created_at) VALUES(1, ?, 'regex', 'all', 1, ?)",
    REGEX_MARKER,
    stamp,
  );
  insertItem(1, "正常福利 A");
  insertItem(2, "正常福利 B");
  insertItem(3, `违规 ${REGEX_MARKER} 名额`, "拼车");
  insertItem(4, "正常福利 C");

  const before = blockRebuildStats();
  await ensureBlockedItemsBackfill();
  const afterBackfill = blockRebuildStats();
  assert.equal(afterBackfill.rebuilds, before.rebuilds + 1, "回填应当跑一次全量重建");
  assert.deepEqual(blockedIds(), [3], "全量重建后只有 3 命中");
  assert.equal(afterBackfill.lastScanned, 4, "老库回填扫描全部 active 条目");

  // 插入一条新的违规条目：走 persist() 里的增量匹配，不该触发任何全量重建
  ingestItems("rss-nodeseek", [
    { externalId: "blk-new-1", title: `新到的 ${REGEX_MARKER} 团`, summary: "拼车信息", url: "https://example.com/blk/new-1" },
  ]);
  const afterIngest = blockRebuildStats();
  assert.equal(afterIngest.rebuilds, afterBackfill.rebuilds, "插入条目绝不能触发全表重算");
  assert.deepEqual(blockedIds(), [3, 5], "新插入的命中条目必须在同一次采集里写进 blocked_items");

  // 列表立刻看不到它（不需要等重建、更不能等「maxId 涨到阈值」）
  const ids = await listIds();
  assert.ok(ids.includes(1) && ids.includes(2), "正常条目照常显示");
  assert.equal(ids.includes(3), false, "已存在的违规条目被屏蔽");
  assert.equal(ids.includes(5), false, "新插入的违规条目立刻被屏蔽");
});

test("规则新增 / 停用 / 删除后，持久化集合与实时全量匹配完全一致", async () => {
  // 再加一条普通条目，作为新规则可能命中的候选
  insertItem(6, "第二条 patreon-拼车-slot 名额");
  insertItem(7, "完全不相关的内容");

  // 新增一条正则规则（命中 6）
  await app.request("/api/block-rules", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pattern: "第二条\\s*patreon", mode: "regex", scope: "all" }),
  });
  // 路由里的重建是同步等的（S3 之后保存接口会带回重建状态）；这里再 await 一次是幂等的
  await rebuildRegexBlocked();
  assert.deepEqual(blockedIds(), expectedBlocked(), "新增规则后对拍一致");

  // 停用第一条规则（3、5 应当解禁）
  const firstRule = db.get<{ id: number }>("SELECT id FROM block_rules WHERE pattern = ?", REGEX_MARKER)!;
  await app.request(`/api/block-rules/${firstRule.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  await rebuildRegexBlocked();
  assert.deepEqual(blockedIds(), expectedBlocked(), "停用规则后对拍一致");
  assert.deepEqual(blockedIds(), [6]);

  // 删除第二条规则后全部解禁
  const secondRule = db.get<{ id: number }>("SELECT id FROM block_rules WHERE pattern = ?", "第二条\\s*patreon")!;
  await app.request(`/api/block-rules/${secondRule.id}`, { method: "DELETE" });
  await rebuildRegexBlocked();
  assert.deepEqual(blockedIds(), expectedBlocked(), "删除规则后对拍一致");
  assert.deepEqual(blockedIds(), []);
  const ids = await listIds();
  assert.deepEqual(ids, [1, 2, 3, 4, 5, 6, 7], "全部解禁后所有条目都能看到");
});

test("规则保存接口回包里带重建状态：正常是 done，被轮数上限放弃时是 incomplete（S3）", async () => {
  db.run("DELETE FROM blocked_items");
  db.run("DELETE FROM block_rules");
  db.run("DELETE FROM items");
  const insert = db.getDb().prepare(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, summary, first_seen_at, last_seen_at, published_at)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, 'other', 'freebie', 60, 1, 'free', 'active', '', ?, ?, ?)`,
  );
  db.tx(() => {
    for (let i = 1; i <= 1200; i += 1) {
      insert.run(i, `api-${i}`, `https://example.com/api/${i}`, `example.com/api/${i}`, `第 ${i} 条`, `api-title-${i}`, stamp, stamp, stamp);
    }
  });

  // 普通保存：接口等这一轮跑完，返回 done + 统计
  const ok = (await (
    await app.request("/api/block-rules", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pattern: `正常-${REGEX_MARKER}`, mode: "keyword", scope: "all" }),
    })
  ).json()) as { ok: boolean; blocklistRebuild: { state: string; scanned?: number; blocked?: number } };
  assert.equal(ok.ok, true);
  assert.equal(ok.blocklistRebuild.state, "done", "正常保存必须明确告知重建已完成");
  assert.equal(ok.blocklistRebuild.scanned, 1200, "带扫描条数，调用方能核对覆盖范围");

  // 重建正忙时保存：连续排队会被轮数上限放弃，接口必须回 incomplete 而不是静默 ok
  const originalWarn = console.warn;
  console.warn = () => undefined;
  let body: { ok: boolean; blocklistRebuild: { state: string; message?: string } } | null = null;
  try {
    const inflight = rebuildRegexBlocked();
    const queued = app.request("/api/block-rules", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pattern: `抢队-${REGEX_MARKER}`, mode: "keyword", scope: "all" }),
    });
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      void rebuildRegexBlocked(); // 让每一轮都有新请求排队，逼到上限
    }
    const parsed = (await (await queued).json()) as { ok: boolean; blocklistRebuild: { state: string; message?: string } };
    body = parsed;
    await inflight.catch(() => undefined);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(body?.ok, true, "规则本身已经写库，保存是成功的");
  assert.equal(body?.blocklistRebuild.state, "incomplete", "达到轮数上限时必须告诉调用方「已保存但未完全生效」");
  assert.ok(
    (body?.blocklistRebuild.message ?? "").includes("未完成"),
    "message 要说清楚没生效：" + body?.blocklistRebuild.message,
  );
});

test("老库回填只跑一次：重复调用不重复处理，命中内容不变", async () => {
  db.run("DELETE FROM blocked_items");
  db.run("UPDATE block_rules SET enabled = 1");
  db.run("DELETE FROM settings WHERE key = 'blocklist_regex_backfill'");
  // 先确保规则存在
  if (!db.get("SELECT id FROM block_rules WHERE pattern = ?", REGEX_MARKER)) {
    db.run(
      "INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES(?, 'regex', 'all', 1, ?)",
      REGEX_MARKER,
      stamp,
    );
  }
  const first = await ensureBlockedItemsBackfill();
  assert.ok(first, "第一次必须真的回填");
  assert.deepEqual(blockedIds(), expectedBlocked());
  const matchedAt = db.all<{ item_id: number; matched_at: string }>(
    "SELECT item_id, matched_at FROM blocked_items ORDER BY item_id",
  );
  const rebuildsAfterFirst = blockRebuildStats().rebuilds;

  // 再调两次：指纹没变 → 直接返回 null，不重建
  assert.equal(await ensureBlockedItemsBackfill(), null);
  assert.equal(await ensureBlockedItemsBackfill(), null);
  assert.equal(blockRebuildStats().rebuilds, rebuildsAfterFirst, "重复运行不重复处理");
  assert.deepEqual(
    db.all<{ item_id: number; matched_at: string }>("SELECT item_id, matched_at FROM blocked_items ORDER BY item_id"),
    matchedAt,
    "命中行连时间戳都没被重写",
  );
});

test("重建期间旧集合一直可用：先算完再整体替换，不先 DELETE", async () => {
  // 造 600 条（> BLOCK_SCAN_BATCH 500），让扫描至少分两批、中间真正让出事件循环
  db.run("DELETE FROM blocked_items");
  db.run("DELETE FROM block_rules");
  db.run("DELETE FROM items");
  const insert = db.getDb().prepare(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, summary, first_seen_at, last_seen_at, published_at)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, 'other', 'freebie', 60, 1, 'free', 'active', '', ?, ?, ?)`,
  );
  db.tx(() => {
    for (let i = 1; i <= 600; i += 1) {
      insert.run(i, `bulk-${i}`, `https://example.com/bulk/${i}`, `example.com/bulk/${i}`, `批量 ${i}`, `bulk-title-${i}`, stamp, stamp, stamp);
    }
  });
  await rebuildRegexBlocked();
  assert.deepEqual(blockedIds(), [], "没有规则时命中集合为空");

  db.run("INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES('批量', 'keyword', 'all', 1, ?)", stamp);
  // keyword 规则不进正则集合，先确认它不影响本次判定
  await rebuildRegexBlocked();
  assert.deepEqual(blockedIds(), []);
  db.run("DELETE FROM block_rules");

  db.run("INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES('批量', 'regex', 'all', 1, ?)", stamp);
  const pending = rebuildRegexBlocked(); // 不 await：让它停在批间让出点
  // 第一批 500 行跑完就 await setImmediate，此时还没有开始写表 → 旧集合（空）原样在
  assert.deepEqual(blockedIds(), [], "扫描阶段不能先清空写入");
  const result = await pending;
  assert.equal(result.blocked, 600, "600 条全部命中");
  assert.equal(blockedIds().length, 600, "替换是整体完成的");
});

test("重建失败时旧集合原样保留（不会变成「空集合＝全放行」）", async () => {
  await rebuildRegexBlocked();
  const before = blockedIds();
  assert.ok(before.length > 0, "前置条件：当前有命中项");

  // 用触发器让「替换」这一步失败：DELETE 与 INSERT 在同一个事务里，必须整体回滚
  db.run("CREATE TRIGGER test_fail_block_insert BEFORE INSERT ON blocked_items BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
  try {
    await assert.rejects(() => rebuildRegexBlocked(), "写入失败必须让重建抛错");
    assert.deepEqual(blockedIds(), before, "失败后旧集合必须逐行保留");
  } finally {
    db.run("DROP TRIGGER IF EXISTS test_fail_block_insert");
  }
});

test("blocked_items 随条目删除自动清理（外键 ON DELETE CASCADE）", async () => {
  await rebuildRegexBlocked();
  const target = blockedIds()[0] ?? 0;
  assert.ok(target > 0, "前置条件：有一个被屏蔽的条目");
  // getDb() 每个连接都开 PRAGMA foreign_keys=ON，所以删条目时这里的行会被级联删掉，
  // 不需要额外的孤儿清理任务（retention 删条目同样适用）
  db.run("DELETE FROM items WHERE id = ?", target);
  assert.equal(
    db.get<{ n: number }>("SELECT COUNT(*) AS n FROM blocked_items WHERE item_id = ?", target)?.n,
    0,
    "条目删除后 blocked_items 不能留孤儿",
  );
});

/* ------------------------------------------------------------------ *
 * P2：blocked_items 必须跟着条目生命周期走
 * ------------------------------------------------------------------ */

test("重复采集改标题/摘要后命中结果随之更新（该拦的拦住、不该拦的放开）", async () => {
  db.run("DELETE FROM blocked_items");
  db.run("DELETE FROM block_rules");
  db.run("DELETE FROM items");
  db.run("INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES(?, 'regex', 'all', 1, ?)", REGEX_MARKER, stamp);
  await rebuildRegexBlocked();

  // 第一次入库：标题不含屏蔽词 → 不命中
  ingestItems("rss-nodeseek", [
    { externalId: "p2-1", title: "普通福利帖", summary: "无关内容", url: "https://example.com/p2/1" },
  ]);
  const itemId = db.get<{ id: number }>("SELECT id FROM items WHERE external_id = 'p2-1'")!.id;
  assert.deepEqual(blockedIds(), [], "初次入库不命中");

  // 同一 external_id 再采一次，标题变成命中词 → 必须立刻落表（旧的只在 INSERT 时匹配，这里会漏）
  ingestItems("rss-nodeseek", [
    { externalId: "p2-1", title: `改标题后含 ${REGEX_MARKER} 名额`, summary: "拼车", url: "https://example.com/p2/1" },
  ]);
  assert.equal(db.get<{ title: string }>("SELECT title FROM items WHERE id = ?", itemId)!.title.includes(REGEX_MARKER), true);
  assert.deepEqual(blockedIds(), [itemId], "标题变化后要立刻命中");

  // 再一次采集，标题改回来 → 命中行必须删掉（否则会一直误拦）
  ingestItems("rss-nodeseek", [
    { externalId: "p2-1", title: "又改回普通福利帖", summary: "无关内容", url: "https://example.com/p2/1" },
  ]);
  assert.deepEqual(blockedIds(), [], "标题不再命中时要解禁");
});

test("条目过期时命中行保留，恢复 active 后仍然被拦（不再漏拦）", async () => {
  db.run("DELETE FROM blocked_items");
  db.run("DELETE FROM block_rules");
  db.run("DELETE FROM items");
  db.run("INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES(?, 'regex', 'all', 1, ?)", REGEX_MARKER, stamp);
  insertItem(701, `命中 ${REGEX_MARKER} 的帖子`);
  insertItem(702, "普通帖子");
  await rebuildRegexBlocked();
  assert.deepEqual(blockedIds(), [701]);

  // 条目过期：命中行保留（重建也会扫到非 active 条目）
  db.run("UPDATE items SET status = 'expired' WHERE id = 701");
  await rebuildRegexBlocked();
  assert.deepEqual(blockedIds(), [701], "过期条目的命中行不能丢");

  // 恢复 active：不重建也要继续被拦
  db.run("UPDATE items SET status = 'active' WHERE id = 701");
  assert.deepEqual(blockedIds(), [701], "恢复 active 后仍然命中");
  assert.equal((await listIds()).includes(701), false, "列表里看不到它");
});

test("恢复 active 接口会对该条目重判一次（规则在过期期间改过也能跟上）", async () => {
  db.run("DELETE FROM blocked_items");
  db.run("DELETE FROM block_rules");
  db.run("DELETE FROM items");
  insertItem(711, `命中 ${REGEX_MARKER} 的帖子`);
  await rebuildRegexBlocked();
  assert.deepEqual(blockedIds(), [], "没规则时无命中");

  // 条目先存成 expired，期间新增规则
  db.run("UPDATE items SET status = 'expired' WHERE id = 711");
  db.run("INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES(?, 'regex', 'all', 1, ?)", REGEX_MARKER, stamp);
  // 不重建，直接走「恢复 active」接口 → 该条目必须被重判并落表
  const response = await app.request("/api/items/batch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids: [711], action: "restore" }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(blockedIds(), [711], "恢复 active 时重判，规则已生效");
});

/* ------------------------------------------------------------------ *
 * P3：批量改规则时重建要用「最新的全部规则」，且指纹与换表同事务
 * ------------------------------------------------------------------ */

test("连着存两条规则：第二次保存触发的重建必须用最新规则集合（不能只有首条生效）", async () => {
  db.run("DELETE FROM blocked_items");
  db.run("DELETE FROM block_rules");
  db.run("DELETE FROM items");
  db.run("DELETE FROM settings WHERE key = 'blocklist_regex_backfill'");
  // 600 行（> 500 一批）保证重建会在批间让出，从而能「重建进行中再请求一次」
  const insert = db.getDb().prepare(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, summary, first_seen_at, last_seen_at, published_at)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, 'other', 'freebie', 60, 1, 'free', 'active', '', ?, ?, ?)`,
  );
  db.tx(() => {
    for (let i = 1; i <= 600; i += 1) {
      insert.run(i, `p3-${i}`, `https://example.com/p3/${i}`, `example.com/p3/${i}`, `第 ${i} 条`, `p3-title-${i}`, stamp, stamp, stamp);
    }
  });
  // 规则 A 命中 id=7；规则 B 命中 id=8
  db.run("INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES('第 7 条', 'regex', 'all', 1, ?)", stamp);
  db.run("INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES('第 8 条', 'regex', 'all', 1, ?)", stamp);

  const first = rebuildRegexBlocked(); // 停在批间让出点
  // 模拟「第二条规则刚保存」：此刻再请求一次重建（旧实现直接复用第一轮的 Promise，只算到规则 A）
  db.run("INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES('第 9 条', 'regex', 'all', 1, ?)", stamp);
  const second = rebuildRegexBlocked();
  await Promise.all([first, second]);

  assert.deepEqual(blockedIds(), expectedBlocked(), "最终集合必须等于「最新全部规则」的实时匹配结果");
  assert.deepEqual(blockedIds(), [7, 8, 9], "三条规则都生效（旧实现只有 7、8）");
});

test("指纹只在换表+补算都成功后才写：任何一侧失败都不会留下「指纹说已经回填过」的状态（S1b）", async () => {
  db.run("DELETE FROM blocked_items");
  db.run("DELETE FROM block_rules");
  db.run("DELETE FROM items");
  insertItem(801, `命中 ${REGEX_MARKER}`);
  db.run("INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES(?, 'regex', 'all', 1, ?)", REGEX_MARKER, stamp);
  await rebuildRegexBlocked();
  assert.deepEqual(blockedIds(), [801]);

  const fingerprint = () => db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'blocklist_regex_backfill'")?.value ?? null;
  const before = fingerprint();
  assert.ok(before, "前置条件：已经写过指纹");

  // 方向 A：换表（写 blocked_items）失败 → 指纹不能被单独写成新值
  db.run("CREATE TRIGGER test_fail_insert_2 BEFORE INSERT ON blocked_items BEGIN SELECT RAISE(ABORT, 'injected'); END");
  try {
    await assert.rejects(() => rebuildRegexBlocked(), "换表失败要抛错");
    assert.equal(fingerprint(), before, "指纹必须和换表一起回滚");
  } finally {
    db.run("DROP TRIGGER IF EXISTS test_fail_insert_2");
  }

  // 方向 B：指纹写失败 → 换表已经提交，但指纹仍是旧值（下次启动会再回填一轮）。
  // 这是刻意的方向选择：补算抛错时同样走不到 markSignature，宁可多跑一轮重建。
  db.run("DELETE FROM blocked_items");
  db.run("CREATE TRIGGER test_fail_fingerprint BEFORE INSERT ON settings WHEN NEW.key = 'blocklist_regex_backfill' BEGIN SELECT RAISE(ABORT, 'injected'); END");
  db.run("CREATE TRIGGER test_fail_fingerprint_upd BEFORE UPDATE ON settings WHEN NEW.key = 'blocklist_regex_backfill' BEGIN SELECT RAISE(ABORT, 'injected'); END");
  try {
    await assert.rejects(() => rebuildRegexBlocked(), "指纹写失败要抛错");
    assert.deepEqual(blockedIds(), [801], "换表照常生效（新规则已经算出结果）");
    assert.equal(fingerprint(), before, "指纹保持旧值：下次启动会再回填一次");
  } finally {
    db.run("DROP TRIGGER IF EXISTS test_fail_fingerprint");
    db.run("DROP TRIGGER IF EXISTS test_fail_fingerprint_upd");
  }
  // 解开注入后，下一次 ensure 会把指纹补上（自愈）
  db.run("DELETE FROM block_rules");
  db.run("INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES(?, 'regex', 'all', 1, ?)", REGEX_MARKER, stamp);
  const heal = await ensureBlockedItemsBackfill();
  assert.ok(heal, "补算路径失败过 → 指纹还是旧的 → 必须重跑一轮");
  assert.notEqual(fingerprint(), before, "重跑成功后指纹已经更新");
  // 失败之后仍能正常重建：删掉规则让指纹变化，ensure 必须重跑一轮并清空命中
  db.run("DELETE FROM block_rules");
  const retry = await ensureBlockedItemsBackfill();
  assert.ok(retry, "规则变了必须重新回填");
  assert.deepEqual(blockedIds(), [], "新规则集合下没有命中");
});

/* ------------------------------------------------------------------ *
 * R1 / R4：重建期间的写入要补算，重建循环要有轮数上限
 * ------------------------------------------------------------------ */

test("重建进行中改动的条目在换表后会被补算（命中不丢）", async () => {
  db.run("DELETE FROM blocked_items");
  db.run("DELETE FROM block_rules");
  db.run("DELETE FROM items");
  db.run("DELETE FROM settings WHERE key = 'blocklist_regex_backfill'");
  db.run("INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES(?, 'regex', 'all', 1, ?)", REGEX_MARKER, stamp);
  // 1200 行 > 两批：重建会在批间让出，从而能「扫过之后再改」
  const insert = db.getDb().prepare(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, summary, first_seen_at, last_seen_at, published_at)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, 'other', 'freebie', 60, 1, 'free', 'active', '', ?, ?, ?)`,
  );
  db.tx(() => {
    for (let i = 1; i <= 1200; i += 1) {
      insert.run(i, `r1-${i}`, `https://example.com/r1/${i}`, `example.com/r1/${i}`, `第 ${i} 条`, `r1-title-${i}`, stamp, stamp, stamp);
    }
  });

  const pending = rebuildRegexBlocked(); // 不 await：停在批间让出点
  // 第一批（id 1..500）已经扫过；此时按真实写入路径改一条已扫过的条目：
  // 先 UPDATE items（采集重复命中时应该是这样），再 syncBlockedForItems 补写命中
  await new Promise((resolve) => setImmediate(resolve));
  db.run("UPDATE items SET title = ? WHERE id = 10", `改标题后命中 ${REGEX_MARKER}`);
  syncBlockedForItems([{ id: 10, source_id: "rss-nodeseek", title: `改标题后命中 ${REGEX_MARKER}`, summary: "" }]);
  assert.equal(blockedIds().includes(10), true, "前置条件：重建进行中这条已经被写成命中");
  // 再改一条更靠后的（重建结束后才会被扫到，属于正常路径，一起钉住）
  db.run("UPDATE items SET title = ? WHERE id = 1100", `另一条命中 ${REGEX_MARKER}`);
  syncBlockedForItems([{ id: 1100, source_id: "rss-nodeseek", title: `另一条命中 ${REGEX_MARKER}`, summary: "" }]);
  await pending;

  assert.equal(blockedIds().includes(10), true, "已扫过的条目在重建期间被改，换表后必须补算（旧实现会丢）");
  assert.deepEqual(blockedIds(), expectedBlocked(), "补算后的集合必须等于实时全量匹配");
});

test("重建循环有轮数上限：规则被持续修改时不会无限重建", async () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    const first = rebuildRegexBlocked();
    const extra: Promise<unknown>[] = [];
    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      extra.push(rebuildRegexBlocked()); // 每一轮都有人排队 → 逼到上限
    }
    await Promise.all([first, ...extra]);
  } finally {
    console.warn = originalWarn;
  }
  assert.ok(
    warnings.some((line) => line.includes("连续 3 轮重建")),
    "超过轮数上限要放弃并留日志：" + warnings.join(" | "),
  );
});

test("跨进程改动（只推进 last_seen_at，不走本进程写入路径）也会被补算（S1a）", async () => {
  db.run("DELETE FROM blocked_items");
  db.run("DELETE FROM block_rules");
  db.run("DELETE FROM items");
  db.run("DELETE FROM settings WHERE key = 'blocklist_regex_backfill'");
  db.run("INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES(?, 'regex', 'all', 1, ?)", REGEX_MARKER, stamp);
  const insert = db.getDb().prepare(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, summary, first_seen_at, last_seen_at, published_at)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, 'other', 'freebie', 60, 1, 'free', 'active', '', ?, ?, ?)`,
  );
  db.tx(() => {
    for (let i = 1; i <= 1200; i += 1) {
      insert.run(i, `xp-${i}`, `https://example.com/xp/${i}`, `example.com/xp/${i}`, `第 ${i} 条`, `xp-title-${i}`, stamp, stamp, stamp);
    }
  });

  const pending = rebuildRegexBlocked();
  await new Promise((resolve) => setImmediate(resolve));
  // 模拟「另一个进程」改了已扫过的条目：只有一条 UPDATE，**不**调用 syncBlockedForItems
  // （内存集合里 therefore 没有它，只有 last_seen_at 能证明它被改过）
  db.run(
    "UPDATE items SET title = ?, last_seen_at = ? WHERE id = 10",
    `另一个进程改的 ${REGEX_MARKER}`,
    new Date().toISOString(),
  );
  await pending;

  assert.equal(blockedIds().includes(10), true, "跨进程改动也要补算（旧实现只认进程内存集合）");
  assert.deepEqual(blockedIds(), expectedBlocked(), "补算后的集合必须等于实时全量匹配");
});

test("超过轮数上限时，等这一轮的调用方拿到的结果带 incomplete 标记（S3）", async () => {
  db.run("DELETE FROM blocked_items");
  db.run("DELETE FROM block_rules");
  db.run("DELETE FROM items");
  db.run("INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES(?, 'regex', 'all', 1, ?)", REGEX_MARKER, stamp);
  const insert = db.getDb().prepare(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, summary, first_seen_at, last_seen_at, published_at)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, 'other', 'freebie', 60, 1, 'free', 'active', '', ?, ?, ?)`,
  );
  db.tx(() => {
    for (let i = 1; i <= 1200; i += 1) {
      insert.run(i, `s3-${i}`, `https://example.com/s3/${i}`, `example.com/s3/${i}`, `第 ${i} 条`, `s3-title-${i}`, stamp, stamp, stamp);
    }
  });

  const originalWarn = console.warn;
  console.warn = () => undefined;
  let capped: { incomplete?: boolean } | null = null;
  try {
    const first = rebuildRegexBlocked();
    const extra: Promise<{ incomplete?: boolean }>[] = [];
    for (let i = 0; i < 12; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      extra.push(rebuildRegexBlocked()); // 每一轮都有人排队
    }
    await first;
    const results = await Promise.all(extra);
    capped = results.find((result) => result.incomplete === true) ?? null;
  } finally {
    console.warn = originalWarn;
  }
  assert.ok(capped, "达到轮数上限时，至少有一个调用方拿到 incomplete=true（以前一律静默成功）");
});

test("启动时要不要等回填：空表 + 有正则规则才等，其余放后台", async () => {
  db.run("DELETE FROM blocked_items");
  db.run("DELETE FROM block_rules");
  db.run("DELETE FROM items");
  db.run("DELETE FROM settings WHERE key = 'blocklist_regex_backfill'");

  // 没有正则规则：空表就是正确状态，重建是零操作，不值得为此拖慢启动
  assert.equal(blocklistBackfillNeedsAwait(), false, "没有正则规则时不该阻塞启动");

  db.run("INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES(?, 'regex', 'all', 1, ?)", REGEX_MARKER, stamp);
  insertItem(1, `违规 ${REGEX_MARKER} 名额`, "拼车");
  // 老库刚迁到 v35 就是这个状态：表是空的，回填前正则规则对所有条目放行
  assert.equal(blocklistBackfillNeedsAwait(), true, "空表 + 有正则规则：必须先 await 回填再 listen");

  await ensureBlockedItemsBackfill();
  assert.deepEqual(blockedIds(), [1], "回填后命中落表");
  // 有一份可用集合之后，指纹再变（例如管理员改了规则）也只需后台重建，旧集合继续过滤
  assert.equal(blocklistBackfillNeedsAwait(), false, "已有集合时不该阻塞启动");
});
