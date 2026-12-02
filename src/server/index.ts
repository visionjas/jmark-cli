#!/usr/bin/env node
/**
 * [INPUT]: 依赖 @modelcontextprotocol/sdk、DocumentStore、WsBridgeServer、daemonLock.ts、windowLauncher.ts 与 mcpServer.ts
 * [OUTPUT]: 启动 jmark-cli 服务端（支持 `--daemon` 常驻守护模式、`--connect-daemon` 多 Agent 共享桥接模式及直连 stdio 模式）
 * [POS]: src/server 的主进程入口，打包为 dist/server/index.mjs（即 bin/server.mjs）
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DocumentStore } from './documentStore.js';
import { WsBridgeServer } from './wsBridge.js';
import {
  buildStandaloneAppUrl,
  ensureDaemonRunning,
  loadOrCreateDaemonSecrets,
  removeDaemonLock,
  resolveDefaultJmarkDataDir,
  writeDaemonLock,
} from './daemonLock.js';
import { launchStandaloneWindow } from './windowLauncher.js';
import {
  AMARK_VERSION,
  createAmarkMcpServer,
  createDaemonProxyMcpServer,
  loadHtmlFromDiskOrFallback,
} from './mcpServer.js';

interface CliOptions {
  dataDir: string;
  workspaceDir?: string;
  uiHtmlPath: string;
  daemonMode: boolean;
  proxyDaemonMode: boolean;
  openWindow: boolean;
  port?: number;
}

function parseCliArgs(argv: string[]): CliOptions {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  let dataDir = resolveDefaultJmarkDataDir(process.env);
  let workspaceDir = process.env.JMARK_WORKSPACE || process.env.AMARK_WORKSPACE || undefined;
  let uiHtmlPath =
    process.env.JMARK_UI_HTML ||
    process.env.AMARK_UI_HTML ||
    path.resolve(__dirname, '../ui/app.html');
  let daemonMode = false;
  let proxyDaemonMode = process.env.JMARK_SHARED_DAEMON === '1';
  let openWindow = false;
  let port = process.env.JMARK_PORT ? Number(process.env.JMARK_PORT) : undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--daemon') {
      daemonMode = true;
    } else if (arg === '--shared-daemon' || arg === '--connect-daemon') {
      proxyDaemonMode = true;
    } else if (arg === '--standalone-stdio') {
      proxyDaemonMode = false;
    } else if (arg === '--open-window') {
      openWindow = true;
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.slice('--port='.length)) || undefined;
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number(argv[++i]) || undefined;
    } else if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg.startsWith('--workspace=')) {
      workspaceDir = arg.slice('--workspace='.length);
    } else if (arg === '--workspace' && argv[i + 1]) {
      workspaceDir = argv[++i];
    } else if (arg.startsWith('--ui-html=')) {
      uiHtmlPath = arg.slice('--ui-html='.length);
    } else if (arg === '--ui-html' && argv[i + 1]) {
      uiHtmlPath = argv[++i];
    }
  }

  return { dataDir, workspaceDir, uiHtmlPath, daemonMode, proxyDaemonMode, openWindow, port };
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const selfScriptPath = fileURLToPath(import.meta.url);

  // Mode A: Multi-Agent Shared Daemon MCP Proxy (all terminal CLIs connect to the single shared daemon!)
  if (opts.proxyDaemonMode && !opts.daemonMode) {
    const mcpServer = createDaemonProxyMcpServer({
      ensureDaemon: () =>
        ensureDaemonRunning({
          dataDir: opts.dataDir,
          serverScriptPath: selfScriptPath,
          uiHtmlPath: opts.uiHtmlPath,
          workspaceDir: opts.workspaceDir,
        }),
      defaultWorkspaceDir: opts.workspaceDir,
    });
    const transport = new StdioServerTransport();
    await mcpServer.connect(transport);
    const closeProxy = async () => {
      await mcpServer.close().catch(() => undefined);
      process.exit(0);
    };
    transport.onclose = () => void closeProxy();
    process.stdin.on('end', () => void closeProxy());
    process.stdin.on('close', () => void closeProxy());
    process.on('SIGINT', () => void closeProxy());
    process.on('SIGTERM', () => void closeProxy());
    return;
  }

  // Mode B (Persistent Daemon) or Mode C (Direct In-Process MCP Server)
  const store = new DocumentStore({
    dataDir: opts.dataDir,
    workspaceDir: opts.workspaceDir,
    standaloneFocusMirror: opts.daemonMode,
  });

  let shuttingDown = false;
  let mcpServerRef: { close: () => Promise<void> } | null = null;
  const uiDir = path.dirname(opts.uiHtmlPath);
  const daemonSecrets = opts.daemonMode ? loadOrCreateDaemonSecrets(opts.dataDir) : null;

  const wsBridge = new WsBridgeServer(store, {
    uiDir,
    dataDir: opts.dataDir,
    preferredPort: opts.port ?? (daemonSecrets ? daemonSecrets.preferredPort : 0),
    token: daemonSecrets?.token,
    mediaToken: daemonSecrets?.mediaToken,
    resolveHtml: () => loadHtmlFromDiskOrFallback(opts.uiHtmlPath),
    requestShutdown: () => {
      void shutdown();
    },
  });

  async function shutdown(): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    if (opts.daemonMode) {
      removeDaemonLock(opts.dataDir, process.pid);
    }
    store.flushAllDirtyToDisk();
    await wsBridge.stop().catch(() => undefined);
    if (mcpServerRef) {
      await mcpServerRef.close().catch(() => undefined);
    }
    process.exit(0);
  }

  const wsPort = await wsBridge.start();
  const appUrl = buildStandaloneAppUrl(wsPort, wsBridge.getToken(), 'default');

  if (opts.daemonMode) {
    writeDaemonLock(opts.dataDir, {
      pid: process.pid,
      port: wsPort,
      token: wsBridge.getToken(),
      mediaToken: wsBridge.getMediaToken(),
      uiHtmlPath: opts.uiHtmlPath,
      startedAt: new Date().toISOString(),
      version: AMARK_VERSION,
    });
    process.stderr.write(`[jmark-cli] Daemon listening on http://127.0.0.1:${wsPort} (PID ${process.pid})\n`);
    if (opts.openWindow) {
      launchStandaloneWindow(appUrl, {
        profileDir: path.join(opts.dataDir, 'window-profile'),
      });
    }
    store.startBackgroundUpdateCheck();
    process.on('exit', () => {
      removeDaemonLock(opts.dataDir, process.pid);
      store.flushAllDirtyToDisk();
    });
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    return;
  }

  process.stderr.write(`[jmark-cli] WS bridge listening on ws://127.0.0.1:${wsPort}\n`);

  const mcpServer = createAmarkMcpServer({
    store,
    wsBridge,
    uiDir,
    resolveHtml: () => loadHtmlFromDiskOrFallback(opts.uiHtmlPath),
  });
  mcpServerRef = mcpServer;

  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
  store.startBackgroundUpdateCheck();

  transport.onclose = () => void shutdown();
  process.stdin.on('end', () => void shutdown());
  process.stdin.on('close', () => void shutdown());
  process.on('exit', () => {
    store.flushAllDirtyToDisk();
  });
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  process.stderr.write(`[jmark-cli] Fatal startup error: ${String(err)}\n`);
  process.exit(1);
});
