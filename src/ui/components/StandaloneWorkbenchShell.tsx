/**
 * [INPUT]: 依赖 react、lucide-react、@modelcontextprotocol/ext-apps、i18n.tsx、HeaderRightCluster.tsx、App.tsx 与 protocol.ts
 * [OUTPUT]: 对外提供 StandaloneWorkbenchShell 组件，实现 Obsidian 风格无缝文件夹标签壳、可拖拽分屏与全窗唯一的「分屏 / 设置 / 强化同步」全局控制栏
 * [POS]: src/ui/components 的独立窗口顶层多任务外壳，在 standaloneWindow 模式下包裹一个或多个独立会话 AppRoot 并统一托管窗口标题 `jmark-cli`
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  Columns2,
  ExternalLink,
  FileText,
  Folder,
  Image as ImageIcon,
  Plus,
  Rows2,
  X,
} from 'lucide-react';
import type { App } from '@modelcontextprotocol/ext-apps';
import type { BootConfig, DocumentKind, LocaleId, TransportKind } from '../../shared/protocol.js';
import { I18nProvider } from '../i18n.js';
import { AppRoot, type PaneLiveMeta, type PaneOpenTarget } from '../App.js';
import { HeaderRightCluster } from './HeaderRightCluster.js';

type SplitDirection = 'horizontal' | 'vertical';

interface PaneLeafNode {
  kind: 'leaf';
  paneId: string;
  sessionId: string;
  initialTarget?: PaneOpenTarget;
}

interface PaneSplitNode {
  kind: 'split';
  splitId: string;
  direction: SplitDirection;
  ratio: number; // 0.18 .. 0.82
  first: PaneTreeNode;
  second: PaneTreeNode;
}

type PaneTreeNode = PaneLeafNode | PaneSplitNode;

interface WorkbenchTab {
  tabId: string;
  root: PaneTreeNode;
  activePaneId: string;
}

function makeShortId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function collectLeafPanes(node: PaneTreeNode): PaneLeafNode[] {
  if (node.kind === 'leaf') return [node];
  return [...collectLeafPanes(node.first), ...collectLeafPanes(node.second)];
}

function splitLeafInTree(
  node: PaneTreeNode,
  targetPaneId: string,
  direction: SplitDirection,
  newLeaf: PaneLeafNode
): PaneTreeNode {
  if (node.kind === 'leaf') {
    if (node.paneId !== targetPaneId) return node;
    return {
      kind: 'split',
      splitId: makeShortId('sp'),
      direction,
      ratio: 0.5,
      first: node,
      second: newLeaf,
    };
  }
  return {
    ...node,
    first: splitLeafInTree(node.first, targetPaneId, direction, newLeaf),
    second: splitLeafInTree(node.second, targetPaneId, direction, newLeaf),
  };
}

function removeLeafFromTree(node: PaneTreeNode, targetPaneId: string): PaneTreeNode | null {
  if (node.kind === 'leaf') {
    return node.paneId === targetPaneId ? null : node;
  }
  const nextFirst = removeLeafFromTree(node.first, targetPaneId);
  const nextSecond = removeLeafFromTree(node.second, targetPaneId);
  if (!nextFirst && !nextSecond) return null;
  if (!nextFirst) return nextSecond;
  if (!nextSecond) return nextFirst;
  return { ...node, first: nextFirst, second: nextSecond };
}

function updateSplitRatioInTree(
  node: PaneTreeNode,
  splitId: string,
  nextRatio: number
): PaneTreeNode {
  if (node.kind === 'leaf') return node;
  if (node.splitId === splitId) {
    return { ...node, ratio: Math.max(0.18, Math.min(0.82, nextRatio)) };
  }
  return {
    ...node,
    first: updateSplitRatioInTree(node.first, splitId, nextRatio),
    second: updateSplitRatioInTree(node.second, splitId, nextRatio),
  };
}

export interface StandaloneWorkbenchShellProps {
  mcpApp: App;
  bootConfig: BootConfig;
}

export const StandaloneWorkbenchShell: React.FC<StandaloneWorkbenchShellProps> = ({
  mcpApp,
  bootConfig,
}) => {
  const initialPrimarySession = bootConfig.defaultSessionId || 'default';
  const [tabs, setTabs] = useState<WorkbenchTab[]>(() => {
    const firstPaneId = 'pane_primary';
    return [
      {
        tabId: 'tab_primary',
        activePaneId: firstPaneId,
        root: {
          kind: 'leaf',
          paneId: firstPaneId,
          sessionId: initialPrimarySession,
        },
      },
    ];
  });
  const [activeTabId, setActiveTabId] = useState<string>('tab_primary');
  const [paneMetaMap, setPaneMetaMap] = useState<Record<string, PaneLiveMeta>>({});
  const [settingsPaneId, setSettingsPaneId] = useState<string | null>(null);
  const [splitMenuOpen, setSplitMenuOpen] = useState(false);

  const paneMetaRef = useRef<Record<string, PaneLiveMeta>>({});
  paneMetaRef.current = paneMetaMap;
  const splitMenuRef = useRef<HTMLDivElement | null>(null);

  const activeTab = useMemo(
    () => tabs.find((t) => t.tabId === activeTabId) ?? tabs[0],
    [tabs, activeTabId]
  );

  const activeTabLeaves = useMemo(
    () => (activeTab ? collectLeafPanes(activeTab.root) : []),
    [activeTab]
  );

  const activePaneMeta = activeTab ? paneMetaMap[activeTab.activePaneId] : undefined;
  const activeLocale: LocaleId = activePaneMeta?.locale ?? 'zh-CN';
  const activeTransportKind: TransportKind = activePaneMeta?.transportKind ?? 'connecting';
  const activeHasUpdate = Boolean(activePaneMeta?.hasUpdate);
  const activeLatestVersion = activePaneMeta?.latestVersion ?? null;
  const isActiveSettingsOpen = Boolean(activeTab && settingsPaneId === activeTab.activePaneId);

  // Keep native Chromium `--app` window title permanently crisp: `jmark-cli`
  useEffect(() => {
    document.title = 'jmark-cli';
  }, []);

  // Dismiss split dropdown on outside click or Escape
  useEffect(() => {
    if (!splitMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (splitMenuRef.current && !splitMenuRef.current.contains(e.target as Node)) {
        setSplitMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSplitMenuOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [splitMenuOpen]);

  const handlePaneMetaChange = useCallback((paneId: string, meta: PaneLiveMeta) => {
    setPaneMetaMap((prev) => {
      const cur = prev[paneId];
      if (
        cur &&
        cur.title === meta.title &&
        cur.hasActiveDocument === meta.hasActiveDocument &&
        cur.docKind === meta.docKind &&
        cur.dirty === meta.dirty &&
        cur.workspaceRoot === meta.workspaceRoot &&
        cur.filePath === meta.filePath &&
        cur.transportKind === meta.transportKind &&
        cur.settingsOpen === meta.settingsOpen &&
        cur.hasUpdate === meta.hasUpdate &&
        cur.latestVersion === meta.latestVersion &&
        cur.locale === meta.locale
      ) {
        return prev;
      }
      return { ...prev, [paneId]: meta };
    });
  }, []);

  const activatePaneInTab = useCallback((tabId: string, paneId: string) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId === tabId && t.activePaneId !== paneId ? { ...t, activePaneId: paneId } : t
      )
    );
  }, []);

  const handleToggleGlobalSettings = useCallback(() => {
    if (!activeTab) return;
    setSettingsPaneId((cur) => (cur === activeTab.activePaneId ? null : activeTab.activePaneId));
  }, [activeTab]);

  const handlePaneSettingsOpenChange = useCallback((paneId: string, open: boolean) => {
    setSettingsPaneId((cur) => {
      if (open) return paneId;
      return cur === paneId ? null : cur;
    });
  }, []);

  const handleNewTab = useCallback(
    (target?: PaneOpenTarget) => {
      const curActivePaneId = activeTab?.activePaneId;
      const inheritedWs =
        target?.workspaceDir ??
        (curActivePaneId ? paneMetaRef.current[curActivePaneId]?.workspaceRoot : undefined);
      const paneId = makeShortId('pane');
      const sessionId = makeShortId('tab');
      const newTabId = makeShortId('t');
      const newTab: WorkbenchTab = {
        tabId: newTabId,
        activePaneId: paneId,
        root: {
          kind: 'leaf',
          paneId,
          sessionId,
          initialTarget:
            inheritedWs || target?.filePath
              ? { workspaceDir: inheritedWs, filePath: target?.filePath }
              : undefined,
        },
      };
      setTabs((prev) => [...prev, newTab]);
      setActiveTabId(newTabId);
    },
    [activeTab]
  );

  const handleSplitActivePane = useCallback(
    (direction: SplitDirection, target?: PaneOpenTarget) => {
      if (!activeTab) return;
      const sourcePaneId = activeTab.activePaneId;
      const inheritedWs =
        target?.workspaceDir ?? paneMetaRef.current[sourcePaneId]?.workspaceRoot;
      const newPaneId = makeShortId('pane');
      const newSessionId = makeShortId('pane');
      const newLeaf: PaneLeafNode = {
        kind: 'leaf',
        paneId: newPaneId,
        sessionId: newSessionId,
        initialTarget:
          inheritedWs || target?.filePath
            ? { workspaceDir: inheritedWs, filePath: target?.filePath }
            : undefined,
      };
      setTabs((prev) =>
        prev.map((t) =>
          t.tabId !== activeTab.tabId
            ? t
            : {
                ...t,
                activePaneId: newPaneId,
                root: splitLeafInTree(t.root, sourcePaneId, direction, newLeaf),
              }
        )
      );
    },
    [activeTab]
  );

  const handleClosePane = useCallback((tabId: string, paneId: string) => {
    setSettingsPaneId((cur) => (cur === paneId ? null : cur));
    setTabs((prev) => {
      const targetTab = prev.find((t) => t.tabId === tabId);
      if (!targetTab) return prev;
      const nextRoot = removeLeafFromTree(targetTab.root, paneId);
      if (!nextRoot) {
        if (prev.length <= 1) return prev;
        const remaining = prev.filter((t) => t.tabId !== tabId);
        setActiveTabId((curAct) => (curAct === tabId ? remaining[remaining.length - 1].tabId : curAct));
        return remaining;
      }
      const leaves = collectLeafPanes(nextRoot);
      const nextActivePane =
        targetTab.activePaneId === paneId
          ? (leaves[leaves.length - 1]?.paneId ?? leaves[0].paneId)
          : targetTab.activePaneId;
      return prev.map((t) =>
        t.tabId === tabId ? { ...t, root: nextRoot, activePaneId: nextActivePane } : t
      );
    });
  }, []);

  const handleCloseTab = useCallback((tabId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setTabs((prev) => {
      if (prev.length <= 1) return prev;
      const closingTab = prev.find((t) => t.tabId === tabId);
      if (closingTab) {
        const closingPaneIds = new Set(collectLeafPanes(closingTab.root).map((l) => l.paneId));
        setSettingsPaneId((cur) => (cur && closingPaneIds.has(cur) ? null : cur));
      }
      const idx = prev.findIndex((t) => t.tabId === tabId);
      const remaining = prev.filter((t) => t.tabId !== tabId);
      setActiveTabId((curAct) => {
        if (curAct !== tabId) return curAct;
        const fallback = remaining[Math.max(0, idx - 1)] ?? remaining[0];
        return fallback.tabId;
      });
      return remaining;
    });
  }, []);

  const spawnSeparateOsWindow = useCallback(() => {
    const curPaneId = activeTab?.activePaneId;
    const curMeta = curPaneId ? paneMetaRef.current[curPaneId] : undefined;
    if (!bootConfig.wsPort || !bootConfig.wsToken) return;
    try {
      const ws = new WebSocket(
        `ws://127.0.0.1:${bootConfig.wsPort}/?token=${encodeURIComponent(bootConfig.wsToken)}`
      );
      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'spawn_window',
            workspaceDir: curMeta?.workspaceRoot,
            filePath: curMeta?.filePath ?? undefined,
          })
        );
        setTimeout(() => ws.close(), 250);
      };
    } catch {
      // ignore
    }
  }, [activeTab?.activePaneId, bootConfig.wsPort, bootConfig.wsToken]);

  // Keyboard shortcuts: Cmd/Ctrl+D (Right Split), Cmd/Ctrl+Shift+D (Bottom Split), Alt+T (New Tab)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.code === 'KeyD') {
        e.preventDefault();
        if (e.shiftKey) {
          handleSplitActivePane('vertical');
        } else {
          handleSplitActivePane('horizontal');
        }
        return;
      }
      if (e.altKey && !mod && e.code === 'KeyT') {
        e.preventDefault();
        handleNewTab();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleNewTab, handleSplitActivePane]);

  const startDragSplit = (
    tabId: string,
    splitId: string,
    direction: SplitDirection,
    containerEl: HTMLElement | null,
    e: React.PointerEvent
  ) => {
    if (!containerEl) return;
    e.preventDefault();
    const rect = containerEl.getBoundingClientRect();
    const onMove = (ev: PointerEvent) => {
      const ratio =
        direction === 'horizontal'
          ? (ev.clientX - rect.left) / Math.max(1, rect.width)
          : (ev.clientY - rect.top) / Math.max(1, rect.height);
      setTabs((prev) =>
        prev.map((t) =>
          t.tabId === tabId ? { ...t, root: updateSplitRatioInTree(t.root, splitId, ratio) } : t
        )
      );
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const renderTree = (
    tab: WorkbenchTab,
    node: PaneTreeNode,
    isTabVisible: boolean,
    hasMultiplePanes: boolean
  ): React.ReactNode => {
    if (node.kind === 'leaf') {
      const isFocused = isTabVisible && tab.activePaneId === node.paneId;
      return (
        <PaneLeafSlot
          key={node.paneId}
          mcpApp={mcpApp}
          bootConfig={bootConfig}
          tabId={tab.tabId}
          node={node}
          isFocused={isFocused}
          hasMultiplePanes={hasMultiplePanes}
          paneSettingsOpen={settingsPaneId === node.paneId}
          onActivatePane={activatePaneInTab}
          onPaneSettingsOpenChange={handlePaneSettingsOpenChange}
          onClosePane={handleClosePane}
          onPaneMetaChange={handlePaneMetaChange}
          onRequestSplitPane={handleSplitActivePane}
          onRequestNewTab={handleNewTab}
        />
      );
    }

    const isHoriz = node.direction === 'horizontal';
    return (
      <SplitContainerView
        key={node.splitId}
        isHoriz={isHoriz}
        ratio={node.ratio}
        onDragStart={(el, ev) => startDragSplit(tab.tabId, node.splitId, node.direction, el, ev)}
        first={renderTree(tab, node.first, isTabVisible, true)}
        second={renderTree(tab, node.second, isTabVisible, true)}
      />
    );
  };

  const renderTabIcon = (docKind?: DocumentKind, hasDoc?: boolean) => {
    if (!hasDoc) return <Folder size={12} className="jmark-tab-icon" />;
    if (docKind === 'image') return <ImageIcon size={12} className="jmark-tab-icon" />;
    return <FileText size={12} className="jmark-tab-icon" />;
  };

  return (
    <I18nProvider locale={activeLocale}>
      <div className="jmark-iterm-workbench">
        {/* Layer 1: Obsidian-Style Seamless Folder-Tab Bar & Window-Unique Global Controls */}
        <div className="jmark-tabbar" role="tablist">
          <div className="jmark-tab-strip">
            {tabs.map((tab, idx) => {
              const isAct = tab.tabId === activeTab?.tabId;
              const leaves = collectLeafPanes(tab.root);
              const meta = paneMetaMap[tab.activePaneId];
              const label = meta?.title || `标签 ${idx + 1}`;
              return (
                <div
                  key={tab.tabId}
                  role="tab"
                  aria-selected={isAct}
                  className={`jmark-tab ${isAct ? 'is-active' : ''}`}
                  onClick={() => setActiveTabId(tab.tabId)}
                  title={meta?.filePath || meta?.workspaceRoot || label}
                >
                  {renderTabIcon(meta?.docKind, meta?.hasActiveDocument)}
                  <span className="jmark-tab-label">{label}</span>
                  {leaves.length > 1 && (
                    <span className="jmark-tab-split-count" title={`${leaves.length} 格分屏`}>
                      {leaves.length}
                    </span>
                  )}
                  {meta?.dirty && (
                    <span className="jmark-tab-dirty-dot" title="存在未保存改动" />
                  )}
                  {tabs.length > 1 && (
                    <button
                      type="button"
                      className="jmark-tab-close"
                      onClick={(e) => handleCloseTab(tab.tabId, e)}
                      title="关闭此标签页"
                      aria-label="关闭此标签页"
                    >
                      <X size={11} />
                    </button>
                  )}
                </div>
              );
            })}

            <button
              type="button"
              className="jmark-ghost-icon-btn"
              onClick={() => handleNewTab()}
              title="新建标签页 (Alt + T)"
              aria-label="新建标签页"
            >
              <Plus size={14} />
            </button>
          </div>

          {/* Window-Level Global Controls: Merged Split + Settings + Meadow Sync Pill (0px Jump, Rendered Once) */}
          <div className="jmark-tabbar-global">
            <div className="jmark-split-combo" ref={splitMenuRef}>
              <button
                type="button"
                className="jmark-split-main-btn"
                onClick={() => handleSplitActivePane('horizontal')}
                title="左右分屏（左看大纲/报告、右写正文，快捷键 ⌘D）"
              >
                <Columns2 size={13} />
                <span>分屏</span>
              </button>
              <button
                type="button"
                className={`jmark-split-caret-btn ${splitMenuOpen ? 'is-open' : ''}`}
                onClick={() => setSplitMenuOpen((v) => !v)}
                aria-expanded={splitMenuOpen}
                aria-label="更多分屏与窗口选项"
                title="更多分屏与独立窗口选项"
              >
                <ChevronDown size={11} />
              </button>

              {splitMenuOpen && (
                <div className="vmark-dropdown jmark-split-dropdown">
                  <button
                    type="button"
                    className="vmark-dropdown-item"
                    onClick={() => {
                      setSplitMenuOpen(false);
                      handleSplitActivePane('horizontal');
                    }}
                  >
                    <Columns2 size={13} />
                    <span>左右分屏</span>
                    <span className="vmark-dropdown-kbd">⌘D</span>
                  </button>
                  <button
                    type="button"
                    className="vmark-dropdown-item"
                    onClick={() => {
                      setSplitMenuOpen(false);
                      handleSplitActivePane('vertical');
                    }}
                  >
                    <Rows2 size={13} />
                    <span>上下分屏</span>
                    <span className="vmark-dropdown-kbd">⇧⌘D</span>
                  </button>
                  {activeTab && activeTabLeaves.length > 1 && (
                    <>
                      <div className="vmark-dropdown-sep" />
                      <button
                        type="button"
                        className="vmark-dropdown-item"
                        onClick={() => {
                          setSplitMenuOpen(false);
                          handleClosePane(activeTab.tabId, activeTab.activePaneId);
                        }}
                      >
                        <X size={13} />
                        <span>关闭当前分屏</span>
                      </button>
                    </>
                  )}
                  <div className="vmark-dropdown-sep" />
                  <button
                    type="button"
                    className="vmark-dropdown-item"
                    onClick={() => {
                      setSplitMenuOpen(false);
                      spawnSeparateOsWindow();
                    }}
                  >
                    <ExternalLink size={13} />
                    <span>弹出独立新窗口</span>
                  </button>
                </div>
              )}
            </div>

            <span className="jmark-bar-sep" aria-hidden="true" />

            <HeaderRightCluster
              transportKind={activeTransportKind}
              settingsOpen={isActiveSettingsOpen}
              hasUpdate={activeHasUpdate}
              latestVersion={activeLatestVersion}
              compactSettingsIcon={true}
              onToggleSettings={handleToggleGlobalSettings}
            />
          </div>
        </div>

        {/* Tab Stage Bodies (kept mounted with display:none so scroll & unsaved edits stay alive across tabs) */}
        <div className="jmark-workbench-stage">
          {tabs.map((tab) => {
            const isVisible = tab.tabId === activeTab?.tabId;
            const leavesCount = collectLeafPanes(tab.root).length;
            return (
              <div
                key={tab.tabId}
                className="jmark-tab-body"
                style={{ display: isVisible ? 'flex' : 'none' }}
              >
                {renderTree(tab, tab.root, isVisible, leavesCount > 1)}
              </div>
            );
          })}
        </div>
      </div>
    </I18nProvider>
  );
};

