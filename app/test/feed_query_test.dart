import 'package:flutter_test/flutter_test.dart';
import 'package:radar/feed_query.dart';

void main() {
  final now = DateTime.utc(2026, 12, 10, 12);

  test('默认查询只带 preset / sort / limit / offset', () {
    final params = const FeedQuery(preset: 'verified').toParams(now: now);
    expect(params, {
      'preset': 'verified',
      'sort': 'newest',
      'limit': '20',
      'offset': '0',
    });
  });

  test('搜索词去掉首尾空白，超过 300 字截断（与网页端一致）', () {
    expect(const FeedQuery(preset: 'all', search: '  epic 喜加一 ').toParams(now: now)['search'], 'epic 喜加一');
    final long = 'x' * 400;
    expect(FeedQuery(preset: 'all', search: long).toParams(now: now)['search']!.length, FeedQuery.maxSearchLength);
    // 纯空白不当作筛选条件：否则地址里会留一个空的 search。
    expect(const FeedQuery(preset: 'all', search: '   ').toParams(now: now).containsKey('search'), isFalse);
  });

  test('时间窗同时给 since 与 maxAgeDays；不限时间只给 maxAgeDays=all', () {
    final week = const FeedQuery(preset: 'all', range: FeedRange.day7).toParams(now: now);
    expect(week['maxAgeDays'], '7');
    expect(week['since'], now.subtract(const Duration(days: 7)).toIso8601String());

    final all = const FeedQuery(preset: 'all', range: FeedRange.all).toParams(now: now);
    expect(all['maxAgeDays'], 'all');
    expect(all.containsKey('since'), isFalse);

    // auto 跟着频道默认值走：一个都不带，交给服务端 applyChannelQuery。
    final auto = const FeedQuery(preset: 'verified').toParams(now: now);
    expect(auto.containsKey('maxAgeDays'), isFalse);
    expect(auto.containsKey('since'), isFalse);
  });

  test('分类多选、来源、排序都按服务端的参数名拼', () {
    final params = const FeedQuery(
      preset: 'deal',
      source: 'epic-free',
      categories: ['game', 'software'],
      sort: FeedSort.score,
    ).toParams(now: now);
    expect(params['source'], 'epic-free');
    expect(params['category'], 'game,software');
    expect(params['sort'], 'score');
  });

  test('清掉筛选后对应参数消失：服务端会重新套用频道默认值', () {
    const dirty = FeedQuery(
      preset: 'verified',
      search: 'epic',
      source: 'epic-free',
      categories: ['game'],
      range: FeedRange.day3,
      sort: FeedSort.oldest,
    );
    expect(dirty.hasFilters, isTrue);

    final clean = dirty.copyWith(search: '', clearSource: true, categories: [], range: FeedRange.auto, sort: FeedSort.newest);
    final params = clean.toParams(now: now);
    expect(params.keys, unorderedEquals(['preset', 'sort', 'limit', 'offset']));
    expect(clean.hasFilters, isFalse);
  });

  test('查询串按 URL 编码拼，不含空参数', () {
    const query = FeedQuery(preset: 'verified', search: '喜加一 限免', categories: ['game']);
    final text = query.toQueryString(now: now);
    expect(text.contains('preset=verified'), isTrue);
    expect(text.contains('search=%E5%96%9C%E5%8A%A0%E4%B8%80+%E9%99%90%E5%85%8D'), isTrue);
    expect(text.contains('category=game'), isTrue);
    expect(text.contains('limit=20'), isTrue);
  });

  test('固定视图 key 与网页端一致', () {
    expect(FixedView.starred.key, 'starred');
    expect(FixedView.hidden.key, 'hidden');
    expect(FixedView.all.key, 'all');
    expect(FixedView.byKey('starred')?.needLogin, isTrue);
    expect(FixedView.byKey('all')?.needLogin, isFalse);
    expect(FixedView.byKey('nope'), isNull);
  });
}
