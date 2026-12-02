import { mergeUsage } from './trace-builder.js';
import type { Conversation, StateSnapshot, TraceNode, TransportRecord, TransportSummary } from './types.js';

// Codex starts title generation alongside the opening turn. An old identical
// opening in the same workspace is not evidence that today's title belongs to it.
const OPENING_WINDOW_MS = 60_000;

/** Group independent wire threads for display, without changing transcript reconstruction. */
export class ConversationView {
  readonly state: StateSnapshot;
  private readonly children = new Map<string, Conversation[]>();
  private readonly background = new Set<string>();
  private readonly displayedTurns = new Map<string, { conversationId: string; turnIndex: number }>();

  constructor(snapshot: StateSnapshot) {
    const openings = new Map<string, Conversation[]>();
    for (const chat of snapshot.conversations) {
      if (chat.background) this.background.add(chat.id);
      else if (chat.activityKey) {
        const group = openings.get(chat.activityKey) ?? [];
        group.push(chat);
        openings.set(chat.activityKey, group);
      }
    }

    const owners: Record<string, string> = {};
    for (const chat of snapshot.conversations) {
      if (!chat.background || !chat.activityKey) continue;
      const candidates = (openings.get(chat.activityKey) ?? []).filter(main =>
        Math.abs(main.startedAt - chat.startedAt) <= OPENING_WINDOW_MS);
      if (candidates.length !== 1) continue;
      const owner = candidates[0]!;
      owners[chat.id] = owner.id;
      const group = this.children.get(owner.id) ?? [];
      group.push(chat);
      this.children.set(owner.id, group);
    }
    if (!this.children.size) {
      this.state = snapshot;
      return;
    }

    const grouped = new Map<string, TransportSummary[]>();
    for (const request of snapshot.transport) {
      if (!request.conversationId) continue;
      const id = owners[request.conversationId] ?? request.conversationId;
      if (!this.children.has(id)) continue;
      const group = grouped.get(id) ?? [];
      group.push(request);
      grouped.set(id, group);
    }
    for (const [conversationId, requests] of grouped) {
      let next = 0;
      let sideCount = 0;
      for (const request of requests.sort((a, b) => a.startedAt - b.startedAt)) {
        if (request.conversationId === conversationId) {
          // Preserve gaps from evicted requests in the primary trace.
          next = Math.max(next, (request.turnIndex ?? 0) + sideCount);
        } else {
          sideCount++;
        }
        this.displayedTurns.set(request.id, { conversationId, turnIndex: next++ });
      }
    }

    this.state = {
      ...snapshot,
      activityOwners: owners,
      transport: snapshot.transport.map(request => this.transport(request)),
      conversations: snapshot.conversations.filter(chat => !owners[chat.id]).map(chat => {
        const children = this.children.get(chat.id);
        if (!children) return chat;
        const combined = { ...chat };
        for (const child of children) {
          combined.updatedAt = Math.max(combined.updatedAt, child.updatedAt);
          combined.nodeCount += child.nodeCount;
          combined.requestCount += child.requestCount;
          combined.usage = mergeUsage(combined.usage, child.usage, true);
        }
        return combined;
      }),
    };
  }

  memberIds(id: string): string[] {
    return [id, ...(this.children.get(id) ?? []).map(child => child.id)];
  }

  nodes(id: string, read: (id: string) => TraceNode[]): TraceNode[] {
    const members = this.memberIds(id);
    if (members.length === 1 && !this.background.has(id)) return read(id);
    return members.flatMap(member => this.background.has(member)
      ? read(member).map(node => ({ ...node, conversationId: id, sideCall: true }))
      : read(member)).sort((a, b) => a.ts - b.ts);
  }

  transport<T extends TransportSummary | TransportRecord>(record: T): T {
    const turn = this.displayedTurns.get(record.id);
    return turn ? { ...record, ...turn } : record;
  }
}
