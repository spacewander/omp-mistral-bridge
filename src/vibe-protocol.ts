/**
 * The ONE place that lists every Vibe-specific surface the bridge uses
 * (AGENTS.md §16, ADR-0007): the exact `VIBE_*` env var names and semantics,
 * the ACP `clientInfo`, the Vibe-specific ACP `_meta` / extension fields
 * observed on the wire, and the MCP server naming. Every entry names the
 * Vibe version it was verified against and the evidence file, so a Vibe
 * upgrade has exactly one module to re-check — and the unit tests in
 * test/vibe-protocol.test.ts pin the literal strings, so a rename in a future
 * Vibe version fails loudly here instead of silently at runtime.
 *
 * Verified against `vibe-acp` 3.1.4; evidence:
 * docs/research/2026-11-24-vibe-acp-surface.md, sections "Vibe 3.1.4 re-check"
 * and "Vibe 3.1.4 paid run" (source line refs below are that file's 3.1.4
 * site-packages citations).
 */
import { createRequire } from 'node:module';
import type {
  Implementation,
  McpServer,
  SessionConfigOption,
  SessionModeState,
} from '@agentclientprotocol/sdk';
import type { AskVibeMode } from './config.ts';

/** The `vibe-acp` version every entry in this module was verified against. */
export const VIBE_VERSION_VERIFIED = '3.1.4';
/** Where the observations behind this module live. */
export const VIBE_EVIDENCE_FILE = 'docs/research/2026-11-24-vibe-acp-surface.md';

/**
 * The `VIBE_*` environment variables the bridge sets on the `vibe-acp` child.
 * Vibe's config stack has an env layer (`core/config/layers/environment.py`,
 * `env_prefix="VIBE_"`) ranked above user/project TOML; it is per-process and
 * the only file-free switch (research §d) — the bridge never writes Vibe
 * config files.
 */
export const VIBE_ENV = Object.freeze({
  /**
   * Per-process model selection. The non-persisting alternative to
   * `session/set_config_option {configId:"model"}`, which writes the user's
   * `~/.vibe/config.toml` (research §e). Paid run: every session reported
   * `model.currentValue` = alias. The alias comes from the session's `model`
   * config option, never hardcoded (AGENTS.md §9, ADR-0005).
   */
  ACTIVE_MODEL: 'VIBE_ACTIVE_MODEL',
  /**
   * Session approval policy at creation (`vibe_schema.py:1143-1151`).
   * Stage-1 run `s3-policy-env`: the new session reports `currentModeId:"ask"`.
   */
  DEFAULT_APPROVAL_POLICY: 'VIBE_DEFAULT_APPROVAL_POLICY',
  /**
   * `"false"` removes `auto-approve` from `availableModes` and clamps the
   * bypass (`vibe_schema.py:1193-1201`; run `s3-noauto`). Never auto-approve
   * in provider mode (AGENTS.md §15).
   */
  ENABLE_AUTO_APPROVE: 'VIBE_ENABLE_AUTO_APPROVE',
  /**
   * `"false"` disables Vibe's background-process runtime tool family.
   * Top-level Vibe config key `enable_background_processes`
   * (`vibe/core/config/vibe_schema.py:1427-1441`); the env layer maps a
   * top-level field to `VIBE_<FIELD_NAME_UPPER>`
   * (`vibe/core/config/layers/environment.py:79`). The runtime wires it to
   * `RustToolSettings.background_processes` (`vibe/app_server/_runtime.py:2246-2258`),
   * where `"false"` selects `RustDisabledRuntimeToolFeature`. Verified against
   * vibe-acp 3.1.5 source.
   */
  ENABLE_BACKGROUND_PROCESSES: 'VIBE_ENABLE_BACKGROUND_PROCESSES',
  /**
   * `"false"` disables Vibe's subagent runtime tool family.
   * Top-level Vibe config key `enable_subagents`
   * (`vibe/core/config/vibe_schema.py:1427-1441`); the env layer maps a
   * top-level field to `VIBE_<FIELD_NAME_UPPER>`
   * (`vibe/core/config/layers/environment.py:79`). The runtime wires it to
   * `RustToolSettings.subagents` (`vibe/app_server/_runtime.py:2246-2258`),
   * where `"false"` selects `RustDisabledRuntimeToolFeature`. The `agents.*` /
   * `subagent.*` builtins are outside `RUST_BUILTIN_TOOL_SOURCES` (ADR-0011
   * Consequences), so disabling subagents closes that path. Verified against
   * vibe-acp 3.1.5 source.
   */
  ENABLE_SUBAGENTS: 'VIBE_ENABLE_SUBAGENTS',
  /**
   * JSON array of tool-name globs (fnmatch, case-insensitive) matched against
   * the published MCP display name `{server}_{tool}` and the plain builtin
   * name. Builtins that match no glob and that Vibe maps through
   * `RUST_BUILTIN_TOOL_SOURCES` are denied by policy (`tool_denied`,
   * `approvalSource:"never"`) without a permission request, but their
   * definitions stay visible to the model (paid run prompt 2); Vibe's agent /
   * subagent / self builtins are outside this gate (ADR-0011 Consequences). The one
   * enabled builtin is {@link PROVIDER_ENABLED_BUILTIN_TOOLS} (ADR-0011).
   * Build from the bridge's MCP server name via {@link buildEnabledToolsGlobs}.
   */
  ENABLED_TOOLS: 'VIBE_ENABLED_TOOLS',
  /**
   * JSON array of env-configured MCP servers (verified by run `s3-envmcp`:
   * discovered with the bearer header, 0 unauthorized). The bridge NEVER sets
   * this in provider mode: env-configured servers override same-named ACP
   * `mcpServers` entries whole (`vibe_schema.py:1068-1072`), and each Pi
   * session needs its own server name, endpoint and bearer token, so the
   * per-session ACP `session/new` entries must win. Pinned as a key the
   * bridge does not set, so a regression fails loudly.
   */
  MCP_SERVERS: 'VIBE_MCP_SERVERS',
} as const);

