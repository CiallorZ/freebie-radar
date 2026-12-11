import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'api.dart';

/// 最小键值存储。抽出来是为了：
///   1. 测试用 [MemoryKeyValueStore] 跑，不依赖平台插件；
///   2. 明文偏好（接口地址、游客已读、上次频道）与敏感数据（会话 ID）分开放。
abstract class KeyValueStore {
  Future<String?> get(String key);

  Future<void> write(String key, String? value);
}

/// 测试用。
class MemoryKeyValueStore implements KeyValueStore {
  MemoryKeyValueStore([Map<String, String>? initial]) : _values = {...?initial};

  final Map<String, String> _values;

  @override
  Future<String?> get(String key) async => _values[key];

  @override
  Future<void> write(String key, String? value) async {
    if (value == null) {
      _values.remove(key);
    } else {
      _values[key] = value;
    }
  }
}

/// `shared_preferences` 落盘：只放非敏感偏好。
class PrefsKeyValueStore implements KeyValueStore {
  SharedPreferences? _prefs;

  Future<SharedPreferences> get _instance async => _prefs ??= await SharedPreferences.getInstance();

  @override
  Future<String?> get(String key) async => (await _instance).getString(key);

  @override
  Future<void> write(String key, String? value) async {
    final prefs = await _instance;
    if (value == null) {
      await prefs.remove(key);
    } else {
      await prefs.setString(key, value);
    }
  }
}

/// 会话 ID 走 Android Keystore（flutter_secure_storage）：RSA-OAEP 包密钥 + AES-GCM 存数据。
///
/// 这里刻意不看设备是否 root、也不做「加一层自己写的加密」——
/// 那只会把真正的密钥再放到明文里。插件不可用时（例如极老设备）读不出就直接当未登录。
class SecureKeyValueStore implements KeyValueStore {
  SecureKeyValueStore({FlutterSecureStorage? storage}) : _storage = storage ?? const FlutterSecureStorage();

  final FlutterSecureStorage _storage;

  @override
  Future<String?> get(String key) async {
    try {
      return await _storage.read(key: key);
    } on Object {
      return null;
    }
  }

  @override
  Future<void> write(String key, String? value) async {
    try {
      if (value == null) {
        await _storage.delete(key: key);
      } else {
        await _storage.write(key: key, value: value);
      }
    } on Object {
      // 存不进去不该让整个 App 崩：这次会话仍然在内存里有效，重启后重新登录即可。
    }
  }
}

/// 会话 Cookie 的落盘位置（只存 `radar_session` 的值，不存密码）。
///
/// [key] 按站点（baseUrl）分开：换了接口地址就换一把钥匙，
/// 避免把 A 站的会话带到 B 站去。
class SecureSessionStore implements SessionCookieStore {
  SecureSessionStore({KeyValueStore? store, this.key = 'radar_session'}) : _store = store ?? SecureKeyValueStore();

  final KeyValueStore _store;
  final String key;

  @override
  Future<String?> read() => _store.get(key);

  @override
  Future<void> write(String? sessionId) => _store.write(key, sessionId);
}

/// 本地偏好：接口地址、游客已读、上次停留的频道。
///
/// 游客的「已读」只在本地（服务端对公开站游客不存个人状态），
/// 收藏 / 关闭需要登录 —— 见 `AppState.toggleStar` / `closeItem`。
class LocalPrefs {
  LocalPrefs(this._store);

  static const _baseUrlKey = 'base_url';
  static const _lastPresetKey = 'last_preset';

  /// 游客已读按站点分开：换接口地址后，A 站的条目 id 在 B 站毫无意义。
  static String guestReadKey(String siteKey) => 'guest_read_ids|$siteKey';

  final KeyValueStore _store;

  Future<String?> readBaseUrl() => _store.get(_baseUrlKey);

  Future<void> writeBaseUrl(String? baseUrl) => _store.write(_baseUrlKey, baseUrl);

  Future<String?> readLastPreset() => _store.get(_lastPresetKey);

  Future<void> writeLastPreset(String preset) => _store.write(_lastPresetKey, preset);

  /// 游客已读的条目 id。损坏的旧数据按空集合处理，不让它把首页拖垮。
  Future<Set<int>> readGuestReadIds(String siteKey) async {
    final raw = await _store.get(guestReadKey(siteKey));
    if (raw == null || raw.isEmpty) return <int>{};
    try {
      final decoded = jsonDecode(raw);
      if (decoded is! List) return <int>{};
      return decoded.whereType<num>().map((n) => n.toInt()).toSet();
    } on FormatException {
      return <int>{};
    }
  }

  Future<void> writeGuestReadIds(String siteKey, Set<int> ids) =>
      _store.write(guestReadKey(siteKey), jsonEncode(ids.toList()..sort()));
}
