import assert from 'node:assert/strict';
import test from 'node:test';
import { createV2ServerFromAdapter, type V2Adapter } from '../src/mcp-v2.js';
import type { CompositeBackend } from '../src/backends/backend.js';
import { SessionManager } from '../src/bridge/session-manager.js';
import { TurnManager } from '../src/bridge/turn-manager.js';
import type { BackendEventInput, BridgeEvent, FreebuffBackend } from '../src/bridge/types.js';
import { CliChatStreamer } from '../src/monitor/cli-chat-stream.js';
import { parseMonitorArgs } from '../src/monitor/client.js';
import { MonitorRenderer, formatConnectionBanner, formatEventLine } from '../src/monitor/format.js';
import { MonitorServer } from '../src/monitor/server.js';

function makeEvent(overrides: Record<string, unknown>): BridgeEvent {
  return {
    sequence: 1,
    timestamp: '2026-01-01T10:00:00.000Z',
    type: 'phase',
    ...overrides,
  } as unknown as BridgeEvent;
}

function makeToolEvent(
  server: ReturnType<typeof createV2ServerFromAdapter>,
  name: string,
): { handler: (args: unknown, ctx: unknown) => Promise<{ structuredContent?: Record<string, unknown>; isError?: boolean }> } {
  return (server as unknown as { _registeredTools: Record<string, { handler: (args: unknown, ctx: unknown) => Promise<{ structuredContent?: Record<string, unknown>; isError?: boolean }> }> })._registeredTools[name]!;
}

function toolContext() {
  return { mcpReq: { _meta: {}, signal: new AbortController().signal, notify: async () => undefined } };
}

// --- Feature 1: live thinking streaming ---

test('CliChatStreamer streams redacted thinking chunks in metadata without message or assistant text tracking', () => {
  const events: BackendEventInput[] = [];
  const streamer = new CliChatStreamer('thread-live', (event) => { events.push(event); });

  streamer.ingest([{
    id: 'a1',
    variant: 'ai',
    blocks: [{ type: 'text', textType: 'reasoning', content: 'First part password=hunter2 Bearer abcdef1234567890' }],
  }]);

  assert.equal(events.length, 1, 'one thinking chunk emitted');
  const first = events[0]!;
  assert.equal(first.type, 'phase');
  assert.equal(first.phase, 'planning');
  assert.equal(first.message, undefined, 'event.message stays undefined so old expectations stay green');
  const metadata = first.metadata as { role?: string; thinking?: string; blockKey?: string };
  assert.equal(metadata.role, 'thinking');
  assert.equal(typeof metadata.thinking, 'string');
  assert.ok(metadata.thinking!.includes('First part'));
  assert.equal(metadata.thinking!.includes('hunter2'), false, 'thinking text is redacted');
  assert.ok(metadata.blockKey);

  // Incremental: only the new suffix is streamed on the next poll.
  streamer.ingest([{
    id: 'a1',
    variant: 'ai',
    blocks: [{ type: 'text', textType: 'reasoning', content: 'First part password=hunter2 Bearer abcdef1234567890 second part' }],
  }]);
  assert.equal(events.length, 2, 'second delta emitted');
  const second = events[1]!;
  assert.equal(second.message, undefined);
  assert.equal((second.metadata as { thinking?: string }).thinking, ' second part');

  // Reasoning is never recorded as visible assistant text.
  assert.equal(streamer.hasEmittedAssistantText('First part password=hunter2 Bearer abcdef1234567890 second part'), false);

  // Visible assistant text is still tracked and emitted.
  streamer.ingest([{
    id: 'a1',
    variant: 'ai',
    blocks: [
      { type: 'text', textType: 'reasoning', content: 'First part password=hunter2 Bearer abcdef1234567890 second part' },
      { type: 'text', content: 'Visible answer' },
    ],
  }]);
  const visible = events.find((event) => event.type === 'assistant_delta');
  assert.ok(visible, 'visible assistant delta emitted');
  assert.equal(visible!.message, 'Visible answer');
  assert.equal(events.filter((event) => (event.metadata as { role?: string } | undefined)?.role === 'thinking').length, 2, 'no duplicate thinking event');
  assert.equal(streamer.hasEmittedAssistantText('Visible answer'), true);
});

// --- Feature 2: upgraded terminal UI ---

