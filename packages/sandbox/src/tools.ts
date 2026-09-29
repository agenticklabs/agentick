/**
 * The model-facing sandbox tools. Each handler resolves its harness at
 * dispatch from `ctx.sandbox` via {@link activeSandbox}: the `"primary"`
 * sandbox, else the sole registered one.
 */

import { z } from "zod";
import { createTool } from "@agentick/tool";
import type { ContentBlock } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

import "./augment.js";
import { activeSandbox } from "./bridge.js";

const NO_SANDBOX = [blocks.text("Error: no sandbox available in scope")];

/** Returns stdout, or stderr prefixed with the exit code on failure. */
export const Bash = createTool({
  name: "bash",
  description: "Execute a shell command in the sandbox",
  inputSchema: z.object({
    command: z.string().describe("The shell command to execute"),
    cwd: z.string().optional().describe("Working directory inside the sandbox"),
    timeoutMs: z.number().int().positive().optional(),
  }),
  async handler({ command, cwd, timeoutMs }, { ctx }): Promise<readonly ContentBlock[]> {
    const sandbox = activeSandbox(ctx.sandbox);
    if (!sandbox) return NO_SANDBOX;
    const result = await sandbox.exec({
      command,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    if (result.exitCode === 0) {
      return [blocks.text(result.stdout || "(no output)")];
    }
    return [blocks.text(`(exit ${result.exitCode})\n${result.stderr || result.stdout || ""}`)];
  },
});

export const ReadFile = createTool({
  name: "read_file",
  description: "Read a file from the sandbox workspace",
  inputSchema: z.object({
    path: z.string().describe("Absolute path inside the sandbox"),
  }),
  async handler({ path }, { ctx }): Promise<readonly ContentBlock[]> {
    const sandbox = activeSandbox(ctx.sandbox);
    if (!sandbox) return NO_SANDBOX;
    const content = await sandbox.readFile({ path });
    return [blocks.text(content)];
  },
});

export const WriteFile = createTool({
  name: "write_file",
  description: "Write a file to the sandbox workspace",
  inputSchema: z.object({
    path: z.string(),
    content: z.string(),
  }),
  async handler({ path, content }, { ctx }): Promise<readonly ContentBlock[]> {
    const sandbox = activeSandbox(ctx.sandbox);
    if (!sandbox) return NO_SANDBOX;
    await sandbox.writeFile({ path, content });
    return [blocks.text(`Wrote ${content.length} bytes to ${path}`)];
  },
});

// TODO(sandbox-diff-preview): `confirmationPreview: { type: "diff" }` once the
// tool-executor confirmation seam has a diff-preview slot.
export const EditFile = createTool({
  name: "edit_file",
  description: `Apply surgical text edits to a file. Supports replace, delete, insert, and range operations.

MODES (detected by which fields you set):
- Replace: { old: "target text", new: "replacement" } — find and replace
- Delete: { old: "text to remove", delete: true } — find and delete (trailing newline auto-consumed for complete lines)
- Insert: { old: "anchor", insert: "after", content: "new lines" } — insert before/after anchor
- Append: { insert: "end", content: "new content" } — append to end of file
- Prepend: { insert: "start", content: "new content" } — prepend to start of file
- Rename: { old: "name", new: "newName", all: true } — replace every occurrence
- Range: { from: "start marker", to: "end marker", content: "replacement" } — replace block between markers (inclusive)

MATCHING:
- old/from/to must uniquely match one location (unless all: true)
- Include 1-3 surrounding lines of context for unique identification
- Whitespace- and indentation-tolerant; copy exact text from the file`,
  inputSchema: z.object({
    path: z.string().describe("Path to the file to edit."),
    edits: z
      .array(
        z.object({
          old: z
            .string()
            .optional()
            .describe(
              "Text to find. Required for replace, delete, and insert before/after (the anchor, not replaced).",
            ),
          new: z
            .string()
            .optional()
            .describe("Replacement text. Required for replace. Use delete: true for removal."),
          all: z
            .boolean()
            .optional()
            .describe("Apply to all occurrences. Default: false (requires unique match)."),
          delete: z.boolean().optional().describe("Delete the matched text. Sugar for new: ''."),
          insert: z
            .enum(["before", "after", "start", "end"])
            .optional()
            .describe(
              "Insert mode. 'before'/'after' relative to anchor (old); 'start'/'end' prepend/append to file.",
            ),
          content: z
            .string()
            .optional()
            .describe("Content to insert (insert mode) or replacement block (range mode)."),
          from: z
            .string()
            .optional()
            .describe("Start boundary for range replacement (inclusive). Used with 'to'."),
          to: z.string().optional().describe("End boundary for range replacement (inclusive)."),
        }),
      )
      .min(1),
  }),
  async handler({ path, edits }, { ctx }): Promise<readonly ContentBlock[]> {
    const sandbox = activeSandbox(ctx.sandbox);
    if (!sandbox) return NO_SANDBOX;
    const result = await sandbox.editFile({ path, edits });
    const summary = result.changes
      .map((c) => `line ${c.line}: -${c.removed}/+${c.added}`)
      .join(", ");
    return [
      blocks.text(
        `Applied ${result.applied} edit(s) to ${path}.${summary ? ` Changes: ${summary}` : ""}`,
      ),
    ];
  },
});
