import { all, dbRevision } from "./db.ts";

/**
 * P1 个性化重排：只读查库 + 纯计算，不写库、不动召回、不动打分。
 *
 * 曝光位置从 `user_push_logs.item_ids` 反推：一次推送里第 i 个条目就是第 i 位曝光（0 起）。
 * 行为来自两处，按站点形态与登录态取：
 *   公开站 → user_item_states（收藏 / 点赞 / 打开原文 / 关闭）；
 *   自建站 → 未登录时是 items 全局列，已登录时是「items 全局列 ∪ 该用户的 user_item_states」
 *            （写侧按登录态分流，读侧必须并集，否则匿名期的偏好一登录就丢；
 *             并集必须**按字段**合并，不能整行取一侧——理由见 mergeBehaviorRows 的注释）。
 *
 * 没有任何行为或曝光样本太少的用户算不出偏好，返回空 Map —— 调用方据此保持原顺序，
 * 这是「默认关闭 / 未登录 / 无行为时逐条一致」的保证。
 */

const DAY_MS = 86_400_000;
/** 只用最近 60 天的推送日志算偏好：更早的曝光与当前兴趣关联太弱 */
const WINDOW_DAYS = 60;
/** 行为与曝光统一 30 天半衰期 */
const HALF_LIFE_DAYS = 30;
/** 缓存 TTL：正常请求不会每秒重扫一遍推送日志 */
const CACHE_TTL_MS = 60_000;
/** 去重后曝光条目不足这个数就认为样本太少，不做个性化（冷启动抖动） */
const MIN_EXPOSURE_ITEMS = 20;
/** 单个分类的去重曝光样本不足这个数时该分类保持 1.0 */
const MIN_CATEGORY_ITEMS = 5;
/** 倍数钳制区间：个人偏好只允许微调排序，不能把列表翻个底朝天 */
export const MIN_MULTIPLIER = 0.85;
export const MAX_MULTIPLIER = 1.15;
/**
 * 比值到倍数的阻尼。pref 是 0~1 量级的小数，直接拿 ratio 当倍数会立刻撞上下限
 * （±15% 的区间就失去区分度），折半后常见比值仍落在区间内。
 */
const RATIO_DAMPING = 0.5;
/** 全局加权平均非正时的分母兜底：否则「被关闭多的分类」会因符号翻转被抬高 */
const MIN_BASELINE = 0.01;
const STARRED_WEIGHT = 1;
const LIKED_WEIGHT = 0.5;
const READ_WEIGHT = 0.2;
const HIDDEN_WEIGHT = -0.5;
/** SQLite 单条语句的参数上限远大于此，分块只是避免极端用户把 IN 列表撑爆 */
const MAX_IN_PARAMS = 400;

/**
 * 自建站（selfhost）没有登录用户，个人状态落在 items 全局列上，
 * 也没有个人推送日志。用 0 当哨兵 userId，让两种站点形态共用同一套计算：
 *   行为源：items（starred / liked / read_at / status）
 *   曝光源：digests（全局日报，item_ids 同样是有序 JSON）
 * 公开站仍然走 user_item_states / user_push_logs，互不影响。
 *
 * 自建站一旦开了登录，写侧会按「有没有登录」分流：匿名期 PATCH 写 items 全局列，
 * 登录后写 /api/me → user_item_states。所以自建站 + 真实 userId 的行为源是两处的并集
 * （见 loadBehaviorWeights）；哨兵 0 只读 items，公开站只读 user_item_states。
 *
 * 为什么哨兵取 0 是安全的（而不是碰巧）：users 的建表 DDL 带 `CHECK (id > 0)`（src/server/db.ts
 * 的 v28 建表与 v41/v44 的 users 重建两处），所以**真实用户 id 不可能为 0**，哨兵不会与任何
 * 真实用户撞键、串台 —— 靠约束保证不可达，不依赖「AUTOINCREMENT 从 1 起」这个 schema 实现细节
 * （后者只是不自增 0，显式 `INSERT ... id = 0` 照样写得进去；审查 P2-d 实测过一次）。
 * 范围说明：约束随建表 DDL 落地，新库与跑过 users 重建（v41/v44）的库都带上；
 * 在加约束之前建好、且结构完好因此没被重建的老库，要等下一次重建才会有。
 * 之所以不把哨兵换成负数：会牵动 routes.ts 与一大片测试，收益只有「少一条 CHECK」。
 */
