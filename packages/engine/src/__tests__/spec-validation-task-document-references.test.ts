import { describe, expect, it } from "vitest";
import { ARTIFACT_MARKER_GRAMMAR } from "@fusion/core";
import { detectDanglingTaskDocReferences, formatDanglingDiagnostic } from "../spec-validation/task-document-references.js";

describe("detectDanglingTaskDocReferences", () => {
  it("flags FN-5110-style missing artifact references", async () => {
    const prompt = "## Context to Read First\n- `.fusion/tasks/FN-5110/failure-inventory.md`\n\n## Steps\n### Step 0: Preflight\n- Read .fusion/tasks/FN-5110/failure-inventory.md\n\n### Step 4: Verify\n- Use (.fusion/tasks/FN-5110/failure-inventory.md)\n\n### Step 5: Delivery\n- Final check: `.fusion/tasks/FN-5110/failure-inventory.md`";
    const refs = await detectDanglingTaskDocReferences(prompt, {
      rootDir: "/tmp/project",
      taskId: "FN-5112",
      existsImpl: async () => false,
    });

    expect(refs).toEqual([
      {
        path: ".fusion/tasks/FN-5110/failure-inventory.md",
        sections: ["Context to Read First", "Step 0", "Step 4", "Step 5", "Steps"],
      },
    ]);
  });

  /*
  FNXC:SpecValidationOwnership 2026-12-03-07:31 (RUFU-1320):
  This case used to cite FN-9999 while the card under validation was FN-5112, and to assert no refs with
  existsImpl answering false for everything. That assertion was the defect: it certified that a card name
  ending in PROMPT.md is exempt from the existence proof no matter whose folder it names, which is how
  RUFU-1154 got a plan approved whose Step 0 waited on RUFU-1153, a card that answers 404. The tolerated
  pair is THIS card's own artifacts, so the citation now names FN-5112.
  */
  it("ignores the card's OWN sibling PROMPT.md and task.json references without an existence proof", async () => {
    const prompt = `## Context to Read First\n- .fusion/tasks/FN-5112/PROMPT.md\n- .fusion/tasks/FN-5112/task.json\n- .fusion/tasks/FN-5112/attachments/sketch.png`;
    const refs = await detectDanglingTaskDocReferences(prompt, {
      rootDir: "/tmp/project",
      taskId: "FN-5112",
      existsImpl: async () => false,
    });
    expect(refs).toEqual([]);
  });

  /*
  FNXC:SpecValidationOwnership 2026-12-03-07:31 (RUFU-1320) — the exact live shape, in the direction that
  must now fire: a hard preflight gate on another card's PROMPT.md, where that card has no row and no
  directory. Before the ownership clause this citation was whitelisted by name and never checked.
  */
  it("flags a foreign card's PROMPT.md cited as a preflight gate when that card folder is absent", async () => {
    const prompt = "## Context to Read First\n- Read `.fusion/tasks/RUFU-1153/PROMPT.md`\n\n## Steps\n### Step 0: Read the other card's answers or stop honestly blocked\n- Read .fusion/tasks/RUFU-1153/PROMPT.md\n";
    const refs = await detectDanglingTaskDocReferences(prompt, {
      rootDir: "/tmp/project",
      taskId: "RUFU-1154",
      existsImpl: async () => false,
    });
    expect(refs).toEqual([
      {
        path: ".fusion/tasks/RUFU-1153/PROMPT.md",
        sections: ["Context to Read First", "Step 0", "Steps"],
      },
    ]);
  });

  /*
  FNXC:SpecValidationOwnership 2026-12-03-07:31 (RUFU-1320) — the other direction, and the reason this is
  a narrowing rather than a defanging: citing a sibling card that really is on disk stays legal.
  */
  it("still accepts a foreign card's PROMPT.md when that card folder exists", async () => {
    const prompt = `## Context to Read First\n- .fusion/tasks/RUFU-482/PROMPT.md`;
    const refs = await detectDanglingTaskDocReferences(prompt, {
      rootDir: "/tmp/project",
      taskId: "RUFU-1154",
      existsImpl: async (absPath: string) => absPath === "/tmp/project/.fusion/tasks/RUFU-482/PROMPT.md",
    });
    expect(refs).toEqual([]);
  });

  /*
  FNXC:SpecValidationOwnership 2026-12-04-00:52 (RUFU-1320) — coverage for all THREE exempted name shapes,
  not the two the live defect happened to cite. `attachments/*` was the shape the name-only whitelist
  excused most loosely (it matched on a substring, so any path containing `/attachments/` in any folder
  skipped the existence proof), so it is pinned here in both directions alongside the two file names.
  */
  const foreignSiblingCite = "## Context to Read First\n- .fusion/tasks/RUFU-4040/PROMPT.md\n- .fusion/tasks/RUFU-4040/task.json\n- .fusion/tasks/RUFU-4040/attachments/sketch.png";
  const foreignSiblingPaths = [
    ".fusion/tasks/RUFU-4040/PROMPT.md",
    ".fusion/tasks/RUFU-4040/attachments/sketch.png",
    ".fusion/tasks/RUFU-4040/task.json",
  ];

  it("flags every foreign sibling name shape when that card folder is absent", async () => {
    const refs = await detectDanglingTaskDocReferences(foreignSiblingCite, {
      rootDir: "/tmp/project",
      taskId: "RUFU-4041",
      existsImpl: async () => false,
    });
    // Sorted on both sides: this case is about WHICH citations survive the exemption, not emission order.
    expect(refs.map((r) => r.path).sort()).toEqual([...foreignSiblingPaths].sort());
    expect(refs.map((r) => r.sections)).toEqual([
      ["Context to Read First"],
      ["Context to Read First"],
      ["Context to Read First"],
    ]);
  });

  it("still accepts every foreign sibling name shape when those paths exist", async () => {
    const refs = await detectDanglingTaskDocReferences(foreignSiblingCite, {
      rootDir: "/tmp/project",
      taskId: "RUFU-4041",
      existsImpl: async (absPath: string) => foreignSiblingPaths.some((p) => absPath === `/tmp/project/${p}`),
    });
    expect(refs).toEqual([]);
  });

  /*
  FNXC:SpecValidationOwnership 2026-12-04-00:52 (RUFU-1320) — Symptom Verification, both directions in one
  pair so the two assertions cannot drift apart. The prompt is the reported shape verbatim: a Step 0 hard
  gate that reads another card's PROMPT.md. Foreign + absent is what got RUFU-1154 approved and then
  stranded on its own first step; the own-folder twin under the SAME all-absent probe is the false-refusal
  guard — a card citing its own sibling artifacts must never be newly refused.
  */
  it("refuses a Step 0 gate on an absent foreign card's PROMPT.md and excuses the same gate on the card's own", async () => {
    const stepZeroGate = (id: string) =>
      `## Context to Read First\n- Read \`.fusion/tasks/${id}/PROMPT.md\` first\n\n## Steps\n### Step 0: Read the other card's answers or stop honestly blocked\n- Read .fusion/tasks/${id}/PROMPT.md\n`;
    const absent = async () => false;

    const foreign = await detectDanglingTaskDocReferences(stepZeroGate("RUFU-4040"), {
      rootDir: "/tmp/project",
      taskId: "RUFU-4041",
      existsImpl: absent,
    });
    expect(foreign).toEqual([
      { path: ".fusion/tasks/RUFU-4040/PROMPT.md", sections: ["Context to Read First", "Step 0", "Steps"] },
    ]);

    const own = await detectDanglingTaskDocReferences(stepZeroGate("RUFU-4041"), {
      rootDir: "/tmp/project",
      taskId: "RUFU-4041",
      existsImpl: absent,
    });
    expect(own).toEqual([]);
  });

  it("does not flag (new) artifacts", async () => {
    const prompt = "## Steps\n### Step 1: Create inventory\n- Read .fusion/tasks/FN-5112/failure-inventory.md\n\n**Artifacts:**\n- `.fusion/tasks/FN-5112/failure-inventory.md` (new)";
    const refs = await detectDanglingTaskDocReferences(prompt, {
      rootDir: "/tmp/project",
      taskId: "FN-5112",
      existsImpl: async () => false,
    });
    expect(refs).toEqual([]);
  });

  it("does not flag paths listed in file scope", async () => {
    const prompt = "## File Scope\n- `.fusion/tasks/FN-5112/failure-inventory.md`\n\n## Steps\n### Step 1: Read\n- .fusion/tasks/FN-5112/failure-inventory.md";
    const refs = await detectDanglingTaskDocReferences(prompt, {
      rootDir: "/tmp/project",
      taskId: "FN-5112",
      existsImpl: async () => false,
    });
    expect(refs).toEqual([]);
  });

  it("returns empty when all candidates exist", async () => {
    const prompt = `## Steps\n### Step 1: Read\n- .fusion/tasks/FN-9999/notes.md`;
    const refs = await detectDanglingTaskDocReferences(prompt, {
      rootDir: "/tmp/project",
      taskId: "FN-5112",
      existsImpl: async () => true,
    });
    expect(refs).toEqual([]);
  });

  it("parses wrapped and punctuated path tokens", async () => {
    const prompt = "## Steps\n### Step 1: Parse\n- (`.fusion/tasks/FN-9999/notes%20encoded.md`),\n- '.fusion/tasks/FN-9999/path(with)-parens.md'.";

    const refs = await detectDanglingTaskDocReferences(prompt, {
      rootDir: "/tmp/project",
      taskId: "FN-5112",
      existsImpl: async () => false,
    });

    expect(refs.map((r) => r.path)).toEqual([
      ".fusion/tasks/FN-9999/notes%20encoded.md",
      ".fusion/tasks/FN-9999/path(with)-parens.md",
    ]);
  });

  it("formats revise diagnostics", async () => {
    const formatted = formatDanglingDiagnostic([
      { path: ".fusion/tasks/FN-5110/failure-inventory.md", sections: ["Step 0", "Step 4", "Step 5"] },
    ]);
    expect(formatted).toContain("REVISE — Dangling task-document references");
    expect(formatted).toContain("Step 0, Step 4, Step 5");
  });
});

