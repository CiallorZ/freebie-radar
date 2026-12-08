import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import {
  DEFAULT_CHANNELS,
  channelEditingAllowed,
  categoriesForPreset,
  channelQueryDefaults,
  validateChannels,
  visibleChannels,
  type ChannelConfig,
} from "../src/shared/channels.ts";
import { NO_CATEGORY_MATCH, applyChannelQuery } from "../src/shared/channel-query.ts";
import { DEFAULT_FEED_STATE, buildFeedQuery, feedItemsUrl, feedStateReady, filtersAfterPresetSwitch, inheritedFilterLabels, presetAfterSave, readFeedState, requestPreset, resyncPreset, shouldResyncUrl, tabChannels, writeFeedSearch, type FeedState } from "../src/web/src/lib/feedQuery.ts";

const state = (patch: Partial<FeedState> = {}): FeedState => ({ ...DEFAULT_FEED_STATE, categories: [], ...patch });
const now = Date.now();

const okChannel = (patch: Record<string, unknown> = {}) => ({
  key: "probe", label: "测试频道", categories: ["ai"], exclude: [], visible: true, labelStyle: "category", ...patch,
});

/** 出厂口径字面量：重构不得静默改变未配置时的行为，所以这里手抄一遍。 */
const FACTORY_QUERY: Record<string, Record<string, string>> = {
  verified: { unexpired: "1", aiOnly: "1", kind: "freebie", obtain: "free,conditional", maxAgeDays: "7", excludeCategory: "pan,course,offline,lottery,opensource" },
  free: {},
  offline: { unexpired: "1", hideRejected: "1", category: "offline" },
  news: { hideRejected: "1", kind: "news", excludeCategory: "pan,course" },
  opensource: { hideRejected: "1", kind: "opensource", excludeCategory: "pan,course" },
  deal: { unexpired: "1", hideRejected: "1", kind: "deal", excludeCategory: "pan,course" },
  info: { hideRejected: "1", kind: "info", excludeCategory: "pan,course" },
  pan: { unexpired: "1", hideRejected: "1", category: "pan,course", kind: "freebie,deal,info" },
  codes: { unexpired: "1", hasCodes: "1" },
  urgent: { expiring: "1" },
  starred: { starred: "1" },
  hidden: { status: "ignored" },
  review: { status: "review" },
  all: { hideRejected: "1" },
};

/* ------------------------------------------------------------------ *
 * 校验：整份拒绝，文案固定
 * ------------------------------------------------------------------ */

const invalidCases: [string, unknown, string][] = [
  ["不是数组", {}, "频道列表不能为空"],
  ["空数组", [], "频道列表不能为空"],
  ["超过 12 个", Array.from({ length: 13 }, (_, i) => okChannel({ key: `c${i}` })), "频道数量最多 12 个"],
  ["key 非法", [okChannel({ key: "Bad_Key" })], "第 1 个频道：key 只能是小写字母、数字和连字符（1-24 位）"],
  ["key 与固定视图重名", [okChannel({ key: "all" })], "第 1 个频道：key「all」与固定视图重名"],
  ["key 重复", [okChannel({ key: "dup" }), okChannel({ key: "dup" })], "频道 key 重复：dup"],
  ["标签为空", [okChannel({ label: "   " })], "第 1 个频道：标签不能为空"],
  ["标签过长", [okChannel({ label: "长".repeat(17) })], "第 1 个频道：标签最多 16 个字"],
  ["分类不是数组", [okChannel({ categories: "ai" })], "第 1 个频道：至少选择 1 个分类"],
  ["分类为空", [okChannel({ categories: [] })], "第 1 个频道：至少选择 1 个分类"],
  ["分类不存在", [okChannel({ categories: ["nope"] })], "第 1 个频道：分类「nope」不存在"],
  ["排除分类格式不对", [okChannel({ exclude: "pan" })], "第 1 个频道：排除分类格式不对"],
  ["排除分类不存在", [okChannel({ exclude: ["nope"] })], "第 1 个频道：排除分类「nope」不存在"],
  ["包含与排除完全重叠", [okChannel({ categories: ["ai"], exclude: ["ai"] })], "第 1 个频道：包含分类与排除分类不能完全重叠"],
  ["visible 非布尔", [okChannel({ visible: "yes" })], "第 1 个频道：visible 必须是布尔值"],
  ["labelStyle 非法", [okChannel({ labelStyle: "banner" })], "第 1 个频道：labelStyle 只能是 category 或 news"],
  ["没有可见频道", [okChannel({ visible: false })], "至少保留 1 个可见频道"],
  ["越权字段被拒绝", [okChannel({ query: { status: "review" } })], "第 1 个频道：不支持的字段「query」"],
];

for (const [name, input, error] of invalidCases) {
  test(`validateChannels 整份拒绝：${name}`, () => {
    const result = validateChannels(input);
    assert.equal(result.ok, false);
    assert.equal(result.ok === false ? result.error : "", error);
  });
}

test("validateChannels 归一化：order 重算、visible/labelStyle 补默认、分类去重、标签去空白", () => {
  const result = validateChannels([
    okChannel({ key: "first", label: "  甲  ", categories: ["ai", "ai", "cloud"] }),
    okChannel({ key: "second", label: "乙", categories: ["pan", "course"], exclude: ["course"], visible: false, order: 99, labelStyle: "news" }),
  ]);
  assert.equal(result.ok, true);
  if (result.ok !== true) return;
  assert.deepEqual(result.channels.map((ch) => [ch.key, ch.order]), [["first", 0], ["second", 1]]);
  assert.equal(result.channels[0]?.label, "甲");
  assert.deepEqual(result.channels[0]?.categories, ["ai", "cloud"]);
  assert.deepEqual(result.channels[0]?.exclude, []);
  assert.equal(result.channels[0]?.labelStyle, "category");
  assert.equal(result.channels[1]?.visible, false);
  assert.equal(result.channels[1]?.labelStyle, "news");
});

test("validateChannels 拒绝非字符串分类：不抛异常，报具体位置", () => {
  const result = validateChannels([okChannel({ categories: [{ toString: null }] })]);
  assert.equal(result.ok, false);
  assert.equal(result.ok === false ? result.error : "", "第 1 个频道：分类必须是字符串");
  const excluded = validateChannels([okChannel({ exclude: [7] })]);
  assert.equal(excluded.ok, false);
  assert.equal(excluded.ok === false ? excluded.error : "", "第 1 个频道：排除分类必须是字符串");
});

