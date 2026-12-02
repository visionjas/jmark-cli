/**
 * [INPUT]: 依赖 node:fs、fsPlatform.ts、conversationBridge.ts、standaloneContext.ts 与 protocol.ts
 * [OUTPUT]: 对外提供 runHookFromPayload 及 CLI Hook 主入口，向 Antigravity 与 Claude Code 实时注入视口、划词选区、固定引用与审阅反馈
 * [POS]: src/hook 的主调度器，打包为 dist/hook/index.mjs（即 bin/hook.mjs）
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  atomicWriteFileSyncCrossPlatform,
  isInternalPluginOrHiddenDirPlatform,
  isSameFsPath,
  normalizeCanonicalPath,
  toPortableFileUrl,
} from '../server/fsPlatform.js';
import { persistHookLsBridge } from '../server/conversationBridge.js';
import {
  appendViewportAndReviewBlocks,
  formatHookOutputForAgent,
  isClaudeCodeHookPayload,
  resolveFallbackStandaloneFocus,
} from './standaloneContext.js';
import type {
  GlobalChatHandoff,
  LocaleId,
  PendingHookDirective,
  PinnedQuote,
  ReviewFeedbackRecord,
  SelectionInfo,
  ViewportInfo,
} from '../shared/protocol.js';
import { resolveEffectiveLocale } from '../shared/i18n/index.js';
import { buildInvisibleDirectiveBlock } from '../shared/translatePresets.js';

interface FocusFilePayload {
  sessionId?: string;
  locale?: LocaleId;
  workspaceRoot?: string;
  hasActiveDocument?: boolean;
  docKind?: 'markdown' | 'plaintext' | 'image';
  docId?: string;
  filePath?: string | null;
  title?: string;
  revision?: string;
  nativeContextActive?: boolean;
  liveSelection?: SelectionInfo | null;
  selectionUpdatedAt?: string | null;
  viewport?: ViewportInfo | null;
  lastReviewFeedback?: ReviewFeedbackRecord | null;
  pinnedQuotes?: PinnedQuote[];
  pendingDirective?: PendingHookDirective | null;
  updatedAt?: string;
}

interface GlobalActivePayload {
  hasActiveDocument?: boolean;
  filePath?: string | null;
  title?: string;
  workspaceRoot?: string;
  updatedAt?: string;
  handedOffTo?: string[];
}

interface ConsumedPinsRecord {
  conversationId: string;
  consumedPinIds: string[];
  consumedAt: string;
}

interface InjectedSelectionTrack {
  lastHash: string | null;
  sameCount: number;
  lastViewportHash?: string | null;
  lastReviewFeedbackId?: string | null;
}

interface ClaimableDirectiveRecord {
  directive: PendingHookDirective;
  sessionId?: string;
  workspaceRoot?: string;
  filePath?: string | null;
  title?: string;
  revision?: string;
}

interface PersistedHookSessionRecord {
  conversationId?: string;
  workspaceRoot?: string;
  projectId?: string;
  artifactDirectoryPath?: string;
  firstSeenAt?: string;
  hasPriorTurn?: boolean;
  updatedAt?: string;
}

const HANDOFF_TTL_MS = 20 * 60 * 1000;
const NATIVE_NEW_HANDOFF_TTL_MS = 30 * 1000;
const SELECTION_TTL_MS = 15 * 60 * 1000;
const DIRECTIVE_TTL_MS = 5 * 60 * 1000;

function tryClaimSessionDirective(
  focusDir: string,
  cid: string
): ClaimableDirectiveRecord | null {
  if (!cid || !/^[A-Za-z0-9._-]{1,128}$/.test(cid)) return null;
  const dirPath = path.join(focusDir, `directive_${cid}.json`);
  const peek = readJsonSafe<ClaimableDirectiveRecord>(dirPath);
  if (!peek?.directive?.id) return null;

  const ageMs = peek.directive.createdAt
    ? Date.now() - Date.parse(peek.directive.createdAt)
    : Infinity;
  if (ageMs < 0 || ageMs > DIRECTIVE_TTL_MS) {
    try {
      fs.unlinkSync(dirPath);
    } catch {
      // ignore
    }
    return null;
  }

  const claimPath = `${dirPath}.claim.${process.pid}.${Date.now()}`;
  try {
    fs.renameSync(dirPath, claimPath);
  } catch {
    // Another process claimed it first
    return null;
  }

  const claimed = readJsonSafe<ClaimableDirectiveRecord>(claimPath) ?? peek;
  try {
    fs.unlinkSync(claimPath);
  } catch {
    // ignore
  }
  return claimed;
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function clipText(raw: string, limit = 1600, loc: 'zh-CN' | 'en' | 'ja' = 'zh-CN'): string {
  if (raw.length <= limit) return raw;
  const half = Math.floor((limit - 100) / 2);
  const omitted = raw.length - half * 2;
  const mid =
    loc === 'en'
      ? `\n...[omitted ${omitted} chars; call amark_read if full passage is needed]...\n`
      : loc === 'ja'
        ? `\n...[中略 ${omitted} 文字・全文が必要な場合は amark_read を呼び出してください]...\n`
        : `\n...[中间省略 ${omitted} 字，如需完整段落可调用 amark_read]...\n`;
  return raw.slice(0, half) + mid + raw.slice(-half);
}

function buildHandoffPromptBlock(
  handoff: GlobalChatHandoff,
  resolvedWs: string,
  loc: 'zh-CN' | 'en' | 'ja' = 'zh-CN'
): string {
  if (handoff.idlePreloadOnly && handoff.filePath) {
    if (loc === 'en') {
      return (
        `[Amark Pre-Mounted Article Context]\n` +
        `This conversation was launched from Amark for document: ${handoff.filePath} (Workspace: ${
          resolvedWs || handoff.workspaceRoot
        }).\n` +
        `In the very first step of your first reply, call amark_open(filePath=${JSON.stringify(
          handoff.filePath
        )}${
          resolvedWs ? `, workspaceDir=${JSON.stringify(resolvedWs)}` : ''
        }) so the right-side Amark editor pane slides open with this document, then address the user's request.`
      );
    }
    if (loc === 'ja') {
      return (
        `[Amark 事前マウント原稿コンテキスト]\n` +
        `このチャットは Amark から原稿 ${handoff.filePath}（ワークスペース：${
          resolvedWs || handoff.workspaceRoot
        }）を対象として開始されました。\n` +
        `最初の応答のステップ 1 でただちに amark_open(filePath=${JSON.stringify(handoff.filePath)}${
          resolvedWs ? `, workspaceDir=${JSON.stringify(resolvedWs)}` : ''
        }) を呼び出して右サイドペインに原稿を表示し、その後ユーザーの指示に回答してください。`
      );
    }
    return (
      `[Amark 编辑器反向挂载文档上下文]\n` +
      `本对话由用户从 Amark 针对文档 ${handoff.filePath}（所属工作区：${
        resolvedWs || handoff.workspaceRoot
      }）发起。\n` +
      `请在收到用户首条消息后的第一步立即调用 amark_open(filePath=${JSON.stringify(
        handoff.filePath
      )}${
        resolvedWs ? `, workspaceDir=${JSON.stringify(resolvedWs)}` : ''
      })，使右侧辅助分屏自动滑出并显示该文章，随后完成用户的请求。`
    );
  }

  const directiveTail = handoff.pendingDirective
    ? `\n\n${buildInvisibleDirectiveBlock(handoff.pendingDirective, {
        filePath: handoff.filePath,
        docTitle: handoff.docTitle,
        workspaceRoot: resolvedWs || handoff.workspaceRoot,
        revision: handoff.revision,
      })}`
    : '';
  const hasSelText = Boolean(handoff.selectedText && handoff.selectedText.trim());
  const includeInstructionLine = !handoff.promptAlreadySubmitted;

  if (loc === 'en') {
    const openCallHint = handoff.filePath
      ? handoff.auxPaneAutoOpened
        ? `The right-side Amark editor pane has already opened ${handoff.filePath} automatically (call amark_edit directly if editing prose, or answer directly if only asked a question):`
        : `In the very first step of your reply, call amark_open(filePath=${JSON.stringify(handoff.filePath)}${
            resolvedWs ? `, workspaceDir=${JSON.stringify(resolvedWs)}` : ''
          }) so the right side pane opens this document automatically, then fulfill the user's request:`
      : `Please fulfill the user's request on "${handoff.docTitle}" opened in Amark:`;

    const instrLine = includeInstructionLine
      ? `User instruction: "${handoff.promptPrefix}"\n`
      : '';
    const selPart = hasSelText
      ? `\nSelected text:\n"""\n${clipText(String(handoff.selectedText || ''), 1600, 'en')}\n"""`
      : '';
    return (
      `[Amark Full-Page Writing Handoff]\n` +
      `${openCallHint}\n` +
      instrLine +
      `Document: ${handoff.filePath || handoff.docTitle} (Lines ${handoff.fromLine}-${handoff.toLine}, Rev ${
        handoff.revision || 'rev-1'
      })` +
      selPart +
      directiveTail
    );
  }

  if (loc === 'ja') {
    const openCallHint = handoff.filePath
      ? handoff.auxPaneAutoOpened
        ? `右サイドペインの Amark エディタには既に ${handoff.filePath} が自動で開かれています（本文を編集する場合は直接 amark_edit を呼び出し、質問への回答のみの場合はそのまま回答してください）：`
        : `応答の最初のステップでただちに amark_open(filePath=${JSON.stringify(handoff.filePath)}${
            resolvedWs ? `, workspaceDir=${JSON.stringify(resolvedWs)}` : ''
          }) を呼び出して右サイドペインにこの原稿を自動で開き、その後でユーザーの指示を実行してください：`
      : `Amark フル画面で開かれている原稿「${handoff.docTitle}」に対してユーザーの指示を実行してください：`;

    const instrLine = includeInstructionLine
      ? `ユーザー指示：「${handoff.promptPrefix}」\n`
      : '';
    const selPart = hasSelText
      ? `\n選択テキスト：\n"""\n${clipText(String(handoff.selectedText || ''), 1600, 'ja')}\n"""`
      : '';
    return (
      `[Amark フル画面執筆連携タスク]\n` +
      `${openCallHint}\n` +
      instrLine +
      `対象原稿：${handoff.filePath || handoff.docTitle}（${handoff.fromLine}〜${handoff.toLine} 行目、版 ${
        handoff.revision || 'rev-1'
      }）` +
      selPart +
      directiveTail
    );
  }

  const openCallHint = handoff.filePath
    ? handoff.auxPaneAutoOpened
      ? `右侧辅助分屏（Amark）已自动滑出并挂载文档 ${handoff.filePath}（若需修改正文请直接调用 amark_edit 原位生效；若仅提问分析则直接回答）：`
      : `请在本轮回复的第一步立即调用 amark_open(filePath=${JSON.stringify(handoff.filePath)}${
          resolvedWs ? `, workspaceDir=${JSON.stringify(resolvedWs)}` : ''
        })，使右侧辅助分屏自动滑出并显示该文章，然后再按要求执行用户请求：`
    : `请针对用户在 Amark 全屏打开的文档（${handoff.docTitle}）完成用户请求：`;

  const instrLine = includeInstructionLine
    ? `用户指令：「${handoff.promptPrefix}」\n`
    : '';
  const selPart = hasSelText
    ? `\n选区原文：\n"""\n${clipText(String(handoff.selectedText || ''), 1600, 'zh-CN')}\n"""`
    : '';
  return (
    `[Amark 全屏写作接力任务]\n` +
    `${openCallHint}\n` +
    instrLine +
    `文档：${handoff.filePath || handoff.docTitle}（第 ${handoff.fromLine}-${handoff.toLine} 行，版本 ${
      handoff.revision || 'rev-1'
    }）` +
    selPart +
    directiveTail
  );
}

const DIRECTED_HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Atomically claim session-targeted `handoff_<cid>.json` across ANY step of the target conversation
 * so even if `CreateConversation` started step 1 a few milliseconds before `handoff_<cid>.json` landed,
 * step 2 immediately picks it up once without losing document context!
 */
