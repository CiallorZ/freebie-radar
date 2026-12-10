/**
 * 线上排障用的最小可观测层：慢 SQL 日志 + 事件循环阻塞告警。
 *
 * 为什么需要它（v1.7.0 上线事故的教训）：
 * 那次故障是「特定路径堵住事件循环」——`/api/items` 要几十秒，`/rss.xml` 仍是 0.29s，
 * `/health` 连着 5 次超时。这类问题光看访问日志只看到「请求慢」，看不出慢在
 * ① 某条 SQL（可以加索引），还是 ② 一段同步 JS（索引救不了，只能改逻辑）。
 * 两者的观测手段不同，所以这里给两个独立开关，默认都关：
 *
 *   SLOW_QUERY_MS        > 0 时打印「prepare + 执行」耗时超过阈值的语句（含 SQL 前缀与参数个数）
 *   EVENT_LOOP_LAG_MS    > 0 时挂一个定时器测事件循环延迟，超过阈值就打印「阻塞了多少毫秒 + 当前请求」
 *
 * 用 `pnpm dev` 时想临时打开：`SLOW_QUERY_MS=200 EVENT_LOOP_LAG_MS=1000 pnpm dev`。
 * 两个开关关掉时唯一的成本是两个数字比较（`slowed.enabled` 为假直接返回），
 * 不开日志时的行为与没有这个文件逐字节一致。
 */

/** 关闭时的哨兵值：0 表示不记录（阈值必须为正才启用）。 */
function readThreshold(name: string): number {
  const raw = Number(process.env[name] ?? 0);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

const slowQueryMs = readThreshold("SLOW_QUERY_MS");

/** true 时 db.ts 的 all/get/run 才会计时；false 时它们走原来的直通路径。 */
export const slowQueryEnabled = slowQueryMs > 0;

/** 日志里 SQL 只留开头这么多字符：慢查询的形态（表名、WHERE 首项、ORDER BY）足够定位，拼进日志的参数量无关。 */
const SQL_PREVIEW_CHARS = 300;

function collapse(sql: string): string {
  const oneLine = sql.replace(/\s+/g, " ").trim();
  return oneLine.length > SQL_PREVIEW_CHARS ? `${oneLine.slice(0, SQL_PREVIEW_CHARS)}…` : oneLine;
}

/** 同一条 SQL 连续刷屏没有意义：同一形态 + 同一耗时档，MIN_REPEAT_MS 内只打一次。 */
const MIN_REPEAT_MS = 5_000;
const lastLogged = new Map<string, number>();

/**
 * 记录一条已完成的语句。
 *
 * @param op        all / get / run
 * @param sql       原始 SQL（只截前缀）
 * @param params    参数个数（不打印具体值：条目标题/链接里有个人信息）
 * @param prepareMs 语句准备耗时（node:sqlite 没有语句缓存，长 SQL 的 prepare 本身可能很贵）
 * @param execMs    执行耗时
 */
export function noteQuery(op: "all" | "get" | "run", sql: string, params: number, prepareMs: number, execMs: number): void {
  if (!slowQueryEnabled) return;
  const total = prepareMs + execMs;
  if (total < slowQueryMs) return;
  const preview = collapse(sql);
  const key = `${op}:${preview.slice(0, 80)}`;
  const now = Date.now();
  const last = lastLogged.get(key) ?? 0;
  if (now - last < MIN_REPEAT_MS) return;
  lastLogged.set(key, now);
  if (lastLogged.size > 500) lastLogged.clear();
  console.warn(`[slow-sql] ${total.toFixed(0)}ms (prepare ${prepareMs.toFixed(0)} / exec ${execMs.toFixed(0)}) op=${op} params=${params} :: ${preview}`);
}

/* ------------------------------------------------------------------ *
 * 事件循环延迟：同步 JS 把主线程占住时，慢 SQL 日志里什么都没有
 * ------------------------------------------------------------------ */

let currentRequestPath: string | null = null;
let monitorTimer: ReturnType<typeof setInterval> | null = null;

/**
 * 记录「当前正在处理哪个请求」。
 *
 * 只影响日志内容，不做任何隔离：node 是单线程，同一时刻只有一个请求在跑，
 * 一个模块级变量就是准确的（异步等待期间可能被别的请求覆盖，但那时主线程并没有被占住，
 * 告警也不会触发——真正需要归因的正是「占住主线程」的那一刻）。
 */
export function setCurrentRequest(path: string | null): void {
  currentRequestPath = path;
}

const LAG_INTERVAL_MS = 200;
const lagThresholdMs = readThreshold("EVENT_LOOP_LAG_MS");

/**
 * 启动事件循环延迟监控（幂等；阈值未配置时什么都不做）。
 *
 * 原理：setInterval 每 200ms 触发一次，记下「预期触发时刻」与「实际触发时刻」的差。
 * 主线程被一段同步代码占住 N 秒时，这个差就是 N 秒——这正是「/health 连测 5 次全超时」
 * 那种现象的直接证据，而且它不需要给每个可疑函数埋点。
 */
export function startEventLoopMonitor(log: (msg: string) => void = console.warn): void {
  if (lagThresholdMs <= 0 || monitorTimer) return;
  let expected = Date.now() + LAG_INTERVAL_MS;
  monitorTimer = setInterval(() => {
    const now = Date.now();
    const lag = now - expected;
    if (lag >= lagThresholdMs) {
      const where = currentRequestPath ? `，阻塞结束时仍在处理 ${currentRequestPath}` : "";
      log(`[event-loop] 主线程被占用 ${lag}ms${where}。若 slow-sql 里没有对应记录，说明阻塞来自同步 JS（正则扫描 / 大事务 / 大批量分类），不是单条 SQL。`);
    }
    expected = now + LAG_INTERVAL_MS;
  }, LAG_INTERVAL_MS);
  // 定时器不应该拖住进程退出
  monitorTimer.unref?.();
}

/** 测试用：停掉监控并清空去重表。 */
export function stopEventLoopMonitorForTests(): void {
  if (monitorTimer) clearInterval(monitorTimer);
  monitorTimer = null;
  lastLogged.clear();
}

/** 测试用：读取当前阈值，断言「未配置 = 关闭」。 */
export function slowLogConfig(): { slowQueryMs: number; lagThresholdMs: number } {
  return { slowQueryMs, lagThresholdMs };
}

