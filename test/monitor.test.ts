import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventStore } from '../src/bridge/event-store.js';
import { SessionManager } from '../src/bridge/session-manager.js';
import type { BridgeEvent, BridgeSession, FreebuffBackend } from '../src/bridge/types.js';
import {
  isPidAlive,
  listMonitorInstances,
  monitorRegistryDir,
  sanitizeInstanceForDisplay,
  selectMonitorInstance,
  writeMonitorInstance,
  type MonitorInstanceRecord,
} from '../src/monitor/registry.js';
import { MonitorServer } from '../src/monitor/server.js';
import { cleanMessage, formatEventLine, isTestCommand, shouldUseColor, stripAnsi } from '../src/monitor/format.js';
import { followMonitor, formatInstanceLine, parseMonitorArgs, type MonitorOptions } from '../src/monitor/client.js';
import { CliChatStreamer } from '../src/monitor/cli-chat-stream.js';

async function tempDir(): Promise<string> {
  return await fs.mkdtemp(path.join(os.tmpdir(), 'fb-monitor-test-'));
}

function makeEvent(overrides: Partial<BridgeEvent> = {}): BridgeEvent {
  return {
    sequence: 1,
    sessionId: 'session-1',
    turnId: 'turn-1',
    threadId: 'thread-1',
    timestamp: '2026-01-01T00:00:00.000Z',
    type: 'unknown',
    ...overrides,
  };
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const pid = child.pid!;
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  return pid;
}

interface SessionFixture {
  manager: SessionManager;
  events: EventStore;
  calls: string[];
}

async function makeSessions(): Promise<SessionFixture> {
  const calls: string[] = [];
  const backend = {
    kind: 'cli' as const,
    probe: async () => { calls.push('probe'); throw new Error('probe must not be called'); },
    createSession: async () => { calls.push('createSession'); throw new Error('agent must not be called'); },
    sendMessage: async () => { calls.push('sendMessage'); throw new Error('agent must not be called'); },
    stop: async () => { calls.push('stop'); throw new Error('stop must not be called'); },
    dispose: () => undefined,
  } as unknown as FreebuffBackend;
  const manager = new SessionManager(backend);
  await manager.registerExisting({ backendSessionId: 'thread-1', cwd: '/tmp/project-one' });
  return { manager, events: manager.events, calls };
}

function auth(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

interface SseMessage {
  event: string;
  id?: string;
  data: string;
}

async function readSse(response: Response, count: number, timeoutMs = 4000): Promise<SseMessage[]> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const messages: SseMessage[] = [];
  let buffer = '';
  const timer = setTimeout(() => { void reader.cancel().catch(() => undefined); }, timeoutMs);
  try {
    while (messages.length < count) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) >= 0 && messages.length < count) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const msg: SseMessage = { event: 'message', data: '' };
        const dataLines: string[] = [];
        for (const line of block.split('\n')) {
          if (!line || line.startsWith(':')) continue;
          const sep = line.indexOf(':');
          const field = sep >= 0 ? line.slice(0, sep) : line;
          let val = sep >= 0 ? line.slice(sep + 1) : '';
          if (val.startsWith(' ')) val = val.slice(1);
          if (field === 'event') msg.event = val;
          else if (field === 'id') msg.id = val;
          else if (field === 'data') dataLines.push(val);
        }
        if (dataLines.length === 0 && msg.event === 'message') continue; // keepalive comment frame
        msg.data = dataLines.join('\n');
        messages.push(msg);
      }
    }
  } catch { /* timeout or cancel */ } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => undefined);
  }
  return messages;
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

// --- Registry ---

