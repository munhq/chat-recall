/**
 * Generic bridge: a ToolBackend's canonical event stream → the {messages} shape
 * the sync/parse layer (parseTranscript → buildConversationSync) consumes.
 *
 * This is what lets parseTranscript handle ANY registered backend without a
 * hand-written per-tool parser. It exists because agy (Antigravity) was added as
 * a full ToolBackend but parseTranscript's hardcoded per-tool switch had no agy
 * branch, so every agy session parsed to null and never synced. Routing unknown
 * tools through readEvents → this converter closes that class of bug for the
 * next backend too (the ToolBackend promise: add a tool = write only the adapter).
 *
 * Grouping mirrors how a conversation reads:
 *   user           → a user message
 *   assistant_text → starts an assistant message
 *   tool_use       → a ToolCall on the current assistant message
 *   tool_result    → attached to its ToolCall by toolUseId
 *   summary        → a summary message
 */
import type { CanonicalEvent } from '../core/tool-backend.js';
import type { TranscriptMessage, ToolCall } from './types.js';

export function canonicalEventsToMessages(events: CanonicalEvent[]): TranscriptMessage[] {
  const builder = new EventMessageBuilder();
  for (const e of events) builder.add(e);
  return builder.messages;
}

/** Turns canonical events into messages, one event at a time. */
export class EventMessageBuilder {
  readonly messages: TranscriptMessage[] = [];
  /** The assistant message that the next tool call joins. */
  private cur: TranscriptMessage | null = null;
  private readonly calls = new Map<string, ToolCall>();
  private readonly ids = new WeakMap<ToolCall, string>();

  constructor(private readonly cut: (v: unknown) => unknown = (v) => v, private readonly cutText: (v: unknown) => unknown = (v) => v) {}

  add(e: CanonicalEvent): void {
    const text = (): string => this.cutText(e.text ?? '') as string;
    switch (e.kind) {
      case 'user':
        this.cur = null;
        this.messages.push({ line: e.line, role: 'user', content: text(), timestamp: e.tsIso, ...(e.origin ? { origin: e.origin } : {}) });
        break;
      case 'assistant_text':
        this.cur = { line: e.line, role: 'assistant', content: text(), timestamp: e.tsIso };
        this.messages.push(this.cur);
        break;
      case 'tool_use': {
        if (!this.cur) { this.cur = { line: e.line, role: 'assistant', content: '', timestamp: e.tsIso }; this.messages.push(this.cur); }
        const tc: ToolCall = { name: e.toolName ?? '', input: this.cut(e.toolInput) };
        (this.cur.toolCalls ??= []).push(tc);
        if (e.toolUseId) { this.calls.set(e.toolUseId, tc); this.ids.set(tc, e.toolUseId); }
        break;
      }
      case 'tool_result': {
        const tc = e.toolUseId ? this.calls.get(e.toolUseId) : undefined;
        if (tc) { tc.result = this.cut(e.resultBody); if (e.resultIsError !== undefined) tc.isError = e.resultIsError; }
        break;
      }
      case 'summary':
        this.cur = null;
        this.messages.push({ line: e.line, role: 'summary', content: text() });
        break;
    }
  }

  /** Whether a later event can still change this message. */
  open(m: TranscriptMessage): boolean { return m === this.cur; }

  /** Forget messages that left the builder. */
  release(gone: readonly TranscriptMessage[]): void {
    for (const m of gone) {
      if (m === this.cur) this.cur = null;
      for (const call of m.toolCalls ?? []) {
        const id = this.ids.get(call);
        if (id !== undefined && this.calls.get(id) === call) this.calls.delete(id);
      }
    }
  }
}
