# P1 走查截图

真机（1080×2400 模拟器，Android 15 / API 35）实际渲染的结果，不是设计稿。全部由 `flutter build apk --debug` 装上去后逐屏点出来的。

| 文件 | 场景 |
| --- | --- |
| `p1-01-list.png` | 列表（未登录，行业资讯频道，下拉到底显示「已经到底了 · 共 N 条」） |
| `p1-02-empty-channel.png` | 空频道态 |
| `p1-03-detail.png` | 详情：标题 / 分类 / 获取方式 / 时间 / 评分 / 标签 / 摘要 / 原文链接 / 底部四个动作 |
| `p1-04-filter.png` | 筛选面板（时间窗、分类、类型、获取方式、只看免费、最低分） |
| `p1-05-star-login-prompt.png` | 未登录点「收藏」→ 提示「收藏需要登录」+ 去登录，不静默失败 |
| `p1-06-login.png` | 登录页 |
| `p1-07-login-error.png` | 登录失败：原样贴后端 401 文案 |
| `p1-08-detail-starred.png` | 已收藏：星标实心 + 「取消收藏」 |
| `p1-09-detail-read.png` | 已读：meta 行出现「已读」，按钮变「标记未读」 |
| `p1-10-list-logged-in.png` | 登录后的列表：收藏星标、未读绿点、已读标题变淡 |
| `p1-11-fixed-views.png` | 频道 tab 尾部出现「我的收藏 / 已关闭」（仅登录后） |
| `p1-12-starred-view.png` | 我的收藏视图 |
| `p1-13-after-close.png` | 关闭一条后从当前视图移除 + 提示可在「已关闭」找回 |
| `p1-14-hidden-view.png` | 已关闭视图（把条目找回来 / 恢复入口） |
| `p1-15-search.png` | 搜索「Codex」：跨当前频道过滤，命中 1 条 |
| `p1-16-baseurl-dialog.png` | 修改接口地址 |
| `p1-17-error.png` | 接口不可用：错误原文（HTTP 状态 + 响应体）不做任何包装 |
| `p1-18-open-external.png` | 「打开原文」交给系统浏览器（logcat 可见 `ACTION_VIEW` + 目标 URL；Chrome 首次启动向导挡住页面属模拟器现象） |

备注：`p1-14` 需要在**生产同款的口径**下才看得到内容——本地起服务时若不设 `SITE_MODE`，站点按自建模式处理、请求默认带隐式管理员身份，「已关闭」视图会按 `items.status` 走全局列而不是 `user_item_states.hidden`，于是用户按条关闭的条目不会出现。设 `SITE_MODE=public` + `ADMIN_TOKEN` 后与线上一致。
