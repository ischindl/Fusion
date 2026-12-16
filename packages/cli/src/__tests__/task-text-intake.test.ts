/*
FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
The unit tier for the shared text-intake parser: pure argv in, verdict out. No subprocess, no timers, no DB,
no fs - the whole parser is a function, so every branch is asserted at the speed of a function call. The
subprocess proof of the same invariant lives in `bin.test.ts` (handler never called, non-zero exit) and
`cli-exit-code.test.ts` (the built CLI's real exit code); this file is what makes each refusal branch
individually addressable when one of them regresses.
*/
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NOTHING_WRITTEN,
  parseTaskTextIntake,
  resolveTaskTextBody,
  TASK_TEXT_COMMANDS,
  type TaskTextBodyIo,
  type TaskTextIntake,
  type TaskTextCommand,
} from "../commands/task-text-intake.js";

/** Every refusal this card ships must end with the sentence that makes it safe to trust a green prompt. */
function expectRefusal(result: unknown, flag: string): { error: string } {
  expect(result).toHaveProperty("error");
  const { error } = result as { error: string };
  expect(error).toContain(flag);
  expect(error.endsWith(NOTHING_WRITTEN)).toBe(true);
  return { error };
}

describe("parseTaskTextIntake refuses an unknown flag instead of publishing it", () => {
  it("refuses the flag the operator on RUFU-677 actually typed, on comment", () => {
    // `--body-file` IS real on comment, so the RUFU-677 argv is now an ACCEPTED shape whose content is read.
    // The regression for this card's symptom is that the option stops being the message; see Step 3 tests.
    const refused = parseTaskTextIntake("comment", ["RUFU-677", "--body", "/tmp/x.txt"]);
    expectRefusal(refused, "--body");
    expect(refused.error).toContain("task comment");
  });

  it("refuses a flag that is real on another task subcommand, and names where it is real", () => {
    const refused = parseTaskTextIntake("rename", ["FN-1", "--body-file", "/tmp/title.txt"]);
    expectRefusal(refused, "--body-file");
    // The hint is what turns a refusal into a remedy: the operator learns where the flag IS real.
    expect(refused.error).toContain("It is accepted by");
    expect(refused.error).toContain("fn task comment");
    expect(refused.error).toContain("fn task steer");
    expect(refused.error).toContain("fn task log");
  });

  it.each(["--json", "--lang", "--priority", "--description"])("refuses %s, a flag real elsewhere, on every guarded command", (flag) => {
    for (const sub of Object.keys(TASK_TEXT_COMMANDS) as ("comment" | "steer" | "log" | "rename" | "plan" | "refine" | "create")[]) {
      if (sub === "plan" && flag === "--json") continue; // pinned as a consumed no-op by RUFU-864
      const refused = parseTaskTextIntake(sub, ["FN-1", flag, "value"]);
      expectRefusal(refused, flag);
    }
  });


  /*
  FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
  Found by running the BUILT binary rather than the test double: `rename` offers no flags, so its refusal
  printed `Recognised flags: .` - a list with nothing in it, which tells the operator the command is broken
  rather than that it takes no flags. An empty list is therefore never rendered as a list.
  */
  it("never prints an empty recognised-flag list for a command that offers no flags", () => {
    const refused = parseTaskTextIntake("rename", ["FN-1", "--json"]);
    expectRefusal(refused, "--json");
    const error = (refused as { error: string }).error;
    expect(error).not.toContain("Recognised flags: .");
    expect(error).toContain("It accepts no flags at all");
  });
  /*
  FNXC:CommentAuthor 2026-12-16-01:38 (RUFU-920):
  This case used to pin the OLD contract - steer had no `--author` flag and the parser refused it as an
  unknown flag. Step 3 of RUFU-920 adds `valueFlags: ["--author"]` to the steer spec in TASK_TEXT_COMMANDS,
  so steer now parses the flag into `intake.author` (the resolver consumes the RAW value; the parser keeps
  its strictness - unknown flags, misplaced flags, the `Nothing was written.` tail, and the single-value
  rule are unchanged for steer). The flag's VALUE is excluded from the joined message by the same
  value-flag machinery comment uses.
  */
  it("parses --author on steer into its own slot instead of refusing the flag", () => {
    const parsed = parseTaskTextIntake("steer", ["FN-1", "focus here", "--author", "agent-bfca6568"]);

    expect(parsed).not.toHaveProperty("error");
    const intake = parsed as typeof parsed & { positionals: string[]; textPositionals: string[]; author?: string };
    expect(intake.positionals).toEqual(["FN-1", "focus here"]);
    expect(intake.textPositionals).toEqual(["focus here"]);
    expect(intake.author).toBe("agent-bfca6568");
  });

  it("keeps the single-value and no-value refusals on steer after --author joins its flag table", () => {
    // The parser's strictness is NOT widened beyond the steer flag entry: a value flag with nothing after
    // it, and the same flag twice, are still refusals on steer exactly as they are on comment.
    expectRefusal(parseTaskTextIntake("steer", ["FN-1", "hi", "--author"]), "--author");
    expectRefusal(parseTaskTextIntake("steer", ["FN-1", "hi", "--author", "a", "--author", "b"]), "--author");
  });

  it("refuses a switch given an inline value rather than guessing what the value meant", () => {
    const refused = parseTaskTextIntake("comment", ["FN-1", "--body-stdin=yes"]);
    expectRefusal(refused, "--body-stdin");
    expect(refused.error).toContain("is a switch");
  });

  /*
  FNXC:SpecChangeReentry 2026-12-16-13:15 (RUFU-816):
  `--replan` is a bare switch on comment and steer only. These tests pin the table as the single
  authority: it parses where the table allows it, is refused everywhere else, and never accepts an
  inline value (a switch with a value would mean the intent was sniffed from prose).
  */
  it("refuses --replan on commands whose table does not offer it", () => {
    for (const sub of ["log", "rename", "plan", "refine", "create"] as const) {
      const refused = parseTaskTextIntake(sub, ["FN-1", "--replan"]);
      expect(refused).toHaveProperty("error");
      expect((refused as { error: string }).error).toContain("--replan");
    }
  });

  it("refuses --replan given an inline value on comment and steer", () => {
    const onComment = parseTaskTextIntake("comment", ["FN-1", "--replan=yes"]);
    expectRefusal(onComment, "--replan");
    expect((onComment as { error: string }).error).toContain("is a switch");
    const onSteer = parseTaskTextIntake("steer", ["FN-1", "--replan=true"]);
    expectRefusal(onSteer, "--replan");
    expect((onSteer as { error: string }).error).toContain("is a switch");
  });

  it("refuses a value flag with nothing after it", () => {
    expectRefusal(parseTaskTextIntake("comment", ["FN-1", "hi", "--author"]), "--author");
  });

  it("refuses a value flag whose value is itself a flag", () => {
    expectRefusal(parseTaskTextIntake("refine", ["FN-1", "--feedback", "--body-stdin"]), "--feedback");
  });

  it("refuses the same single-value flag twice, where only one value could win", () => {
    expectRefusal(parseTaskTextIntake("comment", ["FN-1", "hi", "--author", "a", "--author", "b"]), "--author");
  });

  it("refuses two different body sources rather than picking one silently", () => {
    const refused = parseTaskTextIntake("comment", ["FN-1", "--body-file", "/tmp/x.txt", "--body-stdin"]);
    expect(refused).toHaveProperty("error");
    expect((refused as { error: string }).error).toContain("--body-file");
    expect((refused as { error: string }).error).toContain("--body-stdin");
    expect((refused as { error: string }).error.endsWith(NOTHING_WRITTEN)).toBe(true);
  });

  it("refuses the same body source repeated", () => {
    expectRefusal(
      parseTaskTextIntake("comment", ["FN-1", "--body-file", "/tmp/x.txt", "--body-file", "/tmp/x.txt"]),
      "--body-file",
    );
  });

  it("refuses a body source alongside a positional message, in either order", () => {
    expectRefusal(parseTaskTextIntake("comment", ["FN-1", "real words", "--body-file", "/tmp/x.txt"]), "--body-file");
    expectRefusal(parseTaskTextIntake("log", ["FN-1", "--body-stdin", "real words"]), "--body-stdin");
  });

  it("refuses `--body-file -` and names the one supported stdin spelling", () => {
    const refused = parseTaskTextIntake("comment", ["FN-1", "--body-file", "-"]);
    expectRefusal(refused, "--body-file");
    expect(refused.error).toContain("--body-stdin");
  });

  it("does not offer a body source on rename, whose title is one line by contract", () => {
    const refused = parseTaskTextIntake("rename", ["FN-1", "--body-stdin"]);
    expectRefusal(refused, "--body-stdin");
  });
});

