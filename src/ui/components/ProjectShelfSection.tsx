/**
 * [INPUT]: 依赖 react、lucide-react、displayPaths.ts 与 protocol.ts，接收已固定工作区、最近目录及原生系统文件/文件夹点选回调
 * [OUTPUT]: 对外提供 ProjectShelfSection 组件，以原版草墨石砚质感渲染首页「工作区」切换栏（支持打开文件夹/文件、固定常用目录、右侧分屏打开与备用路径输入）
 * [POS]: src/ui/components 的首页「工作区」面板组件，挂载于 WorkspaceHome.tsx 顶部
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import React, { useState } from 'react';
import {
  Clock,
  FileUp,
  Folder,
  FolderPlus,
  Keyboard,
  Layers,
  Pin,
  SplitSquareHorizontal,
  X,
} from 'lucide-react';
import type { PinnedProject } from '../../shared/protocol.js';
import { isSameDisplayPath } from '../../shared/displayPaths.js';

export interface ProjectShelfSectionProps {
  currentWorkspaceRoot: string;
  currentWorkspaceName: string;
  pinnedProjects: PinnedProject[];
  recentWorkspaces: string[];
  onSwitchProject: (workspaceDir: string) => void;
  onPinProject: (workspaceDir: string, name?: string) => void;
  onUnpinProject: (workspaceDir: string) => void;
  onPickNativeDirectory?: () => void;
  onPickNativeFile?: () => void;
  onOpenProjectInSplitPane?: (workspaceDir: string) => void;
}

export const ProjectShelfSection: React.FC<ProjectShelfSectionProps> = ({
  currentWorkspaceRoot,
  currentWorkspaceName,
  pinnedProjects,
  recentWorkspaces,
  onSwitchProject,
  onPinProject,
  onUnpinProject,
  onPickNativeDirectory,
  onPickNativeFile,
  onOpenProjectInSplitPane,
}) => {
  const [manualOpen, setManualOpen] = useState(false);
  const [dirInput, setDirInput] = useState('');
  const [nameInput, setNameInput] = useState('');

  const isCurrentPinned = pinnedProjects.some((p) =>
    isSameDisplayPath(p.path, currentWorkspaceRoot)
  );

  const unpinnedRecents = recentWorkspaces
    .filter(
      (w) =>
        !isSameDisplayPath(w, currentWorkspaceRoot) &&
        !pinnedProjects.some((p) => isSameDisplayPath(p.path, w))
    )
    .slice(0, 4);

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanDir = dirInput.trim();
    if (!cleanDir) return;
    onPinProject(cleanDir, nameInput.trim() || undefined);
    onSwitchProject(cleanDir);
    setDirInput('');
    setNameInput('');
    setManualOpen(false);
  };

  return (
    <div className="vmark-home-section jmark-ws-section">
      <div className="vmark-section-head jmark-ws-head">
        <div className="jmark-ws-head-left">
          <span className="jmark-ws-title">
            <Layers size={12} />
            <span>工作区</span>
          </span>
          {!isCurrentPinned && currentWorkspaceRoot && (
            <button
              type="button"
              className="jmark-ws-action jmark-ws-pin-current"
              title={`将当前目录（${currentWorkspaceRoot}）固定到工作区`}
              onClick={() => onPinProject(currentWorkspaceRoot, currentWorkspaceName)}
            >
              <Pin size={11} />
              <span>固定当前</span>
            </button>
          )}
        </div>

        <div className="jmark-ws-actions">
          {onPickNativeDirectory && (
            <button
              type="button"
              className="jmark-ws-action"
              title="从系统文件框选择文件夹，固定到工作区并打开"
              onClick={onPickNativeDirectory}
            >
              <FolderPlus size={12} />
              <span>打开文件夹</span>
            </button>
          )}
          {onPickNativeFile && (
            <button
              type="button"
              className="jmark-ws-action"
              title="从系统文件框直接选择任意 .md / .txt 文档或图片打开"
              onClick={onPickNativeFile}
            >
              <FileUp size={12} />
              <span>打开文件</span>
            </button>
          )}
          <button
            type="button"
            className={`jmark-ws-action is-icon-only ${manualOpen ? 'is-active' : ''}`}
            title="手动输入目录路径（备用）"
            aria-label="手动输入目录路径"
            aria-expanded={manualOpen}
            onClick={() => setManualOpen((v) => !v)}
          >
            <Keyboard size={12} />
          </button>
        </div>
      </div>

      {manualOpen && (
        <form className="jmark-ws-manual-form" onSubmit={handleManualSubmit}>
          <input
            className="vmark-input jmark-ws-manual-path"
            placeholder="输入目录绝对路径..."
            value={dirInput}
            onChange={(e) => setDirInput(e.target.value)}
          />
          <input
            className="vmark-input jmark-ws-manual-name"
            placeholder="显示名称（可选）"
            value={nameInput}
            onChange={(e) => setNameInput(e.target.value)}
          />
          <button
            type="submit"
            className="vmark-btn vmark-btn-primary"
            disabled={!dirInput.trim()}
          >
            加入并打开
          </button>
        </form>
      )}

      {pinnedProjects.length === 0 && unpinnedRecents.length === 0 ? (
        <div className="jmark-ws-empty">
          点右上角 <strong>打开文件夹</strong> 固定常用工作目录，或点 <strong>打开文件</strong> 直接查看单篇文档。
        </div>
      ) : (
        <div className="vmark-recent-list jmark-ws-list">
          {pinnedProjects.map((proj) => {
            const isCurrent = isSameDisplayPath(proj.path, currentWorkspaceRoot);
            return (
              <div
                key={proj.path}
                className={`vmark-ws-chip jmark-ws-chip ${isCurrent ? 'active' : ''}`}
              >
                <button
                  type="button"
                  className="jmark-ws-chip-main"
                  onClick={() => onSwitchProject(proj.path)}
                  title={`${proj.name} · ${proj.path}`}
                >
                  {isCurrent ? (
                    <span className="vmark-ws-host-dot" aria-hidden="true" />
                  ) : (
                    <Folder size={11.5} className="jmark-ws-chip-icon" />
                  )}
                  <span className="jmark-ws-chip-label">{proj.name}</span>
                </button>
                <span className="jmark-ws-chip-tools">
                  {onOpenProjectInSplitPane && (
                    <button
                      type="button"
                      className="jmark-ws-chip-tool"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenProjectInSplitPane(proj.path);
                      }}
                      title={`在右侧分屏打开「${proj.name}」`}
                      aria-label={`在右侧分屏打开 ${proj.name}`}
                    >
                      <SplitSquareHorizontal size={11} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="jmark-ws-chip-tool is-danger"
                    onClick={(e) => {
                      e.stopPropagation();
                      onUnpinProject(proj.path);
                    }}
                    title="取消固定（不删除本地文件）"
                    aria-label={`取消固定 ${proj.name}`}
                  >
                    <X size={11} />
                  </button>
                </span>
              </div>
            );
          })}

          {pinnedProjects.length > 0 && unpinnedRecents.length > 0 && (
            <span className="jmark-ws-divider" aria-hidden="true" />
          )}

          {unpinnedRecents.map((dirPath) => {
            const shortName = dirPath.split(/[\\/]/).filter(Boolean).pop() || dirPath;
            return (
              <div key={dirPath} className="vmark-ws-chip jmark-ws-chip is-recent">
                <button
                  type="button"
                  className="jmark-ws-chip-main"
                  onClick={() => onSwitchProject(dirPath)}
                  title={`最近访问 · ${dirPath}`}
                >
                  <Clock size={11} className="jmark-ws-chip-icon" />
                  <span className="jmark-ws-chip-label">{shortName}</span>
                </button>
                <span className="jmark-ws-chip-tools">
                  {onOpenProjectInSplitPane && (
                    <button
                      type="button"
                      className="jmark-ws-chip-tool"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenProjectInSplitPane(dirPath);
                      }}
                      title={`在右侧分屏打开「${shortName}」`}
                      aria-label={`在右侧分屏打开 ${shortName}`}
                    >
                      <SplitSquareHorizontal size={11} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="jmark-ws-chip-tool"
                    onClick={(e) => {
                      e.stopPropagation();
                      onPinProject(dirPath, shortName);
                    }}
                    title="固定到工作区"
                    aria-label={`固定 ${shortName} 到工作区`}
                  >
                    <Pin size={11} />
                  </button>
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
