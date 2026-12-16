/*
FNXC:HoldReleaseUntracedRefusal 2026-12-13-14:44 (RUFU-1130):

The silent-withhold class. Two hold/release sweep arms decide "I am not releasing this card now" and wrote
NOTHING anywhere: arm A1 (a `holdConfig.release` string outside the closed five-value trait vocabulary falls
through every branch to the silent `!shouldRelease` skip, which marks the card evaluated so the never-evaluated
announcer never names it either) and arm A2 (`no-release-target` enters `result.held`, but the park-code table
has no key and no prefix rule for it, so `publishWipAdmissionHold` returns before any write). A card refused
by either arm carried no episode, no stall reason and no History line — "the engine refuses this card forever"
was indistinguishable from "the engine never saw this card".

These tests run the SWEEP (`runHoldReleaseSweep`), the real entry point, and assert observable outcomes on the
fake store's captured calls: exactly one `[hold-release] Not released` line per (card, reason, window) through
the once-seam (or the `logEntry` fallback), `updateTask` never receiving a `sourceMetadataPatch` for the card,
and `wipAdmissionParkDefersDispatch` / `wipAdmissionParkDefersGraphEntry` remaining `undefined` — the trace
must appear WITHOUT turning the refusal into a dispatch deferral, because an episode is a deferral and these
arms' cards are ready to run (the RUFU-393 code-review P0 shape).

The structural census ratchet at the bottom is a code-construct guard (allowed by the no-comment-assertions
rule): it strips comments from `hold-release.ts`, extracts every AUTHORED held-reason literal pushed onto
`result.held`, and asserts each is classified in `HOLD_RELEASE_ARM_TRACING`, that no `"narrated"` reason maps
to a gate code or matches its prefix rules, and that the two narrated arms are paired with their collect
calls. It never asserts that a comment or an `FNXC:` stamp exists.
*/
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";
import { WIP_ADMISSION_STALL_METADATA_KEY } from "@fusion/core";

import {
  resetHoldReleaseInstrumentation,
  runHoldReleaseSweep,
} from "../execution/hold-release.js";
import { resetReleaseQueues } from "../execution/release-queue.js";
import {
  HOLD_RELEASE_ARM_TRACING,
  holdReleaseArmNeedsNarration,
  wipAdmissionParkCodeForHeldReason,
  wipAdmissionParkDefersDispatch,
  wipAdmissionParkDefersGraphEntry,
} from "../execution/wip-admission-park.js";
import { schedulerLog } from "../logger.js";

const NOW_MS = Date.parse("2026-11-02T00:00:00.000Z");
const now = (): number => NOW_MS;

/** The planned prompt shape the readiness gates let through; unused by the narrated arms but kept for parity. */
const PLANNED_PROMPT = "# Planned\n\n## Mission\nImplement the approved work.\n";

function card(id: string, column: string, over: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    description: "",
    column,
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    columnMovedAt: "2026-11-01T00:00:00.000Z",
    prompt: PLANNED_PROMPT,
    ...over,
  } as Task;
}

interface Harness {
  store: TaskStore;
  tasks: Task[];
  /** Every History line the pass wrote, in order (both once-seam and fallback land here). */
  history: string[];
  updateTask: ReturnType<typeof vi.fn>;
}

/**
 * The sweep's whole store surface, on the `wip-admission-park.test.ts` fake shape: `updateTask` applies a
 * key-level `sourceMetadataPatch` the way the real store does; `logEntryOnce` honours `dedupeKey`/`windowMs`
 * and reports the boolean the real impl reports; `logEntry` is captured for the fallback path.
 */