test('formatConnectionBanner renders a plain boxed header with bridge, project, sessions, and flags', () => {
  const banner = formatConnectionBanner({
    version: '9.9.9',
    pid: 4242,
    instanceId: 'abcdef1234567890',
    mode: 'stdio',
    url: 'http://127.0.0.1:9999',
    projectRoot: 'C:\\work\\myproject',
    sessions: [{ id: 'session-1', state: 'ready', model: 'gpt-x', backendSessionId: 'thread-1' }],
    thinking: true,
    verbose: false,
    compact: false,
    color: false,
  });
  assert.ok(banner.includes('freebuff-mcp monitor v9.9.9'));
  assert.ok(banner.includes('Connected to freebuff-mcp bridge abcdef12'));
  assert.ok(banner.includes('4242'));
  assert.ok(banner.includes('stdio'));
  assert.ok(banner.includes('http://127.0.0.1:9999'));
  assert.ok(banner.includes('myproject'));
  assert.ok(banner.includes('session-1'));
  assert.ok(banner.includes('model gpt-x'));
  assert.ok(banner.includes('thread thread-1'));
  assert.ok(banner.includes('thinking on'));
  assert.ok(banner.includes('verbose off'));
  assert.ok(banner.includes('compact off'));
  assert.ok(banner.startsWith('╭'));
  assert.ok(banner.trimEnd().split('\n').at(-1)!.startsWith('╰'));
  assert.equal(banner.includes('\x1b['), false, 'no ANSI in plain mode');
});

test('MonitorRenderer groups consecutive thinking and assistant chunks under one header', () => {
  const renderer = new MonitorRenderer({ color: false });
  const outputs = [
    renderer.render(makeEvent({ type: 'phase', phase: 'planning', metadata: { role: 'thinking', thinking: 'step one' } })),
    renderer.render(makeEvent({ type: 'phase', phase: 'planning', metadata: { role: 'thinking', thinking: 'step two' } })),
    renderer.render(makeEvent({ type: 'assistant_delta', message: 'Hello ' })),
    renderer.render(makeEvent({ type: 'assistant_delta', message: 'world' })),
  ];
  const all = outputs.join('\n');
  assert.equal(all.split('💭 Thinking').length - 1, 1, 'thinking header printed once');
  assert.equal(all.split('🤖 Assistant').length - 1, 1, 'assistant header printed once');
  assert.equal(outputs[0]!.includes('step one'), true);
  assert.equal(outputs[1]!.includes('Thinking'), false, 'continuation chunk has no header');
  assert.equal(outputs[1]!.includes('step two'), true);
  assert.equal(outputs[3]!.includes('Assistant'), false, 'assistant continuation has no header');
  assert.equal(outputs[3]!.includes('world'), true);
});

test('MonitorRenderer hides thinking with --no-thinking', () => {
  const renderer = new MonitorRenderer({ color: false, thinking: false });
  const out = renderer.render(makeEvent({ type: 'phase', phase: 'planning', metadata: { role: 'thinking', thinking: 'secret thinking' } }));
  assert.equal(out, '');
  assert.equal(formatEventLine(makeEvent({ type: 'phase', phase: 'planning', metadata: { role: 'thinking', thinking: 'secret thinking' } }), { color: false, thinking: false }), '');
});

test('MonitorRenderer compacts long tool output by default and shows all of it with --verbose', () => {
  const lines = Array.from({ length: 12 }, (_, index) => `line-${index}`);
  const event = makeEvent({ type: 'tool_finished', tool: 'read_files', message: lines.join('\n') });

  const compact = new MonitorRenderer({ color: false }).render(event);
  assert.ok(compact.includes('line-0'));
  assert.ok(compact.includes('line-5'));
  assert.equal(compact.includes('line-11'), false, 'later lines are cut in compact mode');
  assert.ok(compact.includes('… (+'));
  assert.ok(compact.includes('--verbose'));

  const verbose = new MonitorRenderer({ color: false, verbose: true }).render(event);
  assert.ok(verbose.includes('line-11'));
  assert.equal(verbose.includes('… (+'), false);
});

test('MonitorRenderer shows a yellow alert banner on waiting_for_user', () => {
  const out = new MonitorRenderer({ color: false }).render(makeEvent({ type: 'waiting_for_user', message: 'approve shell command' }));
  assert.ok(out.includes('⚠ WAITING FOR USER APPROVAL / INPUT'));
  assert.ok(out.includes('approve shell command'));
  assert.ok(out.includes('╭'));
  assert.ok(out.includes('╰'));
});

