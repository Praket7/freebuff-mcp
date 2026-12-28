import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import * as pty from 'node-pty';
import { assertSafeId, redactString } from './security.js';

export interface CliSessionSnapshot { id: string; conversationId?: string; pid: number; output: string; screenText?: string; exited: boolean; exitCode?: number; }

const CLI_ROWS = 48;
const CLI_COLS = 160;

// ponytail: readiness uses these VT controls; add xterm-headless if the CLI adopts others.
/** Minimal VT screen state for readiness checks; raw PTY history is not the visible screen. */
export class CliTerminalScreen {
  private lines = Array.from({ length: CLI_ROWS }, () => Array<string>(CLI_COLS).fill(' '));
  private row = 0;
  private col = 0;
  private mode: 'text' | 'escape' | 'csi' | 'osc' | 'osc-escape' = 'text';
  private csi = '';
  private savedRow = 0;
  private savedCol = 0;

  write(chunk: string): void {
    for (const char of chunk) {
      if (this.mode === 'osc') { if (char === '\x07') this.mode = 'text'; else if (char === '\x1b') this.mode = 'osc-escape'; continue; }
      if (this.mode === 'osc-escape') { this.mode = char === '\\' ? 'text' : 'osc'; continue; }
      if (this.mode === 'escape') {
        this.mode = 'text';
        if (char === '[') { this.mode = 'csi'; this.csi = ''; }
        else if (char === ']') this.mode = 'osc';
        else if (char === '7') { this.savedRow = this.row; this.savedCol = this.col; }
        else if (char === '8') { this.row = this.savedRow; this.col = this.savedCol; }
        else if (char === 'D') this.down(1);
        else if (char === 'M') this.row = Math.max(0, this.row - 1);
        else if (char === 'E') { this.down(1); this.col = 0; }
        continue;
      }
      if (this.mode === 'csi') {
        if (char >= '@' && char <= '~') { this.applyCsi(char); this.mode = 'text'; }
        else this.csi += char;
        continue;
      }
      if (char === '\x1b') this.mode = 'escape';
      else if (char === '\r') this.col = 0;
      else if (char === '\n') this.down(1);
      else if (char === '\b') this.col = Math.max(0, this.col - 1);
      else if (char === '\t') this.col = Math.min(CLI_COLS - 1, (this.col + 8) & ~7);
      else if (char >= ' ' && char !== '\x7f') {
        if (this.col >= CLI_COLS) { this.col = 0; this.down(1); }
        this.lines[this.row]![this.col++] = char;
      }
    }
  }

  text(): string { return this.lines.map((line) => line.join('').trimEnd()).join('\n'); }

  private down(count: number): void { this.row = Math.min(CLI_ROWS - 1, this.row + count); }

  private applyCsi(final: string): void {
    const params = this.csi.replace(/^[?>!]+/, '').split(';').map((n) => Number(n) || 0);
    const n = (index = 0): number => params[index] || 1;
    switch (final) {
      case 'A': this.row = Math.max(0, this.row - n()); break;
      case 'B': this.down(n()); break;
      case 'C': this.col = Math.min(CLI_COLS - 1, this.col + n()); break;
      case 'D': this.col = Math.max(0, this.col - n()); break;
      case 'E': this.down(n()); this.col = 0; break;
      case 'F': this.row = Math.max(0, this.row - n()); this.col = 0; break;
      case 'G': this.col = Math.max(0, Math.min(CLI_COLS - 1, n() - 1)); break;
      case 'H': case 'f': this.row = Math.max(0, Math.min(CLI_ROWS - 1, n() - 1)); this.col = Math.max(0, Math.min(CLI_COLS - 1, n(1) - 1)); break;
      case 'd': this.row = Math.max(0, Math.min(CLI_ROWS - 1, n() - 1)); break;
      case 'J':
        if (params[0] === 2 || params[0] === 3) this.lines = Array.from({ length: CLI_ROWS }, () => Array<string>(CLI_COLS).fill(' '));
        else if (params[0] === 0) { this.lines[this.row]!.fill(' ', this.col); for (let r = this.row + 1; r < CLI_ROWS; r++) this.lines[r]!.fill(' '); }
        else { for (let r = 0; r < this.row; r++) this.lines[r]!.fill(' '); this.lines[this.row]!.fill(' ', 0, this.col + 1); }
        break;
      case 'K':
        if (params[0] === 0) this.lines[this.row]!.fill(' ', this.col);
        else if (params[0] === 1) this.lines[this.row]!.fill(' ', 0, this.col + 1);
        else if (params[0] === 2) this.lines[this.row]!.fill(' ');
        break;
      case 's': this.savedRow = this.row; this.savedCol = this.col; break;
      case 'u': this.row = this.savedRow; this.col = this.savedCol; break;
    }
  }
}

const CLI_READY_PROMPT = /(?:Enter a coding task or \/ for commands|Start coding for)\b/i;
const CLI_CONNECTING = /\bConnecting\b/i;
const CLI_SESSION_OVER = /(?:Freebuff session over|holding queued messages until rejoin)/i;

/** Return a user-facing diagnosis only for explicit quota/capacity denials.
 * Generic mentions of "slow", queues, durations, or remaining quota are not
 * enough to infer rate limiting and must never be treated as such. */
export function detectCliRateLimit(text: string): string | undefined {
  const plain = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const explicitDenial = /(?:^|\n)\s*(?:error:\s*)?session limit reached\b/i.test(plain)
    || /(?:^|\n)\s*rate[- ]limited(?:[.!:]|$)/i.test(plain)
    || /free mode is briefly at capacity/i.test(plain)
    || /too many freebuff sessions on this network/i.test(plain)
    || /(?:freebuff|free mode|free tier).{0,100}\b(?:rate[- ]limited|quota exhausted|limit reached)\b/i.test(plain);
  return explicitDenial
    ? 'Freebuff is rate-limited or at capacity. Wait for the quota window to reset, or choose another available model, then retry.'
    : undefined;
}

export interface CliPromptBlock {
  state: 'failed' | 'rate_limited';
  error: string;
}

