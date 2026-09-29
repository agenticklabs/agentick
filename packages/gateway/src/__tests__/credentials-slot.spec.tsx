/**
 * ADR 107 §1 — the credentials slot: both levels, ONE harness.
 *
 * The load-bearing case is the last one. `registerNamespace` resolves by
 * proximity in the bridge tree, so an app that built its own harness would not
 * COLLIDE with the gateway's — it would occlude it wholesale, and every
 * gateway-registered provider would silently vanish for that app. The gateway
 * therefore constructs, and an app contributes into what it inherits.
 */

import React from "react";
import { describe, expect, it } from "vitest";
import { waitFor } from "@agentick/utils/testing";
import { defineCredentialProvider, EPHEMERAL_NAMESPACE } from "@agentick/credentials";
import { DuplicateCredentialNamespace, UnknownCredentialNamespace } from "@agentick/credentials";
import { reactCompiler } from "@agentick/compiler-react";
import { createGateway } from "../index.js";

const Agent = (): React.ReactElement =>
  React.createElement("section" as never, { id: "system", audience: "model" }, "hi");

const provider = (namespace: string, value: string) =>
  defineCredentialProvider({
    namespace,
    backend: "test",
    get: () => Promise.resolve(value),
  });

describe("the credentials slot", () => {
  it("is always present, seeded with ephemeral, even when nothing is configured", async () => {
    const gateway = await createGateway({});
    try {
      expect(gateway.credentials).toBeDefined();
      expect(gateway.credentials.namespaces).toContain(EPHEMERAL_NAMESPACE);
      // A namespace nobody wired is a composition bug, not an empty read.
      await expect(gateway.credentials.get("nope", "k")).rejects.toBeInstanceOf(
        UnknownCredentialNamespace,
      );
    } finally {
      await gateway.close();
    }
  });

  it("registers gateway-level providers", async () => {
    const gateway = await createGateway({ credentials: [provider("acme", "gw-token")] });
    try {
      expect(await gateway.credentials.get("acme", "anything")).toBe("gw-token");
    } finally {
      await gateway.close();
    }
  });

  it("a hosted app SHARES the gateway's harness — one registry, not two", async () => {
    const gateway = await createGateway({ credentials: [provider("acme", "gw-token")] });
    await gateway.listen();
    try {
      const app = await gateway.createApp(React.createElement(Agent), {
        appId: "a1",
        compiler: reactCompiler(),
      });

      // Same instance, so the gateway's providers are reachable from the app —
      // the occlusion this design exists to prevent.
      expect(app.credentials).toBe(gateway.credentials);
      expect(await app.credentials.get("acme", "k")).toBe("gw-token");
    } finally {
      await gateway.close();
    }
  });

  it("a hosted app's providers register into the gateway's harness", async () => {
    const gateway = await createGateway({});
    await gateway.listen();
    try {
      const app = await gateway.createApp(React.createElement(Agent), {
        appId: "a1",
        compiler: reactCompiler(),
        credentials: [provider("app-ns", "app-token")],
      });
      await waitFor(() => gateway.credentials.namespaces.includes("app-ns"));
      expect(await gateway.credentials.get("app-ns", "k")).toBe("app-token");
      expect(app.credentials.namespaces).toEqual(gateway.credentials.namespaces);
    } finally {
      await gateway.close();
    }
  });

  it("a standalone app builds its own, seeded the same way", async () => {
    const { createApp } = await import("@agentick/app/react");
    const app = await createApp(React.createElement(Agent), {
      credentials: [provider("local", "app-token")],
    });
    try {
      expect(app.credentials.namespaces).toContain(EPHEMERAL_NAMESPACE);
      expect(await app.credentials.get("local", "k")).toBe("app-token");
    } finally {
      await app.close();
    }
  });

  it("a hosted app claiming a gateway namespace fails construction with the typed error", async () => {
    const gateway = await createGateway({ credentials: [provider("acme", "gw-token")] });
    await gateway.listen();
    try {
      await expect(
        gateway.createApp(React.createElement(Agent), {
          appId: "a1",
          compiler: reactCompiler(),
          credentials: [provider("app-ns", "app-token"), provider("acme", "app-token")],
        }),
      ).rejects.toBeInstanceOf(DuplicateCredentialNamespace);
      expect(gateway.credentials.namespaces).not.toContain("app-ns");
      expect(await gateway.credentials.get("acme", "k")).toBe("gw-token");
    } finally {
      await gateway.close();
    }
  });

  it("a namespace a live hosted app owns rejects a second hosted app", async () => {
    const gateway = await createGateway({});
    await gateway.listen();
    try {
      await gateway.createApp(React.createElement(Agent), {
        appId: "a1",
        compiler: reactCompiler(),
        credentials: [provider("x", "a1-token")],
      });
      await expect(
        gateway.createApp(React.createElement(Agent), {
          appId: "a2",
          compiler: reactCompiler(),
          credentials: [provider("x", "a2-token")],
        }),
      ).rejects.toBeInstanceOf(DuplicateCredentialNamespace);
      expect(await gateway.credentials.get("x", "k")).toBe("a1-token");
    } finally {
      await gateway.close();
    }
  });

  it("closing a hosted app frees its namespaces for the next app on the gateway", async () => {
    const gateway = await createGateway({});
    await gateway.listen();
    try {
      const first = await gateway.createApp(React.createElement(Agent), {
        appId: "a1",
        compiler: reactCompiler(),
        credentials: [provider("x", "a1-token")],
      });
      await first.closeApp();

      await gateway.createApp(React.createElement(Agent), {
        appId: "a2",
        compiler: reactCompiler(),
        credentials: [provider("x", "a2-token")],
      });
      expect(await gateway.credentials.get("x", "k")).toBe("a2-token");
    } finally {
      await gateway.close();
    }
  });

  it("closing a hosted app removes all of its namespaces and none of the gateway's", async () => {
    const gateway = await createGateway({ credentials: [provider("acme", "gw-token")] });
    await gateway.listen();
    try {
      const gatewayNamespaces = gateway.credentials.namespaces;
      const app = await gateway.createApp(React.createElement(Agent), {
        appId: "a1",
        compiler: reactCompiler(),
        credentials: [provider("x", "a1-token"), provider("y", "a1-token")],
      });
      expect(gateway.credentials.namespaces).toEqual([...gatewayNamespaces, "x", "y"]);

      await app.closeApp();

      expect(gateway.credentials.namespaces).toEqual(gatewayNamespaces);
      expect(await gateway.credentials.get("acme", "k")).toBe("gw-token");
    } finally {
      await gateway.close();
    }
  });

  it("a standalone app keeps its own registry through close", async () => {
    const { createApp } = await import("@agentick/app/react");
    const app = await createApp(React.createElement(Agent), {
      credentials: [provider("local", "app-token")],
    });
    const namespaces = app.credentials.namespaces;
    expect(namespaces).toContain("local");

    await app.close();

    expect(app.credentials.namespaces).toEqual(namespaces);
  });

  it("a standalone app listing one namespace twice fails construction with the typed error", async () => {
    const { createApp } = await import("@agentick/app/react");
    await expect(
      createApp(React.createElement(Agent), {
        credentials: [provider("local", "a"), provider("local", "b")],
      }),
    ).rejects.toBeInstanceOf(DuplicateCredentialNamespace);
  });
});
