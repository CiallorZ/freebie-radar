import assert from 'node:assert/strict';
import { test } from 'node:test';

// Top 10 第 10 项剩余部分：taxonomy（分类唯一定义源）一直零覆盖。
// 纯函数模块，不碰数据库。

const {
  CATEGORY_KEYS,
  CATEGORY_LABEL,
  CATEGORY_DESC,
  CATEGORY_GROUPS,
  CATEGORY_SET,
  NEWS_CATEGORY_LABEL,
  isCategory,
  categoryLabel,
} = await import('../src/shared/taxonomy.ts');

// 上游 v1.5.0 把频道定义移出 taxonomy.ts：见 src/shared/channels.ts。
const {
  FREEBIE_CATEGORY_KEYS,
  DEFAULT_CHANNELS,
  channelExcluded,
} = await import('../src/shared/channels.ts');

test('每个分类都有 label 与 desc，且无重复 key', () => {
  assert.equal(new Set(CATEGORY_KEYS).size, CATEGORY_KEYS.length);
  for (const key of CATEGORY_KEYS) {
    assert.ok(typeof CATEGORY_LABEL[key] === 'string' && CATEGORY_LABEL[key].length > 0, key);
    assert.ok(typeof CATEGORY_DESC[key] === 'string' && CATEGORY_DESC[key].length > 0, key);
  }
});

test('大类分组恰好覆盖全部小类一次', () => {
  const grouped = CATEGORY_GROUPS.flatMap((g) => g.categories);
  assert.equal(new Set(grouped).size, grouped.length);
  assert.deepEqual(new Set(grouped), new Set(CATEGORY_KEYS));
});

test('isCategory 只认清单里的小类', () => {
  assert.equal(isCategory('tech'), true);
  assert.equal(isCategory('ai'), true);
  assert.equal(isCategory('nope'), false);
  assert.equal(isCategory(''), false);
  assert.equal(isCategory(null), false);
  assert.equal(isCategory(123), false);
});

test('categoryLabel：已知分类给中文名，空值兜底其它，未知 key 原样返回', () => {
  assert.equal(categoryLabel('tech'), '科技动态');
  assert.equal(categoryLabel('ai'), 'AI 额度');
  assert.equal(categoryLabel(null), '其它');
  assert.equal(categoryLabel(undefined), '其它');
  assert.equal(categoryLabel('nope'), 'nope');
});

test('真福利分类与频道 key 都是合法分类，exclude 语义一致', () => {
  for (const key of FREEBIE_CATEGORY_KEYS) assert.ok(isCategory(key), key);
  const keys = DEFAULT_CHANNELS.map((c) => c.key);
  assert.equal(new Set(keys).size, keys.length);
  for (const c of DEFAULT_CHANNELS) for (const key of c.categories) assert.ok(isCategory(key), c.key + ':' + key);
  assert.deepEqual(channelExcluded('verified').sort(), ['course', 'lottery', 'offline', 'opensource', 'pan']);
  assert.deepEqual(channelExcluded('unknown-preset'), []);
});

test('新闻栏目名只覆盖合法分类', () => {
  for (const key of Object.keys(NEWS_CATEGORY_LABEL)) assert.ok(isCategory(key), key);
  assert.equal(NEWS_CATEGORY_LABEL.tech, '科技前沿');
  assert.equal(CATEGORY_SET.has('tech'), true);
  assert.equal(CATEGORY_SET.has('nope'), false);
});
