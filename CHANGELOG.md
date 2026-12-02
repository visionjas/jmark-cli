# Changelog

All notable changes to **Amark** (`Amark-antigravity-editor`) are documented in this file.

## [0.4.2-beta.1] - 2026-12-01

### Public Beta — Instant Cursor Tooltips, Composite Kepano OFM Reformat, Compact Settings & Cross-Workspace Clarity
- **Zero-Delay Cursor-Following Explanation Tooltips (`CursorTooltipHost`)**: Replaced sluggish native OS `title` tooltips with an instant (`0ms`), cursor-tracking portal bubble (`#vmark-cursor-tip`, `pointer-events: none`, GPU `translate3d`, automatic narrow-pane right/bottom edge clamping & flipping, and clean `data-amark-tip` stashing/restoration on leave, click, scroll, or `Escape`).
- **Reformat Preset Reordering & Composite Kepano Obsidian Flavored Markdown Prompt**: Promoted `markdown-repair` (`综合markdown修复`) to slot `#1` and system default, moved `unicode-plain` to `#2`, and upgraded `obsidian-syntax` (`#3`) across `zh-CN` / `en` / `ja` into a 3-layer composite prompt combining universal CJK/Markdown repair (full-width punctuation `**` emphasis leaks, broken code fences, GFM table/heading spacing, zero-width noise) with official Kepano Obsidian Flavored Markdown rules (13 canonical Callout types & `>`/`+`/`-` fold states, `==highlight==`, `%%comments%%`, `![[embeds|WxH]]`, `[[wikilinks|alias]]`, and safe YAML Properties preservation).
- **Compact Settings Panel Overhaul (Pinned Top Strip + Default-Collapsed Block Accordions)**: Elevated Version & Hot-Updater side-by-side beside a narrow minimalist `[ 简体中文 | English | 日本語 ]` segmented bar inside a non-collapsible pinned top strip (removing large locale bubble cards), converted all lower settings sections into single-line default-collapsed accordions with active-state summary badges using non-shrinking native block flow (`overflow: visible`) so multiple open sections never compress or clip, and moved Day/Night Appearance Skins to the very bottom.
- **Cross-Workspace Bold-Orange Filename, Prompt-Matching Badge & Beginner-Friendly Linked-File Note**: Updated `StartConversationModal` and `ConversationBridge` (including nested independent sub-workspaces) to highlight cross-workspace filenames in bold orange with `✓ 已为你匹配跨工作区提示词` while keeping in-workspace filenames ink-green with `✓ 已匹配本工作区提示词`, and added a plain-language inline note after `本次跨区 / 链接特许打开` explaining single-file temporary session borrowing vs switching workspace prompts (`21/21` test suites, `110/110` tests passing).

## [0.4.1-beta.2] - 2026-12-01

### Public Beta — Full-Page (`global`) Auto-Retreat to Side Pane & Two-Stage Handoff Reliability
- **Full-Page (`global`) Zero-Click Retreat to Right Side Pane (`openAuxPane` Bridge v2)**: Upgraded `_theme_bridge_caps.json` (`version: 2`, `openAuxPane: true`), `_create_chat_request.json`, `_activated_chat.json`, and all `amark:create-conversation` / `amark:activated-conversation` signals (including Quick-AI bubble actions & Refined Translate modals in `global` mode) so launching a new conversation from full-page Amark automatically slides open the right-side `aux_pane` with the active manuscript and live selection intact instead of closing the editor.
- **Zero-Race `aux_pane` Pre-Mount Hydration (`DocumentStore.hydratePendingSessionMount`)**: Synchronously hydrates newly opened conversation side panes (`markSessionActive`) from `<cid>.preload.json` or fresh `_global_handoff.json` even when the UI mounts `amark_open({})` milliseconds ahead of `fs.watch` or `PreInvocation`, without prematurely deleting `_global_handoff.json`.
- **Two-Stage `SessionStart` → `PreInvocation` Handoff Staging (`<cid>.turn1_handoff.json`)**: Fixed a Desktop lifecycle race where `SessionStart` claimed and deleted `_global_handoff.json` / `_native_new_handoff.json` before Turn-1 `PreInvocation` ran; `SessionStart` now renders only the `user_markdown` banner (`systemMessage: ""`) and atomically stages `<cid>.turn1_handoff.json` so Turn-1 `PreInvocation` reliably injects the full handoff context and selection once without duplicate live-selection blocks (`19/19` test suites, `105/105` tests passing).

## [0.4.1-beta.1] - 2026-12-01

