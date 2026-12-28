# Troubleshooting

Run `freebuff-mcp doctor` (or `freebuff-mcp doctor --json`) first — it reports the selected backend, Desktop authorization, event-stream state (including `desktop.lastEventAt`, the timestamp of the most recent live event), CLI detection, handoff status, and recent diagnostic errors.

## Desktop not detected

**Symptoms:** `freebuff_status` → `{ "connection": "not_running" }`; doctor shows `desktop.detected: false`.

**Fixes:**
1. Start Freebuff Desktop and open a project.
2. If discovery still fails, set `FREEBUFF_ORCHESTRATOR_URL` to the Desktop's loopback URL (visible in doctor output once found once).
3. On macOS/Linux the bridge can find the orchestrator process automatically; ensure the bridge runs as the same user as Desktop.

## Desktop read-only

**Symptoms:** `authorization: "read_only"`, write tools return `FREEBUFF_DESKTOP_AUTH_REQUIRED`.

**Fixes:** The launch-ID health check failed or no launch id was found. Restart Freebuff Desktop or reopen the project, then retry. On Windows, the bridge checks `%LOCALAPPDATA%\Freebuff\mcp-connection.json` and the legacy `%APPDATA%\Freebuff\mcp-handoff.json`. If neither exists, Desktop has not handed off a launch id; the bridge cannot recover it from another process or manufacture authorization. The bridge never fabricates authorization.

## Desktop authorization expired / rotated

**Symptoms:** sudden `HTTP 403` on writes; the bridge usually self-heals by rediscovering.

**Fixes:** Retry once; if it persists, restart Desktop. The bridge invalidates its connection cache on 401/403/404, 5xx, and network errors and rediscovers automatically (bounded retries).

## Event stream disconnected

**Symptoms:** `liveProgress: "unavailable"` or `"stale"`; `watch_thread` times out with no events; `doctor` shows no `desktop.lastEventAt`.

**Fixes:** The stream reconnects with bounded backoff and `Last-Event-ID` automatically. If it stays down, restart Desktop. `connected` is only reported when the SSE stream itself is healthy — a working `/api/projects` alone never sets it, in any adapter (v2, v1, HTTP). A `liveProgress: "stale"` immediately after startup usually means the stream is still connecting; re-run `doctor` a moment later.

## CLI not installed

**Symptoms:** `FREEBUFF_CLI_NOT_INSTALLED`, doctor `cli.installed: false`.

**Fixes:** Install the Freebuff CLI, or point `FREEBUFF_CLI_PATH` at the executable.

## CLI not authenticated

**Symptoms:** `FREEBUFF_CLI_NOT_AUTHENTICATED`.

**Fixes:** Run the Freebuff CLI once interactively and sign in.

## CLI already running

**Symptoms:** `FREEBUFF_CLI_ALREADY_RUNNING` when a managed session starts.

**Fixes:** Close the other CLI session in that project, or set `FREEBUFF_CLI_TAKEOVER=1` to accept the takeover prompt automatically.

## node-pty / posix_spawnp failure

**Symptoms:** `FREEBUFF_PTY_LAUNCH_FAILED` with a `posix_spawnp failed` detail (macOS/Linux) or ConPTY errors (Windows).

**Fixes:**
1. Verify the CLI is executable and its interpreter exists.
2. Ensure the installed `node-pty` prebuilt matches your Node version/architecture; reinstall with `pnpm install --frozen-lockfile`.
3. On macOS, repeated launches after many PTY sessions can exhaust pseudo-terminal descriptors — restart the bridge.
4. On Windows, a ConPTY failure usually means an outdated Windows 10 build; update Windows or use Desktop mode.

## MCP tool timeout

**Symptoms:** Codex reports the tool timed out mid-turn.

**Fixes:** Use the installer output and set `tool_timeout_sec = 3600` (and `startup_timeout_sec = 20`) in the `[mcp_servers.freebuff]` entry. `run_turn` waits for the whole Freebuff turn by design; use `send_message` + `watch_turn` if you prefer async polling.

## Codex not seeing tools

**Fixes:** Run `freebuff-mcp install codex --write`, restart Codex, then check `freebuff-mcp doctor`. Ensure only one `[mcp_servers.freebuff]` entry exists (the installer refuses duplicates).

## Claude Code not seeing the server

**Fixes:** Run `freebuff-mcp install claude --write` (user scope) or `--project`, then restart Claude Code or run `/mcp` to inspect connection state. Confirm `~/.claude.json` (or `./.mcp.json`) has the `freebuff` entry under `mcpServers`.

