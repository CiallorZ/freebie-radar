import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

/// 用系统浏览器打开链接（原文/正文里的外链都走这里）。
///
/// 返回 false 表示没打开：调用方要把这件事告诉用户，
/// 不要静默失败——点了没反应比报错更难查。
Future<bool> openExternalUrl(String url) async {
  final uri = Uri.tryParse(url.trim());
  if (uri == null || !(uri.isScheme('http') || uri.isScheme('https') || uri.isScheme('mailto'))) {
    return false;
  }
  try {
    return await launchUrl(uri, mode: LaunchMode.externalApplication);
  } on Object {
    return false;
  }
}

/// 提示「这个动作需要登录」，并给一个直达登录页的按钮。
void showLoginPrompt(BuildContext context, {required String action, required VoidCallback onLogin}) {
  final messenger = ScaffoldMessenger.of(context);
  messenger.hideCurrentSnackBar();
  messenger.showSnackBar(
    SnackBar(
      content: Text('$action需要登录'),
      action: SnackBarAction(label: '去登录', onPressed: onLogin),
      duration: const Duration(seconds: 5),
    ),
  );
}

/// 把一条原文弹出来（错误原文、复制成功都走它）。
///
/// 错误不加工：不加「请稍后重试」这类话术，只把服务端/系统说的原样给用户，
/// 否则排查时看不出到底是连不上、401 还是响应不是 JSON。
void showMessage(BuildContext context, String message) {
  showMessageOn(ScaffoldMessenger.of(context), message);
}

/// 需要「先关页面再弹提示」时用：先把 messenger 抓在手里，pop 之后再调用。
void showMessageOn(ScaffoldMessengerState messenger, String message) {
  messenger.hideCurrentSnackBar();
  messenger.showSnackBar(
    SnackBar(
      content: SelectableText(
        message,
        maxLines: 6,
        style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
      ),
      duration: const Duration(seconds: 8),
    ),
  );
}
