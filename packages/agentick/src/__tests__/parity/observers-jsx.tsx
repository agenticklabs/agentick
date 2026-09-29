/** @jsxImportSource agentick */
import {
  GuardToolDispatch,
  OnTickEnd,
  OnTickStart,
  OnToolEnd,
  System,
  Timeline,
  Tool,
  type AgentContext,
} from "agentick";

import { observedTools, recordToolEnd, unconfirmedDelete, type Observed } from "./observers.js";

export function jsxObserver(observed: Observed) {
  const { submit, deleteAccount } = observedTools(observed);
  function Agent(_props: unknown, ctx: AgentContext) {
    return (
      <>
        <System>Answer, then call submit.</System>
        <Timeline />
        <Tool definition={submit} />
        <Tool definition={deleteAccount} />
        <OnTickStart handler={() => void observed.log.push("tick-start")} />
        <OnToolEnd handler={recordToolEnd(observed, ctx)} />
        <GuardToolDispatch handler={unconfirmedDelete} />
        <OnTickEnd handler={() => void observed.log.push("tick-end")} />
      </>
    );
  }
  return () => <Agent />;
}