/** The `env_prefix` of Vibe's env config layer (`core/config/layers/environment.py`, research §d). */
export const VIBE_ENV_PREFIX = 'VIBE_';

/**
 * `VIBE_HOME` points at the user's own Vibe installation where their auth
 * lives. The bridge must NEVER set it (relocating it would hide Vibe's auth
 * from the child; AGENTS.md §14, research §d) — but it must not hide an
 * inherited one either: `VIBE_HOME` is the user's own setting, so
 * {@link sanitizeInheritedEnv} passes it through unchanged.
 */
export const VIBE_HOME_ENV_KEY = 'VIBE_HOME';

/**
 * Env keys the bridge must NEVER set on the child. Relocating `VIBE_HOME` for
 * the child would also hide Vibe's own auth from it (research §d; AGENTS.md
 * §14), so it is a hard invariant, pinned by a test on the
 * {@link buildProviderProcessEnv} output.
 */
export const NEVER_SET_ENV_KEYS = Object.freeze([VIBE_HOME_ENV_KEY]);

/**
 * Sanitizes an inherited environment for the `vibe-acp` child: drops every
 * `VIBE_*` key except {@link VIBE_HOME_ENV_KEY}. The child must not inherit
 * arbitrary `VIBE_*` config from the Pi process — e.g. an inherited
 * `VIBE_TOOLS={"x_pi__y":{"permission":"always"}}`,
 * `VIBE_DEFAULT_APPROVAL_POLICY=auto` or `VIBE_ENABLE_AUTO_APPROVE=true`
 * would auto-approve tools in provider mode (AGENTS.md §15). `VIBE_HOME` is
 * the exception: it is the user's own Vibe installation location (their auth
 * lives there), the bridge never sets it itself (§14) but must not hide it.
 * Non-`VIBE_*` vars (PATH, HOME, …) pass through untouched; `undefined`
 * values are dropped.
 */
export function sanitizeInheritedEnv(
  env: Record<string, string | undefined>
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (key.startsWith(VIBE_ENV_PREFIX) && key !== VIBE_HOME_ENV_KEY) continue;
    clean[key] = value;
  }
  return clean;
}

