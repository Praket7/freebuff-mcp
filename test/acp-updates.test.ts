import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { AcpTurnStream } from '../src/acp-updates.js';
import { EventStore } from '../src/bridge/event-store.js';
import type { BackendEventInput } from '../src/bridge/types.js';

/** Stream `events` for one turn and return what the client receives. */
async function updatesFor(events: BackendEventInput[], notify: (update: any) => Promise<void> = async () => undefined): Promise<any[]> {
  const store = new EventStore();
  const updates: any[] = [];
  const append = (turnId: string, event: BackendEventInput) => store.append({ sessionId: 's', threadId: 't', turnId, ...event });
  append('earlier', { type: 'assistant_message', message: 'earlier turn' });
  const stream = new AcpTurnStream(store, 'turn', path.resolve('/project'), async (update) => { await notify(update); updates.push(update); });
  for (const event of events) append('turn', event);
  append('other', { type: 'assistant_message', message: 'other turn' });
  await stream.close();
  append('turn', { type: 'assistant_message', message: 'after close' });
  await new Promise((resolve) => setImmediate(resolve));
  return updates;
}
const texts = (updates: any[]) => updates.map((update) => update.content.text);

test('acp updates: a paragraph break separates messages but not the parts of one', async () => {
  assert.deepEqual(texts(await updatesFor([
    { type: 'assistant_delta', message: 'First', metadata: { blockKey: 'a' } },
    { type: 'assistant_delta', message: ' part', metadata: { blockKey: 'a' } },
    { type: 'assistant_message', message: 'Second', metadata: { blockKey: 'b' } },
    { type: 'assistant_delta', message: ' (Desktop delta)' },
  ])), ['First', ' part', '\n\nSecond', ' (Desktop delta)']);
});

test('acp updates: tool calls carry a kind and absolute paths, and only calls with an id are sent', async () => {
  const [call, done, ...rest] = await updatesFor([
    { type: 'command_started', message: 'terminal text without an id' },
    { type: 'tool_started', tool: 'write_file', files: ['src/a.ts'], metadata: { toolCallId: 'c1' } },
    { type: 'tool_finished', tool: 'write_file', metadata: { toolCallId: 'c1' } },
    { type: 'tool_finished', tool: 'write_file', metadata: { toolCallId: 'never-started' } },
  ]);
  assert.deepEqual(call, { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'write_file src/a.ts', kind: 'edit', status: 'in_progress', locations: [{ path: path.resolve('/project/src/a.ts') }] });
  assert.deepEqual(done, { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' });
  assert.deepEqual(rest, []);
});

test('acp updates: many events keep their order, and a failed send does not stop the rest', async () => {
  const expected = Array.from({ length: 230 }, (_, i) => `${i}`);
  let sent = 0;
  const updates = await updatesFor(expected.map((message) => ({ type: 'assistant_delta', message })), async () => {
    await new Promise((resolve) => setImmediate(resolve));
    if (sent++ === 0) throw new Error('client gone');
  });
  assert.deepEqual(texts(updates), expected.slice(1));
});
