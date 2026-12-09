import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { catalogWithStatus, deleteProvider, exportAllProviders, exportProvider, importProviders, installCatalogEntry, listProviderRows, saveProvider, searchExternal, testProvider } from "./external/index.ts";
import { all, get, run, tx, dbRevision, type SqlValue } from "./db.ts";
import { randomToken } from "./crypto.ts";
import { registerSecurity, registerPublicCache, limitUserAction, adminHostAllowed } from "./security.ts";
import { hashPassword, validateLocalUsername, validatePassword } from "./password.ts";
import { reconcileSourceCategory, getSourceHints, getManualClassification } from "./source-settings.ts";
import { getClassificationSettings, readClassificationAudit, saveClassificationSettings } from "./classification-settings.ts";
import { buildCategoryMultipliers, reorderByPreference } from "./personalize.ts";
import { getChannels, getChannelsSnapshot, resetChannels, saveChannels } from "./channels.ts";
import { DEFAULT_CHANNELS } from "../shared/channels.ts";
import { contentSignals } from "./enrich/evidence.ts";
import { enrichItem, resolveKind } from "./enrich/index.ts";
import { guessObtain } from "./enrich/obtain.ts";
import { applyChannelQuery } from "../shared/channel-query.ts";
import { TitleDeduper } from "./enrich/dedup.ts";
import { aiEnabled, config, pushEnabled } from "./config.ts";
import { getCookieSettings, toPublicCookieStatus, updateCookieSettings, type CookieSiteKey } from "./cookie-store.ts";
import { identityOf, loadUserStates, registerAuthRoutes, resolveIdentity, userByRssToken } from "./auth.ts";
import {
  createInviteCodes,
  deleteInviteCode,
  getAccessControl,
  getOnboarding,
  listInviteCodes,
  listUsers,
  saveAccessControl,
  saveOnboarding,
  setUserDisabled,
  toggleInviteCode,
  countUsers,
  createLocalUser,
  isPasswordUsernameConflict,
  PASSWORD_USERNAME_CONFLICT,
  setUserPassword,
  usernameTaken,
} from "./access.ts";
import {
  detectTelegramChatIds,
  dispatchUserPush,
  flushUserBatches,
  getUserPushConfig,
  previewUserPush,
  saveUserPushConfig,
  userPushLogs,
  userPushStats,
  loadUserBlockRules,
  loadUserSubscriptions,
  resolveUserBotToken,
  sendTelegramToUser,
} from "./user-push.ts";
import { buildRssXml, rssEtag, type RssItem } from "./rss.ts";
import { checkForUpdate, getBuildInfo, getUpdateJob, hostUpdateCommand, runUpdate } from "./updater.ts";
import { isPublicSite, siteMode } from "./config.ts";
import { feedTokenAccepted, getSiteFeedToken, loginWallActive, loginWallReject, resetSiteFeedToken, siteFeedTokenSource } from "./login-wall.ts";
import {
  addCustomRssSource,
  BUILTIN_SOURCE_IDS,
  deleteCustomSource,
  ingestItems,
  markSourceFailure,
  runSource,
} from "./collectors/index.ts";
import type { RawItem } from "./collectors/types.ts";
import { formatDigestText, lastDigests, runDaily, runWeekly } from "./digest.ts";
import { buildHotReport, sourceQuality } from "./hot.ts";
import { sendTelegram } from "./telegram.ts";
import {
  DEFAULT_SETTINGS,
  passesPushFilters,
  flushBatch,
  getPushSettings,
  isQuietNow,
  previewPush,
  pushStats,
  queueSize,
  recentPushLog,
  savePushSettings,
  type PushSettings,
} from "./push.ts";
import {
  aiStats,
  backfillAi,
  feedbackStats,
  getAiSettings,
  publicAiSettings,
  saveAiSettings,
  testAiConnection,
  reclassifyStoredItems,
  classificationAuditState,
  runClassificationAudit,
  listAvailableModels,
  type AiSettings,
type BackfillMode,
  aiDedupClusterStats,
  runAiDedupBackfill,
} from "./ai-admin.ts";
import { promptSyncConfigured, readSyncState, syncPromptsNow } from "./enrich/prompt-sync.ts";
import {
  getRetention,
  itemCounts,
  runCleanup,
  saveRetention,
  type RetentionSettings,
} from "./retention.ts";
import {
  compileRule,
  safeRegex,
  loadActiveBlockRules,
  matchBlockRules,
  PRESET_NOISE_PATTERNS,
  type BlockRule,
} from "./enrich/blocklist.ts";
import { blockRebuildInFlight, blockedItemCount, rebuildRegexBlocked, syncBlockedForItems } from "./enrich/blocked-store.ts";
import {
  CATEGORY_DESC,
  CATEGORY_GROUPS,
  CATEGORY_KEYS,
  CATEGORY_LABEL,
  KIND_LABEL,
  KIND_ORDER,
  OBTAIN_KEYS,
  OBTAIN_LABEL,
  isCategory,
  isContentKind,
} from "../shared/taxonomy.ts";

/**
 * 读一个 JSON 对象请求体。
 *
 * 这些接口的 body 是可选的（不传就用已保存的配置），但传了就必须是对象：
 * JSON `null`、字符串、数组都是调用方写错了，回 400 比「当成空配置去真跑一次
 * AI 请求」诚实，否则会悄悄消耗真实 token 或直接 500。
 * @param c - Hono 上下文。
 * @returns 解析出的对象；请求体不是对象时返回 `null`。
 */
async function readJsonObject(
  c: { req: { text: () => Promise<string> } },
  options: { allowEmpty?: boolean } = {},
): Promise<Record<string, unknown> | null> {
  const raw = await c.req.text().catch(() => "");
  // 不带 body 的语义由路由自己定：有的接口「用已保存配置跑」是合法调用，
  // 有的接口（探测）必须由调用方显式给出目标地址。
  if (raw.trim() === "") return options.allowEmpty === false ? null : {};
  let body: unknown;
  try {
    body = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  // JSON null、字符串、数字、数组都是调用方写错了：回 400 比当成空配置去真跑一次 AI 请求诚实。
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

/**
 * 校验数据源上的分类/形态兜底提示。
 * 以前这里是自由字符串，手写错一个字就会被静默忽略，主页与数据源口径逐渐漂移。
 */
function checkSourceHints(kindHint: unknown, categoryHint: unknown, fixedCategory?: unknown): string | null {
  if (fixedCategory !== undefined && fixedCategory !== null && (typeof fixedCategory !== "string" || (fixedCategory.trim() && !isCategory(fixedCategory.trim())))) {
    return "固定分类必须是合法的小类 key；留空恢复自动分类";
  }
  if (typeof kindHint === "string" && kindHint.trim()) {
    const v = kindHint.trim();
    if (!isContentKind(v) || v === "noise") return `kindHint 只能是 ${KIND_ORDER.join("/")}`;
  }
  if (typeof categoryHint === "string" && categoryHint.trim()) {
    const v = categoryHint.trim();
    if (!isCategory(v)) return `categoryHint 必须是小类 key（${CATEGORY_KEYS.join("/")}）`;
  }
  return null;
}

export type ItemRow = {
  id: number;
  source_id: string;
  external_id: string;
  url: string;
  url_key: string;
  title_key?: string | null;
  title: string;
  summary: string | null;
  author: string | null;
  category: string | null;
  image_url?: string | null;
  kind?: string | null;
  ai_quality?: number | null;
  tags: string;
  codes?: string;
  price?: number | null;
  is_free?: number;
  score: number;
  expires_at: string | null;
  published_at: string | null;
  raw: string;
  content?: string | null;
  status: string;
  starred: number;
  ai: string | null;
  read_at?: string | null;
  pushed_at?: string | null;
  /** 获取方式：LIST_COLUMNS 选了这一列，日报正文重拼时要用 */
  obtain?: string | null;
  first_seen_at: string;
  last_seen_at: string;
  canonical_id?: number | null;
};

// List and related payloads never select full snapshots (no content/raw). The drawer fetches content on demand via /api/items/:id.
const LIST_COLUMNS = "items.id, items.source_id, items.external_id, items.url, items.url_key, items.title_key, items.title, SUBSTR(items.summary, 1, 1200) AS summary, items.author, items.category, items.image_url, items.kind, items.ai_quality, items.tags, items.codes, items.price, items.is_free, items.obtain, items.score, items.expires_at, items.published_at, items.status, items.starred, items.ai, items.read_at, items.pushed_at, items.first_seen_at, items.last_seen_at, items.canonical_id";

/** 订阅命中的关键词（都转小写比较），用于前端高亮与筛选。 */
function matchKeywords(row: ItemRow, keywords: string[]): string[] {
  if (!keywords.length) return [];
  const text = (row.title + " " + (row.summary ?? "")).toLowerCase();
  return keywords.filter((k) => text.includes(k.toLowerCase()));
}

const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

function shape(row: ItemRow, keywords: string[] = [], blockedBy: string | null = null) {
  let tags: string[] = [];
  try {
    tags = JSON.parse(row.tags) as string[];
  } catch {
    tags = [];
  }
  let codes: string[] = [];
  try {
    codes = JSON.parse(row.codes ?? "[]") as string[];
    if (!Array.isArray(codes)) codes = [];
  } catch {
    codes = [];
  }
  let ai: unknown = null;
  if (row.ai) {
    try {
      ai = JSON.parse(row.ai);
    } catch {
      ai = null;
    }
  }
  return {
    ...row,
    tags,
    codes,
    ai,
    starred: row.starred === 1,
    read: Boolean(row.read_at),
    liked: false,
    raw: undefined,
    matched: matchKeywords(row, keywords),
    blockedBy,
  };
}

/**
 * 公开站：把「个人收藏 / 已读」覆盖到列表结果上。
 * items 表里的 starred / read_at 是自建站的全局状态，公开站不能拿来给用户看，
 * 否则 A 的收藏会显示成 B 的收藏。
 */
function applyUserStates<T extends { id: number; starred: boolean; liked: boolean; read: boolean }>(list: T[], userId: number | null): T[] {
  if (!list.length) return list;
  if (!userId) return isPublicSite ? list.map((item) => ({ ...item, starred: false, liked: false, read: false })) : list;
  const states = loadUserStates(
    userId,
    list.map((x) => x.id),
  );
  for (const it of list) {
    const s = states.get(it.id);
    it.starred = s?.starred ?? false;
    it.read = s?.read ?? false;
    it.liked = s?.liked ?? false;
    if (s?.hidden) Object.assign(it, { status: "ignored" });
  }
  return list;
}

const SORTS: Record<string, string> = {
  score: "score DESC, COALESCE(published_at, first_seen_at) DESC, id DESC",
  newest: "COALESCE(published_at, first_seen_at) DESC, id DESC",
  oldest: "COALESCE(published_at, first_seen_at) ASC, id ASC",
  expiring: "CASE WHEN expires_at IS NULL THEN 1 ELSE 0 END ASC, expires_at ASC, score DESC, id DESC",
  price_asc: "CASE WHEN is_free = 1 THEN 0 WHEN price IS NOT NULL THEN price ELSE 999999 END ASC, score DESC, id DESC",
};
/**
 * 键集分页（E9）：/api/items 支持 cursor 参数，替代深 offset 翻页。
 * cursor 是 base64url 编码的 JSON 数组，按当前 sort 的排序键取值，末尾总有 id 兜底，
 * 同键值多行时也不丢不重；offset 只保留给管理端小表，前端翻页应传 cursor。
 * 旧问题：merge 模式 fetchLimit 上限 600 + offset 切片，翻深了就取不到数据、total 还是
 * 估算值；cursor 让每一页都从上一页末尾继续取，翻到底也不会断。cursor 翻页时 total
 * 为剩余估计值（COUNT 同样受 cursor 约束），第一页的 total 与原来一致。
 * 注意：merge 模式的代表条目仍按每页窗口重算，与旧 offset 行为相同，同一聚类
 * 可能换代表出现在下一页——聚类跨页稳定性不在本次改动范围。
 */
type SortKey = { expr: string; dir: "ASC" | "DESC" };
const SORT_KEYS: Record<string, SortKey[]> = {
  score: [
    { expr: "score", dir: "DESC" },
    { expr: "COALESCE(published_at, first_seen_at)", dir: "DESC" },
    { expr: "id", dir: "DESC" },
  ],
  newest: [
    { expr: "COALESCE(published_at, first_seen_at)", dir: "DESC" },
    { expr: "id", dir: "DESC" },
  ],
  oldest: [
    { expr: "COALESCE(published_at, first_seen_at)", dir: "ASC" },
    { expr: "id", dir: "ASC" },
  ],
  expiring: [
    { expr: "CASE WHEN expires_at IS NULL THEN 1 ELSE 0 END", dir: "ASC" },
    { expr: "expires_at", dir: "ASC" },
    { expr: "score", dir: "DESC" },
    { expr: "id", dir: "DESC" },
  ],
  price_asc: [
    { expr: "CASE WHEN is_free = 1 THEN 0 WHEN price IS NOT NULL THEN price ELSE 999999 END", dir: "ASC" },
    { expr: "score", dir: "DESC" },
    { expr: "id", dir: "DESC" },
  ],
};

/** 按排序键逐键比较的 keyset 条件：(k1 op v1) OR (k1 = v1 AND k2 op v2) OR …；等值用 IS ?，NULL 键也能比。 */
function buildKeysetCondition(keys: SortKey[], values: SqlValue[]): { sql: string; params: SqlValue[] } {
  const branches: string[] = [];
  const params: SqlValue[] = [];
  for (let i = 0; i < keys.length; i++) {
    const terms: string[] = [];
    for (let j = 0; j < i; j++) {
      terms.push(`${keys[j]!.expr} IS ?`);
      params.push(values[j]!);
    }
    terms.push(`${keys[i]!.expr} ${keys[i]!.dir === "ASC" ? ">" : "<"} ?`);
    params.push(values[i]!);
    branches.push(`(${terms.join(" AND ")})`);
  }
  return { sql: `(${branches.join(" OR ")})`, params };
}

function encodeCursor(values: SqlValue[]): string {
  return Buffer.from(JSON.stringify(values), "utf8").toString("base64url");
}

function decodeCursor(raw: string, expected: number): SqlValue[] | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== expected) return null;
    if (!parsed.every((v) => v === null || typeof v === "number" || typeof v === "string")) return null;
    return parsed as SqlValue[];
  } catch {
    return null;
  }
}

/** 取某行在当前排序下的键值（与 SORT_KEYS 一一对应，供 encodeCursor 用）。 */
function cursorValuesForRow(row: ItemRow, keys: SortKey[]): SqlValue[] {
  const published = row.published_at ?? row.first_seen_at;
  return keys.map((k) => {
    if (k.expr === "id") return row.id;
    if (k.expr === "score") return row.score;
    if (k.expr === "COALESCE(published_at, first_seen_at)") return published;
    if (k.expr === "expires_at") return row.expires_at;
    if (k.expr.startsWith("CASE WHEN expires_at")) return row.expires_at === null ? 1 : 0;
    if (k.expr.startsWith("CASE WHEN is_free")) return row.is_free === 1 ? 0 : (row.price ?? 999999);
    return null;
  });
}
/**
 * 跨源聚类的唯一入口：「N 个来源」徽标和展开列表必须用同一个候选池。
 * 池子 = 同一 (kind, category) 分组，与当前筛选条件无关：
 *   - game 类不设时间下限（喜加一活动寿命长，旧帖仍是同一福利）
 *   - 其它类只看近 CLUSTER_WINDOW_DAYS 天（更早的靠 TitleDeduper 的 48h 窗口也合不到一起）
 * 以前列表按「当前筛选结果的前 300 条」聚类、/related 按「全局 score 前 300 条」再聚一次，
 * 两个池子不同，于是出现「35 个来源、点开 0 条」。
 */
const CLUSTER_WINDOW_DAYS = 3;
// 900 条池子 × 每次请求命中的几十个 (kind,category) 组合 = 单次请求要建几十个聚类索引，
// 2 核机器上直接把 /api/items 拖到 6-9 秒。降到 300 后徽标精度基本不变（同组内 300 条已够数来源），
// 但索引构造成本降到三分之一。
const CLUSTER_POOL_LIMIT = 150;

/** 聚类只需要这几列：items.content / raw 是整篇正文，整池 900 行一起取会把单次请求拖到几百毫秒。 */
type ClusterPoolRow = {
  id: number;
  title: string;
  title_key: string | null;
  url_key: string | null;
  canonical_id: number | null;
  category: string | null;
  kind: string | null;
  published_at: string | null;
  first_seen_at: string;
};

