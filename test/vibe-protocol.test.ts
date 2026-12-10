import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import type * as acp from '@agentclientprotocol/sdk';
import {
  ACP_CLIENT_NAME,
  acpClientInfo,
  APPROVAL_POLICY_ASK,
  buildAcpMcpServerEntry,
  buildEnabledToolsEnvValue,
  buildEnabledToolsGlobs,
  buildBridgeToolMetaPrefix,
  buildProviderProcessEnv,
  DISABLE_AUTO_APPROVE,
  DISABLE_RUNTIME_TOOL_FEATURES,
  EXT_NOTIFICATION_CONFIG_CHANGED,
  NEVER_SET_ENV_KEYS,
  sanitizeInheritedEnv,
  VIBE_ENV_PREFIX,
  VIBE_HOME_ENV_KEY,
  PERMISSION_OPTION_ALLOW_ONCE,
  PERMISSION_OPTION_REJECT_ONCE,
  PI_TOOL_PREFIX,
  PROVIDER_ENABLED_BUILTIN_TOOLS,
  SESSION_NEW_META_WORKSPACE_TRUST,
  TOOL_CALL_META_EFFECT_KIND,
  TOOL_CALL_META_TOOL_NAME,
  TOOL_CALL_UPDATE_RAW_OUTPUT_APPROVAL,
  ASK_VIBE_MODE_IDS,
  MCP_DISPLAY_NAME_PREFIX,
  MODE_CONFIG_OPTION_ID,
  MODEL_CONFIG_OPTION_ID,
  PROMPT_RESPONSE_USAGE,
  UNIFIED_HARNESS_DISCOVERY_TOOL,
  modeStateFromConfigOptions,
  resolveEffectiveVibeModeId,
  vibeModeIdFor,
  USAGE_UPDATE_COST,
  USAGE_UPDATE_META,
  VIBE_ENV,
  VIBE_EVIDENCE_FILE,
  VIBE_RATE_LIMIT_ERROR_CODE,
  VIBE_VERSION_VERIFIED,
} from '../src/vibe-protocol.ts';

// The shipped bridge identifies itself honestly with its real package version
// (AGENTS.md §14); read the same package.json the implementation reads.
const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version: string };

const MCP_SERVER = { name: 'pi', url: 'http://127.0.0.1:4711/mcp', token: 'test-token' };

describe('VIBE_* env key names (pinned so a Vibe rename fails loudly)', () => {
  it('pins every env key the bridge sets, exactly', () => {
    expect(VIBE_ENV).toEqual({
      ACTIVE_MODEL: 'VIBE_ACTIVE_MODEL',
      DEFAULT_APPROVAL_POLICY: 'VIBE_DEFAULT_APPROVAL_POLICY',
      ENABLE_AUTO_APPROVE: 'VIBE_ENABLE_AUTO_APPROVE',
      ENABLE_BACKGROUND_PROCESSES: 'VIBE_ENABLE_BACKGROUND_PROCESSES',
      ENABLE_SUBAGENTS: 'VIBE_ENABLE_SUBAGENTS',
      ENABLED_TOOLS: 'VIBE_ENABLED_TOOLS',
      MCP_SERVERS: 'VIBE_MCP_SERVERS',
    });
  });

  it('pins VIBE_HOME as a key the bridge must never set', () => {
    expect(NEVER_SET_ENV_KEYS).toEqual(['VIBE_HOME']);
  });

  it('records the Vibe version and evidence file every entry was verified against', () => {
    expect(VIBE_VERSION_VERIFIED).toBe('3.1.4');
    expect(VIBE_EVIDENCE_FILE).toBe('docs/research/2026-11-24-vibe-acp-surface.md');
  });
});

describe('allowlist glob builder (VIBE_ENABLED_TOOLS)', () => {
  it('pins the Pi tool prefix', () => {
    expect(PI_TOOL_PREFIX).toBe('pi__');
  });

  it('pins read_file as the only enabled Vibe builtin (ADR-0011)', () => {
    expect(PROVIDER_ENABLED_BUILTIN_TOOLS).toEqual(['read_file']);
  });

  it('builds ["<base>*_pi__*", "read_file"]: the glob must cover the per-session server names (ADR-0011)', () => {
    expect(buildEnabledToolsGlobs('pi')).toEqual(['pi*_pi__*', 'read_file']);
    expect(buildEnabledToolsGlobs('bridge')).toEqual(['bridge*_pi__*', 'read_file']);
    // a per-session server name (`pi_1a2b3c4d`) and its published display name
    expect(buildEnabledToolsGlobs('pi')[0]).toMatch(/^pi.*_pi__\*$/);
  });

  it('serializes the globs as a JSON array env value', () => {
    expect(buildEnabledToolsEnvValue('pi')).toBe('["pi*_pi__*","read_file"]');
    expect(JSON.parse(buildEnabledToolsEnvValue('pi'))).toEqual(['pi*_pi__*', 'read_file']);
  });
});