const CLI_ADMISSION_ACTION = /\bEnter: (?:choose another model|retry|take over|confirm and send|change model)\b/i;

/** What the CLI says when it refuses a prompt, and what the user can do about it. */
const CLI_ADMISSION_DENIALS: { state: CliPromptBlock['state']; text: RegExp; advice: string }[] = [
  {
    state: 'rate_limited',
    text: /(?:Not enough hours for|The accounts on this device share one daily allowance|Today's usage doesn't cover|An hour of|Session limit reached)\b.{0,320}?Choose another model or visit https:\/\/freebuff\.com\/plans\.?/i,
    advice: 'Wait for the quota window or choose another model in Freebuff, then retry.',
  },
  {
    state: 'rate_limited',
    text: /Too many Freebuff sessions on this network\.\s*Try again after another session finishes\.?/i,
    advice: 'Wait for another Freebuff session to finish, then retry.',
  },
  {
    state: 'failed',
    text: /(?:Freebuff is already running elsewhere\. Take over that session\?|Your paid session is in use elsewhere\.|Limited access without a subscription allows one session across CLI and Desktop\.|Your concurrent-session limit across CLI and Desktop is reached\.)/i,
    advice: 'The bridge does not take over another Freebuff session. Close the other session, then retry.',
  },
  {
    state: 'failed',
    text: /[A-Za-z0-9][^.]{0,80}? (?:starts a new session|may spend wallet hours|takes .{1,40} from your balance)(?=.{0,200}\bEnter: confirm and send\b)/i,
    advice: 'The bridge does not confirm this because it may spend hours or end another session. Confirm it in Freebuff or choose another model, then retry.',
  },
  {
    state: 'failed',
    text: /(?:This account is suspended\.|Freebuff is unavailable in [A-Z]{2}\.|Freebuff could not verify your location\.|Freebuff detected .{1,80} traffic\.|This server cannot safely start or resume your session yet\.|This session was taken over elsewhere\.|This session was released\.|This Freebuff session was released or taken over by another instance\.)/i,
    advice: 'Resolve this in Freebuff, then retry.',
  },
];

/**
 * Detect a CLI dialog that refuses the submitted prompt. These appear only on
 * the screen, never in log.jsonl or run-state.json. The "Starting your model
 * session" box also offers "Esc: back to draft", so only an Enter action or
 * known denial text counts.
 */
export function detectCliPromptBlock(text: string): CliPromptBlock | undefined {
  // Join wrapped and boxed dialog lines, so a message matches as one sentence.
  const flat = text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u2500-\u257f]/g, ' ')
    .replace(/\u2019/g, "'")
    .replace(/\s+/g, ' ');
  for (const { state, text: pattern, advice } of CLI_ADMISSION_DENIALS) {
    const denial = pattern.exec(flat)?.[0];
    if (denial) return { state, error: `FREEBUFF_ADMISSION_BLOCKED: Freebuff did not accept the prompt: ${redactString(denial)} ${advice}` };
  }
  const action = CLI_ADMISSION_ACTION.exec(flat)?.[0];
  return action
    ? { state: 'failed', error: `FREEBUFF_ADMISSION_BLOCKED: Freebuff did not accept the prompt and is waiting at a dialog ("${action}"). Resolve it in Freebuff, then retry.` }
    : undefined;
}

export function cliTerminalIsReady(screen: string): boolean {
  return CLI_READY_PROMPT.test(screen) && !CLI_CONNECTING.test(screen);
}

/**
 * Prepare text for a PTY-backed CLI prompt. ConPTY can surface each LF as an
 * Enter key event instead of preserving a bracketed paste, so Windows prompts
 * must be single-line to guarantee one submission. POSIX PTYs preserve the
 * bracketed multiline paste and keep the original line breaks.
 */
export function normalizeCliPrompt(text: string, platform = process.platform): string {
  const normalized = text.replace(/\r\n?/g, '\n');
  const platformSafe = platform === 'win32' ? normalized.replace(/\n+/g, ' ') : normalized;
  return platformSafe
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u001B]/g, '')
    .replace(/\x1b\[201~/g, ' ');
}

function cliCandidates(): string[] {
  const home = os.homedir();
  const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).flatMap((entry) => [path.join(entry, process.platform === 'win32' ? 'freebuff.exe' : 'freebuff'), path.join(entry, 'freebuff')]);
  return [process.env.FREEBUFF_CLI_PATH ?? '', path.join(home, '.config', 'manicode', 'freebuff.exe'), path.join(home, '.config', 'manicode', 'freebuff'), ...pathEntries].filter(Boolean);
}

export async function findFreebuffCli(): Promise<string | null> {
  for (const candidate of cliCandidates()) { try { const stat = await fs.stat(candidate); if (!stat.isFile()) continue; if (process.platform !== 'win32') await fs.access(candidate, 1); return candidate; } catch { /* try next */ } }
  return null;
}

export function describePtyLaunchError(error: unknown, file: string, cwd: string): Error {
  const detail = error instanceof Error ? error.message : String(error);
  const hint = /posix_spawnp failed/i.test(detail) ? ` Check that ${file} is executable, its interpreter exists, and node-pty was installed for this Node.js architecture. On macOS, repeated node-pty 1.1.0 launches can exhaust pseudo-terminal file descriptors; restart the bridge and update node-pty if the error repeats.` : '';
  return new Error(`Unable to start Freebuff CLI at ${file} (cwd ${cwd}): ${detail}.${hint}`);
}

