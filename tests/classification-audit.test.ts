import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Hono } from "hono";

/**
 * B2 + B3：分类审计从「GET 同步跑全表」改成快照读取 + 后台分批，重判从「LIMIT 6000 一把梭」改成游标续跑。
 * 这里用真实 SQLite（内存库）与真实路由，断言的是行为不是实现细节。
 */
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.AI_MODEL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { registerApi } = await import("../src/server/routes.ts");
const { ensureSources } = await import("../src/server/collectors/index.ts");
const { reclassifyStoredItems, runClassificationAudit, AUDIT_BATCH_SIZE } = await import("../src/server/ai-admin.ts");
const { saveClassificationAudit } = await import("../src/server/classification-settings.ts");

const app = new Hono();
const stamp = new Date().toISOString();
/** 明显需要被重判的行：category=other / kind=deal，标题是「免费领取…」 */
const SEEDED = 1200;

before(() => {
  db.migrate();
  ensureSources();
  registerApi(app);
  const insert = db.getDb().prepare(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, content, summary, first_seen_at, last_seen_at, published_at)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, 'other', 'deal', 40, 0, NULL, 'active', ?, '摘要', ?, ?, ?)`,
  );
  db.tx(() => {
    for (let i = 1; i <= SEEDED; i += 1) {
      insert.run(
        i,
        `audit-${i}`,
        `https://example.com/audit/${i}`,
        `example.com/audit/${i}`,
        `免费领取软件授权 ${i}`,
        `audit-title-${i}`,
        "正文正文正文".repeat(20),
        stamp,
        stamp,
        stamp,
      );
    }
  });
});

const activeIdsDesc = () =>
  (db.all<{ id: number }>("SELECT id FROM items WHERE status = 'active' ORDER BY id DESC").map((r) => r.id));

const readClassification = async () =>
  (await (await app.request("/api/admin/classification")).json()) as {
    settings: { guardEnabled: boolean };
    audit: { scanned: number; updated: number; rerouted: number; batches: number; generatedAt: string; samples: unknown[] } | null;
    auditState: "ok" | "stale" | "missing";
    auditAgeMs: number | null;
    auditRunning: { startedAt: string; scanned: number } | null;
  };

test("B2：GET 只读快照，绝不现场跑全量重算", async () => {
  db.run("DELETE FROM settings WHERE key = 'classification_audit'");
  const started = Date.now();
  const body = await readClassification();
  const elapsed = Date.now() - started;
  // 没有快照就是 missing：以前这个接口会同步把 1200 行全算一遍再返回（audit.scanned === 1200）
  assert.equal(body.audit, null);
  assert.equal(body.auditState, "missing");
  assert.equal(body.auditAgeMs, null);
  assert.equal(body.auditRunning, null);
  // 读一行 settings 的代价：远小于一次全表重算（下面的 audit 用例会给出真实耗时对比）
  assert.ok(elapsed < 500, `GET 应该只读快照，实际 ${elapsed}ms`);
});

