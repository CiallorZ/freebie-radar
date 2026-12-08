/**
 * 英文词条：站点设置里的「内容频道」面板（ChannelsPanel）。
 * key 必须与源码里的中文原文逐字一致（含标点、空格）；带变量时用 {name} 占位。
 *
 * 注意：频道的标签（label）是用户数据，不是 UI 文案，英文界面下原样显示中文，
 * 所以这里没有「真福利 / 好价」这类词条。
 */
export const EN_CHANNELS: Record<string, string> = {
  "内容频道": "Content channels",
  "资源流顶部的频道：标签、收录分类、顺序与显隐；保存后前台立即生效。":
    "Channels at the top of the feed: label, included categories, order and visibility. Saving applies to the site immediately.",
  "有未保存的修改": "Unsaved changes",
  "恢复出厂": "Reset to factory",
  "确认恢复出厂": "Confirm reset",
  "保存频道": "Save channels",
  "在频道条显示": "Show in channel bar",
  "显示": "Shown",
  "隐藏": "Hidden",
  "频道标签": "Channel label",
  "收录 {n} 类": "{n} categories",
  "包含分类（至少 1 个）": "Included categories (at least one)",
  "排除分类（排除优先于包含）": "Excluded categories (exclusions win)",
  "栏目名按资讯口径（新闻/资讯类频道用资讯栏目名）": "Use news-style category names (for news and industry channels)",
  "已同时勾选，排除优先": "Selected in both lists — exclusion wins",
  "这个频道对未登录访客是空的（分类被站点访问策略隐藏）":
    "This channel is empty for signed-out visitors (its categories are hidden by the site access policy)",
  "频道参数 key：{key}（链接参数 ?preset={key}，创建后不可修改）":
    "Channel key: {key} (URL parameter ?preset={key}, cannot be changed after creation)",
  "上移": "Move up",
  "下移": "Move down",
  "删除频道": "Delete channel",
  "再点一次确认删除": "Click again to delete",
  "再点一次确认删除，该频道的分享与 RSS 链接会失效": "Click again to delete — this channel's share and RSS links will stop working",
  "新增频道": "Add channel",
  "最多 {n} 个频道；出厂 {m} 个": "Up to {n} channels; {m} by default",
  "新频道": "New channel",
  "当前口径：{list}": "Effective filters: {list}",
  "当前口径：不限": "Effective filters: none",
  "形态：{list}": "Type: {list}",
  "保存失败，请检查输入": "Save failed — please check the values",
  "网络异常，保存未完成，请重试": "Network error, not saved — please try again",
  "恢复出厂失败，请稍后重试": "Reset failed, please try again later",
  "网络异常，恢复未完成，请重试": "Network error, reset incomplete — please try again",
  "频道配置已保存": "Channel settings saved",
  "已恢复出厂频道": "Channels restored to factory defaults",
  "分类（支持多选）": "Categories (multi-select)",
  "频道配置加载中…": "Loading channel settings…",
  "频道配置加载失败，请重试": "Could not load the channel settings — please retry",
  "频道配置加载失败，暂时只列出固定视图": "Could not load the channel settings — listing fixed views only",
  "正在显示「{view}」": "Showing \"{view}\"",
  "重新加载失败，请稍后重试": "Reload failed, please try again later",
  "存储的频道配置无法读取，当前按出厂频道运行：{reason}":
    "The stored channel settings could not be read — running on factory channels: {reason}",
};
