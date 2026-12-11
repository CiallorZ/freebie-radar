/// 接口返回的数据结构。字段名与 `src/server/routes.ts` 的 `LIST_COLUMNS` / `shape()`
/// 逐字对应，不做本地改名，免得以后对不上。
library;

/// 服务端存的是 `Date.toISOString()`（UTC），统一转成本地时区再展示。
DateTime? parseTime(Object? raw) {
  if (raw is! String || raw.isEmpty) return null;
  return DateTime.tryParse(raw)?.toLocal();
}

List<String> _stringList(Object? raw) {
  if (raw is! List) return const [];
  return raw.whereType<String>().toList(growable: false);
}

/// 词表里 key 对应的中文名；查不到就退回 key 本身（分类是新加的时候不至于显示空白）。
String _labelOf(List<LabeledKey> table, String? key) {
  if (key == null || key.isEmpty) return '';
  for (final entry in table) {
    if (entry.key == key) return entry.label;
  }
  return key;
}

/// `GET /api/items` 与 `GET /api/items/:id` 的单条福利。
class RadarItem {
  const RadarItem({
    required this.id,
    required this.title,
    required this.sourceId,
    this.category,
    this.kind,
    this.obtain,
    this.url,
    this.imageUrl,
    this.summary,
    this.content,
    this.author,
    this.tags = const [],
    this.codes = const [],
    this.price,
    this.isFree = false,
    this.score,
    this.publishedAt,
    this.firstSeenAt,
    this.expiresAt,
    this.status = 'active',
    this.starred = false,
    this.liked = false,
    this.read = false,
    this.blockedBy,
    this.dupCount = 1,
    this.aiReason,
  });

  final int id;
  final String title;
  final String sourceId;
  final String? category;
  final String? kind;
  final String? obtain;
  final String? url;
  final String? imageUrl;
  final String? summary;

  /// 正文快照。列表接口不返回这一列（详情才有），所以详情加载前是 null。
  final String? content;
  final String? author;
  final List<String> tags;
  final List<String> codes;
  final double? price;
  final bool isFree;
  final int? score;

  /// 发布时间；源头没给发布时间时退化成首次入库时间。
  final DateTime? publishedAt;
  final DateTime? firstSeenAt;
  final DateTime? expiresAt;

  /// active / ignored / expired / review …… 登录用户关闭条目后服务端会回 ignored。
  final String status;

  /// 当前访问者自己的状态（游客恒为 false，服务端对公开站会把全局状态清零）。
  final bool starred;
  final bool liked;
  final bool read;
  final String? blockedBy;

  /// 「N 个来源」：同一福利被多个源报道时服务端合并后的条数。
  final int dupCount;
  final String? aiReason;

  /// 列表/详情展示用的时间：优先发布时间。
  DateTime? get displayTime => publishedAt ?? firstSeenAt;

  bool get isHidden => status == 'ignored';

  factory RadarItem.fromJson(Map<String, dynamic> json) {
    final ai = json['ai'];
    String? aiReason;
    if (ai is Map) {
      final reason = ai['reason'];
      if (reason is String && reason.trim().isNotEmpty) aiReason = reason.trim();
    }
    final price = json['price'];
    return RadarItem(
      id: (json['id'] as num?)?.toInt() ?? 0,
      title: (json['title'] as String?)?.trim() ?? '',
      sourceId: (json['source_id'] as String?) ?? '',
      category: _nullIfEmpty(json['category'] as String?),
      kind: _nullIfEmpty(json['kind'] as String?),
      obtain: _nullIfEmpty(json['obtain'] as String?),
      url: _nullIfEmpty(json['url'] as String?),
      imageUrl: _nullIfEmpty(json['image_url'] as String?),
      summary: _nullIfEmpty(json['summary'] as String?),
      content: _nullIfEmpty(json['content'] as String?),
      author: _nullIfEmpty(json['author'] as String?),
      tags: _stringList(json['tags']),
      codes: _stringList(json['codes']),
      price: price is num ? price.toDouble() : double.tryParse('${price ?? ''}'),
      // SQLite 里 is_free 是 0/1，也可能是 true/false，两种都接受。
      isFree: json['is_free'] == 1 || json['is_free'] == true,
      score: (json['score'] as num?)?.toInt(),
      publishedAt: parseTime(json['published_at']),
      firstSeenAt: parseTime(json['first_seen_at']),
      expiresAt: parseTime(json['expires_at']),
      status: (json['status'] as String?) ?? 'active',
      starred: json['starred'] == true,
      liked: json['liked'] == true,
      read: json['read'] == true,
      blockedBy: _nullIfEmpty(json['blockedBy'] as String?),
      dupCount: (json['dupCount'] as num?)?.toInt() ?? 1,
      aiReason: aiReason,
    );
  }

