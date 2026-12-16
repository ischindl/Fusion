/*
FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
An unknown or misplaced `--flag` must never become operator content. Measured 2026-10-15/16 on RUFU-677:
`fn task comment RUFU-677 --body-file /tmp/r677b.txt` published the literal option string as the comment,
printed its success line, and handed that string to an agent as the body of a wake, while the operator's
real correction stayed in /tmp for about 18 hours. The plan the executor would have built was built against
the wrong premise. RUFU-864 closed this shape on the two card-minting parsers; the text commands
(`comment`, `steer`, `log`, `rename`, `refine`) still had it.

Two rules this module owns:
1. Every allowed option of a text command is data in `TASK_TEXT_COMMANDS`, and the refusal a caller reads is
   built from that SAME list, so a flag can never be advertised in an error the parser would reject.
2. A refusal is total: it names the offending token, names what the command does accept, says `Nothing was
   written.`, and returns before any handler or store is reached. The caller's exit is non-zero.

The module imports NOTHING, not even `node:fs`: the parser performs no I/O and touches no process state, and
the file/stdin seams are injected by the caller (`bin.ts`, the composition root that already imports `node:fs`).
That keeps every branch unit-testable in-process and keeps `bin.ts`'s bootstrap rule - no application import may
pull pi or `@fusion/*` at module scope - intact.
*/

/**
 * The flag vocabulary of one argv parser, as data.
 *
 * FNXC:TaskCreateArgStrictness 2026-11-25-18:15 (RUFU-864 Code Review P1):
 * Both card-minting argv parsers (`fn task create` and `fn task plan`) read their strictness out of ONE
 * table rather than each carrying a copy. RUFU-780 moves the machinery here so the text commands join that
 * one authority instead of growing a second table that could disagree about what a flag means.
 */
export interface CliFlagTable {
  /** Command name interpolated into every refusal, so the message names the command to fix. */
  command: string;
  /** Long flags consumed as `--flag <value>` or `--flag=<value>`. */
  valueFlags: readonly string[];
  /** Long flags consumed as bare switches. */
  booleanFlags: readonly string[];
  /**
   * Final sentence of every refusal. The card-minting parsers keep RUFU-864's wording verbatim because
   * `docs/task-management.md` quotes it; the text commands add the write-nothing sentence, because an
   * option that reaches a comment also reaches an agent, and the caller must know it did not.
   */
  refusalTail?: string;
  /** Extra sentence naming another command that DOES accept the refused flag; appended before the tail. */
  siblingHint?: (flag: string) => string | undefined;
}

/** One strict long-flag parser built from a {@link CliFlagTable}. */
export interface CliFlagReader {
  readonly valueFlags: Set<string>;
  readonly booleanFlags: Set<string>;
  /** True for a `--`-led token this table does not contain. */
  isUnknown(flag: string): boolean;
  /** Refusal naming the unknown flag and printing the flags that do exist. */
  unknownRefusal(flag: string): string;
  /** Refusal for a switch given an inline `=value`. */
  booleanValueRefusal(flag: string, inlineValue: string): string;
  /** Refusal for a value flag with nothing after it, or a value that is itself a flag. */
  missingValueRefusal(flag: string): string;
  /** Refusal for the same single-value flag appearing more than once. */
  repeatedFlagRefusal(flag: string): string;
}

const DEFAULT_TAIL = 'Text is positional; pass "--" first to end flag parsing.';
/**
 * FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
 * The RUFU-259 delivery seam turns an accepted comment into an agent wake, so a text command that appears to
 * succeed has already told somebody. "Nothing was written." is therefore the load-bearing half of the
 * refusal, not a courtesy.
 */
export const NOTHING_WRITTEN = "Nothing was written.";