### Public Beta — Maximized Side-Pane Floating Composer De-Confliction & Cross-Workspace Image Preview Hardening
- **Top-Docked Pinned Quotes & Top-Stage Live Selection Capsule (100% Bottom-Center Clearance)**: Relocated `.vmark-pinned-strip` (`对话框引用`) directly beneath `TopToolbar` and anchored `.vmark-live-glow-wrap` (`Agent已实时看到你框选内容`) inside a non-scrolling `.vmark-stage-frame` overlay at the top-center of the editor canvas, permanently clearing the bottom-center region for Antigravity's maximized side-pane floating composer, voice dictation bar, and live voice teleprompter without requiring host CDP hooks.
- **Dynamic Top-Capsule Selection Drawer Flip, Status-Bar Center Corridor & Scroll Margin**: Updated `SelectionBubbleBar` to measure `.vmark-stage-frame` top clearance dynamically (`stageTop + 80px`) so the AI drawer automatically flips below selections near the top capsule, reserved a `312px` center corridor in `.vmark-status-bar` on wide/maximized viewports (`>= 720px`), and expanded WYSIWYG/Source bottom scroll padding to `148px` so end-of-document prose always scrolls cleanly above floating host controls.
- **Cross-Workspace `antigravity-file://` Sibling Resolution for Local Images**: Extended `DocumentStore.mountVirtualHostFile()` with a safe, time-bounded 2-wave fallback across unregistered sibling workspaces (e.g., opening a nested article under `~/Documents/Writing/...` while the active workspace is `~/Documents/Root`) plus `~/Downloads`, `~/Desktop`, and `~/Documents` under strict filename + SHA-256 verification, eliminating unmapped virtual-buffer `docDir: null` 404s for relative local images (`images/...`).
- **Lossless UTF-8 Image Paths & CJK-Punctuation Bold Roundtrip**: Preserved untouched Markdown image `src` (`data-amark-raw-src`) across `remark-rehype` and TipTap `MarkdownImage` so CJK filenames (`images/img-01-默认莫兰迪.jpg`) are never percent-encoded on save while keeping intentional `%20` / spaced `<...>` paths intact, and added MDAST CJK-punctuation flanking recovery so `克制的**「活字微润墨」效果**` renders as bold and roundtrips cleanly without `\*\*` escaping.
- **Zero-Credential Native `ui/message(target="new")` Conversation Creation & Strict Global Handoff Session Isolation (macOS × Windows)**: Connected right-side auxiliary panes (`caps.canMessage === true`) directly to Antigravity's official MCP Apps `ui/message` `_meta["com.google.antigravity/message"] = { target: "new" }` IPC channel with race-free staged handoff promotion (`_native_new_handoff.json` ↔ `handoff_<cid>.json`), enabling one-click `+ 新对话提问` and new-window AI actions on Windows/macOS even when `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` are absent from Hook/MCP subprocesses; hardened `_global_handoff.json` with 4-layer session isolation (`originSessionId`, `excludedSessionIds`, workspace matching, and `hasPriorTurn` / `firstSeenAt` guards) so existing multi-turn conversations can never hijack queued handoffs on `PreInvocation`; and surfaced honest fallback guidance in `StartConversationModal` alongside an always-visible `pendingGlobalHandoff` queue banner.
- **Pale-Green Start-Conversation Modal Frame, Windows DirectWrite Fallback Typography & `chuanban-antigravity-theme` Auto-Linkage**: Replaced Chromium's default orange `:focus-visible` outline and `monospace`/`NSimSun` `<textarea>` fallback inside `StartConversationModal` with a soothing pale-green inner frame (`.vmark-modal-textarea` & `.vmark-modal-fallback-note`), explicit form-control font inheritance, and a refined cross-platform fallback stack (`Google Sans Flex` / `Segoe UI Variable Text` / `HarmonyOS Sans SC` / `MiSans` / `Source Han Sans SC` / `Microsoft YaHei UI`); added dual-source detection (`theme-patch` disk config + live host `--font-sans` / `applyHostFonts`) to automatically activate `chuanban-antigravity-theme`'s exact `Sarasa UI SC`, `Sarasa Mono Slab SC`, and `Anthropic Serif` typography (including Windows DirectWrite `wght=400` anti-blur & single-family fast path) whenever the theme skin is enabled.
- **Obsidian Footnote Lossless AST Protection, Defense-in-Depth Anti-Drop Rescue & Structured End-of-Doc Cards**: Eliminated the silent end-of-document footnote disappearance & data-loss bug where footnotes containing links, bare URLs, inline code, images, math, or HTML comments overlapped `excludedCodeAndUrlRanges` and were stripped by `remark-rehype` as unreferenced GFM `footnoteDefinition`s (taking adjacent footnotes down with them); promoted AST-authoritative `footnoteDefinition` / `footnoteReference` capture to highest priority alongside single-`\t` & multi-paragraph continuation regex fallbacks, Obsidian `^[...]` balanced inline footnote protection, and a `remarkRescueUnencodedFootnotes` safeguard; upgraded WYSIWYG `footnote_def` blocks into structured per-item cards with clickable links/code/wikilinks, live hover summary tooltips on in-text `[id]` refs, bidirectional jump flash highlights, and double-click pale-green inline Markdown editing.
- **Full-Page (`global`) Theme-Bridge New Conversation Alignment (`_theme_bridge_caps.json` ↔ `_create_chat_request.json`)**: Added live PID-verified detection (`DocumentStore.isThemeBridgeCreateReady()`) for `chuanban-antigravity-theme(-patch)`'s front-half New Conversation bridge so that when the theme skin is active, even full-page (`global`) Amark views without host `capabilities.message` upgrade out of the fallback queue prompt and launch fresh workspace conversations directly via dual-channel `_create_chat_request.json` + `amark:create-conversation` `postMessage` handoff.

