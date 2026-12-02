#!/usr/bin/env node
/**
 * [INPUT]: 依赖 node:child_process，自动检查并拉取上游 Amark (Anarcadia/Amark-antigravity-editor) 最新提交
 * [OUTPUT]: 输出未合并的上游提交列表与文件影响范围；传入 --merge 时自动创建同步分支执行 merge 预览
 * [POS]: scripts/ 的上游更新同步助手，通过 `pnpm run sync:upstream` 调用
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { execFileSync } from 'node:child_process';

const UPSTREAM_URL = 'https://github.com/Anarcadia/Amark-antigravity-editor.git';
const args = process.argv.slice(2);
const wantMerge = args.includes('--merge');

function git(gitArgs, opts = {}) {
  return execFileSync('git', gitArgs, {
    encoding: 'utf8',
    stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
}

try {
  git(['remote', 'get-url', 'upstream']);
} catch {
  console.log(`[sync:upstream] Adding upstream remote -> ${UPSTREAM_URL}`);
  git(['remote', 'add', 'upstream', UPSTREAM_URL]);
}

console.log('[sync:upstream] Fetching upstream Amark commits & tags...');
git(['fetch', 'upstream', '--tags'], { inherit: true });

const pending = git(['log', 'HEAD..upstream/main', '--oneline']).trim();
if (!pending) {
  console.log('✅ 当前 jmark-cli 已包含上游 Amark (upstream/main) 的全部最新提交！');
  process.exit(0);
}

const lines = pending.split('\n').filter(Boolean);
console.log(`\n📦 发现 ${lines.length} 条上游 Amark 新提交：\n`);
for (const line of lines) {
  console.log(`  ${line}`);
}

const stat = git(['diff', '--stat', 'HEAD...upstream/main']).trim();
if (stat) {
  console.log('\n📄 上游改动范围预览：\n');
  console.log(stat);
}

if (!wantMerge) {
  console.log('\n下一步建议：');
  console.log('  1. 整包合并预览：pnpm run sync:upstream -- --merge');
  console.log('  2. 精准摘取单条：git cherry-pick <commit-hash>');
  process.exit(0);
}

const dirty = git(['status', '--porcelain']).trim();
if (dirty) {
  console.error('❌ 工作区存在未提交改动，请先 commit 或 stash 后再执行 --merge。');
  process.exit(1);
}

const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
const branch = `sync/amark-${stamp}`;
console.log(`\n[sync:upstream] Creating sync branch ${branch} and merging upstream/main...`);
git(['checkout', '-b', branch], { inherit: true });
try {
  git(['merge', 'upstream/main', '--no-commit', '--no-ff'], { inherit: true });
  console.log('\n✅ 无冲突自动合并完成！请检查变更并运行 `pnpm test` 验证后提交。');
} catch {
  console.log('\n⚠️  检测到少量接缝冲突，请解决后运行 `pnpm test` 验证并提交。');
}
