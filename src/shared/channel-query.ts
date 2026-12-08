import { DEFAULT_CHANNELS, FIXED_VIEW_DEFAULTS, categoriesForPreset, channelByKey, channelQueryDefaults, isFactoryChannel, type ChannelConfig } from "./channels.ts";

/**
 * 显式 category 与频道生效分类没有交集时的占位值：让查询命中 0 条。
 * 既不能退回频道默认集合（那会显示用户没要的内容），也不能干脆不加筛选（退化成整站流）。
 * 分类词表全是小写字母，这个值不可能与真实分类重名。
 */
export const NO_CATEGORY_MATCH = "__none__";

/**
 * Shared by API, exports and RSS. Explicit selectors can narrow a channel, never evade its exclusions.
 *
 * 频道默认值不在这里手写：由 `shared/channels.ts` 的 `channelQueryDefaults` 从频道的分类集合推导，
 * 所以站点设置里改过分类/新建的频道，网页、导出与 RSS 会一起换口径。
 */
export function applyChannelQuery(
  input: Record<string, string | undefined>,
  channels: ChannelConfig[] = DEFAULT_CHANNELS,
): Record<string, string | undefined> {
  const q = { ...input };
  // 空/纯空白的 category= 按「没传」处理：否则它会以「已定义」的身份挡住频道默认分类
  // （下面的默认值只在 undefined 时才填），于是显式空值反而放宽成「不过滤」，AI 频道混进 cloud。
  if (q.category !== undefined && q.category.split(",").every((part) => !part.trim())) delete q.category;
  const preset = q.preset ?? "";
  const channel = channelByKey(channels, preset);
  const defaults = channel ? channelQueryDefaults(channel) : (FIXED_VIEW_DEFAULTS[preset] ?? {});
  for (const [key, value] of Object.entries(defaults)) {
    if (q[key] === undefined) q[key] = value;
  }
  const excluded = [...new Set([...(channel?.exclude ?? []), ...(q.excludeCategory ?? "").split(",").filter(Boolean)])];

  // 自建频道或改过分类的频道：显式 category 只能收窄，不能越过 `categories − exclude`。
  // 旧 RSS/导出链接里带的是改分类之前的分类集合，交集为空时命中 0 条，而不是退化成整站流。
  // 出厂且没动分类的频道保持旧行为（显式筛选可越界），不改变历史链接的结果。
  if (channel && !isFactoryChannel(channel) && q.category) {
    const allowed = new Set(categoriesForPreset(preset, channels));
    const kept = [...new Set(q.category.split(",").map((s) => s.trim()).filter((key) => allowed.has(key)))];
    q.category = kept.length ? kept.join(",") : NO_CATEGORY_MATCH;
  }
  if (excluded.length) q.excludeCategory = excluded.join(",");
  return q;
}
