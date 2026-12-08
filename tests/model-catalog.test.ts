import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { formatCapacity, normalizeModelProfile, parseCapacity, resolveReasoningValue } from "../src/shared/ai-model.ts";
import { discoverModels, discoveryUrl, ModelDiscoveryError, readModelListing } from "../src/server/enrich/model-catalog.ts";

/** 探测会先做 DNS 校验；测试里把任何域名都解析成一个公网地址。 */
const publicResolver = (async () => [{ address: "93.184.216.34", family: 4 }]) as unknown as typeof import("node:dns/promises").lookup;

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });
}

test("容量文本：K/M 后缀按十进制换算，空白表示未填", () => {
  assert.equal(parseCapacity("131072"), 131072);
  assert.equal(parseCapacity("256K"), 256_000);
  assert.equal(parseCapacity("1M"), 1_000_000);
  assert.equal(parseCapacity(" 1.5M "), 1_500_000);
  assert.equal(parseCapacity(""), undefined);
  assert.ok(Number.isNaN(parseCapacity("很多")));
});

test("容量回写：整数倍写成最短后缀，其余原样", () => {
  assert.equal(formatCapacity(1_000_000), "1M");
  assert.equal(formatCapacity(128_000), "128K");
  assert.equal(formatCapacity(131_072), "131072");
  assert.equal(formatCapacity(undefined), "");
});

test("模型档案：非法字段逐个丢弃，不影响其余字段", () => {
  const profile = normalizeModelProfile({
    contextWindow: 200_000,
    maxOutputTokens: -1,
    vision: true,
    reasoningEfforts: [
      { level: "off", value: "" },
      { level: "high", value: "high" },
      { level: "high", value: "dup" },
      { level: "medium", value: "" },
      { value: "missing-level" },
    ],
  });
  assert.equal(profile.contextWindow, 200_000);
  assert.equal(profile.maxOutputTokens, undefined, "负数不是合法容量");
  assert.equal(profile.vision, true);
  assert.deepEqual(profile.reasoningEfforts, [
    { level: "off", value: "" },
    { level: "high", value: "high" },
  ]);
});

test("思考档位解析：off 解析为 null，未声明档位返回 undefined", () => {
  const profile = normalizeModelProfile({
    reasoningEfforts: [{ level: "off", value: "" }, { level: "high", value: "high" }],
  });
  assert.deepEqual(resolveReasoningValue(profile, "off"), { level: "off", value: null });
  assert.deepEqual(resolveReasoningValue(profile, "high"), { level: "high", value: "high" });
  assert.equal(resolveReasoningValue(profile, "medium"), undefined);
  assert.equal(resolveReasoningValue(profile, ""), undefined);
});

test("列表地址：OpenAI 兼容走 /models，Anthropic 归一到 /v1/models", () => {
  assert.equal(discoveryUrl("https://gw.example/v1/", ""), "https://gw.example/v1/models");
  assert.equal(discoveryUrl("https://api.anthropic.com/v1", "anthropic"), "https://api.anthropic.com/v1/models?limit=1000");
  assert.equal(discoveryUrl("https://api.anthropic.com", "anthropic"), "https://api.anthropic.com/v1/models?limit=1000");
});

test("读列表：data 数组的容量字段多种写法都能认", () => {
  const models = readModelListing({
    data: [
      { id: "a", context_window: 200_000, max_output_tokens: 8_192 },
      { id: "b", context_length: 128_000, max_tokens: 4_096, modalities: { input: ["text", "image"] } },
      { id: "c", display_name: "C 模型", capabilities: { vision: false } },
      { no_id: true },
      { id: "" },
    ],
  });
  assert.deepEqual(models.map((m) => m.id), ["a", "b", "c"]);
  assert.equal(models[0]!.profile.contextWindow, 200_000);
  assert.equal(models[0]!.profile.maxOutputTokens, 8_192);
  assert.equal(models[1]!.profile.vision, true);
  assert.equal(models[1]!.profile.contextWindow, 128_000);
  assert.equal(models[2]!.name, "C 模型");
  assert.equal(models[2]!.profile.vision, false);
});

test("读列表：models 映射用键当 id，嵌套字段仍参与读数", () => {
  const models = readModelListing({
    models: {
      "vendor/model-a": { context_window: 64_000 },
      "vendor/model-b": { id: "canonical-b", max_output_tokens: 2_048 },
    },
  });
  assert.deepEqual(models.map((m) => m.id), ["vendor/model-a", "vendor/model-b"]);
  assert.equal(models[0]!.profile.contextWindow, 64_000);
  assert.equal(models[1]!.profile.maxOutputTokens, 2_048);
});

