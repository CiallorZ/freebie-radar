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

// 带 Cookie 请求：绕过 security.ts 的公共缓存（只对无 Cookie 匿名请求生效），
// 只测 E15 这一层；selfhost 下无有效会话仍是访客，统计口径与匿名一致。
async function stats(query = '') {
  const res = await app.request('/api/stats' + query, { headers: { cookie: 'x=1' } });
  assert.equal(res.status, 200);
  return (await res.json()) as {
    totals: { total: number };
    byCategory: { category: string | null; n: number }[];
  };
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

test('E15：写库后统计立即新鲜（key 含 dbRevision，写后即失效）', async () => {
  resetStatsCacheForTests();
  const first = (await stats()).totals.total;
  addItem('stats-cache-1');
  assert.equal((await stats()).totals.total, first + 1, '入库后应立即看到新条目');
  addItem('stats-cache-2');
  assert.equal((await stats()).totals.total, first + 2, '再入库也应立即看到');
});

test('E15：带筛选与无筛选走不同缓存键，互不串味', async () => {
  resetStatsCacheForTests();
  addItem('stats-cache-3');
  const plain = await stats();
  assert.ok(plain.byCategory.length > 0, '无筛选应有分类分布');
  const empty = await stats('?source=rss-9to5mac');
  assert.equal(empty.byCategory.length, 0, '无条目的源筛选应为空分布');
  const plainAgain = await stats();
  assert.ok(plainAgain.byCategory.length > 0, '无筛选再查不应被带筛选的空结果污染');
});

test('E15：重置缓存后统计仍正确', async () => {
  resetStatsCacheForTests();
  const before = (await stats()).totals.total;
  resetStatsCacheForTests();
  assert.equal((await stats()).totals.total, before, '重置后重算应与之前一致');
});
