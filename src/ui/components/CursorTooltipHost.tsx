/**
 * [INPUT]: 依赖 react 与 react-dom，监听全窗口 hover 事件接管原生 title 属性
 * [OUTPUT]: 对外提供 CursorTooltipHost 与 computeCursorTooltipPosition，实现零延迟跟随鼠标的说明气泡
 * [POS]: src/ui/components 的全局悬浮提示宿主，挂载于 main.tsx 根节点
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

export interface CursorTipCoords {
  x: number;
  y: number;
}

const TIP_PAD = 8;
const TIP_OFFSET_X = 14;
const TIP_OFFSET_Y = 16;
const TIP_FLIP_GAP_X = 10;
const TIP_FLIP_GAP_Y = 12;

/**
 * Pure viewport-clamped cursor tooltip positioning helper.
 * Places the tooltip below-right of the pointer by default, flips left/above when hitting
 * viewport edges (common in narrow side panes), and clamps inside `[pad, viewport - size - pad]`.
 */
export function computeCursorTooltipPosition(
  cx: number,
  cy: number,
  tipW: number,
  tipH: number,
  viewportW: number,
  viewportH: number
): CursorTipCoords {
  const safeW = Math.max(0, tipW);
  const safeH = Math.max(0, tipH);
  const maxX = Math.max(TIP_PAD, viewportW - safeW - TIP_PAD);
  const maxY = Math.max(TIP_PAD, viewportH - safeH - TIP_PAD);

  let x = cx + TIP_OFFSET_X;
  if (x + safeW + TIP_PAD > viewportW) {
    const flippedX = cx - safeW - TIP_FLIP_GAP_X;
    x = flippedX >= TIP_PAD ? flippedX : maxX;
  }
  x = Math.min(Math.max(TIP_PAD, x), maxX);

  let y = cy + TIP_OFFSET_Y;
  if (y + safeH + TIP_PAD > viewportH) {
    const flippedY = cy - safeH - TIP_FLIP_GAP_Y;
    y = flippedY >= TIP_PAD ? flippedY : maxY;
  }
  y = Math.min(Math.max(TIP_PAD, y), maxY);

  return { x: Math.round(x), y: Math.round(y) };
}

function findTipAnchor(start: EventTarget | null, tipEl: HTMLElement | null): HTMLElement | null {
  let node: Element | null =
    start instanceof Element
      ? start
      : start && typeof (start as Node).parentElement !== 'undefined'
        ? (start as Node).parentElement
        : null;

  while (node && node !== document.body && node !== document.documentElement) {
    if (tipEl && node === tipEl) return null;
    if (node instanceof HTMLElement) {
      if (node.dataset.amarkTipSkip === 'true') return null;
      const explicitTip = node.dataset.amarkTip?.trim();
      const rawTitle = node.getAttribute('title')?.trim();
      const stashedTitle = node.dataset.amarkStashedTitle?.trim();
      if (explicitTip || rawTitle || stashedTitle) {
        return node;
      }
    }
    node = node.parentElement;
  }
  return null;
}

function stashNativeTitle(el: HTMLElement): string {
  const freshTitle = el.getAttribute('title');
  if (freshTitle !== null) {
    const trimmed = freshTitle.trim();
    if (trimmed) {
      el.dataset.amarkStashedTitle = trimmed;
    } else {
      delete el.dataset.amarkStashedTitle;
    }
    el.removeAttribute('title');
  }
  return el.dataset.amarkTip?.trim() || el.dataset.amarkStashedTitle?.trim() || '';
}

function restoreNativeTitle(el: HTMLElement | null): void {
  if (!el) return;
  const stashed = el.dataset.amarkStashedTitle;
  if (stashed !== undefined) {
    if (el.isConnected && !el.hasAttribute('title')) {
      el.setAttribute('title', stashed);
    }
    delete el.dataset.amarkStashedTitle;
  }
}

/**
 * Global zero-delay, zero-animation, cursor-following explanation tooltip host.
 *
 * Transparently intercepts native HTML `title` (and explicit `data-amark-tip`) attributes across
 * all Amark surfaces (SelectionBubbleBar, TopToolbar, EditorStatusBar, SettingsPanel, WorkspaceHome,
 * TocOutlinePanel, Modals, and TipTap NodeViews), suppresses Chromium/Electron's slow/flaky OS
 * tooltip popup while hovering, and restores `title` cleanly on leave to keep React DOM in sync.
 */
