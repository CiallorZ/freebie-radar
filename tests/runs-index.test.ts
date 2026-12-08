import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * runs 的清理条件是 `started_at < ?`（retention.ts 的 deleteSliced，按 rowid 每 500 行一片）。
 * 已有的 idx_runs_source 是 (source_id, started_at DESC)：首列不是 started_at，这个条件用不上它。
 *
 * 这里锁的是「老库也要拿到索引」：migrate() 只执行 `current <= v < MIGRATIONS.length` 的那几段
 * （见 db.ts），老库的 PRAGMA user_version 已经是 37，v1 的建表脚本不会再跑——索引只补进 v1 的话
 * 现网永远得不到它。所以第二个用例模拟老库：整库迁到最新 → 删掉索引、把 user_version 回拨到 37
 * （有索引之前的那一版）→ 重跑 migrate()，索引必须回来。
 */
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");

/** 有索引之前的那一版 schema（v38 才加 idx_runs_started）。 */
const VERSION_BEFORE_RUNS_INDEX = 37;

const runsIndexes = (): string[] =>
  db.all<{ name: string }>("PRAGMA index_list('runs')").map((row) => row.name);

test("新建库迁移后 runs(started_at) 有单列索引", () => {
  db.migrate();
  assert.ok(
    runsIndexes().includes("idx_runs_started"),
    "runs 上缺少 idx_runs_started，现有索引：" + runsIndexes().join(","),
  );
  // 复合索引首列是 source_id，`WHERE started_at < ?` 用不上它；两个都要在
  assert.ok(runsIndexes().includes("idx_runs_source"), "既有复合索引不能被顺手删掉");
});

test("老库重跑迁移（user_version 回拨到加索引之前）也会补上该索引", () => {
  db.migrate();
  // 模拟只迁到 v37 的老库：表结构齐全，但没有 v38 才加的索引
  db.run("DROP INDEX IF EXISTS idx_runs_started");
  db.run(`PRAGMA user_version = ${VERSION_BEFORE_RUNS_INDEX}`);
  assert.ok(!runsIndexes().includes("idx_runs_started"), "前置条件：老库里本来没有这个索引");

  db.migrate();

  assert.ok(
    runsIndexes().includes("idx_runs_started"),
    "老库重跑迁移后必须补上 idx_runs_started（索引只写在 v1 的话这里会失败）",
  );
  assert.ok(
    Number(db.get<{ user_version: number }>("PRAGMA user_version")!.user_version) > VERSION_BEFORE_RUNS_INDEX,
    "迁移必须推进 user_version",
  );
});
