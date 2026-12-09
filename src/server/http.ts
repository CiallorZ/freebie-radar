import { spawn, spawnSync } from "node:child_process";
import { config } from "./config.ts";

export type FetchOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  redirect?: RequestRedirect;
};

export type HttpResponse = {
  status: number;
  url: string;
  headers: Headers;
  body: string;
  bytes: Buffer;
  contentType: string;
};

export type HttpClient = {
  raw(url: string, opts?: FetchOptions): Promise<HttpResponse>;
  json<T>(url: string, opts?: FetchOptions): Promise<{ status: number; url: string; data: T; response: HttpResponse }>;
  text(url: string, opts?: FetchOptions): Promise<HttpResponse>;
};

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function decode(bytes: Buffer, contentType: string): string {
  const charset = /charset=([\w-]+)/i.exec(contentType)?.[1]?.toLowerCase();
  if (charset && charset !== "utf-8" && charset !== "utf8") {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      /* 落到 utf-8 */
    }
  }
  const head = bytes.subarray(0, 400).toString("utf8");
  const xmlCharset = /encoding=["']([\w-]+)["']/i.exec(head)?.[1]?.toLowerCase();
  if (xmlCharset && xmlCharset !== "utf-8" && xmlCharset !== "utf8") {
    try {
      return new TextDecoder(xmlCharset).decode(bytes);
    } catch {
      /* ignore */
    }
  }
  return bytes.toString("utf8");
}

const dispatchers = new Map<string, Promise<unknown>>();
async function getDispatcher(proxy: string): Promise<unknown> {
  let p = dispatchers.get(proxy);
  if (!p) {
    p = (async () => {
      const undici = (await import("undici")) as unknown as { ProxyAgent: new (url: string) => unknown };
      return new undici.ProxyAgent(proxy);
    })();
    dispatchers.set(proxy, p);
  }
  return p;
}
/**
 * curl 优先：Node 的 undici 有独立 TLS 指纹，Cloudflare 会单独给它 403。
 * 实测 linux.do RSS：curl 200 / 511ms，node fetch 403 / "Just a moment..."。
 * 容器镜像里装了 curl；本地 Windows 开发时 CURL_OK=false，自动走 fetch。
 */
const CURL_OK = (() => {
  try {
    return spawnSync("curl", ["--version"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
})();

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

/**
 * E7：响应体大小上限。堆上限只有 192MB，一个异常大的 feed（或被劫持的
 * 响应）不能无限制读进内存；超限按“源异常”记一次失败，不入库、不重试。
 */
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

export class ResponseTooLargeError extends Error {
  constructor(limit: number) {
    super(`响应体超过 ${Math.round(limit / 1024 / 1024)}MB 上限`);
    this.name = "ResponseTooLargeError";
  }
}

/** 按上限流式读 body，超限立即停读并抛错，不把整块读进内存。 */
export async function readLimitedBody(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new ResponseTooLargeError(limit);
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * E6：429 / 502 / 503 / 504 只重试一次。等多久先看 Retry-After（秒数或 HTTP 日期，
 * 上限 10 秒），没有就 2 秒起指数退避（同样封顶 10 秒）。
 */
function retryDelayMs(res: HttpResponse | null, attempt: number): number {
  const ra = res?.headers.get("retry-after");
  if (ra) {
    const secs = Number(ra.trim());
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs, 10) * 1000;
    const dateMs = Date.parse(ra);
    if (Number.isFinite(dateMs)) return Math.min(Math.max(dateMs - Date.now(), 0), 10_000);
  }
  return Math.min(2000 * 2 ** attempt, 10_000);
}

async function viaCurl(url: string, opts: FetchOptions, timeoutMs: number, proxy = "", maxBytes: number = MAX_RESPONSE_BYTES): Promise<HttpResponse> {
  // 先把默认头与调用方头合并（键统一小写、后写覆盖先写），再一次性交给 curl。
  // 之前是"固定 -H 两个头 + 再 append opts.headers"，同一个头会出现两次：
  // GitHub 的 token 端点在收到两个 accept 时返回 application/x-www-form-urlencoded，
  // 而不是 application/json，导致 json() 里的 JSON.parse 直接失败（登录 #login-failed）。
  const headers: Record<string, string> = {};
  const setHeader = (k: string, v: string) => {
    headers[k.toLowerCase()] = v;
  };
  setHeader("user-agent", DEFAULT_UA);
  setHeader("accept-language", "zh-CN,zh;q=0.9,en;q=0.8");
  setHeader("accept", "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.8");
  for (const [k, v] of Object.entries(opts.headers ?? {})) setHeader(k, v);

  const args = [
    "-sS",
    "--compressed",
    "--max-time",
    String(Math.max(1, Math.round(timeoutMs / 1000))),
    "--max-filesize",
    String(maxBytes),
    "-w",
    "\n__STATUS__%{http_code}\n__CT__%{content_type}\n__ETAG__%header{etag}\n__LM__%header{last-modified}\n__RA__%header{retry-after}\n__URL__%{url_effective}",
  ];
  if (opts.redirect !== "manual") args.push("-L", "--max-redirs", "5");
  if (proxy) args.push("-x", proxy);
  if ((opts.method ?? "GET") !== "GET") args.push("-X", opts.method!);
  for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
  if (opts.body) args.push("--data-binary", opts.body);
  args.push(url);

  return new Promise<HttpResponse>((resolve, reject) => {
    const child = spawn("curl", args);
    const chunks: Buffer[] = [];
    const errs: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.stderr.on("data", (c: Buffer) => errs.push(c));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 63) {
        // E7：curl --max-filesize 超限（CURLE_FILESIZE_EXCEEDED）
        reject(new ResponseTooLargeError(maxBytes));
        return;
      }
      if (code !== 0) {
        reject(new Error("curl exit " + code + ": " + Buffer.concat(errs).toString("utf8").slice(0, 160)));
        return;
      }
      const out = Buffer.concat(chunks);
      const text = out.toString("utf8");
      const m = /\n__STATUS__(\d+)\n__CT__([^\n]*)\n__ETAG__([^\n]*)\n__LM__([^\n]*)\n__RA__([^\n]*)\n__URL__(.*)$/s.exec(text);
      if (!m) {
        reject(new Error("curl 输出无法解析"));
        return;
      }
      const bodyBytes = out.subarray(0, out.length - Buffer.byteLength(m[0], "utf8"));
      const contentType = m[2] ?? "";
      // E5：curl 路径也带回 etag / last-modified，供 RSS 条件请求用
      const headers = new Headers(contentType ? { "content-type": contentType } : {});
      if (m[3]) headers.set("etag", m[3]);
      if (m[4]) headers.set("last-modified", m[4]);
      if (m[5]) headers.set("retry-after", m[5]);
      resolve({
        status: Number(m[1]),
        url: m[6] || url,
        headers,
        bytes: bodyBytes,
        body: decode(bodyBytes, contentType),
        contentType,
      });
    });
  });
}


