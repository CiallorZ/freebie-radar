import 'package:material_ui/material_ui.dart';

import 'app_state.dart';
import 'pages/feed_page.dart';
import 'pages/login_page.dart';
import 'widgets/error_view.dart';
import 'theme.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const RadarApp());
}

/// 资源雷达 Android 客户端。
///
/// 启动顺序：读本地偏好（接口地址 / 游客已读）→ 拉 `/api/site/bootstrap` 与 `/api/taxonomy`
/// → 首屏。没拿到站点信息或频道配置时不进列表：拿出厂频道硬猜会让「切了频道但列表不对」
/// 这种问题变得很难查。
class RadarApp extends StatefulWidget {
  const RadarApp({super.key, this.state});

  /// 测试注入用；为空时按本地偏好现场创建。
  final AppState? state;

  @override
  State<RadarApp> createState() => _RadarAppState();
}

class _RadarAppState extends State<RadarApp> {
  AppState? _state;

  @override
  void initState() {
    super.initState();
    _boot();
  }

  Future<void> _boot() async {
    final injected = widget.state;
    if (injected != null) {
      setState(() => _state = injected);
      await injected.start();
      return;
    }
    final state = await AppState.create();
    if (!mounted) {
      state.dispose();
      return;
    }
    setState(() => _state = state);
    await state.start();
  }

  @override
  void dispose() {
    if (widget.state == null) _state?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final state = _state;
    final app = MaterialApp(
      title: '资源雷达',
      debugShowCheckedModeBanner: false,
      theme: buildTheme(Brightness.light),
      darkTheme: buildTheme(Brightness.dark),
      themeMode: ThemeMode.system,
      // 目前只有中文界面，固定 zh_CN，免得 Material 自带文案落回英文。
      locale: const Locale('zh', 'CN'),
      supportedLocales: const [Locale('zh', 'CN')],
      localizationsDelegates: GlobalMaterialLocalizations.delegates,
      home: state == null ? const _Splash(message: '正在启动…') : const RootScreen(),
    );
    if (state == null) return app;
    // AppScope 必须在 MaterialApp **之上**：push 出来的路由（详情、登录）是 Navigator 的子节点，
    // 不是 home 的后代；挂在 home 里面的话，新路由就读不到 AppState。
    return AppScope(state: state, child: app);
  }
}

/// 首屏前的分流：加载中 / 初始化失败 / 登录墙 / 正常列表。
class RootScreen extends StatelessWidget {
  const RootScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    if (state.loading) {
      return _Splash(message: '正在连接 ${state.baseUrl}');
    }
    final error = state.bootstrapError ?? state.taxonomyError;
    if (state.bootstrap == null || state.taxonomy == null) {
      return Scaffold(
        appBar: AppBar(title: const Text('资源雷达')),
        body: ErrorView(
          title: '初始化失败',
          message: error ?? '站点信息或频道配置没有取到，也没有错误原文（不应该发生）',
          onRetry: state.reload,
          onEditBaseUrl: () => _editBaseUrl(context, state),
        ),
      );
    }
    if (state.loginRequired) return const LoginGate();
    // baseUrl 变了就换一个 FeedController：旧站点的频道与条目一概不留。
    return FeedPage(key: ValueKey(state.baseUrl));
  }

  Future<void> _editBaseUrl(BuildContext context, AppState state) async {
    final value = await BaseUrlDialog.show(context, state.baseUrl);
    if (value == null) return;
    await state.changeBaseUrl(value);
  }
}

/// 站点开了登录墙（LOGIN_REQUIRED=1）时，未登录访客连列表接口都取不到。
class LoginGate extends StatelessWidget {
  const LoginGate({super.key});

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final state = AppScope.of(context);
    return Scaffold(
      body: Center(
        child: Padding(
          padding: const EdgeInsets.all(28),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(Icons.lock_outline, size: 44, color: theme.colorScheme.primary),
              const SizedBox(height: 16),
              Text('这个站点需要登录', style: theme.textTheme.titleLarge),
              const SizedBox(height: 8),
              Text(
                '登录后才能浏览条目。',
                style: theme.textTheme.bodyMedium?.copyWith(color: theme.colorScheme.onSurfaceVariant),
              ),
              const SizedBox(height: 24),
              FilledButton(
                onPressed: () async {
                  await Navigator.of(context).push<bool>(
                    MaterialPageRoute(builder: (_) => const LoginPage()),
                  );
                },
                child: const Text('登录'),
              ),
              const SizedBox(height: 12),
              Text(
                state.baseUrl,
                style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _Splash extends StatelessWidget {
  const _Splash({required this.message});

  final String message;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      body: Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const CircularProgressIndicator(),
            const SizedBox(height: 16),
            Text(message, style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant)),
          ],
        ),
      ),
    );
  }
}
