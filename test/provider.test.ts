// Unit tests for src/provider.ts (T5 slice C1): provider-mode `streamSimple`
// orchestration (ADR-0002/0003). The ACP side runs against the shared in-process
// fake ACP agent (test/helpers/fake-acp-agent.ts, AGENTS.md §4: no real
// vibe-acp); the MCP side is the REAL loopback bridge with a real MCP client
// playing Vibe's role (parallel tool calls arrive as one batch, ADR-0006).
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as acp from '@agentclientprotocol/sdk';
import {
  createAssistantMessageEventStream,
  normalizeContext,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type Tool,
  type ToolResultMessage,
  type UserMessage,
} from '@earendil-works/pi-ai';
import type { BridgeConfig } from '../src/config.ts';
import { AcpClientError, QUOTA_ERROR_PREFIX, AUTH_ERROR_HINT } from '../src/acp-client.ts';
import { createMcpBridge, type CreateMcpBridgeOptions, type McpBridge } from '../src/mcp-bridge.ts';
import { MistralProvider } from '../src/provider.ts';
import { HISTORY_PREAMBLE, PROVIDER_TOOL_DIRECTIVE, renderTranscript } from '../src/transcript.ts';
import {
  PROMPT_RESPONSE_USAGE,
  TOOL_CALL_META_TOOL_NAME,
  VIBE_ENV,
  VIBE_RATE_LIMIT_ERROR_CODE,
} from '../src/vibe-protocol.ts';
import {
  makeFakeSpawn,
  sendUpdate,
  type FakeBehavior,
  type FakeSpawnHarness,
  type PromptScript,
} from './helpers/fake-acp-agent.ts';

const CWD = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-provider-cwd-'));
const LOG_DIR = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-provider-logs-'));

const CONFIG: BridgeConfig = {
  vibeAcpPath: 'vibe-acp',
  providerName: 'mistral-bridge',
  askVibe: { enabled: false, defaultMode: 'ask', autoApprove: false },
  debug: false,
  processIdleTimeoutMs: 600_000,
  toolPreTimeoutMs: 1_500,
  abortWatchdogMs: 5_000,
  discoveryTimeoutMs: 30_000,
  startupDiscoveryTimeoutMs: 30_000,
  modelRefreshIntervalMs: 600_000,
};

// The Pi model registered from the discovered API id; the alias is the
// volatile `value` of the `model` config option (ADR-0005/0007). Tests may use
// model literals freely (AGENTS.md §9).
const MODEL: Model<Api> = {
  id: 'devstral-small-latest',
  name: 'Devstral Small',
  api: 'mistral-bridge-acp',
  provider: 'mistral-bridge',
  baseUrl: 'vibe-acp',
  input: ['text'],
  reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
};

const ALIAS_BY_API_ID = new Map([
  ['devstral-small-latest', 'devstral-small'],
  ['mistral-medium-3.5', 'mistral-medium-3.5'],
]);

/** A second Pi model routing to a different Vibe alias (pool key, ADR-0007). */
const MODEL2: Model<Api> = {
  ...MODEL,
  id: 'mistral-medium-3.5',
  name: 'Mistral Medium 3.5',
};

const TOOLS: Tool[] = [
  {
    name: 'echo',
    description: 'Echo text back',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
];

const SYSTEM_PROMPT = 'You are a helpful assistant.';

/** Captured result of a parked MCP call. */
interface ParkedResult {
  isError: boolean | undefined;
  text: string | undefined;
}

/** A second Pi tool so a batch can contain two different parked calls. */
const READ_TOOL: Tool = {
  name: 'read',
  description: 'Read a file',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};

/** The timing fields omp's host reads from a delivered assistant message. */
type TimedMessage = AssistantMessage & { duration?: number; ttft?: number };

const ts = 1_700_000_000_000;

function user(content: UserMessage['content']): UserMessage {
  return { role: 'user', content, timestamp: ts };
}

function toolResult(toolCallId: string, toolName: string, text: string): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId,
    toolName,
    content: [{ type: 'text', text }],
    isError: false,
    timestamp: ts,
  };
}

/** A synthetic assistant message for the rebuild transcript (tests may use model literals, AGENTS.md §9). */
function assistant(content: AssistantMessage['content']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: MODEL.api,
    provider: MODEL.provider,
    model: MODEL.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: ts,
  };
}

function contextOf(messages: Message[], tools: Tool[] = TOOLS) {
  return normalizeContext({ systemPrompt: SYSTEM_PROMPT, messages, tools });
}

// ------------------------------------------------------------------- harness

interface ProviderHarness {
  provider: MistralProvider;
  fake: FakeSpawnHarness;
  anomalies: string[];
  bridge: () => McpBridge;
  bridgeCount: () => number;
  /** Batches the bridge handed to the provider's batch handler so far. */
  batchCount: () => number;
  mcpClient: () => Promise<Client>;
  prompts: () => Array<{ method: string; params: any }>;
  sessionNews: () => number;
}

const bridges: McpBridge[] = [];
const clients: Client[] = [];

afterEach(async () => {
  vi.useRealTimers(); // a timed-out test must not leak fake timers into the next one
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const bridge of bridges.splice(0)) await bridge.close().catch(() => {});
});

function makeProvider(
  behavior: FakeBehavior = {},
  configOverrides: Partial<BridgeConfig> = {}
): ProviderHarness {
  const fake = makeFakeSpawn(behavior);
  const anomalies: string[] = [];
  let bridge: McpBridge | null = null;
  let bridgeCount = 0;
  let batchCount = 0;
  const clientsByUrl = new Map<string, Client>();
  const provider = new MistralProvider({
    config: { ...CONFIG, ...configOverrides },
    cwd: CWD,
    aliasByApiId: ALIAS_BY_API_ID,
    spawnChild: fake.spawnChild,
    onAnomaly: (message) => anomalies.push(message),
    logDir: LOG_DIR,
    createBridge: async (options: CreateMcpBridgeOptions) => {
      bridgeCount += 1;
      const created = await createMcpBridge({ batchWindowMs: 30, ...options });
      const registerBatchHandler = created.onBatch.bind(created);
      created.onBatch = (handler) =>
        registerBatchHandler((key, calls) => {
          batchCount += 1;
          handler(key, calls);
        });
      bridge = created;
      bridges.push(created);
      return created;
    },
  });
  return {
    provider,
    fake,
    anomalies,
    bridge: () => {
      if (!bridge) throw new Error('bridge not created yet');
      return bridge;
    },
    bridgeCount: () => bridgeCount,
    batchCount: () => batchCount,
    mcpClient: async () => {
      // Play Vibe: talk to the bridge endpoint of the most recent
      // `session/new` (each Pi session gets its own URL + token).
      const entries = fake.agents
        .flatMap((a) => a.recorded)
        .filter((r) => r.method === 'session/new')
        .flatMap((r) => {
          // the fake records `params` as `any`; narrow instead of casting
          const servers: unknown = r.params?.mcpServers;
          return Array.isArray(servers) ? servers : [];
        });
      const entry = entries.at(-1);
      if (!entry) throw new Error('no bridge mcpServers entry in session/new yet');
      let client = clientsByUrl.get(entry.url);
      if (!client) {
        const transport = new StreamableHTTPClientTransport(new URL(entry.url), {
          requestInit: { headers: { Authorization: entry.headers[0]?.value ?? '' } },
        });
        client = new Client({ name: 'fake-vibe-mcp', version: '0.0.0' }, { capabilities: {} });
        await client.connect(transport);
        clientsByUrl.set(entry.url, client);
        clients.push(client);
      }
      return client;
    },
    prompts: () =>
      fake.agents.flatMap((a) => a.recorded).filter((r) => r.method === 'session/prompt'),
    sessionNews: () =>
      fake.agents.reduce(
        (n, a) => n + a.recorded.filter((r) => r.method === 'session/new').length,
        0
      ),
  };
}

async function waitFor(cond: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await sleep(5);
  }
}

async function collectStream(
  stream: AssistantMessageEventStream
): Promise<{ types: string[]; events: AssistantMessageEvent[]; message: AssistantMessage }> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return { types: events.map((e) => e.type), events, message: await stream.result() };
}

/** A plain text turn: thinking + two text chunks + usage, then end_turn. */
const textTurnScript: PromptScript = async (params, agent) => {
  const sessionId = params.sessionId;
  await sendUpdate(agent, sessionId, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'let me think' },
  });
  await sendUpdate(agent, sessionId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Hello' },
  });
  await sendUpdate(agent, sessionId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: ' world' },
  });
  await sendUpdate(agent, sessionId, {
    sessionUpdate: 'usage_update',
    used: 100,
    size: 200_000,
    cost: { amount: 0.001, currency: 'USD' },
    _meta: { promptTokens: 80, completionTokens: 20, cachedTokens: 5, totalTokens: 100, steps: 2 },
  });
  return {
    stopReason: 'end_turn',
    [PROMPT_RESPONSE_USAGE]: {
      totalTokens: 100,
      inputTokens: 80,
      outputTokens: 20,
      cachedReadTokens: 5,
    },
  };
};

/** Emits one bridge tool call update (the ACP-side view of a Pi tool call). */
async function sendToolCallUpdate(
  agent: acp.AgentContext,
  sessionId: string,
  toolCallId: string,
  args: unknown
): Promise<void> {
  await sendUpdate(agent, sessionId, {
    sessionUpdate: 'tool_call',
    toolCallId,
    title: 'mcp_pi.pi__echo',
    status: 'in_progress',
    rawInput: args,
    _meta: { [TOOL_CALL_META_TOOL_NAME]: 'mcp_pi.pi__echo', effect_kind: 'tool' },
  });
}

// --------------------------------------------------------------------- tests

