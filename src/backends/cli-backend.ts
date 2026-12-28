import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { CLI_START_FAILURE, CliPtyManager, cliTurnTimeoutMs, detectCliPromptBlock, detectCliRateLimit, cliConversationExists, findFreebuffCli, findLatestCliConversationId, readCliConversationMessages, readCliConversationSnapshot, readCliRunState, cliTurnStateString, findChatDir, waitForCliTurnEnd, type CliTurnEnd, type CliTurnMarkers } from '../pty.js';
import { assertSafeId, redact, redactString } from '../security.js';
import { CliChatStreamer } from '../monitor/cli-chat-stream.js';
import { BackendCapabilities, BackendEventInput, BackendSession, BackendTurnResult, BridgeError, ErrorCodes, FreebuffBackend } from '../bridge/types.js';

const TEST_COMMAND = /\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b|\bpytest\b|\bgo\s+test\b|\bcargo\s+test\b/i;

/**
 * Whether text would read as a refusal on the CLI screen. Line wrapping can move
 * these words to the start of a line, which is where a real one appears.
 */
function containsRefusal(text: string): boolean {
  return CLI_START_FAILURE.test(text) || Boolean(detectCliPromptBlock(text) ?? detectCliRateLimit(text.replace(/\s+(?=session limit|rate[- ]limited)/gi, '\n')));
}

/**
 * CLI PTY backend — the fallback, not the primary architecture.
 *
 * Identity safety: a new conversation is matched to the pid of the CLI process
 * that created it, so CLIs sharing a project folder, including those run by
 * other bridge processes, cannot be mistaken for each other. `--continue` only
 * ever receives a conversation id that has been verified to exist in the CLI
 * chat store.
 */
export class CliBackend implements FreebuffBackend {
  readonly kind = 'cli' as const;
  private manager = new CliPtyManager();
  private sessions = new Map<string, BackendSession & { conversationId?: string; pid: number; output: string; exited: boolean; startedAt: number }>();
  private createLocks = new Map<string, Promise<BackendSession>>();
  /**
   * True once a PTY session has actually started (connected interactive prompt observed,
   * authentication challenges passed). A binary on disk proves installation,
   * never login — so writes are reported `unknown` until this flips.
   */
  private authVerified = false;

  private rethrowCliError(error: unknown): never {
    this.invalidateAuthorizationOnAuthError(error);
    throw error;
  }

  private invalidateAuthorizationOnAuthError(error: unknown): void {
    if (/FREEBUFF_CLI_NOT_AUTHENTICATED|not authenticated|sign in to freebuff|authentication required/i.test(String(error))) {
      this.authVerified = false;
    }
  }

  constructor(private projectRoot: string = process.env.FREEBUFF_PROJECT_ROOT ?? process.cwd()) {
    this.knownRoots.add(projectRoot);
  }

  private projectKey(cwd: string): string {
    return `${path.basename(cwd)}--${createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12)}`;
  }

  async probe(): Promise<BackendCapabilities> {
    const cli = await findFreebuffCli();
    // A missing binary is "not installed", not "not authenticated": conflating
    // the two sends users down the wrong recovery path. Authentication itself
    // is only proven when a PTY session actually starts.
    if (!cli) {
      return {
        backend: 'cli',
        connection: 'not_installed',
        authorization: 'none',
        liveProgress: 'unavailable',
        canCreateSession: false,
        canSendMessage: false,
        canStop: false,
        canResume: false,
        canSetModel: false,
        canSetReasoning: false,
        canListAttachments: false,
        notes: ['Freebuff CLI not found on PATH or FREEBUFF_CLI_PATH.'],
      };
    }
    const authorization = this.authVerified ? 'write_authorized' : 'unknown';
    return {
      backend: 'cli',
      connection: 'cli_ready',
      authorization,
      liveProgress: 'unavailable',
      canCreateSession: this.authVerified,
      canSendMessage: this.authVerified,
      canStop: this.authVerified,
      canResume: false,
      canSetModel: false,
      canSetReasoning: false,
      canListAttachments: false,
      notes: [
        `Freebuff CLI found (${path.basename(cli)}); PTY fallback available.`,
        this.authVerified
          ? 'Write authorization verified by a successful authenticated PTY session.'
          : 'Authentication is unverified: the binary exists but no signed-in PTY session has succeeded yet. An installed-but-signed-out CLI is never reported write-authorized.',
        'CLI waiting-room rejoin is not supported by the bridge; resume_thread returns a CLI-specific recovery error instead of claiming the session resumed.',
      ],
    };
  }