export const SELFHOST_USER_ID = 0;

/** 是否为自建模式的哨兵 userId。 */
function isSelfhost(userId: number): boolean {
  return userId === SELFHOST_USER_ID;
}

/** 30 天半衰期：60 天前的信号只剩 1/4。 */
export function timeDecay(ageDays: number): number {
  return 0.5 ** (Math.max(0, ageDays) / HALF_LIFE_DAYS);
}

/** 位置权重：推送里越靠前权重越高。position 从 0 起：第 1 位 1.0、第 12 位（position=11）1/12。 */
export function positionWeight(position: number): number {
  return 1 / (1 + Math.max(0, position));
}

/**
 * 一条状态行的行为权重：收藏 1.0 > 点赞 0.5 > 关闭 -0.5 > 打开过原文 0.2。
 * 「取最大值不叠加」：收藏的人多半也点开过，相加会把收藏虚增成 1.2，
 * 所以按上面的优先级只取一个，未命中返回 0。
 *
 * 注意这不是「取最大值」：关闭(-0.5) 排在打开(+0.2) 之前，是**否决位**——
 * 先点开、再关掉是最常见的负反馈路径，若让 read 先命中，这类条目会白拿 +0.2，
 * 偏好方向整个反转，用户明确表示不想要的分类反而被抬到上限。
 */
export function behaviorWeight(state: { starred: number; liked?: number; read_at: string | null; hidden: number }): number {
  if (state.starred === 1) return STARRED_WEIGHT;
  if (state.liked === 1) return LIKED_WEIGHT;
  if (state.hidden === 1) return HIDDEN_WEIGHT;
  if (state.read_at) return READ_WEIGHT;
  return 0;
}

/**
 * 解析一次推送的 item_ids。
 * 同一次推送里重复的条目（攒批重试时出现过）按「保留首次出现的位置」处理：
 * 后面的重复既不算独立曝光，也不能占位，否则同一条会被位置权重加两次。
 */
