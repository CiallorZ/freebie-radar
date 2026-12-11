/**
 * U6：源失败原因说人话 —— 按报错文本分类，给一句标题 + 建议动作。
 * 纯函数，不碰数据库；前端 OpsPanel 与测试共用。报错原文仍保留展示，
 * 这里只是在旁边多给一句人话。
 */

export type SourceErrorKind =
  | "rate-limit"
  | "forbidden"
  | "not-found"
  | "timeout"
  | "dns"
  | "parse"
  | "too-large"
  | "unreachable"
  | "auth"
  | "unknown";

export type HumanSourceError = {
  kind: SourceErrorKind;
  /** 一句话标题，如“对方限流” */
  title: string;
  /** 建议动作，如“已自动降频退避，等下次重试即可，不用管” */
  advice: string;
};

// 顺序重要：先判具体的，再判笼统的。
// 例如未配 FlareSolverr 的文案里也含 “fetch failed”，必须先判风控拦截。
const RULES: Array<{ kind: SourceErrorKind; re: RegExp; title: string; advice: string }> = [
  { kind: "rate-limit", re: /429|too many requests|限流/i, title: "对方限流", advice: "已自动降频退避，等下次重试即可，不用管" },
  { kind: "forbidden", re: /403|forbidden|flaresolverr_url|cloudflare|just a moment/i, title: "可能被对方风控拦截", advice: "直连被拦，先观察几天；仍失败可考虑换源" },
  { kind: "not-found", re: /404|not found/i, title: "源地址找不到了", advice: "可能是源改版或下线，核对 feed 地址，确认死了再停用" },
  { kind: "timeout", re: /timed? ?out|etimedout|operation timed out|curl exit 28|504|gateway time/i, title: "对方站点响应太慢", advice: "多半是抖动，等下次重试；连续多次失败再看" },
  { kind: "dns", re: /enotfound|eai_again|getaddrinfo|dns/i, title: "域名解析失败", advice: "可能是域名换了或 DNS 问题，核对源地址" },
  { kind: "parse", re: /cdata is not closed|invalid json|unexpected token|页面解析不到消息|解析不到/i, title: "对方返回的内容解析失败", advice: "可能是对方改版或返回了错误页，观察一次再看" },
  { kind: "too-large", re: /too ?large|response ?too ?large|max-filesize|exceeds.*bytes/i, title: "对方返回的内容太大", advice: "超过大小上限被拦住，源可能异常，先观察" },
  { kind: "auth", re: /401|unauthorized|unauthenticated|登录|需要登录/i, title: "对方要求登录或授权", advice: "可能需要配 Cookie 或换地址" },
  { kind: "unreachable", re: /fetch failed|econnrefused|econnreset|econnaborted|network|连接失败|连不上/i, title: "连不上对方站点", advice: "可能是对方挂了或网络抖动，等下次重试" },
];

export function humanizeSourceError(error: string | null | undefined): HumanSourceError | null {
  if (!error || !error.trim()) return null;
  for (const r of RULES) {
    if (r.re.test(error)) return { kind: r.kind, title: r.title, advice: r.advice };
  }
  return { kind: "unknown", title: "采集失败", advice: "看原始报错判断，或等下次重试" };
}

// 退避后的下次重试文案，与 src/server/cron.ts 的 effectiveIntervalSec 同口径：
// 基础间隔 × 2^连败次数（步数封顶 6，总上限 24 小时）。改口径时两边一起改。
export function nextRetryText(
  intervalSec: number,
  consecutiveFailures: number,
  lastRunAt: string | null,
  nowMs: number = Date.now(),
): string | null {
  if (!lastRunAt || !consecutiveFailures || consecutiveFailures <= 0) return null;
  const steps = Math.max(0, Math.min(6, Math.floor(consecutiveFailures)));
  const effectiveSec = Math.min(intervalSec * 2 ** steps, 86_400);
  const lastMs = Date.parse(lastRunAt);
  if (Number.isNaN(lastMs)) return null;
  const remainMs = lastMs + effectiveSec * 1000 - nowMs;
  if (remainMs <= 0) return "即将重试";
  const mins = Math.round(remainMs / 60000);
  if (mins < 60) return `约 ${mins} 分钟后重试`;
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  return rest === 0 ? `约 ${hours} 小时后重试` : `约 ${hours} 小时 ${rest} 分钟后重试`;
}
