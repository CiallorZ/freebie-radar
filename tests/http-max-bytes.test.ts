import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  createHttp,
  MAX_RESPONSE_BYTES,
  ResponseTooLargeError,
  readLimitedBody,
} from "../src/server/http.ts";

async function withServer(
  handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void,
  fn: (port: number, hits: () => number) => Promise<void>,
) {
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await fn(port, () => hits);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("E7：默认上限 5MB", () => {
  assert.equal(MAX_RESPONSE_BYTES, 5 * 1024 * 1024);
});

test("E7：curl 路径超限抛错且只请求一次（不重试、不回退 fetch）", async () => {
  await withServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("x".repeat(2048));
  }, async (port, hits) => {
    const http = createHttp({ gapMs: 0, maxResponseBytes: 1024 });
    await assert.rejects(() => http.text(`http://127.0.0.1:${port}/x`), ResponseTooLargeError);
    assert.equal(hits(), 1);
  });
});

test("E7：curl 路径限内 body 正常返回", async () => {
  await withServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok".repeat(256));
  }, async (port, hits) => {
    const http = createHttp({ gapMs: 0, maxResponseBytes: 1024 });
    const r = await http.text(`http://127.0.0.1:${port}/x`);
    assert.equal(r.status, 200);
    assert.equal(r.body, "ok".repeat(256));
    assert.equal(hits(), 1);
  });
});

test("E7：fetch 读流超限时抛错且中途停读", async () => {
  let reads = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      reads++;
      if (reads <= 3) controller.enqueue(new TextEncoder().encode("x".repeat(600)));
      else controller.close();
    },
  });
  await assert.rejects(() => readLimitedBody(stream, 1024), ResponseTooLargeError);
  // 600 + 600 已超 1024，第三个 chunk 不应被消费；pull 可能因流的预取
  // 多触发一次（实现细节），只断言没把 3 个 chunk 全读完
  assert.ok(reads <= 3);
});

test("E7：fetch 读流限内完整返回", async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("hello "));
      controller.enqueue(new TextEncoder().encode("world"));
      controller.close();
    },
  });
  const buf = await readLimitedBody(stream, 1024);
  assert.equal(buf.toString("utf8"), "hello world");
});

test("E7：fetch 读流空 body 返回空 Buffer", async () => {
  const buf = await readLimitedBody(null, 1024);
  assert.equal(buf.length, 0);
});
