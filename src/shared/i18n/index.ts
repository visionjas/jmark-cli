import type { LocaleId, QuickAiActionKind, ReformatPresetId } from '../protocol.js';
import { buildQuickTranslateVisibleMessage } from '../translatePresets.js';
import { ZH_CN_MESSAGES, type AmarkMessages } from './zh-CN.js';
import { EN_MESSAGES } from './en.js';
import { JA_MESSAGES } from './ja.js';

export type { AmarkMessages } from './zh-CN.js';

export const REFORMAT_PRESET_IDS: ReadonlyArray<ReformatPresetId> = [
  'markdown-repair',
  'unicode-plain',
  'obsidian-syntax',
];

export interface ReformatPresetEntry {
  id: ReformatPresetId;
  name: string;
  desc: string;
  prompt: string;
}

export function getReformatPresetList(locale?: LocaleId | string | null): ReadonlyArray<ReformatPresetEntry> {
  const rp = getMessages(locale).floatingAi.reformatPresets;
  return [
    { id: 'markdown-repair', ...rp.markdownRepair },
    { id: 'unicode-plain', ...rp.unicodePlain },
    { id: 'obsidian-syntax', ...rp.obsidianSyntax },
  ];
}

export function getReformatPreset(
  locale?: LocaleId | string | null,
  presetId?: ReformatPresetId | string | null
): ReformatPresetEntry {
  const list = getReformatPresetList(locale);
  return list.find((item) => item.id === presetId) ?? list[0];
}

export interface LocaleOptionMeta {
  id: LocaleId;
  nativeLabel: string;
  englishLabel: string;
  implemented: boolean;
}

export const LOCALE_OPTIONS: ReadonlyArray<LocaleOptionMeta> = [
  { id: 'zh-CN', nativeLabel: '简体中文', englishLabel: 'Chinese (Simplified)', implemented: true },
  { id: 'en', nativeLabel: 'English', englishLabel: 'English', implemented: true },
  { id: 'ja', nativeLabel: '日本語', englishLabel: 'Japanese', implemented: true },
  { id: 'ko', nativeLabel: '한국어', englishLabel: 'Korean', implemented: false },
];

export function resolveEffectiveLocale(locale?: LocaleId | string | null): 'zh-CN' | 'en' | 'ja' {
  if (locale === 'en') return 'en';
  if (locale === 'ja') return 'ja';
  // Default to 'zh-CN'; reserved 'ko' gracefully falls back to 'zh-CN' until Phase 3
  return 'zh-CN';
}

export function getMessages(locale?: LocaleId | string | null): AmarkMessages {
  const eff = resolveEffectiveLocale(locale);
  if (eff === 'en') return EN_MESSAGES;
  if (eff === 'ja') return JA_MESSAGES;
  return ZH_CN_MESSAGES;
}

/**
 * Lightweight zero-dependency `{placeholder}` formatter.
 */
export function formatMsg(
  template: string,
  vars?: Record<string, string | number | undefined | null>
): string {
  if (!vars) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, key: string) => {
    const val = vars[key];
    return val === undefined || val === null ? '' : String(val);
  });
}

/**
 * Strip legacy `amark_edit` boilerplate from previously saved user custom presets so
 * migrating users never see or send duplicated writeback tails.
 */
export function stripLegacyAmarkEditTail(rawPrompt: string): string {
  if (!rawPrompt) return '';
  const cleaned = rawPrompt
    .replace(
      /[，,；;。.\s]*(?:并)?(?:完成后请|请)?(?:直接)?调用\s*`?amark_edit`?[^。\r\n]*[。.]?\s*$/iu,
      ''
    )
    .replace(
      /[,;.\s]*(?:and\s+)?call\s+`?amark_edit`?\s+directly\s+to\s+update\s+the\s+right-pane\s+document\s+in\s+place\.?\s*$/iu,
      ''
    )
    .replace(
      /[、。.\s]*完了後[、\s]*ただちに\s*`?amark_edit`?\s*を呼び出して右側の本文を直接置換してください[。.]?\s*$/iu,
      ''
    )
    .trim();
  return cleaned || rawPrompt.trim();
}

export function resolveActionLockedSuffix(
  actionKind: QuickAiActionKind,
  locale?: LocaleId | string | null
): string {
  if (actionKind === 'quick_translate') return '';
  const m = getMessages(locale);
  return actionKind === 'ask' ? m.app.quickAiAskSuffix : m.app.quickAiRewriteSuffix;
}

export function buildQuickAiChatMessage(params: {
  actionKind: QuickAiActionKind;
  promptPrefix: string;
  doc: string;
  fromLine: number;
  toLine: number;
  revision: string;
  locale?: LocaleId | string | null;
}): string {
  if (params.actionKind === 'quick_translate') {
    return buildQuickTranslateVisibleMessage({
      doc: params.doc,
      fromLine: params.fromLine,
      toLine: params.toLine,
      revision: params.revision,
      uiLocale: params.locale,
    });
  }
  const m = getMessages(params.locale);
  const cleanPrompt = stripLegacyAmarkEditTail(params.promptPrefix);
  const suffix = resolveActionLockedSuffix(params.actionKind, params.locale);
  return formatMsg(m.app.quickAiMessage, {
    prompt: cleanPrompt,
    suffix,
    doc: params.doc,
    from: params.fromLine,
    to: params.toLine,
    rev: params.revision,
  });
}

/**
 * Format a selection snippet into a compact `"head……tail"` summary (codepoint-safe for surrogate pairs/Emoji).
 * Short selections (`<= maxEdgeChars * 2 + 2` codepoints) are returned intact without inserting `……`.
 */
export function summarizeSelectionHeadTail(rawText: string, maxEdgeChars = 12): string {
  const clean = String(rawText || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  const codepoints = Array.from(clean);
  if (codepoints.length <= maxEdgeChars * 2 + 2) {
    return clean;
  }
  const rawHead = codepoints.slice(0, maxEdgeChars).join('').trimEnd();
  const rawTail = codepoints.slice(-maxEdgeChars).join('').trimStart();
  const head = rawHead.replace(/[，,、；;：:\s]+$/u, '') || rawHead;
  const tail = rawTail.replace(/^[，,。、；;：:！!？?·\s]+/u, '') || rawTail;
  return `${head}……${tail}`;
}
