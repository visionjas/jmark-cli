/**
 * [INPUT]: 依赖 react、lucide-react、i18n.tsx 与 protocol.ts，接收连接状态、设置开关、紧凑图标模式与新开窗口回调
 * [OUTPUT]: 对外提供 HeaderRightCluster 组件，统一展示窗口级设置入口（支持纯图标紧凑模式）与草墨绿三态同步胶囊
 * [POS]: src/ui/components 的右上角公共状态组件，在独立窗口模式下上提至 StandaloneWorkbenchShell 全局唯一渲染，在嵌入式模式下由 TopToolbar/WorkspaceHome/SettingsPanel 复用
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import React, { useEffect, useRef, useState } from 'react';
import { AppWindow, Link2, Loader2, Settings, Wifi } from 'lucide-react';
import type { TransportKind } from '../../shared/protocol.js';
import { useI18n } from '../i18n.js';

interface HeaderRightClusterProps {
  transportKind: TransportKind;
  settingsOpen: boolean;
  hasUpdate?: boolean;
  latestVersion?: string | null;
  compactSettingsIcon?: boolean;
  onToggleSettings: () => void;
  onSpawnNewWindow?: () => void;
}

const TONE_CLASS: Record<TransportKind, string> = {
  ws: 'is-ws',
  connecting: 'is-connecting',
  rpc: 'is-rpc',
};

export const HeaderRightCluster: React.FC<HeaderRightClusterProps> = ({
  transportKind,
  settingsOpen,
  hasUpdate = false,
  latestVersion = null,
  compactSettingsIcon = false,
  onToggleSettings,
  onSpawnNewWindow,
}) => {
  const { m, fmt } = useI18n();
  const [tipVisible, setTipVisible] = useState(false);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    };
  }, []);

  const handleMouseEnter = () => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = setTimeout(() => {
      setTipVisible(true);
    }, 360);
  };

  const handleMouseLeave = () => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setTipVisible(false);
  };

  const info = m.sync[transportKind];
  const toneClass = TONE_CLASS[transportKind];

  return (
    <div className="vmark-header-persistent-right">
      {onSpawnNewWindow && (
        <button
          type="button"
          className="vmark-settings-trigger"
          onClick={onSpawnNewWindow}
          title="新开一个独立的 JMark 窗口（可一边看大纲/报告、一边写正文，鼠标点哪个窗口终端就感知哪个）"
        >
          <AppWindow size={13} />
          <span>+ 新窗口</span>
        </button>
      )}
      <button
        type="button"
        className={`vmark-settings-trigger ${compactSettingsIcon ? 'is-icon-only' : ''} ${settingsOpen ? 'is-active' : ''}`}
        onClick={onToggleSettings}
        aria-label={settingsOpen ? m.header.closeSettingsTitle : m.header.openSettingsTitle}
        title={
          settingsOpen
            ? m.header.closeSettingsTitle
            : hasUpdate && latestVersion
              ? fmt(m.header.updateAvailableTitle, { version: latestVersion })
              : m.header.openSettingsTitle
        }
      >
        <Settings size={compactSettingsIcon ? 14 : 13} />
        {!compactSettingsIcon && <span>{m.header.settings}</span>}
        {hasUpdate && (
          <span
            className={`vmark-update-dot ${compactSettingsIcon ? 'is-corner' : ''}`}
            aria-label={m.header.newVersionAria}
          />
        )}
      </button>

      <div
        className="vmark-sync-pill-wrap"
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
      >
        <span className={`vmark-sync-pill ${toneClass}`}>
          {transportKind === 'ws' ? (
            <Wifi size={11} />
          ) : transportKind === 'connecting' ? (
            <Loader2 size={11} className="vmark-spin" />
          ) : (
            <Link2 size={11} />
          )}
          <span>{info.label}</span>
        </span>

        {tipVisible && (
          <div className="vmark-sync-speech-bubble" role="tooltip">
            <div className="vmark-sync-bubble-title">{info.title}</div>
            <div className="vmark-sync-bubble-body">{info.body}</div>
          </div>
        )}
      </div>
    </div>
  );
};
