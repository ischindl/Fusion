#!/usr/bin/env node
/*
 * FNXC:DeployHandoffReply 2026-11-29-15:40:
 * One command answers "is this channel honest?" over the live handoff log and every rotated archive.
 * docs/deploy-handoff.md declares a `measured:` block as the condition of being an answer and, for a
 * DEPLOY, a `freeze:` line carrying both boundaries ("bez neho nie je odpovedou ani DEPLOY"), and
 * measured 2026-11-29 not one answer in the channel carried either field. The channel itself is
 * gitignored (.gitignore:42), so this guard is deliberately NOT wired into pretest, the merge gate or
 * CI: a check that can only ever be red on a machine CI cannot see reports nothing, which is this
 * repo's own definition of a quarantine rather than a guard. It runs when a human or the deployer
 * asks the question.
 *
 * Requirements encoded here:
 * * It scans every `HANDOFF*.md` in the directory, not a fixed pair of paths. The rotation rule (past
 *   400 lines the oldest records move to `HANDOFF-archive-YYYYMM.md`) means the file set grows and
 *   renames on its own, so a guard pointed at two literal filenames goes blind at the next rotation.
 * * The first lines name the epoch applied and the exact files scanned, because the difference between
 *   "the channel is clean" and "the guard looked at nothing" is otherwise invisible.
 * * An empty selection exits 2. A green run over zero files is the loudest lie this tool could tell.
 * * Read-only by construction: it opens logs for reading and writes nothing, anywhere.
 * * The legacy epoch is reported, never hidden: history is append-only and cannot be repaired, so
 *   pre-epoch records are counted as `legacy` and a red channel would otherwise stay red forever and
 *   be switched off.
 * * Since RUFU-1306 the target rules (target-sha-not-40, target-comparison-equality,
 *   target-comparison-missing, re-request-after-contained) judge only records at or after the later
 *   of --since and TARGET_PREDICATE_EPOCH; the report names that floor and one count per rule, so a
 *   green run shows what it judged instead of only what it skipped.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, join } from "node:path";

import { ANSWER_FORMAT_EPOCH, BOARD_PORT, TARGET_PREDICATE_EPOCH, scanChannelFiles } from "./lib/deploy-handoff-record.mjs";

/** The live channel. Absolute so the command means the same thing from a task worktree, where `.fusion/` does not exist. */
export const DEFAULT_CHANNEL_DIR = "/home/schindler/git/Fusion/.fusion/deploy-handoff";

const USAGE = `usage: node scripts/check-deploy-handoff-replies.mjs [path ...] [--since <ISO>] [--json]

Scans deploy-handoff channel records and reports answers that lack the fields
docs/deploy-handoff.md requires. A path may be a file or a directory; a directory
contributes every HANDOFF*.md inside it. With no path, scans every HANDOFF*.md in
${DEFAULT_CHANNEL_DIR}.

  --since <ISO>       treat this instant instead of the built-in ANSWER_FORMAT_EPOCH
  --board-port <port> port the board figure must name (default ${BOARD_PORT}; a test harness
                      points this at a stub on a system-assigned port, never at :${BOARD_PORT})
  --json              machine-readable report
  -h, --help          this text

The target rules target-sha-not-40, target-comparison-equality, target-comparison-missing and
re-request-after-contained judge only records at or after the later of --since and
TARGET_PREDICATE_EPOCH (${TARGET_PREDICATE_EPOCH}); ANSWER_FORMAT_EPOCH keeps gating the answer-field
rules. The report names both floors and one count per target rule.

exit: 0 no post-epoch violation | 1 a post-epoch violation | 2 usage error or no file matched`;

/**
 * Expands positional paths into the log files to scan. A directory that holds no `HANDOFF*.md`, a
 * missing file, and an unreadable file are all reported as selection errors rather than skipped: the
 * tool must never answer "clean" about a channel it did not open.
 */
export function resolveTargets(args, { exists = existsSync, isDirectory = (p) => statSync(p).isDirectory(), list = readdirSync } = {}) {
  const files = [];
  const problems = [];
  for (const arg of args) {
    if (!exists(arg)) {
      problems.push(`no such path: ${arg}`);
      continue;
    }
    if (isDirectory(arg)) {
      const inside = list(arg).filter((name) => /^HANDOFF.*\.md$/.test(name)).sort();
      if (inside.length === 0) {
        problems.push(`no HANDOFF*.md file in ${arg}`);
        continue;
      }
      for (const name of inside) {
        files.push(join(arg, name));
      }
      continue;
    }
    files.push(arg);
  }
  return { files, problems };
}

