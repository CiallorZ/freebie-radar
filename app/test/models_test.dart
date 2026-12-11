import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:radar/format.dart';
import 'package:radar/models.dart';

void main() {
  // 这份 JSON 是从本地后端 `GET /api/items?limit=1` 的真实回包抄下来的（字段一个没删），
  // 解析器要是对不上真实字段名，这里先红。
  const rawItem = '''
{
  "id": 785,
  "source_id": "rss-yxssp",
  "external_id": "http://www.yxssp.com/?p=24140",
  "url": "https://www.yxssp.com/24140.html",
  "url_key": "www.yxssp.com/24140.html",
  "title_key": "ookla speedtest",
  "title": "Ookla Speedtest v7.1.6 直装解锁高级版",
  "summary": "Ookla Speedtest 是一款网络速度测试应用程式。",
  "author": "包小妹",
  "category": "software",
  "image_url": null,
  "kind": "info",
  "ai_quality": null,
  "tags": ["windows", "解锁"],
  "codes": [],
  "price": null,
  "is_free": 0,
  "obtain": "free",
  "score": 71,
  "expires_at": null,
  "published_at": "2026-12-10T08:00:29Z",
  "status": "active",
  "starred": false,
  "liked": false,
  "ai": null,
  "read_at": null,
  "pushed_at": null,
  "first_seen_at": "2026-12-10T08:39:36.747Z",
  "last_seen_at": "2026-12-10T08:39:36.747Z",
  "canonical_id": null,
  "read": false,
  "starred_at": null,
  "liked_at": null,
  "ignored_at": null,
  "matched": [],
  "blockedBy": null,
  "dupCount": 1
}
''';

  test('真实回包解析：字段名、空值、时间、N 个来源', () {
    final item = RadarItem.fromJson(jsonDecode(rawItem) as Map<String, dynamic>);
    expect(item.id, 785);
    expect(item.sourceId, 'rss-yxssp');
    expect(item.category, 'software');
    expect(item.kind, 'info');
    expect(item.imageUrl, isNull);
    expect(item.content, isNull);
    expect(item.tags, ['windows', '解锁']);
    expect(item.codes, isEmpty);
    expect(item.isFree, isFalse);
    expect(item.score, 71);
    expect(item.dupCount, 1);
    expect(item.status, 'active');
    expect(item.read, isFalse);
    expect(item.publishedAt?.toUtc(), DateTime.utc(2026, 12, 10, 8, 0, 29));
    // 展示用的时间优先 published_at。
    expect(item.displayTime, item.publishedAt);
  });

  test('没有 published_at 时用 first_seen_at 兜底（旧帖常见）', () {
    final item = RadarItem.fromJson({
      'id': 1,
      'title': 'x',
      'source_id': 's',
      'published_at': null,
      'first_seen_at': '2026-12-01T00:00:00Z',
    });
    expect(item.displayTime?.toUtc(), DateTime.utc(2026, 12, 1));
  });

  test('is_free / starred / hidden 三种服务端写法都能认', () {
    final item = RadarItem.fromJson({
      'id': 2,
      'title': 'y',
      'source_id': 's',
      'is_free': 1,
      'starred': true,
      'read': true,
      'status': 'ignored',
      'ai': {'reason': '命中免费领取条件'},
    });
    expect(item.isFree, isTrue);
    expect(item.starred, isTrue);
    expect(item.read, isTrue);
    expect(item.isHidden, isTrue);
    expect(item.aiReason, '命中免费领取条件');
  });

  test('ItemPage 解析 total / limit / offset，缺 items 抛 FormatException', () {
    final page = ItemPage.fromJson({
      'total': 614,
      'limit': 20,
      'offset': 40,
      'items': [jsonDecode(rawItem)],
    });
    expect(page.total, 614);
    expect(page.offset, 40);
    expect(page.items.single.title, contains('Ookla'));

    expect(() => ItemPage.fromJson({'total': 1}), throwsA(isA<FormatException>()));
    expect(() => ItemPage.fromJson(const []), throwsA(isA<FormatException>()));
  });

  test('Taxonomy 取中文名，查不到时退回 key；隐藏频道不进可见列表', () {
    final taxonomy = Taxonomy.fromJson({
      'categories': [
        {'key': 'game', 'label': '游戏'},
      ],
      'kinds': [
        {'key': 'freebie', 'label': '白嫖福利'},
      ],
      'obtains': [
        {'key': 'free', 'label': '直接白嫖'},
      ],
      'channels': [
        {'key': 'b', 'label': 'B', 'visible': true, 'order': 2, 'categories': <String>[], 'exclude': <String>[]},
        {'key': 'a', 'label': 'A', 'visible': true, 'order': 1, 'categories': <String>[], 'exclude': <String>[]},
        {'key': 'c', 'label': 'C', 'visible': false, 'order': 0, 'categories': <String>[], 'exclude': <String>[]},
      ],
    });
    expect(taxonomy.labelOfCategory('game'), '游戏');
    expect(taxonomy.labelOfKind('freebie'), '白嫖福利');
    expect(taxonomy.labelOfObtain('free'), '直接白嫖');
    expect(taxonomy.labelOfCategory('unknown'), 'unknown');
    expect(taxonomy.labelOfCategory(null), '');
    expect(taxonomy.visibleChannels.map((c) => c.key), ['a', 'b']);
    expect(taxonomy.channelByKey('c')?.label, 'C');
    expect(taxonomy.channelByKey('zzz'), isNull);
  });

  test('SiteBootstrap 认公开站与登录态', () {
    final guest = SiteBootstrap.fromJson({
      'siteMode': 'public',
      'loginEnabled': true,
      'loginRequired': true,
      'isAdmin': false,
      'user': null,
      'guestHiddenCategories': ['pan', 'course'],
    });
    expect(guest.isPublicSite, isTrue);
    expect(guest.isLoggedIn, isFalse);
    expect(guest.guestHiddenCategories, ['pan', 'course']);

    final member = SiteBootstrap.fromJson({
      'siteMode': 'public',
      'user': {'id': 7, 'username': 'lan', 'name': '岚'},
    });
    expect(member.isLoggedIn, isTrue);
    expect(member.user?.displayName, '岚');
    expect(member.user?.username, 'lan');
  });

  test('format：相对时间、日期、价格', () {
    final now = DateTime(2026, 12, 10, 12);
    expect(formatTime(null), '时间未知');
    expect(formatTime(now.subtract(const Duration(seconds: 20)), now: now), '刚刚');
    expect(formatTime(now.subtract(const Duration(minutes: 30)), now: now), '30 分钟前');
    expect(formatTime(now.subtract(const Duration(hours: 5)), now: now), '5 小时前');
    expect(formatTime(now.subtract(const Duration(days: 3)), now: now), '3 天前');
    expect(formatTime(DateTime(2026, 1, 2, 3, 4), now: now), '2026-01-02');
    // 未来时间（源给了错误的时间戳）回落到日期，不显示负数。
    expect(formatTime(now.add(const Duration(days: 2)), now: now), '2026-12-12');
    expect(formatDateTime(DateTime(2026, 1, 2, 3, 4)), '2026-01-02 03:04');
    expect(formatPrice(null), '免费');
    expect(formatPrice(0), '免费');
    expect(formatPrice(12), '12');
    expect(formatPrice(12.5), '12.50');
  });
}