test("频道 key 可以是 constructor / toString（合法的非原型用途）", () => {
  for (const key of ["constructor", "tostring"]) {
    const result = validateChannels([okChannel({ key })]);
    assert.equal(result.ok, true, `${key} 应当被接受`);
  }
});

test("visibleChannels 只留可见项并按 order 排序", () => {
  const result = validateChannels([
    okChannel({ key: "b", order: 1 }),
    okChannel({ key: "a", order: 0 }),
    okChannel({ key: "c", visible: false }),
  ]);
  assert.equal(result.ok, true);
  if (result.ok !== true) return;
  assert.deepEqual(visibleChannels(result.channels).map((ch) => ch.key), ["b", "a"]);
});

/* ------------------------------------------------------------------ *
 * 出厂口径：未配置时行为逐字节不变
 * ------------------------------------------------------------------ */

for (const preset of [...DEFAULT_CHANNELS.map((ch) => ch.key), "codes", "urgent", "starred", "hidden", "review", "all"]) {
  test(`未配置频道时口径与改动前一致：${preset}`, () => {
    assert.deepEqual(applyChannelQuery({ preset, sort: "newest", limit: "100" }), { ...FACTORY_QUERY[preset], preset, sort: "newest", limit: "100" });
  });
}

test("显式传入出厂频道与不传等价", () => {
  assert.deepEqual(applyChannelQuery({ preset: "verified" }), applyChannelQuery({ preset: "verified" }, DEFAULT_CHANNELS));
});

test("出厂频道没改分类时 channelQueryDefaults 原样沿用", () => {
  for (const ch of DEFAULT_CHANNELS) {
    const expected = { ...FACTORY_QUERY[ch.key] };
    delete expected.excludeCategory;
    assert.deepEqual(channelQueryDefaults(ch), expected);
  }
});

test("自建频道按分类收窄：未过期 + 隐藏审核拒绝 + 正向 category", () => {
  const result = validateChannels([{ key: "ai-cloud", label: "AI 与云", categories: ["ai", "cloud"] }]);
  assert.equal(result.ok, true);
  if (result.ok !== true) return;
  const custom = result.channels;
  assert.deepEqual(channelQueryDefaults(custom[0]!), { unexpired: "1", hideRejected: "1", category: "ai,cloud" });
  assert.equal(applyChannelQuery({ preset: "ai-cloud" }, custom).category, "ai,cloud");
  // 显式 kind="" 是「不限形态」的意图，不能被默认值覆盖
  assert.equal(applyChannelQuery({ preset: "ai-cloud", kind: "" }, custom).kind, "");
});

test("改过分类的出厂频道保留时效/形态口径，并按新集合重算 category", () => {
  const result = validateChannels([{ key: "verified", label: "白嫖雷达", categories: ["ai", "cloud"], exclude: ["pan"] }]);
  assert.equal(result.ok, true);
  if (result.ok !== true) return;
  const q = applyChannelQuery({ preset: "verified" }, result.channels);
  assert.equal(q.category, "ai,cloud");
  assert.equal(q.kind, "freebie");
  assert.equal(q.maxAgeDays, "7");
  assert.equal(q.aiOnly, "1");
  assert.equal(q.unexpired, "1");
  assert.equal(q.excludeCategory, "pan");
});

test("categoriesForPreset：出厂真福利 15 项、未知 preset 全部分类", () => {
  // FREEBIE_CATEGORY_KEYS 有 17 项，其中出现在排除里的只有 lottery 与 opensource → 15
  assert.equal(categoriesForPreset("verified").length, 15);
  assert.equal(categoriesForPreset("verified").includes("lottery"), false);
  assert.equal(categoriesForPreset("nope").length, 26);
});

/* ------------------------------------------------------------------ *
 * 前端筛选状态
 * ------------------------------------------------------------------ */

const customChannels: ChannelConfig[] = [
  { key: "verified", label: "白嫖雷达", categories: ["ai", "cloud"], exclude: ["pan"], visible: true, order: 0, labelStyle: "category" },
  { key: "ai-cloud", label: "AI 与云", categories: ["ai", "cloud"], exclude: [], visible: true, order: 1, labelStyle: "category" },
  { key: "quiet", label: "隐藏频道", categories: ["ai"], exclude: [], visible: false, order: 2, labelStyle: "category" },
];

test("readFeedState 认得运行时频道，未知 preset 回落第一个可见频道", () => {
  assert.equal(readFeedState("?preset=ai-cloud", customChannels).preset, "ai-cloud");
  assert.equal(readFeedState("?preset=nope", customChannels).preset, "verified");
  // 隐藏频道的 key 不进入 UI 白名单（?preset=quiet 回落），但服务端仍认这个 key
  assert.equal(readFeedState("?preset=quiet", customChannels).preset, "verified");
  // 合法分类即使在频道集合外也保留（交给服务端收窄成 0 条），不再被静默丢弃
  assert.deepEqual(readFeedState("?preset=ai-cloud&category=ai,pan,cloud", customChannels).categories, ["ai", "pan", "cloud"]);
});

test("buildFeedQuery 带上运行时频道的默认口径", () => {
  const q = new URLSearchParams(buildFeedQuery(state({ preset: "ai-cloud" }), now, customChannels));
  assert.equal(q.get("category"), "ai,cloud");
  assert.equal(q.get("unexpired"), "1");
  assert.equal(q.get("hideRejected"), "1");
});

test("频道配置未就绪时不解析未知 preset，因此不会被回落值洗掉", () => {
  const url = "?preset=ai-cloud&category=cloud,ai";
  const pending = readFeedState(url, DEFAULT_CHANNELS, { resolveUnknownPreset: false });
  assert.equal(pending.preset, "ai-cloud");
  // 配置没回来时白名单按「未知 preset」= 全部分类，先不裁 URL 里的分类
  assert.deepEqual(pending.categories, ["cloud", "ai"]);
  // 配置一到，同一 URL 就能认出运行时频道
  assert.equal(readFeedState(url, customChannels).preset, "ai-cloud");
  // 没有 preset 参数时仍然落到第一个可见频道
  assert.equal(readFeedState("", customChannels, { resolveUnknownPreset: false }).preset, "verified");
});

