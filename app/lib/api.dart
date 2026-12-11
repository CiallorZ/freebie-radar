import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'app_config.dart';
import 'feed_query.dart';
import 'models.dart';

/// 接口失败。
///
/// [message] 是给用户直接看的原文，不加「请稍后重试」这类兜底话术，
/// 免得排查时看不出到底是连不上、401 还是响应不是 JSON。
class ApiFailure implements Exception {
  const ApiFailure(this.message, {this.status, this.needLogin = false, this.uri});

  final String message;
  final int? status;

  /// 服务端明确说「需要登录」（`{error, needLogin:true}` 或 401）。
  final bool needLogin;
  final Uri? uri;

  @override
  String toString() => message;
}

/// 会话 Cookie 的持久化位置。
///
/// 只存 `radar_session` 这个不透明的会话 ID，**不存密码**；
/// 实现放在安全存储里（见 storage.dart 的 [SecureKeyValueStore]）。
abstract class SessionCookieStore {
  Future<String?> read();

  Future<void> write(String? sessionId);
}

/// 测试与降级用：只放内存，进程结束就没了。
class MemorySessionCookieStore implements SessionCookieStore {
  MemorySessionCookieStore([this._value]);

  String? _value;

  @override
  Future<String?> read() async => _value;

  @override
  Future<void> write(String? sessionId) async => _value = sessionId;
}

/// App 需要的那几个接口。抽成接口是为了 widget 测试能注入假数据、不碰真网络。
abstract class RadarApi {
  String get baseUrl;

  /// 站点形态、登录开关、当前身份。
  Future<SiteBootstrap> bootstrap();

  /// 分类 / 形态 / 获取方式的中文名与运行时频道配置。
  Future<Taxonomy> taxonomy();

  Future<ItemPage> items(FeedQuery query);

  Future<RadarItem> item(int id);

  /// 来源筛选用的下拉项（公开接口）。
  Future<List<SourceOption>> sources();

  /// 账号密码登录。[password] 只在这一次请求里出现，不落盘。
  Future<AppUser> login(String username, String password);

  Future<void> logout();

  /// 写个人状态：收藏 / 已读 / 关闭（hidden）。
  Future<ItemState> patchState(int id, {bool? starred, bool? read, bool? hidden});
}

/// 真的走 HTTP 的实现。
///
/// 会话是 `radar_session` Cookie（服务端 `auth.ts` 的 `createSession`），
/// 这里手动收发 Cookie 头：dart:io 的 `Cookie` 会按 `Secure` 属性过滤，
/// 而本地调试就是 http，所以不交给它。
class HttpRadarApi implements RadarApi {
  HttpRadarApi({
    required String baseUrl,
    required this.session,
    this.timeout = const Duration(seconds: 15),
  }) : _baseUrl = AppConfig.normalize(baseUrl);

  static const sessionCookieName = 'radar_session';

  final SessionCookieStore session;
  final Duration timeout;
  final String _baseUrl;
  String? _sessionId;
  bool _sessionLoaded = false;

  @override
  String get baseUrl => _baseUrl;

  @override
  Future<SiteBootstrap> bootstrap() async {
    return SiteBootstrap.fromJson(await _json('GET', '/api/site/bootstrap'));
  }

  @override
  Future<Taxonomy> taxonomy() async {
    return Taxonomy.fromJson(await _json('GET', '/api/taxonomy'));
  }

  @override
  Future<ItemPage> items(FeedQuery query) async {
    final decoded = await _json('GET', '/api/items', query: query.toParams());
    try {
      return ItemPage.fromJson(decoded);
    } on FormatException catch (error) {
      throw ApiFailure('响应格式不对：${error.message}\n$_lastUri');
    }
  }

  @override
  Future<RadarItem> item(int id) async {
    return RadarItem.fromJson(await _json('GET', '/api/items/$id'));
  }

  @override
  Future<List<SourceOption>> sources() async {
    final decoded = await _json('GET', '/api/sources');
    final list = decoded['sources'];
    if (list is! List) throw ApiFailure('响应里没有 sources 数组\n$_lastUri');
    return list
        .whereType<Map<String, dynamic>>()
        .map(SourceOption.fromJson)
        .where((source) => source.id.isNotEmpty)
        .toList(growable: false);
  }

  @override
  Future<AppUser> login(String username, String password) async {
    final decoded = await _json(
      'POST',
      '/api/auth/password/login',
      body: {'username': username, 'password': password},
    );
    final user = decoded['user'];
    if (user is! Map<String, dynamic>) {
      throw ApiFailure('登录回包里没有 user\n$_lastUri');
    }
    return AppUser.fromJson(user);
  }

  @override
  Future<void> logout() async {
    try {
      await _json('POST', '/api/auth/logout');
    } finally {
      // 服务端会顺手清 Cookie；网络断了也要把本地会话丢掉，不然会一直拿旧 ID 请求。
      await _applySession(null);
    }
  }

