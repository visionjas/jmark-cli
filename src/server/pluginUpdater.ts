/**
 * [INPUT]: 依赖 node:fs、node:zlib、node:crypto、fsPlatform.ts 与 version.ts，处理发行包校验、解压与回滚
 * [OUTPUT]: 对外提供 PluginUpdater、compareSemver、isAllowedUpdateUrl、extractPluginTarGzToDir，支持可配置 GitHub Releases 自动热更新
 * [POS]: src/server 的自托管版本热升级引擎，内置 SHA-256 校验、码字冲突门禁与一键回滚
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { AMARK_VERSION } from '../shared/version.js';
import type { LocaleId, PluginUpdateStatus } from '../shared/protocol.js';
import { resolveEffectiveLocale } from '../shared/i18n/index.js';
import { getPortableFilenameError } from './fsPlatform.js';

export const R2_UPDATE_BASE_URL = 'https://img.chuanban.cc/plugins/amark';
export const GITHUB_REPO_URL = 'https://github.com/Anarcadia/Amark-antigravity-editor';
export const GITHUB_API_RELEASES_URL =
  'https://api.github.com/repos/Anarcadia/Amark-antigravity-editor/releases?per_page=5';

const CHECK_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours quiet background check interval
const FETCH_TIMEOUT_MS = 25_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_MANIFEST_BYTES = 512 * 1024; // 512 KB max JSON manifest
const MAX_ARCHIVE_BYTES = 25 * 1024 * 1024; // 25 MB compressed ceiling
const MAX_UNCOMPRESSED_TAR_BYTES = 64 * 1024 * 1024; // 64 MB uncompressed ceiling (zip-bomb guard)

const REQUIRED_PLUGIN_FILES = [
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'bin/server.mjs',
  'bin/hook.mjs',
  'ui/app.html',
  'ui/mermaid.bundle.js',
] as const;

export interface RemoteBundleMirror {
  id: 'cloudflare-r2' | 'github-release' | 'loopback-test';
  url: string;
}

export interface RemoteBundleInfo {
  filename: string;
  bytes: number;
  sha256: string;
  mirrors: RemoteBundleMirror[];
}

export interface RemoteUpdateManifest {
  schemaVersion: number;
  name: string;
  version: string;
  releasedAt: string;
  changelog?: string[];
  updateBundle: RemoteBundleInfo;
  fullBundle?: RemoteBundleInfo;
  fullReleaseUrl?: string;
}

interface RollbackMeta {
  version: string;
  backedUpAt: string;
  files: string[];
}

interface CachedCheckState {
  checkedAt: string;
  mirrorId: 'cloudflare-r2' | 'github-release' | 'loopback-test';
  manifest: RemoteUpdateManifest;
}

export interface PluginUpdaterOptions {
  dataDir: string;
  pluginRootDir?: string | null;
  runningVersion?: string;
  loopbackOrigin?: string;
  getLocale?: () => LocaleId;
  beforeMutateGate?: () => { ok: true } | { ok: false; reason: string };
  onStateChange?: () => void;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256FileIfExists(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return sha256Buffer(fs.readFileSync(filePath));
  } catch {
    return null;
  }
}

function parseSemver(raw: string): {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<string | number>;
} | null {
  const clean = String(raw || '').trim().replace(/^v/i, '');
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(clean);
  if (!m) return null;
  const prerelease = m[4]
    ? m[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
  };
}

/**
 * Compare two SemVer versions (including `-beta.X` / `-rc.X` pre-release precedence per SemVer 2.0).
 * Returns >0 if `a > b`, <0 if `a < b`, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a.localeCompare(b);

  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;

  // Normal release > pre-release (`0.3.0 > 0.3.0-beta.4`)
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const idA = pa.prerelease[i];
    const idB = pb.prerelease[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;
    const aNum = typeof idA === 'number';
    const bNum = typeof idB === 'number';
    if (aNum && bNum) return idA - idB;
    if (aNum) return -1;
    if (bNum) return 1;
    return String(idA).localeCompare(String(idB));
  }
  return 0;
}

function validateLoopbackOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  const m = /^http:\/\/127\.0\.0\.1:(\d{4,5})$/.exec(trimmed);
  if (!m) return null;
  const port = Number(m[1]);
  return port >= 1024 && port <= 65535 ? trimmed : null;
}

export function isAllowedUpdateUrl(
  urlStr: string,
  allowLoopbackOrigin: string | null = null,
  allowedRepoSlug = 'Anarcadia/Amark-antigravity-editor'
): boolean {
  try {
    const u = new URL(urlStr);
    if (allowLoopbackOrigin && u.origin === allowLoopbackOrigin && u.protocol === 'http:') {
      return true;
    }
    if (u.protocol !== 'https:') return false;
    if (u.hostname === 'img.chuanban.cc' && u.pathname.startsWith('/plugins/amark/')) {
      return true;
    }
    if (
      allowedRepoSlug &&
      u.hostname === 'github.com' &&
      u.pathname.startsWith(`/${allowedRepoSlug}/releases/`)
    ) {
      return true;
    }
    if (
      allowedRepoSlug &&
      u.hostname === 'api.github.com' &&
      u.pathname.startsWith(`/repos/${allowedRepoSlug}/releases`)
    ) {
      return true;
    }
    if (
      u.hostname === 'objects.githubusercontent.com' ||
      u.hostname === 'release-assets.githubusercontent.com'
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function writeBufferAtomicCrossPlatform(targetPath: string, data: Buffer): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
      fs.copyFileSync(tmp, targetPath);
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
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

export function isSafeRelativePluginPath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.startsWith('\\') || rel.includes(':')) {
    return false;
  }
  const segments = rel.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false;
    if (getPortableFilenameError(seg) !== null) return false;
  }
  return true;
}

function isProtectedUserFileInPluginDir(rel: string): boolean {
  const first = rel.split('/')[0] ?? '';
  const base = rel.split('/').pop() ?? '';
  // Never delete user dotfiles, custom local folders, or logs/backups placed inside pluginRootDir (`P1-9`)
  if (
    first.startsWith('.') ||
    first === 'user' ||
    first === 'custom' ||
    first === 'logs' ||
    first === 'data' ||
    base.startsWith('.') ||
    base.endsWith('.log') ||
    base.endsWith('.bak') ||
    base.endsWith('.local.json')
  ) {
    return true;
  }
  return false;
}

/**
 * Pure-Node `.tar.gz` extractor (zero external `tar`/`unzip`/`powershell` dependency;
 * runs identically on Windows 10/11, macOS, and Linux in <15ms and blocks zip-bombs, traversal, NTFS device names & symlinks).
 */
