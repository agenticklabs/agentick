# Spec: one augmentation path for the wire (`agentick/wire`)

Status: draft for Ryan, 2026-09-29. Resolves DX-LEDGER N-34. Branch `feat/site-launch` @ `6050ba2f0`.

**Verdict first.** The ledger's proposed fix (one canonical re-exporting module, "augment `agentick/wire` only") does **not** fix N-34. Any augmentation addressed through a re-export is order-dependent against the built-ins' direct augmentations, even when there is only one such path. Reproduced against the real workspace (§3.3): one adopter file augmenting `agentick/server`, listed first in `files`, deletes the `gates/*`, `prompts/*` and `skills/*` rows from the framework's own view. That's 37 errors inside `packages/{gates,prompts,skills}/src/client/`. The only mechanism that survives every order, all three TypeScript versions and duplicated package copies is a **global namespace** (`declare global { namespace Agentick { interface WireMethods … } }`). Built-ins and adopters would write exactly the same augmentation. Confidence: high for the empirical results, moderate for the checker-internals explanation.

---

## 1. Usage (the docs page as it will read)

> ### Add a wire method
>
> Declare the row once, in a file both your server and your browser code import:
>
> ```ts
> // src/wire-contract.ts
> declare global {
>   namespace Agentick {
>     interface WireMethods {
>       "orders/status": {
>         params: { sessionId: string; id: string };
>         result: { status: "pending" | "shipped" };
>       };
>     }
>   }
> }
> export {};
> ```
>
> Serve it:
>
> ```ts
> import "./wire-contract.js";
> import { defineWireExtension } from "agentick/wire";
>
> export const orders = defineWireExtension({
>   name: "@acme/orders",
>   namespace: "orders",
>   methods: {
>     "orders/status": async ({ id }) => ({ status: "pending" }),
>   },
> });
> // createGateway({ wireExtensions: [orders] })
> ```
>
> Call it. The session handle grows `orders.status` with no client code:
>
> ```ts
> import "./wire-contract.js";
> const { status } = await session.orders.status({ id: "o1" });
> ```
>
> `declare module "agentick/…"` and `declare module "@agentick/spec"` are compile errors (`TS2300 Duplicate identifier 'WireMethods'`). `WireMethods` is exported only as a read-only alias.

The built-ins use the same block. `packages/knobs/src/wire-augment.ts` becomes:

```ts
import type { CommandInfo } from "@agentick/spec";

declare global {
  namespace Agentick {
    interface WireMethods {
      "knobs/set": { params: { sessionId: string; id: string; value: unknown }; result: unknown };
      "knobs/commands": {
        params: { sessionId: string };
        result: { commands: readonly CommandInfo[] };
      };
    }
  }
}
```

---

## 2. Inventory (today)

### 2.1 Where the wire vocabulary is defined

All of it lives in `@agentick/spec` (`packages/spec/src/wire/`, 3,032 LOC, re-exported through `spec/src/index.ts` → `wire/index.ts` via `export *`).

| Name                                                               | Kind                                  | Location                                                                            |
| ------------------------------------------------------------------ | ------------------------------------- | ----------------------------------------------------------------------------------- |
| `WireMethods`                                                      | augmentable interface                 | `spec/src/wire/params.ts:921`                                                       |
| `WireMethod` / `WireParams` / `WireResult`                         | derived types                         | `params.ts:1009-1011`                                                               |
| `WireCommandMap` → `CommandRegistry`                               | derived (gateway `wire:<m>` hooks)    | `params.ts:1037`; folded at `runtime/src/substrate/middleware.ts:190`               |
| `WireNotifications`                                                | augmentable interface                 | `spec/src/wire/notifications.ts:124`                                                |
| `ErrorCode`                                                        | `const` object + type (NOT mergeable) | `spec/src/wire/errors.ts:21`, `:55`                                                 |
| `ErrorData`                                                        | augmentable interface                 | `errors.ts:73`                                                                      |
| `WireRpcError`                                                     | class                                 | `errors.ts:98` (`code: ErrorCode`, `:100`)                                          |
| `WireExtension` / `WireExtensionContext`                           | interfaces                            | `spec/src/wire/extension.ts:414`, `:322`; `methods` keyed by `WireMethod` at `:464` |
| `defineWireExtension`                                              | function                              | `extension.ts:615`                                                                  |
| `WireExtensionRegistry`                                            | interface                             | `spec/src/wire/registry.ts:84`                                                      |
| `SessionScopedMethod` / `SessionWireNamespace` (client wire proxy) | derived from `WireMethods`            | `spec/src/client/wire-proxy.ts:50`, `:76`                                           |
| `SessionHandleExtensions` / `SessionHandle`                        | augmentable interface / derived type  | `spec/src/client/handles.ts:191`, `:447`                                            |
| client hook derivation                                             | derived from `WireMethods`            | `spec/src/client/hooks.ts:46`                                                       |
| `client.request<M extends WireMethod>`                             | typed RPC                             | `spec/src/client/client-protocol.ts:268`                                            |
| `forMethod<M extends WireMethod>`                                  | typed client middleware               | `client-core/src/for-method.ts:22`                                                  |

