import assert from "node:assert/strict";
import { test } from "node:test";

// H6：matchCron 日与周是 OR（标准 cron 语义），不是 AND。
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";

const { matchCron } = await import("../src/server/cron.ts");

const at = (y: number, mo: number, d: number, h: number, mi: number) =>
  new Date(Date.UTC(y, mo - 1, d, h, mi));

test("只有周受限：每周一 08:00 触发，周二不触发", () => {
  assert.equal(matchCron("0 8 * * 1", at(2026, 12, 7, 8, 0), true), true);
  assert.equal(matchCron("0 8 * * 1", at(2026, 12, 8, 8, 0), true), false);
  assert.equal(matchCron("0 8 * * 1", at(2026, 12, 7, 9, 0), true), false);
});

test("只有日受限：每月 1 号 08:00 触发，2 号不触发", () => {
  assert.equal(matchCron("0 8 1 * *", at(2026, 12, 1, 8, 0), true), true);
  assert.equal(matchCron("0 8 1 * *", at(2026, 12, 2, 8, 0), true), false);
});

test("日与周都受限：任一满足即触发（OR）", () => {
  // 12-01 周二：日=1 命中，周不是一
  assert.equal(matchCron("0 8 1 * 1", at(2026, 12, 1, 8, 0), true), true);
  // 12-07 周一：周=1 命中，日不是 1
  assert.equal(matchCron("0 8 1 * 1", at(2026, 12, 7, 8, 0), true), true);
  // 12-08 周二：两边都不命中
  assert.equal(matchCron("0 8 1 * 1", at(2026, 12, 8, 8, 0), true), false);
  // 15 号周二 / 18 号周五：各命中一边
  assert.equal(matchCron("0 8 15 * 5", at(2026, 12, 15, 8, 0), true), true);
  assert.equal(matchCron("0 8 15 * 5", at(2026, 12, 18, 8, 0), true), true);
  assert.equal(matchCron("0 8 15 * 5", at(2026, 12, 16, 8, 0), true), false);
});

test("两边都是 *：每天都触发；现有表达式行为不变", () => {
  assert.equal(matchCron("30 8 * * *", at(2026, 12, 2, 8, 30), true), true);
  assert.equal(matchCron("30 8 * * *", at(2026, 12, 2, 9, 30), true), false);
  assert.equal(matchCron("0 */2 * * *", at(2026, 12, 2, 8, 0), true), true);
  assert.equal(matchCron("0 */2 * * *", at(2026, 12, 2, 9, 0), true), false);
  assert.equal(matchCron("0 */2 * * *", at(2026, 12, 2, 10, 0), true), true);
  assert.equal(matchCron("0 8 * * *", at(2026, 12, 2, 9, 0), true), false);
});
