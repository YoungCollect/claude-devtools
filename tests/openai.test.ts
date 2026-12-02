import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';

import { assembleStreamResponse, inspectRequest } from '../src/core/adapters/index.js';
import { groupTraceSections } from '../src/web/trace-groups.js';
import { Store } from '../src/core/store.js';
import { TraceBuilder } from '../src/core/trace-builder.js';
import type { TransportRecord } from '../src/core/types.js';
import { createProxy, serverPort } from '../src/server/proxy.js';
import { CaptureRuntime } from '../src/server/runtime.js';

function request(id: string, thread: string, input: unknown): TransportRecord {
  return {
    id, provider: 'openai', kind: 'other', path: '/codex/api/responses', method: 'POST',
    url: 'https://api.openai.com/v1/responses', requestHeaders: { 'thread-id': thread },
    requestBody: { model: 'test', instructions: 'Synthetic instructions', input, tools: [{ name: 'read' }] },
    isStream: true, sseFrames: [], timing: { startedAt: 50 }, requestBytes: 0, responseBytes: 0,
  };
}

test('Codex tool stream joins a replayed call and its result once, with request drill-down', () => {
  const store = new Store();
  const builder = new TraceBuilder(store);
  const start = { role: 'user', type: 'message', content: [{ type: 'input_text', text: 'Synthetic question' }] };
  const call = { type: 'function_call', call_id: 'call_one', name: 'read', arguments: '{"page":2}' };
  const first = request('r1', 'thread-a', [start]);
  builder.onRequestBody(first);
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"page":' },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '2}' },
    { type: 'response.output_item.done', output_index: 0, item: call },
    { type: 'response.completed', response: { status: 'completed', output: [call],
      usage: { input_tokens: 20, output_tokens: 3, input_tokens_details: { cached_tokens: 8 } } } },
  ];
  for (const data of events) {
    const frame = { data, raw: JSON.stringify(data), t: 55 };
    first.sseFrames.push(frame);
    builder.onStreamFrames(first, [frame]);
  }
  first.timing.endedAt = 60;
  builder.onComplete(first);

  const result = { type: 'function_call_output', call_id: call.call_id, output: 'page two' };
  const next = request('r2', 'thread-a', [start, call, result]);
  builder.onRequestBody(next);
  assert.equal(next.conversationId, first.conversationId);
  const nodes = store.getNodes(next.conversationId!);
  assert.deepEqual(nodes.map(n => n.kind), ['system', 'user', 'tool_call', 'tool_result']);
  assert.deepEqual(nodes[2]?.toolInput, { page: 2 });
  assert.equal(nodes[2]?.producedByRequestId, 'r1');
  assert.equal(nodes[3]?.toolName, 'read');
  assert.equal(nodes[3]?.revealedByRequestId, 'r2');
  assert.deepEqual(nodes[3]?.sourcePath, ['input', 2, 'output']);
  assert.deepEqual(inspectRequest(next)?.bodyFields, { system: 'instructions', history: 'input', tools: 'tools' });
  assert.deepEqual(first.usage, { inputTokens: 20, outputTokens: 3, cacheReadInputTokens: 8 });
  assert.equal(assembleStreamResponse(first)?.blocks[0]?.text, '{"page":2}');

  const concurrent = request('r3', 'thread-b', [start]);
  builder.onRequestBody(concurrent);
  assert.notEqual(concurrent.conversationId, first.conversationId);
});

