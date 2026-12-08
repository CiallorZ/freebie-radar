import { config, isPublicSite } from "./config.ts";
import { all, get, run } from "./db.ts";
import { CATEGORY_LABEL, dedupeByTitle, KIND_LABEL, type ContentKind, type DedupeEntry } from "./enrich/index.ts";
import { hasValueSignal, isNoiseTitle } from "./enrich/noise.ts";
import { isBlocked, loadActiveBlockRules } from "./enrich/blocklist.ts";
import { getPushSettings, passesPushFilters, sourceLabel } from "./push.ts";
import { sendTelegram } from "./telegram.ts";
import { buildHotReport } from "./hot.ts";
export { sendTelegram };
export type DigestItem = {
  id: number;
  source_id: string;
  title: string;
  url: string;
  category: string | null;
  kind?: string | null;
  score: number;
  expires_at: string | null;
  published_at: string | null;
  price?: number | null;
  is_free?: number;
  obtain?: string | null;
  ai?: string | null;
  codes?: string;
  urlKey?: string | null;
  ai_quality?: number | null;
};

export type Digest = {
  date: string;
  items: DigestItem[];
  text: string;
};

function dayKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return y + "-" + m + "-" + day;
}

function recentDigestPushed(day: string): { ids: Set<number>; seeds: DedupeEntry[] } {
  const rows = all<{ item_ids: string }>(
    "SELECT item_ids FROM digests WHERE (kind IS NULL OR kind = 'daily') AND date >= ?",
    new Date(new Date(day).getTime() - 3 * 86_400_000).toISOString().slice(0, 10),
  );
  const ids = new Set<number>();
  for (const r of rows) {
    try {
      for (const id of JSON.parse(r.item_ids) as number[]) ids.add(id);
    } catch {
      /* 忽略损坏的历史记录 */
    }
  }
  if (!ids.size) return { ids, seeds: [] };
  const placeholders = [...ids].map(() => "?").join(",");
  const seeds = all<DedupeEntry>(
    `SELECT title, url_key AS urlKey FROM items WHERE id IN (${placeholders})`,
    ...ids,
  );
  return { ids, seeds };
}
/**
 * 日报/周报会发布到公开站（网页日报页、RSS、Telegram 频道），所以**生成时**就按公开视图的口径
 * 剔除隐藏分类：与 `routes.ts` 的 `guestHiddenClause` 同源（同一份 `GUEST_HIDDEN_CATEGORIES`，
 * 同样只在 `SITE_MODE=public` 生效），区别是这里在生成期一次性定格，不做请求级判断——
 * 否则正文明日仍会提到网盘/网课标题，游客从 `/api/digests/:date` 的 text 里照样能读到。
 */
function digestHiddenCategories(): string[] {
  return isPublicSite ? config.guestHiddenCategories : [];
}

/** 拼成 `AND COALESCE(category,'other') NOT IN (?,?)`；没有隐藏分类时返回空串。 */
function hiddenCategoryFilter(hidden: string[]): string {
  return hidden.length ? ` AND COALESCE(category, 'other') NOT IN (${hidden.map(() => "?").join(",")})` : "";
}

