import assert from 'node:assert/strict';
import test from 'node:test';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { CliBackend } from '../src/backends/cli-backend.js';
import { CliPtyManager, DEFAULT_CLI_TURN_TIMEOUT_MS, cliTurnTimeoutMs, detectCliRateLimit, normalizeCliPrompt, readCliConversationSnapshot, readCliTurnMarkers, waitForCliTurnEnd } from '../src/pty.js';

/**
 * P0: the CLI must never invent completion.
 *
 * Completion requires a POST-SUBMIT terminal transition in the chat store
 * (run-state.json / log.jsonl). Stale idle states, pre-existing messages,
 * timeouts, aborts, and missing conversation ids must never read as
 * `completed`.
 */

function projectKey(cwd: string): string {
  return `${path.basename(cwd)}--${createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12)}`;
}

async function withHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'freebuff-cli-home-'));
  const previousHome = process.env.HOME;
  const previousKey = process.env.FREEBUFF_PROJECT_KEY;
  process.env.HOME = home;
  delete process.env.FREEBUFF_PROJECT_KEY;
  // os.homedir() may be cached/mocked; point it at the fixture home too.
  const originalHomedir = os.homedir;
  (os as unknown as { homedir: () => string }).homedir = () => home;
  try {
    return await fn(home);
  } finally {
    (os as unknown as { homedir: () => string }).homedir = originalHomedir;
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousKey === undefined) delete process.env.FREEBUFF_PROJECT_KEY; else process.env.FREEBUFF_PROJECT_KEY = previousKey;
    await fs.rm(home, { recursive: true, force: true });
  }
}

interface ConvOpts {
  runState?: unknown;
  messages?: unknown[];
  meta?: Record<string, unknown>;
}

async function makeConv(home: string, cwd: string, convId: string, opts: ConvOpts = {}): Promise<string> {
  const dir = path.join(home, '.config', 'manicode', 'projects', projectKey(cwd), 'chats', convId);
  await fs.mkdir(dir, { recursive: true });
  const messages = opts.messages ?? [];
  await fs.writeFile(dir + '/log.jsonl', `${messages.map((m) => JSON.stringify(m)).join('\n')}${messages.length ? '\n' : ''}`, 'utf8');
  if (opts.runState !== undefined) await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify(opts.runState), 'utf8');
  await fs.writeFile(path.join(dir, 'chat-meta.json'), JSON.stringify({ firstPrompt: 'do the thing', messageCount: messages.length, ...(opts.meta ?? {}) }), 'utf8');
  return dir;
}

const userMsg = { role: 'user', parts: [{ type: 'text', text: 'do the thing' }] };
const assistantMsg = { role: 'assistant', parts: [{ type: 'text', text: 'done' }] };

test('cli completion: a long turn cannot finish before its terminal transition', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-long-1';
    await makeConv(home, cwd, conv, { runState: { mainAgentState: { turnState: 'running' } }, messages: [userMsg] });
    const baseline = await readCliTurnMarkers(cwd, conv);
    assert.ok(baseline.logBytes > 0);

    const waited = waitForCliTurnEnd(cwd, conv, baseline, undefined, 5_000);
    // The store still says running: 250ms must not be enough to "complete".
    await new Promise((r) => setTimeout(r, 250));
    // Flip to terminal AFTER the wait started, with a new message.
    const dir = path.join(home, '.config', 'manicode', 'projects', projectKey(cwd), 'chats', conv);
    await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify({ mainAgentState: { turnState: 'idle' } }), 'utf8');
    await fs.appendFile(path.join(dir, 'log.jsonl'), `${JSON.stringify(assistantMsg)}\n`, 'utf8');

    const started = Date.now();
    const end = await waited;
    assert.equal(end.state, 'completed');
    assert.equal(end.proven, true);
    assert.ok(Date.now() - started < 5_000, 'resolved promptly after the real transition');
  });
});

test('cli completion: the turn limit defaults to 24 hours and can be overridden', () => {
  assert.equal(DEFAULT_CLI_TURN_TIMEOUT_MS, 24 * 60 * 60_000);
  assert.equal(cliTurnTimeoutMs({}), DEFAULT_CLI_TURN_TIMEOUT_MS);
  assert.equal(cliTurnTimeoutMs({ FREEBUFF_MCP_CLI_TURN_TIMEOUT_MS: '12345' }), 12345);
  for (const invalid of ['not-a-number', '-1', '0', '']) assert.equal(cliTurnTimeoutMs({ FREEBUFF_MCP_CLI_TURN_TIMEOUT_MS: invalid }), DEFAULT_CLI_TURN_TIMEOUT_MS);
});

/** Append log records after the prompt was submitted and return how the turn ends. */
async function endAfter(records: unknown[], getExit?: () => { exitCode?: number } | undefined) {
  return withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const dir = await makeConv(home, cwd, 'conv-end', { messages: [userMsg] });
    const baseline = await readCliTurnMarkers(cwd, 'conv-end');
    await fs.appendFile(path.join(dir, 'log.jsonl'), records.map((record) => `${JSON.stringify(record)}\n`).join(''), 'utf8');
    return waitForCliTurnEnd(cwd, 'conv-end', baseline, undefined, 1_200, undefined, getExit);
  });
}
const finishedWith = (outputType: string) => ({ level: 'DEBUG', msg: 'Main prompt finished', data: { outputType } });

