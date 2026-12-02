/**
 * [INPUT]: 依赖 react、@modelcontextprotocol/ext-apps、bootstrapBridge.ts 与 App.tsx
 * [OUTPUT]: 启动并挂载 JMark 前端根组件 AppRoot，自动识别独立无边框窗口模式以实现零阻塞秒开
 * [POS]: src/ui 的浏览器入口文件，打包进单文件 app.html
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import React from 'react';
import { createRoot } from 'react-dom/client';
import { App, applyDocumentTheme, applyHostFonts } from '@modelcontextprotocol/ext-apps';
import type { BootConfig } from '../shared/protocol.js';
import { detectWindowsClient } from '../shared/displayPaths.js';
import { AMARK_VERSION } from '../shared/version.js';
import { createBootstrapBridge, type HostAppEventTarget } from './bootstrapBridge.js';
import { AppRoot } from './App.js';
import { StandaloneWorkbenchShell } from './components/StandaloneWorkbenchShell.js';
import { CursorTooltipHost } from './components/CursorTooltipHost.js';
import './styles.css';

declare global {
  interface Window {
    __AMARK_BOOT__?: BootConfig;
  }
}

async function bootstrap(): Promise<void> {
  const bootCfg = window.__AMARK_BOOT__ ?? {};
  const mcpApp = new App({ name: 'JMark', version: AMARK_VERSION }, {});
  const bootstrapBridge = createBootstrapBridge();

  // Attach shared reactive bridge BEFORE connect() so one-shot `tool-input` / `tool-result`
  // notifications are captured when running inside an embedded MCP App host.
  bootstrapBridge.attach(mcpApp as unknown as HostAppEventTarget);

  const isEmbeddedHostFrame =
    typeof window !== 'undefined' && window.parent !== window && !bootCfg.standaloneWindow;

  if (isEmbeddedHostFrame) {
    try {
      await mcpApp.connect();
    } catch {
      // Allow standalone preview outside MCP host
    }
  }

  const bootState = bootstrapBridge.getState();
  const resolveBootTheme = (): 'light' | 'dark' => {
    const mode = bootState.latestToolSnapshot?.settings?.themeMode ?? 'system';
    if (mode === 'dark') return 'dark';
    if (mode === 'light') return 'light';
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
      return 'dark';
    }
    return 'light';
  };

  const hostCtx = mcpApp.getHostContext();
  if (hostCtx?.styles?.css?.fonts) {
    applyHostFonts(hostCtx.styles.css.fonts);
  }
  const hostFontSans = String(hostCtx?.styles?.variables?.['--font-sans'] ?? '');
  const bootChuanbanTheme = Boolean(
    bootCfg.chuanbanThemeActive ??
      bootState.latestToolSnapshot?.chuanbanThemeActive ??
      /Sarasa|AgSarasaUI|Anthropic/i.test(hostFontSans)
  );

  const bootTheme = resolveBootTheme();
  applyDocumentTheme(bootTheme);
  document.documentElement.dataset.theme = bootTheme;
  document.documentElement.dataset.clientOs = detectWindowsClient() ? 'win32' : 'darwin';
  document.documentElement.dataset.chuanbanTheme = bootChuanbanTheme ? 'on' : 'off';
  document.documentElement.classList.toggle('dark', bootTheme === 'dark');

  const rootEl = document.getElementById('root');
  if (!rootEl) return;

  createRoot(rootEl).render(
    <React.StrictMode>
      {bootCfg.standaloneWindow ? (
        <StandaloneWorkbenchShell mcpApp={mcpApp} bootConfig={bootCfg} />
      ) : (
        <AppRoot
          mcpApp={mcpApp}
          bootConfig={bootCfg}
          bootstrapBridge={bootstrapBridge}
          initialSnapshot={bootState.latestToolSnapshot}
          initialHostFile={bootState.pendingHostFile?.file ?? null}
        />
      )}
      <CursorTooltipHost />
    </React.StrictMode>
  );
}

void bootstrap();
