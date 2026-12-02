import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LOCALE_OPTIONS,
  REFORMAT_PRESET_IDS,
  buildQuickAiChatMessage,
  formatMsg,
  getMessages,
  getReformatPreset,
  getReformatPresetList,
  resolveEffectiveLocale,
  stripLegacyAmarkEditTail,
} from '../src/shared/i18n/index.js';
import { ZH_CN_MESSAGES } from '../src/shared/i18n/zh-CN.js';
import { EN_MESSAGES } from '../src/shared/i18n/en.js';
import { JA_MESSAGES } from '../src/shared/i18n/ja.js';
import { optimizeCjkTypography } from '../src/shared/cjkTransform.js';
import {
  assessWysiwygCompatibility,
  htmlToMarkdownBody,
  markdownBodyToHtml,
} from '../src/shared/markdownCodec.js';
import { DocumentStore } from '../src/server/documentStore.js';
import { runHookFromPayload } from '../src/hook/index.js';

function extractPlaceholders(s: string): string[] {
  const matches = [...s.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]);
  return [...new Set(matches)].sort();
}

function collectLeafEntries(
  obj: Record<string, unknown>,
  prefix = ''
): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  for (const [k, v] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out.push({ key: fullKey, value: v });
    } else if (v && typeof v === 'object') {
      out.push(...collectLeafEntries(v as Record<string, unknown>, fullKey));
    }
  }
  return out;
}

