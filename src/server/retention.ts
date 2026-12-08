import { statSync } from "node:fs";
import { all, get, run } from "./db.ts";

/**
 * 数据保留策略：站点跑久了 items 会无限增长（现在已 7000+），
 * 但真正有价值的只有最近一段时间内的福利，老数据既占空间又拖慢列表。
 *
 * 原则：
 *  - 收藏的永不删
 *  - AI 判定是福利的多留一段时间
 *  - 手动关闭（ignored）的尽快清掉
 *  - 推送日志、日报只留最近一段
 *  - 采集运行记录只留最近一段，失败的多留一阵方便排障
 *  - 已过期的条目每天翻一次状态（active -> expired），别让过期福利一直混在最新列表里
 */
export type RetentionSettings = {
  /** 普通条目保留天数：超过且非福利、非收藏的删掉 */
  itemDays: number;
  /** AI 判定是福利的条目保留天数（通常比普通条目长） */
  keptDays: number;
  /** 手动关闭（ignored）的保留天数 */
  ignoredDays: number;
  /** 推送日志保留天数 */
  pushLogDays: number;
  /** 每日精选保留天数 */
  digestDays: number;
  /** 采集运行记录保留天数 */
  runsDays: number;
  /** 失败的采集运行记录保留天数（排障用，多留一阵） */
  failedRunsDays: number;
  /** 外部检索缓存（external_cache）保留天数：它只是 6 小时 TTL 的加速层，删了最多重拉一次 */
  cacheDays: number;
  /** 是否每天自动清理 */
  auto: boolean;
};

export const DEFAULT_RETENTION: RetentionSettings = {
  itemDays: 60,
  keptDays: 180,
  ignoredDays: 14,
  pushLogDays: 30,
  digestDays: 90,
  /** 运行记录留 30 天：够回溯「哪个源什么时候出错」，又不至于一年攒百万行；失败的留 90 天方便排障 */
  runsDays: 30,
  failedRunsDays: 90,
  /** 外部检索缓存留 7 天：远大于 6 小时 TTL，纯为了不让这张表无限长 */
  cacheDays: 7,
  auto: true,
};

const KEY = "retention";

function numOr(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.round(n), min), max);
}

export function getRetention(): RetentionSettings {
  const row = get<{ value: string }>("SELECT value FROM settings WHERE key = ?", KEY);
  if (!row) return { ...DEFAULT_RETENTION };
  try {
    const raw = JSON.parse(row.value) as Partial<RetentionSettings>;
    return {
      itemDays: numOr(raw.itemDays, DEFAULT_RETENTION.itemDays, 1, 3650),
      keptDays: numOr(raw.keptDays, DEFAULT_RETENTION.keptDays, 1, 3650),
      ignoredDays: numOr(raw.ignoredDays, DEFAULT_RETENTION.ignoredDays, 1, 3650),
      pushLogDays: numOr(raw.pushLogDays, DEFAULT_RETENTION.pushLogDays, 1, 3650),
      digestDays: numOr(raw.digestDays, DEFAULT_RETENTION.digestDays, 1, 3650),
      runsDays: numOr(raw.runsDays, DEFAULT_RETENTION.runsDays, 1, 3650),
      failedRunsDays: numOr(raw.failedRunsDays, DEFAULT_RETENTION.failedRunsDays, 1, 3650),
      cacheDays: numOr(raw.cacheDays, DEFAULT_RETENTION.cacheDays, 1, 3650),
      auto: raw.auto !== false,
    };
  } catch {
    return { ...DEFAULT_RETENTION };
  }
}

export function saveRetention(patch: Partial<RetentionSettings>): RetentionSettings {
  const cur = getRetention();
  const next: RetentionSettings = {
    itemDays: numOr(patch.itemDays ?? cur.itemDays, cur.itemDays, 1, 3650),
    keptDays: numOr(patch.keptDays ?? cur.keptDays, cur.keptDays, 1, 3650),
    ignoredDays: numOr(patch.ignoredDays ?? cur.ignoredDays, cur.ignoredDays, 1, 3650),
    pushLogDays: numOr(patch.pushLogDays ?? cur.pushLogDays, cur.pushLogDays, 1, 3650),
    digestDays: numOr(patch.digestDays ?? cur.digestDays, cur.digestDays, 1, 3650),
    runsDays: numOr(patch.runsDays ?? cur.runsDays, cur.runsDays, 1, 3650),
    failedRunsDays: numOr(patch.failedRunsDays ?? cur.failedRunsDays, cur.failedRunsDays, 1, 3650),
    cacheDays: numOr(patch.cacheDays ?? cur.cacheDays, cur.cacheDays, 1, 3650),
    auto: typeof patch.auto === "boolean" ? patch.auto : cur.auto,
  };
  run(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    KEY,
    JSON.stringify(next),
    new Date().toISOString(),
  );
  return next;
}

