import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Hono } from "hono";

/**
 * R3：重拼历史周报必须用**存档**的区间与热词。
 *
 * 两个旧问题：
 * 1. 区间按响应时刻反推：周报 key 的 `2026-11-03~11-09` 前一段是周**初**，
 *    拿它当周末去 `end - 6 天`，11/03–11/09 就被显示成 10/28–11/03。
 * 2. 重拼正文时调 `formatWeekly` 会走实时热词，历史周报里出现的是「访问时刻」的词。
 */
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "public";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { registerApi } = await import("../src/server/routes.ts");
const { ensureSources } = await import("../src/server/collectors/index.ts");

const app = new Hono();
const stamp = new Date().toISOString();
const WEEK = "2026-11-03~11-09";
const HIDDEN_TITLE = "网盘资源：绝密课程合集";
const VISIBLE_TITLE = "免费领取软件授权";
const ARCHIVE_HOT_WORD = "存档期热词甲";

const seed = (id: number, category: string, title: string) =>
  db.run(
    `INSERT INTO items(id,source_id,external_id,url,url_key,title,title_key,category,kind,score,is_free,obtain,ai_keep,status,summary,first_seen_at,last_seen_at,published_at)
     VALUES(?, 'test', ?, ?, ?, ?, ?, ?, 'freebie', 90, 1, 'free', 1, 'active', '摘要', ?, ?, ?)`,
    id,
    `weekly-${id}`,
    `https://example.com/weekly/${id}`,
    `example.com/weekly/${id}`,
    title,
    `weekly-title-${id}`,
    category,
    stamp,
    stamp,
    stamp,
  );

test("游客重拼周报正文：区间取存档（11/03~11/09），热词取存档，不掺实时数据", async () => {
  db.migrate();
  ensureSources();
  registerApi(app);

  seed(901, "pan", HIDDEN_TITLE);
  seed(902, "software", VISIBLE_TITLE);
  // 存档之后才出现的条目：既不在这期日报的 item_ids 里，也不该影响正文
  seed(903, "software", "存档之后才有的福利·实时热词乙");
  db.run(
    "INSERT INTO digests(date, item_ids, payload, created_at, kind) VALUES(?,?,?,?,'weekly')",
    WEEK,
    JSON.stringify([901, 902]),
    JSON.stringify({
      text: "🛰 资源雷达 · 本周精选（10/28 ~ 11/03）\n\n🔥 本周热词：" + ARCHIVE_HOT_WORD + " · 实时热词乙\n\n" + HIDDEN_TITLE,
      count: 2,
      range: WEEK,
      hotWords: [ARCHIVE_HOT_WORD, "存档期热词乙"],
    }),
    stamp,
  );

  const body = (await (await app.request(`/api/digests/${encodeURIComponent(WEEK)}`)).json()) as {
    text: string;
    items: { id: number }[];
  };
  assert.deepEqual(body.items.map((item) => item.id), [902], "隐藏分类条目不进响应");

  // 区间：必须是存档的 11/03 ~ 11/09（旧实现按周初反推成 10/28 ~ 11/03）
  assert.ok(body.text.includes("11/03 ~ 11/09"), "区间要用存档的区间：" + body.text.split("\n")[0]);
  assert.equal(body.text.includes("10/28"), false, "不能出现按周初反推出来的错误区间");

  // 热词（S4）：游客版整段不出——热词是聚合结果，存档里没有出处条目，无法逐词判断可见性
  assert.equal(body.text.includes("🔥 本周热词"), false, "游客版不返回热词段");
  assert.equal(body.text.includes(ARCHIVE_HOT_WORD), false, "存档热词也不能出现在游客版正文里");
  assert.equal(body.text.includes("实时热词乙"), false, "更不能掺入存档之后才出现的实时热词");
  // 存档本身没被改写：登录用户/自建站照旧看到热词行
  const stored = db.get<{ payload: string }>("SELECT payload FROM digests WHERE date = ?", WEEK)!;
  const payload = JSON.parse(stored.payload) as { hotWords?: string[]; text?: string };
  assert.deepEqual(payload.hotWords, [ARCHIVE_HOT_WORD, "存档期热词乙"], "存档热词保持原样");
  assert.ok((payload.text ?? "").includes("🔥 本周热词"), "存档正文仍含热词行（登录用户看到的版本）");

  // 条目：只用这期存档里的条目
  assert.ok(body.text.includes(VISIBLE_TITLE));
  assert.equal(body.text.includes(HIDDEN_TITLE), false, "隐藏分类标题不能出现在正文里");
  assert.equal(body.text.includes("存档之后才有的福利"), false, "正文不能混入不在本期存档里的条目");
});

test("日报（kind=NULL）仍按存档日期标注，不受周报改动影响", async () => {
  db.run(
    "INSERT INTO digests(date, item_ids, payload, created_at) VALUES(?,?,?,?)",
    "2026-05-06",
    JSON.stringify([902]),
    JSON.stringify({ text: "旧正文", count: 1 }),
    stamp,
  );
  const body = (await (await app.request("/api/digests/2026-05-06")).json()) as { text: string };
  assert.ok(body.text.includes("5月6日"), "日报标题用存档日期：" + body.text.split("\n")[0]);
});

test("某条被改成隐藏分类后，它贡献的热词不会出现在游客版周报里（S4）", async () => {
  // 「网盘专供词」只出现在隐藏条目 901 的标题里；生成周报时它当然是最热的心词之一
  db.run("UPDATE items SET title = ? WHERE id = 901", `网盘专供词 ${HIDDEN_TITLE}`);
  const week2 = "2026-12-01~12-07";
  db.run(
    "INSERT INTO digests(date, item_ids, payload, created_at, kind) VALUES(?,?,?,?,'weekly')",
    week2,
    JSON.stringify([901, 902]),
    JSON.stringify({
      text: "🛰 资源雷达 · 本周精选（12/01 ~ 12/07）\n\n🔥 本周热词：网盘专供词 · 免费授权",
      count: 2,
      range: week2,
      hotWords: ["网盘专供词", "免费授权"],
    }),
    stamp,
  );

  const body = (await (await app.request(`/api/digests/${encodeURIComponent(week2)}`)).json()) as { text: string };
  assert.equal(body.text.includes("网盘专供词"), false, "来自隐藏条目的热词不能出现在游客版正文");
  assert.equal(body.text.includes("🔥 本周热词"), false, "游客版整段不出热词（无法逐词判定可见性）");
  assert.ok(body.text.includes(VISIBLE_TITLE), "可见条目照常列出");
});
