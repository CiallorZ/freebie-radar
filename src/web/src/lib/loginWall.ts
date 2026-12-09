/**
 * 前端登录墙的判定（纯函数，便于测试）。
 *
 * 为什么要把「是否渲染登录墙」和「数据闸门」分开：
 * - 数据闸门：登录墙生效期间一个数据请求都不发（`wallActive`），连管理入口页也不发；
 * - 首屏短路：除非用户正走向管理入口（`#admin`），否则整个工作台一个节点都不渲染。
 * 管理入口本身不会被登录墙短路，否则没建成员账号的站长会被锁在管理区外。
 */

export function shouldShowLoginWall({
  loginRequired,
  signedIn,
  adminEntry,
}: {
  /** 站点开启登录墙（公开站 + LOGIN_REQUIRED + 已配登录方式） */
  loginRequired: boolean;
  /** 已是本站成员，或已用 ADMIN_TOKEN 通过管理校验 */
  signedIn: boolean;
  /** 当前 tab 是管理入口（`#admin`）：那是 ADMIN_TOKEN 的地盘，不走成员登录 */
  adminEntry: boolean;
}): boolean {
  if (!loginRequired || signedIn) return false;
  return !adminEntry;
}
