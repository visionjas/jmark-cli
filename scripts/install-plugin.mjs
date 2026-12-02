#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoDir = path.resolve(__dirname, '..');
const releasePluginDir = path.join(repoDir, 'release', 'jmark');
const agyPluginDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'jmark');
const localBinDir = path.join(os.homedir(), '.local', 'bin');
const dataDir = path.join(os.homedir(), '.jmark-cli');

if (!fs.existsSync(releasePluginDir)) {
  if (fs.existsSync(path.join(repoDir, 'package.json'))) {
    console.log('[jmark-cli] Building self-contained bundle...');
    execSync('pnpm install && pnpm run build && node scripts/pack-release.mjs', {
      cwd: repoDir,
      stdio: 'inherit',
    });
  } else {
    console.error('Error: release/jmark bundle not found.');
    process.exit(1);
  }
}

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.dirname(agyPluginDir), { recursive: true });
try {
  fs.rmSync(agyPluginDir, { recursive: true, force: true });
} catch {
  // ignore Windows EBUSY
}
fs.mkdirSync(agyPluginDir, { recursive: true });
fs.cpSync(releasePluginDir, agyPluginDir, { recursive: true, force: true });

// Ensure Antigravity plugin hooks & MCP share the same `~/.jmark-cli` data directory as `jmark` CLI!
const agyMcpPath = path.join(agyPluginDir, 'mcp_config.json');
fs.writeFileSync(
  agyMcpPath,
  JSON.stringify(
    {
      mcpServers: {
        jmark: {
          command: 'node',
          args: [
            '${PLUGIN_ROOT}/bin/server.mjs',
            '--shared-daemon',
            `--data-dir=${dataDir}`,
            '--ui-html=${PLUGIN_ROOT}/ui/app.html',
          ],
        },
      },
    },
    null,
    2
  ) + '\n',
  'utf8'
);

const agyHooksPath = path.join(agyPluginDir, 'hooks.json');
fs.writeFileSync(
  agyHooksPath,
  JSON.stringify(
    {
      'jmark-workspace-sync': {
        SessionStart: [
          {
            type: 'command',
            command: `JMARK_DATA_DIR="${dataDir}" PLUGIN_DATA="${dataDir}" node ./bin/hook.mjs session-start`,
            timeout: 5,
          },
        ],
        PreInvocation: [
          {
            type: 'command',
            command: `JMARK_DATA_DIR="${dataDir}" PLUGIN_DATA="${dataDir}" node ./bin/hook.mjs pre-invocation`,
            timeout: 5,
          },
        ],
      },
    },
    null,
    2
  ) + '\n',
  'utf8'
);

if (process.platform !== 'win32') {
  fs.mkdirSync(localBinDir, { recursive: true });
  const wrapperPath = path.join(localBinDir, 'jmark');
  const wrapperScript = `#!/usr/bin/env bash
export JMARK_DATA_DIR="\${JMARK_DATA_DIR:-${dataDir}}"
exec node "${path.join(agyPluginDir, 'bin', 'jmark.mjs')}" "$@"
`;
  fs.writeFileSync(wrapperPath, wrapperScript, { encoding: 'utf8', mode: 0o755 });
  console.log(`✅ Installed global CLI command: ${wrapperPath}`);
}

console.log(`✅ Installed JMark plugin & Hook to: ${agyPluginDir}`);
console.log(`✅ Shared JMark state directory:     ${dataDir}`);
console.log('\nQuick Start:');
console.log('  jmark                 # 启动独立无边框写作窗口');
console.log('  jmark open 第001章.txt # 打开网文纯文本、.md 报告或单张图片');
console.log('  jmark status          # 查看当前窗口视口行号、划词选区与审阅状态');
console.log('  jmark mcp --print     # 输出 Claude Code / Codex / OpenCode 等通用 MCP 配置');
