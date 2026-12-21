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
  brightCyan: '\x1b[1;36m',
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
  /** When false, reasoning/thinking events are omitted. Defaults to true. */
  thinking?: boolean;
}

function tag(enabled: boolean, color: ColorName, label: string): string {
  return paint(enabled, color, `[${label}]`);
}

function metadataRecord(event: BridgeEvent): Record<string, unknown> | undefined {
  const metadata = (event as { metadata?: unknown }).metadata;
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? metadata as Record<string, unknown>
    : undefined;
}

/** True when the event carries a live thinking/reasoning chunk. */
export function isThinkingEvent(event: BridgeEvent): boolean {
  return metadataRecord(event)?.role === 'thinking';
}

/** Extract the cleaned thinking chunk carried in event metadata. */
export function thinkingTextOf(event: BridgeEvent): string {
  const metadata = metadataRecord(event);
  if (!metadata || metadata.role !== 'thinking') return '';
  const raw = typeof metadata.thinking === 'string'
    ? metadata.thinking
    : typeof event.message === 'string'
      ? event.message
      : '';
  return raw ? cleanMessage(raw) : '';
}

/**
 * Format one BridgeEvent as a human-readable line, or as a single-line redacted
 * JSON object in NDJSON mode.
 */
export function formatEventLine(rawEvent: BridgeEvent, options: FormatOptions = {}): string {
  const event = redact(rawEvent) as BridgeEvent;
  if (options.json) return JSON.stringify(event);

  if (isThinkingEvent(event) && options.thinking === false) return '';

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
      if (isThinkingEvent(event)) {
        const thinking = thinkingTextOf(event);
        if (!thinking) return '';
        return wrap('dim', 'thinking', `💭 ${thinking}`);
      }
      if (phase === 'running_tests') {
        return wrap('magenta', 'tests', suffix(['running tests', text ? `— ${text}` : '']));
      }
      return wrap('dim', 'phase', suffix([phase ?? 'phase', text ? `— ${text}` : '', error ? paint(color, 'red', error) : '']));
    }
    case 'queued':
      return wrap('yellow', 'turn', suffix(['queued', text ? `— ${text}` : '']));
    case 'turn_started': {
      if (metadataRecord(event)?.role === 'user' && text) {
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

export interface ConnectionBannerSession {
  id?: unknown;
  state?: unknown;
  model?: unknown;
  backendSessionId?: unknown;
}

export interface ConnectionBannerInfo {
  version?: string;
  pid: number | string;
  instanceId: string;
  mode: string;
  url: string;
  projectRoot: string;
  projectName?: string;
  sessions?: ConnectionBannerSession[];
  filters?: { sessionId?: string; threadId?: string };
  thinking?: boolean;
  verbose?: boolean;
  compact?: boolean;
  color?: boolean;
}

function projectBaseName(projectRoot: string): string {
  const trimmed = projectRoot.replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? projectRoot;
}

/**
 * Render the boxed connection header shown when the monitor connects to a
 * live bridge. Plain Unicode box drawing; ANSI colors only when requested.
 */
export function formatConnectionBanner(info: ConnectionBannerInfo): string {
  const color = info.color === true;
  const shortId = info.instanceId.length > 8 ? info.instanceId.slice(0, 8) : info.instanceId;
  const projectName = info.projectName ?? projectBaseName(info.projectRoot);
  const sessions = info.sessions ?? [];
  const flag = (value: boolean | undefined, fallback: boolean): string => ((value ?? fallback) ? 'on' : 'off');
  const lines: string[] = [
    `freebuff-mcp monitor v${info.version ?? 'unknown'}`,
    `Connected to freebuff-mcp bridge ${shortId} (pid ${info.pid}, ${info.mode})`,
    `URL: ${info.url}`,
    `Project: ${projectName} — ${info.projectRoot}`,
  ];
  if (sessions.length) {
    lines.push(`Sessions (${sessions.length}):`);
    for (const session of sessions) {
      const id = typeof session.id === 'string' ? session.id : '?';
      const state = typeof session.state === 'string' ? session.state : '?';
      const model = typeof session.model === 'string' && session.model ? `  model ${session.model}` : '';
      const thread = typeof session.backendSessionId === 'string' && session.backendSessionId ? `  thread ${session.backendSessionId}` : '';
      lines.push(`  • ${id}  ${state}${model}${thread}`);
    }
  } else {
    lines.push('Sessions (0)');
  }
  const flagParts = [
    `thinking ${flag(info.thinking, false)}`,
    `verbose ${flag(info.verbose, false)}`,
    `compact ${flag(info.compact, false)}`,
  ];
  if (info.filters?.sessionId) flagParts.push(`session ${info.filters.sessionId}`);
  if (info.filters?.threadId) flagParts.push(`thread ${info.filters.threadId}`);
  lines.push(`Flags: ${flagParts.join(' • ')}`);

  for (let i = 0; i < lines.length; i++) lines[i] = cleanMessage(lines[i]!).replace(/\n/g, ' ');
  const maxLen = Math.max(...lines.map((line) => line.length));
  const title = cleanMessage(`─ freebuff-mcp monitor v${info.version ?? 'unknown'} `).replace(/\n/g, ' ');
  const innerWidth = Math.max(maxLen + 2, title.length + 2);
  const border = (text: string): string => paint(color, 'cyan', text);
  const out: string[] = [];
  out.push(border(`╭${title}${'─'.repeat(Math.max(0, innerWidth - title.length))}╮`));
  for (const line of lines) {
    out.push(`${border('│')} ${line.padEnd(innerWidth - 2)} ${border('│')}`);
  }
  out.push(border(`╰${'─'.repeat(innerWidth)}╯`));
  return out.join('\n');
}

type Section = 'thinking' | 'assistant' | 'other';

export interface MonitorRendererOptions {
  color?: boolean;
  verbose?: boolean;
  thinking?: boolean;
  compact?: boolean;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function clockOf(event: BridgeEvent, fallback = new Date()): string {
  const parsed = event.timestamp ? new Date(event.timestamp) : fallback;
  const date = Number.isNaN(parsed.getTime()) ? fallback : parsed;
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function timeOf(event: BridgeEvent): number {
  const parsed = event.timestamp ? Date.parse(event.timestamp) : NaN;
  return Number.isFinite(parsed) ? parsed : Date.now();
}

const WRITE_TOOL = /^(write_file|str_replace|edit_file|create_file|delete_file|apply_patch|patch_file)$/i;
const SEARCH_TOOL = /^(code_search|glob|grep|find_files|search)$/i;
const READ_TOOL = /^(read_files?|list_directory)$/i;

function toolIcon(tool: string | undefined, phase: string | undefined, command: string | undefined): string {
  if (command || phase === 'running_command' || phase === 'running_tests') {
    return phase === 'running_tests' || isTestCommand(command) ? '🧪' : '▶';
  }
  if (!tool) return '🔧';
  if (WRITE_TOOL.test(tool)) return '✏️';
  if (SEARCH_TOOL.test(tool)) return '🔍';
  if (READ_TOOL.test(tool)) return '📖';
  return '🔧';
}

const PREVIEW_MAX_LINES = 6;
const PREVIEW_MAX_CHARS = 400;

/**
 * Stateful rich terminal renderer used by `freebuff-mcp monitor` in its default
 * mode. Groups consecutive thinking / assistant chunks under one section header,
 * compacts long tool output (unless verbose), and prints a turn summary footer.
 */
export class MonitorRenderer {
  private readonly color: boolean;
  private readonly verbose: boolean;
  private readonly thinking: boolean;
  private section: Section = 'other';
  private turnStartedAt?: number;
  private changedFiles = new Set<string>();

  constructor(options: MonitorRendererOptions = {}) {
    this.color = options.color === true;
    this.verbose = options.verbose === true;
    this.thinking = options.thinking !== false;
  }

  /** Clear per-connection render state. */
  reset(): void {
    this.section = 'other';
    this.turnStartedAt = undefined;
    this.changedFiles.clear();
  }

  private paint(color: ColorName, text: string): string {
    return paint(this.color, color, text);
  }

  private sectionHeader(clock: string, icon: string, label: string, color: ColorName): string {
    return `${this.paint('dim', clock)}  ${this.paint(color, `${icon} ${label}`)}`;
  }

  private bodyLines(text: string): string[] {
    return text.split('\n').map((line) => `  ${this.paint('dim', '│')} ${line}`);
  }

  private outputLines(text: string): string[] {
    if (!text) return [];
    const rawLines = text.split('\n');
    if (this.verbose) return this.bodyLines(text);
    let kept = rawLines.slice(0, PREVIEW_MAX_LINES);
    let truncated = rawLines.length > PREVIEW_MAX_LINES;
    let joined = kept.join('\n');
    if (joined.length > PREVIEW_MAX_CHARS) {
      joined = joined.slice(0, PREVIEW_MAX_CHARS);
      truncated = true;
    }
    kept = joined.split('\n');
    const out = this.bodyLines(joined);
    if (truncated) {
      const remaining = Math.max(1, rawLines.length - kept.length);
      out.push(`  ${this.paint('dim', `… (+${remaining} more lines; pass --verbose for full output)`)}`);
    }
    return out;
  }

  /** Render one event as zero or more terminal lines. */
  render(rawEvent: BridgeEvent): string {
    const event = redact(rawEvent) as BridgeEvent;
    const clock = clockOf(event);
    const text = event.message ? cleanMessage(event.message) : '';
    const error = event.error ? cleanMessage(event.error) : '';
    const command = event.command ? cleanMessage(event.command) : '';
    const tool = event.tool ? cleanMessage(event.tool) : '';
    const files = (event.files ?? []).map((file) => cleanMessage(file)).filter(Boolean);
    const metadata = metadataRecord(event);
    const phase = event.phase;

    // Live thinking / reasoning chunks.
    if (isThinkingEvent(event)) {
      if (!this.thinking) return '';
      const thinking = thinkingTextOf(event);
      if (!thinking) return '';
      const lines: string[] = [];
      if (this.section !== 'thinking') {
        this.section = 'thinking';
        lines.push(this.sectionHeader(clock, '💭', 'Thinking', 'dim'));
      }
      lines.push(...this.bodyLines(thinking));
      return lines.join('\n');
    }

    switch (event.type) {
      case 'assistant_delta':
      case 'assistant_message': {
        if (!text) return '';
        const lines: string[] = [];
        if (this.section !== 'assistant') {
          this.section = 'assistant';
          lines.push(this.sectionHeader(clock, '🤖', 'Assistant', 'brightCyan'));
        }
        lines.push(...this.bodyLines(text));
        return lines.join('\n');
      }
      case 'turn_started': {
        if (metadata?.role === 'user') {
          this.section = 'other';
          this.turnStartedAt = timeOf(event);
          this.changedFiles.clear();
          const lines = [this.sectionHeader(clock, '👤', 'User', 'green')];
          if (text) lines.push(...this.bodyLines(text));
          return lines.join('\n');
        }
        this.section = 'other';
        if (this.turnStartedAt === undefined) {
          this.turnStartedAt = timeOf(event);
          this.changedFiles.clear();
        }
        const body = [`started`, text ? `— ${text}` : '', command ? `$ ${command}` : ''].filter(Boolean).join(' ');
        return `${this.paint('dim', clock)}  ${this.paint('yellow', '⚙ Turn')} ${body}`;
      }
      case 'tool_started': {
        this.section = 'other';
        const icon = toolIcon(tool, phase, command);
        const parts = [`${icon} ${this.paint('bold', tool || 'tool')} started`];
        if (command) parts.push(`$ ${command}`);
        if (files.length) parts.push(`(${files.join(', ')})`);
        if (text) parts.push(`— ${text}`);
        return `${this.paint('dim', clock)}  ${parts.join('  ')}`;
      }
      case 'command_started': {
        this.section = 'other';
        const tests = phase === 'running_tests' || isTestCommand(command);
        const icon = tests ? '🧪' : '▶';
        return `${this.paint('dim', clock)}  ${icon} ${this.paint('bold', '$')} ${command || text || '(command)'}`;
      }
      case 'tool_finished':
      case 'command_finished': {
        this.section = 'other';
        const failed = Boolean(error);
        const tests = phase === 'running_tests' || isTestCommand(command);
        const icon = toolIcon(tool, phase, command);
        const label = tool || command || 'tool';
        const lines: string[] = [
          `${this.paint('dim', clock)}  ${icon} ${this.paint('bold', label)} ${failed ? this.paint('red', 'failed') : 'finished'}`,
        ];
        if (error) lines.push(...this.bodyLines(this.paint('red', error)));
        if (text) lines.push(...this.outputLines(text));
        if (!text && !error && tests) lines.push(`  ${this.paint('dim', '│')} (no output)`);
        return lines.join('\n');
      }
      case 'file_changed': {
        this.section = 'other';
        for (const file of files) this.changedFiles.add(file);
        const changed = files.length ? files.join(', ') : text || '(changed)';
        return `${this.paint('dim', clock)}  📄 Files changed: ${changed}`;
      }
      case 'waiting_for_user': {
        this.section = 'other';
        const lines: string[] = [`${this.paint('dim', clock)}  ${this.paint('yellow', '⚠ WAITING FOR USER APPROVAL / INPUT')}`];
        const body: string[] = [];
        if (text) body.push(...text.split('\n'));
        if (files.length) body.push(`files: ${files.join(', ')}`);
        if (error) body.push(error);
        if (!body.length) body.push('Waiting for approval or input.');
        const width = Math.max(36, ...body.map((line) => line.length));
        const border = (value: string): string => this.paint('yellow', value);
        lines.push(border(`╭${'─'.repeat(width + 2)}╮`));
        for (const line of body) lines.push(`${border('│')} ${line.padEnd(width)} ${border('│')}`);
        lines.push(border(`╰${'─'.repeat(width + 2)}╯`));
        return lines.join('\n');
      }
      case 'connection_state': {
        this.section = 'other';
        const model = typeof metadata?.model === 'string' ? metadata.model : '';
        if (event.state === 'model_selected' || model) {
          return `${this.paint('dim', clock)}  ⚙ Model set: ${model || text || event.state || ''}`;
        }
        return `${this.paint('dim', clock)}  ⚙ Connection: ${event.state ?? 'state changed'}${text ? ` — ${text}` : ''}`;
      }
      case 'completed': {
        this.section = 'other';
        const elapsedMs = this.turnStartedAt !== undefined ? Math.max(0, timeOf(event) - this.turnStartedAt) : 0;
        const seconds = (elapsedMs / 1000).toFixed(1);
        const count = this.changedFiles.size;
        const summary = `${seconds}s • ${count} file${count === 1 ? '' : 's'} changed`;
        this.turnStartedAt = undefined;
        this.changedFiles.clear();
        return `${this.paint('dim', clock)}  ${this.paint('green', '✅ Turn completed')} (${summary})`;
      }
      case 'failed': {
        this.section = 'other';
        const reason = error || text || 'unknown error';
        this.turnStartedAt = undefined;
        this.changedFiles.clear();
        return `${this.paint('dim', clock)}  ${this.paint('red', '❌ Turn failed')} — ${reason}`;
      }
      case 'cancelled': {
        this.section = 'other';
        this.turnStartedAt = undefined;
        this.changedFiles.clear();
        return `${this.paint('dim', clock)}  ${this.paint('yellow', '⏹ Turn cancelled')}${text ? ` — ${text}` : ''}`;
      }
      case 'rate_limited': {
        this.section = 'other';
        const reason = error || text;
        return `${this.paint('dim', clock)}  ${this.paint('yellow', '⚠ Rate limited or at capacity')}${reason ? ` — ${reason}` : ''}`;
      }
      case 'phase': {
        this.section = 'other';
        if (phase === 'running_tests') {
          return `${this.paint('dim', clock)}  🧪 running tests${text ? ` — ${text}` : ''}`;
        }
        return `${this.paint('dim', clock)}  ${this.paint('dim', `⚙ ${phase ?? 'phase'}${text ? ` — ${text}` : ''}`)}`;
      }
      case 'queued':
        this.section = 'other';
        return `${this.paint('dim', clock)}  ⚪ queued${text ? ` — ${text}` : ''}`;
      default: {
        this.section = 'other';
        return formatEventLine(event, { color: this.color, thinking: this.thinking });
      }
    }
  }
}
