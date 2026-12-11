import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:radar/api.dart';
import 'package:radar/feed_query.dart';

/// 这一组用真 socket 跑：起一个进程内 HttpServer，验证请求行/查询串/Cookie 头这些
/// 真正会出错的地方（用 mock 就绕过了）。
void main() {
  late HttpServer server;
  late String baseUrl;
  final seenPaths = <String>[];
  final seenCookies = <String?>[];
  var loginSetsCookie = true;
  var redirectBootstrap = false;

  Future<void> serve(HttpRequest request) async {
    seenPaths.add('${request.method} ${request.uri.path}?${request.uri.query}');
    seenCookies.add(request.headers.value(HttpHeaders.cookieHeader));

    Future<void> json(int status, Object? body, {List<String>? setCookies}) async {
      request.response.statusCode = status;
      request.response.headers.contentType = ContentType.json;
      for (final cookie in setCookies ?? const <String>[]) {
        request.response.headers.add(HttpHeaders.setCookieHeader, cookie);
      }
      request.response.write(jsonEncode(body));
      await request.response.close();
    }

    final path = request.uri.path;
    if (path == '/api/items' && request.method == 'GET') {
      return json(200, {
        'total': 1,
        'limit': 20,
        'offset': 0,
        'items': [
          {
            'id': 1,
            'source_id': 'epic-free',
            'title': 'Epic 喜加一',
            'summary': '限时免费',
            'category': 'game',
            'tags': ['epic'],
            'published_at': '2026-12-10T08:00:29Z',
            'is_free': 1,
            'dupCount': 2,
          },
        ],
      });
    }
    if (path == '/api/items/999') {
      return json(404, {'error': 'not found'});
    }
    if (path == '/api/auth/password/login') {
      return json(
        200,
        {
          'ok': true,
          'user': {'id': 7, 'username': 'lan', 'name': '岚'},
        },
        setCookies: loginSetsCookie ? ['radar_session=abc123; Path=/; HttpOnly; SameSite=Lax'] : null,
      );
    }
    if (path == '/api/auth/logout') {
      return json(200, {'ok': true}, setCookies: ['radar_session=; Path=/; Max-Age=0']);
    }
    if (path == '/api/me/items/1' && request.method == 'PATCH') {
      final cookie = request.headers.value(HttpHeaders.cookieHeader);
      if (cookie != 'radar_session=abc123') {
        return json(401, {'error': '需要登录', 'needLogin': true});
      }
      return json(200, {'ok': true, 'id': 1, 'starred': true, 'liked': false, 'read': false, 'hidden': false});
    }
    if (path == '/api/redirect') {
      request.response.statusCode = 302;
      request.response.headers.add(HttpHeaders.locationHeader, '/api/items');
      await request.response.close();
      return;
    }
    if (path == '/api/site/bootstrap') {
      if (redirectBootstrap) {
        request.response.statusCode = 302;
        request.response.headers.add(HttpHeaders.locationHeader, '/api/items');
        await request.response.close();
        return;
      }
      return json(200, {'siteMode': 'selfhost', 'user': null});
    }
    return json(404, {'error': 'no route'});
  }

  setUp(() async {
    seenPaths.clear();
    seenCookies.clear();
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen(serve);
    baseUrl = 'http://127.0.0.1:${server.port}';
  });

  tearDown(() async {
    await server.close(force: true);
  });

  test('列表请求：查询串按 FeedQuery 拼，回包解析成 RadarItem', () async {
    final api = HttpRadarApi(baseUrl: baseUrl, session: MemorySessionCookieStore());
    final page = await api.items(const FeedQuery(preset: 'verified', search: '喜加一', range: FeedRange.day7));

    expect(seenPaths.single, contains('preset=verified'));
    expect(seenPaths.single, contains('search=%E5%96%9C%E5%8A%A0%E4%B8%80'));
    expect(seenPaths.single, contains('maxAgeDays=7'));
    expect(page.total, 1);
    expect(page.items.single.title, 'Epic 喜加一');
    expect(page.items.single.isFree, isTrue);
    expect(page.items.single.dupCount, 2);
    expect(page.items.single.category, 'game');
  });

  test('4xx/5xx：错误原文进 ApiFailure，带状态码与「需要登录」标记', () async {
    final api = HttpRadarApi(baseUrl: baseUrl, session: MemorySessionCookieStore());

    await expectLater(
      api.item(999),
      throwsA(isA<ApiFailure>()
          .having((error) => error.status, 'status', 404)
          .having((error) => error.message, 'message', contains('not found'))),
    );

    // 未登录写状态：401 + needLogin，页面据此弹「去登录」而不是普通报错。
    await expectLater(
      api.patchState(1, starred: true),
      throwsA(isA<ApiFailure>()
          .having((error) => error.status, 'status', 401)
          .having((error) => error.needLogin, 'needLogin', isTrue)),
    );
  });

  test('登录拿到会话 Cookie 并带上；登出清掉本地会话', () async {
    final store = MemorySessionCookieStore();
    final api = HttpRadarApi(baseUrl: baseUrl, session: store);

    final user = await api.login('lan', 'secret');
    expect(user.username, 'lan');
    expect(await store.read(), 'abc123');
    // 密码只在登录请求体里，不进 Cookie/存储。
    expect(await store.read(), isNot(contains('secret')));

    final state = await api.patchState(1, starred: true);
    expect(state.starred, isTrue);
    expect(seenCookies.last, 'radar_session=abc123');

    await api.logout();
    expect(await store.read(), isNull);
    expect(seenCookies.last, 'radar_session=abc123');
  });

  test('服务端没下发 Cookie 时不伪造会话', () async {
    loginSetsCookie = false;
    addTearDown(() => loginSetsCookie = true);
    final store = MemorySessionCookieStore();
    final api = HttpRadarApi(baseUrl: baseUrl, session: store);

    await api.login('lan', 'secret');
    expect(await store.read(), isNull);
  });

  test('换站点（另一个端口）不会带上旧会话：Cookie 按站点分开存', () async {
    final other = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    other.listen(serve);
    addTearDown(() => other.close(force: true));

    final storeA = MemorySessionCookieStore();
    final apiA = HttpRadarApi(baseUrl: baseUrl, session: storeA);
    await apiA.login('lan', 'secret');
    expect(await storeA.read(), 'abc123');

    // 另一个站点用的是另一把钥匙（AppState 按 baseUrl 派生 key），这里模拟拿空存储去请求。
    final storeB = MemorySessionCookieStore();
    final apiB = HttpRadarApi(baseUrl: 'http://127.0.0.1:${other.port}', session: storeB);
    await expectLater(apiB.patchState(1, starred: true), throwsA(isA<ApiFailure>()));

    // 两次请求里最后一个是 B 站的：它没有 Cookie，服务端才会回 401。
    expect(seenCookies.last, isNull);
  });

  test('302 不被自动跟随：以 3xx 原样报错，避免把登录页 HTML 当 JSON', () async {
    redirectBootstrap = true;
    addTearDown(() => redirectBootstrap = false);
    final api = HttpRadarApi(baseUrl: baseUrl, session: MemorySessionCookieStore());
    await expectLater(
      api.bootstrap(),
      throwsA(isA<ApiFailure>().having((error) => error.status, 'status', 302)),
    );
    // 没有跟着跳到 /api/items：请求记录里只有 /api/site/bootstrap。
    expect(seenPaths.where((path) => path.contains('/api/items')), isEmpty);
  });
}