test('cli completion: a session that ends during the turn fails it', async () => {
  const end = await endAfter([
    { level: 'ERROR', msg: 'Agent execution failed', data: { error: { message: 'Precondition Required', statusCode: 428, responseBody: JSON.stringify({ error: 'waiting_room_required', message: 'Your free session has ended.' }) } } },
    finishedWith('error'),
  ]);
  assert.equal(end.state, 'failed');
  assert.match(end.error ?? '', /^FREEBUFF_SESSION_ENDED: Your free session has ended\./);
});

test('cli completion: a run that ends in an error fails with that error', async () => {
  const end = await endAfter([{ level: 'ERROR', msg: 'Agent execution failed', data: { error: { message: 'Bad Gateway' } } }, finishedWith('error')]);
  assert.equal(end.state, 'failed');
  assert.match(end.error ?? '', /^FREEBUFF_RUN_FAILED: Bad Gateway/);
});

test('cli completion: a run cancelled in the CLI is cancelled, not failed', async () => {
  assert.equal((await endAfter([{ level: 'INFO', msg: 'Agent run cancelled by user (abort error)' }, finishedWith('error')])).state, 'cancelled');
});

test('cli completion: a CLI that exits fails the turn unless its result was already stored', async () => {
  const exit = () => ({ exitCode: 137 });
  const died = await endAfter([{ level: 'DEBUG', msg: 'Start agent step' }], exit);
  assert.equal(died.state, 'failed');
  assert.match(died.error ?? '', /^FREEBUFF_CLI_EXITED: .*exit code 137/);
  assert.equal((await endAfter([finishedWith('lastMessage')], exit)).state, 'completed');
});

test('cli completion: an exit is reported over a waiting state and at the deadline', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const dir = await makeConv(home, cwd, 'conv-exit', { messages: [userMsg] });
    const baseline = await readCliTurnMarkers(cwd, 'conv-exit');
    let checks = 0;
    // The exit appears between the two checks of the first poll.
    const late = await waitForCliTurnEnd(cwd, 'conv-exit', baseline, undefined, 1_000, undefined, () => (checks++ ? { exitCode: 7 } : undefined));
    assert.match(late.error ?? '', /^FREEBUFF_CLI_EXITED: .*exit code 7/);
    await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify({ mainAgentState: { turnState: 'waiting_for_user' } }), 'utf8');
    const waiting = await waitForCliTurnEnd(cwd, 'conv-exit', baseline, undefined, 1_000, undefined, () => ({ exitCode: 9 }));
    assert.match(waiting.error ?? '', /^FREEBUFF_CLI_EXITED: .*exit code 9/);
  });
});

test('cli completion: only new records in a rewritten log end the turn', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const failure = { level: 'ERROR', msg: 'Agent execution failed', data: { error: { message: 'Bad Gateway' } } };
    const sessionOver = { msg: '[chat-runtime] Freebuff session over; holding queued messages until rejoin' };
    const endAfterRewrite = async (conv: string, before: unknown[], after: unknown[], turnState?: string) => {
      const dir = await makeConv(home, cwd, conv, { messages: before, ...(turnState ? { runState: { mainAgentState: { turnState } } } : {}) });
      const baseline = await readCliTurnMarkers(cwd, conv);
      await fs.writeFile(path.join(dir, 'log.jsonl'), after.map((record) => `${JSON.stringify(record)}\n`).join(''), 'utf8');
      const later = new Date(Date.now() + 2_000);
      await fs.utimes(path.join(dir, 'log.jsonl'), later, later);
      return waitForCliTurnEnd(cwd, conv, baseline, undefined, 1_000);
    };
    for (const [conv, old] of Object.entries({ 'old-error': [failure, finishedWith('error')], 'old-success': [finishedWith('lastMessage')], 'old-session-over': [sessionOver] })) {
      const end = await endAfterRewrite(conv, old, old);
      assert.deepEqual([end.state, end.proven], ['waiting_for_user', false], conv);
    }
    const failed = await endAfterRewrite('new-error', [userMsg, assistantMsg, userMsg, assistantMsg, userMsg, assistantMsg], [failure, finishedWith('error')], 'idle');
    assert.match(failed.error ?? '', /^FREEBUFF_RUN_FAILED: Bad Gateway/);
  });
});

