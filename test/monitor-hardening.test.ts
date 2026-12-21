import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventStore } from '../src/bridge/event-store.js';
import { CliChatStreamer, adaptivePollDelayMs } from '../src/monitor/cli-chat-stream.js';
import { followMonitor, type MonitorIO, type MonitorOptions } from '../src/monitor/client.js';
import { MonitorServer } from '../src/monitor/server.js';
import type { MonitorInstanceRecord } from '../src/monitor/registry.js';

function projectKey(cwd: string): string {
  return `${path.basename(cwd)}--${createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12)}`;
}

async function withHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'freebuff-monitor-hardening-'));
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  const previousKey = process.env.FREEBUFF_PROJECT_KEY;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.FREEBUFF_PROJECT_KEY;
  const originalHomedir = os.homedir;
  (os as unknown as { homedir: () => string }).homedir = () => home;
  try {
    return await fn(home);
  } finally {
    (os as unknown as { homedir: () => string }).homedir = originalHomedir;
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousUserProfile;
    if (previousKey === undefined) delete process.env.FREEBUFF_PROJECT_KEY; else process.env.FREEBUFF_PROJECT_KEY = previousKey;
    await fs.rm(home, { recursive: true, force: true });
  }
}

async function writeChatMessages(home: string, cwd: string, conversationId: string, messages: unknown[]): Promise<string> {
  const dir = path.join(home, '.config', 'manicode', 'projects', projectKey(cwd), 'chats', conversationId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'chat-meta.json'), JSON.stringify({ firstPrompt: 'monitor test', messageCount: messages.length }), 'utf8');
  await fs.writeFile(path.join(dir, 'log.jsonl'), '', 'utf8');
  await fs.writeFile(path.join(dir, 'chat-messages.json'), JSON.stringify(messages), 'utf8');
  return dir;
}

test('monitor chat stream: adaptive poll delay scales by file size without stopping', () => {
  assert.equal(adaptivePollDelayMs(0), 350);
  assert.equal(adaptivePollDelayMs(512 * 1024), 350);
  assert.equal(adaptivePollDelayMs(512 * 1024 + 1), 1000);
  assert.equal(adaptivePollDelayMs(2 * 1024 * 1024), 1000);
  assert.equal(adaptivePollDelayMs(2 * 1024 * 1024 + 1), 2000);
  assert.equal(adaptivePollDelayMs(10 * 1024 * 1024), 2000, 'large files slow down but keep streaming');
  assert.equal(adaptivePollDelayMs(10 * 1024 * 1024, 4000), 4000, 'explicit base is a floor');
  assert.equal(adaptivePollDelayMs(1000, 100), 100);
});

test('monitor chat stream: emitted-text hashes are bounded and evict the oldest block', () => {
  const streamer = new CliChatStreamer(undefined, () => undefined);
  assert.equal(streamer.hasEmittedAssistantText('never emitted'), false);
  const messages = Array.from({ length: 513 }, (_, index) => ({
    id: `msg-${index}`,
    variant: 'ai',
    content: `reply ${index}`,
  }));
  streamer.ingest(messages);
  assert.equal(streamer.hasEmittedAssistantText('reply 0'), false, 'oldest hash evicted past 512 entries');
  assert.equal(streamer.hasEmittedAssistantText('reply 1'), true, 'recent hashes retained');
  assert.equal(streamer.hasEmittedAssistantText('reply 512'), true, 'newest hash retained');
});

test('monitor chat stream: growing block updates its stored hash in place', () => {
  const streamer = new CliChatStreamer(undefined, () => undefined);
  streamer.ingest([{ id: 'a1', variant: 'ai', blocks: [{ type: 'text', content: 'hello' }] }]);
  assert.equal(streamer.hasEmittedAssistantText('hello'), true);
  streamer.ingest([{ id: 'a1', variant: 'ai', blocks: [{ type: 'text', content: 'hello world' }] }]);
  assert.equal(streamer.hasEmittedAssistantText('hello world'), true);
  assert.equal(streamer.hasEmittedAssistantText('hello'), false, 'same block key keeps only its latest hash');
});

