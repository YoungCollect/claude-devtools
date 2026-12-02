/** OpenAI Responses API over HTTP/SSE, as used by Codex CLI. */
import { fingerprint } from '../fingerprint.js';
import { splitTaggedUserContent } from '../tagged-content.js';
import type { SseFrame, TokenUsage } from '../types.js';
import type { HistoryItem, ProviderAdapter, StreamBlockEvent } from './types.js';
import { asArray, asRecord, asString, numberOrUndefined, pathname } from './wire.js';

type OutputBlock = Pick<StreamBlockEvent, 'text' | 'toolName' | 'toolUseId' | 'toolInput'> & {
  kind: 'assistant' | 'thinking' | 'tool_call';
};

function outputFingerprint(block: Pick<StreamBlockEvent, 'kind' | 'toolUseId' | 'text' | 'toolInput' | 'toolName'>): string {
  return block.kind === 'tool_call'
    ? fingerprint(block.kind, block.toolUseId, block.toolName, block.toolInput)
    : fingerprint(block.kind, block.text);
}

function parseArguments(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function partsText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  const parts = asArray(value).flatMap((part) => {
    const entry = asRecord(part);
    const text = asString(entry?.text) ?? asString(entry?.refusal);
    return text === undefined ? [] : [text];
  });
  return parts.length ? parts.join('') : undefined;
}

function outputBlock(value: unknown): OutputBlock | undefined {
  const item = asRecord(value);
  if (!item) return undefined;
  switch (item.type) {
    case 'message':
      return { kind: 'assistant', text: partsText(item.content) };
    case 'reasoning':
      return { kind: 'thinking', text: partsText(item.summary) ?? partsText(item.content) };
    case 'function_call':
    case 'custom_tool_call':
      return {
        kind: 'tool_call', toolUseId: asString(item.call_id), toolName: asString(item.name),
        toolInput: item.type === 'function_call' ? parseArguments(item.arguments) : item.input,
      };
    default:
      return undefined;
  }
}

function codexUserSegments(text: string) {
  // Codex wraps repository instructions in its own Markdown heading and
  // XML envelope. The user may also send ordinary Markdown or discuss AGENTS.md.
  if (/^# AGENTS\.md instructions for [^\r\n]+\r?\n\s*<INSTRUCTIONS>[\s\S]*<\/INSTRUCTIONS>\s*$/.test(text)) {
    return [{ kind: 'context' as const, contextTag: 'AGENTS.md', text }];
  }
  return splitTaggedUserContent(text);
}

function turnMetadata(body: Record<string, unknown> | undefined, headers: Record<string, string>) {
  const metadata = asRecord(body?.client_metadata);
  const raw = metadata?.['x-codex-turn-metadata'] ?? headers['x-codex-turn-metadata'];
  return asRecord(parseArguments(raw));
}

function inputHistory(value: unknown): HistoryItem[] {
  if (typeof value === 'string') {
    return [{ kind: 'user', fp: fingerprint('user', value), text: value, sourcePath: ['input'] }];
  }
  return asArray(value).flatMap((raw, index): HistoryItem[] => {
    const item = asRecord(raw);
    if (!item) return [];
    const path = ['input', index];
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      const id = asString(item.call_id);
      return [{ kind: 'tool_result', fp: fingerprint('tool_result', id, item.output),
        toolUseId: id, toolResult: item.output, sourcePath: [...path, 'output'] }];
    }
    if (item.role === 'developer' || item.role === 'system' || item.role === 'user') {
      const kind = item.role === 'user' ? 'user' : 'system';
      const parts = typeof item.content === 'string' ? [item.content] : asArray(item.content);
      return parts.flatMap((part, partIndex): HistoryItem[] => {
        const text = asString(part) ?? asString(asRecord(part)?.text);
        if (text === undefined) return [];
        return [{ kind, fp: fingerprint(item.role, text), text,
          segments: kind === 'user' ? codexUserSegments(text) : [{ kind, text, systemSource: 'message' }],
          sourcePath: typeof item.content === 'string' ? [...path, 'content'] : [...path, 'content', partIndex] }];
      });
    }
    const block = outputBlock(item.role === 'assistant' ? { ...item, type: 'message' } : item);
    if (!block || (block.kind !== 'tool_call' && !block.text)) return [];
    return [{ ...block, fp: outputFingerprint(block), sourcePath: path }];
  });
}

// A title thread quotes the opening user message in a distinct template. Its
// own thread_id and window_id are unrelated to those of the regular thread.
function activityKey(
  history: HistoryItem[],
  metadata: Record<string, unknown> | undefined,
  route: string,
  launch: string | undefined,
) {
  const source = metadata?.thread_source;
  if (source !== 'thread_title' && source !== 'user') return undefined;
  const workspaces = Object.keys(asRecord(metadata?.workspaces) ?? {}).sort();
  const installation = asString(metadata?.installation_id);
  if (!launch && (!installation || !workspaces.length)) return undefined;

  let opening: string | undefined;
  for (const item of history) {
    if (item.kind !== 'user') continue;
    const text = item.segments
      ? item.segments.filter(segment => segment.kind === 'user').map(segment => segment.text).join('')
      : item.text;
    if (text) {
      opening = text;
      break;
    }
  }
  if (!opening) return undefined;
  if (source === 'thread_title') {
    const marker = /\r?\n\r?\nUser prompt:\r?\n/i.exec(opening);
    if (!marker) return undefined;
    opening = opening.slice(marker.index + marker[0].length);
  }
  return opening ? fingerprint('codex title', route, launch, installation, workspaces, opening) : undefined;
}

