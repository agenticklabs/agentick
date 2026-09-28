/**
 * `<Model>` — the step's model and its generation settings. A leaf: the
 * last `<Model model>` in tree order answers the step; without `model` it
 * tunes whichever model answers.
 */

import type React from "react";

import type { GenerationSettings } from "@agentick/compiler";
import type { ModelSource, ProviderOptions } from "@agentick/spec";

import { useModelRegistration } from "../hooks/use-model-registration.js";

export type { GenerationSettings };

export type ModelProps = GenerationSettings & {
  readonly model?: ModelSource;
  readonly providerOptions?: ProviderOptions;
  readonly children?: never;
};

export function Model({ model, ...settings }: ModelProps): React.ReactElement {
  return useModelRegistration(model, settings);
}