export function pickDaily(date = new Date(), topN = config.dailyTopN): DigestItem[] {
  const dayStart = new Date(date);
  dayStart.setHours(0, 0, 0, 0);
  const lookback = new Date(dayStart.getTime() - 2 * 86_400_000).toISOString();
  const now = new Date().toISOString();

  const hidden = digestHiddenCategories();
  const rows = all<DigestItem>(
    "SELECT id, source_id, title, url, url_key AS urlKey, category, kind, score, expires_at, published_at, price, is_free, obtain, ai, codes FROM items WHERE status = 'active' AND COALESCE(published_at, first_seen_at) >= ? AND (expires_at IS NULL OR expires_at > ?)" +
      hiddenCategoryFilter(hidden) +
      " ORDER BY score DESC, COALESCE(published_at, first_seen_at) DESC LIMIT 400",
    lookback,
    now,
    ...hidden,
  );

  const pushed = recentDigestPushed(dayKey(date));
  const rules = loadActiveBlockRules();
  const settings = getPushSettings();
  const aiKeepMap = new Map<number, boolean | null>();
  const fresh = rows.filter((r) => {
    if (pushed.ids.has(r.id) || isBlocked(r, rules)) return false;
    let codes: string[] = [];
    try { codes = JSON.parse(r.codes ?? '[]') as string[]; } catch { codes = []; }
    let aiKeep: boolean | null = null;
    if (r.ai) {
      try { aiKeep = (JSON.parse(r.ai) as { keep?: boolean }).keep ?? null; } catch { aiKeep = null; }
    }
    aiKeepMap.set(r.id, aiKeep);
    if (settings.aiFallbackMode !== "ignore_ai" && (aiKeep === false || r.kind === "noise")) return false;
    if (!settings.applyToDigest) return true;
    return passesPushFilters({
      sourceId: r.source_id,
      title: r.title,
      score: r.score,
      codes,
      price: r.price ?? null,
      isFree: r.is_free === 1,
      aiKeep,
      kind: r.kind ?? null,
      category: r.category,
      obtain: r.obtain ?? null,
      publishedAt: r.published_at,
    }, settings);
  });

  const hasSignal = (r: DigestItem) => aiKeepMap.get(r.id) === true || hasValueSignal(r.title, r.kind);
  const strictRaw = fresh.filter((r) => r.score >= MIN_DIGEST_SCORE && hasSignal(r) && !isNoiseTitle(r.title));
  const strict = dedupeByTitle(strictRaw, pushed.seeds);
  if (strict.length >= Math.min(6, topN)) return strict.slice(0, topN);

  const relaxedRaw = fresh.filter((r) => hasSignal(r) && !isNoiseTitle(r.title) && r.score >= MIN_DIGEST_SCORE - 10);
  const relaxed = dedupeByTitle(relaxedRaw, pushed.seeds);
  return relaxed.slice(0, topN);
}
const MIN_DIGEST_SCORE = 55;


function daysLeft(iso: string | null): string | null {
  if (!iso) return null;
  const d = Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000);
  if (Number.isNaN(d)) return null;
  if (d < 0) return "已过期";
  if (d === 0) return "今天截止";
  return d + " 天后截止";
}

export function formatDigest(items: DigestItem[], date = new Date()): string {
  const label = date.getMonth() + 1 + "月" + date.getDate() + "日";
  if (!items.length) return "🛰 资源雷达 · " + label + "\n\n今天没有新的可领资源，明天见。";
  const lines = ["🛰 资源雷达 · " + label + " 精选 " + items.length + " 条", ""];
  items.forEach((it, i) => {
    const cat = it.category ? (CATEGORY_LABEL[it.category as keyof typeof CATEGORY_LABEL] ?? it.category) : "其它";
    const kindTag = it.kind && it.kind !== "freebie" && it.kind !== "noise" ? KIND_LABEL[it.kind as ContentKind] : null;
    const exp = daysLeft(it.expires_at);
    const meta = [sourceLabel(it.source_id), kindTag, cat, exp].filter(Boolean).join(" · ");
    lines.push(i + 1 + ". " + it.title.slice(0, 100));
    lines.push("   " + meta);
    lines.push("   " + it.url);
    lines.push("");
  });
  lines.push("来源：资源雷达多源聚合");
  return lines.join("\n");
}


/** 解析周报 key（`YYYY-MM-DD~MM-DD`，见 `weekKey`）的区间起点与终点。 */
function parseWeeklyKey(key: string): { start: string; end: string } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})~(\d{2})-(\d{2})$/.exec(key.trim());
  if (!match) return null;
  return { start: `${match[1]}-${match[2]}-${match[3]}`, end: `${match[1]}-${match[4]}-${match[5]}` };
}

