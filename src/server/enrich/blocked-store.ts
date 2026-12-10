import { all, get, run, tx } from "../db.ts";
import { compileRule, loadActiveBlockRules, type BlockRule } from "./blocklist.ts";

/**
 * 正则屏蔽规则的命中结果持久化（表 `blocked_items`，迁移 v34）。
 *
 * 背景：关键词规则能下推成 `SQL NOT LIKE`（快、实时），正则不能——只能拉 status='active' 全表逐条跑 JS 正则。
 * 以前这个扫描写在列表请求里，靠「规则签名 + active 条数 + maxId」当缓存键：插入任意一条 active 条目就失效，
 * 下一次列表请求要重算 5-6 秒（linux.do 90 秒采一次 ≈ 列表周期性卡顿）。
 *
 * 现在命中预先落表，列表只做 `id NOT IN (SELECT item_id FROM blocked_items)`：
 *  - 插入条目 → 由 persist() 只对新条目跑一次匹配（O(规则数)），**不会**触发全表重算；
 *  - 规则增删改 → rebuildRegexBlocked() 异步重建：先在内存里分批算完（批间让出事件循环），
 *    再在一个短事务里整体替换。计算期间旧集合一直可用，失败也不会把表清空。
 *
 * 表里只存命中的条目，不存未命中的：命中集合通常很小，反查代价可忽略。
 */

/** 重建时每批读多少行：批间 await setImmediate，让采集/列表请求能插进来。 */
export const BLOCK_SCAN_BATCH = 500;
/** 回填标记的 settings key：值 = 最近一次重建时的规则指纹。 */
const BACKFILL_KEY = "blocklist_regex_backfill";
/** 一次 drain 最多连跑几轮重建（R4）：规则被持续改动时不能无限重建。 */
const MAX_REBUILD_PASSES = 3;
/** 换表之后最多补算几轮（补算期间还有人改就再来一轮，避免无限循环）。 */
const MAX_PATCH_ROUNDS = 3;

export type BlockedCandidate = { id: number; source_id: string; title: string; summary: string | null };

/** 当前启用的正则规则（关键词规则走 loadGlobalKeywordRules）。 */
export function loadRegexRules(rules: BlockRule[] = loadActiveBlockRules()): BlockRule[] {
  return rules.filter((r) => r.mode === "regex");
}

/**
 * 参与持久化的关键词规则：**只收 `scope='all'` 的全局规则**。
 *
 * 落地到 `blocked_keyword_items` 之后，读路径不再为它们生成 `NOT LIKE`，而是
 * `id NOT IN (SELECT item_id FROM blocked_keyword_items)`。
 *
 * 为什么排除另外两类：
 *  - `scope=<source_id>`：表里没有来源维度，进去就变成「屏蔽所有来源」；
 *  - `user_block_rules`：每个用户自己的规则，进共享表等于把个人偏好广播给所有访客。
 * 这两类仍在 SQL 里逐条 `NOT LIKE`，条数很少，不构成瓶颈。
 */
export function loadGlobalKeywordRules(rules: BlockRule[] = loadActiveBlockRules()): BlockRule[] {
  return rules.filter((r) => r.mode !== "regex" && (r.scope || "all") === "all");
}

/** 关键词规则的指纹：规则增删改时用来判断命中集合要不要重算。 */
export function keywordRuleSignature(rules: BlockRule[] = loadGlobalKeywordRules()): string {
  if (!rules.length) return "-";
  return rules.map((r) => `${r.id}:${r.pattern}`).join("|");
}

/** 规则指纹：用于判断「规则变没变」，以及回填是否需要重跑。 */
export function regexRuleSignature(rules: BlockRule[] = loadRegexRules()): string {
  if (!rules.length) return "-";
  return rules.map((r) => `${r.id}:${r.mode}:${r.pattern}:${r.scope}`).join("|");
}

