/**
 * [INPUT]: 依赖 node:fs、node:path、node:crypto 与 protocol.ts，读取独立窗口焦点快照并做增量去重判定
 * [OUTPUT]: 对外提供 resolveFallbackStandaloneFocus、appendViewportAndReviewBlocks、formatHookOutputForAgent
 * [POS]: src/hook 的独立窗口状态感知与多端（Antigravity / Claude Code）输出适配模块
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  LocaleId,
  PinnedQuote,
  ReviewFeedbackRecord,
  SelectionInfo,
  ViewportInfo,
} from '../shared/protocol.js';

export interface ExtendedFocusPayload {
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
  updatedAt?: string;
}

export interface ExtendedInjectedTrack {
  lastHash: string | null;
  sameCount: number;
  lastViewportHash?: string | null;
  lastReviewFeedbackId?: string | null;
}

const STANDALONE_FOCUS_TTL_MS = 6 * 60 * 60 * 1000;
const REVIEW_FEEDBACK_TTL_MS = 30 * 60 * 1000;

export function resolveFallbackStandaloneFocus<T extends ExtendedFocusPayload>(
  focusDir: string
): T | null {
  const standalonePath = path.join(focusDir, '_standalone_focus.json');
  try {
    if (!fs.existsSync(standalonePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(standalonePath, 'utf8')) as T;
    const ageMs = parsed?.updatedAt ? Date.now() - Date.parse(parsed.updatedAt) : Infinity;
    if (ageMs < -5000 || ageMs > STANDALONE_FOCUS_TTL_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function appendViewportAndReviewBlocks(params: {
  focus: ExtendedFocusPayload | null;
  prevTrack: ExtendedInjectedTrack;
  isFirstStepOfTurn: boolean;
  locale: 'zh-CN' | 'en' | 'ja';
  blocks: string[];
}): { nextViewportHash: string | null; nextReviewFeedbackId: string | null } {
  const { focus, prevTrack, isFirstStepOfTurn, locale, blocks } = params;
  let nextViewportHash = prevTrack.lastViewportHash ?? null;
  let nextReviewFeedbackId = prevTrack.lastReviewFeedbackId ?? null;

  if (!focus || !isFirstStepOfTurn) {
    return { nextViewportHash, nextReviewFeedbackId };
  }

  // 1. Viewport & Active File awareness (quantize line numbers by 5 lines to avoid micro-scroll noise,
  //    but immediately report file switches, heading changes, or meaningful scroll jumps)
  if (focus.hasActiveDocument && (focus.filePath || focus.title)) {
    const vp = focus.viewport;
    const bandStart = vp ? Math.floor(vp.fromLine / 5) * 5 : 0;
    const bandEnd = vp ? Math.ceil(vp.toLine / 5) * 5 : 0;
    const vpKey = [
      focus.filePath || focus.title || '',
      focus.docKind || 'markdown',
      vp ? `${bandStart}-${bandEnd}` : 'no-vp',
      vp?.headingText || '',
    ].join('|');
    const vpHash = crypto.createHash('sha256').update(vpKey, 'utf8').digest('hex').slice(0, 16);

    if (vpHash !== nextViewportHash) {
      nextViewportHash = vpHash;
      const docLabel = focus.filePath || focus.title || '当前文档';
      const vpDesc = vp
        ? vp.mode === 'image'
          ? locale === 'en'
            ? 'Viewing image canvas'
            : '正在查看单图高清画布'
          : locale === 'en'
            ? `Viewport at Lines ${vp.fromLine}-${vp.toLine}${vp.headingText ? ` (Section: ${vp.headingText})` : ''}`
            : `屏幕正停留在第 ${vp.fromLine}-${vp.toLine} 行${vp.headingText ? `（当前章节：${vp.headingText}）` : ''}`
        : locale === 'en'
          ? 'Document opened'
          : '已打开该文档';

      blocks.push(
        locale === 'en'
          ? `[JMark Window Live Context] Active file: ${docLabel} (${focus.docKind ?? 'markdown'}, ${focus.revision ?? 'rev-1'}) | ${vpDesc}. If editing prose, prefer calling jmark_edit.`
          : `[JMark 独立窗口实时感知] 当前打开：${docLabel}（类型：${focus.docKind ?? 'markdown'}，版本：${focus.revision ?? 'rev-1'}）｜${vpDesc}。若需修改文稿，可调用 jmark_edit 提交审阅卡片。`
      );
    }
  }

  // 2. One-shot Review Accept / Reject Feedback notification
  const fb = focus.lastReviewFeedback;
  if (fb && fb.id && fb.id !== nextReviewFeedbackId) {
    const ageMs = fb.decidedAt ? Date.now() - Date.parse(fb.decidedAt) : Infinity;
    nextReviewFeedbackId = fb.id;
    if (ageMs >= -5000 && ageMs <= REVIEW_FEEDBACK_TTL_MS) {
      const actionLabel =
        fb.decision === 'accept'
          ? locale === 'en'
            ? 'ACCEPTED'
            : '已接受采用'
          : fb.decision === 'reject'
            ? locale === 'en'
              ? 'REJECTED'
              : '已忽略打回'
            : locale === 'en'
              ? 'UNDID'
              : '已撤回';
      blocks.push(
        locale === 'en'
          ? `[JMark Review Decision Feedback] The user just ${actionLabel} your edit proposal "${fb.summary}" on ${fb.docPath || fb.docTitle}.`
          : `[JMark 审阅决断反馈] 用户刚刚在窗口中【${actionLabel}】了上一轮改稿建议「${fb.summary}」（文档：${fb.docPath || fb.docTitle}）。`
      );
    }
  }

  return { nextViewportHash, nextReviewFeedbackId };
}

export function isClaudeCodeHookPayload(payload: Record<string, unknown>, eventArg: string): boolean {
  if (eventArg === 'claude-prompt' || eventArg === 'user-prompt-submit') return true;
  return payload.hook_event_name === 'UserPromptSubmit';
}

export function formatHookOutputForAgent(
  blocks: string[],
  isClaudeCode: boolean
): Record<string, unknown> {
  if (blocks.length === 0) return {};
  const joined = blocks.join('\n\n');
  if (isClaudeCode) {
    return {
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: joined,
      },
    };
  }
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: joined,
        },
      },
    ],
  };
}
