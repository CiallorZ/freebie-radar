import assert from "node:assert/strict";
import { afterEach, before, test } from "node:test";

/**
 * B9：攒批推送队列落库（push_pending，迁移 v35）。
 *
 * 旧行为：`queue` 是纯内存数组，重启即丢；超过 200 条 `slice(-200)` 静默截断。
 * 新行为：入队即写表、启动恢复、超限删最旧并打日志、失败重试有上限并保留 last_error。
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

type Entry = Parameters<typeof push.enqueue>[0][number];

const stamp = new Date().toISOString();

const entry = (id: number): Entry => ({
  id,
  sourceId: "rss-nodeseek",
  item: {
    id,
    title: `推送条目 ${id}`,
    url: `https://example.com/push/${id}`,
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
  reason: "高分 90",
});

const pendingRows = () =>
  db.all<{ item_id: number; attempts: number; last_error: string | null }>(
    "SELECT item_id, attempts, last_error FROM push_pending ORDER BY item_id",
  );

before(() => {
  db.migrate();
  push.resetPushQueueForTests();
  db.run("DELETE FROM push_pending");
});

afterEach(() => {
  push.resetPushQueueForTests();
  db.run("DELETE FROM push_pending");
  db.run("DELETE FROM items");
  db.run("DELETE FROM push_log");
});

/** 造一条 active 条目，供 flush 的二次回查能查到。 */
const insertItem = (id: number) =>
  db.run(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, ai_keep, status, summary, codes, published_at, first_seen_at, last_seen_at, expires_at)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, 'software', 'freebie', 90, 1, 'free', 1, 'active', '摘要', '[]', ?, ?, ?, NULL)`,
    id,
    `push-${id}`,
    `https://example.com/push/${id}`,
    `example.com/push/${id}`,
    `推送条目 ${id}`,
    `push-title-${id}`,
    stamp,
    stamp,
    stamp,
  );

test("入队即落库：同一 item 不会重复投递", () => {
  push.enqueue([entry(1), entry(2)]);
  push.enqueue([entry(2), entry(3)]); // 2 重复
  assert.equal(push.queueSize(), 3, "内存队列按 item id 去重");
  assert.deepEqual(pendingRows().map((r) => r.item_id), [1, 2, 3], "库里也只有三条");
  assert.equal(push.pushPendingStats().pending, 3);
});

test("重启后未发送项仍在（清空内存队列再恢复）", () => {
  push.enqueue([entry(11), entry(12)]);
  assert.equal(push.queueSize(), 2);

  // 模拟进程重启：内存丢了，表还在。queueSize 现在以库为准，所以仍然是 2
  push.resetPushQueueForTests();
  assert.equal(push.queueSize(), 2, "队列长度以库为准，不会因为内存丢失而显示 0");

  const { restored, givenUp } = push.restorePending();
  assert.equal(restored, 2);
  assert.equal(givenUp, 0);
  assert.equal(push.queueSize(), 2, "恢复后队列里还是那两条");

  // 恢复的内容完整（payload 里有 item 标题），不会恢复成空壳
  const rows = db.all<{ payload: string }>("SELECT payload FROM push_pending ORDER BY item_id");
  assert.match(rows[0]!.payload, /推送条目 11/);
});

test("跨进程入库：内存里没有这份数据也能发出去（出队从库里认领）", async () => {
  // 模拟进程 A 直接往表里写了一条（本进程内存队列里根本没有它）
  insertItem(41);
  db.run(
    "INSERT INTO push_pending (item_id, source_id, payload, attempts, created_at) VALUES (?, ?, ?, 0, ?)",
    41,
    "rss-nodeseek",
    JSON.stringify({ item: entry(41).item, subHits: [], route: null, reason: "跨进程" }),
    stamp,
  );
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
    assert.equal(sent, 1, "跨进程写入的待发行必须能发出去");
    assert.equal(sends, 1);
    assert.deepEqual(pendingRows(), [], "发完删行");
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  }
});

test("超过上限时删最旧并打日志（含丢弃条数与原因），不再静默截断", () => {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    push.enqueue(Array.from({ length: 250 }, (_, index) => entry(index + 1)));
  } finally {
    console.warn = original;
  }
  assert.equal(push.queueSize(), 200, "上限仍是 200");
  assert.equal(push.pushPendingStats().pending, 200, "库里也只留 200 条");
  assert.deepEqual(
    pendingRows().map((r) => r.item_id)[0],
    51,
    "丢的是最旧的 50 条（保留最新的 200 条）",
  );
  const dropLog = warnings.find((line) => line.includes("丢弃最旧的"));
  assert.ok(dropLog, "必须有日志");
  assert.match(dropLog!, /丢弃最旧的 50 条/);
  assert.match(dropLog!, /原因：/);
});

test("发送失败累计 attempts，到上限后保留 last_error 且不再重试", async () => {
  insertItem(21);
  push.enqueue([entry(21)]);

  const originalFetch = globalThis.fetch;
  let sends = 0;
  // 让 Telegram 调用失败：flush 走到 catch 分支
  globalThis.fetch = (async () => {
    sends += 1;
    throw new Error("telegram down");
  }) as typeof fetch;
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = () => undefined;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    // MAX_SEND_ATTEMPTS = 8：前 8 次都会真的去发，第 8 次之后不再回队
    for (let round = 0; round < 8; round += 1) {
      const sent = await push.flushBatch(true);
      assert.equal(sent, 0, "失败时返回 0");
    }
    const row = pendingRows()[0]!;
    assert.equal(row.attempts, 8, "attempts 记满 8 次");
    assert.match(String(row.last_error), /telegram down/);
    assert.equal(push.queueSize(), 0, "到上限后不再回队");
    assert.equal(sends, 8);

    // 再 flush 不会再去打 Telegram
    assert.equal(await push.flushBatch(true), 0);
    assert.equal(sends, 8, "超过上限后不能再重试");

    // 重启也不会把它捡回来
    push.resetPushQueueForTests();
    const { restored } = push.restorePending();
    assert.equal(restored, 0, "超限的条目不再恢复");
    assert.equal(push.pushPendingStats().givenUp, 1, "但仍留在库里供排查");
    assert.ok(warnings.some((line) => line.includes("放弃重试")), "放弃时要有日志");
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
    console.warn = originalWarn;
  }
});

test("发送成功后删行，不会重复投递", async () => {
  insertItem(31);
  push.enqueue([entry(31)]);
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
    assert.equal(sent, 1, "真的发出去了");
    assert.equal(sends, 1);
    assert.deepEqual(pendingRows(), [], "成功后待发行必须删掉");
    assert.equal(push.queueSize(), 0);

    // 再来一次 flush：队列空，不会再发
    assert.equal(await push.flushBatch(true), 0);
    assert.equal(sends, 1, "同一条不会重复投递");

    // 重启也不会复活
    push.resetPushQueueForTests();
    assert.equal(push.restorePending().restored, 0);
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  }
});
