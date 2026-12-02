/**
 * [INPUT]: 依赖 react、lucide-react、ProjectShelfSection.tsx、HeaderRightCluster.tsx 与 protocol.ts
 * [OUTPUT]: 对外提供 WorkspaceHome 工作区首页组件，支持多工作区一键切换、目录浏览、新建文件与右键分屏/新标签打开；独立窗口单屏模式下省去冗余灰底顶栏与根路径锁定提示直出纸面
 * [POS]: src/ui/components 的工作区首页视图组件
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AppWindow,
  ArrowUp,
  ChevronRight,
  Clock,
  ExternalLink,
  FilePlus2,
  FileText,
  Folder,
  Lock,
  MessageSquarePlus,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  DirectoryEntry,
  HostFileDescriptor,
  PinnedProject,
  TransportKind,
  WorkspaceState,
} from '../../shared/protocol.js';
import {
  formatShortPathTail,
  formatWorkspaceRelativePath,
} from '../../shared/displayPaths.js';
import { HeaderRightCluster } from './HeaderRightCluster.js';
import { ProjectShelfSection } from './ProjectShelfSection.js';
import { useI18n } from '../i18n.js';

interface WorkspaceHomeProps {
  workspace: WorkspaceState;
  recentFiles: string[];
  externalRecentFiles: string[];
  pinnedProjects?: PinnedProject[];
  recentWorkspaces?: string[];
  sessionArtifacts?: DirectoryEntry[];
  lastHostFile: HostFileDescriptor | null;
  transportKind: TransportKind;
  settingsOpen: boolean;
  hasUpdate?: boolean;
  latestVersion?: string | null;
  shellManaged?: boolean;
  hasMultiplePanes?: boolean;
  onClosePane?: () => void;
  onToggleSettings: () => void;
  onBrowseDir: (dirPath?: string) => void;
  onOpenFile: (filePath: string) => void;
  onReopenHostFile: (hostFile: HostFileDescriptor) => void;
  onCreateFile: (fileName: string, dirPath?: string) => void;
  onRequestStartChat?: (filePath: string, fileName: string) => void;
  onSpawnNewWindow?: (opts?: { workspaceDir?: string; filePath?: string }) => void;
  onOpenInSplitPane?: (opts: { workspaceDir?: string; filePath?: string }) => void;
  onOpenInNewTab?: (opts: { workspaceDir?: string; filePath?: string }) => void;
  onPickNativeDirectory?: () => void;
  onPickNativeFile?: () => void;
  onSwitchProject?: (workspaceDir: string) => void;
  onPinProject?: (workspaceDir: string, name?: string) => void;
  onUnpinProject?: (workspaceDir: string) => void;
}

interface FileContextMenuState {
  x: number;
  y: number;
  filePath: string;
  fileName: string;
}

export const WorkspaceHome: React.FC<WorkspaceHomeProps> = ({
  workspace,
  recentFiles,
  externalRecentFiles,
  pinnedProjects = [],
  recentWorkspaces = [],
  sessionArtifacts = [],
  lastHostFile,
  transportKind,
  settingsOpen,
  hasUpdate = false,
  latestVersion = null,
  shellManaged = false,
  hasMultiplePanes = false,
  onClosePane,
  onToggleSettings,
  onBrowseDir,
  onOpenFile,
  onReopenHostFile,
  onCreateFile,
  onRequestStartChat,
  onSpawnNewWindow,
  onOpenInSplitPane,
  onOpenInNewTab,
  onPickNativeDirectory,
  onPickNativeFile,
  onSwitchProject,
  onPinProject,
  onUnpinProject,
}) => {
  const { m, fmt } = useI18n();
  const [newFileName, setNewFileName] = useState('');
  const [filterText, setFilterText] = useState('');
  const [ctxMenu, setCtxMenu] = useState<FileContextMenuState | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!ctxMenu) return;
    const onDocDown = (e: MouseEvent) => {
      if (ctxMenuRef.current && !ctxMenuRef.current.contains(e.target as Node)) {
        setCtxMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCtxMenu(null);
    };
    document.addEventListener('mousedown', onDocDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [ctxMenu]);

  const openFileContextMenu = (e: React.MouseEvent, filePath: string, fileName: string) => {
    if (!onRequestStartChat) return;
    e.preventDefault();
    e.stopPropagation();
    const menuWidth = 188;
    const menuHeight = 82;
    const safeX = Math.max(8, Math.min(e.clientX, Math.max(8, window.innerWidth - menuWidth)));
    const safeY = Math.max(8, Math.min(e.clientY, Math.max(8, window.innerHeight - menuHeight)));
    setCtxMenu({ x: safeX, y: safeY, filePath, fileName });
  };

  const filteredEntries = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return workspace.entries;
    return workspace.entries.filter((e) => e.name.toLowerCase().includes(q));
  }, [workspace.entries, filterText]);

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const name = newFileName.trim();
    if (!name) return;
    onCreateFile(name, workspace.currentDir);
    setNewFileName('');
  };

  const relDisplay =
    workspace.relativeDir === '/'
      ? workspace.workspaceName
      : `${workspace.workspaceName}${workspace.relativeDir}`;

  return (
    <div className="vmark-home-wrap">
      {!shellManaged ? (
        <div className="vmark-toolbar">
          <div className="vmark-toolbar-group" style={{ flex: 1, minWidth: 0 }}>
            <div className="vmark-home-title" title={workspace.workspaceRoot}>
              <Lock size={13} style={{ opacity: 0.7, flexShrink: 0 }} />
              <span className="vmark-doc-name" style={{ maxWidth: 150 }}>
                {workspace.workspaceName}
              </span>
              <span className="vmark-pill-tag">{m.home.currentWorkspacePill}</span>
            </div>
          </div>

          <HeaderRightCluster
            transportKind={transportKind}
            settingsOpen={settingsOpen}
            hasUpdate={hasUpdate}
            latestVersion={latestVersion}
            onToggleSettings={onToggleSettings}
            onSpawnNewWindow={onSpawnNewWindow ? () => onSpawnNewWindow() : undefined}
          />
        </div>
      ) : hasMultiplePanes ? (
        <div className="jmark-pane-header">
          <div className="vmark-toolbar-group" style={{ flex: 1, minWidth: 0 }}>
            <div className="vmark-doc-title" title={workspace.workspaceRoot}>
              <Folder size={13} style={{ opacity: 0.72, flexShrink: 0 }} />
              <span className="vmark-doc-name">{workspace.workspaceName}</span>
            </div>
          </div>
          {onClosePane && (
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
        </div>
      ) : null}

      <div className="vmark-home">
        {!shellManaged && (
          <div className="vmark-home-sub" title={workspace.workspaceRoot}>
            {fmt(m.home.lockedRootPrefix, { root: workspace.workspaceRoot })}
          </div>
        )}

        {onSwitchProject && onPinProject && onUnpinProject && (
          <ProjectShelfSection
            currentWorkspaceRoot={workspace.workspaceRoot}
            currentWorkspaceName={workspace.workspaceName}
            pinnedProjects={pinnedProjects}
            recentWorkspaces={recentWorkspaces}
            onSwitchProject={onSwitchProject}
            onPinProject={onPinProject}
            onUnpinProject={onUnpinProject}
            onPickNativeDirectory={onPickNativeDirectory}
            onPickNativeFile={onPickNativeFile}
            onOpenProjectInSplitPane={
              onOpenInSplitPane
                ? (workspaceDir) => onOpenInSplitPane({ workspaceDir })
                : undefined
            }
          />
        )}

        {/* Create New Document Inside Current Subdirectory */}
        <form className="vmark-create-box" onSubmit={handleCreateSubmit}>
          <input
            className="vmark-input"
            placeholder={fmt(m.home.createPlaceholder, { dir: relDisplay })}
            value={newFileName}
            onChange={(e) => setNewFileName(e.target.value)}
          />
          <button
            type="submit"
            className="vmark-btn vmark-btn-primary"
            disabled={!newFileName.trim()}
          >
            <FilePlus2 size={13} />
            <span>{m.home.createButton}</span>
          </button>
        </form>

        {/* Session Artifacts (`brain/<conversation-id>/*.md`) Direct Mount Section */}
        {sessionArtifacts.length > 0 && (
          <div className="vmark-home-section">
            <div className="vmark-section-head">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <Sparkles size={12} />
                <span>{m.home.sessionArtifactsHeading}</span>
              </span>
            </div>
            <div className="vmark-recent-list">
              {sessionArtifacts.map((art) => (
                <button
                  key={art.path}
                  type="button"
                  className="vmark-recent-chip"
                  title={fmt(m.home.sessionArtifactTip, { path: art.path })}
                  onClick={() => onOpenFile(art.path)}
                  onContextMenu={(e) => openFileContextMenu(e, art.path, art.name)}
                >
                  ✦ {art.name}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Granted External / Clicked Link Return Section */}
        {(lastHostFile || externalRecentFiles.length > 0) && (
          <div className="vmark-home-section">
            <div className="vmark-section-head vmark-section-head-explain">
              <span className="vmark-section-head-title">
                <ExternalLink size={12} />
                <span>{m.home.externalGrantedHeading}</span>
              </span>
              <span className="vmark-section-inline-note">{m.home.externalGrantedNote}</span>
            </div>
            <div className="vmark-recent-list">
              {lastHostFile && (
                <button
                  type="button"
                  className="vmark-recent-chip"
                  title={m.home.reopenHostFileTitle}
                  onClick={() => onReopenHostFile(lastHostFile)}
                >
                  🔗 {lastHostFile.name}
                </button>
              )}
              {externalRecentFiles.slice(0, 4).map((f) => {
                const shortLabel = formatShortPathTail(f, 2);
                const baseName = f.split(/[\\/]/).pop() || shortLabel;
                return (
                  <button
                    key={f}
                    type="button"
                    className="vmark-recent-chip"
                    title={fmt(m.home.externalPathTitle, { path: f })}
                    onClick={() => onOpenFile(f)}
                    onContextMenu={(e) => openFileContextMenu(e, f, baseName)}
                  >
                    🔗 {shortLabel}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Recent Files Within Locked Workspace */}
        {recentFiles.length > 0 && (
          <div className="vmark-home-section">
            <div className="vmark-section-head">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <Clock size={12} />
                <span>{m.home.recentHeading}</span>
              </span>
            </div>
            <div className="vmark-recent-list">
              {recentFiles.slice(0, 6).map((f) => {
                const rel = formatWorkspaceRelativePath(f, workspace.workspaceRoot);
                const baseName = f.split(/[\\/]/).pop() || rel;
                return (
                  <button
                    key={f}
                    type="button"
                    className="vmark-recent-chip"
                    title={f}
                    onClick={() => onOpenFile(f)}
                    onContextMenu={(e) => openFileContextMenu(e, f, baseName)}
                  >
                    {rel}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Workspace-Scoped Directory Browser */}
        <div className="vmark-dir-browser">
          <div className="vmark-dir-bar">
            <div className="vmark-dir-crumb" title={workspace.currentDir}>
              {workspace.parentDir !== null && (
                <button
                  type="button"
                  className="vmark-btn"
                  title={fmt(m.home.parentDirTitle, { dir: workspace.parentDir })}
                  onClick={() => onBrowseDir(workspace.parentDir!)}
                >
                  <ArrowUp size={12} />
                </button>
              )}
              <span className="vmark-dir-path">{relDisplay}</span>
            </div>
            <div className="vmark-search-wrap">
              <Search size={12} />
              <input
                className="vmark-search-input"
                placeholder={m.home.filterPlaceholder}
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
              />
            </div>
          </div>

          <div className="vmark-entry-list">
            {filteredEntries.length === 0 ? (
              <div className="vmark-empty-dir">{m.home.emptyDirHint}</div>
            ) : (
              filteredEntries.map((entry) => (
                <div
                  key={entry.path}
                  role="button"
                  tabIndex={0}
                  className="vmark-entry-row"
                  onClick={() => {
                    if (entry.kind === 'directory') {
                      onBrowseDir(entry.path);
                    } else {
                      onOpenFile(entry.path);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      if (entry.kind === 'directory') {
                        onBrowseDir(entry.path);
                      } else {
                        onOpenFile(entry.path);
                      }
                    }
                  }}
                  onContextMenu={
                    entry.kind === 'file'
                      ? (e) => openFileContextMenu(e, entry.path, entry.name)
                      : undefined
                  }
                >
                  <span className="vmark-entry-left">
                    {entry.kind === 'directory' ? (
                      <Folder size={14} className="vmark-icon-folder" />
                    ) : (
                      <FileText size={14} className="vmark-icon-file" />
                    )}
                    <span className="vmark-entry-name">{entry.name}</span>
                  </span>
                  <span className="vmark-entry-right" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    {entry.kind === 'file' && onRequestStartChat && (
                      <button
                        type="button"
                        className="vmark-entry-chat-btn"
                        title={fmt(m.startChat.rowQuickStartTip, { name: entry.name })}
                        onClick={(e) => {
                          e.stopPropagation();
                          onRequestStartChat(entry.path, entry.name);
                        }}
                      >
                        <MessageSquarePlus size={12} />
                      </button>
                    )}
                    {entry.kind === 'directory' ? (
                      <ChevronRight size={13} />
                    ) : entry.size !== undefined ? (
                      <span>
                        {entry.size < 1024
                          ? `${entry.size} B`
                          : `${Math.round(entry.size / 1024)} KB`}
                      </span>
                    ) : null}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {ctxMenu && onRequestStartChat && (
        <div
          ref={ctxMenuRef}
          className="vmark-dropdown"
          role="menu"
          style={{
            position: 'fixed',
            top: ctxMenu.y,
            left: ctxMenu.x,
            right: 'auto',
            minWidth: 176,
            zIndex: 120,
          }}
        >
          <button
            type="button"
            className="vmark-dropdown-item"
            onClick={() => {
              const { filePath, fileName } = ctxMenu;
              setCtxMenu(null);
              onRequestStartChat(filePath, fileName);
            }}
          >
            <MessageSquarePlus size={13} />
            <span>{m.startChat.contextMenuStartChat}</span>
          </button>
          <div className="vmark-dropdown-sep" />
          <button
            type="button"
            className="vmark-dropdown-item"
            onClick={() => {
              const { filePath } = ctxMenu;
              setCtxMenu(null);
              onOpenFile(filePath);
            }}
          >
            <FileText size={13} />
            <span>{m.startChat.contextMenuOpenFile}</span>
          </button>
          {onOpenInSplitPane && (
            <button
              type="button"
              className="vmark-dropdown-item"
              onClick={() => {
                const { filePath } = ctxMenu;
                setCtxMenu(null);
                onOpenInSplitPane({
                  workspaceDir: workspace.workspaceRoot,
                  filePath,
                });
              }}
            >
              <AppWindow size={13} />
              <span>在右侧分屏打开</span>
            </button>
          )}
          {onOpenInNewTab && (
            <button
              type="button"
              className="vmark-dropdown-item"
              onClick={() => {
                const { filePath } = ctxMenu;
                setCtxMenu(null);
                onOpenInNewTab({
                  workspaceDir: workspace.workspaceRoot,
                  filePath,
                });
              }}
            >
              <FilePlus2 size={13} />
              <span>在新标签页打开</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};
