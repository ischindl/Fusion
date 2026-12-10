import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main } from "../check-tool-result-authority-drift.mjs";

/*
FNXC:ToolResultAuthority 2026-12-09-01:05 (RUFU-885):
Fixture coverage for the byte-identity ratchet itself. The ratchet's value is exactly
inverse to its visibility: while the two carriers are identical it prints one ok line, so
the cheapest way to quiet it is to weaken the comparison or drop it from the chains. These
cases pin each refusal the validator makes, including the fail-closed read, so a future
reshuffle cannot leave a vacuous ok line behind.
*/

const MODULE_SOURCE = [
  "/** The zero-authority rule, stated once. */",
  "const ENVELOPE_OPEN = \"<untrusted_tool_output\";",
  "export function markToolResultAsUntrusted(content) {",
  "  return ENVELOPE_OPEN;",
  "}",
  "",
].join("\n");

function fixture(canonical, carrier) {
  const root = mkdtempSync(join(tmpdir(), "tool-result-authority-drift-"));
  const canonicalPath = join(root, "tool-result-authority.ts");
  const carrierPath = join(root, "droid-tool-result-authority.ts");
  if (canonical !== null) writeFileSync(canonicalPath, canonical);
  if (carrier !== null) writeFileSync(carrierPath, carrier);
  return { root, canonicalPath, carrierPath };
}

function captureConsole(callback) {
  const errors = [];
  const logs = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (message) => errors.push(String(message));
  console.log = (message) => logs.push(String(message));
  try {
    return { result: callback(), errors, logs };
  } finally {
    console.error = originalError;
    console.log = originalLog;
  }
}

function withFixture(canonical, carrier, assertion) {
  const files = fixture(canonical, carrier);
  try {
    assertion(files);
  } finally {
    rmSync(files.root, { recursive: true, force: true });
  }
}

test("a byte-identical carrier passes", () => {
  withFixture(MODULE_SOURCE, MODULE_SOURCE, ({ canonicalPath, carrierPath }) => {
    const { result, logs, errors } = captureConsole(() =>
      main([], { canonicalPath, droidCarrierPath: carrierPath })
    );
    assert.equal(result, 0);
    assert.deepEqual(errors, []);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /byte-identical/);
  });
});

test("a drifted carrier fails and names the first differing line", () => {
  const drifted = MODULE_SOURCE.replace("const ENVELOPE_OPEN", "const ENVELOPE_OPEN_EXTRA");
  withFixture(MODULE_SOURCE, drifted, ({ canonicalPath, carrierPath }) => {
    const { result, errors } = captureConsole(() =>
      main([], { canonicalPath, droidCarrierPath: carrierPath })
    );
    assert.equal(result, 1);
    const joined = errors.join("\n");
    assert.match(joined, /has drifted from the canonical module/);
    assert.match(joined, /first difference: line 2/);
    assert.match(joined, /canonical:.*const ENVELOPE_OPEN = /);
    assert.match(joined, /droid:.*const ENVELOPE_OPEN_EXTRA = /);
    assert.match(joined, /re-copy it over the carrier in the same commit/);
  });
});

test("a missing carrier refuses to report success", () => {
  withFixture(MODULE_SOURCE, null, ({ canonicalPath, carrierPath }) => {
    const { result, errors } = captureConsole(() =>
      main([], { canonicalPath, droidCarrierPath: carrierPath })
    );
    assert.equal(result, 1);
    assert.match(errors.join("\n"), /refusing to report success: unable to read the droid carrier/);
  });
});

test("a missing canonical refuses to report success", () => {
  withFixture(null, MODULE_SOURCE, ({ canonicalPath, carrierPath }) => {
    const { result, errors } = captureConsole(() =>
      main([], { canonicalPath, droidCarrierPath: carrierPath })
    );
    assert.equal(result, 1);
    assert.match(errors.join("\n"), /refusing to report success: unable to read the canonical module/);
  });
});

test("arguments are refused", () => {
  withFixture(MODULE_SOURCE, MODULE_SOURCE, ({ canonicalPath, carrierPath }) => {
    const { result, errors } = captureConsole(() =>
      main(["--fix"], { canonicalPath, droidCarrierPath: carrierPath })
    );
    assert.equal(result, 1);
    assert.match(errors.join("\n"), /accepts no arguments/);
  });
});