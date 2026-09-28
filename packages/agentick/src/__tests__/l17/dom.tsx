import { createApp } from "agentick";

export const page = (
  <main>
    <h1>Agents</h1>
    {/* @ts-expect-error — agent intrinsics don't exist in React DOM files */}
    <message role="user">hi</message>
  </main>
);

export const start = () => createApp(() => null);
