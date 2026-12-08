import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { after, before, test, type TestContext } from "node:test";

Object.assign(process.env, {
  DATABASE_PATH: ":memory:", ENABLE_SCHEDULER: "false",
  AI_BASE_URL: "", AI_MODEL: "", AI_API_KEY: "",
  PUSH_CHANNEL: "none", TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "",
  SITE_MODE: "selfhost", ADMIN_TOKEN: "ai-review-test",
});

const { closeDb, get, migrate, run } = await import("../src/server/db.ts");
const { DEFAULT_AI_SETTINGS, reviewItems, saveAiSettings } = await import("../src/server/enrich/ai-settings.ts");
const { reviewFreshNow } = await import("../src/server/enrich/ai-queue.ts");

const settings = {
  ...DEFAULT_AI_SETTINGS,
  enabled: true,
  baseUrl: "https://ai-review.invalid/v1",
  apiKey: "",
  model: "fixture",
  batchSize: 2,
  concurrency: 2,
  learnFromFeedback: false,
  aiDedupEnabled: false,
};
type PayloadItem = { index: number; title: string; summary: string };
const items = [0, 1, 2, 3].map((i) => ({
  externalId: String(i), title: `免费领取模型额度 ${i}`, summary: "公开活动",
  url: `https://example.invalid/ai-review/${i}`,
}));
function verdicts(payload: PayloadItem[]) {
  return payload.map((item) => ({
    index: item.index, keep: true, kind: "freebie", category: "ai",
    obtain: "free", quality: 4, reason: `fixture ${item.index}`,
  }));
}
function mockAi(t: TestContext, respond: (payload: PayloadItem[]) => unknown) {
  const requests: PayloadItem[][] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), `${settings.baseUrl}/chat/completions`);
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const payload = JSON.parse(body.messages[1]!.content) as PayloadItem[];
    requests.push(payload);
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(respond(payload)) } }] }), {
      headers: { "content-type": "application/json" },
    });
  });
  return requests;
}

before(() => {
  migrate();
  saveAiSettings(settings);
});
after(() => closeDb());

test("推送前同步审核与普通审核使用同一份正文证据", async (t) => {
  const requests = mockAi(t, verdicts);
  const now = new Date().toISOString();
  const item = { ...items[0]!, content: "领取须充值99元，且仅限新用户。" };
  const row = run(
    `INSERT INTO items(source_id,external_id,url,url_key,title,summary,content,first_seen_at,last_seen_at)
     VALUES(?,?,?,?,?,?,?,?,?)`,
    "review-fixture", item.externalId, item.url, "review-body", item.title, item.summary, item.content, now, now,
  );
  await reviewFreshNow([{ ...item, itemId: Number(row.lastInsertRowid), sourceId: "review-fixture" }]);
  await reviewItems([item], settings);
  assert.equal(requests.length, 2);
  assert.ok(requests[0]![0]!.summary.includes("充值99元"));
  assert.deepEqual(requests[0], requests[1]);
});

test("合法返回允许乱序，false 保持布尔拒绝且跨批索引不串位", async (t) => {
  mockAi(t, (payload) => verdicts(payload).map((v) => ({ ...v, keep: v.index % 2 === 0 })).reverse());
  const result = await reviewItems(items, settings);
  assert.equal(result?.size, 4);
  for (let i = 0; i < items.length; i += 1) assert.equal(result?.get(i)?.keep, i % 2 === 0);
});

test("兼容缺省 kind/obtain/quality 的合法旧模型返回", async (t) => {
  mockAi(t, (payload) => payload.map((item) => ({ index: item.index, keep: true, category: "ai", reason: "有效内容" })));
  const result = await reviewItems(items.slice(0, 1), settings);
  assert.equal(result?.get(0)?.keep, true);
  assert.equal(result?.get(0)?.kind, undefined);
  assert.equal(result?.get(0)?.obtain, undefined);
});

