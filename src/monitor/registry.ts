import { randomBytes } from 'node:crypto';
import { promises as fs, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Per-instance monitor registration record. `token` is a bearer secret and must
 * never be shown in listings, logs, errors, or JSON output.
 */
export interface MonitorInstanceRecord {
  instanceId: string;
  pid: number;
  startedAt: string;
  version: string;
  mode: string;
  projectRoot: string;
  url: string;
  token: string;
}

/** Instance record safe to display: the bearer token is removed. */
export type MonitorInstanceDisplay = Omit<MonitorInstanceRecord, 'token'>;

/** Private, user-only directory holding live bridge instance records. */
export function monitorRegistryDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.FREEBUFF_MCP_MONITOR_DIR) return path.resolve(env.FREEBUFF_MCP_MONITOR_DIR);
  if (process.platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'freebuff-mcp', 'instances');
  }
  const base = env.XDG_STATE_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'freebuff-mcp', 'instances');
}

/** A PID is alive unless the OS reports it as gone. EPERM still means alive. */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function parseInstance(raw: string): MonitorInstanceRecord | undefined {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Partial<MonitorInstanceRecord>;
  if (typeof record.instanceId !== 'string' || !record.instanceId) return undefined;
  if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid <= 0) return undefined;
  if (typeof record.url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(record.url)) return undefined;
  if (typeof record.token !== 'string' || !record.token) return undefined;
  if (typeof record.startedAt !== 'string' || Number.isNaN(Date.parse(record.startedAt))) return undefined;
  return {
    instanceId: record.instanceId,
    pid: record.pid,
    startedAt: record.startedAt,
    version: typeof record.version === 'string' ? record.version : 'unknown',
    mode: typeof record.mode === 'string' ? record.mode : 'stdio',
    projectRoot: typeof record.projectRoot === 'string' ? record.projectRoot : '',
    url: record.url,
    token: record.token,
  };
}

/** Atomically write one instance record with owner-only permissions. */
export async function writeMonitorInstance(dir: string, record: MonitorInstanceRecord): Promise<string> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await fs.chmod(dir, 0o700).catch(() => undefined);
  const finalPath = path.join(dir, `${record.instanceId}.json`);
  const tempPath = path.join(dir, `.${record.instanceId}.${record.pid}.${randomBytes(6).toString('hex')}.tmp`);
  await fs.writeFile(tempPath, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') await fs.chmod(tempPath, 0o600).catch(() => undefined);
  await fs.rename(tempPath, finalPath);
  return finalPath;
}

/** Remove one instance file. Best effort; missing files are ignored. */
export async function removeMonitorInstance(filePath: string): Promise<void> {
  try { await fs.unlink(filePath); } catch { /* already gone */ }
}

/** Synchronous variant for process 'exit' hooks. Best effort. */
export function removeMonitorInstanceSync(filePath: string): void {
  try { unlinkSync(filePath); } catch { /* already gone */ }
}

/**
 * Read all instance files, prune dead or invalid ones automatically, and return
 * live records sorted newest first.
 */
export async function listMonitorInstances(dir: string = monitorRegistryDir()): Promise<MonitorInstanceRecord[]> {
  let names: string[];
  try { names = await fs.readdir(dir); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return [];
    throw error;
  }
  const live: MonitorInstanceRecord[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const filePath = path.join(dir, name);
    let raw: string;
    try { raw = await fs.readFile(filePath, 'utf8'); } catch { continue; }
    const record = parseInstance(raw);
    if (!record || !isPidAlive(record.pid)) {
      await removeMonitorInstance(filePath);
      continue;
    }
    live.push(record);
  }
  live.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt) || b.pid - a.pid);
  return live;
}

/** Strip the bearer token so it can never be printed or serialized for display. */
export function sanitizeInstanceForDisplay(record: MonitorInstanceRecord): MonitorInstanceDisplay {
  return {
    instanceId: record.instanceId,
    pid: record.pid,
    startedAt: record.startedAt,
    version: record.version,
    mode: record.mode,
    projectRoot: record.projectRoot,
    url: record.url,
  };
}

export interface InstanceSelection {
  pid?: number;
  instanceId?: string;
  projectRoot?: string;
}

function normalizeRoot(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Pick one live instance. Explicit pid/instance selection is strict (returns
 * undefined when absent). Otherwise prefer the instance serving the requested
 * project root, falling back to the most recently started live instance.
 */
export function selectMonitorInstance(instances: MonitorInstanceRecord[], selection: InstanceSelection = {}): MonitorInstanceRecord | undefined {
  const sorted = [...instances].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt) || b.pid - a.pid);
  if (selection.pid !== undefined) return sorted.find((instance) => instance.pid === selection.pid);
  if (selection.instanceId !== undefined) return sorted.find((instance) => instance.instanceId === selection.instanceId);
  if (selection.projectRoot) {
    const wanted = normalizeRoot(selection.projectRoot);
    const match = sorted.find((instance) => instance.projectRoot && normalizeRoot(instance.projectRoot) === wanted);
    if (match) return match;
  }
  return sorted[0];
}
