/**
 * 访问日志脱敏（issue #30 评审必修 1）。
 *
 * hono 的 logger 打的是 `url.slice(url.indexOf("/", 8))`，**含 query**，所以
 * `/rss.xml?token=xxx`、`/rss/u/<个人 token>.xml`、OAuth 回跳的 `?code=&state=`
 * 会整串落盘。不改第三方源码，在 index.ts 传给 logger 的格式化函数里过一遍。
 *
 * 保留参数名与其余 query（排错时要看 `preset`/`limit`），只把值换掉。
 */

/** `/rss/u/<token>.xml` 的路径段本身就是凭据 */
const SECRET_PATH = /\/rss\/u\/[^?\s\u001b]+/g;

/** 查询参数名必须完全匹配（`?mytoken=`、`&x_token=` 不动），大小写不敏感 */
const SECRET_QUERY = /([?&](?:token|invite|code|state)=)[^&\s\u001b]+/gi;

export function redactLogLine(line: string): string {
  return line.replace(SECRET_PATH, "/rss/u/[redacted]").replace(SECRET_QUERY, "$1***");
}
