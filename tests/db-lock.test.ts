import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

/**
 * 锁等待的边界：读不该等，写最多等「常态超时」。
 *
 * 事故里「45~90 秒随机卡死、CPU 0.4%、进程 S 态、零 socket」这组特征，只有「SQLite busy handler
 * 在睡」能同时对上 —— 但实测表明它**不可能**发生在 `GET /api/items` 上：
 *   - 24 条 GET 路径逐条量 `total_changes()` / `PRAGMA data_version`，全是 0（读路径无写）；
 *   - WAL 模式下另起进程持写锁，读请求 4ms 返回；切到回滚日志模式（delete）后同样的读要等 4 秒。
 * 真正的放大器在这里：node:sqlite 是**同步** API，busy 等待期间整个事件循环停摆
 * （实测 3 秒等待期间 50ms 定时器 0 次 tick、CPU 0ms），所以「谁在等锁」就等于「全站停摆」。
 *
 * 本文件钉两条不变量：
 *   1. 读请求在 WAL 下永远不等锁（哪怕别人正持着写锁）；
 *   2. 写请求的等待有上界，且上界是「常态 busy_timeout」，不是迁移期的 20 秒。
 */

const dir = mkdtempSync(join(tmpdir(), "radar-lock-"));
process.env.DATABASE_PATH = join(dir, "lock.db");
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";
// 常态超时用默认值（2 秒）；下面断言等待上界时按它推导
delete process.env.DB_BUSY_TIMEOUT_MS;

const db = await import("../src/server/db.ts");

test("迁移期 20 秒，跑完迁移切到常态（默认 2 秒）", () => {
  db.migrate();
  const after = db.storageMode();
  assert.equal(after.journalMode, "wal", "本地文件库必须能用 WAL");
  assert.equal(after.busyTimeoutMs, 2000, "migrate() 之后必须切到常态超时，否则一次锁等待会挂 20 秒");
  assert.equal(db.BOOT_BUSY_TIMEOUT_MS, 20_000);
  // DB_BUSY_TIMEOUT_MS 可覆盖（采集/CLI 部署可以把批处理进程放宽）
  process.env.DB_BUSY_TIMEOUT_MS = "1234";
  assert.equal(db.applySteadyBusyTimeout(), 1234);
  delete process.env.DB_BUSY_TIMEOUT_MS;
  assert.equal(db.applySteadyBusyTimeout(), 2000);
});

test("WAL + 别人持着写锁：读请求完全不等（4ms 量级）", () => {
  const holder = new DatabaseSync(process.env.DATABASE_PATH!);
  holder.exec("PRAGMA busy_timeout = 1000;");
  holder.exec("BEGIN IMMEDIATE");
  holder.exec("INSERT INTO settings(key, value, updated_at) VALUES('lock-probe','1','x') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  try {
    // 写锁确实被占着：本连接拿 BEGIN IMMEDIATE 应该立刻失败
    assert.throws(() => {
      const probe = new DatabaseSync(process.env.DATABASE_PATH!);
      probe.exec("PRAGMA busy_timeout = 50;");
      try { probe.exec("BEGIN IMMEDIATE"); } finally { probe.close(); }
    }, /database is locked|locked/i, "前置条件：另一个连接必须真的持着写锁");

    db.applySteadyBusyTimeout();
    const started = performance.now();
    const rows = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE status = 'active' AND deleted_at IS NULL");
    const elapsed = performance.now() - started;
    assert.ok(Array.isArray(rows));
    assert.ok(elapsed < 500, `WAL 下读被写锁挡了 ${elapsed.toFixed(0)}ms —— 说明根本没在用 WAL`);
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
});

test("写请求的等待有上界：被别的连接长期持锁时，按常态超时失败而不是等 20 秒", () => {
  db.applySteadyBusyTimeout();
  const holder = new DatabaseSync(process.env.DATABASE_PATH!);
  // 把锁持有时间设得比常态超时更长（4 秒 > 2 秒），让本连接一定超时
  holder.exec("PRAGMA busy_timeout = 1000;");
  holder.exec("BEGIN IMMEDIATE");
  holder.exec("INSERT INTO settings(key, value, updated_at) VALUES('lock-probe-2','1','x') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  const started = performance.now();
  let message = "";
  try {
    try {
      db.run("INSERT INTO settings(key, value, updated_at) VALUES('lock-probe-3','1',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", new Date().toISOString());
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    const elapsed = performance.now() - started;
    assert.match(message, /locked|busy/i, `写请求应当以 database is locked 快速失败，实际：${message || "成功（不该成功）"}`);
    assert.ok(elapsed < 3500, `写请求等了 ${elapsed.toFixed(0)}ms；常态超时是 2000ms，说明它还在用 20 秒的迁移期值`);
    assert.ok(elapsed >= 1500, `写请求只等了 ${elapsed.toFixed(0)}ms，busy_timeout 好像没生效`);
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
});

test("DB_BUSY_TIMEOUT_MS 真的决定等待上界（批处理进程可以按需放宽/收紧）", () => {
  process.env.DB_BUSY_TIMEOUT_MS = "800";
  assert.equal(db.applySteadyBusyTimeout(), 800);
  assert.equal(db.storageMode().busyTimeoutMs, 800, "PRAGMA busy_timeout 必须真的变成配置值");

  const holder = new DatabaseSync(process.env.DATABASE_PATH!);
  holder.exec("BEGIN IMMEDIATE");
  holder.exec("INSERT INTO settings(key, value, updated_at) VALUES('lock-probe-4','1','x') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  const started = performance.now();
  let failed = false;
  try {
    db.run("INSERT INTO settings(key, value, updated_at) VALUES('lock-probe-5','1',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", new Date().toISOString());
  } catch {
    failed = true;
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
    delete process.env.DB_BUSY_TIMEOUT_MS;
    db.applySteadyBusyTimeout();
  }
  const elapsed = performance.now() - started;
  assert.equal(failed, true, "锁一直被占着，写应当超时失败");
  assert.ok(elapsed < 2000, `配了 800ms 却等了 ${elapsed.toFixed(0)}ms`);
  assert.ok(elapsed >= 500, `配了 800ms 却只等了 ${elapsed.toFixed(0)}ms，busy handler 好像没生效`);
});

test.after(() => {
  db.closeDb();
  rmSync(dir, { recursive: true, force: true });
});
