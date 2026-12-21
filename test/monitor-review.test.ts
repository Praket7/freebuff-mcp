import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CliChatStreamer } from '../src/monitor/cli-chat-stream.js';
import { isMonitorEnabled } from '../src/monitor/server.js';
import { listMonitorInstances, writeMonitorInstance } from '../src/monitor/registry.js';

test('monitor is disabled unless explicitly enabled or auto launch is requested', () => {
  assert.equal(isMonitorEnabled({}), false);
  assert.equal(isMonitorEnabled({ FREEBUFF_MCP_MONITOR: '1' }), true);
  assert.equal(isMonitorEnabled({ FREEBUFF_MCP_AUTO_MONITOR: 'turn' }), true);
  assert.equal(isMonitorEnabled({ FREEBUFF_MCP_MONITOR: '0', FREEBUFF_MCP_AUTO_MONITOR: 'turn' }), false);
  assert.equal(isMonitorEnabled({ FREEBUFF_MCP_AUTO_MONITOR: 'turn', CI: 'true' }), false);
});

test('CLI stream excludes reasoning from events even when mixed with visible text', () => {
  const events: unknown[] = [];
  const stream = new CliChatStreamer('thread', (event) => { events.push(event); });
  stream.ingest([{ id: 'a', variant: 'ai', blocks: [
    { type: 'text', textType: 'reasoning', content: 'private reasoning' },
    { type: 'text', content: 'public answer' },
  ] }]);
  assert.match(JSON.stringify(events), /public answer/);
  assert.doesNotMatch(JSON.stringify(events), /private reasoning/);
});

test('CLI stream redacts a credential split across incomplete snapshots', () => {
  const events: unknown[] = [];
  const stream = new CliChatStreamer('thread', (event) => { events.push(event); });
  stream.ingest([{ id: 'a', variant: 'ai', isComplete: false, content: 'api_key=secret' }]);
  assert.equal(events.length, 0);
  stream.ingest([{ id: 'a', variant: 'ai', isComplete: true, content: 'api_key=secretvalue' }]);
  assert.match(JSON.stringify(events), /REDACTED/);
  assert.doesNotMatch(JSON.stringify(events), /secretvalue/);
});

test('registry ignores unsafe files without deleting them and rejects path traversal', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'freebuff-monitor-review-'));
  const record = { instanceId: 'instance', pid: process.pid, startedAt: new Date().toISOString(), version: 'test', mode: 'stdio', projectRoot: dir, url: 'http://127.0.0.1:1234', token: 'a'.repeat(64) };
  try {
    await assert.rejects(() => writeMonitorInstance(dir, { ...record, instanceId: '../escape' }));
    await writeMonitorInstance(dir, record);
    await fs.writeFile(path.join(dir, 'invalid.json'), '{broken');
    if (process.platform !== 'win32') {
      await fs.writeFile(path.join(dir, 'public.json'), JSON.stringify({ ...record, instanceId: 'public' }), { mode: 0o644 });
      await fs.symlink(path.join(dir, 'instance.json'), path.join(dir, 'link.json'));
    }
    assert.deepEqual((await listMonitorInstances(dir)).map((item) => item.instanceId), ['instance']);
    await fs.access(path.join(dir, 'invalid.json'));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
