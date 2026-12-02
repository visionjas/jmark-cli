// @vitest-environment jsdom
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CursorTooltipHost,
  computeCursorTooltipPosition,
} from '../src/ui/components/CursorTooltipHost.js';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('CursorTooltipHost (zero-delay cursor-following explanation tooltip)', () => {
  let hostEl: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    root = createRoot(hostEl);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    hostEl.remove();
  });

  it('clamps and flips tooltip position cleanly near right, bottom, and narrow-pane edges', () => {
    // Normal room below-right
    expect(computeCursorTooltipPosition(100, 120, 180, 40, 800, 600)).toEqual({ x: 114, y: 136 });

    // Near right edge -> flips left of cursor
    expect(computeCursorTooltipPosition(720, 120, 180, 40, 800, 600)).toEqual({ x: 530, y: 136 });

    // Near bottom edge -> flips above cursor
    expect(computeCursorTooltipPosition(100, 570, 180, 40, 800, 600)).toEqual({ x: 114, y: 518 });

    // Ultra-narrow side pane where neither right nor left fits -> clamps safely within padding
    const narrow = computeCursorTooltipPosition(160, 100, 260, 40, 300, 500);
    expect(narrow.x).toBeGreaterThanOrEqual(8);
    expect(narrow.x + 260).toBeLessThanOrEqual(300 - 8);
  });

  it('immediately shows, tracks cursor, suppresses native title, and restores title on leave/dismiss', () => {
    act(() => {
      root.render(
        React.createElement(
          'div',
          null,
          React.createElement(
            'button',
            { type: 'button', id: 'btn-deai', title: '按预设模板去AI味并原位替换' },
            React.createElement('span', null, '去AI味')
          ),
          React.createElement(
            'button',
            { type: 'button', id: 'btn-skip', 'data-amark-tip-skip': 'true', title: 'should skip' },
            'Skip'
          ),
          React.createElement('div', { id: 'empty-area' }, 'plain'),
          React.createElement(CursorTooltipHost)
        )
      );
    });

    const tip = document.getElementById('vmark-cursor-tip') as HTMLDivElement;
    const btn = document.getElementById('btn-deai') as HTMLButtonElement;
    const labelSpan = btn.querySelector('span') as HTMLSpanElement;
    const skipBtn = document.getElementById('btn-skip') as HTMLButtonElement;
    const emptyArea = document.getElementById('empty-area') as HTMLDivElement;

    expect(tip).toBeTruthy();
    expect(tip.style.display).toBe('none');

    // Hover child <span> inside button -> instant display + native title stashed
    labelSpan.dispatchEvent(
      new MouseEvent('mouseover', { bubbles: true, clientX: 80, clientY: 90 })
    );
    expect(tip.style.display).toBe('block');
    expect(tip.textContent).toBe('按预设模板去AI味并原位替换');
    expect(tip.style.transform).toContain('translate3d(');
    expect(btn.hasAttribute('title')).toBe(false);
    expect(btn.dataset.amarkStashedTitle).toBe('按预设模板去AI味并原位替换');

    // Follow cursor immediately on mousemove
    const firstTransform = tip.style.transform;
    labelSpan.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, clientX: 140, clientY: 130 })
    );
    expect(tip.style.transform).not.toBe(firstTransform);

    // Dynamic title update from React while hovered refreshes text immediately
    btn.setAttribute('title', '已更新的提示文案');
    labelSpan.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, clientX: 145, clientY: 135 })
    );
    expect(tip.textContent).toBe('已更新的提示文案');
    expect(btn.hasAttribute('title')).toBe(false);

    // Moving to empty area hides bubble and restores native title
    emptyArea.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, clientX: 20, clientY: 20 })
    );
    expect(tip.style.display).toBe('none');
    expect(btn.getAttribute('title')).toBe('已更新的提示文案');
    expect(btn.dataset.amarkStashedTitle).toBeUndefined();

    // Dragging (buttons !== 0) never pops tooltip
    labelSpan.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, clientX: 85, clientY: 95, buttons: 1 })
    );
    expect(tip.style.display).toBe('none');

    // Elements with data-amark-tip-skip="true" are ignored
    skipBtn.dispatchEvent(
      new MouseEvent('mouseover', { bubbles: true, clientX: 90, clientY: 100 })
    );
    expect(tip.style.display).toBe('none');

    // Pointerdown dismisses active tooltip immediately
    labelSpan.dispatchEvent(
      new MouseEvent('mouseover', { bubbles: true, clientX: 80, clientY: 90 })
    );
    expect(tip.style.display).toBe('block');
    document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(tip.style.display).toBe('none');
    expect(btn.getAttribute('title')).toBe('已更新的提示文案');
  });
});
