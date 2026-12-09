/**
 * 导览的 DOM 工具（浏览器侧）：找目标、量矩形。
 *
 * 放在单独文件里，是因为 App（自动开始前等首个目标出现）和 TourOverlay（挖洞定位）
 * 都要用；lib/tour.ts 保持纯函数，node:test 才能不引 jsdom 直接测判定逻辑。
 */

export type TourRect = { top: number; left: number; width: number; height: number };

/** 元素存在但被 display:none 或尺寸为 0，也算「不在场」 */
const MIN_SIZE = 4;

/**
 * 同一个 `data-tour` 可能出现多个（桌面/移动两套壳）：取第一个**可见**的。
 */
export function findVisibleTourTarget(target: string | null): HTMLElement | null {
  if (!target) return null;
  for (const el of document.querySelectorAll<HTMLElement>(`[data-tour="${target}"]`)) {
    const box = el.getBoundingClientRect();
    if (box.width >= MIN_SIZE && box.height >= MIN_SIZE) return el;
  }
  return null;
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
    const box = el.getBoundingClientRect();
    if (box.width >= MIN_SIZE && box.height >= MIN_SIZE) return true;
  }
  return false;
}