test('MonitorRenderer prints model selection and a turn summary with elapsed time and file count', () => {
  const renderer = new MonitorRenderer({ color: false });
  const modelLine = renderer.render(makeEvent({
    type: 'connection_state',
    state: 'model_selected',
    message: 'gpt-x',
    metadata: { model: 'gpt-x' },
  }));
  assert.ok(modelLine.includes('⚙ Model set: gpt-x'));

  renderer.render(makeEvent({ type: 'turn_started', message: 'do the work', metadata: { role: 'user' }, timestamp: '2026-01-01T10:00:00.000Z' }));
  renderer.render(makeEvent({ type: 'file_changed', tool: 'str_replace', files: ['a.ts'], timestamp: '2026-01-01T10:00:02.000Z' }));
  renderer.render(makeEvent({ type: 'file_changed', tool: 'write_file', files: ['b.ts'], timestamp: '2026-01-01T10:00:04.000Z' }));
  const done = renderer.render(makeEvent({ type: 'completed', timestamp: '2026-01-01T10:00:12.400Z' }));
  assert.ok(done.includes('✅ Turn completed'));
  assert.ok(done.includes('12.4s'));
  assert.ok(done.includes('2 files changed'));

  const failed = renderer.render(makeEvent({ type: 'failed', error: 'boom' }));
  assert.ok(failed.includes('❌ Turn failed'));
  assert.ok(failed.includes('boom'));
  const cancelled = renderer.render(makeEvent({ type: 'cancelled' }));
  assert.ok(cancelled.includes('⏹ Turn cancelled'));
});

test('MonitorRenderer emits no ANSI codes when color is disabled', () => {
  const renderer = new MonitorRenderer({ color: false });
  const events = [
    makeEvent({ type: 'turn_started', message: 'hi', metadata: { role: 'user' } }),
    makeEvent({ type: 'phase', phase: 'planning', metadata: { role: 'thinking', thinking: 'hmm' } }),
    makeEvent({ type: 'assistant_delta', message: 'answer' }),
    makeEvent({ type: 'tool_started', tool: 'read_files', files: ['a.ts'] }),
    makeEvent({ type: 'command_started', command: 'pnpm test', phase: 'running_tests' }),
    makeEvent({ type: 'waiting_for_user', message: 'wait' }),
    makeEvent({ type: 'completed' }),
  ];
  const out = events.map((event) => renderer.render(event)).join('\n');
  assert.equal(out.includes('\x1b['), false);
  assert.ok(out.length > 0);
});

test('parseMonitorArgs accepts --no-thinking, --verbose, and --compact', () => {
  const defaults = parseMonitorArgs([], {}, false).options!;
  assert.equal(defaults.thinking, true);
  assert.equal(defaults.verbose, false);
  assert.equal(defaults.compact, false);

  const parsed = parseMonitorArgs(['--no-thinking', '--verbose', '--compact'], {}, false);
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.options!.thinking, false);
  assert.equal(parsed.options!.verbose, true);
  assert.equal(parsed.options!.compact, true);
});

// --- Feature 3: model selection on create_thread / start_thread ---

interface FakeModelCall { id: string; model: string; harnessId?: string }

function makeModelAdapter(options: { throwOnModel?: boolean; backend?: 'cli' | 'desktop'; canSetModel?: boolean } = {}) {
  const calls: FakeModelCall[] = [];
  const backendKind = options.backend ?? 'cli';
  const backend = {
    kind: backendKind,
    createSession: async ({ cwd }: { cwd: string }) => ({
      id: 'handle-1',
      backend: backendKind,
      backendSessionId: backendKind === 'cli' ? 'thread-1' : undefined,
      cwd,
    }),
    probe: async () => ({
      backend: backendKind,
      connection: 'connected',
      authorization: backendKind === 'desktop' ? 'write_authorized' : 'none',
      liveProgress: 'unavailable',
      canCreateSession: true,
      canSendMessage: true,
      canStop: true,
      canResume: true,
      canSetModel: options.canSetModel ?? true,
      canSetReasoning: true,
      notes: [],
    }),
    setModel: async (session: { id: string }, model: string, harnessId?: string) => {
      calls.push({ id: session.id, model, harnessId });
      if (options.throwOnModel) throw new Error('model not allowed');
      return { ok: true };
    },
    dispose: () => undefined,
  };
  const sessions = new SessionManager(backend as unknown as FreebuffBackend);
  const adapter: V2Adapter = {
    backend: backend as unknown as CompositeBackend,
    sessions,
    turns: new TurnManager(sessions),
  };
  const server = createV2ServerFromAdapter(adapter);
  return { adapter, server, calls };
}

