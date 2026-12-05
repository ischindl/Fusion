/*
FNXC:ProjectRoutingVisibility 2026-09-22-16:37:
Acceptance matrix for the pure routing report behind `fn task create|duplicate|refine`. The measured
incident: cwd `/home/dev/git/Fusion` (registered `runfusion`), central default `gedapp`, and `fn task create`
printed only `Project: gedapp` plus a relative `.fusion/tasks/RUFU-242/` path, so a card filed into another
project looked local.

FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572):
The mismatch warning and the `[y/N]` confirmation are DELETED together with the routing source that could
produce them. `resolveProject` now targets `--project` (the reserved `@default` included) or the current
directory, so a card that lands outside the cwd requires the operator to have named that project themselves
and nothing here may second-guess it. What stays under test is the part that must not drift across the three
card-minting commands: the single shared target line per provenance value, the unregistered-cwd sentence, and
the absolute card path.
*/
import { describe, it, expect } from "vitest";
import {
  cardDirectoryPath,
  evaluateProjectRouting,
  unregisteredCwdProjectWarning,
} from "../project-routing.js";

const GEDAPP_PATH = "/home/dev/work/gedapp";

describe("evaluateProjectRouting", () => {
  it("names the target and its provenance when --project chose it", () => {
    const decision = evaluateProjectRouting({
      projectName: "gedapp",
      projectPath: GEDAPP_PATH,
      resolvedFrom: "flag",
    });

    expect(decision.targetLine).toContain("Project: gedapp");
    expect(decision.targetLine).toContain(GEDAPP_PATH);
    expect(decision.targetLine).toContain("resolved via the --project flag");
  });

  it("reports an @default target as the flag the operator actually typed", () => {
    /*
    FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572): `--project @default` dereferences the stored
    default, and `resolveProject` records it as `flag`. There is no `default` provenance to label any more, so
    the operator reads the truth: they asked for this project on the command line.
    */
    const decision = evaluateProjectRouting({
      projectName: "gedapp",
      projectPath: GEDAPP_PATH,
      resolvedFrom: "flag",
    });

    expect(decision.targetLine).not.toContain("default project");
    expect(decision.targetLine).toContain("--project flag");
  });

  it("names the target without second-guessing a cwd resolution", () => {
    const decision = evaluateProjectRouting({
      projectName: "runfusion",
      projectPath: "/home/dev/git/Fusion",
      resolvedFrom: "cwd",
    });

    expect(decision.targetLine).toContain("resolved via current-directory detection");
  });

  it("keeps the unregistered-cwd fallback to its own louder message", () => {
    const decision = evaluateProjectRouting({
      projectName: "new-thing",
      projectPath: "/home/dev/git/new-thing",
      resolvedFrom: "cwd-fallback",
    });

    expect(decision.targetLine).toContain("an unregistered local project in the current directory");
  });

  it("leaves a hand-built context (no provenance) as a bare target line", () => {
    const decision = evaluateProjectRouting({ projectName: "gedapp", projectPath: GEDAPP_PATH });

    expect(decision.targetLine).toBe("  Project: gedapp");
  });

  it("returns nothing but the target line, because there is no warning or prompt left to decide", () => {
    const decision = evaluateProjectRouting({
      projectName: "gedapp",
      projectPath: GEDAPP_PATH,
      resolvedFrom: "flag",
    });

    expect(Object.keys(decision)).toEqual(["targetLine"]);
  });
});

describe("routing message wording", () => {
  it("states that the unregistered-cwd fallback is not a registered project", () => {
    const warning = unregisteredCwdProjectWarning("/home/dev/git/new-thing", "/home/dev/git/new-thing");

    expect(warning).toContain("/home/dev/git/new-thing");
    expect(warning).toContain(".fusion/");
    expect(warning).toContain("UNREGISTERED");
    expect(warning).toContain("fn project add");
  });
});
/*
FNXC:ProjectRoutingVisibility 2026-09-22-23:26 (RUFU-269): the printed card path was cwd-relative
(`Path: .fusion/tasks/RUFU-242/`), so a card filed into `gedapp` while the shell stood in `Fusion` printed a
path that did not exist where the operator was looking. `cardDirectoryPath` composes the path under the
TARGET project, which is the only statement that can be true.
*/
describe("cardDirectoryPath", () => {
  it("names the card directory under the target project, not the invocation cwd", () => {
    expect(cardDirectoryPath(GEDAPP_PATH, "FN-042")).toBe(`${GEDAPP_PATH}/.fusion/tasks/FN-042/`);
  });

  it("is absolute for every project path it is given", () => {
    const printed = cardDirectoryPath("/srv/projects/alpha", "RUFU-269");

    expect(printed.startsWith("/")).toBe(true);
    expect(printed).toContain("/srv/projects/alpha/");
  });
});