/*
FNXC:SpecValidationPathTail 2026-11-08-03:06 (RUFU-485) — Symptom Verification repro (a):
RUFU-482's planner wrote a scanned-section note pointing at its own task folder with a U+2026 ellipsis
as the "file part". The checker read that ellipsis as a file name, refused the spec, and the planner
regenerated the identical sentence: 3 attempts, 3 identical refusals, then an ownerless park. These cases
pin the whole tolerance matrix, in BOTH directions: the ellipsis note must stop firing, and a genuinely
dangling cross-task file path must keep firing, or the checker has been defanged instead of fixed.

The fake filesystem models what actually exists on disk: every task DIRECTORY exists, plus the files
listed in `existingFiles`. `abs.endsWith("/")` is how a directory citation arrives.
*/
describe("detectDanglingTaskDocReferences — path tail normalization (RUFU-485)", () => {
  const ELLIPSIS = "\u2026";
  const existingFiles = new Set<string>([
    ".fusion/tasks/RUFU-482/PROMPT.md",
    ".fusion/tasks/RUFU-482/task.json",
    ".fusion/tasks/RUFU-482/attachments/note.png",
    ".fusion/tasks/RUFU-482/inventory.md",
    ".fusion/tasks/RUFU-485/PROMPT.md",
  ]);

  const exists = async (absPath: string): Promise<boolean> => {
    const rel = absPath.replace("/tmp/project/", "");
    if (rel.endsWith("/")) {
      /*
      FNXC:SpecValidationOwnership 2026-12-03-07:31 (RUFU-1320):
      A directory citation used to be answered only for the two task folders themselves, which is not how
      `access()` behaves: a directory exists whenever anything lives under it. The RUFU-482 `attachments/`
      ellipsis note exposed that gap once the foreign-name whitelist stopped excusing it, so the fake
      filesystem now derives a directory from its members, as the real one does.
      */
      const dir = rel.slice(0, -1);
      if (dir === ".fusion/tasks/RUFU-482" || dir === ".fusion/tasks/RUFU-485") return true;
      return Array.from(existingFiles).some((f) => f.startsWith(`${rel}`) || f.startsWith(`${dir}/`));
    }
    return existingFiles.has(rel);
  };

  const detect = (prompt: string, taskId = "RUFU-485") =>
    detectDanglingTaskDocReferences(prompt, { rootDir: "/tmp/project", taskId, existsImpl: exists });

  const scannedNote = (token: string) =>
    `## Context to Read First\n- Read the sibling card's folder: \`${token}\`\n\n## Steps\n### Step 0: Preflight\n- Nothing else cited.\n`;

  it("does not flag RUFU-482's ellipsis directory note (the exact failing line)", async () => {
    expect(await detect(scannedNote(`.fusion/tasks/RUFU-482/${ELLIPSIS}`))).toEqual([]);
  });

  it("treats a U+2026 tail exactly like the tolerated ASCII ellipsis", async () => {
    expect(await detect(scannedNote(`.fusion/tasks/RUFU-482/...`))).toEqual([]);
    expect(await detect(scannedNote(`.fusion/tasks/RUFU-482/${ELLIPSIS}`))).toEqual([]);
    expect(await detect(scannedNote(`.fusion/tasks/RUFU-482/${ELLIPSIS}${ELLIPSIS}${ELLIPSIS}`))).toEqual([]);
  });

  it("tolerates the ellipsis tail for the card's own task directory too", async () => {
    expect(await detect(scannedNote(`.fusion/tasks/RUFU-485/${ELLIPSIS}`))).toEqual([]);
  });

  it("tolerates an ellipsis tail on a real sibling artifact name", async () => {
    expect(await detect(scannedNote(`.fusion/tasks/RUFU-482/PROMPT.md${ELLIPSIS}`))).toEqual([]);
    expect(await detect(scannedNote(`.fusion/tasks/RUFU-482/task.json${ELLIPSIS}`))).toEqual([]);
    expect(await detect(scannedNote(`.fusion/tasks/RUFU-482/attachments/${ELLIPSIS}`))).toEqual([]);
  });

  it("still flags a genuinely dangling cross-task non-sibling file (regression direction)", async () => {
    const refs = await detect(scannedNote(`.fusion/tasks/RUFU-482/delivered-evidence.md${ELLIPSIS}`));
    expect(refs.map((r) => r.path)).toEqual([".fusion/tasks/RUFU-482/delivered-evidence.md"]);
  });

  it("still flags an ellipsis that sits INSIDE a path segment (it still claims a file name)", async () => {
    const refs = await detect(scannedNote(`.fusion/tasks/RUFU-482/notes${ELLIPSIS}inventory.md`));
    expect(refs.map((r) => r.path)).toEqual([`.fusion/tasks/RUFU-482/notes${ELLIPSIS}inventory.md`]);
  });

  it("still flags a dangling cross-task directory note whose directory does not exist", async () => {
    const refs = await detect(scannedNote(`.fusion/tasks/RUFU-9999/${ELLIPSIS}`));
    expect(refs.map((r) => r.path)).toEqual([".fusion/tasks/RUFU-9999/"]);
  });

  it("never captures the non-capturable placeholder form (angle-bracket id)", async () => {
    expect(await detect(scannedNote(`.fusion/tasks/<TARGET_ID>/${ELLIPSIS}`))).toEqual([]);
    expect(await detect(scannedNote(".fusion/tasks/<TARGET_ID>/anything.md"))).toEqual([]);
  });

  it("ignores an ellipsis token outside the two scanned sections", async () => {
    const prompt = `## What This Delivers\n- A note about \`.fusion/tasks/RUFU-9999/${ELLIPSIS}\` and a real dangling \`.fusion/tasks/RUFU-9999/gone.md\`.\n\n## Steps\n### Step 0: Preflight\n- Nothing cited here.\n`;
    expect(await detect(prompt)).toEqual([]);
  });

  it("reports scanned-section attribution unchanged for a mixed citation set", async () => {
    const prompt = `## Context to Read First\n- \`.fusion/tasks/RUFU-482/${ELLIPSIS}\`\n- \`.fusion/tasks/RUFU-482/missing.md\`\n\n## Steps\n### Step 0: Preflight\n- \`.fusion/tasks/RUFU-482/missing.md\`\n`;
    const refs = await detect(prompt);
    expect(refs).toEqual([
      { path: ".fusion/tasks/RUFU-482/missing.md", sections: ["Context to Read First", "Step 0", "Steps"] },
    ]);
  });

  it("keeps the (new) artifact exception working for an ellipsis-free own-task artifact", async () => {
    const prompt = "## Steps\n### Step 1: Write\n- Read .fusion/tasks/RUFU-485/notes.md\n\n**Artifacts:**\n- `.fusion/tasks/RUFU-485/notes.md` (new)";
    expect(await detect(prompt)).toEqual([]);
  });

  it("keeps the (new) exception strict: an Artifacts line without (new) is not an exception", async () => {
    const prompt = "## Steps\n### Step 1: Write\n- Read .fusion/tasks/RUFU-9999/notes.md\n\n**Artifacts:**\n- never `git add -f .fusion/tasks/RUFU-9999/notes.md`";
    const refs = await detect(prompt);
    expect(refs.map((r) => r.path)).toContain(".fusion/tasks/RUFU-9999/notes.md");
  });
});

