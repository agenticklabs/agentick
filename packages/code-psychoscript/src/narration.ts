/**
 * What one execution wrote, cut at the `outputBytes` ceiling. stdout and stderr share the
 * ceiling, and a cut lands between code points, so no character is split. The ceiling lives
 * with the run, not the context: a resumed run spends only what its first part left over.
 */

import type { CodeStream } from "@agentick/code";

const encoder = new TextEncoder();

export interface OutputCeiling {
  readonly limit: number | null;
  /** UTF-8 bytes already kept by earlier parts of this run. */
  readonly spent: number;
}

export class Narration {
  private stdout = "";
  private stderr = "";
  private readonly cut = new Set<CodeStream>();
  private kept = 0;

  constructor(private readonly ceiling: OutputCeiling) {}

  write(stream: CodeStream, text: string): void {
    const room =
      this.ceiling.limit === null ? Infinity : this.ceiling.limit - this.ceiling.spent - this.kept;
    const taken = prefixWithin(text, room);
    if (taken.text.length < text.length) this.cut.add(stream);
    this.kept += taken.bytes;
    if (stream === "stdout") this.stdout += taken.text;
    else this.stderr += taken.text;
  }

  /** Bytes this part of the run kept, for the next part's ceiling. */
  get spent(): number {
    return this.ceiling.spent + this.kept;
  }

  output(): {
    readonly stdout: string;
    readonly stderr: string;
    readonly truncated: readonly CodeStream[];
  } {
    return { stdout: this.stdout, stderr: this.stderr, truncated: [...this.cut] };
  }
}

function prefixWithin(
  text: string,
  room: number,
): { readonly text: string; readonly bytes: number } {
  const whole = encoder.encode(text).length;
  if (whole <= room) return { text, bytes: whole };
  let bytes = 0;
  let end = 0;
  for (const point of text) {
    const size = encoder.encode(point).length;
    if (bytes + size > room) break;
    bytes += size;
    end += point.length;
  }
  return { text: text.slice(0, end), bytes };
}
