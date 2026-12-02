/**
 * [INPUT]: 依赖 @modelcontextprotocol/sdk、zod、daemonLock.ts 与 protocol.ts，转发标准 MCP 请求到本地单实例守护服务
 * [OUTPUT]: 对外提供 createDaemonProxyMcpServer，同时暴露 jmark_open/read/edit 与兼容别名 amark_open/read/edit
 * [POS]: src/server 的多终端 Agent MCP 共享代理层，确保 Antigravity/Claude Code/Codex/OpenCode/Hermes 共用同一写作窗口
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { callDaemonApi, type LiveDaemonStatus } from './daemonLock.js';
import type { AgentEditResult } from './documentStore.js';
import type { DocumentSnapshot } from '../shared/protocol.js';
import { AMARK_VERSION } from '../shared/version.js';

const MAX_INLINE_SNAPSHOT_CHARS = 200_000;

export interface DaemonProxyMcpOptions {
  ensureDaemon: () => Promise<LiveDaemonStatus>;
  defaultWorkspaceDir?: string;
}

function compactSnapshot(snapshot: DocumentSnapshot): Record<string, unknown> {
  const tooLarge = snapshot.content.length > MAX_INLINE_SNAPSHOT_CHARS;
  return {
    ...snapshot,
    content: tooLarge ? '' : snapshot.content,
    deferredContent: tooLarge,
    contentChars: snapshot.content.length,
  };
}

export function createDaemonProxyMcpServer(options: DaemonProxyMcpOptions): McpServer {
  const server = new McpServer(
    { name: 'jmark-cli', version: AMARK_VERSION },
    { capabilities: { tools: {} } }
  );

  const registerOpenTool = (toolName: 'jmark_open' | 'amark_open') => {
    server.registerTool(
      toolName,
      {
        title: 'Open in JMark Window',
        description:
          'Open a .txt novel chapter, .md report, image (.png/.jpg/.webp/.svg), or workspace folder in the standalone JMark window. Automatically launches the window if closed, or shows a non-intrusive banner if the user is actively typing.',
        inputSchema: {
          filePath: z
            .string()
            .optional()
            .describe('Path to a .txt, .md, image file, or directory to open in JMark'),
          workspaceDir: z
            .string()
            .optional()
            .describe('Optional workspace root directory of the current terminal session'),
          createIfMissing: z
            .boolean()
            .optional()
            .describe('Create the file on disk if filePath does not exist yet'),
          autoWindow: z
            .boolean()
            .optional()
            .default(true)
            .describe('Automatically pop open the standalone JMark window if no window is connected'),
        },
      },
      async (args) => {
        try {
          const daemon = await options.ensureDaemon();
          let targetFile = args.filePath?.trim();
          let targetWs = args.workspaceDir?.trim() || options.defaultWorkspaceDir;

          if (targetFile && fs.existsSync(targetFile) && fs.statSync(targetFile).isDirectory()) {
            targetWs = path.resolve(targetFile);
            targetFile = undefined;
          }

          const resp = await callDaemonApi<{
            ok: boolean;
            snapshot: DocumentSnapshot;
            appUrl: string;
          }>(daemon, 'open', {
            filePath: targetFile,
            workspaceDir: targetWs,
            createIfMissing: args.createIfMissing,
            autoWindow: args.autoWindow,
            smartFocus: true,
          });

          const snap = resp.snapshot;
          const lines = [
            snap.hasActiveDocument
              ? `Opened in JMark (${snap.docKind ?? 'markdown'}): ${snap.filePath}`
              : `Opened JMark Workspace: ${snap.workspace.workspaceRoot} (${snap.workspace.entries.length} entries)`,
            `Window URL: ${resp.appUrl}`,
            snap.hasActiveDocument ? `Revision: ${snap.revision} | Dirty: ${snap.dirty}` : null,
            snap.pendingBackgroundNotice
              ? `Note: User is actively typing; queued non-intrusive top banner for ${snap.pendingBackgroundNotice.filePath}`
              : null,
          ]
            .filter(Boolean)
            .join('\n');

          return {
            content: [{ type: 'text', text: lines }],
            structuredContent: compactSnapshot(snap),
          };
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Failed to open in JMark: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
          };
        }
      }
    );
  };

  const registerReadTool = (toolName: 'jmark_read' | 'amark_read') => {
    server.registerTool(
      toolName,
      {
        title: 'Read JMark Active Document, Viewport & Selection',
        description:
          'Read the active document content, current scroll viewport lines/heading, live highlighted selection, pinned quotes, and latest user Accept/Reject review feedback from the JMark standalone window.',
        inputSchema: {
          filePath: z.string().optional().describe('Optional filePath to inspect'),
        },
      },
      async (args) => {
        try {
          const daemon = await options.ensureDaemon();
          const resp = await callDaemonApi<{
            ok: boolean;
            snapshot: DocumentSnapshot;
            appUrl: string;
          }>(daemon, 'read', { filePath: args.filePath });
          const snapshot = resp.snapshot;
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    hasActiveDocument: snapshot.hasActiveDocument,
                    docKind: snapshot.docKind ?? 'markdown',
                    imageMeta: snapshot.imageMeta ?? null,
                    filePath: snapshot.filePath,
                    title: snapshot.title,
                    revision: snapshot.revision,
                    dirty: snapshot.dirty,
                    viewport: snapshot.viewport ?? null,
                    selection: snapshot.selection,
                    pinnedQuotes: snapshot.pinnedQuotes,
                    hasPendingProposal: Boolean(snapshot.pendingProposal),
                    lastReviewFeedback: snapshot.lastReviewFeedback ?? null,
                    workspaceRoot: snapshot.workspace.workspaceRoot,
                    windowUrl: resp.appUrl,
                    content: snapshot.content,
                  },
                  null,
                  2
                ),
              },
            ],
            structuredContent: compactSnapshot(snapshot),
          };
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Failed to read from JMark: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
          };
        }
      }
    );
  };

  const registerEditTool = (
    toolName: 'jmark_edit' | 'amark_edit',
    defaultDelivery: 'propose' | 'apply'
  ) => {
    server.registerTool(
      toolName,
      {
        title: 'Propose or Apply Edit in JMark',
        description:
          'Submit an AI prose revision or typography transform to the JMark standalone window. Supports inline Accept/Reject review cards (delivery="propose") or immediate application with 1-click undo (delivery="apply"). Preserves 100% pure plain text on .txt files.',
        inputSchema: {
          action: z
            .enum([
              'write',
              'replace_selection',
              'replace_match',
              'cjk_format',
              'cjk_spacing',
              'cjk_punctuation',
            ])
            .describe('Edit action to perform'),
          filePath: z.string().optional().describe('Optional filePath to target'),
          expected_revision: z
            .string()
            .optional()
            .describe('Optional optimistic concurrency revision token'),
          content: z.string().optional().describe('New text for write or replace_selection'),
          search: z.string().optional().describe('Exact substring to locate for replace_match'),
          replace: z.string().optional().describe('Replacement text for replace_match'),
          delivery: z
            .enum(['propose', 'apply'])
            .optional()
            .default(defaultDelivery)
            .describe('propose = show inline Accept/Reject review card; apply = apply immediately with 1-click undo'),
          summary: z.string().optional().describe('Short summary shown on the review card'),
        },
      },
      async (args) => {
        try {
          const daemon = await options.ensureDaemon();
          const resp = await callDaemonApi<{
            ok: boolean;
            result: AgentEditResult;
            appUrl: string;
          }>(daemon, 'edit', {
            action: args.action,
            filePath: args.filePath,
            expectedRevision: args.expected_revision,
            content: args.content,
            search: args.search,
            replace: args.replace,
            delivery: args.delivery ?? defaultDelivery,
            summary: args.summary,
          });

          const result = resp.result;
          if (!result.ok) {
            return {
              isError: true,
              content: [{ type: 'text', text: `${result.code}: ${result.message}` }],
              structuredContent: {
                code: result.code,
                current_revision: result.current_revision,
                dirty: result.dirty,
              },
            };
          }

          const { snapshot, mode } = result;
          const text =
            mode === 'proposed'
              ? `Proposed review card (${snapshot.pendingProposal?.summary}) on ${snapshot.filePath} at ${snapshot.revision}. Waiting for user Accept/Reject in JMark window.`
              : `Applied edit to ${snapshot.filePath} (New revision: ${snapshot.revision}).`;

          return {
            content: [{ type: 'text', text }],
            structuredContent: compactSnapshot(snapshot),
          };
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Failed to edit in JMark: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
          };
        }
      }
    );
  };

  registerOpenTool('jmark_open');
  registerReadTool('jmark_read');
  registerEditTool('jmark_edit', 'propose');

  registerOpenTool('amark_open');
  registerReadTool('amark_read');
  registerEditTool('amark_edit', 'apply');

  return server;
}