export async function findLatestCliConversationId(cwd: string, minimumMtimeMs = 0): Promise<string | null> {
  const key = process.env.FREEBUFF_PROJECT_KEY ?? `${path.basename(cwd)}--${(await import('node:crypto')).createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12)}`;
  const roots = [path.join(os.homedir(), '.config', 'manicode', 'projects', key, 'chats'), path.join(os.homedir(), '.config', 'manicode', 'projects', path.basename(cwd), 'chats')];
  const candidates: Array<{ id: string; mtimeMs: number }> = [];
  for (const chats of roots) try {
    const entries = await fs.readdir(chats, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[A-Za-z0-9._:-]{1,200}$/.test(entry.name)) continue;
      const dir = path.join(chats, entry.name);
      const [meta, state, log] = await Promise.all([fs.stat(path.join(dir, 'chat-meta.json')).catch(() => null), fs.stat(path.join(dir, 'run-state.json')).catch(() => null), fs.stat(path.join(dir, 'log.jsonl')).catch(() => null)]);
      const mtimeMs = Math.max(meta?.mtimeMs ?? 0, state?.mtimeMs ?? 0, log?.mtimeMs ?? 0);
      if (log && mtimeMs >= minimumMtimeMs) candidates.push({ id: entry.name, mtimeMs });
    }
  } catch { /* try the legacy project key */ }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.id ?? null;
}

/** The pid recorded by the CLI process that created a conversation log. */
async function cliLogOwnerPid(logFile: string): Promise<number | undefined> {
  const handle = await fs.open(logFile, 'r').catch(() => undefined);
  if (!handle) return undefined;
  try {
    const head = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    for (const line of head.subarray(0, bytesRead).toString('utf8').split(/\r?\n/)) {
      try {
        const pid = asRecord(JSON.parse(line))?.pid;
        if (typeof pid === 'number') return pid;
      } catch { /* partially written or non-JSON line */ }
    }
  } catch { /* unreadable log */ } finally { await handle.close().catch(() => undefined); }
  return undefined;
}

/** Parent pid of running processes. Failure leaves descendants unverified. */
async function readParentPids(): Promise<Map<number, number>> {
  const parents = new Map<number, number>();
  if (process.platform === 'linux') {
    // Slim images have no `ps`. The parent pid is the second field after the
    // command name, which is in parentheses and can itself contain spaces.
    for (const entry of await fs.readdir('/proc').catch(() => [])) {
      if (!/^\d+$/.test(entry)) continue;
      const stat = await fs.readFile(`/proc/${entry}/stat`, 'utf8').catch(() => '');
      const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (parent) parents.set(Number(entry), parent);
    }
  } else if (process.platform === 'win32') {
    const command = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress';
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }).catch(() => ({ stdout: '' }));
    try {
      const parsed: unknown = JSON.parse(stdout);
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
        const row = asRecord(item);
        if (typeof row?.ProcessId === 'number' && typeof row.ParentProcessId === 'number') parents.set(row.ProcessId, row.ParentProcessId);
      }
    } catch { /* PowerShell unavailable or incomplete output */ }
  } else {
    const { stdout } = await promisify(execFile)('ps', ['-A', '-o', 'pid=,ppid='], { timeout: 2000, maxBuffer: 2 * 1024 * 1024 }).catch(() => ({ stdout: '' }));
    for (const line of stdout.split('\n')) {
      const [pid, parent] = line.trim().split(/\s+/).map(Number);
      if (pid && parent) parents.set(pid, parent);
    }
  }
  return parents;
}

/**
 * Find the conversation created by one specific CLI process. Several CLIs can
 * share a project folder, so the most recently modified chat may belong to
 * another one. Every CLI log record carries the pid of the process that wrote
 * it, so match on that and never guess. The npm `freebuff` command runs the CLI
 * as a child process, so verified descendants of `cliPid` count too.
 * The mtime floor skips chats from before this CLI started, whose pid may have
 * been reused.
 */
export async function findCliConversationIdByPid(cwd: string, cliPid: number, minimumMtimeMs: number): Promise<string | null> {
  const owners = new Map<number, string>();
  for (const chats of chatRoots(cwd)) {
    const entries = await fs.readdir(chats, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || !verifyConversationIdShape(entry.name)) continue;
      const logFile = path.join(chats, entry.name, 'log.jsonl');
      const stat = await fs.stat(logFile).catch(() => null);
      if (!stat || stat.mtimeMs < minimumMtimeMs) continue;
      const pid = await cliLogOwnerPid(logFile);
      if (pid === cliPid) return entry.name;
      if (pid) owners.set(pid, entry.name);
    }
  }
  if (!owners.size) return null;
  const parents = await readParentPids();
  for (const [pid, id] of owners) {
    const visited = new Set<number>();
    for (let parent = parents.get(pid); parent && parent > 1 && !visited.has(parent); parent = parents.get(parent)) {
      if (parent === cliPid) return id;
      visited.add(parent);
    }
  }
  return null;
}

/**
 * Cheap shape check for a Freebuff CLI conversation id. A syntactically valid
 * id is a prerequisite (never a substitute) for cliConversationExists.
 */
export function verifyConversationIdShape(conversationId: string): boolean {
  return /^[A-Za-z0-9._:-]{1,200}$/.test(conversationId) && !conversationId.startsWith('.') && !conversationId.includes('..');
}

export async function cliConversationExists(cwd: string, conversationId: string): Promise<boolean> {
  return (await findChatDir(cwd, conversationId)) !== null;
}

/** Shared conversation-store roots for a project. */
function chatRoots(cwd: string): string[] {
  const key = process.env.FREEBUFF_PROJECT_KEY ?? `${path.basename(cwd)}--${createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12)}`;
  return [path.join(os.homedir(), '.config', 'manicode', 'projects', key, 'chats'), path.join(os.homedir(), '.config', 'manicode', 'projects', path.basename(cwd), 'chats')];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Locate a conversation directory, or null when the id is not in the store. */
export async function findChatDir(cwd: string, conversationId: string): Promise<string | null> {
  const safe = assertSafeId(conversationId);
  for (const chats of chatRoots(cwd)) {
    const dir = path.join(chats, safe);
    try { if ((await fs.stat(path.join(dir, 'log.jsonl'))).isFile()) return dir; } catch { /* next root */ }
  }
  return null;
}

/**
 * Extract the CLI's turn state as a plain string, or undefined when the store
 * does not actually say. An object (for example the whole `mainAgentState`)
 * is never a turn state and must not be written into `turnState`.
 */
export function cliTurnStateString(state: Record<string, unknown>): string | undefined {
  const sessionState = asRecord(state.sessionState);
  const mainAgentState = asRecord(state.mainAgentState) ?? asRecord(sessionState?.mainAgentState);
  const candidates: unknown[] = [
    mainAgentState?.turnState,
    mainAgentState?.status,
    mainAgentState?.state,
    sessionState?.turnState,
    sessionState?.status,
    state.turnState,
    state.status,
    sessionState?.mainAgentState,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return undefined;
}

/** Read and parse a conversation's run-state.json; {} when absent/unreadable. */
export async function readCliRunState(dir: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(dir, 'run-state.json'), 'utf8'));
    if (asRecord(parsed)) return parsed as Record<string, unknown>;
  } catch { /* no run state yet */ }
  return {};
}