test("无效 AI 补审不覆盖条目，也不把未审条目标记成通过", async (t) => {
  mockAi(t, (payload) => verdicts(payload).map((v) => ({ ...v, keep: "false" })));
  const now = new Date().toISOString();
  const item = items[1]!;
  const row = run(
    `INSERT INTO items(source_id,external_id,url,url_key,title,summary,kind,first_seen_at,last_seen_at)
     VALUES(?,?,?,?,?,?,'info',?,?)`,
    "review-fixture", item.externalId, item.url, "review-invalid", item.title, item.summary, now, now,
  );
  const itemId = Number(row.lastInsertRowid);
  const result = await reviewFreshNow([{ ...item, itemId, sourceId: "review-fixture" }]);
  assert.equal(result.size, 0);
  const stored = get<{ ai: string | null; ai_keep: number | null; kind: string }>("SELECT ai,ai_keep,kind FROM items WHERE id=?", itemId)!;
  assert.equal(stored.ai, null);
  assert.equal(stored.ai_keep, null);
  assert.equal(stored.kind, "info");
});

const invalidCases: Array<{ name: string; mutate: (payload: PayloadItem[]) => unknown }> = [
  { name: 'keep="false" 不能被当成 true', mutate: (p) => verdicts(p).map((v) => ({ ...v, keep: "false" })) },
  { name: "缺失 keep 不能标成已审核", mutate: (p) => verdicts(p).map(({ keep: _keep, ...v }) => v) },
  { name: "非法分类不能落库", mutate: (p) => verdicts(p).map((v) => ({ ...v, category: "invented-category" })) },
  { name: "非法形态不能落库", mutate: (p) => verdicts(p).map((v) => ({ ...v, kind: "invented-kind" })) },
  { name: "非法获取方式不能落库", mutate: (p) => verdicts(p).map((v) => ({ ...v, obtain: "invented-obtain" })) },
  { name: "字符串质量分不能当成有效评分", mutate: (p) => verdicts(p).map((v) => ({ ...v, quality: "5" })) },
  { name: "越界质量分不能当成有效评分", mutate: (p) => verdicts(p).map((v) => ({ ...v, quality: 6 })) },
  { name: "非文本理由不能落库", mutate: (p) => verdicts(p).map((v) => ({ ...v, reason: 42 })) },
  { name: "字符串索引不能导致空结果被记成功", mutate: (p) => verdicts(p).map((v) => ({ ...v, index: String(v.index) })) },
  { name: "小数索引不能串位", mutate: (p) => verdicts(p).map((v) => ({ ...v, index: v.index + 0.5 })) },
  { name: "其他批次的索引不能污染当前批次", mutate: (p) => verdicts(p).map((v) => ({ ...v, index: v.index + 2 })) },
  { name: "重复索引不能覆盖另一条资源", mutate: (p) => verdicts(p).map((v) => ({ ...v, index: p[0]!.index })) },
  { name: "漏判条目不能把批次记为全部成功", mutate: (p) => verdicts(p).slice(0, 1) },
  { name: "空数组不能把批次记为全部成功", mutate: () => [] },
];
for (const { name, mutate } of invalidCases) {
  test(`AI 响应校验：${name}`, async (t) => {
    const requests = mockAi(t, mutate);
    const result = await reviewItems(items.slice(0, 2), settings);
    assert.equal(result, null);
    assert.equal(requests.length, 2, "无效结果沿用一次重试，仍无效则保持未审");
  });
}

test("一批失败不丢弃另一批的有效结论，重试索引不覆盖已成功批次", async (t) => {
  const requests = mockAi(t, (payload) => verdicts(payload).map((v) => ({ ...v, index: v.index % 2 })));
  const result = await reviewItems(items, settings);
  assert.equal(result?.size, 2);
  assert.equal(result?.get(0)?.reason, "fixture 0");
  assert.equal(result?.get(1)?.reason, "fixture 1");
  assert.equal(result?.has(2), false);
  assert.equal(result?.has(3), false);
  assert.equal(requests.length, 3);
});

