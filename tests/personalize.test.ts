import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Hono } from "hono";

/**
 * P1 个性化重排（issue #18 第一阶段）。
 *
 * 口径：曝光位置来自 user_push_logs.item_ids 顺序，行为来自 user_item_states。
 * 这里把「无偏好必须逐条一致」放在最前面——它是这次改动唯一可能悄悄破坏现有列表的地方，
 * 其余用例验证倍数公式、钳制、位置权重、半衰期与排序稳定性。
 */

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const {
  MIN_MULTIPLIER,
  MAX_MULTIPLIER,
  behaviorWeight,
  buildCategoryMultipliers,
  parseExposureIds,
  positionWeight,
  reorderByPreference,
  timeDecay,
} = await import("../src/server/personalize.ts");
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
    900_000 + n,
    `personalize-${n}`,
    `rss-${n}`,
    now,
    now,
  );
  return Number(result.lastInsertRowid);
}

/** 标题用完全无关的单字词，避免跨源聚类把测试条目并成一簇 */
const WORDS = [
  "Zephyr", "Quasar", "Nimbus", "Orchard", "Lantern", "Compass", "Mercury", "Willow",
  "Falcon", "Basalt", "Coral", "Dune", "Ember", "Frost", "Glacier", "Harbor",
  "Indigo", "Jasper", "Kelp", "Lumen", "Meadow", "Nectar", "Onyx", "Prairie",
  "Ridge", "Summit", "Tundra", "Umber", "Vortex", "Walnut", "Xenon", "Yarrow",
];

function makeItem(category: string, score: number, publishedDaysAgo: number): number {
  const n = nextId();
  const published = iso(publishedDaysAgo);
  const result = db.run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, category, score, published_at, first_seen_at, last_seen_at)
     VALUES ('test-source', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    `ext-${n}`,
    `https://example.com/personalize/${n}`,
    `https://example.com/personalize/${n}`,
    `${WORDS[(n - 1) % WORDS.length]!}${n}`,
    category,
    score,
    published,
    published,
    published,
  );
  return Number(result.lastInsertRowid);
}

function pushLog(userId: number, ids: number[], daysAgo = 0): void {
  db.run(
    "INSERT INTO user_push_logs (user_id, kind, item_ids, text, count, ok, created_at) VALUES (?, 'digest', ?, '', ?, 1, ?)",
    userId,
    JSON.stringify(ids),
    ids.length,
    iso(daysAgo),
  );
}

function setState(
  userId: number,
  itemId: number,
  patch: { starred?: boolean; read?: boolean; hidden?: boolean; daysAgo?: number },
): void {
  const at = iso(patch.daysAgo ?? 0);
  db.run(
    `INSERT INTO user_item_states (user_id, item_id, hidden, starred, read_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, item_id) DO UPDATE SET hidden = excluded.hidden, starred = excluded.starred,
       read_at = excluded.read_at, updated_at = excluded.updated_at`,
    userId,
    itemId,
    patch.hidden ? 1 : 0,
    patch.starred ? 1 : 0,
    patch.read ? at : null,
    at,
  );
}

const multipliersFor = (userId: number) => buildCategoryMultipliers(userId, NOW);

/** 建 n 条同类条目（指定分类与分数） */
function makeItems(category: string, n: number, score = 50, daysAgo = 0): number[] {
  return Array.from({ length: n }, (_, i) => makeItem(category, score, daysAgo + i / 1000));
}

const plainItems = (...entries: Array<[number, string, number]>) =>
  entries.map(([id, category, score]) => ({ id, category, score }));
const keyOf = (item: { category: string; score: number }) => item;

test("无行为、无曝光：倍数为空，重排结果与原顺序逐条一致", () => {
  const noLogs = makeUser();
  assert.equal(multipliersFor(noLogs).size, 0, "没有推送日志时不能算出偏好");

  // 有曝光但一条行为都没有：全被压到同一下限，那不是偏好而是噪声
  const exposedOnly = makeUser();
  const game = makeItems("game", 12);
  const ai = makeItems("ai", 12);
  pushLog(exposedOnly, [...game, ...ai]);
  assert.equal(multipliersFor(exposedOnly).size, 0, "只有曝光、没有行为时必须保持 1.0");

  const list = plainItems([3, "game", 80], [1, "ai", 60], [2, "game", 40], [4, "pan", 30]);
  const before = list.map((item) => item.id);
  const reordered = reorderByPreference(list, new Map(), keyOf);
  assert.deepEqual(reordered.map((item) => item.id), before);
  assert.deepEqual(list.map((item) => item.id), before, "重排不得就地修改入参");
});

