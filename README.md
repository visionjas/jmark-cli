# `jmark-cli`

> **终端 Agent 的第二块屏幕——全终端通用的独立窗口 AI 协同写作与多模态实时渲染台**
> 基于 [Amark (`Amark-antigravity-editor`)](https://github.com/Anarcadia/Amark-antigravity-editor) 深度改造：左边终端负责对话与执行，右边 JMark 主动弹出并实时渲染终端里画不出来的一切（长文稿、Markdown 表格/导图、AI 红绿对比审阅、生图秒刷），让**任意终端 CLI（Antigravity CLI、Claude Code、Codex、OpenCode、Hermes、Pi 等）**共享同一扇第二屏幕。

<p align="center">
  <img src="assets/screenshots/live-review-workflow.png" alt="jmark-cli 真实用自己改自己的开源推文审阅卡片" width="100%" />
</p>
<p align="center">
  <sub>▲ 真实工作流：在窗口手写草稿并固定引用 → 终端 AI 实时感知并推回红绿逐字对比审阅卡片（一键采纳 / 退回）</sub>
</p>

<p align="center">
  <img src="assets/screenshots/light-split-editor.png" alt="jmark-cli 浅色草墨石砚分屏写稿（左大纲 Markdown + 右 .txt 纯文本正文）" width="100%" />
</p>
<p align="center">
<sub>▲ 浅色「草墨石砚」：Obsidian 风格无缝标签 + 左右分屏（左看 Markdown 大纲与 Callout 表格，右写无损 `.txt` 正文）</sub>
</p>

<p align="center">

<img src="assets/screenshots/dark-workspace-home.png" alt="jmark-cli 深色幽林墨砚工作区首页" width="100%" />

</p>
<p align="center">
<sub>▲ 深色「幽林墨砚」：首页「工作区」快捷切换、原生文件框打开目录/文档与全窗唯一「强化同步」状态栏</sub>
</p>

---

## ✨ 核心特性

1.  **左终端 CLI + 右独立无边框窗口（全系统兼容，含 macOS 12+）**
    
    -   内置本地单实例常驻守护进程（`jmark daemon`），自动调用 Chromium `--app` 模式弹出纯净无地址栏窗口。
    -   无论左边开几个终端、切换哪家 Agent，通过共享守护进程连的永远是同一扇窗口、同一篇文稿。
2.  **Obsidian 风格无缝多标签 + 拖拽分屏 + 首页「工作区」切换**
    
    -   支持单窗多标签、左右/上下自由分屏（`⌘D` / `⇧⌘D`）与多独立窗口并排对照（如左看大纲/拆文报告、右写正文）。
    -   首页「工作区」栏支持通过系统原生文件框一键固定常用目录或直接打开单篇文档，并支持浅色「宣纸」× 深色「墨砚」双主题。
3.  **网文** `.txt` **纯文本 100% 无损直通模式**
    
    -   界面保留 VMark 纸书级中文呼吸字距、划词气泡与类 Word 审阅卡片（逐处接受/忽略），落盘存盘 **100% 绕开 Markdown 转义器**——全角段首缩进 　　`　　`、单/双回车分段、`【系统面板】`、`*`、`---` 原样进原样出。
4.  **单图高清直看 + 同名生图秒级热刷新**
    
    -   支持直接打开 `.png / .jpg / .webp / .gif / .svg / .avif` 单张图片查看分辨率与缩放细节；CLI 重新生图覆盖同名文件时，窗口**零缓存秒级刷新**。
5.  **CLI 调研报告“防抢笔头”智能弹开**
    
    -   窗口未开时自动弹出渲染 `.md` 报告（含表格、离线 Mermaid 导图、Obsidian Callouts）；空闲浏览时自动切过去；正在专心码字时**绝不抢焦点**，仅在顶部弹出轻提示条。
6.  **全动作实时感知 Hook（下滑视口 + 划词选区 + 固定引用 + 审阅打回反馈）**
    
    -   你在窗口里下滑停留在第几行、划选了哪句话、对 AI 改稿点了「采纳」还是「忽略打回」，回到终端敲回车发话的瞬间自动注入给 AI，省掉一切复制粘贴与指路。

---

## 🚀 一键安装

环境要求：**Node.js >= 20** 与 **pnpm >= 10**。

```bash
git clone https://github.com/visionjas/jmark-cli.git
cd jmark-cli
./install.sh
```

安装完成后会自动部署：

-   全局终端命令：`~/.local/bin/jmark`
-   Antigravity CLI 插件（含共享 MCP 与实时 `PreInvocation` Hook）：`~/.gemini/config/plugins/jmark`
-   统一共享状态目录：`~/.jmark-cli`

---

## 🔌 全终端共享 MCP（两行接入）

所有支持 MCP 的终端 Agent（**Claude Code / Codex / OpenCode / Hermes / Antigravity** 等）只需配置同一段零路径 JSON，即可全部接入同一扇独立窗口：

```json
{
  "mcpServers": {
    "jmark": {
      "command": "jmark",
      "args": ["mcp"]
    }
  }
}
```

也可以直接运行 `jmark mcp --print`，自动打印适配当前机器的 MCP 配置与 Claude Code 实时感知 Hook 片段：

```bash
jmark mcp --print
```

---

## 🛠️ 终端常用命令 (`jmark`)

```bash
jmark                              # 启动常驻服务并弹出独立无边框写作窗口
jmark open 正文/第001章.txt         # 在当前窗口打开 .txt / .md / 图片或切换工作区目录
jmark new 大纲.md                   # 新开一个独立窗口（多屏/多窗并排对照）
jmark project list                 # 查看/管理首页「工作区」固定目录（支持 add / remove）
jmark status                       # 查看当前焦点文档、屏幕停留行号、划词选区与审阅反馈
jmark read                         # 输出当前文档状态与完整正文（加 --json 输出 JSON）
jmark edit replace-selection --content "改写后的段落" --summary "克制情绪描写"
                                   # 向独立窗口推送“接受/忽略”审阅卡片（加 --apply 直接落盘）
jmark mcp                          # 以共享守护 stdio 模式启动 MCP 桥接（加 --print 输出配置）
jmark daemon status                # 查看常驻守护服务运行状态
```

---

## 🔄 上游同步与自动更新

-   **客户端一键热更新**：已内置指向 `visionjas/jmark-cli` GitHub Releases 的自动更新引擎（带 SHA-256 校验、码字冲突门禁与一键回滚），在窗口右上角 **⚙ 设置 → 版本与一键更新** 即可检测升级。
-   **同步上游 Amark 更新**：本项目保留完整上游提交血缘，已内置 `pnpm run sync:upstream` 一键检测与同步助手：

```bash
pnpm run sync:upstream             # 拉取上游 Amark 最新提交并预览变更范围
pnpm run sync:upstream -- --merge  # 自动创建同步分支并安全合并上游更新
```

---

## ⚖️ 开源协议与上游致谢

本项目基于 [GNU Affero General Public License v3.0 (](LICENSE)`AGPL-3.0-only`[)](LICENSE) 开源发布：

-   上游项目：[Amark (](https://github.com/Anarcadia/Amark-antigravity-editor)`Amark-antigravity-editor`[)](https://github.com/Anarcadia/Amark-antigravity-editor) by [@Anarcadia](https://github.com/Anarcadia)（`AGPL-3.0-only`）
-   中文排版核心致谢：[VMark](https://github.com/xiaolai/vmark) by Xiaolai Li（`ISC License`）
-   精翻工作流致谢：[baoyu-skills](https://github.com/JimLiu/baoyu-skills) by [@JimLiu](https://github.com/JimLiu)（`MIT License`）
-   完整第三方许可证与修改记录详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
