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
  clearPersonalizeCache,
  MIN_MULTIPLIER,
  MAX_MULTIPLIER,
  behaviorWeight,
  buildCategoryMultipliers,
  parseExposureIds,
  positionWeight,
  reorderByPreference,
  SELFHOST_USER_ID,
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
  // 关闭必须压过「读过」：先点开再关掉是负反馈，不能因为 read_at 有值就变 +0.2
  assert.equal(behaviorWeight({ starred: 0, read_at: iso(0), hidden: 1 }), -0.5);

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

  // 自建模式（测试环境 SITE_MODE=selfhost）下未登录请求也会走个性化路径，
  // 但此时 items 上没有任何行为、也没有 digests 曝光，偏好为空 → 必须与不带参数完全一致。
  const anonymousPlain = await itemIds(`/api/items?limit=20&merge=0&personal=1&${scope}`);
  const anonymousDefault = await itemIds(`/api/items?limit=20&merge=0&${scope}`);
  assert.deepEqual(anonymousPlain, anonymousDefault, "自建模式无行为时 personal=1 不能改变顺序");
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


/* ------------------------------------------------------------------ *
 * 自建模式（selfhost）：没有登录用户，行为在 items 全局列、曝光在 digests
 * ------------------------------------------------------------------ */

/**
 * 自建模式的曝光来源：全局日报 item_ids（与个人推送日志无关）。
 *
 * 注意：多个用例共用同一个内存库，而 buildCategoryMultipliers 会把**所有** digests
 * 一起算进曝光池。所以每个用例开始前必须清掉此前遗留的 digests，
 * 否则前一个用例的曝光会稀释当前用例的偏好，导致倍数被抹平。
 */
function digestLog(ids: number[], daysAgo = 0): void {
  const at = iso(daysAgo);
  db.run(
    "INSERT INTO digests (date, item_ids, payload, created_at, kind) VALUES (?, ?, '{}', ?, 'daily')",
    at.slice(0, 10) + "-selfhost-" + nextId(),
    JSON.stringify(ids),
    at,
  );
}

/**
 * 每个自建用例开始前调用：清空曝光池 + 清掉偏好缓存。
 *
 * 两个必要动作：
 *   1. DELETE FROM digests —— buildCategoryMultipliers 会把所有 digests 一起算进曝光池，
 *      前一个用例遗留的曝光会稀释当前用例的偏好；且 digests.date 是主键，反复插入会冲突。
 *   2. clearPersonalizeCache() —— 偏好有 60s TTL + dbRevision 缓存，
 *      同一进程内连续调用会命中上一次的结果。
 */
/**
 * 自建用例的统一前置：清掉本文件自造的曝光与行为，再清偏好缓存。
 *
 * 契约：**本文件所有条目都必须走 makeItem()（source_id='test-source'）**。
 * 自建模式的曝光池是全部 digests、行为池是 items 全表，没有 user_id 能隔离；
 * 若有人往这个文件里插一条其它 source_id 的条目（例如走 ingestItems），
 * 它不会被清掉，会静默稀释后面每条用例的偏好。
 *
 * 缓存必须清：buildCategoryMultipliers 有 60s TTL + dbRevision 缓存，
 * 同一进程内连续调用会命中上一次的结果。
 */
function resetExposurePool(): void {
  db.run("DELETE FROM items WHERE source_id = 'test-source'");
  db.run("DELETE FROM user_item_states");
  db.run("DELETE FROM digests");
  clearPersonalizeCache();
}

/**
 * 自建模式的行为落点：items 全局列。
 *
 * 必须与 HTTP 写路径（routes.ts 的单条 PATCH 与 /api/items/batch）同口径：
 * 「用户关闭」同时写 status='ignored' 与 ignored_at；置回 active 时清掉 ignored_at。
 * 个性化只把「ignored + ignored_at 非空」认成用户负反馈——AI 审核队列把 review 改成 ignored
 * 时不写 ignored_at（那是机器的噪音判定）。只写 status 不写时间戳的夹具模拟的是 AI，不是用户，
 * 会让专门验证「用户关闭降权」的用例失真。
 */
function setItemBehavior(
  itemId: number,
  patch: { starred?: boolean; liked?: boolean; read?: boolean; ignored?: boolean; daysAgo?: number },
): void {
  const now = new Date().toISOString();
  if (patch.starred !== undefined) db.run("UPDATE items SET starred = ? WHERE id = ?", patch.starred ? 1 : 0, itemId);
  if (patch.liked !== undefined) db.run("UPDATE items SET liked = ? WHERE id = ?", patch.liked ? 1 : 0, itemId);
  if (patch.read !== undefined) db.run("UPDATE items SET read_at = ? WHERE id = ?", patch.read ? now : null, itemId);
  if (patch.ignored !== undefined) {
    db.run(
      "UPDATE items SET status = ?, ignored_at = ? WHERE id = ?",
      patch.ignored ? "ignored" : "active",
      patch.ignored ? now : null,
      itemId,
    );
  }
}

test("自建模式：items.liked 能算出偏好倍数（不依赖 user_item_states）", () => {
  resetExposurePool();
  // daysAgo 必须取近期：30 天半衰期下，300 天前的行为只剩 0.001，等于没有信号
  const liked = makeItems("sh-like-liked", 12, 90, 0);
  const other = makeItems("sh-like-other", 12, 95, 0);
  for (const id of liked) setItemBehavior(id, { liked: true });
  digestLog([...liked, ...other]);

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  const likedMultiplier = multipliers.get("sh-like-liked");
  assert.ok(likedMultiplier !== undefined, "被点赞的分类必须拿到倍数");
  assert.ok(likedMultiplier! > 1, "点赞多的分类倍数应 > 1");
  assert.ok(multipliers.get("sh-like-other") === undefined || multipliers.get("sh-like-other")! < 1, "没有行为的分类不能被抬高");
});

test("自建模式：items.status='ignored' 视同 hidden 降权", () => {
  resetExposurePool();
  const ignored = makeItems("sh-ign-ignored", 12, 90, 0);
  const kept = makeItems("sh-ign-kept", 12, 95, 0);
  for (const id of ignored) setItemBehavior(id, { ignored: true });
  for (const id of kept) setItemBehavior(id, { liked: true });
  digestLog([...ignored, ...kept]);

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  const ignoredMultiplier = multipliers.get("sh-ign-ignored");
  assert.ok(ignoredMultiplier !== undefined, "被关闭的分类应产生倍数");
  assert.ok(ignoredMultiplier! < 1, "被关闭的分类倍数应 < 1");
});

test("自建模式：先点开再关闭的类别必须降权，而不是被当成『读过』抬高", () => {
  resetExposurePool();
  const dropped = makeItems("sh-ign-dropped", 12, 90, 0);
  const kept = makeItems("sh-ign-kept", 12, 95, 0);
  // 最常见的负反馈路径：点开看过（read_at 有值），然后判定不想要、关掉（status=ignored）
  for (const id of dropped) setItemBehavior(id, { read: true, ignored: true });
  for (const id of kept) setItemBehavior(id, { read: true });
  digestLog([...dropped, ...kept]);

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  const droppedMultiplier = multipliers.get("sh-ign-dropped");
  assert.ok(droppedMultiplier !== undefined, "被关闭的分类应产生倍数");
  assert.ok(droppedMultiplier! < 1, `读了又关掉必须降权，实际 ${droppedMultiplier}`);
  assert.ok((multipliers.get("sh-ign-kept") ?? 1) > 1, "只是读过的分类仍然算正信号");
});

