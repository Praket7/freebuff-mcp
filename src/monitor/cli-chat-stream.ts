import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { BackendEventInput, BridgePhase } from '../bridge/types.js';
import { findChatDir } from '../pty.js';
import { redactString } from '../security.js';

const TEST_COMMAND = /\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b|\bpytest\b|\bgo\s+test\b|\bcargo\s+test\b|\bnode\s+--test\b/i;
const WRITE_TOOLS = /^(write_file|str_replace|edit_file|create_file|delete_file|apply_patch|patch_file)$/i;
const READ_TOOLS = /^(read_files?|list_directory|glob|code_search|grep|find_files|search)$/i;
const MAX_OUTPUT_PREVIEW = 1_500;
const MAX_TEXT_CHUNK = 8_000;
const MAX_EMITTED_TEXT_HASHES = 512;

/**
 * Adaptive poll delay: stream large chat files less often instead of stopping.
 * Monitoring always continues, regardless of file size.
 */
export function adaptivePollDelayMs(fileSizeBytes: number, baseMs = 350): number {
  if (fileSizeBytes <= 512 * 1024) return baseMs;
  if (fileSizeBytes <= 2 * 1024 * 1024) return Math.max(baseMs, 1000);
  return Math.max(baseMs, 2000);
}

interface ChatToolBlock {
  type: 'tool';
  toolCallId?: string;
  toolName?: string;
  input?: Record<string, unknown>;
  output?: unknown;
}

interface ChatTextBlock {
  type: 'text';
  content?: string;
  textType?: string;
}

interface ChatMessage {
  id?: string;
  variant?: string;
  role?: string;
  content?: string;
  blocks?: Array<ChatToolBlock | ChatTextBlock | Record<string, unknown>>;
  isComplete?: boolean;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function extractFiles(input: Record<string, unknown> | undefined): string[] {
  if (!input) return [];
  const out: string[] = [];
  if (typeof input.path === 'string' && input.path.trim()) out.push(input.path.trim());
  if (typeof input.file === 'string' && input.file.trim()) out.push(input.file.trim());
  if (Array.isArray(input.paths)) {
    for (const item of input.paths) {
      if (typeof item === 'string' && item.trim()) out.push(item.trim());
    }
  }
  return [...new Set(out)];
}

function formatToolOutput(output: unknown): string {
  if (typeof output === 'string') return redactString(output).trim().slice(0, MAX_OUTPUT_PREVIEW);
  if (output === null || output === undefined) return '';
  try {
    return redactString(JSON.stringify(output)).slice(0, MAX_OUTPUT_PREVIEW);
  } catch {
    return redactString(String(output)).slice(0, MAX_OUTPUT_PREVIEW);
  }
}

function phaseForTool(toolName: string, command?: string): BridgePhase {
  if (command) return TEST_COMMAND.test(command) ? 'running_tests' : 'running_command';
  if (WRITE_TOOLS.test(toolName)) return 'editing_files';
  if (READ_TOOLS.test(toolName)) return 'reading_files';
  return 'planning';
}

/**
 * Incrementally streams live Freebuff CLI chat messages (user prompts,
 * assistant text, tool calls, commands, file changes, test runs, and outputs)
 * from `chat-messages.json` into the bridge's `EventStore` while a turn runs.
 *
 * Reasoning blocks (`textType === 'reasoning'`) stream incrementally as
 * `phase` events carrying `metadata: { role: 'thinking', thinking }` so the
 * monitor can render them as live thinking without touching visible assistant
 * text tracking. Every emitted string passes through `redactString()`.
 */
export class CliChatStreamer {
  private readonly emittedUserIds = new Set<string>();
  private readonly textOffsets = new Map<string, number>();
  private readonly startedTools = new Set<string>();
  private readonly finishedTools = new Set<string>();
  private readonly emittedTextHashes = new Map<string, string>();
  private promptEmitted = false;
  private count = 0;

  private lastMtimeMs = -1;
  private lastSize = -1;
  private timer?: NodeJS.Timeout;
  private inFlightPoll?: Promise<void>;
  private polling = false;
  private stopped = false;
  private cwd?: string;
  private conversationId?: string;

  constructor(
    private readonly threadId: string | undefined,
    private readonly onEvent?: (event: BackendEventInput) => void | Promise<void>,
    private readonly pollIntervalMs = 350,
  ) {}

  get emittedCount(): number {
    return this.count;
  }

  private hashText(text: string): string {
    return createHash('sha256').update(text).digest('hex');
  }

  /** Remember the latest hash for a block key, evicting the oldest entry past the cap. */
  private rememberAssistantText(blockKey: string, text: string): void {
    const hash = this.hashText(text.trim());
    this.emittedTextHashes.set(blockKey, hash);
    while (this.emittedTextHashes.size > MAX_EMITTED_TEXT_HASHES) {
      const oldest = this.emittedTextHashes.keys().next();
      if (oldest.done) break;
      this.emittedTextHashes.delete(oldest.value);
    }
  }

