# shared/
> L2 | 父级: ../../CLAUDE.md

| 成员 | 职责 |
|------|------|
| protocol.ts | 前后端、守护进程与 Hook 共享的 TypeScript 协议契约（含视口 `ViewportInfo`、审阅反馈、图片模式与防打扰通知） |
| plainTextCodec.ts | 网文 `.txt` 纯文本无损直通编解码器，保留全角缩进、单/双换行与特殊符号零转义往返 |
| markdownCodec.ts | Markdown 与 HTML 无损双向编解码器及选区行号定位器 |
| markdownPassthrough.ts | Markdown 复杂语法块透传编码保护器 |
| cjkTransform.ts | 基于 VMark 核心的中日英混排空格与标点确定性格式化引擎 |
| lightNovelRules.ts | 轻小说与中文网文引号、破折号、省略号排版规则集 |
| japaneseRules.ts | 日文排版与振假名规则集 |
| frontmatter.ts | YAML Frontmatter 剥离与无损回拼工具 |
| documentStatsAndToc.ts | 文档字数统计、阅读时长与标题大纲提取器 |
| jsonCanvas.ts | Obsidian JSON Canvas (`.canvas`) 解析与归一化工具 |
| displayPaths.ts | 跨平台展示路径美化工具 |
| translatePresets.ts | 翻译指令预设与隐式提示词构造器 |
| version.ts | 全局版本号与默认 GitHub 更新源常量定义 |

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
