import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';

/**
 * Stand-in CLI that acts out the scenario named in the prompt. It records each
 * launch in `launches`, next to the project folder.
 */
const FAKE_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const cwd = process.argv[process.argv.indexOf('--cwd') + 1];
const key = path.basename(cwd) + '--' + createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12);
const resumed = process.argv.indexOf('--continue');
const chat = path.join(process.env.HOME, '.config', 'manicode', 'projects', key, 'chats', resumed > 0 ? process.argv[resumed + 1] : 'chat-' + process.pid);
fs.mkdirSync(chat, { recursive: true });
fs.appendFileSync(path.join(process.env.HOME, 'launches'), process.pid + '\\n');
const log = (level, msg, data) => fs.appendFileSync(path.join(chat, 'log.jsonl'), JSON.stringify({ level, pid: process.pid, msg, data }) + '\\n');
const messages = (blocks) => fs.writeFileSync(path.join(chat, 'chat-messages.json'), JSON.stringify([{ id: 'reply-' + process.pid + '-' + turn, variant: 'ai', isComplete: true, blocks }]));
let turn = 0;
log('DEBUG', 'Enhanced CLI fingerprint generated successfully');
process.stdin.setRawMode(true);
process.stdout.write('Enter a coding task or / for commands\\r\\n');
let input = '';
const turnState = (value) => fs.writeFileSync(path.join(chat, 'run-state.json'), JSON.stringify({ turnState: value }));
process.stdin.on('data', (chunk) => {
  if (chunk.includes('\\x03')) return turnState('idle');
  input += chunk;
  if (!input.endsWith('\\r')) return;
  const prompt = input;
  input = '';
  turn += 1;
  if (prompt.includes('scenario:refused')) return process.stdout.write('Too many Freebuff sessions on this network. Try again after another session finishes.\\r\\n');
  log('INFO', '[message-queue] Processing next message from queue');
  if (prompt.includes('scenario:waiting')) return turnState('waiting_for_user');
  if (prompt.includes('scenario:session-end')) {
    log('ERROR', 'Agent execution failed', { error: { responseBody: JSON.stringify({ error: 'waiting_room_required', message: 'Your free session has ended.' }) } });
    return log('DEBUG', 'Main prompt finished', { outputType: 'error' });
  }
  const command = { type: 'tool', toolCallId: 'call-' + turn, toolName: 'run_terminal_command', input: { command: 'npm test' } };
  setTimeout(() => messages([{ type: 'text', content: 'Running the tests.' }, command]), 500);
  if (prompt.includes('scenario:crash')) return setTimeout(() => process.exit(1), 1500);
  setTimeout(() => {
    messages([{ type: 'text', content: 'Running the tests.' }, { ...command, output: 'all passed' }, { type: 'text', content: 'Done.' }]);
    log('DEBUG', 'Main prompt finished', { outputType: 'lastMessage' });
  }, 1500);
});
`;

interface Message { id?: number; method?: string; params?: any; result?: any; error?: { message: string } }

/** Run `serve-acp` against the stand-in CLI, as an ACP client does. */
async function withAgent(run: (agent: { prompt(text: string): Promise<Message>; updates: any[]; launches(): Promise<number>; cwd: string }) => Promise<void>): Promise<void> {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'freebuff-acp-cli-')));
  const cwd = path.join(home, 'proj');
  const bin = path.join(home, 'freebuff');
  await fs.mkdir(cwd);
  await fs.writeFile(bin, FAKE_CLI, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, FREEBUFF_MCP_CLI_MODE: 'pty', FREEBUFF_CLI_PATH: bin, FREEBUFF_MCP_MONITOR: '0' };
  delete env.FREEBUFF_PROJECT_KEY;
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve-acp'], { cwd: fileURLToPath(new URL('..', import.meta.url)), env, stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const waiting = new Map<number, (message: Message) => void>();
  const updates: any[] = [];
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(end + 1)) {
      const message = JSON.parse(buffer.slice(0, end)) as Message;
      if (message.method === 'session/update') updates.push(message.params.update);
      else waiting.get(message.id!)?.(message);
    }
  });
  let nextId = 1;
  const request = (method: string, params: unknown) => new Promise<Message>((resolve) => {
    waiting.set(nextId, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params })}\n`);
  });
  try {
    await request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    const { sessionId } = (await request('session/new', { cwd, mcpServers: [] })).result;
    await run({
      prompt: (text) => { updates.length = 0; return request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }); },
      updates,
      launches: async () => (await fs.readFile(path.join(home, 'launches'), 'utf8').catch(() => '')).split('\n').length - 1,
      cwd,
    });
  } finally {
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(force);
    await fs.rm(home, { recursive: true, force: true });
  }
}

const options = { skip: process.platform === 'win32' ? 'the stub CLI needs a POSIX PTY' : false, timeout: 60_000 };

test('acp cli: Freebuff starts with the first prompt, and each turn streams its own activity', options, () => withAgent(async ({ prompt, updates, launches }) => {
  assert.equal(await launches(), 0, 'opening a session launches nothing');
  for (const turn of [1, 2]) {
    assert.equal((await prompt('scenario:normal')).result?.stopReason, 'end_turn');
    assert.deepEqual(updates, [
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Running the tests.' } },
      { sessionUpdate: 'tool_call', toolCallId: `call-${turn}`, title: 'npm test', kind: 'execute', status: 'in_progress', rawInput: { command: 'npm test' } },
      { sessionUpdate: 'tool_call_update', toolCallId: `call-${turn}`, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'all passed' } }] },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\nDone.' } },
    ]);
  }
  assert.equal(await launches(), 1);
}));

test('acp cli: a turn that fails is a prompt error, and the session can be prompted again', options, () => withAgent(async ({ prompt, updates }) => {
  assert.match((await prompt('scenario:refused')).error?.message ?? '', /^FREEBUFF_ADMISSION_BLOCKED: /);
  assert.match((await prompt('scenario:session-end')).error?.message ?? '', /^FREEBUFF_SESSION_ENDED: Your free session has ended\./);
  assert.match((await prompt('scenario:crash')).error?.message ?? '', /^FREEBUFF_CLI_EXITED: /);
  assert.deepEqual(updates.at(-1), { sessionUpdate: 'tool_call_update', toolCallId: updates.at(-2).toolCallId, status: 'failed' }, 'the running command is closed');
  assert.equal((await prompt('scenario:normal')).result?.stopReason, 'end_turn');
}));

test('acp cli: prompts sent at once share one CLI', options, () => withAgent(async ({ prompt, launches }) => {
  const [first, second] = await Promise.all([prompt('scenario:normal'), prompt('scenario:normal')]);
  assert.equal(first.result?.stopReason, 'end_turn');
  assert.match(second.error?.message ?? '', /already has an active turn/);
  assert.equal(await launches(), 1);
}));

test('acp cli: a turn that waits for the user is an error, and the next prompt replaces it', options, () => withAgent(async ({ prompt }) => {
  assert.match((await prompt('scenario:waiting')).error?.message ?? '', /did not finish the turn/);
  assert.equal((await prompt('scenario:normal')).result?.stopReason, 'end_turn');
}));