function assistantLastMessageSentAt(state: Record<string, unknown>): number | undefined {
  const output = asRecord(state.output);
  if (output?.type !== 'lastMessage' || !Array.isArray(output.value)) return undefined;
  const timestamps = output.value.flatMap((value) => {
    const message = asRecord(value);
    if (message?.role !== 'assistant') return [];
    const sentAt = message.sentAt;
    const parsed = typeof sentAt === 'string' ? Date.parse(sentAt) : Number.NaN;
    const numeric = typeof sentAt === 'number' ? sentAt : typeof sentAt === 'string' && /^\d+(?:\.\d+)?$/.test(sentAt) ? Number(sentAt) : Number.NaN;
    const timestamp = Number.isFinite(parsed) ? parsed : Number.isFinite(numeric) ? numeric < 1_000_000_000_000 ? numeric * 1000 : numeric : Number.NaN;
    return Number.isFinite(timestamp) ? [timestamp] : [];
  });
  return timestamps.length ? Math.max(...timestamps) : undefined;
}

function assistantText(message: Record<string, unknown>): string | undefined {
  const parts = Array.isArray(message.parts) ? message.parts : Array.isArray(message.content) ? message.content : undefined;
  const text = typeof message.text === 'string' ? message.text
    : typeof message.content === 'string' ? message.content
    : parts?.map((part) => {
      const value = asRecord(part);
      return typeof value?.text === 'string' ? value.text : '';
    }).filter(Boolean).join('');
  return typeof text === 'string' && text ? text : undefined;
}

/** Extract the latest assistant text from the CLI's structured run-state output. */
export function cliAssistantMessage(state: Record<string, unknown>): string | undefined {
  const output = asRecord(state.output);
  if (output?.type !== 'lastMessage' || !Array.isArray(output.value)) return undefined;
  for (const value of [...output.value].reverse()) {
    const message = asRecord(value);
    if (message?.role === 'assistant') {
      const text = assistantText(message);
      if (text) return text;
    }
  }
  return undefined;
}

function latestAssistantMessageFromLog(text: string): string | undefined {
  const messages: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    try {
      const message = asRecord(JSON.parse(line));
      if (message?.role === 'assistant') {
        const reply = assistantText(message);
        if (reply) messages.push(reply);
      }
    } catch { /* ignore non-JSON log lines */ }
  }
  return messages.at(-1);
}