## [0.4.0-beta.2] - 2026-12-01

### Public Beta — Embedded Obsidian JSON Canvas (`.canvas`) Read-Only Whiteboard Preview
- **Zero-Dependency Obsidian JSON Canvas Spec 1.0 Renderer (`![[xxx.canvas]]`)**: Added native read-only preview for embedded `.canvas` whiteboards (`![[board.canvas]]`, `![[dir/board.canvas|Title]]`, `![[board.canvas|640x420]]`) supporting all 4 Spec 1.0 node types (`group` containers with floating labels & optional background images, `text` cards with XSS-safe Markdown-lite formatting, `file` nodes with embedded `/amark-media` image thumbnails & `#subpath` badges, and `link` bookmark cards), 4-side cubic Bézier SVG `edges` with auto-inferred anchors, exact tangent arrowheads (`fromEnd` / `toEnd`), and centered pill `label`s, plus all 6 official preset colors (`"1"~"6"`) and custom `#RRGGBB` colors synced to both light/dark skins (`zh-CN` / `en` / `ja`).
- **Sandboxed Vault Shortest-Path Resolution, Dual-Channel Delivery & Zoom Lightbox**: Added strict `.canvas`-only local resolution (`resolvePreviewCanvas` with lexical + `realpathSync` validation, Obsidian Vault shortest-path BFS, macOS/Windows symlink-safe relative paths, and sibling image rewriting for `/amark-media`), authenticated loopback `GET /amark-canvas` (`ETag 304`) with `amark_app_read_canvas` MCP RPC fallback, responsive side-pane scaling (`ResizeObserver`), one-click Refresh / Copy JSON, and full-viewport `25%–400%` zoom & pan via `DiagramLightboxModal` while keeping `![[xxx.canvas]]` 100% byte-for-byte lossless on save (`18/18` test suites, `94/94` tests passing).

## [0.4.0-beta.1] - 2026-12-01

### Public Beta — Diagrams, Obsidian Callouts & Vault Media, Retractable Drawer & 500k+ Char Performance
- **Local Offline Mermaid Engine, Zoom Lightbox, ASCII Box-Drawing & 13 Obsidian Callouts**: Added lazy-loaded local offline Mermaid rendering (`/amark-vendor/mermaid.js` with token auth, gzip, `ETag 304`, and `<1MB` RPC chunk fallback so cold-start `app.html` stays fast), dual-mode Mermaid cards (visual SVG + collapsible source editor, auto light/dark skin sync respecting explicit `%%{init}%%`, syntax error banners, and collapsed Backspace/Delete prose guards), interactive zoom/pan `DiagramLightboxModal` (covering both Mermaid and inline `<svg>` blocks), automatic ASCII / Unicode Box-Drawing monospace alignment, and 100% lossless WYSIWYG support for all 13 Obsidian Callout types (`[!NOTE]`, `[!TIP]`, `[!WARNING]`, foldable `+`/`-`, and nested callouts).
- **Obsidian Vault Image Resolution & Lossless Sizing (`![[bare.jpg]]` & `WxH`)**: Extended `/amark-media` and `MarkdownImage` to resolve Obsidian shortest-path embeds (`![[img.jpg]]`) across relative `assets/`/`images/`/`attachments/`/`attachment/`, vault root, custom `.obsidian/app.json` `attachmentFolderPath`, and known workspace roots (including CRLF host-mounted files) under strict sandbox validation, while supporting lossless WYSIWYG width/height rendering and roundtrip for `![[img.png|480]]`, `![[img.png|480x320]]`, table-escaped `![[img.png\|300]]`, and `![Alt|360](src)`.
- **Retractable Upper-Left Selection Drawer & `+ 新对话提问` Context Handoff**: Redesigned `SelectionBubbleBar` into a non-obstructive retractable narrow drawer (pops cleanly on `pointerup`, auto-retracts into a compact upper-left handle after `2.4s`, expands on hover/click, collapses on scroll, and flips near top edge), retiring the legacy inline Ask button in favor of direct **`+ 新对话提问`** with live head-tail selection preview and exact `fromLine–toLine` context attached to `StartConversationModal`.
- **500k+ Character Ultra-Long Manuscript Performance Engine (`60/120fps` Drag Selection)**: Eliminated frame drops when dragging selections across novel-length files (`14,000+` lines / `1.5 MB+`) via a zero-state pointer-drag fast path (committing once on `pointerup` rAF), `Int32Array` cached binary-search line indexing (`< 0.05ms` lookup), automatic zero-`<span>` pure-CSS CJK spacing fallback above `32k` chars (eliminating `50,000+` inline `<span>` nodes), zero-reflow floating overlay Live Selection pill + `React.memo` UI isolation, and content-free selection-only sync (`17/17` test suites, `87/87` tests passing).