The dependency runs both ways inside spec. `wire/params.ts` imports 12 spec modules (`:9-31`), and `protocol/{gateway,app,session}-harness.ts`, `protocol/identity.ts`, `data/connector.ts` and all of `client/*` import `wire/`.

### 2.2 Who augments today

Every production augmentation targets the **declaring module** `@agentick/spec`:

| Package          | File:line                            | Rows                                        | Pulled in by                                        |
| ---------------- | ------------------------------------ | ------------------------------------------- | --------------------------------------------------- |
| `knobs`          | `knobs/src/wire-augment.ts:16`       | `knobs/set`, `knobs/commands`               | `augment.ts:26`, `client/index.ts:14`               |
| `timeline`       | `timeline/src/wire-augment.ts:68`    | `timeline/history`, `/compact`, `/commands` | `augment.ts:31`, `client/index.ts:27`               |
| `gates`          | `gates/src/wire-augment.ts:23`       | `gates/*` (5)                               | `client/index.ts:17`                                |
| `state`          | `state/src/wire-augment.ts:23`       | `state/*` (4)                               | `index.ts:15`, `client/index.ts:17`                 |
| `tasks`          | `tasks/src/wire-augment.ts:21`       | `tasks/cancel`                              | `wire.ts:27`, `client/index.ts:13`                  |
| `live`           | `live/src/wire-augment.ts:21`        | `live/start`, `/stop`, `/interrupt`         | `wire.ts:31`, `client/index.ts:13`                  |
| `resources`      | `resources/src/wire-augment.ts:32`   | `resources/list`, `/read`, `/commands`      | `augment.ts:29`, `client/index.ts:18`               |
| `prompts`        | `prompts/src/wire-augment.ts:39`     | `prompts/*` (8)                             | `augment.ts:21`, `client/index.ts:17`               |
| `skills`         | `skills/src/wire-augment.ts:39`      | `skills/*` (7)                              | `augment.ts:26`, `client/index.ts:17`               |
| `completions`    | `completions/src/wire-augment.ts:22` | `completions/complete`                      | `augment.ts:23`, `wire.ts:59`, `client/index.ts:21` |
| `mcp` (optional) | `mcp/src/augment.ts:64`              | `mcp/*` (6)                                 | package entry                                       |

Augmentations in tests: 17 blocks in 15 files. `gateway/src/__tests__/{wire-journaling:35, wire-framework-extensions:172, gateway-extensions:55, wire-registry:16 (+WireNotifications :22)}`, `transport/src/__tests__/{authorize-seam:34, wire-dispatch-seam:30, wire-extension-dispatch:48,224,508, wire-declarative-auth:29, wire-command-e2e:43, wire-identity-hook:59}`, `transport-in-process/src/__tests__/cancellation-e2e:30`, `transport-unix-socket/src/__tests__/socket-failures:51`, `client/src/__tests__/wire-proxy-middleware-e2e:28`, `runtime/src/__tests__/wire-command-hooks.type:22`, `spec/src/__tests__/wire-proxy.type:28` (targets `"../wire/params.js"`). One test goes **through a re-export**: `agentick/src/__tests__/augmentation.spec.ts:10` (`declare module "agentick/server"`). It passes only because its own imports pull every built-in augmentation in ahead of it (§3.3).

