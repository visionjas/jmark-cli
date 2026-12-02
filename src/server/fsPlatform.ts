/**
 * [INPUT]: 依赖 node:fs、node:os、node:path、node:url，处理跨平台文件系统路径与安全白名单
 * [OUTPUT]: 对外提供 EDITABLE_EXT_RE、OPENABLE_IMAGE_EXT_RE、OPENABLE_DOC_OR_IMAGE_EXT_RE、detectDocumentKind、inferImageMimeType、assertEditableDocumentPath 等路径工具
 * [POS]: src/server 的文件系统边界守卫层，保护工作区隔离与文件类型安全
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DocumentKind } from '../shared/protocol.js';

export interface PlatformPathEnv {
  isWin32?: boolean;
  isCaseInsensitive?: boolean;
  useRealpath?: boolean;
  pathMod?: typeof path.posix | typeof path.win32;
  tmpDir?: string;
}

const WIN_RESERVED_CHARS_RE = /[<>:"/\\|?*\x00-\x1f]/;
const WIN_RESERVED_DEVICE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export const EDITABLE_EXT_RE = /\.(md|markdown|mdx|txt)$/i;
export const OPENABLE_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|svg|avif|bmp)$/i;
export const OPENABLE_DOC_OR_IMAGE_EXT_RE =
  /\.(md|markdown|mdx|txt|png|jpe?g|webp|gif|svg|avif|bmp)$/i;

const IMAGE_EXT_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};

export function detectDocumentKind(filePath?: string | null): DocumentKind {
  if (!filePath) return 'markdown';
  if (OPENABLE_IMAGE_EXT_RE.test(filePath)) return 'image';
  if (/\.txt$/i.test(filePath)) return 'plaintext';
  return 'markdown';
}

export function inferImageMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return IMAGE_EXT_MIME_MAP[ext] ?? 'application/octet-stream';
}

/**
 * Resolve symlinks and on-disk casing for the deepest existing ancestor when running on real host FS.
 * Prevents symlink sandbox escapes and duplicate `docId`s on macOS APFS / Windows NTFS.
 */
function resolveWithRealpathFallback(resolvedPath: string): string {
  try {
    return fs.realpathSync.native(resolvedPath);
  } catch {
    const tailSegments: string[] = [];
    let cur = resolvedPath;
    for (let depth = 0; depth < 32; depth++) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tailSegments.unshift(path.basename(cur));
      cur = parent;
      try {
        const realBase = fs.realpathSync.native(cur);
        return path.join(realBase, ...tailSegments);
      } catch {
        // continue climbing to deepest existing ancestor
      }
    }
    return resolvedPath;
  }
}

/**
 * Resolve a filesystem path, apply Unicode NFC normalization (for macOS NFD CJK/Kana filenames),
 * and canonicalize Windows drive letters (`c:\` -> `C:\`), preserving user-visible symlink names
 * (e.g. `/Users/.../Wiki` or `/var/folders/...` rather than `/private/var/...`).
 */
export function normalizeCanonicalPath(rawPath: string, env: PlatformPathEnv = {}): string {
  const isWin32 = env.isWin32 ?? process.platform === 'win32';
  const pathMod = env.pathMod ?? (isWin32 ? path.win32 : path);
  const nfcInput = String(rawPath || '').normalize('NFC');
  const resolved = pathMod.resolve(nfcInput);

  if (isWin32 && /^[a-z]:\\/.test(resolved)) {
    return resolved[0].toUpperCase() + resolved.slice(1);
  }
  return resolved;
}

function resolvePhysicalPathForSecurity(rawPath: string, env: PlatformPathEnv = {}): string {
  const isWin32 = env.isWin32 ?? process.platform === 'win32';
  const hasSyntheticPathMod = env.pathMod !== undefined;
  const canonical = normalizeCanonicalPath(rawPath, env);
  const shouldUseRealpath =
    env.useRealpath ?? (!hasSyntheticPathMod && isWin32 === (process.platform === 'win32'));
  if (!shouldUseRealpath) {
    return canonical;
  }
  const real = resolveWithRealpathFallback(canonical).normalize('NFC');
  if (isWin32 && /^[a-z]:\\/.test(real)) {
    return real[0].toUpperCase() + real.slice(1);
  }
  return real;
}

/**
 * Produce a physical comparison key (resolves symlinks + case-insensitive on Windows & macOS APFS).
 */
export function pathComparisonKey(rawPath: string, env: PlatformPathEnv = {}): string {
  const isWin32 = env.isWin32 ?? process.platform === 'win32';
  const isCaseInsensitive =
    env.isCaseInsensitive ?? (isWin32 || (!env.pathMod && process.platform === 'darwin'));
  const physical = resolvePhysicalPathForSecurity(rawPath, env);
  return isCaseInsensitive ? physical.toLowerCase() : physical;
}

export function isSameFsPath(a: string, b: string, env: PlatformPathEnv = {}): boolean {
  if (!a || !b) return false;
  return pathComparisonKey(a, env) === pathComparisonKey(b, env);
}

/**
 * True iff `candidate` is `rootDir` itself or a strict descendant inside `rootDir`
 * across both POSIX (`/Users/...`) and Windows (`C:\...`, symlink-safe, case-insensitive, cross-drive safe).
 */