test('cli completion: the log size cap keeps a whole record at its edge and drops a cut one', async () => {
  const cap = 64 * 1024;
  const line = (record: unknown) => `${JSON.stringify(record)}\n`;
  const failed = line({ level: 'ERROR', msg: 'Agent execution failed', data: { error: { message: 'Bad Gateway' } } });
  const finished = line(finishedWith('error'));
  const pad = (bytes: number) => line({ msg: 'x'.repeat(bytes - line({ msg: '' }).length) });
  const endOf = (log: string) => withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const dir = await makeConv(home, cwd, 'conv-cap');
    const baseline = await readCliTurnMarkers(cwd, 'conv-cap');
    await fs.appendFile(path.join(dir, 'log.jsonl'), log, 'utf8');
    return (await waitForCliTurnEnd(cwd, 'conv-cap', baseline, undefined, 1_000)).error ?? '';
  });
  assert.match(await endOf(pad(500) + failed + pad(cap - failed.length - finished.length) + finished), /Bad Gateway/);
  // The cap starts right at the quoted marker inside this non-JSON-looking tail.
  const quoted = 'Agent run cancelled by user"}\n';
  assert.match(await endOf(`{"msg":"${quoted}${pad(cap - quoted.length - finished.length)}${finished}`), /^FREEBUFF_RUN_FAILED/);
});

test('cli backend: a CLI that dies after accepting the prompt fails the turn', { timeout: 10_000 }, async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    await makeConv(home, cwd, 'conv-died', { messages: [userMsg] });
    const backend = new CliBackend(cwd);
    const alive = { id: 'bridge-1', conversationId: 'conv-died', pid: 1234, output: '', screenText: '', exited: false };
    (backend as unknown as { manager: unknown }).manager = { send: async () => alive, snapshot: () => ({ ...alive, exited: true, exitCode: 1 }), dispose: () => undefined };
    const result = await backend.sendMessage({ session: { id: 'bridge-1', backend: 'cli', backendSessionId: 'conv-died', cwd }, text: 'hello' });
    assert.equal(result.state, 'failed');
    assert.match(result.error ?? '', /^FREEBUFF_CLI_EXITED/);
  });
});

test('cli completion: stale idle state plus old messages never reads as completed', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-stale-1';
    await makeConv(home, cwd, conv, { runState: { mainAgentState: { turnState: 'idle' } }, messages: [userMsg, assistantMsg] });
    // Baseline taken AFTER everything already happened: nothing post-submit.
    const baseline = await readCliTurnMarkers(cwd, conv);
    const end = await waitForCliTurnEnd(cwd, conv, baseline, undefined, 1_200);
    assert.equal(end.state, 'waiting_for_user');
    assert.equal(end.proven, false);
    assert.match(end.error ?? '', /unconfirmed/i);
  });
});

test('cli completion: a post-submit assistant lastMessage proves completion without a turnState field', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-last-message';
    const oldMessage = { type: 'lastMessage', value: [{ role: 'assistant', text: 'old', sentAt: new Date(Date.now() - 60_000).toISOString() }] };
    await makeConv(home, cwd, conv, { runState: { sessionState: { fileContext: {}, mainAgentState: { runId: 'old-run' } }, output: oldMessage }, messages: [userMsg, assistantMsg] });
    const baseline = await readCliTurnMarkers(cwd, conv);
    const dir = path.join(home, '.config', 'manicode', 'projects', projectKey(cwd), 'chats', conv);
    const waiting = waitForCliTurnEnd(cwd, conv, baseline, undefined, 3_000);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify({
      sessionState: { fileContext: {}, mainAgentState: { runId: 'new-run', stepsRemaining: 0 } },
      output: { type: 'lastMessage', value: [{ role: 'assistant', text: 'READY', sentAt: new Date().toISOString() }] },
    }), 'utf8');
    const result = await waiting;
    assert.deepEqual(result, { state: 'completed', proven: true, assistantMessage: 'READY' });
  });
});

test('cli backend: completed turn output is assistant text, not the raw PTY redraw stream', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-output-text';
    await makeConv(home, cwd, conv, {
      runState: { output: { type: 'lastMessage', value: [{ role: 'assistant', text: 'old', sentAt: new Date(Date.now() - 60_000).toISOString() }] } },
      messages: [userMsg],
    });
    const backend = new CliBackend(cwd);
    const manager = {
      snapshot: () => ({ id: 'bridge-1', conversationId: conv, pid: 1234, output: '\u001b[2K spinner\r\u001b[2K READY', screenText: 'READY', exited: false }),
      send: async () => {
        const dir = path.join(home, '.config', 'manicode', 'projects', projectKey(cwd), 'chats', conv);
        await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify({ output: { type: 'lastMessage', value: [{ role: 'assistant', text: 'READY', sentAt: new Date().toISOString() }] } }));
        return { id: 'bridge-1', conversationId: conv, pid: 1234, output: '\u001b[2K spinner\r\u001b[2K READY', screenText: 'READY', exited: false };
      },
      dispose: () => undefined,
    };
    (backend as unknown as { manager: unknown }).manager = manager;

    const result = await backend.sendMessage({ session: { id: 'bridge-1', backend: 'cli', backendSessionId: conv, cwd }, text: 'reply READY' });
    const output = (result.result as { output?: string } | undefined)?.output;
    assert.equal(output, 'READY');
    assert.doesNotMatch(output ?? '', /\u001b|spinner/);
  });
});

