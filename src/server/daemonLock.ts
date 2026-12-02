/**
 * [INPUT]: 依赖 node:fs、node:http、node:child_process 与 fsPlatform.ts，管理守护进程锁文件与健康探针
 * [OUTPUT]: 对外提供 resolveDefaultJmarkDataDir, writeDaemonLock, removeDaemonLock, probeRunningDaemon, ensureDaemonRunning, callDaemonApi
 * [POS]: src/server 的单实例协调中心，使所有终端 Agent（MCP / CLI）共享同一个后台守护服务与写作窗口
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { atomicWriteFileSyncCrossPlatform, normalizeCanonicalPath } from './fsPlatform.js';

export interface DaemonLockInfo {
  pid: number;
  port: number;
  token: string;
  mediaToken: string;
  uiHtmlPath: string;
  startedAt: string;
  version: string;
}

export interface LiveDaemonStatus extends DaemonLockInfo {
  activeClients: number;
  appUrl: string;
}

export function resolveDefaultJmarkDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const raw =
    env.JMARK_DATA_DIR ||
    env.PLUGIN_DATA ||
    env.AMARK_DATA_DIR ||
    path.join(os.homedir(), '.jmark-cli');
  return normalizeCanonicalPath(raw);
}

export function getDaemonLockPath(dataDir: string): string {
  return path.join(normalizeCanonicalPath(dataDir), 'daemon.json');
}

export function loadOrCreateDaemonSecrets(dataDir: string): {
  token: string;
  mediaToken: string;
  preferredPort: number;
} {
  const dir = normalizeCanonicalPath(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const secretPath = path.join(dir, 'daemon-secret.json');
  try {
    if (fs.existsSync(secretPath)) {
      const parsed = JSON.parse(fs.readFileSync(secretPath, 'utf8')) as {
        token?: string;
        mediaToken?: string;
        preferredPort?: number;
      };
      if (parsed.token && parsed.mediaToken) {
        return {
          token: parsed.token,
          mediaToken: parsed.mediaToken,
          preferredPort: parsed.preferredPort ?? 19830,
        };
      }
    }
  } catch {
    // regenerate if unreadable
  }

  // Adopt token from active daemon.json if upgrading from an earlier run so open windows stay authenticated!
  const existingLock = readDaemonLock(dir);
  const secrets = {
    token: existingLock?.token || crypto.randomBytes(32).toString('hex'),
    mediaToken: existingLock?.mediaToken || crypto.randomBytes(32).toString('hex'),
    preferredPort: existingLock?.port || 19830,
  };
  atomicWriteFileSyncCrossPlatform(secretPath, JSON.stringify(secrets, null, 2));
  return secrets;
}

export function buildStandaloneAppUrl(port: number, token: string, sessionId = 'default'): string {
  return `http://127.0.0.1:${port}/app?token=${encodeURIComponent(token)}&sessionId=${encodeURIComponent(sessionId)}`;
}

export function writeDaemonLock(dataDir: string, info: DaemonLockInfo): void {
  const dir = normalizeCanonicalPath(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  atomicWriteFileSyncCrossPlatform(getDaemonLockPath(dir), JSON.stringify(info, null, 2));
}

export function removeDaemonLock(dataDir: string, expectedPid?: number): void {
  const lockPath = getDaemonLockPath(dataDir);
  try {
    if (!fs.existsSync(lockPath)) return;
    if (expectedPid !== undefined) {
      const current = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<DaemonLockInfo>;
      if (current.pid && current.pid !== expectedPid) return;
    }
    fs.unlinkSync(lockPath);
  } catch {
    // ignore cleanup race
  }
}

export function readDaemonLock(dataDir: string): DaemonLockInfo | null {
  const lockPath = getDaemonLockPath(dataDir);
  try {
    if (!fs.existsSync(lockPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as DaemonLockInfo;
    if (!parsed || typeof parsed.port !== 'number' || typeof parsed.token !== 'string') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function httpGetJson<T>(url: string, timeoutMs = 900): Promise<T | null> {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve(null);
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
  });
}

export async function probeRunningDaemon(dataDir: string): Promise<LiveDaemonStatus | null> {
  const lock = readDaemonLock(dataDir);
  if (!lock || lock.port <= 0 || !lock.token) return null;

  const healthUrl = `http://127.0.0.1:${lock.port}/amark-health?token=${encodeURIComponent(lock.token)}`;
  const health = await httpGetJson<{ ok?: boolean; wsPort?: number; activeClients?: number }>(
    healthUrl,
    900
  );
  if (!health?.ok) return null;

  return {
    ...lock,
    activeClients: typeof health.activeClients === 'number' ? health.activeClients : 0,
    appUrl: buildStandaloneAppUrl(lock.port, lock.token),
  };
}

export async function ensureDaemonRunning(options: {
  dataDir: string;
  serverScriptPath: string;
  uiHtmlPath: string;
  workspaceDir?: string;
}): Promise<LiveDaemonStatus> {
  const existing = await probeRunningDaemon(options.dataDir);
  if (existing) return existing;

  fs.mkdirSync(options.dataDir, { recursive: true });
  const args = [
    options.serverScriptPath,
    '--daemon',
    `--data-dir=${options.dataDir}`,
    `--ui-html=${options.uiHtmlPath}`,
  ];
  if (options.workspaceDir) {
    args.push(`--workspace=${options.workspaceDir}`);
  }

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      JMARK_DATA_DIR: options.dataDir,
    },
  });
  child.unref();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 120));
    const ready = await probeRunningDaemon(options.dataDir);
    if (ready) return ready;
  }

  throw new Error(`Failed to start jmark-cli daemon within 5s (dataDir: ${options.dataDir})`);
}

export async function callDaemonApi<T>(
  daemon: Pick<DaemonLockInfo, 'port' | 'token'>,
  endpoint: string,
  body: Record<string, unknown> = {},
  timeoutMs = 10_000
): Promise<T> {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  return new Promise<T>((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: daemon.port,
        path: `/jmark-api/${endpoint.replace(/^\//, '')}`,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': payload.byteLength,
          Authorization: `Bearer ${daemon.token}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = JSON.parse(text) as T & { ok?: boolean; error?: string };
            if (res.statusCode && res.statusCode >= 400) {
              reject(new Error(parsed?.error || `Daemon HTTP ${res.statusCode}: ${text}`));
              return;
            }
            resolve(parsed);
          } catch {
            reject(new Error(`Invalid JSON from jmark daemon (${res.statusCode}): ${text.slice(0, 200)}`));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`jmark daemon request timed out (${endpoint})`));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}
