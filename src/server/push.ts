import { config, pushEnabled } from "./config.ts";
import { all, get, run, tx } from "./db.ts";
import { matchesEntryNoise, shouldReview } from "./enrich/ai.ts";
import { mergeKey, TitleDeduper, type DedupeEntry } from "./enrich/index.ts";
import { hasValueSignal, URGENT } from "./enrich/noise.ts";
import { filterPushDuplicatesWithAi, type DedupCandidate } from "./enrich/ai-dedup.ts";
import { getAiSettings } from "./enrich/ai-settings.ts";
import { KIND_LABEL, type ContentKind } from "./enrich/kind.ts";
import { OBTAIN_LABEL } from "./enrich/obtain.ts";
import { isBlocked, loadActiveBlockRules } from "./enrich/blocklist.ts";
import { isPermanentTelegramError, sendTelegram } from "./telegram.ts";
import type { FreshItem } from "./collectors/index.ts";
import { CATEGORY_SET, KIND_ORDER, OBTAIN_SET } from "../shared/taxonomy.ts";

/* ------------------------------------------------------------------ *
 * 推送设置（存在 settings 表，网页可改，无需重启）
 * ------------------------------------------------------------------ */

export type PushTiming = "wait_ai" | "instant_first";
export type AiFallbackMode = "strict" | "rule_fallback" | "ignore_ai";
export type PushSourceMode = "all" | "include" | "exclude";
export type QuietAction = "batch" | "drop";

export type PushRoute = {
  id: string;
  name: string;
  enabled: boolean;
  /** 允许的内容形态：freebie / deal / opensource / info；空数组表示不限（自动排除 noise） */
  kinds: string[];
  /** 允许的分类；空数组表示不限 */
  categories: string[];
  /** 允许的获取方式；空数组表示不限 */
  obtainModes: string[];
  /** 主题关键词（任一命中即可）；空数组表示不限 */
  keywords: string[];
  /** 最高价格上限：null 不限 / 0 仅免费 */
  maxPrice: number | null;
  /** 最低评分要求（0-100） */
  minScore: number;
  /** true = 满足高分/急迫条件可即时推送；false = 仅进攒批汇总 */
  instant: boolean;
  /** 可选自定义消息头前缀（覆盖全局 customHeader） */
  header?: string;
};
export type PushSettings = {
  /** 总开关；关掉后即时和攒批都不发，日报仍可单独触发 */
  enabled: boolean;
  /** 推送时机：wait_ai = 先过 AI 审核再推（防误推）；instant_first = 极速抢码先推再后台补审 */
  pushTiming: PushTiming;
  /** wait_ai 时每轮推送前最多同步等几条过 AI（5-60）；超出部分进后台队列并在审完后自动补推 */
  syncPrePushLimit: number;
  /** 后台 AI 补审（超出同步上限或极速模式补审）判定为真福利后，自动补进推送管道 */
  pushAfterBackfill: boolean;
  /** AI 未出结果/被拒绝时的处理：strict = 必须 AI 验真；rule_fallback = 未审到按强信号放行；ignore_ai = 忽略 AI 仅用规则 */
  aiFallbackMode: AiFallbackMode;
  /** 兼容旧字段：等同于 aiFallbackMode !== "ignore_ai" */
  onlyAiKeep: boolean;
  /** 立即推送的评分阈值 */
  instantScore: number;
  /** 进攒批队列的评分阈值 */
  batchScore: number;
  /** 含兑换码是否立即推 */
  instantOnCodes: boolean;
  /** 标题含「限量/先到先得」等词是否立即推 */
  instantOnUrgent: boolean;
  /** 每小时最多推几条（含批次里的单条计数） */
  maxPerHour: number;
  /** 单次立即推送最多几条 */
  maxPerInstant: number;
  /** 攒批间隔（分钟）；0 表示关闭攒批 */
  batchIntervalMin: number;
  /** 一批最多合并几条 */
  maxPerBatch: number;
  /** 是否开启夜间免打扰 */
  quietEnabled: boolean;
  /** 静默时段 "23:30-08:00" */
  quietHours: string;
  /** 投递渠道：telegram 用个人 Bot，webhook 用自定义 HTTP 端点（QQ 桥 / Bark / 飞书 / Slack 都能接） */
  deliverVia: "telegram" | "webhook";
  /** webhook 地址，POST JSON；留空则不投递 */
  webhookUrl: string;
  /** 可选：随请求带 X-Radar-Secret 头，方便接收端校验来源 */
  webhookSecret: string;
  /** 静默时段行为：batch = 转入攒批早上发；drop = 静默期内不发送也不攒批 */
  quietAction: QuietAction;
  /** 静默时段按哪个时区算 */
  timezone: string;
  /** 新帖时效上限（小时）；0 表示不限，默认 72 小时 */
  maxAgeHours: number;
  /** 语言偏好：all 全部 / zh 只看中文 / en 只看英文 */
  langMode: "all" | "zh" | "en";
  /** 数据源过滤模式：all 全部 / include 仅推指定源 / exclude 排除指定源 */
  sourceMode: PushSourceMode;
  /** 配合 sourceMode 使用的数据源 ID 列表 */
  sourceIds: string[];
  /** 推送里是否带价格 */
  includePrice: boolean;
  /** 推送里是否带截止时间 */
  includeDeadline: boolean;
  /** 推送里是否带综合评分 */
  includeScore: boolean;
  /** 推送里是否带获取方式标签（如 有条件/抽奖） */
  includeObtain: boolean;
  /** 推送里是否附带 AI 推荐理由 */
  includeAiReason: boolean;
  /** 自定义即时/攒批消息头前缀（留空使用默认） */
  customHeader: string;
  /** 是否按标题去重（同一游戏被多个源报道只推一次） */
  dedupeByTitle: boolean;
  /** 最高价格上限：null 不限 / 0 仅完全白嫖 / 正数为人民币上限 */
  maxPrice: number | null;
  /** 允许推送的获取方式；空数组表示不限制。默认只推 free */
  obtainModes: string[];
  /** 允许推送的内容形态（freebie / deal / opensource / info）；空数组表示不限（排除 noise） */
  kinds: string[];
  /** 多频道推送路由：非空且有启用路由时，按路由各自条件分流匹配 */
  routes: PushRoute[];
  /** 允许推送的分类白名单；空数组表示全部允许 */
  categories: string[];
  /** 命中「我的订阅」关键词时优先走即时推送 */
  prioritizeSubscribed: boolean;
  /** 将价格、分类、语言、源、AI 筛选同步应用到每日精选 */
  applyToDigest: boolean;
};

export const DEFAULT_SETTINGS: PushSettings = {
  enabled: true,
  pushTiming: "wait_ai",
  syncPrePushLimit: 20,
  pushAfterBackfill: true,
  aiFallbackMode: "rule_fallback",
  onlyAiKeep: true,
  instantScore: 70,
  batchScore: 60,
  instantOnCodes: true,
  instantOnUrgent: true,
  maxPerHour: 24,
  maxPerInstant: 5,
  batchIntervalMin: 30,
  maxPerBatch: 8,
  quietEnabled: true,
  quietHours: "23:30-08:00",
  deliverVia: "telegram",
  webhookUrl: "",
  webhookSecret: "",
  quietAction: "batch",
  timezone: "Asia/Shanghai",
  maxAgeHours: 72,
  langMode: "all",
  sourceMode: "all",
  sourceIds: [],
  includePrice: true,
  includeDeadline: true,
  includeScore: true,
  includeObtain: true,
  includeAiReason: true,
  customHeader: "",
  dedupeByTitle: true,
  maxPrice: null,
  obtainModes: ["free"],
  kinds: ["freebie"],
  routes: [],
  categories: [],
  prioritizeSubscribed: true,
  applyToDigest: true,
};

const SETTINGS_KEY = "push";
/** 分类 / 获取方式 / 形态的合法值统一来自 shared/taxonomy.ts，避免与主页分类漂移 */
const VALID_CATEGORIES: ReadonlySet<string> = CATEGORY_SET;
const VALID_OBTAIN: ReadonlySet<string> = OBTAIN_SET;
/** 可推送形态：noise 是拦截结果，不作为推送目标 */
const VALID_KINDS = new Set<string>(KIND_ORDER);

function numOr(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.round(n), min), max);
}

function normalizeMaxPrice(v: unknown): number | null {
  if (v === null || v === undefined || v === "" || v === "all") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(Math.round(n * 100) / 100, 10000);
}

function normalizeCategories(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((x): x is string => typeof x === "string" && VALID_CATEGORIES.has(x)))];
}

function normalizeObtain(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((x): x is string => typeof x === "string" && VALID_OBTAIN.has(x)))];
}

function normalizeKinds(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((x): x is string => typeof x === "string" && VALID_KINDS.has(x)))];
}

function normalizeRoutes(v: unknown): PushRoute[] {
  if (!Array.isArray(v)) return [];
  const out: PushRoute[] = [];
  for (let i = 0; i < Math.min(v.length, 20); i += 1) {
    const raw = v[i] as Partial<PushRoute> | null;
    if (!raw || typeof raw !== "object") continue;
    const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 40) : "";
    if (!name) continue;
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim().slice(0, 40) : `route-${i + 1}`;
    const keywords = Array.isArray(raw.keywords)
      ? [...new Set(raw.keywords.filter((k): k is string => typeof k === "string").map((k) => k.trim().slice(0, 80)).filter(Boolean))].slice(0, 30)
      : [];
    out.push({
      id,
      name,
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
      kinds: normalizeKinds(raw.kinds),
      categories: normalizeCategories(raw.categories),
      obtainModes: normalizeObtain(raw.obtainModes),
      keywords,
      maxPrice: normalizeMaxPrice(raw.maxPrice),
      minScore: numOr(raw.minScore, 55, 0, 100),
      instant: typeof raw.instant === "boolean" ? raw.instant : true,
      header: typeof raw.header === "string" ? raw.header.trim().slice(0, 40) : undefined,
    });
  }
  return out;
}
function normalizeSourceIds(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((x): x is string => typeof x === "string").map((s) => s.trim().slice(0, 100)).filter(Boolean))].slice(0, 200);
}

