# jmark-cli - 全终端 Agent 通用的独立窗口 AI 协同写作与多模态审阅台
Node.js 22 + TypeScript 5 + React 19 + TipTap 3 + CodeMirror 6 + MCP SDK + WebSocket + Vite 6 + esbuild

<directory>
src/ - 核心前后端、共享协议、Hook 与 CLI 源码 (6子目录: server, shared, ui, hook, cli, chunker)
src/server/ - 本地常驻守护服务、MCP 桥接、文档三路合并、图片流与热更新 (0子目录)
src/shared/ - 前后端共享协议、网文纯文本/Markdown 编解码与 CJK 排版引擎 (2子目录: i18n, vmarkCjk)
src/ui/ - 独立无边框窗口前端（纯文本小说模式、Markdown 渲染、单图直看与审阅卡片） (3子目录: components, extensions, utils)
src/hook/ - 多端终端 Agent（Antigravity / Claude Code）实时视口、选区与审阅反馈注入器 (0子目录)
src/cli/ - 全局 `jmark` 命令行入口与跨平台 Chrome `--app` 独立窗口启动器 (0子目录)
src/chunker/ - 长文档确定性智能切块工具 (0子目录)
scripts/ - 构建、打包发行版与多端一键安装脚本 (0子目录)
skills/ - 配套智能体写作与精翻技能定义 (1子目录: amark-translate)
tests/ - Vitest 单元与集成测试集 (0子目录)
</directory>

<config>
package.json - 项目依赖、脚本与 `jmark` 二进制入口声明
tsconfig.json - TypeScript 严格模式编译配置
vite.ui.config.ts - 单文件自包含前端 `app.html` 构建配置
install.sh - macOS / Linux 一键构建与全局 CLI / MCP / Hook 安装脚本
install.ps1 - Windows PowerShell 一键安装脚本
</config>
