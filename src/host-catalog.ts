/**
 * Host model-catalog compatibility.
 *
 * Pi exposes its generated catalog from `@earendil-works/pi-ai/providers/all`;
 * omp exposes the equivalent from `@oh-my-pi/pi-catalog/models`. The bridge
 * reads whichever module the host provides and degrades to its static reserved
 * names and capability fallbacks when neither resolves.
 */
/** The capability fields the bridge reads from one catalog row. */
export interface CatalogModel {
  readonly id: string;
  readonly reasoning?: boolean | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxTokens?: number | undefined;
  readonly input?: readonly string[] | undefined;
}

/** The catalog surface the bridge reads: provider names and one provider's models. */
export interface HostCatalog {
  providers(): readonly string[];
  models(provider: string): readonly CatalogModel[];
}

async function loadPiCatalog(): Promise<HostCatalog | null> {
  try {
    // Static import cannot work: this subpath exists only on a Pi host, and a
    // failed static import takes down the whole extension module graph.
    const mod = await import('@earendil-works/pi-ai/providers/all');
    return {
      providers: () => mod.getBuiltinProviders(),
      models: (provider) => mod.getBuiltinModels(provider as never),
    };
  } catch {
    return null;
  }
}

async function loadOmpCatalog(): Promise<HostCatalog | null> {
  try {
    // Static import cannot work: this package exists only on an omp host.
    const mod = await import('@oh-my-pi/pi-catalog/models');
    return {
      providers: () => mod.getBundledProviders(),
      models: (provider) => mod.getBundledModels(provider),
    };
  } catch {
    return null;
  }
}

/** The host catalog when one resolves; null under an unknown host. */
export const hostCatalog: HostCatalog | null = (await loadPiCatalog()) ?? (await loadOmpCatalog());

/**
 * Provider names the bridge must never register or shadow. The host catalog
 * when it loaded; a static list of the providers common to both hosts covers
 * the startup window and unknown hosts.
 */
const STATIC_RESERVED_PROVIDER_NAMES: readonly string[] = [
  'amazon-bedrock',
  'anthropic',
  'azure',
  'baseten',
  'cerebras',
  'cloudflare-ai-gateway',
  'cloudflare-workers-ai',
  'deepseek',
  'fireworks',
  'github-copilot',
  'google',
  'google-vertex',
  'groq',
  'huggingface',
  'kimi-coding',
  'meta',
  'minimax',
  'minimax-cn',
  'mistral',
  'moonshotai',
  'moonshotai-cn',
  'nvidia',
  'openai',
  'openai-codex',
  'opencode',
  'openrouter',
  'qwen-token-plan',
  'radius',
  'together',
  'typesafe',
  'vercel-ai-gateway',
  'xai',
  'xiaomi',
];

/** Names the bridge never registers, from the host catalog plus the static list. */
export function reservedProviderNames(): ReadonlySet<string> {
  const names = new Set<string>(STATIC_RESERVED_PROVIDER_NAMES);
  for (const name of hostCatalog?.providers() ?? []) names.add(name);
  return names;
}

/** One provider's bundled models from the host catalog; empty when no catalog loaded. */
export function builtinModels(provider: string): readonly CatalogModel[] {
  return hostCatalog?.models(provider) ?? [];
}