export function extractPluginTarGzToDir(tarGzBuffer: Buffer, destDir: string): string[] {
  const tarBuf = zlib.gunzipSync(tarGzBuffer, {
    maxOutputLength: MAX_UNCOMPRESSED_TAR_BYTES,
  });
  fs.mkdirSync(destDir, { recursive: true });

  const writtenRelPaths: string[] = [];
  let offset = 0;
  let nextPaxPath: string | null = null;
  let nextLongLinkPath: string | null = null;

  const readNullTermString = (buf: Buffer, start: number, len: number): string => {
    let end = start;
    const max = Math.min(buf.length, start + len);
    while (end < max && buf[end] !== 0) end += 1;
    return buf.subarray(start, end).toString('utf8');
  };

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;

    // End-of-archive zero block
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const nameField = readNullTermString(header, 0, 100);
    const sizeOctal = readNullTermString(header, 124, 12).trim();
    const size = sizeOctal ? parseInt(sizeOctal, 8) : 0;
    if (!Number.isFinite(size) || size < 0 || offset + size > tarBuf.length) {
      throw new Error('Invalid TAR entry size in update bundle');
    }
    const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const magic = readNullTermString(header, 257, 6);
    const prefix = magic.startsWith('ustar') ? readNullTermString(header, 345, 155) : '';

    const dataSlice = tarBuf.subarray(offset, offset + size);
    const paddedBlocks = Math.ceil(size / 512) * 512;
    offset += paddedBlocks;

    // Ignore global PAX header (`g`)
    if (typeFlag === 'g') {
      continue;
    }

    // PAX extended header (`x`)
    if (typeFlag === 'x') {
      const paxText = dataSlice.toString('utf8');
      for (const line of paxText.split('\n')) {
        const m = /^\d+\s+path=(.+)$/.exec(line);
        if (m) nextPaxPath = m[1];
      }
      continue;
    }

    // GNU LongLink (`L`)
    if (typeFlag === 'L') {
      nextLongLinkPath = readNullTermString(dataSlice, 0, dataSlice.length);
      continue;
    }

    let rawEntryPath =
      nextPaxPath ?? nextLongLinkPath ?? (prefix ? `${prefix}/${nameField}` : nameField);
    nextPaxPath = null;
    nextLongLinkPath = null;

    // Normalize slashes and strip optional top-level `jmark/` or `amark/` folder prefix
    let rel = rawEntryPath.replace(/\\/g, '/').replace(/^\.\/+/, '');
    if (rel === 'amark' || rel === 'amark/' || rel === 'jmark' || rel === 'jmark/') continue;
    if (rel.startsWith('amark/')) {
      rel = rel.slice('amark/'.length);
    } else if (rel.startsWith('jmark/')) {
      rel = rel.slice('jmark/'.length);
    }
    rel = rel.replace(/\/+$/, '');
    if (!rel) continue;
    const baseName = rel.split('/').pop() ?? '';
    if (rel.startsWith('__MACOSX/') || baseName === '.DS_Store' || baseName.startsWith('._')) {
      continue;
    }

    // Security gate: strictly reject traversal, absolute paths, drive colons, NTFS reserved names, and symlinks/special nodes
    if (!isSafeRelativePluginPath(rel)) {
      throw new Error(`Unsafe path inside update archive rejected: ${rawEntryPath}`);
    }
    if (typeFlag === '1' || typeFlag === '2') {
      throw new Error(`Symbolic or hard links are forbidden in plugin update bundle: ${rel}`);
    }
    if (typeFlag !== '0' && typeFlag !== '5') {
      throw new Error(`Unsupported special TAR entry type (${typeFlag}) rejected: ${rel}`);
    }

    const outPath = path.join(destDir, ...rel.split('/'));
    if (typeFlag === '5') {
      fs.mkdirSync(outPath, { recursive: true });
    } else if (typeFlag === '0') {
      writeBufferAtomicCrossPlatform(outPath, dataSlice);
      writtenRelPaths.push(rel);
    }
  }

  return writtenRelPaths;
}

