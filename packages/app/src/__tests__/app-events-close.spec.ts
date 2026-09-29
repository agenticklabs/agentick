import React from "react";
import { describe, expect, it } from "vitest";

import { createApp } from "../react.js";

const Agent = (): React.ReactElement => React.createElement("message", { role: "user" }, "hello");

describe("app.events() and closeApp()", () => {
  it("a for-await loop over app.events() exits when the app closes", async () => {
    const app = await createApp(React.createElement(Agent), {});
    let exited = false;
    const loop = (async () => {
      for await (const _event of app.events()) {
        // drain
      }
      exited = true;
    })();

    await app.closeApp();
    await loop;
    expect(exited).toBe(true);
  });

  it("an iterator opened after close is already done", async () => {
    const app = await createApp(React.createElement(Agent), {});
    await app.closeApp();

    const iterator = app.events()[Symbol.asyncIterator]();
    expect(await iterator.next()).toMatchObject({ done: true });
  });
});