/** 这条内容命中的第一条正则规则 id（没有命中返回 null）。 */
export function matchRegexRule(
  row: { title: string; summary: string | null; source_id: string },
  matchers: { id: number; match: (text: string, sourceId: string) => boolean }[],
): number | null {
  if (!matchers.length) return null;
  const text = row.title + " " + (row.summary ?? "");
  for (const matcher of matchers) {
    if (matcher.match(text, row.source_id)) return matcher.id;
  }
  return null;
}

function compiledRegexRules(rules: BlockRule[] = loadRegexRules()): { id: number; match: (text: string, sourceId: string) => boolean }[] {
  return rules.map((rule) => ({ id: rule.id, match: compileRule(rule) }));
}

/**
 * 写入侧：给「刚刚入库的条目」算一次命中。单条成本 = O(规则数)，可忽略。
 * 读的是**当前启用规则**，所以重建窗口里新插入的条目也按新规则判定（不会被旧集合短路）。
 *
 * 两类命中都写：正则 → `blocked_items`，全局关键词（`scope='all'`）→ `blocked_keyword_items`。
 * 返回的是正则命中数（历史口径，关键词数量单独用 keywordBlockedItemCount 看）。
 */
export function syncBlockedForItems(rows: readonly BlockedCandidate[], rules?: BlockRule[]): number {
  return applyBlockedRows(rows, rules, true);
}

/** 这一条命中的第一条全局关键词规则 id（没有命中返回 null）。 */
function matchGlobalKeywordRule(
  row: BlockedCandidate,
  matchers: { id: number; match: (text: string, sourceId: string) => boolean }[],
): number | null {
  if (!matchers.length) return null;
  const text = row.title + " " + (row.summary ?? "");
  for (const matcher of matchers) {
    if (matcher.match(text, row.source_id)) return matcher.id;
  }
  return null;
}

/**
 * 真正的写入。`track` 为 true 时把条目记进「重建期间被改写」的集合：
 * 重建的换表是整表覆盖，这些写入会被抹掉，所以这一轮结束后要对它们补算。
 */
function applyBlockedRows(rows: readonly BlockedCandidate[], rules: BlockRule[] | undefined, track: boolean): number {
  if (!rows.length) return 0;
  const matchers = compiledRegexRules(rules);
  const keywordMatchers = (rules ?? loadActiveBlockRules())
    .filter((r) => loadGlobalKeywordRules([r]).length > 0)
    .map((rule) => ({ id: rule.id, match: compileRule(rule) }));
  const now = new Date().toISOString();
  let blocked = 0;
  for (const row of rows) {
    if (track && rebuildTouched) rebuildTouched.add(row.id);
    const keywordRuleId = matchGlobalKeywordRule(row, keywordMatchers);
    if (keywordRuleId === null) {
      run("DELETE FROM blocked_keyword_items WHERE item_id = ?", row.id);
    } else {
      run(
        "INSERT INTO blocked_keyword_items (item_id, rule_id, matched_at) VALUES (?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET rule_id = excluded.rule_id, matched_at = excluded.matched_at",
        row.id,
        String(keywordRuleId),
        now,
      );
    }
    const ruleId = matchRegexRule(row, matchers);
    if (ruleId === null) {
      run("DELETE FROM blocked_items WHERE item_id = ?", row.id);
      continue;
    }
    blocked += 1;
    run(
      "INSERT INTO blocked_items (item_id, rule_id, matched_at) VALUES (?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET rule_id = excluded.rule_id, matched_at = excluded.matched_at",
      row.id,
      String(ruleId),
      now,
    );
  }
  return blocked;
}

/** 当前持久化下来的关键词屏蔽条目数（面板/排查用）。 */
export function keywordBlockedItemCount(): number {
  return get<{ n: number }>("SELECT COUNT(*) AS n FROM blocked_keyword_items")?.n ?? 0;
}

/** 当前持久化下来的屏蔽条目数（面板/排查用）。 */
export function blockedItemCount(): number {
  return get<{ n: number }>("SELECT COUNT(*) AS n FROM blocked_items")?.n ?? 0;
}

/** 设置里记的规则指纹，用来判断回填是否已经跑过。 */
function storedSignature(): string | null {
  const row = get<{ value: string }>("SELECT value FROM settings WHERE key = ?", BACKFILL_KEY);
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as { signature?: unknown };
    return typeof parsed.signature === "string" ? parsed.signature : null;
  } catch {
    return null;
  }
}

