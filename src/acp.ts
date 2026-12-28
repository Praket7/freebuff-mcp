import { Readable, Writable } from 'node:stream';
import { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import { randomUUID } from 'node:crypto';
// The ACP request context carries `params` and an `AgentContext` client. The
// client exposes notify(method, params); use CLIENT_METHODS.session_update.
import { CLIENT_METHODS } from '@agentclientprotocol/sdk';
type PromptContext = { params: { sessionId: string; prompt?: Array<{ type?: string; text?: string }> }; client: { notify: (method: string, params: unknown) => Promise<void> } };
type NewSessionContext = { params: { cwd: string } };
type SessionIdContext = { params: { sessionId: string } };
import { CompositeBackend } from './backends/backend.js';
import { SessionManager } from './bridge/session-manager.js';
import { TurnManager } from './bridge/turn-manager.js';
import { isTerminalTurnState } from './bridge/types.js';
import { AcpTurnStream } from './acp-updates.js';
import { VERSION } from './version.js';

interface AcpSession {
  /** Set by the first prompt, which starts the backend session. */
  bridgeSessionId?: string;
  starting?: Promise<void>;
  cwd: string;
  /** One per open prompt: several can wait for the same session start. */
  prompts: Set<AbortController>;
  createdAt: number;
}

/** Abandoned ACP sessions (never closed) must not accumulate forever. */
const ACP_SESSION_TTL_MS = 24 * 60 * 60_000;
const ACP_SESSION_MAX = 500;

function abortPrompts(session: AcpSession | undefined): void {
  for (const controller of session?.prompts ?? []) controller.abort();
}

function pruneAcpSessions(acpSessions: Map<string, AcpSession>): void {
  const now = Date.now();
  for (const [id, session] of acpSessions) {
    if (now - session.createdAt > ACP_SESSION_TTL_MS) {
      abortPrompts(session);
      acpSessions.delete(id);
    }
  }
  // Insertion-ordered: evict the oldest first.
  while (acpSessions.size > ACP_SESSION_MAX) {
    const oldest = acpSessions.keys().next();
    if (oldest.done) break;
    abortPrompts(acpSessions.get(oldest.value));
    acpSessions.delete(oldest.value);
  }
}

/**
 * ACP adapter (experimental).
 *
 * Guarantees:
 * - ACP session ids map to canonical bridge sessions and REAL Freebuff thread
 *   identities; random ACP UUIDs are never passed to Freebuff as conversation
 *   ids.
 * - session/prompt does not return when submission returns; it waits for the
 *   canonical turn to reach a terminal state.
 * - Progress reads use an advancing cursor (never afterSequence=0 loops).
 * - Assistant text comes from structured assistant deltas/messages only; no
 *   fabricated text, no duplicated accumulation of cumulative snapshots.
 * - Tool calls and commands are sent as they start and finish.
 * - Only implemented capabilities are advertised (loadSession is NOT).
 * - A turn that fails or does not finish is a prompt error, never `end_turn`.
 */
export async function runAcp(): Promise<void> {
  const backend = new CompositeBackend();
  const sessions = new SessionManager(backend);
  const turns = new TurnManager(sessions);
  const acpSessions = new Map<string, AcpSession>();

  const app = agent({ name: 'freebuff-mcp' })
    .onRequest(methods.agent.initialize, async () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'freebuff-mcp', version: VERSION },
      agentCapabilities: {
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        loadSession: false,
      },
    }))
    .onRequest(methods.agent.session.new, async ({ params }: NewSessionContext) => {
      // Clients also open sessions only to check that the agent works, so
      // nothing starts in Freebuff before the first prompt.
      const sessionId = randomUUID();
      pruneAcpSessions(acpSessions);
      acpSessions.set(sessionId, { cwd: params.cwd, prompts: new Set(), createdAt: Date.now() });
      return { sessionId };
    })
    .onNotification(methods.agent.session.cancel, async ({ params }: SessionIdContext) => {
      const session = acpSessions.get(params.sessionId);
      if (!session) return;
      abortPrompts(session);
      if (!session.bridgeSessionId) return;
      const outcome = await turns.cancelTurn(session.bridgeSessionId).catch(() => undefined);
      // A cancel notification carries no response channel, so an unconfirmed
      // backend stop is surfaced as a process diagnostic instead of silence.
      if (outcome?.aborted && !outcome.stopped && outcome.stopError) {
        console.error(`freebuff-mcp: ACP cancel aborted the turn but the backend stop failed (${outcome.stopError}); the work may still be running.`);
      }
    })
    .onRequest(methods.agent.session.close, async ({ params }: SessionIdContext) => {
      const session = acpSessions.get(params.sessionId);
      if (session) {
        abortPrompts(session);
        if (session.bridgeSessionId) await turns.cancelTurn(session.bridgeSessionId).catch(() => undefined);
        acpSessions.delete(params.sessionId);
      }
      return {};
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }: PromptContext) => {
      const acpSession = acpSessions.get(params.sessionId);
      if (!acpSession) throw new RequestError(-32602, 'ACP session not found');
      const controller = new AbortController();
      acpSession.prompts.add(controller);
      const promptText = (params.prompt ?? []).filter((block: { type?: string }) => block?.type === 'text').map((block: { text?: string }) => block.text ?? '').join('\n');

      let failure: string;
      try {
        // A real Desktop thread or CLI conversation. Its identity differs from
        // the bridge session's and from the ACP session's.
        if (!acpSession.bridgeSessionId) {
          await (acpSession.starting ??= sessions.createSession({ cwd: acpSession.cwd })
            .then((session) => { acpSession.bridgeSessionId = session.id; })
            .finally(() => { acpSession.starting = undefined; }));
        }
        const bridgeSessionId = acpSession.bridgeSessionId!;
        // The client was told that a waiting turn is over, so a new prompt replaces it.
        const previous = sessions.getSession(bridgeSessionId)?.activeTurnId;
        if (previous && sessions.getTurn(previous)?.state === 'waiting_for_user') await turns.cancelTurn(bridgeSessionId);
        if (controller.signal.aborted) return { stopReason: 'cancelled' as const };
        const handle = sessions.startTurn(bridgeSessionId, { text: promptText, signal: controller.signal });
        sessions.registerController(handle.turn.id, controller);
        const stream = new AcpTurnStream(sessions.events, handle.turn.id, acpSession.cwd, (update) => client.notify(CLIENT_METHODS.session_update, { sessionId: params.sessionId, update }));
        const turn = await handle.done.finally(async () => {
          await stream.close();
          sessions.unregisterController(handle.turn.id);
        });
        if (turn.state === 'cancelled') return { stopReason: 'cancelled' as const };
        if (turn.state === 'completed') return { stopReason: 'end_turn' as const };
        failure = turn.state === 'waiting_for_user'
          ? 'Freebuff did not finish the turn and may be waiting for you. Check Freebuff, then prompt again.'
          : turn.error ?? 'The Freebuff backend reported a failure.';
      } catch (error) {
        if (controller.signal.aborted) return { stopReason: 'cancelled' as const };
        failure = error instanceof Error ? error.message : 'Freebuff request failed';
      } finally {
        acpSession.prompts.delete(controller);
      }
      throw new RequestError(-32603, failure, { details: failure });
    });

  const stream = ndJsonStream(Writable.toWeb(process.stdout) as unknown as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>);
  const connection = app.connect(stream);
  let shutdown: Promise<void> | undefined;
  const cleanup = () => shutdown ??= (async () => {
    for (const session of acpSessions.values()) {
      abortPrompts(session);
      if (session.bridgeSessionId) void turns.cancelTurn(session.bridgeSessionId).catch(() => undefined);
    }
    await sessions.dispose();
    connection.close();
  })();
  process.once('SIGINT', () => { void cleanup(); });
  process.once('SIGTERM', () => { void cleanup(); });
}

export { isTerminalTurnState };