function collectFilesRecursively(baseDir: string, relPrefix = ''): string[] {
  if (!fs.existsSync(baseDir)) return [];
  const results: string[] = [];
  for (const ent of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (ent.name.endsWith('.tmp')) continue;
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    if (isProtectedUserFileInPluginDir(rel)) continue;
    const full = path.join(baseDir, ent.name);
    if (ent.isDirectory()) {
      results.push(...collectFilesRecursively(full, rel));
    } else if (ent.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

function detectDefaultPluginRootDir(): string | null {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidate = path.resolve(here, '..');
    // Only treat `candidate` as an installed plugin root if `plugin.json` exists AND `package.json` does NOT exist
    // (preventing accidental self-overwrite of the developer's git source repository!)
    if (
      fs.existsSync(path.join(candidate, 'plugin.json')) &&
      !fs.existsSync(path.join(candidate, 'package.json'))
    ) {
      return candidate;
    }
    return null;
  } catch {
    return null;
  }
}

export class PluginUpdater {
  private readonly dataDir: string;
  private readonly pluginRootDir: string | null;
  private readonly runningVersion: string;
  private readonly loopbackOrigin: string | null;
  private readonly getLocale?: () => LocaleId;
  private readonly beforeMutateGate?: () => { ok: true } | { ok: false; reason: string };
  private readonly onStateChange?: () => void;

  private readonly cachePath: string;
  private readonly stagingRoot: string;
  private readonly rollbackDir: string;
  private readonly rollbackMetaPath: string;

  private checking = false;
  private updating = false;
  private latestManifest: RemoteUpdateManifest | null = null;
  private activeMirrorId: 'cloudflare-r2' | 'github-release' | 'loopback-test' | null = null;
  private lastCheckedAt: string | null = null;
  private statusMessage: string | null = null;
  private errorMessage: string | null = null;
  private bgTimer: ReturnType<typeof setTimeout> | null = null;
  private cachedInstalledVersion: string | null = null;
  private cachedRollbackMeta: RollbackMeta | null | undefined = undefined;

  constructor(options: PluginUpdaterOptions) {
    this.dataDir = path.resolve(options.dataDir);
    this.pluginRootDir =
      options.pluginRootDir !== undefined
        ? options.pluginRootDir
          ? path.resolve(options.pluginRootDir)
          : null
        : detectDefaultPluginRootDir();
    this.runningVersion = options.runningVersion ?? AMARK_VERSION;
    this.loopbackOrigin = validateLoopbackOrigin(
      options.loopbackOrigin ?? process.env.AMARK_LOOPBACK_UPDATE_ORIGIN
    );
    this.getLocale = options.getLocale;
    this.beforeMutateGate = options.beforeMutateGate;
    this.onStateChange = options.onStateChange;

    this.cachePath = path.join(this.dataDir, 'update-check-cache.json');
    this.stagingRoot = path.join(this.dataDir, 'staging');
    this.rollbackDir = path.join(this.dataDir, 'rollback', 'prev');
    this.rollbackMetaPath = path.join(this.dataDir, 'rollback', 'meta.json');

    this.loadCachedCheck();
  }

  startQuietBackgroundCheck(delayMs = 4500): void {
    if (this.bgTimer) clearTimeout(this.bgTimer);
    this.bgTimer = setTimeout(() => {
      this.bgTimer = null;
      const lastMs = this.lastCheckedAt ? Date.parse(this.lastCheckedAt) : 0;
      if (!lastMs || Date.now() - lastMs >= CHECK_CACHE_TTL_MS) {
        void this.checkForUpdates(false).catch(() => undefined);
      }
    }, delayMs);
    this.bgTimer.unref?.();
  }

  stop(): void {
    if (this.bgTimer) {
      clearTimeout(this.bgTimer);
      this.bgTimer = null;
    }
  }

  private invalidateDiskCache(): void {
    this.cachedInstalledVersion = null;
    this.cachedRollbackMeta = undefined;
  }

  private readInstalledDiskVersion(): string {
    if (this.cachedInstalledVersion !== null) return this.cachedInstalledVersion;
    if (!this.pluginRootDir) {
      this.cachedInstalledVersion = this.runningVersion;
      return this.runningVersion;
    }
    try {
      const pjPath = path.join(this.pluginRootDir, 'plugin.json');
      if (!fs.existsSync(pjPath)) {
        this.cachedInstalledVersion = this.runningVersion;
        return this.runningVersion;
      }
      const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8')) as { version?: string };
      this.cachedInstalledVersion = pj.version?.trim() || this.runningVersion;
      return this.cachedInstalledVersion;
    } catch {
      this.cachedInstalledVersion = this.runningVersion;
      return this.runningVersion;
    }
  }

  private readRollbackMeta(): RollbackMeta | null {
    if (this.cachedRollbackMeta !== undefined) return this.cachedRollbackMeta;
    try {
      if (!fs.existsSync(this.rollbackMetaPath) || !fs.existsSync(this.rollbackDir)) {
        this.cachedRollbackMeta = null;
        return null;
      }
      const meta = JSON.parse(fs.readFileSync(this.rollbackMetaPath, 'utf8')) as RollbackMeta;
      const valid =
        meta &&
        typeof meta.version === 'string' &&
        meta.version.trim().length > 0 &&
        Array.isArray(meta.files) &&
        meta.files.length > 0 &&
        meta.files.every((f) => typeof f === 'string' && isSafeRelativePluginPath(f));
      this.cachedRollbackMeta = valid ? meta : null;
      return this.cachedRollbackMeta;
    } catch {
      this.cachedRollbackMeta = null;
      return null;
    }
  }

  private loadCachedCheck(): void {
    try {
      if (!fs.existsSync(this.cachePath)) return;
      const cached = JSON.parse(fs.readFileSync(this.cachePath, 'utf8')) as CachedCheckState;
      const validated = this.parseAndValidateManifest(cached?.manifest);
      if (validated) {
        this.latestManifest = validated;
        this.activeMirrorId = cached.mirrorId ?? null;
        this.lastCheckedAt = cached.checkedAt ?? null;
      }
    } catch {
      // ignore stale cache
    }
  }

  getStatus(): PluginUpdateStatus {
    const installedVersion = this.readInstalledDiskVersion();
    const latestVersion = this.latestManifest?.version ?? null;
    const hasUpdate = Boolean(
      latestVersion && compareSemver(latestVersion, installedVersion) > 0
    );
    const pendingActivation = installedVersion !== this.runningVersion;
    const rb = this.readRollbackMeta();

    return {
      runningVersion: this.runningVersion,
      installedVersion,
      latestVersion,
      hasUpdate,
      pendingActivation,
      canRollback: Boolean(rb && this.pluginRootDir),
      rollbackVersion: rb?.version ?? null,
      checking: this.checking,
      updating: this.updating,
      mirrorId: this.activeMirrorId,
      releasedAt: this.latestManifest?.releasedAt ?? null,
      changelog: this.latestManifest?.changelog ?? [],
      lastCheckedAt: this.lastCheckedAt,
      statusMessage: this.statusMessage,
      errorMessage: this.errorMessage,
      fullReleaseUrl:
        this.latestManifest?.fullReleaseUrl ??
        (latestVersion ? `${GITHUB_REPO_URL}/releases/tag/v${latestVersion}` : null),
    };
  }

  private loc(): 'zh-CN' | 'en' | 'ja' {
    return resolveEffectiveLocale(this.getLocale?.());
  }

  private emit(): void {
    this.onStateChange?.();
  }

  private async fetchBytesWithTimeout(
    url: string,
    timeoutMs: number,
    maxBytes: number
  ): Promise<{ ok: boolean; status: number; body: Buffer }> {
    const allowedSlug = this.resolveConfiguredGitHubRepoSlug() || 'Anarcadia/Amark-antigravity-editor';
    if (!isAllowedUpdateUrl(url, this.loopbackOrigin, allowedSlug)) {
      throw new Error(`拦截非受信更新源地址：${url}`);
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          'User-Agent': `JMark-CLI-Updater/${this.runningVersion}`,
          Accept: 'application/json, application/octet-stream, */*',
        },
        redirect: 'follow',
      });
      if (res.url && !isAllowedUpdateUrl(res.url, this.loopbackOrigin, allowedSlug)) {
        ctrl.abort();
        throw new Error(`拦截非受信重定向目标地址：${res.url}`);
      }
      if (!res.ok) {
        return { ok: false, status: res.status, body: Buffer.alloc(0) };
      }

      const contentLengthHeader = res.headers.get('content-length');
      if (contentLengthHeader) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
          ctrl.abort();
          throw new Error(`响应体积超出上限（${declared} > ${maxBytes} bytes）`);
        }
      }

      if (!res.body) {
        const arrBuf = await res.arrayBuffer();
        if (arrBuf.byteLength > maxBytes) {
          throw new Error(`响应体积超出上限（${arrBuf.byteLength} > ${maxBytes} bytes）`);
        }
        return { ok: true, status: res.status, body: Buffer.from(arrBuf) };
      }

      const reader = res.body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          total += value.byteLength;
          if (total > maxBytes) {
            ctrl.abort();
            throw new Error(`流式下载超出安全上限（>${maxBytes} bytes）`);
          }
          chunks.push(Buffer.from(value));
        }
      }
      return { ok: true, status: res.status, body: Buffer.concat(chunks, total) };
    } finally {
      clearTimeout(timer);
    }
  }

  private parseAndValidateManifest(raw: unknown): RemoteUpdateManifest | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const version = typeof obj.version === 'string' ? obj.version.trim() : '';
    const bundle = obj.updateBundle as Record<string, unknown> | undefined;
    if (!version || !parseSemver(version) || !bundle || typeof bundle !== 'object') {
      return null;
    }
    const filename = typeof bundle.filename === 'string' ? bundle.filename.trim() : '';
    const sha256 = typeof bundle.sha256 === 'string' ? bundle.sha256.trim().toLowerCase() : '';
    const bytes = typeof bundle.bytes === 'number' ? bundle.bytes : 0;
    const mirrorsRaw = Array.isArray(bundle.mirrors) ? bundle.mirrors : [];

    if (
      !filename.endsWith('.tar.gz') ||
      !/^[a-f0-9]{64}$/.test(sha256) ||
      bytes <= 1024 ||
      bytes > MAX_ARCHIVE_BYTES
    ) {
      return null;
    }

    const mirrors: RemoteBundleMirror[] = [];
    for (const m of mirrorsRaw) {
      if (m && typeof m === 'object') {
        const rec = m as Record<string, unknown>;
        const id = rec.id;
        const url = typeof rec.url === 'string' ? rec.url.trim() : '';
        if (
          (id === 'cloudflare-r2' || id === 'github-release' || id === 'loopback-test') &&
          isAllowedUpdateUrl(url, this.loopbackOrigin)
        ) {
          mirrors.push({ id, url });
        }
      }
    }
    if (mirrors.length === 0) return null;

    return {
      schemaVersion: typeof obj.schemaVersion === 'number' ? obj.schemaVersion : 1,
      name: typeof obj.name === 'string' ? obj.name : 'amark',
      version,
      releasedAt: typeof obj.releasedAt === 'string' ? obj.releasedAt : new Date().toISOString(),
      changelog: Array.isArray(obj.changelog)
        ? obj.changelog.filter((x): x is string => typeof x === 'string').slice(0, 8)
        : [],
      updateBundle: { filename, bytes, sha256, mirrors },
      fullReleaseUrl: typeof obj.fullReleaseUrl === 'string' ? obj.fullReleaseUrl : undefined,
    };
  }

  private resolveConfiguredGitHubRepoSlug(): string | null {
    const envRepo = process.env.JMARK_UPDATE_REPO?.trim();
    if (envRepo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(envRepo)) {
      return envRepo;
    }
    if (this.pluginRootDir) {
      try {
        const pjPath = path.join(this.pluginRootDir, 'plugin.json');
        if (fs.existsSync(pjPath)) {
          const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8')) as { updateRepo?: string };
          const repo = pj.updateRepo?.trim();
          if (repo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
            return repo;
          }
        }
      } catch {
        // ignore malformed plugin.json
      }
    }
    return null;
  }

  private async fetchManifestFromMirrors(force: boolean): Promise<boolean> {
    const repoSlug = this.resolveConfiguredGitHubRepoSlug();
    const candidates: Array<{
      id: 'cloudflare-r2' | 'github-release' | 'loopback-test';
      url: string;
      isGitHubReleasesList?: boolean;
    }> = this.loopbackOrigin
      ? [
          { id: 'loopback-test', url: `${this.loopbackOrigin}/r2/latest.json` },
          { id: 'loopback-test', url: `${this.loopbackOrigin}/gh/latest.json` },
        ]
      : repoSlug
        ? [
            {
              id: 'github-release',
              url: `https://github.com/${repoSlug}/releases/latest/download/latest.json`,
            },
            {
              id: 'github-release',
              url: `https://api.github.com/repos/${repoSlug}/releases?per_page=5`,
              isGitHubReleasesList: true,
            },
          ]
        : [];

    if (candidates.length === 0) {
      if (force) {
        this.statusMessage =
          '尚未配置 GitHub 自动更新仓库（请在 plugin.json 的 updateRepo 或环境变量 JMARK_UPDATE_REPO 填入 owner/repo）';
      }
      return false;
    }

    let lastErr = '';
    for (const cand of candidates) {
      try {
        const res = await this.fetchBytesWithTimeout(
          cand.url,
          FETCH_TIMEOUT_MS,
          MAX_MANIFEST_BYTES
        );
        if (!res.ok) {
          lastErr = `${cand.id} HTTP ${res.status}`;
          continue;
        }
        const json = JSON.parse(res.body.toString('utf8')) as unknown;

        let manifest: RemoteUpdateManifest | null = null;
        if (cand.isGitHubReleasesList && Array.isArray(json)) {
          for (const rel of json) {
            const assets = Array.isArray((rel as { assets?: unknown[] })?.assets)
              ? (rel as { assets: Array<{ name?: string; browser_download_url?: string }> }).assets
              : [];
            const latestAsset = assets.find((a) => a.name === 'latest.json');
            if (latestAsset?.browser_download_url) {
              const assetRes = await this.fetchBytesWithTimeout(
                latestAsset.browser_download_url,
                FETCH_TIMEOUT_MS,
                MAX_MANIFEST_BYTES
              );
              if (assetRes.ok) {
                manifest = this.parseAndValidateManifest(
                  JSON.parse(assetRes.body.toString('utf8'))
                );
                if (manifest) break;
              }
            }
          }
        } else {
          manifest = this.parseAndValidateManifest(json);
        }

        if (manifest) {
          this.latestManifest = manifest;
          this.activeMirrorId = cand.id;
          this.lastCheckedAt = new Date().toISOString();
          const installed = this.readInstalledDiskVersion();
          const hasNew = compareSemver(manifest.version, installed) > 0;
          if (force) {
            const l = this.loc();
            if (l === 'en') {
              const srcLabel =
                cand.id === 'cloudflare-r2'
                  ? 'Cloudflare R2'
                  : cand.id === 'github-release'
                    ? 'GitHub Releases'
                    : 'Loopback Test';
              this.statusMessage = hasNew
                ? `New version v${manifest.version} found (via ${srcLabel})`
                : `Already up to date (v${installed})`;
            } else if (l === 'ja') {
              const srcLabel =
                cand.id === 'cloudflare-r2'
                  ? 'Cloudflare R2 高速ミラー'
                  : cand.id === 'github-release'
                    ? 'GitHub Releases'
                    : 'ローカル検証ソース';
              this.statusMessage = hasNew
                ? `新バージョン v${manifest.version} が見つかりました（取得元：${srcLabel}）`
                : `最新バージョンです（v${installed}）`;
            } else {
              this.statusMessage = hasNew
                ? `发现新版本 v${manifest.version}（来源：${cand.id === 'cloudflare-r2' ? 'Cloudflare R2 高速源' : cand.id === 'github-release' ? 'GitHub Releases' : '本地测试源'}）`
                : `当前已是最新版本（v${installed}）`;
            }
          } else {
            this.statusMessage = null;
          }

          const cachePayload: CachedCheckState = {
            checkedAt: this.lastCheckedAt,
            mirrorId: cand.id,
            manifest,
          };
          writeBufferAtomicCrossPlatform(
            this.cachePath,
            Buffer.from(JSON.stringify(cachePayload, null, 2), 'utf8')
          );
          return true;
        }
        lastErr = `${cand.id} 清单格式无效`;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }

    if (force) {
      const l = this.loc();
      this.errorMessage =
        l === 'en'
          ? `Update check failed (both mirrors unreachable: ${lastErr || 'timeout'})`
          : l === 'ja'
            ? `更新の確認に失敗しました（両ミラーへ接続できません：${lastErr || 'タイムアウト'}）`
            : `检查更新失败（双源均暂不可达：${lastErr || '网络超时'}）`;
      this.statusMessage = null;
    }
    return false;
  }

  async checkForUpdates(force = true): Promise<PluginUpdateStatus> {
    if (this.checking || this.updating) {
      return this.getStatus();
    }

    if (!force && this.latestManifest && this.lastCheckedAt) {
      const age = Date.now() - Date.parse(this.lastCheckedAt);
      if (age >= 0 && age < CHECK_CACHE_TTL_MS) {
        return this.getStatus();
      }
    }

    this.checking = true;
    this.errorMessage = null;
    if (force) {
      const l = this.loc();
      this.statusMessage =
        l === 'en'
          ? 'Checking R2 & GitHub mirrors for updates…'
          : l === 'ja'
            ? 'R2 と GitHub ミラーから最新バージョンを確認中…'
            : '正在连接双源镜像检查最新版本…';
    }
    this.emit();

    try {
      await this.fetchManifestFromMirrors(force);
      return this.getStatus();
    } finally {
      this.checking = false;
      this.emit();
    }
  }

  async installLatestUpdate(): Promise<PluginUpdateStatus> {
    if (this.updating || this.checking) return this.getStatus();
    if (!this.pluginRootDir) {
      const l = this.loc();
      this.errorMessage =
        l === 'en'
          ? 'Running from source repository; self-overwrite skipped (use one-click update inside installed plugin only)'
          : l === 'ja'
            ? 'ソース開発ディレクトリで実行中のため自己上書きをスキップしました（インストール済みプラグインでのみ実行可能）'
            : '当前运行在源码开发目录，已自动跳过自覆盖（请仅在已安装插件目录下使用一键升级）';
      this.emit();
      return this.getStatus();
    }

    // 1. Writer-safety gate: flush dirty buffers & block if unresolved conflict or AI proposal exists
    if (this.beforeMutateGate) {
      const gate = this.beforeMutateGate();
      if (!gate.ok) {
        this.errorMessage = gate.reason;
        this.statusMessage = null;
        this.emit();
        return this.getStatus();
      }
    }

    // Acquire concurrency lock synchronously BEFORE any `await` (`P1-7`)!
    this.updating = true;
    this.errorMessage = null;
    this.emit();

    let stageDir = '';
    try {
      if (!this.latestManifest) {
        await this.fetchManifestFromMirrors(true);
      }
      const manifest = this.latestManifest;
      if (!manifest) {
        this.errorMessage = this.errorMessage ?? '未能获取到有效的远程更新清单';
        return this.getStatus();
      }

      const prevInstalledVersion = this.readInstalledDiskVersion();
      if (compareSemver(manifest.version, prevInstalledVersion) <= 0) {
        this.statusMessage = `当前已安装 v${prevInstalledVersion}，无需重复升级`;
        this.errorMessage = null;
        return this.getStatus();
      }

      const l = this.loc();
      this.statusMessage =
        l === 'en'
          ? `Downloading v${manifest.version} & verifying SHA-256…`
          : l === 'ja'
            ? `v${manifest.version} パッケージをダウンロードして SHA-256 を検証中…`
            : `正在下载 v${manifest.version} 更新包并校验 SHA-256…`;
      this.emit();

      stageDir = path.join(this.stagingRoot, `v${manifest.version}-${Date.now()}`);

      // 2. Download archive trying mirrors in order (R2 -> GitHub Release) with streaming byte limit & full body timeout
      let archiveBuf: Buffer | null = null;
      let usedMirror: 'cloudflare-r2' | 'github-release' | 'loopback-test' | null = null;
      let dlErr = '';

      for (const mirror of manifest.updateBundle.mirrors) {
        try {
          const res = await this.fetchBytesWithTimeout(
            mirror.url,
            DOWNLOAD_TIMEOUT_MS,
            MAX_ARCHIVE_BYTES
          );
          if (!res.ok) {
            dlErr = `${mirror.id} HTTP ${res.status}`;
            continue;
          }
          const buf = res.body;
          if (buf.byteLength !== manifest.updateBundle.bytes) {
            dlErr = `${mirror.id} 字节长度不匹配（期望 ${manifest.updateBundle.bytes}，实际 ${buf.byteLength}）`;
            continue;
          }
          const actualSha = sha256Buffer(buf);
          if (actualSha !== manifest.updateBundle.sha256) {
            dlErr = `${mirror.id} SHA-256 校验失败，已拒绝安装以防篡改`;
            continue;
          }
          archiveBuf = buf;
          usedMirror = mirror.id;
          break;
        } catch (err) {
          dlErr = err instanceof Error ? err.message : String(err);
        }
      }

      if (!archiveBuf || !usedMirror) {
        throw new Error(`下载或校验更新包失败：${dlErr || '所有镜像均失败'}`);
      }

      // 3. Extract `.tar.gz` in memory into staging directory and validate all required files
      const extractedFiles = extractPluginTarGzToDir(archiveBuf, stageDir);
      for (const reqRel of REQUIRED_PLUGIN_FILES) {
        const checkPath = path.join(stageDir, ...reqRel.split('/'));
        if (!fs.existsSync(checkPath) || fs.statSync(checkPath).size === 0) {
          throw new Error(`更新包缺少核心文件：${reqRel}`);
        }
      }

      const oldServerSha = sha256FileIfExists(path.join(this.pluginRootDir, 'bin', 'server.mjs'));
      const newServerSha = sha256FileIfExists(path.join(stageDir, 'bin', 'server.mjs'));
      const oldMcpCfgSha = sha256FileIfExists(path.join(this.pluginRootDir, 'mcp_config.json'));
      const newMcpCfgSha = sha256FileIfExists(path.join(stageDir, 'mcp_config.json'));

      // 4. Snapshot current installed files into `${PLUGIN_DATA}/rollback/prev/`
      const currentRelFiles = collectFilesRecursively(this.pluginRootDir);
      fs.rmSync(this.rollbackDir, { recursive: true, force: true });
      fs.mkdirSync(this.rollbackDir, { recursive: true });
      for (const rel of currentRelFiles) {
        const src = path.join(this.pluginRootDir, ...rel.split('/'));
        const dst = path.join(this.rollbackDir, ...rel.split('/'));
        writeBufferAtomicCrossPlatform(dst, fs.readFileSync(src));
      }
      const rbMeta: RollbackMeta = {
        version: prevInstalledVersion,
        backedUpAt: new Date().toISOString(),
        files: currentRelFiles,
      };
      writeBufferAtomicCrossPlatform(
        this.rollbackMetaPath,
        Buffer.from(JSON.stringify(rbMeta, null, 2), 'utf8')
      );

      // 5. Per-file in-place overwrite inside `pluginRootDir` (Windows `cwd` handle-lock safe!)
      const newFileSet = new Set(extractedFiles);
      try {
        for (const rel of extractedFiles) {
          const stagedFile = path.join(stageDir, ...rel.split('/'));
          const targetFile = path.join(this.pluginRootDir, ...rel.split('/'));
          writeBufferAtomicCrossPlatform(targetFile, fs.readFileSync(stagedFile));
        }
        // Clean up files from previous version that were removed in the new bundle
        for (const oldRel of currentRelFiles) {
          if (!newFileSet.has(oldRel)) {
            const obsoleteFile = path.join(this.pluginRootDir, ...oldRel.split('/'));
            try {
              fs.unlinkSync(obsoleteFile);
            } catch {
              // ignore if already gone
            }
          }
        }
      } catch (writeErr) {
        // Automatic instant rollback from backup on partial write failure!
        for (const rel of currentRelFiles) {
          const backupFile = path.join(this.rollbackDir, ...rel.split('/'));
          const targetFile = path.join(this.pluginRootDir, ...rel.split('/'));
          try {
            writeBufferAtomicCrossPlatform(targetFile, fs.readFileSync(backupFile));
          } catch {
            // best effort restore
          }
        }
        throw writeErr;
      }

      this.invalidateDiskCache();
      this.activeMirrorId = usedMirror;
      const backendChanged = oldServerSha !== newServerSha || oldMcpCfgSha !== newMcpCfgSha;
      const doneLoc = this.loc();
      if (doneLoc === 'en') {
        this.statusMessage = backendChanged
          ? `✅ Hot-updated to v${manifest.version}! UI & Hooks are ready; click Restart on the Plugins page (or next app launch) to activate the new backend.`
          : `✅ Hot-updated to v${manifest.version}! Close and reopen the Amark side pane to use the new version (no app restart needed).`;
      } else if (doneLoc === 'ja') {
        this.statusMessage = backendChanged
          ? `✅ v${manifest.version} へのホットアップデートが完了しました！UI と Hook は即時反映済みです（バックエンド更新を含むため、プラグイン管理画面の Restart または次回起動で完全反映されます）。`
          : `✅ v${manifest.version} へのホットアップデートが完了しました！右側の Amark ペインを一度閉じて開き直すと新バージョンが反映されます（アプリ再起動不要）。`;
      } else {
        this.statusMessage = backendChanged
          ? `✅ 已热升级至 v${manifest.version}！前端与 Hook 已即时就绪；本次含后端更新，在插件管理页点一次 Restart（或下次启动软件）即完整生效。`
          : `✅ 已热升级至 v${manifest.version}！关闭并重新点开右侧 Amark 面板即可体验新版（无需重启软件）。`;
      }
      this.errorMessage = null;
      return this.getStatus();
    } catch (err) {
      this.invalidateDiskCache();
      this.errorMessage = err instanceof Error ? err.message : String(err);
      this.statusMessage = null;
      return this.getStatus();
    } finally {
      if (stageDir) {
        try {
          fs.rmSync(stageDir, { recursive: true, force: true });
        } catch {
          // ignore staging cleanup
        }
      }
      this.updating = false;
      this.emit();
    }
  }

  async rollbackToPrevious(): Promise<PluginUpdateStatus> {
    if (this.updating || this.checking) return this.getStatus();
    if (!this.pluginRootDir) {
      this.errorMessage = '当前运行在源码开发目录，无法执行插件目录回滚';
      this.emit();
      return this.getStatus();
    }

    const rbMeta = this.readRollbackMeta();
    if (!rbMeta) {
      this.errorMessage = '未找到可回滚的上一版本备份';
      this.emit();
      return this.getStatus();
    }

    if (this.beforeMutateGate) {
      const gate = this.beforeMutateGate();
      if (!gate.ok) {
        this.errorMessage = gate.reason;
        this.statusMessage = null;
        this.emit();
        return this.getStatus();
      }
    }

    this.updating = true;
    this.errorMessage = null;
    this.statusMessage = `正在回滚至 v${rbMeta.version}…`;
    this.emit();

    try {
      const keepSet = new Set(rbMeta.files);
      const currentRelFiles = collectFilesRecursively(this.pluginRootDir);
      for (const rel of rbMeta.files) {
        const src = path.join(this.rollbackDir, ...rel.split('/'));
        const dst = path.join(this.pluginRootDir, ...rel.split('/'));
        if (fs.existsSync(src)) {
          writeBufferAtomicCrossPlatform(dst, fs.readFileSync(src));
        }
      }
      for (const curRel of currentRelFiles) {
        if (!keepSet.has(curRel)) {
          try {
            fs.unlinkSync(path.join(this.pluginRootDir, ...curRel.split('/')));
          } catch {
            // ignore
          }
        }
      }
      this.invalidateDiskCache();
      const l = this.loc();
      this.statusMessage =
        l === 'en'
          ? `↩️ Rolled back to v${rbMeta.version} (reopen pane or click Restart on the Plugins page to restore previous process).`
          : l === 'ja'
            ? `↩️ 前バージョン v${rbMeta.version} に復元しました（ペインを開き直すかプラグイン画面で Restart を押すと旧プロセスに戻ります）。`
            : `↩️ 已回滚至上一版本 v${rbMeta.version}（重开面板或在插件页点 Restart 即可恢复旧版进程）。`;
      this.errorMessage = null;
      return this.getStatus();
    } catch (err) {
      this.invalidateDiskCache();
      this.errorMessage = `回滚失败：${err instanceof Error ? err.message : String(err)}`;
      this.statusMessage = null;
      return this.getStatus();
    } finally {
      this.updating = false;
      this.emit();
    }
  }
}