/**
 * 按「当前可见的条目」重新生成日报/周报正文。
 *
 * 落库的 `payload.text` 是生成那一刻固化的，里面含当时的全部条目标题；公开站里隐藏分类
 * （版权敏感的网盘/网课）必须对游客一起隐掉，否则 `items` 数组过滤了、正文还漏。
 * 只在确实需要收紧的请求里调用（游客 + 公开站 + 配置了隐藏分类），登录用户与自建站沿用原文。
 *
 * 区间与热词一律取存档（`archive`）：周报 key 的**前一段是周初**，直接按它推算会把
 * 11/03–11/09 显示成 10/28–11/03；实时热词更不能用，那是响应时刻的数据、不是这一期的。
 * `archive.hotWords` 仍然传进来，但游客版**不用**它（见下面的注释），只保留签名以备以后做逐词过滤。
 */
export function formatDigestText(
  items: DigestItem[],
  kind: string | null,
  dateKey: string,
  archive?: { range?: string; hotWords?: string[] },
): string {
  if (kind === "weekly") {
    const range = archive?.range ?? dateKey;
    const parsed = parseWeeklyKey(range);
    const when = parsed ? new Date(parsed.end + "T12:00:00") : new Date();
    // 热词一律不出（S4）：存档里只有词本身、没有「这个词来自哪些条目」，无法按可见性逐词过滤；
    // 而「访问时刻重算一遍热词」正是 R3 禁止的实时数据。取最小可信方案：游客版不返回热词段，
    // 见 docs/deploy.md「公开站的日报与周报」。
    return formatWeekly(items, when, { range, hotWords: [] });
  }
  const dayIso = dateKey.slice(0, 10);
  const when = new Date(dayIso + "T12:00:00");
  const safe = Number.isNaN(when.getTime()) ? new Date() : when;
  return formatDigest(items, safe);
}
export type DailyResult = { date: string; count: number; text: string; pushed: boolean; skippedReason?: string };

export async function runDaily(options: { dryRun?: boolean; date?: Date; log?: (m: string) => void } = {}): Promise<DailyResult> {
  const log = options.log ?? ((m: string) => console.log(m));
  const date = options.date ?? new Date();
  const key = dayKey(date);
  const items = pickDaily(date);
  const text = formatDigest(items, date);

  if (options.dryRun) {
    log("[daily] dry-run " + key + " items=" + items.length);
    log(text);
    return { date: key, count: items.length, text, pushed: false, skippedReason: "dry-run" };
  }

  if (config.pushChannel === "none") {
    run(
      "INSERT INTO digests (date, item_ids, payload, created_at, pushed_at) VALUES (?, ?, ?, ?, NULL) ON CONFLICT(date) DO UPDATE SET item_ids = excluded.item_ids, payload = excluded.payload",
      key,
      JSON.stringify(items.map((i) => i.id)),
      JSON.stringify({ text, count: items.length }),
      new Date().toISOString(),
    );
    log("[daily] " + key + " 已生成 " + items.length + " 条（PUSH_CHANNEL=none，仅落库）");
    return { date: key, count: items.length, text, pushed: false, skippedReason: "push disabled" };
  }

  if (!config.telegramBotToken || !config.telegramChatId) {
    throw new Error("PUSH_CHANNEL=telegram 但缺少 TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID");
  }

  await sendTelegram(text);
  run(
    "INSERT INTO digests (date, item_ids, payload, created_at, pushed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(date) DO UPDATE SET item_ids = excluded.item_ids, payload = excluded.payload, pushed_at = excluded.pushed_at",
    key,
    JSON.stringify(items.map((i) => i.id)),
    JSON.stringify({ text, count: items.length }),
    new Date().toISOString(),
    new Date().toISOString(),
  );
  log("[daily] " + key + " 已推送 " + items.length + " 条到 Telegram");
  return { date: key, count: items.length, text, pushed: true };
}

export function lastDigests(limit = 10) {
  const rows = all<{ date: string; item_ids: string; created_at: string; pushed_at: string | null; kind: string }>(
    "SELECT date, item_ids, created_at, pushed_at, kind FROM digests ORDER BY date DESC LIMIT ?",
    limit,
  );
  return rows.map((r) => {
    let count = 0;
    try {
      count = (JSON.parse(r.item_ids) as number[]).length;
    } catch {
      count = 0;
    }
    return { ...r, kind: r.kind ?? "daily", count };
  });
}