## [0.3.0] - 2026-11-30

### Official `v0.3.0` Stable Release
- **Reverse Conversation Activation from Editor (`发起对话…` & `+ 新窗口` Workspace Routing)**: Launch a brand-new Antigravity conversation anchored to any Markdown manuscript directly from the Workspace Home file tree (right-click menu or hover `💬` button), top-bar `⋯ -> 就本文发起新对话…`, or any quick-edit / translation / ask action in `global` full-page mode, cross-workspace external files, or `+ 新窗口` (`Alt`-click). Automatically resolves longest-prefix `workspaceRoot -> projectId` via `ConversationService` (`pro` model default, stale-token failover, and session-targeted `focus/handoff_<cid>.json` Turn-1 auto-mount).
- **Real-Time Long-Form Word/Character Count, Reading Time & Floating TOC Outline (`⌘⇧O` / `Ctrl+Shift+O`)**: Off-hot-path `180ms` debounced document metrics bar (`中日韩字 + 西文词` writer word count, bilingual reading time estimate, live selection word count, and 7-metric breakdown popover, stripping YAML frontmatter & URL noise with guaranteed linear `O(N)` scanning) paired with a pinnable, searchable heading outline drawer supporting smooth highlighted jump & active-section breadcrumb tracking across both WYSIWYG and Source modes.
- **Optional Zero-Coupling Theme Bridge (`forceReplace` Preload & Multi-Window Safe Activation Signal)**: Added `forceReplace: true` support on `<cid>.preload.json` and `amark:activated-conversation` / `_activated_chat.json` routing signals for instant zero-click conversation switching and `.md/.txt` pill right-click `Open in Amark` when paired with `chuanban-antigravity-theme` (zero listeners or globals for standalone users).
- **Consolidated `v0.3.0` Foundations (`zh-CN` / `en` / `ja` Trilingual Suite, Dual-Button Translation & Lossless WYSIWYG)**: Unifies 6 built-in CJK/Japanese/English typography engines, Quick + 9-style Cascading Refined Translation (`amark-translate`), `/amark-media` local/external image preview gateway, AST lossless passthrough atom capsules (math, footnotes, HTML containers, Obsidian embeds, furigana `<ruby>`), dual-source `R2 + GitHub` one-click hot updater, and full Claude Opus 5.5 + Sonnet 5.5 adversarial audit hardening (`14/14` test suites, `72/72` tests passing).

## [0.3.0-beta.12] - 2026-11-30

### Added
- **Dual-Button Translation Suite (`快速翻译` & Dual-Entry Cascading `精翻`)**:
  - **Quick Translate (`快速翻译`)**: One-click selection translation whose target language automatically follows Amark's active UI locale (`zh-CN` / `en` / `ja`) via an invisible, session-bound `PreInvocation` hook `<SYSTEM_MESSAGE>` (`focus/directive_<cid>.json` with atomic `fs.renameSync` claim and `invocationNum <= 1` first-step gating).
  - **Refined Translate (`精翻`)**: Available in both the floating selection bar and the top-right `⋯` menu (directly beneath Typography Format/Undo), featuring a narrow-pane-safe cascading menu (`Level 2: Target Language` with `简体中文` live and `en`/`ja`/`ko` reserved → `Level 3: 9 baoyu-translate Chinese Style Presets`), a 3-choice confirmation modal (`是 [覆盖]` / `生成新文档 [同目录译名新建并打开]` / `否`), optional Settings custom glossary, dual-track execution (single-turn inline polish for selections vs. bundled `skills/amark-translate/` 5-step pipeline for full documents), and a cross-platform zero-`bun` pure-Node Markdown chunker (`bin/chunk.mjs`).
- **WYSIWYG Local & External Image Preview Gateway (`/amark-media` + `resourceDomains` + `blob:` Fallback)**:
  - Upgraded `WsBridgeServer` with an authenticated loopback HTTP media gateway (dedicated read-only `mediaToken`, `Cross-Origin-Resource-Policy: cross-origin`, `ETag 304`, SVG sandbox CSP) and `_meta.ui.csp.resourceDomains`, plus `amark_app_read_media` RPC `blob:` fallback, enabling relative local images (including cross-workspace `Clippings/images/...` & CJK/space paths) and public `https://` images to render directly in Visual mode while preserving 100% unmodified Markdown `src` paths on save.