test('Codex final items recover absent deltas and surface upstream errors', () => {
  const store = new Store();
  const builder = new TraceBuilder(store);
  const record = request('r', 'a', 'Hello');
  builder.onRequestBody(record);
  const items = [
    { type: 'message', content: [{ type: 'output_text', text: 'Final answer' }] },
    { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call_patch', input: 'synthetic patch' },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'A summary' }] },
  ];
  record.isStream = false;
  record.responseBody = { status: 'completed', output: items };
  builder.onComplete(record);
  const nodes = store.getNodes(record.conversationId!);
  assert.deepEqual(nodes.slice(2).map(n => n.kind), ['assistant', 'tool_call', 'thinking']);
  assert.equal(nodes[2]?.text, 'Final answer');
  assert.equal(nodes[3]?.toolInput, 'synthetic patch');
  assert.equal(nodes[4]?.text, 'A summary');
  const failed = request('error', 'b', 'Hello');
  builder.onRequestBody(failed);
  failed.isStream = false;
  failed.status = 429;
  failed.responseBody = { error: { message: 'Synthetic quota limit' } };
  builder.onComplete(failed);
  assert.equal(store.getNodes(failed.conversationId!).at(-1)?.text, 'Synthetic quota limit');
});

test('a shared listener routes Codex models and Responses only to the configured gateway', async () => {
  const received: string[] = [];
  const forwardedLaunchIds: unknown[] = [];
  const claude = createServer((_req, res) => res.end('claude'));
  const codex = createServer((req, res) => {
    received.push(req.url!);
    forwardedLaunchIds.push(req.headers['x-claude-devtools-launch-id']);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'completed', output: [] }));
  });
  await Promise.all([claude, codex].map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))));
  const store = new Store();
  const runtime = new CaptureRuntime({ store, builder: new TraceBuilder(store) });
  const proxy = createProxy({
    host: '127.0.0.1', port: 0, upstream: 'http://127.0.0.1:' + serverPort(claude),
    codexUpstream: 'http://127.0.0.1:' + serverPort(codex) + '/v1', hooks: runtime.hooks,
  });
  try {
    await once(proxy, 'listening');
    const base = 'http://127.0.0.1:' + serverPort(proxy);
    assert.equal(await (await fetch(base + '/v1/models')).text(), 'claude');
    await (await fetch(base + '/codex/custom/models?version=1')).text();
    await (await fetch(base + '/codex/custom/responses', { method: 'POST', headers: { 'x-claude-devtools-launch-id': 'local-only' }, body: JSON.stringify({ model: 'test', input: 'Hello' }) })).text();
    assert.equal((await fetch(base + '/codex/unconfigured/responses')).status, 404);
    assert.deepEqual(forwardedLaunchIds, [undefined, undefined]);
    assert.equal(store.listTransport().at(-1)?.requestHeaders['x-claude-devtools-launch-id'], 'local-only');
    assert.deepEqual(received, ['/v1/models?version=1', '/v1/responses']);
    assert.deepEqual(store.listTransport().map(r => r.provider), ['unknown', 'openai', 'openai']);
    assert.equal(store.listConversations()[0]?.agent, 'codex');
    runtime.clear();
    assert.equal(store.listTransport().length, 0);
    assert.equal(store.listConversations().length, 0);
  } finally {
    await Promise.all([proxy, claude, codex].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  }
});