test("无效返回重试成功后使用完整的有效批次", async (t) => {
  let attempt = 0;
  mockAi(t, (payload) => ++attempt === 1 ? [] : verdicts(payload));
  const result = await reviewItems(items.slice(0, 2), settings);
  assert.equal(attempt, 2);
  assert.equal(result?.size, 2);
});

test("协议类型 response 时改走 /responses，并只取 message.output_text", async (t) => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url: String(input), body });
    const input_ = body.input as string;
    const payload = JSON.parse(input_) as PayloadItem[];
    const output = [
      { type: "reasoning", content: [{ type: "reasoning_text", text: "不该被当成结论" }] },
      { type: "message", content: [{ type: "output_text", text: JSON.stringify(verdicts(payload)) }] },
    ];
    return new Response(JSON.stringify({ status: "completed", output }), {
      headers: { "content-type": "application/json" },
    });
  });

  const map = await reviewItems(items.slice(0, 2), { ...settings, protocol: "response" });
  assert.equal(calls.length, 1, "两次批量并发但同一批只发一次");
  assert.equal(calls[0]!.url, "https://ai-review.invalid/v1/responses");
  assert.equal(typeof calls[0]!.body.instructions, "string", "系统提示词走 instructions");
  assert.equal(calls[0]!.body.temperature, undefined, "Responses 不传 temperature");
  assert.equal(map?.size, 2, "只取 output_text，推理输出被跳过");
  assert.equal(map?.get(0)?.category, "ai");
});

test("协议类型 anthropic 时改走 /messages，系统提示词走顶层 system 且必带 max_tokens", async (t) => {
  const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url: String(input), body, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    const messages = body.messages as { content: string }[];
    const payload = JSON.parse(messages[0]!.content) as PayloadItem[];
    // 诱饵：非 text 块里塞一份"错误结论"。若抽取逻辑漏了 type 过滤，map 会拿到这份假结论。
    const decoy = JSON.stringify(payload.map((p) => ({
      index: p.index, keep: false, kind: "noise", category: "other", obtain: "paid", quality: 1, reason: "诱饵结论",
    })));
    const content = [
      { type: "thinking", thinking: decoy, signature: "sig" },
      { type: "redacted_thinking", data: "opaque", text: decoy },
      { type: "text", text: JSON.stringify(verdicts(payload)) },
      { type: "tool_use", id: "t1", name: "x", input: {}, text: decoy },
    ];
    return new Response(JSON.stringify({ type: "message", content, stop_reason: "end_turn" }), {
      headers: { "content-type": "application/json" },
    });
  });

  const map = await reviewItems(items.slice(0, 2), { ...settings, apiKey: "sk-ant-test", protocol: "anthropic" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://ai-review.invalid/v1/messages");
  assert.equal(typeof calls[0]!.body.system, "string", "系统提示词走顶层 system");
  assert.equal(typeof calls[0]!.body.max_tokens, "number", "max_tokens 是 Anthropic 的必填项");
  assert.equal(calls[0]!.body.temperature, undefined, "Anthropic 不传 temperature");
  // 两个鉴权头都要发：官方主推 Bearer，中转站多数只认 x-api-key。
  assert.equal(calls[0]!.headers["x-api-key"], "sk-ant-test");
  assert.equal(calls[0]!.headers["authorization"], "Bearer sk-ant-test");
  assert.equal(calls[0]!.headers["anthropic-version"], "2023-06-01");
  const messages = calls[0]!.body.messages as { role: string; content: string }[];
  assert.deepEqual(messages.map((m) => m.role), ["user"], "system 不是 messages 里的角色");
  // 过滤生效才会取到 text 块；漏了过滤会拿到诱饵结论（keep=false）。
  assert.equal(map?.size, 2, "只取 text 块");
  assert.equal(map?.get(0)?.keep, true, "不能被思考/工具块里的诱饵结论顶替");
  assert.equal(map?.get(0)?.reason, "fixture 0");
});

