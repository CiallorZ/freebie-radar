import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { applyChannelQuery } from "../src/shared/channel-query.ts";
import { DEFAULT_FEED_STATE, buildFeedQuery, buildStatsQuery, countAdditionalFilters, feedPolicyLabels, personalizeQueryFlag, personalStateAvailable, personalStateWritePath, readFeedState, writeFeedSearch, type FeedState } from "../src/web/src/lib/feedQuery.ts";
import { configurationBase, configurationScope, readTab, readWorkspaceScope, tabUrl } from "../src/web/src/lib/navigation.ts";

const state = (patch: Partial<FeedState> = {}): FeedState => ({ ...DEFAULT_FEED_STATE, categories: [], ...patch });
const now = Date.now();
let app: Hono;
let closeDb: () => void;
before(async () => {
  Object.assign(process.env, { DATABASE_PATH: ":memory:", SITE_MODE: "selfhost", NODE_ENV: "test", ADMIN_TOKEN: "", AI_BASE_URL: "", AI_MODEL: "", PUSH_CHANNEL: "none", ENABLE_SCHEDULER: "false" });
  const db = await import("../src/server/db.ts");
  const { ensureSources, ingestItems } = await import("../src/server/collectors/index.ts");
  const { registerApi } = await import("../src/server/routes.ts");
  db.migrate(); ensureSources(); closeDb = db.closeDb;
  for (const [id, name, age, expired] of [["ui-recent", "PhotoEditor", 2, false], ["ui-month", "AudioToolkit", 20, false], ["ui-older", "CodeStudio", 40, false], ["ui-expired", "VideoSuite", 1, true]] as const) {
    ingestItems("rss-nodeseek", [{ externalId: id, title: `免费领取 ${name} 正版授权`, summary: "无需付款，永久保留。", url: `https://example.com/ui-test/${id}` }]);
    db.run("UPDATE items SET kind='freebie',category='software',obtain='free',ai_keep=1,score=90,published_at=?,expires_at=? WHERE external_id=?", new Date(now - age * 86_400_000).toISOString(), expired ? new Date(now - 3600_000).toISOString() : null, id);
  }
  app = new Hono(); registerApi(app);
});
after(() => closeDb?.());

for (const preset of ["verified", "offline", "pan", "deal", "opensource", "news", "info", "codes", "urgent", "starred", "hidden", "all"]) {
  test(`feed query uses shared policy: ${preset}`, () => {
    const actual = Object.fromEntries(new URLSearchParams(buildFeedQuery(state({ preset }), now)));
    const expected = applyChannelQuery({ preset, sort: "newest", limit: "100" });
    assert.deepEqual(actual, expected);
  });
}

test("default channel rules are not counted as additional filters", () => {
  assert.equal(countAdditionalFilters(state()), 0);
  assert.deepEqual(feedPolicyLabels(buildFeedQuery(state())), ["审核保留", "未过期", "近7天", "直接或有条件领取"]);
  assert.equal(countAdditionalFilters(state({ search: " key ", categories: ["ai", "software"], unreadOnly: true })), 3);
});

test("URL round trip restores every visible feed filter without changing UI language or workspace", () => {
  const original = state({ preset: "all", search: "API key 中文", source: "rss-nodeseek", categories: ["ai", "software"], lang: "en", sort: "score", range: "30d", priceCap: "10", minScore: "70", obtain: "paid", kindFilter: "deal", unreadOnly: true });
  const url = writeFeedSearch("?lang=zh&login_ok=demo&workspace=personal&other=keep", original);
  assert.deepEqual(readFeedState(url), original);
  const p = new URLSearchParams(url);
  assert.equal(p.get("lang"), "zh"); assert.equal(p.get("filterLang"), "en");
  assert.equal(p.get("login_ok"), "demo"); assert.equal(p.get("workspace"), "personal");
  assert.equal(p.get("other"), "keep");
  assert.equal(new URLSearchParams(writeFeedSearch(url, state())).has("q"), false);
});

test("unknown URL values cannot create blank selectors or evade channel categories", () => {
  const parsed = readFeedState("?preset=unknown&kind=bogus&obtain=bogus&range=forever&price=-1&score=900&sort=magic&filterLang=ja&category=pan,ai,ai,bogus");
  // pan 在真福利频道里被排除，但它是合法分类：保留下来交给服务端按排除/交集处理（命中 0 条），
  // 而不是在前端悄悄删掉、把「这个筛选没结果」显示成「没筛选」；只有非法值 bogus 被丢弃。
  assert.deepEqual(parsed, state({ categories: ["pan", "ai"] }));
});

test("explicit selectors and time windows override defaults, not channel exclusions", () => {
  const q = new URLSearchParams(buildFeedQuery(state({ categories: ["ai"], kindFilter: "all", obtain: "all", range: "30d", priceCap: "free" }), now));
  assert.equal(q.get("kind"), ""); assert.equal(q.get("obtain"), "");
  assert.equal(q.get("maxAgeDays"), "30"); assert.equal(q.get("freeOnly"), "1");
  assert.equal(q.get("unexpired"), "1"); assert.ok(q.get("excludeCategory")?.includes("lottery"));
  assert.equal(q.get("since"), new Date(now - 30 * 86_400_000).toISOString());
});

test("category counts keep channel policy while removing only category, sort and limit", () => {
  const q = new URLSearchParams(buildStatsQuery(buildFeedQuery(state({ categories: ["ai"], search: "credit", unreadOnly: true }))));
  assert.equal(q.has("category"), false); assert.equal(q.has("sort"), false); assert.equal(q.has("limit"), false);
  assert.equal(q.get("search"), "credit"); assert.equal(q.get("unread"), "1");
  assert.equal(q.get("aiOnly"), "1"); assert.ok(q.get("excludeCategory")?.includes("pan"));
});

