/**
 * [INPUT]: 依赖 react、lucide-react、i18n.tsx 与 protocol.ts，接收全局设置与热更新状态
 * [OUTPUT]: 对外提供 SettingsPanel 组件，展示语言、皮肤、排版规则、术语表、自动更新及 AGPL-3.0 开源致谢声明
 * [POS]: src/ui/components 的全局偏好与版本升级视图面板
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  BookOpenCheck,
  Check,
  ChevronDown,
  ChevronLeft,
  Download,
  FileCode2,
  Globe,
  LayoutList,
  Loader2,
  Lock,
  Monitor,
  Moon,
  Palette,
  RefreshCw,
  RotateCcw,
  Sliders,
  Sparkles,
  Sun,
  Wand2,
} from 'lucide-react';
import type {
  AmarkSettings,
  PluginUpdateStatus,
  TransportKind,
  TypographyTemplateId,
} from '../../shared/protocol.js';
import {
  getReformatPresetList,
  stripLegacyAmarkEditTail,
} from '../../shared/i18n/index.js';
import { getShortcutLabels } from '../../shared/displayPaths.js';
import { HeaderRightCluster } from './HeaderRightCluster.js';
import { useI18n } from '../i18n.js';

type SettingsSectionId =
  | 'ai-presets'
  | 'reformat'
  | 'glossary'
  | 'typography'
  | 'preferences'
  | 'skins';

interface SettingsPanelProps {
  settings: AmarkSettings;
  effectiveTheme: 'light' | 'dark';
  workspaceRoot: string;
  transportKind: TransportKind;
  updateStatus?: PluginUpdateStatus | null;
  shellManaged?: boolean;
  onClose: () => void;
  onUpdateSettings: (patch: Partial<AmarkSettings>) => void;
  onPluginUpdate: (action: 'check' | 'install' | 'rollback') => void;
}

export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  settings,
  effectiveTheme,
  workspaceRoot,
  transportKind,
  updateStatus = null,
  shellManaged = false,
  onClose,
  onUpdateSettings,
  onPluginUpdate,
}) => {
  const { locale, m, fmt } = useI18n();
  const s = m.settings;
  const isSystemFollow = (settings.themeMode ?? 'system') === 'system';

  const cleanSavedDeAi = stripLegacyAmarkEditTail(settings.deAiPrompt ?? '');
  const cleanSavedExpand = stripLegacyAmarkEditTail(settings.expandPrompt ?? '');
  const hasCustomDeAi = Boolean(cleanSavedDeAi);
  const hasCustomExpand = Boolean(cleanSavedExpand);

  const [deAiDraft, setDeAiDraft] = useState<string>(
    cleanSavedDeAi || m.floatingAi.deAiDefaultPrompt
  );
  const [expandDraft, setExpandDraft] = useState<string>(
    cleanSavedExpand || m.floatingAi.expandDefaultPrompt
  );
  const [glossaryDraft, setGlossaryDraft] = useState<string>(settings.translateGlossary ?? '');

  useEffect(() => {
    setGlossaryDraft(settings.translateGlossary ?? '');
  }, [settings.translateGlossary]);

  useEffect(() => {
    setDeAiDraft(cleanSavedDeAi || m.floatingAi.deAiDefaultPrompt);
  }, [cleanSavedDeAi, m.floatingAi.deAiDefaultPrompt]);

  useEffect(() => {
    setExpandDraft(cleanSavedExpand || m.floatingAi.expandDefaultPrompt);
  }, [cleanSavedExpand, m.floatingAi.expandDefaultPrompt]);

  const commitDeAiPreset = (raw: string) => {
    const trimmed = stripLegacyAmarkEditTail(raw);
    const nextVal = !trimmed || trimmed === m.floatingAi.deAiDefaultPrompt ? '' : trimmed;
    if (nextVal !== (settings.deAiPrompt ?? '')) {
      onUpdateSettings({ deAiPrompt: nextVal });
    }
    setDeAiDraft(nextVal || m.floatingAi.deAiDefaultPrompt);
  };

  const commitExpandPreset = (raw: string) => {
    const trimmed = stripLegacyAmarkEditTail(raw);
    const nextVal = !trimmed || trimmed === m.floatingAi.expandDefaultPrompt ? '' : trimmed;
    if (nextVal !== (settings.expandPrompt ?? '')) {
      onUpdateSettings({ expandPrompt: nextVal });
    }
    setExpandDraft(nextVal || m.floatingAi.expandDefaultPrompt);
  };

  const deAiDirty =
    stripLegacyAmarkEditTail(deAiDraft) !== (cleanSavedDeAi || m.floatingAi.deAiDefaultPrompt);
  const expandDirty =
    stripLegacyAmarkEditTail(expandDraft) !==
    (cleanSavedExpand || m.floatingAi.expandDefaultPrompt);

  const reformatPresets = getReformatPresetList(locale);
  const activeReformatId = settings.reformatPresetId ?? 'markdown-repair';
  const activeReformatItem =
    reformatPresets.find((p) => p.id === activeReformatId) ?? reformatPresets[0];

  const futureSkins = [
    { id: 'morandi', label: s.futureSkinMorandi, badge: s.futureSkinBadge },
    { id: 'absolutely', label: s.futureSkinParchment, badge: s.futureSkinBadge },
  ] as const;

  const typographyTemplates: ReadonlyArray<{
    id: TypographyTemplateId;
    name: string;
    desc: string;
    ruleNote?: string;
  }> = [
    {
      id: 'vmark-default',
      name: s.templates.vmarkDefault.name,
      desc: s.templates.vmarkDefault.desc,
    },
    {
      id: 'light-novel-corner',
      name: s.templates.lightNovelCorner.name,
      desc: s.templates.lightNovelCorner.desc,
      ruleNote: s.templates.lightNovelCorner.ruleNote,
    },
    {
      id: 'clean-no-space',
      name: s.templates.cleanNoSpace.name,
      desc: s.templates.cleanNoSpace.desc,
    },
    {
      id: 'english-prose',
      name: s.templates.englishProse.name,
      desc: s.templates.englishProse.desc,
      ruleNote: s.templates.englishProse.ruleNote,
    },
    {
      id: 'ja-standard',
      name: s.templates.jaStandard.name,
      desc: s.templates.jaStandard.desc,
      ruleNote: s.templates.jaStandard.ruleNote,
    },
    {
      id: 'ja-novel',
      name: s.templates.jaNovel.name,
      desc: s.templates.jaNovel.desc,
      ruleNote: s.templates.jaNovel.ruleNote,
    },
  ];

  const mirrorLabel =
    updateStatus?.mirrorId === 'cloudflare-r2'
      ? s.mirrorR2
      : updateStatus?.mirrorId === 'github-release'
        ? s.mirrorGitHub
        : updateStatus?.mirrorId === 'loopback-test'
          ? s.mirrorLoopback
          : s.mirrorDefault;

  const [openSections, setOpenSections] = useState<Record<SettingsSectionId, boolean>>({
    'ai-presets': false,
    reformat: false,
    glossary: false,
    typography: false,
    preferences: false,
    skins: false,
  });

  const activeTplId = settings.cjkTemplateId ?? 'vmark-default';
  const activeTypoTemplate =
    typographyTemplates.find((tpl) => tpl.id === activeTplId) ?? typographyTemplates[0];
  const hasGlossary = Boolean((settings.translateGlossary ?? '').trim());

  const commitGlossaryIfDirty = () => {
    const next = glossaryDraft.trim();
    if (next !== (settings.translateGlossary ?? '')) {
      onUpdateSettings({ translateGlossary: next });
    }
  };

  const toggleSection = (id: SettingsSectionId) => {
    setOpenSections((prev) => {
      const nextOpen = !prev[id];
      if (!nextOpen) {
        if (id === 'ai-presets') {
          if (deAiDirty) commitDeAiPreset(deAiDraft);
          if (expandDirty) commitExpandPreset(expandDraft);
        } else if (id === 'glossary') {
          commitGlossaryIfDirty();
        }
      }
      return { ...prev, [id]: nextOpen };
    });
  };

  const lastCheckShort = updateStatus?.lastCheckedAt
    ? new Date(updateStatus.lastCheckedAt).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      })
    : null;

  const versionHoverTip = `${mirrorLabel}${
    lastCheckShort ? fmt(s.lastCheckedSuffix, { time: lastCheckShort }) : s.quietCheckSuffix
  }`;

  const handleCloseWithFlush = () => {
    if (deAiDirty) commitDeAiPreset(deAiDraft);
    if (expandDirty) commitExpandPreset(expandDraft);
    commitGlossaryIfDirty();
    onClose();
  };

  return (
    <div className="vmark-settings-page">
      <div className={shellManaged ? 'jmark-pane-header' : 'vmark-toolbar'}>
        <div className="vmark-toolbar-group" style={{ flex: 1 }}>
          <button
            type="button"
            className={shellManaged ? 'jmark-ghost-btn' : 'vmark-btn'}
            onClick={handleCloseWithFlush}
          >
            {shellManaged ? <ChevronLeft size={14} /> : <ArrowLeft size={13} />}
            <span>{s.backBtn}</span>
          </button>
          <span className="vmark-doc-title">{s.pageTitle}</span>
        </div>

        {!shellManaged && (
          <HeaderRightCluster
            transportKind={transportKind}
            settingsOpen={true}
            hasUpdate={Boolean(updateStatus?.hasUpdate)}
            latestVersion={updateStatus?.latestVersion}
            onToggleSettings={handleCloseWithFlush}
          />
        )}
      </div>

      {/* Pinned Non-Collapsible Top Bar: Minimalist Language Switcher (Left) + Version & Upgrade (Right) */}
      <div className="vmark-settings-top-strip" data-testid="settings-top-strip">
        <div className="vmark-settings-top-bar">
          <div className="vmark-settings-top-lang" data-testid="settings-top-lang">
            <span className="vmark-settings-top-icon" title={s.langRowSub}>
              <Globe size={13} />
            </span>
            <div className="vmark-segmented vmark-segmented-compact" role="group" aria-label={s.langCardTitle}>
              <button
                type="button"
                className={locale === 'zh-CN' ? 'active' : ''}
                onClick={() => onUpdateSettings({ locale: 'zh-CN' })}
              >
                简体中文
              </button>
              <button
                type="button"
                className={locale === 'en' ? 'active' : ''}
                onClick={() => onUpdateSettings({ locale: 'en' })}
              >
                English
              </button>
              <button
                type="button"
                className={locale === 'ja' ? 'active' : ''}
                onClick={() => onUpdateSettings({ locale: 'ja' })}
              >
                日本語
              </button>
            </div>
          </div>

          <div className="vmark-settings-top-updater" data-testid="settings-top-updater">
            <span className="vmark-settings-ver-pill" title={versionHoverTip}>
              v{updateStatus?.runningVersion ?? '0.3.0'}
            </span>

            {updateStatus?.pendingActivation && (
              <span className="vmark-skin-badge">
                {fmt(s.diskReadyBadge, { version: updateStatus.installedVersion })}
              </span>
            )}

            {updateStatus?.hasUpdate && updateStatus.latestVersion && (
              <button
                type="button"
                className="vmark-btn vmark-btn-primary vmark-btn-compact"
                disabled={Boolean(updateStatus.updating || updateStatus.checking)}
                onClick={() => onPluginUpdate('install')}
                title={fmt(s.newVerCalloutTitle, { version: updateStatus.latestVersion })}
              >
                {updateStatus.updating ? (
                  <>
                    <Loader2 size={11} className="vmark-spin" />
                    <span>{s.upgradingBtn}</span>
                  </>
                ) : (
                  <>
                    <Download size={11} />
                    <span>
                      {s.upgradeNowBtn} v{updateStatus.latestVersion}
                    </span>
                  </>
                )}
              </button>
            )}

            <button
              type="button"
              className="vmark-btn vmark-btn-compact"
              disabled={Boolean(updateStatus?.checking || updateStatus?.updating)}
              onClick={() => onPluginUpdate('check')}
              title={versionHoverTip}
            >
              <RefreshCw size={11} className={updateStatus?.checking ? 'vmark-spin' : ''} />
              <span>{updateStatus?.checking ? s.checkingBtn : s.checkBtn}</span>
            </button>

            {updateStatus?.canRollback && updateStatus.rollbackVersion && (
              <button
                type="button"
                className="vmark-btn vmark-btn-compact"
                disabled={Boolean(updateStatus.checking || updateStatus.updating)}
                onClick={() => onPluginUpdate('rollback')}
                title={fmt(s.rollbackTip, { version: updateStatus.rollbackVersion })}
              >
                <RotateCcw size={11} />
                <span>{fmt(s.rollbackBtn, { version: updateStatus.rollbackVersion })}</span>
              </button>
            )}
          </div>
        </div>

        {updateStatus?.hasUpdate &&
          updateStatus.latestVersion &&
          updateStatus.changelog.length > 0 && (
            <div className="vmark-update-callout vmark-update-callout-compact">
              <div className="vmark-update-callout-title">
                {fmt(s.newVerCalloutTitle, { version: updateStatus.latestVersion })} ·{' '}
                <span className="vmark-setting-sub">{s.newVerCalloutSub}</span>
              </div>
              <ul className="vmark-update-changelog">
                {updateStatus.changelog.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </div>
          )}

        {updateStatus?.statusMessage && (
          <div className="vmark-update-notice is-ok">{updateStatus.statusMessage}</div>
        )}
        {updateStatus?.errorMessage && (
          <div className="vmark-update-notice is-err">⚠️ {updateStatus.errorMessage}</div>
        )}
      </div>

      <div className="vmark-settings-body">
        {/* 1. Quick AI Selection Prompt Presets (1. De-AI · 2. Expand) */}
        <section
          className={`vmark-settings-card is-collapsible ${openSections['ai-presets'] ? 'is-open' : ''}`}
          data-section-id="ai-presets"
        >
          <button
            type="button"
            className="vmark-settings-accordion-head"
            aria-expanded={openSections['ai-presets']}
            onClick={() => toggleSection('ai-presets')}
          >
            <span className="vmark-settings-card-title">
              <Wand2 size={14} />
              <span className="vmark-settings-card-title-text">{s.aiPresetsCardTitle}</span>
            </span>
            <span className="vmark-settings-accordion-meta">
              <span className="vmark-settings-tag is-green">
                {hasCustomDeAi || hasCustomExpand ? s.aiPresetCustomBadge : s.aiPresetsCardTag}
              </span>
              <ChevronDown
                size={14}
                className={`vmark-settings-chevron ${openSections['ai-presets'] ? 'is-open' : ''}`}
              />
            </span>
          </button>

          {openSections['ai-presets'] && (
            <div className="vmark-settings-accordion-body">
              <p className="vmark-settings-desc">{s.aiPresetsCardDesc}</p>

              <div className="vmark-preset-list">
                {/* Preset 1: De-AI */}
                <div className="vmark-preset-box">
                  <div className="vmark-preset-head">
                    <div className="vmark-tpl-title-row">
                      <Wand2 size={12} />
                      <span className="vmark-tpl-name">{s.aiPreset1Label}</span>
                      <span className="vmark-skin-badge">
                        {hasCustomDeAi ? s.aiPresetCustomBadge : s.aiPresetDefaultBadge}
                      </span>
                    </div>
                    <div className="vmark-update-btn-group">
                      {deAiDirty && (
                        <button
                          type="button"
                          className="vmark-btn vmark-btn-primary"
                          style={{ height: 22, fontSize: 11, padding: '0 8px' }}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => commitDeAiPreset(deAiDraft)}
                        >
                          <Check size={11} />
                          <span>{s.aiPresetSaveBtn}</span>
                        </button>
                      )}
                      {hasCustomDeAi && (
                        <button
                          type="button"
                          className="vmark-btn"
                          style={{ height: 22, fontSize: 11, padding: '0 8px' }}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setDeAiDraft(m.floatingAi.deAiDefaultPrompt);
                            onUpdateSettings({ deAiPrompt: '' });
                          }}
                        >
                          <RotateCcw size={11} />
                          <span>{s.aiPresetResetBtn}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <textarea
                    className="vmark-preset-textarea"
                    rows={3}
                    placeholder={s.aiPresetPlaceholder}
                    value={deAiDraft}
                    onChange={(e) => setDeAiDraft(e.target.value)}
                    onBlur={() => commitDeAiPreset(deAiDraft)}
                  />
                </div>

                {/* Preset 2: Expand */}
                <div className="vmark-preset-box">
                  <div className="vmark-preset-head">
                    <div className="vmark-tpl-title-row">
                      <Sparkles size={12} />
                      <span className="vmark-tpl-name">{s.aiPreset2Label}</span>
                      <span className="vmark-skin-badge">
                        {hasCustomExpand ? s.aiPresetCustomBadge : s.aiPresetDefaultBadge}
                      </span>
                    </div>
                    <div className="vmark-update-btn-group">
                      {expandDirty && (
                        <button
                          type="button"
                          className="vmark-btn vmark-btn-primary"
                          style={{ height: 22, fontSize: 11, padding: '0 8px' }}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => commitExpandPreset(expandDraft)}
                        >
                          <Check size={11} />
                          <span>{s.aiPresetSaveBtn}</span>
                        </button>
                      )}
                      {hasCustomExpand && (
                        <button
                          type="button"
                          className="vmark-btn"
                          style={{ height: 22, fontSize: 11, padding: '0 8px' }}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setExpandDraft(m.floatingAi.expandDefaultPrompt);
                            onUpdateSettings({ expandPrompt: '' });
                          }}
                        >
                          <RotateCcw size={11} />
                          <span>{s.aiPresetResetBtn}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <textarea
                    className="vmark-preset-textarea"
                    rows={3}
                    placeholder={s.aiPresetPlaceholder}
                    value={expandDraft}
                    onChange={(e) => setExpandDraft(e.target.value)}
                    onBlur={() => commitExpandPreset(expandDraft)}
                  />
                </div>

                <div className="vmark-readonly-prompt-head" style={{ padding: '2px 2px 0' }}>
                  <Lock size={11} />
                  <span>{s.aiPresetLockedTailNote}</span>
                </div>
              </div>
            </div>
          )}
        </section>

        {/* 2. Immutable Built-in "Reformat (转排版)" Mode Switcher */}
        <section
          className={`vmark-settings-card is-collapsible ${openSections.reformat ? 'is-open' : ''}`}
          data-section-id="reformat"
        >
          <button
            type="button"
            className="vmark-settings-accordion-head"
            aria-expanded={openSections.reformat}
            onClick={() => toggleSection('reformat')}
          >
            <span className="vmark-settings-card-title">
              <LayoutList size={14} />
              <span className="vmark-settings-card-title-text">{s.reformatCardTitle}</span>
            </span>
            <span className="vmark-settings-accordion-meta">
              <span className="vmark-settings-tag is-green">{activeReformatItem.name}</span>
              <ChevronDown
                size={14}
                className={`vmark-settings-chevron ${openSections.reformat ? 'is-open' : ''}`}
              />
            </span>
          </button>

          {openSections.reformat && (
            <div className="vmark-settings-accordion-body">
              <p className="vmark-settings-desc">{s.reformatCardDesc}</p>

              <div className="vmark-tpl-list">
                {reformatPresets.map((item, idx) => {
                  const isSelected = activeReformatItem.id === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`vmark-tpl-item ${isSelected ? 'is-selected' : ''}`}
                      onClick={() => onUpdateSettings({ reformatPresetId: item.id })}
                    >
                      <div className="vmark-tpl-main">
                        <div className="vmark-tpl-title-row">
                          {isSelected && <Check size={12} />}
                          <span className="vmark-tpl-name">
                            {idx + 1}. {item.name}
                          </span>
                          <span className="vmark-skin-badge">
                            {isSelected ? s.reformatActiveBadge : s.reformatSwitchBadge}
                          </span>
                          <span
                            className="vmark-skin-badge"
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 3,
                              opacity: 0.78,
                            }}
                          >
                            <Lock size={9} />
                            <span>{s.reformatLockedBadge}</span>
                          </span>
                        </div>
                        <div className="vmark-tpl-desc">{item.desc}</div>
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="vmark-readonly-prompt-box">
                <div className="vmark-readonly-prompt-head">
                  <Lock size={11} />
                  <span>
                    {s.reformatPromptPreviewLabel} <strong>{activeReformatItem.name}</strong>
                  </span>
                </div>
                <div className="vmark-readonly-prompt-body">{activeReformatItem.prompt}</div>
              </div>
            </div>
          )}
        </section>

        {/* 3. Optional Custom Terminology Glossary for Refined Translate */}
        <section
          className={`vmark-settings-card is-collapsible ${openSections.glossary ? 'is-open' : ''}`}
          data-section-id="glossary"
        >
          <button
            type="button"
            className="vmark-settings-accordion-head"
            aria-expanded={openSections.glossary}
            onClick={() => toggleSection('glossary')}
          >
            <span className="vmark-settings-card-title">
              <BookOpenCheck size={14} />
              <span className="vmark-settings-card-title-text">{s.glossaryCardTitle}</span>
            </span>
            <span className="vmark-settings-accordion-meta">
              <span className={`vmark-settings-tag ${hasGlossary ? 'is-green' : ''}`}>
                {s.glossaryCardTag}
              </span>
              <ChevronDown
                size={14}
                className={`vmark-settings-chevron ${openSections.glossary ? 'is-open' : ''}`}
              />
            </span>
          </button>

          {openSections.glossary && (
            <div className="vmark-settings-accordion-body">
              <p className="vmark-settings-desc">{s.glossaryCardDesc}</p>

              <div className="vmark-preset-editor">
                <textarea
                  className="vmark-preset-textarea"
                  rows={3}
                  placeholder={s.glossaryPlaceholder}
                  value={glossaryDraft}
                  onChange={(e) => setGlossaryDraft(e.target.value)}
                  onBlur={commitGlossaryIfDirty}
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 6 }}>
                  {Boolean((settings.translateGlossary ?? '').trim() || glossaryDraft.trim()) && (
                    <button
                      type="button"
                      className="vmark-btn"
                      onClick={() => {
                        setGlossaryDraft('');
                        onUpdateSettings({ translateGlossary: '' });
                      }}
                    >
                      <RotateCcw size={11} />
                      <span>{s.glossaryClearBtn}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="vmark-btn vmark-btn-primary"
                    disabled={glossaryDraft.trim() === (settings.translateGlossary ?? '').trim()}
                    onClick={() => onUpdateSettings({ translateGlossary: glossaryDraft.trim() })}
                  >
                    <Check size={11} />
                    <span>{s.glossarySaveBtn}</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>

        {/* 4. Multilingual Typography Templates (Independent of UI Locale) */}
        <section
          className={`vmark-settings-card is-collapsible ${openSections.typography ? 'is-open' : ''}`}
          data-section-id="typography"
        >
          <button
            type="button"
            className="vmark-settings-accordion-head"
            aria-expanded={openSections.typography}
            onClick={() => toggleSection('typography')}
          >
            <span className="vmark-settings-card-title">
              <Sparkles size={14} />
              <span className="vmark-settings-card-title-text">{s.typoCardTitle}</span>
            </span>
            <span className="vmark-settings-accordion-meta">
              <span className="vmark-settings-tag is-green">{activeTypoTemplate.name}</span>
              <ChevronDown
                size={14}
                className={`vmark-settings-chevron ${openSections.typography ? 'is-open' : ''}`}
              />
            </span>
          </button>

          {openSections.typography && (
            <div className="vmark-settings-accordion-body">
              <p className="vmark-settings-desc">
                {fmt(s.typoCardDesc, { shortcut: getShortcutLabels().cjkFormat })}
              </p>

              <div className="vmark-tpl-list">
                {typographyTemplates.map((tpl) => {
                  const isSelected = activeTplId === tpl.id;
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      className={`vmark-tpl-item ${isSelected ? 'is-selected' : ''}`}
                      onClick={() => onUpdateSettings({ cjkTemplateId: tpl.id })}
                    >
                      <div className="vmark-tpl-main">
                        <div className="vmark-tpl-title-row">
                          {isSelected && <Check size={12} />}
                          <span className="vmark-tpl-name">{tpl.name}</span>
                          <span className="vmark-skin-badge">
                            {isSelected ? s.typoActiveBadge : s.typoClickBadge}
                          </span>
                        </div>
                        <div className="vmark-tpl-desc">{tpl.desc}</div>
                        {tpl.ruleNote && <div className="vmark-tpl-rule-spec">{tpl.ruleNote}</div>}
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="vmark-skin-grid" style={{ paddingTop: 2 }}>
                <button type="button" className="vmark-skin-option is-reserved" disabled>
                  <span>{s.templates.koReserved}</span>
                  <span className="vmark-skin-badge">{s.typoPlannedBadge}</span>
                </button>
              </div>

              <div className="vmark-custom-script-box">
                <div style={{ minWidth: 0 }}>
                  <div
                    className="vmark-tpl-name"
                    style={{ display: 'flex', alignItems: 'center', gap: 5 }}
                  >
                    <FileCode2 size={13} />
                    <span>{s.customScriptTitle}</span>
                  </div>
                  <div className="vmark-tpl-desc">{s.customScriptDesc}</div>
                </div>
                <button type="button" className="vmark-btn" disabled title={s.customScriptTip}>
                  {s.customScriptBtn}
                </button>
              </div>
            </div>
          )}
        </section>

        {/* 5. Active Practical Editor Options */}
        <section
          className={`vmark-settings-card is-collapsible ${openSections.preferences ? 'is-open' : ''}`}
          data-section-id="preferences"
        >
          <button
            type="button"
            className="vmark-settings-accordion-head"
            aria-expanded={openSections.preferences}
            onClick={() => toggleSection('preferences')}
          >
            <span className="vmark-settings-card-title">
              <Sliders size={14} />
              <span className="vmark-settings-card-title-text">{s.prefCardTitle}</span>
            </span>
            <span className="vmark-settings-accordion-meta">
              <span className="vmark-settings-tag">
                {settings.defaultMode === 'source' ? m.toolbar.modeSource : m.toolbar.modeWysiwyg}
              </span>
              <ChevronDown
                size={14}
                className={`vmark-settings-chevron ${openSections.preferences ? 'is-open' : ''}`}
              />
            </span>
          </button>

          {openSections.preferences && (
            <div className="vmark-settings-accordion-body">
              <div className="vmark-setting-row" style={{ borderTop: 'none', paddingTop: 0 }}>
                <div>
                  <div className="vmark-setting-label">{s.fontSizeLabel}</div>
                  <div className="vmark-setting-sub">{s.fontSizeSub}</div>
                </div>
                <div className="vmark-segmented">
                  <button
                    type="button"
                    className={settings.editorFontSize === 'sm' ? 'active' : ''}
                    onClick={() => onUpdateSettings({ editorFontSize: 'sm' })}
                  >
                    {s.fontSm}
                  </button>
                  <button
                    type="button"
                    className={settings.editorFontSize === 'md' ? 'active' : ''}
                    onClick={() => onUpdateSettings({ editorFontSize: 'md' })}
                  >
                    {s.fontMd}
                  </button>
                  <button
                    type="button"
                    className={settings.editorFontSize === 'lg' ? 'active' : ''}
                    onClick={() => onUpdateSettings({ editorFontSize: 'lg' })}
                  >
                    {s.fontLg}
                  </button>
                </div>
              </div>

              <div className="vmark-setting-row">
                <div>
                  <div className="vmark-setting-label">{s.defaultViewLabel}</div>
                  <div className="vmark-setting-sub">{s.defaultViewSub}</div>
                </div>
                <div className="vmark-segmented">
                  <button
                    type="button"
                    className={settings.defaultMode === 'wysiwyg' ? 'active' : ''}
                    onClick={() => onUpdateSettings({ defaultMode: 'wysiwyg' })}
                  >
                    {m.toolbar.modeWysiwyg}
                  </button>
                  <button
                    type="button"
                    className={settings.defaultMode === 'source' ? 'active' : ''}
                    onClick={() => onUpdateSettings({ defaultMode: 'source' })}
                  >
                    {m.toolbar.modeSource}
                  </button>
                </div>
              </div>

              <div className="vmark-setting-row">
                <div>
                  <div className="vmark-setting-label">{s.visualSpacingLabel}</div>
                  <div className="vmark-setting-sub">{s.visualSpacingSub}</div>
                </div>
                <div className="vmark-segmented">
                  <button
                    type="button"
                    className={settings.cjkVisualSpacing ? 'active' : ''}
                    onClick={() => onUpdateSettings({ cjkVisualSpacing: true })}
                  >
                    {s.on}
                  </button>
                  <button
                    type="button"
                    className={!settings.cjkVisualSpacing ? 'active' : ''}
                    onClick={() => onUpdateSettings({ cjkVisualSpacing: false })}
                  >
                    {s.off}
                  </button>
                </div>
              </div>

              <div className="vmark-settings-foot">
                <span>{s.autoSaveFoot}</span>
                <span title={workspaceRoot}>
                  {fmt(s.lockedWorkspaceFoot, { root: workspaceRoot })}
                </span>
              </div>
            </div>
          )}
        </section>

        {/* 6. Built-in Day/Night Skins (草墨石砚 × 幽森模式) + System Follow — Placed at Very Bottom */}
        <section
          className={`vmark-settings-card is-collapsible ${openSections.skins ? 'is-open' : ''}`}
          data-section-id="skins"
        >
          <button
            type="button"
            className="vmark-settings-accordion-head"
            aria-expanded={openSections.skins}
            onClick={() => toggleSection('skins')}
          >
            <span className="vmark-settings-card-title">
              <Palette size={14} />
              <span className="vmark-settings-card-title-text">{s.skinCardTitle}</span>
            </span>
            <span className="vmark-settings-accordion-meta">
              <span className="vmark-settings-tag is-green">
                {effectiveTheme === 'dark' ? s.skinDarkName : s.skinLightName}
              </span>
              <ChevronDown
                size={14}
                className={`vmark-settings-chevron ${openSections.skins ? 'is-open' : ''}`}
              />
            </span>
          </button>

          {openSections.skins && (
            <div className="vmark-settings-accordion-body">
              <div className="vmark-setting-row" style={{ borderTop: 'none', paddingTop: 0 }}>
                <div>
                  <div className="vmark-setting-label">{s.themeStrategyLabel}</div>
                  <div className="vmark-setting-sub">{s.themeStrategySub}</div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className={`vmark-follow-sys-btn ${isSystemFollow ? 'is-on' : ''}`}
                    onClick={() =>
                      onUpdateSettings({
                        themeMode: isSystemFollow ? effectiveTheme : 'system',
                      })
                    }
                    title={s.followSystemTip}
                  >
                    <Monitor size={12} />
                    <span>{isSystemFollow ? s.followSystemBtnOn : s.followSystemBtnOff}</span>
                  </button>
                  <div className="vmark-segmented">
                    <button
                      type="button"
                      className={settings.themeMode === 'system' ? 'active' : ''}
                      onClick={() => onUpdateSettings({ themeMode: 'system' })}
                    >
                      {s.themeSystem}
                    </button>
                    <button
                      type="button"
                      className={settings.themeMode === 'light' ? 'active' : ''}
                      onClick={() =>
                        onUpdateSettings({ themeMode: 'light', skinPreset: 'meadow-inkstone' })
                      }
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                        <Sun size={11} /> {s.themeLight}
                      </span>
                    </button>
                    <button
                      type="button"
                      className={settings.themeMode === 'dark' ? 'active' : ''}
                      onClick={() =>
                        onUpdateSettings({ themeMode: 'dark', skinPreset: 'forest-night' })
                      }
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                        <Moon size={11} /> {s.themeDark}
                      </span>
                    </button>
                  </div>
                </div>
              </div>

              <div className="vmark-skin-grid">
                <button
                  type="button"
                  className={`vmark-skin-option ${effectiveTheme === 'light' ? 'is-selected' : ''}`}
                  onClick={() =>
                    onUpdateSettings({ themeMode: 'light', skinPreset: 'meadow-inkstone' })
                  }
                  title={s.skinLightTip}
                >
                  <span>{s.skinLightName}</span>
                  <span className="vmark-skin-badge">
                    {effectiveTheme === 'light'
                      ? isSystemFollow
                        ? s.skinAutoActive
                        : s.skinLockedActive
                      : s.skinClickSwitch}
                  </span>
                </button>

                <button
                  type="button"
                  className={`vmark-skin-option ${effectiveTheme === 'dark' ? 'is-selected' : ''}`}
                  onClick={() =>
                    onUpdateSettings({ themeMode: 'dark', skinPreset: 'forest-night' })
                  }
                  title={s.skinDarkTip}
                >
                  <span>{s.skinDarkName}</span>
                  <span className="vmark-skin-badge">
                    {effectiveTheme === 'dark'
                      ? isSystemFollow
                        ? s.skinAutoActive
                        : s.skinLockedActive
                      : s.skinClickSwitch}
                  </span>
                </button>

                {futureSkins.map((skin) => (
                  <button
                    key={skin.id}
                    type="button"
                    className="vmark-skin-option is-reserved"
                    disabled
                    title={s.futureSkinTip}
                  >
                    <span>{skin.label}</span>
                    <span className="vmark-skin-badge">{skin.badge}</span>
                  </button>
                ))}
              </div>

              <div className="vmark-setting-sub" style={{ paddingTop: 2 }}>
                {s.skinFooterHint}
              </div>
            </div>
          )}
        </section>

        <div
          style={{
            padding: '6px 4px 18px',
            fontSize: 11.5,
            opacity: 0.65,
            textAlign: 'center',
            lineHeight: 1.6,
          }}
        >
          JMark CLI (`jmark-cli`) · 基于开源项目 Amark (Anarcadia) 与 VMark (Xiaolai Li) 改造衍生 · 遵循 GNU AGPL-3.0-only 开源许可发布
        </div>
      </div>
    </div>
  );
};