export function createCliFlagReader(table: CliFlagTable): CliFlagReader {
  const valueFlags = new Set(table.valueFlags);
  const booleanFlags = new Set(table.booleanFlags);
  const recognised = [
    ...table.valueFlags.map((f) => (f === BODY_FILE_FLAG ? `${f} <path>` : `${f} <value>`)),
    ...table.booleanFlags,
  ].join(", ");
  const tail = table.refusalTail ?? DEFAULT_TAIL;
  const finish = (body: string, flag: string): string => {
    const hint = table.siblingHint?.(flag);
    return [body, hint, tail].filter(Boolean).join(" ");
  };
  return {
    valueFlags,
    booleanFlags,
    isUnknown: (flag) => !valueFlags.has(flag) && !booleanFlags.has(flag),
    /*
    FNXC:TaskCreateArgStrictness 2026-11-25-15:20 (RUFU-864):
    Measured 2026-11-02, this message is the difference between a typo and a lost card: a second sighting of
    the same defect recorded in the same hour stored the literal string `--body-file /tmp/newcard.md` as the
    CARD BODY, because an unrecognised token fell through into the positional description. That card (RUFU-863)
    had to be replaced by this one. A refusal that names the flag and lists the real ones is the whole remedy;
    a silent warning is not, because the operator who typed the typo is not reading stderr of a command that
    appeared to succeed.
    */
    unknownRefusal: (flag) =>
      finish(
        `fn ${table.command} does not understand the flag "${flag}". ${
          recognised ? `Recognised flags: ${recognised}.` : "It accepts no flags at all; its text is positional."
        }`,
        flag,
      ),
    booleanValueRefusal: (flag, inlineValue) =>
      finish(`fn ${table.command}: "${flag}" is a switch and takes no value (got "${inlineValue}"). Drop "=${inlineValue}".`, flag),
    missingValueRefusal: (flag) =>
      finish(`fn ${table.command}: "${flag}" requires a value, and none followed it.`, flag),
    repeatedFlagRefusal: (flag) =>
      finish(`fn ${table.command}: "${flag}" was given more than once, and only one value can win.`, flag),
  };
}

/* ------------------------------------------------------------------ body sources */

/**
 * FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
 * `--body-file` is the option the operator invented at the keyboard on 2026-10-15 because it looked
 * plausible, and its plausibility was the bug report: multi-line operator text had no supported input path
 * at all, only one inline positional. Making the invented option real closes the root cause, and it is also
 * a security property - while no file or stdin path existed, every caller had to shell-quote its text, and a
 * comment containing an apostrophe plus backticks was executed by the shell instead of stored (measured
 * 2026-11-22T23:40:03Z, RUFU-1172 minted from a command substitution). Bytes read here never pass through a
 * shell. One pair of names only: `--body-file` and `--body-stdin`. No `--file`, no `--body`, no `-` alias.
 */
export const BODY_FILE_FLAG = "--body-file";
export const BODY_STDIN_FLAG = "--body-stdin";

/* ------------------------------------------------------------------ command table */

/** Flags `fn task create` consumes as `--flag <value>`. */
export const TASK_CREATE_VALUE_FLAGS = ["--attach", "--depends", "--node", "--github-repo", "--title", BODY_FILE_FLAG] as const;
/** Flags `fn task create` consumes as a bare switch. */
export const TASK_CREATE_BOOLEAN_FLAGS = ["--no-dedup", "--github", "--no-github", "--yes", BODY_STDIN_FLAG] as const;

/*
FNXC:TaskPlanArgStrictness 2026-11-25-18:15 (RUFU-864 Code Review P1):
`fn task plan` mints a card too, and its inline parser kept the shape this family removes: every
unrecognised token became the planning text. `--project`/`-P` is absent from this table on purpose -
`extractGlobalProjectFlag` strips it from argv before dispatch, so the plan parser never sees it.
`--json` IS listed because it is a global output flag that survives into the subcommand argv; it is consumed
as a no-op here rather than refused (a caller that set it globally must not start failing) and certainly not
read as prompt text.
*/
export const TASK_PLAN_VALUE_FLAGS = ["--base-branch", "--resume", BODY_FILE_FLAG] as const;
export const TASK_PLAN_BOOLEAN_FLAGS = ["--yes", "--json", BODY_STDIN_FLAG] as const;

/** Every `fn task` subcommand whose text slot this guard owns. */
export type TaskTextCommand = "comment" | "steer" | "log" | "rename" | "plan" | "refine" | "create";

