import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Hono } from "hono";

/**
 * 点赞（issue #18 P2）。
 *
 * 覆盖：v40 加列迁移可重放、老库默认 0；行为权重优先级；API like/unlike 往返；
 * 未登录被拒；批量 200 条上限不变；只有点赞行为的用户能算出正向偏好倍数。
 */

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "public";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { MAX_MULTIPLIER, behaviorWeight, buildCategoryMultipliers } = await import("../src/server/personalize.ts");
const { registerApi } = await import("../src/server/routes.ts");

const DAY = 86_400_000;
const NOW = Date.now();
const iso = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

let app: Hono;
before(() => {
  db.migrate();
  app = new Hono();
  registerApi(app);
});
after(() => db.closeDb());

let seq = 0;
const nextId = () => ++seq;

function makeUser(): number {
  const n = nextId();
  const now = new Date().toISOString();
  const result = db.run(
    "INSERT INTO users (linuxdo_id, username, rss_token, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)",
    800_000 + n,
    `like-${n}`,
    `like-rss-${n}`,
    now,
    now,
  );
  return Number(result.lastInsertRowid);
}

function makeItem(category: string, score = 60): number {
  const n = nextId();
  const published = iso(0);
  const result = db.run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, category, score, published_at, first_seen_at, last_seen_at)
     VALUES ('test-source', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    `like-ext-${n}`,
    `https://example.com/like/${n}`,
    `https://example.com/like/${n}`,
    `LikeItem${n}`,
    category,
    score,
    published,
    published,
    published,
  );
  return Number(result.lastInsertRowid);
}

function sessionHeaders(userId: number): Record<string, string> {
  const sid = `like-session-${nextId()}`;
  const now = new Date().toISOString();
  db.run(
    "INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
    sid,
    userId,
    new Date(NOW + DAY).toISOString(),
    now,
  );
  return { cookie: `radar_session=${sid}` };
}

function setLiked(userId: number, itemId: number, liked: boolean): void {
  db.run(
    `INSERT INTO user_item_states (user_id, item_id, hidden, starred, liked, read_at, updated_at) VALUES (?, ?, 0, 0, ?, NULL, ?)
     ON CONFLICT(user_id, item_id) DO UPDATE SET liked = excluded.liked, updated_at = excluded.updated_at`,
    userId,
    itemId,
    liked ? 1 : 0,
    iso(0),
  );
}