export type CleanupReport = {
  deleted: Record<string, number>;
  /** 本次把已过期 active 条目标记为 expired 的数量 */
  expiredMarked: number;
  remaining: number;
  at: string;
};

/** 分片删除的大小：每片最多这么多行，避免一条 DELETE 长时间持写锁（采集进程 busy_timeout=20s）。 */
export const RETENTION_DELETE_SLICE = 500;
/** 一次清理里最多删多少片（25 万行）：剩下的留给下一次，别让一次清理跑到天荒地老。 */
export const RETENTION_DELETE_SLICE_MAX = 500;

/**
 * 分片删除：`DELETE ... WHERE <cond>` 按 rowid 每次最多 500 行，返回真实删除数。
 * runs / external_cache 这类天天涨的表用得上——一次性 DELETE 几十万行会长时间持有写锁。
 */
function deleteSliced(table: string, where: string, params: (string | number)[]): number {
  let removed = 0;
  for (let round = 0; round < RETENTION_DELETE_SLICE_MAX; round += 1) {
    const info = run(
      `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT ${RETENTION_DELETE_SLICE})`,
      ...params,
    );
    const changed = Number(info.changes ?? 0);
    removed += changed;
    if (changed < RETENTION_DELETE_SLICE) break;
  }
  return removed;
}

type CleanupPlan = { label: string; sql: string; params: (string | number)[]; slice?: boolean };

/** 清理计划只此一份，runCleanup 与 cleanupTables 共用，避免清单视图漂移。 */
function buildCleanupPlans(cfg: RetentionSettings, iso: (days: number) => string): CleanupPlan[] {
  // slice：天天涨的表按 rowid 分片删（见 deleteSliced），其它表一条 DELETE 就够
  return [
    {
      label: "过期非福利条目",
      sql: `DELETE FROM items
            WHERE starred = 0 AND NOT EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.item_id = items.id AND uis.starred = 1)
              AND COALESCE(ai_keep, 0) != 1
              AND COALESCE(published_at, first_seen_at) < ?`,
      params: [iso(cfg.itemDays)],
    },
    {
      label: "过期福利条目",
      sql: `DELETE FROM items
            WHERE starred = 0 AND NOT EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.item_id = items.id AND uis.starred = 1)
              AND COALESCE(ai_keep, 0) = 1
              AND COALESCE(published_at, first_seen_at) < ?`,
      params: [iso(cfg.keptDays)],
    },
    {
      label: "手动关闭的条目",
      sql: `DELETE FROM items WHERE starred = 0 AND NOT EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.item_id = items.id AND uis.starred = 1) AND status = 'ignored' AND COALESCE(published_at, first_seen_at) < ?`,
      params: [iso(cfg.ignoredDays)],
    },
    {
      label: "推送日志",
      sql: "DELETE FROM push_log WHERE created_at < ?",
      params: [iso(cfg.pushLogDays)],
    },
    {
      label: "每日精选",
      sql: "DELETE FROM digests WHERE created_at < ?",
      params: [iso(cfg.digestDays)],
    },
    {
      label: "采集运行记录",
      sql: "DELETE FROM runs WHERE status != 'failed' AND started_at < ?",
      params: [iso(cfg.runsDays)],
      slice: true,
    },
    {
      label: "失败的采集运行记录",
      sql: "DELETE FROM runs WHERE status = 'failed' AND started_at < ?",
      params: [iso(cfg.failedRunsDays)],
      slice: true,
    },
    {
      // external_cache：只是 6 小时 TTL 的加速层（readCache 超过 CACHE_TTL_MS 就当没有），
      // 删掉旧行最多让下一次相同检索重新外呼一次，不会出错
      label: "外部检索缓存",
      sql: "DELETE FROM external_cache WHERE fetched_at < ?",
      params: [iso(cfg.cacheDays)],
      slice: true,
    },
    {
      label: "个人推送日志",
      sql: "DELETE FROM user_push_logs WHERE created_at < ?",
      params: [iso(cfg.pushLogDays)],
    },
    // 这里刻意不清理 user_push_deliveries：它不是日志，而是「这个人推过这条没有」的去重记忆。
    // user-push.ts 的候选查询用 `d.status = 'sent'` 判断跳过，全程没有任何时间窗；
    // 行一旦被删，这条记忆就永久消失，同一条福利会重新进候选、再推一遍。
    // pushLogDays 最小可配 1 天（numOr(..., 1, 3650)），按天数清理（哪怕先 Math.max 兜到 2 天）
    // 的窗口永远小于去重视野（永久），兜不住。要清理它，必须先给去重查询加上时间窗（例如只回看 N 天），
    // 再让这里的清理窗口严格大于 N；两件事必须同一个 commit 完成。
    // 另外 status='sent' 的总量也会被这类删除抹平（/api/push/stats 的 sent 计数随之失真）。
  ];
}

