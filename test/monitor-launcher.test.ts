import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AutoMonitorController,
  buildTerminalLaunchPlan,
  createAutoMonitorController,
  parseMonitorExtraArgs,
  resolveAutoMonitorMode,
  type AutoMonitorMode,
  type TerminalLaunchPlan,
} from '../src/monitor/launcher.js';

test('resolveAutoMonitorMode: parses env values and blockers', () => {
  assert.equal(resolveAutoMonitorMode({}), 'off');
  assert.equal(resolveAutoMonitorMode({ FREEBUFF_MCP_AUTO_MONITOR: '1' }), 'serve');
  assert.equal(resolveAutoMonitorMode({ FREEBUFF_MCP_AUTO_MONITOR: 'true' }), 'serve');
  assert.equal(resolveAutoMonitorMode({ FREEBUFF_MCP_AUTO_MONITOR: 'serve' }), 'serve');
  assert.equal(resolveAutoMonitorMode({ FREEBUFF_MCP_AUTO_MONITOR: 'STARTUP' }), 'serve');
  assert.equal(resolveAutoMonitorMode({ FREEBUFF_MCP_AUTO_MONITOR: 'turn' }), 'turn');
  assert.equal(resolveAutoMonitorMode({ FREEBUFF_MCP_AUTO_MONITOR: ' session ' }), 'turn');
  assert.equal(resolveAutoMonitorMode({ FREEBUFF_MCP_AUTO_MONITOR: 'run' }), 'turn');
  assert.equal(resolveAutoMonitorMode({ FREEBUFF_MCP_AUTO_MONITOR: 'bogus' }), 'off');
  assert.equal(resolveAutoMonitorMode({ FREEBUFF_MCP_AUTO_MONITOR: 'serve', FREEBUFF_MCP_MONITOR: '0' }), 'off');
  assert.equal(resolveAutoMonitorMode({ FREEBUFF_MCP_AUTO_MONITOR: 'serve', FREEBUFF_MCP_MONITOR: 'false' }), 'off');
  assert.equal(resolveAutoMonitorMode({ FREEBUFF_MCP_AUTO_MONITOR: 'serve', FREEBUFF_MCP_MONITOR: 'true' }), 'serve');
  assert.equal(resolveAutoMonitorMode({ FREEBUFF_MCP_AUTO_MONITOR: 'serve', CI: 'true' }), 'off');
  assert.equal(resolveAutoMonitorMode({ FREEBUFF_MCP_AUTO_MONITOR: 'serve', NODE_ENV: 'test' }), 'off');
});

test('parseMonitorExtraArgs: allowlists safe flags and rejects arbitrary tokens', () => {
  assert.deepEqual(parseMonitorExtraArgs(), []);
  assert.deepEqual(parseMonitorExtraArgs('   '), []);
  assert.deepEqual(
    parseMonitorExtraArgs('--verbose --no-color --json --compact --no-thinking --thinking'),
    ['--verbose', '--no-color', '--json', '--compact', '--no-thinking', '--thinking'],
  );
  assert.deepEqual(
    parseMonitorExtraArgs('--verbose ; rm -rf / --token=abc $(whoami) --pid 1 "x" \n--json'),
    ['--verbose', '--json'],
  );
  assert.deepEqual(parseMonitorExtraArgs('--verbose --verbose'), ['--verbose']);
});

test('buildTerminalLaunchPlan windows: uses wt.exe when present, cmd.exe fallback otherwise', () => {
  const base = {
    platform: 'win32' as const,
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    cliPath: 'C:\\app\\dist\\src\\cli.js',
    pid: 4242,
    extraArgs: ['--verbose', '--json'],
    env: {},
  };
  const wt = buildTerminalLaunchPlan({ ...base, hasCommand: (cmd) => cmd === 'wt.exe' });
  assert.ok(wt);
  assert.equal(wt.command, 'wt.exe');
  assert.deepEqual(wt.args, [
    '-w', 'new', '--title', 'Freebuff Monitor',
    base.nodePath, base.cliPath, 'monitor', '--pid', '4242', '--verbose', '--json',
  ]);

  const ps = buildTerminalLaunchPlan({ ...base, hasCommand: () => false });
  assert.ok(ps);
  assert.equal(ps.command, 'powershell.exe');
  assert.equal(ps.args[0], '-NoProfile');
  assert.equal(ps.args[1], '-NonInteractive');
  assert.equal(ps.args[2], '-Command');
  assert.ok(ps.args[3]!.includes("Start-Process -FilePath 'C:\\Program Files\\nodejs\\node.exe'"));
  assert.ok(ps.args[3]!.includes("'monitor', '--pid', '4242', '--verbose', '--json'"));
});

