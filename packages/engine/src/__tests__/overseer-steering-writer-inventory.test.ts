/*
FNXC:PlannerSteeringOwnership 2026-11-29-23:20 (RUFU-588 step 6):
AN AUTOMATIC STEERING WRITER THAT NOBODY OWNS IS HOW A DEDUPE GUARD BECOMES DECORATION.

RUFU-586 landed the durable steering budget (`TaskStorePlannerSteeringLedger`) so the planner overseer stops
appending the same instruction to the same card on every poll. That guard lives in
`PlannerRecoveryController.tick`, BEFORE `dispatch()` and never inside the writer — which makes its coverage a
property of the CALL GRAPH, not of the ledger. A second automatic writer added beside the existing ones, or a
steering action routed around the tick, would restore the per-poll comment growth the guard exists to stop,
and every test of the ledger itself would stay green because the ledger was never consulted.

This belongs to RUFU-588 for the same reason the resolution fan-out does: a steering comment is appended to a
durable array on the task row, so a card that receives one instruction per poll carries a payload every later
read of that card materializes. The heaps this card was opened from were retaining board rows, and the
steering arrays were among the largest per-row payloads on the longest-lived cards.

So this is an INVENTORY, not a behaviour test. Behaviour tests prove a guard works on the paths they exercise;
only a census of the writers proves there are no others. It is a code-construct guard in the family of
`self-healing-selection-read-shape.test.ts` and `legacy-tombstones.test.ts`: matched lines are checked for
comment placement, so a call that exists only in prose cannot satisfy it.
*/
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

function engineSourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__" || entry === "node_modules") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) engineSourceFiles(full, found);
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) found.push(full);
  }
  return found;
}

/** True when the match sits in a comment rather than in executable code. */
function isInComment(lineBeforeMatch: string, wholeLine: string): boolean {
  if (wholeLine.trimStart().startsWith("*") || wholeLine.trimStart().startsWith("//")) return true;
  return lineBeforeMatch.includes("//") || lineBeforeMatch.includes("/*");
}

/**
 * The tightest enclosing named unit of a line: an object-literal async handler when the call lives inside
 * one (the overseer's dispatch handlers are object properties, not methods), otherwise the class method.
 */