  async createSession({ cwd, continueBackendId }: { cwd: string; continueBackendId?: string }): Promise<BackendSession> {
    const key = this.projectKey(cwd);
    // Start one CLI at a time per project.
    const existing = this.createLocks.get(key);
    const creation = (async (): Promise<BackendSession> => {
      await existing?.catch(() => undefined);
      const cli = await findFreebuffCli();
      if (!cli) throw new BridgeError(ErrorCodes.CLI_NOT_INSTALLED, 'The Freebuff CLI is not installed.', 'Install the Freebuff CLI or set FREEBUFF_CLI_PATH.');
      if (continueBackendId) {
        const verified = await this.verifyConversationId(continueBackendId, cwd);
        if (!verified) throw new BridgeError(ErrorCodes.INVALID_INPUT, `Refusing to continue: '${continueBackendId}' is not a verified Freebuff conversation id.`, 'Pass a real conversation id from list_threads, or create a new session.');
      }
      const bridgeId = randomUUID();
      const startedAt = Date.now();
      this.knownRoots.add(cwd);
      let started;
      try { started = await this.manager.start(bridgeId, cwd, continueBackendId); } catch (error) { return this.rethrowCliError(error); }
      const conversationId = continueBackendId ?? started.conversationId;
      if (conversationId) this.registerConversationRoot(conversationId, cwd);
      // manager.start() returning means the readiness prompt was observed and
      // the signed-in checks passed: authentication is now proven, not assumed.
      this.authVerified = true;
      const snapshot = this.manager.snapshot(bridgeId);
      const session: BackendSession & { conversationId?: string; pid: number; output: string; exited: boolean; startedAt: number } = { id: bridgeId, backend: 'cli', ...(conversationId ? { backendSessionId: conversationId, conversationId } : {}), cwd, pid: snapshot.pid, output: '', exited: false, startedAt };
      this.sessions.set(bridgeId, session);
      return session;
    })();
    this.createLocks.set(key, creation);
    try { return await creation; } finally { if (this.createLocks.get(key) === creation) this.createLocks.delete(key); }
  }

  async verifyConversationId(id: string, cwd: string): Promise<boolean> {
    const safe = assertSafeId(id);
    const conversation = await findLatestCliConversationId(cwd, 0);
    if (conversation === safe) return true;
    // Check full history via the chat-store scan.
    try { return await cliConversationExists(cwd, safe); } catch { return false; }
  }

