/**
 * [INPUT]: 依赖 react、react-dom、lucide-react、i18n.tsx 与 JsonCanvasPreview.tsx
 * [OUTPUT]: 对外提供 DiagramLightboxModal 全屏缩放灯箱组件与 prepareLightboxSvg（Mermaid SVG 尺寸规范化与 ID 去重）
 * [POS]: src/ui/components 的图表放大全览弹窗，避免百分比宽度的 Mermaid SVG 在 Flex 容器中塌缩为 0×0 并隔离同页 SVG ID
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Maximize2, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react';
import { useI18n } from '../i18n.js';
import { JsonCanvasSurface, type JsonCanvasLightboxData } from './JsonCanvasPreview.js';

export interface DiagramLightboxPayload {
  title?: string;
  svgHtml?: string;
  canvasData?: JsonCanvasLightboxData;
  rawSource?: string;
}

export interface PreparedLightboxSvg {
  html: string;
  width: number | null;
  height: number | null;
}

interface DiagramLightboxModalProps {
  payload: DiagramLightboxPayload | null;
  onClose: () => void;
}

const clampScale = (next: number) => Math.min(6, Math.max(0.25, Number(next.toFixed(2))));

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parsePositivePx(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.endsWith('%')) return null;
  const num = Number.parseFloat(trimmed);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/**
 * Normalize Mermaid / inline SVG markup for standalone lightbox rendering:
 * 1. Extract intrinsic dimensions from `viewBox` (falling back to numeric `width`/`height`) so
 *    `width="100%"` SVGs never collapse to 0×0 inside a shrink-to-fit Flex container.
 * 2. Rewrite root SVG `width`/`height` attributes and strip conflicting inline `max-width`/`width`/`height`.
 * 3. Suffix the root SVG `id` prefix with `_lb` so `<style>` and `url(#...)` markers never collide
 *    with the live diagram card still mounted in the editor behind the modal.
 */
export function prepareLightboxSvg(rawSvgHtml: string): PreparedLightboxSvg {
  const trimmed = String(rawSvgHtml || '').trim();
  if (!trimmed) {
    return { html: '', width: null, height: null };
  }

  const openTagMatch = /<svg\b([^>]*)>/i.exec(trimmed);
  if (!openTagMatch) {
    return { html: trimmed, width: null, height: null };
  }

  const openTagFull = openTagMatch[0];
  let attrs = openTagMatch[1] ?? '';

  let width: number | null = null;
  let height: number | null = null;

  const viewBoxMatch = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(attrs);
  if (viewBoxMatch) {
    const parts = viewBoxMatch[1]
      .trim()
      .split(/[\s,]+/)
      .map((n) => Number.parseFloat(n));
    if (parts.length === 4 && Number.isFinite(parts[2]) && parts[2] > 0 && Number.isFinite(parts[3]) && parts[3] > 0) {
      width = parts[2];
      height = parts[3];
    }
  }

  if (width === null || height === null) {
    const attrW = /\bwidth\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    const attrH = /\bheight\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    width = width ?? parsePositivePx(attrW);
    height = height ?? parsePositivePx(attrH);
  }

  // Strip percentage or fixed size attributes & inline sizing styles so the lightbox container owns layout
  attrs = attrs.replace(/\s+\b(?:width|height)\s*=\s*["'][^"']*["']/gi, '');
  attrs = attrs.replace(/\bstyle\s*=\s*(["'])([\s\S]*?)\1/gi, (_m, quote: string, styleBody: string) => {
    const cleaned = styleBody
      .split(';')
      .map((decl) => decl.trim())
      .filter((decl) => decl && !/^(?:max-width|min-width|width|max-height|min-height|height)\s*:/i.test(decl))
      .join('; ');
    return cleaned ? `style=${quote}${cleaned}${quote}` : '';
  });

  if (width !== null && height !== null) {
    attrs = `${attrs} width="${Number(width.toFixed(2))}" height="${Number(height.toFixed(2))}"`;
  }

  let normalized = `${trimmed.slice(0, openTagMatch.index)}<svg${attrs}>${trimmed.slice(
    openTagMatch.index + openTagFull.length
  )}`;

  const rootId = /\bid\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]?.trim();
  if (rootId) {
    const scopedId = `${rootId}_lb`;
    const idRefRe = new RegExp(`(id=["']|#)${escapeRegExp(rootId)}(?=[\\s"'),.:;\\{\\[>_-]|$)`, 'g');
    normalized = normalized.replace(idRefRe, `$1${scopedId}`);
  }

  return { html: normalized, width, height };
}

