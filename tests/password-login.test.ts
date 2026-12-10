import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Hono } from "hono";

/**
 * 账号密码登录（issue #30 PR-B）。
 *
 * 覆盖：v41 users 表重建（id 与外键不变、sessions 仍有效）；scrypt 往返；
 * 不存在用户与错密码耗时接近；失败限流触发与解锁；禁用账号被拒；
 * 改密码必须验证旧密码；管理员重置后旧密码失效；本地账号创建即不可自注册。
 */

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "public";
delete process.env.LOGIN_REQUIRED;
process.env.LINUXDO_CLIENT_ID = "test-client";
process.env.LINUXDO_CLIENT_SECRET = "test-secret";
process.env.ADMIN_TOKEN = "test-admin";
process.env.NODE_ENV = "test";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const pw = await import("../src/server/password.ts");
const { registerApi } = await import("../src/server/routes.ts");

const app = new Hono();
const ADMIN = { authorization: "Bearer test-admin", "content-type": "application/json" };

before(() => {
  db.migrate();
  registerApi(app);
});
after(() => db.closeDb());

let seq = 0;
const next = () => ++seq;

function setCookieFrom(res: Response): string {
  const raw = res.headers.get("set-cookie") ?? "";
  const match = raw.match(/radar_session=[^;]+/);
  assert.ok(match, "登录成功应下发会话 cookie");
  return match[0];
}

async function createLocal(username: string, password: string): Promise<number> {
  const res = await app.request("/api/admin/users/local", {
    method: "POST",
    headers: ADMIN,
    body: JSON.stringify({ username, password }),
  });
  const body = (await res.json()) as { user?: { id: number }; error?: string };
  assert.equal(res.status, 200, `创建本地账号失败：${body.error}`);
  return body.user!.id;
}

async function login(username: string, password: string): Promise<Response> {
  return app.request("/api/auth/password/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
}

function makeOauthUser(): number {
  const n = next();
  const now = new Date().toISOString();
  const res = db.run(
    "INSERT INTO users (linuxdo_id, username, rss_token, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)",
    500_000 + n,
    `oauth-${n}`,
    `rss-${n}`,
    now,
    now,
  );
  return Number(res.lastInsertRowid);
}

function sessionFor(userId: number): string {
  const sid = `pw-session-${next()}`;
  const now = new Date().toISOString();
  db.run(
    "INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
    sid,
    userId,
    new Date(Date.now() + 86_400_000).toISOString(),
    now,
  );
  return `radar_session=${sid}`;
}

/* ------------------------------------------------------------------ *
 * 迁移
 * ------------------------------------------------------------------ */

test("v41 迁移：重建 users 表，id 与外键引用不变、sessions 仍然有效", async () => {
  const userId = makeOauthUser();
  const cookie = sessionFor(userId);
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, first_seen_at, last_seen_at, status)
     VALUES ('rss-ithome', ?, ?, ?, '迁移测试条目', ?, ?, 'active')`,
    `mig-${userId}`,
    `https://example.com/mig-${userId}`,
    `example.com/mig-${userId}`,
    now,
    now,
  );
  const itemId = (db.get<{ id: number }>("SELECT id FROM items ORDER BY id DESC LIMIT 1"))!.id;
  db.run(
    "INSERT INTO user_item_states (user_id, item_id, hidden, starred, updated_at) VALUES (?, ?, 0, 1, ?)",
    userId,
    itemId,
    now,
  );

  // 模拟 v41 之前的老库：补丁列与本地账号索引都不存在
  db.getDb().exec("DROP INDEX IF EXISTS idx_users_password_username");
  db.getDb().exec("DROP INDEX IF EXISTS idx_users_local_username");
  db.getDb().exec("ALTER TABLE users DROP COLUMN password_hash");
  db.getDb().exec("ALTER TABLE users DROP COLUMN password_updated_at");
  db.run("PRAGMA user_version = 40");
  const version = db.migrate();
  assert.ok(version >= 41, `迁移版本应到 41，实际 ${version}`);

  const columns = db.all<{ name: string }>("PRAGMA table_info(users)").map((c) => c.name);
  assert.ok(columns.includes("password_hash"), "重建后应有 password_hash");
  assert.ok(columns.includes("password_updated_at"), "重建后应有 password_updated_at");

  const row = db.get<{ id: number; linuxdo_id: number | null; username: string }>(
    "SELECT id, linuxdo_id, username FROM users WHERE id = ?",
    userId,
  );
  assert.equal(row?.id, userId, "主键不能被重新分配");
    assert.equal(typeof row?.linuxdo_id, "number", "OAuth 账号的 linuxdo_id 必须原样保留");
  assert.ok(row?.username.startsWith("oauth-"), "用户名应原样保留");

  const state = db.get<{ starred: number }>("SELECT starred FROM user_item_states WHERE user_id = ?", userId);
  assert.equal(state?.starred, 1, "外键子表的行必须还在（重建不能在 foreign_keys=ON 下把子表级联删掉）");
  assert.deepEqual(db.all("PRAGMA foreign_key_check"), [], "重建后不应有悬空外键");

  const me = await app.request("/api/auth/me", { headers: { cookie } });
  assert.equal(me.status, 200);
  const meBody = (await me.json()) as { user?: { id: number } };
  assert.equal(meBody.user?.id, userId, "老会话在重建后必须仍然有效");

  // 两条部分唯一索引都要在：一条管「本地账号之间不重名」，一条管「能密码登录的账号之间不重名」
  const indexes = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'users'").map((r) => r.name);
  assert.ok(indexes.includes("idx_users_local_username"), `缺少本地账号唯一索引，实际 ${indexes.join(",")}`);
  assert.ok(indexes.includes("idx_users_password_username"), `缺少密码登录用户名唯一索引，实际 ${indexes.join(",")}`);
});

