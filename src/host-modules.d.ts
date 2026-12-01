/**
 * Modules that only one host provides. The runtime import is guarded, so a
 * host without the package falls back to the static catalog instead.
 */
declare module '@oh-my-pi/pi-catalog/models' {
  /** The catalog row fields the bridge reads (a subset of the host's model shape). */
  interface BundledModel {
    readonly id: string;
    readonly reasoning?: boolean | undefined;
    readonly contextWindow?: number | undefined;
    readonly maxTokens?: number | undefined;
    readonly input?: readonly string[] | undefined;
  }

  export function getBundledProviders(): readonly string[];
  export function getBundledModels(provider: string): BundledModel[];
}
