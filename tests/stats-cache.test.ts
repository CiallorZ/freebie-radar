import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';

process.env.DATABASE_PATH = ':memory:';
process.env.SITE_MODE = 'selfhost';
process.env.ADMIN_TOKEN = '';

const { migrate, closeDb } = await import('../src/server/db.ts');
const { registerApi, resetStatsCacheForTests } = await import('../src/server/routes.ts');
const { ingestItems, ensureSources } = await import('../src/server/collectors/index.ts');

const app = new Hono();

before(() => {
  migrate();
  ensureSources();
  registerApi(app);
  resetStatsCacheForTests();
});

after(() => {
  closeDb();
});

async function statsTotal(query = '') {
  const res = await app.request('/api/stats' + query);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { totals: { total: number } };
  return body.totals.total;
}

function addItem(id: string) {
  ingestItems('rss-ithome', [
    {
      externalId: id,
      url: 'https://example.com/' + id,
      title: '缓存测试条目',
      summary: 'x',
      publishedAt: new Date().toISOString(),
    },
  ]);
}

test('E15：无筛选统计缓存 30 秒，入库后立即再查仍是旧数，重置后刷新', async () => {
  resetStatsCacheForTests();
  const before = await statsTotal();
  addItem('stats-cache-1');
  assert.equal(await statsTotal(), before, '缓存期内总数不应变');
  resetStatsCacheForTests();
  assert.equal(await statsTotal(), before + 1, '重置后应看到新条目');
});

test('E15：带筛选与无筛选走不同缓存键，互不串味', async () => {
  resetStatsCacheForTests();
  const before = await statsTotal();
  addItem('stats-cache-2');
  assert.equal(await statsTotal(), before, '无筛选仍是缓存旧数');
  assert.equal(await statsTotal('?kind=freebie'), before + 1, '带筛选是另一个键，应拿到新数');
});