test("B2：POST audit 在后台分批跑完并写入快照，不阻塞请求", async () => {
  const started = await app.request("/api/admin/classification/audit", { method: "POST" });
  assert.equal(started.status, 200);
  const startedBody = (await started.json()) as { started: boolean; auditRunning: { scanned: number } | null };
  assert.equal(startedBody.started, true);

  // 同一时刻再点一次：应当被挡住（后台已在跑），不重复计算
  const again = await app.request("/api/admin/classification/audit", { method: "POST" });
  assert.equal(again.status, 409);

  for (let i = 0; i < 200; i += 1) {
    const body = await readClassification();
    if (!body.auditRunning) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const body = await readClassification();
  assert.equal(body.auditRunning, null);
  assert.equal(body.auditState, "ok");
  assert.ok(body.audit, "审计完成后必须有快照");
  assert.equal(body.audit!.scanned, SEEDED);
  assert.equal(body.audit!.batches, Math.ceil(SEEDED / AUDIT_BATCH_SIZE));
  assert.ok(body.audit!.rerouted > 0);
});

test("B2：快照超过 24 小时标 stale，新鲜快照标 ok", async () => {
  const snapshot = { scanned: 7, updated: 1, movedFromOther: 0, rerouted: 2, batches: 1, durationMs: 12, samples: [] };
  saveClassificationAudit({ ...snapshot, generatedAt: new Date(Date.now() - 25 * 3_600_000).toISOString() });
  const stale = await readClassification();
  assert.equal(stale.auditState, "stale");
  assert.ok((stale.auditAgeMs ?? 0) > 24 * 3_600_000);
  // 过期数据仍然返回（便于对照），但状态明确是 stale，面板会写明「快照已过期」
  assert.equal(stale.audit!.scanned, 7);

  saveClassificationAudit({ ...snapshot, generatedAt: new Date().toISOString() });
  const fresh = await readClassification();
  assert.equal(fresh.auditState, "ok");
  assert.ok((fresh.auditAgeMs ?? Infinity) < 60_000);
});

test("B3：重判按游标分批续跑，三轮覆盖全表且不重不漏", () => {
  const expected = activeIdsDesc();
  assert.equal(expected.length, SEEDED);

  const batches: Array<{ scanned: number; updated: number; hasMore: boolean; nextAfterId: number | null }> = [];
  let afterId: number | undefined;
  for (;;) {
    const batch = reclassifyStoredItems("all", { dryRun: true, afterId, batchSize: 500 });
    batches.push({ scanned: batch.scanned, updated: batch.updated, hasMore: batch.hasMore, nextAfterId: batch.nextAfterId });
    if (!batch.hasMore) break;
    assert.ok(batch.nextAfterId !== null);
    // 游标必须严格前进（id 倒序），否则会死循环或重复扫描
    assert.ok(afterId === undefined || batch.nextAfterId! < afterId);
    afterId = batch.nextAfterId!;
  }

  assert.deepEqual(batches.map((b) => b.scanned), [500, 500, 200]);
  assert.deepEqual(batches.map((b) => b.hasMore), [true, true, false]);
  assert.equal(batches.at(-1)!.nextAfterId, null);
  // 三批的 id 区间正好铺满全表：第一批发的是最新 500 条，最后一批是最老的 200 条
  assert.equal(batches[0]!.nextAfterId, expected[499]);
  assert.equal(batches[1]!.nextAfterId, expected[999]);

  // 与一次性跑完（batchSize 2000）对照：扫描数与「待修正」数完全一致，说明分批既没漏也没重
  const single = reclassifyStoredItems("all", { dryRun: true, batchSize: 2000 });
  assert.equal(single.scanned, SEEDED);
  assert.equal(batches.reduce((sum, b) => sum + b.scanned, 0), single.scanned);
  assert.equal(batches.reduce((sum, b) => sum + b.updated, 0), single.updated);
  assert.ok(single.updated > 0);
});

test("B3：dryRun 只统计不写库", () => {
  const before = db.get<{ category: string; kind: string; score: number }>(
    "SELECT category, kind, score FROM items WHERE id = 1",
  )!;
  const audit = reclassifyStoredItems("all", { dryRun: true, batchSize: 100 });
  assert.ok(audit.updated > 0, "这批数据本来会被修正");
  const after = db.get<{ category: string; kind: string; score: number }>(
    "SELECT category, kind, score FROM items WHERE id = 1",
  )!;
  assert.deepEqual({ ...after }, { ...before });
  // 全表也没有被写：其它行同样保持 other/deal
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE category != 'other' OR kind != 'deal'")!.n, 0);
});

test("B3：非 dryRun 写入仍然生效，且分批评分与一次性一致", () => {
  const single = reclassifyStoredItems("all", { dryRun: true, batchSize: 2000 });
  let afterId: number | undefined;
  let written = 0;
  for (;;) {
    const batch = reclassifyStoredItems("all", { afterId, batchSize: 500 });
    written += batch.updated;
    if (!batch.hasMore) break;
    afterId = batch.nextAfterId!;
  }
  assert.equal(written, single.updated);
  const changed = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE category != 'other' AND kind != 'deal'")!.n;
  assert.ok(changed > 0, "非 dryRun 应该真的把库改了");
});

test("B2：审计任务不会并发跑两次（第二次调用直接返回）", async () => {
  db.run("DELETE FROM settings WHERE key = 'classification_audit'");
  const first = runClassificationAudit();
  const second = runClassificationAudit();
  await Promise.all([first, second]);
  const body = await readClassification();
  assert.ok(body.audit);
  assert.equal(body.audit!.batches, Math.ceil(SEEDED / AUDIT_BATCH_SIZE));
});
