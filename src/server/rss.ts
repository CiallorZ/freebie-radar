import { CATEGORY_LABEL, KIND_LABEL } from "../shared/taxonomy.ts";
import { createHash } from "node:crypto";

export type RssItem = {
  id: number;
  source_id: string;
  title: string;
  url: string;
  summary: string | null;
  /** 正文快照：RSS 查询特意**不**选它（description 只用 summary），留着字段是为了其它调用方能复用这个类型。 */
  content?: string | null;
  category: string | null;
  kind: string | null;
  score: number;
  price: number | null;
  is_free: number;
  obtain: string | null;
  codes: string;
  published_at: string | null;
  first_seen_at: string;
  expires_at: string | null;
  image_url?: string | null;
  ai: string | null;
};

/**
 * 剔掉不该进输出的噪声：源站把终端着色一起塞进了标题/摘要。ESC 本身是 XML 1.0 非法字符，
 * 留着会让阅读器整份解析失败；ESC 被别处吃掉后残留的 `[1m` / `[36m` 这类 SGR 片段也一并清掉。
 */
function stripNoise(input: string): string {
  return input
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/\[[0-9;]{1,12}m/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

function escapeXml(input: string): string {
  return stripNoise(input)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** HTML 片段用的转义：单引号用数字实体，阅读器的 HTML 解析器一定认得 */
function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** 裸链接：中文标点与引号当边界，免得把句末标点一起吸进 href */
const URL_RE = /https?:\/\/[^\s<>"'`）】》，。；：！？、」』]+/g;

/** 一行纯文本 → HTML：链接包成 <a>，其余照样转义（顺序重要：先认链接，再转义两侧文本） */
function renderLine(line: string): string {
  let out = "";
  let last = 0;
  for (const match of line.matchAll(URL_RE)) {
    const start = match.index ?? 0;
    const tail = /[.,;:!?)\]}]+$/.exec(match[0])?.[0] ?? "";
    const href = tail ? match[0].slice(0, -tail.length) : match[0];
    const attribute = escapeHtml(href);
    out += escapeHtml(line.slice(last, start)) + `<a href="${attribute}">${attribute}</a>`;
    last = start + href.length;
  }
  return out + escapeHtml(line.slice(last));
}

/** 多行纯文本 → HTML 片段：换行 = <br/>，空行自然落成两个 <br/>，阅读器不会再折叠成一段 */
function renderText(raw: string): string {
  return stripNoise(raw).replace(/\r\n?/g, "\n").split("\n").map(renderLine).join("<br/>");
}

/** CDATA 里唯一需要处理的是 `]]>` 序列，拆开即可 */
function cdata(input: string): string {
  return "<![CDATA[" + input.replace(/]]>/g, "]]]]><![CDATA[>") + "]]>";
}

