/**
 * [INPUT]: 无外部运行时依赖（纯类型与常量契约层）
 * [OUTPUT]: 对外提供 EditorMode, SelectionInfo, ViewportInfo, ReviewFeedbackRecord, BackgroundOpenNotice, DocumentSnapshot, BootConfig, WsClientMessage, WsServerMessage 等全栈共享协议类型
 * [POS]: src/shared 的核心协议真源，被 server、ui、hook、cli 四端共同依赖
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

export type EditorMode = 'wysiwyg' | 'source';

export type DocumentKind = 'markdown' | 'plaintext' | 'image';

export interface ImageFileMeta {
  mimeType: string;
  byteSize: number;
  mtimeMs: number;
}

export interface ViewportInfo {
  fromLine: number;
  toLine: number;
  headingText?: string | null;
  mode: EditorMode | 'image';
  updatedAt?: string;
}

export interface ReviewFeedbackRecord {
  id: string;
  decision: 'accept' | 'reject' | 'undo_ai';
  docPath: string | null;
  docTitle: string;
  summary: string;
  decidedAt: string;
}

export interface BackgroundOpenNotice {
  id: string;
  filePath: string;
  title: string;
  kind: 'document' | 'image';
  createdAt: string;
}

export interface PinnedProject {
  path: string;
  name: string;
  addedAt: string;
  lastOpenedAt?: string;
}

export interface SelectionInfo {
  text: string;
  isEmpty: boolean;
  fromLine: number;
  toLine: number;
  mode: EditorMode;
}

export interface PinnedQuote {
  id: string;
  index: number;
  filePath: string | null;
  docTitle: string;
  text: string;
  fromLine: number;
  toLine: number;
  revision: string;
  createdAt: string;
}

export type ThemeMode = 'system' | 'light' | 'dark';

export type LocaleId = 'zh-CN' | 'en' | 'ja' | 'ko';

export type TypographyTemplateId =
  | 'vmark-default'
  | 'light-novel-corner'
  | 'clean-no-space'
  | 'english-prose'
  | 'ja-standard'
  | 'ja-novel';

export type ReformatPresetId = 'markdown-repair' | 'unicode-plain' | 'obsidian-syntax';

export type QuickAiActionKind = 'de_ai' | 'expand' | 'reformat' | 'quick_translate' | 'ask';

export type TranslateTargetLang = 'zh-CN' | 'en' | 'ja' | 'ko';

export type RefinedStyleId =
  | 'storytelling'
  | 'elegant'
  | 'formal'
  | 'technical'
  | 'academic'
  | 'business'
  | 'conversational'
  | 'humorous'
  | 'literal';

export type RefinedDeliveryChoice = 'overwrite' | 'new_file';

export type RefinedScope = 'selection' | 'document';

export interface PendingHookDirective {
  id: string;
  kind: 'quick_translate' | 'refined_selection' | 'refined_document';
  targetSessionId?: string;
  baseRevision?: string;
  uiLocale: LocaleId;
  targetLang: TranslateTargetLang;
  styleId?: RefinedStyleId;
  deliveryChoice?: RefinedDeliveryChoice;
  customGlossary?: string;
  createdAt: string;
}

export interface AmarkSettings {
  locale: LocaleId;
  themeMode: ThemeMode;
  skinPreset: 'meadow-inkstone' | 'forest-night';
  cjkTemplateId: TypographyTemplateId;
  cjkVisualSpacing: boolean;
  editorFontSize: 'sm' | 'md' | 'lg';
  defaultMode: EditorMode;
  /** Custom user override for preset #1 (De-AI); empty string uses built-in locale default */
  deAiPrompt?: string;
  /** Custom user override for preset #2 (Expand); empty string uses built-in locale default */
  expandPrompt?: string;
  /** Selected immutable built-in preset for the "转排版 (Reformat)" floating action */
  reformatPresetId?: ReformatPresetId;
  /** Optional custom terminology glossary (one per line: Source -> Target) for Refined Translate */
  translateGlossary?: string;
}

export const DEFAULT_AMARK_SETTINGS: AmarkSettings = {
  locale: 'zh-CN',
  themeMode: 'system',
  skinPreset: 'meadow-inkstone',
  cjkTemplateId: 'vmark-default',
  cjkVisualSpacing: true,
  editorFontSize: 'md',
  defaultMode: 'wysiwyg',
  deAiPrompt: '',
  expandPrompt: '',
  reformatPresetId: 'markdown-repair',
  translateGlossary: '',
};

export interface ReviewProposal {
  id: string;
  baseRevision: string;
  baseContent?: string;
  proposedContent: string;
  summary: string;
  createdAt: string;
}

export interface LastAiEditInfo {
  id: string;
  summary: string;
  afterRevision: string;
  stepCount?: number;
  createdAt: string;
}

export interface DiskConflictInfo {
  detectedAt: string;
  diskHash: string;
  message: string;
}

