import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'feed_query.dart';
import 'models.dart';

/// 一页列表的状态：当前查询、已加载条目、分页、错误。
///
/// 关键点是「过期响应不能覆盖新结果」：搜索词或频道一变就换一个 [generation]，
/// 回来的响应代次不对直接丢。否则手快连点频道时，先发的慢请求会把后发的快请求顶掉。
class FeedController extends ChangeNotifier {
  FeedController({required this.api, required FeedQuery initialQuery}) : _query = initialQuery;

  final RadarApi api;

  FeedQuery _query;
  List<RadarItem> _items = [];
  int _total = 0;
  bool _loading = true;
  bool _loadingMore = false;
  String? _error;
  int _generation = 0;
  bool _disposed = false;

  FeedQuery get query => _query;

  List<RadarItem> get items => _items;

  int get total => _total;

  bool get loading => _loading;

  bool get loadingMore => _loadingMore;

  String? get error => _error;

  bool get hasMore => _items.length < _total;

  /// 服务端按总条数判断，避免「最后一页刚好满」时还去要下一页。
  bool get canLoadMore => hasMore && !_loading && !_loadingMore && _error == null;

  /// 条目是否已读由调用方决定（游客看本地记录、登录用户看服务端）。

  /// 换查询条件：重置分页并重取第一页。
  Future<void> updateQuery(FeedQuery next, {bool reload = true}) async {
    _query = next.copyWith(offset: 0);
    if (!reload) {
      notifyListeners();
      return;
    }
    await load();
  }

  /// 取第一页（下拉刷新也走它）。
  Future<void> refresh() => load();

  Future<void> load() async {
    final generation = ++_generation;
    _loading = true;
    _error = null;
    _notify();
    try {
      final page = await api.items(_query);
      if (generation != _generation || _disposed) return;
      _items = page.items;
      _total = page.total;
      _loading = false;
      _error = null;
    } on ApiFailure catch (error) {
      if (generation != _generation || _disposed) return;
      _items = [];
      _total = 0;
      _loading = false;
      _error = error.message;
    }
    _notify();
  }

  /// 触底加载下一页。已经在加载 / 没有更多 / 处在上一次错误里就不再发请求。
  Future<void> loadMore() async {
    if (!canLoadMore) return;
    final generation = _generation;
    _loadingMore = true;
    _notify();
    try {
      final page = await api.items(_query.copyWith(limit: _query.limit, offset: _items.length));
      if (generation != _generation || _disposed) return;
      // 服务端可能因为跨源合并把同一条又发回来，按 id 去重，不让列表里出现两行一样的。
      final seen = _items.map((item) => item.id).toSet();
      _items = [..._items, ...page.items.where((item) => seen.add(item.id))];
      _total = page.total;
      _loadingMore = false;
      _error = null;
    } on ApiFailure catch (error) {
      if (generation != _generation || _disposed) return;
      _loadingMore = false;
      _error = error.message;
    }
    _notify();
  }

  /// 写个人状态成功后，把本地这一行改掉（不整页重取，滚动位置才不会跳）。
  void applyItemState(int id, {bool? starred, bool? read, String? status}) {
    var changed = false;
    for (var index = 0; index < _items.length; index += 1) {
      final item = _items[index];
      if (item.id != id) continue;
      _items[index] = item.copyWith(starred: starred, read: read, status: status);
      changed = true;
    }
    if (changed) _notify();
  }

  /// 条目被「关闭」后从当前列表里拿掉：服务端对登录用户已经按 hidden 过滤了，
  /// 本地不删的话这一行会一直留在屏幕上，看起来像没生效。
  void removeItem(int id) {
    final next = _items.where((item) => item.id != id).toList();
    if (next.length == _items.length) return;
    _items = next;
    if (_total > 0) _total -= 1;
    _notify();
  }

  void _notify() {
    if (_disposed) return;
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}
