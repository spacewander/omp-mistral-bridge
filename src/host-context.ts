/**
 * Host-context compatibility.
 *
 * Pi invokes an extension `streamSimple` with a normalized `TranscriptContext`:
 * the system prompt and the tool declarations live in leading `system`
 * messages. omp passes the same information as top-level `Context` fields
 * (`systemPrompt`, `tools`). The provider reads both shapes here, so one
 * adapter serves either host.
 */
import type { Message, Tool } from '@earendil-works/pi-ai';

/** The context fields the provider reads, as either host supplies them. */
export interface HostContext {
  readonly messages: readonly Message[];
  readonly systemPrompt?: string | readonly string[] | undefined;
  readonly tools?: readonly Tool[] | undefined;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => block as { type?: unknown; text?: unknown })
    .filter(
      (block): block is { type: 'text'; text: string } =>
        block.type === 'text' && typeof block.text === 'string'
    )
    .map((block) => block.text)
    .join('\n');
}

/**
 * The current system prompt: the host field when the host passes one,
 * otherwise the replayed `system` messages (later `content` appended,
 * `sections` resolved by name — Pi's transcript semantics).
 */
export function currentSystemPrompt(context: HostContext): string {
  const prompt = context.systemPrompt;
  if (typeof prompt === 'string') return prompt;
  if (prompt !== undefined) return prompt.filter((part) => part.length > 0).join('\n\n');

  const parts: string[] = [];
  const sections = new Map<string, string>();
  for (const message of context.messages) {
    if (message.role !== 'system') continue;
    const text = contentText(message.content);
    if (text.length > 0) parts.push(text);
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      if (value === null) sections.delete(name);
      else sections.set(name, value);
    }
  }
  parts.push(...sections.values());
  return parts.filter((part) => part.length > 0).join('\n\n');
}

/** The current tool declarations: the host field when present, otherwise the transcript's tool deltas. */
export function currentTools(context: HostContext): Tool[] {
  if (context.tools !== undefined) return [...context.tools];
  const tools = new Map<string, Tool>();
  for (const message of context.messages) {
    if (message.role !== 'system') continue;
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
  }
  return [...tools.values()];
}