Docs that teach an augmentation path: `agentick/README.md:106` (`agentick/server`, i.e. the bug), `gateway/README.md:490`, `client-core/README.md:453`, `spec/README.md:105,267`, `spec/src/wire/README.md:164`, `spec/src/wire/params.ts:914`, `errors.ts:14,66`, `docs/site/specs/metapackage.md:468-473`, `docs/site/research/wire.md:265`, `docs/site/KNOWIFY-MIGRATION.md:70-71` (these two rows **prescribe** the bug).

Metapackage re-exports: `agentick/src/server.ts:7-23` (`defineWireExtension`, `WireRpcError`, `ErrorCode`, `type WireMethods`, `WireExtension`, `WireExtensionContext`, …) and `agentick/src/client.ts:22-66` (`WireRpcError`, `ErrorCode`, `type WireMethods`, …).

### 2.3 Registration and client typing

- **Gateway.** `createGateway({ wireExtensions, extensions })` (`gateway/src/harness.ts:330`, `:347`). The registry registers the framework tier first (`gateway`, `app`, `session`, `subscriptions`; `:716-731`), then adopter raw extensions + bundle `wire` parts + `builtinWireExtensions` (`:569-573`; the built-ins are named in `app/src/builtin-wire.ts:46`: completions, knobs, tasks), then the dynamic-command resolver and `commands/list` (`:739-747`). Gateway extensions may call `registerWireExtension` until seal (`:864`).
- **Client.** There is no runtime registry of types. `SessionHandle` (`spec/src/client/handles.ts:447`) is `SessionHandleBase` & per-harness `SessionHandleExtensions` & `MergedSessionNamespaces`, a mapped type over `SessionWireNamespace`, derived from `WireMethods` rows whose params carry `sessionId` and no `appId`. A row plus a gateway handler is the whole client story; the runtime proxy in `client-core` is cast to this type.

So the type of every wire surface on both sides is `keyof WireMethods` as the program sees it. If one set of rows goes missing from that view, the result is a wrong type everywhere, with no runtime signal.

---

## 3. Why augmentation drops rows

### 3.1 Mechanism

`mergeModuleAugmentation` (TypeScript 5.9.3 `lib/typescript.js:52382`) resolves the augmented module and calls `mergeSymbol` on each declared name. When the target entry is a **re-export alias**, it isn't transient, so `mergeSymbol` (`:52261`) resolves it and merges into a fresh `cloneSymbol` copy (`:52250`). It records that copy through `recordMergedSymbol` (`:52243`), which keeps **one slot per source symbol**. A direct augmentation of the declaring module goes down the same clone path the first time the original is touched. The result: whichever merge clones second **forks** the declaration set. One fork keeps the rows merged so far, and later merges land on only one fork. Different consumers read different forks: the re-exporting module's table, and the declaring module's merged symbol. Which fork each one sees depends on the order augmentations are processed, which is program file order, with imports processed before their importer.

### 3.2 Evidence (modeled packages, three compilers, both file orders)

Repro: `scratchpad/wire-repro/` (`run.sh`; `spec` declares `WireMethods` behind an `export *` chain like the real one; two "built-ins" augment `spec` directly; `meta/*` entries re-export). "a/b" = two adopter files; "ab"/"ba" = order in `files`.

