import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BridgeEvent, BridgeSession } from '../bridge/types.js';
import type { EventStore } from '../bridge/event-store.js';
import { redact } from '../security.js';
import { VERSION } from '../version.js';
import {
  monitorRegistryDir,
  removeMonitorInstance,
  removeMonitorInstanceSync,
  writeMonitorInstance,
  type MonitorInstanceRecord,
} from './registry.js';

/** Minimal read-only surface the monitor needs. It has no agent operations. */
export interface MonitorSessionSource {
  listSessions(): BridgeSession[];
  readonly events: EventStore;
}

export interface MonitorServerOptions {
  sessions: MonitorSessionSource;
  projectRoot: string;
  mode?: string;
  version?: string;
  instanceId?: string;
  token?: string;
  registryDir?: string;
  register?: boolean;
  keepaliveMs?: number;
}

interface SseClient {
  res: ServerResponse;
  timer: NodeJS.Timeout;
  cleanup: () => void;
}

/** The monitor server is opt-in because it exposes local session activity. */
export function isMonitorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.FREEBUFF_MCP_MONITOR;
  if (raw === undefined) return /^(1|true|serve|startup|turn|session|run)$/i.test(env.FREEBUFF_MCP_AUTO_MONITOR?.trim() ?? '') && !env.CI && env.NODE_ENV !== 'test';
  const value = raw.trim().toLowerCase();
  return value === '1' || value === 'true';
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(redact(body));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(payload);
}

function tokensEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function bearerToken(header: string | undefined): string | undefined {
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

function parseSequence(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.floor(parsed);
}

/**
 * Read-only local monitor for one bridge process.
 *
 * Security model:
 * - binds strictly to 127.0.0.1 on an ephemeral port;
 * - every request needs the per-instance bearer token (timing-safe compare);
 * - GET only, no LLM calls, no mutations, no agent spawning;
 * - every outgoing payload is passed through redact().
 */
export class MonitorServer {
  readonly instanceId: string;
  readonly token: string;
  readonly startedAt: string;
  readonly mode: string;
  readonly version: string;
  readonly projectRoot: string;
  readonly registryDir: string;
  url = '';
  port = 0;

  private readonly sessions: MonitorSessionSource;
  private readonly keepaliveMs: number;
  private readonly registerInstance: boolean;
  private readonly clients = new Set<SseClient>();
  private server!: Server;
  private instanceFile?: string;
  private closed = false;

  private constructor(options: MonitorServerOptions) {
    this.instanceId = options.instanceId ?? randomUUID();
    this.token = options.token ?? randomBytes(32).toString('hex');
    this.startedAt = new Date().toISOString();
    this.mode = options.mode ?? 'stdio';
    this.version = options.version ?? VERSION;
    this.projectRoot = options.projectRoot;
    this.sessions = options.sessions;
    this.registryDir = options.registryDir ?? monitorRegistryDir();
    this.keepaliveMs = options.keepaliveMs ?? 15_000;
    this.registerInstance = options.register !== false;
  }

  static async start(options: MonitorServerOptions): Promise<MonitorServer> {
    const monitor = new MonitorServer(options);
    await monitor.listen();
    return monitor;
  }

  get instanceFilePath(): string | undefined { return this.instanceFile; }

  /** Number of connected SSE monitor clients. */
  get clientCount(): number { return this.clients.size; }

  private async listen(): Promise<void> {
    this.server = createServer((req, res) => {
      try { this.handleRequest(req, res); }
      catch { sendJson(res, 500, { ok: false, error: 'Internal monitor error' }); }
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => { this.server.off('listening', onListening); reject(error); };
      const onListening = () => { this.server.off('error', onError); resolve(); };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(0, '127.0.0.1');
    });
    const address = this.server.address() as AddressInfo;
    this.port = address.port;
    this.url = `http://127.0.0.1:${this.port}`;
    const record: MonitorInstanceRecord = {
      instanceId: this.instanceId,
      pid: process.pid,
      startedAt: this.startedAt,
      version: this.version,
      mode: this.mode,
      projectRoot: this.projectRoot,
      url: this.url,
      token: this.token,
    };
    if (this.registerInstance) {
      try { this.instanceFile = await writeMonitorInstance(this.registryDir, record); }
      catch (error) {
        await new Promise<void>((resolve) => this.server.close(() => resolve()));
        throw error;
      }
    }
  }

  private authorized(req: IncomingMessage): boolean {
    const provided = bearerToken(req.headers.authorization);
    if (!provided) return false;
    return tokensEqual(provided, this.token);
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!this.authorized(req)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      return;
    }
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      sendJson(res, 405, { ok: false, error: 'Method not allowed: the monitor is read-only' });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        instanceId: this.instanceId,
        pid: process.pid,
        version: this.version,
        mode: this.mode,
        projectRoot: this.projectRoot,
        startedAt: this.startedAt,
        sessionCount: this.sessions.listSessions().length,
      });
      return;
    }
    if (url.pathname === '/sessions') {
      sendJson(res, 200, { ok: true, sessions: redact(this.sessions.listSessions()) });
      return;
    }
    if (url.pathname === '/events') {
      this.handleEvents(req, res, url);
      return;
    }
    sendJson(res, 404, { ok: false, error: 'Not found' });
  }

  private handleEvents(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (this.closed) {
      sendJson(res, 503, { ok: false, error: 'Monitor is shutting down' });
      return;
    }
    const sessionId = url.searchParams.get('sessionId') || undefined;
    const threadId = url.searchParams.get('threadId') || undefined;
    const headerAfter = parseSequence(req.headers['last-event-id']);
    const queryAfter = parseSequence(url.searchParams.get('afterSequence'));
    const afterSequence = Math.max(headerAfter ?? 0, queryAfter ?? 0);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const events = this.sessions.events;
    let lastSent = afterSequence;
    let cleaned = false;

    const drain = (): void => {
      if (cleaned || res.writableEnded) return;
      let cursor = lastSent;
      for (;;) {
        const page = events.read({
          ...(sessionId ? { sessionId } : {}),
          ...(threadId ? { threadId } : {}),
          afterSequence: cursor,
          limit: 1000,
        });
        for (const event of page.events) {
          if (event.sequence <= lastSent) continue;
          lastSent = event.sequence;
          const payload = redact(event) as BridgeEvent;
          res.write(`id: ${event.sequence}\nevent: bridge_event\ndata: ${JSON.stringify(payload)}\n\n`);
        }
        if (!page.hasMore || page.nextSequence <= cursor) break;
        cursor = page.nextSequence;
      }
    };

    const timer = setInterval(() => {
      if (cleaned || res.writableEnded) return;
      res.write(': keepalive\n\n');
    }, this.keepaliveMs);
    timer.unref?.();

    const unsubscribe = events.subscribe((changedThreadId) => {
      if (threadId && changedThreadId !== threadId) return;
      drain();
    });
    const client: SseClient = {
      res,
      timer,
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(timer);
        unsubscribe();
        this.clients.delete(client);
      },
    };
    this.clients.add(client);

    req.on('close', client.cleanup);
    res.on('close', client.cleanup);
    res.on('error', client.cleanup);

    // Send any matching backlog immediately, then keep streaming live events.
    drain();
  }

  /** Stop the server: tell SSE clients with bridge_shutdown, end streams, unregister. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const client of [...this.clients]) {
      client.cleanup();
      try {
        if (!client.res.writableEnded) {
          client.res.write('event: bridge_shutdown\ndata: {"reason":"bridge_shutdown"}\n\n');
          client.res.end();
        }
      } catch { /* client already gone */ }
    }
    this.clients.clear();
    if (this.instanceFile) await removeMonitorInstance(this.instanceFile);
    await new Promise<void>((resolve) => {
      try { this.server.close(() => resolve()); } catch { resolve(); return; }
      this.server.closeAllConnections?.();
    });
  }

  /** Synchronous registry cleanup for process 'exit'. */
  removeInstanceFileSync(): void {
    if (this.instanceFile) removeMonitorInstanceSync(this.instanceFile);
  }
}
