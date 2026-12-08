import { all, dbRevision } from "./db.ts";

/**
 * P1 个性化重排：只读查库 + 纯计算，不写库、不动召回、不动打分。
 *
 * 曝光位置从 `user_push_logs.item_ids` 反推：一次推送里第 i 个条目就是第 i 位曝光（0 起）。
 * 行为来自 `user_item_states`（收藏 / 打开原文 / 关闭）。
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

/** 30 天半衰期：60 天前的信号只剩 1/4。 */
export function timeDecay(ageDays: number): number {
  return 0.5 ** (Math.max(0, ageDays) / HALF_LIFE_DAYS);
}

/** 位置权重：推送里越靠前权重越高（第 1 位 1.0、第 12 位 1/12）。 */
export function positionWeight(position: number): number {
  return 1 / (1 + Math.max(0, position));
}

/**
 * 一条状态行的行为权重：收藏 1.0 > 点赞 0.5 > 打开过原文 0.2 > 关闭 -0.5。
 * 「取最大值不叠加」：收藏的人多半也点开过，相加会把收藏虚增成 1.2，
 * 所以按上面的优先级取一个，未命中返回 0（不是 0 与负权重的 max）。
 */
export function behaviorWeight(state: { starred: number; liked?: number; read_at: string | null; hidden: number }): number {
  if (state.starred === 1) return STARRED_WEIGHT;
  if (state.liked === 1) return LIKED_WEIGHT;
  if (state.read_at) return READ_WEIGHT;
  if (state.hidden === 1) return HIDDEN_WEIGHT;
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

/** 按用户缓存：dbRevision 变了（有写入）或超过 TTL 就重算 */
const cache = new Map<number, CacheEntry>();

/** 测试与排查用：正常请求靠 dbRevision + TTL 自动失效。 */
export function clearPersonalizeCache(): void {
  cache.clear();
}

/**
 * 每个 category 的偏好倍数（0.85 ~ 1.15）。
 * 返回空 Map 表示「没有可用偏好」，调用方必须保持原顺序。
 */
export function buildCategoryMultipliers(userId: number, now = Date.now()): Map<string, number> {
  const revision = dbRevision();
  const hit = cache.get(userId);
  if (hit && hit.revision === revision && Date.now() - hit.at < CACHE_TTL_MS) return hit.multipliers;
  const multipliers = computeMultipliers(userId, now);
  cache.set(userId, { revision, at: Date.now(), multipliers });
  return multipliers;
}

function computeMultipliers(userId: number, now: number): Map<string, number> {
  const since = new Date(now - WINDOW_DAYS * DAY_MS).toISOString();
  const logs = all<{ item_ids: string; created_at: string }>(
    "SELECT item_ids, created_at FROM user_push_logs WHERE user_id = ? AND created_at >= ? ORDER BY created_at DESC",
    userId,
    since,
  );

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
  const behaviors = loadBehaviorWeights(userId, ids, now);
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

  const baseline = Math.max(totalSum / totalWeight, MIN_BASELINE);
  const multipliers = new Map<string, number>();
  let lowest = Infinity;
  let highest = -Infinity;
  for (const [category, acc] of stats) {
    if (acc.items.size < MIN_CATEGORY_ITEMS || acc.weight <= 0) continue;
    const ratio = acc.sum / acc.weight / baseline;
    if (!Number.isFinite(ratio)) continue;
    const multiplier = clampMultiplier(1 + (ratio - 1) * RATIO_DAMPING);
    lowest = Math.min(lowest, multiplier);
    highest = Math.max(highest, multiplier);
    // 恰好 1.0 不写进 Map：调用方把「缺失」和「1.0」当作同一件事
    if (Math.abs(multiplier - 1) > 1e-9) multipliers.set(category, multiplier);
  }
  // 所有类别的倍数相同时（例如全域同等偏好）没有区分度，返回空 Map 保持原顺序，
  // 否则「统一 ×1.15」也会把 sort=newest 的列表按分数重排一遍。
  if (!Number.isFinite(lowest) || highest - lowest < 1e-9) return new Map();
  return multipliers;
}

function clampMultiplier(value: number): number {
  return Math.min(MAX_MULTIPLIER, Math.max(MIN_MULTIPLIER, value));
}

/** 行为权重 × 行为时间衰减（用状态行的 updated_at 当行为发生时间）。 */
function loadBehaviorWeights(userId: number, ids: number[], now: number): Map<number, number> {
  const map = new Map<number, number>();
  for (const chunk of chunks(ids)) {
    const rows = all<{ item_id: number; starred: number; liked: number; read_at: string | null; hidden: number; updated_at: string }>(
      `SELECT item_id, starred, liked, read_at, hidden, updated_at FROM user_item_states
        WHERE user_id = ? AND item_id IN (${chunk.map(() => "?").join(",")})`,
      userId,
      ...chunk,
    );
    for (const row of rows) {
      const at = Date.parse(row.updated_at);
      const decay = Number.isFinite(at) ? timeDecay((now - at) / DAY_MS) : 1;
      map.set(row.item_id, behaviorWeight(row) * decay);
    }
  }
  return map;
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
