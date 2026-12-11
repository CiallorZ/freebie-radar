/// 运行时配置。
class AppConfig {
  /// 接口地址的编译期默认值。
  ///
  /// 默认指向线上站点；本地调试用 `--dart-define=RADAR_BASE_URL=http://10.0.2.2:8788`（模拟器）
  /// 或 http://<内网IP>:8788（真机）覆盖，也可在 App 内右上角改。
  static const String defaultBaseUrl = String.fromEnvironment(
    'RADAR_BASE_URL',
    defaultValue: 'https://radar.zichuanlan.top',
  );

  /// 去掉首尾空白与尾部斜杠，避免拼出 `http://host//api/items`。
  static String normalize(String raw) {
    var value = raw.trim();
    while (value.endsWith('/')) {
      value = value.substring(0, value.length - 1);
    }
    return value;
  }
}