describe("parseTaskTextIntake accepts the shapes that were already supported", () => {
  it("reads the id and the message as positionals, leaving --author in its own slot", () => {
    const parsed = parseTaskTextIntake("comment", ["RUFU-677", "the fix is wrong", "--author", "oper"]);

    expect(parsed).not.toHaveProperty("error");
    const intake = parsed as typeof parsed & { positionals: string[]; textPositionals: string[]; author?: string };
    expect(intake.positionals).toEqual(["RUFU-677", "the fix is wrong"]);
    expect(intake.textPositionals).toEqual(["the fix is wrong"]);
    expect(intake.author).toBe("oper");
    expect(intake).not.toHaveProperty("bodySource");
  });

  /*
  FNXC:SpecChangeReentry 2026-12-16-13:15 (RUFU-816):
  The accepted shape: `--replan` projects into `switches` (the dispatch cases read it from there) and
  never leaks into the joined message text — the intent is a machine-readable declaration, not prose.
  */
  it("collects --replan into switches on comment and steer without touching the message", () => {
    const onComment = parseTaskTextIntake("comment", ["FN-1", "rewrite step 3", "--replan"]);
    expect(onComment).not.toHaveProperty("error");
    const commentIntake = onComment as TaskTextIntake;
    expect(commentIntake.switches).toContain("--replan");
    expect(commentIntake.textPositionals).toEqual(["rewrite step 3"]);
    expect(commentIntake.textPositionals.join(" ")).not.toContain("--replan");

    const onSteer = parseTaskTextIntake("steer", ["FN-1", "the plan is wrong", "--replan"]);
    expect(onSteer).not.toHaveProperty("error");
    const steerIntake = onSteer as TaskTextIntake;
    expect(steerIntake.switches).toContain("--replan");
    expect(steerIntake.textPositionals).toEqual(["the plan is wrong"]);
  });

  it("leaves switches empty when no switch was passed", () => {
    const parsed = parseTaskTextIntake("comment", ["FN-1", "plain note"]);
    expect(parsed).not.toHaveProperty("error");
    expect((parsed as TaskTextIntake).switches).toEqual([]);
  });

  it("honours a bare -- so a message that genuinely begins with a dash stays reachable", () => {
    const parsed = parseTaskTextIntake("steer", ["FN-1", "--", "--body-file is what I meant literally"]);
    expect(parsed).not.toHaveProperty("error");
    const intake = parsed as Exclude<typeof parsed, { error: string }>;
    expect(intake.textPositionals).toEqual(["--body-file is what I meant literally"]);
  });

  it("accepts --body-file and --body-stdin on every command that offers them", () => {
    // `create` and `plan` mint a card, so they take no leading `<id>` slot; the other five do.
    const idless: TaskTextCommand[] = ["create", "plan"];
    for (const sub of ["comment", "steer", "log", "plan", "refine", "create"] as TaskTextCommand[]) {
      const lead = idless.includes(sub) ? [] : ["FN-1"];
      expect(parseTaskTextIntake(sub, [...lead, "--body-file", "/tmp/desc.md"])).not.toHaveProperty("error");
      expect(parseTaskTextIntake(sub, [...lead, "--body-stdin"])).not.toHaveProperty("error");
    }
  });

  it("keeps every pre-existing flag of create and plan parseable through the shared validator", () => {
    const create = parseTaskTextIntake("create", ["--no-dedup", "--depends", "FN-1", "--depends", "FN-2", "--attach", "a.png", "--node", "Platform", "desc"]);
    expect(create).not.toHaveProperty("error");
    // Repeatable flags stay repeatable: only single-valued flags can collide with themselves.
    const createArgs = create as Exclude<typeof create, { error: string }>;
    expect(createArgs.argsWithoutBodySource).toEqual(["--no-dedup", "--depends", "FN-1", "--depends", "FN-2", "--attach", "a.png", "--node", "Platform", "desc"]);

    const plan = parseTaskTextIntake("plan", ["--yes", "--base-branch", "release/1.2", "--json", "build it"]);
    expect(plan).not.toHaveProperty("error");
  });

  it("hands a subcommand's own extractor argv with the body-source tokens removed", () => {
    const parsed = parseTaskTextIntake("create", ["--title", "Label", "--body-file", "/tmp/desc.md", "--node", "Platform"]) as Exclude<ReturnType<typeof parseTaskTextIntake>, { error: string }>;

    expect(parsed.bodySource).toEqual({ kind: "file", value: "/tmp/desc.md" });
    expect(parsed.argsWithoutBodySource).toEqual(["--title", "Label", "--node", "Platform"]);
  });

  it("accepts the --flag=<value> form RUFU-864 pinned, including --body-file=", () => {
    const parsed = parseTaskTextIntake("create", ["--title=Inline label", "--body-file=/tmp/desc.md"]) as Exclude<ReturnType<typeof parseTaskTextIntake>, { error: string }>;

    expect(parsed.bodySource).toEqual({ kind: "file", value: "/tmp/desc.md" });
    expect(parsed.argsWithoutBodySource).toEqual(["--title=Inline label"]);
  });

  it("never sees --project, --quiet or --skip-onboarding, which extractGlobalProjectFlag strips pre-dispatch", async () => {
    process.env.FUSION_CLI_SKIP_MAIN = "1";
    const { extractGlobalProjectFlag } = await import("../bin.js");
    const { cleanedArgs } = extractGlobalProjectFlag(["task", "comment", "RUFU-677", "real words", "--project", "other"]);

    // The guard is fed argv AFTER the subcommand, exactly as the dispatcher does.
    const parsed = parseTaskTextIntake("comment", cleanedArgs.slice(2));
    expect(parsed).not.toHaveProperty("error");
    expect((parsed as Exclude<typeof parsed, { error: string }>).textPositionals).toEqual(["real words"]);
    expect(JSON.stringify(parsed)).not.toContain("--project");
  });

  it("keeps a single-dash token as text, the way the card-minting parsers already do", () => {
    const parsed = parseTaskTextIntake("log", ["FN-1", "-1 is a fine thing to log"]) as Exclude<ReturnType<typeof parseTaskTextIntake>, { error: string }>;
    expect(parsed.textPositionals).toEqual(["-1 is a fine thing to log"]);
  });
});

