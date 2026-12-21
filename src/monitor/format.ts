import type { BridgeEvent } from '../bridge/types.js';
import { redact } from '../security.js';

const OSC_PATTERN = /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g;
const CSI_PATTERN = /\u001B\[[0-?]*[ -/]*[@-~]/g;
const C1_CSI_PATTERN = /\u009B[0-?]*[ -/]*[@-~]/g;
const ESC_OTHER_PATTERN = /\u001B[@-_]/g;
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Remove raw ANSI/OSC/CSI terminal control sequences. */
export function stripAnsi(input: string): string {
  return input
    .replace(OSC_PATTERN, '')
    .replace(CSI_PATTERN, '')
    .replace(C1_CSI_PATTERN, '')
    .replace(ESC_OTHER_PATTERN, '');
}

/** Clean PTY/TUI text: strip escapes, normalize newlines, collapse noise. */
export function cleanMessage(input: string): string {
  const withoutEscapes = stripAnsi(input).replace(/\r\n?/g, '\n').replace(CONTROL_CHARS, '');
  return withoutEscapes
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

const CODES = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  warn: '\x1b[1;33m',
  error: '\x1b[1;31m',
} as const;

type ColorName = keyof typeof CODES;

function paint(enabled: boolean, color: ColorName, text: string): string {
  return enabled ? `${CODES[color]}${text}${CODES.reset}` : text;
}

/** Colors are on only for a TTY without NO_COLOR and without --no-color. */
export function shouldUseColor(env: NodeJS.ProcessEnv = process.env, isTTY: boolean | undefined = process.stdout.isTTY): boolean {
  if (env.NO_COLOR !== undefined) return false;
  return Boolean(isTTY);
}

const TEST_COMMAND = /\b(?:test|tests|vitest|jest|pytest|mocha|tap)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b/i;

export function isTestCommand(command: string | undefined): boolean {
  if (!command) return false;
  return TEST_COMMAND.test(command);
}

export interface FormatOptions {
  color?: boolean;
  json?: boolean;
}

function tag(enabled: boolean, color: ColorName, label: string): string {
  return paint(enabled, color, `[${label}]`);
}

/**
 * Format one BridgeEvent as a human-readable line, or as a single-line redacted
 * JSON object in NDJSON mode.
 */
export function formatEventLine(rawEvent: BridgeEvent, options: FormatOptions = {}): string {
  const event = redact(rawEvent) as BridgeEvent;
  if (options.json) return JSON.stringify(event);

  const color = options.color === true;
  const text = event.message ? cleanMessage(event.message) : '';
  const error = event.error ? cleanMessage(event.error) : '';
  const command = event.command ? cleanMessage(event.command) : '';
  const tool = event.tool ? cleanMessage(event.tool) : '';
  const files = (event.files ?? []).map((file) => cleanMessage(file)).filter(Boolean);
  const phase = event.phase;

  const tests = phase === 'running_tests' || isTestCommand(command);
  const seq = paint(color, 'dim', `#${event.sequence}`);
  const wrap = (colorName: ColorName, label: string, body: string): string => `${seq} ${tag(color, colorName, label)} ${body}`;
  const suffix = (parts: string[]): string => parts.filter(Boolean).join(' ');

  switch (event.type) {
    case 'assistant_delta':
    case 'assistant_message':
      return wrap('cyan', 'assistant', text || paint(color, 'dim', '(empty)'));
    case 'tool_started': {
      const body = suffix([
        `${paint(color, 'bold', tool || 'tool')} started`,
        command ? `$ ${command}` : '',
        files.length ? files.join(', ') : '',
        text ? `— ${text}` : '',
      ]);
      return wrap('blue', 'tool', body);
    }
    case 'tool_finished': {
      const body = suffix([
        `${paint(color, 'bold', tool || 'tool')} finished`,
        text ? `— ${text}` : '',
        error ? `— ${paint(color, 'red', error)}` : '',
      ]);
      return wrap('blue', 'tool', body);
    }
    case 'command_started':
      return wrap(tests ? 'magenta' : 'blue', tests ? 'tests' : 'command', `$ ${command || text || '(command)'}`);
    case 'command_finished': {
      const failed = Boolean(error);
      const body = suffix([
        `${paint(color, 'bold', command || 'command')} ${failed ? 'failed' : 'finished'}`,
        text ? `— ${text}` : '',
        error ? `— ${paint(color, 'red', error)}` : '',
      ]);
      return wrap(tests ? 'magenta' : 'blue', tests ? 'tests' : 'command', body);
    }
    case 'file_changed':
      return wrap('cyan', 'files', files.length ? files.join(', ') : text || '(changed)');
    case 'waiting_for_user': {
      const headline = paint(color, 'warn', '!! WAITING FOR USER APPROVAL / INPUT');
      const extra = suffix([
        text ? text : '',
        files.length ? `files: ${files.join(', ')}` : '',
        error ? paint(color, 'red', error) : '',
      ]);
      return `${seq} ${headline}${extra ? ` — ${extra}` : ''}`;
    }
    case 'phase': {
      if (phase === 'running_tests') {
        return wrap('magenta', 'tests', suffix(['running tests', text ? `— ${text}` : '']));
      }
      return wrap('dim', 'phase', suffix([phase ?? 'phase', text ? `— ${text}` : '', error ? paint(color, 'red', error) : '']));
    }
    case 'queued':
      return wrap('yellow', 'turn', suffix(['queued', text ? `— ${text}` : '']));
    case 'turn_started': {
      if (event.metadata?.role === 'user' && text) {
        return wrap('green', 'user', text);
      }
      return wrap('yellow', 'turn', suffix(['started', text ? `— ${text}` : '', command ? `$ ${command}` : '']));
    }
    case 'completed':
      return wrap('green', 'done', suffix(['turn completed', text ? `— ${text}` : '']));
    case 'failed':
      return wrap('error', 'failed', suffix(['turn failed', error ? `— ${paint(color, 'red', error)}` : text ? `— ${text}` : '']));
    case 'cancelled':
      return wrap('yellow', 'cancelled', suffix(['turn cancelled', text ? `— ${text}` : '', error ? `— ${paint(color, 'red', error)}` : '']));
    case 'rate_limited':
      return wrap('yellow', 'rate-limited', suffix(['rate limited or at capacity', error ? `— ${error}` : text ? `— ${text}` : '']));
    case 'connection_state':
      return wrap('dim', 'connection', suffix([event.state ?? 'state changed', text ? `— ${text}` : '']));
    default:
      return wrap('dim', event.type, suffix([event.state ?? '', command ? `$ ${command}` : '', tool ? `tool ${tool}` : '', files.length ? files.join(', ') : '', text, error ? paint(color, 'red', error) : '']));
  }
}
