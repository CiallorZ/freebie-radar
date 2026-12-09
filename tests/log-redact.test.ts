import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * 访问日志脱敏（issue #30 评审必修 1）。
 *
 * hono 的 logger 打的是含 query 的路径，所以站点级 `token`、OAuth 的 `code`/`state`、
 * 邀请码 `invite` 会直接落盘。这个函数是 index.ts 传给 logger 的格式化函数的核心，
 * 纯字符串处理，不需要起服务。
 */

const { redactLogLine } = await import("../src/server/log-redact.ts");

test("带 token 的 URL：只替换值，参数名与其他 query 原样保留", () => {
  assert.equal(
    redactLogLine('<-- GET /rss.xml?token=abc123&preset=game&limit=50'),
    '<-- GET /rss.xml?token=***&preset=game&limit=50',
  );
});

test("同一行里多次出现 token 都替换", () => {
  assert.equal(
    redactLogLine("GET /a?token=one&x=1 then /b?token=two"),
    "GET /a?token=***&x=1 then /b?token=***",
  );
  assert.equal(
    redactLogLine("/rss.xml?token=first&token=second"),
    "/rss.xml?token=***&token=***",
  );
});

test("四个敏感参数都覆盖：token / invite / code / state（大小写不敏感）", () => {
  assert.equal(
    redactLogLine("/api/auth/linuxdo/callback?code=abcdef&state=xyz"),
    "/api/auth/linuxdo/callback?code=***&state=***",
  );
  assert.equal(redactLogLine("/api/auth/linuxdo/login?invite=FR-1234"), "/api/auth/linuxdo/login?invite=***");
  assert.equal(redactLogLine("/rss.xml?TOKEN=UPPER"), "/rss.xml?TOKEN=***");
});

test("没有 query 的请求不动", () => {
  assert.equal(redactLogLine("<-- GET /api/items"), "<-- GET /api/items");
  assert.equal(redactLogLine("--> 200 /health 3ms"), "--> 200 /health 3ms");
});

test("参数名只是包含 token 的其他参数不动", () => {
  assert.equal(redactLogLine("/a?mytoken=keep"), "/a?mytoken=keep");
  assert.equal(redactLogLine("/a?x_token=keep"), "/a?x_token=keep");
  assert.equal(redactLogLine("/a?tokenizer=keep"), "/a?tokenizer=keep");
});

test("/rss/u/<个人 token>.xml 的路径段继续脱敏", () => {
  assert.equal(redactLogLine("<-- GET /rss/u/abcdef123.xml?mode=subs"), "<-- GET /rss/u/[redacted]?mode=subs");
});

test("值里带 & 之外的分隔符时不会吃掉后面内容", () => {
  assert.equal(redactLogLine("/rss.xml?token=abc&limit=20"), "/rss.xml?token=***&limit=20");
  // 空格之后的内容属于日志的下一段，不能被一起吞掉
  assert.equal(redactLogLine("/rss.xml?token=abc 12ms"), "/rss.xml?token=*** 12ms");
});

test("原始文本里没有 token 时不产生副作用（幂等）", () => {
  const once = redactLogLine("/rss.xml?token=abc&preset=game");
  assert.equal(redactLogLine(once), once);
  assert.equal(once.includes("abc"), false, "原值必须消失");
  assert.equal(once.includes("token=***"), true, "参数名要留着，排错时能看出是哪个参数被脱敏");
});