test("写地址栏：preset 始终显式写入（省略会随频道顺序改变语义）", () => {
  const reordered: ChannelConfig[] = [
    { key: "offline", label: "实物福利", categories: ["offline"], exclude: [], visible: true, order: 0, labelStyle: "category" },
    { key: "verified", label: "真福利", categories: ["ai"], exclude: [], visible: true, order: 1, labelStyle: "category" },
  ];
  // 不管是不是第一个可见频道，preset 都写进地址栏：省略的语义是「第一个可见频道」，
  // 而频道顺序/可见性会在站点设置里改，省略过一次的链接就会指向别的频道（S2）
  for (const preset of ["verified", "offline"]) {
    assert.equal(new URLSearchParams(writeFeedSearch("", state({ preset }))).get("preset"), preset);
  }
  assert.equal(new URLSearchParams(writeFeedSearch("", state())).get("preset"), DEFAULT_FEED_STATE.preset);
  // 其他字段仍然只在非默认时写入
  assert.equal(new URLSearchParams(writeFeedSearch("", state())).has("q"), false);
});

test("频道配置未就绪：不发带 preset 的列表请求；加载失败退到固定视图而不是白屏", () => {
  const feed = state({ preset: "ai-cloud" });
  // 加载中 / 地址栏还没重读：不给请求地址（App 传给 useApi 的是 null），
  // 否则未校正的 preset 会被服务端当成「未知 preset」，列表退化成全站流（过期、判拒条目可见）。
  assert.equal(feedStateReady("loading", false), false);
  assert.equal(feedStateReady("loading", true), false);
  assert.equal(feedStateReady("ready", false), false);
  const degradedQuery = buildFeedQuery(feed, now, customChannels);
  assert.equal(feedItemsUrl(feedStateReady("loading", false), degradedQuery), null);
  assert.equal(feedItemsUrl(feedStateReady("ready", false), degradedQuery), null);
  // 就绪之后才带上 preset 与频道口径
  const ready = feedStateReady("ready", true);
  assert.equal(ready, true);
  const url = feedItemsUrl(ready, buildFeedQuery(feed, now, customChannels));
  const q = new URLSearchParams(url!.slice(url!.indexOf("?") + 1));
  assert.equal(q.get("preset"), "ai-cloud");
  assert.equal(q.get("category"), "ai,cloud");
});

test("R1：配置加载失败时仍能看固定视图（全部收录），且不冒用出厂频道、不能编辑", () => {
  // 取数门槛放开，但请求口径降级到固定视图
  assert.equal(feedStateReady("error", false), true);
  assert.equal(requestPreset("error", "ai-cloud"), "all");
  assert.equal(requestPreset("error", "verified"), "all");
  assert.equal(requestPreset("error", "starred"), "starred");
  assert.equal(requestPreset("ready", "ai-cloud"), "ai-cloud");

  // 「全部收录」的请求既不注入频道默认值，也不带出厂频道的口径
  const degraded = state({ preset: requestPreset("error", "ai-cloud") });
  const degradedQuery = new URLSearchParams(buildFeedQuery(degraded, now, DEFAULT_CHANNELS));
  assert.equal(degradedQuery.get("preset"), "all");
  const strip = (record: Record<string, string | undefined>) =>
    Object.fromEntries(Object.entries(record).filter((entry): entry is [string, string] => entry[1] !== undefined));
  assert.deepEqual(
    Object.fromEntries(degradedQuery),
    strip(applyChannelQuery({ preset: "all", sort: "newest", limit: "100" })),
  );

  // 失败时不给频道 tab（不冒用出厂频道），只留固定视图
  assert.deepEqual(tabChannels("error", DEFAULT_CHANNELS), []);
  assert.deepEqual(tabChannels("ready", DEFAULT_CHANNELS).map((ch) => ch.key), DEFAULT_CHANNELS.map((ch) => ch.key));
  // 频道配置仍然不可编辑（保存会覆盖服务端配置）
  assert.equal(channelEditingAllowed("error"), false);
});

test("R3：重新取到配置后必须先按新配置校验 URL 里的 preset 再取数", () => {
  // 场景：另一个页面删了频道；本页重读配置后，旧 preset 必须被归一化到新的可见频道，
  // 否则它会被服务端当成「未知 preset」（不注入任何口径＝全站流）。
  const afterDelete: ChannelConfig[] = [
    { key: "verified", label: "真福利", categories: ["ai"], exclude: [], visible: true, order: 0, labelStyle: "category" },
  ];
  const fromUrl = readFeedState("?preset=deleted-channel&category=cloud", afterDelete);
  assert.equal(fromUrl.preset, "verified");
  // 归一化后的请求带的是新频道口径，不是「什么都没有」
  const q = new URLSearchParams(buildFeedQuery(fromUrl, now, afterDelete));
  assert.equal(q.get("preset"), "verified");
  // 地址栏还没按新配置重读过就不能放行取数（这条顺序就是 R3 的修复点）
  assert.equal(feedStateReady("ready", false), false);
  assert.equal(feedStateReady("ready", true), true);
});

test("R4：只改频道名保存后，URL 与请求里仍保留合法的额外分类 cloud", () => {
  const before: ChannelConfig[] = [
    { key: "ai-only", label: "只要 AI", categories: ["ai"], exclude: [], visible: true, order: 0, labelStyle: "category" },
  ];
  // 只改标签：preset 不变，筛选也不该被清掉
  const renamed = before.map((ch) => ({ ...ch, label: "AI 专区" }));
  assert.equal(presetAfterSave("ai-only", renamed), "ai-only");
  const feed = readFeedState("?preset=ai-only&category=cloud", before);
  assert.deepEqual(feed.categories, ["cloud"]);
  // 用改名后的配置重新序列化地址栏：cloud 仍在
  const url = writeFeedSearch("", feed);
  assert.match(url, /category=cloud/);
  assert.deepEqual(readFeedState(url, renamed).categories, ["cloud"]);
  // 请求口径保留该筛选（交集为空 → 0 条），不是「没筛选」
  assert.equal(new URLSearchParams(buildFeedQuery(feed, now, renamed)).get("category"), NO_CATEGORY_MATCH);
  // 频道被删掉时才切 preset（这是唯一需要动的）
  assert.equal(presetAfterSave("ai-only", []), "all");
});

