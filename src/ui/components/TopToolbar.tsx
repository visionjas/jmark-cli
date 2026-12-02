/**
 * [INPUT]: 依赖 react、lucide-react、HeaderRightCluster.tsx 与 RefinedTranslateCascader.tsx
 * [OUTPUT]: 对外提供 TopToolbar 顶部文档栏组件，在独立窗口模式下渲染纯纸面书眉（单屏去重文件名、分屏显格名与关格键、全局按钮交由壳层托管），嵌入式模式下保持原版单层顶栏
 * [POS]: src/ui/components 的打开文档状态顶部工具栏 / 纸面书眉
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  BookOpenCheck,
  ChevronLeft,
  ChevronRight,
  CopyPlus,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  ListTree,
  MessageSquarePlus,
  MoreHorizontal,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  DirectoryEntry,
  EditorMode,
  RefinedStyleId,
  TranslateTargetLang,
  TransportKind,
} from '../../shared/protocol.js';
import { getShortcutLabels } from '../../shared/displayPaths.js';
import { HeaderRightCluster } from './HeaderRightCluster.js';
import { RefinedTranslateCascader } from './RefinedTranslateCascader.js';
import { useI18n } from '../i18n.js';

interface TopToolbarProps {
  title: string;
  filePath: string | null;
  isExternalPath?: boolean;
  isArtifactFile?: boolean;
  sessionArtifacts?: DirectoryEntry[];
  revision: string;
  dirty: boolean;
  saving: boolean;
  mode: EditorMode;
  transportKind: TransportKind;
  canRollbackCjk: boolean;
  canRefinedTranslate?: boolean;
  settingsOpen: boolean;
  hasUpdate?: boolean;
  latestVersion?: string | null;
  shellManaged?: boolean;
  hasMultiplePanes?: boolean;
  isImageDoc?: boolean;
  onClosePane?: () => void;
  onToggleSettings: () => void;
  onModeChange: (mode: EditorMode) => void;
  onOptimizeCjk: () => void;
  onRollbackCjk: () => void;
  onRequestRefinedDocument: (targetLang: TranslateTargetLang, styleId: RefinedStyleId) => void;
  onBackToWorkspace: () => void;
  onOpenFile?: (filePath: string) => void;
  onSaveCopy: (targetPath: string) => void;
  onRequestStartChat?: () => void;
  onToggleToc?: () => void;
  onSpawnNewWindow?: () => void;
}

export const TopToolbar: React.FC<TopToolbarProps> = React.memo(({
  title,
  filePath,
  isExternalPath = false,
  isArtifactFile = false,
  sessionArtifacts = [],
  revision,
  dirty,
  saving,
  mode,
  transportKind,
  canRollbackCjk,
  canRefinedTranslate = true,
  settingsOpen,
  hasUpdate = false,
  latestVersion = null,
  shellManaged = false,
  hasMultiplePanes = false,
  isImageDoc = false,
  onClosePane,
  onToggleSettings,
  onModeChange,
  onOptimizeCjk,
  onRollbackCjk,
  onRequestRefinedDocument,
  onBackToWorkspace,
  onOpenFile,
  onSaveCopy,
  onRequestStartChat,
  onToggleToc,
  onSpawnNewWindow,
}) => {
  const { m, fmt } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuStage, setMenuStage] = useState<'root' | 'refined'>('root');
  const [copyBarOpen, setCopyBarOpen] = useState(false);
  const [copyInput, setCopyInput] = useState('');
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) {
      setMenuStage('root');
      return;
    }
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [menuOpen]);

  const handleOpenSaveCopy = () => {
    const extIdx = title.lastIndexOf('.');
    const base = extIdx > 0 ? title.slice(0, extIdx) : title;
    const ext = extIdx > 0 ? title.slice(extIdx) : '.md';
    setCopyInput(`${base}-copy${ext}`);
    setMenuOpen(false);
    setCopyBarOpen(true);
  };

  const handleCopySubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const target = copyInput.trim();
    if (!target) return;
    onSaveCopy(target);
    setCopyBarOpen(false);
  };

  const statusLabel = dirty || saving ? m.toolbar.savingStatus : m.toolbar.savedStatus;

  const showDocTitleInBar = !shellManaged || hasMultiplePanes;

  return (
    <>
      <div className={shellManaged ? 'jmark-pane-header' : 'vmark-toolbar'}>
        <div className="vmark-toolbar-group" style={{ flex: 1, minWidth: 0 }}>
          <button
            type="button"
            className={shellManaged ? 'jmark-ghost-btn' : 'vmark-btn'}
            title={m.toolbar.backToDirTitle}
            onClick={onBackToWorkspace}
          >
            {shellManaged ? <ChevronLeft size={14} /> : <ArrowLeft size={13} />}
            {(!shellManaged || !hasMultiplePanes) && <span>{m.toolbar.backToDir}</span>}
          </button>

          {showDocTitleInBar ? (
            <div
              className="vmark-doc-title"
              title={`${filePath ?? title} · ${statusLabel} (${revision})`}
            >
              {isImageDoc ? (
                <ImageIcon size={13} style={{ flexShrink: 0, opacity: 0.78 }} />
              ) : (
                <FileText size={13} style={{ flexShrink: 0, opacity: 0.78 }} />
              )}
              <span className="vmark-doc-name">{title}</span>
              {isArtifactFile && (
                <span
                  className="vmark-pill-tag"
                  title={
                    filePath
                      ? fmt(m.toolbar.artifactMountedTitle, { path: filePath })
                      : m.toolbar.artifactTag
                  }
                >
                  {m.toolbar.artifactTag}
                </span>
              )}
              {isExternalPath && (
                <span
                  className="vmark-pill-tag"
                  title={
                    filePath
                      ? fmt(m.toolbar.externalPathMountedTitle, { path: filePath })
                      : m.toolbar.externalViewTitle
                  }
                >
                  {m.toolbar.externalTag}
                </span>
              )}
              <span className={`vmark-dot ${dirty || saving ? 'dirty' : 'clean'}`} />
            </div>
          ) : (
            (isArtifactFile || isExternalPath) && (
              <div
                className="jmark-pane-badges"
                title={`${filePath ?? title} · ${statusLabel} (${revision})`}
              >
                {isArtifactFile && (
                  <span
                    className="vmark-pill-tag"
                    title={
                      filePath
                        ? fmt(m.toolbar.artifactMountedTitle, { path: filePath })
                        : m.toolbar.artifactTag
                    }
                  >
                    {m.toolbar.artifactTag}
                  </span>
                )}
                {isExternalPath && (
                  <span
                    className="vmark-pill-tag"
                    title={
                      filePath
                        ? fmt(m.toolbar.externalPathMountedTitle, { path: filePath })
                        : m.toolbar.externalViewTitle
                    }
                  >
                    {m.toolbar.externalTag}
                  </span>
                )}
              </div>
            )
          )}
        </div>

        <div className="vmark-toolbar-group" style={{ flexShrink: 0 }}>
          {!isImageDoc && (
            <div
              className={`vmark-segmented ${shellManaged ? 'is-paper' : ''}`}
              role="tablist"
              aria-label={m.toolbar.modeAriaLabel}
            >
              <button
                type="button"
                className={mode === 'wysiwyg' ? 'active' : ''}
                onClick={() => onModeChange('wysiwyg')}
              >
                {m.toolbar.modeWysiwyg}
              </button>
              <button
                type="button"
                className={mode === 'source' ? 'active' : ''}
                onClick={() => onModeChange('source')}
              >
                {m.toolbar.modeSource}
              </button>
            </div>
          )}

          <div className="vmark-menu-wrap" ref={menuRef}>
            <button
              type="button"
              className={shellManaged ? 'jmark-ghost-icon-btn' : 'vmark-btn'}
              title={m.toolbar.moreActionsTitle}
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <MoreHorizontal size={14} />
            </button>

            {menuOpen && (
              <div className="vmark-dropdown">
                {menuStage === 'refined' ? (
                  <RefinedTranslateCascader
                    onBack={() => setMenuStage('root')}
                    onSelectPreset={(targetLang, styleId) => {
                      setMenuOpen(false);
                      setMenuStage('root');
                      onRequestRefinedDocument(targetLang, styleId);
                    }}
                  />
                ) : (
                  <>
                    {!isImageDoc && (
                      <>
                        <button
                          type="button"
                          className="vmark-dropdown-item"
                          onClick={() => {
                            setMenuOpen(false);
                            onOptimizeCjk();
                          }}
                        >
                          <Sparkles size={13} />
                          <span>{m.toolbar.optimizeTypography}</span>
                          <span className="vmark-dropdown-kbd">{getShortcutLabels().cjkFormat}</span>
                        </button>
                        <button
                          type="button"
                          className="vmark-dropdown-item"
                          disabled={!canRollbackCjk}
                          title={
                            canRollbackCjk
                              ? m.toolbar.rollbackReadyTitle
                              : m.toolbar.rollbackDisabledTitle
                          }
                          onClick={() => {
                            if (!canRollbackCjk) return;
                            setMenuOpen(false);
                            onRollbackCjk();
                          }}
                        >
                          <RotateCcw size={13} />
                          <span>{m.toolbar.rollbackTypography}</span>
                        </button>
                        <button
                          type="button"
                          className="vmark-dropdown-item"
                          disabled={!canRefinedTranslate}
                          title={m.toolbar.refinedTranslateTitle}
                          onClick={() => {
                            if (!canRefinedTranslate) return;
                            setMenuStage('refined');
                          }}
                        >
                          <BookOpenCheck size={13} />
                          <span>{m.toolbar.refinedTranslateMenu}</span>
                          <ChevronRight size={13} style={{ marginLeft: 'auto', opacity: 0.65 }} />
                        </button>
                        <div className="vmark-dropdown-sep" />
                        {onToggleToc && (
                          <button
                            type="button"
                            data-toc-trigger="true"
                            className="vmark-dropdown-item"
                            onClick={() => {
                              setMenuOpen(false);
                              onToggleToc();
                            }}
                          >
                            <ListTree size={13} />
                            <span>{m.statsToc.outlineMenuLabel}</span>
                            <span className="vmark-dropdown-kbd">{getShortcutLabels().tocOutline}</span>
                          </button>
                        )}
                      </>
                    )}
                    {onRequestStartChat && filePath && (
                      <button
                        type="button"
                        className="vmark-dropdown-item"
                        title={m.startChat.toolbarMenuStartChatTip}
                        onClick={() => {
                          setMenuOpen(false);
                          onRequestStartChat();
                        }}
                      >
                        <MessageSquarePlus size={13} />
                        <span>{m.startChat.toolbarMenuStartChat}</span>
                      </button>
                    )}
                    {!isImageDoc && (
                      <button
                        type="button"
                        className="vmark-dropdown-item"
                        onClick={handleOpenSaveCopy}
                      >
                        <CopyPlus size={13} />
                        <span>{m.toolbar.saveAsCopyMenu}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="vmark-dropdown-item"
                      onClick={() => {
                        setMenuOpen(false);
                        onBackToWorkspace();
                      }}
                    >
                      <FolderOpen size={13} />
                      <span>{m.toolbar.backAndOpenMenu}</span>
                    </button>
                    {onOpenFile && sessionArtifacts.length > 0 && (
                      <>
                        <div className="vmark-dropdown-sep" />
                        <div className="vmark-dropdown-meta">{m.home.sessionArtifactsHeading}</div>
                        {sessionArtifacts.slice(0, 6).map((art) => (
                          <button
                            key={art.path}
                            type="button"
                            className="vmark-dropdown-item"
                            title={fmt(m.home.sessionArtifactTip, { path: art.path })}
                            onClick={() => {
                              setMenuOpen(false);
                              onOpenFile(art.path);
                            }}
                          >
                            <Sparkles size={12} />
                            <span
                              style={{
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {art.name}
                            </span>
                          </button>
                        ))}
                      </>
                    )}
                    <div className="vmark-dropdown-sep" />
                    <div className="vmark-dropdown-meta">
                      {statusLabel} · {revision}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>

          {shellManaged && hasMultiplePanes && onClosePane && (
            <button
              type="button"
              className="jmark-ghost-icon-btn"
              onClick={onClosePane}
              title="关闭此分屏格"
              aria-label="关闭此分屏格"
            >
              <X size={13} />
            </button>
          )}

          {!shellManaged && (
            <HeaderRightCluster
              transportKind={transportKind}
              settingsOpen={settingsOpen}
              hasUpdate={hasUpdate}
              latestVersion={latestVersion}
              onToggleSettings={onToggleSettings}
              onSpawnNewWindow={onSpawnNewWindow}
            />
          )}
        </div>
      </div>

      {copyBarOpen && (
        <div className="vmark-file-drawer">
          <form className="vmark-file-input-row" onSubmit={handleCopySubmit}>
            <input
              className="vmark-input"
              placeholder={m.toolbar.copyInputPlaceholder}
              value={copyInput}
              onChange={(e) => setCopyInput(e.target.value)}
            />
            <button type="submit" className="vmark-btn vmark-btn-primary">
              {m.toolbar.createCopyBtn}
            </button>
            <button
              type="button"
              className="vmark-btn"
              onClick={() => setCopyBarOpen(false)}
            >
              {m.toolbar.cancelBtn}
            </button>
          </form>
        </div>
      )}
    </>
  );
});