## Stale configuration

**Symptoms:** the server binary path in your client config points at an old checkout.

**Fixes:** Re-run the installer for your client after moving or reinstalling the package; it emits the exact current paths.

## `get_diff` returns no patch text

**Symptoms:** `get_diff` returns `files` with `error`, `binary`, or `tooLarge` instead of `diff`.

**Fixes:** The Desktop only produces diffs for a **git** project, and only for paths that actually changed. `{ error: "this folder is not a git repository" }` means the project is not a git repo; `{ binary: true }` means the file is binary; `{ tooLarge: true }` means the patch exceeded the Desktop's size cap. A clean thread has no changes at all. `get_changes` shows the authoritative file list.

## A turn never reports completion

**Symptoms:** `run_turn` returns `state: "waiting_for_user"`.

**Fixes:** The bridge only reports `completed` after the Desktop stops reporting `running` (or `lastTurnFinishedAt` advances). `waiting_for_user` means that could not be confirmed within bounds — the turn may still be running. Poll `get_turn`/`watch_turn`, and check the Desktop UI for the thread's real state. A CLI turn is given 24 hours; change this with `FREEBUFF_MCP_CLI_TURN_TIMEOUT_MS`. Your MCP client may stop waiting for `run_turn` sooner, so use `send_message` + `watch_turn` for long turns.

## The CLI does not acknowledge a submitted prompt

**Symptoms:** A CLI-backed `run_turn` returns `state: "rate_limited"` or `state: "failed"` with one of these errors:

- `FREEBUFF_ADMISSION_BLOCKED` — Freebuff refused the prompt. The error contains its reason, for example a used-up quota or a session that is open elsewhere.
- `FREEBUFF_PROMPT_NOT_STARTED` — the CLI showed no known reason but did not start the prompt within 45 seconds. Change this with `FREEBUFF_MCP_CLI_ACK_TIMEOUT_MS`.
- `FREEBUFF_SESSION_OVER` — the CLI did not start the prompt and logged that its session is over.

**Fixes:** `rate_limited` is returned only for explicit quota or capacity messages, such as “Session limit reached” or “Free mode is briefly at capacity.” Wait for Freebuff's quota window, or choose another available model. For other refusals, open Freebuff and resolve the message it shows. After you submit a prompt, the bridge does not take over another session or agree to spend hours for you. It closes the CLI after a refused prompt; your next prompt starts a new one in the same conversation.

`resume_thread` cannot reclaim a CLI waiting-room session. The CLI's `/resume` command restores chat context; it does not rejoin the Freebuff session lease. Use `freebuff --continue` in an interactive terminal only after the prior CLI process has exited, then reconnect the bridge to the resulting conversation. Do not erase `message-history.json` or delete `freebuff-live-*.json` as a general recovery step: those files can contain queued work or a live, account-bound session, and the bridge cannot safely determine which entries belong to it. A `freebuff-live-*.json` file that remains after the bridge closes its CLI is expected: if the hour has not expired, the next CLI uses it to resume the rest.

## `start_thread` fails with `FREEBUFF_DESKTOP_API_INCOMPATIBLE`

**Symptoms:** creating a session on the Desktop fails while reads still work.

**Fixes:** The installed Desktop build did not return a thread id from `POST /api/threads` (or does not expose the change/diff routes). Update Freebuff Desktop, or pass an existing `threadId` to `run_turn` to reuse a thread you already have.

## Session/turn errors

- `FREEBUFF_SESSION_ENDED` — the Freebuff session ended partway through the turn. Files already changed remain. Send another prompt to continue.
- `FREEBUFF_RUN_FAILED` — the CLI ended the run with the error shown.
- `FREEBUFF_CLI_EXITED` — the CLI process ended before the turn finished. Files already changed remain.
- `FREEBUFF_SESSION_NOT_FOUND` / `FREEBUFF_TURN_NOT_FOUND` — the bridge restarted or the id was mistyped; call `start_thread` again.
- `FREEBUFF_TURN_ALREADY_ACTIVE` — one active turn per session; `stop_turn` first or wait for the terminal state.
- `FREEBUFF_CLI_SESSION_REJOIN_UNSUPPORTED` — `resume_thread` cannot reclaim a CLI waiting-room lease; use the interactive CLI recovery steps above.
- `FREEBUFF_DESKTOP_HANDOFF_INVALID` — the handoff file failed validation; the reason (`handoff_expired`, `handoff_dead_pid`, …) appears in doctor output.