/** Provider-mode approval policy (ADR-0006): the bridge answers every `session/request_permission` itself. */
export const APPROVAL_POLICY_ASK = 'ask';
/** Value for `VIBE_ENABLE_AUTO_APPROVE` in provider mode (AGENTS.md §15). */
export const DISABLE_AUTO_APPROVE = 'false';
/** Value for `VIBE_ENABLE_BACKGROUND_PROCESSES` / `VIBE_ENABLE_SUBAGENTS` in provider mode. */
export const DISABLE_RUNTIME_TOOL_FEATURES = 'false';

/** Prefix of the bridge's MCP tool names as offered to Vibe. */
export const PI_TOOL_PREFIX = 'pi__';

/**
 * Unified-harness display-name prefix for MCP tools: on vibe-acp 3.1.4 a
 * tool of server `<server>` is displayed — and reported in
 * `tool_call._meta.tool_name` — as `mcp_<server>.<tool>` (wire evidence:
 * `spikes/out/*-acp-raw.jsonl`, e.g. `"tool_name":"mcp_pi.pi__echo"`;
 * research doc "MCP naming", `mistral.vibe.mcp-naming/v1`). Pinned so a
 * rename fails loudly here.
 */
export const MCP_DISPLAY_NAME_PREFIX = 'mcp_';

/**
 * Vibe normalizes a server name in display names: `[^A-Za-z0-9_-]` → `_`
 * (research doc "ACP mcpServers"). The bridge applies the same rule to the
 * base name so ACP entries, display names, tool-command names and the
 * `VIBE_ENABLED_TOOLS` glob all use one spelling.
 */