test('create_thread sets the requested model, returns it, records it on the session, and emits model_selected', async () => {
  const { adapter, server, calls } = makeModelAdapter();
  const createThread = makeToolEvent(server, 'create_thread');
  const response = await createThread.handler({ cwd: process.cwd(), model: 'gpt-x', harnessId: 'codebuff' }, toolContext());
  const body = response.structuredContent!;
  assert.equal(body.ok, true);
  assert.equal(body.model, 'gpt-x');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.model, 'gpt-x');
  assert.equal(calls[0]!.harnessId, 'codebuff');
  assert.equal(calls[0]!.id, 'handle-1');

  const listed = adapter.sessions.listSessions();
  const session = listed.find((entry) => entry.id === body.sessionId);
  assert.ok(session, 'session listed');
  assert.equal((session as unknown as { model?: string }).model, 'gpt-x');

  const events = adapter.sessions.events.read({ limit: 50 }).events;
  const modelEvent = events.find((event) => event.type === 'connection_state' && event.state === 'model_selected');
  assert.ok(modelEvent, 'model_selected event emitted');
  assert.equal(modelEvent!.message, 'gpt-x');
  assert.deepEqual(modelEvent!.metadata, { model: 'gpt-x' });

  const outputSchema = (server as unknown as { _registeredTools: Record<string, { outputSchema?: { safeParse: (value: unknown) => { success: boolean } } }> })._registeredTools.create_thread!.outputSchema;
  assert.equal(outputSchema?.safeParse(body).success, true, 'output matches schema');
});

test('start_thread uses FREEBUFF_DEFAULT_MODEL when model is omitted', async () => {
  const { server, calls } = makeModelAdapter();
  const previous = process.env.FREEBUFF_DEFAULT_MODEL;
  process.env.FREEBUFF_DEFAULT_MODEL = 'env-model';
  try {
    const startThread = makeToolEvent(server, 'start_thread');
    const response = await startThread.handler({ cwd: process.cwd() }, toolContext());
    const body = response.structuredContent!;
    assert.equal(body.ok, true);
    assert.equal(body.model, 'env-model');
    assert.equal(calls[0]!.model, 'env-model');
  } finally {
    if (previous === undefined) delete process.env.FREEBUFF_DEFAULT_MODEL;
    else process.env.FREEBUFF_DEFAULT_MODEL = previous;
  }
});

test('create_thread fails cleanly when setModel throws', async () => {
  const { server, calls } = makeModelAdapter({ throwOnModel: true });
  const createThread = makeToolEvent(server, 'create_thread');
  const response = await createThread.handler({ cwd: process.cwd(), model: 'bad-model' }, toolContext());
  const body = response.structuredContent as Record<string, unknown>;
  assert.equal(body.ok, false);
  assert.equal(typeof body.code, 'string');
  assert.equal(calls.length, 1, 'setModel was attempted once');
});

test('set_model updates the session model shown by listSessions and the monitor /sessions route', async () => {
  const { adapter, server } = makeModelAdapter();
  const createThread = makeToolEvent(server, 'create_thread');
  const created = await createThread.handler({ cwd: process.cwd() }, toolContext());
  const sessionId = (created.structuredContent as { sessionId: string }).sessionId;

  const setModel = makeToolEvent(server, 'set_model');
  const updated = await setModel.handler({ threadId: 'thread-1', model: 'new-model' }, toolContext());
  assert.equal(updated.structuredContent?.ok, true);

  const listed = adapter.sessions.listSessions();
  assert.equal((listed.find((entry) => entry.id === sessionId) as unknown as { model?: string }).model, 'new-model');

  const monitor = await MonitorServer.start({
    sessions: { listSessions: () => adapter.sessions.listSessions(), events: adapter.sessions.events },
    projectRoot: process.cwd(),
    instanceId: 'ux-model-instance',
    token: 'ux-model-token',
    register: false,
  });
  try {
    const response = await fetch(`${monitor.url}/sessions`, {
      headers: { Authorization: 'Bearer ux-model-token', Accept: 'application/json' },
    });
    assert.equal(response.status, 200);
    const payload = await response.json() as { sessions?: Array<Record<string, unknown>> };
    const match = payload.sessions?.find((entry) => entry.id === sessionId);
    assert.ok(match, 'session present in /sessions');
    assert.equal(match!.model, 'new-model');
  } finally {
    await monitor.close();
  }
});
