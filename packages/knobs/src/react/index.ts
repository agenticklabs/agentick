/**
 * `@agentick/knobs/react` — React bindings for KnobsHarness.
 *
 * The React surface for a harness lives in its own /react subpath. Adopters using `@agentick/compiler-react` import the
 * hooks and components from here.
 */

// Side-effect import — registers the HookBridges.knobs slot.
import "../augment.js";

export { useKnob, type KnobSetter, type UseKnobOptions } from "./use-knob.js";
export {
  Knobs,
  useKnobsContext,
  useKnobsContextOptional,
  type KnobsProps,
  type KnobsRenderFn,
  type KnobsContextValue,
} from "./knobs.js";
