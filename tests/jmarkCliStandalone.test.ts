/**
 * [INPUT]: 依赖 vitest、DocumentStore、WsBridgeServer、daemonLock.ts、plainTextCodec.ts 与 hook/index.ts
 * [OUTPUT]: 验证 jmark-cli 核心改造能力（.txt 纯文本无损往返、单图直看与秒刷、防抢笔头智能打开、独立窗口 HTTP/RPC 与多端全量感知 Hook）
 * [POS]: tests/ 下的 jmark-cli 端到端回归测试集
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  htmlToPlainTextBody,
  isPlainTextDocumentPath,
  isStandaloneImageDocumentPath,
  plainTextBodyToHtml,
} from '../src/shared/plainTextCodec.js';
import { DocumentStore } from '../src/server/documentStore.js';
import { WsBridgeServer } from '../src/server/wsBridge.js';
import { callDaemonApi } from '../src/server/daemonLock.js';
import { runHookFromPayload } from '../src/hook/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'jmark-test-'): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('jmark-cli core capabilities', () => {
  it('preserves 100% lossless pure plain text for web novel .txt chapters without Markdown escaping', () => {
    expect(isPlainTextDocumentPath('/novel/正文/第001章_风雪夜.txt')).toBe(true);
    expect(isPlainTextDocumentPath('/novel/大纲.md')).toBe(false);
    expect(isStandaloneImageDocumentPath('/novel/assets/cover.png')).toBe(true);

    const sampleChapter = [
      '　　第一章 寒江孤影',
      '　　“你就这点本事？”陆沉冷笑一声。',
      '',
      '　　【系统提示：触发暴击 * 999，获得 [破妄剑意]！】',
      '---',
      '# 这行在小说里只是井号旁白，绝不能变成标题',
      '- 这行也不是无序列表',
      '1. 第一重禁制   ',
      '    ASCII 四格缩进与路径 C:\\Users\\mac\\novel\\ch1.txt',
      '',
    ].join('\n');

    const html = plainTextBodyToHtml(sampleChapter);
    expect(html).not.toContain('<h1>');
    expect(html).not.toContain('<hr');
    expect(html).not.toContain('\\[');

    const restored = htmlToPlainTextBody(html);
    expect(restored).toBe(sampleChapter);
  });

  it('supports standalone image direct open, live overwrite reload, and smart non-intrusive background notice', async () => {
    const wsDir = makeTempDir('jmark-ws-');
    const dataDir = makeTempDir('jmark-data-');
    const store = new DocumentStore({
      dataDir,
      workspaceDir: wsDir,
      standaloneFocusMirror: true,
    });

    try {
      // 1x1 transparent PNG
      const pngBuf1 = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64'
      );
      const coverPath = path.join(wsDir, 'cover.png');
      fs.writeFileSync(coverPath, pngBuf1);

      const imgSnap = store.openFile(coverPath);
      expect(imgSnap.hasActiveDocument).toBe(true);
      expect(imgSnap.docKind).toBe('image');
      expect(imgSnap.content).toBe('');
      expect(imgSnap.imageMeta?.mimeType).toBe('image/png');
      expect(imgSnap.imageMeta?.byteSize).toBe(pngBuf1.byteLength);

      // Overwrite same image filename (simulating CLI image regeneration)
      const pngBuf2 = Buffer.concat([pngBuf1, Buffer.from([0x00, 0x00])]);
      const nextTime = new Date(Date.now() + 3000);
      fs.writeFileSync(coverPath, pngBuf2);
      fs.utimesSync(coverPath, nextTime, nextTime);

      const reloadedImg = store.openFile(coverPath);
      expect(reloadedImg.revision).toBe('rev-2');
      expect(reloadedImg.imageMeta?.byteSize).toBe(pngBuf2.byteLength);

      // Create & open novel .txt chapter (must NOT prepend `# Title` markdown header!)
      const chPath = path.join(wsDir, '第001章.txt');
      const txtSnap = store.openFile(chPath, { createIfMissing: true });
      expect(txtSnap.docKind).toBe('plaintext');
      expect(txtSnap.content).toBe('');

      // Simulate user actively typing in the novel chapter
      store.syncFromUi({
        docId: txtSnap.docId,
        content: '　　正在沉浸码字中……',
        expectedRevision: txtSnap.revision,
        isUserTyping: true,
      });

      // CLI finishes a research report .md -> smartNonIntrusive must NOT steal focus!
      const reportPath = path.join(wsDir, '竞品调研报告.md');
      fs.writeFileSync(reportPath, '# 调研报告\n\n核心结论。', 'utf8');
      const afterReport = store.openFileSmart(reportPath, { smartNonIntrusive: true });

      expect(afterReport.filePath).toBe(chPath);
      expect(afterReport.pendingBackgroundNotice?.filePath).toBe(reportPath);
      expect(afterReport.pendingBackgroundNotice?.title).toBe('竞品调研报告.md');
    } finally {
      store.closeWatchers();
    }
  });

  it('serves standalone /app HTML, handles /jmark-api/* RPC, and injects viewport + selection + review feedback into Antigravity & Claude Code Hooks', async () => {
    const wsDir = makeTempDir('jmark-e2e-ws-');
    const dataDir = makeTempDir('jmark-e2e-data-');
    const chapterPath = path.join(wsDir, '第008章.txt');
    fs.writeFileSync(
      chapterPath,
      Array.from({ length: 60 }, (_, i) => `　　第 ${i + 1} 段正文内容。`).join('\n'),
      'utf8'
    );

    const store = new DocumentStore({
      dataDir,
      workspaceDir: wsDir,
      standaloneFocusMirror: true,
    });
    const wsBridge = new WsBridgeServer(store, {
      dataDir,
      resolveHtml: () => '<!doctype html><html><head></head><body><div id="root"></div></body></html>',
    });

    try {
      const port = await wsBridge.start();
      const token = wsBridge.getToken();

      // 1. Verify standalone /app HTML boot injection
      const appRes = await fetch(`http://127.0.0.1:${port}/app?token=${token}`);
      expect(appRes.status).toBe(200);
      const appHtml = await appRes.text();
      expect(appHtml).toContain('window.__AMARK_BOOT__=');
      expect(appHtml).toContain('"standaloneWindow":true');

      // 2. Open chapter via daemon API (autoWindow: false for headless test)
      const opened = await callDaemonApi<{ ok: boolean; snapshot: { docId: string; revision: string } }>(
        { port, token },
        'open',
        { filePath: chapterPath, autoWindow: false }
      );
      expect(opened.ok).toBe(true);

      // 3. Simulate user scrolling to lines 30-45 & highlighting line 35 in standalone window
      store.syncFromUi({
        docId: opened.snapshot.docId,
        expectedRevision: opened.snapshot.revision,
        viewport: {
          fromLine: 30,
          toLine: 45,
          headingText: null,
          mode: 'wysiwyg',
          updatedAt: new Date().toISOString(),
        },
        selection: {
          text: '第 35 段正文内容。',
          isEmpty: false,
          fromLine: 35,
          toLine: 35,
          mode: 'wysiwyg',
        },
      });

      // 4. Propose an AI edit via daemon API, then user clicks REJECT in window
      const editResp = await callDaemonApi<{ ok: boolean; result: { ok: boolean; mode?: string } }>(
        { port, token },
        'edit',
        {
          action: 'replace_selection',
          content: '第 35 段过于花哨的改写。',
          delivery: 'propose',
          summary: '强化动作张力',
          autoWindow: false,
        }
      );
      expect(editResp.result.ok).toBe(true);
      expect(editResp.result.mode).toBe('proposed');

      store.resolveProposal(opened.snapshot.docId, 'reject');

      // 5. Antigravity CLI PreInvocation Hook in ANY unbound conversation immediately receives viewport + selection + reject feedback!
      const agyHookOut = runHookFromPayload(
        {
          conversationId: 'brand-new-cli-conv-1',
          invocationNum: 1,
          cwd: wsDir,
        },
        'pre-invocation',
        dataDir
      ) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };

      const agyInjected = agyHookOut.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
      expect(agyInjected).toContain('第008章.txt');
      expect(agyInjected).toContain('30-45');
      expect(agyInjected).toContain('第 35 段正文内容。');
      expect(agyInjected).toContain('已忽略打回');
      expect(agyInjected).toContain('强化动作张力');

      // 6. Claude Code UserPromptSubmit Hook also receives structured additionalContext!
      const claudeHookOut = runHookFromPayload(
        {
          hook_event_name: 'UserPromptSubmit',
          session_id: 'claude-session-99',
          cwd: wsDir,
        },
        '',
        dataDir
      ) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };

      expect(claudeHookOut.hookSpecificOutput?.hookEventName).toBe('UserPromptSubmit');
      expect(claudeHookOut.hookSpecificOutput?.additionalContext).toContain('第008章.txt');
      expect(claudeHookOut.hookSpecificOutput?.additionalContext).toContain('已忽略打回');

      // 7. Multi-window isolation + automatic focus switching + Project Bookshelf
      const book2Dir = makeTempDir('jmark-book2-');
      const outlinePath = path.join(book2Dir, '全书大纲.md');
      fs.writeFileSync(outlinePath, '# 全书大纲\n\n第一卷主线。', 'utf8');

      // Pin both projects to Bookshelf
      const shelfResp = await callDaemonApi<{
        ok: boolean;
        pinnedProjects: Array<{ name: string; path: string }>;
      }>({ port, token }, 'project', {
        action: 'add',
        workspaceDir: book2Dir,
        name: '第二本书大纲库',
      });
      expect(shelfResp.pinnedProjects[0]?.name).toBe('第二本书大纲库');

      // Open `全书大纲.md` in a brand-new independent window (`newWindow: true`)
      const win2 = await callDaemonApi<{
        ok: boolean;
        sessionId: string;
        snapshot: { filePath: string | null };
      }>({ port, token }, 'open', {
        filePath: outlinePath,
        workspaceDir: book2Dir,
        newWindow: true,
        autoWindow: false,
      });
      expect(win2.sessionId).toMatch(/^win_/);
      expect(win2.snapshot.filePath).toBe(outlinePath);

      // Primary window (`default`) STILL holds `第008章.txt` untouched!
      expect(store.getSnapshot('default').filePath).toBe(chapterPath);
      // Terminal read now automatically follows the newly focused Window 2 (`全书大纲.md`)!
      const activeRead = await callDaemonApi<{ ok: boolean; snapshot: { filePath: string | null } }>(
        { port, token },
        'read',
        {}
      );
      expect(activeRead.snapshot.filePath).toBe(outlinePath);

      // Clicking back into Window 1 (`default`) switches terminal focus right back to `第008章.txt`!
      store.focusWindowSession('default');
      const backToWin1 = await callDaemonApi<{ ok: boolean; snapshot: { filePath: string | null } }>(
        { port, token },
        'read',
        {}
      );
      expect(backToWin1.snapshot.filePath).toBe(chapterPath);
    } finally {
      await wsBridge.stop();
      store.closeWatchers();
    }
  });
});
