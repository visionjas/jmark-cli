/**
 * [INPUT]: 无外部第三方依赖（纯字符串与轻量 HTML 实体编解码函数）
 * [OUTPUT]: 对外提供 isPlainTextDocumentPath、isStandaloneImageDocumentPath、plainTextBodyToHtml、htmlToPlainTextBody
 * [POS]: src/shared 的网文 `.txt` 纯文本无损编解码器与文件形态判定器，确保 `.txt` 绕开 Markdown 转义实现 100% 原样进出
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

const PLAIN_TEXT_EXT_RE = /\.txt$/i;
const IMAGE_DOC_EXT_RE = /\.(png|jpe?g|webp|gif|svg|avif|bmp)$/i;

export function isPlainTextDocumentPath(filePath?: string | null): boolean {
  if (!filePath) return false;
  return PLAIN_TEXT_EXT_RE.test(filePath.trim());
}

export function isStandaloneImageDocumentPath(filePath?: string | null): boolean {
  if (!filePath) return false;
  return IMAGE_DOC_EXT_RE.test(filePath.trim());
}

function escapePlainTextLineToHtml(line: string): string {
  const escaped = line
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  // Preserve leading, trailing, and consecutive ASCII spaces across HTML/ProseMirror DOM parsing
  // while leaving full-width CJK ideographic spaces (\u3000 `　`) untouched as native characters.
  return escaped.replace(/^ +| +$| {2,}/g, (spaces) => '&nbsp;'.repeat(spaces.length));
}

function decodeHtmlEntitiesToPlainText(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, ' ')
    .replace(/\u00a0/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&gt;/gi, '>')
    .replace(/&lt;/gi, '<')
    .replace(/&amp;/gi, '&');
}

/**
 * Convert raw `.txt` prose into paragraph HTML for TipTap without invoking any Markdown parser.
 * Every `\n` maps 1:1 to a `<p>`, preserving single-newline paragraphs, blank lines, `\u3000\u3000`
 * novel indents, `[系统面板]`, `*`, `---`, `#`, and backslashes verbatim.
 */
export function plainTextBodyToHtml(rawText: string): string {
  const lf = rawText.replace(/\r\n/g, '\n');
  if (lf.length === 0) {
    return '<p></p>';
  }
  const lines = lf.split('\n');
  return lines
    .map((line) => {
      if (line.length === 0) {
        return '<p><br></p>';
      }
      return `<p>${escapePlainTextLineToHtml(line)}</p>`;
    })
    .join('');
}

/**
 * Serialize TipTap editor HTML back into pure `.txt` prose with zero Markdown escaping (`Turndown` bypassed).
 */
export function htmlToPlainTextBody(html: string): string {
  if (!html || !html.trim()) return '';

  const paragraphs: string[] = [];
  const blockRe = /<(?:p|h[1-6]|div|blockquote|pre)(?:\s[^>]*)?>([\s\S]*?)<\/(?:p|h[1-6]|div|blockquote|pre)>/gi;
  let match: RegExpExecArray | null;

  while ((match = blockRe.exec(html)) !== null) {
    const inner = match[1] ?? '';
    const trimmedInner = inner.trim();
    if (
      trimmedInner === '' ||
      /^<br\b[^>]*\/?>$/i.test(trimmedInner)
    ) {
      paragraphs.push('');
      continue;
    }

    const withoutTrailingBreak = inner.replace(
      /<br\b[^>]*ProseMirror-trailingBreak[^>]*\/?>/gi,
      ''
    );
    const withHardBreaks = withoutTrailingBreak.replace(/<br\b[^>]*\/?>/gi, '\n');
    const strippedTags = withHardBreaks.replace(/<[^>]+>/g, '');
    paragraphs.push(decodeHtmlEntitiesToPlainText(strippedTags));
  }

  if (paragraphs.length === 0) {
    const fallback = html.replace(/<br\b[^>]*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
    return decodeHtmlEntitiesToPlainText(fallback);
  }

  return paragraphs.join('\n');
}