  async sendMessage({ session, text, signal, onEvent }: { session: BackendSession; text: string; signal?: AbortSignal; onEvent?: (event: BackendEventInput) => void | Promise<void> }): Promise<BackendTurnResult> {
    if (!text || text.length > 100_000) throw new BridgeError(ErrorCodes.INVALID_INPUT, 'Message must be 1 to 100000 characters.');
    const state = this.sessions.get(session.id);
    // A session created through the composite carries its own handle; if it is
    // not a live PTY key (an existing conversation continued via a fresh PTY),
    // the verified conversation id must still reach the harness.
    const conversationId = state?.backendSessionId ?? session.backendSessionId;
    const startedAt = Date.now();
    let outputBefore = 0;
    let quotesRefusal = false;
    try { outputBefore = this.manager.snapshot(session.id).output.length; } catch { /* not a running PTY yet */ }
    // The PTY manager captures these after pasting the prompt but immediately
    // before Enter. This excludes normal startup/idle log entries while still
    // making every subsequent CLI event eligible as turn evidence.
    let baseline: CliTurnMarkers = { capturedAtMs: startedAt, runStateMtimeMs: 0, logBytes: 0, logMtimeMs: 0 };
    try {
      const snapshot = await this.manager.send(session.id, text, session.cwd, conversationId, (markers) => {
        baseline = markers;
        // Sending can start a new CLI, whose output starts from zero.
        try {
          const before = this.manager.snapshot(session.id);
          outputBefore = before.output.length;
          quotesRefusal = containsRefusal(text) || containsRefusal(before.screenText ?? '');
        } catch { /* the CLI has exited */ }
      });
      // A completed send proves the PTY is (or was) signed in: start() throws
      // FREEBUFF_CLI_NOT_AUTHENTICATED before any send when it is not.
      this.authVerified = true;
      const activeConvId = conversationId ?? snapshot.conversationId;
      // A chat found only now must still be continued if this CLI is replaced.
      if (state && activeConvId && !state.backendSessionId) {
        state.backendSessionId = activeConvId;
        this.registerConversationRoot(activeConvId, session.cwd);
      }
      // Stream live chat activity (user prompt, assistant text, tool calls,
      // commands, file changes, test runs) from chat-messages.json while the
      // turn executes rather than waiting until completion.
      const streamer = new CliChatStreamer(activeConvId ?? session.backendSessionId, onEvent);
      if (activeConvId) await streamer.start(session.cwd, activeConvId, signal);
      streamer.emitPrompt(text);
      // The CLI repaints the prompt and the earlier screen. If either quotes a
      // refusal, the screen proves nothing and only the start timeout applies.
      const readScreen = () => quotesRefusal ? '' : this.readSubmissionTail(session.id, outputBefore);
      let turnEnd: CliTurnEnd;
      try {
        turnEnd = activeConvId
          ? await waitForCliTurnEnd(session.cwd, activeConvId, baseline, signal, cliTurnTimeoutMs(), readScreen, () => this.readExit(session.id))
          : await this.waitForCliSubmissionWithoutConversation(session.id, signal);
        // Stop an unstarted prompt before flushing the stream. It must not
        // become admitted while the flush is in progress.
        if (turnEnd.unstarted) this.manager.kill(session.id);
      } finally {
        await streamer.stopAndFlush();
      }
      if (turnEnd.assistantMessage && !streamer.hasEmittedAssistantText(turnEnd.assistantMessage) && onEvent) {
        void onEvent({
          ...(activeConvId ? { threadId: activeConvId } : {}),
          type: 'assistant_message',
          message: redactString(turnEnd.assistantMessage).slice(0, 20_000),
          metadata: { blockKey: 'stored-result' },
        });
      }
      // Fall back to coarse PTY deltas only when no structured chat events arrived.
      if (!turnEnd.unstarted && streamer.emittedCount <= 1) {
        let currentOutput = snapshot.output;
        try { currentOutput = this.manager.snapshot(session.id).output; } catch { /* retain the send-time snapshot */ }
        const ptyOutput = currentOutput.slice(outputBefore);
        this.emitPtyProgress(session, ptyOutput, onEvent);
      }
      return {
        ...(activeConvId ? { backendTurnId: activeConvId } : {}),
        state: turnEnd.state,
        result: redact({ output: turnEnd.assistantMessage?.slice(-20_000) ?? '', conversationId: activeConvId, pid: snapshot.pid, completionProven: turnEnd.proven }),
        ...(turnEnd.error ? { error: turnEnd.error } : {}),
      };
    } catch (error) {
      return this.rethrowCliError(error);
    }
  }

  private async waitForCliSubmissionWithoutConversation(sessionId: string, signal?: AbortSignal): Promise<{ state: 'failed' | 'rate_limited' | 'cancelled'; proven: boolean; error?: string; assistantMessage?: string }> {
    const deadline = Date.now() + 1_500;
    do {
      if (signal?.aborted) return { state: 'cancelled', proven: true };
      // An explicit rate denial is often rendered before the CLI creates its
      // chat directory, so inspect the bounded visible PTY tail rather than a
      // conversation-only delta.
      let snapshot: ReturnType<CliPtyManager['snapshot']> | undefined;
      try { snapshot = this.manager.snapshot(sessionId); } catch { /* the PTY may have exited and been removed */ }
      const output = this.readSubmissionTail(sessionId);
      const rateLimit = detectCliRateLimit(output);
      if (rateLimit) return { state: 'rate_limited', proven: true, error: rateLimit };
      if (snapshot?.exited) return { state: 'failed', proven: true, error: `Freebuff CLI exited before creating a conversation id (exit code ${snapshot.exitCode ?? 'unknown'}).` };
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    } while (true);
    return { state: 'failed', proven: false, error: 'No conversation id was created and the CLI did not acknowledge the submitted prompt. Check the Freebuff CLI screen for a session, quota, or sign-in message, then retry after resolving it.' };
  }

