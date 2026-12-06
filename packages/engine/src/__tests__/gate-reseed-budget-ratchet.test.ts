import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  GATE_RESEED_REARM_METADATA_KEY,
  GATE_RESEED_REGISTER_METADATA_KEY,
  MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS,
  PRE_MERGE_GATE_RESEED_BUDGET_EXHAUSTED_PREFIX,
  PRE_MERGE_GATE_RESEED_BUDGET_WEDGE_REASON_KEY,
  buildManualRetryResetPatch,
  gateReseedReArmPatch,
  isPreMergeGateReseedBudgetExhaustedPark,
  preMergeGateReseedBudgetParkError,
  readGateReseedAttempts,
  readGateReseedRegister,
} from "@fusion/core";

/*
FNXC:GateReseedAbsoluteFloor 2026-12-06-00:50 (RUFU-958):
Structural guards for the absolute re-seed ceiling. The behavior lives in
`packages/core/src/__tests__/pre-merge-gate-reseed-budget.test.ts` (arithmetic, re-arm, idempotent floor) and
`pre-merge-gate-reseed.test.ts` / `unrun-pre-merge-gate-wedge.test.ts` (the seams and the park). This file
owns the three claims no behavior test can see:

1. EVERY call site that zeroes a review-lane retry budget must also re-arm the re-seed register. The register
   exists precisely so a Retry re-arms instead of re-denying — RUFU-395's rule that "a park which reads a
   number Retry cannot reset has no door" — and a surface that forgets it silently breaks the promise the
   park sentence makes. A scan fails at review on the twenty-first surface; no single runtime call can.
2. The refusal sentence is a CONTRACT. The wedge arm reads the gate id and the count out of it with one
   regex, so a reword that drops the clause makes every exhausted park unreadable and the arm silently falls
   through to the generic copy RUFU-276 and RUFU-288 exist to prevent.
3. `unknown` is a node-name SENTINEL, never a gate id (RUFU-961). Asserting the opposite would encode the
   conflation this card removes.

Call-site scans, not a mock-world fake — AGENTS: "do not add mock-the-world shells when a narrower seam
exists", and a scan is the only shape that can enumerate call sites at all.
*/

// packages/engine/src/__tests__ -> repository root is four levels up.
const repoRoot = resolve(__dirname, "..", "..", "..", "..");

function read(relative: string): string {
  return readFileSync(resolve(repoRoot, relative), "utf8");
}

