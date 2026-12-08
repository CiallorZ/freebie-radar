import assert from "node:assert/strict";
import { afterEach, before, test } from "node:test";

/**
 * 推送失败分类：永久失败（4xx）不计 attempts、不再重试，可重试（网络 / 5xx / 429）才累计。
 *
 * 旧行为：所有失败一律 attempts + 1，8 轮后放弃，只留一条 warn；`pushPendingStats().givenUp`
 * 没有任何接口暴露，面板 `queued` 只数 attempts < 8，于是「配置性错误（400 正文超限 / 403 bot
 * 被踢）→ 整批静默消失」看起来一切正常。
 * 新行为：4xx 直接标永久失败（attempts 不动、保 last_error），并在 stats 里单独暴露。
 *
 * 顺便锁住「第几段失败只影响那一段」：段 → 条目的映射必须让已成功段落的条目不再回队。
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

const entry = (id: number, reasonLen = 8) => ({
  id,
  sourceId: "rss-nodeseek",
  item: {
    id,
    title: `失败分类测试条目 ${id}`,
    url: `https://example.com/fail/${id}`,
    score: 90,
    codes: [] as string[],
    expiresAt: null,
    publishedAt: stamp,
    price: null,
    isFree: true,
    aiKeep: true,
    aiReason: "免费".repeat(reasonLen),
    kind: "freebie" as const,
    category: "software",
    obtain: "free",
    summary: "摘要",
    canonicalId: null,
  },
  reason: "高分 90",
});

/**
 * 造一条 active 条目。`aiReasonChars` 用来把 block 撑长：flush 会用**库里**的 ai 列重新渲染，
 * 所以长理由必须写进 items.ai，队列 payload 里的不算。
 */
const insertItem = (id: number, aiReasonChars = 0) =>
  db.run(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, ai_keep, status, summary, codes, published_at, first_seen_at, last_seen_at, expires_at, ai)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, 'software', 'freebie', 90, 1, 'free', 1, 'active', '摘要', '[]', ?, ?, ?, NULL, ?)`,
    id,
    `fail-${id}`,
    `https://example.com/fail/${id}`,
    `example.com/fail/${id}`,
    `失败分类测试条目 ${id}`,
    `fail-title-${id}`,
    stamp,
    stamp,
    stamp,
    aiReasonChars ? JSON.stringify({ keep: true, reason: "免费".repeat(aiReasonChars) }) : null,
  );

const pendingRow = (id: number) =>
  db.get<{ attempts: number; last_error: string | null }>("SELECT attempts, last_error FROM push_pending WHERE item_id = ?", id);

const permanentMarkers = () => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM push_permanent_failures")!.n;

/** Telegram 风格的 HTTP 错误响应；带上 `ok:false` 与真实文案。 */
const telegramResponse = (status: number, description: string) =>
  new Response(JSON.stringify({ ok: false, description }), { status, headers: { "content-type": "application/json" } });

const settings = (patch: Record<string, unknown> = {}) =>
  push.savePushSettings({
    ...push.DEFAULT_SETTINGS,
    enabled: true,
    quietEnabled: false,
    dedupeByTitle: false,
    batchIntervalMin: 30,
    maxPerBatch: 20,
    maxPerHour: 100,
    ...patch,
  });

const originalFetch = globalThis.fetch;
const originalError = console.error;
const originalWarn = console.warn;
const originalLog = console.log;

function muteConsole() {
  console.error = () => undefined;
  console.log = () => undefined;
  console.warn = () => undefined;
}
function restoreConsole() {
  console.error = originalError;
  console.log = originalLog;
  console.warn = originalWarn;
}

before(() => {
  db.migrate();
  push.resetPushQueueForTests();
  settings();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  restoreConsole();
  push.resetPushQueueForTests();
  db.run("DELETE FROM push_pending");
  db.run("DELETE FROM push_pending_claims");
  db.run("DELETE FROM push_permanent_failures");
  db.run("DELETE FROM items");
  db.run("DELETE FROM push_log");
});

test("HTTP 400（正文超限）不计 attempts，直接标永久失败，且只发一次", async () => {
  settings();
  insertItem(11);
  push.enqueue([entry(11)]);

  let sends = 0;
  globalThis.fetch = (async () => {
    sends += 1;
    return telegramResponse(400, "Bad Request: message is too long");
  }) as typeof fetch;
  muteConsole();

  const sent = await push.flushBatch(true);
  assert.equal(sent, 0, "失败时返回 0");
  assert.equal(sends, 1);

  const row = pendingRow(11)!;
  assert.equal(row.attempts, 0, "4xx 是配置性问题，重试不会变好，所以 attempts 不能加");
  assert.match(String(row.last_error), /message is too long/, "last_error 要留着供排查");
  assert.equal(permanentMarkers(), 1, "落一条永久失败标记");

  const stats = push.pushPendingStats();
  assert.equal(stats.pending, 0, "永久失败不能再算进「攒批队列」");
  assert.equal(stats.permanentlyFailed, 1);
  assert.equal(stats.givenUp, 0);

  // 就算再 flush 十次也不会再去打 Telegram
  for (let i = 0; i < 3; i += 1) assert.equal(await push.flushBatch(true), 0);
  assert.equal(sends, 1, "永久失败不再重试");

  // 重启也不会被捡回来
  push.resetPushQueueForTests();
  assert.equal(push.restorePending().restored, 0, "永久失败不进内存队列");
});

