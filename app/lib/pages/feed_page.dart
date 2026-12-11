import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../api.dart';
import '../app_state.dart';
import '../feed_controller.dart';
import '../feed_query.dart';
import '../feedback.dart';
import '../models.dart';
import '../widgets/error_view.dart';
import '../widgets/item_tile.dart';
import 'filter_sheet.dart';
import 'item_detail_page.dart';
import 'login_page.dart';

/// 首屏：频道 tab + 搜索 + 筛选 + 列表。
///
/// 频道不写死在 App 里，全部来自 `/api/taxonomy` 的运行时频道配置；
/// 频道默认查询口径（真福利只要近 7 天、网盘只看 pan/course ……）也由服务端按 `preset` 展开，
/// 这里只负责把用户显式选的条件拼进查询串。
class FeedPage extends StatefulWidget {
  const FeedPage({super.key});

  @override
  State<FeedPage> createState() => _FeedPageState();
}

class _FeedPageState extends State<FeedPage> {
  late final AppState _state;
  late final FeedController _controller;
  final _searchController = TextEditingController();
  final _scrollController = ScrollController();
  Timer? _debounce;
  bool _lastLoggedIn = false;

  @override
  void initState() {
    super.initState();
    _state = AppScope.read(context);
    _lastLoggedIn = _state.isLoggedIn;
    _state.addListener(_onAppStateChanged);
    _controller = FeedController(
      api: _state.api,
      initialQuery: FeedQuery(preset: _initialPreset(), limit: 20),
    );
    _scrollController.addListener(_onScroll);
    _controller.load();
    _state.rememberPreset(_controller.query.preset);
  }

  /// 上次停留的频道；不在当前频道配置里就落到第一个可见频道。
  String _initialPreset() {
    final taxonomy = _state.taxonomy;
    final channels = taxonomy?.visibleChannels ?? const <ChannelConfig>[];
    final saved = _state.lastPreset;
    final allowed = {
      ...channels.map((channel) => channel.key),
      ...FixedView.values.map((view) => view.key),
    };
    if (saved != null && allowed.contains(saved)) return saved;
    return channels.isNotEmpty ? channels.first.key : FixedView.all.key;
  }

  @override
  void dispose() {
    _state.removeListener(_onAppStateChanged);
    _debounce?.cancel();
    _scrollController.dispose();
    _searchController.dispose();
    _controller.dispose();
    super.dispose();
  }

  /// 登录/登出后服务端的个人状态口径变了，重取一次列表。
  void _onAppStateChanged() {
    if (_lastLoggedIn == _state.isLoggedIn) return;
    _lastLoggedIn = _state.isLoggedIn;
    // 收藏/已关闭这两个固定视图只对登录用户有意义，登出后回到默认频道。
    final preset = _controller.query.preset;
    final view = FixedView.byKey(preset);
    if (view != null && view.needLogin && !_state.isLoggedIn) {
      final channels = _state.taxonomy?.visibleChannels ?? const <ChannelConfig>[];
      _controller.updateQuery(
        _controller.query.copyWith(preset: channels.isNotEmpty ? channels.first.key : FixedView.all.key, offset: 0),
      );
      return;
    }
    _controller.refresh();
  }

  void _onScroll() {
    if (!_scrollController.hasClients) return;
    final position = _scrollController.position;
    if (position.pixels >= position.maxScrollExtent - 400) {
      _controller.loadMore();
    }
  }

  Future<void> _selectPreset(String key) async {
    if (key == _controller.query.preset) return;
    final view = FixedView.byKey(key);
    if (view != null && view.needLogin && !_state.isLoggedIn) {
      showLoginPrompt(context, action: view.label, onLogin: _openLogin);
      return;
    }
    await _state.rememberPreset(key);
    if (!mounted) return;
    await _controller.updateQuery(_controller.query.copyWith(preset: key, offset: 0));
  }

  void _onSearchChanged(String text) {
    _debounce?.cancel();
    // 输入停 350ms 再发请求：逐字请求会把后端打满，而且响应顺序还可能乱。
    _debounce = Timer(const Duration(milliseconds: 350), () {
      if (!mounted) return;
      _controller.updateQuery(_controller.query.copyWith(search: text, offset: 0));
    });
  }

  Future<void> _openFilters() async {
    final taxonomy = _state.taxonomy;
    if (taxonomy == null) return;
    final next = await FilterSheet.show(
      context,
      query: _controller.query,
      taxonomy: taxonomy,
    );
    if (next == null || !mounted) return;
    await _controller.updateQuery(next);
  }