export function normalizeMcpServerName(mcpServerName: string): string {
  return mcpServerName.replace(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * The prefix shared by every bridge tool's `tool_call._meta.tool_name`
 * (3.1.4 wire form `mcp_<server>.pi__<tool>`): `mcp_<normalized-base>`. Each
 * Pi session serves under its own server name `<base>_<suffix>`, so the full
 * meta name is `mcp_<base>_<suffix>.pi__<tool>` — the caller must also check
 * the `.<pi__>` tail. Used to map `session/request_permission` toolCallIds to
 * bridge tools (ADR-0006) — a `pi__`-prefixed tool of any OTHER server must
 * not match.
 */
export function buildBridgeToolMetaPrefix(mcpServerName: string): string {
  return `${MCP_DISPLAY_NAME_PREFIX}${normalizeMcpServerName(mcpServerName)}`;
}

/**
 * Vibe builtins enabled in provider mode (ADR-0011, amends ADR-0006): only the
 * read-only `read_file`; shell, writes, edits and processes stay denied.
 * Verified on vibe-acp 3.1.4: `VIBE_ENABLED_TOOLS` filters the core tool
 * catalogue by plain registry name (`available_tools`,
 * `vibe/core/tools/manager.py`), and the Rust runtime sets
 * `file_system.read_file` to `deny` when `read_file` is absent from that
 * catalogue (`_rust_tool_modes` in `vibe/app_server/_runtime.py`,
 * `RUST_BUILTIN_TOOL_SOURCES` in `vibe/app_server/_unified_permissions.py`).
 * The 3.1.4 unified harness has no grep builtin, so `grep` is not listed.
 */
export const PROVIDER_ENABLED_BUILTIN_TOOLS = ['read_file'] as const;

/**
 * The `VIBE_ENABLED_TOOLS` globs for provider mode: every Pi session's server
 * is named `<base>_<suffix>` and publishes each Pi tool as `pi__<tool>`, so
 * the published display name is `{server}_pi__<tool>` and the glob is
 * `<base>*_pi__*` (the paid run used the looser `["pi_*","pislow_*"]`). The
 * glob is process-wide, the server names are per ACP session, hence the `*`.
 * The {@link PROVIDER_ENABLED_BUILTIN_TOOLS} follow by plain name:
 * `["<base>*_pi__*", "read_file"]` (ADR-0011).
 */
export function buildEnabledToolsGlobs(mcpServerName: string): string[] {
  return [
    `${normalizeMcpServerName(mcpServerName)}*_${PI_TOOL_PREFIX}*`,
    ...PROVIDER_ENABLED_BUILTIN_TOOLS,
  ];
}

/** Serializes the allowlist globs as the JSON-array env value. */
export function buildEnabledToolsEnvValue(mcpServerName: string): string {
  return JSON.stringify(buildEnabledToolsGlobs(mcpServerName));
}

/** The bridge's loopback MCP server as seen by Vibe. */
export interface BridgeMcpServer {
  name: string;
  url: string;
  /** Per-session random bearer token (AGENTS.md §15). */
  token: string;
}

/**
 * ACP `session/new` `mcpServers` entry for the bridge server: streamable-http
 * only (vibe-acp rejects SSE/ACP transports, `vibe/acp/agent.py:332-339`) with
 * the bearer header sent on every request (paid run: 0 unauthorized). Vibe
 * opens a fresh MCP session per tool call (`_mcp_transport.py:118-126` opens
 * a session inside `call_http`), so the bridge's server must be stateless per
 * call.
 */
export function buildAcpMcpServerEntry(server: BridgeMcpServer): McpServer {
  return {
    type: 'http',
    name: server.name,
    url: server.url,
    headers: [{ name: 'Authorization', value: `Bearer ${server.token}` }],
  };
}

export interface ProviderProcessEnvParams {
  /**
   * Model alias for `VIBE_ACTIVE_MODEL`, taken from the session's `model`
   * config option (ADR-0005). Omit for a discovery-only process: Vibe then
   * runs on its own default model, and the `model` config option of
   * `session/new` still lists every model (ADR-0005/0007).
   */
  modelAlias?: string | undefined;
  /**
   * Base name of the per-session bridge MCP servers (`<base>_<suffix>`). Omit
   * for a discovery-only process: no `VIBE_ENABLED_TOOLS` is set and
   * `session/new` gets `mcpServers: []`, so the process serves no Pi tools.
   * `VIBE_MCP_SERVERS` is never set: per-session ACP entries carry the
   * endpoint and token (see {@link VIBE_ENV}.MCP_SERVERS).
   */
  bridgeServerName?: string | undefined;
}

/**
 * The full `VIBE_*` env for a provider-mode `vibe-acp` child (ADR-0006 /
 * ADR-0007). Invariant (AGENTS.md §14): the output never contains a
 * {@link NEVER_SET_ENV_KEYS} key — pinned by
 * `test/vibe-protocol.test.ts`, and enforced on the merged child env in
 * `VibeAcpProcess.start` (src/acp-client.ts), where the check can actually
 * fire. The bridge layers this over {@link sanitizeInheritedEnv} of the
 * inherited `process.env`, never over the raw environment.
 *
 * `VIBE_ACTIVE_MODEL` / `VIBE_ENABLED_TOOLS` / the runtime tool-family
 * switches are only set when the corresponding param is present (discovery
 * spawns without them). `VIBE_ENABLE_BACKGROUND_PROCESSES` /
 * `VIBE_ENABLE_SUBAGENTS` are provider-mode only (`bridgeServerName`
 * present) and stop Vibe's visible-but-denied builtin tool families from
 * burning model steps.
 */
export function buildProviderProcessEnv(params: ProviderProcessEnvParams): Record<string, string> {
  const env: Record<string, string> = {
    [VIBE_ENV.DEFAULT_APPROVAL_POLICY]: APPROVAL_POLICY_ASK,
    [VIBE_ENV.ENABLE_AUTO_APPROVE]: DISABLE_AUTO_APPROVE,
  };
  if (params.modelAlias !== undefined) env[VIBE_ENV.ACTIVE_MODEL] = params.modelAlias;
  if (params.bridgeServerName !== undefined) {
    env[VIBE_ENV.ENABLED_TOOLS] = buildEnabledToolsEnvValue(params.bridgeServerName);
    env[VIBE_ENV.ENABLE_BACKGROUND_PROCESSES] = DISABLE_RUNTIME_TOOL_FEATURES;
    env[VIBE_ENV.ENABLE_SUBAGENTS] = DISABLE_RUNTIME_TOOL_FEATURES;
  }
  return env;
}

/**
 * Honest client identification in the ACP `initialize` handshake (AGENTS.md
 * §14): Vibe forwards `clientInfo.name`/`version` unchanged into its own
 * app-server `ClientInfo` and telemetry (`vibe.new_session` client_name /
 * client_version), so the bridge identifies as itself with its real version.
 */
export const ACP_CLIENT_NAME = 'pi-mistral-bridge';

/** Reads the real package version; resolved at runtime, not bundled. */
function readBridgeVersion(): string {
  try {
    // In the shipped package dist/index.js sits next to package.json; in the
    // repo src/ does. A variable specifier keeps esbuild from inlining it.
    const require = createRequire(import.meta.url);
    const pkgPath = '../package.json';
    const pkg = require(pkgPath) as unknown;
    if (typeof pkg === 'object' && pkg !== null && 'version' in pkg) {
      const version: unknown = pkg.version;
      if (typeof version === 'string') return version;
    }
  } catch {
    // fall through to the placeholder below
  }
  return '0.0.0-unknown';
}

/** The `clientInfo` sent in the ACP `initialize` request. */
export function acpClientInfo(): Implementation {
  return { name: ACP_CLIENT_NAME, version: readBridgeVersion() };
}

/**
 * ACP error code Vibe answers a rate limit with (`vibe/acp/exceptions.py`
 * `RATE_LIMITED`, Vibe 3.1.4). Message shape: `Rate limit exceeded for
 * <provider> (model: <model>).`; `data` is `{provider, model}` only — no reset
 * time, no `Retry-After` (Vibe honours a server `Retry-After` in its own retry
 * layer and does not forward it). The bridge classifies by this code first and
 * keeps its text regex as the fallback.
 */
export const VIBE_RATE_LIMIT_ERROR_CODE = -31001;

// --- Vibe-specific ACP `_meta` / extension surfaces observed on the wire (3.1.4) ---

/** `session/new` response `_meta.workspace_trust` = `{status, details}` (observed on every `session/new`, e.g. `{"status":"trusted","details":null}`). */
export const SESSION_NEW_META_WORKSPACE_TRUST = 'workspace_trust';

/**
 * `tool_call._meta.tool_name`: the called tool's display name. For MCP tools
 * on 3.1.4 that is the full `mcp_<server>.<tool>` form (e.g.
 * `"mcp_pi.pi__echo"`, wire evidence `spikes/out/*-acp-raw.jsonl`); builtins
 * carry their own name (`"file_system.bash"`). Used to map a
 * `session/request_permission`'s `toolCallId` back to the preceding
 * `tool_call` (ADR-0006) — see {@link buildBridgeToolMetaPrefix}.
 */
export const TOOL_CALL_META_TOOL_NAME = 'tool_name';

/** `tool_call._meta.effect_kind`, ∈ `"tool" | "shell"`. */
export const TOOL_CALL_META_EFFECT_KIND = 'effect_kind';

/**
 * `tool_call_update` (kind `"execute"`) `rawOutput._meta.approval` =
 * `{approvalSource, approvalType, decision}`. Observed `approvalSource` values:
 * `"never"` (policy-denied builtin), `"user"` (client answered
 * allow_once/reject_once), `"bypass"` (auto-approve — never used by the
 * bridge).
 */
export const TOOL_CALL_UPDATE_RAW_OUTPUT_APPROVAL = 'approval';

/**
 * `usage_update` notification `cost` = `{amount, currency}` — Vibe's own cost
 * accounting (ADR-0003: the bridge reports cost 0 to Pi and uses these only to
 * surface Vibe's usage).
 */
export const USAGE_UPDATE_COST = 'cost';

/**
 * `usage_update._meta` token counters (`agent.py:1768-1800`):
 * promptTokens, completionTokens, cachedTokens (cached read tokens, 3.0.1+),
 * totalTokens, steps. `usage_update.size` (same notification, no `_meta`) is
 * the active model's context window (ADR-0005 capability source).
 * `promptTokens` INCLUDES `cachedTokens` (cached reads are a subset of the
 * prompt) and `totalTokens` is prompt + completion; the client splits the
 * cached part out to match Pi's usage shape (src/acp-client.ts).
 */
export const USAGE_UPDATE_META = Object.freeze({
  promptTokens: 'promptTokens',
  completionTokens: 'completionTokens',
  cachedTokens: 'cachedTokens',
  totalTokens: 'totalTokens',
  steps: 'steps',
} as const);

/**
 * Extension notification method `_config/changed` (3.1.1+,
 * `agent.py:409-415`): admin/org config changed. The bridge must ignore
 * extension notifications it does not know.
 */
export const EXT_NOTIFICATION_CONFIG_CHANGED = '_config/changed';

/**
 * The only `session/request_permission` option ids the bridge may answer
 * (ADR-0006): never `allow_always` / `allow_always_permanent` — those persist
 * grants into Vibe's config (`agent.py:934-952`).
 */
export const PERMISSION_OPTION_ALLOW_ONCE = 'allow_once';
export const PERMISSION_OPTION_REJECT_ONCE = 'reject_once';

/**
 * Unified-harness tool-discovery pseudo-tool seen in the model's tool list
 * (paid run prompt 2). It is Vibe's own discovery mechanism, NOT a Pi tool —
 * the bridge must never map it to one.
 */
export const UNIFIED_HARNESS_DISCOVERY_TOOL = 'search_tool_functions';

/**
 * The `session/new` `configOptions` entry id that carries the model list
 * (`{id:"model", category:"model", type:"select", options:[{value: alias,
 * name, description: apiModelId}]}`). ADR-0005/ADR-0007: the model list for
 * `registerProvider` is read from this option; the alias (`value`) is volatile,
 * the API model id (`description`) is the stable key. Pinned so a rename in a
 * future Vibe version fails loudly here.
 */
export const MODEL_CONFIG_OPTION_ID = 'model';

/**
 * The `session/new` `configOptions` entry id of the mode select
 * (`{id:"mode", category:"mode", type:"select", currentValue, options}` —
 * observed on every `session/new` on 3.1.4, e.g. `currentValue:"ask"`).
 */
export const MODE_CONFIG_OPTION_ID = 'mode';

/**
 * AskVibe mode → Vibe approval-policy id (ADR-0004). On vibe-acp 3.1.4
 * `session/set_mode` maps 1:1 to the session's approval policy
 * (`vibe/acp/agent.py:1074-1083` → `session/approvalPolicy/update`; research
 * doc §"Approval policy vs agent"). These are the REQUESTED ids, pinned here
 * so a rename in a future Vibe version fails loudly (AGENTS.md §16) — but
 * `plan` is NOT a 3.1.4 policy: plan mode was removed in vibe-acp 3.0.0
 * (research doc "Vibe 3.1.4 re-check" / §a: 3.1.4 offers `ask`,
 * `accept-edits`, `smart-approve`, `auto-approve`), and an unknown mode id
 * makes `session/set_mode` return `{}` silently. The bridge's `edit` mode is
 * Vibe's `accept-edits` policy — Vibe-internal auto-approval of edit-type
 * effects in that mode is the sanctioned path (ADR-0004); the bridge itself
 * still answers every `session/request_permission` (see src/ask-vibe.ts).
 * Before calling `session/set_mode`, the requested id is validated against
 * the session's advertised modes via {@link resolveEffectiveVibeModeId}.
 */
export const ASK_VIBE_MODE_IDS: Readonly<Record<AskVibeMode, string>> = Object.freeze({
  ask: 'ask',
  plan: 'plan',
  edit: 'accept-edits',
});

/** The Vibe `session/set_mode` modeId for an AskVibe mode (ADR-0004). */
export function vibeModeIdFor(mode: AskVibeMode): string {
  return ASK_VIBE_MODE_IDS[mode];
}

/**
 * Fallback chain per requested Vibe mode id when the session does not offer
 * it. Only SAFE policies are ever fallen back to — never `smart-approve` /
 * `auto-approve` (AGENTS.md §15: the bridge never auto-approves). `plan` was
 * removed in vibe-acp 3.0.0 (research doc §a), so a `plan` request falls back
 * to `ask` (the safest); `edit` (`accept-edits`) falls back to `ask` too.
 */
const MODE_FALLBACK_CHAIN: Readonly<Record<string, readonly string[]>> = Object.freeze({
  plan: ['ask'],
  'accept-edits': ['ask'],
  ask: [],
});

/** The outcome of validating a requested mode id against a session's modes. */
export interface EffectiveVibeMode {
  /**
   * The mode id actually in effect after resolution. When {@link set} is
   * false this is the session's current mode (the process default) — or the
   * requested id as a last resort when the session advertises nothing at all
   * (the note then says so).
   */
  modeId: string;
  /** Whether the bridge must call `session/set_mode` with {@link modeId}. */
  set: boolean;
  /** Human-readable note when the requested mode was not set verbatim. */
  note?: string | undefined;
}

/**
 * Validates a requested Vibe mode id against the session's advertised modes
 * (from `session/new`'s `modes`, or the `mode` config option — see
 * {@link modeStateFromConfigOptions}). On vibe-acp 3.1.4 an unknown mode id
 * makes `session/set_mode` return `{}` silently (plan is gone since 3.0.0),
 * so the bridge never reports a mode that was not actually set: an
 * unavailable request falls back to the closest SAFE available mode
 * (`plan`→`ask`, `edit`→`accept-edits`→`ask`); if no mode is advertised at
 * all, the process default is kept and `set` is false.
 */
export function resolveEffectiveVibeModeId(
  requestedModeId: string,
  modes: SessionModeState | null | undefined
): EffectiveVibeMode {
  const available = (modes?.availableModes ?? []).map((m) => m.id);
  if (available.length === 0) {
    return {
      modeId: modes?.currentModeId ?? requestedModeId,
      set: false,
      note: `session advertised no availableModes — keeping the process default "${modes?.currentModeId ?? 'unknown'}"`,
    };
  }
  if (available.includes(requestedModeId)) return { modeId: requestedModeId, set: true };
  const chain = [...(MODE_FALLBACK_CHAIN[requestedModeId] ?? []), 'ask'];
  const fallback = chain.find((id) => available.includes(id));
  if (fallback !== undefined) {
    return {
      modeId: fallback,
      set: true,
      note: `requested mode "${requestedModeId}" is not in the session's availableModes — fell back to "${fallback}"`,
    };
  }
  return {
    modeId: modes?.currentModeId ?? requestedModeId,
    set: false,
    note: `requested mode "${requestedModeId}" is not available and no safe fallback exists — keeping the process default "${modes?.currentModeId ?? 'unknown'}"`,
  };
}

/**
 * Builds the mode state from the `session/new` `mode` config option
 * ({@link MODE_CONFIG_OPTION_ID}) for sessions whose response carries no
 * `modes` field: `currentValue` is the current mode, `options[].value` the
 * available ones. Returns undefined when there is no mode select option.
 */
export function modeStateFromConfigOptions(
  configOptions: readonly SessionConfigOption[] | null | undefined
): SessionModeState | undefined {
  const modeOption = (configOptions ?? []).find((o) => o.id === MODE_CONFIG_OPTION_ID);
  if (modeOption?.type !== 'select') return undefined;
  return {
    currentModeId: modeOption.currentValue,
    availableModes: modeOption.options.flatMap((o) =>
      'value' in o
        ? [{ id: o.value, name: o.name }]
        : o.options.map((g) => ({ id: g.value, name: g.name }))
    ),
  };
}

/**
 * The `session/prompt` response `usage` field — an UNSTABLE ACP v1 field that
 * vibe-acp 3.1.4 populates (`{totalTokens, inputTokens, outputTokens,
 * cachedReadTokens}`, cachedReadTokens omitted when 0; paid run prompts 1-2,
 * research §"Vibe 3.1.4 paid run"). The SDK 2.9.1 stable types do not declare
 * it, but it passes through on the wire, so the client reads it via this
 * pinned key. Like `_meta.promptTokens`, `inputTokens` includes the cached
 * reads in `cachedReadTokens`.
 */
export const PROMPT_RESPONSE_USAGE = 'usage';
