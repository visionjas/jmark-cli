/**
 * [INPUT]: 依赖 node:http、ws、DocumentStore、mediaResolver.ts、vendorAssets.ts 与 daemonHttpRoutes.ts
 * [OUTPUT]: 对外提供 WsBridgeServer，统一承载本地 WebSocket 实时状态同步、媒体流与独立窗口 / 守护进程 HTTP 网关
 * [POS]: src/server 的核心本地网络网关，连接后台 DocumentStore 与右侧独立写作台窗口
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import type { DocumentStore } from './documentStore.js';
import type { WsClientMessage, WsServerMessage } from '../shared/protocol.js';
import { resolvePreviewCanvas, resolvePreviewMedia } from './mediaResolver.js';
import { loadMermaidVendorAssetAsync } from './vendorAssets.js';
import { handleStandaloneAndDaemonHttp } from './daemonHttpRoutes.js';
import { buildStandaloneAppUrl } from './daemonLock.js';
import { pickNativeDirectory, pickNativeFile } from './nativeDialog.js';
import { launchStandaloneWindow } from './windowLauncher.js';

export interface WsBridgeOptions {
  uiDir?: string;
  resolveHtml?: () => string;
  dataDir?: string;
  requestShutdown?: () => void;
  token?: string;
  mediaToken?: string;
  preferredPort?: number;
}

export class WsBridgeServer {
  private readonly store: DocumentStore;
  private readonly uiDir?: string;
  private readonly resolveHtmlFn?: () => string;
  private readonly dataDir?: string;
  private readonly requestShutdownFn?: () => void;
  private readonly preferredPort: number;
  private readonly token: string;
  private readonly mediaToken: string;
  private readonly httpServer: http.Server;
  private readonly wss: WebSocketServer;
  private readonly clientSessions = new Map<WebSocket, string>();
  private readonly clientIds = new Map<WebSocket, string>();
  private unsubscribe?: () => void;
  private port = 0;

  constructor(store: DocumentStore, options?: WsBridgeOptions) {
    this.store = store;
    this.uiDir = options?.uiDir;
    this.resolveHtmlFn = options?.resolveHtml;
    this.dataDir = options?.dataDir;
    this.requestShutdownFn = options?.requestShutdown;
    this.preferredPort = options?.preferredPort ?? 0;
    this.token = options?.token || crypto.randomBytes(32).toString('hex');
    this.mediaToken = options?.mediaToken || crypto.randomBytes(32).toString('hex');
    this.httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    this.wss = new WebSocketServer({ server: this.httpServer });
  }

  private constantTimeEquals(candidate: string | null, expected: string): boolean {
    if (!candidate || candidate.length !== expected.length) return false;
    try {
      return crypto.timingSafeEqual(
        Buffer.from(candidate, 'utf8'),
        Buffer.from(expected, 'utf8')
      );
    } catch {
      return false;
    }
  }

  private isValidMediaOrWsToken(candidate: string | null): boolean {
    return (
      this.constantTimeEquals(candidate, this.mediaToken) ||
      this.constantTimeEquals(candidate, this.token)
    );
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const commonCorsHeaders: Record<string, string> = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'X-Content-Type-Options': 'nosniff',
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...commonCorsHeaders,
        'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      });
      res.end();
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(req.url ?? '/', `http://127.0.0.1:${this.port || 80}`);
    } catch {
      res.writeHead(400, commonCorsHeaders);
      res.end('Bad Request');
      return;
    }

    if (
      await handleStandaloneAndDaemonHttp(req, res, parsed, commonCorsHeaders, {
        store: this.store,
        port: this.port,
        token: this.token,
        mediaToken: this.mediaToken,
        getActiveClientCount: () => this.clientSessions.size,
        resolveHtml: () =>
          this.resolveHtmlFn
            ? this.resolveHtmlFn()
            : '<!doctype html><html><body>JMark UI not configured</body></html>',
        constantTimeEquals: (c, e) => this.constantTimeEquals(c, e),
        dataDir: this.dataDir,
        requestShutdown: this.requestShutdownFn,
      })
    ) {
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, commonCorsHeaders);
      res.end('Method Not Allowed');
      return;
    }

    const reqToken = parsed.searchParams.get('token');
    if (parsed.pathname === '/amark-health') {
      if (!this.constantTimeEquals(reqToken, this.token)) {
        res.writeHead(403, { ...commonCorsHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      res.writeHead(200, {
        ...commonCorsHeaders,
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({
          ok: true,
          wsPort: this.port,
          activeClients: this.clientSessions.size,
        })
      );
      return;
    }

    if (!this.isValidMediaOrWsToken(reqToken)) {
      res.writeHead(403, { ...commonCorsHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    if (parsed.pathname === '/amark-media') {
      const src = parsed.searchParams.get('src') ?? '';
      const sessionId = parsed.searchParams.get('sessionId') ?? undefined;
      const docId = parsed.searchParams.get('docId') ?? undefined;
      const docPath = parsed.searchParams.get('docPath') ?? undefined;

      const media = await resolvePreviewMedia(this.store, {
        sessionId,
        docId,
        docPath,
        src,
      });

      if (!media.ok) {
        res.writeHead(media.status, {
          ...commonCorsHeaders,
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(media.error);
        return;
      }

      if (media.etag && req.headers['if-none-match'] === media.etag) {
        res.writeHead(304, {
          ...commonCorsHeaders,
          ETag: media.etag,
          'Cache-Control': 'no-cache',
        });
        res.end();
        return;
      }

      const headers: Record<string, string | number> = {
        ...commonCorsHeaders,
        'Content-Type': media.mimeType,
        'Content-Length': media.buffer.byteLength,
        'Cache-Control': 'no-cache',
      };
      if (media.etag) {
        headers.ETag = media.etag;
      }
      if (media.isSvg) {
        headers['Content-Security-Policy'] =
          "default-src 'none'; style-src 'unsafe-inline'; img-src data:";
      }

      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(media.buffer);
      }
      return;
    }

    if (parsed.pathname === '/amark-canvas') {
      const src = parsed.searchParams.get('src') ?? '';
      const sessionId = parsed.searchParams.get('sessionId') ?? undefined;
      const docId = parsed.searchParams.get('docId') ?? undefined;
      const docPath = parsed.searchParams.get('docPath') ?? undefined;

      const resolved = resolvePreviewCanvas(this.store, {
        sessionId,
        docId,
        docPath,
        src,
      });

      if (!resolved.ok) {
        res.writeHead(resolved.status, {
          ...commonCorsHeaders,
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ ok: false, error: resolved.error }));
        return;
      }

      if (resolved.etag && req.headers['if-none-match'] === resolved.etag) {
        res.writeHead(304, {
          ...commonCorsHeaders,
          ETag: resolved.etag,
          'Cache-Control': 'private, max-age=30',
        });
        res.end();
        return;
      }

      const payloadBuf = Buffer.from(
        JSON.stringify({
          ok: true,
          displayPath: resolved.displayPath,
          rawJson: resolved.rawJson,
          canvas: resolved.canvas,
        }),
        'utf8'
      );
      res.writeHead(200, {
        ...commonCorsHeaders,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': payloadBuf.byteLength,
        ETag: resolved.etag,
        'Cache-Control': 'private, max-age=30',
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(payloadBuf);
      }
      return;
    }

    if (parsed.pathname === '/amark-vendor/mermaid.js') {
      const asset = await loadMermaidVendorAssetAsync(this.uiDir);
      if (!asset) {
        res.writeHead(404, { ...commonCorsHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Mermaid vendor bundle not found');
        return;
      }
      if (req.headers['if-none-match'] === asset.etag) {
        res.writeHead(304, {
          ...commonCorsHeaders,
          ETag: asset.etag,
          'Cache-Control': 'private, max-age=86400',
        });
        res.end();
        return;
      }
      const acceptEnc = String(req.headers['accept-encoding'] ?? '');
      const useGzip = /\bgzip\b/i.test(acceptEnc);
      if (useGzip) {
        res.writeHead(200, {
          ...commonCorsHeaders,
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Length': asset.gzipBuffer.byteLength,
          'Content-Encoding': 'gzip',
          'Cache-Control': 'private, max-age=86400',
          ETag: asset.etag,
          Vary: 'Accept-Encoding',
        });
        if (req.method === 'HEAD') {
          res.end();
        } else {
          res.end(asset.gzipBuffer);
        }
        return;
      }

      const fsPromises = await import('node:fs/promises');
      const rawBuf = await fsPromises.readFile(asset.filePath);
      res.writeHead(200, {
        ...commonCorsHeaders,
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Length': rawBuf.byteLength,
        'Cache-Control': 'private, max-age=86400',
        ETag: asset.etag,
        Vary: 'Accept-Encoding',
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(rawBuf);
      }
      return;
    }

    res.writeHead(404, commonCorsHeaders);
    res.end('Not Found');
  }

  getPort(): number {
    return this.port;
  }

  getToken(): string {
    return this.token;
  }

  getMediaToken(): string {
    return this.mediaToken;
  }

  getActiveClientCount(): number {
    return this.clientSessions.size;
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      const tryListen = (portToTry: number) => {
        this.httpServer.once('error', (err: NodeJS.ErrnoException) => {
          if (portToTry !== 0 && err.code === 'EADDRINUSE') {
            tryListen(0);
            return;
          }
          reject(err);
        });
        this.httpServer.listen(portToTry, '127.0.0.1', () => {
          const addr = this.httpServer.address();
          if (addr && typeof addr === 'object') {
            this.port = addr.port;
            resolve();
          } else {
            reject(new Error('Failed to bind local HTTP/WebSocket port'));
          }
        });
      };
      tryListen(this.preferredPort);
    });

    this.unsubscribe = this.store.subscribe((sessionId, snapshot, originClientId) => {
      for (const [ws, clientSid] of this.clientSessions.entries()) {
        if (clientSid === sessionId && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'state',
              snapshot,
              originClientId,
            } satisfies WsServerMessage)
          );
        }
      }
    });

    this.wss.on('connection', (ws, req) => {
      let authed = false;
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (reqUrl.searchParams.get('token') === this.token) {
          authed = true;
          const sid = this.store.markSessionActive(
            reqUrl.searchParams.get('sessionId') ?? undefined
          );
          const cid = reqUrl.searchParams.get('clientId') ?? undefined;
          this.clientSessions.set(ws, sid);
          if (cid) this.clientIds.set(ws, cid);
          this.send(ws, { type: 'auth_ok', sessionId: sid });
          this.send(ws, { type: 'state', snapshot: this.store.getSnapshot(sid) });
        }
      } catch {
        // fallback to message-based auth
      }

      const authTimer = authed
        ? null
        : setTimeout(() => {
            if (!authed) {
              this.send(ws, { type: 'auth_error', message: 'Authentication timeout' });
              ws.close(4001, 'Auth timeout');
            }
          }, 3000);

      ws.on('message', (raw) => {
        let msg: WsClientMessage;
        try {
          msg = JSON.parse(raw.toString()) as WsClientMessage;
        } catch {
          this.send(ws, { type: 'error', code: 'BAD_JSON', message: 'Invalid JSON payload' });
          return;
        }

        if (!authed) {
          if (msg.type === 'auth' && msg.token === this.token) {
            authed = true;
            if (authTimer) clearTimeout(authTimer);
            const sid = this.store.markSessionActive(msg.sessionId);
            this.clientSessions.set(ws, sid);
            if (msg.clientId) this.clientIds.set(ws, msg.clientId);
            this.send(ws, { type: 'auth_ok', sessionId: sid });
            this.send(ws, { type: 'state', snapshot: this.store.getSnapshot(sid) });
          } else {
            this.send(ws, { type: 'auth_error', message: 'Invalid token' });
            ws.close(4003, 'Invalid token');
          }
          return;
        }

        void this.handleClientMessage(ws, msg);
      });

      ws.on('close', () => {
        if (authTimer) clearTimeout(authTimer);
        this.clientSessions.delete(ws);
        this.clientIds.delete(ws);
        this.store.flushAllDirtyToDisk();
      });
    });

    return this.port;
  }

  private resolveMsgSession(ws: WebSocket, explicitSid?: string): string {
    if (explicitSid && explicitSid.trim()) {
      const sid = this.store.markSessionActive(explicitSid);
      this.clientSessions.set(ws, sid);
      return sid;
    }
    return this.clientSessions.get(ws) ?? this.store.markSessionActive(undefined);
  }

  private async handleClientMessage(ws: WebSocket, msg: WsClientMessage): Promise<void> {
    const requestId = 'requestId' in msg ? msg.requestId : undefined;
    try {
      switch (msg.type) {
        case 'ping':
          this.send(ws, { type: 'pong' });
          break;
        case 'bind_session': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          this.send(ws, { type: 'state', snapshot: this.store.getSnapshot(sid) });
          break;
        }
        case 'get_state': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          this.send(ws, { type: 'state', snapshot: this.store.getSnapshot(sid) });
          break;
        }
        case 'sync': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const clientId = msg.clientId ?? this.clientIds.get(ws);
          if (clientId) this.clientIds.set(ws, clientId);
          const res = this.store.syncFromUi({
            sessionId: sid,
            clientId,
            docId: msg.docId,
            content: msg.content,
            expectedRevision: msg.expectedRevision,
            selection: msg.selection,
            viewport: msg.viewport,
            isUserTyping: msg.isUserTyping,
            nativeContextActive: msg.nativeContextActive,
            forceSelectionInject: msg.forceSelectionInject,
            pendingDirective: msg.pendingDirective,
          });
          this.send(ws, {
            type: 'sync_ack',
            requestId: msg.requestId,
            clientId,
            docId: msg.docId,
            revision: res.revision,
            dirty: res.dirty,
            conflict: res.conflict,
            snapshot: res.conflict ? res.snapshot : undefined,
          });
          break;
        }
        case 'dismiss_background_notice': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.dismissBackgroundNotice(sid, msg.noticeId);
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'focus_window': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          this.store.focusWindowSession(sid);
          break;
        }
        case 'spawn_window': {
          const curSid = this.resolveMsgSession(ws, msg.sessionId);
          const curSnap = this.store.getSnapshot(curSid);
          const newSid = this.store.allocateWindowSessionId();
          const targetWs = msg.workspaceDir || curSnap.workspace.workspaceRoot;
          if (targetWs) {
            this.store.bindSessionWorkspace(newSid, targetWs);
          }
          if (msg.filePath) {
            this.store.openFile(msg.filePath, {
              sessionId: newSid,
              allowOutsideWorkspace: true,
            });
          }
          const newUrl = buildStandaloneAppUrl(this.port, this.token, newSid);
          launchStandaloneWindow(newUrl, {
            force: true,
            profileDir: this.dataDir ? path.join(this.dataDir, 'window-profile') : undefined,
          });
          break;
        }
        case 'switch_project': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.switchWindowWorkspace(msg.workspaceDir, sid);
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'project_shelf': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot =
            msg.action === 'pin'
              ? this.store.pinProject(msg.workspaceDir, msg.name, sid)
              : this.store.unpinProject(msg.workspaceDir, sid);
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'pick_native_path': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const curSnap = this.store.getSnapshot(sid);
          const defaultDir = curSnap.workspace?.currentDir || curSnap.workspace?.workspaceRoot;
          if (msg.kind === 'directory') {
            const picked = await pickNativeDirectory(defaultDir);
            if (!picked.ok) {
              throw new Error(picked.error || '选择文件夹失败');
            }
            if (!picked.canceled && picked.path) {
              if (msg.pinToShelf !== false) {
                this.store.pinProject(picked.path, undefined, sid);
              }
              const snapshot = this.store.switchWindowWorkspace(picked.path, sid);
              this.send(ws, { type: 'state', snapshot });
            }
          } else {
            const picked = await pickNativeFile(defaultDir);
            if (!picked.ok) {
              throw new Error(picked.error || '选择文件失败');
            }
            if (!picked.canceled && picked.path) {
              const snapshot = this.store.openFile(picked.path, {
                sessionId: sid,
                allowOutsideWorkspace: true,
              });
              this.send(ws, { type: 'state', snapshot });
            }
          }
          break;
        }
        case 'pin_add': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.addPinnedQuote({
            sessionId: sid,
            selection: msg.selection,
            nativeContextActive: msg.nativeContextActive,
          });
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'pin_remove': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.removePinnedQuote(
            msg.pinId,
            sid,
            msg.nativeContextActive
          );
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'pin_clear': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.clearPinnedQuotes(sid, msg.nativeContextActive);
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'update_settings': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.updateSettings(msg.patch, sid);
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'queue_global_handoff': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.queueGlobalHandoff({
            sessionId: sid,
            promptPrefix: msg.promptPrefix,
            selection: msg.selection,
            pendingDirective: msg.pendingDirective,
          });
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'clear_global_handoff': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.clearGlobalHandoff(sid);
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'save': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.saveDocument(msg.docId, msg.saveAsPath, sid);
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'save_copy': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.saveCopy(msg.docId, msg.targetPath, sid);
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'open_file': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.openFile(msg.filePath, { sessionId: sid });
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'mount_host_file': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.mountVirtualHostFile({
            sessionId: sid,
            resourceUri: msg.resourceUri,
            name: msg.name,
            content: msg.content,
          });
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'browse_dir': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.browseDirectory(msg.dirPath, sid);
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'create_file': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.createFileInDir({
            sessionId: sid,
            dirPath: msg.dirPath,
            fileName: msg.fileName,
            initialContent: msg.initialContent,
          });
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'close_to_workspace': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.closeToWorkspace(sid);
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'review': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.resolveProposal(msg.docId, msg.decision, sid);
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'resolve_disk_conflict': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = this.store.resolveDiskConflict(msg.docId, msg.resolution, sid);
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'plugin_update': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const snapshot = await this.store.runPluginUpdate(msg.action, msg.force ?? true, sid);
          this.send(ws, { type: 'state', snapshot });
          break;
        }
        case 'preview_conversation_workspace': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const preview = await this.store.previewConversationWorkspace(msg.filePath, sid);
          this.send(ws, {
            type: 'workspace_preview',
            requestId: msg.requestId,
            preview,
          });
          break;
        }
        case 'start_conversation': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const { result, snapshot } = await this.store.startConversationForFile({
            idempotencyKey: msg.idempotencyKey ?? msg.requestId,
            sessionId: sid,
            filePath: msg.filePath,
            prompt: msg.prompt,
            title: msg.title,
            model: msg.model,
            selection: msg.selection,
            pendingDirective: msg.pendingDirective,
          });
          this.send(ws, {
            type: 'conversation_started',
            requestId: msg.requestId,
            result,
            snapshot,
          });
          break;
        }
        case 'prepare_native_new_conversation': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const prepared = this.store.prepareNativeNewConversation({
            sessionId: sid,
            filePath: msg.filePath,
            prompt: msg.prompt,
            selection: msg.selection,
            pendingDirective: msg.pendingDirective,
          });
          this.send(ws, {
            type: 'native_new_prepared',
            requestId: msg.requestId,
            prepared,
          });
          break;
        }
        case 'commit_native_new_conversation': {
          const sid = this.resolveMsgSession(ws, msg.sessionId);
          const { result, snapshot } = this.store.commitNativeNewConversation({
            sessionId: sid,
            handoffId: msg.handoffId,
            conversationId: msg.conversationId,
            filePath: msg.filePath,
            selection: msg.selection,
          });
          this.send(ws, {
            type: 'conversation_started',
            requestId: msg.requestId,
            result,
            snapshot,
          });
          break;
        }
        case 'abort_native_new_conversation': {
          this.store.abortNativeNewConversation(msg.handoffId);
          break;
        }
      }
    } catch (err) {
      this.send(ws, {
        type: 'error',
        requestId,
        code: 'OP_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private send(ws: WebSocket, msg: WsServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.store.closeWatchers();
    for (const ws of this.clientSessions.keys()) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.clientSessions.clear();
    this.clientIds.clear();
    await new Promise<void>((resolve) => {
      this.wss.close(() => {
        this.httpServer.close(() => resolve());
      });
    });
  }
}