function harness(tasks: Task[], ir: WorkflowIr, projectId: string, opts: { withoutLogEntryOnce?: boolean; throwingLogEntryOnce?: boolean; settings?: Record<string, unknown> } = {}): Harness {
  const selection = { workflowId: "custom:untraced-wf", stepIds: [] };
  const history: string[] = [];
  const dedupe = new Map<string, number>();
  const updateTask = vi.fn(async (id: string, patch: Record<string, unknown>) => {
    const cur = tasks.find((t) => t.id === id);
    const meta = patch.sourceMetadataPatch;
    if (cur && meta && typeof meta === "object") {
      cur.sourceMetadata = { ...(cur.sourceMetadata ?? {}), ...(meta as Record<string, unknown>) };
    }
    return cur ?? undefined;
  });
  const logEntryOnce = vi.fn(async (_id: string, entry: { action: string; dedupeKey: string; windowMs: number }) => {
    if (opts.throwingLogEntryOnce) throw new Error("log sink down");
    const seen = dedupe.get(entry.dedupeKey);
    if (seen !== undefined && NOW_MS - seen < entry.windowMs) return false;
    dedupe.set(entry.dedupeKey, NOW_MS);
    history.push(entry.action);
    return true;
  });
  const logEntry = vi.fn(async (_id: string, action: string) => {
    history.push(action);
  });
  const base: Record<string, unknown> = {
    getWorkflowSettingsProjectId: () => projectId,
    getSettings: vi.fn(async () => opts.settings ?? { maxConcurrent: 3 }),
    listTasks: vi.fn(async () => tasks),
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    moveTaskIf: vi.fn(async (id: string, column: string) => {
      const cur = tasks.find((t) => t.id === id)!;
      cur.column = column;
      return { task: cur, moved: true };
    }),
    updateTask,
    updateTaskAtomic: vi.fn(async (_id: string, mutate: (live: Task) => unknown) => {
      const cur = tasks.find((t) => t.id === _id)!;
      const patch = await mutate(cur);
      if (patch) {
        const { sourceMetadataPatch, ...rest } = patch as Record<string, unknown> & { sourceMetadataPatch?: Record<string, unknown> };
        if (sourceMetadataPatch) cur.sourceMetadata = { ...(cur.sourceMetadata ?? {}), ...sourceMetadataPatch };
        Object.assign(cur, rest);
      }
      return cur;
    }),
    logEntry,
    getTaskDocument: vi.fn(async () => null),
    upsertTaskDocument: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getTaskWorkflowSelection: vi.fn(() => selection),
    getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
    getWorkflowDefinition: vi.fn(async () => ({ ir })),
  };
  if (!opts.withoutLogEntryOnce) base.logEntryOnce = logEntryOnce;
  return { store: base as unknown as TaskStore, tasks, history, updateTask };
}

/** History lines carrying the narration prefix, whatever channel wrote them. */
function narrationLines(h: Harness): string[] {
  return h.history.filter((line) => line.startsWith("[hold-release] Not released"));
}

/** Episode patches the sweep wrote for a card — the narrated arms must never produce one. */
function episodePatchesFor(h: Harness, taskId: string): number {
  return (h.updateTask.mock.calls as unknown as Array<[string, Record<string, unknown>]>)
    .filter(([id, patch]) => id === taskId && patch.sourceMetadataPatch
      && WIP_ADMISSION_STALL_METADATA_KEY in (patch.sourceMetadataPatch as object)).length;
}

function ir(columns: WorkflowIr["columns"]): WorkflowIr {
  return { version: "v2", id: "custom:untraced-wf", name: "untraced", nodes: [], edges: [], columns } as unknown as WorkflowIr;
}

/** Arm A1's board: a hold column whose `release` value is outside the closed trait vocabulary. */
function unrecognizedReleaseIr(): WorkflowIr {
  return ir([
    { id: "todo", label: "Todo", traits: [{ trait: "hold", config: { release: "on-thursday" } }] },
    { id: "done", label: "Done", traits: [{ trait: "complete" }] },
  ] as unknown as WorkflowIr["columns"]);
}

/**
 * Arm A2's board: an elapsed timer hold in a single-column workflow, so `resolveReleaseTarget` has no
 * adjacency, no `defaultReleaseColumn` and no `next` to resolve — the target genuinely does not exist.
 */
function noTargetTimerIr(): WorkflowIr {
  return ir([
    { id: "todo", label: "Todo", traits: [{ trait: "hold", config: { release: "timer", deadlineAt: "2026-11-01T00:00:00.000Z" } }] },
  ] as unknown as WorkflowIr["columns"]);
}

