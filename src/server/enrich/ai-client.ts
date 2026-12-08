import { ANTHROPIC_VERSION, anthropicApiRoot, normalizeAiProtocol, type AiProtocol } from "../../shared/ai-protocol.ts";
import { DEFAULT_MAX_OUTPUT_TOKENS, resolveReasoningValue, type AiModelProfile } from "../../shared/ai-model.ts";

type AiConnection = {
  baseUrl: string;
  apiKey: string;
  model: string;
  protocol?: AiProtocol;
  /** 模型档案：最大输出预算与思考档位都从这里取；缺省按内置默认。 */
  profile?: AiModelProfile;
  /** 设置的思考档位；空字符串等价于不发任何思考参数。 */
  reasoningLevel?: string;
};

type AiRequestOptions = {
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
  errorLabel?: string;
  errorPreviewLength?: number;
};

type AiTextResponse = {
  choices?: { message?: { content?: string } }[];
  status?: string;
  error?: { message?: string };
  output?: {
    type?: string;
    content?: { type?: string; text?: string }[];
  }[];
  /** Anthropic Messages：正文与思考都在 content 数组里，靠 type 区分。 */
  content?: { type?: string; text?: string }[];
  stop_reason?: string | null;
};

/**
 * 拼端点地址。基础地址按前缀处理，不用 URL 解析，保留网关自己的部署路径段。
 * @param baseUrl - 用户填的基础地址。
 * @param protocol - 已规范化的协议。
 * @returns 请求地址。
 */
export function endpointUrl(baseUrl: string, protocol: AiProtocol): string {
  const base = baseUrl.replace(/\/+$/, "");
  const normalized = normalizeAiProtocol(protocol);
  // Anthropic 固定挂在 /v1 下，与模型列表用同一套归一，免得探测通、请求 404。
  if (normalized === "anthropic") return `${anthropicApiRoot(base)}/messages`;
  return base + (normalized === "response" ? "/responses" : "/chat/completions");
}

/**
 * 模型支持哪一代 thinking 配置。官方能力表把模型分了三代，同一个 `thinking` 值
 * 在不同代上是 400 还是生效完全不同，所以必须让用户按模型自己声明：
 * - `budget`：Claude 4.5 系列，只认 `{type:"enabled", budget_tokens}`，发 `adaptive` 会 400
 * - `adaptive`：Claude 4.6+ / 5.x，认 `{type:"adaptive"}`，发 `enabled` 会 400
 * - `none`：不发送任何 thinking 字段（也是唯一在 5.5+ 上关闭思考的写法）
 */
export type AnthropicThinkingMode = "budget" | "adaptive" | "none";

/**
 * 把思考档位翻译成各协议的线上写法。
 *
 * Anthropic 的档位语义与另两套协议不同：`thinking` 只负责开关，力度由顶层
 * `output_config.effort` 表达。`thinking` 对象本身没有 `effort` 字段，把档位名
 * 塞进去会因为这个未知字段而 400。
 *
 * @param protocol - 已规范化的协议。
 * @param reasoning - 选中的档位及其 API 参数值；`null` 表示要求关闭思考。
 * @param maxTokens - 本次请求的 max_tokens，用于把 budget_tokens 约束在合法区间。
 * @param thinkingMode - Anthropic 专用：该模型认哪一代 thinking 配置。
 * @returns 要并进请求体的字段；`undefined` 表示该协议没有对应写法，不发。
 */
