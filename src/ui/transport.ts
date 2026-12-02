/**
 * [INPUT]: 依赖 @modelcontextprotocol/ext-apps、zod 与 protocol.ts，负责独立窗口与守护服务的实时双向通信
 * [OUTPUT]: 对外提供 AdaptiveEditorTransport，同步正文、划词选区、视口位置、固定引用与审阅决断
 * [POS]: src/ui 的传输引擎，优先通过本地 WebSocket 实现毫秒级状态同步
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { z } from 'zod';
import type { App } from '@modelcontextprotocol/ext-apps';
import type {
  AmarkSettings,
  BootConfig,
  DocumentSnapshot,
  NativeNewConversationPrepared,
  PendingHookDirective,
  SelectionInfo,
  StartConversationResult,
  TransportKind,
  ViewportInfo,
  WorkspaceProjectPreview,
  WsClientMessage,
  WsServerMessage,
} from '../shared/protocol.js';

export interface SnapshotDeliveryMeta {
  isSelfEcho?: boolean;
}

export interface SyncAckInfo {
  docId: string;
  revision: string;
  dirty: boolean;
}

export interface TransportCallbacks {
  onSnapshot: (snapshot: DocumentSnapshot, meta?: SnapshotDeliveryMeta) => void;
  onSyncAck?: (ack: SyncAckInfo) => void;
  onTransportKind: (kind: TransportKind) => void;
  onError: (message: string) => void;
}

function makeClientId(): string {
  return `cli_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
}

export class AdaptiveEditorTransport {
  private readonly app: App;
  private readonly boot: BootConfig;
  private readonly cb: TransportCallbacks;
  private readonly clientId: string = makeClientId();

  private sessionId: string | undefined;
  private explicitSessionBound = false;
  private connectingWs = false;
  private startPromise: Promise<void> | null = null;
  private ws: WebSocket | null = null;
  private wsReady = false;
  private destroyed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly lastKnownRevisions = new Map<string, string>();
  private readonly pendingWsAckResolvers = new Map<string, () => void>();
  private readonly pendingWsRpcResolvers = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  private rpcSyncInFlight = false;
  private rpcSyncPromise: Promise<void> | null = null;
  private pendingSyncArgs: {
    sessionId?: string;
    docId: string;
    content?: string;
    expectedRevision?: string;
    selection?: SelectionInfo | null;
    viewport?: ViewportInfo | null;
    isUserTyping?: boolean;
    nativeContextActive?: boolean;
    forceSelectionInject?: boolean;
    pendingDirective?: PendingHookDirective | null;
  } | null = null;
  private syncDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    app: App,
    boot: BootConfig,
    initialSessionId: string | undefined,
    cb: TransportCallbacks
  ) {
    this.app = app;
    this.boot = boot;
    this.explicitSessionBound = Boolean(initialSessionId);
    this.sessionId = initialSessionId || boot.defaultSessionId;
    this.cb = cb;
  }

  getClientId(): string {
    return this.clientId;
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  hasUnsentSyncFor(docId: string): boolean {
    return Boolean(this.pendingSyncArgs && this.pendingSyncArgs.docId === docId);
  }

  private recordSnapshotRevision(snap: DocumentSnapshot): void {
    if (snap.hasActiveDocument && snap.docId && snap.revision) {
      this.lastKnownRevisions.set(snap.docId, snap.revision);
    }
  }

  private deliverSnapshot(snap: DocumentSnapshot, meta?: SnapshotDeliveryMeta): void {
    if (
      this.explicitSessionBound &&
      this.sessionId &&
      snap.sessionId &&
      snap.sessionId !== this.sessionId
    ) {
      // Ignore stale snapshots emitted from a superseded defaultSessionId socket before bind_session completes
      return;
    }
    if (!this.explicitSessionBound && snap.sessionId) {
      this.sessionId = snap.sessionId;
    }
    if (snap.deferredContent) {
      // Never apply an empty truncated trajectory snapshot to the editor canvas; fetch full state!
      void this.fetchStateViaRpc(snap.filePath ?? undefined);
      return;
    }
    // Only advance `lastKnownRevisions` when this snapshot's content is actually adopted (or self-echo);
    // if local unsent edits are pending, keep the base revision so `syncFromUi` triggers 3-way merge instead of clobbering!
    if (meta?.isSelfEcho || !this.hasUnsentSyncFor(snap.docId)) {
      this.recordSnapshotRevision(snap);
    }
    this.cb.onSnapshot(snap, meta);
  }

  bindSession(nextSessionId: string, opts?: { suppressFetch?: boolean }): void {
    if (!nextSessionId) return;
    const changed = nextSessionId !== this.sessionId;
    this.explicitSessionBound = true;
    this.sessionId = nextSessionId;
    if (!changed && this.wsReady) return;
    if (this.sendWs({ type: 'bind_session', sessionId: nextSessionId })) {
      return;
    }
    if (!opts?.suppressFetch && !this.connectingWs) {
      void this.fetchStateViaRpc();
    }
  }

  start(opts?: { skipInitialFetch?: boolean }): Promise<void> {
    if (!this.startPromise) {
      this.startPromise = this.runStart(opts?.skipInitialFetch ?? false);
    }
    return this.startPromise;
  }

  async waitUntilStarted(): Promise<void> {
    if (this.startPromise) {
      await this.startPromise;
    }
  }

  private async runStart(skipInitialFetch: boolean): Promise<void> {
    if (this.boot.wsPort && this.boot.wsToken) {
      const wsConnected = await this.tryConnectWs(this.boot.wsPort, this.boot.wsToken);
      if (wsConnected || this.destroyed) {
        return;
      }
    }

    if (this.destroyed) return;
    this.cb.onTransportKind('rpc');
    if (!skipInitialFetch) {
      await this.fetchStateViaRpc();
    }
  }

  private scheduleWsReconnect(): void {
    if (this.destroyed || this.reconnectTimer || !this.boot.wsPort || !this.boot.wsToken) {
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.destroyed && !this.wsReady && this.boot.wsPort && this.boot.wsToken) {
        void this.tryConnectWs(this.boot.wsPort, this.boot.wsToken);
      }
    }, 2500);
  }

  private tryConnectWs(port: number, token: string): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.destroyed) {
        resolve(false);
        return;
      }

      this.connectingWs = true;
      this.cb.onTransportKind('connecting');
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        this.connectingWs = false;
        resolve(ok);
      };

      let socket: WebSocket;
      try {
        const sidParam = this.sessionId ? `&sessionId=${encodeURIComponent(this.sessionId)}` : '';
        const cidParam = `&clientId=${encodeURIComponent(this.clientId)}`;
        socket = new WebSocket(
          `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}${sidParam}${cidParam}`
        );
      } catch {
        finish(false);
        return;
      }

      const timeout = setTimeout(() => {
        try {
          socket.close();
        } catch {
          // ignore
        }
        finish(false);
      }, 1600);

      socket.onopen = () => {
        if (this.destroyed) {
          try {
            socket.close();
          } catch {
            // ignore
          }
          finish(false);
          return;
        }
        this.ws = socket;
      };

      socket.onmessage = (evt) => {
        if (this.destroyed) return;
        try {
          const msg = JSON.parse(String(evt.data)) as WsServerMessage;
          if (msg.type === 'auth_ok') {
            clearTimeout(timeout);
            if (!this.sessionId && msg.sessionId) {
              this.sessionId = msg.sessionId;
            }
            this.wsReady = true;
            if (this.explicitSessionBound && this.sessionId && msg.sessionId !== this.sessionId) {
              this.sendWs({ type: 'bind_session', sessionId: this.sessionId });
            }
            this.cb.onTransportKind('ws');
            finish(true);
            return;
          }
          if (msg.type === 'auth_error') {
            clearTimeout(timeout);
            this.wsReady = false;
            finish(false);
            return;
          }
          if (msg.type === 'state') {
            const isSelfEcho = Boolean(
              msg.originClientId && msg.originClientId === this.clientId
            );
            this.deliverSnapshot(msg.snapshot, { isSelfEcho });
            return;
          }
          if (msg.type === 'sync_ack') {
            if (msg.requestId) {
              const resolveAck = this.pendingWsAckResolvers.get(msg.requestId);
              if (resolveAck) {
                this.pendingWsAckResolvers.delete(msg.requestId);
                resolveAck();
              }
            }
            if (msg.conflict && msg.snapshot) {
              this.deliverSnapshot(msg.snapshot, { isSelfEcho: false });
            } else if (msg.revision) {
              if (msg.docId) {
                this.lastKnownRevisions.set(msg.docId, msg.revision);
              }
              this.cb.onSyncAck?.({
                docId: msg.docId ?? '',
                revision: msg.revision,
                dirty: msg.dirty,
              });
            }
            return;
          }
          if (msg.type === 'workspace_preview') {
            if (msg.requestId) {
              const p = this.pendingWsRpcResolvers.get(msg.requestId);
              if (p) {
                this.pendingWsRpcResolvers.delete(msg.requestId);
                p.resolve(msg.preview);
              }
            }
            return;
          }
          if (msg.type === 'native_new_prepared') {
            if (msg.requestId) {
              const p = this.pendingWsRpcResolvers.get(msg.requestId);
              if (p) {
                this.pendingWsRpcResolvers.delete(msg.requestId);
                p.resolve(msg.prepared);
              }
            }
            return;
          }
          if (msg.type === 'conversation_started') {
            if (msg.snapshot) {
              this.deliverSnapshot(msg.snapshot, { isSelfEcho: false });
            }
            if (msg.requestId) {
              const p = this.pendingWsRpcResolvers.get(msg.requestId);
              if (p) {
                this.pendingWsRpcResolvers.delete(msg.requestId);
                p.resolve(msg.result);
              }
            }
            return;
          }
          if (msg.type === 'error') {
            if (msg.requestId) {
              const resolveAck = this.pendingWsAckResolvers.get(msg.requestId);
              if (resolveAck) {
                this.pendingWsAckResolvers.delete(msg.requestId);
                resolveAck();
              }
              const pendingRpc = this.pendingWsRpcResolvers.get(msg.requestId);
              if (pendingRpc) {
                this.pendingWsRpcResolvers.delete(msg.requestId);
                pendingRpc.reject(new Error(msg.message));
                return;
              }
            }
            this.cb.onError(msg.message);
          }
        } catch {
          // ignore malformed frames
        }
      };

      socket.onerror = () => {
        clearTimeout(timeout);
        this.wsReady = false;
        finish(false);
      };

      socket.onclose = () => {
        clearTimeout(timeout);
        for (const fn of this.pendingWsAckResolvers.values()) {
          fn();
        }
        this.pendingWsAckResolvers.clear();
        const wasReady = this.wsReady;
        this.wsReady = false;
        this.ws = null;
        if (!settled) {
          finish(false);
        } else if (wasReady && !this.destroyed) {
          this.cb.onTransportKind('rpc');
          this.scheduleWsReconnect();
        }
      };
    });
  }

  private sendWs(msg: WsClientMessage): boolean {
    if (this.wsReady && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }

  private async callAppTool<T extends Record<string, unknown>>(
    name: string,
    args: Record<string, unknown>
  ): Promise<T | null> {
    if (this.destroyed) return null;
    try {
      const fullArgs = this.sessionId ? { sessionId: this.sessionId, ...args } : args;
      const result = await this.app.callServerTool({ name, arguments: fullArgs });
      if (result.isError) {
        const errText = result.content
          ?.map((c) => ('text' in c ? c.text : ''))
          .filter(Boolean)
          .join(' ');
        if (errText) this.cb.onError(errText);
        return null;
      }
      return (result.structuredContent as T | undefined) ?? null;
    } catch (err) {
      if (!this.destroyed) {
        this.cb.onError(err instanceof Error ? err.message : String(err));
      }
      return null;
    }
  }

  async fetchStateViaRpc(filePath?: string): Promise<void> {
    if (!filePath && this.sendWs({ type: 'get_state', sessionId: this.sessionId })) return;
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_state',
      filePath ? { filePath } : {}
    );
    if (snap && snap.workspace) {
      this.deliverSnapshot(snap as unknown as DocumentSnapshot, { isSelfEcho: false });
    }
  }

  scheduleSync(params: {
    docId: string;
    content?: string;
    expectedRevision?: string;
    selection?: SelectionInfo | null;
    viewport?: ViewportInfo | null;
    isUserTyping?: boolean;
    nativeContextActive?: boolean;
    forceSelectionInject?: boolean;
    pendingDirective?: PendingHookDirective | null;
  }): void {
    if (!params.docId) return;
    const samePendingDoc = this.pendingSyncArgs?.docId === params.docId;
    const latestRev = this.lastKnownRevisions.get(params.docId) ?? params.expectedRevision;
    const preserveForce = Boolean(
      params.forceSelectionInject || (samePendingDoc && this.pendingSyncArgs?.forceSelectionInject)
    );
    const preserveTyping = Boolean(
      params.isUserTyping || (samePendingDoc && this.pendingSyncArgs?.isUserTyping)
    );
    const preserveDirective =
      params.pendingDirective !== undefined
        ? params.pendingDirective
        : samePendingDoc
          ? this.pendingSyncArgs?.pendingDirective
          : undefined;
    const effectiveContent =
      params.content !== undefined
        ? params.content
        : samePendingDoc
          ? this.pendingSyncArgs?.content
          : undefined;
    const effectiveSelection =
      params.selection !== undefined
        ? params.selection
        : samePendingDoc
          ? this.pendingSyncArgs?.selection
          : undefined;
    const effectiveViewport =
      params.viewport !== undefined
        ? params.viewport
        : samePendingDoc
          ? this.pendingSyncArgs?.viewport
          : undefined;
    this.pendingSyncArgs = {
      ...params,
      content: effectiveContent,
      ...(effectiveSelection !== undefined ? { selection: effectiveSelection } : {}),
      ...(effectiveViewport !== undefined ? { viewport: effectiveViewport } : {}),
      isUserTyping: preserveTyping || undefined,
      forceSelectionInject: preserveForce || undefined,
      ...(preserveDirective !== undefined ? { pendingDirective: preserveDirective } : {}),
      expectedRevision: latestRev,
      sessionId: this.sessionId,
    };
    if (this.syncDebounceTimer) {
      clearTimeout(this.syncDebounceTimer);
    }
    const delay = this.wsReady ? 80 : 200;
    this.syncDebounceTimer = setTimeout(() => {
      void this.flushPendingSync();
    }, delay);
  }

  async flushPendingSync(): Promise<void> {
    if (this.syncDebounceTimer) {
      clearTimeout(this.syncDebounceTimer);
      this.syncDebounceTimer = null;
    }
    const payload = this.pendingSyncArgs;
    if (!payload) return;

    const effectiveExpectedRev =
      this.lastKnownRevisions.get(payload.docId) ?? payload.expectedRevision;
    const reqId = `sync_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

    if (this.wsReady && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.pendingSyncArgs = null;
      const timeoutMs = payload.pendingDirective ? 3500 : 800;
      const wsAcked = await new Promise<boolean>((resolve) => {
        const ackTimer = setTimeout(() => {
          this.pendingWsAckResolvers.delete(reqId);
          resolve(false);
        }, timeoutMs);
        this.pendingWsAckResolvers.set(reqId, () => {
          clearTimeout(ackTimer);
          resolve(true);
        });
        const sent = this.sendWs({
          type: 'sync',
          requestId: reqId,
          clientId: this.clientId,
          sessionId: payload.sessionId ?? this.sessionId,
          docId: payload.docId,
          ...(payload.content !== undefined ? { content: payload.content } : {}),
          expectedRevision: effectiveExpectedRev,
          selection: payload.selection,
          viewport: payload.viewport,
          isUserTyping: payload.isUserTyping,
          nativeContextActive: payload.nativeContextActive,
          forceSelectionInject: payload.forceSelectionInject,
          pendingDirective: payload.pendingDirective,
        });
        if (!sent) {
          clearTimeout(ackTimer);
          this.pendingWsAckResolvers.delete(reqId);
          resolve(false);
        }
      });
      if (wsAcked || !payload.pendingDirective) {
        return;
      }
      // If WS ack timed out while carrying a critical `pendingDirective`, re-queue and fall through to RPC sync!
      this.pendingSyncArgs = payload;
    }

    // Strictly serialize RPC sync requests; callers like `save()` await the active drain promise!
    if (this.rpcSyncInFlight && this.rpcSyncPromise) {
      await this.rpcSyncPromise;
      return;
    }

    this.rpcSyncInFlight = true;
    this.rpcSyncPromise = (async () => {
      try {
        while (this.pendingSyncArgs && !this.destroyed) {
          const batch = this.pendingSyncArgs;
          this.pendingSyncArgs = null;
          const revForBatch =
            this.lastKnownRevisions.get(batch.docId) ?? batch.expectedRevision;

          const res = await this.callAppTool<{
            accepted?: boolean;
            conflict?: boolean;
            revision?: string;
            dirty?: boolean;
            snapshot?: DocumentSnapshot;
          }>('amark_app_sync', {
            ...batch,
            clientId: this.clientId,
            expectedRevision: revForBatch,
          });

          if (res?.conflict && res.snapshot) {
            this.deliverSnapshot(res.snapshot, { isSelfEcho: false });
            break;
          }
          if (res?.accepted && res.revision) {
            this.lastKnownRevisions.set(batch.docId, res.revision);
            this.cb.onSyncAck?.({
              docId: batch.docId,
              revision: res.revision,
              dirty: Boolean(res.dirty),
            });
          }
        }
      } finally {
        this.rpcSyncInFlight = false;
        this.rpcSyncPromise = null;
      }
    })();

    await this.rpcSyncPromise;
  }

  async save(docId: string): Promise<void> {
    await this.flushPendingSync();
    if (this.sendWs({ type: 'save', sessionId: this.sessionId, docId })) return;
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_save',
      { docId }
    );
    if (snap && snap.workspace) this.deliverSnapshot(snap as unknown as DocumentSnapshot);
  }

  async saveCopy(docId: string, targetPath: string): Promise<void> {
    await this.flushPendingSync();
    if (this.sendWs({ type: 'save_copy', sessionId: this.sessionId, docId, targetPath })) return;
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_workspace',
      { action: 'save_copy', docId, targetPath }
    );
    if (snap && snap.workspace) this.deliverSnapshot(snap as unknown as DocumentSnapshot);
  }

  async openFile(filePath: string): Promise<void> {
    await this.flushPendingSync();
    if (this.sendWs({ type: 'open_file', sessionId: this.sessionId, filePath })) return;
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_open_file',
      { filePath }
    );
    if (snap && snap.workspace) this.deliverSnapshot(snap as unknown as DocumentSnapshot);
  }

  async dismissBackgroundNotice(noticeId?: string): Promise<void> {
    this.sendWs({
      type: 'dismiss_background_notice',
      sessionId: this.sessionId,
      noticeId,
    });
  }

  focusWindow(): void {
    this.sendWs({
      type: 'focus_window',
      sessionId: this.sessionId,
    });
  }

  spawnNewWindow(opts?: { workspaceDir?: string; filePath?: string }): void {
    this.sendWs({
      type: 'spawn_window',
      sessionId: this.sessionId,
      workspaceDir: opts?.workspaceDir,
      filePath: opts?.filePath,
    });
  }

  async switchProject(workspaceDir: string): Promise<void> {
    await this.flushPendingSync();
    this.sendWs({
      type: 'switch_project',
      sessionId: this.sessionId,
      workspaceDir,
    });
  }

  pinProject(workspaceDir: string, name?: string): void {
    this.sendWs({
      type: 'project_shelf',
      sessionId: this.sessionId,
      action: 'pin',
      workspaceDir,
      name,
    });
  }

  unpinProject(workspaceDir: string): void {
    this.sendWs({
      type: 'project_shelf',
      sessionId: this.sessionId,
      action: 'unpin',
      workspaceDir,
    });
  }

  pickNativePath(kind: 'directory' | 'file', pinToShelf = true): void {
    this.sendWs({
      type: 'pick_native_path',
      sessionId: this.sessionId,
      kind,
      pinToShelf,
    });
  }

  async mountHostFile(
    resourceUri: string,
    name: string,
    content: string,
    explicitSessionId?: string
  ): Promise<void> {
    if (explicitSessionId) {
      this.bindSession(explicitSessionId, { suppressFetch: true });
    }
    await this.flushPendingSync();
    if (
      this.sendWs({
        type: 'mount_host_file',
        sessionId: this.sessionId,
        resourceUri,
        name,
        content,
      })
    ) {
      return;
    }
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_mount_host_file',
      { resourceUri, name, content }
    );
    if (snap && snap.workspace) this.deliverSnapshot(snap as unknown as DocumentSnapshot);
  }

  async browseDir(dirPath?: string): Promise<void> {
    await this.flushPendingSync();
    if (this.sendWs({ type: 'browse_dir', sessionId: this.sessionId, dirPath })) return;
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_workspace',
      { action: 'browse_dir', ...(dirPath ? { dirPath } : {}) }
    );
    if (snap && snap.workspace) this.deliverSnapshot(snap as unknown as DocumentSnapshot);
  }

  async createFile(fileName: string, dirPath?: string): Promise<void> {
    await this.flushPendingSync();
    if (this.sendWs({ type: 'create_file', sessionId: this.sessionId, dirPath, fileName })) return;
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_workspace',
      { action: 'create_file', ...(dirPath ? { dirPath } : {}), fileName }
    );
    if (snap && snap.workspace) this.deliverSnapshot(snap as unknown as DocumentSnapshot);
  }

  async closeToWorkspace(): Promise<void> {
    await this.flushPendingSync();
    if (this.sendWs({ type: 'close_to_workspace', sessionId: this.sessionId })) return;
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_workspace',
      { action: 'close_to_workspace' }
    );
    if (snap && snap.workspace) this.deliverSnapshot(snap as unknown as DocumentSnapshot);
  }

  async reviewProposal(
    docId: string,
    decision: 'accept' | 'reject' | 'undo_ai' | 'dismiss_ai_undo'
  ): Promise<void> {
    await this.flushPendingSync();
    if (this.sendWs({ type: 'review', sessionId: this.sessionId, docId, decision })) return;
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_review',
      { docId, decision }
    );
    if (snap && snap.workspace) this.deliverSnapshot(snap as unknown as DocumentSnapshot);
  }

  async resolveDiskConflict(
    docId: string,
    resolution: 'keep_local' | 'load_disk'
  ): Promise<void> {
    await this.flushPendingSync();
    if (
      this.sendWs({
        type: 'resolve_disk_conflict',
        sessionId: this.sessionId,
        docId,
        resolution,
      })
    ) {
      return;
    }
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_review',
      { docId, decision: resolution }
    );
    if (snap && snap.workspace) this.deliverSnapshot(snap as unknown as DocumentSnapshot);
  }

  async addPin(selection: SelectionInfo, nativeContextActive: boolean): Promise<void> {
    await this.flushPendingSync();
    if (
      this.sendWs({
        type: 'pin_add',
        sessionId: this.sessionId,
        selection,
        nativeContextActive,
      })
    ) {
      return;
    }
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_pin',
      { action: 'add', selection, nativeContextActive }
    );
    if (snap && snap.workspace) this.deliverSnapshot(snap as unknown as DocumentSnapshot);
  }

  async removePin(pinId: string, nativeContextActive: boolean): Promise<void> {
    if (
      this.sendWs({
        type: 'pin_remove',
        sessionId: this.sessionId,
        pinId,
        nativeContextActive,
      })
    ) {
      return;
    }
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_pin',
      { action: 'remove', pinId, nativeContextActive }
    );
    if (snap && snap.workspace) this.deliverSnapshot(snap as unknown as DocumentSnapshot);
  }

  async clearPins(nativeContextActive: boolean): Promise<void> {
    if (
      this.sendWs({
        type: 'pin_clear',
        sessionId: this.sessionId,
        nativeContextActive,
      })
    ) {
      return;
    }
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_pin',
      { action: 'clear', nativeContextActive }
    );
    if (snap && snap.workspace) this.deliverSnapshot(snap as unknown as DocumentSnapshot);
  }

  async updateSettings(patch: Partial<AmarkSettings>): Promise<void> {
    if (
      this.sendWs({
        type: 'update_settings',
        sessionId: this.sessionId,
        patch,
      })
    ) {
      return;
    }
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_settings',
      patch as Record<string, unknown>
    );
    if (snap && snap.workspace) this.deliverSnapshot(snap as unknown as DocumentSnapshot);
  }

  async queueGlobalHandoff(
    promptPrefix: string,
    selection: SelectionInfo,
    pendingDirective?: PendingHookDirective | null
  ): Promise<void> {
    await this.flushPendingSync();
    if (
      this.sendWs({
        type: 'queue_global_handoff',
        sessionId: this.sessionId,
        promptPrefix,
        selection,
        ...(pendingDirective ? { pendingDirective } : {}),
      })
    ) {
      return;
    }
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_handoff',
      {
        action: 'queue',
        promptPrefix,
        selection,
        ...(pendingDirective ? { pendingDirective } : {}),
      }
    );
    if (snap && snap.workspace) this.deliverSnapshot(snap as unknown as DocumentSnapshot);
  }

  async clearGlobalHandoff(): Promise<void> {
    if (
      this.sendWs({
        type: 'clear_global_handoff',
        sessionId: this.sessionId,
      })
    ) {
      return;
    }
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_handoff',
      { action: 'clear' }
    );
    if (snap && snap.workspace) this.deliverSnapshot(snap as unknown as DocumentSnapshot);
  }

  async runPluginUpdate(
    action: 'check' | 'install' | 'rollback',
    force = true
  ): Promise<void> {
    if (action !== 'check') {
      await this.flushPendingSync();
    }
    if (
      this.sendWs({
        type: 'plugin_update',
        sessionId: this.sessionId,
        action,
        force,
      })
    ) {
      return;
    }
    const snap = await this.callAppTool<DocumentSnapshot & Record<string, unknown>>(
      'amark_app_update',
      { action, force }
    );
    if (snap && snap.workspace) this.deliverSnapshot(snap as unknown as DocumentSnapshot);
  }

  async readMediaFallback(params: {
    docId?: string;
    docPath?: string | null;
    src: string;
  }): Promise<{ ok: boolean; mimeType?: string; base64?: string; error?: string }> {
    if (this.destroyed) return { ok: false, error: 'Transport destroyed' };
    try {
      const fullArgs: Record<string, unknown> = {
        ...(this.sessionId ? { sessionId: this.sessionId } : {}),
        ...(params.docId ? { docId: params.docId } : {}),
        ...(params.docPath ? { docPath: params.docPath } : {}),
        src: params.src,
      };
      const result = await this.app.callServerTool({
        name: 'amark_app_read_media',
        arguments: fullArgs,
      });
      const sc = (result.structuredContent ?? {}) as {
        ok?: boolean;
        mimeType?: string;
        base64?: string;
        error?: string;
      };
      if (sc.ok && sc.base64 && sc.mimeType) {
        return { ok: true, mimeType: sc.mimeType, base64: sc.base64 };
      }
      return { ok: false, error: sc.error || 'Media read failed' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async readCanvasFallback(params: {
    docId?: string;
    docPath?: string | null;
    src: string;
  }): Promise<{
    ok: boolean;
    displayPath?: string;
    rawJson?: string;
    canvas?: import('../shared/jsonCanvas.js').NormalizedJsonCanvas;
    error?: string;
  }> {
    if (this.destroyed) return { ok: false, error: 'Transport destroyed' };
    try {
      const fullArgs: Record<string, unknown> = {
        ...(this.sessionId ? { sessionId: this.sessionId } : {}),
        ...(params.docId ? { docId: params.docId } : {}),
        ...(params.docPath ? { docPath: params.docPath } : {}),
        src: params.src,
      };
      const result = await this.app.callServerTool({
        name: 'amark_app_read_canvas',
        arguments: fullArgs,
      });
      const sc = (result.structuredContent ?? {}) as {
        ok?: boolean;
        displayPath?: string;
        rawJson?: string;
        canvas?: import('../shared/jsonCanvas.js').NormalizedJsonCanvas;
        error?: string;
      };
      if (sc.ok && sc.canvas) {
        return {
          ok: true,
          displayPath: sc.displayPath,
          rawJson: sc.rawJson,
          canvas: sc.canvas,
        };
      }
      return { ok: false, error: sc.error || 'Canvas read failed' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async readVendorChunkFallback(
    asset: 'mermaid',
    chunkIndex: number
  ): Promise<{
    ok: boolean;
    chunkIndex?: number;
    totalChunks?: number;
    gzipBase64?: string;
    error?: string;
  }> {
    if (this.destroyed) return { ok: false, error: 'Transport destroyed' };
    try {
      const result = await this.app.callServerTool({
        name: 'amark_app_read_vendor',
        arguments: { asset, chunkIndex },
      });
      const sc = (result.structuredContent ?? {}) as {
        ok?: boolean;
        chunkIndex?: number;
        totalChunks?: number;
        gzipBase64?: string;
        error?: string;
      };
      if (sc.ok && typeof sc.gzipBase64 === 'string' && typeof sc.totalChunks === 'number') {
        return {
          ok: true,
          chunkIndex: sc.chunkIndex ?? chunkIndex,
          totalChunks: sc.totalChunks,
          gzipBase64: sc.gzipBase64,
        };
      }
      return { ok: false, error: sc.error || 'Vendor bundle read failed' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async previewConversationWorkspace(filePath: string): Promise<WorkspaceProjectPreview | null> {
    if (this.destroyed) return null;
    if (this.wsReady && this.ws && this.ws.readyState === WebSocket.OPEN) {
      const requestId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      try {
        return await new Promise<WorkspaceProjectPreview>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pendingWsRpcResolvers.delete(requestId);
            reject(new Error('Workspace preview timed out'));
          }, 4000);
          this.pendingWsRpcResolvers.set(requestId, {
            resolve: (val) => {
              clearTimeout(timer);
              resolve(val as WorkspaceProjectPreview);
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          });
          if (
            !this.sendWs({
              type: 'preview_conversation_workspace',
              requestId,
              sessionId: this.sessionId,
              filePath,
            })
          ) {
            clearTimeout(timer);
            this.pendingWsRpcResolvers.delete(requestId);
            reject(new Error('WS send failed'));
          }
        });
      } catch {
        // Fall through to RPC tool fallback
      }
    }

    const res = await this.callAppTool<{ preview?: WorkspaceProjectPreview }>(
      'amark_app_conversation',
      { action: 'preview', filePath }
    );
    return res?.preview ?? null;
  }

  private async prepareNativeNewConversation(params: {
    filePath?: string;
    prompt?: string;
    selection?: SelectionInfo | null;
    pendingDirective?: PendingHookDirective | null;
  }): Promise<NativeNewConversationPrepared | null> {
    if (this.destroyed) return null;
    const reqId = `prep_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

    if (this.wsReady && this.ws && this.ws.readyState === WebSocket.OPEN) {
      let wsTransmitted = false;
      try {
        return await new Promise<NativeNewConversationPrepared>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pendingWsRpcResolvers.delete(reqId);
            reject(new Error('prepare_native_new timed out'));
          }, 8000);
          this.pendingWsRpcResolvers.set(reqId, {
            resolve: (val) => {
              clearTimeout(timer);
              resolve(val as NativeNewConversationPrepared);
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          });
          if (
            this.sendWs({
              type: 'prepare_native_new_conversation',
              requestId: reqId,
              sessionId: this.sessionId,
              ...(params.filePath ? { filePath: params.filePath } : {}),
              ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
              ...(params.selection ? { selection: params.selection } : {}),
              ...(params.pendingDirective ? { pendingDirective: params.pendingDirective } : {}),
            })
          ) {
            wsTransmitted = true;
          } else {
            clearTimeout(timer);
            this.pendingWsRpcResolvers.delete(reqId);
            reject(new Error('WS send failed'));
          }
        });
      } catch (err) {
        if (wsTransmitted) throw err;
      }
    }

    const res = await this.callAppTool<{ prepared?: NativeNewConversationPrepared }>(
      'amark_app_conversation',
      {
        action: 'prepare_native_new',
        ...(params.filePath ? { filePath: params.filePath } : {}),
        ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
        ...(params.selection ? { selection: params.selection } : {}),
        ...(params.pendingDirective ? { pendingDirective: params.pendingDirective } : {}),
      }
    );
    return res?.prepared ?? null;
  }

  private async commitNativeNewConversation(params: {
    handoffId: string;
    conversationId: string;
    filePath?: string;
    selection?: SelectionInfo | null;
  }): Promise<StartConversationResult | null> {
    if (this.destroyed) return null;
    const reqId = `commit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

    if (this.wsReady && this.ws && this.ws.readyState === WebSocket.OPEN) {
      let wsTransmitted = false;
      try {
        return await new Promise<StartConversationResult>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pendingWsRpcResolvers.delete(reqId);
            reject(new Error('commit_native_new timed out'));
          }, 8000);
          this.pendingWsRpcResolvers.set(reqId, {
            resolve: (val) => {
              clearTimeout(timer);
              resolve(val as StartConversationResult);
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          });
          if (
            this.sendWs({
              type: 'commit_native_new_conversation',
              requestId: reqId,
              sessionId: this.sessionId,
              handoffId: params.handoffId,
              conversationId: params.conversationId,
              ...(params.filePath ? { filePath: params.filePath } : {}),
              ...(params.selection ? { selection: params.selection } : {}),
            })
          ) {
            wsTransmitted = true;
          } else {
            clearTimeout(timer);
            this.pendingWsRpcResolvers.delete(reqId);
            reject(new Error('WS send failed'));
          }
        });
      } catch (err) {
        if (wsTransmitted) throw err;
      }
    }

    const res = await this.callAppTool<{
      result?: StartConversationResult;
      snapshot?: DocumentSnapshot;
    }>('amark_app_conversation', {
      action: 'commit_native_new',
      handoffId: params.handoffId,
      conversationId: params.conversationId,
      ...(params.filePath ? { filePath: params.filePath } : {}),
      ...(params.selection ? { selection: params.selection } : {}),
    });
    if (res?.snapshot && res.snapshot.workspace) {
      this.deliverSnapshot(res.snapshot);
    }
    return res?.result ?? null;
  }

  private async abortNativeNewConversation(handoffId: string): Promise<void> {
    if (!handoffId || this.destroyed) return;
    if (this.wsReady && this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (
        this.sendWs({
          type: 'abort_native_new_conversation',
          sessionId: this.sessionId,
          handoffId,
        })
      ) {
        return;
      }
    }
    try {
      await this.callAppTool('amark_app_conversation', {
        action: 'abort_native_new',
        handoffId,
      });
    } catch {
      // ignore cleanup error
    }
  }

  async startConversation(params: {
    filePath?: string;
    prompt?: string;
    title?: string;
    model?: string;
    selection?: SelectionInfo | null;
    pendingDirective?: PendingHookDirective | null;
    isCrossWorkspace?: boolean;
  }): Promise<StartConversationResult | null> {
    if (this.destroyed) return null;
    await this.flushPendingSync();

    // Primary Sanctioned Path (macOS & Windows):
    // When running in a chat-owned pane (`hostCapabilities.message` present), same workspace/project,
    // and non-empty prompt, invoke Antigravity's native `ui/message` with
    // `_meta: { "com.google.antigravity/message": { "target": "new" } }`.
    // Requires zero LS HTTP port or CSRF env vars!
    const cleanPrompt = params.prompt?.trim() ?? '';
    const canHostMessage = Boolean(this.app.getHostCapabilities()?.message);
    if (canHostMessage && !params.isCrossWorkspace && cleanPrompt.length > 0) {
      const prepared = await this.prepareNativeNewConversation({
        filePath: params.filePath,
        prompt: cleanPrompt,
        selection: params.selection,
        pendingDirective: params.pendingDirective,
      });
      if (prepared?.ok && prepared.handoffId) {
        try {
          const msgRes = await this.app.request(
            {
              method: 'ui/message',
              params: {
                role: 'user',
                content: [{ type: 'text', text: cleanPrompt }],
                _meta: {
                  'com.google.antigravity/message': { target: 'new' },
                },
              },
            },
            z
              .object({
                isError: z.boolean().optional(),
                _meta: z.record(z.string(), z.unknown()).optional(),
              })
              .passthrough()
          );
          const agMeta = msgRes?._meta?.['com.google.antigravity/message'] as
            | { conversationId?: unknown }
            | undefined;
          const newCid =
            !msgRes?.isError && typeof agMeta?.conversationId === 'string'
              ? agMeta.conversationId.trim()
              : '';
          if (newCid) {
            const committed = await this.commitNativeNewConversation({
              handoffId: prepared.handoffId,
              conversationId: newCid,
              filePath: params.filePath,
              selection: params.selection,
            });
            if (committed) {
              return committed;
            }
          }
          await this.abortNativeNewConversation(prepared.handoffId);
          // If host accepted `ui/message` (`!isError`) without returning `conversationId` (older host
          // that routed to the owning chat), do NOT double-submit or create a duplicate handoff!
          if (!msgRes?.isError) {
            return null;
          }
        } catch {
          await this.abortNativeNewConversation(prepared.handoffId);
          // Fall through to ConversationBridge / fallback handoff if `filePath` is available
        }
      }
      if (!params.filePath) {
        return null;
      }
    }

    if (!params.filePath) {
      return null;
    }

    const idempotencyKey = `conv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

    if (this.wsReady && this.ws && this.ws.readyState === WebSocket.OPEN) {
      let wsTransmitted = false;
      try {
        return await new Promise<StartConversationResult>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pendingWsRpcResolvers.delete(idempotencyKey);
            reject(new Error('Conversation creation timed out'));
          }, 28_000);
          this.pendingWsRpcResolvers.set(idempotencyKey, {
            resolve: (val) => {
              clearTimeout(timer);
              resolve(val as StartConversationResult);
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          });
          if (
            this.sendWs({
              type: 'start_conversation',
              requestId: idempotencyKey,
              idempotencyKey,
              sessionId: this.sessionId,
              ...(params.filePath ? { filePath: params.filePath } : {}),
              ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
              ...(params.title ? { title: params.title } : {}),
              ...(params.model ? { model: params.model } : {}),
              ...(params.selection ? { selection: params.selection } : {}),
              ...(params.pendingDirective ? { pendingDirective: params.pendingDirective } : {}),
            })
          ) {
            wsTransmitted = true;
          } else {
            clearTimeout(timer);
            this.pendingWsRpcResolvers.delete(idempotencyKey);
            reject(new Error('WS send failed'));
          }
        });
      } catch (err) {
        // NEVER blindly retry a mutating `create` over RPC if WS already transmitted the request!
        if (wsTransmitted) {
          throw err;
        }
      }
    }

    const res = await this.callAppTool<{
      result?: StartConversationResult;
      snapshot?: DocumentSnapshot;
    }>('amark_app_conversation', {
      action: 'create',
      idempotencyKey,
      ...(params.filePath ? { filePath: params.filePath } : {}),
      ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
      ...(params.title ? { title: params.title } : {}),
      ...(params.model ? { model: params.model } : {}),
      ...(params.selection ? { selection: params.selection } : {}),
      ...(params.pendingDirective ? { pendingDirective: params.pendingDirective } : {}),
    });
    if (res?.snapshot && res.snapshot.workspace) {
      this.deliverSnapshot(res.snapshot);
    }
    return res?.result ?? null;
  }

  destroy(): void {
    if (this.pendingSyncArgs && !this.destroyed) {
      void this.flushPendingSync();
    }
    this.destroyed = true;
    if (this.syncDebounceTimer) clearTimeout(this.syncDebounceTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}
