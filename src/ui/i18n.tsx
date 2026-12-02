import React, { createContext, useContext, useEffect, useMemo } from 'react';
import type { LocaleId, ReformatPresetId } from '../shared/protocol.js';
import {
  formatMsg,
  getMessages,
  getReformatPreset,
  resolveEffectiveLocale,
  stripLegacyAmarkEditTail,
  type AmarkMessages,
  type ReformatPresetEntry,
} from '../shared/i18n/index.js';

interface I18nContextValue {
  locale: 'zh-CN' | 'en' | 'ja';
  rawLocale: LocaleId;
  m: AmarkMessages;
  fmt: typeof formatMsg;
  effectiveDeAiPrompt: string;
  effectiveExpandPrompt: string;
  effectiveReformatPreset: ReformatPresetEntry;
}

const DEFAULT_MESSAGES = getMessages('zh-CN');

const DEFAULT_VALUE: I18nContextValue = {
  locale: 'zh-CN',
  rawLocale: 'zh-CN',
  m: DEFAULT_MESSAGES,
  fmt: formatMsg,
  effectiveDeAiPrompt: DEFAULT_MESSAGES.floatingAi.deAiDefaultPrompt,
  effectiveExpandPrompt: DEFAULT_MESSAGES.floatingAi.expandDefaultPrompt,
  effectiveReformatPreset: getReformatPreset('zh-CN', 'markdown-repair'),
};

const I18nContext = createContext<I18nContextValue>(DEFAULT_VALUE);

export const I18nProvider: React.FC<{
  locale?: LocaleId;
  deAiPrompt?: string;
  expandPrompt?: string;
  reformatPresetId?: ReformatPresetId;
  children: React.ReactNode;
}> = ({
  locale = 'zh-CN',
  deAiPrompt = '',
  expandPrompt = '',
  reformatPresetId = 'markdown-repair',
  children,
}) => {
  const effective = resolveEffectiveLocale(locale);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = effective;
      document.documentElement.dataset.locale = effective;
    }
  }, [effective]);

  const value = useMemo<I18nContextValue>(() => {
    const msgs = getMessages(effective);
    return {
      locale: effective,
      rawLocale: locale,
      m: msgs,
      fmt: formatMsg,
      effectiveDeAiPrompt:
        stripLegacyAmarkEditTail(deAiPrompt) || msgs.floatingAi.deAiDefaultPrompt,
      effectiveExpandPrompt:
        stripLegacyAmarkEditTail(expandPrompt) || msgs.floatingAi.expandDefaultPrompt,
      effectiveReformatPreset: getReformatPreset(effective, reformatPresetId),
    };
  }, [effective, locale, deAiPrompt, expandPrompt, reformatPresetId]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
