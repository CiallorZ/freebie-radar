/**
 * 频道（主页顶部的大类，URL 里的 `?preset=`）的唯一定义源。
 *
 * 以前「频道」的语义散在三处：taxonomy.ts 的分类白名单、channel-query.ts 的硬编码
 * 默认查询参数、App.tsx 的第三份 label + 图标。只把 tab 列表变成可配置、却漏掉查询
 * 默认值，新建频道就会「看起来加上了但不生效」；只改默认值却漏掉正向 category 收窄，
 * 新建频道就会「显示整站」。
 *
 * 现在把频道提升为一等数据：分类集合 + 显隐 + 顺序 + 栏目名口径，而查询口径由
 * `channelQueryDefaults` 从分类集合确定性地推导。前端与服务端共用这一份。
 *
 * 边界：这里只描述频道，不动 items.category 词表（见 shared/taxonomy.ts），也不含
 * codes/urgent/starred/hidden/review/all 这些固定视图——它们不是频道，不可配置。
 */
import { CATEGORY_KEYS, NEWS_CATEGORY_LABEL, categoryLabel, type Category } from "./taxonomy.ts";

export type ChannelLabelStyle = "category" | "news";

export type ChannelConfig = {
  key: string;
  label: string;
  categories: Category[];
  exclude: Category[];
  visible: boolean;
  order: number;
  labelStyle: ChannelLabelStyle;
};

/** 频道配置的加载状态：error 时前台与面板都必须停在只读/重试态，不能拿出厂频道冒充运行时配置。 */
export type ChannelLoadStatus = "loading" | "ready" | "error";

/** 只有成功读到运行时配置才允许改与保存；加载中 / 加载失败一律只读。 */
export function channelEditingAllowed(status: ChannelLoadStatus): boolean {
  return status === "ready";
}

/** 固定视图：由服务端逻辑决定，不是频道，不参与自定义。 */
export const FIXED_VIEW_KEYS = ["codes", "urgent", "starred", "hidden", "review", "all"] as const;

/** 固定视图自带的默认查询参数（与历史行为逐字节一致）。 */
export const FIXED_VIEW_DEFAULTS: Record<string, Record<string, string>> = {
  codes: { unexpired: "1", hasCodes: "1" },
  urgent: { expiring: "1" },
  starred: { starred: "1" },
  hidden: { status: "ignored" },
  // 待复核：AI 说是福利但没有任何可领取证据的条目，公开站按 status='active' 自动隐藏
  review: { status: "review" },
  all: { hideRejected: "1" },
};

/**
 * 出厂频道的默认查询参数（改动前就是这张表，逐条搬过来）。
 * 新建/改过分类的频道不走这张表，见 `channelQueryDefaults`。
 */
export const CHANNEL_DEFAULT_QUERY: Record<string, Record<string, string>> = {
  verified: { unexpired: "1", aiOnly: "1", kind: "freebie", obtain: "free,conditional", maxAgeDays: "7" },
  // 网盘频道按分类收，形态只该是福利/好价/资讯；opensource 与 news 混进来时
  // 会出现「开源项目」标签挂在网盘频道里（2026-11-24 修过一批），news 同理。
  pan: { unexpired: "1", hideRejected: "1", category: "pan,course", kind: "freebie,deal,info" },
  offline: { unexpired: "1", hideRejected: "1", category: "offline" },
  deal: { unexpired: "1", hideRejected: "1", kind: "deal" },
  opensource: { hideRejected: "1", kind: "opensource" },
  news: { hideRejected: "1", kind: "news" },
  info: { hideRejected: "1", kind: "info" },
  // 全部白嫖：今天就是「无默认筛选的全站流」，保持空对象
  free: {},
};

/** 真福利/白嫖频道的分类集合：网盘、网课、实物福利各有独立频道，不混进来。 */
export const FREEBIE_CATEGORY_KEYS: Category[] = [
  "ai", "software", "game", "cloud", "vps", "domain", "media", "design", "dev", "edu", "goods", "lottery", "invite", "opensource", "security", "hardware", "other",
];

/**
 * 出厂频道（8 条）。没有写入过 settings('channels') 时行为与改动前完全一致：
 * 查询参数由 `CHANNEL_DEFAULT_QUERY` 原样提供。
 * `free` 的 visible=false 只是「今天 tab 里没有它」，URL/API 仍按原样可用。
 */
