/**
 * [INPUT]: 依赖 @tiptap/react、markdownCodec.ts、plainTextCodec.ts、cjkLetterSpacing 与 SelectionBubbleBar.tsx
 * [OUTPUT]: 对外提供 WysiwygCanvas 组件，支持 `.md` 富文本模式与 `.txt` 网文纯文本无损直通模式，并实时上报视口行号范围
 * [POS]: src/ui/components 的主力可视化写作画布组件
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import React, { useEffect, useRef, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import { CJKLetterSpacing } from '../extensions/cjkLetterSpacing/plugin.js';
import { MarkdownImage, type MediaPreviewRuntimeContext } from '../extensions/markdownImage.js';
import { RawMarkdownBlock, RawMarkdownInline } from '../extensions/markdownPassthrough.js';
import { JapaneseRuby } from '../extensions/japaneseRuby.js';
import { ObsidianCalloutBlockquote } from '../extensions/obsidianCallout.js';
import {
  MarkdownCodeBlock,
  type MarkdownCodeBlockRuntimeContext,
} from '../extensions/markdownCodeBlock.js';
import type { MermaidVendorContext } from '../utils/mermaidRuntime.js';
import { useI18n } from '../i18n.js';
import {
  DiagramLightboxModal,
  type DiagramLightboxPayload,
} from './DiagramLightboxModal.js';
import {
  computeMarkdownSelectionLines,
  htmlToMarkdownBody,
  markdownBodyToHtml,
} from '../../shared/markdownCodec.js';
import {
  htmlToPlainTextBody,
  isPlainTextDocumentPath,
  plainTextBodyToHtml,
} from '../../shared/plainTextCodec.js';
import type {
  QuickAiActionKind,
  RefinedStyleId,
  SelectionInfo,
  TranslateTargetLang,
} from '../../shared/protocol.js';
import type { TocHeadingItem } from '../../shared/documentStatsAndToc.js';
import { SelectionBubbleBar, type SelectionBubblePosition } from './SelectionBubbleBar.js';

function extractCleanHeadingDomText(el: HTMLElement): string {
  if (!el.querySelector('rt, rp')) {
    return (el.textContent || '').replace(/\s+/g, ' ').trim();
  }
  const clone = el.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('rt, rp').forEach((n) => n.remove());
  return (clone.textContent || '').replace(/\s+/g, ' ').trim();
}

function getTopLevelHeadingNodes(pmRoot: HTMLElement): HTMLElement[] {
  return Array.from(
    pmRoot.querySelectorAll<HTMLElement>(
      ':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6'
    )
  ).filter((el) => extractCleanHeadingDomText(el).length > 0);
}

export interface TocJumpRequest {
  seq: number;
  docId: string;
  item: TocHeadingItem;
}

interface WysiwygCanvasProps {
  docId: string;
  filePath?: string | null;
  sessionId?: string;
  wsPort?: number;
  mediaToken?: string;
  wsToken?: string;
  fullMarkdown: string;
  bodyMarkdown: string;
  cjkVisualSpacing: boolean;
  tocItems?: ReadonlyArray<TocHeadingItem>;
  jumpRequest?: TocJumpRequest | null;
  onJumpHandled?: () => void;
  onActiveHeadingIndexChange?: (headingIndex: number) => void;
  onViewportRangeChange?: (fromLine: number, toLine: number) => void;
  onReadMediaFallback?: MediaPreviewRuntimeContext['fetchViaRpc'];
  onReadCanvasFallback?: MediaPreviewRuntimeContext['fetchCanvasViaRpc'];
  onReadVendorChunkFallback?: MermaidVendorContext['fetchVendorChunk'];
  onBodyChange: (nextBodyMarkdown: string) => void;
  onSelectionChange: (selection: SelectionInfo) => void;
  canPinSelection?: boolean;
  onPinSelection: (selection: SelectionInfo) => void;
  onQuickAiAction: (
    actionKind: QuickAiActionKind,
    promptPrefix: string,
    selection: SelectionInfo,
    forceNewConversation?: boolean
  ) => void;
  onRequestRefinedSelection: (
    targetLang: TranslateTargetLang,
    styleId: RefinedStyleId,
    selection: SelectionInfo,
    forceNewConversation?: boolean
  ) => void;
  onRequestNewChatAsk?: (selection: SelectionInfo) => void;
}

export const WysiwygCanvas: React.FC<WysiwygCanvasProps> = ({
  docId,
  filePath = null,
  sessionId,
  wsPort,
  mediaToken,
  wsToken,
  fullMarkdown,
  bodyMarkdown,
  cjkVisualSpacing,
  tocItems = [],
  jumpRequest = null,
  onJumpHandled,
  onActiveHeadingIndexChange,
  onViewportRangeChange,
  onReadMediaFallback,
  onReadCanvasFallback,
  onReadVendorChunkFallback,
  onBodyChange,
  onSelectionChange,
  canPinSelection = true,
  onPinSelection,
  onQuickAiAction,
  onRequestRefinedSelection,
  onRequestNewChatAsk,
}) => {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const lastJumpSeqRef = useRef<number>(jumpRequest?.seq ?? 0);
  const flashTimerRef = useRef<number | null>(null);
  const lastActiveHeadingIdxRef = useRef<number>(-999);
  const tocItemsRef = useRef<ReadonlyArray<TocHeadingItem>>(tocItems);
  tocItemsRef.current = tocItems;
  const onJumpHandledRef = useRef(onJumpHandled);
  onJumpHandledRef.current = onJumpHandled;
  const onActiveHeadingRef = useRef(onActiveHeadingIndexChange);
  onActiveHeadingRef.current = onActiveHeadingIndexChange;
  const onViewportRangeRef = useRef(onViewportRangeChange);
  onViewportRangeRef.current = onViewportRangeChange;
  const lastViewportBandRef = useRef<string>('');
  const isPlainTxt = isPlainTextDocumentPath(filePath);
  const isPlainTxtRef = useRef(isPlainTxt);
  isPlainTxtRef.current = isPlainTxt;
  const isApplyingExternal = useRef(false);
  const isComposingRef = useRef(false);
  const hasDeferredExternalRef = useRef(false);
  const latestBodyPropsRef = useRef({ docId, bodyMarkdown });
  latestBodyPropsRef.current = { docId, bodyMarkdown };
  const lastEmittedBody = useRef(bodyMarkdown);
  const lastDocId = useRef(docId);
  const fullMarkdownRef = useRef(fullMarkdown);
  fullMarkdownRef.current = fullMarkdown;
  const cjkSpacingRef = useRef(cjkVisualSpacing);
  cjkSpacingRef.current = cjkVisualSpacing;
  const { locale } = useI18n();
  const [lightboxPayload, setLightboxPayload] = useState<DiagramLightboxPayload | null>(null);
  const mediaContextRef = useRef<MediaPreviewRuntimeContext>({
    wsPort,
    mediaToken,
    wsToken,
    sessionId,
    docId,
    filePath,
    locale,
    fetchViaRpc: onReadMediaFallback,
    fetchCanvasViaRpc: onReadCanvasFallback,
    onOpenDiagramLightbox: (payload) => setLightboxPayload(payload),
  });
  mediaContextRef.current = {
    wsPort,
    mediaToken,
    wsToken,
    sessionId,
    docId,
    filePath,
    locale,
    fetchViaRpc: onReadMediaFallback,
    fetchCanvasViaRpc: onReadCanvasFallback,
    onOpenDiagramLightbox: (payload) => setLightboxPayload(payload),
  };

  const codeBlockContextRef = useRef<MarkdownCodeBlockRuntimeContext>({
    wsPort,
    mediaToken,
    wsToken,
    locale,
    fetchVendorChunk: onReadVendorChunkFallback,
    onOpenDiagramLightbox: (payload) => setLightboxPayload(payload),
  });
  codeBlockContextRef.current = {
    wsPort,
    mediaToken,
    wsToken,
    locale,
    fetchVendorChunk: onReadVendorChunkFallback,
    onOpenDiagramLightbox: (payload) => setLightboxPayload(payload),
  };

  const [bubblePos, setBubblePos] = useState<SelectionBubblePosition | null>(null);
  const [justPinned, setJustPinned] = useState(false);

  const isPointerSelectingRef = useRef(false);
  const lastEmittedEmptyRef = useRef(true);
  const pendingSelRef = useRef<{ from: number; sel: SelectionInfo } | null>(null);
  const keyboardBubbleTimerRef = useRef<number | null>(null);
  const pointerCommitRafRef = useRef<number | null>(null);
  const selKeySeqRef = useRef(0);

  const clearKeyboardBubbleTimer = () => {
    if (keyboardBubbleTimerRef.current !== null) {
      window.clearTimeout(keyboardBubbleTimerRef.current);
      keyboardBubbleTimerRef.current = null;
    }
  };

  const getStageRect = () => {
    const stageEl = wrapRef.current?.closest('.vmark-editor-stage') as HTMLElement | null;
    return stageEl?.getBoundingClientRect();
  };

  const commitBubblePosition = (
    edView: { coordsAtPos: (pos: number) => { top: number; bottom: number; left: number } },
    from: number,
    sel: SelectionInfo
  ) => {
    try {
      const coords = edView.coordsAtPos(from);
      const stageRect = getStageRect();
      const outOfView = stageRect
        ? coords.bottom < stageRect.top + 8 || coords.top > stageRect.bottom - 8
        : coords.bottom < 0 || coords.top > window.innerHeight;
      selKeySeqRef.current += 1;
      setBubblePos({
        anchorTop: coords.top,
        anchorBottom: coords.bottom,
        anchorLeft: coords.left,
        selKey: selKeySeqRef.current,
        preferCollapsed: false,
        outOfView,
        sel,
      });
    } catch {
      setBubblePos(null);
    }
  };

  const buildWysiwygSelectionInfo = (edState: {
    selection: { from: number; to: number; empty: boolean };
    doc: {
      textBetween: (f: number, t: number, sep: string) => string;
      content: { size: number };
    };
  }): { from: number; selInfo: SelectionInfo } | null => {
    const { from, to, empty } = edState.selection;
    if (empty || from === to) return null;
    const sliceText = edState.doc.textBetween(from, to, '\n').trim();
    if (!sliceText) return null;
    const docSize = Math.max(1, edState.doc.content.size);
    const approxRatio = from / docSize;
    const { fromLine, toLine } = computeMarkdownSelectionLines(
      fullMarkdownRef.current,
      sliceText,
      approxRatio
    );
    return {
      from,
      selInfo: {
        text: sliceText,
        isEmpty: false,
        fromLine,
        toLine,
        mode: 'wysiwyg',
      },
    };
  };

  const emitEmptyWysiwygSelectionIfNeeded = () => {
    if (!lastEmittedEmptyRef.current) {
      lastEmittedEmptyRef.current = true;
      onSelectionChangeRef.current({
        text: '',
        isEmpty: true,
        fromLine: 1,
        toLine: 1,
        mode: 'wysiwyg',
      });
    }
  };

  const onBodyChangeRef = useRef(onBodyChange);
  onBodyChangeRef.current = onBodyChange;
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        blockquote: false,
        codeBlock: false,
      }),
      ObsidianCalloutBlockquote,
      MarkdownCodeBlock.configure({
        getRuntimeContext: () => codeBlockContextRef.current,
      }),
      MarkdownImage.configure({
        getMediaContext: () => mediaContextRef.current,
      }),
      RawMarkdownBlock.configure({
        getMediaContext: () => mediaContextRef.current,
      }),
      RawMarkdownInline.configure({
        getMediaContext: () => mediaContextRef.current,
      }),
      JapaneseRuby,
      Table.configure({ resizable: false }),
      TableRow,
      TableHeader,
      TableCell,
      TaskList,
      TaskItem.configure({ nested: true }),
      CJKLetterSpacing.configure({ isEnabled: () => cjkSpacingRef.current }),
    ],
    content: isPlainTxt ? plainTextBodyToHtml(bodyMarkdown) : markdownBodyToHtml(bodyMarkdown),
    shouldRerenderOnTransaction: false,
    editorProps: {
      handleDOMEvents: {
        compositionstart: () => {
          isComposingRef.current = true;
          return false;
        },
        compositionend: (view) => {
          isComposingRef.current = false;
          if (hasDeferredExternalRef.current) {
            hasDeferredExternalRef.current = false;
            setTimeout(() => {
              const latest = latestBodyPropsRef.current;
              const normLatest = latest.bodyMarkdown.replace(/\r\n/g, '\n');
              const normEmitted = lastEmittedBody.current.replace(/\r\n/g, '\n');
              if (
                !view.isDestroyed &&
                !isComposingRef.current &&
                editor &&
                (lastDocId.current !== latest.docId || normLatest !== normEmitted)
              ) {
                lastDocId.current = latest.docId;
                lastEmittedBody.current = latest.bodyMarkdown;
                isApplyingExternal.current = true;
                try {
                  const nextHtml = isPlainTxtRef.current
                    ? plainTextBodyToHtml(latest.bodyMarkdown)
                    : markdownBodyToHtml(latest.bodyMarkdown);
                  editor.commands.setContent(nextHtml, {
                    emitUpdate: false,
                  });
                } finally {
                  isApplyingExternal.current = false;
                }
              }
            }, 0);
          }
          return false;
        },
      },
    },
    onUpdate: ({ editor: ed }) => {
      if (isApplyingExternal.current) return;
      const md = isPlainTxtRef.current
        ? htmlToPlainTextBody(ed.getHTML())
        : htmlToMarkdownBody(ed.getHTML());
      lastEmittedBody.current = md;
      onBodyChangeRef.current(md);
    },
    onSelectionUpdate: ({ editor: ed }) => {
      // While pointer button is held down, stay 100% silent (zero string slicing, zero line-number
      // lookup, zero React state updates); commit once cleanly on `pointerup`.
      if (isPointerSelectingRef.current) {
        clearKeyboardBubbleTimer();
        return;
      }

      const { from, to, empty } = ed.state.selection;
      if (empty || from === to) {
        clearKeyboardBubbleTimer();
        pendingSelRef.current = null;
        setBubblePos(null);
        emitEmptyWysiwygSelectionIfNeeded();
        return;
      }

      // Keyboard selection (Shift+Arrow / Cmd+A): settle before computing lines & popping bubble.
      clearKeyboardBubbleTimer();
      keyboardBubbleTimerRef.current = window.setTimeout(() => {
        keyboardBubbleTimerRef.current = null;
        if (ed.isDestroyed || isPointerSelectingRef.current) return;
        const built = buildWysiwygSelectionInfo(ed.state);
        if (!built) {
          pendingSelRef.current = null;
          setBubblePos(null);
          emitEmptyWysiwygSelectionIfNeeded();
          return;
        }
        pendingSelRef.current = { from: built.from, sel: built.selInfo };
        lastEmittedEmptyRef.current = false;
        onSelectionChangeRef.current(built.selInfo);
        setJustPinned(false);
        commitBubblePosition(ed.view, built.from, built.selInfo);
      }, 140);
    },
  });

  useEffect(() => {
    if (!editor) return;
    const docChanged = lastDocId.current !== docId;
    const normalizedIncoming = bodyMarkdown.replace(/\r\n/g, '\n');
    const normalizedLast = lastEmittedBody.current.replace(/\r\n/g, '\n');
    if (!docChanged && normalizedIncoming === normalizedLast) {
      hasDeferredExternalRef.current = false;
      return;
    }

    // Never clobber an active CJK IME composition mid-syllable!
    if (!docChanged && (isComposingRef.current || editor.view.composing)) {
      hasDeferredExternalRef.current = true;
      return;
    }

    hasDeferredExternalRef.current = false;
    lastDocId.current = docId;
    lastEmittedBody.current = bodyMarkdown;
    isApplyingExternal.current = true;
    try {
      const html = isPlainTxtRef.current
        ? plainTextBodyToHtml(bodyMarkdown)
        : markdownBodyToHtml(bodyMarkdown);
      editor.commands.setContent(html, { emitUpdate: false });
    } finally {
      isApplyingExternal.current = false;
    }
    clearKeyboardBubbleTimer();
    pendingSelRef.current = null;
    lastEmittedEmptyRef.current = true;
    setBubblePos(null);
  }, [editor, docId, bodyMarkdown]);

  // Pointer drag lifecycle: record zero selection state while dragging, commit once on pointerup
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const pmDom = editor.view.dom as HTMLElement;

    const handlePointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement | null)?.closest('.vmark-floating-drawer-anchor')) {
        return;
      }
      isPointerSelectingRef.current = true;
      clearKeyboardBubbleTimer();
      setBubblePos(null);
    };

    const handlePointerUp = () => {
      if (!isPointerSelectingRef.current) return;
      isPointerSelectingRef.current = false;
      if (pointerCommitRafRef.current !== null) {
        window.cancelAnimationFrame(pointerCommitRafRef.current);
      }
      pointerCommitRafRef.current = window.requestAnimationFrame(() => {
        pointerCommitRafRef.current = null;
        if (editor.isDestroyed) return;
        const built = buildWysiwygSelectionInfo(editor.state);
        if (!built) {
          pendingSelRef.current = null;
          setBubblePos(null);
          emitEmptyWysiwygSelectionIfNeeded();
          return;
        }
        pendingSelRef.current = { from: built.from, sel: built.selInfo };
        lastEmittedEmptyRef.current = false;
        onSelectionChangeRef.current(built.selInfo);
        setJustPinned(false);
        commitBubblePosition(editor.view, built.from, built.selInfo);
      });
    };

    pmDom.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);

    return () => {
      pmDom.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
      clearKeyboardBubbleTimer();
      if (pointerCommitRafRef.current !== null) {
        window.cancelAnimationFrame(pointerCommitRafRef.current);
        pointerCommitRafRef.current = null;
      }
    };
  }, [editor]);

  useEffect(() => {
    if (!editor) return;
    editor.view.dispatch(editor.state.tr.setMeta('cjkSpacingToggle', cjkVisualSpacing));
  }, [editor, cjkVisualSpacing]);

  useEffect(() => {
    if (!editor) return;
    const allStorage = editor.storage as unknown as Record<
      string,
      { refreshListeners?: Set<() => void> } | undefined
    >;
    for (const key of ['image', 'amarkRawBlock', 'amarkRawInline', 'codeBlock']) {
      const listeners = allStorage[key]?.refreshListeners;
      if (listeners) {
        for (const fn of listeners) {
          fn();
        }
      }
    }
  }, [editor, docId, filePath, sessionId, wsPort, mediaToken, wsToken, locale]);

  // Zero-keystroke-cost viewport active heading tracker (rAF-throttled passive scroll)
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const wrapEl = wrapRef.current;
    const stageEl = wrapEl?.closest('.vmark-editor-stage') as HTMLElement | null;
    if (!stageEl) return;

    let rafId: number | null = null;
    const evaluateActiveHeading = () => {
      rafId = null;
      if (editor.isDestroyed) return;
      const pmDom = editor.view.dom as HTMLElement;
      const headings = getTopLevelHeadingNodes(pmDom);
      if (headings.length === 0) {
        if (lastActiveHeadingIdxRef.current !== -1) {
          lastActiveHeadingIdxRef.current = -1;
          onActiveHeadingRef.current?.(-1);
        }
        return;
      }
      const threshold = stageEl.getBoundingClientRect().top + 76;
      let domActiveIdx = -1;
      for (let i = 0; i < headings.length; i++) {
        if (headings[i].getBoundingClientRect().top <= threshold) {
          domActiveIdx = i;
        } else {
          break;
        }
      }

      let activeIdx = domActiveIdx;
      const knownToc = tocItemsRef.current;
      if (domActiveIdx >= 0 && knownToc.length > 0) {
        const domEl = headings[domActiveIdx];
        const domText = extractCleanHeadingDomText(domEl);
        const domTag = domEl.tagName;
        if (
          knownToc[domActiveIdx] &&
          `H${knownToc[domActiveIdx].level}` === domTag &&
          knownToc[domActiveIdx].text === domText
        ) {
          activeIdx = domActiveIdx;
        } else {
          // Two-way occurrence-aware match when intermediate blocks shifted indices
          let sameCountUpToDom = 0;
          for (let j = 0; j <= domActiveIdx; j++) {
            if (headings[j].tagName === domTag && extractCleanHeadingDomText(headings[j]) === domText) {
              sameCountUpToDom += 1;
            }
          }
          let seenInToc = 0;
          let matchedTocIdx = -1;
          for (let t = 0; t < knownToc.length; t++) {
            if (`H${knownToc[t].level}` === domTag && knownToc[t].text === domText) {
              seenInToc += 1;
              matchedTocIdx = t;
              if (seenInToc === sameCountUpToDom) break;
            }
          }
          if (matchedTocIdx >= 0) {
            activeIdx = matchedTocIdx;
          }
        }
      }

      if (activeIdx !== lastActiveHeadingIdxRef.current) {
        lastActiveHeadingIdxRef.current = activeIdx;
        onActiveHeadingRef.current?.(activeIdx);
      }
    };

    const syncBubbleOnScroll = () => {
      if (editor.isDestroyed || isPointerSelectingRef.current) return;
      const latest = pendingSelRef.current;
      if (!latest || latest.sel.isEmpty) return;
      const { from, to, empty } = editor.state.selection;
      if (empty || from === to) return;
      try {
        const coords = editor.view.coordsAtPos(from);
        const stageRect = getStageRect();
        const outOfView = stageRect
          ? coords.bottom < stageRect.top + 8 || coords.top > stageRect.bottom - 8
          : coords.bottom < 0 || coords.top > window.innerHeight;
        setBubblePos((prev) =>
          prev
            ? {
                ...prev,
                anchorTop: coords.top,
                anchorBottom: coords.bottom,
                anchorLeft: coords.left,
                preferCollapsed: true,
                outOfView,
              }
            : null
        );
      } catch {
        // Ignore transient layout mismatches during rapid scroll
      }
    };

    const evaluateViewportLines = () => {
      if (!onViewportRangeRef.current) return;
      const rawText = fullMarkdownRef.current || '';
      const totalLines = Math.max(1, rawText.split('\n').length);
      const maxScroll = Math.max(1, stageEl.scrollHeight - stageEl.clientHeight);
      const topRatio = Math.max(0, Math.min(1, stageEl.scrollTop / maxScroll));
      const visibleRatio = Math.min(1, stageEl.clientHeight / Math.max(1, stageEl.scrollHeight));
      const estSpan = Math.max(12, Math.min(80, Math.round(totalLines * visibleRatio)));
      const fromLine = Math.max(1, Math.min(totalLines, Math.floor(topRatio * Math.max(0, totalLines - estSpan)) + 1));
      const toLine = Math.min(totalLines, fromLine + estSpan - 1);
      const bandKey = `${fromLine}-${toLine}`;
      if (bandKey !== lastViewportBandRef.current) {
        lastViewportBandRef.current = bandKey;
        onViewportRangeRef.current(fromLine, toLine);
      }
    };

    const onScroll = () => {
      if (rafId === null) {
        rafId = window.requestAnimationFrame(() => {
          evaluateActiveHeading();
          evaluateViewportLines();
          syncBubbleOnScroll();
        });
      }
    };

    stageEl.addEventListener('scroll', onScroll, { passive: true });
    lastActiveHeadingIdxRef.current = -999;
    lastViewportBandRef.current = '';
    rafId = window.requestAnimationFrame(() => {
      evaluateActiveHeading();
      evaluateViewportLines();
    });

    return () => {
      stageEl.removeEventListener('scroll', onScroll);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [editor, docId]);

  // Imperative TOC heading jump with smooth scroll + temporary highlight flash
  useEffect(() => {
    if (!jumpRequest || jumpRequest.seq === lastJumpSeqRef.current) return;
    if (jumpRequest.docId !== docId) {
      lastJumpSeqRef.current = jumpRequest.seq;
      onJumpHandledRef.current?.();
      return;
    }
    if (!editor || editor.isDestroyed) return;
    lastJumpSeqRef.current = jumpRequest.seq;

    const pmDom = editor.view.dom as HTMLElement;
    const topHeadings = getTopLevelHeadingNodes(pmDom);
    const wantedText = jumpRequest.item.text.replace(/\s+/g, ' ').trim();
    const wantedTag = `H${jumpRequest.item.level}`;

    let targetEl: HTMLElement | undefined = topHeadings[jumpRequest.item.headingIndex];
    if (
      !targetEl ||
      targetEl.tagName !== wantedTag ||
      (wantedText && extractCleanHeadingDomText(targetEl) !== wantedText)
    ) {
      const knownToc = tocItemsRef.current;
      let targetOccurrence = 1;
      if (knownToc.length > 0) {
        let count = 0;
        const limit = Math.min(jumpRequest.item.headingIndex, knownToc.length - 1);
        for (let k = 0; k <= limit; k++) {
          if (`H${knownToc[k].level}` === wantedTag && knownToc[k].text === wantedText) {
            count += 1;
          }
        }
        if (count > 0) targetOccurrence = count;
      }
      const matchingTop = topHeadings.filter(
        (el) => el.tagName === wantedTag && extractCleanHeadingDomText(el) === wantedText
      );
      const exactNth = matchingTop[Math.min(targetOccurrence - 1, Math.max(0, matchingTop.length - 1))];
      const anyHeading =
        exactNth ??
        Array.from(pmDom.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')).find(
          (el) => extractCleanHeadingDomText(el) === wantedText
        );
      targetEl = anyHeading ?? targetEl;
    }

    onJumpHandledRef.current?.();
    if (!targetEl) return;

    const stageEl = targetEl.closest('.vmark-editor-stage') as HTMLElement | null;
    if (stageEl) {
      const stageRect = stageEl.getBoundingClientRect();
      const targetRect = targetEl.getBoundingClientRect();
      const nextTop = Math.max(0, stageEl.scrollTop + (targetRect.top - stageRect.top) - 18);
      stageEl.scrollTo({ top: nextTop, behavior: 'smooth' });
    } else {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    try {
      const pos = editor.view.posAtDOM(targetEl, 0);
      editor.chain().setTextSelection(pos).focus(undefined, { scrollIntoView: false }).run();
    } catch {
      editor.commands.focus(undefined, { scrollIntoView: false });
    }

    pmDom.querySelectorAll('.vmark-toc-flash').forEach((el) => el.classList.remove('vmark-toc-flash'));
    targetEl.classList.add('vmark-toc-flash');
    if (flashTimerRef.current !== null) {
      window.clearTimeout(flashTimerRef.current);
    }
    flashTimerRef.current = window.setTimeout(() => {
      targetEl?.classList.remove('vmark-toc-flash');
      flashTimerRef.current = null;
    }, 1100);

    lastActiveHeadingIdxRef.current = jumpRequest.item.headingIndex;
    onActiveHeadingRef.current?.(jumpRequest.item.headingIndex);
  }, [editor, jumpRequest]);

  useEffect(() => {
    setLightboxPayload(null);
  }, [docId]);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
      }
    };
  }, []);

  return (
    <div ref={wrapRef} className="vmark-wysiwyg-wrap tiptap-editor">
      <EditorContent editor={editor} />
      {bubblePos && (
        <SelectionBubbleBar
          position={bubblePos}
          justPinned={justPinned}
          canPin={canPinSelection}
          onPin={() => {
            onPinSelection(bubblePos.sel);
            setJustPinned(true);
          }}
          onAiAction={onQuickAiAction}
          onRequestRefinedSelection={onRequestRefinedSelection}
          onRequestNewChatAsk={onRequestNewChatAsk}
        />
      )}
      <DiagramLightboxModal
        payload={lightboxPayload}
        onClose={() => setLightboxPayload(null)}
      />
    </div>
  );
};