/*
FNXC:ProjectRoutingVisibility 2026-09-22-23:26 (RUFU-269): `--yes` is a flag, not the description. Before
this change `fn task create --project other "text" --yes` filed a card whose title literally ended in
"--yes", because the flag was never consumed and the leftover became the positional description. These
cases guard the parse half of that fix and pin that `--yes` never quietly grows into a bypass of the
duplicate guards, even though RUFU-572 deleted the routing confirm it used to answer.
*/
describe("fn task create argument parsing", () => {
  /** Load the CLI parser without letting `bin.ts` run `main()` on import. */
  const loadParser = async () => {
    process.env.FUSION_CLI_SKIP_MAIN = "1";
    const mod = await import("../bin.js");
    return mod.parseTaskCreateArgs;
  };

  it("keeps --yes out of the card title", async () => {
    const parse = await loadParser();
    const args = parse(["ship the router fix", "--yes"]);

    expect(args.title).toBe("ship the router fix");
    expect(args.title).not.toContain("--yes");
    expect(args.yes).toBe(true);
  });

  it("records --yes wherever it sits in the argument order", async () => {
    const parse = await loadParser();

    expect(parse(["--yes", "text"]).yes).toBe(true);
    expect(parse(["--yes", "text"]).title).toBe("text");
    expect(parse(["text"]).yes).toBe(false);
  });

  it("leaves the duplicate guards on: --yes stays inert on card minting", async () => {
    const parse = await loadParser();

    expect(parse(["text", "--yes"]).noDedup).toBe(false);
  });

  it("keeps every pre-existing flag parsing as it was", async () => {
    const parse = await loadParser();
    const args = parse(["--no-dedup", "--depends", "FN-1,FN-2", "--attach", "a.png", "--node", "Platform", "desc"]);

    expect(args).toMatchObject({
      title: "desc",
      nodeName: "Platform",
      noDedup: true,
      // Pre-existing contract: each `--depends` value is kept verbatim; comma-splitting happens downstream.
      depends: ["FN-1,FN-2"],
      yes: false,
    });
    expect(args.attachFiles).toEqual(["a.png"]);
  });

  /*
  FNXC:TaskTitleHygiene 2026-09-26-02:28 (RUFU-295): `--title` is the explicit card label, and `TaskCreateArgs`
  keeps its pre-existing (misnamed) `title` key for the joined positional DESCRIPTION. These cases pin the
  separation: the two must never be confused, because the overload is what previously let a short title become
  the whole card description (and, per RUFU-269, let an unparsed flag become a stored title and poison the
  duplicate fingerprint).
  */
  it("keeps --title as the explicit label and the positional as the description", async () => {
    const parse = await loadParser();
    const args = parse(["Fix the lockfile so plugin workspaces install", "--title", "Fix lockfile drift"]);

    expect(args.explicitTitle).toBe("Fix lockfile drift");
    // The description keeps its full text: a title never replaces it.
    expect(args.title).toBe("Fix the lockfile so plugin workspaces install");
    expect(args.title).not.toContain("--title");
  });

  it("records --title wherever it sits in the argument order", async () => {
    const parse = await loadParser();

    expect(parse(["--title", "Rename on start", "desc text"]).explicitTitle).toBe("Rename on start");
    expect(parse(["--title", "Rename on start", "desc text"]).title).toBe("desc text");
  });

  /*
  FNXC:TaskCreateArgStrictness 2026-11-25-15:25 (RUFU-864):
  This case used to read "a blank --title is no title at all so the derivation still runs". Ruling A
  reverses it: reaching for the naming flag and sending nothing is a caller error, refused at the
  edge. An ABSENT --title still means "derive it", which is the next case below.
  */
  it("refuses a --title whose value is blank", async () => {
    const parse = await loadParser();

    expect(() => parse(["desc text", "--title", "   "])).toThrow(/--title.*was given no text/);
    expect(() => parse(["desc text", "--title", ""])).toThrow(/--title.*was given no text/);
    // The blank value must never reach the description either - that is the silent substitution class.
    expect(() => parse(["--title", "   ", "desc text"])).toThrow(/--title.*was given no text/);
  });

  it("leaves no explicit title when --title is not passed", async () => {
    const parse = await loadParser();

    expect(parse(["desc text"]).explicitTitle).toBeUndefined();
  });

  /*
  FNXC:TaskCreateArgStrictness 2026-11-25-15:25 (RUFU-864):
  The second sighting recorded in RUFU-864: `fn task create --title X --body-file f` stored the
  literal `--body-file /tmp/newcard.md` as the card BODY, because an unrecognised token fell through
  into the positional description. The card that proves it (RUFU-863) had to be replaced. These cases
  are the symptom assertion: an unknown flag, a flag with no value, and a switch given a value all
  refuse, and nothing of the kind is ever stored as text.

  FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
  `--body-file` was this test's example of an unknown flag. It is no longer unknown - RUFU-780 makes it
  the way an operator supplies a multi-line description verbatim - so the unknown-flag assertion moved
  to `--description`, which is a real flag on `fn pr create` and still refuses here. What did NOT move:
  a flag the command does not know refuses and its value never reappears as card text. The paired case
  below pins the new truth, that a known body flag is CONSUMED and recorded as a source rather than
  becoming the body.
  */
  it("refuses an unknown flag instead of storing it as the description", async () => {
    const parse = await loadParser();

    expect(() => parse(["--title", "Real title", "--description", "Some other command's body flag"])).toThrow(/--description/);
    try {
      parse(["--description", "Some other command's body flag"]);
      throw new Error("expected a refusal");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).toContain('--description');
      // The remedy is printed beside the refusal, so the caller does not have to guess the real flags.
      expect(message).toContain("--title <value>");
      expect(message).not.toContain("--description Some other command's body flag");
    }
  });

  it("consumes --body-file as a body source rather than treating its path as the card body", async () => {
    const parse = await loadParser();

    const args = parse(["--body-file", "notes/newcard.md", "--title", "Real title"]);
    expect(args.title).toBe("");
    expect(args.bodySource).toEqual({ kind: "file", value: "notes/newcard.md" });
    expect(parse(["--body-stdin"]).bodySource).toEqual({ kind: "stdin" });
  });

  it("refuses a known value flag that arrives with no value", async () => {
    const parse = await loadParser();

    expect(() => parse(["desc text", "--title"])).toThrow(/"--title" requires a value/);
    expect(() => parse(["desc text", "--depends"])).toThrow(/"--depends" requires a value/);
    expect(() => parse(["--node"])).toThrow(/"--node" requires a value/);
  });

  it("accepts the --flag=value form for a value flag", async () => {
    const parse = await loadParser();
    const args = parse(["body text", "--title=Inline label", "--node=Platform", "--depends=FN-1"]);

    expect(args.explicitTitle).toBe("Inline label");
    expect(args.nodeName).toBe("Platform");
    expect(args.depends).toEqual(["FN-1"]);
    expect(args.title).toBe("body text");
  });

  it("refuses a switch that is given a value", async () => {
    const parse = await loadParser();

    expect(() => parse(["text", "--yes=1"])).toThrow(/"--yes" is a switch and takes no value/);
    expect(() => parse(["text", "--no-dedup=true"])).toThrow(/"--no-dedup" is a switch/);
  });

  it("ends flag parsing at a bare -- so dash-led body text stays reachable", async () => {
    const parse = await loadParser();
    const args = parse(["--title", "Real label", "--", "--body-file is mentioned in this spec"]);

    expect(args.explicitTitle).toBe("Real label");
    expect(args.title).toBe("--body-file is mentioned in this spec");
  });

  it("keeps a single-dash word as body text, because only a long token can be a flag", async () => {
    const parse = await loadParser();

    expect(parse(["fix -dash handling in the parser"]).title).toBe("fix -dash handling in the parser");
  });
});

