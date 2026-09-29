import { System, Timeline, Tool, useGuardToolDispatch } from "agentick/react";

import { fraudGuard, IssueCheckedRefund, IssueRefund, refundInstructions } from "./decisions.js";

function CheckedRefunds() {
  return (
    <>
      <System>{refundInstructions}</System>
      <Timeline />
      <Tool definition={IssueCheckedRefund} />
    </>
  );
}

function GuardedRefunds() {
  useGuardToolDispatch(fraudGuard);
  return (
    <>
      <System>{refundInstructions}</System>
      <Timeline />
      <Tool definition={IssueRefund} />
    </>
  );
}

export const reactCheckedRefunds = <CheckedRefunds />;
export const reactGuardedRefunds = <GuardedRefunds />;
