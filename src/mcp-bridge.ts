/**
 * The loopback MCP bridge (implementation plan T4, ADR-0002 / ADR-0006).
 *
 * Pi's tools of each Pi session are served to `vibe-acp` over MCP streamable
 * HTTP so that Vibe can call them while Pi owns the agent loop:
 *
 * - The server listens on 127.0.0.1 only, on a random port. Every Pi session
 *   gets its OWN endpoint `/mcp/<name>` with its OWN random bearer token and
 *   its OWN tool set, so a concurrent auxiliary completion (the omp title
 *   generator, a subagent) can never replace another session's tool list, and
 *   a tool call is attributed to the Pi session that owns its endpoint. Every
 *   unauthorized request is answered 401 and counted; tokens never appear in
 *   any log line (redacted defensively on top).
 * - Session names are `<base>_<suffix>` (suffix = sha256 of the Pi session
 *   key), and each ACP `session/new` carries its own entry. Provider-mode
 *   children therefore set `VIBE_ENABLED_TOOLS` for `<base>*_pi__*` and never
 *   `VIBE_MCP_SERVERS`: an env-configured server would override the
 *   same-named ACP entry whole (research `vibe_schema.py:1068-1072`) and pin
 *   every session to one token.
 * - Stateless per call: Vibe opens a FRESH MCP session for every tool call
 *   (initialize → notifications/initialized → tools/call, each on its own HTTP
 *   exchange; docs/research/2026-11-24-vibe-acp-surface.md, Decision 2), so
 *   every POST gets its own SDK server + transport with
 *   `sessionIdGenerator: undefined` — no `Mcp-Session-Id` reuse.
 * - `tools/list` mirrors the CURRENT Pi tool set of the endpoint's session as
 *   `pi__<name>` with the Pi tool's JSON schema (Pi tools carry TypeBox
 *   schemas, which are JSON-schema-shaped). The tool name arrives unchanged
 *   as `pi__<tool>`.
 * - Park/resume: a `tools/call` creates a parked call and the HTTP response is
 *   held open; `deliverResults` resolves it with an MCP tool result (text
 *   content, images pass through).
 * - Batching: calls arriving within `batchWindowMs` of each other on ONE
 *   endpoint are grouped; when the window goes quiet the bridge emits ONE
 *   batch via `onBatch` tagged with that Pi session key (the provider in T5
 *   turns a batch into Pi toolCalls). Parallel calls from Vibe arrive within
 *   ~15 ms (research Decision 4).
 * - De-dup (ADR-0006): the callId is a deterministic hash of the per-turn
 *   scope + tool name + canonical JSON of the args. A repeat of an identical
 *   call while the original is parked joins the same parked call; a repeat
 *   after it was resolved within the same turn returns the cached result.
 *   `newTurn()` resets the per-turn cache. Vibe retries cancelled calls, so
 *   duplicates must be tolerated.
 * - Pre-emptive timeout (ADR-0006): Vibe enforces a hard 60 s per-turn budget,
 *   so a parked call unresolved after `toolPreTimeoutMs` (default 55 s) is
 *   answered with an isError "killed at budget" result; a late
 *   `deliverResults` for it is ignored and logged.
 * - `close()` answers all parked calls with an error result and frees the
 *   port; no dangling sockets (AGENTS.md §15).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Server as McpSdkServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { DEFAULT_TOOL_PRE_TIMEOUT_MS } from './config.ts';
import { PI_TOOL_PREFIX, acpClientInfo, normalizeMcpServerName } from './vibe-protocol.ts';
import { canonicalJson } from './transcript.ts';

/** Default quiet window that groups parallel MCP calls into one batch (ADR-0006). */
export const DEFAULT_BATCH_WINDOW_MS = 100;
/** Default MCP server name base (Vibe sees `{server}_pi__<tool>`; T5 may override). */
export const DEFAULT_MCP_SERVER_NAME = 'pi';
/**
 * Hard cap on the HTTP request body (4 MiB). Authorization is checked before
 * the body is read, and a body over the cap is answered 413 while the rest is
 * drained and discarded, never buffered (AGENTS.md §15).
 */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Pi's `wait` parks on background jobs that can outlive the per-turn budget.
 * In provider mode the harness also exposes its own wait tool, which cannot
 * see Pi's jobs; the served description steers the model to this one and to
 * the end-turn contract for the soft pre-timeout answer below.
 */
