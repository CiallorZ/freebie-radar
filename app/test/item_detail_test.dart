import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:radar/api.dart';
import 'package:radar/app_state.dart';
import 'package:radar/models.dart';
import 'package:radar/pages/item_detail_page.dart';
import 'package:radar/storage.dart';

import 'support/fake_api.dart';

Future<AppState> buildState(FakeRadarApi api) async {
  final state = AppState(
    prefs: LocalPrefs(MemoryKeyValueStore()),
    baseUrl: 'http://radar.test',
    apiFactory: (_, _) => api,
    sessionFactory: (_) => MemorySessionCookieStore(),
  );
  await state.start();
  return state;
}

Future<void> pumpDetail(
  WidgetTester tester, {
  required AppState state,
  required RadarItem item,
  ItemChanged? onChanged,
  Future<bool> Function(String url)? onOpenUrl,
}) async {
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: MaterialApp(
        home: ItemDetailPage(
          item: item,
          onChanged: onChanged ?? (_, {removed = false}) {},
          onOpenUrl: onOpenUrl,
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('详情渲染标题、来源、分类中文名、标签、摘要与原文链接', (tester) async {
    final api = FakeRadarApi(items: [fakeItem()]);
    api.details[1] = fakeItem(content: '完整正文快照，比摘要长得多。');
    final state = await buildState(api);

    await pumpDetail(tester, state: state, item: fakeItem());

    expect(find.text('Epic 喜加一：Alan Wake 2'), findsOneWidget);
    expect(find.text('epic-free'), findsOneWidget);
    expect(find.textContaining('游戏'), findsOneWidget);
    expect(find.text('#epic'), findsOneWidget);
    expect(find.textContaining('限时免费领取'), findsOneWidget);
    // 详情接口拿回来的正文快照也要显示出来。
    expect(find.textContaining('完整正文快照'), findsOneWidget);
    expect(find.textContaining('store.epicgames.com'), findsOneWidget);
  });

  testWidgets('正文里的 script 与 javascript 链接不会被渲染出来', (tester) async {
    final api = FakeRadarApi();
    final item = fakeItem();
    api.details[1] = fakeItem(
      summary:
          '<p>正常摘要</p><script>alert("xss")</script>'
          '''<p><a href='javascript:;' onclick="steal()">点我</a></p>''',
    );
    final state = await buildState(api);

    await pumpDetail(tester, state: state, item: item);

    expect(find.textContaining('正常摘要'), findsOneWidget);
    expect(find.textContaining('alert("xss")'), findsNothing);
    expect(find.textContaining('steal()'), findsNothing);
  });

  testWidgets('游客点收藏：提示登录，不发写请求', (tester) async {
    final api = FakeRadarApi(items: [fakeItem()]);
    final state = await buildState(api);

    await pumpDetail(tester, state: state, item: fakeItem());
    await tester.tap(find.text('收藏'));
    await tester.pumpAndSettle();

    expect(find.textContaining('收藏需要登录'), findsOneWidget);
    expect(api.patches, isEmpty);
  });

  testWidgets('登录后收藏：调用 PATCH 并把新状态回写给列表', (tester) async {
    final api = FakeRadarApi(items: [fakeItem()]);
    api.loggedIn = true;
    final state = await buildState(api);
    RadarItem? updated;

    await pumpDetail(
      tester,
      state: state,
      item: fakeItem(),
      onChanged: (item, {removed = false}) => updated = item,
    );
    await tester.tap(find.text('收藏'));
    await tester.pumpAndSettle();

    expect(api.patches.single.starred, isTrue);
    expect(updated?.starred, isTrue);
    expect(find.text('取消收藏'), findsOneWidget);
  });

  testWidgets('已读/未读切换对游客也生效（本地）', (tester) async {
    final api = FakeRadarApi(items: [fakeItem()]);
    final state = await buildState(api);

    await pumpDetail(tester, state: state, item: fakeItem());
    expect(find.text('标记已读'), findsOneWidget);
    await tester.tap(find.text('标记已读'));
    await tester.pumpAndSettle();

    expect(find.text('已读'), findsOneWidget);
    expect(state.isRead(fakeItem()), isTrue);
    expect(api.patches, isEmpty);
  });

  testWidgets('关闭条目：需要登录；登录后关闭会通知列表移除并退出详情', (tester) async {
    final api = FakeRadarApi();
    api.loggedIn = true;
    final state = await buildState(api);
    var removedId = 0;

    await pumpDetail(
      tester,
      state: state,
      item: fakeItem(),
      onChanged: (item, {removed = false}) {
        if (removed) removedId = item.id;
      },
    );
    await tester.tap(find.text('关闭'));
    await tester.pumpAndSettle();

    expect(api.patches.single.hidden, isTrue);
    expect(removedId, 1);
    expect(find.byType(ItemDetailPage), findsNothing);
  });

  testWidgets('打开原文：交给外部打开器，并把条目标记已读', (tester) async {
    final api = FakeRadarApi(items: [fakeItem()]);
    final state = await buildState(api);
    final opened = <String>[];

    await pumpDetail(
      tester,
      state: state,
      item: fakeItem(),
      onOpenUrl: (url) async {
        opened.add(url);
        return true;
      },
    );
    await tester.tap(find.widgetWithText(FilledButton, '打开原文'));
    await tester.pumpAndSettle();

    expect(opened.single, 'https://store.epicgames.com/p/alan-wake-2');
    expect(state.isRead(fakeItem()), isTrue);
    expect(find.text('已读'), findsOneWidget);
  });

  testWidgets('没有外部应用能打开时把失败说出来，不静默', (tester) async {
    final api = FakeRadarApi(items: [fakeItem()]);
    final state = await buildState(api);

    await pumpDetail(tester, state: state, item: fakeItem(), onOpenUrl: (_) async => false);
    await tester.tap(find.widgetWithText(FilledButton, '打开原文'));
    await tester.pumpAndSettle();

    expect(find.textContaining('没有应用能打开这个链接'), findsOneWidget);
  });

  testWidgets('详情接口失败时保留列表里的信息并把错误原文显示出来', (tester) async {
    final api = FakeRadarApi();
    final state = await buildState(api);

    await pumpDetail(tester, state: state, item: fakeItem());

    // FakeRadarApi.item() 对不存在的 id 抛 404，原文要能看到，标题仍然在。
    expect(find.textContaining('HTTP 404'), findsOneWidget);
    expect(find.text('Epic 喜加一：Alan Wake 2'), findsOneWidget);
  });
}