describe('MCP server wiring', () => {
  it('builds the ACP session/new mcpServers entry: http + bearer header', () => {
    expect(buildAcpMcpServerEntry(MCP_SERVER)).toEqual({
      type: 'http',
      name: 'pi',
      url: 'http://127.0.0.1:4711/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer test-token' }],
    });
  });

  it('never sets VIBE_MCP_SERVERS in provider mode: an env server overrides the per-session ACP entry whole', () => {
    const env = buildProviderProcessEnv({ modelAlias: 'm', bridgeServerName: 'pi' });
    expect(VIBE_ENV.MCP_SERVERS in env).toBe(false);
  });
});

describe('provider-mode process env (ADR-0006 / ADR-0007)', () => {
  it('sets exactly the six VIBE_* vars with the verified values', () => {
    const env = buildProviderProcessEnv({
      modelAlias: 'devstral-small',
      bridgeServerName: 'pi',
    });
    const expectedKeys = Object.values(VIBE_ENV).filter((key) => key !== VIBE_ENV.MCP_SERVERS);
    expect(Object.keys(env).sort()).toEqual(expectedKeys.sort() as unknown as string[]);
    expect(env[VIBE_ENV.ACTIVE_MODEL]).toBe('devstral-small');
    expect(env[VIBE_ENV.DEFAULT_APPROVAL_POLICY]).toBe('ask');
    expect(env[VIBE_ENV.DEFAULT_APPROVAL_POLICY]).toBe(APPROVAL_POLICY_ASK);
    expect(env[VIBE_ENV.ENABLE_AUTO_APPROVE]).toBe('false');
    expect(env[VIBE_ENV.ENABLE_AUTO_APPROVE]).toBe(DISABLE_AUTO_APPROVE);
    expect(env[VIBE_ENV.ENABLE_BACKGROUND_PROCESSES]).toBe(DISABLE_RUNTIME_TOOL_FEATURES);
    expect(env[VIBE_ENV.ENABLE_SUBAGENTS]).toBe(DISABLE_RUNTIME_TOOL_FEATURES);
    expect(DISABLE_RUNTIME_TOOL_FEATURES).toBe('false');
    expect(env[VIBE_ENV.ENABLED_TOOLS]).toBe('["pi*_pi__*","read_file"]');
    // env-configured MCP servers would override the per-session ACP entries
    expect(VIBE_ENV.MCP_SERVERS in env).toBe(false);
  });

  it('never contains a forbidden env key (VIBE_HOME)', () => {
    const env = buildProviderProcessEnv({ modelAlias: 'm', bridgeServerName: 'pi' });
    for (const key of NEVER_SET_ENV_KEYS) {
      expect(key in env).toBe(false);
    }
  });

  it('omits VIBE_ACTIVE_MODEL / VIBE_ENABLED_TOOLS / VIBE_MCP_SERVERS for a discovery-only process (ADR-0005)', () => {
    const env = buildProviderProcessEnv({});
    expect(env[VIBE_ENV.ACTIVE_MODEL]).toBeUndefined();
    expect(env[VIBE_ENV.ENABLED_TOOLS]).toBeUndefined();
    expect(env[VIBE_ENV.MCP_SERVERS]).toBeUndefined();
    // the runtime builtin tool families stay on for a discovery-only process
    expect(VIBE_ENV.ENABLE_BACKGROUND_PROCESSES in env).toBe(false);
    expect(VIBE_ENV.ENABLE_SUBAGENTS in env).toBe(false);
    // the permission policy stays provider-mode even without a bridge server
    expect(env[VIBE_ENV.DEFAULT_APPROVAL_POLICY]).toBe(APPROVAL_POLICY_ASK);
    expect(env[VIBE_ENV.ENABLE_AUTO_APPROVE]).toBe(DISABLE_AUTO_APPROVE);
    for (const key of NEVER_SET_ENV_KEYS) {
      expect(key in env).toBe(false);
    }
  });
});

describe('ACP clientInfo (honest identification, AGENTS.md §14)', () => {
  it('pins the client name exactly', () => {
    expect(ACP_CLIENT_NAME).toBe('pi-mistral-bridge');
  });

  it('sends the real package version', () => {
    expect(acpClientInfo()).toEqual({ name: 'pi-mistral-bridge', version: pkg.version });
  });
});