function reasoningBody(
  protocol: AiProtocol,
  reasoning: { level: string; value: string | null } | undefined,
  maxTokens: number,
  thinkingMode: AnthropicThinkingMode | undefined,
): Record<string, unknown> | undefined {
  if (!reasoning) return undefined;
  if (protocol === "response") return { reasoning: { effort: reasoning.value ?? "none" } };
  if (protocol !== "anthropic") {
    // Chat Completions 只能表达力度，没有通用的「关闭」写法。
    return reasoning.value === null ? undefined : { reasoning_effort: reasoning.value };
  }

  // 默认必须与界面/文档一致：未声明代际时按 none（不发 thinking）。
  // 4.5 系列不认 adaptive，若这里默认 adaptive，选任何档位都会 400。
  const mode = thinkingMode ?? "none";
  // 用户选择关闭：只有 budget/adaptive 两代认 disabled；none 代靠「省略字段」关闭。
  if (reasoning.value === null) {
    return mode === "none" ? undefined : { thinking: { type: "disabled" } };
  }
  // 声明为「不发送任何 thinking」的模型：档位只可能来自配置残留，忽略比 400 好。
  if (mode === "none") return undefined;

  const effort = reasoning.value.trim();
  if (mode === "budget") {
    // 4.5 系列：只认手动预算，且 budget 必须 ≥1024 且严格小于 max_tokens。
    // 两个约束在 max_tokens ≤ 1024 时无法同时满足，此时不发 thinking —— 发了必然 400。
    if (maxTokens <= 1024) return undefined;
    const numeric = /^\d+$/.test(effort) ? Number(effort) : undefined;
    const wanted = numeric ?? Math.floor(maxTokens / 2);
    const budget = Math.min(Math.max(wanted, 1024), maxTokens - 1);
    return { thinking: { type: "enabled", budget_tokens: budget } };
  }
  // 4.6+/5.x：自适应思考 + 顶层 effort。
  return { thinking: { type: "adaptive" }, output_config: { effort } };
}

/** 交给模型的系统与用户提示词。 */
type AiPrompts = { system: string; user: string };

/**
 * 按协议拼请求体。
 * @param protocol - 已规范化的协议。
 * @param connection - 端点配置。
 * @param prompts - 系统与用户提示词。
 * @param reasoning - 已解析的思考档位。
 * @returns 序列化成 JSON 的请求体。
 */
function requestBody(
  protocol: AiProtocol,
  connection: AiConnection,
  prompts: AiPrompts,
  reasoning: { level: string; value: string | null } | undefined,
): Record<string, unknown> {
  const maxTokens = connection.profile?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const extra = reasoningBody(protocol, reasoning, maxTokens, connection.profile?.anthropicThinking);
  if (protocol === "anthropic") {
    // max_tokens 是 Anthropic 的必填项，少一个直接 400；思考 token 也算在里面，所以给它留足。
    return {
      model: connection.model,
      max_tokens: maxTokens,
      system: prompts.system,
      messages: [{ role: "user", content: prompts.user }],
      ...extra,
    };
  }
  // 另外两套协议都没有「必须给输出上限」的要求，只有档案明确给了才传：
  // o 系列/gpt-5 在 Chat 上拒收 max_tokens；第三方网关常常没实现 max_output_tokens，
  // 而 Responses 里 reasoning token 计入该上限，无条件发反而会让整批偶发失败。
  const cap = connection.profile?.maxOutputTokens;
  if (protocol === "response") {
    return {
      model: connection.model,
      instructions: prompts.system,
      input: prompts.user,
      stream: false,
      store: false,
      ...(cap === undefined ? {} : { max_output_tokens: maxTokens }),
      ...extra,
    };
  }
  return {
    model: connection.model,
    temperature: 0,
    messages: [
      { role: "system", content: prompts.system },
      { role: "user", content: prompts.user },
    ],
    ...(cap === undefined ? {} : { max_tokens: maxTokens }),
    ...extra,
  };
}

/**
 * 从回复里抽取正文文本；各协议的结构与需要跳过的块都不同。
 * @param protocol - 已规范化的协议。
 * @param data - 已解析的回复体。
 * @param errorLabel - 报错前缀。
 * @returns 纯文本正文。
 * @throws 当协议报告未完成、被拦截或思考耗尽预算时。
 */
