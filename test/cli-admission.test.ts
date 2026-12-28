import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { CliBackend } from '../src/backends/cli-backend.js';
import { DEFAULT_CLI_ACK_TIMEOUT_MS, cliAckTimeoutMs, detectCliPromptBlock, readCliTurnMarkers, waitForCliTurnEnd } from '../src/pty.js';

const REFUSAL = 'Not enough hours for Model X: an hour on it takes 3 hours. Choose another model or visit https://freebuff.com/plans.\nEnter: choose another model   Esc: back to draft';
const STARTING = 'Starting your model session… Your message is saved.\nEsc: back to draft';
const SESSION_OVER = { level: 'INFO', msg: '[chat-runtime] Freebuff session over; holding queued messages until rejoin' };
const STARTED = { level: 'INFO', msg: '[message-queue] Processing next message from queue' };
const FINISHED = { level: 'DEBUG', msg: 'Main prompt finished', data: { outputType: 'lastMessage' } };

async function withHome<T>(fn: (home: string, cwd: string) => Promise<T>): Promise<T> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'freebuff-admission-'));
  const cwd = path.join(home, 'proj');
  await fs.mkdir(cwd);
  const env = { HOME: process.env.HOME, FREEBUFF_PROJECT_KEY: process.env.FREEBUFF_PROJECT_KEY, FREEBUFF_CLI_PATH: process.env.FREEBUFF_CLI_PATH };
  const originalHomedir = os.homedir;
  process.env.HOME = home;
  delete process.env.FREEBUFF_PROJECT_KEY;
  (os as unknown as { homedir: () => string }).homedir = () => home;
  try {
    return await fn(home, cwd);
  } finally {
    (os as unknown as { homedir: () => string }).homedir = originalHomedir;
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await fs.rm(home, { recursive: true, force: true });
  }
}

/** Submit into an existing chat, append `records`, and return how the turn ends. */
async function endAfter(records: unknown[], screen: string, { ackMs = 5_000, timeoutMs = 5_000 } = {}) {
  return withHome(async (home, cwd) => {
    const key = `proj--${createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12)}`;
    const dir = path.join(home, '.config', 'manicode', 'projects', key, 'chats', 'conv');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'log.jsonl'), `${JSON.stringify(SESSION_OVER)}\n`);
    const baseline = await readCliTurnMarkers(cwd, 'conv');
    await fs.appendFile(path.join(dir, 'log.jsonl'), records.map((record) => `${JSON.stringify(record)}\n`).join(''));
    return waitForCliTurnEnd(cwd, 'conv', baseline, undefined, timeoutMs, () => screen, undefined, ackMs);
  });
}