| #      | Adopter augments                                                              | ab                                       | ba        | 5.9.3 / 6.0.3 / 7.0.2 |
| ------ | ----------------------------------------------------------------------------- | ---------------------------------------- | --------- | --------------------- |
| s0     | `meta/server` + `meta/client` (today's N-34)                                  | drops                                    | drops     | identical             |
| s1     | `meta/wire` (named re-export) from both files                                 | ok                                       | **drops** | identical             |
| s7     | `meta/wire` (`export *` re-export) from both files                            | ok                                       | **drops** | identical             |
| s2     | `meta/wire` + `meta/server`                                                   | drops                                    | drops     | identical             |
| s3     | `spec` (declaring module) from both files                                     | ok                                       | ok        | identical             |
| s11    | declaring module, with a second copy at 1.0.1                                 | **drops silently** (1.0.0 copies dedupe) | same      | identical             |
| s10    | `declare global { namespace Agentick { … } }`, incl. a skewed 1.0.1 copy      | ok                                       | ok        | identical             |
| s9/s12 | `declare module X { interface WireMethods }` where X exports a **type alias** | `TS2300 Duplicate identifier`            | same      | identical             |

s1 and s7 refute the ledger's fix: one canonical re-export still loses, whenever an adopter file is processed before a built-in's augmentation. s11 shows that "augment the declaring module" is not enough for adopters either. The metapackage's `@agentick/spec` and an adopter-installed `@agentick/spec` at a different version are two files, and the split is silent.

### 3.3 Evidence (real workspace, TS 7.0.2)

Repro: `scratchpad/real-repro/`. `wire.ts` holds a single `declare module "agentick/server" { interface WireMethods { "orders/status": … } }`; `paths` maps `agentick/*` and `@agentick/spec` to `packages/*/src`.

| `files` order           | Errors                                                                                                                                                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `wire.ts`, `check.ts`   | **37**: `gates/src/client/{gates-handle,register}.ts` (9), `prompts/src/client/{prompts-handle,register}.ts` (15), `skills/src/client/{skills-handle,register}.ts` (13), e.g. `'"skills/search"' is not assignable to parameter of type 'keyof WireMethods'` |
| `check.ts`, `wire.ts`   | 0                                                                                                                                                                                                                                                            |
| no adopter augmentation | 0                                                                                                                                                                                                                                                            |

`--listFilesOnly` shows why: `wire.ts` lands after the tasks, resources, knobs, state, timeline and completions augment files and before gates, skills and prompts. The adopter's re-export clone forks the symbol there. A dedicated `src/wire.ts` contract file, which is exactly what we would tell adopters to write, sorts early under `include` globs. N-34 is therefore broader than "dual augmentation". Any metapackage-path augmentation is a latent break of built-in internals.

---

## 4. Design

### 4.1 The augmentation target is the global namespace `Agentick`

The pattern is the global-namespace registry, as in `Express.Request` and `JSX.IntrinsicElements`. Global declarations merge by name, not by module identity. Specifier resolution, re-exports, file order and duplicate package copies are all irrelevant (s10).

`packages/spec/src/wire/params.ts`:

```ts
declare global {
  namespace Agentick {
    interface WireMethods {
      initialize: { params: InitializeParams; result: InitializeResult };
      // …every framework row, unchanged…
    }
  }
}

export type WireMethods = Agentick.WireMethods;
```

The same applies to `notifications.ts` (`Agentick.WireNotifications`) and `errors.ts` (`Agentick.ErrorData`). Names inside the namespace match the exported aliases one to one, so there is one name per concept.

Consequences:

- **One path, dogfooded.** Built-ins, optional extensions (`mcp`), adopters and tests all write the §1 block. Nobody augments a module specifier.
- **Wrong paths are loud.** Because `WireMethods` is exported as a type alias, `declare module "<anything>" { interface WireMethods }` is `TS2300` in every entry, `@agentick/spec` included (s9, s12). No stale augmentation survives the migration silently.
- **Re-exporting is now safe.** An alias can be re-exported from any number of entries without forking anything, so re-exports stop being a correctness question and become a curation choice (§4.3).
- **Derived types are unchanged.** `WireMethod`, `WireCommandMap`, `interface CommandRegistry extends WireCommandMap`, `SessionScopedMethod` and `SessionHandle` read `WireMethods` and are indifferent to whether it is an interface or an alias of one.
- **No new package edge.** Spec stays the root; a global needs no home package.

Traps, all loud except one:

| Mistake                                                                          | Result                                                                                                                                   |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `declare module "agentick/server"` / `"@agentick/spec"`                          | `TS2300`                                                                                                                                 |
| `declare global` in a file with no import/export                                 | `TS2669` under `moduleDetection: auto`/`legacy` (TS 5.9); merges correctly under `force` (TS 7 default behavior observed). Never silent. |
| `declare namespace Agentick { … }` **without** `declare global`, inside a module | **Silent**: a module-local namespace nobody reads. Same class as today's ambient-module shadow trap. Covered by docs; see known gaps.    |

### 4.2 Rejected alternatives

- **Canonical re-export (`agentick/wire`) as the target.** Refuted by s1/s7 and §3.3.
- **Adopters augment the declaring module (`declare module "@agentick/spec"`).** Robust against order (s3). But it needs `@agentick/spec` resolvable from app code, which the metapackage-only install doesn't give under pnpm (`TS2664`). A version-skewed direct install then splits silently (s11). It also puts `@agentick/spec` into the adopter's vocabulary, which the metapackage exists to hide.
- **A real `@agentick/wire` package that owns the vocabulary.** It would create a cycle: `wire/params.ts` imports 12 spec modules, and spec's `protocol/*`, `data/connector.ts` and `client/*` import `wire/` (§2.1). Breaking the cycle means moving the client handle types and three harness protocols with it, a spec split with no payoff, because under §4.1 the augmentation target has no module home to own. Steel-man for the null hypothesis: the only thing a package would add is a name, and the `agentick/wire` entry already provides that name.
- **`@agentick/spec/wire` subpath.** It costs five lines of `exports` and adds a second specifier into the same files. Nothing reads it: built-ins import `@agentick/spec`, and adopters import `agentick/wire`. Add it only if a consumer needs a narrower module graph than the spec root.

Naming: `agentick/wire` is a `<role>` entry. A future OpenRPC exporter stays `@agentick/wire-openrpc` (`<role>-<discriminator>`), as `params.ts` already anticipates.

### 4.3 The `agentick/wire` entry

It is environment-neutral: every name comes from `@agentick/spec`, which is browser-safe and has no `node:` or `ws` imports. It is not a union of a Node surface and a browser surface. It is the shared vocabulary both sides import, the same role `shared/` plays in the transports.

```ts
// packages/agentick/src/wire.ts
export {
  defineWireExtension,
  WireRpcError,
  ErrorCode,
  type WireMethods,
  type WireMethod,
  type WireParams,
  type WireResult,
  type WireNotifications,
  type ErrorData,
  type WireExtension,
  type WireExtensionContext,
} from "@agentick/spec";
```

`agentick/server` drops `defineWireExtension`, `WireRpcError`, `ErrorCode`, `WireMethods`, `WireExtension` and `WireExtensionContext`, and keeps the transports, authorizers, ingress errors, `GatewayExtension`, `ServerTransport` and the identity/auth types. `agentick/client` drops `WireRpcError`, `ErrorCode` and `WireMethods`. Each name has one import path (Q3).

### 4.4 `ErrorCode` extension (found while auditing)

`errors.ts:14` says adopters extend `ErrorCode` "via declaration merging". They can't: it's a `const` object. `WireRpcError`'s constructor takes `code: ErrorCode` (`:100`), so an adopter code in the documented -32099…-32051 range doesn't typecheck without a cast. Fix it through the same registry:

```ts
export class WireRpcError extends Error {
  constructor(
    readonly code: ErrorCode | keyof Agentick.ErrorData,
    …
```

An adopter that declares `Agentick.ErrorData { [-32060]: { orderId: string } }` gets both a legal code and typed `data`.

---

## 5. Migration

| Package / area                        | Files                                                                                                                                                                                                                                                         | Change                                                                                                                                   | Est. LOC                                            |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `spec`                                | `wire/params.ts`, `wire/notifications.ts`, `wire/errors.ts`                                                                                                                                                                                                   | wrap the three interfaces in `declare global { namespace Agentick }`; export aliases; widen `WireRpcError.code`; fix the `ErrorCode` doc | +20 −8 (plus formatter re-indent of ~110 row lines) |
| `spec`                                | `README.md:105,267`, `wire/README.md:164`, `params.ts:914` doc example                                                                                                                                                                                        | show the §1 block                                                                                                                        | ~25                                                 |
| `spec` tests                          | `__tests__/wire-proxy.type.spec.ts:28`                                                                                                                                                                                                                        | header swap                                                                                                                              | ~4                                                  |
| built-ins (10)                        | `{knobs,timeline,gates,state,tasks,live,resources,prompts,skills,completions}/src/wire-augment.ts`                                                                                                                                                            | header swap (+2 lines each); trim the shadow-trap preambles that explain `declare module`                                                | ~+20 −40                                            |
| `mcp`                                 | `src/augment.ts:64` (WireMethods block only; the `HookBridges` block at `:29` stays `declare module`)                                                                                                                                                         | header swap                                                                                                                              | ~4                                                  |
| framework tests (14 files, 16 blocks) | gateway ×4, transport ×6 (8 blocks), transport-in-process, transport-unix-socket, client, runtime (§2.2)                                                                                                                                                      | header swap; `gateway-extensions.spec.ts:50` splits (its `GatewayBridges` half stays `declare module`)                                   | ~50                                                 |
| `agentick` (metapackage)              | `src/wire.ts` (new), `package.json` `exports["./wire"]`, `src/server.ts`, `src/client.ts`, `src/__tests__/entries.spec.ts`                                                                                                                                    | new entry; drop the moved names                                                                                                          | +20 −10                                             |
| `agentick` tests                      | `__tests__/augmentation.spec.ts` (rewrite), `__tests__/wire-augmentation-order.spec.ts` + `__tests__/fixtures/wire-order/` (new)                                                                                                                              | §6                                                                                                                                       | +90 −40                                             |
| docs                                  | `agentick/README.md:82,104-120`, `gateway/README.md:488-500,933`, `client-core/README.md:453`, `docs/site/specs/metapackage.md:468-473`, `docs/site/research/wire.md:265`, `docs/site/KNOWIFY-MIGRATION.md:70-71`, `docs/site/DX-LEDGER.md` N-34, ADR 46 note | new path                                                                                                                                 | ~50                                                 |

Net: about +40 production LOC, +100 test LOC, all header swaps mechanical. No dependency edges change. Deletion sweep: afterwards, an unfiltered `rg -n 'declare module "@agentick/spec" \{' packages` must show no block that contains `interface WireMethods`, `WireNotifications` or `ErrorData`. `pnpm typecheck` enforces this anyway through TS2300.

### 5.1 Knowify (read-only grep of `~/Documents/work/knowify/nx-knowify`)

| File                                                 | Today                                                 | After             |
| ---------------------------------------------------- | ----------------------------------------------------- | ----------------- |
| `apps/assistant-api/src/v2/wire/seen-wire.ts:44`     | `declare module '@agentick/spec'` → `seen/mark`       | §1 block (~3 LOC) |
| `apps/assistant-api/src/v2/wire/feedback-wire.ts:45` | same → `feedback/*`                                   | §1 block          |
| `libs/ernesto-client/src/seen.ts:12`                 | same → `seen/mark` (inline types, differs from api's) | §1 block          |
| `libs/ernesto-client/src/feedback.ts:16`             | same                                                  | §1 block          |
| `libs/ernesto-client/src/sitemap.ts:35`              | same                                                  | §1 block          |
| `libs/ernesto-v2/src/connectors/slack.ts:25`         | `MessageSource` (same hazard class; Q2)               | follows Q2        |

Knowify is safe today because it augments the declaring module and pins one spec version. `KNOWIFY-MIGRATION.md:70-71` tells it to move to `agentick/client` / `agentick/server`, which would introduce N-34. Correct those rows now, whatever the decision. `seen/mark` is declared twice with different param types (`SeenMarkParams` vs inline). They're separate programs today. Under §4.1 the natural shape is one contract file in `ernesto-client` that the api imports; a program that loads both declarations gets `TS2717`.

---

## 6. Tests the implementation must have

1. **Order independence against the real built-ins** (`agentick/src/__tests__/wire-augmentation-order.spec.ts`). A fixture with `contract.ts` (the §1 block) and `check.ts` (imports `agentick`, `agentick/client`, `agentick/wire`), plus two tsconfigs: contract first and contract last. The spec spawns the workspace `tsc -p` on each and asserts zero diagnostics. This is the §3.3 repro turned into a regression test; contract-first fails on today's code with 37 errors.
2. **One declaration, visible everywhere** (`augmentation.spec.ts` rewrite). With the §1 block, check each of these:
   - `WireMethods["orders/status"]` is equal from `agentick/wire`, `agentick/client` (via `SessionHandle`) and `@agentick/spec`.
   - `session.orders.status` has params minus `sessionId` and the declared result.
   - `forMethod("orders/status")` types params, `next` and the result.
   - `defineWireExtension` types the handler.
   - The `onBeforeWireOrdersStatus` gateway hook exists (`CommandRegistry`).
   - Negative controls: an undeclared row is not a key, not a namespace method, and not a `forMethod` name.
3. **Wrong paths are diagnosed.** Fixture files `declare module "agentick/wire"`, `"agentick/server"` and `"@agentick/spec"` with `interface WireMethods`. Spawn `tsc` and assert `TS2300` for each. Asserting through the spawned compiler is the only way to test "this must not compile" for module augmentation; `@ts-expect-error` can't wrap a `declare module`.
4. **Every built-in row is typed through the metapackage.** Type-level: `keyof WireMethods` from `agentick/wire` includes every row in §2.2 for the bundled harnesses (knobs, timeline, gates, state, tasks, live, resources, prompts, skills, completions), and `SessionHandle` exposes `knobs.set`, `tasks.cancel` and `timeline.history`. `mcp` asserts its own rows in `packages/mcp`.
5. **Registry extensions work the same.** `wire-registry.spec.ts` keeps its `WireNotifications` augmentation (now global) and its notification typing assertions. A new `ErrorData` case: an adopter code `-32060` constructs `WireRpcError` without a cast and types its `data`.
6. **The existing suites stay green unchanged apart from header swaps:** `completions/src/__tests__/wire-proxy.type.spec.ts`, `spec/src/__tests__/wire-proxy.type.spec.ts`, `runtime/src/__tests__/wire-command-hooks.type.spec.ts`, `client/src/__tests__/wire-proxy-middleware-e2e.spec.ts`.

Known gap (documented, not testable from our side): `declare namespace Agentick` without `declare global` inside a module is a silent no-op in adopter code.

---

## 7. Decisions for Ryan

**Q1. Global namespace (`Agentick.WireMethods`) as the only augmentation target.** Recommend **yes**. It is the only option that passed every scenario, and it gives built-ins and adopters one identical path (the dogfooding requirement). The cost is one global type namespace with zero runtime. The alternative (adopters augment `@agentick/spec`) is robust against order, but fails under pnpm-strict metapackage installs and splits silently on version skew.

**Q2. Scope: other adopter-augmentable interfaces.** `MessageSource` has the identical hazard: the metapackage re-exports it from `agentick`, `augmentation.spec.ts:19` teaches `declare module "agentick"`, and Knowify's `slack.ts` would move there. Recommend moving it to `Agentick.MessageSource` in the same pass. `HookBridges`, `ToolHandlerCtxExtensions` and `SessionHandleExtensions` are augmented only by harness authors directly against `@agentick/spec`, and the metapackage doesn't re-export them, so they're safe for now. Rule going forward: any augmentable interface the metapackage surfaces moves into `Agentick`.

**Q3. Move or duplicate the wire names into `agentick/wire`.** Recommend **move**, so each name has one import path. That includes `defineWireExtension`: it's pure code in browser-safe spec, and the page that teaches the contract should teach the extension from the same import. After Q1, duplicating would be harmless for correctness, so this is purely curation.

**Q4. A real `@agentick/wire` package, or `@agentick/spec/wire`.** Recommend **neither** now (§4.2): a package creates a spec↔wire cycle, and under Q1 there is nothing for it to own. Revisit only if spec is ever split along the wire seam for other reasons.

**Q5. Namespace name.** Recommend `Agentick` (it leaves room for Q2's `MessageSource`) over `AgentickWire`. Member names match the exported aliases.

**Q6. `WireRpcError` codes from `ErrorData` keys (§4.4).** Recommend **yes**. It closes a documented capability that doesn't typecheck today, through the same registry.
