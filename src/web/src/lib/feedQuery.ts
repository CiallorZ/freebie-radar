import { applyChannelQuery } from "../../../shared/channel-query.ts";
import { isCategory, isContentKind, isObtainMode } from "../../../shared/taxonomy.ts";
import { DEFAULT_CHANNELS, FIXED_VIEW_KEYS, categoriesForPreset, visibleChannels, type ChannelConfig, type ChannelLoadStatus } from "../../../shared/channels.ts";
export type FeedState = {
  preset: string;
  search: string;
  source: string;
  categories: string[];
  lang: "all" | "zh" | "en";
  sort: string;
  range: string;
  priceCap: string;
  minScore: string;
  obtain: string;
  kindFilter: string;
  unreadOnly: boolean;
};

export const DEFAULT_FEED_STATE: FeedState = {
  preset: "verified", search: "", source: "", categories: [], lang: "all", sort: "newest",
  range: "auto", priceCap: "auto", minScore: "all", obtain: "auto", kindFilter: "auto", unreadOnly: false,
};
// 频道白名单不再手写：由 visibleChannels(channels) + FIXED_VIEW_KEYS 拼出，见 readFeedState。
const FIELDS = { preset: "preset", search: "q", source: "source", lang: "filterLang", sort: "sort", range: "range", priceCap: "price", minScore: "score", obtain: "obtain", kindFilter: "kind" } as const;
const DAYS: Record<string, number> = { "1d": 1, "3d": 3, "7d": 7, "30d": 30 };
const pick = (value: string | null, allowed: readonly string[], fallback: string) => value && allowed.includes(value) ? value : fallback;

/**
 * 频道白名单来自运行时频道配置：隐藏的频道 UI 不提供（`?preset=free` 仍回落第一个可见频道，
 * 与改动前一致），但服务端/RSS 直接传该 key 仍然可用。
 *
 * `resolveUnknownPreset: false` 给首屏用：频道配置还没回来时，未知 preset 不能被回落成第一个
 * 可见频道——回落值会写进 state 与地址栏，刷新后自定义频道就永久丢了。
 */
export function readFeedState(
  search: string,
  channels: ChannelConfig[] = DEFAULT_CHANNELS,
  options: { resolveUnknownPreset?: boolean } = {},
): FeedState {
  const p = new URLSearchParams(search);
  const visible = visibleChannels(channels);
  const fallback = visible[0]?.key ?? "verified";
  const requested = p.get("preset");
  const knownPreset = requested !== null && [...visible.map((ch) => ch.key), ...FIXED_VIEW_KEYS].includes(requested);
  const preset = requested !== null && (knownPreset || options.resolveUnknownPreset === false) ? requested : fallback;
  const kind = p.get("kind"), obtain = p.get("obtain");
  return {
    ...DEFAULT_FEED_STATE, preset,
    search: (p.get("q") ?? "").slice(0, 300), source: (p.get("source") ?? "").slice(0, 200),
    // 只丢真正非法的值（拼错、非分类 key）；合法分类即使不在当前频道的收录集合里也保留，交给服务端
    // 按「交集为空 = 命中 0 条」处理——静默删掉会把「这个筛选在该频道没有结果」显示成「没筛选」。
    categories: [...new Set((p.get("category") ?? "").split(",").filter((v) => isCategory(v)))],
    lang: pick(p.get("filterLang"), ["all", "zh", "en"], "all") as FeedState["lang"],
    sort: pick(p.get("sort"), ["newest", "score", "oldest", "expiring", "price_asc"], "newest"),
    range: pick(p.get("range"), ["auto", "all", "1d", "3d", "7d", "30d"], "auto"),
    priceCap: pick(p.get("price"), ["auto", "all", "free", "5", "10", "30", "100"], "auto"),
    minScore: pick(p.get("score"), ["all", "50", "60", "70"], "all"),
    obtain: obtain === "all" || isObtainMode(obtain) ? obtain : "auto",
    kindFilter: kind === "all" || isContentKind(kind) ? kind : "auto",
    unreadOnly: p.get("unread") === "1",
  };
}

