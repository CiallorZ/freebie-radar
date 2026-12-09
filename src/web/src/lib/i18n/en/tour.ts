/**
 * 英文词条：首次部署的聚光灯导览（lib/tour.ts + components/TourOverlay.tsx）。
 * key 必须与源码里的中文原文逐字一致（含标点、空格）；带变量时用 {name} 占位。
 */
export const EN_TOUR: Record<string, string> = {
  "频道切换": "Switch channels",
  "顶部这排是频道：真福利、实物福利、要闻、开源、好价……点一下只看该频道，再点「全部收录」回到全量。":
    "This row is the channel bar: freebie picks, physical perks, news, open source, deals… Pick one to narrow the feed, then “All sources” to see everything again.",
  "排序与视图": "Sort and view",
  "这里切列表 / 双列 / 三列和排序。分数视图下还能打开「个性化排序」，按你自己的收藏与关闭记录重排（只影响你）。":
    "Switch between list, two and three columns, and choose the sort. Under the score sort you can enable personalised ordering, which re-ranks by your own stars and dismissals (only for you).",
  "筛选条": "Filters",
  "分类、时间、价格、获取方式都在这一行，「高级筛选」里还有最低分、形态与语言。":
    "Category, time range, price and how to obtain live in this row; “Advanced filters” adds minimum score, content kind and language.",
  "搜索": "Search",
  "按 / 聚焦搜索框，回车把关键词带进资源流；右边的按钮是去第三方来源检索。":
    "Press / to focus the search box and Enter to apply the keyword to the feed; the button on the right searches third-party sources.",
  "点这里能拿到当前筛选的订阅链接；登录后还有套用个人屏蔽规则的专属地址。":
    "Click here for a feed URL matching the current filters; signed-in users also get a private URL that applies their own block words.",
  "推送与 Bot": "Push and bots",
  "在「我的」里绑定自己的 Telegram Bot 或 Webhook，按个人规则收推送，不会打扰别人。":
    "Bind your own Telegram bot or webhook under “My” to receive pushes by your own rules without bothering anyone else.",
  "登录后可用：绑定自己的 Telegram Bot 或 Webhook，按个人规则收推送。":
    "Available after signing in: bind your own Telegram bot or webhook and receive pushes by your own rules.",

  // TourOverlay
  "跳过导览": "Skip the tour",
  "跳过": "Skip",
  "上一步": "Back",
  "下一步": "Next",
  "完成": "Done",
  "第 {n} 步，共 {total} 步：{title}": "Step {n} of {total}: {title}",
};
