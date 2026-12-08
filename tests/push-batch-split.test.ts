import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * 攒批正文按段切分（推送超 4096 被 Telegram 400 整批丢的修复）。
 *
 * 旧行为：`[batchTitle, "", ...blocks].join("\n").trim()` 一把发出去，满批（maxPerBatch 到 20、
 * 每条带标题/来源/分数/AI 理由/兑换码/URL）轻松过 4096，Telegram 直接 HTTP 400，一条都发不出去。
 * 新行为：只在**条目边界**切段，每段 ≤ 4000，段序保持；段里带上 itemId 供失败按段重试。
 *
 * 这里只测切分本身（纯函数）：满批超长怎么切、切点是否只在条目之间、
 * 条目不重不漏、以及「只有一段时与旧输出逐字节一致」。
 */
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.TELEGRAM_CHAT_ID = "12345";
process.env.ENABLE_SCHEDULER = "false";

const { MAX_MESSAGE_CHARS, itemBlock, splitBatchIntoSegments } = await import("../src/server/push.ts");
const { DEFAULT_SETTINGS } = await import("../src/server/push.ts");

/** 造一条真正由 itemBlock 渲染的正文，长度贴近线上满批的样子（长标题 + 长 AI 理由 + 兑换码 + URL）。 */
function rendered(id: number, titleLen = 110, reasonLen = 120) {
  const item = {
    id,
    title: `${id} ` + "福利".repeat(Math.ceil(titleLen / 2)),
    url: `https://example.com/a/very/long/path/for/item/${id}`,
    score: 88,
    codes: ["CODE-" + id, "ANOTHER-CODE-" + id],
    expiresAt: null,
    publishedAt: new Date().toISOString(),
    price: 0,
    isFree: true,
    aiKeep: true,
    aiReason: "限时免费 ".repeat(Math.ceil(reasonLen / 4)),
    kind: "freebie",
    category: "software",
    obtain: "free",
    summary: "摘要",
    canonicalId: null,
  };
  return { id, text: itemBlock("rss-nodeseek", item, DEFAULT_SETTINGS, id, []).join("\n") };
}

/** 旧实现的段正文拼法（保留它就是为了证明「只有一段时输出没变」）。 */
function legacyText(title: string, items: { text: string }[]): string {
  const blocks: string[] = [];
  for (const item of items) {
    blocks.push(...item.text.split("\n"));
    blocks.push("");
  }
  return [title, "", ...blocks].join("\n").trim();
}

test("满批 20 条超长正文被切成多段：每段 ≤ 4000、切点只在条目之间、条目不重不漏", () => {
  const items = Array.from({ length: 20 }, (_, i) => rendered(i + 1));
  assert.ok(
    legacyText("📦 本轮新发现 20 条", items).length > MAX_MESSAGE_CHARS,
    "前置条件：满批确实超过 4000 字符（旧实现就是在这里吃 400）",
  );

  const segments = splitBatchIntoSegments("📦 本轮新发现 20 条", items);
  assert.ok(segments.length > 1, "超长正文必须被切成多段");

  for (const [index, segment] of segments.entries()) {
    assert.ok(
      segment.text.length <= MAX_MESSAGE_CHARS,
      `第 ${index + 1} 段 ${segment.text.length} 字符，必须 ≤ ${MAX_MESSAGE_CHARS}`,
    );
  }

  // 条目不重不漏、段序保持
  const flat = segments.flatMap((s) => s.itemIds);
  assert.deepEqual(flat, items.map((i) => i.id), "条目按原顺序完整落到各段，一条不丢一条不重");

  // 切点只在条目边界：段里出现的每一条都是原样整块，且段的结尾正好是一个完整条目的结尾
  const renderedById = new Map(items.map((item) => [item.id, item]));
  for (const [index, segment] of segments.entries()) {
    for (const id of segment.itemIds) {
      const item = renderedById.get(id)!;
      assert.ok(segment.text.includes(item.text), `第 ${id} 条的整块正文必须原样出现在这段里（没被切断）`);
    }
    const last = renderedById.get(segment.itemIds.at(-1)!)!;
    assert.ok(segment.text.endsWith(last.text), `第 ${index + 1} 段必须以完整条目 #${last.id} 结尾，不能在块中间切断`);
  }
});

test("续段带续标，首段仍然是 batchTitle", () => {
  const items = Array.from({ length: 12 }, (_, i) => rendered(i + 1, 110, 200));
  const segments = splitBatchIntoSegments("📦 本轮新发现 12 条", items);
  assert.ok(segments.length >= 2, "前置条件：至少切成两段");
  assert.ok(segments[0]!.text.startsWith("📦 本轮新发现 12 条"), "首段沿用原标题");
  for (let i = 1; i < segments.length; i += 1) {
    assert.ok(
      segments[i]!.text.startsWith(`📦 续 ${i + 1}/${segments.length}`),
      `第 ${i + 1} 段要带续标「📦 续 ${i + 1}/${segments.length}」`,
    );
  }
});

test("只有一段时输出与旧行为逐字节一致", () => {
  const items = Array.from({ length: 3 }, (_, i) => rendered(i + 1));
  const title = "📦 本轮新发现 3 条";
  const segments = splitBatchIntoSegments(title, items);
  assert.equal(segments.length, 1, "3 条装得下就只发一段");
  assert.equal(segments[0]!.text, legacyText(title, items), "单段输出必须和旧实现一模一样");
  assert.deepEqual(segments[0]!.itemIds, [1, 2, 3]);
});

test("单条自己就超长时独占一段（切不动，不能把条目切开）", () => {
  const long = rendered(1, 3000, 3000);
  const short = rendered(2);
  const segments = splitBatchIntoSegments("📦 本轮新发现 2 条", [long, short]);
  assert.equal(segments.length, 2, "超长那条不能被别的条目并进去，也不能被切开");
  assert.deepEqual(segments[0]!.itemIds, [1]);
  assert.deepEqual(segments[1]!.itemIds, [2]);
  assert.ok(segments[0]!.text.includes("https://example.com/a/very/long/path/for/item/1"), "超长条目整块保留");
});

test("空批次不产生空段", () => {
  assert.deepEqual(splitBatchIntoSegments("标题", []), []);
});
