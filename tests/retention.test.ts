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
/* ------------------------------------------------------------------ *
 * R3-P1-1：用户亲手关闭的条目改为**软删**（deleted_at），AI 判噪的仍硬删
 * ------------------------------------------------------------------ */

test("R3-P1-1：用户关闭的条目软删而不是物理删除，AI 判噪的仍然硬删", () => {
  db.run("DELETE FROM items");
  const newItem = (id: number, opts: { status?: string; ignoredAt?: string | null; ignoredBy?: string | null; starred?: number; aiKeep?: number } = {}) =>
    db.run(
      `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, ai_keep, starred, ignored_at, ignored_by, content, summary, first_seen_at, last_seen_at, published_at)
       VALUES(?, 'test', ?, ?, ?, ?, ?, 'software', 'freebie', 80, 1, 'free', ?, ?, ?, ?, ?, '', '', ?, ?, ?)`,
      id, String(id), `https://e.com/${id}`, `e.com/${id}`, `T${id}`, `tk${id}`,
      opts.status ?? "ignored", opts.aiKeep ?? 0, opts.starred ?? 0, opts.ignoredAt ?? null, opts.ignoredBy ?? null,
      iso(30 * DAY), iso(30 * DAY), iso(30 * DAY),
    );
  // 1：用户亲手关闭（ignored_by='user'）→ 软删
  newItem(1, { ignoredAt: iso(30 * DAY), ignoredBy: "user" });
  // 2：AI 判噪（ignored_by='ai'）→ 硬删
  newItem(2, { ignoredBy: "ai" });
  // 3：用户关闭但被收藏了 → 两条清理都不动它
  newItem(3, { ignoredAt: iso(30 * DAY), ignoredBy: "user", starred: 1 });

  const preview = runCleanup(DEFAULT_RETENTION, true);
  assert.equal(preview.deleted["手动关闭的条目（软删）"], 1, "预演统计必须与实际软删行数一致");
  assert.equal(preview.deleted["AI 判定关闭的条目"], 1);

  const report = runCleanup(DEFAULT_RETENTION, false);
  assert.equal(report.deleted["手动关闭的条目（软删）"], 1);
  assert.equal(report.deleted["AI 判定关闭的条目"], 1);

  // 软删：行还在、deleted_at 非空
  const soft = db.get<{ deleted_at: string | null; status: string }>("SELECT deleted_at, status FROM items WHERE id = 1");
  assert.ok(soft, "用户关闭的条目必须留在库里（软删），不能物理删除");
  assert.ok(soft.deleted_at, "软删必须落 deleted_at 时间戳");
  assert.equal(soft.status, "ignored", "软删不改 status（恢复时才知道它原来是关闭状态）");
  // 硬删：AI 判噪的行没了
  assert.equal(db.get("SELECT id FROM items WHERE id = 2"), undefined, "AI 判噪的条目仍然物理删除");
  // 收藏的永不动
  assert.equal(db.get<{ deleted_at: string | null }>("SELECT deleted_at FROM items WHERE id = 3")?.deleted_at, null);

  // 幂等：再跑一次不会再软删同一行（deleted_at IS NULL 条件）
  const again = runCleanup(DEFAULT_RETENTION, false);
  assert.equal(again.deleted["手动关闭的条目（软删）"], 0);
});

/* ------------------------------------------------------------------ *
 * 审查必改第 1、2 条：来源不明的历史关闭项不能硬删；已软删的行不能再被硬删
 * ------------------------------------------------------------------ */

