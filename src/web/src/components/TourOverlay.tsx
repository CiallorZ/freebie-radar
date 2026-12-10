import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { t } from "../lib/i18n.ts";
import { planTour, type TourCloseReason, type TourStep } from "../lib/tour.ts";
import {
  findVisibleTourTarget,
  measureTourTarget,
  sameTourRect,
  tourCardLayout,
  tourHole,
  type TourRect,
  type Viewport,
} from "../lib/tourDom.ts";

/**
 * 聚光灯导览的绘制层。
 *
 * 定位靠 `data-tour="..."` 属性而不是给每个组件传 ref：目标组件（频道条、筛选条、
 * 搜索框……）分布在不同文件里，加一个属性比把 ref 一层层传下来便宜得多，
 * 也不会把「导览」这个概念渗进业务组件。
 *
 * 遮罩用 4 块面板围出一个洞（不是 box-shadow 假洞）：box-shadow 的暗区不接收指针事件，
 * 点一下就会漏到页面上；4 块面板既给出真实的洞，又挡住洞外误触。
 *
 * **测量时机是这套东西唯一的难点**（issue #30 follow-up）：
 * - 切步时先 `scrollIntoView({ behavior: "auto" })` 立即到位再量。以前是 smooth 滚动 +
 *   立刻量一次，滚动动画的头 300–500ms 里洞一直停在旧坐标（实测偏差到过 900px），
 *   这就是「聚光灯是歪的」最直接的来源。
 * - 之后每帧量一次（rAF），并额外挂 scroll（capture，覆盖内部滚动容器）、resize、
 *   目标元素的 ResizeObserver、document.fonts.ready：任何一种布局变化都立刻重算，
 *   而不是「只在切步时算一次」。半像素内的抖动不触发重渲染（sameTourRect）。
 * - 窄屏同样挖洞；气泡按「哪边放得下放哪边」定位，永远不盖住洞。
 *
 * 计划会「长大」：首屏可能先渲染频道条、后渲染筛选条，所以打开后 2.5 秒内用
 * MutationObserver 去抖重算一次计划；空计划要量两次（rAF + 800ms）才算数，
 * 否则会误判成「没有目标」并把自动导览永久跳过。
 */

/** 打开后多久内继续观察 DOM 变化（首屏渲染延迟的窗口） */
const PLAN_WATCH_MS = 2500;
const PLAN_DEBOUNCE_MS = 200;
/** 空计划判定：rAF 量一次，再等这么久量第二次 */
const EMPTY_RECHECK_MS = 800;

const HOLE_PADDING = 8;
const CARD_WIDTH = 320;
/** 首帧还没量到卡片真实高度时用的估值（三行正文 + 按钮行） */
const CARD_HEIGHT_ESTIMATE = 190;
const GAP = 12;
const MARGIN = 12;
/** 与 Tailwind 的 sm 断点一致：窄屏不再等于「没有聚光灯」 */
const NARROW_WIDTH = 640;