test("S1：降级态文案按实际视图写，不再显示原频道的名字与时效", () => {
  // 降级后请求口径是「全部收录」，继承标签必须落在「全部 / 不限 / 不限」
  const labels = inheritedFilterLabels(requestPreset("error", "verified"));
  assert.deepEqual(labels, { kind: "全部", obtain: "不限", range: "不限" });
  for (const stale of ["真福利", "7天内", "白嫖+条件"]) {
    assert.equal(Object.values(labels).some((label) => label.includes(stale)), false, `降级文案不该出现「${stale}」`);
  }
  // 正常态仍然是频道口径（真福利 = 形态真福利 + 白嫖+条件 + 7天内）
  assert.deepEqual(inheritedFilterLabels("verified"), { kind: "真福利", obtain: "白嫖+条件", range: "7天内" });
  // 其它频道按自己的名字给形态，时间/方式不跟着变
  assert.equal(inheritedFilterLabels("deal").kind, "好价");
  assert.equal(inheritedFilterLabels("deal").range, "不限");
});

test("S2：切到其它 tab 后 preset 仍在地址栏里（不再因为等于首页频道省略）", () => {
  const reordered: ChannelConfig[] = [
    { key: "offline", label: "实物福利", categories: ["offline"], exclude: [], visible: true, order: 0, labelStyle: "category" },
    { key: "verified", label: "真福利", categories: ["ai"], exclude: [], visible: true, order: 1, labelStyle: "category" },
  ];
  // 打开 ?preset=verified → 点「今日热点」（handleTab 用 writeFeedSearch 重写地址栏）
  const feed = readFeedState("?preset=verified", reordered);
  const url = writeFeedSearch("?preset=verified&workspace=site", feed);
  assert.equal(new URLSearchParams(url).get("preset"), "verified");
  assert.equal(readFeedState(url, reordered).preset, "verified");
  // 即使 preset 正好是第一个可见频道也不省略
  assert.equal(new URLSearchParams(writeFeedSearch("", state({ preset: "offline" }))).get("preset"), "offline");
  // 表头之外的参数仍然保留
  assert.equal(new URLSearchParams(url).get("workspace"), "site");
});

test("S3：409 后的慢重载必须先离开 ready，新配置到达后先重读再取数", () => {
  // 重载开始：loading + 未同步 → 不发请求，也不会拿旧配置去「同步」地址栏
  assert.equal(feedStateReady("loading", false), false);
  assert.equal(shouldResyncUrl("loading", false), false);
  // 新配置到达：ready + 未同步 → 必须重读（这一步归一化 preset / 分类）
  assert.equal(shouldResyncUrl("ready", false), true);
  // 重读完成后不再重复重读，也不会一直 blocking
  assert.equal(shouldResyncUrl("ready", true), false);
  assert.equal(feedStateReady("ready", true), true);
});

test("S4：自动回落只改 preset，不动用户的分类与其它筛选", () => {
  const channels: ChannelConfig[] = [
    { key: "verified", label: "真福利", categories: ["ai"], exclude: [], visible: true, order: 0, labelStyle: "category" },
  ];
  const current = state({ preset: "gone", categories: ["cloud"], range: "30d", kindFilter: "freebie", priceCap: "free" });
  // 自动回落（频道被删）：只改 preset
  const auto = filtersAfterPresetSwitch(current, presetAfterSave("gone", channels), channels, true);
  assert.deepEqual(auto, { preset: "verified" });
  // 用户主动点 tab 才复位随频道变化的筛选；时间窗口不跟着频道重置
  const manual = filtersAfterPresetSwitch(current, "verified", channels);
  assert.equal(manual.preset, "verified");
  assert.deepEqual(manual.categories, []);
  assert.equal(manual.kindFilter, "auto");
  assert.equal(manual.priceCap, "auto");
  assert.equal(manual.range, undefined);
});

test("S5：同一筛选下请求串可复用，since 只随锚点变化", () => {
  const anchor = Date.UTC(2026, 11, 7, 3, 0, 0);
  const feed = state({ preset: "all", range: "7d" });
  const a = buildFeedQuery(feed, anchor);
  // 同一锚点 → 完全一致（不会因为渲染时刻不同而变，也就不会反复触发重发）
  assert.equal(buildFeedQuery(feed, anchor), a);
  assert.equal(feedItemsUrl(true, a), feedItemsUrl(true, buildFeedQuery(feed, anchor)));
  assert.equal(new URLSearchParams(a).get("since"), new Date(anchor - 7 * 86_400_000).toISOString());
  // 只有锚点推进（手动刷新）才换 since
  assert.notEqual(buildFeedQuery(feed, anchor + 1000), a);
  // 组装地址时不再自己注入时间戳
  assert.equal(feedItemsUrl(true, "preset=all"), "/api/items?preset=all");
  assert.equal(feedItemsUrl(true, "preset=all", "&ids=1,2"), "/api/items?preset=all&ids=1,2");
});

test("无交集的分类保留在请求里、命中 0 条，而不是退化成「没筛选」", () => {
  const aiOnly: ChannelConfig[] = [
    { key: "ai-only", label: "只要 AI", categories: ["ai"], exclude: [], visible: true, order: 0, labelStyle: "category" },
  ];
  // 前端不再把「不在该频道分类集合里」的值从筛选状态里删掉
  const parsed = readFeedState("?preset=ai-only&category=cloud", aiOnly);
  assert.deepEqual(parsed.categories, ["cloud"]);
  // 写回地址栏的也是这份选择（不是被清空），刷新后仍是「云服务」这一个筛选
  assert.match(writeFeedSearch("", parsed), /category=cloud/);
  // 请求口径与频道集合取交集 → 空交集用占位值表达「命中 0 条」，
  // 既不是「整个频道」也不是「不加筛选」
  const q = new URLSearchParams(buildFeedQuery(parsed, now, aiOnly));
  assert.equal(q.get("category"), NO_CATEGORY_MATCH);
  // 非分类 key（拼写错误）仍然丢弃，不会伪造出一个「筛不到的分类」
  assert.deepEqual(readFeedState("?preset=ai-only&category=bogus", aiOnly).categories, []);
});
test("自审：配置到达后的同步只归一化 preset，等待期间改过的筛选不被覆盖", () => {
  const arrived: ChannelConfig[] = [
    { key: "verified", label: "真福利", categories: ["ai"], exclude: [], visible: true, order: 0, labelStyle: "category" },
  ];
  // 降级 / 加载窗口里用户可能已经改过分类、搜索、时间；配置到达时只把 preset 归一化
  const edited = state({ preset: "deleted", categories: ["game"], search: "steam", range: "30d" });
  const nextPreset = presetAfterSave(edited.preset, arrived);
  assert.equal(nextPreset, "verified");
  assert.deepEqual({ ...edited, preset: nextPreset }, { ...edited, preset: "verified" });
  // 对照：如果按 URL 整份重读，这些改动会被空 URL 覆盖掉——这正是自审修掉的回归
  const fromUrl = readFeedState("?preset=verified", arrived);
  assert.deepEqual(fromUrl.categories, []);
  assert.equal(fromUrl.search, "");
});