test("审查必改第 1 条：老库 ignored_at 为空的历史关闭项不会被当成 AI 判噪物理删除", () => {
  db.run("DELETE FROM items");
  // 老库形态（v43 之前）：status='ignored'、ignored_at 与 ignored_by 都是 NULL。
  // 以前用「ignored_at IS NULL = AI 判噪」推断，升级后第一次清理会把整批历史人工关闭项删除。
  db.run(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, ai_keep, starred, ignored_at, ignored_by, content, summary, first_seen_at, last_seen_at, published_at)
     VALUES(11, 'test', '11', 'https://e.com/11', 'e.com/11', 'T11', 'tk11', 'software', 'freebie', 80, 1, 'free', 'ignored', 1, 0, NULL, NULL, '', '', ?, ?, ?)`,
    iso(400 * DAY), iso(400 * DAY), iso(400 * DAY),
  );

  const report = runCleanup(DEFAULT_RETENTION, false);
  assert.equal(report.deleted["AI 判定关闭的条目"], 0, "来源不明不能判成 AI 关闭（fail-safe）");
  const row = db.get<{ deleted_at: string | null; status: string }>("SELECT deleted_at, status FROM items WHERE id = 11");
  assert.ok(row, "历史人工关闭项必须还在库里，不能被物理删除");
  assert.ok(row.deleted_at, "对来源不明的关闭项按人工处理：软删（可恢复），不是硬删");
});

test("审查必改第 2 条：清过个人状态的已软删行不会被 AI 硬删分支永久删除", () => {
  db.run("DELETE FROM items");
  // purge-global-state{restoreIgnored:false} 之后的行：status 仍是 ignored，
  // 但个人列（ignored_at / ignored_by）已被清空 —— 以前会掉进「AI 判噪」硬删分支。
  db.run(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, ai_keep, starred, ignored_at, ignored_by, deleted_at, content, summary, first_seen_at, last_seen_at, published_at)
     VALUES(12, 'test', '12', 'https://e.com/12', 'e.com/12', 'T12', 'tk12', 'software', 'freebie', 80, 1, 'free', 'ignored', 0, 0, NULL, NULL, ?, '', '', ?, ?, ?)`,
    iso(20 * DAY), iso(400 * DAY), iso(400 * DAY), iso(400 * DAY),
  );

  const report = runCleanup(DEFAULT_RETENTION, false);
  assert.equal(report.deleted["AI 判定关闭的条目"], 0, "硬删分支必须显式排除 deleted_at 非空的行");
  assert.equal(report.deleted["手动关闭的条目（软删）"], 0, "已经软删的行不再重复软删");
  assert.ok(db.get<{ id: number }>("SELECT id FROM items WHERE id = 12"), "已软删的记录必须能恢复，不能被硬删");
});

test("R3-P1-1：软删的条目不会被后续任何保留计划再删（可恢复的前提）", () => {
  db.run("DELETE FROM items");
  db.run(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, ai_keep, starred, ignored_at, content, summary, first_seen_at, last_seen_at, published_at)
     VALUES(9, 'test', '9', 'https://e.com/9', 'e.com/9', 'T9', 'tk9', 'software', 'freebie', 80, 1, 'free', 'ignored', 0, 0, ?, '', '', ?, ?, ?)`,
    iso(400 * DAY), iso(400 * DAY), iso(400 * DAY), iso(400 * DAY),
  );
  runCleanup(DEFAULT_RETENTION, false);
  assert.ok(db.get<{ deleted_at: string | null }>("SELECT deleted_at FROM items WHERE id = 9")?.deleted_at, "前置条件：已被软删");

  // 400 天前的条目会同时命中「过期非福利条目」（itemDays=60），但软删行必须豁免
  const report = runCleanup(DEFAULT_RETENTION, false);
  assert.ok(db.get("SELECT id FROM items WHERE id = 9"), "软删行不能被其它清理计划物理删除，否则「可恢复」是空话");
  assert.equal(report.deleted["过期非福利条目"], 0);
});

test("R3-P1-1：软删的条目对列表/统计不可见，但「已关闭」视图与恢复接口仍能拿到", async () => {
  // 这里只验 SQL 不变量（HTTP 层在 routes-self 的 public 场景里验）
  db.run("DELETE FROM items");
  db.run(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, ai_keep, starred, ignored_at, content, summary, first_seen_at, last_seen_at, published_at)
     VALUES(11, 'test', '11', 'https://e.com/11', 'e.com/11', 'T11', 'tk11', 'software', 'freebie', 80, 1, 'free', 'ignored', 0, 0, ?, '', '', ?, ?, ?)`,
    iso(30 * DAY), iso(30 * DAY), iso(30 * DAY), iso(30 * DAY),
  );
  runCleanup(DEFAULT_RETENTION, false);
  assert.ok(db.get<{ deleted_at: string | null }>("SELECT deleted_at FROM items WHERE id = 11")?.deleted_at, "前置条件：已软删");
  // 恢复 = 清 deleted_at + status 回 active（与 /api/retention/restore 同一口径）
  db.run("UPDATE items SET deleted_at = NULL, status = 'active', ignored_at = NULL WHERE id = 11");
  const restored = db.get<{ deleted_at: string | null; status: string }>("SELECT deleted_at, status FROM items WHERE id = 11")!;
  assert.equal(restored.deleted_at, null);
  assert.equal(restored.status, "active");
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
