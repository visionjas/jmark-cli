#!/usr/bin/env node
/**
 * [INPUT]: 依赖 node:fs、node:path、node:child_process、daemonLock.ts、windowLauncher.ts 与 protocol.ts
 * [OUTPUT]: 提供全局命令行工具 `jmark`（open / new / window / project / mcp / status / read / edit / daemon），供人类终端、MCP 客户端与纯 Shell Agent 直接调用
 * [POS]: src/cli 的唯一入口，打包为 dist/cli/index.mjs（即 bin/jmark.mjs）
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  callDaemonApi,
  ensureDaemonRunning,
  probeRunningDaemon,
  resolveDefaultJmarkDataDir,
} from '../server/daemonLock.js';
import type { AgentEditResult } from '../server/documentStore.js';
import type { DocumentSnapshot } from '../shared/protocol.js';
import { AMARK_VERSION } from '../shared/version.js';

function resolveBundledPaths(): {
  serverScriptPath: string;
  hookScriptPath: string;
  uiHtmlPath: string;
} {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  // Supports both `release/jmark/bin/jmark.mjs` and `dist/cli/index.mjs`
  const sameBinServer = path.resolve(__dirname, 'server.mjs');
  if (fs.existsSync(sameBinServer)) {
    return {
      serverScriptPath: sameBinServer,
      hookScriptPath: path.resolve(__dirname, 'hook.mjs'),
      uiHtmlPath: path.resolve(__dirname, '../ui/app.html'),
    };
  }
  return {
    serverScriptPath: path.resolve(__dirname, '../server/index.mjs'),
    hookScriptPath: path.resolve(__dirname, '../hook/index.mjs'),
    uiHtmlPath: path.resolve(__dirname, '../ui/app.html'),
  };
}

function readStdinSync(): string {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function printHelp(): void {
  process.stdout.write(
    [
      `jmark-cli v${AMARK_VERSION} — 全终端 Agent 通用的独立窗口 AI 协同写作与审阅台`,
      '',
      '用法:',
      '  jmark                         启动常驻服务并弹出独立无边框写作窗口',
      '  jmark new [文件或目录]         新开一个完全独立的窗口（可多窗口同时看大纲 + 写正文）',
      '  jmark open [文件或目录]        在当前焦点窗口打开 .txt / .md / 图片或切换工作区目录',
      '  jmark project <list|add|remove> [目录] [--name 名称]',
      '                                管理 JMark 首页「工作区」常用目录',
      '  jmark status [--json]         查看当前焦点窗口文档、下滑停留行号、划词选区与审阅状态',
      '  jmark read [--file <路径>]     读取当前文档全文与实时状态（加 --json 输出结构化 JSON）',
      '  jmark edit <动作> [选项]       向独立窗口提交审阅卡片（默认 propose，加 --apply 直接落盘）',
      '    动作: replace-selection | replace-match | write | cjk-format | cjk-spacing | cjk-punctuation',
      '    选项: --file <路径> --search <原句> --replace <新句> --content <文本> --stdin --summary <说明> --apply',
      '  jmark mcp [--print|--json]    以共享守护 stdio 模式启动 MCP（加 --print 输出各客户端通用配置）',
      '  jmark daemon <start|stop|status|url>',
      '',
    ].join('\n')
  );
}

function formatStatusHuman(snapshot: DocumentSnapshot, appUrl: string, activeClients: number): string {
  const lines: string[] = [
    `JMark 写作台状态 (在线窗口数: ${activeClients})`,
    `窗口地址: ${appUrl}`,
    `工作区根: ${snapshot.workspace.workspaceRoot}`,
  ];
  if (!snapshot.hasActiveDocument) {
    lines.push('当前文档: (未打开文档，处于目录浏览页)');
    return lines.join('\n');
  }

  lines.push(
    `当前文档: ${snapshot.filePath} [${snapshot.docKind ?? 'markdown'} | ${snapshot.revision}${
      snapshot.dirty ? ' | 未保存' : ''
    }]`
  );
  if (snapshot.viewport) {
    lines.push(
      `屏幕停留视口: 第 ${snapshot.viewport.fromLine}-${snapshot.viewport.toLine} 行${
        snapshot.viewport.headingText ? ` (章节: ${snapshot.viewport.headingText})` : ''
      }`
    );
  }
  if (snapshot.selection && !snapshot.selection.isEmpty && snapshot.selection.text.trim()) {
    lines.push(
      `实时框选段落 (第 ${snapshot.selection.fromLine}-${snapshot.selection.toLine} 行):\n  "${snapshot.selection.text
        .trim()
        .slice(0, 300)}"`
    );
  } else {
    lines.push('实时框选段落: (无)');
  }
  if (snapshot.pinnedQuotes.length > 0) {
    lines.push(`固定引用数量: ${snapshot.pinnedQuotes.length} 处`);
  }
  if (snapshot.pendingProposal) {
    lines.push(`待审阅提案: ${snapshot.pendingProposal.summary} (等待作者点击 接受/忽略)`);
  }
  if (snapshot.lastReviewFeedback) {
    const label =
      snapshot.lastReviewFeedback.decision === 'accept'
        ? '已接受'
        : snapshot.lastReviewFeedback.decision === 'reject'
          ? '已拒绝打回'
          : '已撤回';
    lines.push(
      `最近审阅反馈: [${label}] ${snapshot.lastReviewFeedback.summary} (${snapshot.lastReviewFeedback.decidedAt})`
    );
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const sub = argv[0] || 'window';

  if (sub === '-h' || sub === '--help' || sub === 'help') {
    printHelp();
    return;
  }
  if (sub === '-v' || sub === '--version' || sub === 'version') {
    process.stdout.write(`${AMARK_VERSION}\n`);
    return;
  }

  const dataDir = resolveDefaultJmarkDataDir(process.env);
  const { serverScriptPath, hookScriptPath, uiHtmlPath } = resolveBundledPaths();
  const cwd = process.cwd();

  if (sub === 'mcp') {
    const wantsPrint =
      argv.includes('--print') || argv.includes('print') || argv.includes('config');
    const wantsJson = argv.includes('--json');

    if (wantsPrint || wantsJson) {
      const simpleConfig = {
        mcpServers: {
          jmark: {
            command: 'jmark',
            args: ['mcp'],
          },
        },
      };
      if (wantsJson) {
        process.stdout.write(JSON.stringify(simpleConfig, null, 2) + '\n');
        return;
      }
      const claudeHookConfig = {
        hooks: {
          UserPromptSubmit: [
            {
              hooks: [
                {
                  type: 'command',
                  command: `JMARK_DATA_DIR="${dataDir}" node "${hookScriptPath}" claude-prompt`,
                },
              ],
            },
          ],
        },
      };
      process.stdout.write(
        [
          '# 1) 全终端 Agent 通用 MCP 配置（Claude Code / Codex / OpenCode / Hermes / Antigravity 等）',
          JSON.stringify(simpleConfig, null, 2),
          '',
          '# 2) 若客户端 PATH 未包含 ~/.local/bin，可直接使用绝对路径：',
          JSON.stringify(
            {
              mcpServers: {
                jmark: {
                  command: process.execPath,
                  args: [
                    serverScriptPath,
                    '--shared-daemon',
                    `--data-dir=${dataDir}`,
                    `--ui-html=${uiHtmlPath}`,
                  ],
                },
              },
            },
            null,
            2
          ),
          '',
          '# 3) Claude Code 实时视口/划词感知 Hook（可选，写入 ~/.claude/settings.json）：',
          JSON.stringify(claudeHookConfig, null, 2),
          '',
        ].join('\n')
      );
      return;
    }

    const extraArgs = argv.slice(1).filter((a) => a !== '--shared-daemon');
    const hasDataDirFlag = extraArgs.some((a) => a.startsWith('--data-dir'));
    const hasUiHtmlFlag = extraArgs.some((a) => a.startsWith('--ui-html'));
    const serverArgs = [
      serverScriptPath,
      '--shared-daemon',
      ...(hasDataDirFlag ? [] : [`--data-dir=${dataDir}`]),
      ...(hasUiHtmlFlag ? [] : [`--ui-html=${uiHtmlPath}`]),
      ...extraArgs,
    ];

    await new Promise<void>((resolve) => {
      const child = spawn(process.execPath, serverArgs, {
        stdio: 'inherit',
        env: { ...process.env, JMARK_DATA_DIR: dataDir },
      });
      const forwardSignal = (sig: NodeJS.Signals) => {
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      };
      const onSigInt = () => forwardSignal('SIGINT');
      const onSigTerm = () => forwardSignal('SIGTERM');
      process.on('SIGINT', onSigInt);
      process.on('SIGTERM', onSigTerm);

      child.on('error', (err) => {
        process.off('SIGINT', onSigInt);
        process.off('SIGTERM', onSigTerm);
        process.stderr.write(`[jmark mcp] 启动共享 MCP 桥接失败: ${err.message}\n`);
        process.exitCode = 1;
        resolve();
      });
      child.on('exit', (code, signal) => {
        process.off('SIGINT', onSigInt);
        process.off('SIGTERM', onSigTerm);
        if (typeof code === 'number') {
          process.exitCode = code;
        } else if (signal) {
          process.exitCode = 1;
        }
        resolve();
      });
    });
    return;
  }

  if (sub === 'daemon') {
    const action = argv[1] || 'status';
    if (action === 'stop') {
      const running = await probeRunningDaemon(dataDir);
      if (!running) {
        process.stdout.write('JMark 守护服务当前未运行。\n');
        return;
      }
      await callDaemonApi(running, 'stop').catch(() => undefined);
      process.stdout.write(`已停止 JMark 守护服务 (PID ${running.pid})。\n`);
      return;
    }
    if (action === 'status') {
      const running = await probeRunningDaemon(dataDir);
      if (!running) {
        process.stdout.write('JMark 守护服务当前未运行。\n');
        process.exitCode = 1;
        return;
      }
      process.stdout.write(
        JSON.stringify(
          {
            running: true,
            pid: running.pid,
            port: running.port,
            activeClients: running.activeClients,
            appUrl: running.appUrl,
          },
          null,
          2
        ) + '\n'
      );
      return;
    }
    const daemon = await ensureDaemonRunning({
      dataDir,
      serverScriptPath,
      uiHtmlPath,
      workspaceDir: cwd,
    });
    if (action === 'url') {
      process.stdout.write(`${daemon.appUrl}\n`);
      return;
    }
    process.stdout.write(`JMark 守护服务运行中: ${daemon.appUrl} (PID ${daemon.pid})\n`);
    return;
  }

  const daemon = await ensureDaemonRunning({
    dataDir,
    serverScriptPath,
    uiHtmlPath,
    workspaceDir: cwd,
  });

  if (sub === 'window') {
    const resp = await callDaemonApi<{
      ok: boolean;
      appUrl: string;
      launch: { launched: boolean; mode: string; browserName?: string };
    }>(daemon, 'launch-window', { force: argv.includes('--force') });
    process.stdout.write(
      `JMark 独立窗口已就绪: ${resp.appUrl}${
        resp.launch.browserName ? ` (${resp.launch.browserName} --app)` : ''
      }\n`
    );
    return;
  }

  if (sub === 'project' || sub === 'projects') {
    const pAct = argv[1] || 'list';
    if (pAct === 'add' || pAct === 'pin') {
      const rawDir = argv[2] ? path.resolve(cwd, argv[2]) : cwd;
      let nameArg: string | undefined;
      for (let i = 2; i < argv.length; i++) {
        if (argv[i] === '--name' && argv[i + 1]) nameArg = argv[++i];
      }
      const resp = await callDaemonApi<{
        ok: boolean;
        pinnedProjects: Array<{ name: string; path: string }>;
      }>(daemon, 'project', { action: 'add', workspaceDir: rawDir, name: nameArg });
      process.stdout.write(`✅ 已固定到 JMark 工作区: ${rawDir} (共 ${resp.pinnedProjects.length} 个工作区)\n`);
      return;
    }
    if (pAct === 'remove' || pAct === 'rm' || pAct === 'unpin') {
      const rawDir = argv[2] ? path.resolve(cwd, argv[2]) : cwd;
      await callDaemonApi(daemon, 'project', { action: 'remove', workspaceDir: rawDir });
      process.stdout.write(`已从工作区取消固定: ${rawDir}\n`);
      return;
    }
    const resp = await callDaemonApi<{
      ok: boolean;
      pinnedProjects: Array<{ name: string; path: string }>;
      recentWorkspaces: string[];
    }>(daemon, 'project', { action: 'list' });
    process.stdout.write('JMark 工作区:\n');
    if (resp.pinnedProjects.length === 0) {
      process.stdout.write('  (暂无已固定工作区，可在窗口首页点击“固定当前”或运行 jmark project add <目录>)\n');
    } else {
      for (const p of resp.pinnedProjects) {
        process.stdout.write(`  ★ ${p.name} -> ${p.path}\n`);
      }
    }
    return;
  }

  if (sub === 'open' || sub === 'new') {
    const isNewWin = sub === 'new' || argv.includes('--new-window');
    const positional = argv.slice(1).filter((a) => !a.startsWith('-'));
    const rawTarget = positional[0];
    const noWindow = argv.includes('--no-window');
    const createIfMissing = argv.includes('--create');

    let filePath: string | undefined;
    let workspaceDir: string | undefined = cwd;

    if (rawTarget) {
      const resolved = path.resolve(cwd, rawTarget);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        workspaceDir = resolved;
      } else {
        filePath = resolved;
        workspaceDir = path.dirname(resolved);
      }
    }

    const resp = await callDaemonApi<{
      ok: boolean;
      sessionId: string;
      snapshot: DocumentSnapshot;
      appUrl: string;
    }>(daemon, 'open', {
      filePath,
      workspaceDir,
      createIfMissing,
      newWindow: isNewWin,
      autoWindow: !noWindow,
      smartFocus: !argv.includes('--force-focus'),
    });

    if (argv.includes('--json')) {
      process.stdout.write(JSON.stringify(resp, null, 2) + '\n');
    } else {
      const prefix = isNewWin ? '已在新独立窗口打开' : '已在 JMark 打开';
      process.stdout.write(
        resp.snapshot.hasActiveDocument
          ? `${prefix}: ${resp.snapshot.filePath}\n窗口地址: ${resp.appUrl}\n`
          : `${prefix}工作区: ${resp.snapshot.workspace.workspaceRoot}\n窗口地址: ${resp.appUrl}\n`
      );
    }
    return;
  }

  if (sub === 'status' || sub === 'read') {
    const jsonOut = argv.includes('--json');
    let fileArg: string | undefined;
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === '--file' && argv[i + 1]) {
        fileArg = path.resolve(cwd, argv[++i]);
      } else if (argv[i].startsWith('--file=')) {
        fileArg = path.resolve(cwd, argv[i].slice('--file='.length));
      }
    }

    const resp = await callDaemonApi<{
      ok: boolean;
      snapshot: DocumentSnapshot;
      appUrl: string;
    }>(daemon, 'read', { filePath: fileArg });

    if (jsonOut) {
      process.stdout.write(JSON.stringify(resp.snapshot, null, 2) + '\n');
      return;
    }

    const header = formatStatusHuman(resp.snapshot, resp.appUrl, daemon.activeClients);
    if (sub === 'status' || argv.includes('--no-content')) {
      process.stdout.write(header + '\n');
    } else {
      process.stdout.write(`${header}\n\n--- 文档正文 ---\n${resp.snapshot.content}\n`);
    }
    return;
  }

  if (sub === 'edit' || sub === 'propose') {
    const rawAction = (argv[1] || 'replace-selection').replace(/-/g, '_');
    let filePath: string | undefined;
    let search: string | undefined;
    let replace: string | undefined;
    let content: string | undefined;
    let summary: string | undefined;
    let expectedRevision: string | undefined;
    let delivery: 'propose' | 'apply' = argv.includes('--apply') ? 'apply' : 'propose';

    for (let i = 2; i < argv.length; i++) {
      const a = argv[i];
      if (a === '--file' && argv[i + 1]) filePath = path.resolve(cwd, argv[++i]);
      else if (a === '--search' && argv[i + 1]) search = argv[++i];
      else if (a === '--replace' && argv[i + 1]) replace = argv[++i];
      else if (a === '--content' && argv[i + 1]) content = argv[++i];
      else if (a === '--summary' && argv[i + 1]) summary = argv[++i];
      else if (a === '--rev' && argv[i + 1]) expectedRevision = argv[++i];
      else if (a === '--apply') delivery = 'apply';
      else if (a === '--propose') delivery = 'propose';
      else if (a === '--stdin') {
        const stdinText = readStdinSync();
        if (rawAction === 'replace_match') replace = stdinText;
        else content = stdinText;
      }
    }

    const resp = await callDaemonApi<{
      ok: boolean;
      result: AgentEditResult;
      appUrl: string;
    }>(daemon, 'edit', {
      action: rawAction,
      filePath,
      search,
      replace,
      content,
      summary,
      expectedRevision,
      delivery,
    });

    if (!resp.result.ok) {
      process.stderr.write(`[${resp.result.code}] ${resp.result.message}\n`);
      process.exitCode = 1;
      return;
    }

    process.stdout.write(
      resp.result.mode === 'proposed'
        ? `已向 JMark 窗口推送审阅卡片 (${resp.result.snapshot.filePath} · 等待作者接受/忽略)\n`
        : `已在 JMark 应用修改 (${resp.result.snapshot.filePath} -> ${resp.result.snapshot.revision})\n`
    );
    return;
  }

  // Convenience shorthand: `jmark path/to/file.txt` directly opens that file or directory!
  const candidate = path.resolve(cwd, sub);
  if (fs.existsSync(candidate)) {
    const isDir = fs.statSync(candidate).isDirectory();
    const resp = await callDaemonApi<{
      ok: boolean;
      snapshot: DocumentSnapshot;
      appUrl: string;
    }>(daemon, 'open', {
      filePath: isDir ? undefined : candidate,
      workspaceDir: isDir ? candidate : path.dirname(candidate),
      autoWindow: true,
      smartFocus: true,
    });
    process.stdout.write(
      resp.snapshot.hasActiveDocument
        ? `已在 JMark 打开: ${resp.snapshot.filePath}\n`
        : `已在 JMark 打开工作区: ${resp.snapshot.workspace.workspaceRoot}\n`
    );
    return;
  }

  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  process.stderr.write(`[jmark] Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
