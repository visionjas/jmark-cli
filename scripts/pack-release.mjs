import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version;
const updateRepo = typeof pkg.updateRepo === 'string' ? pkg.updateRepo.trim() : '';

const releaseRoot = path.join(rootDir, 'release');
const jmarkDir = path.join(releaseRoot, 'jmark');
const amarkCompatDir = path.join(releaseRoot, 'amark');

fs.rmSync(releaseRoot, { recursive: true, force: true });

function populatePluginDir(pluginDir) {
  fs.mkdirSync(path.join(pluginDir, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(pluginDir, 'ui'), { recursive: true });
  fs.mkdirSync(path.join(pluginDir, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(pluginDir, 'rules'), { recursive: true });
  fs.mkdirSync(path.join(pluginDir, 'skills'), { recursive: true });

  fs.copyFileSync(path.join(rootDir, 'dist/server/index.mjs'), path.join(pluginDir, 'bin/server.mjs'));
  fs.copyFileSync(path.join(rootDir, 'dist/hook/index.mjs'), path.join(pluginDir, 'bin/hook.mjs'));
  fs.copyFileSync(path.join(rootDir, 'dist/chunk/index.mjs'), path.join(pluginDir, 'bin/chunk.mjs'));
  fs.copyFileSync(path.join(rootDir, 'dist/cli/index.mjs'), path.join(pluginDir, 'bin/jmark.mjs'));
  fs.chmodSync(path.join(pluginDir, 'bin/jmark.mjs'), 0o755);

  fs.cpSync(path.join(rootDir, 'skills/amark-translate'), path.join(pluginDir, 'skills/amark-translate'), {
    recursive: true,
  });
  fs.copyFileSync(path.join(rootDir, 'dist/ui/app.html'), path.join(pluginDir, 'ui/app.html'));
  fs.copyFileSync(
    path.join(rootDir, 'dist/ui/mermaid.bundle.js'),
    path.join(pluginDir, 'ui/mermaid.bundle.js')
  );
  fs.copyFileSync(path.join(rootDir, 'assets/logo.svg'), path.join(pluginDir, 'assets/logo.svg'));
  fs.copyFileSync(path.join(rootDir, 'LICENSE'), path.join(pluginDir, 'LICENSE'));
  fs.copyFileSync(path.join(rootDir, 'THIRD_PARTY_NOTICES.md'), path.join(pluginDir, 'THIRD_PARTY_NOTICES.md'));
  fs.copyFileSync(path.join(rootDir, 'CONTRIBUTING.md'), path.join(pluginDir, 'CONTRIBUTING.md'));
  fs.copyFileSync(path.join(rootDir, 'README.md'), path.join(pluginDir, 'README.md'));

  const hooksJson = {
    'amark-workspace-sync': {
      SessionStart: [
        {
          type: 'command',
          command: 'node ./bin/hook.mjs session-start',
          timeout: 5,
        },
      ],
      PreInvocation: [
        {
          type: 'command',
          command: 'node ./bin/hook.mjs pre-invocation',
          timeout: 5,
        },
      ],
    },
  };
  fs.writeFileSync(path.join(pluginDir, 'hooks.json'), JSON.stringify(hooksJson, null, 2) + '\n', 'utf8');

  const pluginRule = `# JMark CLI — Terminal's Second Screen

- Treat JMark as the terminal's **second screen**: whenever you generate or update a Markdown report, long-form draft, or image (\`.png/.jpg/.webp/.svg\`), proactively call \`jmark_open\` (or \`jmark open <path>\`) to pop open and render it live instead of only printing raw file paths.
- Use \`jmark_open\` / \`jmark_read\` / \`jmark_edit\` (or \`jmark\` CLI) to collaborate with the user's standalone JMark window.
- When calling \`jmark_open\` from a workspace, pass \`workspaceDir\` so JMark syncs to the active project root.
- For \`.txt\` plain-text chapters/drafts, JMark preserves 100% pure plain text without Markdown escaping.
`;
  fs.writeFileSync(path.join(pluginDir, 'rules/AGENTS.md'), pluginRule, 'utf8');

  const pluginJson = {
    name: 'jmark',
    displayName: 'JMark CLI',
    version,
    updateRepo,
    description:
      'Universal CLI-first standalone collaborative writing & multimodal review window (.txt novel mode, .md reports, live image refresh, viewport/selection Hooks & inline AI diff review).',
    logo: 'assets/logo.svg',
  };
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify(pluginJson, null, 2) + '\n', 'utf8');

  const mcpConfig = {
    mcpServers: {
      amark: {
        command: 'node',
        args: [
          '${PLUGIN_ROOT}/bin/server.mjs',
          '--shared-daemon',
          '--ui-html=${PLUGIN_ROOT}/ui/app.html',
        ],
      },
    },
  };
  fs.writeFileSync(path.join(pluginDir, 'mcp_config.json'), JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8');
}

populatePluginDir(jmarkDir);
fs.cpSync(jmarkDir, amarkCompatDir, { recursive: true });

const archiveBase = `jmark-cli-v${version}`;
const tarName = `${archiveBase}.tar.gz`;
const zipName = `${archiveBase}.zip`;
const tarPath = path.join(releaseRoot, tarName);
const zipPath = path.join(releaseRoot, zipName);

const cleanArchiveEnv = { ...process.env, COPYFILE_DISABLE: '1' };
execFileSync('tar', ['-czf', tarPath, '-C', releaseRoot, 'jmark'], { env: cleanArchiveEnv });

function createZipCrossPlatform() {
  if (process.platform !== 'win32') {
    try {
      execFileSync('zip', ['-qrX', zipPath, 'jmark'], { cwd: releaseRoot, env: cleanArchiveEnv });
      return;
    } catch {
      // Fall through to bsdtar
    }
  }
  execFileSync('tar', ['-a', '-cf', zipPath, '-C', releaseRoot, 'jmark'], { env: cleanArchiveEnv });
}
createZipCrossPlatform();

function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const tarSha = sha256File(tarPath);
const zipSha = sha256File(zipPath);
const tarBytes = fs.statSync(tarPath).size;
const zipBytes = fs.statSync(zipPath).size;

const ghRepoUrl = updateRepo
  ? `https://github.com/${updateRepo}`
  : 'https://github.com/your-org/jmark-cli';

const latestManifest = {
  schemaVersion: 1,
  name: 'jmark',
  version,
  releasedAt: new Date().toISOString(),
  changelog: [
    '合并上游 Amark v0.4.2-beta.1（零延迟跟随光标气泡、折叠紧凑设置栏、Kepano OFM 排版预设）',
    '新增全终端零路径共享 MCP 入口（`jmark mcp` / `jmark mcp --print`）与上游一键同步脚本（`pnpm run sync:upstream`）',
    'Obsidian 风格无缝多标签、左右/上下拖拽分屏与首页「工作区」快捷切换',
    '网文 .txt 纯文本 100% 零转义无损直通模式与单图秒级去缓存热刷新',
    '实时视口滚动行号、划词选区与审阅决断双向 Hook 注入',
  ],
  updateBundle: {
    filename: tarName,
    bytes: tarBytes,
    sha256: tarSha,
    mirrors: [{ id: 'github-release', url: `${ghRepoUrl}/releases/download/v${version}/${tarName}` }],
  },
  fullBundle: {
    filename: zipName,
    bytes: zipBytes,
    sha256: zipSha,
    mirrors: [{ id: 'github-release', url: `${ghRepoUrl}/releases/download/v${version}/${zipName}` }],
  },
  fullReleaseUrl: `${ghRepoUrl}/releases/tag/v${version}`,
};

const latestJsonPath = path.join(releaseRoot, 'latest.json');
fs.writeFileSync(latestJsonPath, JSON.stringify(latestManifest, null, 2) + '\n', 'utf8');

const latestSha = sha256File(latestJsonPath);
const sums = `${tarSha}  ${tarName}\n${zipSha}  ${zipName}\n${latestSha}  latest.json\n`;
fs.writeFileSync(path.join(releaseRoot, 'SHA256SUMS.txt'), sums, 'utf8');

console.log(`[release:pack] Built portable jmark-cli bundle at ${jmarkDir}`);
console.log(`[release:pack] ${tarName} (${tarBytes} bytes, sha256: ${tarSha})`);
console.log(`[release:pack] ${zipName} (${zipBytes} bytes, sha256: ${zipSha})`);