test("自建模式：只有负反馈（关掉不想看的）时也必须降权", () => {
  resetExposurePool();
  // 自建站最典型的用法：日报里关掉不感兴趣的分类，一条正行为都没有。
  // 旧实现会把全局均值算成负数、再被 MIN_BASELINE 兜底，所有分类一起撞下限 → 判「无区分度」→ 静默失效。
  const dropped = makeItems("sh-neg-dropped", 12, 90, 0);
  const neutral = makeItems("sh-neg-neutral", 12, 95, 0);
  for (const id of dropped) setItemBehavior(id, { ignored: true });
  digestLog([...dropped, ...neutral]);

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.ok(multipliers.size > 0, "纯负反馈也必须算出偏好，不能静默返回空");
  assert.ok((multipliers.get("sh-neg-dropped") ?? 1) < 1, "被关闭的分类必须降权");
  assert.equal(multipliers.get("sh-neg-neutral") ?? 1, 1, "零行为的分类停在 1.0，不被一起压低");
});

test("自建模式：只有一个分类攒够样本时，其它分类仍按 1.0 参与区分度", () => {
  resetExposurePool();
  // 低频自建站很容易落在「只有一个大分类达标」的档位：
  // 旧实现把未达标的分类整段跳过，于是 lowest/highest 只反映一个分类 → 误判「全部相同」→ 返回空 Map。
  const big = makeItems("sh-only-big", 8, 90, 0);
  const small1 = makeItems("sh-only-s1", 4, 95, 0);
  const small2 = makeItems("sh-only-s2", 4, 95, 0);
  const small3 = makeItems("sh-only-s3", 4, 95, 0);
  for (const id of big) setItemBehavior(id, { liked: true });
  digestLog([...big, ...small1, ...small2, ...small3]);

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.ok(multipliers.size > 0, "单个分类达标时也要能算出偏好");
  assert.ok((multipliers.get("sh-only-big") ?? 1) > 1, "达标的偏好分类应被抬高");
});

test("自建模式：行为时间按 liked_at / ignored_at 算，不拿条目入库时间顶替", () => {
  resetExposurePool();
  // 条目 200 天前入库（first_seen_at 很旧），但点赞刚发生
  const fresh = makeItems("sh-time-fresh", 12, 90, 200);
  const other = makeItems("sh-time-other", 12, 95, 200);
  const now = new Date().toISOString();
  for (const id of fresh) {
    db.run("UPDATE items SET liked = 1, liked_at = ? WHERE id = ?", now, id);
  }
  digestLog([...fresh, ...other]);

  const freshMultiplier = buildCategoryMultipliers(SELFHOST_USER_ID).get("sh-time-fresh");
  assert.ok(freshMultiplier !== undefined, "刚点的赞必须能算出偏好");
  // 若错用 first_seen_at（200 天前）当行为时间，衰减到 0.0098，该分类会被压到下限
  assert.ok(freshMultiplier! > 1, `更新时间戳必须让新鲜点赞保持正向，实际 ${freshMultiplier}`);
});

test("自建模式：即使有登录用户，曝光也只认 digests（站点形态决定曝光源）", () => {
  resetExposurePool();
  const userId = makeUser();
  const game = makeItems("sh-login-game", 12, 90, 0);
  const ai = makeItems("sh-login-ai", 12, 95, 0);
  // 登录用户的行为在 user_item_states（与公开站一致）
  for (const id of game) {
    db.run(
      `INSERT INTO user_item_states (user_id, item_id, hidden, starred, liked, read_at, updated_at) VALUES (?, ?, 0, 1, 0, NULL, ?)
       ON CONFLICT(user_id, item_id) DO UPDATE SET starred = 1, updated_at = excluded.updated_at`,
      userId, id, new Date().toISOString(),
    );
  }
  // 曝光只在 digests（自建站的日报）；user_push_logs 是空的——自建站从不写它
  digestLog([...game, ...ai]);

  // 显式传 exposuresFromDigests=true：这正是 routes 在 selfhost 下的调用口径
  const multipliers = buildCategoryMultipliers(userId, Date.now(), true);
  assert.ok(multipliers.get("sh-login-game") !== undefined, "自建站已登录时个性化必须生效");
  assert.ok(multipliers.get("sh-login-game")! > 1, "收藏过的分类应被抬高");

  // 反证：若误按「有 userId 就读 user_push_logs」，同一批数据算不出任何偏好
  clearPersonalizeCache();
  assert.equal(buildCategoryMultipliers(userId, Date.now(), false).size, 0, "user_push_logs 为空时不能算出偏好");
});

test("自建模式：ignored_at 决定负反馈的时间，不用入库时间或 read_at 顶替", () => {
  resetExposurePool();
  // 两个分类的条目都是 200 天前入库、200 天前读过；
  // 区别只在「关闭」的时间：fresh 是刚关的，stale 是 200 天前关的。
  // 用 ignored_at 时 fresh 的负反馈强、stale 已衰减到近乎中性 → fresh 必须比 stale 更被压低。
  // 若实现退回 first_seen_at（两者都是 200 天前），两类会被算成同一个数 →
  // 无区分度 → 返回空 Map（这条断言会以「undefined」失败，从而抓住回归）。
  const fresh = makeItems("sh-ign-time-fresh", 12, 90, 200);
  const stale = makeItems("sh-ign-time-stale", 12, 95, 200);
  const old = iso(200);
  const now = new Date().toISOString();
  for (const id of fresh) {
    db.run("UPDATE items SET status = 'ignored', ignored_at = ?, read_at = ? WHERE id = ?", now, old, id);
  }
  for (const id of stale) {
    db.run("UPDATE items SET status = 'ignored', ignored_at = ?, read_at = ? WHERE id = ?", old, old, id);
  }
  digestLog([...fresh, ...stale]);

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  const freshMultiplier = multipliers.get("sh-ign-time-fresh");
  const staleMultiplier = multipliers.get("sh-ign-time-stale") ?? 1;
  assert.ok(freshMultiplier !== undefined, "刚关闭的分类必须产生倍数");
  assert.ok(freshMultiplier! < staleMultiplier, `刚关闭应比 200 天前关闭压得更低（${freshMultiplier} vs ${staleMultiplier}）`);
});

test("自建模式：starred_at 决定收藏的时间，不用入库时间或 read_at 顶替", () => {
  resetExposurePool();
  // 同样的构型换成收藏：条目 200 天前入库、200 天前读过，收藏刚刚发生。
  const fresh = makeItems("sh-star-time", 12, 90, 200);
  const neutral = makeItems("sh-star-time-other", 12, 95, 0);
  const old = iso(200);
  const now = new Date().toISOString();
  for (const id of fresh) {
    db.run("UPDATE items SET starred = 1, starred_at = ?, read_at = ? WHERE id = ?", now, old, id);
  }
  digestLog([...fresh, ...neutral]);

  const multiplier = buildCategoryMultipliers(SELFHOST_USER_ID).get("sh-star-time");
  assert.ok(multiplier !== undefined, "被收藏的分类必须产生倍数");
  // 用 starred_at（刚发生，衰减≈1）时该分类的加权均值明显高于全局；若退回 first_seen_at/read_at（200 天前，
  // 衰减≈0.01），均值会被压到接近 0，倍数掉到下限 0.85 附近。1.05 足够把两种实现分开。
  assert.ok(multiplier! > 1.05, `刚收藏的正反馈必须保持为正向，实际 ${multiplier}`);
  assert.notEqual(multiplier, MIN_MULTIPLIER);
});