export const DiagramLightboxModal: React.FC<DiagramLightboxModalProps> = ({
  payload,
  onClose,
}) => {
  const { m } = useI18n();
  const [scale, setScale] = useState(1);
  const [copied, setCopied] = useState(false);
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>(() => ({
    width: typeof window !== 'undefined' ? Math.min(1120, Math.max(320, window.innerWidth - 40)) : 960,
    height: typeof window !== 'undefined' ? Math.min(720, Math.max(240, window.innerHeight * 0.78)) : 600,
  }));

  const preparedSvg = useMemo(
    () => (payload?.svgHtml && !payload.canvasData ? prepareLightboxSvg(payload.svgHtml) : null),
    [payload?.svgHtml, payload?.canvasData]
  );

  const svgFrameStyle = useMemo<React.CSSProperties | undefined>(() => {
    if (!preparedSvg) return undefined;
    if (preparedSvg.width && preparedSvg.height) {
      const availW = Math.max(240, viewportSize.width - 48);
      const availH = Math.max(180, viewportSize.height - 48);
      const fit = Math.min(availW / preparedSvg.width, availH / preparedSvg.height, 1);
      return {
        width: `${Math.max(1, Math.round(preparedSvg.width * fit))}px`,
        height: `${Math.max(1, Math.round(preparedSvg.height * fit))}px`,
      };
    }
    return {
      width: `${Math.max(240, Math.min(960, viewportSize.width - 48))}px`,
      height: `${Math.max(180, Math.min(540, viewportSize.height - 48))}px`,
    };
  }, [preparedSvg, viewportSize.width, viewportSize.height]);

  const backdropRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const prevFocusedRef = useRef<HTMLElement | null>(null);
  const scaleRef = useRef(1);
  const offsetRef = useRef({ x: 0, y: 0 });
  const rafRef = useRef<number | null>(null);
  const dragStateRef = useRef<{
    dragging: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  }>({ dragging: false, pointerId: -1, startX: 0, startY: 0, origX: 0, origY: 0 });

  const syncCanvasTransform = useCallback((nextScale: number, nextX: number, nextY: number) => {
    const el = canvasRef.current;
    if (!el) return;
    el.style.transform = `translate3d(${nextX}px, ${nextY}px, 0) scale(${nextScale})`;
  }, []);

  const applyScaleAndOffset = useCallback(
    (nextScale: number, nextOffset?: { x: number; y: number }) => {
      const clamped = clampScale(nextScale);
      scaleRef.current = clamped;
      if (nextOffset) {
        offsetRef.current = nextOffset;
      }
      setScale(clamped);
      syncCanvasTransform(clamped, offsetRef.current.x, offsetRef.current.y);
    },
    [syncCanvasTransform]
  );

  // Reset transform & capture keyboard focus so Space/Arrows/+/- never leak into ProseMirror behind the modal
  useEffect(() => {
    if (!payload) return;
    prevFocusedRef.current =
      typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    scaleRef.current = 1;
    offsetRef.current = { x: 0, y: 0 };
    setScale(1);
    setCopied(false);

    const focusTimer = window.setTimeout(() => {
      syncCanvasTransform(1, 0, 0);
      backdropRef.current?.focus({ preventScroll: true });
    }, 0);

    return () => {
      window.clearTimeout(focusTimer);
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      try {
        prevFocusedRef.current?.focus?.({ preventScroll: true });
      } catch {
        // ignore focus restore failure
      }
    };
  }, [payload?.svgHtml, payload?.canvasData, Boolean(payload), syncCanvasTransform]);

  // Escape & keyboard +/- zoom inside lightbox
  useEffect(() => {
    if (!payload) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        applyScaleAndOffset(scaleRef.current + 0.25);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        applyScaleAndOffset(scaleRef.current - 0.25);
      } else if (e.key === '0' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        applyScaleAndOffset(1, { x: 0, y: 0 });
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [payload, onClose, applyScaleAndOffset]);

  // Native `{ passive: false }` wheel listener to zoom without scrolling `.vmark-editor-stage` or warning in console
  useEffect(() => {
    const vp = viewportRef.current;
    if (!payload || !vp) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const delta = e.deltaY < 0 ? 0.15 : -0.15;
      applyScaleAndOffset(scaleRef.current + delta);
    };
    vp.addEventListener('wheel', onWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onWheel);
  }, [payload, applyScaleAndOffset]);

  // Keep lightbox SVG frame fitted to actual viewport dimensions (prevents 0×0 Flex collapse & handles window resize)
  useEffect(() => {
    const vp = viewportRef.current;
    if (!payload || !vp) return;
    const syncViewportSize = () => {
      const w = vp.clientWidth;
      const h = vp.clientHeight;
      if (w > 0 && h > 0) {
        setViewportSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
      }
    };
    syncViewportSize();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncViewportSize);
    ro.observe(vp);
    return () => ro.disconnect();
  }, [payload]);

  if (!payload || typeof document === 'undefined') return null;

  const handleCopy = () => {
    if (!payload.rawSource) return;
    try {
      void navigator.clipboard?.writeText(payload.rawSource);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      // clipboard optional
    }
  };

  const modalContent = (
    <div
      ref={backdropRef}
      tabIndex={-1}
      className="vmark-modal-backdrop vmark-diagram-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={payload.title || m.diagram.lightboxTitle}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="vmark-diagram-lightbox-card">
        <div className="vmark-diagram-lightbox-bar">
          <div className="vmark-diagram-lightbox-title">
            <Maximize2 size={13} />
            <span>{payload.title || m.diagram.lightboxTitle}</span>
          </div>
          <div className="vmark-diagram-lightbox-controls">
            <button
              type="button"
              className="vmark-btn"
              onClick={() => applyScaleAndOffset(scaleRef.current - 0.25)}
              title={m.diagram.zoomOutTip}
            >
              <ZoomOut size={12} />
            </button>
            <button
              type="button"
              className="vmark-btn"
              style={{ minWidth: 48, justifyContent: 'center', fontFamily: 'var(--font-mono)' }}
              onClick={() => applyScaleAndOffset(1, { x: 0, y: 0 })}
              title={m.diagram.zoomResetTip}
            >
              <span>{Math.round(scale * 100)}%</span>
            </button>
            <button
              type="button"
              className="vmark-btn"
              onClick={() => applyScaleAndOffset(scaleRef.current + 0.25)}
              title={m.diagram.zoomInTip}
            >
              <ZoomIn size={12} />
            </button>
            <button
              type="button"
              className="vmark-btn"
              onClick={() => applyScaleAndOffset(1, { x: 0, y: 0 })}
              title={m.diagram.zoomResetTip}
            >
              <RotateCcw size={12} />
            </button>
            {payload.rawSource && (
              <button type="button" className="vmark-btn" onClick={handleCopy}>
                {copied ? <Check size={12} /> : <Copy size={12} />}
                <span>{copied ? m.diagram.copiedBtn : m.diagram.copyBtn}</span>
              </button>
            )}
            <button
              type="button"
              className="vmark-btn"
              onClick={onClose}
              aria-label={m.diagram.closeBtn}
            >
              <X size={13} />
            </button>
          </div>
        </div>

        <div
          ref={viewportRef}
          className="vmark-diagram-lightbox-viewport"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            dragStateRef.current = {
              dragging: true,
              pointerId: e.pointerId,
              startX: e.clientX,
              startY: e.clientY,
              origX: offsetRef.current.x,
              origY: offsetRef.current.y,
            };
            canvasRef.current?.classList.add('is-dragging');
            try {
              (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
            } catch {
              // synthetic events in JSDOM may not implement setPointerCapture
            }
          }}
          onPointerMove={(e) => {
            const st = dragStateRef.current;
            if (!st.dragging) return;
            const nextX = st.origX + (e.clientX - st.startX);
            const nextY = st.origY + (e.clientY - st.startY);
            offsetRef.current = { x: nextX, y: nextY };
            if (rafRef.current === null) {
              rafRef.current = window.requestAnimationFrame(() => {
                rafRef.current = null;
                syncCanvasTransform(
                  scaleRef.current,
                  offsetRef.current.x,
                  offsetRef.current.y
                );
              });
            }
          }}
          onPointerUp={(e) => {
            if (!dragStateRef.current.dragging) return;
            dragStateRef.current.dragging = false;
            canvasRef.current?.classList.remove('is-dragging');
            try {
              (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
            } catch {
              // ignore
            }
          }}
          onPointerCancel={() => {
            dragStateRef.current.dragging = false;
            canvasRef.current?.classList.remove('is-dragging');
          }}
        >
          <div
            ref={canvasRef}
            className="vmark-diagram-lightbox-canvas"
            style={{
              transform: 'translate3d(0px, 0px, 0) scale(1)',
            }}
          >
            {payload.canvasData ? (
              <JsonCanvasSurface data={payload.canvasData} />
            ) : (
              <div
                className="vmark-diagram-lightbox-svg-frame"
                style={svgFrameStyle}
                dangerouslySetInnerHTML={{ __html: preparedSvg?.html ?? '' }}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
};