/** Keep OAuth, interface-language and workspace parameters; own only feed fields. */
export function writeFeedSearch(search: string, state: FeedState): string {
  const p = new URLSearchParams(search);
  for (const [field, key] of Object.entries(FIELDS) as [keyof typeof FIELDS, string][]) {
    p.delete(key);
    const value = state[field];
    // preset 永远写进地址栏：省略的语义是「第一个可见频道」，而频道顺序/可见性会在站点设置里变，
    // 一旦被省略，链接在配置变化后就指向了别的频道（S2：切一次 tab 就丢 preset 就是从这里来的）。
    if (field === "preset" || value !== DEFAULT_FEED_STATE[field]) p.set(key, value);
  }
  p.delete("category"); p.delete("unread");
  if (state.categories.length) p.set("category", state.categories.join(","));
  if (state.unreadOnly) p.set("unread", "1");
  const result = p.toString();
  return result ? "?" + result : "";
}

export function buildFeedQuery(state: FeedState, now = Date.now(), channels: ChannelConfig[] = DEFAULT_CHANNELS): string {
  const q: Record<string, string | undefined> = { preset: state.preset, sort: state.sort, limit: "100" };
  if (state.search.trim()) q.search = state.search.trim();
  if (state.source) q.source = state.source;
  if (state.categories.length) q.category = state.categories.join(",");
  if (state.lang !== "all") q.lang = state.lang;
  if (state.kindFilter !== "auto") q.kind = state.kindFilter === "all" ? "" : state.kindFilter;
  if (state.obtain !== "auto") q.obtain = state.obtain === "all" ? "" : state.obtain;
  if (state.priceCap === "free") q.freeOnly = "1";
  else if (state.priceCap !== "auto" && state.priceCap !== "all") q.maxPrice = state.priceCap;
  if (state.minScore !== "all") q.minScore = state.minScore;
  if (state.unreadOnly) q.unread = "1";
  if (state.range !== "auto") q.maxAgeDays = state.range === "all" ? "all" : String(DAYS[state.range] ?? 14);
  const days = DAYS[state.range];
  if (days) q.since = new Date(now - days * 86_400_000).toISOString();
  return new URLSearchParams(Object.entries(applyChannelQuery(q, channels)).filter((entry): entry is [string, string] => entry[1] !== undefined)).toString();
}
/**
 * 首屏取数的门槛：
 * - `loading`：配置还没回来，一个请求都不发（未校正的 preset 交给服务端会让列表退化成全站流，
 *   改过分类的频道还会因为客户端旧默认值误判成空）。
 * - `ready`：必须地址栏也按运行时频道重读过了（`synced`），否则取的是校正前的状态。
 * - `error`：配置拿不到时不做全站假死——退到「固定视图」继续能看（见 `requestPreset`），
 *   但绝不冒用出厂频道，也不写地址栏。
 */
export function feedStateReady(status: ChannelLoadStatus, synced: boolean): boolean {
  return status === "error" || (status === "ready" && synced);
}

/**
 * 请求用的 preset。配置加载失败时，非固定视图（频道）一律降到「全部收录」：
 * 固定视图不依赖频道配置，而频道没有运行时配置就只能靠出厂默认值硬猜——那是冒用。
 * 地址栏里的原 preset 保持不动，配置恢复后重新校验。
 */
export function requestPreset(status: ChannelLoadStatus, preset: string): string {
  if (status !== "error") return preset;
  return (FIXED_VIEW_KEYS as readonly string[]).includes(preset) ? preset : "all";
}

/** 频道 tab 的白名单：配置加载失败时为空（不冒用出厂频道），只留固定视图。 */
export function tabChannels(status: ChannelLoadStatus, channels: ChannelConfig[]): ChannelConfig[] {
  return status === "error" ? [] : channels;
}

/** 地址栏重读的触发条件：配置 ready 且还没按它同步过。每次重新取配置都会把 `synced` 清掉，
 *  所以「409 → 重载 → 新配置到达」这条慢路径一定会在取数前重读并归一化 URL（S3）。 */
export function shouldResyncUrl(status: ChannelLoadStatus, synced: boolean): boolean {
  return status === "ready" && !synced;
}

/**
 * 切 preset 时要改的筛选。
 * 用户主动点 tab（`keep === false`）：顺手复位那些「跟着频道走」的默认值，并丢掉该频道收不到的分类。
 * 自动回落（当前频道被删/隐藏，`keep === true`）：只改 preset，其它筛选原样保留（S4）。
 */
