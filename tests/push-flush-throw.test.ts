import assert from "node:assert/strict";
import { afterEach, before, test } from "node:test";

/**
 * 认领之后的异常不能把进程带走，也不能把认领弄丢。
 *
 * 旧实现：二次回查与 AI 去重都在 try 之外，异常一路冒到 `scheduleFlush` 里的
 * `void flushBatch()`，变成 unhandledRejection（Node 默认让进程退出）；而且认领记录
 * 只有发送失败那条分支才释放，抛错时认领会一直挂到 5 分钟租期到期。
 *
 * 新实现：认领之后整段包在 try / finally 里，finally 无条件释放本批认领；
 * 定时器调用处补了 `.catch`。这里用「认领之后必然失败的查询」制造真实异常
 * （把 subscriptions 改名，二次回查读它的时候会报表不存在），从外部验证这两点。
 */
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "telegram";
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.TELEGRAM_CHAT_ID = "12345";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const push = await import("../src/server/push.ts");

const stamp = new Date().toISOString();
const originalFetch = globalThis.fetch;
const originalLog = console.log;
const originalError = console.error;
const originalWarn = console.warn;

const entry = (id: number) => ({
  id,
  sourceId: "rss-nodeseek",
  item: {
    id,
    title: `异常路径测试 ${id}`,
    url: `https://example.com/boom/${id}`,
    score: 90,
    codes: [] as string[],
    expiresAt: null,
    publishedAt: stamp,
    price: null,
    isFree: true,
    aiKeep: true,
    aiReason: "免费",
    kind: "freebie" as const,
    category: "software",
    obtain: "free",
    summary: "摘要",
    canonicalId: null,
  },
  reason: "高分 90",
});

const insertItem = (id: number) =>
  db.run(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, ai_keep, status, summary, codes, published_at, first_seen_at, last_seen_at, expires_at)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, 'software', 'freebie', 90, 1, 'free', 1, 'active', '摘要', '[]', ?, ?, ?, NULL)`,
    id,
    `boom-${id}`,
    `https://example.com/boom/${id}`,
    `example.com/boom/${id}`,
    `异常路径测试 ${id}`,
    `boom-title-${id}`,
    stamp,
    stamp,
    stamp,
  );

const claimCount = () => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM push_pending_claims")!.n;
const pendingCount = () => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM push_pending")!.n;

before(() => {
  db.migrate();
  push.resetPushQueueForTests();
  push.savePushSettings({
    ...push.DEFAULT_SETTINGS,
    enabled: true,
    quietEnabled: false,
    dedupeByTitle: false,
    batchIntervalMin: 30,
    maxPerBatch: 20,
    maxPerHour: 100,
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.log = originalLog;
  console.error = originalError;
  console.warn = originalWarn;
  // 万一用例在中途失败，别把表名留在改过的状态（SQLite 的 ALTER TABLE 不支持 IF EXISTS）
  const broken = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'subscriptions_broken'")!.n;
  if (broken) db.run("ALTER TABLE subscriptions_broken RENAME TO subscriptions");
  push.resetPushQueueForTests();
  db.run("DELETE FROM push_pending");
  db.run("DELETE FROM push_pending_claims");
  db.run("DELETE FROM push_permanent_failures");
  db.run("DELETE FROM items");
  db.run("DELETE FROM push_log");
});

test("认领之后的二次回查抛错：flush 抛出去，但认领一定被释放、待发行还在", async () => {
  insertItem(1);
  push.enqueue([entry(1)]);

  let sends = 0;
  globalThis.fetch = (async () => {
    sends += 1;
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  console.log = () => undefined;
  console.error = () => undefined;

  // 认领之后的阶段会 `SELECT keyword FROM subscriptions`：改名后这条查询必然抛错
  db.run("ALTER TABLE subscriptions RENAME TO subscriptions_broken");
  try {
    await assert.rejects(
      () => push.flushBatch(true),
      /subscriptions|no such table/i,
      "认领之后的异常必须冒出来（由调用方的 catch 处理，不能被吞掉）",
    );
    assert.equal(sends, 0, "还没走到发送");
    assert.equal(claimCount(), 0, "抛错也要释放认领，否则这些条目要卡一个租期（5 分钟）");
    assert.equal(pendingCount(), 1, "待发行必须留着，下一轮还能重试");
    assert.equal(
      db.get<{ attempts: number }>("SELECT attempts FROM push_pending WHERE item_id = 1")!.attempts,
      0,
      "这不是发送失败，不该记 attempts",
    );
  } finally {
    db.run("ALTER TABLE subscriptions_broken RENAME TO subscriptions");
  }

  // 表恢复后同一条能立刻重新认领并真的发出去：证明上一轮的认领确实被释放了（不然要等 5 分钟租期）
  const sent = await push.flushBatch(true);
  assert.equal(sent, 1, "恢复后能正常发出");
  assert.equal(sends, 1);
  assert.equal(pendingCount(), 0);
  assert.equal(claimCount(), 0);
});

test("发送失败（可重试）同样会释放认领，下一轮立刻能重试", async () => {
  insertItem(2);
  push.enqueue([entry(2)]);
  globalThis.fetch = (async () => {
    throw new Error("telegram down");
  }) as typeof fetch;
  console.log = () => undefined;
  console.error = () => undefined;

  assert.equal(await push.flushBatch(true), 0, "失败时 flush 正常返回 0");
  assert.equal(claimCount(), 0, "失败分支也要释放认领");
  assert.equal(db.get<{ attempts: number }>("SELECT attempts FROM push_pending WHERE item_id = 2")!.attempts, 1);

  let sends = 0;
  globalThis.fetch = (async () => {
    sends += 1;
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  assert.equal(await push.flushBatch(true), 1, "不用等租期，下一轮就能发");
  assert.equal(sends, 1);
});
