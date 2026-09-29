/** @jsxImportSource agentick */
import {
  GuardToolDispatch,
  OnTickEnd,
  OnTickStart,
  OnToolEnd,
  System,
  Timeline,
  Tool,
} from "agentick";

import { observedTools, recordToolEnd, unconfirmedDelete, type Observed } from "./observers.js";

export function jsxObserver(observed: Observed) {
  const { submit, deleteAccount } = observedTools(observed);
  function Agent() {
    return (
      <>
        <System>Answer, then call submit.</System>
        <Timeline />
        <Tool definition={submit} />
        <Tool definition={deleteAccount} />
        <OnTickStart handler={() => void observed.log.push("tick-start")} />
        <OnToolEnd handler={recordToolEnd(observed)} />
        <GuardToolDispatch handler={unconfirmedDelete} />
        <OnTickEnd handler={() => void observed.log.push("tick-end")} />
      </>
    );
  }
  return () => <Agent />;
}