test("阻塞1：加载中不判 preset 无效；就绪后已删频道的旧 key 不会原样发给 API", () => {
  const runtime: ChannelConfig[] = [
    { key: "my-own", label: "我的频道", categories: ["ai"], exclude: [], visible: true, order: 0, labelStyle: "category" },
  ];
  // 加载中：手上只有出厂快照，自己建的频道还认不出来 → 必须原样保留（待定），不能被回落成 verified
  const pending = readFeedState("?preset=my-own", DEFAULT_CHANNELS, { resolveUnknownPreset: false });
  assert.equal(pending.preset, "my-own");
  assert.equal(pending.preset, readFeedState("?preset=my-own", runtime).preset);
  // 对照：若在加载中就用出厂频道「校验」，自建频道会被判成不存在
  assert.equal(readFeedState("?preset=my-own", DEFAULT_CHANNELS).preset, DEFAULT_CHANNELS[0]!.key);

  // 就绪后按返回键：配置里已经没有这个频道 → 落到第一个可见频道
  const back = readFeedState("?preset=deleted-key", runtime);
  assert.equal(back.preset, "my-own");
  // 待发请求里的 preset 是同一条真实存在的频道，不会是已删的 key
  assert.equal(new URLSearchParams(buildFeedQuery(back, now, runtime)).get("preset"), "my-own");
  assert.equal(buildFeedQuery(back, now, runtime).includes("deleted-key"), false);
  // 状态里残留旧 key 时，同步也要把它归一化掉
  assert.equal(resyncPreset("deleted-key", "deleted-key", runtime), "my-own");
});

test("阻塞2：无 preset 的首页按运行时第一个可见频道取，写进 URL 的值与请求一致", () => {
  const reordered: ChannelConfig[] = [
    { key: "offline", label: "实物福利", categories: ["offline"], exclude: [], visible: true, order: 0, labelStyle: "category" },
    { key: "verified", label: "真福利", categories: ["ai"], exclude: [], visible: true, order: 1, labelStyle: "category" },
  ];
  // 静态默认（出厂首项）是 verified，运行时的首项变成了 offline
  assert.equal(DEFAULT_CHANNELS[0]!.key, "verified");
  const home = resyncPreset("verified", null, reordered);
  assert.equal(home, "offline");
  // 显式写了 preset、或加载期间手动点过频道 → 保持不变（只要它还在）
  assert.equal(resyncPreset("verified", "verified", reordered), "verified");
  assert.equal(resyncPreset("verified", null, reordered, true), "verified");
  // 写进地址栏的值与请求口径一致
  const feed = state({ preset: home });
  assert.equal(new URLSearchParams(writeFeedSearch("", feed)).get("preset"), "offline");
  assert.equal(new URLSearchParams(buildFeedQuery(feed, now, reordered)).get("preset"), "offline");
});

test("阻塞3：空 category= 交给频道口径，不被当成「不过滤」", () => {
  const result = validateChannels([
    { key: "ai-only", label: "只要 AI", categories: ["ai"] },
    { key: "verified", label: "真福利", categories: ["ai", "cloud"], exclude: ["pan"] },
  ]);
  assert.equal(result.ok, true);
  if (result.ok !== true) return;
  const channels = result.channels;
  // 自建频道：空值 / 纯空白回落到频道自己的分类集合
  assert.equal(applyChannelQuery({ preset: "ai-only", category: "" }, channels).category, "ai");
  assert.equal(applyChannelQuery({ preset: "ai-only", category: " ,, " }, channels).category, "ai");
  // 出厂频道：空值回落到出厂口径（真福利本来就带 category 时按它，不带就不加）
  const factory = applyChannelQuery({ preset: "verified", category: "" }, DEFAULT_CHANNELS);
  assert.equal(factory.category, applyChannelQuery({ preset: "verified" }, DEFAULT_CHANNELS).category);
  // 有值时的交集语义不变
  assert.equal(applyChannelQuery({ preset: "ai-only", category: "cloud" }, channels).category, NO_CATEGORY_MATCH);
});
test("频道配置加载中 / 失败时禁止编辑与保存", () => {
  assert.equal(channelEditingAllowed("ready"), true);
  assert.equal(channelEditingAllowed("loading"), false);
  assert.equal(channelEditingAllowed("error"), false);
});
/* ------------------------------------------------------------------ *
 * 接口：PUT / POST /api/channels
 * ------------------------------------------------------------------ */

let app: Hono;
let closeDb: () => void;

const adminHeaders = { "content-type": "application/json" };

before(async () => {
  Object.assign(process.env, {
    DATABASE_PATH: ":memory:", SITE_MODE: "selfhost", NODE_ENV: "test", ADMIN_TOKEN: "",
    AI_BASE_URL: "", AI_MODEL: "", PUSH_CHANNEL: "none", ENABLE_SCHEDULER: "false",
  });
  const db = await import("../src/server/db.ts");
  const { ensureSources, ingestItems } = await import("../src/server/collectors/index.ts");
  const { registerApi } = await import("../src/server/routes.ts");
  db.migrate();
  ensureSources();
  closeDb = db.closeDb;

  const fixtures: [string, string, string, string, boolean, number][] = [
    // externalId, title, category, age days, expired, aiKeep
    ["ch-ai", "AI 额度白嫖", "ai", "1", false, 1],
    ["ch-cloud", "云服务白嫖", "cloud", "1", false, 1],
    ["ch-pan", "网盘资源合集", "pan", "1", false, 1],
    ["ch-expired", "过期的 AI 额度", "ai", "1", true, 1],
    ["ch-rejected", "被判拒的 AI 额度", "ai", "1", false, 0],
  ];
  for (const [externalId, title, category, age, expired, aiKeep] of fixtures) {
    ingestItems("rss-nodeseek", [{ externalId, title, summary: "免费领取，无需付款。", url: `https://example.com/ch/${externalId}` }]);
    db.run(
      "UPDATE items SET kind='freebie',category=?,obtain='free',ai_keep=?,score=90,published_at=?,expires_at=? WHERE external_id=?",
      category,
      aiKeep,
      new Date(now - Number(age) * 86_400_000).toISOString(),
      expired ? new Date(now - 3_600_000).toISOString() : null,
      externalId,
    );
  }
  app = new Hono();
  registerApi(app);
});
after(() => closeDb?.());