describe('Vibe-specific ACP _meta / extension surfaces (pinned literals)', () => {
  it('pins the session/new workspace_trust _meta key', () => {
    expect(SESSION_NEW_META_WORKSPACE_TRUST).toBe('workspace_trust');
  });

  it('pins the tool_call _meta keys used for permission mapping', () => {
    expect(TOOL_CALL_META_TOOL_NAME).toBe('tool_name');
    expect(TOOL_CALL_META_EFFECT_KIND).toBe('effect_kind');
  });

  it('pins the tool_call_update rawOutput approval _meta key', () => {
    expect(TOOL_CALL_UPDATE_RAW_OUTPUT_APPROVAL).toBe('approval');
  });

  it('pins the usage_update cost field and _meta token counters', () => {
    expect(USAGE_UPDATE_COST).toBe('cost');
    expect(USAGE_UPDATE_META).toEqual({
      promptTokens: 'promptTokens',
      completionTokens: 'completionTokens',
      cachedTokens: 'cachedTokens',
      totalTokens: 'totalTokens',
      steps: 'steps',
    });
  });

  it('pins the _config/changed extension notification method', () => {
    expect(EXT_NOTIFICATION_CONFIG_CHANGED).toBe('_config/changed');
  });

  it('pins the only permission options the bridge may answer', () => {
    expect(PERMISSION_OPTION_ALLOW_ONCE).toBe('allow_once');
    expect(PERMISSION_OPTION_REJECT_ONCE).toBe('reject_once');
  });

  it('pins the ACP error code Vibe answers a rate limit with (vibe/acp/exceptions.py RATE_LIMITED)', () => {
    expect(VIBE_RATE_LIMIT_ERROR_CODE).toBe(-31001);
  });

  it('pins the unified-harness discovery pseudo-tool that is not a Pi tool', () => {
    expect(UNIFIED_HARNESS_DISCOVERY_TOOL).toBe('search_tool_functions');
  });

  it('pins the session config option id that carries the model list (T7 reads it)', () => {
    expect(MODEL_CONFIG_OPTION_ID).toBe('model');
  });

  it('pins the session/prompt response usage field (unstable ACP v1 field Vibe populates)', () => {
    expect(PROMPT_RESPONSE_USAGE).toBe('usage');
  });
});

describe('sanitizeInheritedEnv (AGENTS.md §15: no inherited VIBE_* reaches the child)', () => {
  it('pins the Vibe env-layer prefix and the VIBE_HOME exception', () => {
    expect(VIBE_ENV_PREFIX).toBe('VIBE_');
    expect(VIBE_HOME_ENV_KEY).toBe('VIBE_HOME');
    expect(NEVER_SET_ENV_KEYS).toEqual([VIBE_HOME_ENV_KEY]);
  });

  it('drops every inherited VIBE_* key except VIBE_HOME (e.g. VIBE_TOOLS auto-approve, auto-approve policy)', () => {
    const env = sanitizeInheritedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/var/test-home',
      VIBE_TOOLS: '{"x_pi__y":{"permission":"always"}}',
      VIBE_DEFAULT_APPROVAL_POLICY: 'auto',
      VIBE_ENABLE_AUTO_APPROVE: 'true',
      VIBE_ANYTHING_ELSE: '1',
      VIBE_HOME: '/custom/vibe-home',
      UNRELATED: 'keep',
    });
    expect(env).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/var/test-home',
      VIBE_HOME: '/custom/vibe-home',
      UNRELATED: 'keep',
    });
  });

  it('passes an inherited VIBE_HOME through unchanged and drops undefined values', () => {
    const env = sanitizeInheritedEnv({ VIBE_HOME: '/opt/vibe', MAYBE: undefined });
    expect(env).toEqual({ VIBE_HOME: '/opt/vibe' });
    expect(sanitizeInheritedEnv({})).toEqual({});
  });

  it('keeps the buildProviderProcessEnv invariant: its output never contains VIBE_HOME', () => {
    const env = buildProviderProcessEnv({ modelAlias: 'm', bridgeServerName: 'pi' });
    expect(env).not.toHaveProperty(VIBE_HOME_ENV_KEY);
    for (const key of NEVER_SET_ENV_KEYS) expect(env).not.toHaveProperty(key);
  });
});

describe('bridge tool _meta.tool_name prefix (3.1.4 wire form)', () => {
  it('pins the unified-harness mcp_<server>. display-name prefix and the pi__ tool prefix', () => {
    expect(MCP_DISPLAY_NAME_PREFIX).toBe('mcp_');
    expect(PI_TOOL_PREFIX).toBe('pi__');
  });

  it('builds the mcp_<base> prefix from the server base name, normalizing it like Vibe', () => {
    // observed on the wire (spikes/out/*-acp-raw.jsonl): "tool_name":"mcp_pi.pi__echo"
    // per-session servers extend it: "mcp_pi_1a2b3c4d.pi__echo"
    expect(buildBridgeToolMetaPrefix('pi')).toBe('mcp_pi');
    expect(buildBridgeToolMetaPrefix('pislow')).toBe('mcp_pislow');
    // Vibe normalizes the server name ([^A-Za-z0-9_-] → _) in display names
    expect(buildBridgeToolMetaPrefix('my server')).toBe('mcp_my_server');
  });
});

