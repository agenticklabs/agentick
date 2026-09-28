/** @jsxImportSource agentick */
import { System, Timeline } from "agentick";

export const agent = () => (
  <>
    <System>You are terse.</System>
    <message role="user">hi</message>
    <Timeline />
  </>
);