export function digestExists(day: string): boolean {
  return Boolean(get("SELECT date FROM digests WHERE date = ?", day));
}

/* ------------------------------------------------------------------ *
 * 周报：近 7 天「值得抢」的精选 + 热词 + 分类分布
 * ------------------------------------------------------------------ */

const WEEK_DAYS = 7;

function shortDate(iso: string): string {
  return iso.slice(5, 10).replace("-", "/");
}

/** 周报的存储键：`2026-11-03~11-09`，既能按字符串排序，也不会和日报的日期主键撞车 */
export function weekKey(date = new Date()): string {
  const end = new Date(date);
  const start = new Date(end.getTime() - (WEEK_DAYS - 1) * 86_400_000);
  return dayKey(start) + "~" + dayKey(end).slice(5);
}

export function pickWeekly(date = new Date(), topN = 20): DigestItem[] {
  const end = new Date(date);
  const start = new Date(end.getTime() - WEEK_DAYS * 86_400_000);
  const now = new Date().toISOString();
  const rows = all<DigestItem>(
    `SELECT id, source_id, title, url, url_key AS urlKey, category, kind, score, expires_at, published_at,
            price, is_free, obtain, ai, codes, ai_quality
       FROM items
      WHERE status = 'active'
        AND ai_keep = 1
        AND kind != 'noise'
        AND COALESCE(published_at, first_seen_at) >= ?
        AND (expires_at IS NULL OR expires_at > ?)` +
        hiddenCategoryFilter(digestHiddenCategories()) +
      `
      ORDER BY COALESCE(ai_quality, 0) DESC, score DESC, COALESCE(published_at, first_seen_at) DESC
      LIMIT 600`,
    start.toISOString(),
    now,
    ...digestHiddenCategories(),
  );
  const rules = loadActiveBlockRules();
  const settings = getPushSettings();
  const usable = rows.filter((r) => {
    if (isBlocked(r, rules)) return false;
    if (settings.applyToDigest) {
      let codes: string[] = [];
      try {
        codes = JSON.parse(r.codes ?? "[]") as string[];
      } catch {
        codes = [];
      }
      return passesPushFilters(
        {
          sourceId: r.source_id,
          title: r.title,
          score: r.score,
          codes,
          price: r.price ?? null,
          isFree: r.is_free === 1,
          aiKeep: true,
          kind: r.kind ?? null,
          category: r.category,
          obtain: r.obtain ?? null,
          publishedAt: r.published_at,
        },
        settings,
      );
    }
    return true;
  });
  // 同一福利被十几个源报道时只留一条，避免周报被喜加一刷屏
  return dedupeByTitle(usable, []).slice(0, topN);
}

/**
 * `archive.range` = 存档的区间（`YYYY-MM-DD~MM-DD`，周报 key），`archive.hotWords` = 存档的热词。
 * 两者都优先于实时推算：重拼历史周报时不能用响应时刻的数据。
 * 不传就是「生成时刻」的行为（实时热词 + 按 date 反推区间）。
 */
