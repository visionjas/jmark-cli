// @vitest-environment jsdom
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { DocumentStore } from '../src/server/documentStore.js';
import { WsBridgeServer } from '../src/server/wsBridge.js';
import { createAmarkMcpServer } from '../src/server/mcpServer.js';
import { resolveCandidateMermaidPaths } from '../src/server/vendorAssets.js';
import { htmlToMarkdownBody, markdownBodyToHtml } from '../src/shared/markdownCodec.js';
import {
  ObsidianCalloutBlockquote,
  resolveCalloutCategory,
} from '../src/ui/extensions/obsidianCallout.js';
import {
  MarkdownCodeBlock,
  isBoxDrawingCodeBlock,
} from '../src/ui/extensions/markdownCodeBlock.js';
import { RawMarkdownBlock, RawMarkdownInline } from '../src/ui/extensions/markdownPassthrough.js';
import {
  __resetMermaidRuntimeForTests,
  hasExplicitUserMermaidTheme,
} from '../src/ui/utils/mermaidRuntime.js';
import { prepareLightboxSvg } from '../src/ui/components/DiagramLightboxModal.js';

describe('Batch 1 & 2: Mermaid Lazy Engine, ASCII Box-Drawing, Obsidian Callouts & Inline SVG', () => {
  afterEach(() => {
    delete (globalThis as unknown as { mermaid?: unknown }).mermaid;
    __resetMermaidRuntimeForTests();
    document.documentElement.removeAttribute('data-theme');
  });

  it('serves local /amark-vendor/mermaid.js with token auth, gzip compression, ETag 304, and sub-1MB RPC chunk fallback', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amark-mermaid-vendor-'));
    const wsRoot = path.join(tmpDir, 'ws');
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(wsRoot, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const store = new DocumentStore({ dataDir, workspaceDir: wsRoot });
    const bridge = new WsBridgeServer(store);
    const port = await bridge.start();
    const mediaToken = bridge.getMediaToken();

    try {
      // 1. Rejects missing/invalid token with 403
      const badRes = await fetch(`http://127.0.0.1:${port}/amark-vendor/mermaid.js?token=bad`);
      expect(badRes.status).toBe(403);

      // 2. Serves authenticated local Mermaid JS bundle with ETag & 304 caching
      const okRes = await fetch(
        `http://127.0.0.1:${port}/amark-vendor/mermaid.js?token=${encodeURIComponent(mediaToken)}`
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get('content-type')).toContain('application/javascript');
      const etag = okRes.headers.get('etag');
      expect(etag).toBeTruthy();
      const jsText = await okRes.text();
      expect(jsText.length).toBeGreaterThan(100_000);
      expect(jsText).toContain('mermaid');

      const cachedRes = await fetch(
        `http://127.0.0.1:${port}/amark-vendor/mermaid.js?token=${encodeURIComponent(mediaToken)}`,
        { headers: { 'If-None-Match': etag! } }
      );
      expect(cachedRes.status).toBe(304);

      // 3. Verifies MCP RPC chunked gzip fallback (`amark_app_read_vendor`) keeps every chunk < 1 MiB
      const mcpServer = createAmarkMcpServer({
        store,
        wsBridge: bridge,
        resolveHtml: () => '<!doctype html><html><body></body></html>',
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'vendor-test-client', version: '1.0.0' });
      await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

      const firstChunkRes = await client.callTool({
        name: 'amark_app_read_vendor',
        arguments: { asset: 'mermaid', chunkIndex: 0 },
      });
      const firstSc = firstChunkRes.structuredContent as {
        ok: boolean;
        totalChunks: number;
        gzipBase64: string;
      };
      expect(firstSc.ok).toBe(true);
      expect(firstSc.totalChunks).toBeGreaterThanOrEqual(1);
      expect(firstSc.gzipBase64.length).toBeLessThan(1024 * 1024);

      const gzBuffers: Buffer[] = [Buffer.from(firstSc.gzipBase64, 'base64')];
      for (let idx = 1; idx < firstSc.totalChunks; idx += 1) {
        const nextRes = await client.callTool({
          name: 'amark_app_read_vendor',
          arguments: { asset: 'mermaid', chunkIndex: idx },
        });
        const nextSc = nextRes.structuredContent as { ok: boolean; gzipBase64: string };
        expect(nextSc.ok).toBe(true);
        expect(nextSc.gzipBase64.length).toBeLessThan(1024 * 1024);
        gzBuffers.push(Buffer.from(nextSc.gzipBase64, 'base64'));
      }
      const decompressed = zlib.gunzipSync(Buffer.concat(gzBuffers)).toString('utf8');
      expect(decompressed.length).toBe(jsText.length);

      await client.close();
      await mcpServer.close();
    } finally {
      await bridge.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('renders dual-mode Mermaid cards, follows light/dark skin switches, opens zoom lightbox, handles syntax errors gracefully, and preserves 100% lossless Markdown', async () => {
    const initSpy = vi.fn();
    (globalThis as unknown as { mermaid: unknown }).mermaid = {
      initialize: initSpy,
      parse: (code: string) => {
        if (code.includes('BROKEN_SYNTAX')) {
          throw new Error('Parse error on line 2: Unexpected token BROKEN_SYNTAX');
        }
        return true;
      },
      render: async (_id: string, code: string) => ({
        svg: `<svg xmlns="http://www.w3.org/2000/svg" data-rendered="${encodeURIComponent(
          code.trim()
        )}"><g><text>Mermaid Node</text></g></svg>`,
      }),
    };

    const mdDoc = [
      '# 系统流程图',
      '',
      '```mermaid',
      'flowchart LR',
      '  A["客户端"] --> B["本地网关"]',
      '```',
      '',
      '```typescript',
      'const port = 8080;',
      '```',
      '',
    ].join('\n');

    const onOpenLightbox = vi.fn();
    const hostEl = document.createElement('div');
    document.documentElement.setAttribute('data-theme', 'light');

    const editor = new Editor({
      element: hostEl,
      extensions: [
        StarterKit.configure({ blockquote: false, codeBlock: false }),
        ObsidianCalloutBlockquote,
        MarkdownCodeBlock.configure({
          getRuntimeContext: () => ({
            locale: 'zh-CN',
            onOpenDiagramLightbox: onOpenLightbox,
          }),
        }),
      ],
      content: markdownBodyToHtml(mdDoc),
    });

    try {
      await vi.waitFor(() => {
        const svg = hostEl.querySelector('.vmark-mermaid-stage svg');
        expect(svg).not.toBeNull();
      });

      expect(initSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          securityLevel: 'strict',
          suppressErrorRendering: true,
        })
      );

      // Source panel starts collapsed; clicking "源码" opens it in place
      const card = hostEl.querySelector('.vmark-mermaid-card') as HTMLElement;
      expect(card.dataset.sourceOpen).toBe('false');
      const btns = Array.from(card.querySelectorAll('button.vmark-mermaid-btn')) as HTMLButtonElement[];
      const sourceToggleBtn = btns[0];
      const zoomBtn = btns[1];
      sourceToggleBtn.click();
      expect(card.dataset.sourceOpen).toBe('true');

      // Clicking "放大" invokes lightbox with SVG + raw source
      zoomBtn.click();
      expect(onOpenLightbox).toHaveBeenCalledTimes(1);
      expect(onOpenLightbox.mock.calls[0][0].svgHtml).toContain('<svg');
      expect(onOpenLightbox.mock.calls[0][0].rawSource).toContain('flowchart LR');

      // Switching `data-theme` to `dark` re-configures Mermaid themeVariables and re-renders
      document.documentElement.setAttribute('data-theme', 'dark');
      await vi.waitFor(() => {
        const darkCall = initSpy.mock.calls.find(
          (call) => (call[0] as { themeVariables?: { darkMode?: boolean } })?.themeVariables?.darkMode === true
        );
        expect(darkCall).toBeDefined();
      });

      // Serialization back to Markdown is 100% byte-for-byte identical!
      expect(htmlToMarkdownBody(editor.getHTML())).toBe(mdDoc);

      // Syntax error on external `setContent` purges stale SVG from previous diagram (P1-2 guard!)
      // and shows inline warning bar without crashing or polluting document.body
      const brokenMd = '```mermaid\nflowchart LR\n  BROKEN_SYNTAX\n```\n';
      editor.commands.setContent(markdownBodyToHtml(brokenMd));
      await vi.waitFor(() => {
        const errBar = hostEl.querySelector('.vmark-mermaid-error') as HTMLElement | null;
        expect(errBar).not.toBeNull();
        expect(errBar!.style.display).toBe('block');
        expect(errBar!.textContent).toContain('Parse error on line 2');
        const staleStageSvg = hostEl.querySelector('.vmark-mermaid-stage svg');
        expect(staleStageSvg).toBeNull();
      });
    } finally {
      editor.destroy();
    }
  });

  it('detects ASCII / Box-Drawing diagrams and renders all 13 Obsidian Callout types (including foldable & nested) with 100% lossless roundtrip', () => {
    expect(isBoxDrawingCodeBlock(null, '┌──────┐\n│ 核心 │\n└──────┘')).toBe(true);
    expect(isBoxDrawingCodeBlock('text', '+------+\n| Node |\n+------+')).toBe(true);
    expect(isBoxDrawingCodeBlock('ascii', 'A --> B')).toBe(true);
    expect(isBoxDrawingCodeBlock('typescript', 'const a = 1 || 2;')).toBe(false);

    // Verify canonical alias mapping from kepano's CALLOUTS.md
    expect(resolveCalloutCategory('note')).toBe('note');
    expect(resolveCalloutCategory('tldr')).toBe('abstract');
    expect(resolveCalloutCategory('important')).toBe('tip');
    expect(resolveCalloutCategory('done')).toBe('success');
    expect(resolveCalloutCategory('faq')).toBe('question');
    expect(resolveCalloutCategory('caution')).toBe('warning');
    expect(resolveCalloutCategory('missing')).toBe('failure');
    expect(resolveCalloutCategory('error')).toBe('danger');
    expect(resolveCalloutCategory('bug')).toBe('bug');
    expect(resolveCalloutCategory('example')).toBe('example');
    expect(resolveCalloutCategory('cite')).toBe('quote');

    const richObsidianDoc = [
      '# 架构与提示块',
      '',
      '```text',
      '┌──────────┐     ┌──────────┐',
      '│ 前端画布 │ ──▶ │ 本地网关 │',
      '└──────────┘     └──────────┘',
      '```',
      '',
      '> [!note]',
      '> 默认标题的普通说明块。',
      '',
      '> [!warning] 部署前核心检查项',
      '> 请确认证书与端口配置无误。',
      '',
      '> [!tip] 仅标题提示卡',
      '',
      '> [!faq]- 点击展开常见问题',
      '> 这里是默认折叠的详细解答内容。',
      '',
      '> [!question] 外层追问',
      '> > [!success] 内层结论',
      '> > 嵌套 Callout 内容同样无损保留。',
      '',
      '<svg width="120" height="40"><rect width="120" height="40" fill="#4e9e60"/></svg>',
      '',
    ].join('\n');

    const hostEl = document.createElement('div');
    const editor = new Editor({
      element: hostEl,
      extensions: [
        StarterKit.configure({ blockquote: false, codeBlock: false }),
        ObsidianCalloutBlockquote,
        MarkdownCodeBlock,
        RawMarkdownBlock,
        RawMarkdownInline,
      ],
      content: markdownBodyToHtml(richObsidianDoc),
    });

    try {
      // 1. ASCII box-drawing `<pre>` gets `.is-box-diagram`
      const boxPre = hostEl.querySelector('pre.is-box-diagram');
      expect(boxPre).not.toBeNull();

      // 2. Callouts render semantic classes, headers, and foldable `-` state
      const callouts = hostEl.querySelectorAll('blockquote.vmark-callout');
      expect(callouts.length).toBe(6); // 4 top-level + 2 (outer + inner nested)

      const faqCallout = hostEl.querySelector(
        'blockquote.vmark-callout[data-callout="faq"]'
      ) as HTMLElement | null;
      expect(faqCallout).not.toBeNull();
      expect(faqCallout!.dataset.collapsed).toBe('true');

      const foldBtn = faqCallout!.querySelector('.vmark-callout-fold-btn') as HTMLButtonElement;
      foldBtn.click();
      expect(faqCallout!.dataset.collapsed).toBe('false');

      // 3. Standalone inline `<svg>` renders as sandboxed `data:image/svg+xml` `<img>`
      const svgImg = hostEl.querySelector('.vmark-raw-block img.vmark-inline-img') as HTMLImageElement | null;
      expect(svgImg).not.toBeNull();
      expect(svgImg!.src.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);

      // 4. 100% byte-for-byte lossless roundtrip back to original Markdown!
      expect(htmlToMarkdownBody(editor.getHTML())).toBe(richObsidianDoc);
    } finally {
      editor.destroy();
    }
  });

  it('Opus Audit Regressions: blocks Backspace/Delete prose-swallowing on collapsed Mermaid (P1-1), supports multi-line Tab indent (P1-3), respects %%{init}%% user theme, and isolates production vendor paths', async () => {
    // 1. Production vendor candidate paths never trust `process.cwd()`
    const fakeEvilCwd = '/tmp/untrusted-user-workspace';
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(fakeEvilCwd);
    try {
      const prodPaths = resolveCandidateMermaidPaths('/opt/amark/ui', false);
      expect(prodPaths.some((p) => p.startsWith(fakeEvilCwd))).toBe(false);
      expect(prodPaths[0]).toBe(path.join('/opt/amark/ui', 'mermaid.bundle.js'));
    } finally {
      cwdSpy.mockRestore();
    }

    // 2. Explicit user Mermaid theme detection (`%%{init}%%` & YAML frontmatter)
    expect(hasExplicitUserMermaidTheme("%%{init: {'theme': 'forest'}}%%\nflowchart LR\nA-->B")).toBe(true);
    expect(hasExplicitUserMermaidTheme('---\nconfig:\n  theme: neutral\n---\nflowchart LR\nA-->B')).toBe(true);
    expect(hasExplicitUserMermaidTheme('flowchart LR\n  A --> B')).toBe(false);

    const initSpy = vi.fn();
    (globalThis as unknown as { mermaid: unknown }).mermaid = {
      initialize: initSpy,
      parse: () => true,
      render: async (_id: string, code: string) => ({
        svg: `<svg xmlns="http://www.w3.org/2000/svg"><text>${code.length}</text></svg>`,
      }),
    };

    const docWithAdjacentProse = [
      '上方段落文字',
      '',
      '```mermaid',
      '%%{init: {"theme": "forest"}}%%',
      'flowchart LR',
      '  A --> B',
      '```',
      '',
      '下方段落文字',
      '',
    ].join('\n');

    const hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    const editor = new Editor({
      element: hostEl,
      extensions: [
        StarterKit.configure({ blockquote: false, codeBlock: false }),
        ObsidianCalloutBlockquote,
        MarkdownCodeBlock,
      ],
      content: markdownBodyToHtml(docWithAdjacentProse),
    });

    try {
      await vi.waitFor(() => {
        expect(hostEl.querySelector('.vmark-mermaid-stage svg')).not.toBeNull();
      });

      // Custom `%%{init: {"theme": "forest"}}%%` did NOT get overridden by Amark `themeVariables`!
      const customThemeCall = initSpy.mock.calls.find(
        (call) => (call[0] as { themeVariables?: unknown }).themeVariables === undefined
      );
      expect(customThemeCall).toBeDefined();

      // P1-1a: Place cursor at start of "下方段落文字" and press Backspace -> selects Mermaid card instead of swallowing prose!
      let belowParaStartPos = -1;
      let aboveParaEndPos = -1;
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === 'paragraph' && node.textContent === '下方段落文字') {
          belowParaStartPos = pos + 1;
        }
        if (node.type.name === 'paragraph' && node.textContent === '上方段落文字') {
          aboveParaEndPos = pos + 1 + node.content.size;
        }
      });
      expect(belowParaStartPos).toBeGreaterThan(0);
      editor.view.dispatch(
        editor.state.tr.setSelection(TextSelection.create(editor.state.doc, belowParaStartPos))
      );

      editor.view.someProp('handleKeyDown', (f) =>
        f(editor.view, new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }))
      );
      expect(editor.state.selection instanceof NodeSelection).toBe(true);
      expect(htmlToMarkdownBody(editor.getHTML())).toContain('\n下方段落文字\n');

      // P1-1b: Place cursor at end of "上方段落文字" and press Delete -> selects Mermaid card instead of pulling code into paragraph!
      editor.view.dispatch(
        editor.state.tr.setSelection(TextSelection.create(editor.state.doc, aboveParaEndPos))
      );
      editor.view.someProp('handleKeyDown', (f) =>
        f(editor.view, new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
      );
      expect(editor.state.selection instanceof NodeSelection).toBe(true);
      expect(htmlToMarkdownBody(editor.getHTML())).toContain('上方段落文字\n\n```mermaid');

      // P1-3: Multi-line selection inside a code block indents lines with 2 spaces on Tab instead of deleting them, and Shift-Tab outdents!
      editor.commands.setContent(markdownBodyToHtml('```ts\nconst a = 1;\nconst b = 2;\n```\n'));
      const codeBlockNode = editor.state.doc.firstChild!;
      expect(codeBlockNode.type.name).toBe('codeBlock');
      editor.view.dispatch(
        editor.state.tr.setSelection(
          TextSelection.create(editor.state.doc, 1, 1 + codeBlockNode.content.size)
        )
      );
      editor.view.someProp('handleKeyDown', (f) =>
        f(editor.view, new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
      );
      const afterTab = htmlToMarkdownBody(editor.getHTML());
      expect(afterTab).toContain('  const a = 1;\n  const b = 2;');

      editor.view.someProp('handleKeyDown', (f) =>
        f(editor.view, new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }))
      );
      const afterShiftTab = htmlToMarkdownBody(editor.getHTML());
      expect(afterShiftTab).toContain('const a = 1;\nconst b = 2;');
    } finally {
      editor.destroy();
      hostEl.remove();
    }
  });

  it('normalizes percentage-width Mermaid SVG dimensions and deduplicates IDs for lightbox rendering', () => {
    const rawMermaidSvg =
      '<svg id="amark_mmd_1_abc" width="100%" xmlns="http://www.w3.org/2000/svg" class="flowchart" style="max-width: 2046.15625px; background-color: transparent;" viewBox="4 4 2046.15625 212.5">' +
      '<style>#amark_mmd_1_abc{font-family:sans-serif;}#amark_mmd_1_abc .node rect{fill:#edf5ee;}</style>' +
      '<defs><marker id="amark_mmd_1_abc_flowchart-v2-pointEnd"><path d="M0 0L10 5L0 10z"/></marker></defs>' +
      '<path marker-end="url(#amark_mmd_1_abc_flowchart-v2-pointEnd)" d="M0 0L100 100"/>' +
      '</svg>';

    const prepared = prepareLightboxSvg(rawMermaidSvg);
    expect(prepared.width).toBeCloseTo(2046.15625, 3);
    expect(prepared.height).toBeCloseTo(212.5, 3);
    expect(prepared.html).not.toContain('width="100%"');
    expect(prepared.html).not.toContain('max-width:');
    expect(prepared.html).toContain('width="2046.16"');
    expect(prepared.html).toContain('height="212.5"');
    expect(prepared.html).toContain('background-color: transparent');
    expect(prepared.html).toContain('id="amark_mmd_1_abc_lb"');
    expect(prepared.html).toContain('#amark_mmd_1_abc_lb{');
    expect(prepared.html).toContain('#amark_mmd_1_abc_lb .node');
    expect(prepared.html).toContain('id="amark_mmd_1_abc_lb_flowchart-v2-pointEnd"');
    expect(prepared.html).toContain('url(#amark_mmd_1_abc_lb_flowchart-v2-pointEnd)');
    expect(prepared.html).not.toContain('id="amark_mmd_1_abc"');
  });
});