export function normalizeSettings(raw: Partial<PushSettings>, base: PushSettings = DEFAULT_SETTINGS): PushSettings {
  const instantScore = numOr(raw.instantScore, base.instantScore, 0, 100);
  const rawBatchScore = numOr(raw.batchScore, base.batchScore, 0, 100);
  const batchScore = Math.min(rawBatchScore, instantScore);

  let aiFallbackMode: AiFallbackMode = base.aiFallbackMode;
  if (raw.aiFallbackMode === "strict" || raw.aiFallbackMode === "rule_fallback" || raw.aiFallbackMode === "ignore_ai") {
    aiFallbackMode = raw.aiFallbackMode;
  } else if (typeof raw.onlyAiKeep === "boolean") {
    if (!raw.onlyAiKeep) aiFallbackMode = "ignore_ai";
    else if (base.aiFallbackMode === "ignore_ai") aiFallbackMode = "rule_fallback";
  }

  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : base.enabled,
    pushTiming: raw.pushTiming === "instant_first" || raw.pushTiming === "wait_ai" ? raw.pushTiming : base.pushTiming,
    syncPrePushLimit: numOr(raw.syncPrePushLimit, base.syncPrePushLimit, 5, 60),
    pushAfterBackfill: typeof raw.pushAfterBackfill === "boolean" ? raw.pushAfterBackfill : base.pushAfterBackfill,
    aiFallbackMode,
    onlyAiKeep: aiFallbackMode !== "ignore_ai",
    instantScore,
    batchScore,
    instantOnCodes: typeof raw.instantOnCodes === "boolean" ? raw.instantOnCodes : base.instantOnCodes,
    instantOnUrgent: typeof raw.instantOnUrgent === "boolean" ? raw.instantOnUrgent : base.instantOnUrgent,
    maxPerHour: numOr(raw.maxPerHour, base.maxPerHour, 1, 200),
    maxPerInstant: numOr(raw.maxPerInstant, base.maxPerInstant, 1, 10),
    batchIntervalMin: numOr(raw.batchIntervalMin, base.batchIntervalMin, 0, 720),
    maxPerBatch: numOr(raw.maxPerBatch, base.maxPerBatch, 1, 20),
    quietEnabled: typeof raw.quietEnabled === "boolean" ? raw.quietEnabled : base.quietEnabled,
  quietHours: typeof raw.quietHours === "string" ? raw.quietHours : base.quietHours,
  deliverVia: raw.deliverVia === "webhook" || raw.deliverVia === "telegram" ? raw.deliverVia : base.deliverVia,
  webhookUrl: typeof raw.webhookUrl === "string" ? raw.webhookUrl.trim().slice(0, 500) : base.webhookUrl,
  webhookSecret: typeof raw.webhookSecret === "string" ? raw.webhookSecret.trim().slice(0, 200) : base.webhookSecret,
    quietAction: raw.quietAction === "drop" || raw.quietAction === "batch" ? raw.quietAction : base.quietAction,
    timezone: typeof raw.timezone === "string" && raw.timezone ? raw.timezone : base.timezone,
    maxAgeHours: numOr(raw.maxAgeHours, base.maxAgeHours, 0, 720),
    langMode: raw.langMode === "zh" || raw.langMode === "en" || raw.langMode === "all" ? raw.langMode : base.langMode,
    sourceMode: raw.sourceMode === "include" || raw.sourceMode === "exclude" || raw.sourceMode === "all" ? raw.sourceMode : base.sourceMode,
    sourceIds: "sourceIds" in raw ? normalizeSourceIds(raw.sourceIds) : base.sourceIds,
    includePrice: typeof raw.includePrice === "boolean" ? raw.includePrice : base.includePrice,
    includeDeadline: typeof raw.includeDeadline === "boolean" ? raw.includeDeadline : base.includeDeadline,
    includeScore: typeof raw.includeScore === "boolean" ? raw.includeScore : base.includeScore,
    includeObtain: typeof raw.includeObtain === "boolean" ? raw.includeObtain : base.includeObtain,
    includeAiReason: typeof raw.includeAiReason === "boolean" ? raw.includeAiReason : base.includeAiReason,
    customHeader: typeof raw.customHeader === "string" ? raw.customHeader.trim().slice(0, 60) : base.customHeader,
    dedupeByTitle: typeof raw.dedupeByTitle === "boolean" ? raw.dedupeByTitle : base.dedupeByTitle,
    maxPrice: "maxPrice" in raw ? normalizeMaxPrice(raw.maxPrice) : base.maxPrice,
    obtainModes: "obtainModes" in raw ? normalizeObtain(raw.obtainModes) : base.obtainModes,
    kinds: "kinds" in raw ? normalizeKinds(raw.kinds) : base.kinds,
    routes: "routes" in raw ? normalizeRoutes(raw.routes) : base.routes,
    categories: "categories" in raw ? normalizeCategories(raw.categories) : base.categories,
    prioritizeSubscribed: typeof raw.prioritizeSubscribed === "boolean" ? raw.prioritizeSubscribed : base.prioritizeSubscribed,
    applyToDigest: typeof raw.applyToDigest === "boolean" ? raw.applyToDigest : base.applyToDigest,
  };
}

