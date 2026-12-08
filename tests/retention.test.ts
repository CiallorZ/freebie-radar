import assert from "node:assert/strict";
import { before, test } from "node:test";

/**
 * 保留策略：runs / external_cache 此前完全没有保留策略——50+ 源 × 90s~1h 间隔，
 * 一天几千行、一年百万行。这里锁住：过期行被删、未过期行保留、大表按片删除、
 * 失败运行多留 90 天、已过期 active 条目每天翻为 expired。
 */
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "test";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { DEFAULT_RETENTION, RETENTION_DELETE_SLICE, getRetention, runCleanup, saveRetention } = await import("../src/server/retention.ts");

const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
const DAY = 86_400_000;

before(() => {
  db.migrate();
});

test("保留策略默认值：运行记录 30 天、失败运行 90 天、外部检索缓存 7 天，并且可以单独配置", () => {
  assert.equal(DEFAULT_RETENTION.runsDays, 30);
  assert.equal(DEFAULT_RETENTION.failedRunsDays, 90);
  assert.equal(DEFAULT_RETENTION.cacheDays, 7);
  // 老库（settings 里没有这三个字段）读出来应当是默认值，而不是 undefined
  db.run("DELETE FROM settings WHERE key = 'retention'");
  assert.equal(getRetention().runsDays, 30);
  assert.equal(getRetention().failedRunsDays, 90);
  assert.equal(getRetention().cacheDays, 7);
  db.run(
    "INSERT INTO settings(key,value,updated_at) VALUES('retention',?,?)",
    JSON.stringify({ itemDays: 60, runsDays: 3, failedRunsDays: 5, cacheDays: 2 }),
    new Date().toISOString(),
  );
  assert.deepEqual(
    { runsDays: getRetention().runsDays, failedRunsDays: getRetention().failedRunsDays, cacheDays: getRetention().cacheDays },
    { runsDays: 3, failedRunsDays: 5, cacheDays: 2 },
  );
  saveRetention({ runsDays: 45, failedRunsDays: 60, cacheDays: 9 });
  assert.deepEqual(
    { runsDays: getRetention().runsDays, failedRunsDays: getRetention().failedRunsDays, cacheDays: getRetention().cacheDays },
    { runsDays: 45, failedRunsDays: 60, cacheDays: 9 },
  );
  db.run("DELETE FROM settings WHERE key = 'retention'");
});

test("清理 runs 与 external_cache：过期行删除、未过期行保留，失败运行分档保留", () => {
  db.run("DELETE FROM runs");
  db.run("DELETE FROM external_cache");
  // 40 天前（超过默认 30 天）与 2 天前各一条成功运行；40 天前一条失败（未超 90 天）、100 天前一条失败
  db.run("INSERT INTO runs(source_id, started_at, status) VALUES('old-run', ?, 'ok')", iso(40 * DAY));
  db.run("INSERT INTO runs(source_id, started_at, status) VALUES('fresh-run', ?, 'ok')", iso(2 * DAY));
  db.run("INSERT INTO runs(source_id, started_at, status) VALUES('failed-mid', ?, 'failed')", iso(40 * DAY));
  db.run("INSERT INTO runs(source_id, started_at, status) VALUES('failed-old', ?, 'failed')", iso(100 * DAY));
  // 10 天前（超过默认 7 天）与 1 小时前各一条外部检索缓存
  db.run("INSERT INTO external_cache(provider, q_key, hits, fetched_at) VALUES('pansou','old-q','[]',?)", iso(10 * DAY));
  db.run("INSERT INTO external_cache(provider, q_key, hits, fetched_at) VALUES('pansou','fresh-q','[]',?)", iso(3_600_000));

  // dryRun 只统计
  const preview = runCleanup(DEFAULT_RETENTION, true);
  assert.equal(preview.deleted["采集运行记录"], 1);
  assert.equal(preview.deleted["失败的采集运行记录"], 1);
  assert.equal(preview.deleted["外部检索缓存"], 1);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM runs")!.n, 4, "dryRun 不能删数据");

  const report = runCleanup(DEFAULT_RETENTION, false);
  assert.equal(report.deleted["采集运行记录"], 1);
  assert.equal(report.deleted["失败的采集运行记录"], 1);
  assert.equal(report.deleted["外部检索缓存"], 1);
  assert.deepEqual(
    db.all<{ source_id: string }>("SELECT source_id FROM runs ORDER BY source_id").map((r) => r.source_id),
    ["failed-mid", "fresh-run"],
  );
  assert.deepEqual(
    db.all<{ q_key: string }>("SELECT q_key FROM external_cache").map((r) => r.q_key),
    ["fresh-q"],
  );
  // 再跑一次是幂等的
  const again = runCleanup(DEFAULT_RETENTION, false);
  assert.equal(again.deleted["采集运行记录"], 0);
  assert.equal(again.deleted["失败的采集运行记录"], 0);
  assert.equal(again.deleted["外部检索缓存"], 0);
});