  hasEmittedAssistantText(text: string): boolean {
    const normalized = text.trim();
    if (!normalized) return true;
    const hash = this.hashText(normalized);
    for (const value of this.emittedTextHashes.values()) {
      if (value === hash) return true;
    }
    return false;
  }

  private emit(event: BackendEventInput): void {
    if (!this.onEvent) return;
    this.count += 1;
    void this.onEvent({ ...(this.threadId ? { threadId: this.threadId } : {}), ...event });
  }

  /** Emit the submitted user prompt immediately when a turn starts. */
  emitPrompt(text: string): void {
    const clean = redactString(text).trim();
    if (!clean) return;
    this.promptEmitted = true;
    this.emit({
      type: 'turn_started',
      message: clean.slice(0, MAX_TEXT_CHUNK),
      metadata: { role: 'user' },
    });
  }

  /** Seed already-existing messages before a turn starts so prior history is not replayed. */
  seedExisting(messages: unknown[]): void {
    if (!Array.isArray(messages)) return;
    for (let mIndex = 0; mIndex < messages.length; mIndex += 1) {
      const msg = messages[mIndex] as ChatMessage | null | undefined;
      if (!msg || typeof msg !== 'object') continue;
      const msgKey = msg.id ?? `idx-${mIndex}`;
      if (msg.variant === 'user' || msg.role === 'user') {
        this.emittedUserIds.add(msgKey);
        continue;
      }
      if (typeof msg.content === 'string' && msg.content.length > 0) {
        this.textOffsets.set(`${msgKey}:content`, msg.content.length);
      }
      if (Array.isArray(msg.blocks)) {
        for (let bIndex = 0; bIndex < msg.blocks.length; bIndex += 1) {
          const block = msg.blocks[bIndex] as Record<string, unknown> | undefined;
          if (!block || typeof block !== 'object') continue;
          const bKey = `${msgKey}:b${bIndex}`;
          if (block.type === 'text' && typeof block.content === 'string') {
            this.textOffsets.set(bKey, block.content.length);
          } else if (block.type === 'tool') {
            const toolKey = asString(block.toolCallId) ?? bKey;
            this.startedTools.add(toolKey);
            if (block.output !== undefined) this.finishedTools.add(toolKey);
          }
        }
      }
    }
  }