- **Lossless Passthrough Atom Capsules Replacing Intrusive Source Guard**:
  - Replaced the aggressive Source Guard kick-to-source flow with AST-aware base64 passthrough capsules (`markdownPassthrough.ts`, `RawMarkdownBlock`, `RawMarkdownInline`) preserving LaTeX math (`$...$` / `$$...$$`), footnotes (`[^1]` / `[^1]: ...`), HTML comments & balanced nested HTML containers (`<div>`, `<details>`, `<a ...><img .../></a>`), reference-style links, Obsidian embeds (`![[img.png|480]]`), and escaped `\$` byte-for-byte through TipTap roundtrips—plus CJK autolink boundary splitting (`http://Claude.md，...`).

### Security & Hardening (Claude Opus 5.5 Adversarial Audit)
- **SSRF & Local Path Hardening**: Byte-level IPv4/IPv6 SSRF classifier covering hex-normalized IPv4-mapped (`::ffff:7f00:1`), NAT64 (`64:ff9b::`), 6to4, Teredo, and Clash Fake-IP (`198.18.0.0/15`), DNS-pinned `http/https` image fetches, pre-stat Windows UNC/device/`/net/` rejection, uniform `404` responses, `$HOME` root scoping, and read-only session context lookup.
- **Concurrency & Data Integrity**: Atomic `directive_<cid>.json` claiming preventing subagent/mid-turn directive theft, `diskConflict`/`pendingProposal` guards and `expectedRevision` stale-revision downgrade to diff review on full-document `精翻`, isolated `.amark-translate-runs/` Trash cleanup, `spec.leafText` support for accurate selection replacement across formulas/footnotes, and nested-fence preservation in `bin/chunk.mjs` (12 suites / 60 tests passing).

## [0.3.0-beta.8] - 2026-11-30

### Changed
- **Button-Locked `amark_edit` Writeback Suffix & Pure User Prompt Presets**:
  - Decoupled tool-routing instructions from user-facing prompt presets across `zh-CN`, `en`, and `ja`: `deAiDefaultPrompt`, `expandDefaultPrompt`, and all 3 `reformatPresets` now contain 100% pure literary and layout instructions without `amark_edit` boilerplate.
  - Permanently locked button-specific execution tails in `buildQuickAiChatMessage()` (`de_ai` / `expand` / `reformat` enforce direct in-place `amark_edit` replacement; `ask` applies conditional `amark_edit` on edits while allowing direct Q&A replies), with automatic deduplicating migration (`stripLegacyAmarkEditTail`) for previously saved custom presets.

## [0.3.0-beta.7] - 2026-11-30

### Added
- **Session Artifacts Direct Mount (`brain/<conversation-id>/*.md`)**:
  - Automatically discovers active conversation `.md` Artifacts via hook `artifactDirectoryPath` and `brain/<cid>/` resolution (filtering `.system_generated` & `.resolved`), surfacing a one-click **`✦ 本对话 Artifacts 方案与产物`** section on Amark Home and in the top-right `⋯` quick-switch menu (`zh-CN` / `en` / `ja`).
- **Workspace Config & Skill Directory Support (`.agents` / `.claude` / `.gemini` / `.github`)**:
  - Allowlisted standard workspace skill/rule dot-directories in the file browser while keeping `.git` and dot-files (`.env`, `.gitignore`) strictly hidden, and expanded `antigravity-file://` local disk path resolution to 6 directory levels (including symlink traversal with cycle protection + `~/.agents/skills` and `~/.gemini/config/skills` exact SHA-256 matching).

### Fixed
- **`amark_file_viewer` Cold-Start Event Gap & Session Handshake Race**:
  - Added reactive pre-`connect()` `BootstrapBridge` (`bootstrapBridge.ts`) so one-shot `tool-input` / `tool-result` notifications arriving before React mounts `useEffect` are never lost, coalescing duplicate `resourceUri` triggers and preventing stale `defaultSessionId` WebSocket snapshots or empty workspace snapshots from overwriting newly opened `.md` links.
- **Rich Plan & Artifact WYSIWYG Roundtrip Guard**:
  - Preserved whitespace-only inline code spans (such as `` `　` `` `U+3000` and `` ` ` ``) across Turndown's blank-node filter, stabilized multi-backtick inline code (```` ```` ``` ```` ````), scoped `<ruby>` balance checks outside inline code, and normalized blockquote-list separator lines so complex plan Artifacts open directly in Visual mode.

## [0.3.0-beta.6] - 2026-11-30

### Added
- **Native Japanese UI Edition (`日本語` Pack + Anti-中華フォント Font Stack & JIS Kinsoku)**:
  - Enabled one-click **`日本語`** interface language switching across all UI panels, tooltips, Roundtrip Guard notices, updater statuses, and `SessionStart`/`PreInvocation` hook blocks (with 100% 3-way key & `{placeholder}` parity across `zh-CN`, `en`, and `ja`, decoupled from manuscript typography template selection).
  - Automatically applies native macOS/Windows Japanese UI & prose font stacks (`Hiragino Sans` / `Hiragino Kaku Gothic ProN` / `Yu Gothic UI` / `Meiryo` / `Noto Sans JP`) under `data-locale="ja"` and Japanese typography templates to eliminate Chinese Han unification glyph bleed, paired with `line-break: strict` JIS X 4051 kinsoku shori.