test("迁移：老库重跑 v40 会补回 liked 列，默认 0 且可重复执行", () => {
  db.migrate();

  const user = makeUser();
  const item = makeItem("like-migrate");
  db.run(
    "INSERT INTO user_item_states (user_id, item_id, hidden, starred, read_at, updated_at) VALUES (?, ?, 0, 1, NULL, ?)",
    user,
    item,
    iso(0),
  );

  // 模拟加列之前的老库：删索引、删列，把 user_version 回拨到 v40 之前。
  //
  // 这里必须写死「v40 之前」的版本号，不能用 latest - 1：迁移是 append-only 的，
  // v40（liked）的编号不会变，而 latest - 1 会随着后续迁移（v41 users 重建、
  // v42 items.liked、v43 行为时间戳、v44 结构修复）一起漂移，最后只重跑最后一条，liked 补不回来。
  //
  // 前置断言（审查 P2-e）：BEFORE_V40=39 不是一个可以随便改的数字，它依赖两条隐含约定：
  //   (a) 迁移是 append-only 的 —— 已发布的编号不会被换内容；
  //   (b) 当前迁移链至少真的走到过 v40。
  // 这里用 migrate() 的返回值（既有导出，不新增任何导出）把 (b) 钉住：如果迁移链被截短到
  // 40 以下（例如有人回退/合并掉了 v40 及其之后的迁移），下面的回拨就不再是「回到 v40 之前
  // 再加回来」，而是回到一个这条链根本没覆盖的版本，用例会以另一种方式悄悄失去意义。
  // migrate() 返回的是「跑完后的版本号」（= max(起始版本, MIGRATIONS.length)），
  // 对全新内存库就等于 MIGRATIONS 的段数，所以这条断言等价于「迁移段数 >= 40」。
  const latestVersion = db.migrate();
  assert.ok(
    latestVersion >= 40,
    `当前迁移链必须至少到 v40，否则本用例的 BEFORE_V40=39 回拨失去意义（实际 ${latestVersion}）`,
  );
  const BEFORE_V40 = 39;
  db.run("DROP INDEX IF EXISTS idx_uis_user_liked");
  db.run("ALTER TABLE user_item_states DROP COLUMN liked");
  db.run(`PRAGMA user_version = ${BEFORE_V40}`);
  db.migrate();

  const column = db.get<{ name: string; nn: number; dflt_value: string }>(
    `SELECT name, "notnull" AS nn, dflt_value FROM pragma_table_info('user_item_states') WHERE name = 'liked'`,
  );
  assert.ok(column, "升级后必须存在 liked 列");
  assert.equal(column!.nn, 1);
  assert.equal(column!.dflt_value, "0");

  const state = db.get<{ liked: number; starred: number }>(
    "SELECT liked, starred FROM user_item_states WHERE user_id = ? AND item_id = ?",
    user,
    item,
  );
  assert.equal(state?.liked, 0, "老行升级后 liked 默认 0");
  assert.equal(state?.starred, 1, "升级不能清掉既有收藏状态");

  // 再跑一次（测试会回拨 user_version）不能撞 duplicate column
  db.migrate();
});

test("迁移：v43 给 items 补行为时间戳，删掉旧版遗留的 liked 索引", () => {
  const latest = db.migrate();
  assert.ok(latest >= 43, `当前迁移版本应已包含 v43，实际 ${latest}`);
  const itemColumns = () => db.all<{ name: string }>("SELECT name FROM pragma_table_info('items')").map((c) => c.name);
  const columns = itemColumns();
  for (const name of ["liked_at", "starred_at", "ignored_at"]) {
    assert.ok(columns.includes(name), `items 必须补出 ${name}`);
  }
  assert.ok(
    !db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_items_liked'"),
    "旧版遗留的 idx_items_liked 必须被 v43 删掉（没有任何查询按 liked 过滤）",
  );

  // 老库重放：造出「旧版本分支遗留物」（旧编号 v41 建的索引 + 缺失的三列），
  // user_version 回拨到 41 —— 那是上游 users 重建之后、我们的 v42/v43 之前。
  // 必须先真的把索引建出来，否则 DROP INDEX IF EXISTS 那行删掉测试照样绿——那是「已验证」的错觉。
  db.run("CREATE INDEX IF NOT EXISTS idx_items_liked ON items(liked)");
  for (const name of ["liked_at", "starred_at", "ignored_at"]) {
    if (itemColumns().includes(name)) db.run(`ALTER TABLE items DROP COLUMN ${name}`);
  }
  assert.ok(
    db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_items_liked'"),
    "重放前必须真的存在 idx_items_liked，否则下面的删除断言无意义",
  );
  db.run("PRAGMA user_version = 41");
  db.migrate();
  assert.equal(
    db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_items_liked'"),
    undefined,
    "重放 v43 必须删掉旧版遗留的 idx_items_liked",
  );
  const replay = itemColumns();
  for (const name of ["liked_at", "starred_at", "ignored_at"]) {
    assert.ok(replay.includes(name), `重放后必须补回 ${name}`);
  }
  db.migrate(); // 再跑一次不能撞 duplicate column
});