export function createHttp(options: { proxy?: string; timeoutMs?: number; gapMs?: number; userAgent?: string; maxResponseBytes?: number } = {}): HttpClient {
  const proxy = options.proxy ?? "";
  const timeoutMs = options.timeoutMs ?? config.fetchTimeoutMs;
  const gapMs = options.gapMs ?? config.minRequestGapMs;
  const ua = options.userAgent ?? DEFAULT_UA;
  const maxBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  let lastAt = 0;

  async function waitGap() {
    const wait = lastAt + gapMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastAt = Date.now();
  }

  /**
   * 直连抓取。优先用 curl —— 不是图省事，是 Node 的 undici 有自己的 TLS 指纹，
   * 像 linux.do 这种 Cloudflare 站点会给 curl 200、给 node fetch 403。
   * curl 不可用（本地 Windows 开发）时回退到 fetch。
   */
  async function raw(url: string, opts: FetchOptions = {}): Promise<HttpResponse> {
    const method = opts.method ?? "GET";
    const timeout = opts.timeoutMs ?? timeoutMs;
    let lastRes: HttpResponse | null = null;
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await sleep(retryDelayMs(lastRes, attempt - 1));
      await waitGap();
      try {
        const res = await fetchOnce(url, opts, timeout);
        if (!RETRYABLE_STATUS.has(res.status)) return res;
        lastRes = res; // 可重试状态：再试一次
      } catch (e) {
        lastErr = e;
        // E7：响应超限不重试——再试一次还是超限，白白浪费一次传输
        if (e instanceof ResponseTooLargeError) throw e;
        // 传输失败（超时/断连）：只有无 body 的 GET 才重试，避免 POST 重复提交
        if (method !== "GET" || opts.body) throw e;
        lastRes = null;
      }
    }
    if (lastRes) return lastRes;
    throw lastErr;
  }

  /**
   * 单次抓取：curl 优先，失败回退 fetch。E6 的重试在 raw() 里做，这里只做一次。
   */
  async function fetchOnce(url: string, opts: FetchOptions, timeout: number): Promise<HttpResponse> {
    if (CURL_OK) {
      const startedAt = Date.now();
      try {
        return await viaCurl(url, opts, timeout, proxy, maxBytes);
      } catch (e) {
        // E7：curl 已判定超限就直接抛，不回退 fetch 再下一遍超限的 body
        if (e instanceof ResponseTooLargeError) throw e;
        // 上游 v1.3.0：curl 已经跑满超时就不再回退 fetch —— 否则同一个慢源要白等两倍超时。
        // 只有"快速失败"（TLS 指纹、curl 不可用）才值得换 fetch 再试一次。
        if (Date.now() - startedAt >= timeout * 0.8) throw e;
        // E6：curl 失败不再静默吞掉，记一行再回退 fetch
        console.warn("[http] curl 失败，回退 fetch：" + url + " " + ((e as Error)?.message ?? e));
      }
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    const init: RequestInit & { dispatcher?: unknown } = {
      method: opts.method ?? "GET",
      headers: {
        "user-agent": ua,
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.8",
        ...opts.headers,
      },
      redirect: opts.redirect ?? "follow",
      signal: ac.signal,
      body: opts.body,
    };
    let doFetch: typeof fetch = fetch;
    if (proxy) {
      init.dispatcher = await getDispatcher(proxy);
      // 与 ProxyAgent 同源：内置 undici 与包内 undici 版本不同，混用会抛
      // InvalidArgumentError: invalid onRequestStart method
      doFetch = ((await import("undici")) as unknown as { fetch: typeof fetch }).fetch;
    }
    try {
      const res = await doFetch(url, init);
      // E7：流式限长读 body，超限 abort 停传
      let bytes: Buffer;
      try {
        bytes = await readLimitedBody(res.body, maxBytes);
      } catch (e) {
        ac.abort();
        throw e;
      }
      const contentType = res.headers.get("content-type") ?? "";
      return {
        status: res.status,
        url: res.url || url,
        headers: res.headers,
        bytes,
        body: decode(bytes, contentType),
        contentType,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    raw,
    text: raw,
    async json<T>(url: string, opts: FetchOptions = {}) {
      const response = await raw(url, { ...opts, headers: { accept: "application/json", ...opts.headers } });
      let data: T;
      try {
        data = JSON.parse(response.body) as T;
      } catch {
        throw new Error(`invalid JSON from ${url}: ${response.body.slice(0, 120)}`);
      }
      return { status: response.status, url: response.url, data, response };
    },
  };
}