const readTaxonomy = async () => (await (await app.request("/api/taxonomy")).json()) as {
  channels: ChannelConfig[];
  defaultChannels: ChannelConfig[];
  channelsVersion: number;
};
/** 写配置必须带当前版本号；不传就现读一次，模拟「页面加载时拿到的版本」。 */
const putChannels = async (channels: unknown, version?: number) => {
  const current = version ?? (await readTaxonomy()).channelsVersion;
  return app.request("/api/channels", { method: "PUT", headers: adminHeaders, body: JSON.stringify({ channels, version: current }) });
};
const resetChannelsApi = async (version?: number) => {
  const current = version ?? (await readTaxonomy()).channelsVersion;
  return app.request("/api/channels/reset", { method: "POST", headers: adminHeaders, body: JSON.stringify({ version: current }) });
};
const itemIds = async (query: string) => {
  const body = (await (await app.request("/api/items?" + query)).json()) as { total: number; items: { external_id: string }[] };
  return { total: body.total, ids: body.items.map((item) => item.external_id).sort() };
};

test("taxonomy 默认返回 8 条出厂频道：顺序、labelStyle、free 隐藏", async () => {
  const body = await readTaxonomy();
  assert.deepEqual(body.channels.map((ch) => ch.key), ["verified", "free", "offline", "news", "opensource", "deal", "info", "pan"]);
  assert.deepEqual(body.defaultChannels.map((ch) => ch.key), body.channels.map((ch) => ch.key));
  assert.equal(body.channels.find((ch) => ch.key === "news")?.labelStyle, "news");
  assert.equal(body.channels.find((ch) => ch.key === "info")?.labelStyle, "news");
  assert.equal(body.channels.find((ch) => ch.key === "free")?.visible, false);
  assert.equal(body.channels.find((ch) => ch.key === "verified")?.visible, true);
});

test("PUT 合法配置：归一化返回、taxonomy 反映、条目/RSS 同口径", async () => {
  const response = await putChannels([
    { key: "verified", label: "白嫖雷达", categories: ["ai", "cloud"], exclude: ["pan"], visible: true },
    { key: "ai-cloud", label: "AI 与云", categories: ["ai", "cloud"], visible: true },
  ]);
  assert.equal(response.status, 200);
  const saved = (await response.json()) as { channels: ChannelConfig[]; defaultChannels: ChannelConfig[]; version: number };
  assert.equal(saved.version, 1);
  assert.deepEqual(saved.channels.map((ch) => ch.order), [0, 1]);
  assert.deepEqual(saved.channels[0]?.exclude, ["pan"]);
  assert.equal(saved.channels[1]?.labelStyle, "category");
  assert.equal(saved.defaultChannels.length, 8);

  const taxonomy = await readTaxonomy();
  assert.deepEqual(taxonomy.channels.map((ch) => ch.key), ["verified", "ai-cloud"]);
  assert.equal(taxonomy.channels[0]?.label, "白嫖雷达");

  const items = await itemIds("preset=ai-cloud&limit=50");
  assert.deepEqual(items.ids, ["ch-ai", "ch-cloud"]);

  const stats = (await (await app.request("/api/stats?preset=ai-cloud")).json()) as { byCategory: { category: string | null }[] };
  assert.deepEqual([...new Set(stats.byCategory.map((row) => row.category))].sort(), ["ai", "cloud"]);

  const rss = await (await app.request("/rss.xml?preset=ai-cloud")).text();
  assert.ok(rss.includes("AI 额度白嫖") && rss.includes("云服务白嫖"));
  assert.equal(rss.includes("网盘资源合集"), false);
  assert.equal(rss.includes("被判拒的 AI 额度"), false);
  assert.equal(rss.includes("过期的 AI 额度"), false);
});

test("未知 preset 不注入默认、不排除分类（与今天一致）", async () => {
  const unknown = await itemIds("preset=not-exist&limit=50");
  const plain = await itemIds("limit=50");
  assert.equal(unknown.total, plain.total);
  assert.deepEqual(unknown.ids, plain.ids);
});

test("非法写入整份拒绝，且不改变上一次成功配置", async () => {
  const before = (await readTaxonomy()).channels;
  const attempts: [unknown, string][] = [
    [{ channels: [] }, "频道列表不能为空"],
    [{ channels: [{ key: "x", label: "X", categories: ["nope"] }] }, "第 1 个频道：分类「nope」不存在"],
    [{ channels: [{ key: "all", label: "X", categories: ["ai"] }] }, "第 1 个频道：key「all」与固定视图重名"],
    [{ channels: [{ key: "dup", label: "X", categories: ["ai"] }, { key: "dup", label: "Y", categories: ["ai"] }] }, "频道 key 重复：dup"],
    [{ channels: [{ key: "solo", label: "X", categories: ["ai"], visible: false }] }, "至少保留 1 个可见频道"],
  ];
  for (const [body, error] of attempts) {
    const response = await putChannels((body as { channels: unknown }).channels);
    assert.equal(response.status, 400);
    assert.deepEqual(((await response.json()) as { error: string }).error, error);
    assert.deepEqual((await readTaxonomy()).channels, before);
  }
});

test("隐藏频道：不进入 UI 白名单，但直连 API 仍可用", async () => {
  const response = await putChannels([
    { key: "verified", label: "真福利", categories: ["ai"], visible: true },
    { key: "quiet", label: "静默频道", categories: ["cloud"], visible: false },
  ]);
  assert.equal(response.status, 200);
  const channels = (await readTaxonomy()).channels;
  assert.deepEqual(visibleChannels(channels).map((ch) => ch.key), ["verified"]);
  assert.equal(readFeedState("?preset=quiet", channels).preset, "verified");
  assert.deepEqual((await itemIds("preset=quiet&limit=50")).ids, ["ch-cloud"]);
});

