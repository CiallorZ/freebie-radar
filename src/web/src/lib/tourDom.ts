/**
 * 导览的 DOM 工具（浏览器侧）：找目标、量矩形，以及把矩形换算成「洞 + 气泡」的纯函数。
 *
 * 放在单独文件里，是因为 App（自动开始前等首个目标出现）和 TourOverlay（挖洞定位）
 * 都要用；lib/tour.ts 保持纯函数，node:test 才能不引 jsdom 直接测判定逻辑。
 * 下面 `tourHole` / `tourCardLayout` / `sameTourRect` 不碰 DOM，可以在 node:test 里直接断言
 * 「洞套住目标」「气泡不盖住洞」这些几何不变量。
 */

export type TourRect = { top: number; left: number; width: number; height: number };
export type TourHole = { top: number; left: number; width: number; height: number };
export type Viewport = { width: number; height: number };

/** 元素存在但被 display:none 或尺寸为 0，也算「不在场」 */
const MIN_SIZE = 4;

/** 矩形去重阈值：小于半像素的变化看不出来，不用为它重渲染一次 */
const RECT_EPSILON = 0.5;

/**
 * 同一个 `data-tour` 可能出现多个（桌面/移动两套壳，或「桌面筛选条 / 移动筛选按钮」这种
 * 同一步的两个落点）：取第一个**可见**的。`visibility:hidden` 的元素也有尺寸，要单独排掉。
 */
export function findVisibleTourTarget(target: string | null): HTMLElement | null {
  if (!target) return null;
  for (const el of document.querySelectorAll<HTMLElement>(`[data-tour="${target}"]`)) {
    if (isMeasurable(el)) return el;
  }
  return null;
}

function isMeasurable(el: HTMLElement): boolean {
  const box = el.getBoundingClientRect();
  if (box.width < MIN_SIZE || box.height < MIN_SIZE) return false;
  // display:none 的盒子尺寸就是 0，上面已经排掉；这里再排一次 visibility:hidden
  return window.getComputedStyle(el).visibility !== "hidden";
}

export function measureTourTarget(target: string | null): TourRect | null {
  const el = findVisibleTourTarget(target);
  if (!el) return null;
  const box = el.getBoundingClientRect();
  return { top: box.top, left: box.left, width: box.width, height: box.height };
}

/** 页面上有没有任何一个看得见的 `[data-tour]`：自动开始要等它出现，再量位置 */
export function anyVisibleTourTarget(): boolean {
  for (const el of document.querySelectorAll<HTMLElement>("[data-tour]")) {
    if (isMeasurable(el)) return true;
  }
  return false;
}

/** 两次测量是否「看起来一样」：半像素内的抖动不触发重渲染 */
export function sameTourRect(a: TourRect | null, b: TourRect | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    Math.abs(a.top - b.top) < RECT_EPSILON &&
    Math.abs(a.left - b.left) < RECT_EPSILON &&
    Math.abs(a.width - b.width) < RECT_EPSILON &&
    Math.abs(a.height - b.height) < RECT_EPSILON
  );
}

/**
 * 目标矩形 → 洞：四周各留 `padding`，再裁进视口。
 * 目标被视口切掉一半时洞跟着被裁（而不是画到屏幕外），因为遮罩块是按视口坐标铺的。
 */
export function tourHole(rect: TourRect, viewport: Viewport, padding: number): TourHole {
  const top = Math.max(0, Math.round(rect.top - padding));
  const left = Math.max(0, Math.round(rect.left - padding));
  const right = Math.min(viewport.width, Math.round(rect.left + rect.width + padding));
  const bottom = Math.min(viewport.height, Math.round(rect.top + rect.height + padding));
  return { top, left, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

export type TourCardLayout = {
  position: "fixed";
  top?: number;
  bottom?: number;
  left: number;
  right?: number;
  width?: number;
  maxHeight: number;
};

/**
 * 气泡落点：永远不盖住洞。
 *
 * - 上下哪边能放下卡片就放哪边；两边都放不下时退到空间大的那边，并把它压成可滚动
 *   （`maxHeight` 正好是那侧的可用高度）。
 * - 窄屏仍然左右留 12 边距贴边（不固定宽度），但同样按上面的规则上下翻转；
 *   以前窄屏直接贴底，正好盖住洞，等于没有聚光灯。
 */
export function tourCardLayout(input: {
  hole: TourHole | null;
  viewport: Viewport;
  narrow: boolean;
  cardWidth: number;
  /** 卡片实测高度（首帧还没量到时用估值） */
  cardHeight: number;
  gap: number;
  margin: number;
}): TourCardLayout {
  const { hole, viewport, narrow, cardWidth, cardHeight, gap, margin } = input;
  const width = Math.min(cardWidth, Math.max(0, viewport.width - margin * 2));
  const horizontal: Pick<TourCardLayout, "left" | "right" | "width"> = narrow
    ? { left: margin, right: margin }
    : {
        left: Math.round(
          hole ? Math.min(Math.max(margin, hole.left), viewport.width - width - margin) : (viewport.width - width) / 2,
        ),
        width,
      };

  if (!hole) {
    return {
      position: "fixed",
      ...horizontal,
      ...(narrow
        ? { bottom: margin }
        : { top: Math.round(Math.max(margin, (viewport.height - cardHeight) / 2)) }),
      maxHeight: Math.max(0, viewport.height - margin * 2),
    };
  }

  const spaceBelow = viewport.height - (hole.top + hole.height) - gap - margin;
  const spaceAbove = hole.top - gap - margin;
  const fitsBelow = spaceBelow >= cardHeight;
  const fitsAbove = spaceAbove >= cardHeight;
  // 两边都放得下时优先放下面（读起来是「先看高亮，再看说明」）；都放不下就挑大的一边
  const below = fitsBelow || (!fitsAbove && spaceBelow >= spaceAbove);
  return {
    position: "fixed",
    ...horizontal,
    ...(below
      ? { top: Math.max(margin, hole.top + hole.height + gap) }
      : { bottom: Math.max(margin, viewport.height - hole.top + gap) }),
    maxHeight: Math.max(96, below ? spaceBelow : spaceAbove),
  };
}