- **Dual Japanese Typography Engine (`ja-standard` JTF / Web & `ja-novel` JIS / Pixiv)**:
  - **`日本語・標準組版（JTF / Web記事）` (`ja-standard`)**: Normalizes reader comma `、` (`U+3001`) & period `。`, surgically composes halfwidth katakana + dakuten/handakuten (`ｶﾞ→ガ`, `ﾊﾟ→パ`) without corrupting fullwidth space `　`, `①`, or `℃`, converts `--` / `——` to tight 2-em `――` (`U+2015 × 2`), enforces even-paired `……` (`U+2026`), cleans stray spaces around brackets & `・`, and follows JTF §3.1.1 (no forced ASCII hard spaces between Japanese and Latin/numbers).
  - **`日本語・小説／文芸組版（JIS / Pixiv）` (`ja-novel`)**: Adds automatic fullwidth space `　` (`U+3000`) after `！` / `？` / `！？` before prose (exempting closing brackets and kaomoji), converts 3-dot nakaguro `・・・` to `……`, preserves narrative leading `　` indent while de-indenting opening dialogue `「` / `『` (`行頭括弧の字下げなし`), and shields `｜漢字《かんじ》` ruby & kaomoji.
- **Lossless WYSIWYG Furigana `<ruby>` Node & Native Japanese Quick-AI Prompts**:
  - Added inline `JapaneseRuby` TipTap extension + Turndown serializer supporting lossless WYSIWYG rendering and roundtrip of `<ruby>漢字<rt>かんじ</rt></ruby>` (and `<rp>`) without triggering Source Guard.
  - Transcreated native Japanese prompt presets targeting Japanese LLM habits: **`AI臭を消す`** (eliminating katakana buzzwords, mechanical conjunction chains, textbook endings, and `だ・である` / `です・ます` mixing), **`加筆`**, and 3 locked **`整形変換`** presets including dedicated CommonMark Japanese `**「鉤括弧」**` bold-boundary repair.

## [0.3.0-beta.5] - 2026-11-29

### Added
- **Multilingual UI (`简体中文` / `English`, `ja`/`ko` Reserved) & English Prose Typography (`english-prose`)**:
  - Built-in one-click interface language switch in Settings (`简体中文` default, `English` live, `日本語` & `한국어` reserved) localized across all UI components, Roundtrip Guard notices, updater statuses, and `SessionStart`/`PreInvocation` hook blocks while keeping typography template selection strictly independent.
  - Added built-in **`English Prose · Smart Quotes`** (`english-prose`) typography template supporting curly double/single quotes, intra-word contractions & possessives, `'90s` decade abbreviations, `'n'` (`rock ’n’ roll`), em-dashes, and ellipses while shielding code, math, GFM table separator rows, reference link definitions, CLI `--flags`, and bare URLs.
- **Customizable Quick-AI Presets (`去AI味` · `扩写`) & 3 Locked Built-In `转排版` Presets**:
  - Replaced legacy `润色/精简` bubble actions with customizable **`1. 去AI味`** and **`2. 扩写`** prompt templates editable in Settings (`AI 预设提示词模板`).
  - Added **`转排版`** (`Reformat`) bubble action backed by 3 locked built-in presets switchable in Settings: **`unicode纯文本排版`**, **`综合markdown修复`** (fixing broken CJK bold `**` emphasis boundaries, paragraph splits, and excessive blank lines), and **`obsidian语法转换`**.
- **Direct Right-Pane AI Edit + Auto-Vanishing 1-Click Undo & Context Deduplication**:
  - Removed `_meta.ui` from `amark_edit` so AI edits never spawn a permanent duplicate full-featured iframe inside the left chat stream or cross-lock the side pane.
  - Switched `amark_edit` default `delivery` to direct right-pane `apply`, displaying a lightweight single-line **`✨ AI 已完成改稿 · ↩ 一键切回原稿`** bar (coalescing multi-step AI edits within the same turn) that automatically vanishes as soon as the user resumes typing.
  - Eliminated duplicate prose context injection on selection bubble actions (**Scheme B**): prompt instructions carry zero duplicate blockquote text, relying on end-to-end `sync_ack` + `forceSelectionInject` `PreInvocation` hook injection.

