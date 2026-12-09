import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Hono } from "hono";

/**
 * 登录墙只在公开站生效：SITE_MODE=selfhost 即使设了 LOGIN_REQUIRED=1 也要忽略，
 * 并且要能用 loginRequiredIgnoredReason() 说清原因（启动日志就是打这句）。
 */

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.LOGIN_REQUIRED = "1";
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
     VALUES ('rss-ithome', 'selfhost-1', 'https://example.com/selfhost-1', 'example.com/selfhost-1', '自建站条目', ?, 'game', 70, ?, 'active', 1, 'free', ?, ?)`,
    "自建站条目",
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

test("selfhost + LOGIN_REQUIRED=1：登录墙不生效，并给出忽略原因", () => {
  assert.equal(wall.loginWallActive(), false);
  const reason = wall.loginRequiredIgnoredReason();
  assert.ok(reason && reason.includes("SITE_MODE=selfhost"), `忽略原因应说明是自建站，实际 ${reason}`);
});

test("selfhost：访客照旧能读全部出口（含 /rss.xml 不带 token）", async () => {
  for (const path of OPEN) {
    const res = await app.request(path);
    assert.equal(res.status, 200, `${path} 自建站不该被登录墙挡住，实际 ${res.status}`);
  }
});