export function TourOverlay({
  open,
  steps,
  onClose,
}: {
  open: boolean;
  steps: TourStep[];
  /** done = 正常关闭（写 seen）；empty = 打开后没有目标（不写 seen，只抑制本会话） */
  onClose: (reason: TourCloseReason) => void;
}) {
  const [index, setIndex] = useState(0);
  const [plan, setPlan] = useState<TourStep[]>([]);
  const [rect, setRect] = useState<TourRect | null>(null);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [viewport, setViewport] = useState<Viewport>(() => ({
    width: typeof window === "undefined" ? 0 : window.innerWidth,
    height: typeof window === "undefined" ? 0 : window.innerHeight,
  }));
  const [cardHeight, setCardHeight] = useState(CARD_HEIGHT_ESTIMATE);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const planRef = useRef<TourStep[]>([]);
  const seenPlanRef = useRef(false);
  // 步骤表的「最新值」放在 ref 里：登录态 / 管理区解锁在导览打开后才落定时 steps 会换引用，
  // 不能让 recompute 跟着换引用——那会连带重跑下面的「打开」effect，把用户重置回第 1 步。
  const stepsRef = useRef(steps);
  useEffect(() => {
    stepsRef.current = steps;
  }, [steps]);

  const recompute = useCallback(() => {
    const next = planTour(stepsRef.current, (target) => measureTourTarget(target) !== null);
    const prev = planRef.current;
    // 同一个计划就不要换引用：换引用会让下面的定位 effect 反复重跑、气泡跳来跳去
    const same = prev.length === next.length && prev.every((step, i) => step.id === next[i]?.id);
    if (!same) {
      planRef.current = next;
      setPlan(next);
    }
    if (next.length > 0) seenPlanRef.current = true;
    return next;
  }, []);

  // 打开期间步骤表变了（登录态/管理区解锁晚到）：重算计划，但不重置当前步
  useEffect(() => {
    if (!open) return;
    recompute();
  }, [open, steps, recompute]);

  const close = useCallback(
    (reason: TourCloseReason) => {
      setIndex(0);
      onClose(reason);
    },
    [onClose],
  );

  // 打开：先量一次，rAF 再量一次；800ms 后仍为空才判定「这次真的没有目标」
  useEffect(() => {
    if (!open) return;
    setIndex(0);
    setPlan([]);
    planRef.current = [];
    seenPlanRef.current = false;
    setRect(null);
    setCardHeight(CARD_HEIGHT_ESTIMATE);
    recompute();
    const raf = requestAnimationFrame(() => recompute());
    const timer = window.setTimeout(() => {
      if (seenPlanRef.current) return;
      if (recompute().length === 0) close("empty");
    }, EMPTY_RECHECK_MS);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [open, recompute, close]);

  // 首屏是分块渲染的：2.5 秒内盯着 DOM，去抖后重算计划（新出现的步骤自动补进来）
  useEffect(() => {
    if (!open) return;
    if (typeof MutationObserver === "undefined") return;
    let debounce: number | null = null;
    const schedule = () => {
      if (debounce !== null) window.clearTimeout(debounce);
      debounce = window.setTimeout(() => {
        debounce = null;
        recompute();
      }, PLAN_DEBOUNCE_MS);
    };
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    const stop = window.setTimeout(() => {
      observer.disconnect();
      if (debounce !== null) window.clearTimeout(debounce);
    }, PLAN_WATCH_MS);
    return () => {
      observer.disconnect();
      if (debounce !== null) window.clearTimeout(debounce);
      window.clearTimeout(stop);
    };
  }, [open, recompute]);

  const step = plan[Math.min(index, Math.max(0, plan.length - 1))] ?? null;
  const activeIndex = Math.min(index, Math.max(0, plan.length - 1));
  const narrow = viewport.width < NARROW_WIDTH;

  useEffect(() => {
    if (!open) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(mq.matches);
    const onChange = () => setReducedMotion(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [open]);

  // 视口尺寸：气泡落点与洞的裁剪都按它算
  useEffect(() => {
    if (!open) return;
    const onResize = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open]);

  /**
   * 切步：先把目标滚进视口（立即到位，不带动画），同一帧内量好洞的位置。
   * 用 useLayoutEffect 而不是 useEffect，是为了让「旧步骤的洞」不出现在任何一帧里。
   * 已经完整可见的目标不滚：桌面端这些入口都在首屏，每次切步都居中反而把页面晃来晃去。
   */
  useLayoutEffect(() => {
    if (!open) return;
    const target = step?.target ?? null;
    const el = findVisibleTourTarget(target);
    if (el) {
      const box = el.getBoundingClientRect();
      const needsVertical = box.top < MARGIN || box.bottom > window.innerHeight - MARGIN;
      // 移动端导航是横向滚动容器：管理区入口可能被滚出右侧，这一步得顺手把它带进来
      const needsHorizontal = box.left < MARGIN || box.right > window.innerWidth - MARGIN;
      if (needsVertical || needsHorizontal) {
        el.scrollIntoView({
          block: needsVertical ? "center" : "nearest",
          inline: needsHorizontal ? "center" : "nearest",
          behavior: "auto",
        });
      }
    }
    setRect(measureTourTarget(target));
  }, [open, step?.id, step?.target]);

  // 持续跟：每帧量一次，外加 scroll / resize / 目标尺寸 / 字体就绪四个显式信号。
  // 结果用 sameTourRect 去重，滚动时不会 60fps 重渲染整棵树。
  useEffect(() => {
    if (!open) return;
    const target = step?.target ?? null;
    let stopped = false;
    let raf = 0;
    const sync = () => {
      if (stopped) return;
      const next = measureTourTarget(target);
      setRect((prev) => (sameTourRect(prev, next) ? prev : next));
    };
    const tick = () => {
      sync();
      if (!stopped) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    window.addEventListener("scroll", sync, true);
    window.addEventListener("resize", sync);
    const el = findVisibleTourTarget(target);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    if (el) observer?.observe(el);
    // 字体/图片把布局撑开时目标会位移，而这一刻没有任何事件（以前洞就永久停在旧坐标）
    void document.fonts?.ready.then(sync).catch(() => undefined);
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", sync, true);
      window.removeEventListener("resize", sync);
      observer?.disconnect();
    };
  }, [open, step?.id, step?.target]);

  // 卡片真实高度：定位要用它判断上下哪边放得下，首帧用估值，量到后修正一次
  useLayoutEffect(() => {
    if (!open) return;
    const height = cardRef.current?.offsetHeight ?? 0;
    if (height > 0 && Math.abs(height - cardHeight) > 2) setCardHeight(height);
  }, [open, index, rect, cardHeight]);

  // 焦点进气泡：否则 Tab 会跑到背后的工作台上
  useEffect(() => {
    if (!open) return;
    cardRef.current?.focus();
  }, [open, index]);

  const move = useCallback(
    (delta: number) => {
      const next = index + delta;
      if (next < 0) return;
      if (next >= plan.length) {
        // 不能在 setIndex 的 updater 里调 close：updater 是渲染期执行的，会变成
        // 「渲染 TourOverlay 时更新 App」的 React 警告
        close("done");
        return;
      }
      setIndex(next);
    },
    [close, index, plan.length],
  );

  // Esc 跳过；Tab 锁在气泡内的可聚焦元素之间
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close("done");
        return;
      }
      if (event.key !== "Tab") return;
      const focusables = cardRef.current?.querySelectorAll<HTMLElement>("button, [href], input, [tabindex]:not([tabindex='-1'])");
      if (!focusables || focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [close, open]);

  const hole = useMemo(() => (rect ? tourHole(rect, viewport, HOLE_PADDING) : null), [rect, viewport]);
  const cardStyle = useMemo(
    () =>
      tourCardLayout({
        hole,
        viewport,
        narrow,
        cardWidth: CARD_WIDTH,
        cardHeight,
        gap: GAP,
        margin: MARGIN,
      }),
    [cardHeight, hole, narrow, viewport],
  );

  if (!open) return null;
  if (plan.length === 0) return null;

  return (
    <div className={`pointer-events-none fixed inset-0 z-[70] ${reducedMotion ? "" : "tour-fade"}`} role="presentation">
      {/* 遮罩：有洞时用 4 块面板围出来，洞里的页面保持可见（也允许用户点） */}
      {hole ? (
        <>
          <div className="pointer-events-auto fixed inset-x-0 top-0 bg-ink-950/45" style={{ height: hole.top }} aria-hidden="true" />
          <div className="pointer-events-auto fixed inset-x-0 bottom-0 bg-ink-950/45" style={{ top: hole.top + hole.height }} aria-hidden="true" />
          <div className="pointer-events-auto fixed left-0 bg-ink-950/45" style={{ top: hole.top, height: hole.height, width: hole.left }} aria-hidden="true" />
          <div className="pointer-events-auto fixed right-0 bg-ink-950/45" style={{ top: hole.top, height: hole.height, left: hole.left + hole.width }} aria-hidden="true" />
          <div
            data-tour-hole
            className={`pointer-events-none fixed rounded-lg ring-2 ring-accent ${reducedMotion ? "" : "tour-ring"}`}
            style={{ top: hole.top, left: hole.left, width: hole.width, height: hole.height }}
            aria-hidden="true"
          />
        </>
      ) : (
        <div className="pointer-events-auto fixed inset-0 bg-ink-950/45" aria-hidden="true" />
      )}

      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="tour-step-title"
        tabIndex={-1}
        data-tour-step={step?.id ?? undefined}
        className="panel pointer-events-auto fixed z-[71] space-y-2.5 overflow-y-auto p-4 shadow-xl outline-none"
        style={cardStyle}
      >
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="font-mono text-[11px] text-ink-400">
              {activeIndex + 1}/{plan.length}
            </div>
            <h2 id="tour-step-title" className="text-[14px] font-semibold text-ink-950">
              {step?.title}
            </h2>
          </div>
          <button
            type="button"
            onClick={() => close("done")}
            className="rounded p-1 text-ink-400 hover:bg-ink-100 hover:text-ink-900"
            title={t("跳过导览")}
            aria-label={t("跳过导览")}
          >
            <X size={13} />
          </button>
        </div>

        <p className="text-[12px] leading-relaxed text-ink-600">{step?.body}</p>

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <button type="button" onClick={() => close("done")} className="text-[12px] text-ink-500 hover:text-ink-900">
            {t("跳过")}
          </button>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => move(-1)}
              disabled={activeIndex === 0}
              className="inline-flex items-center gap-1 rounded-lg border border-ink-200 bg-surface px-2.5 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100 disabled:opacity-40"
            >
              <ChevronLeft size={12} /> {t("上一步")}
            </button>
            <button
              type="button"
              onClick={() => move(1)}
              className="inline-flex items-center gap-1 rounded-lg bg-solid px-2.5 py-1 text-[12px] font-medium text-on-solid hover:bg-solid-hover"
            >
              {activeIndex + 1 === plan.length ? t("完成") : t("下一步")} <ChevronRight size={12} />
            </button>
          </div>
        </div>

        {/* 屏幕阅读器播报：视觉上隐藏，但每步变化都会念出来 */}
        <p aria-live="polite" className="sr-only">
          {t("第 {n} 步，共 {total} 步：{title}", { n: activeIndex + 1, total: plan.length, title: step?.title ?? "" })}
        </p>
      </div>
    </div>
  );
}