  @override
  Future<ItemState> patchState(int id, {bool? starred, bool? read, bool? hidden}) async {
    final body = <String, Object?>{};
    if (starred != null) body['starred'] = starred;
    if (read != null) body['read'] = read;
    if (hidden != null) body['status'] = hidden ? 'ignored' : 'active';
    if (body.isEmpty) throw const ApiFailure('没有要写的状态');
    final decoded = await _json('PATCH', '/api/me/items/$id', body: body);
    return ItemState.fromJson(decoded);
  }

  Uri? _lastUri;

  Future<Map<String, dynamic>> _json(
    String method,
    String path, {
    Map<String, String>? query,
    Object? body,
  }) async {
    final base = AppConfig.normalize(_baseUrl);
    final uri = Uri.parse('$base$path').replace(
      queryParameters: query == null || query.isEmpty ? null : query,
    );
    _lastUri = uri;
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 10);

    try {
      final sessionId = await _loadSessionId();
      final request = await client.openUrl(method, uri);
      // 不跟跳转：接口返回 302 通常是被反代或登录墙改写到了别的页面，
      // 跟过去只会把 HTML 当 JSON 解析，错误信息全丢。让它以 3xx 原样报出来。
      request.followRedirects = false;
      request.headers.set(HttpHeaders.acceptHeader, 'application/json');
      if (sessionId != null) {
        request.headers.set(HttpHeaders.cookieHeader, '$sessionCookieName=$sessionId');
      }
      if (body != null) {
        request.headers.contentType = ContentType.json;
        request.add(utf8.encode(jsonEncode(body)));
      }

      final response = await request.close().timeout(timeout);
      await _captureSession(response);

      final text = await response.transform(utf8.decoder).join();
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw ApiFailure(
          _describeFailure(response.statusCode, response.reasonPhrase, uri, text),
          status: response.statusCode,
          needLogin: response.statusCode == 401 || _bodySaysNeedLogin(text),
          uri: uri,
        );
      }
      if (text.trim().isEmpty) return const <String, dynamic>{};

      final Object? decoded;
      try {
        decoded = jsonDecode(text);
      } on FormatException catch (error) {
        throw ApiFailure('响应不是合法 JSON\n$uri\n\n${error.message}\n\n${snippet(text)}', uri: uri);
      }
      if (decoded is! Map<String, dynamic>) {
        throw ApiFailure('响应不是 JSON 对象\n$uri\n\n${snippet(text)}', uri: uri);
      }
      return decoded;
    } on ApiFailure {
      rethrow;
    } on SocketException catch (error) {
      final reason = error.osError == null ? error.message : '${error.message}（${error.osError!.message}）';
      throw ApiFailure('连不上 $uri\n$reason', uri: uri);
    } on TimeoutException {
      throw ApiFailure('请求超时：$uri', uri: uri);
    } on HandshakeException catch (error) {
      throw ApiFailure('TLS 握手失败：$uri\n$error', uri: uri);
    } finally {
      client.close(force: true);
    }
  }

  /// 服务端的错误体是 `{error: "...", needLogin?: true}`，把 `error` 原文贴出来。
  String _describeFailure(int status, String? reason, Uri uri, String body) {
    final message = _errorMessage(body);
    final head = 'HTTP $status ${reason ?? ''}'.trimRight();
    return message == null ? '$head\n$uri\n\n${snippet(body)}' : '$head\n$uri\n\n$message';
  }

  String? _errorMessage(String body) {
    final text = body.trim();
    if (!text.startsWith('{')) return null;
    try {
      final decoded = jsonDecode(text);
      if (decoded is Map && decoded['error'] is String) {
        final error = (decoded['error'] as String).trim();
        return error.isEmpty ? null : error;
      }
    } on FormatException {
      return null;
    }
    return null;
  }

  bool _bodySaysNeedLogin(String body) {
    if (!body.contains('needLogin')) return false;
    return true;
  }

  Future<String?> _loadSessionId() async {
    if (!_sessionLoaded) {
      _sessionId = await session.read();
      _sessionLoaded = true;
    }
    return _sessionId;
  }

  /// 从 `set-cookie` 里取出会话 ID：登录成功就记住，登出（Max-Age=0）就清掉。
  Future<void> _captureSession(HttpClientResponse response) async {
    final raw = response.headers[HttpHeaders.setCookieHeader];
    if (raw == null) return;
    for (final header in raw) {
      final first = header.split(';').first.trim();
      final eq = first.indexOf('=');
      if (eq <= 0) continue;
      if (first.substring(0, eq).trim() != sessionCookieName) continue;
      final value = first.substring(eq + 1).trim();
      final expired = header.toLowerCase().contains('max-age=0');
      if (value.isEmpty || expired) {
        if (_sessionId != null) await _applySession(null);
        return;
      }
      if (value == _sessionId) return;
      await _applySession(value);
      return;
    }
  }

  Future<void> _applySession(String? sessionId) async {
    _sessionId = sessionId;
    _sessionLoaded = true;
    await session.write(sessionId);
  }
}

/// 错误态里贴一小段原始响应体，够定位又不至于刷屏。
String snippet(String body) {
  final text = body.trim();
  if (text.isEmpty) return '(响应体为空)';
  return text.length <= 300 ? text : '${text.substring(0, 300)}…';
}
