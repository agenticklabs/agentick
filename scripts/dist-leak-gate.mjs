/**
 * Fails when a published file carries a string that dangles or leaks outside
 * the private repo: links into docs/proposals, the CodeArtifact account,
 * adopter names, this machine's home and temp paths.
 *
 *   node scripts/dist-leak-gate.mjs                 # packages/<publishable>/dist
 *   node scripts/dist-leak-gate.mjs a.tgz b.tgz     # the exact bytes that ship
 */

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const LEAK_PATTERNS = [
  { name: "private docs link", pattern: /docs\/proposals|blueprint\// },
  { name: "CodeArtifact", pattern: /codeartifact|785109749066/i },
  { name: "adopter name", pattern: /knowify/i },
  {
    name: "workstation path",
    pattern: new RegExp([homedir(), realpathSync(tmpdir())].map(escape).join("|")),
  },
];

const TEXT_FILE = /\.(?:[cm]?js|d\.[cm]?ts|json|md)$/;

function* files(root) {
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (TEXT_FILE.test(path)) yield path;
  }
}

function scan(root, label = root) {
  const hits = [];
  for (const path of files(root)) {
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((line, index) => {
        for (const { name, pattern } of LEAK_PATTERNS) {
          if (pattern.test(line))
            hits.push(`${label}/${relative(root, path)}:${index + 1} [${name}]`);
        }
      });
  }
  return hits;
}

function scanTarball(tarball) {
  const dir = mkdtempSync(join(tmpdir(), "dist-leak-"));
  try {
    execFileSync("tar", ["-xzf", tarball, "-C", dir]);
    return scan(join(dir, "package"), tarball);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function publishableDists() {
  return readdirSync("packages")
    .map((dir) => join("packages", dir))
    .filter((dir) => {
      const manifest = join(dir, "package.json");
      return existsSync(manifest) && !JSON.parse(readFileSync(manifest, "utf8")).private;
    })
    .map((dir) => join(dir, "dist"))
    .filter(existsSync);
}

const tarballs = process.argv.slice(2);
const hits =
  tarballs.length > 0 ? tarballs.flatMap(scanTarball) : publishableDists().flatMap((d) => scan(d));
if (hits.length > 0) {
  console.error(hits.join("\n"));
  console.error(`\ndist-leak-gate: ${hits.length} private string(s) in published files`);
  process.exitCode = 1;
} else {
  console.log("dist-leak-gate: clean");
}