function enclosingOwner(lines: string[], lineIndex: number): string {
  const method = /^\s{2}(?:private |public |protected )?(?:async )?([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
  const handler = /^\s{4,}([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(?:async\s*)?\(/;
  for (let i = lineIndex; i >= 0; i -= 1) {
    const asHandler = handler.exec(lines[i]);
    if (asHandler) return asHandler[1];
    const asMethod = method.exec(lines[i]);
    if (asMethod) return asMethod[1];
  }
  return "<module-scope>";
}

interface SteeringWriter {
  file: string;
  line: number;
  owner: string;
  /** The literal author passed to the writer. "user" is a human relay; "agent" is automatic. */
  author: "user" | "agent";
}

const ENGINE_ROOT = new URL("..", import.meta.url).pathname;
const WRITER_RE = /\.addSteeringComment\s*\(([^)]*)\)/g;

function collectWriters(): SteeringWriter[] {
  const writers: SteeringWriter[] = [];
  for (const file of engineSourceFiles(ENGINE_ROOT)) {
    const source = readFileSync(file, "utf8");
    const lines = source.split("\n");
    lines.forEach((line, index) => {
      for (const match of line.matchAll(WRITER_RE)) {
        if (isInComment(line.slice(0, match.index), line)) continue;
        writers.push({
          file: relative(ENGINE_ROOT, file),
          line: index + 1,
          owner: enclosingOwner(lines, index),
          author: /["']agent["']/.test(match[1] ?? "") ? "agent" : "user",
        });
      }
    });
  }
  return writers;
}

const writers = collectWriters();

/*
THE LEDGER-COVERED SET: reached only through `PlannerRecoveryController.tick`'s dispatch path, which asks the
durable steering budget first and returns `steeringDeduped` when it refuses.
*/
const LEDGER_COVERED = new Set(["injectGuidance", "requestTargetedFix"]);

/*
SEPARATELY GOVERNED, with the bound named so a reader can go check it still exists. An entry may not name a
mechanism this file cannot also see in code — see the next test, which asserts each named guard is present.
- `nudgeOverseerTask` writes as author "user": an operator spoke. RUFU-586's budget does not speak for a human.
- `requestConfirmation` posts a confirmation prompt the controller then parks in its own pending-confirmation
  register, which refuses a duplicate while one is outstanding — the FN-7513 contract.
- `deliverAdvice` is the session-advisor lane, bounded by its per-card severity state, not the planner budget.
*/
const SEPARATELY_GOVERNED: Readonly<Record<string, string>> = {
  nudgeOverseerTask: "human-authored relay (author=user), outside the automatic-author contract",
  requestConfirmation: "the controller's pending-confirmation register refuses a duplicate while one is outstanding",
  deliverAdvice: "session-advisor per-card severity state, not the planner steering budget",
};

describe("every automatic steering writer is owned by a cadence guard", () => {
  it("finds the writers at all (a scan that matches nothing guards nothing)", () => {
    // A regex that silently stopped matching would turn this whole file into a passing no-op, so the census
    // first proves it can see the writers it is about to classify.
    expect(writers.length).toBeGreaterThanOrEqual(5);
  });

  it("classifies every writer into an owning guard, naming the ones with none", () => {
    const unowned = writers.filter((w) =>
      w.author === "agent"
        ? !(LEDGER_COVERED.has(w.owner) || w.owner in SEPARATELY_GOVERNED)
        : !(w.owner in SEPARATELY_GOVERNED));

    expect(
      unowned.map((w) => `${w.file}:${w.line} ${w.owner} (author=${w.author})`),
      "a new automatic steering writer must declare which cadence guard owns it: add it to LEDGER_COVERED (it must then be reachable only through the tick's gate) or name its separate bound in SEPARATELY_GOVERNED",
    ).toEqual([]);
  });

  it("keeps every human relay write authored literally 'user'", () => {
    /*
    The author is not cosmetic: the persisted steering arrays record WHO spoke, and an automatic path that
    wrote as "user" would both evade the budget and misrepresent provenance on the card face.
    */
    for (const writer of writers.filter((w) => w.author === "user")) {
      expect(writer.owner).toBe("nudgeOverseerTask");
    }
  });

  it("asserts each named separate guard is still present in code", () => {
    /*
    The classification above is a CLAIM; this is the evidence. A record that names a mechanism nobody checks
    is how an inventory rots into a list of reassuring sentences.
    */
    const controller = readFileSync(
      new URL("../overseer/planner-recovery-controller.ts", import.meta.url).pathname, "utf8",
    );
    expect(controller).toContain("this.pendingConfirmations.get(key)");

    const advisor = readFileSync(
      new URL("../overseer/overseer-advisor-service.ts", import.meta.url).pathname, "utf8",
    );
    expect(advisor).toContain("lastAdviceSeverity");
  });
});

describe("the steering gate stays where RUFU-586 put it", () => {
  const controller = readFileSync(
    new URL("../overseer/planner-recovery-controller.ts", import.meta.url).pathname, "utf8",
  );

  it("asks the ledger for both instruction-posting actions, before dispatch", () => {
    // Both names must appear in the gate condition. A third action that posts an instruction has to be added
    // here, or it dispatches ungated — which is the exact drift this file exists to catch.
    expect(controller).toContain('decision.action === "inject_guidance"');
    expect(controller).toContain('decision.action === "request_targeted_fix"');
    const gateAt = controller.indexOf("evaluateSteeringGate(steeringRequest)");
    const dispatchAt = controller.indexOf("await this.dispatch(decision, task, ctx)");
    expect(gateAt).toBeGreaterThan(-1);
    expect(dispatchAt).toBeGreaterThan(-1);
    expect(
      gateAt,
      "the gate must be evaluated BEFORE dispatch: a writer already handed the instruction is the last party able to refuse it honestly",
    ).toBeLessThan(dispatchAt);
  });

  it("leaves retry_step ungated, because it posts no instruction", () => {
    // Pinning the NEGATIVE. A future "gate everything" change would start refusing step retries, which write
    // no comment and carry their own attempt budget.
    expect(controller).not.toContain('"retry_step" && this.steeringLedger');
    expect(controller).not.toContain("this.steeringLedger && decision.action === \"retry_step\"");
  });

  it("wires the ledger at the composition root, so the guard cannot be unwired silently", () => {
    const engine = readFileSync(new URL("../project-engine.ts", import.meta.url).pathname, "utf8");
    expect(engine).toContain("steeringLedger: new TaskStorePlannerSteeringLedger(store)");
  });
});

describe("the steering payload is bounded by cadence, never by trimming history", () => {
  it("truncates no persisted steering comment to hold memory down", () => {
    /*
    RUFU-588's operator constraint, restated as a ratchet. The heap pressure this card relieves comes from
    READS, and the tempting wrong fix is to drop old steering entries so each card carries less — which
    deletes the operator's own record of what the agent was told, precisely what a later investigation needs.
    No engine or store path may splice or cap the persisted steering array.
    */
    const persistence = readFileSync(
      new URL("../../../core/src/task-store/async/async-persistence.ts", import.meta.url).pathname, "utf8",
    );
    expect(persistence).not.toMatch(/steeringComments\s*=\s*[^;\n]*\.slice\(/);
    expect(persistence).not.toMatch(/steeringComments[^\n]{0,40}\.splice\(/);
  });
});
