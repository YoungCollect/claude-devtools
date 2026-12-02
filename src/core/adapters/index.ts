import { openaiAdapter } from './openai.js';
import { anthropicAdapter } from './anthropic.js';
import type { ProviderAdapter, StreamBlockEvent } from './types.js';
import type {
  AssembledResponse,
  ProviderId,
  RequestInspection,
  TransportRecord,
} from '../types.js';

/**
 * Wire format selection stays
 * local here while the rest of the core consumes a small neutral interface.
 */
const ADAPTERS: ProviderAdapter[] = [anthropicAdapter, openaiAdapter];

/** Returns the first provider adapter that can reconstruct this exchange. */
export function findAdapter(record: TransportRecord): ProviderAdapter | undefined {
  return ADAPTERS.find((candidate) => (record.provider === 'unknown' || record.provider === candidate.id) && candidate.claimsPath(record.path));
}

/** Rebuilds pending subagent calls using the conversation's original provider. */
export function isSubagentTool(toolName: string, provider: ProviderId | undefined): boolean {
  return ADAPTERS.some((adapter) => adapter.id === provider && adapter.isSubagentTool(toolName));
}

export function inspectRequest(record: TransportRecord): RequestInspection | undefined {
  return findAdapter(record)?.inspectRequest(record);
}

/**
 * Converts provider-specific SSE frames into a provider-neutral response model.
 * The API sends this model to the UI, so React never interprets wire protocols.
 */
export function assembleStreamResponse(record: TransportRecord): AssembledResponse | undefined {
  if (!record.isStream) return undefined;
  const adapter = findAdapter(record);
  if (!adapter) return undefined;

  const blocks = new Map<
    number,
    { index: number; kind: string; name?: string; text: string }
  >();
  let stopReason: string | undefined;

  for (const event of adapter.parseStreamFrames(record.sseFrames)) {
    applyEvent(blocks, event);
    if (event.type === 'message_delta' && event.stopReason) stopReason = event.stopReason;
  }

  return {
    blocks: [...blocks.values()].sort((a, b) => a.index - b.index),
    stopReason,
  };
}

function applyEvent(
  blocks: Map<number, { index: number; kind: string; name?: string; text: string }>,
  event: StreamBlockEvent,
): void {
  if (event.index === undefined) return;
  if (event.type === 'block_start') {
    blocks.set(event.index, {
      index: event.index,
      kind: event.kind ?? 'assistant',
      text: event.text ?? '',
      ...(event.toolName !== undefined ? { name: event.toolName } : {}),
    });
    return;
  }
  if (event.type === 'block_stop' && event.kind) {
    const block = blocks.get(event.index) ?? { index: event.index, kind: event.kind, name: event.toolName, text: '' };
    if (event.text !== undefined) block.text = event.text;
    if (event.toolInput !== undefined) {
      block.text = typeof event.toolInput === 'string' ? event.toolInput : JSON.stringify(event.toolInput);
    }
    blocks.set(event.index, block);
    return;
  }
  if (event.type === 'block_delta') {
    const block = blocks.get(event.index);
    if (block) block.text += event.text ?? '';
  }
}