test('cli completion: a post-submit Main prompt finished log entry proves completion', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-prompt-finished';
    await makeConv(home, cwd, conv, { runState: { sessionState: { mainAgentState: { runId: 'run-1' } } }, messages: [userMsg] });
    const baseline = await readCliTurnMarkers(cwd, conv);
    const dir = path.join(home, '.config', 'manicode', 'projects', projectKey(cwd), 'chats', conv);
    const waiting = waitForCliTurnEnd(cwd, conv, baseline, undefined, 3_000);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await fs.appendFile(path.join(dir, 'log.jsonl'), `${JSON.stringify({ message: 'Main prompt finished' })}\n`, 'utf8');
    const result = await waiting;
    assert.deepEqual(result, { state: 'completed', proven: true });
  });
});

test('cli completion: an explicit quota denial in the post-submit PTY tail is rate_limited', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-rate-limit';
    await makeConv(home, cwd, conv, { runState: { mainAgentState: { turnState: 'running' } } });
    const baseline = await readCliTurnMarkers(cwd, conv);
    const end = await waitForCliTurnEnd(cwd, conv, baseline, undefined, 3_000, () => 'Session limit reached. Choose another model.');
    assert.equal(end.state, 'rate_limited');
    assert.match(end.error ?? '', /quota window/i);
  });
});

test('cli completion: a post-submit session-over log fails instead of waiting for timeout', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-session-over';
    await makeConv(home, cwd, conv, { runState: { sessionState: { mainAgentState: { runId: 'run-1' } } }, messages: [userMsg] });
    const baseline = await readCliTurnMarkers(cwd, conv);
    const dir = path.join(home, '.config', 'manicode', 'projects', projectKey(cwd), 'chats', conv);
    const waiting = waitForCliTurnEnd(cwd, conv, baseline, undefined, 3_000);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await fs.appendFile(path.join(dir, 'log.jsonl'), [
      { msg: '[send-message] Sending message with sdk run config' },
      { message: '[chat-runtime] Freebuff session over; holding queued messages until rejoin' },
    ].map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8');
    const result = await waiting;
    assert.equal(result.state, 'failed');
    assert.equal(result.proven, true);
    assert.match(result.error ?? '', /FREEBUFF_SESSION_OVER/);
  });
});

test('cli completion: idle and resumed-hour logs after submit do not preempt a successful turn', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-resumed-hour';
    await makeConv(home, cwd, conv);
    const baseline = await readCliTurnMarkers(cwd, conv);
    const dir = path.join(home, '.config', 'manicode', 'projects', projectKey(cwd), 'chats', conv);
    await fs.appendFile(path.join(dir, 'log.jsonl'), [
      { msg: '[chat-runtime] Freebuff session over; holding queued messages until rejoin' },
      { msg: '[freebuff-session] resuming the hour a previous CLI left behind', data: { via: 'crash' } },
      { msg: '[send-message] Sending message with sdk run config' },
      { msg: 'Main prompt finished' },
    ].map((record) => JSON.stringify(record)).join('\n') + '\n');
    const result = await waitForCliTurnEnd(cwd, conv, baseline, undefined, 2_000);
    assert.equal(result.state, 'completed');
  });
});

test('cli startup allows the normal idle-session log line before the first message', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-session-over-start';
    await makeConv(home, cwd, conv, {
      messages: [
        { msg: '[chat-runtime] Freebuff session over; holding queued messages until rejoin' },
        { msg: 'Enhanced CLI fingerprint generated successfully' },
      ],
    });
    const manager = new CliPtyManager();
    const session = {
      term: { pid: process.pid, write: () => undefined, kill: () => undefined },
      cwd,
      startedAt: Date.now(),
      conversationId: conv,
      output: '[chat-runtime] Freebuff session over; holding queued messages until rejoin',
      screen: { text: () => 'Your first message starts the session. Enter a coding task or / for commands' },
      exited: false,
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set('pty-session-over', session);
    try {
      const result = await manager.start('pty-session-over', cwd);
      assert.equal(result.id, 'pty-session-over');
    } finally {
      manager.dispose();
    }
  });
});

/**
 * Stand-in for the Freebuff CLI's paid-hour handling: it holds its session in
 * `freebuff-live-<pid>.json`, keeps that file when it is terminated, and on
 * startup resumes the session of a CLI that is no longer running. It logs `via`
 * both at the top level and in `data`, so the bridge must accept either shape.
 */
