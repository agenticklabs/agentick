/** @jsxImportSource @agentick/compiler */
import { GuardToolDispatch, System, type GuardFn } from "@agentick/compiler";
import type { AgentContext, DispatchInput, DispatchResult } from "@agentick/spec";
import { Tool, type ToolDefinition } from "@agentick/tool";

export function jsxProbe(
  guard: GuardFn<DispatchInput, DispatchResult>,
  ping: ToolDefinition,
  onRender: (ctx: AgentContext) => void,
) {
  function Agent(_props: object, ctx: AgentContext) {
    onRender(ctx);
    return (
      <>
        <System>probe</System>
        <Tool definition={ping} />
        <GuardToolDispatch handler={guard} />
      </>
    );
  }
  return () => <Agent />;
}