test("v41 迁移可重复执行：user_version 回拨再跑一次不报错、不漏行", () => {
  const before = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users")!.n;
  db.run("PRAGMA user_version = 40");
  db.migrate();
  const after = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users")!.n;
  assert.equal(after, before);
  assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
});

test("本地账号：linuxdo_id 可空，且 lower(username) 在本地账号之间唯一", async () => {
  const id = await createLocal(`Local${next()}`, "password-123");
  const row = db.get<{ linuxdo_id: number | null; password_hash: string }>("SELECT linuxdo_id, password_hash FROM users WHERE id = ?", id);
  assert.equal(row?.linuxdo_id, null);
  assert.match(row!.password_hash, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);

  const name = `uniq${next()}`;
  await createLocal(name, "password-123");
  const dup = await app.request("/api/admin/users/local", {
    method: "POST",
    headers: ADMIN,
    body: JSON.stringify({ username: name.toUpperCase(), password: "password-123" }),
  });
  assert.equal(dup.status, 409, "大小写不同的同名本地账号必须被唯一索引挡住");
});

/* ------------------------------------------------------------------ *
 * scrypt 与登录
 * ------------------------------------------------------------------ */

test("scrypt 往返：正确密码通过、错误密码失败、坏哈希不抛错", async () => {
  const hash = await pw.hashPassword("correct horse battery");
  assert.match(hash, /^scrypt\$/);
  assert.equal(await pw.verifyPassword("correct horse battery", hash), true);
  assert.equal(await pw.verifyPassword("wrong password", hash), false);
  assert.equal(await pw.verifyPassword("anything", "not-a-hash"), false);
  assert.equal(await pw.verifyPassword("anything", "scrypt$16384$8$1$$"), false);
});

test("登录：本地账号正确密码下发会话；用户名大小写不敏感", async () => {
  pw.resetPasswordLimiterForTests();
  const name = `Login${next()}`;
  await createLocal(name, "password-123");
  const res = await login(name.toUpperCase(), "password-123");
  assert.equal(res.status, 200);
  const cookie = setCookieFrom(res);
  const me = await app.request("/api/auth/me", { headers: { cookie } });
  const body = (await me.json()) as { user?: { username: string; linuxdoId: number | null; hasPassword?: boolean } };
  assert.equal(body.user?.username, name);
  assert.equal(body.user?.linuxdoId, null);
  assert.equal(body.user?.hasPassword, true);
});

test("登录：错密码与不存在的用户返回同一个 401，耗时差异不明显", async () => {
  pw.resetPasswordLimiterForTests();
  const name = `Timing${next()}`;
  await createLocal(name, "password-123");

  const t1 = Date.now();
  const wrong = await login(name, "definitely-wrong");
  const wrongMs = Date.now() - t1;
  const t2 = Date.now();
  const missing = await login(`nobody-${next()}`, "definitely-wrong");
  const missingMs = Date.now() - t2;

  assert.equal(wrong.status, 401);
  assert.equal(missing.status, 401);
  assert.deepEqual(await wrong.json(), await missing.json(), "两条路径的错误文案必须一致（否则等于账号存在性探针）");
  // 走真实 scrypt 才有这个量级；差一个数量级以上就是漏了假哈希路径
  assert.ok(wrongMs >= 5, `错密码路径应真的算过 scrypt，实际 ${wrongMs}ms`);
  assert.ok(missingMs >= 5, `不存在的用户也要算 scrypt，实际 ${missingMs}ms`);
  assert.ok(wrongMs < missingMs * 20 + 200, `两条路径耗时不应相差一个量级（${wrongMs}ms vs ${missingMs}ms）`);
});

