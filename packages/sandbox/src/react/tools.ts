import { createTool } from "@agentick/compiler-react";

import * as core from "../tools.js";

export const Bash = createTool(core.Bash);
export const ReadFile = createTool(core.ReadFile);
export const WriteFile = createTool(core.WriteFile);
export const EditFile = createTool(core.EditFile);