describe("hold-release untraced refusals narrate on the card (RUFU-1130)", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    resetReleaseQueues();
    vi.restoreAllMocks();
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
  });

  it("A1: an unrecognized release value writes one narration line and no episode", async () => {
    const contender = card("A1-CARD", "todo");
    const h = harness([contender], unrecognizedReleaseIr(), "proj-untraced-a1");

    const result = await runHoldReleaseSweep(h.store, { now });

    // The card was never classified held: the held composition is unchanged, not extended.
    expect(result.held).toEqual([]);
    // Exactly one bounded narration line, through the once-seam.
    const lines = narrationLines(h);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[hold-release] Not released");
    expect(lines[0]).toContain("on-thursday");
    expect(lines[0]).toContain("No capacity limit is involved");
    // No episode, no sourceMetadataPatch for the card, and the trace is not a dispatch deferral.
    expect(episodePatchesFor(h, "A1-CARD")).toBe(0);
    expect(contender.sourceMetadata?.[WIP_ADMISSION_STALL_METADATA_KEY]).toBeUndefined();
    expect(wipAdmissionParkDefersDispatch(contender, NOW_MS)).toBeUndefined();
    expect(await wipAdmissionParkDefersGraphEntry(contender, undefined, NOW_MS)).toBeUndefined();
  });

  it("A2: a satisfied timer hold with no resolvable target narrates without entering a deferral", async () => {
    const contender = card("A2-CARD", "todo");
    const h = harness([contender], noTargetTimerIr(), "proj-untraced-a2");

    const result = await runHoldReleaseSweep(h.store, { now });

    // The held composition is UNCHANGED: the card is still held with the same reason.
    expect(result.held).toContainEqual({ taskId: "A2-CARD", reason: "no-release-target" });
    const lines = narrationLines(h);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("no release target column could be resolved");
    expect(lines[0]).toContain("No capacity limit is involved");
    // The unmapped held reason published no episode (publishWipAdmissionHold's early return stands),
    // and the narration is not a dispatch deferral.
    expect(episodePatchesFor(h, "A2-CARD")).toBe(0);
    expect(wipAdmissionParkDefersDispatch(contender, NOW_MS)).toBeUndefined();
    expect(await wipAdmissionParkDefersGraphEntry(contender, undefined, NOW_MS)).toBeUndefined();
  });

  it("ordinary waits stay quiet: manual, external-event, timer-not-elapsed, deps-unsatisfied", async () => {
    const tasks = [
      card("M1", "manual"),
      card("E1", "event"),
      card("T1", "timer-col"),
      card("D1", "dep-holder"),
      card("D2", "dep-gate", { dependencies: ["D1"] }),
    ];
    const quietIr = ir([
      { id: "manual", label: "Manual", traits: [{ trait: "hold", config: { release: "manual" } }] },
      { id: "event", label: "Event", traits: [{ trait: "hold", config: { release: "external-event" } }] },
      { id: "timer-col", label: "Timer", traits: [{ trait: "hold", config: { release: "timer", deadlineAt: "2099-01-01T00:00:00.000Z" } }] },
      { id: "dep-holder", label: "Dep Holder", traits: [{ trait: "hold", config: { release: "manual" } }] },
      { id: "dep-gate", label: "Dep Gate", traits: [{ trait: "hold", config: { release: "dependency" } }] },
      { id: "done", label: "Done", traits: [{ trait: "complete" }] },
    ] as unknown as WorkflowIr["columns"]);
    const h = harness(tasks, quietIr, "proj-untraced-quiet");

    const result = await runHoldReleaseSweep(h.store, { now });

    // Every ordinary wait still lands in result.held with its documented reason …
    expect(result.held).toContainEqual({ taskId: "M1", reason: "manual-only" });
    expect(result.held).toContainEqual({ taskId: "E1", reason: "external-event-only" });
    expect(result.held).toContainEqual({ taskId: "T1", reason: "timer-not-elapsed" });
    expect(result.held).toContainEqual({ taskId: "D2", reason: "deps-unsatisfied" });
    // … and NONE of them grows a narration line: the waits keep their documented meaning.
    expect(narrationLines(h)).toEqual([]);
  });

  it("a mapped arm keeps its episode and gains no narration line", async () => {
    const tasks = [card("CAND", "todo"), card("OCC", "in-progress")];
    const capacityIr = ir([
      { id: "todo", label: "Todo", traits: [{ trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", label: "In Progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "done", label: "Done", traits: [{ trait: "complete" }] },
    ] as unknown as WorkflowIr["columns"]);
    const h = harness(tasks, capacityIr, "proj-untraced-mapped", { settings: { maxConcurrent: 1 } });

    const result = await runHoldReleaseSweep(h.store, { now });

    expect(result.held).toContainEqual({ taskId: "CAND", reason: "downstream-full" });
    // The episode authorship is unchanged: the mapped arm still publishes its episode …
    expect(episodePatchesFor(h, "CAND")).toBeGreaterThan(0);
    // … and the RUFU-1110 History mirror still speaks for it, with no narration line on top.
    expect(h.history.join("\n")).toContain("WIP admission withheld");
    expect(narrationLines(h)).toEqual([]);
  });

  it("classifies parameterized mapped reasons as episode arms, never narrated", () => {
    // The prefix-delegation refinement: a literal-only table lookup would misread both of these.
    expect(holdReleaseArmNeedsNarration("awaiting-planning:probe-x")).toBe(false);
    expect(holdReleaseArmNeedsNarration("reservation-gate-refused:file-scope")).toBe(false);
    expect(wipAdmissionParkCodeForHeldReason("awaiting-planning:probe-x")).toBe("awaiting-planning");
    expect(wipAdmissionParkCodeForHeldReason("reservation-gate-refused:file-scope")).toBe("reservation-gate-refused");
  });

  it("dedupes two passes in one window to a single line per (card, reason, boundary)", async () => {
    const contender = card("DEDUP-CARD", "todo");
    const h = harness([contender], unrecognizedReleaseIr(), "proj-untraced-dedup");

    await runHoldReleaseSweep(h.store, { now });
    await runHoldReleaseSweep(h.store, { now });

    expect(narrationLines(h)).toHaveLength(1);
  });

  it("delivers the line through the logEntry fallback when the store lacks logEntryOnce", async () => {
    const contender = card("FALLBACK-CARD", "todo");
    const h = harness([contender], unrecognizedReleaseIr(), "proj-untraced-fallback", { withoutLogEntryOnce: true });

    await runHoldReleaseSweep(h.store, { now });

    expect(narrationLines(h)).toHaveLength(1);
  });

  it("survives a throwing or rejecting logEntryOnce with verdicts identical to the healthy run", async () => {
    const healthy = harness([card("SINK-CARD", "todo")], unrecognizedReleaseIr(), "proj-untraced-sink-healthy");
    const healthyResult = await runHoldReleaseSweep(healthy.store, { now });

    const throwing = harness([card("SINK-CARD", "todo")], unrecognizedReleaseIr(), "proj-untraced-sink-throw", { throwingLogEntryOnce: true });
    // If the sweep throws, this line fails the test with the sweep's own error — that is the assertion.
    const throwingResult = await runHoldReleaseSweep(throwing.store, { now });

    expect(throwingResult).toBeDefined();
    expect(throwingResult!.held).toEqual(healthyResult.held);
    expect(throwingResult!.released).toEqual(healthyResult.released);
    expect(throwingResult!.budgetTruncated).toBe(healthyResult.budgetTruncated);
  });

  it("writes zero narration lines when the post-loop write allowance is exhausted, verdicts intact", async () => {
    /*
    400 capacity-held cards consume the whole `MAX_POST_LOOP_WRITES_PER_PASS` allowance in the publish
    fan-out before the narration drain runs, so the drain's `postLoop.remainingWrites() <= 0` guard must
    refuse every line while the pass still returns its full verdicts.
    */
    const tasks = [
      ...Array.from({ length: 400 }, (_unused, index) => card(`FILL-${String(index).padStart(3, "0")}`, "todo")),
      card("OCC", "in-progress"),
      card("NARR-CAND", "weird"),
    ];
    // The 400 fill cards exercise the allowance in the publish fan-out; NARR-CAND sits in the
    // unrecognized-release column, so its narration is collected but must drain zero lines.
    const fillIr = ir([
      { id: "todo", label: "Todo", traits: [{ trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", label: "In Progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "weird", label: "Weird", traits: [{ trait: "hold", config: { release: "on-thursday" } }] },
      { id: "done", label: "Done", traits: [{ trait: "complete" }] },
    ] as unknown as WorkflowIr["columns"]);
    const h = harness(tasks, fillIr, "proj-untraced-exhaust", { settings: { maxConcurrent: 1 } });

    const result = await runHoldReleaseSweep(h.store, { now });

    // The fill population really exercised the allowance: every fill card is held downstream-full …
    expect(result.held.length).toBeGreaterThanOrEqual(400);
    expect(result.postLoopWriteCount).toBeDefined();
    // … and the narration drain wrote nothing while the allowance was gone. The narration candidate was
    // collected (it reached the A1 arm) but its line was withheld by the bound.
    expect(narrationLines(h)).toEqual([]);
    // The pass's own verdicts stay intact: no field of the result was lost to the bound.
    expect(result.budgetTruncated ?? false).toBe(false);
    expect(result.held.filter((entry) => entry.reason === "downstream-full").length).toBeGreaterThanOrEqual(400);
  });
});

/*
FNXC:HoldReleaseUntracedRefusal 2026-12-13-14:44 (RUFU-1130):
The structural census ratchet. A code-construct guard, allowed by the repo's no-comment-assertions rule: it
asserts SOURCE CONSTRUCTS (which literals are pushed onto `result.held`, how they classify, which arms are
paired with a collect call), never that a comment or an `FNXC:` stamp exists.
*/
describe("hold-release held-reason census (RUFU-1130)", () => {
  const SOURCE = fileURLToPath(new URL("../execution/hold-release.ts", import.meta.url));

  function stripComments(src: string): string {
    return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  }

  /** Every `result.held.push(...)` call site, extracted by paren matching. */
  function pushSites(src: string): string[] {
    const needle = "result.held.push(";
    const sites: string[] = [];
    let idx = 0;
    while ((idx = src.indexOf(needle, idx)) !== -1) {
      let depth = 0;
      let end = -1;
      for (let i = idx + needle.length - 1; i < src.length; i += 1) {
        const ch = src[i]!;
        if (ch === "(") depth += 1;
        else if (ch === ")") {
          depth -= 1;
          if (depth === 0) { end = i; break; }
        }
      }
      if (end === -1) throw new Error("unbalanced result.held.push site in hold-release.ts");
      sites.push(src.slice(idx, end + 1));
      idx = end + 1;
    }
    return sites;
  }

  /** The reason expression of one push site: text after `reason:` up to the first top-level `,` or `}`. */
  function reasonExprOf(site: string): string {
    const m = /reason:\s*/.exec(site);
    if (!m) return "";
    const rest = site.slice(m.index + m[0].length);
    let depth = 0;
    for (let i = 0; i < rest.length; i += 1) {
      const ch = rest[i]!;
      if (ch === "(" || ch === "{" || ch === "[") depth += 1;
      else if (ch === ")" || ch === "}" || ch === "]") {
        if (depth === 0) return rest.slice(0, i).trim();
        depth -= 1;
      } else if (ch === "," && depth === 0) return rest.slice(0, i).trim();
    }
    return rest.trim();
  }

  function assignmentExpr(src: string, name: string): string | undefined {
    const m = new RegExp(`const ${name}\\s*=\\s*([\\s\\S]*?);`).exec(src);
    return m ? m[1] : undefined;
  }

  it("classifies every authored held-reason literal and pairs the narrated arms", () => {
    const src = stripComments(readFileSync(SOURCE, "utf8"));
    const sites = pushSites(src);
    expect(sites.length, "the census needs the push sites to exist").toBeGreaterThanOrEqual(9);

    const literals = new Set<string>();
    const templates = new Set<string>();
    const dynamicIds = new Set<string>();

    for (const site of sites) {
      const expr = reasonExprOf(site);
      for (const m of expr.matchAll(/"([^"]+)"/g)) literals.add(m[1]!);
      for (const m of expr.matchAll(/`([^`]*)`/g)) templates.add(m[1]!);
      // A bare identifier is a dynamic push: resolve it through its own assignment once.
      if (/^[A-Za-z_$][\w$]*$/.test(expr)) {
        const assigned = assignmentExpr(src, expr);
        if (assigned === undefined) { dynamicIds.add(expr); continue; }
        for (const m of assigned.matchAll(/"([^"]+)"/g)) literals.add(m[1]!);
        for (const m of assigned.matchAll(/`([^`]*)`/g)) templates.add(m[1]!);
        if (![...assigned.matchAll(/"([^"]+)"/g)].length && ![...assigned.matchAll(/`([^`]*)`/g)].length) {
          dynamicIds.add(expr);
        }
      }
    }

    /*
    The template expansions are the two the sweep actually authors: `` `${release}-only` `` is branch-guarded
    to `manual` / `external-event` (the only two values that reach it), and `` `awaiting-planning:${…}` `` is
    the parameterized readiness family the prefix rule maps.
    */
    const expansions: Record<string, string[]> = {
      "${release}-only": ["manual-only", "external-event-only"],
    };
    const authored = new Set<string>(literals);
    for (const [template, values] of Object.entries(expansions)) {
      if (templates.has(template)) for (const value of values) authored.add(value);
    }

    // 1. Every authored literal is classified in the tracing table.
    for (const literal of authored) {
      expect(HOLD_RELEASE_ARM_TRACING[literal], `unclassified authored held reason: ${literal}`).toBeDefined();
    }
    // The parameterized readiness family and the reservation-gate family are classified too.
    expect(HOLD_RELEASE_ARM_TRACING["awaiting-planning"]).toBe("episode");
    expect(HOLD_RELEASE_ARM_TRACING["reservation-gate-refused"]).toBe("episode");
    // The two dynamic pushes are excluded BY DESIGN: `carried` re-pushes an authored literal (RUFU-558) and
    // `heldReason` is the closed `WipAdmissionRejection` union plus the authored fallback above.
    expect(src).toContain("reason: carried");
    expect(src).toContain("reason: heldReason");
    expect(dynamicIds.has("carried"), "the carried re-push stays dynamic by construction").toBe(true);

    // 2. No "narrated" reason maps to a gate code or matches its prefix rules.
    for (const [reason, classification] of Object.entries(HOLD_RELEASE_ARM_TRACING)) {
      if (classification === "narrated") {
        expect(wipAdmissionParkCodeForHeldReason(reason), `narrated reason must stay unmapped: ${reason}`).toBeUndefined();
      }
      if (classification === "episode") {
        expect(wipAdmissionParkCodeForHeldReason(reason), `episode reason must stay mapped: ${reason}`).toBeDefined();
      }
    }

    // 3. The silent `!shouldRelease` arm is paired with the A1 narration collect. The timer branch carries
    // an `if (!shouldRelease)` of its own, so the anchor is the LAST occurrence — the silent arm sits after
    // every release-kind branch.
    const a1Idx = src.lastIndexOf("if (!shouldRelease) {");
    expect(a1Idx, "the !shouldRelease arm must exist").toBeGreaterThan(-1);
    const a1Window = src.slice(a1Idx, a1Idx + 1500);
    expect(a1Window).toContain("pendingReleaseNarrations.push");
    expect(a1Window).toContain("release-config-unrecognized");
    expect(a1Window).toContain("evaluatedTaskIds.add(task.id)");

    // 4. The `no-release-target` held push is paired with the A2 narration collect ahead of it.
    const a2PushIdx = src.indexOf('result.held.push({ taskId: task.id, reason: "no-release-target" });');
    expect(a2PushIdx, "the no-release-target push must exist").toBeGreaterThan(-1);
    const a2Window = src.slice(Math.max(0, a2PushIdx - 1500), a2PushIdx);
    expect(a2Window).toContain("pendingReleaseNarrations.push");
    expect(a2Window).toContain("no-release-target");
  });

  it("keeps the two narrated arms narrated: unmapped, non-deferring, unknown reasons default to narrated", () => {
    expect(holdReleaseArmNeedsNarration("no-release-target")).toBe(true);
    expect(holdReleaseArmNeedsNarration("release-config-unrecognized")).toBe(true);
    // A new arm nobody classified defaults to leaving a trace, never to silence.
    expect(holdReleaseArmNeedsNarration("some-future-arm-nobody-reasoned-about")).toBe(true);
    // … while the documented waits and the mapped gates stay quiet.
    for (const quiet of ["manual-only", "external-event-only", "timer-not-elapsed", "deps-unsatisfied", "sweep-budget-exhausted", "downstream-full", "awaiting-approval"]) {
      expect(holdReleaseArmNeedsNarration(quiet), `ordinary/mapped arm must stay quiet: ${quiet}`).toBe(false);
    }
    // The sentence vocabulary itself (no capacity label, no occupancy numbers) is pinned by the seam's own
    // unit tests in wip-admission-park.test.ts.
  });
});