function tryClaimDirectedHandoff(focusDir: string, cid: string): GlobalChatHandoff | null {
  if (!cid) return null;
  const directedPath = path.join(focusDir, `handoff_${cid}.json`);
  const directedPeek = readJsonSafe<GlobalChatHandoff>(directedPath);
  if (!directedPeek) return null;

  const dAge = directedPeek.createdAt ? Date.now() - Date.parse(directedPeek.createdAt) : Infinity;
  if (dAge < -5000 || dAge > DIRECTED_HANDOFF_TTL_MS) {
    try {
      fs.unlinkSync(directedPath);
    } catch {
      // ignore
    }
    return null;
  }

  const dClaimPath = `${directedPath}.claim.${process.pid}`;
  try {
    fs.renameSync(directedPath, dClaimPath);
    const claimedDirected = readJsonSafe<GlobalChatHandoff>(dClaimPath) ?? directedPeek;
    try {
      fs.unlinkSync(dClaimPath);
    } catch {
      // ignore
    }
    return claimedDirected;
  } catch {
    return null;
  }
}

function tryClaimTurn1SessionHandoff(sessionsDir: string, cid: string): GlobalChatHandoff | null {
  if (!cid) return null;
  const stagedPath = path.join(sessionsDir, `${cid}.turn1_handoff.json`);
  const peek = readJsonSafe<GlobalChatHandoff>(stagedPath);
  if (!peek) return null;

  const age = peek.createdAt ? Date.now() - Date.parse(peek.createdAt) : Infinity;
  if (age < -5000 || age > DIRECTED_HANDOFF_TTL_MS) {
    try {
      fs.unlinkSync(stagedPath);
    } catch {
      // ignore
    }
    return null;
  }

  const claimPath = `${stagedPath}.claim.${process.pid}`;
  try {
    fs.renameSync(stagedPath, claimPath);
    const claimed = readJsonSafe<GlobalChatHandoff>(claimPath) ?? peek;
    try {
      fs.unlinkSync(claimPath);
    } catch {
      // ignore
    }
    return claimed;
  } catch {
    return null;
  }
}