  RadarItem copyWith({
    bool? starred,
    bool? read,
    String? status,
  }) {
    return RadarItem(
      id: id,
      title: title,
      sourceId: sourceId,
      category: category,
      kind: kind,
      obtain: obtain,
      url: url,
      imageUrl: imageUrl,
      summary: summary,
      content: content,
      author: author,
      tags: tags,
      codes: codes,
      price: price,
      isFree: isFree,
      score: score,
      publishedAt: publishedAt,
      firstSeenAt: firstSeenAt,
      expiresAt: expiresAt,
      status: status ?? this.status,
      starred: starred ?? this.starred,
      liked: liked,
      read: read ?? this.read,
      blockedBy: blockedBy,
      dupCount: dupCount,
      aiReason: aiReason,
    );
  }
}

String? _nullIfEmpty(String? value) {
  final text = value?.trim();
  return text == null || text.isEmpty ? null : text;
}

/// `PATCH /api/me/items/:id` 的回包：只含调用方自己的状态位。
class ItemState {
  const ItemState({
    required this.id,
    required this.starred,
    required this.read,
    required this.hidden,
  });

  final int id;
  final bool starred;
  final bool read;
  final bool hidden;

  factory ItemState.fromJson(Map<String, dynamic> json) {
    return ItemState(
      id: (json['id'] as num?)?.toInt() ?? 0,
      starred: json['starred'] == true,
      read: json['read'] == true,
      hidden: json['hidden'] == true,
    );
  }
}

/// `GET /api/items` 的一页。
class ItemPage {
  const ItemPage({
    required this.total,
    required this.items,
    required this.offset,
    required this.limit,
  });

  final int total;
  final List<RadarItem> items;
  final int offset;
  final int limit;

  factory ItemPage.fromJson(Object? decoded) {
    if (decoded is! Map<String, dynamic>) {
      throw const FormatException('响应不是 JSON 对象');
    }
    final items = decoded['items'];
    if (items is! List) throw const FormatException('响应里没有 items 数组');
    return ItemPage(
      total: (decoded['total'] as num?)?.toInt() ?? 0,
      offset: (decoded['offset'] as num?)?.toInt() ?? 0,
      limit: (decoded['limit'] as num?)?.toInt() ?? 0,
      items: items
          .whereType<Map<String, dynamic>>()
          .map(RadarItem.fromJson)
          .toList(growable: false),
    );
  }
}

/// `/api/taxonomy` 里带 key + 中文名的词表项。
class LabeledKey {
  const LabeledKey({required this.key, required this.label});

  final String key;
  final String label;

  factory LabeledKey.fromJson(Map<String, dynamic> json) => LabeledKey(
        key: (json['key'] as String?) ?? '',
        label: (json['label'] as String?) ?? '',
      );
}

/// 运行时频道配置（`settings.channels`）。`visible` 为假的频道不进 tab，
/// 但服务端仍按 key 接受 `?preset=`。
class ChannelConfig {
  const ChannelConfig({
    required this.key,
    required this.label,
    required this.categories,
    required this.exclude,
    required this.visible,
    required this.order,
  });

  final String key;
  final String label;
  final List<String> categories;
  final List<String> exclude;
  final bool visible;
  final int order;

  factory ChannelConfig.fromJson(Map<String, dynamic> json) => ChannelConfig(
        key: (json['key'] as String?) ?? '',
        label: (json['label'] as String?) ?? '',
        categories: _stringList(json['categories']),
        exclude: _stringList(json['exclude']),
        visible: json['visible'] != false,
        order: (json['order'] as num?)?.toInt() ?? 0,
      );
}