interface TaskTextCommandSpec {
  /** Label used in every refusal for this subcommand. */
  command: string;
  valueFlags: readonly string[];
  booleanFlags: readonly string[];
  /** Flags that may legitimately repeat; every other value flag is single-valued. */
  repeatableFlags: readonly string[];
  /** Positional slots that precede the text slot: 1 for the `<id>` commands, 0 for the card-minting ones. */
  idPositionals: number;
  /** Whether `--body-file` / `--body-stdin` are offered at all (`rename` takes a one-line title by contract). */
  bodySources: boolean;
}

function commandSpec(
  command: string,
  options: Partial<Pick<TaskTextCommandSpec, "valueFlags" | "booleanFlags" | "repeatableFlags" | "idPositionals" | "bodySources">> = {},
): TaskTextCommandSpec {
  const bodySources = options.bodySources ?? true;
  return {
    command,
    valueFlags: options.valueFlags ?? [],
    booleanFlags: options.booleanFlags ?? [],
    repeatableFlags: options.repeatableFlags ?? [],
    idPositionals: options.idPositionals ?? 0,
    bodySources,
  };
}

/**
 * The allowed options of every guarded subcommand, as data.
 *
 * FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
 * A flag that is real on a SIBLING command is still refused here, by name: `--json` on `fn task comment` is
 * a refusal, not a body. That is the accepted behavior change of this card and it is deliberate - an option
 * silently promoted to content is exactly the failure that lost RUFU-677's correction, and "we guessed you
 * meant the text" is the guess that must not be made.
 */
export const TASK_TEXT_COMMANDS: Record<TaskTextCommand, TaskTextCommandSpec> = {
  /*
  FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
  `--replan` joins comment and steer as the one opt-in switch that declares the operator's comment is a
  SPEC-CHANGE request: the delivery seam routes it to the planning side and re-queues the card for
  replanning. It is a bare switch, never sniffed from the comment text — the intent is an explicit
  machine-readable input, and this table is the single authority that knows the switch exists.
  */
  comment: commandSpec("task comment", { valueFlags: ["--author"], booleanFlags: ["--replan"], idPositionals: 1 }),
  /*
  FNXC:CommentAuthor 2026-12-16-01:38 (RUFU-920):
  `--author` joins steer's value flags: the author resolver needs the RAW explicit author to decide whether
  an agent shell may name its own agent identity, and this table is the SINGLE flag authority (RUFU-780
  removed hand-rolled argv arithmetic from both dispatch cases). The parser's strictness contract is NOT
  widened beyond this one entry: unknown-flag and misplaced-flag refusals, the `Nothing was written.` tail,
  and the single-value rule all still hold for steer.
  */
  steer: commandSpec("task steer", { valueFlags: ["--author"], booleanFlags: ["--replan"], idPositionals: 1 }),
  log: commandSpec("task log", { idPositionals: 1 }),
  // A title is one line by contract, so a file or stdin body has no meaning here; `describeTaskTitleRejection`
  // stays the authority on title SHAPE, this table is the authority on FLAGS.
  rename: commandSpec("task rename", { bodySources: false, idPositionals: 1 }),
  plan: commandSpec("task plan", {
    valueFlags: TASK_PLAN_VALUE_FLAGS,
    booleanFlags: TASK_PLAN_BOOLEAN_FLAGS,
  }),
  refine: commandSpec("task refine", { valueFlags: ["--feedback"], idPositionals: 1 }),
  create: commandSpec("task create", {
    valueFlags: TASK_CREATE_VALUE_FLAGS,
    booleanFlags: TASK_CREATE_BOOLEAN_FLAGS,
    repeatableFlags: ["--attach", "--depends"],
  }),
};