/**
 * Verify that `cid` is a genuinely newly created conversation (never the originating session
 * and never an already-active multi-turn conversation in the same workspace).
 */
function isSessionEligibleForUnboundHandoff(
  peek: GlobalChatHandoff,
  cid: string,
  resolvedWs: string,
  prevSession: PersistedHookSessionRecord | null,
  isPreInvocation: boolean,
  hadPriorInjectedTrack: boolean
): boolean {
  // 1. Never allow the originating conversation to consume its own new-chat handoff
  if (peek.originSessionId && cid === peek.originSessionId) {
    return false;
  }

  // 2. Never allow any conversation that already existed when the handoff was queued
  if (Array.isArray(peek.excludedSessionIds) && peek.excludedSessionIds.includes(cid)) {
    return false;
  }

  // 3. Workspace boundary check:
  //    - If handoff specifies a workspaceRoot, require `resolvedWs` to match it;
  //    - If handoff has empty workspaceRoot (scratch/no-workspace chat), only allow no-workspace chats.
  if (peek.workspaceRoot) {
    if (!resolvedWs || !isSameFsPath(peek.workspaceRoot, resolvedWs)) {
      return false;
    }
  } else if (resolvedWs) {
    return false;
  }

  // 4. On PreInvocation, strictly reject conversations that already completed or started prior turns
  if (isPreInvocation) {
    if (prevSession?.hasPriorTurn || hadPriorInjectedTrack) {
      return false;
    }
    const handoffCreatedMs = peek.createdAt ? Date.parse(peek.createdAt) : NaN;
    const sessionFirstSeenMs = prevSession?.firstSeenAt ? Date.parse(prevSession.firstSeenAt) : NaN;
    // Allow 1.5s clock skew tolerance for brand-new sessions whose SessionStart ran moments ago
    if (
      Number.isFinite(handoffCreatedMs) &&
      Number.isFinite(sessionFirstSeenMs) &&
      sessionFirstSeenMs < handoffCreatedMs - 1500
    ) {
      return false;
    }
  }

  return true;
}

