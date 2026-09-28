/**
 * Builds the package in the working directory: JavaScript without comments,
 * declarations with their JSDoc (editor hover docs). `removeComments` governs
 * both outputs in one emit, so they are two passes.
 */

import { execFileSync } from "node:child_process";

const tsc = (...flags) =>
  execFileSync("tsc", ["-p", "tsconfig.build.json", ...flags], { stdio: "inherit" });

tsc("--removeComments", "--declaration", "false", "--composite", "false", "--incremental", "false");
tsc("--emitDeclarationOnly");