/*
FNXC:TaskPlanArgStrictness 2026-11-25-18:16 (RUFU-864 Code Review P1):
`fn task plan` mints a card, so it gets the same argv strictness as `fn task create` from the SAME
flag table. Before this the loop ended in `else { descParts.push(arg) }`, which seeded a planning
session with `--body-file /tmp/x` as prompt text and planned with no base branch when
`--base-branch` lost its value - the RUFU-863 defect class on the second minting surface. These are
the create cases mirrored onto plan, plus the one difference the two tables legitimately have:
`--json` is a global output flag that must be consumed, not refused and not read as text.
*/
describe("fn task plan argument parsing", () => {
  /** Load the plan parser without letting `bin.ts` run `main()` on import. */
  const loadPlanParser = async () => {
    process.env.FUSION_CLI_SKIP_MAIN = "1";
    const mod = await import("../bin.js");
    return mod.parseTaskPlanArgs;
  };

  it("refuses an unknown flag instead of seeding the planning session with it", async () => {
    const parse = await loadPlanParser();

    try {
      parse(["--description", "/tmp/f", "build the thing"]);
      throw new Error("expected a refusal");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // RUFU-780 made --body-file a real flag here too, so this stays honest on a flag still unknown to plan.
      expect(message).toContain("--description");
      // The refusal names the command whose argv is wrong and prints the flags that exist.
      expect(message).toContain("task plan");
      expect(message).toContain("--base-branch <value>");
      // The defect being removed: the value that followed the flag must not reappear as prompt text.
      expect(message).not.toContain("/tmp/f");
    }
  });

  it("consumes --body-file on plan as a body source rather than as planning text", async () => {
    const parse = await loadPlanParser();

    const args = parse(["--body-file", "notes/plan.md", "--base-branch", "release/1.2"]);
    expect(args.text).toBe("");
    expect(args.baseBranch).toBe("release/1.2");
    expect(args.bodySource).toEqual({ kind: "file", value: "notes/plan.md" });
    expect(parse(["--body-stdin"]).bodySource).toEqual({ kind: "stdin" });
  });

  it("keeps flag-free planning text exactly as it was", async () => {
    const parse = await loadPlanParser();

    expect(parse(["Popis", "bez", "flagu"])).toEqual({ text: "Popis bez flagu", yes: false });
  });

  it("ends flag parsing at a bare -- so dash-led text stays reachable", async () => {
    const parse = await loadPlanParser();

    expect(parse(["--", "--x", "not a flag"]).text).toBe("--x not a flag");
  });

  it("refuses a value flag that arrives with no value", async () => {
    const parse = await loadPlanParser();

    // The forgotten value used to be swallowed and the prompt carried the flag instead.
    expect(() => parse(["--base-branch"])).toThrow(/"--base-branch" requires a value/);
    expect(() => parse(["build it", "--resume"])).toThrow(/"--resume" requires a value/);
  });

  it("reads --base-branch and --resume in both spellings", async () => {
    const parse = await loadPlanParser();

    expect(parse(["build it", "--base-branch", "release/1.2", "--resume", "sess-9"])).toEqual({
      text: "build it",
      yes: false,
      baseBranch: "release/1.2",
      resumeSessionId: "sess-9",
    });
    expect(parse(["--base-branch=release/1.2", "build it"]).baseBranch).toBe("release/1.2");
  });

  it("keeps --yes out of the planning text and consumes the global --json", async () => {
    const parse = await loadPlanParser();

    const args = parse(["--yes", "--json", "refine the spec"]);
    expect(args.yes).toBe(true);
    expect(args.text).toBe("refine the spec");
    expect(args.text).not.toContain("--json");
  });

  it("refuses a switch that is given a value", async () => {
    const parse = await loadPlanParser();

    expect(() => parse(["text", "--yes=1"])).toThrow(/"--yes" is a switch and takes no value/);
  });
});