function extractText(protocol: AiProtocol, data: AiTextResponse, errorLabel: string): string {
  if (protocol === "response") {
    if (data.status && data.status !== "completed") {
      throw new Error(`${errorLabel} Responses ${data.status}: ${data.error?.message ?? "响应未完成"}`);
    }
    // 只取 message 中的 output_text，跳过推理与工具输出，不把未完成结果当审核结论。
    return (data.output ?? [])
      .filter((item) => item.type === "message")
      .flatMap((item) => item.content ?? [])
      .filter((part) => part.type === "output_text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("");
  }
  if (protocol === "anthropic") {
    // 思考、工具调用与 redacted_thinking 都不是正文；取错了会把推理过程当审核结论。
    const content = (data.content ?? [])
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("");
    // 撞上 max_tokens 的回复是半截 JSON，重试换不来完整结果，直接判失败更诚实。
    if (data.stop_reason === "max_tokens") {
      throw new Error(`${errorLabel} 输出被 max_tokens 截断，请调大「最大输出」`);
    }
    if (data.stop_reason === "refusal") {
      throw new Error(`${errorLabel} 模型拒绝回答`);
    }
    // 上下文超限与工具中断同样是「这次没拿到结论」，要单独点名，否则只会看到一句「未返回 JSON」。
    if (data.stop_reason === "model_context_window_exceeded") {
      throw new Error(`${errorLabel} 超出模型上下文窗口，请调小每次送审条数`);
    }
    if (data.stop_reason === "pause_turn" || data.stop_reason === "tool_use") {
      throw new Error(`${errorLabel} 模型停在 ${data.stop_reason}，未给出完整结论`);
    }
    return content;
  }
  return data.choices?.[0]?.message?.content ?? "";
}

/**
 * 统一协议请求与文本提取；超时、重试和业务 JSON 校验仍由调用方控制。
 * @param connection - 端点配置。
 * @param prompts - 系统与用户提示词。
 * @param options - 中止信号、可注入的 `fetch` 与报错文案。
 * @returns 正文与首字节耗时。
 */
export async function requestAiText(
  connection: AiConnection,
  prompts: AiPrompts,
  options: AiRequestOptions,
): Promise<{ content: string; ttfbMs: number }> {
  const protocol = normalizeAiProtocol(connection.protocol);
  const endpoint = endpointUrl(connection.baseUrl, protocol);
  const reasoning = resolveReasoningValue(connection.profile, connection.reasoningLevel);
  const body = requestBody(protocol, connection, prompts, reasoning);
  const startedAt = Date.now();
  const res = await (options.fetchImpl ?? fetch)(endpoint, {
    method: "POST",
    // 不跟随重定向：undici 只剥 authorization，x-api-key 会原样带到跳转目标。
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      ...(connection.apiKey
        ? protocol === "anthropic"
          ? {
              // 官方现在主推 Bearer，x-api-key 是老写法；两个都发，中转站认哪个都行。
              "x-api-key": connection.apiKey,
              authorization: `Bearer ${connection.apiKey}`,
              "anthropic-version": ANTHROPIC_VERSION,
            }
          : { authorization: `Bearer ${connection.apiKey}` }
        : protocol === "anthropic"
          ? { "anthropic-version": ANTHROPIC_VERSION }
          : {}),
    },
    body: JSON.stringify(body),
    signal: options.signal,
  });
  const ttfbMs = Date.now() - startedAt;
  const errorLabel = options.errorLabel ?? "AI";
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`${errorLabel} 端点返回 ${res.status} 重定向；为避免密钥外泄不跟随跳转，请填写最终地址`);
  }
  if (!res.ok) {
    throw new Error(`${errorLabel} HTTP ${res.status} ${(await res.text()).slice(0, options.errorPreviewLength ?? 120)}`);
  }
  const data = (await res.json()) as AiTextResponse;
  return { content: extractText(protocol, data, errorLabel), ttfbMs };
}