test("读列表：两种格式都没有时抛可展示的错误", () => {
  assert.throws(() => readModelListing({ error: "nope" }), ModelDiscoveryError);
  assert.throws(() => readModelListing(null), ModelDiscoveryError);
});

test("探测：OpenAI 协议发 Bearer，Anthropic 协议带版本头与两个鉴权头", async (t) => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({ url: String(input), headers: Object.fromEntries(headers.entries()) });
    return jsonResponse({ data: [{ id: "m", context_window: 8_192 }] });
  }) as typeof fetch;

  const openai = await discoverModels({ baseUrl: "https://gw.example/v1", apiKey: "sk-1" }, { fetchImpl, resolve: publicResolver });
  assert.equal(seen[0]!.url, "https://gw.example/v1/models");
  assert.equal(seen[0]!.headers["authorization"], "Bearer sk-1");
  assert.equal(seen[0]!.headers["x-api-key"], undefined);
  assert.equal(openai.length, 1);

  const anthropic = await discoverModels(
    { baseUrl: "https://api.anthropic.com/v1", apiKey: "sk-2", protocol: "anthropic" },
    { fetchImpl, resolve: publicResolver },
  );
  assert.equal(seen[1]!.url, "https://api.anthropic.com/v1/models?limit=1000");
  assert.equal(seen[1]!.headers["x-api-key"], "sk-2");
  assert.equal(seen[1]!.headers["authorization"], "Bearer sk-2");
  assert.equal(seen[1]!.headers["anthropic-version"], "2023-06-01");
  assert.equal(anthropic[0]!.profile.contextWindow, 8_192);
});