test("配置 ADMIN_TOKEN 后写接口需要管理凭据，公开读不受影响", async () => {
  const { config } = await import("../src/server/config.ts");
  const mutable = config as unknown as { adminToken: string };
  const original = mutable.adminToken;
  mutable.adminToken = "test-admin";
  try {
    const denied = await app.request("/api/channels", {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ channels: [{ key: "verified", label: "真福利", categories: ["ai"] }] }),
    });
    assert.equal(denied.status, 401);
    assert.equal(((await denied.json()) as { needAuth: boolean }).needAuth, true);
    assert.equal((await app.request("/api/taxonomy")).status, 200);

    const allowed = await app.request("/api/channels", {
      method: "PUT",
      headers: { ...adminHeaders, authorization: "Bearer test-admin" },
      body: JSON.stringify({ channels: [{ key: "verified", label: "真福利", categories: ["ai"] }], version: (await readTaxonomy()).channelsVersion }),
    });
    assert.equal(allowed.status, 200);
  } finally {
    mutable.adminToken = original;
  }
});
test("POST /api/channels/reset 回到 8 条出厂频道", async () => {
  const response = await resetChannelsApi();
  assert.equal(response.status, 200);
  const body = (await response.json()) as { channels: ChannelConfig[] };
  assert.deepEqual(body.channels.map((ch) => ch.key), DEFAULT_CHANNELS.map((ch) => ch.key));
  const taxonomy = await readTaxonomy();
  assert.deepEqual(taxonomy.channels.map((ch) => ch.key), DEFAULT_CHANNELS.map((ch) => ch.key));
  // 恢复出厂后口径回到原样：真福利仍然排除 lottery 且只收 7 天内白嫖
  assert.deepEqual(applyChannelQuery({ preset: "verified" }, taxonomy.channels), { ...FACTORY_QUERY.verified, preset: "verified" });
});

test("改过分类的频道：显式 category 只能收窄，交集为空时命中 0 条", () => {
  const result = validateChannels([{ key: "ai-only", label: "只要 AI", categories: ["ai"] }]);
  assert.equal(result.ok, true);
  if (result.ok !== true) return;
  const channels = result.channels;
  assert.equal(applyChannelQuery({ preset: "ai-only", category: "ai,cloud" }, channels).category, "ai");
  assert.equal(applyChannelQuery({ preset: "ai-only", category: "cloud" }, channels).category, NO_CATEGORY_MATCH);
  // 出厂且没动分类的频道保持旧行为：显式筛选仍然可以越界（不引入新的行为变化）
  assert.equal(applyChannelQuery({ preset: "pan", category: "ai" }).category, "ai");
});

test("条目接口：自建/改过分类的频道不会用显式 category 漏出分类集合外的条目", async () => {
  const response = await putChannels([
    { key: "verified", label: "真福利", categories: ["ai"], visible: true },
  ]);
  assert.equal(response.status, 200);
  // 交集为空 = 0 条，而不是退化成频道默认集合或整站流
  assert.equal((await itemIds("preset=verified&category=cloud&limit=50")).total, 0);
  // 交集非空 = 只留交集里的分类
  assert.deepEqual((await itemIds("preset=verified&category=ai,cloud&limit=50")).ids, ["ch-ai"]);
});


test("阻塞3：空 category= 在列表 / RSS / 导出三处都不让 AI-only 频道混入 cloud", async () => {
  const response = await putChannels([{ key: "ai-only", label: "只要 AI", categories: ["ai"], visible: true }]);
  assert.equal(response.status, 200);

  // 列表
  assert.deepEqual((await itemIds("preset=ai-only&category=&limit=50")).ids, ["ch-ai"]);
  // RSS
  const rss = await (await app.request("/rss.xml?preset=ai-only&category=")).text();
  assert.ok(rss.includes("AI 额度白嫖"));
  assert.equal(rss.includes("云服务白嫖"), false);
  // 导出（json 便于断言标题）
  const exported = (await (await app.request("/api/export?format=json&preset=ai-only&category=")).json()) as { items: { title: string }[] };
  assert.deepEqual(exported.items.map((item) => item.title), ["AI 额度白嫖"]);
  // 三个入口的口径一致：都等于「不带 category 参数」的频道口径
  const plain = await itemIds("preset=ai-only&limit=50");
  assert.deepEqual((await itemIds("preset=ai-only&category=&limit=50")).ids, plain.ids);
});
test("条目接口：category=other 不会把 category 为 NULL 的条目带出来", async () => {
  const db = await import("../src/server/db.ts");
  const { ingestItems } = await import("../src/server/collectors/index.ts");
  ingestItems("rss-nodeseek", [{ externalId: "ch-null", title: "未分类的免费资源", summary: "免费领取，无需付款。", url: "https://example.com/ch/ch-null" }]);
  db.run(
    "UPDATE items SET kind='freebie',category=NULL,obtain='free',ai_keep=1,score=90,published_at=? WHERE external_id=?",
    new Date(now - 86_400_000).toISOString(),
    "ch-null",
  );
  const other = await itemIds("preset=all&category=other&limit=50");
  assert.equal(other.ids.includes("ch-null"), false);
  // 不加分类筛选时它仍在全站流里：NULL 只是不属于 other
  assert.equal((await itemIds("preset=all&limit=50")).ids.includes("ch-null"), true);
});

test("保存必须带版本号：缺 version 是 400，不是无条件写入", async () => {
  const before = await readTaxonomy();
  const response = await app.request("/api/channels", {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify({ channels: [{ key: "verified", label: "无版本", categories: ["ai"] }] }),
  });
  assert.equal(response.status, 400);
  assert.match(((await response.json()) as { error: string }).error, /version/);
  // 整份拒绝，没有写入
  assert.deepEqual((await readTaxonomy()).channels, before.channels);
});

