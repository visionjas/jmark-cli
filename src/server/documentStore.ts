/**
 * [INPUT]: 依赖 node:fs、fsPlatform.ts、threeWayMerge.ts、pluginUpdater.ts、cjkTransform.ts 与 protocol.ts
 * [OUTPUT]: 对外提供 DocumentStore，管理多文档版本、网文纯文本/Markdown/单图状态、三路合并、审阅提案、视口感知与防打扰智能打开
 * [POS]: src/server 的核心状态机与持久化中心
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  formatCjkPunctuation,
  formatCjkSpacing,
  optimizeCjkTypography,
} from '../shared/cjkTransform.js';
import {
  EDITABLE_EXT_RE,
  OPENABLE_DOC_OR_IMAGE_EXT_RE,
  OPENABLE_IMAGE_EXT_RE,
  applyEol,
  assertEditableDocumentPath,
  atomicWriteFileSyncCrossPlatform,
  detectDocumentKind,
  detectEol,
  getPortableFilenameError,
  inferImageMimeType,
  isInternalPluginOrHiddenDirPlatform,
  isSameFsPath,
  isWithinRootPlatform,
  normalizeCanonicalPath,
  pathComparisonKey,
} from './fsPlatform.js';
import { mergeThreeWay } from './threeWayMerge.js';
import { PluginUpdater } from './pluginUpdater.js';
import { ConversationBridge } from './conversationBridge.js';
import {
  DEFAULT_AMARK_SETTINGS,
  type AmarkSettings,
  type BackgroundOpenNotice,
  type DirectoryEntry,
  type DiskConflictInfo,
  type DocumentKind,
  type DocumentSnapshot,
  type GlobalChatHandoff,
  type ImageFileMeta,
  type LastAiEditInfo,
  type NativeNewConversationPrepared,
  type PendingHookDirective,
  type PinnedProject,
  type PinnedQuote,
  type PluginUpdateStatus,
  type ReviewFeedbackRecord,
  type ReviewProposal,
  type SelectionInfo,
  type StartConversationResult,
  type ViewportInfo,
  type WorkspaceProjectPreview,
  type WorkspaceState,
} from '../shared/protocol.js';

export const DEFAULT_SESSION_ID = 'default';

export interface DocumentStoreOptions {
  dataDir: string;
  workspaceDir?: string;
  initialFilePath?: string;
  autoSaveDelayMs?: number;
  pluginRootDir?: string | null;
  loopbackUpdateOrigin?: string;
  runningVersion?: string;
  themePatchDir?: string | null;
  standaloneFocusMirror?: boolean;
  env?: NodeJS.ProcessEnv;
}

interface InternalDoc {
  docId: string;
  docKind?: DocumentKind;
  imageMeta?: ImageFileMeta | null;
  filePath: string;
  hostResourceUri?: string | null;
  lastMountedHostHash?: string | null;
  title: string;
  content: string;
  eol?: '\r\n' | '\n';
  revisionNum: number;
  dirty: boolean;
  lastSavedHash: string;
  lastSavedContent?: string;
  lastSavedAt: string | null;
  externalModified: boolean;
  diskConflict?: DiskConflictInfo | null;
  diskConflictContent?: string | null;
  revHistory?: Array<{ rev: string; content: string }>;
  updatedAt: string;
  selection: SelectionInfo | null;
  pendingProposal: ReviewProposal | null;
  lastAiEdit?: LastAiEditInfo | null;
}

interface SessionView {
  sessionId: string;
  workspaceRoot: string;
  currentDir: string;
  activeDocId: string | null;
  liveSelection?: SelectionInfo | null;
  selectionUpdatedAt?: string | null;
  viewport?: ViewportInfo | null;
  lastUserTypingAtMs?: number;
  lastReviewFeedback?: ReviewFeedbackRecord | null;
  pendingBackgroundNotice?: BackgroundOpenNotice | null;
  pinnedQuotes: PinnedQuote[];
  externalGrantedFiles?: string[];
  nativeContextActive?: boolean;
  pendingDirective?: PendingHookDirective | null;
}

interface PersistedState {
  lastSessionId?: string;
  lastFocusedWindowSessionId?: string;
  recentFiles: string[];
  pinnedProjects?: PinnedProject[];
  recentWorkspaces?: string[];
  sessions?: Record<string, SessionView>;
  settings?: AmarkSettings;
}

interface HookSessionRecord {
  conversationId?: string;
  workspaceRoot?: string;
  workspacePaths?: string[];
  cwd?: string;
  artifactDirectoryPath?: string;
  updatedAt?: string;
}

export interface AgentEditInput {
  sessionId?: string;
  action:
    | 'write'
    | 'replace_selection'
    | 'replace_match'
    | 'cjk_format'
    | 'cjk_spacing'
    | 'cjk_punctuation';
  filePath?: string;
  expectedRevision?: string;
  content?: string;
  search?: string;
  replace?: string;
  delivery?: 'propose' | 'apply';
  summary?: string;
}

export type AgentEditResult =
  | { ok: true; snapshot: DocumentSnapshot; mode: 'proposed' | 'applied' }
  | {
      ok: false;
      code:
        | 'STALE_REVISION'
        | 'NO_ACTIVE_DOCUMENT'
        | 'EMPTY_SELECTION'
        | 'MATCH_NOT_FOUND'
        | 'OUTSIDE_WORKSPACE'
        | 'INVALID_ARGS'
        | 'FILE_ERROR';
      message: string;
      current_revision: string;
      dirty: boolean;
    };

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  'release',
  'plugin_data',
  'antigravity',
  'antigravity-cli',
  'antigravity-ide',
  '.system_generated',
  'browser_sandbox',
]);

/**
 * Well-known workspace dot-directories storing human-authored Markdown skills, rules, workflows, and templates.
 * Dot-files (`.env`, `.gitignore`, etc.) and `.git` remain strictly excluded.
 */
const ALLOWED_DOT_DOC_DIRS = new Set([
  '.agents',
  '.claude',
  '.gemini',
  '.codex',
  '.cursor',
  '.windsurf',
  '.github',
]);

function isAllowedTraversableDirName(name: string): boolean {
  if (IGNORED_DIRS.has(name)) return false;
  if (!name.startsWith('.')) return true;
  return ALLOWED_DOT_DOC_DIRS.has(name.toLowerCase());
}

function resolveDirentKind(
  fullPath: string,
  ent: fs.Dirent
): 'directory' | 'file' | 'other' {
  if (ent.isDirectory()) return 'directory';
  if (ent.isFile()) return 'file';
  if (ent.isSymbolicLink()) {
    try {
      const st = fs.statSync(fullPath);
      if (st.isDirectory()) return 'directory';
      if (st.isFile()) return 'file';
    } catch {
      return 'other';
    }
  }
  return 'other';
}

const HANDOFF_TTL_MS = 20 * 60 * 1000;
const DIR_CACHE_TTL_MS = 1500;
const STALE_IPC_FILE_AGE_MS = 24 * 60 * 60 * 1000;

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function docIdForPath(filePath: string): string {
  return 'doc_' + sha256(pathComparisonKey(filePath)).slice(0, 16);
}

function atomicWriteFileSync(target: string, data: string): void {
  atomicWriteFileSyncCrossPlatform(target, data);
}

