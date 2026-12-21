import { spawn } from 'node:child_process';
import { existsSync, lstatSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type AutoMonitorMode = 'off' | 'serve' | 'turn';

export type AutoMonitorTrigger = 'serve' | 'turn';

export interface TerminalLaunchPlan {
  command: string;
  args: string[];
}

export interface AutoMonitorMonitorLike {
  readonly clientCount: number;
}

export interface TerminalLaunchPlanOptions {
  platform: NodeJS.Platform;
  nodePath: string;
  cliPath: string;
  pid: number;
  extraArgs?: string[];
  title?: string;
  env?: NodeJS.ProcessEnv;
  hasCommand?: (cmd: string) => boolean;
}

/** Only these flag tokens may be forwarded to the monitor CLI. */
const SAFE_MONITOR_FLAGS = [
  '--no-thinking',
  '--thinking',
  '--verbose',
  '--compact',
  '--no-color',
  '--json',
] as const;

const SAFE_FLAG_SET: ReadonlySet<string> = new Set(SAFE_MONITOR_FLAGS);

const LINUX_TERMINALS = [
  'x-terminal-emulator',
  'gnome-terminal',
  'konsole',
  'xfce4-terminal',
  'kitty',
  'alacritty',
  'xterm',
] as const;

const LAUNCH_COOLDOWN_MS = 10_000;
const DEFAULT_TITLE = 'Freebuff Monitor';

/** Decide whether the auto-monitor should launch at startup, on a turn, or never. */
export function resolveAutoMonitorMode(env: NodeJS.ProcessEnv = process.env): AutoMonitorMode {
  const monitorRaw = env.FREEBUFF_MCP_MONITOR;
  if (typeof monitorRaw === 'string') {
    const value = monitorRaw.trim().toLowerCase();
    if (value === '0' || value === 'false') return 'off';
  }
  if (env.CI && env.CI !== '0' && env.CI.toLowerCase() !== 'false') return 'off';
  if (env.NODE_ENV === 'test') return 'off';
  const raw = env.FREEBUFF_MCP_AUTO_MONITOR?.trim().toLowerCase();
  if (!raw) return 'off';
  if (raw === '1' || raw === 'true' || raw === 'serve' || raw === 'startup') return 'serve';
  if (raw === 'turn' || raw === 'session' || raw === 'run') return 'turn';
  return 'off';
}

/**
 * Parse FREEBUFF_MCP_MONITOR_ARGS into an allowlisted list of monitor flags.
 * Arbitrary shell tokens and metacharacters are dropped, never forwarded.
 */
export function parseMonitorExtraArgs(raw?: string): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  // Split on any non-flag character so attached punctuation cannot bypass or
  // smuggle tokens; only exact allowlisted flags survive the filter below.
  const tokens = raw.split(/[^A-Za-z0-9_-]+/).filter(Boolean);
  const safe: string[] = [];
  for (const token of tokens) {
    if (SAFE_FLAG_SET.has(token) && !safe.includes(token)) safe.push(token);
  }
  return safe;
}

function defaultHasCommand(cmd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const pathValue = env.PATH ?? env.Path ?? '';
  const dirs = pathValue.split(path.delimiter).filter(Boolean);
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    const winAppsDir = path.join(localAppData, 'Microsoft', 'WindowsApps');
    if (!dirs.some((dir) => dir.toLowerCase() === winAppsDir.toLowerCase())) dirs.push(winAppsDir);
    const exts = (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
      .split(';')
      .map((ext) => ext.trim().toLowerCase())
      .filter(Boolean);
    const lower = cmd.toLowerCase();
    const hasExt = exts.some((ext) => lower.endsWith(ext));
    for (const dir of dirs) {
      const candidates = hasExt ? [cmd] : exts.map((ext) => `${cmd}${ext}`);
      for (const candidate of candidates) {
        const full = path.join(dir, candidate);
        try {
          if (existsSync(full)) return true;
        } catch { /* ignore */ }
        try {
          // Windows App Execution Aliases (e.g. wt.exe) are reparse points
          // where existsSync can fail while lstatSync succeeds.
          lstatSync(full);
          return true;
        } catch { /* not found */ }
      }
    }
    return false;
  }
  for (const dir of dirs) {
    try {
      const full = path.join(dir, cmd);
      const stat = statSync(full);
      if (stat.isFile() && (stat.mode & 0o111) !== 0) return true;
    } catch { /* not found or unreadable */ }
  }
  return false;
}

