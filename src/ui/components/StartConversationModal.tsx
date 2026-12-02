import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, FileText, FolderGit2, MessageSquarePlus, Sparkles, X } from 'lucide-react';
import type { SelectionInfo, WorkspaceProjectPreview } from '../../shared/protocol.js';
import { countTextUnits } from '../../shared/documentStatsAndToc.js';
import { summarizeSelectionHeadTail } from '../../shared/i18n/index.js';
import { useI18n } from '../i18n.js';

export interface StartConversationTarget {
  filePath: string | null;
  fileName: string;
  preview: WorkspaceProjectPreview | null;
  selection?: SelectionInfo | null;
}

interface StartConversationModalProps {
  target: StartConversationTarget | null;
  submitting: boolean;
  canHostMessage?: boolean;
  canBridgeCreate?: boolean;
  canThemeBridgeCreate?: boolean;
  onSubmit: (filePath: string | null, prompt: string, selection?: SelectionInfo | null) => void;
  onCancel: () => void;
}

export const StartConversationModal: React.FC<StartConversationModalProps> = ({
  target,
  submitting,
  canHostMessage = false,
  canBridgeCreate = false,
  canThemeBridgeCreate = false,
  onSubmit,
  onCancel,
}) => {
  const { m, fmt } = useI18n();
  const [prompt, setPrompt] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!target) {
      setPrompt('');
      return;
    }
    setPrompt('');
    const t = setTimeout(() => textareaRef.current?.focus(), 20);
    return () => clearTimeout(t);
  }, [target?.filePath, target?.selection?.text]);

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && !submitting) {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [target, submitting, onCancel]);

  if (!target) return null;

  const wsName = target.preview?.workspaceName || '...';
  const hasPrompt = prompt.trim().length > 0;
  const isCrossWs = Boolean(target.preview?.isCrossWorkspace);
  const bridgeReady = Boolean(target.preview?.bridgeReady ?? canBridgeCreate);
  const themeBridgeReady = Boolean(
    target.preview?.themeBridgeCreateReady ?? canThemeBridgeCreate
  );
  const canNativeMessageCreate = Boolean(canHostMessage && !isCrossWs);
  const canAutoCreate = bridgeReady || themeBridgeReady || (canNativeMessageCreate && hasPrompt);
  const activeSel =
    target.selection && !target.selection.isEmpty && target.selection.text.trim()
      ? target.selection
      : null;
  const selWordCount = activeSel
    ? countTextUnits(activeSel.text).totalUnits || activeSel.text.trim().length
    : 0;
  const selQuote = activeSel ? summarizeSelectionHeadTail(activeSel.text, 14) : '';

  const starters = [
    {
      label: m.startChat.starterReviewLabel,
      value: fmt(m.startChat.starterReviewPrompt, { doc: target.fileName }),
    },
    {
      label: m.startChat.starterOutlineLabel,
      value: fmt(m.startChat.starterOutlinePrompt, { doc: target.fileName }),
    },
    {
      label: m.startChat.starterPolishLabel,
      value: fmt(m.startChat.starterPolishPrompt, { doc: target.fileName }),
    },
  ];

  const handleConfirm = () => {
    if (submitting) return;
    onSubmit(target.filePath, prompt.trim(), activeSel);
  };

  return (
    <div
      className="vmark-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={m.startChat.modalTitle}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onCancel();
      }}
    >
      <div className="vmark-modal-card" style={{ maxWidth: 420, width: 'calc(100vw - 24px)' }}>
        <div className="vmark-modal-meta-row">
          <span
            className="vmark-modal-chip"
            title={target.preview?.workspaceRoot || target.filePath || target.fileName}
          >
            <FolderGit2 size={12} />
            <span>{fmt(m.startChat.modalWorkspaceLabel, { workspace: wsName })}</span>
          </span>
          <button
            type="button"
            className="vmark-modal-close"
            onClick={onCancel}
            disabled={submitting}
            aria-label={m.startChat.cancelBtn}
          >
            <X size={13} />
          </button>
        </div>

        <div className="vmark-modal-title">{m.startChat.modalTitle}</div>

        <div
          className="vmark-modal-doc-row"
          style={{ marginBottom: activeSel ? 6 : 8 }}
          title={target.filePath || target.fileName}
        >
          <FileText
            size={13}
            className={`vmark-modal-doc-icon ${isCrossWs ? 'is-cross-ws' : 'is-same-ws'}`}
          />
          <strong
            className={`vmark-modal-doc-name ${isCrossWs ? 'is-cross-ws' : 'is-same-ws'}`}
          >
            {target.fileName}
          </strong>
          {isCrossWs ? (
            <span className="vmark-pill-tag is-cross-ws">
              <CheckCircle2 size={10} />
              <span>{m.startChat.modalCrossWorkspaceBadge}</span>
            </span>
          ) : (
            target.preview?.projectId && (
              <span className="vmark-pill-tag is-same-ws">
                <CheckCircle2 size={10} />
                <span>{m.startChat.modalProjectMatchedBadge}</span>
              </span>
            )
          )}
        </div>

        {activeSel && (
          <div className="vmark-modal-selection-chip">
            <span className="vmark-live-orb" />
            <span>
              {fmt(m.startChat.modalSelectionAttachedLabel, {
                count: selWordCount,
                quote: selQuote,
              })}
            </span>
          </div>
        )}

        {!activeSel && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginBottom: 8 }}>
            {starters.map((st) => (
              <button
                key={st.label}
                type="button"
                className="vmark-recent-chip"
                style={{ fontSize: 11, padding: '2px 7px' }}
                onClick={() => {
                  setPrompt(st.value);
                  textareaRef.current?.focus();
                }}
              >
                <Sparkles size={10} style={{ marginRight: 3, verticalAlign: -1 }} />
                {st.label}
              </button>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          className="vmark-input vmark-modal-textarea"
          rows={4}
          placeholder={
            activeSel
              ? m.startChat.modalSelectionPromptPlaceholder
              : m.startChat.modalPromptPlaceholder
          }
          maxLength={32000}
          value={prompt}
          disabled={submitting}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              handleConfirm();
            }
          }}
        />

        <p
          className={`vmark-modal-sub${canAutoCreate ? '' : ' vmark-modal-fallback-note'}`}
          style={{ marginBottom: 10 }}
        >
          {canAutoCreate
            ? m.startChat.modalHint
            : canNativeMessageCreate && !hasPrompt
              ? m.startChat.modalBlankFallbackHint
              : m.startChat.modalQueueFallbackHint}
        </p>

        <div className="vmark-modal-actions">
          <button
            type="button"
            className="vmark-btn vmark-btn-primary"
            disabled={submitting}
            onClick={handleConfirm}
          >
            <MessageSquarePlus size={12} />
            <span>
              {submitting
                ? m.startChat.submittingBtn
                : hasPrompt
                  ? canAutoCreate
                    ? m.startChat.submitWithPromptBtn
                    : m.startChat.submitQueueWithPromptBtn
                  : canAutoCreate
                    ? m.startChat.submitBlankBtn
                    : m.startChat.submitQueueBlankBtn}
            </span>
          </button>
          <button type="button" className="vmark-btn" disabled={submitting} onClick={onCancel}>
            <span>{m.startChat.cancelBtn}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