test("admin navigation is a real route and every destination retains feed search", () => {
  for (const tab of ["feed", "hot", "digest", "me", "rules", "push", "ai", "ops", "site", "admin"] as const) {
    const url = tabUrl("/", "?preset=news&q=API", tab);
    assert.equal(readTab(new URL(url, "http://localhost").hash), tab);
    assert.ok(url.includes("?preset=news&q=API"));
  }
  assert.equal(readTab("#login-error"), "feed");
});

test("admin login does not silently convert personal settings into global settings", () => {
  assert.equal(configurationBase("personal", true, true, false), "/api/me");
  assert.equal(configurationBase("personal", true, true, true), "/api/me");
  assert.equal(configurationBase("site", true, true, false), null);
  assert.equal(configurationBase("site", true, true, true), "/api");
  assert.equal(configurationBase("personal", false, false, false), null);
  assert.equal(configurationBase("personal", false, false, true), "/api");
  assert.equal(configurationScope("personal", true, false), "site");
  assert.equal(readWorkspaceScope("?workspace=site"), "site");
});
test("unlimited publication age does not relax other numeric query guards", async () => {
  for (const invalid of ["limit=all", "maxAgeDays=invalid", "maxAgeDays=Infinity", "maxPrice=-1"]) {
    assert.equal((await app.request("/api/items?" + invalid)).status, 400);
  }
});

for (const [range, expected] of [["auto", ["ui-recent"]], ["30d", ["ui-recent", "ui-month"]], ["all", ["ui-recent", "ui-month", "ui-older"]]] as const) {
  test(`API time selection actually matches the UI: ${range}; expired offers stay hidden`, async () => {
    const response = await app.request("/api/items?" + buildFeedQuery(state({ range }), now));
    assert.equal(response.status, 200);
    const body = await response.json() as { items: { external_id: string }[] };
    assert.deepEqual(body.items.map((item) => item.external_id).sort(), [...expected].sort());
  });
}

test("personal flag is only requested in the score sort", () => {
  assert.equal(personalizeQueryFlag("score", true, true), "&personal=1");
  assert.equal(personalizeQueryFlag("score", false, true), "");
  // 第三个参数是「这次请求有没有可个性化的个人状态」：公开站访客为 false
  assert.equal(personalizeQueryFlag("score", true, false), "");
  for (const sort of ["newest", "oldest", "expiring", "price_asc"]) {
    assert.equal(personalizeQueryFlag(sort, true, true), "", `${sort} 视图不应请求个性化`);
  }
});

/* ------------------------------------------------------------------ *
 * 个性化开关与点赞入口的可用性口径
 * 自建站（selfhost）没有登录用户，个人状态在 items 全局列，因此开关不该被登录态关掉；
 * 公开站反之：访客的个人状态只在 localStorage，不能参与服务端个性化，也点不了赞。
 * ------------------------------------------------------------------ */

test("自建站恒能个性化 / 能点赞，公开站要求登录", () => {
  // 直接测生产代码里的那一份实现，不做手抄副本（App.tsx 也调用它）
  assert.equal(personalStateAvailable(true, false), false, "公开站访客不能点赞/个性化");
  assert.equal(personalStateAvailable(true, true), true);
  assert.equal(personalStateAvailable(false, false), true, "自建站未登录也要能点赞（状态写 items）");
  assert.equal(personalStateAvailable(false, true), true);

  // 自建站未登录时 personalized 请求必须真的发出去，否则服务端的自建分支永远走不到
  assert.equal(personalizeQueryFlag("score", true, personalStateAvailable(false, false)), "&personal=1");
  assert.equal(personalizeQueryFlag("score", true, personalStateAvailable(true, false)), "");
  assert.equal(personalizeQueryFlag("score", true, personalStateAvailable(true, true)), "&personal=1");
});

test("自建站配了 ADMIN_TOKEN 且未解锁时不可用（按钮不能亮着点了必 401）", () => {
  // 服务端 /api/self/* 在该形态下要求 Bearer ADMIN_TOKEN（routes.ts 的 /api/self 分支），
  // 前端若仍报「可用」，用户点一次收藏就会收到 401（审查 R3-P2-4）。
  assert.equal(personalStateAvailable(false, false, true), false, "被管理门禁挡住时不能声称可用");
  assert.equal(personalizeQueryFlag("score", true, personalStateAvailable(false, false, true)), "", "门禁下也不该发 personal=1");
  // 解锁后（adminGate=false）恢复可用；公开站与该参数无关。
  assert.equal(personalStateAvailable(false, false, false), true);
  assert.equal(personalStateAvailable(true, true, true), true, "公开站走 /api/me，不受自建站管理门禁影响");
  assert.equal(personalStateAvailable(true, false, true), false);
});

test("个人状态的写入落点必须与读取口径一致", () => {
  // 有登录用户 → /api/me（user_item_states）；没登录的自建站 → /api/self（自建站个人状态专用入口）。
  // 以前按 isPublicSite 选，自建站一开登录就会写 items、读 user_item_states，点完收藏当场消失。
  assert.equal(personalStateWritePath(true).item(7), "/api/me/items/7");
  assert.equal(personalStateWritePath(true).batch, "/api/me/items/batch");
  assert.equal(personalStateWritePath(false).item(7), "/api/self/items/7");
  assert.equal(personalStateWritePath(false).batch, "/api/self/items/batch");
});