export const CursorTooltipHost: React.FC = () => {
  const tipRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let activeAnchor: HTMLElement | null = null;
    let activeText = '';
    let visible = false;
    let cachedW = 220;
    let cachedH = 34;

    const placeAt = (cx: number, cy: number) => {
      const tip = tipRef.current;
      if (!tip || !visible) return;
      const { x, y } = computeCursorTooltipPosition(
        cx,
        cy,
        cachedW,
        cachedH,
        window.innerWidth || 800,
        window.innerHeight || 600
      );
      tip.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    };

    const hideTip = () => {
      if (activeAnchor) {
        restoreNativeTitle(activeAnchor);
        activeAnchor = null;
      }
      activeText = '';
      if (!visible) return;
      visible = false;
      const tip = tipRef.current;
      if (tip && tip.style.display !== 'none') {
        tip.style.display = 'none';
      }
    };

    const showForAnchor = (anchor: HTMLElement, cx: number, cy: number) => {
      const tip = tipRef.current;
      if (!tip) return;

      if (activeAnchor && activeAnchor !== anchor) {
        restoreNativeTitle(activeAnchor);
      }
      activeAnchor = anchor;

      const text = stashNativeTitle(anchor);
      if (!text) {
        hideTip();
        return;
      }

      const textChanged = text !== activeText;
      if (textChanged || !visible) {
        activeText = text;
        tip.textContent = text;
        if (!visible) {
          tip.style.display = 'block';
          visible = true;
        }
        // Measure only when showing or text changes — 0 layout reads during mousemove
        cachedW = tip.offsetWidth || Math.min(280, text.length * 12 + 20);
        cachedH = tip.offsetHeight || 32;
      }
      placeAt(cx, cy);
    };

    const handlePointer = (ev: MouseEvent) => {
      // Never pop tooltips while user is dragging to highlight text or holding mouse buttons
      if (ev.buttons && ev.buttons !== 0) {
        if (visible) hideTip();
        return;
      }

      const anchor = findTipAnchor(ev.target, tipRef.current);
      if (!anchor) {
        if (visible || activeAnchor) hideTip();
        return;
      }

      if (anchor === activeAnchor && visible) {
        // Check if React updated the `title` prop while the cursor stayed on the same button
        if (anchor.hasAttribute('title') || (anchor.dataset.amarkTip?.trim() || '') !== activeText && anchor.dataset.amarkTip) {
          showForAnchor(anchor, ev.clientX, ev.clientY);
          return;
        }
        placeAt(ev.clientX, ev.clientY);
        return;
      }

      showForAnchor(anchor, ev.clientX, ev.clientY);
    };

    const handleKeyDown = () => {
      if (visible) hideTip();
    };

    const handleVisibility = () => {
      if (document.hidden && visible) hideTip();
    };

    document.addEventListener('pointerover', handlePointer, { passive: true });
    document.addEventListener('pointermove', handlePointer, { passive: true });
    document.addEventListener('mouseover', handlePointer, { passive: true });
    document.addEventListener('mousemove', handlePointer, { passive: true });
    document.addEventListener('pointerdown', hideTip, { capture: true, passive: true });
    document.addEventListener('mousedown', hideTip, { capture: true, passive: true });
    document.addEventListener('keydown', handleKeyDown, true);
    document.documentElement.addEventListener('pointerleave', hideTip, { passive: true });
    document.documentElement.addEventListener('mouseleave', hideTip, { passive: true });
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('scroll', hideTip, { capture: true, passive: true });
    window.addEventListener('wheel', hideTip, { capture: true, passive: true });
    window.addEventListener('resize', hideTip, { passive: true });
    window.addEventListener('blur', hideTip);

    return () => {
      hideTip();
      document.removeEventListener('pointerover', handlePointer);
      document.removeEventListener('pointermove', handlePointer);
      document.removeEventListener('mouseover', handlePointer);
      document.removeEventListener('mousemove', handlePointer);
      document.removeEventListener('pointerdown', hideTip, true);
      document.removeEventListener('mousedown', hideTip, true);
      document.removeEventListener('keydown', handleKeyDown, true);
      document.documentElement.removeEventListener('pointerleave', hideTip);
      document.documentElement.removeEventListener('mouseleave', hideTip);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('scroll', hideTip, true);
      window.removeEventListener('wheel', hideTip, true);
      window.removeEventListener('resize', hideTip);
      window.removeEventListener('blur', hideTip);
    };
  }, []);

  if (typeof document === 'undefined' || !document.body) {
    return null;
  }

  return createPortal(
    <div
      ref={tipRef}
      id="vmark-cursor-tip"
      className="vmark-cursor-tip"
      role="tooltip"
      aria-hidden="true"
      style={{ display: 'none' }}
    />,
    document.body
  );
};
