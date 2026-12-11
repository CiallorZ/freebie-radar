import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import '../api.dart';
import '../app_state.dart';
import '../content_html.dart';
import '../feedback.dart';
import '../format.dart';
import '../models.dart';
import '../widgets/item_tile.dart';
import 'login_page.dart';
/// 详情页对列表的回写：状态变了就立刻同步回列表，不靠返回时传值
/// （返回键是系统行为，拿不到结果就容易丢）。
typedef ItemChanged = void Function(RadarItem item, {bool removed});

/// 条目详情：标题、来源、时间、分类、标签、封面、正文、原文链接，
/// 以及收藏 / 已读 / 关闭三个个人状态动作。
///
/// 正文用 [RichContentView] 渲染：不塞 WebView，外来 HTML 只按白名单取样式。
class ItemDetailPage extends StatefulWidget {
  const ItemDetailPage({
    super.key,
    required this.item,
    required this.onChanged,
    this.onOpenUrl,
  });

  /// 列表里那一行（摘要被截到 200 字），进页面后再拉一次完整详情。
  final RadarItem item;
  final ItemChanged onChanged;

  /// 打开外部链接；测试里注入替身，正式运行时用系统浏览器。
  final Future<bool> Function(String url)? onOpenUrl;

  @override
  State<ItemDetailPage> createState() => _ItemDetailPageState();
}