export function filtersAfterPresetSwitch(state: FeedState, nextPreset: string, channels: ChannelConfig[] = DEFAULT_CHANNELS, keep = false): Partial<FeedState> {
  if (keep) return { preset: nextPreset };
  const allowed = new Set(categoriesForPreset(nextPreset, channels));
  return {
    preset: nextPreset,
    kindFilter: "auto",
    obtain: "auto",
    priceCap: "auto",
    categories: state.categories.filter((key) => allowed.has(key)),
  };
}

/** 保存频道配置后当前 preset 是否还在；不在（频道被删）就回落到第一个可见频道。 */
export function presetAfterSave(preset: string, channels: ChannelConfig[]): string {
  const visible = visibleChannels(channels);
  const allowed = new Set<string>([...visible.map((ch) => ch.key), ...FIXED_VIEW_KEYS]);
  return allowed.has(preset) ? preset : visible[0]?.key ?? "all";
}

/**
 * 频道配置到达后的 preset 归一化（首屏、返回键回放、409 重载、失败重试都走这条）。
 * - 地址栏显式给了 preset，或用户在配置到达前手动点过频道 → 只校验它是否还存在（被删就落到第一个可见频道）；
 * - 首页（地址栏没有 preset、也没手动选过）→ 按**运行时**顺序取第一个可见频道，
 *   而不是静态的 `verified`：站点设置把「实物福利」拖到第一位后，首页就应该落在它上面。
 * 未识别的 key 一律不原样留着——它发给服务端只会被当成「未知 preset」退化成全站流。
 */
export function resyncPreset(current: string, requestedFromUrl: string | null, channels: ChannelConfig[], pickedDuringLoad = false): string {
  if (requestedFromUrl !== null || pickedDuringLoad) return presetAfterSave(current, channels);
  return visibleChannels(channels)[0]?.key ?? "all";
}

/**
 * 列表请求地址：门槛没到返回 null（useApi 拿 null 不发请求）。
 * `query` 必须是 memo 化（或固定锚点）的 `buildFeedQuery` 结果——不要在这里现算，否则 `since`
 * 每次渲染都不一样，请求串持续变化会让 useApi 反复重发（S5）。
 */
export function feedItemsUrl(ready: boolean, query: string, extra = ""): string | null {
  return ready ? `/api/items?${query}${extra}` : null;
}

/**
 * 个性化排序只在「按分数」视图生效：newest/oldest/expiring/price_asc 下不请求 personal=1，
 * 顺序与改动前逐条一致。服务端还会按有效 sort 再判一次，这里只是不发出误导性请求。
 *
 * 第三个参数是「这次请求有可个性化的状态」，不是「已登录」：
 *   公开站 → 登录用户（个人状态在 user_item_states，访客的状态只在 localStorage）
 *   自建站 → 恒为真（个人状态在 items 全局列，与有没有账号无关）
 * 自建站默认不开登录，若仍按 loggedIn 判断，开关与请求都会永远被关掉。
 */
export function personalizeQueryFlag(sort: string, enabled: boolean, personalizable: boolean): string {
  return enabled && personalizable && sort === "score" ? "&personal=1" : "";
}

/**
 * 个人状态可用性（收藏 / 点赞 / 个性化重排）统一口径，App 与测试共用。
 *
 * - 公开站：必须有登录用户。访客的个人状态只在 localStorage，服务端不参与，
 *   点赞点完刷新就丢，个性化也没有燃料。
 * - 自建站：个人状态就存在 items 全局列上，与有没有账号无关；若这里跟着登录态走，
 *   自建站默认不开登录 → 开关与请求永远不会发出。
 * - **自建站但配了 ADMIN_TOKEN 且当前没解锁**：/api/self/* 会回 401（服务端要求 token，
 *   见 routes.ts 的 /api/self 分支）。此时不能声称「可用」——按钮亮着但点了必失败，
 *   比直接置灰更糟（审查 R3-P2-4）。解锁管理区（带上 Bearer）后 identity.isAdmin 为真，
 *   这里自然恢复可用。
 * - **自建站但开了登录、当前又是匿名访客**：服务端会拒绝 /api/self/*（审查必改第 6 条）。
 *   这条必须与读侧一致 —— 读侧（globalStateHidden）把 items 全局个人列整体清零，所以写入
 *   即使 200 也「刷新就消失」。要么登录走后 /api/me/*，要么把站点登录开关关掉。
 *
 * @param adminGate selfhost 上「配了 ADMIN_TOKEN 但当前请求不带管理员凭据」。
 *   公开站的写入口是 /api/me（登录即可），与此无关，传 false。
 * @param loginEnabled 站点是否开启了登录（selfhost 可从管理面板打开）。开了之后匿名访客
 *   不再是「站长本人」，个人状态既写不进也读不回。
 */