test("自建模式：只从 digests 取曝光，user_push_logs 里的记录不影响结果", () => {
  resetExposurePool();
  // 造一个真实用户，把曝光写进 user_push_logs（公开站路径）
  const userId = makeUser();
  const game = makeItems("sh-src-game", 12, 90, 0);
  const ai = makeItems("sh-src-ai", 12, 95, 0);
  pushLog(userId, [...game, ...ai]);
  for (const id of game) {
    db.run(
      `INSERT INTO user_item_states (user_id, item_id, hidden, starred, read_at, updated_at) VALUES (?, ?, 0, 1, NULL, ?)
       ON CONFLICT(user_id, item_id) DO UPDATE SET starred = 1, updated_at = excluded.updated_at`,
      userId, id, new Date().toISOString(),
    );
  }

  // 自建哨兵只认 digests；此时没有 digests 记录，因此拿不到倍数
  const selfhostMultipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.equal(selfhostMultipliers.get("sh-src-game"), undefined, "自建模式不能读 user_push_logs 的曝光");

  // 同一批数据补上 digests 曝光后，自建模式才算出倍数
  for (const id of game) setItemBehavior(id, { starred: true });
  digestLog([...game, ...ai]);
  const after = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.ok(after.get("sh-src-game") !== undefined, "补上 digests 曝光后自建模式应生效");
});