/// 站点的词表与频道：分类 / 形态 / 获取方式的中文名只从这里取，
/// 不在 App 里另抄一份（抄了就会和后台配置漂移）。
class Taxonomy {
  const Taxonomy({
    required this.categories,
    required this.kinds,
    required this.obtains,
    required this.channels,
  });

  final List<LabeledKey> categories;
  final List<LabeledKey> kinds;
  final List<LabeledKey> obtains;
  final List<ChannelConfig> channels;

  /// 可见频道，按服务端下发的 order 排序。
  List<ChannelConfig> get visibleChannels {
    final list = channels.where((ch) => ch.visible).toList()..sort((a, b) => a.order.compareTo(b.order));
    return list;
  }

  /// 按 key 找频道（含 `visible:false` 的，服务端仍按 key 接受 `?preset=`）。
  ChannelConfig? channelByKey(String key) {
    for (final channel in channels) {
      if (channel.key == key) return channel;
    }
    return null;
  }

  String labelOfCategory(String? key) => _labelOf(categories, key);
  String labelOfKind(String? key) => _labelOf(kinds, key);
  String labelOfObtain(String? key) => _labelOf(obtains, key);

  factory Taxonomy.fromJson(Map<String, dynamic> json) {
    List<LabeledKey> labels(Object? raw) {
      if (raw is! List) return const [];
      return raw.whereType<Map<String, dynamic>>().map(LabeledKey.fromJson).toList(growable: false);
    }

    final channelsRaw = json['channels'];
    return Taxonomy(
      categories: labels(json['categories']),
      kinds: labels(json['kinds']),
      obtains: labels(json['obtains']),
      channels: channelsRaw is List
          ? channelsRaw.whereType<Map<String, dynamic>>().map(ChannelConfig.fromJson).toList(growable: false)
          : const [],
    );
  }
}

/// `/api/site/bootstrap` 里的当前用户。
class AppUser {
  const AppUser({
    required this.id,
    required this.username,
    this.name,
    this.avatarUrl,
  });

  final int id;
  final String username;
  final String? name;
  final String? avatarUrl;

  String get displayName {
    final nick = name?.trim();
    return nick == null || nick.isEmpty ? username : nick;
  }

  factory AppUser.fromJson(Map<String, dynamic> json) => AppUser(
        id: (json['id'] as num?)?.toInt() ?? 0,
        username: (json['username'] as String?) ?? '',
        name: (json['name'] as String?)?.trim(),
        avatarUrl: (json['avatarUrl'] as String?)?.trim(),
      );
}

/// `/api/site/bootstrap`：站点形态、登录开关、当前身份、游客隐藏分类。
class SiteBootstrap {
  const SiteBootstrap({
    required this.siteMode,
    required this.loginEnabled,
    required this.loginRequired,
    required this.isAdmin,
    required this.user,
    required this.guestHiddenCategories,
  });

  final String siteMode;
  final bool loginEnabled;
  final bool loginRequired;
  final bool isAdmin;
  final AppUser? user;

  /// 公开站对未登录访客隐藏的分类（默认 pan/course）。App 不自己猜这个词表。
  final List<String> guestHiddenCategories;

  bool get isPublicSite => siteMode == 'public';

  bool get isLoggedIn => user != null;

  factory SiteBootstrap.fromJson(Map<String, dynamic> json) {
    final user = json['user'];
    return SiteBootstrap(
      siteMode: (json['siteMode'] as String?) ?? 'selfhost',
      loginEnabled: json['loginEnabled'] != false,
      loginRequired: json['loginRequired'] == true,
      isAdmin: json['isAdmin'] == true,
      user: user is Map<String, dynamic> ? AppUser.fromJson(user) : null,
      guestHiddenCategories: _stringList(json['guestHiddenCategories']),
    );
  }
}

/// `/api/sources` 的公开字段，只用来做来源筛选的下拉。
class SourceOption {
  const SourceOption({required this.id, required this.name, required this.items});

  final String id;
  final String name;
  final int items;

  factory SourceOption.fromJson(Map<String, dynamic> json) => SourceOption(
        id: (json['id'] as String?) ?? '',
        name: ((json['name'] as String?) ?? '').trim(),
        items: (json['items'] as num?)?.toInt() ?? 0,
      );
}