### Fixed
- **Adversarial Audit Hardening (Codec, Sync, & Hot Updater)**:
  - Fixed `cleanBareAutolink` preserving `[example.com](https://example.com)` and `[**https://a.com**](https://a.com)` while keeping bare `www.`/`https://` and inline `<strong>` unlocked in WYSIWYG mode.
  - Hardened `PluginUpdater` with synchronous re-entrancy locking, streaming byte timeouts & caps (512 KB manifest / 25 MB archive / 64 MB gunzip ceiling), NTFS reserved filename checks, user-file cleanup protection, and `max-age=3600` R2 archive caching.
  - Prevented narrow-pane `onBlur` layout shifts from swallowing first clicks on Settings preset `Save` / `Reset` buttons and added runtime `sanitizeSettingsPatch()` validation.

## [0.3.0-beta.4] - 2026-11-29

### Added
- **Built-In Dual-Source One-Click Hot Updater (`R2 + GitHub Releases`)**:
  - Added built-in **「版本与一键更新」** card in Settings and subtle green badge indicator on the `⚙ 设置` trigger, powered by dual-source `latest.json` mirroring (**Cloudflare R2** mainland China zero-proxy fast lane `https://img.chuanban.cc/plugins/amark/` + **GitHub Releases** fallback with pre-release API resolution).
  - Enforces byte-length & `SHA-256` bundle verification, pure-Node `.tar.gz` unpacking (zero external CLI dependency), writer-safety gate (flushes dirty buffers & blocks when unresolved disk conflicts or pending AI proposals exist), Windows lock-free per-file atomic overwrite, automatic failure restore, and one-click rollback (`rollbackToPrevious`).