export function isWithinRootPlatform(
  candidate: string,
  rootDir: string,
  env: PlatformPathEnv = {}
): boolean {
  const isWin32 = env.isWin32 ?? process.platform === 'win32';
  const isCaseInsensitive =
    env.isCaseInsensitive ?? (isWin32 || (!env.pathMod && process.platform === 'darwin'));
  const pathMod = env.pathMod ?? (isWin32 ? path.win32 : path);

  const rawCand = resolvePhysicalPathForSecurity(candidate, env);
  const rawRoot = resolvePhysicalPathForSecurity(rootDir, env);
  const candNorm = isCaseInsensitive ? rawCand.toLowerCase() : rawCand;
  const rootNorm = isCaseInsensitive ? rawRoot.toLowerCase() : rawRoot;

  const rel = pathMod.relative(rootNorm, candNorm);
  return rel === '' || (!rel.startsWith('..') && !pathMod.isAbsolute(rel));
}

/**
 * Reject filesystem roots (`/` on POSIX, `C:\` / `\\server\share\` on Windows), exact OS temp root,
 * `.gemini` plugin/config internals, and `node_modules`.
 */
export function isInternalPluginOrHiddenDirPlatform(
  dirPath: string,
  env: PlatformPathEnv = {}
): boolean {
  const isWin32 = env.isWin32 ?? process.platform === 'win32';
  const pathMod = env.pathMod ?? (isWin32 ? path.win32 : path);
  const resolved = normalizeCanonicalPath(dirPath, env);
  const parsed = pathMod.parse(resolved);
  if (parsed.root === resolved) return true;

  const tmpDir = env.tmpDir ?? os.tmpdir();
  if (tmpDir && isSameFsPath(resolved, tmpDir, env)) {
    return true;
  }

  const slashLower = resolved.replace(/\\/g, '/').toLowerCase();
  if (slashLower.includes('/.gemini/') || slashLower.endsWith('/.gemini')) return true;
  if (slashLower.includes('/node_modules/') || slashLower.endsWith('/node_modules')) return true;
  return false;
}

/**
 * Enforce that Amark only opens/edits Markdown & plain-text prose documents,
 * blocking arbitrary dotfiles, credentials, shell rc files, or binaries.
 */
export function assertEditableDocumentPath(
  filePath: string,
  env: PlatformPathEnv = {},
  allowImages = true
): void {
  if (filePath.startsWith('antigravity-file://')) return;
  const isWin32 = env.isWin32 ?? process.platform === 'win32';
  const pathMod = env.pathMod ?? (isWin32 ? path.win32 : path);
  const base = pathMod.basename(filePath);
  if (base.startsWith('.')) {
    throw new Error(`出于安全保护，禁止在编辑器中打开隐藏配置文件：${base}`);
  }
  const allowedRe = allowImages ? OPENABLE_DOC_OR_IMAGE_EXT_RE : EDITABLE_EXT_RE;
  if (!allowedRe.test(base)) {
    throw new Error(
      `仅支持打开 Markdown 或纯文本文档及主流图片（.md / .markdown / .mdx / .txt / .png / .jpg / .webp / .svg）：${base}`
    );
  }
  const slashLower = filePath.replace(/\\/g, '/').toLowerCase();
  if (
    slashLower.includes('/.ssh/') ||
    slashLower.includes('/.gnupg/') ||
    slashLower.includes('/.aws/')
  ) {
    throw new Error('禁止访问系统敏感凭证目录');
  }
}

/**
 * Parse `file://` URIs emitted by VS Code / Electron / Antigravity on both macOS and Windows,
 * including percent-encoded Windows drive colons (`file:///c%3A/Users/...`).
 */
export function parseHostFileUri(
  uri: string,
  converter: (u: string) => string = fileURLToPath
): string {
  const decodedDriveUri = uri.replace(
    /^file:\/\/\/([a-zA-Z])%3[aA](?=\/|$)/,
    (_, drive: string) => `file:///${drive.toUpperCase()}:`
  );
  return normalizeCanonicalPath(converter(decodedDriveUri));
}

export function toPortableFileUrl(absPath: string): string {
  return pathToFileURL(normalizeCanonicalPath(absPath)).href;
}

/**
 * Check whether a bare filename (no directory segments) contains characters illegal on Windows NTFS
 * or reserved Windows device names, keeping filenames portable across macOS <-> Windows sync.
 */
export function getPortableFilenameError(fileName: string): string | null {
  if (WIN_RESERVED_CHARS_RE.test(fileName)) {
    return '文件名不能包含跨平台保留字符（< > : " / \\ | ? *）';
  }
  if (/[. ]$/.test(fileName)) {
    return '文件名末尾不能以空格或句点结尾（Windows 文件系统不兼容）';
  }
  if (WIN_RESERVED_DEVICE_RE.test(fileName)) {
    return `文件名 "${fileName}" 为 Windows 系统保留设备名，请换一个名称`;
  }
  return null;
}

/**
 * Detect dominant EOL convention (`\r\n` vs `\n`) of raw file content, and normalize output back to it.
 */
export function detectEol(raw: string): '\r\n' | '\n' {
  return raw.includes('\r\n') ? '\r\n' : '\n';
}

export function applyEol(content: string, eol: '\r\n' | '\n'): string {
  const lf = content.replace(/\r\n/g, '\n');
  return eol === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf;
}

/**
 * Atomic file write with Windows NTFS `EPERM` / `EACCES` rename lock fallback.
 */
export function atomicWriteFileSyncCrossPlatform(target: string, data: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  fs.writeFileSync(tmp, data, 'utf8');
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
      fs.copyFileSync(tmp, target);
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore temp cleanup error
      }
      return;
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}
