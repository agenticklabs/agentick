/** @jsxImportSource agentick */
import { GuardToolDispatch, System, Timeline, Tool } from "agentick";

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
  return (
    <>
      <System>{refundInstructions}</System>
      <Timeline />
      <Tool definition={IssueRefund} />
      <GuardToolDispatch handler={fraudGuard} />
    </>
  );
}

export const jsxCheckedRefunds = () => <CheckedRefunds />;
export const jsxGuardedRefunds = () => <GuardedRefunds />;