/* ------------------------------------------------------------------ body resolution */

/** A parsed intake for the resolver's own contract; the parser's branches are covered above. */
function intake(sub: TaskTextCommand, args: string[]): TaskTextIntake {
  const parsed = parseTaskTextIntake(sub, args);
  if ("error" in parsed) throw new Error(`fixture argv was refused: ${parsed.error}`);
  return parsed;
}

function fakeIo(over: Partial<TaskTextBodyIo> = {}): TaskTextBodyIo {
  return {
    readFileText: () => "file bytes",
    readStdinToEnd: async () => "stdin bytes",
    isTty: () => false,
    assertReadableFile: () => {},
    ...over,
  };
}

async function bodyOf(sub: TaskTextCommand, args: string[], io: TaskTextBodyIo) {
  return resolveTaskTextBody(sub, intake(sub, args).bodySource, io);
}

function throwCode(code: string): never {
  throw Object.assign(new Error(code), { code });
}

/**
 * An io seam backed by the real filesystem. `bin.ts` wires the same shape at the dispatcher, and Step 3's
 * `bin.test.ts` proves that wiring end-to-end (handler called with the file's exact bytes); what this file
 * pins is the resolver's own promise, that it returns the bytes it was given without touching them.
 */
function fsIo(): TaskTextBodyIo {
  return {
    readFileText: (path) => readFileSync(path, "utf8"),
    readStdinToEnd: async () => "",
    isTty: () => false,
    assertReadableFile: (path) => {
      const status = statSync(path);
      if (status.isDirectory()) throwCode("EISDIR");
    },
  };
}

