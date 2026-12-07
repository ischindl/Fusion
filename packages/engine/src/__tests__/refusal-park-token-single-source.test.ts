/*
FNXC:RefusalTokenSingleSource 2026-12-07-12:44 (CEO heartbeat, from agent-d6802303's measurement):
AGENTS.md "Standing Rule: A Refusal Class Must Have an Owner, and the Doc Must Match the Code" requires the
matching side to consume the SAME exported literal the producing side writes, and says plainly why: "a
repeated string on the matching side is a drift that silently orphans every parked card." Seven terminal-park
tokens violated that shape on the shipped tree: `workflows/unclaimed-graph-work.ts::hasDurableRecoveryRecord`
restated all seven as raw literals, `executor/execution-rearm.ts` carried both an exported prefix and a raw
template of the same token, and `executor/route-graph-merge-failure-to-retry.ts` authored its token through a
runtime `.toUpperCase().replaceAll("-", "_")` transform of a kebab-case value — so the matcher compared
against bytes no producer writes literally. The literals now have ONE home, `src/refusal-park-tokens.ts`.

This file is the ratchet that keeps it that way, plus the behavior half that proves the seam still reads
each park sentence. The structural scan is a CODE-CONSTRUCT guard (the class AGENTS.md keeps exempt from the
no-source-text-assertion rule) and strips comments first, per the precedent in
`src/__tests__/legacy-tombstones.test.ts`, so an FNXC note that *names* a token is never read as a use.

The scan is deliberately engine-scoped. `PLANNING_FAILED_EXHAUSTED:` has a second, structural copy inside
`@fusion/core` (`tasks/planning-stranded-retry.ts`) because core cannot import engine; a ratchet that
demanded a single copy across both packages would be asking for an illegal import.
*/
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { WorkflowWorkItem } from "@fusion/core";
import {
  DETERMINISTIC_SPEC_VALIDATION_EXHAUSTED,
  EXECUTION_DISPATCH_LOOP_EXHAUSTED_PREFIX,
  EXECUTION_REARM_EXHAUSTED_PREFIX,
  MERGE_BOUNDARY_UNPROVEN_ERROR_PREFIX,
  PLANNING_FAILED_EXHAUSTED_PREFIX,
  PLANNING_FENCE_PARK_ERROR_PREFIX,
  PLANNING_RESEED_CYCLE_EXHAUSTED_PREFIX,
} from "../refusal-park-tokens.js";
import { evaluateUnclaimedGraphWork, type UnclaimedGraphWorkInput } from "../workflows/unclaimed-graph-work.js";

const ENGINE_SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const OWNERSHIP_FILE = join(ENGINE_SRC, `refusal-park-tokens.ts`);

/** Every park token a matcher may read out of `task.error`, with the card that documents the lane. */
const REFUSAL_TOKENS: Array<{ token: string; lane: string }> = [
  { token: EXECUTION_REARM_EXHAUSTED_PREFIX, lane: "RUFU-308 execution re-arm" },
  { token: PLANNING_RESEED_CYCLE_EXHAUSTED_PREFIX, lane: "RUFU-768 planning re-seed ceiling" },
  { token: PLANNING_FENCE_PARK_ERROR_PREFIX, lane: "RUFU-288 planning fence park" },
  { token: PLANNING_FAILED_EXHAUSTED_PREFIX, lane: "legacy planning authoring exhaustion" },
  { token: DETERMINISTIC_SPEC_VALIDATION_EXHAUSTED, lane: "RUFU-485 deterministic spec rejection" },
  { token: MERGE_BOUNDARY_UNPROVEN_ERROR_PREFIX, lane: "FN-9168 merge boundary unproven" },
  { token: EXECUTION_DISPATCH_LOOP_EXHAUSTED_PREFIX, lane: "FN-7863 execution dispatch loop" },
];

/** Strip block and line comments so a note that NAMES a token is not read as a use of it. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

function collectSourceFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__" || entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectSourceFiles(full, out);
      continue;
    }
    if (entry.endsWith(".ts") || entry.endsWith(".tsx")) out.push(full);
  }
}

/**
 * A quoted occurrence only. `EXECUTION_REARM_EXHAUSTED_PREFIX` as an identifier is a CONSUMER and legal
 * anywhere; `"EXECUTION_REARM_EXHAUSTED` or `` `EXECUTION_REARM_EXHAUSTED: `` is a second writer.
 */
