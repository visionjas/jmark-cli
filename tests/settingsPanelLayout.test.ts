// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_AMARK_SETTINGS,
  type AmarkSettings,
  type PluginUpdateStatus,
} from '../src/shared/protocol.js';
import { SettingsPanel } from '../src/ui/components/SettingsPanel.js';
import { I18nProvider } from '../src/ui/i18n.js';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('SettingsPanel UI layout (pinned top bar + default-collapsed accordions + skins last)', () => {
  let hostEl: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    root = createRoot(hostEl);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    hostEl.remove();
  });

  const renderPanel = (
    settingsOverrides: Partial<AmarkSettings> = {},
    updateOverrides: Partial<PluginUpdateStatus> | null = null,
    handlers: {
      onUpdateSettings?: (patch: Partial<AmarkSettings>) => void;
      onPluginUpdate?: (action: 'check' | 'install' | 'rollback') => void;
      onClose?: () => void;
    } = {}
  ) => {
    const settings: AmarkSettings = { ...DEFAULT_AMARK_SETTINGS, ...settingsOverrides };
    const updateStatus: PluginUpdateStatus | null = updateOverrides
      ? {
          runningVersion: '0.4.1-beta.2',
          installedVersion: '0.4.1-beta.2',
          latestVersion: '0.4.1-beta.2',
          hasUpdate: false,
          pendingActivation: false,
          checking: false,
          updating: false,
          canRollback: false,
          rollbackVersion: null,
          mirrorId: 'cloudflare-r2',
          releasedAt: null,
          lastCheckedAt: null,
          changelog: [],
          statusMessage: null,
          errorMessage: null,
          fullReleaseUrl: null,
          ...updateOverrides,
        }
      : null;

    const panelEl = React.createElement(SettingsPanel, {
      settings,
      effectiveTheme: 'light',
      workspaceRoot: '/mock/workspace',
      transportKind: 'ws',
      updateStatus,
      onClose: handlers.onClose ?? vi.fn(),
      onUpdateSettings: handlers.onUpdateSettings ?? vi.fn(),
      onPluginUpdate: handlers.onPluginUpdate ?? vi.fn(),
    });

    act(() => {
      root.render(
        React.createElement(I18nProvider, {
          locale: settings.locale,
          children: panelEl,
        })
      );
    });
  };

  it('renders non-collapsible pinned top strip with minimalist language bar and side-by-side updater without large locale bubble cards', () => {
    const onUpdateSettings = vi.fn();
    const onPluginUpdate = vi.fn();

    renderPanel(
      { locale: 'zh-CN' },
      {
        runningVersion: '0.4.1-beta.2',
        latestVersion: '0.4.2',
        hasUpdate: true,
        changelog: ['Faster tooltip & compact settings'],
      },
      { onUpdateSettings, onPluginUpdate }
    );

    const topStrip = hostEl.querySelector('[data-testid="settings-top-strip"]');
    const topLang = hostEl.querySelector('[data-testid="settings-top-lang"]');
    const topUpdater = hostEl.querySelector('[data-testid="settings-top-updater"]');
    const settingsBody = hostEl.querySelector('.vmark-settings-body');

    expect(topStrip).not.toBeNull();
    expect(topLang).not.toBeNull();
    expect(topUpdater).not.toBeNull();
    expect(settingsBody).not.toBeNull();
    // Top strip stays outside/above scrollable body so it remains permanently pinned
    expect(settingsBody?.contains(topStrip!)).toBe(false);

    // Language bar keeps only narrow 3-button segmented control, no large 한국어 bubble card in top strip
    const langButtons = Array.from(topLang!.querySelectorAll('button')).map((b) =>
      b.textContent?.trim()
    );
    expect(langButtons).toEqual(['简体中文', 'English', '日本語']);
    expect(topStrip!.querySelector('.vmark-skin-grid')).toBeNull();
    expect(topStrip!.textContent).not.toContain('한국어');

    // Clicking English updates locale immediately
    act(() => {
      topLang!.querySelectorAll('button')[1].click();
    });
    expect(onUpdateSettings).toHaveBeenCalledWith({ locale: 'en' });

    // Side-by-side updater displays version pill + one-click upgrade + check update
    expect(topUpdater!.textContent).toContain('v0.4.1-beta.2');
    expect(topUpdater!.textContent).toContain('v0.4.2');

    const upgradeBtn = topUpdater!.querySelector('.vmark-btn-primary') as HTMLButtonElement | null;
    expect(upgradeBtn).not.toBeNull();
    act(() => {
      upgradeBtn!.click();
    });
    expect(onPluginUpdate).toHaveBeenCalledWith('install');
  });

  it('renders all lower menu items as single-line accordions collapsed by default, toggles open/closed on click, and places skins at the very bottom', () => {
    renderPanel();

    const sections = Array.from(
      hostEl.querySelectorAll('.vmark-settings-body > section.vmark-settings-card.is-collapsible')
    );
    const sectionIds = sections.map((sec) => sec.getAttribute('data-section-id'));

    expect(sectionIds).toEqual([
      'ai-presets',
      'reformat',
      'glossary',
      'typography',
      'preferences',
      'skins',
    ]);
    // Appearance skins strictly at the very bottom
    expect(sectionIds.at(-1)).toBe('skins');

    // Every section is collapsed by default
    for (const sec of sections) {
      const trigger = sec.querySelector('.vmark-settings-accordion-head');
      expect(trigger?.getAttribute('aria-expanded')).toBe('false');
      expect(sec.querySelector('.vmark-settings-accordion-body')).toBeNull();
    }

    // Click Skins header -> expands downward
    const skinsSection = sections.at(-1)!;
    const skinsTrigger = skinsSection.querySelector(
      '.vmark-settings-accordion-head'
    ) as HTMLButtonElement;

    act(() => {
      skinsTrigger.click();
    });
    expect(skinsTrigger.getAttribute('aria-expanded')).toBe('true');
    expect(skinsSection.querySelector('.vmark-settings-accordion-body')).not.toBeNull();
    expect(skinsSection.querySelector('.vmark-skin-grid')).not.toBeNull();

    // Click Skins header again -> collapses back to single line
    act(() => {
      skinsTrigger.click();
    });
    expect(skinsTrigger.getAttribute('aria-expanded')).toBe('false');
    expect(skinsSection.querySelector('.vmark-settings-accordion-body')).toBeNull();

    // Expand all 6 sections simultaneously -> all 6 bodies render completely
    act(() => {
      for (const sec of sections) {
        (sec.querySelector('.vmark-settings-accordion-head') as HTMLButtonElement).click();
      }
    });
    for (const sec of sections) {
      expect(sec.querySelector('.vmark-settings-accordion-body')).not.toBeNull();
    }
  });

  it('prevents flexbox shrink crushing and overflow:hidden clipping in settings CSS', () => {
    const cssPath = path.resolve(process.cwd(), 'src/ui/styles.css');
    const css = fs.readFileSync(cssPath, 'utf8');

    const bodyMatch = css.match(/\.vmark-settings-body\s*\{([^}]*)\}/);
    expect(bodyMatch).not.toBeNull();
    expect(bodyMatch![1]).toContain('display: block;');
    expect(bodyMatch![1]).toContain('overflow-y: auto;');

    const collapsibleMatch = css.match(/\.vmark-settings-card\.is-collapsible\s*\{([^}]*)\}/);
    expect(collapsibleMatch).not.toBeNull();
    expect(collapsibleMatch![1]).toContain('display: block;');
    expect(collapsibleMatch![1]).toContain('overflow: visible;');
    expect(collapsibleMatch![1]).not.toContain('overflow: hidden');
  });
});
