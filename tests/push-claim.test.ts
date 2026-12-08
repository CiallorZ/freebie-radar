import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";

/**
 * R2：推送待发行的认领必须是**原子**的。
 *
 * 旧实现 `claimPending` 只做 SELECT，两个进程能同时读到同一条、各发一次。
 * 现在认领落在 push_pending_claims 表里，用一条
 * `INSERT … SELECT … ON CONFLICT DO UPDATE … RETURNING` 完成，
 * 另一个连接在同一时刻只会拿到空集合。租期（5 分钟）到期后可被重新认领，
 * 进程崩溃不会留下永久卡住的行。
 *
 * 这个文件用真实文件库 + 两条连接来测：`node --test` 每个测试文件是独立进程，
 * 文件路径带 pid 所以不会互相污染。
 */
const dbPath = join(tmpdir(), `radar-push-claim-${process.pid}.db`);
process.env.DATABASE_PATH = dbPath;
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
let other: DatabaseSync | null = null;

const claim = (conn: DatabaseSync, owner: string, limit = 5) =>
  conn
    .prepare(push.PUSH_CLAIM_SQL)
    .all(new Date().toISOString(), owner, 8, new Date(Date.now() - 5 * 60_000).toISOString(), limit) as {
    item_id: number;
  }[];

const pendingRow = (itemId: number) =>
  db.run(
    "INSERT INTO push_pending (item_id, source_id, payload, attempts, created_at) VALUES (?, ?, ?, 0, ?)",
    itemId,
    "rss-nodeseek",
    JSON.stringify({
      item: {
        id: itemId,
        title: `认领测试 ${itemId}`,
        url: `https://example.com/claim/${itemId}`,
        score: 90,
        codes: [],
        expiresAt: null,
        publishedAt: stamp,
        price: null,
        isFree: true,
        aiKeep: true,
        aiReason: "免费",
        kind: "freebie",
        category: "software",
        obtain: "free",
        summary: "摘要",
        canonicalId: null,
      },
      subHits: [],
      route: null,
      reason: "测试",
    }),
    stamp,
  );

const activeItem = (itemId: number) =>
  db.run(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, ai_keep, status, summary, codes, published_at, first_seen_at, last_seen_at)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, 'software', 'freebie', 90, 1, 'free', 1, 'active', '摘要', '[]', ?, ?, ?)`,
    itemId,
    `claim-${itemId}`,
    `https://example.com/claim/${itemId}`,
    `example.com/claim/${itemId}`,
    `认领测试 ${itemId}`,
    `claim-title-${itemId}`,
    stamp,
    stamp,
    stamp,
  );

before(() => {
  db.migrate();
});

after(() => {
  try {
    db.getDb().close();
  } catch {
    /* 已经关了就算了 */
  }
  other?.close();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(dbPath + suffix, { force: true });
    } catch {
      /* Windows 上偶尔还会占着，临时目录里留着无妨 */
    }
  }
});

test("两个连接同时认领同一条：只有一个能拿到", () => {
  activeItem(61);
  pendingRow(61);
  // 第二条连接（模拟另一个进程），直接开在同一个数据库文件上
  other = new DatabaseSync(dbPath);
  other.exec("PRAGMA busy_timeout = 5000");

  const mine = claim(db.getDb(), "proc-a");
  assert.deepEqual(mine.map((row) => row.item_id), [61], "A 拿到待发行");

  const theirs = claim(other, "proc-b");
  assert.deepEqual(theirs, [], "B 在同一时刻拿不到（旧实现两条连接都会拿到同一条）");
});

test("认领租期到期后可以被别的进程重新认领（崩溃不会永久卡住）", () => {
  assert.ok(other, "前置条件：第二条连接已打开");
  // 刚认领 1 分钟：还不能抢
  db.run("UPDATE push_pending_claims SET claimed_at = ? WHERE item_id = 61", new Date(Date.now() - 60_000).toISOString());
  assert.deepEqual(claim(other, "proc-b"), [], "租期内不能被抢");

  // 过了 5 分钟租期：可以被重新认领
  db.run("UPDATE push_pending_claims SET claimed_at = ? WHERE item_id = 61", new Date(Date.now() - 10 * 60_000).toISOString());
  assert.deepEqual(
    claim(other, "proc-b").map((row) => row.item_id),
    [61],
    "租期到期后可重新认领（进程崩溃不会永久卡住）",
  );
});

test("flush 尊重别人的认领：拿不到认领就不发（不会重复投递）", async () => {
  // 上一条测试里 B 拿了认领，留一条新鲜的给「别的进程」
  db.run("UPDATE push_pending_claims SET claimed_at = ? WHERE item_id = 61", new Date().toISOString());
  push.resetPushQueueForTests();

  const originalFetch = globalThis.fetch;
  let sends = 0;
  globalThis.fetch = (async () => {
    sends += 1;
    return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const originalLog = console.log;
  console.log = () => undefined;
  try {
    const sent = await push.flushBatch(true);
    assert.equal(sent, 0, "认领被别的进程拿着，本进程不该发");
    assert.equal(sends, 0, "一次 HTTP 都没有（旧实现会发出去，等于重复投递）");
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  }
});

test("释放认领后同一进程能正常发出去，且发完连认领行一起删掉", async () => {
  db.run("DELETE FROM push_pending_claims WHERE item_id = 61");
  push.resetPushQueueForTests();

  const originalFetch = globalThis.fetch;
  let sends = 0;
  let pendingAtSend = -1;
  globalThis.fetch = (async () => {
    sends += 1;
    // 发送请求发起的那一刻，待发行**必须还在**（删早了会丢消息：发送失败就没得重试）
    pendingAtSend = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM push_pending")!.n;
    return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const originalLog = console.log;
  console.log = () => undefined;
  try {
    const sent = await push.flushBatch(true);
    assert.equal(sent, 1);
    assert.equal(sends, 1);
    assert.equal(pendingAtSend, 1, "请求发出时待发行还在（删除必须在发送成功之后）");
    assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM push_pending")!.n, 0, "待发行删掉");
    assert.equal(
      db.get<{ n: number }>("SELECT COUNT(*) AS n FROM push_pending_claims")!.n,
      0,
      "认领行也要删掉，否则同一 item 再次入队会被挡住一个租期",
    );
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  }
});
