import { config } from "./config.ts";

const proxyAgents = new Map<string, import("undici").ProxyAgent>();
async function proxyFetch(proxy: string) {
  const undici = await import("undici");
  let agent = proxyAgents.get(proxy);
  if (!agent) { agent = new undici.ProxyAgent(proxy); proxyAgents.set(proxy, agent); }
  return { agent, fetch: undici.fetch as unknown as typeof fetch };
}

export type TelegramTarget = {
  botToken: string;
  chatId: string;
  apiBase?: string;
  proxy?: string;
};

/**
 * Telegram API 明确回了非 2xx：带上 HTTP 状态码，调用方才能区分「永久失败」与「可重试」。
 *
 * 4xx（400 文本超限 / 401 token 失效 / 403 bot 被踢出群 / 404 chat 不存在）重试多少次都一样，
 * 属于配置问题；429 是限流、5xx 是对方抖动，都该重试。没有状态码的错误（fetch 抛网络错、
 * AbortSignal 超时）同样算可重试。message 保持原来的 `Telegram HTTP <code> <body>` 文案不变，
 * 已有日志/测试的匹配规则不受影响。
 */
export class TelegramHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "TelegramHttpError";
    this.status = status;
  }
}

/** 这个错误值重试还有没有意义：4xx 里除了 429（限流）都算永久失败。 */
export function isPermanentTelegramError(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status !== "number") return false;
  return status >= 400 && status < 500 && status !== 429;
}

/**
 * 统一发送入口：全局 Bot 与个人 Bot 共用一套实现，
 * 区别只在 token / chat_id 从哪来（config 还是 user_push_configs 解密出来的）。
 */
export async function sendTelegramWith(target: TelegramTarget, text: string): Promise<void> {
  const base = (target.apiBase ?? config.telegramApiBase).replace(/\/+$/, "");
  const url = base + "/bot" + target.botToken + "/sendMessage";
  const init: RequestInit & { dispatcher?: unknown } = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: target.chatId,
      text,
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(15_000),
  };
  const proxy = target.proxy ?? config.telegramProxy;
  let doFetch: typeof fetch = fetch;
  if (proxy) {
    // 必须用「包内 undici」自己的 fetch：Node 内置 undici(7.x) 与 node_modules 里的
    // undici(8.x) 的 dispatcher handler 协议不同，混用会抛
    // InvalidArgumentError: invalid onRequestStart method
    const client = await proxyFetch(proxy);
    init.dispatcher = client.agent;
    doFetch = client.fetch;
  }
  const res = await doFetch(url, init);
  if (!res.ok) throw new TelegramHttpError(res.status, "Telegram HTTP " + res.status + " " + (await res.text()).slice(0, 150));
}

export async function sendTelegram(text: string): Promise<void> {
  await sendTelegramWith(
    { botToken: config.telegramBotToken, chatId: config.telegramChatId },
    text,
  );
}

export type DetectedChat = { chatId: string; title: string; type: string };

/**
 * 让用户少踩「chat_id 填什么」的坑：调 getUpdates 把他最近跟这个 Bot 说过话的会话列出来。
 * 用户只需要先给自己的 Bot 发一句 /start。
 */
export async function detectTelegramChatIds(botToken: string): Promise<DetectedChat[]> {
  const base = config.telegramApiBase.replace(/\/+$/, "");
  const url = base + "/bot" + botToken + "/getUpdates?limit=20&allowed_updates=" + encodeURIComponent('["message","channel_post"]');
  const init: RequestInit & { dispatcher?: unknown } = {
    method: "GET",
    signal: AbortSignal.timeout(12_000),
  };
  let doFetch: typeof fetch = fetch;
  if (config.telegramProxy) {
    const client = await proxyFetch(config.telegramProxy);
    init.dispatcher = client.agent;
    doFetch = client.fetch;
  }
  const res = await doFetch(url, init);
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    description?: string;
    result?: Array<{
      message?: { chat?: { id?: number; title?: string; username?: string; type?: string } };
      channel_post?: { chat?: { id?: number; title?: string; username?: string; type?: string } };
    }>;
  };
  if (!res.ok || body.ok === false) {
    throw new Error(body.description ?? "Telegram getUpdates 失败（HTTP " + res.status + "）");
  }
  const seen = new Map<string, DetectedChat>();
  for (const upd of body.result ?? []) {
    const chat = upd.message?.chat ?? upd.channel_post?.chat;
    if (!chat?.id) continue;
    const chatId = String(chat.id);
    if (seen.has(chatId)) continue;
    seen.set(chatId, {
      chatId,
      title: chat.title ?? (chat.username ? "@" + chat.username : chatId),
      type: chat.type ?? "private",
    });
  }
  return [...seen.values()];
}