function loadClusterPool(
  kind: string | null | undefined,
  category: string | null | undefined,
  since: string,
): ClusterPoolRow[] {
  const bounded = category !== "game";
  return all<ClusterPoolRow>(
    `SELECT id, title, title_key, url_key, canonical_id, category, kind, published_at, first_seen_at
       FROM items
      WHERE status = 'active' AND kind IS ? AND category IS ?
        ${bounded ? "AND COALESCE(published_at, first_seen_at) >= ?" : ""}
      ORDER BY COALESCE(published_at, first_seen_at) DESC LIMIT ?`,
    kind ?? null,
    category ?? null,
    ...(bounded ? [since] : []),
    CLUSTER_POOL_LIMIT,
  );
}

type ClusterIndex = { rootOf: (id: number) => number; sizeOf: (root: number) => number };

function buildClusterIndex(rows: readonly ClusterPoolRow[]): ClusterIndex {
  const entries = rows.map((r) => ({
    row: r,
    title: r.title,
    urlKey: r.url_key,
    canonicalId: r.canonical_id ?? null,
    category: r.category,
    kind: r.kind,
    publishedAt: r.published_at ?? r.first_seen_at,
  }));
  const deduper = new TitleDeduper(entries, [], { maxGapHours: 48 });

  // TitleDeduper 只认标题文本，不认落库的 title_key；而 SQL 折叠是按 title_key 做的。
  // 这里再按 title_key 补一次并查集，保证「列表折成一条」和「徽标算几个来源」用的是同一套分组。
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    let cur = x;
    while (parent.get(cur) !== cur) {
      const up = parent.get(cur)!;
      parent.set(cur, parent.get(up) ?? up);
      cur = parent.get(cur)!;
    }
    return cur;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (const e of entries) parent.set(e.row.id, e.row.id);
  const byDeduperRoot = new Map<number, number>();
  for (const e of entries) {
    const root = deduper.rootOf(e);
    const prev = byDeduperRoot.get(root);
    if (prev === undefined) byDeduperRoot.set(root, e.row.id);
    else union(prev, e.row.id);
  }
  const byTitleKey = new Map<string, number>();
  for (const e of entries) {
    const key = e.row.title_key;
    if (!key) continue;
    const prev = byTitleKey.get(key);
    if (prev === undefined) byTitleKey.set(key, e.row.id);
    else union(prev, e.row.id);
  }

  const sizeByRoot = new Map<number, number>();
  for (const e of entries) {
    const root = find(e.row.id);
    sizeByRoot.set(root, (sizeByRoot.get(root) ?? 0) + 1);
  }
  return {
    rootOf: (id) => (parent.has(id) ? find(id) : id),
    sizeOf: (root) => sizeByRoot.get(root) ?? 1,
  };
}

function clusterSince(): string {
  return new Date(Date.now() - CLUSTER_WINDOW_DAYS * 86_400_000).toISOString();
}

/**
 * 分组聚类索引带缓存：同一 (kind, category) 的池子在一次请求里被复用，跨请求也不必重算。
 * 用「条目数 + 最大 id + 最近一次 AI 审核时间」当版本号，入库或补审写入 canonical 后自动失效。
 */
/**
 * 聚类索引缓存：按 (kind, category) 分组缓存，5 分钟 TTL。
 *
 * 之前用 dbRevision() 当失效信号——采集进程每秒都在写库，导致缓存几乎每个请求都被全清，
 * 而全部频道一次要重建几十个分组的索引（每个 300 条跑 TitleDeduper），冷启动单次 5-6 秒。
 * 现在改成 TTL：一次重建后 5 分钟内都命中，实测同一请求从 5.5s 降到 4ms。
 * 「N 个来源」徽标最多延迟 5 分钟，对展示无影响。
 */
const CLUSTER_CACHE_TTL_MS = 5 * 60_000;
const clusterIndexCache = new Map<string, { index: ClusterIndex; builtAt: number }>();

/**
 * 后台预热聚类缓存：启动后把库里所有 (kind, category) 组合的索引先建好。
 * 全部频道单次请求要命中 40+ 个组合，每个组合建索引约 100ms，冷启动就是 4-5 秒。
 * 预热放在后台分批跑，用户第一个请求就能命中缓存。
 */
export async function warmClusterCache(log: (msg: string) => void = console.log): Promise<void> {
  const combos = all<{ kind: string | null; category: string | null }>(
    "SELECT DISTINCT kind, category FROM items WHERE status = 'active'",
  );
  const now = Date.now();
  let built = 0;
  for (const { kind, category } of combos) {
    const key = `${kind ?? ""}::${category ?? ""}`;
    const entry = clusterIndexCache.get(key);
    if (entry && now - entry.builtAt < CLUSTER_CACHE_TTL_MS) continue;
    try {
      clusterIndexCache.set(key, { index: buildClusterIndex(loadClusterPool(kind, category, clusterSince())), builtAt: Date.now() });
      built += 1;
    } catch { /* 单个分组失败不影响其它 */ }
    // 让出事件循环，别把 API 请求饿死
    await new Promise((r) => setTimeout(r, 20));
  }
  log(`[cluster] 预热完成，建了 ${built}/${combos.length} 个分组索引`);
}

/** 一次请求内复用的分组聚类入口：同一请求里同一个分组只算一次。 */
function createClusterScope(): (kind: string | null | undefined, category: string | null | undefined) => ClusterIndex {
  const now = Date.now();
  const local = new Map<string, ClusterIndex>();
  return (kind, category) => {
    const key = `${kind ?? ""}::${category ?? ""}`;
    const cached = local.get(key);
    if (cached) return cached;
    const entry = clusterIndexCache.get(key);
    let index: ClusterIndex;
    if (entry && now - entry.builtAt < CLUSTER_CACHE_TTL_MS) {
      index = entry.index;
    } else {
      index = buildClusterIndex(loadClusterPool(kind, category, clusterSince()));
      clusterIndexCache.set(key, { index, builtAt: now });
    }
    local.set(key, index);
    return index;
  };
}
/**
 * 屏蔽规则命中统计（`GET /api/block-rules` 的数据源）。
 *
 * 以前这个接口在请求体里跑两遍 R×I 匹配：一遍算每条规则的 hits，一遍算「被任意启用规则挡掉多少条」。
 * 现在合并成一遍——每个条目的 text 只拼一次、每条规则只编译一次，两处统计在同一次匹配里累加。
 *
 * 结果按 `dbRevision()` 缓存：规则、条目、状态任何写入都会让 revision 变化，所以永远不会显示旧数据；
 * 没有写入时重复打开面板是零成本。这里特意不用「固定 30 秒 TTL」——TTL 期间可能返回过期命中数，
 * 而 revision 方案既简单（一次字符串比较）又不会。
 */
type BlockRuleStats = {
  rules: Array<Omit<BlockRule, "enabled"> & { enabled: boolean; hits: number }>;
  totalBlocked: number;
  presets: typeof PRESET_NOISE_PATTERNS;
};

const blockRuleStatsCache: Map<string, BlockRuleStats> = new Map();
let blockRuleStatsComputations = 0;

/** 测试用：命中缓存时不重复计算，据此断言缓存真的生效。 */
export function blockRuleStatsComputationCount(): number {
  return blockRuleStatsComputations;
}

export function blockRuleStats(): BlockRuleStats {
  const revision = dbRevision();
  const cached = blockRuleStatsCache.get(revision);
  if (cached) return cached;

  const rules = all<BlockRule>("SELECT id, pattern, mode, scope, enabled, created_at FROM block_rules ORDER BY id DESC");
  const activeItems = all<{ id: number; source_id: string; title: string; summary: string | null }>(
    "SELECT id, source_id, title, summary FROM items WHERE status = 'active'",
  );
  const matchers = rules.map((rule) => compileRule(rule));
  const hits = new Array<number>(rules.length).fill(0);
  let totalBlocked = 0;
  for (const item of activeItems) {
    const text = item.title + " " + (item.summary ?? "");
    let blocked = false;
    for (let index = 0; index < matchers.length; index += 1) {
      if (!matchers[index]!(text, item.source_id)) continue;
      hits[index] = (hits[index] ?? 0) + 1;
      // 只算一次：被任意一条启用规则命中即计入 totalBlocked（原逻辑是 matchers.some）
      if (!blocked && rules[index]!.enabled === 1) blocked = true;
    }
    if (blocked) totalBlocked += 1;
  }

  const value: BlockRuleStats = {
    rules: rules.map((rule, index) => ({ ...rule, enabled: rule.enabled === 1, hits: hits[index] ?? 0 })),
    totalBlocked,
    presets: PRESET_NOISE_PATTERNS,
  };
  blockRuleStatsComputations += 1;
  // 只留最新一份：revision 变了旧结果就没用了
  blockRuleStatsCache.clear();
  blockRuleStatsCache.set(revision, value);
  return value;
}
/**
 * scope 用于公开站：个人状态（关闭/收藏/已读）存在 user_item_states 里，
 * 必须用自包含 EXISTS 子查询过滤 —— merge=1 时的窗口函数子查询只查 items 单表，
 * 拿不到外层 JOIN 别名，写成 JOIN 会在 merge 模式下直接报错。
 */
type QueryScope = { userId: number | null; publicMode: boolean; /** 管理员可在公开站查看 review/ignored 等非 active 状态 */ adminView?: boolean };

/**
 * 游客口径的唯一入口：公开站未登录访客看不到 `GUEST_HIDDEN_CATEGORIES`（默认 pan/course，版权敏感）。
 * 这条规则只写在 `buildItemsQuery` 里时，RSS / 日报 / 详情 / 相关条目就是后门——凡是「公开可取」的通道都必须经过这里。
 * 返回 null 表示不隐藏：自建站没有游客概念，已登录用户按账号语义（与 `/api/items` 一致），或没配隐藏分类。
 * `prefix` 用于带 JOIN 的查询（如 `items.`），避免列名有歧义。
 */
function guestHiddenClause(scope: { publicMode: boolean; userId: number | null }, prefix = ""): { clause: string; params: string[] } | null {
  if (!scope.publicMode || scope.userId !== null || !config.guestHiddenCategories.length) return null;
  const hidden = config.guestHiddenCategories;
  return { clause: `COALESCE(${prefix}category, 'other') NOT IN (${hidden.map(() => "?").join(",")})`, params: [...hidden] };
}

function buildItemsQuery(
  input: Record<string, string | undefined>,
  rules: BlockRule[],
  includeBlocked: boolean,
  scope: QueryScope = { userId: null, publicMode: false },
) {
  const q = applyChannelQuery(input, getChannels());
  const where: string[] = [];
  const params: SqlValue[] = [];

  const status = q.status ?? "active";
  // 待复核/已关闭这类状态只对管理员开放：公开站访客与普通用户永远只看 active
  const adminStatusView = Boolean(scope.adminView) && status !== "active";
  if (scope.publicMode && !adminStatusView) {
    where.push("status = 'active'");
    // 公开站：ignored 等价于「我关掉了这条」，active 等价于「我没关」
    if (scope.userId !== null) {
      if (status === "ignored") {
        where.push(
          "EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.user_id = ? AND uis.item_id = items.id AND uis.hidden = 1)",
        );
        params.push(scope.userId);
      } else if (status === "active") {
        where.push(
          "NOT EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.user_id = ? AND uis.item_id = items.id AND uis.hidden = 1)",
        );
        params.push(scope.userId);
      }
      // status=all：不做个人过滤
    }
    // 未登录访客：隐藏/收藏状态在浏览器 localStorage 里，服务端不参与过滤
  } else if (status !== "all") {
    where.push("status = ?");
    params.push(status);
  }
  if (q.source) {
    where.push("source_id = ?");
    params.push(q.source);
  }
  // 正向分类用 `category = ?` / `category IN (...)`，不要写成 COALESCE(category, 'other')：
  // NULL 不等于 other，把 NULL 并进来会让「选了 other」多出一批未分类条目（旧行为里没有）。
  // 14 条出厂查询的 SQL 与参数必须与改动前逐字节一致。
  if (q.category) {
    const cats = q.category.split(",").map((s) => s.trim()).filter(Boolean);
    if (cats.length === 1) {
      where.push("category = ?");
      params.push(cats[0]!);
    } else if (cats.length > 1) {
      where.push(`category IN (${cats.map(() => "?").join(",")})`);
      params.push(...cats);
    }
  }
  // 公开演示站对未登录访客隐藏版权敏感分类（默认 pan/course）。
  // 这两个分类聚合的是第三方网盘分享链接，公开展示等于向公众提供侵权作品指引。
  // 只在公开站生效：自部署（SITE_MODE=selfhost）没有游客概念，全部分类可见。
  // 这样「一键切换」只需改 SITE_MODE，不用再单独设 GUEST_HIDDEN_CATEGORIES。
  const guestHidden = guestHiddenClause(scope);
  if (guestHidden) {
    where.push(guestHidden.clause);
    params.push(...guestHidden.params);
  }
  // 反向排除分类：真福利频道要把「网盘资源 / 网课教程」这类长期资料型内容挡在外面
  if (q.excludeCategory) {
    const cats = q.excludeCategory.split(",").map((s) => s.trim()).filter(Boolean);
    if (cats.length) {
      where.push(`COALESCE(category, 'other') NOT IN (${cats.map(() => "?").join(",")})`);
      params.push(...cats);
    }
  }
  if (q.kind) {
    const kinds = q.kind.split(",").map((s) => s.trim()).filter(Boolean);
    if (kinds.length === 1) {
      where.push("kind = ?");
      params.push(kinds[0]!);
    } else if (kinds.length > 1) {
      where.push(`kind IN (${kinds.map(() => "?").join(",")})`);
      params.push(...kinds);
    }
  }
  if (q.lang === "zh") where.push("is_zh(title) = 1");
  else if (q.lang === "en") where.push("is_zh(title) = 0");
  if (q.starred === "1") {
    if (scope.publicMode) {
      if (scope.userId !== null) {
        where.push(
          "EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.user_id = ? AND uis.item_id = items.id AND uis.starred = 1)",
        );
        params.push(scope.userId);
      } else {
        where.push("1 = 0");
      }
    } else {
      where.push("starred = 1");
    }
  }
  if (q.unread === "1") {
    if (scope.publicMode) {
      if (scope.userId !== null) {
        where.push(
          "NOT EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.user_id = ? AND uis.item_id = items.id AND uis.read_at IS NOT NULL)",
        );
        params.push(scope.userId);
      }
    } else {
      where.push("read_at IS NULL");
    }
  }
  if (q.hasCodes === "1") where.push("codes != '[]' AND codes != ''");
  if (q.aiOnly === "1") where.push("ai_keep = 1");
  // 用 IS NOT 而不是 (IS NULL OR != 0)：OR 会让索引失效，5671 行要 27 秒
  if (q.hideRejected === "1") where.push("ai_keep IS NOT 0");
  // 综合评分下限：走 idx_items_status_score，和 sort=score 同一个索引方向
  if (q.minScore) {
    const n = Math.min(Math.max(Number(q.minScore), 0), 100);
    if (Number.isFinite(n) && n > 0) {
      where.push("score >= ?");
      params.push(n);
    }
  }
  if (q.search) {
    where.push("(title LIKE ? ESCAPE '\\' OR COALESCE(summary,'') LIKE ? ESCAPE '\\')");
    params.push(likePattern(q.search), likePattern(q.search));
  }
  // 标签筛选：tags 是 JSON 数组，用 json_each 精确匹配，不做 LIKE（避免 STEAM 命中 STEAM_KEY 之类）
  if (q.tag) {
    where.push("EXISTS (SELECT 1 FROM json_each(items.tags) WHERE json_each.value = ?)");
    params.push(q.tag);
  }
  if (q.since) {
    where.push("COALESCE(published_at, first_seen_at) >= ?");
    params.push(q.since);
  }
  // 「未过期」拆成两个独立条件，避免 (A OR B) 这种写法让索引整体失效：
  //  1) 保鲜期：源没给截止时间时按发布时间算，否则 28 天前的老帖会被当成现役福利
  //  2) 截止时间：源给了就按它判断
  if (q.unexpired === "1") {
    if (q.maxAgeDays !== "all") {
      const maxAgeDays = Math.min(Math.max(Number(q.maxAgeDays ?? 14), 1), 365);
      where.push("COALESCE(published_at, first_seen_at) >= ?");
      params.push(new Date(Date.now() - maxAgeDays * 86_400_000).toISOString());
    }
    const now = new Date();
    where.push("(expires_at IS NULL OR expires_at > ?)");
    params.push(now.toISOString());
  }
  // 获取方式：用 IN 精确匹配（走 idx_items_obtain），不要用 COALESCE 包住列
  if (q.obtain) {
    const modes = q.obtain.split(",").filter(Boolean);
    if (modes.length) {
      where.push(`obtain IN (${modes.map(() => "?").join(",")})`);
      params.push(...modes);
    }
  }

  // 价格筛选：完全白嫖 / 最高能付多少（未知价格视为不匹配）
  if (q.freeOnly === "1") where.push("(is_free = 1 OR price = 0)");
  if (q.maxPrice) {
    const cap = Number(q.maxPrice);
    if (Number.isFinite(cap) && cap >= 0) {
      where.push("((is_free = 1 OR price = 0) OR (price IS NOT NULL AND price <= ?))");
      params.push(cap);
    }
  }

  const subKeywords = scope.publicMode
    ? scope.userId ? loadUserSubscriptions(scope.userId) : []
    : all<{ keyword: string }>("SELECT keyword FROM subscriptions ORDER BY keyword").map((r) => r.keyword);
  if (q.subscribed === "1") {
    if (subKeywords.length) {
      const likes = subKeywords.map(() => "(title LIKE ? ESCAPE '\\' OR COALESCE(summary,'') LIKE ? ESCAPE '\\')").join(" OR ");
      where.push("(" + likes + ")");
      for (const k of subKeywords) params.push(likePattern(k), likePattern(k));
    } else {
      where.push("1 = 0");
    }
  }
  if (q.expiring === "1") {
    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString();
    where.push("expires_at IS NOT NULL AND expires_at > ? AND expires_at <= ?");
    params.push(new Date().toISOString(), soon);
  }

  // 屏蔽词下推：keyword 规则走 SQL NOT LIKE，regex 规则精确排除 id
  if (!includeBlocked && rules.length) {
    const regexRules: BlockRule[] = [];
    for (const r of rules) {
      if (r.mode === "regex") {
        regexRules.push(r);
        continue;
      }
      const pat = likePattern(r.pattern.toLowerCase());
      if (r.scope === "all") {
        where.push("LOWER(title || ' ' || COALESCE(summary,'')) NOT LIKE ? ESCAPE '\\'");
        params.push(pat);
      } else {
        where.push("(source_id != ? OR LOWER(title || ' ' || COALESCE(summary,'')) NOT LIKE ? ESCAPE '\\')");
        params.push(r.scope, pat);
      }
    }
    if (regexRules.length) {
      // 正则没法下推成 SQL，但命中结果已经持久化在 blocked_items（见 enrich/blocked-store.ts）：
      // 这里只做一次 NOT IN 子查询。以前是「拉全表跑 JS 正则 + 按 (规则签名, active 条数, maxId) 缓存」，
      // 插入任意一条 active 条目就让缓存失效，下一次请求要重算 5-6 秒。
      where.push("id NOT IN (SELECT item_id FROM blocked_items)");
    }
  }

  return { where, params, subKeywords };
}
/**
 * 公开读接口白名单：浏览、搜索、导出、健康检查都不需要密码。
 * 其余（推送/推送规则/AI/清理/屏蔽词/订阅/运维/采集）一律需要 ADMIN_TOKEN。
 * 注意：公开站下「个人」写操作走 /api/me/*，不落在这里。
 */