test("behaviorWeight：点赞 0.5，starred > liked > hidden > read 取一个不叠加", () => {
  const read = iso(0);
  assert.equal(behaviorWeight({ starred: 0, liked: 1, read_at: null, hidden: 0 }), 0.5);
  assert.equal(behaviorWeight({ starred: 1, liked: 1, read_at: read, hidden: 0 }), 1);
  assert.equal(behaviorWeight({ starred: 0, liked: 1, read_at: read, hidden: 0 }), 0.5);
  assert.equal(behaviorWeight({ starred: 0, liked: 1, read_at: null, hidden: 1 }), 0.5);
  assert.equal(behaviorWeight({ starred: 0, liked: 0, read_at: read, hidden: 0 }), 0.2);
  assert.equal(behaviorWeight({ starred: 0, liked: 0, read_at: null, hidden: 1 }), -0.5);
  // 先点开、再关掉：最常见的负反馈路径必须判负，不能被「读过」抢走
  assert.equal(behaviorWeight({ starred: 0, liked: 0, read_at: read, hidden: 1 }), -0.5);
  assert.equal(behaviorWeight({ starred: 1, liked: 0, read_at: read, hidden: 1 }), 1, "收藏仍然优先于关闭");
});

test("API：like / unlike 往返正确，列表与详情带出 liked，且不影响 starred", async () => {
  const user = makeUser();
  const headers = { ...sessionHeaders(user), "content-type": "application/json" };
  const item = makeItem("like-api", 80);

  const like = await app.request(`/api/me/items/${item}`, { method: "PATCH", headers, body: JSON.stringify({ liked: true }) });
  assert.equal(like.status, 200);
  assert.equal(((await like.json()) as { liked: boolean }).liked, true);

  const list = await app.request(`/api/items?limit=20&merge=0&category=like-api`, { headers });
  assert.equal(list.status, 200);
  const listed = (await list.json()) as { items: { id: number; liked: boolean; starred: boolean }[] };
  const row = listed.items.find((entry) => entry.id === item);
  assert.equal(row?.liked, true, "列表必须带出个人点赞状态");
  assert.equal(row?.starred, false);

  const detail = await app.request(`/api/items/${item}`, { headers });
  assert.equal(((await detail.json()) as { liked: boolean }).liked, true, "详情必须带出个人点赞状态");

  // 收藏与点赞互不覆盖
  await app.request(`/api/me/items/${item}`, { method: "PATCH", headers, body: JSON.stringify({ starred: true }) });
  const both = db.get<{ starred: number; liked: number }>("SELECT starred, liked FROM user_item_states WHERE user_id = ? AND item_id = ?", user, item);
  assert.equal(both?.starred, 1);
  assert.equal(both?.liked, 1);
  await app.request(`/api/me/items/${item}`, { method: "PATCH", headers, body: JSON.stringify({ starred: false }) });
  const stillLiked = db.get<{ starred: number; liked: number }>("SELECT starred, liked FROM user_item_states WHERE user_id = ? AND item_id = ?", user, item);
  assert.equal(stillLiked?.starred, 0);
  assert.equal(stillLiked?.liked, 1, "取消收藏不能顺手清掉点赞");

  const unlike = await app.request(`/api/me/items/${item}`, { method: "PATCH", headers, body: JSON.stringify({ liked: false }) });
  assert.equal(unlike.status, 200);
  assert.equal(((await unlike.json()) as { liked: boolean }).liked, false);

  // 未登录访客：列表一律 liked: false
  const guestList = await app.request(`/api/items?limit=20&merge=0&category=like-api`);
  const guestItems = ((await guestList.json()) as { items: { id: number; liked: boolean }[] }).items;
  assert.equal(guestItems.find((entry) => entry.id === item)?.liked, false);
});

