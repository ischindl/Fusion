import { describe, it, expect } from "vitest";
import { formatVitestAttributionNote } from "../vitest-attribution-note.js";

/*
FNXC:VitestKillScopeAttribution 2026-12-04-01:39 (RUFU-1136):
These are the unit half of the TUI's kill-scope signal; `vitest-kill-attribution-lines.test.ts` is the
behavioral half that drives a real controller with a relocated proc table and a `process.kill` spy. What
this file can pin that the behavioral file cannot is the TOTALITY of the formatter: every state names its
own remedy, and a state that is not one of the four still reports the degraded end of the vocabulary
rather than silence. That case is unreachable from the controller — `classifyVitestAttribution` is total —
so it can only arrive through a hand-built or future-shaped object, which is exactly when an absent
clause would become a false "scoped, don't worry".

Assertions are on observable substrings and on nullness, never on a comment or a source-text scan.
*/
describe("formatVitestAttributionNote", () => {
  it("says nothing when attribution is in force, so a scoped kill keeps its exact old line", () => {
    expect(formatVitestAttributionNote("attributed", 0)).toBeNull();
    // The count must not resurrect a clause: attributed means every candidate resolved.
    expect(formatVitestAttributionNote("attributed")).toBeNull();
  });

  it("names the probe's whole view as the scope when the host exposes no process table", () => {
    const note = formatVitestAttributionNote("unavailable", 0);
    expect(note).toContain("NOT scoped to this project");
    expect(note).toContain("no readable process table");
    /*
    FNXC:VitestKillScopeAttribution 2026-12-05-01:29 (RUFU-1136):
    Review N2: the `unavailable` arm is also what Windows reports, and there the probe never ran (`pgrep`
    and `ps` are POSIX), so the set is EMPTY. "every vitest process on the machine" was therefore a false
    sentence on the one host that shows a count of zero, while macOS genuinely does mean the machine.
    "the probe can see" is true for both and matches the wording the Command Center uses for this state.
    */
    expect(note).toContain("every vitest process the probe can see");
    expect(note).not.toContain("every vitest process on the machine");
    expect(note).toContain("not only this project's");
  });

  it("names machine-wide scope when the project's checkout did not resolve, and blames the right thing", () => {
    const note = formatVitestAttributionNote("unscoped", 0);
    expect(note).toContain("NOT scoped to this project");
    expect(note).toContain("checkout could not be resolved");
    // The two degraded causes carry different remedies, so their sentences must not be interchangeable.
    expect(note).not.toContain("process table");
    expect(formatVitestAttributionNote("unavailable", 0)).not.toContain("checkout could not be resolved");
  });

  it("states scope as a property of the set, so the same clause is true on a branch that killed nothing", () => {
    // The `[k]` handler appends this to "No vitest processes found." too. A clause worded as an act
    // ("this signalled ...") would be false there, so the set-scoped wording is the contract.
    for (const state of ["unavailable", "unscoped"] as const) {
      const note = formatVitestAttributionNote(state, 0);
      expect(note).toContain("this set covers");
      expect(note).not.toContain("this signalled");
      expect(note).not.toContain("killed");
    }
  });

  it("counts the unknown owners on a partially scoped scan and says they stayed killable", () => {
    const many = formatVitestAttributionNote("partial", 2);
    expect(many).toContain("partially scoped");
    expect(many).toContain("2 candidates had");
    expect(many).toContain("stays killable");
    // Naming the count is the point: the operator can tell one stray from a dozen.
    expect(many).not.toContain("at least one");

    const one = formatVitestAttributionNote("partial", 1);
    expect(one).toContain("1 candidate had");
    expect(one).toContain("its owner is unknown");
    expect(one).not.toContain("their owner");
  });

  it.each([undefined, null, "", "attributed-but-missing"] as const)(
    "treats the unknown shape (%#) as degraded, never as attribution being in force",
    (state) => {
      const note = formatVitestAttributionNote(state as never, 0);
      expect(note).not.toBeNull();
      expect(note).toContain("UNKNOWN");
      expect(note).toContain("every vitest process on the machine");
    },
  );

  it("returns a clause that concatenates onto a base sentence without a stray separator", () => {
    const base = "Killed 2 vitest processes: 4211, 4212";
    const line = `${base}${formatVitestAttributionNote("unavailable", 0) ?? ""}`;
    expect(line).toContain(`${base} — NOT scoped`);
    expect(line).not.toContain(`${base}—`);
    expect(`${base}${formatVitestAttributionNote("attributed", 0) ?? ""}`).toBe(base);
  });
});