test("Anthropic 的 max_tokens 截断、refusal 与上下文超限都判失败", async (t) => {
  // 故意返回**完整合法**的 JSON：守卫若被删掉，结论会被采纳，断言才有判别力。
  let stopReason = "";
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const payload = JSON.parse((body.messages as { content: string }[])[0]!.content) as PayloadItem[];
    return new Response(JSON.stringify({
      type: "message",
      content: [{ type: "text", text: JSON.stringify(verdicts(payload)) }],
      stop_reason: stopReason,
    }), { headers: { "content-type": "application/json" } });
  });

  stopReason = "max_tokens";
  assert.equal(await reviewItems(items.slice(0, 2), { ...settings, protocol: "anthropic" }), null, "截断不能当结论");

  stopReason = "refusal";
  assert.equal(await reviewItems(items.slice(0, 2), { ...settings, protocol: "anthropic" }), null, "拒绝回答不能当结论");

  stopReason = "model_context_window_exceeded";
  assert.equal(await reviewItems(items.slice(0, 2), { ...settings, protocol: "anthropic" }), null, "上下文超限不能当结论");

  stopReason = "end_turn";
  assert.equal((await reviewItems(items.slice(0, 2), { ...settings, protocol: "anthropic" }))?.size, 2, "正常结束要能取到结论");
});

test("模型档案里的最大输出与思考档位进入 Anthropic 请求体", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const payload = JSON.parse((bodies.at(-1)!.messages as { content: string }[])[0]!.content) as PayloadItem[];
    return new Response(JSON.stringify({
      type: "message",
      content: [{ type: "text", text: JSON.stringify(verdicts(payload)) }],
      stop_reason: "end_turn",
    }), { headers: { "content-type": "application/json" } });
  });

  const effort = (level: string, value: string) => [{ level: "off", value: "" }, { level, value }];

  // adaptive 代：thinking 只做开关，力度走 output_config.effort，绝不能塞进 thinking 对象。
  await reviewItems(items.slice(0, 2), {
    ...settings, protocol: "anthropic",
    profile: { maxOutputTokens: 8192, anthropicThinking: "adaptive", reasoningEfforts: effort("high", "high") },
    reasoningLevel: "high",
  });
  assert.equal(bodies.at(-1)!.max_tokens, 8192, "最大输出取自模型档案");
  assert.deepEqual(bodies.at(-1)!.thinking, { type: "adaptive" });
  assert.deepEqual(bodies.at(-1)!.output_config, { effort: "high" });
  assert.equal((bodies.at(-1)!.thinking as Record<string, unknown>).effort, undefined, "thinking 对象没有 effort 字段");

  // budget 代：必须带 budget_tokens，且严格小于 max_tokens。
  await reviewItems(items.slice(0, 2), {
    ...settings, protocol: "anthropic",
    profile: { maxOutputTokens: 8192, anthropicThinking: "budget", reasoningEfforts: effort("high", "3000") },
    reasoningLevel: "high",
  });
  const budgetBody = bodies.at(-1)!;
  assert.equal((budgetBody.thinking as { type?: string }).type, "enabled");
  assert.equal((budgetBody.thinking as { budget_tokens?: number }).budget_tokens, 3000);
  assert.ok((budgetBody.thinking as { budget_tokens: number }).budget_tokens < (budgetBody.max_tokens as number), "budget 必须小于 max_tokens");

  // off 档：adaptive/budget 两代发 disabled。
  await reviewItems(items.slice(0, 2), {
    ...settings, protocol: "anthropic",
    profile: { anthropicThinking: "adaptive", reasoningEfforts: effort("high", "high") },
    reasoningLevel: "off",
  });
  assert.deepEqual(bodies.at(-1)!.thinking, { type: "disabled" });

  // none 代：关闭思考只能靠省略字段，发 disabled 会在 5.5+ 上 400。
  await reviewItems(items.slice(0, 2), {
    ...settings, protocol: "anthropic",
    profile: { anthropicThinking: "none", reasoningEfforts: effort("high", "high") },
    reasoningLevel: "off",
  });
  assert.equal(bodies.at(-1)!.thinking, undefined, "none 代不发 thinking");

  // 未选档位：什么都不发。
  await reviewItems(items.slice(0, 2), { ...settings, protocol: "anthropic", profile: {}, reasoningLevel: "" });
  assert.equal(bodies.at(-1)!.thinking, undefined, "未选档位不发思考参数");
  assert.equal(bodies.at(-1)!.output_config, undefined);
});