const PUBLIC_GET_EXACT = new Set([
  "/api/auth/check",
  "/api/items",
  "/api/stats",
  "/api/sources",
  "/api/digests",
  "/api/export",
  "/api/hot",
  "/api/taxonomy",
  "/api/source-quality",
  "/api/site/bootstrap",
  "/api/rss",
  "/api/external/providers",
]);

/* 外部检索是公开功能：结果不进时间线、不进推送，且路由自带滑动窗口限流。 */
const PUBLIC_GET_PREFIX = ["/api/items/", "/api/digests/", "/api/external/search"];

let warnedNoAdminToken = false;
let warnedAdminLocked = false;

/**
 * 外部检索会外呼第三方，按客户端做滑动窗口硬上限：
 * 登录用户 20 次/分钟，访客 8 次/分钟（访客只能按 IP 归并，反代下可能共用，宁可紧一点）。
 */
const externalQuota = new Map<string, number[]>();
function takeExternalQuota(key: string, limit: number, windowMs = 60_000): number {
  const now = Date.now();
  const hits = (externalQuota.get(key) ?? []).filter((t) => now - t < windowMs);
  if (hits.length >= limit) {
    externalQuota.set(key, hits);
    return Math.max(1, Math.ceil((windowMs - (now - (hits[0] ?? now))) / 1000));
  }
  hits.push(now);
  externalQuota.set(key, hits);
  if (externalQuota.size > 2000) externalQuota.clear();
  return 0;
}

/** E15：/api/stats 短缓存。key 含查询串 + 访客身份（登录用户的 starred/unread 与屏蔽数因人而异）；无筛选 30 秒，有筛选 10 秒；key 含 dbRevision，写库后即失效。 */
const statsCache = new Map<string, { at: number; ttl: number; body: unknown }>();
export function resetStatsCacheForTests(): void {
  statsCache.clear();
}