export function getPushSettings(): PushSettings {
  const row = get<{ value: string }>("SELECT value FROM settings WHERE key = ?", SETTINGS_KEY);
  if (!row) return { ...DEFAULT_SETTINGS };
  try {
    return normalizeSettings(JSON.parse(row.value) as Partial<PushSettings>, DEFAULT_SETTINGS);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function savePushSettings(patch: Partial<PushSettings>): PushSettings {
  const cur = getPushSettings();
  const merged = normalizeSettings(patch, cur);
  run(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    SETTINGS_KEY,
    JSON.stringify(merged),
    new Date().toISOString(),
  );
  // 热更新攒批定时器：避免从 0 改成 10 分钟或缩短周期后要重启或干等上一周期
  if (schedulerStarted) rescheduleFlush();
  return merged;
}

/* ------------------------------------------------------------------ *
 * 语言识别 / 标题归一化 / 过滤判定（与前端筛选同源）
 * ------------------------------------------------------------------ */

const CJK = /[\u4e00-\u9fff\u3400-\u4dbf]/g;

export function detectLang(text: string): "zh" | "en" {
  const cjk = (text.match(CJK) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  if (cjk === 0) return "en";
  return cjk / Math.max(cjk + latin, 1) > 0.15 ? "zh" : "en";
}

export function titleKey(title: string): string {
  return mergeKey(title);
}

function langAllowed(item: { title: string }, s: PushSettings): boolean {
  if (s.langMode === "all") return true;
  return detectLang(item.title) === s.langMode;
}

export function sourceAllowed(sourceId: string | undefined, s: PushSettings): boolean {
  if (s.sourceMode === "all" || !sourceId) return true;
  if (s.sourceMode === "include") return s.sourceIds.includes(sourceId);
  if (s.sourceMode === "exclude") return !s.sourceIds.includes(sourceId);
  return true;
}

export function priceAllowed(
  item: { price?: number | null; isFree?: boolean; obtain?: string | null },
  maxPrice: number | null,
): boolean {
  if (maxPrice === null) return true;
  const free = item.isFree === true || item.price === 0;
  if (maxPrice === 0) {
    if (item.obtain === "paid") return false;
    if (item.obtain && item.obtain !== "free" && item.obtain !== "conditional") return false;
    return free;
  }
  if (free) return true;
  return typeof item.price === "number" && item.price <= maxPrice;
}

export function aiAllowed(
  item: { title: string; score: number; codes: string[]; aiKeep?: boolean | null; kind?: string | null },
  onlyAiKeepOrSettings: boolean | PushSettings,
): boolean {
  const mode: AiFallbackMode =
    typeof onlyAiKeepOrSettings === "boolean"
      ? onlyAiKeepOrSettings
        ? "rule_fallback"
        : "ignore_ai"
      : onlyAiKeepOrSettings.aiFallbackMode;

  if (mode === "ignore_ai") return true;
  if (item.aiKeep === false || item.kind === "noise") return false;
  if (item.aiKeep === true) return true;
  // 还没有 AI 结论（aiKeep === null | undefined）
  if (!shouldReview()) return true;
  if (mode === "strict") return false;
  return item.codes.length > 0 || (item.score >= 70 && hasValueSignal(item.title, item.kind));
}

export function categoryAllowed(category: string | null | undefined, allow: string[]): boolean {
  if (!allow.length) return true;
  return Boolean(category && allow.includes(category));
}

export function obtainAllowed(obtain: string | null | undefined, allow: string[]): boolean {
  if (!allow.length) return true;
  return allow.includes(obtain ?? "free");
}

export function kindAllowed(kind: string | null | undefined, allow: string[]): boolean {
  if (!allow.length) return kind !== "noise";
  return allow.includes(kind ?? "freebie");
}

export function matchPushRoute(
  item: {
    title: string;
    summary?: string | null;
    score: number;
    price?: number | null;
    isFree?: boolean;
    kind?: string | null;
    category?: string | null;
    obtain?: string | null;
  },
  routes: PushRoute[],
): PushRoute | null {
  const enabled = routes.filter((r) => r.enabled);
  if (!enabled.length) return null;
  const hay = (item.title + " " + (item.summary ?? "")).toLowerCase();
  for (const r of enabled) {
    if (!kindAllowed(item.kind, r.kinds)) continue;
    if (!categoryAllowed(item.category, r.categories)) continue;
    if (!obtainAllowed(item.obtain, r.obtainModes)) continue;
    if (!priceAllowed(item, r.maxPrice)) continue;
    if (r.keywords.length && !r.keywords.some((kw) => hay.includes(kw.toLowerCase()))) continue;
    if (item.score < r.minScore) continue;
    return r;
  }
  return null;
}

export function freshEnoughForPush(
  publishedAt: string | null | undefined,
  maxAgeHours = 72,
  nowMs = Date.now(),
): boolean {
  if (maxAgeHours <= 0 || !publishedAt) return true;
  const ts = Date.parse(publishedAt);
  if (Number.isNaN(ts)) return true;
  return nowMs - ts <= maxAgeHours * 3_600_000;
}

export type FilterRejectReason = "stale" | "source" | "lang" | "kind" | "category" | "price" | "ai" | "obtain" | "route";

export function checkPushFilter(
  item: {
    sourceId?: string;
    title: string;
    summary?: string | null;
    score: number;
    codes: string[];
    price?: number | null;
    isFree?: boolean;
    aiKeep?: boolean | null;
    kind?: string | null;
    category?: string | null;
    obtain?: string | null;
    publishedAt?: string | null;
  },
  s: PushSettings,
): FilterRejectReason | null {
  if (!freshEnoughForPush(item.publishedAt, s.maxAgeHours)) return "stale";
  if (!sourceAllowed(item.sourceId, s)) return "source";
  if (!langAllowed(item, s)) return "lang";
  if (!aiAllowed(item, s)) return "ai";

  const hasEnabledRoutes = s.routes?.some((r) => r.enabled);
  if (hasEnabledRoutes) {
    return matchPushRoute(item, s.routes) ? null : "route";
  }

  if (!kindAllowed(item.kind, s.kinds ?? [])) return "kind";
  if (!categoryAllowed(item.category, s.categories)) return "category";
  if (!priceAllowed(item, s.maxPrice)) return "price";
  if (!obtainAllowed(item.obtain, s.obtainModes)) return "obtain";
  return null;
}

/** 推送与日报共用的筛选检查：时效 / 源 / 语言 / 形态 / 分类 / 最高价格 / AI 验真 / 获取方式 / 多路由。 */
export function passesPushFilters(
  item: {
    sourceId?: string;
    title: string;
    summary?: string | null;
    score: number;
    codes: string[];
    price?: number | null;
    isFree?: boolean;
    aiKeep?: boolean | null;
    kind?: string | null;
    category?: string | null;
    obtain?: string | null;
    publishedAt?: string | null;
  },
  s: PushSettings,
): boolean {
  return checkPushFilter(item, s) === null;
}

function matchSubscriptions(item: { title: string; summary?: string | null }, keywords: string[]): string[] {
  if (!keywords.length) return [];
  const text = (item.title + " " + (item.summary ?? "")).toLowerCase();
  return keywords.filter((k) => text.includes(k.toLowerCase()));
}

function fmtPrice(item: FreshItem): string | null {
  if (item.isFree) return "免费";
  if (typeof item.price !== "number" || item.price <= 0) return null;
  const v = item.price < 1 ? "<1" : String(Math.round(item.price));
  return "约 ¥" + v;
}

function fmtDeadline(item: FreshItem): string | null {
  if (!item.expiresAt) return null;
  const t = new Date(item.expiresAt).getTime();
  if (Number.isNaN(t)) return null;
  const days = Math.ceil((t - Date.now()) / 86_400_000);
  if (days < 0) return null;
  if (days === 0) return "今天截止";
  if (days <= 14) return days + " 天后截止";
  return null;
}

export const SOURCE_SHORT: Record<string, string> = {
  "linuxdo-welfare": "LINUX DO 福利",
  "linuxdo-resource": "LINUX DO 资源",
  "linuxdo-develop": "LINUX DO 开发调优",
  "linuxdo-news": "LINUX DO 前沿快讯",
  "linuxdo-domestic": "LINUX DO 国产替代",
  "tg-pan-yunpan": "TG 网盘资源",
  "tg-pan-yiove": "TG Yiove 资源",
  "v2ex-free": "V2EX 免费赠送",
  "v2ex-deals": "V2EX 优惠",
  "v2ex-share": "V2EX 分享",
  "v2ex-promotions": "V2EX 推广",
  "v2ex-cloud": "V2EX 云",
  "xiaoheihe-search": "小黑盒",
  "zhihu-search": "知乎",
  "xhs-search": "小红书",
  gamerpower: "GamerPower",
  "epic-free": "Epic 喜加一",
  "steam-free": "Steam 限免",
  "gog-free": "GOG 限免",
  "cheapshark-free": "CheapShark",
  "rss-isthereanydeal": "ITAD 喜加一",
  "rss-indiegamebundles": "IndieGameBundles",
  "rss-ggdeals": "GG.deals",
  "rss-reddit-freegames": "Reddit 游戏",
  "rss-reddit-freegamesonsteam": "Reddit Steam",
  "rss-reddit-efreebies": "Reddit 电子福利",
  "rss-reddit-gamedeals": "Reddit GameDeals",
  "rss-reddit-freebies": "Reddit Freebies",
  "rss-reddit-apphookup": "AppHookup 限免",
  "rss-reddit-freeebooks": "Reddit 电子书",
  "rss-reddit-googleplay": "GooglePlay 限免",
  "rss-keylol": "其乐",
  "rss-slickdeals": "Slickdeals",
  "rss-heyitsfree": "HeyItsFree",
  "rss-freebieshark": "FreebieShark",
  "rss-giveawayoftheday": "今日限免软件",
  "rss-vonbeau": "VonBeau",
  "rss-hip2save": "Hip2Save",
  "rss-ozbargain": "OzBargain",
  "rss-lowendbox": "LowEndBox",
  "rss-iplaysoft": "异次元软件",
  "tg-freegames": "TG 游戏情报",
  "tg-cn-deals": "TG 中文羊毛",
  "bsky-gamedeals": "Bluesky 游戏",
  "bsky-plugins": "Bluesky 插件",
  "rss-nodeseek": "NodeSeek",
  "rss-sharewareonsale": "正版限免",
  "rss-tickcoupon": "终身限免",
  "rss-fuliba": "福利吧",
  "rss-52pojie": "吾爱破解",
  "rss-smzdm": "什么值得买",
  "github-free-for-dev": "GitHub",
};

export function sourceLabel(id: string): string {
  return SOURCE_SHORT[id] ?? id;
}

/* ------------------------------------------------------------------ *
 * 静默时段
 * ------------------------------------------------------------------ */

function parseHHMM(s: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

export function inQuietHours(quiet: string, at = new Date()): boolean {
  const [from, to] = quiet.split("-");
  const a = parseHHMM(from ?? "");
  const b = parseHHMM(to ?? "");
  if (a === null || b === null) return false;
  const now = at.getHours() * 60 + at.getMinutes();
  if (a === b) return false;
  if (a < b) return now >= a && now < b;
  return now >= a || now < b;
}

function zonedMinutes(timezone: string, at: Date): number {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(at);
    const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
    const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
    return (h % 24) * 60 + m;
  } catch {
    return at.getHours() * 60 + at.getMinutes();
  }
}

export function inQuietHoursZoned(quiet: string, timezone: string, at = new Date()): boolean {
  const [from, to] = quiet.split("-");
  const a = parseHHMM(from ?? "");
  const b = parseHHMM(to ?? "");
  if (a === null || b === null) return false;
  const now = zonedMinutes(timezone, at);
  if (a === b) return false;
  if (a < b) return now >= a && now < b;
  return now >= a || now < b;
}

export function isQuietNow(s = getPushSettings(), at = new Date()): boolean {
  if (!s.quietEnabled) return false;
  return inQuietHoursZoned(s.quietHours, s.timezone, at);
}

/* ------------------------------------------------------------------ *
 * 候选筛选
 * ------------------------------------------------------------------ */

export type Decision = { push: boolean; reason: string; urgent: boolean; route?: PushRoute | null };

export function decide(item: FreshItem, s: PushSettings, subHits: string[], route: PushRoute | null = null): Decision {
  if (matchesEntryNoise(item.title)) return { push: false, reason: "", urgent: false, route };
  if (s.aiFallbackMode !== "ignore_ai" && (item.aiKeep === false || item.kind === "noise")) {
    return { push: false, reason: "", urgent: false, route };
  }
  const routeTag = route ? `[${route.name}] ` : "";
  if (route && !route.instant) {
    return { push: false, reason: "", urgent: false, route };
  }
  if (s.prioritizeSubscribed && subHits.length > 0) {
    return { push: true, reason: routeTag + "订阅命中：" + subHits.join("/"), urgent: true, route };
  }
  if (s.instantOnCodes && item.codes.length > 0) return { push: true, reason: routeTag + "含兑换码", urgent: true, route };
  if (s.instantOnUrgent && URGENT.test(item.title) && item.score >= 40) {
    return { push: true, reason: routeTag + "限量/限时", urgent: true, route };
  }
  const scoreGate = route ? Math.max(s.instantScore, route.minScore) : s.instantScore;
  if (item.score >= scoreGate) return { push: true, reason: routeTag + "高分 " + Math.round(item.score), urgent: false, route };
  return { push: false, reason: "", urgent: false, route };
}

export function canEnterBatch(item: FreshItem, s: PushSettings, d: Decision): boolean {
  if (matchesEntryNoise(item.title)) return false;
  if (s.aiFallbackMode !== "ignore_ai" && (item.aiKeep === false || item.kind === "noise")) return false;
  // 已通过 AI 验真或命中白嫖/特价/开源任一频道价值信号即可进攒批，不再被纯中文 DEAL_HINT 卡死
  const hasSignal = item.aiKeep === true || hasValueSignal(item.title, item.kind);
  if (!hasSignal && !d.push) return false;
  const batchGate = d.route ? d.route.minScore : s.batchScore;
  return item.score >= batchGate || d.push;
}

/** 近 N 小时已推送条目（带 canonical_id 聚类键），供 AI 语义去重与规则去重共用。 */
function recentPushedEntries(windowHours = 48): DedupCandidate[] {
  return all<{
    id: number;
    title: string;
    summary: string | null;
    urlKey: string | null;
    canonicalId: number | null;
    category: string | null;
    kind: string | null;
    publishedAt: string | null;
  }>(
    `SELECT id, title, summary, url_key AS urlKey, canonical_id AS canonicalId, category, kind,
            COALESCE(published_at, first_seen_at) AS publishedAt
       FROM items WHERE pushed_at IS NOT NULL AND pushed_at >= ?`,
    new Date(Date.now() - Math.max(windowHours, 6) * 3_600_000).toISOString(),
  );
}

function recentPushedSeeds(includeQueue = true): DedupeEntry[] {
  const rows = recentPushedEntries(24);
  if (!includeQueue || !queue.length) return rows;
  return [...rows, ...queue.map((q) => ({ title: q.item.title, canonicalId: q.item.canonicalId ?? null }))];
}

function pushedLastHour(): number {
  return (
    get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM items WHERE pushed_at IS NOT NULL AND pushed_at >= ?",
      new Date(Date.now() - 3_600_000).toISOString(),
    )?.n ?? 0
  );
}

/**
 * 即时通道这一轮到底能发几条、几条要顺延进攒批。
 * 预览和真实推送共用这一个函数，保证「界面说会发 5 条」和实际发出去的一致。
 */
export function planInstant(instantCount: number, s: PushSettings, usedThisHour: number): { send: number; defer: number; budget: number } {
  const budget = Math.max(0, s.maxPerHour - usedThisHour);
  const send = Math.min(instantCount, s.maxPerInstant, budget);
  return { send, defer: instantCount - send, budget };
}

/* ------------------------------------------------------------------ *
 * 攒批队列
 * ------------------------------------------------------------------ */

type QueueItem = { id: number; sourceId: string; item: FreshItem; subHits?: string[]; route?: PushRoute | null; reason?: string };
/** 队列上限：原实现是 `slice(-200)` 静默截断，现在超限会删最旧的并打日志。 */
const QUEUE_LIMIT = 200;
/** 同一条最多重试几次：到顶后在 push_pending 里留 last_error，不再入队（避免打爆下游）。 */
const MAX_SEND_ATTEMPTS = 8;
/**
 * 认领租期：认领后这么久还没发出去的，允许被别的进程重新认领。
 * 取 5 分钟是为了「进程崩溃后不用人工捞」——正常一次 flush 在秒级完成，租期只兜崩溃。
 */
const CLAIM_TTL_MS = 5 * 60_000;
/** 认领者标识：写进 push_pending_claims 便于排查是谁拿着。 */
const CLAIM_OWNER = `pid-${process.pid}`;
let queue: QueueItem[] = [];
let flushTimer: NodeJS.Timeout | null = null;
let schedulerStarted = false;
/** 防止定时器与手动「立即发送」并发跑两遍，把同一批发两次。 */
let flushing = false;

/** 队列长度以库为准：内存那份只是本次进程里的副本，跨进程写入的待发行也必须算进来。 */
export function queueSize(): number {
  return pushPendingStats().pending;
}

/**
 * 队列落库（表 `push_pending`，迁移 v35）。
 *
 * 以前 `queue` 只是一个内存数组 + `slice(-200)`：进程重启就丢（用户收不到已承诺的推送），
 * 超过 200 条静默截断、连日志都没有。现在每条入队都写一行，启动时按行恢复。
 *
 * 粒度说明：这个队列是**全局广播**队列，一条元素 = 一个条目（`enqueue` 按 item_id 去重），
 * 所以 `UNIQUE(item_id)` 是正确的；面向单个用户的投递走 user-push 自己的
 * `user_push_deliveries` 表（per user × item），不经过这里。
 */
type PendingRow = { row_id: number; item_id: number; source_id: string; payload: string; attempts: number };

function insertPending(entry: QueueItem): void {
  run(
    "INSERT OR IGNORE INTO push_pending (item_id, source_id, payload, attempts, created_at) VALUES (?, ?, ?, 0, ?)",
    entry.id,
    entry.sourceId,
    JSON.stringify({ item: entry.item, subHits: entry.subHits, route: entry.route ?? null, reason: entry.reason }),
    new Date().toISOString(),
  );
}

function removePending(itemIds: readonly number[]): void {
  if (!itemIds.length) return;
  const placeholders = itemIds.map(() => "?").join(",");
  run(`DELETE FROM push_pending WHERE item_id IN (${placeholders})`, ...itemIds);
  // 认领行跟着走：否则同一 item id 再次入队时会被一条过期认领挡住（最多挡一个租期）
  run(`DELETE FROM push_pending_claims WHERE item_id IN (${placeholders})`, ...itemIds);
  // 永久失败标记跟着走：否则同一 item id 再次入队会被它挡住，永远发不出去
  run(`DELETE FROM push_permanent_failures WHERE item_id IN (${placeholders})`, ...itemIds);
}

/** 释放认领（发送失败要立刻让下一次 flush 能重试，不必等租期到期）。 */
function releaseClaims(itemIds: readonly number[]): void {
  if (!itemIds.length) return;
  const placeholders = itemIds.map(() => "?").join(",");
  run(`DELETE FROM push_pending_claims WHERE item_id IN (${placeholders})`, ...itemIds);
}
/**
 * 发送失败：按「能不能重试」分开处理，并记 last_error。
 *
 * - **可重试**（网络错误 / AbortSignal 超时 / 5xx / 429 限流）：attempts + 1 回队，
 *   到 MAX_SEND_ATTEMPTS 后不再重试（givenUp）。
 * - **永久失败**（4xx：400 文本超限、401 token 失效、403 bot 被踢、404 chat 不存在）：
 *   **完全不动 attempts**，只落一条 push_permanent_failures 标记。这类错误重试 8 轮也不会变好，
 *   以前这么干的结果是「配置错了整批静默消失、面板上一切正常」，现在它会被算进
 *   pushPendingStats().permanentlyFailed 并在推送面板上显示出来。
 *
 * 返回「还能继续重试」的 item id 集合（永久失败与已到上限的都不在里面）。
 */
function markPendingFailure(itemIds: readonly number[], err: unknown): Set<number> {
  const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
  const permanent = isPermanentTelegramError(err);
  const retryable = new Set<number>();
  const now = new Date().toISOString();
  tx(() => {
    for (const itemId of itemIds) {
      run("UPDATE push_pending SET last_error = ? WHERE item_id = ?", message, itemId);
      if (permanent) {
        run(
          `INSERT INTO push_permanent_failures (item_id, error, failed_at) VALUES (?, ?, ?)
           ON CONFLICT(item_id) DO UPDATE SET error = excluded.error, failed_at = excluded.failed_at`,
          itemId,
          message,
          now,
        );
        continue;
      }
      run("UPDATE push_pending SET attempts = attempts + 1 WHERE item_id = ?", itemId);
      const row = get<{ attempts: number }>("SELECT attempts FROM push_pending WHERE item_id = ?", itemId);
      if ((row?.attempts ?? 0) < MAX_SEND_ATTEMPTS) retryable.add(itemId);
    }
  });
  return retryable;
}

/**
 * 启动时从表里恢复未发送项。已经重试到上限的行留在表里（带 last_error）供排查，但不再入队；
 * 永久失败（4xx）的行同样留在表里，只是永远不再进内存队列。
 * 返回恢复条数与「已放弃」条数。
 */
export function restorePending(): { restored: number; givenUp: number } {
  const rows = all<{ item_id: number; source_id: string; payload: string; attempts: number }>(
    `SELECT p.item_id, p.source_id, p.payload, p.attempts FROM push_pending p
      WHERE NOT EXISTS (SELECT 1 FROM push_permanent_failures f WHERE f.item_id = p.item_id)
      ORDER BY p.id ASC`,
  );
  const seen = new Set(queue.map((q) => q.id));
  let restored = 0;
  let givenUp = 0;
  for (const row of rows) {
    if (row.attempts >= MAX_SEND_ATTEMPTS) {
      givenUp += 1;
      continue;
    }
    if (seen.has(row.item_id)) continue;
    try {
      const parsed = JSON.parse(row.payload) as { item?: FreshItem; subHits?: string[]; route?: PushRoute | null; reason?: string };
      if (!parsed?.item) throw new Error("payload 缺少 item");
      seen.add(row.item_id);
      queue.push({ id: row.item_id, sourceId: row.source_id, item: parsed.item, subHits: parsed.subHits, route: parsed.route ?? null, reason: parsed.reason });
      restored += 1;
    } catch (err) {
      // 坏行直接剔掉，否则每次启动都会卡在它上面
      console.error(`[push] push_pending 第 ${row.item_id} 条 payload 损坏，已删除:`, err instanceof Error ? err.message : String(err));
      removePending([row.item_id]);
    }
  }
  return { restored, givenUp };
}

/**
 * 从库里「原子认领」一批待发条目。
 *
 * 关键一：出队必须读库，不能只信启动时读进内存的那一份——否则进程 A 入库、进程 B 启动后
 * （或本进程关掉推送再打开）内存里没有这些行，实际一条都发不出去。
 *
 * 关键二：必须是原子认领。只做 SELECT 的话两个进程能同时读到同一条、各发一次；
 * 这里用一条 `INSERT … SELECT … ON CONFLICT DO UPDATE … RETURNING` 写认领表：
 * 只要认领行不是「本进程刚写的」，另一个连接就选不到它。租期（CLAIM_TTL_MS）到期后
 * 允许被重新认领，进程崩溃不会留下永久卡住的行。
 */
export const PUSH_CLAIM_SQL = `INSERT INTO push_pending_claims (item_id, claimed_at, claimed_by)
     SELECT p.item_id, ?, ? FROM push_pending p
      WHERE p.attempts < ?
        AND NOT EXISTS (
          SELECT 1 FROM push_pending_claims c
           WHERE c.item_id = p.item_id AND c.claimed_at > ?
        )
        AND NOT EXISTS (SELECT 1 FROM push_permanent_failures f WHERE f.item_id = p.item_id)
      ORDER BY p.id ASC
      LIMIT ?
     ON CONFLICT(item_id) DO UPDATE SET claimed_at = excluded.claimed_at, claimed_by = excluded.claimed_by
     RETURNING item_id`;

function claimPending(limit: number): QueueItem[] {
  if (limit <= 0) return [];
  const now = new Date().toISOString();
  const staleBefore = new Date(Date.now() - CLAIM_TTL_MS).toISOString();
  const claimedIds = all<{ item_id: number }>(
    PUSH_CLAIM_SQL,
    now,
    CLAIM_OWNER,
    MAX_SEND_ATTEMPTS,
    staleBefore,
    limit,
  ).map((row) => row.item_id);
  if (!claimedIds.length) return [];
  const rows = all<{ item_id: number; source_id: string; payload: string; attempts: number }>(
    `SELECT item_id, source_id, payload, attempts FROM push_pending WHERE item_id IN (${claimedIds.map(() => "?").join(",")}) ORDER BY id ASC`,
    ...claimedIds,
  );
  const claimed: QueueItem[] = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.payload) as { item?: FreshItem; subHits?: string[]; route?: PushRoute | null; reason?: string };
      if (!parsed?.item) throw new Error("payload 缺少 item");
      claimed.push({
        id: row.item_id,
        sourceId: row.source_id,
        item: parsed.item,
        subHits: parsed.subHits,
        route: parsed.route ?? null,
        reason: parsed.reason,
      });
    } catch (err) {
      console.error(`[push] push_pending 第 ${row.item_id} 条 payload 损坏，已删除:`, err instanceof Error ? err.message : String(err));
      removePending([row.item_id]);
    }
  }
  if (claimed.length) {
    // 内存里同步摘掉，防止同一批在别的路径上再被选中
    const ids = new Set(claimed.map((entry) => entry.id));
    queue = queue.filter((entry) => !ids.has(entry.id));
  }
  return claimed;
}
/**
 * 队列与库里的待发 / 放弃 / 永久失败数量（面板/排查用）。
 *
 * 三个数互不重叠：
 * - `pending`：还能发（attempts < 上限，且没被标永久失败）——面板上的「攒批队列」用它；
 * - `givenUp`：重试到上限（可重试类错误累计 MAX_SEND_ATTEMPTS 次）后不再发，行留在表里供排查；
 * - `permanentlyFailed`：4xx 这类配置性错误，一次都不重试，行同样留着带 last_error。
 * 后两个以前没有任何出口，于是「配置错了整批发不出去」在面板上看起来一切正常。
 */