const WAIT_TOOL_NAME = 'wait';
const WAIT_DESCRIPTION_NOTE =
  'Provider-mode note: only this wait sees Pi background jobs (pi__task agents, pi__bash jobs); the harness wait tool does not. If it answers "still blocked", end the turn — the job result is delivered when it completes and starts your next turn.';

/** A Pi tool of the owning session, as far as the MCP bridge needs it. */
export interface BridgeTool {
  readonly name: string;
  readonly description?: string;
  /**
   * JSON Schema of the tool parameters. Pi tools carry TypeBox schemas, which
   * are JSON-schema-shaped objects; published verbatim as `inputSchema`.
   */
  readonly parameters?: unknown;
}

/** Model-facing tool result content (pi-ai shapes; images pass through to MCP). */
export type BridgeToolContent = TextContent | ImageContent;

/** A parked Pi tool call, as emitted in a batch (T5 turns these into Pi toolCalls). */
export interface ParkedCall {
  /** Deterministic de-dup id: sha256 of per-turn scope + tool name + canonical args. */
  readonly callId: string;
  /** Pi tool name with the `pi__` prefix stripped. */
  readonly piToolName: string;
  /** Raw tool arguments as Vibe sent them. */
  readonly args: unknown;
}

/** One delivered result for a parked call. */
export interface BridgeToolResult {
  readonly callId: string;
  readonly content: readonly BridgeToolContent[];
  readonly isError?: boolean;
}

/** Callback receiving one batch of parked calls of ONE Pi session. */
export type BatchHandler = (sessionKey: string, calls: readonly ParkedCall[]) => void;

/** Sink for JSONL debug lines; the token is redacted before it reaches the sink. */
export type McpBridgeLogger = (line: string) => void;

/** Counters; `unauthorizedRequests` counts the 401s (AGENTS.md §15). */
export interface BridgeStats {
  unauthorizedRequests: number;
}

/** One Pi session's MCP endpoint, as handed to ACP `session/new`. */
export interface McpBridgeSession {
  /** Opaque Pi session key (the provider's session key); never sent to Vibe. */
  readonly key: string;
  /** MCP server name Vibe sees; unique per Pi session. */
  readonly name: string;
  /** Dedicated loopback endpoint; its path carries the session name. */
  readonly url: string;
  /** Random bearer token accepted on this endpoint only. */
  readonly token: string;
}

export interface McpBridge {
  /** Base name of the per-session MCP servers; Vibe displays `<name>_pi__<tool>`. */
  readonly serverName: string;
  readonly stats: BridgeStats;
  /** Returns this Pi session's endpoint/token, creating them on first use. */
  openSession(key: string): McpBridgeSession;
  /** Replaces the tool set served on this Pi session's endpoint (tools/list mirrors this). */
  setTools(key: string, tools: readonly BridgeTool[]): void;
  /** Registers the batch handler (replaces a previous one). */
  onBatch(handler: BatchHandler): void;
  /** Resolves parked calls of this Pi session; unknown/late ids are ignored + logged. */
  deliverResults(key: string, results: readonly BridgeToolResult[]): void;
  /** Starts a new turn for this Pi session: resets its per-turn de-dup cache (ADR-0006). */
  newTurn(key: string): void;
  /** True while the call of this Pi session is parked: not answered by Pi, the timeout, a release or close. */
  isPending(key: string, callId: string): boolean;
  /**
   * Abandons the parked calls of this Pi session: answers every one with an
   * isError result using the provided `reason`, then clears the queue. Used
   * when a Pi turn is abandoned (steering / rebuild) so the old prompt's
   * parked calls never land in the new stream (AGENTS.md §15, ADR-0003).
   */
  releaseParked(key: string, reason: string): void;
  /** Answers all parked calls with an error result, closes the server, frees the port. */
  close(): Promise<void>;
}