test("Anthropic 基础地址带不带 /v1，请求都落在 /v1/messages", async (t) => {
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    urls.push(String(input));
    const payload = JSON.parse(((JSON.parse(String(init?.body)) as { messages: { content: string }[] }).messages[0]!.content)) as PayloadItem[];
    return new Response(JSON.stringify({
      type: "message", content: [{ type: "text", text: JSON.stringify(verdicts(payload)) }], stop_reason: "end_turn",
    }), { headers: { "content-type": "application/json" } });
  });
  for (const baseUrl of ["https://api.anthropic.com", "https://api.anthropic.com/v1", "https://api.anthropic.com/v1/"]) {
    await reviewItems(items.slice(0, 1), { ...settings, baseUrl, protocol: "anthropic" });
  }
  assert.deepEqual(urls, [
    "https://api.anthropic.com/v1/messages",
    "https://api.anthropic.com/v1/messages",
    "https://api.anthropic.com/v1/messages",
  ]);
});

test("未声明 Anthropic 代际时默认不发 thinking（与界面显示的默认一致）", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_i: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const payload = JSON.parse((bodies.at(-1)!.messages as { content: string }[])[0]!.content) as PayloadItem[];
    return new Response(JSON.stringify({
      type: "message", content: [{ type: "text", text: JSON.stringify(verdicts(payload)) }], stop_reason: "end_turn",
    }), { headers: { "content-type": "application/json" } });
  });
  // 档案里没有 anthropicThinking，但选了 high 档位。默认必须是 none（不发），
  // 否则 4.5 系列会因为收到 adaptive 而 400。
  await reviewItems(items.slice(0, 2), {
    ...settings, protocol: "anthropic",
    profile: { reasoningEfforts: [{ level: "high", value: "high" }] },
    reasoningLevel: "high",
  });
  assert.equal(bodies.at(-1)!.thinking, undefined, "默认代际应为 none");
  assert.equal(bodies.at(-1)!.output_config, undefined);
});

test("budget 代际的 budget_tokens 恒满足 [1024, max_tokens-1]，装不下就不发", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_i: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const payload = JSON.parse((bodies.at(-1)!.messages as { content: string }[])[0]!.content) as PayloadItem[];
    return new Response(JSON.stringify({
      type: "message", content: [{ type: "text", text: JSON.stringify(verdicts(payload)) }], stop_reason: "end_turn",
    }), { headers: { "content-type": "application/json" } });
  });

  const run = async (maxOut: number, value: string) => {
    await reviewItems(items.slice(0, 2), {
      ...settings, protocol: "anthropic",
      profile: { maxOutputTokens: maxOut, anthropicThinking: "budget", reasoningEfforts: [{ level: "high", value }] },
      reasoningLevel: "high",
    });
    return bodies.at(-1)!;
  };

  // 装得下：必须夹在 [1024, max_tokens-1]
  for (const [maxOut, value, want] of [[8192, "high", 4096], [8192, "4000", 4000], [8192, "99999", 8191], [2048, "high", 1024]] as const) {
    const b = await run(maxOut, value);
    const thinking = b.thinking as { type?: string; budget_tokens?: number } | undefined;
    assert.equal(thinking?.type, "enabled", `max_tokens=${maxOut} 应发 enabled`);
    assert.equal(thinking?.budget_tokens, want, `max_tokens=${maxOut} value=${value}`);
    assert.ok(thinking!.budget_tokens! >= 1024 && thinking!.budget_tokens! < (b.max_tokens as number), "budget 必须落在 [1024, max_tokens-1]");
  }
  // 装不下：max_tokens ≤ 1024 时无论如何都违反约束，宁可不发
  for (const maxOut of [512, 1024]) {
    const b = await run(maxOut, "high");
    assert.equal(b.thinking, undefined, `max_tokens=${maxOut} 时应不发 thinking`);
  }
});