/** POSIX single-quote a shell argument. */
function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@%+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Escape a shell command string for an AppleScript double-quoted string. */
function appleScriptEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function safeExtraArgs(extraArgs: string[] | undefined): string[] {
  if (!Array.isArray(extraArgs)) return [];
  const safe: string[] = [];
  for (const token of extraArgs) {
    if (typeof token === 'string' && SAFE_FLAG_SET.has(token) && !safe.includes(token)) safe.push(token);
  }
  return safe;
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Build the terminal launch command for this platform. The bearer token is
 * never included: the monitor CLI reads it from the private registry file.
 */
export function buildTerminalLaunchPlan(options: TerminalLaunchPlanOptions): TerminalLaunchPlan | null {
  const { platform, nodePath, cliPath, pid } = options;
  const title = options.title?.trim() || DEFAULT_TITLE;
  const env = options.env ?? process.env;
  const hasCommand = options.hasCommand ?? ((cmd: string) => defaultHasCommand(cmd, env));
  const monitorArgs = ['monitor', '--pid', String(pid), ...safeExtraArgs(options.extraArgs)];

  if (platform === 'win32') {
    if (hasCommand('wt.exe')) {
      return { command: 'wt.exe', args: ['-w', 'new', '--title', title, nodePath, cliPath, ...monitorArgs] };
    }
    const argList = [cliPath, ...monitorArgs].map(psSingleQuote).join(', ');
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', `Start-Process -FilePath ${psSingleQuote(nodePath)} -ArgumentList @(${argList})`],
    };
  }

  if (platform === 'darwin') {
    const commandLine = [nodePath, cliPath, ...monitorArgs].map(shellQuote).join(' ');
    const script = `tell application "Terminal" to do script "${appleScriptEscape(commandLine)}"`;
    return { command: 'osascript', args: ['-e', script] };
  }

  if (platform === 'linux') {
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return null;
    for (const terminal of LINUX_TERMINALS) {
      if (!hasCommand(terminal)) continue;
      const separator = terminal === 'gnome-terminal' ? '--' : '-e';
      return { command: terminal, args: [separator, nodePath, cliPath, ...monitorArgs] };
    }
    return null;
  }

  return null;
}

export interface AutoMonitorLaunchChild {
  unref?: () => void;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

export interface AutoMonitorControllerOptions {
  mode: AutoMonitorMode;
  monitor: AutoMonitorMonitorLike;
  cliPath: string;
  nodePath: string;
  extraArgs?: string[];
  title?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  hasCommand?: (cmd: string) => boolean;
  launchFn?: (plan: TerminalLaunchPlan) => AutoMonitorLaunchChild | void;
  now?: () => number;
  cooldownMs?: number;
}

function defaultLaunchFn(plan: TerminalLaunchPlan): AutoMonitorLaunchChild {
  const child = spawn(plan.command, plan.args, { detached: true, stdio: 'ignore', windowsHide: false });
  // A failed detached spawn emits 'error' asynchronously; never crash the bridge.
  child.on('error', () => undefined);
  return child;
}

export class AutoMonitorController {
  readonly mode: AutoMonitorMode;
  readonly monitor: AutoMonitorMonitorLike;
  readonly cliPath: string;
  readonly nodePath: string;
  readonly extraArgs: string[];
  private readonly title: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly hasCommand: (cmd: string) => boolean;
  private readonly launchFn: (plan: TerminalLaunchPlan) => AutoMonitorLaunchChild | void;
  private readonly now: () => number;
  private readonly cooldownMs: number;
  private lastLaunchAt: number | undefined;

  constructor(options: AutoMonitorControllerOptions) {
    this.mode = options.mode;
    this.monitor = options.monitor;
    this.cliPath = options.cliPath;
    this.nodePath = options.nodePath;
    this.extraArgs = safeExtraArgs(options.extraArgs);
    this.title = options.title ?? DEFAULT_TITLE;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.hasCommand = options.hasCommand ?? defaultHasCommand;
    this.launchFn = options.launchFn ?? defaultLaunchFn;
    this.now = options.now ?? (() => Date.now());
    this.cooldownMs = options.cooldownMs ?? LAUNCH_COOLDOWN_MS;
  }

  /** Launch the terminal monitor once when allowed. Never throws. */
  maybeLaunch(trigger: AutoMonitorTrigger): boolean {
    if (this.mode === 'off') return false;
    if (this.mode === 'serve' && trigger !== 'serve') return false;
    if (this.mode === 'turn' && trigger !== 'turn') return false;
    try {
      if (this.monitor.clientCount > 0) return false;
      const now = this.now();
      if (this.lastLaunchAt !== undefined && now - this.lastLaunchAt < this.cooldownMs) return false;
      const plan = buildTerminalLaunchPlan({
        platform: this.platform,
        nodePath: this.nodePath,
        cliPath: this.cliPath,
        pid: process.pid,
        extraArgs: this.extraArgs,
        title: this.title,
        env: this.env,
        hasCommand: this.hasCommand,
      });
      if (!plan) return false;
      const child = this.launchFn(plan);
      child?.unref?.();
      this.lastLaunchAt = now;
      return true;
    } catch (error) {
      console.error(`freebuff-mcp auto-monitor: could not open a terminal window: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
}

function defaultCliPath(): string {
  const entry = process.argv[1];
  if (entry) return path.resolve(entry);
  try {
    return fileURLToPath(new URL('../cli.js', import.meta.url));
  } catch {
    return 'cli.js';
  }
}

export function createAutoMonitorController(
  monitor: AutoMonitorMonitorLike,
  options: Partial<AutoMonitorControllerOptions> = {},
): AutoMonitorController {
  const env = options.env ?? process.env;
  return new AutoMonitorController({
    ...options,
    mode: options.mode ?? resolveAutoMonitorMode(env),
    monitor,
    cliPath: options.cliPath ?? defaultCliPath(),
    nodePath: options.nodePath ?? process.execPath,
    extraArgs: options.extraArgs ?? parseMonitorExtraArgs(env.FREEBUFF_MCP_MONITOR_ARGS),
  });
}