function markSignature(signature: string, blocked: number, scanned: number): void {
  run(
    "INSERT INTO settings(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    BACKFILL_KEY,
    JSON.stringify({ signature, blocked, scanned, at: new Date().toISOString() }),
    new Date().toISOString(),
  );
}

export type RebuildResult = {
  scanned: number;
  blocked: number;
  /** 全局关键词命中条数（第二套集合，和正则的 blocked 是两笔账）。 */
  keywordBlocked?: number;
  patched?: number;
  tookMs: number;
  skipped?: boolean;
  /** 连续 MAX_REBUILD_PASSES 轮仍有新请求排队就放弃了：这一轮结果**不代表最终规则集合**（S3）。 */
  incomplete?: boolean;
};

/** 重建进行中被增量改写的条目：换表会整表覆盖，这一轮结束后必须对它们补算一次（R1）。 */
let rebuildTouched: Set<number> | null = null;
/** 正在重建时置位，避免两次重建叠在一起（管理面板连续点两下）。 */
let rebuildActive = false;
/** 重建期间又有新的重建请求（例如连着保存两条规则）：本轮结束后必须再跑一轮，用最新的规则集合。 */
let rebuildQueued = false;
/** 等待「一轮包含了自己这次请求」的重建结果的调用方。 */
let rebuildWaiters: { resolve: (result: RebuildResult) => void; reject: (err: unknown) => void }[] = [];
/** 全表重建的次数与最近一次的扫描条数：验收「插入条目不触发全表重算」就是看这个计数不动。 */
let rebuildCount = 0;
let lastScanScanned = 0;

export function blockRebuildInFlight(): boolean {
  return rebuildActive;
}

export function blockRebuildStats(): { rebuilds: number; lastScanned: number } {
  return { rebuilds: rebuildCount, lastScanned: lastScanScanned };
}

/**
 * 全量重建正则命中集合。
 *
 * 顺序很重要（协调者要求）：先把命中集合**在内存里**分批算完，再一次性事务替换；
 * 绝不「先 DELETE 再算」——计算期间旧集合必须继续可用，失败时也必须原样保留（否则等于全放行）。
 */
export function rebuildRegexBlocked(): Promise<RebuildResult> {
  return new Promise<RebuildResult>((resolve, reject) => {
    rebuildWaiters.push({ resolve, reject });
    // 已有重建在跑：只置脏标记，让它跑完这一轮后用**最新规则集合**再跑一轮；
    // 直接复用旧 Promise 会把「这一轮用的是旧规则快照」的结果当成新规则的结果（502 行连存两条规则只有首条生效的根因）。
    if (rebuildActive) {
      rebuildQueued = true;
      return;
    }
    void drainRebuilds();
  });
}

/**
 * 串行执行重建，直到没有新的请求排队（每轮重新读一次「当前启用的全部规则」）。
 *
 * 有轮数上限（R4）：规则被持续改动时不能无限重建下去——超过上限就放弃本轮排队的请求、
 * 留一条日志，等下一次规则变更再触发。
 */
async function drainRebuilds(): Promise<void> {
  rebuildActive = true;
  let last: RebuildResult | null = null;
  let failure: unknown = null;
  let passes = 0;
  try {
    do {
      rebuildQueued = false;
      passes += 1;
      try {
        last = await runRebuildPass();
        failure = null;
      } catch (err) {
        // 失败就不再自动重跑：把错误交给所有等待方，旧集合保持原样
        failure = err;
        break;
      }
    } while (rebuildQueued && passes < MAX_REBUILD_PASSES);
    if (rebuildQueued) {
      rebuildQueued = false;
      // 等这一轮的调用方必须能知道「规则已保存，但这一轮没覆盖到最终集合」（S3），
      // 否则接口静默返回成功、实际没生效。
      if (last) last.incomplete = true;
      console.warn(
        `[blocklist] 连续 ${MAX_REBUILD_PASSES} 轮重建后仍有新请求排队（规则被持续修改），本次放弃，等下次规则变更再触发`,
      );
    }
  } finally {
    rebuildActive = false;
    const waiters = rebuildWaiters;
    rebuildWaiters = [];
    for (const waiter of waiters) {
      if (failure !== null) waiter.reject(failure);
      else if (last) waiter.resolve(last);
      else waiter.reject(new Error("重建结束但没有结果"));
    }
  }
}