test('registry: write, list, sanitize, select, and prune stale PIDs', async () => {
  const dir = await tempDir();
  try {
    const record: MonitorInstanceRecord = {
      instanceId: 'instance-a',
      pid: process.pid,
      startedAt: '2026-01-01T00:00:02.000Z',
      version: '0.2.8',
      mode: 'stdio',
      projectRoot: '/tmp/project-one',
      url: 'http://127.0.0.1:45678',
      token: 'super-secret-token-value',
    };
    await writeMonitorInstance(dir, record);
    const listed = await listMonitorInstances(dir);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.instanceId, 'instance-a');
    assert.equal(listed[0]!.token, 'super-secret-token-value');

    const safe = sanitizeInstanceForDisplay(record);
    assert.equal('token' in safe, false);
    assert.equal(JSON.stringify(safe).includes('super-secret-token-value'), false);
    assert.equal(formatInstanceLine(record).includes('super-secret-token-value'), false);

    // Registry directory override and platform defaults.
    assert.equal(monitorRegistryDir({ FREEBUFF_MCP_MONITOR_DIR: dir }), path.resolve(dir));
    const custom = monitorRegistryDir({ LOCALAPPDATA: '/custom-local', XDG_STATE_HOME: '/custom-state' });
    assert.ok(custom.includes('freebuff-mcp'));

    // Selection: newest by default, project root match preferred, explicit pid strict.
    const older: MonitorInstanceRecord = { ...record, instanceId: 'old', pid: process.pid, startedAt: '2025-01-01T00:00:00.000Z', projectRoot: '/tmp/other', token: 'old-token' };
    await writeMonitorInstance(dir, older);
    const two = await listMonitorInstances(dir);
    assert.equal(two[0]!.instanceId, 'instance-a', 'newest instance sorts first');
    assert.equal(selectMonitorInstance(two)?.instanceId, 'instance-a');
    assert.equal(selectMonitorInstance(two, { projectRoot: '/tmp/other' })?.instanceId, 'old');
    assert.equal(selectMonitorInstance(two, { instanceId: 'old' })?.instanceId, 'old');
    assert.equal(selectMonitorInstance(two, { pid: process.pid })?.instanceId, 'instance-a');
    assert.equal(selectMonitorInstance(two, { pid: 999_999_999 }), undefined);

    // Stale PID file is pruned on read.
    assert.equal(isPidAlive(process.pid), true);
    const gone = await deadPid();
    assert.equal(isPidAlive(gone), false);
    const staleFile = path.join(dir, 'stale.json');
    await fs.writeFile(staleFile, JSON.stringify({ ...record, instanceId: 'stale', pid: gone }), { mode: 0o600 });
    const afterPrune = await listMonitorInstances(dir);
    assert.equal(afterPrune.some((item) => item.instanceId === 'stale'), false);
    await assert.rejects(fs.access(staleFile));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// --- Monitor server ---

test('monitor server: loopback bind, bearer auth, /health and /sessions', async () => {
  const dir = await tempDir();
  const { manager, calls, events } = await makeSessions();
  const monitor = await MonitorServer.start({ sessions: manager, projectRoot: '/tmp/project-one', mode: 'stdio', registryDir: dir });
  try {
    assert.match(monitor.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(monitor.token.length, 64);

    const missing = await fetch(`${monitor.url}/health`);
    assert.equal(missing.status, 401);
    assert.deepEqual(await missing.json(), { ok: false, error: 'Unauthorized' });

    const wrong = await fetch(`${monitor.url}/health`, { headers: auth('wrong-token') });
    assert.equal(wrong.status, 401);

    const eventsUnauthorized = await fetch(`${monitor.url}/events`);
    assert.equal(eventsUnauthorized.status, 401);
    await eventsUnauthorized.text();

    const health = await fetch(`${monitor.url}/health`, { headers: auth(monitor.token) });
    assert.equal(health.status, 200);
    const healthBody = await health.json() as Record<string, unknown>;
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.instanceId, monitor.instanceId);
    assert.equal(healthBody.pid, process.pid);
    assert.equal(healthBody.mode, 'stdio');
    assert.equal(healthBody.projectRoot, '/tmp/project-one');
    assert.equal(healthBody.sessionCount, 1);
    assert.equal(typeof healthBody.startedAt, 'string');

    const sessions = await fetch(`${monitor.url}/sessions`, { headers: auth(monitor.token) });
    assert.equal(sessions.status, 200);
    const sessionsBody = await sessions.json() as { ok: boolean; sessions: BridgeSession[] };
    assert.equal(sessionsBody.ok, true);
    assert.equal(sessionsBody.sessions.length, 1);
    assert.equal(sessionsBody.sessions[0]!.backendSessionId, 'thread-1');

    // Read-only: mutations are refused.
    const post = await fetch(`${monitor.url}/health`, { method: 'POST', headers: auth(monitor.token) });
    assert.equal(post.status, 405);
    await post.text();

    // Zero agent spawning: no backend operation was called by any request.
    events.append({ sessionId: 'session-1', turnId: 'turn-1', threadId: 'thread-1', type: 'turn_started' });
    assert.deepEqual(calls, []);

    // Instance registry file exists while the bridge runs.
    assert.equal((await listMonitorInstances(dir)).length, 1);
  } finally {
    await monitor.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('monitor server: /sessions redacts credential-like fields', async () => {
  const dir = await tempDir();
  const events = new EventStore();
  const session = {
    id: 's1', backend: 'cli', projectRoot: '/tmp/p', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', state: 'ready',
    token: 'should-be-hidden',
  } as unknown as BridgeSession;
  const monitor = await MonitorServer.start({
    sessions: { listSessions: () => [session], events },
    projectRoot: '/tmp/p',
    registryDir: dir,
  });
  try {
    const response = await fetch(`${monitor.url}/sessions`, { headers: auth(monitor.token) });
    const body = await response.json() as { sessions: Array<Record<string, unknown>> };
    assert.equal(body.sessions[0]!.token, '[REDACTED]');
    assert.equal(JSON.stringify(body).includes('should-be-hidden'), false);
  } finally {
    await monitor.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('monitor server: SSE streams backlog, live events, replay, filters, and redacts secrets', async () => {
  const dir = await tempDir();
  const { manager, events, calls } = await makeSessions();
  const monitor = await MonitorServer.start({ sessions: manager, projectRoot: '/tmp/project-one', mode: 'stdio', registryDir: dir, keepaliveMs: 50 });
  try {
    const first = await fetch(`${monitor.url}/events`, { headers: { ...auth(monitor.token), Accept: 'text/event-stream' } });
    assert.equal(first.status, 200);
    assert.match(first.headers.get('content-type') ?? '', /text\/event-stream/);
    events.append({ sessionId: 'session-1', turnId: 'turn-1', threadId: 'thread-1', type: 'assistant_message', message: 'hello \u001b[31mworld\u001b[0m' });
    events.append({ sessionId: 'session-1', turnId: 'turn-1', threadId: 'thread-1', type: 'completed', state: 'completed' });
    const live = await readSse(first, 2);
    assert.equal(live.length, 2);
    assert.equal(live[0]!.event, 'bridge_event');
    assert.equal(live[0]!.id, '1');
    assert.equal((JSON.parse(live[0]!.data) as BridgeEvent).message, 'hello \u001b[31mworld\u001b[0m');
    assert.equal(live[1]!.id, '2');
    assert.equal((JSON.parse(live[1]!.data) as BridgeEvent).type, 'completed');

    // Replay from afterSequence.
    const replay = await fetch(`${monitor.url}/events?afterSequence=1`, { headers: auth(monitor.token) });
    const replayed = await readSse(replay, 1);
    assert.equal(replayed.length, 1);
    assert.equal(replayed[0]!.id, '2');

    // Replay from Last-Event-ID header.
    const headerReplay = await fetch(`${monitor.url}/events`, { headers: { ...auth(monitor.token), 'Last-Event-ID': '0' } });
    const headerEvents = await readSse(headerReplay, 2);
    assert.deepEqual(headerEvents.map((message) => message.id), ['1', '2']);

    // Session and thread filtering.
    events.append({ sessionId: 'session-2', turnId: 'turn-2', threadId: 'thread-2', type: 'assistant_message', message: 'other' });
    const filtered = await fetch(`${monitor.url}/events?sessionId=session-2`, { headers: auth(monitor.token) });
    const filteredEvents = await readSse(filtered, 1);
    assert.equal((JSON.parse(filteredEvents[0]!.data) as BridgeEvent).sessionId, 'session-2');
    const threadFiltered = await fetch(`${monitor.url}/events?threadId=thread-1&afterSequence=2`, { headers: auth(monitor.token) });
    const threadEvents = await readSse(threadFiltered, 1);
    // Only an event for thread-1 (if any) may arrive; nothing from thread-2 leaks.
    for (const message of threadEvents) assert.equal((JSON.parse(message.data) as BridgeEvent).threadId, 'thread-1');

    // Secret redaction before the event leaves the server.
    events.append({
      sessionId: 'session-1', turnId: 'turn-3', threadId: 'thread-1', type: 'assistant_message',
      message: 'Authorization: Bearer abcdef1234567890 password=hunter2 api_key=sk-secret12345',
    });
    const secretResponse = await fetch(`${monitor.url}/events?sessionId=session-1&afterSequence=3`, { headers: auth(monitor.token) });
    const secretMessages = await readSse(secretResponse, 1);
    assert.equal(secretMessages.length, 1);
    assert.equal(secretMessages[0]!.data.includes('hunter2'), false);
    assert.equal(secretMessages[0]!.data.includes('abcdef1234567890'), false);
    assert.equal(secretMessages[0]!.data.includes('sk-secret12345'), false);
    assert.match(secretMessages[0]!.data, /REDACTED/);

    assert.deepEqual(calls, [], 'no agent call was made while monitoring');
  } finally {
    await monitor.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('monitor server: close broadcasts bridge_shutdown, ends streams, and removes the registry file', async () => {
  const dir = await tempDir();
  const { manager } = await makeSessions();
  const monitor = await MonitorServer.start({ sessions: manager, projectRoot: '/tmp/project-one', registryDir: dir });
  const response = await fetch(`${monitor.url}/events`, { headers: auth(monitor.token) });
  await monitor.close();
  const messages = await readSse(response, 1);
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.event, 'bridge_shutdown');
  assert.deepEqual(JSON.parse(messages[0]!.data), { reason: 'bridge_shutdown' });
  assert.deepEqual(await listMonitorInstances(dir), []);
  await fs.rm(dir, { recursive: true, force: true });
});

// --- Formatter ---

test('formatter: strips control sequences, formats all event groups, and supports colors and NDJSON', () => {
  assert.equal(stripAnsi('\u001b[31mred\u001b[0m\u001b]0;title\u0007 tail'), 'red tail');
  assert.equal(cleanMessage('a\r\n\r\n  b\u001b[2K\t c  '), 'a\nb c');
  assert.equal(shouldUseColor({}, true), true);
  assert.equal(shouldUseColor({}, false), false);
  assert.equal(shouldUseColor({ NO_COLOR: '1' }, true), false);
  assert.equal(isTestCommand('pnpm test'), true);
  assert.equal(isTestCommand('ls -la'), false);

  const plain = (event: BridgeEvent) => formatEventLine(event, { color: false, json: false });

  const assistant = plain(makeEvent({ type: 'assistant_message', message: 'hello \u001b[32mworld\u001b[0m' }));
  assert.match(assistant, /assistant/);
  assert.match(assistant, /hello world/);
  assert.equal(assistant.includes('\u001b['), false);

  assert.match(plain(makeEvent({ type: 'assistant_delta', message: 'tok' })), /tok/);
  assert.match(plain(makeEvent({ type: 'tool_started', tool: 'read_file' })), /read_file.*started/);
  assert.match(plain(makeEvent({ type: 'tool_finished', tool: 'read_file', message: 'ok' })), /read_file.*finished/);
  assert.match(plain(makeEvent({ type: 'command_started', command: 'ls -la' })), /\$ ls -la/);
  assert.match(plain(makeEvent({ type: 'command_finished', command: 'ls -la', message: 'done' })), /ls -la.*finished/);

  const files = plain(makeEvent({ type: 'file_changed', files: ['src/a.ts', 'src/b.ts'] }));
  assert.match(files, /src\/a\.ts/);
  assert.match(files, /src\/b\.ts/);

  const tests = plain(makeEvent({ type: 'phase', phase: 'running_tests' }));
  assert.match(tests, /tests/i);
  const testCommand = plain(makeEvent({ type: 'command_finished', command: 'pnpm test', message: '12 passed' }));
  assert.match(testCommand, /tests/i);
  assert.match(testCommand, /12 passed/);

  const approval = plain(makeEvent({ type: 'waiting_for_user', message: 'Approve shell command?' }));
  assert.match(approval, /WAITING/);
  assert.match(approval, /Approve shell command\?/);

  assert.match(plain(makeEvent({ type: 'queued' })), /queued/);
  assert.match(plain(makeEvent({ type: 'turn_started' })), /started/);
  assert.match(plain(makeEvent({ type: 'phase', phase: 'editing_files' })), /editing_files/);
  assert.match(plain(makeEvent({ type: 'completed' })), /completed/);
  assert.match(plain(makeEvent({ type: 'failed', error: 'boom' })), /failed.*boom/);
  assert.match(plain(makeEvent({ type: 'cancelled' })), /cancelled/);
  assert.match(plain(makeEvent({ type: 'rate_limited', error: 'slow down' })), /rate/i);
  assert.match(plain(makeEvent({ type: 'connection_state', state: 'reconnected' })), /reconnected/);
  assert.match(plain(makeEvent({ type: 'unknown', message: 'mystery' })), /mystery/);

  // Colors: on when requested, off for plain output.
  const colored = formatEventLine(makeEvent({ type: 'waiting_for_user', message: 'approve' }), { color: true });
  assert.match(colored, /\u001b\[/);
  assert.equal(approval.includes('\u001b['), false);

  // NDJSON: one line, valid JSON, secrets redacted.
  const jsonLine = formatEventLine(makeEvent({ type: 'assistant_message', message: 'password=hunter2 Bearer abcdef1234567890' }), { json: true });
  assert.equal(jsonLine.includes('\n'), false);
  const parsed = JSON.parse(jsonLine) as BridgeEvent;
  assert.equal(parsed.type, 'assistant_message');
  assert.equal(jsonLine.includes('hunter2'), false);
  assert.equal(jsonLine.includes('abcdef1234567890'), false);
});

// --- Client ---

test('client: argument parsing, discovery selection, and list formatting', () => {
  const parsed = parseMonitorArgs(['--pid', '1234', '--session', 's1', '--thread', 't1', '--after', '7', '--json', '--no-color'], {}, true);
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.options!.pid, 1234);
  assert.equal(parsed.options!.sessionId, 's1');
  assert.equal(parsed.options!.threadId, 't1');
  assert.equal(parsed.options!.afterSequence, 7);
  assert.equal(parsed.options!.json, true);
  assert.equal(parsed.options!.color, false);

  assert.equal(parseMonitorArgs(['--help'], {}, false).help, true);
  assert.ok(parseMonitorArgs(['--pid', 'abc']).error);
  assert.ok(parseMonitorArgs(['--bogus']).error);
  const defaultColor = parseMonitorArgs(['--json'], {}, true).options!;
  assert.equal(defaultColor.color, true);

  const record: MonitorInstanceRecord = {
    instanceId: 'i1', pid: 42, startedAt: '2026-01-01T00:00:00.000Z', version: '1.0.0',
    mode: 'stdio', projectRoot: '/tmp/p', url: 'http://127.0.0.1:1234', token: 'secret-token',
  };
  assert.equal(formatInstanceLine(record).includes('secret-token'), false);
});

test('client: streams events, reconnects after bridge restart, and shows turn completion', async () => {
  const dir = await tempDir();
  const out: string[] = [];
  const err: string[] = [];
  const controller = new AbortController();
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 25)));

  const firstFixture = await makeSessions();
  const first = await MonitorServer.start({ sessions: firstFixture.manager, projectRoot: '/tmp/project-one', mode: 'stdio', registryDir: dir });
  const options: MonitorOptions = { list: false, help: false, json: false, color: false, afterSequence: 0, projectRoot: '/tmp/project-one' };

  const running = followMonitor(options, {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    signal: controller.signal,
    sleep,
    discovery: () => listMonitorInstances(dir),
  });

  try {
    await waitFor(() => out.some((line) => line.includes('Connected to freebuff-mcp bridge')));
    firstFixture.events.append({ sessionId: 'session-1', turnId: 'turn-1', threadId: 'thread-1', type: 'assistant_message', message: 'hello \u001b[31mworld\u001b[0m' });
    await waitFor(() => out.some((line) => line.includes('hello world')));
    assert.equal(out.some((line) => line.includes('\u001b[')), false);

    // Simulate a bridge drop: shutdown event, then a fresh bridge process.
    await first.close();
    await waitFor(() => out.concat(err).some((line) => /shutting down/i.test(line)));

    const secondFixture = await makeSessions();
    const second = await MonitorServer.start({ sessions: secondFixture.manager, projectRoot: '/tmp/project-one', mode: 'stdio', registryDir: dir });
    try {
      await waitFor(() => out.filter((line) => line.includes('Connected to freebuff-mcp bridge')).length >= 2);
      secondFixture.events.append({ sessionId: 'session-1', turnId: 'turn-2', threadId: 'thread-1', type: 'completed', state: 'completed' });
      await waitFor(() => out.some((line) => /turn completed/i.test(line)));
      assert.equal(err.length, 0);
    } finally {
      controller.abort();
      await running;
      await second.close();
    }
  } finally {
    if (!controller.signal.aborted) {
      controller.abort();
      await running;
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('client: waits for a live bridge, then exits cleanly on abort', async () => {
  const dir = await tempDir();
  const out: string[] = [];
  const err: string[] = [];
  const controller = new AbortController();
  const options: MonitorOptions = { list: false, help: false, json: false, color: false, afterSequence: 0 };
  const running = followMonitor(options, {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    signal: controller.signal,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
    discovery: async () => [],
  });
  await waitFor(() => err.some((line) => /Waiting for/.test(line)));
  controller.abort();
  await running;
  assert.equal(out.length, 0);
  await fs.rm(dir, { recursive: true, force: true });
});

// --- Live CLI chat streamer ---

test('cli chat streamer: incrementally streams user prompt, assistant text, tools, commands, file changes, and skips reasoning', () => {
  const events: Array<Record<string, unknown>> = [];
  const streamer = new CliChatStreamer('thread-live', (event) => { events.push(event as unknown as Record<string, unknown>); });

  // Seed prior history so it is never replayed.
  streamer.seedExisting([
    { id: 'u-old', variant: 'user', content: 'old prompt' },
    { id: 'a-old', variant: 'ai', blocks: [{ type: 'text', textType: 'text', content: 'old reply' }] },
  ]);
  assert.equal(events.length, 0);

  // User prompt emitted at turn start (with secret redaction).
  streamer.emitPrompt('Fix bug with token=supersecret123');
  assert.equal(events.length, 1);
  assert.equal(events[0]!.type, 'turn_started');
  assert.equal((events[0]!.metadata as Record<string, unknown>)?.role, 'user');
  assert.equal(String(events[0]!.message).includes('supersecret123'), false);
  const formattedUser = formatEventLine(makeEvent({ type: 'turn_started', message: String(events[0]!.message), metadata: { role: 'user' } }), { color: false });
  assert.match(formattedUser, /\[user\] Fix bug/);

  // Poll 1: skip reasoning and incomplete text, while reporting tool activity.
  streamer.ingest([
    { id: 'u-old', variant: 'user', content: 'old prompt' },
    { id: 'a-old', variant: 'ai', blocks: [{ type: 'text', textType: 'text', content: 'old reply' }] },
    { id: 'u-new', variant: 'user', content: 'Fix bug with token=supersecret123' },
    {
      id: 'a-new',
      variant: 'ai',
      isComplete: false,
      blocks: [
        { type: 'text', textType: 'reasoning', content: 'secret chain of thought' },
        { type: 'text', textType: 'text', content: 'Checking the repo...' },
        { type: 'tool', toolCallId: 'tc-1', toolName: 'write_file', input: { path: 'src/demo.ts' } },
        { type: 'tool', toolCallId: 'tc-2', toolName: 'run_terminal_command', input: { command: 'pnpm test' } },
      ],
    },
  ]);

  assert.equal(events.some((e) => String(e.message ?? '').includes('chain of thought')), false, 'hidden reasoning must never stream');
  assert.equal(events.some((e) => e.type === 'assistant_delta'), false);
  assert.ok(events.some((e) => e.type === 'tool_started' && e.tool === 'write_file' && Array.isArray(e.files) && (e.files as string[]).includes('src/demo.ts')));
  assert.ok(events.some((e) => e.type === 'command_started' && e.command === 'pnpm test' && e.phase === 'running_tests'));
  const writeStarted = events.find((e) => e.type === 'tool_started' && e.tool === 'write_file');
  assert.equal((writeStarted?.metadata as Record<string, unknown> | undefined)?.toolCallId, 'tc-1');
  const commandStarted = events.find((e) => e.type === 'command_started');
  assert.equal((commandStarted?.metadata as Record<string, unknown> | undefined)?.toolCallId, 'tc-2');

  // Poll 2: incremental text delta + tool outputs arrive -> file_changed, tool_finished, command_finished.
  const beforeCount = events.length;
  streamer.ingest([
    { id: 'u-old', variant: 'user', content: 'old prompt' },
    { id: 'a-old', variant: 'ai', blocks: [{ type: 'text', textType: 'text', content: 'old reply' }] },
    { id: 'u-new', variant: 'user', content: 'Fix bug with token=supersecret123' },
    {
      id: 'a-new',
      variant: 'ai',
      isComplete: true,
      blocks: [
        { type: 'text', textType: 'reasoning', content: 'secret chain of thought' },
        { type: 'text', textType: 'text', content: 'Checking the repo... Done!' },
        { type: 'tool', toolCallId: 'tc-1', toolName: 'write_file', input: { path: 'src/demo.ts' }, output: 'wrote src/demo.ts' },
        { type: 'tool', toolCallId: 'tc-2', toolName: 'run_terminal_command', input: { command: 'pnpm test' }, output: 'All 10 tests passed, api_key=sk-123456789' },
      ],
    },
  ]);

  const added = events.slice(beforeCount);
  assert.ok(added.some((e) => e.type === 'assistant_message' && e.message === 'Checking the repo... Done!'));
  const messageEvent = added.find((e) => e.type === 'assistant_message');
  assert.equal((messageEvent?.metadata as Record<string, unknown> | undefined)?.blockKey, 'a-new:b1');
  assert.ok(added.some((e) => e.type === 'file_changed' && Array.isArray(e.files) && (e.files as string[]).includes('src/demo.ts')));
  assert.ok(added.some((e) => e.type === 'tool_finished' && e.tool === 'write_file'));
  assert.ok(added.some((e) => e.type === 'command_finished' && e.command === 'pnpm test' && e.phase === 'running_tests' && !String(e.message).includes('sk-123456789')));
  const writeFinished = added.find((e) => e.type === 'tool_finished' && e.tool === 'write_file');
  assert.equal((writeFinished?.metadata as Record<string, unknown> | undefined)?.toolCallId, 'tc-1');
  assert.equal(streamer.hasEmittedAssistantText('Checking the repo... Done!'), true);
});

test('cli completion: startAgentRun request failed fails fast instead of hanging', async () => {
  const { waitForCliTurnEnd } = await import('../src/pty.js');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'freebuff-start-fail-home-'));
  const cwd = path.join(home, 'proj');
  const originalHomedir = os.homedir;
  (os as unknown as { homedir: () => string }).homedir = () => home;
  try {
    const convId = '2026-12-21T10-32-43.443Z';
    const chatDir = path.join(home, '.config', 'manicode', 'projects', 'proj', 'chats', convId);
    await fs.mkdir(chatDir, { recursive: true });
    await fs.writeFile(path.join(chatDir, 'log.jsonl'), JSON.stringify({ level: 'ERROR', msg: 'startAgentRun request failed' }) + '\n', 'utf8');
    const result = await waitForCliTurnEnd(cwd, convId, { capturedAtMs: Date.now() - 1000, runStateMtimeMs: 0, logBytes: 0, logMtimeMs: 0 }, undefined, 5_000);
    assert.equal(result.state, 'failed');
    assert.equal(result.proven, true);
    assert.match(result.error ?? '', /startAgentRun request failed/i);
  } finally {
    (os as unknown as { homedir: () => string }).homedir = originalHomedir;
    await fs.rm(home, { recursive: true, force: true });
  }
});