/** One body-source flag per command that offers it, used to build the sibling hint below. */
function commandsAccepting(flag: string, except: TaskTextCommand): string[] {
  return (Object.keys(TASK_TEXT_COMMANDS) as TaskTextCommand[])
    .filter((sub) => sub !== except)
    .filter((sub) => {
      const spec = TASK_TEXT_COMMANDS[sub];
      return spec.valueFlags.includes(flag) || spec.booleanFlags.includes(flag)
        || (spec.bodySources && (flag === BODY_FILE_FLAG || flag === BODY_STDIN_FLAG));
    })
    .map((sub) => `fn task ${sub}`);
}

const readers = new Map<TaskTextCommand, CliFlagReader>();
for (const sub of Object.keys(TASK_TEXT_COMMANDS) as TaskTextCommand[]) {
  const spec = TASK_TEXT_COMMANDS[sub];
  readers.set(sub, createCliFlagReader({
    command: spec.command,
    valueFlags: spec.bodySources ? [...new Set([...spec.valueFlags, BODY_FILE_FLAG])] : spec.valueFlags,
    booleanFlags: spec.bodySources ? [...new Set([...spec.booleanFlags, BODY_STDIN_FLAG])] : spec.booleanFlags,
    refusalTail: NOTHING_WRITTEN,
    siblingHint: (flag) => {
      const others = commandsAccepting(flag, sub);
      return others.length ? `It is accepted by ${others.join(", ")}.` : undefined;
    },
  }));
}

/** The strict reader for one guarded subcommand, built from {@link TASK_TEXT_COMMANDS}. */
export function taskTextReader(sub: TaskTextCommand): CliFlagReader {
  return readers.get(sub) as CliFlagReader;
}

/* ------------------------------------------------------------------ parser */

/** Where the operator's text comes from: one inline positional, a file, or stdin - never two. */
export interface TaskTextBodySource {
  kind: "file" | "stdin";
  /** The path, for `kind: "file"`; absent for stdin. */
  value?: string;
}

export interface TaskTextIntake {
  /** The guarded subcommand that was parsed, so a later refusal names it truthfully. */
  sub: TaskTextCommand;
  /** Every positional token in order, the leading `<id>` slot included. */
  positionals: string[];
  /** Positional tokens beyond the `<id>` slot, i.e. the ones that could be operator text. */
  textPositionals: string[];
  /** `--author <name>`, for the one command that offers it. */
  author?: string;
  /*
  FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
  The bare switches this command's table allowed and the operator actually passed (e.g. `--replan`).
  Body-source switches (`--body-stdin`) are NOT collected here: they are resolved through
  `bodySource`, and a second collector of the same fact is how two authorities disagree.
  */
  switches: string[];
  /* Every other known value flag this command consumed, keyed by flag name, last occurrence wins.
  /* `refine` reads its pre-existing `--feedback` from here: a command that pre-dates this parser keeps
  /* its own flag name, so the table stays the only place that knows what argv is legal. */
  flagValues: Record<string, string>;

  /** The single body source that was named, if any. */
  bodySource?: TaskTextBodySource;
  /**
   * argv with the body-source tokens removed, so a subcommand that keeps its own tested extractor
   * (`parseTaskCreateArgs`, `parseTaskPlanArgs`) can run over it unchanged and never sees a body flag.
   */
  argsWithoutBodySource: string[];
}

/**
 * Validate one `fn task` text subcommand's argv and resolve its option slots. Pure: no fs, no stdin, no
 * process state.
 *
 * FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
 * The commands in {@link TASK_TEXT_COMMANDS} differ in what they do with the text, never in what a flag
 * means, so strictness is written once. Note what this function deliberately does NOT do: it does not trim,
 * normalise newlines, bound length, or resolve a body. Those are each command's own pre-existing contract
 * (`MAX_TASK_MESSAGE_LENGTH`, `describeTaskTitleRejection`, the `trim()` before the store write) and
 * duplicating them here is how two authorities start disagreeing.
 *
 * A note on `--flag=<value>`: RUFU-864 shipped and pinned inline values for the card-minting parsers
 * (`project-routing.test.ts` asserts `--title=Inline label` and `--base-branch=release/1.2`), so this parser
 * accepts the same form for every known value flag, `--body-file=<path>` included. Refusing it here would
 * make one flag name behave two ways in one CLI for no gain in safety - the flag is known and its value is
 * unambiguous, so neither half of the intake invariant is at stake.
 *
 * @param sub the guarded subcommand, whose table decides what is allowed
 * @param args argv AFTER the subcommand name (globals already stripped by `extractGlobalProjectFlag`)
 */