/**
 * FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
 * The real-file cases below are the only place this suite touches disk, and only because a path the operator
 * typed IS the subject: `--body-file` is the supported multi-line path this card adds, so the guarantee under
 * test is that the bytes on disk arrive unmodified. Everything else injects a fake io.
 */
function withTempFile(content: string, body: (path: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "fn-text-intake-"));
  const path = join(dir, "body.md");
  writeFileSync(path, content);
  return Promise.resolve(body(path)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("resolveTaskTextBody hands over the operator's bytes unmodified", () => {
  it("delivers a real file verbatim: diacritics, CRLF, and the trailing newline all survive", () =>
    withTempFile("Pocas opravy doslo k retrocesii -- riadok 2.\r\ndalsi riadok\n", async (path) => {
      const resolved = await bodyOf("comment", ["RUFU-677", "--body-file", path], fsIo());

      // Byte equality on the resolver's OWN return value, untrimmed: the intake layer must not clean anything.
      expect(resolved).toEqual({ text: readFileSync(path, "utf8") });
      expect((resolved as { text: string }).text).toContain("\r\n");
      expect((resolved as { text: string }).text.endsWith("\n")).toBe(true);
    }));

  it("treats a body that mentions a flag as only a body", () =>
    withTempFile("the fix is to refuse --body-file, not to publish it\n", async (path) => {
      const resolved = await bodyOf("steer", ["FN-1", "--body-file", path], fsIo());
      expect((resolved as { text: string }).text).toContain("--body-file");
    }));

  it("reads stdin to EOF when it is piped, and never when it is a terminal", async () => {
    const readStdinToEnd = vi.fn(async () => "piped body\n");
    const resolved = await bodyOf("steer", ["FN-1", "--body-stdin"], fakeIo({ readStdinToEnd }));
    expect(resolved).toEqual({ text: "piped body\n" });
    expect(readStdinToEnd).toHaveBeenCalledTimes(1);

    const ttyRead = vi.fn(async () => "must never run");
    const refused = await bodyOf("steer", ["FN-1", "--body-stdin"], fakeIo({ isTty: () => true, readStdinToEnd: ttyRead }));
    expect((refused as { error: string }).error).toContain("--body-stdin");
    expect((refused as { error: string }).error).toContain("--body-file");
    expect((refused as { error: string }).error).toContain(NOTHING_WRITTEN);
    // Blocking forever on a terminal is the failure this refusal exists to prevent, so the seam must not run.
    expect(ttyRead).not.toHaveBeenCalled();
  });

  it("names the exact path that is missing, rather than an empty comment", async () => {
    const missing = join(tmpdir(), "fn-text-intake-absent", "nope.md");
    const resolved = await bodyOf("comment", ["FN-1", "--body-file", missing], fakeIo({ assertReadableFile: () => throwCode("ENOENT") }));
    expect((resolved as { error: string }).error).toContain(missing);
    expect((resolved as { error: string }).error).toContain("does not exist");
    expect((resolved as { error: string }).error.endsWith(NOTHING_WRITTEN)).toBe(true);
  });

  it.each([["EISDIR", "directory"], ["EACCES", "readable"], ["EPERM", "readable"]] as const)("refuses an unusable path (%s)", (code, word) =>
    bodyOf("comment", ["FN-1", "--body-file", "/somewhere/body.md"], fakeIo({ assertReadableFile: () => throwCode(code) })).then((resolved) => {
      expect((resolved as { error: string }).error).toContain(word);
      expect((resolved as { error: string }).error).toContain("--body-file");
      expect(resolved).not.toHaveProperty("text");
    }));

  it("refuses a whitespace-only file as a named refusal, not as an empty row or the interactive prompt", () =>
    withTempFile("   \n\t\n", async (path) => {
      const resolved = await bodyOf("comment", ["RUFU-677", "--body-file", path], fsIo());
      expect(resolved).not.toHaveProperty("text");
      expect((resolved as { error: string }).error).toContain("produced no text");
      expect((resolved as { error: string }).error.endsWith(NOTHING_WRITTEN)).toBe(true);
    }));

  it("returns no text at all when no body source was named, leaving the positional path untouched", async () => {
    const readFileText = vi.fn();
    const resolved = await bodyOf("comment", ["RUFU-677", "typed inline"], fakeIo({ readFileText }));

    expect(resolved).toEqual({});
    expect(readFileText).not.toHaveBeenCalled();
  });

  it("names the refused command, so a refusal on rename cannot read as a comment refusal", async () => {
    const resolved = await bodyOf("log", ["FN-1", "--body-file", "/somewhere/body.md"], fakeIo({ readFileText: () => "   \n  " }));
    expect((resolved as { error: string }).error).toContain("fn task log");
    expect((resolved as { error: string }).error).not.toContain("fn task comment");
  });
});

/*
FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
`--replan` is the operator's explicit spec-change declaration on comment and steer. These tests pin
the table authority (the switch exists on exactly those two commands), the collected-switch projection
the dispatch cases read, and that the parser's strictness contract is unchanged: `--replan` on any
other command is still an unknown-flag refusal, and `--replan=yes` is still a boolean-value refusal.
The intent is never sniffed from the message text - these are pure argv verdicts.
*/
describe("task comment/steer accept the explicit --replan switch (RUFU-816)", () => {
  it("the flag table declares --replan on comment and steer only", () => {
    expect(TASK_TEXT_COMMANDS.comment.booleanFlags).toContain("--replan");
    expect(TASK_TEXT_COMMANDS.steer.booleanFlags).toContain("--replan");
    for (const sub of ["log", "rename", "refine", "create", "plan"] as const) {
      expect(TASK_TEXT_COMMANDS[sub].booleanFlags ?? []).not.toContain("--replan");
    }
  });

  it("comment collects --replan as a switch and keeps the message untouched", () => {
    const intake = parseTaskTextIntake("comment", ["FN-1", "rewrite the plan", "--replan"]);
    expect(intake).not.toHaveProperty("error");
    const parsed = intake as TaskTextIntake;
    expect(parsed.switches).toContain("--replan");
    expect(parsed.textPositionals.join(" ")).toBe("rewrite the plan");
  });

  it("steer collects --replan as a switch", () => {
    const intake = parseTaskTextIntake("steer", ["FN-1", "--replan", "please re-spec step 2"]);
    expect(intake).not.toHaveProperty("error");
    const parsed = intake as TaskTextIntake;
    expect(parsed.switches).toContain("--replan");
    expect(parsed.textPositionals.join(" ")).toBe("please re-spec step 2");
  });

  it("a comment without the flag carries no switches", () => {
    const intake = parseTaskTextIntake("comment", ["FN-1", "just a note"]);
    expect(intake).not.toHaveProperty("error");
    expect((intake as TaskTextIntake).switches).toEqual([]);
  });

  it("--replan on a command whose table lacks it is still an unknown-flag refusal", () => {
    expectRefusal(parseTaskTextIntake("log", ["FN-1", "--replan"]), "--replan");
  });

  it("--replan=yes is still a boolean-value refusal", () => {
    expectRefusal(parseTaskTextIntake("comment", ["FN-1", "--replan=yes"]), "--replan");
  });
});