test("冷启动：曝光去重后 < 20 或分类样本 < 5 时不做个性化", () => {
  const tooFew = makeUser();
  const fewGame = makeItems("game", 10);
  const fewAi = makeItems("ai", 9);
  pushLog(tooFew, [...fewGame, ...fewAi]);
  setState(tooFew, fewGame[0]!, { starred: true });
  assert.equal(multipliersFor(tooFew).size, 0, "18 条曝光不足 20，应保持原顺序");

  // 两个大样本分类能算出偏好；第三类只有 4 条样本 → 保持 1.0（不出现在 Map 里）
  const smallCategory = makeUser();
  const game = makeItems("game", 10);
  const ai = makeItems("ai", 10);
  const pan = makeItems("pan", 4);
  pushLog(smallCategory, [...game, ...ai]);
  pushLog(smallCategory, pan);
  setState(smallCategory, game[0]!, { starred: true });
  for (const id of game.slice(1)) setState(smallCategory, id, { read: true });
  for (const id of ai) setState(smallCategory, id, { read: true });
  for (const id of pan) setState(smallCategory, id, { starred: true });
  const multipliers = multipliersFor(smallCategory);
  assert.ok(multipliers.has("game") && multipliers.has("ai"));
  assert.equal(multipliers.has("pan"), false, "样本 < 5 的分类必须保持 1.0");
});

test("偏好倍数钳制在 [0.85, 1.15]", () => {
  const userId = makeUser();
  const game = makeItems("game", 12);
  const ai = makeItems("ai", 12);
  pushLog(userId, game);
  pushLog(userId, ai);
  for (const id of game) setState(userId, id, { starred: true });
  for (const id of ai) setState(userId, id, { hidden: true });

  const multipliers = multipliersFor(userId);
  assert.equal(multipliers.get("game"), MAX_MULTIPLIER, "极端喜好也必须被钳到 1.15");
  assert.equal(multipliers.get("ai"), MIN_MULTIPLIER, "极端厌恶也必须被钳到 0.85");
  for (const value of multipliers.values()) {
    assert.ok(value >= 0.85 && value <= 1.15, `倍数越界：${value}`);
  }
});

test("位置权重：第 1 位曝光比第 12 位更能抬升偏好", () => {
  assert.equal(positionWeight(0), 1);
  assert.equal(positionWeight(11), 1 / 12);

  const build = (starPosition: number) => {
    const userId = makeUser();
    const game = makeItems("game", 12);
    const ai = makeItems("ai", 12);
    pushLog(userId, game);
    pushLog(userId, ai);
    setState(userId, game[starPosition]!, { starred: true });
    for (const id of game) if (id !== game[starPosition]) setState(userId, id, { read: true });
    for (const id of ai) setState(userId, id, { read: true });
    return multipliersFor(userId).get("game") ?? 1;
  };

  const early = build(0);
  const late = build(11);
  assert.ok(early > late + 0.1, `靠前曝光应明显抬高倍数（${early} vs ${late}）`);
  assert.ok(late < 1.1, `靠后曝光不应被当成强偏好（${late}）`);
});

test("同一类别只有「数量多」不产生虚高：全是已读时保持 1.0", () => {
  const userId = makeUser();
  const game = makeItems("game", 30);
  const ai = makeItems("ai", 6);
  pushLog(userId, [...game, ...ai]);
  for (const id of [...game, ...ai]) setState(userId, id, { read: true });
  assert.equal(multipliersFor(userId).size, 0, "同样的已读行为不应因为曝光更多而抬高");
});

