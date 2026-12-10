import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { catalogWithStatus, deleteProvider, exportAllProviders, exportProvider, importProviders, installCatalogEntry, listProviderRows, saveProvider, searchExternal, testProvider } from "./external/index.ts";
import {
  all,
  get,
  run,
  tx,
  dbRevision,
  totalChanges,
  excludeWritesFromRevision,
  DEDUP_BUCKET_EXPR,
  type SqlValue,
} from "./db.ts";
import { randomToken } from "./crypto.ts";
import { registerSecurity, registerPublicCache, limitUserAction, adminHostAllowed } from "./security.ts";
import { hashPassword, validateLocalUsername, validatePassword } from "./password.ts";
import { reconcileSourceCategory, getSourceHints, getManualClassification } from "./source-settings.ts";
import { getClassificationSettings, readClassificationAudit, saveClassificationSettings } from "./classification-settings.ts";
import { buildCategoryMultipliers, reorderByPreference, SELFHOST_USER_ID } from "./personalize.ts";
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
  /** 自建模式的点赞信号；公开站该列由 user_item_states 覆盖 */
  liked?: number;
  ai: string | null;
  read_at?: string | null;
  /** 自建模式的行为时间戳（v42）：个性化按「命中哪一档」取对应时间做衰减 */
  starred_at?: string | null;
  liked_at?: string | null;
  ignored_at?: string | null;
  pushed_at?: string | null;
  /** 获取方式：LIST_COLUMNS 选了这一列，日报正文重拼时要用 */
  obtain?: string | null;
  first_seen_at: string;
  last_seen_at: string;
  canonical_id?: number | null;
};

// List payloads never select full snapshots. The drawer fetches content on demand.
// liked 也必须在列表里：自建模式的点赞状态就存在 items 上，没有 applyUserStates 覆盖层，
// 少了这一列前端永远显示「未赞」，从列表点一次也取消不掉。
const LIST_COLUMNS = "id, source_id, external_id, url, url_key, title_key, title, SUBSTR(summary, 1, 1200) AS summary, author, category, image_url, kind, ai_quality, tags, codes, price, is_free, obtain, score, expires_at, published_at, status, starred, liked, ai, read_at, pushed_at, first_seen_at, last_seen_at, canonical_id";
/**
 * `/api/items` 的**列表投影**：和 LIST_COLUMNS 逐列相同，只有摘要截 200 而不是 1200。
 *
 * 生产实测主列表 SELECT 271ms（240 行 × 30 列 × 1200 字符摘要 ≈ 288KB），且摘要只是卡片上
 * 两行预览。导出/日报正文那条路仍用 LIST_COLUMNS —— 它们真的会用到更长的摘要。
 */
const FEED_COLUMNS = LIST_COLUMNS.replace("SUBSTR(summary, 1, 1200)", "SUBSTR(summary, 1, 200)");

/**
 * `/api/items` 的分段计时（`FEED_TIMING=1` 打开，默认关）。
 *
 * 生产现场有两段说不清的开销：「第一击 294ms 通过，常态 #1 346ms、#2 298ms、#3 起 3.7ms」。
 * 光看总耗时只能猜，所以把一次请求切成四段，加起来的差值是「其它」，不硬凑：
 *
 *   sql    取数（reps 物化 / 计数 / 候选 SELECT）
 *   dedupe 聚类折叠（createClusterScope + 代表条目挑选）
 *   map    shape() + matchKeywords + applyUserStates
 *   json   JSON.stringify 本身（240 行 × 30 列，摘要缩到 200 字也未必便宜）
 */
const FEED_TIMING_ENABLED = Number(process.env.FEED_TIMING ?? 0) > 0;

type FeedTiming = {
  start: number;
  sqlMs: number;
  dedupeMs: number;
  mapMs: number;
  revBefore: string;
  changesBefore: number;
  rows: number;
};

function feedTimingStart(): FeedTiming | null {
  if (!FEED_TIMING_ENABLED) return null;
  return {
    start: performance.now(),
    sqlMs: 0,
    dedupeMs: 0,
    mapMs: 0,
    revBefore: dbRevision(),
    changesBefore: totalChanges(),
    rows: 0,
  };
}

/** 序列化 + 打日志。关闭时走原来的 `c.json`，逐字节一致。 */
function feedJson(c: Context, timing: FeedTiming | null, payload: unknown) {
  if (!timing) return c.json(payload as Record<string, unknown>);
  const t0 = performance.now();
  const body = JSON.stringify(payload);
  const t1 = performance.now();
  const total = t1 - timing.start;
  const jsonMs = t1 - t0;
  const other = total - timing.sqlMs - timing.dedupeMs - timing.mapMs - jsonMs;
  // rev_* 用来判断「这次请求自己有没有写库」：写了 → 响应缓存的 revision 变了 → 下一次请求必然不命中
  console.log(
    `[feed] sql_ms=${timing.sqlMs.toFixed(0)} map_ms=${timing.mapMs.toFixed(0)} ` +
      `dedupe_ms=${timing.dedupeMs.toFixed(0)} json_ms=${jsonMs.toFixed(0)} ` +
      `other_ms=${other.toFixed(0)} total_ms=${total.toFixed(0)} rows=${timing.rows} bytes=${Buffer.byteLength(body)} ` +
      `rev_changed=${dbRevision() !== timing.revBefore ? 1 : 0} changes=${totalChanges() - timing.changesBefore}`,
  );
  return c.body(body, 200, { "Content-Type": "application/json; charset=utf-8" });
}

/** 订阅命中的关键词（都转小写比较），用于前端高亮与筛选。 */
function matchKeywords(row: ItemRow, keywords: string[]): string[] {
  if (!keywords.length) return [];
  const text = (row.title + " " + (row.summary ?? "")).toLowerCase();
  return keywords.filter((k) => text.includes(k.toLowerCase()));
}

/**
 * 当前临时表 `radar_list_reps` 里装的是哪一组代表（`dbRevision|分组表达式|过滤条件|参数`）。
 * 同一 revision 内的重复请求直接复用，不必每次重建 1.4-1.7 万行。
 * `dbRevision()` 里带连接代数，所以重开库（临时表随之消失）时签名必然变化。
 */
let repsSignature: string | null = null;
/**
 * 列表外查询的 WHERE。合并视图只写 `id IN (…)` 时最左前缀 `status` 没有等值条件，
 * 部分索引 `idx_items_active_time(status, COALESCE(published_at, first_seen_at) DESC) WHERE deleted_at IS NULL`
 * 就用不上，规划器只能取全表、算表达式、全排序（实测 47ms，计划里带 `USE TEMP B-TREE FOR ORDER BY`）。
 *
 * 代表集本来就是「active + 未软删」的子集，所以补上同样的两个谓词**语义完全等价**，
 * 规划器改成顺着索引扫到 `LIMIT` 就停（实测 0.8ms，无临时 B 树）。
 *
 * 只在「内层确实只装 active + 未软删」时补：`status=all` 与管理员的待复核/已关闭视图里
 * 代表集含非 active 行，那时补上会把它们错杀。
 */
export function feedOuterWhere(where: string[], merge: boolean): string {
  if (!merge) return where.length ? `WHERE ${where.join(" AND ")}` : "";
  const innerIsActiveOnly = where.includes("status = 'active'") && where.includes("items.deleted_at IS NULL");
  return innerIsActiveOnly
    ? "WHERE status = 'active' AND deleted_at IS NULL AND id IN (SELECT id FROM radar_list_reps)"
    : "WHERE id IN (SELECT id FROM radar_list_reps)";
}

/** 测试用：清掉「临时表里装的是哪一组代表」的签名（换库或手工动过 items 之后）。 */
export function resetFeedRepsCacheForTests(): void {
  repsSignature = null;
}


const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

/**
 * 请求方视角：决定 items 上的全局个人状态「属于谁」。
 *
 * isPublic 只看站点形态，userId 是当前登录用户（游客 / 没开登录时是 null）。
 * 之所以要两者而不是只看站点形态：自建站一旦开了登录，items 这几列仍然是站长的，
 * 登录用户自己的状态在 user_item_states —— 判据必须是「状态属于谁」，不是「站点是什么」。
 */
type Viewer = {
  isPublic: boolean;
  userId: number | null;
  /** items 上的全局个人列**不属于**当前访问者，必须清零（见 globalStateHidden）。 */
  hideGlobalState: boolean;
};

/**
 * items 上的全局个人列（starred / liked / read_at / *_at / ignored_at）属于谁。
 *
 * - 公开站：属于站长（管理员写、或从自建站切过来时带的历史数据）——任何人都不该在这里看到；
 * - 有登录用户：属于该用户自己的状态在 user_item_states，items 这几列仍是站长的；
 * - 自建站未登录：默认是**访问者本人**（单用户设定，没有账号体系）；
 * - **自建站开了登录但访问者未登录**：访问者是外人，不是站长——清零（审查 R3-P2-1）。
 *   以前只判「有没有 user」，于是开了登录的自建站上匿名访客能看到站长什么时候收藏/点赞/读过
 *   哪些条目，并拿到按站长口味重排的列表。
 * - 例外只给**通过管理凭据认证**的站长（adminVerified）——复验第 6 条：`isAdmin` 里有一支是
 *   「无密码开发模式的隐式管理员」（selfhost 没配 ADMIN_TOKEN 时向后兼容旧部署），
 *   它不证明请求方就是站长本人。开了登录之后隐式管理员同样算外人，否则
 *   `development + ADMIN_TOKEN 为空 + loginEnabled=true` 的部署会让任何匿名访客读写站长状态。
 */
function globalStateHidden(id: ReturnType<typeof identityOf>): boolean {
  if (id.siteMode === "public") return true;
  if (id.user) return true;
  if (!id.access.loginEnabled) return false;
  return !id.adminVerified;
}

/** 从中间件已解析的身份取 viewer（identityOf 读 context 缓存，不重复解析）。 */
function viewerOf(c: Parameters<typeof identityOf>[0]): Viewer {
  const id = identityOf(c);
  return { isPublic: id.siteMode === "public", userId: id.user?.id ?? null, hideGlobalState: globalStateHidden(id) };
}

/**
 * 请求体解析：只接受 JSON 对象，其余（解析失败 / 字面量 null / 数组 / 字符串）一律归一成 {}。
 *
 * `c.req.json().catch(() => ({}))` 只兜「解析失败」，兜不住 `JSON.parse("null")`——
 * 它**解析成功**并返回 null，紧接着 `body.status` 就是 TypeError → 500（审查 R2-P2-2）。
 * 写成 `body.ids.filter` 的地方同理：ids 不是数组时不该 500，该按「必填字段缺失」400。
 */
async function jsonObject<T extends object = Record<string, unknown>>(c: Context): Promise<T> {
  try {
    const value = (await c.req.json()) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return {} as T;
    return value as T;
  } catch {
    return {} as T;
  }
}

/**
 * items 上的全局个人状态位。
 *
 * 判据只有一个：**这一行是不是当前访问者本人的状态**（viewer.hideGlobalState，见 globalStateHidden）。
 *   自建站未登录（且没开登录）→ 是本人，直接映射（含 4 个行为时间戳）；
 *   公开站 / 有登录用户 / 自建站开了登录的匿名访客 → 不是本人，全部清零。
 *   applyUserStates 只覆盖布尔量，时间戳必须在这里连根清零，否则就是
 *   「布尔修好了、站长什么时候看过/赞过这条还是漏出去」（审查 P1-1）。
 * 两个分支必须返回同一组键：早退分支少返回一个键，shape() 的 ...row 就会把它原样透传出去。
 */
function itemStateFlags(row: ItemRow, viewer: Viewer) {
  if (viewer.hideGlobalState) {
    return { starred: false, liked: false, read: false, starred_at: null, liked_at: null, ignored_at: null, read_at: null };
  }
  return {
    starred: row.starred === 1,
    liked: row.liked === 1,
    read: Boolean(row.read_at),
    starred_at: row.starred_at ?? null,
    liked_at: row.liked_at ?? null,
    ignored_at: row.ignored_at ?? null,
    read_at: row.read_at ?? null,
  };
}

/** 个人状态写入口的请求体：/api/items/:id、/api/self/items/:id、/api/me/items/:id 共用同一口径。 */
type ItemStateBody = { starred?: boolean; liked?: boolean; status?: string; read?: boolean };

/**
 * /api/self/* 的写集合：**只有纯个人列**。
 *
 * status 不是个人列：它同时是站点内容列（expired 到期下线、review 待复核、ignored 对访客隐藏），
 * 而且 retention 对 status='ignored' 走 ignoredDays（默认 14 天）物理删除。
 * 把它放进「匿名也能写」的通道 = 匿名者能把任意条目提前 46~166 天删掉（审查 R2-P0-1 实测）。
 * 所以它不是「可直接执行的列」：/api/self 的 status 走 writePersonalVisibility 的受限转移，
 * 个人列写入前也必须先剔除 status（pickPersonalColumns），否则共用片段会绕过受限校验。
 */
const SELF_WRITABLE_KEYS = ["starred", "liked", "read"] as const;

/** 请求体里出现了 status（哪怕值非法）——用于给 /api/self 一个能看懂的 400，而不是静默丢弃。 */
function hasStatusField(body: ItemStateBody): boolean {
  return (body as Record<string, unknown>).status !== undefined;
}

/**
 * 只保留**纯个人列**（starred / liked / read）的请求体副本。
 *
 * /api/self/* 的个人列写入必须走这个函数，不能把原始 body 直接交给 writeItemsState：
 * writeItemsState 与 /api/items（管理写入口）共用 itemsStateAssignments，那份片段**含 status 分支**。
 * 先写个人列时若把 status 一并带进去，就会在 writePersonalVisibility 校验之前
 * 把 expired / review 先改成 active / ignored —— 「当前状态必须是 active/ignored」这条
 * 转移限制会被自己的前置写入绕开（审查 R3-P0-1；实测 {status:"active", read:false}
 * 能在 production 无 ADMIN_TOKEN 的自建站上复活 expired 条目）。
 * 白名单是「按允许的键挑」而不是「按禁止的键删」：将来 itemsStateAssignments 再加列时，
 * 默认不会漏进个人通道。
 */