test("API：未登录不能点赞；批量 like/unlike 与 200 条上限不变", async () => {
  const item = makeItem("like-guest", 50);
  const anonymous = await app.request(`/api/me/items/${item}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ liked: true }),
  });
  assert.equal(anonymous.ok, false, "未登录必须被拒绝");
  const untouched = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM user_item_states WHERE item_id = ?", item);
  assert.equal(untouched?.n, 0, "被拒的请求不能留下状态行");

  const user = makeUser();
  const headers = { ...sessionHeaders(user), "content-type": "application/json" };
  const ids = Array.from({ length: 205 }, () => makeItem("like-batch", 50));
  const likedRows = () =>
    db.get<{ n: number }>("SELECT COUNT(*) AS n FROM user_item_states WHERE user_id = ? AND liked = 1", user)?.n;
  const anyStateRows = () =>
    db.get<{ n: number }>("SELECT COUNT(*) AS n FROM user_item_states WHERE user_id = ?", user)?.n;

  // 超限必须显式报错（审查 P2-6）：以前是 slice(0, 200) 之后照常执行并回 updated:200，
  // 调用方以为 250 条全生效、实际后 50 条被静默丢弃。现在 > 200 直接 400，且**一条都不写**。
  const overflow = await app.request("/api/me/items/batch", { method: "POST", headers, body: JSON.stringify({ ids, action: "like" }) });
  assert.equal(overflow.status, 400, "205 条超过上限必须返回 400，不能静默截断后返回 200");
  assert.equal(anyStateRows(), 0, "超限被拒的请求不能留下任何状态行（不是部分写入）");

  // 上限本身没变：恰好 200 条仍然成功，且 200 条全部落库。
  const exactly200 = ids.slice(0, 200);
  const liked = await app.request("/api/me/items/batch", { method: "POST", headers, body: JSON.stringify({ ids: exactly200, action: "like" }) });
  assert.equal(liked.status, 200);
  assert.deepEqual(await liked.json(), { ok: true, updated: 200 }, "恰好 200 条（上限）仍然成功");
  assert.equal(likedRows(), 200, "200 条必须全部落库");

  const unliked = await app.request("/api/me/items/batch", { method: "POST", headers, body: JSON.stringify({ ids: ids.slice(0, 3), action: "unlike" }) });
  assert.equal(unliked.status, 200);
  assert.equal(((await unliked.json()) as { updated: number }).updated, 3);
  assert.equal(likedRows(), 197, "取消 3 条后只剩 197 条已赞");

  // 批量现在整体包在 tx() 里（审查 P2-6）：中途一条失败 → 整体回滚，不留半写。
  // 用一个不存在的 item_id 让 FK 违例发生在「已经写过几条之后」，再确认前面那几条没留下痕迹。
  const before = likedRows();
  const missingId = 9_000_000_000;
  const partial = await app.request("/api/me/items/batch", {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [ids[3], ids[4], missingId], action: "unlike" }),
  });
  assert.ok(partial.status >= 400, `含不存在 id 的批量必须失败（不是「部分成功」），实际 ${partial.status}`);
  assert.equal(likedRows(), before, "批量里的写入必须整体回滚，不能留下前两条的半写");
});

test("个性化：只有点赞行为的用户会得到正向分类倍数（≤ 1.15）", () => {
  const user = makeUser();
  const liked = Array.from({ length: 12 }, () => makeItem("like-pref-game", 50));
  const other = Array.from({ length: 12 }, () => makeItem("like-pref-ai", 50));
  db.run(
    "INSERT INTO user_push_logs (user_id, kind, item_ids, text, count, ok, created_at) VALUES (?, 'digest', ?, '', ?, 1, ?)",
    user,
    JSON.stringify([...liked, ...other]),
    liked.length + other.length,
    iso(0),
  );
  for (const id of liked) setLiked(user, id, true);

  const multipliers = buildCategoryMultipliers(user);
  const game = multipliers.get("like-pref-game") ?? 1;
  assert.ok(game > 1, `被点赞的分类倍数应 > 1，实际 ${game}`);
  assert.ok(game <= MAX_MULTIPLIER, `倍数必须被钳制在 ${MAX_MULTIPLIER} 以内，实际 ${game}`);
  assert.ok((multipliers.get("like-pref-ai") ?? 1) < 1, "没有行为的分类相对被压低");
});