- **Full macOS × Windows Dual-Platform Parity**:
  - Switched `mcp_config.json` to direct `"command": "node"` (`${PLUGIN_ROOT}/bin/server.mjs`, leveraging Antigravity's built-in Node runtime fallback) and `hooks.json` to `"node ./bin/hook.mjs ..."`, removing all `bash`/`mv`/`zip` POSIX shell dependencies.
  - Added cross-platform filesystem & URI layer (`fsPlatform.ts` & `displayPaths.ts`) supporting Windows drive canonicalization, case-insensitive & symlink-safe `isWithinRoot` checks, `file:///c%3A/` root URI decoding, NTFS `EPERM` atomic-write fallback, portable filename validation, original `CRLF`/`LF` preservation, and OS-aware shortcut labels (`⌥⇧F` / `Alt+Shift+F`).
  - Added cross-platform `pnpm run install:plugin` (`scripts/install-plugin.mjs`) and PowerShell `install.ps1`.
- **Three Built-In CJK Typography Templates & Bidirectional Quote Conversion**:
  - Enabled live selection & persistence across **`VMark 标准中文排版`** (`vmark-default`, preserving Japanese Kana `「」`), **`轻小说 · 直角引号「」`** (`light-novel-corner`), and **`新媒体 · 无物理硬空格`** (`clean-no-space`).
  - `light-novel-corner` converts straight/curly quotes into `「」` and single-line balanced nested `『』`, unconditionally preserves consecutive fullwidth periods (`。。`, `。。。`, `。。。。`), shields Japanese kaomoji & monochrome symbols (`♡`, `♥`, `■`, `□`, `☆`, `♪`) via collision-free dynamic PUA tokens, and deterministically converts Apple color bitmap emojis into Japanese monochrome text symbols or kaomoji.
- **Standalone Dual-Skin System (`草墨石砚` × `幽森模式`) & Global-to-Chat Handoff**:
  - Built-in standalone light skin (**草墨石砚**) and dark skin (**幽森模式**) with automatic OS dark-mode follow (`system` / `light` / `dark`) in Settings.
  - Seamless handoff from `global` full-page editor (`润色 / 精简 / 提问` selection bubble) into new or active conversation side panes via atomic workspace-scoped hook claim.
- **Lossless WYSIWYG Hardening & 3-Way Merge Concurrency Safety**:
  - Added inline `MarkdownImage` TipTap extension, paragraph single-newline preservation, surgical Markdown escaping (preserving `[[wiki]]` links & `snake_case`), deterministic GFM table serialization, and automatic **Roundtrip Guard** (`assessWysiwygCompatibility`) that switches documents with footnotes, raw HTML, math blocks, or reference link definitions to lossless `Source` mode.
  - Added strict line-level 3-way merge (`threeWayMerge.ts`) across AI review proposal acceptance, external disk modifications (`flushDocToDisk` pre-write hash check + 3-choice conflict resolution banner with automatic `.md` backup), and concurrent in-flight UI syncs (`revHistory`), plus `clientId` self-echo suppression and CJK IME composition protection.

### Known Limitations
- Editing a document for the first time in `WYSIWYG` mode normalizes minor CommonMark stylistic variants (such as `*` bullet markers to `-`, `***` horizontal rules to `---`, trailing two-space hard breaks to single line breaks, or consecutive blank lines) while preserving prose, images, wiki links, tables, and single line breaks; use `Source` mode when strict byte-for-byte formatting preservation is required.
- Under extreme simultaneous typing on the exact same line while an external 3-way merge is occurring, the colliding line falls back to conflict protection to prevent silent file corruption.

## [0.3.0-beta.3] - 2026-11-29

### Added
- **Dual-Track Context System (Multi-Pill Fixed Quotes + Silent Real-Time Selection)**:
  - Explicit **`+ 固定引用`** action (available in both WYSIWYG and Source modes) queues multiple fixed quotes onto the host conversation composer via `app.updateModelContext()` (styled in understated inkstone light-gray pills, auto-cleared upon turn submission).
  - Silent background **real-time mouse selection monitoring** via `PreInvocation` hook (`bin/amark-hook`) with SHA-256 delta deduplication and automatic clear notification, paired with a meadow-green breathing live-selection capsule inside the editor.
- **Persistent Borderless Settings & 3-Tone Sync Status Capsule**:
  - Unified top header geometry across Workspace Home, Editor, and Settings with zero-shift `⚙ 设置` trigger and 3-tone sync status pill (`强化同步` green / `握手中` amber / `兜底同步` stone-gray) featuring a delayed beginner-friendly speech-bubble tooltip.
  - Global Settings page persisting font size (`紧凑 / 标准 / 舒适大字`), default editor view (`预览编辑 / 源码`), and live `CJKLetterSpacing` toggle, plus reserved slots for custom editor skins and CJK typography templates/scripts.
- **CJK Typography Optimization Rollback & Template Registry**:
  - Renamed manual typography pass to **`CJK排版优化`** (`⌥⇧F`), added strict single-step **`回滚上次排版优化`** protection (automatically disabled upon any subsequent edit), and introduced extensible `TypographyTemplate` architecture.
- **Native `.md` File Entrypoint & Cross-Workspace Single-File Grant**:
  - Added Antigravity `"file"` entrypoint support (`antigravity-file://` & explicit file links) and single-file external workspace grants (`外部路径` indicator + quick return link on home view) while keeping the session's primary workspace root strictly locked.

### Changed
- **License**: Switched public community edition license to **GNU AGPLv3 (`AGPL-3.0-only`)** with commercial dual-licensing reservation and Contributor License Grant (`CONTRIBUTING.md`), while preserving original `ISC License` notices for incorporated `xiaolai/vmark` modules in `THIRD_PARTY_NOTICES.md`.

## [0.3.0-beta.2] - 2026-11-28

### Changed
- **Session-Locked Immutable Workspace Root**:
  - Each Antigravity conversation session now binds to its own workspace root (via `SessionStart`/`PreInvocation` plugin hooks + `antigravity.google/conversation_id` MCP request metadata).
  - Removed manual workspace-switching UI controls from the home view: the conversation's workspace root is fixed and read-only, while the directory browser strictly navigates subdirectories inside that workspace root to open or create Markdown documents.

## [0.3.0-beta.1] - 2026-11-28

### Added
- **Workspace-First Side-Pane Experience (`aux_pane` & `global`)**:
  - Automatically detects active Antigravity workspace roots via MCP `roots/list` and `notifications/roots/list_changed`.
  - Built-in directory browser with instant filename filtering and one-click `.md` file creation directly inside the target directory.
- **Dual-Mode Lossless Canvas**:
  - Tiptap v3 WYSIWYG rich-text editor (GFM tables, nested task lists, floating quick-AI selection bar) + CodeMirror 6 Markdown source mode.
  - Dedicated collapsible YAML Frontmatter raw editor drawer preventing accidental metadata reformatting.
- **Native VMark CJK Typography Dual Engine**:
  - Integrated VMark's deterministic 30-module `cjkFormatter` (`⌥⇧F` / `Alt+Shift+F`, secondary `⋯` menu, or `amark_edit` `cjk_format` action) with protected-region scanning, cell-by-cell table formatting, and structural integrity verification.
  - Integrated ProseMirror `CJKLetterSpacing` optical decoration plugin (`0.05em` CJK spacing in prose, disabled inside code blocks).
- **True Local-First Auto-Save & Zero-Teardown Safety**:
  - Server-authoritative `DocumentStore` ("Role Inversion" architecture) with 80ms live sync, 450ms debounced atomic disk writeback, and synchronous `flushAllDirtyToDisk()` when the side pane closes without `ui/resource-teardown`.
  - Adaptive dual transport: authenticated loopback WebSocket (`⚡ Live WS`) with automatic zero-config fallback to `@modelcontextprotocol/ext-apps` `app.callServerTool` (`🔗 Native RPC`).
- **Antigravity Native Host Integration**:
  - Live selection pills via `app.updateModelContext()` (zero extra tool calls required to read user selection).
  - Floating quick actions via `app.sendMessage()` and optimistic `expected_revision` concurrency guard with inline `diff-match-patch` AI review banner (**Accept & Save** / **Reject**).
- **Self-Contained Portable Plugin Packaging**:
  - Added `pnpm run release:pack` and `install.sh` producing a zero-hardcoded-path `amark` plugin bundle (`< 3 MB` singlefile UI + `1.5 MB` server bundle).