export function registerApi(app: Hono) {
  registerSecurity(app);
  /**
   * 鉴权分层（顺序即优先级）：
   *   1. 采集回传：独立 INGEST_TOKEN，自己校验
   *   2. 登录/站点元信息：公开
   *   2.5 登录墙（LOGIN_REQUIRED=1）：剩下的所有出口对未登录访客一律 401，
   *       放行清单见 login-wall.ts 的 loginWallExemptPath——少一个出口就是后门。
   *   3. /api/me/*：必须登录，且站点没暂停个人功能
   *   4. 公开只读 GET
   *   5. 其余：仅 ADMIN_TOKEN（OAuth 登录不构成管理权限）
   */
  app.use("/api/*", async (c, next) => {
    const identity = resolveIdentity(c);
    c.set("identity" as never, identity as never);
    const path = c.req.path;
    const method = c.req.method;

    if (path.startsWith("/api/ingest")) return next();
    if (path.startsWith("/api/auth/") || path === "/api/site/bootstrap") return next();

    // 登录墙：未登录访客连读接口都拿不到（管理员用 ADMIN_TOKEN 时不受影响）
    const wall = loginWallReject(c, identity);
    if (wall) return wall;

    if (path.startsWith("/api/me/")) {
      if (!identity.user) return c.json({ error: "需要登录", needLogin: true }, 401);
      if (identity.personalSuspended) return c.json({ error: "站点已暂停个人功能" }, 403);
      return next();
    }

    if (method === "GET" && (PUBLIC_GET_EXACT.has(path) || PUBLIC_GET_PREFIX.some((p) => path.startsWith(p)))) {
      return next();
    }

    if (!adminHostAllowed(c)) return c.json({ error: "请从专用管理入口访问", needAuth: true }, 403);
    if (identity.isAdmin) return next();

    if (identity.adminLocked) {
      if (!warnedAdminLocked) {
        console.warn("[auth] 公开站未设置 ADMIN_TOKEN，管理接口已锁定");
        warnedAdminLocked = true;
      }
      return c.json({ error: "站点未配置 ADMIN_TOKEN，管理区已锁定", needAuth: true, adminLocked: true }, 403);
    }
    if (!config.adminToken) {
      if (!warnedNoAdminToken) {
        console.warn("[auth] 未设置 ADMIN_TOKEN，管理接口对所有访问者开放");
        warnedNoAdminToken = true;
      }
      return next();
    }
    return c.json({ error: "需要管理密码", needAuth: true }, 401);
  });

  registerPublicCache(app);

  app.get("/api/auth/check", (c) => {
    const id = identityOf(c);
    return c.json({ ok: true, protected: Boolean(config.adminToken) || id.adminLocked, isAdmin: id.isAdmin, adminLocked: id.adminLocked, adminHostAllowed: adminHostAllowed(c) });
  });

  app.get("/api/items", (c) => {
    const q = c.req.query();
    const limit = Math.min(Math.max(Math.floor(Number(q.limit ?? 40)), 1), 200);
    let offset = Math.max(Math.floor(Number(q.offset ?? 0)), 0);
    const id = identityOf(c);
    const includeBlocked = q.includeBlocked === "1" && (id.isAdmin || Boolean(id.user));
    const rules = id.siteMode === "public" && id.user
      ? loadUserBlockRules(id.user.id, getUserPushConfig(id.user.id).useGlobalBlocks)
      : loadActiveBlockRules();
    const scope: QueryScope = { userId: id.user?.id ?? null, publicMode: id.siteMode === "public", adminView: id.isAdmin };
    // 有效排序要在频道默认值补齐之后才算得准（preset 可能给默认 sort），不能只读 q.sort 的裸值。
    // 个性化重排只在「按分数」视图生效：newest / oldest / expiring / price_asc 一律与改动前逐条一致。
    const effectiveSort = applyChannelQuery(q, getChannels()).sort ?? "newest";
    const personal = q.personal === "1" && effectiveSort === "score" && scope.userId
      ? buildCategoryMultipliers(scope.userId)
      : null;
    // 公开站未登录访客：个人收藏/已关闭在 localStorage，前端带 ids 列表来查
    if (scope.publicMode && !scope.userId && q.ids) {
      const ids = q.ids.split(",").map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0).slice(0, 100);
      if (!ids.length) return c.json({ total: 0, limit, offset, items: [] });
      const rows = all<ItemRow>(
        `SELECT ${LIST_COLUMNS} FROM items WHERE status = 'active' AND id IN (` + ids.map(() => "?").join(",") + ")",
        ...ids,
      );
      return c.json({ total: rows.length, limit, offset, items: rows.map((r) => ({ ...shape(r, [], null), dupCount: 1 })) });
    }

    const { where, params, subKeywords } = buildItemsQuery(q, rules, includeBlocked, scope);
    const sortName = SORTS[q.sort ?? "newest"] ? (q.sort ?? "newest") : "newest";
    const sortKeys = SORT_KEYS[sortName]!;
    // 键集分页：cursor 优先于 offset。where 里先加 keyset 条件，merge 的代表条目
    // 子查询会复用同一批过滤条件，代表选择同样只在 cursor 之后取。
    if (q.cursor) {
      const cursorValues = decodeCursor(q.cursor, sortKeys.length);
      if (!cursorValues) return c.json({ error: "cursor 无效，请重新加载第一页" }, 400);
      const keyset = buildKeysetCondition(sortKeys, cursorValues);
      where.push(keyset.sql);
      params.push(...keyset.params);
      offset = 0;
    }
    // 同一福利常被十几个源同时报道（Epic 喜加一尤甚），列表默认按 title_key 收敛：
    // 每组只保留最早入库的那条，前端按 dup_count 显示「N 个来源」并可展开。
    // 指定了单源或「我的收藏」时不做跨源合并，避免主记录落在别处导致本源条目被隐藏。
    const merge = q.merge === "1" || (q.merge !== "0" && !q.source && q.starred !== "1");
    if (merge) {
      // 代表条目只算一次：旧写法是逐行相关子查询（每行都要重跑一遍全表过滤 + 排序），5000 行时单次请求要 2-13 秒。
      // 现在改成一次窗口函数：按 title_key + 48 小时时间桶分组，每组取 score 最高的一条当代表。
      const groupKey = "CASE WHEN category = 'game' THEN 'game' ELSE CAST(julianday(COALESCE(published_at, first_seen_at)) / 2 AS INTEGER) END";
const keyOk = "LENGTH(CAST(title_key AS BLOB)) >= 6";
      const innerClause = where.length ? `${where.join(" AND ")} AND ` : "";
      // 注意：SQL 层只按 title_key 收敛（可走 idx_items_title_key 索引）。
      // canonical_id 的跨措辞聚类交给下面的 JS TitleDeduper（它已接收 canonicalId），
      // 不要放进 PARTITION BY —— 表达式分组会让索引失效，全表排序会阻塞事件循环。
      where.push(
        `(title_key IS NULL OR title_key = '' OR LENGTH(CAST(title_key AS BLOB)) < 6 OR id IN (
           SELECT rid FROM (
             SELECT id AS rid, ROW_NUMBER() OVER (PARTITION BY title_key, ${groupKey} ORDER BY score DESC, id ASC) AS rn
               FROM items WHERE ${innerClause}${keyOk}
           ) WHERE rn = 1))`,
      );
      // 子查询复用上面同一批过滤条件，参数按 SQL 文本顺序再排一遍
      params.push(...params.slice());
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const order = SORTS[effectiveSort] ?? SORTS.newest;
    const rawTotal = get<{ n: number }>(`SELECT COUNT(*) AS n FROM items ${clause}`, ...params)?.n ?? 0;

    if (!merge) {
      const rows = all<ItemRow>(
        `SELECT ${LIST_COLUMNS} FROM items ${clause} ORDER BY ${order} LIMIT ? OFFSET ?`,
        ...params,
        limit,
        offset,
      );
      const ordered = personal ? reorderByPreference(rows, personal, (row) => row) : rows;
      return c.json({
        total: rawTotal,
        limit,
        offset,
        nextCursor: rows.length >= limit ? encodeCursor(cursorValuesForRow(rows[rows.length - 1]!, sortKeys)) : null,
        items: applyUserStates(
          ordered.map((r) => {
            const hit = includeBlocked ? matchBlockRules(r, rules) : null;
            return { ...shape(r, subKeywords, hit ? hit.pattern : null), dupCount: 1 };
          }),
          scope.userId,
        ),
      });
    }

const fetchLimit = Math.min(Math.max(offset + limit * 3, 240), 600);
    const candidates = all<ItemRow>(
      `SELECT ${LIST_COLUMNS} FROM items ${clause} ORDER BY ${order} LIMIT ?`,
      ...params,
      fetchLimit,
    );

    // 折叠列表与计算「N 个来源」共用同一个分组聚类：徽标数字一定等于展开条数 + 1
    const clusterOf = createClusterScope();

    const seenClusters = new Set<string>();
    const representatives: Array<{ row: ItemRow; dupCount: number }> = [];
    for (const r of candidates) {
      const idx = clusterOf(r.kind, r.category);
      const root = idx.rootOf(r.id);
      const key = `${r.kind ?? ""}::${r.category ?? ""}::${root}`;
      if (seenClusters.has(key)) continue;
      seenClusters.add(key);
      representatives.push({ row: r, dupCount: idx.sizeOf(root) });
    }

    const extraMerged = candidates.length - representatives.length;
    const total = Math.max(representatives.length, rawTotal - extraMerged);
    const page = representatives.slice(offset, offset + limit);
    // 重排只作用于这一页最终结果（≤ limit），不参与 SQL 召回，也不改 total 与分页语义
    const orderedPage = personal ? reorderByPreference(page, personal, (entry) => entry.row) : page;

    return c.json({
      total,
      limit,
      offset,
      // 还有没取完的代表条目（本页切片外），或原始候选已触到 fetchLimit 上限时，都给下一页 cursor
      nextCursor:
        page.length > 0 && (representatives.length > offset + limit || candidates.length >= fetchLimit)
          ? encodeCursor(cursorValuesForRow(page[page.length - 1]!.row, sortKeys))
          : null,
      items: applyUserStates(
        orderedPage.map(({ row: r, dupCount }) => {
          const hit = includeBlocked ? matchBlockRules(r, rules) : null;
          return {
            ...shape(r, subKeywords, hit ? hit.pattern : null),
            dupCount,
          };
        }),
        scope.userId,
      ),
    });
  });

  /** 展开「同一福利/事件的其它来源报道」（精确 title_key + 同事件实体聚类双路召回） */
  app.get("/api/items/:id/related", (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isFinite(id)) return c.json({ error: "bad id" }, 400);
    // 与详情同口径：游客拿不到隐藏分类（也不看非 active），并且只给列表字段——正文只走详情。
    // self 与 members 两条路径都要过，只拦一条等于没拦（members 的池子是按 self 的 kind/category 拉的）。
    const viewer = identityOf(c);
    const guest = guestHiddenClause({ publicMode: viewer.siteMode === "public", userId: viewer.user?.id ?? null }, "items.");
    const self = get<ItemRow & { source_name?: string }>(
      `SELECT items.*, s.name AS source_name
         FROM items LEFT JOIN sources s ON s.id = items.source_id
        WHERE items.id = ?` + (guest ? ` AND ${guest.clause} AND items.status = 'active'` : ""),
      id,
      ...(guest?.params ?? []),
    );
    if (!self) return c.json({ items: [] });

    // 与列表的「N 个来源」用同一个池子：同 (kind, category) 分组的 active 条目。
    // 这样徽标数字一定等于展开条数 + 1；列表里那个数字就是这么算出来的。
    const pool = loadClusterPool(self.kind, self.category, clusterSince());
    const index = buildClusterIndex(pool);
    const selfRoot = index.rootOf(id);
    const memberIds = pool
      .filter((r) => r.id !== id && index.rootOf(r.id) === selfRoot)
      .map((r) => r.id)
      .slice(0, 200);
    if (!memberIds.length) return c.json({ items: [] });

    const placeholders = memberIds.map(() => "?").join(",");
    const members = all<ItemRow & { source_name?: string }>(
      guest
        // 游客：列表字段（不含正文）+ 同一套可见性；子查询写法避免 LIST_COLUMNS 的裸列名在 JOIN 里歧义
        ? `SELECT c.*, s.name AS source_name FROM (SELECT ${LIST_COLUMNS} FROM items WHERE items.id IN (${placeholders}) AND ${guest.clause} AND items.status = 'active') c
             LEFT JOIN sources s ON s.id = c.source_id
            ORDER BY c.score DESC, c.id ASC`
        : `SELECT items.*, s.name AS source_name
             FROM items LEFT JOIN sources s ON s.id = items.source_id
            WHERE items.id IN (${placeholders})
            ORDER BY items.score DESC, items.id ASC`,
      ...memberIds,
      ...(guest?.params ?? []),
    );
    return c.json({
      items: members.map((r) => ({ ...shape(r, [], null), sourceName: r.source_name ?? r.source_id })),
    });
  });

  app.get("/api/export", (c) => {
    const q = c.req.query();
    const format = q.format === "json" ? "json" : "md";
    const viewer = identityOf(c);
    const rules = viewer.siteMode === "public" && viewer.user
      ? loadUserBlockRules(viewer.user.id, getUserPushConfig(viewer.user.id).useGlobalBlocks) : loadActiveBlockRules();
    const { where, params, subKeywords } = buildItemsQuery(q, rules, false, { userId: viewer.user?.id ?? null, publicMode: viewer.siteMode === "public", adminView: viewer.isAdmin });
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const order = SORTS[q.sort ?? "newest"] ?? SORTS.newest;
    const rows = all<ItemRow>(`SELECT * FROM items ${clause} ORDER BY ${order} LIMIT 300`, ...params);

    if (format === "json") {
      return c.json({ count: rows.length, items: applyUserStates(rows.map((r) => shape(r, subKeywords)), viewer.user?.id ?? null) });
    }
    const lines = [`# 资源雷达导出 (${new Date().toISOString().slice(0, 10)}) · ${rows.length} 条`, ""];
    for (const r of rows) {
      const s = shape(r, subKeywords);
      const tags = [s.source_id, s.category, s.is_free === 1 ? "白嫖" : s.price ? `≤${Math.round(s.price)}元` : null]
        .filter(Boolean)
        .join(" · ");
      lines.push(`- [${r.title}](${r.url}) — *${tags}*` + (s.codes.length ? ` \`${s.codes.join(" / ")}\`` : ""));
    }
    c.header("Content-Type", "text/markdown; charset=utf-8");
    c.header("Content-Disposition", `attachment; filename="freebie-radar-${new Date().toISOString().slice(0, 10)}.md"`);
    return c.body(lines.join("\n"));
  });

  app.get("/api/items/:id", (c) => {
    const id = identityOf(c);
    // 游客只想拦「隐藏分类」：命中隐藏分类按 404（id 自增可枚举，不能靠猜 id 拿到内容），
    // 其它分类的详情照旧返回全文——正文是公开站的产品功能，别被这次安全修复顺手砍掉。
    const guestHidden = guestHiddenClause({ publicMode: id.siteMode === "public", userId: id.user?.id ?? null });
    const row = get<ItemRow>(
      "SELECT * FROM items WHERE id = ?" + (guestHidden ? ` AND ${guestHidden.clause}` : ""),
      Number(c.req.param("id")),
      ...(guestHidden?.params ?? []),
    );
    if (!row) return c.json({ error: "not found" }, 404);
    if (id.siteMode === "public" && !id.isAdmin && row.status !== "active") return c.json({ error: "not found" }, 404);
    const pubUser = id.siteMode === "public" ? (id.user?.id ?? null) : null;
    const subKeywords =
      id.siteMode === "public" ? pubUser !== null ? loadUserSubscriptions(pubUser) : []
        : all<{ keyword: string }>("SELECT keyword FROM subscriptions").map((r) => r.keyword);
    return c.json({ ...applyUserStates([shape(row, subKeywords)], pubUser)[0],
      ...(id.isAdmin ? { manualClassification: getManualClassification(row.id) } : {}),
    });
  });
  app.patch("/api/admin/items/:id/classification", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isSafeInteger(id) || id < 1) return c.json({ error: "条目 ID 无效" }, 400);
    if (!get("SELECT id FROM items WHERE id=?", id)) return c.json({ error: "资源不存在" }, 404);
    const body = await c.req.json().catch(() => null) as { category?: unknown; kind?: unknown; note?: unknown; clear?: unknown } | null;
    if (!body) return c.json({ error: "请求体无效" }, 400);
    if (body.clear !== true) {
      if (body.category !== null && !isCategory(body.category)) return c.json({ error: "分类必须是合法分类或 null（保持自动）" }, 400);
      if (body.kind !== null && !isContentKind(body.kind)) return c.json({ error: "内容形态必须是合法频道形态或 null（保持自动）" }, 400);
      if (body.category === null && body.kind === null) return c.json({ error: "至少选择分类或内容形态；取消人工设置请恢复自动" }, 400);
      if (body.note !== undefined && (typeof body.note !== "string" || body.note.length > 200)) return c.json({ error: "备注最多 200 字" }, 400);
    }
    tx(() => {
      run("DELETE FROM item_classification_overrides WHERE item_id=?", id);
      // First recompute automatic fields (including expired/hidden rows); then apply selected manual fields.
      reclassifyStoredItems("all", { itemId: id, forceAutomatic: true });
      if (body.clear !== true) {
        run("INSERT INTO item_classification_overrides(item_id,category,kind,note,updated_at) VALUES(?,?,?,?,?)",
          id, body.category as string | null, body.kind as string | null, typeof body.note === "string" ? body.note.trim() : "", new Date().toISOString());
        reclassifyStoredItems("all", { itemId: id });
      }
    });
    return c.json({ ok: true, item: shape(get<ItemRow>("SELECT * FROM items WHERE id=?", id)!), manualClassification: getManualClassification(id) });
  });

  app.patch("/api/items/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const body = (await c.req.json().catch(() => ({}))) as { starred?: boolean; status?: string; read?: boolean };
    const sets: string[] = [];
    const params: SqlValue[] = [];
    if (typeof body.starred === "boolean") {
      sets.push("starred = ?");
      params.push(body.starred ? 1 : 0);
    }
    if (body.status && ["active", "ignored", "expired"].includes(body.status)) {
      sets.push("status = ?");
      params.push(body.status);
    }
    if (typeof body.read === "boolean") {
      sets.push("read_at = ?");
      params.push(body.read ? new Date().toISOString() : null);
    }
    if (!sets.length) return c.json({ error: "nothing to update" }, 400);
    params.push(id);
    run(`UPDATE items SET ${sets.join(", ")} WHERE id = ?`, ...params);
    if (typeof body.status === "string") resyncBlockedForItem(id);
    const row = get<ItemRow>("SELECT * FROM items WHERE id = ?", id);
    return row ? c.json(shape(row)) : c.json({ error: "not found" }, 404);
  });

  app.post("/api/items/batch", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { ids?: number[]; action?: string } | null;
    if (!body?.ids?.length || !body.action) return c.json({ error: "ids 与 action 必填" }, 400);
    const ids = body.ids.filter((n) => Number.isInteger(n)).slice(0, 200);
    if (!ids.length) return c.json({ updated: 0 });
    const ph = ids.map(() => "?").join(",");
    const now = new Date().toISOString();
    switch (body.action) {
      case "read":
        run(`UPDATE items SET read_at = ? WHERE id IN (${ph})`, now, ...ids);
        break;
      case "unread":
        run(`UPDATE items SET read_at = NULL WHERE id IN (${ph})`, ...ids);
        break;
      case "ignore":
        run(`UPDATE items SET status = 'ignored' WHERE id IN (${ph})`, ...ids);
        break;
      case "restore":
        run(`UPDATE items SET status = 'active' WHERE id IN (${ph})`, ...ids);
        // 恢复 active 时重判一次屏蔽命中：过期期间命中行保留着，但规则可能已经改过
        for (const itemId of ids) resyncBlockedForItem(itemId);
        break;
      default:
        return c.json({ error: "unsupported action" }, 400);
    }
    return c.json({ ok: true, updated: ids.length });
  });

  // ---- 分类口径（前端/第三方客户端据此渲染，与主页频道保持同一份定义）----
  app.get("/api/taxonomy", (c) => {
    const snapshot = getChannelsSnapshot();
    // 存储里的配置坏了要能排查，但错误串只给管理员：普通用户与游客静默用出厂频道，
    // 不把内部校验细节（哪个分类不存在、JSON 哪里坏了）透露给公开响应。
    const channelsError = identityOf(c).isAdmin ? (snapshot.error ?? null) : null;
    return c.json({
      categories: CATEGORY_KEYS.map((key) => ({ key, label: CATEGORY_LABEL[key], desc: CATEGORY_DESC[key] })),
      groups: CATEGORY_GROUPS,
      // channels 是运行时（可配置）频道，含 visible:false 的；defaultChannels 是出厂快照，供面板「恢复出厂」对照
      channels: snapshot.channels,
      // 配置损坏时的具体原因（仅管理员可见，其余为 null）
      channelsError,
      defaultChannels: DEFAULT_CHANNELS,
      // 版本号：写接口必须原样带回，落后就 409（两个页面各改一行时不会互相覆盖）
      channelsVersion: snapshot.version,
      kinds: KIND_ORDER.map((key) => ({ key, label: KIND_LABEL[key] })),
      obtains: OBTAIN_KEYS.map((key) => ({ key, label: OBTAIN_LABEL[key] })),
    });
  });
  // ---- 频道配置（写接口需管理权限；读走公开的 /api/taxonomy）----
  app.put("/api/channels", async (c) => {
    const body = await c.req.json().catch(() => null);
    const result = saveChannels(body);
    if (!result.ok) return c.json({ error: result.error, ...(result.version === undefined ? {} : { version: result.version }) }, result.conflict ? 409 : 400);
    return c.json({ channels: result.channels, defaultChannels: DEFAULT_CHANNELS, version: result.version });
  });
  app.post("/api/channels/reset", async (c) => {
    const body = await c.req.json().catch(() => null);
    const result = resetChannels(body);
    if (!result.ok) return c.json({ error: result.error, ...(result.version === undefined ? {} : { version: result.version }) }, result.conflict ? 409 : 400);
    return c.json({ channels: result.channels, defaultChannels: DEFAULT_CHANNELS, version: result.version });
  });
  // ---- 屏蔽词管理 ----
  /**
   * 规则变动后重建正则命中集合（见 enrich/blocked-store.ts）。
   *
   * 以前是纯后台（void）跑：规则保存接口立刻返回 `ok`，哪怕这一轮重建因为「连续 3 轮仍有新请求」
   * 被放弃，调用方也看不出来——规则实际没生效却报成功（S3）。
   * 现在等这一轮结果再回包，并把状态显式带给调用方：
   * - `done`：这一轮覆盖了保存后的最新规则集合；
   * - `incomplete`：重建排队太频繁、达到轮数上限被放弃，新规则要等下次变更/重启才全量生效。
   * 代价是保存接口多等一次重建（本机 6000 条约 60ms，分批不长时间持锁）。
   */
  const rebuildBlockedNow = async (reason: string) => {
    try {
      const result = await rebuildRegexBlocked();
      console.log(`[blocklist] ${reason}后重建命中 ${result.blocked}/${result.scanned} 条，用时 ${result.tookMs}ms`);
      if (result.incomplete) {
        return {
          state: "incomplete" as const,
          message: "规则已保存，但屏蔽集合重建未完成（规则被持续修改，达到轮数上限），将在下次规则变更或重启时重试",
          blocked: result.blocked,
          scanned: result.scanned,
          patched: result.patched ?? 0,
        };
      }
      return {
        state: "done" as const,
        blocked: result.blocked,
        scanned: result.scanned,
        patched: result.patched ?? 0,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[blocklist] ${reason}后重建失败，沿用旧集合:`, message);
      return { state: "failed" as const, message: `规则已保存，但屏蔽集合重建失败：${message}` };
    }
  };
  /** 单个条目状态变化（恢复 active）后重判一次屏蔽命中，避免「过期时删了行 → 恢复后漏拦」。 */
  const resyncBlockedForItem = (itemId: number) => {
    const row = get<{ id: number; source_id: string; title: string; summary: string | null }>(
      "SELECT id, source_id, title, summary FROM items WHERE id = ?",
      itemId,
    );
    if (!row) return;
    try {
      syncBlockedForItems([row]);
    } catch (err) {
      console.error("[blocklist] 状态变更后重判失败:", err instanceof Error ? err.message : String(err));
    }
  };
  app.get("/api/block-rules", (c) => {
    return c.json({ ...blockRuleStats(), blockedItems: blockedItemCount(), rebuilding: blockRebuildInFlight() });
  });

  app.post("/api/block-rules", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      pattern?: string;
      mode?: string;
      scope?: string;
      presets?: boolean;
    } | null;

    const now = new Date().toISOString();
    if (body?.presets) {
      for (const p of PRESET_NOISE_PATTERNS) {
        run(
          "INSERT INTO block_rules (pattern, mode, scope, enabled, created_at) VALUES (?, ?, ?, 1, ?) ON CONFLICT(pattern, scope) DO UPDATE SET enabled = 1",
          p.pattern,
          p.mode,
          p.scope,
          now,
        );
      }
      const blocklistRebuild = await rebuildBlockedNow("导入预设规则");
      return c.json({ ok: true, added: PRESET_NOISE_PATTERNS.length, blocklistRebuild });
    }

    const pattern = (body?.pattern ?? "").trim();
    if (!pattern || pattern.length > 80) return c.json({ error: "pattern 必填且不超过 80 字" }, 400);
    const mode = body?.mode === "regex" ? "regex" : "keyword";
    if (mode === "regex" && !safeRegex(pattern)) return c.json({ error: "正则无效或复杂度过高；不支持回溯引用、前后查找和重复分组" }, 400);
    const scope = (body?.scope ?? "all").trim() || "all";
    run(
      "INSERT INTO block_rules (pattern, mode, scope, enabled, created_at) VALUES (?, ?, ?, 1, ?) ON CONFLICT(pattern, scope) DO UPDATE SET mode = excluded.mode, enabled = 1",
      pattern,
      mode,
      scope,
      now,
    );
    const blocklistRebuild = await rebuildBlockedNow("新增/修改规则");
    return c.json({ ok: true, blocklistRebuild });
  });

  app.patch("/api/block-rules/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const body = (await c.req.json().catch(() => ({}))) as { enabled?: boolean };
    if (typeof body.enabled !== "boolean") return c.json({ error: "enabled required" }, 400);
    run("UPDATE block_rules SET enabled = ? WHERE id = ?", body.enabled ? 1 : 0, id);
    const blocklistRebuild = await rebuildBlockedNow("启停规则");
    return c.json({ ok: true, blocklistRebuild });
  });

  app.delete("/api/block-rules/:id", async (c) => {
    run("DELETE FROM block_rules WHERE id = ?", Number(c.req.param("id")));
    const blocklistRebuild = await rebuildBlockedNow("删除规则");
    return c.json({ ok: true, blocklistRebuild });
  });

  // ---- 数据源管理与手动触发 ----
  app.get("/api/sources", (c) => {
    const sourceRows = all<Record<string, unknown>>("SELECT * FROM sources ORDER BY id");
    const stats = all<{ source_id: string; n: number; last_published: string | null }>(
      "SELECT source_id, COUNT(*) AS n, MAX(COALESCE(published_at, first_seen_at)) AS last_published FROM items GROUP BY source_id",
    );
    const byId = new Map(stats.map((s) => [s.source_id, s]));
    return c.json({
      sources: sourceRows.map((s) => ({
        ...(identityOf(c).isAdmin ? s : {
          id: s.id, name: s.name, kind: s.kind, interval_sec: s.interval_sec,
          last_run_at: s.last_run_at, last_status: s.last_status,
        }),
        enabled: s.enabled === 1,
        builtIn: BUILTIN_SOURCE_IDS.has(String(s.id)),
        config: identityOf(c).isAdmin ? JSON.parse(String(s.config ?? "{}")) : {},
        items: byId.get(String(s.id))?.n ?? 0,
        latest_item_at: byId.get(String(s.id))?.last_published ?? null,
      })),
    });
  });

  app.post("/api/sources", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      name?: string;
      url?: string;
      intervalSec?: number;
      kindHint?: string;
      categoryHint?: string;
      fixedCategory?: string;
    } | null;
    const name = (body?.name ?? "").trim();
    const url = (body?.url ?? "").trim();
    if (!name || !/^https?:\/\//i.test(url)) return c.json({ error: "名称与合法的 http(s) RSS 地址必填" }, 400);
    const hintErr = checkSourceHints(body?.kindHint, body?.categoryHint, body?.fixedCategory);
    if (hintErr) return c.json({ error: hintErr }, 400);
    const id = addCustomRssSource({
      name,
      url,
      intervalSec: body?.intervalSec,
      kindHint: body?.kindHint,
      categoryHint: body?.categoryHint,
      fixedCategory: body?.fixedCategory,
    });
    const summary = await runSource(id).catch((err) => ({
      sourceId: id,
      status: "failed" as const,
      fetched: 0,
      inserted: 0,
      skipped: 0,
      durationMs: 0,
      error: err instanceof Error ? err.message : String(err),
      cursor: null,
    }));
    return c.json({ ok: true, id, summary });
  });

  app.patch("/api/sources/:id", async (c) => {
    const id = c.req.param("id");
    const existing = get<{ id: string; kind: string; config: string }>("SELECT id, kind, config FROM sources WHERE id = ?", id);
    if (!existing) return c.json({ error: "source not found" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      enabled?: boolean;
      interval_sec?: number;
      name?: string;
      config?: Record<string, unknown>;
    };
    const sets: string[] = [];
    const params: SqlValue[] = [];
    if (typeof body.enabled === "boolean") {
      sets.push("enabled = ?");
      params.push(body.enabled ? 1 : 0);
    }
    if (typeof body.interval_sec === "number" && Number.isFinite(body.interval_sec) && body.interval_sec >= 60) {
      sets.push("interval_sec = ?");
      params.push(Math.round(body.interval_sec));
    }
    if (typeof body.name === "string") {
      const nextName = body.name.trim();
      if (!nextName || nextName.length > 80) return c.json({ error: "名称长度需在 1-80 字之间" }, 400);
      sets.push("name = ?");
      params.push(nextName);
    }
    if (body.config !== undefined) {
      if (!body.config || typeof body.config !== "object" || Array.isArray(body.config)) {
        return c.json({ error: "config 必须为 JSON 对象" }, 400);
      }
      const cfg = body.config as Record<string, unknown>;
      const hintErr = checkSourceHints(cfg.kindHint, cfg.categoryHint, cfg.fixedCategory);
      if (hintErr) return c.json({ error: hintErr }, 400);
      if (existing.kind === "rss") {
        const feeds = (body.config as { feeds?: unknown }).feeds;
        if (!Array.isArray(feeds) || feeds.length === 0) {
          return c.json({ error: "RSS 源 config.feeds 必须至少包含一条订阅地址" }, 400);
        }
        if (feeds.length > 30) return c.json({ error: "每个源最多 30 条 RSS 地址" }, 400);
        for (const f of feeds) {
          if (!f || typeof f !== "object" || Array.isArray(f)) return c.json({ error: "每条 RSS 配置必须是对象" }, 400);
          const url = typeof (f as { url?: unknown })?.url === "string" ? (f as { url: string }).url.trim() : "";
          if (!/^https?:\/\//i.test(url)) {
            return c.json({ error: "RSS 订阅地址必须是合法的 http(s):// URL" }, 400);
          }
          const feedHintErr = checkSourceHints(
            (f as { kindHint?: unknown })?.kindHint,
            (f as { categoryHint?: unknown })?.categoryHint,
          );
          if (feedHintErr) return c.json({ error: `feeds 里的 ${feedHintErr}` }, 400);
          for (const key of ["titleKeywords", "excludeTitleKeywords", "includeCategories", "excludeCategories"] as const) {
            const values = (f as Record<string, unknown>)[key];
            if (values !== undefined && (!Array.isArray(values) || values.length > 50 || values.some((value) => typeof value !== "string" || !value.trim() || value.length > 80))) {
              return c.json({ error: `${key} 必须是最多 50 个非空字符串的数组，每个不超过 80 字` }, 400);
            }
          }
        }
      }
      sets.push("config = ?");
      params.push(JSON.stringify(body.config));
    }
    if (!sets.length) return c.json({ error: "nothing to update" }, 400);
    params.push(id);
    const reclassified = tx(() => {
      run(`UPDATE sources SET ${sets.join(", ")} WHERE id = ?`, ...params);
      return body.config === undefined ? 0 : reconcileSourceCategory(id);
    });
    return c.json({ ok: true, reclassified });
  });

  app.delete("/api/sources/:id", (c) => {
    const id = c.req.param("id");
    const res = deleteCustomSource(id);
    if (!res.ok) return c.json({ error: res.error }, 400);
    return c.json({ ok: true });
  });

  app.post("/api/sources/:id/collect", async (c) => {
    const id = c.req.param("id");
    const src = get<{ id: string; kind: string }>("SELECT id, kind FROM sources WHERE id = ?", id);
    if (!src) return c.json({ error: "source not found" }, 404);
    try {
      const summary = await runSource(id);
      return c.json({ ok: summary.status !== "failed", summary, error: summary.error });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // ---- VPS Cookie 托管与执行器状态（受 ADMIN_TOKEN 保护，不返回明文 Cookie）----
  app.get("/api/cookies", (c) => {
    return c.json(toPublicCookieStatus());
  });

  app.patch("/api/cookies", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      runnerUrl?: string;
      xhsProxy?: string;
      cookies?: Partial<Record<CookieSiteKey, string>>;
    } | null;
    if (!body) return c.json({ error: "invalid json" }, 400);
    try {
      return c.json(updateCookieSettings(body));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/cookies/test-runner", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { runnerUrl?: string };
    const url = (body.runnerUrl ?? getCookieSettings().runnerUrl).replace(/\/+$/, "");
    if (!url) return c.json({ ok: false, error: "未配置执行器地址" }, 400);
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(4000) });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; busy?: boolean; chrome?: boolean };
      return c.json({ ok: res.ok && Boolean(data.ok), ...data });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  /* ---- 外部工具入口（独立项目，雷达只做链接，不参与其逻辑） ---- */
  app.get("/api/external-tools", (c) =>
    c.json({ epicClaimer: config.epicClaimerUrl ? { url: config.epicClaimerUrl } : null }),
  );


  app.get("/api/runs", (c) => {
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50), 1), 200);
    return c.json({ runs: all("SELECT * FROM runs ORDER BY id DESC LIMIT ?", limit) });
  });

  // ---- 订阅 ----
  app.get("/api/subscriptions", (c) => {
    const rows = all<{ id: number; keyword: string; created_at: string; last_hit_at: string | null }>(
      "SELECT id, keyword, created_at, last_hit_at FROM subscriptions ORDER BY keyword",
    );
    const hits = all<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE status = 'active'").at(0)?.n ?? 0;
    return c.json({ subscriptions: rows, activeItems: hits });
  });

  app.post("/api/subscriptions", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { keyword?: string } | null;
    const keyword = (body?.keyword ?? "").trim();
    if (!keyword || keyword.length > 40) return c.json({ error: "keyword 必填且不超过 40 字" }, 400);
    run(
      "INSERT INTO subscriptions (keyword, created_at) VALUES (?, ?) ON CONFLICT(keyword) DO NOTHING",
      keyword,
      new Date().toISOString(),
    );
    const rows = all<{ id: number; keyword: string; created_at: string; last_hit_at: string | null }>(
      "SELECT id, keyword, created_at, last_hit_at FROM subscriptions ORDER BY keyword",
    );
    return c.json({ subscriptions: rows });
  });

  app.delete("/api/subscriptions/:id", (c) => {
    run("DELETE FROM subscriptions WHERE id = ?", Number(c.req.param("id")));
    const rows = all<{ id: number; keyword: string; created_at: string; last_hit_at: string | null }>(
      "SELECT id, keyword, created_at, last_hit_at FROM subscriptions ORDER BY keyword",
    );
    return c.json({ subscriptions: rows });
  });

  app.get("/api/stats", (c) => {
    const q = c.req.query();
    const viewer = identityOf(c);
    const statsKey = JSON.stringify({ q, user: viewer.user?.id ?? null, mode: viewer.siteMode, rev: dbRevision() });
    const statsHit = statsCache.get(statsKey);
    if (statsHit && Date.now() - statsHit.at < statsHit.ttl) return c.json(statsHit.body);
    const queryScope: QueryScope = { userId: viewer.user?.id ?? null, publicMode: viewer.siteMode === "public" };
    const statsCutoff = new Date(Date.now() - 14 * 86_400_000).toISOString();
    const totals = get<{
      total: number;
      active: number;
      starred: number;
      expired: number;
      withCodes: number;
      unread: number;
      aiKept: number;
      aiRejected: number;
      cleanFree: number;
    }>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN starred=1 THEN 1 ELSE 0 END) AS starred,
              SUM(CASE WHEN expires_at IS NOT NULL AND expires_at <= ? THEN 1 ELSE 0 END) AS expired,
              SUM(CASE WHEN status='active' AND codes != '[]' AND codes != '' THEN 1 ELSE 0 END) AS withCodes,
              SUM(CASE WHEN ai_keep = 1 THEN 1 ELSE 0 END) AS aiKept,
              SUM(CASE WHEN ai_keep = 0 THEN 1 ELSE 0 END) AS aiRejected,
              SUM(CASE WHEN ai_keep = 1 AND COALESCE(obtain,'free') = 'free' AND COALESCE(published_at, first_seen_at) >= ? THEN 1 ELSE 0 END) AS cleanFree,
              SUM(CASE WHEN status='active' AND read_at IS NULL THEN 1 ELSE 0 END) AS unread
       FROM items`,
      new Date().toISOString(),
      statsCutoff,
    );

    const hasChannelFilter = Boolean(
      q.preset || q.kind || q.obtain || q.aiOnly || q.hideRejected || q.unexpired || q.freeOnly || q.maxPrice ||
      q.source || q.search || q.since || q.lang || q.hasCodes || q.expiring || q.starred ||
      q.unread || q.subscribed || q.minScore || q.status,
    );
    let byCategory: { category: string | null; n: number }[];
    if (hasChannelFilter) {
      const { category: _omit, ...restQ } = q;
      const rules = queryScope.publicMode && queryScope.userId
        ? loadUserBlockRules(queryScope.userId, getUserPushConfig(queryScope.userId).useGlobalBlocks) : loadActiveBlockRules();
      const { where, params } = buildItemsQuery(restQ, rules, false, queryScope);
      const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
      byCategory = all<{ category: string | null; n: number }>(
        `SELECT category, COUNT(*) AS n FROM items ${clause} GROUP BY category ORDER BY n DESC`,
        ...params,
      );
    } else {
      byCategory = all<{ category: string | null; n: number }>(
        "SELECT category, COUNT(*) AS n FROM items WHERE status='active' GROUP BY category ORDER BY n DESC",
      );
    }
    const byKind = all<{ kind: string | null; n: number }>(
      "SELECT COALESCE(kind, 'freebie') AS kind, COUNT(*) AS n FROM items WHERE status='active' GROUP BY kind ORDER BY n DESC",
    );
    const bySource = all<{ source_id: string; n: number }>(
      "SELECT source_id, COUNT(*) AS n FROM items WHERE status='active' GROUP BY source_id ORDER BY n DESC",
    );
    const last24h = get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM items WHERE COALESCE(published_at, first_seen_at) >= ?",
      new Date(Date.now() - 86_400_000).toISOString(),
    );
    const id = identityOf(c);
    const pubUser = id.siteMode === "public" ? (id.user?.id ?? null) : null;
    const userTotals = pubUser
      ? get<{ starred: number; hidden: number; read: number }>(
          "SELECT SUM(starred) AS starred, SUM(hidden) AS hidden, SUM(CASE WHEN read_at IS NOT NULL THEN 1 ELSE 0 END) AS read FROM user_item_states WHERE user_id = ?",
          pubUser,
        )
      : undefined;
    const blockRules =
      pubUser
        ? (get<{ n: number }>("SELECT COUNT(*) AS n FROM user_block_rules WHERE user_id = ? AND enabled = 1", pubUser)?.n ?? 0)
        : (get<{ n: number }>("SELECT COUNT(*) AS n FROM block_rules WHERE enabled = 1")?.n ?? 0);

    const statsBody = {
      totals: {
        total: totals?.total ?? 0,
        active: totals?.active ?? 0,
        starred: userTotals ? (userTotals.starred ?? 0) : (totals?.starred ?? 0),
        expired: totals?.expired ?? 0,
        withCodes: totals?.withCodes ?? 0,
        unread: userTotals ? (totals?.active ?? 0) - (userTotals.read ?? 0) : (totals?.unread ?? 0),
        last24h: last24h?.n ?? 0,
        blockRules,
        aiKept: totals?.aiKept ?? 0,
        aiRejected: totals?.aiRejected ?? 0,
        cleanFree: totals?.cleanFree ?? 0,
      },
      byCategory,
      byKind,
      bySource,
      price: get<{ free: number; under5: number; under10: number; known: number }>(
        `SELECT SUM(CASE WHEN is_free = 1 OR price = 0 THEN 1 ELSE 0 END) AS free,
                SUM(CASE WHEN price IS NOT NULL AND price > 0 AND price <= 5 THEN 1 ELSE 0 END) AS under5,
                SUM(CASE WHEN price IS NOT NULL AND price > 5 AND price <= 10 THEN 1 ELSE 0 END) AS under10,
                SUM(CASE WHEN price IS NOT NULL OR is_free = 1 THEN 1 ELSE 0 END) AS known
         FROM items WHERE status = 'active'`,
      ),
      features: { ai: aiEnabled, push: pushEnabled, pushChannel: config.pushChannel },
    };
    const statsTtl = hasChannelFilter ? 10_000 : 30_000;
    if (statsCache.size >= 64) {
      const oldest = statsCache.keys().next().value;
      if (oldest !== undefined) statsCache.delete(oldest);
    }
    statsCache.set(statsKey, { at: Date.now(), ttl: statsTtl, body: statsBody });
    return c.json(statsBody);
  });

  // ---- 推送设置 / 预览 / 记录 ----
  app.get("/api/push", (c) => {
    const s = getPushSettings();
    return c.json({
      settings: s,
      defaults: DEFAULT_SETTINGS,
      stats: pushStats(),
      channel: config.pushChannel,
      ready: pushEnabled,
      quiet: isQuietNow(s),
    });
  });

  app.patch("/api/push", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Partial<PushSettings> | null;
    if (!body) return c.json({ error: "无效的请求体" }, 400);
    const settings = savePushSettings(body);
    return c.json({ settings, stats: pushStats(), quiet: isQuietNow(settings) });
  });

  /* ---------------------------------------------------------------- *
   * AI 语义审核配置：开关/规则初筛/送审范围/连接与性能/提示词/测试/补审
   * ---------------------------------------------------------------- */

  // 云端提示词：配置与最近一次同步状态；POST 立即拉取一次
  app.get("/api/ai/prompt-sync", (c) =>
    c.json({
      configured: promptSyncConfigured(),
      urls: { system: config.promptUrl ? "set" : "", extra: config.promptExtraUrl ? "set" : "" },
      intervalMinutes: config.promptSyncMinutes,
      state: readSyncState(),
    }),
  );
  app.post("/api/ai/prompt-sync", async (c) => c.json(await syncPromptsNow()));

  app.get("/api/ai", (c) => {
    const aiS = getAiSettings();
    const pushS = getPushSettings();
    return c.json({
      settings: {
        ...publicAiSettings(aiS),
        reviewBeforePush: pushS.pushTiming === "wait_ai",
        syncPrePushLimit: pushS.syncPrePushLimit,
      },
      stats: aiStats(),
      feedback: feedbackStats(aiS.feedbackLimit),
    });
  });

  app.get("/api/ai/live", (c) => {
    return c.json({ stats: aiStats() });
  });
  app.patch("/api/ai", async (c) => {
    const body = (await c.req.json().catch(() => null)) as (Partial<AiSettings> & { reviewBeforePush?: boolean }) | null;
    if (!body) return c.json({ error: "无效的请求体" }, 400);
    if (typeof body.reviewBeforePush === "boolean") {
      savePushSettings({ pushTiming: body.reviewBeforePush ? "wait_ai" : "instant_first" });
    }
    const saved = saveAiSettings(body);
    const pushS = getPushSettings();
    return c.json({
      settings: { ...publicAiSettings(saved), reviewBeforePush: pushS.pushTiming === "wait_ai", syncPrePushLimit: pushS.syncPrePushLimit },
      stats: aiStats(),
      feedback: feedbackStats(saved.feedbackLimit),
    });
  });

  app.post("/api/ai/test", async (c) => {
    // 不传 body 表示「用已保存的配置测一下」；传了却不是对象是调用方写错了。
    const body = await readJsonObject(c);
    if (body === null) return c.json({ error: "无效的请求体" }, 400);
    return c.json(await testAiConnection(body as Partial<AiSettings>));
  });

  app.post("/api/ai/models", async (c) => {
    // 探测必须由调用方显式给出目标地址：非对象乃至空 body 都回 400，
    // 而不是当成空配置去外呼已保存的端点。
    const body = await readJsonObject(c, { allowEmpty: false });
    if (body === null) return c.json({ error: "无效的请求体" }, 400);
    return c.json(await listAvailableModels(body as Partial<AiSettings>));
  });

  app.post("/api/ai/backfill", async (c) => {
    const body = await readJsonObject(c);
    if (body === null) return c.json({ error: "无效的请求体" }, 400);
    const limit = Math.min(Math.max(Number(body.limit ?? 200), 1), 2000);
    const mode: BackfillMode =
      body.mode === "recent" || body.mode === "rejected" ? body.mode : "pending";
    return c.json(await backfillAi(limit, mode));
  });

  app.post("/api/ai/reclassify", async (c) => {
    const body = await readJsonObject(c);
    if (body === null) return c.json({ error: "无效的请求体" }, 400);
    const scope = body.scope === "all" ? "all" : "other";
    // 分批接口 + 旧的「一次跑完」语义：这个按钮本来就同步阻塞，这里按游标续跑到没有剩余，
    // 最多 40 批（20000 行）兜底，避免历史库异常大时把请求挂死。
    let afterId: number | undefined;
    let scanned = 0;
    let updated = 0;
    let movedFromOther = 0;
    let rerouted = 0;
    const samples: ReturnType<typeof reclassifyStoredItems>["samples"] = [];
    for (let index = 0; index < 40; index += 1) {
      const batch = reclassifyStoredItems(scope, { afterId });
      scanned += batch.scanned;
      updated += batch.updated;
      movedFromOther += batch.movedFromOther;
      rerouted += batch.rerouted;
      for (const sample of batch.samples) if (samples.length < 30) samples.push(sample);
      if (!batch.hasMore || batch.nextAfterId === null) break;
      afterId = batch.nextAfterId;
    }
    return c.json({ scanned, updated, movedFromOther, rerouted, scope, dryRun: false, samples });
  });

  // 只读快照：绝不在这里跑全量重算（6000 行同步循环会把事件循环占满，同机所有请求排队）。
  // 需要新数据就 POST /api/admin/classification/audit 起后台任务，再轮询这个接口看进度与结果。
  app.get("/api/admin/classification", (c) => {
    const audit = readClassificationAudit();
    return c.json({
      settings: getClassificationSettings(),
      audit: audit.snapshot,
      auditState: audit.state,
      auditAgeMs: audit.ageMs,
      auditRunning: classificationAuditState(),
    });
  });
  app.post("/api/admin/classification/audit", (c) => {
    const running = classificationAuditState();
    if (running) return c.json({ started: false, error: "审计正在进行", auditRunning: running }, 409);
    // 不 await：接口立刻返回，后台按批扫描（每批 500 行，批间让出事件循环）
    void runClassificationAudit();
    return c.json({ started: true, auditRunning: classificationAuditState() });
  });
  app.patch("/api/admin/classification", async (c) => {
    const body = await c.req.json().catch(() => null) as { guardEnabled?: unknown } | null;
    if (typeof body?.guardEnabled !== "boolean") return c.json({ error: "guardEnabled 必须是布尔值" }, 400);
    return c.json({ settings: saveClassificationSettings(body.guardEnabled) });
  });
  app.post("/api/admin/classification/preview", async (c) => {
    const body = await c.req.json().catch(() => null) as { title?: unknown; summary?: unknown; sourceId?: unknown; aiKind?: unknown } | null;
    if (typeof body?.title !== "string" || !body.title.trim() || body.title.length > 200) return c.json({ error: "标题必填，最多 200 字" }, 400);
    const sourceId = typeof body.sourceId === "string" ? body.sourceId : "";
    const summary = typeof body.summary === "string" ? body.summary.slice(0, 2000) : "";
    const hints = getSourceHints(sourceId);
    const item = enrichItem({ externalId: "preview", title: body.title, summary, url: "https://example.com/classification-preview" }, sourceId, hints);
    if (!item) return c.json({ error: "无法识别标题" }, 400);
    const kind = resolveKind(body.aiKind, true, { title: item.title, summary, sourceId, category: item.category, obtain: guessObtain(item.title, summary), isFree: item.isFree, price: item.price, ...hints });
    return c.json({ category: item.category, ruleKind: item.kind, finalKind: kind, signals: contentSignals(item.title, summary), hints, note: "规则试算，不调用 AI；AI kind 仅用于模拟误判后的校验结果" });
  });
  app.post("/api/admin/classification/reclassify", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { sourceId?: unknown; afterId?: unknown; batchSize?: unknown };
    const sourceId = typeof body.sourceId === "string" && body.sourceId ? body.sourceId : undefined;
    if (sourceId && !get("SELECT id FROM sources WHERE id = ?", sourceId)) return c.json({ error: "数据源不存在" }, 400);
    const afterId = typeof body.afterId === "number" && Number.isFinite(body.afterId) ? Math.floor(body.afterId) : undefined;
    const batchSize = typeof body.batchSize === "number" && Number.isFinite(body.batchSize) ? Math.floor(body.batchSize) : undefined;
    // 一次一批，事务由 reclassifyStoredItems 自己按批开启：不再在外面套跨全表的长事务（会一直握着写锁）
    return c.json(reclassifyStoredItems("all", { sourceId, afterId, batchSize }));
  });

  app.post("/api/ai/dedup", async (c) => {
    const body = await readJsonObject(c);
    if (body === null) return c.json({ error: "无效的请求体" }, 400);
    const limit = Math.min(Math.max(Number(body.limit ?? 80), 10), 200);
    return c.json(await runAiDedupBackfill(limit));
  });
  /* ---------------------------------------------------------------- *
   * 数据保留：过期条目、推送日志、日报的自动清理
   * ---------------------------------------------------------------- */

  app.get("/api/retention", (c) => {
    return c.json({ settings: getRetention(), counts: itemCounts() });
  });

  app.patch("/api/retention", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Partial<RetentionSettings> | null;
    if (!body) return c.json({ error: "无效的请求体" }, 400);
    return c.json({ settings: saveRetention(body), counts: itemCounts() });
  });

  app.post("/api/retention/preview", (c) => {
    // 只统计不删，让用户先看清会清掉多少
    return c.json(runCleanup(getRetention(), true));
  });

  app.post("/api/retention/run", (c) => {
    const report = runCleanup(getRetention(), false);
    return c.json({ ...report, counts: itemCounts() });
  });

  app.get("/api/push/preview", (c) => {
    return c.json(previewPush(Math.min(Math.max(Number(c.req.query("limit") ?? 6), 1), 12)));
  });

  app.get("/api/push/log", (c) => {
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 30), 1), 100);
    return c.json({ logs: recentPushLog(limit) });
  });

  app.post("/api/push/flush", async (c) => {
    const sent = await flushBatch(true);
    return c.json({ ok: true, sent, queued: queueSize() });
  });

  app.post("/api/push/test", async (c) => {
    if (!pushEnabled || config.pushChannel !== "telegram" || !config.telegramBotToken || !config.telegramChatId) {
      return c.json({ error: "Telegram 推送未启用或缺少凭据" }, 400);
    }
    await sendTelegram("🛰 资源雷达测试消息 · " + new Date().toLocaleString("zh-CN"));
    return c.json({ ok: true });
  });

  app.post("/api/ingest", async (c) => {
    if (!config.ingestToken) return c.json({ error: "INGEST_TOKEN 未配置，拒绝写入" }, 403);
    const auth = c.req.header("authorization") ?? "";
    if (auth !== "Bearer " + config.ingestToken) return c.json({ error: "unauthorized" }, 401);
    const body = (await c.req.json().catch(() => null)) as { sourceId?: string; items?: unknown[] } | null;
    if (!body?.sourceId || !Array.isArray(body.items)) return c.json({ error: "sourceId 与 items 必填" }, 400);
    if (body.items.length > 500) return c.json({ error: "每次最多回传 500 条" }, 400);
    const items = body.items
      .filter((i): i is RawItem => {
        const r = i as RawItem | null;
        return Boolean(r && typeof r.title === "string" && typeof r.url === "string");
      })
      // 外部脚本（油猴 / 本地 Playwright）不一定给 externalId，缺了就退回 URL，
      // 否则会带着 undefined 绑到 SQLite 参数上直接 500
      .map((r) => ({ ...r, externalId: r.externalId || r.url }));
    const saved = ingestItems(body.sourceId, items);
    return c.json({ ok: true, received: body.items.length, ...saved });
  });

  app.post("/api/ingest/failed", async (c) => {
    if (!config.ingestToken) return c.json({ error: "INGEST_TOKEN 未配置" }, 403);
    const auth = c.req.header("authorization") ?? "";
    if (auth !== "Bearer " + config.ingestToken) return c.json({ error: "unauthorized" }, 401);
    const body = (await c.req.json().catch(() => null)) as { sourceId?: string; reason?: string; status?: string } | null;
    if (!body?.sourceId || !body.reason) return c.json({ error: "sourceId 与 reason 必填" }, 400);
    const status = body.status === "failed" ? "failed" : "degraded";
    return c.json(markSourceFailure(body.sourceId, body.reason, status));
  });

  /** 供本地/远端 Playwright 采集器同步「我的订阅」关键词，主动去知乎/小红书/小黑盒定向搜索 */
  app.get("/api/ingest/keywords", (c) => {
    if (!config.ingestToken) return c.json({ error: "INGEST_TOKEN 未配置" }, 403);
    const auth = c.req.header("authorization") ?? "";
    if (auth !== "Bearer " + config.ingestToken) return c.json({ error: "unauthorized" }, 401);
    const rows = all<{ keyword: string }>("SELECT keyword FROM subscriptions ORDER BY id DESC LIMIT 20");
    return c.json({ keywords: rows.map((r) => r.keyword) });
  });

  app.get("/api/hot", (c) => {
    const viewer = identityOf(c);
    // 热点报告是站级聚合，但「能看到哪些分类」是个人的：游客口径传进去，缓存键会跟着变。
    const guestHidden = guestHiddenClause({ publicMode: viewer.siteMode === "public", userId: viewer.user?.id ?? null });
    return c.json(buildHotReport(Number(c.req.query("hours") ?? 24), c.req.query("scope"), guestHidden?.params ?? []));
  });

  app.get("/api/source-quality", (c) => {
    const days = Number(c.req.query("days") ?? 7);
    const safeDays = Math.min(Math.max(Math.round(days) || 7, 1), 90);
    return c.json({ days: safeDays, sources: sourceQuality(safeDays) });
  });

  app.get("/api/digests", (c) => {
    return c.json({ digests: lastDigests(30) });
  });

  app.post("/api/digests/weekly", async (c) => {
    try {
      const result = await runWeekly({ dryRun: false });
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post("/api/digests/run", async (c) => {
    try {
      const result = await runDaily({ dryRun: false });
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get("/api/digests/:date", (c) => {
    const date = c.req.param("date");
    const row = get<{ date: string; item_ids: string; payload: string; created_at: string; pushed_at: string | null; kind: string | null }>(
      "SELECT date, item_ids, payload, created_at, pushed_at, kind FROM digests WHERE date = ?",
      date,
    );
    if (!row) return c.json({ error: "not found" }, 404);
    let ids: number[] = [];
    try {
      ids = JSON.parse(row.item_ids) as number[];
    } catch {
      ids = [];
    }
    let text = "";
    let archiveRange: string | undefined;
    let archiveHotWords: string[] | undefined;
    try {
      const payload = JSON.parse(row.payload) as { text?: string; range?: unknown; hotWords?: unknown };
      text = String(payload.text ?? "");
      if (typeof payload.range === "string") archiveRange = payload.range;
      if (Array.isArray(payload.hotWords)) archiveHotWords = payload.hotWords.filter((w): w is string => typeof w === "string");
    } catch {
      text = "";
    }
    const id = identityOf(c);
    // 日报和列表共用同一套可见性：游客不能靠「按日期取日报」拿到隐藏分类，也不能看到非 active 的条目。
    // 游客连带正文一起收紧（id 可枚举，正文是最值得薅的部分）；已登录用户与自建站维持原样。
    const guestHidden = guestHiddenClause({ publicMode: id.siteMode === "public", userId: id.user?.id ?? null });
    const digestFilters: string[] = [];
    const digestParams: SqlValue[] = [];
    if (id.siteMode === "public" && !id.isAdmin) digestFilters.push("status = 'active'");
    if (guestHidden) {
      digestFilters.push(guestHidden.clause);
      digestParams.push(...guestHidden.params);
    }
    const rawItems = ids.length
      ? all<ItemRow>(
          `SELECT ${guestHidden ? LIST_COLUMNS : "*"} FROM items WHERE id IN (${ids.map(() => "?").join(",")})` +
            (digestFilters.length ? ` AND ${digestFilters.join(" AND ")}` : ""),
          ...ids,
          ...digestParams,
        )
      : [];
    const orderMap = new Map(ids.map((id, i) => [id, i]));
    const items = [...rawItems].sort((a, b) => (orderMap.get(a.id) ?? 9999) - (orderMap.get(b.id) ?? 9999));
    // 游客看到的是收紧后的条目集：正文要按这批条目重新拼，不能沿用生成时固化的那份
    // （那份含当时的全部标题，等于把隐藏分类的标题从 text 里漏出去）。
    if (guestHidden) {
      text = formatDigestText(
        items.map((r) => ({
          id: r.id,
          source_id: r.source_id,
          title: r.title,
          url: r.url,
          category: r.category,
          kind: r.kind,
          score: r.score,
          expires_at: r.expires_at,
          published_at: r.published_at,
          price: r.price,
          is_free: r.is_free,
          obtain: r.obtain,
          ai: r.ai,
          codes: r.codes,
        })),
        row.kind,
        row.date,
        { range: archiveRange, hotWords: archiveHotWords },
      );
    }
    const subKeywords =
      id.siteMode === "public" && id.user
        ? loadUserSubscriptions(id.user.id)
        : all<{ keyword: string }>("SELECT keyword FROM subscriptions").map((r) => r.keyword);
    return c.json({
      date: row.date,
      created_at: row.created_at,
      pushed_at: row.pushed_at,
      text,
      count: items.length,
      items: applyUserStates(
        items.map((r) => shape(r, subKeywords)),
        id.siteMode === "public" ? (id.user?.id ?? null) : null,
      ),
    });
  });

  /* ================================================================== *
   * 公开站：登录用户个人接口（/api/me/*）
   * 与自建站的全局接口严格分开：这里只读写当前用户自己的数据。
   * ================================================================== */

  registerAuthRoutes(app);

  const currentUserId = (c: any): number => {
    const id = identityOf(c);
    if (!id.user) throw new Error("需要登录");
    return id.user.id;
  };

  function upsertUserState(
    userId: number,
    itemId: number,
    patch: { hidden?: boolean; starred?: boolean; liked?: boolean; read?: boolean },
  ): void {
    const now = new Date().toISOString();
    const cur = get<{ hidden: number; starred: number; liked: number; read_at: string | null }>(
      "SELECT hidden, starred, liked, read_at FROM user_item_states WHERE user_id = ? AND item_id = ?",
      userId,
      itemId,
    );
    const hidden = patch.hidden ?? (cur?.hidden === 1);
    const starred = patch.starred ?? (cur?.starred === 1);
    const liked = patch.liked !== undefined ? patch.liked : cur?.liked === 1;
    const readAt = patch.read === undefined ? (cur?.read_at ?? null) : patch.read ? now : null;
    run(
      "INSERT INTO user_item_states (user_id, item_id, hidden, starred, liked, read_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(user_id, item_id) DO UPDATE SET hidden = excluded.hidden, starred = excluded.starred, liked = excluded.liked, read_at = excluded.read_at, updated_at = excluded.updated_at",
      userId,
      itemId,
      hidden ? 1 : 0,
      starred ? 1 : 0,
      liked ? 1 : 0,
      readAt,
      now,
    );
  }

  app.patch("/api/me/items/:id", async (c) => {
    const userId = currentUserId(c);
    const itemId = Number(c.req.param("id"));
    if (!Number.isFinite(itemId)) return c.json({ error: "bad id" }, 400);
    const body = (await c.req.json().catch(() => ({}))) as { starred?: boolean; liked?: boolean; status?: string; read?: boolean };
    const patch: { hidden?: boolean; starred?: boolean; liked?: boolean; read?: boolean } = {};
    if (typeof body.starred === "boolean") patch.starred = body.starred;
    if (typeof body.liked === "boolean") patch.liked = body.liked;
    if (typeof body.read === "boolean") patch.read = body.read;
    if (body.status === "ignored") patch.hidden = true;
    else if (body.status === "active") patch.hidden = false;
    if (!Object.keys(patch).length) return c.json({ error: "nothing to update" }, 400);
    upsertUserState(userId, itemId, patch);
    const row = get<ItemRow>("SELECT * FROM items WHERE id = ?", itemId);
    if (!row) return c.json({ error: "not found" }, 404);
    const shaped = shape(row, loadUserSubscriptions(userId));
    return c.json(applyUserStates([shaped], userId)[0]);
  });

  app.post("/api/me/items/batch", async (c) => {
    const userId = currentUserId(c);
    const body = (await c.req.json().catch(() => null)) as { ids?: number[]; action?: string } | null;
    if (!body?.ids?.length || !body.action) return c.json({ error: "ids 与 action 必填" }, 400);
    const ids = body.ids.filter((n) => Number.isInteger(n)).slice(0, 200);
    if (!ids.length) return c.json({ updated: 0 });
    for (const itemId of ids) {
      if (body.action === "read") upsertUserState(userId, itemId, { read: true });
      else if (body.action === "unread") upsertUserState(userId, itemId, { read: false });
      else if (body.action === "like") upsertUserState(userId, itemId, { liked: true });
      else if (body.action === "unlike") upsertUserState(userId, itemId, { liked: false });
      else if (body.action === "ignore") upsertUserState(userId, itemId, { hidden: true });
      else if (body.action === "restore") upsertUserState(userId, itemId, { hidden: false });
      else return c.json({ error: "unsupported action" }, 400);
    }
    return c.json({ ok: true, updated: ids.length });
  });

  /** 访客在 localStorage 攒的偏好，登录后一键合并到账号 */
  app.post("/api/me/items/import-guest", async (c) => {
    const userId = currentUserId(c);
    const body = (await c.req.json().catch(() => null)) as {
      hidden?: number[];
      starred?: number[];
      read?: number[];
      blocked?: string[];
    } | null;
    if (!body) return c.json({ error: "invalid json" }, 400);
    if ([body.hidden, body.starred, body.read].some((arr) => Array.isArray(arr) && arr.length > 500)) {
      return c.json({ error: "单次最多合并每类 500 条偏好；本机数据未清除" }, 400);
    }
    const patterns = Array.isArray(body.blocked) ? [...new Set(body.blocked.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean))] : [];
    if (patterns.length > 100 || patterns.some((s) => s.length > 80)) return c.json({ error: "屏蔽词最多 100 条，每条不超过 80 字" }, 400);
    const ownPatterns = new Set(all<{ pattern: string }>("SELECT pattern FROM user_block_rules WHERE user_id = ?", userId).map((r) => r.pattern));
    if (ownPatterns.size + patterns.filter((s) => !ownPatterns.has(s)).length > 100) return c.json({ error: "合并后屏蔽规则超过 100 条，请先整理规则" }, 400);
    const clean = (arr: unknown): number[] =>
      Array.isArray(arr) ? arr.filter((n): n is number => Number.isInteger(n) && n > 0).slice(0, 500) : [];
    let imported = 0;
    tx(() => {
      for (const id of clean(body.hidden)) { upsertUserState(userId, id, { hidden: true }); imported += 1; }
      for (const id of clean(body.starred)) { upsertUserState(userId, id, { starred: true }); imported += 1; }
      for (const id of clean(body.read)) { upsertUserState(userId, id, { read: true }); imported += 1; }
      for (const pattern of patterns) run(
        "INSERT INTO user_block_rules(user_id, pattern, mode, scope, enabled, created_at) VALUES(?, ?, 'keyword', 'all', 1, ?) ON CONFLICT(user_id, pattern, scope) DO UPDATE SET enabled = 1, mode = 'keyword'",
        userId, pattern, new Date().toISOString(),
      );
    });
    return c.json({ ok: true, imported });
  });

  app.get("/api/me/overview", (c) => {
    const userId = currentUserId(c);
    const id = identityOf(c);
    const totals = get<{ starred: number; hidden: number; read: number }>(
      "SELECT SUM(starred) AS starred, SUM(hidden) AS hidden, SUM(CASE WHEN read_at IS NOT NULL THEN 1 ELSE 0 END) AS read FROM user_item_states WHERE user_id = ?",
      userId,
    );
    return c.json({
      user: id.user,
      totals: {
        starred: totals?.starred ?? 0,
        hidden: totals?.hidden ?? 0,
        read: totals?.read ?? 0,
      },
      push: userPushStats(userId),
      blockRules: get<{ n: number }>("SELECT COUNT(*) AS n FROM user_block_rules WHERE user_id = ? AND enabled = 1", userId)?.n ?? 0,
      subscriptions: get<{ n: number }>("SELECT COUNT(*) AS n FROM user_subscriptions WHERE user_id = ?", userId)?.n ?? 0,
    });
  });

  /* ---- 个人屏蔽词 ---- */
  app.get("/api/me/block-rules", (c) => {
    const userId = currentUserId(c);
    const rules = all<BlockRule>(
      "SELECT id, pattern, mode, scope, enabled, created_at FROM user_block_rules WHERE user_id = ? ORDER BY id DESC",
      userId,
    );
    const activeItems = all<{ id: number; source_id: string; title: string; summary: string | null }>(
      "SELECT id, source_id, title, summary FROM items WHERE status = 'active'",
    );
    const enriched = rules.map((r) => {
      const matcher = r.mode === "regex" ? () => false : compileRule(r);
      let hits = 0;
      for (const it of activeItems) {
        if (matcher(it.title + " " + (it.summary ?? ""), it.source_id)) hits += 1;
      }
      return { ...r, enabled: r.enabled === 1 && r.mode !== "regex", hits };
    });
    const enabledRules = rules.filter((r) => r.enabled === 1 && r.mode !== "regex");
    let totalBlocked = 0;
    if (enabledRules.length) {
      const matchers = enabledRules.map((r) => compileRule(r));
      for (const it of activeItems) {
        const text = it.title + " " + (it.summary ?? "");
        if (matchers.some((m) => m(text, it.source_id))) totalBlocked += 1;
      }
    }
    const cfg = getUserPushConfig(userId);
    return c.json({ rules: enriched, totalBlocked, presets: PRESET_NOISE_PATTERNS, useGlobalBlocks: cfg.useGlobalBlocks });
  });

  app.post("/api/me/block-rules", async (c) => {
    const userId = currentUserId(c);
    const body = (await c.req.json().catch(() => null)) as {
      pattern?: string;
      mode?: string;
      scope?: string;
      presets?: boolean;
    } | null;
    const now = new Date().toISOString();
    if (body?.presets) {
      const count = get<{ n: number }>("SELECT COUNT(*) AS n FROM user_block_rules WHERE user_id = ?", userId)?.n ?? 0;
      const additional = PRESET_NOISE_PATTERNS.filter((pr) => !get("SELECT id FROM user_block_rules WHERE user_id = ? AND pattern = ? AND scope = ?", userId, pr.pattern, pr.scope)).length;
      if (count + additional > 100) return c.json({ error: "导入后超过 100 条规则，请先删除不用的规则" }, 400);
      for (const pr of PRESET_NOISE_PATTERNS) {
        run(
          "INSERT INTO user_block_rules (user_id, pattern, mode, scope, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?) ON CONFLICT(user_id, pattern, scope) DO UPDATE SET enabled = 1",
          userId, pr.pattern, pr.mode, pr.scope, now,
        );
      }
      return c.json({ ok: true, added: PRESET_NOISE_PATTERNS.length });
    }
    const pattern = (body?.pattern ?? "").trim();
    if (!pattern || pattern.length > 80) return c.json({ error: "pattern 必填且不超过 80 字" }, 400);
    if (body?.mode === "regex") return c.json({ error: "个人屏蔽仅支持关键词，不支持正则表达式" }, 400);
    const mode = "keyword";
    const existing = get("SELECT id FROM user_block_rules WHERE user_id = ? AND pattern = ? AND scope = ?", userId, pattern, body?.scope ?? "all");
    if (!existing && (get<{ n: number }>("SELECT COUNT(*) AS n FROM user_block_rules WHERE user_id = ?", userId)?.n ?? 0) >= 100) {
      return c.json({ error: "个人屏蔽规则最多 100 条，请先删除不用的规则" }, 400);
    }
    const scope = (body?.scope ?? "all").trim() || "all";
    run(
      "INSERT INTO user_block_rules (user_id, pattern, mode, scope, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?) ON CONFLICT(user_id, pattern, scope) DO UPDATE SET mode = excluded.mode, enabled = 1",
      userId, pattern, mode, scope, now,
    );
    return c.json({ ok: true });
  });

  app.patch("/api/me/block-rules/:id", async (c) => {
    const userId = currentUserId(c);
    const body = (await c.req.json().catch(() => ({}))) as { enabled?: boolean };
    if (typeof body.enabled !== "boolean") return c.json({ error: "enabled required" }, 400);
    if (body.enabled && get<{ mode: string }>("SELECT mode FROM user_block_rules WHERE id = ? AND user_id = ?", Number(c.req.param("id")), userId)?.mode === "regex") {
      return c.json({ error: "个人正则规则已停用，请改成关键词" }, 400);
    }
    run("UPDATE user_block_rules SET enabled = ? WHERE id = ? AND user_id = ?", body.enabled ? 1 : 0, Number(c.req.param("id")), userId);
    return c.json({ ok: true });
  });

  app.delete("/api/me/block-rules/:id", (c) => {
    const userId = currentUserId(c);
    run("DELETE FROM user_block_rules WHERE id = ? AND user_id = ?", Number(c.req.param("id")), userId);
    return c.json({ ok: true });
  });

  /* ---- 个人关注词 ---- */
  app.get("/api/me/subscriptions", (c) => {
    const userId = currentUserId(c);
    const rows = all<{ id: number; keyword: string; created_at: string; last_hit_at: string | null }>(
      "SELECT id, keyword, created_at, last_hit_at FROM user_subscriptions WHERE user_id = ? ORDER BY keyword",
      userId,
    );
    const hits = get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE status = 'active'")?.n ?? 0;
    return c.json({ subscriptions: rows, activeItems: hits });
  });

  app.post("/api/me/subscriptions", async (c) => {
    const userId = currentUserId(c);
    const body = (await c.req.json().catch(() => null)) as { keyword?: string } | null;
    const keyword = (body?.keyword ?? "").trim();
    if (!keyword || keyword.length > 40) return c.json({ error: "keyword 必填且不超过 40 字" }, 400);
    if ((get<{ n: number }>("SELECT COUNT(*) AS n FROM user_subscriptions WHERE user_id = ?", userId)?.n ?? 0) >= 100 &&
        !get("SELECT id FROM user_subscriptions WHERE user_id = ? AND keyword = ?", userId, keyword)) {
      return c.json({ error: "个人关注词最多 100 个" }, 400);
    }
    run(
      "INSERT INTO user_subscriptions (user_id, keyword, created_at) VALUES (?, ?, ?) ON CONFLICT(user_id, keyword) DO NOTHING",
      userId, keyword, new Date().toISOString(),
    );
    const rows = all<{ id: number; keyword: string; created_at: string; last_hit_at: string | null }>(
      "SELECT id, keyword, created_at, last_hit_at FROM user_subscriptions WHERE user_id = ? ORDER BY keyword",
      userId,
    );
    return c.json({ subscriptions: rows });
  });

  app.delete("/api/me/subscriptions/:id", (c) => {
    const userId = currentUserId(c);
    run("DELETE FROM user_subscriptions WHERE id = ? AND user_id = ?", Number(c.req.param("id")), userId);
    const rows = all<{ id: number; keyword: string; created_at: string; last_hit_at: string | null }>(
      "SELECT id, keyword, created_at, last_hit_at FROM user_subscriptions WHERE user_id = ? ORDER BY keyword",
      userId,
    );
    return c.json({ subscriptions: rows });
  });

  /* ---- 个人 Telegram Bot 推送 ---- */
  app.get("/api/me/push", (c) => {
    const userId = currentUserId(c);
    const cfg = getUserPushConfig(userId);
    return c.json({
      config: cfg,
      settings: cfg.settings,
      defaults: DEFAULT_SETTINGS,
      stats: userPushStats(userId),
      quiet: isQuietNow(cfg.settings),
      channel: cfg.settings.deliverVia,
      ready: cfg.settings.deliverVia === "webhook" ? Boolean(cfg.settings.webhookUrl) : cfg.hasToken && Boolean(cfg.chatId),
      caps: { maxPerHour: config.userPushMaxPerHour, maxPerInstant: config.userPushMaxPerInstant },
    });
  });

  app.patch("/api/me/push", async (c) => {
    const userId = currentUserId(c);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return c.json({ error: "无效的请求体" }, 400);
    try {
      const cfg = saveUserPushConfig(userId, body as never);
      return c.json({ config: cfg, settings: cfg.settings, stats: userPushStats(userId), quiet: isQuietNow(cfg.settings) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/me/push/detect-chat", async (c) => {
    const userId = currentUserId(c);
    const limited = limitUserAction(c, userId, "detect");
    if (limited) return limited;
    const body = (await c.req.json().catch(() => ({}))) as { botToken?: string };
    let token = (body.botToken ?? "").trim();
    if (!token) {
      token = resolveUserBotToken(userId) ?? "";
      if (!token) return c.json({ error: "请先填写 Bot Token" }, 400);
    }
    if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token)) return c.json({ error: "Bot Token 格式不正确" }, 400);
    try {
      const chats = await detectTelegramChatIds(token);
      return c.json({ ok: true, chats });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/me/push/test", async (c) => {
    const userId = currentUserId(c);
    const limited = limitUserAction(c, userId, "test");
    if (limited) return limited;
    const cfg = getUserPushConfig(userId);
    const viaWebhook = cfg.settings.deliverVia === "webhook";
    if (viaWebhook ? !cfg.settings.webhookUrl : !cfg.hasToken || !cfg.chatId)
      return c.json({ error: viaWebhook ? "请先保存 webhook 地址" : "请先保存 Bot Token 与 Chat ID" }, 400);
    try {
      await sendTelegramToUser(userId, "🛰 资源雷达 · 个人推送测试消息\n" + new Date().toLocaleString("zh-CN"));
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get("/api/me/push/preview", (c) => {
    const userId = currentUserId(c);
    return c.json(previewUserPush(userId, Math.min(Math.max(Number(c.req.query("limit") ?? 6), 1), 12)));
  });

  app.post("/api/me/push/flush", async (c) => {
    const userId = currentUserId(c);
    const limited = limitUserAction(c, userId, "flush");
    if (limited) return limited;
    const sent = await flushUserBatches(true, userId);
    return c.json({ ok: true, sent, queued: userPushStats(userId).queued });
  });

  app.get("/api/me/push/log", (c) => {
    const userId = currentUserId(c);
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 30), 1), 100);
    return c.json({ logs: userPushLogs(userId, limit) });
  });

  /* ================================================================== *
   * 站长管理：访问控制 / 邀请码 / 用户 / 公告 / 版本更新
   * 全部要求 isAdmin（ADMIN_TOKEN），OAuth 登录不构成管理权限
   * ================================================================== */

  app.get("/api/admin/overview", async (c) => {
    const info = await getBuildInfo();
    return c.json({
      siteMode,
      build: info,
      access: getAccessControl(),
      onboarding: getOnboarding(),
      users: countUsers(),
      invites: listInviteCodes().codes.length,
      hostUpdateCommand: hostUpdateCommand(),
    });
  });

  app.get("/api/admin/access", (c) => c.json({ access: getAccessControl() }));

  app.patch("/api/admin/access", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return c.json({ error: "无效的请求体" }, 400);
    return c.json({ access: saveAccessControl(body as never) });
  });

  app.get("/api/admin/invites", (c) => c.json(listInviteCodes()));

  app.post("/api/admin/invites", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      count?: number;
      maxUses?: number;
      note?: string;
      expiresDays?: number;
      customCode?: string;
    };
    const created = createInviteCodes({
      count: Number(body.count ?? 1),
      maxUses: Number(body.maxUses ?? 1),
      note: body.note,
      expiresDays: Number(body.expiresDays ?? 0),
      customCode: body.customCode,
    });
    return c.json({ ok: true, created, ...listInviteCodes() });
  });

  app.patch("/api/admin/invites/:id", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { disabled?: boolean };
    if (typeof body.disabled !== "boolean") return c.json({ error: "disabled required" }, 400);
    const ok = toggleInviteCode(Number(c.req.param("id")), body.disabled);
    return c.json({ ok, ...listInviteCodes() });
  });

  app.delete("/api/admin/invites/:id", (c) => {
    const ok = deleteInviteCode(Number(c.req.param("id")));
    return c.json({ ok, ...listInviteCodes() });
  });

  app.get("/api/admin/users", (c) => c.json({ users: listUsers(Number(c.req.query("limit") ?? 200)) }));

  /* 本地账号（账号密码登录）：站点不开放自助注册，账号只能由管理员在这里创建。 */
  app.post("/api/admin/users/local", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { username?: string; password?: string } | null;
    const username = (body?.username ?? "").trim();
    const badName = validateLocalUsername(username);
    if (badName) return c.json({ error: badName }, 400);
    const badPassword = validatePassword(body?.password);
    if (badPassword) return c.json({ error: badPassword }, 400);
    if (usernameTaken(username)) return c.json({ error: "该用户名已被占用（OAuth 账号或本地账号）" }, 409);
    let user;
    try {
      user = createLocalUser(username, await hashPassword(body!.password!));
    } catch (err) {
      // usernameTaken 拦的是全部用户名，这里兜住并发：两个人同时建同名账号时只有一个能成功
      if (isPasswordUsernameConflict(err)) return c.json({ error: PASSWORD_USERNAME_CONFLICT }, 409);
      throw err;
    }
    return c.json({ ok: true, user: { id: user.id, username: user.username } });
  });

  /**
   * 管理员重置密码：带 password 就直接设成它；不带就生成一次性初始密码并**只回这一次**。
   * 重置后该用户的旧密码立即失效（哈希被覆盖），已登录会话不强制下线——登录态与密码是两件事。
   */
  app.post("/api/admin/users/:id/password", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: "用户 ID 无效" }, 400);
    const body = (await c.req.json().catch(() => ({}))) as { password?: string } | null;
    const given = (body?.password ?? "").trim();
    if (given) {
      const bad = validatePassword(given);
      if (bad) return c.json({ error: bad }, 400);
    }
    const generated = given ? "" : randomToken(9).replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
    const password = given || generated;
    try {
      if (!setUserPassword(id, await hashPassword(password))) return c.json({ error: "用户不存在" }, 404);
    } catch (err) {
      // 给 OAuth 账号设密码时，用户名可能已经被另一个「能密码登录」的账号占用
      if (isPasswordUsernameConflict(err)) return c.json({ error: PASSWORD_USERNAME_CONFLICT }, 409);
      throw err;
    }
    return c.json({ ok: true, password: given ? undefined : password });
  });

  app.patch("/api/admin/users/:id", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { disabled?: boolean };
    if (typeof body.disabled !== "boolean") return c.json({ error: "disabled required" }, 400);
    const ok = setUserDisabled(Number(c.req.param("id")), body.disabled);
    return c.json({ ok });
  });

  app.get("/api/admin/onboarding", (c) => c.json({ onboarding: getOnboarding() }));

  app.patch("/api/admin/onboarding", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return c.json({ error: "无效的请求体" }, 400);
    return c.json({ onboarding: saveOnboarding(body as never) });
  });

  /* 登录墙的站点级 Feed Token：读一次拿链接，POST 重置后旧链接立即失效。 */
  app.get("/api/admin/site-feed-token", (c) => {
    const token = getSiteFeedToken();
    const origin = (config.publicBaseUrl || new URL(c.req.url).origin).replace(/\/+$/, "");
    return c.json({
      token,
      source: siteFeedTokenSource(),
      loginRequired: loginWallActive(),
      url: `${origin}/rss.xml?token=${encodeURIComponent(token)}`,
    });
  });

  app.post("/api/admin/site-feed-token", (c) => {
    // 环境变量是站长显式配置的凭据：面板重置不了，也不要假装能重置
    if (siteFeedTokenSource() === "env") {
      return c.json({ error: "SITE_FEED_TOKEN 由环境变量管理，请在部署配置里修改", source: "env" }, 409);
    }
    const token = resetSiteFeedToken();
    const origin = (config.publicBaseUrl || new URL(c.req.url).origin).replace(/\/+$/, "");
    return c.json({ token, source: "settings", loginRequired: loginWallActive(), url: `${origin}/rss.xml?token=${encodeURIComponent(token)}` });
  });

  app.get("/api/admin/update/check", async (c) => {
    try {
      return c.json(await checkForUpdate());
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get("/api/admin/update/status", (c) => c.json({ job: getUpdateJob() }));

  app.post("/api/admin/update/run", async (c) => {
    try {
      return c.json({ job: await runUpdate() });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  /* ================================================================== *
   * 项目自身 RSS 2.0 输出
   *   /rss.xml            公开 Feed（可带筛选参数）
   *   /api/rss            同上，给不方便走根路径的客户端
   *   /rss/u/:token.xml   个人专属 Feed（自动套用个人隐藏与个人屏蔽词）
   * ================================================================== */

  function rssQuery(
    q: Record<string, string | undefined>,
    rules: BlockRule[],
    scope: QueryScope,
    limit: number,
  ): RssItem[] {
    const { where, params } = buildItemsQuery({ ...q, status: q.status ?? "active" }, rules, false, scope);
    const clause = where.length ? "WHERE " + where.join(" AND ") : "";
    // 不选 content：RSS 的 description 只用 summary（见 rss.ts 的 describe），
    // 整篇正文（最多 12KB/条 × 200 条）既进了 ETag 的 SHA-256，也是纯浪费的 IO。
    return all<RssItem>(
      "SELECT id, source_id, title, url, summary, category, kind, score, price, is_free, obtain, codes, " +
        "published_at, first_seen_at, expires_at, image_url, ai FROM items " + clause +
        " ORDER BY COALESCE(published_at, first_seen_at) DESC LIMIT ?",
      ...params,
      limit,
    );
  }

  function codesOf(raw: string): string[] {
    try {
      const arr = JSON.parse(raw || "[]") as unknown;
      return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  }

  function aiKeepOf(raw: string | null): boolean | null {
    if (!raw) return null;
    try {
      const o = JSON.parse(raw) as { keep?: unknown };
      return typeof o.keep === "boolean" ? o.keep : null;
    } catch {
      return null;
    }
  }

  function baseUrl(c: any): string {
    const configured = config.publicBaseUrl;
    if (configured) return configured.replace(/\/+$/, "");
    try {
      return new URL(c.req.url).origin;
    } catch {
      return "";
    }
  }

  function sendFeed(c: any, items: RssItem[], title: string, description: string, selfPath: string, salt: string) {
    const etag = rssEtag(items, salt);
    if (c.req.header("if-none-match") === etag) return c.body(null, 304);
    const xml = buildRssXml(items, {
      title,
      link: baseUrl(c) + "/",
      description,
      selfUrl: baseUrl(c) + selfPath,
      limit: items.length,
    });
    c.header("Content-Type", "application/rss+xml; charset=utf-8");
    c.header("Cache-Control", salt.startsWith("user-") ? "private, no-store" : "public, max-age=300");
    c.header("ETag", etag);
    return c.body(xml);
  }

  const publicFeed = (c: any) => {
    const q = c.req.query();
    // 登录墙开启时站点级 Feed 只认 ?token=；已登录成员照常可读（站内 RSS 弹窗发的是无 token 链接）。
    // 这里的判断和 /api/rss 共用：两个路由是同一个 handler，别只在一处加校验。
    if (!feedTokenAccepted(c, { user: identityOf(c).user })) {
      return c.json({ error: "login_required", loginRequired: true }, 401);
    }
    // token 是凭据，不进 selfUrl（否则订阅回显里会带出站点级 token）
    const { token: _feedToken, ...feedQuery } = q;
    const limit = Math.min(Math.max(Number(feedQuery.limit ?? 50), 1), 100);
    const rules = loadActiveBlockRules();
    // 公开 Feed 一律按**游客**口径取数：公开站隐藏版权敏感分类（guestHiddenClause），
    // 自建站没有游客概念，同一行代码自动退化成原来的行为。ETag/缓存头也按公开内容缓存。
    const items = rssQuery(feedQuery, rules, { userId: null, publicMode: siteMode === "public" }, limit);
    const qs = new URLSearchParams(feedQuery as Record<string, string>).toString();
    return sendFeed(
      c,
      items,
      "资源雷达 · 福利订阅",
      "全网福利、黑五好价、拼车交易、开源项目与新闻资讯的聚合订阅",
      "/rss.xml" + (qs ? "?" + qs : ""),
      "public",
    );
  };
  app.get("/rss.xml", publicFeed);
  app.get("/api/rss", publicFeed);

  /* 外部检索：走第三方搜索源，结果永不落 items。红线见 external/index.ts 头注释。 */
  app.get("/api/external/providers", (c) =>
    c.json({
      providers: listProviderRows().map((r) => ({
        id: r.id,
        label: r.label,
        builtin: r.builtin === 1,
        enabled: r.enabled === 1,
      })),
    }),
  );

  /* 管理用的完整配置列表：不在公开白名单里，需要 ADMIN_TOKEN。 */
  app.get("/api/external/providers/config", (c) =>
    c.json({
      providers: listProviderRows().map((r) => ({
        id: r.id,
        label: r.label,
        builtin: r.builtin === 1,
        enabled: r.enabled === 1,
        config: r.configParsed,
      })),
    }),
  );

  /* 插件商店：目录 + 一键安装 + 连通自检 */
  app.get("/api/external/catalog", (c) => c.json({ entries: catalogWithStatus() }));

  app.post("/api/external/catalog/:id/install", (c) => {
    try {
      return c.json(installCatalogEntry(c.req.param("id")));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/external/providers/:id/test", async (c) => {
    try {
      return c.json(await testProvider(c.req.param("id")));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  /* 源定义分享：导出脱敏后的 JSON，导入支持单源 / {sources:[...]} / 摊平写法。 */
  app.get("/api/external/providers/export", (c) => c.json(exportAllProviders()));

  app.get("/api/external/providers/:id/export", (c) => {
    const item = exportProvider(c.req.param("id"));
    return item ? c.json(item) : c.json({ error: "源不存在" }, 404);
  });

  app.post("/api/external/providers/import", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "请求体必须是 JSON" }, 400);
    }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!text && !url) {
      // 也允许把源定义 / 索引当作请求体直接发过来（脚本和 curl 更好用）
      if (typeof body.id === "string" || Array.isArray(body.sources)) return c.json(importProviders(body));
      return c.json({ error: "缺少 text 或 url，或源定义对象" }, 400);
    }

    let payload: unknown;
    try {
      if (text) {
        payload = JSON.parse(text);
      } else {
        const target = new URL(url);
        if (target.protocol !== "https:" && target.protocol !== "http:") throw new Error("url 必须是 http(s)");
        const res = await fetch(target.toString(), { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) throw new Error(`拉取失败：HTTP ${res.status}`);
        payload = JSON.parse(await res.text());
      }
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    return c.json(importProviders(payload));
  });

  app.put("/api/external/providers/:id", async (c) => {
    const id = c.req.param("id");
    let body: { label?: string; enabled?: boolean; config?: unknown };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: "请求体必须是 JSON" }, 400);
    }
    try {
      saveProvider({
        id,
        label: typeof body.label === "string" ? body.label : undefined,
        enabled: body.enabled !== false,
        config: body.config && typeof body.config === "object" && !Array.isArray(body.config)
          ? (body.config as Record<string, unknown>)
          : {},
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    return c.json({ ok: true });
  });

  app.delete("/api/external/providers/:id", (c) => {
    try {
      return deleteProvider(c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "源不存在" }, 404);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get("/api/external/search", async (c) => {
    const q = (c.req.query("q") ?? "").trim();
    if (!q) return c.json({ error: "缺少关键词" }, 400);
    if (q.length > 100) return c.json({ error: "关键词过长（100 字符以内）" }, 400);
    const id = identityOf(c);
    const ip = (c.req.header("x-forwarded-for") ?? "").split(",")[0]?.trim() || "";
    const key = id.user ? `u${id.user.id}` : ip || "anon";
    const wait = takeExternalQuota(key, id.user ? 20 : 8);
    if (wait) {
      c.header("Retry-After", String(wait));
      return c.json({ error: `外部检索过于频繁，请 ${wait} 秒后重试`, retryAfter: wait }, 429);
    }
    const providerIds = (c.req.query("providers") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const skipCache = c.req.query("refresh") === "1";
    return streamSSE(c, async (sse) => {
      try {
        await searchExternal({ query: q, limit: 80, providerIds, skipCache }, async (ev) => {
          await sse.writeSSE({ data: JSON.stringify(ev) });
        });
      } catch (err) {
        await sse.writeSSE({
          event: "error",
          data: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
        });
      }
    });
  });

  app.get("/rss/u/:file", (c) => {
    const file = c.req.param("file");
    const token = file.replace(/\.xml$/i, "");
    const user = userByRssToken(token);
    if (!user) return c.text("RSS 链接无效或已被重置", 404);
    const q = c.req.query();
    const mode = q.mode === "push" || q.mode === "subs" ? q.mode : "feed";
    const limit = Math.min(Math.max(Number(q.limit ?? 50), 1), 100);
    const cfg = getUserPushConfig(user.id);
    const rules = loadUserBlockRules(user.id, cfg.useGlobalBlocks);
    // 个人 token 是「这个账号」的视角，不是游客：GUEST_HIDDEN_CATEGORIES 只拦未登录访客，
    // 所以这里 userId = 用户 → guestHiddenClause 返回 null，与登录态 /api/items 的可见范围一致
    // （个人稿/推送也可能引用 pan/course 的条目，登录用户看得到）。
    let items = rssQuery(q, rules, { userId: user.id, publicMode: true }, mode === "feed" ? limit : 200);

    if (mode === "push") {
      items = items.filter((it) =>
        passesPushFilters(
          {
            sourceId: it.source_id,
            title: it.title,
            summary: it.summary,
            score: it.score,
            codes: codesOf(it.codes),
            price: it.price,
            isFree: it.is_free === 1,
            aiKeep: aiKeepOf(it.ai),
            kind: it.kind,
            category: it.category,
            obtain: it.obtain,
            publishedAt: it.published_at,
          },
          cfg.settings,
        ),
      );
    } else if (mode === "subs") {
      const subs = loadUserSubscriptions(user.id).map((k) => k.toLowerCase());
      items = items.filter((it) => {
        const hay = (it.title + " " + (it.summary ?? "")).toLowerCase();
        return subs.some((k) => hay.includes(k));
      });
    }

    return sendFeed(
      c,
      items.slice(0, limit),
      "资源雷达 · " + (user.name ?? user.username) + " 的订阅",
      mode === "push" ? "按我的推送规则输出" : mode === "subs" ? "只包含我关注的关键词" : "我的个人订阅（已排除我关掉的条目）",
      "/rss/u/" + token + ".xml" + (mode !== "feed" ? "?mode=" + mode : ""),
      "user-" + user.id + "-" + mode,
    );
  });
}