const RESUMING_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const config = path.join(process.env.HOME, '.config', 'manicode');
const cwd = process.argv[process.argv.indexOf('--cwd') + 1];
const key = path.basename(cwd) + '--' + createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12);
const chat = path.join(config, 'projects', key, 'chats', 'chat-' + process.pid);
fs.mkdirSync(chat, { recursive: true });
const log = (record) => fs.appendFileSync(path.join(chat, 'log.jsonl'), JSON.stringify({ pid: process.pid, ...record }) + '\\n');
log({ msg: '[chat-runtime] Freebuff session over; holding queued messages until rejoin' });
const own = path.join(config, 'freebuff-live-' + process.pid + '.json');
const running = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const left = fs.readdirSync(config).find((name) => name.startsWith('freebuff-live-') && !running(parseInt(name.slice('freebuff-live-'.length))));
if (left) {
  fs.renameSync(path.join(config, left), own);
  log({ via: 'crash', data: { via: 'crash' }, msg: '[freebuff-session] resuming the hour a previous CLI left behind' });
} else fs.writeFileSync(own, 'session-of-' + process.pid);
process.stdout.write('Enter a coding task or / for commands\\r\\n');
setInterval(() => {}, 1000);
`;

test('cli startup resumes the paid hour that a closed CLI left behind', { skip: process.platform === 'win32' ? 'the stub CLI needs a POSIX PTY' : false }, async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const config = path.join(home, '.config', 'manicode');
    const bin = path.join(home, 'freebuff');
    await fs.mkdir(cwd);
    await fs.writeFile(bin, RESUMING_CLI, { mode: 0o755 });
    const previous = process.env.FREEBUFF_CLI_PATH;
    process.env.FREEBUFF_CLI_PATH = bin;
    const first = new CliPtyManager();
    const second = new CliPtyManager();
    try {
      const { pid: firstPid } = await first.start('pty-first', cwd);
      await first.dispose();
      const { pid: secondPid } = await second.start('pty-second', cwd);
      await second.send('pty-second', 'hello', cwd);
      assert.notEqual(secondPid, firstPid);
      assert.equal(await fs.readFile(path.join(config, `freebuff-live-${secondPid}.json`), 'utf8'), `session-of-${firstPid}`);
    } finally {
      await Promise.all([first.dispose(), second.dispose()]);
      if (previous === undefined) delete process.env.FREEBUFF_CLI_PATH; else process.env.FREEBUFF_CLI_PATH = previous;
    }
  });
});

test('cli startup replaces a CLI that has exited', { skip: process.platform === 'win32' ? 'the stub CLI needs a POSIX PTY' : false }, async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const bin = path.join(home, 'freebuff');
    await fs.mkdir(cwd);
    await fs.mkdir(path.join(home, '.config', 'manicode'), { recursive: true });
    await fs.writeFile(bin, RESUMING_CLI, { mode: 0o755 });
    const previous = process.env.FREEBUFF_CLI_PATH;
    process.env.FREEBUFF_CLI_PATH = bin;
    const manager = new CliPtyManager();
    try {
      const { pid } = await manager.start('pty-restart', cwd);
      process.kill(pid, 'SIGKILL');
      for (let i = 0; i < 250 && !manager.snapshot('pty-restart').exited; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      const restarted = await manager.send('pty-restart', 'continue', cwd);
      assert.notEqual(restarted.pid, pid);
      assert.equal(restarted.exited, false);
    } finally {
      await manager.dispose();
      if (previous === undefined) delete process.env.FREEBUFF_CLI_PATH; else process.env.FREEBUFF_CLI_PATH = previous;
    }
  });
});

/**
 * Stand-in CLI that creates its own chat, after another CLI in the same project
 * has already written to a newer one. With LAUNCHER=1 it runs the CLI as a child
 * process, as the npm `freebuff` command does.
 */
const CHAT_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.env.LAUNCHER) {
  const env = { ...process.env };
  delete env.LAUNCHER;
  const child = require('node:child_process').spawn(process.execPath, process.argv.slice(1), { stdio: 'inherit', env });
  process.on('SIGTERM', () => { child.kill(); process.exit(); });
} else {
  const chats = process.env.FAKE_CHATS;
  const write = (id, pid) => {
    fs.mkdirSync(path.join(chats, id), { recursive: true });
    fs.appendFileSync(path.join(chats, id, 'log.jsonl'), JSON.stringify({ pid, msg: 'Enhanced CLI fingerprint generated successfully' }) + '\\n');
  };
  process.stdout.write('Enter a coding task or / for commands\\r\\n');
  if (process.env.OWN_CHAT_DELAY) setTimeout(() => write('own-chat', process.pid), Number(process.env.OWN_CHAT_DELAY));
  setInterval(() => write('neighbour-chat', 1), 20);
}
`;

