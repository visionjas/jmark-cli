/**
 * [INPUT]: 依赖 react、transport.ts、plainTextCodec.ts、markdownCodec.ts 及 WysiwygCanvas/SourceCanvas/ImagePreviewCanvas
 * [OUTPUT]: 对外提供 AppRoot 主视图容器，编排 `.txt` 纯文本小说模式、`.md` 富文本模式、单图高清画布、视口同步与防打扰通知
 * [POS]: src/ui 的顶层应用控制器组件
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MessageSquarePlus, Pin, Sparkles, X } from 'lucide-react';
import { z } from 'zod';
import { applyDocumentTheme, applyHostFonts, type App } from '@modelcontextprotocol/ext-apps';
import { joinFrontmatter, splitFrontmatter } from '../shared/frontmatter.js';
import { optimizeCjkTypography } from '../shared/cjkTransform.js';
import { detectWindowsClient, isSameDisplayPath } from '../shared/displayPaths.js';
import { assessWysiwygCompatibility } from '../shared/markdownCodec.js';
import {
  isPlainTextDocumentPath,
  isStandaloneImageDocumentPath,
} from '../shared/plainTextCodec.js';
import {
  DEFAULT_AMARK_SETTINGS,
  type AmarkSettings,
  type BootConfig,
  type DocumentSnapshot,
  type EditorMode,
  type HostFileDescriptor,
  type LocaleId,
  type PendingHookDirective,
  type QuickAiActionKind,
  type RefinedDeliveryChoice,
  type RefinedStyleId,
  type SelectionInfo,
  type TranslateTargetLang,
  type TransportKind,
} from '../shared/protocol.js';
import {
  buildQuickAiChatMessage,
  formatMsg,
  getMessages,
  resolveActionLockedSuffix,
  resolveEffectiveLocale,
  stripLegacyAmarkEditTail,
  summarizeSelectionHeadTail,
} from '../shared/i18n/index.js';
import { buildRefinedTranslateVisibleMessage } from '../shared/translatePresets.js';
import { I18nProvider } from './i18n.js';
import {
  AdaptiveEditorTransport,
  type SnapshotDeliveryMeta,
  type SyncAckInfo,
} from './transport.js';
import type { BootstrapBridge, BootstrapBridgeState } from './bootstrapBridge.js';
import { TopToolbar } from './components/TopToolbar.js';
import { WorkspaceHome } from './components/WorkspaceHome.js';
import { SettingsPanel } from './components/SettingsPanel.js';
import { FrontmatterBar } from './components/FrontmatterBar.js';
import { ReviewBanner } from './components/ReviewBanner.js';
import { WysiwygCanvas, type TocJumpRequest } from './components/WysiwygCanvas.js';
import { SourceCanvas } from './components/SourceCanvas.js';
import { ImagePreviewCanvas } from './components/ImagePreviewCanvas.js';
import { TocOutlinePanel } from './components/TocOutlinePanel.js';
import { EditorStatusBar } from './components/EditorStatusBar.js';
import {
  computeDocumentStats,
  countTextUnits,
  extractMarkdownToc,
  findActiveTocIndexByLine,
  type DocumentStats,
  type TocHeadingItem,
} from '../shared/documentStatsAndToc.js';
import {
  TranslateConfirmModal,
  type PendingRefinedRequest,
} from './components/TranslateConfirmModal.js';
import {
  StartConversationModal,
  type StartConversationTarget,
} from './components/StartConversationModal.js';

function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

export interface PaneOpenTarget {
  workspaceDir?: string;
  filePath?: string;
}

export interface PaneLiveMeta {
  title: string;
  hasActiveDocument: boolean;
  docKind?: 'markdown' | 'plaintext' | 'image';
  dirty: boolean;
  workspaceRoot: string;
  filePath: string | null;
  transportKind: TransportKind;
  settingsOpen: boolean;
  hasUpdate: boolean;
  latestVersion: string | null;
  locale: LocaleId;
}

interface AppRootProps {
  mcpApp: App;
  bootConfig: BootConfig;
  bootstrapBridge?: BootstrapBridge;
  initialSnapshot?: DocumentSnapshot | null;
  initialHostFile?: HostFileDescriptor | null;
  isActivePane?: boolean;
  isShellManaged?: boolean;
  hasMultiplePanes?: boolean;
  paneSettingsOpen?: boolean;
  onPaneSettingsOpenChange?: (open: boolean) => void;
  onClosePane?: () => void;
  initialOpenTarget?: PaneOpenTarget;
  onPaneMetaChange?: (meta: PaneLiveMeta) => void;
  onRequestSplitPane?: (direction: 'horizontal' | 'vertical', target?: PaneOpenTarget) => void;
  onRequestNewTab?: (target?: PaneOpenTarget) => void;
}

export const AppRoot: React.FC<AppRootProps> = ({
  mcpApp,
  bootConfig,
  bootstrapBridge,
  initialSnapshot = null,
  initialHostFile = null,
  isActivePane = true,
  isShellManaged = false,
  hasMultiplePanes = false,
  paneSettingsOpen,
  onPaneSettingsOpenChange,
  onClosePane,
  initialOpenTarget,
  onPaneMetaChange,
  onRequestSplitPane,
  onRequestNewTab,
}) => {
  const resolveSafeModeForContent = (
    preferred: EditorMode,
    content: string,
    loc?: LocaleId,
    docPath?: string | null
  ): { effectiveMode: EditorMode; guardReason: string | null } => {
    if (preferred !== 'wysiwyg') {
      return { effectiveMode: 'source', guardReason: null };
    }
    if (isPlainTextDocumentPath(docPath) || isStandaloneImageDocumentPath(docPath)) {
      return { effectiveMode: 'wysiwyg', guardReason: null };
    }
    const check = assessWysiwygCompatibility(content, loc);
    if (!check.safe) {
      const msg = getMessages(loc);
      return {
        effectiveMode: 'source',
        guardReason: check.reason ?? msg.app.guardDefaultOpenReason,
      };
    }
    return { effectiveMode: 'wysiwyg', guardReason: null };
  };

  const initialModeEval = useMemo(
    () =>
      initialSnapshot?.hasActiveDocument
        ? resolveSafeModeForContent(
            initialSnapshot.settings?.defaultMode ?? 'wysiwyg',
            initialSnapshot.content,
            initialSnapshot.settings?.locale,
            initialSnapshot.filePath
          )
        : {
            effectiveMode: initialSnapshot?.settings?.defaultMode ?? ('wysiwyg' as EditorMode),
            guardReason: null,
          },
    [initialSnapshot]
  );

  const [snapshot, setSnapshot] = useState<DocumentSnapshot | null>(initialSnapshot);
  const [localContent, setLocalContent] = useState<string>(initialSnapshot?.content ?? '');
  const [mode, setMode] = useState<EditorMode>(initialModeEval.effectiveMode);
  const [roundtripGuardNotice, setRoundtripGuardNotice] = useState<string | null>(
    initialModeEval.guardReason
  );
  const [dismissedAiUndoId, setDismissedAiUndoId] = useState<string | null>(null);
  const [localSettingsOpen, setLocalSettingsOpen] = useState(false);
  const settingsOpen = isShellManaged ? Boolean(paneSettingsOpen) : localSettingsOpen;
  const isShellManagedRef = useRef(isShellManaged);
  isShellManagedRef.current = isShellManaged;
  const paneSettingsOpenRef = useRef(Boolean(paneSettingsOpen));
  paneSettingsOpenRef.current = Boolean(paneSettingsOpen);
  const onPaneSettingsOpenChangeRef = useRef(onPaneSettingsOpenChange);
  onPaneSettingsOpenChangeRef.current = onPaneSettingsOpenChange;
  const setSettingsOpen = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    if (isShellManagedRef.current) {
      const resolved =
        typeof next === 'function' ? next(paneSettingsOpenRef.current) : next;
      onPaneSettingsOpenChangeRef.current?.(resolved);
    } else {
      setLocalSettingsOpen(next);
    }
  }, []);

  // Stabilize bootConfig by primitive values so parent re-renders passing inline spreads
  // never tear down and restart the live WebSocket transport.
  const stableBootConfig = useMemo<BootConfig>(
    () => ({
      wsPort: bootConfig.wsPort,
      wsToken: bootConfig.wsToken,
      mediaToken: bootConfig.mediaToken,
      defaultSessionId: bootConfig.defaultSessionId,
      supportsSelectionOnlySync: bootConfig.supportsSelectionOnlySync,
      chuanbanThemeActive: bootConfig.chuanbanThemeActive,
      standaloneWindow: bootConfig.standaloneWindow,
    }),
    [
      bootConfig.wsPort,
      bootConfig.wsToken,
      bootConfig.mediaToken,
      bootConfig.defaultSessionId,
      bootConfig.supportsSelectionOnlySync,
      bootConfig.chuanbanThemeActive,
      bootConfig.standaloneWindow,
    ]
  );
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined'
      ? Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches)
      : false
  );
  const [transportKind, setTransportKind] = useState<TransportKind>('connecting');
  const [selection, setSelection] = useState<SelectionInfo | null>(null);
  const selectionRef = useRef<SelectionInfo | null>(null);
  selectionRef.current = selection;
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [lastHostFile, setLastHostFile] = useState<HostFileDescriptor | null>(initialHostFile);
  const [caps, setCaps] = useState<{ canMessage: boolean; canContext: boolean }>({
    canMessage: false,
    canContext: false,
  });
  const [hostChuanbanFont, setHostChuanbanFont] = useState<boolean>(false);
  const [cjkRollback, setCjkRollback] = useState<{
    docId: string;
    beforeContent: string;
    afterContent: string;
  } | null>(null);
  const [pendingRefinedModal, setPendingRefinedModal] = useState<
    (PendingRefinedRequest & {
      docId?: string;
      selection?: SelectionInfo;
      forceNewConversation?: boolean;
    }) | null
  >(null);
  const [startChatTarget, setStartChatTarget] = useState<StartConversationTarget | null>(null);
  const startChatTargetRef = useRef<StartConversationTarget | null>(null);
  startChatTargetRef.current = startChatTarget;
  const [startingChat, setStartingChat] = useState(false);
  const [activatedChatBanner, setActivatedChatBanner] = useState<string | null>(null);
  const [tocOpen, setTocOpen] = useState(false);
  const [tocPinned, setTocPinned] = useState(false);
  const [tocJumpRequest, setTocJumpRequest] = useState<TocJumpRequest | null>(null);
  const [wysiwygActiveHeadingIdx, setWysiwygActiveHeadingIdx] = useState<number>(-1);
  const [wysiwygViewportRange, setWysiwygViewportRange] = useState<{ from: number; to: number }>({
    from: 1,
    to: 25,
  });
  const [sourceViewportLine, setSourceViewportLine] = useState<number>(1);
  const [derivedDocMeta, setDerivedDocMeta] = useState<{
    docId: string;
    stats: DocumentStats;
    toc: TocHeadingItem[];
  }>(() => ({
    docId: initialSnapshot?.docId ?? '',
    stats: computeDocumentStats(initialSnapshot?.content ?? ''),
    toc: extractMarkdownToc(initialSnapshot?.content ?? ''),
  }));

  const tocPinnedRef = useRef<boolean>(tocPinned);
  tocPinnedRef.current = tocPinned;
  const tocJumpSeqRef = useRef<number>(0);
  const lastStatsDocIdRef = useRef<string>(initialSnapshot?.docId ?? '');
  const startingChatInFlightRef = useRef<boolean>(false);

  const transportRef = useRef<AdaptiveEditorTransport | null>(null);
  const snapshotRef = useRef<DocumentSnapshot | null>(snapshot);
  snapshotRef.current = snapshot;
  const localContentRef = useRef<string>(localContent);
  localContentRef.current = localContent;
  const cjkRollbackRef = useRef(cjkRollback);
  cjkRollbackRef.current = cjkRollback;
  const lastDocIdForModeRef = useRef<string>(initialSnapshot?.docId ?? '');
  const lastSyncedPinKeyRef = useRef<string>('');
  const pendingHostWriteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingHostWritePayloadRef = useRef<{ uri: string; text: string } | null>(null);
  const isMountingHostFileRef = useRef<boolean>(false);
  const lastHandledHostLaunchKeyRef = useRef<string>('');
  const lastHandledToolSnapSeqRef = useRef<number>(0);

  const flushHostResourceWrite = useCallback(async () => {
    if (pendingHostWriteTimerRef.current) {
      clearTimeout(pendingHostWriteTimerRef.current);
      pendingHostWriteTimerRef.current = null;
    }
    const payload = pendingHostWritePayloadRef.current;
    if (!payload) return;
    pendingHostWritePayloadRef.current = null;

    const ctx = mcpApp.getHostContext() as Record<string, unknown> | undefined;
    const resCaps = ctx?.['com.google.antigravity/resources'] as { write?: boolean } | undefined;
    if (resCaps && resCaps.write === false) {
      return;
    }

    try {
      await mcpApp.request(
        {
          method: 'com.google.antigravity/resources/write',
          params: { uri: payload.uri, text: payload.text },
        },
        z.object({}).passthrough()
      );
    } catch {
      // Host may not support resources/write on non-disk artifacts; ignore gracefully
    }
  }, [mcpApp]);

  const scheduleHostResourceWrite = useCallback(
    (uri: string | null | undefined, text: string) => {
      if (!uri || !uri.startsWith('antigravity-file://')) return;
      pendingHostWritePayloadRef.current = { uri, text };
      if (pendingHostWriteTimerRef.current) {
        clearTimeout(pendingHostWriteTimerRef.current);
      }
      pendingHostWriteTimerRef.current = setTimeout(() => {
        void flushHostResourceWrite();
      }, 450);
    },
    [flushHostResourceWrite]
  );

  const openHostFileDescriptor = useCallback(
    async (hf: HostFileDescriptor, targetSessionId?: string | null) => {
      isMountingHostFileRef.current = true;
      await flushHostResourceWrite();
      setLastHostFile(hf);
      setSettingsOpen(false);
      try {
        await transportRef.current?.waitUntilStarted();
        if (targetSessionId) {
          transportRef.current?.bindSession(targetSessionId, { suppressFetch: true });
        }
        const res = await mcpApp.readServerResource({ uri: hf.resourceUri });
        const item = res.contents?.[0] as { text?: string; blob?: string } | undefined;
        let decoded = '';
        if (typeof item?.text === 'string') {
          decoded = item.text;
        } else if (typeof item?.blob === 'string') {
          decoded = decodeBase64Utf8(item.blob);
        }
        await transportRef.current?.mountHostFile(
          hf.resourceUri,
          hf.name,
          decoded,
          targetSessionId ?? undefined
        );
        setErrorBanner(null);
      } catch (err) {
        const msg = getMessages(snapshotRef.current?.settings?.locale);
        setErrorBanner(
          formatMsg(msg.app.readHostFileError, {
            error: err instanceof Error ? err.message : String(err),
          })
        );
      } finally {
        isMountingHostFileRef.current = false;
      }
    },
    [flushHostResourceWrite, mcpApp]
  );

  const applyServerSnapshot = useCallback(
    (next: DocumentSnapshot, meta?: SnapshotDeliveryMeta) => {
      if (next.deferredContent) {
        void transportRef.current?.fetchStateViaRpc(next.filePath ?? undefined);
        return;
      }

      const prevSnap = snapshotRef.current;
      const hasUnmountedHostFile =
        isMountingHostFileRef.current || Boolean(bootstrapBridge?.getState().pendingHostFile);

      // Guard: never let a late empty workspace snapshot (`hasActiveDocument: false`) overwrite
      // an already-mounted active document while a host file launch is still pending/in-flight!
      if (!next.hasActiveDocument && hasUnmountedHostFile && prevSnap?.hasActiveDocument) {
        return;
      }

      const isSameDoc = Boolean(
        prevSnap && next.hasActiveDocument && prevSnap.docId === next.docId
      );
      const suppressContentOverwrite =
        isSameDoc &&
        (Boolean(meta?.isSelfEcho) ||
          Boolean(transportRef.current?.hasUnsentSyncFor(next.docId)));

      const rb = cjkRollbackRef.current;
      if (
        !suppressContentOverwrite &&
        rb &&
        (!next.hasActiveDocument || next.docId !== rb.docId || next.content !== rb.afterContent)
      ) {
        setCjkRollback(null);
      }

      if (next.hasActiveDocument && next.docId && next.docId !== lastDocIdForModeRef.current) {
        lastDocIdForModeRef.current = next.docId;
        const preferred = next.settings?.defaultMode ?? 'wysiwyg';
        const evalRes = resolveSafeModeForContent(
          preferred,
          next.content,
          next.settings?.locale,
          next.filePath
        );
        setMode(evalRes.effectiveMode);
        setRoundtripGuardNotice(evalRes.guardReason);
      } else if (!next.hasActiveDocument) {
        lastDocIdForModeRef.current = '';
        setRoundtripGuardNotice(null);
      }

      setSnapshot(next);
      if (!suppressContentOverwrite) {
        localContentRef.current = next.content;
        setLocalContent(next.content);
      }
      // Only clear error banners when an active document snapshot succeeds (never wipe readHostFileError on empty state!)
      if (next.hasActiveDocument) {
        setErrorBanner(null);
      }
    },
    [bootstrapBridge]
  );

  const handleSyncAck = useCallback((ack: SyncAckInfo) => {
    setSnapshot((prev) => {
      if (!prev || !prev.hasActiveDocument) return prev;
      if (ack.docId && prev.docId !== ack.docId) return prev;
      return {
        ...prev,
        revision: ack.revision,
        dirty: ack.dirty,
      };
    });
  }, []);

  const handleModeSwitch = useCallback((targetMode: EditorMode) => {
    const curPath = snapshotRef.current?.filePath;
    if (targetMode === 'wysiwyg' && !isPlainTextDocumentPath(curPath) && !isStandaloneImageDocumentPath(curPath)) {
      const curLocale = snapshotRef.current?.settings?.locale;
      const check = assessWysiwygCompatibility(localContentRef.current, curLocale);
      if (!check.safe) {
        const msg = getMessages(curLocale);
        setRoundtripGuardNotice(
          formatMsg(msg.app.guardKeepSourceNotice, {
            reason: check.reason ?? msg.app.guardDefaultOpenReason,
          })
        );
        setMode('source');
        return;
      }
    }
    setRoundtripGuardNotice(null);
    setMode(targetMode);
  }, []);

  // Fallback RPC polling (`P2-4`): when WebSocket is unavailable (`transportKind === 'rpc'`),
  // poll server state every 2.5s while visible so direct `amark_edit` changes still appear seamlessly!
  useEffect(() => {
    if (transportKind !== 'rpc') return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      const curDocId = snapshotRef.current?.docId ?? '';
      if (curDocId && transportRef.current?.hasUnsentSyncFor(curDocId)) return;
      void transportRef.current?.fetchStateViaRpc();
    }, 2500);
    return () => clearInterval(timer);
  }, [transportKind]);

  // Track OS prefers-color-scheme in real time for "system" auto-follow mode
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    setSystemDark(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const themeMode = snapshot?.settings?.themeMode ?? DEFAULT_AMARK_SETTINGS.themeMode;
  const effectiveTheme: 'light' | 'dark' =
    themeMode === 'dark' ? 'dark' : themeMode === 'light' ? 'light' : systemDark ? 'dark' : 'light';

  const isChuanbanThemeActive = Boolean(
    snapshot?.chuanbanThemeActive ?? bootConfig.chuanbanThemeActive ?? hostChuanbanFont
  ) || hostChuanbanFont;

  useEffect(() => {
    applyDocumentTheme(effectiveTheme);
    document.documentElement.dataset.theme = effectiveTheme;
    document.documentElement.classList.toggle('dark', effectiveTheme === 'dark');
  }, [effectiveTheme]);

  useEffect(() => {
    document.documentElement.dataset.clientOs = detectWindowsClient() ? 'win32' : 'darwin';
    document.documentElement.dataset.chuanbanTheme = isChuanbanThemeActive ? 'on' : 'off';
  }, [isChuanbanThemeActive]);

  useEffect(() => {
    const syncHostContext = () => {
      const hostCaps = mcpApp.getHostCapabilities();
      setCaps({
        canMessage: Boolean(hostCaps?.message),
        canContext: Boolean(hostCaps?.updateModelContext),
      });
      const hostCtx = mcpApp.getHostContext();
      if (hostCtx?.styles?.css?.fonts) {
        applyHostFonts(hostCtx.styles.css.fonts);
      }
      const hostFontSans = String(hostCtx?.styles?.variables?.['--font-sans'] ?? '');
      setHostChuanbanFont(/Sarasa|AgSarasaUI|Anthropic/i.test(hostFontSans));
    };

    syncHostContext();

    const onCtxChanged = () => syncHostContext();
    mcpApp.addEventListener('hostcontextchanged', onCtxChanged);

    const initialBridgeState = bootstrapBridge?.getState();
    const startSessionId =
      initialBridgeState?.latestSessionId ?? initialSnapshot?.sessionId ?? undefined;
    const hasBootHostFile = Boolean(initialBridgeState?.pendingHostFile || initialHostFile);

    const transport = new AdaptiveEditorTransport(mcpApp, stableBootConfig, startSessionId, {
      onSnapshot: applyServerSnapshot,
      onSyncAck: handleSyncAck,
      onTransportKind: setTransportKind,
      onError: setErrorBanner,
    });
    transportRef.current = transport;

    let deferredHostMountTimer: ReturnType<typeof setTimeout> | null = null;
    const clearDeferredTimer = () => {
      if (deferredHostMountTimer) {
        clearTimeout(deferredHostMountTimer);
        deferredHostMountTimer = null;
      }
    };

    const processBridgeState = (bState: BootstrapBridgeState) => {
      if (bState.latestSessionId) {
        transport.bindSession(bState.latestSessionId, {
          suppressFetch: Boolean(bState.pendingHostFile),
        });
      }

      if (bState.pendingHostFile) {
        const pending = bState.pendingHostFile;
        const effectiveSid = pending.sessionId ?? bState.latestSessionId;

        // If `toolinput` arrived first without `sessionId`, wait briefly (50ms) for `toolresult`
        // to supply the authoritative conversation `sessionId` before mounting!
        if (!effectiveSid) {
          clearDeferredTimer();
          deferredHostMountTimer = setTimeout(() => {
            deferredHostMountTimer = null;
            const latest = bootstrapBridge?.getState();
            if (!latest?.pendingHostFile || latest.pendingHostFile.seq !== pending.seq) return;
            const fallbackSid = latest.pendingHostFile.sessionId ?? latest.latestSessionId;
            const key = `${pending.seq}:${fallbackSid ?? ''}`;
            if (lastHandledHostLaunchKeyRef.current === key) return;
            lastHandledHostLaunchKeyRef.current = key;
            bootstrapBridge?.consumePendingHostFile(pending.seq);
            void openHostFileDescriptor(pending.file, fallbackSid);
          }, 50);
          return;
        }

        clearDeferredTimer();
        const key = `${pending.seq}:${effectiveSid}`;
        if (lastHandledHostLaunchKeyRef.current === key) {
          return;
        }
        lastHandledHostLaunchKeyRef.current = key;

        // Seed workspace/settings shell from `latestToolSnapshot` if we don't have one yet
        if (
          !snapshotRef.current &&
          bState.latestToolSnapshot &&
          bState.latestToolSnapshot.workspace &&
          !bState.latestToolSnapshot.deferredContent
        ) {
          applyServerSnapshot(bState.latestToolSnapshot);
          lastHandledToolSnapSeqRef.current = bState.toolSnapshotSeq;
        }

        bootstrapBridge?.consumePendingHostFile(pending.seq);
        void openHostFileDescriptor(pending.file, effectiveSid);
        return;
      }

      if (
        bState.latestToolSnapshot &&
        bState.toolSnapshotSeq > lastHandledToolSnapSeqRef.current
      ) {
        lastHandledToolSnapSeqRef.current = bState.toolSnapshotSeq;
        bootstrapBridge?.consumeToolSnapshot(bState.toolSnapshotSeq);
        const sc = bState.latestToolSnapshot;
        if (sc.deferredContent) {
          void transport.fetchStateViaRpc(sc.filePath ?? undefined);
        } else {
          applyServerSnapshot(sc);
        }
      }
    };

    const unsubBridge = bootstrapBridge ? bootstrapBridge.subscribe(processBridgeState) : null;

    void (async () => {
      await transport.start({ skipInitialFetch: hasBootHostFile });
      if (bootstrapBridge) {
        processBridgeState(bootstrapBridge.getState());
      } else if (initialHostFile) {
        await openHostFileDescriptor(initialHostFile, startSessionId);
      } else if (initialOpenTarget) {
        if (initialOpenTarget.workspaceDir) {
          await transport.switchProject(initialOpenTarget.workspaceDir);
        }
        if (initialOpenTarget.filePath) {
          await transport.openFile(initialOpenTarget.filePath);
        }
      }
    })();

    return () => {
      clearDeferredTimer();
      unsubBridge?.();
      void flushHostResourceWrite();
      mcpApp.removeEventListener('hostcontextchanged', onCtxChanged);
      transport.destroy();
      transportRef.current = null;
    };
  }, [
    mcpApp,
    stableBootConfig,
    bootstrapBridge,
    initialSnapshot?.sessionId,
    initialHostFile,
    applyServerSnapshot,
    handleSyncAck,
    openHostFileDescriptor,
    flushHostResourceWrite,
  ]);

  const handleFullContentUpdate = useCallback(
    (nextContent: string) => {
      setCjkRollback(null);
      if (snapshotRef.current?.lastAiEdit?.id) {
        setDismissedAiUndoId(snapshotRef.current.lastAiEdit.id);
      }
      localContentRef.current = nextContent;
      setLocalContent(nextContent);
      const cur = snapshotRef.current;
      if (!cur || !cur.hasActiveDocument || !cur.docId) return;
      // Only write via host resource API when opaque `antigravity-file://` has no local disk `filePath` (prevents dual-writer race)
      if (!cur.filePath) {
        scheduleHostResourceWrite(cur.hostResourceUri, nextContent);
      }
      transportRef.current?.scheduleSync({
        docId: cur.docId,
        content: nextContent,
        expectedRevision: cur.revision,
        isUserTyping: true,
        nativeContextActive: caps.canContext,
      });
    },
    [caps.canContext, scheduleHostResourceWrite]
  );

  const handleOptimizeCjk = useCallback(() => {
    const cur = snapshotRef.current;
    if (!cur || !cur.hasActiveDocument || !cur.docId) return;
    const before = localContentRef.current;
    const tplId = cur.settings?.cjkTemplateId ?? 'vmark-default';
    const after = optimizeCjkTypography(before, tplId);
    if (after !== before) {
      setCjkRollback({
        docId: cur.docId,
        beforeContent: before,
        afterContent: after,
      });
      localContentRef.current = after;
      setLocalContent(after);
      if (!cur.filePath) {
        scheduleHostResourceWrite(cur.hostResourceUri, after);
      }
      transportRef.current?.scheduleSync({
        docId: cur.docId,
        content: after,
        expectedRevision: cur.revision,
        nativeContextActive: caps.canContext,
      });
    }
  }, [caps.canContext, scheduleHostResourceWrite]);

  const handleRollbackCjk = useCallback(() => {
    const cur = snapshotRef.current;
    const rb = cjkRollbackRef.current;
    if (
      !cur ||
      !cur.hasActiveDocument ||
      !rb ||
      rb.docId !== cur.docId ||
      localContentRef.current !== rb.afterContent
    ) {
      setCjkRollback(null);
      return;
    }
    setCjkRollback(null);
    localContentRef.current = rb.beforeContent;
    setLocalContent(rb.beforeContent);
    if (!cur.filePath) {
      scheduleHostResourceWrite(cur.hostResourceUri, rb.beforeContent);
    }
    transportRef.current?.scheduleSync({
      docId: cur.docId,
      content: rb.beforeContent,
      expectedRevision: cur.revision,
      nativeContextActive: caps.canContext,
    });
  }, [caps.canContext, scheduleHostResourceWrite]);

  const onPaneMetaChangeRef = useRef(onPaneMetaChange);
  onPaneMetaChangeRef.current = onPaneMetaChange;

  useEffect(() => {
    if (!snapshot || !onPaneMetaChangeRef.current) return;
    onPaneMetaChangeRef.current({
      title: snapshot.hasActiveDocument
        ? snapshot.title
        : snapshot.workspace.workspaceName || '目录',
      hasActiveDocument: snapshot.hasActiveDocument,
      docKind: snapshot.docKind,
      dirty: snapshot.dirty,
      workspaceRoot: snapshot.workspace.workspaceRoot,
      filePath: snapshot.filePath,
      transportKind,
      settingsOpen,
      hasUpdate: Boolean(snapshot.updateStatus?.hasUpdate),
      latestVersion: snapshot.updateStatus?.latestVersion ?? null,
      locale: snapshot.settings?.locale ?? 'zh-CN',
    });
  }, [
    snapshot?.hasActiveDocument,
    snapshot?.title,
    snapshot?.docKind,
    snapshot?.dirty,
    snapshot?.workspace.workspaceRoot,
    snapshot?.workspace.workspaceName,
    snapshot?.filePath,
    transportKind,
    settingsOpen,
    snapshot?.updateStatus?.hasUpdate,
    snapshot?.updateStatus?.latestVersion,
    snapshot?.settings?.locale,
  ]);

  // Automatically switch active terminal focus to whichever split pane / tab is currently active!
  useEffect(() => {
    if (!bootConfig.standaloneWindow || !isActivePane) return;
    transportRef.current?.focusWindow();
    const onWinFocus = () => {
      transportRef.current?.focusWindow();
    };
    window.addEventListener('focus', onWinFocus);
    return () => {
      window.removeEventListener('focus', onWinFocus);
    };
  }, [bootConfig.standaloneWindow, isActivePane, snapshot?.docId]);

  // Keyboard shortcuts: Cmd/Ctrl+S immediate flush, Alt+Shift+F CJK排版优化 (scoped to active pane!)
  useEffect(() => {
    if (!isActivePane) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const cur = snapshotRef.current;
      if (!cur?.hasActiveDocument || !cur.docId) return;

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void flushHostResourceWrite();
        void transportRef.current?.save(cur.docId);
        return;
      }

      if (e.altKey && e.shiftKey && e.code === 'KeyF') {
        e.preventDefault();
        handleOptimizeCjk();
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.code === 'KeyO') {
        e.preventDefault();
        setTocOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleOptimizeCjk, isActivePane]);

  // Zero-typing-lag stats & TOC computation: immediate on doc switch, 180ms debounced during edits
  useEffect(() => {
    if (!snapshot?.hasActiveDocument) return;
    const curDocId = snapshot.docId;
    if (lastStatsDocIdRef.current !== curDocId) {
      lastStatsDocIdRef.current = curDocId;
      setDerivedDocMeta({
        docId: curDocId,
        stats: computeDocumentStats(localContent),
        toc: extractMarkdownToc(localContent),
      });
      setWysiwygActiveHeadingIdx(-1);
      setSourceViewportLine(1);
      setTocJumpRequest(null);
      if (!tocPinnedRef.current) {
        setTocOpen(false);
      }
      return;
    }

    const timer = window.setTimeout(() => {
      setDerivedDocMeta({
        docId: curDocId,
        stats: computeDocumentStats(localContent),
        toc: extractMarkdownToc(localContent),
      });
    }, 180);
    return () => window.clearTimeout(timer);
  }, [snapshot?.hasActiveDocument, snapshot?.docId, localContent]);

  const handleSelectTocHeading = useCallback((item: TocHeadingItem) => {
    const curDocId = snapshotRef.current?.docId ?? '';
    if (!curDocId) return;
    tocJumpSeqRef.current += 1;
    setTocJumpRequest({ seq: tocJumpSeqRef.current, docId: curDocId, item });
  }, []);

  const handleTocJumpHandled = useCallback(() => {
    setTocJumpRequest(null);
  }, []);

  const isPlainTxtDoc = isPlainTextDocumentPath(snapshot?.filePath);
  const isImageDoc =
    snapshot?.docKind === 'image' || isStandaloneImageDocumentPath(snapshot?.filePath);

  const fmSplit = useMemo(
    () =>
      isPlainTxtDoc
        ? { frontmatter: null, body: localContent, eol: '\n' as const, bom: '' }
        : splitFrontmatter(localContent),
    [isPlainTxtDoc, localContent]
  );

  const handleBodyChange = useCallback(
    (nextBody: string) => {
      const hadBlankAfterFm = fmSplit.frontmatter !== null && /^\r?\n/.test(fmSplit.body);
      const paddedBody = hadBlankAfterFm && nextBody.length > 0 ? `\n${nextBody}` : nextBody;
      const nextContent = joinFrontmatter(
        fmSplit.frontmatter,
        paddedBody,
        fmSplit.eol,
        fmSplit.bom
      );
      handleFullContentUpdate(nextContent);
    },
    [fmSplit, handleFullContentUpdate]
  );

  const handleFrontmatterChange = useCallback(
    (nextYaml: string) => {
      const nextContent = joinFrontmatter(nextYaml, fmSplit.body, fmSplit.eol, fmSplit.bom);
      handleFullContentUpdate(nextContent);
    },
    [fmSplit, handleFullContentUpdate]
  );

  // Sync ONLY explicitly pinned quotes to the left chat dialog pills via updateModelContext
  useEffect(() => {
    if (!caps.canContext) return;
    const pins = snapshot?.pinnedQuotes ?? [];
    const curLocale = snapshot?.settings?.locale ?? 'zh-CN';
    const pinKey = `${curLocale}|${pins.map((q) => q.id).join(',')}`;
    if (pinKey === lastSyncedPinKeyRef.current) return;
    lastSyncedPinKeyRef.current = pinKey;

    const msg = getMessages(curLocale);
    const blocks = pins.map((q) => ({
      type: 'text' as const,
      text: formatMsg(msg.app.pinnedContextBlock, {
        index: q.index,
        doc: q.filePath ?? q.docTitle,
        from: q.fromLine,
        to: q.toLine,
        rev: q.revision,
        text: q.text,
      }),
    }));
    void mcpApp.updateModelContext({ content: blocks }).catch(() => undefined);
  }, [snapshot?.pinnedQuotes, snapshot?.settings?.locale, caps.canContext, mcpApp]);

  const handleSelectionChange = useCallback(
    (sel: SelectionInfo) => {
      setSelection(sel);
      const cur = snapshotRef.current;
      if (cur && cur.hasActiveDocument && cur.docId) {
        // Selection-only sync: omit `content` whenever server advertises `supportsSelectionOnlySync`
        // (gracefully falls back to full payload if talking to a pre-reload in-memory server process)
        transportRef.current?.scheduleSync({
          docId: cur.docId,
          ...(bootConfig.supportsSelectionOnlySync ? {} : { content: localContentRef.current }),
          expectedRevision: cur.revision,
          selection: sel,
          nativeContextActive: caps.canContext,
        });
      }
    },
    [caps.canContext, bootConfig.supportsSelectionOnlySync]
  );

  const handlePinSelection = useCallback(
    (sel: SelectionInfo) => {
      if (sel.isEmpty || !sel.text.trim()) return;
      void transportRef.current?.addPin(sel, caps.canContext);
    },
    [caps.canContext]
  );

  const handleRemovePin = useCallback(
    (pinId: string) => {
      void transportRef.current?.removePin(pinId, caps.canContext);
    },
    [caps.canContext]
  );

  const handleClearPins = useCallback(() => {
    void transportRef.current?.clearPins(caps.canContext);
  }, [caps.canContext]);

  const handleUpdateSettings = useCallback((patch: Partial<AmarkSettings>) => {
    if (patch.defaultMode) {
      setMode(patch.defaultMode);
    }
    if (patch.locale) {
      setRoundtripGuardNotice((prev) => {
        if (!prev) return null;
        const check = assessWysiwygCompatibility(localContentRef.current, patch.locale);
        return check.safe ? null : (check.reason ?? getMessages(patch.locale).app.guardDefaultOpenReason);
      });
    }
    setSnapshot((prev) =>
      prev
        ? {
            ...prev,
            settings: { ...(prev.settings ?? DEFAULT_AMARK_SETTINGS), ...patch },
          }
        : prev
    );
    void transportRef.current?.updateSettings(patch);
  }, []);

  const handleOpenStartChatModal = useCallback(
    (filePath: string | null, fileName: string, attachedSelection?: SelectionInfo | null) => {
      const cur = snapshotRef.current;
      if (cur?.hasActiveDocument && filePath && cur.filePath === filePath && cur.diskConflict) {
        setErrorBanner(cur.diskConflict.message);
        return;
      }
      const cleanSel =
        attachedSelection && !attachedSelection.isEmpty && attachedSelection.text.trim()
          ? attachedSelection
          : null;
      setStartChatTarget({
        filePath,
        fileName,
        preview: cur?.filePath === filePath ? (cur?.activeDocWorkspace ?? null) : null,
        selection: cleanSel,
      });
      if (filePath) {
        void transportRef.current
          ?.previewConversationWorkspace(filePath)
          .then((preview) => {
            if (!preview) return;
            setStartChatTarget((prev) =>
              prev && prev.filePath === filePath ? { ...prev, preview } : prev
            );
          })
          .catch(() => undefined);
      }
    },
    []
  );

  const handleRequestNewChatAsk = useCallback(
    (sel: SelectionInfo) => {
      const cur = snapshotRef.current;
      if (cur?.diskConflict) {
        setErrorBanner(cur.diskConflict.message);
        return;
      }
      const curLocale = cur?.settings?.locale ?? 'zh-CN';
      const msgDict = getMessages(curLocale);
      handleOpenStartChatModal(
        cur?.filePath ?? null,
        cur?.title || msgDict.app.currentDocFallback,
        sel
      );
    },
    [handleOpenStartChatModal]
  );

  const notifyOuterConversationActivated = useCallback(
    (conversationId?: string, openAuxPane = true) => {
      if (!conversationId) return;
      const payload = {
        type: 'amark:activated-conversation',
        conversationId,
        openAuxPane,
      };
      try {
        window.parent?.postMessage(payload, '*');
      } catch {
        // ignore sandbox postMessage restriction
      }
      try {
        if (window.top && window.top !== window.parent) {
          window.top.postMessage(payload, '*');
        }
      } catch {
        // ignore sandbox postMessage restriction
      }
    },
    []
  );

  const notifyOuterCreateConversation = useCallback(
    (req: {
      requestId?: string;
      workspaceName?: string;
      prompt?: string;
      autoSubmit?: boolean;
      openAuxPane?: boolean;
    }) => {
      const payload = {
        type: 'amark:create-conversation',
        ...(req.requestId ? { requestId: req.requestId } : {}),
        ...(req.workspaceName ? { workspaceName: req.workspaceName } : {}),
        prompt: req.prompt ?? '',
        autoSubmit: req.autoSubmit !== false,
        openAuxPane: req.openAuxPane !== false,
      };
      try {
        window.parent?.postMessage(payload, '*');
      } catch {
        // ignore sandbox postMessage restriction
      }
      try {
        if (window.top && window.top !== window.parent) {
          window.top.postMessage(payload, '*');
        }
      } catch {
        // ignore sandbox postMessage restriction
      }
    },
    []
  );

  const handleSubmitStartChatModal = useCallback(
    (filePath: string | null, prompt: string, modalSelection?: SelectionInfo | null) => {
      if (startingChatInFlightRef.current) return;
      startingChatInFlightRef.current = true;
      setStartingChat(true);
      const modalIsCrossWorkspace = startChatTargetRef.current?.preview?.isCrossWorkspace;
      void (async () => {
        try {
          const cur = snapshotRef.current;
          const curLocale = cur?.settings?.locale ?? 'zh-CN';
          const effectiveSel =
            modalSelection && !modalSelection.isEmpty && modalSelection.text.trim()
              ? modalSelection
              : null;
          const trimmedPrompt = prompt.trim();
          const finalPrompt =
            effectiveSel && trimmedPrompt
              ? `${stripLegacyAmarkEditTail(trimmedPrompt)} ${resolveActionLockedSuffix(
                  'ask',
                  curLocale
                )}`.trim()
              : trimmedPrompt;
          const isCrossWs = Boolean(
            modalIsCrossWorkspace ??
              (cur?.activeDocWorkspace?.isCrossWorkspace && !cur?.isArtifactFile)
          );

          if (cur && cur.hasActiveDocument && cur.docId && effectiveSel) {
            transportRef.current?.scheduleSync({
              docId: cur.docId,
              content: localContentRef.current,
              expectedRevision: cur.revision,
              selection: effectiveSel,
              nativeContextActive: caps.canContext,
            });
            await transportRef.current?.flushPendingSync();
          }

          if (filePath || (caps.canMessage && finalPrompt.length > 0)) {
            const res = await transportRef.current?.startConversation({
              ...(filePath ? { filePath } : {}),
              prompt: finalPrompt,
              selection: effectiveSel,
              isCrossWorkspace: isCrossWs,
            });
            if (res) {
              setStartChatTarget(null);
              if (res.ok && res.conversationId) {
                notifyOuterConversationActivated(res.conversationId);
              } else if (res.ok && res.mode === 'theme_bridge') {
                notifyOuterCreateConversation({
                  requestId: res.themeCreateRequestId,
                  workspaceName: res.workspaceName,
                  prompt: finalPrompt,
                  autoSubmit: finalPrompt.length > 0,
                });
              }
              if (res.mode === 'fallback_handoff') {
                if (finalPrompt) {
                  try {
                    void navigator.clipboard?.writeText(finalPrompt);
                  } catch {
                    // clipboard optional
                  }
                }
                setActivatedChatBanner(
                  snapshotRef.current?.pendingGlobalHandoff ? null : res.message
                );
              } else if (res.message) {
                setActivatedChatBanner(res.message);
              }
              return;
            }
          }

          if (effectiveSel) {
            // Unmapped virtual buffer fallback (`antigravity-file://` outside workspace when host message unavailable)
            if (finalPrompt) {
              try {
                void navigator.clipboard?.writeText(finalPrompt);
              } catch {
                // clipboard optional
              }
            }
            await transportRef.current?.queueGlobalHandoff(
              finalPrompt || cur?.title || getMessages(curLocale).app.currentDocFallback,
              effectiveSel
            );
            setStartChatTarget(null);
          }
        } catch (err) {
          setErrorBanner(err instanceof Error ? err.message : String(err));
        } finally {
          startingChatInFlightRef.current = false;
          setStartingChat(false);
        }
      })();
    },
    [caps.canContext, caps.canMessage, notifyOuterConversationActivated, notifyOuterCreateConversation]
  );

  const handleQuickAiAction = useCallback(
    (
      actionKind: QuickAiActionKind,
      promptPrefix: string,
      sel: SelectionInfo,
      forceNewConversation?: boolean
    ) => {
      const cur = snapshotRef.current;
      if (cur?.diskConflict) {
        setErrorBanner(cur.diskConflict.message);
        return;
      }
      const curLocale = cur?.settings?.locale ?? 'zh-CN';
      const msgDict = getMessages(curLocale);
      const docLabel = cur?.filePath ?? cur?.title ?? msgDict.app.currentDocFallback;
      const quickTranslateDirective: PendingHookDirective | undefined =
        actionKind === 'quick_translate'
          ? {
              id: `dir_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
              kind: 'quick_translate',
              uiLocale: curLocale,
              targetLang: resolveEffectiveLocale(curLocale),
              createdAt: new Date().toISOString(),
            }
          : undefined;

      // Scheme B + Locked Button Tail (or invisible PreInvocation postscript for `quick_translate`):
      const msg = buildQuickAiChatMessage({
        actionKind,
        promptPrefix,
        doc: docLabel,
        fromLine: sel.fromLine,
        toLine: sel.toLine,
        revision: cur?.revision ?? 'rev-1',
        locale: curLocale,
      });

      const reverseActivate = Boolean(
        forceNewConversation ||
          !caps.canMessage ||
          (cur?.activeDocWorkspace?.isCrossWorkspace && !cur?.isArtifactFile)
      );

      if (!reverseActivate && caps.canMessage) {
        void (async () => {
          if (cur && cur.hasActiveDocument && cur.docId) {
            transportRef.current?.scheduleSync({
              docId: cur.docId,
              content: localContentRef.current,
              expectedRevision: cur.revision,
              selection: sel,
              nativeContextActive: caps.canContext,
              forceSelectionInject: true,
              ...(quickTranslateDirective ? { pendingDirective: quickTranslateDirective } : {}),
            });
            await transportRef.current?.flushPendingSync();
          }
          await mcpApp.sendMessage({ role: 'user', content: [{ type: 'text', text: msg }] });
        })().catch((err) => setErrorBanner(err instanceof Error ? err.message : String(err)));
        return;
      }

      const handoffPrompt =
        actionKind === 'quick_translate'
          ? msg
          : `${stripLegacyAmarkEditTail(promptPrefix)} ${resolveActionLockedSuffix(
              actionKind,
              curLocale
            )}`.trim();

      const isCrossWs = Boolean(cur?.activeDocWorkspace?.isCrossWorkspace && !cur?.isArtifactFile);

      // Reverse-activate a workspace-matched new conversation via native `ui/message(target="new")` or ConversationBridge
      if (cur?.filePath || caps.canMessage) {
        if (startingChatInFlightRef.current) return;
        startingChatInFlightRef.current = true;
        void (async () => {
          try {
            if (cur && cur.hasActiveDocument && cur.docId) {
              transportRef.current?.scheduleSync({
                docId: cur.docId,
                content: localContentRef.current,
                expectedRevision: cur.revision,
                selection: sel,
                nativeContextActive: caps.canContext,
              });
              await transportRef.current?.flushPendingSync();
            }
            const res = await transportRef.current?.startConversation({
              ...(cur?.filePath ? { filePath: cur.filePath } : {}),
              prompt: handoffPrompt,
              selection: sel,
              pendingDirective: quickTranslateDirective,
              isCrossWorkspace: isCrossWs,
            });
            if (res) {
              if (res.ok && res.conversationId) {
                notifyOuterConversationActivated(res.conversationId);
              } else if (res.ok && res.mode === 'theme_bridge') {
                notifyOuterCreateConversation({
                  requestId: res.themeCreateRequestId,
                  workspaceName: res.workspaceName,
                  prompt: handoffPrompt,
                  autoSubmit: handoffPrompt.length > 0,
                  openAuxPane: true,
                });
              }
              if (res.mode === 'fallback_handoff') {
                try {
                  void navigator.clipboard?.writeText(handoffPrompt);
                } catch {
                  // clipboard optional
                }
                setActivatedChatBanner(
                  snapshotRef.current?.pendingGlobalHandoff ? null : res.message
                );
              } else if (res.message) {
                setActivatedChatBanner(res.message);
              }
              return;
            }
            if (!cur?.filePath) {
              try {
                void navigator.clipboard?.writeText(handoffPrompt);
              } catch {
                // clipboard optional
              }
              await transportRef.current?.queueGlobalHandoff(
                handoffPrompt,
                sel,
                quickTranslateDirective
              );
            }
          } finally {
            startingChatInFlightRef.current = false;
          }
        })().catch((err) => setErrorBanner(err instanceof Error ? err.message : String(err)));
        return;
      }

      // Unmapped virtual buffer fallback:
      try {
        void navigator.clipboard?.writeText(handoffPrompt);
      } catch {
        // clipboard optional
      }
      void transportRef.current?.queueGlobalHandoff(handoffPrompt, sel, quickTranslateDirective);
    },
    [
      caps.canMessage,
      caps.canContext,
      mcpApp,
      notifyOuterConversationActivated,
      notifyOuterCreateConversation,
    ]
  );

  const handleRequestRefinedSelection = useCallback(
    (
      targetLang: TranslateTargetLang,
      styleId: RefinedStyleId,
      sel: SelectionInfo,
      forceNewConversation?: boolean
    ) => {
      const cur = snapshotRef.current;
      if (cur?.diskConflict || cur?.pendingProposal) {
        setErrorBanner(
          cur.diskConflict
            ? cur.diskConflict.message
            : getMessages(cur.settings?.locale).review.bannerTitle.replace(/\{[^}]+\}/g, '').trim()
        );
        return;
      }
      setPendingRefinedModal({
        scope: 'selection',
        targetLang,
        styleId,
        docId: cur?.docId,
        selection: sel,
        forceNewConversation,
      });
    },
    []
  );

  const handleRequestRefinedDocument = useCallback(
    (targetLang: TranslateTargetLang, styleId: RefinedStyleId) => {
      const cur = snapshotRef.current;
      if (cur?.diskConflict || cur?.pendingProposal) {
        setErrorBanner(
          cur.diskConflict
            ? cur.diskConflict.message
            : getMessages(cur.settings?.locale).review.bannerTitle.replace(/\{[^}]+\}/g, '').trim()
        );
        return;
      }
      setPendingRefinedModal({
        scope: 'document',
        targetLang,
        styleId,
        docId: cur?.docId,
      });
    },
    []
  );

  const handleConfirmRefinedTranslate = useCallback(
    (choice: RefinedDeliveryChoice) => {
      const req = pendingRefinedModal;
      setPendingRefinedModal(null);
      if (!req) return;

      const cur = snapshotRef.current;
      if (!cur || !cur.hasActiveDocument) return;
      if (req.docId && cur.docId !== req.docId) return;
      if (cur.diskConflict || cur.pendingProposal) return;

      const curLocale = cur.settings?.locale ?? 'zh-CN';
      const msgDict = getMessages(curLocale);
      const docLabel = cur.filePath ?? cur.title ?? msgDict.app.currentDocFallback;
      const sel = req.selection;
      const currentRev = cur.revision ?? 'rev-1';

      const directive: PendingHookDirective = {
        id: `dir_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        kind: req.scope === 'selection' ? 'refined_selection' : 'refined_document',
        targetSessionId: cur.sessionId,
        baseRevision: currentRev,
        uiLocale: curLocale,
        targetLang: req.targetLang,
        styleId: req.styleId,
        deliveryChoice: choice,
        ...(cur.settings?.translateGlossary?.trim()
          ? { customGlossary: cur.settings.translateGlossary.trim() }
          : {}),
        createdAt: new Date().toISOString(),
      };

      const msg = buildRefinedTranslateVisibleMessage({
        scope: req.scope,
        targetLang: req.targetLang,
        styleId: req.styleId,
        deliveryChoice: choice,
        doc: docLabel,
        fromLine: sel?.fromLine,
        toLine: sel?.toLine,
        revision: cur?.revision ?? 'rev-1',
        uiLocale: curLocale,
      });

      const reverseActivate = Boolean(
        req.forceNewConversation ||
          !caps.canMessage ||
          (cur.activeDocWorkspace?.isCrossWorkspace && !cur.isArtifactFile)
      );

      if (!reverseActivate && caps.canMessage) {
        void (async () => {
          if (cur && cur.hasActiveDocument && cur.docId) {
            transportRef.current?.scheduleSync({
              docId: cur.docId,
              content: localContentRef.current,
              expectedRevision: cur.revision,
              ...(req.scope === 'selection' && sel
                ? { selection: sel, forceSelectionInject: true }
                : {}),
              nativeContextActive: caps.canContext,
              pendingDirective: directive,
            });
            await transportRef.current?.flushPendingSync();
          }
          await mcpApp.sendMessage({ role: 'user', content: [{ type: 'text', text: msg }] });
        })().catch((err) => setErrorBanner(err instanceof Error ? err.message : String(err)));
        return;
      }

      const fallbackSel: SelectionInfo = sel ?? {
        text: '',
        isEmpty: true,
        fromLine: 1,
        toLine: Math.max(1, localContentRef.current.split('\n').length),
        mode,
      };

      const isCrossWs = Boolean(cur.activeDocWorkspace?.isCrossWorkspace && !cur.isArtifactFile);

      if (cur.filePath || caps.canMessage) {
        if (startingChatInFlightRef.current) return;
        startingChatInFlightRef.current = true;
        void (async () => {
          try {
            if (cur.hasActiveDocument && cur.docId) {
              transportRef.current?.scheduleSync({
                docId: cur.docId,
                content: localContentRef.current,
                expectedRevision: cur.revision,
                ...(req.scope === 'selection' && sel ? { selection: sel } : {}),
                nativeContextActive: caps.canContext,
              });
              await transportRef.current?.flushPendingSync();
            }
            const res = await transportRef.current?.startConversation({
              ...(cur.filePath ? { filePath: cur.filePath } : {}),
              prompt: msg,
              selection: fallbackSel,
              pendingDirective: directive,
              isCrossWorkspace: isCrossWs,
            });
            if (res) {
              if (res.ok && res.conversationId) {
                notifyOuterConversationActivated(res.conversationId);
              } else if (res.ok && res.mode === 'theme_bridge') {
                notifyOuterCreateConversation({
                  requestId: res.themeCreateRequestId,
                  workspaceName: res.workspaceName,
                  prompt: msg,
                  autoSubmit: msg.length > 0,
                  openAuxPane: true,
                });
              }
              if (res.mode === 'fallback_handoff') {
                try {
                  void navigator.clipboard?.writeText(msg);
                } catch {
                  // clipboard optional
                }
                setActivatedChatBanner(
                  snapshotRef.current?.pendingGlobalHandoff ? null : res.message
                );
              } else if (res.message) {
                setActivatedChatBanner(res.message);
              }
              return;
            }
            if (!cur.filePath) {
              try {
                void navigator.clipboard?.writeText(msg);
              } catch {
                // clipboard optional
              }
              await transportRef.current?.queueGlobalHandoff(msg, fallbackSel, directive);
            }
          } finally {
            startingChatInFlightRef.current = false;
          }
        })().catch((err) => setErrorBanner(err instanceof Error ? err.message : String(err)));
        return;
      }

      try {
        void navigator.clipboard?.writeText(msg);
      } catch {
        // clipboard optional
      }
      void transportRef.current?.queueGlobalHandoff(msg, fallbackSel, directive);
    },
    [
      pendingRefinedModal,
      caps.canMessage,
      caps.canContext,
      mcpApp,
      mode,
      notifyOuterConversationActivated,
      notifyOuterCreateConversation,
    ]
  );

  const handleBackToWorkspace = useCallback(() => {
    void flushHostResourceWrite();
    setSelection(null);
    setCjkRollback(null);
    void transportRef.current?.closeToWorkspace();
  }, [flushHostResourceWrite]);

  const handleToggleSettings = useCallback(() => {
    setSettingsOpen((v) => !v);
  }, [setSettingsOpen]);

  const handleToggleToc = useCallback(() => {
    setTocOpen((v) => !v);
  }, []);

  const handleToggleTocPin = useCallback(() => {
    setTocPinned((v) => !v);
  }, []);

  const handleCloseToc = useCallback(() => {
    setTocOpen(false);
  }, []);

  const handleOpenFileFromToolbar = useCallback((targetFilePath: string) => {
    void transportRef.current?.openFile(targetFilePath);
  }, []);

  const handleSaveCopyFromToolbar = useCallback((targetPath: string) => {
    const docId = snapshotRef.current?.docId;
    if (docId) {
      void transportRef.current?.saveCopy(docId, targetPath);
    }
  }, []);

  const handleStartChatFromToolbar = useCallback(() => {
    const cur = snapshotRef.current;
    if (!cur?.filePath) return;
    const sel = selectionRef.current;
    const liveSel = sel && !sel.isEmpty && sel.text.trim() ? sel : null;
    handleOpenStartChatModal(cur.filePath, cur.title, liveSel);
  }, [handleOpenStartChatModal]);

  const emptyArtifactsRef = useRef<NonNullable<DocumentSnapshot['sessionArtifacts']>>([]);

  const canRollbackCjk = Boolean(
    cjkRollback &&
      snapshot?.hasActiveDocument &&
      cjkRollback.docId === snapshot.docId &&
      localContent === cjkRollback.afterContent
  );

  const canUndoAiEdit = Boolean(
    snapshot?.hasActiveDocument &&
      snapshot.lastAiEdit &&
      snapshot.lastAiEdit.id !== dismissedAiUndoId &&
      snapshot.revision === snapshot.lastAiEdit.afterRevision &&
      !snapshot.pendingProposal
  );

  const pinnedQuotes = snapshot?.pinnedQuotes ?? [];
  const hasLiveSelection = Boolean(selection && !selection.isEmpty && selection.text.trim());

  const currentSyncedDocMeta = useMemo(() => {
    const activeDocId = snapshot?.hasActiveDocument ? snapshot.docId : '';
    if (!activeDocId) {
      return { stats: computeDocumentStats(''), toc: [] as TocHeadingItem[] };
    }
    if (derivedDocMeta.docId === activeDocId) {
      return { stats: derivedDocMeta.stats, toc: derivedDocMeta.toc };
    }
    // Zero-frame-flash fallback on the initial render of a newly opened document
    return {
      stats: computeDocumentStats(localContent),
      toc: extractMarkdownToc(localContent),
    };
  }, [snapshot?.hasActiveDocument, snapshot?.docId, derivedDocMeta, localContent]);

  const liveStats = useMemo<DocumentStats>(() => {
    if (!selection || selection.isEmpty || !selection.text.trim()) {
      return currentSyncedDocMeta.stats;
    }
    const cappedSel =
      selection.text.length > 200_000 ? selection.text.slice(0, 200_000) : selection.text;
    const selCounts = countTextUnits(cappedSel);
    return {
      ...currentSyncedDocMeta.stats,
      selectionUnits: selCounts.totalUnits,
      selectionNonWhitespaceChars: selCounts.nonWhitespaceChars,
    };
  }, [currentSyncedDocMeta.stats, selection]);

  const tocItems = currentSyncedDocMeta.toc;
  const activeTocIndex = useMemo(() => {
    if (tocItems.length === 0) return -1;
    if (mode === 'wysiwyg') {
      if (wysiwygActiveHeadingIdx >= 0 && wysiwygActiveHeadingIdx < tocItems.length) {
        return wysiwygActiveHeadingIdx;
      }
      if (selection && !selection.isEmpty && selection.fromLine > 1) {
        return findActiveTocIndexByLine(tocItems, selection.fromLine);
      }
      return -1;
    }
    return findActiveTocIndexByLine(tocItems, sourceViewportLine);
  }, [tocItems, mode, wysiwygActiveHeadingIdx, selection, sourceViewportLine]);

  const activeHeadingText = activeTocIndex >= 0 ? tocItems[activeTocIndex]?.text ?? null : null;

  // Real-time viewport scroll position sync to local JMark daemon so terminal Hook & CLI always know where the author is reading
  useEffect(() => {
    const cur = snapshotRef.current;
    if (!cur?.hasActiveDocument || !cur.docId) return;
    if (!bootConfig.supportsSelectionOnlySync) return;

    const fromLine = isImageDoc
      ? 1
      : mode === 'wysiwyg'
        ? wysiwygViewportRange.from
        : sourceViewportLine;
    const toLine = isImageDoc
      ? 1
      : mode === 'wysiwyg'
        ? wysiwygViewportRange.to
        : Math.min(Math.max(fromLine, localContentRef.current.split('\n').length), fromLine + 28);

    const timer = window.setTimeout(() => {
      transportRef.current?.scheduleSync({
        docId: cur.docId,
        expectedRevision: cur.revision,
        viewport: {
          fromLine,
          toLine,
          headingText: activeHeadingText,
          mode: isImageDoc ? 'image' : mode,
          updatedAt: new Date().toISOString(),
        },
        nativeContextActive: caps.canContext,
      });
    }, 180);

    return () => window.clearTimeout(timer);
  }, [
    snapshot?.hasActiveDocument,
    snapshot?.docId,
    isImageDoc,
    mode,
    wysiwygViewportRange.from,
    wysiwygViewportRange.to,
    sourceViewportLine,
    activeHeadingText,
    bootConfig.supportsSelectionOnlySync,
    caps.canContext,
  ]);

  const activeSettings: AmarkSettings = snapshot?.settings ?? DEFAULT_AMARK_SETTINGS;
  const m = getMessages(activeSettings.locale);

  const renderPinnedBar = () => {
    if (pinnedQuotes.length === 0) return null;
    return (
      <div className="vmark-pinned-strip">
        <div className="vmark-pinned-list">
          <span className="vmark-pinned-head" title={m.app.pinnedStripTitle}>
            <Pin size={11} />
            <span>{formatMsg(m.app.pinnedStripHead, { count: pinnedQuotes.length })}</span>
          </span>
          {pinnedQuotes.map((q) => {
            const snippet = q.text.replace(/\s+/g, ' ').slice(0, 14);
            return (
              <span
                key={q.id}
                className="vmark-pinned-chip"
                title={`${q.docTitle} (L${q.fromLine}-L${q.toLine})\n${q.text}`}
              >
                <span
                  className="vmark-pinned-chip-jump"
                  onClick={() => {
                    if (q.filePath && !isSameDisplayPath(q.filePath, snapshot?.filePath)) {
                      void transportRef.current?.openFile(q.filePath);
                    }
                  }}
                >
                  #{q.index} L{q.fromLine}-{q.toLine} “{snippet}
                  {q.text.length > 14 ? '…' : ''}”
                </span>
                <button
                  type="button"
                  className="vmark-pinned-chip-del"
                  onClick={() => handleRemovePin(q.id)}
                  title={m.app.removePinTitle}
                >
                  <X size={10} />
                </button>
              </span>
            );
          })}
        </div>
        <button
          type="button"
          className="vmark-btn"
          style={{ height: 20, fontSize: 11, flexShrink: 0 }}
          onClick={handleClearPins}
        >
          {m.app.clearPinsBtn}
        </button>
      </div>
    );
  };

  if (!snapshot) {
    return (
      <I18nProvider
        locale={activeSettings.locale}
        deAiPrompt={activeSettings.deAiPrompt}
        expandPrompt={activeSettings.expandPrompt}
        reformatPresetId={activeSettings.reformatPresetId}
      >
        <div className="vmark-shell">
          <div className="vmark-loading">{m.app.connectingWorkspace}</div>
        </div>
      </I18nProvider>
    );
  }

  if (settingsOpen) {
    return (
      <I18nProvider
        locale={activeSettings.locale}
        deAiPrompt={activeSettings.deAiPrompt}
        expandPrompt={activeSettings.expandPrompt}
        reformatPresetId={activeSettings.reformatPresetId}
      >
        <div className="vmark-shell" data-font-size={activeSettings.editorFontSize}>
          {errorBanner && <div className="vmark-alert-warn">⚠️ {errorBanner}</div>}
          <SettingsPanel
            settings={activeSettings}
            effectiveTheme={effectiveTheme}
            workspaceRoot={snapshot.workspace.workspaceRoot}
            transportKind={transportKind}
            updateStatus={snapshot.updateStatus ?? null}
            shellManaged={isShellManaged}
            onClose={() => setSettingsOpen(false)}
            onUpdateSettings={handleUpdateSettings}
            onPluginUpdate={(action) => void transportRef.current?.runPluginUpdate(action, true)}
          />
          {renderPinnedBar()}
        </div>
      </I18nProvider>
    );
  }

  if (!snapshot.hasActiveDocument) {
    return (
      <I18nProvider
        locale={activeSettings.locale}
        deAiPrompt={activeSettings.deAiPrompt}
        expandPrompt={activeSettings.expandPrompt}
        reformatPresetId={activeSettings.reformatPresetId}
      >
        <div className="vmark-shell" data-font-size={activeSettings.editorFontSize}>
          {errorBanner && <div className="vmark-alert-warn">⚠️ {errorBanner}</div>}
          {activatedChatBanner && (
            <div className="vmark-global-handoff-banner">
              <div style={{ minWidth: 0 }}>
                <span>✦ {activatedChatBanner}</span>
              </div>
              <button
                type="button"
                className="vmark-btn"
                style={{ height: 22, fontSize: 11, flexShrink: 0 }}
                onClick={() => setActivatedChatBanner(null)}
              >
                <X size={11} />
              </button>
            </div>
          )}
          {snapshot.pendingBackgroundNotice && (
          <div className="vmark-global-handoff-banner">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <Sparkles size={14} style={{ flexShrink: 0 }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                AI 新生成了{snapshot.pendingBackgroundNotice.kind === 'image' ? '图片' : '文档'}：
                <strong>《{snapshot.pendingBackgroundNotice.title}》</strong>（正在码字防打断，未自动抢焦点）
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                className="vmark-btn vmark-btn-primary"
                style={{ height: 22, fontSize: 11 }}
                onClick={() =>
                  void transportRef.current?.openFile(snapshot.pendingBackgroundNotice!.filePath)
                }
              >
                立即查看
              </button>
              <button
                type="button"
                className="vmark-btn"
                style={{ height: 22, fontSize: 11 }}
                onClick={() =>
                  void transportRef.current?.dismissBackgroundNotice(
                    snapshot.pendingBackgroundNotice!.id
                  )
                }
              >
                稍后
              </button>
            </div>
          </div>
        )}
        {snapshot.pendingGlobalHandoff && (
            <div className="vmark-global-handoff-banner">
              <div style={{ minWidth: 0 }}>
                <strong>{m.app.handoffTitle}</strong>
                <span>
                  {formatMsg(m.app.handoffBodyPrefix, {
                    prompt: snapshot.pendingGlobalHandoff.promptPrefix,
                    from: snapshot.pendingGlobalHandoff.fromLine,
                    to: snapshot.pendingGlobalHandoff.toLine,
                  })}
                  <strong>{m.app.handoffBodyNewChat}</strong>
                  {m.app.handoffBodySuffix}
                </span>
              </div>
              <button
                type="button"
                className="vmark-btn"
                style={{ height: 22, fontSize: 11, flexShrink: 0 }}
                onClick={() => void transportRef.current?.clearGlobalHandoff()}
              >
                {m.toolbar.cancelBtn}
              </button>
            </div>
          )}
          <WorkspaceHome
            workspace={snapshot.workspace}
            recentFiles={snapshot.recentFiles}
            externalRecentFiles={snapshot.externalRecentFiles ?? []}
            pinnedProjects={snapshot.pinnedProjects ?? []}
            recentWorkspaces={snapshot.recentWorkspaces ?? []}
            sessionArtifacts={snapshot.sessionArtifacts ?? []}
            lastHostFile={lastHostFile}
            transportKind={transportKind}
            settingsOpen={settingsOpen}
            hasUpdate={Boolean(snapshot.updateStatus?.hasUpdate)}
            latestVersion={snapshot.updateStatus?.latestVersion}
            shellManaged={isShellManaged}
            hasMultiplePanes={hasMultiplePanes}
            onClosePane={onClosePane}
            onToggleSettings={() => setSettingsOpen((v) => !v)}
            onBrowseDir={(dirPath) => void transportRef.current?.browseDir(dirPath)}
            onOpenFile={(filePath) => void transportRef.current?.openFile(filePath)}
            onReopenHostFile={(hf) => void openHostFileDescriptor(hf)}
            onCreateFile={(fileName, dirPath) =>
              void transportRef.current?.createFile(fileName, dirPath)
            }
            onRequestStartChat={handleOpenStartChatModal}
            onOpenInSplitPane={
              onRequestSplitPane
                ? (target) => onRequestSplitPane('horizontal', target)
                : undefined
            }
            onOpenInNewTab={
              onRequestNewTab ? (target) => onRequestNewTab(target) : undefined
            }
            onPickNativeDirectory={
              bootConfig.standaloneWindow
                ? () => transportRef.current?.pickNativePath('directory', true)
                : undefined
            }
            onPickNativeFile={
              bootConfig.standaloneWindow
                ? () => transportRef.current?.pickNativePath('file', false)
                : undefined
            }
            onSwitchProject={
              bootConfig.standaloneWindow
                ? (wsDir) => void transportRef.current?.switchProject(wsDir)
                : undefined
            }
            onPinProject={
              bootConfig.standaloneWindow
                ? (wsDir, name) => transportRef.current?.pinProject(wsDir, name)
                : undefined
            }
            onUnpinProject={
              bootConfig.standaloneWindow
                ? (wsDir) => transportRef.current?.unpinProject(wsDir)
                : undefined
            }
          />
          <StartConversationModal
            target={startChatTarget}
            submitting={startingChat}
            canHostMessage={caps.canMessage}
            canBridgeCreate={Boolean(snapshot.canCreateConversation)}
            canThemeBridgeCreate={Boolean(snapshot.themeBridgeCreateReady)}
            onSubmit={handleSubmitStartChatModal}
            onCancel={() => setStartChatTarget(null)}
          />
          {renderPinnedBar()}
        </div>
      </I18nProvider>
    );
  }

  return (
    <I18nProvider
      locale={activeSettings.locale}
      deAiPrompt={activeSettings.deAiPrompt}
      expandPrompt={activeSettings.expandPrompt}
      reformatPresetId={activeSettings.reformatPresetId}
    >
      <div className="vmark-shell" data-font-size={activeSettings.editorFontSize}>
        <TopToolbar
          title={snapshot.title}
          filePath={snapshot.filePath}
          isExternalPath={snapshot.isExternalPath}
          isArtifactFile={snapshot.isArtifactFile}
          sessionArtifacts={snapshot.sessionArtifacts ?? emptyArtifactsRef.current}
          revision={snapshot.revision}
          dirty={snapshot.dirty}
          saving={snapshot.saving}
          mode={mode}
          transportKind={transportKind}
          canRollbackCjk={canRollbackCjk}
          canRefinedTranslate={!snapshot.diskConflict && !snapshot.pendingProposal}
          settingsOpen={settingsOpen}
          hasUpdate={Boolean(snapshot.updateStatus?.hasUpdate)}
          latestVersion={snapshot.updateStatus?.latestVersion}
          shellManaged={isShellManaged}
          hasMultiplePanes={hasMultiplePanes}
          isImageDoc={isImageDoc}
          onClosePane={onClosePane}
          onToggleSettings={handleToggleSettings}
          onModeChange={handleModeSwitch}
          onOptimizeCjk={handleOptimizeCjk}
          onRollbackCjk={handleRollbackCjk}
          onRequestRefinedDocument={handleRequestRefinedDocument}
          onBackToWorkspace={handleBackToWorkspace}
          onOpenFile={handleOpenFileFromToolbar}
          onSaveCopy={handleSaveCopyFromToolbar}
          onRequestStartChat={snapshot.filePath ? handleStartChatFromToolbar : undefined}
          onToggleToc={handleToggleToc}
        />

        {(caps.canMessage || bootConfig.standaloneWindow) && renderPinnedBar()}

        {errorBanner && <div className="vmark-alert-warn">⚠️ {errorBanner}</div>}
        {activatedChatBanner && (
          <div className="vmark-global-handoff-banner">
            <div style={{ minWidth: 0 }}>
              <span>✦ {activatedChatBanner}</span>
            </div>
            <button
              type="button"
              className="vmark-btn"
              style={{ height: 22, fontSize: 11, flexShrink: 0 }}
              onClick={() => setActivatedChatBanner(null)}
            >
              <X size={11} />
            </button>
          </div>
        )}
        {roundtripGuardNotice && (
          <div className="vmark-guard-banner">
            <span>{formatMsg(m.app.guardBannerPrefix, { reason: roundtripGuardNotice })}</span>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              {mode === 'source' && (
                <button
                  type="button"
                  className="vmark-btn"
                  style={{ height: 20, fontSize: 10.5, padding: '0 6px' }}
                  onClick={() => {
                    setRoundtripGuardNotice(null);
                    setMode('wysiwyg');
                  }}
                >
                  {m.app.guardSwitchAnywayBtn}
                </button>
              )}
              <button
                type="button"
                className="vmark-btn"
                style={{ height: 20, fontSize: 10.5, padding: '0 6px' }}
                onClick={() => setRoundtripGuardNotice(null)}
              >
                {m.app.guardDismissBtn}
              </button>
            </div>
          </div>
        )}
        {canUndoAiEdit && snapshot.lastAiEdit && (
          <div className="vmark-ai-undo-strip">
            <span className="vmark-ai-undo-text">
              {formatMsg(m.review.aiAppliedNotice, { summary: snapshot.lastAiEdit.summary })}
            </span>
            <div className="vmark-ai-undo-actions">
              <button
                type="button"
                className="vmark-btn vmark-btn-primary"
                style={{ height: 22, fontSize: 11, padding: '0 8px' }}
                title={m.review.aiUndoTip}
                onClick={() =>
                  void transportRef.current?.reviewProposal(snapshot.docId, 'undo_ai')
                }
              >
                ↩ {m.review.aiUndoBtn}
              </button>
              <button
                type="button"
                className="vmark-btn"
                style={{ height: 22, width: 22, padding: 0, justifyContent: 'center' }}
                onClick={() =>
                  void transportRef.current?.reviewProposal(snapshot.docId, 'dismiss_ai_undo')
                }
                aria-label={m.toolbar.cancelBtn}
              >
                <X size={11} />
              </button>
            </div>
          </div>
        )}
        {snapshot.pendingBackgroundNotice && (
          <div className="vmark-global-handoff-banner">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <Sparkles size={14} style={{ flexShrink: 0 }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                AI 新生成了{snapshot.pendingBackgroundNotice.kind === 'image' ? '图片' : '文档'}：
                <strong>《{snapshot.pendingBackgroundNotice.title}》</strong>（正在码字防打断，未自动抢焦点）
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                className="vmark-btn vmark-btn-primary"
                style={{ height: 22, fontSize: 11 }}
                onClick={() =>
                  void transportRef.current?.openFile(snapshot.pendingBackgroundNotice!.filePath)
                }
              >
                立即查看
              </button>
              <button
                type="button"
                className="vmark-btn"
                style={{ height: 22, fontSize: 11 }}
                onClick={() =>
                  void transportRef.current?.dismissBackgroundNotice(
                    snapshot.pendingBackgroundNotice!.id
                  )
                }
              >
                稍后
              </button>
            </div>
          </div>
        )}
        {snapshot.pendingGlobalHandoff && (
          <div className="vmark-global-handoff-banner">
            <div style={{ minWidth: 0 }}>
              <strong>{m.app.handoffTitle}</strong>
              <span>
                {formatMsg(m.app.handoffBodyPrefix, {
                  prompt: snapshot.pendingGlobalHandoff.promptPrefix,
                  from: snapshot.pendingGlobalHandoff.fromLine,
                  to: snapshot.pendingGlobalHandoff.toLine,
                })}
                <strong>{m.app.handoffBodyNewChat}</strong>
                {m.app.handoffBodySuffix}
              </span>
            </div>
            <button
              type="button"
              className="vmark-btn"
              style={{ height: 22, fontSize: 11, flexShrink: 0 }}
              onClick={() => void transportRef.current?.clearGlobalHandoff()}
            >
              {m.toolbar.cancelBtn}
            </button>
          </div>
        )}
        {(snapshot.diskConflict || snapshot.externalModified) && (
          <div className="vmark-conflict-banner">
            <div className="vmark-conflict-text">
              <strong>{m.app.conflictTitle}</strong>
              <span>{snapshot.diskConflict?.message ?? m.app.conflictDefaultBody}</span>
            </div>
            <div className="vmark-conflict-actions">
              <button
                type="button"
                className="vmark-btn vmark-btn-primary"
                onClick={() =>
                  void transportRef.current?.resolveDiskConflict(snapshot.docId, 'keep_local')
                }
              >
                {m.app.conflictKeepLocalBtn}
              </button>
              <button
                type="button"
                className="vmark-btn"
                onClick={() =>
                  void transportRef.current?.resolveDiskConflict(snapshot.docId, 'load_disk')
                }
              >
                {m.app.conflictLoadDiskBtn}
              </button>
              <button
                type="button"
                className="vmark-btn"
                onClick={() =>
                  void transportRef.current?.saveCopy(
                    snapshot.docId,
                    `${snapshot.title.replace(/\.[^.]+$/, '')}${m.app.conflictBackupSuffix}`
                  )
                }
              >
                {m.app.conflictSaveCopyBtn}
              </button>
            </div>
          </div>
        )}

        {snapshot.pendingProposal && (
          <ReviewBanner
            currentContent={localContent}
            proposal={snapshot.pendingProposal}
            onAccept={() => void transportRef.current?.reviewProposal(snapshot.docId, 'accept')}
            onReject={() => void transportRef.current?.reviewProposal(snapshot.docId, 'reject')}
          />
        )}

        {mode === 'wysiwyg' && !isPlainTxtDoc && !isImageDoc && (
          <FrontmatterBar frontmatter={fmSplit.frontmatter} onChange={handleFrontmatterChange} />
        )}

        <div className="vmark-stage-frame">
          {hasLiveSelection && selection && (
            <div className="vmark-live-glow-wrap">
              <div className="vmark-live-glow-pill" title={m.app.liveSelectionTitle}>
                <span className="vmark-live-orb" />
                <span className="vmark-live-tag">
                  {caps.canMessage ? m.app.liveSelectionTag : m.app.liveSelectionStandaloneTag}
                </span>
                <span className="vmark-live-preview">
                  "{summarizeSelectionHeadTail(selection.text, 12)}"
                </span>
                <span className="vmark-live-meta">
                  {formatMsg(
                    caps.canMessage ? m.app.liveSelectionMeta : m.app.liveSelectionStandaloneMeta,
                    {
                      count: liveStats.selectionUnits || selection.text.trim().length,
                    }
                  )}
                </span>
                {(caps.canMessage || bootConfig.standaloneWindow) && (
                  <button
                    type="button"
                    className="vmark-live-pin-btn"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => handlePinSelection(selection)}
                    title={m.app.livePinTitle}
                  >
                    <Pin size={10} />
                    <span>{m.floatingAi.pinButton}</span>
                  </button>
                )}
                {!caps.canMessage && !bootConfig.standaloneWindow && (
                  <button
                    type="button"
                    className="vmark-live-pin-btn"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => handleRequestNewChatAsk(selection)}
                    title={m.startChat.askNewWindowTip}
                  >
                    <MessageSquarePlus size={10} />
                    <span>+ {m.startChat.askNewWindowBadge}</span>
                  </button>
                )}
              </div>
            </div>
          )}

          <div
            className="vmark-editor-stage"
            data-typo-template={activeSettings.cjkTemplateId ?? 'vmark-default'}
            data-doc-kind={isImageDoc ? 'image' : isPlainTxtDoc ? 'plaintext' : 'markdown'}
            lang={
              activeSettings.cjkTemplateId === 'ja-standard' ||
              activeSettings.cjkTemplateId === 'ja-novel'
                ? 'ja'
                : activeSettings.cjkTemplateId === 'english-prose'
                  ? 'en'
                  : undefined
            }
          >
            {isImageDoc && snapshot.filePath ? (
              <ImagePreviewCanvas
                key={`${snapshot.docId}_${snapshot.revision}`}
                docId={snapshot.docId}
                filePath={snapshot.filePath}
                title={snapshot.title}
                sessionId={snapshot.sessionId}
                wsPort={bootConfig.wsPort}
                mediaToken={bootConfig.mediaToken}
                wsToken={bootConfig.wsToken}
                revision={snapshot.revision}
                imageMeta={snapshot.imageMeta}
              />
            ) : mode === 'wysiwyg' ? (
              <WysiwygCanvas
                key={snapshot.docId}
                docId={snapshot.docId}
                filePath={snapshot.filePath}
                sessionId={snapshot.sessionId}
                wsPort={bootConfig.wsPort}
                mediaToken={bootConfig.mediaToken}
                wsToken={bootConfig.wsToken}
                fullMarkdown={localContent}
                bodyMarkdown={fmSplit.body}
                cjkVisualSpacing={activeSettings.cjkVisualSpacing}
                tocItems={tocItems}
                jumpRequest={tocJumpRequest}
                onJumpHandled={handleTocJumpHandled}
                onActiveHeadingIndexChange={setWysiwygActiveHeadingIdx}
                onViewportRangeChange={(from, to) => setWysiwygViewportRange({ from, to })}
                onReadMediaFallback={(params) =>
                  transportRef.current
                    ? transportRef.current.readMediaFallback(params)
                    : Promise.resolve({ ok: false, error: 'Transport not ready' })
                }
                onReadCanvasFallback={(params) =>
                  transportRef.current
                    ? transportRef.current.readCanvasFallback(params)
                    : Promise.resolve({ ok: false, error: 'Transport not ready' })
                }
                onReadVendorChunkFallback={(asset, chunkIndex) =>
                  transportRef.current
                    ? transportRef.current.readVendorChunkFallback(asset, chunkIndex)
                    : Promise.resolve({ ok: false, error: 'Transport not ready' })
                }
                onBodyChange={handleBodyChange}
                onSelectionChange={handleSelectionChange}
                canPinSelection={caps.canMessage || Boolean(bootConfig.standaloneWindow)}
                onPinSelection={handlePinSelection}
                onQuickAiAction={handleQuickAiAction}
                onRequestRefinedSelection={handleRequestRefinedSelection}
                onRequestNewChatAsk={handleRequestNewChatAsk}
              />
            ) : (
              <SourceCanvas
                docId={snapshot.docId}
                fullMarkdown={localContent}
                jumpRequest={tocJumpRequest}
                onJumpHandled={handleTocJumpHandled}
                onViewportLineChange={setSourceViewportLine}
                onFullChange={handleFullContentUpdate}
                onSelectionChange={handleSelectionChange}
                canPinSelection={caps.canMessage || Boolean(bootConfig.standaloneWindow)}
                onPinSelection={handlePinSelection}
                onQuickAiAction={handleQuickAiAction}
                onRequestRefinedSelection={handleRequestRefinedSelection}
                onRequestNewChatAsk={handleRequestNewChatAsk}
              />
            )}
          </div>
        </div>

        <TocOutlinePanel
          open={tocOpen}
          pinned={tocPinned}
          items={tocItems}
          activeIndex={activeTocIndex}
          onTogglePin={handleToggleTocPin}
          onClose={handleCloseToc}
          onSelectHeading={handleSelectTocHeading}
        />

        <TranslateConfirmModal
          request={pendingRefinedModal}
          onConfirm={handleConfirmRefinedTranslate}
          onCancel={() => setPendingRefinedModal(null)}
        />

        <StartConversationModal
          target={startChatTarget}
          submitting={startingChat}
          canHostMessage={caps.canMessage}
          canBridgeCreate={Boolean(snapshot.canCreateConversation)}
          canThemeBridgeCreate={Boolean(snapshot.themeBridgeCreateReady)}
          onSubmit={handleSubmitStartChatModal}
          onCancel={() => setStartChatTarget(null)}
        />

        <EditorStatusBar
          stats={liveStats}
          tocCount={tocItems.length}
          tocOpen={tocOpen}
          activeHeadingText={activeHeadingText}
          onToggleToc={handleToggleToc}
        />
      </div>
    </I18nProvider>
  );
};