/*
FNXC:ArtifactMarkerGrammar 2026-12-13-07:06 (RUFU-1057):
The state list for the shared marker grammar, in BOTH refusal directions. The over-refuse half is the
live RUFU-696 park: a card that declared its own artifact exactly the way the board's prompt template
teaches - or with any qualifier inside the marker - was refused, refused identically a second time, and
terminalized. The under-refuse half is the old whole-line test: any second task-document path sharing a
marker-bearing line was exempted too. Every case below is driven by an in-test fixture; none depends on
a gitignored task artifact existing.
*/
describe("detectDanglingTaskDocReferences — artifact marker grammar (RUFU-1057)", () => {
  const detectFor = (taskId: string) => (prompt: string) =>
    detectDanglingTaskDocReferences(prompt, { rootDir: "/tmp/project", taskId, existsImpl: async () => false });

  const citeInStep = (taskId: string, file: string) =>
    `## Steps\n### Step 1: Use it\n- Read .fusion/tasks/${taskId}/${file}\n`;
  const artifactsLine = (line: string) =>
    `\n**Artifacts:**\n${line}`;

  it("exempts the witness's qualified marker: (new, gitignored task artifact, never staged) — the exact parked rejection shape", async () => {
    const prompt = citeInStep("RUFU-696", "transfer-packet.md") + artifactsLine(
      "- `.fusion/tasks/RUFU-696/transfer-packet.md` (new, gitignored task artifact, never staged)",
    );
    expect(await detectFor("RUFU-696")(prompt)).toEqual([]);
  });

  it("exempts the planner template's own forms: (new | modified) and (new|modified)", async () => {
    const spaced = citeInStep("RUFU-1057", "a.md") + artifactsLine("- `.fusion/tasks/RUFU-1057/a.md` (new | modified)");
    const tight = citeInStep("RUFU-1057", "a.md") + artifactsLine("- `.fusion/tasks/RUFU-1057/a.md` (new|modified)");
    expect(await detectFor("RUFU-1057")(spaced)).toEqual([]);
    expect(await detectFor("RUFU-1057")(tight)).toEqual([]);
  });

  it("exempts the gap-less spellings the frozen capture class produces: marker attached to the closing backtick, and a single-quoted path with a qualified marker", async () => {
    const attached = citeInStep("RUFU-1057", "a.md") + artifactsLine("- `.fusion/tasks/RUFU-1057/a.md`(new)");
    const quoted = citeInStep("RUFU-1057", "a.md") + artifactsLine("- '.fusion/tasks/RUFU-1057/a.md' (new, gitignored)");
    expect(await detectFor("RUFU-1057")(attached)).toEqual([]);
    expect(await detectFor("RUFU-1057")(quoted)).toEqual([]);
  });

  it("exempts a bare path with a space before the parenthetical", async () => {
    const prompt = citeInStep("RUFU-1057", "a.md") + artifactsLine("- .fusion/tasks/RUFU-1057/a.md (new)");
    expect(await detectFor("RUFU-1057")(prompt)).toEqual([]);
  });

  it("qualifies on a whole case-folded field: (NEW) and (New) exempt", async () => {
    const upper = citeInStep("RUFU-1057", "a.md") + artifactsLine("- `.fusion/tasks/RUFU-1057/a.md` (NEW)");
    const mixed = citeInStep("RUFU-1057", "a.md") + artifactsLine("- `.fusion/tasks/RUFU-1057/a.md` (New)");
    expect(await detectFor("RUFU-1057")(upper)).toEqual([]);
    expect(await detectFor("RUFU-1057")(mixed)).toEqual([]);
  });

  /*
  FNXC:ArtifactMarkerGrammar 2026-12-13-07:06 (RUFU-1057):
  The under-refuse half, and the case the old whole-line `includes` test could never pass: a marker
  anchors to ITS path only. The unmarked sibling on the same line stays flagged even though the line
  carries `(new)`.
  */
  it("does not exempt a second own-task path that shares a marker-bearing line", async () => {
    const prompt =
      "## Steps\n### Step 1: Use them\n- Read .fusion/tasks/RUFU-696/a.md\n- Read .fusion/tasks/RUFU-696/b.md\n" +
      artifactsLine("- `.fusion/tasks/RUFU-696/a.md` (new) and `.fusion/tasks/RUFU-696/b.md`");
    const refs = await detectFor("RUFU-696")(prompt);
    expect(refs.map((r) => r.path)).toEqual([".fusion/tasks/RUFU-696/b.md"]);
  });

  it("refuses the non-qualifying marker set: (modified), (not new), (newish), (see new docs), (NEW FILE)", async () => {
    for (const marker of ["(modified)", "(not new)", "(newish)", "(see new docs)", "(NEW FILE)"]) {
      const prompt = citeInStep("RUFU-1057", "a.md") + artifactsLine(`- \`.fusion/tasks/RUFU-1057/a.md\` ${marker}`);
      const refs = await detectFor("RUFU-1057")(prompt);
      expect(refs.map((r) => r.path), marker).toContain(".fusion/tasks/RUFU-1057/a.md");
    }
  });

  it("exempts the inline trigger-line form with a marker and refuses it without one", async () => {
    const withMarker = citeInStep("RUFU-1057", "a.md") + "\n**Artifacts:** `.fusion/tasks/RUFU-1057/a.md` (new|modified)\n";
    const withoutMarker = citeInStep("RUFU-1057", "a.md") + "\n**Artifacts:** `.fusion/tasks/RUFU-1057/a.md`\n";
    expect(await detectFor("RUFU-1057")(withMarker)).toEqual([]);
    expect((await detectFor("RUFU-1057")(withoutMarker)).map((r) => r.path)).toContain(".fusion/tasks/RUFU-1057/a.md");
  });

  it("keeps the block scope: an Artifacts block before the first Step heading is still not harvested", async () => {
    const prompt =
      "## Steps\n\n**Artifacts:**\n- `.fusion/tasks/RUFU-1057/a.md` (new)\n\n### Step 1: Use it\n- Read .fusion/tasks/RUFU-1057/a.md\n";
    const refs = await detectFor("RUFU-1057")(prompt);
    expect(refs.map((r) => r.path)).toContain(".fusion/tasks/RUFU-1057/a.md");
  });

  it("tolerates a marker-bearing line with no task path at all", async () => {
    const prompt = citeInStep("RUFU-1057", "a.md") + artifactsLine("- task document `transfer` on RUFU-696 (new)");
    const refs = await detectFor("RUFU-1057")(prompt);
    expect(refs.map((r) => r.path)).toContain(".fusion/tasks/RUFU-1057/a.md");
  });

  it("keeps the exemption own-task only: a marker on a foreign card's path is still refused", async () => {
    const prompt = citeInStep("RUFU-1057", "a.md") + artifactsLine("- `.fusion/tasks/RUFU-721/a.md` (new)");
    const refs = await detectFor("RUFU-1057")(prompt);
    expect(refs.map((r) => r.path)).toContain(".fusion/tasks/RUFU-721/a.md");
  });

  /*
  FNXC:ArtifactMarkerGrammar 2026-12-13-07:06 (RUFU-1057):
  Pinned as UNCHANGED, not as exempt: the frozen TASK_PATH_REGEX capture class does not exclude `(`, so
  a BARE path with the parenthetical attached gap-lessly swallows the marker into the token itself and
  no predicate can ever see it. The pre-fix whole-line test refused this spelling too; the verdict is
  identical before and after this card. Reaching it would mean widening the capture class, which changes
  what every citation token is.
  */
  it("pins the bare gap-less marker spelling as still refused, with its captured token unchanged", async () => {
    const prompt = citeInStep("RUFU-1057", "a.md") + artifactsLine("- .fusion/tasks/RUFU-1057/a.md(new, gitignored)");
    const refs = await detectFor("RUFU-1057")(prompt);
    expect(refs.map((r) => r.path)).toContain(".fusion/tasks/RUFU-1057/a.md(new");
  });

  it("renders the shared grammar sentence in the diagnostic hint", () => {
    const formatted = formatDanglingDiagnostic([
      { path: ".fusion/tasks/RUFU-696/transfer-packet.md", sections: ["Step 1", "Step 2"] },
    ]);
    expect(formatted).toContain("REVISE — Dangling task-document references");
    expect(formatted).toContain("(cited in: Step 1, Step 2)");
    // The hint teaches the SAME definition the checker applies: one source, not a restatement.
    expect(formatted).toContain(ARTIFACT_MARKER_GRAMMAR);
  });
});