export function pushPendingStats(): { pending: number; givenUp: number; permanentlyFailed: number } {
  const live = "NOT EXISTS (SELECT 1 FROM push_permanent_failures f WHERE f.item_id = push_pending.item_id)";
  const pending = get<{ n: number }>(`SELECT COUNT(*) AS n FROM push_pending WHERE attempts < ? AND ${live}`, MAX_SEND_ATTEMPTS)?.n ?? 0;
  const givenUp = get<{ n: number }>(`SELECT COUNT(*) AS n FROM push_pending WHERE attempts >= ? AND ${live}`, MAX_SEND_ATTEMPTS)?.n ?? 0;
  // 只有 push_pending 里还有对应待发行的才算：标记比待发行活得久没意义（removePending 会把两者一起删）
  const permanentlyFailed =
    get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM push_permanent_failures f
        WHERE EXISTS (SELECT 1 FROM push_pending p WHERE p.item_id = f.item_id)`,
    )?.n ?? 0;
  return { pending, givenUp, permanentlyFailed };
}

/**
 * 恢复用：清空内存队列（模拟进程重启），不动数据库。
 *
 * 定时器与调度标志一起清掉：只清 `queue` 会把上一轮测试挂的 flush 定时器留到下一轮，
 * 定时器到点后用新的用例状态再发一次，跨用例串味且难查。
 */
export function resetPushQueueForTests(): void {
  queue = [];
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  schedulerStarted = false;
}

function trimQueue(): void {
  if (queue.length <= QUEUE_LIMIT) return;
  const dropCount = queue.length - QUEUE_LIMIT;
  // 丢最旧的：新条目更可能还值得推（协调者确认）
  const dropped: QueueItem[] = queue.splice(0, dropCount);
  removePending(dropped.map((entry) => entry.id));
  console.warn(
    `[push] 攒批队列超过上限 ${QUEUE_LIMIT}，丢弃最旧的 ${dropCount} 条（原因：攒批窗口内消化不完；` +
      `可调大 maxPerBatch / maxPerHour 或缩短 batchIntervalMin）`,
  );
}

/** 入队（导出供测试与运维排查使用）：先去重落库，再进内存队列，最后按上限裁掉最旧的。 */
export function enqueue(entries: QueueItem[]): void {
  const seen = new Set(queue.map((q) => q.id));
  const added: QueueItem[] = [];
  for (const e of entries) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    added.push(e);
  }
  if (added.length) {
    // 先落库再进内存：落库失败的条目宁可不发，也不能出现「发了但没记录」/「重启后重复发」
    tx(() => {
      for (const entry of added) insertPending(entry);
    });
    queue.push(...added);
    trimQueue();
  }
  // 入队即确保有定时器在跑：否则攒批关闭后再打开、或调度器晚于入队启动时，队列会一直躺着
  scheduleFlush();
}

function scheduleFlush(): void {
  if (flushTimer) return;
  const s = getPushSettings();
  if (!s.enabled || !pushEnabled || s.batchIntervalMin <= 0) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    // 定时器是 `void` 调用的，没有地方接住 rejection：这里漏掉一个 catch，
    // 认领之后的二次回查 / AI 去重抛错就会变成 unhandledRejection 把整个进程带走。
    void flushBatch()
      .catch((err: unknown) => {
        console.error("[push] 攒批冲刷异常:", err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        scheduleFlush();
      });
  }, s.batchIntervalMin * 60_000);
  flushTimer.unref?.();
}

function rescheduleFlush(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  scheduleFlush();
}

export function startPushScheduler(): void {
  schedulerStarted = true;
  const s = getPushSettings();
  if (!s.enabled || !pushEnabled) return;
  // 先把上次进程留下的未发送项读回来，再排定时器：否则重启等于把队列丢了
  const { restored, givenUp } = restorePending();
  if (restored) console.log(`[push] 从 push_pending 恢复 ${restored} 条待发条目`);
  if (givenUp) console.log(`[push] ${givenUp} 条已超过重试上限（${MAX_SEND_ATTEMPTS} 次），保留在 push_pending 供排查，不再发送`);
  scheduleFlush();
  console.log("[push] 攒批调度已启动，间隔 " + s.batchIntervalMin + " 分钟");
}

/* ------------------------------------------------------------------ *
 * 消息组装
 * ------------------------------------------------------------------ */

export function parseAiMeta(aiRaw: string | null): { aiKeep: boolean | null; aiReason: string | null } {
  if (!aiRaw) return { aiKeep: null, aiReason: null };
  try {
    const parsed = JSON.parse(aiRaw) as { keep?: boolean; reason?: string };
    return {
      aiKeep: typeof parsed.keep === "boolean" ? parsed.keep : null,
      aiReason: typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : null,
    };
  } catch {
    return { aiKeep: null, aiReason: null };
  }
}

export function itemBlock(sourceId: string, it: FreshItem, s: PushSettings, seq?: number, subHits: string[] = []): string[] {
  const lines: string[] = [];
  const prefix = seq === undefined ? "" : seq + ". ";
  const meta: string[] = [sourceLabel(sourceId)];
  const kindTag = it.kind && it.kind !== "freebie" && it.kind !== "noise" ? KIND_LABEL[it.kind as ContentKind] : null;
  if (kindTag) meta.push(kindTag);
  const price = s.includePrice ? fmtPrice(it) : null;
  if (price) meta.push(price);
  if (s.includeObtain && it.obtain && it.obtain !== "free") {
    meta.push(OBTAIN_LABEL[it.obtain as keyof typeof OBTAIN_LABEL] ?? it.obtain);
  }
  if (s.includeDeadline) {
    const dl = fmtDeadline(it);
    if (dl) meta.push(dl);
  }
  if (subHits.length) meta.push("订阅：" + subHits.join("/"));
  if (detectLang(it.title) === "en" && s.langMode === "all") meta.push("EN");
  if (s.includeScore && it.score) meta.push(Math.round(it.score) + " 分");

  lines.push(prefix + it.title.slice(0, 110));
  lines.push("   " + meta.join(" · "));
  if (s.includeAiReason && it.aiReason) lines.push("   💡 " + it.aiReason);
  if (it.codes.length) lines.push("   码：" + it.codes.join(" / "));
  lines.push("   " + it.url);
  return lines;
}

/**
 * Telegram 一条消息的硬上限是 4096（按 UTF-16 长度算，`.length` 只会偏大不会偏小）。
 * 这里按 4000 切，留几十个字符的余量避免踩边界。
 */
export const MAX_MESSAGE_CHARS = 4000;

/**
 * 续段标题的宽度上界（形如 `📦 续 12/34`）。
 * 打包时按它预留，最终标题一定不会更宽，所以量出来的段长就是真实段长的上界。
 */
const SEGMENT_HEADER_RESERVE = 24;

/** 一条条目渲染好的正文（路由头 + itemBlock 的几行），切段的最小不可分单位。 */
export type BatchSegmentItem = { id: number; text: string };

/** 一段待发正文，以及它包含的条目 id —— 失败按段重试全靠这个映射。 */
export type BatchSegment = { text: string; itemIds: number[] };

/** 续段标题：只有真的切成多段时才出现，首段仍然是原来的 batchTitle。 */
function segmentHeader(index: number, total: number, title: string): string {
  return index === 0 ? title : `📦 续 ${index + 1}/${total}`;
}

/**
 * 攒批正文按**条目边界**切段。
 *
 * 为什么必须切：`sendMessage` 正文超 4096 时 Telegram 直接回 HTTP 400，整批一条都发不出去，
 * 而 maxPerBatch 默认到 20、每个 block 又带标题/来源/分数/AI 理由/兑换码/URL，满批轻易溢出。
 *
 * 切法：只在条目之间切（绝不在一个条目的几行中间切），段序保持，每段 ≤ limit。
 * 返回值里带上「这一段包含哪些 itemId」——发送方据此按段反馈结果：
 * 成功段的条目写 pushed_at 并删待发行，失败段的条目留在队列里重试，
 * 所以已成功段的条目绝不会被重发。
 *
 * 只有一段时输出与旧的 `[title, "", ...blocks].join("\n").trim()` 逐字节一致
 * （标题、空行、条目之间一个空行，结尾不留空行）。
 */
export function splitBatchIntoSegments(
  title: string,
  items: readonly BatchSegmentItem[],
  limit = MAX_MESSAGE_CHARS,
): BatchSegment[] {
  if (!items.length) return [];
  const groups: BatchSegmentItem[][] = [];
  let current: BatchSegmentItem[] = [];
  let currentLen = 0;
  for (const item of items) {
    // 渲染长度 = 标题 + 一个空行 + 条目正文 + 条目之间的空行（每多一条多 2 个字符）
    const headerLen = groups.length === 0 ? Math.max(title.length, SEGMENT_HEADER_RESERVE) : SEGMENT_HEADER_RESERVE;
    const nextLen = headerLen + 2 + currentLen + item.text.length + 2 * current.length;
    if (current.length && nextLen > limit) {
      groups.push(current);
      current = [];
      currentLen = 0;
    }
    current.push(item);
    currentLen += item.text.length;
  }
  if (current.length) groups.push(current);
  return groups.map((group, index) => ({
    text: [segmentHeader(index, groups.length, title), "", group.map((item) => item.text).join("\n\n")].join("\n").trim(),
    itemIds: group.map((item) => item.id),
  }));
}

/* ------------------------------------------------------------------ *
 * 即时推送
 * ------------------------------------------------------------------ */

export async function pushInstant(sourceId: string, fresh: FreshItem[]): Promise<number> {
  const s = getPushSettings();
  if (!s.enabled || !pushEnabled || config.pushChannel !== "telegram") return 0;
  if (!config.telegramBotToken || !config.telegramChatId) return 0;
  if (!fresh.length) return 0;

  const rules = loadActiveBlockRules();
  const subKeywords = all<{ keyword: string }>("SELECT keyword FROM subscriptions").map((r) => r.keyword);
  const candidates = fresh.filter((it) => {
    if (isBlocked({ ...it, sourceId }, rules)) return false;
    return passesPushFilters({ ...it, sourceId }, s);
  });
  const deduper = s.dedupeByTitle ? new TitleDeduper(candidates, recentPushedSeeds(true)) : null;

  const instant: { it: FreshItem; reason: string; subHits: string[]; route: PushRoute | null }[] = [];
  const batched: QueueItem[] = [];
  const quiet = isQuietNow(s);
  const hasRoutes = s.routes?.some((r) => r.enabled);

  for (const it of candidates) {
    if (deduper?.isDuplicate(it)) continue;
    const subHits = matchSubscriptions(it, subKeywords);
    const route = hasRoutes ? matchPushRoute(it, s.routes) : null;
    const d = decide(it, s, subHits, route);

    if (d.push && !quiet) {
      instant.push({ it, reason: d.reason, subHits, route });
      deduper?.markSeen(it);
      continue;
    }
    if (quiet && s.quietAction === "drop") continue;
    if (canEnterBatch(it, s, d)) {
      batched.push({
        id: it.id,
        sourceId,
        item: it,
        subHits,
        route,
        reason: d.reason || (route ? `[${route.name}] ` : "") + "达到攒批高分",
      });
      deduper?.markSeen(it);
    }
  }

  // AI 语义去重兜底：规则聚类抓不到的「同活动不同措辞」（如 B站 BLG 夺冠送大会员 的十几种说法）
  if (instant.length || batched.length) {
    const targets = [...instant.map((x) => x.it), ...batched.map((q) => q.item)];
    const { intercepted } = await filterPushDuplicatesWithAi(
      targets.map((it) => ({
        id: it.id,
        title: it.title,
        summary: it.summary ?? null,
        kind: it.kind ?? null,
        category: it.category ?? null,
        canonicalId: it.canonicalId ?? null,
      })),
      recentPushedEntries(getAiSettings().aiDedupWindowHours),
    );
    if (intercepted.length) {
      const dropIds = new Set(intercepted.map((x) => x.item.id));
      for (let i = instant.length - 1; i >= 0; i -= 1) {
        if (dropIds.has(instant[i]!.it.id)) instant.splice(i, 1);
      }
      for (let i = batched.length - 1; i >= 0; i -= 1) {
        if (dropIds.has(batched[i]!.item.id)) batched.splice(i, 1);
      }
      console.log(`[push] ${sourceId} AI 语义去重拦截 ${intercepted.length} 条重复`);
    }
  }

  if (batched.length && s.batchIntervalMin > 0) enqueue(batched);
  if (quiet && (instant.length || batched.length)) {
    console.log(
      `[push] 静默时段 ${s.quietHours}（${s.quietAction === "drop" ? "已跳过" : "转入攒批 " + batched.length + " 条"}）`,
    );
  }

// 即时通道被上限截掉的条目不能丢：降级进攒批队列，按小时额度慢慢发。
  // 攒批关闭时它们仍留在队列里（界面显示「队列中 N 条」），可手动「立即发送攒批」。
  const usedThisHour = pushedLastHour();
  const plan = planInstant(instant.length, s, usedThisHour);
  const picked = instant.slice(0, plan.send);
  const overflow = instant.slice(plan.send);
  if (overflow.length) {
    enqueue(overflow.map(({ it, reason, subHits, route }) => ({ id: it.id, sourceId, item: it, subHits, route, reason })));
    console.log(
      `[push] ${sourceId} 即时超限 ${overflow.length} 条转攒批（每轮即时上限 ${s.maxPerInstant} 条，本小时剩余额度 ${plan.budget} 条）`,
    );
  }
  if (!picked.length) return 0;

  let sent = 0;
  for (const { it, reason, subHits, route } of picked) {
    const prefix = route?.header ? route.header + " · " : s.customHeader ? s.customHeader + " · " : "⚡ 新动态 · ";
    const lines = [prefix + reason, "", ...itemBlock(sourceId, it, s, undefined, subHits)];
    const text = lines.join("\n");
    try {
      await sendTelegram(text);
      const now = new Date().toISOString();
      run("UPDATE items SET pushed_at = ?, title_key = ? WHERE id = ?", now, titleKey(it.title), it.id);
      logPush("instant", [it.id], text, 1, true, null, reason);
      sent += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[push] 即时推送失败:", msg);
      logPush("instant", [it.id], text, 0, false, msg, reason);
      break;
    }
  }
  if (sent) console.log("[push] " + sourceId + " 即时推送 " + sent + " 条");
  return sent;
}

/** 供后台 AI 补审队列调用：对刚审完通过、尚未推送过的条目触发一次推送判定。 */
export async function pushReviewedByIds(sourceId: string, itemIds: number[]): Promise<number> {
  if (!itemIds.length) return 0;
  const s = getPushSettings();
  if (!s.enabled || !s.pushAfterBackfill || !pushEnabled) return 0;

  const ph = itemIds.map(() => "?").join(",");
  const rows = all<{
    id: number;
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
  }>(
    `SELECT id, title, summary, url, category, kind, score, codes, price, is_free, obtain, expires_at, published_at, ai, canonical_id
       FROM items
      WHERE id IN (${ph}) AND status = 'active' AND pushed_at IS NULL`,
    ...itemIds,
  );
  if (!rows.length) return 0;

  const fresh: FreshItem[] = rows.map((r) => {
    let codes: string[] = [];
    try {
      codes = JSON.parse(r.codes ?? "[]") as string[];
    } catch {
      codes = [];
    }
    const aiMeta = parseAiMeta(r.ai);
    return {
      id: r.id,
      title: r.title,
      url: r.url,
      score: r.score,
      codes,
      expiresAt: r.expires_at,
      publishedAt: r.published_at,
      price: r.price,
      isFree: r.is_free === 1,
      aiKeep: aiMeta.aiKeep,
      aiReason: aiMeta.aiReason,
      kind: r.kind,
      category: r.category,
      obtain: r.obtain,
      summary: r.summary,
      canonicalId: r.canonical_id,
    };
  });

  return pushInstant(sourceId, fresh);
}

/* ------------------------------------------------------------------ *
 * 攒批推送（发送前二次回查 DB 最新状态 / 最新屏蔽词 / 最新推送规则）
 * ------------------------------------------------------------------ */

export async function flushBatch(force = false): Promise<number> {
  if (!queue.length && pushPendingStats().pending === 0) return 0;
  // 定时器与手动「立即发送」可能同时触发：同一时刻只允许一个 flush，否则同一批会被发两次
  if (flushing) return 0;
  flushing = true;
  try {
    return await flushBatchInner(force);
  } finally {
    flushing = false;
  }
}

async function flushBatchInner(force: boolean): Promise<number> {
  if (!queue.length && pushPendingStats().pending === 0) return 0;
  const s = getPushSettings();
  if (!s.enabled || !pushEnabled) return 0;
  if (!force && isQuietNow(s)) return 0;

  const budget = Math.max(0, s.maxPerHour - pushedLastHour());
  if (!budget) return 0;

  // 从库里认领（不是从内存数组里 splice）：跨进程入库 / 关掉再打开推送时，内存那份可能是空的
  const rawTake = claimPending(Math.min(s.maxPerBatch, budget));
  if (!rawTake.length) return 0;
  // 认领已经拿到：从这里开始不管抛什么错，finally 都要把还没成功处理的认领释放掉，
  // 否则这些条目要等一个租期（5 分钟）才可能被重试。异常也不能再冒到 `void flushBatch()`
  // 变成 unhandledRejection（定时器那边也补了 catch，这里兜住释放）。
  try {
    return await deliverClaimedBatch(rawTake, s);
  } finally {
    releaseClaims(rawTake.map((q) => q.id));
  }
}

/**
 * 认领之后的全部工作：二次回查 DB → 标题/AI 去重 → 按条目边界切段 → 逐段发送并逐段落库。
 * 认领由调用方的 finally 统一释放，这里不必（也不该）自己 releaseClaims。
 */
async function deliverClaimedBatch(rawTake: QueueItem[], s: PushSettings): Promise<number> {
  // 二次回查 DB，避免「队列等待期间被用户关闭 / 加了屏蔽词 / 后台 AI 判非福利」仍然发出去
  const ids = rawTake.map((q) => q.id);
  const ph = ids.map(() => "?").join(",");
  const dbRows = all<{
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
    pushed_at: string | null;
status: string;
    ai: string | null;
    canonical_id: number | null;
  }>(
    `SELECT id, source_id, title, summary, url, category, kind, score, codes, price, is_free, obtain, expires_at, published_at, pushed_at, status, ai, canonical_id
       FROM items WHERE id IN (${ph})`,
    ...ids,
  );
  const rowMap = new Map(dbRows.map((r) => [r.id, r]));
  const rules = loadActiveBlockRules();
  const subKeywords = all<{ keyword: string }>("SELECT keyword FROM subscriptions").map((r) => r.keyword);
  const hasRoutes = s.routes?.some((r) => r.enabled);

  const refreshed: QueueItem[] = [];
  for (const q of rawTake) {
    const r = rowMap.get(q.id);
    // 若 DB 中已不存在（如测试/手动删除）或已关闭/已推，跳过；若是在库中则严格按最新状态重检
    if (!r || r.status !== "active" || r.pushed_at !== null) continue;
    if (isBlocked(r, rules)) continue;
    let codes: string[] = [];
    try {
      codes = JSON.parse(r.codes ?? "[]") as string[];
    } catch {
      codes = [];
    }
    const aiMeta = parseAiMeta(r.ai);
    const fresh: FreshItem = {
      id: r.id,
      title: r.title,
      url: r.url,
      score: r.score,
      codes,
      expiresAt: r.expires_at,
      publishedAt: r.published_at,
      price: r.price,
      isFree: r.is_free === 1,
      aiKeep: aiMeta.aiKeep,
      aiReason: aiMeta.aiReason,
      kind: r.kind,
      category: r.category,
      obtain: r.obtain,
      summary: r.summary,
      canonicalId: r.canonical_id,
    };
    if (!passesPushFilters({ ...fresh, sourceId: r.source_id }, s)) continue;
    const subHits = matchSubscriptions(fresh, subKeywords);
    const route = hasRoutes ? matchPushRoute(fresh, s.routes) : null;
    const d = decide(fresh, s, subHits, route);
    if (!canEnterBatch(fresh, s, d)) continue;
    refreshed.push({ id: r.id, sourceId: r.source_id, item: fresh, subHits, route, reason: q.reason });
  }

  let take = refreshed;
  if (s.dedupeByTitle && refreshed.length) {
    const entries = refreshed.map((q) => ({ title: q.item.title, q }));
    const deduper = new TitleDeduper(entries, recentPushedSeeds(false));
    take = [];
    for (const entry of entries) {
      if (deduper.isDuplicate(entry)) continue;
      deduper.markSeen(entry);
      take.push(entry.q);
    }
  }
// AI 语义去重：攒批发送前再与已推送记录比对一次，防「同活动不同措辞」重复轰炸
  if (take.length) {
    const { intercepted } = await filterPushDuplicatesWithAi(
      take.map((q) => ({
        id: q.id,
        title: q.item.title,
        summary: q.item.summary ?? null,
        kind: q.item.kind ?? null,
        category: q.item.category ?? null,
        canonicalId: q.item.canonicalId ?? null,
      })),
      recentPushedEntries(getAiSettings().aiDedupWindowHours),
    );
    if (intercepted.length) {
      const dropIds = new Set(intercepted.map((x) => x.item.id));
      take = take.filter((q) => !dropIds.has(q.id));
      console.log(`[push] 攒批 AI 语义去重拦截 ${intercepted.length} 条重复`);
    }
  }
  // 这批里被二次回查 / 去重挡掉的条目不会再发：把它们的待发行删掉，别留在表里变成僵尸
  const takeIds = new Set(take.map((q) => q.id));
  const discarded = rawTake.filter((q) => !takeIds.has(q.id)).map((q) => q.id);
  if (discarded.length) removePending(discarded);
  if (!take.length) return 0;
  // 每条条目先渲染成一块独立正文；路由头属于它下面那一条，切段时不能被切开
  const rendered: BatchSegmentItem[] = take.map((q, i) => {
    const lines: string[] = [];
    if (hasRoutes && q.route) lines.push(`[${q.route.header || q.route.name}]`);
    lines.push(...itemBlock(q.sourceId, q.item, s, i + 1, q.subHits ?? []));
    return { id: q.id, text: lines.join("\n") };
  });
  const batchTitle = s.customHeader
    ? `${s.customHeader} · 汇总 ${take.length} 条`
    : `📦 本轮新发现 ${take.length} 条`;
  // 按条目边界切段（一段 ≤ MAX_MESSAGE_CHARS）：只有一段时与旧行为逐字节一致
  const segments = splitBatchIntoSegments(batchTitle, rendered, MAX_MESSAGE_CHARS);
  const byId = new Map(take.map((q) => [q.id, q]));

  let sentCount = 0;
  for (const [index, segment] of segments.entries()) {
    const segmentItems = segment.itemIds.map((id) => byId.get(id)!);
    const segmentIds = segmentItems.map((q) => q.id);
    if (segment.text.length > MAX_MESSAGE_CHARS && segmentIds.length === 1) {
      // 单个条目自己就超长，切不动：照样发出去。换来一条明确的 400 + last_error（永久失败），
      // 比静默丢掉强，也能在面板上看见。
      console.warn(
        `[push] 条目 ${segmentIds[0]} 单条正文 ${segment.text.length} 字符，超过 ${MAX_MESSAGE_CHARS}，可能被 Telegram 拒绝`,
      );
    }
    try {
      await sendTelegram(segment.text);
      const now = new Date().toISOString();
      // 发送成功后**立刻**落库（同一个事务）：删待发行 + 删认领 + 标记 pushed_at，只针对**本段**的条目。
      // 崩溃窗口 = 「fetch 返回」到「事务提交」之间，已经压到最小；
      // 这段窗口里被杀掉，租期到期后同一条会被重新认领再发一次——推送语义是 at-least-once，
      // 见 docs/deploy.md「推送语义」。
      tx(() => {
        for (const q of segmentItems) {
          run("UPDATE items SET pushed_at = ?, title_key = ? WHERE id = ?", now, titleKey(q.item.title), q.id);
        }
        removePending(segmentIds);
        logPush("batch", segmentIds, segment.text, segmentItems.length, true, null, summarizeReasons(segmentItems.map((q) => q.reason)));
      });
      sentCount += segmentItems.length;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const where = segments.length > 1 ? `第 ${index + 1}/${segments.length} 段（${segmentIds.length} 条）` : `${segmentIds.length} 条`;
      console.error("[push] 攒批推送失败（" + where + "）:", msg);
      logPush("batch", segmentIds, segment.text, 0, false, msg, summarizeReasons(segmentItems.map((q) => q.reason)));
      // 失败只影响**本段**：按可重试 / 永久失败分类处理，已成功段落里的条目不会回队、不会重发
      const permanent = isPermanentTelegramError(err);
      const retryable = markPendingFailure(segmentIds, err);
      if (permanent) {
        console.warn(
          `[push] ${where} 命中永久失败（4xx 配置性问题，不计 attempts、不再重试，last_error 已记入 push_pending）: ` +
            segmentIds.join(","),
        );
      }
      const giveUp = segmentItems.filter((q) => !retryable.has(q.id) && !permanent);
      if (giveUp.length) {
        console.warn(
          `[push] ${giveUp.length} 条连续失败 ${MAX_SEND_ATTEMPTS} 次，放弃重试（last_error 已记入 push_pending）: ` +
            giveUp.map((q) => q.id).join(","),
        );
      }
      // 认领统一由 flushBatchInner 的 finally 释放：失败的下一次 flush 立刻能重试，不必等租期到期
      queue.unshift(...segmentItems.filter((q) => retryable.has(q.id)));
    }
  }

  if (sentCount) {
    console.log("[push] 攒批推送 " + sentCount + " 条" + (segments.length > 1 ? "（分 " + segments.length + " 段）" : ""));
  }
  return sentCount;
}

/* ------------------------------------------------------------------ *
 * 推送记录与状态
 * ------------------------------------------------------------------ */

/** 把一批条目的命中原因压成一行摘要：去掉路由前缀、把「高分 78」归一成「高分」，再按条数排序。 */
function summarizeReasons(reasons: (string | undefined)[]): string {
  const counts = new Map<string, number>();
  for (const r of reasons) {
    const key = (r?.trim() || "达到攒批高分").replace(/^\[[^\]]+\]\s*/, "").replace(/高分\s*\d+/, "高分");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => k + " " + n)
    .join(" · ");
}

function logPush(
  kind: string,
  ids: number[],
  text: string,
  count: number,
  ok: boolean,
  error: string | null,
  reason: string | null = null,
): void {
  run(
    "INSERT INTO push_log (kind, item_ids, text, count, ok, error, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    kind,
    JSON.stringify(ids),
    text.slice(0, 4000),
    count,
    ok ? 1 : 0,
    error?.slice(0, 400) ?? null,
    reason?.slice(0, 300) ?? null,
    new Date().toISOString(),
  );
}

export function recentPushLog(limit = 30) {
  return all<{
    id: number;
    kind: string;
    item_ids: string;
    text: string;
    count: number;
    ok: number;
    error: string | null;
    reason: string | null;
    created_at: string;
  }>("SELECT * FROM push_log ORDER BY id DESC LIMIT ?", limit);
}

export function pushStats() {
  const since = new Date(Date.now() - 3_600_000).toISOString();
  const day = new Date(Date.now() - 86_400_000).toISOString();
  const pending = pushPendingStats();
  return {
    pushedLastHour: pushedLastHour(),
    pushedLast24h:
      get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE pushed_at IS NOT NULL AND pushed_at >= ?", day)?.n ?? 0,
    totalPushed: get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE pushed_at IS NOT NULL")?.n ?? 0,
    // 队列里还能发的条数：不含「已放弃重试」与「永久失败」，那两个单独暴露，否则整批失败会看起来一切正常
    queued: pending.pending,
    givenUp: pending.givenUp,
    permanentlyFailed: pending.permanentlyFailed,
    lastHourLogs: get<{ n: number }>("SELECT COUNT(*) AS n FROM push_log WHERE created_at >= ?", since)?.n ?? 0,
    failures: get<{ n: number }>("SELECT COUNT(*) AS n FROM push_log WHERE ok = 0 AND created_at >= ?", day)?.n ?? 0,
  };
}

/* ------------------------------------------------------------------ *
 * 预览：按当前全套推送筛选条件算一遍，并给出各维度拦截诊断
 * ------------------------------------------------------------------ */

export function previewPush(limit = 6): {
  instant: string[];
  batch: string[];
  queued: number;
  scanned: number;
  matched: number;
  /** 够格「即时」的总条数（不受展示条数限制） */
  instantTotal: number;
  /** 按每轮即时上限与小时额度，这一批实际能即时发出的条数 */
  sendableInstant: number;
  /** 够格「攒批」的总条数（已含被即时上限挤过来的部分） */
  batchTotal: number;
  /** 被即时上限挤进攒批队列的条数 */
  deferred: number;
  /** 本小时已推条数 */
  usedThisHour: number;
  caps: { maxPerInstant: number; maxPerHour: number; maxPerBatch: number; batchIntervalMin: number; budget: number };
  rejectedBy: {
    blocked: number;
    duplicate: number;
    stale: number;
    source: number;
    lang: number;
    kind: number;
    category: number;
    price: number;
    ai: number;
    obtain: number;
    route: number;
    lowScore: number;
  };
} {
  const s = getPushSettings();
  const rules = loadActiveBlockRules();
  const subKeywords = all<{ keyword: string }>("SELECT keyword FROM subscriptions").map((r) => r.keyword);
  const lookbackHours = s.maxAgeHours > 0 ? Math.min(s.maxAgeHours, 168) : 168;
  const rows = all<{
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
    pushed_at: string | null;
published_at: string | null;
    ai: string | null;
    canonical_id: number | null;
  }>(
    `SELECT id, source_id, title, summary, url, category, kind, score, codes, price, is_free, obtain, expires_at, pushed_at, published_at, ai, canonical_id
     FROM items WHERE status = 'active' AND pushed_at IS NULL AND COALESCE(published_at, first_seen_at) >= ?
     ORDER BY score DESC LIMIT 180`,
    new Date(Date.now() - lookbackHours * 3_600_000).toISOString(),
  );

  const instant: string[] = [];
  const batch: string[] = [];
  let matched = 0;
  /** 去重后真正够格「即时」的条数（不受展示条数限制） */
  let instantTotal = 0;
  /** 去重后够格「攒批」的条数（含被即时上限挤过来的部分，末尾再补） */
  let batchTotal = 0;
  const rejectedBy = {
    blocked: 0,
    duplicate: 0,
    stale: 0,
    source: 0,
    lang: 0,
    kind: 0,
    category: 0,
    price: 0,
    ai: 0,
    obtain: 0,
    route: 0,
    lowScore: 0,
  };
  const deduper = s.dedupeByTitle ? new TitleDeduper(rows, recentPushedSeeds(true)) : null;
  const hasRoutes = s.routes?.some((r) => r.enabled);

  for (const r of rows) {
    if (isBlocked(r, rules)) {
      rejectedBy.blocked += 1;
      continue;
    }
    if (deduper?.isDuplicate(r)) {
      rejectedBy.duplicate += 1;
      continue;
}
    // 零成本复用 AI 语义去重落库的聚类键：同簇已推送过的条目在预览里也如实显示为重复
    if (r.canonical_id != null) {
      const pushedSibling = get<{ id: number }>(
        "SELECT id FROM items WHERE pushed_at IS NOT NULL AND canonical_id = ? AND id != ? LIMIT 1",
        r.canonical_id,
        r.id,
      );
      if (pushedSibling) {
        rejectedBy.duplicate += 1;
        continue;
      }
    }
    let codes: string[] = [];
    try {
      codes = JSON.parse(r.codes ?? "[]") as string[];
    } catch {
      codes = [];
    }
    const aiMeta = parseAiMeta(r.ai);
    const fresh: FreshItem = {
      id: r.id,
      title: r.title,
      url: r.url,
      score: r.score,
      codes,
      expiresAt: r.expires_at,
      publishedAt: r.published_at,
      price: r.price,
      isFree: r.is_free === 1,
      aiKeep: aiMeta.aiKeep,
      aiReason: aiMeta.aiReason,
      kind: r.kind,
      category: r.category,
      obtain: r.obtain,
      summary: r.summary,
      canonicalId: r.canonical_id,
    };
    const reject = checkPushFilter({ ...fresh, sourceId: r.source_id }, s);
    if (reject) {
      rejectedBy[reject] = (rejectedBy[reject] ?? 0) + 1;
      continue;
    }

    matched += 1;
    const subHits = matchSubscriptions(fresh, subKeywords);
    const route = hasRoutes ? matchPushRoute(fresh, s.routes) : null;
    const d = decide(fresh, s, subHits, route);
    const batchable = canEnterBatch(fresh, s, d);
    if (d.push) instantTotal += 1;
    else if (batchable) batchTotal += 1;
    else {
      rejectedBy.lowScore += 1;
      continue;
    }
    const block = itemBlock(r.source_id, fresh, s, undefined, subHits).join("\n");
    deduper?.markSeen(r);
    if (d.push && instant.length < limit) {
      const prefix = route?.header ? route.header + " · " : s.customHeader ? s.customHeader + " · " : "⚡ ";
      instant.push(prefix + d.reason + "\n" + block);
    } else if (!d.push && batchable && batch.length < limit) {
      const routeNote = hasRoutes && route ? `[路由: ${route.name}]\n` : "";
      batch.push(routeNote + block);
    }
  }
  const usedThisHour = pushedLastHour();
  // 复用真实推送那套算法：预览说「能发 N 条」，实际就发 N 条
  const plan = planInstant(instantTotal, s, usedThisHour);
  const sendableInstant = plan.send;
  const deferred = plan.defer;
  return {
    instant,
    batch,
    queued: queueSize(),
    scanned: rows.length,
    matched,
    instantTotal,
    sendableInstant,
    batchTotal: batchTotal + deferred,
    deferred,
    usedThisHour,
    caps: {
      maxPerInstant: s.maxPerInstant,
      maxPerHour: s.maxPerHour,
      maxPerBatch: s.maxPerBatch,
      batchIntervalMin: s.batchIntervalMin,
      budget: plan.budget,
    },
    rejectedBy,
  };
}
