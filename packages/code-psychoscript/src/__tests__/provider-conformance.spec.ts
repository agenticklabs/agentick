/**
 * The language-neutral contract suite, driven against real psychoscript runs. TypeScript mode is
 * certified with the same vocabulary: JavaScript is valid erasable TypeScript.
 */

import { runCodeConformance } from "@agentick/code/testing";

import { psychoscriptCodeProbe } from "../testing/psychoscript-code-probe.js";

runCodeConformance(psychoscriptCodeProbe());
runCodeConformance(psychoscriptCodeProbe({ language: "typescript" }));