test("限流：同账号 10 次失败后锁 5 分钟，返回 429 与 Retry-After", async () => {
  pw.resetPasswordLimiterForTests();
  const name = `Lock${next()}`;
  await createLocal(name, "password-123");
  for (let i = 0; i < pw.PASSWORD_MAX_FAILURES; i += 1) {
    // 每次失败都会同时给「账号」和「IP」计数，先把 IP 维度清掉，避免影响同文件其他用例
    const res = await login(name, `wrong-${i}`);
    assert.equal(res.status, 401);
    pw.clearPasswordFailures(["ip:unknown"]);
  }
  const locked = await login(name, "password-123");
  assert.equal(locked.status, 429, "锁定期内即使密码正确也应 429");
  assert.ok(Number(locked.headers.get("retry-after")) > 0, "应带 Retry-After");
  const body = (await locked.json()) as { locked?: boolean };
  assert.equal(body.locked, true);
});

test("限流：窗口过去后自动解锁（时间参数化，不用真的等 5 分钟）", () => {
  pw.resetPasswordLimiterForTests();
  const keys = ["account:unit-lock"];
  const t0 = 1_000_000;
  for (let i = 0; i < pw.PASSWORD_MAX_FAILURES; i += 1) pw.registerPasswordFailure(keys, t0);
  assert.ok(pw.passwordLockRemaining(keys, t0 + 1000) > 0, "刚锁上时应还有剩余时间");
  assert.equal(pw.passwordLockRemaining(keys, t0 + pw.PASSWORD_LOCK_MS + 1), 0, "锁到期后应自动解锁");
});

test("禁用账号：密码正确也拒绝登录", async () => {
  pw.resetPasswordLimiterForTests();
  const name = `Banned${next()}`;
  const id = await createLocal(name, "password-123");
  db.run("UPDATE users SET disabled = 1 WHERE id = ?", id);
  const res = await login(name, "password-123");
  assert.equal(res.status, 403);
});

/* ------------------------------------------------------------------ *
 * 改密码 / 管理员重置
 * ------------------------------------------------------------------ */

test("设置密码：OAuth 账号首次不需要旧密码；之后修改必须先验证旧密码", async () => {
  pw.resetPasswordLimiterForTests();
  const userId = makeOauthUser();
  const cookie = sessionFor(userId);

  const first = await app.request("/api/auth/password/set", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ newPassword: "first-password" }),
  });
  assert.equal(first.status, 200, "首次设置密码不该要旧密码");

  const wrongCurrent = await app.request("/api/auth/password/set", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ currentPassword: "nope", newPassword: "second-password" }),
  });
  assert.equal(wrongCurrent.status, 403);

  const ok = await app.request("/api/auth/password/set", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ currentPassword: "first-password", newPassword: "second-password" }),
  });
  assert.equal(ok.status, 200);

  const row = db.get<{ username: string }>("SELECT username FROM users WHERE id = ?", userId)!;
  // OAuth 账号设完密码也要能用密码登录：findLocalUser 按 password_hash IS NOT NULL 认账号
  const hash = db.get<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = ?", userId)!.password_hash;
  assert.equal(await pw.verifyPassword("second-password", hash), true);
  assert.equal(await pw.verifyPassword("first-password", hash), false);
  assert.ok(row.username);
});

/* ------------------------------------------------------------------ *
 * 评审必修 3：findLocalUser 语义（OAuth 账号能设密码就能密码登录，同名先占）
 * ------------------------------------------------------------------ */

test("OAuth 账号设了密码之后可以用密码登录（不再只认 linuxdo_id IS NULL）", async () => {
  pw.resetPasswordLimiterForTests();
  const userId = makeOauthUser();
  const cookie = sessionFor(userId);
  const name = db.get<{ username: string }>("SELECT username FROM users WHERE id = ?", userId)!.username;

  const set = await app.request("/api/auth/password/set", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ newPassword: "oauth-password" }),
  });
  assert.equal(set.status, 200);

  const res = await login(name, "oauth-password");
  assert.equal(res.status, 200, "OAuth 账号设完密码必须能走密码登录");
  setCookieFrom(res);

  // 大小写不敏感同样成立
  assert.equal((await login(name.toUpperCase(), "oauth-password")).status, 200);
});