test("同一条同时收藏 + 打开：行为权重取 1.0，不叠加成 1.2", () => {
  assert.equal(behaviorWeight({ starred: 1, read_at: iso(0), hidden: 0 }), 1);
  assert.equal(behaviorWeight({ starred: 0, read_at: iso(0), hidden: 0 }), 0.2);
  assert.equal(behaviorWeight({ starred: 0, read_at: null, hidden: 1 }), -0.5);
  assert.equal(behaviorWeight({ starred: 0, read_at: null, hidden: 0 }), 0);

  // 两个分类行为完全一致：收藏+打开 vs 只收藏 → 偏好必须相同（Map 为空 = 双方都是 1.0）
  const userId = makeUser();
  const game = makeItems("game", 12);
  const ai = makeItems("ai", 12);
  pushLog(userId, game);
  pushLog(userId, ai);
  setState(userId, game[0]!, { starred: true, read: true });
  setState(userId, ai[0]!, { starred: true });
  assert.equal(multipliersFor(userId).size, 0, "收藏+打开若被相加，两个分类的倍数就会分叉");
});

test("30 天半衰期：60 天前的收藏只剩约 1/4", () => {
  assert.equal(timeDecay(0), 1);
  assert.ok(Math.abs(timeDecay(30) - 0.5) < 1e-9);
  assert.ok(Math.abs(timeDecay(60) - 0.25) < 1e-9);

  const userId = makeUser();
  const stale = makeItems("game", 12);
  const fresh = makeItems("ai", 12);
  pushLog(userId, stale);
  pushLog(userId, fresh);
  setState(userId, stale[0]!, { starred: true, daysAgo: 60 });
  setState(userId, fresh[0]!, { starred: true });
  const multipliers = multipliersFor(userId);
  assert.equal(multipliers.get("game"), MIN_MULTIPLIER, "60 天前的收藏已被时间衰减吃掉");
  assert.equal(multipliers.get("ai"), MAX_MULTIPLIER);
});

test("hidden 降权生效：被关闭多的分类倍数 < 1", () => {
  const userId = makeUser();
  const game = makeItems("game", 12);
  const ai = makeItems("ai", 12);
  pushLog(userId, game);
  pushLog(userId, ai);
  for (const id of game) setState(userId, id, { hidden: true });
  for (const id of ai) setState(userId, id, { read: true });
  const multipliers = multipliersFor(userId);
  assert.ok((multipliers.get("game") ?? 1) < 1, "被关闭的分类必须降权");
  assert.ok((multipliers.get("ai") ?? 1) > 1);
});

test("重排稳定性：分数 × 倍数相同时保持原相对顺序", () => {
  const list = plainItems([1, "game", 60], [2, "ai", 60], [3, "game", 60], [4, "ai", 60]);
  const reordered = reorderByPreference(list, new Map([["game", 1.1]]), keyOf);
  assert.deepEqual(reordered.map((item) => item.id), [1, 3, 2, 4]);

  // 倍数缺失 / 分类为空的条目按 1.0 参与，且不与有倍数的类别互换同分位置
  const sparse = plainItems([7, "pan", 100], [8, "game", 100], [9, "game", 50]);
  assert.deepEqual(reorderByPreference(sparse, new Map([["game", 1.2]]), keyOf).map((item) => item.id), [8, 7, 9]);
});

test("曝光解析：同一次推送里的重复条目保留首次出现的位置", () => {
  assert.deepEqual(parseExposureIds("[7, 8, 7, 9, 8]"), [7, 8, 9]);
  assert.deepEqual(parseExposureIds("[]"), []);
  assert.deepEqual(parseExposureIds("not json"), []);
  assert.deepEqual(parseExposureIds('{"a":1}'), []);
});

/* ------------------------------------------------------------------ *
 * API 层：personal=1 只在登录用户且显式传参时生效
 * ------------------------------------------------------------------ */

