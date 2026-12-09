import assert from "node:assert/strict";
import { after, before, test } from "node:test";

// 测试要可重复：不读本机 .env 的站点模式与管理令牌，且用内存库（与 hot-and-weekly.test.ts 同款）
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.ADMIN_TOKEN = "test-admin-token";

import type { DigestItem } from "../src/server/digest.ts";

const { migrate, closeDb } = await import("../src/server/db.ts");
const { formatDigest, formatWeekly, weekKey } = await import("../src/server/digest.ts");

before(() => {
  migrate();
});

after(() => {
  closeDb();
});

function item(over: Partial<DigestItem> = {}): DigestItem {
  return {
    id: 1,
    source_id: "rss-thehackernews",
    title: "测试福利标题",
    url: "https://example.com/free/1",
    category: "tech",
    kind: "freebie",
    score: 80,
    expires_at: null,
    published_at: "2026-12-05T10:00:00.000Z",
    ...over,
  };
}

test("weekKey：以当天为周末、往前推 6 天，跨月不断键", () => {
  assert.equal(weekKey(new Date(2026, 11, 6)), "2026-11-30~12-06");
  assert.equal(weekKey(new Date(2026, 0, 3)), "2025-12-28~01-03");
  assert.equal(weekKey(new Date(2026, 0, 1)), "2025-12-26~01-01");
});

test("formatDigest：空列表给明天见的文案，不带精选条数", () => {
  const text = formatDigest([], new Date(2026, 11, 6));
  assert.match(text, /12月6日/);
  assert.match(text, /今天没有新的可领资源，明天见/);
  assert.doesNotMatch(text, /精选/);
});

test("formatDigest：一条带标题、来源、链接与落款，过期为空时不带截止文案", () => {
  const text = formatDigest([item()], new Date(2026, 11, 6));
  assert.match(text, /12月6日 精选 1 条/);
  assert.match(text, /1\. 测试福利标题/);
  assert.match(text, /https:\/\/example\.com\/free\/1/);
  assert.match(text, /来源：资源雷达多源聚合/);
  assert.doesNotMatch(text, /截止/);
});

test("formatDigest：标题超 100 字截断，过期时间按天给人话", () => {
  const long = item({ title: "长".repeat(150) });
  const text = formatDigest([long], new Date(2026, 11, 6));
  assert.ok(!text.includes("长".repeat(150)), "超长标题应被截断");
  assert.match(text, new RegExp("长".repeat(100)));

  const expired = formatDigest([item({ expires_at: "2020-01-01T00:00:00.000Z" })], new Date(2026, 11, 6));
  assert.match(expired, /已过期/);

  const future = formatDigest([item({ expires_at: "2099-01-01T00:00:00.000Z" })], new Date(2026, 11, 6));
  assert.match(future, /天后截止/);
});

test("formatWeekly：空列表给区间头 + 下周见，不跑热词统计", () => {
  const text = formatWeekly([], new Date(2026, 11, 6));
  assert.match(text, /本周精选（11\/30 ~ 12\/06）/);
  assert.match(text, /这一周没有新的可领资源，下周见/);
});

test("formatWeekly：有条目时带条数、分类分布与逐条链接", () => {
  const items = [
    item({ id: 1, category: "tech" }),
    item({ id: 2, title: "第二条", url: "https://example.com/free/2", category: "game" }),
  ];
  const text = formatWeekly(items, new Date(2026, 11, 6));
  assert.match(text, /共 2 条/);
  assert.match(text, /分类分布：/);
  assert.match(text, /1\. 测试福利标题/);
  assert.match(text, /2\. 第二条/);
  assert.match(text, /https:\/\/example\.com\/free\/2/);
  assert.match(text, /来源：资源雷达多源聚合/);
});