test("403（bot 被踢）同样按永久失败处理", async () => {
  settings();
  insertItem(12);
  push.enqueue([entry(12)]);
  globalThis.fetch = (async () => telegramResponse(403, "Forbidden: bot was kicked from the supergroup chat")) as typeof fetch;
  muteConsole();

  assert.equal(await push.flushBatch(true), 0);
  assert.equal(pendingRow(12)!.attempts, 0);
  assert.equal(push.pushPendingStats().permanentlyFailed, 1);
  assert.equal(push.pushPendingStats().givenUp, 0);
});

test("网络错误可重试：累计 attempts，不标永久失败", async () => {
  settings();
  insertItem(21);
  push.enqueue([entry(21)]);
  globalThis.fetch = (async () => {
    throw new Error("telegram down");
  }) as typeof fetch;
  muteConsole();

  assert.equal(await push.flushBatch(true), 0);
  assert.equal(pendingRow(21)!.attempts, 1, "网络错误必须计 attempts（还能重试）");
  assert.equal(permanentMarkers(), 0, "网络错误不是永久失败");
  assert.equal(push.pushPendingStats().pending, 1, "仍在队列里等下一轮");
});

test("5xx 与 429 都算可重试", async () => {
  settings();
  insertItem(22);
  push.enqueue([entry(22)]);
  globalThis.fetch = (async () => telegramResponse(502, "Bad Gateway")) as typeof fetch;
  muteConsole();
  assert.equal(await push.flushBatch(true), 0);
  assert.equal(pendingRow(22)!.attempts, 1, "5xx 可重试");

  globalThis.fetch = (async () => telegramResponse(429, "Too Many Requests: retry after 5")) as typeof fetch;
  assert.equal(await push.flushBatch(true), 0);
  assert.equal(pendingRow(22)!.attempts, 2, "429 限流也可重试");
  assert.equal(permanentMarkers(), 0);
});

test("pushStats 暴露 givenUp 与 permanentlyFailed，queued 不再包含它们", async () => {
  settings();
  insertItem(31);
  push.enqueue([entry(31)]);

  // 31 单独跑到重试上限（MAX_SEND_ATTEMPTS = 8）；32 单独吃一次 HTTP 400。
  // 分两轮是因为同一批会合成一段发出去，混在一起就分不清是谁的错。
  globalThis.fetch = (async () => {
    throw new Error("telegram down");
  }) as typeof fetch;
  muteConsole();
  for (let i = 0; i < 8; i += 1) assert.equal(await push.flushBatch(true), 0);
  assert.equal(pendingRow(31)!.attempts, 8, "可重试类错误累计到上限");

  insertItem(32);
  push.enqueue([entry(32)]);
  globalThis.fetch = (async () => telegramResponse(400, "Bad Request: message is too long")) as typeof fetch;
  assert.equal(await push.flushBatch(true), 0, "32 只发一次就永久失败");

  const stats = push.pushStats();
  assert.equal(stats.givenUp, 1, "重试超限的必须暴露出来");
  assert.equal(stats.permanentlyFailed, 1, "永久失败也必须暴露出来");
  assert.equal(stats.queued, 0, "这两类都不能算进「攒批队列」");
});

test("多段发送：只有失败那段的条目回队，已成功段的条目绝不重发", async () => {
  // 每条 block 塞长 AI 理由，20 条一定超过 4000 字符，必然切成多段
  settings({ maxPerBatch: 20, maxPerHour: 100 });
  const ids = Array.from({ length: 20 }, (_, i) => i + 101);
  for (const id of ids) insertItem(id, 150);
  push.enqueue(ids.map((id) => entry(id, 120)));

  const bodies: string[] = [];
  let calls = 0;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls += 1;
    const body = String(init?.body ?? "");
    bodies.push(body);
    // 第一段成功，之后每段都 400：只有第一段的条目该被写成 sent
    if (calls > 1) return telegramResponse(400, "Bad Request: message is too long");
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  muteConsole();

  const sent = await push.flushBatch(true);
  assert.ok(calls > 1, "满批必须切成多段发送");
  assert.ok(sent > 0 && sent < 20, "第一段成功、其余失败，成功条数介于 0 与 20 之间");

  const pushed = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE pushed_at IS NOT NULL")!.n;
  assert.equal(pushed, sent, "只有成功那段的条目写了 pushed_at");

  // 成功段的条目：待发行删掉、没有永久失败标记
  const remaining = db.all<{ item_id: number }>("SELECT item_id FROM push_pending ORDER BY item_id").map((r) => r.item_id);
  assert.equal(remaining.length, 20 - sent, "失败段的条目留在队列，成功段的不留");
  for (const id of ids) {
    const isPushed = db.get<{ pushed_at: string | null }>("SELECT pushed_at FROM items WHERE id = ?", id)!.pushed_at !== null;
    assert.equal(isPushed, !remaining.includes(id), `条目 ${id} 要么已推要么还在队列，不能两边都在/都不在`);
  }
  assert.equal(permanentMarkers(), 20 - sent, "失败段的条目都被标成永久失败（4xx）");
  assert.equal(push.pushPendingStats().permanentlyFailed, 20 - sent);
  assert.equal(push.pushPendingStats().pending, 0, "这 20 条全部收敛，队列里不再有能发的");

  // 再来一轮：全部已收敛（成功的已删、失败的已永久标记），不能再打 Telegram，
  // 尤其不能把第一段已经发出去的条目再发一遍。
  const before = calls;
  const sentBodies = bodies.length;
  await push.flushBatch(true);
  assert.equal(calls, before, "全部收敛后不会再打 Telegram");
  assert.equal(bodies.length, sentBodies, "没有产生新的发送请求");
});
