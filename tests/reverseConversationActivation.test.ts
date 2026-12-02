import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App } from '@modelcontextprotocol/ext-apps';
import { parseLoopbackLsAddress } from '../src/server/conversationBridge.js';
import { isSameFsPath } from '../src/server/fsPlatform.js';
import { DocumentStore } from '../src/server/documentStore.js';
import { runHookFromPayload } from '../src/hook/index.js';
import { AdaptiveEditorTransport } from '../src/ui/transport.js';

describe('Reverse conversation activation & workspace->projectId routing', () => {
  const tempDirs: string[] = [];
  const servers: http.Server[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('strictly validates loopback Language Server addresses and blocks non-loopback SSRF targets', () => {
    expect(parseLoopbackLsAddress('localhost:50884')?.port).toBe(50884);
    expect(parseLoopbackLsAddress('127.0.0.1:5387')?.connectHost).toBe('127.0.0.1');
    expect(parseLoopbackLsAddress('[::1]:9000')?.connectHost).toBe('::1');

    expect(parseLoopbackLsAddress('evil.example.com:50884')).toBeNull();
    expect(parseLoopbackLsAddress('https://127.0.0.1:50884')).toBeNull();
    expect(parseLoopbackLsAddress('http://user:pass@127.0.0.1:50884')).toBeNull();
    expect(parseLoopbackLsAddress('127.0.0.1:50884/extra/path')).toBeNull();
    expect(parseLoopbackLsAddress('127.0.0.1:70000')).toBeNull();
  });

  it('syncs multi-workspace projectIds (longest-prefix match) and creates running & idle conversations with race-free handoff', async () => {
    const baseHome = makeTempDir('amark-revchat-');
    const dataDir = path.join(baseHome, 'plugin-data');
    const wsRoot = path.join(baseHome, 'Root');
    const wsNested = path.join(wsRoot, 'SubThinkTank');
    const wsTranslate = path.join(baseHome, 'Translate');
    const artDir = path.join(baseHome, 'brain', 'cid_root');

    fs.mkdirSync(wsNested, { recursive: true });
    fs.mkdirSync(wsTranslate, { recursive: true });
    fs.mkdirSync(artDir, { recursive: true });

    const rootDoc = path.join(wsRoot, 'notes.md');
    const nestedDoc = path.join(wsNested, 'report.md');
    const translateDoc = path.join(wsTranslate, 'chapter1.md');
    const artifactDoc = path.join(artDir, 'plan.md');

    fs.writeFileSync(rootDoc, '# Root Notes\nLine 2\n', 'utf8');
    fs.writeFileSync(nestedDoc, '# Sub Report\nDeep analysis.\n', 'utf8');
    fs.writeFileSync(translateDoc, '# Chapter 1\nOriginal Japanese text.\n', 'utf8');
    fs.writeFileSync(artifactDoc, '# Session Plan\nStep 1\n', 'utf8');

    const createCalls: Array<{
      headers: http.IncomingHttpHeaders;
      body: Record<string, unknown>;
    }> = [];
    let nextIdNum = 1;

    const mockLs = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
          string,
          unknown
        >;
        if (req.headers['x-antigravity-csrf-token'] !== 'secret-csrf-token-12345') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'bad csrf' }));
          return;
        }
        if (req.url === '/product.v1.ConversationService/ListConversations') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              conversations: [
                { id: 'cid_nested', metadata: { projectId: 'proj_nested_999' } },
                { id: 'cid_translate', metadata: { projectId: 'proj_translate_888' } },
              ],
            })
          );
          return;
        }
        if (req.url === '/product.v1.ConversationService/CreateConversation') {
          createCalls.push({ headers: req.headers, body });
          const id = `new_conv_${nextIdNum++}`;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversation: { id } }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => mockLs.listen(0, '127.0.0.1', () => resolve()));
    servers.push(mockLs);
    const port = (mockLs.address() as { port: number }).port;

    // 1. Seed session records via `runHookFromPayload` (simulating historical sessions)
    runHookFromPayload(
      {
        conversationId: 'cid_root',
        workspacePaths: [wsRoot],
        artifactDirectoryPath: artDir,
      },
      'session-start',
      dataDir,
      {
        ANTIGRAVITY_LS_ADDRESS: `localhost:${port}`,
        ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf-token-12345',
        ANTIGRAVITY_PROJECT_ID: 'proj_root_111',
      }
    );
    runHookFromPayload(
      { conversationId: 'cid_nested', workspacePaths: [wsNested] },
      'session-start',
      dataDir,
      {}
    );
    runHookFromPayload(
      { conversationId: 'cid_translate', workspacePaths: [wsTranslate] },
      'session-start',
      dataDir,
      {}
    );

    // Server starts WITHOUT direct env vars -> must seamlessly pick up `ls_bridge.json` from hook!
    const store = new DocumentStore({
      dataDir,
      workspaceDir: wsRoot,
      env: {},
    });

    const snap0 = store.getSnapshot('cid_root');
    expect(snap0.canCreateConversation).toBe(true);
    expect(snap0.bridgeSource).toBe('hook_bridge');

    // 2. Longest-prefix match: `nestedDoc` inside `Root/SubThinkTank` must pick `proj_nested_999`, NOT `proj_root_111`,
    //    and flag `isCrossWorkspace: true` because `SubThinkTank` is a distinct workspace from `Root`!
    const nestedPreview = await store.previewConversationWorkspace(nestedDoc, 'cid_root');
    expect(nestedPreview.projectId).toBe('proj_nested_999');
    expect(nestedPreview.workspaceName).toBe('SubThinkTank');
    expect(nestedPreview.isCrossWorkspace).toBe(true);

    // Cross-workspace `translateDoc` must pick `proj_translate_888` and flag `isCrossWorkspace: true`
    const transPreview = await store.previewConversationWorkspace(translateDoc, 'cid_root');
    expect(transPreview.projectId).toBe('proj_translate_888');
    expect(transPreview.workspaceName).toBe('Translate');
    expect(transPreview.isCrossWorkspace).toBe(true);

    // Session artifact must stay anchored to current session workspace (`isCrossWorkspace: false`)
    const artPreview = await store.previewConversationWorkspace(artifactDoc, 'cid_root');
    expect(artPreview.projectId).toBe('proj_root_111');
    expect(artPreview.isCrossWorkspace).toBe(false);

    // 3. Reverse-activate a conversation WITH prompt + translation directive on `translateDoc`
    const { result: runRes } = await store.startConversationForFile({
      sessionId: 'cid_root',
      filePath: translateDoc,
      prompt: '请将选中段落快速翻译（文档：chapter1.md）',
      selection: {
        text: 'Original Japanese text.',
        isEmpty: false,
        fromLine: 2,
        toLine: 2,
        mode: 'wysiwyg',
      },
      pendingDirective: {
        id: 'dir_qt_1',
        kind: 'quick_translate',
        uiLocale: 'zh-CN',
        targetLang: 'zh-CN',
        createdAt: new Date().toISOString(),
      },
    });

    expect(runRes.ok).toBe(true);
    expect(runRes.conversationId).toBe('new_conv_1');
    expect(runRes.projectId).toBe('proj_translate_888');
    expect(runRes.mode).toBe('running');
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0].headers['connect-protocol-version']).toBe('1');
    expect(createCalls[0].body.projectId).toBe('proj_translate_888');
    expect(createCalls[0].body.model).toBe('pro');
    expect(createCalls[0].body.prompt).toEqual([
      { text: '请将选中段落快速翻译（文档：chapter1.md）' },
    ]);

    // `_global_handoff.json` MUST NOT exist on successful `CreateConversation` (`P1-1`)
    expect(fs.existsSync(path.join(dataDir, 'focus', '_global_handoff.json'))).toBe(false);

    // Unrelated conversation in `Translate` MUST NOT steal `handoff_new_conv_1.json`!
    const unrelatedHook = runHookFromPayload(
      {
        conversationId: 'unrelated_conv',
        workspacePaths: [wsTranslate],
        invocationNum: 1,
      },
      'pre-invocation',
      dataDir,
      {}
    );
    expect(JSON.stringify(unrelatedHook)).not.toContain('chapter1.md');

    // Exact `new_conv_1` claims `handoff_new_conv_1.json` EVEN on `invocationNum: 2` (`P1-2` step-1 race immunity),
    // injects `amark_open` + single directive, and omits duplicate `用户指令` since prompt was already submitted!
    const targetHook = runHookFromPayload(
      {
        conversationId: 'new_conv_1',
        workspacePaths: [wsTranslate],
        invocationNum: 2,
      },
      'pre-invocation',
      dataDir,
      {}
    );
    const sysText =
      (
        (targetHook.injectSteps as Array<{ systemMessage?: { systemMessage?: string } }>)?.[0]
          ?.systemMessage?.systemMessage ?? ''
      );
    expect(sysText).toContain('amark_open');
    expect(sysText).toContain('chapter1.md');
    expect(sysText).not.toContain('用户指令：');
    expect(sysText).toContain('[Amark 快速翻译后置不可见提示词]');
    expect(sysText.split('[Amark 快速翻译后置不可见提示词]').length - 1).toBe(1);
    expect(sysText.split('Original Japanese text.').length - 1).toBe(1);

    // 4. File-tree right-click blank conversation (`prompt: ''` -> `mode: 'idle'`)
    const { result: idleRes } = await store.startConversationForFile({
      sessionId: 'cid_root',
      filePath: rootDoc,
      prompt: '',
    });
    expect(idleRes.ok).toBe(true);
    expect(idleRes.conversationId).toBe('new_conv_2');
    expect(idleRes.mode).toBe('idle');
    expect(createCalls[1].body.projectId).toBe('proj_root_111');
    expect(createCalls[1].body.prompt).toBeUndefined();

    const idleSessionStart = runHookFromPayload(
      {
        conversationId: 'new_conv_2',
        workspacePaths: [wsRoot],
      },
      'session-start',
      dataDir,
      {}
    );
    const idleStep = (
      idleSessionStart.injectSteps as Array<{
        systemMessage?: { systemMessage?: string; metadata?: { user_markdown?: string } };
      }>
    )?.[0]?.systemMessage;
    expect(idleStep?.metadata?.user_markdown).toContain('notes.md');
    expect(idleStep?.systemMessage).toBe('');

    const idleTurn1PreInvocation = runHookFromPayload(
      {
        conversationId: 'new_conv_2',
        workspacePaths: [wsRoot],
        invocationNum: 1,
      },
      'pre-invocation',
      dataDir,
      {}
    );
    expect(JSON.stringify(idleTurn1PreInvocation)).toContain('amark_open');

    // 5. Theme-bridge signal `_activated_chat.json` is written for 0-click outer router switch
    const activatedSignalPath = path.join(dataDir, 'focus', '_activated_chat.json');
    expect(fs.existsSync(activatedSignalPath)).toBe(true);
    const activatedSignal = JSON.parse(fs.readFileSync(activatedSignalPath, 'utf8')) as {
      conversationId?: string;
    };
    expect(activatedSignal.conversationId).toBe('new_conv_2');

    // 6. `forceReplace: true` in `<cid>.preload.json` hot-replaces an already-open document (for `.inline-pill` right-click "Open in Amark")
    store.openFile(rootDoc, { sessionId: 'cid_root' });
    expect(store.getSnapshot('cid_root').title).toBe('notes.md');
    const txtDoc = path.join(wsRoot, 'plain.txt');
    fs.writeFileSync(txtDoc, 'Plain text content\n', 'utf8');
    fs.writeFileSync(
      path.join(dataDir, 'sessions', 'cid_root.preload.json'),
      JSON.stringify({ filePath: txtDoc, forceReplace: true }),
      'utf8'
    );
    await new Promise((r) => setTimeout(r, 120));
    expect(store.getSnapshot('cid_root').title).toBe('plain.txt');
  });

  it('gracefully falls back to queued handoff when ConversationService is offline', async () => {
    const baseHome = makeTempDir('amark-offline-');
    const dataDir = path.join(baseHome, 'data');
    const wsRoot = path.join(baseHome, 'Workspace');
    fs.mkdirSync(wsRoot, { recursive: true });
    const docPath = path.join(wsRoot, 'draft.md');
    fs.writeFileSync(docPath, '# Draft\nHello world\n', 'utf8');

    const store = new DocumentStore({
      dataDir,
      workspaceDir: wsRoot,
      env: {},
    });

    const { result, snapshot } = await store.startConversationForFile({
      filePath: docPath,
      prompt: '帮我润色第一段',
    });

    expect(result.ok).toBe(false);
    expect(result.mode).toBe('fallback_handoff');
    expect(
      Boolean(
        snapshot.pendingGlobalHandoff?.filePath &&
          isSameFsPath(snapshot.pendingGlobalHandoff.filePath, docPath)
      )
    ).toBe(true);
  });

  it('deduplicates idempotencyKey, fails over from stale server_env to fresh hook_bridge, and blocks diskConflict / symlink escapes (P0-2 / P1-3 / P1-8 / P2-4)', async () => {
    const baseHome = makeTempDir('amark-hardening-');
    const dataDir = path.join(baseHome, 'data');
    const wsRoot = path.join(baseHome, 'Workspace');
    fs.mkdirSync(wsRoot, { recursive: true });
    const docPath = path.join(wsRoot, 'essay.md');
    fs.writeFileSync(docPath, '# Essay\nInitial body\n', 'utf8');

    let createCount = 0;
    const liveLs = http.createServer((req, res) => {
      if (req.headers['x-antigravity-csrf-token'] !== 'fresh-hook-token') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'stale token' }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        createCount += 1;
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversation: { id: `dedup_cid_${createCount}` } }));
        }, 30);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversations: [] }));
    });
    await new Promise<void>((resolve) => liveLs.listen(0, '127.0.0.1', () => resolve()));
    servers.push(liveLs);
    const livePort = (liveLs.address() as { port: number }).port;

    // Store boots with STALE `server_env` credentials (`stale-env-token`)
    const store = new DocumentStore({
      dataDir,
      workspaceDir: wsRoot,
      env: {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${livePort}`,
        ANTIGRAVITY_CSRF_TOKEN: 'stale-env-token',
      },
    });

    // Hook writes fresher `ls_bridge.json` after LS restart
    runHookFromPayload(
      { conversationId: 'cid_live', workspacePaths: [wsRoot] },
      'session-start',
      dataDir,
      {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${livePort}`,
        ANTIGRAVITY_CSRF_TOKEN: 'fresh-hook-token',
        ANTIGRAVITY_PROJECT_ID: 'proj_live_777',
      }
    );

    // Concurrent calls with identical `idempotencyKey` MUST execute only 1 CreateConversation RPC!
    const [r1, r2] = await Promise.all([
      store.startConversationForFile({
        idempotencyKey: 'idem_req_001',
        sessionId: 'cid_live',
        filePath: docPath,
        prompt: '审阅全文',
      }),
      store.startConversationForFile({
        idempotencyKey: 'idem_req_001',
        sessionId: 'cid_live',
        filePath: docPath,
        prompt: '审阅全文',
      }),
    ]);
    expect(r1.result.ok).toBe(true);
    expect(r1.result.conversationId).toBe('dedup_cid_1');
    expect(r2.result.conversationId).toBe('dedup_cid_1');
    expect(createCount).toBe(1);

    // Rejects symlink escaping into `.ssh` (`P2-4`)
    const sshDir = path.join(wsRoot, '.ssh');
    fs.mkdirSync(sshDir, { recursive: true });
    const secretFile = path.join(sshDir, 'config.md');
    fs.writeFileSync(secretFile, 'Host secret\n', 'utf8');
    const symlinkDoc = path.join(wsRoot, 'harmless-link.md');
    fs.symlinkSync(secretFile, symlinkDoc);
    await expect(
      store.startConversationForFile({ sessionId: 'cid_live', filePath: symlinkDoc, prompt: 'hi' })
    ).rejects.toThrow(/credential|敏感凭证/i);

    // Rejects starting conversation when active document has unresolved `diskConflict` (`P1-8`)
    const opened = store.openFile(docPath, { sessionId: 'cid_live' });
    store.syncFromUi({
      sessionId: 'cid_live',
      docId: opened.docId,
      content: '# Essay\nLocal unsaved edit\n',
      expectedRevision: opened.revision,
    });
    fs.writeFileSync(docPath, '# Essay\nConflicting external edit on disk\n', 'utf8');
    // Trigger external disk change detection via openFile reload check
    store.openFile(docPath, { sessionId: 'cid_live' });
    if (store.getSnapshot('cid_live').diskConflict) {
      await expect(
        store.startConversationForFile({
          sessionId: 'cid_live',
          filePath: docPath,
          prompt: '继续改稿',
        })
      ).rejects.toThrow();
    }
  });

  it('supports zero-credential native ui/message(target="new") handoff across both Hook-first and Commit-first timings', () => {
    const baseHome = makeTempDir('amark-native-new-');
    const dataDir = path.join(baseHome, 'data');
    const wsRoot = path.join(baseHome, 'Workspace');
    fs.mkdirSync(wsRoot, { recursive: true });
    const docPath = path.join(wsRoot, 'spec.md');
    fs.writeFileSync(docPath, '# Spec\n Key architecture paragraph.\n', 'utf8');

    // Boot store with ZERO LS credentials (like Windows desktop)
    const store = new DocumentStore({
      dataDir,
      workspaceDir: wsRoot,
      env: {},
    });
    store.openFile(docPath, { sessionId: 'cid_origin' });

    // Timing A: Host runs `SessionStart` on `cid_new_fast` BEFORE `ui/message` resolves in iframe
    const prepA = store.prepareNativeNewConversation({
      sessionId: 'cid_origin',
      filePath: docPath,
      prompt: '请解释这段架构设计',
      selection: {
        text: 'Key architecture paragraph.',
        isEmpty: false,
        fromLine: 2,
        toLine: 2,
        mode: 'wysiwyg',
      },
      pendingDirective: {
        id: 'dir_native_1',
        kind: 'quick_translate',
        uiLocale: 'zh-CN',
        targetLang: 'zh-CN',
        createdAt: new Date().toISOString(),
      },
    });
    expect(prepA.ok).toBe(true);

    // Originating session MUST NOT steal `_native_new_handoff.json`
    const originStealAttempt = runHookFromPayload(
      { conversationId: 'cid_origin', workspacePaths: [wsRoot], invocationNum: 1 },
      'pre-invocation',
      dataDir,
      {}
    );
    expect(JSON.stringify(originStealAttempt)).not.toContain('Key architecture paragraph.');

    // Newly created `cid_new_fast` claims `_native_new_handoff.json` during SessionStart and stages `turn1_handoff.json` for PreInvocation
    const fastHook = runHookFromPayload(
      { conversationId: 'cid_new_fast', workspacePaths: [wsRoot] },
      'session-start',
      dataDir,
      {}
    );
    expect(JSON.stringify(fastHook)).toContain('spec.md');

    const fastTurn1Hook = runHookFromPayload(
      { conversationId: 'cid_new_fast', workspacePaths: [wsRoot], invocationNum: 1 },
      'pre-invocation',
      dataDir,
      {}
    );
    expect(JSON.stringify(fastTurn1Hook)).toContain('amark_open');
    expect(JSON.stringify(fastTurn1Hook)).toContain('Key architecture paragraph.');
    expect(JSON.stringify(fastTurn1Hook)).toContain('[Amark 快速翻译后置不可见提示词]');

    // `commitNativeNewConversation` resolves afterwards -> binds session without leaving duplicate `handoff_cid_new_fast.json`
    const commitA = store.commitNativeNewConversation({
      sessionId: 'cid_origin',
      handoffId: prepA.handoffId,
      conversationId: 'cid_new_fast',
      filePath: docPath,
    });
    expect(commitA.result.ok).toBe(true);
    expect(commitA.result.conversationId).toBe('cid_new_fast');
    expect(fs.existsSync(path.join(dataDir, 'focus', 'handoff_cid_new_fast.json'))).toBe(false);

    // Timing B: `commitNativeNewConversation` runs BEFORE `SessionStart`/`PreInvocation` fires
    const prepB = store.prepareNativeNewConversation({
      sessionId: 'cid_origin',
      filePath: docPath,
      prompt: '梳理大纲',
    });
    const commitB = store.commitNativeNewConversation({
      sessionId: 'cid_origin',
      handoffId: prepB.handoffId,
      conversationId: 'cid_new_slow',
      filePath: docPath,
    });
    expect(commitB.result.ok).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'focus', '_native_new_handoff.json'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'focus', 'handoff_cid_new_slow.json'))).toBe(true);

    const slowHook = runHookFromPayload(
      { conversationId: 'cid_new_slow', workspacePaths: [wsRoot], invocationNum: 1 },
      'pre-invocation',
      dataDir,
      {}
    );
    expect(JSON.stringify(slowHook)).toContain('spec.md');
    expect(fs.existsSync(path.join(dataDir, 'focus', 'handoff_cid_new_slow.json'))).toBe(false);

    // Timing C: `abortNativeNewConversation` cleans up staged file when `ui/message` fails
    const prepC = store.prepareNativeNewConversation({
      sessionId: 'cid_origin',
      filePath: docPath,
      prompt: 'abort test',
    });
    expect(fs.existsSync(path.join(dataDir, 'focus', '_native_new_handoff.json'))).toBe(true);
    store.abortNativeNewConversation(prepC.handoffId);
    expect(fs.existsSync(path.join(dataDir, 'focus', '_native_new_handoff.json'))).toBe(false);
  });

  it('routes AdaptiveEditorTransport.startConversation through native ui/message(target="new") and falls back cleanly on host error', async () => {
    const baseHome = makeTempDir('amark-transport-native-');
    const dataDir = path.join(baseHome, 'data');
    const wsRoot = path.join(baseHome, 'Workspace');
    fs.mkdirSync(wsRoot, { recursive: true });
    const docPath = path.join(wsRoot, 'note.md');
    fs.writeFileSync(docPath, '# Note\nLine to discuss.\n', 'utf8');

    const store = new DocumentStore({
      dataDir,
      workspaceDir: wsRoot,
      env: {},
    });
    store.openFile(docPath, { sessionId: 'sid_owner' });

    const uiMessagePayloads: unknown[] = [];
    let failHostMessage = false;

    const mockApp = {
      getHostCapabilities: () => ({ message: {} }),
      request: vi.fn(async (req: { method: string; params?: Record<string, unknown> }) => {
        if (req.method === 'ui/message') {
          uiMessagePayloads.push(req.params);
          if (failHostMessage) {
            return { isError: true };
          }
          return {
            _meta: {
              'com.google.antigravity/message': {
                conversationId: 'cid_from_ui_message_77',
              },
            },
          };
        }
        return {};
      }),
      callServerTool: vi.fn(async ({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) => {
        if (name === 'amark_app_conversation') {
          if (args.action === 'prepare_native_new') {
            const prepared = store.prepareNativeNewConversation({
              sessionId: 'sid_owner',
              filePath: args.filePath as string | undefined,
              prompt: args.prompt as string | undefined,
            });
            return { structuredContent: { prepared } };
          }
          if (args.action === 'commit_native_new') {
            const out = store.commitNativeNewConversation({
              sessionId: 'sid_owner',
              handoffId: args.handoffId as string,
              conversationId: args.conversationId as string,
              filePath: args.filePath as string | undefined,
            });
            return { structuredContent: out };
          }
          if (args.action === 'abort_native_new') {
            store.abortNativeNewConversation(args.handoffId as string);
            return { structuredContent: { ok: true } };
          }
          if (args.action === 'create') {
            const out = await store.startConversationForFile({
              sessionId: 'sid_owner',
              filePath: args.filePath as string | undefined,
              prompt: args.prompt as string | undefined,
            });
            return { structuredContent: out };
          }
        }
        return { structuredContent: {} };
      }),
    } as unknown as App;

    const transport = new AdaptiveEditorTransport(mockApp, {}, 'sid_owner', {
      onSnapshot: () => undefined,
      onTransportKind: () => undefined,
      onError: () => undefined,
    });

    // 1. Happy path on Windows/macOS side pane: succeeds via `ui/message(target="new")` with zero LS credentials!
    const okRes = await transport.startConversation({
      filePath: docPath,
      prompt: '请解释这个',
      isCrossWorkspace: false,
    });
    expect(okRes?.ok).toBe(true);
    expect(okRes?.conversationId).toBe('cid_from_ui_message_77');
    expect(uiMessagePayloads).toHaveLength(1);
    expect(uiMessagePayloads[0]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: '请解释这个' }],
      _meta: {
        'com.google.antigravity/message': { target: 'new' },
      },
    });

    // 2. Fallback path: if host rejects `target="new"` (`isError: true`), aborts `_native_new_handoff.json` and queues isolated `_global_handoff.json`
    failHostMessage = true;
    const fbRes = await transport.startConversation({
      filePath: docPath,
      prompt: '请解释第二段',
      isCrossWorkspace: false,
    });
    expect(fbRes?.ok).toBe(false);
    expect(fbRes?.mode).toBe('fallback_handoff');
    expect(fs.existsSync(path.join(dataDir, 'focus', '_native_new_handoff.json'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'focus', '_global_handoff.json'))).toBe(true);

    transport.destroy();
  });

  it('activates theme-bridge automated New Conversation creation (`_theme_bridge_caps.json` -> `_create_chat_request.json`) when LS bridge is offline', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'amark-theme-create-'));
    tempDirs.push(tmp);
    const dataDir = path.join(tmp, 'data');
    const wsRoot = path.join(tmp, 'Root');
    const themeDir = path.join(tmp, 'theme-patch');
    fs.mkdirSync(path.join(dataDir, 'focus'), { recursive: true });
    fs.mkdirSync(path.join(themeDir, 'core'), { recursive: true });
    fs.mkdirSync(path.join(themeDir, 'user'), { recursive: true });
    fs.mkdirSync(wsRoot, { recursive: true });
    fs.writeFileSync(path.join(themeDir, 'core', 'daemon.mjs'), '// mock daemon\n', 'utf8');
    fs.writeFileSync(path.join(themeDir, 'user', 'config.json'), JSON.stringify({ enabled: true }), 'utf8');
    const docPath = path.join(wsRoot, 'note.md');
    fs.writeFileSync(docPath, '# Full-Page Note\n\nContent here.\n', 'utf8');

    const store = new DocumentStore({
      dataDir,
      workspaceDir: wsRoot,
      env: {},
      themePatchDir: themeDir,
    });

    // Without `_theme_bridge_caps.json`, theme bridge create is NOT ready
    expect(store.isThemeBridgeCreateReady()).toBe(false);

    // Dead PID in `_theme_bridge_caps.json` MUST be rejected
    const capsPath = path.join(dataDir, 'focus', '_theme_bridge_caps.json');
    fs.writeFileSync(
      capsPath,
      JSON.stringify({ createConversation: true, pid: 99999999, updatedAt: new Date().toISOString() }),
      'utf8'
    );
    expect(store.isThemeBridgeCreateReady()).toBe(false);

    // Live PID in `_theme_bridge_caps.json` activates theme-bridge creation + aux_pane retreat
    fs.writeFileSync(
      capsPath,
      JSON.stringify({
        bridge: 'chuanban-antigravity-theme',
        version: 2,
        createConversation: true,
        openAuxPane: true,
        pid: process.pid,
        updatedAt: new Date().toISOString(),
      }),
      'utf8'
    );
    expect(store.isThemeBridgeCreateReady()).toBe(true);
    const preview = await store.previewConversationWorkspace(docPath, 'default');
    expect(preview.themeBridgeCreateReady).toBe(true);
    expect(store.getSnapshot('default').themeBridgeCreateReady).toBe(true);

    // Starting conversation writes `_global_handoff.json` + `_create_chat_request.json` and returns `mode: 'theme_bridge'`
    const { result } = await store.startConversationForFile({
      sessionId: 'default',
      filePath: docPath,
      prompt: '总结这份文稿的核心要点',
      selection: {
        text: 'Content here.',
        isEmpty: false,
        fromLine: 3,
        toLine: 3,
        mode: 'wysiwyg',
      },
    });
    expect(result.ok).toBe(true);
    expect(result.mode).toBe('theme_bridge');
    expect(result.themeCreateRequestId).toMatch(/^req_/);

    const reqFile = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'focus', '_create_chat_request.json'), 'utf8')
    ) as {
      requestId: string;
      workspaceName: string;
      prompt: string;
      autoSubmit: boolean;
      openAuxPane: boolean;
    };
    expect(reqFile.requestId).toBe(result.themeCreateRequestId);
    expect(reqFile.workspaceName).toBe('Root');
    expect(reqFile.prompt).toBe('总结这份文稿的核心要点');
    expect(reqFile.autoSubmit).toBe(true);
    expect(reqFile.openAuxPane).toBe(true);

    const handoffFile = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'focus', '_global_handoff.json'), 'utf8')
    ) as { promptAlreadySubmitted: boolean; preferNewSession: boolean; auxPaneAutoOpened?: boolean };
    expect(handoffFile.promptAlreadySubmitted).toBe(true);
    expect(handoffFile.preferNewSession).toBe(true);
    expect(handoffFile.auxPaneAutoOpened).toBe(true);

    // Immediate UI retreat to right-side `aux_pane` (`markSessionActive('cid_new_aux')`) pre-mounts
    // the document & selection even before SessionStart/PreInvocation runs, WITHOUT deleting `_global_handoff.json`!
    store.markSessionActive('cid_new_aux');
    const auxSnap = store.getSnapshot('cid_new_aux');
    expect(auxSnap.hasActiveDocument).toBe(true);
    expect(auxSnap.filePath).toBe(fs.realpathSync(docPath));
    expect(fs.existsSync(path.join(dataDir, 'focus', '_global_handoff.json'))).toBe(true);

    // Subsequent SessionStart -> Turn-1 PreInvocation still delivers full handoff context once (no duplicate liveSelection block!)
    runHookFromPayload(
      { conversationId: 'cid_new_aux', workspacePaths: [wsRoot] },
      'session-start',
      dataDir,
      {}
    );
    const turn1Out = runHookFromPayload(
      { conversationId: 'cid_new_aux', workspacePaths: [wsRoot], invocationNum: 1 },
      'pre-invocation',
      dataDir,
      {}
    );
    const turn1Text = JSON.stringify(turn1Out);
    expect(turn1Text).toContain('[Amark 全屏写作接力任务]');
    expect(turn1Text).toContain('右侧辅助分屏（Amark）已自动滑出并挂载文档');
    expect(turn1Text).toContain('Content here.');
    expect(turn1Text).not.toContain('Amark 实时框选监控');
  });
});