/** Read a bounded tail of a conversation log, or only what was written after `baseline`. */
async function readCliLogText(cwd: string, conversationId: string, baseline?: CliTurnMarkers): Promise<string> {
  const dir = await findChatDir(cwd, conversationId);
  if (!dir) return '';
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(path.join(dir, 'log.jsonl'), 'r');
    const stat = await handle.stat();
    const maxBytes = 64 * 1024;
    const rewritten = baseline !== undefined && stat.size <= baseline.logBytes && stat.mtimeMs > baseline.logMtimeMs;
    const start = Math.max(rewritten ? 0 : baseline?.logBytes ?? 0, stat.size - maxBytes);
    if (stat.size <= start) return '';
    // Read one byte early to see whether `start` cuts into a record. The tail of
    // a cut record is not a log line.
    const from = Math.max(0, start - 1);
    const buffer = Buffer.alloc(stat.size - from);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    if (from < start) text = text.includes('\n') ? text.slice(text.indexOf('\n') + 1) : '';
    return rewritten ? text.split('\n').filter((line) => !baseline.logLines?.has(line)).join('\n') : text;
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Read what the CLI store actually knows about one conversation. Never invents
 * a field: summary-grade data comes from chat-meta.json and run-state.json
 * verbatim, and no turn state is claimed unless the store says so.
 */
export async function readCliConversationSnapshot(cwd: string, conversationId: string): Promise<Record<string, unknown>> {
  const dir = await findChatDir(cwd, conversationId);
  if (!dir) return {};
  const meta = JSON.parse(await fs.readFile(path.join(dir, 'chat-meta.json'), 'utf8').catch(() => '{}')) as Record<string, unknown>;
  const state = await readCliRunState(dir);
  const sessionState = asRecord(state.sessionState);
  const turnState = cliTurnStateString(state);
  const messageCount = typeof meta.messageCount === 'number' ? meta.messageCount : undefined;
  return {
    id: assertSafeId(conversationId),
    ...(typeof meta.firstPrompt === 'string' ? { title: meta.firstPrompt.slice(0, 200), firstPrompt: meta.firstPrompt.slice(0, 2000) } : {}),
    ...(messageCount !== undefined ? { messageCount } : {}),
    ...(turnState ? { turnState } : {}),
    ...(sessionState ? { sessionState } : Object.keys(state).length ? { runState: state } : {}),
  };
}

/** Read the stored message log for one conversation — only what exists. */
export async function readCliConversationMessages(cwd: string, conversationId: string): Promise<unknown[]> {
  const dir = await findChatDir(cwd, conversationId);
  if (!dir) return [];
  const lines = (await fs.readFile(path.join(dir, 'log.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const messages: unknown[] = [];
  for (const line of lines) {
    let record: unknown;
    try { record = JSON.parse(line); } catch { continue; }
    const parsed = asRecord(record);
    if (!parsed) continue;
    const parts = Array.isArray(parsed.parts) ? parsed.parts : undefined;
    const text = typeof parsed.text === 'string' ? parsed.text
      : typeof parsed.content === 'string' ? parsed.content
      : Array.isArray(parsed.content) ? (parsed.content as unknown[]).map((part) => typeof (asRecord(part)?.text) === 'string' ? asRecord(part)!.text : '').filter(Boolean).join('')
      : undefined;
    const hasParts = parts?.some((part) => typeof (asRecord(part)?.text) === 'string');
    if (typeof parsed.role !== 'string' && text === undefined && !hasParts) continue;
    messages.push({
      ...(typeof parsed.role === 'string' ? { role: parsed.role } : {}),
      ...(hasParts ? { parts } : text !== undefined ? { parts: [{ type: 'text' as const, text: text.slice(0, 20_000) }] } : {}),
      ...(typeof parsed.timestamp === 'string' ? { timestamp: parsed.timestamp } : typeof parsed.createdAt === 'string' ? { timestamp: parsed.createdAt } : {}),
    });
  }
  return messages.slice(-500);
}

/** Pre-turn markers for one CLI conversation, so completion requires post-submit proof. */
export interface CliTurnMarkers {
  capturedAtMs: number;
  assistantSentAtMs?: number;
  runStateMtimeMs: number;
  logBytes: number;
  logMtimeMs: number;
  /** Lines at the end of the log, to tell old records from new ones if the CLI rewrites it. */
  logLines?: Set<string>;
}

const NO_MARKERS: CliTurnMarkers = { capturedAtMs: 0, runStateMtimeMs: 0, logBytes: 0, logMtimeMs: 0 };

/** Snapshot the conversation store BEFORE submitting, so only later transitions count. */
export async function readCliTurnMarkers(cwd: string, conversationId: string): Promise<CliTurnMarkers> {
  const dir = await findChatDir(cwd, conversationId);
  if (!dir) return { ...NO_MARKERS };
  const [state, runState, log] = await Promise.all([
    readCliRunState(dir),
    fs.stat(path.join(dir, 'run-state.json')).catch(() => null),
    fs.stat(path.join(dir, 'log.jsonl')).catch(() => null),
  ]);
  const capturedAtMs = Date.now();
  return {
    capturedAtMs,
    ...(assistantLastMessageSentAt(state) !== undefined ? { assistantSentAtMs: assistantLastMessageSentAt(state) } : {}),
    runStateMtimeMs: runState?.mtimeMs ?? 0,
    logBytes: log?.size ?? 0,
    logMtimeMs: log?.mtimeMs ?? 0,
    logLines: new Set((await readCliLogText(cwd, conversationId)).split('\n')),
  };
}

export interface CliTurnEnd {
  state: 'completed' | 'failed' | 'waiting_for_user' | 'rate_limited' | 'cancelled';
  /** True only when a post-submit terminal transition was actually observed. */
  proven: boolean;
  error?: string;
  assistantMessage?: string;
  /** The CLI never started the submitted prompt. */
  unstarted?: boolean;
}

const CLI_ACTIVE_STATES = new Set(['running', 'active', 'busy', 'working', 'thinking']);
const CLI_FAILED_STATES = new Set(['error', 'failed']);
const CLI_WAITING_STATES = new Set(['waiting_for_user', 'waiting', 'waiting_for_input', 'input_required']);
const CLI_CANCELLED_STATES = new Set(['cancelled', 'canceled']);
const CLI_DONE_STATES = new Set(['idle', 'completed', 'done', 'closed']);

/**
 * Real Freebuff turns can run for more than an hour, so this deadline is only a
 * last resort. Cancellation comes from the caller's AbortSignal. Override it
 * with FREEBUFF_MCP_CLI_TURN_TIMEOUT_MS.
 */
export const DEFAULT_CLI_TURN_TIMEOUT_MS = 24 * 60 * 60_000;

export function cliTurnTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.FREEBUFF_MCP_CLI_TURN_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CLI_TURN_TIMEOUT_MS;
}

/**
 * How long the CLI may take to start a submitted prompt. It logs the start
 * within seconds, but writes nothing when it holds the prompt behind a dialog.
 * Override it with FREEBUFF_MCP_CLI_ACK_TIMEOUT_MS.
 */
export const DEFAULT_CLI_ACK_TIMEOUT_MS = 45_000;

export function cliAckTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.FREEBUFF_MCP_CLI_ACK_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CLI_ACK_TIMEOUT_MS;
}

const UNCONFIRMED_TURN: CliTurnEnd = {
  state: 'waiting_for_user',
  proven: false,
  error: 'The CLI turn outcome is unconfirmed: no terminal store transition was observed before the timeout. Poll get_thread/get_turn for the final state instead of assuming completion.',
};

function cliExited(exitCode?: number): CliTurnEnd {
  return {
    state: 'failed',
    proven: true,
    error: `FREEBUFF_CLI_EXITED: The Freebuff CLI process ended before the turn finished (exit code ${exitCode ?? 'unknown'}). The work is unfinished; any files already changed remain in place.`,
  };
}

const START_RUN_FAILURE: CliTurnEnd = {
  state: 'failed',
  proven: true,
  error: 'Freebuff CLI failed to start the agent run (startAgentRun request failed). Check network connectivity or retry.',
  unstarted: true,
};

/** How the CLI screen reports that a run could not start. */
export const CLI_START_FAILURE = /Failed to start agent run/i;

const CLI_TURN_STARTED_PATTERN = /^(?:\[[\w-]+\]\s*)?(?:Processing next message from queue|Sending message with sdk run config|Start agent\b|Main prompt finished)/i;
const CLI_TURN_FINISHED_PATTERN = /^Main prompt finished\b/i;

interface CliLogRecord { message: string; level?: string; data?: Record<string, unknown> }

/**
 * Parse the CLI's own log messages. Tool data, transcripts, and half-written
 * records are left out: they hold agent-controlled text that can quote any
 * marker this module looks for.
 */
function parseCliLogRecords(text: string): CliLogRecord[] {
  const records: CliLogRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const record = asRecord(JSON.parse(line));
      const message = record?.msg ?? record?.message;
      if (!record || record.role !== undefined || typeof message !== 'string') continue;
      records.push({ message, ...(typeof record.level === 'string' ? { level: record.level } : {}), ...(asRecord(record.data) ? { data: asRecord(record.data)! } : {}) });
    } catch {
      if (!line.trimStart().startsWith('{')) records.push({ message: line });
    }
  }
  return records;
}