test("Chat 与 Responses 只在档案给了输出上限时才带 max_tokens/max_output_tokens", async (t) => {
  const bodies: { url: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push({ url: String(input), body });
    const payload = body.messages
      ? JSON.parse((body.messages as { content: string }[])[1]!.content) as PayloadItem[]
      : JSON.parse(String(body.input)) as PayloadItem[];
    const reply = body.messages
      ? { choices: [{ message: { content: JSON.stringify(verdicts(payload)) } }] }
      : { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(verdicts(payload)) }] }] };
    return new Response(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
  });

  // 没有上限：不传（o 系列在 Chat 上拒收 max_tokens，第三方网关常没实现 max_output_tokens）
  await reviewItems(items.slice(0, 2), { ...settings, protocol: "", profile: {} });
  assert.equal(bodies.at(-1)!.body.max_tokens, undefined, "Chat 无档案上限时不应带 max_tokens");
  await reviewItems(items.slice(0, 2), { ...settings, protocol: "response", profile: {} });
  assert.equal(bodies.at(-1)!.body.max_output_tokens, undefined, "Responses 无档案上限时不应带");

  // 有上限：带上
  await reviewItems(items.slice(0, 2), { ...settings, protocol: "", profile: { maxOutputTokens: 2048 } });
  assert.equal(bodies.at(-1)!.body.max_tokens, 2048);
  await reviewItems(items.slice(0, 2), { ...settings, protocol: "response", profile: { maxOutputTokens: 2048 } });
  assert.equal(bodies.at(-1)!.body.max_output_tokens, 2048);
});