function parseCodes(raw: string): string[] {
  try {
    const arr = JSON.parse(raw || "[]") as unknown;
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function parseAi(raw: string | null): { reason?: string; quality?: number } {
  if (!raw) return {};
  try {
    const o = JSON.parse(raw) as { reason?: string; quality?: number };
    return { reason: typeof o.reason === "string" ? o.reason : undefined, quality: typeof o.quality === "number" ? o.quality : undefined };
  } catch {
    return {};
  }
}

function priceLabel(item: RssItem): string | null {
  if (item.is_free === 1 || item.price === 0) return "免费";
  if (typeof item.price === "number" && item.price > 0) return (item.price < 1 ? "<¥1" : "¥" + Math.round(item.price));
  return null;
}

function describe(item: RssItem): string {
  const parts: string[] = [];
  const cat = CATEGORY_LABEL[item.category ?? "other"] ?? item.category ?? "其它";
  const kind = KIND_LABEL[item.kind ?? "freebie"] ?? item.kind ?? "";
  parts.push(`${cat}${kind ? " · " + kind : ""}`);
  const price = priceLabel(item);
  if (price) parts.push(price);
  if (item.score) parts.push(Math.round(item.score) + " 分");
  if (item.expires_at) {
    const days = Math.ceil((Date.parse(item.expires_at) - Date.now()) / 86_400_000);
    if (days >= 0 && days <= 30) parts.push(days === 0 ? "今天截止" : `${days} 天后截止`);
  }
  const codes = parseCodes(item.codes);
  if (codes.length) parts.push("兑换码：" + codes.join(" / "));
  const ai = parseAi(item.ai);
  const blocks = [parts.join(" · ")];
  if (item.summary) blocks.push(item.summary);
  if (ai.reason) blocks.push("💡 " + ai.reason);
  if (item.url) blocks.push(item.url);
  const cover = item.image_url && /^https?:\/\//i.test(item.image_url)
    ? `<p><img src="${escapeHtml(item.image_url)}" alt=""/></p>`
    : "";
  return cover + blocks.map(renderText).join("<br/><br/>");
}

export type RssFeedOptions = {
  title: string;
  link: string;
  description: string;
  /** 自身地址，写进 atom:link rel=self，方便阅读器去重 */
  selfUrl: string;
  /** 条目上限，默认 50 */
  limit?: number;
};

/**
 * 输出 RSS 2.0。`<description>` 仍用 CDATA 包，但里面装的是 **HTML 片段**而不是纯文本：
 * Feishu / Folo 这类阅读器把 description 当 HTML 渲染，纯文本里的 `\n` 会被折叠成空格，
 * 多段信息挤成一坨、链接点不动、封面图也不显示（issue #20）。所以 describe() 自己产出
 * 转义好的 HTML（`<br/>` 分段、`<a>` 可点、`<img>` 出图），CDATA 只负责让 XML 解析器
 * 别把其中的 `<` 当标签。channel 级字段、guid、pubDate、category、enclosure 与 ETag 算法
 * 都与此无关，保持原样。
 */
export function buildRssXml(items: readonly RssItem[], opts: RssFeedOptions): string {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const now = new Date().toUTCString();
  const head = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">',
    "<channel>",
    `<title>${escapeXml(opts.title)}</title>`,
    `<link>${escapeXml(opts.link)}</link>`,
    `<description>${escapeXml(opts.description)}</description>`,
    `<language>zh-CN</language>`,
    `<lastBuildDate>${now}</lastBuildDate>`,
    `<generator>freebie-radar</generator>`,
    `<atom:link href="${escapeXml(opts.selfUrl)}" rel="self" type="application/rss+xml"/>`,
  ];
  const body: string[] = [];
  for (const item of items.slice(0, limit)) {
    const pub = item.published_at ?? item.first_seen_at;
    const pubDate = pub ? new Date(pub) : null;
    body.push("<item>");
    body.push(`<title>${escapeXml(item.title)}</title>`);
    body.push(`<link>${escapeXml(item.url)}</link>`);
    body.push(`<guid isPermaLink="false">radar-${item.id}</guid>`);
    if (pubDate && !Number.isNaN(pubDate.getTime())) body.push(`<pubDate>${pubDate.toUTCString()}</pubDate>`);
    body.push(`<category>${escapeXml(CATEGORY_LABEL[item.category ?? "other"] ?? "其它")}</category>`);
    body.push(`<dc:source>${escapeXml(item.source_id)}</dc:source>`);
    if (item.image_url && /^https?:\/\//i.test(item.image_url)) {
      body.push(`<enclosure url="${escapeXml(item.image_url)}" type="image/jpeg" length="0"/>`);
    }
    body.push(`<description>${cdata(describe(item))}</description>`);
    body.push("</item>");
  }
  return [...head, ...body, "</channel>", "</rss>"].join("\n");
}

/** Classification/summary edits must change the ETag even when IDs and dates do not. */
export function rssEtag(items: readonly RssItem[], salt: string): string {
  return `W/"${createHash("sha256").update(salt).update(JSON.stringify(items)).digest("hex").slice(0, 24)}-${items.length}"`;
}
