import assert from "node:assert/strict";
import { after, test } from "node:test";

/**
 * 慢 SQL / 事件循环阻塞两个排障开关（slowlog.ts）。
 *
 * 事故背景：v1.7.0 上线后 `/api/items` 几十秒、`/health` 全超时、`/rss.xml` 仍是 0.29s。
 * 「某个请求慢」和「主线程被占住」是两件事，观测手段也不同：
 *   - 慢在单条 SQL  → 可以加索引，slow-sql 日志能指到具体语句；
 *   - 慢在同步 JS（正则扫全表 / 大批量分类 / 大事务）→ 索引救不了，只能靠事件循环延迟发现。
 * 两个开关默认关（线上多打日志本身也是成本），这里钉住「默认关、开了才有输出」这两条不变量。
 */

test("默认关闭：SLOW_QUERY_MS / EVENT_LOOP_LAG_MS 都没配时不打日志、不改行为", async () => {
  delete process.env.SLOW_QUERY_MS;
  delete process.env.EVENT_LOOP_LAG_MS;
  const slowlog = await import("../src/server/slowlog.ts");
  assert.equal(slowlog.slowQueryEnabled, false, "默认不能开慢查询日志（每次查询都要读时钟）");
  assert.deepEqual(slowlog.slowLogConfig(), { slowQueryMs: 0, lagThresholdMs: 0 });
  // 关闭时调用是纯粹的 no-op：不该抛、也不该自己打开
  slowlog.noteQuery("all", "SELECT 1", 0, 0, 0);
  slowlog.startEventLoopMonitor();
  slowlog.stopEventLoopMonitorForTests();
});

test("阈值只认正数：0 / 负数 / 非数字都当作关闭", async () => {
  process.env.SLOW_QUERY_MS = "0";
  process.env.EVENT_LOOP_LAG_MS = "-5";
  const zero = await import(`../src/server/slowlog.ts?zero=${Date.now()}`);
  assert.equal(zero.slowLogConfig().slowQueryMs, 0);
  assert.equal(zero.slowLogConfig().lagThresholdMs, 0);

  process.env.SLOW_QUERY_MS = "abc";
  process.env.EVENT_LOOP_LAG_MS = "0";
  const nan = await import(`../src/server/slowlog.ts?nan=${Date.now()}`);
  assert.equal(nan.slowLogConfig().slowQueryMs, 0);
  assert.equal(nan.slowLogConfig().lagThresholdMs, 0);
  delete process.env.SLOW_QUERY_MS;
  delete process.env.EVENT_LOOP_LAG_MS;
});

test("开启后：超过阈值的语句打一行，且带上 prepare/exec 与 SQL 前缀（不含参数值）", async () => {
  process.env.SLOW_QUERY_MS = "50";
  const slowlog = await import(`../src/server/slowlog.ts?on=${Date.now()}`);
  assert.equal(slowlog.slowQueryEnabled, true);

  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.join(" ")); };
  try {
    // 低于阈值：不打
    slowlog.noteQuery("get", "SELECT COUNT(*) AS n FROM items WHERE id = ?", 1, 0, 10);
    assert.equal(lines.length, 0, "低于阈值不该打日志");
    // 高于阈值：打一行，含耗时、op、参数个数、SQL 前缀
    slowlog.noteQuery("get", "SELECT COUNT(*) AS n FROM items WHERE status = ? AND deleted_at IS NULL", 1, 2, 120);
    assert.equal(lines.length, 1, "超过阈值必须打一行");
    const line = lines[0]!;
    assert.match(line, /\[slow-sql\] 122ms/, "要能看出总耗时");
    assert.match(line, /prepare 2 \/ exec 120/, "prepare 与 exec 要分开（长 SQL 可能慢在 prepare）");
    assert.match(line, /op=get params=1/, "要带上 op 与参数个数");
    assert.match(line, /SELECT COUNT\(\*\) AS n FROM items/, "要带上 SQL 前缀");
    // 同一形态 5 秒内不重复打印（采集/列表请求会一直重复同一条）
    slowlog.noteQuery("get", "SELECT COUNT(*) AS n FROM items WHERE status = ? AND deleted_at IS NULL", 1, 0, 200);
    assert.equal(lines.length, 1, "同一形态要限流，不然日志会盖住别的东西");
  } finally {
    console.warn = original;
    delete process.env.SLOW_QUERY_MS;
  }
});

test("事件循环延迟：主线程被同步占住时能报出阻塞毫秒数", async () => {
  process.env.EVENT_LOOP_LAG_MS = "60";
  const slowlog = await import(`../src/server/slowlog.ts?lag=${Date.now()}`);
  assert.equal(slowlog.slowLogConfig().lagThresholdMs, 60);
  const lines: string[] = [];
  slowlog.startEventLoopMonitor((msg: string) => lines.push(msg));
  slowlog.setCurrentRequest("/api/items");
  try {
    // 模拟一段同步 JS 把主线程占住 450ms（采集批处理 / 全表正则 / 大批量分类都是这个形态）。
    // 必须长于监控周期（200ms）：定时器要到「原本该触发的那一 tick」才量得出迟到多少毫秒。
    const until = Date.now() + 450;
    while (Date.now() < until) { /* 同步空转 */ }
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.ok(lines.length > 0, "阻塞超过阈值必须告警");
    assert.match(lines[0]!, /\[event-loop\] 主线程被占用 \d+ms/);
    assert.match(lines[0]!, /\/api\/items/, "告警要能指到当时在处理哪个请求");
  } finally {
    slowlog.setCurrentRequest(null);
    slowlog.stopEventLoopMonitorForTests();
    delete process.env.EVENT_LOOP_LAG_MS;
  }
});

after(() => {
  delete process.env.SLOW_QUERY_MS;
  delete process.env.EVENT_LOOP_LAG_MS;
});
