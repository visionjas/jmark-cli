# Licensing Overview & Third-Party Notices

## 0\. `jmark-cli` Open-Source Derivative Notice (`AGPL-3.0-only`)

**`jmark-cli`** is an open-source derivative work based on **Amark (`Amark-antigravity-editor`)** by **Anarcadia**, distributed under the **GNU Affero General Public License v3.0 only (`AGPL-3.0-only`)**; see [LICENSE](LICENSE).

Summary of major modifications introduced in `jmark-cli` (2026-12):
- Added persistent single-instance local daemon (`src/server/daemonLock.ts`, `src/server/daemonHttpRoutes.ts`) and standalone chromeless window launcher (`src/server/windowLauncher.ts`, `GET /app`).
- Added universal multi-agent MCP proxy (`src/server/daemonMcpProxy.ts`), global `jmark` CLI (`src/cli/index.ts`), and cross-agent live viewport + review feedback hook injection (`src/hook/standaloneContext.ts`, supporting Antigravity CLI & Claude Code).
- Added lossless `.txt` plain-text novel pass-through codec (`src/shared/plainTextCodec.ts`), Obsidian-inspired multi-tab & draggable split-pane workbench shell (`src/ui/components/StandaloneWorkbenchShell.tsx`), workspace switcher (`src/ui/components/ProjectShelfSection.tsx`), native file/folder picker (`src/server/nativeDialog.ts`), standalone zoomable image preview canvas with zero-cache live reload (`src/ui/components/ImagePreviewCanvas.tsx`), non-intrusive background open banner, and configurable GitHub Releases self-updater (`src/server/pluginUpdater.ts`).

---

## 1\. Upstream Amark Project License (`AGPL-3.0-only` \+ Commercial Dual License)

Copyright (c) 2026 Anarcadia (Amark Maintainer). All rights reserved.

Except for third-party components explicitly listed below under their respective permissive licenses, **Amark (**`Amark-antigravity-editor`**)** — including its role-inverted MCP App server, WebSocket/RPC dual-channel bridge, session-locked workspace manager, dual-track context & PreInvocation hook system, and custom UI components — is licensed under the **GNU Affero General Public License v3.0 only (**`AGPL-3.0-only`**)**; see [LICENSE](LICENSE).

**Commercial Licensing Reservation**:
If you wish to incorporate Amark into proprietary/closed-source software, distribute modified or unmodified commercial editions without AGPL-3.0 source-disclosure obligations, or collaborate on custom commercial integrations, a separate **Commercial License** is required from the copyright holder (`Anarcadia`).

---

## 2\. Third-Party Components Incorporated from `xiaolai/vmark` (`ISC License`)

This project incorporates and adapts deterministic CJK typography and optical spacing modules from **VMark** (`https://github.com/xiaolai/vmark`), which remain licensed under their original **ISC License**:

### Modules Adapted from `xiaolai/vmark`

-   `src/lib/cjkFormatter/` (deterministic Markdown-aware CJK typography formatter, protected-region parser, table formatter, and structural integrity guard) → `src/shared/vmarkCjk/cjkFormatter/`
-   `src/utils/tableParser.ts`, `src/utils/markdownPipeline/fencedCodeBlocks.ts`, `src/services/mcpBridge/v2/cjkMaps.ts` → `src/shared/vmarkCjk/`
-   `src/plugins/cjkLetterSpacing/` (ProseMirror incremental decoration plugin for CJK optical letter-spacing) → `src/ui/extensions/cjkLetterSpacing/`

### VMark Original License Notice (`ISC`)

```text
ISC License

Copyright (c) 2026 Xiaolai Li

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.
```

---

## 3\. Third-Party Translation Workflow & Glossary Adapted from `JimLiu/baoyu-skills` (`MIT License`)

Amark's bundled `amark-translate` refined translation workflow, style preset taxonomy, EN→ZH glossary baseline, and pure-Node Markdown block chunking rules (`skills/amark-translate/` and `src/chunker/`) are adapted from `baoyu-translate` in `JimLiu/baoyu-skills` (`https://github.com/JimLiu/baoyu-skills`), which remains licensed under its original **MIT License**:

### Baoyu Skills Original License Notice (`MIT`)

```text
MIT License

Copyright (c) 2025-2026 Jim Liu (宝玉)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 4\. Bundled On-Demand Diagram Engine (`mermaid-js/mermaid`, `MIT License`)

Amark ships a standalone, local-only on-demand browser bundle (`ui/mermaid.bundle.js`) of **Mermaid** (`https://github.com/mermaid-js/mermaid`) for offline diagram preview, licensed under the **MIT License** (`Copyright (c) 2014 - 2026 Knut Sveidqvist`).