test('cli admission: each refusal dialog is recognized with its own state', () => {
  for (const [state, dialog, detail] of [
    ['rate_limited', REFUSAL, /Not enough hours for Model X/],
    ['rate_limited', '│ Not enough hours for Model X: an hour on it takes 3 hours. Choose another model or │\n│ visit https://freebuff.com/plans. │', /visit https:\/\/freebuff\.com\/plans/],
    ['rate_limited', "The accounts on this device share one daily allowance, and what's left today doesn't cover a session of Model X. Choose another model or visit https://freebuff.com/plans.", /daily allowance/],
    ['rate_limited', "Today's usage doesn't cover a session of Model X. Choose another model or visit https://freebuff.com/plans.", /Today's usage/],
    ['rate_limited', 'Too many Freebuff sessions on this network. Try again after another session finishes.', /another Freebuff session to finish/],
    ['failed', 'Freebuff is already running elsewhere. Take over that session?\nEnter: take over  Esc: back to draft', /does not take over/],
    ['failed', 'Model X starts a new session. This ends your current model session; your conversation is kept.\nEnter: confirm and send  Esc: back to draft', /does not confirm/],
    ['failed', 'This account is suspended. To appeal, visit https://freebuff.com/account.\nEnter: retry  Esc: back to draft', /suspended/],
    ['failed', 'Freebuff detected anonymous VPN traffic. Disable VPN, proxy or Tor traffic and try again.', /VPN/],
    ['failed', 'A new message this bridge does not know.\nEnter: retry  Esc: back to draft', /"Enter: retry"/],
  ] as const) {
    const block = detectCliPromptBlock(dialog);
    assert.equal(block?.state, state, dialog);
    assert.match(block?.error ?? '', /^FREEBUFF_ADMISSION_BLOCKED: /);
    assert.match(block?.error ?? '', detail);
  }
  for (const normal of [STARTING, 'Your message is saved and will send after the current turn.', 'Enter a coding task or / for commands', 'This starts a new session of tests.', '']) {
    assert.equal(detectCliPromptBlock(normal), undefined, normal);
  }
});

test('cli admission: the start timeout defaults to 45 seconds and can be overridden', () => {
  assert.equal(DEFAULT_CLI_ACK_TIMEOUT_MS, 45_000);
  assert.equal(cliAckTimeoutMs({ FREEBUFF_MCP_CLI_ACK_TIMEOUT_MS: '250' }), 250);
  for (const invalid of [undefined, '', '0', '-1', 'soon']) assert.equal(cliAckTimeoutMs({ FREEBUFF_MCP_CLI_ACK_TIMEOUT_MS: invalid }), DEFAULT_CLI_ACK_TIMEOUT_MS);
});

test('cli admission: a prompt the CLI does not start fails, and says why when it can', async () => {
  const silent = await endAfter([], STARTING, { ackMs: 100 });
  assert.deepEqual([silent.state, silent.proven, silent.unstarted], ['failed', false, true]);
  assert.match(silent.error ?? '', /^FREEBUFF_PROMPT_NOT_STARTED: /);
  assert.match((await endAfter([SESSION_OVER], STARTING, { ackMs: 100 })).error ?? '', /^FREEBUFF_SESSION_OVER: /);
});

test('cli admission: a session-over record does not fail a prompt that then starts', async () => {
  assert.equal((await endAfter([SESSION_OVER, STARTED, SESSION_OVER, FINISHED], STARTING)).state, 'completed');
});

test('cli admission: a run that could not start is reported as not started', async () => {
  const end = await endAfter([{ level: 'ERROR', msg: 'startAgentRun request failed' }], STARTING);
  assert.deepEqual([end.state, end.unstarted], ['failed', true]);
});

test('cli admission: refusal words from a running turn do not end it', async () => {
  const end = await endAfter([
    STARTED,
    { level: 'DEBUG', msg: 'Start agent base step 3 (id - Prompt: Freebuff is rate-limited)' },
    { level: 'INFO', msg: 'Terminal command timing', data: { command: 'grep "free mode is briefly at capacity" log' } },
    SESSION_OVER,
  ], `Rate limited: retry with backoff\n${REFUSAL}`, { ackMs: 50, timeoutMs: 1_000 });
  assert.deepEqual([end.state, end.proven, end.unstarted], ['waiting_for_user', false, undefined]);
});

/** Stand-in CLI that refuses a prompt containing "use the big model" and answers any other with a refusal quote. */
const REFUSING_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const cwd = process.argv[process.argv.indexOf('--cwd') + 1];
const key = path.basename(cwd) + '--' + createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12);
const resumed = process.argv.indexOf('--continue');
const chat = path.join(process.env.HOME, '.config', 'manicode', 'projects', key, 'chats', resumed > 0 ? process.argv[resumed + 1] : 'chat-' + process.pid);
const log = (record) => {
  fs.mkdirSync(chat, { recursive: true });
  fs.appendFileSync(path.join(chat, 'log.jsonl'), JSON.stringify({ pid: process.pid, ...record }) + '\\n');
};
log({ level: 'DEBUG', msg: 'Enhanced CLI fingerprint generated successfully' });
process.stdin.setRawMode(true);
process.stdout.write('Enter a coding task or / for commands\\r\\n');
let input = '';
process.stdin.on('data', (chunk) => {
  input += chunk;
  if (!input.endsWith('\\r')) return;
  const refused = input.includes('use the big model');
  process.stdout.write(${JSON.stringify(REFUSAL.replaceAll('\n', '\r\n'))} + '\\r\\n');
  input = '';
  if (refused) return;
  setTimeout(() => {
    log(${JSON.stringify(STARTED)});
    fs.writeFileSync(path.join(chat, 'run-state.json'), JSON.stringify({ output: { type: 'lastMessage', value: [{ role: 'assistant', text: 'answer', sentAt: new Date().toISOString() }] } }));
    log(${JSON.stringify(FINISHED)});
  }, 200);
});
`;

test('cli admission: a refused prompt closes its CLI, and quoted refusal text refuses nothing', { skip: process.platform === 'win32' ? 'the stub CLI needs a POSIX PTY' : false, timeout: 60_000 }, async () => {
  await withHome(async (home, cwd) => {
    const bin = path.join(home, 'freebuff');
    await fs.writeFile(bin, REFUSING_CLI, { mode: 0o755 });
    process.env.FREEBUFF_CLI_PATH = bin;
    const backend = new CliBackend(cwd);
    try {
      const session = await backend.createSession({ cwd });
      const turn = async (text: string) => {
        const result = await backend.sendMessage({ session, text });
        return { state: result.state, error: result.error, ...(result.result as { output: string; pid: number }) };
      };
      const refused = await turn('use the big model');
      assert.equal(refused.state, 'rate_limited');
      assert.match(refused.error ?? '', /^FREEBUFF_ADMISSION_BLOCKED: .*Not enough hours for Model X/);
      const running = () => { try { process.kill(refused.pid, 0); return true; } catch { return false; } };
      for (let i = 0; i < 100 && running(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(running(), false, 'the refused CLI is closed');

      const quoting = await turn(`What does this mean? ${REFUSAL}`);
      assert.deepEqual([quoting.state, quoting.output], ['completed', 'answer']);
      assert.notEqual(quoting.pid, refused.pid);
      // The screen still shows the quoted refusal from the turn before.
      const next = await turn('thanks');
      assert.deepEqual([next.state, next.output, next.pid], ['completed', 'answer', quoting.pid]);
    } finally {
      await backend.dispose();
    }
  });
});