export function parseArgs(argv) {
  const paths = [];
  let since = ANSWER_FORMAT_EPOCH;
  let boardPort = BOARD_PORT;
  let json = false;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--since") {
      since = argv[index + 1];
      index += 1;
      if (since === undefined || Number.isNaN(Date.parse(since))) {
        return { error: "--since needs an ISO instant, e.g. 2026-11-23T00:00:00Z" };
      }
    } else if (arg.startsWith("--since=")) {
      since = arg.slice("--since=".length);
      if (Number.isNaN(Date.parse(since))) {
        return { error: "--since needs an ISO instant, e.g. 2026-11-23T00:00:00Z" };
      }
    } else if (arg === "--board-port" || arg.startsWith("--board-port=")) {
      const raw = arg === "--board-port" ? argv[++index] : arg.slice("--board-port=".length);
      if (!/^\d{1,5}$/.test(String(raw ?? ""))) {
        return { error: "--board-port needs a port number, e.g. 4040" };
      }
      boardPort = Number(raw);
    } else if (arg.startsWith("-")) {
      return { error: `unknown option ${arg}` };
    } else {
      paths.push(arg);
    }
  }
  if (paths.length === 0) {
    paths.push(DEFAULT_CHANNEL_DIR);
  }
  return { paths, since, boardPort, json, help };
}

/** Runs the check and prints the report. Returns the process exit code. */
export function main(argv = process.argv.slice(2), io = console) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    io.error(`deploy-handoff reply check: ${parsed.error}\n\n${USAGE}`);
    return 2;
  }
  if (parsed.help) {
    io.log(USAGE);
    return 0;
  }
  const { files, problems } = resolveTargets(parsed.paths);
  if (problems.length > 0) {
    for (const problem of problems) {
      io.error(`deploy-handoff reply check: ${problem}`);
    }
    return 2;
  }
  if (files.length === 0) {
    io.error(`deploy-handoff reply check: selection matched no file (${parsed.paths.join(", ")})`);
    return 2;
  }

  const readFile = (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch (error) {
      io.error(`deploy-handoff reply check: cannot read ${path}: ${error.code ?? error.message}`);
      return "";
    }
  };
  const report = scanChannelFiles(readFile, files, { since: parsed.since, boardPort: parsed.boardPort });

  if (parsed.json) {
    io.log(JSON.stringify({ ...report, scannedFiles: files }, null, 2));
    return report.total.errors > 0 ? 1 : 0;
  }

  io.log(`deploy-handoff reply check`);
  io.log(`epoch applied: ${report.epoch}${report.epoch === ANSWER_FORMAT_EPOCH ? " (ANSWER_FORMAT_EPOCH)" : " (--since override)"}`);
  io.log(
    `rule epoch applied: ${report.ruleEpoch}${Date.parse(report.ruleEpoch) === Date.parse(TARGET_PREDICATE_EPOCH) ? " (TARGET_PREDICATE_EPOCH)" : " (--since override, later than the rule epoch)"}`,
  );
  io.log(
    `target-rule counts: ${Object.entries(report.ruleCounts).map(([rule, count]) => `${rule}=${count}`).join(" ")}`,
  );
  io.log(
    `board port required of the board figure: :${report.boardPort}${report.boardPort === BOARD_PORT ? "" : " (--board-port override)"}`,
  );
  io.log(`files scanned: ${files.length}`);
  for (const path of files) {
    io.log(`  ${path}`);
  }
  if (report.findings.length > 0) {
    io.log("");
    io.log("findings (file#recordId rule detail):");
    for (const finding of report.findings) {
      io.log(`  ${basename(finding.path)}#${finding.recordId} ${finding.rule} - ${finding.detail}`);
    }
  }
  io.log("");
  io.log("per-file counts: answers / withFreeze / errors / legacy / legacyByOrder / undated / headerUnparseable");
  for (const file of report.files) {
    io.log(
      `  ${basename(file.path)}: ${file.answers} / ${file.withFreeze} / ${file.errors} / ${file.legacy} / ${file.legacyByOrder} / ${file.undated} / ${file.headerUnparseable}`,
    );
  }
  const { total } = report;
  io.log(
    `  TOTAL: ${total.answers} / ${total.withFreeze} / ${total.errors} / ${total.legacy} / ${total.legacyByOrder} / ${total.undated} / ${total.headerUnparseable}`,
  );
  io.log("");
  if (total.errors > 0) {
    io.log(
      `FAILED: ${total.errors} violation(s) in ${total.answers} answer(s) written at or after ${report.epoch}. ` +
        "legacy records are history and are never counted here.",
    );
    return 1;
  }
  const aside =
    `${total.legacy} legacy answer(s) before the epoch, ${total.legacyByOrder} undatable record(s) older than it by append-only order, ` +
    `${total.withFreeze} with a freeze line, ${total.undated} undated, ` +
    `${total.headerUnparseable} with an unparseable header`;
  if (total.answers - total.legacy === 0) {
    // A green over an empty population is not a verdict about the writers. Saying "carries the fields"
    // here would let the operator read a proof out of a measurement that judged nothing.
    io.log(`OK, but nothing was judged: no answer has been written since ${report.epoch} (${aside}).`);
    return 0;
  }
  io.log(
    `OK: ${total.answers - total.legacy} answer(s) since ${report.epoch} carry the fields the guide requires ` +
      `(${aside}).`,
  );
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