function quotedLiteralPattern(token: string): RegExp {
  return new RegExp(`["'\`]${token}`);
}

const sourceFiles: string[] = [];
collectSourceFiles(ENGINE_SRC, sourceFiles);

describe("refusal park tokens have exactly one writer (RUFU RefusalOwnership rule)", () => {
  it("scans a non-trivial production source set (guards against a silently empty sweep)", () => {
    expect(sourceFiles.length).toBeGreaterThan(200);
  });

  it.each(REFUSAL_TOKENS)("the literal for the $lane park is quoted in exactly one file", ({ token }) => {
    const carriers: string[] = [];
    for (const file of sourceFiles) {
      if (quotedLiteralPattern(token).test(stripComments(readFileSync(file, "utf8")))) {
        carriers.push(relative(join(ENGINE_SRC, ".."), file));
      }
    }
    // Non-empty by construction: an empty list would mean the scan cannot see the token at all, which is a
    // broken sweep, not a clean tree. The expectation below fails it as a missing carrier, never as a pass.
    expect(carriers).toEqual([`src${sep}refusal-park-tokens.ts`]);
  });

  it("keeps the owner module as the single definition site", () => {
    const code = stripComments(readFileSync(OWNERSHIP_FILE, "utf8"));
    for (const { token } of REFUSAL_TOKENS) {
      const definitions = code.match(new RegExp(`export const [A-Z_]+ = ["'\`]${token}`, "g")) ?? [];
      expect(definitions.length).toBe(1);
    }
  });
});

/* ------------------------------------------------------------------ *
 * The behavior half: the seam still treats each park sentence as an
 * announcement, and reads it from the SAME constant the producer writes.
 * ------------------------------------------------------------------ */

const NOW = Date.parse("2026-12-07T00:00:00.000Z");
const STALE = new Date(NOW - 3_600_000).toISOString();

function row(overrides: Partial<WorkflowWorkItem> = {}): WorkflowWorkItem {
  return {
    id: "WI-1",
    runId: "RUN-1",
    taskId: "RUFU-TEST",
    nodeId: "execute",
    kind: "task",
    state: "failed",
    attempt: 1,
    retryAfter: null,
    deferredSince: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    sourceColumn: "todo",
    targetColumn: "in-progress",
    irHash: null,
    principalAgentId: null,
    workflowRole: "triage",
    authorityKind: "role-pool",
    nodeInstanceId: null,
    waitReason: null,
    createdAt: STALE,
    updatedAt: STALE,
    ...overrides,
  } as WorkflowWorkItem;
}

function input(overrides: Partial<UnclaimedGraphWorkInput> = {}): UnclaimedGraphWorkInput {
  return {
    task: {
      id: "RUFU-TEST",
      column: "todo",
      status: null,
      error: null,
      paused: false,
      userPaused: false,
      updatedAt: STALE,
      sourceMetadata: null,
      autoMerge: true,
      hasDurableSpec: true,
      blockedBy: null,
      overlapBlockedBy: null,
    } as UnclaimedGraphWorkInput["task"],
    items: [row()],
    planningColumns: new Set(["todo", "hold", "triage"]),
    wipColumns: new Set(["in-progress"]),
    holdColumns: new Set(["hold"]),
    lanesReadable: true,
    liveness: "idle",
    drain: { windowLimit: 20, reachedByDueWindow: true, drainProgressAgeMs: 600_000 },
    nodeSeam: "execute",
    now: NOW,
    episode: null,
    ...overrides,
    // A durable terminal record is what the arm under test is supposed to notice; the row must not
    // already carry it, or every case would pass through the `terminalRecordExists` short-circuit.
    ...(overrides.terminalRecordExists === undefined ? { terminalRecordExists: false } : {}),
  } as UnclaimedGraphWorkInput;
}

describe("hasDurableRecoveryRecord reads every park sentence from its exported constant", () => {
  it.each(REFUSAL_TOKENS)("recognizes a %lane park sentence", ({ token }) => {
    const decision = evaluateUnclaimedGraphWork(input({
      task: { ...input().task, error: `${token} this sentence was authored by the producing lane` },
    }));
    expect(decision.code).toBe("terminal-recorded");
    expect(decision.owner).toBe("operator");
  });

  it("does not mistake an unrelated failure sentence for an announced park", () => {
    const decision = evaluateUnclaimedGraphWork(input({
      task: { ...input().task, error: "some unrelated failure with no park token in it" },
    }));
    expect(decision.code).not.toBe("terminal-recorded");
  });
});