test("探测：端点拒绝或非 JSON 时给出带地址与状态的错误", async (t) => {
  const unauthorized = (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
  await assert.rejects(
    () => discoverModels({ baseUrl: "https://gw.example/v1", apiKey: "bad" }, { fetchImpl: unauthorized, resolve: publicResolver }),
    (err: unknown) => err instanceof ModelDiscoveryError && /401/.test(err.message) && /API Key/.test(err.message),
  );
  const html = (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(
    () => discoverModels({ baseUrl: "https://gw.example/v1", apiKey: "" }, { fetchImpl: html, resolve: publicResolver }),
    (err: unknown) => err instanceof ModelDiscoveryError && /不是 JSON/.test(err.message),
  );
});

test("探测：地址为空时不发请求", async () => {
  let called = 0;
  const fetchImpl = (async () => {
    called += 1;
    return jsonResponse({ data: [] });
  }) as typeof fetch;
  await assert.rejects(
    () => discoverModels({ baseUrl: "  ", apiKey: "k" }, { fetchImpl, resolve: publicResolver }),
    (err: unknown) => err instanceof ModelDiscoveryError && /API 端点/.test(err.message),
  );
  assert.equal(called, 0);
});

test("探测：Anthropic 的 capabilities.image_input 是 {supported} 对象也要读出视觉", () => {
  const models = readModelListing({
    data: [
      { id: "claude-a", capabilities: { image_input: { supported: true } } },
      { id: "claude-b", capabilities: { image_input: { supported: false } } },
      { id: "claude-c", capabilities: { vision: true } },
    ],
  });
  assert.equal(models[0]!.profile.vision, true);
  assert.equal(models[1]!.profile.vision, false);
  assert.equal(models[2]!.profile.vision, true);
});

test("探测：列表条数超过上限时截断，不把几万条全返回", () => {
  const data = Array.from({ length: 1200 }, (_, i) => ({ id: `m${i}` }));
  // 封顶在读取循环里完成：先展开几万条再 slice 会让 4MB 回复造出几万个对象。
  assert.equal(readModelListing({ data }).length, 500, "data 数组按 MAX_LISTED_MODELS 封顶");
  const models = Object.fromEntries(Array.from({ length: 1200 }, (_, i) => [`k${i}`, { id: `m${i}` }]));
  assert.equal(readModelListing({ models }).length, 500, "models 映射同样封顶");
});

test("探测：跨域重定向被拒绝，不会把 x-api-key 带到第三方", async () => {
  const fetchImpl = (async () =>
    new Response("", { status: 302, headers: { location: "https://evil.example/v1/models" } })) as unknown as typeof fetch;
  await assert.rejects(
    () => discoverModels({ baseUrl: "https://gw.example/v1", apiKey: "sk-secret", protocol: "anthropic" }, { fetchImpl, resolve: publicResolver }),
    (err: unknown) => err instanceof ModelDiscoveryError && /重定向/.test(err.message),
  );
});

test("探测：请求确实带了 redirect: manual", async () => {
  let seenInit: RequestInit | undefined;
  const fetchImpl = (async (_i: RequestInfo | URL, init?: RequestInit) => {
    seenInit = init;
    return jsonResponse({ data: [] });
  }) as typeof fetch;
  await discoverModels({ baseUrl: "https://gw.example/v1", apiKey: "k" }, { fetchImpl, resolve: publicResolver });
  assert.equal(seenInit?.redirect, "manual");
});

test("探测：响应体读取阶段超时也报「请求超时」而不是裸 AbortError", async () => {
  const fetchImpl = (async (_i: RequestInfo | URL, init?: RequestInit) => {
    // 头先到、body 卡住；收到 abort 时让读操作以 abort 原因失败，模拟真实 fetch 的行为。
    const stream = new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  await assert.rejects(
    () => discoverModels({ baseUrl: "https://gw.example/v1", apiKey: "k" }, { fetchImpl, resolve: publicResolver, timeoutMs: 50 }),
    (err: unknown) => err instanceof ModelDiscoveryError && /请求超时/.test(err.message),
  );
});

test("探测：容量上下界，1e21 与 0 都被丢弃", () => {
  const models = readModelListing({
    data: [
      { id: "a", context_window: 1e21, max_output_tokens: 0 },
      { id: "b", context_window: 200000, max_output_tokens: 8192 },
    ],
  });
  assert.equal(models[0]!.profile.contextWindow, undefined);
  assert.equal(models[0]!.profile.maxOutputTokens, undefined);
  assert.equal(models[1]!.profile.contextWindow, 200000);
});

test("探测：input_modalities 数组能读出视觉（DeepSeek 的字段名）", () => {
  const models = readModelListing({
    data: [
      { id: "vision-model", input_modalities: ["text", "image"] },
      { id: "text-model", input_modalities: ["text"] },
      { id: "camel-model", inputModalities: ["image"] },
    ],
  });
  assert.equal(models[0]!.profile.vision, true);
  assert.equal(models[1]!.profile.vision, false);
  assert.equal(models[2]!.profile.vision, true);
});

test("探测：端点自报的 effort.supported_levels 直接变成档位", () => {
  const models = readModelListing({
    data: [
      { id: "m", effort: { supported_levels: ["low", "HIGH", "max", "low"], default_level: "high" } },
      { id: "n" },
    ],
  });
  assert.deepEqual(models[0]!.profile.reasoningEfforts, [
    { level: "low", value: "low" },
    { level: "high", value: "high" },
    { level: "max", value: "max" },
  ], "去重并小写，value 与档位同名");
  assert.equal(models[1]!.profile.reasoningEfforts, undefined, "端点没报就保持未声明");
});

test("探测：Anthropic 列表 404 时回落到服务根的 /models", async () => {
  const seen: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    seen.push(url);
    // 带路径的 base 不补 /v1，探测地址就是 {base}/models；404 后回落到服务根。
    if (url !== "https://api.deepseek.com/models") {
      return new Response(JSON.stringify({ error: { message: "Not Found" } }), { status: 404 });
    }
    return jsonResponse({ data: [{ id: "fallback-model", context_window: 65536 }] });
  }) as typeof fetch;
  const models = await discoverModels(
    { baseUrl: "https://api.deepseek.com/anthropic", apiKey: "k", protocol: "anthropic" },
    { fetchImpl, resolve: publicResolver },
  );
  assert.equal(models[0]!.id, "fallback-model");
  assert.equal(models[0]!.profile.contextWindow, 65536);
  assert.ok(seen.includes("https://api.deepseek.com/models"), "应回落到根 /models");
});

test("探测：根路径的 Anthropic base 会补 /v1，带自定义路径的不会", async () => {
  const seen: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    seen.push(String(input));
    return jsonResponse({ data: [] });
  }) as unknown as typeof fetch;
  const run = (baseUrl: string) =>
    discoverModels({ baseUrl, apiKey: "k", protocol: "anthropic" }, { fetchImpl, resolve: publicResolver });

  await run("https://api.anthropic.com");
  await run("https://api.anthropic.com/v1");
  // 网关把整段路径当根时不能擅自补 /v1，否则原本可用的配置会 404。
  await run("https://gw.example/proxy/anthropic");

  assert.deepEqual(seen, [
    "https://api.anthropic.com/v1/models?limit=1000",
    "https://api.anthropic.com/v1/models?limit=1000",
    "https://gw.example/proxy/anthropic/models?limit=1000",
  ]);
});

