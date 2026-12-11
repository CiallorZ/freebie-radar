import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'app_config.dart';
import 'models.dart';
import 'storage.dart';

/// 全局状态：接口地址、站点身份、词表/频道、游客已读。
///
/// 只有「跨页面共享」的东西放这里；一页列表的加载、分页、筛选在 `FeedController`，
/// 详情页自己的状态在详情页。这样下拉刷新不会牵动别的页面重建。
class AppState extends ChangeNotifier {
  AppState({
    required this.prefs,
    required String baseUrl,
    RadarApi Function(String baseUrl, SessionCookieStore session)? apiFactory,
    SessionCookieStore Function(String siteKey)? sessionFactory,
  })  : _apiFactory = apiFactory ?? _defaultApiFactory,
        _sessionFactory = sessionFactory ?? _defaultSessionFactory,
        _baseUrl = AppConfig.normalize(baseUrl) {
    _rebuildApi();
  }

  /// 从本地偏好里读接口地址后建状态；读不到就用编译期默认值。
  static Future<AppState> create({LocalPrefs? prefs, RadarApi Function(String, SessionCookieStore)? apiFactory, SessionCookieStore Function(String)? sessionFactory}) async {
    final store = prefs ?? LocalPrefs(PrefsKeyValueStore());
    final saved = await store.readBaseUrl();
    return AppState(
      prefs: store,
      baseUrl: saved == null || saved.isEmpty ? AppConfig.defaultBaseUrl : saved,
      apiFactory: apiFactory,
      sessionFactory: sessionFactory,
    );
  }

  static RadarApi _defaultApiFactory(String baseUrl, SessionCookieStore session) =>
      HttpRadarApi(baseUrl: baseUrl, session: session);

  static SessionCookieStore _defaultSessionFactory(String siteKey) =>
      SecureSessionStore(key: 'radar_session|$siteKey');

  final LocalPrefs prefs;
  final RadarApi Function(String baseUrl, SessionCookieStore session) _apiFactory;
  final SessionCookieStore Function(String siteKey) _sessionFactory;

  String _baseUrl;
  late RadarApi _api;
  late SessionCookieStore _session;

  Taxonomy? _taxonomy;
  String? _taxonomyError;
  SiteBootstrap? _bootstrap;
  String? _bootstrapError;
  Set<int> _guestReadIds = <int>{};
  String? _lastPreset;
  List<SourceOption>? _sources;
  String? _sourcesError;
  bool _loading = true;

  String get baseUrl => _baseUrl;

  RadarApi get api => _api;

  /// 会话存储的命名空间：用接口地址区分不同站点。
  String get siteKey => _baseUrl.toLowerCase();

  Taxonomy? get taxonomy => _taxonomy;

  String? get taxonomyError => _taxonomyError;

  SiteBootstrap? get bootstrap => _bootstrap;

  String? get bootstrapError => _bootstrapError;

  Set<int> get guestReadIds => _guestReadIds;

  /// 上次停留的频道；换设备/重启后接着看。
  String? get lastPreset => _lastPreset;

  Future<void> rememberPreset(String preset) async {
    if (_lastPreset == preset) return;
    _lastPreset = preset;
    await prefs.writeLastPreset(preset);
  }

  List<SourceOption>? get sources => _sources;

  String? get sourcesError => _sourcesError;

  bool get loading => _loading;

  AppUser? get user => _bootstrap?.user;

  bool get isLoggedIn => user != null;

  /// 登录墙生效且当前没登录：整站数据都取不到，只能先登录。
  bool get loginRequired => (_bootstrap?.loginRequired ?? false) && !isLoggedIn && !(_bootstrap?.isAdmin ?? false);

  /// 站点关了登录时，登录入口也没意义。
  bool get loginEnabled => _bootstrap?.loginEnabled ?? true;

  /// 首屏要用的三件事都拿到了才让列表去取数。
  bool get ready => !_loading && _taxonomy != null && _bootstrap != null;

  /// 首次加载：游客偏好、站点信息、词表/频道并行拉。
  Future<void> start() async {
    _loading = true;
    notifyListeners();
    await Future.wait([_loadGuestRead(), _loadBootstrap(), _loadTaxonomy()]);
    _loading = false;
    notifyListeners();
  }

  Future<void> _loadGuestRead() async {
    _guestReadIds = await prefs.readGuestReadIds(siteKey);
    _lastPreset = await prefs.readLastPreset();
  }

