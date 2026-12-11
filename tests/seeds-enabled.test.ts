import assert from "node:assert/strict";
import { before, test } from "node:test";

/**
 * 种子里的 `enabled` 只在**新建行**时生效，之后由管理员说了算。
 *
 * 背景：生产上关掉过的源，如果种子里仍写 `enabled: true`，换库/重装后会重新长出来并开始采集，
 * 每台新机器都要手工再禁一遍。这里把「生产实况」写进种子，并锁住三条不变量。
 */
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { ensureSources, SEEDS } = await import("../src/server/collectors/index.ts");

const enabledOf = (id: string) => db.get<{ enabled: number }>("SELECT enabled FROM sources WHERE id = ?", id)?.enabled;

/** 生产侧已经关掉、2026-12-07 补进种子的那 16 个源（xhs-search 是例外，见种子注释）。 */
const SEED_DISABLED = [
  "bili-freebies",
  "cheapshark-free",
  "rss-chinanews-scroll",
  "rss-chinanews-world",
  "rss-freebieshark",
  "rss-freeflys",
  "rss-freestufftimes",
  "rss-heyitsfree",
  "rss-lowendtalk",
  "rss-ozbargain",
  "rss-reddit-apphookup",
  "rss-reddit-efreebies",
  "rss-reddit-freebies",
  "rss-reddit-freeebooks",
  "rss-reddit-freegames",
  "rss-reddit-freegamesonsteam",
];

before(() => {
  db.migrate();
});

test("新库初始化：种子里标了禁用（含这 17 个）的源建出来就是禁用状态", () => {
  ensureSources();
  for (const id of SEED_DISABLED) {
    assert.equal(enabledOf(id), 0, `${id} 新建时应为禁用`);
  }
  // 全量对拍：每一行都等于种子的默认值（种子缺省 = 启用）
  for (const seed of SEEDS) {
    assert.equal(enabledOf(seed.id), seed.enabled === false ? 0 : 1, `${seed.id} 的初始状态与种子不一致`);
  }
});

test("管理员手动启用某个种子禁用的源后，重新 seed 不会把它改回禁用", () => {
  const id = "bili-freebies";
  assert.equal(enabledOf(id), 0, "前置：初始是禁用");
  db.run("UPDATE sources SET enabled = 1 WHERE id = ?", id);
  ensureSources();
  assert.equal(enabledOf(id), 1, "种子不能覆盖管理员的启用");

  // 种子指纹变化那次同步也只动 kind / config / interval，不碰 enabled
  db.run("UPDATE source_seed_versions SET hash = 'stale-hash' WHERE source_id = ?", id);
  ensureSources();
  assert.equal(enabledOf(id), 1, "指纹变化同步也不能覆盖启停");
});

test("其它源不受影响：默认启用的仍是启用，禁用的仍是禁用", () => {
  assert.equal(enabledOf("linuxdo-welfare"), 1, "默认启用的源保持启用");
  assert.equal(enabledOf("v2ex-free"), 1, "默认启用的源保持启用");
  // 我方 fork 与上游不同：LINUX DO 资源荟萃在我方生产上是启用的（线上 590 条、interval 600），
  // 种子里保持启用；上游生产侧关掉了它，所以上游原断言是 0。
  assert.equal(enabledOf("linuxdo-resource"), 1, "我方种子里启用、生产也在跑的源保持启用");
});

test("采集调度只挑 enabled = 1 的源（禁用源不会被调度）", async () => {
  const { listDueSourceIds } = await import("../src/server/cron.ts");
  ensureSources();
  const due = listDueSourceIds();
  for (const id of SEED_DISABLED) {
    if (id === "bili-freebies") continue; // 上一条测试里被管理员启用过
    assert.equal(due.includes(id), false, `${id} 已禁用，不该出现在待采集列表里`);
  }
  assert.ok(due.includes("linuxdo-welfare"), "启用的源照常被调度");
  assert.ok(due.includes("bili-freebies"), "管理员手动启用的源照常被调度（种子不覆盖人为状态）");
});
