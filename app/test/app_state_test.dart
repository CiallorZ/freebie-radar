import 'package:flutter_test/flutter_test.dart';
import 'package:radar/api.dart';
import 'package:radar/app_state.dart';
import 'package:radar/storage.dart';

import 'package:radar/feed_query.dart';
import 'package:radar/models.dart';
import 'support/fake_api.dart';

void main() {
  test('换接口地址：换一套 API 与会话，旧站点的会话/游客已读不跟过去', () async {
    final store = MemoryKeyValueStore();
    final apis = <String, FakeRadarApi>{};
    final sessions = <String, MemorySessionCookieStore>{};
    final state = AppState(
      prefs: LocalPrefs(store),
      baseUrl: 'http://a.test',
      apiFactory: (baseUrl, _) => apis.putIfAbsent(baseUrl, FakeRadarApi.new),
      sessionFactory: (siteKey) => sessions.putIfAbsent(siteKey, MemorySessionCookieStore.new),
    );
    await state.start();

    // A 站：先有会话和一条本地已读。
    await sessions['http://a.test']!.write('session-of-a');
    await state.setRead(fakeItem(id: 7), true);
    expect(state.guestReadIds, {7});

    await state.changeBaseUrl('http://b.test/'); // 尾斜杠要被 normalize 掉
    expect(state.baseUrl, 'http://b.test');
    expect(state.api, same(apis['http://b.test']));
    expect(await sessions['http://b.test']!.read(), isNull);
    expect(state.guestReadIds, isEmpty);
    // A 站的记录仍然在，切回去还能读到。
    expect(await LocalPrefs(store).readGuestReadIds('http://a.test'), {7});
  });

  test('登录/登出切换身份；登录失败不改变登录态', () async {
    final api = FakeRadarApi();
    final state = AppState(
      prefs: LocalPrefs(MemoryKeyValueStore()),
      baseUrl: 'http://radar.test',
      apiFactory: (_, _) => api,
      sessionFactory: (_) => MemorySessionCookieStore(),
    );
    await state.start();
    expect(state.isLoggedIn, isFalse);
    expect(state.isRead(fakeItem(read: true)), isFalse, reason: '游客不看服务端的 starred/read');

    await expectLater(
      state.login('lan', 'wrong'),
      throwsA(isA<ApiFailure>().having((error) => error.message, 'message', contains('用户名或密码错误'))),
    );
    expect(state.isLoggedIn, isFalse);

    await state.login('lan', 'secret');
    expect(state.isLoggedIn, isTrue);
    expect(state.user?.username, 'lan');
    expect(state.isRead(fakeItem(read: true)), isTrue, reason: '登录后以服务端状态为准');

    await state.logout();
    expect(state.isLoggedIn, isFalse);
    expect(api.loggedOutCalls, ['logout']);
  });

  test('登录墙：bootstrap 说需要登录且没有身份时才拦', () async {
    final api = FakeRadarApi(siteMode: 'public');
    // FakeRadarApi 的 loginRequired 是 false，这里用一个直接返回 true 的子类替身。
    final state = AppState(
      prefs: LocalPrefs(MemoryKeyValueStore()),
      baseUrl: 'http://radar.test',
      apiFactory: (_, _) => _LoginRequiredApi(api),
      sessionFactory: (_) => MemorySessionCookieStore(),
    );
    await state.start();
    expect(state.loginRequired, isTrue);

    await state.login('lan', 'secret');
    expect(state.loginRequired, isFalse);
  });
}

/// 让 bootstrap 报「需要登录」的包装：其余接口照旧走 [FakeRadarApi]。
class _LoginRequiredApi implements RadarApi {
  _LoginRequiredApi(this.inner);

  final FakeRadarApi inner;

  @override
  String get baseUrl => inner.baseUrl;

  @override
  Future<SiteBootstrap> bootstrap() async {
    final base = await inner.bootstrap();
    return SiteBootstrap(
      siteMode: base.siteMode,
      loginEnabled: base.loginEnabled,
      loginRequired: base.user == null,
      isAdmin: base.isAdmin,
      user: base.user,
      guestHiddenCategories: base.guestHiddenCategories,
    );
  }

  @override
  Future<Taxonomy> taxonomy() => inner.taxonomy();

  @override
  Future<ItemPage> items(FeedQuery query) => inner.items(query);

  @override
  Future<RadarItem> item(int id) => inner.item(id);

  @override
  Future<List<SourceOption>> sources() => inner.sources();

  @override
  Future<AppUser> login(String username, String password) => inner.login(username, password);

  @override
  Future<void> logout() => inner.logout();

  @override
  Future<ItemState> patchState(int id, {bool? starred, bool? read, bool? hidden}) =>
      inner.patchState(id, starred: starred, read: read, hidden: hidden);
}
