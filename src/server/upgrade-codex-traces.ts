import type { DatabaseSync } from 'node:sqlite';

import { findAdapter } from '../core/adapters/index.js';
import { sniffSse, SseParser } from '../core/sse.js';
import { Store } from '../core/store.js';
import { deriveTitle, TraceBuilder } from '../core/trace-builder.js';
import type { Conversation, TraceNode, TransportRecord } from '../core/types.js';
import type { Persistence } from './persistence.js';

/**
 * Version zero stored some Codex event streams as a raw string, without nodes.
 * Reuse the live builder so history replay, tool joins and token accounting
 * agree with new captures. A conversation with evicted inputs cannot be
 * reliably replayed and is left intact.
 */
export function upgradeCodexTraces(db: DatabaseSync, persistence: Persistence): void {
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (version >= 2) return;
  persistence.transaction(() => {
    const rows = db.prepare("SELECT conversation FROM conversations WHERE json_extract(conversation, '$.agent') = 'codex'").all();
    const firstRequest = db.prepare('SELECT id, meta FROM transport WHERE conversation_id = ? ORDER BY started_at, rowid LIMIT 1');
    const setKey = db.prepare("UPDATE conversations SET conversation = json_set(conversation, '$.activityKey', ?) WHERE id = ?");
    for (const row of rows) {
      const original: Conversation = JSON.parse(String(row.conversation));
      if (version === 0) upgradeConversation(db, persistence, original);
      const first = firstRequest.get(original.id);
      if (!first) continue;
      const record: TransportRecord = JSON.parse(String(first.meta));
      if (record.turnIndex !== 0) continue;
      record.requestBody = persistence.loadBodies(record.id)?.requestBody;
      const key = findAdapter(record)?.parseRequest(record).activityKey;
      if (key) setKey.run(key, original.id);
    }
    db.exec('PRAGMA user_version = 2');
  });
}

function upgradeConversation(db: DatabaseSync, persistence: Persistence, original: Conversation): void {
  const rows = db.prepare('SELECT meta FROM transport WHERE conversation_id = ? ORDER BY started_at, rowid').all(original.id);
  if (rows.length < original.requestCount) return;
  const store = new Store(Math.max(1, rows.length));
  const builder = new TraceBuilder(store);
  const recovered = new Set<string>();
  for (const row of rows) {
    const record: TransportRecord = JSON.parse(String(row.meta));
    const bodies = persistence.loadBodies(record.id);
    if (!bodies?.requestBody || record.provider !== 'openai') return;
    Object.assign(record, bodies);
    record.conversationId = undefined;
    record.turnIndex = undefined;
    if (!record.isStream && record.responseBodyRaw && sniffSse(record.responseBodyRaw.slice(0, 64))) {
      const t = record.timing.endedAt ?? record.timing.startedAt;
      const parser = new SseParser();
      const frames = [...parser.push(record.responseBodyRaw.replace(/^\uFEFF/, ''), t), ...parser.end(t)];
      if (frames.some(f => f.data !== undefined)) {
        record.isStream = true;
        record.recoveredStream = true;
        record.sseFrames = frames;
        recovered.add(record.id);
      }
    }
    builder.onRequestBody(record);
    if (record.isStream) builder.onStreamFrames(record, record.sseFrames);
    builder.onComplete(record);
  }

  const { conversations, nodes } = builder.drain();
  const rebuilt = conversations[0];
  if (conversations.length !== 1 || !rebuilt) return;
  const oldNodes: TraceNode[] = db.prepare('SELECT node FROM nodes WHERE conversation_id = ? ORDER BY seq')
    .all(original.id).map(row => JSON.parse(String(row.node)));
  const oldTitle = deriveTitle(oldNodes.filter(n => n.kind === 'user').map(n => ({ kind: 'user', text: n.text })));
  const title = original.title === oldTitle ? rebuilt.conversation.title : original.title;
  const hasInstructions = nodes.some(n => n.contextTag === 'AGENTS.md');
  if (!recovered.size && !hasInstructions && !rebuilt.conversation.background) return;

  // Retain node IDs wherever the same request/body location still exists.
  const bySource = new Map<string, string[]>();
  for (const node of oldNodes) {
    const key = anchor(node);
    const ids = bySource.get(key) ?? [];
    ids.push(node.id);
    bySource.set(key, ids);
  }
  db.prepare('DELETE FROM nodes WHERE conversation_id = ?').run(original.id);
  for (const node of nodes) {
    node.id = bySource.get(anchor(node))?.shift() ?? original.id + '/' + node.id;
    node.conversationId = original.id;
    if (node.producedByRequestId && recovered.has(node.producedByRequestId)) node.durationMs = undefined;
    persistence.saveNode(node);
  }
  persistence.saveConversation({
    ...original, title, nodeCount: nodes.length, usage: rebuilt.conversation.usage,
    background: rebuilt.conversation.background,
  }, { ...rebuilt.state, id: original.id });
  for (const record of store.listTransport()) {
    record.conversationId = original.id;
    persistence.saveTransport(record);
  }
}

function anchor(node: TraceNode): string {
  return JSON.stringify([node.revealedByRequestId, node.producedByRequestId, node.sourcePath ?? node.kind]);
}
