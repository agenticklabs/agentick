/**
 * `defaultComposeRun` — the framework's default `skills.run` composition: one
 * `user`-role message carrying the skill body, a framing line, and the
 * serialized `args` (or an args-free instruction).
 *
 * User role, not system: a run lands after the conversation, and a system
 * message there has no position at the wire — it would merge into the system
 * parameter for every later request, rewriting the cached prefix.
 *
 * The `withSkills({ composeRun })` seam is the truth; an override fully owns
 * composition.
 */

import type { SendInput, Skill } from "@agentick/spec";
import type { SkillRunOptions } from "./handle.js";

const ARGS_FREE_INSTRUCTION = "It takes no arguments. Follow it and produce the result.";

export function defaultComposeRun(skill: Skill, opts: SkillRunOptions): SendInput {
  const task =
    opts.args !== undefined
      ? `Arguments:\n${JSON.stringify(opts.args, null, 2)}`
      : ARGS_FREE_INSTRUCTION;
  const content = `Run the "${skill.name}" skill:\n\n${skill.content}\n\n${task}`;
  // C2 — the skill's tool allowlist is the send's per-execution restriction:
  // only these tools reach the MODEL for this run; dispatch-door tools are
  // unaffected. Populated from Agent Skills `allowed-tools` frontmatter.
  return {
    messages: [{ role: "user", content }],
    ...(skill.allowedTools !== undefined ? { allowedTools: skill.allowedTools } : {}),
    ...(opts.output !== undefined ? { output: opts.output } : {}),
    ...(opts.maxTicks !== undefined ? { maxTicks: opts.maxTicks } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  };
}