  /** The exit of this session's CLI process, or undefined while it is running. */
  private readExit(sessionId: string): { exitCode?: number } | undefined {
    try {
      const { exited, exitCode } = this.manager.snapshot(sessionId);
      return exited ? { exitCode } : undefined;
    } catch {
      return {};
    }
  }

  private readSubmissionTail(sessionId: string, fromOutput = 0): string {
    try {
      const snapshot = this.manager.snapshot(sessionId);
      return `${snapshot.output.slice(fromOutput)}\n${snapshot.screenText ?? ''}`.slice(-4_096);
    } catch {
      return '';
    }
  }

  private emitPtyProgress(session: BackendSession, output: string, onEvent?: (event: BackendEventInput) => void | Promise<void>): void {
    if (!onEvent) return;
    const lines = output.split('\n').filter((line) => line.trim() && !/^[│├└─\s]+$/.test(line));
    for (const line of lines.slice(-20)) {
      const testRun = TEST_COMMAND.test(line);
      void onEvent({
        threadId: session.backendSessionId,
        type: /running|executing|command/i.test(line) ? 'command_started' : 'phase',
        phase: testRun ? 'running_tests' : 'running_command',
        message: line.slice(0, 500),
      });
    }
  }

  async stop(session: BackendSession): Promise<void> {
    // A registered CLI conversation may not be a live PTY (it was continued
    // through a fresh process, or is only known from the chat store). There is
    // nothing to stop then — but a live one must be interrupted for real.
    try { this.manager.stop(session.id); } catch { return; }
    const state = this.sessions.get(session.id);
    const conversationId = session.backendSessionId ?? state?.backendSessionId;
    // Confirm the TURN went idle via the chat store. A successfully cancelled
    // interactive CLI stays alive, so the process being alive proves nothing —
    // and hard-killing a healthy session just because it is alive destroys it.
    if (conversationId && await this.pollCliTurnIdle(session.cwd, conversationId, 5_000)) return;
    // Cancellation could not be confirmed: give the child a brief moment, then
    // terminate the stuck process tree as a last resort.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    let after: { exited: boolean } | undefined;
    try { after = this.manager.snapshot(session.id); } catch { return; }
    if (!after.exited) {
      this.manager.kill(session.id);
    }
  }