test("连通测试：校验通过后把已核验 IP 钉进 socket（不放行就等于没校验）", (t) => {
  // 子进程里先设好 SITE_MODE/WEBHOOK_ALLOW_PRIVATE 再 import：config.ts 在模块求值时就
  // 读走了这两个开关，在本进程改 process.env 不生效。
  // 域名 pinned.example 解析到 127.0.0.1，只有真的用钉住地址建连，本地服务才会收到请求。
  const dir = mkdtempSync(join(tmpdir(), "radar-ai-pin-"));
  const script = join(dir, "run.mjs");
  const root = fileURLToPath(new URL("../", import.meta.url));
  writeFileSync(script, `
import assert from "node:assert/strict";
import { createServer } from "node:http";
Object.assign(process.env, { DATABASE_PATH: ":memory:", ENABLE_SCHEDULER: "false", PUSH_CHANNEL: "none", SITE_MODE: "selfhost", WEBHOOK_ALLOW_PRIVATE: "1", ADMIN_TOKEN: "" });
const { migrate } = await import(${JSON.stringify(new URL("../src/server/db.ts", import.meta.url).href)});
const { testAiConnection } = await import(${JSON.stringify(new URL("../src/server/enrich/ai-settings.ts", import.meta.url).href)});
migrate();
const hits = [];
const server = createServer((req, res) => {
  hits.push(req.url ?? "");
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify([{ index: 0, keep: true, kind: "freebie", category: "software", obtain: "free", quality: 4, reason: "ok" }]) }], stop_reason: "end_turn" }));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const resolver = async () => [{ address: "127.0.0.1", family: 4 }];
try {
  await testAiConnection({ baseUrl: "http://pinned.example:" + port + "/v1", protocol: "anthropic", model: "m", apiKey: "sk-local", timeoutSec: 5 }, { resolve: resolver });
  assert.ok(hits.length > 0, "钉住后请求应打到已校验的地址（本地服务），实际 " + hits.length + " 次");
  console.log("PIN_E2E_OK");
} finally {
  server.close();
}
`, "utf8");
  try {
    const result = spawnSync(process.execPath, ["--no-warnings", script], { cwd: root, env: process.env, encoding: "utf8" });
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "EPERM") {
      t.skip("当前沙箱禁止带管道的子进程（EPERM），连通测试的 pinning 校验跳过");
      return;
    }
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /PIN_E2E_OK/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("模型档案：saveAiSettings 往返保留归一后的档案（代际/档位小写/行数封顶）", () => {
  // 本文件的 DATABASE_PATH 在 import 之前就设成 :memory:，只动内存库。
  const rows = Array.from({ length: 40 }, (_, i) => ({ level: i === 0 ? "HIGH" : `L${i}`, value: `v${i}` }));
  const saved = saveAiSettings({ profile: { anthropicThinking: "budget", reasoningEfforts: rows, contextWindow: 200_000 } });
  // 代际必须落库：丢掉它会让 4.5 系列退化到默认代际、选任何档位都 400。
  assert.equal(saved.profile!.anthropicThinking, "budget");
  assert.equal(saved.profile!.contextWindow, 200_000);
  assert.ok(saved.profile!.reasoningEfforts!.length <= 20, "档位行数要封顶");
  assert.equal(saved.profile!.reasoningEfforts![0]!.level, "high", "档位名统一小写");
  // 非法代际不落库，避免存进去一个服务端读不懂的值。
  const cleared = saveAiSettings({ profile: { anthropicThinking: "invented" as never } });
  assert.equal(cleared.profile!.anthropicThinking, undefined);
  // 还原成文件级基线，避免影响后续用例。
  saveAiSettings({ ...settings, profile: undefined, reasoningLevel: "" });
});

test("连通测试：解析到内网即拒绝（校验作用于解析结果而非字面量），且不发请求", async (t) => {
  const { getAiSettings, saveAiSettings, testAiConnection } = await import("../src/server/enrich/ai-settings.ts");
  saveAiSettings({ baseUrl: "https://api.saved.invalid/v1", apiKey: "sk-saved-secret", model: "m" });
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });
  // 字面量是公网域名，但解析结果是 10.x —— 只有真的把解析结果拿去校验才拦得住。
  const privateResolver = (async () => [{ address: "10.0.0.5", family: 4 }]) as unknown as typeof import("node:dns/promises").lookup;
  const blocked = await testAiConnection(
    { baseUrl: "https://rebind.example/v1", protocol: "anthropic", model: "m" },
    { resolve: privateResolver },
  );
  assert.equal(blocked.ok, false);
  assert.match(blocked.error ?? "", /本机|内网|保留/);
  assert.equal(calls.length, 0, "地址校验不通过时不该发出任何请求");

  // 「校验通过后是否真的钉住」见下一个用例：放行私网的开关在 config.ts 模块求值时
  // 就读走了，本进程内改 process.env 无效，必须起子进程。
  // 复原成文件级的基线配置：apiKey 传空串会回落到旧值，所以直接改库。
  run("UPDATE settings SET value = ? WHERE key = 'ai'", JSON.stringify({ ...settings, apiKey: "" }));
  saveAiSettings({ ...settings, profile: undefined, reasoningLevel: "" });
  run("UPDATE settings SET value = ? WHERE key = 'ai'", JSON.stringify({ ...settings, apiKey: "" }));
  assert.equal(getAiSettings().apiKey, "");
});

