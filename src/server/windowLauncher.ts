/**
 * [INPUT]: 依赖 node:fs、node:path、node:child_process，用于探测本机浏览器可执行文件并异步拉起窗口
 * [OUTPUT]: 对外提供 launchStandaloneWindow、findChromiumExecutable，启动无地址栏 Chromium --app 独立窗口或系统默认浏览器
 * [POS]: src/server 的窗口启动适配器，被 daemonHttpRoutes 与 cli/index.ts 调用以自动弹出写作台
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export interface WindowLaunchResult {
  launched: boolean;
  mode: 'chromium-app' | 'system-browser' | 'skipped-cooldown' | 'failed';
  browserName?: string;
  error?: string;
}

interface BrowserCandidate {
  name: string;
  binPath: string;
}

let lastLaunchAtMs = 0;
let lastLaunchedOrigin = '';
const LAUNCH_COOLDOWN_MS = 2200;

export function findChromiumExecutable(platform: NodeJS.Platform = process.platform): BrowserCandidate | null {
  if (platform === 'darwin') {
    const macCandidates: BrowserCandidate[] = [
      {
        name: 'Google Chrome',
        binPath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      },
      {
        name: 'Google Chrome (User)',
        binPath: path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      },
      {
        name: 'Microsoft Edge',
        binPath: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      },
      {
        name: 'Brave Browser',
        binPath: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      },
      {
        name: 'Chromium',
        binPath: '/Applications/Chromium.app/Contents/MacOS/Chromium',
      },
    ];
    for (const cand of macCandidates) {
      if (fs.existsSync(cand.binPath)) return cand;
    }
    return null;
  }

  if (platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || '';
    const progFiles = process.env.PROGRAMFILES || 'C:\\Program Files';
    const progFilesX86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const winCandidates: BrowserCandidate[] = [
      {
        name: 'Google Chrome',
        binPath: path.win32.join(progFiles, 'Google\\Chrome\\Application\\chrome.exe'),
      },
      {
        name: 'Google Chrome (x86)',
        binPath: path.win32.join(progFilesX86, 'Google\\Chrome\\Application\\chrome.exe'),
      },
      {
        name: 'Google Chrome (User)',
        binPath: path.win32.join(localApp, 'Google\\Chrome\\Application\\chrome.exe'),
      },
      {
        name: 'Microsoft Edge',
        binPath: path.win32.join(progFilesX86, 'Microsoft\\Edge\\Application\\msedge.exe'),
      },
      {
        name: 'Microsoft Edge (64)',
        binPath: path.win32.join(progFiles, 'Microsoft\\Edge\\Application\\msedge.exe'),
      },
    ];
    for (const cand of winCandidates) {
      if (fs.existsSync(cand.binPath)) return cand;
    }
    return null;
  }

  // Linux PATH candidates
  const pathDirs = (process.env.PATH || '').split(':').filter(Boolean);
  const bins = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser'];
  for (const b of bins) {
    for (const dir of pathDirs) {
      const full = path.join(dir, b);
      if (fs.existsSync(full)) {
        return { name: b, binPath: full };
      }
    }
  }
  return null;
}

export function launchStandaloneWindow(
  appUrl: string,
  options?: { force?: boolean; profileDir?: string }
): WindowLaunchResult {
  const now = Date.now();
  let originKey = appUrl;
  try {
    originKey = new URL(appUrl).origin;
  } catch {
    // keep raw string
  }

  if (!options?.force && originKey === lastLaunchedOrigin && now - lastLaunchAtMs < LAUNCH_COOLDOWN_MS) {
    return { launched: false, mode: 'skipped-cooldown' };
  }

  const chromium = findChromiumExecutable();
  if (chromium) {
    try {
      const args = [`--app=${appUrl}`];
      if (options?.profileDir) {
        fs.mkdirSync(options.profileDir, { recursive: true });
        args.push(`--user-data-dir=${options.profileDir}`);
        args.push('--no-first-run', '--no-default-browser-check');
      }
      const child = spawn(chromium.binPath, args, {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      lastLaunchAtMs = now;
      lastLaunchedOrigin = originKey;
      return {
        launched: true,
        mode: 'chromium-app',
        browserName: chromium.name,
      };
    } catch {
      // Fall through to system default browser
    }
  }

  try {
    if (process.platform === 'darwin') {
      const child = spawn('open', [appUrl], { detached: true, stdio: 'ignore' });
      child.unref();
    } else if (process.platform === 'win32') {
      const child = spawn('cmd.exe', ['/c', 'start', '', appUrl], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } else {
      const child = spawn('xdg-open', [appUrl], { detached: true, stdio: 'ignore' });
      child.unref();
    }
    lastLaunchAtMs = now;
    lastLaunchedOrigin = originKey;
    return { launched: true, mode: 'system-browser' };
  } catch (err) {
    return {
      launched: false,
      mode: 'failed',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
