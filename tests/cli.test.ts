import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

// CLI 是顶层脚本（import 即跑 migrate + ensureSources），
// 用子进程 + 临时库测真实分发路径，不碰线上 data/radar.db。
const cliPath = fileURLToPath(new URL('../src/server/cli.ts', import.meta.url));
const dbDir = mkdtempSync(join(tmpdir(), 'radar-cli-test-'));
const dbPath = join(dbDir, 'radar.db');

before(() => {
  // 先跑一次 help 把库建出来（migrate + ensureSources 落种子）
  const r = runCli(['help']);
  assert.equal(r.status, 0, r.stderr);
});

after(() => {
  rmSync(dbDir, { recursive: true, force: true });
});

function runCli(args: string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_PATH: dbPath },
  });
}

function sourceLine(id: string): string {
  const r = runCli(['sources']);
  assert.equal(r.status, 0, r.stderr);
  const line = r.stdout.split('\n').find((l) => l.includes(id));
  assert.ok(line, 'sources 输出里找不到 ' + id);
  return line;
}

function readSourceConfig(id: string): Record<string, unknown> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT config FROM sources WHERE id = ?').get(id) as { config: string } | undefined;
    assert.ok(row, '库里找不到源 ' + id);
    return JSON.parse(row.config) as Record<string, unknown>;
  } finally {
    db.close();
  }
}

test('help：无参数打印用法，退出 0', () => {
  const r = runCli([]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /usage: cli\.ts/);
});

test('未知命令：打印用法，退出 0', () => {
  const r = runCli(['nosuchcmd']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /usage: cli\.ts/);
});

test('sources：列出种子源', () => {
  const r = runCli(['sources']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /rss-llm-intel/);
  assert.match(r.stdout, /^on /m);
});

test('disable / enable：开关持久化到来回', () => {
  assert.equal(runCli(['disable', 'rss-llm-intel']).status, 0);
  assert.match(sourceLine('rss-llm-intel'), /^off /);
  assert.equal(runCli(['enable', 'rss-llm-intel']).status, 0);
  assert.match(sourceLine('rss-llm-intel'), /^on /);
});

test('config：非法 JSON 拒绝入库，退出码非 0', () => {
  const r = runCli(['config', 'rss-llm-intel', '{bad json']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /SyntaxError/);
});

test('config：合法 JSON 原样入库', () => {
  const r = runCli(['config', 'rss-llm-intel', '{"maxAgeDays": 3}']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /config updated: rss-llm-intel/);
  assert.equal(readSourceConfig('rss-llm-intel').maxAgeDays, 3);
});

test('stats：打印条目统计，退出 0', () => {
  const r = runCli(['stats']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /items/);
});
