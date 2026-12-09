import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Hono } from "hono";

/**
 * 登录墙关闭时的等价性：LOGIN_REQUIRED 不设 + public 站。
 * 访客行为必须与改动前逐条一致——10 个出口都 200，/rss.xml 不带 token 也能读。
 */

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "public";
delete process.env.LOGIN_REQUIRED;
delete process.env.SITE_FEED_TOKEN;
process.env.LINUXDO_CLIENT_ID = "test-client";
process.env.LINUXDO_CLIENT_SECRET = "test-secret";
process.env.ADMIN_TOKEN = "";
process.env.NODE_ENV = "test";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { registerApi } = await import("../src/server/routes.ts");
const wall = await import("../src/server/login-wall.ts");

const app = new Hono();

const OPEN = [
  "/api/items",
  "/api/items/1",
  "/api/items/1/related",
  "/api/stats",
  "/api/hot",
  "/api/digests",
  "/api/digests/2026-01-02",
  "/api/taxonomy",
  "/api/export",
  "/rss.xml",
];

before(() => {
  db.migrate();
  registerApi(app);
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, title_key, category, score, published_at, status, is_free, obtain, first_seen_at, last_seen_at)
     VALUES ('rss-ithome', 'off-1', 'https://example.com/off-1', 'example.com/off-1', '无登录墙条目', ?, 'game', 70, ?, 'active', 1, 'free', ?, ?)`,
    "无登录墙条目",
    now,
    now,
    now,
  );
  db.run(
    "INSERT INTO digests (date, item_ids, payload, created_at) VALUES (?, ?, ?, ?)",
    "2026-01-02",
    JSON.stringify([1]),
    JSON.stringify({ text: "日报" }),
    now,
  );
});

after(() => db.closeDb());

test("LOGIN_REQUIRED 未设置：登录墙不生效", () => {
  assert.equal(wall.loginWallActive(), false);
  assert.equal(wall.loginRequiredIgnoredReason(), null, "没开启就不该打「未生效」日志");
});

test("访客：10 个出口全部与改动前一致（200，不是 401）", async () => {
  for (const path of OPEN) {
    const res = await app.request(path);
    assert.equal(res.status, 200, `${path} 关闭登录墙后应放行，实际 ${res.status}`);
  }
});

test("/rss.xml 不带 token 也能读；带或不带 token 结果一致", async () => {
  const plain = await app.request("/rss.xml");
  assert.equal(plain.status, 200);
  const withToken = await app.request("/rss.xml?token=whatever");
  assert.equal(withToken.status, 200, "登录墙关闭时 token 参数应被忽略");
  const body = (await plain.text());
  assert.match(body, /<rss/);
});