function countOccurrencesAndOffsets(haystack: string, needle: string): number[] {
  const offsets: number[] = [];
  if (!needle) return offsets;
  let pos = 0;
  while (pos <= haystack.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    offsets.push(idx);
    pos = idx + Math.max(1, needle.length);
  }
  return offsets;
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function isInternalPluginOrHiddenDir(dirPath: string): boolean {
  return isInternalPluginOrHiddenDirPlatform(dirPath);
}

/**
 * True iff `candidate` is `rootDir` itself or a strict descendant inside `rootDir`.
 */
export function isWithinRoot(candidate: string, rootDir: string): boolean {
  return isWithinRootPlatform(candidate, rootDir);
}

export type StoreSubscriber = (
  sessionId: string,
  snapshot: DocumentSnapshot,
  originClientId?: string
) => void;

export class DocumentStore {
  private readonly dataDir: string;
  private readonly draftsDir: string;
  private readonly sessionsDir: string;
  private readonly focusDir: string;
  private readonly statePath: string;
  private readonly explicitWorkspaceDir?: string;
  private readonly autoSaveDelayMs: number;

  private readonly docs = new Map<string, InternalDoc>();
  private readonly sessions = new Map<string, SessionView>();
  private readonly autoSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly persistDocTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly fileWatchers = new Map<string, fs.FSWatcher>();
  private readonly dirCache = new Map<string, { expiresAt: number; entries: DirectoryEntry[] }>();
  private readonly listeners = new Set<StoreSubscriber>();
  private readonly aiUndoBuffers = new Map<
    string,
    { beforeContent: string; afterContent: string; stepCount: number }
  >();

  private persistMetaTimer: ReturnType<typeof setTimeout> | null = null;
  private hostRoots: string[] = [];
  private lastSessionId: string = DEFAULT_SESSION_ID;
  private lastFocusedWindowSessionId: string = DEFAULT_SESSION_ID;
  private recentFiles: string[] = [];
  private pinnedProjects: PinnedProject[] = [];
  private recentWorkspaces: string[] = [];
  private settings: AmarkSettings = { ...DEFAULT_AMARK_SETTINGS };
  private pendingGlobalHandoff: GlobalChatHandoff | null = null;
  private readonly recentConvRequests = new Map<
    string,
    {
      expiresAt: number;
      promise: Promise<{ result: StartConversationResult; snapshot: DocumentSnapshot }>;
    }
  >();
  private sessionsWatcher?: fs.FSWatcher;
  private readonly updater: PluginUpdater;
  private readonly conversationBridge: ConversationBridge;
  private readonly explicitThemePatchDir: string | null | undefined;
  private readonly standaloneFocusMirror: boolean;
  private cachedChuanbanThemeProbe: { checkedAt: number; active: boolean } | null = null;

  constructor(options: DocumentStoreOptions) {
    this.dataDir = normalizeCanonicalPath(options.dataDir);
    this.explicitThemePatchDir = options.themePatchDir;
    this.standaloneFocusMirror = Boolean(options.standaloneFocusMirror);
    this.draftsDir = path.join(this.dataDir, 'drafts');
    this.sessionsDir = path.join(this.dataDir, 'sessions');
    this.focusDir = path.join(this.dataDir, 'focus');
    this.statePath = path.join(this.dataDir, 'state.json');
    this.explicitWorkspaceDir =
      options.workspaceDir && !isInternalPluginOrHiddenDir(options.workspaceDir)
        ? normalizeCanonicalPath(options.workspaceDir)
        : undefined;
    this.autoSaveDelayMs = options.autoSaveDelayMs ?? 450;

    fs.mkdirSync(this.draftsDir, { recursive: true });
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    fs.mkdirSync(this.focusDir, { recursive: true });

    this.conversationBridge = new ConversationBridge({
      dataDir: this.dataDir,
      sessionsDir: this.sessionsDir,
      env: options.env,
    });

    this.updater = new PluginUpdater({
      dataDir: this.dataDir,
      pluginRootDir: options.pluginRootDir,
      loopbackOrigin: options.loopbackUpdateOrigin,
      runningVersion: options.runningVersion,
      getLocale: () => this.settings.locale ?? 'zh-CN',
      beforeMutateGate: () => this.getUpdateSafetyBlockReason(),
      onStateChange: () => {
        for (const sid of this.sessions.keys()) {
          this.emitSessionChange(sid);
        }
      },
    });

    this.pruneStaleIpcFiles();
    this.restoreFromDisk(options.initialFilePath);
    this.startWatchingHookSessions();
  }

  subscribe(fn: StoreSubscriber): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  getLastSessionId(): string {
    return this.lastSessionId;
  }

  /**
   * Resolve session ID cleanly:
   * - Explicit `sessionId` (conversation UUID) updates `lastSessionId` when non-default.
   * - Omitted `sessionId` (e.g. `global` view outside a conversation) maps to `DEFAULT_SESSION_ID`
   *   so `global` never hijacks an unrelated chat session!
   */
  markSessionActive(sessionId?: string, opts?: { fallbackToLast?: boolean }): string {
    const trimmed = sessionId?.trim();
    const resolvedId = trimmed
      ? trimmed
      : opts?.fallbackToLast
        ? this.lastSessionId || DEFAULT_SESSION_ID
        : DEFAULT_SESSION_ID;
    if (resolvedId !== DEFAULT_SESSION_ID) {
      this.lastSessionId = resolvedId;
    }
    this.ensureSession(resolvedId);
    if (resolvedId !== DEFAULT_SESSION_ID) {
      this.hydratePendingSessionMount(resolvedId);
    }
    return resolvedId;
  }

  private applyPreloadPayloadToSession(
    sid: string,
    preload: {
      filePath?: string;
      workspaceRoot?: string;
      forceReplace?: boolean;
      selection?: SelectionInfo | null;
    }
  ): void {
    if (preload.workspaceRoot) {
      this.bindSessionWorkspace(sid, preload.workspaceRoot);
    }
    if (preload.filePath && fs.existsSync(preload.filePath)) {
      const sess = this.ensureSession(sid);
      if (!sess.activeDocId || preload.forceReplace) {
        this.flushAllDirtyToDisk();
        this.openFile(preload.filePath, { sessionId: sid, allowOutsideWorkspace: true });
      }
      if (preload.selection && !preload.selection.isEmpty && preload.selection.text?.trim()) {
        const refreshedSess = this.ensureSession(sid);
        refreshedSess.liveSelection = preload.selection;
        refreshedSess.selectionUpdatedAt = new Date().toISOString();
        const doc = refreshedSess.activeDocId
          ? (this.docs.get(refreshedSess.activeDocId) ?? null)
          : null;
        this.writeSessionFocusFile(refreshedSess, doc);
        this.emitSessionChange(sid);
      }
    }
  }

  /**
   * Synchronously hydrate a newly opened conversation's right-side `aux_pane` even when the UI
   * opens `amark_open({})` a few milliseconds before `fs.watch` or `PreInvocation` fires.
   * Never deletes `_global_handoff.json` so Turn-1 `PreInvocation` still injects prompt context!
   */
  private hydratePendingSessionMount(sid: string): void {
    if (!sid || sid === DEFAULT_SESSION_ID) return;
    const preloadPath = path.join(this.sessionsDir, `${sid}.preload.json`);
    try {
      if (fs.existsSync(preloadPath)) {
        const raw = fs.readFileSync(preloadPath, 'utf8');
        try {
          fs.unlinkSync(preloadPath);
        } catch {
          // ignore
        }
        const preload = JSON.parse(raw) as {
          filePath?: string;
          workspaceRoot?: string;
          forceReplace?: boolean;
          selection?: SelectionInfo | null;
        };
        this.applyPreloadPayloadToSession(sid, preload);
        return;
      }
    } catch {
      // ignore
    }

    const sess = this.ensureSession(sid);
    if (sess.activeDocId) return;

    const pending = this.getActiveGlobalHandoff();
    if (!pending || !pending.preferNewSession || !pending.filePath) return;
    if (pending.originSessionId && sid === pending.originSessionId) return;
    if (Array.isArray(pending.excludedSessionIds) && pending.excludedSessionIds.includes(sid)) {
      return;
    }
    if (!fs.existsSync(pending.filePath)) return;

    const hookWs = this.readHookWorkspaceForSession(sid);
    if (pending.workspaceRoot && hookWs && !isSameFsPath(pending.workspaceRoot, hookWs)) {
      return;
    }

    try {
      const sessionMetaPath = path.join(this.sessionsDir, `${sid}.json`);
      if (fs.existsSync(sessionMetaPath)) {
        const meta = JSON.parse(fs.readFileSync(sessionMetaPath, 'utf8')) as {
          hasPriorTurn?: boolean;
          firstSeenAt?: string;
        };
        const handoffCreatedMs = pending.createdAt ? Date.parse(pending.createdAt) : NaN;
        const firstSeenMs = meta.firstSeenAt ? Date.parse(meta.firstSeenAt) : NaN;
        if (
          meta.hasPriorTurn &&
          Number.isFinite(handoffCreatedMs) &&
          Number.isFinite(firstSeenMs) &&
          firstSeenMs < handoffCreatedMs - 1500
        ) {
          return;
        }
      }
    } catch {
      // ignore
    }

    const sel: SelectionInfo | null = pending.selectedText?.trim()
      ? {
          text: pending.selectedText,
          isEmpty: false,
          fromLine: pending.fromLine,
          toLine: pending.toLine,
          mode: 'wysiwyg',
        }
      : null;

    this.applyPreloadPayloadToSession(sid, {
      filePath: pending.filePath,
      workspaceRoot: pending.workspaceRoot || undefined,
      selection: sel,
    });
  }

  private emitSessionChange(sessionId: string, originClientId?: string): void {
    const snap = this.getSnapshot(sessionId);
    for (const fn of this.listeners) {
      try {
        fn(sessionId, snap, originClientId);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  private emitDocChange(docId: string, originClientId?: string): void {
    const notified = new Set<string>();
    for (const [sid, s] of this.sessions.entries()) {
      if (s.activeDocId === docId) {
        notified.add(sid);
        this.emitSessionChange(sid, originClientId);
      }
    }
    if (notified.size === 0) {
      this.emitSessionChange(this.lastSessionId, originClientId);
    }
  }

  private pruneStaleIpcFiles(): void {
    const now = Date.now();
    for (const dir of [this.sessionsDir, this.focusDir]) {
      try {
        for (const name of fs.readdirSync(dir)) {
          if (name.startsWith('_')) continue;
          if (
            name.endsWith('.preload.json') ||
            name.endsWith('.turn1_handoff.json') ||
            name.endsWith('.consumed.json') ||
            name.endsWith('.injected.json') ||
            name.startsWith('handoff_') ||
            name.startsWith('directive_') ||
            name.endsWith('.tmp') ||
            name.includes('.claim.')
          ) {
            const full = path.join(dir, name);
            try {
              const st = fs.statSync(full);
              if (now - st.mtimeMs > STALE_IPC_FILE_AGE_MS) {
                fs.unlinkSync(full);
              }
            } catch {
              // ignore
            }
          }
        }
      } catch {
        // ignore
      }
    }
  }

  private startWatchingHookSessions(): void {
    try {
      this.sessionsWatcher = fs.watch(this.sessionsDir, (_event, filename) => {
        if (!filename || !filename.endsWith('.json') || filename.endsWith('.tmp')) return;
        if (filename === '_handoff_consumed.json') {
          try {
            const consumed = JSON.parse(
              fs.readFileSync(path.join(this.sessionsDir, filename), 'utf8')
            ) as { id?: string };
            if (
              this.pendingGlobalHandoff &&
              (!consumed.id || consumed.id === this.pendingGlobalHandoff.id)
            ) {
              this.pendingGlobalHandoff = null;
              this.emitSessionChange(DEFAULT_SESSION_ID);
            }
          } catch {
            this.pendingGlobalHandoff = null;
            this.emitSessionChange(DEFAULT_SESSION_ID);
          }
          return;
        }
        if (filename.endsWith('.preload.json')) {
          const sid = filename.slice(0, -'.preload.json'.length);
          try {
            const preloadPath = path.join(this.sessionsDir, filename);
            const preload = JSON.parse(fs.readFileSync(preloadPath, 'utf8')) as {
              filePath?: string;
              workspaceRoot?: string;
              forceReplace?: boolean;
              selection?: SelectionInfo | null;
            };
            try {
              fs.unlinkSync(preloadPath);
            } catch {
              // ignore
            }
            this.applyPreloadPayloadToSession(sid, preload);
          } catch {
            // ignore
          }
          return;
        }
        if (filename.endsWith('.consumed.json')) {
          const sid = filename.slice(0, -'.consumed.json'.length);
          const sess = this.sessions.get(sid);
          if (sess && sess.pinnedQuotes.length > 0) {
            try {
              const consumedPath = path.join(this.sessionsDir, filename);
              const rec = JSON.parse(fs.readFileSync(consumedPath, 'utf8')) as {
                consumedPinIds?: string[];
              };
              if (Array.isArray(rec.consumedPinIds) && rec.consumedPinIds.length > 0) {
                const consumedSet = new Set(rec.consumedPinIds);
                sess.pinnedQuotes = sess.pinnedQuotes
                  .filter((q) => !consumedSet.has(q.id))
                  .map((q, idx) => ({ ...q, index: idx + 1 }));
              } else {
                sess.pinnedQuotes = [];
              }
            } catch {
              sess.pinnedQuotes = [];
            }
            const activeDoc = sess.activeDocId ? (this.docs.get(sess.activeDocId) ?? null) : null;
            this.writeSessionFocusFile(sess, activeDoc);
            this.schedulePersistMeta();
            this.emitSessionChange(sid);
          }
          return;
        }
        const sid = filename === '_latest.json' ? null : filename.replace(/\.json$/, '');
        if (sid && this.sessions.has(sid)) {
          const fromHook = this.readHookWorkspaceForSession(sid);
          if (fromHook) {
            this.bindSessionWorkspace(sid, fromHook);
          }
        } else if (!sid) {
          const def = this.sessions.get(DEFAULT_SESSION_ID);
          const latestRoot = this.readHookWorkspaceForSession('_latest');
          if (def && latestRoot && !isSameFsPath(def.workspaceRoot, latestRoot) && !def.activeDocId) {
            this.bindSessionWorkspace(DEFAULT_SESSION_ID, latestRoot);
          }
        }
      });
      this.sessionsWatcher.unref?.();
    } catch {
      // fs.watch optional
    }
  }

  private watchDocumentFile(doc: InternalDoc): void {
    if (doc.filePath.startsWith('antigravity-file://')) return;
    if (this.fileWatchers.has(doc.docId)) return;
    if (!fs.existsSync(doc.filePath)) return;

    try {
      let debounce: ReturnType<typeof setTimeout> | null = null;
      const watcher = fs.watch(doc.filePath, () => {
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => {
          const current = this.docs.get(doc.docId);
          if (!current) return;
          const prevRev = current.revisionNum;
          const prevExt = current.externalModified;
          const prevConflict = Boolean(current.diskConflict);
          this.refreshExternalStatus(current);
          if (
            current.revisionNum !== prevRev ||
            current.externalModified !== prevExt ||
            Boolean(current.diskConflict) !== prevConflict
          ) {
            this.emitDocChange(current.docId);
          }
        }, 120);
      });
      watcher.unref?.();
      this.fileWatchers.set(doc.docId, watcher);
    } catch {
      // fs.watch optional on some network mounts
    }
  }

  closeWatchers(): void {
    this.flushAllDirtyToDisk();
    this.updater.stop();
    try {
      this.sessionsWatcher?.close();
    } catch {
      // ignore
    }
    for (const w of this.fileWatchers.values()) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.fileWatchers.clear();
  }

  private readHookWorkspaceForSession(sessionKey: string): string | null {
    const file = path.join(this.sessionsDir, `${sessionKey}.json`);
    if (!fs.existsSync(file)) return null;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8')) as HookSessionRecord;
      const candidate =
        data.workspaceRoot ||
        (Array.isArray(data.workspacePaths) ? data.workspacePaths[0] : undefined) ||
        data.cwd;
      if (
        candidate &&
        !isInternalPluginOrHiddenDir(candidate) &&
        fs.existsSync(candidate) &&
        fs.statSync(candidate).isDirectory()
      ) {
        return normalizeCanonicalPath(candidate);
      }
    } catch {
      // ignore malformed hook file
    }
    return null;
  }

  private resolveSessionArtifactDir(sessionId: string): string | null {
    if (!sessionId || sessionId === DEFAULT_SESSION_ID || !/^[A-Za-z0-9_-]{4,120}$/.test(sessionId)) {
      return null;
    }
    const sessionFile = path.join(this.sessionsDir, `${sessionId}.json`);
    if (fs.existsSync(sessionFile)) {
      try {
        const rec = JSON.parse(fs.readFileSync(sessionFile, 'utf8')) as HookSessionRecord;
        if (rec.artifactDirectoryPath && fs.existsSync(rec.artifactDirectoryPath)) {
          const st = fs.statSync(rec.artifactDirectoryPath);
          if (st.isDirectory()) {
            return normalizeCanonicalPath(rec.artifactDirectoryPath);
          }
        }
      } catch {
        // fall through to deterministic brain path candidates
      }
    }

    const candidates = [
      path.join(os.homedir(), '.gemini', 'antigravity', 'brain', sessionId),
      path.resolve(this.dataDir, '..', '..', 'brain', sessionId),
      path.resolve(this.dataDir, '..', '..', '..', 'antigravity', 'brain', sessionId),
    ];
    for (const cand of candidates) {
      try {
        if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) {
          return normalizeCanonicalPath(cand);
        }
      } catch {
        // ignore inaccessible candidate
      }
    }
    return null;
  }

  private listSessionArtifacts(sessionId: string): DirectoryEntry[] {
    const artifactDir = this.resolveSessionArtifactDir(sessionId);
    if (!artifactDir) return [];

    const cacheKey = `artifacts:${artifactDir}`;
    const cached = this.dirCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.entries;
    }

    const items: Array<DirectoryEntry & { mtimeMs: number }> = [];
    try {
      const dirents = fs.readdirSync(artifactDir, { withFileTypes: true });
      for (const d of dirents) {
        if (!d.isFile()) continue;
        if (d.name.startsWith('.') || d.name.includes('.resolved')) continue;
        if (!/\.(?:md|markdown|mdown|mkd|mdx|txt)$/i.test(d.name)) continue;
        const full = normalizeCanonicalPath(path.join(artifactDir, d.name));
        try {
          const st = fs.statSync(full);
          items.push({
            name: d.name,
            path: full,
            kind: 'file',
            updatedAt: new Date(st.mtimeMs).toISOString(),
            size: st.size,
            mtimeMs: st.mtimeMs,
          });
        } catch {
          // ignore transient stat race
        }
      }
    } catch {
      return [];
    }

    items.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
    const entries: DirectoryEntry[] = items.slice(0, 20).map(({ mtimeMs: _m, ...rest }) => rest);
    this.dirCache.set(cacheKey, { expiresAt: Date.now() + DIR_CACHE_TTL_MS, entries });
    return entries;
  }

  recordConversationWorkspace(sessionId: string, workspaceDir: string): void {
    if (!sessionId || !workspaceDir || isInternalPluginOrHiddenDir(workspaceDir)) return;
    const resolved = normalizeCanonicalPath(workspaceDir);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return;

    const payload: HookSessionRecord = {
      conversationId: sessionId,
      workspaceRoot: resolved,
      updatedAt: new Date().toISOString(),
    };
    atomicWriteFileSync(
      path.join(this.sessionsDir, `${sessionId}.json`),
      JSON.stringify(payload, null, 2)
    );
    atomicWriteFileSync(
      path.join(this.sessionsDir, '_latest.json'),
      JSON.stringify(payload, null, 2)
    );
    this.bindSessionWorkspace(sessionId, resolved);
  }

  private pushRecentWorkspace(dirPath: string): void {
    if (!dirPath || isInternalPluginOrHiddenDir(dirPath)) return;
    const norm = normalizeCanonicalPath(dirPath);
    if (!fs.existsSync(norm) || !fs.statSync(norm).isDirectory()) return;
    this.recentWorkspaces = [
      norm,
      ...this.recentWorkspaces.filter((p) => !isSameFsPath(p, norm)),
    ].slice(0, 12);
    const pinnedIdx = this.pinnedProjects.findIndex((p) => isSameFsPath(p.path, norm));
    if (pinnedIdx >= 0) {
      this.pinnedProjects[pinnedIdx] = {
        ...this.pinnedProjects[pinnedIdx],
        lastOpenedAt: new Date().toISOString(),
      };
    }
  }

  allocateWindowSessionId(): string {
    return `win_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
  }

  getActiveStandaloneSessionId(): string {
    if (this.lastFocusedWindowSessionId && this.sessions.has(this.lastFocusedWindowSessionId)) {
      return this.lastFocusedWindowSessionId;
    }
    return DEFAULT_SESSION_ID;
  }

  focusWindowSession(sessionId?: string): DocumentSnapshot {
    const session = this.ensureSession(sessionId);
    this.lastFocusedWindowSessionId = session.sessionId;
    const doc = session.activeDocId ? (this.docs.get(session.activeDocId) ?? null) : null;
    this.writeSessionFocusFile(session, doc);
    this.schedulePersistMeta();
    return this.toSnapshot(session, doc);
  }

  pinProject(workspaceDir: string, customName?: string, sessionId?: string): DocumentSnapshot {
    const session = this.ensureSession(sessionId);
    if (!workspaceDir || isInternalPluginOrHiddenDir(workspaceDir)) {
      throw new Error('无效的项目目录路径');
    }
    const resolved = normalizeCanonicalPath(workspaceDir);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`项目目录不存在：${resolved}`);
    }
    const name = (customName?.trim() || path.basename(resolved) || resolved).slice(0, 80);
    const now = new Date().toISOString();
    const existingIdx = this.pinnedProjects.findIndex((p) => isSameFsPath(p.path, resolved));
    if (existingIdx >= 0) {
      this.pinnedProjects[existingIdx] = {
        ...this.pinnedProjects[existingIdx],
        name,
        lastOpenedAt: now,
      };
    } else {
      this.pinnedProjects = [
        { path: resolved, name, addedAt: now, lastOpenedAt: now },
        ...this.pinnedProjects,
      ].slice(0, 40);
    }
    this.pushRecentWorkspace(resolved);
    this.persistMetaNow();
    for (const sid of this.sessions.keys()) {
      this.emitSessionChange(sid);
    }
    const doc = session.activeDocId ? (this.docs.get(session.activeDocId) ?? null) : null;
    return this.toSnapshot(session, doc);
  }

  unpinProject(workspaceDir: string, sessionId?: string): DocumentSnapshot {
    const session = this.ensureSession(sessionId);
    const resolved = normalizeCanonicalPath(workspaceDir);
    this.pinnedProjects = this.pinnedProjects.filter((p) => !isSameFsPath(p.path, resolved));
    this.persistMetaNow();
    for (const sid of this.sessions.keys()) {
      this.emitSessionChange(sid);
    }
    const doc = session.activeDocId ? (this.docs.get(session.activeDocId) ?? null) : null;
    return this.toSnapshot(session, doc);
  }

  switchWindowWorkspace(workspaceDir: string, sessionId?: string): DocumentSnapshot {
    this.flushAllDirtyToDisk();
    const session = this.ensureSession(sessionId);
    if (!workspaceDir || isInternalPluginOrHiddenDir(workspaceDir)) {
      throw new Error('无效或受保护的系统目录，无法挂载为写作项目');
    }
    const resolved = normalizeCanonicalPath(workspaceDir);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`项目目录不存在：${resolved}`);
    }
    session.workspaceRoot = resolved;
    session.currentDir = resolved;
    session.activeDocId = null;
    session.liveSelection = null;
    session.viewport = null;
    session.pendingBackgroundNotice = null;
    this.lastFocusedWindowSessionId = session.sessionId;
    this.pushRecentWorkspace(resolved);
    this.writeSessionFocusFile(session, null);
    this.persistMetaNow();
    this.emitSessionChange(session.sessionId);
    return this.toSnapshot(session, null);
  }

  bindSessionWorkspace(sessionId: string, workspaceRoot: string): void {
    if (isInternalPluginOrHiddenDir(workspaceRoot)) return;
    const resolvedRoot = normalizeCanonicalPath(workspaceRoot);
    if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) return;
    this.pushRecentWorkspace(resolvedRoot);

    const existing = this.sessions.get(sessionId);
    if (!existing) {
      this.sessions.set(sessionId, {
        sessionId,
        workspaceRoot: resolvedRoot,
        currentDir: resolvedRoot,
        activeDocId: null,
        pinnedQuotes: [],
      });
      this.schedulePersistMeta();
      this.emitSessionChange(sessionId);
      return;
    }

    if (!isSameFsPath(existing.workspaceRoot, resolvedRoot)) {
      existing.workspaceRoot = resolvedRoot;
      if (!isWithinRoot(existing.currentDir, resolvedRoot)) {
        existing.currentDir = resolvedRoot;
      }
      if (existing.activeDocId) {
        const doc = this.docs.get(existing.activeDocId);
        const isGrantedExt =
          doc &&
          (doc.filePath.startsWith('antigravity-file://') ||
            (existing.externalGrantedFiles ?? []).some((p) => isSameFsPath(p, doc.filePath)));
        if (!doc || (!isWithinRoot(doc.filePath, resolvedRoot) && !isGrantedExt)) {
          existing.activeDocId = null;
        }
      }
      this.schedulePersistMeta();
      this.emitSessionChange(sessionId);
    }
  }

  private resolveWorkspaceForSession(sessionId: string): string {
    if (sessionId && sessionId !== DEFAULT_SESSION_ID) {
      const exact = this.readHookWorkspaceForSession(sessionId);
      if (exact) return exact;
    }

    if (this.explicitWorkspaceDir && fs.existsSync(this.explicitWorkspaceDir)) {
      return this.explicitWorkspaceDir;
    }
    if (this.hostRoots.length > 0 && fs.existsSync(this.hostRoots[0])) {
      return this.hostRoots[0];
    }

    const latest = this.readHookWorkspaceForSession('_latest');
    if (latest) return latest;

    const docsDir = path.join(os.homedir(), 'Documents');
    if (fs.existsSync(docsDir) && fs.statSync(docsDir).isDirectory()) {
      return normalizeCanonicalPath(docsDir);
    }
    return normalizeCanonicalPath(os.homedir());
  }

  private ensureSession(sessionId?: string): SessionView {
    const id = sessionId?.trim() || DEFAULT_SESSION_ID;
    const hookRoot =
      id !== DEFAULT_SESSION_ID
        ? this.readHookWorkspaceForSession(id)
        : this.explicitWorkspaceDir || this.hostRoots[0] || this.readHookWorkspaceForSession('_latest');

    let session = this.sessions.get(id);
    if (!session) {
      const root = hookRoot || this.resolveWorkspaceForSession(id);
      session = {
        sessionId: id,
        workspaceRoot: root,
        currentDir: root,
        activeDocId: null,
        pinnedQuotes: [],
      };
      this.sessions.set(id, session);
      return session;
    }

    if (hookRoot && !isSameFsPath(session.workspaceRoot, hookRoot)) {
      session.workspaceRoot = hookRoot;
      if (!isWithinRoot(session.currentDir, hookRoot)) {
        session.currentDir = hookRoot;
      }
      if (session.activeDocId) {
        const doc = this.docs.get(session.activeDocId);
        const isGrantedExt =
          doc &&
          (doc.filePath.startsWith('antigravity-file://') ||
            (session.externalGrantedFiles ?? []).some((p) => isSameFsPath(p, doc.filePath)));
        if (!doc || (!isWithinRoot(doc.filePath, hookRoot) && !isGrantedExt)) {
          session.activeDocId = null;
        }
      }
    }

    if (!fs.existsSync(session.currentDir) || !isWithinRoot(session.currentDir, session.workspaceRoot)) {
      session.currentDir = session.workspaceRoot;
    }
    return session;
  }

  setHostWorkspaces(paths: string[]): void {
    const valid: string[] = [];
    const seen = new Set<string>();
    for (const p of paths) {
      if (!fs.existsSync(p) || isInternalPluginOrHiddenDir(p)) continue;
      const canon = normalizeCanonicalPath(p);
      const key = pathComparisonKey(canon);
      if (!seen.has(key)) {
        seen.add(key);
        valid.push(canon);
      }
    }
    if (valid.length === 0) return;

    this.hostRoots = valid;
    const def = this.sessions.get(DEFAULT_SESSION_ID);
    if (def && !this.readHookWorkspaceForSession(DEFAULT_SESSION_ID)) {
      this.bindSessionWorkspace(DEFAULT_SESSION_ID, this.hostRoots[0]);
    }
  }

  private invalidateDirCache(dirPath?: string): void {
    if (!dirPath) {
      this.dirCache.clear();
      return;
    }
    this.dirCache.delete(pathComparisonKey(dirPath));
  }

  private listDirectoryEntries(dirPath: string, workspaceRoot?: string): DirectoryEntry[] {
    if (!dirPath || !fs.existsSync(dirPath)) return [];
    const cacheKey = pathComparisonKey(dirPath);
    const cached = this.dirCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.entries;
    }

    try {
      const dirents = fs.readdirSync(dirPath, { withFileTypes: true });
      const dirs: DirectoryEntry[] = [];
      const files: DirectoryEntry[] = [];

      for (const ent of dirents) {
        if (IGNORED_DIRS.has(ent.name)) continue;
        const full = path.join(dirPath, ent.name);
        const kind = resolveDirentKind(full, ent);
        if (kind === 'directory') {
          if (!isAllowedTraversableDirName(ent.name)) continue;
          if (workspaceRoot && !isWithinRoot(full, workspaceRoot)) continue;
          dirs.push({ name: ent.name, path: full, kind: 'directory' });
        } else if (
          kind === 'file' &&
          !ent.name.startsWith('.') &&
          OPENABLE_DOC_OR_IMAGE_EXT_RE.test(ent.name)
        ) {
          if (workspaceRoot && !isWithinRoot(full, workspaceRoot)) continue;
          try {
            const st = fs.statSync(full);
            files.push({
              name: ent.name,
              path: full,
              kind: 'file',
              updatedAt: st.mtime.toISOString(),
              size: st.size,
            });
          } catch {
            files.push({ name: ent.name, path: full, kind: 'file' });
          }
        }
      }

      dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
      files.sort((a, b) => {
        const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
        const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
        if (tb !== ta) return tb - ta;
        return a.name.localeCompare(b.name, 'zh-CN');
      });

      const entries = [...dirs, ...files].slice(0, 200);
      this.dirCache.set(cacheKey, { expiresAt: Date.now() + DIR_CACHE_TTL_MS, entries });
      return entries;
    } catch {
      return [];
    }
  }

  private buildWorkspaceState(session: SessionView): WorkspaceState {
    const root = session.workspaceRoot;
    const dir =
      session.currentDir && fs.existsSync(session.currentDir) && isWithinRoot(session.currentDir, root)
        ? session.currentDir
        : root;
    const rel = path.relative(root, dir);
    const relativeDir = rel === '' ? '/' : `/${rel.replace(/\\/g, '/')}`;

    let parentDir: string | null = null;
    if (!isSameFsPath(dir, root)) {
      const candidateParent = path.dirname(dir);
      if (isWithinRoot(candidateParent, root)) {
        parentDir = candidateParent;
      }
    }

    return {
      workspaceRoot: root,
      workspaceName: path.basename(root) || root,
      currentDir: dir,
      relativeDir,
      parentDir,
      entries: this.listDirectoryEntries(dir, root),
    };
  }

  private computeRecentFilesForRoot(workspaceRoot: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const f of this.recentFiles) {
      if (!fs.existsSync(f)) continue;
      const resolved = normalizeCanonicalPath(f);
      const key = pathComparisonKey(resolved);
      if (!seen.has(key) && isWithinRoot(resolved, workspaceRoot)) {
        seen.add(key);
        out.push(resolved);
      }
      if (out.length >= 10) break;
    }
    return out;
  }

  private getEffectiveSelection(session: SessionView, doc: InternalDoc | null): SelectionInfo | null {
    const sel = session.liveSelection ?? doc?.selection ?? null;
    if (!sel || sel.isEmpty || !sel.text.trim()) return null;
    return sel;
  }

  private sanitizePendingDirective(
    raw: PendingHookDirective | null | undefined,
    sessionId: string,
    revision: string
  ): PendingHookDirective | null {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 128) : '';
    if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) return null;
    if (
      raw.kind !== 'quick_translate' &&
      raw.kind !== 'refined_selection' &&
      raw.kind !== 'refined_document'
    ) {
      return null;
    }
    const uiLocale =
      raw.uiLocale === 'en' || raw.uiLocale === 'ja' || raw.uiLocale === 'ko'
        ? raw.uiLocale
        : 'zh-CN';
    const targetLang =
      raw.targetLang === 'en' || raw.targetLang === 'ja' || raw.targetLang === 'ko'
        ? raw.targetLang
        : 'zh-CN';
    const validStyles = new Set([
      'storytelling',
      'elegant',
      'formal',
      'technical',
      'academic',
      'business',
      'conversational',
      'humorous',
      'literal',
    ]);
    const styleId =
      typeof raw.styleId === 'string' && validStyles.has(raw.styleId) ? raw.styleId : undefined;
    const deliveryChoice =
      raw.deliveryChoice === 'overwrite' || raw.deliveryChoice === 'new_file'
        ? raw.deliveryChoice
        : undefined;
    const customGlossary =
      typeof raw.customGlossary === 'string' && raw.customGlossary.trim()
        ? raw.customGlossary.trim().slice(0, 8000)
        : undefined;

    return {
      id,
      kind: raw.kind,
      targetSessionId: sessionId,
      baseRevision: revision,
      uiLocale,
      targetLang,
      ...(styleId ? { styleId } : {}),
      ...(deliveryChoice ? { deliveryChoice } : {}),
      ...(customGlossary ? { customGlossary } : {}),
      createdAt:
        typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt))
          ? raw.createdAt
          : new Date().toISOString(),
    };
  }

  private writeClaimableDirectiveFile(
    session: SessionView,
    doc: InternalDoc | null,
    directive: PendingHookDirective
  ): void {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(session.sessionId)) return;
    try {
      const payload = {
        directive,
        sessionId: session.sessionId,
        workspaceRoot: session.workspaceRoot,
        filePath: doc?.filePath ?? null,
        title: doc?.title ?? path.basename(session.workspaceRoot),
        revision: doc ? `rev-${doc.revisionNum}` : 'rev-0',
      };
      atomicWriteFileSync(
        path.join(this.focusDir, `directive_${session.sessionId}.json`),
        JSON.stringify(payload, null, 2)
      );
    } catch {
      // ignore
    }
  }

  private writeSessionFocusFile(session: SessionView, doc: InternalDoc | null): void {
    try {
      const now = new Date().toISOString();
      const liveSel = this.getEffectiveSelection(session, doc);
      const payload = {
        sessionId: session.sessionId,
        locale: this.settings.locale ?? 'zh-CN',
        workspaceRoot: session.workspaceRoot,
        hasActiveDocument: Boolean(doc),
        docKind: doc ? (doc.docKind ?? detectDocumentKind(doc.filePath)) : 'markdown',
        docId: doc?.docId ?? '',
        filePath: doc?.filePath ?? null,
        title: doc?.title ?? path.basename(session.workspaceRoot),
        revision: doc ? `rev-${doc.revisionNum}` : 'rev-0',
        liveSelection: liveSel,
        selectionUpdatedAt: session.selectionUpdatedAt ?? now,
        viewport: session.viewport ?? null,
        lastReviewFeedback: session.lastReviewFeedback ?? null,
        pinnedQuotes: session.pinnedQuotes ?? [],
        nativeContextActive: Boolean(session.nativeContextActive),
        updatedAt: now,
      };
      atomicWriteFileSync(
        path.join(this.focusDir, `${session.sessionId}.json`),
        JSON.stringify(payload, null, 2)
      );
      if (this.standaloneFocusMirror) {
        this.lastFocusedWindowSessionId = session.sessionId;
        atomicWriteFileSync(
          path.join(this.focusDir, '_standalone_focus.json'),
          JSON.stringify(payload, null, 2)
        );
      }
      if (session.sessionId === this.lastSessionId && session.sessionId !== DEFAULT_SESSION_ID) {
        atomicWriteFileSync(
          path.join(this.focusDir, '_latest.json'),
          JSON.stringify(payload, null, 2)
        );
      }
      if (session.sessionId === DEFAULT_SESSION_ID) {
        const globalActivePath = path.join(this.focusDir, '_global_active.json');
        if (doc && !doc.filePath.startsWith('antigravity-file://')) {
          atomicWriteFileSync(
            globalActivePath,
            JSON.stringify(
              {
                hasActiveDocument: true,
                filePath: doc.filePath,
                title: doc.title,
                workspaceRoot: session.workspaceRoot,
                revision: `rev-${doc.revisionNum}`,
                liveSelection: liveSel,
                handedOffTo: [],
                updatedAt: now,
              },
              null,
              2
            )
          );
        } else if (fs.existsSync(globalActivePath)) {
          atomicWriteFileSync(
            globalActivePath,
            JSON.stringify({ hasActiveDocument: false, updatedAt: now }, null, 2)
          );
        }
      }
    } catch {
      // Never block editing on focus snapshot I/O
    }
  }

  private getActiveGlobalHandoff(): GlobalChatHandoff | null {
    const handoffPath = path.join(this.focusDir, '_global_handoff.json');
    if (!this.pendingGlobalHandoff) {
      if (!fs.existsSync(handoffPath)) return null;
      try {
        const fromDisk = JSON.parse(fs.readFileSync(handoffPath, 'utf8')) as GlobalChatHandoff;
        const diskAge = fromDisk?.createdAt ? Date.now() - Date.parse(fromDisk.createdAt) : Infinity;
        if (diskAge >= 0 && diskAge <= HANDOFF_TTL_MS) {
          this.pendingGlobalHandoff = fromDisk;
          return fromDisk;
        }
      } catch {
        // ignore malformed disk handoff
      }
      return null;
    }
    if (!fs.existsSync(handoffPath)) {
      this.pendingGlobalHandoff = null;
      return null;
    }
    const age = Date.now() - Date.parse(this.pendingGlobalHandoff.createdAt);
    if (age < 0 || age > HANDOFF_TTL_MS) {
      this.pendingGlobalHandoff = null;
      try {
        fs.unlinkSync(handoffPath);
      } catch {
        // ignore
      }
      return null;
    }
    return this.pendingGlobalHandoff;
  }

  private collectExistingConversationIds(originSessionId?: string | null): string[] {
    const SAFE_CID_RE = /^[A-Za-z0-9._-]{1,128}$/;
    const seen = new Set<string>();
    const add = (raw?: string | null) => {
      const clean = raw?.trim();
      if (!clean || clean === DEFAULT_SESSION_ID || !SAFE_CID_RE.test(clean)) return;
      seen.add(clean);
    };

    add(originSessionId);
    for (const sid of this.sessions.keys()) {
      add(sid);
    }

    try {
      if (fs.existsSync(this.sessionsDir)) {
        for (const name of fs.readdirSync(this.sessionsDir)) {
          if (
            !name.endsWith('.json') ||
            name.startsWith('_') ||
            name.endsWith('.preload.json') ||
            name.endsWith('.turn1_handoff.json') ||
            name.endsWith('.consumed.json')
          ) {
            continue;
          }
          add(name.slice(0, -5));
        }
      }
    } catch {
      // ignore
    }

    try {
      if (fs.existsSync(this.focusDir)) {
        for (const name of fs.readdirSync(this.focusDir)) {
          if (
            !name.endsWith('.json') ||
            name.startsWith('_') ||
            name.startsWith('handoff_') ||
            name.startsWith('directive_') ||
            name.endsWith('.injected.json')
          ) {
            continue;
          }
          add(name.slice(0, -5));
        }
      }
    } catch {
      // ignore
    }

    const list = Array.from(seen);
    if (list.length <= 250) return list;
    const pinnedOrigin =
      originSessionId && originSessionId !== DEFAULT_SESSION_ID && SAFE_CID_RE.test(originSessionId)
        ? originSessionId
        : null;
    const sliced = list.slice(-250);
    if (pinnedOrigin && !sliced.includes(pinnedOrigin)) {
      sliced[0] = pinnedOrigin;
    }
    return sliced;
  }

  /**
   * Detect whether `chuanban-antigravity-theme` / `chuanban-antigravity-theme-patch`
   * is currently installed (`core/daemon.mjs` present) and enabled (`user/config.json` `enabled !== false`).
   * Cached for 5s so snapshot reads stay zero-I/O on hot paths.
   */
  isChuanbanThemeActive(force = false): boolean {
    const now = Date.now();
    if (!force && this.cachedChuanbanThemeProbe && now - this.cachedChuanbanThemeProbe.checkedAt < 5000) {
      return this.cachedChuanbanThemeProbe.active;
    }

    const candidates: string[] = [];
    if (this.explicitThemePatchDir === null) {
      this.cachedChuanbanThemeProbe = { checkedAt: now, active: false };
      return false;
    }
    if (typeof this.explicitThemePatchDir === 'string' && this.explicitThemePatchDir.trim()) {
      candidates.push(normalizeCanonicalPath(this.explicitThemePatchDir));
    } else {
      // `this.dataDir` is typically `<appDataDir>/plugin_data/amark`, so `../..` is `<appDataDir>`
      candidates.push(path.resolve(this.dataDir, '..', '..', 'theme-patch'));
      const stdDir = path.join(os.homedir(), '.gemini', 'antigravity', 'theme-patch');
      if (!candidates.some((c) => isSameFsPath(c, stdDir))) {
        candidates.push(stdDir);
      }
    }

    let active = false;
    for (const dir of candidates) {
      try {
        const daemonPath = path.join(dir, 'core', 'daemon.mjs');
        if (!fs.existsSync(daemonPath)) continue;
        const userCfgPath = path.join(dir, 'user', 'config.json');
        if (fs.existsSync(userCfgPath)) {
          const raw = fs.readFileSync(userCfgPath, 'utf8').replace(/^\uFEFF/, '');
          const cfg = JSON.parse(raw) as { enabled?: unknown };
          if (cfg && cfg.enabled === false) {
            continue;
          }
        }
        active = true;
        break;
      } catch {
        // ignore unreadable config and treat as active if core/daemon.mjs exists, or continue
      }
    }

    this.cachedChuanbanThemeProbe = { checkedAt: now, active };
    return active;
  }

  /**
   * Read verified live capabilities of the running `chuanban-antigravity-theme(-patch)` bridge.
   */
  private readThemeBridgeCaps(): { createConversation: boolean; openAuxPane: boolean } {
    const none = { createConversation: false, openAuxPane: false };
    if (!this.isChuanbanThemeActive()) return none;
    const capsPath = path.join(this.focusDir, '_theme_bridge_caps.json');
    try {
      if (!fs.existsSync(capsPath)) return none;
      const raw = fs.readFileSync(capsPath, 'utf8').replace(/^\uFEFF/, '');
      const caps = JSON.parse(raw) as {
        createConversation?: unknown;
        openAuxPane?: unknown;
        pid?: unknown;
        updatedAt?: unknown;
      };
      if (!caps || typeof caps !== 'object') return none;
      let alive = false;
      if (typeof caps.pid === 'number' && Number.isInteger(caps.pid) && caps.pid > 0) {
        try {
          process.kill(caps.pid, 0);
          alive = true;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          alive = code === 'EPERM';
        }
      } else if (typeof caps.updatedAt === 'string') {
        const ageMs = Date.now() - Date.parse(caps.updatedAt);
        alive = Number.isFinite(ageMs) && ageMs >= -5000 && ageMs <= 24 * 60 * 60 * 1000;
      } else {
        alive = true;
      }
      if (!alive) return none;
      return {
        createConversation: caps.createConversation === true,
        openAuxPane: caps.openAuxPane === true,
      };
    } catch {
      return none;
    }
  }

  /**
   * Detect whether the running `chuanban-antigravity-theme(-patch)` daemon currently advertises
   * front-half automated New Conversation creation (`focus/_theme_bridge_caps.json` with live PID).
   */
  isThemeBridgeCreateReady(): boolean {
    return this.readThemeBridgeCaps().createConversation;
  }

  private toSnapshot(session: SessionView, doc: InternalDoc | null): DocumentSnapshot {
    const workspace = this.buildWorkspaceState(session);
    const recentFiles = this.computeRecentFilesForRoot(session.workspaceRoot);
    const sessionArtifacts = this.listSessionArtifacts(session.sessionId);
    const artifactDir = this.resolveSessionArtifactDir(session.sessionId);
    const externalRecentFiles = (session.externalGrantedFiles ?? []).filter(
      (p) =>
        !isWithinRoot(p, session.workspaceRoot) &&
        !(artifactDir && isWithinRoot(p, artifactDir)) &&
        fs.existsSync(p)
    );
    const activeHandoff = this.getActiveGlobalHandoff();
    const bridgeDiag = this.conversationBridge.getBridgeDiagnostics();
    const chuanbanThemeActive = this.isChuanbanThemeActive();
    const themeBridgeCreateReady = chuanbanThemeActive ? this.isThemeBridgeCreateReady() : false;

    const pinnedProjects = this.pinnedProjects.filter((p) => fs.existsSync(p.path));
    const recentWorkspaces = this.recentWorkspaces.filter((p) => fs.existsSync(p));

    if (!doc) {
      return {
        sessionId: session.sessionId,
        hasActiveDocument: false,
        docId: '',
        filePath: null,
        hostResourceUri: null,
        isExternalPath: false,
        isArtifactFile: false,
        title: workspace.workspaceName,
        content: '',
        revision: 'rev-0',
        dirty: false,
        saving: false,
        lastSavedAt: null,
        externalModified: false,
        diskConflict: null,
        updatedAt: new Date().toISOString(),
        selection: null,
        viewport: null,
        lastReviewFeedback: session.lastReviewFeedback ?? null,
        pendingBackgroundNotice: session.pendingBackgroundNotice ?? null,
        pinnedQuotes: session.pinnedQuotes ?? [],
        pendingProposal: null,
        lastAiEdit: null,
        pendingGlobalHandoff: activeHandoff,
        activeDocWorkspace: null,
        canCreateConversation: bridgeDiag.ready,
        bridgeSource: bridgeDiag.source,
        knownProjectsCount: bridgeDiag.knownProjectsCount,
        chuanbanThemeActive,
        themeBridgeCreateReady,
        recentFiles,
        externalRecentFiles,
        pinnedProjects,
        recentWorkspaces,
        sessionArtifacts,
        workspace,
        settings: { ...this.settings },
        updateStatus: this.updater.getStatus(),
      };
    }

    const isOpaqueHostOnly = Boolean(
      doc.hostResourceUri && doc.filePath.startsWith('antigravity-file://')
    );
    const isArtifactFile = Boolean(
      !isOpaqueHostOnly && artifactDir && isWithinRoot(doc.filePath, artifactDir)
    );
    const isExternalPath =
      !isArtifactFile && (isOpaqueHostOnly || !isWithinRoot(doc.filePath, session.workspaceRoot));
    const activeDocWorkspace = isOpaqueHostOnly
      ? null
      : {
          ...this.conversationBridge.resolveWorkspaceSync(
            doc.filePath,
            session.workspaceRoot,
            isArtifactFile
          ),
          themeBridgeCreateReady,
        };

    const resolvedDocKind = doc.docKind ?? detectDocumentKind(doc.filePath);
    return {
      sessionId: session.sessionId,
      hasActiveDocument: true,
      docKind: resolvedDocKind,
      imageMeta: doc.imageMeta ?? null,
      docId: doc.docId,
      filePath: isOpaqueHostOnly ? null : doc.filePath,
      hostResourceUri: doc.hostResourceUri ?? null,
      isExternalPath,
      isArtifactFile,
      title: doc.title,
      content: doc.content,
      revision: `rev-${doc.revisionNum}`,
      dirty: doc.dirty,
      saving: this.autoSaveTimers.has(doc.docId),
      lastSavedAt: doc.lastSavedAt,
      externalModified: doc.externalModified,
      diskConflict: doc.diskConflict ?? null,
      updatedAt: doc.updatedAt,
      selection: session.liveSelection ?? doc.selection ?? null,
      viewport: session.viewport ?? null,
      lastReviewFeedback: session.lastReviewFeedback ?? null,
      pendingBackgroundNotice: session.pendingBackgroundNotice ?? null,
      pinnedQuotes: session.pinnedQuotes ?? [],
      pendingProposal: doc.pendingProposal,
      lastAiEdit: doc.lastAiEdit ?? null,
      pendingGlobalHandoff: activeHandoff,
      activeDocWorkspace,
      canCreateConversation: bridgeDiag.ready,
      bridgeSource: bridgeDiag.source,
      knownProjectsCount: bridgeDiag.knownProjectsCount,
      chuanbanThemeActive,
      themeBridgeCreateReady,
      recentFiles,
      externalRecentFiles,
      pinnedProjects,
      recentWorkspaces,
      sessionArtifacts,
      workspace,
      settings: { ...this.settings },
      updateStatus: this.updater.getStatus(),
    };
  }

  private persistMetaNow(): void {
    if (this.persistMetaTimer) {
      clearTimeout(this.persistMetaTimer);
      this.persistMetaTimer = null;
    }
    const sessionsObj: Record<string, SessionView> = {};
    for (const [k, v] of this.sessions.entries()) {
      sessionsObj[k] = v;
    }
    const state: PersistedState = {
      lastSessionId: this.lastSessionId,
      lastFocusedWindowSessionId: this.lastFocusedWindowSessionId,
      recentFiles: this.recentFiles.slice(0, 30),
      pinnedProjects: this.pinnedProjects.slice(0, 40),
      recentWorkspaces: this.recentWorkspaces.slice(0, 12),
      sessions: sessionsObj,
      settings: { ...this.settings },
    };
    atomicWriteFileSync(this.statePath, JSON.stringify(state, null, 2));
  }

  private schedulePersistMeta(): void {
    if (this.persistMetaTimer) return;
    this.persistMetaTimer = setTimeout(() => {
      this.persistMetaTimer = null;
      this.persistMetaNow();
    }, 220);
    this.persistMetaTimer.unref?.();
  }

  private persistDocNow(doc: InternalDoc): void {
    const t = this.persistDocTimers.get(doc.docId);
    if (t) {
      clearTimeout(t);
      this.persistDocTimers.delete(doc.docId);
    }
    const draftPath = path.join(this.draftsDir, `${doc.docId}.json`);
    atomicWriteFileSync(draftPath, JSON.stringify(doc, null, 2));
    this.persistMetaNow();
  }

  private schedulePersistDoc(doc: InternalDoc): void {
    if (this.persistDocTimers.has(doc.docId)) return;
    const timer = setTimeout(() => {
      this.persistDocTimers.delete(doc.docId);
      this.persistDocNow(doc);
    }, 220);
    timer.unref?.();
    this.persistDocTimers.set(doc.docId, timer);
  }

  private restoreFromDisk(initialFilePath?: string): void {
    let savedState: PersistedState | null = null;
    if (fs.existsSync(this.statePath)) {
      try {
        savedState = JSON.parse(fs.readFileSync(this.statePath, 'utf8')) as PersistedState;
        if (Array.isArray(savedState.recentFiles)) {
          this.recentFiles = savedState.recentFiles;
        }
        if (Array.isArray(savedState.pinnedProjects)) {
          this.pinnedProjects = savedState.pinnedProjects.filter(
            (p) => p && typeof p.path === 'string' && typeof p.name === 'string'
          );
        }
        if (Array.isArray(savedState.recentWorkspaces)) {
          this.recentWorkspaces = savedState.recentWorkspaces.filter((p) => typeof p === 'string');
        }
        if (savedState.lastSessionId) {
          this.lastSessionId = savedState.lastSessionId;
        }
        if (savedState.lastFocusedWindowSessionId) {
          this.lastFocusedWindowSessionId = savedState.lastFocusedWindowSessionId;
        }
        if (savedState.settings && typeof savedState.settings === 'object') {
          this.settings = {
            ...DEFAULT_AMARK_SETTINGS,
            ...this.sanitizeSettingsPatch(savedState.settings),
          };
        }
      } catch {
        // ignore corrupted state
      }
    }

    if (fs.existsSync(this.draftsDir)) {
      for (const name of fs.readdirSync(this.draftsDir)) {
        if (!name.endsWith('.json') || name.startsWith('scratch_')) continue;
        try {
          const doc = JSON.parse(
            fs.readFileSync(path.join(this.draftsDir, name), 'utf8')
          ) as InternalDoc;
          if (
            doc &&
            doc.docId &&
            doc.filePath &&
            !doc.filePath.startsWith('antigravity-file://') &&
            fs.existsSync(doc.filePath)
          ) {
            doc.filePath = normalizeCanonicalPath(doc.filePath);
            doc.docKind = detectDocumentKind(doc.filePath);
            if (doc.docKind === 'image') {
              const st = fs.statSync(doc.filePath);
              doc.imageMeta = {
                mimeType: inferImageMimeType(doc.filePath),
                byteSize: st.size,
                mtimeMs: st.mtimeMs,
              };
              doc.content = '';
              doc.dirty = false;
              doc.lastSavedHash = `${st.mtimeMs}:${st.size}`;
            } else {
              const diskRaw = fs.readFileSync(doc.filePath, 'utf8');
              const diskHash = sha256(diskRaw);
              doc.eol = detectEol(diskRaw);
              if (!doc.dirty && diskHash !== doc.lastSavedHash) {
                doc.content = diskRaw;
                doc.lastSavedHash = diskHash;
                doc.lastSavedContent = diskRaw;
                doc.revisionNum += 1;
              } else if (doc.dirty && diskHash !== doc.lastSavedHash) {
                doc.externalModified = true;
              } else if (doc.lastSavedContent === undefined) {
                doc.lastSavedContent = diskRaw;
              }
            }
            // Do not carry transient in-memory AI undo banner across server process restarts
            doc.lastAiEdit = null;
            this.docs.set(doc.docId, doc);
            this.watchDocumentFile(doc);
          }
        } catch {
          // ignore malformed draft
        }
      }
    }

    if (savedState?.sessions && typeof savedState.sessions === 'object') {
      for (const [sid, s] of Object.entries(savedState.sessions)) {
        if (
          s &&
          s.workspaceRoot &&
          !isInternalPluginOrHiddenDir(s.workspaceRoot) &&
          fs.existsSync(s.workspaceRoot)
        ) {
          const canonRoot = normalizeCanonicalPath(s.workspaceRoot);
          const validDocId = s.activeDocId && this.docs.has(s.activeDocId) ? s.activeDocId : null;
          const validDir =
            s.currentDir && fs.existsSync(s.currentDir) && isWithinRoot(s.currentDir, canonRoot)
              ? normalizeCanonicalPath(s.currentDir)
              : canonRoot;
          this.sessions.set(sid, {
            sessionId: sid,
            workspaceRoot: canonRoot,
            currentDir: validDir,
            activeDocId: validDocId,
            pinnedQuotes: Array.isArray(s.pinnedQuotes) ? s.pinnedQuotes : [],
            externalGrantedFiles: Array.isArray(s.externalGrantedFiles)
              ? s.externalGrantedFiles.map((p) => normalizeCanonicalPath(p))
              : [],
            nativeContextActive: s.nativeContextActive,
          });
        }
      }
    }

    this.ensureSession(DEFAULT_SESSION_ID);

    if (initialFilePath) {
      const resolvedFile = normalizeCanonicalPath(initialFilePath);
      if (!this.explicitWorkspaceDir) {
        this.bindSessionWorkspace(DEFAULT_SESSION_ID, path.dirname(resolvedFile));
      }
      this.openFile(resolvedFile, { sessionId: DEFAULT_SESSION_ID, createIfMissing: false });
    }
  }

  getSnapshot(sessionId?: string, filePath?: string): DocumentSnapshot {
    const session = this.ensureSession(sessionId);
    if (filePath) {
      const resolved = normalizeCanonicalPath(filePath);
      const doc = this.docs.get(docIdForPath(resolved));
      if (doc) {
        this.refreshExternalStatus(doc);
        return this.toSnapshot(session, doc);
      }
    }
    const active = session.activeDocId ? (this.docs.get(session.activeDocId) ?? null) : null;
    if (active) {
      this.refreshExternalStatus(active);
    }
    return this.toSnapshot(session, active);
  }

  private refreshExternalStatus(doc: InternalDoc): void {
    if (doc.filePath.startsWith('antigravity-file://')) return;
    if (!fs.existsSync(doc.filePath)) return;
    try {
      const kind = doc.docKind ?? detectDocumentKind(doc.filePath);
      if (kind === 'image' || OPENABLE_IMAGE_EXT_RE.test(doc.filePath)) {
        const st = fs.statSync(doc.filePath);
        const sig = `${st.mtimeMs}:${st.size}`;
        if (sig !== doc.lastSavedHash) {
          doc.docKind = 'image';
          doc.imageMeta = {
            mimeType: inferImageMimeType(doc.filePath),
            byteSize: st.size,
            mtimeMs: st.mtimeMs,
          };
          doc.lastSavedHash = sig;
          doc.revisionNum += 1;
          doc.updatedAt = new Date().toISOString();
          this.schedulePersistDoc(doc);
        }
        return;
      }
      const diskRaw = fs.readFileSync(doc.filePath, 'utf8');
      const diskHash = sha256(diskRaw);
      if (diskHash !== doc.lastSavedHash) {
        doc.eol = detectEol(diskRaw);
        if (!doc.dirty) {
          // Clean local buffer: hot-reload external disk changes seamlessly!
          doc.content = diskRaw;
          doc.lastSavedHash = diskHash;
          doc.lastSavedContent = diskRaw;
          doc.revisionNum += 1;
          doc.lastAiEdit = null;
          this.aiUndoBuffers.delete(doc.docId);
          doc.externalModified = false;
          doc.diskConflict = null;
          doc.diskConflictContent = null;
          doc.updatedAt = new Date().toISOString();
          this.schedulePersistDoc(doc);
        } else {
          doc.externalModified = true;
        }
      } else {
        doc.externalModified = false;
        if (doc.diskConflict && doc.diskConflict.diskHash !== diskHash) {
          doc.diskConflict = null;
          doc.diskConflictContent = null;
        }
      }
    } catch {
      // ignore read error
    }
  }

  browseDirectory(dirPath?: string, sessionId?: string): DocumentSnapshot {
    const session = this.ensureSession(sessionId);
    const target = dirPath ? normalizeCanonicalPath(dirPath) : session.workspaceRoot;
    if (!isWithinRoot(target, session.workspaceRoot)) {
      throw new Error(`目录超出当前会话工作区范围（已锁定在 ${session.workspaceRoot}）`);
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
      throw new Error(`目录不存在：${target}`);
    }
    this.invalidateDirCache(target);
    session.currentDir = target;
    this.schedulePersistMeta();
    this.emitSessionChange(session.sessionId);
    return this.getSnapshot(session.sessionId);
  }

  closeToWorkspace(sessionId?: string): DocumentSnapshot {
    this.flushAllDirtyToDisk();
    const session = this.ensureSession(sessionId);
    const cur = session.activeDocId ? (this.docs.get(session.activeDocId) ?? null) : null;
    if (
      cur &&
      !cur.filePath.startsWith('antigravity-file://') &&
      isWithinRoot(path.dirname(cur.filePath), session.workspaceRoot)
    ) {
      session.currentDir = path.dirname(cur.filePath);
    } else {
      session.currentDir = session.workspaceRoot;
    }
    session.activeDocId = null;
    session.liveSelection = null;
    this.writeSessionFocusFile(session, null);
    this.schedulePersistMeta();
    this.emitSessionChange(session.sessionId);
    return this.getSnapshot(session.sessionId);
  }

  dismissBackgroundNotice(sessionId?: string, noticeId?: string): DocumentSnapshot {
    const session = this.ensureSession(sessionId);
    if (!noticeId || session.pendingBackgroundNotice?.id === noticeId) {
      session.pendingBackgroundNotice = null;
      this.emitSessionChange(session.sessionId);
    }
    const doc = session.activeDocId ? (this.docs.get(session.activeDocId) ?? null) : null;
    return this.toSnapshot(session, doc);
  }

  openFileSmart(
    filePath: string,
    opts?: {
      sessionId?: string;
      createIfMissing?: boolean;
      allowOutsideWorkspace?: boolean;
      smartNonIntrusive?: boolean;
    }
  ): DocumentSnapshot {
    const session = this.ensureSession(opts?.sessionId);
    const rawTarget = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(session.currentDir, filePath);
    const resolved = normalizeCanonicalPath(rawTarget);
    const activeDoc = session.activeDocId ? (this.docs.get(session.activeDocId) ?? null) : null;

    const isActivelyWriting =
      Boolean(opts?.smartNonIntrusive) &&
      Boolean(activeDoc) &&
      !isSameFsPath(activeDoc!.filePath, resolved) &&
      (activeDoc!.dirty ||
        Boolean(session.lastUserTypingAtMs && Date.now() - session.lastUserTypingAtMs < 10_000));

    if (isActivelyWriting && fs.existsSync(resolved)) {
      assertEditableDocumentPath(resolved);
      const kind = detectDocumentKind(resolved);
      session.pendingBackgroundNotice = {
        id: `bg_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
        filePath: resolved,
        title: path.basename(resolved),
        kind: kind === 'image' ? 'image' : 'document',
        createdAt: new Date().toISOString(),
      };
      this.pushRecent(resolved);
      this.emitSessionChange(session.sessionId);
      return this.toSnapshot(session, activeDoc);
    }

    return this.openFile(filePath, opts);
  }

  openFile(
    filePath: string,
    opts?: { sessionId?: string; createIfMissing?: boolean; allowOutsideWorkspace?: boolean }
  ): DocumentSnapshot {
    this.flushAllDirtyToDisk();
    const session = this.ensureSession(opts?.sessionId);
    const rawTarget = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(session.currentDir, filePath);
    const resolved = normalizeCanonicalPath(rawTarget);

    assertEditableDocumentPath(resolved);

    const insideWorkspace = isWithinRoot(resolved, session.workspaceRoot);
    const artifactDir = this.resolveSessionArtifactDir(session.sessionId);
    const insideArtifactDir = Boolean(artifactDir && isWithinRoot(resolved, artifactDir));
    const alreadyGrantedExternal = Boolean(
      session.externalGrantedFiles?.some((p) => isSameFsPath(p, resolved))
    );

    if (
      !insideWorkspace &&
      !insideArtifactDir &&
      !opts?.allowOutsideWorkspace &&
      !alreadyGrantedExternal
    ) {
      throw new Error(`仅允许打开当前工作区（${session.workspaceRoot}）或对话特许挂载的文档`);
    }

    if (!insideWorkspace && !insideArtifactDir) {
      const prevExt = session.externalGrantedFiles ?? [];
      session.externalGrantedFiles = [
        resolved,
        ...prevExt.filter((p) => !isSameFsPath(p, resolved)),
      ].slice(0, 12);
    }

    const docId = docIdForPath(resolved);
    const existing = this.docs.get(docId);
    if (existing) {
      this.refreshExternalStatus(existing);
      if (session.activeDocId !== docId) {
        session.liveSelection = null;
        session.viewport =
          existing.docKind === 'image'
            ? { fromLine: 1, toLine: 1, mode: 'image', updatedAt: new Date().toISOString() }
            : { fromLine: 1, toLine: 25, mode: this.settings.defaultMode, updatedAt: new Date().toISOString() };
      }
      if (
        session.pendingBackgroundNotice &&
        isSameFsPath(session.pendingBackgroundNotice.filePath, resolved)
      ) {
        session.pendingBackgroundNotice = null;
      }
      session.activeDocId = docId;
      if (isWithinRoot(path.dirname(resolved), session.workspaceRoot)) {
        session.currentDir = path.dirname(resolved);
      }
      this.pushRecent(resolved);
      this.watchDocumentFile(existing);
      this.writeSessionFocusFile(session, existing);
      this.schedulePersistMeta();
      this.emitSessionChange(session.sessionId);
      return this.toSnapshot(session, existing);
    }

    const docKind = detectDocumentKind(resolved);
    let content = '';
    let imageMeta: ImageFileMeta | null = null;
    let lastSavedHash = '';
    let eol: '\r\n' | '\n' = process.platform === 'win32' ? '\r\n' : '\n';

    if (docKind === 'image') {
      if (!fs.existsSync(resolved)) {
        throw new Error(`Image file not found: ${resolved}`);
      }
      const st = fs.statSync(resolved);
      imageMeta = {
        mimeType: inferImageMimeType(resolved),
        byteSize: st.size,
        mtimeMs: st.mtimeMs,
      };
      lastSavedHash = `${st.mtimeMs}:${st.size}`;
    } else if (fs.existsSync(resolved)) {
      content = fs.readFileSync(resolved, 'utf8');
      eol = detectEol(content);
      lastSavedHash = sha256(content);
    } else if (opts?.createIfMissing) {
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      const initialBody =
        docKind === 'plaintext'
          ? ''
          : `# ${path.basename(resolved, path.extname(resolved))}\n\n`;
      content = applyEol(initialBody, eol);
      atomicWriteFileSync(resolved, content);
      lastSavedHash = sha256(content);
      this.invalidateDirCache(path.dirname(resolved));
    } else {
      throw new Error(`File not found: ${resolved}`);
    }

    const now = new Date().toISOString();
    const doc: InternalDoc = {
      docId,
      docKind,
      imageMeta,
      filePath: resolved,
      title: path.basename(resolved),
      content,
      eol,
      revisionNum: 1,
      dirty: false,
      lastSavedHash,
      lastSavedContent: docKind === 'image' ? undefined : content,
      lastSavedAt: now,
      externalModified: false,
      diskConflict: null,
      diskConflictContent: null,
      revHistory: docKind !== 'image' && content.length <= 500_000 ? [{ rev: 'rev-1', content }] : [],
      updatedAt: now,
      selection: null,
      pendingProposal: null,
    };
    this.docs.set(docId, doc);
    session.activeDocId = docId;
    session.liveSelection = null;
    session.viewport =
      docKind === 'image'
        ? { fromLine: 1, toLine: 1, mode: 'image', updatedAt: now }
        : { fromLine: 1, toLine: 25, mode: this.settings.defaultMode, updatedAt: now };
    if (
      session.pendingBackgroundNotice &&
      isSameFsPath(session.pendingBackgroundNotice.filePath, resolved)
    ) {
      session.pendingBackgroundNotice = null;
    }
    if (isWithinRoot(path.dirname(resolved), session.workspaceRoot)) {
      session.currentDir = path.dirname(resolved);
    }
    this.pushRecent(resolved);
    this.watchDocumentFile(doc);
    this.writeSessionFocusFile(session, doc);
    this.persistDocNow(doc);
    this.emitSessionChange(session.sessionId);
    return this.toSnapshot(session, doc);
  }

  createFileInDir(params: {
    sessionId?: string;
    dirPath?: string;
    fileName: string;
    initialContent?: string;
  }): DocumentSnapshot {
    const session = this.ensureSession(params.sessionId);
    const dir = normalizeCanonicalPath(
      params.dirPath || session.currentDir || session.workspaceRoot
    );
    if (!isWithinRoot(dir, session.workspaceRoot)) {
      throw new Error(`新建位置必须在当前工作区（${session.workspaceRoot}）内`);
    }

    const trimmed = params.fileName.trim();
    if (!trimmed) {
      throw new Error('文件名不能为空');
    }
    const cleanName = EDITABLE_EXT_RE.test(trimmed) ? trimmed : `${trimmed}.md`;
    const portableErr = getPortableFilenameError(path.basename(cleanName));
    if (portableErr) {
      throw new Error(portableErr);
    }
    const targetPath = normalizeCanonicalPath(path.resolve(dir, cleanName));
    if (!isWithinRoot(targetPath, session.workspaceRoot)) {
      throw new Error(`文件名不能跳出当前工作区根目录（${session.workspaceRoot}）`);
    }
    assertEditableDocumentPath(targetPath, {}, false);
    if (fs.existsSync(targetPath)) {
      throw new Error(`文件已存在：${cleanName}（为避免误覆盖，请直接点击打开或换一个文件名）`);
    }

    const baseTitle = path.basename(cleanName, path.extname(cleanName));
    const eol: '\r\n' | '\n' = process.platform === 'win32' ? '\r\n' : '\n';
    const defaultBody = /\.txt$/i.test(cleanName) ? '' : `# ${baseTitle}\n\n`;
    const content = applyEol(params.initialContent ?? defaultBody, eol);
    atomicWriteFileSync(targetPath, content);
    this.invalidateDirCache(dir);
    return this.openFile(targetPath, { sessionId: session.sessionId, createIfMissing: false });
  }

  private isBroadSearchParentDir(dirPath: string): boolean {
    if (!dirPath) return true;
    const norm = normalizeCanonicalPath(dirPath);
    const parsedRoot = path.parse(norm).root;
    if (norm === parsedRoot || isSameFsPath(norm, parsedRoot)) return true;
    const home = os.homedir();
    if (home && isSameFsPath(norm, home)) return true;
    const tmp = os.tmpdir();
    if (tmp && isSameFsPath(norm, tmp)) return true;
    if (home) {
      const homeParent = path.dirname(normalizeCanonicalPath(home));
      if (homeParent && isSameFsPath(norm, homeParent)) return true;
    }
    return false;
  }

  private findMatchingWorkspaceFile(
    workspaceRoot: string,
    fileName: string,
    contentHash: string,
    contentHashLf?: string,
    options?: {
      maxDepth?: number;
      maxVisitedDirs?: number;
      deadlineMs?: number;
      allowDotDirs?: boolean;
      skipDirKeys?: ReadonlySet<string>;
    }
  ): string | null {
    const maxDepth = options?.maxDepth ?? 6;
    const maxVisitedDirs = options?.maxVisitedDirs ?? 800;
    const deadlineMs = options?.deadlineMs;
    const allowDotDirs = options?.allowDotDirs ?? true;
    const skipDirKeys = options?.skipDirKeys;

    const nfcTarget = fileName.normalize('NFC');
    const isCaseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
    const targetNameKey = isCaseInsensitive ? nfcTarget.toLowerCase() : nfcTarget;
    const matchesFileName = (candidateBase: string): boolean => {
      const nfcCand = candidateBase.normalize('NFC');
      return (isCaseInsensitive ? nfcCand.toLowerCase() : nfcCand) === targetNameKey;
    };
    const matchesDiskHash = (rawText: string): boolean => {
      if (sha256(rawText) === contentHash) return true;
      if (contentHashLf && sha256(rawText.replace(/\r\n/g, '\n')) === contentHashLf) return true;
      return false;
    };

    for (const r of this.recentFiles) {
      if (matchesFileName(path.basename(r)) && isWithinRoot(r, workspaceRoot) && fs.existsSync(r)) {
        try {
          if (matchesDiskHash(fs.readFileSync(r, 'utf8'))) {
            return normalizeCanonicalPath(r);
          }
        } catch {
          // ignore
        }
      }
    }

    if (!workspaceRoot || !fs.existsSync(workspaceRoot)) return null;

    let visitedDirs = 0;
    const seenRealDirs = new Set<string>();
    const queue: Array<{ dir: string; depth: number }> = [{ dir: workspaceRoot, depth: 0 }];
    while (queue.length > 0 && visitedDirs < maxVisitedDirs) {
      if (deadlineMs !== undefined && visitedDirs % 32 === 0 && Date.now() > deadlineMs) {
        break;
      }
      const item = queue.shift()!;
      let realKey = pathComparisonKey(item.dir);
      try {
        realKey = pathComparisonKey(fs.realpathSync(item.dir));
      } catch {
        // ignore
      }
      if (seenRealDirs.has(realKey)) continue;
      if (item.depth > 0 && skipDirKeys?.has(realKey)) continue;
      seenRealDirs.add(realKey);
      visitedDirs += 1;

      try {
        const entries = fs.readdirSync(item.dir, { withFileTypes: true });
        for (const ent of entries) {
          if (IGNORED_DIRS.has(ent.name)) continue;
          const full = path.join(item.dir, ent.name);
          const kind = resolveDirentKind(full, ent);
          if (kind === 'file' && !ent.name.startsWith('.') && matchesFileName(ent.name)) {
            try {
              if (matchesDiskHash(fs.readFileSync(full, 'utf8'))) {
                return normalizeCanonicalPath(full);
              }
            } catch {
              // ignore
            }
          } else if (
            kind === 'directory' &&
            item.depth < maxDepth &&
            (allowDotDirs ? isAllowedTraversableDirName(ent.name) : !ent.name.startsWith('.'))
          ) {
            queue.push({ dir: full, depth: item.depth + 1 });
          }
        }
      } catch {
        // ignore unreadable dir
      }
    }
    return null;
  }

  private findMatchingFileInSiblingAndStandardDirs(
    baseWorkspaces: string[],
    alreadySearchedKeys: Set<string>,
    fileName: string,
    contentHash: string,
    contentHashLf: string
  ): string | null {
    const deadlineMs = Date.now() + 2000;
    const homeDir = os.homedir();

    // 1. Shallow check of standard user drop folders (`~/Downloads`, `~/Desktop`)
    const quickUserDirs = homeDir
      ? [path.join(homeDir, 'Downloads'), path.join(homeDir, 'Desktop')]
      : [];
    for (const qd of quickUserDirs) {
      if (Date.now() > deadlineMs) return null;
      if (!fs.existsSync(qd)) continue;
      const key = pathComparisonKey(qd);
      if (alreadySearchedKeys.has(key)) continue;
      alreadySearchedKeys.add(key);
      const hit = this.findMatchingWorkspaceFile(qd, fileName, contentHash, contentHashLf, {
        maxDepth: 2,
        maxVisitedDirs: 120,
        deadlineMs,
        allowDotDirs: false,
      });
      if (hit) return hit;
    }

    // 2. Collect safe parent containers of active/known workspaces (e.g. `~/Documents` when workspace is `~/Documents/Root`),
    //    plus standard `~/Documents` if not already included.
    const parentContainers: string[] = [];
    const seenParentKeys = new Set<string>();
    const pushParentContainer = (dir: string) => {
      if (!dir || this.isBroadSearchParentDir(dir) || !fs.existsSync(dir)) return;
      const canon = normalizeCanonicalPath(dir);
      const key = pathComparisonKey(canon);
      if (seenParentKeys.has(key)) return;
      seenParentKeys.add(key);
      parentContainers.push(canon);
    };
    for (const ws of baseWorkspaces) {
      if (!ws) continue;
      pushParentContainer(path.dirname(normalizeCanonicalPath(ws)));
    }
    if (homeDir) {
      pushParentContainer(path.join(homeDir, 'Documents'));
    }

    // Enumerate direct files in each parent container first, then collect sibling folders for fair 2-wave search
    const siblingDirs: string[] = [];
    const seenSiblingKeys = new Set<string>(alreadySearchedKeys);
    for (const parentDir of parentContainers) {
      if (Date.now() > deadlineMs) return null;
      const directHit = this.findMatchingWorkspaceFile(
        parentDir,
        fileName,
        contentHash,
        contentHashLf,
        {
          maxDepth: 0,
          maxVisitedDirs: 1,
          deadlineMs,
          allowDotDirs: false,
        }
      );
      if (directHit) return directHit;

      try {
        const entries = fs.readdirSync(parentDir, { withFileTypes: true });
        for (const ent of entries) {
          if (ent.name.startsWith('.') || IGNORED_DIRS.has(ent.name)) continue;
          const full = path.join(parentDir, ent.name);
          if (resolveDirentKind(full, ent) !== 'directory') continue;
          const canon = normalizeCanonicalPath(full);
          const key = pathComparisonKey(canon);
          if (seenSiblingKeys.has(key)) continue;
          seenSiblingKeys.add(key);
          siblingDirs.push(canon);
        }
      } catch {
        // ignore unreadable parent container
      }
    }

    // Wave 1: fast shallow scan across ALL sibling workspaces (`depth <= 2`, `<= 80` dirs each)
    for (const sib of siblingDirs) {
      if (Date.now() > deadlineMs) return null;
      const hit = this.findMatchingWorkspaceFile(sib, fileName, contentHash, contentHashLf, {
        maxDepth: 2,
        maxVisitedDirs: 80,
        deadlineMs,
        allowDotDirs: false,
        skipDirKeys: alreadySearchedKeys,
      });
      if (hit) return hit;
    }

    // Wave 2: deeper scan across sibling workspaces (`depth <= 6`, `<= 1200` dirs each) for nested article archives
    for (const sib of siblingDirs) {
      if (Date.now() > deadlineMs) return null;
      const hit = this.findMatchingWorkspaceFile(sib, fileName, contentHash, contentHashLf, {
        maxDepth: 6,
        maxVisitedDirs: 1200,
        deadlineMs,
        allowDotDirs: false,
        skipDirKeys: alreadySearchedKeys,
      });
      if (hit) return hit;
    }

    return null;
  }

  mountVirtualHostFile(params: {
    sessionId?: string;
    resourceUri: string;
    name: string;
    content: string;
  }): DocumentSnapshot {
    this.flushAllDirtyToDisk();
    const session = this.ensureSession(params.sessionId);
    const contentHash = sha256(params.content);
    const contentHashLf = sha256(params.content.replace(/\r\n/g, '\n'));
    const artifactDir = this.resolveSessionArtifactDir(session.sessionId);
    const globalSkillDirs = [
      path.join(os.homedir(), '.agents', 'skills'),
      path.join(os.homedir(), '.gemini', 'config', 'skills'),
      path.join(os.homedir(), '.gemini', 'config', 'plugins'),
    ];
    const searchedRootKeys = new Set<string>();
    const markSearched = (dir: string | null | undefined) => {
      if (dir) searchedRootKeys.add(pathComparisonKey(dir));
    };

    markSearched(session.workspaceRoot);
    let matchedLocal =
      this.findMatchingWorkspaceFile(session.workspaceRoot, params.name, contentHash, contentHashLf) ??
      (artifactDir
        ? (markSearched(artifactDir),
          this.findMatchingWorkspaceFile(artifactDir, params.name, contentHash, contentHashLf))
        : null);

    if (!matchedLocal) {
      const nfcTarget = params.name.normalize('NFC');
      const isCaseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
      const targetKey = isCaseInsensitive ? nfcTarget.toLowerCase() : nfcTarget;
      for (const extFile of [...(session.externalGrantedFiles ?? []), ...this.recentFiles]) {
        const baseNfc = path.basename(extFile).normalize('NFC');
        const baseKey = isCaseInsensitive ? baseNfc.toLowerCase() : baseNfc;
        if (baseKey === targetKey && fs.existsSync(extFile)) {
          try {
            const diskRaw = fs.readFileSync(extFile, 'utf8');
            if (
              sha256(diskRaw) === contentHash ||
              sha256(diskRaw.replace(/\r\n/g, '\n')) === contentHashLf
            ) {
              matchedLocal = normalizeCanonicalPath(extFile);
              break;
            }
          } catch {
            // ignore
          }
        }
      }
    }

    const knownRoots = this.conversationBridge.getKnownWorkspaceRoots();
    if (!matchedLocal) {
      for (const knownRoot of knownRoots) {
        if (isSameFsPath(knownRoot, session.workspaceRoot)) continue;
        markSearched(knownRoot);
        matchedLocal = this.findMatchingWorkspaceFile(
          knownRoot,
          params.name,
          contentHash,
          contentHashLf
        );
        if (matchedLocal) break;
      }
    }

    if (!matchedLocal) {
      for (const gd of globalSkillDirs) {
        markSearched(gd);
        matchedLocal = this.findMatchingWorkspaceFile(gd, params.name, contentHash, contentHashLf);
        if (matchedLocal) break;
      }
    }

    if (!matchedLocal) {
      matchedLocal = this.findMatchingFileInSiblingAndStandardDirs(
        [session.workspaceRoot, ...knownRoots],
        searchedRootKeys,
        params.name,
        contentHash,
        contentHashLf
      );
    }

    if (matchedLocal) {
      const snap = this.openFile(matchedLocal, {
        sessionId: session.sessionId,
        allowOutsideWorkspace: true,
      });
      const localDoc = this.docs.get(snap.docId);
      if (localDoc) {
        localDoc.hostResourceUri = params.resourceUri;
        localDoc.lastMountedHostHash = contentHash;
        return this.toSnapshot(session, localDoc);
      }
      return snap;
    }

    const docId = 'host_' + sha256(params.resourceUri).slice(0, 16);
    const existing = this.docs.get(docId);
    if (existing) {
      // Idempotent remount: only update buffer if host provided genuinely newer external content (not the old pre-edit snapshot!)
      if (
        !existing.dirty &&
        contentHash !== existing.lastSavedHash &&
        contentHash !== existing.lastMountedHostHash
      ) {
        existing.content = params.content;
        existing.eol = detectEol(params.content);
        existing.lastSavedHash = contentHash;
        existing.lastSavedContent = params.content;
        existing.lastMountedHostHash = contentHash;
        existing.revisionNum += 1;
        existing.updatedAt = new Date().toISOString();
      }
      session.activeDocId = docId;
      this.writeSessionFocusFile(session, existing);
      this.schedulePersistMeta();
      this.emitSessionChange(session.sessionId);
      return this.toSnapshot(session, existing);
    }

    const now = new Date().toISOString();
    const doc: InternalDoc = {
      docId,
      filePath: params.resourceUri,
      hostResourceUri: params.resourceUri,
      lastMountedHostHash: contentHash,
      title: params.name || '未命名.md',
      content: params.content,
      eol: detectEol(params.content),
      revisionNum: 1,
      dirty: false,
      lastSavedHash: contentHash,
      lastSavedContent: params.content,
      lastSavedAt: now,
      externalModified: false,
      diskConflict: null,
      diskConflictContent: null,
      revHistory:
        params.content.length <= 500_000 ? [{ rev: 'rev-1', content: params.content }] : [],
      updatedAt: now,
      selection: null,
      pendingProposal: null,
    };
    this.docs.set(docId, doc);
    session.activeDocId = docId;
    session.liveSelection = null;
    this.writeSessionFocusFile(session, doc);
    this.schedulePersistMeta();
    this.emitSessionChange(session.sessionId);
    return this.toSnapshot(session, doc);
  }

  saveCopy(docId: string | undefined, targetPathInput: string, sessionId?: string): DocumentSnapshot {
    this.flushAllDirtyToDisk();
    const session = this.ensureSession(sessionId);
    const doc = docId
      ? this.docs.get(docId)
      : session.activeDocId
        ? this.docs.get(session.activeDocId)
        : undefined;
    if (!doc) {
      throw new Error('No active document to copy');
    }
    const trimmed = targetPathInput.trim();
    if (!trimmed) {
      throw new Error('Target path cannot be empty');
    }
    const isOpaqueHostOnly = doc.filePath.startsWith('antigravity-file://');
    const baseDir = isOpaqueHostOnly ? session.currentDir : path.dirname(doc.filePath);
    const resolvedRaw = path.isAbsolute(trimmed) ? trimmed : path.resolve(baseDir, trimmed);
    const withExt = EDITABLE_EXT_RE.test(resolvedRaw) ? resolvedRaw : `${resolvedRaw}.md`;
    const portableErr = getPortableFilenameError(path.basename(withExt));
    if (portableErr) {
      throw new Error(portableErr);
    }
    const resolved = normalizeCanonicalPath(withExt);
    assertEditableDocumentPath(resolved);

    const insideWorkspace = isWithinRoot(resolved, session.workspaceRoot);
    const sameDirAsGrantedExternal =
      !isOpaqueHostOnly &&
      Boolean(session.externalGrantedFiles?.some((p) => isSameFsPath(p, doc.filePath))) &&
      isSameFsPath(path.dirname(resolved), path.dirname(doc.filePath));

    if (!insideWorkspace && !sameDirAsGrantedExternal) {
      throw new Error(`副本路径必须位于当前工作区（${session.workspaceRoot}）或当前外部文档同级目录内`);
    }

    const encoded = applyEol(doc.content, doc.eol ?? '\n');
    atomicWriteFileSync(resolved, encoded);
    this.invalidateDirCache(path.dirname(resolved));
    return this.openFile(resolved, {
      sessionId: session.sessionId,
      createIfMissing: false,
      allowOutsideWorkspace: sameDirAsGrantedExternal,
    });
  }

  private pushRecent(resolved: string): void {
    this.recentFiles = [
      resolved,
      ...this.recentFiles.filter((p) => !isSameFsPath(p, resolved)),
    ].slice(0, 30);
  }

  private recordRevisionBase(doc: InternalDoc): void {
    // Keep up to 20 recent revision bases (for documents <= 500KB) so concurrent UI/Agent edits 3-way merge cleanly
    if (doc.content.length > 500_000) return;
    const rev = `rev-${doc.revisionNum}`;
    const hist = doc.revHistory ?? [];
    if (hist.length > 0 && hist[hist.length - 1].rev === rev) {
      hist[hist.length - 1] = { rev, content: doc.content };
      doc.revHistory = hist;
      return;
    }
    doc.revHistory = [...hist.slice(-19), { rev, content: doc.content }];
  }

  private scheduleAutoSave(doc: InternalDoc): void {
    if (doc.diskConflict) return; // Paused while awaiting user conflict resolution
    const existingTimer = this.autoSaveTimers.get(doc.docId);
    if (existingTimer) clearTimeout(existingTimer);

    const timer = setTimeout(() => {
      this.autoSaveTimers.delete(doc.docId);
      this.flushDocToDisk(doc.docId);
    }, this.autoSaveDelayMs);
    this.autoSaveTimers.set(doc.docId, timer);
  }

  private flushDocToDisk(docId: string, forceOverwriteConflict = false): boolean {
    const timer = this.autoSaveTimers.get(docId);
    if (timer) {
      clearTimeout(timer);
      this.autoSaveTimers.delete(docId);
    }
    const doc = this.docs.get(docId);
    if (!doc) return false;
    if (doc.docKind === 'image' || OPENABLE_IMAGE_EXT_RE.test(doc.filePath)) {
      doc.dirty = false;
      return false;
    }
    if (doc.diskConflict && !forceOverwriteConflict) {
      return false;
    }

    const targetEol = doc.eol ?? '\n';
    const candidateDiskContent = applyEol(doc.content, targetEol);
    if (!doc.dirty && sha256(candidateDiskContent) === doc.lastSavedHash) {
      return false;
    }

    const isOpaqueHostOnly = doc.filePath.startsWith('antigravity-file://');
    if (!isOpaqueHostOnly && fs.existsSync(doc.filePath) && !forceOverwriteConflict) {
      const currentDiskRaw = fs.readFileSync(doc.filePath, 'utf8');
      const currentDiskHash = sha256(currentDiskRaw);
      if (currentDiskHash !== doc.lastSavedHash) {
        // Legacy draft without `lastSavedContent` cannot safely compute a 3-way base -> pause for explicit choice!
        const mergeRes =
          doc.lastSavedContent !== undefined
            ? mergeThreeWay(doc.lastSavedContent, doc.content, currentDiskRaw)
            : ({
                ok: false,
                reason:
                  '检测到旧版未落盘草稿与当前磁盘文件内容不一致，已暂停自动覆盖请手动选择保留版本',
              } as const);
        if (mergeRes.ok) {
          doc.eol = detectEol(currentDiskRaw);
          doc.content = mergeRes.merged;
          doc.revisionNum += 1;
          doc.lastAiEdit = null;
          this.aiUndoBuffers.delete(doc.docId);
          this.recordRevisionBase(doc);
          doc.externalModified = false;
          doc.diskConflict = null;
          doc.diskConflictContent = null;
        } else {
          // Overlapping edit on same lines (or missing legacy base): PAUSE auto-save to protect both versions!
          const now = new Date().toISOString();
          doc.externalModified = true;
          doc.diskConflict = {
            detectedAt: now,
            diskHash: currentDiskHash,
            message: mergeRes.reason,
          };
          doc.diskConflictContent = currentDiskRaw;
          doc.updatedAt = now;
          this.persistDocNow(doc);
          this.emitDocChange(docId);
          return false;
        }
      }
    }

    const finalEncoded = applyEol(doc.content, doc.eol ?? '\n');
    if (!isOpaqueHostOnly) {
      atomicWriteFileSync(doc.filePath, finalEncoded);
    }
    doc.lastSavedHash = sha256(finalEncoded);
    doc.lastSavedContent = finalEncoded;
    doc.dirty = false;
    doc.externalModified = false;
    doc.diskConflict = null;
    doc.diskConflictContent = null;
    doc.lastSavedAt = new Date().toISOString();
    doc.updatedAt = doc.lastSavedAt;
    if (!isOpaqueHostOnly) {
      this.persistDocNow(doc);
    }
    this.emitDocChange(docId);
    return true;
  }

  resolveDiskConflict(
    docId: string,
    resolution: 'keep_local' | 'load_disk',
    sessionId?: string
  ): DocumentSnapshot {
    const session = this.ensureSession(sessionId);
    const doc = this.docs.get(docId);
    if (!doc) {
      throw new Error('冲突文档不存在或已关闭，请刷新当前视图');
    }

    if (resolution === 'keep_local') {
      // Back up the discarded disk version into draftsDir before overwriting
      if (!doc.filePath.startsWith('antigravity-file://') && fs.existsSync(doc.filePath)) {
        try {
          const diskRaw = fs.readFileSync(doc.filePath, 'utf8');
          atomicWriteFileSync(
            path.join(this.draftsDir, `conflict_disk_${doc.docId}_${Date.now()}.md`),
            diskRaw
          );
        } catch {
          // ignore backup error
        }
      }
      doc.diskConflict = null;
      doc.diskConflictContent = null;
      doc.externalModified = false;
      doc.dirty = true;
      this.flushDocToDisk(doc.docId, true);
      return this.toSnapshot(session, doc);
    }

    // `load_disk`: back up discarded local buffer into draftsDir, then adopt the external disk file cleanly
    try {
      atomicWriteFileSync(
        path.join(this.draftsDir, `conflict_local_${doc.docId}_${Date.now()}.md`),
        doc.content
      );
    } catch {
      // ignore backup error
    }
    if (!doc.filePath.startsWith('antigravity-file://') && fs.existsSync(doc.filePath)) {
      const diskRaw = fs.readFileSync(doc.filePath, 'utf8');
      doc.eol = detectEol(diskRaw);
      doc.content = diskRaw;
      doc.lastSavedHash = sha256(diskRaw);
      doc.lastSavedContent = diskRaw;
      doc.revisionNum += 1;
      doc.lastAiEdit = null;
      this.aiUndoBuffers.delete(doc.docId);
      this.recordRevisionBase(doc);
      doc.dirty = false;
      doc.externalModified = false;
      doc.diskConflict = null;
      doc.diskConflictContent = null;
      doc.updatedAt = new Date().toISOString();
      this.persistDocNow(doc);
      this.emitDocChange(doc.docId);
    }
    return this.toSnapshot(session, doc);
  }

  flushAllDirtyToDisk(): void {
    for (const [docId, timer] of this.autoSaveTimers.entries()) {
      clearTimeout(timer);
      this.autoSaveTimers.delete(docId);
      this.flushDocToDisk(docId);
    }
    for (const doc of this.docs.values()) {
      if (doc.dirty && !doc.diskConflict) {
        this.flushDocToDisk(doc.docId);
      } else if (this.persistDocTimers.has(doc.docId)) {
        this.persistDocNow(doc);
      }
    }
    if (this.persistMetaTimer) {
      this.persistMetaNow();
    }
  }

  private resetInjectedSelectionTrack(sessionId: string): void {
    try {
      const injectedTrackPath = path.join(this.focusDir, `${sessionId}.injected.json`);
      atomicWriteFileSync(injectedTrackPath, JSON.stringify({ lastHash: null, sameCount: 0 }));
    } catch {
      // ignore
    }
  }

  syncFromUi(params: {
    sessionId?: string;
    clientId?: string;
    docId: string;
    content?: string;
    expectedRevision?: string;
    selection?: SelectionInfo | null;
    viewport?: ViewportInfo | null;
    isUserTyping?: boolean;
    nativeContextActive?: boolean;
    forceSelectionInject?: boolean;
    pendingDirective?: PendingHookDirective | null;
  }): {
    accepted: boolean;
    conflict: boolean;
    revision: string;
    dirty: boolean;
    snapshot: DocumentSnapshot;
  } {
    const session = this.ensureSession(params.sessionId);
    if (params.nativeContextActive !== undefined) {
      session.nativeContextActive = params.nativeContextActive;
    }
    if (params.viewport !== undefined) {
      session.viewport = params.viewport;
    }
    if (params.isUserTyping) {
      session.lastUserTypingAtMs = Date.now();
    }
    if (params.forceSelectionInject) {
      this.resetInjectedSelectionTrack(session.sessionId);
    }

    // Strict docId lookup: NEVER fall back to `session.activeDocId` on unknown/stale `docId`!
    const doc = this.docs.get(params.docId);
    if (!doc) {
      this.writeSessionFocusFile(session, null);
      const fallbackSnap = this.getSnapshot(session.sessionId);
      return {
        accepted: false,
        conflict: true,
        revision: fallbackSnap.revision,
        dirty: fallbackSnap.dirty,
        snapshot: fallbackSnap,
      };
    }

    const currentRev = `rev-${doc.revisionNum}`;

    const emitDirectiveIfPresent = (activeRev: string) => {
      if (!params.pendingDirective) return;
      const sanitized = this.sanitizePendingDirective(
        params.pendingDirective,
        session.sessionId,
        activeRev
      );
      if (sanitized) {
        this.writeClaimableDirectiveFile(session, doc, sanitized);
      }
    };

    const makeSuccessResult = () => {
      const finalRev = `rev-${doc.revisionNum}`;
      const finalDirty = doc.dirty;
      let cachedSnap: DocumentSnapshot | undefined;
      return {
        accepted: true,
        conflict: false,
        revision: finalRev,
        dirty: finalDirty,
        get snapshot(): DocumentSnapshot {
          if (!cachedSnap) {
            cachedSnap = this_store.toSnapshot(session, doc);
          }
          return cachedSnap;
        },
      };
    };
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const this_store = this;

    // Fast path: selection-only / directive-only sync (no full-document content string sent over wire)
    if (params.content === undefined) {
      if (params.selection !== undefined) {
        session.liveSelection = params.selection;
        session.selectionUpdatedAt = new Date().toISOString();
        doc.selection = params.selection;
      }
      this.writeSessionFocusFile(session, doc);
      emitDirectiveIfPresent(currentRev);
      if (params.pendingDirective?.kind === 'refined_document' && doc.dirty && !doc.diskConflict) {
        this.flushAllDirtyToDisk();
      }
      return makeSuccessResult();
    }

    const incomingLf = params.content.replace(/\r\n/g, '\n');
    const currentLf = doc.content.replace(/\r\n/g, '\n');

    if (params.expectedRevision && params.expectedRevision !== currentRev) {
      if (incomingLf !== currentLf) {
        // Attempt 3-way merge against revision history if available so in-flight typing + external/Agent edit both survive!
        const baseEntry = doc.revHistory?.find((h) => h.rev === params.expectedRevision);
        if (baseEntry) {
          const merged = mergeThreeWay(baseEntry.content, incomingLf, currentLf);
          if (merged.ok) {
            doc.content = applyEol(merged.merged, doc.eol ?? '\n');
            doc.revisionNum += 1;
            doc.lastAiEdit = null;
            this.aiUndoBuffers.delete(doc.docId);
            this.recordRevisionBase(doc);
            doc.dirty = sha256(doc.content) !== doc.lastSavedHash;
            doc.updatedAt = new Date().toISOString();
            if (params.selection !== undefined) {
              session.liveSelection = params.selection;
              session.selectionUpdatedAt = doc.updatedAt;
              doc.selection = params.selection;
            }
            this.writeSessionFocusFile(session, doc);
            emitDirectiveIfPresent(`rev-${doc.revisionNum}`);
            if (doc.dirty && !doc.diskConflict) {
              this.scheduleAutoSave(doc);
            }
            this.schedulePersistDoc(doc);
            this.emitDocChange(doc.docId);
            const snap = this.toSnapshot(session, doc);
            return {
              accepted: true,
              conflict: true,
              revision: snap.revision,
              dirty: snap.dirty,
              snapshot: snap,
            };
          }
        }
        // Even when content sync is rejected due to revision conflict, ALWAYS persist the user's fresh live selection (`P1-3`)!
        if (params.selection !== undefined) {
          session.liveSelection = params.selection;
          session.selectionUpdatedAt = new Date().toISOString();
          doc.selection = params.selection;
          this.writeSessionFocusFile(session, doc);
        }
        emitDirectiveIfPresent(currentRev);
        const snap = this.toSnapshot(session, doc);
        return {
          accepted: false,
          conflict: true,
          revision: snap.revision,
          dirty: snap.dirty,
          snapshot: snap,
        };
      }
    }

    let changed = false;
    if (incomingLf !== currentLf) {
      this.recordRevisionBase(doc);
      doc.content = applyEol(incomingLf, doc.eol ?? '\n');
      doc.revisionNum += 1;
      doc.lastAiEdit = null;
      this.aiUndoBuffers.delete(doc.docId);
      this.recordRevisionBase(doc);
      doc.dirty = sha256(doc.content) !== doc.lastSavedHash;
      doc.updatedAt = new Date().toISOString();
      changed = true;
    }

    if (params.selection !== undefined) {
      session.liveSelection = params.selection;
      session.selectionUpdatedAt = new Date().toISOString();
      doc.selection = params.selection;
    }

    this.writeSessionFocusFile(session, doc);
    emitDirectiveIfPresent(`rev-${doc.revisionNum}`);

    if (params.pendingDirective?.kind === 'refined_document' && doc.dirty && !doc.diskConflict) {
      this.flushAllDirtyToDisk();
    } else if (changed && doc.dirty && !doc.diskConflict) {
      this.scheduleAutoSave(doc);
    }
    if (changed) {
      this.schedulePersistDoc(doc);
      this.emitDocChange(doc.docId, params.clientId);
    }
    return makeSuccessResult();
  }

  addPinnedQuote(params: {
    sessionId?: string;
    selection?: SelectionInfo;
    nativeContextActive?: boolean;
  }): DocumentSnapshot {
    const session = this.ensureSession(params.sessionId);
    if (params.nativeContextActive !== undefined) {
      session.nativeContextActive = params.nativeContextActive;
    }
    const doc = session.activeDocId ? (this.docs.get(session.activeDocId) ?? null) : null;
    const sel = params.selection ?? session.liveSelection ?? doc?.selection ?? null;
    if (!doc || !sel || sel.isEmpty || !sel.text.trim()) {
      return this.toSnapshot(session, doc);
    }

    const cleanText = sel.text.trim();
    const duplicate = session.pinnedQuotes.some(
      (q) =>
        isSameFsPath(q.filePath ?? '', doc.filePath) &&
        q.fromLine === sel.fromLine &&
        q.toLine === sel.toLine &&
        q.text === cleanText
    );
    if (duplicate) {
      return this.toSnapshot(session, doc);
    }

    const nextIndex = session.pinnedQuotes.length + 1;
    const quote: PinnedQuote = {
      id: `pin_${Date.now().toString(36)}_${nextIndex}`,
      index: nextIndex,
      filePath: doc.filePath,
      docTitle: doc.title,
      text: cleanText,
      fromLine: sel.fromLine,
      toLine: sel.toLine,
      revision: `rev-${doc.revisionNum}`,
      createdAt: new Date().toISOString(),
    };
    session.pinnedQuotes = [...session.pinnedQuotes, quote];
    this.writeSessionFocusFile(session, doc);
    this.schedulePersistMeta();
    this.emitSessionChange(session.sessionId);
    return this.toSnapshot(session, doc);
  }

  removePinnedQuote(
    pinId: string,
    sessionId?: string,
    nativeContextActive?: boolean
  ): DocumentSnapshot {
    const session = this.ensureSession(sessionId);
    if (nativeContextActive !== undefined) {
      session.nativeContextActive = nativeContextActive;
    }
    session.pinnedQuotes = session.pinnedQuotes
      .filter((q) => q.id !== pinId)
      .map((q, idx) => ({ ...q, index: idx + 1 }));
    const doc = session.activeDocId ? (this.docs.get(session.activeDocId) ?? null) : null;
    this.writeSessionFocusFile(session, doc);
    this.schedulePersistMeta();
    this.emitSessionChange(session.sessionId);
    return this.toSnapshot(session, doc);
  }

  clearPinnedQuotes(sessionId?: string, nativeContextActive?: boolean): DocumentSnapshot {
    const session = this.ensureSession(sessionId);
    if (nativeContextActive !== undefined) {
      session.nativeContextActive = nativeContextActive;
    }
    session.pinnedQuotes = [];
    const doc = session.activeDocId ? (this.docs.get(session.activeDocId) ?? null) : null;
    this.writeSessionFocusFile(session, doc);
    this.schedulePersistMeta();
    this.emitSessionChange(session.sessionId);
    return this.toSnapshot(session, doc);
  }

  private sanitizeSettingsPatch(raw: Partial<AmarkSettings> | Record<string, unknown>): Partial<AmarkSettings> {
    const clean: Partial<AmarkSettings> = {};
    if (raw.locale === 'zh-CN' || raw.locale === 'en' || raw.locale === 'ja' || raw.locale === 'ko') {
      clean.locale = raw.locale;
    }
    if (raw.themeMode === 'system' || raw.themeMode === 'light' || raw.themeMode === 'dark') {
      clean.themeMode = raw.themeMode;
    }
    if (raw.skinPreset === 'meadow-inkstone' || raw.skinPreset === 'forest-night') {
      clean.skinPreset = raw.skinPreset;
    }
    if (
      raw.cjkTemplateId === 'vmark-default' ||
      raw.cjkTemplateId === 'light-novel-corner' ||
      raw.cjkTemplateId === 'clean-no-space' ||
      raw.cjkTemplateId === 'english-prose' ||
      raw.cjkTemplateId === 'ja-standard' ||
      raw.cjkTemplateId === 'ja-novel'
    ) {
      clean.cjkTemplateId = raw.cjkTemplateId;
    }
    if (typeof raw.cjkVisualSpacing === 'boolean') {
      clean.cjkVisualSpacing = raw.cjkVisualSpacing;
    }
    if (raw.editorFontSize === 'sm' || raw.editorFontSize === 'md' || raw.editorFontSize === 'lg') {
      clean.editorFontSize = raw.editorFontSize;
    }
    if (raw.defaultMode === 'wysiwyg' || raw.defaultMode === 'source') {
      clean.defaultMode = raw.defaultMode;
    }
    if (typeof raw.deAiPrompt === 'string') {
      clean.deAiPrompt = raw.deAiPrompt.slice(0, 4000);
    }
    if (typeof raw.expandPrompt === 'string') {
      clean.expandPrompt = raw.expandPrompt.slice(0, 4000);
    }
    if (
      raw.reformatPresetId === 'unicode-plain' ||
      raw.reformatPresetId === 'markdown-repair' ||
      raw.reformatPresetId === 'obsidian-syntax'
    ) {
      clean.reformatPresetId = raw.reformatPresetId;
    }
    if (typeof raw.translateGlossary === 'string') {
      clean.translateGlossary = raw.translateGlossary.slice(0, 8000);
    }
    return clean;
  }

  updateSettings(patch: Partial<AmarkSettings>, sessionId?: string): DocumentSnapshot {
    const session = this.ensureSession(sessionId);
    const sanitized = this.sanitizeSettingsPatch(patch);
    this.settings = {
      ...this.settings,
      ...sanitized,
    };
    this.persistMetaNow();
    for (const [sid, sess] of this.sessions.entries()) {
      if (sanitized.locale !== undefined) {
        const activeDoc = sess.activeDocId ? (this.docs.get(sess.activeDocId) ?? null) : null;
        this.writeSessionFocusFile(sess, activeDoc);
      }
      this.emitSessionChange(sid);
    }
    const doc = session.activeDocId ? (this.docs.get(session.activeDocId) ?? null) : null;
    return this.toSnapshot(session, doc);
  }

  queueGlobalHandoff(params: {
    sessionId?: string;
    promptPrefix: string;
    selection: SelectionInfo;
    pendingDirective?: PendingHookDirective | null;
  }): DocumentSnapshot {
    this.flushAllDirtyToDisk();
    const session = this.ensureSession(params.sessionId);
    const doc = session.activeDocId ? (this.docs.get(session.activeDocId) ?? null) : null;
    const isFullDocRefine = params.pendingDirective?.kind === 'refined_document';
    if (!doc || (!isFullDocRefine && !params.selection.text.trim())) {
      return this.toSnapshot(session, doc);
    }

    const sanitizedDirective = this.sanitizePendingDirective(
      params.pendingDirective,
      session.sessionId,
      `rev-${doc.revisionNum}`
    );
    const originSid = session.sessionId !== DEFAULT_SESSION_ID ? session.sessionId : null;
    const excludedSessionIds = this.collectExistingConversationIds(originSid);
    const handoff: GlobalChatHandoff = {
      id: `handoff_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      filePath: doc.filePath.startsWith('antigravity-file://') ? null : doc.filePath,
      docTitle: doc.title,
      workspaceRoot: session.workspaceRoot,
      revision: `rev-${doc.revisionNum}`,
      selectedText: params.selection.text.trim(),
      fromLine: params.selection.fromLine,
      toLine: params.selection.toLine,
      promptPrefix: params.promptPrefix.trim(),
      ...(sanitizedDirective ? { pendingDirective: sanitizedDirective } : {}),
      originSessionId: originSid,
      preferNewSession: true,
      excludedSessionIds,
      createdAt: new Date().toISOString(),
    };
    this.pendingGlobalHandoff = handoff;
    atomicWriteFileSyncCrossPlatform(
      path.join(this.focusDir, '_global_handoff.json'),
      JSON.stringify(handoff, null, 2)
    );
    this.emitSessionChange(session.sessionId);
    return this.toSnapshot(session, doc);
  }

  clearGlobalHandoff(sessionId?: string): DocumentSnapshot {
    const session = this.ensureSession(sessionId);
    this.pendingGlobalHandoff = null;
    const handoffPath = path.join(this.focusDir, '_global_handoff.json');
    if (fs.existsSync(handoffPath)) {
      try {
        fs.unlinkSync(handoffPath);
      } catch {
        // ignore
      }
    }
    this.emitSessionChange(session.sessionId);
    const doc = session.activeDocId ? (this.docs.get(session.activeDocId) ?? null) : null;
    return this.toSnapshot(session, doc);
  }

  saveDocument(docId?: string, saveAsPath?: string, sessionId?: string): DocumentSnapshot {
    const session = this.ensureSession(sessionId);
    if (saveAsPath) {
      return this.saveCopy(docId, saveAsPath, session.sessionId);
    }
    const doc = docId
      ? this.docs.get(docId)
      : session.activeDocId
        ? this.docs.get(session.activeDocId)
        : undefined;
    if (!doc) {
      throw new Error('No active document to save');
    }
    this.flushDocToDisk(doc.docId);
    return this.toSnapshot(session, doc);
  }

  applyAgentEdit(input: AgentEditInput): AgentEditResult {
    const session = this.ensureSession(input.sessionId);
    if (input.filePath) {
      try {
        this.openFile(input.filePath, {
          sessionId: session.sessionId,
          createIfMissing: false,
          allowOutsideWorkspace: true,
        });
      } catch (err) {
        const active = session.activeDocId ? this.docs.get(session.activeDocId) : undefined;
        return {
          ok: false,
          code: 'FILE_ERROR',
          message: err instanceof Error ? err.message : String(err),
          current_revision: active ? `rev-${active.revisionNum}` : 'rev-0',
          dirty: active?.dirty ?? false,
        };
      }
    }

    const doc = session.activeDocId ? (this.docs.get(session.activeDocId) ?? null) : null;
    if (!doc) {
      return {
        ok: false,
        code: 'NO_ACTIVE_DOCUMENT',
        message: 'No document is currently open in Amark. Pass `filePath` to amark_open or amark_edit.',
        current_revision: 'rev-0',
        dirty: false,
      };
    }

    const currentRev = `rev-${doc.revisionNum}`;
    if (input.expectedRevision && input.expectedRevision !== currentRev) {
      return {
        ok: false,
        code: 'STALE_REVISION',
        message: `Revision mismatch: expected ${input.expectedRevision}, current is ${currentRev}. Re-read before editing.`,
        current_revision: currentRev,
        dirty: doc.dirty,
      };
    }

    const workingLf = doc.content.replace(/\r\n/g, '\n');
    let nextLf = workingLf;

    switch (input.action) {
      case 'write': {
        if (typeof input.content !== 'string') {
          return {
            ok: false,
            code: 'INVALID_ARGS',
            message: '`content` is required for action "write".',
            current_revision: currentRev,
            dirty: doc.dirty,
          };
        }
        nextLf = input.content.replace(/\r\n/g, '\n');
        break;
      }
      case 'replace_selection': {
        const activeSel = session.liveSelection ?? doc.selection;
        if (!activeSel || activeSel.isEmpty || !activeSel.text) {
          return {
            ok: false,
            code: 'EMPTY_SELECTION',
            message: 'No active non-empty editor selection to replace.',
            current_revision: currentRev,
            dirty: doc.dirty,
          };
        }
        if (typeof input.content !== 'string') {
          return {
            ok: false,
            code: 'INVALID_ARGS',
            message: '`content` is required for action "replace_selection".',
            current_revision: currentRev,
            dirty: doc.dirty,
          };
        }
        const selLf = activeSel.text.replace(/\r\n/g, '\n');
        const offsets = countOccurrencesAndOffsets(workingLf, selLf);
        if (offsets.length === 0) {
          return {
            ok: false,
            code: 'MATCH_NOT_FOUND',
            message:
              'Current selection text could not be matched directly in Markdown (it may contain inline formatting); use `replace_match` with exact Markdown source lines.',
            current_revision: currentRev,
            dirty: doc.dirty,
          };
        }
        // Pick occurrence closest to `activeSel.fromLine` and replace literally (safe for `$`, `$$`, `$&`!)
        let chosenOffset = offsets[0];
        if (offsets.length > 1 && activeSel.fromLine > 0) {
          let bestDist = Infinity;
          for (const off of offsets) {
            const d = Math.abs(lineNumberAtOffset(workingLf, off) - activeSel.fromLine);
            if (d < bestDist) {
              bestDist = d;
              chosenOffset = off;
            }
          }
        }
        const repLf = input.content.replace(/\r\n/g, '\n');
        nextLf =
          workingLf.slice(0, chosenOffset) +
          repLf +
          workingLf.slice(chosenOffset + selLf.length);
        break;
      }
      case 'replace_match': {
        if (!input.search || typeof input.replace !== 'string') {
          return {
            ok: false,
            code: 'INVALID_ARGS',
            message: '`search` and `replace` are required for action "replace_match".',
            current_revision: currentRev,
            dirty: doc.dirty,
          };
        }
        const searchLf = input.search.replace(/\r\n/g, '\n');
        const offsets = countOccurrencesAndOffsets(workingLf, searchLf);
        if (offsets.length === 0) {
          return {
            ok: false,
            code: 'MATCH_NOT_FOUND',
            message: `Search text not found in document: ${input.search.slice(0, 60)}`,
            current_revision: currentRev,
            dirty: doc.dirty,
          };
        }
        if (offsets.length > 1) {
          return {
            ok: false,
            code: 'INVALID_ARGS',
            message: `Search text matched ${offsets.length} locations in document; include more surrounding context so it matches uniquely.`,
            current_revision: currentRev,
            dirty: doc.dirty,
          };
        }
        const repLf = input.replace.replace(/\r\n/g, '\n');
        nextLf =
          workingLf.slice(0, offsets[0]) +
          repLf +
          workingLf.slice(offsets[0] + searchLf.length);
        break;
      }
      case 'cjk_format':
        nextLf = optimizeCjkTypography(
          workingLf,
          this.settings.cjkTemplateId ?? 'vmark-default'
        );
        break;
      case 'cjk_spacing':
        nextLf = formatCjkSpacing(workingLf);
        break;
      case 'cjk_punctuation':
        nextLf = formatCjkPunctuation(workingLf);
        break;
    }

    const nextContent = applyEol(nextLf, doc.eol ?? '\n');

    // Direct in-place edit by default (`apply`) with 1-click undo (`lastAiEdit`);
    // fall back to `propose` when explicitly requested OR when an external disk conflict or unreviewed proposal exists (`P1-6`).
    const delivery =
      Boolean(doc.diskConflict || doc.pendingProposal)
        ? 'propose'
        : (input.delivery ?? 'apply');

    if (delivery === 'propose') {
      doc.pendingProposal = {
        id: `prop_${Date.now()}`,
        baseRevision: currentRev,
        baseContent: doc.content,
        proposedContent: nextContent,
        summary: input.summary?.trim() || `Agent ${input.action}`,
        createdAt: new Date().toISOString(),
      };
      this.persistDocNow(doc);
      this.emitDocChange(doc.docId);
      return { ok: true, snapshot: this.toSnapshot(session, doc), mode: 'proposed' };
    }

    const prevContent = doc.content;
    this.recordRevisionBase(doc);
    doc.content = nextContent;
    doc.revisionNum += 1;
    this.recordRevisionBase(doc);
    if (nextContent !== prevContent) {
      const nowIso = new Date().toISOString();
      const existingUndo = this.aiUndoBuffers.get(doc.docId);
      const prevCreatedMs = doc.lastAiEdit?.createdAt ? Date.parse(doc.lastAiEdit.createdAt) : 0;
      const canCoalesceTurn = Boolean(
        existingUndo &&
          doc.lastAiEdit &&
          existingUndo.afterContent === prevContent &&
          Date.now() - prevCreatedMs < 3 * 60 * 1000
      );

      const stepCount = canCoalesceTurn ? (existingUndo!.stepCount + 1) : 1;
      const baseBefore = canCoalesceTurn ? existingUndo!.beforeContent : prevContent;
      const rawSummary = input.summary?.trim() || `AI ${input.action}`;
      const mergedSummary =
        stepCount > 1
          ? this.settings.locale === 'en'
            ? `${rawSummary} (${stepCount} edits)`
            : this.settings.locale === 'ja'
              ? `${rawSummary}（計 ${stepCount} 箇所の更新）`
              : `${rawSummary}（共 ${stepCount} 处修改）`
          : rawSummary;

      this.aiUndoBuffers.set(doc.docId, {
        beforeContent: baseBefore,
        afterContent: nextContent,
        stepCount,
      });
      doc.lastAiEdit = {
        id: canCoalesceTurn ? doc.lastAiEdit!.id : `ai_undo_${Date.now()}`,
        summary: mergedSummary,
        afterRevision: `rev-${doc.revisionNum}`,
        stepCount,
        createdAt: nowIso,
      };
    }
    doc.dirty = true;
    this.flushDocToDisk(doc.docId);
    return { ok: true, snapshot: this.toSnapshot(session, doc), mode: 'applied' };
  }

  resolveProposal(
    docId: string,
    decision: 'accept' | 'reject' | 'undo_ai' | 'dismiss_ai_undo',
    sessionId?: string
  ): DocumentSnapshot {
    const session = this.ensureSession(sessionId);
    // Strict docId lookup: never apply a proposal onto an unintended document
    const doc = this.docs.get(docId);
    if (!doc) {
      throw new Error('待审阅文档已不存在或已切换，请刷新视图');
    }

    if (decision === 'undo_ai') {
      const undoBuf = this.aiUndoBuffers.get(doc.docId);
      const curRev = `rev-${doc.revisionNum}`;
      if (!doc.lastAiEdit || !undoBuf || doc.lastAiEdit.afterRevision !== curRev) {
        doc.lastAiEdit = null;
        this.aiUndoBuffers.delete(doc.docId);
        return this.toSnapshot(session, doc);
      }
      const undoSummary = doc.lastAiEdit.summary;
      const undoId = doc.lastAiEdit.id;
      this.recordRevisionBase(doc);
      doc.content = applyEol(undoBuf.beforeContent, doc.eol ?? '\n');
      doc.revisionNum += 1;
      doc.lastAiEdit = null;
      this.aiUndoBuffers.delete(doc.docId);
      this.recordRevisionBase(doc);
      doc.dirty = true;
      session.lastReviewFeedback = {
        id: `${undoId}_undo`,
        decision: 'undo_ai',
        docPath: doc.filePath,
        docTitle: doc.title,
        summary: undoSummary,
        decidedAt: new Date().toISOString(),
      };
      this.writeSessionFocusFile(session, doc);
      this.flushDocToDisk(doc.docId);
      return this.toSnapshot(session, doc);
    }

    if (decision === 'dismiss_ai_undo') {
      doc.lastAiEdit = null;
      this.aiUndoBuffers.delete(doc.docId);
      this.persistDocNow(doc);
      this.emitDocChange(doc.docId);
      return this.toSnapshot(session, doc);
    }

    if (!doc.pendingProposal) {
      return this.toSnapshot(session, doc);
    }

    const decidedProposal = doc.pendingProposal;

    if (decision === 'accept') {
      const proposal = doc.pendingProposal;
      const currentRev = `rev-${doc.revisionNum}`;

      if (proposal.baseRevision === currentRev || proposal.baseContent === undefined) {
        doc.content = applyEol(proposal.proposedContent, doc.eol ?? '\n');
      } else {
        // User continued editing while proposal was pending -> run strict 3-way line merge!
        const mergeRes = mergeThreeWay(
          proposal.baseContent,
          doc.content,
          proposal.proposedContent
        );
        if (!mergeRes.ok) {
          throw new Error(
            `审阅合并冲突：${mergeRes.reason}。已保留您的本地内容，请忽略旧建议并让 AI 基于新版重新提议`
          );
        }
        doc.content = applyEol(mergeRes.merged, doc.eol ?? '\n');
      }

      doc.revisionNum += 1;
      doc.pendingProposal = null;
      doc.lastAiEdit = null;
      this.aiUndoBuffers.delete(doc.docId);
      doc.dirty = true;
      session.lastReviewFeedback = {
        id: decidedProposal.id,
        decision: 'accept',
        docPath: doc.filePath,
        docTitle: doc.title,
        summary: decidedProposal.summary,
        decidedAt: new Date().toISOString(),
      };
      this.writeSessionFocusFile(session, doc);
      this.flushDocToDisk(doc.docId);
      return this.toSnapshot(session, doc);
    }

    doc.pendingProposal = null;
    session.lastReviewFeedback = {
      id: decidedProposal.id,
      decision: 'reject',
      docPath: doc.filePath,
      docTitle: doc.title,
      summary: decidedProposal.summary,
      decidedAt: new Date().toISOString(),
    };
    this.writeSessionFocusFile(session, doc);
    this.persistDocNow(doc);
    this.emitDocChange(doc.docId);
    return this.toSnapshot(session, doc);
  }

  startBackgroundUpdateCheck(delayMs = 4500): void {
    this.updater.startQuietBackgroundCheck(delayMs);
    setTimeout(() => {
      void this.conversationBridge.syncProjectsFromLanguageServer().catch(() => undefined);
    }, 1200).unref?.();
  }

  private assertAuthorizedConversationTargetFile(
    rawPath: string,
    session: SessionView
  ): { canonPath: string; isArtifactFile: boolean } {
    if (!rawPath || rawPath.startsWith('antigravity-file://')) {
      throw new Error('Cannot start a workspace conversation on an unmapped opaque file URI.');
    }
    if (/^(?:\\\\|\/\/)/.test(rawPath) || /^\/(?:net|Network)(?:\/|$)/i.test(rawPath)) {
      throw new Error('Network UNC/autofs paths are not permitted.');
    }
    const logicalPath = normalizeCanonicalPath(rawPath);
    assertEditableDocumentPath(logicalPath);

    let canonPath = logicalPath;
    try {
      const realFn = fs.realpathSync.native ?? fs.realpathSync;
      canonPath = normalizeCanonicalPath(realFn(logicalPath));
    } catch {
      throw new Error('Target path does not exist on disk.');
    }
    assertEditableDocumentPath(canonPath);
    if (/[\\/](?:\.ssh|\.gnupg|\.aws|\.kube)(?:[\\/]|$)/i.test(canonPath)) {
      throw new Error('Refusing to access sensitive credential directories.');
    }

    const artifactDir = this.resolveSessionArtifactDir(session.sessionId);
    const isArtifactFile = Boolean(artifactDir && isWithinRoot(canonPath, artifactDir));
    const homeDir = normalizeCanonicalPath(os.homedir());
    const allowed =
      isWithinRoot(canonPath, session.workspaceRoot) ||
      isArtifactFile ||
      this.conversationBridge.isWithinKnownWorkspace(canonPath) ||
      (session.externalGrantedFiles ?? []).some((p) => isSameFsPath(p, canonPath)) ||
      this.recentFiles.some((p) => isSameFsPath(p, canonPath)) ||
      isWithinRoot(canonPath, homeDir);
    if (!allowed) {
      throw new Error('Target document is outside authorized workspace and user directories.');
    }
    const st = fs.statSync(canonPath);
    if (!st.isFile()) {
      throw new Error('Target path is not a regular Markdown/text file.');
    }
    return { canonPath, isArtifactFile };
  }

  async previewConversationWorkspace(
    filePath: string,
    sessionId?: string
  ): Promise<WorkspaceProjectPreview> {
    const session = this.ensureSession(sessionId);
    const { canonPath, isArtifactFile } = this.assertAuthorizedConversationTargetFile(
      filePath,
      session
    );
    const preview = await this.conversationBridge.resolveWorkspaceAsync(
      canonPath,
      session.workspaceRoot,
      session.sessionId,
      isArtifactFile
    );
    return {
      ...preview,
      themeBridgeCreateReady: this.isThemeBridgeCreateReady(),
    };
  }

  async startConversationForFile(params: {
    idempotencyKey?: string;
    sessionId?: string;
    filePath?: string;
    prompt?: string;
    title?: string;
    model?: string;
    selection?: SelectionInfo | null;
    pendingDirective?: PendingHookDirective | null;
  }): Promise<{ result: StartConversationResult; snapshot: DocumentSnapshot }> {
    const now = Date.now();
    for (const [k, entry] of this.recentConvRequests.entries()) {
      if (entry.expiresAt <= now) {
        this.recentConvRequests.delete(k);
      }
    }
    const idemKey = params.idempotencyKey?.trim();
    if (idemKey && /^[A-Za-z0-9._-]{4,128}$/.test(idemKey)) {
      const existing = this.recentConvRequests.get(idemKey);
      if (existing) {
        return existing.promise;
      }
      const p = this.executeStartConversationForFile(params);
      this.recentConvRequests.set(idemKey, { expiresAt: now + 30_000, promise: p });
      p.catch(() => {
        this.recentConvRequests.delete(idemKey);
      });
      return p;
    }
    return this.executeStartConversationForFile(params);
  }

  private async executeStartConversationForFile(params: {
    sessionId?: string;
    filePath?: string;
    prompt?: string;
    title?: string;
    model?: string;
    selection?: SelectionInfo | null;
    pendingDirective?: PendingHookDirective | null;
  }): Promise<{ result: StartConversationResult; snapshot: DocumentSnapshot }> {
    this.flushAllDirtyToDisk();
    const session = this.ensureSession(params.sessionId);
    const activeDoc = session.activeDocId ? (this.docs.get(session.activeDocId) ?? null) : null;

    const rawTarget = params.filePath?.trim() || activeDoc?.filePath || '';
    const { canonPath, isArtifactFile } = this.assertAuthorizedConversationTargetFile(
      rawTarget,
      session
    );

    // Ensure document record is checked BEFORE network RPC so unresolved diskConflict is caught immediately
    let targetDoc: InternalDoc | null =
      activeDoc && !activeDoc.filePath.startsWith('antigravity-file://') && isSameFsPath(activeDoc.filePath, canonPath)
        ? activeDoc
        : null;
    if (!targetDoc) {
      for (const d of this.docs.values()) {
        if (!d.filePath.startsWith('antigravity-file://') && isSameFsPath(d.filePath, canonPath)) {
          targetDoc = d;
          break;
        }
      }
    }

    const loc = this.settings.locale;
    if (targetDoc?.diskConflict) {
      throw new Error(
        loc === 'en'
          ? 'Please resolve the external disk conflict on this document before starting a new conversation.'
          : loc === 'ja'
            ? '新規チャットを開始する前に、この原稿の外部ディスク競合を解決してください。'
            : '当前文档存在未解决的磁盘冲突，请先保留本地或重新加载后再发起新对话。'
      );
    }

    const resolved = await this.conversationBridge.resolveWorkspaceAsync(
      canonPath,
      session.workspaceRoot,
      session.sessionId,
      isArtifactFile
    );

    const docTitle = targetDoc?.title ?? path.basename(canonPath);
    const initialRevision = targetDoc ? `rev-${targetDoc.revisionNum}` : 'rev-1';
    const cleanPrompt = params.prompt?.trim() ?? '';
    const isIdleOnly = cleanPrompt.length === 0;
    const sel = params.selection ?? null;
    const lineCount = targetDoc
      ? Math.max(1, targetDoc.content.split('\n').length)
      : 1;

    const sanitizedDirective = this.sanitizePendingDirective(
      params.pendingDirective,
      session.sessionId,
      initialRevision
    );

    const convTitle =
      params.title?.trim() ||
      (isIdleOnly ? docTitle.replace(/\.[^.]+$/, '') : undefined);

    const created = await this.conversationBridge.createConversation({
      projectId: resolved.projectId,
      title: convTitle,
      promptText: cleanPrompt || undefined,
      model: params.model,
    });

    // Flush any edits made while `createConversation` was in flight and refresh revision
    this.flushAllDirtyToDisk();
    const finalRevision = targetDoc ? `rev-${targetDoc.revisionNum}` : initialRevision;
    const originSid = session.sessionId !== DEFAULT_SESSION_ID ? session.sessionId : null;
    const excludedSessionIds = this.collectExistingConversationIds(originSid);

    const handoff: GlobalChatHandoff = {
      id: `handoff_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      filePath: canonPath,
      docTitle,
      workspaceRoot: resolved.workspaceRoot,
      revision: finalRevision,
      selectedText: sel?.text?.trim() ?? '',
      fromLine: sel?.fromLine ?? 1,
      toLine: sel?.toLine ?? lineCount,
      promptPrefix: cleanPrompt || docTitle,
      ...(sanitizedDirective
        ? { pendingDirective: { ...sanitizedDirective, baseRevision: finalRevision } }
        : {}),
      originSessionId: originSid,
      preferNewSession: true,
      excludedSessionIds,
      autoActivated: created.ok,
      promptAlreadySubmitted: created.ok && !isIdleOnly,
      idlePreloadOnly: isIdleOnly,
      createdAt: new Date().toISOString(),
    };

    const bridgeCaps = this.readThemeBridgeCaps();

    if (!created.ok) {
      const themeBridgeReady = bridgeCaps.createConversation;
      const queuedHandoff: GlobalChatHandoff = themeBridgeReady
        ? {
            ...handoff,
            autoActivated: true,
            promptAlreadySubmitted: !isIdleOnly,
            ...(bridgeCaps.openAuxPane ? { auxPaneAutoOpened: true } : {}),
          }
        : handoff;

      // Write `_global_handoff.json` BEFORE emitting any theme-bridge creation signal so the
      // new conversation's Turn-1 PreInvocation Hook always finds the handoff ready on disk!
      const globalHandoffPath = path.join(this.focusDir, '_global_handoff.json');
      atomicWriteFileSyncCrossPlatform(globalHandoffPath, JSON.stringify(queuedHandoff, null, 2));
      this.pendingGlobalHandoff = queuedHandoff;
      this.emitSessionChange(session.sessionId);

      if (themeBridgeReady) {
        const requestId = `req_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
        const createReqPath = path.join(this.focusDir, '_create_chat_request.json');
        atomicWriteFileSyncCrossPlatform(
          createReqPath,
          JSON.stringify(
            {
              requestId,
              workspaceRoot: resolved.workspaceRoot,
              workspaceName: resolved.workspaceName,
              filePath: canonPath,
              prompt: cleanPrompt,
              autoSubmit: !isIdleOnly,
              openAuxPane: true,
              createdAt: new Date().toISOString(),
            },
            null,
            2
          )
        );
        const themeMsg = isIdleOnly
          ? loc === 'en'
            ? `Opening a fresh conversation in "${resolved.workspaceName}" via theme bridge — type your first message to auto-mount ${docTitle}.`
            : loc === 'ja'
              ? `テーマブリッジ経由で「${resolved.workspaceName}」の新規チャット画面を開きました —— 最初のメッセージ送信時に「${docTitle}」を自動マウントします。`
              : `已通过主题桥接在「${resolved.workspaceName}」打开新建对话界面 —— 发送首句即可自动挂载《${docTitle}》。`
          : loc === 'en'
            ? `Creating & launching a new conversation in "${resolved.workspaceName}" via theme bridge for ${docTitle}.`
            : loc === 'ja'
              ? `テーマブリッジ経由で「${resolved.workspaceName}」に新規チャットを作成し「${docTitle}」の指示を送信しています。`
              : `已通过主题桥接在「${resolved.workspaceName}」自动发起新对话并接力挂载《${docTitle}》。`;
        return {
          result: {
            ok: true,
            workspaceRoot: resolved.workspaceRoot,
            workspaceName: resolved.workspaceName,
            projectId: resolved.projectId,
            mode: 'theme_bridge',
            themeCreateRequestId: requestId,
            message: themeMsg,
          },
          snapshot: this.getSnapshot(session.sessionId),
        };
      }

      const fallbackMsg =
        loc === 'en'
          ? `Queued handoff for "${resolved.workspaceName}" (ConversationService offline — click New Conversation in the left sidebar and send any message to resume).`
          : loc === 'ja'
            ? `「${resolved.workspaceName}」向けの連携指示を待機キューに保存しました（左サイドバーの「新しいチャット」を作成して任意のメッセージを送信すると引き継ぎます）。`
            : `已为「${resolved.workspaceName}」排队写作指令（当前环境未开放后台直连建窗，请点击左侧栏「新建对话」并发送任意消息自动接力）。`;
      return {
        result: {
          ok: false,
          workspaceRoot: resolved.workspaceRoot,
          workspaceName: resolved.workspaceName,
          projectId: resolved.projectId,
          mode: 'fallback_handoff',
          message: fallbackMsg,
        },
        snapshot: this.getSnapshot(session.sessionId),
      };
    }

    const newCid = created.conversationId;
    this.bindCreatedConversationOnDiskAndMemory({
      newCid,
      canonPath,
      workspaceRoot: resolved.workspaceRoot,
      projectId: resolved.projectId,
      selection: sel,
      handoffToWrite: bridgeCaps.openAuxPane
        ? { ...handoff, auxPaneAutoOpened: true }
        : handoff,
    });

    const okMsg = isIdleOnly
      ? loc === 'en'
        ? `Created new conversation in "${resolved.workspaceName}" with ${docTitle} mounted — click the top conversation in the left sidebar to chat.`
        : loc === 'ja'
          ? `ワークスペース「${resolved.workspaceName}」で新規チャットを作成し「${docTitle}」をマウントしました —— 左サイドバー先頭のチャットをクリックして開始できます。`
          : `已在「${resolved.workspaceName}」工作区创建新对话并挂载《${docTitle}》—— 点击左侧会话栏置顶的新对话即可直接开聊。`
      : loc === 'en'
        ? `Activated new conversation in "${resolved.workspaceName}" — Agent is running on ${docTitle} (click the top conversation in the left sidebar to view).`
        : loc === 'ja'
          ? `ワークスペース「${resolved.workspaceName}」で新規チャットを起動し実行を開始しました —— 左サイドバー先頭のチャットをクリックして確認できます。`
          : `已在「${resolved.workspaceName}」工作区激活新对话并开始执行 —— 点击左侧会话栏置顶的新对话即可切入查看。`;

    return {
      result: {
        ok: true,
        conversationId: newCid,
        workspaceRoot: resolved.workspaceRoot,
        workspaceName: resolved.workspaceName,
        projectId: resolved.projectId,
        mode: isIdleOnly ? 'idle' : 'running',
        message: okMsg,
      },
      snapshot: this.getSnapshot(session.sessionId),
    };
  }

  private bindCreatedConversationOnDiskAndMemory(params: {
    newCid: string;
    canonPath: string | null;
    workspaceRoot: string;
    projectId: string | null;
    selection?: SelectionInfo | null;
    handoffToWrite?: GlobalChatHandoff | null;
  }): void {
    const { newCid, canonPath, workspaceRoot, projectId, selection, handoffToWrite } = params;
    const nowIso = new Date().toISOString();

    if (handoffToWrite) {
      atomicWriteFileSyncCrossPlatform(
        path.join(this.focusDir, `handoff_${newCid}.json`),
        JSON.stringify(handoffToWrite, null, 2)
      );
    }

    atomicWriteFileSyncCrossPlatform(
      path.join(this.sessionsDir, `${newCid}.json`),
      JSON.stringify(
        {
          conversationId: newCid,
          firstSeenAt: nowIso,
          hasPriorTurn: false,
          ...(workspaceRoot ? { workspaceRoot } : {}),
          ...(projectId ? { projectId } : {}),
          updatedAt: nowIso,
        },
        null,
        2
      )
    );

    if (canonPath) {
      atomicWriteFileSyncCrossPlatform(
        path.join(this.sessionsDir, `${newCid}.preload.json`),
        JSON.stringify({
          filePath: canonPath,
          workspaceRoot,
          ...(selection && !selection.isEmpty ? { selection } : {}),
        })
      );
      atomicWriteFileSyncCrossPlatform(
        path.join(this.focusDir, '_activated_chat.json'),
        JSON.stringify({
          conversationId: newCid,
          workspaceRoot,
          filePath: canonPath,
          openAuxPane: true,
          createdAt: nowIso,
        })
      );
    }

    try {
      if (workspaceRoot) {
        this.bindSessionWorkspace(newCid, workspaceRoot);
      }
      if (canonPath) {
        this.openFile(canonPath, { sessionId: newCid, allowOutsideWorkspace: true });
      }
      if (selection && !selection.isEmpty) {
        const newSess = this.ensureSession(newCid);
        newSess.liveSelection = selection;
        newSess.selectionUpdatedAt = nowIso;
        const newDoc = newSess.activeDocId ? (this.docs.get(newSess.activeDocId) ?? null) : null;
        this.writeSessionFocusFile(newSess, newDoc);
      }
    } catch {
      // non-fatal prewarm
    }
  }

  /**
   * Stage a short-lived new-session-only handoff (`focus/_native_new_handoff.json`) right before
   * the frontend invokes `mcpApp.request({ method: 'ui/message', params: { _meta: { 'com.google.antigravity/message': { target: 'new' } } } })`.
   * Guarantees zero race conditions even when Antigravity runs `SessionStart`/`PreInvocation` on the
   * newly spawned conversation before `ui/message` resolves with `conversationId`.
   */
  prepareNativeNewConversation(params: {
    sessionId?: string;
    filePath?: string;
    prompt?: string;
    selection?: SelectionInfo | null;
    pendingDirective?: PendingHookDirective | null;
  }): NativeNewConversationPrepared {
    this.flushAllDirtyToDisk();
    const session = this.ensureSession(params.sessionId);
    const activeDoc = session.activeDocId ? (this.docs.get(session.activeDocId) ?? null) : null;
    const loc = this.settings.locale;

    let canonPath: string | null = null;
    let targetDoc: InternalDoc | null = activeDoc;
    let workspaceRoot = session.workspaceRoot;
    let workspaceName = path.basename(workspaceRoot) || workspaceRoot;

    const rawFile = params.filePath?.trim();
    if (rawFile && !rawFile.startsWith('antigravity-file://')) {
      const auth = this.assertAuthorizedConversationTargetFile(rawFile, session);
      canonPath = auth.canonPath;
      targetDoc =
        activeDoc &&
        !activeDoc.filePath.startsWith('antigravity-file://') &&
        isSameFsPath(activeDoc.filePath, canonPath)
          ? activeDoc
          : null;
      if (!targetDoc) {
        for (const d of this.docs.values()) {
          if (!d.filePath.startsWith('antigravity-file://') && isSameFsPath(d.filePath, canonPath)) {
            targetDoc = d;
            break;
          }
        }
      }
      const preview = this.conversationBridge.resolveWorkspaceSync(
        canonPath,
        session.workspaceRoot,
        auth.isArtifactFile
      );
      workspaceRoot = preview.workspaceRoot;
      workspaceName = preview.workspaceName;
    }

    if (targetDoc?.diskConflict) {
      throw new Error(
        loc === 'en'
          ? 'Please resolve the external disk conflict on this document before starting a new conversation.'
          : loc === 'ja'
            ? '新規チャットを開始する前に、この原稿の外部ディスク競合を解決してください。'
            : '当前文档存在未解决的磁盘冲突，请先保留本地或重新加载后再发起新对话。'
      );
    }

    const docTitle = targetDoc?.title ?? (canonPath ? path.basename(canonPath) : 'Document');
    const finalRevision = targetDoc ? `rev-${targetDoc.revisionNum}` : 'rev-1';
    const lineCount = targetDoc ? Math.max(1, targetDoc.content.split('\n').length) : 1;
    const sel = params.selection ?? null;
    const sanitizedDirective = this.sanitizePendingDirective(
      params.pendingDirective,
      session.sessionId,
      finalRevision
    );

    const originSid = session.sessionId !== DEFAULT_SESSION_ID ? session.sessionId : null;
    const excludedSessionIds = this.collectExistingConversationIds(originSid);
    const handoffId = `native_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

    const handoff: GlobalChatHandoff = {
      id: handoffId,
      filePath: canonPath,
      docTitle,
      workspaceRoot,
      revision: finalRevision,
      selectedText: sel?.text?.trim() ?? '',
      fromLine: sel?.fromLine ?? 1,
      toLine: sel?.toLine ?? lineCount,
      promptPrefix: params.prompt?.trim() || docTitle,
      ...(sanitizedDirective
        ? { pendingDirective: { ...sanitizedDirective, baseRevision: finalRevision } }
        : {}),
      originSessionId: originSid,
      preferNewSession: true,
      excludedSessionIds,
      autoActivated: true,
      promptAlreadySubmitted: true,
      idlePreloadOnly: false,
      createdAt: new Date().toISOString(),
    };

    atomicWriteFileSyncCrossPlatform(
      path.join(this.focusDir, '_native_new_handoff.json'),
      JSON.stringify(handoff, null, 2)
    );

    return {
      ok: true,
      handoffId,
      workspaceRoot,
      workspaceName,
      docTitle,
      revision: finalRevision,
    };
  }

  commitNativeNewConversation(params: {
    sessionId?: string;
    handoffId: string;
    conversationId: string;
    filePath?: string;
    selection?: SelectionInfo | null;
  }): { result: StartConversationResult; snapshot: DocumentSnapshot } {
    const session = this.ensureSession(params.sessionId);
    const newCid = params.conversationId?.trim() ?? '';
    if (!newCid || newCid === DEFAULT_SESSION_ID || !/^[A-Za-z0-9._-]{1,128}$/.test(newCid)) {
      throw new Error('Invalid conversationId returned from ui/message(target="new")');
    }

    const nativePath = path.join(this.focusDir, '_native_new_handoff.json');
    let promotedHandoff: GlobalChatHandoff | null = null;
    try {
      if (fs.existsSync(nativePath)) {
        const peek = JSON.parse(fs.readFileSync(nativePath, 'utf8')) as GlobalChatHandoff;
        if (peek && peek.id === params.handoffId) {
          promotedHandoff = peek;
          try {
            fs.unlinkSync(nativePath);
          } catch {
            // ignore if hook claimed concurrently
          }
        }
      }
    } catch {
      // ignore if already claimed by Hook
    }

    let canonPath: string | null = promotedHandoff?.filePath ?? null;
    if (!canonPath && params.filePath && !params.filePath.startsWith('antigravity-file://')) {
      try {
        canonPath = this.assertAuthorizedConversationTargetFile(params.filePath, session).canonPath;
      } catch {
        canonPath = null;
      }
    }

    const preview = canonPath
      ? this.conversationBridge.resolveWorkspaceSync(canonPath, session.workspaceRoot, false)
      : null;
    const workspaceRoot = promotedHandoff?.workspaceRoot || preview?.workspaceRoot || session.workspaceRoot;
    const workspaceName = preview?.workspaceName || path.basename(workspaceRoot) || workspaceRoot;
    const projectId = preview?.projectId ?? null;
    const docTitle =
      promotedHandoff?.docTitle || (canonPath ? path.basename(canonPath) : 'Document');

    // Only write `handoff_<newCid>.json` if Hook hasn't already consumed `_native_new_handoff.json`
    let alreadyConsumedByHook = false;
    try {
      const consumedPath = path.join(this.sessionsDir, '_handoff_consumed.json');
      if (fs.existsSync(consumedPath)) {
        const consumed = JSON.parse(fs.readFileSync(consumedPath, 'utf8')) as {
          id?: string;
          conversationId?: string;
        };
        if (consumed.id === params.handoffId || consumed.conversationId === newCid) {
          alreadyConsumedByHook = true;
        }
      }
    } catch {
      // ignore
    }

    this.bindCreatedConversationOnDiskAndMemory({
      newCid,
      canonPath,
      workspaceRoot,
      projectId,
      selection: params.selection,
      handoffToWrite: alreadyConsumedByHook ? null : promotedHandoff,
    });

    const loc = this.settings.locale;
    const okMsg =
      loc === 'en'
        ? `Activated new conversation in "${workspaceName}" — Agent is running on ${docTitle} (click the top conversation in the left sidebar to view).`
        : loc === 'ja'
          ? `ワークスペース「${workspaceName}」で新規チャットを起動し実行を開始しました —— 左サイドバー先頭のチャットをクリックして確認できます。`
          : `已在「${workspaceName}」工作区激活新对话并开始执行 —— 点击左侧会话栏置顶的新对话即可切入查看。`;

    return {
      result: {
        ok: true,
        conversationId: newCid,
        workspaceRoot,
        workspaceName,
        projectId,
        mode: 'running',
        message: okMsg,
      },
      snapshot: this.getSnapshot(session.sessionId),
    };
  }

  abortNativeNewConversation(handoffId: string): void {
    if (!handoffId) return;
    const nativePath = path.join(this.focusDir, '_native_new_handoff.json');
    try {
      if (!fs.existsSync(nativePath)) return;
      const peek = JSON.parse(fs.readFileSync(nativePath, 'utf8')) as GlobalChatHandoff;
      if (peek?.id === handoffId) {
        fs.unlinkSync(nativePath);
      }
    } catch {
      // ignore
    }
  }

  getUpdateStatus(): PluginUpdateStatus {
    return this.updater.getStatus();
  }

  private getUpdateSafetyBlockReason(): { ok: true } | { ok: false; reason: string } {
    this.flushAllDirtyToDisk();
    const loc = this.settings.locale;
    for (const doc of this.docs.values()) {
      if (doc.diskConflict) {
        return {
          ok: false,
          reason:
            loc === 'en'
              ? `Document "${doc.title}" has an unresolved external disk conflict; please resolve it before updating.`
              : loc === 'ja'
                ? `原稿「${doc.title}」に未解決の外部ファイル競合があります。競合を解決してから更新してください。`
                : `文档《${doc.title}》存在未决断的磁盘外部冲突，请先处理冲突后再升级插件`,
        };
      }
      if (doc.pendingProposal) {
        return {
          ok: false,
          reason:
            loc === 'en'
              ? `Document "${doc.title}" has a pending AI edit proposal; please accept or reject it before updating.`
              : loc === 'ja'
                ? `原稿「${doc.title}」に未確定の AI 改稿提案があります。採用または却下してから更新してください。`
                : `文档《${doc.title}》存在待审阅的 AI 修改建议，请先接受或忽略后再升级插件`,
        };
      }
    }
    return { ok: true };
  }

  async runPluginUpdate(
    action: 'check' | 'install' | 'rollback',
    force = true,
    sessionId?: string
  ): Promise<DocumentSnapshot> {
    const sid = this.markSessionActive(sessionId);
    if (action === 'check') {
      await this.updater.checkForUpdates(force);
    } else if (action === 'install') {
      await this.updater.installLatestUpdate();
    } else if (action === 'rollback') {
      await this.updater.rollbackToPrevious();
    }
    return this.getSnapshot(sid);
  }

  resolveAuthorizedMediaContext(params: {
    sessionId?: string;
    docId?: string;
    docPath?: string;
  }): {
    docFilePath: string | null;
    workspaceRoot: string;
    artifactDir: string | null;
  } {
    // Strictly read-only lookup (`P2-5`): NEVER create unbounded sessions on arbitrary HTTP queries!
    const rawSid = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
    const validSid = /^[A-Za-z0-9._-]{1,128}$/.test(rawSid) ? rawSid : '';
    const session =
      (validSid ? this.sessions.get(validSid) : undefined) ??
      this.sessions.get(this.lastSessionId) ??
      this.sessions.get(DEFAULT_SESSION_ID) ??
      null;
    const artifactDir = validSid ? this.resolveSessionArtifactDir(validSid) : null;

    let doc: InternalDoc | null = null;
    if (params.docId && this.docs.has(params.docId)) {
      doc = this.docs.get(params.docId) ?? null;
    }
    if (!doc && params.docPath && !params.docPath.startsWith('antigravity-file://')) {
      for (const candidate of this.docs.values()) {
        if (
          !candidate.filePath.startsWith('antigravity-file://') &&
          isSameFsPath(candidate.filePath, params.docPath)
        ) {
          doc = candidate;
          break;
        }
      }
    }
    if (!doc && session?.activeDocId) {
      doc = this.docs.get(session.activeDocId) ?? null;
    }

    const docFilePath =
      doc && !doc.filePath.startsWith('antigravity-file://') ? doc.filePath : null;

    return {
      docFilePath,
      workspaceRoot: session?.workspaceRoot ?? this.explicitWorkspaceDir ?? '',
      artifactDir,
    };
  }
}
