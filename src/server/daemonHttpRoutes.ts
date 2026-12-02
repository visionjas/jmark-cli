/**
 * [INPUT]: 依赖 node:http、DocumentStore、windowLauncher.ts 与 protocol.ts，处理独立窗口 HTML 渲染与守护进程本地 RPC
 * [OUTPUT]: 对外提供 handleStandaloneAndDaemonHttp，托管 GET /app 独立前端及 POST /jmark-api/* 控制命令
 * [POS]: src/server 的 HTTP 控制面路由模块，从 wsBridge.ts 拆出以保持单文件职责清晰且低于 800 行红线
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import http from 'node:http';
import path from 'node:path';
import type { AgentEditInput, DocumentStore } from './documentStore.js';
import type { BootConfig } from '../shared/protocol.js';
import { buildStandaloneAppUrl } from './daemonLock.js';
import { launchStandaloneWindow } from './windowLauncher.js';

export interface DaemonHttpContext {
  store: DocumentStore;
  port: number;
  token: string;
  mediaToken: string;
  getActiveClientCount: () => number;
  resolveHtml: () => string;
  constantTimeEquals: (candidate: string | null, expected: string) => boolean;
  dataDir?: string;
  requestShutdown?: () => void;
}

function injectStandaloneBootConfig(html: string, config: BootConfig): string {
  const safeJson = JSON.stringify(config).replace(/</g, '\\u003c');
  const scriptTag = `<script>window.__AMARK_BOOT__=${safeJson};</script>`;
  if (html.includes('</head>')) {
    return html.replace('</head>', `${scriptTag}</head>`);
  }
  return `${scriptTag}${html}`;
}

function readRequestBodyJson(
  req: http.IncomingMessage,
  maxBytes = 16 * 1024 * 1024
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        reject(new Error('Request payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
        resolve(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  commonHeaders: Record<string, string>
): void {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    ...commonHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.byteLength,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

export async function handleStandaloneAndDaemonHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  parsed: URL,
  commonHeaders: Record<string, string>,
  ctx: DaemonHttpContext
): Promise<boolean> {
  // 1. Standalone Web/App Window Route: GET / or GET /app
  if ((parsed.pathname === '/' || parsed.pathname === '/app') && (req.method === 'GET' || req.method === 'HEAD')) {
    const queryToken = parsed.searchParams.get('token');
    if (!ctx.constantTimeEquals(queryToken, ctx.token)) {
      res.writeHead(403, { ...commonHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden: invalid or missing JMark window token');
      return true;
    }

    const sessionId = parsed.searchParams.get('sessionId')?.trim() || 'default';
    const html = injectStandaloneBootConfig(ctx.resolveHtml(), {
      wsPort: ctx.port,
      wsToken: ctx.token,
      mediaToken: ctx.mediaToken,
      defaultSessionId: sessionId,
      supportsSelectionOnlySync: true,
      chuanbanThemeActive: ctx.store.isChuanbanThemeActive(),
      standaloneWindow: true,
    });
    const buf = Buffer.from(html, 'utf8');
    res.writeHead(200, {
      ...commonHeaders,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': buf.byteLength,
      'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(buf);
    }
    return true;
  }

  // 2. Daemon Local Control API: POST /jmark-api/*
  if (!parsed.pathname.startsWith('/jmark-api/')) {
    return false;
  }

  const authHeader = String(req.headers.authorization || '');
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : null;
  const tokenCandidate = bearer || parsed.searchParams.get('token');
  if (!ctx.constantTimeEquals(tokenCandidate, ctx.token)) {
    sendJson(res, 403, { ok: false, error: 'Forbidden' }, commonHeaders);
    return true;
  }

  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, commonHeaders);
    return true;
  }

  let body: Record<string, unknown>;
  try {
    body = await readRequestBodyJson(req);
  } catch (err) {
    sendJson(
      res,
      400,
      { ok: false, error: err instanceof Error ? err.message : 'Bad JSON' },
      commonHeaders
    );
    return true;
  }

  const action = parsed.pathname.slice('/jmark-api/'.length);
  const explicitSid = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
  const activeSid = explicitSid || ctx.store.getActiveStandaloneSessionId();
  const profileDir = ctx.dataDir ? path.join(ctx.dataDir, 'window-profile') : undefined;

  try {
    switch (action) {
      case 'status': {
        const snapshot = ctx.store.getSnapshot(activeSid);
        const appUrl = buildStandaloneAppUrl(ctx.port, ctx.token, activeSid);
        sendJson(
          res,
          200,
          {
            ok: true,
            port: ctx.port,
            activeSessionId: activeSid,
            activeClients: ctx.getActiveClientCount(),
            appUrl,
            snapshot,
          },
          commonHeaders
        );
        return true;
      }

      case 'launch-window': {
        const force = Boolean(body.force);
        const newWindow = Boolean(body.newWindow);
        const winSid = newWindow ? ctx.store.allocateWindowSessionId() : activeSid;
        const appUrl = buildStandaloneAppUrl(ctx.port, ctx.token, winSid);
        const launch =
          ctx.getActiveClientCount() === 0 || force || newWindow
            ? launchStandaloneWindow(appUrl, { force: force || newWindow, profileDir })
            : { launched: false, mode: 'already-connected' };
        sendJson(
          res,
          200,
          {
            ok: true,
            sessionId: winSid,
            appUrl,
            activeClients: ctx.getActiveClientCount(),
            launch,
          },
          commonHeaders
        );
        return true;
      }

      case 'open': {
        const newWindow = Boolean(body.newWindow);
        const targetSid = newWindow ? ctx.store.allocateWindowSessionId() : activeSid;
        if (typeof body.workspaceDir === 'string' && body.workspaceDir.trim()) {
          const wsDir = body.workspaceDir.trim();
          const filePathCheck = typeof body.filePath === 'string' && body.filePath.trim();
          if (!filePathCheck) {
            ctx.store.switchWindowWorkspace(wsDir, targetSid);
          } else {
            ctx.store.recordConversationWorkspace(targetSid, wsDir);
          }
        }
        const filePath = typeof body.filePath === 'string' && body.filePath.trim() ? body.filePath.trim() : '';
        const autoWindow = body.autoWindow !== false;
        const smartFocus = body.smartFocus !== false && !newWindow;

        const snapshot = filePath
          ? ctx.store.openFileSmart(filePath, {
              sessionId: targetSid,
              createIfMissing: Boolean(body.createIfMissing),
              allowOutsideWorkspace: true,
              smartNonIntrusive: smartFocus && ctx.getActiveClientCount() > 0,
            })
          : ctx.store.getSnapshot(targetSid);

        const appUrl = buildStandaloneAppUrl(ctx.port, ctx.token, targetSid);
        const launch =
          autoWindow && (ctx.getActiveClientCount() === 0 || newWindow)
            ? launchStandaloneWindow(appUrl, { force: newWindow, profileDir })
            : { launched: false, mode: 'window-already-open-or-disabled' };

        sendJson(res, 200, { ok: true, sessionId: targetSid, snapshot, appUrl, launch }, commonHeaders);
        return true;
      }

      case 'read': {
        const filePath = typeof body.filePath === 'string' && body.filePath.trim() ? body.filePath.trim() : undefined;
        const snapshot = ctx.store.getSnapshot(activeSid, filePath);
        const appUrl = buildStandaloneAppUrl(ctx.port, ctx.token, activeSid);
        sendJson(res, 200, { ok: true, sessionId: activeSid, snapshot, appUrl }, commonHeaders);
        return true;
      }

      case 'edit': {
        const editInput: AgentEditInput = {
          sessionId: activeSid,
          action: (body.action as AgentEditInput['action']) || 'replace_selection',
          filePath: typeof body.filePath === 'string' ? body.filePath : undefined,
          expectedRevision: typeof body.expectedRevision === 'string' ? body.expectedRevision : undefined,
          content: typeof body.content === 'string' ? body.content : undefined,
          search: typeof body.search === 'string' ? body.search : undefined,
          replace: typeof body.replace === 'string' ? body.replace : undefined,
          delivery: body.delivery === 'apply' ? 'apply' : body.delivery === 'propose' ? 'propose' : undefined,
          summary: typeof body.summary === 'string' ? body.summary : undefined,
        };
        const result = ctx.store.applyAgentEdit(editInput);
        const appUrl = buildStandaloneAppUrl(ctx.port, ctx.token, activeSid);
        const autoWindow = body.autoWindow !== false;
        if (result.ok && autoWindow && ctx.getActiveClientCount() === 0) {
          launchStandaloneWindow(appUrl, { profileDir });
        }
        sendJson(res, 200, { ok: true, sessionId: activeSid, result, appUrl }, commonHeaders);
        return true;
      }

      case 'project': {
        const subAct = typeof body.action === 'string' ? body.action : 'list';
        const wsDir = typeof body.workspaceDir === 'string' ? body.workspaceDir.trim() : '';
        const customName = typeof body.name === 'string' ? body.name.trim() : undefined;
        let snapshot = ctx.store.getSnapshot(activeSid);
        if (subAct === 'add' && wsDir) {
          snapshot = ctx.store.pinProject(wsDir, customName, activeSid);
        } else if (subAct === 'remove' && wsDir) {
          snapshot = ctx.store.unpinProject(wsDir, activeSid);
        } else if (subAct === 'switch' && wsDir) {
          snapshot = ctx.store.switchWindowWorkspace(wsDir, activeSid);
        }
        sendJson(
          res,
          200,
          {
            ok: true,
            pinnedProjects: snapshot.pinnedProjects ?? [],
            recentWorkspaces: snapshot.recentWorkspaces ?? [],
            snapshot,
          },
          commonHeaders
        );
        return true;
      }

      case 'stop': {
        sendJson(res, 200, { ok: true, stopping: true }, commonHeaders);
        setTimeout(() => ctx.requestShutdown?.(), 50);
        return true;
      }

      default:
        sendJson(res, 404, { ok: false, error: `Unknown daemon endpoint: ${action}` }, commonHeaders);
        return true;
    }
  } catch (err) {
    sendJson(
      res,
      500,
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      commonHeaders
    );
    return true;
  }
}