function usage(value: unknown): TokenUsage | undefined {
  const counts = asRecord(value);
  if (!counts) return undefined;
  return {
    inputTokens: numberOrUndefined(counts.input_tokens),
    outputTokens: numberOrUndefined(counts.output_tokens),
    cacheReadInputTokens: numberOrUndefined(asRecord(counts.input_tokens_details)?.cached_tokens),
  };
}

function finish(response: Record<string, unknown>, t: number): StreamBlockEvent[] {
  const events: StreamBlockEvent[] = [];
  asArray(response.output).forEach((item, index) => {
    const block = outputBlock(item);
    if (block) events.push({ type: 'block_stop', ...block, index, t });
  });
  events.push({ type: 'message_delta', usage: usage(response.usage),
    stopReason: asString(asRecord(response.incomplete_details)?.reason) ?? asString(response.status), t });
  return events;
}

function parseFrame(frame: SseFrame): StreamBlockEvent[] {
  const data = asRecord(frame.data);
  if (!data) return [];
  const type = asString(data.type) ?? frame.event;
  const t = frame.t;
  const index = numberOrUndefined(data.output_index);
  const response = asRecord(data.response);
  switch (type) {
    case 'response.created':
      return [{ type: 'message_start', model: asString(response?.model), t }];
    case 'response.output_item.added':
    case 'response.output_item.done': {
      const block = outputBlock(data.item);
      if (!block || index === undefined) return [];
      if (type === 'response.output_item.done') return [{ ...block, type: 'block_stop', index, t }];
      // Tool arguments arrive as deltas. The initial item usually has an empty placeholder.
      return [{ ...block, toolInput: undefined, type: 'block_start', index, t }];
    }
    case 'response.output_text.delta':
    case 'response.refusal.delta':
    case 'response.reasoning_summary_text.delta':
    case 'response.reasoning_text.delta':
    case 'response.function_call_arguments.delta':
    case 'response.custom_tool_call_input.delta':
      return [{ type: 'block_delta', text: asString(data.delta), index, t }];
    case 'response.completed':
    case 'response.incomplete':
      return response ? finish(response, t) : [];
    case 'response.failed':
    case 'error':
      return [{ type: 'error', error: asString(asRecord(response?.error)?.message) ??
        asString(asRecord(data.error)?.message) ?? asString(data.message) ?? 'Responses API error', t }];
    default:
      return [];
  }
}

export const openaiAdapter: ProviderAdapter = {
  id: 'openai',
  claimsPath: (path) => /^\/codex\/(?:chatgpt|api|custom)\/responses$/.test(pathname(path)),
  parseRequest(record) {
    const body = asRecord(record.requestBody);
    const system = asString(body?.instructions);
    const metadata = turnMetadata(body, record.requestHeaders);
    const titleThread = metadata?.thread_source === 'thread_title';
    const history = inputHistory(body?.input);
    return {
      provider: 'openai', agent: 'codex', model: asString(body?.model),
      sessionId: record.requestHeaders['thread-id'] ?? record.requestHeaders.thread_id ??
        record.requestHeaders.session_id ?? record.requestHeaders['session-id'],
      kind: titleThread ? 'utility' : body && (Array.isArray(body.input) || typeof body.input === 'string') ? 'conversation' : 'other',
      standaloneActivity: titleThread ? 'Codex session title' : undefined,
      activityKey: activityKey(history, metadata, pathname(record.path), record.requestHeaders['x-claude-devtools-launch-id']),
      system, systemFp: fingerprint('instructions', system), history,
    };
  },
  inspectRequest(record) {
    const body = asRecord(record.requestBody);
    if (!body) return undefined;
    const tools = asArray(body.tools);
    return {
      summary: [
        { label: 'model', value: asString(body.model) ?? '—' },
        { label: 'input items', value: String(typeof body.input === 'string' ? 1 : asArray(body.input).length) },
        { label: 'tools', value: String(tools.length) },
        { label: 'stream', value: String(body.stream ?? false) },
      ],
      toolNames: tools.map((tool) => asString(asRecord(tool)?.name) ?? asString(asRecord(tool)?.type) ?? '?'),
      systemText: asString(body.instructions),
      bodyFields: {
        system: typeof body.instructions === 'string' ? 'instructions' : undefined,
        history: body.input !== undefined ? 'input' : undefined,
        tools: Array.isArray(body.tools) ? 'tools' : undefined,
      },
    };
  },
  parseStreamFrames: (frames) => frames.flatMap(parseFrame),
  parseResponseBody(record) {
    const body = asRecord(record.responseBody);
    if (!body) return [];
    const t = record.timing.endedAt ?? Date.now();
    if (body.error) return [{ type: 'error', error: asString(asRecord(body.error)?.message) ?? 'Responses API error', t }];
    return [{ type: 'message_start', model: asString(body.model), t }, ...finish(body, t)];
  },
  fingerprintBlock: outputFingerprint,
  isSubagentTool: () => false,
};