/** Source files that could call the shared Retry patch (test files excluded; they assert, they do not call). */
function productionSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(repoRoot, dir))) {
    if (entry === "__tests__" || entry === "node_modules" || entry === "dist") continue;
    const full = join(repoRoot, dir, entry);
    if (statSync(full).isDirectory()) out.push(...productionSources(join(dir, entry)).map((p) => p));
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("re-seed budget retry-surface ratchet", () => {
  /*
  FNXC:GateReseedAbsoluteFloor 2026-12-06-00:50 (RUFU-958):
  `reopenGateReseedEpisode` defaults to FALSE on purpose, so a call site that forgets it compiles, runs, and
  leaves the card re-parked on the same count with a green board. That default is only safe because this scan
  covers every production call site of the shared patch — Retry, restart-to-todo, deadlock-park recovery, the
  agent tool, and the dashboard route all funnel through it, so the enumeration is 20 sites in seven files
  rather than a per-surface guess.
  */
  it("every production call site of the shared Retry patch re-arms the re-seed episode", () => {
    const offenders: string[] = [];
    let sites = 0;
    for (const dir of ["packages/core/src", "packages/engine/src", "packages/cli/src", "packages/dashboard/src"]) {
      for (const file of productionSources(dir)) {
        const source = readFileSync(file, "utf8");
        const lines = source.split("\n");
        lines.forEach((line, index) => {
          if (!/buildManualRetryResetPatch\(\{/.test(line)) return;
          sites += 1;
          // The flag sits on the same call; a multi-line call would be a new shape this scan must learn.
          if (!line.includes("reopenGateReseedEpisode")) offenders.push(`${file}:${index + 1}`);
        });
      }
    }
    expect(sites).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });

  it("a re-arm clears the register AND opens the episode boundary in one key-level patch", () => {
    // Clearing the register without a boundary is undone by the retained strikes on the next pass; a
    // boundary without the clear leaves the card-side count standing for the life of the card.
    const patch = gateReseedReArmPatch(1_700_000_000_000);
    expect(Object.keys(patch)).toEqual(["sourceMetadataPatch"]);
    expect(patch.sourceMetadataPatch[GATE_RESEED_REGISTER_METADATA_KEY]).toBeNull();
    expect(patch.sourceMetadataPatch[GATE_RESEED_REARM_METADATA_KEY]).toEqual({ resetAt: new Date(1_700_000_000_000).toISOString() });
  });

  it("re-arms the WHOLE register rather than the gate that happened to exhaust", () => {
    // The spec's Step 1 bar, restated: a Retry must not special-case the gate it saw. The re-arm takes no
    // gate id at all, so a per-gate special case is unrepresentable by construction.
    expect(gateReseedReArmPatch.length).toBe(1); // `now`, the only parameter
    const cleared = buildManualRetryResetPatch({
      resetMergeRetries: true,
      reopenGateReseedEpisode: true,
      sourceMetadata: {
        [GATE_RESEED_REGISTER_METADATA_KEY]: {
          gates: {
            "code-review": { attempts: MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS, lane: "seed-seam", lastAt: "2026-12-01T00:00:00.000Z" },
            "browser-review": { attempts: 1, lane: "merge-door", lastAt: "2026-12-01T00:00:00.000Z" },
          },
        },
      },
    } as never);
    expect(cleared.sourceMetadataPatch?.[GATE_RESEED_REGISTER_METADATA_KEY]).toBeNull();
    expect(cleared.sourceMetadataPatch?.[GATE_RESEED_REARM_METADATA_KEY]).toBeDefined();
  });

  it("an ordinary Retry leaves the register field untouched rather than wiping metadata", () => {
    // A whole-field metadata wipe would destroy file-scope leases and the other parks' registers.
    const patch = buildManualRetryResetPatch({ resetMergeRetries: true } as never);
    // The patch's own budget keys are always present; the register key must be ABSENT, not nulled, so an
    // untouched episode is indistinguishable from one that never existed.
    expect(patch.sourceMetadataPatch?.[GATE_RESEED_REGISTER_METADATA_KEY]).toBeUndefined();
    expect(patch.sourceMetadataPatch?.[GATE_RESEED_REARM_METADATA_KEY]).toBeUndefined();
  });
});

describe("re-seed budget park sentence contract", () => {
  const sentence = preMergeGateReseedBudgetParkError({ gateId: "code-review", attempts: MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS });

  /*
  FNXC:GateReseedAbsoluteFloor 2026-12-06-00:50 (RUFU-958):
  The wedge arm in `notification/task-wedge-notification.ts` extracts the gate and the count from this
  sentence with ONE regex. If this guard goes red because the sentence changed, change that regex in the same
  commit — an unmatched arm does not error, it silently falls through to the generic `terminal-failed` copy.
  */
  it("carries the clause the wedge arm parses", () => {
    expect(sentence.startsWith(PRE_MERGE_GATE_RESEED_BUDGET_EXHAUSTED_PREFIX)).toBe(true);
    const extraction = /required pre-merge gate '([^']*)' was re-seeded (\d+) of (\d+)/;
    const match = extraction.exec(sentence);
    expect(match?.[1]).toBe("code-review");
    expect(match?.[2]).toBe(String(MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS));
    expect(match?.[3]).toBe(String(MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS));
  });

  it("names both remedies and claims no lane move", () => {
    expect(sentence).toContain("Retry the task to re-arm");
    expect(sentence).toContain("fn_task_bypass_review");
    // A park sentence promising a move would be a lifecycle claim in prose (FN-207/FN-217).
    expect(sentence).not.toMatch(/moved to .{0,20}column|reset to todo|archived/i);
  });

  it("is recognised by shape, and prose that only mentions the class is not a park", () => {
    expect(isPreMergeGateReseedBudgetExhaustedPark({ status: "failed", error: sentence })).toBe(true);
    expect(isPreMergeGateReseedBudgetExhaustedPark({ status: null, error: `history mentions ${sentence}` })).toBe(false);
    expect(isPreMergeGateReseedBudgetExhaustedPark({ status: "failed", error: "something else" })).toBe(false);
  });

  it("keeps its wedge key distinct from the merge door's unrun-gate class", () => {
    expect(PRE_MERGE_GATE_RESEED_BUDGET_WEDGE_REASON_KEY).not.toBe("stall:pre-merge-gate-pending");
    expect(PRE_MERGE_GATE_RESEED_BUDGET_WEDGE_REASON_KEY).not.toBe("terminal-failed");
  });
});

/** The `?? "unknown"` sites RUFU-961 counted; the scan is a ratchet, so the floor is stated not guessed. */
describe("the unknown sentinel is a node name, never a gate id", () => {
  /*
  FNXC:GateReseedAbsoluteFloor 2026-12-06-00:50 (RUFU-958):
  RUFU-961 measured every `?? "unknown"` in packages/engine (39 sites) and the workflow IRs' reserved ids
  (`__plan__`/`__execute__`/`__merge__`/`__finalize__`), and concluded the literal can never be a real node
  id. So a refusal carrying it names no gate a bypass could target. The exhausted park's honest answer for
  that card is to refuse to name a gate at all and still park — which is why the sink keeps a
  "no gate id reported" branch instead of laundering the sentinel into the sentence.
  */
  it("counts the sentinel sites rather than trusting the prose count", () => {
    const sites = productionSources("packages/engine/src")
      .flatMap((file) => readFileSync(file, "utf8").split("\n"))
      .filter((line) => /\?\?\s*"unknown"/.test(line));
    expect(sites.length).toBeGreaterThanOrEqual(39);
  });

  it("never renders the sentinel into the exhausted park's gate position", () => {
    const seam = read("packages/engine/src/merge/pre-merge-gate-reseed.ts");
    const sink = read("packages/engine/src/executor/handle-graph-failure.ts");
    expect(sink).toContain("no gate id reported");
    // The park author takes a gateId it proved; the sentinel only ever appears in a display interpolation.
    expect(sink).not.toMatch(/gateId:\s*\w+\s*\?\?\s*"unknown"/);
    expect(seam).not.toMatch(/gateId:\s*\w+\s*\?\?\s*"unknown"/);
  });
});

describe("the ceiling arithmetic refuses to invent headroom", () => {
  it("takes the GREATEST authority, never the sum", () => {
    // The durable register counts every seedable class; the legacy marker is written by one lane only.
    // Their populations overlap without adding up, so summing would double-charge a card that died once.
    expect(readGateReseedAttempts({ registerAttempts: 2, legacyStrikeCount: 2 })).toBe(2);
    expect(readGateReseedAttempts({ registerAttempts: 1, legacyStrikeCount: 3 })).toBe(3);
  });

  it("keeps a register the log can no longer see", () => {
    // DEFAULT_TASK_ACTIVITY_LOG_ENTRY_LIMIT already destroyed RUFU-196's history once: an evicted strike is
    // invisible to a log-only budget while the register still holds it.
    expect(readGateReseedAttempts({ registerAttempts: 3, legacyStrikeCount: 0 })).toBe(3);
  });

  it("has no register to trust when none was written", () => {
    // An absent register reads as an empty one, never as a fabricated ceiling: `readGateReseedAttempts`
    // then reports 0, which is "no evidence of a burn", and the log ledger remains the only authority.
    expect(readGateReseedRegister(null)).toEqual({ gates: {} });
    expect(readGateReseedRegister({} as never)).toEqual({ gates: {} });
  });
});
