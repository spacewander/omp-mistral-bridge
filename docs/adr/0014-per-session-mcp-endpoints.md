# 0014 — Per-Pi-session MCP endpoints (amends ADR-0007's env-configured MCP server)

## Status

Proposed (2026-12-02).

## Context

ADR-0002 serves Pi's tools to Vibe through one loopback MCP bridge per provider
instance, and ADR-0007 configures that server through the child process env
(`VIBE_MCP_SERVERS`). One provider instance serves every Pi session of the
process: the main agent, the omp title generator, subagents and other
`completeSimple` callers all route to it. The bridge kept ONE global tool
snapshot and ONE bearer token.

Two failures follow from the shared state:

- A concurrent auxiliary completion without tools (the omp title generator
  calls `completeSimple(model, {systemPrompt, messages})`) runs
  `bridge.setTools([])` and clears the tool list of an agent turn that is still
  running. Every later tool call of that turn then fails with `Unknown tool
  … not among the Pi session's current tools`. Observed 2026-12-02 in an omp
  session (`~/.omp/logs/omp.2026-12-02.84971.log`: title-generator request on
  the mistral-bridge model at 10:15:59 while the main prompt was parked; the
  main turn's next `pi__bash` call was answered `Unknown tool`).
- MCP calls carry no ACP session id, so a batch had to be attributed to a live
  turn by a heuristic (exactly one running prompt). With several concurrent Pi
  sessions the bridge dropped batches as "attribution ambiguous" (ADR-0006
  behaviour before this ADR).

`VIBE_MCP_SERVERS` cannot express per-session identity: it is process-wide, and
an env-configured server overrides a same-named ACP `mcpServers` entry whole
(`vibe_schema.py:1068-1072`). A token per ACP session therefore requires the
ACP `session/new` entry to be the only source of the server, and a distinct
server name per session.

## Decision Drivers

- No cross-session tool clobbering; exact batch attribution.
- Keep the loopback security model: 127.0.0.1 only, random token per endpoint,
  401 before the body is read, tokens never logged (AGENTS.md §15).
- No extra model tokens: endpoint and token are transport metadata.
- Depend only on the ACP surface verified on vibe-acp 3.1.4 (research
  `2026-11-24-vibe-acp-surface.md`, Decision 2: ACP `mcpServers` projection,
  bearer on every request, fresh MCP session per call).

## Decision

- The bridge keeps ONE HTTP server per provider instance and gives every Pi
  session its own endpoint `http://127.0.0.1:<port>/mcp/<name>` with a random
  bearer token. The session name is `<base>_<sha256(Pi session key)[0:8]>`
  (default base `pi`); the same Pi session returns the same endpoint and token
  across ACP rebuilds.
- Tool set, per-turn de-dup scope (`newTurn`), parked calls, pre-emptive
  timeouts, result delivery and the batch queue are per Pi session. A batch is
  tagged with its Pi session key and the provider routes it to exactly that
  session's live turn; the "ambiguous batch" heuristic is removed.
- `session/new` carries the per-session entry. Provider-mode children never set
  `VIBE_MCP_SERVERS`; they set `VIBE_ENABLED_TOOLS` to
  `["<base>*_pi__*", "read_file"]`, a process-wide glob that covers every
  per-session server name.
- Bridge tool mapping (`tool_call._meta.tool_name`) matches the base prefix
  `mcp_<base>` followed by an optional `[A-Za-z0-9_-]*` server suffix and
  `.pi__`; the request name is the part after the first `.`.
- The debug log registers each session token before the `session/new` request
  that carries it, so an ACP dump redacts it.

## Consequences

- An auxiliary tool-less completion can no longer clear another Pi session's
  tools; the regression is pinned by
  `test/provider.test.ts` ("a concurrent tool-less completion … must not clear
  another Pi session's tools").
- Batch attribution is exact; the ambiguity anomaly and its tests are gone.
- No prompt-token change: the model still sees only its own session's tools.
  Transport cost is one `mcpServers` entry per `session/new` and one token per
  Pi session.
- Vibe caches MCP descriptors by server name, so cached entries are now per Pi
  session.
- The name-suffix match accepts any server named `<base>_<suffix>`; foreign MCP
  servers cannot appear in provider mode because the inherited `VIBE_*`
  environment is sanitized and only the bridge supplies `session/new` entries.
- Per-session endpoints live until the bridge closes (`session_start` /
  `session_shutdown`); an idle endpoint holds a token and the tool-reference
  array, so long-lived processes with many subagent sessions accumulate a small
  amount of state.

## Verification

Real harness, vibe-acp 3.1.5, 2026-12-02 (owner-approved, one prompt on
`mistral-large-4-0`): `session/new` carried the per-session entry
`/mcp/pi_4e8e9689`; the model's tool call was titled
`mcp_pi_4e8e9689.pi__echo`; the parked batch was routed to its Pi session key;
the tool result `pong` reached the model (`RESULT pong`); stop reason
`end_turn`; 0 unauthorized requests.
