import 'package:material_ui/material_ui.dart';

import '../format.dart';
import '../models.dart';

/// 列表里的一行。
///
/// 信息密度按「标题两行 + 一行元信息」控制：来源、分类、时间挤在同一行，
/// 收藏用右侧的星标，未读用标题字重 + 左侧小圆点，不再另占一行状态文案。
class ItemTile extends StatelessWidget {
  const ItemTile({
    super.key,
    required this.item,
    required this.read,
    required this.categoryLabel,
    required this.onTap,
    this.onToggleStar,
    this.now,
  });

  final RadarItem item;
  final bool read;
  final String categoryLabel;
  final VoidCallback onTap;
  final VoidCallback? onToggleStar;
  final DateTime? now;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final meta = <String>[
      item.sourceId,
      if (categoryLabel.isNotEmpty) categoryLabel,
      if (item.kind != null) kindLabel(item.kind!),
      formatTime(item.displayTime, now: now),
      if (item.dupCount > 1) '${item.dupCount} 个来源',
    ];

    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 8, 12),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (item.imageUrl != null) ...[
              ClipRRect(
                borderRadius: BorderRadius.circular(8),
                child: Image.network(
                  item.imageUrl!,
                  width: 64,
                  height: 64,
                  fit: BoxFit.cover,
                  errorBuilder: (_, _, _) => _placeholderThumb(theme),
                ),
              ),
              const SizedBox(width: 12),
            ],
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    item.title.isEmpty ? '(无标题)' : item.title,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodyLarge?.copyWith(
                      fontWeight: read ? FontWeight.w400 : FontWeight.w600,
                      color: read ? theme.colorScheme.onSurfaceVariant : theme.colorScheme.onSurface,
                    ),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    meta.join(' · '),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant),
                  ),
                ],
              ),
            ),
            Column(
              children: [
                IconButton(
                  onPressed: onToggleStar,
                  visualDensity: VisualDensity.compact,
                  tooltip: item.starred ? '取消收藏' : '收藏',
                  icon: Icon(
                    item.starred ? Icons.star : Icons.star_border,
                    size: 20,
                    color: item.starred ? theme.colorScheme.primary : theme.colorScheme.outline,
                  ),
                ),
                if (!read)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 4),
                    child: Container(
                      width: 6,
                      height: 6,
                      decoration: BoxDecoration(color: theme.colorScheme.primary, shape: BoxShape.circle),
                    ),
                  ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Widget _placeholderThumb(ThemeData theme) {
    return Container(
      width: 64,
      height: 64,
      color: theme.colorScheme.surfaceContainerHighest,
      child: Icon(Icons.image_not_supported_outlined, size: 20, color: theme.colorScheme.outline),
    );
  }
}

/// 内容形态的中文名。词表在 /api/taxonomy 里，这里只做兜底（taxonomy 拿不到时视图仍可用）。
String kindLabel(String key) {
  return switch (key) {
    'freebie' => '白嫖福利',
    'deal' => '特价好价',
    'opensource' => '开源项目',
    'news' => '重要新闻',
    'info' => '行业资讯',
    _ => key,
  };
}