function sessionHeaders(userId: number): Record<string, string> {
  const sid = `personalize-session-${nextId()}`;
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

async function itemIds(url: string, headers: Record<string, string> = {}): Promise<number[]> {
  const response = await app.request(url, { headers });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { items: Array<{ id: number }> };
  return body.items.map((item) => item.id);
}

test("API：登录用户无行为时 personal=1 与默认逐条一致；未登录时参数被忽略", async () => {
  const userId = makeUser();
  const headers = sessionHeaders(userId);
  // 用本用例专属分类，避免其它用例的条目混进列表（数据库是同一个内存库）
  const scope = "category=api-id-game,api-id-ai";
  for (let i = 0; i < 6; i += 1) makeItem(i % 2 === 0 ? "api-id-game" : "api-id-ai", 50 + i, i / 1000);

  const plain = await itemIds(`/api/items?limit=20&merge=0&${scope}`, headers);
  const personal = await itemIds(`/api/items?limit=20&merge=0&personal=1&${scope}`, headers);
  assert.ok(plain.length >= 6);
  assert.deepEqual(personal, plain, "没有偏好时 personal=1 不能改变任何顺序");

  const mergedPlain = await itemIds(`/api/items?limit=20&${scope}`, headers);
  const mergedPersonal = await itemIds(`/api/items?limit=20&personal=1&${scope}`, headers);
  assert.deepEqual(mergedPersonal, mergedPlain, "跨源合并路径同样必须逐条一致");

  // 未登录请求带 personal=1：没有可用的个人偏好，必须与不带参数完全一致
  const anonymousPlain = await itemIds(`/api/items?limit=20&merge=0&personal=1&${scope}`);
  const anonymousDefault = await itemIds(`/api/items?limit=20&merge=0&${scope}`);
  assert.deepEqual(anonymousPlain, anonymousDefault);
});

/** 有偏好（game）但分数更低（95 vs 100）的用户：只有 sort=score 时个性化才可能翻盘 */
function buildPreferenceUser(prefix: string) {
  const userId = makeUser();
  const headers = sessionHeaders(userId);
  const gameCat = `${prefix}-game`;
  const aiCat = `${prefix}-ai`;
  const game = makeItems(gameCat, 12, 95, 10);
  const ai = makeItems(aiCat, 12, 100, 1);
  pushLog(userId, [...game, ...ai]);
  setState(userId, game[0]!, { starred: true });
  for (const id of game.slice(1)) setState(userId, id, { read: true });
  for (const id of ai) setState(userId, id, { read: true });
  return { userId, headers, game, ai, scope: `category=${gameCat},${aiCat}` };
}

test("API：非按分数排序下 personal=1 与不带参数逐条一致", async () => {
  const { headers, scope } = buildPreferenceUser("api-noscore");
  for (const sort of [undefined, "newest", "oldest", "expiring", "price_asc"] as const) {
    const suffix = sort ? `&sort=${sort}` : "";
    const plain = await itemIds(`/api/items?limit=50&merge=0${suffix}&${scope}`, headers);
    const personal = await itemIds(`/api/items?limit=50&merge=0${suffix}&personal=1&${scope}`, headers);
    assert.deepEqual(personal, plain, `${sort ?? "默认"} 视图下 personal=1 不能改变任何顺序`);
  }
  // 合并路径同理：非 score 时不得重排这一页
  const mergedPlain = await itemIds(`/api/items?limit=50&sort=newest&${scope}`, headers);
  const mergedPersonal = await itemIds(`/api/items?limit=50&sort=newest&personal=1&${scope}`, headers);
  assert.deepEqual(mergedPersonal, mergedPlain);
});

test("API：sort=score 时 personal=1 生效，且不改条数与分页语义", async () => {
  const { headers, game, ai, scope } = buildPreferenceUser("api-score");

  const plain = await itemIds(`/api/items?limit=50&merge=0&sort=score&${scope}`, headers);
  const personal = await itemIds(`/api/items?limit=50&merge=0&sort=score&personal=1&${scope}`, headers);
  assert.deepEqual(plain, [...ai, ...game], "纯按分数时 ai(100) 在 game(95) 之前");
  assert.deepEqual(personal, [...game, ...ai], "个性化后偏好分类整体前移");
  assert.equal(personal.length, plain.length, "重排不能丢条目");
  assert.deepEqual(personal.slice().sort((a, b) => a - b), plain.slice().sort((a, b) => a - b));

  const page = await app.request(`/api/items?limit=5&merge=0&sort=score&personal=1&${scope}`, { headers });
  const body = (await page.json()) as { total: number; limit: number; offset: number; items: unknown[] };
  assert.equal(body.limit, 5);
  assert.equal(body.offset, 0);
  assert.equal(body.items.length, 5, "重排只作用于这一页，不改变 limit");
  assert.equal(body.total, 24, "total 仍然是召回总数，不受重排影响");

  const mergedPlain = await itemIds(`/api/items?limit=50&sort=score&${scope}`, headers);
  const mergedPersonal = await itemIds(`/api/items?limit=50&sort=score&personal=1&${scope}`, headers);
  assert.equal(mergedPlain[0], ai[0], "合并路径纯按分数时首条是 ai");
  assert.equal(mergedPersonal[0], game[0], "合并路径同样要应用个性化重排");
});

/* ------------------------------------------------------------------ *
 * 个人日报：候选集按偏好重排，条数 / 隐藏 / 屏蔽语义保持不变
 * ------------------------------------------------------------------ */

const { selectDailyDigestItems } = await import("../src/server/user-push.ts");
const { DEFAULT_SETTINGS } = await import("../src/server/push.ts");

/** 日报筛选全部放开，只留「候选集重排」这一条变量 */
const digestSettings = {
  ...DEFAULT_SETTINGS,
  maxAgeHours: 0,
  aiFallbackMode: "ignore_ai" as const,
  kinds: [],
  obtainModes: [],
  categories: [],
  maxPrice: null,
  dedupeByTitle: false,
};
const digestUser = (userId: number) => ({ userId, settings: digestSettings, useGlobalBlocks: false });

type DigestRow = {
  id: number;
  source_id: string;
  title: string;
  summary: string | null;
  url: string;
  category: string | null;
  kind: string | null;
  score: number;
  codes: string;
  price: number | null;
  is_free: number;
  obtain: string | null;
  expires_at: string | null;
  published_at: string | null;
  ai: string | null;
  canonical_id: number | null;
};

/** 与 user-push.ts 的候选查询同口径：按分数倒序召回 */
function digestRows(ids: number[]): DigestRow[] {
  return db.all<DigestRow>(
    `SELECT id, source_id, title, summary, url, category, kind, score, codes, price, is_free, obtain,
            expires_at, published_at, ai, canonical_id
       FROM items WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY score DESC, id ASC`,
    ...ids,
  );
}

test("个人日报：无偏好时候选顺序与截取条数与改动前逐条一致", () => {
  const user = makeUser();
  const low = makeItems("digest-plain-low", 8, 80);
  const high = makeItems("digest-plain-high", 8, 90);
  const rows = digestRows([...low, ...high]);
  const before = rows.map((row) => row.id);
  const picked = selectDailyDigestItems(digestUser(user), rows, 8);
  assert.deepEqual(picked.map((p) => p.row.id), before.slice(0, 8), "无偏好时必须保持原顺序原条数");
  assert.equal(picked.length, 8);
});

test("个人日报：有偏好时按 score×倍数重排，条数不变且上限仍是 12", () => {
  const { userId } = buildPreferenceUser("digest-personal");
  const scopeRows = digestRows(db.all<{ id: number }>("SELECT id FROM items WHERE category LIKE 'digest-personal-%'").map((r) => r.id));
  const picked = selectDailyDigestItems(digestUser(userId), scopeRows, 8);
  const ids = picked.map((p) => p.row.id);
  assert.equal(ids.length, 8, "重排不能改变条数");
  assert.equal(new Set(ids).size, ids.length, "重排不能引入重复条目");
  assert.ok(ids.every((id) => scopeRows.find((row) => row.id === id)?.category === "digest-personal-game"), "偏好分类（更低的原始分）必须整体前移");

  const capped = selectDailyDigestItems(digestUser(userId), scopeRows, 50);
  assert.equal(capped.length, 12, "候选集重排后仍按原来的 12 条上限截取");
});

test("个人日报：重排后隐藏与屏蔽条目仍被过滤", () => {
  const user = makeUser();
  const ids = makeItems("digest-filter", 12, 90);
  const rows = digestRows(ids);
  const hiddenId = rows[0]!.id;
  const blockedId = rows[1]!.id;
  setState(user, hiddenId, { hidden: true });
  db.run(
    "INSERT INTO user_block_rules (user_id, pattern, mode, scope, enabled, created_at) VALUES (?, ?, 'keyword', 'all', 1, ?)",
    user,
    rows[1]!.title,
    new Date().toISOString(),
  );

  const picked = selectDailyDigestItems(digestUser(user), rows, 12);
  const selected = picked.map((p) => p.row.id);
  assert.equal(selected.includes(hiddenId), false, "隐藏条目不能被重排捞回来");
  assert.equal(selected.includes(blockedId), false, "屏蔽条目不能被重排捞回来");
  assert.equal(selected.length, 10, "过滤后只剩 12 - 2 条");
  assert.deepEqual(selected, rows.map((row) => row.id).filter((id) => id !== hiddenId && id !== blockedId), "无偏好时过滤后的相对顺序也不变");
});
