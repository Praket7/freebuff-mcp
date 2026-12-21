import type { BridgeEvent } from '../bridge/types.js';
import { MonitorRenderer, formatConnectionBanner, formatEventLine, shouldUseColor } from './format.js';
import {
  listMonitorInstances,
  sanitizeInstanceForDisplay,
  selectMonitorInstance,
  type MonitorInstanceDisplay,
  type MonitorInstanceRecord,
} from './registry.js';

export const MONITOR_USAGE = `freebuff-mcp monitor — watch live bridge events in a terminal

Usage:
  freebuff-mcp monitor [options]

Options:
  --list              List live bridge instances (PID, instance, mode, project root, start time)
  --pid <pid>         Connect to a specific bridge process
  --instance <id>     Connect to a specific bridge instance
  --session <id>      Show only events for one session
  --thread <id>       Show only events for one thread
  --after <seq>       Start streaming after a sequence number
  --json              Print one redacted JSON event per line (NDJSON)
  --no-thinking       Hide reasoning output (reasoning is never collected from CLI)
  --verbose           Show full tool/command outputs instead of compact previews
  --compact           Single-line log style instead of the grouped rich view
  --no-color          Disable ANSI colors
  --help              Show this help

The monitor is read-only. It connects to the bridge's loopback-only monitor
server, needs that instance's private token, and never calls a Freebuff model.`;

export interface MonitorOptions {
  list: boolean;
  help: boolean;
  json: boolean;
  color: boolean;
  /** Live thinking/reasoning output. Shown unless explicitly disabled. */
  thinking?: boolean;
  /** Full tool/command output instead of compact previews. */
  verbose?: boolean;
  /** Single-line log style using formatEventLine. */
  compact?: boolean;
  pid?: number;
  instanceId?: string;
  sessionId?: string;
  threadId?: string;
  afterSequence: number;
  projectRoot?: string;
}

export interface ParsedMonitorArgs {
  options?: MonitorOptions;
  help?: boolean;
  error?: string;
}

function optValue(args: string[], index: number, inline: string | undefined, flag: string): { value?: string; nextIndex: number; error?: string } {
  if (inline !== undefined) return { value: inline, nextIndex: index };
  const next = args[index + 1];
  if (next === undefined) return { nextIndex: index, error: `Missing value for ${flag}` };
  return { value: next, nextIndex: index + 1 };
}

export function parseMonitorArgs(args: string[], env: NodeJS.ProcessEnv = process.env, isTTY: boolean | undefined = process.stdout.isTTY): ParsedMonitorArgs {
  const options: MonitorOptions = {
    list: false,
    help: false,
    json: false,
    color: shouldUseColor(env, isTTY),
    thinking: false,
    verbose: false,
    compact: false,
    afterSequence: 0,
  };
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i]!;
    if (raw === '--help' || raw === '-h') { options.help = true; continue; }
    if (raw === '--list') { options.list = true; continue; }
    if (raw === '--json') { options.json = true; continue; }
    if (raw === '--no-color') { options.color = false; continue; }
    if (raw === '--no-thinking') { options.thinking = false; continue; }
    if (raw === '--thinking') { options.thinking = true; continue; }
    if (raw === '--verbose') { options.verbose = true; continue; }
    if (raw === '--compact') { options.compact = true; continue; }
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const inline = eq >= 0 ? raw.slice(eq + 1) : undefined;
    if (flag === '--pid' || flag === '--instance' || flag === '--session' || flag === '--thread' || flag === '--after' || flag === '--project') {
      const read = optValue(args, i, inline, flag);
      if (read.error) return { error: read.error };
      i = read.nextIndex;
      const value = read.value ?? '';
      if (flag === '--pid') {
        const pid = Number(value);
        if (!Number.isInteger(pid) || pid <= 0) return { error: `Invalid --pid value: ${value}` };
        options.pid = pid;
      } else if (flag === '--after') {
        const seq = Number(value);
        if (!Number.isInteger(seq) || seq < 0) return { error: `Invalid --after value: ${value}` };
        options.afterSequence = seq;
      } else if (flag === '--instance') {
        if (!value) return { error: 'Invalid --instance value' };
        options.instanceId = value;
      } else if (flag === '--session') {
        if (!value) return { error: 'Invalid --session value' };
        options.sessionId = value;
      } else if (flag === '--thread') {
        if (!value) return { error: 'Invalid --thread value' };
        options.threadId = value;
      } else {
        if (!value) return { error: 'Invalid --project value' };
        options.projectRoot = value;
      }
      continue;
    }
    if (raw.startsWith('-')) return { error: `Unknown monitor option: ${raw}` };
    return { error: `Unexpected monitor argument: ${raw}` };
  }
  if (options.help) return { options, help: true };
  return { options };
}