export function parseTaskTextIntake(
  sub: TaskTextCommand,
  args: string[],
): TaskTextIntake | { error: string } {
  const spec = TASK_TEXT_COMMANDS[sub];
  const reader = taskTextReader(sub);
  const repeatable = new Set(spec.repeatableFlags);

  const positionals: string[] = [];
  const restArgs: string[] = [];
  const seenValueFlags = new Set<string>();
  const flagValues: Record<string, string> = {};
  const switches: string[] = [];
  let author: string | undefined;
  let bodySource: TaskTextBodySource | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;

    // A bare "--" ends flag parsing; the rest is operator text verbatim, dash-led text included.
    if (arg === "--") {
      restArgs.push(arg, ...args.slice(i + 1));
      positionals.push(...args.slice(i + 1));
      break;
    }

    // Only a `--`-led token can be a flag; a bare word and any short option are text.
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      restArgs.push(arg);
      continue;
    }

    const separator = arg.indexOf("=");
    const flag = separator === -1 ? arg : arg.slice(0, separator);
    const inlineValue = separator === -1 ? undefined : arg.slice(separator + 1);

    if (reader.isUnknown(flag)) return { error: reader.unknownRefusal(flag) };
    if (inlineValue !== undefined && reader.booleanFlags.has(flag)) {
      return { error: reader.booleanValueRefusal(flag, inlineValue) };
    }

    if (reader.booleanFlags.has(flag)) {
      if (flag === BODY_STDIN_FLAG) {
        const refusal = noteBodySource({ kind: "stdin" });
        if (refusal) return { error: refusal };
        continue;
      }
      if (!switches.includes(flag)) switches.push(flag);
      restArgs.push(arg);
      continue;
    }

    let value: string;
    if (inlineValue !== undefined) {
      value = inlineValue;
    } else {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return { error: reader.missingValueRefusal(flag) };
      }
      value = next;
      i += 1;
    }

    if (flag === BODY_FILE_FLAG) {
      // `-` is NOT a stdin alias: one stdin convention exists and it is named, or the next reader guesses.
      if (value === "-") {
        return {
          error: `fn ${spec.command}: "${BODY_FILE_FLAG} -" is not how stdin is read. Pass "${BODY_STDIN_FLAG}" instead. ${NOTHING_WRITTEN}`,
        };
      }
      const refusal = noteBodySource({ kind: "file", value });
      if (refusal) return { error: refusal };
      continue;
    }

    if (!repeatable.has(flag) && seenValueFlags.has(flag)) {
      return { error: reader.repeatedFlagRefusal(flag) };
    }
    seenValueFlags.add(flag);

    if (flag === "--author") author = value;
    else flagValues[flag] = value;
    restArgs.push(arg);
    if (inlineValue === undefined) restArgs.push(value);
  }

  const textPositionals = positionals.slice(spec.idPositionals);

  if (bodySource && textPositionals.length > 0) {
    return {
      error: `fn ${spec.command} takes its text from one source. A positional message and "${bodySource.kind === "file" ? BODY_FILE_FLAG : BODY_STDIN_FLAG}" were both given. ${NOTHING_WRITTEN}`,
    };
  }

  return {
    sub,
    positionals,
    textPositionals,
    flagValues,
    switches,
    ...(author !== undefined ? { author } : {}),
    ...(bodySource ? { bodySource } : {}),
    argsWithoutBodySource: restArgs,
  };

  /** Only one body source may be named; a repeat of the same flag gets its own sentence. */
  function noteBodySource(incoming: TaskTextBodySource): string | undefined {
    if (!bodySource) {
      bodySource = incoming;
      return undefined;
    }
    if (bodySource.kind === incoming.kind && bodySource.value === incoming.value) {
      return `fn ${spec.command}: "${incoming.kind === "file" ? BODY_FILE_FLAG : BODY_STDIN_FLAG}" was given more than once. ${NOTHING_WRITTEN}`;
    }
    return `fn ${spec.command} reads its text from one source: "${BODY_FILE_FLAG} <path>" or "${BODY_STDIN_FLAG}", not both. ${NOTHING_WRITTEN}`;
  }
}