  Future<void> _openLogin() async {
    final ok = await Navigator.of(context).push<bool>(
      MaterialPageRoute(builder: (_) => const LoginPage()),
    );
    if (ok == true && mounted) {
      // 登录页里已经刷新过 bootstrap，这里把列表按新身份重取。
      await _controller.refresh();
    }
  }

  Future<void> _toggleStar(RadarItem item) async {
    if (!_state.isLoggedIn) {
      showLoginPrompt(context, action: '收藏', onLogin: _openLogin);
      return;
    }
    try {
      final result = await _state.setStarred(item, !item.starred);
      if (!mounted || result == null) return;
      _controller.applyItemState(item.id, starred: result.starred);
    } on ApiFailure catch (error) {
      if (!mounted) return;
      if (error.needLogin) {
        showLoginPrompt(context, action: '收藏', onLogin: _openLogin);
      } else {
        showMessage(context, error.message);
      }
    }
  }

  Future<void> _openItem(RadarItem item) async {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => ItemDetailPage(
          item: item,
          onChanged: (updated, {removed = false}) {
            if (removed) {
              _controller.removeItem(updated.id);
            } else {
              _controller.applyItemState(
                updated.id,
                starred: updated.starred,
                read: updated.read,
                status: updated.status,
              );
            }
          },
        ),
      ),
    );
  }

  Future<void> _openBaseUrlDialog() async {
    final value = await BaseUrlDialog.show(context, _state.baseUrl);
    if (value == null || !mounted) return;
    await _state.changeBaseUrl(value);
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final taxonomy = _state.taxonomy;
    final channels = taxonomy?.visibleChannels ?? const <ChannelConfig>[];

    return Scaffold(
      appBar: AppBar(
        title: const Text('资源雷达'),
        actions: [
          PopupMenuButton<String>(
            tooltip: '账号与设置',
            icon: const Icon(Icons.account_circle_outlined),
            onSelected: (value) async {
              switch (value) {
                case 'login':
                  await _openLogin();
                case 'logout':
                  try {
                    await _state.logout();
                    await _controller.refresh();
                  } on ApiFailure catch (error) {
                    if (!context.mounted) return;
                    showMessage(context, error.message);
                  }
                case 'base':
                  await _openBaseUrlDialog();
              }
            },
            itemBuilder: (context) => [
              if (_state.isLoggedIn)
                PopupMenuItem<String>(
                  enabled: false,
                  child: Text('已登录：${_state.user!.displayName}'),
                )
              else if (_state.loginEnabled)
                const PopupMenuItem<String>(value: 'login', child: Text('登录')),
              const PopupMenuItem<String>(value: 'base', child: Text('修改接口地址')),
              if (_state.isLoggedIn) const PopupMenuItem<String>(value: 'logout', child: Text('退出登录')),
            ],
          ),
        ],
      ),
      // 整块 body 跟着 controller 重建：频道 tab 的选中态、搜索框、列表都读同一个 query，
      // 只包列表的话切频道后 tab 高亮会停在旧频道上（看起来像没切）。
      body: ListenableBuilder(
        listenable: _controller,
        builder: (context, _) => Column(
          children: [
            _channelBar(channels),
            _searchBar(theme),
            const Divider(height: 1),
            Expanded(child: _buildList(theme)),
          ],
        ),
      ),
    );
  }

  Widget _channelBar(List<ChannelConfig> channels) {
    final preset = _controller.query.preset;
    final entries = <({String key, String label})>[
      for (final channel in channels) (key: channel.key, label: channel.label),
      // 固定视图：口径由服务端 FIXED_VIEW_DEFAULTS 决定，不是频道。
      if (_state.isLoggedIn) ...[
        (key: FixedView.starred.key, label: FixedView.starred.label),
        (key: FixedView.hidden.key, label: FixedView.hidden.label),
      ],
    ];
    return SizedBox(
      height: 48,
      child: ListView.separated(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
        itemCount: entries.length,
        separatorBuilder: (_, _) => const SizedBox(width: 6),
        itemBuilder: (context, index) {
          final entry = entries[index];
          final selected = entry.key == preset;
          return ChoiceChip(
            label: Text(entry.label),
            selected: selected,
            showCheckmark: false,
            visualDensity: VisualDensity.compact,
            onSelected: (_) => _selectPreset(entry.key),
          );
        },
      ),
    );
  }

  Widget _searchBar(ThemeData theme) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 0, 12, 8),
      child: Row(
        children: [
          Expanded(
            child: TextField(
              controller: _searchController,
              textInputAction: TextInputAction.search,
              onChanged: _onSearchChanged,
              onSubmitted: (text) {
                _debounce?.cancel();
                _controller.updateQuery(_controller.query.copyWith(search: text, offset: 0));
              },
              decoration: InputDecoration(
                isDense: true,
                prefixIcon: const Icon(Icons.search, size: 20),
                hintText: '搜索标题与摘要',
                suffixIcon: _searchController.text.isEmpty
                    ? null
                    : IconButton(
                        tooltip: '清空',
                        icon: const Icon(Icons.close, size: 18),
                        onPressed: () {
                          _searchController.clear();
                          _onSearchChanged('');
                          setState(() {});
                        },
                      ),
                border: OutlineInputBorder(borderRadius: BorderRadius.circular(24)),
              ),
            ),
          ),
          const SizedBox(width: 8),
          Badge(
            isLabelVisible: _controller.query.hasFilters,
            child: IconButton.filledTonal(
              tooltip: '筛选',
              onPressed: _openFilters,
              icon: const Icon(Icons.tune),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildList(ThemeData theme) {
    if (_controller.loading) {
      return const Center(child: CircularProgressIndicator());
    }
    if (_controller.error != null) {
      return ErrorView(
        title: '加载失败',
        message: _controller.error!,
        onRetry: _controller.refresh,
        onEditBaseUrl: _openBaseUrlDialog,
      );
    }
    if (_controller.items.isEmpty) {
      return RefreshIndicator(onRefresh: _controller.refresh, child: _emptyState(theme));
    }
    return RefreshIndicator(
      onRefresh: _controller.refresh,
      child: ListView.separated(
        controller: _scrollController,
        physics: const AlwaysScrollableScrollPhysics(),
        itemCount: _controller.items.length + 1,
        separatorBuilder: (_, _) => const Divider(height: 1, indent: 16),
        itemBuilder: (context, index) {
          if (index == _controller.items.length) return _footer(theme);
          final item = _controller.items[index];
          return ItemTile(
            item: item,
            read: _state.isRead(item),
            categoryLabel: _state.taxonomy?.labelOfCategory(item.category) ?? (item.category ?? ''),
            onTap: () => _openItem(item),
            onToggleStar: () => _toggleStar(item),
          );
        },
      ),
    );
  }

  Widget _footer(ThemeData theme) {
    if (_controller.loadingMore) {
      return const Padding(
        padding: EdgeInsets.symmetric(vertical: 20),
        child: Center(child: SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2))),
      );
    }
    if (_controller.hasMore) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 12),
        child: Center(
          child: TextButton(onPressed: _controller.loadMore, child: const Text('加载更多')),
        ),
      );
    }
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 20),
      child: Center(
        child: Text(
          '已经到底了 · 共 ${_controller.total} 条',
          style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant),
        ),
      ),
    );
  }

  /// 空列表不等于出错：可能是频道本身没内容，也可能是这个频道的分类对游客隐藏。
  Widget _emptyState(ThemeData theme) {
    final taxonomy = _state.taxonomy;
    final preset = _controller.query.preset;
    final channel = taxonomy?.channelByKey(preset);
    final hidden = _state.bootstrap?.guestHiddenCategories ?? const <String>[];
    final allHidden = channel != null &&
        channel.categories.isNotEmpty &&
        !_state.isLoggedIn &&
        channel.categories.every(hidden.contains);

    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.fromLTRB(24, 80, 24, 24),
      children: [
        Icon(Icons.inbox_outlined, size: 40, color: theme.colorScheme.outline),
        const SizedBox(height: 12),
        Text(
          allHidden ? '这个频道的内容对未登录访客不公开' : '没有匹配的条目',
          textAlign: TextAlign.center,
          style: theme.textTheme.titleMedium,
        ),
        const SizedBox(height: 8),
        Text(
          allHidden
              ? '站点把「${hidden.join('、')}」这几类内容对游客隐藏了，登录后可见。'
              : '换个频道、清掉筛选条件，或者下拉刷新试试。',
          textAlign: TextAlign.center,
          style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant),
        ),
        if (allHidden) ...[
          const SizedBox(height: 20),
          Center(child: FilledButton(onPressed: _openLogin, child: const Text('登录'))),
        ],
        if (_controller.query.hasFilters) ...[
          const SizedBox(height: 20),
          Center(
            child: TextButton.icon(
              onPressed: () => _controller.updateQuery(
                FeedQuery(preset: preset, limit: _controller.query.limit),
              ),
              icon: const Icon(Icons.filter_alt_off),
              label: const Text('清空筛选'),
            ),
          ),
        ],
      ],
    );
  }
}
