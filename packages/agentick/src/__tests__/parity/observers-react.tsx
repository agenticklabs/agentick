import {
  System,
  Timeline,
  Tool,
  useAgentContext,
  useGuardToolDispatch,
  useOnTickEnd,
  useOnTickStart,
  useOnToolEnd,
} from "agentick/react";

import { observedTools, recordToolEnd, unconfirmedDelete, type Observed } from "./observers.js";

export function reactObserver(observed: Observed) {
  const { submit, deleteAccount } = observedTools(observed);
  function Agent() {
    const ctx = useAgentContext();
    useOnTickStart(() => void observed.log.push("tick-start"));
    useOnToolEnd(recordToolEnd(observed, ctx));
    useGuardToolDispatch(unconfirmedDelete);
    useOnTickEnd(() => void observed.log.push("tick-end"));
    return (
      <>
        <System>Answer, then call submit.</System>
        <Timeline />
        <Tool definition={submit} />
        <Tool definition={deleteAccount} />
      </>
    );
  }
  return <Agent />;
}