describe('Multilingual i18n Pack (zh-CN / en + ja/ko Roadmap) & English Prose Typography', () => {
  const tempDirs: string[] = [];

  function mkTemp(prefix: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(d);
    return d;
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('maintains 100% key and {placeholder} parity across built-in zh-CN, en, and ja dictionaries', () => {
    expect(LOCALE_OPTIONS.map((o) => o.id)).toEqual(['zh-CN', 'en', 'ja', 'ko']);
    expect(LOCALE_OPTIONS.filter((o) => o.implemented).map((o) => o.id)).toEqual([
      'zh-CN',
      'en',
      'ja',
    ]);
    expect(resolveEffectiveLocale(undefined)).toBe('zh-CN');
    expect(resolveEffectiveLocale('en')).toBe('en');
    expect(resolveEffectiveLocale('ja')).toBe('ja');
    expect(resolveEffectiveLocale('ko')).toBe('zh-CN');

    const zhLeaves = collectLeafEntries(ZH_CN_MESSAGES as unknown as Record<string, unknown>);
    const enLeaves = collectLeafEntries(EN_MESSAGES as unknown as Record<string, unknown>);
    const jaLeaves = collectLeafEntries(JA_MESSAGES as unknown as Record<string, unknown>);

    expect(enLeaves.map((e) => e.key)).toEqual(zhLeaves.map((e) => e.key));
    expect(jaLeaves.map((e) => e.key)).toEqual(zhLeaves.map((e) => e.key));

    for (let i = 0; i < zhLeaves.length; i++) {
      const zh = zhLeaves[i];
      const en = enLeaves[i];
      const ja = jaLeaves[i];
      if (!zh.key.endsWith('.ruleNote')) {
        expect(zh.value.length, `zh-CN empty key: ${zh.key}`).toBeGreaterThan(0);
        expect(en.value.length, `en empty key: ${en.key}`).toBeGreaterThan(0);
        expect(ja.value.length, `ja empty key: ${ja.key}`).toBeGreaterThan(0);
      }
      expect(
        extractPlaceholders(en.value),
        `en placeholder mismatch at ${zh.key}`
      ).toEqual(extractPlaceholders(zh.value));
      expect(
        extractPlaceholders(ja.value),
        `ja placeholder mismatch at ${zh.key}`
      ).toEqual(extractPlaceholders(zh.value));
    }

    expect(formatMsg(getMessages('en').header.updateAvailableTitle, { version: '0.4.0' })).toContain(
      'v0.4.0'
    );
    expect(formatMsg(getMessages('ja').header.updateAvailableTitle, { version: '0.4.0' })).toContain(
      'v0.4.0'
    );
    // Scheme B deduplication guard: quickAiMessage must NOT embed `{quote}` in chat message
    expect(ZH_CN_MESSAGES.app.quickAiMessage).not.toContain('{quote}');
    expect(EN_MESSAGES.app.quickAiMessage).not.toContain('{quote}');
    expect(JA_MESSAGES.app.quickAiMessage).not.toContain('{quote}');

    // User-facing preset templates must stay 100% free of `amark_edit` tool boilerplate across all 3 locales,
    // while `buildQuickAiChatMessage` automatically locks and appends the right suffix per button action!
    for (const dict of [ZH_CN_MESSAGES, EN_MESSAGES, JA_MESSAGES]) {
      expect(dict.floatingAi.deAiDefaultPrompt).not.toContain('amark_edit');
      expect(dict.floatingAi.expandDefaultPrompt).not.toContain('amark_edit');
      expect(dict.floatingAi.reformatPresets.unicodePlain.prompt).not.toContain('amark_edit');
      expect(dict.floatingAi.reformatPresets.markdownRepair.prompt).not.toContain('amark_edit');
      expect(dict.floatingAi.reformatPresets.obsidianSyntax.prompt).not.toContain('amark_edit');
    }

    const deAiMsg = buildQuickAiChatMessage({
      actionKind: 'de_ai',
      promptPrefix: '用冷峻白描重写，并直接调用 amark_edit 在右侧正文中原位替换',
      doc: 'draft.md',
      fromLine: 3,
      toLine: 8,
      revision: 'rev-2',
      locale: 'zh-CN',
    });
    expect(stripLegacyAmarkEditTail('用冷峻白描重写，并直接调用 amark_edit 在右侧正文中原位替换')).toBe(
      '用冷峻白描重写'
    );
    expect(deAiMsg.match(/amark_edit/g)?.length).toBe(1);
    expect(deAiMsg).toContain('原位替换');

    const askMsgJa = buildQuickAiChatMessage({
      actionKind: 'ask',
      promptPrefix: 'この段落の論理構造は自然ですか？',
      doc: 'draft.md',
      fromLine: 1,
      toLine: 4,
      revision: 'rev-1',
      locale: 'ja',
    });
    expect(askMsgJa).toContain('質問への回答のみの場合はそのまま返答');
  });

  it('defaults to zh-CN and persists one-click locale switching while keeping typography template independent', () => {
    const dataDir = mkTemp('amark-i18n-data-');
    const wsDir = mkTemp('amark-i18n-ws-');

    const store1 = new DocumentStore({ dataDir, workspaceDir: wsDir });
    try {
      const initSnap = store1.getSnapshot('s1');
      expect(initSnap.settings.locale).toBe('zh-CN');
      expect(initSnap.settings.cjkTemplateId).toBe('vmark-default');

      // User selects Light Novel corner-quote template, customizes De-AI & Expand prompts, then switches UI language to English
      store1.updateSettings(
        {
          cjkTemplateId: 'light-novel-corner',
          deAiPrompt: '用鲁迅白描冷峻笔法去AI味并走 propose 审阅',
          expandPrompt: '补充环境光影与人物微动作细节',
        },
        's1'
      );
      const enSnap = store1.updateSettings({ locale: 'en' }, 's1');
      expect(enSnap.settings.locale).toBe('en');
      expect(enSnap.settings.cjkTemplateId).toBe('light-novel-corner');
      expect(enSnap.settings.deAiPrompt).toBe('用鲁迅白描冷峻笔法去AI味并走 propose 审阅');
      expect(enSnap.settings.expandPrompt).toBe('补充环境光影与人物微动作细节');
    } finally {
      store1.closeWatchers();
    }

    // Re-instantiate store from disk to verify persistence across sessions, then test reset to default ('')
    const store2 = new DocumentStore({ dataDir, workspaceDir: wsDir });
    try {
      const restored = store2.getSnapshot('s1');
      expect(restored.settings.locale).toBe('en');
      expect(restored.settings.cjkTemplateId).toBe('light-novel-corner');
      expect(restored.settings.deAiPrompt).toBe('用鲁迅白描冷峻笔法去AI味并走 propose 审阅');
      expect(restored.settings.expandPrompt).toBe('补充环境光影与人物微动作细节');

      const resetSnap = store2.updateSettings({ deAiPrompt: '', expandPrompt: '' }, 's1');
      expect(resetSnap.settings.deAiPrompt).toBe('');
      expect(resetSnap.settings.expandPrompt).toBe('');

      // Verify 3 immutable built-in "转排版 (Reformat)" presets (#1 markdown-repair default, #2 unicode-plain, #3 composite obsidian-syntax)
      expect(REFORMAT_PRESET_IDS).toEqual([
        'markdown-repair',
        'unicode-plain',
        'obsidian-syntax',
      ]);
      expect(getReformatPreset('zh-CN').id).toBe('markdown-repair');
      expect(getReformatPreset('en').id).toBe('markdown-repair');
      expect(getReformatPreset('ja').id).toBe('markdown-repair');

      const zhPresets = getReformatPresetList('zh-CN');
      expect(zhPresets.map((p) => p.name)).toEqual([
        '综合markdown修复',
        'unicode纯文本排版',
        'obsidian语法转换',
      ]);
      expect(getReformatPreset('zh-CN', 'markdown-repair').prompt).toContain('**...**');

      for (const loc of ['zh-CN', 'en', 'ja'] as const) {
        const obsPrompt = getReformatPreset(loc, 'obsidian-syntax').prompt;
        expect(obsPrompt).toContain('Obsidian');
        expect(obsPrompt).toContain('\\*\\*');
        expect(obsPrompt).toContain('<strong>');
        expect(obsPrompt).toContain('\\|');
        expect(obsPrompt).toContain('https://');
        expect(obsPrompt).toContain('"[[...]]"');
      }

      const rfSnap = store2.updateSettings({ reformatPresetId: 'unicode-plain' }, 's1');
      expect(rfSnap.settings.reformatPresetId).toBe('unicode-plain');
    } finally {
      store2.closeWatchers();
    }
  });

  it('adapts PreInvocation / SessionStart hook blocks and executable-script guard notices to English when locale=en', () => {
    const mdWithScript = 'Paragraph\n\n<script>alert(1)</script>\n';
    expect(assessWysiwygCompatibility(mdWithScript, 'zh-CN').reason).toContain('HTML');
    expect(assessWysiwygCompatibility(mdWithScript, 'en').reason).toContain('HTML');

    const dataDir = mkTemp('amark-i18n-hook-');
    const wsDir = mkTemp('amark-i18n-hook-ws-');
    const draftPath = path.join(wsDir, 'essay.md');
    fs.writeFileSync(draftPath, '# Essay\n\nSelected English paragraph.\n', 'utf8');

    const store = new DocumentStore({ dataDir, workspaceDir: wsDir });
    try {
      store.updateSettings({ locale: 'en' }, 'conv-en');
      const opened = store.openFile(draftPath, { sessionId: 'conv-en' });
      store.syncFromUi({
        sessionId: 'conv-en',
        docId: opened.docId,
        content: opened.content,
        expectedRevision: opened.revision,
        selection: {
          text: 'Selected English paragraph.',
          isEmpty: false,
          fromLine: 3,
          toLine: 3,
          mode: 'wysiwyg',
        },
      });

      const hookOut = runHookFromPayload(
        {
          conversationId: 'conv-en',
          invocationNum: 1,
          workspacePaths: [wsDir],
        },
        'pre-invocation',
        dataDir
      ) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };

      const sysMsg = hookOut.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
      expect(sysMsg).toContain('[Amark Live Selection Monitor');
      expect(sysMsg).toContain('Selected English paragraph.');
    } finally {
      store.closeWatchers();
    }
  });

  it('formats English prose smart quotes, contractions, decades, dashes & ellipses without touching code or ASCII commas', () => {
    const input = [
      '---',
      'title: "raw-yaml-stays-straight"',
      '---',
      '',
      '# "The \'90s Writer\'s Craft" -- A Study...',
      '',
      'She said, "Don\'t worry, \'tis only a \'short\' pause -- wait..." and smiled.',
      '',
      'Inline `"straight" -- ...` and [URL](https://example.com/a--b?q="test") stay intact.',
      '',
      '```ts',
      'const raw = "don\'t touch -- or ... inside code";',
      '```',
      '',
      '---',
      '',
    ].join('\n');

    const output = optimizeCjkTypography(input, 'english-prose');

    expect(output).toContain('title: "raw-yaml-stays-straight"');
    expect(output).toContain('# “The ’90s Writer’s Craft” — A Study…');
    expect(output).toContain(
      'She said, “Don’t worry, ’tis only a ‘short’ pause — wait…” and smiled.'
    );
    // ASCII commas and periods must NEVER become fullwidth CJK punctuation
    expect(output).not.toContain('，');
    expect(output).not.toContain('。');
    // Protected regions and horizontal rule remain untouched
    expect(output).toContain('Inline `"straight" -- ...`');
    expect(output).toContain('https://example.com/a--b?q="test"');
    expect(output).toContain('const raw = "don\'t touch -- or ... inside code";');
    expect(output.trimEnd().endsWith('---')).toBe(true);

    // Sonnet P1-2 / P2-8 regression guards:
    // 2-dash GFM table separator `|--|--|`, bare URLs with `'`/`--`, `[ref]:` definitions, CLI `--force`, and `rock 'n' roll`
    const edgeInput = [
      '| Col A | Col B |',
      '|--|--|',
      '| "cell" | --force |',
      '',
      'Visit https://a.com/it\'s/page--x and listen to rock \'n\' roll.',
      '',
      '[ref]: https://a.com "Title"',
      '',
    ].join('\n');
    const edgeOut = optimizeCjkTypography(edgeInput, 'english-prose');
    expect(edgeOut).toContain('https://a.com/it\'s/page--x');
    expect(edgeOut).toContain('--force');
    expect(edgeOut).toContain('rock ’n’ roll');
    expect(edgeOut).toContain('[ref]: https://a.com "Title"');
    expect(edgeOut).not.toContain('|—|');
  });

  it('preserves explicit [example.com](https://...) and [**https://a.com**](https://a.com) links on WYSIWYG roundtrip (Sonnet P1-1)', () => {
    const md = [
      'Explicit domain link: [example.com](https://example.com) and [a.com](https://a.com/).',
      '',
      'Styled URL link: [**https://a.com**](https://a.com).',
      '',
      'Bare domain in prose: www.nationalaffairs.com stays bare.',
      '',
    ].join('\n');
    const rt = htmlToMarkdownBody(markdownBodyToHtml(md));
    expect(rt).toContain('[example.com](https://example.com)');
    expect(rt).toContain('[a.com](https://a.com/)');
    expect(rt).toContain('[**https://a.com**](https://a.com)');
    expect(rt).toContain('www.nationalaffairs.com stays bare.');
    expect(rt).not.toContain('[www.nationalaffairs.com]');
  });

  it('coalesces multi-step AI apply edits into a single full-turn undo, enforces forceSelectionInject, and sanitizes malformed settings patches', () => {
    const dataDir = mkTemp('amark-sonnet-p1-');
    const wsDir = mkTemp('amark-sonnet-p1-ws-');
    const filePath = path.join(wsDir, 'multi.md');
    fs.writeFileSync(filePath, '第一处原文。\n\n第二处原文。\n', 'utf8');

    const store = new DocumentStore({ dataDir, workspaceDir: wsDir });
    try {
      // Runtime settings sanitizer rejects bogus non-string / invalid enum values (`P2-1`)
      const sanitizedSnap = store.updateSettings(
        {
          deAiPrompt: 12345 as unknown as string,
          locale: 'evil-locale' as unknown as 'en',
        },
        's-multi'
      );
      expect(typeof sanitizedSnap.settings.deAiPrompt).toBe('string');
      expect(sanitizedSnap.settings.locale).toBe('zh-CN');

      const opened = store.openFile(filePath, { sessionId: 's-multi' });

      // Agent performs 2 consecutive `replace_match` edits in a single turn (`P1-6`)
      store.applyAgentEdit({
        sessionId: 's-multi',
        action: 'replace_match',
        search: '第一处原文。',
        replace: '第一处 AI 改稿。',
        summary: '润色',
      });
      const step2 = store.applyAgentEdit({
        sessionId: 's-multi',
        action: 'replace_match',
        search: '第二处原文。',
        replace: '第二处 AI 改稿。',
        summary: '润色',
      });
      expect(step2.ok).toBe(true);
      if (!step2.ok) return;
      expect(step2.snapshot.lastAiEdit?.stepCount).toBe(2);
      // Lightweight snapshot must NOT carry raw beforeContent/afterContent (`P2-2`)
      expect('beforeContent' in (step2.snapshot.lastAiEdit ?? {})).toBe(false);

      // Clicking Undo reverts BOTH steps back to the original document!
      const undone = store.resolveProposal(opened.docId, 'undo_ai', 's-multi');
      expect(undone.content).toBe('第一处原文。\n\n第二处原文。\n');

      // Scheme B `forceSelectionInject` guarantees re-clicking an AI preset on the SAME selection re-injects (`P1-5`)
      const sel = {
        text: '第一处原文。',
        isEmpty: false,
        fromLine: 1,
        toLine: 1,
        mode: 'wysiwyg' as const,
      };
      store.syncFromUi({
        sessionId: 's-multi',
        docId: opened.docId,
        content: undone.content,
        selection: sel,
        forceSelectionInject: true,
      });
      const hook1 = runHookFromPayload(
        { conversationId: 's-multi', invocationNum: 1, workspacePaths: [wsDir] },
        'pre-invocation',
        dataDir
      ) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
      expect(hook1.injectSteps?.[0]?.systemMessage?.systemMessage).toContain('第一处原文。');

      // Mid-turn tool step (`invocationNum: 2`) does NOT inflate sameCount or spam selection noise
      const hookMid = runHookFromPayload(
        { conversationId: 's-multi', invocationNum: 2, workspacePaths: [wsDir] },
        'pre-invocation',
        dataDir
      ) as { injectSteps?: unknown[] };
      expect(hookMid.injectSteps).toBeUndefined();

      // Re-clicking another quick-AI action (`forceSelectionInject: true`) on the EXACT same selection injects again!
      store.syncFromUi({
        sessionId: 's-multi',
        docId: opened.docId,
        content: undone.content,
        selection: sel,
        forceSelectionInject: true,
      });
      const hook2 = runHookFromPayload(
        { conversationId: 's-multi', invocationNum: 1, workspacePaths: [wsDir] },
        'pre-invocation',
        dataDir
      ) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
      expect(hook2.injectSteps?.[0]?.systemMessage?.systemMessage).toContain('第一处原文。');
    } finally {
      store.closeWatchers();
    }
  });

  it('keeps WYSIWYG unlocked on Unicode plain-text layouts with bare www/https URLs & <strong> tags, and supports direct AI apply + 1-click undo + auto-clear on typing', () => {
    const unicodeDoc = [
      '【深度阅读为何如此重要？】',
      '════════════════════════════',
      '▍ 原发布于 www.nationalaffairs.com · Adam Garfinkle',
      '',
      '◆ 回望 1948 年，<strong>第一步：</strong> 后续正文 https://example.com 正常渲染。',
      '',
    ].join('\n');

    const guardCheck = assessWysiwygCompatibility(unicodeDoc, 'zh-CN');
    expect(guardCheck).toEqual({ safe: true });

    const dataDir = mkTemp('amark-ai-undo-');
    const wsDir = mkTemp('amark-ai-undo-ws-');
    const filePath = path.join(wsDir, 'note.md');
    fs.writeFileSync(filePath, '# 原始标题\n\n第一段原稿。\n', 'utf8');

    const store = new DocumentStore({ dataDir, workspaceDir: wsDir });
    try {
      const opened = store.openFile(filePath, { sessionId: 's-undo' });
      // Default applyAgentEdit (omitting delivery) applies directly and records lastAiEdit
      const editRes = store.applyAgentEdit({
        sessionId: 's-undo',
        action: 'replace_match',
        search: '# 原始标题',
        replace: '【原始标题】\n════════════',
        summary: '转排版：Unicode 标题',
      });
      expect(editRes.ok).toBe(true);
      if (!editRes.ok) return;
      expect(editRes.mode).toBe('applied');
      expect(editRes.snapshot.content).toContain('【原始标题】');
      expect(editRes.snapshot.lastAiEdit?.summary).toBe('转排版：Unicode 标题');

      // One-click undo (`undo_ai`) restores exact pre-AI content and clears lastAiEdit
      const undone = store.resolveProposal(opened.docId, 'undo_ai', 's-undo');
      expect(undone.content).toBe('# 原始标题\n\n第一段原稿。\n');
      expect(undone.lastAiEdit).toBeNull();

      // Apply another AI edit, then simulate user typing -> lastAiEdit auto-vanishes!
      const editRes2 = store.applyAgentEdit({
        sessionId: 's-undo',
        action: 'replace_match',
        search: '第一段原稿。',
        replace: '第一段 AI 改稿。',
        summary: '去AI味改写',
      });
      expect(editRes2.ok && editRes2.snapshot.lastAiEdit).toBeTruthy();

      const afterUserTyping = store.syncFromUi({
        sessionId: 's-undo',
        docId: opened.docId,
        content: '# 原始标题\n\n第一段 AI 改稿。用户继续手写补充一句。\n',
        expectedRevision: editRes2.ok ? editRes2.snapshot.revision : undefined,
      });
      expect(afterUserTyping.snapshot.lastAiEdit).toBeNull();
    } finally {
      store.closeWatchers();
    }
  });
});