test("版本冲突：旧版本保存返回 409，不覆盖别人刚存下的配置", async () => {
  const stale = (await readTaxonomy()).channelsVersion;
  const first = await putChannels([{ key: "verified", label: "第一份", categories: ["ai"] }], stale);
  assert.equal(first.status, 200);
  assert.equal(((await first.json()) as { version: number }).version, stale + 1);

  // 另一个页面还拿着 stale 版本提交
  const second = await putChannels([{ key: "verified", label: "第二份", categories: ["cloud"] }], stale);
  assert.equal(second.status, 409);
  const conflict = (await second.json()) as { error: string; version: number };
  assert.equal(conflict.version, stale + 1);
  assert.match(conflict.error, /重新加载/);

  // 服务端仍是第一份，版本没被推回去
  const after = await readTaxonomy();
  assert.equal(after.channels[0]?.label, "第一份");
  assert.deepEqual(after.channels[0]?.categories, ["ai"]);
  assert.equal(after.channelsVersion, stale + 1);

  // 带上最新版本就能正常保存
  const retry = await putChannels([{ key: "verified", label: "第二份", categories: ["cloud"] }], stale + 1);
  assert.equal(retry.status, 200);
  assert.equal(((await retry.json()) as { version: number }).version, stale + 2);
});

test("恢复出厂同样要带版本号，落后版本返回 409", async () => {
  const stale = (await readTaxonomy()).channelsVersion;
  const saved = await putChannels([{ key: "verified", label: "改过的", categories: ["ai"] }], stale);
  assert.equal(saved.status, 200);

  const blocked = await resetChannelsApi(stale);
  assert.equal(blocked.status, 409);
  assert.equal((await readTaxonomy()).channels[0]?.label, "改过的");

  const reset = await resetChannelsApi(stale + 1);
  assert.equal(reset.status, 200);
  // 版本继续推进（不归零），见 R2
  assert.equal(((await reset.json()) as { version: number }).version, stale + 2);
});

test("R2：恢复出厂推进版本号，旧页面拿旧版本必须 409（版本不归零）", async () => {
  const stale = (await readTaxonomy()).channelsVersion;
  const first = await putChannels([{ key: "verified", label: "改过的", categories: ["ai"] }], stale);
  assert.equal(first.status, 200);
  const saved = (await first.json()) as { version: number };
  assert.equal(saved.version, stale + 1);

  const reset = await resetChannelsApi(saved.version);
  assert.equal(reset.status, 200);
  const resetBody = (await reset.json()) as { version: number; channels: ChannelConfig[] };
  // 关键：版本继续往上走，不归零
  assert.equal(resetBody.version, saved.version + 1);
  assert.deepEqual(resetBody.channels.map((ch) => ch.key), DEFAULT_CHANNELS.map((ch) => ch.key));
  // 恢复出厂后 settings 里仍有记录，但内容等于出厂频道、版本是新的
  assert.equal((await readTaxonomy()).channelsVersion, saved.version + 1);

  // 还停在重置前版本的旧页面不能再覆盖
  const ghost = await putChannels([{ key: "verified", label: "旧页面", categories: ["cloud"] }], saved.version);
  assert.equal(ghost.status, 409);
  assert.equal((await readTaxonomy()).channels[0]?.label, DEFAULT_CHANNELS[0]!.label);

  // 拿到新版本的页面可以正常保存，且版本继续 +1
  const next = await putChannels([{ key: "verified", label: "新页面", categories: ["cloud"] }], saved.version + 1);
  assert.equal(next.status, 200);
  assert.equal(((await next.json()) as { version: number }).version, saved.version + 2);
});

/**
 * B10：存储里的配置坏了（坏 JSON / 校验不过）以前只 warn 到服务端日志，面板看到的只是「tab 变回出厂」，
 * 排查时无从下手。现在把具体原因经 /api/taxonomy 的 channelsError 透出来，但只给管理员——
 * 普通用户与游客静默用出厂频道，响应里是 null。
 */
test("B10：配置损坏时 taxonomy 带具体错误（仅管理员可见），正常配置为 null", async () => {
  const db = await import("../src/server/db.ts");
  const { config } = await import("../src/server/config.ts");
  const mutable = config as unknown as { adminToken: string };
  const originalToken = mutable.adminToken;
  const adminAuth = { authorization: "Bearer test-admin" };
  const taxonomy = async (headers?: Record<string, string>) =>
    (await (await app.request("/api/taxonomy", headers ? { headers } : undefined)).json()) as {
      channels: ChannelConfig[];
      channelsVersion: number;
      channelsError?: string | null;
    };
  const writeStored = (value: string) =>
    db.run(
      "INSERT INTO settings(key,value,updated_at) VALUES('channels',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
      value,
      new Date().toISOString(),
    );

  mutable.adminToken = "test-admin";
  try {
    // 1) 坏 JSON：回退到出厂频道，但仍然告诉管理员「坏在哪」
    writeStored("{ 这不是 JSON");
    const brokenAdmin = await taxonomy(adminAuth);
    assert.match(String(brokenAdmin.channelsError), /不是合法 JSON/);
    assert.deepEqual(brokenAdmin.channels.map((ch) => ch.key), DEFAULT_CHANNELS.map((ch) => ch.key));
    // 游客视角：静默用出厂频道，不带任何内部细节
    assert.equal((await taxonomy()).channelsError, null);
    // 版本仍取存储值（这里是缺 rev 的旧格式 = 1），旧页面拿它写配置不会把坏数据冲掉
    assert.equal(brokenAdmin.channelsVersion, 1);

    // 2) 校验失败：错误串要指到具体字段（分类不存在），而不是笼统的「配置无效」
    writeStored(JSON.stringify({ rev: 3, channels: [{ key: "verified", label: "真福利", categories: ["not-a-category"] }] }));
    const invalidAdmin = await taxonomy(adminAuth);
    assert.match(String(invalidAdmin.channelsError), /分类「not-a-category」不存在/);
    assert.equal(invalidAdmin.channelsVersion, 3);
    assert.equal((await taxonomy()).channelsError, null);

    // 3) 正常配置：没有错误
    writeStored(JSON.stringify({ rev: 4, channels: [{ key: "verified", label: "真福利", categories: ["ai"] }] }));
    const healthy = await taxonomy(adminAuth);
    assert.equal(healthy.channelsError, null);
    assert.equal(healthy.channelsVersion, 4);
  } finally {
    mutable.adminToken = originalToken;
    db.run("DELETE FROM settings WHERE key = 'channels'");
  }
});
