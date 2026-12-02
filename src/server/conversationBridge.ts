import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  atomicWriteFileSyncCrossPlatform,
  isInternalPluginOrHiddenDirPlatform,
  isSameFsPath,
  isWithinRootPlatform,
  normalizeCanonicalPath,
  pathComparisonKey,
} from './fsPlatform.js';
import type { StartConversationResult, WorkspaceProjectPreview } from '../shared/protocol.js';

const BRIDGE_FILE_NAME = 'ls_bridge.json';
const PROJECTS_FILE_NAME = 'projects.json';
const BRIDGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const LIST_SYNC_COOLDOWN_MS = 60 * 1000;
const RPC_TIMEOUT_MS = 8000;
const MAX_RPC_BODY_BYTES = 1024 * 1024;
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export interface LsBridgeRecord {
  lsAddress: string;
  csrfToken: string;
  updatedAt: string;
}

export interface ProjectIndexEntry {
  workspaceRoot: string;
  projectId: string;
  updatedAt: string;
}

interface PersistedProjectsFile {
  entries?: Record<string, ProjectIndexEntry>;
}

interface SessionRecordLite {
  conversationId?: string;
  workspaceRoot?: string;
  projectId?: string;
  updatedAt?: string;
}

export interface ParsedLoopbackEndpoint {
  hostname: string;
  connectHost: string;
  port: number;
  rawAddress: string;
}

export function parseLoopbackLsAddress(raw: string | undefined | null): ParsedLoopbackEndpoint | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    return null;
  }

  if (u.protocol !== 'http:' || u.username || u.password) return null;
  if (u.pathname && u.pathname !== '/') return null;

  const hostLower = u.hostname.toLowerCase();
  const isLoopback =
    hostLower === 'localhost' ||
    hostLower === '127.0.0.1' ||
    hostLower === '[::1]' ||
    hostLower === '::1';
  if (!isLoopback) return null;

  const port = Number(u.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const connectHost = hostLower === '[::1]' || hostLower === '::1' ? '::1' : '127.0.0.1';
  return {
    hostname: u.hostname,
    connectHost,
    port,
    rawAddress: `${u.hostname}:${port}`,
  };
}

export function persistHookLsBridge(
  dataDir: string,
  env: NodeJS.ProcessEnv,
  resolvedWorkspaceRoot?: string,
  projectIdFromEnv?: string
): void {
  const rawAddr = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const rawToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  const parsed = parseLoopbackLsAddress(rawAddr);

  if (parsed && rawToken && rawToken.length >= 8 && rawToken.length <= 512) {
    const bridgePath = path.join(dataDir, BRIDGE_FILE_NAME);
    let existing: LsBridgeRecord | null = null;
    try {
      if (fs.existsSync(bridgePath)) {
        existing = JSON.parse(fs.readFileSync(bridgePath, 'utf8')) as LsBridgeRecord;
      }
    } catch {
      existing = null;
    }

    if (
      !existing ||
      existing.lsAddress !== parsed.rawAddress ||
      existing.csrfToken !== rawToken
    ) {
      const payload: LsBridgeRecord = {
        lsAddress: parsed.rawAddress,
        csrfToken: rawToken,
        updatedAt: new Date().toISOString(),
      };
      atomicWriteFileSyncCrossPlatform(bridgePath, JSON.stringify(payload, null, 2));
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(bridgePath, 0o600);
        } catch {
          // ignore chmod failures on restricted filesystems
        }
      }
    }
  }

  const cleanPid = (projectIdFromEnv ?? env.ANTIGRAVITY_PROJECT_ID ?? '').trim();
  if (
    resolvedWorkspaceRoot &&
    cleanPid &&
    SAFE_ID_RE.test(cleanPid) &&
    !isInternalPluginOrHiddenDirPlatform(resolvedWorkspaceRoot)
  ) {
    upsertProjectMappingOnDisk(dataDir, resolvedWorkspaceRoot, cleanPid);
  }
}

