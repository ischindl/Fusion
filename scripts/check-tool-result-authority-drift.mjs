#!/usr/bin/env node
/*
FNXC:ToolResultAuthority 2026-12-09-01:05 (RUFU-885):
The zero-authority tool-result rule has exactly one owner: the module at
packages/pi-claude-cli/src/tool-result-authority.ts. RUFU-885 measured that the droid
prompt-assembly layer (plugins/fusion-plugin-droid-runtime/src/prompt-builder.ts) cannot
import that module through a package specifier:

- Resolution A (bare specifier import) fails in emitted mode. The plugin's own tsc build
  succeeds because the type layer maps a `.js` specifier to a `.ts` source, but plain Node
  cannot resolve the raw-TypeScript subpath: importing the built dist/prompt-builder.js or
  dist/index.js fails with ERR_MODULE_NOT_FOUND naming
  node_modules/@fusion/pi-claude-cli/src/tool-result-authority.js. Only the Vite lane
  (vitest) resolves it, and the plugin loader is a plain `await import`.
- Resolution B (give @fusion/pi-claude-cli a build that emits the module) needs the same
  plugin dependency edge, and any edge fails `pnpm install --frozen-lockfile` with
  ERR_PNPM_OUTDATED_LOCKFILE and rewrites pnpm-lock.yaml. It also flips the package to
  build-responsible (scripts/build-workspace.mjs `isBuildResponsiblePackage`), where
  `requiredPluginOutputs` derives one dist output per source file for a tsc-style build:
  a single-file emit leaves 13 of 14 outputs permanently missing, so `evaluatePackageBuild`
  answers missing-output forever and the artifact-truth verifier refuses the tree. Both
  measurements were taken against the real exported predicates, not read off the source.

Resolution C is the only landing that adds no dependency edge: the droid layer carries a
BYTE-IDENTICAL copy of the module at plugins/fusion-plugin-droid-runtime/src/
tool-result-authority.ts and consumes it through a relative specifier. This validator is
the ratchet that keeps that sanction honest: the two files must be byte-identical, so the
rule is stated once and physically carried once per owned prompt-assembly layer. A drift
between them is two rules that can disagree, which is the exact defect the single-owner
inventory cases in packages/pi-claude-cli/src/__tests__/tool-result-authority.test.ts
refuse. The copy is never edited independently: a change to the rule lands in the canonical
module and is re-copied in the same commit.

Scope is deliberately one comparison. An inventory walker already exists (the test suite's
`productionFilesMatching`); this validator adds a second scanner only for the byte-identity
it owns, and never restates the rule text itself.
*/
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";

const CANONICAL_PATH = fileURLToPath(new URL("../packages/pi-claude-cli/src/tool-result-authority.ts", import.meta.url));
const DROID_CARRIER_PATH = fileURLToPath(new URL("../plugins/fusion-plugin-droid-runtime/src/tool-result-authority.ts", import.meta.url));

/** Read one side of the ratchet; an unreadable side refuses to report success. */
function readModule(path, label) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    console.error(`[check-tool-result-authority-drift] refusing to report success: unable to read the ${label} at ${path}: ${error.code ?? error.message}`);
    return null;
  }
}

/** Validate byte-identity, with optional paths for isolated fixture coverage. */
export function main(argv = process.argv.slice(2), { canonicalPath = CANONICAL_PATH, droidCarrierPath = DROID_CARRIER_PATH } = {}) {
  if (argv.length > 0) {
    console.error("[check-tool-result-authority-drift] refusing to report success: this validator accepts no arguments.");
    return 1;
  }

  const canonical = readModule(canonicalPath, "canonical module");
  const carrier = readModule(droidCarrierPath, "droid carrier");
  if (canonical === null || carrier === null) return 1;

  if (canonical === carrier) {
    console.log(`[check-tool-result-authority-drift] ok: the droid carrier is byte-identical to the canonical module (${canonical.split("\n").length} lines).`);
    return 0;
  }

  console.error("\n[check-tool-result-authority-drift] the droid tool-result authority carrier has drifted from the canonical module:");
  console.error(`  canonical: ${canonicalPath}`);
  console.error(`  droid:     ${droidCarrierPath}`);
  const canonicalLines = canonical.split("\n");
  const carrierLines = carrier.split("\n");
  const total = Math.max(canonicalLines.length, carrierLines.length);
  for (let index = 0; index < total; index += 1) {
    if (canonicalLines[index] !== carrierLines[index]) {
      console.error(`  first difference: line ${index + 1}`);
      console.error(`    canonical: ${canonicalLines[index] ?? "<end of file>"}`);
      console.error(`    droid:     ${carrierLines[index] ?? "<end of file>"}`);
      break;
    }
  }
  console.error("\nThe rule has one owner: RUFU-885 Resolution C sanctions exactly ONE byte-identical second carrier for the droid prompt-assembly layer, and this ratchet is what makes that sanction safe. A drift is two rules that can disagree. Apply the intended change to the canonical module, then re-copy it over the carrier in the same commit, and keep the single-owner inventory cases in packages/pi-claude-cli/src/__tests__/tool-result-authority.test.ts green.\n");
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main();