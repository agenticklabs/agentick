import {
  System,
  Timeline,
  Tool,
  useGuardToolDispatch,
  useOnTickEnd,
  useOnTickStart,
  useOnToolEnd,
} from "agentick/react";

import { observedTools, recordToolEnd, unconfirmedDelete, type Observed } from "./observers.js";

export function reactObserver(observed: Observed) {
  const { submit, deleteAccount } = observedTools(observed);
  function Agent() {
    useOnTickStart(() => void observed.log.push("tick-start"));
    useOnToolEnd(recordToolEnd(observed));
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