test('monitor chat stream: stopAndFlush waits for an in-flight poll and flushes trailing messages', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    await fs.mkdir(cwd, { recursive: true });
    const conversationId = 'conv-flush';
    const baseMessage = { id: 'm1', variant: 'ai', content: 'seeded', isComplete: true };
    const file = path.join(await writeChatMessages(home, cwd, conversationId, [baseMessage]), 'chat-messages.json');

    const fsModule = fs as unknown as { readFile: (...args: unknown[]) => Promise<unknown> };
    const originalReadFile = fsModule.readFile;
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    let chatReadCalls = 0;
    let pollBlocked = false;
    fsModule.readFile = async (...args: unknown[]) => {
      const snapshot = await originalReadFile(...args);
      if (String(args[0]).endsWith('chat-messages.json')) {
        chatReadCalls += 1;
        if (chatReadCalls === 2) {
          // Second chat read is the first timed poll: hold it in flight.
          pollBlocked = true;
          await gate;
        }
      }
      return snapshot;
    };

    const events: Array<{ type?: string; message?: string }> = [];
    const streamer = new CliChatStreamer('thread-1', (event) => { events.push(event as { type?: string; message?: string }); }, 10);
    try {
      await streamer.start(cwd, conversationId);
      // First timed poll sees the change and blocks in readFile after taking its snapshot.
      const beforeTrailing = [baseMessage, { id: 'm2', variant: 'ai', content: 'before trailing', isComplete: true }];
      await fs.writeFile(file, JSON.stringify(beforeTrailing), 'utf8');
      const deadline = Date.now() + 2000;
      while (!pollBlocked && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(pollBlocked, true, 'timed poll started and is in flight');

      // Trailing message is written while the poll is still in flight.
      const withTrailing = [...beforeTrailing, { id: 'm3', variant: 'ai', content: 'trailing reply', isComplete: true }];
      await fs.writeFile(file, JSON.stringify(withTrailing), 'utf8');

      const stopping = streamer.stopAndFlush();
      releaseGate?.();
      await stopping;
      assert.ok(events.some((event) => event.message === 'before trailing'), 'in-flight poll applied');
      assert.ok(events.some((event) => event.type === 'assistant_message' && event.message === 'trailing reply'), 'trailing reply flushed after in-flight poll');
    } finally {
      releaseGate?.();
      fsModule.readFile = originalReadFile;
      await streamer.stopAndFlush().catch(() => undefined);
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

test('monitor server: thread-filtered SSE client ignores other threads without reading the store', async () => {
  const store = new EventStore();
  let readCalls = 0;
  const originalRead = store.read.bind(store);
  store.read = ((query?: Parameters<EventStore['read']>[0]) => {
    readCalls += 1;
    return originalRead(query);
  }) as EventStore['read'];

  const server = await MonitorServer.start({
    sessions: { listSessions: () => [], events: store },
    projectRoot: process.cwd(),
    instanceId: 'server-test',
    token: 'server-token',
    register: false,
  });
  const abort = new AbortController();
  try {
    const response = await fetch(`${server.url}/events?threadId=thread-1`, {
      headers: { Authorization: 'Bearer server-token', Accept: 'text/event-stream' },
      signal: abort.signal,
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const readsAfterConnect = readCalls;
    assert.ok(readsAfterConnect >= 1, 'initial backlog drain read the store');

    store.append({ sessionId: 's1', turnId: 't1', threadId: 'thread-2', type: 'phase', message: 'other thread' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(readCalls, readsAfterConnect, 'unrelated thread append must not trigger a store read');

    store.append({ sessionId: 's1', turnId: 't1', threadId: 'thread-1', type: 'phase', message: 'mine' });
    let text = '';
    const timer = setTimeout(() => abort.abort(), 2000);
    try {
      while (!text.includes('mine')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      clearTimeout(timer);
    }
    assert.ok(text.includes('mine'), 'event for the subscribed thread is streamed');
  } finally {
    abort.abort();
    await server.close();
  }
});

test('monitor client: bridge restart resets sequence to 0 and delivers event #1 despite --after', async () => {
  const encoder = new TextEncoder();
  const abort = new AbortController();
  const options: MonitorOptions = {
    list: false,
    help: false,
    json: true,
    color: false,
    afterSequence: 5,
    projectRoot: '/test-project',
  };
  const firstInstance: MonitorInstanceRecord = {
    instanceId: 'inst-1',
    pid: 111,
    startedAt: new Date().toISOString(),
    version: '1.0.0',
    mode: 'stdio',
    projectRoot: '/test-project',
    url: 'http://127.0.0.1:41001',
    token: 'token-1',
  };
  const secondInstance: MonitorInstanceRecord = {
    instanceId: 'inst-2',
    pid: 222,
    startedAt: new Date().toISOString(),
    version: '1.0.0',
    mode: 'stdio',
    projectRoot: '/test-project',
    url: 'http://127.0.0.1:41002',
    token: 'token-2',
  };
  let activeInstance: MonitorInstanceRecord = firstInstance;
  let secondAfterParam: string | null = null;
  let secondHadLastEventId = false;
  const lines: Array<Record<string, unknown>> = [];

  const eventFrame = (event: Record<string, unknown>): string =>
    `id: ${String(event.sequence)}\nevent: bridge_event\ndata: ${JSON.stringify(event)}\n\n`;
  const jsonResponse = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const isFirst = url.port === '41001';
    const auth = new Headers(init?.headers).get('authorization');
    assert.equal(auth, isFirst ? 'Bearer token-1' : 'Bearer token-2');
    if (url.pathname === '/health') {
      return jsonResponse({
        ok: true,
        instanceId: isFirst ? 'inst-1' : 'inst-2',
        pid: isFirst ? 111 : 222,
        mode: 'stdio',
        version: '1.0.0',
        projectRoot: '/test-project',
      });
    }
    if (url.pathname === '/sessions') return jsonResponse({ ok: true, sessions: [] });
    if (url.pathname === '/events') {
      if (isFirst) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(eventFrame({
              sequence: 6,
              sessionId: 's1',
              turnId: 't1',
              threadId: 'th1',
              timestamp: new Date().toISOString(),
              type: 'phase',
              message: 'from-bridge-1',
            })));
            controller.close();
            activeInstance = secondInstance;
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      secondAfterParam = url.searchParams.get('afterSequence');
      secondHadLastEventId = new Headers(init?.headers).has('last-event-id');
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(eventFrame({
            sequence: 1,
            sessionId: 's1',
            turnId: 't2',
            threadId: 'th2',
            timestamp: new Date().toISOString(),
            type: 'phase',
            message: 'from-bridge-2',
          })));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    throw new Error(`unexpected monitor fetch: ${url.pathname}`);
  }) as typeof fetch;

  const io: MonitorIO = {
    stdout: (line) => {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      lines.push(parsed);
      if (parsed.message === 'from-bridge-2') abort.abort();
    },
    stderr: () => undefined,
    signal: abort.signal,
    sleep: async () => { await new Promise<void>((resolve) => setTimeout(resolve, 5)); },
    discovery: async () => [activeInstance],
  };

  const safety = setTimeout(() => abort.abort(), 3000);
  try {
    await followMonitor(options, io);
    assert.ok(lines.some((event) => event.message === 'from-bridge-1' && event.sequence === 6), 'bridge 1 event delivered');
    const restarted = lines.find((event) => event.message === 'from-bridge-2');
    assert.ok(restarted, 'event #1 from restarted bridge delivered');
    assert.equal(restarted?.sequence, 1);
    assert.equal(secondAfterParam, null, 'restarted bridge must not receive afterSequence=5');
    assert.equal(secondHadLastEventId, false, 'restarted bridge must not receive Last-Event-ID=5');
  } finally {
    clearTimeout(safety);
    globalThis.fetch = originalFetch;
  }
});