test("自建模式：HTTP PATCH 点赞真的写进 items.liked / liked_at，列表带出，并驱动个性化", async () => {
  resetExposurePool();
  // 这条用例专门钉住「写路径」：上面的用例都用 SQL 直接改列，
  // 把 PATCH 里的 liked 分支整块删掉也不会红（评审实测过）。
  const liked = makeItems("sh-api-write-liked", 12, 90, 0);
  const other = makeItems("sh-api-write-other", 12, 99, 0);
  digestLog([...liked, ...other]);

  const patch = await app.request(`/api/items/${liked[0]}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ liked: true }),
  });
  assert.equal(patch.status, 200);
  const first = liked[0]!;
  const row = db.get<{ liked: number; liked_at: string | null }>("SELECT liked, liked_at FROM items WHERE id = ?", first)!;
  assert.equal(row.liked, 1, "PATCH 必须把 liked 写进 items");
  assert.ok(row.liked_at, "PATCH 必须同时写行为时间戳，否则个性化拿入库时间衰减");

  // 列表必须带出 liked（LIST_COLUMNS 少了这一列前端永远显示未赞）
  const list = (await (await app.request(`/api/items?limit=24&merge=0&category=sh-api-write-liked`)).json()) as {
    items: { id: number; liked: boolean }[];
  };
  assert.equal(list.items.find((item) => item.id === liked[0])?.liked, true, "列表必须带出自建站的点赞状态");

  // 反向：取消赞后同一列要落回 0
  const unlike = await app.request(`/api/items/${liked[0]}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ liked: false }),
  });
  assert.equal(unlike.status, 200);
  assert.equal(db.get<{ liked: number }>("SELECT liked FROM items WHERE id = ?", first)!.liked, 0);

  // 再全部点上，确认 HTTP 写入能驱动个性化倍数
  for (const id of liked) {
    await app.request(`/api/items/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ liked: true }),
    });
  }
  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.ok((multipliers.get("sh-api-write-liked") ?? 1) > 1, "通过 HTTP 写入的点赞必须能算出偏好");
});

test("自建模式：HTTP 写入的 starred_at / ignored_at 都会被落库（批量关闭也写）", async () => {
  resetExposurePool();
  const ids = makeItems("sh-api-stamp", 3, 90, 0);
  const json = { "content-type": "application/json" };

  const starred = await app.request(`/api/items/${ids[0]}`, { method: "PATCH", headers: json, body: JSON.stringify({ starred: true }) });
  assert.equal(starred.status, 200);
  const starredRow = db.get<{ starred: number; starred_at: string | null }>("SELECT starred, starred_at FROM items WHERE id = ?", ids[0]!)!;
  assert.equal(starredRow.starred, 1);
  assert.ok(starredRow.starred_at, "收藏要落 starred_at，否则个性化按入库时间衰减");

  const ignored = await app.request(`/api/items/${ids[1]}`, { method: "PATCH", headers: json, body: JSON.stringify({ status: "ignored" }) });
  assert.equal(ignored.status, 200);
  assert.ok(
    db.get<{ ignored_at: string | null }>("SELECT ignored_at FROM items WHERE id = ?", ids[1]!)!.ignored_at,
    "单条关闭要落 ignored_at",
  );

  // 批量关闭走另一条写入路径（/api/items/batch），同样必须写 ignored_at
  const batch = await app.request("/api/items/batch", { method: "POST", headers: json, body: JSON.stringify({ ids: [ids[2]], action: "ignore" }) });
  assert.equal(batch.status, 200);
  assert.ok(
    db.get<{ ignored_at: string | null }>("SELECT ignored_at FROM items WHERE id = ?", ids[2]!)!.ignored_at,
    "批量关闭也要落 ignored_at",
  );
});

test("自建模式：API 未登录 + personal=1 且 items 有行为时真正重排", async () => {
  resetExposurePool();
  // 两类各 12 条（共 24 条曝光，越过 MIN_EXPOSURE_ITEMS=20 冷启动门槛），
  // limit 给足 24 保证两类都完整出现在结果里
  const liked = makeItems("sh-api-liked", 12, 90, 0);
  const other = makeItems("sh-api-other", 12, 99, 0);
  for (const id of liked) setItemBehavior(id, { liked: true });
  digestLog([...liked, ...other]);

  const scope = "category=sh-api-liked,sh-api-other";
  const url = (personal: boolean) =>
    `/api/items?limit=24&merge=0&sort=score${personal ? "&personal=1" : ""}&${scope}`;

  const plain = await itemIds(url(false));
  const personal = await itemIds(url(true));
  assert.equal(personal.length, plain.length, "重排不能改变条数");
  assert.deepEqual([...personal].sort((a, b) => a - b), [...plain].sort((a, b) => a - b), "重排不能增删条目");

  // 原始分更低(90)但被点赞的分类应上浮到原始分更高(99)的分类前面
  const firstLiked = personal.findIndex((id) => liked.includes(id));
  const firstOther = personal.findIndex((id) => other.includes(id));
  assert.ok(firstLiked >= 0, "结果里应包含被点赞的分类");
  assert.ok(firstOther >= 0, "结果里应包含另一分类");
  assert.ok(firstLiked < firstOther, "被点赞的分类应整体前移");
  // 对照组：不带 personal 时高分分类在前
  const plainFirstLiked = plain.findIndex((id) => liked.includes(id));
  const plainFirstOther = plain.findIndex((id) => other.includes(id));
  assert.ok(plainFirstOther < plainFirstLiked, "不带 personal 时应按原始分排序");
});
/* ------------------------------------------------------------------ *
 * 审查修复回归
 *   P1-5：AI 置 ignored（不写 ignored_at）不是用户负反馈
 *   P1-6：ignored 档的时间兜底不借用 read_at（与 starred/liked 档刻意不对称）
 *   P1-4：自建站匿名期写进 items 的行为，登录后仍参与个性化（items 列 ∪ user_item_states）
 * ------------------------------------------------------------------ */

test("自建模式（P1-5）：老库三列全 NULL 的 ignored 与 AI 置 ignored 都不产生负反馈", () => {
  resetExposurePool();
  // v43 之前的老库形态：starred_at / liked_at / ignored_at 三列全为 NULL。
  // 此时「用户关闭」与「AI 噪音判定」在库里长得一样，都只有 status='ignored'。
  // 口径：负反馈只认 status='ignored' AND ignored_at IS NOT NULL（AI 审核置 ignored 不写时间戳，
  // 见 enrich/ai-queue.ts），所以这两类行一律不算用户负反馈。
  // 旧实现把 status='ignored' 无条件当 hidden，并按 COALESCE(ignored_at, read_at, first_seen_at)
  // 借用 read_at：一条「200 天前入库、刚读过、被置 ignored」的条目会被当成刚关闭 → 分类压到 0.85。
  //
  // 审查 P0-A 之后还多一条硬约束：这类行**也不许借 read_at 变成 +0.2 正反馈**。
  // 「先点开再关掉」是关闭的常见路径、read_at 几乎必非空，旧实现让它们掉进 ELSE read_at
  // → 被反复关闭的分类反而被抬到 1.15（方向反转，实测 1.15 vs 0.85）。
  // 现在 read_at 列对 status='ignored' 一律投影成 NULL、行为时间也只认 ignored_at，
  // 这类行因此退化成「无行为」。
  //
  // 构型：三类交错曝光（位置分布一致），弱正反馈档(+0.2)与真负反馈档(-0.5)各给一个参照。
  // 这时 globalMean 为负、走「最强信号」基线，零行为的分类恰好停在 1.0 而不是被推到下限，
  // 「老库关闭 == 没有任何反馈」才能用一个精确的等号钉住（而不是 a===b 这种一起变也成立的空断言）。
  const read = makeItems("sh-old-read", 12, 90, 200);
  const oldIgnored = makeItems("sh-old-ignored", 12, 95, 200);
  const closed = makeItems("sh-old-closed", 12, 92, 200);
  const now = new Date().toISOString();
  for (const id of read) db.run("UPDATE items SET read_at = ? WHERE id = ?", now, id);
  for (const id of oldIgnored) db.run("UPDATE items SET status = 'ignored', read_at = ? WHERE id = ?", now, id);
  for (const id of closed) db.run("UPDATE items SET status = 'ignored', ignored_at = ? WHERE id = ?", now, id);
  const interleaved: number[] = [];
  for (let i = 0; i < 12; i += 1) interleaved.push(read[i]!, oldIgnored[i]!, closed[i]!);
  digestLog(interleaved);

  const oldDb = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.equal(
    oldDb.get("sh-old-ignored") ?? 1,
    1,
    `老库 ignored（ignored_at NULL）既不能算负反馈、也不能借 read_at 拿 +0.2（实际：${JSON.stringify([...oldDb])}）`,
  );
  assert.ok((oldDb.get("sh-old-read") ?? 1) > 1, "非 ignored 的『只读过』仍然是 +0.2 弱正反馈");
  assert.equal(oldDb.get("sh-old-closed"), MIN_MULTIPLIER, "ignored_at 非空的关闭仍然是强负反馈");

  // 同一形态换成「AI 刚把 review 判成 ignored」：用户没有任何行为 → 同样必须是空 Map。
  resetExposurePool();
  const aiIgnored = makeItems("sh-ai-ignored", 12, 90, 0);
  const plain = makeItems("sh-ai-plain", 12, 95, 0);
  for (const id of aiIgnored) db.run("UPDATE items SET status = 'ignored' WHERE id = ?", id);
  digestLog([...aiIgnored, ...plain]);

  const ai = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.equal(ai.size, 0, `AI 置 ignored 不是用户偏好，不得产生倍数（实际：${JSON.stringify([...ai])}）`);
});

test("自建模式（P1-6）：老库 ignored 的时间不借 read_at、ignored_at 非空时按它衰减；收藏档保留借用", () => {
  resetExposurePool();
  // 第一段（时间维度）：两类老库 ignored 行的 read_at 相差 200 天。
  // 若时间兜底借了 read_at，两类会因衰减不同而分叉（旧的 ELSE read_at 实现里
  // 「刚读过」那类拿 +0.2 新鲜正反馈、「200 天前读过」那类拿 +0.002 的残余正反馈）；
  // 现在 ignored 档只认 ignored_at（NULL 就留空），两类都退化成「无行为」，
  // 无论 read_at 新旧都停在 1.0 —— 这正是「不借用 read_at」的可观测后果。
  // 第三类是真负反馈，把计算推到负支（零行为分类=1.0 而不是被推到下限，见 R1 用例）。
  const freshRead = makeItems("sh-p16-readnow", 12, 90, 200);
  const staleRead = makeItems("sh-p16-readold", 12, 95, 200);
  const closed = makeItems("sh-p16-closed", 12, 92, 200);
  const now = new Date().toISOString();
  const oldReadAt = iso(200);
  for (const id of freshRead) db.run("UPDATE items SET status = 'ignored', read_at = ? WHERE id = ?", now, id);
  for (const id of staleRead) db.run("UPDATE items SET status = 'ignored', read_at = ? WHERE id = ?", oldReadAt, id);
  for (const id of closed) db.run("UPDATE items SET status = 'ignored', ignored_at = ? WHERE id = ?", now, id);
  const interleaved: number[] = [];
  for (let i = 0; i < 12; i += 1) interleaved.push(freshRead[i]!, staleRead[i]!, closed[i]!);
  digestLog(interleaved);

  const timeIsolation = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.equal(
    timeIsolation.get("sh-p16-readnow") ?? 1,
    1,
    `老库 ignored 行不得因 read_at 是刚才就拿到 +0.2（实际：${JSON.stringify([...timeIsolation])}）`,
  );
  assert.equal(timeIsolation.get("sh-p16-readold") ?? 1, 1, "read_at 是 200 天前也一样：ignored 档根本不看 read_at");
  assert.equal(timeIsolation.get("sh-p16-closed"), MIN_MULTIPLIER, "ignored_at 非空的关闭仍按 ignored_at 落负反馈");
  // 反证：若 ignored 档的时间退回借用 read_at（旧的 ELSE read_at / COALESCE(ignored_at, read_at, ...)），
  // 「刚读过」那类会拿到新鲜的 +0.2、而「200 天前读过」只会拿到 +0.002，
  // 两者分叉 → timeIsolation 里同时出现 0.85 / 1.15 / 1.0 三档之外的值，上面两个等号断言必然红。
  assert.equal(
    [...timeIsolation.keys()].sort().join(","),
    "sh-p16-closed",
    `只有真关闭的分类该进 Map，历史关闭必须整体停在 1.0（实际：${JSON.stringify([...timeIsolation])}）`,
  );

  // ignored_at 非空时按它衰减：200 天前关的几乎中性，刚才关的落下限（不能改用 read_at）。
  resetExposurePool();
  const stale = makeItems("sh-ign-time-stale", 12, 90, 200);
  const fresh = makeItems("sh-ign-time-fresh", 12, 95, 200);
  const old = iso(200);
  // 两类 read_at 都是「刚才」：旧实现若借 read_at，两类会算成同一个数（无区分度 → 空 Map）。
  for (const id of stale) db.run("UPDATE items SET status = 'ignored', ignored_at = ?, read_at = ? WHERE id = ?", old, now, id);
  for (const id of fresh) db.run("UPDATE items SET status = 'ignored', ignored_at = ?, read_at = ? WHERE id = ?", now, now, id);
  digestLog([...stale, ...fresh]);

  const ignored = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.equal(ignored.get("sh-ign-time-fresh"), MIN_MULTIPLIER, "刚关闭的负反馈必须落在下限 0.85");
  assert.ok(
    (ignored.get("sh-ign-time-stale") ?? 1) > 0.99,
    `很久以前关掉的必须按 ignored_at 衰减到中性，实际 ${ignored.get("sh-ign-time-stale")}`,
  );

  // 刻意的不对称（P1-6 明确保留）：收藏档的 starred_at 为 NULL 时仍然借用 read_at——对正反馈有利。
  resetExposurePool();
  const starred = makeItems("sh-star-borrow", 12, 90, 200);
  const readOnly = makeItems("sh-star-borrow-other", 12, 95, 200);
  for (const id of starred) db.run("UPDATE items SET starred = 1, read_at = ? WHERE id = ?", now, id);
  for (const id of readOnly) db.run("UPDATE items SET read_at = ? WHERE id = ?", now, id);
  digestLog([...starred, ...readOnly]);

  const starredMultipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.ok(
    (starredMultipliers.get("sh-star-borrow") ?? 1) > 1,
    "starred_at 为 NULL 时收藏档借用 read_at 拿到正反馈（刻意保留的不对称）",
  );
  assert.notEqual(starredMultipliers.get("sh-star-borrow"), MIN_MULTIPLIER);
});

test("自建模式（P1-4）：匿名期写进 items 的行为在登录后仍参与个性化（并集，冲突以用户行为为准）", () => {
  resetExposurePool();
  // 写侧按登录态分流：匿名期 PATCH 落 items 全局列，登录后落 /api/me → user_item_states。
  // 读侧必须取并集，否则站长匿名攒的偏好在建号登录后全部消失（旧实现：登录口径返回空 Map）。
  const anon = makeItems("sh-union-anon", 12, 90, 0);
  const other = makeItems("sh-union-other", 12, 95, 0);
  for (const id of anon) setItemBehavior(id, { liked: true }); // 匿名期点赞 → items.liked
  digestLog([...anon, ...other]);

  const anonMultipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.ok((anonMultipliers.get("sh-union-anon") ?? 1) > 1, "匿名口径（哨兵 0）应能算出点赞偏好");

  const userId = makeUser();
  // routes 在 selfhost 下正是这么传的：真实 userId + allowDigestFallback=true
  const loggedIn = buildCategoryMultipliers(userId, Date.now(), true);
  assert.ok(loggedIn.size > 0, "登录后不能因为 user_item_states 为空就把匿名期偏好整个丢掉");
  assert.ok(
    (loggedIn.get("sh-union-anon") ?? 1) > 1,
    `匿名期点赞的分类在登录后仍应被抬高，实际 ${loggedIn.get("sh-union-anon")}`,
  );

  // 反证：公开站口径（allowDigestFallback=false）没有个人推送日志 → 仍然算不出偏好。
  clearPersonalizeCache();
  assert.equal(buildCategoryMultipliers(userId, Date.now(), false).size, 0, "公开站口径不得被并集改动影响");

  // 冲突裁决：同一批条目匿名期点过赞（items.liked=1），登录后用户把它们关掉了（user_item_states.hidden=1）。
  resetExposurePool();
  const kept = makeItems("sh-union-kept", 12, 85, 0);
  const conflict = makeItems("sh-union-conflict", 12, 92, 0);
  const liked = makeItems("sh-union-liked", 12, 88, 0);
  for (const id of liked) setItemBehavior(id, { liked: true });
  for (const id of conflict) {
    setItemBehavior(id, { liked: true }); // 匿名期：items 全局列
    setState(userId, id, { hidden: true }); // 登录后：user_item_states → 以它为准
  }
  for (const id of kept) setItemBehavior(id, { starred: true });
  // 三类交错曝光：digests 是**有序** item_ids，位置越靠前权重越高（positionWeight 1, 1/2, 1/3…）。
  // 若按「整类连续」拼接，三类的位置分布会不同，负基线一侧会把位置靠后的分类整体压低，
  // 把「并集裁决」这件事和「曝光位置权重」混在一起（评审 P2-b 记过同样现象）。
  const interleaved: number[] = [];
  for (let i = 0; i < 12; i += 1) interleaved.push(kept[i]!, conflict[i]!, liked[i]!);
  digestLog(interleaved);

  clearPersonalizeCache();
  const union = buildCategoryMultipliers(userId, Date.now(), true);
  assert.ok((union.get("sh-union-kept") ?? 1) > 1, "匿名期收藏仍应被抬高");
  assert.ok((union.get("sh-union-liked") ?? 1) > 1, "匿名期点赞仍应被抬高");
  assert.ok(
    (union.get("sh-union-conflict") ?? 1) < 1,
    `两处冲突时以 user_item_states 为准：登录后关闭过的分类必须降权，实际 ${union.get("sh-union-conflict")}`,
  );
});

/* ------------------------------------------------------------------ *
 * 第二轮审查 P0-A：老库历史关闭不得反转成正反馈
 * ------------------------------------------------------------------ */

/**
 * 老库形态（v43 之前升级上来的库）：v43 加 ignored_at 列时不补历史行，
 * 所以「用户亲手关闭」的条目 status='ignored' 而 ignored_at 为 NULL。
 *
 * 修复前（HEAD cb2aeb1）的实测方向反转：
 *   被反复关闭的分类 1.15、从未碰过的分类 0.85 —— 用户最讨厌的类别被抬到最高分。
 * 修复后：read_at 列对 status='ignored' 一律投影成 NULL，行为时间也只认 ignored_at，
 *   这类行退化成「无行为」（权重 0），不再拿 READ_WEIGHT=+0.2 的正反馈。
 *
 * 这里用**可比较的一对**钉住方向，而不是只断言「返回空 Map」：
 * 「关闭分类的倍数不得高于从未碰过的分类」就是 P0-A 的原话，
 * 任何让关闭行重新拿到正反馈的实现都会立刻违反它。
 */
test("自建模式（P0-A）：老库历史关闭（ignored_at NULL）不得反转成正反馈，方向必须回到「不高于从未碰过」", () => {
  resetExposurePool();
  // 三类交错曝光：位置权重分布一致，把「位置」这个变量排除掉。
  const histClosed = makeItems("p0a-hist-closed", 12, 90, 0);
  const untouched = makeItems("p0a-untouched", 12, 95, 0);
  const starred = makeItems("p0a-starred", 12, 92, 0);
  const now = new Date().toISOString();
  // 老库关闭：先点开再关掉 → read_at 一定有值（这正是旧实现拿 +0.2 的路径）
  for (const id of histClosed) db.run("UPDATE items SET status = 'ignored', read_at = ? WHERE id = ?", now, id);
  for (const id of starred) db.run("UPDATE items SET starred = 1, starred_at = ? WHERE id = ?", now, id);
  const interleaved: number[] = [];
  for (let i = 0; i < 12; i += 1) interleaved.push(histClosed[i]!, untouched[i]!, starred[i]!);
  digestLog(interleaved);

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  const closedMultiplier = multipliers.get("p0a-hist-closed") ?? 1;
  const untouchedMultiplier = multipliers.get("p0a-untouched") ?? 1;
  // 第一层：方向。修复前 hist-closed=1.15（正反馈）而 untouched=0.85 → 这里立刻红。
  assert.ok(
    closedMultiplier <= untouchedMultiplier,
    `方向不能反转：老库历史关闭(${closedMultiplier}) 不得高于从未碰过(${untouchedMultiplier})；实际 ${JSON.stringify([...multipliers])}`,
  );
  assert.notEqual(
    closedMultiplier,
    MAX_MULTIPLIER,
    "历史关闭绝不能撞上限：那正是修复前 1.15 的方向反转形态",
  );
  assert.ok((multipliers.get("p0a-starred") ?? 1) > 1, "同一批数据里的真收藏仍然要被抬高（证明不是整体失效）");

  // 第二层：精确等号。正支（globalMean>0）里零行为分类会被压到下限 0.85，
  // 「退化=无行为」在正支里看不出区别；补一个真负反馈分类把计算推到负支，
  // 那里零行为分类恰好停在 1.0（R1 用例记录的断点），于是「历史关闭 == 从未碰过 == 1.0」
  // 变成一个精确断言 —— 只要历史关闭重新拿到任何非零权重，两边会立刻分叉。
  const anchor = makeItems("p0a-anchor", 12, 96, 0);
  for (const id of anchor) db.run("UPDATE items SET status = 'ignored', ignored_at = ? WHERE id = ?", now, id);
  digestLog(anchor);
  clearPersonalizeCache();
  const negativeSide = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.equal(
    negativeSide.get("p0a-hist-closed") ?? 1,
    1,
    `负支下历史关闭必须精确停在 1.0（= 无行为），实际：${JSON.stringify([...negativeSide])}`,
  );
  assert.equal(negativeSide.get("p0a-untouched") ?? 1, 1, "负支下零行为分类同样停在 1.0");
  assert.equal(negativeSide.get("p0a-anchor"), MIN_MULTIPLIER, "真负反馈参照落在下限");

  // 迁移回填后（ignored_at = COALESCE(read_at, first_seen_at)）同一批行必须变成真负反馈。
  // 这条是「personalize.ts 侧只是止血、根治靠回填迁移」的可执行契约：
  // 回填一旦落地，下面的断言就必须成立，不需要再改 personalize.ts。
  resetExposurePool();
  const backfilled = makeItems("p0a-backfilled", 12, 90, 0);
  const other = makeItems("p0a-backfill-other", 12, 95, 0);
  for (const id of backfilled) {
    db.run("UPDATE items SET status = 'ignored', ignored_at = ?, read_at = ? WHERE id = ?", now, now, id);
  }
  const pairs: number[] = [];
  for (let i = 0; i < 12; i += 1) pairs.push(backfilled[i]!, other[i]!);
  digestLog(pairs);
  const backfilledMultipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.equal(
    backfilledMultipliers.get("p0a-backfilled"),
    MIN_MULTIPLIER,
    `回填 ignored_at 之后这些行必须恢复成强负反馈（实际 ${JSON.stringify([...backfilledMultipliers])}）`,
  );
});

/* ------------------------------------------------------------------ *
 * 第二轮审查 P0-B：登录后的任何一次「标已读」不得清零匿名期偏好
 * ------------------------------------------------------------------ */

/**
 * 端到端复现 P0-B 的真实触发链路（走真实 HTTP 写路径，不手搓 SQL）：
 *   1. 匿名期（还没登录）把整个分类收藏 → 写进 items 全局列（自建站）；
 *   2. 登录后点一次「本页全部标为已读」→ POST /api/me/items/batch action=read；
 *      routes 的 upsertUserState 会写出整行 hidden=0, starred=0, liked=0, read_at=now；
 *   3. 读偏好：旧实现的整行取一侧把这行当「用户取消了收藏」→ 倍数从
 *      [fav 1.15, plain 0.85] 变成空 Map（个性化彻底归零）。
 *
 * 这条用真实 HTTP 而不是直接插 uis 行，是为了把 routes.ts 的写侧形态（整行 upsert）
 * 一起钉住：即使将来 personalize.ts 的合并逻辑被改成依赖某个调用约定，
 * 只要这条端到端仍然绿，P0-B 的那条触发路径就是通的。
 */
test("自建模式（P0-B）：登录后一次「全部标已读」不得清零匿名期收藏偏好", async () => {
  resetExposurePool();
  const userId = makeUser();
  const fav = makeItems("p0b-fav", 12, 90, 0);
  const plain = makeItems("p0b-plain", 12, 95, 0);
  // 匿名期：整类收藏写 items 全局列（自建站未登录时的唯一落点）
  const starredAt = new Date().toISOString();
  for (const id of fav) db.run("UPDATE items SET starred = 1, starred_at = ? WHERE id = ?", starredAt, id);
  const interleaved: number[] = [];
  for (let i = 0; i < 12; i += 1) interleaved.push(fav[i]!, plain[i]!);
  digestLog(interleaved);

  // 登录后未操作：匿名期偏好必须已经生效
  const headers = { ...sessionHeaders(userId), "content-type": "application/json" };
  const before = buildCategoryMultipliers(userId, Date.now(), true);
  assert.equal(before.get("p0b-fav"), MAX_MULTIPLIER, `匿名期收藏登录后应立即生效（实际 ${JSON.stringify([...before])}）`);
  assert.ok((before.get("p0b-plain") ?? 1) < 1, "零行为分类相对被压低");

  // 触发点：markVisibleRead 的落点 POST /api/me/items/batch {action:"read"}
  const response = await app.request("/api/me/items/batch", {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [...fav, ...plain], action: "read" }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, updated: 24 });

  // 写侧形态断言：这 24 行全是「只有 read_at、starred=0/liked=0/hidden=0」的整行 upsert。
  // 这些 0 是 upsert 的默认值，不是用户的取消动作 —— 合并逻辑必须这么理解它们。
  const stateRows = db.all<{ starred: number; liked: number; hidden: number; read_at: string | null }>(
    "SELECT starred, liked, hidden, read_at FROM user_item_states WHERE user_id = ?",
    userId,
  );
  assert.equal(stateRows.length, 24, "标已读会为每条写一整行状态");
  assert.ok(stateRows.every((row) => row.starred === 0 && row.liked === 0 && row.hidden === 0 && row.read_at), "每行只有 read_at 有值");
  assert.equal(
    db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE starred = 1")?.n,
    12,
    "items 上的匿名期收藏不能被这条路径改动",
  );

  // 核心断言：偏好必须原样保留
  clearPersonalizeCache();
  const after = buildCategoryMultipliers(userId, Date.now(), true);
  assert.equal(
    after.get("p0b-fav"),
    MAX_MULTIPLIER,
    `标已读不得清零匿名期收藏偏好（修复前这里是 undefined，整张 Map 变空；实际 ${JSON.stringify([...after])}）`,
  );
  assert.ok((after.get("p0b-plain") ?? 1) < 1, "零行为分类仍然被压低：不是靠整体失效「装绿」");
  assert.notEqual(after.size, 0, "偏好 Map 不能变空");
});

test("自建模式（P0-B）：用户侧只写了 read 时按字段合并，不丢匿名期的 starred / liked / hidden", () => {
  resetExposurePool();
  const userId = makeUser();
  // 四类：匿名期收藏 / 匿名期点赞 / 登录后关闭（用户侧有明确动作）/ 纯对照
  const star = makeItems("p0b-star", 12, 90, 0);
  const like = makeItems("p0b-like", 12, 91, 0);
  const hidden = makeItems("p0b-hidden", 12, 92, 0);
  const plain = makeItems("p0b-clean", 12, 95, 0);
  const stamp = new Date().toISOString();
  for (const id of star) db.run("UPDATE items SET starred = 1, starred_at = ? WHERE id = ?", stamp, id);
  for (const id of like) db.run("UPDATE items SET liked = 1, liked_at = ? WHERE id = ?", stamp, id);
  for (const id of hidden) setItemBehavior(id, { liked: true }); // 匿名期点过赞…
  const interleaved: number[] = [];
  for (let i = 0; i < 12; i += 1) interleaved.push(star[i]!, like[i]!, hidden[i]!, plain[i]!);
  digestLog(interleaved);

  // …登录后用户主动关闭了 hidden 这一类（user_item_states.hidden=1，有明确动作证据）
  for (const id of hidden) setState(userId, id, { hidden: true });
  // 其余三类只被标了已读（用户侧整行 upsert 只有 read_at，starred/liked/hidden 全是默认 0）
  for (const id of [...star, ...like, ...plain]) setState(userId, id, { read: true });

  clearPersonalizeCache();
  const multipliers = buildCategoryMultipliers(userId, Date.now(), true);
  assert.equal(multipliers.get("p0b-star"), MAX_MULTIPLIER, `匿名期收藏 + 登录后只读 → 收藏信号必须保留（实际 ${JSON.stringify([...multipliers])}）`);
  assert.ok((multipliers.get("p0b-like") ?? 1) > 1, "匿名期点赞 + 登录后只读 → 点赞信号必须保留");
  assert.ok(
    (multipliers.get("p0b-hidden") ?? 1) < 1,
    `登录后主动关闭必须以用户侧为准（实际 ${multipliers.get("p0b-hidden")}）`,
  );
  assert.ok((multipliers.get("p0b-clean") ?? 1) < 1, "纯对照分类相对被压低");
});

test("自建模式（P0-B 边界）：两处都只有 read 时取更晚的那次阅读做衰减，不拿 A 的权重配 B 的时间", () => {
  resetExposurePool();
  const userId = makeUser();
  // 两类构型完全相同：匿名期 read_at 都很旧，登录后都被标已读（read_at 都很新）。
  // 若合并时错把 items 侧的旧 read_at 当时间戳，两类的衰减都会过强 → 与「更晚」那支分叉。
  // 用「同一份数据的两个参照」把时间来源钉住：
  //   A 只有匿名期旧 read（200 天前），B 匿名期旧 read + 登录后新 read（刚才）。
  // 正确的合并结果是 B 的 read 档时间 = 刚才 → B 的 |权重| 明显大于 A。
  const onlyOld = makeItems("p0b-only-old", 12, 90, 200);
  const refreshed = makeItems("p0b-refreshed", 12, 95, 200);
  const anchor = makeItems("p0b-anchor", 12, 92, 200);
  const oldAt = iso(200);
  const nowAt = new Date().toISOString();
  for (const id of onlyOld) db.run("UPDATE items SET read_at = ? WHERE id = ?", oldAt, id);
  for (const id of refreshed) db.run("UPDATE items SET read_at = ? WHERE id = ?", oldAt, id);
  for (const id of anchor) db.run("UPDATE items SET status = 'ignored', ignored_at = ? WHERE id = ?", nowAt, id);
  for (const id of refreshed) setState(userId, id, { read: true }); // 登录后重读 → user 侧 read_at = now
  const interleaved: number[] = [];
  for (let i = 0; i < 12; i += 1) interleaved.push(onlyOld[i]!, refreshed[i]!, anchor[i]!);
  digestLog(interleaved);

  clearPersonalizeCache();
  const multipliers = buildCategoryMultipliers(userId, Date.now(), true);
  assert.equal(multipliers.get("p0b-anchor"), MIN_MULTIPLIER, "真负反馈参照落在下限");
  const refreshedMultiplier = multipliers.get("p0b-refreshed");
  const onlyOldMultiplier = multipliers.get("p0b-only-old");
  assert.ok(refreshedMultiplier !== undefined, "登录后重读的分类必须拿到倍数");
  assert.ok(
    refreshedMultiplier! > (onlyOldMultiplier ?? 1),
    `重读后的弱正反馈必须比 200 天前的强：时间戳要取「更晚的那次阅读」（实际 ${refreshedMultiplier} vs ${onlyOldMultiplier}）`,
  );
});

/* ------------------------------------------------------------------ *
 * R1（审查 P2-a / P2-b）：正负基线切换不连续 —— 只锁行为，不改标定
 *
 * 这三条用例**故意**断言「当前这个不连续的标定」。它们不是「期望的正确答案」，
 * 而是「下次谁要重做标定，必须显式面对并一起改」的锁。理由与实测数字见
 * src/server/personalize.ts 里 baseline 上方的注释。
 * ------------------------------------------------------------------ */

test("R1：正反馈 0 个负反馈 → 空 Map；只加 1 个全关闭分类 → 正反馈分类直接撞 1.15", () => {
  resetExposurePool();
  // 同一批正反馈：24 条全点赞、同一个分类（曝光 24 ≥ MIN_EXPOSURE_ITEMS=20，排除冷启动干扰）。
  // 只有这一个分类有行为 → 它的加权均值 == globalMean → ratio=1 → 倍数恒 1.0 → 空 Map。
  const now = new Date().toISOString();
  const liked = makeItems("r1-pos", 24, 90, 0);
  for (const id of liked) db.run("UPDATE items SET liked = 1, liked_at = ? WHERE id = ?", now, id);
  digestLog(liked);
  assert.equal(
    buildCategoryMultipliers(SELFHOST_USER_ID).size,
    0,
    "纯正反馈（单分类）当前返回空 Map：没有区分度",
  );

  // 唯一变量：再加 1 个「全部关闭」的分类。
  // 此时 globalMean 被负反馈拉向 0，baseline 由「全局加权均值」换成「最强分类均值」（另一支的标定），
  // 同一批正反馈数据的 ratio 立刻越界 → 正反馈分类撞上限 1.15。
  // 这条断点就是审查 P2-a 说的量纲跳变：另一类的出现让这批数据从「无倍数」变成「撞上限」。
  const closed = makeItems("r1-neg", 12, 95, 0);
  for (const id of closed) setItemBehavior(id, { ignored: true });
  digestLog(closed);
  clearPersonalizeCache();

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.equal(multipliers.get("r1-pos"), MAX_MULTIPLIER, "加 1 个全关闭分类后，正反馈分类从『无倍数』直接跳到上限 1.15");
  assert.equal(multipliers.get("r1-neg"), MIN_MULTIPLIER, "全关闭分类落在下限 0.85");
});

test("R1：同一份数据只差 2 天衰减，零行为分类的倍数在 0.85 与 1.0 之间跳变", () => {
  // 收藏档(12) + 零行为分类(12) + 全关闭分类(12)，三个分类曝光位置分布完全一致（各一条 digest、各 12 条）。
  // 唯一变量是「收藏发生在多少天前」：它只改变收藏的衰减，从而改变 globalMean 的符号。
  const build = (starDaysAgo: number) => {
    resetExposurePool();
    const starred = makeItems("r1-jump-star", 12, 90, 0);
    const zero = makeItems("r1-jump-zero", 12, 95, 0);
    const hidden = makeItems("r1-jump-hidden", 12, 92, 0);
    const at = iso(starDaysAgo);
    for (const id of starred) db.run("UPDATE items SET starred = 1, starred_at = ? WHERE id = ?", at, id);
    for (const id of hidden) setItemBehavior(id, { ignored: true });
    digestLog(starred);
    digestLog(zero);
    digestLog(hidden);
    clearPersonalizeCache();
    return buildCategoryMultipliers(SELFHOST_USER_ID);
  };

  // 29 天：收藏衰减 ≈0.512 > 关闭的 0.5 → globalMean 仍为正 → 走「正支」。
  // 零行为的分类 ratio=0 → 1+(0-1)*0.5 = 0.5 → 被钳到下限 0.85。
  const positiveSide = build(29);
  assert.equal(
    positiveSide.get("r1-jump-zero"),
    MIN_MULTIPLIER,
    "正支：零行为分类被 -1 的 ratio 推到下限 0.85",
  );

  // 31 天：收藏衰减 ≈0.489 < 0.5 → globalMean 跨到负数 → 换成「负支」，baseline=maxMagnitude=0.5。
  // 零行为分类 ratio=0 → 1+0 = 1.0，不进 Map（倍数只剩两个分类）。
  const negativeSide = build(31);
  assert.equal(
    negativeSide.get("r1-jump-zero") ?? 1,
    1,
    "负支：同一个零行为分类变成 1.0（从 Map 里消失）",
  );
  assert.equal(negativeSide.get("r1-jump-star"), MAX_MULTIPLIER, "收藏分类两侧都撞上限，变化的是零行为分类");
  assert.equal(negativeSide.get("r1-jump-hidden"), MIN_MULTIPLIER, "全关闭分类两侧都在下限");
});

test("R1：负支的 baseline 是「最强信号的量纲」，正反馈内部的差异不被全局均值压成端点", () => {
  resetExposurePool();
  // 构型（全部同一批曝光位置分布）：弱正反馈（只读过，25 天前）+ 两个全关闭分类。
  // globalMean 明显为负 → 走负支，baseline = maxMagnitude = 0.5（真正最强的那个分类均值）。
  // 此时弱正反馈的 ratio = mean/0.5，倍数落在区间**内部**而不是端点：
  //   mean = 0.2 × 0.5^(25/30) ≈ 0.1122 → 1 + (0.1122/0.5)×0.5 ≈ 1.1122。
  // 如果标定改成「负支也用全局均值当分母」（ratio = mean/|globalMean| ≈ 0.1122/0.2959 → 1.19），
  // 或改成 MIN_BASELINE 兜底（ratio ≈ 11），这条分类都会被推到上限 1.15 —— 断言会红。
  // 这就是审查 P2-b 说的量纲问题：负支的比较基准是「最强信号」，不是「平均值」。
  const weak = makeItems("r1-weak", 12, 90, 0);
  const hidden1 = makeItems("r1-hide1", 12, 95, 0);
  const hidden2 = makeItems("r1-hide2", 12, 92, 0);
  const readAt = iso(25);
  for (const id of weak) db.run("UPDATE items SET read_at = ? WHERE id = ?", readAt, id);
  for (const id of hidden1) setItemBehavior(id, { ignored: true });
  for (const id of hidden2) setItemBehavior(id, { ignored: true });
  digestLog(weak);
  digestLog(hidden1);
  digestLog(hidden2);
  clearPersonalizeCache();

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  const weakMultiplier = multipliers.get("r1-weak");
  assert.ok(weakMultiplier !== undefined, "弱正反馈在负支里也必须拿到倍数");
  assert.ok(
    weakMultiplier! > 1.1 && weakMultiplier! < 1.13,
    `负支 baseline 必须是 maxMagnitude：弱正反馈应落在区间内部 ≈1.112，实际 ${weakMultiplier}`,
  );
  assert.notEqual(weakMultiplier, MAX_MULTIPLIER, "若换成全局均值/下限兜底标定，这里会被推成端点 1.15");
  assert.equal(multipliers.get("r1-hide1"), MIN_MULTIPLIER, "最强负反馈落在下限");
  assert.equal(multipliers.get("r1-hide2"), MIN_MULTIPLIER, "另一个负反馈分类同样落在下限");
});

/* ------------------------------------------------------------------ *
 * R3（审查 P2-d）：SELFHOST_USER_ID=0 靠 users.id 的 CHECK 保证不可达
 * ------------------------------------------------------------------ */

test("R3：users.id 有 CHECK(id > 0)，哨兵 userId=0 不可能与真实用户撞键", () => {
  const now = new Date().toISOString();
  // 建表 DDL 里带了 CHECK (id > 0)（db.ts 的 v28 建表 + v41/v44 users 重建两处）：
  // AUTOINCREMENT 本身不会自增出 0，但显式 INSERT ... id = 0（测试夹具、导入工具）照样写得进去，
  // 所以约束必须落在 DDL 上。这条用例就是证明「哨兵 0 不可达」，而不是只靠注释约定。
  assert.throws(
    () =>
      db.run(
        "INSERT INTO users (id, linuxdo_id, username, rss_token, created_at, last_login_at) VALUES (0, 910001, 'sentinel-zero', 'rss-sentinel-zero', ?, ?)",
        now,
        now,
      ),
    /CHECK constraint failed/i,
    "users.id = 0 必须被 CHECK 拒绝：personalize 用 0 当自建站哨兵",
  );
  assert.throws(
    () =>
      db.run(
        "INSERT INTO users (id, linuxdo_id, username, rss_token, created_at, last_login_at) VALUES (-1, 910002, 'sentinel-negative', 'rss-sentinel-negative', ?, ?)",
        now,
        now,
      ),
    /CHECK constraint failed/i,
    "负数 id 同样要被拒绝（负号将来若被拿去做别的哨兵也要面对这条约束）",
  );
  // 反向对照：正常自增仍然可用，且 id 从 1 起 —— 没有把建表写坏。
  const created = makeUser();
  assert.ok(created >= 1, `正常插入必须拿到正整数 id，实际 ${created}`);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE id = 0")?.n, 0, "库里不可能存在 id=0 的用户");
});