for (const { name, env, expected } of [
  { name: 'finds its own chat when it appears late', env: { OWN_CHAT_DELAY: '2500' }, expected: 'own-chat' },
  { name: 'finds its own chat behind the npm launcher', env: { OWN_CHAT_DELAY: '200', LAUNCHER: '1' }, expected: 'own-chat' },
  { name: 'reports no chat rather than another CLI\'s', env: {}, expected: undefined },
]) {
  test(`cli startup beside a busy CLI in the same project ${name}`, { skip: process.platform === 'win32' ? 'the stub CLI needs a POSIX PTY' : false }, async () => {
    await withHome(async (home) => {
      const cwd = path.join(home, 'proj');
      const bin = path.join(home, 'freebuff');
      await fs.mkdir(cwd);
      await fs.writeFile(bin, CHAT_CLI, { mode: 0o755 });
      const overrides: Record<string, string> = { ...env, FREEBUFF_CLI_PATH: bin, FAKE_CHATS: path.join(home, '.config', 'manicode', 'projects', projectKey(cwd), 'chats') };
      const previous = Object.keys(overrides).map((key) => [key, process.env[key]] as const);
      Object.assign(process.env, overrides);
      const manager = new CliPtyManager();
      try {
        assert.equal((await manager.start('pty-own-chat', cwd)).conversationId, expected);
        if (!expected) {
          await assert.rejects(() => manager.send('pty-own-chat', 'must not be submitted', cwd), /FREEBUFF_CLI_CHAT_NOT_IDENTIFIED/);
        }
      } finally {
        await manager.dispose();
        for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
  });
}

test('cli backend: a chat found after startup is continued when its CLI is replaced', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const bin = path.join(home, 'freebuff');
    await fs.mkdir(cwd);
    await fs.writeFile(bin, '', { mode: 0o755 });
    const previous = process.env.FREEBUFF_CLI_PATH;
    process.env.FREEBUFF_CLI_PATH = bin;
    const backend = new CliBackend(cwd);
    const continued: unknown[] = [];
    const snapshot = { id: 'pty', pid: 1, output: '', screenText: '', exited: false };
    (backend as unknown as { manager: unknown }).manager = {
      start: async () => snapshot,
      snapshot: () => snapshot,
      send: async (_id: string, _text: string, _cwd: string, continueId?: string) => {
        continued.push(continueId);
        await makeConv(home, cwd, 'late-chat', { runState: { output: { type: 'lastMessage', value: [{ role: 'assistant', text: 'ok', sentAt: new Date().toISOString() }] } } });
        return { ...snapshot, conversationId: 'late-chat' };
      },
      dispose: () => undefined,
    };
    try {
      const { id } = await backend.createSession({ cwd });
      for (const text of ['one', 'two']) await backend.sendMessage({ session: { id, backend: 'cli', cwd }, text });
      assert.deepEqual(continued, [undefined, 'late-chat']);
    } finally {
      if (previous === undefined) delete process.env.FREEBUFF_CLI_PATH; else process.env.FREEBUFF_CLI_PATH = previous;
    }
  });
});

test('cli prompt normalization prevents Windows multiline text from becoming Enter key events', () => {
  assert.equal(normalizeCliPrompt('first line\nsecond line\r\nthird line', 'win32'), 'first line second line third line');
  assert.equal(normalizeCliPrompt('first line\nsecond line', 'darwin'), 'first line\nsecond line');
  assert.equal(normalizeCliPrompt('first line\rsecond line', 'linux'), 'first line\nsecond line');
});

test('cli PTY sends a Windows multiline prompt as one bracketed paste and one submit key', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-windows-multiline';
    await makeConv(home, cwd, conv);
    const writes: string[] = [];
    const manager = new CliPtyManager('win32');
    const session = {
      term: { pid: process.pid, write: (data: string) => { writes.push(data); }, kill: () => undefined },
      cwd,
      startedAt: Date.now(),
      conversationId: conv,
      output: '',
      screen: { text: () => 'Enter a coding task or / for commands' },
      exited: false,
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set('pty-windows-multiline', session);
    try {
      await manager.send('pty-windows-multiline', 'Inspect the project\nList problems\nReport findings', cwd);
      const paste = writes.find((write) => write.startsWith('\x1b[200~'));
      assert.ok(paste, 'one bracketed paste payload is sent');
      assert.equal(paste, '\x1b[200~Inspect the project List problems Report findings\x1b[201~');
      assert.equal(writes.filter((write) => write === '\r').length, 1, 'one Enter key submits the whole prompt');
      assert.equal(writes.some((write) => write !== '\r' && /[\r\n]/.test(write)), false, 'prompt body cannot become extra Enter key events');
    } finally {
      manager.dispose();
    }
  });
});

test('cli submit baseline is captured before the paste can trigger input', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-submit-baseline';
    const dir = await makeConv(home, cwd, conv, {
      messages: [{ msg: '[chat-runtime] Freebuff session over; holding queued messages until rejoin' }],
    });
    const initialBytes = (await fs.stat(path.join(dir, 'log.jsonl'))).size;
    const manager = new CliPtyManager();
    let baseline: { capturedAtMs: number; runStateMtimeMs: number; logBytes: number; logMtimeMs: number } | undefined;
    const session = {
      term: {
        pid: process.pid,
        write: (data: string) => {
          if (data.startsWith('\x1b[200~')) {
            fsSync.appendFileSync(path.join(dir, 'log.jsonl'), `${JSON.stringify({ msg: '[chat-runtime] Freebuff session over; holding queued messages until rejoin' })}\n`);
          }
        },
        kill: () => undefined,
      },
      cwd,
      startedAt: Date.now(),
      conversationId: conv,
      output: '',
      screen: { text: () => 'Enter a coding task or / for commands' },
      exited: false,
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set('pty-submit-baseline', session);
    try {
      const result = await manager.send('pty-submit-baseline', 'run a small task', cwd, undefined, (markers) => { baseline = markers; });
      assert.equal(result.conversationId, conv);
      assert.equal(baseline?.logBytes, initialBytes, 'completion baseline includes any effects caused by pasted input');
      assert.ok((await fs.stat(path.join(dir, 'log.jsonl'))).size > initialBytes);
    } finally {
      manager.dispose();
    }
  });
});

