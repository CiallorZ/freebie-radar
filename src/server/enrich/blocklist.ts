import { all } from "../db.ts";

export type BlockRule = {
  id: number;
  pattern: string;
  mode: "keyword" | "regex";
  scope: string;
  /**
   * 出处：`site` = 站点全局规则（`block_rules`），`user` = 个人规则（`user_block_rules`）。
   * 只有 `site` + `scope='all'` 的关键词规则会走持久化命中表；个人规则必须留在 SQL 里逐条判，
   * 否则一个人的屏蔽词会变成全站屏蔽。缺省按 `site` 处理（历史调用方都不知道这个字段）。
   */
  origin?: "site" | "user";
  enabled: number;
  created_at: string;
};

/** 常见非福利新闻/讨论噪音，用户在界面可一键导入，不强制默认写入。 */
export const PRESET_NOISE_PATTERNS: { pattern: string; mode: "keyword" | "regex"; scope: string; note: string }[] = [
  { pattern: "避坑", mode: "keyword", scope: "all", note: "选购/消费避坑文章" },
  { pattern: "测评", mode: "keyword", scope: "all", note: "产品长测/开箱" },
  { pattern: "横评", mode: "keyword", scope: "all", note: "多款对比评测" },
  { pattern: "怎么选", mode: "keyword", scope: "all", note: "选购攻略" },
  { pattern: "值得买吗", mode: "keyword", scope: "all", note: "询问讨论" },
  { pattern: "致歉", mode: "keyword", scope: "all", note: "车企/品牌公告新闻" },
  { pattern: "股价", mode: "keyword", scope: "all", note: "财经新闻" },
  { pattern: "油价", mode: "keyword", scope: "all", note: "油价新闻" },
  { pattern: "漏电", mode: "keyword", scope: "all", note: "维修讨论" },
  { pattern: "研学", mode: "keyword", scope: "all", note: "消费吐槽" },
  { pattern: "冠军阵容", mode: "keyword", scope: "all", note: "电竞资讯" },
  // 原本是一条正则 ^(请问|求助|有没有|求推荐|求一个)。正则没法下推成 SQL，
  // 每次列表请求都要把 5000+ 行拉出来跑一遍 JS 正则（5-40 秒），所以拆成关键词。
  { pattern: "请问", mode: "keyword", scope: "all", note: "提问帖" },
  { pattern: "求助", mode: "keyword", scope: "all", note: "求助帖" },
  { pattern: "有没有", mode: "keyword", scope: "all", note: "询问有没有" },
  { pattern: "求推荐", mode: "keyword", scope: "all", note: "求推荐" },
  { pattern: "求一个", mode: "keyword", scope: "all", note: "求资源" },
];

export function loadActiveBlockRules(): BlockRule[] {
  return all<BlockRule>("SELECT id, pattern, mode, scope, enabled, created_at FROM block_rules WHERE enabled = 1 ORDER BY id");
}

export function compileRule(rule: BlockRule): (text: string, sourceId: string) => boolean {
  const scope = rule.scope || "all";
  if (rule.mode === "regex") {
    let re: RegExp | null = null;
    if (!safeRegex(rule.pattern)) return () => false;
    try {
      re = new RegExp(rule.pattern, "i");
    } catch {
      re = null;
    }
    return (text, sourceId) => {
      if (scope !== "all" && scope !== sourceId) return false;
      if (re) return re.test(text.slice(0, 2048));
      return text.toLowerCase().includes(rule.pattern.toLowerCase());
    };
  }
  const needle = rule.pattern.toLowerCase();
  return (text, sourceId) => {
    if (scope !== "all" && scope !== sourceId) return false;
    return text.toLowerCase().includes(needle);
  };
}

/** Conservative admin-only subset; unsafe legacy patterns are never executed. */
export function safeRegex(pattern: string): boolean {
  if (!pattern || pattern.length > 80 || /\\[1-9]|\(\?/.test(pattern)) return false;
  const tokens = pattern.replace(/\\./g, "_").replace(/\[(?:\\.|[^\]\\])*\]/g, "_");
  if (/\)[*+?{]/.test(tokens) || (tokens.match(/[*+{]/g)?.length ?? 0) > 1) return false;
  try { new RegExp(pattern, "i"); return true; } catch { return false; }
}

export function matchBlockRules(
  item: { title: string; summary?: string | null; source_id?: string; sourceId?: string },
  rules: BlockRule[],
): BlockRule | null {
  if (!rules.length) return null;
  const text = (item.title ?? "") + " " + (item.summary ?? "");
  const sourceId = item.source_id ?? item.sourceId ?? "";
  for (const rule of rules) {
    if (compileRule(rule)(text, sourceId)) return rule;
  }
  return null;
}

export function isBlocked(item: { title: string; summary?: string | null; source_id?: string; sourceId?: string }, rules?: BlockRule[]): boolean {
  const list = rules ?? loadActiveBlockRules();
  return matchBlockRules(item, list) !== null;
}
