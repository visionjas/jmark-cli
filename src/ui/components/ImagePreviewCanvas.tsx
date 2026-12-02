/**
 * [INPUT]: 依赖 react、lucide-react 与 protocol.ts，接收单张图片文档路径、媒体令牌与文件修改时间戳
 * [OUTPUT]: 对外提供 ImagePreviewCanvas 组件，支持高清缩放、自适应窗口、像素分辨率读取与同名覆盖生图秒级热刷新
 * [POS]: src/ui/components 的独立单图预览画布组件，与 WysiwygCanvas / SourceCanvas 并列挂载于 App.tsx
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import React, { useMemo, useState } from 'react';
import { Maximize2, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import type { ImageFileMeta } from '../../shared/protocol.js';

export interface ImagePreviewCanvasProps {
  docId: string;
  filePath: string;
  title: string;
  sessionId?: string;
  wsPort?: number;
  mediaToken?: string;
  wsToken?: string;
  revision: string;
  imageMeta?: ImageFileMeta | null;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const ImagePreviewCanvas: React.FC<ImagePreviewCanvasProps> = ({
  docId,
  filePath,
  title,
  sessionId,
  wsPort,
  mediaToken,
  wsToken,
  revision,
  imageMeta,
}) => {
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const [naturalDim, setNaturalDim] = useState<{ w: number; h: number } | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);

  const imageUrl = useMemo(() => {
    const token = mediaToken || wsToken || '';
    const portPart = wsPort ? `http://127.0.0.1:${wsPort}` : '';
    const ver = `${revision}_${imageMeta?.mtimeMs ?? 0}_${imageMeta?.byteSize ?? 0}`;
    const q = new URLSearchParams({
      token,
      src: filePath,
      docId,
      docPath: filePath,
      ...(sessionId ? { sessionId } : {}),
      v: ver,
    });
    return `${portPart}/amark-media?${q.toString()}`;
  }, [docId, filePath, imageMeta?.byteSize, imageMeta?.mtimeMs, mediaToken, revision, sessionId, wsPort, wsToken]);

  const adjustZoom = (delta: number) => {
    setZoom((prev) => {
      const cur = prev === 'fit' ? 1 : prev;
      return Math.max(0.2, Math.min(5, Math.round((cur + delta) * 100) / 100));
    });
  };

  return (
    <div
      className="jmark-image-preview-wrap"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        width: '100%',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '8px 16px',
          borderBottom: '1px solid var(--vmark-border, rgba(128,128,128,0.18))',
          fontSize: 12,
          gap: 12,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, opacity: 0.85, minWidth: 0 }}>
          <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {title}
          </strong>
          {naturalDim && (
            <span>
              {naturalDim.w} × {naturalDim.h} px
            </span>
          )}
          {imageMeta && <span>{formatByteSize(imageMeta.byteSize)}</span>}
          <span style={{ opacity: 0.65 }}>· 实时热刷新已开启 ({revision})</span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            className="vmark-btn"
            style={{ height: 26, padding: '0 8px' }}
            onClick={() => adjustZoom(-0.25)}
            title="缩小"
          >
            <ZoomOut size={13} />
          </button>
          <span style={{ minWidth: 46, textAlign: 'center', fontVariantNumeric: 'tabular-nums' }}>
            {zoom === 'fit' ? '自适应' : `${Math.round(zoom * 100)}%`}
          </span>
          <button
            type="button"
            className="vmark-btn"
            style={{ height: 26, padding: '0 8px' }}
            onClick={() => adjustZoom(0.25)}
            title="放大"
          >
            <ZoomIn size={13} />
          </button>
          <button
            type="button"
            className="vmark-btn"
            style={{ height: 26, padding: '0 8px' }}
            onClick={() => setZoom(1)}
            title="1:1 原始像素"
          >
            <Maximize2 size={12} />
            <span style={{ marginLeft: 4 }}>1:1</span>
          </button>
          <button
            type="button"
            className="vmark-btn"
            style={{ height: 26, padding: '0 8px' }}
            onClick={() => setZoom('fit')}
            title="自适应窗口"
          >
            <RotateCcw size={12} />
            <span style={{ marginLeft: 4 }}>自适应</span>
          </button>
        </div>
      </div>

      <div
        style={{
          flex: 1,
          overflow: 'auto',
          display: 'flex',
          alignItems: zoom === 'fit' ? 'center' : 'flex-start',
          justifyContent: 'center',
          padding: 24,
          background:
            'repeating-conic-gradient(rgba(128,128,128,0.06) 0% 25%, transparent 0% 50%) 50% / 20px 20px',
        }}
      >
        {loadErr ? (
          <div style={{ padding: 24, opacity: 0.75 }}>{loadErr}</div>
        ) : (
          <img
            key={imageUrl}
            src={imageUrl}
            alt={title}
            onLoad={(e) => {
              setLoadErr(null);
              setNaturalDim({
                w: e.currentTarget.naturalWidth,
                h: e.currentTarget.naturalHeight,
              });
            }}
            onError={() => setLoadErr(`图片加载失败：${filePath}`)}
            style={
              zoom === 'fit'
                ? {
                    maxWidth: '100%',
                    maxHeight: '100%',
                    objectFit: 'contain',
                    borderRadius: 6,
                    boxShadow: '0 8px 32px rgba(0,0,0,0.14)',
                  }
                : {
                    width: naturalDim ? Math.round(naturalDim.w * zoom) : undefined,
                    maxWidth: 'none',
                    borderRadius: 6,
                    boxShadow: '0 8px 32px rgba(0,0,0,0.14)',
                  }
            }
          />
        )}
      </div>
    </div>
  );
};
