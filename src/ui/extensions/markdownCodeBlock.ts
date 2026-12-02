/**
 * [INPUT]: 依赖 @tiptap/core、@tiptap/starter-kit、@tiptap/pm/state、i18n 与 mermaidRuntime.ts
 * [OUTPUT]: 对外提供 MarkdownCodeBlock TipTap 节点扩展（普通代码、ASCII 框图与双模 Mermaid 卡片及灯箱触发）
 * [POS]: src/ui/extensions 的代码块渲染扩展，驱动 Mermaid SVG 实时预览、源码折叠与双击/按钮放大灯箱
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import type { AnyExtension, Node as TiptapNode } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { NodeSelection, Plugin, TextSelection } from '@tiptap/pm/state';
import type { LocaleId } from '../../shared/protocol.js';
import { getMessages } from '../../shared/i18n/index.js';
import {
  getActiveDocumentTheme,
  renderMermaidDiagram,
  type MermaidVendorContext,
} from '../utils/mermaidRuntime.js';

export interface MarkdownCodeBlockRuntimeContext extends MermaidVendorContext {
  locale?: LocaleId;
  onOpenDiagramLightbox?: (payload: {
    title?: string;
    svgHtml: string;
    rawSource?: string;
  }) => void;
}

export interface MarkdownCodeBlockOptions {
  languageClassPrefix: string;
  exitOnTripleEnter: boolean;
  exitOnArrowDown: boolean;
  defaultLanguage: string | null | undefined;
  enableTabIndentation: boolean;
  tabSize: number;
  HTMLAttributes: Record<string, unknown>;
  getRuntimeContext?: () => MarkdownCodeBlockRuntimeContext;
}

export interface MarkdownCodeBlockStorage {
  refreshListeners: Set<() => void>;
}

const BOX_DRAWING_CHAR_RE = /[\u2500-\u259F]/;
const ASCII_BOX_PATTERN_RE = /\+-[-+]{2,}\+[\s\S]*\|/;
const EXPLICIT_DIAGRAM_LANGS = new Set(['ascii', 'diagram', 'box', 'tree', 'art']);

const mermaidCardRevealSourceHooks = new WeakMap<HTMLElement, () => void>();

/**
 * Detect whether a plain fenced code block is an ASCII / Unicode Box-Drawing diagram
 * so we can lock compact seamless `line-height` and non-wrapping monospace alignment.
 */
export function isBoxDrawingCodeBlock(language: string | null | undefined, codeText: string): boolean {
  const normLang = String(language || '')
    .trim()
    .toLowerCase();
  if (EXPLICIT_DIAGRAM_LANGS.has(normLang)) return true;
  if (BOX_DRAWING_CHAR_RE.test(codeText)) return true;
  if (
    (!normLang || normLang === 'text' || normLang === 'txt' || normLang === 'plaintext') &&
    ASCII_BOX_PATTERN_RE.test(codeText)
  ) {
    return true;
  }
  return false;
}

function getStarterKitBaseCodeBlock(): TiptapNode<MarkdownCodeBlockOptions, MarkdownCodeBlockStorage> {
  const configured = StarterKit.configure({});
  const addExts = configured.config.addExtensions as (() => AnyExtension[]) | undefined;
  const list = addExts ? addExts.call(configured) : [];
  const found = list.find((ext) => ext.name === 'codeBlock') as
    | TiptapNode<MarkdownCodeBlockOptions, MarkdownCodeBlockStorage>
    | undefined;
  if (!found) {
    throw new Error('StarterKit base codeBlock extension not found');
  }
  return found;
}

const BaseCodeBlock = getStarterKitBaseCodeBlock();

const CODE_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>';
const ZOOM_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/></svg>';
const COPY_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';

function isMermaidCodeBlockNode(pmNode: { type?: { name?: string }; attrs?: Record<string, unknown> } | null | undefined): boolean {
  if (!pmNode || pmNode.type?.name !== 'codeBlock') return false;
  return (
    String(pmNode.attrs?.language ?? '')
      .trim()
      .toLowerCase() === 'mermaid'
  );
}

export const MarkdownCodeBlock = BaseCodeBlock.extend<
  MarkdownCodeBlockOptions,
  MarkdownCodeBlockStorage