export function formatInstanceLine(instance: MonitorInstanceDisplay | MonitorInstanceRecord): string {
  const safe = sanitizeInstanceForDisplay(instance as MonitorInstanceRecord);
  return `PID ${safe.pid}  instance ${safe.instanceId}  mode ${safe.mode}  ${safe.projectRoot}  started ${safe.startedAt}  ${safe.url}`;
}

export interface MonitorIO {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  discovery?: () => Promise<MonitorInstanceRecord[]>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchJson(instance: MonitorInstanceRecord, pathname: string, signal: AbortSignal | undefined): Promise<unknown> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), 3_000);
  timer.unref?.();
  try {
    const response = await fetch(`${instance.url}${pathname}`, {
      headers: { Authorization: `Bearer ${instance.token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`monitor ${pathname} returned ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

interface StreamHandlers {
  onEvent: (event: BridgeEvent) => void;
  onShutdown: () => void;
}

async function streamEvents(
  instance: MonitorInstanceRecord,
  filters: { sessionId?: string; threadId?: string; afterSequence: number },
  signal: AbortSignal | undefined,
  handlers: StreamHandlers,
): Promise<{ shutdown: boolean }> {
  const url = new URL(`${instance.url}/events`);
  if (filters.sessionId) url.searchParams.set('sessionId', filters.sessionId);
  if (filters.threadId) url.searchParams.set('threadId', filters.threadId);
  if (filters.afterSequence > 0) url.searchParams.set('afterSequence', String(filters.afterSequence));
  const headers: Record<string, string> = {
    Authorization: `Bearer ${instance.token}`,
    Accept: 'text/event-stream',
  };
  if (filters.afterSequence > 0) headers['Last-Event-ID'] = String(filters.afterSequence);

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', onOuterAbort, { once: true });

  let shutdown = false;
  try {
    const response = await fetch(url, { headers, signal: controller.signal, redirect: 'error' });
    if (!response.ok || !response.body) return { shutdown: false };
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let boundary: number;
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          let eventName = 'message';
          let id: number | undefined;
          const dataLines: string[] = [];
          for (const line of block.split('\n')) {
            if (!line || line.startsWith(':')) continue;
            const sep = line.indexOf(':');
            const field = sep >= 0 ? line.slice(0, sep) : line;
            let val = sep >= 0 ? line.slice(sep + 1) : '';
            if (val.startsWith(' ')) val = val.slice(1);
            if (field === 'event') eventName = val;
            else if (field === 'id') {
              const parsed = Number(val);
              if (Number.isFinite(parsed)) id = parsed;
            } else if (field === 'data') dataLines.push(val);
          }
          if (eventName === 'bridge_shutdown') {
            shutdown = true;
            handlers.onShutdown();
            controller.abort();
            break;
          }
          if (eventName === 'bridge_event' && dataLines.length) {
            try {
              const event = JSON.parse(dataLines.join('\n')) as BridgeEvent;
              if (id !== undefined && event.sequence === undefined) event.sequence = id;
              handlers.onEvent(event);
            } catch { /* ignore malformed frame */ }
          }
        }
        if (shutdown) break;
      }
    } catch {
      // Stream dropped or aborted; the caller decides whether to reconnect.
    } finally {
      try { await reader.cancel(); } catch { /* already closed */ }
    }
    return { shutdown };
  } catch {
    return { shutdown };
  } finally {
    signal?.removeEventListener('abort', onOuterAbort);
  }
}

/** Select the instance the monitor should connect to. */
export function discoverInstance(options: MonitorOptions, cwd: string, instances: MonitorInstanceRecord[]): MonitorInstanceRecord | undefined {
  return selectMonitorInstance(instances, {
    pid: options.pid,
    instanceId: options.instanceId,
    projectRoot: options.projectRoot ?? process.env.FREEBUFF_PROJECT_ROOT ?? cwd,
  });
}

/**
 * Follow a live bridge monitor, reconnecting with bounded exponential backoff
 * when the bridge stops or its connection drops. Returns on abort.
 */
export async function followMonitor(options: MonitorOptions, io: MonitorIO): Promise<void> {
  const sleep = io.sleep ?? defaultSleep;
  const list = io.discovery ?? (() => listMonitorInstances());
  const signal = io.signal;
  const cwd = process.cwd();

  let lastSequence = options.afterSequence;
  let lastInstanceId: string | undefined;
  let backoff = 500;
  const maxBackoff = 5_000;
  let waitingShown = false;
  const thinkingEnabled = options.thinking !== false;
  const verboseEnabled = options.verbose === true;
  const compactEnabled = options.compact === true;
  const renderer = new MonitorRenderer({
    color: options.color === true && !options.json,
    verbose: verboseEnabled,
    thinking: thinkingEnabled,
  });

  while (!signal?.aborted) {
    let instances: MonitorInstanceRecord[] = [];
    try { instances = await list(); } catch { instances = []; }
    const instance = discoverInstance(options, cwd, instances);
    if (!instance) {
      if (!waitingShown) {
        const target = options.pid !== undefined
          ? `bridge process ${options.pid}`
          : options.instanceId !== undefined
            ? `bridge instance ${options.instanceId}`
            : 'a live freebuff-mcp bridge';
        io.stderr(`Waiting for ${target} ... (start the bridge, or press Ctrl+C to stop)`);
        waitingShown = true;
      }
      await sleep(500, signal);
      continue;
    }
    waitingShown = false;

    if (lastInstanceId !== undefined && lastInstanceId !== instance.instanceId) {
      // A different bridge process has its own event sequence space.
      // Reset to 0 (not options.afterSequence): a restarted bridge starts at
      // sequence 1, so reusing --after <N> would skip events 1..N.
      lastSequence = 0;
    }
    lastInstanceId = instance.instanceId;

    let health: Record<string, unknown>;
    let sessions: unknown[] = [];
    try {
      health = (await fetchJson(instance, '/health', signal)) as Record<string, unknown>;
      const sessionsPayload = (await fetchJson(instance, '/sessions', signal)) as { sessions?: unknown[] };
      if (Array.isArray(sessionsPayload.sessions)) sessions = sessionsPayload.sessions;
    } catch {
      if (signal?.aborted) break;
      await sleep(backoff, signal);
      backoff = Math.min(maxBackoff, backoff * 2);
      continue;
    }
    if (signal?.aborted) break;

    const statusOut = options.json ? io.stderr : io.stdout;
    const banner = formatConnectionBanner({
      version: String(health.version ?? instance.version),
      pid: String(health.pid ?? instance.pid),
      instanceId: String(health.instanceId ?? instance.instanceId),
      mode: String(health.mode ?? instance.mode),
      url: instance.url,
      projectRoot: String(health.projectRoot ?? instance.projectRoot),
      sessions: sessions as Array<{ id?: unknown; state?: unknown; model?: unknown; backendSessionId?: unknown }>,
      filters: { ...(options.sessionId ? { sessionId: options.sessionId } : {}), ...(options.threadId ? { threadId: options.threadId } : {}) },
      thinking: thinkingEnabled,
      verbose: verboseEnabled,
      compact: compactEnabled,
      color: options.color === true && !options.json,
    });
    statusOut(banner);
    if (options.json) io.stderr('Streaming events (NDJSON). Press Ctrl+C to stop.');
    else io.stdout('Streaming events. Press Ctrl+C to stop.');

    backoff = 500;
    const result = await streamEvents(
      instance,
      { ...(options.sessionId ? { sessionId: options.sessionId } : {}), ...(options.threadId ? { threadId: options.threadId } : {}), afterSequence: lastSequence },
      signal,
      {
        onEvent: (event) => {
          if (event.sequence <= lastSequence) return;
          lastSequence = event.sequence;
          if (options.json) {
            io.stdout(formatEventLine(event, { color: false, json: true }));
            return;
          }
          if (compactEnabled) {
            const line = formatEventLine(event, { color: options.color === true, thinking: thinkingEnabled });
            if (line) io.stdout(line);
            return;
          }
          const rendered = renderer.render(event);
          if (rendered) io.stdout(rendered);
        },
        onShutdown: () => {
          statusOut('Bridge shutting down (bridge_shutdown). Waiting for the bridge to restart...');
        },
      },
    );
    if (signal?.aborted) break;
    await sleep(result.shutdown ? 250 : backoff, signal);
    backoff = Math.min(maxBackoff, backoff * 2);
  }
}

/** Entry point for `freebuff-mcp monitor`. Returns a process exit code. */
export async function runMonitorCli(args: string[]): Promise<number> {
  const parsed = parseMonitorArgs(args);
  if (parsed.error) {
    console.error(`monitor: ${parsed.error}\n\n${MONITOR_USAGE}`);
    return 2;
  }
  const options = parsed.options!;
  if (options.help) {
    console.log(MONITOR_USAGE);
    return 0;
  }
  if (options.list) {
    let instances: MonitorInstanceRecord[] = [];
    try { instances = await listMonitorInstances(); } catch (error) {
      console.error(`monitor: could not read instance registry: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    if (!instances.length) {
      console.log('No live freebuff-mcp bridge instances found.');
      return 0;
    }
    for (const instance of instances) {
      const safe = sanitizeInstanceForDisplay(instance);
      console.log(options.json ? JSON.stringify(safe) : formatInstanceLine(safe));
    }
    return 0;
  }

  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await followMonitor(options, {
      stdout: (line) => process.stdout.write(`${line}\n`),
      stderr: (line) => process.stderr.write(`${line}\n`),
      signal: controller.signal,
    });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  return 0;
}
