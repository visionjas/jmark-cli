# server/
> L2 | 父级: ../../CLAUDE.md

| 成员 | 职责 |
|------|------|
| index.ts | 服务端启动入口，支持常驻守护模式与 MCP stdio 桥接模式切换，解析 `--daemon` / `--data-dir` |
| daemonLock.ts | 本地单实例守护进程锁管理、健康探测、HTTP RPC 客户端与自动唤醒，锁定 `daemon.json` |
| daemonHttpRoutes.ts | 守护进程 HTTP 控制面与 `/app` 独立窗口 HTML 托管路由，从 `wsBridge.ts` 解耦 |
| windowLauncher.ts | 跨平台独立无边框窗口启动器，优先调用 Chromium `--app` 模式并支持系统默认浏览器回退 |
| nativeDialog.ts | 操作系统原生访达/文件框选择器（macOS `osascript` / Windows Forms / Linux `zenity`），供首页工作区栏点选文件夹或文件 |
| wsBridge.ts | 本地 HTTP + WebSocket 网关，托管 `/app` 独立前端、`/jmark-api/*` 控制接口、媒体去缓存流与双向状态推送 |
| mcpServer.ts | 标准 MCP 工具与资源注册器，兼容进程内直连模式并暴露 `amark_*` 工具与视口状态 |
| daemonMcpProxy.ts | 多终端 Agent 共享守护进程 MCP 桥接层，同时暴露 `jmark_*` 与 `amark_*` |
| documentStore.ts | 核心文档与会话状态机，负责版本控制、防覆盖审阅提案、视口/审阅动作追踪及文件热监听 |
| fsPlatform.ts | 跨平台路径规范化、安全边界校验及可打开文本/图片扩展名判定（含 `.txt` 与主流图片格式） |
| mediaResolver.ts | 本地与远程预览图片、Obsidian 双链及 Canvas 解析器，基于 `mtimeMs` 提供秒级热刷新签名 |
| threeWayMerge.ts | 基于 `diff-match-patch` 的确定性三路文本合并器，防止 AI 改稿冲掉作者未保存输入 |
| pluginUpdater.ts | 可配置 GitHub Releases 自动热更新器，内置 SHA-256 校验、码字冲突门禁与一键回滚 |
| conversationBridge.ts | 宿主会话桥接器，兼容桌面端会话创建与通用终端工作区透传 |
| vendorAssets.ts | 离线 Mermaid 渲染脚本按需加载与 Gzip 缓存器 |

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