test('buildTerminalLaunchPlan macOS: uses osascript with shell-quoted and AppleScript-escaped command', () => {
  const plan = buildTerminalLaunchPlan({
    platform: 'darwin',
    nodePath: '/usr/local/bin/node',
    cliPath: '/Users/me/My App/cli.js',
    pid: 7,
    extraArgs: ['--no-color'],
  });
  assert.ok(plan);
  assert.equal(plan.command, 'osascript');
  assert.equal(plan.args[0], '-e');
  const script = plan.args[1]!;
  assert.match(script, /^tell application "Terminal" to do script "/);
  assert.ok(script.includes("'/Users/me/My App/cli.js'"));
  assert.ok(script.includes('monitor --pid 7 --no-color'));
  assert.ok(script.endsWith('"'));
});

test('buildTerminalLaunchPlan linux: requires DISPLAY/WAYLAND_DISPLAY and selects first available emulator', () => {
  const base = {
    platform: 'linux' as const,
    nodePath: '/usr/bin/node',
    cliPath: '/opt/freebuff/cli.js',
    pid: 99,
  };
  assert.equal(buildTerminalLaunchPlan({ ...base, env: {}, hasCommand: () => true }), null);
  assert.equal(buildTerminalLaunchPlan({ ...base, env: { DISPLAY: ':0' }, hasCommand: () => false }), null);

  const gnome = buildTerminalLaunchPlan({
    ...base,
    env: { DISPLAY: ':0' },
    hasCommand: (cmd) => cmd === 'gnome-terminal' || cmd === 'xterm',
  });
  assert.ok(gnome);
  assert.equal(gnome.command, 'gnome-terminal');
  assert.deepEqual(gnome.args, [
    '--', base.nodePath, base.cliPath, 'monitor', '--pid', '99',
  ]);

  const konsole = buildTerminalLaunchPlan({
    ...base,
    env: { WAYLAND_DISPLAY: 'wayland-0' },
    hasCommand: (cmd) => cmd === 'konsole',
  });
  assert.ok(konsole);
  assert.equal(konsole.command, 'konsole');
  assert.deepEqual(konsole.args, [
    '-e', base.nodePath, base.cliPath, 'monitor', '--pid', '99',
  ]);

  const xterm = buildTerminalLaunchPlan({
    ...base,
    env: { DISPLAY: ':0' },
    hasCommand: (cmd) => cmd === 'xterm',
  });
  assert.ok(xterm);
  assert.equal(xterm.command, 'xterm');
  assert.deepEqual(xterm.args, ['-e', base.nodePath, base.cliPath, 'monitor', '--pid', '99']);
});

test('buildTerminalLaunchPlan never forwards a bearer token or unsafe extra args', () => {
  const token = 'super-secret-token-123';
  const env = { FREEBUFF_MCP_TOKEN: token, DISPLAY: ':0' } as NodeJS.ProcessEnv;
  const platforms: NodeJS.Platform[] = ['win32', 'darwin', 'linux'];
  for (const platform of platforms) {
    const plan = buildTerminalLaunchPlan({
      platform,
      nodePath: '/node',
      cliPath: '/cli.js',
      pid: 5,
      extraArgs: ['--verbose', '--token', token, ';', 'evil'],
      env,
      hasCommand: () => true,
    });
    assert.ok(plan);
    const flat = [plan.command, ...plan.args].join(' ');
    assert.equal(flat.includes(token), false, `token leaked on ${platform}`);
    assert.equal(plan.args.includes('--token'), false);
    assert.equal(plan.args.includes('evil'), false);
    assert.ok(flat.includes('--verbose'));
  }
});

interface ControllerHarness {
  controller: AutoMonitorController;
  launches: TerminalLaunchPlan[];
  clientCount: { value: number };
  clock: { now: number };
}

function makeController(options: {
  mode: AutoMonitorMode;
  clientCount?: number;
  launchFn?: (plan: TerminalLaunchPlan) => { unref?: () => void } | void;
  platform?: NodeJS.Platform;
  hasCommand?: (cmd: string) => boolean;
  env?: NodeJS.ProcessEnv;
}): ControllerHarness {
  const launches: TerminalLaunchPlan[] = [];
  const clientCount = { value: options.clientCount ?? 0 };
  const clock = { now: 1_000_000 };
  const controller = new AutoMonitorController({
    mode: options.mode,
    monitor: { get clientCount() { return clientCount.value; } },
    cliPath: '/app/cli.js',
    nodePath: '/usr/bin/node',
    extraArgs: ['--verbose'],
    platform: options.platform ?? 'linux',
    env: options.env ?? { DISPLAY: ':0' },
    hasCommand: options.hasCommand ?? (() => true),
    now: () => clock.now,
    launchFn: options.launchFn ?? ((plan) => { launches.push(plan); }),
  });
  return { controller, launches, clientCount, clock };
}

test('AutoMonitorController: mode gating', () => {
  const off = makeController({ mode: 'off' });
  assert.equal(off.controller.maybeLaunch('serve'), false);
  assert.equal(off.controller.maybeLaunch('turn'), false);
  assert.equal(off.launches.length, 0);

  const serve = makeController({ mode: 'serve' });
  assert.equal(serve.controller.maybeLaunch('turn'), false);
  assert.equal(serve.launches.length, 0);
  assert.equal(serve.controller.maybeLaunch('serve'), true);
  assert.equal(serve.launches.length, 1);

  const turn = makeController({ mode: 'turn' });
  assert.equal(turn.controller.maybeLaunch('serve'), false);
  assert.equal(turn.controller.maybeLaunch('turn'), true);
  assert.equal(turn.launches.length, 1);
});

test('AutoMonitorController: skips launch when a monitor client is already connected', () => {
  const h = makeController({ mode: 'serve', clientCount: 1 });
  assert.equal(h.controller.maybeLaunch('serve'), false);
  assert.equal(h.launches.length, 0);

  h.clientCount.value = 0;
  assert.equal(h.controller.maybeLaunch('serve'), true);
  assert.equal(h.launches.length, 1);
});

test('AutoMonitorController: cooldown suppresses duplicates and allows relaunch after monitor closes', () => {
  const h = makeController({ mode: 'turn' });
  assert.equal(h.controller.maybeLaunch('turn'), true);
  assert.equal(h.launches.length, 1);

  h.clock.now += 5_000;
  assert.equal(h.controller.maybeLaunch('turn'), false, 'within cooldown');
  assert.equal(h.launches.length, 1);

  h.clock.now += 5_000;
  h.clientCount.value = 1;
  assert.equal(h.controller.maybeLaunch('turn'), false, 'monitor connected');
  assert.equal(h.launches.length, 1);

  h.clientCount.value = 0;
  assert.equal(h.controller.maybeLaunch('turn'), true, 'relaunch after cooldown and disconnect');
  assert.equal(h.launches.length, 2);
});

test('AutoMonitorController: calls unref on spawned child and does not throw on spawn errors', () => {
  let unrefCalls = 0;
  const ok = makeController({
    mode: 'serve',
    launchFn: () => ({ unref: () => { unrefCalls += 1; } }),
  });
  assert.equal(ok.controller.maybeLaunch('serve'), true);
  assert.equal(unrefCalls, 1);

  const originalError = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => { logged.push(String(args[0])); };
  try {
    const failing = makeController({
      mode: 'serve',
      launchFn: () => { throw new Error('spawn ENOENT'); },
    });
    assert.equal(failing.controller.maybeLaunch('serve'), false);
    assert.equal(logged.length, 1);
    assert.match(logged[0]!, /spawn ENOENT/);
  } finally {
    console.error = originalError;
  }
});

test('createAutoMonitorController: resolves mode and extra args from env and skips when off', () => {
  const launches: TerminalLaunchPlan[] = [];
  const controller = createAutoMonitorController(
    { clientCount: 0 },
    {
      env: { FREEBUFF_MCP_AUTO_MONITOR: 'serve', FREEBUFF_MCP_MONITOR_ARGS: '--verbose --bad', DISPLAY: ':0' },
      cliPath: '/app/cli.js',
      nodePath: '/usr/bin/node',
      platform: 'linux',
      hasCommand: () => true,
      launchFn: (plan) => { launches.push(plan); },
    },
  );
  assert.equal(controller.mode, 'serve');
  assert.deepEqual(controller.extraArgs, ['--verbose']);
  assert.equal(controller.maybeLaunch('serve'), true);
  assert.equal(launches.length, 1);
  assert.ok(launches[0]!.args.includes('--verbose'));
  assert.equal(launches[0]!.args.includes('--bad'), false);
});
