# ui/
> L2 | 父级: ../../CLAUDE.md

| 成员 | 职责 |
|------|------|
| main.tsx | 前端启动入口，独立无边框窗口下挂载类 iTerm2 多标签/分屏外壳 StandaloneWorkbenchShell |
| App.tsx | 单会话写作画布容器，协调 `.txt` 纯文本直通、`.md` 富文本、单图高清直看、视口追踪与防打扰通知 |
| transport.ts | 自适应双向传输层，基于 WebSocket 实时同步正文、选区、视口行号、原生访达选择器与目录状态 |
| bootstrapBridge.ts | 宿主初始化事件缓存桥（向下兼容 MCP App 容器模式） |
| i18n.tsx | 前端多语言上下文提供器 |
| index.html | 单文件打包 HTML 模板（窗口标题 `jmark-cli`） |
| styles.css | 草墨石砚 × 幽林深色排版样式表，涵盖 Obsidian 风格无缝文件夹标签壳、纸面书眉、审阅卡片与单图画布 |
| components/StandaloneWorkbenchShell.tsx | 独立窗口顶层外壳，承载 Obsidian 式无缝多标签、拖拽分屏、窗口标题 `jmark-cli` 与全窗唯一「分屏 / 设置 / 强化同步」控制栏 |
| components/ImagePreviewCanvas.tsx | 单张图片高清直看画布组件，支持缩放、适应窗口、分辨率展示与同名生图秒级热刷新 |
| components/WysiwygCanvas.tsx | TipTap 可视化画布，双模驱动 `.md` 富文本与 `.txt` 纯文本无损直通，实时上报视口行号 |
| components/SourceCanvas.tsx | CodeMirror 6 源码编辑画布，支持行号定位与大纲跳转 |
| components/ReviewBanner.tsx | 类 Word AI 改稿审阅对比横幅，提供逐次接受或忽略操作 |
| components/SelectionBubbleBar.tsx | 划词悬浮操作气泡栏，提供固定引用与快捷改稿触发 |
| components/WorkspaceHome.tsx | 工作区首页组件，支持多工作区切换、目录浏览与右键分屏/新标签打开；独立窗口单屏下省去冗余顶栏与根路径锁定提示直出纸面 |
| components/ProjectShelfSection.tsx | 首页「工作区」面板组件，以草墨石砚无边框轻按钮与悬停渐显芯片支持打开文件夹/文件、固定目录、右侧分屏打开与一键切换 |
| components/TopToolbar.tsx | 文档顶部栏组件，独立窗口下渲染纯纸面书眉（单屏去重文件名、分屏显格名与关格键），嵌入式模式下保持原版单层顶栏 |
| components/HeaderRightCluster.tsx | 右上角窗口级设置入口（支持紧凑纯图标模式）与草墨绿三态实时同步胶囊 |
| components/FrontmatterBar.tsx | Markdown YAML Frontmatter 折叠编辑栏（`.txt` 与图片自动隐藏） |
| components/TocOutlinePanel.tsx | 章节标题目录侧栏 |
| components/EditorStatusBar.tsx | 底部字数统计、阅读时长与当前章节状态栏 |
| components/SettingsPanel.tsx | 主题、中文排版模板、折叠手风琴面板与 GitHub 自动更新面板 |
| components/CursorTooltipHost.tsx | 全局零延迟跟随鼠标说明气泡宿主（接管原生 title，自动避让窄屏边缘） |
| components/DiagramLightboxModal.tsx | Mermaid/Canvas 图表全屏灯箱弹窗，含 `prepareLightboxSvg`（按 `viewBox` 规范化尺寸防 Flex 0×0 塌缩并去重 SVG ID） |
| components/JsonCanvasPreview.tsx | Obsidian `.canvas` 白板预览组件 |
| components/RefinedTranslateCascader.tsx | 精翻文风级联选择器 |
| components/TranslateConfirmModal.tsx | 全文精翻确认弹窗 |
| components/StartConversationModal.tsx | 跨会话任务接力弹窗 |
| extensions/markdownImage.ts | TipTap 本地与远程图片预览节点扩展 |
| extensions/markdownCodeBlock.ts | TipTap 代码块与离线 Mermaid 渲染扩展 |
| extensions/markdownPassthrough.ts | TipTap 复杂语法块无损透传扩展 |
| extensions/obsidianCallout.ts | TipTap 13 种 Obsidian Callout 渲染扩展 |
| extensions/japaneseRuby.ts | TipTap 日文振假名扩展 |
| utils/mermaidRuntime.ts | 离线 Mermaid 懒加载渲染运行时 |

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