test('cli completion: a same-size log update proves the terminal transition', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-same-size-log';
    const initial = { role: 'assistant', parts: [{ type: 'text', text: 'old' }] };
    await makeConv(home, cwd, conv, { runState: { mainAgentState: { turnState: 'idle' } }, messages: [userMsg, initial] });
    const baseline = await readCliTurnMarkers(cwd, conv);
    const dir = path.join(home, '.config', 'manicode', 'projects', projectKey(cwd), 'chats', conv);
    const before = await fs.stat(path.join(dir, 'log.jsonl'));
    const started = waitForCliTurnEnd(cwd, conv, baseline, undefined, 2_000);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const replacement = { role: 'assistant', parts: [{ type: 'text', text: 'new' }] };
    await fs.writeFile(path.join(dir, 'log.jsonl'), `${JSON.stringify(userMsg)}\n${JSON.stringify(replacement)}\n`, 'utf8');
    const later = new Date(Math.max(Date.now(), before.mtimeMs + 2_000));
    await fs.utimes(path.join(dir, 'log.jsonl'), later, later);
    const result = await started;
    assert.equal(result.state, 'completed');
    assert.equal(result.proven, true);
  });
});

test('cli completion: abort reads as cancelled, never completed', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-abort-1';
    await makeConv(home, cwd, conv, { runState: { mainAgentState: { turnState: 'running' } }, messages: [userMsg] });
    const baseline = await readCliTurnMarkers(cwd, conv);
    const controller = new AbortController();
    const waited = waitForCliTurnEnd(cwd, conv, baseline, controller.signal, 10_000);
    setTimeout(() => controller.abort(), 200);
    const end = await waited;
    assert.equal(end.state, 'cancelled');
  });
});

test('cli completion: a natively cancelled store transition reads as cancelled', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-native-cancel-1';
    await makeConv(home, cwd, conv, { runState: { mainAgentState: { turnState: 'running' } }, messages: [userMsg] });
    const baseline = await readCliTurnMarkers(cwd, conv);
    const waited = waitForCliTurnEnd(cwd, conv, baseline, undefined, 5_000);
    await new Promise((r) => setTimeout(r, 250));
    const dir = path.join(home, '.config', 'manicode', 'projects', projectKey(cwd), 'chats', conv);
    await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify({ mainAgentState: { turnState: 'cancelled' } }), 'utf8');
    await fs.appendFile(path.join(dir, 'log.jsonl'), `${JSON.stringify(assistantMsg)}\n`, 'utf8');
    const end = await waited;
    assert.equal(end.state, 'cancelled', 'native cancellation must never map to completed');
    assert.equal(end.proven, true);
  });
});

test('cli completion: sendMessage without a conversation id is unconfirmed, not completed', async () => {
  const backend = new CliBackend('/tmp/project');
  (backend as unknown as { manager: unknown }).manager = {
    send: async (id: string) => ({ id, pid: 1, output: 'stub', exited: false }),
    snapshot: () => { throw new Error('FREEBUFF_CLI_SESSION_NOT_FOUND'); },
    dispose: () => undefined,
  };
  const result = await backend.sendMessage({ session: { id: 'pty-1', backend: 'cli', cwd: '/tmp/project' }, text: 'hello' });
  assert.equal(result.state, 'failed');
  assert.match(String(result.error ?? ''), /no conversation id/i);
});

test('cli completion: an explicit PTY quota denial returns rate_limited without a conversation id', async () => {
  const backend = new CliBackend('/tmp/project');
  (backend as unknown as { manager: unknown }).manager = {
    send: async (id: string) => ({ id, pid: 1, output: '', exited: false }),
    snapshot: (id: string) => ({ id, pid: 1, output: '', screenText: 'Session limit reached. Choose another model or visit plans.', exited: false }),
    dispose: () => undefined,
  };
  const result = await backend.sendMessage({ session: { id: 'pty-rate-1', backend: 'cli', cwd: '/tmp/project' }, text: 'hello' });
  assert.equal(result.state, 'rate_limited');
  assert.match(String(result.error ?? ''), /quota window|available model/i);
});

test('cli rate-limit detection requires an explicit quota or capacity signal', () => {
  assert.match(detectCliRateLimit('Session limit reached. Choose another model.') ?? '', /rate-limited/i);
  assert.match(detectCliRateLimit('Free mode is briefly at capacity; your request will be retried automatically.') ?? '', /rate-limited/i);
  assert.match(detectCliRateLimit('Rate limited. Try again in 2 hours.') ?? '', /rate-limited/i);
  assert.equal(detectCliRateLimit('Slow model · 2/5 hours remaining'), undefined, 'model speed and remaining quota alone are not proof of a rate limit');
  assert.equal(detectCliRateLimit('Freebuff session over; holding queued messages until rejoin'), undefined, 'rejoin state is not a quota denial');
  assert.equal(detectCliRateLimit('The queue is slow; wait 3 minutes'), undefined, 'generic queue and countdown text is ambiguous');
});