export interface CreateMcpBridgeOptions {
  /** Pre-emptive per-call timeout; default {@link DEFAULT_TOOL_PRE_TIMEOUT_MS} (55 s, ADR-0006). */
  toolPreTimeoutMs?: number | undefined;
  /** Quiet window for batching; default {@link DEFAULT_BATCH_WINDOW_MS}. */
  batchWindowMs?: number | undefined;
  /** Base name of the per-session MCP servers; default {@link DEFAULT_MCP_SERVER_NAME}. */
  serverName?: string | undefined;
  logger?: McpBridgeLogger | undefined;
}

// ------------------------------------------------------------------ internals

/** One parked call: all HTTP requests that joined it resolve together. */
interface PendingCall {
  readonly callId: string;
  readonly piToolName: string;
  readonly args: unknown;
  readonly resolvers: Array<(result: CallToolResult) => void>;
  readonly timer: NodeJS.Timeout;
  resolved: boolean;
}

/** One Pi session's endpoint: its own secret, tool set, turn scope and park state. */
interface SessionRuntime {
  readonly key: string;
  readonly name: string;
  readonly token: string;
  readonly url: string;
  tools: readonly BridgeTool[];
  turn: number;
  readonly pending: Map<string, PendingCall>;
  readonly resolvedCache: Map<string, CallToolResult>;
  batchQueue: PendingCall[];
  batchTimer: NodeJS.Timeout | null;
}

const REDACTED = '<redacted>';
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/g;
const ENDPOINT_PREFIX = '/mcp/';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Deterministic de-dup id: per-turn scope + tool name + canonical args (ADR-0006). */
function computeCallId(turn: number, piToolName: string, args: unknown): string {
  const payload = `v1|turn=${turn}|tool=${piToolName}|args=${canonicalJson(args)}`;
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/** Stable, short, shell/URL-safe suffix for a Pi session key. */
function sessionSuffix(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 8);
}

interface SchemaEmitter {
  toJsonSchema(): unknown;
}

function hasToJsonSchema(value: unknown): value is SchemaEmitter {
  if (typeof value !== 'object' || value === null) return false;
  if (!('toJsonSchema' in value)) return false;
  return typeof value.toJsonSchema === 'function';
}

/** The Pi tool's parameters as an MCP `inputSchema` (MCP requires `type: "object"`). */
function toInputSchema(parameters: unknown): Record<string, unknown> {
  // Pi tools carry JSON-schema-shaped TypeBox objects. omptype (omp) keeps the
  // schema in an internal form and exposes it through `toJsonSchema()` instead,
  // so spreading alone would publish an empty parameter list.
  if (hasToJsonSchema(parameters)) {
    const emitted = parameters.toJsonSchema();
    return isPlainObject(emitted) ? { ...emitted, type: 'object' } : { type: 'object' };
  }
  const base = isPlainObject(parameters) ? parameters : {};
  return { ...base, type: 'object' };
}

function textResult(text: string, isError: boolean): CallToolResult {
  return { content: [{ type: 'text', text }], isError };
}

/** Served description: verbatim, except `wait` also carries the provider-mode note. */
function servedDescription(tool: BridgeTool): string {
  const base = tool.description ?? '';
  return tool.name === WAIT_TOOL_NAME
    ? [base, WAIT_DESCRIPTION_NOTE].filter(Boolean).join('\n\n')
    : base;
}

/**
 * Constant-time bearer-token check for the Authorization header: compare the
 * buffers only after a byte-length check (timingSafeEqual throws on length
 * mismatch), so neither the length nor the content leaks through timing
 * (AGENTS.md §15).
 */