describe('MistralProvider.streamSimple: text turn + delta reuse (ADR-0003)', () => {
  it('rebuilds on first call (system prompt + transcript), streams text/thinking, reports usage with cost 0, then reuses the ACP session for a delta', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      // --- first turn: rebuild ---
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);

      expect(first.types).toEqual([
        'start',
        'thinking_start',
        'thinking_delta',
        'thinking_end',
        'text_start',
        'text_delta',
        'text_delta',
        'text_end',
        'done',
      ]);
      expect(first.message.stopReason).toBe('stop');
      expect(first.message.content).toEqual([
        { type: 'thinking', thinking: 'let me think' },
        { type: 'text', text: 'Hello world' },
      ]);
      // usage from the ACP side: Vibe's promptTokens include cached reads, so
      // Pi's input is the uncached remainder; cost forced to 0 (ADR-0003)
      expect(first.message.usage).toEqual({
        input: 75,
        output: 20,
        cacheRead: 5,
        cacheWrite: 0,
        totalTokens: 100,
        contextTokens: 100,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      });
      // omp computes its tok/s readout from `duration` (and TTFT from
      // `ttft`); both must be present on the delivered message.
      expect(first.message).toHaveProperty('duration');
      expect(first.message).toHaveProperty('ttft');
      expect((first.message as TimedMessage).duration).toBeGreaterThanOrEqual(0);
      expect((first.message as TimedMessage).ttft).toBeGreaterThanOrEqual(0);

      // one ACP session, spawned with the model alias from the alias map
      expect(h.sessionNews()).toBe(1);
      expect(h.fake.spawns[0].env[VIBE_ENV.ACTIVE_MODEL]).toBe('devstral-small');
      const prompt1 = h.prompts()[0].params;
      expect(prompt1.prompt).toHaveLength(1);
      expect(prompt1.prompt[0].type).toBe('text');
      // rebuild prompt = system prompt + rendered transcript (ADR-0003)
      expect(prompt1.prompt[0].text).toContain(SYSTEM_PROMPT);
      expect(prompt1.prompt[0].text).toContain('[user]\nhi');

      // Pi tools were pushed into the bridge before the prompt
      const client = await h.mcpClient();
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(['pi__echo']);

      // --- second turn: delta on the SAME ACP session ---
      const assistant1 = first.message;
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('hi'), assistant1, user('again')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.types).toEqual([
        'start',
        'thinking_start',
        'thinking_delta',
        'thinking_end',
        'text_start',
        'text_delta',
        'text_delta',
        'text_end',
        'done',
      ]);
      expect(second.message.stopReason).toBe('stop');
      // still one ACP session, but a second prompt carrying the directive + ONLY the new message
      expect(h.sessionNews()).toBe(1);
      expect(h.prompts()).toHaveLength(2);
      expect(h.prompts()[1].params.prompt[0].text).toBe(`${PROVIDER_TOOL_DIRECTIVE}\n\nagain`);
    } finally {
      await h.provider.dispose();
    }
  });

  it('rebuild prompt = system prompt + HISTORY_PREAMBLE + transcript (log framed as history); a delta turn carries no preamble', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      // a history that already contains a tool call and its result, so the
      // transcript has the past tool-call / tool-result records that the
      // model must not imitate as text (ADR-0010)
      const messages: Message[] = [
        user('hi'),
        assistant([
          { type: 'text', text: 'let me check' },
          { type: 'toolCall', id: 'call-1', name: 'echo', arguments: { text: 'ping' } },
        ]),
        toolResult('call-1', 'echo', 'ping'),
        user('what next'),
      ];
      const stream1 = h.provider.streamSimple(MODEL, contextOf(messages), { sessionId: 'pi-1' });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('stop');
      expect(h.prompts()).toHaveLength(1);
      const text1 = h.prompts()[0].params.prompt[0].text as string;
      // (a) the rebuild prompt carries the history preamble
      expect(text1).toContain(HISTORY_PREAMBLE);
      // (b) exactly after the system prompt and before the first [user] line
      expect(text1).toBe(
        `${SYSTEM_PROMPT}\n\n${PROVIDER_TOOL_DIRECTIVE}\n\n${HISTORY_PREAMBLE}\n\n${renderTranscript(messages)}`
      );
      expect(text1.indexOf(SYSTEM_PROMPT)).toBeLessThan(text1.indexOf(HISTORY_PREAMBLE));
      expect(text1.indexOf(HISTORY_PREAMBLE)).toBeLessThan(text1.indexOf('[user]\n'));
      // the transcript itself carries the delimited past-tool records — and
      // never the old `[tool pi__…]` shape the model imitated as text in a
      // real run (ADR-0010)
      expect(text1).toContain(
        '--- past tool call pi__echo ---\n{"text":"ping"}\n--- end past tool call ---'
      );
      expect(text1).toContain(
        '--- past tool result pi__echo (call-1) ---\nping\n--- end past tool result ---'
      );
      expect(text1).not.toContain('[tool pi__');

      // (c) a delta turn's prompt is only the new message — no preamble
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([...messages, first.message, user('more')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(h.prompts()).toHaveLength(2);
      const text2 = h.prompts()[1].params.prompt[0].text as string;
      expect(text2).toBe(`${PROVIDER_TOOL_DIRECTIVE}\n\nmore`);
      expect(text2).not.toContain(HISTORY_PREAMBLE);
    } finally {
      await h.provider.dispose();
    }
  });

  it('rebuild with an EMPTY system prompt sends exactly HISTORY_PREAMBLE + transcript (preamble first, no leading blank lines)', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const messages: Message[] = [
        user('hi'),
        assistant([
          { type: 'text', text: 'let me check' },
          { type: 'toolCall', id: 'call-1', name: 'echo', arguments: { text: 'ping' } },
        ]),
        toolResult('call-1', 'echo', 'ping'),
        user('what next'),
      ];
      // contextOf hard-codes SYSTEM_PROMPT; the provider reads the prompt via
      // getCurrentSystemPrompt(context.messages), which is '' for an empty one
      // (src/provider.ts ~553 takes the empty branch on a falsy prompt)
      const stream1 = h.provider.streamSimple(
        MODEL,
        normalizeContext({ systemPrompt: '', messages, tools: TOOLS }),
        { sessionId: 'pi-1' }
      );
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('stop');
      expect(h.prompts()).toHaveLength(1);
      const text1 = h.prompts()[0].params.prompt[0].text as string;
      // exactly the directive + preamble + transcript: no system prompt
      expect(text1).toBe(
        `${PROVIDER_TOOL_DIRECTIVE}\n\n${HISTORY_PREAMBLE}\n\n${renderTranscript(messages)}`
      );
      expect(text1.startsWith(`${PROVIDER_TOOL_DIRECTIVE}\n\n${HISTORY_PREAMBLE}`)).toBe(true);
      expect(text1).not.toContain(SYSTEM_PROMPT);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: tool turn (park/resume, ADR-0002)', () => {
  it('parks the MCP batch as Pi toolCalls (stopReason toolUse, ACP prompt stays open), delivers toolResults on the next call and streams the continuation on the same ACP session', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Calling tool' },
        });
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        // Vibe's role: call the bridge MCP tool; the HTTP call parks until the
        // provider delivers the Pi tool result on the next streamSimple call
        const client = await h.mcpClient();
        const pending = client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
        const result = (await pending) as { content: Array<{ type: string; text?: string }> };
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'effect-1',
          status: 'completed',
          rawOutput: { type: 'success', content: result.content },
        });
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'done after tool' },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('run the tool')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);

      // the batch became one Pi toolCall block; the stream ended with toolUse
      // while the ACP prompt stayed parked
      expect(first.types).toEqual([
        'start',
        'text_start',
        'text_delta',
        'text_end',
        'toolcall_start',
        'toolcall_end',
        'done',
      ]);
      expect(first.message.stopReason).toBe('toolUse');
      expect((first.message as TimedMessage).duration).toBeGreaterThanOrEqual(0);
      const toolCalls = first.message.content.filter((b) => b.type === 'toolCall');
      expect(toolCalls).toHaveLength(1);
      const call = toolCalls[0];
      if (call.type !== 'toolCall') throw new Error('unreachable');
      // bridge callId as the tool-call id, Pi tool name without the pi__ prefix, parsed args
      expect(call.id).toMatch(/^[0-9a-f]{64}$/);
      expect(call.name).toBe('echo');
      expect(call.arguments).toEqual({ text: 'hi' });
      expect(h.prompts()).toHaveLength(1);

      // --- Pi executed the tool; next streamSimple delivers the toolResult ---
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([
          user('run the tool'),
          first.message,
          toolResult(call.id, 'echo', 'tool output'),
        ]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);

      expect(second.types).toEqual(['start', 'text_start', 'text_delta', 'text_end', 'done']);
      expect(second.message.stopReason).toBe('stop');
      expect((second.message as TimedMessage).duration).toBeGreaterThanOrEqual(0);
      expect((second.message as TimedMessage).ttft).toBeGreaterThanOrEqual(0);
      expect(second.message.content).toEqual([{ type: 'text', text: 'done after tool' }]);
      // continuation: NO new ACP session and NO new prompt — the parked one resumed
      expect(h.sessionNews()).toBe(1);
      expect(h.prompts()).toHaveLength(1);
    } finally {
      await h.provider.dispose();
    }
  });

  it('reports per-message usage deltas across a parked continuation (Vibe counters are session cumulative)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'usage_update',
          used: 100,
          size: 200_000,
          _meta: {
            promptTokens: 80,
            completionTokens: 20,
            cachedTokens: 5,
            totalTokens: 100,
            steps: 1,
          },
        });
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        await client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'usage_update',
          used: 150,
          size: 200_000,
          _meta: {
            promptTokens: 180,
            completionTokens: 40,
            cachedTokens: 10,
            totalTokens: 220,
            steps: 2,
          },
        });
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'done' },
        });
        return {
          stopReason: 'end_turn',
          [PROMPT_RESPONSE_USAGE]: {
            totalTokens: 220,
            inputTokens: 180,
            outputTokens: 40,
            cachedReadTokens: 10,
          },
        };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('run the tool')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');
      expect(first.message.usage).toMatchObject({
        input: 75,
        output: 20,
        cacheRead: 5,
        totalTokens: 100,
      });
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('expected a toolCall');
      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('run the tool'), first.message, toolResult(call.id, 'echo', 'hi')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(second.message.stopReason).toBe('stop');
      // The continuation reports only the second model step's delta, never
      // the whole ACP prompt's cumulative counters (which inflated tok/s).
      expect(second.message.usage).toMatchObject({
        input: 95,
        output: 20,
        cacheRead: 5,
        totalTokens: 120,
      });
    } finally {
      await h.provider.dispose();
    }
  });

  it('handles parallel tool calls in one batch (ADR-0006)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        await sendToolCallUpdate(agent, sessionId, 'effect-a', { text: 'a' });
        await sendToolCallUpdate(agent, sessionId, 'effect-b', { text: 'b' });
        const client = await h.mcpClient();
        const results = await Promise.all([
          client.callTool({ name: 'pi__echo', arguments: { text: 'a' } }),
          client.callTool({ name: 'pi__echo', arguments: { text: 'b' } }),
        ]);
        const texts = results.map(
          (r) => (r as { content: Array<{ text?: string }> }).content[0].text
        );
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `both done: ${texts.join(',')}` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('two tools')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');
      const calls = first.message.content.filter((b) => b.type === 'toolCall');
      expect(calls).toHaveLength(2);
      const ids = calls.map((c) => (c.type === 'toolCall' ? c.id : ''));
      expect(new Set(ids).size).toBe(2);
      expect(calls.map((c) => (c.type === 'toolCall' ? c.arguments : null))).toEqual([
        { text: 'a' },
        { text: 'b' },
      ]);

      // answer both in one continuation call
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([
          user('two tools'),
          first.message,
          toolResult(ids[0], 'echo', 'A'),
          toolResult(ids[1], 'echo', 'B'),
        ]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(second.message.content).toEqual([{ type: 'text', text: 'both done: A,B' }]);
      expect(h.sessionNews()).toBe(1);
      expect(h.prompts()).toHaveLength(1);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: late MCP call waves while a batch is parked (ADR-0002)', () => {
  /** A promise plus its resolver, to sequence the fake Vibe script against the test. */
  function gate(): { opened: Promise<void>; open: () => void } {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { opened, open };
  }

  const textOfResult = (r: unknown): string =>
    (r as { content: Array<{ text?: string }> }).content[0]?.text ?? '';

  it('queues a second wave that parks while batch A is with Pi and emits it as the next toolUse batch', async () => {
    const secondWave = gate();
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        await sendToolCallUpdate(agent, sessionId, 'effect-a', { text: 'a' });
        const client = await h.mcpClient();
        const a = client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
        // Vibe issues the next call of the same step after the batch window
        await secondWave.opened;
        await sendToolCallUpdate(agent, sessionId, 'effect-b', { text: 'b' });
        const b = client.callTool({ name: 'pi__echo', arguments: { text: 'b' } });
        const results = await Promise.all([a, b]);
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `both done: ${results.map(textOfResult).join(',')}` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('two waves')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');
      const callsA = first.message.content.filter((b) => b.type === 'toolCall');
      expect(callsA.map((c) => (c.type === 'toolCall' ? c.arguments : null))).toEqual([
        { text: 'a' },
      ]);
      const idA = callsA[0].type === 'toolCall' ? callsA[0].id : '';

      // the second wave reaches the provider while batch A is with Pi
      secondWave.open();
      await waitFor(() => h.batchCount() === 2, 'second-wave batch');
      expect(h.anomalies).toEqual([]);

      // delivering A's result surfaces B as the next batch on the new stream
      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('two waves'), first.message, toolResult(idA, 'echo', 'A')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(second.types).toEqual(['start', 'toolcall_start', 'toolcall_end', 'done']);
      expect(second.message.stopReason).toBe('toolUse');
      const callsB = second.message.content.filter((b) => b.type === 'toolCall');
      expect(callsB).toHaveLength(1);
      const callB = callsB[0];
      if (callB.type !== 'toolCall') throw new Error('unreachable');
      expect(callB.name).toBe('echo');
      expect(callB.arguments).toEqual({ text: 'b' });
      expect(callB.id).not.toBe(idA);

      // answering B lets the parked prompt finish; Vibe got both results
      const third = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([
            user('two waves'),
            first.message,
            toolResult(idA, 'echo', 'A'),
            second.message,
            toolResult(callB.id, 'echo', 'B'),
          ]),
          { sessionId: 'pi-1' }
        )
      );
      expect(third.message.stopReason).toBe('stop');
      expect(third.message.content).toEqual([{ type: 'text', text: 'both done: A,B' }]);
      expect(h.sessionNews()).toBe(1);
      expect(h.prompts()).toHaveLength(1);
      expect(h.anomalies).toEqual([]);
    } finally {
      await h.provider.dispose();
    }
  });

  it('does not emit a queued late call the bridge already timed out; the turn continues normally', async () => {
    const secondWave = gate();
    const finish = gate();
    let timedOut: boolean[] | null = null;
    const h = makeProvider(
      {
        promptScript: async (params, agent) => {
          const sessionId = params.sessionId;
          const client = await h.mcpClient();
          const a = client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
          await secondWave.opened;
          const b = client.callTool({ name: 'pi__echo', arguments: { text: 'b' } });
          // Pi is slower than the pre-emptive timeout: both calls time out
          const results = await Promise.all([a, b]);
          timedOut = results.map((r) => (r as { isError?: boolean }).isError === true);
          await finish.opened;
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'after the timeouts' },
          });
          return { stopReason: 'end_turn' };
        },
      },
      { toolPreTimeoutMs: 300 }
    );
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('slow tools')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');
      const callA = first.message.content.find((b) => b.type === 'toolCall');
      if (callA?.type !== 'toolCall') throw new Error('no toolCall for A');

      secondWave.open();
      await waitFor(() => h.batchCount() === 2, 'second-wave batch');
      expect(h.anomalies).toEqual([]);
      await waitFor(() => timedOut !== null, 'both calls timed out');
      expect(timedOut).toEqual([true, true]);

      // Pi finally answers A: the timed-out late call B must not reach Pi
      const deliverResults = vi.spyOn(h.bridge(), 'deliverResults');
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('slow tools'), first.message, toolResult(callA.id, 'echo', 'A')]),
        { sessionId: 'pi-1' }
      );
      await waitFor(() => deliverResults.mock.calls.length === 1, 'continue branch delivered');
      finish.open();
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(second.message.content).toEqual([{ type: 'text', text: 'after the timeouts' }]);
      expect(h.sessionNews()).toBe(1);
      expect(h.prompts()).toHaveLength(1);
    } finally {
      await h.provider.dispose();
    }
  });

  it('steering while a late call is queued: the queued call is released with the abandon error and never reaches the new stream (pin)', async () => {
    const lateWave = gate();
    let lateResult: { isError: boolean | undefined; text: string } | null = null;
    const h = makeProvider({
      promptScript: async (_params, _agent, fake) => {
        // only the FIRST prompt parks; the steering rebuild prompt answers at once
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        const client = await h.mcpClient();
        const a = client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
        await lateWave.opened;
        const b = (await client.callTool({ name: 'pi__echo', arguments: { text: 'b' } })) as {
          isError?: boolean;
          content: Array<{ text?: string }>;
        };
        lateResult = { isError: b.isError, text: textOfResult(b) };
        await a;
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('two waves')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');

      // B is queued on the parked prompt while batch A is with Pi
      lateWave.open();
      await waitFor(() => h.batchCount() === 2, 'late batch queued');
      expect(h.anomalies).toEqual([]);

      // steering instead of A's result: the rebuild abandons the parked prompt
      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('two waves'), first.message, user('forget it, do something else')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(second.message.stopReason).toBe('stop');
      // the queued call died with the old LiveTurn: nothing of it is emitted
      expect(second.types).not.toContain('toolcall_start');
      expect(second.message.content).toEqual([]);
      await waitFor(() => lateResult !== null, 'late call released');
      expect(lateResult).toEqual({
        isError: true,
        text: 'turn abandoned: steering or model switch (ADR-0003)',
      });
      expect(h.sessionNews()).toBe(2);
    } finally {
      await h.provider.dispose();
    }
  });

  it('emits only the still-pending call of a mixed late wave: a timed-out B is skipped, a pending C is emitted (pin)', async () => {
    const gateB = gate();
    const gateC = gate();
    const finish = gate();
    let bTimedOut = false;
    const h = makeProvider(
      {
        promptScript: async (params, agent) => {
          const client = await h.mcpClient();
          const a = client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
          await gateB.opened;
          const b = client.callTool({ name: 'pi__echo', arguments: { text: 'b' } }).then((r) => {
            bTimedOut = (r as { isError?: boolean }).isError === true;
          });
          await b;
          await gateC.opened;
          const c = client.callTool({ name: 'pi__echo', arguments: { text: 'c' } });
          await finish.opened;
          await Promise.all([a, c]);
          await sendUpdate(agent, params.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'mixed wave done' },
          });
          return { stopReason: 'end_turn' };
        },
      },
      { toolPreTimeoutMs: 300 }
    );
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('mixed')]), { sessionId: 'pi-1' })
      );
      const callA = first.message.content.find((b) => b.type === 'toolCall');
      if (callA?.type !== 'toolCall') throw new Error('no toolCall for A');

      gateB.open();
      await waitFor(() => h.batchCount() === 2, 'B queued');
      await waitFor(() => bTimedOut, 'B timed out');
      gateC.open();
      await waitFor(() => h.batchCount() === 3, 'C queued');
      expect(h.anomalies).toEqual([]);

      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('mixed'), first.message, toolResult(callA.id, 'echo', 'A')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(second.message.stopReason).toBe('toolUse');
      const emitted = second.message.content.filter((b) => b.type === 'toolCall');
      expect(emitted.map((c) => (c.type === 'toolCall' ? c.arguments : null))).toEqual([
        { text: 'c' },
      ]);
      finish.open();
    } finally {
      await h.provider.dispose();
    }
  });

  it('emits two late waves that parked before Pi answered A as ONE batch, in arrival order (pin)', async () => {
    const gateB = gate();
    const gateC = gate();
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const client = await h.mcpClient();
        const a = client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
        await gateB.opened;
        const b = client.callTool({ name: 'pi__echo', arguments: { text: 'b' } });
        await gateC.opened;
        const c = client.callTool({ name: 'pi__echo', arguments: { text: 'c' } });
        const results = await Promise.all([a, b, c]);
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `all done: ${results.map(textOfResult).join(',')}` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('three waves')]), { sessionId: 'pi-1' })
      );
      const callA = first.message.content.find((b) => b.type === 'toolCall');
      if (callA?.type !== 'toolCall') throw new Error('no toolCall for A');

      gateB.open();
      await waitFor(() => h.batchCount() === 2, 'B queued');
      gateC.open();
      await waitFor(() => h.batchCount() === 3, 'C queued');
      expect(h.anomalies).toEqual([]);

      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('three waves'), first.message, toolResult(callA.id, 'echo', 'A')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(second.types).toEqual([
        'start',
        'toolcall_start',
        'toolcall_end',
        'toolcall_start',
        'toolcall_end',
        'done',
      ]);
      const batch = second.message.content.filter((b) => b.type === 'toolCall');
      expect(batch.map((c) => (c.type === 'toolCall' ? c.arguments : null))).toEqual([
        { text: 'b' },
        { text: 'c' },
      ]);
      const [callB, callC] = batch;
      if (callB.type !== 'toolCall' || callC.type !== 'toolCall') throw new Error('unreachable');

      const third = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([
            user('three waves'),
            first.message,
            toolResult(callA.id, 'echo', 'A'),
            second.message,
            toolResult(callB.id, 'echo', 'B'),
            toolResult(callC.id, 'echo', 'C'),
          ]),
          { sessionId: 'pi-1' }
        )
      );
      expect(third.message.content).toEqual([{ type: 'text', text: 'all done: A,B,C' }]);
      expect(h.prompts()).toHaveLength(1);
    } finally {
      await h.provider.dispose();
    }
  });

  it('refuses to emit a batch on an ended stream: reports an anomaly and leaves the delivered turn untouched (defensive invariant, reached through a cast)', async () => {
    const h = makeProvider({
      promptScript: async () => {
        const client = await h.mcpClient();
        await client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('park')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');

      // no public path hands emitBatch an ended turn (onBatch and the continue
      // branch both pass an open one), so the private guard is called directly
      const internals = h.provider as unknown as {
        live: Map<string, { current: { ended: boolean; message: AssistantMessage } }>;
        emitBatch(live: unknown, calls: unknown): void;
      };
      const [live] = [...internals.live.values()];
      expect(live.current.ended).toBe(true);
      const before = JSON.stringify(live.current.message);
      internals.emitBatch(live, [{ callId: 'x', piToolName: 'echo', args: {} }]);
      expect(h.anomalies).toEqual(['emitBatch on an ended stream — dropped']);
      expect(JSON.stringify(live.current.message)).toBe(before);
    } finally {
      await h.provider.dispose();
    }
  });

  it('attributes a late wave to its own Pi session even while another session is parked (per-session endpoints)', async () => {
    const lateWave = gate();
    let promptCount = 0;
    const h = makeProvider({
      promptScript: async (params) => {
        promptCount += 1;
        const client = await h.mcpClient();
        const calls = [
          client.callTool({ name: 'pi__echo', arguments: { text: `parked-${promptCount}` } }),
        ];
        if (params.sessionId === 'sess-1') {
          await lateWave.opened;
          calls.push(client.callTool({ name: 'pi__echo', arguments: { text: 'late' } }));
        }
        await Promise.all(calls);
        return { stopReason: 'end_turn' };
      },
    });
    try {
      // both Pi sessions park their first batch; the late wave belongs to
      // session one through its own endpoint, not to a guessed prompt
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('one')]), { sessionId: 'pi-1' })
      );
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('two')]), { sessionId: 'pi-2' })
      );
      expect(first.message.stopReason).toBe('toolUse');
      expect(second.message.stopReason).toBe('toolUse');

      lateWave.open();
      await waitFor(() => h.batchCount() === 3, 'late batch');

      // answering session one's first call emits its late wave as the next
      // toolUse batch on the same stream
      const callA = first.message.content.find((b) => b.type === 'toolCall');
      if (callA?.type !== 'toolCall') throw new Error('expected a toolCall');
      const third = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('one'), first.message, toolResult(callA.id, 'echo', 'A')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(third.message.stopReason).toBe('toolUse');
      const late = third.message.content.find((b) => b.type === 'toolCall');
      if (late?.type !== 'toolCall') throw new Error('expected the late toolCall');
      expect(late.name).toBe('echo');
      expect(late.arguments).toEqual({ text: 'late' });

      // finish both sessions: the parked prompts resume on their own batches
      const fourth = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([
            user('one'),
            first.message,
            toolResult(callA.id, 'echo', 'A'),
            third.message,
            toolResult(late.id, 'echo', 'L'),
          ]),
          { sessionId: 'pi-1' }
        )
      );
      expect(fourth.message.stopReason).toBe('stop');
      const callTwo = second.message.content.find((b) => b.type === 'toolCall');
      if (callTwo?.type !== 'toolCall') throw new Error('expected session two toolCall');
      const fifth = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('two'), second.message, toolResult(callTwo.id, 'echo', 'T')]),
          { sessionId: 'pi-2' }
        )
      );
      expect(fifth.message.stopReason).toBe('stop');
      expect(h.anomalies).toEqual([]);
    } finally {
      await h.provider.dispose();
    }
  });

  it('routes a concurrent session batch to its own ACP session: no turn receives a foreign toolCall', async () => {
    const gateOne = gate();
    let callTimedOut: boolean | null = null;
    let promptCount = 0;
    const h = makeProvider(
      {
        promptScript: async (params, agent) => {
          promptCount += 1;
          if (promptCount === 1) {
            await gateOne.opened; // session one: a running prompt, no tool calls
            return { stopReason: 'end_turn' };
          }
          const client = await h.mcpClient();
          const result = await client.callTool({
            name: 'pi__echo',
            arguments: { text: 'from two' },
          });
          callTimedOut = result.isError === true;
          await sendUpdate(agent, params.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'two done' },
          });
          return { stopReason: 'end_turn' };
        },
      },
      { toolPreTimeoutMs: 300 }
    );
    try {
      // two Pi sessions on the same provider (e.g. a main session plus an omp
      // subagent): both ACP prompts run concurrently when the batch fires
      const eventsOne: AssistantMessageEvent[] = [];
      const one = (async () => {
        const stream = h.provider.streamSimple(MODEL, contextOf([user('one')]), {
          sessionId: 'pi-1',
        });
        for await (const event of stream) eventsOne.push(event);
        return stream.result();
      })();
      await waitFor(() => h.prompts().length === 1, 'prompt one started');
      const two = collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('two')]), { sessionId: 'pi-2' })
      );
      await waitFor(() => h.batchCount() === 1, 'batch fired');
      expect(h.anomalies).toEqual([]);
      const messageTwo = await two;
      expect(callTimedOut).toBeNull(); // still parked: answered by Pi, not the timeout
      expect(messageTwo.message.stopReason).toBe('toolUse');
      const callTwo = messageTwo.message.content.find((b) => b.type === 'toolCall');
      if (callTwo?.type !== 'toolCall') throw new Error('expected session two toolCall');
      expect(callTwo.name).toBe('echo');
      expect(callTwo.arguments).toEqual({ text: 'from two' });

      // Pi answers: the continuation resumes session two's own parked prompt
      const three = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('two'), messageTwo.message, toolResult(callTwo.id, 'echo', 'ok')]),
          { sessionId: 'pi-2' }
        )
      );
      expect(callTimedOut).toBe(false);
      expect(three.message.stopReason).toBe('stop');
      expect(three.message.content).toEqual([{ type: 'text', text: 'two done' }]);
      gateOne.open();
      const messageOne = await one;
      expect(messageOne.stopReason).toBe('stop');
      expect(messageOne.content).toEqual([]);
      expect(eventsOne.filter((e) => e.type.startsWith('toolcall'))).toEqual([]);
    } finally {
      await h.provider.dispose();
    }
  });

  it('attributes a batch to the single running prompt while another prompt is parked on a batch (concurrent session flow)', async () => {
    let promptCount = 0;
    const h = makeProvider(
      {
        promptScript: async (params, agent) => {
          promptCount += 1;
          if (promptCount === 1) {
            // session one parks on batch A and waits for its results
            const client = await h.mcpClient();
            await client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
            return { stopReason: 'end_turn' };
          }
          // session two runs while one is parked (the omp subagent flow)
          const client = await h.mcpClient();
          await client.callTool({ name: 'pi__echo', arguments: { text: 'from two' } });
          await sendUpdate(agent, params.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'two done' },
          });
          return { stopReason: 'end_turn' };
        },
      },
      { toolPreTimeoutMs: 300 }
    );
    try {
      const one = collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('one')]), { sessionId: 'pi-1' })
      );
      const messageOne = await one;
      expect(messageOne.message.stopReason).toBe('toolUse'); // parked on batch A
      const two = collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('two')]), { sessionId: 'pi-2' })
      );
      const messageTwo = await two;
      // the batch belongs to the one running prompt, not the parked one
      expect(messageTwo.message.stopReason).toBe('toolUse');
      const toolCalls = messageTwo.message.content.filter((b) => b.type === 'toolCall');
      expect(toolCalls).toHaveLength(1);
      const call = toolCalls[0];
      if (call.type !== 'toolCall') throw new Error('unreachable');
      expect(call.name).toBe('echo');
      expect(call.arguments).toEqual({ text: 'from two' });
      expect(h.anomalies).toEqual([]);
    } finally {
      await h.provider.dispose();
    }
  });

  it('a concurrent tool-less completion (title generator) must not clear another Pi session’s tools', async () => {
    const mainPrompt = gate();
    const h = makeProvider({
      promptScript: async (_params, _agent, fake) => {
        // the main session's prompt parks here while the title completion runs
        if (fake.promptCount === 1) await mainPrompt.opened;
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const mainStream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
      });
      await waitFor(() => h.prompts().length === 1, 'main prompt');
      const client = await h.mcpClient();
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['pi__echo']);

      // an auxiliary completion without tools, on its own Pi session (the
      // omp title generator goes through the same provider instance)
      const title = await collectStream(
        h.provider.streamSimple(
          MODEL,
          normalizeContext({ systemPrompt: 'title', messages: [user('title me')] }),
          { sessionId: 'title-1' }
        )
      );
      expect(title.message.stopReason).toBe('stop');

      // the main session's endpoint still serves its tools
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['pi__echo']);

      mainPrompt.open();
      await collectStream(mainStream);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: divergence and abort rebuild (ADR-0003)', () => {
  it('rebuilds with the full transcript when the history diverges from the sent prefix', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(h.sessionNews()).toBe(1);

      // the first user message was edited → prefix digest mismatch → rebuild
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('hello edited'), first.message, user('again')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2); // fresh ACP session
      expect(h.prompts()).toHaveLength(2);
      const prompt2 = h.prompts()[1].params.prompt[0].text as string;
      expect(prompt2).toContain('[user]\nhello edited');
      expect(prompt2).toContain('[user]\nagain');
      expect(prompt2).toContain(SYSTEM_PROMPT);
    } finally {
      await h.provider.dispose();
    }
  });

  it('abort mid-turn: the aborted message keeps the partial content streamed before the abort', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'partial answer' },
        });
        // hang until session/cancel resolves the prompt as cancelled
        return new Promise((resolve) => {
          h.fake.behavior.onCancel = () => resolve({ stopReason: 'cancelled' });
        });
      },
    });
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('long turn')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      const events: AssistantMessageEvent[] = [];
      const done = (async () => {
        for await (const event of stream) events.push(event);
        return stream.result();
      })();
      await waitFor(() => h.prompts().length === 1, 'prompt start');
      await waitFor(
        () => events.some((e) => e.type === 'text_delta' && e.delta === 'partial answer'),
        'partial text delivered'
      );
      controller.abort();
      const message = await done;
      expect(message.stopReason).toBe('aborted');
      expect(message.errorMessage).toBeTruthy();
      // the partial content streamed before the abort is preserved on the
      // aborted message, not replaced by a fresh empty one
      expect(message.content).toEqual([{ type: 'text', text: 'partial answer' }]);
    } finally {
      await h.provider.dispose();
    }
  });

  it('dispose() after a cancelled abort leaves the delivered message untouched (0.1.3 release review)', async () => {
    const h = makeProvider({
      promptScript: () =>
        new Promise((resolve) => {
          h.fake.behavior.onCancel = () => resolve({ stopReason: 'cancelled' });
        }),
    });
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('long turn')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      await waitFor(() => h.prompts().length === 1, 'prompt start');
      controller.abort();
      const { message } = await collectStream(stream);
      const delivered = message.errorMessage;
      expect(delivered).toBe('prompt was cancelled');

      await h.provider.dispose();
      expect(message.errorMessage).toBe(delivered);
    } finally {
      await h.provider.dispose();
    }
  });

  it('dispose() after an abort that ended via the watchdog failure path leaves the delivered message untouched (0.1.3 release review)', async () => {
    const h = makeProvider(
      {
        promptScript: () => new Promise(() => {}), // the agent never answers session/cancel
      },
      { abortWatchdogMs: 50 }
    );
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('long turn')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      await waitFor(() => h.prompts().length === 1, 'prompt start');
      controller.abort();
      const { message } = await collectStream(stream);
      expect(message.stopReason).toBe('aborted');
      const delivered = message.errorMessage;
      expect(delivered).toContain('session/cancel did not resolve');

      await h.provider.dispose();
      expect(message.errorMessage).toBe(delivered);
    } finally {
      await h.provider.dispose();
    }
  });

  it('abort: session/cancel + stopReason aborted, session dirty, next call rebuilds', async () => {
    const h = makeProvider({
      promptScript: () =>
        new Promise((resolve) => {
          // the prompt settles only when session/cancel arrives (fake answers cancelled)
          h.fake.behavior.onCancel = () => resolve({ stopReason: 'cancelled' });
        }),
    });
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('long turn')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      await waitFor(() => h.prompts().length === 1, 'prompt start');
      controller.abort();
      const result = await collectStream(stream);

      expect(result.types).toEqual(['start', 'error']);
      const errorEvent = result.events[1];
      if (errorEvent.type !== 'error') throw new Error('unreachable');
      expect(errorEvent.reason).toBe('aborted');
      expect(result.message.stopReason).toBe('aborted');
      expect(result.message.errorMessage).toBeTruthy();
      // the provider sent session/cancel to the ACP session
      const cancels = h.fake.agents[0].recorded.filter((r) => r.method === 'session/cancel');
      expect(cancels).toHaveLength(1);

      // the session is dirty → the next call rebuilds (new ACP session);
      // the fake answers the rebuilt prompt immediately
      h.fake.behavior.promptScript = async () => ({ stopReason: 'end_turn' });
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('long turn'), user('retry')]),
        {
          sessionId: 'pi-1',
        }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: error surfaces', () => {
  it('quota/429 errors carry the stable prefix (ADR-0002)', async () => {
    const h = makeProvider({
      promptScript: async () => {
        throw new acp.RequestError(-32000, 'HTTP 429: Mistral quota exceeded, retry later');
      },
    });
    try {
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' });
      const result = await collectStream(stream);
      expect(result.types).toEqual(['start', 'error']);
      const errorEvent = result.events[1];
      if (errorEvent.type !== 'error') throw new Error('unreachable');
      expect(errorEvent.reason).toBe('error');
      expect(result.message.stopReason).toBe('error');
      expect(result.message.errorMessage).toBeTruthy();
      expect(result.message.errorMessage!.startsWith(QUOTA_ERROR_PREFIX)).toBe(true);
    } finally {
      await h.provider.dispose();
    }
  });

  it('auth errors point at vibe-acp --setup (Vibe owns authentication, AGENTS.md §14)', async () => {
    const h = makeProvider({
      promptScript: async () => {
        throw acp.RequestError.authRequired('not signed in');
      },
    });
    try {
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' });
      const result = await collectStream(stream);
      expect(result.types).toEqual(['start', 'error']);
      expect(result.message.errorMessage).toContain(AUTH_ERROR_HINT);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: rate limit reported through onResponse (Vibe -31001)', () => {
  const rateLimitScript: PromptScript = async () => {
    throw new acp.RequestError(VIBE_RATE_LIMIT_ERROR_CODE, 'Slow down, please', {
      provider: 'mistral',
      model: 'devstral-small',
    });
  };

  /** Runs one turn; returns the outcome of the stream. */
  async function runTurn(
    h: ProviderHarness,
    onResponse: unknown,
    signal?: AbortSignal
  ): Promise<{ types: string[]; message: AssistantMessage }> {
    const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
      sessionId: 'pi-1',
      onResponse,
      signal,
    } as SimpleStreamOptions);
    const { types, message } = await collectStream(stream);
    return { types, message };
  }

  it('calls onResponse once with {status 429, headers {}} and the served model BEFORE the error event', async () => {
    const h = makeProvider({ promptScript: rateLimitScript });
    try {
      const order: string[] = [];
      const calls: unknown[][] = [];
      const onResponse = vi.fn((...args: unknown[]) => {
        calls.push(args);
        order.push('onResponse');
      });
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
        onResponse,
      });
      for await (const event of stream) order.push(event.type);
      const message = await stream.result();
      expect(order).toEqual(['start', 'onResponse', 'error']);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual([{ status: 429, headers: {} }, MODEL]);
      expect(message.stopReason).toBe('error');
      expect(message.errorMessage).toBe(`${QUOTA_ERROR_PREFIX}: Slow down, please`);
    } finally {
      await h.provider.dispose();
    }
  });

  it('also reports a regex-classified quota error (text path)', async () => {
    const h = makeProvider({
      promptScript: async () => {
        throw new acp.RequestError(-32000, 'HTTP 429: Mistral quota exceeded, retry later');
      },
    });
    try {
      const onResponse = vi.fn();
      await runTurn(h, onResponse);
      expect(onResponse).toHaveBeenCalledTimes(1);
    } finally {
      await h.provider.dispose();
    }
  });

  it('a throwing and a rejecting onResponse leave the stream outcome identical', async () => {
    const outcomes: Array<{
      types: string[];
      stopReason: string;
      errorMessage: string | undefined;
    }> = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      for (const onResponse of [
        undefined,
        (): void => {
          throw new Error('sync boom');
        },
        (): Promise<void> => Promise.reject(new Error('async boom')),
      ]) {
        const h = makeProvider({ promptScript: rateLimitScript });
        try {
          const { types, message } = await runTurn(h, onResponse);
          outcomes.push({
            types,
            stopReason: message.stopReason,
            errorMessage: message.errorMessage,
          });
        } finally {
          await h.provider.dispose();
        }
      }
      await sleep(20);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(outcomes[0]).toEqual({
      types: ['start', 'error'],
      stopReason: 'error',
      errorMessage: `${QUOTA_ERROR_PREFIX}: Slow down, please`,
    });
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(outcomes[2]).toEqual(outcomes[0]);
    expect(unhandled).toEqual([]);
  });

  it('does not call onResponse for auth errors, protocol errors, successful or aborted turns', async () => {
    const scripts: Array<[string, PromptScript]> = [
      [
        'auth',
        async () => {
          throw acp.RequestError.authRequired('not signed in');
        },
      ],
      [
        'protocol',
        async () => {
          throw new acp.RequestError(-32000, 'boom');
        },
      ],
      ['success', textTurnScript],
    ];
    for (const [label, promptScript] of scripts) {
      const h = makeProvider({ promptScript });
      try {
        const onResponse = vi.fn();
        await runTurn(h, onResponse);
        expect(onResponse, label).not.toHaveBeenCalled();
      } finally {
        await h.provider.dispose();
      }
    }

    // aborted turn: the prompt is cancelled, not failed
    const h = makeProvider({
      promptScript: () =>
        new Promise((resolve) => {
          h.fake.behavior.onCancel = () => resolve({ stopReason: 'cancelled' });
        }),
    });
    try {
      const onResponse = vi.fn();
      const controller = new AbortController();
      const done = runTurn(h, onResponse, controller.signal);
      await waitFor(() => h.prompts().length === 1, 'prompt start');
      controller.abort();
      const { message } = await done;
      expect(message.stopReason).toBe('aborted');
      expect(onResponse).not.toHaveBeenCalled();
    } finally {
      await h.provider.dispose();
    }
  });

  it('works without onResponse (undefined or not a function)', async () => {
    for (const onResponse of [undefined, 'nope', 42]) {
      const h = makeProvider({ promptScript: rateLimitScript });
      try {
        const { message } = await runTurn(h, onResponse);
        expect(message.stopReason).toBe('error');
        expect(message.errorMessage!.startsWith(QUOTA_ERROR_PREFIX)).toBe(true);
      } finally {
        await h.provider.dispose();
      }
    }
  });

  it('a never-resolving onResponse does not keep the stream open', async () => {
    const h = makeProvider({ promptScript: rateLimitScript });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const onResponse = vi.fn(() => new Promise<void>(() => {}));
      const pending = runTurn(h, onResponse);
      await vi.waitFor(() => expect(onResponse).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(5_000);
      const { message } = await pending;
      expect(message.stopReason).toBe('error');
      expect(message.errorMessage).toBe(`${QUOTA_ERROR_PREFIX}: Slow down, please`);
    } finally {
      vi.useRealTimers();
      await h.provider.dispose();
    }
  });

  it('reports a quota failure of the last-resort path (turn crashed before it started)', async () => {
    const h = makeProvider();
    try {
      const onResponse = vi.fn();
      // the pool cannot hand out a process: runTurn rejects before startTurn
      (h.provider as unknown as { ensureResources: () => Promise<void> }).ensureResources =
        async () => {
          throw new AcpClientError('quota', `${QUOTA_ERROR_PREFIX}: early`);
        };
      const { types, message } = await runTurn(h, onResponse);
      expect(types).toEqual(['error']);
      expect(message.errorMessage).toBe(`${QUOTA_ERROR_PREFIX}: early`);
      expect(onResponse).toHaveBeenCalledTimes(1);
      expect(onResponse).toHaveBeenCalledWith({ status: 429, headers: {} }, MODEL);
    } finally {
      await h.provider.dispose();
    }
  });

  it('an abort during the onResponse wait ends the stream as aborted, once, without a second report', async () => {
    const h = makeProvider({ promptScript: rateLimitScript });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const onResponse = vi.fn(() => new Promise<void>(() => {}));
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
        onResponse,
        signal: controller.signal,
      });
      const collected = collectStream(stream);
      await vi.waitFor(() => expect(onResponse).toHaveBeenCalledTimes(1));
      controller.abort();
      await vi.advanceTimersByTimeAsync(5_000);
      const { types, message } = await collected;
      expect(message.stopReason).toBe('aborted');
      expect(types.filter((t) => t === 'error' || t === 'done')).toEqual(['error']);
      expect(types.at(-1)).toBe('error');
      expect(onResponse).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await h.provider.dispose();
    }
  });

  it('an abort before the quota failure settles reports nothing and ends aborted', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = makeProvider({
      promptScript: async () => {
        await gate;
        throw new acp.RequestError(VIBE_RATE_LIMIT_ERROR_CODE, 'Slow down, please');
      },
    });
    try {
      const onResponse = vi.fn();
      const controller = new AbortController();
      const done = runTurn(h, onResponse, controller.signal);
      await waitFor(() => h.prompts().length === 1, 'prompt start');
      controller.abort();
      release();
      const { types, message } = await done;
      expect(message.stopReason).toBe('aborted');
      expect(types.filter((t) => t === 'error' || t === 'done')).toHaveLength(1);
      expect(onResponse).not.toHaveBeenCalled();
    } finally {
      release();
      await h.provider.dispose();
    }
  });

  it('waits for an asynchronous onResponse before the error event', async () => {
    const h = makeProvider({ promptScript: rateLimitScript });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const order: string[] = [];
      const onResponse = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              order.push('spy-resolved');
              resolve();
            }, 100);
          })
      );
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
        onResponse,
      });
      const consumed = (async () => {
        for await (const event of stream) order.push(event.type);
      })();
      await vi.waitFor(() => expect(onResponse).toHaveBeenCalledTimes(1));
      expect(order).toEqual(['start']);
      await vi.advanceTimersByTimeAsync(100);
      await consumed;
      expect(order).toEqual(['start', 'spy-resolved', 'error']);
    } finally {
      vi.useRealTimers();
      await h.provider.dispose();
    }
  });

  it('a callback that rejects after the wait timed out is not an unhandled rejection', async () => {
    const h = makeProvider({ promptScript: rateLimitScript });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const onResponse = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            setTimeout(() => reject(new Error('late boom')), 3_000);
          })
      );
      const pending = runTurn(h, onResponse);
      await vi.waitFor(() => expect(onResponse).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(1_500);
      const { message } = await pending;
      expect(message.stopReason).toBe('error');
      expect(message.errorMessage).toBe(`${QUOTA_ERROR_PREFIX}: Slow down, please`);
      await vi.advanceTimersByTimeAsync(5_000); // the rejection fires after the timeout won
      vi.useRealTimers();
      await sleep(20);
      expect(unhandled).toEqual([]);
    } finally {
      vi.useRealTimers();
      process.off('unhandledRejection', onUnhandled);
      await h.provider.dispose();
    }
  });

  it('reports to the onResponse of the continuation call, not the first call', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        await sendToolCallUpdate(agent, params.sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        await client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
        throw new acp.RequestError(VIBE_RATE_LIMIT_ERROR_CODE, 'Slow down, please');
      },
    });
    try {
      const firstSpy = vi.fn();
      const secondSpy = vi.fn();
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('run the tool')]), {
          sessionId: 'pi-1',
          onResponse: firstSpy,
        })
      );
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('expected a parked toolCall');
      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('run the tool'), first.message, toolResult(call.id, 'echo', 'out')]),
          { sessionId: 'pi-1', onResponse: secondSpy }
        )
      );
      expect(second.message.stopReason).toBe('error');
      expect(second.message.errorMessage).toBe(`${QUOTA_ERROR_PREFIX}: Slow down, please`);
      expect(secondSpy).toHaveBeenCalledTimes(1);
      expect(secondSpy).toHaveBeenCalledWith({ status: 429, headers: {} }, MODEL);
      expect(firstSpy).not.toHaveBeenCalled();
    } finally {
      await h.provider.dispose();
    }
  });

  it('dispose() during the onResponse wait neither throws nor ends the stream twice', async () => {
    const h = makeProvider({ promptScript: rateLimitScript });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const onResponse = vi.fn(() => new Promise<void>(() => {}));
      const collected = collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1', onResponse })
      );
      await vi.waitFor(() => expect(onResponse).toHaveBeenCalledTimes(1));
      // dispose() may itself wait on (faked) timers: advance while it runs
      const disposed = h.provider.dispose();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(disposed).resolves.toBeUndefined();
      const { types } = await collected;
      expect(types.filter((t) => t === 'error' || t === 'done')).toHaveLength(1);
      expect(onResponse).toHaveBeenCalledTimes(1);
      expect(h.anomalies).toEqual([]);
    } finally {
      vi.useRealTimers();
      await h.provider.dispose();
    }
  });

  it('calls onResponse as a method of the options object (this is preserved)', async () => {
    const h = makeProvider({ promptScript: rateLimitScript });
    try {
      const seen: unknown[] = [];
      const options = {
        sessionId: 'pi-1',
        marker: 'the-options',
        onResponse(this: { marker: string }, response: { status: number }): void {
          seen.push([this, this.marker, response.status]);
        },
      };
      const { message } = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), options as SimpleStreamOptions)
      );
      expect(message.stopReason).toBe('error');
      expect(seen).toEqual([[options, 'the-options', 429]]);
      expect(h.anomalies).toEqual([]);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: turn scope of the bridge de-dup cache (ADR-0006)', () => {
  it('does not reuse a cached tool result across tool rounds: an identical call in a later round parks again (new turn scope) and gets the new result', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        const client = await h.mcpClient();
        // round 1: parks, becomes the Pi toolCall of the first stream
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'same' });
        const r1 = (await client.callTool({
          name: 'pi__echo',
          arguments: { text: 'same' },
        })) as { content: Array<{ text?: string }> };
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `round1:${r1.content[0].text}` },
        });
        // round 2: identical args, but the NEXT Pi tool round — must park again
        await sendToolCallUpdate(agent, sessionId, 'effect-2', { text: 'same' });
        const r2 = (await client.callTool({
          name: 'pi__echo',
          arguments: { text: 'same' },
        })) as { content: Array<{ text?: string }> };
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: ` round2:${r2.content[0].text}` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('go')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');
      const call1 = first.message.content.find((b) => b.type === 'toolCall');
      if (call1?.type !== 'toolCall') throw new Error('expected a toolCall in round 1');
      expect(call1.arguments).toEqual({ text: 'same' });

      // Pi answers round 1 -> continueToolResults on the same parked prompt
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('go'), first.message, toolResult(call1.id, 'echo', 'first')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      // the identical repeat in the next tool round must NOT get the cached
      // 'first' result: it parks again under a new turn scope (new callId)
      expect(second.message.stopReason).toBe('toolUse');
      const call2 = second.message.content.find((b) => b.type === 'toolCall');
      if (call2?.type !== 'toolCall') throw new Error('expected a toolCall in round 2');
      expect(call2.id).not.toBe(call1.id);
      expect(call2.arguments).toEqual({ text: 'same' });
      // the round-1 continuation text streamed into the second message
      expect(
        second.message.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
      ).toContain('round1:first');
      expect(h.prompts()).toHaveLength(1); // still the same parked ACP prompt

      const stream3 = h.provider.streamSimple(
        MODEL,
        contextOf([
          user('go'),
          first.message,
          toolResult(call1.id, 'echo', 'first'),
          second.message,
          toolResult(call2.id, 'echo', 'second'),
        ]),
        { sessionId: 'pi-1' }
      );
      const third = await collectStream(stream3);
      expect(third.message.stopReason).toBe('stop');
      const text = third.message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      expect(text).toContain('round2:second'); // not the cached 'first'
      expect(text).not.toContain('round2:first');
      expect(h.sessionNews()).toBe(1);
      expect(h.prompts()).toHaveLength(1);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: model switch (ADR-0007)', () => {
  const sessionNewsAll = (h: ProviderHarness): number =>
    h.fake.agents.reduce(
      (n, agent) => n + agent.recorded.filter((r) => r.method === 'session/new').length,
      0
    );
  const promptsOf = (h: ProviderHarness, agentIndex: number) =>
    h.fake.agents[agentIndex]?.recorded.filter((r) => r.method === 'session/prompt') ?? [];

  it('switch rebuilds once, then the new model can delta on its own session', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(sessionNewsAll(h)).toBe(1);

      // model switch -> rebuild on a second vibe-acp process (pool key = alias)
      const stream2 = h.provider.streamSimple(
        MODEL2,
        contextOf([user('hi'), first.message, user('again')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(sessionNewsAll(h)).toBe(2);
      expect(h.fake.spawns[1].env[VIBE_ENV.ACTIVE_MODEL]).toBe('mistral-medium-3.5');

      // the state must now carry the NEW alias: the next call on MODEL2 is a
      // delta on the second session, not another rebuild
      const stream3 = h.provider.streamSimple(
        MODEL2,
        contextOf([user('hi'), first.message, user('again'), second.message, user('more')]),
        { sessionId: 'pi-1' }
      );
      const third = await collectStream(stream3);
      expect(third.message.stopReason).toBe('stop');
      expect(sessionNewsAll(h)).toBe(2); // no third session
      const promptsAgent2 = promptsOf(h, 1);
      expect(promptsAgent2).toHaveLength(2);
      expect(promptsAgent2[1].params.prompt[0].text).toBe(`${PROVIDER_TOOL_DIRECTIVE}\n\nmore`); // delta, not full transcript
    } finally {
      await h.provider.dispose();
    }
  });

  it('switch rebuilds once, then the new model can continueToolResults on its parked prompt', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        const promptText = params.prompt[0]?.type === 'text' ? params.prompt[0].text : '';
        if (!promptText.includes('tool please')) return textTurnScript(params, agent, fake);
        const sessionId = params.sessionId;
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        const result = (await client.callTool({
          name: 'pi__echo',
          arguments: { text: 'hi' },
        })) as { content: Array<{ text?: string }> };
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `tool said: ${result.content[0].text}` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('stop');

      // switch to MODEL2, which parks a tool batch on the second process
      const stream2 = h.provider.streamSimple(
        MODEL2,
        contextOf([user('hi'), first.message, user('tool please')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('toolUse');
      const call = second.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('expected a toolCall');
      expect(sessionNewsAll(h)).toBe(2);

      // answering the batch on MODEL2 must continue the SAME parked prompt
      // (no rebuild: the state carries the new alias after the switch)
      const stream3 = h.provider.streamSimple(
        MODEL2,
        contextOf([
          user('hi'),
          first.message,
          user('tool please'),
          second.message,
          toolResult(call.id, 'echo', 'tool output'),
        ]),
        { sessionId: 'pi-1' }
      );
      const third = await collectStream(stream3);
      expect(third.message.stopReason).toBe('stop');
      expect(third.message.content).toEqual([{ type: 'text', text: 'tool said: tool output' }]);
      expect(sessionNewsAll(h)).toBe(2); // no rebuild after the switch
      expect(promptsOf(h, 1)).toHaveLength(1); // no new prompt: the parked one resumed
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider: resource creation races (one bridge/pool, dispose during ensure)', () => {
  it('creates exactly one bridge and one vibe-acp child for concurrent first calls', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('a')]), {
        sessionId: 'pi-1',
      });
      const stream2 = h.provider.streamSimple(MODEL, contextOf([user('b')]), {
        sessionId: 'pi-2',
      });
      const [first, second] = await Promise.all([collectStream(stream1), collectStream(stream2)]);
      expect(first.message.stopReason).toBe('stop');
      expect(second.message.stopReason).toBe('stop');
      // both turns shared ONE memoized resource creation: no leaked second bridge
      expect(h.bridgeCount()).toBe(1);
      expect(h.fake.spawns).toHaveLength(1); // one pool child serves both sessions
    } finally {
      await h.provider.dispose();
    }
  });

  it('dispose() during resource creation closes what was created and rejects the call', async () => {
    const fake = makeFakeSpawn({ promptScript: textTurnScript });
    let bridgeClosed = false;
    let started!: () => void;
    const startedP = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: (bridge: McpBridge) => void;
    const gate = new Promise<McpBridge>((resolve) => {
      release = resolve;
    });
    const provider = new MistralProvider({
      config: CONFIG,
      cwd: CWD,
      aliasByApiId: ALIAS_BY_API_ID,
      spawnChild: fake.spawnChild,
      onAnomaly: () => {},
      logDir: LOG_DIR,
      createBridge: async (_options: CreateMcpBridgeOptions) => {
        started();
        const b = await gate;
        const origClose = b.close.bind(b);
        b.close = async () => {
          bridgeClosed = true;
          await origClose();
        };
        bridges.push(b);
        return b;
      },
    });
    try {
      const stream = provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
      });
      await startedP; // the bridge creation is in flight
      await provider.dispose(); // dispose while ensureResources() is awaiting
      release(await createMcpBridge({ batchWindowMs: 30 })); // creation completes after dispose
      const result = await collectStream(stream); // must settle, not hang
      expect(result.types).toContain('error');
      expect(result.message.stopReason).toBe('error');
      // the bridge created after dispose was closed again (no orphaned socket)
      expect(bridgeClosed).toBe(true);
      // no vibe-acp child was spawned for the disposed provider
      expect(fake.spawns).toHaveLength(0);
    } finally {
      await provider.dispose();
    }
  });
});