test('cli stop: a cancelled turn keeps its healthy PTY alive (no hard kill)', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-stop-1';
    // The turn already went idle in the store: cancellation is confirmed.
    await makeConv(home, cwd, conv, { runState: { mainAgentState: { turnState: 'idle' } }, messages: [userMsg, assistantMsg] });
    const backend = new CliBackend(cwd);
    const calls: string[] = [];
    (backend as unknown as { manager: unknown }).manager = {
      stop: (id: string) => { calls.push(`stop:${id}`); return { id, pid: 1, output: '', exited: false }; },
      snapshot: (id: string) => { calls.push(`snapshot:${id}`); return { id, pid: 1, output: '', exited: false }; },
      kill: (id: string) => { calls.push(`kill:${id}`); },
      dispose: () => undefined,
    };
    await backend.stop({ id: 'pty-1', backend: 'cli', backendSessionId: conv, cwd });
    assert.ok(calls.some((c) => c === 'stop:pty-1'), 'the interrupt was delivered');
    assert.ok(!calls.some((c) => c.startsWith('kill:')), `a healthy session must not be killed: ${calls.join(',')}`);
  });
});

test('cli stop: an unconfirmed turn escalates to a hard kill', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-stop-2';
    // The store still says running: cancellation cannot be confirmed.
    await makeConv(home, cwd, conv, { runState: { mainAgentState: { turnState: 'running' } }, messages: [userMsg] });
    const backend = new CliBackend(cwd);
    const calls: string[] = [];
    (backend as unknown as { manager: unknown }).manager = {
      stop: (id: string) => { calls.push(`stop:${id}`); return { id, pid: 1, output: '', exited: false }; },
      snapshot: (id: string) => { calls.push(`snapshot:${id}`); return { id, pid: 1, output: '', exited: false }; },
      kill: (id: string) => { calls.push(`kill:${id}`); },
      dispose: () => undefined,
    };
    await backend.stop({ id: 'pty-1', backend: 'cli', backendSessionId: conv, cwd });
    assert.ok(calls.some((c) => c === 'kill:pty-1'), `a stuck turn must be killed: ${calls.join(',')}`);
  });
});

test('cli snapshot: an object mainAgentState never becomes the turnState string', async () => {
  await withHome(async (home) => {
    const cwd = path.join(home, 'proj');
    const conv = 'conv-shape-1';
    await makeConv(home, cwd, conv, { runState: { mainAgentState: { turnState: 'running', nested: { deep: true } } }, messages: [userMsg] });
    const snapshot = await readCliConversationSnapshot(cwd, conv);
    assert.equal(snapshot.turnState, 'running');

    const conv2 = 'conv-shape-2';
    await makeConv(home, cwd, conv2, { runState: { mainAgentState: { nested: { deep: true } } }, messages: [userMsg] });
    const snapshot2 = await readCliConversationSnapshot(cwd, conv2);
    assert.ok(!('turnState' in snapshot2), 'no string state available means no turnState field at all');
  });
});

test('cli listings: two simultaneous projects list and read the right conversations', async () => {
  await withHome(async (home) => {
    const cwdA = path.join(home, 'proja');
    const cwdB = path.join(home, 'projb');
    await makeConv(home, cwdA, 'conv-a', { runState: { turnState: 'idle' }, messages: [userMsg], meta: { firstPrompt: 'prompt A' } });
    await makeConv(home, cwdB, 'conv-b', { runState: { turnState: 'idle' }, messages: [userMsg], meta: { firstPrompt: 'prompt B' } });
    const backend = new CliBackend(cwdA);
    backend.registerConversationRoot('conv-b', cwdB);

    const projects = (await backend.listProjects()) as Array<{ id: string }>;
    assert.ok(projects.some((p) => p.id === cwdA), 'constructor root listed');
    assert.ok(projects.some((p) => p.id === cwdB), 'second served root listed');

    const threads = (await backend.listThreads()) as Array<{ id: string; firstPrompt?: string }>;
    const ids = threads.map((t) => t.id);
    assert.ok(ids.includes('conv-a'), `conv-a listed: ${ids.join(',')}`);
    assert.ok(ids.includes('conv-b'), `conv-b listed: ${ids.join(',')}`);
    assert.equal(new Set(ids).size, ids.length, 'no duplicate conversations');
  });
});

test('cli reads: conversations resolve through their owning project root', async () => {
  await withHome(async (home) => {
    const cwdA = path.join(home, 'proja');
    const cwdB = path.join(home, 'projb');
    await makeConv(home, cwdA, 'conv-a', { runState: { turnState: 'idle' }, messages: [userMsg], meta: { firstPrompt: 'prompt A' } });
    await makeConv(home, cwdB, 'conv-b', { runState: { turnState: 'idle' }, messages: [userMsg], meta: { firstPrompt: 'prompt B' } });
    const backend = new CliBackend(cwdA);
    backend.registerConversationRoot('conv-b', cwdB);
    const threadB = (await backend.getThread('conv-b')) as { firstPrompt?: string };
    assert.equal(threadB.firstPrompt, 'prompt B', 'conv-b reads from projb, not the constructor root');
    const threadA = (await backend.getThread('conv-a')) as { firstPrompt?: string };
    assert.equal(threadA.firstPrompt, 'prompt A');
  });
});
