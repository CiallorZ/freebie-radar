/// 时间 / 价格的展示格式。纯函数，方便单测。
library;

/// 列表里的时间：一周内说相对时间，更久给日期。
String formatTime(DateTime? time, {DateTime? now}) {
  if (time == null) return '时间未知';
  final current = now ?? DateTime.now();
  final diff = current.difference(time);
  if (diff.isNegative) return formatDate(time);
  if (diff.inMinutes < 1) return '刚刚';
  if (diff.inMinutes < 60) return '${diff.inMinutes} 分钟前';
  if (diff.inHours < 24) return '${diff.inHours} 小时前';
  if (diff.inDays < 7) return '${diff.inDays} 天前';
  return formatDate(time);
}

/// `2026-01-02`
String formatDate(DateTime time) {
  final month = time.month.toString().padLeft(2, '0');
  final day = time.day.toString().padLeft(2, '0');
  return '${time.year}-$month-$day';
}

/// `2026-01-02 03:04`
String formatDateTime(DateTime time) {
  final hour = time.hour.toString().padLeft(2, '0');
  final minute = time.minute.toString().padLeft(2, '0');
  return '${formatDate(time)} $hour:$minute';
}

/// 价格：0 或空就算免费；服务端没给币种，只显示数字。
String formatPrice(double? price, {bool isFree = false}) {
  if (isFree || price == null || price == 0) return '免费';
  final rounded = price == price.roundToDouble() ? price.toStringAsFixed(0) : price.toStringAsFixed(2);
  return rounded;
}
