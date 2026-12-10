import assert from "node:assert/strict";
import { after, test } from "node:test";

/**
 * 迁移安全（审查报告 P0-1 / P0-2 / 第二轮 P0-新-1 / P1-新-1 / P1-新-4）。
 *
 * P0-1：旧实现 catch 到 "duplicate column name" 就 continue —— 本迁移剩余的语句全部跳过，
 *       但 PRAGMA user_version 照常推进，于是「只做了一半的迁移」被永久固化成「已完成」。
 *       修法后：函数迁移整段一个事务（版本号与迁移体同生共死）；字符串迁移撞 duplicate column
 *       只允许按顺序跳过已应用的 ADD COLUMN、把剩下的补完；其它错误一律抛出且不推进版本号。
 * P0-2：本分支旧编号（v41=items.liked、v42=时间戳）会让 user_version 已经是 42/43、
 *       users 却是没有 password_hash 的旧表 —— 上游 v41 的 users 重建被编号占用，永久跳过。
 *       修法后：v44/v45 修复迁移在检测到缺结构时重放修复；migrate() 结束做结构自检，缺列抛错。
 * P0-新-1：v44 修复体只覆盖 users，items 缺列时自检抛错但 user_version 已经推到 44 →
 *       下次启动循环一次都不进 → 永久 crash loop。修法：v44 覆盖 REQUIRED_COLUMNS 全部 6 项，
 *       并追加 v45 救「已经被卡在 uv=44」的存量库。
 * P1-新-1：362d12c 的 v41 产出 13 列 users（含 password_hash）但没有 CHECK (id > 0)，
 *       只按「缺列」判定的老 v44 直接 return，CHECK 永远不落地。修法：判据改成
 *       「缺列 **或** DDL 里没有 CHECK (id > 0)」。
 * P1-新-4：splitSqlStatements 的 CREATE TRIGGER 分支零覆盖（变异体关掉它整套测试仍全绿）。
 *       修法：直接断言切分结果，并用 applySqlMigration 跑「ADD COLUMN + 触发器」的半完成重放。
 *
 * 大部分用例从「关掉连接 → 重新 migrate 一个全新的 :memory: 库」开始，互不影响。
 * 需要「真的重启一次」的用例（crash loop / 停在 uv=44 的存量库）改用工作区内临时文件库：
 * 进程内 closeDb() 再重连 :memory: 是**新库**，模拟不了同一个库的第二次启动。
 */

import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { config } = await import("../src/server/config.ts");

/** 关键列：与 db.ts 的 REQUIRED_COLUMNS 对齐（自检清单本身就是这些）。 */
const REQUIRED: [string, string][] = [
  ["users", "password_hash"],
  ["users", "password_updated_at"],
  ["user_item_states", "liked"],
  ["items", "liked"],
  ["items", "liked_at"],
  ["items", "starred_at"],
  ["items", "ignored_at"],
  ["items", "deleted_at"],
];

const columnsOf = (table: string): string[] =>
  db.all<{ name: string }>(`PRAGMA table_info("${table}")`).map((column) => column.name);
const userVersion = (): number => db.get<{ user_version: number }>("PRAGMA user_version")!.user_version;
const usersDdl = (): string =>
  (db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'")?.sql ?? "");
const indexExists = (name: string): boolean =>
  Boolean(db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?", name));
const foreignKeyProblems = (): unknown[] => db.all("PRAGMA foreign_key_check");

/** 断开连接再重开：DATABASE_PATH=:memory: 每次重连都是全新空库。 */
const freshDb = (): number => {
  db.closeDb();
  return db.migrate();
};

/* ------------------------------------------------------------------ *
 * 临时文件库：需要「同一个库重启两次」的用例用
 * ------------------------------------------------------------------ */

/**
 * 工作区内的临时目录（不放系统临时目录：测试产物不落 C 盘）。
 * 每个文件用 pid 隔离，跑完 after() 整个删掉。
 */
const scratchDir = join(process.cwd(), "tests", `.tmp-migration-${process.pid}`);
mkdirSync(scratchDir, { recursive: true });

/**
 * config 是 `as const`，但 databasePath 在运行时是可写的普通属性：getDb() 每次开库都重新读
 * config.databasePath，所以改它就能真的把连接切到另一个文件。测试里只做「切过去再切回来」，
 * 每个用例结束都会复原成 :memory:。
 */
const mutableConfig = config as unknown as { databasePath: string };

/**
 * 把连接切到临时文件库并返回「重启」函数。
 *
 * config.databasePath 是 getDb() 每次开库时读的，所以切过去之后 closeDb() + 下一次访问
 * 就是真的重新打开同一个文件 —— 这正是 crash loop 用例要复现的形态（:memory: 做不到）。
 * 返回的 close() 会切回 :memory: 并删掉临时目录。
 */
const useFileDb = (name: string): { path: string; close: () => void } => {
  const path = join(scratchDir, `${name}.db`);
  mutableConfig.databasePath = path;
  db.closeDb();
  return {
    path,
    close: () => {
      db.closeDb();
      mutableConfig.databasePath = ":memory:";
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          rmSync(`${path}${suffix}`, { force: true });
        } catch {
          /* 文件可能不存在 */
        }
      }
    },
  };
};