export function isAuthorizedToken(header: string | undefined, token: string): boolean {
  if (typeof header !== 'string') return false;
  const given = Buffer.from(header, 'utf8');
  const expected = Buffer.from(`Bearer ${token}`, 'utf8');
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

/**
 * Creates the loopback MCP bridge for the Pi process: one streamable-HTTP MCP
 * server on 127.0.0.1 with a random port, and one endpoint + random bearer
 * token per Pi session (AGENTS.md §15), stateless per call (Vibe opens a fresh
 * MCP session per tool call).
 */
export async function createMcpBridge(options: CreateMcpBridgeOptions = {}): Promise<McpBridge> {
  const {
    toolPreTimeoutMs = DEFAULT_TOOL_PRE_TIMEOUT_MS,
    batchWindowMs = DEFAULT_BATCH_WINDOW_MS,
    serverName = DEFAULT_MCP_SERVER_NAME,
    logger,
  } = options;

  const baseName = normalizeMcpServerName(serverName) || DEFAULT_MCP_SERVER_NAME;
  const stats: BridgeStats = { unauthorizedRequests: 0 };
  const sessionsByKey = new Map<string, SessionRuntime>();
  const sessionsByName = new Map<string, SessionRuntime>();
  /** Every secret the debug log must redact (one bearer token per Pi session). */
  const secrets = new Set<string>();
  let baseUrl: string | null = null;
  let batchHandler: BatchHandler | undefined;
  let closed = false;

  const log = (event: string, fields: Record<string, unknown> = {}): void => {
    if (!logger) return;
    try {
      let line = JSON.stringify({ t: new Date().toISOString(), ev: event, ...fields });
      for (const secret of secrets) line = line.split(secret).join(REDACTED);
      line = line.replace(BEARER_RE, `Bearer ${REDACTED}`);
      logger(line);
    } catch {
      // debug logging must never break request handling (AGENTS.md §15)
    }
  };

  // ------------------------------------------------------------ session state

  function openSession(key: string): SessionRuntime {
    const existing = sessionsByKey.get(key);
    if (existing) return existing;
    if (baseUrl === null) throw new Error('internal error: MCP bridge is not listening yet');
    const name = `${baseName}_${sessionSuffix(key)}`;
    const token = randomBytes(32).toString('hex');
    const session: SessionRuntime = {
      key,
      name,
      token,
      url: `${baseUrl}${ENDPOINT_PREFIX}${name}`,
      tools: [],
      turn: 0,
      pending: new Map(),
      resolvedCache: new Map(),
      batchQueue: [],
      batchTimer: null,
    };
    sessionsByKey.set(key, session);
    sessionsByName.set(name, session);
    secrets.add(token);
    log('session_opened', { key, name });
    return session;
  }

  function clearBatch(session: SessionRuntime): void {
    if (session.batchTimer) {
      clearTimeout(session.batchTimer);
      session.batchTimer = null;
    }
    session.batchQueue = [];
  }

  // ------------------------------------------------------------- park/resume

  function finishCall(session: SessionRuntime, call: PendingCall, result: CallToolResult): void {
    if (call.resolved) return;
    call.resolved = true;
    clearTimeout(call.timer);
    session.pending.delete(call.callId);
    session.resolvedCache.set(call.callId, result);
    for (const resolve of call.resolvers) resolve(result);
  }

  function queueForBatch(session: SessionRuntime, call: PendingCall): void {
    session.batchQueue.push(call);
    if (session.batchTimer) clearTimeout(session.batchTimer);
    // quiet window: the timer restarts on every new parked call, so calls
    // arriving within batchWindowMs of each other land in ONE batch
    session.batchTimer = setTimeout(() => {
      session.batchTimer = null;
      const calls = session.batchQueue;
      session.batchQueue = [];
      if (calls.length === 0 || closed) return;
      const batch: ParkedCall[] = calls.map((c) => ({
        callId: c.callId,
        piToolName: c.piToolName,
        args: c.args,
      }));
      log('batch', {
        key: session.key,
        count: batch.length,
        callIds: batch.map((c) => c.callId),
      });
      if (batchHandler) {
        try {
          batchHandler(session.key, batch);
        } catch (error) {
          // a throwing handler must not crash the timer callback (uncaught
          // exception); the parked calls stay pending and can still be answered
          log('batch_handler_error', {
            key: session.key,
            count: batch.length,
            error: String(error),
          });
        }
      } else log('batch_without_handler', { key: session.key, count: batch.length });
    }, batchWindowMs);
  }

  function handleCallTool(
    session: SessionRuntime,
    name: unknown,
    args: unknown
  ): Promise<CallToolResult> {
    const toolName = typeof name === 'string' ? name : '';
    const piToolName = toolName.startsWith(PI_TOOL_PREFIX)
      ? toolName.slice(PI_TOOL_PREFIX.length)
      : '';
    if (!piToolName || !session.tools.some((tool) => tool.name === piToolName)) {
      log('unknown_tool', { key: session.key, name: toolName || null });
      return Promise.resolve(
        textResult(
          `Unknown tool ${JSON.stringify(toolName)} — not among the Pi session's current tools`,
          true
        )
      );
    }
    const callId = computeCallId(session.turn, piToolName, args);

    const existing = session.pending.get(callId);
    if (existing) {
      // identical repeat while parked: joins the same parked call (ADR-0006)
      log('duplicate_joined', { key: session.key, callId, piToolName });
      return new Promise<CallToolResult>((resolve) => {
        existing.resolvers.push(resolve);
      });
    }
    const cached = session.resolvedCache.get(callId);
    if (cached) {
      // identical repeat after resolution within the same turn: cached result
      log('cached_result', { key: session.key, callId, piToolName });
      return Promise.resolve(cached);
    }

    log('parked', { key: session.key, callId, piToolName, turn: session.turn });
    return new Promise<CallToolResult>((resolve) => {
      const call: PendingCall = {
        callId,
        piToolName,
        args,
        resolvers: [resolve],
        resolved: false,
        timer: setTimeout(() => {
          // pre-emptive timeout: Vibe enforces a hard 60 s per-turn budget, so
          // the bridge answers itself at toolPreTimeoutMs (ADR-0006). `wait`
          // gets a soft answer: Pi is still blocking on a background job and
          // its result arrives in a later turn — an error would make the
          // model treat a live wait as failed.
          log('timeout', { key: session.key, callId, piToolName, toolPreTimeoutMs });
          finishCall(
            session,
            call,
            piToolName === WAIT_TOOL_NAME
              ? textResult(
                  `wait is still blocked after ${toolPreTimeoutMs} ms (Vibe enforces a 60 s per-turn budget). End the turn or finish other work; the job result is delivered when it completes and starts your next turn. Do not call wait again in this turn.`,
                  false
                )
              : textResult(
                  `Pi tool did not finish within ${toolPreTimeoutMs} ms (Vibe enforces a 60 s per-turn budget)`,
                  true
                )
          );
        }, toolPreTimeoutMs),
      };
      session.pending.set(callId, call);
      queueForBatch(session, call);
    });
  }

  // ------------------------------------------------------------ MCP server

  /** One stateless SDK server per HTTP request (fresh MCP session per call). */
  function buildMcpServer(session: SessionRuntime): McpSdkServer {
    const server = new McpSdkServer(
      { name: session.name, version: acpClientInfo().version },
      { capabilities: { tools: {} } }
    );
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: session.tools.map((tool) => ({
        name: `${PI_TOOL_PREFIX}${tool.name}`,
        description: servedDescription(tool),
        inputSchema: toInputSchema(tool.parameters),
      })),
    }));
    server.setRequestHandler(CallToolRequestSchema, (request) =>
      handleCallTool(session, request.params.name, request.params.arguments)
    );
    return server;
  }

  /** Resolves the Pi session from the endpoint path (`/mcp/<name>`). */
  function sessionForUrl(rawUrl: string | undefined): SessionRuntime | undefined {
    const path = (rawUrl ?? '').split('?')[0]?.replace(/\/+$/, '') ?? '';
    if (!path.startsWith(ENDPOINT_PREFIX)) return undefined;
    return sessionsByName.get(path.slice(ENDPOINT_PREFIX.length));
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Authorization FIRST, before reading the body: an unauthorized request
    // must not make the server consume/buffer its payload (AGENTS.md §15).
    // An unknown endpoint answers exactly like a bad token (no existence
    // oracle), and the token check is constant-time per session.
    const session = sessionForUrl(req.url);
    if (!session || !isAuthorizedToken(req.headers['authorization'], session.token)) {
      stats.unauthorizedRequests += 1;
      log('unauthorized', {
        method: req.method,
        path: (req.url ?? '').split('?')[0] ?? null,
        count: stats.unauthorizedRequests,
      });
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' });
      res.end();
      return;
    }

    // Body read under a hard cap: past MAX_BODY_BYTES the request is answered
    // 413 and the remaining chunks are drained without buffering.
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    for await (const chunk of req) {
      if (tooLarge) continue; // drain and discard, never buffer
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        log('body_too_large', { key: session.key, size, max: MAX_BODY_BYTES });
        // no connection:close — the client may still be writing the body;
        // the remaining chunks are drained below and the response is read
        // reliably once the request completes
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `request body exceeds ${MAX_BODY_BYTES} bytes` }));
        continue;
      }
      chunks.push(chunk as Buffer);
    }
    if (tooLarge) return;
    const raw = Buffer.concat(chunks).toString('utf8');

    let body: unknown;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = undefined;
    }

    const server = buildMcpServer(session);
    // `sessionIdGenerator: undefined` selects stateless mode (the SDK's own doc
    // example); the explicit `undefined` needs a cast under
    // exactOptionalPropertyTypes.
    const statelessOptions = {
      sessionIdGenerator: undefined,
    } as unknown as ConstructorParameters<typeof StreamableHTTPServerTransport>[0];
    const transport = new StreamableHTTPServerTransport(statelessOptions);
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  const httpServer: Server = createServer((req, res) => {
    handleRequest(req, res).catch((error: unknown) => {
      log('http_error', { error: String(error) });
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  // reject on a listen error (e.g. no loopback available) instead of hanging
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  const address = httpServer.address();
  if (!address || typeof address === 'string')
    throw new Error('internal error: no loopback address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  log('listening', { url: baseUrl, serverName: baseName });

  // -------------------------------------------------------------- public API

  return {
    serverName: baseName,
    stats,
    openSession(key: string): McpBridgeSession {
      const session = openSession(key);
      return {
        key: session.key,
        name: session.name,
        url: session.url,
        token: session.token,
      };
    },
    setTools(key: string, tools: readonly BridgeTool[]): void {
      const session = openSession(key);
      session.tools = [...tools];
      log('tools_updated', {
        key,
        name: session.name,
        count: session.tools.length,
        names: session.tools.map((t) => t.name),
      });
    },
    onBatch(handler: BatchHandler): void {
      batchHandler = handler;
    },
    deliverResults(key: string, results: readonly BridgeToolResult[]): void {
      const session = sessionsByKey.get(key);
      for (const result of results) {
        const call = session?.pending.get(result.callId);
        if (!session || !call) {
          // late delivery for a timed-out/closed call, or an unknown id: ignored
          log('delivery_ignored', { key, callId: result.callId });
          continue;
        }
        log('resolved', {
          key,
          callId: call.callId,
          piToolName: call.piToolName,
          isError: result.isError ?? false,
        });
        finishCall(session, call, {
          content: result.content as CallToolResult['content'],
          isError: result.isError ?? false,
        });
      }
    },
    newTurn(key: string): void {
      const session = sessionsByKey.get(key);
      if (!session) return;
      session.turn += 1;
      session.resolvedCache.clear();
      log('new_turn', { key, turn: session.turn });
    },
    isPending(key: string, callId: string): boolean {
      return sessionsByKey.get(key)?.pending.has(callId) ?? false;
    },
    releaseParked(key: string, reason: string): void {
      const session = sessionsByKey.get(key);
      if (!session) return;
      for (const call of [...session.pending.values()]) {
        log('released_parked', {
          key,
          callId: call.callId,
          piToolName: call.piToolName,
          reason,
        });
        finishCall(session, call, textResult(reason, true));
      }
      session.pending.clear();
      clearBatch(session);
      log('released_all_parked', { key, reason });
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const sessions = [...sessionsByKey.values()];
      let parked = 0;
      for (const session of sessions) {
        clearBatch(session);
        for (const call of [...session.pending.values()]) {
          parked += 1;
          log('closed_with_parked_call', {
            key: session.key,
            callId: call.callId,
            piToolName: call.piToolName,
          });
          finishCall(
            session,
            call,
            textResult('MCP bridge closed while the Pi tool was still parked', true)
          );
        }
        session.pending.clear();
      }
      sessionsByKey.clear();
      sessionsByName.clear();
      log('closed', { parked });
      // give the in-flight SSE responses a moment to flush before tearing down
      await new Promise((resolve) => setTimeout(resolve, 25));
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
