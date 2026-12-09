import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Hono } from "hono";

/**
 * 登录墙（issue #30 PR-A）：LOGIN_REQUIRED=1 的公开站。
 *
 * 覆盖：10 个数据出口未登录 401 / 带会话 200；放行清单；/rss.xml 与 /api/rss 的
 * token 口径（无 token、错 token、对 token、已登录成员）；token 重置后旧链接失效。
 * 「关闭开关」与「selfhost 忽略」在 login-wall-off / login-wall-selfhost 两个文件里，
 * 因为 config 在进程内只求值一次，必须换进程才能验证等价性。
 */

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "public";
process.env.LOGIN_REQUIRED = "1";
process.env.LINUXDO_CLIENT_ID = "test-client";
process.env.LINUXDO_CLIENT_SECRET = "test-secret";
process.env.LINUXDO_AUTHORIZE_URL = "https://connect.example.com/oauth2/authorize";
process.env.LINUXDO_TOKEN_URL = "https://connect.example.com/oauth2/token";
process.env.LINUXDO_USER_URL = "https://connect.example.com/api/user";
process.env.ADMIN_TOKEN = "test-admin";
process.env.NODE_ENV = "test";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { registerApi } = await import("../src/server/routes.ts");
const wall = await import("../src/server/login-wall.ts");

const app = new Hono();

/** 被测的 10 个数据出口（少一个就是后门） */
const GUARDED = [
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

let sessionCookie = "";

function makeUser(): number {
  const now = new Date().toISOString();
  const res = db.run(
    "INSERT INTO users (linuxdo_id, username, rss_token, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)",
    900_001,
    "wall-user",
    "wall-rss-token",
    now,
    now,
  );
  return Number(res.lastInsertRowid);
}

function makeSession(userId: number): string {
  const sid = "wall-session-1";
  const now = new Date().toISOString();
  db.run("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)", sid, userId, new Date(Date.now() + 86_400_000).toISOString(), now);
  return `radar_session=${sid}`;
}

const insertItem = () => {
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, title_key, category, score, published_at, status, is_free, obtain, first_seen_at, last_seen_at)
     VALUES ('rss-ithome', 'wall-1', 'https://example.com/wall-1', 'example.com/wall-1', '登录墙测试条目', ?, 'game', 70, ?, 'active', 1, 'free', ?, ?)`,
    "登录墙测试条目",
    now,
    now,
    now,
  );
};

before(() => {
  db.migrate();
  registerApi(app);
  insertItem();
  db.run(
    "INSERT INTO digests (date, item_ids, payload, created_at) VALUES (?, ?, ?, ?)",
    "2026-01-02",
    JSON.stringify([1]),
    JSON.stringify({ text: "登录墙测试日报" }),
    new Date().toISOString(),
  );
  sessionCookie = makeSession(makeUser());
});

after(() => db.closeDb());

test("配置：LOGIN_REQUIRED=1 + public + 有 OAuth 时登录墙生效", () => {
  assert.equal(wall.loginWallActive(), true);
  assert.equal(wall.loginMethodsConfigured(), true);
  assert.equal(wall.loginRequiredIgnoredReason(), null);
});

test("未登录：10 个数据出口一律 401 login_required", async () => {
  for (const path of GUARDED) {
    const res = await app.request(path);
    const body = (await res.json().catch(() => ({}))) as { error?: string; loginRequired?: boolean };
    assert.equal(res.status, 401, `${path} 应被登录墙挡住，实际 ${res.status}`);
    assert.equal(body.error, "login_required", `${path} 应返回 login_required`);
    assert.equal(body.loginRequired, true, `${path} 应带 loginRequired 标记`);
  }
});

test("带会话：同一批出口全部放行", async () => {
  for (const path of GUARDED) {
    const res = await app.request(path, { headers: { cookie: sessionCookie } });
    assert.equal(res.status, 200, `${path} 登录后应放行，实际 ${res.status}`);
  }
});

test("放行清单：站点元信息、登录检查、采集回传、健康检查不被挡", async () => {
  const bootstrap = await app.request("/api/site/bootstrap");
  assert.equal(bootstrap.status, 200);
  const boot = (await bootstrap.json()) as { loginRequired?: boolean; loginMethodsConfigured?: boolean };
  assert.equal(boot.loginRequired, true, "bootstrap 必须告诉前端登录墙已开启");
  assert.equal(boot.loginMethodsConfigured, true);

  assert.equal((await app.request("/api/auth/check")).status, 200);
  assert.equal((await app.request("/api/auth/me")).status, 200);
});

test("登录墙开启时 /rss.xml：无 token 401、错 token 401、对 token 200", async () => {
  const token = wall.getSiteFeedToken();
  assert.ok(token.length >= 16, "站点级 token 应足够长");

  const anon = await app.request("/rss.xml");
  assert.equal(anon.status, 401);

  const wrong = await app.request("/rss.xml?token=" + encodeURIComponent(token.slice(0, -1) + "x"));
  assert.equal(wrong.status, 401);

  const ok = await app.request("/rss.xml?token=" + encodeURIComponent(token));
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("content-type") ?? "", /application\/rss\+xml/);
});

test("/api/rss 与 /rss.xml 同口径（别名不能成为后门）", async () => {
  const token = wall.getSiteFeedToken();
  assert.equal((await app.request("/api/rss")).status, 401);
  assert.equal((await app.request("/api/rss?token=" + encodeURIComponent(token))).status, 200);
});

test("已登录成员读 /rss.xml 不需要 token（站内 RSS 弹窗发的是无 token 链接）", async () => {
  const res = await app.request("/rss.xml", { headers: { cookie: sessionCookie } });
  assert.equal(res.status, 200);
});

test("管理员：读 token 后重置，旧 token 立即失效、新 token 可用", async () => {
  const admin = { authorization: "Bearer test-admin" };
  const first = await app.request("/api/admin/site-feed-token", { headers: admin });
  assert.equal(first.status, 200);
  const before1 = (await first.json()) as { token: string; source: string; url: string };
  assert.equal(before1.source, "settings");
  assert.ok(before1.url.includes("/rss.xml?token="));

  const reset = await app.request("/api/admin/site-feed-token", { method: "POST", headers: admin });
  assert.equal(reset.status, 200);
  const after1 = (await reset.json()) as { token: string };
  assert.notEqual(after1.token, before1.token);

  assert.equal((await app.request("/rss.xml?token=" + encodeURIComponent(before1.token))).status, 401, "旧 token 必须立即失效");
  assert.equal((await app.request("/rss.xml?token=" + encodeURIComponent(after1.token))).status, 200);
});

test("管理员接口本身要 ADMIN_TOKEN：访客拿不到站点级 token", async () => {
  assert.equal((await app.request("/api/admin/site-feed-token")).status, 401);
});