/* ------------------------------------------------------------------ body resolution */

/** Injected I/O seams; the module itself performs no I/O, so every refusal below is testable without a disk or a pipe. */
export interface TaskTextBodyIo {
  readFileText(path: string): string;
  readStdinToEnd(): Promise<string>;
  isTty(): boolean;
  /** Throws for anything that is not a readable regular file (missing, a directory, EACCES). */
  assertReadableFile(path: string): void;
}

export type TaskTextBodyResult = { text?: string } | { error: string };

/**
 * The label a command appends to its own length refusal, so `too long` names where the bytes came from.
 *
 * FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780): appended as a SUFFIX by the caller, never interpolated
 * into the middle of `Comment must be between ...` / `Message must be between ...` / `Feedback must be ...`.
 * Those sentences are asserted by tests outside this card's reach, and a source named mid-sentence would
 * break them for a fact the operator can equally well read at the end of the line.
 */
export function describeBodySource(source: TaskTextBodySource): string {
  return source.kind === "file" ? `${BODY_FILE_FLAG} ${source.value}` : BODY_STDIN_FLAG;
}

/**
 * Turn the parsed body source into the operator's text, byte for byte.
 *
 * FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
 * Deliberately lossless: no trim, no newline normalisation, no truncation. The command that receives these
 * bytes keeps its own pre-existing `trim()` and its own `MAX_TASK_MESSAGE_LENGTH`, so an equality assertion
 * against the source file is exact at this boundary and the per-command bound stays in one place. Every
 * refusal names what was asked for and says nothing was written; `--body-stdin` under an interactive TTY
 * refuses rather than blocking forever, which is what makes the guard testable without a real terminal.
 *
 * @returns `{ text: undefined }` when no body source was named (the positional path is unchanged)
 */
  /*
  FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
  Returns the empty string when no body source was used, so a positional overflow keeps its pre-existing
  sentence character for character. Only a body that came from a file or from stdin can be named, and only
  then is the operator told that nothing was written.
  */
export function describeBodyRefusalSuffix(bodyLabel?: string): string {
  return bodyLabel ? ` (source: ${bodyLabel}) ${NOTHING_WRITTEN}` : "";
}

export async function resolveTaskTextBody(
  sub: TaskTextCommand,
  source: TaskTextBodySource | undefined,
  io: TaskTextBodyIo,
): Promise<TaskTextBodyResult> {
  if (!source) return {};

  const command = TASK_TEXT_COMMANDS[sub].command;
  const named = source.kind === "file" ? `"${BODY_FILE_FLAG} ${source.value}"` : `"${BODY_STDIN_FLAG}"`;
  const refuse = (sentence: string): { error: string } => ({ error: `${sentence} ${NOTHING_WRITTEN}` });

  let text: string;
  if (source.kind === "file") {
    const path = source.value as string;
    try {
      io.assertReadableFile(path);
      text = io.readFileText(path);
    } catch (error) {
      const code = (error as { code?: string }).code;
      const reason = code === "EISDIR" ? "is a directory, not a file"
        : code === "ENOENT" ? "does not exist"
        : code === "EACCES" || code === "EPERM" ? "is not readable"
        : "could not be read";
      return refuse(`fn ${command}: the path given to "${BODY_FILE_FLAG}" (${path}) ${reason}.`);
    }
  } else {
    if (io.isTty()) {
      return refuse(
        `fn ${command}: "${BODY_STDIN_FLAG}" needs piped or redirected input and stdin is an interactive terminal. `
        + `Pass the message as an argument or use "${BODY_FILE_FLAG} <path>".`,
      );
    }
    text = await io.readStdinToEnd();
  }

  if (text.trim().length === 0) {
    return refuse(`fn ${command}: ${named} produced no text.`);
  }

  return { text };
}