describe('MistralProvider: per-process debug log files (AGENTS.md §15)', () => {
  it('writes the bridge log to mcp-bridge-<pid>.jsonl and the pool log to vibe-acp-<alias>-<pid>-<n>.jsonl', async () => {
    const fake = makeFakeSpawn({ promptScript: textTurnScript });
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-provider-debug-logs-'));
    const provider = new MistralProvider({
      config: { ...CONFIG, debug: true },
      cwd: CWD,
      aliasByApiId: ALIAS_BY_API_ID,
      spawnChild: fake.spawnChild,
      onAnomaly: () => {},
      logDir,
      createBridge: async (options: CreateMcpBridgeOptions) => {
        const bridge = await createMcpBridge({ batchWindowMs: 30, ...options });
        bridges.push(bridge);
        return bridge;
      },
    });
    try {
      await collectStream(
        provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(readdirSync(logDir).sort()).toEqual([
        `mcp-bridge-${process.pid}.jsonl`,
        `vibe-acp-devstral-small-${process.pid}-1.jsonl`,
      ]);
    } finally {
      await provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: late events while parked (ADR-0002)', () => {
  it('events arriving while the turn is parked never mutate the delivered message and are replayed into the continuation stream', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        const pending = client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
        const result = (await pending) as { content: Array<{ text?: string }> };
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `after tool (${result.content[0]?.text})` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('run tool')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('expected a toolCall');
      const deliveredContent = JSON.stringify(first.message.content);
      const deliveredUsage = { ...first.message.usage };

      // late events while the prompt is parked (no stream attached): a usage
      // update and a text chunk from the still-running ACP prompt
      const agent = h.fake.agents[0].agentCtx;
      if (!agent) throw new Error('fake agent has no client context yet');
      await sendUpdate(agent, 'sess-1', {
        sessionUpdate: 'usage_update',
        used: 999,
        size: 1000,
        cost: { amount: 0, currency: 'USD' },
        _meta: {
          promptTokens: 900,
          completionTokens: 99,
          cachedTokens: 0,
          totalTokens: 999,
          steps: 1,
        },
      });
      await sendUpdate(agent, 'sess-1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'late ' },
      });
      await sleep(150); // let the parked consume loop process them

      // the delivered assistant message must be untouched by the late events
      expect(JSON.stringify(first.message.content)).toBe(deliveredContent);
      expect(first.message.usage).toEqual(deliveredUsage);

      // continue: deliver the toolResult; the parked prompt finishes
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('run tool'), first.message, toolResult(call.id, 'echo', 'tool output')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      // the late events were replayed into the continuation stream, not lost
      expect(second.message.content).toEqual([
        { type: 'text', text: 'late after tool (tool output)' },
      ]);
      // and the delivered message is still untouched
      expect(JSON.stringify(first.message.content)).toBe(deliveredContent);
      expect(first.message.usage).toEqual(deliveredUsage);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider: openSession and the no-live batch anomaly', () => {
  it('openSession resets bridge/pool/session state; a batch with no running ACP prompt is an anomaly, not a crash', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('stop');
      expect(h.bridgeCount()).toBe(1);

      // a bridge tool call while no ACP prompt is running: it parks, the
      // batch fires, but there is no live turn to attach it to -> anomaly,
      // and the pre-timeout still answers the parked call
      const client = await h.mcpClient();
      const pending = client.callTool({ name: 'pi__echo', arguments: { text: 'orphan' } });
      await waitFor(
        () => h.anomalies.some((a) => a.includes('no open or parked ACP prompt')),
        'no-live batch anomaly'
      );
      const orphan = (await pending) as { isError?: boolean };
      expect(orphan.isError).toBe(true); // pre-timeout answered it

      // session_start: fresh bridge + pool, cleared session state (lazy:
      // the bridge is only recreated on the next call)
      await h.provider.openSession();
      expect(h.bridgeCount()).toBe(1);
      const stream2 = h.provider.streamSimple(MODEL, contextOf([user('hi again')]), {
        sessionId: 'pi-2',
      });
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(h.bridgeCount()).toBe(2); // a fresh bridge was created
      expect(h.sessionNews()).toBe(2); // ... on a fresh pooled process
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: steering abandons a parked prompt (ADR-0003)', () => {
  it('steering while parked: the old prompt is cancelled, parked calls released with an error, and the new user message rebuilds on a fresh session', async () => {
    // what the parked MCP call resolved to once the provider released it
    let released: { isError: boolean | undefined; text: string | undefined } | null = null;
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        // park only on the FIRST prompt (harness-wide count); the steering
        // rebuild prompt must not park again on the fresh session
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        const sessionId = params.sessionId;
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        // the call parks; the provider answers it when the turn is abandoned
        const result = (await client.callTool({
          name: 'pi__echo',
          arguments: { text: 'hi' },
        })) as { content: Array<{ text?: string }>; isError?: boolean };
        released = { isError: result.isError, text: result.content[0]?.text };
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `tool returned: ${result.content[0].text}` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      // first turn parks a tool batch
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('run tool')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('expected a toolCall');
      expect(h.prompts()).toHaveLength(1);

      // steering: a NEW user message after the parked assistant message (and NO
      // toolResult for the parked call) -> decideFlow rebuilds (ADR-0003). The
      // old prompt must be cancelled and the parked call released with an
      // error so it does not resolve into the new stream.
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('run tool'), first.message, user('forget it, do something else')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      // the abandoned turn's trailing output must NOT leak into the new stream
      expect(second.message.content).toEqual([]);
      // the parked call was released with an isError result naming the reason
      expect(released).toEqual({
        isError: true,
        text: 'turn abandoned: steering or model switch (ADR-0003)',
      });
      // the old ACP session was cancelled, a new one created on the SAME
      // pooled process (same model alias -> no new spawn)
      expect(h.sessionNews()).toBe(2);
      expect(h.prompts()).toHaveLength(2); // old parked prompt + fresh prompt
      expect(h.fake.spawns).toHaveLength(1);
      // the provider sent session/cancel to the old session
      const cancels = h.fake.agents[0].recorded.filter((r) => r.method === 'session/cancel');
      expect(cancels).toHaveLength(1);
    } finally {
      await h.provider.dispose();
    }
  });

  it('steering mid-turn: the abandoned consume loop cannot corrupt the session state (the next call deltas)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        const sessionId = params.sessionId;
        if (fake.promptCount === 1) {
          // first prompt parks a tool call; the steering rebuild releases it,
          // and the abandoned prompt only settles AFTER the new turn is up
          await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
          const client = await h.mcpClient();
          await client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
          await sleep(300);
          return { stopReason: 'end_turn' };
        }
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `answer ${fake.promptCount}` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('run tool')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');

      // steering while parked -> rebuild on a fresh session
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('run tool'), first.message, user('forget it, do something else')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(second.message.content).toEqual([{ type: 'text', text: 'answer 2' }]);
      expect(h.sessionNews()).toBe(2);

      // let the abandoned prompt settle (its consume loop finishes late)
      await sleep(400);

      // the next call must DELTA on the new session (state not corrupted by
      // the abandoned loop's finishTurn): same session, prompt = new message only
      const stream3 = h.provider.streamSimple(
        MODEL,
        contextOf([
          user('run tool'),
          first.message,
          user('forget it, do something else'),
          second.message,
          user('more'),
        ]),
        { sessionId: 'pi-1' }
      );
      const third = await collectStream(stream3);
      expect(third.message.stopReason).toBe('stop');
      expect(third.message.content).toEqual([{ type: 'text', text: 'answer 3' }]);
      expect(h.sessionNews()).toBe(2); // no extra rebuild
      expect(h.prompts()).toHaveLength(3); // third prompt on the SAME ACP session
      expect(h.prompts()[2].params.prompt[0].text).toBe(`${PROVIDER_TOOL_DIRECTIVE}\n\nmore`); // delta = new message only
    } finally {
      await h.provider.dispose();
    }
  });

  it('model switch while parked: old prompt is cancelled, parked calls released, new model rebuilds on its own process', async () => {
    let released: { isError: boolean | undefined; text: string | undefined } | null = null;
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        // park only on the FIRST prompt (harness-wide count, because the model
        // switch spawns a second agent whose own count would restart at 1)
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        const sessionId = params.sessionId;
        const promptText = params.prompt[0]?.type === 'text' ? params.prompt[0].text : '';
        if (!promptText.includes('run tool')) return { stopReason: 'end_turn' };
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        const result = (await client.callTool({
          name: 'pi__echo',
          arguments: { text: 'hi' },
        })) as { content: Array<{ text?: string }>; isError?: boolean };
        released = { isError: result.isError, text: result.content[0]?.text };
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `tool returned: ${result.content[0].text}` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('run tool')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('expected a toolCall');

      // switch models while the tool is still parked -> rebuild on MODEL2
      // (parked assistant message + plain user message, no toolResult)
      const stream2 = h.provider.streamSimple(
        MODEL2,
        contextOf([user('run tool'), first.message, user('use the other model')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      // the old parked call was released (errored); the new model's prompt ran
      // without tool calls, so nothing lands in the new stream
      expect(second.message.content).toEqual([]);
      expect(released).toEqual({
        isError: true,
        text: 'turn abandoned: steering or model switch (ADR-0003)',
      });
      // a new session on a NEW process for the new model alias (ADR-0007)
      expect(h.sessionNews()).toBe(2);
      expect(h.fake.spawns).toHaveLength(2);
      expect(h.fake.spawns[1].env[VIBE_ENV.ACTIVE_MODEL]).toBe('mistral-medium-3.5');
      // the old session got session/cancel
      const cancels = h.fake.agents[0].recorded.filter((r) => r.method === 'session/cancel');
      expect(cancels).toHaveLength(1);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: review T5 #16 test gaps (ADR-0002/0003)', () => {
  it('partial toolResults (only some parked calls answered) rebuild instead of continuing', async () => {
    const parked: ParkedResult[] = [];
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        const sessionId = params.sessionId;
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'a' });
        await sendToolCallUpdate(agent, sessionId, 'effect-2', { path: '/x' });
        const client = await h.mcpClient();
        const p1 = client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
        const p2 = client.callTool({ name: 'pi__read', arguments: { path: '/x' } });
        const [r1, r2] = (await Promise.all([p1, p2])) as Array<{
          content: Array<{ text?: string }>;
          isError?: boolean;
        }>;
        parked.push(
          { isError: r1.isError, text: r1.content[0]?.text },
          { isError: r2.isError, text: r2.content[0]?.text }
        );
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(
        MODEL,
        contextOf([user('run tools')], [TOOLS[0], READ_TOOL]),
        { sessionId: 'pi-1' }
      );
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');
      const calls = first.message.content.filter((b) => b.type === 'toolCall');
      expect(calls).toHaveLength(2); // both parked calls in one batch

      // only ONE of the two parked calls gets a toolResult -> decideFlow
      // rebuilds (a partial answer is not a valid continuation)
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf(
          [
            user('run tools'),
            first.message,
            toolResult(calls[0].type === 'toolCall' ? calls[0].id : '', 'echo', 'out'),
          ],
          [TOOLS[0], READ_TOOL]
        ),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2); // fresh session, not a continuation
      // both parked calls were released with an error by the rebuild
      expect(parked).toEqual([
        { isError: true, text: 'turn abandoned: steering or model switch (ADR-0003)' },
        { isError: true, text: 'turn abandoned: steering or model switch (ADR-0003)' },
      ]);
    } finally {
      await h.provider.dispose();
    }
  });

  it('second tool round on the resumed stream parks again (toolUse twice, then stop)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        const sessionId = params.sessionId;
        // the SAME prompt runs two sequential tool rounds; each callTool parks
        // until the corresponding streamSimple delivers its toolResult
        for (const round of [1, 2]) {
          await sendToolCallUpdate(agent, sessionId, `effect-${round}`, { text: `r${round}` });
          const client = await h.mcpClient();
          const result = (await client.callTool({
            name: 'pi__echo',
            arguments: { text: `r${round}` },
          })) as { content: Array<{ text?: string }> };
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `after r${round}: ${result.content[0]?.text}` },
          });
        }
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('two rounds')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');
      const call1 = first.message.content.find((b) => b.type === 'toolCall');
      if (call1?.type !== 'toolCall') throw new Error('expected toolCall');

      // deliver round 1's result -> the same prompt continues and parks again
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('two rounds'), first.message, toolResult(call1.id, 'echo', 'output-1')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('toolUse'); // second round parked
      expect(
        second.message.content.some(
          (b) => b.type === 'text' && b.text.includes('after r1: output-1')
        )
      ).toBe(true);
      const call2 = second.message.content.find((b) => b.type === 'toolCall');
      if (call2?.type !== 'toolCall') throw new Error('expected second toolCall');
      expect(h.sessionNews()).toBe(1); // still the same ACP session/prompt

      // deliver round 2's result -> the prompt finishes
      const stream3 = h.provider.streamSimple(
        MODEL,
        contextOf([
          user('two rounds'),
          first.message,
          toolResult(call1.id, 'echo', 'output-1'),
          second.message,
          toolResult(call2.id, 'echo', 'output-2'),
        ]),
        { sessionId: 'pi-1' }
      );
      const third = await collectStream(stream3);
      expect(third.message.stopReason).toBe('stop');
      expect(
        third.message.content.some(
          (b) => b.type === 'text' && b.text.includes('after r2: output-2')
        )
      ).toBe(true);
      expect(h.sessionNews()).toBe(1);
      expect(h.prompts()).toHaveLength(1); // one prompt, three Pi turns
    } finally {
      await h.provider.dispose();
    }
  });

  it('abort while parked: session cancelled + dirty, the parked call is released on the next rebuild', async () => {
    const parked: { current: ParkedResult | null } = { current: null };
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        const sessionId = params.sessionId;
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        const pending = client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
        // capture the parked call's result whenever it resolves (release on
        // rebuild / pre-timeout), without blocking the prompt
        void pending.then((result) => {
          const r = result as { content: Array<{ text?: string }>; isError?: boolean };
          parked.current = { isError: r.isError, text: r.content[0]?.text };
        });
        // the prompt settles as cancelled when session/cancel arrives (abort)
        return new Promise((resolve) => {
          h.fake.behavior.onCancel = () => resolve({ stopReason: 'cancelled' });
        });
      },
    });
    try {
      const controller = new AbortController();
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('run tool')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');

      controller.abort(); // abort while the prompt is parked
      await waitFor(
        () => h.fake.agents[0].recorded.filter((r) => r.method === 'session/cancel').length >= 1,
        'session/cancel'
      );
      await sleep(150); // the cancelled prompt settles

      // the next call rebuilds (dirty) and releases the parked call
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('run tool'), first.message, user('again')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2);
      await waitFor(() => parked.current !== null, 'parked call released');
      expect(parked.current).toEqual({
        isError: true,
        text: 'turn abandoned: steering or model switch (ADR-0003)',
      });
    } finally {
      await h.provider.dispose();
    }
  });

  it('pre-timeout while Pi still runs the tool: the parked call gets an isError budget answer, the next call rebuilds instead of hanging', async () => {
    const parked: { current: ParkedResult | null } = { current: null };
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        const sessionId = params.sessionId;
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'slow' });
        const client = await h.mcpClient();
        const result = (await client.callTool({
          name: 'pi__echo',
          arguments: { text: 'slow' },
        })) as { content: Array<{ text?: string }>; isError?: boolean };
        parked.current = { isError: result.isError, text: result.content[0]?.text };
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('slow tool')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('expected toolCall');

      // Pi never answers: the bridge's pre-timeout (CONFIG.toolPreTimeoutMs)
      // answers the parked call itself with an isError budget result
      await waitFor(() => parked.current !== null, 'pre-timeout answer', 5_000);
      expect(parked.current?.isError).toBe(true);
      expect(parked.current?.text).toContain('did not finish within');
      await sleep(100); // the prompt settles after the answered call

      // a late toolResult for the timed-out call must not hang: the prompt is
      // settled, so the turn rebuilds
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('slow tool'), first.message, toolResult(call.id, 'echo', 'late')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2); // rebuild, not a continuation
    } finally {
      await h.provider.dispose();
    }
  });

  it('crash mid-turn: error event + dirty session, the next call rebuilds on a respawned process', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        const sessionId = params.sessionId;
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'partial before crash' },
        });
        return new Promise(() => {}); // never settles; the child crashes instead
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
      });
      await waitFor(() => h.prompts().length === 1, 'prompt start');
      await sleep(100); // let the partial text through
      h.fake.children[0].crash(1);
      const first = await collectStream(stream1);
      expect(first.types).toContain('error');
      expect(first.message.stopReason).toBe('error');
      expect(first.message.errorMessage).toBeTruthy();
      expect(first.message.content).toEqual([{ type: 'text', text: 'partial before crash' }]);

      // the session is dirty: the next call rebuilds on a respawned child
      const stream2 = h.provider.streamSimple(MODEL, contextOf([user('hi'), user('retry')]), {
        sessionId: 'pi-1',
      });
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(h.fake.spawns).toHaveLength(2); // respawned
      expect(h.sessionNews()).toBe(2);
    } finally {
      await h.provider.dispose();
    }
  });

  it('dispose mid-turn: the in-flight stream is ended, no caller left hanging (AGENTS.md §15)', async () => {
    const h = makeProvider({
      promptScript: () => new Promise(() => {}), // never settles
    });
    const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
      sessionId: 'pi-1',
    });
    await waitFor(() => h.prompts().length === 1, 'prompt start');
    const collecting = collectStream(stream);
    await h.provider.dispose();
    const result = await Promise.race([collecting, sleep(2_000).then(() => null as null)]);
    expect(result).not.toBeNull(); // the stream must have ended on dispose
    expect(result?.message.stopReason).toBe('aborted');
    expect(result?.types).toContain('error');
  });
});