  Future<void> _loadBootstrap() async {
    try {
      _bootstrap = await _api.bootstrap();
      _bootstrapError = null;
    } on ApiFailure catch (error) {
      _bootstrap = null;
      _bootstrapError = error.message;
    }
  }

  Future<void> _loadTaxonomy() async {
    try {
      _taxonomy = await _api.taxonomy();
      _taxonomyError = null;
    } on ApiFailure catch (error) {
      _taxonomy = null;
      _taxonomyError = error.message;
    }
  }

  /// 重试首屏那两件事（详情/列表取数失败时也用它兜一次）。
  Future<void> reload() async {
    _loading = true;
    notifyListeners();
    await Future.wait([_loadBootstrap(), _loadTaxonomy()]);
    _loading = false;
    notifyListeners();
  }

  /// 登录成功后刷新身份（`isAdmin`、游客隐藏分类都在 bootstrap 里）。
  Future<AppUser> login(String username, String password) async {
    final user = await _api.login(username, password);
    await _loadBootstrap();
    notifyListeners();
    return user;
  }

  Future<void> logout() async {
    await _api.logout();
    await _loadBootstrap();
    notifyListeners();
  }

  /// 换接口地址：持久化 + 换一套 API/会话/游客偏好。旧站点的状态一律不沿用。
  Future<void> changeBaseUrl(String raw) async {
    final next = AppConfig.normalize(raw);
    if (next.isEmpty || next == _baseUrl) return;
    _baseUrl = next;
    await prefs.writeBaseUrl(next);
    _rebuildApi();
    _taxonomy = null;
    _bootstrap = null;
    _sources = null;
    _guestReadIds = <int>{};
    await _loadGuestRead();
    notifyListeners();
    await reload();
  }

  void _rebuildApi() {
    _session = _sessionFactory(siteKey);
    _api = _apiFactory(_baseUrl, _session);
  }

  /// 来源筛选的下拉数据，成功一次就缓存。
  Future<void> loadSources({bool force = false}) async {
    if (_sources != null && !force) return;
    try {
      final list = await _api.sources();
      _sources = list.where((source) => source.items > 0).toList()
        ..sort((a, b) => b.items.compareTo(a.items));
      _sourcesError = null;
    } on ApiFailure catch (error) {
      _sources = null;
      _sourcesError = error.message;
    }
    notifyListeners();
  }

  /// 条目是否已读：登录用户看服务端，游客看本地。
  bool isRead(RadarItem item) => isLoggedIn ? item.read : _guestReadIds.contains(item.id);

  /// 标记已读/未读。返回服务端状态；游客只落本地，返回 null。
  Future<ItemState?> setRead(RadarItem item, bool read) async {
    if (!isLoggedIn) {
      await _writeGuestRead(item.id, read);
      return null;
    }
    return _api.patchState(item.id, read: read);
  }

  Future<ItemState?> setStarred(RadarItem item, bool starred) async {
    _requireLogin('收藏');
    return _api.patchState(item.id, starred: starred);
  }

  Future<ItemState?> setHidden(RadarItem item, bool hidden) async {
    _requireLogin('关闭条目');
    return _api.patchState(item.id, hidden: hidden);
  }

  void _requireLogin(String action) {
    if (isLoggedIn) return;
    throw ApiFailure('$action需要登录后才能同步到账号', needLogin: true);
  }

  Future<void> _writeGuestRead(int id, bool read) async {
    final next = {..._guestReadIds};
    if (read) {
      next.add(id);
    } else {
      next.remove(id);
    }
    if (next.length == _guestReadIds.length && next.containsAll(_guestReadIds)) return;
    _guestReadIds = next;
    await prefs.writeGuestReadIds(siteKey, next);
    notifyListeners();
  }
}

/// 让页面拿到 [AppState]，并在它变化时重建。
class AppScope extends InheritedNotifier<AppState> {
  const AppScope({super.key, required AppState state, required super.child}) : super(notifier: state);

  static AppState of(BuildContext context) {
    final scope = context.dependOnInheritedWidgetOfExactType<AppScope>();
    assert(scope != null, 'AppScope 不在祖先上：页面必须在 RadarApp 之内使用');
    return scope!.notifier!;
  }

  /// 只想拿对象、不想跟着重建时用（比如按钮回调里）。
  static AppState read(BuildContext context) {
    final scope = context.getInheritedWidgetOfExactType<AppScope>();
    assert(scope != null, 'AppScope 不在祖先上：页面必须在 RadarApp 之内使用');
    return scope!.notifier!;
  }
}
