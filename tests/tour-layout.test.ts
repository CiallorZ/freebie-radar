import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * 洞与气泡的几何换算（issue #30 follow-up）。
 *
 * 这些是纯函数，不碰 DOM，所以能在 node:test 里直接断言不变量：
 *   - 洞 = 目标矩形四周 padding，并裁进视口；
 *   - 气泡永远不盖住洞（贴底/贴顶时自动翻转，两边都放不下时才压成可滚动）。
 * 真实浏览器里「洞是否套住目标」由 e2e 脚本另外量（见交付报告）。
 */

const { sameTourRect, tourCardLayout, tourHole } = await import("../src/web/src/lib/tourDom.ts");

const VIEWPORT = { width: 1440, height: 900 };

test("洞 = 目标四周留 8px，并裁进视口", () => {
  const hole = tourHole({ top: 91, left: 240, width: 1200, height: 43 }, VIEWPORT, 8);
  // 目标右边缘正好贴着视口（240 + 1200 = 1440），洞的右边被裁掉，不会画到屏幕外
  assert.deepEqual(hole, { top: 83, left: 232, width: 1208, height: 59 });
});

test("贴边目标：洞被裁到视口里，不会画出屏幕", () => {
  const topLeft = tourHole({ top: 2, left: 1, width: 100, height: 30 }, VIEWPORT, 8);
  assert.deepEqual(topLeft, { top: 0, left: 0, width: 109, height: 40 });
  const bottomRight = tourHole({ top: 880, left: 1400, width: 40, height: 20 }, VIEWPORT, 8);
  assert.deepEqual(bottomRight, { top: 872, left: 1392, width: 48, height: 28 });
});

test("同一位置的半像素抖动不算变化，大一点的变化算", () => {
  const a = { top: 10, left: 10, width: 100, height: 40 };
  assert.equal(sameTourRect(a, { ...a, top: 10.3 }), true);
  assert.equal(sameTourRect(a, { ...a, top: 11 }), false);
  assert.equal(sameTourRect(null, null), true);
  assert.equal(sameTourRect(a, null), false);
});

test("桌面上方有目标时气泡放下面，左边对齐洞，且不盖住洞", () => {
  const hole = tourHole({ top: 91, left: 240, width: 1200, height: 43 }, VIEWPORT, 8);
  const layout = tourCardLayout({ hole, viewport: VIEWPORT, narrow: false, cardWidth: 320, cardHeight: 190, gap: 12, margin: 12 });
  assert.equal(layout.left, 232);
  assert.equal(layout.width, 320);
  assert.equal(layout.top, hole.top + hole.height + 12);
  assert.ok(layout.top! >= hole.top + hole.height, "气泡不能压住洞");
  assert.equal(layout.maxHeight, 900 - (hole.top + hole.height) - 12 - 12);
});

test("目标贴底时气泡翻到上面，底边停在洞上方 gap 处", () => {
  const viewport = { width: 1440, height: 400 };
  const hole = { top: 300, left: 300, width: 200, height: 60 };
  const layout = tourCardLayout({ hole, viewport, narrow: false, cardWidth: 320, cardHeight: 190, gap: 12, margin: 12 });
  assert.equal(layout.top, undefined, "翻到上面时用 bottom 定位");
  assert.ok(layout.bottom! > 0);
  const cardTop = viewport.height - layout.bottom! - 190;
  assert.ok(cardTop + 190 <= hole.top - 12, `气泡底边 ${cardTop + 190} 应在洞顶 ${hole.top} 上方`);
});

test("窄屏照样挖洞：气泡左右留边距，且不盖住洞", () => {
  const viewport = { width: 390, height: 844 };
  const hole = { top: 214, left: 0, width: 305, height: 45 };
  const layout = tourCardLayout({ hole, viewport, narrow: true, cardWidth: 320, cardHeight: 190, gap: 12, margin: 12 });
  assert.equal(layout.left, 12);
  assert.equal(layout.right, 12);
  assert.equal(layout.width, undefined, "窄屏用 left/right 撑满，不写死 320");
  assert.ok(layout.top! >= hole.top + hole.height, "窄屏气泡也要让开洞");
});

test("窄屏目标在底部时气泡翻到顶部", () => {
  const viewport = { width: 390, height: 844 };
  const hole = { top: 700, left: 20, width: 200, height: 60 };
  const layout = tourCardLayout({ hole, viewport, narrow: true, cardWidth: 320, cardHeight: 190, gap: 12, margin: 12 });
  assert.equal(layout.top, undefined);
  assert.ok(layout.bottom! > 0);
  const cardTop = viewport.height - layout.bottom! - 190;
  assert.ok(cardTop + 190 <= hole.top - 12);
});

test("两边都放不下时挑大的一边，并把卡片压成可滚动", () => {
  const viewport = { width: 1440, height: 300 };
  const hole = { top: 120, left: 100, width: 600, height: 60 };
  const layout = tourCardLayout({ hole, viewport, narrow: false, cardWidth: 320, cardHeight: 400, gap: 12, margin: 12 });
  // 下面剩 116、上面剩 96 → 放下面，且 maxHeight 就是下面的可用高度
  assert.equal(layout.top, hole.top + hole.height + 12);
  assert.equal(layout.maxHeight, 300 - (hole.top + hole.height) - 12 - 12);
});

test("没有目标元素时气泡居中（桌面）/ 贴底（窄屏）", () => {
  const wide = tourCardLayout({ hole: null, viewport: VIEWPORT, narrow: false, cardWidth: 320, cardHeight: 190, gap: 12, margin: 12 });
  assert.equal(wide.left, (1440 - 320) / 2);
  assert.equal(wide.top, (900 - 190) / 2);
  const narrow = tourCardLayout({ hole: null, viewport: { width: 390, height: 844 }, narrow: true, cardWidth: 320, cardHeight: 190, gap: 12, margin: 12 });
  assert.equal(narrow.left, 12);
  assert.equal(narrow.right, 12);
  assert.equal(narrow.bottom, 12);
});