const repoEnvelope = '# AGENTS.md instructions for /work\n\n<INSTRUCTIONS>\nUse tabs.\n</INSTRUCTIONS>';
const codexInputs = [
  { type: 'message', role: 'user', content: [{ type: 'input_text', text: repoEnvelope }, { type: 'input_text', text: '<environment_context>test</environment_context>' }] },
  { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello codex' }] },
];

test('Codex titles the user turn from human input and identifies detached title threads by metadata', () => {
  const store = new Store();
  const builder = new TraceBuilder(store);
  const main = request('main', 'one', codexInputs);
  builder.onRequestBody(main);
  const side = request('title', 'two', codexInputs);
  side.requestHeaders['x-codex-turn-metadata'] = JSON.stringify({ thread_source: 'thread_title' });
  builder.onRequestBody(side);
  const chats = store.listConversations();
  assert.equal(chats[0]?.title, 'hello codex');
  assert.equal(chats[1]?.background, true);
  assert.equal(side.kind, 'utility');
  assert.equal(chats[1]?.title, 'Codex session title');
  assert.deepEqual(store.getNodes(main.conversationId!).filter(n => n.kind === 'context').map(n => n.contextTag), ['AGENTS.md', 'environment_context']);
  assert.equal(store.getNodes(main.conversationId!).filter(n => n.kind === 'user').length, 1);
  const ordinary = request('literal', 'three', [{ role: 'user', content: repoEnvelope + '\nCan you explain this?' }]);
  builder.onRequestBody(ordinary);
  assert.equal(store.getNodes(ordinary.conversationId!).at(-1)?.kind, 'user');
});

test('Codex decodes unlabelled SSE live across a split prefix and retains it when upstream aborts', async () => {
  let release!: () => void;
  const firstCaptured = new Promise<void>(resolve => { release = resolve; });
  const event = { type: 'response.output_item.done', output_index: 0, item: { type: 'message', content: [{ type: 'output_text', text: 'partial answer' }] } };
  const frame = 'event: response.output_item.done\ndata: ' + JSON.stringify(event) + '\n\n';
  const upstream = createServer((req, res) => {
    if (req.url?.endsWith('?json')) {
      res.writeHead(400).end('{"error":{"message":"invalid request"}}');
      return;
    }
    res.writeHead(200);
    res.write('ev');
    setImmediate(() => res.write(frame.slice(2)));
    firstCaptured.then(() => res.destroy());
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const store = new Store();
  const runtime = new CaptureRuntime({ store, builder: new TraceBuilder(store) });
  const hooks = { ...runtime.hooks, onStreamFrames(record: TransportRecord, frames: TransportRecord['sseFrames']) {
    runtime.hooks.onStreamFrames(record, frames);
    release();
  }};
  const proxy = createProxy({ host: '127.0.0.1', port: 0, upstream: 'http://127.0.0.1:1',
    codexUpstream: 'http://127.0.0.1:' + serverPort(upstream), hooks });
  try {
    await once(proxy, 'listening');
    const url = 'http://127.0.0.1:' + serverPort(proxy) + '/codex/custom/responses';
    const opts = { method: 'POST', body: JSON.stringify({ input: 'Hello', stream: true }), signal: AbortSignal.timeout(3000) };
    const response = await fetch(url, opts);
    assert.equal(await response.text(), frame);
    const record = store.listTransport()[0]!;
    assert.equal(record.isStream, true);
    assert.equal(record.sseFrames.length, 1);
    assert.match(record.error!, /aborted/);
    assert.equal(store.getNodes(record.conversationId!).find(n => n.kind === 'assistant')?.text, 'partial answer');
    await (await fetch(url + '?json', opts)).text();
    const failed = store.listTransport()[1]!;
    assert.equal(failed.isStream, false);
    assert.deepEqual(failed.responseBody, { error: { message: 'invalid request' } });
  } finally {
    release();
    await Promise.all([proxy, upstream].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  }
});

function titleTraffic(id: string, source: 'thread_title' | 'user', prompt: string, startedAt: number, launch?: string) {
  const text = source === 'thread_title' ? 'Generate a title.\n\nUser prompt:\n' + prompt : prompt;
  const record = request(id, id, [{ role: 'user', content: text }]);
  record.requestHeaders['x-codex-turn-metadata'] = JSON.stringify({
    thread_source: source, installation_id: 'local', workspaces: { '/project': {} },
  });
  if (launch) record.requestHeaders['x-claude-devtools-launch-id'] = launch;
  record.timing.startedAt = startedAt;
  return record;
}

test('an independent title thread joins the chat timeline even when it arrives first and aborts', () => {
  const store = new Store();
  const runtime = new CaptureRuntime({ store, builder: new TraceBuilder(store) });
  const side = titleTraffic('title', 'thread_title', 'first\nsecond', 10);
  const main = titleTraffic('chat', 'user', 'first\nsecond', 20);
  for (const record of [side, main]) {
    runtime.hooks.onRequestStart(record);
    runtime.hooks.onRequestBody(record);
  }
  side.error = 'client aborted';
  side.timing.endedAt = 30;
  runtime.hooks.onComplete(side);
  const mainId = main.conversationId!;
  const sideId = side.conversationId!;
  const view = store.conversationView();
  assert.deepEqual(view.state.conversations.map(c => c.id), [mainId]);
  assert.deepEqual(view.state.activityOwners, { [sideId]: mainId });
  assert.deepEqual(view.state.transport.map(r => [r.conversationId, r.turnIndex]), [[mainId, 0], [mainId, 1]]);
  assert.equal(view.transport(main).turnIndex, 1);
  const nodes = view.nodes(mainId, id => store.getNodes(id));
  assert.equal(nodes.filter(n => n.kind === 'user' && !n.sideCall).length, 1);
  assert.ok(nodes.find(n => n.kind === 'error')?.sideCall);
  assert.deepEqual(groupTraceSections(nodes).map(s => s.type), ['background', 'exchange', 'background']);
  assert.equal(side.conversationId, sideId);
  assert.ok(runtime.deleteConversation(mainId));
  runtime.hooks.onComplete(main);
  assert.deepEqual(store.snapshot().conversations, []);
  assert.deepEqual(store.snapshot().transport, []);
});

test('title ownership requires a unique full opening in scope, independent of arrival order or renamed titles', () => {
  const store = new Store();
  const builder = new TraceBuilder(store);
  const add = (record: TransportRecord) => { builder.onRequestBody(record); return record.conversationId!; };
  const prompt = 'a'.repeat(90) + ' last line';
  add(titleTraffic('unrelated launch', 'user', prompt, 1, 'launch B'));
  add(titleTraffic('same title preview', 'user', prompt + '!', 2, 'launch A'));
  add(titleTraffic('old', 'user', prompt, 3, 'launch A'));
  const main = add(titleTraffic('match', 'user', prompt, 90_000, 'launch A'));
  store.getConversation(main)!.title = 'Manually renamed';
  const side = add(titleTraffic('title', 'thread_title', prompt, 92_000, 'launch A'));
  assert.equal(store.snapshot().activityOwners?.[side], main);
  add(titleTraffic('ambiguous', 'user', prompt, 93_000, 'launch A'));
  assert.equal(store.snapshot().activityOwners?.[side], undefined);
  assert.ok(store.snapshot().conversations.some(c => c.id === side));
  assert.ok(store.conversationView().nodes(side, id => store.getNodes(id)).every(n => n.sideCall));
});