>({
  selectable: true,

  addOptions() {
    const parentOpts = this.parent?.() ?? {
      languageClassPrefix: 'language-',
      exitOnTripleEnter: true,
      exitOnArrowDown: true,
      defaultLanguage: null,
      enableTabIndentation: true,
      tabSize: 2,
      HTMLAttributes: {},
    };
    return {
      ...parentOpts,
      enableTabIndentation: true,
      tabSize: 2,
      getRuntimeContext: undefined,
    };
  },

  addStorage() {
    return {
      refreshListeners: new Set<() => void>(),
    };
  },

  addKeyboardShortcuts() {
    const parentShortcuts = this.parent?.() ?? {};

    return {
      ...parentShortcuts,

      // P1-1 Guard: When cursor is at the start of a block right below a COLLAPSED Mermaid card,
      // select the Mermaid card as a `NodeSelection` instead of silently sucking prose into hidden Mermaid code!
      Backspace: (props) => {
        const { state, view } = props.editor;
        const { selection } = state;
        if (
          selection.empty &&
          selection instanceof TextSelection &&
          selection.$from.parentOffset === 0 &&
          selection.$from.depth >= 1
        ) {
          const $before = state.doc.resolve(selection.$from.before(selection.$from.depth));
          const prevNode = $before.nodeBefore;
          if (isMermaidCodeBlockNode(prevNode) && prevNode) {
            const mermaidPos = $before.pos - prevNode.nodeSize;
            const cardDom = view.nodeDOM(mermaidPos) as HTMLElement | null;
            const isSourceCollapsed = !cardDom || cardDom.dataset?.sourceOpen !== 'true';
            if (isSourceCollapsed) {
              view.dispatch(
                state.tr.setSelection(NodeSelection.create(state.doc, mermaidPos)).scrollIntoView()
              );
              return true;
            }
          }
        }
        return parentShortcuts.Backspace ? parentShortcuts.Backspace(props) : false;
      },

      // Symmetric P1-1 Guard: When cursor is at the end of a block right above a COLLAPSED Mermaid card,
      // select the Mermaid card instead of `joinForward` pulling raw Mermaid source into the paragraph!
      Delete: (props) => {
        const { state, view } = props.editor;
        const { selection } = state;
        if (
          selection.empty &&
          selection instanceof TextSelection &&
          selection.$to.parentOffset === selection.$to.parent.content.size &&
          selection.$to.depth >= 1
        ) {
          const $after = state.doc.resolve(selection.$to.after(selection.$to.depth));
          const nextNode = $after.nodeAfter;
          if (isMermaidCodeBlockNode(nextNode)) {
            const mermaidPos = $after.pos;
            const cardDom = view.nodeDOM(mermaidPos) as HTMLElement | null;
            const isSourceCollapsed = !cardDom || cardDom.dataset?.sourceOpen !== 'true';
            if (isSourceCollapsed) {
              view.dispatch(
                state.tr.setSelection(NodeSelection.create(state.doc, mermaidPos)).scrollIntoView()
              );
              return true;
            }
          }
        }
        return parentShortcuts.Delete ? parentShortcuts.Delete(props) : false;
      },

      // P1-3: Multi-line safe 2-space Tab indent (never overwrites selected lines!)
      Tab: ({ editor }) => {
        const { state, view } = editor;
        const { selection } = state;
        if (
          !(selection instanceof TextSelection) ||
          !selection.$from.sameParent(selection.$to) ||
          selection.$from.parent.type.name !== 'codeBlock'
        ) {
          return false;
        }
        const indent = ' '.repeat(this.options.tabSize || 2);
        if (selection.empty) {
          view.dispatch(state.tr.insertText(indent, selection.from, selection.to).scrollIntoView());
          return true;
        }
        const blockStart = selection.$from.start();
        const text = selection.$from.parent.textContent;
        const fromOff = selection.from - blockStart;
        const rawToOff = selection.to - blockStart;
        const toOff = rawToOff > fromOff && text[rawToOff - 1] === '\n' ? rawToOff - 1 : rawToOff;
        const lineStartOff = fromOff === 0 ? 0 : text.lastIndexOf('\n', fromOff - 1) + 1;
        const segment = text.slice(lineStartOff, toOff);
        const lines = segment.split('\n');
        const replaced = lines.map((l) => `${indent}${l}`).join('\n');
        const tr = state.tr.insertText(replaced, blockStart + lineStartOff, blockStart + toOff);
        const newFrom = blockStart + fromOff + indent.length;
        const newTo =
          blockStart +
          rawToOff +
          lines.length * indent.length;
        tr.setSelection(TextSelection.create(tr.doc, newFrom, newTo));
        view.dispatch(tr.scrollIntoView());
        return true;
      },

      'Shift-Tab': ({ editor }) => {
        const { state, view } = editor;
        const { selection } = state;
        if (
          !(selection instanceof TextSelection) ||
          !selection.$from.sameParent(selection.$to) ||
          selection.$from.parent.type.name !== 'codeBlock'
        ) {
          return false;
        }
        const tabSize = this.options.tabSize || 2;
        const blockStart = selection.$from.start();
        const text = selection.$from.parent.textContent;
        const fromOff = selection.from - blockStart;
        const rawToOff = selection.to - blockStart;
        const toOff = rawToOff > fromOff && text[rawToOff - 1] === '\n' ? rawToOff - 1 : rawToOff;
        const lineStartOff = fromOff === 0 ? 0 : text.lastIndexOf('\n', fromOff - 1) + 1;
        const lineEndNl = text.indexOf('\n', toOff);
        const segEndOff = lineEndNl === -1 ? text.length : lineEndNl;
        const segment = text.slice(lineStartOff, segEndOff);
        const stripRe = new RegExp(`^(?:\\t| {1,${tabSize}})`);
        let removedFirst = 0;
        let removedTotal = 0;
        const outdented = segment
          .split('\n')
          .map((line, idx) => {
            const m = stripRe.exec(line);
            const count = m ? m[0].length : 0;
            if (idx === 0) removedFirst = count;
            removedTotal += count;
            return count > 0 ? line.slice(count) : line;
          })
          .join('\n');
        if (removedTotal === 0) return true;
        const tr = state.tr.insertText(outdented, blockStart + lineStartOff, blockStart + segEndOff);
        const nextFrom = Math.max(blockStart + lineStartOff, selection.from - removedFirst);
        const nextTo = Math.max(nextFrom, selection.to - removedTotal);
        tr.setSelection(TextSelection.create(tr.doc, nextFrom, nextTo));
        view.dispatch(tr.scrollIntoView());
        return true;
      },
    };
  },

  addProseMirrorPlugins() {
    const parentPlugins = this.parent?.() ?? [];
    // If keyboard arrow navigation ever places a TextSelection inside a collapsed Mermaid block,
    // automatically reveal its source panel so the caret is never trapped in `display: none`.
    const revealOnCursorEnterPlugin = new Plugin({
      view() {
        return {
          update(view, prevState) {
            if (view.state.selection.eq(prevState.selection)) return;
            const sel = view.state.selection;
            if (!(sel instanceof TextSelection)) return;
            const $from = sel.$from;
            if ($from.depth < 1 || !isMermaidCodeBlockNode($from.parent)) return;
            const mermaidPos = $from.before($from.depth);
            const cardDom = view.nodeDOM(mermaidPos) as HTMLElement | null;
            if (cardDom && cardDom.dataset?.sourceOpen !== 'true') {
              mermaidCardRevealSourceHooks.get(cardDom)?.();
            }
          },
        };
      },
    });
    return [...parentPlugins, revealOnCursorEnterPlugin];
  },

  addNodeView() {
    return ({ node }) => {
      const lang = String(node.attrs.language ?? '')
        .trim()
        .toLowerCase();

      // 1. Standard / ASCII Box-Drawing Code Block
      if (lang !== 'mermaid') {
        let currentPlainNode = node;
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        if (node.attrs.language) {
          code.className = `language-${String(node.attrs.language)}`;
        }
        pre.appendChild(code);

        const syncBoxDrawing = () => {
          const isDiagram = isBoxDrawingCodeBlock(
            currentPlainNode.attrs.language as string | null,
            currentPlainNode.textContent
          );
          pre.classList.toggle('is-box-diagram', isDiagram);
          if (isDiagram) {
            pre.dataset.boxDiagram = 'true';
          } else {
            delete pre.dataset.boxDiagram;
          }
        };
        syncBoxDrawing();

        return {
          dom: pre,
          contentDOM: code,
          update: (updated) => {
            if (updated.type !== currentPlainNode.type) return false;
            const nextLang = String(updated.attrs.language ?? '')
              .trim()
              .toLowerCase();
            if (nextLang === 'mermaid') return false;
            currentPlainNode = updated;
            code.className = updated.attrs.language
              ? `language-${String(updated.attrs.language)}`
              : '';
            syncBoxDrawing();
            return true;
          },
        };
      }

      // 2. Dual-Mode Mermaid Diagram Card (Visual SVG + Live Editable Source + Lightbox Zoom)
      let currentNode = node;
      let destroyed = false;
      let showSource = false;
      let latestSvgHtml = '';
      let latestSvgCode = '';
      let lastRenderSig = '';
      let renderReqSeq = 0;
      let debounceTimer: number | null = null;
      let copyResetTimer: number | null = null;

      const dom = document.createElement('div');
      dom.className = 'vmark-mermaid-card';
      dom.dataset.sourceOpen = 'false';

      const toolbar = document.createElement('div');
      toolbar.className = 'vmark-mermaid-toolbar';
      toolbar.contentEditable = 'false';

      const badge = document.createElement('span');
      badge.className = 'vmark-mermaid-badge';

      const actions = document.createElement('div');
      actions.className = 'vmark-mermaid-actions';

      const sourceBtn = document.createElement('button');
      sourceBtn.type = 'button';
      sourceBtn.className = 'vmark-mermaid-btn';
      sourceBtn.addEventListener('mousedown', (e) => e.preventDefault());

      const zoomBtn = document.createElement('button');
      zoomBtn.type = 'button';
      zoomBtn.className = 'vmark-mermaid-btn';
      zoomBtn.addEventListener('mousedown', (e) => e.preventDefault());

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'vmark-mermaid-btn';
      copyBtn.addEventListener('mousedown', (e) => e.preventDefault());

      actions.appendChild(sourceBtn);
      actions.appendChild(zoomBtn);
      actions.appendChild(copyBtn);
      toolbar.appendChild(badge);
      toolbar.appendChild(actions);

      const errorBar = document.createElement('div');
      errorBar.className = 'vmark-mermaid-error';
      errorBar.contentEditable = 'false';
      errorBar.style.display = 'none';

      const stage = document.createElement('div');
      stage.className = 'vmark-mermaid-stage';
      stage.contentEditable = 'false';

      const sourcePre = document.createElement('pre');
      sourcePre.className = 'vmark-mermaid-source';
      const codeEl = document.createElement('code');
      codeEl.className = 'language-mermaid';
      sourcePre.appendChild(codeEl);

      dom.appendChild(toolbar);
      dom.appendChild(errorBar);
      dom.appendChild(stage);
      dom.appendChild(sourcePre);

      const getDict = () => getMessages(this.options.getRuntimeContext?.()?.locale);

      const syncToolbarLabels = (copied = false) => {
        const d = getDict().diagram;
        badge.textContent = d.mermaidBadge;
        sourceBtn.innerHTML = `${CODE_ICON_SVG}<span>${
          showSource ? d.hideSourceBtn : d.editSourceBtn
        }</span>`;
        sourceBtn.classList.toggle('is-active', showSource);
        zoomBtn.innerHTML = `${ZOOM_ICON_SVG}<span>${d.zoomBtn}</span>`;
        zoomBtn.disabled = !latestSvgHtml;
        if (latestSvgHtml) {
          stage.title = d.lightboxTitle;
        } else {
          stage.removeAttribute('title');
        }
        copyBtn.innerHTML = `${COPY_ICON_SVG}<span>${copied ? d.copiedBtn : d.copyBtn}</span>`;
      };

      const setSourceExpanded = (expanded: boolean) => {
        showSource = expanded;
        dom.dataset.sourceOpen = expanded ? 'true' : 'false';
        syncToolbarLabels();
      };

      mermaidCardRevealSourceHooks.set(dom, () => setSourceExpanded(true));

      const openLightbox = () => {
        if (!latestSvgHtml) return;
        const ctx = this.options.getRuntimeContext?.();
        ctx?.onOpenDiagramLightbox?.({
          title: getDict().diagram.mermaidBadge,
          svgHtml: latestSvgHtml,
          rawSource: latestSvgCode || currentNode.textContent,
        });
      };

      sourceBtn.addEventListener('click', () => {
        setSourceExpanded(!showSource);
      });

      zoomBtn.addEventListener('click', openLightbox);
      stage.addEventListener('dblclick', openLightbox);

      copyBtn.addEventListener('click', () => {
        try {
          void navigator.clipboard?.writeText(currentNode.textContent);
          syncToolbarLabels(true);
          if (copyResetTimer !== null) window.clearTimeout(copyResetTimer);
          copyResetTimer = window.setTimeout(() => {
            if (!destroyed) syncToolbarLabels(false);
          }, 1400);
        } catch {
          // clipboard optional
        }
      });

      const runRender = async () => {
        if (destroyed) return;
        const codeText = currentNode.textContent;
        const theme = getActiveDocumentTheme();
        const ctx = this.options.getRuntimeContext?.();
        const sig = `${theme}|${ctx?.wsPort ?? 0}|${codeText}`;
        if (sig === lastRenderSig) return;
        lastRenderSig = sig;
        const reqId = ++renderReqSeq;

        if (!codeText.trim()) {
          latestSvgHtml = '';
          latestSvgCode = '';
          stage.innerHTML = '';
          errorBar.style.display = 'none';
          setSourceExpanded(true);
          return;
        }

        if (!latestSvgHtml) {
          stage.innerHTML = `<div class="vmark-mermaid-loading">${getDict().diagram.loadingHint}</div>`;
        }

        const res = await renderMermaidDiagram(
          codeText,
          theme,
          ctx,
          () => destroyed || reqId !== renderReqSeq
        );

        if (destroyed || reqId !== renderReqSeq) {
          return;
        }

        if (res.ok) {
          latestSvgHtml = res.svg;
          latestSvgCode = codeText;
          stage.innerHTML = res.svg;
          errorBar.style.display = 'none';
          errorBar.textContent = '';
          syncToolbarLabels();
          return;
        }

        if (res.kind === 'stale') {
          return;
        }

        // Transient load/timeout errors clear `lastRenderSig` so subsequent context updates or retries can re-run!
        if (res.kind === 'engine_unavailable' || res.kind === 'timeout') {
          lastRenderSig = '';
        }

        const d = getDict().diagram;
        errorBar.textContent =
          res.kind === 'engine_unavailable'
            ? `ℹ️ ${d.engineReloadHint}`
            : `⚠️ ${d.syntaxErrorPrefix}${res.error}`;
        errorBar.style.display = 'block';

        // Only keep the previous good SVG if the user is actively typing inside this block's open source editor!
        const activelyEditingThisBlock =
          showSource && typeof document !== 'undefined' && codeEl.contains(document.activeElement);
        if (!activelyEditingThisBlock || !latestSvgHtml) {
          latestSvgHtml = '';
          latestSvgCode = '';
          stage.innerHTML = '';
          setSourceExpanded(true);
        } else {
          syncToolbarLabels();
        }
      };

      const scheduleRender = (immediate = false) => {
        if (debounceTimer !== null) {
          window.clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        if (immediate) {
          void runRender();
        } else {
          debounceTimer = window.setTimeout(() => {
            debounceTimer = null;
            void runRender();
          }, 280);
        }
      };

      const onExternalRefresh = () => {
        syncToolbarLabels();
        scheduleRender(true);
      };

      let themeObserver: MutationObserver | null = null;
      if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
        themeObserver = new MutationObserver(() => {
          scheduleRender(true);
        });
        themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['data-theme'],
        });
      }

      syncToolbarLabels();
      scheduleRender(true);
      this.storage.refreshListeners.add(onExternalRefresh);

      return {
        dom,
        contentDOM: codeEl,
        update: (updated) => {
          if (updated.type !== currentNode.type) return false;
          const nextLang = String(updated.attrs.language ?? '')
            .trim()
            .toLowerCase();
          if (nextLang !== 'mermaid') return false;
          const textChanged = updated.textContent !== currentNode.textContent;
          currentNode = updated;
          if (textChanged) {
            const activelyEditingThisBlock =
              showSource &&
              typeof document !== 'undefined' &&
              codeEl.contains(document.activeElement);
            if (!activelyEditingThisBlock) {
              // External `setContent` or `amark_edit` inserted/replaced block: purge stale SVG & sourceOpen state!
              latestSvgHtml = '';
              latestSvgCode = '';
              lastRenderSig = '';
              stage.innerHTML = '';
              errorBar.style.display = 'none';
              setSourceExpanded(false);
              scheduleRender(true);
            } else {
              scheduleRender(false);
            }
          }
          return true;
        },
        stopEvent: (event) => {
          const target = event.target as globalThis.Node | null;
          if (!target) return false;
          // Let ProseMirror handle all events inside `codeEl` (source editor);
          // block mouse/drag/pointer events on the visual toolbar & SVG stage from mutating ProseMirror selection/slices!
          if (codeEl.contains(target)) return false;
          if (
            event.type.startsWith('mouse') ||
            event.type.startsWith('pointer') ||
            event.type.startsWith('drag') ||
            event.type === 'click' ||
            event.type === 'dblclick'
          ) {
            return true;
          }
          return false;
        },
        ignoreMutation: (mutation) => {
          return !codeEl.contains(mutation.target);
        },
        destroy: () => {
          destroyed = true;
          renderReqSeq += 1;
          mermaidCardRevealSourceHooks.delete(dom);
          this.storage.refreshListeners.delete(onExternalRefresh);
          themeObserver?.disconnect();
          if (debounceTimer !== null) window.clearTimeout(debounceTimer);
          if (copyResetTimer !== null) window.clearTimeout(copyResetTimer);
        },
      };
    };
  },
});