export interface PluginUpdateStatus {
  runningVersion: string;
  installedVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  pendingActivation: boolean;
  canRollback: boolean;
  rollbackVersion: string | null;
  checking: boolean;
  updating: boolean;
  mirrorId: 'cloudflare-r2' | 'github-release' | 'loopback-test' | null;
  releasedAt: string | null;
  changelog: string[];
  lastCheckedAt: string | null;
  statusMessage: string | null;
  errorMessage: string | null;
  fullReleaseUrl: string | null;
}

export interface DirectoryEntry {
  name: string;
  path: string;
  kind: 'directory' | 'file';
  updatedAt?: string;
  size?: number;
}

export interface WorkspaceState {
  workspaceRoot: string;
  workspaceName: string;
  currentDir: string;
  relativeDir: string;
  parentDir: string | null;
  entries: DirectoryEntry[];
}

export interface HostFileDescriptor {
  name: string;
  resourceUri: string;
}

export interface GlobalChatHandoff {
  id: string;
  filePath: string | null;
  docTitle: string;
  workspaceRoot: string;
  revision: string;
  selectedText: string;
  fromLine: number;
  toLine: number;
  promptPrefix: string;
  pendingDirective?: PendingHookDirective | null;
  /** Originating conversation ID so the source chat never steals its own handoff */
  originSessionId?: string | null;
  /** True when only a newly started session should claim this handoff */
  preferNewSession?: boolean;
  /** Snapshot of already-known conversation IDs at handoff creation time */
  excludedSessionIds?: string[];
  /** True when programmatically launched via ConversationService/CreateConversation or ui/message(target="new") */
  autoActivated?: boolean;
  /** True when `prompt` was already submitted in CreateConversation / ui/message so Hook does not duplicate user instruction text */
  promptAlreadySubmitted?: boolean;
  /** True when user launched an idle blank conversation from file tree right-click */
  idlePreloadOnly?: boolean;
  /** True when outer theme bridge automatically opens the right-side Amark aux_pane */
  auxPaneAutoOpened?: boolean;
  createdAt: string;
}

export interface NativeNewConversationPrepared {
  ok: boolean;
  handoffId: string;
  workspaceRoot: string;
  workspaceName: string;
  docTitle: string;
  revision: string;
  error?: string;
}

export interface WorkspaceProjectPreview {
  filePath: string;
  workspaceRoot: string;
  workspaceName: string;
  projectId: string | null;
  isCrossWorkspace: boolean;
  bridgeReady: boolean;
  themeBridgeCreateReady?: boolean;
}

export interface StartConversationResult {
  ok: boolean;
  conversationId?: string;
  workspaceRoot: string;
  workspaceName: string;
  projectId: string | null;
  mode: 'running' | 'idle' | 'theme_bridge' | 'fallback_handoff';
  themeCreateRequestId?: string;
  message: string;
}

export interface DocumentSnapshot {
  sessionId: string;
  hasActiveDocument: boolean;
  docKind?: DocumentKind;
  imageMeta?: ImageFileMeta | null;
  docId: string;
  filePath: string | null;
  hostResourceUri?: string | null;
  isExternalPath?: boolean;
  isArtifactFile?: boolean;
  title: string;
  content: string;
  deferredContent?: boolean;
  revision: string;
  dirty: boolean;
  saving: boolean;
  lastSavedAt: string | null;
  externalModified: boolean;
  diskConflict?: DiskConflictInfo | null;
  updatedAt: string;
  selection: SelectionInfo | null;
  viewport?: ViewportInfo | null;
  lastReviewFeedback?: ReviewFeedbackRecord | null;
  pendingBackgroundNotice?: BackgroundOpenNotice | null;
  pinnedQuotes: PinnedQuote[];
  pendingProposal: ReviewProposal | null;
  lastAiEdit?: LastAiEditInfo | null;
  pendingGlobalHandoff?: GlobalChatHandoff | null;
  activeDocWorkspace?: WorkspaceProjectPreview | null;
  canCreateConversation?: boolean;
  bridgeSource?: 'server_env' | 'hook_bridge' | 'none';
  knownProjectsCount?: number;
  /** True when `chuanban-antigravity-theme(-patch)` is installed and enabled (`enabled !== false`) */
  chuanbanThemeActive?: boolean;
  /** True when the live `chuanban-antigravity-theme` daemon advertises automated New Conversation creation */
  themeBridgeCreateReady?: boolean;
  recentFiles: string[];
  externalRecentFiles: string[];
  pinnedProjects?: PinnedProject[];
  recentWorkspaces?: string[];
  sessionArtifacts?: DirectoryEntry[];
  workspace: WorkspaceState;
  settings: AmarkSettings;
  updateStatus?: PluginUpdateStatus;
}

export interface BootConfig {
  wsPort?: number;
  wsToken?: string;
  mediaToken?: string;
  defaultSessionId?: string;
  supportsSelectionOnlySync?: boolean;
  chuanbanThemeActive?: boolean;
  standaloneWindow?: boolean;
}

export type TransportKind = 'ws' | 'rpc' | 'connecting';