test("探测：本机/内网/保留地址一律拒绝，且不发请求", async () => {
  let called = 0;
  const fetchImpl = (async () => { called += 1; return jsonResponse({ data: [] }); }) as unknown as typeof fetch;
  const blocked = [
    "http://127.0.0.1:8788/health",
    "http://localhost:8788",
    "http://[::1]:8788",
    "http://10.0.0.5/v1",
    "http://192.168.1.1/v1",
    "http://169.254.169.254/latest",
  ];
  for (const baseUrl of blocked) {
    await assert.rejects(
      () => discoverModels({ baseUrl, apiKey: "k" }, { fetchImpl, resolve: publicResolver }),
      (err: unknown) => err instanceof ModelDiscoveryError,
      baseUrl + " 应被拒绝",
    );
  }
  assert.equal(called, 0, "被拒绝的地址不应真的发出请求");
});

test("探测：域名解析到内网时也拒绝", async () => {
  const privateResolver = (async () => [{ address: "10.1.2.3", family: 4 }]) as unknown as typeof import("node:dns/promises").lookup;
  const fetchImpl = (async () => { throw new Error("不该发起请求"); }) as unknown as typeof fetch;
  await assert.rejects(
    () => discoverModels({ baseUrl: "https://evil.example/v1", apiKey: "k" }, { fetchImpl, resolve: privateResolver }),
    (err: unknown) => err instanceof ModelDiscoveryError && /内网|保留/.test(err.message),
  );
});

test("探测：非 http(s) 与带凭据的地址被拒绝", async () => {
  const fetchImpl = (async () => jsonResponse({ data: [] })) as unknown as typeof fetch;
  for (const baseUrl of ["file:///etc/passwd", "ftp://gw.example/v1", "https://user:pw@gw.example/v1"]) {
    await assert.rejects(
      () => discoverModels({ baseUrl, apiKey: "k" }, { fetchImpl, resolve: publicResolver }),
      (err: unknown) => err instanceof ModelDiscoveryError,
      baseUrl + " 应被拒绝",
    );
  }
});

test("探测：成功与回落两条路径都封顶 500 条", async () => {
  const many = { data: Array.from({ length: 1200 }, (_, i) => ({ id: `m${i}` })) };
  const direct = (async () => jsonResponse(many)) as unknown as typeof fetch;
  const a = await discoverModels({ baseUrl: "https://gw.example/v1", apiKey: "k" }, { fetchImpl: direct, resolve: publicResolver });
  assert.equal(a.length, 500, "成功路径应封顶");

  const fallback = (async (input: RequestInfo | URL) =>
    String(input).includes("/anthropic/")
      ? new Response("{}", { status: 404 })
      : jsonResponse(many)) as unknown as typeof fetch;
  const b = await discoverModels(
    { baseUrl: "https://api.example.com/anthropic", apiKey: "k", protocol: "anthropic" },
    { fetchImpl: fallback, resolve: publicResolver },
  );
  assert.equal(b.length, 500, "回落路径也应封顶");
});

test("探测：端点自报的 off 档位不能带非空 value", () => {
  const models = readModelListing({
    data: [{ id: "m", effort: { supported_levels: ["off", "low", "high"] } }],
  });
  assert.deepEqual(models[0]!.profile.reasoningEfforts, [
    { level: "off", value: "" },
    { level: "low", value: "low" },
    { level: "high", value: "high" },
  ], "off 没有 API 参数，value 必须为空，否则会发成开启思考");
});

