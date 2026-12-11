import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:radar/feed_controller.dart';
import 'package:radar/feed_query.dart';
import 'package:radar/storage.dart';

import 'support/fake_api.dart';

void main() {
  test('游客已读按站点分开：换接口地址后读不到别的站点的记录', () async {
    final store = MemoryKeyValueStore();
    final prefs = LocalPrefs(store);

    await prefs.writeGuestReadIds('http://a.test', {1, 2, 3});
    await prefs.writeGuestReadIds('http://b.test', {9});

    expect(await prefs.readGuestReadIds('http://a.test'), {1, 2, 3});
    expect(await prefs.readGuestReadIds('http://b.test'), {9});
    expect(await prefs.readGuestReadIds('http://c.test'), isEmpty);
    // 存的是 JSON 数组，不是逗号拼接：条目 id 未来可能变长也不会歧义。
    expect(await store.get(LocalPrefs.guestReadKey('http://a.test')), '[1,2,3]');
  });

  test('损坏的本地数据当空集合，不抛异常', () async {
    final store = MemoryKeyValueStore({LocalPrefs.guestReadKey('x'): 'not json'});
    expect(await LocalPrefs(store).readGuestReadIds('x'), isEmpty);
    await store.write(LocalPrefs.guestReadKey('x'), '{"a":1}');
    expect(await LocalPrefs(store).readGuestReadIds('x'), isEmpty);
  });

  test('接口地址与上次频道能持久化', () async {
    final prefs = LocalPrefs(MemoryKeyValueStore());
    expect(await prefs.readBaseUrl(), isNull);
    await prefs.writeBaseUrl('http://192.168.1.5:8788');
    expect(await prefs.readBaseUrl(), 'http://192.168.1.5:8788');
    await prefs.writeLastPreset('news');
    expect(await prefs.readLastPreset(), 'news');
  });

  test('换频道/搜索会换一代请求：旧响应回来也不覆盖新结果', () async {
    final api = FakeRadarApi(items: [fakeItem(id: 1, title: '第一批')]);
    final controller = FeedController(api: api, initialQuery: const FeedQuery(preset: 'verified'));

    // 第一次请求先挂住，等第二次请求（切频道）先回来。
    final gate = Completer<void>();
    api.itemGates.add(gate);
    final slow = controller.load();

    api.itemList = [fakeItem(id: 2, title: '第二批')];
    final fast = controller.updateQuery(const FeedQuery(preset: 'news'));

    await fast;
    expect(controller.items.map((item) => item.id), [2]);

    // 现在把第一批的响应放出来：代次已经变了，必须被丢掉。
    gate.complete();
    await slow;
    expect(controller.items.map((item) => item.id), [2]);
    expect(api.itemQueries.map((query) => query.preset), ['verified', 'news']);
  });

  test('加载失败保留错误原文并清空列表；重试成功后恢复', () async {
    final api = FakeRadarApi(items: [fakeItem()]);
    final controller = FeedController(api: api, initialQuery: const FeedQuery(preset: 'verified'));

    api.itemsError = 'HTTP 500 Internal Server Error\n/api/items\n\nboom';
    await controller.load();
    expect(controller.items, isEmpty);
    expect(controller.error, contains('HTTP 500'));

    api.itemsError = null;
    await controller.load();
    expect(controller.error, isNull);
    expect(controller.items, hasLength(1));
  });

  test('分页按 offset 递增，重复 id 不会在列表里出现两次', () async {
    // 第 3 条和第 2 条 id 相同：模拟跨源合并后 offset 错位、服务端把同一条又发一次。
    final api = FakeRadarApi(items: [
      fakeItem(id: 1),
      fakeItem(id: 2),
      fakeItem(id: 2, title: '重复的第二条'),
      fakeItem(id: 3),
    ]);
    final controller = FeedController(api: api, initialQuery: const FeedQuery(preset: 'all', limit: 2));
    await controller.load();
    expect(controller.items.map((item) => item.id), [1, 2]);
    expect(controller.hasMore, isTrue);

    await controller.loadMore();
    expect(api.itemQueries.last.offset, 2);
    expect(controller.items.map((item) => item.id), [1, 2, 3]);
  });

  test('关闭条目后从列表拿掉，total 同步减一', () async {
    final api = FakeRadarApi(items: [fakeItem(id: 1), fakeItem(id: 2)]);
    final controller = FeedController(api: api, initialQuery: const FeedQuery(preset: 'all'));
    await controller.load();
    expect(controller.total, 2);
    controller.removeItem(1);
    expect(controller.items.map((item) => item.id), [2]);
    expect(controller.total, 1);
    // 不存在的 id 不动任何东西。
    controller.removeItem(99);
    expect(controller.items, hasLength(1));
  });
}