export function personalStateAvailable(
  isPublicSite: boolean,
  loggedIn: boolean,
  adminGate = false,
  loginEnabled = false,
): boolean {
  if (isPublicSite) return loggedIn;
  // 开了登录的自建站：匿名访客没有可读回的个人状态，按钮一律置灰（与 /api/self 的 401 同源）。
  if (loginEnabled && !loggedIn) return false;
  return !adminGate;
}

/**
 * 个人状态的写入落点：必须与「读」一致。
 *
 * 有登录用户 → 写 /api/me/*（user_item_states），因为列表、详情、收藏/已关闭视图、统计
 * 都以「有没有登录用户」为准去读 user_item_states；
 * 没登录的自建站 → 写 /api/self/*（自建站专用个人状态入口，只写 items 的 starred/liked/
 * read_at/ignored_at 这几列）。
 *
 * 为什么不用 /api/items/*：那两条是**管理写入口**，在自建站的 production 部署（Docker 默认
 * NODE_ENV=production）或设了 ADMIN_TOKEN 时会被管理区门禁拦掉——未登录访客无从输密码，
 * 等于点赞/收藏/关闭/标已读永远失败。/api/self/* 放在登录墙之后、管理区门禁之前，
 * 只写个人列（title/url/category 等条目内容一个字都不碰），status 只允许 active↔ignored
 * 的受限往返；站点配了 ADMIN_TOKEN 时仍要求先解锁管理区（见 personalStateAvailable 的 adminGate）。
 *
 * 以前这里按 isPublicSite 猜，自建站一开登录就会「写 items、读 user_item_states」——
 * 点完收藏当场消失。
 */
export function personalStateWritePath(loggedIn: boolean): { item: (id: number) => string; batch: string } {
  return loggedIn
    ? { item: (id: number) => `/api/me/items/${id}`, batch: "/api/me/items/batch" }
    : { item: (id: number) => `/api/self/items/${id}`, batch: "/api/self/items/batch" };
}

/**
 * 筛选条里那几项「继承自频道」的默认标签（形态 / 方式 / 时间）。按**实际请求口径**算：
 * 配置加载失败时会降级成「全部收录」，此时不能继续显示原频道的「真福利 / 7天内」，否则用户会
 * 以为这就是他选的频道（S1）。
 */
export function inheritedFilterLabels(preset: string): { kind: string; obtain: string; range: string } {
  return {
    // 形态选项原本按频道给名字（真福利/好价/开源/要闻/资讯），降级成固定视图时落到「全部」
    kind: preset === "verified" ? "真福利" : preset === "deal" ? "好价" : preset === "opensource" ? "开源" : preset === "news" ? "要闻" : preset === "info" ? "资讯" : "全部",
    obtain: preset === "verified" ? "白嫖+条件" : "不限",
    range: preset === "verified" ? "7天内" : "不限",
  };
}

export function buildStatsQuery(query: string): string {
  const p = new URLSearchParams(query);
  for (const key of ["category", "sort", "limit"]) p.delete(key);
  return p.toString();
}

export function countAdditionalFilters(state: FeedState): number {
  return [state.source, state.categories.length, state.lang !== "all", state.search.trim(), state.minScore !== "all", state.unreadOnly, state.kindFilter !== "auto", state.priceCap !== "auto", state.obtain !== "auto", state.range !== "auto", state.sort !== "newest"].filter(Boolean).length;
}

/** Describe actual enforced constraints, not a blanket claim that AI keep means free. */
export function feedPolicyLabels(query: string): string[] {
  const p = new URLSearchParams(query), labels: string[] = [];
  if (p.get("aiOnly") === "1") labels.push("审核保留");
  else if (p.get("hideRejected") === "1") labels.push("隐藏审核拒绝");
  if (p.get("unexpired") === "1") labels.push("未过期");
  if (p.get("maxAgeDays") === "7") labels.push("近7天");
  if (p.get("obtain") === "free,conditional") labels.push("直接或有条件领取");
  return labels;
}