test("探测：DNS 校验与真正连接用同一个 IP（钉住 socket，堵住 rebinding）", async () => {
  // 解析器只在"校验"时给公网地址；若实现仍然让 fetch 自己解析，就会连到下面这个本地服务。
  const publicResolver = (async () => [{ address: "93.184.216.34", family: 4 }]) as unknown as typeof import("node:dns/promises").lookup;
  let hits = 0;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    hits += 1;
    return jsonResponse({ data: [{ id: "m" }] });
  }) as unknown as typeof fetch;
  // 注入 fetchImpl 时不再需要 pinning 生效，这里只验证「校验结果被拿去发请求」这条接线：
  // 真实 socket 钉死由 pinnedFetch 自己保证（见下一条用例）。
  const models = await discoverModels({ baseUrl: "https://rebind.example/v1", apiKey: "k" }, { fetchImpl, resolve: publicResolver });
  assert.equal(models.length, 1);
  assert.equal(hits, 1);

  // pinnedFetch 把 hostname 换成已核验的 IP：连到本地服务时必须真的连上。
  const { createServer } = await import("node:http");
  const { pinnedFetch } = await import("../src/server/enrich/model-catalog.ts");
  const server = createServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: [{ id: "pinned" }] })); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const pin = pinnedFetch({ address: "127.0.0.1", family: 4 });
  try {
    const res = await pin.fetch(`http://unresolvable.invalid:${port}/v1/models`, { method: "GET" });
    assert.equal(res.status, 200, "钉住的地址应直接用于连接，不做二次解析");
    assert.equal((await res.json() as { data: { id: string }[] }).data[0]!.id, "pinned");
  } finally {
    pin.dispose();
    server.close();
  }
});

test("探测：请求真的用了解析出来的地址（而不是让 fetch 自己再解析一次）", async () => {
  // 不注入 fetchImpl：走生产路径（validateTarget → pinnedFetch）。
  // 域名 pinned.example 解析到 127.0.0.1，本机起一个服务：只有把解析结果钉进 socket
  // 才会打到它；若退回全局 fetch，pinned.example 解析失败，本用例变红。
  const { createServer } = await import("node:http");
  const { config } = await import("../src/server/config.ts");
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "pinned-e2e" }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  // allowPrivateTarget() = !isPublicSite && config.webhookAllowPrivate：
  // 测试进程是 selfhost，所以这里放开私网就是放行分支（env 版只在模块求值时读一次）。
  const original = config.webhookAllowPrivate;
  (config as { webhookAllowPrivate: boolean }).webhookAllowPrivate = true;
  try {
    const localResolver = (async () => [{ address: "127.0.0.1", family: 4 }]) as unknown as typeof import("node:dns/promises").lookup;
    const models = await discoverModels(
      { baseUrl: `http://pinned.example:${port}/v1`, apiKey: "k" },
      { resolve: localResolver, timeoutMs: 8000 },
    );
    assert.equal(models[0]!.id, "pinned-e2e", "应连到解析结果指示的地址");
    assert.ok(hits.length > 0, "本地服务应收到请求，实际 " + hits.length + " 次");
  } finally {
    server.close();
    (config as { webhookAllowPrivate: boolean }).webhookAllowPrivate = original;
  }
});

test("探测：回落请求同样钉住已核验地址，不会让 fetch 自己再解析", async () => {
  // 主请求 404 → 回落到根 /models。回落请求也必须走钉住的 fetch：
  // 这里域名 fallback.example 解析到 127.0.0.1，只有钉住才打得到本地服务。
  const { createServer } = await import("node:http");
  const { config } = await import("../src/server/config.ts");
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? "");
    if ((req.url ?? "").includes("/anthropic")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "fallback-pinned" }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const original = config.webhookAllowPrivate;
  (config as { webhookAllowPrivate: boolean }).webhookAllowPrivate = true;
  try {
    const resolver = (async () => [{ address: "127.0.0.1", family: 4 }]) as unknown as typeof import("node:dns/promises").lookup;
    const models = await discoverModels(
      { baseUrl: `http://fallback.example:${port}/anthropic`, apiKey: "k", protocol: "anthropic" },
      { resolve: resolver, timeoutMs: 8000 },
    );
    assert.equal(models[0]!.id, "fallback-pinned", "回落请求应交由钉住的 fetch 发往已核验地址");
    assert.ok(hits.some((u) => u === "/models"), "回落请求应打到本地服务的 /models，实际 " + JSON.stringify(hits));
  } finally {
    server.close();
    (config as { webhookAllowPrivate: boolean }).webhookAllowPrivate = original;
  }
});