/** 清理计划覆盖的表名（自检与测试用：从 SQL 里解析，不另存一份清单）。 */
export function cleanupTables(cfg: RetentionSettings = getRetention()): string[] {
  const iso = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  return buildCleanupPlans(cfg, iso)
    .map((p) => /^DELETE FROM (\w+)/.exec(p.sql)?.[1] ?? "")
    .filter((t) => t.length > 0);
}

/** 执行一次清理，返回删了多少。dryRun 只统计不删。 */
export function runCleanup(s?: RetentionSettings, dryRun = false): CleanupReport {
  const cfg = s ?? getRetention();
  const now = Date.now();
  const iso = (days: number) => new Date(now - days * 86_400_000).toISOString();
  const deleted: Record<string, number> = {};
  // U3：已过期的条目每天翻一次状态（active -> expired），否则过期福利会一直
  // 混在“最新”列表里，等 60 天保留清理才消失；列表的 unexpired 过滤只是兜底。
  const nowIso = new Date(now).toISOString();
  let expiredMarked = 0;
  if (dryRun) {
    expiredMarked =
      get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM items WHERE expires_at IS NOT NULL AND expires_at <= ? AND status = 'active'",
        nowIso,
      )?.n ?? 0;
  } else {
    expiredMarked = Number(
      run(
        "UPDATE items SET status = 'expired' WHERE expires_at IS NOT NULL AND expires_at <= ? AND status = 'active'",
        nowIso,
      ).changes,
    );
  }

  const plans = buildCleanupPlans(cfg, iso);

  for (const p of plans) {
    if (dryRun) {
      const n = get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM (" + p.sql.replace(/^DELETE FROM/, "SELECT 1 FROM") + ")",
        ...p.params,
      );
      deleted[p.label] = n?.n ?? 0;
    } else if (p.slice) {
      // DELETE FROM <表> WHERE <条件> → 拆成表名 + 条件，按 rowid 分片删
      const match = /^DELETE FROM (\w+) WHERE (.+)$/s.exec(p.sql);
      deleted[p.label] = match ? deleteSliced(match[1]!, match[2]!, p.params) : Number(run(p.sql, ...p.params).changes);
    } else {
      const info = run(p.sql, ...p.params);
      deleted[p.label] = Number(info.changes);
    }
  }

  const remaining = get<{ n: number }>("SELECT COUNT(*) AS n FROM items")?.n ?? 0;
  return { deleted, expiredMarked, remaining, at: new Date().toISOString() };
}

/**
 * 数据库体积（MB）：主库 + WAL + SHM 三者合计——只量主库会漏掉 WAL 里还没落盘的
 * 几 MB，清理判断会低估。文件不存在或读不到时返回 0，不抛错。
 */
export function dbSizeMb(path: string): number {
  let bytes = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      bytes += statSync(path + suffix).size;
    } catch {
      // 该文件不存在（如 WAL 还没建出来）就跳过，不影响其它文件的统计
    }
  }
  return bytes / (1024 * 1024);
}

export function itemCounts(): { total: number; active: number; ignored: number; starred: number } {
  const r = get<{ total: number; active: number; ignored: number; starred: number }>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active,
            SUM(CASE WHEN status='ignored' THEN 1 ELSE 0 END) AS ignored,
            SUM(CASE WHEN starred=1 THEN 1 ELSE 0 END) AS starred
     FROM items`,
  );
  return { total: r?.total ?? 0, active: r?.active ?? 0, ignored: r?.ignored ?? 0, starred: r?.starred ?? 0 };
}