function pickPersonalColumns(body: ItemStateBody): ItemStateBody {
  const picked: ItemStateBody = {};
  for (const key of SELF_WRITABLE_KEYS) {
    if (typeof body[key] === "boolean") picked[key] = body[key];
  }
  return picked;
}

/**
 * 「不想看 / 恢复到列表」在自建站个人通道上的**受限**写法（审查 R2-P0-1 的收口）。
 *
 * 为什么不能直接复用 itemsStateAssignments 的 status 分支：
 * 那条分支能写任意「active / ignored / expired」，而这条通道对匿名者开放（未设密码的自建站）——
 * 匿名者就能把 expired 复活、把 review 放出来、把整站标成 ignored 让 retention 按 14 天物理删除。
 *
 * 这里只允许一种状态转移：`active <-> ignored`，且**只对当前状态本来就是 active 或 ignored 的条目生效**。
 *   - expired（到期下线）与 review（待复核）一律拒绝：那是站点内容状态，不是用户的「不想看」；
 *   - 转移方向也被限定，不能借 ignored 当跳板把 expired 变成 active。
 * 恢复方向还多一条限制（审查必改第 7 条）：**AI 判噪关闭的条目不能从个人通道恢复**。
 * 判据只认显式溯源（ignored_by='ai'）——**绝不用 ai_keep 反推关闭者**（复验第 1 条）：
 * 老库历史行的 ignored_by 是 NULL，按约定「来源不明 = 人工」必须可恢复；用 ai_keep=0 反推
 * 会把「AI 曾判噪、但用户自己关掉」的老记录也挡在外面。
 *
 * 返回值是拒绝原因（以前是布尔 + 一句笼统的 400 文案）：调用方据此区分
 * 「当前状态是 expired/review」与「这是 AI 关闭项」，给出可读提示。
 */
type PersonalVisibilityResult = "ok" | "not-allowed-status" | "ai-closed";

function writePersonalVisibility(
  itemId: number,
  next: "active" | "ignored",
  now = new Date().toISOString(),
): PersonalVisibilityResult {
  const row = get<{ status: string; ignored_by: string | null }>(
    "SELECT status, ignored_by FROM items WHERE id = ?",
    itemId,
  );
  if (!row) return "not-allowed-status";
  if (row.status !== "active" && row.status !== "ignored") return "not-allowed-status";
  // 恢复方向：只有能证明是 AI 关的才拒绝；来源不明（老库 NULL）就是人工关闭，必须能恢复。
  if (next === "active" && row.ignored_by === "ai") return "ai-closed";
  if (next === "active") {
    // 恢复要一并清软删标记：retention 软删过的条目只改 status 仍然不在任何列表里（R3-P1-1）。
    // ignored_by 也清空 —— 来源只在关闭态有意义。
    run("UPDATE items SET status = 'active', ignored_at = NULL, ignored_by = NULL, deleted_at = NULL WHERE id = ?", itemId);
    return "ok";
  }
  // 关闭方向：只有 active → ignored 这一跳才算「用户亲手关的」（复验第 7 条）。
  // 对已经 ignored 的条目再关一次（重试 / 双击）**不能改写原归因**，否则「AI 关闭项不能个人恢复」
  // 可以用一次重复关闭绕过去（AI 的 'ai' 被改成 'user'，随后 restore 就放行）。
  // COALESCE(?, ignored_by) 正是「只有本次是新的关闭才落 'user'」。
  run(
    "UPDATE items SET status = 'ignored', ignored_at = ?, ignored_by = COALESCE(?, ignored_by) WHERE id = ?",
    now,
    row.status === "ignored" ? null : "user",
    itemId,
  );
  return "ok";
}

/**
 * 拼「items 全局个人状态」的 UPDATE 片段 —— 自建站未登录时的唯一实现。
 *
 * PATCH /api/items/:id（管理写入口）与 PATCH /api/self/items/:id（个人状态写入口）
 * 必须共用这一份：复制两份后只要一边多写一列，两条路径的状态就会永久分叉。
 * 这里只许出现个人状态列。title / url / category / score / ai 这些条目内容**绝不能**进来。
 * status 只认 active / ignored / expired（「待复核」之类的编辑动作是管理动作，只走管理接口）；
 * ignored 同时落 ignored_at，个性化负反馈按这个时间做衰减；
 * 恢复 active 时把 ignored_at 清成 NULL —— 不清的话，「关闭 → 恢复 → AI 复核再置 ignored」
 * 会继承用户上一次关闭的时间戳，个性化把 AI 判定当成用户负反馈（审查 R2-P1-3 / F2 P1-E）。
 */
function itemsStateAssignments(body: ItemStateBody, now: string): { sets: string[]; params: SqlValue[] } {
  const sets: string[] = [];
  const params: SqlValue[] = [];
  if (typeof body.starred === "boolean") {
    sets.push("starred = ?", "starred_at = ?");
    params.push(body.starred ? 1 : 0, body.starred ? now : null);
  }
  // 点赞：自建模式的个人信号落在 items 全局列，与公开站的 user_item_states.liked 对应。
  // 时间戳一起写：个性化按行为发生时间做 30 天半衰期衰减，不能拿条目入库时间顶替。
  if (typeof body.liked === "boolean") {
    sets.push("liked = ?", "liked_at = ?");
    params.push(body.liked ? 1 : 0, body.liked ? now : null);
  }
  if (body.status && ["active", "ignored", "expired"].includes(body.status)) {
    sets.push("status = ?");
    params.push(body.status);
    if (body.status === "ignored") {
      // 幂等关闭（终轮复验）：只有 **active → ignored** 这一跳才写「人工关闭」的行为时间与来源。
      // 对已经 ignored 的条目再关一次（重复点击 / 批量重放 / 管理员接管后重试）必须原样保留：
      // 以前无条件写 'user'，把 AI 判噪的 'ai' 洗成人工来源 → 清理预演从「硬删」变成「软删」→
      // 公开站的「清理全局个人状态」随即把它恢复成 active 上线，AI 判定要丢的内容反而被放出来。
      // SQLite 的 SET 表达式读到的是**更新前**的旧行，所以 CASE 判的就是原状态。
      sets.push("ignored_at = CASE WHEN status = 'ignored' THEN ignored_at ELSE ? END");
      params.push(now);
      sets.push("ignored_by = CASE WHEN status = 'ignored' THEN ignored_by ELSE 'user' END");
    } else {
      // 恢复 / 下线：清行为时间与来源（溯源只在关闭态有意义）。
      // 恢复必须一并清软删标记：retention 把「用户关闭」的条目软删（deleted_at 非空）后，
      // 只改 status 而不清它，条目仍然不在任何列表里（审查 R3-P1-1）。
      sets.push("ignored_at = ?", "ignored_by = ?");
      params.push(null, null);
      if (body.status === "active") sets.push("deleted_at = NULL");
    }
  }
  if (typeof body.read === "boolean") {
    sets.push("read_at = ?");
    params.push(body.read ? now : null);
  }
  return { sets, params };
}

/** 把个人状态写进 items 全局列；返回 false 表示请求体没有任何可写字段（调用方回 400）。 */
function writeItemsState(itemId: number, body: ItemStateBody, now = new Date().toISOString()): boolean {
  const { sets, params } = itemsStateAssignments(body, now);
  if (!sets.length) return false;
  run(`UPDATE items SET ${sets.join(", ")} WHERE id = ?`, ...params, itemId);
  return true;
}

/**
 * 批量动作 → items 全局个人状态的 UPDATE 片段；返回 null 表示不支持的动作。
 *
 * /api/items/batch（管理写入口）与 /api/self/items/batch（个人状态写入口）共用这一份。
 * restore 要重判屏蔽命中（条目在过期期间可能新增命中规则），所以单独标出来交给调用方做，
 * 这里不直接引 registerApi 内部的 resyncBlockedForItem。
 */
function itemsBatchAssignments(action: string, now: string): { sets: string[]; params: SqlValue[]; resync: boolean } | null {
  switch (action) {
    case "read":
      return { sets: ["read_at = ?"], params: [now], resync: false };
    case "unread":
      return { sets: ["read_at = NULL"], params: [], resync: false };
    case "ignore":
      // ignored_at 是「关闭」这一行为的发生时间，个性化负反馈按它做衰减；
      // ignored_by='user' 是关闭来源（审查必改第 1 条）：保留策略只对 'ai' 硬删。
      // 幂等关闭（终轮复验）：对已经是 ignored 的行必须原样保留这两列 —— 单条入口
      // （itemsStateAssignments）用同一套 CASE，两条通道的语义不能分叉：
      // 覆盖成 'user' 会让 AI 判噪的条目从「硬删」掉进「软删」，随后被 purge-global-state 恢复上线。
      return {
        sets: [
          "status = 'ignored'",
          "ignored_at = CASE WHEN status = 'ignored' THEN ignored_at ELSE ? END",
          "ignored_by = CASE WHEN status = 'ignored' THEN ignored_by ELSE 'user' END",
        ],
        params: [now],
        resync: false,
      };
    case "restore":
      // 恢复必须连带清掉 ignored_at：只写 status='active' 会把「用户关闭」的时间戳留在行上，
      // 之后 AI 复核把同一条改回 ignored（不写 ignored_at）就被个性化误判成用户负反馈，
      // 关闭方向整体反转（审查 R2-P1-3 证据、F2 的 P1-E）。
      // deleted_at 同理：retention 软删过的条目不清它，恢复等于没恢复（审查 R3-P1-1）。
      // ignored_by 一起清：来源只在「关闭」态有意义，恢复后残留会让下一次 AI 关闭继承旧来源。
      return { sets: ["status = 'active'", "ignored_at = NULL", "ignored_by = NULL", "deleted_at = NULL"], params: [], resync: true };
    case "like":
      return { sets: ["liked = 1", "liked_at = ?"], params: [now], resync: false };
    case "unlike":
      return { sets: ["liked = 0", "liked_at = NULL"], params: [], resync: false };
    default:
      return null;
  }
}

/** 批量写 items 全局个人状态；返回 false 表示动作不支持。`resync` 用于 restore 后重判屏蔽命中。 */
function writeItemsStateBatch(
  ids: number[],
  action: string,
  resync: (itemId: number) => void,
  now = new Date().toISOString(),
): boolean {
  const plan = itemsBatchAssignments(action, now);
  if (!plan) return false;
  run(
    `UPDATE items SET ${plan.sets.join(", ")} WHERE id IN (${ids.map(() => "?").join(",")})`,
    ...plan.params,
    ...ids,
  );
  if (plan.resync) for (const itemId of ids) resync(itemId);
  return true;
}