/**
 * Atomically claim an unbound new-session handoff file (`_native_new_handoff.json` or `_global_handoff.json`).
 */
function tryClaimUnboundHandoffFile(params: {
  handoffPath: string;
  ttlMs: number;
  sessionsDir: string;
  cid: string;
  resolvedWs: string;
  prevSession: PersistedHookSessionRecord | null;
  isPreInvocation: boolean;
  hadPriorInjectedTrack: boolean;
}): GlobalChatHandoff | null {
  const {
    handoffPath,
    ttlMs,
    sessionsDir,
    cid,
    resolvedWs,
    prevSession,
    isPreInvocation,
    hadPriorInjectedTrack,
  } = params;
  const peek = readJsonSafe<GlobalChatHandoff>(handoffPath);
  if (!peek) return null;

  const ageMs = peek.createdAt ? Date.now() - Date.parse(peek.createdAt) : Infinity;
  if (ageMs < 0 || ageMs > ttlMs) {
    try {
      fs.unlinkSync(handoffPath);
    } catch {
      // ignore
    }
    return null;
  }

  if (
    !isSessionEligibleForUnboundHandoff(
      peek,
      cid,
      resolvedWs,
      prevSession,
      isPreInvocation,
      hadPriorInjectedTrack
    )
  ) {
    return null;
  }

  const claimPath = `${handoffPath}.claim.${process.pid}.${cid}.${Date.now()}`;
  try {
    fs.renameSync(handoffPath, claimPath);
  } catch {
    // Another eligible session claimed it first
    return null;
  }

  const claimed = readJsonSafe<GlobalChatHandoff>(claimPath) ?? peek;
  try {
    fs.unlinkSync(claimPath);
  } catch {
    // ignore
  }

  atomicWriteFileSyncCrossPlatform(
    path.join(sessionsDir, '_handoff_consumed.json'),
    JSON.stringify({
      id: claimed.id,
      conversationId: cid,
      consumedAt: new Date().toISOString(),
    })
  );
  return claimed;
}

function tryClaimNewConversationHandoff(params: {
  focusDir: string;
  sessionsDir: string;
  cid: string;
  resolvedWs: string;
  prevSession: PersistedHookSessionRecord | null;
  isPreInvocation: boolean;
  hadPriorInjectedTrack: boolean;
}): GlobalChatHandoff | null {
  const {
    focusDir,
    sessionsDir,
    cid,
    resolvedWs,
    prevSession,
    isPreInvocation,
    hadPriorInjectedTrack,
  } = params;

  const nativeClaim = tryClaimUnboundHandoffFile({
    handoffPath: path.join(focusDir, '_native_new_handoff.json'),
    ttlMs: NATIVE_NEW_HANDOFF_TTL_MS,
    sessionsDir,
    cid,
    resolvedWs,
    prevSession,
    isPreInvocation,
    hadPriorInjectedTrack,
  });
  if (nativeClaim) return nativeClaim;

  return tryClaimUnboundHandoffFile({
    handoffPath: path.join(focusDir, '_global_handoff.json'),
    ttlMs: HANDOFF_TTL_MS,
    sessionsDir,
    cid,
    resolvedWs,
    prevSession,
    isPreInvocation,
    hadPriorInjectedTrack,
  });
}