/** Explain a run the CLI finished with an error, using its own log records. */
function cliRunFailure(records: CliLogRecord[]): CliTurnEnd {
  if (records.some((record) => /^Agent run cancelled by user\b/i.test(record.message))) return { state: 'cancelled', proven: true };
  const error = asRecord(records.filter((record) => /^Agent execution failed\b/i.test(record.message)).at(-1)?.data?.error);
  let detail = typeof error?.message === 'string' ? error.message : undefined;
  let code: unknown;
  try {
    const body = asRecord(typeof error?.responseBody === 'string' ? JSON.parse(error.responseBody) : error?.responseBody);
    if (typeof body?.message === 'string') detail = body.message;
    code = body?.error;
  } catch { /* keep the transport message */ }
  detail = redactString(detail ?? 'The Freebuff CLI ended the run with an error.').slice(0, 600);
  const sessionEnded = code === 'waiting_room_required' || code === 'session_superseded' || code === 'session_expired'
    || records.some((record) => /^Free session ended\b/i.test(record.message));
  return {
    state: 'failed',
    proven: true,
    error: sessionEnded
      ? `FREEBUFF_SESSION_ENDED: ${detail} The work is unfinished; any files already changed remain in place.`
      : `FREEBUFF_RUN_FAILED: ${detail}`,
  };
}

async function sleepInterruptible(ms: number, signal?: AbortSignal): Promise<void> {
  // No unref(): this timer IS the wait (completion/cancellation proof). An
  // unref'd timeout may never fire when nothing else keeps the event loop
  // alive, which would end the wait early on quiet machines.
  await new Promise<void>((resolve) => {
    let settled = false;
    const wake = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', wake);
        resolve();
      }
    };
    const timer = setTimeout(wake, ms);
    if (signal?.aborted) wake();
    else signal?.addEventListener('abort', wake, { once: true });
  });
}

/**
 * Poll the CLI chat store for turn completion proof so sendMessage never
 * claims completed without a post-submit terminal transition.
 *
 * Completion requires a terminal state, a new assistant lastMessage, or a
 * post-submit Main prompt finished log marker.
 * - Timeout returns unproven `waiting_for_user`, never `completed`.
 * - Abort returns `cancelled`, never `completed`.
 * - A run that ends in an error, or a CLI process that exits without a stored
 *   result, returns `failed`.
 * - A prompt the CLI refuses, or does not start within `ackTimeoutMs`, returns
 *   an `unstarted` failure.
 */
export async function waitForCliTurnEnd(
  cwd: string,
  conversationId: string,
  baseline: CliTurnMarkers,
  signal?: AbortSignal,
  timeoutMs = cliTurnTimeoutMs(),
  getPtyOutput?: () => string,
  getExit?: () => { exitCode?: number } | undefined,
  ackTimeoutMs = cliAckTimeoutMs(),
): Promise<CliTurnEnd> {
  const deadline = Date.now() + Math.max(1_000, timeoutMs);
  const ackDeadline = Date.now() + ackTimeoutMs;
  let started = false;
  let sawActive = false;
  for (;;) {
    if (signal?.aborted) return { state: 'cancelled', proven: true };
    // Observe the exit before reading the store, so a turn that finished just
    // before the process ended is still reported from its stored result.
    const exit = getExit?.();
    const dir = await findChatDir(cwd, conversationId);
    const state = dir ? await readCliRunState(dir) : {};
    const turnState = cliTurnStateString(state)?.toLowerCase();
    const logText = await readCliLogText(cwd, conversationId, baseline);
    const records = parseCliLogRecords(logText);
    started ||= records.some((record) => CLI_TURN_STARTED_PATTERN.test(record.message));
    // DEBUG records quote prompts and file paths, so they never prove a refusal.
    const notices = records.filter((record) => record.level !== 'DEBUG').map((record) => record.message).join('\n');
    if (/startAgentRun request failed/i.test(notices)) return { ...START_RUN_FAILURE };
    const finished = records.filter((record) => CLI_TURN_FINISHED_PATTERN.test(record.message)).at(-1);
    if (finished?.data?.outputType === 'error') return cliRunFailure(records);
    const [runStateStat, logStat] = await Promise.all([
      dir ? fs.stat(path.join(dir, 'run-state.json')).catch(() => null) : null,
      dir ? fs.stat(path.join(dir, 'log.jsonl')).catch(() => null) : null,
    ]);
    // Post-submit movement: anything the turn itself wrote after our markers.
    const progressed =
      (logStat?.size ?? 0) > baseline.logBytes ||
      (logStat?.mtimeMs ?? 0) > baseline.logMtimeMs ||
      (runStateStat?.mtimeMs ?? 0) > baseline.runStateMtimeMs;
    const currentAssistantSentAt = assistantLastMessageSentAt(state);
    const freshAssistantMessage = currentAssistantSentAt !== undefined && (
      baseline.assistantSentAtMs !== undefined
        ? currentAssistantSentAt > baseline.assistantSentAtMs
        : currentAssistantSentAt >= baseline.capturedAtMs
    );
    if (freshAssistantMessage || (finished && progressed)) {
      const assistantMessage = freshAssistantMessage
        ? cliAssistantMessage(state)
        : latestAssistantMessageFromLog(logText) ?? cliAssistantMessage(state);
      return { state: 'completed', proven: true, ...(assistantMessage ? { assistantMessage } : {}) };
    }
    if (!started) {
      // Once the turn has started, the screen shows the agent's own output,
      // which can contain the same words. A real refusal then ends the run.
      const screen = getPtyOutput?.() ?? '';
      const block = detectCliPromptBlock(screen);
      if (block) return { ...block, proven: true, unstarted: true };
      const rateLimit = detectCliRateLimit(screen) ?? detectCliRateLimit(notices);
      if (rateLimit) return { state: 'rate_limited', proven: true, error: rateLimit, unstarted: true };
      if (CLI_START_FAILURE.test(screen)) return { ...START_RUN_FAILURE };
    }
    if (turnState && CLI_ACTIVE_STATES.has(turnState)) sawActive = true;
    if (turnState && CLI_FAILED_STATES.has(turnState) && (progressed || sawActive)) {
      return { state: 'failed', proven: true, error: 'The Freebuff CLI reported a failure outcome.' };
    }
    // A natively cancelled turn is cancelled — never folded into completed.
    if (turnState && CLI_CANCELLED_STATES.has(turnState) && (progressed || sawActive)) {
      return { state: 'cancelled', proven: true };
    }
    if (turnState && CLI_DONE_STATES.has(turnState) && (progressed || sawActive)) {
      return { state: 'completed', proven: true };
    }
    if (exit) return cliExited(exit.exitCode);
    // The CLI exited during this poll, so read the store once more.
    if (getExit?.()) continue;
    if (turnState && CLI_WAITING_STATES.has(turnState) && (progressed || sawActive)) {
      return { state: 'waiting_for_user', proven: true };
    }
    if (!started && !sawActive && Date.now() >= ackDeadline) {
      // The CLI logs this at startup and while a session drains, so it only
      // explains a prompt that did not start. It never ends a running turn.
      return {
        state: 'failed',
        proven: false,
        unstarted: true,
        error: CLI_SESSION_OVER.test(notices)
          ? 'FREEBUFF_SESSION_OVER: The Freebuff CLI session has ended and is holding queued messages until it rejoins. Restart or rejoin Freebuff before sending another message.'
          : `FREEBUFF_PROMPT_NOT_STARTED: The Freebuff CLI did not start the prompt within ${Math.round(ackTimeoutMs / 1_000)} seconds. Open Freebuff to check for a message, then retry.`,
      };
    }
    if (Date.now() >= deadline) return { ...UNCONFIRMED_TURN };
    await sleepInterruptible(1_000, signal);
  }
}

