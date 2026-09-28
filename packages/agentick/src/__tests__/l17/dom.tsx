import { createApp } from "agentick";
import { createApp as createReactApp } from "agentick/react";

export const page = (
  <main>
    <h1>Agents</h1>
    {/* @ts-expect-error — agent intrinsics don't exist in React DOM files */}
    <message role="user">hi</message>
  </main>
);

export const start = () => [createApp(() => null), createReactApp(<main />)];