function shape(row: ItemRow, keywords: string[] = [], blockedBy: string | null = null, viewer: Viewer) {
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
    ...itemStateFlags(row, viewer),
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

/**
 * 聚类候选池的 WHERE 片段（唯一入口，测试直接钉它）。
 *
 * 为什么不是 `kind IS ?` / `category IS ?`：
 * SQLite **无法**用索引处理「`列 IS 绑定参数`」这种形态（参数可能为 NULL，规划期定不下来），
 * 于是每次取一组候选池都要从 `idx_items_status_time` 顺着时间轴把**全部** active 条目扫一遍、
 * 逐行判 kind/category —— 单组实测 63ms（本机 2 万行）。一次列表请求要取几十组，
 * 130 组全量冷建实测 514ms；而 200k 行时它只会更长。
 *
 * 拆成「值是 NULL 就用 `IS NULL`，否则用 `=`」之后，规划器能吃到
 * `idx_items_active_group_time(status, kind, category, 时间)`，130 组全量冷建 8ms（64x）。
 * 语义完全等价：`x IS ?` 在 ? 为 NULL 时等于 `x IS NULL`，非 NULL 时等于 `x = ?`。
 */
/**
 * 聚类的分组列：v49 起是物化列 `dedup_bucket`（虚拟生成列 + 索引），老库退回原表达式。
 *
 * 为什么要物化：`PARTITION BY title_key, <CASE WHEN … julianday(…) …> END>` 里带表达式，
 * 索引完全用不上，规划器只能全表扫 + 全量排序。生产实测那条窗口 1604ms / 1354ms。
 * 物化之后 `(status, title_key, dedup_bucket, score DESC, id)` 这个索引能同时喂饱
 * 「分区」和「组内排序」，窗口顺着索引流式跑完，不需要临时 B-Tree。
 */
let dedupBucketReady: boolean | null = null;
function dedupBucketSql(): string {
  if (dedupBucketReady === null) {
    dedupBucketReady = Boolean(
      get<{ one: number }>("SELECT 1 AS one FROM pragma_table_xinfo('items') WHERE name = 'dedup_bucket'"),
    );
  }
  return dedupBucketReady ? "dedup_bucket" : DEDUP_BUCKET_EXPR;
}
export function clusterPoolPredicate(
  kind: string | null | undefined,
  category: string | null | undefined,
): { where: string; params: string[] } {
  const kindNull = kind === null || kind === undefined;
  const categoryNull = category === null || category === undefined;
  return {
    where: `status = 'active' AND deleted_at IS NULL AND ${kindNull ? "kind IS NULL" : "kind = ?"} AND ${categoryNull ? "category IS NULL" : "category = ?"}`,
    params: [...(kindNull ? [] : [kind as string]), ...(categoryNull ? [] : [category as string])],
  };
}

/** 候选池专用索引（v48 建的）：`(status, kind, category, COALESCE(时间) DESC) WHERE deleted_at IS NULL`。 */
export const CLUSTER_POOL_INDEX = "idx_items_active_group_time";

/**
 * 候选池查询的索引提示。
 *
 * 为什么不靠规划器自己选：谓词改对之后，本地（没有任何 `sqlite_stat1`）规划器确实会选
 * `idx_items_active_group_time`，但**真实库上不会** —— 线上实测 `EXPLAIN QUERY PLAN` 对
 * `kind = ?` 与 `kind IS ?` 都给出 `SEARCH TABLE items USING INDEX idx_items_kind (kind=?)`。
 * `idx_items_kind` 只有一列，`kind='deal'` 有 3284 行：等于每组池子都要回表把这 3284 行
 * 按 category / status / 时间逐行过滤再排序，单池 30ms 量级、108 池 3.6 秒 —— 和改之前一个量级。
 *
 * 规划器选哪个索引取决于它对「顺着时间轴扫多久能凑够 150 条」的估计，而那个估计随分布漂移；
 * 这条查询的形状（四个前缀等值 + 表达式排序 + LIMIT）和这个索引是严丝合缝的，没有别的合理解。
 * 所以这里用 `INDEXED BY` 钉死，让修复不依赖统计信息碰运气。`ANALYZE` 仍然在迁移收尾跑一次
 * （见 db.ts 的 refreshPlannerStats），只是别让正确性压在它身上。
 *
 * 索引不存在时（老库还没跑到 v48、或测试里只建了表）退回不带提示的 SQL：
 * `INDEXED BY` 在索引缺失时是**硬报错**，不能无条件加。
 */
let poolIndexPresent: boolean | null = null;
function poolIndexHint(): string {
  if (poolIndexPresent === null) {
    poolIndexPresent = Boolean(
      get<{ one: number }>("SELECT 1 AS one FROM sqlite_master WHERE type = 'index' AND name = ?", CLUSTER_POOL_INDEX),
    );
  }
  return poolIndexPresent ? `INDEXED BY ${CLUSTER_POOL_INDEX}` : "";
}

/** 测试用：清掉索引存在性缓存（重建库之后重新探测）。 */
/** 测试用：清空聚类索引缓存（warmClusterCache 的「已建过就不建」需要）。 */
export function resetClusterIndexCacheForTests(): void {
  clusterIndexCache.clear();
}

export function resetClusterPoolIndexCache(): void {
  poolIndexPresent = null;
}

/**
 * 候选池的 SQL 与参数：`loadClusterPool` 与测试共用同一份，避免测试钉的 SQL 和生产跑的不是一条。
 * `hint` 传 `INDEXED BY …` 或空串（空串 = 让规划器自己选）。
 */
export function clusterPoolQuery(
  kind: string | null | undefined,
  category: string | null | undefined,
  since: string,
  hint: string,
): { sql: string; params: SqlValue[] } {
  // game 类不设时间下限：喜加一活动寿命长，旧帖仍是同一福利。
  const bounded = category !== "game";
  const pred = clusterPoolPredicate(kind, category);
  return {
    sql: `SELECT id, title, title_key, url_key, canonical_id, category, kind, published_at, first_seen_at
       FROM items ${hint}
      WHERE ${pred.where}
        ${bounded ? "AND COALESCE(published_at, first_seen_at) >= ?" : ""}
      ORDER BY COALESCE(published_at, first_seen_at) DESC LIMIT ?`,
    params: [...pred.params, ...(bounded ? [since] : []), CLUSTER_POOL_LIMIT],
  };
}

function loadClusterPool(
  kind: string | null | undefined,
  category: string | null | undefined,
  since: string,
): ClusterPoolRow[] {
  const hint = poolIndexHint();
  const query = clusterPoolQuery(kind, category, since, hint);
  try {
    return all<ClusterPoolRow>(query.sql, ...query.params);
  } catch (err) {
    // 钉死索引是「性能偏好」，不能变成「单点故障」：这条 SQLite 用不了这个索引（老版本、
    // 索引被手工删掉、或者部分索引 + 表达式组合不被支持）时，退回让规划器自己选，并留一条 error。
    if (!hint) throw err;
    console.error(
      `[cluster] 候选池索引提示 ${CLUSTER_POOL_INDEX} 无法使用，已退回默认计划（会变慢，但不影响正确性）：` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    poolIndexPresent = false;
    const fallback = clusterPoolQuery(kind, category, since, "");
    return all<ClusterPoolRow>(fallback.sql, ...fallback.params);
  }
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
 *
 * 2026-12 起 TTL 到期不再全量重建：见下面的 clusterFingerprints —— 只重算指纹变了的组合。
 */
const CLUSTER_CACHE_TTL_MS = Number(process.env.CLUSTER_CACHE_TTL_MS ?? 5 * 60_000);
type ClusterCacheEntry = { index: ClusterIndex; builtAt: number; fingerprint: string };
const clusterIndexCache = new Map<string, ClusterCacheEntry>();

/** 重建次数与「这一轮重建了哪些组合」：给测试断言「只有变化的那个组合失效」用。 */
let clusterBuildCount = 0;
let lastScopeRebuilt: string[] = [];
export function clusterBuildStats(): { builds: number; lastRebuilt: string[] } {
  return { builds: clusterBuildCount, lastRebuilt: [...lastScopeRebuilt] };
}

/**
 * 全部 `(kind, category)` 组合的指纹：一条 `GROUP BY` 拿完，用来判断「这个池子要不要重算」。
 *
 * 为什么需要：TTL 到期时原来把 107 个组合**全部**重算一遍（本机 350ms、2 核 VPS 约 600ms），
 * 但两次重建之间通常只有一两个组合真的变了（采集 3 小时一轮、AI 审核分批）。
 *
 * 指纹要能捕捉到「新增 / 删除 / 改分数 / 改标题 / 重新分配到别的聚类」：
 *   n        条目数        → 新增、关闭、软删
 *   maxId    最大 id        → 新增（n 相同也可能换了一批）
 *   maxSeen  最近一次见到   → 重采/改标题（采集会推进 last_seen_at）
 *   scoreSum 分数总和       → 改分数（只改分数不动其它列）
 *   canonSum 聚类归属总和   → AI 审核写入 canonical_id
 * 任一列变了就重算这个组合 —— 方向是「宁可多算一个组合，也不能返回旧结果」。
 */
export function clusterFingerprints(): Map<string, string> {
  const rows = all<{
    k: string | null;
    c: string | null;
    n: number;
    maxId: number | null;
    maxSeen: string | null;
    scoreSum: number | null;
    canonSum: number | null;
  }>(
    `SELECT kind AS k, category AS c, COUNT(*) AS n, MAX(id) AS maxId, MAX(last_seen_at) AS maxSeen,
            COALESCE(SUM(score), 0) AS scoreSum, COALESCE(SUM(COALESCE(canonical_id, 0)), 0) AS canonSum
       FROM items WHERE status = 'active' AND deleted_at IS NULL
      GROUP BY kind, category`,
  );
  const map = new Map<string, string>();
  for (const r of rows) {
    map.set(
      `${r.k ?? ""}::${r.c ?? ""}`,
      `${r.n}:${r.maxId ?? 0}:${r.maxSeen ?? ""}:${r.scoreSum ?? 0}:${r.canonSum ?? 0}`,
    );
  }
  return map;
}
/**
 * 预热聚类缓存：把库里所有 (kind, category) 组合的索引先建好，**在 listen 之前跑完**（见 index.ts）。
 *
 * 以前是 `setTimeout(..., 2000)` 的纯后台任务，结果是容器起来后的第一个请求自己触发全量构建
 * （生产实测 1.13s），日志里也看不出预热到底跑没跑。现在改成阻塞式 + 明确日志：
 * 「启动慢 300ms」远好过「第一击慢 1.1s」，容器 healthcheck 有宽限期，等得起。
 *
 * 返回这次真正建了几个组合、用了多久，给启动日志用。
 */
export async function warmClusterCache(
  log: (msg: string) => void = console.log,
): Promise<{ combos: number; built: number; reused: number; ms: number }> {
  const started = Date.now();
  const combos = all<{ kind: string | null; category: string | null }>(
    "SELECT DISTINCT kind, category FROM items WHERE status = 'active' AND deleted_at IS NULL",
  );
  const now = Date.now();
  const fingerprints = clusterFingerprints();
  let built = 0;
  let reused = 0;
  for (const { kind, category } of combos) {
    const key = `${kind ?? ""}::${category ?? ""}`;
    const entry = clusterIndexCache.get(key);
    if (entry && now - entry.builtAt < CLUSTER_CACHE_TTL_MS) {
      reused += 1;
      continue;
    }
    const fingerprint = fingerprints.get(key) ?? "0:0::0:0";
    // 和请求路径同一套规则：指纹没变就只续期，不重算
    if (entry && entry.fingerprint === fingerprint) {
      entry.builtAt = Date.now();
      reused += 1;
      continue;
    }
    try {
      clusterIndexCache.set(key, {
        index: buildClusterIndex(loadClusterPool(kind, category, clusterSince())),
        builtAt: Date.now(),
        fingerprint,
      });
      built += 1;
    } catch { /* 单个分组失败不影响其它 */ }
    // 启动期这里不 sleep：现在是在 listen 之前同步跑完，没有「饿死用户请求」的问题
  }
  const ms = Date.now() - started;
  log(`[warm] cluster cache ${combos.length} combos, built ${built}, reused ${reused}, ${ms}ms`);
  return { combos: combos.length, built, reused, ms };
}

/**
 * 一次请求内复用的分组聚类入口：同一请求里同一个分组只算一次。
 *
 * TTL 到期不再「全量重建」：先用一条 `GROUP BY` 拿到全部组合的指纹，**只有指纹变了的组合才重算**，
 * 没变就直接续期复用。采集是 3 小时一轮、AI 审核分批，两次 TTL 之间通常只有一两个组合真的变了。
 */
function createClusterScope(): (kind: string | null | undefined, category: string | null | undefined) => ClusterIndex {
  const now = Date.now();
  const local = new Map<string, ClusterIndex>();
  // 指纹查询本身要扫一遍 items：只有真的遇到过期条目时才去取，全命中的请求是零成本
  let fingerprints: Map<string, string> | null = null;
  const fingerprintOf = (key: string): string => {
    if (!fingerprints) fingerprints = clusterFingerprints();
    return fingerprints.get(key) ?? "0:0::0:0";
  };
  lastScopeRebuilt = [];
  return (kind, category) => {
    const key = `${kind ?? ""}::${category ?? ""}`;
    const cached = local.get(key);
    if (cached) return cached;
    const entry = clusterIndexCache.get(key);
    let index: ClusterIndex;
    if (entry && now - entry.builtAt < CLUSTER_CACHE_TTL_MS) {
      index = entry.index;
    } else {
      const fingerprint = fingerprintOf(key);
      if (entry && entry.fingerprint === fingerprint) {
        // 内容没变：只续期，不重算（这就是「TTL 到期 = 检查指纹」）
        entry.builtAt = now;
        index = entry.index;
      } else {
        index = buildClusterIndex(loadClusterPool(kind, category, clusterSince()));
        clusterIndexCache.set(key, { index, builtAt: now, fingerprint });
        clusterBuildCount += 1;
        lastScopeRebuilt.push(key);
      }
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
type QueryScope = {
  userId: number | null;
  publicMode: boolean;
  /** 管理员可在公开站查看 review/ignored 等非 active 状态 */
  adminView?: boolean;
  /**
   * items 全局个人状态**不属于**当前访问者（见 globalStateHidden）。
   * 省略时按 publicMode 推断：公开站任何人的个人状态都在自己身上，自建站默认就是站长本人。
   */
  hideGlobalState?: boolean;
};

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

/**
 * 「当前访问者能看到哪些条目」的唯一定义（审查必改第 4、5 条）。
 *
 * 列表 / 详情已经各自判过一遍可见性，但日报归档与统计又各写了一遍，于是出现了三处漂移：
 * 游客的日报归档直接给出未过滤的条目 ID、冻结的 `text` 里能读到已软删条目的标题与链接、
 * 统计把 ignored/expired/隐藏分类一并算进去（游客 last24h 比列表里看到的多两条）。
 * 凡是「聚合 / 归档 / 二次拼接」的地方都必须走这里，不要再手写一段 WHERE。
 *
 * 口径（与 buildItemsQuery 的默认视图逐条对齐，复验第 4、5 条）：
 *   - `deleted_at IS NULL`：软删的条目对任何人都不可见（管理员也只走 /api/retention/* 专用入口）；
 *   - **站长本人之外的人只能看到 `status='active'`**：ignored / expired / review 是站点内部状态。
 *     「站长本人」= hideGlobalState 为假（自建站未开登录，或用管理凭据认证过的站长）；
 *     公开站的普通成员、开了登录的自建站上任何人（含匿名与隐式管理员）都不是。
 *     这条以前只判 publicMode，于是开了登录的自建站上游客 / 成员的 last24h 与已读扣减
 *     都把 expired / ignored 算了进去（复验第 5 条实测 4 vs 2、unread 少算）。
 *   - 有登录用户时，排除他自己关掉的条目（user_item_states.hidden = 1），与列表的 q.status 判据一致；
 *   - 隐藏分类走 guestHiddenClause（唯一入口，不在各处复制）；
 *   - **已启用的屏蔽规则一并下推**（复验第 4 条：列表排除了，归档还在返回它的 ID）——
 *     与 buildItemsQuery 共用 blockRuleWhere，keyword 走 NOT LIKE、regex 走 blocked_items。
 *
 * 站长本人保留全状态视图：运维面板的「已过期 / AI 拒绝」计数才有意义。
 */
function visibleItemsWhere(scope: QueryScope, rules: BlockRule[] = []): { where: string[]; params: SqlValue[] } {
  const where: string[] = ["items.deleted_at IS NULL"];
  const params: SqlValue[] = [];
  const hideGlobalState = scopeHideGlobalState(scope);
  const ownerView = !hideGlobalState && scope.userId === null;
  if (!ownerView && !scope.adminView) where.push("items.status = 'active'");
  if (scope.userId !== null) {
    where.push(
      "NOT EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.user_id = ? AND uis.item_id = items.id AND uis.hidden = 1)",
    );
    params.push(scope.userId);
  }
  const guestHidden = guestHiddenClause(scope, "items.");
  if (guestHidden) {
    where.push(guestHidden.clause);
    params.push(...guestHidden.params);
  }
  const blocked = blockRuleWhere(rules, "items.");
  where.push(...blocked.where);
  params.push(...blocked.params);
  return { where, params };
}

/** digests.item_ids 存的是 JSON 数组字符串；解析失败按空数组，别让一条坏数据把整个归档打成 500。 */
function digestItemIds(raw: string): number[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((n): n is number => Number.isInteger(n)) : [];
  } catch {
    return [];
  }
}

/**
 * 「关注词」属于谁（审查必改第 4 条 / 复验第 4 条）。
 *
 * 判据只有一个：**那批词是不是当前访问者自己的**。
 *   - 有登录用户 → 他自己的个人关注词（user_subscriptions）；
 *   - 没有登录用户、且 items 全局状态不属于他（hideGlobalState）→ 一条都没有：
 *     公开站游客、以及**开了登录的自建站上任何人**（复验第 4 条：匿名和会员都收到了站长的关注词）；
 *   - 没有登录用户、全局状态就是他的（自建站未开登录的匿名访问者，或持凭据认证的站长）→ 全局关注词。
 * 列表 / 详情 / 日报必须共用这一份，否则同一份 items 在三个入口上的 matched 会不一样。
 */
function subKeywordsFor(scope: { userId: number | null; hideGlobalState: boolean }): string[] {
  if (scope.userId !== null) return loadUserSubscriptions(scope.userId);
  if (scope.hideGlobalState) return [];
  return all<{ keyword: string }>("SELECT keyword FROM subscriptions ORDER BY keyword").map((r) => r.keyword);
}

/** 从 QueryScope 推 hideGlobalState（省略时与 publicMode 同义，见类型注释）。 */
function scopeHideGlobalState(scope: QueryScope): boolean {
  return scope.hideGlobalState ?? scope.publicMode;
}

/**
 * 屏蔽规则 → WHERE 片段（keyword 走 SQL NOT LIKE，regex 走已持久化的 blocked_items）。
 *
 * 抽出来是因为「默认列表」与「聚合 / 归档的可见集合」必须**用同一份屏蔽口径**（复验第 4、5 条）：
 * 以前只有 buildItemsQuery 里下推这些规则，日报归档与统计各写一段 WHERE，于是
 * 「列表里已经被屏蔽词挡掉的条目」在归档 ID、归档正文、last24h 里照样存在。
 *
 * `prefix` 只在查询里用了别名/需要消歧时传（列表不用，保持 14 条出厂频道的 SQL 逐字节不变）。
 */
export function blockRuleWhere(rules: BlockRule[], prefix = ""): { where: string[]; params: SqlValue[] } {
  const where: string[] = [];
  const params: SqlValue[] = [];
  let globalKeywords = 0;
  const regexRules: BlockRule[] = [];
  for (const r of rules) {
    if (r.mode === "regex") {
      regexRules.push(r);
      continue;
    }
    // 全局关键词规则的命中已经在写入时算好并落库（blocked_keyword_items，v50），
    // 这里不再下推 NOT LIKE —— 那才是「每条规则 × 每一行」的那 1.5 秒。
    // 个人规则（origin='user'）永远走下面那条 NOT LIKE：进共享表等于广播个人偏好。
    const scopeAll = (r.scope || "all") === "all";
    if (scopeAll && (r.origin ?? "site") === "site") {
      globalKeywords += 1;
      continue;
    }
    // 走到这里的：scope=<source_id> 的站点规则，以及全部个人规则（origin='user'）。
    // 个人规则即使 scope='all' 也留在这里逐条判 —— 它只对当前用户生效，进共享表就是广播。
    const pat = likePattern(r.pattern.toLowerCase());
    if (scopeAll) {
      where.push(`LOWER(${prefix}title || ' ' || COALESCE(${prefix}summary,'')) NOT LIKE ? ESCAPE '\\'`);
      params.push(pat);
    } else {
      where.push(`(${prefix}source_id != ? OR LOWER(${prefix}title || ' ' || COALESCE(${prefix}summary,'')) NOT LIKE ? ESCAPE '\\')`);
      params.push(r.scope, pat);
    }
  }
  if (globalKeywords) {
    // 一次 NOT IN 取代 N 条 NOT LIKE。per-source 与 user_block_rules 不进这张表：前者会把
    // 「只屏蔽某来源」变成全站屏蔽，后者等于把个人偏好广播给所有访客。
    where.push(`${prefix}id NOT IN (SELECT item_id FROM blocked_keyword_items)`);
  }
  if (regexRules.length) {
    // 正则没法下推成 SQL，但命中结果已经持久化在 blocked_items（见 enrich/blocked-store.ts）：
    // 这里只做一次 NOT IN 子查询。以前是「拉全表跑 JS 正则 + 按 (规则签名, active 条数, maxId) 缓存」，
    // 插入任意一条 active 条目就让缓存失效，下一次请求要重算 5-6 秒。
    where.push(`${prefix}id NOT IN (SELECT item_id FROM blocked_items)`);
  }
  return { where, params };
}

/**
 * 「默认列表」用的屏蔽规则：登录用户取个人规则（是否叠加全局由他自己设置），其余取站点全局规则。
 * 列表、归档、统计必须共用这一份，否则「列表里被屏蔽词挡掉的条目」会从归档 / 统计漏出来（复验第 4、5 条）。
 */
function blockRulesFor(id: ReturnType<typeof identityOf>): BlockRule[] {
  return id.siteMode === "public" && id.user
    ? loadUserBlockRules(id.user.id, getUserPushConfig(id.user.id).useGlobalBlocks)
    : loadActiveBlockRules();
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
  // 软删（items.deleted_at 非空）的条目从**所有正常视图**消失：列表、统计、导出、RSS、日报。
  // 这是软删的核心不变量 —— 少了它，被 retention 软删的「用户关闭」条目会继续出现在列表里，
  // 软删就变成「既没删也没隐藏」（审查 R3-P1-1）。
  // 唯一例外是 status=ignored（「已关闭」视图）：那是用户找回并「恢复」的唯一入口，
  // 软删的条目必须还能在这里看到、还能点恢复；否则「软删可恢复」只是一句空话。
  if (status !== "ignored") where.push("items.deleted_at IS NULL");
  // 个人状态的落点只看「有没有登录用户」，不看站点形态：
  // 有登录用户 → user_item_states（与 /api/me/* 的写入、与 applyUserStates 的展示完全一致）；
  // 没登录的自建站 → items 全局列；公开站游客 → 状态在 localStorage，服务端不参与过滤。
  const userScoped = scope.userId !== null;
  // 待复核/已关闭这类状态只对管理员开放：公开站访客与普通用户永远只看 active
  const adminStatusView = Boolean(scope.adminView) && status !== "active";
  if ((scope.publicMode || userScoped) && !adminStatusView) {
    where.push("status = 'active'");
    // ignored 等价于「我关掉了这条」，active 等价于「我没关」
    if (userScoped) {
      const scopeId = scope.userId as number;
      if (status === "ignored") {
        where.push(
          "EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.user_id = ? AND uis.item_id = items.id AND uis.hidden = 1)",
        );
        params.push(scopeId);
      } else if (status === "active") {
        where.push(
          "NOT EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.user_id = ? AND uis.item_id = items.id AND uis.hidden = 1)",
        );
        params.push(scopeId);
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
    if (userScoped) {
      where.push(
        "EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.user_id = ? AND uis.item_id = items.id AND uis.starred = 1)",
      );
      params.push(scope.userId as number);
    } else if (scope.publicMode) {
      // 公开站游客没有服务端个人状态：不能退化成读 items.starred（那是站长的收藏）
      where.push("1 = 0");
    } else {
      where.push("starred = 1");
    }
  }
  if (q.unread === "1") {
    if (userScoped) {
      where.push(
        "NOT EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.user_id = ? AND uis.item_id = items.id AND uis.read_at IS NOT NULL)",
      );
      params.push(scope.userId as number);
    } else if (!scope.publicMode) {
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

  // 关注词按「是不是他自己的」取：登录用户取个人词，开了登录的自建站游客取不到站长的词（复验第 4 条）。
  const subKeywords = subKeywordsFor({ userId: scope.userId, hideGlobalState: scopeHideGlobalState(scope) });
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
    const blockedWhere = blockRuleWhere(rules);
    where.push(...blockedWhere.where);
    params.push(...blockedWhere.params);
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

    // 自建站的个人状态写入口（/api/self/*）：与 /api/items/* 是两件事。
    // 本分支让自建站的点赞/收藏/标已读按钮恒显示，但那批动作以前写 /api/items/*，
    // 而后者在 Docker 默认的 production 部署下属于「管理写入口」（未配 ADMIN_TOKEN 时整个管理区锁死）
    // ——结果就是按钮点了必然 403/401。这里给自建站开一条只写个人状态列的通道。
    //
    // 三道闸，缺一条就是审查 R2-P0-1：
    //   1. 个人列走 SELF_WRITABLE_KEYS 白名单（starred / liked / read）；status 是**站点内容列**，
    //      只允许 active<->ignored 的受限往返（writePersonalVisibility），且请求体必须先过
    //      pickPersonalColumns 再交给共用的写入片段——否则「先写后校验」会让限制失效（审查 R3-P0-1）；
    //   2. 站点配了 ADMIN_TOKEN 就要求 ADMIN_TOKEN（与 /api/items 的向后兼容口径一致：
    //      没设密码的自建站保持开放）。Docker 默认模板就是配了 ADMIN_TOKEN 的；
    //   3. 登录墙照旧生效：注意自建站 loginWallActive() 恒为 false，
    //      「上面的 loginWallReject 会挡住匿名者」这句在 selfhost 上不成立，别指望它。
    // 公开站一律 404（不是 403）：不暴露这条路径存在，也不提供跨站写个人状态的入口。
    if (path.startsWith("/api/self/")) {
      if (siteMode !== "selfhost") return c.json({ error: "not found" }, 404);
      if (!(method === "PATCH" || method === "POST")) return c.json({ error: "not found" }, 404);
      // 开了登录的自建站：已登录成员的状态在 user_item_states，items 全局列是「未登录的站长本人」。
      // 前端 personalStateWritePath(Boolean(me)) 对已登录用户走 /api/me/*，这里挡住手工调用，
      // 否则「站点配了 ADMIN_TOKEN 时成员改不了 items 全局列」这条管理边界会被这条新通道绕开。
      if (identity.user) return c.json({ error: "已登录用户请用 /api/me/items/:id" }, 400);
      // 必改第 6 条：写和读必须是同一个身份。
      // 开了登录的自建站上，匿名访客不是站长本人 —— 读侧（globalStateHidden）把他的 items 全局个人列
      // 整体清零，于是这里的写入虽然返回 200，刷新后一律消失（收藏 / 点赞 / 标已读「点了没反应」）。
      // 二选一的取舍：这里选「匿名不可写」，因为它同时挡住了「任何人改站长的全局状态」这条路；
      // 想用个人状态请登录（/api/me/*），或者把站点的登录开关关掉。
      if (globalStateHidden(identity)) {
        return c.json({ error: "本站已开启登录：个人状态需要登录后使用 /api/me/*", needLogin: true }, 401);
      }
      // 与 /api/items 同一条向后兼容口径：没设密码的自建站保持开放，设了就必须带密码。
      // 刻意不判 identity.adminLocked：production 且没配 ADMIN_TOKEN 的自建站仍然要能点收藏
      // （P1-1 的原始诉求），这条通道只写个人列，status 已经不在这里了。
      if (config.adminToken && !identity.isAdmin) {
        return c.json({ error: "个人状态写入口需要管理密码（ADMIN_TOKEN）", needAuth: true }, 401);
      }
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
    // FEED_TIMING=1 时给这一条请求打分段计时（默认关，零开销）
    const timing = feedTimingStart();
    const q = c.req.query();
    const limit = Math.min(Math.max(Math.floor(Number(q.limit ?? 40)), 1), 200);
    let offset = Math.max(Math.floor(Number(q.offset ?? 0)), 0);
    const id = identityOf(c);
    const includeBlocked = q.includeBlocked === "1" && (id.isAdmin || Boolean(id.user));
    const rules = blockRulesFor(id);
    // hideGlobalState 一并带上：关注词与统计口径都按「那批状态是不是他自己的」分支（复验第 4、5 条）。
    const scope: QueryScope = {
      userId: id.user?.id ?? null,
      publicMode: id.siteMode === "public",
      adminView: id.isAdmin,
      hideGlobalState: globalStateHidden(id),
    };
    /** 同一份身份既用于可见性（scope），也用于个人状态脱敏（viewer）：两者都按「谁在看」分支 */
    const viewer: Viewer = { isPublic: scope.publicMode, userId: scope.userId, hideGlobalState: globalStateHidden(id) };
    // 有效排序要在频道默认值补齐之后才算得准（preset 可能给默认 sort），不能只读 q.sort 的裸值。
    // 个性化重排只在「按分数」视图生效：newest / oldest / expiring / price_asc 一律与改动前逐条一致。
    const effectiveSort = applyChannelQuery(q, getChannels()).sort ?? "newest";
    // 有登录用户就用真实 userId（个人状态在 user_item_states、曝光在 user_push_logs），
    // 与 applyUserStates 的展示口径一致；没登录的自建站才有「全局个人状态」这回事，
    // 用 SELFHOST_USER_ID(0) 当哨兵，personalize 内部切到 items / digests。
    // 公开站未登录访客仍然不参与个性化（个人状态在 localStorage）。
    // 自建站开了登录时，匿名访客不是站长本人：用哨兵 0 会拿站长的收藏/关闭行为给他重排
    // （审查 R3-P2-1），所以与 globalStateHidden 同一判据 —— 状态不属于他就不要个性化。
    const personalKey = scope.userId ?? (id.siteMode === "selfhost" && !viewer.hideGlobalState ? SELFHOST_USER_ID : null);
    // 曝光源跟着站点形态走：自建站跑全局日报、从不写 user_push_logs，
    // 即使开了登录也必须从 digests 取曝光，否则「开关亮着、顺序不动」。
    const personal = q.personal === "1" && effectiveSort === "score" && personalKey !== null
      ? buildCategoryMultipliers(personalKey, Date.now(), id.siteMode === "selfhost")
      : null;
    // 公开站未登录访客：个人收藏/已关闭在 localStorage，前端带 ids 列表来查
    if (scope.publicMode && !scope.userId && q.ids) {
      const ids = q.ids.split(",").map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0).slice(0, 100);
      if (!ids.length) return c.json({ total: 0, limit, offset, items: [] });
      // 裸 id 查询必须和列表主体过同一道可见性：否则详情 404 的 pan/course 条目，
      // 用 ?ids= 一次就能拿到标题/摘要/链接（id 自增，枚举成本为零）。
      // 这条也是「公开可取」的通道，guestHiddenClause 的既定不变量同样适用。
      const guestHidden = guestHiddenClause(scope);
      const rows = all<ItemRow>(
        `SELECT ${FEED_COLUMNS} FROM items WHERE status = 'active' AND deleted_at IS NULL` +
          (guestHidden ? ` AND ${guestHidden.clause}` : "") +
          ` AND id IN (${ids.map(() => "?").join(",")})`,
        ...(guestHidden?.params ?? []),
        ...ids,
      );
      // 这条路径不走 applyUserStates（游客的个人状态在 localStorage，服务端没有可覆盖的），
      // 但 itemStateFlags 已经在公开站把全局状态清掉了，这里只需保持同一口径。
      return c.json({
        total: rows.length,
        limit,
        offset,
        items: rows.map((r) => ({ ...shape(r, [], null, viewer), dupCount: 1 })),
      });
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
    /**
     * 计数单独一条 SQL（而不是把 merge 子句塞进外层 WHERE 再 COUNT）：
     *
     * 旧写法 `COUNT(*) FROM items WHERE <全部过滤> AND (title_key 太短 OR id IN (窗口函数))`
     * 会让 SQLite **扫两遍**：外层扫一遍（把标题太短的行挑出来、其余行再去 IN 里比对），
     * 内层窗口函数再扫一遍并全表排序。而同一条请求里的列表查询又会把这两遍各跑一次 ——
     * 也就是「一次列表请求 = 4 次全表过滤」。摘要长度 × 屏蔽词条数一乘，2 万行就是秒级。
     *
     * 现在把「代表条目有多少条」直接数出来，只扫一遍：
     *   - `keyed = 0`：标题太短/为空的行走不进合并，每条都算一条（与旧写法的 OR 分支等价）；
     *   - `rn = 1`：可合并的行按 (title_key, 时间桶) 分组后的第一条。
     * 可合并的行 title_key 长度都 ≥ 6，长度相同才有相同 title_key，所以「只对 keyOk 行分组」
     * 与「对全部行分组」得到的分组完全一致 —— 这是等价改写，不是近似。
     * 实测 19522 行：107.6ms → 44.8ms，且结果逐条相同（都是 14531）。
     */
    /**
     * 一次请求只开一次窗：把「代表条目」物化进临时表，计数与取数共用同一份。
     *
     * 以前是两条语句各自开一遍窗 —— 计数里一遍，列表的 `id IN (子查询)` 里再一遍。
     * 开窗本身不贵，贵的是它**迫使 SQLite 把带屏蔽词的整个过滤集扫一遍**：列表本来可以顺着
     * `idx_items_active_time` 拿到 LIMIT 就停（实测 26ms），一旦套上 `id IN (窗口)` 就必须
     * 全量扫完再排序（实测 2828ms，30 条屏蔽词、2 万行）。
     *
     * 现在：
     *   1. 一条 INSERT…SELECT 做规则过滤 + 开窗，把「算得上一条」的 id（`rn=1` 的代表，
     *      以及标题太短不参与合并的行）落进 temp 表；
     *   2. 计数直接数 temp 表（O(1) 级别）；
     *   3. 列表按 id 取数，重新拿到「顺着时间索引、够 240 条就停」的能力。
     *
     * temp 表写在连接上但**不影响 `dbRevision()`**：前后各取一次 `totalChanges()`，
     * 只把这段差值交出去，否则 10 秒响应缓存会被每个请求打穿。
     */
    if (merge) {
      const keyOk = "LENGTH(CAST(title_key AS BLOB)) >= 6";
      // v49 起时间桶是物化列（虚拟生成列 + 索引），PARTITION BY 能顺着索引流式跑，不再全量排序
      const groupKey = dedupBucketSql();
      const innerClause = where.length ? `${where.join(" AND ")} AND ` : "";
      // 代表集只依赖「过滤条件 + 数据版本」，与 limit/offset/sort 无关。
      // 同一 revision 内重复请求直接复用临时表：省掉每次重建 1.4-1.7 万行的那 90-120ms。
      // 用 dbRevision 当失效依据（任何主库写入都会让它变），外加连接代数（重开连接时临时表已经没了）。
      const signature = `${dbRevision()}|${groupKey}|${innerClause}|${params.join("\u0001")}`;
      if (repsSignature !== signature) {
        const writesBefore = totalChanges();
        run("DROP TABLE IF EXISTS temp.radar_list_reps");
        run("CREATE TEMP TABLE radar_list_reps(id INTEGER PRIMARY KEY)");
        run(
          `INSERT INTO radar_list_reps(id)
             SELECT id FROM (
               SELECT id, CASE WHEN ${keyOk} THEN 1 ELSE 0 END AS keyed,
                      ROW_NUMBER() OVER (PARTITION BY title_key, ${groupKey} ORDER BY score DESC, id ASC) AS rn
                 FROM items WHERE ${innerClause}1 = 1
             ) WHERE keyed = 0 OR rn = 1`,
          ...params,
        );
        excludeWritesFromRevision(totalChanges() - writesBefore);
        repsSignature = signature;
      }
    }
    // 外查询只写 `id IN (...)` 时，最左前缀 `status` 没有等值条件 —— 部分索引
    // `idx_items_active_time(status, COALESCE(published_at, first_seen_at) DESC) WHERE deleted_at IS NULL`
    // 用不上，规划器只能把 1.4 万行全取出来算表达式再全排序（实测 47ms，带 `USE TEMP B-TREE FOR ORDER BY`）。
    // 代表集本来就是这个子集，所以补上同样的两个谓词**语义完全等价**，规划器改成顺着索引扫到 LIMIT 就停
    // （实测 0.8ms，无临时 B 树）。
    // 只在「内层确实是 active + 未软删」时补：status=all / 管理员的待复核视图里代表集含非 active 行，
    // 那时补上会把它们错杀。
    const clause = feedOuterWhere(where, merge);
    const listParams: SqlValue[] = merge ? [] : params;
    const order = SORTS[effectiveSort] ?? SORTS.newest;
    const rawTotal = merge
      ? get<{ n: number }>("SELECT COUNT(*) AS n FROM radar_list_reps")?.n ?? 0
      : get<{ n: number }>(`SELECT COUNT(*) AS n FROM items ${clause}`, ...listParams)?.n ?? 0;

    if (!merge) {
      const rows = all<ItemRow>(
        `SELECT ${FEED_COLUMNS} FROM items ${clause} ORDER BY ${order} LIMIT ? OFFSET ?`,
        ...params,
        limit,
        offset,
      );
      if (timing) timing.sqlMs = performance.now() - timing.start;
      const ordered = personal ? reorderByPreference(rows, personal, (row) => row) : rows;
      if (timing) timing.dedupeMs = performance.now() - timing.start - timing.sqlMs;
      const payload = {
        total: rawTotal,
        limit,
        offset,
        nextCursor: rows.length >= limit ? encodeCursor(cursorValuesForRow(rows[rows.length - 1]!, sortKeys)) : null,
        items: applyUserStates(
          ordered.map((r) => {
            const hit = includeBlocked ? matchBlockRules(r, rules) : null;
            return { ...shape(r, subKeywords, hit ? hit.pattern : null, viewer), dupCount: 1 };
          }),
          scope.userId,
        ),
      };
      if (timing) {
        timing.mapMs = performance.now() - timing.start - timing.sqlMs - timing.dedupeMs;
        timing.rows = payload.items.length;
      }
      return feedJson(c, timing, payload);
    }

const fetchLimit = Math.min(Math.max(offset + limit * 3, 240), 600);
    const candidates = all<ItemRow>(
      `SELECT ${FEED_COLUMNS} FROM items ${clause} ORDER BY ${order} LIMIT ?`,
      ...listParams,
      fetchLimit,
    );
    if (timing) timing.sqlMs = performance.now() - timing.start;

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
    if (timing) timing.dedupeMs = performance.now() - timing.start - timing.sqlMs;

    const extraMerged = candidates.length - representatives.length;
    const total = Math.max(representatives.length, rawTotal - extraMerged);
    const page = representatives.slice(offset, offset + limit);
    // 重排只作用于这一页最终结果（≤ limit），不参与 SQL 召回，也不改 total 与分页语义
    const orderedPage = personal ? reorderByPreference(page, personal, (entry) => entry.row) : page;

    const payload = {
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
            ...shape(r, subKeywords, hit ? hit.pattern : null, viewer),
            dupCount,
          };
        }),
        scope.userId,
      ),
    };
    if (timing) {
      timing.mapMs = performance.now() - timing.start - timing.sqlMs - timing.dedupeMs;
      timing.rows = payload.items.length;
    }
    return feedJson(c, timing, payload);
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
        WHERE items.id = ?` + (guest ? ` AND ${guest.clause} AND items.status = 'active'` : "") + " AND items.deleted_at IS NULL",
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
    // 与列表走同一条覆盖规则，而不是按「guest 条款是否非空」判断：
    // guest 只表示「游客隐藏分类」，公开站登录用户和 GUEST_HIDDEN_CATEGORIES="" 的游客都是 null，
    // 用它当身份判据会让这两类人拿到 items 上的全局个人状态。
    // applyUserStates 一次覆盖三种身份：公开站游客清零、登录用户读 user_item_states、
    // 自建站原样返回（全局列就是本人状态）。
    return c.json({
      items: applyUserStates(
        members.map((r) => ({ ...shape(r, [], null, viewerOf(c)), sourceName: r.source_name ?? r.source_id })),
        viewer.user?.id ?? null,
      ),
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
    // 用 LIST_COLUMNS 而不是 SELECT *：导出只需要列表字段（正文最多 12KB × 300 条纯属白读），
    // 而且行为时间戳（*_at）不在列表列里，少一条可能泄漏全局个人状态的路径。
    const rows = all<ItemRow>(`SELECT ${LIST_COLUMNS} FROM items ${clause} ORDER BY ${order} LIMIT 300`, ...params);

    if (format === "json") {
      return c.json({ count: rows.length, items: applyUserStates(rows.map((r) => shape(r, subKeywords, null, viewerOf(c))), viewer.user?.id ?? null) });
    }
    const lines = [`# 资源雷达导出 (${new Date().toISOString().slice(0, 10)}) · ${rows.length} 条`, ""];
    for (const r of rows) {
      const s = shape(r, subKeywords, null, viewerOf(c));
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
    // 软删的条目对非管理员一律 404：详情是最容易被直接枚举的入口（id 自增）
    const softDeletedFilter = id.isAdmin ? "" : " AND deleted_at IS NULL";
    const row = get<ItemRow>(
      "SELECT * FROM items WHERE id = ?" + softDeletedFilter + (guestHidden ? ` AND ${guestHidden.clause}` : ""),
      Number(c.req.param("id")),
      ...(guestHidden?.params ?? []),
    );
    if (!row) return c.json({ error: "not found" }, 404);
    if (id.siteMode === "public" && !id.isAdmin && row.status !== "active") return c.json({ error: "not found" }, 404);
    // 个人状态的读取口径与写入一致：有登录用户就读该用户的 user_item_states，
    // 与站点形态无关（自建站开了登录时，写入也已经改成 /api/me/*）。
    const pubUser = id.user?.id ?? null;
    const subKeywords = subKeywordsFor({ userId: pubUser, hideGlobalState: globalStateHidden(id) });
    return c.json({ ...applyUserStates([shape(row, subKeywords, null, viewerOf(c))], pubUser)[0],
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
    return c.json({ ok: true, item: shape(get<ItemRow>("SELECT * FROM items WHERE id=?", id)!, [], null, viewerOf(c)), manualClassification: getManualClassification(id) });
  });

  /**
   * 从自建站切到公开站的数据清理通道（P2-5）。
   *
   * 背景：items 上的 starred/liked/read_at/starred_at/liked_at/ignored_at 本来是自建站的「站长个人状态」。
   * 公开站把这些列判为「站长的历史个人状态」——不对任何非管理员展示（见 itemStateFlags），
   * 同时也禁止管理员用 PATCH /api/items/:id 改 starred/liked（P2-4，那会被误当成管理动作写错语义）。
   * 两条规则叠加的结果：从自建站切过来的人手里有一批 items.starred=1/liked=1 的历史数据，
   * 却**没有任何合法接口能清掉它**（审查实测：DB 仍为 1）。
   *
   * 这条接口就是那个缺口：一次性把六列全部归零，返回受影响行数，供迁移后手动调用。
   * - 仅管理员（现有管理区门禁：ADMIN_TOKEN；公开站未配 ADMIN_TOKEN 时管理区整体锁定）。
   * - 仅公开站：自建站的 items 这几列就是「用户自己的状态」，清空等于删个人数据，
   *   自建站要改状态请走管理入口 /api/items/* 或 /api/items/batch，所以这里 400 拒绝。
   * - 只动这 6 个个人状态列与（可选的）status，条目的 category/score/内容一律不碰。
   *
   * R7 的缺口（审查 R2-P1-3）：只清 6 列不清 status 时，从自建站带过来的
   * 「用户自己关掉」的条目 status 仍是 'ignored' —— 迁移后依然不可见，
   * 而且 retention 对 status='ignored' 用 ignoredDays（默认 14 天）**物理删除**，
   * 比正常条目（itemDays=60）和 AI 判定福利（keptDays=180）都早得多。
   * 所以这里默认把「用户关闭过」的条目恢复成 active：判据是 ignored_at 非空
   * （用户关闭写 ignored_at，AI 审核置 ignored 不写，与 personalize 的口径完全一致）。
   * 恢复放在清列**之前**——清完 ignored_at 就分不出哪些是用户关的了。
   * 传 { restoreIgnored: false } 可以只清列并保留 status（返回里仍会报 ignoredKept 供对账）。
   * 幂等：没有历史数据时 cleared = 0，不会报错。
   */
  app.post("/api/admin/items/purge-global-state", async (c) => {
    const id = identityOf(c);
    // 管理区门禁已在中间件按 isAdmin 生效；这里再判一次是防「路由被挂到别的 app 实例上」时门禁缺失。
    if (!id.isAdmin) return c.json({ error: "需要管理权限" }, 403);
    if (siteMode !== "public") {
      return c.json({ error: "自建站的 items 全局个人状态就是用户本人的状态，不能清空；请用 /api/items/* 修改" }, 400);
    }
    const body = await jsonObject<{ restoreIgnored?: unknown }>(c);
    const restoreIgnored = body.restoreIgnored !== false;
    // 统计不受本接口影响的「AI 判定关闭」条目：它们不是用户痕迹，恢复上线会放出被 AI 判为噪音的内容。
    // 判据用溯源列 ignored_by（审查必改第 1 条）：只有能证明是 AI 关的才算，
    // 老库里 ignored_at 为空的「不想看」历史行是**人工**关闭，不能计进这里、更不能被当成噪音。
    const aiIgnored = get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM items WHERE status = 'ignored' AND ignored_by = 'ai'",
    )?.n ?? 0;
    const result = tx(() => {
      let restored = 0;
      if (restoreIgnored) {
        // 同理清软删标记：被 retention 软删的用户关闭条目也要能被这条迁移通道放回列表（R3-P1-1）。
        // 判据同样是「不是 AI 关的」：AI 判噪的行不在这里恢复（恢复上线等于放出机器判噪内容）。
        const restoredRows = run(
          "UPDATE items SET status = 'active', deleted_at = NULL, ignored_at = NULL, ignored_by = NULL WHERE status = 'ignored' AND ignored_by IS NOT 'ai'",
        );
        restored = Number(restoredRows.changes ?? 0);
      }
      // 只更新确实有值的行：不写全表，避免无意义的写放大和缓存失效。
      // 刻意**不动** ignored_by：它不是「站长的个人状态」，而是「这条是谁关的」的溯源（审查必改第 1、2 条）。
      // 一起清掉的话，AI 判噪的条目会变成「来源不明」，既不会被硬删也不会被恢复，
      // 而人工关闭的条目会丢掉 provenance —— 两种都是静默错数据。
      const cleared = run(
        `UPDATE items
            SET starred = 0, liked = 0, read_at = NULL, starred_at = NULL, liked_at = NULL, ignored_at = NULL
          WHERE starred != 0 OR liked != 0 OR read_at IS NOT NULL
             OR starred_at IS NOT NULL OR liked_at IS NOT NULL OR ignored_at IS NOT NULL`,
      );
      return { cleared: Number(cleared.changes ?? 0), restoredIgnored: restored };
    });
    console.info("[admin] 已清理 items 全局个人状态：" + result.cleared + " 行；恢复用户关闭的条目：" + result.restoredIgnored + " 行");
    return c.json({
      ok: true,
      cleared: result.cleared,
      restoredIgnored: result.restoredIgnored,
      // 仍处于 ignored 的 AI 判定条目数：不在本接口范围内，需要的话请用管理接口逐条处理。
      ignoredKept: aiIgnored,
    });
  });

  app.patch("/api/items/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const body = await jsonObject<ItemStateBody>(c);
    // P2-4：双写入口必须封死。同时带 ADMIN_TOKEN 与登录 cookie 时，这个接口写 items 全局列，
    // 而列表/详情/统计对有登录用户的请求一律读 user_item_states —— 写一处读另一处，
    // 管理员点完收藏，自己刷新就「消失」（审查实测：PATCH 200、items 被改、user_item_states 无行、
    // 随后详情 starred:false）。
    //
    // 判据必须是「有 user 会话**且不是管理员**」（审查 R2-P1-1）：
    // 前端 installAuthFetch 对所有 /api/* 自动附 Bearer ADMIN_TOKEN，管理员在浏览器里登录过成员账号
    // 就同时带 cookie + token；旧判据只看 user 会话，于是「管理员用管理面板点关闭」被 400 挡掉，
    // 而错误文案让管理员改走 /api/me —— 那条只写个人视图、站点条目仍然是 active，照做也修不好。
    // 管理员带不带 cookie 都该拿到管理语义；普通登录用户才必须走 /api/me/*。
    const requester = identityOf(c);
    if (requester.user && !requester.isAdmin) {
      return c.json({ error: "已登录用户的个人状态请用 /api/me/items/:id；管理动作请用 /api/admin/items/:id/classification（需 ADMIN_TOKEN）" }, 400);
    }
    // items 上的这几列是自建站的「全局个人状态」，而公开站把同一个接口当作管理写入口（管理员改条目标题/状态）。
    // 公开站只有管理员能走到这里，但不能让管理操作顺手改掉站长的个人喜好：只放行 status / read。
    if (isPublicSite && (typeof body.starred === "boolean" || typeof body.liked === "boolean")) {
      return c.json({ error: "公开站的收藏与点赞请用 /api/me/items/:id" }, 400);
    }
    // 写入片段与 /api/self/items/:id 共用同一份（见 itemsStateAssignments）：两条路径的状态永远同步。
    if (!writeItemsState(id, body)) return c.json({ error: "nothing to update" }, 400);
    if (typeof body.status === "string") resyncBlockedForItem(id);
    // 写响应只回状态字段（审查必改第 8 条）：以前回整条 shape(row)，于是「详情 GET 已经 404」
    // 的条目（软删 / 非 active / 隐藏分类）还能从 PATCH 的 200 里读到标题、正文与站长的软删时间 ——
    // 详情与写入口的可见性判据必须一致，写入口不该成为第二个读入口。
    const row = get<ItemRow>("SELECT * FROM items WHERE id = ?", id);
    return row
      ? c.json({ ok: true, id, status: row.status, ...itemStateFlags(row, viewerOf(c)) })
      : c.json({ error: "not found" }, 404);
  });

  app.post("/api/items/batch", async (c) => {
    const body = await jsonObject<{ ids?: unknown; action?: unknown }>(c);
    if (!Array.isArray(body.ids) || !body.ids.length || typeof body.action !== "string" || !body.action) {
      return c.json({ error: "ids 与 action 必填" }, 400);
    }
    // 与 PATCH /api/items/:id 同一条口径（P2-4 + R2-P1-1）：非管理员的登录用户只能写 user_item_states，
    // 这条批量入口会把状态写进 items 全局列 —— 双写入口必须一起堵；管理员带 cookie 不受影响。
    const requester = identityOf(c);
    if (requester.user && !requester.isAdmin) {
      return c.json({ error: "已登录用户的个人状态请用 /api/me/items/batch；管理动作请用统计/管理接口（需 ADMIN_TOKEN）" }, 400);
    }
    // 与 /api/me/items/batch 统一（审查 R2-P1-2）：超过 200 显式 400，不再 slice(0,200) 静默丢弃。
    if (body.ids.length > 200) return c.json({ error: "单次最多 200 条" }, 400);
    const ids = body.ids.filter((n): n is number => Number.isInteger(n) && (n as number) > 0);
    if (!ids.length) return c.json({ updated: 0 });
    // 与 /api/me/items/batch、/api/self/items/batch 统一（审查 R3-P2-3）：id 不存在必须显式 404，
    // 而不是 UPDATE 命中 0 行后照常回 200 {"updated":N} —— 那个 N 是谎报，运维会误以为改成功了。
    const unique = [...new Set(ids)];
    const known = new Set(
      all<{ id: number }>(`SELECT id FROM items WHERE id IN (${unique.map(() => "?").join(",")})`, ...unique).map((r) => r.id),
    );
    const missing = unique.filter((itemId) => !known.has(itemId));
    if (missing.length) {
      return c.json({ error: `条目不存在：${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " 等" : ""}`, missing: missing.length }, 404);
    }
    // 与 PATCH /api/items/:id 同一条口径：公开站上 items.liked 是站长的个人喜好，管理动作不能顺手改。
    const statusAction = body.action === "like" || body.action === "unlike";
    if (isPublicSite && statusAction) return c.json({ error: "公开站的收藏与点赞请用 /api/me/items/:id" }, 400);
    // 与 /api/self/items/batch 共用同一份动作表（见 itemsBatchAssignments）：两边不会写岔。
    if (!writeItemsStateBatch(ids, body.action, resyncBlockedForItem)) {
      return c.json({ error: "unsupported action" }, 400);
    }
    return c.json({ ok: true, updated: ids.length });
  });

  /* ================================================================== *
   * 自建站：个人状态写入口（/api/self/*）
   *
   * 为什么需要它：自建站和公开站一样，个人状态只有一份（没登录时就是 items 上那几列），
   * 但 /api/items/:id 在自建站属于「管理写入口」——production 部署且没配 ADMIN_TOKEN 时整个管理区锁死，
   * 于是点赞/收藏/标已读全都写不进去。这里开一条对等的替代通道：
   *   - 纯个人列（starred/starred_at、liked/liked_at、read_at）走 itemsStateAssignments，
   *     但请求体必须先过 pickPersonalColumns —— 那份片段含 status 分支，原始 body 直接喂进去
   *     会绕过下面的受限校验（审查 R3-P0-1）；
   *   - status 是**受限**字段：只允许 active <-> ignored 的「不想看 / 恢复」往返，
   *     且只对当前状态本来就是 active 或 ignored 的条目生效（见 writePersonalVisibility）；
   *     expired（到期下线）与 review（待复核）一律 400 —— 那是站点内容状态，不是用户偏好。
   *     这条限制不能靠「先写个人列」实现，必须先校验再写，两步同事务（否则校验前状态已被改写）；
   *   - 站点配了 ADMIN_TOKEN 就必须带它（401），没设密码的自建站保持开放（向后兼容）；
   *   - 鉴权位置在 loginWallReject 之后、管理区门禁之前；注意自建站 loginWallActive() 恒 false，
   *     所以匿名者能走到这里，真正的闸是上面的 token 与受限 status；
   *   - 只认 SITE_MODE=selfhost，公开站一律 404（不是 403：不暴露路径存在性）。
   * 公开站已登录用户走 /api/me/*，URL 里带 me 才读得出「这是谁的数据」。
   * 单条写入片段与 /api/items/* 共用 itemsStateAssignments（写入前先剔除 status）；
   * 批量动作表**不共用**（itemsBatchAssignments 含 unrestricted 的 ignore/restore，
   * 个人通道的 ignore/restore 走下面那段独立的受限实现）。
   * ================================================================== */

  app.patch("/api/self/items/:id", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isSafeInteger(id) || id < 1) return c.json({ error: "条目 ID 无效" }, 400);
    const body = await jsonObject<ItemStateBody>(c);
    // status 是**受限**字段：只允许 active <-> ignored 的「不想看 / 恢复」往返，
    // expired / review 这类站点内容状态一律拒绝（见 writePersonalVisibility）。
    // 静默丢弃会让前端以为「关闭成功」，所以显式 400 并说清原因。
    const wantsStatus = hasStatusField(body);
    if (wantsStatus && body.status !== "active" && body.status !== "ignored") {
      return c.json({ error: "个人通道只能把条目标为 ignored 或恢复 active；expired / review 属于站点内容状态，请用管理入口" }, 400);
    }
    // 个人列必须是**剔除 status 的副本**：writeItemsState 与 /api/items 共用 itemsStateAssignments，
    // 那份片段含 status 分支；直接喂原始 body 会先把 expired/review 改成 active/ignored，
    // 让紧接着的受限校验形同虚设（审查 R3-P0-1，实测可复活 expired）。
    const personal = pickPersonalColumns(body);
    const writable = SELF_WRITABLE_KEYS.some((key) => typeof personal[key] === "boolean");
    if (!writable && !wantsStatus) return c.json({ error: "nothing to update" }, 400);
    if (!get("SELECT id FROM items WHERE id = ?", id)) return c.json({ error: "not found" }, 404);
    // 两步放进同一个事务：受限可见性先做（被拒就一步都不写），再写个人列；
    // 任何一步抛错整体回滚，不会留下「starred 已落库、status 被拒」的半写（审查 R3-P2-2）。
    let statusRejected: PersonalVisibilityResult | null = null;
    tx(() => {
      if (wantsStatus) {
        const result = writePersonalVisibility(id, body.status as "active" | "ignored");
        if (result !== "ok") {
          statusRejected = result;
          return;
        }
      }
      if (writable) writeItemsState(id, personal);
    });
    if (statusRejected === "ai-closed") {
      // 审查必改第 7 条：AI 判噪关闭的条目不给个人通道复活（它对访客本就不可见）。
      return c.json({ error: "这条是 AI 判定关闭的（不是你自己关掉的），不能从个人通道恢复；请用管理入口 /api/items/:id" }, 400);
    }
    if (statusRejected) {
      return c.json({ error: "这条当前的状态是 expired 或 review，不能从个人通道改；请用管理入口 /api/items/:id" }, 400);
    }
    // 同 /api/items/:id：写响应只回状态字段（审查必改第 8 条），不回传条目内容。
    const row = get<ItemRow>("SELECT * FROM items WHERE id = ?", id);
    return row
      ? c.json({ ok: true, id, status: row.status, ...itemStateFlags(row, viewerOf(c)) })
      : c.json({ error: "not found" }, 404);
  });

  app.post("/api/self/items/batch", async (c) => {
    const body = await jsonObject<{ ids?: unknown; action?: unknown }>(c);
    if (!Array.isArray(body.ids) || !body.ids.length || typeof body.action !== "string" || !body.action) {
      return c.json({ error: "ids 与 action 必填" }, 400);
    }
    // 与 /api/me/items/batch 同一套边界（审查 R2-P1-2）：超过 200 显式 400，不静默截断——
    // 匿名通道返回 updated:200 而实际只写 200 条，会让「全部标为已读」的提示骗人。
    if (body.ids.length > 200) return c.json({ error: "单次最多 200 条" }, 400);
    const ids = body.ids.filter((n): n is number => Number.isInteger(n) && (n as number) > 0);
    if (!ids.length) return c.json({ updated: 0 });
    // 动作白名单：ignore/restore 走受限的「不想看」通道（只对 active<->ignored 生效，见 writePersonalVisibility），
    // 其余是纯个人列动作。expired / review 的复活不在这条通道里。
    const SELF_ACTIONS = ["read", "unread", "like", "unlike", "ignore", "restore"] as const;
    if (!(SELF_ACTIONS as readonly string[]).includes(body.action)) {
      return c.json({ error: "不支持的动作" }, 400);
    }
    const unique = [...new Set(ids)];
    const known = new Set(
      all<{ id: number }>(`SELECT id FROM items WHERE id IN (${unique.map(() => "?").join(",")})`, ...unique).map((r) => r.id),
    );
    const missing = unique.filter((itemId) => !known.has(itemId));
    if (missing.length) {
      return c.json({ error: `条目不存在：${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " 等" : ""}`, missing: missing.length }, 404);
    }
    const now = new Date().toISOString();
    // 受限动作先算好「哪些条目允许改」：expired / review 不参与 ignore/restore，
    // 整批里只要有一条不允许就整批拒绝（与「缺失 id → 404 整批不写」同一套原子语义）。
    if (body.action === "ignore" || body.action === "restore") {
      const next = body.action === "ignore" ? "ignored" : "active";
      const rows = all<{ id: number; status: string; ignored_by: string | null }>(
        `SELECT id, status, ignored_by FROM items WHERE id IN (${unique.map(() => "?").join(",")})`,
        ...unique,
      );
      const blocked = rows.filter((r) => r.status !== "active" && r.status !== "ignored");
      if (blocked.length) {
        return c.json({
          error: `有 ${blocked.length} 条当前不是 active/ignored（expired 或 review），不能从个人通道改；请用管理入口`,
          blocked: blocked.slice(0, 5).map((r) => r.id),
        }, 400);
      }
      // 审查必改第 7 条：AI 判噪关闭的条目不能从个人通道恢复（私人批量入口也一样）。
      // 判据与 writePersonalVisibility 逐字一致：只认 ignored_by='ai'，**不用 ai_keep 反推**
      // （复验第 1 条：老库历史行 ignored_by 为 NULL，属于「来源不明 = 人工」，必须可恢复）。
      if (next === "active") {
        const aiClosed = rows.filter((r) => r.ignored_by === "ai");
        if (aiClosed.length) {
          return c.json({
            error: `有 ${aiClosed.length} 条是 AI 判定关闭的（不是你自己关掉的），不能从个人通道恢复；请用管理入口`,
            blocked: aiClosed.slice(0, 5).map((r) => r.id),
          }, 400);
        }
      }
      // 关闭方向：只有 active → ignored 这一跳写人工来源（复验第 7 条），
      // 已经 ignored 的行保持原归因（COALESCE），否则 AI 的 'ai' 会被一次重复关闭洗成 'user'。
      const previous = new Map(rows.map((r) => [r.id, r.status]));
      tx(() => {
        for (const itemId of ids) {
          if (next === "active") {
            // restore 必须同时清软删标记，否则 retention 软删过的条目恢复后仍然不可见（R3-P1-1）。
            run("UPDATE items SET status = 'active', ignored_at = NULL, ignored_by = NULL, deleted_at = NULL WHERE id = ?", itemId);
            continue;
          }
          run(
            "UPDATE items SET status = 'ignored', ignored_at = ?, ignored_by = COALESCE(?, ignored_by) WHERE id = ?",
            now,
            previous.get(itemId) === "ignored" ? null : "user",
            itemId,
          );
        }
      });
      for (const itemId of ids) resyncBlockedForItem(itemId);
      return c.json({ ok: true, updated: ids.length });
    }
    tx(() => {
      for (const itemId of ids) writeItemsState(itemId, body.action === "read" ? { read: true } : body.action === "unread" ? { read: false } : body.action === "like" ? { liked: true } : { liked: false });
    });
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
    const queryScope: QueryScope = {
      userId: viewer.user?.id ?? null,
      publicMode: viewer.siteMode === "public",
      // 「能看到全状态」只给**通过管理凭据认证**的站长（复验第 6 条：隐式管理员不算）。
      adminView: viewer.isAdmin && viewer.adminVerified,
      hideGlobalState: globalStateHidden(viewer),
    };
    const statsRules = blockRulesFor(viewer);
    /**
     * 统计口径 = 可见性口径（审查必改第 5 条）。
     *
     * 以前 totals/last24h 只有 `deleted_at IS NULL` + 隐藏分类，根本没有 status 判据 ——
     * 于是游客的 last24h 把 ignored / expired 也算了进去（实测 5 条，列表里只看得到 3 条），
     * 「总数 - 可见分类之和」还能反推出隐藏分类的日增量。现在统一走 visibleItemsWhere：
     *   - 公开站游客 / 普通成员：只能是 active（且不含自己关掉的、不含隐藏分类）；
     *   - 管理员：全部未软删行（与改动前一致，运维面板要能看到 expired/ignored 的量）。
     */
    const visible = visibleItemsWhere(queryScope, statsRules);
    // E15 /api/stats 短缓存：键含查询串 + 访客身份 + 可见性口径 + dbRevision（写库后即失效）。
    // 口径字段必须进键：管理员与游客算出的 totals 不同，混用缓存会串口径。
    const statsKey = JSON.stringify({ q, user: queryScope.userId, mode: viewer.siteMode, admin: queryScope.adminView, hide: queryScope.hideGlobalState, rev: dbRevision() });
    const statsHit = statsCache.get(statsKey);
    if (statsHit && Date.now() - statsHit.at < statsHit.ttl) return c.json(statsHit.body);
    const statsCutoff = new Date(Date.now() - 14 * 86_400_000).toISOString();
    /**
     * 游客个人口径（审查 R2-P1-4 / R8 的剩余部分）：
     * 公开站未登录访客既看不到站长的全局个人列，也看不到隐藏分类。
     * 列表 / 详情 / RSS / 日报 / 热点早已过 guestHiddenClause，只有 /api/stats 的聚合漏了 ——
     * 无筛选时 byCategory 直接把 pan:6 给出去（列表里这些条目是藏的），
     * unread 则读 items.read_at（站长读过几条能被反推）。
     * 这里把「隐藏分类」下推到每一条聚合；unread 在游客分支改用「可见的 active 条数」
     * （buildItemsQuery 里 q.unread 对游客本来就是 no-op，两侧口径要一致）。
     * 自建站 / 已登录用户 guestHiddenClause 返回 null，聚合 SQL 与改动前逐字节一致。
     */
    const guestHidden = guestHiddenClause({ publicMode: queryScope.publicMode, userId: queryScope.userId });
    const guestFilter = guestHidden ? guestHidden.clause : "";
    const guestFilterSql = guestFilter ? ` AND ${guestFilter}` : "";
    const guestParams = guestHidden?.params ?? [];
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
       FROM items WHERE ${visible.where.join(" AND ")}`,
      new Date().toISOString(),
      statsCutoff,
      ...visible.params,
    );

    const hasChannelFilter = Boolean(
      q.preset || q.kind || q.obtain || q.aiOnly || q.hideRejected || q.unexpired || q.freeOnly || q.maxPrice ||
      q.source || q.search || q.since || q.lang || q.hasCodes || q.expiring || q.starred ||
      q.unread || q.subscribed || q.minScore || q.status,
    );
    let byCategory: { category: string | null; n: number }[];
    if (hasChannelFilter) {
      const { category: _omit, ...restQ } = q;
      const rules = statsRules;
      const { where, params } = buildItemsQuery(restQ, rules, false, queryScope);
      const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
      byCategory = all<{ category: string | null; n: number }>(
        `SELECT category, COUNT(*) AS n FROM items ${clause} GROUP BY category ORDER BY n DESC`,
        ...params,
      );
    } else {
      // 无筛选分支：以前完全不过 guestHiddenClause，游客能拿到隐藏分类的名字与条数（R2-P1-4 证据 pan:6）。
      byCategory = all<{ category: string | null; n: number }>(
        `SELECT category, COUNT(*) AS n FROM items WHERE status='active' AND deleted_at IS NULL${guestFilterSql} GROUP BY category ORDER BY n DESC`,
        ...guestParams,
      );
    }
    const byKind = all<{ kind: string | null; n: number }>(
      `SELECT COALESCE(kind, 'freebie') AS kind, COUNT(*) AS n FROM items WHERE status='active' AND deleted_at IS NULL${guestFilterSql} GROUP BY kind ORDER BY n DESC`,
      ...guestParams,
    );
    const bySource = all<{ source_id: string; n: number }>(
      `SELECT source_id, COUNT(*) AS n FROM items WHERE status='active' AND deleted_at IS NULL${guestFilterSql} GROUP BY source_id ORDER BY n DESC`,
      ...guestParams,
    );
    // last24h 同样要过游客口径：它的语义是「最近一天新增多少条」，游客能看到的条目里
    // 不该包含隐藏分类；不过滤就能用「总数 - 可见分类之和」反推出隐藏分类的日增量
    // （审查 R3-P3-1：R8 声称「隐藏分类下推到每一条聚合」，而这里和下面的 price 都漏了）。
    const last24h = get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM items WHERE COALESCE(published_at, first_seen_at) >= ? AND ${visible.where.join(" AND ")}`,
      new Date(Date.now() - 86_400_000).toISOString(),
      ...visible.params,
    );
    const id = identityOf(c);
    // 与列表 / 详情同一口径：有登录用户就统计该用户的个人状态。
    const pubUser = id.user?.id ?? null;
    const userTotals = pubUser
      ? get<{ starred: number; hidden: number; read: number }>(
          // read 只统计**当前仍可见**的条目：以前把已失效/已软删条目的已读状态也算进来，
          // 「未读 = 可见 active 数 - 已读数」会算出负数（实测 active=0、unread=-2）。
          `SELECT SUM(s.starred) AS starred, SUM(s.hidden) AS hidden,
                  SUM(CASE WHEN s.read_at IS NOT NULL AND EXISTS (
                        SELECT 1 FROM items WHERE items.id = s.item_id AND ${visible.where.join(" AND ")}
                      ) THEN 1 ELSE 0 END) AS read
             FROM user_item_states s WHERE s.user_id = ?`,
          ...visible.params,
          pubUser,
        )
      : undefined;
    const blockRules =
      pubUser
        ? (get<{ n: number }>("SELECT COUNT(*) AS n FROM user_block_rules WHERE user_id = ? AND enabled = 1", pubUser)?.n ?? 0)
        : (get<{ n: number }>("SELECT COUNT(*) AS n FROM block_rules WHERE enabled = 1")?.n ?? 0);

    // P3-2：当前访问者不是 items 全局个人列的主人时（公开站任何人 / 有登录用户 /
    // 自建站开了登录的匿名访客，见 globalStateHidden），列表/详情/related 都已经清零，
    // 统计聚合不能漏 —— 否则 tourists 能反推站长收藏/读过多少条。
    // 只清 starred / unread 这两个个人口径字段：total/active/expired 等是站点内容量。
    // 自建站未登录且没开登录时必须保持原样：那种形态下 items 这几列就是「本人」的状态。
    const guestStarredHidden = !pubUser && globalStateHidden(viewer);
    const statsBody = {
      totals: {
        total: totals?.total ?? 0,
        active: totals?.active ?? 0,
        starred: userTotals ? (userTotals.starred ?? 0) : guestStarredHidden ? 0 : (totals?.starred ?? 0),
        expired: totals?.expired ?? 0,
        withCodes: totals?.withCodes ?? 0,
        // 不是本人时没有服务端已读状态：items.read_at 是站长的，直接返回会让「站长读过几条」被反推。
        // 与 buildItemsQuery 里 q.unread 对游客是 no-op 的口径一致 → 恒返回可见的 active 条数。
        unread: userTotals
          // 未读不能为负（审查必改第 5 条）：read 已经只在可见 active 里统计，这里再兜一次零 ——
          // 条目失活后它自己的已读状态会被算出去，但「active 数 - 已读数」的减法本身不该假设 ≥ 0。
          ? Math.max(0, (totals?.active ?? 0) - (userTotals.read ?? 0))
          : guestStarredHidden
            ? (totals?.active ?? 0)
            : Math.max(0, totals?.unread ?? 0),
        last24h: last24h?.n ?? 0,
        blockRules,
        aiKept: totals?.aiKept ?? 0,
        aiRejected: totals?.aiRejected ?? 0,
        cleanFree: totals?.cleanFree ?? 0,
      },
      byCategory,
      byKind,
      bySource,
      // 价格分布同理：只统计当前访问者可见的条目，否则隐藏分类的价格结构也能被反推。
      price: get<{ free: number; under5: number; under10: number; known: number }>(
        `SELECT SUM(CASE WHEN is_free = 1 OR price = 0 THEN 1 ELSE 0 END) AS free,
                SUM(CASE WHEN price IS NOT NULL AND price > 0 AND price <= 5 THEN 1 ELSE 0 END) AS under5,
                SUM(CASE WHEN price IS NOT NULL AND price > 5 AND price <= 10 THEN 1 ELSE 0 END) AS under10,
                SUM(CASE WHEN price IS NOT NULL OR is_free = 1 THEN 1 ELSE 0 END) AS known
         FROM items WHERE status = 'active' AND deleted_at IS NULL${guestFilterSql}`,
        ...guestParams,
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

  /* ---- 软删条目的找回（审查 R3-P1-1：ignoredDays 现在是软删，必须给出恢复通道） ---- */
  /**
   * 列出被 retention 软删的条目。
   *
   * 软删取代物理删除的前提是「能恢复」——没有这条查询，deleted_at 非空的行就是既
   * 看不见也找不回的垃圾。列表按软删时间倒序，只给摘要字段（正文/原帖链接走详情）。
   */
  app.get("/api/retention/soft-deleted", (c) => {
    const limit = Math.min(Math.max(Math.floor(Number(c.req.query("limit") ?? 50)), 1), 200);
    const offset = Math.max(Math.floor(Number(c.req.query("offset") ?? 0)), 0);
    const total = get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE deleted_at IS NOT NULL")?.n ?? 0;
    const items = all<{ id: number; title: string; category: string | null; source_id: string; deleted_at: string; published_at: string | null; first_seen_at: string }>(
      `SELECT id, title, category, source_id, deleted_at, published_at, first_seen_at
         FROM items WHERE deleted_at IS NOT NULL
        ORDER BY deleted_at DESC, id DESC LIMIT ? OFFSET ?`,
      limit,
      offset,
    );
    return c.json({ total, limit, offset, items });
  });

  /**
   * 恢复被软删的条目：清 deleted_at 并把 status 拉回 active。
   *
   * 为什么必须同时改 status：软删的对象是「用户亲手关闭」的条目（status='ignored'），
   * 只清 deleted_at 会让它立刻以 ignored 的身份回到「已关闭」视图——对用户来说等于没恢复。
   * 恢复是管理动作（需要管理员），与「用户自己点恢复」的 /api/items 路径语义一致。
   */
  app.post("/api/retention/restore", async (c) => {
    const body = await jsonObject<{ ids?: unknown }>(c);
    if (!Array.isArray(body.ids) || !body.ids.length) return c.json({ error: "ids 必填" }, 400);
    if (body.ids.length > 200) return c.json({ error: "单次最多 200 条" }, 400);
    const ids = [...new Set(body.ids.filter((n): n is number => Number.isInteger(n) && (n as number) > 0))];
    if (!ids.length) return c.json({ updated: 0 });
    const known = new Set(
      all<{ id: number }>(`SELECT id FROM items WHERE id IN (${ids.map(() => "?").join(",")}) AND deleted_at IS NOT NULL`, ...ids).map((r) => r.id),
    );
    const missing = ids.filter((itemId) => !known.has(itemId));
    if (missing.length) {
      return c.json({ error: `${missing.length} 条不在软删列表中（可能已被恢复或从未软删）`, missing: missing.slice(0, 5) }, 404);
    }
    const info = run(
      `UPDATE items SET deleted_at = NULL, status = 'active', ignored_at = NULL
        WHERE id IN (${ids.map(() => "?").join(",")}) AND deleted_at IS NOT NULL`,
      ...ids,
    );
    for (const itemId of ids) resyncBlockedForItem(itemId);
    return c.json({ ok: true, restored: Number(info.changes ?? 0), counts: itemCounts() });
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
    // 归档列表以前把 digests.item_ids 原样吐给所有人（审查必改第 4 条）：软删的、非 active 的、
    // 隐藏分类的条目 ID 都能被游客直接拿到，再拿去 /api/items/:id 逐条试探。
    // 现在按当前访问者可见的条目过滤一遍，count 跟着重算 —— 与 /api/digests/:date 同一套判据。
    const id = identityOf(c);
    // 口径与默认列表完全一致：身份（hideGlobalState）+ 已启用屏蔽规则（复验第 4 条）。
    const visible = visibleItemsWhere(
      {
        userId: id.user?.id ?? null,
        publicMode: id.siteMode === "public",
        adminView: id.isAdmin && id.adminVerified,
        hideGlobalState: globalStateHidden(id),
      },
      blockRulesFor(id),
    );
    const rows = lastDigests(30);
    const allIds = [...new Set(rows.flatMap((row) => digestItemIds(row.item_ids)))];
    const visibleIds = allIds.length
      ? new Set(
          all<{ id: number }>(
            `SELECT items.id AS id FROM items WHERE items.id IN (${allIds.map(() => "?").join(",")}) AND ${visible.where.join(" AND ")}`,
            ...allIds,
            ...visible.params,
          ).map((r) => r.id),
        )
      : new Set<number>();
    return c.json({
      digests: rows.map((row) => {
        const ids = digestItemIds(row.item_ids).filter((itemId) => visibleIds.has(itemId));
        return { ...row, item_ids: JSON.stringify(ids), count: ids.length };
      }),
    });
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
    const ids = digestItemIds(row.item_ids);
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
    // 日报的读路径必须和列表同一套身份 + 可见性判据（审查必改第 4 条）：
    //   - 游客不能靠「按日期取日报」拿到隐藏分类，也不能看到非 active 的条目；
    //   - 登录成员看不到自己关掉的条目；软删的条目对任何人都不出现。
    // 判据只有 visibleItemsWhere 一份，别在这里再手写一段 WHERE（历史漂移就是这么来的）。
    const scope: QueryScope = {
      userId: id.user?.id ?? null,
      publicMode: id.siteMode === "public",
      adminView: id.isAdmin && id.adminVerified,
      hideGlobalState: globalStateHidden(id),
    };
    // 屏蔽规则一并下推（复验第 4 条）：列表里被屏蔽词挡掉的条目，归档正文与 ID 里也不能有。
    const visible = visibleItemsWhere(scope, blockRulesFor(id));
    const guestHidden = guestHiddenClause(scope);
    const rawItems = ids.length
      ? all<ItemRow>(
          `SELECT ${guestHidden ? LIST_COLUMNS : "*"} FROM items WHERE items.id IN (${ids.map(() => "?").join(",")})` +
            ` AND ${visible.where.join(" AND ")}`,
          ...ids,
          ...visible.params,
        )
      : [];
    const orderMap = new Map(ids.map((id, i) => [id, i]));
    const items = [...rawItems].sort((a, b) => (orderMap.get(a.id) ?? 9999) - (orderMap.get(b.id) ?? 9999));
    // 只要这批 id 里有**任何一条**现在看不见（软删 / 失活 / 隐藏分类 / 用户自己关掉），
    // 冻结的 text 就必须按当前可见条目重拼 —— 否则正文里仍能读到已软删条目的标题与链接
    // （审查必改第 4 条：id 可枚举，正文是最值得薅的部分）。
    // 两个触发条件：
    //   1. 有实质过滤（items.length !== ids.length）—— 冻结的 text 里还留着看不见条目的标题与链接；
    //   2. 游客口径（guestHidden 非空）—— 即使这批 id 恰好全都可见，游客版也照旧按当前可见条目
    //      重拼（与改动前一致，且正文只带列表列，不回放生成时的全文）。
    if (guestHidden || items.length !== ids.length) {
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
    const subKeywords = subKeywordsFor({ userId: scope.userId, hideGlobalState: scopeHideGlobalState(scope) });
    return c.json({
      date: row.date,
      created_at: row.created_at,
      pushed_at: row.pushed_at,
      text,
      count: items.length,
      items: applyUserStates(
        items.map((r) => shape(r, subKeywords, null, viewerOf(c))),
        id.user?.id ?? null,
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
    // P2-6：先确认条目存在，再写。upsertUserState 的 INSERT 带 item_id 外键，
    // 以前是「先写后查」：不存在的 id 直接抛 FK 违例，未捕获就是 500，
    // 调用方既不知道是「条目没了」还是「服务端炸了」。现在先查后写，稳定返回 404。
    if (!get("SELECT id FROM items WHERE id = ?", itemId)) return c.json({ error: "not found" }, 404);
    const body = await jsonObject<{ starred?: boolean; liked?: boolean; status?: string; read?: boolean }>(c);
    const patch: { hidden?: boolean; starred?: boolean; liked?: boolean; read?: boolean } = {};
    if (typeof body.starred === "boolean") patch.starred = body.starred;
    if (typeof body.liked === "boolean") patch.liked = body.liked;
    if (typeof body.read === "boolean") patch.read = body.read;
    if (body.status === "ignored") patch.hidden = true;
    else if (body.status === "active") patch.hidden = false;
    if (!Object.keys(patch).length) return c.json({ error: "nothing to update" }, 400);
    upsertUserState(userId, itemId, patch);
    // 写响应只回调用方自己的状态字段（审查必改第 8 条）：以前回整条 shape(row) + applyUserStates，
    // 于是「列表/详情里根本看不到这条」（软删、非 active、隐藏分类）的人也能从 PATCH 200 里读到全文。
    const state = get<{ hidden: number; starred: number; liked: number; read_at: string | null }>(
      "SELECT hidden, starred, liked, read_at FROM user_item_states WHERE user_id = ? AND item_id = ?",
      userId,
      itemId,
    );
    return c.json({
      ok: true,
      id: itemId,
      starred: state?.starred === 1,
      liked: state?.liked === 1,
      read: Boolean(state?.read_at),
      hidden: state?.hidden === 1,
    });
  });

  app.post("/api/me/items/batch", async (c) => {
    const userId = currentUserId(c);
    const body = await jsonObject<{ ids?: unknown; action?: unknown }>(c);
    if (!Array.isArray(body.ids) || !body.ids.length || typeof body.action !== "string" || !body.action) {
      return c.json({ error: "ids 与 action 必填" }, 400);
    }
    // P2-6：以前超限是 `slice(0, 200)` 之后照常执行并回 updated:200 —— 调用方以为 250 条全生效，
    // 实际后 50 条静默丢弃。上限本身保持 200（前端一页最多几十条，够用），但超限必须显式报错。
    if (body.ids.length > 200) return c.json({ error: "单次最多 200 条" }, 400);
    const ids = body.ids.filter((n) => Number.isInteger(n));
    if (!ids.length) return c.json({ updated: 0 });
    // 动作白名单先判，避免「非法动作也开了事务」；语义与以前逐条 if/else 完全一致。
    const ACTIONS = ["read", "unread", "like", "unlike", "ignore", "restore"] as const;
    if (!(ACTIONS as readonly string[]).includes(body.action)) return c.json({ error: "unsupported action" }, 400);
    // P2-6：先做存在性检查，把「条目不存在」变成确定的 404，而不是写一半再抛 FK 违例 500。
    // 去重后再比：重复 id 会被 UPSERT 幂等吃掉，不能因此误判成「缺条目」。
    const unique = [...new Set(ids)];
    const known = new Set(
      all<{ id: number }>(`SELECT id FROM items WHERE id IN (${unique.map(() => "?").join(",")})`, ...unique).map((r) => r.id),
    );
    const missing = unique.filter((itemId) => !known.has(itemId));
    if (missing.length) {
      return c.json({ error: `条目不存在：${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " 等" : ""}`, missing: missing.length }, 404);
    }
    // P2-6：整体包进 tx()。以前逐条 upsert，中途抛错时前面几条已写入、后面一条没写，
    // 非原子且状态不可预测。现在要么全成，要么整体回滚。
    tx(() => {
      for (const itemId of ids) {
        if (body.action === "read") upsertUserState(userId, itemId, { read: true });
        else if (body.action === "unread") upsertUserState(userId, itemId, { read: false });
        else if (body.action === "like") upsertUserState(userId, itemId, { liked: true });
        else if (body.action === "unlike") upsertUserState(userId, itemId, { liked: false });
        else if (body.action === "ignore") upsertUserState(userId, itemId, { hidden: true });
        else if (body.action === "restore") upsertUserState(userId, itemId, { hidden: false });
      }
    });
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
    // 存在性检查（与 /api/me/items/batch 同口径）：upsertUserState 的 INSERT 带 item_id 外键，
    // 客户端 localStorage 里的旧 id 早已被 retention 清掉时，以前会在 tx 里抛 FK 违例 →
    // 未捕获的 500（审查 R3-probe：import-guest 含不存在 id 返回 500）。
    // 这里去重后整批检查：本机数据只要有一条过期就明确 400 并说明，让前端提示「清理本机偏好后重试」，
    // 而不是把 500 当网络错误、反复重试同一份脏数据。
    const known = new Set(
      all<{ id: number }>(
        `SELECT id FROM items WHERE id IN (${[...new Set([...clean(body.hidden), ...clean(body.starred), ...clean(body.read)])].map(() => "?").join(",") || "NULL"})`,
        ...[...new Set([...clean(body.hidden), ...clean(body.starred), ...clean(body.read)])],
      ).map((r) => r.id),
    );
    const stale = [...new Set([...clean(body.hidden), ...clean(body.starred), ...clean(body.read)])].filter((id) => !known.has(id));
    if (stale.length) {
      return c.json(
        {
          error: `有 ${stale.length} 条本机偏好对应的条目已不存在（可能已被清理）：${stale.slice(0, 5).join(", ")}${stale.length > 5 ? " 等" : ""}。请清除本机偏好后重试`,
          stale: stale.length,
        },
        400,
      );
    }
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