export function formatWeekly(
  items: DigestItem[],
  date = new Date(),
  archive?: { range?: string; hotWords?: string[] },
): string {
  const parsed = archive?.range ? parseWeeklyKey(archive.range) : null;
  const end = parsed ? new Date(parsed.end + "T12:00:00") : new Date(date);
  const start = parsed ? new Date(parsed.start + "T12:00:00") : new Date(end.getTime() - (WEEK_DAYS - 1) * 86_400_000);
  const range = parsed
    ? shortDate(parsed.start) + " ~ " + shortDate(parsed.end)
    : shortDate(dayKey(start)) + " ~ " + shortDate(dayKey(end));
  const head = "🛰 资源雷达 · 本周精选（" + range + "）";
  if (!items.length) return head + "\n\n这一周没有新的可领资源，下周见。";

  // 热词也要过公开视图的口径：周报会被贴到公开站和 Telegram 频道，不能出现网盘/网课的标题词。
  // 重拼历史周报时用存档热词（没有就干脆不写这一行），绝不取响应时刻的数据。
  const hot = archive?.hotWords
    ? archive.hotWords.slice(0, 6)
    : buildHotReport(WEEK_DAYS * 24, undefined, digestHiddenCategories()).words.slice(0, 6).map((w) => w.w);
  const byCategory = new Map<string, number>();
  for (const it of items) {
    const key = it.category ? (CATEGORY_LABEL[it.category as keyof typeof CATEGORY_LABEL] ?? it.category) : "其它";
    byCategory.set(key, (byCategory.get(key) ?? 0) + 1);
  }
  const catLine = [...byCategory.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([k, n]) => k + " " + n)
    .join(" · ");

  const lines = [head, "共 " + items.length + " 条 · 只收 AI 判为真福利且未过期的", ""];
  if (hot.length) lines.push("🔥 本周热词：" + hot.join(" · "));
  if (catLine) lines.push("📊 分类分布：" + catLine);
  lines.push("");

  items.forEach((it, i) => {
    const cat = it.category ? (CATEGORY_LABEL[it.category as keyof typeof CATEGORY_LABEL] ?? it.category) : "其它";
    const kindTag = it.kind && it.kind !== "freebie" && it.kind !== "noise" ? KIND_LABEL[it.kind as ContentKind] : null;
    const exp = daysLeft(it.expires_at);
    const meta = [sourceLabel(it.source_id), kindTag, cat, exp].filter(Boolean).join(" · ");
    lines.push(i + 1 + ". " + it.title.slice(0, 100));
    lines.push("   " + meta);
    lines.push("   " + it.url);
    lines.push("");
  });
  lines.push("来源：资源雷达多源聚合");
  return lines.join("\n");
}

export type WeeklyResult = { date: string; count: number; text: string; pushed: boolean; skippedReason?: string };

export async function runWeekly(options: { dryRun?: boolean; date?: Date; log?: (m: string) => void } = {}): Promise<WeeklyResult> {
  const log = options.log ?? ((m: string) => console.log(m));
  const date = options.date ?? new Date();
  const key = weekKey(date);
  const items = pickWeekly(date);
  // 热词在生成这一刻算一次并随正文一起存档：重拼历史周报时要用存档的，不能取响应时刻的
  const hotWords = buildHotReport(WEEK_DAYS * 24, undefined, digestHiddenCategories()).words.slice(0, 6).map((w) => w.w);
  const text = formatWeekly(items, date, { hotWords });

  if (options.dryRun) {
    log("[weekly] dry-run " + key + " items=" + items.length);
    log(text);
    return { date: key, count: items.length, text, pushed: false, skippedReason: "dry-run" };
  }

  const save = (pushedAt: string | null) =>
    run(
      `INSERT INTO digests (date, item_ids, payload, created_at, pushed_at, kind) VALUES (?, ?, ?, ?, ?, 'weekly')
       ON CONFLICT(date) DO UPDATE SET item_ids = excluded.item_ids, payload = excluded.payload,
         pushed_at = COALESCE(excluded.pushed_at, digests.pushed_at), kind = 'weekly'`,
      key,
      JSON.stringify(items.map((i) => i.id)),
      JSON.stringify({ text, count: items.length, range: key, hotWords }),
      new Date().toISOString(),
      pushedAt,
    );

  if (config.pushChannel !== "telegram" || !config.telegramBotToken || !config.telegramChatId) {
    save(null);
    log("[weekly] " + key + " 已生成 " + items.length + " 条（推送未启用，仅落库）");
    return { date: key, count: items.length, text, pushed: false, skippedReason: "push disabled" };
  }

  await sendTelegram(text);
  save(new Date().toISOString());
  log("[weekly] " + key + " 已推送 " + items.length + " 条到 Telegram");
  return { date: key, count: items.length, text, pushed: true };
}