async function runRebuildPass(): Promise<RebuildResult> {
  const started = Date.now();
  // 补算的第二把尺子：`items.last_seen_at >= startedIso` 覆盖「另一个进程在扫描期间改了这个条目」
  const startedIso = new Date(started).toISOString();
  // 一次扫描同时算正则与全局关键词两套命中（两者的规则集是互补的，同一行可能两边都中）
  const activeRules = loadActiveBlockRules();
  const rules = loadRegexRules(activeRules);
  const keywordRules = loadGlobalKeywordRules(activeRules);
  const signature = `${regexRuleSignature(rules)}#${keywordRuleSignature(keywordRules)}`;
  rebuildCount += 1;
  const matchers = compiledRegexRules(rules);
  const keywordMatchers = keywordRules.map((rule) => ({ id: rule.id, match: compileRule(rule) }));
  // 命中集合（id → 命中的第一条规则 id），全部在内存里攒好再一次性落库
  const matched: { id: number; ruleId: number }[] = [];
  const keywordMatched: { id: number; ruleId: number }[] = [];
  let scanned = 0;
  // 标记「重建进行中」：这期间通过 syncBlockedForItems 写的命中会被下面的换表整表覆盖，结束后要补算
  const touched = (rebuildTouched = new Set<number>());
  try {
    // 分批扫描：每批之间让出事件循环，5-6 秒的重算不再独占 CPU。
    // 扫**全部**条目（不只 status='active'）：条目过期/被关闭时命中行要保留，重新激活时不用再判一次
    // （否则「expired 时删掉 → 恢复 active 时没行」就会漏拦，正是 P2 报的那条）。
    let afterId = 0;
    for (;;) {
      const batch = all<BlockedCandidate>(
        "SELECT id, source_id, title, summary FROM items WHERE id > ? ORDER BY id LIMIT ?",
        afterId,
        BLOCK_SCAN_BATCH,
      );
      for (const row of batch) {
        scanned += 1;
        const ruleId = matchRegexRule(row, matchers);
        if (ruleId !== null) matched.push({ id: row.id, ruleId });
        const keywordRuleId = matchGlobalKeywordRule(row, keywordMatchers);
        if (keywordRuleId !== null) keywordMatched.push({ id: row.id, ruleId: keywordRuleId });
      }
      if (batch.length < BLOCK_SCAN_BATCH) break;
      afterId = batch[batch.length - 1]!.id;
      await new Promise((resolve) => setImmediate(resolve));
    }

    // 短事务整体替换：只覆盖写，不覆盖上面的扫描（不会长时间持有写锁）。
    // 指纹和换表在同一个事务里：要么都生效，要么都不生效——否则指纹先写成功、
    // 换表失败，下次启动会认为「已经回填过」而不再重跑，命中集合就永久停在旧规则上。
    const now = new Date().toISOString();
    // 换表只做「整体替换」；指纹**不在这里写**（见下面补算之后）。
    tx(() => {
      run("DELETE FROM blocked_items");
      run("DELETE FROM blocked_keyword_items");
      for (const item of matched) {
        run(
          "INSERT OR REPLACE INTO blocked_items (item_id, rule_id, matched_at) VALUES (?, ?, ?)",
          item.id,
          String(item.ruleId),
          now,
        );
      }
      for (const item of keywordMatched) {
        run(
          "INSERT OR REPLACE INTO blocked_keyword_items (item_id, rule_id, matched_at) VALUES (?, ?, ?)",
          item.id,
          String(item.ruleId),
          now,
        );
      }
    });

    // 补算（R1 / S1a）：扫描期间被改写/新增的条目要以**最新内容**重新判定，
    // 否则「已扫过的条目在扫描后被改了标题」会被换表抹掉，该拦的没拦。
    //
    // 两个来源：
    //  1) 同进程写入路径记下的 id（syncBlockedForItems）；
    //  2) 跨进程改动 —— items.last_seen_at 在重建开始之后被推进的条目。
    //     采集进程重复命中时走 `UPDATE items SET … last_seen_at = ?`，所以「另一个进程改了标题」
    //     也能被这里捞回来（内存集合做不到）。代价是「重复见到但内容没变」的条目会被多算一次，
    //     结果幂等，可以接受。
    // 用本轮同一份规则快照，保证与扫描结果口径一致；补算期间又有写入就再补一轮。
    let patched = 0;
    const applied = new Set<number>();
    let leftover = 0;
    for (let round = 0; round <= MAX_PATCH_ROUNDS; round += 1) {
      const pending = new Set<number>(touched);
      for (const row of all<{ id: number }>("SELECT id FROM items WHERE last_seen_at >= ?", startedIso)) pending.add(row.id);
      for (const id of applied) pending.delete(id);
      leftover = pending.size;
      if (!leftover) break;
      if (round === MAX_PATCH_ROUNDS) break;
      const ids = [...pending];
      const rows = all<BlockedCandidate>(
        `SELECT id, source_id, title, summary FROM items WHERE id IN (${ids.map(() => "?").join(",")})`,
        ...ids,
      );
      // 补算要用**本轮同一份规则快照**（正则 + 关键词一起），否则口径会和扫描结果不一致
      patched += applyBlockedRows(rows, activeRules, false);
      for (const id of ids) applied.add(id);
    }
    if (leftover) {
      console.warn(`[blocklist] 重建期间的写入在 ${MAX_PATCH_ROUNDS} 轮补算后仍在变化，剩余 ${leftover} 条等下轮重建`);
    }

    // 指纹只在这一轮真正收尾后才写（S1b）：补算抛错就不会走到这里，下次启动会因为
    // 「指纹还是旧的」重新回填一遍。方向是 fail-safe —— 多跑一轮重建是幂等的，
    // 而「指纹写早了」会让命中集合永久停在旧规则上。
    markSignature(signature, matched.length + keywordMatched.length, scanned);

    lastScanScanned = scanned;
    return {
      scanned,
      blocked: matched.length,
      keywordBlocked: keywordMatched.length,
      patched,
      tookMs: Date.now() - started,
    };
  } finally {
    rebuildTouched = null;
  }
}


