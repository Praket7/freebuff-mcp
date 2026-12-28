import path from 'node:path';
import type { SessionUpdate, ToolKind } from '@agentclientprotocol/sdk';
import type { EventStore } from './bridge/event-store.js';
import type { BridgeEvent } from './bridge/types.js';

const TOOL_KINDS: Record<string, ToolKind> = {
  run_terminal_command: 'execute',
  write_file: 'edit',
  str_replace: 'edit',
  apply_patch: 'edit',
  delete_file: 'delete',
  read_files: 'read',
  list_directory: 'read',
  code_search: 'search',
  glob: 'search',
  web_search: 'fetch',
  read_url: 'fetch',
};

/** Translates the events of one turn into ACP session updates. */
export class AcpUpdateProjector {
  private readonly textBlocks = new Set<string>();
  private readonly openToolCalls = new Set<string>();

  constructor(private readonly cwd: string) {}

  project(event: BridgeEvent): SessionUpdate | undefined {
    const id = event.metadata?.toolCallId;
    switch (event.type) {
      case 'assistant_delta':
      case 'assistant_message': {
        if (!event.message) return undefined;
        // ACP joins text chunks as they are, so separate messages need a break.
        const block = event.metadata?.blockKey;
        const isNew = typeof block === 'string' && !this.textBlocks.has(block);
        const text = isNew && this.textBlocks.size ? `\n\n${event.message}` : event.message;
        if (isNew) this.textBlocks.add(block);
        return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } };
      }
      case 'tool_started':
      case 'command_started': {
        // Without an id, the end of the call could not be matched to its start.
        if (typeof id !== 'string') return undefined;
        this.openToolCalls.add(id);
        const tool = event.tool ?? 'tool';
        return {
          sessionUpdate: 'tool_call',
          toolCallId: id,
          title: event.command ?? [tool, event.files?.join(', ')].filter(Boolean).join(' '),
          kind: event.command ? 'execute' : TOOL_KINDS[tool] ?? 'other',
          status: 'in_progress',
          ...(event.command ? { rawInput: { command: event.command } } : {}),
          ...(event.files ? { locations: event.files.map((file) => ({ path: path.resolve(this.cwd, file) })) } : {}),
        };
      }
      case 'tool_finished':
      case 'command_finished': {
        if (typeof id !== 'string' || !this.openToolCalls.delete(id)) return undefined;
        return {
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          status: 'completed',
          ...(event.message ? { content: [{ type: 'content', content: { type: 'text', text: event.message } }] } : {}),
        };
      }
      default:
        return undefined;
    }
  }

  /** Close the tool calls that a stopped or failed turn left running. */
  finish(): SessionUpdate[] {
    const updates = [...this.openToolCalls].map((toolCallId): SessionUpdate => ({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' }));
    this.openToolCalls.clear();
    return updates;
  }
}

/** Sends one turn's events to the client, in order, as they arrive. */
export class AcpTurnStream {
  private readonly projector: AcpUpdateProjector;
  private readonly unsubscribe: () => void;
  private cursor = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly events: EventStore,
    private readonly turnId: string,
    cwd: string,
    private readonly notify: (update: SessionUpdate) => Promise<void>,
  ) {
    this.projector = new AcpUpdateProjector(cwd);
    this.unsubscribe = events.subscribe(() => { void this.drain(); });
    void this.drain();
  }

  private send(update: SessionUpdate | undefined): Promise<void> {
    // The client may have gone away. The turn's outcome still matters.
    return update ? this.notify(update).catch(() => undefined) : Promise.resolve();
  }

  private drain(): Promise<void> {
    return this.queue = this.queue.then(async () => {
      for (;;) {
        const { events } = this.events.read({ turnId: this.turnId, afterSequence: this.cursor });
        if (!events.length) return;
        for (const event of events) {
          this.cursor = event.sequence;
          await this.send(this.projector.project(event));
        }
      }
    });
  }

  /** Send what is left, then stop. */
  async close(): Promise<void> {
    this.unsubscribe();
    await this.drain();
    for (const update of this.projector.finish()) await this.send(update);
  }
}
