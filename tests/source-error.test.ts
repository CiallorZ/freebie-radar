import { test } from "node:test";
import assert from "node:assert/strict";

// U6：失败原因说人话 —— 纯函数分类，不碰数据库。
// 用例取自线上 runs 表 30 天内的真实报错原文。

const { humanizeSourceError, nextRetryText } = await import("../src/shared/source-error.ts");

test("429 判限流", () => {
  const r = humanizeSourceError("Error: 全部 feed 失败: freebies: HTTP 429");
  assert.equal(r?.kind, "rate-limit");
  assert.equal(r?.title, "对方限流");
  assert.equal(humanizeSourceError("HTTP 429 限流，本轮跳过")?.kind, "rate-limit");
});

test("403 / 未配 FlareSolverr 判风控拦截（先于 fetch failed）", () => {
  assert.equal(humanizeSourceError("Error: 直连 HTTP 403 且未配置 FLARESOLVERR_URL")?.kind, "forbidden");
  assert.equal(humanizeSourceError("Error: 直连失败（fetch failed）且未配置 FLARESOLVERR_URL")?.kind, "forbidden");
});

test("404 判源地址找不到", () => {
  assert.equal(humanizeSourceError("Error: 全部 feed 失败: gamedeals: HTTP 404")?.kind, "not-found");
});

test("超时家族判响应太慢", () => {
  assert.equal(
    humanizeSourceError("Error: 全部 feed 失败: geekpark: curl exit 28: curl: (28) Operation timed out after 20000 milliseconds")?.kind,
    "timeout",
  );
  assert.equal(humanizeSourceError("Error: 全部 feed 失败: nikkei-cn: HTTP 504")?.kind, "timeout");
});

test("裸 fetch failed 判连不上", () => {
  assert.equal(humanizeSourceError("TypeError: fetch failed")?.kind, "unreachable");
  assert.equal(humanizeSourceError("Error: 全部 feed 失败: nodeseek: fetch failed")?.kind, "unreachable");
});

test("解析失败判内容解析", () => {
  assert.equal(humanizeSourceError("Error: 全部 feed 失败: leiphone: CDATA is not closed.")?.kind, "parse");
  assert.equal(humanizeSourceError("Error: invalid JSON from https://example.com/api: <html>")?.kind, "parse");
  assert.equal(
    humanizeSourceError("Error: 全部频道失败: x: 页面解析不到消息（频道不存在或页面结构变化）")?.kind,
    "parse",
  );
});

test("空报错返回 null", () => {
  assert.equal(humanizeSourceError(null), null);
  assert.equal(humanizeSourceError(""), null);
  assert.equal(humanizeSourceError("   "), null);
});

test("不认识的报错走 unknown 兜底", () => {
  const r = humanizeSourceError("Error: something weird happened");
  assert.equal(r?.kind, "unknown");
  assert.equal(r?.title, "采集失败");
});

test("nextRetryText：连败 0 或无上次运行返回 null", () => {
  assert.equal(nextRetryText(3600, 0, "2026-12-11T01:00:00.000Z", Date.parse("2026-12-11T01:10:00.000Z")), null);
  assert.equal(nextRetryText(3600, 3, null, Date.now()), null);
});

test("nextRetryText：按 2^连败算下次重试时间", () => {
  // 基础 3600 秒、连败 3 次 → 有效间隔 28800 秒；上次 01:00，02:10 查 → 约 6 小时 50 分钟后
  const text = nextRetryText(3600, 3, "2026-12-11T01:00:00.000Z", Date.parse("2026-12-11T02:10:00.000Z"));
  assert.equal(text, "约 6 小时 50 分钟后重试");
});

test("nextRetryText：24 小时封顶", () => {
  // 基础 7200 秒、连败 10 次 → 封顶 86400 秒；上次 12-10 01:00，12-11 00:00 查 → 约 1 小时后
  const text = nextRetryText(7200, 10, "2026-12-10T01:00:00.000Z", Date.parse("2026-12-11T00:00:00.000Z"));
  assert.equal(text, "约 1 小时后重试");
});

test("nextRetryText：已过重试点显示即将重试", () => {
  const text = nextRetryText(3600, 1, "2026-12-11T01:00:00.000Z", Date.parse("2026-12-11T05:00:00.000Z"));
  assert.equal(text, "即将重试");
});