export class CliPtyManager {
  private sessions = new Map<string, { term: pty.IPty; cwd: string; startedAt: number; conversationId?: string; output: string; screen: CliTerminalScreen; exited: boolean; exitCode?: number; exitPromise: Promise<void>; resolveExit: () => void }>();
  constructor(private readonly inputPlatform = process.platform) {}
  async start(id: string, cwd: string, continueId?: string): Promise<CliSessionSnapshot> {
    const safeId = assertSafeId(id);
    let existing = this.sessions.get(safeId);
    if (existing?.exited) {
      this.sessions.delete(safeId);
      existing = undefined;
    }
    if (this.sessions.size >= 16 && !existing) throw new Error('FREEBUFF_CLI_SESSION_LIMIT');
    if (existing) {
      if (!cliTerminalIsReady(existing.screen.text())) {
        this.kill(safeId);
        throw new Error('FREEBUFF_CLI_NOT_READY: the CLI is no longer interactive. Check CLI connectivity, then retry.');
      }
      return { id: safeId, pid: existing.term.pid, output: existing.output, screenText: existing.screen.text(), exited: existing.exited, exitCode: existing.exitCode };
    }
    const file = await findFreebuffCli();
    if (!file) throw new Error('FREEBUFF_CLI_NOT_INSTALLED');
    const args = ['--cwd', cwd];
    if (continueId) args.push('--continue', assertSafeId(continueId));
    const startedAt = Date.now();
    let term: pty.IPty;
    try { term = pty.spawn(file, args, { name: 'xterm-256color', cols: 160, rows: 48, cwd, ...(process.platform === 'win32' ? { useConpty: true } : {}), env: { ...process.env, TERM: 'xterm-256color' } }); } catch (error) { throw describePtyLaunchError(error, file, cwd); }
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => { resolveExit = resolve; });
    const state = { term, cwd, startedAt, conversationId: continueId, output: '', screen: new CliTerminalScreen(), exited: false, exitCode: undefined as number | undefined, exitPromise, resolveExit };
    this.sessions.set(safeId, state);
    term.onData((data) => { state.output = (state.output + data).slice(-2_000_000); state.screen.write(data); });
    term.onExit(({ exitCode }) => {
      state.exited = true;
      state.exitCode = exitCode;
      state.resolveExit();
      const timer = setTimeout(() => { if (this.sessions.get(safeId) === state) this.sessions.delete(safeId); }, 300_000); timer.unref?.();
    });
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline && !state.exited && !cliTerminalIsReady(state.screen.text()) && !/Not authenticated|Press ENTER to login/i.test(state.output)) await new Promise<void>((resolve) => setTimeout(resolve, 250));
    if (/Freebuff is already running/i.test(state.output) && process.env.FREEBUFF_CLI_TAKEOVER === '1') {
      term.write('\r');
      const takeoverDeadline = Date.now() + 8_000;
      while (Date.now() < takeoverDeadline && !state.exited && !cliTerminalIsReady(state.screen.text())) await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
    if (/Freebuff is already running/i.test(state.output) && !cliTerminalIsReady(state.screen.text())) { this.kill(safeId); throw new Error('FREEBUFF_CLI_ALREADY_RUNNING'); }
    if (/Not authenticated|Press ENTER to login/i.test(state.output)) { this.kill(safeId); throw new Error('FREEBUFF_CLI_NOT_AUTHENTICATED'); }
    if (state.exited) { this.sessions.delete(safeId); throw new Error('FREEBUFF_CLI_SESSION_EXITED'); }
    if (!cliTerminalIsReady(state.screen.text())) {
      this.kill(safeId);
      throw new Error('FREEBUFF_CLI_NOT_READY: the CLI did not leave its Connecting screen and become interactive within 12 seconds. Check CLI connectivity, then retry.');
    }
    // The CLI can draw its prompt before it creates the chat log. A prompt sent
    // without knowing the chat cannot be tracked, so allow for a slow start.
    const identityDeadline = Date.now() + 5_000;
    while (!state.conversationId && !state.exited) {
      state.conversationId = (await findCliConversationIdByPid(cwd, term.pid, startedAt - 1000)) ?? undefined;
      if (state.conversationId || Date.now() >= identityDeadline) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
    return { id: safeId, conversationId: state.conversationId, pid: term.pid, output: state.output, screenText: state.screen.text(), exited: state.exited, exitCode: state.exitCode };
  }

  async send(id: string, text: string, cwd = process.cwd(), continueId?: string, onBeforeSubmit?: (markers: CliTurnMarkers) => void): Promise<CliSessionSnapshot> {
    if (!text || text.length > 100_000) throw new Error('Message must be 1 to 100000 characters');
    const session = await this.start(id, cwd, continueId);
    const state = this.sessions.get(assertSafeId(id));
    if (!state || state.exited) throw new Error('FREEBUFF_CLI_SESSION_EXITED');
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    const clean = normalizeCliPrompt(text, this.inputPlatform);
    state.term.write('\x15');
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    state.conversationId ??= (await findCliConversationIdByPid(cwd, state.term.pid, state.startedAt - 1000)) ?? undefined;
    if (!state.conversationId) throw new Error('FREEBUFF_CLI_CHAT_NOT_IDENTIFIED: The bridge could not verify this CLI process’s conversation. No prompt was submitted. Check the CLI log and retry.');
    const baseline = state.conversationId
      ? await readCliTurnMarkers(cwd, state.conversationId).catch(() => ({ capturedAtMs: Date.now(), runStateMtimeMs: 0, logBytes: 0, logMtimeMs: 0 }))
      : { capturedAtMs: Date.now(), runStateMtimeMs: 0, logBytes: 0, logMtimeMs: 0 };
    onBeforeSubmit?.(baseline);
    // Capture completion markers before writing any prompt text. Some PTY
    // implementations can turn embedded line breaks into submit key events.
    state.term.write(`\x1b[200~${clean}\x1b[201~`);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    state.term.write('\r');
    return { id: session.id, conversationId: state.conversationId, pid: state.term.pid, output: state.output, screenText: state.screen.text(), exited: state.exited, exitCode: state.exitCode };
  }
  async sendToLatest(id: string, text: string, cwd = process.cwd()): Promise<CliSessionSnapshot> { return this.send(id, text, cwd, (await findLatestCliConversationId(cwd)) ?? undefined); }
  async resumeLatest(id: string, cwd = process.cwd()): Promise<CliSessionSnapshot> { return this.send(id, '/resume', cwd, (await findLatestCliConversationId(cwd)) ?? undefined); }
  stop(id: string): CliSessionSnapshot {
    const state = this.sessions.get(assertSafeId(id));
    if (!state) throw new Error('FREEBUFF_CLI_SESSION_NOT_FOUND');
    state.term.write('\x1b');
    state.term.write('\x03');
    return { id: assertSafeId(id), conversationId: state.conversationId, pid: state.term.pid, output: state.output, screenText: state.screen.text(), exited: state.exited, exitCode: state.exitCode };
  }

  /** Hard-terminate the CLI process tree and forget the session; the next prompt starts a new one. */
  kill(id: string): void {
    const safeId = assertSafeId(id);
    const state = this.sessions.get(safeId);
    if (!state) return;
    this.sessions.delete(safeId);
    if (state.exited) return;
    try { state.term.kill(); } catch { /* already gone */ }
    if (process.platform !== 'win32') {
      try { process.kill(-state.term.pid, 'SIGKILL'); } catch { /* process group already gone */ }
    }
  }

  listConversations(cwd: string): Promise<Array<{ id: string; firstPrompt?: string; messageCount?: number }>> {
    return (async () => {
      const key = process.env.FREEBUFF_PROJECT_KEY ?? `${path.basename(cwd)}--${createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12)}`;
      const roots = [path.join(os.homedir(), '.config', 'manicode', 'projects', key, 'chats'), path.join(os.homedir(), '.config', 'manicode', 'projects', path.basename(cwd), 'chats')];
      const out: Array<{ id: string; firstPrompt?: string; messageCount?: number }> = [];
      for (const chats of roots) {
        try {
          for (const entry of await fs.readdir(chats, { withFileTypes: true })) {
            if (!entry.isDirectory() || !/^[A-Za-z0-9._:-]{1,200}$/.test(entry.name)) continue;
            const dir = path.join(chats, entry.name);
            const meta = JSON.parse(await fs.readFile(path.join(dir, 'chat-meta.json'), 'utf8').catch(() => '{}')) as { firstPrompt?: unknown; messageCount?: unknown };
            out.push({ id: entry.name, ...(typeof meta.firstPrompt === 'string' ? { firstPrompt: meta.firstPrompt } : {}), ...(typeof meta.messageCount === 'number' ? { messageCount: meta.messageCount } : {}) });
          }
        } catch { /* try the next root */ }
      }
      return out;
    })();
  }
  snapshot(id: string): CliSessionSnapshot { const state = this.sessions.get(assertSafeId(id)); if (!state) throw new Error('FREEBUFF_CLI_SESSION_NOT_FOUND'); return { id: assertSafeId(id), conversationId: state.conversationId, pid: state.term.pid, output: state.output, screenText: state.screen.text(), exited: state.exited, exitCode: state.exitCode }; }
  /**
   * Leaves `freebuff-live-<pid>.json` in place: a terminated CLI's paid hour stays
   * open, and the next CLI resumes it through that file.
   */
  async dispose(): Promise<void> {
    const sessions = [...this.sessions.values()];
    await Promise.all(sessions.map(async (state) => {
      if (!state.exited) {
        try { state.term.kill(process.platform === 'win32' ? undefined : 'SIGTERM'); }
        catch { try { state.term.kill(); } catch { /* process already exited */ } }
        await waitForPtyExit(state.exitPromise, 1_500);
      }
      if (!state.exited) {
        try { state.term.kill(); } catch { /* process already exited */ }
        if (process.platform !== 'win32') {
          try { process.kill(-state.term.pid, 'SIGKILL'); } catch { /* process group already exited */ }
        }
        await waitForPtyExit(state.exitPromise, 1_000);
      }
    }));
    this.sessions.clear();
  }
}

async function waitForPtyExit(exitPromise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([exitPromise, new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
  if (timer) clearTimeout(timer);
}
