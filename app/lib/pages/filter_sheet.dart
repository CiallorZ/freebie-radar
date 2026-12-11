import 'package:material_ui/material_ui.dart';

import '../app_state.dart';
import '../feed_query.dart';
import '../models.dart';

/// 筛选面板：时间窗、排序、分类、来源。
///
/// 只改「显式筛选」，频道默认口径仍然由服务端按 preset 决定——
/// 所以这里没有「形态 / 获取方式」这类跟随频道的项，避免和频道默认值打架。
class FilterSheet extends StatefulWidget {
  const FilterSheet({
    super.key,
    required this.query,
    required this.taxonomy,
  });

  final FeedQuery query;
  final Taxonomy taxonomy;

  /// 来源列表由面板自己去 [AppState] 里取：如果让调用方把快照传进来，
  /// 数据回来时这个快照不会更新，面板会永远停在「正在读取来源列表…」。
  static Future<FeedQuery?> show(
    BuildContext context, {
    required FeedQuery query,
    required Taxonomy taxonomy,
  }) {
    return showModalBottomSheet<FeedQuery>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (context) => FilterSheet(query: query, taxonomy: taxonomy),
    );
  }

  @override
  State<FilterSheet> createState() => _FilterSheetState();
}

class _FilterSheetState extends State<FilterSheet> {
  late FeedRange _range;
  late FeedSort _sort;
  late List<String> _categories;
  String? _source;

  @override
  void initState() {
    super.initState();
    _range = widget.query.range;
    _sort = widget.query.sort;
    _categories = [...widget.query.categories];
    _source = widget.query.source;
    final state = AppScope.read(context);
    if (state.sources == null && state.sourcesError == null) {
      state.loadSources();
    }
  }

  void _reset() {
    setState(() {
      _range = FeedRange.auto;
      _sort = FeedSort.newest;
      _categories = [];
      _source = null;
    });
  }

  void _apply() {
    Navigator.of(context).pop(
      widget.query.copyWith(
        range: _range,
        sort: _sort,
        categories: _categories,
        source: _source,
        clearSource: _source == null,
        offset: 0,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final state = AppScope.of(context);
    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.of(context).viewInsets.bottom),
      child: ConstrainedBox(
        constraints: BoxConstraints(maxHeight: MediaQuery.of(context).size.height * 0.82),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 0, 12, 4),
              child: Row(
                children: [
                  Text('筛选', style: theme.textTheme.titleMedium),
                  const Spacer(),
                  TextButton(onPressed: _reset, child: const Text('重置')),
                ],
              ),
            ),
            Flexible(
              child: ListView(
                shrinkWrap: true,
                padding: const EdgeInsets.fromLTRB(20, 0, 20, 8),
                children: [
                  _sectionTitle(theme, '时间窗'),
                  Wrap(
                    spacing: 8,
                    runSpacing: 4,
                    children: [
                      for (final range in FeedRange.values)
                        ChoiceChip(
                          label: Text(range.label),
                          selected: _range == range,
                          onSelected: (_) => setState(() => _range = range),
                        ),
                    ],
                  ),
                  const SizedBox(height: 16),
                  _sectionTitle(theme, '排序'),
                  Wrap(
                    spacing: 8,
                    runSpacing: 4,
                    children: [
                      for (final sort in FeedSort.values)
                        ChoiceChip(
                          label: Text(sort.label),
                          selected: _sort == sort,
                          onSelected: (_) => setState(() => _sort = sort),
                        ),
                    ],
                  ),
                  const SizedBox(height: 16),
                  _sectionTitle(theme, '分类'),
                  Wrap(
                    spacing: 8,
                    runSpacing: 4,
                    children: [
                      for (final category in widget.taxonomy.categories)
                        FilterChip(
                          label: Text(category.label),
                          selected: _categories.contains(category.key),
                          onSelected: (selected) => setState(() {
                            if (selected) {
                              _categories = [..._categories, category.key];
                            } else {
                              _categories = _categories.where((key) => key != category.key).toList();
                            }
                          }),
                        ),
                    ],
                  ),
                  const SizedBox(height: 16),
                  _sectionTitle(theme, '来源'),
                  _sourceField(theme, state.sources),
                  if (state.sourcesError != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 8),
                      child: Text(
                        state.sourcesError!,
                        style: theme.textTheme.bodySmall?.copyWith(
                          fontFamily: 'monospace',
                          color: theme.colorScheme.error,
                        ),
                      ),
                    ),
                  const SizedBox(height: 8),
                ],
              ),
            ),
            SafeArea(
              top: false,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(20, 4, 20, 12),
                child: SizedBox(
                  width: double.infinity,
                  child: FilledButton(onPressed: _apply, child: const Text('应用筛选')),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _sourceField(ThemeData theme, List<SourceOption>? sources) {
    if (sources == null) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Row(
          children: [
            const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)),
            const SizedBox(width: 12),
            Text('正在读取来源列表…', style: theme.textTheme.bodySmall),
          ],
        ),
      );
    }
    final known = sources.any((source) => source.id == _source);
    return DropdownButtonFormField<String?>(
      initialValue: known ? _source : null,
      isExpanded: true,
      decoration: const InputDecoration(labelText: '来源', isDense: true),
      items: [
        const DropdownMenuItem<String?>(value: null, child: Text('全部来源')),
        for (final source in sources)
          DropdownMenuItem<String?>(
            value: source.id,
            child: Text('${source.name}（${source.items}）', overflow: TextOverflow.ellipsis),
          ),
      ],
      onChanged: (value) => setState(() => _source = value),
    );
  }

  Widget _sectionTitle(ThemeData theme, String text) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Text(text, style: theme.textTheme.labelLarge?.copyWith(color: theme.colorScheme.onSurfaceVariant)),
    );
  }
}