export function upsertProjectMappingOnDisk(
  dataDir: string,
  workspaceRoot: string,
  projectId: string
): void {
  if (!workspaceRoot || !projectId || !SAFE_ID_RE.test(projectId)) return;
  const canonWs = normalizeCanonicalPath(workspaceRoot);
  if (isInternalPluginOrHiddenDirPlatform(canonWs)) return;

  const projectsPath = path.join(dataDir, PROJECTS_FILE_NAME);
  let fileObj: PersistedProjectsFile = { entries: {} };
  try {
    if (fs.existsSync(projectsPath)) {
      fileObj = JSON.parse(fs.readFileSync(projectsPath, 'utf8')) as PersistedProjectsFile;
    }
  } catch {
    fileObj = { entries: {} };
  }
  const entries = fileObj.entries && typeof fileObj.entries === 'object' ? fileObj.entries : {};
  const key = pathComparisonKey(canonWs);
  const prev = entries[key];
  if (prev && prev.projectId === projectId && isSameFsPath(prev.workspaceRoot, canonWs)) {
    return;
  }
  entries[key] = {
    workspaceRoot: canonWs,
    projectId,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteFileSyncCrossPlatform(projectsPath, JSON.stringify({ entries }, null, 2));
}

export interface ConversationBridgeOptions {
  dataDir: string;
  sessionsDir: string;
  env?: NodeJS.ProcessEnv;
}

interface ResolvedConnection {
  endpoint: ParsedLoopbackEndpoint;
  csrfToken: string;
  source: 'server_env' | 'hook_bridge';
  updatedAtMs: number;
}

const BRIDGE_MEM_CACHE_MS = 2500;
const LOCAL_INDEX_RELOAD_MS = 10_000;

export class ConversationBridge {
  private readonly dataDir: string;
  private readonly sessionsDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly bootTimeMs = Date.now();
  private invalidatedServerEnvKey = '';
  private cachedHookBridge: {
    checkedAt: number;
    conn: ResolvedConnection | null;
  } | null = null;
  private projectMap = new Map<string, ProjectIndexEntry>();
  private knownSessionWorkspaces = new Map<string, string>();
  private sessionFileMtimeCache = new Map<string, number>();
  private lastDiskLoadMs = 0;
  private lastLsSyncMs = 0;
  private syncInFlight: Promise<void> | null = null;

  constructor(opts: ConversationBridgeOptions) {
    this.dataDir = opts.dataDir;
    this.sessionsDir = opts.sessionsDir;
    this.env = opts.env ?? process.env;
    this.reloadLocalIndexesSync();
  }

  private readHookBridgeConnection(forceDisk = false): ResolvedConnection | null {
    const now = Date.now();
    if (
      !forceDisk &&
      this.cachedHookBridge &&
      now - this.cachedHookBridge.checkedAt < BRIDGE_MEM_CACHE_MS
    ) {
      return this.cachedHookBridge.conn;
    }

    const bridgePath = path.join(this.dataDir, BRIDGE_FILE_NAME);
    let conn: ResolvedConnection | null = null;
    try {
      if (fs.existsSync(bridgePath)) {
        const rec = JSON.parse(fs.readFileSync(bridgePath, 'utf8')) as LsBridgeRecord;
        const parsedTs = rec.updatedAt ? Date.parse(rec.updatedAt) : NaN;
        const ageMs = Number.isFinite(parsedTs) ? now - parsedTs : Infinity;
        if (ageMs >= -5000 && ageMs <= BRIDGE_MAX_AGE_MS) {
          const parsed = parseLoopbackLsAddress(rec.lsAddress);
          const token = rec.csrfToken?.trim();
          if (parsed && token) {
            conn = {
              endpoint: parsed,
              csrfToken: token,
              source: 'hook_bridge',
              updatedAtMs: parsedTs,
            };
          }
        }
      }
    } catch {
      conn = null;
    }

    this.cachedHookBridge = { checkedAt: now, conn };
    return conn;
  }

  private resolveCandidateConnections(forceDisk = false): ResolvedConnection[] {
    const candidates: ResolvedConnection[] = [];
    const envAddr = parseLoopbackLsAddress(this.env.ANTIGRAVITY_LS_ADDRESS);
    const envToken = this.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
    const envConn: ResolvedConnection | null =
      envAddr &&
      envToken &&
      `${envAddr.rawAddress}|${envToken}` !== this.invalidatedServerEnvKey
        ? {
            endpoint: envAddr,
            csrfToken: envToken,
            source: 'server_env',
            updatedAtMs: this.bootTimeMs,
          }
        : null;

    const hookConn = this.readHookBridgeConnection(forceDisk);

    // If Hook wrote fresher LS credentials after this MCP server booted (e.g. LS restarted),
    // prefer `hook_bridge` first while keeping `server_env` as secondary fallback!
    if (hookConn && envConn) {
      const sameTarget =
        hookConn.endpoint.rawAddress === envConn.endpoint.rawAddress &&
        hookConn.csrfToken === envConn.csrfToken;
      if (sameTarget) {
        candidates.push(envConn);
      } else if (hookConn.updatedAtMs >= this.bootTimeMs) {
        candidates.push(hookConn, envConn);
      } else {
        candidates.push(envConn, hookConn);
      }
    } else if (envConn) {
      candidates.push(envConn);
    } else if (hookConn) {
      candidates.push(hookConn);
    }

    return candidates;
  }

  private resolveConnection(): ResolvedConnection | null {
    return this.resolveCandidateConnections(false)[0] ?? null;
  }

  getBridgeDiagnostics(): {
    ready: boolean;
    source: 'server_env' | 'hook_bridge' | 'none';
    knownProjectsCount: number;
  } {
    this.reloadLocalIndexesIfStale();
    const conn = this.resolveConnection();
    return {
      ready: Boolean(conn),
      source: conn ? conn.source : 'none',
      knownProjectsCount: this.projectMap.size,
    };
  }

  isBridgeReady(): boolean {
    return Boolean(this.resolveConnection());
  }

  isWithinKnownWorkspace(filePath: string): boolean {
    this.reloadLocalIndexesIfStale();
    const canon = normalizeCanonicalPath(filePath);
    for (const entry of this.projectMap.values()) {
      if (isWithinRootPlatform(canon, entry.workspaceRoot)) return true;
    }
    for (const ws of this.knownSessionWorkspaces.values()) {
      if (isWithinRootPlatform(canon, ws)) return true;
    }
    return false;
  }

  getKnownWorkspaceRoots(): string[] {
    this.reloadLocalIndexesIfStale();
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (dir: string) => {
      if (!dir) return;
      const canon = normalizeCanonicalPath(dir);
      const key = pathComparisonKey(canon);
      if (!seen.has(key)) {
        seen.add(key);
        out.push(canon);
      }
    };
    for (const entry of this.projectMap.values()) {
      add(entry.workspaceRoot);
    }
    for (const ws of this.knownSessionWorkspaces.values()) {
      add(ws);
    }
    return out;
  }

  private reloadLocalIndexesIfStale(): void {
    if (Date.now() - this.lastDiskLoadMs < LOCAL_INDEX_RELOAD_MS) return;
    this.reloadLocalIndexesSync();
  }

  reloadLocalIndexesSync(): void {
    this.lastDiskLoadMs = Date.now();
    const projectsPath = path.join(this.dataDir, PROJECTS_FILE_NAME);
    try {
      if (fs.existsSync(projectsPath)) {
        const parsed = JSON.parse(fs.readFileSync(projectsPath, 'utf8')) as PersistedProjectsFile;
        if (parsed.entries && typeof parsed.entries === 'object') {
          for (const entry of Object.values(parsed.entries)) {
            if (entry?.workspaceRoot && entry?.projectId && SAFE_ID_RE.test(entry.projectId)) {
              const canon = normalizeCanonicalPath(entry.workspaceRoot);
              this.projectMap.set(pathComparisonKey(canon), {
                workspaceRoot: canon,
                projectId: entry.projectId,
                updatedAt: entry.updatedAt || new Date().toISOString(),
              });
              this.knownSessionWorkspaces.set(pathComparisonKey(canon), canon);
            }
          }
        }
      }
    } catch {
      // ignore malformed projects.json
    }

    try {
      if (fs.existsSync(this.sessionsDir)) {
        for (const name of fs.readdirSync(this.sessionsDir)) {
          if (
            !name.endsWith('.json') ||
            name.startsWith('_') ||
            name.endsWith('.preload.json') ||
            name.endsWith('.turn1_handoff.json') ||
            name.endsWith('.consumed.json')
          ) {
            continue;
          }
          const fullSessionFile = path.join(this.sessionsDir, name);
          try {
            const st = fs.statSync(fullSessionFile);
            if (this.sessionFileMtimeCache.get(name) === st.mtimeMs) {
              continue;
            }
            this.sessionFileMtimeCache.set(name, st.mtimeMs);
            const rec = JSON.parse(fs.readFileSync(fullSessionFile, 'utf8')) as SessionRecordLite;
            if (rec.workspaceRoot && !isInternalPluginOrHiddenDirPlatform(rec.workspaceRoot)) {
              const canon = normalizeCanonicalPath(rec.workspaceRoot);
              const key = pathComparisonKey(canon);
              this.knownSessionWorkspaces.set(key, canon);
              if (rec.projectId && SAFE_ID_RE.test(rec.projectId) && !this.projectMap.has(key)) {
                this.projectMap.set(key, {
                  workspaceRoot: canon,
                  projectId: rec.projectId,
                  updatedAt: rec.updatedAt || new Date().toISOString(),
                });
              }
            }
          } catch {
            // ignore single bad session file
          }
        }
      }
    } catch {
      // ignore missing sessionsDir
    }
  }

  private markConnectionDead(conn: ResolvedConnection): void {
    if (conn.source === 'server_env') {
      this.invalidatedServerEnvKey = `${conn.endpoint.rawAddress}|${conn.csrfToken}`;
      return;
    }
    this.invalidateStaleBridgeFile(conn.csrfToken);
  }

  private async callConversationServiceWithFailover<T>(
    method: string,
    body: Record<string, unknown>
  ): Promise<T> {
    const initial = this.resolveCandidateConnections(false);
    if (initial.length === 0) {
      throw new Error('Antigravity ConversationService endpoint is not available yet.');
    }

    try {
      return await this.callConversationServiceOnce<T>(initial[0], method, body);
    } catch (firstErr) {
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      const code = (firstErr as NodeJS.ErrnoException | undefined)?.code;
      const isAuthOrDeadPort =
        code === 'ECONNREFUSED' ||
        code === 'ECONNRESET' ||
        /\bHTTP (?:401|403)\b/.test(msg);

      if (!isAuthOrDeadPort) {
        throw firstErr;
      }

      this.markConnectionDead(initial[0]);
      const freshCandidates = this.resolveCandidateConnections(true).filter(
        (c) =>
          c.endpoint.rawAddress !== initial[0].endpoint.rawAddress ||
          c.csrfToken !== initial[0].csrfToken
      );
      if (freshCandidates.length === 0) {
        throw firstErr;
      }
      return this.callConversationServiceOnce<T>(freshCandidates[0], method, body);
    }
  }

  private async callConversationServiceOnce<T>(
    conn: ResolvedConnection,
    method: string,
    body: Record<string, unknown>
  ): Promise<T> {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    return new Promise<T>((resolve, reject) => {
      const req = http.request(
        {
          host: conn.endpoint.connectHost,
          port: conn.endpoint.port,
          path: `/product.v1.ConversationService/${method}`,
          method: 'POST',
          timeout: RPC_TIMEOUT_MS,
          headers: {
            Host: conn.endpoint.rawAddress,
            'Content-Type': 'application/json',
            'Content-Length': String(payload.length),
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': conn.csrfToken,
            'x-codeium-csrf-token': conn.csrfToken,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > MAX_RPC_BODY_BYTES) {
              req.destroy(new Error('ConversationService response exceeded 1MB limit'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              reject(
                new Error(
                  `ConversationService/${method} failed (HTTP ${status}): ${text.slice(0, 240)}`
                )
              );
              return;
            }
            try {
              resolve((text ? JSON.parse(text) : {}) as T);
            } catch (err) {
              reject(
                new Error(
                  `Invalid JSON from ConversationService/${method}: ${
                    err instanceof Error ? err.message : String(err)
                  }`
                )
              );
            }
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error(`ConversationService/${method} timed out`));
      });
      req.on('error', (err) => {
        reject(err);
      });
      req.write(payload);
      req.end();
    });
  }

  private invalidateStaleBridgeFile(expectedToken: string): void {
    this.cachedHookBridge = null;
    const bridgePath = path.join(this.dataDir, BRIDGE_FILE_NAME);
    try {
      if (!fs.existsSync(bridgePath)) return;
      const cur = JSON.parse(fs.readFileSync(bridgePath, 'utf8')) as LsBridgeRecord;
      if (cur.csrfToken?.trim() === expectedToken) {
        fs.unlinkSync(bridgePath);
      }
    } catch {
      // ignore
    }
  }

  async syncProjectsFromLanguageServer(force = false): Promise<void> {
    if (this.resolveCandidateConnections(false).length === 0) return;
    const now = Date.now();
    if (!force && now - this.lastLsSyncMs < LIST_SYNC_COOLDOWN_MS) return;
    if (this.syncInFlight) {
      await this.syncInFlight;
      return;
    }

    this.syncInFlight = (async () => {
      try {
        this.reloadLocalIndexesSync();
        const resp = await this.callConversationServiceWithFailover<{
          conversations?: Array<{
            id?: string;
            metadata?: { projectId?: string };
          }>;
        }>('ListConversations', { pageSize: 100, includeArchived: false });

        const list = Array.isArray(resp.conversations) ? resp.conversations : [];
        let changed = false;
        const deltaEntries: Record<string, ProjectIndexEntry> = {};

        for (const item of list) {
          const cid = item.id?.trim();
          const pid = item.metadata?.projectId?.trim();
          if (!cid || !pid || !SAFE_ID_RE.test(cid) || !SAFE_ID_RE.test(pid)) continue;
          const sessionPath = path.join(this.sessionsDir, `${cid}.json`);
          if (!fs.existsSync(sessionPath)) continue;
          try {
            const srec = JSON.parse(fs.readFileSync(sessionPath, 'utf8')) as SessionRecordLite;
            if (!srec.workspaceRoot || isInternalPluginOrHiddenDirPlatform(srec.workspaceRoot)) {
              continue;
            }
            const canonWs = normalizeCanonicalPath(srec.workspaceRoot);
            const key = pathComparisonKey(canonWs);
            this.knownSessionWorkspaces.set(key, canonWs);
            const existing = this.projectMap.get(key);
            if (!existing || existing.projectId !== pid) {
              const next: ProjectIndexEntry = {
                workspaceRoot: canonWs,
                projectId: pid,
                updatedAt: new Date().toISOString(),
              };
              this.projectMap.set(key, next);
              deltaEntries[key] = next;
              changed = true;
            }
          } catch {
            // ignore
          }
        }

        if (changed) {
          const projectsPath = path.join(this.dataDir, PROJECTS_FILE_NAME);
          let mergedEntries: Record<string, ProjectIndexEntry> = {};
          try {
            if (fs.existsSync(projectsPath)) {
              const diskObj = JSON.parse(
                fs.readFileSync(projectsPath, 'utf8')
              ) as PersistedProjectsFile;
              if (diskObj.entries && typeof diskObj.entries === 'object') {
                mergedEntries = { ...diskObj.entries };
              }
            }
          } catch {
            mergedEntries = {};
          }
          for (const [k, v] of this.projectMap.entries()) {
            if (!mergedEntries[k]) mergedEntries[k] = v;
          }
          for (const [k, v] of Object.entries(deltaEntries)) {
            mergedEntries[k] = v;
          }
          atomicWriteFileSyncCrossPlatform(
            projectsPath,
            JSON.stringify({ entries: mergedEntries }, null, 2)
          );
        }
      } catch {
        // Non-fatal: bridge may be offline or sandboxed
      } finally {
        this.lastLsSyncMs = Date.now();
        this.syncInFlight = null;
      }
    })();

    await this.syncInFlight;
  }

  /**
   * Synchronous fast lookup for DocumentSnapshot rendering (zero network IO).
   */
  resolveWorkspaceSync(
    filePath: string,
    currentSessionWorkspace: string,
    isArtifactFile = false
  ): WorkspaceProjectPreview {
    this.reloadLocalIndexesIfStale();
    const bridgeReady = this.isBridgeReady();
    const canonSessionWs = normalizeCanonicalPath(currentSessionWorkspace);

    if (isArtifactFile || !filePath || filePath.startsWith('antigravity-file://')) {
      const sessKey = pathComparisonKey(canonSessionWs);
      const sessProj = this.projectMap.get(sessKey)?.projectId ?? null;
      return {
        filePath,
        workspaceRoot: canonSessionWs,
        workspaceName: path.basename(canonSessionWs) || canonSessionWs,
        projectId: sessProj,
        isCrossWorkspace: false,
        bridgeReady,
      };
    }

    const canonFile = normalizeCanonicalPath(filePath);
    let bestWs = '';
    let bestProjectId: string | null = null;

    // 1. Longest-prefix match among workspaces with known `projectId`
    let ancestorProjectId: string | null = null;
    for (const entry of this.projectMap.values()) {
      if (isWithinRootPlatform(canonFile, entry.workspaceRoot)) {
        if (entry.workspaceRoot.length > bestWs.length) {
          bestWs = entry.workspaceRoot;
          bestProjectId = entry.projectId;
          ancestorProjectId = entry.projectId;
        }
      }
    }

    // 2. Check known session workspaces: if a strictly deeper sub-workspace exists without a
    //    synced projectId yet, set `bestProjectId = null` until LS sync has run so `resolveWorkspaceAsync`
    //    queries `ListConversations` to discover the sub-workspace's own `projectId`!
    for (const ws of this.knownSessionWorkspaces.values()) {
      if (isWithinRootPlatform(canonFile, ws) && ws.length > bestWs.length) {
        bestWs = ws;
        const exactPid = this.projectMap.get(pathComparisonKey(ws))?.projectId ?? null;
        bestProjectId = exactPid ?? (this.lastLsSyncMs > 0 ? ancestorProjectId : null);
      }
    }

    // 3. Check current session workspace
    if (!bestWs && isWithinRootPlatform(canonFile, canonSessionWs)) {
      bestWs = canonSessionWs;
      bestProjectId = this.projectMap.get(pathComparisonKey(canonSessionWs))?.projectId ?? null;
    }

    // 4. Infer nearest git/AGENTS.md workspace root for external standalone files
    if (!bestWs) {
      bestWs = inferNearestWorkspaceDir(canonFile);
      bestProjectId = this.projectMap.get(pathComparisonKey(bestWs))?.projectId ?? null;
    }

    const isCrossWorkspace =
      !isWithinRootPlatform(canonFile, canonSessionWs) ||
      (Boolean(bestWs) && pathComparisonKey(bestWs) !== pathComparisonKey(canonSessionWs));
    return {
      filePath: canonFile,
      workspaceRoot: bestWs,
      workspaceName: path.basename(bestWs) || bestWs,
      projectId: bestProjectId,
      isCrossWorkspace,
      bridgeReady,
    };
  }

  /**
   * Async lookup that refreshes `ListConversations` / `GetConversation` if `projectId` is missing.
   */
  async resolveWorkspaceAsync(
    filePath: string,
    currentSessionWorkspace: string,
    currentSessionId?: string,
    isArtifactFile = false
  ): Promise<WorkspaceProjectPreview> {
    let preview = this.resolveWorkspaceSync(filePath, currentSessionWorkspace, isArtifactFile);
    if (!preview.projectId && this.isBridgeReady()) {
      await this.syncProjectsFromLanguageServer();
      preview = this.resolveWorkspaceSync(filePath, currentSessionWorkspace, isArtifactFile);
    }

    // Fallback: query currentSessionId directly via GetConversation if in same workspace
    if (
      !preview.projectId &&
      currentSessionId &&
      currentSessionId !== 'default' &&
      SAFE_ID_RE.test(currentSessionId) &&
      isSameFsPath(preview.workspaceRoot, currentSessionWorkspace)
    ) {
      if (this.resolveCandidateConnections(false).length > 0) {
        try {
          const conv = await this.callConversationServiceWithFailover<{
            metadata?: { projectId?: string };
          }>('GetConversation', { conversationId: currentSessionId });
          const pid = conv.metadata?.projectId?.trim();
          if (pid && SAFE_ID_RE.test(pid)) {
            upsertProjectMappingOnDisk(this.dataDir, preview.workspaceRoot, pid);
            this.reloadLocalIndexesSync();
            preview = { ...preview, projectId: pid };
          }
        } catch {
          // ignore
        }
      }
    }

    return preview;
  }

  async createConversation(params: {
    projectId?: string | null;
    title?: string;
    promptText?: string;
    model?: string;
  }): Promise<{ ok: true; conversationId: string } | { ok: false; error: string }> {
    if (this.resolveCandidateConnections(false).length === 0) {
      return {
        ok: false,
        error: 'Antigravity ConversationService endpoint is not available yet.',
      };
    }

    const chosenModel = params.model?.trim() && SAFE_ID_RE.test(params.model.trim())
      ? params.model.trim()
      : 'pro';
    const body: Record<string, unknown> = {
      tags: ['amark'],
      model: chosenModel,
    };
    if (params.projectId && SAFE_ID_RE.test(params.projectId)) {
      body.projectId = params.projectId;
    }
    if (params.title?.trim()) {
      body.title = params.title.trim().slice(0, 120);
    }
    const cleanPrompt = params.promptText?.trim() ?? '';
    if (cleanPrompt) {
      body.prompt = [{ text: cleanPrompt }];
    }

    try {
      const resp = await this.callConversationServiceWithFailover<{
        conversation?: { id?: string };
        id?: string;
      }>('CreateConversation', body);
      const newId = (resp.conversation?.id ?? resp.id ?? '').trim();
      if (!newId || !SAFE_ID_RE.test(newId)) {
        return {
          ok: false,
          error: 'ConversationService/CreateConversation returned no valid conversation ID.',
        };
      }
      return { ok: true, conversationId: newId };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

function inferNearestWorkspaceDir(canonFilePath: string): string {
  const home = normalizeCanonicalPath(os.homedir());
  let dir = path.dirname(canonFilePath);
  const startDir = dir;

  for (let depth = 0; depth < 8; depth++) {
    if (!dir || isSameFsPath(dir, home) || path.dirname(dir) === dir) {
      break;
    }
    try {
      if (
        fs.existsSync(path.join(dir, '.git')) ||
        fs.existsSync(path.join(dir, 'AGENTS.md')) ||
        fs.existsSync(path.join(dir, 'package.json'))
      ) {
        return dir;
      }
    } catch {
      // ignore
    }
    dir = path.dirname(dir);
  }
  return startDir;
}