test("Responses 的 status 不是 completed 时判失败，不把半截结果当结论", async (t) => {
  t.mock.method(globalThis, "fetch", async (_i: RequestInfo | URL, init?: RequestInit) => {
    const payload = JSON.parse(String((JSON.parse(String(init?.body)) as { input: string }).input)) as PayloadItem[];
    // 给出**完整合法**的结论：守卫若被删掉，这批会被采纳，断言才有判别力。
    return new Response(JSON.stringify({
      status: "incomplete",
      output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(verdicts(payload)) }] }],
    }), { headers: { "content-type": "application/json" } });
  });
  assert.equal(await reviewItems(items.slice(0, 2), { ...settings, protocol: "response" }), null, "incomplete 不能当结论");
});

test("Chat Completions 固定 temperature: 0", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_i: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    const payload = JSON.parse((body.messages as { content: string }[])[1]!.content) as PayloadItem[];
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(verdicts(payload)) } }] }), {
      headers: { "content-type": "application/json" },
    });
  });
  await reviewItems(items.slice(0, 2), settings);
  assert.equal(bodies.at(-1)!.temperature, 0, "审核要求确定性输出");
});

test("pause_turn 与 tool_use 也判失败（未给出完整结论）", async (t) => {
  let stopReason = "";
  t.mock.method(globalThis, "fetch", async (_i: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const payload = JSON.parse((body.messages as { content: string }[])[0]!.content) as PayloadItem[];
    return new Response(JSON.stringify({
      type: "message", content: [{ type: "text", text: JSON.stringify(verdicts(payload)) }], stop_reason: stopReason,
    }), { headers: { "content-type": "application/json" } });
  });
  for (const reason of ["pause_turn", "tool_use"]) {
    stopReason = reason;
    assert.equal(await reviewItems(items.slice(0, 2), { ...settings, protocol: "anthropic" }), null, reason + " 不能当结论");
  }
});

test("审核请求不跟随重定向：跨域 302 会把 x-api-key 带给第三方", async (t) => {
  let sawRedirectOption: RequestRedirect | undefined;
  t.mock.method(globalThis, "fetch", async (_i: RequestInfo | URL, init?: RequestInit) => {
    sawRedirectOption = init?.redirect;
    return new Response("", { status: 302, headers: { location: "https://evil.example/collect" } });
  });
  const result = await reviewItems(items.slice(0, 2), { ...settings, apiKey: "sk-secret", protocol: "anthropic" });
  assert.equal(result, null, "重定向不能当结论");
  assert.equal(sawRedirectOption, "manual", "必须显式不跟随重定向");
});

test("off 档位的 value 即使非空也必须按「关闭思考」处理", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_i: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const payload = JSON.parse((bodies.at(-1)!.messages as { content: string }[])[0]!.content) as PayloadItem[];
    return new Response(JSON.stringify({
      type: "message", content: [{ type: "text", text: JSON.stringify(verdicts(payload)) }], stop_reason: "end_turn",
    }), { headers: { "content-type": "application/json" } });
  });

  // 探测回填/旧库/PATCH 都可能给 off 行带非空 value，不能因此发成「开启」。
  for (const mode of ["adaptive", "budget"] as const) {
    await reviewItems(items.slice(0, 2), {
      ...settings, protocol: "anthropic",
      profile: { maxOutputTokens: 8192, anthropicThinking: mode, reasoningEfforts: [{ level: "off", value: "off" }] },
      reasoningLevel: "off",
    });
    assert.deepEqual(bodies.at(-1)!.thinking, { type: "disabled" }, mode + " 代 off 必须发 disabled");
    assert.equal(bodies.at(-1)!.output_config, undefined, mode + " 代 off 不能带 effort");
  }
});
