/** AI 协议类型：空字符串沿用 Chat Completions；response 使用 Responses；anthropic 使用 Anthropic Messages。 */
export type AiProtocol = "" | "response" | "anthropic";

/** 缺省配置兼容旧版本；只有显式选择时才切换协议，未知值一律回落 Chat Completions。 */
export function normalizeAiProtocol(value: unknown): AiProtocol {
  return value === "response" || value === "anthropic" ? value : "";
}

/** Anthropic Messages 要求的稳定 API 版本头；请求与模型列表共用同一个值。 */
export const ANTHROPIC_VERSION = "2023-06-01";

/**
 * 把基础地址归一成 Anthropic 的 API 根（以 `/v1` 结尾）。
 *
 * 网关文档对「基础地址要不要带 /v1」两种写法都有人用，而 Messages 与 Model List
 * 都必须落在 `/v1` 下。不归一的话会出现最差组合：不带 /v1 的地址探测正常，
 * 但审核请求打到 `/messages` 直接 404。
 * @param baseUrl - 用户填的基础地址。
 * @returns 以 `/v1` 结尾的地址（无尾斜杠）。
 */
export function anthropicApiRoot(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (base.endsWith("/v1")) return base;
  // 网关常把整段路径当根（`https://gw.example/proxy/anthropic` 的 messages 就在它下面），
  // 无条件补 /v1 会把这类原本可用的配置打成 404。只有根路径才补。
  try {
    const url = new URL(base);
    const path = url.pathname.replace(/\/+$/, "");
    if (path === "" || path === "/") return `${base}/v1`;
  } catch {
    // 非法 URL 交给调用方的地址校验去报错，这里只按字符串处理。
  }
  return base;
}