export const DEFAULT_CHANNELS: ChannelConfig[] = [
  // 开源项目即使免费也归「开源」频道：真福利是「能领到的东西」，不是「能用的项目」。
  { key: "verified", label: "真福利", categories: FREEBIE_CATEGORY_KEYS, exclude: ["pan", "course", "offline", "lottery", "opensource"], visible: true, order: 0, labelStyle: "category" },
  { key: "free", label: "全部白嫖", categories: FREEBIE_CATEGORY_KEYS, exclude: [], visible: false, order: 1, labelStyle: "category" },
  { key: "offline", label: "实物福利", categories: ["offline"], exclude: [], visible: true, order: 2, labelStyle: "category" },
  { key: "news", label: "重要新闻", categories: ["finance", "tech", "stock", "news", "security", "other"], exclude: ["pan", "course"], visible: true, order: 3, labelStyle: "news" },
  // 标签沿用改动前 App.tsx 里那份 tab 文案（「开源项目」「黑五/好价」），而不是 taxonomy 里的简称
  // （「开源」「好价」）：合并成一份后以用户看惯的 tab 为准。推送规则面板曾按 taxonomy 的 label 渲染，
  // 所以「套用频道」按钮上的名字会跟着变，这是刻意对齐，不是回归。
  { key: "opensource", label: "开源项目", categories: ["ai", "dev", "opensource", "security", "cloud", "vps", "software", "tech", "design", "hardware", "edu", "other"], exclude: ["pan", "course"], visible: true, order: 4, labelStyle: "category" },
  { key: "deal", label: "黑五/好价", categories: ["vps", "carpool", "trade", "game", "software", "cloud", "domain", "ai", "media", "hardware", "goods", "design", "dev", "security", "edu", "other"], exclude: ["pan", "course"], visible: true, order: 5, labelStyle: "category" },
  { key: "info", label: "行业资讯", categories: ["finance", "stock", "tech", "ai", "dev", "hardware", "security", "cloud", "software", "game", "opensource", "design", "edu", "news", "goods", "other"], exclude: ["pan", "course"], visible: true, order: 6, labelStyle: "news" },
  { key: "pan", label: "网盘/网课", categories: ["pan", "course"], exclude: [], visible: true, order: 7, labelStyle: "category" },
];

const CHANNEL_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,23}$/;
const MAX_CHANNELS = 12;
const MAX_LABEL_LENGTH = 16;
const CHANNEL_FIELDS = new Set(["key", "label", "categories", "exclude", "visible", "order", "labelStyle"]);

const CATEGORY_KEY_SET: ReadonlySet<string> = new Set<string>(CATEGORY_KEYS);
const FIXED_VIEW_KEY_SET: ReadonlySet<string> = new Set<string>(FIXED_VIEW_KEYS);

export function cloneChannels(channels: ChannelConfig[]): ChannelConfig[] {
  return channels.map((ch) => ({ ...ch, categories: [...ch.categories], exclude: [...ch.exclude] }));
}

/** 可见频道，按 order 排序（order 由服务端按数组下标归一化写入）。 */
export function visibleChannels(channels: ChannelConfig[]): ChannelConfig[] {
  return channels.filter((ch) => ch.visible).slice().sort((a, b) => a.order - b.order);
}

export function channelByKey(channels: ChannelConfig[], key: string): ChannelConfig | undefined {
  return channels.find((ch) => ch.key === key);
}

/** 该频道要排除的分类（主页查询用它拼 excludeCategory，避免分类胶囊里出现点了没结果的项）。 */
export function channelExcluded(preset: string, channels: ChannelConfig[] = DEFAULT_CHANNELS): Category[] {
  return channelByKey(channels, preset)?.exclude ?? [];
}

/** preset 未知（如 codes / urgent / starred）时返回全部分类。 */
export function categoriesForPreset(preset: string, channels: ChannelConfig[] = DEFAULT_CHANNELS): string[] {
  const channel = channelByKey(channels, preset);
  if (!channel) return [...CATEGORY_KEYS];
  const excluded = new Set<string>(channel.exclude);
  return channel.categories.filter((key) => !excluded.has(key));
}

/** 栏目名口径：news 口径的频道用资讯栏目名（避免科技新闻显示成「AI 额度」）。 */
export function categoryLabelForPreset(category: string, preset: string, channels: ChannelConfig[] = DEFAULT_CHANNELS): string {
  if (channelByKey(channels, preset)?.labelStyle === "news") {
    return NEWS_CATEGORY_LABEL[category] ?? categoryLabel(category);
  }
  return categoryLabel(category);
}
function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((item) => set.has(item));
}

/**
 * 出厂频道且分类/排除都没被改过：查询口径与改动前逐字节一致，显式 category 也沿用旧行为。
 * 自建频道或改过分类的频道不算（见 `applyChannelQuery` 的收窄规则）。
 */
export function isFactoryChannel(ch: ChannelConfig): boolean {
  const factory = DEFAULT_CHANNELS.find((c) => c.key === ch.key);
  return factory !== undefined && sameSet(factory.categories, ch.categories) && sameSet(factory.exclude, ch.exclude);
}

/**
 * 频道 → 默认查询参数（唯一规则）。
 *
 * 1. 出厂且没动分类的频道：原样沿用 `CHANNEL_DEFAULT_QUERY`，零行为变化；
 * 2. 改过分类的出厂频道：保留形态/时效口径（真福利仍是 kind=freebie、近 7 天），
 *    但正向 category 按新集合重算，否则「把真福利缩到只要 AI」不会生效；
 * 3. 自建频道：未过期 + 隐藏审核拒绝 + 正向分类，等于 pan/offline/deal 的通用档，
 *    不会混进已过期与已判拒的条目。
 */