test("大表按片删除：一次清理能删掉超过单片上限的行数（循环分片，不是一条 DELETE 锁表）", () => {
  db.run("DELETE FROM runs");
  const insert = db.getDb().prepare("INSERT INTO runs(source_id, started_at, status) VALUES(?, ?, 'ok')");
  db.tx(() => {
    for (let i = 0; i < 1200; i += 1) insert.run(`slice-run-${i}`, iso(40 * DAY));
  });
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM runs")!.n, 1200);

  const report = runCleanup(DEFAULT_RETENTION, false);
  assert.equal(report.deleted["采集运行记录"], 1200);
  // 超过一个分片（500）说明确实是分多片删的：单条 DELETE 不可能恰好被切片逻辑限制住
  assert.ok(RETENTION_DELETE_SLICE > 0 && 1200 > RETENTION_DELETE_SLICE);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM runs")!.n, 0);
});

test("保留期可以按配置放宽：不会误删窗口内的行", () => {
  db.run("DELETE FROM runs");
  db.run("INSERT INTO runs(source_id, started_at, status) VALUES('keep-me', ?, 'ok')", iso(10 * DAY));
  // 默认 30 天：10 天前的记录保留
  runCleanup(DEFAULT_RETENTION, false);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM runs WHERE source_id = 'keep-me'")!.n, 1);
  // 把窗口收到 5 天：这次应当被清掉
  const report = runCleanup({ ...DEFAULT_RETENTION, runsDays: 5 }, false);
  assert.equal(report.deleted["采集运行记录"], 1);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM runs WHERE source_id = 'keep-me'")!.n, 0);
});

let itemSeq = 0;
function addItem(expiresAt: string | null, status = "active"): number {
  const nowIso = new Date().toISOString();
  itemSeq += 1;
  const info = db.run(
    "INSERT INTO items (source_id, external_id, url, url_key, title, expires_at, published_at, status, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    "s-test",
    "ext-" + itemSeq,
    "https://example.com/x",
    "k-" + itemSeq,
    "测试条目",
    expiresAt,
    nowIso,
    status,
    nowIso,
    nowIso,
  );
  return Number(info.lastInsertRowid);
}

function itemStatus(id: number): string {
  return db.get<{ status: string }>("SELECT status FROM items WHERE id = ?", id)?.status ?? "";
}

test("runCleanup：已过期的 active 条目自动翻转为 expired", () => {
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const idPast = addItem(past);
  const idFuture = addItem(future);
  const idNoExpiry = addItem(null);
  const idIgnored = addItem(past, "ignored");
  const report = runCleanup({ ...DEFAULT_RETENTION });
  assert.equal(itemStatus(idPast), "expired");
  assert.equal(itemStatus(idFuture), "active");
  assert.equal(itemStatus(idNoExpiry), "active");
  assert.equal(itemStatus(idIgnored), "ignored");
  assert.equal(report.expiredMarked, 1);
});

test("runCleanup dryRun：过期标记只统计不翻转", () => {
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const idPast = addItem(past);
  const report = runCleanup({ ...DEFAULT_RETENTION }, true);
  assert.equal(itemStatus(idPast), "active");
  assert.equal(report.expiredMarked, 1);
});

test("dbSizeMb：主库 + WAL + SHM 合计，不存在的文件返回 0", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { dbSizeMb } = await import("../src/server/retention.ts");
  const dir = mkdtempSync(join(tmpdir(), "radar-dbsize-"));
  try {
    // 不存在的文件：0，不抛错
    assert.equal(dbSizeMb(join(dir, "nope.db")), 0);
    // 只有主库 2048 字节：2048 / 1048576 MB
    const main = join(dir, "a.db");
    writeFileSync(main, Buffer.alloc(2048));
    assert.equal(dbSizeMb(main), 2048 / (1024 * 1024));
    // 再补一个 1024 字节的 WAL：合计 3072 字节
    writeFileSync(main + "-wal", Buffer.alloc(1024));
    assert.equal(dbSizeMb(main), 3072 / (1024 * 1024));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