after(() => {
  db.closeDb();
  mutableConfig.databasePath = ":memory:";
  rmSync(scratchDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * (b) 迁到最新后关键列齐全
 * ------------------------------------------------------------------ */

test("迁移到最新：users / items 的关键列齐全，外键无悬空", () => {
  const version = freshDb();
  assert.ok(version >= 44, `迁移版本应至少到 v44（v44/v45 是结构修复迁移），实际 ${version}`);
  assert.equal(version, db.MIGRATION_VERSION, "全新建库必须停在迁移链最新一版");
  assert.equal(userVersion(), version, "PRAGMA user_version 必须真的推进到返回值");
  for (const [table, column] of REQUIRED) {
    assert.ok(columnsOf(table).includes(column), `迁移后 ${table}.${column} 必须存在`);
  }
  assert.deepEqual(foreignKeyProblems(), [], "迁移后不应有悬空外键");
});

/* ------------------------------------------------------------------ *
 * (c) 重复 migrate 幂等
 * ------------------------------------------------------------------ */

test("重复 migrate 幂等：版本号、列、外键检查都不变", () => {
  const before = db.migrate();
  const usersBefore = columnsOf("users");
  const itemsBefore = columnsOf("items");
  assert.equal(db.migrate(), before, "第二次 migrate 必须返回同一版本号");
  assert.deepEqual(columnsOf("users"), usersBefore);
  assert.deepEqual(columnsOf("items"), itemsBefore);
  assert.deepEqual(foreignKeyProblems(), []);
});

/* ------------------------------------------------------------------ *
 * (a) 半完成迁移能被补完，而不是永久缺列
 * ------------------------------------------------------------------ */

test("半完成的 v3（首条 ALTER 已落库、版本号仍为 2）重跑会补完剩余语句", () => {
  freshDb();
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, first_seen_at, last_seen_at)
     VALUES ('migration-safety', 'half-v3', 'https://example.com/half-v3', 'example.com/half-v3', '半完成 v3', ?, ?)`,
    now,
    now,
  );

  // 模拟「旧实现的 autocommit 逐条执行 + 第一条已落库 + 撞 duplicate column 后跳过剩余语句」：
  // content 留着（第一条已做），codes / pushed_at / idx_items_codes 缺，版本号还停在 v3 之前。
  db.run("DROP INDEX IF EXISTS idx_items_codes");
  db.run("ALTER TABLE items DROP COLUMN codes");
  db.run("ALTER TABLE items DROP COLUMN pushed_at");
  db.run("PRAGMA user_version = 2");
  assert.ok(!columnsOf("items").includes("codes"), "前置条件：codes 缺失");
  assert.ok(!columnsOf("items").includes("pushed_at"), "前置条件：pushed_at 缺失");
  assert.ok(!indexExists("idx_items_codes"), "前置条件：索引缺失");

  db.migrate();

  const columns = columnsOf("items");
  assert.ok(columns.includes("content"), "已经落库的那一条不能被误删");
  assert.ok(columns.includes("codes"), "codes 必须补回来（旧实现会永久缺列）");
  assert.ok(columns.includes("pushed_at"), "pushed_at 必须补回来（旧实现会永久缺列）");
  assert.ok(indexExists("idx_items_codes"), "idx_items_codes 必须补回来");
  assert.equal(
    db.get<{ codes: string }>("SELECT codes FROM items WHERE external_id = 'half-v3'")!.codes,
    "[]",
    "补回来的列要走默认值，既有行不能是 NULL",
  );
  assert.equal(userVersion(), db.migrate(), "补完后版本号应停在最新");
});

test("半完成的 v19（数据回填与索引被跳过）重跑会被补完", () => {
  freshDb();
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, ai, first_seen_at, last_seen_at)
     VALUES ('migration-safety', 'half-v19', 'https://example.com/half-v19', 'example.com/half-v19', '半完成 v19', '{"keep":true}', ?, ?)`,
    now,
    now,
  );
  // v19 的第一条 ALTER 已落库（列在），但后面的 UPDATE 回填和 CREATE INDEX 被跳过。
  db.run("DROP INDEX IF EXISTS idx_items_ai_reviewed");
  db.run("UPDATE items SET ai_reviewed_at = NULL");
  db.run("PRAGMA user_version = 18");

  db.migrate();

  assert.ok(indexExists("idx_items_ai_reviewed"), "v19 的索引必须补回来");
  assert.equal(
    db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE ai_reviewed_at IS NOT NULL")!.n,
    1,
    "v19 的数据回填必须真的执行（旧实现整段跳过）",
  );
});

/* ------------------------------------------------------------------ *
 * (d) 伪 v43 库：版本号已推进，users 却没有 password_hash
 * ------------------------------------------------------------------ */

test("伪 v43 库（user_version=43 但 users 无 password_hash）跑 migrate 后被修好", () => {
  freshDb();
  const now = new Date().toISOString();
  db.run(
    "INSERT INTO users (linuxdo_id, username, rss_token, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)",
    900_001,
    "legacy-oauth",
    "legacy-rss-1",
    now,
    now,
  );
  const userId = db.get<{ id: number }>("SELECT id FROM users WHERE linuxdo_id = 900001")!.id;
  db.run("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ('legacy-session', ?, ?, ?)", userId, now, now);

  // 退化成 v41 之前（= 本分支旧编号 v41/v42 时代）的 users 表：没有 password_hash、linuxdo_id NOT NULL。
  db.getDb().exec("PRAGMA foreign_keys = OFF");
  db.getDb().exec(`
    CREATE TABLE users_legacy (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      linuxdo_id     INTEGER NOT NULL UNIQUE,
      username       TEXT NOT NULL,
      name           TEXT,
      avatar_url     TEXT,
      trust_level    INTEGER NOT NULL DEFAULT 0,
      disabled       INTEGER NOT NULL DEFAULT 0,
      rss_token      TEXT NOT NULL UNIQUE,
      invited_by_id  INTEGER,
      created_at     TEXT NOT NULL,
      last_login_at  TEXT NOT NULL
    );
    INSERT INTO users_legacy (id, linuxdo_id, username, name, avatar_url, trust_level, disabled, rss_token, invited_by_id, created_at, last_login_at)
      SELECT id, linuxdo_id, username, name, avatar_url, trust_level, disabled, rss_token, invited_by_id, created_at, last_login_at FROM users;
    DROP TABLE users;
    ALTER TABLE users_legacy RENAME TO users;
  `);
  db.getDb().exec("PRAGMA foreign_keys = ON");
  db.run("PRAGMA user_version = 43");
  assert.ok(!columnsOf("users").includes("password_hash"), "前置条件：伪 v43 库的 users 没有 password_hash");

  const version = db.migrate();

  assert.ok(version >= 44);
  assert.equal(version, db.MIGRATION_VERSION, "修复后必须停在迁移链最新一版");
  const columns = columnsOf("users");
  assert.ok(columns.includes("password_hash"), "v44 修复迁移必须补回 password_hash");
  assert.ok(columns.includes("password_updated_at"), "v44 修复迁移必须补回 password_updated_at");
  assert.equal(
    db.get<{ id: number }>("SELECT id FROM users WHERE linuxdo_id = 900001")?.id,
    userId,
    "重建必须保留主键（外键只认 id）",
  );
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions")!.n, 1, "会话不能因为重建被级联删掉");
  assert.deepEqual(foreignKeyProblems(), [], "重建后不能有悬空外键");
  assert.ok(indexExists("idx_users_local_username"), "本地账号唯一索引必须建出来");
  assert.ok(indexExists("idx_users_password_username"), "密码登录用户名唯一索引必须建出来");

  // 最直接的验收：本地账号（linuxdo_id IS NULL）现在能建了，密码登录列可写。
  const created = db.run(
    "INSERT INTO users (linuxdo_id, username, rss_token, created_at, last_login_at) VALUES (NULL, ?, ?, ?, ?)",
    "local-after-repair",
    "local-rss-1",
    now,
    now,
  );
  assert.ok(Number(created.lastInsertRowid) > 0, "修复后必须能插入本地账号（linuxdo_id 可空）");
  db.run("UPDATE users SET password_hash = 'scrypt$test' WHERE id = ?", Number(created.lastInsertRowid));
  assert.equal(
    db.get<{ password_hash: string }>("SELECT password_hash FROM users WHERE username = 'local-after-repair'")!.password_hash,
    "scrypt$test",
  );

  // 幂等：再跑一次不重建、不报错、版本号不变。
  const usersAfter = columnsOf("users");
  const countAfter = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users")!.n;
  assert.equal(db.migrate(), version);
  assert.deepEqual(columnsOf("users"), usersAfter);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users")!.n, countAfter);
});

/* ------------------------------------------------------------------ *
 * 结构自检：缺列必须抛错，而不是静默返回一个「看起来正常」的版本号
 * ------------------------------------------------------------------ */

test("结构自检：最新版库缺列时抛错；按提示回退版本号后 v44 能自愈", () => {
  freshDb();
  assert.ok(columnsOf("items").includes("ignored_at"));
  db.run("ALTER TABLE items DROP COLUMN ignored_at");

  let missingError: Error | null = null;
  try {
    db.migrate();
  } catch (err) {
    missingError = err as Error;
  }
  assert.ok(missingError, "缺列必须抛错：静默返回版本号会让 /api/items 在运行时 500（审查报告 P0-2）");
  assert.match(missingError!.message, /结构不完整|ignored_at/);
  // 文案必须是**真能执行**的指引（审查第二轮 P0-新-1：旧文案「备份后重试」什么都不会改变）。
  const message = missingError!.message;
  assert.match(message, /PRAGMA user_version/, "错误文案要给出可执行的自查方式（PRAGMA user_version）");
  assert.match(message, /回退到 42|重启/, "错误文案要给出可执行的自救方式（重启 / 回退版本号）");

  // 抛错信息给了运维出口：把版本号退回加列的那一版之前，v43 会重放并补回列。
  db.run("PRAGMA user_version = 42");
  db.migrate();
  assert.ok(columnsOf("items").includes("ignored_at"), "回退版本号重跑后必须自愈");
});

/* ------------------------------------------------------------------ *
 * 双进程/重放：另一个进程已经迁完，本进程仍从旧版本号开始跑
 * ------------------------------------------------------------------ */

test("结构已是最新但 user_version 被回拨到 0：整链重放不报错、数据不丢", () => {
  freshDb();
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, first_seen_at, last_seen_at)
     VALUES ('migration-safety', 'replay-kept', 'https://example.com/replay-kept', 'example.com/replay-kept', '重放不能删数据', ?, ?)`,
    now,
    now,
  );
  db.run("PRAGMA user_version = 0");

  // 这是「另一个进程已经做完、本进程还从旧快照开始」的最坏形态：
  // 历史实现会在这里撞 duplicate column 然后吞掉，把余下语句全部跳过。
  assert.equal(db.migrate(), db.MIGRATION_VERSION, "整链重放必须跑完到最新版本");
  assert.equal(
    db.get<{ title: string }>("SELECT title FROM items WHERE external_id = 'replay-kept'")!.title,
    "重放不能删数据",
  );
  for (const [table, column] of REQUIRED) {
    assert.ok(columnsOf(table).includes(column), `重放后 ${table}.${column} 必须存在`);
  }
  assert.deepEqual(foreignKeyProblems(), []);
});

/* ------------------------------------------------------------------ *
 * (e) duplicate-column 不再被静默吞掉；失败不推进版本号
 * ------------------------------------------------------------------ */

test("字符串迁移的硬错误会抛出，且 user_version 不前进（不再把失败当成已完成）", () => {
  freshDb();
  // v3 的第一条语句 ALTER TABLE sources …：把 sources 删掉让它必然失败。
  db.run("PRAGMA foreign_keys = OFF");
  db.run("DROP TABLE sources");
  db.run("PRAGMA user_version = 2");

  assert.throws(() => db.migrate(), /no such table: sources/, "非 duplicate-column 的错误必须抛出");
  assert.equal(userVersion(), 2, "失败的迁移绝不能推进 user_version（旧实现会推进并永久跳过）");
});

test("函数迁移失败时整段回滚：版本号与迁移体同生共死", () => {
  freshDb();
  // v40 是函数迁移（给 user_item_states 加 liked 列 + 建索引）；删表让它失败。
  db.run("DROP TABLE user_item_states");
  db.run("PRAGMA user_version = 39");

  assert.throws(() => db.migrate(), /user_item_states/, "函数迁移失败必须抛出");
  assert.equal(userVersion(), 39, "函数迁移失败时版本号必须回滚到迁移前");
  assert.equal(
    db.get<{ foreign_keys: number }>("PRAGMA foreign_keys")!.foreign_keys,
    1,
    "失败的迁移不能把 foreign_keys 留在 OFF（否则后续写入会绕过外键检查）",
  );
});
/* ================================================================== *
 * P0-新-1：uv 已到 44 却缺列 → 不能是永久 crash loop
 * ================================================================== */

test("P0-新-1：uv=43 且 items 缺 starred_at/ignored_at 的库，重启两次都正常且列补齐", () => {
  const scratch = useFileDb("p0-new-1");
  try {
    // 第一次启动建好最新结构，然后人为退化成「半完成 v43」：uv 回到 43、items 缺两列。
    db.migrate();
    db.run("ALTER TABLE items DROP COLUMN starred_at");
    db.run("ALTER TABLE items DROP COLUMN ignored_at");
    db.run("PRAGMA user_version = 43");
    assert.ok(!columnsOf("items").includes("starred_at"), "前置条件：items.starred_at 缺失");
    assert.ok(!columnsOf("items").includes("ignored_at"), "前置条件：items.ignored_at 缺失");

    // 重启 #1：必须不抛错、列补齐、版本号到最新。
    db.closeDb();
    const firstBoot = db.migrate();
    assert.equal(firstBoot, db.MIGRATION_VERSION, "half-v43 库必须在第一次启动就补齐并停在最新版本");
    assert.equal(userVersion(), db.MIGRATION_VERSION);
    for (const [table, column] of REQUIRED) {
      assert.ok(columnsOf(table).includes(column), `half-v43 自愈后 ${table}.${column} 必须存在`);
    }

    // 重启 #2：真正重新打开同一个文件，必须仍然正常（旧实现是同一个错抛第二次 → crash loop）。
    db.closeDb();
    assert.equal(db.migrate(), db.MIGRATION_VERSION, "第二次启动必须仍然正常（不能是 crash loop）");
    for (const [table, column] of REQUIRED) {
      assert.ok(columnsOf(table).includes(column), `第二次启动后 ${table}.${column} 必须仍然存在`);
    }
    assert.deepEqual(foreignKeyProblems(), []);
  } finally {
    scratch.close();
  }
});

test("P0-新-1：已经被卡在 uv=44 的库（v44 跑过但缺列）靠 v45 自愈，无需手工回退版本号", () => {
  const scratch = useFileDb("p0-new-1-stuck");
  try {
    // 复现「上一版修复体留下的卡死态」：uv 已经是 44，items 缺三列。
    // 这正是审查实测 boot#1/boot#2/boot#3 抛同一个错的形态。
    db.migrate();
    db.run("ALTER TABLE items DROP COLUMN starred_at");
    db.run("ALTER TABLE items DROP COLUMN ignored_at");
    db.run("ALTER TABLE items DROP COLUMN liked_at");
    db.run("PRAGMA user_version = 44");
    assert.equal(userVersion(), 44, "前置条件：user_version 已经是 44（循环一次都不会进）");
    assert.ok(!columnsOf("items").includes("starred_at"), "前置条件：items.starred_at 缺失");

    db.closeDb();
    // 不允许手工回退版本号——启动本身必须能修好它。
    assert.equal(db.migrate(), db.MIGRATION_VERSION, "卡在 uv=44 的库必须靠新迁移自愈");
    for (const [table, column] of REQUIRED) {
      assert.ok(columnsOf(table).includes(column), `自愈后 ${table}.${column} 必须存在`);
    }

    db.closeDb();
    assert.equal(db.migrate(), db.MIGRATION_VERSION, "自愈后再次启动必须正常");
  } finally {
    scratch.close();
  }
});

/* ================================================================== *
 * R3-P3-2：自检清单扩到 v40 的 user_item_states.liked —— 且必须是「能自愈」的扩法
 * ================================================================== */

test("R3-P3-2：uv=44 且 user_item_states 缺 liked 的库，启动两次都能自愈（列在清单里就必须能补）", () => {
  const scratch = useFileDb("r3-p3-2-uis-liked");
  try {
    db.migrate();
    db.run("DROP INDEX IF EXISTS idx_uis_user_liked");
    db.run("ALTER TABLE user_item_states DROP COLUMN liked");
    db.run("PRAGMA user_version = 44");
    assert.ok(!columnsOf("user_item_states").includes("liked"), "前置条件：user_item_states.liked 缺失");
    assert.equal(userVersion(), 44, "前置条件：uv 已经是 44（v40 的循环一次都不会进）");

    db.closeDb();
    assert.equal(db.migrate(), db.MIGRATION_VERSION, "列进了 REQUIRED_COLUMNS 就必须能靠前向迁移补齐，否则是永久 crash loop");
    assert.ok(columnsOf("user_item_states").includes("liked"), "自愈后 user_item_states.liked 必须存在");
    assert.ok(indexExists("idx_uis_user_liked"), "自愈后索引也要补回来（否则按 liked 过滤退化成全表扫）");

    db.closeDb();
    assert.equal(db.migrate(), db.MIGRATION_VERSION, "第二次启动必须仍然正常");
    assert.deepEqual(foreignKeyProblems(), []);
  } finally {
    scratch.close();
  }
});

/* ================================================================== *
 * R3-P1-1：v46 的 items.deleted_at 同样要在「卡在旧版本号」的库上自愈
 * ================================================================== */

test("R3-P1-1：uv=45 且 items 缺 deleted_at 的库，启动两次都能自愈（软删列进自检清单就得能补）", () => {
  const scratch = useFileDb("r3-p1-1-deleted-at");
  try {
    db.migrate();
    // 把一个「已经是 v47+」的库降级成 uv=45 且缺 deleted_at 的形态。
    // v48 的部分索引全部建立在 deleted_at 上，列被 DROP 时 SQLite 会连带报错
    // （error in index … after drop column），所以要先拆索引 —— 真正的 uv=45 库本来就没有这些索引。
    db.run("DROP INDEX IF EXISTS idx_items_deleted");
    db.run("DROP INDEX IF EXISTS idx_items_active_time");
    db.run("DROP INDEX IF EXISTS idx_items_active_score");
    db.run("DROP INDEX IF EXISTS idx_items_active_category");
    db.run("DROP INDEX IF EXISTS idx_items_active_group_time");
    db.run("DROP INDEX IF EXISTS idx_items_live_id");
    db.run("DROP INDEX IF EXISTS idx_items_title_bucket");
    db.run("ALTER TABLE items DROP COLUMN deleted_at");
    db.run("PRAGMA user_version = 45");
    assert.ok(!columnsOf("items").includes("deleted_at"), "前置条件：items.deleted_at 缺失");

    db.closeDb();
    assert.equal(db.migrate(), db.MIGRATION_VERSION, "结构修复迁移必须把 deleted_at 补回来");
    assert.ok(columnsOf("items").includes("deleted_at"), "自愈后 items.deleted_at 必须存在");
    assert.ok(indexExists("idx_items_deleted"), "自愈后软删索引也要补回来");

    db.closeDb();
    assert.equal(db.migrate(), db.MIGRATION_VERSION, "第二次启动必须仍然正常");
  } finally {
    scratch.close();
  }
});

/* ================================================================== *
 * P1-新-1：13 列 users（有 password_hash、没有 CHECK）也要让 CHECK 落地
 * ================================================================== */

/** 把 users 替换成 362d12c 的 v41 产物形态：13 列、**没有** CHECK (id > 0)。 */
const degradeUsersToV41Shape = (): void => {
  const conn = db.getDb();
  conn.exec("PRAGMA foreign_keys = OFF");
  conn.exec("CREATE TABLE users_v41_shape AS SELECT * FROM users");
  conn.exec("DROP TABLE users");
  conn.exec(`CREATE TABLE users (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    linuxdo_id          INTEGER UNIQUE,
    username            TEXT NOT NULL,
    name                TEXT,
    avatar_url          TEXT,
    trust_level         INTEGER NOT NULL DEFAULT 0,
    disabled            INTEGER NOT NULL DEFAULT 0,
    rss_token           TEXT NOT NULL UNIQUE,
    invited_by_id       INTEGER,
    created_at          TEXT NOT NULL,
    last_login_at       TEXT NOT NULL,
    password_hash       TEXT,
    password_updated_at TEXT
  )`);
  conn.exec(`INSERT INTO users (id, linuxdo_id, username, name, avatar_url, trust_level, disabled, rss_token, invited_by_id, created_at, last_login_at, password_hash, password_updated_at)
    SELECT id, linuxdo_id, username, name, avatar_url, trust_level, disabled, rss_token, invited_by_id, created_at, last_login_at, password_hash, password_updated_at FROM users_v41_shape`);
  conn.exec("DROP TABLE users_v41_shape");
  conn.exec("PRAGMA foreign_keys = ON");
};

/** 13 列 users（362d12c 的 v41 产物）没有 CHECK 时，两种起始版本号都必须让 CHECK 落地。 */
const assertThirteenColumnUsersGetsCheck = (name: string, startVersion: number): void => {
  const scratch = useFileDb(name);
  try {
    db.migrate();
    const now = new Date().toISOString();
    db.run(
      "INSERT INTO users (linuxdo_id, username, rss_token, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)",
      700_001,
      "keep-password",
      "keep-password-rss",
      now,
      now,
    );
    db.run("UPDATE users SET password_hash = ?, password_updated_at = ? WHERE linuxdo_id = 700001", "scrypt$keep-me", now);
    const userId = db.get<{ id: number }>("SELECT id FROM users WHERE linuxdo_id = 700001")!.id;

    degradeUsersToV41Shape();
    db.run(`PRAGMA user_version = ${startVersion}`);
    // 前置条件必须真的成立：13 列、有 password_hash、没有 CHECK。否则下面的断言毫无意义。
    assert.equal(columnsOf("users").length, 13, "前置条件：362d12c 的 v41 产物是 13 列 users");
    assert.ok(columnsOf("users").includes("password_hash"), "前置条件：13 列老库已经有 password_hash");
    assert.match(usersDdl(), /password_hash/);
    assert.doesNotMatch(usersDdl(), /CHECK\s*\(\s*id\s*>\s*0\s*\)/i, "前置条件：13 列老库没有 CHECK(id>0)");
    for (const [table, column] of REQUIRED) {
      assert.ok(columnsOf(table).includes(column), `前置条件：${table}.${column} 本来就在`);
    }

    db.migrate();

    assert.match(usersDdl(), /CHECK\s*\(\s*id\s*>\s*0\s*\)/i, "13 列老库也必须让 CHECK(id>0) 落地");
    assert.throws(
      () =>
        db.run(
          "INSERT INTO users (id, linuxdo_id, username, rss_token, created_at, last_login_at) VALUES (0, NULL, 'sentinel-0', 'sentinel-0-rss', ?, ?)",
          now,
          now,
        ),
      /CHECK constraint failed/i,
      "personalize.ts 的哨兵 userId=0 必须物理上不可达（审查 P2-d）",
    );
    // 重建不能顺手把密码清空：13 列老库的 password_hash 必须原样保留。
    assert.equal(
      db.get<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = ?", userId)?.password_hash,
      "scrypt$keep-me",
      "只缺 CHECK 的重建必须保留已有 password_hash（否则等于一次静默的密码重置）",
    );
    assert.equal(db.get<{ id: number }>("SELECT id FROM users WHERE linuxdo_id = 700001")?.id, userId, "主键不能重排");
    assert.deepEqual(foreignKeyProblems(), []);

    // 第二次启动仍然正常（修复是幂等的，不能每次启动都重建一遍表）。
    db.closeDb();
    assert.equal(db.migrate(), db.MIGRATION_VERSION, "修复后再次启动必须正常");
    assert.match(usersDdl(), /CHECK\s*\(\s*id\s*>\s*0\s*\)/i, "CHECK 必须持续存在");
  } finally {
    scratch.close();
  }
};

test("P1-新-1：13 列 users 没有 CHECK(id>0)、uv=43 时，migrate 后 CHECK 落地、INSERT id=0 被拒", () => {
  assertThirteenColumnUsersGetsCheck("p1-new-1-v43", 43);
});

test("P1-新-1：13 列 users 没有 CHECK(id>0)、uv 已是 44 时（本仓库 dev DB 形态）也要补上 CHECK", () => {
  // 审查实测 data/radar.db 就是「uv=44、13 列、无 CHECK」：循环一次都不进，
  // 所以必须由 v45 接管，而不是指望 v44 被重跑。
  assertThirteenColumnUsersGetsCheck("p1-new-1-v44", 44);
});

test("v44/v45 重建 users：只有 password_updated_at 的半补形态也能重建，且不丢已有列", () => {
  const scratch = useFileDb("pw-half");
  try {
    db.migrate();
    const now = new Date().toISOString();
    db.run(
      "INSERT INTO users (linuxdo_id, username, rss_token, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)",
      800_001,
      "half-password",
      "half-password-rss",
      now,
      now,
    );
    // 半补形态：password_updated_at 在、password_hash 缺（迁移跑到一半的状态）。
    // 先建 13 列 users 并让唯一索引依赖 password_hash 之外，才能 ALTER DROP 掉它。
    db.run("DROP INDEX IF EXISTS idx_users_password_username");
    db.getDb().exec("ALTER TABLE users DROP COLUMN password_hash");
    // 半补形态里 password_updated_at 必须**有值**，否则「重建时把它一起丢成 NULL」测不出来。
    db.run("UPDATE users SET password_updated_at = ? WHERE linuxdo_id = 800001", "2026-01-02T03:04:05.000Z");
    db.run("PRAGMA user_version = 43");
    assert.ok(!columnsOf("users").includes("password_hash"), "前置条件：password_hash 缺失");
    assert.ok(columnsOf("users").includes("password_updated_at"), "前置条件：password_updated_at 在（半补形态）");

    db.migrate();

    const columns = columnsOf("users");
    assert.ok(columns.includes("password_hash"), "半补形态也必须重建出 password_hash");
    assert.match(usersDdl(), /CHECK\s*\(\s*id\s*>\s*0\s*\)/i);
    assert.equal(
      db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE linuxdo_id = 800001")!.n,
      1,
      "重建必须保留既有用户行（SELECT 列的插值不能在老表缺列时炸掉）",
    );
    // 老表**有**的密码列必须原样搬过去：两列各自判断，不能用「有没有 password_hash」一个布尔代替。
    assert.equal(
      db.get<{ password_updated_at: string }>("SELECT password_updated_at FROM users WHERE linuxdo_id = 800001")?.password_updated_at,
      "2026-01-02T03:04:05.000Z",
      "老表已有的 password_updated_at 必须保留（共用布尔会把它丢成 NULL）",
    );
    assert.deepEqual(foreignKeyProblems(), []);
  } finally {
    scratch.close();
  }
});

/* ================================================================== *
 * P1-新-4：splitSqlStatements 的 CREATE TRIGGER 分支 + 半完成重放
 * ================================================================== */

test("P1-新-4：含 3 个触发器的脚本按触发器边界切分，触发体内分号不切", () => {
  const sql = `
  CREATE TABLE IF NOT EXISTS p14_items (id INTEGER PRIMARY KEY, category TEXT, kind TEXT);
  CREATE TABLE IF NOT EXISTS p14_overrides (item_id INTEGER PRIMARY KEY, category TEXT, kind TEXT);
  CREATE TRIGGER IF NOT EXISTS p14_t1 AFTER UPDATE OF category ON p14_items
  WHEN EXISTS (SELECT 1 FROM p14_overrides o WHERE o.item_id = NEW.id)
  BEGIN
    UPDATE p14_items SET category = COALESCE((SELECT category FROM p14_overrides WHERE item_id = NEW.id), category) WHERE id = NEW.id;
  END;
  CREATE TRIGGER IF NOT EXISTS p14_t2 AFTER INSERT ON p14_overrides
  BEGIN
    UPDATE p14_items SET category = COALESCE(NEW.category, category) WHERE id = NEW.item_id;
  END;
  CREATE TRIGGER IF NOT EXISTS p14_t3 AFTER UPDATE ON p14_overrides
  BEGIN
    UPDATE p14_items SET kind = COALESCE(NEW.kind, kind) WHERE id = NEW.item_id;
  END;
  `;
  const statements = db.splitSqlStatements(sql);
  assert.equal(statements.length, 5, `应为 2 条建表 + 3 个触发器共 5 段，实际 ${statements.length}：${JSON.stringify(statements)}`);

  const triggers = statements.filter((statement) => /^CREATE\s+(TEMP\s+)?TRIGGER\b/i.test(statement));
  assert.equal(triggers.length, 3, "三个触发器必须各自成为一段（M7 变异：关掉触发器分支就会切碎）");
  for (const trigger of triggers) {
    assert.match(trigger, /^CREATE\s+TRIGGER\s+IF\s+NOT\s+EXISTS\s+p14_t[123]\b/i);
    assert.ok(trigger.endsWith("END"), `触发器段必须以 END 收尾，实际结尾：${trigger.slice(-40)}`);
    assert.equal(
      (trigger.match(/END/g) ?? []).length,
      1,
      `触发器段内只能有触发体自己的 END（切碎的话会只剩半句）：${trigger}`,
    );
  }

  // 最强验收：切出来的每一段都能被 SQLite 独立执行（不只是字符串长得像）。
  // 触发器体里的分号若被切碎，这里会直接抛 "incomplete input" / syntax error。
  const conn = db.getDb();
  try {
    for (const statement of statements) conn.exec(statement);
    assert.equal(
      db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'p14_t%'")!.n,
      3,
      "三个触发器必须都被建出来",
    );
  } finally {
    for (const name of ["p14_t1", "p14_t2", "p14_t3"]) conn.exec(`DROP TRIGGER IF EXISTS ${name}`);
    conn.exec("DROP TABLE IF EXISTS p14_overrides");
    conn.exec("DROP TABLE IF EXISTS p14_items");
  }
});

test("P1-新-4：ADD COLUMN + 触发器的迁移在「半完成」状态重放时补齐且不丢触发器", () => {
  // 直接覆盖 applySqlMigration 的修复路径（生产里走 migrate()，但这条路径只有「整段撞
  // duplicate column」才会进，v1..v39 里没有这样的迁移 —— 所以在这里构造一个）。
  const conn = db.getDb();
  conn.exec("CREATE TABLE IF NOT EXISTS p14_replay (id INTEGER PRIMARY KEY, note TEXT)");
  conn.exec("CREATE TABLE IF NOT EXISTS p14_audit (id INTEGER PRIMARY KEY, msg TEXT)");
  conn.exec("INSERT INTO p14_replay (id, note) VALUES (1, 'keep')");

  const sql = `
  ALTER TABLE p14_replay ADD COLUMN extra TEXT;
  UPDATE p14_replay SET extra = 'backfilled';
  CREATE TRIGGER IF NOT EXISTS p14_replay_trigger AFTER INSERT ON p14_replay
  BEGIN
    INSERT INTO p14_audit (msg) VALUES (NEW.note);
  END;
  `;

  // 半完成状态：ALTER 已经落库（旧实现 autocommit 逐条执行留下的形态），版本号/后续语句没做。
  conn.exec("ALTER TABLE p14_replay ADD COLUMN extra TEXT");
  assert.ok(
    (conn.prepare('PRAGMA table_info("p14_replay")').all() as { name: string }[]).some((c) => c.name === "extra"),
    "前置条件：extra 已存在（重放时必须跳过这条 ADD COLUMN）",
  );

  // 整段会因为第一条 ALTER 撞 duplicate column 而失败 → 进入逐条重放分支。
  db.applySqlMigration(conn, sql);

  assert.equal(
    db.get<{ extra: string }>("SELECT extra FROM p14_replay WHERE id = 1")!.extra,
    "backfilled",
    "重放必须补上 ALTER 之后的数据回填（旧实现会整段跳过）",
  );
  assert.equal(
    db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name = 'p14_replay_trigger'")!.n,
    1,
    "重放必须建出触发器（M7 变异：触发器被切碎时会抛错或漏建）",
  );

  // 触发器真的生效（不只是名字在）：插入一行应写出一条审计。
  conn.exec("INSERT INTO p14_replay (id, note) VALUES (2, 'triggered')");
  assert.equal(
    db.get<{ msg: string }>("SELECT msg FROM p14_audit WHERE msg = 'triggered'")?.msg,
    "triggered",
    "重放建出的触发器必须可执行",
  );
});

/* ================================================================== *
 * S1：migrate() 在事务里调用时给显式断言，而不是裸 SQLite 报错
 * ================================================================== */

test("S1：在事务内调用 migrate() 抛出明确的前置条件错误，不是裸的 SQLite 报错", () => {
  freshDb();
  db.run("DELETE FROM settings WHERE key LIKE 's1-%'");

  let caught: Error | null = null;
  try {
    db.tx(() => {
      db.run("INSERT INTO settings (key, value, updated_at) VALUES ('s1-inside-tx', '1', ?)", new Date().toISOString());
      try {
        db.migrate();
      } catch (err) {
        caught = err as Error;
        // 外层自己吞掉这个错继续提交：用来验证断言发生在做任何改动之前，外层事务完好无损。
      }
    });
  } catch (err) {
    caught = err as Error;
  }

  assert.ok(caught, "事务里调用 migrate() 必须抛错");
  assert.match(caught!.message, /migrate\(\) 不能在已有事务中调用/, "必须是 migrate() 自己的显式断言（审查 S1）");
  assert.doesNotMatch(caught!.message, /cannot start a transaction within a transaction/, "不能退化成裸 SQLite 错误");
  // 断言发生在写任何东西之前：外层事务里的写入仍然可提交，库没被迁移半途改坏。
  assert.equal(
    db.get<{ n: number }>("SELECT COUNT(*) AS n FROM settings WHERE key = 's1-inside-tx'")!.n,
    1,
    "migrate() 的断言必须发生在做任何改动之前（外层事务不受影响）",
  );
  assert.equal(userVersion(), db.MIGRATION_VERSION, "事务外的版本号不应被这次调用改变");
});

/* ================================================================== *
 * P1-新-3：busy_timeout 必须在 journal_mode=WAL 之前
 * ================================================================== */

test("P1-新-3：双进程首启不再撞 database is locked（busy_timeout 先于 WAL 设置）", async () => {
  // 两个独立连接同时切一个全新库的 WAL：顺序反了后到者会立刻抛 "database is locked"。
  // 这里不开子进程（测试里 spawn 会 EPERM），改用同进程两条并发连接 + 真实文件库复现同一竞态。
  const { DatabaseSync } = await import("node:sqlite");
  const path = join(scratchDir, `busy-${Date.now()}.db`);
  const openers = [0, 1].map(() => {
    const conn = new DatabaseSync(path);
    return () => {
      try {
        conn.exec("PRAGMA busy_timeout = 20000;");
        conn.exec("PRAGMA journal_mode = WAL;");
      } finally {
        conn.close();
      }
    };
  });
  // 顺序执行两次同样能验证「超时已生效」：第二次切 WAL 不会抛错。
  for (const open of openers) assert.doesNotThrow(open, "busy_timeout 生效后切 WAL 不能抛 database is locked");
  rmSync(path, { force: true });
  for (const suffix of ["-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });

  // 真正的回归防线在源码顺序上：getDb() 必须先设 busy_timeout 再切 WAL，否则上面这条
  // 单连接用例测不出来（单进程顺序执行本来就不冲突）。用源码顺序钉住它。
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../src/server/db.ts", import.meta.url), "utf8");
  // 迁移期的长超时必须还在（值本身由 db.BOOT_BUSY_TIMEOUT_MS 定义，见下面的断言）
  const busyAt = source.indexOf("PRAGMA busy_timeout = ${BOOT_BUSY_TIMEOUT_MS}");
  const walAt = source.indexOf('PRAGMA journal_mode = WAL');
  assert.ok(busyAt > 0 && walAt > 0, "getDb() 必须同时设置 busy_timeout 与 journal_mode");
  assert.ok(busyAt < walAt, "PRAGMA busy_timeout 必须先于 PRAGMA journal_mode = WAL（审查 P1-新-3）");
  assert.equal(db.BOOT_BUSY_TIMEOUT_MS, 20_000, "迁移期超时保持 20 秒（双进程首启要能等）");
});

/* ================================================================== *
 * 审查必改第 3 条：v44 / v45 的结构修复必须与 user_version 同生共死
 * ================================================================== */

/**
 * 注入「建索引失败」并断言结构一起回滚。
 *
 * 形态：同一个库同时满足
 *   - users 是 362d12c 的 13 列无 CHECK 形态 → needsUsersRebuild() 为真，修复体会重放 users 重建；
 *   - items 缺 ignored_by → 修复体会先补这一列（ALTER 已执行，属于「半边结构」）；
 *   - 有一张**同名的表**占住 idx_items_deleted → 修复体最后那句 CREATE INDEX 必然失败。
 * 旧实现（结构修复在 autocommit 下逐条执行、版本号在它返回后才推进）会留下
 * 「users 已重建 + ignored_by 已补 + user_version 停在原处」的半迁移，而且序号已经用过，
 * 下次启动循环一次都不进 —— 半成品被永久固化。
 */
const assertStructureRepairIsAtomic = (name: string, startVersion: number): void => {
  const scratch = useFileDb(name);
  try {
    db.migrate();
    degradeUsersToV41Shape();
    db.run("DROP INDEX IF EXISTS idx_items_deleted");
    db.run("ALTER TABLE items DROP COLUMN ignored_by");
    // 注入点：SQLite 建索引时撞上同名表会报 "there is already a table named …"，
    // 与「生产上某个旧索引/表名占了位置」这类真实故障同形。
    db.run("CREATE TABLE idx_items_deleted (x INTEGER)");
    db.run(`PRAGMA user_version = ${startVersion}`);
    assert.doesNotMatch(usersDdl(), /CHECK\s*\(\s*id\s*>\s*0\s*\)/i, "前置条件：users 需要重建（没有 CHECK）");
    assert.ok(!columnsOf("items").includes("ignored_by"), "前置条件：items.ignored_by 缺失，修复体会去补它");

    assert.throws(() => db.migrate(), /idx_items_deleted/, "注入的建索引失败必须真的让迁移抛错");

    // 三条断言分别对应「版本号」「items 补列」「users 重建」：它们必须一起还在原处。
    assert.equal(userVersion(), startVersion, "迁移失败时 user_version 不能前进（否则半迁移被固化成已完成）");
    assert.ok(!columnsOf("items").includes("ignored_by"), "items 的补列必须随事务一起回滚");
    assert.doesNotMatch(usersDdl(), /CHECK\s*\(\s*id\s*>\s*0\s*\)/i, "users 重建必须随事务一起回滚，不能留下半成品");

    // 对照：解除注入后同一段迁移能整体成功 —— 证明上面失败的是注入点，不是迁移本身坏了。
    db.run("DROP TABLE idx_items_deleted");
    db.closeDb();
    assert.equal(db.migrate(), db.MIGRATION_VERSION, "解除注入后必须能跑完");
    assert.ok(columnsOf("items").includes("ignored_by"), "正常路径仍然要把列补上");
    assert.ok(indexExists("idx_items_deleted"), "正常路径仍然要建出软删索引");
    assert.match(usersDdl(), /CHECK\s*\(\s*id\s*>\s*0\s*\)/i, "正常路径仍然要让 users 的 CHECK 落地");
  } finally {
    scratch.close();
  }
};

test("审查必改第 3 条：v44 结构修复失败时，users 重建/补列/user_version 一起回滚", () => {
  assertStructureRepairIsAtomic("atomic-v44", 43);
});

test("审查必改第 3 条：v45 结构修复失败时，users 重建/补列/user_version 一起回滚", () => {
  // 停在 44 的存量库走的是 v45 那一跳，同一份修复体、同一套事务语义。
  assertStructureRepairIsAtomic("atomic-v45", 44);
});