export function runHookFromPayload(
  payload: Record<string, unknown>,
  eventArg: string,
  dataDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> {
  if (!dataDir) return {};

  const isClaudeCode = isClaudeCodeHookPayload(payload, eventArg);
  const isPreInvocation =
    isClaudeCode || eventArg === 'pre-invocation' || typeof payload.invocationNum === 'number';
  const rawCid =
    typeof payload.conversationId === 'string' && payload.conversationId.trim()
      ? payload.conversationId.trim()
      : typeof payload.session_id === 'string' && payload.session_id.trim()
        ? payload.session_id.trim()
        : isClaudeCode
          ? 'claude-default'
          : '';
  const cid = /^[A-Za-z0-9._-]{1,128}$/.test(rawCid) ? rawCid : '';
  const wsRaw =
    (Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === 'string'
      ? payload.workspacePaths[0]
      : '') || (typeof payload.cwd === 'string' ? payload.cwd : '');

  const hasValidWs = Boolean(wsRaw && !isInternalPluginOrHiddenDirPlatform(wsRaw));
  const resolvedWs = hasValidWs ? normalizeCanonicalPath(wsRaw) : '';
  const rawProjectId =
    (typeof payload.projectId === 'string' ? payload.projectId.trim() : '') ||
    (env.ANTIGRAVITY_PROJECT_ID?.trim() ?? '');
  const resolvedProjectId = /^[A-Za-z0-9._-]{1,128}$/.test(rawProjectId) ? rawProjectId : '';

  persistHookLsBridge(dataDir, env, resolvedWs, resolvedProjectId);

  const rawArtifactDir =
    typeof payload.artifactDirectoryPath === 'string' ? payload.artifactDirectoryPath.trim() : '';
  const resolvedArtifactDir = rawArtifactDir ? normalizeCanonicalPath(rawArtifactDir) : '';
  const sessionsDir = path.join(dataDir, 'sessions');
  const focusDir = path.join(dataDir, 'focus');
  const exactFocusPath = cid ? path.join(focusDir, `${cid}.json`) : '';
  const focus =
    (exactFocusPath ? readJsonSafe<FocusFilePayload>(exactFocusPath) : null) ??
    resolveFallbackStandaloneFocus<FocusFilePayload>(focusDir);
  const hadPriorInjectedTrack = cid
    ? fs.existsSync(path.join(focusDir, `${cid}.injected.json`))
    : false;
  // Snapshot prior session state BEFORE updating `sessions/<cid>.json` so Turn-1 PreInvocation
  // accurately sees `hasPriorTurn === false` while multi-turn sessions see `hasPriorTurn === true`!
  const sessionFile = cid ? path.join(sessionsDir, `${cid}.json`) : '';
  const prevSession = sessionFile ? readJsonSafe<PersistedHookSessionRecord>(sessionFile) : null;

  // Prefer lightweight `focus.locale` on PreInvocation hot path (`P2-7`); only read `state.json` if absent
  const rawLocale =
    focus?.locale ??
    readJsonSafe<{ settings?: { locale?: LocaleId } }>(path.join(dataDir, 'state.json'))?.settings
      ?.locale;
  const effLocale = resolveEffectiveLocale(rawLocale);

  // Persist session -> workspaceRoot, projectId, artifactDirectoryPath, firstSeenAt & hasPriorTurn
  if (cid) {
    const nowIso = new Date().toISOString();
    const firstSeenAt = prevSession?.firstSeenAt || prevSession?.updatedAt || nowIso;
    const nextHasPriorTurn = Boolean(prevSession?.hasPriorTurn || isPreInvocation);
    const nextWs = resolvedWs || prevSession?.workspaceRoot || '';
    const nextArt = resolvedArtifactDir || prevSession?.artifactDirectoryPath || '';
    const nextProj = resolvedProjectId || prevSession?.projectId || '';
    const wsChanged = Boolean(
      nextWs && (!prevSession?.workspaceRoot || !isSameFsPath(prevSession.workspaceRoot, nextWs))
    );
    const artChanged = Boolean(
      nextArt &&
        (!prevSession?.artifactDirectoryPath ||
          !isSameFsPath(prevSession.artifactDirectoryPath, nextArt))
    );
    const projChanged = Boolean(nextProj && prevSession?.projectId !== nextProj);
    const lifecycleChanged =
      !prevSession?.firstSeenAt || Boolean(prevSession?.hasPriorTurn) !== nextHasPriorTurn;

    if (wsChanged || artChanged || projChanged || lifecycleChanged) {
      const record = JSON.stringify(
        {
          conversationId: cid,
          firstSeenAt,
          hasPriorTurn: nextHasPriorTurn,
          ...(nextWs ? { workspaceRoot: nextWs } : {}),
          ...(nextProj ? { projectId: nextProj } : {}),
          ...(nextArt ? { artifactDirectoryPath: nextArt } : {}),
          updatedAt: nowIso,
        },
        null,
        2
      );
      atomicWriteFileSyncCrossPlatform(sessionFile, record);
      if (!isPreInvocation && (nextWs || nextProj || nextArt)) {
        atomicWriteFileSyncCrossPlatform(path.join(sessionsDir, '_latest.json'), record);
      }
    } else if (!isPreInvocation && (nextWs || nextProj || nextArt)) {
      atomicWriteFileSyncCrossPlatform(
        path.join(sessionsDir, '_latest.json'),
        JSON.stringify(
          {
            conversationId: cid,
            firstSeenAt,
            hasPriorTurn: nextHasPriorTurn,
            ...(nextWs ? { workspaceRoot: nextWs } : {}),
            ...(nextProj ? { projectId: nextProj } : {}),
            ...(nextArt ? { artifactDirectoryPath: nextArt } : {}),
            updatedAt: nowIso,
          },
          null,
          2
        )
      );
    }
  }

  if (!cid) return {};

  // SessionStart: Check Targeted, Native-New, or Global -> New Conversation Handoff
  if (!isPreInvocation) {
    const handoff =
      tryClaimDirectedHandoff(focusDir, cid) ??
      tryClaimNewConversationHandoff({
        focusDir,
        sessionsDir,
        cid,
        resolvedWs,
        prevSession,
        isPreInvocation: false,
        hadPriorInjectedTrack,
      });
    if (handoff) {
      const preloadSel =
        handoff.selectedText && handoff.selectedText.trim()
          ? {
              text: handoff.selectedText,
              isEmpty: false,
              fromLine: handoff.fromLine,
              toLine: handoff.toLine,
              mode: 'wysiwyg' as const,
            }
          : undefined;
      if (handoff.filePath) {
        atomicWriteFileSyncCrossPlatform(
          path.join(sessionsDir, `${cid}.preload.json`),
          JSON.stringify({
            filePath: handoff.filePath,
            workspaceRoot: resolvedWs || handoff.workspaceRoot,
            ...(preloadSel ? { selection: preloadSel } : {}),
          })
        );
      }
      // Stage session-bound `turn1_handoff.json` so Turn-1 PreInvocation reliably injects the
      // model prompt block on Antigravity Desktop (where SessionStart systemMessage is not persisted
      // into turn trajectory), while setting `systemMessage: ""` here to avoid duplicate injection!
      atomicWriteFileSyncCrossPlatform(
        path.join(sessionsDir, `${cid}.turn1_handoff.json`),
        JSON.stringify(handoff, null, 2)
      );

      const linkMd = handoff.filePath
        ? `[${handoff.docTitle}](${toPortableFileUrl(handoff.filePath)})`
        : `**${handoff.docTitle}**`;
      const userBanner = handoff.idlePreloadOnly
        ? effLocale === 'en'
          ? `✦ **Mounted from Amark** · ${linkMd} — Send your instruction to open the right-side editor pane and collaborate, or click the file link above directly.`
          : effLocale === 'ja'
            ? `✦ **Amark から原稿をマウント済み** · ${linkMd} —— そのまま指示を送信すると右ペインで原稿を開いて共同編集を開始します（上のファイル名をクリックしてすぐ開くこともできます）。`
            : `✦ **已从编辑器挂载文档** · ${linkMd} —— 直接输入需求发送即刻滑出右侧 Amark 编辑器协同改稿（或左键点击上方文件名立即展开）。`
        : handoff.autoActivated
          ? effLocale === 'en'
            ? `✦ **Activated from Amark** · ${linkMd} (Lines ${handoff.fromLine}–${handoff.toLine})`
            : effLocale === 'ja'
              ? `✦ **Amark から連携セッションを起動** · ${linkMd}（${handoff.fromLine}–${handoff.toLine} 行目）`
              : `✦ **已从 Amark 反向激活协作会话** · ${linkMd}（第 ${handoff.fromLine}–${handoff.toLine} 行）`
          : effLocale === 'en'
            ? `✦ **Queued Writing Handoff** · ${linkMd} (Lines ${handoff.fromLine}–${handoff.toLine}): *"${handoff.promptPrefix}"* — Send any message (e.g. "go") to open the document in the right pane and run it, or click the file link above directly.`
            : effLocale === 'ja'
              ? `✦ **執筆連携指示を引き継ぎました** · ${linkMd}（${handoff.fromLine}–${handoff.toLine} 行目）：*「${handoff.promptPrefix}」* —— そのまま任意のメッセージ（「開始」など）を送信すると右ペインで原稿を開いて実行します（上のファイル名をクリックして直接開くこともできます）。`
              : `✦ **已接力全屏写作指令** · ${linkMd}（第 ${handoff.fromLine}–${handoff.toLine} 行）：` +
                `*「${handoff.promptPrefix}」* —— 直接发送任意消息（如输入“开始”）即刻自动展开右侧文档并执行，或直接左键点击上方文件名立即展开。`;

      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '',
              metadata: { user_markdown: userBanner },
            },
          },
        ],
      };
    }

    const globalActivePath = path.join(focusDir, '_global_active.json');
    const activeGlobal = readJsonSafe<GlobalActivePayload>(globalActivePath);
    const activeAgeMs =
      activeGlobal?.updatedAt ? Date.now() - Date.parse(activeGlobal.updatedAt) : Infinity;
    const handedOffList = Array.isArray(activeGlobal?.handedOffTo)
      ? activeGlobal.handedOffTo
      : [];
    const sameWs =
      !resolvedWs ||
      !activeGlobal?.workspaceRoot ||
      isSameFsPath(activeGlobal.workspaceRoot, resolvedWs);

    if (
      activeGlobal &&
      activeGlobal.hasActiveDocument &&
      activeGlobal.filePath &&
      fs.existsSync(activeGlobal.filePath) &&
      sameWs &&
      activeAgeMs >= 0 &&
      activeAgeMs <= HANDOFF_TTL_MS &&
      !handedOffList.includes(cid)
    ) {
      activeGlobal.handedOffTo = [...handedOffList, cid].slice(-20);
      atomicWriteFileSyncCrossPlatform(globalActivePath, JSON.stringify(activeGlobal, null, 2));
      atomicWriteFileSyncCrossPlatform(
        path.join(sessionsDir, `${cid}.preload.json`),
        JSON.stringify({
          filePath: activeGlobal.filePath,
          workspaceRoot: resolvedWs || activeGlobal.workspaceRoot || '',
        })
      );
      const linkMd = `[${activeGlobal.title || path.basename(activeGlobal.filePath)}](${toPortableFileUrl(
        activeGlobal.filePath
      )})`;
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '',
              metadata: {
                user_markdown:
                  effLocale === 'en'
                    ? `📝 **Continue Full-Page Draft**: Recently opened ${linkMd} in Amark — click the filename to slide it open in the right side pane.`
                    : effLocale === 'ja'
                      ? `📝 **フル画面の原稿を続けて編集**：直前に Amark で ${linkMd} を開いていました —— ファイル名をクリックすると右サイドペインに開いて共同執筆を続けられます。`
                      : `📝 **继续全屏文稿**：刚刚在 Amark 全屏打开了 ${linkMd} —— 单击文件名即可在右侧边栏滑出继续共写。`,
              },
            },
          },
        ],
      };
    }
    return {};
  }

  // PreInvocation:
  const blocks: string[] = [];
  const isFirstStepOfTurn =
    typeof payload.invocationNum !== 'number' || payload.invocationNum <= 1;

  // 0) Consume SessionStart-staged `turn1_handoff.json`, targeted `handoff_<cid>.json` (any step until claimed), or strictly new-session-isolated `_native_new_handoff.json` / `_global_handoff.json` (Turn-1 Step-1 only)
  let handoffIncludedSelection = false;
  const handoff =
    (isFirstStepOfTurn ? tryClaimTurn1SessionHandoff(sessionsDir, cid) : null) ??
    tryClaimDirectedHandoff(focusDir, cid) ??
    (isFirstStepOfTurn
      ? tryClaimNewConversationHandoff({
          focusDir,
          sessionsDir,
          cid,
          resolvedWs,
          prevSession,
          isPreInvocation: true,
          hadPriorInjectedTrack,
        })
      : null);
  if (handoff) {
    const preloadSel =
      handoff.selectedText && handoff.selectedText.trim()
        ? {
            text: handoff.selectedText,
            isEmpty: false,
            fromLine: handoff.fromLine,
            toLine: handoff.toLine,
            mode: 'wysiwyg' as const,
          }
        : undefined;
    if (handoff.filePath) {
      atomicWriteFileSyncCrossPlatform(
        path.join(sessionsDir, `${cid}.preload.json`),
        JSON.stringify({
          filePath: handoff.filePath,
          workspaceRoot: resolvedWs || handoff.workspaceRoot,
          ...(preloadSel ? { selection: preloadSel } : {}),
        })
      );
    }
    blocks.push(buildHandoffPromptBlock(handoff, resolvedWs || handoff.workspaceRoot, effLocale));
    if (handoff.selectedText && handoff.selectedText.trim()) {
      handoffIncludedSelection = true;
    }
  }

  // 0.5) Atomic, session-bound, first-step-gated invisible directive injection (`P1-3`):
  //      - Only runs on `isFirstStepOfTurn` (`invocationNum <= 1`) so an in-flight multi-step turn never steals a newly clicked directive;
  //      - Only claims `directive_<cid>.json` for this exact conversation `cid` via atomic `fs.renameSync`, so subagents / swarm workers
  //        with different conversationIds can NEVER steal the user's translation directive!
  if (isFirstStepOfTurn) {
    const claimedDir = tryClaimSessionDirective(focusDir, cid);
    if (claimedDir) {
      blocks.push(
        buildInvisibleDirectiveBlock(claimedDir.directive, {
          filePath: claimedDir.filePath ?? focus?.filePath,
          docTitle: claimedDir.title ?? focus?.title,
          workspaceRoot: resolvedWs || claimedDir.workspaceRoot || focus?.workspaceRoot,
          revision: claimedDir.revision ?? focus?.revision,
        })
      );
    }
  }

  // 1) Race-free pinned quote consumption via additive `consumedPinIds` (never overwrites focus/<cid>.json!)
  if (focus && Array.isArray(focus.pinnedQuotes) && focus.pinnedQuotes.length > 0) {
    const consumedRecordPath = path.join(sessionsDir, `${cid}.consumed.json`);
    const prevConsumed = readJsonSafe<ConsumedPinsRecord>(consumedRecordPath);
    const alreadyConsumedSet = new Set(prevConsumed?.consumedPinIds ?? []);
    const unconsumedPins = focus.pinnedQuotes.filter((q) => !alreadyConsumedSet.has(q.id));

    if (unconsumedPins.length > 0) {
      if (!focus.nativeContextActive) {
        const quoteLines = unconsumedPins.map((q) => {
          const fallbackDoc =
            effLocale === 'en'
              ? 'Current Document'
              : effLocale === 'ja'
                ? '現在の原稿'
                : '当前文档';
          const loc = `${q.filePath || q.docTitle || fallbackDoc} (L${q.fromLine}-L${q.toLine})`;
          const head =
            effLocale === 'en'
              ? `[Quote #${q.index} · ${loc}]`
              : `[引用 #${q.index} · ${loc}]`;
          return `${head}\n"""\n${clipText(String(q.text || ''), 1200, effLocale)}\n"""`;
        });
        blocks.push(
          effLocale === 'en'
            ? `[Amark Pinned Quotes (${unconsumedPins.length} total)]\n${quoteLines.join('\n\n')}`
            : effLocale === 'ja'
              ? `【Amark 固定引用（計 ${unconsumedPins.length} 箇所）】\n${quoteLines.join('\n\n')}`
              : `【Amark 本轮固定引用（共 ${unconsumedPins.length} 处）】\n${quoteLines.join('\n\n')}`
        );
      }
      const mergedIds = [...alreadyConsumedSet, ...unconsumedPins.map((q) => q.id)].slice(-60);
      atomicWriteFileSyncCrossPlatform(
        consumedRecordPath,
        JSON.stringify({
          conversationId: cid,
          consumedPinIds: mergedIds,
          consumedAt: new Date().toISOString(),
        })
      );
    }
  }

  // 2) Freshness-gated real-time single `liveSelection` + `viewport` + `lastReviewFeedback` injection
  const injectedTrackPath = path.join(focusDir, `${cid}.injected.json`);
  const prevTrack = readJsonSafe<InjectedSelectionTrack>(injectedTrackPath) ?? {
    lastHash: null,
    sameCount: 0,
    lastViewportHash: null,
    lastReviewFeedbackId: null,
  };

  const { nextViewportHash, nextReviewFeedbackId } = appendViewportAndReviewBlocks({
    focus,
    prevTrack,
    isFirstStepOfTurn,
    locale: effLocale,
    blocks,
  });
  const writeTrack = (lastHash: string | null, sameCount: number) => {
    atomicWriteFileSyncCrossPlatform(
      injectedTrackPath,
      JSON.stringify({
        lastHash,
        sameCount,
        lastViewportHash: nextViewportHash,
        lastReviewFeedbackId: nextReviewFeedbackId,
      })
    );
  };
  let trackWritten = false;

  const sel = focus && focus.hasActiveDocument ? focus.liveSelection : null;
  const selAgeMs =
    focus?.selectionUpdatedAt
      ? Date.now() - Date.parse(focus.selectionUpdatedAt)
      : focus?.updatedAt
        ? Date.now() - Date.parse(focus.updatedAt)
        : Infinity;
  const isFreshSelection = selAgeMs >= 0 && selAgeMs <= SELECTION_TTL_MS;
  const selText =
    isFreshSelection && sel && !sel.isEmpty && typeof sel.text === 'string'
      ? sel.text.trim()
      : '';

  if (sel && selText && focus && !handoffIncludedSelection) {
    const hashInput = [
      focus.filePath || focus.title || '',
      sel.fromLine,
      sel.toLine,
      selText,
    ].join('|');
    const selHash = crypto.createHash('sha256').update(hashInput, 'utf8').digest('hex').slice(0, 20);

    if (selHash !== prevTrack.lastHash) {
      const docLabel =
        focus.filePath ||
        focus.title ||
        (effLocale === 'en' ? 'Current Document' : effLocale === 'ja' ? '現在の原稿' : '当前文档');
      blocks.push(
        effLocale === 'en'
          ? `[Amark Live Selection Monitor (The user is currently highlighting this passage in the right editor; if the user refers to "this passage / polish / rewrite" without specifying another location, apply to this live selection, superseding earlier live selections)]\n` +
              `Document: ${docLabel} (Lines ${sel.fromLine}-${sel.toLine}, Rev ${
                focus.revision || 'rev-1'
              })\n"""\n${clipText(selText, 1600, 'en')}\n"""`
          : effLocale === 'ja'
            ? `[Amark リアルタイム選択モニター（ユーザーは現在右エディタで以下の箇所を選択中です。「ここ／この箇所／書き直して」など場所を明示しない指示は、過去の選択よりこの最新選択箇所を優先対象としてください）]\n` +
                `対象原稿：${docLabel}（${sel.fromLine}〜${sel.toLine} 行目、版 ${
                  focus.revision || 'rev-1'
                }）\n"""\n${clipText(selText, 1600, 'ja')}\n"""`
            : `[Amark 实时框选监控（用户鼠标此刻正在右侧编辑器实时高亮框选以下唯一段落；若用户提及“这段/这里/润色/重写”等而未另行指明位置，默认针对此实时框选内容，并覆盖更早的实时框选）]\n` +
                `文档：${docLabel}（第 ${sel.fromLine}-${sel.toLine} 行，版本 ${
                  focus.revision || 'rev-1'
                }）\n"""\n${clipText(selText, 1600, 'zh-CN')}\n"""`
      );
      writeTrack(selHash, 0);
      trackWritten = true;
    } else if (isFirstStepOfTurn) {
      const nextCount = (prevTrack.sameCount || 0) + 1;
      if (nextCount >= 3) {
        const docLabel =
          focus.title ||
          focus.filePath ||
          (effLocale === 'en' ? 'Current Document' : effLocale === 'ja' ? '現在の原稿' : '当前文档');
        blocks.push(
          effLocale === 'en'
            ? `[Amark Live Selection Held: user still highlights ${docLabel} Lines ${sel.fromLine}-${sel.toLine}]`
            : effLocale === 'ja'
              ? `[Amark 選択維持中：ユーザーは引き続き ${docLabel} の ${sel.fromLine}〜${sel.toLine} 行目を選択しています]`
              : `[Amark 实时框选保持中：用户仍高亮框选 ${docLabel} 第 ${sel.fromLine}-${sel.toLine} 行]`
        );
        writeTrack(selHash, 0);
        trackWritten = true;
      } else {
        writeTrack(selHash, nextCount);
        trackWritten = true;
      }
    }
  } else if (prevTrack.lastHash && isFirstStepOfTurn) {
    blocks.push(
      effLocale === 'en'
        ? '[Amark Live Selection Monitor] The user cleared the live text selection in the right editor (no active live selection).'
        : effLocale === 'ja'
          ? '[Amark リアルタイム選択モニター] ユーザーが右エディタのテキスト選択を解除しました（現在選択中の箇所はありません）。'
          : '[Amark 实时框选监控] 用户已取消右侧编辑器中的实时文字框选（当前无实时框选段落）。'
    );
    writeTrack(null, 0);
    trackWritten = true;
  }

  if (
    !trackWritten &&
    (nextViewportHash !== (prevTrack.lastViewportHash ?? null) ||
      nextReviewFeedbackId !== (prevTrack.lastReviewFeedbackId ?? null))
  ) {
    writeTrack(prevTrack.lastHash, prevTrack.sameCount || 0);
  }

  return formatHookOutputForAgent(blocks, isClaudeCode);
}

function main(): void {
  let out: Record<string, unknown> = {};
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const payload = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const eventArg = process.argv[2] || '';
    const resolvedDataDir =
      process.env.PLUGIN_DATA ||
      process.env.JMARK_DATA_DIR ||
      process.env.AMARK_DATA_DIR ||
      (isClaudeCodeHookPayload(payload, eventArg)
        ? path.join(os.homedir(), '.jmark-cli')
        : undefined);
    out = runHookFromPayload(payload, eventArg, resolvedDataDir);
  } catch {
    out = {};
  }
  process.stdout.write(JSON.stringify(out) + '\n');
}

// Execute CLI main only when invoked directly as `hook.mjs` (allowing unit tests to import `runHookFromPayload`)
const isDirectCli =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  /(?:^|[\\/])hook\.(mjs|js|ts)$/i.test(process.argv[1]);

if (isDirectCli) {
  main();
}
