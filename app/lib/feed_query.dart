/// `/api/items` 的查询参数拼装。
///
/// 口径与网页端 `src/web/src/lib/feedQuery.ts` 的 `buildFeedQuery` 一致：
/// 频道默认值（unexpired / aiOnly / kind / category / excludeCategory …）**不在这里补**，
/// 由服务端 `applyChannelQuery` 按运行时频道配置展开——App 自己抄一份就一定会和后台配置漂移。
///
/// 这里只拼用户显式选的东西：preset、搜索词、分类、来源、时间窗、排序、分页。
library;

/// 排序。key 必须与 `src/server/routes.ts` 的 `SORTS` 表一致。
enum FeedSort {
  newest('newest', '最新收录'),
  score('score', '按评分'),
  oldest('oldest', '最早收录'),
  expiring('expiring', '即将过期');

  const FeedSort(this.wire, this.label);

  final String wire;
  final String label;
}

/// 时间窗。`auto` 表示跟随频道默认值（频道自带 `unexpired` / `maxAgeDays`）。
enum FeedRange {
  auto('auto', '跟随频道'),
  day1('1d', '今天'),
  day3('3d', '近 3 天'),
  day7('7d', '近 7 天'),
  day30('30d', '近 30 天'),
  all('all', '不限时间');

  const FeedRange(this.wire, this.label);

  final String wire;
  final String label;

  /// 天数；`auto` 与 `all` 没有天数。
  int? get days => switch (this) {
        FeedRange.day1 => 1,
        FeedRange.day3 => 3,
        FeedRange.day7 => 7,
        FeedRange.day30 => 30,
        _ => null,
      };
}

/// 固定视图（不是频道）：由服务端 `FIXED_VIEW_DEFAULTS` 决定查询口径。
/// 收藏与已关闭都需要登录，游客点开时 App 会引导登录。
class FixedView {
  const FixedView(this.key, this.label, {this.needLogin = true});

  final String key;
  final String label;
  final bool needLogin;

  static const starred = FixedView('starred', '我的收藏');
  static const hidden = FixedView('hidden', '已关闭');
  static const all = FixedView('all', '全部收录', needLogin: false);

  static const values = [starred, hidden, all];

  static FixedView? byKey(String key) {
    for (final view in values) {
      if (view.key == key) return view;
    }
    return null;
  }
}

/// 一页列表请求的完整状态。不可变，改一个字段用 [copyWith]。
class FeedQuery {
  const FeedQuery({
    required this.preset,
    this.search = '',
    this.source,
    this.categories = const [],
    this.sort = FeedSort.newest,
    this.range = FeedRange.auto,
    this.limit = 20,
    this.offset = 0,
  });

  /// 频道 key，或固定视图 key（starred / hidden / all）。
  final String preset;
  final String search;
  final String? source;
  final List<String> categories;
  final FeedSort sort;
  final FeedRange range;
  final int limit;
  final int offset;

  /// 搜索词上限与服务端/网页一致（地址栏传 300 字就截断）。
  static const maxSearchLength = 300;

  FeedQuery copyWith({
    String? preset,
    String? search,
    String? source,
    bool clearSource = false,
    List<String>? categories,
    FeedSort? sort,
    FeedRange? range,
    int? limit,
    int? offset,
  }) {
    return FeedQuery(
      preset: preset ?? this.preset,
      search: search ?? this.search,
      source: clearSource ? null : (source ?? this.source),
      categories: categories ?? this.categories,
      sort: sort ?? this.sort,
      range: range ?? this.range,
      limit: limit ?? this.limit,
      offset: offset ?? this.offset,
    );
  }

  /// 是否带上了「非默认」筛选：用于在筛选按钮上打点。
  bool get hasFilters =>
      search.trim().isNotEmpty ||
      source != null ||
      categories.isNotEmpty ||
      range != FeedRange.auto ||
      sort != FeedSort.newest;

  /// 拼成 GET 参数。键名就是服务端 `c.req.query()` 读的那些。
  ///
  /// [now] 只给测试注入固定时间用：`since` 必须是一个确定的 ISO 串，
  /// 否则每次 build 出来的地址都不同，分页与去重都会失效。
  Map<String, String> toParams({DateTime? now}) {
    final stamp = (now ?? DateTime.now()).toUtc();
    final params = <String, String>{
      'preset': preset,
      'sort': sort.wire,
      'limit': '$limit',
      'offset': '$offset',
    };

    final keyword = search.trim();
    if (keyword.isNotEmpty) {
      params['search'] = keyword.length > maxSearchLength ? keyword.substring(0, maxSearchLength) : keyword;
    }
    if (source != null && source!.isNotEmpty) params['source'] = source!;
    if (categories.isNotEmpty) params['category'] = categories.join(',');

    // 与网页端一致：选了天数的同时给 `since` 与 `maxAgeDays`，
    // 前者直接过滤列表，后者让服务端的「未过期」判定按同一窗口算。
    final days = range.days;
    if (days != null) {
      params['maxAgeDays'] = '$days';
      params['since'] = stamp.subtract(Duration(days: days)).toIso8601String();
    } else if (range == FeedRange.all) {
      // 不限时间：仍然要告诉服务端别用频道的保鲜期，否则「不限」被频道默认值顶掉。
      params['maxAgeDays'] = 'all';
    }

    return params;
  }

  /// 查询串（不含 `?`），空参数不带。
  String toQueryString({DateTime? now}) {
    final encoded = <String, String>{};
    toParams(now: now).forEach((key, value) {
      if (value.isNotEmpty) encoded[key] = value;
    });
    return Uri(queryParameters: encoded).query;
  }
}