class _ItemDetailPageState extends State<ItemDetailPage> {
  late RadarItem _item = widget.item;
  bool _loading = true;
  String? _detailError;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _loadDetail();
  }

  /// 拉完整详情（列表接口把摘要截到 200 字，正文快照也只有详情才有）。
  Future<void> _loadDetail() async {
    final api = AppScope.read(context).api;
    setState(() {
      _loading = true;
      _detailError = null;
    });
    try {
      final full = await api.item(_item.id);
      if (!mounted) return;
      setState(() {
        _item = full;
        _loading = false;
      });
    } on ApiFailure catch (error) {
      if (!mounted) return;
      setState(() {
        _detailError = error.message;
        _loading = false;
      });
    }
  }

  Future<void> _guarded(Future<void> Function() action) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      await action();
    } on ApiFailure catch (error) {
      if (!mounted) return;
      if (error.needLogin) {
        showLoginPrompt(context, action: '这个操作', onLogin: _openLogin);
      } else {
        showMessage(context, error.message);
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _openLogin() async {
    final ok = await Navigator.of(context).push<bool>(
      MaterialPageRoute(builder: (_) => const LoginPage()),
    );
    if (ok == true && mounted) {
      // 登录后重新拉一次：收藏/已读状态现在是服务端的了。
      await _loadDetail();
    }
  }

  void _toggleStar() {
    _guarded(() async {
      final state = AppScope.read(context);
      if (!state.isLoggedIn) {
        showLoginPrompt(context, action: '收藏', onLogin: _openLogin);
        return;
      }
      final next = !_item.starred;
      final result = await state.setStarred(_item, next);
      if (!mounted) return;
      setState(() => _item = _item.copyWith(starred: result?.starred ?? next));
      widget.onChanged(_item);
    });
  }

  void _toggleRead() {
    _guarded(() async {
      final state = AppScope.read(context);
      final next = !state.isRead(_item);
      final result = await state.setRead(_item, next);
      if (!mounted) return;
      setState(() => _item = _item.copyWith(read: result?.read ?? next));
      widget.onChanged(_item);
    });
  }

  void _close() {
    _guarded(() async {
      final state = AppScope.read(context);
      if (!state.isLoggedIn) {
        showLoginPrompt(context, action: '关闭条目', onLogin: _openLogin);
        return;
      }
      // 先把 messenger 抓在手里：pop 之后这个 context 已经不在树上了。
      final messenger = ScaffoldMessenger.of(context);
      final result = await state.setHidden(_item, true);
      if (!mounted) return;
      setState(() => _item = _item.copyWith(status: (result?.hidden ?? true) ? 'ignored' : 'active'));
      widget.onChanged(_item, removed: true);
      Navigator.of(context).pop();
      showMessageOn(messenger, '已关闭这条，可在「已关闭」频道里找回');
    });
  }

  Future<void> _openOriginal() async {
    final url = _item.url;
    if (url == null) {
      showMessage(context, '这条没有原文链接（只有摘要与正文快照）');
      return;
    }
    final opener = widget.onOpenUrl ?? openExternalUrl;
    final ok = await opener(url);
    if (!mounted) return;
    if (!ok) {
      showMessage(context, '没有应用能打开这个链接：\n$url');
      return;
    }
    final state = AppScope.read(context);
    if (!state.isRead(_item)) {
      try {
        final result = await state.setRead(_item, true);
        if (!mounted) return;
        setState(() => _item = _item.copyWith(read: result?.read ?? true));
        widget.onChanged(_item);
      } on ApiFailure catch (error) {
        if (mounted) showMessage(context, error.message);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final state = AppScope.of(context);
    final taxonomy = state.taxonomy;
    final read = state.isRead(_item);
    final categoryLabel = taxonomy?.labelOfCategory(_item.category) ?? (_item.category ?? '');

    return Scaffold(
      appBar: AppBar(
        title: Text(_item.sourceId, style: theme.textTheme.titleSmall),
        actions: [
          IconButton(
            tooltip: '重新载入详情',
            onPressed: _loading ? null : _loadDetail,
            icon: const Icon(Icons.refresh),
          ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(20, 8, 20, 24),
        children: [
          if (_loading) const LinearProgressIndicator(minHeight: 2),
          if (_detailError != null) _errorCard(theme, _detailError!),
          if (_item.imageUrl != null) ...[
            ClipRRect(
              borderRadius: BorderRadius.circular(12),
              child: Image.network(
                _item.imageUrl!,
                height: 180,
                width: double.infinity,
                fit: BoxFit.cover,
                errorBuilder: (_, _, _) => const SizedBox.shrink(),
              ),
            ),
            const SizedBox(height: 16),
          ],
          Text(
            _item.title,
            style: theme.textTheme.headlineSmall?.copyWith(fontWeight: FontWeight.w600, height: 1.3),
          ),
          const SizedBox(height: 12),
          _meta(theme, categoryLabel, read, taxonomy),
          if (_item.tags.isNotEmpty) ...[
            const SizedBox(height: 12),
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: [
                for (final tag in _item.tags)
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                    decoration: BoxDecoration(
                      color: theme.colorScheme.surfaceContainerHighest,
                      borderRadius: BorderRadius.circular(6),
                    ),
                    child: Text('#$tag', style: theme.textTheme.labelSmall),
                  ),
              ],
            ),
          ],
          if (_item.codes.isNotEmpty) ...[
            const SizedBox(height: 16),
            _sectionTitle(theme, '兑换码（点击复制）'),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                for (final code in _item.codes)
                  InkWell(
                    borderRadius: BorderRadius.circular(8),
                    onTap: () async {
                      await Clipboard.setData(ClipboardData(text: code));
                      if (context.mounted) showMessage(context, '已复制：$code');
                    },
                    child: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                      decoration: BoxDecoration(
                        color: theme.colorScheme.primaryContainer,
                        borderRadius: BorderRadius.circular(8),
                      ),
                      child: SelectableText(
                        code,
                        style: theme.textTheme.bodyMedium?.copyWith(
                          fontFamily: 'monospace',
                          color: theme.colorScheme.onPrimaryContainer,
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          ],
          const SizedBox(height: 20),
          _sectionTitle(theme, '摘要'),
          RichContentView(
            _item.summary,
            baseStyle: theme.textTheme.bodyMedium?.copyWith(height: 1.6, color: theme.colorScheme.onSurface),
            onLinkTap: _openLinkFromBody,
          ),
          if (_item.content != null && _item.content != _item.summary) ...[
            const SizedBox(height: 20),
            _sectionTitle(theme, '正文快照'),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: theme.colorScheme.surfaceContainerHighest,
                borderRadius: BorderRadius.circular(10),
              ),
              child: RichContentView(
                _item.content,
                baseStyle: theme.textTheme.bodyMedium?.copyWith(height: 1.6),
                onLinkTap: _openLinkFromBody,
              ),
            ),
          ],
          if (_item.aiReason != null) ...[
            const SizedBox(height: 20),
            _sectionTitle(theme, 'AI 判定理由'),
            Text(
              _item.aiReason!,
              style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant),
            ),
          ],
          if (_item.url != null) ...[
            const SizedBox(height: 20),
            _sectionTitle(theme, '原文链接'),
            InkWell(
              onTap: _openOriginal,
              child: Text(
                _item.url!,
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.primary,
                  decoration: TextDecoration.underline,
                ),
              ),
            ),
          ],
        ],
      ),
      bottomNavigationBar: _actionBar(theme, read),
    );
  }

  Widget _meta(ThemeData theme, String categoryLabel, bool read, Taxonomy? taxonomy) {
    final parts = <String>[
      if (categoryLabel.isNotEmpty) categoryLabel,
      if (_item.kind != null) kindLabel(_item.kind!),
      // 获取方式也用 taxonomy 的中文名：直接显示 `free` 这种 key 用户看不懂。
      if (_item.obtain != null)
        '获取：${taxonomy?.labelOfObtain(_item.obtain) ?? _item.obtain}',
      formatDateTime(_item.displayTime ?? DateTime.now()),
      if (_item.expiresAt != null) '截止 ${formatDate(_item.expiresAt!)}',
      if (_item.score != null) '评分 ${_item.score}',
      if (read) '已读',
      if (_item.isHidden) '已关闭',
    ];
    return Wrap(
      spacing: 12,
      runSpacing: 6,
      children: [
        for (final part in parts)
          Text(part, style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant)),
      ],
    );
  }

  Widget _sectionTitle(ThemeData theme, String text) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Text(text, style: theme.textTheme.labelLarge?.copyWith(color: theme.colorScheme.onSurfaceVariant)),
    );
  }

  Widget _errorCard(ThemeData theme, String message) {
    return Container(
      margin: const EdgeInsets.only(bottom: 16),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: theme.colorScheme.errorContainer,
        borderRadius: BorderRadius.circular(10),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('详情没取到，下面是原文：', style: theme.textTheme.bodySmall),
          const SizedBox(height: 6),
          SelectableText(
            message,
            style: theme.textTheme.bodySmall?.copyWith(
              fontFamily: 'monospace',
              color: theme.colorScheme.onErrorContainer,
            ),
          ),
          const SizedBox(height: 8),
          Align(
            alignment: Alignment.centerRight,
            child: TextButton(onPressed: _loadDetail, child: const Text('重试')),
          ),
        ],
      ),
    );
  }

  Future<void> _openLinkFromBody(String url) async {
    final ok = await (widget.onOpenUrl ?? openExternalUrl)(url);
    if (!ok && mounted) showMessage(context, '没有应用能打开这个链接：\n$url');
  }

  Widget _actionBar(ThemeData theme, bool read) {
    return SafeArea(
      top: false,
      child: Container(
        padding: const EdgeInsets.fromLTRB(8, 6, 12, 6),
        decoration: BoxDecoration(
          border: Border(top: BorderSide(color: theme.colorScheme.outlineVariant, width: 0.6)),
        ),
        child: Row(
          children: [
            _actionButton(
              theme,
              icon: _item.starred ? Icons.star : Icons.star_border,
              label: _item.starred ? '取消收藏' : '收藏',
              highlighted: _item.starred,
              onTap: _busy ? null : _toggleStar,
            ),
            _actionButton(
              theme,
              icon: read ? Icons.mark_email_read : Icons.mark_email_unread_outlined,
              label: read ? '标记未读' : '标记已读',
              highlighted: read,
              onTap: _busy ? null : _toggleRead,
            ),
            _actionButton(
              theme,
              icon: Icons.visibility_off_outlined,
              label: '关闭',
              onTap: _busy ? null : _close,
            ),
            const SizedBox(width: 4),
            Expanded(
              child: FilledButton.icon(
                onPressed: _busy ? null : _openOriginal,
                icon: const Icon(Icons.open_in_new, size: 18),
                label: const Text('打开原文'),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _actionButton(
    ThemeData theme, {
    required IconData icon,
    required String label,
    required VoidCallback? onTap,
    bool highlighted = false,
  }) {
    final color = highlighted ? theme.colorScheme.primary : theme.colorScheme.onSurfaceVariant;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(10),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 20, color: color),
            const SizedBox(height: 2),
            Text(label, style: theme.textTheme.labelSmall?.copyWith(color: color)),
          ],
        ),
      ),
    );
  }
}