/**
 * 启动/迁移后的回填：只在「规则指纹与上次不同」时重建，重复运行是零操作。
 * 老库第一次升级时会把全表命中补上（分批，不长时间持锁）。
 */
export async function ensureBlockedItemsBackfill(): Promise<RebuildResult | null> {
  const rules = loadActiveBlockRules();
  const signature = `${regexRuleSignature(loadRegexRules(rules))}#${keywordRuleSignature(loadGlobalKeywordRules(rules))}`;
  if (storedSignature() === signature) return null;
  return rebuildRegexBlocked();
}

/**
 * 启动时这一次回填要不要「先等它跑完再开始接请求」。
 *
 * `blocked_items` 是空表（老库刚迁到 v35 / 新库首启）时，回填这几秒里正则规则对所有条目放行——
 * ensureBlockedItemsBackfill 注释里「沿用表里旧集合」只在已有集合时成立。
 * 已经有一份可用集合、只是规则指纹变了时不必等：旧集合继续过滤，后台跑完再整体替换。
 * 没有正则规则时也不用等：空表就是正确状态，重建是零操作。
 *
 * v50 起关键词命中也持久化了，同一个道理：全局关键词规则存在但 `blocked_keyword_items` 是空表时，
 * 这几秒里所有条目都会放行，所以也要等。
 */
export function blocklistBackfillNeedsAwait(): boolean {
  const rules = loadActiveBlockRules();
  if (loadRegexRules(rules).length > 0 && blockedItemCount() === 0) return true;
  return loadGlobalKeywordRules(rules).length > 0 && keywordBlockedItemCount() === 0;
}