// --------------------------------------------- dead turns (ADR-0010)

describe('MistralProvider.streamSimple: dead-turn corrective retry (ADR-0010)', () => {
  /** Line-initial imitated tool call — the dead-turn shape (ADR-0010). */
  const DEAD_TEXT = '[tool pi__echo {"text":"hi"}]';

  /** The fixed corrective prompt, verbatim (ADR-0010 feedback contract). */
  const CORRECTIVE_PROMPT =
    'Your last reply contained tool calls written as plain text instead of real tool calls. Re-issue them now as real tool calls through the tool-calling interface.';

  /** A prompt response that imitates a tool call as plain text and ends. */
  const deadTurnScript: PromptScript = async (params, agent) => {
    const sessionId = params.sessionId;
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: DEAD_TEXT },
    });
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'usage_update',
      used: 100,
      size: 200_000,
      cost: { amount: 0.001, currency: 'USD' },
      _meta: {
        promptTokens: 80,
        completionTokens: 20,
        cachedTokens: 5,
        totalTokens: 100,
        steps: 2,
      },
    });
    return {
      stopReason: 'end_turn',
      [PROMPT_RESPONSE_USAGE]: {
        totalTokens: 100,
        inputTokens: 80,
        outputTokens: 20,
        cachedReadTokens: 5,
      },
    };
  };

  /** A healthy plain-text prompt response. */
  const healthyTurnScript: PromptScript = async (params, agent) => {
    const sessionId = params.sessionId;
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'recovered answer' },
    });
    return {
      stopReason: 'end_turn',
      [PROMPT_RESPONSE_USAGE]: {
        totalTokens: 100,
        inputTokens: 80,
        outputTokens: 20,
        cachedReadTokens: 5,
      },
    };
  };

  it('dead response: one fixed corrective prompt on the same ACP session; a corrective response with a real tool call ends the turn as toolUse', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        // corrective response: a real bridge tool call this time (parks the batch)
        const sessionId = params.sessionId;
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'recovered' },
        });
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        // parks until Pi delivers the toolResult; the rejection only fires on
        // teardown (bridge close), after the assertions below
        await client
          .callTool({ name: 'pi__echo', arguments: { text: 'hi' } })
          .catch(() => undefined);
        return {
          stopReason: 'end_turn',
          [PROMPT_RESPONSE_USAGE]: {
            totalTokens: 100,
            inputTokens: 80,
            outputTokens: 20,
            cachedReadTokens: 5,
          },
        };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );

      // the corrective response continues the SAME turn message
      expect(first.types).toEqual([
        'start',
        'text_start',
        'text_delta',
        'text_end',
        'text_start',
        'text_delta',
        'text_end',
        'toolcall_start',
        'toolcall_end',
        'done',
      ]);
      expect(first.message.stopReason).toBe('toolUse');
      // delivered message: the dead text, then the corrected REAL tool call
      expect(first.message.content[0]).toEqual({ type: 'text', text: DEAD_TEXT });
      const toolCalls = first.message.content.filter((b) => b.type === 'toolCall');
      expect(toolCalls).toHaveLength(1);
      const call = toolCalls[0];
      if (call.type !== 'toolCall') throw new Error('unreachable');
      expect(call.name).toBe('echo');
      expect(call.arguments).toEqual({ text: 'hi' });

      // exactly one corrective prompt, verbatim, on the SAME ACP session
      expect(h.sessionNews()).toBe(1);
      expect(h.prompts()).toHaveLength(2);
      expect(h.prompts()[1].params.prompt).toHaveLength(1);
      expect(h.prompts()[1].params.prompt[0].type).toBe('text');
      expect(h.prompts()[1].params.prompt[0].text).toBe(CORRECTIVE_PROMPT);
    } finally {
      await h.provider.dispose();
    }
  });

  it('dead response twice: exactly one corrective prompt, then an explicit error turn (ADR-0010)', async () => {
    const h = makeProvider({ promptScript: deadTurnScript });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );

      expect(first.types).toEqual([
        'start',
        'text_start',
        'text_delta',
        'text_end',
        'text_start',
        'text_delta',
        'text_end',
        'text_start',
        'text_delta',
        'text_end',
        'error',
      ]);
      expect(first.message.stopReason).toBe('error');
      expect(first.message.errorMessage).toBeTruthy();
      // the failure feedback is a visible text block (ADR-0010)
      const feedback = first.message.content[first.message.content.length - 1];
      expect(feedback?.type).toBe('text');
      if (feedback?.type === 'text') expect(feedback.text.startsWith('mistral-bridge:')).toBe(true);
      // the dead text of both responses is preserved before the feedback
      expect(first.message.content).toHaveLength(3);
      // exactly ONE corrective prompt was sent
      expect(h.prompts()).toHaveLength(2);
      expect(h.prompts()[1].params.prompt[0].text).toBe(CORRECTIVE_PROMPT);
      expect(h.sessionNews()).toBe(1);
    } finally {
      await h.provider.dispose();
    }
  });

  it('dead response twice: the error turn keeps the usage of the second dead result (ADR-0010)', async () => {
    const h = makeProvider({
      // both responses are dead and carry their usage only in the settled
      // prompt response (no live usage_update): the second result's usage
      // must be the one on the delivered error turn
      promptScript: async (params, agent, fake) => {
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: DEAD_TEXT },
        });
        return {
          stopReason: 'end_turn',
          [PROMPT_RESPONSE_USAGE]: {
            totalTokens: fake.promptCount === 1 ? 100 : 200,
            // Vibe reports session totals; the second prompt's delta is this
            // turn's spend (the counters only ever grow).
            inputTokens: fake.promptCount === 1 ? 80 : 160,
            outputTokens: fake.promptCount === 1 ? 20 : 40,
            cachedReadTokens: fake.promptCount === 1 ? 5 : 10,
          },
        };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );

      expect(first.message.stopReason).toBe('error');
      // usage of the most recent ACP result (the second dead response) —
      // never unset on a dead/dead-again turn
      expect(first.message.usage).toEqual({
        input: 75,
        output: 20,
        cacheRead: 5,
        cacheWrite: 0,
        totalTokens: 100,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      });
      // exactly one corrective prompt, on the same ACP session
      expect(h.prompts()).toHaveLength(2);
      expect(h.sessionNews()).toBe(1);
    } finally {
      await h.provider.dispose();
    }
  });

  it('dead response, then a healthy corrective response: turn ends stop; the dirty session rebuilds on the next call (ADR-0010 + ADR-0003)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        return healthyTurnScript(params, agent, fake);
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('stop');
      expect(first.message.content).toEqual([
        { type: 'text', text: DEAD_TEXT },
        { type: 'text', text: 'recovered answer' },
      ]);
      expect(h.prompts()).toHaveLength(2);
      expect(h.prompts()[1].params.prompt[0].text).toBe(CORRECTIVE_PROMPT);

      // the corrective exchange marked the session dirty: the next call
      // REBUILDS (new ACP session, full transcript) instead of a delta
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi'), first.message, user('next')]), {
          sessionId: 'pi-1',
        })
      );
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2); // rebuilt on a NEW ACP session
      expect(h.prompts()).toHaveLength(3);
      const rebuildPrompt = h.prompts()[2].params.prompt[0].text;
      expect(rebuildPrompt).toContain(HISTORY_PREAMBLE);
      expect(rebuildPrompt).toContain('[user]\nnext');
    } finally {
      await h.provider.dispose();
    }
  });

  it('abort during the corrective response: aborted turn keeps the partial corrective content, session dirty, no third prompt (ADR-0010 + ADR-0003)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        // the corrective response streams one chunk, then hangs until
        // session/cancel settles it as cancelled
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'corrective partial' },
        });
        return new Promise((resolve) => {
          h.fake.behavior.onCancel = () => resolve({ stopReason: 'cancelled' });
        });
      },
    });
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      const events: AssistantMessageEvent[] = [];
      const done = (async () => {
        for await (const event of stream) events.push(event);
        return stream.result();
      })();
      await waitFor(() => h.prompts().length === 2, 'corrective prompt sent');
      await waitFor(
        () => events.some((e) => e.type === 'text_delta' && e.delta === 'corrective partial'),
        'corrective partial delivered'
      );
      controller.abort();
      const message = await done;

      expect(message.stopReason).toBe('aborted');
      expect(message.errorMessage).toBeTruthy();
      // the dead text and the partial corrective content are both preserved
      expect(message.content).toEqual([
        { type: 'text', text: DEAD_TEXT },
        { type: 'text', text: 'corrective partial' },
      ]);
      // no further corrective prompt: exactly the dead response and its one
      // corrective retry were sent, on the same ACP session
      expect(h.prompts()).toHaveLength(2);
      expect(h.prompts()[1].params.prompt[0].text).toBe(CORRECTIVE_PROMPT);
      expect(h.sessionNews()).toBe(1);
      const cancels = h.fake.agents[0].recorded.filter((r) => r.method === 'session/cancel');
      expect(cancels).toHaveLength(1);

      // the abort marked the session dirty: the next call rebuilds
      h.fake.behavior.promptScript = async () => ({ stopReason: 'end_turn' });
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi'), user('again')]), {
          sessionId: 'pi-1',
        })
      );
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2); // rebuilt on a NEW ACP session
      expect(h.prompts()).toHaveLength(3);
    } finally {
      await h.provider.dispose();
    }
  });

  it('abort during the corrective response that still settles dead: the turn ends aborted, not with the mistral-bridge failure (ADR-0010)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        // the corrective response is dead again, but only settles after the
        // abort: the agent ignores session/cancel and answers end_turn
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: DEAD_TEXT },
        });
        await new Promise<void>((resolve) => {
          h.fake.behavior.onCancel = () => resolve();
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      const events: AssistantMessageEvent[] = [];
      const done = (async () => {
        for await (const event of stream) events.push(event);
        return stream.result();
      })();
      await waitFor(() => h.prompts().length === 2, 'corrective prompt sent');
      await waitFor(
        () => events.filter((e) => e.type === 'text_delta' && e.delta === DEAD_TEXT).length === 2,
        'second dead text delivered'
      );
      controller.abort();
      const message = await done;

      expect(message.stopReason).toBe('aborted');
      expect(events.at(-1)).toMatchObject({ type: 'error', reason: 'aborted' });
      expect(message.errorMessage ?? '').not.toContain('mistral-bridge:');
      expect(JSON.stringify(message.content)).not.toContain('mistral-bridge:');
      // no third prompt; the abort left the session dirty: the next call rebuilds
      expect(h.prompts()).toHaveLength(2);
      h.fake.behavior.promptScript = async () => ({ stopReason: 'end_turn' });
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi'), user('again')]), {
          sessionId: 'pi-1',
        })
      );
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2);
    } finally {
      await h.provider.dispose();
    }
  });

  it('abort that lands while the dead response settles: no corrective prompt, the turn ends aborted, the session is dirty (ADR-0010 + ADR-0003)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount !== 1) return healthyTurnScript(params, agent, fake);
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: DEAD_TEXT },
        });
        // the agent ignores session/cancel and settles as a normal end_turn:
        // the dead response still arrives after the abort
        await new Promise<void>((resolve) => {
          h.fake.behavior.onCancel = () => resolve();
        });
        return {
          stopReason: 'end_turn',
          [PROMPT_RESPONSE_USAGE]: {
            totalTokens: 100,
            inputTokens: 80,
            outputTokens: 20,
            cachedReadTokens: 5,
          },
        };
      },
    });
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      const events: AssistantMessageEvent[] = [];
      const done = (async () => {
        for await (const event of stream) events.push(event);
        return stream.result();
      })();
      await waitFor(
        () => events.some((e) => e.type === 'text_delta' && e.delta === DEAD_TEXT),
        'dead text delivered'
      );
      controller.abort();
      const message = await done;

      expect(message.stopReason).toBe('aborted');
      expect(message.content).toEqual([{ type: 'text', text: DEAD_TEXT }]);
      // the corrective prompt must not be sent for an aborted turn
      await sleep(100);
      expect(h.prompts()).toHaveLength(1);
      expect(h.sessionNews()).toBe(1);

      // the abort marked the session dirty: the next call rebuilds
      h.fake.behavior.promptScript = async () => ({ stopReason: 'end_turn' });
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi'), user('again')]), {
          sessionId: 'pi-1',
        })
      );
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2);
    } finally {
      await h.provider.dispose();
    }
  });

  it('abort during the corrective response that settles as a normal end_turn: the turn ends aborted, no done event (Pi abort contract, PR #14 review)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        // the corrective response is healthy text, but it only settles after
        // the abort: the agent ignores session/cancel and answers end_turn
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'late healthy answer' },
        });
        await new Promise<void>((resolve) => {
          h.fake.behavior.onCancel = () => resolve();
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      const events: AssistantMessageEvent[] = [];
      const done = (async () => {
        for await (const event of stream) events.push(event);
        return stream.result();
      })();
      await waitFor(() => h.prompts().length === 2, 'corrective prompt sent');
      await waitFor(
        () => events.some((e) => e.type === 'text_delta' && e.delta === 'late healthy answer'),
        'corrective answer delivered'
      );
      controller.abort();
      const message = await done;

      expect(message.stopReason).toBe('aborted');
      expect(events.at(-1)).toMatchObject({ type: 'error', reason: 'aborted' });
      expect(events.some((e) => e.type === 'done')).toBe(false);
      expect(h.prompts()).toHaveLength(2); // no third prompt
      // the abort left the session dirty: the next call rebuilds
      h.fake.behavior.promptScript = async () => ({ stopReason: 'end_turn' });
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi'), user('again')]), {
          sessionId: 'pi-1',
        })
      );
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2);
    } finally {
      await h.provider.dispose();
    }
  });

  it('pin: a corrective response that issues real tool calls ends the turn at the batch, so the delivered toolUse keeps the dead response usage and stays frozen (ADR-0010 consequence)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        await sendToolCallUpdate(agent, params.sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        await client
          .callTool({ name: 'pi__echo', arguments: { text: 'hi' } })
          .catch(() => undefined);
        // settles only on teardown, with usage that must never reach the
        // already delivered message
        return {
          stopReason: 'end_turn',
          [PROMPT_RESPONSE_USAGE]: {
            totalTokens: 999,
            inputTokens: 900,
            outputTokens: 90,
            cachedReadTokens: 9,
          },
        };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');
      // the corrective settle has not happened yet: the usage is the dead
      // response's (stale for the corrective part)
      const snapshot = structuredClone(first.message.usage);
      expect(snapshot.totalTokens).toBe(100);
      expect(snapshot.input).toBe(75);
      expect(snapshot.output).toBe(20);

      // teardown settles the corrective prompt with different usage; the
      // delivered (parked) message is frozen and must not change
      await h.provider.dispose();
      await sleep(100);
      expect(first.message.usage).toEqual(snapshot);
    } finally {
      await h.provider.dispose();
    }
  });

  it('pin: dead response, corrective tool call, then toolResults: the dirty session rebuilds and the prompt carries the corrective call and its results as records (ADR-0010 + ADR-0003)', async () => {
    const parked: { current: ParkedResult | null } = { current: null };
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        if (fake.promptCount !== 2) return healthyTurnScript(params, agent, fake);
        await sendToolCallUpdate(agent, params.sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        const result = (await client
          .callTool({ name: 'pi__echo', arguments: { text: 'hi' } })
          .catch(() => undefined)) as
          { content: Array<{ text?: string }>; isError?: boolean } | undefined;
        parked.current = result ? { isError: result.isError, text: result.content[0]?.text } : null;
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('expected a real tool call');

      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('hi'), first.message, toolResult(call.id, 'echo', 'echoed hi')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(second.message.stopReason).toBe('stop');
      // dirty after the corrective exchange: rebuild on a NEW ACP session
      expect(h.sessionNews()).toBe(2);
      expect(h.prompts()).toHaveLength(3);
      const rebuildPrompt = h.prompts()[2].params.prompt[0].text as string;
      expect(rebuildPrompt).toContain(HISTORY_PREAMBLE);
      expect(rebuildPrompt).toContain(
        '--- past tool call pi__echo ---\n{"text":"hi"}\n--- end past tool call ---'
      );
      expect(rebuildPrompt).toContain(
        `--- past tool result pi__echo (${call.id}) ---\nechoed hi\n--- end past tool result ---`
      );
      // the parked corrective call was released with an error, not left pending
      await waitFor(() => parked.current !== null, 'parked call released');
      expect(parked.current?.isError).toBe(true);
    } finally {
      await h.provider.dispose();
    }
  });

  it('healthy response: no corrective prompt, unchanged stop turn', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('stop');
      expect(h.prompts()).toHaveLength(1);
      expect(h.prompts()[0].params.prompt[0].text).not.toContain(
        'plain text instead of real tool calls'
      );
    } finally {
      await h.provider.dispose();
    }
  });
});

// keep the import used for the stream type in helpers
void createAssistantMessageEventStream;