const PaneLeafSlot: React.FC<{
  mcpApp: App;
  bootConfig: BootConfig;
  tabId: string;
  node: PaneLeafNode;
  isFocused: boolean;
  hasMultiplePanes: boolean;
  paneSettingsOpen: boolean;
  onActivatePane: (tabId: string, paneId: string) => void;
  onPaneSettingsOpenChange: (paneId: string, open: boolean) => void;
  onClosePane: (tabId: string, paneId: string) => void;
  onPaneMetaChange: (paneId: string, meta: PaneLiveMeta) => void;
  onRequestSplitPane: (direction: SplitDirection, target?: PaneOpenTarget) => void;
  onRequestNewTab: (target?: PaneOpenTarget) => void;
}> = React.memo(({
  mcpApp,
  bootConfig,
  tabId,
  node,
  isFocused,
  hasMultiplePanes,
  paneSettingsOpen,
  onActivatePane,
  onPaneSettingsOpenChange,
  onClosePane,
  onPaneMetaChange,
  onRequestSplitPane,
  onRequestNewTab,
}) => {
  const paneBootConfig = useMemo<BootConfig>(
    () => ({
      ...bootConfig,
      defaultSessionId: node.sessionId,
    }),
    [bootConfig, node.sessionId]
  );

  const handleMeta = useCallback(
    (meta: PaneLiveMeta) => onPaneMetaChange(node.paneId, meta),
    [node.paneId, onPaneMetaChange]
  );

  const handleSettingsChange = useCallback(
    (open: boolean) => onPaneSettingsOpenChange(node.paneId, open),
    [node.paneId, onPaneSettingsOpenChange]
  );

  const handleClose = useCallback(
    () => onClosePane(tabId, node.paneId),
    [tabId, node.paneId, onClosePane]
  );

  return (
    <div
      className={`jmark-pane-slot ${hasMultiplePanes ? 'is-split' : ''} ${isFocused ? 'is-focused' : ''}`}
      onPointerDownCapture={() => onActivatePane(tabId, node.paneId)}
    >
      <AppRoot
        mcpApp={mcpApp}
        bootConfig={paneBootConfig}
        isActivePane={isFocused}
        isShellManaged={true}
        hasMultiplePanes={hasMultiplePanes}
        paneSettingsOpen={paneSettingsOpen}
        onPaneSettingsOpenChange={handleSettingsChange}
        onClosePane={hasMultiplePanes ? handleClose : undefined}
        initialOpenTarget={node.initialTarget}
        onPaneMetaChange={handleMeta}
        onRequestSplitPane={onRequestSplitPane}
        onRequestNewTab={onRequestNewTab}
      />
    </div>
  );
});

const SplitContainerView: React.FC<{
  isHoriz: boolean;
  ratio: number;
  onDragStart: (el: HTMLElement | null, e: React.PointerEvent) => void;
  first: React.ReactNode;
  second: React.ReactNode;
}> = ({ isHoriz, ratio, onDragStart, first, second }) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  return (
    <div
      ref={containerRef}
      className={`jmark-split-container ${isHoriz ? 'is-horiz' : 'is-vert'}`}
    >
      <div
        className="jmark-split-pane"
        style={{ flex: `0 0 calc(${(ratio * 100).toFixed(2)}% - 2px)` }}
      >
        {first}
      </div>
      <div
        className={`jmark-split-divider ${isHoriz ? 'is-horiz' : 'is-vert'}`}
        onPointerDown={(e) => onDragStart(containerRef.current, e)}
        title="拖拽调整分屏比例"
      />
      <div className="jmark-split-pane" style={{ flex: 1 }}>
        {second}
      </div>
    </div>
  );
};
