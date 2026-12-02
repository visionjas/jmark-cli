// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/ui/i18n.js';
import { formatMsg, getMessages, summarizeSelectionHeadTail } from '../src/shared/i18n/index.js';
import {
  SelectionBubbleBar,
  type SelectionBubblePosition,
} from '../src/ui/components/SelectionBubbleBar.js';
import { StartConversationModal } from '../src/ui/components/StartConversationModal.js';

function makePosition(overrides: Partial<SelectionBubblePosition> = {}): SelectionBubblePosition {
  return {
    anchorTop: 220,
    anchorBottom: 242,
    anchorLeft: 44,
    selKey: 1,
    preferCollapsed: false,
    outOfView: false,
    sel: {
      text: '示例选中文本',
      isEmpty: false,
      fromLine: 10,
      toLine: 10,
      mode: 'wysiwyg',
    },
    ...overrides,
  };
}

describe('SelectionBubbleBar left-top narrow drawer lifecycle', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    Object.defineProperty(window, 'innerWidth', { value: 600, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  const renderBar = (position: SelectionBubblePosition) => {
    act(() => {
      root.render(
        React.createElement(I18nProvider, {
          locale: 'zh-CN',
          children: React.createElement(SelectionBubbleBar, {
            position,
            justPinned: false,
            onPin: vi.fn(),
            onAiAction: vi.fn(),
            onRequestRefinedSelection: vi.fn(),
          }),
        })
      );
    });
  };

  it('shows full drawer above selection start, then retracts into narrow upper-left handle after 2.4s', () => {
    renderBar(makePosition({ selKey: 1, anchorLeft: 44, anchorTop: 220 }));

    const anchor = container.querySelector('.vmark-floating-drawer-anchor') as HTMLElement | null;
    expect(anchor).not.toBeNull();
    expect(anchor?.style.transform).toBe('translateY(-100%)');
    expect(anchor?.style.left).toBe('28px'); // 44 - 16px drawer handle width
    expect(container.querySelector('.vmark-floating-ai')).not.toBeNull();
    expect(container.querySelector('.vmark-floating-drawer-handle')).toBeNull();

    // Still expanded before 2.4s
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(container.querySelector('.vmark-floating-ai')).not.toBeNull();

    // Collapses in-place at the exact same upper-left coordinates after 2.4s
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(container.querySelector('.vmark-floating-ai')).toBeNull();
    expect(container.querySelector('.vmark-floating-drawer-handle')).not.toBeNull();
    const collapsedAnchor = container.querySelector('.vmark-floating-drawer-anchor') as HTMLElement;
    expect(collapsedAnchor.style.left).toBe('28px');
    expect(collapsedAnchor.style.top).toBe('214px');
    expect(collapsedAnchor.style.transform).toBe('translateY(-100%)');
  });

  it('stays expanded while hovered and collapses 850ms after mouse leave', () => {
    renderBar(makePosition({ selKey: 2 }));

    const bar = container.querySelector('.vmark-floating-ai') as HTMLElement;
    act(() => {
      bar.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.querySelector('.vmark-floating-ai')).not.toBeNull();

    act(() => {
      bar.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(container.querySelector('.vmark-floating-ai')).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(container.querySelector('.vmark-floating-drawer-handle')).not.toBeNull();
  });

  it('slides open on hovering or clicking the narrow drawer handle, and supports manual grip collapse', () => {
    renderBar(makePosition({ selKey: 3, preferCollapsed: true }));

    const handle = container.querySelector('.vmark-floating-drawer-handle') as HTMLButtonElement | null;
    expect(handle).not.toBeNull();

    act(() => {
      handle!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(container.querySelector('.vmark-floating-ai')).not.toBeNull();

    // Clicking the left grip manually collapses back into the narrow drawer
    const grip = container.querySelector('.vmark-floating-drawer-grip') as HTMLButtonElement | null;
    expect(grip).not.toBeNull();
    act(() => {
      grip!.click();
    });
    expect(container.querySelector('.vmark-floating-ai')).toBeNull();
    expect(container.querySelector('.vmark-floating-drawer-handle')).not.toBeNull();
  });

  it('flips below selection when selection is near top edge to avoid toolbar clipping', () => {
    renderBar(makePosition({ selKey: 4, anchorTop: 52, anchorBottom: 74 }));

    const anchor = container.querySelector('.vmark-floating-drawer-anchor') as HTMLElement;
    expect(anchor.style.transform).toBe('');
    expect(anchor.style.top).toBe('80px');
  });

  it('dynamically clears the top-floating live selection capsule when .vmark-stage-frame is mounted', () => {
    const stageFrame = document.createElement('div');
    stageFrame.className = 'vmark-stage-frame';
    stageFrame.getBoundingClientRect = () =>
      ({
        top: 44,
        bottom: 760,
        left: 0,
        right: 600,
        width: 600,
        height: 716,
        x: 0,
        y: 44,
        toJSON: () => ({}),
      }) as DOMRect;
    document.body.appendChild(stageFrame);

    try {
      // anchorTop = 108 (< 44 + 80 = 124) flips below selection to avoid colliding with top live-selection pill
      renderBar(makePosition({ selKey: 41, anchorTop: 108, anchorBottom: 130 }));
      const flippedAnchor = container.querySelector('.vmark-floating-drawer-anchor') as HTMLElement;
      expect(flippedAnchor.style.transform).toBe('');
      expect(flippedAnchor.style.top).toBe('136px');

      // anchorTop = 150 (>= 124) renders cleanly above selection
      renderBar(makePosition({ selKey: 42, anchorTop: 150, anchorBottom: 172 }));
      const normalAnchor = container.querySelector('.vmark-floating-drawer-anchor') as HTMLElement;
      expect(normalAnchor.style.transform).toBe('translateY(-100%)');
      expect(normalAnchor.style.top).toBe('144px');
    } finally {
      stageFrame.remove();
    }
  });

  it('collapses on scroll and hides when selection scrolls out of viewport', () => {
    renderBar(makePosition({ selKey: 5 }));
    expect(container.querySelector('.vmark-floating-ai')).not.toBeNull();

    renderBar(makePosition({ selKey: 5, preferCollapsed: true }));
    expect(container.querySelector('.vmark-floating-drawer-handle')).not.toBeNull();

    renderBar(makePosition({ selKey: 5, preferCollapsed: true, outOfView: true }));
    expect(container.querySelector('.vmark-floating-drawer-handle')).toBeNull();
    expect(container.querySelector('.vmark-floating-ai')).toBeNull();

    renderBar(makePosition({ selKey: 5, preferCollapsed: true, outOfView: false }));
    expect(container.querySelector('.vmark-floating-drawer-handle')).not.toBeNull();
  });

  it('retires the legacy inline Ask button, exposes "+ 新对话提问" direct action, and attaches head-tail selection context to StartConversationModal', () => {
    const onRequestNewChatAsk = vi.fn();
    const longSelText =
      '天记得起床打包要卖的快递，顺便去驿站寄出。3、每天锻炼至少15分钟，晚上复盘明天待办清单。';
    const pos = makePosition({
      selKey: 6,
      sel: {
        text: longSelText,
        isEmpty: false,
        fromLine: 16,
        toLine: 23,
        mode: 'wysiwyg',
      },
    });

    act(() => {
      root.render(
        React.createElement(I18nProvider, {
          locale: 'zh-CN',
          children: React.createElement(SelectionBubbleBar, {
            position: pos,
            justPinned: false,
            onPin: vi.fn(),
            onAiAction: vi.fn(),
            onRequestRefinedSelection: vi.fn(),
            onRequestNewChatAsk,
          }),
        })
      );
    });

    const buttons = Array.from(container.querySelectorAll('button')).map(
      (b) => b.textContent?.trim() ?? ''
    );
    // Legacy standalone "提问" button is retired; "+ 新对话提问" action button is present
    expect(buttons).not.toContain('提问');
    expect(buttons).toContain('+ 新对话提问');

    const newChatAskBtn = container.querySelector(
      '.vmark-btn-new-chat-ask'
    ) as HTMLButtonElement | null;
    expect(newChatAskBtn).not.toBeNull();
    act(() => {
      newChatAskBtn!.click();
    });
    expect(onRequestNewChatAsk).toHaveBeenCalledTimes(1);
    expect(onRequestNewChatAsk).toHaveBeenCalledWith(pos.sel);

    // Head + tail summary helper & live-pill copy (no line numbers `L16–L23`)
    expect(summarizeSelectionHeadTail('短句不加省略号', 12)).toBe('短句不加省略号');
    const headTail = summarizeSelectionHeadTail(longSelText, 12);
    expect(headTail).toBe('天记得起床打包要卖的快递……晚上复盘明天待办清单。');

    const zh = getMessages('zh-CN');
    expect(zh.app.liveSelectionTag).toBe('终端已实时感知框选');
    expect(formatMsg(zh.app.liveSelectionMeta, { count: 42 })).toBe('42字，直接提问吧！');
    expect(formatMsg(zh.app.liveSelectionStandaloneMeta, { count: 42 })).toBe(
      '42字，切回终端直接发话即可！'
    );
    expect(zh.app.liveSelectionMeta).not.toContain('L{from}');

    // In standalone Global view (`canPin={false}`), "+ 固定引用" is hidden while "+ 新对话提问" remains
    act(() => {
      root.render(
        React.createElement(I18nProvider, {
          locale: 'zh-CN',
          children: React.createElement(SelectionBubbleBar, {
            position: { ...pos, selKey: 7 },
            justPinned: false,
            canPin: false,
            onPin: vi.fn(),
            onAiAction: vi.fn(),
            onRequestRefinedSelection: vi.fn(),
            onRequestNewChatAsk,
          }),
        })
      );
    });
    const standaloneButtons = Array.from(container.querySelectorAll('button')).map(
      (b) => b.textContent?.trim() ?? ''
    );
    expect(standaloneButtons).not.toContain('+ 固定引用');
    expect(standaloneButtons).toContain('+ 新对话提问');

    // StartConversationModal displays attached selection chip and submits selection alongside prompt
    const onModalSubmit = vi.fn();
    act(() => {
      root.render(
        React.createElement(I18nProvider, {
          locale: 'zh-CN',
          children: React.createElement(StartConversationModal, {
            target: {
              filePath: '/Users/test/Vault/计划.md',
              fileName: '计划.md',
              preview: {
                filePath: '/Users/test/Vault/计划.md',
                workspaceRoot: '/Users/test/Vault',
                workspaceName: 'Vault',
                projectId: 'proj_1',
                isCrossWorkspace: false,
                bridgeReady: true,
              },
              selection: pos.sel,
            },
            submitting: false,
            onSubmit: onModalSubmit,
            onCancel: vi.fn(),
          }),
        })
      );
    });

    const chip = container.querySelector('.vmark-modal-selection-chip');
    expect(chip).not.toBeNull();
    expect(chip!.textContent).toContain('已附带框选内容');
    expect(chip!.textContent).toContain('天记得起床打包要卖的快递');

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea.classList.contains('vmark-modal-textarea')).toBe(true);
    expect(textarea.placeholder).toContain('针对框选内容输入你的问题');
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value'
      )?.set;
      setter?.call(textarea, '帮我把这段待办拆成早晚两块');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const submitBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('发起新对话')
    );
    expect(submitBtn).toBeDefined();
    act(() => {
      submitBtn!.click();
    });
    expect(onModalSubmit).toHaveBeenCalledWith(
      '/Users/test/Vault/计划.md',
      '帮我把这段待办拆成早晚两块',
      pos.sel
    );

    // When bridgeReady=false & canHostMessage=false (Global standalone view), modal explicitly warns and switches button to "写入接力队列"
    act(() => {
      root.render(
        React.createElement(I18nProvider, {
          locale: 'zh-CN',
          children: React.createElement(StartConversationModal, {
            target: {
              filePath: 'C:\\Users\\bao\\Vault\\计划.md',
              fileName: '计划.md',
              preview: {
                filePath: 'C:\\Users\\bao\\Vault\\计划.md',
                workspaceRoot: 'C:\\Users\\bao\\Vault',
                workspaceName: 'Vault',
                projectId: null,
                isCrossWorkspace: false,
                bridgeReady: false,
              },
              selection: pos.sel,
            },
            submitting: false,
            canHostMessage: false,
            canBridgeCreate: false,
            onSubmit: onModalSubmit,
            onCancel: vi.fn(),
          }),
        })
      );
    });
    expect(container.textContent).toContain('未开放自动建窗接口');
    const taGlobal = container.querySelector('textarea') as HTMLTextAreaElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value'
      )?.set;
      setter?.call(taGlobal, '请解释这个');
      taGlobal.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('写入接力队列');

    // When bridgeReady=false BUT canHostMessage=true (aux_pane on Windows), entering a prompt promotes button to "发起新对话" (native ui/message target="new")
    act(() => {
      root.render(
        React.createElement(I18nProvider, {
          locale: 'zh-CN',
          children: React.createElement(StartConversationModal, {
            target: {
              filePath: 'C:\\Users\\bao\\Vault\\计划.md',
              fileName: '计划.md',
              preview: {
                filePath: 'C:\\Users\\bao\\Vault\\计划.md',
                workspaceRoot: 'C:\\Users\\bao\\Vault',
                workspaceName: 'Vault',
                projectId: null,
                isCrossWorkspace: false,
                bridgeReady: false,
              },
              selection: pos.sel,
            },
            submitting: false,
            canHostMessage: true,
            canBridgeCreate: false,
            onSubmit: onModalSubmit,
            onCancel: vi.fn(),
          }),
        })
      );
    });
    const taAux = container.querySelector('textarea') as HTMLTextAreaElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value'
      )?.set;
      setter?.call(taAux, '请解释这个');
      taAux.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('发起新对话');

    // When in global full-page view (`canHostMessage=false`, `bridgeReady=false`) BUT chuanban theme bridge is active (`themeBridgeCreateReady=true`),
    // modal hides the unavailable fallback note and restores direct "创建空白对话" / "发起新对话"!
    act(() => {
      root.render(
        React.createElement(I18nProvider, {
          locale: 'zh-CN',
          children: React.createElement(StartConversationModal, {
            target: {
              filePath: 'C:\\Users\\bao\\Vault\\计划.md',
              fileName: '计划.md',
              preview: {
                filePath: 'C:\\Users\\bao\\Vault\\计划.md',
                workspaceRoot: 'C:\\Users\\bao\\Vault',
                workspaceName: 'Vault',
                projectId: 'proj_vault',
                isCrossWorkspace: false,
                bridgeReady: false,
                themeBridgeCreateReady: true,
              },
              selection: pos.sel,
            },
            submitting: false,
            canHostMessage: false,
            canBridgeCreate: false,
            canThemeBridgeCreate: true,
            onSubmit: onModalSubmit,
            onCancel: vi.fn(),
          }),
        })
      );
    });
    expect(container.textContent).not.toContain('未开放自动建窗接口');
    expect(container.textContent).toContain('发起新对话');
    expect(container.querySelector('.vmark-modal-doc-name.is-same-ws')?.textContent).toBe('计划.md');
    expect(container.textContent).toContain('已匹配本工作区提示词');

    // Cross-workspace document: bold orange `.is-cross-ws` filename + `已为你匹配跨工作区提示词`
    act(() => {
      root.render(
        React.createElement(I18nProvider, {
          locale: 'zh-CN',
          children: React.createElement(StartConversationModal, {
            target: {
              filePath: '/Users/test/Root/Factory/theme/SKILL.md',
              fileName: 'SKILL.md',
              preview: {
                filePath: '/Users/test/Root/Factory/theme/SKILL.md',
                workspaceRoot: '/Users/test/Root/Factory/theme',
                workspaceName: 'theme',
                projectId: 'proj_theme',
                isCrossWorkspace: true,
                bridgeReady: true,
              },
              selection: null,
            },
            submitting: false,
            onSubmit: onModalSubmit,
            onCancel: vi.fn(),
          }),
        })
      );
    });
    expect(container.querySelector('.vmark-modal-doc-name.is-cross-ws')?.textContent).toBe(
      'SKILL.md'
    );
    expect(container.textContent).toContain('已为你匹配跨工作区提示词');
  });
});
