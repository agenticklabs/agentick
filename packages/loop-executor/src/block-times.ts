import type { AdapterDelta, ContentBlock } from "@agentick/spec";

type ProseKind = "text" | "reasoning";

interface Span {
  readonly start: number;
  end?: number;
}

interface ProseSpan extends Span {
  readonly kind: ProseKind;
  filled: boolean;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * When each block of one streamed model response began and ended, read off its
 * stream events and written onto the blocks the response normalizes to as
 * `createdAt` / `completedAt`.
 *
 * A tool call is matched by its call id. Text and reasoning carry no id past
 * normalization, so the nth non-empty streamed block of a kind is the nth
 * output block of that kind; when the counts disagree, that kind is left
 * unstamped rather than given another block's times.
 */
export class StreamedBlockTimes {
  private readonly prose = new Map<number, ProseSpan>();
  private readonly calls = new Map<string, Span>();

  observe(delta: AdapterDelta, at: number = Date.now()): void {
    switch (delta.type) {
      case "content-start":
        this.open(delta.blockIndex, "text", at);
        return;
      case "reasoning-start":
        this.open(delta.blockIndex, "reasoning", at);
        return;
      case "content-delta":
        this.fill(delta.blockIndex, "text", delta.delta, at);
        return;
      case "reasoning-delta":
        this.fill(delta.blockIndex, "reasoning", delta.delta, at);
        return;
      case "content":
        if (delta.content.type === "text")
          this.close(delta.blockIndex, "text", delta.content.text, at);
        return;
      case "reasoning":
        this.close(delta.blockIndex, "reasoning", delta.reasoning, at);
        return;
      case "content-end":
      case "reasoning-end": {
        const span = this.prose.get(delta.blockIndex);
        if (span !== undefined) span.end ??= at;
        return;
      }
      case "tool-call-start":
        if (!this.calls.has(delta.callId)) this.calls.set(delta.callId, { start: at });
        return;
      case "tool-call-end":
      case "tool-call": {
        const span = this.calls.get(delta.callId);
        if (span === undefined) this.calls.set(delta.callId, { start: at, end: at });
        else span.end ??= at;
        return;
      }
      default:
        return;
    }
  }

  /** `output` with each block's times; a block that already carries a time keeps it. `endedAt` closes a block whose end never streamed. */
  stamp(output: readonly ContentBlock[], endedAt: number = Date.now()): readonly ContentBlock[] {
    const queues = new Map<ProseKind, Span[]>();
    for (const kind of ["text", "reasoning"] as const) {
      const spans = [...this.prose.entries()]
        .filter(([, span]) => span.kind === kind && span.filled)
        .sort(([a], [b]) => a - b)
        .map(([, span]) => span);
      if (spans.length === output.filter((block) => block.type === kind).length)
        queues.set(kind, spans);
    }
    return output.map((block) => {
      const span =
        block.type === "tool_use"
          ? this.calls.get(block.toolUseId)
          : block.type === "text" || block.type === "reasoning"
            ? queues.get(block.type)?.shift()
            : undefined;
      if (span === undefined) return block;
      return {
        ...block,
        createdAt: block.createdAt ?? iso(span.start),
        completedAt: block.completedAt ?? iso(span.end ?? endedAt),
      };
    });
  }

  private open(index: number, kind: ProseKind, at: number): ProseSpan {
    const existing = this.prose.get(index);
    if (existing !== undefined && existing.kind === kind) return existing;
    const span: ProseSpan = { kind, start: at, filled: false };
    this.prose.set(index, span);
    return span;
  }

  private fill(index: number, kind: ProseKind, delta: string, at: number): void {
    const span = this.open(index, kind, at);
    if (delta.length > 0) span.filled = true;
  }

  private close(index: number, kind: ProseKind, whole: string, at: number): void {
    const span = this.open(index, kind, at);
    span.filled = whole.length > 0;
    span.end ??= at;
  }
}