describe('AskVibe mode ids (ADR-0004; Vibe 3.1.4 approval policies)', () => {
  it('pins the session config option id of the mode select', () => {
    expect(MODE_CONFIG_OPTION_ID).toBe('mode');
  });

  it('maps ask/plan/edit to Vibe’s ask/plan/accept-edits policy ids (edit → accept-edits)', () => {
    // 3.1.4: session/set_mode maps 1:1 to the approval policy
    // (research doc §a, vibe/acp/agent.py:1074-1083); the ids are Vibe's, pinned
    // here so a rename in a future Vibe fails loudly (AGENTS.md §16).
    expect(vibeModeIdFor('ask')).toBe('ask');
    expect(vibeModeIdFor('plan')).toBe('plan');
    expect(vibeModeIdFor('edit')).toBe('accept-edits');
    expect(Object.keys(ASK_VIBE_MODE_IDS).sort()).toEqual(['ask', 'edit', 'plan']);
  });

  it('resolveEffectiveVibeModeId: requested mode advertised → set verbatim, no note', () => {
    const modes = {
      currentModeId: 'ask',
      availableModes: [
        { id: 'ask', name: 'Ask' },
        { id: 'accept-edits', name: 'Accept edits' },
      ],
    };
    expect(resolveEffectiveVibeModeId('accept-edits', modes)).toEqual({
      modeId: 'accept-edits',
      set: true,
    });
  });

  it('resolveEffectiveVibeModeId: plan (removed in vibe-acp 3.0.0) falls back to ask; edit falls back accept-edits→ask; never to smart/auto-approve', () => {
    const askOnly = { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }] };
    const planRes = resolveEffectiveVibeModeId('plan', askOnly);
    expect(planRes.modeId).toBe('ask');
    expect(planRes.set).toBe(true);
    expect(planRes.note).toMatch(/plan/);
    const editRes = resolveEffectiveVibeModeId('accept-edits', askOnly);
    expect(editRes.modeId).toBe('ask');
    expect(editRes.set).toBe(true);
    // unsafe policies are NEVER a fallback (AGENTS.md §15)
    const unsafeOnly = {
      currentModeId: 'auto-approve',
      availableModes: [
        { id: 'smart-approve', name: 'Smart' },
        { id: 'auto-approve', name: 'Auto' },
      ],
    };
    const res = resolveEffectiveVibeModeId('plan', unsafeOnly);
    expect(res.set).toBe(false); // process default kept, not auto-approve
    expect(res.modeId).toBe('auto-approve'); // the session's currentModeId, reported as-is
    expect(res.note).toBeDefined();
  });

  it('resolveEffectiveVibeModeId: no modes advertised → process default, set=false, note', () => {
    expect(
      resolveEffectiveVibeModeId('plan', { currentModeId: 'ask', availableModes: [] })
    ).toEqual({
      modeId: 'ask',
      set: false,
      note: expect.stringMatching(/availableModes/) as unknown as string,
    });
    const none = resolveEffectiveVibeModeId('plan', undefined);
    expect(none.set).toBe(false);
    expect(none.modeId).toBe('plan'); // requested id as last resort, note explains
    expect(none.note).toBeDefined();
  });

  it('modeStateFromConfigOptions: builds the mode state from the session/new mode select option', () => {
    const configOptions = [
      {
        id: 'mode',
        category: 'mode',
        type: 'select',
        name: 'Mode',
        currentValue: 'ask',
        options: [
          { value: 'ask', name: 'Ask' },
          { value: 'accept-edits', name: 'Accept edits' },
        ],
      },
      {
        id: 'model',
        category: 'model',
        type: 'select',
        name: 'Model',
        currentValue: 'x',
        options: [],
      },
    ] as unknown as acp.SessionConfigOption[];
    expect(modeStateFromConfigOptions(configOptions)).toEqual({
      currentModeId: 'ask',
      availableModes: [
        { id: 'ask', name: 'Ask' },
        { id: 'accept-edits', name: 'Accept edits' },
      ],
    });
    expect(modeStateFromConfigOptions([])).toBeUndefined();
    expect(modeStateFromConfigOptions(null)).toBeUndefined();
    expect(
      modeStateFromConfigOptions([
        { id: 'thinking', category: 'x', type: 'boolean', name: 'T', currentValue: true },
      ] as unknown as acp.SessionConfigOption[])
    ).toBeUndefined();
  });
});