export function parseExposureIds(raw: string): number[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<number>();
  const ids: number[] = [];
  for (const value of parsed) {
    const id = typeof value === "number" ? value : Number(value);
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

type CacheEntry = { revision: string; at: number; multipliers: Map<string, number> };

/**
 * 缓存键 = 两个口径维度的**元组**：userId × 是否允许日报回落（即曝光源口径）。
 * 同一个 userId 在不同口径下算出来的是两套倍数（自建站会回落到 digests），
 * 不能共用条目，否则先算的那个会把结果借给另一个。
 *
 * 为什么不是字符串拼接：`${userId}:${flag ? "fallback" : "push"}` 这种写法把「维度」压成一个
 * 无类型的字符串，将来加第三个口径维度时只要忘了拼进去，两个不同口径就会落到同一个键上
 * 而**没有任何编译错误**（审查 P2-c）。用会类型检查的元组后，维度是键的一部分、加参数必须改
 * 键构造函数本身；再往内层加维度也只需要动 buildCacheKey 一处。
 * 失效语义不变：仍是 dbRevision + CACHE_TTL_MS（见 buildCategoryMultipliers）。
 */
const cache = new Map<string, CacheEntry>();

/**
 * 构造缓存键（单点，只此一处拼键）。
 *
 * 用 JSON 序列化数组当键：它对分隔符与类型都无歧义（`JSON.stringify([0, false])` 与
 * `JSON.stringify([0, "false"])` 不同），比手写分隔符安全；参数表由类型系统约束，
 * 加维度 = 改这一个函数 + 调用点，漏维度会变成编译错误而不是静默命中错误的条目。
 */
function buildCacheKey(userId: number, allowDigestFallback: boolean): string {
  return JSON.stringify([userId, allowDigestFallback] satisfies [number, boolean]);
}

/** 测试与排查用：正常请求靠 dbRevision + TTL 自动失效。 */
export function clearPersonalizeCache(): void {
  cache.clear();
}

/**
 * 每个 category 的偏好倍数（0.85 ~ 1.15）。
 * 返回空 Map 表示「没有可用偏好」，调用方必须保持原顺序。
 *
 * @param allowDigestFallback 个人推送日志为空时，是否回落到全局日报。
 *   自建站传 true：它跑的是全局日报，从不写 user_push_logs；
 *   即使自建站开了登录，登录用户也不会有个人推送日志，不回落到 digests 就永远算不出偏好。
 *   公开站传 false（默认）：公开站的个性化燃料就是个人推送，没有就是没有。
 *   哨兵 userId(0) 恒用 digests，与此参数无关。
 *   行为源由「站点形态 + userId」决定，站点形态就用本参数判定（调用方 selfhost 传 true）：
 *     哨兵 0          → items 全局列
 *     自建站 + 真实 id → items 全局列 ∪ 该用户 user_item_states
 *     公开站 + 真实 id → 该用户 user_item_states
 */
export function buildCategoryMultipliers(
  userId: number,
  now = Date.now(),
  allowDigestFallback = isSelfhost(userId),
): Map<string, number> {
  const revision = dbRevision();
  const key = buildCacheKey(userId, allowDigestFallback);
  const hit = cache.get(key);
  if (hit && hit.revision === revision && Date.now() - hit.at < CACHE_TTL_MS) return hit.multipliers;
  const multipliers = computeMultipliers(userId, now, allowDigestFallback);
  cache.set(key, { revision, at: Date.now(), multipliers });
  return multipliers;
}

function computeMultipliers(userId: number, now: number, allowDigestFallback: boolean): Map<string, number> {
  const since = new Date(now - WINDOW_DAYS * DAY_MS).toISOString();
  // 首页：个人推送日志（公开站唯一口径）。
  // 自建站的哨兵没有个人日志，登录用户也通常没有——这两种情况才回落到全局日报。
  const recentDigests = () =>
    all<{ item_ids: string; created_at: string }>(
      "SELECT item_ids, created_at FROM digests WHERE (kind IS NULL OR kind = 'daily') AND created_at >= ? ORDER BY created_at DESC",
      since,
    );
  let logs = isSelfhost(userId)
    ? recentDigests()
    : all<{ item_ids: string; created_at: string }>(
        "SELECT item_ids, created_at FROM user_push_logs WHERE user_id = ? AND created_at >= ? ORDER BY created_at DESC",
        userId,
        since,
      );
  if (!logs.length && allowDigestFallback && !isSelfhost(userId)) logs = recentDigests();

  const exposures: { itemId: number; weight: number }[] = [];
  const exposed = new Set<number>();
  for (const log of logs) {
    const ids = parseExposureIds(log.item_ids);
    if (!ids.length) continue; // 摘要类日志 item_ids 为空，没有位置信息
    const at = Date.parse(log.created_at);
    const decay = timeDecay(Number.isFinite(at) ? (now - at) / DAY_MS : 0);
    ids.forEach((itemId, position) => {
      exposures.push({ itemId, weight: positionWeight(position) * decay });
      exposed.add(itemId);
    });
  }
  if (exposed.size < MIN_EXPOSURE_ITEMS) return new Map();

  const ids = [...exposed];
  // 自建站的站点形态就是 allowDigestFallback=true（routes 在 selfhost 下传 true），
  // 这里不新增站点参数：加参数要改 routes.ts，与并行的改动撞车。
  const behaviors = loadBehaviorWeights(userId, ids, now, isSelfhost(userId) || allowDigestFallback);
  const categories = loadCategories(ids);

  type Acc = { sum: number; weight: number; items: Set<number> };
  const stats = new Map<string, Acc>();
  let totalSum = 0;
  let totalWeight = 0;
  for (const exposure of exposures) {
    const category = categories.get(exposure.itemId);
    if (!category) continue; // 已删除 / 没有分类的条目不计入任何类别
    totalSum += (behaviors.get(exposure.itemId) ?? 0) * exposure.weight;
    totalWeight += exposure.weight;
    const acc = stats.get(category) ?? { sum: 0, weight: 0, items: new Set<number>() };
    acc.sum += (behaviors.get(exposure.itemId) ?? 0) * exposure.weight;
    acc.weight += exposure.weight;
    acc.items.add(exposure.itemId);
    stats.set(category, acc);
  }
  if (totalWeight <= 0) return new Map();
  // 一条行为都没有（只有曝光）时所有倍数会被压成同一个下限，那不是偏好而是噪声：
  // 直接返回空 Map，保证「无行为用户」与改动前逐条一致。
  if (totalSum === 0) return new Map();

  const means = new Map<string, number>();
  let maxMagnitude = 0;
  for (const [category, acc] of stats) {
    if (acc.items.size < MIN_CATEGORY_ITEMS || acc.weight <= 0) continue;
    const mean = acc.sum / acc.weight;
    if (!Number.isFinite(mean)) continue;
    means.set(category, mean);
    maxMagnitude = Math.max(maxMagnitude, Math.abs(mean));
  }
  if (!means.size || maxMagnitude <= 0) return new Map();

  /**
   * 正负两半用不同的参照：
   * - 有正行为时沿用「比值」口径（偏好 / 全局加权均值），保持既有标定与数值不变；
   * - 只有负反馈时（自建站最常见的用法：关掉不想看的分类）全局均值是负数，
   *   再用它当分母会让所有分类一起撞下限、被「无区分度」判空，个性化静默失效。
   *   这一支改用「最强烈的那个信号」当量纲：最强的负反馈落在下限，零行为停在 1.0。
   *
   * ⚠️ 已知缺陷（审查 P2-a/P2-b，**保持现状不动**）：这两支的 baseline **不是同一个量纲**，
   * 切换点附近不连续。改它等于改数值标定（会动到既有调参），所以这里只承认、不修。
   *
   * 实测（tests/personalize.test.ts 里标题以「R1：」开头的三条用例钉住的就是下面这几条，改标定会让它们红）：
   *   1) 无区分度 → 突变出倍数：单分类 24 条点赞（只有曝光、一类行为）返回**空 Map**；
   *      只再加 **1 个**全关闭分类（12 条 ignored）后，正反馈分类直接从「无」变成 **1.1500**（撞上限）
   *      并留在 1.15 —— 同一批正反馈数据，倍数集合被另一类的出现从 ∅ 掀到上限。
   *   2) 走同一支也会跳：收藏档(12) + 零行为分类(12) + 全关闭分类(12)，收藏发生时间 29 天前 →
   *      零行为分类 = 0.85；把发生时间挪到 31 天前（收藏的衰减让 globalMean 跨到负数侧）→
   *      零行为分类变 **1.00**（从 Map 里消失）。同一份数据、只差 2 天的衰减，零行为分类的倍数断了 0.15。
   *   3) 量纲来源也不同：正支 baseline = max(globalMean, 0.01)（比值口径，通常 ≪ 各分类均值），
   *      负支 baseline = maxMagnitude（= 最强的那一个分类均值，约等于钳制区间的半径）。
   *      所以 globalMean 跨零时，分母会从 ~1e-2 量级跳到 maxMagnitude 量级。
   *
   * 结论：断点两侧都是合法输出（空 Map / 钳到区间端点），调用方不会崩，只是「同一批数据换个
   * 邻居分类就换了个倍数」。真要修得重做标定（例如统一成 maxMagnitude，或让正支也用绝对量纲），
   * 那是另一个 issue；在那之前动这里的数字，必须先改 tests/personalize.test.ts 里的 R1 用例。
   */
  const globalMean = totalSum / totalWeight;
  const positive = globalMean > 0;
  const baseline = positive ? Math.max(globalMean, MIN_BASELINE) : maxMagnitude;
  const multipliers = new Map<string, number>();
  // 没有进入 means 的分类（样本不足 5 条）保持 1.0，必须计入区分度判断，
  // 否则「只有一个分类达标」会被误判成「全部相同」而返回空 Map。
  let lowest = 1;
  let highest = 1;
  for (const [category, mean] of means) {
    const ratio = mean / baseline;
    // 正半区：ratio=1 是「和全局一样」→ 1.0；负半区：ratio 已经是 ≤0，直接用 1 + ratio*damping
    const multiplier = clampMultiplier(positive ? 1 + (ratio - 1) * RATIO_DAMPING : 1 + ratio * RATIO_DAMPING);
    lowest = Math.min(lowest, multiplier);
    highest = Math.max(highest, multiplier);
    // 恰好 1.0 不写进 Map：调用方把「缺失」和「1.0」当作同一件事
    if (Math.abs(multiplier - 1) > 1e-9) multipliers.set(category, multiplier);
  }
  // 所有类别的倍数相同时（例如全域同等偏好）没有区分度，返回空 Map 保持原顺序，
  // 否则「统一 ×1.15」也会把 sort=newest 的列表按分数重排一遍。
  if (highest - lowest < 1e-9) return new Map();
  return multipliers;
}

function clampMultiplier(value: number): number {
  return Math.min(MAX_MULTIPLIER, Math.max(MIN_MULTIPLIER, value));
}

type BehaviorRow = {
  item_id: number;
  starred: number;
  liked: number;
  read_at: string | null;
  hidden: number;
  updated_at: string | null;
};

/**
 * items 全局列上的「个人状态」——自建站未登录时的唯一行为源，登录后仍要并进来。
 *
 * hidden 的语义是「用户自己关掉的」，所以必须同时满足 status='ignored' 与 ignored_at 非空：
 * AI 审核队列也会把 status 置 ignored，但**不写 ignored_at**（enrich/ai-queue.ts 的
 * review → ignored 分支），那是机器的噪音判定、不是用户负反馈。只看 status 会让
 * 「用户什么都没做」变成整个分类被打到 0.85 下限。
 *
 * ⚠️ 上面这条判据有一个必须正视的副作用（审查 P0-A）：v43 加 ignored_at 列时**不补齐历史行**，
 * 所以从 v42 及更早升级上来的库里，「用户亲手关掉」的条目 ignored_at 是 NULL —— 它们既不计负反馈，
 * 又因为 read_at 有值（「先点开再关掉」是关闭的常见路径）掉进 read 档拿 +0.2 的**正反馈**。
 * 实测（本文件被 reviews 复现）：被反复关闭的分类 1.15、从未碰过的分类 0.85，方向完全反转。
 * personalize.ts 这一侧能做的是「不让关闭的条目借用 read_at」：
 *   - read_at 列对 status='ignored' 一律投影成 NULL（关闭是否决位，读过不算）；
 *   - 行为时间也只认 ignored_at，没有就留 NULL → behaviorOf 取 decay=1 乘 0 权重 = 中性。
 * 于是老库的历史关闭退化成「无行为」（0），比 +0.2 安全一个数量级，但**拿不回真正的负反馈**。
 * 根治要一条只在升级时跑一次的迁移回填（db.ts，另案）：
 *   UPDATE items SET ignored_at = COALESCE(read_at, first_seen_at)
 *    WHERE status = 'ignored' AND ignored_at IS NULL;
 * 回填后这些行自动走 ignored 档变成 -0.5。在回填落地前，本文件的策略是「宁可不给反馈，也不给错方向的反馈」。
 *
 * 行为时间的三级兜底在收藏/点赞与关闭两档之间**刻意不对称**：
 *   收藏 / 点赞是正反馈，*_at 为 NULL 时借用 read_at 等于把证据往「更新」的方向解释，
 *   对正反馈有利 → 保留 COALESCE(starred_at|liked_at, read_at, first_seen_at)。
 *   关闭是负反馈，老库（v43 之前 ignored_at 全 NULL）上若同样借用 read_at，
 *   「一个月前读过、昨天关掉」会被当成一个月前关的：衰减变弱、负反馈被放大。
 *   而「先点开再关掉」恰恰是关闭的常见路径、read_at 几乎一定非空，
 *   所以 ignored 档只认 ignored_at，没有就留空（不借用 read_at、也不拿 first_seen_at 顶替，
 *   那只会把「刚关闭」伪装成「很久以前关闭」，等于凭空削弱负反馈）。
 * 顺序必须与 behaviorWeight 的优先级逐档一致（收藏 > 点赞 > 关闭 > 打开），
 * 否则「既收藏又关闭」的条目会拿到收藏的权重、却按关闭的时间衰减。
 */
const ITEM_BEHAVIOR_SQL = `SELECT id AS item_id, starred, liked,
        CASE WHEN status = 'ignored' THEN NULL ELSE read_at END AS read_at,
        CASE WHEN status = 'ignored' AND ignored_at IS NOT NULL THEN 1 ELSE 0 END AS hidden,
        CASE WHEN starred = 1 THEN COALESCE(starred_at, items.read_at, first_seen_at)
             WHEN liked = 1 THEN COALESCE(liked_at, items.read_at, first_seen_at)
             WHEN status = 'ignored' THEN ignored_at
             ELSE read_at END AS updated_at
   FROM items WHERE id IN`;

/** user_item_states 的列口径必须与 BehaviorRow 一致（多取少取都会让并集与映射错位）。 */
const STATE_BEHAVIOR_SQL = "SELECT item_id, starred, liked, read_at, hidden, updated_at FROM user_item_states";

/** 状态行 → 权重 × 时间衰减（behaviorWeight 里正反馈已压过 hidden，见其注释）。 */
function behaviorOf(row: BehaviorRow, now: number): number {
  const at = Date.parse(row.updated_at ?? "");
  const decay = Number.isFinite(at) ? timeDecay((now - at) / DAY_MS) : 1;
  return behaviorWeight(row) * decay;
}

/**
 * 行为权重 × 行为时间衰减（按「命中哪一档就用那一档的时间戳」，见 ITEM_BEHAVIOR_SQL）。
 *
 * @param selfhost 站点是否自建模式。用 allowDigestFallback 判定（routes 在 selfhost 下传 true），
 *   不新增站点参数——那要改 routes.ts，会和并行改动撞车。粒度上比原来的「userId === 0」
 *   多覆盖一种形态：自建站 + 真实 userId。
 *   自建站 + 真实 userId 必须取并集：写侧按登录态分流（匿名期 PATCH 落 items 全局列，
 *   登录后落 /api/me → user_item_states），读侧只读一套会让匿名期偏好一登录就全丢。
 *   公开站（selfhost=false）只读 user_item_states，行为与改动前逐字节一致。
 *
 * 并集裁决（同一 item 两处都有状态）：**按字段合并**，不是整行取一侧。
 *
 * 为什么不能整行取一侧（审查 P0-B）：routes.ts 的 upsertUserState 是「读-改-写全字段」——
 * 登录后对该条目做**任何**一个动作（标已读、打开原文触发的 read:true、点赞）都会写出完整一行，
 * 其中 starred=0 / liked=0 只是该用户行此前不存在的默认值，**不是「用户取消了匿名期的收藏」**。
 * 整行取用户侧会把匿名期真正攒下的 starred/liked 整批丢弃：实测一键「全部标已读」后
 * 倍数从 [fav 1.15, plain 0.85] 变成空 Map，即个性化彻底归零。
 *
 * 合并规则（两步）：
 *   1. 用户侧**有明确动作证据**（starred=1 / liked=1 / hidden=1）→ 整行以用户侧为准。
 *      这是既有裁决：两处冲突时用户的意图更新、更精确（tests/personalize.test.ts 的
 *      sh-union-conflict 用例钉住「登录后关闭过的分类必须降权」）。
 *   2. 用户侧只有 read_at（或整行全 0）→ 这一行无法证明用户对收藏/点赞/关闭做过任何事，
 *      按字段取「有证据的那一侧」：布尔量 OR、read_at 取更晚的那次阅读。
 *      时间戳跟着「提供这一档的那一侧」走，不会出现「拿 A 的权重、按 B 的时间衰减」。
 *
 * ⚠️ 已知边界（无法在 personalize.ts 内根治）：user_item_states 没有 per-field 时间戳/标记，
 * 所以「用户明确取消收藏」与「用户只是标了已读」在库里都是 starred=0。规则 2 选择保留匿名期
 * 的 1，代价是「匿名期收藏过、登录后又取消收藏」时那条收藏信号会残留（影响仅限 0.85~1.15 的
 * 重排权重）。根治要给 user_item_states 加 starred_at / liked_at / hidden_at（三态）。
 */
function loadBehaviorWeights(userId: number, ids: number[], now: number, selfhost: boolean): Map<number, number> {
  // 纯 items 口径：自建站未登录（哨兵 0）。公开站的哨兵不可达（routes 只在自己站传），保险起见也不并。
  const readItems = isSelfhost(userId) || selfhost;
  const readStates = !isSelfhost(userId);
  const itemsRows = new Map<number, BehaviorRow>();
  const stateRows = new Map<number, BehaviorRow>();
  for (const chunk of chunks(ids)) {
    const marks = chunk.map(() => "?").join(",");
    if (readItems) {
      for (const row of all<BehaviorRow>(`${ITEM_BEHAVIOR_SQL} (${marks})`, ...chunk)) itemsRows.set(row.item_id, row);
    }
    if (readStates) {
      for (const row of all<BehaviorRow>(`${STATE_BEHAVIOR_SQL} WHERE user_id = ? AND item_id IN (${marks})`, userId, ...chunk)) {
        stateRows.set(row.item_id, row);
      }
    }
  }
  const map = new Map<number, number>();
  // 两处都有状态的 item 只会出现在「自建站 + 真实 userId」这一支（其余形态只有一侧非空）：
  // 匿名期写 items 全局列，登录后写 user_item_states，两段历史都要算进偏好（审查 P1-4），
  // 但裁决必须**按字段**做，不能整行取一侧（审查 P0-B，理由见 mergeBehaviorRows）。
  for (const itemId of new Set([...itemsRows.keys(), ...stateRows.keys()])) {
    map.set(itemId, behaviorOf(mergeBehaviorRows(itemsRows.get(itemId), stateRows.get(itemId)), now));
  }
  return map;
}

/** 用户侧是否留下了「我确实做过这个动作」的证据（而不是 upsert 补出来的默认 0）。 */
function hasExplicitAction(row: BehaviorRow): boolean {
  return row.starred === 1 || row.liked === 1 || row.hidden === 1;
}

/** 一行命中 behaviorWeight 的哪一档（顺序必须与 behaviorWeight 一致）。 */
function tierOf(row: BehaviorRow): "starred" | "liked" | "hidden" | "read" | "none" {
  if (row.starred === 1) return "starred";
  if (row.liked === 1) return "liked";
  if (row.hidden === 1) return "hidden";
  if (row.read_at) return "read";
  return "none";
}

/**
 * 并集裁决 —— 两处状态合并成一行（审查 P0-B）。
 *
 * 规则 1（原有语义，保持不变）：用户侧**有明确动作证据**（starred=1 / liked=1 / hidden=1）时
 * 整行以用户侧为准。同一条目两处冲突时用户的意图更新、更精确
 * （tests/personalize.test.ts 的 sh-union-conflict 用例钉住「登录后关闭过的分类必须降权」）。
 *
 * 规则 2：用户侧只有「读过」或整行全 0 时，按字段合并。触发场景就是 P0-B 的实测形态：
 * 登录后点一次「本页全部标为已读」/ 打开一次原文，routes 的 upsertUserState 会写出
 * 一整行 hidden=0, starred=0, liked=0, read_at=now —— 那些 0 不是用户的取消动作，
 * 只是「该用户行此前不存在」的默认值。整行取它会丢掉匿名期攒下的收藏/点赞/关闭
 * （实测倍数从 [fav 1.15, plain 0.85] 变空 Map）。
 *
 * 合并口径（逐档，顺序与 behaviorWeight 一致）：
 *   starred / liked / hidden：OR（任一侧为 1 即为 1）。「0」无法区分「没做过」与「取消过」，
 *     而匿名侧的 1 是明确证据，按「有证据的一侧胜出」保留它；
 *   read_at：取更晚的一次阅读（两侧都只是「打开过原文」的弱证据，取新的是对正反馈有利的方向）；
 *   updated_at：必须跟着**提供权重那一档**的那一侧走 —— 命中正反馈档就取该档所在行的时间，
 *     hidden 档取关闭那一行的 ignored_at，read 档用合并后的 read_at。绝不拿 A 的权重配 B 的时间。
 */
function mergeBehaviorRows(itemRow: BehaviorRow | undefined, userRow: BehaviorRow | undefined): BehaviorRow {
  if (!userRow) return itemRow!;
  if (!itemRow) return userRow;
  if (hasExplicitAction(userRow)) return userRow;

  const merged: BehaviorRow = {
    item_id: itemRow.item_id,
    starred: itemRow.starred === 1 || userRow.starred === 1 ? 1 : 0,
    liked: itemRow.liked === 1 || userRow.liked === 1 ? 1 : 0,
    hidden: itemRow.hidden === 1 || userRow.hidden === 1 ? 1 : 0,
    read_at: laterTimestamp(itemRow.read_at, userRow.read_at),
    updated_at: null,
  };
  // 合并后命中哪一档，时间戳就只从「该档为 1 的行」里取（两处都命中时取更晚的一次）。
  // read 档没有独立时间戳列，用合并后的 read_at；none 档权重是 0，时间无关紧要。
  const tier = tierOf(merged);
  const providers =
    tier === "starred" || tier === "liked" || tier === "hidden"
      ? [itemRow, userRow].filter((row) => tierOf(row) === tier)
      : [];
  merged.updated_at = providers.length ? laterTimestamp(...providers.map((row) => row.updated_at)) : merged.read_at;
  return merged;
}

/** 取两个 ISO 时间戳里更晚的一个；空值让位；都为空返回 null（behaviorOf 会当成不衰减）。 */
function laterTimestamp(...values: (string | null | undefined)[]): string | null {
  let best: string | null = null;
  let bestAt = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (!value) continue;
    const at = Date.parse(value);
    if (!Number.isFinite(at) || at <= bestAt) continue;
    best = value;
    bestAt = at;
  }
  return best;
}

function loadCategories(ids: number[]): Map<number, string> {
  const map = new Map<number, string>();
  for (const chunk of chunks(ids)) {
    const rows = all<{ id: number; category: string | null }>(
      `SELECT id, category FROM items WHERE id IN (${chunk.map(() => "?").join(",")})`,
      ...chunk,
    );
    for (const row of rows) if (row.category) map.set(row.id, row.category);
  }
  return map;
}

function* chunks<T>(items: readonly T[], size = MAX_IN_PARAMS): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

export type PersonalizeKey = { category?: string | null; score: number };

/**
 * 按 score × 偏好倍数稳定重排。
 *
 * - 没有任何条目拿到 ≠ 1 的倍数时原样返回：默认关闭 / 未登录 / 无行为用户的结果必须与改动前
 *   逐条一致。否则 sort=newest 的列表会被「按分数重排」偷偷换掉顺序，这是回归红线。
 * - 相等（含同为 1.0）时用原始下标兜底，保证排序稳定。
 */
export function reorderByPreference<T>(
  items: readonly T[],
  multipliers: ReadonlyMap<string, number>,
  key: (item: T) => PersonalizeKey,
): T[] {
  if (items.length < 2 || multipliers.size === 0) return items.slice();
  const weighted = items.map((item, index) => {
    const { category, score } = key(item);
    const multiplier = (category ? multipliers.get(category) : undefined) ?? 1;
    return { item, index, value: score * multiplier, changed: multiplier !== 1 };
  });
  if (!weighted.some((entry) => entry.changed)) return items.slice();
  weighted.sort((a, b) => b.value - a.value || a.index - b.index);
  return weighted.map((entry) => entry.item);
}
