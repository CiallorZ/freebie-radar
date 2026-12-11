import 'package:material_ui/material_ui.dart';

/// 错误态：把接口返回 / 抛出的原文原样显示，并给重试与改地址两个出口。
///
/// 这里刻意不做「加载失败，请稍后重试」这种兜底文案——
/// 排查时看不出到底是连不上、404 还是响应不是 JSON，只能靠抓包。
class ErrorView extends StatelessWidget {
  const ErrorView({
    super.key,
    required this.title,
    required this.message,
    this.onRetry,
    this.onEditBaseUrl,
    this.extraAction,
  });

  final String title;
  final String message;
  final Future<void> Function()? onRetry;
  final VoidCallback? onEditBaseUrl;
  final Widget? extraAction;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return ListView(
      padding: const EdgeInsets.all(20),
      children: [
        const SizedBox(height: 24),
        Icon(Icons.cloud_off, size: 40, color: theme.colorScheme.error),
        const SizedBox(height: 12),
        Text(title, textAlign: TextAlign.center, style: theme.textTheme.titleMedium),
        const SizedBox(height: 8),
        Text(
          '下面是接口返回 / 抛出的原文，未做任何包装。',
          textAlign: TextAlign.center,
          style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant),
        ),
        const SizedBox(height: 16),
        Container(
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            color: theme.colorScheme.surfaceContainerHighest,
            borderRadius: BorderRadius.circular(12),
          ),
          child: SelectableText(
            message,
            style: theme.textTheme.bodySmall?.copyWith(
              fontFamily: 'monospace',
              color: theme.colorScheme.onSurface,
            ),
          ),
        ),
        const SizedBox(height: 20),
        Wrap(
          alignment: WrapAlignment.center,
          spacing: 12,
          runSpacing: 8,
          children: [
            if (onRetry != null)
              FilledButton.tonalIcon(
                onPressed: () => onRetry!(),
                icon: const Icon(Icons.refresh),
                label: const Text('重试'),
              ),
            if (onEditBaseUrl != null)
              TextButton.icon(
                onPressed: onEditBaseUrl,
                icon: const Icon(Icons.link),
                label: const Text('修改地址'),
              ),
            ?extraAction,
          ],
        ),
      ],
    );
  }
}

/// 改接口地址的弹窗。
///
/// controller 由它自己持有：如果在 `showDialog` 返回后立刻 dispose，
/// 关闭动画还在用这个 controller，会触发 `_dependents.isEmpty` 断言红屏。
class BaseUrlDialog extends StatefulWidget {
  const BaseUrlDialog({super.key, required this.initialValue});

  final String initialValue;

  static Future<String?> show(BuildContext context, String current) {
    return showDialog<String>(
      context: context,
      builder: (context) => BaseUrlDialog(initialValue: current),
    );
  }

  @override
  State<BaseUrlDialog> createState() => _BaseUrlDialogState();
}

class _BaseUrlDialogState extends State<BaseUrlDialog> {
  late final TextEditingController _controller;

  @override
  void initState() {
    super.initState();
    _controller = TextEditingController(text: widget.initialValue);
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  void _submit() => Navigator.of(context).pop(_controller.text);

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: const Text('接口地址'),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          TextField(
            controller: _controller,
            autofocus: true,
            keyboardType: TextInputType.url,
            decoration: const InputDecoration(
              labelText: '服务地址',
              hintText: 'http://10.0.2.2:8788',
            ),
            onSubmitted: (_) => _submit(),
          ),
          const SizedBox(height: 12),
          Text(
            '模拟器用 10.0.2.2 访问宿主机的 127.0.0.1；真机填内网 IP。\n换地址会退出当前登录（不同站点的会话不通用）。',
            style: Theme.of(context).textTheme.bodySmall,
          ),
        ],
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('取消')),
        FilledButton(onPressed: _submit, child: const Text('保存并重载')),
      ],
    );
  }
}