export type WsClientMessage =
  | { type: 'auth'; token: string; sessionId?: string; clientId?: string }
  | { type: 'bind_session'; sessionId: string }
  | { type: 'get_state'; sessionId?: string }
  | {
      type: 'sync';
      requestId?: string;
      clientId?: string;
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
    }
  | {
      type: 'dismiss_background_notice';
      requestId?: string;
      sessionId?: string;
      noticeId?: string;
    }
  | {
      type: 'focus_window';
      requestId?: string;
      sessionId?: string;
    }
  | {
      type: 'spawn_window';
      requestId?: string;
      sessionId?: string;
      workspaceDir?: string;
      filePath?: string;
    }
  | {
      type: 'switch_project';
      requestId?: string;
      sessionId?: string;
      workspaceDir: string;
    }
  | {
      type: 'project_shelf';
      requestId?: string;
      sessionId?: string;
      action: 'pin' | 'unpin';
      workspaceDir: string;
      name?: string;
    }
  | {
      type: 'pick_native_path';
      requestId?: string;
      sessionId?: string;
      kind: 'directory' | 'file';
      pinToShelf?: boolean;
    }
  | {
      type: 'pin_add';
      requestId?: string;
      sessionId?: string;
      selection?: SelectionInfo;
      nativeContextActive?: boolean;
    }
  | {
      type: 'pin_remove';
      requestId?: string;
      sessionId?: string;
      pinId: string;
      nativeContextActive?: boolean;
    }
  | {
      type: 'pin_clear';
      requestId?: string;
      sessionId?: string;
      nativeContextActive?: boolean;
    }
  | {
      type: 'update_settings';
      requestId?: string;
      sessionId?: string;
      patch: Partial<AmarkSettings>;
    }
  | {
      type: 'queue_global_handoff';
      requestId?: string;
      sessionId?: string;
      promptPrefix: string;
      selection: SelectionInfo;
      pendingDirective?: PendingHookDirective | null;
    }
  | {
      type: 'clear_global_handoff';
      requestId?: string;
      sessionId?: string;
    }
  | { type: 'save'; requestId?: string; sessionId?: string; docId: string; saveAsPath?: string }
  | { type: 'save_copy'; requestId?: string; sessionId?: string; docId?: string; targetPath: string }
  | { type: 'open_file'; requestId?: string; sessionId?: string; filePath: string }
  | {
      type: 'mount_host_file';
      requestId?: string;
      sessionId?: string;
      resourceUri: string;
      name: string;
      content: string;
    }
  | { type: 'browse_dir'; requestId?: string; sessionId?: string; dirPath?: string }
  | {
      type: 'create_file';
      requestId?: string;
      sessionId?: string;
      dirPath?: string;
      fileName: string;
      initialContent?: string;
    }
  | { type: 'close_to_workspace'; requestId?: string; sessionId?: string }
  | {
      type: 'review';
      requestId?: string;
      sessionId?: string;
      docId: string;
      decision: 'accept' | 'reject' | 'undo_ai' | 'dismiss_ai_undo';
    }
  | {
      type: 'resolve_disk_conflict';
      requestId?: string;
      sessionId?: string;
      docId: string;
      resolution: 'keep_local' | 'load_disk';
    }
  | {
      type: 'plugin_update';
      requestId?: string;
      sessionId?: string;
      action: 'check' | 'install' | 'rollback';
      force?: boolean;
    }
  | {
      type: 'preview_conversation_workspace';
      requestId?: string;
      sessionId?: string;
      filePath: string;
    }
    | {
      type: 'start_conversation';
      requestId?: string;
      idempotencyKey?: string;
      sessionId?: string;
      filePath?: string;
      prompt?: string;
      title?: string;
      model?: string;
      selection?: SelectionInfo | null;
      pendingDirective?: PendingHookDirective | null;
    }
  | {
      type: 'prepare_native_new_conversation';
      requestId?: string;
      sessionId?: string;
      filePath?: string;
      prompt?: string;
      selection?: SelectionInfo | null;
      pendingDirective?: PendingHookDirective | null;
    }
  | {
      type: 'commit_native_new_conversation';
      requestId?: string;
      sessionId?: string;
      handoffId: string;
      conversationId: string;
      filePath?: string;
      selection?: SelectionInfo | null;
    }
  | {
      type: 'abort_native_new_conversation';
      requestId?: string;
      sessionId?: string;
      handoffId: string;
    }
  | { type: 'ping' };

export type WsServerMessage =
  | { type: 'auth_ok'; sessionId: string }
  | { type: 'auth_error'; message: string }
  | { type: 'state'; snapshot: DocumentSnapshot; originClientId?: string }
  | {
      type: 'sync_ack';
      requestId?: string;
      clientId?: string;
      docId?: string;
      revision: string;
      dirty: boolean;
      conflict?: boolean;
      snapshot?: DocumentSnapshot;
    }
  | {
      type: 'workspace_preview';
      requestId?: string;
      preview: WorkspaceProjectPreview;
    }
  | {
      type: 'native_new_prepared';
      requestId?: string;
      prepared: NativeNewConversationPrepared;
    }
  | {
      type: 'conversation_started';
      requestId?: string;
      result: StartConversationResult;
      snapshot?: DocumentSnapshot;
    }
  | { type: 'error'; requestId?: string; code: string; message: string }
  | { type: 'pong' };