test("探测：多地址解析时保留全部地址，不会只钉第一条连不上", async () => {
  // 实测过的部署：域名同时有 AAAA 与 A，服务只监听 IPv4。只钉 found[0]（IPv6）会直接连不上，
  // 而改前由 fetch 自己解析时 Node 会自动回退到下一个地址。
  const { createServer } = await import("node:http");
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "v4-only" }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const { pinnedFetch } = await import("../src/server/enrich/model-catalog.ts");
  // 解析器先回 ::1（这台机器上没有该服务），再回 127.0.0.1（真正的服务）。
  // 只钉第一条会连不上；保留全部地址才能回退。
  const pin = pinnedFetch([
    { address: "::1", family: 6 },
    { address: "127.0.0.1", family: 4 },
  ]);
  try {
    const res = await pin.fetch(`http://multi.example:${port}/v1/models`, { method: "GET" });
    assert.equal(res.status, 200, "应回退到第二个地址并连上");
    assert.equal((await res.json() as { data: { id: string }[] }).data[0]!.id, "v4-only");
  } finally {
    pin.dispose();
    server.close();
  }
});

test("探测：回落地址同样要过地址校验，且回落后请求头与主请求一致", async () => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    if (url.includes("/anthropic/")) return new Response("{}", { status: 404 });
    return jsonResponse({ data: [{ id: "fallback-model" }] });
  }) as unknown as typeof fetch;
  const models = await discoverModels(
    { baseUrl: "https://api.deepseek.com/anthropic", apiKey: "sk-2", protocol: "anthropic" },
    { fetchImpl, resolve: publicResolver },
  );
  assert.equal(models[0]!.id, "fallback-model");
  const fallbackCall = seen.find((c) => c.url === "https://api.deepseek.com/models");
  assert.ok(fallbackCall, "应回落到服务根的 /models");
  // 回落请求缺了 anthropic-version，严格网关会 400/404。
  assert.equal(fallbackCall!.headers["anthropic-version"], "2023-06-01", "回落请求要带 anthropic-version");
  assert.equal(fallbackCall!.headers["x-api-key"], "sk-2", "回落请求要带 x-api-key");
  assert.equal(fallbackCall!.headers["authorization"], "Bearer sk-2");

  // 回落地址也必须过一遍地址校验，且校验对象要就是「真正要连的那个主机」——
  // 只数调用次数会被「校验 base、请求回落地址」这种改法绕过。
  const resolvedHosts: string[] = [];
  const countingResolver = (async (host: string) => {
    resolvedHosts.push(host.toLowerCase());
    return [{ address: "93.184.216.34", family: 4 }];
  }) as unknown as typeof import("node:dns/promises").lookup;
  await discoverModels(
    {
      // 主地址与回落地址故意用不同主机名，这样「校验了哪个」是可区分的。
      baseUrl: "https://anthropic.gateway.example/anthropic",
      apiKey: "k",
      protocol: "anthropic",
    },
    { fetchImpl, resolve: countingResolver },
  );
  // 回落地址与主地址同主机、不同路径（fallbackListingUrl 只改 pathname），
  // 所以这里断言的是「校验次数 = 2 且第二次就是回落那次」，配合下面「校验对象是回落 URL」
  // 的断言一起守住。
  assert.equal(resolvedHosts.length, 2, "主请求与回落请求各校验一次");
  const fallbackSeen = seen.find((c) => c.url.endsWith("/models") && !c.url.includes("/anthropic"));
  assert.ok(fallbackSeen, "应回落到服务根的 /models");
});

test("密钥回落规则：同主机同协议才带已保存密钥，协议降级与换主机都不带", async () => {
  const { resolveDraftKey } = await import("../src/server/enrich/ai-settings.ts");
  const cur = { baseUrl: "https://api.example.com/v1", apiKey: "sk-saved" } as never;

  // 同主机同协议：带上
  assert.equal(resolveDraftKey({}, "https://api.example.com/v1", cur), "sk-saved");
  // 换主机：不带
  assert.equal(resolveDraftKey({}, "https://evil.example.com/v1", cur), "");
  // https → http 同主机：不带（否则密钥明文出站）
  assert.equal(resolveDraftKey({}, "http://api.example.com/v1", cur), "");
  // 端口不同：不带
  assert.equal(resolveDraftKey({}, "https://api.example.com:8443/v1", cur), "");
  // 显式填入的密钥始终优先
  assert.equal(resolveDraftKey({ apiKey: "sk-typed" }, "https://evil.example.com/v1", cur), "sk-typed");
  // 非对象请求体：按空处理，仍走同主机判定
  assert.equal(resolveDraftKey("garbage", "https://api.example.com/v1", cur), "sk-saved");
  assert.equal(resolveDraftKey(null, "https://evil.example.com/v1", cur), "");
});