test("同名冲突：另一个账号已占用该用户名做密码登录时，设密码返回 409", async () => {
  pw.resetPasswordLimiterForTests();
  const name = `Clash${next()}`;

  // 先建本地账号占用这个用户名
  await createLocal(name, "password-123");

  // 再造一个同名（大小写不同也算）的 OAuth 账号，它去设密码时要被挡住
  const oauthId = makeOauthUser();
  db.run("UPDATE users SET username = ? WHERE id = ?", name.toUpperCase(), oauthId);
  const cookie = sessionFor(oauthId);
  const res = await app.request("/api/auth/password/set", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ newPassword: "oauth-password" }),
  });
  assert.equal(res.status, 409);
  const body = (await res.json()) as { error?: string };
  assert.match(body.error ?? "", /该用户名已被其他账号用于密码登录/);

  // 原账号不受影响，密码登录照旧
  assert.equal((await login(name, "password-123")).status, 200);
  // 冲突方没有拿到密码哈希
  assert.equal(db.get<{ hash: string | null }>("SELECT password_hash AS hash FROM users WHERE id = ?", oauthId)!.hash, null);
});

test("同名冲突：管理员给 OAuth 账号重置密码同样 409，不会把原账号挤掉", async () => {
  pw.resetPasswordLimiterForTests();
  const name = `AdminClash${next()}`;
  const localId = await createLocal(name, "password-123");

  const oauthId = makeOauthUser();
  db.run("UPDATE users SET username = ? WHERE id = ?", name.toLowerCase(), oauthId);
  const res = await app.request(`/api/admin/users/${oauthId}/password`, {
    method: "POST",
    headers: ADMIN,
    body: JSON.stringify({ password: "admin-set-pass" }),
  });
  assert.equal(res.status, 409);
  assert.equal((await login(name, "password-123")).status, 200, "本地账号的密码不能被顶掉");
  assert.equal(db.get<{ id: number }>("SELECT id FROM users WHERE id = ?", localId)?.id, localId);
});

test("本地账号之间的同名仍然 409（两条部分唯一索引各管一段）", async () => {
  const name = `LocalDup${next()}`;
  await createLocal(name, "password-123");
  const res = await app.request("/api/admin/users/local", {
    method: "POST",
    headers: ADMIN,
    body: JSON.stringify({ username: name.toUpperCase(), password: "password-456" }),
  });
  assert.equal(res.status, 409);
  // 旧密码仍然有效，说明第二次创建真的没落库
  pw.resetPasswordLimiterForTests();
  assert.equal((await login(name, "password-123")).status, 200);
});

test("密码规则：短于 8 位被拒", async () => {
  const userId = makeOauthUser();
  const cookie = sessionFor(userId);
  const res = await app.request("/api/auth/password/set", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ newPassword: "short" }),
  });
  assert.equal(res.status, 400);
});

test("管理员重置密码：旧密码立即失效；不传密码时生成一次性初始密码", async () => {
  pw.resetPasswordLimiterForTests();
  const name = `Reset${next()}`;
  const id = await createLocal(name, "password-123");

  const reset = await app.request(`/api/admin/users/${id}/password`, {
    method: "POST",
    headers: ADMIN,
    body: JSON.stringify({ password: "brand-new-pass" }),
  });
  assert.equal(reset.status, 200);
  assert.equal((await login(name, "password-123")).status, 401, "旧密码必须失效");
  assert.equal((await login(name, "brand-new-pass")).status, 200);

  pw.resetPasswordLimiterForTests();
  const generated = await app.request(`/api/admin/users/${id}/password`, {
    method: "POST",
    headers: ADMIN,
    body: JSON.stringify({}),
  });
  const body = (await generated.json()) as { password?: string };
  assert.ok(body.password && body.password.length >= 8, "应返回一次性初始密码");
  assert.equal((await login(name, body.password!)).status, 200);
});

test("管理员接口需要 ADMIN_TOKEN：访客不能创建账号或重置密码", async () => {
  const created = await app.request("/api/admin/users/local", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: `nope${next()}`, password: "password-123" }),
  });
  assert.equal(created.status, 401);
  const reset = await app.request("/api/admin/users/1/password", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "hacked-pass" }),
  });
  assert.equal(reset.status, 401);
});

test("没有自助注册接口：/api/auth/password/register 不存在", async () => {
  const res = await app.request("/api/auth/password/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "self", password: "password-123" }),
  });
  assert.equal(res.status, 404);
});