  /** Poll the chat store until the conversation's turn leaves an active state. */
  private async pollCliTurnIdle(cwd: string, conversationId: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const dir = await findChatDir(cwd, conversationId).catch(() => null);
      if (dir) {
        const turnState = cliTurnStateString(await readCliRunState(dir))?.toLowerCase();
        if (turnState && !['running', 'active', 'busy', 'working', 'thinking'].includes(turnState)) return true;
      }
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  async resume(session: BackendSession): Promise<BackendTurnResult> {
    const conversationId = session.backendSessionId;
    if (!conversationId) throw new BridgeError(ErrorCodes.INVALID_INPUT, 'Cannot resume: no verified conversation id for this session.');
    throw new BridgeError(
      ErrorCodes.CLI_SESSION_REJOIN_UNSUPPORTED,
      'The CLI bridge cannot safely rejoin a Freebuff session by sending /resume. That command restores chat context, not the Freebuff session lease. Use an interactive Freebuff CLI to continue a session whose previous process has exited; if the bridge still owns a live CLI process, stop the bridge before taking it over. Shared message history and session leases were left untouched.',
      'Use `freebuff --continue` in an interactive terminal after the previous CLI process has exited, or wait for the quota window and start a new thread.',
    );
  }

  // The Freebuff CLI opens interactive pickers for these commands. A PTY
  // write cannot verify a selection, so do not claim a setting was applied.
  async setModel(_session: BackendSession, model: string, _harnessId = 'codebuff'): Promise<never> {
    if (!model || model.length > 200) throw new BridgeError(ErrorCodes.INVALID_INPUT, 'Invalid model.');
    throw new BridgeError(ErrorCodes.BACKEND_UNAVAILABLE, 'The CLI model picker cannot be controlled reliably by the bridge.', 'Select the model in Freebuff or use an authorized Desktop session.');
  }

  async setReasoning(_session: BackendSession, _effort: string | null): Promise<never> {
    throw new BridgeError(ErrorCodes.BACKEND_UNAVAILABLE, 'The CLI reasoning picker cannot be controlled reliably by the bridge.', 'Select reasoning effort in Freebuff or use an authorized Desktop session.');
  }

  /** Conversation id -> project root that owns it, so reads route to the right chat store. */
  private readonly conversationRoots = new Map<string, string>();
  /** Every project root this backend has served, so listings cover them all. */
  private readonly knownRoots = new Set<string>();

  /**
   * Record which project root owns a conversation. Sessions created through
   * this backend register themselves; the composite registers conversations it
   * resolves to the CLI so reads for another `cwd` never hit the wrong store.
   */
  registerConversationRoot(conversationId: string, cwd: string): void {
    try { this.conversationRoots.set(assertSafeId(conversationId), cwd); } catch { /* invalid ids never route */ }
    this.knownRoots.add(cwd);
    if (this.conversationRoots.size > 5_000) {
      const oldest = this.conversationRoots.keys().next();
      if (!oldest.done) this.conversationRoots.delete(oldest.value);
    }
    while (this.knownRoots.size > 100) {
      let removed = false;
      for (const root of this.knownRoots) {
        if (root === this.projectRoot) continue;
        this.knownRoots.delete(root);
        removed = true;
        break;
      }
      if (!removed) break;
    }
  }

  /**
   * Prove ownership without performing the requested read. Registered ids are
   * authoritative; otherwise scan only project roots this backend has already
   * served. This avoids both duplicate reads and global cwd guesses.
   */
  async ownsSessionId(backendSessionId: string): Promise<boolean> {
    const safe = assertSafeId(backendSessionId);
    if (this.conversationRoots.has(safe)) return true;
    for (const root of this.knownRoots) {
      if (await cliConversationExists(root, safe).catch(() => false)) {
        this.registerConversationRoot(safe, root);
        return true;
      }
    }
    return false;
  }

  /** Candidate chat-store roots for a conversation: its owner first, then the default. */
  private rootsFor(conversationId: string): string[] {
    const owned = this.conversationRoots.get(conversationId);
    return owned && owned !== this.projectRoot ? [owned, this.projectRoot] : [this.projectRoot];
  }

  /**
   * List conversations across every project root this backend has served,
   * deduplicated by conversation id. A composite serving two projects at once
   * must see both — never just the constructor root.
   */
  async listThreads(): Promise<unknown> {
    const seen = new Set<string>();
    const out: unknown[] = [];
    for (const root of this.knownRoots) {
      const conversations = await this.manager.listConversations(root).catch(() => []);
      for (const conversation of conversations) {
        const record = conversation as { id?: unknown };
        if (typeof record?.id !== 'string' || seen.has(record.id)) continue;
        seen.add(record.id);
        out.push(conversation);
      }
    }
    return out;
  }

  /** Report every served project root without inventing others. */
  listProjects(): Promise<unknown> {
    return Promise.resolve([...this.knownRoots].map((root) => ({ id: root, path: root, name: path.basename(root) })));
  }

  /** Read one conversation's summary from the CLI chat store — never a guess. */
  async getThread(backendSessionId: string): Promise<unknown> {
    const safe = assertSafeId(backendSessionId);
    for (const root of this.rootsFor(safe)) {
      const snapshot = await readCliConversationSnapshot(root, safe);
      if (Object.keys(snapshot).length) return snapshot;
    }
    throw new BridgeError(ErrorCodes.CLI_SESSION_NOT_FOUND, `No Freebuff CLI conversation '${backendSessionId}' was found in the chat store.`, 'List conversations with list_threads, then pass a real conversation id.');
  }

  /** Read the stored message log for one conversation. */
  async getMessages(backendSessionId: string): Promise<unknown> {
    const safe = assertSafeId(backendSessionId);
    for (const root of this.rootsFor(safe)) {
      const messages = await readCliConversationMessages(root, safe);
      if (messages.length) return messages;
    }
    return [];
  }

  snapshot(sessionId: string): { id: string; conversationId?: string; pid: number; output: string; exited: boolean; exitCode?: number } {
    return this.manager.snapshot(sessionId);
  }

  async dispose(): Promise<void> {
    await this.manager.dispose();
    this.sessions.clear();
  }
}