  /** Diff a parsed `chat-messages.json` array and emit any new chat activity. */
  ingest(messages: unknown[]): void {
    if (!Array.isArray(messages) || !this.onEvent) return;
    for (let mIndex = 0; mIndex < messages.length; mIndex += 1) {
      const msg = messages[mIndex] as ChatMessage | null | undefined;
      if (!msg || typeof msg !== 'object') continue;
      const msgKey = msg.id ?? `idx-${mIndex}`;

      if (msg.variant === 'user' || msg.role === 'user') {
        if (!this.emittedUserIds.has(msgKey)) {
          this.emittedUserIds.add(msgKey);
          const content = asString(msg.content);
          if (content && !this.promptEmitted) {
            this.emitPrompt(content);
          }
        }
        continue;
      }

      if (msg.variant !== 'ai' && msg.role !== 'assistant') continue;

      // Top-level assistant content (when present outside blocks).
      if (typeof msg.content === 'string' && msg.content.length > 0) {
        const key = `${msgKey}:content`;
        const prev = this.textOffsets.get(key) ?? 0;
        if (msg.content.length > prev) {
          const delta = redactString(msg.content.slice(prev));
          this.textOffsets.set(key, msg.content.length);
          if (delta.trim()) {
            this.rememberAssistantText(key, msg.content);
            this.emit({
              type: prev === 0 && msg.isComplete ? 'assistant_message' : 'assistant_delta',
              message: delta.slice(0, MAX_TEXT_CHUNK),
            });
          }
        }
      }

      if (!Array.isArray(msg.blocks)) continue;
      for (let bIndex = 0; bIndex < msg.blocks.length; bIndex += 1) {
        const block = msg.blocks[bIndex] as Record<string, unknown> | undefined;
        if (!block || typeof block !== 'object') continue;
        const bKey = `${msgKey}:b${bIndex}`;

        if (block.type === 'text') {
          if (block.textType === 'reasoning') {
            const content = typeof block.content === 'string' ? block.content : '';
            const prev = this.textOffsets.get(bKey) ?? 0;
            if (content.length > prev) {
              const delta = redactString(content.slice(prev));
              this.textOffsets.set(bKey, content.length);
              if (delta.trim()) {
                // Do not call rememberAssistantText: hasEmittedAssistantText()
                // must track only visible assistant replies.
                this.emit({
                  type: 'phase',
                  phase: 'planning',
                  metadata: { role: 'thinking', thinking: delta.slice(0, MAX_TEXT_CHUNK), blockKey: bKey },
                });
              }
            }
            continue;
          }
          const content = typeof block.content === 'string' ? block.content : '';
          const prev = this.textOffsets.get(bKey) ?? 0;
          if (content.length > prev) {
            const delta = redactString(content.slice(prev));
            this.textOffsets.set(bKey, content.length);
            if (delta.trim()) {
              this.rememberAssistantText(bKey, content);
              this.emit({
                type: prev === 0 && msg.isComplete ? 'assistant_message' : 'assistant_delta',
                message: delta.slice(0, MAX_TEXT_CHUNK),
              });
            }
          }
          continue;
        }

        if (block.type === 'tool') {
          const toolKey = asString(block.toolCallId) ?? bKey;
          const toolName = asString(block.toolName) ?? 'tool';
          const input = block.input && typeof block.input === 'object' && !Array.isArray(block.input)
            ? block.input as Record<string, unknown>
            : undefined;
          const command = asString(input?.command) ? redactString(String(input!.command)) : undefined;
          const files = extractFiles(input);
          const phase = phaseForTool(toolName, command);

          if (!this.startedTools.has(toolKey)) {
            this.startedTools.add(toolKey);
            if (command) {
              this.emit({
                type: 'command_started',
                tool: toolName,
                command,
                phase,
              });
            } else {
              this.emit({
                type: 'tool_started',
                tool: toolName,
                phase,
                ...(files.length ? { files } : {}),
              });
            }
          }

          if (block.output !== undefined && !this.finishedTools.has(toolKey)) {
            this.finishedTools.add(toolKey);
            if (WRITE_TOOLS.test(toolName) && files.length) {
              this.emit({
                type: 'file_changed',
                tool: toolName,
                phase: 'editing_files',
                files,
              });
            }
            const outputText = formatToolOutput(block.output);
            if (command) {
              this.emit({
                type: 'command_finished',
                tool: toolName,
                command,
                phase,
                ...(outputText ? { message: outputText } : {}),
              });
            } else {
              this.emit({
                type: 'tool_finished',
                tool: toolName,
                phase,
                ...(files.length ? { files } : {}),
                ...(outputText ? { message: outputText } : {}),
              });
            }
          }
        }
      }
    }
  }

  /** Start polling the conversation's `chat-messages.json` until stopped. */
  async start(cwd: string, conversationId: string, signal?: AbortSignal): Promise<void> {
    this.cwd = cwd;
    this.conversationId = conversationId;
    // Seed any pre-existing messages so only new turn activity is streamed.
    await this.readAndApply(true);
    if (this.stopped || signal?.aborted) return;
    this.scheduleNext(signal);
    signal?.addEventListener('abort', () => this.clearTimer(), { once: true });
  }

  private scheduleNext(signal?: AbortSignal): void {
    if (this.stopped || signal?.aborted) {
      this.clearTimer();
      return;
    }
    const delay = adaptivePollDelayMs(Math.max(0, this.lastSize), this.pollIntervalMs);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.stopped || signal?.aborted) return;
      const poll = this.readAndApply(false).catch(() => undefined);
      this.inFlightPoll = poll;
      void poll.finally(() => {
        if (this.inFlightPoll === poll) this.inFlightPoll = undefined;
        this.scheduleNext(signal);
      });
    }, delay);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private async readAndApply(seedOnly: boolean): Promise<void> {
    if (this.polling || !this.cwd || !this.conversationId) return;
    this.polling = true;
    try {
      const dir = await findChatDir(this.cwd, this.conversationId).catch(() => null);
      if (!dir) return;
      const msgFile = path.join(dir, 'chat-messages.json');
      const stat = await fs.stat(msgFile).catch(() => null);
      if (!stat) return;
      if (!seedOnly && stat.mtimeMs === this.lastMtimeMs && stat.size === this.lastSize) return;
      const raw = await fs.readFile(msgFile, 'utf8').catch(() => '');
      if (!raw) return;
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { return; }
      this.lastMtimeMs = stat.mtimeMs;
      this.lastSize = stat.size;
      if (!Array.isArray(parsed)) return;
      if (seedOnly) this.seedExisting(parsed);
      else this.ingest(parsed);
    } finally {
      this.polling = false;
    }
  }

  /** Stop polling and perform one final read so trailing assistant replies are never missed. */
  async stopAndFlush(): Promise<void> {
    this.stopped = true;
    this.clearTimer();
    if (this.inFlightPoll) {
      await this.inFlightPoll;
      this.inFlightPoll = undefined;
    }
    this.lastMtimeMs = -1;
    this.lastSize = -1;
    await this.readAndApply(false);
  }
}