export function channelQueryDefaults(ch: ChannelConfig): Record<string, string> {
  const factory = DEFAULT_CHANNELS.find((c) => c.key === ch.key);
  const effective = ch.categories.filter((c) => !ch.exclude.includes(c));
  if (factory && isFactoryChannel(ch)) return { ...CHANNEL_DEFAULT_QUERY[ch.key] };
  const out: Record<string, string> = factory ? { ...CHANNEL_DEFAULT_QUERY[ch.key] } : { unexpired: "1", hideRejected: "1" };
  delete out.category;
  if (effective.length && effective.length < CATEGORY_KEYS.length) out.category = effective.join(",");
  return out;
}

/**
 * 逐项校验分类数组：先判类型，再判词表。
 * 不能对任意值拼 `String(item)` —— `{ toString: null }` 会在拼接时抛 TypeError，
 * 把「配置不合法」变成 500；非字符串一律当作 400 的具体错误。
 */
function readCategoryList(value: unknown, index: number, label: string): { ok: true; categories: Category[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) return { ok: false, error: label === "categories" ? `第 ${index} 个频道：至少选择 1 个分类` : `第 ${index} 个频道：排除分类格式不对` };
  const out: Category[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      return { ok: false, error: label === "categories" ? `第 ${index} 个频道：分类必须是字符串` : `第 ${index} 个频道：排除分类必须是字符串` };
    }
    if (!CATEGORY_KEY_SET.has(item)) {
      return { ok: false, error: label === "categories" ? `第 ${index} 个频道：分类「${item}」不存在` : `第 ${index} 个频道：排除分类「${item}」不存在` };
    }
    if (!out.includes(item as Category)) out.push(item as Category);
  }
  return { ok: true, categories: out };
}

/**
 * 校验并归一化整份频道配置。整份拒绝，绝不部分写入：
 * 写坏一个频道就把另外几个已经生效的改动一起回滚，比「写进去一半」好排查。
 * 客户端传来的 `order` 一律忽略并按数组下标重算（避免拖顺序后带上旧 order 把移动撤销）。
 */
export function validateChannels(input: unknown): { ok: true; channels: ChannelConfig[] } | { ok: false; error: string } {
  if (!Array.isArray(input) || input.length === 0) return { ok: false, error: "频道列表不能为空" };
  if (input.length > MAX_CHANNELS) return { ok: false, error: `频道数量最多 ${MAX_CHANNELS} 个` };

  const channels: ChannelConfig[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of input.entries()) {
    const n = index + 1;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: `第 ${n} 个频道：格式不对` };
    const channel = raw as Record<string, unknown>;

    const extra = Object.keys(channel).find((key) => !CHANNEL_FIELDS.has(key));
    if (extra) return { ok: false, error: `第 ${n} 个频道：不支持的字段「${extra}」` };

    const key = channel.key;
    if (typeof key !== "string" || !CHANNEL_KEY_PATTERN.test(key)) {
      return { ok: false, error: `第 ${n} 个频道：key 只能是小写字母、数字和连字符（1-24 位）` };
    }
    if (FIXED_VIEW_KEY_SET.has(key)) return { ok: false, error: `第 ${n} 个频道：key「${key}」与固定视图重名` };
    if (seen.has(key)) return { ok: false, error: `频道 key 重复：${key}` };
    seen.add(key);

    const label = typeof channel.label === "string" ? channel.label.trim() : "";
    if (!label) return { ok: false, error: `第 ${n} 个频道：标签不能为空` };
    if (label.length > MAX_LABEL_LENGTH) return { ok: false, error: `第 ${n} 个频道：标签最多 ${MAX_LABEL_LENGTH} 个字` };

    const categories = readCategoryList(channel.categories, n, "categories");
    if (!categories.ok) return categories;
    if (categories.categories.length === 0) return { ok: false, error: `第 ${n} 个频道：至少选择 1 个分类` };

    const exclude = readCategoryList(channel.exclude ?? [], n, "exclude");
    if (!exclude.ok) return exclude;

    if (!categories.categories.some((item) => !exclude.categories.includes(item))) {
      return { ok: false, error: `第 ${n} 个频道：包含分类与排除分类不能完全重叠` };
    }

    if (channel.visible !== undefined && typeof channel.visible !== "boolean") {
      return { ok: false, error: `第 ${n} 个频道：visible 必须是布尔值` };
    }

    const labelStyle = channel.labelStyle ?? "category";
    if (labelStyle !== "category" && labelStyle !== "news") {
      return { ok: false, error: `第 ${n} 个频道：labelStyle 只能是 category 或 news` };
    }

    channels.push({
      key,
      label,
      categories: categories.categories,
      exclude: exclude.categories,
      visible: channel.visible !== false,
      order: index,
      labelStyle,
    });
  }

  if (!channels.some((ch) => ch.visible)) return { ok: false, error: "至少保留 1 个可见频道" };
  return { ok: true, channels };
}
