#!/usr/bin/env node
import process from "node:process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { openBackend } from "./lib/backend-db.mjs";

/*
FNXC:StepNameIntegrity 2026-11-20-16:29 (RUFU-625):
The operator-facing surface for the canonical `steps` invariant:

    steps = PROMPT.md headings (parseStepHeadings) + justified duplicate rows (remediation `Fix:` rows, marked
                        replay occurrences, and the code-owned remediation verification gate)

Two defects put live cards outside that invariant — step names collapsed to an annotation remnant
(`3)`, `2,3,4)`) and the trailing step duplicated up to 11x with no provenance marker — and the write
guard added by this card is deliberately DELTA-scoped, so a card that is already inconsistent keeps
accepting progress writes instead of freezing. That is exactly why this audit exists: the write path
tolerates legacy drift, so the audit is the surface that COUNTS it.

Reads and repairs go through `TaskStore`, never through the on-disk compatibility copy:
`docs/storage.md` names PostgreSQL `project.tasks` as the current authority and
`.fusion/tasks/<ID>/task.json` as a mirror, and `reconcile-orphaned-task-dirs` re-imports a mirror only
for an ID that has no row anywhere. Repairing the mirror of a card that HAS a row would therefore "fix"
nothing the board reads. So this tool:
  - takes the raw authoritative row through `store.readTaskForMove` (a projected read such as `getTask`
    re-derives `steps` from PROMPT.md whenever the stored array is empty, which would silently report an
    unparsed card as perfectly consistent);
  - repairs through the guarded `store.updateTask` path only, and reads the row back to prove the write
    landed (the guard DROPS a `steps` field it refuses rather than throwing, so a successful call is not
    proof of a successful write);
  - issues no SQL and writes no task artifact itself.

Report-only by default: `--apply` is an explicit operator action, and nothing here rewrites the ~59 live
cards this card measured without being asked.
*/

const PAGE_LIMIT = 200;
const MAX_PAGES = 200;
/** A stored row whose own status is terminal carries no live work, so dropping a duplicate of it is provably safe. */
const TERMINAL_STEP_STATUSES = new Set(["done", "skipped"]);

/*
FNXC:StepNameIntegrity 2026-11-20-23:46 (RUFU-625, review F-1/F-3):
`planRemediationPlacement` appends one `Testing & Verification` occurrence per review-remediation wave so
every revision shows a fresh verification pass, and the built-in plan template carries a step of that same
name. Those rows carry no `remediation`/`replay` marker by design and each completed one is immutable
execution history, so they are justified duplicates (`core.isStepDuplicateJustified`) and are excluded from
both the duplicate count and the surplus count. Counting them made every remediated card report drift, and
repairing them deleted a finished verification pass from the authoritative row - the harm this tool exists
to prevent, which is why this class is never a repair target.
*/

function shortName(name) {
  const trimmed = (name ?? "").trim();
  return trimmed.length > 48 ? `${trimmed.slice(0, 45)}...` : trimmed;
}

function byId(a, b) {
  return a.taskId.localeCompare(b.taskId);
}

/**
 * Enumerate the live board's ids through the store's own reader - ids only, never their steps.
 *
 * `listCurrentTasksPage()` is NOT usable here although it is the board's hot read: with no lane scope it
 * deliberately EXCLUDES every `complete`-role column, and a completed card is exactly where a drifted step
 * list is found. Measured on a real store: that reader scanned 0 cards while two cards sat in `done`, which
 * is a false clean with a green exit code. `listTasks()` with no lane scope answers "every live row" and
 * excludes only the archived sentinel lane.
 *
 * Whatever steps that projection carries is discarded unexamined: a listed row is a candidate id, and every
 * finding is decided from the raw row `readTaskForMove()` returns.
 */
async function collectLiveTaskIds(store) {
  if (typeof store.listTasks !== "function") {
    throw new Error("audit-step-drift: the injected store exposes no listTasks() to enumerate the board with");
  }
  const ids = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const rows = await store.listTasks({
      limit: PAGE_LIMIT,
      offset: page * PAGE_LIMIT,
      sort: "created-asc",
      slim: true,
      excludeLog: true,
      derive: false,
      startupMemo: false,
    });
    ids.push(...(rows ?? []).map((task) => task.id));
    if (!rows || rows.length < PAGE_LIMIT) {
      return { ids: [...new Set(ids)].sort(), total: ids.length };
    }
  }
  throw new Error(`Refusing to continue: the live board exceeded ${MAX_PAGES * PAGE_LIMIT} rows`);
}

/**
 * Classify one card. The buckets are the report's contract, so each is a distinct verdict:
 * `clean`, `drift`, `unparsed` (empty stored array — NOT drift; read paths re-derive it),
 * `prompt-unavailable` (no readable PROMPT.md), `parser-rejected` (RUFU-501's throwing set and
 * RUFU-545's malformed-annotation set — the audit never guesses past them), and `row-unreadable`.
 */
async function classifyCard({ store, core, taskId, readPromptText }) {
  const base = { taskId };
  let row;
  try {
    row = await store.readTaskForMove(taskId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const absent = /not found/i.test(message);
    return {
      ...base,
      status: absent ? "card-absent" : "row-unreadable",
      detail: absent ? "no live authoritative row" : "authoritative row could not be read",
    };
  }
  const stored = Array.isArray(row?.steps) ? row.steps : [];
  const card = {
    ...base,
    column: row?.column,
    userPaused: row?.userPaused === true,
    storedCount: stored.length,
    // Null means the comparison was never attempted: an empty stored list needs no heading read.
    parsedCount: null,
    remnants: [],
    untrippable: [],
    unmarkedDuplicates: [],
    remediationCount: 0,
    replayCount: 0,
    surplus: 0,
    nameMismatches: 0,
    repair: null,
  };
  card.remediationCount = stored.filter((step) => step?.remediation !== undefined).length;
  card.replayCount = stored.filter((step) => step?.replay !== undefined).length;
  // Rows carrying the code-owned remediation verification gate name, whatever their provenance.
  card.verificationGateRows = stored.filter((step) => core.isRemediationVerificationGateStep(step)).length;

  if (stored.length === 0) {
    return { ...card, status: "unparsed" };
  }

  const verdict = core.auditStoredStepListIntegrity(stored);
  for (const finding of verdict.tolerated) {
    if (finding.kind === "annotation-remnant") card.remnants.push(finding);
    else if (finding.kind === "not-round-trippable") card.untrippable.push(finding);
    else card.unmarkedDuplicates.push(finding);
  }

  const promptText = await readPromptText(taskId);
  if (promptText === null || promptText === undefined) {
    return { ...card, status: "prompt-unavailable" };
  }
  let parsed;
  try {
    parsed = await store.parseStepsFromPrompt(taskId);
  } catch (error) {
    return {
      ...card,
      status: "parser-rejected",
      detail: error instanceof Error ? error.name : "parse-failure",
    };
  }
  card.parsedCount = parsed.length;
  /*
  Only the gate rows the card's own document does NOT account for are wave occurrences; a plan that
  authors `### Step 7: Testing & Verification` owns one of them as a canonical heading, and crediting the
  document with it keeps `surplus` a count of rows the plan never declared.
  */
  const canonicalGateRows = parsed.filter((step) => core.isRemediationVerificationGateStep(step)).length;
  card.verificationWaveRows = Math.max(0, card.verificationGateRows - canonicalGateRows);
  card.surplus =
    stored.length - card.remediationCount - card.replayCount - card.verificationWaveRows - parsed.length;
  if (parsed.length > 0) {
    const canonical = stored.filter((step) => !core.hasStepDuplicateProvenance(step));
    card.nameMismatches = canonical.filter(
      (step, index) => index < parsed.length && (step.name ?? "").trim() !== (parsed[index]?.name ?? "").trim(),
    ).length;
  }

  const drifted =
    card.remnants.length + card.untrippable.length + card.unmarkedDuplicates.length > 0 || card.surplus > 0;
  return { ...card, status: drifted ? "drift" : "clean" };
}

/**
 * Build the repaired list, or report why no repair is provably safe.
 *
 * Only two classes are repairable, because only two are provable from the card's own PROMPT.md:
 * 1. A surplus row that duplicates an earlier unjustified row of the same name AND is already
 *    terminal. Dropping it removes the corruption without deleting live work — a `pending` or
 *    `in-progress` duplicate may be the row an executor is working on, and stranding a card mid-plan to
 *    tidy its board is not a repair, so those are withheld by name. `core.isStepDuplicateJustified` keeps
 *    remediation rows, marked replay occurrences, and the code-owned remediation verification gate out of
 *    this class entirely: deleting any of them rewrites immutable execution history.
 * 2. A row whose name the shared predicate refuses, positionally mapped onto the parsed heading at the
 *    same ordinal. The map is only exact when the unprovenanced row count equals the parsed heading
 *    count, so a card whose lengths disagree gets no name guess.
 *
 * Statuses are never rewritten, remediation and replay rows are returned byte-identical, and the result
 * is re-checked with the SAME delta-scoped guard the persist seam uses. A cursor is remapped onto the
 * shortened list rather than left dangling, and a repair that would drop the very row the cursor names is
 * refused outright — the tool does not strand a card in its own plan to tidy its board.
 */
function buildStepRepairCandidate({ stored, parsed, core, currentStep }) {
  const actions = [];
  const withheld = [];
  const seen = new Set();
  const kept = [];
  /** kept[i] was stored[keptFrom[i]] - the index map a shortened list needs to keep the cursor honest. */
  const keptFrom = [];
  for (let origin = 0; origin < stored.length; origin += 1) {
    const row = stored[origin];
    const name = (row?.name ?? "").trim();
    const justified = core.isStepDuplicateJustified(row);
    if (!justified && seen.has(name)) {
      if (TERMINAL_STEP_STATUSES.has(row?.status)) {
        actions.push(`dropped unjustified duplicate "${shortName(name)}" (${row.status})`);
        continue;
      }
      withheld.push(`duplicate-retains-live-status "${shortName(name)}" (${row?.status})`);
    }
    if (!justified) seen.add(name);
    kept.push(row);
    keptFrom.push(origin);
  }

  /*
  FNXC:StepNameIntegrity 2026-11-20-23:46 (RUFU-625, review F-1):
  `currentStep` is a position in the list this repair shortens, so the pointer is either remapped onto the
  row it named or the repair is refused. Patching only `{ steps }` used to leave a cursor past the end of
  the shorter list, which the next `updateStep` answers with `Step N out of range`.
  */
  let nextCurrentStep;
  if (Number.isInteger(currentStep) && currentStep >= 0) {
    const moved = keptFrom.indexOf(currentStep);
    if (moved === -1) {
      return {
        candidate: null,
        currentStep: undefined,
        actions: [],
        withheld: [
          ...withheld,
          `current-step-pointer-dangling (currentStep ${currentStep} names a row this repair would remove)`,
        ],
        changed: false,
      };
    }
    if (moved !== currentStep) nextCurrentStep = moved;
  }

  const canonicalSlots = kept.filter((row) => !core.hasStepDuplicateProvenance(row));
  const positionalMapExact = canonicalSlots.length === parsed.length;
  let repaired = kept;
  if (canonicalSlots.some((row) => core.classifyStepName(row.name) !== undefined)) {
    if (!positionalMapExact) {
      withheld.push(
        `stub-name-repair-unavailable (${canonicalSlots.length} canonical rows vs ${parsed.length} parsed headings)`,
      );
    } else {
      let slot = -1;
      repaired = kept.map((row) => {
        if (core.hasStepDuplicateProvenance(row)) return row;
        slot += 1;
        if (core.classifyStepName(row.name) === undefined) return row;
        const canonicalName = (parsed[slot]?.name ?? "").trim();
        if (core.classifyStepName(canonicalName) !== undefined) {
          withheld.push(`canonical-name-unavailable at position ${slot}`);
          return row;
        }
        actions.push(`restored step ${slot} name from PROMPT.md ("${shortName(canonicalName)}")`);
        return { ...row, name: canonicalName };
      });
    }
  }

  const changed = repaired.length !== stored.length || repaired.some((row, index) => row !== stored[index]);
  return { candidate: changed ? repaired : null, currentStep: nextCurrentStep, actions, withheld, changed };
}

/** Apply one card's repair through the guarded store path, then prove the authoritative row moved. */
async function applyCardRepair({ store, core, taskId, candidate, actions, currentStep }) {
  const check = core.auditStepListIntegrity(candidate, await store.readTaskForMove(taskId).then((row) => row?.steps ?? []));
  if (check.introduced.length > 0) {
    return {
      outcome: "refused-by-guard",
      detail: core.describeStepIntegrityViolations(check.introduced),
      actions,
    };
  }
  await store.updateTask(taskId, {
    steps: candidate,
    ...(currentStep === undefined ? {} : { currentStep }),
  });
  const after = await store.readTaskForMove(taskId);
  const afterSteps = Array.isArray(after?.steps) ? after.steps : [];
  if (afterSteps.length !== candidate.length) {
    // The guarded persist DROPS a steps field it refuses; only a read-back can tell a write from a refusal.
    return { outcome: "write-refused-by-store", detail: "authoritative row unchanged after updateTask", actions };
  }
  if (currentStep !== undefined && after?.currentStep !== currentStep) {
    return {
      outcome: "write-refused-by-store",
      detail: `steps landed but currentStep stayed ${after?.currentStep}, not the remapped ${currentStep}`,
      actions,
    };
  }
  return {
    outcome: "repaired",
    detail: `${afterSteps.length} rows${currentStep === undefined ? "" : `, currentStep ${currentStep}`}`,
    actions,
  };
}

function summarize(cards) {
  const byStatus = {};
  for (const card of cards) byStatus[card.status] = (byStatus[card.status] ?? 0) + 1;
  return {
    scanned: cards.length,
    byStatus,
    drifted: cards.filter((card) => card.status === "drift").length,
    remnantRows: cards.reduce((sum, card) => sum + (card.remnants?.length ?? 0), 0),
    untrippableRows: cards.reduce((sum, card) => sum + (card.untrippable?.length ?? 0), 0),
    unmarkedDuplicateRows: cards.reduce((sum, card) => sum + (card.unmarkedDuplicates?.length ?? 0), 0),
    verificationWaveRows: cards.reduce((sum, card) => sum + (card.verificationWaveRows ?? 0), 0),
    surplusRows: cards.reduce((sum, card) => sum + Math.max(0, card.surplus ?? 0), 0),
    unparsed: byStatus.unparsed ?? 0,
    promptUnavailable: byStatus["prompt-unavailable"] ?? 0,
    parserRejected: byStatus["parser-rejected"] ?? 0,
    repaired: cards.filter((card) => card.repair?.outcome === "repaired").map((card) => card.taskId).sort(),
    withheld: cards
      .filter((card) => (card.repair?.withheld ?? []).length > 0)
      .map((card) => ({ taskId: card.taskId, withheld: card.repair.withheld }))
      .sort(byId),
  };
}

export async function auditStepDrift({ store, core, apply = false, card = null, readPromptText }) {
  const projectId = store.getAsyncLayer?.()?.projectId?.trim();
  if (!projectId) throw new Error("Exact project identity is required; refusing an ambiguous step-drift audit");
  if (typeof store.readTaskForMove !== "function") {
    // Falling back to getTask would silently audit a PROMPT.md-derived projection, and falling back to the
    // mirror would audit a copy the board does not read. Both would report a clean board that is not.
    throw new Error("Store exposes no raw authoritative task read (readTaskForMove); refusing to audit a projection");
  }
  const promptReader = readPromptText ?? (async (taskId) => {
    try {
      return await readFile(join(store.taskDir(taskId), "PROMPT.md"), "utf-8");
    } catch {
      return null;
    }
  });

  const ids = card ? [card] : (await collectLiveTaskIds(store)).ids;
  const cards = [];
  for (const taskId of ids) {
    const classified = await classifyCard({ store, core, taskId, readPromptText: promptReader });
    if (apply && classified.status === "drift") {
      if (classified.userPaused) {
        classified.repair = { outcome: "retained", withheld: ["user-paused"], actions: [] };
      } else {
        const row = await store.readTaskForMove(taskId);
        const stored = row?.steps ?? [];
        let parsed = [];
        try {
          parsed = await store.parseStepsFromPrompt(taskId);
        } catch {
          parsed = [];
        }
        const plan = buildStepRepairCandidate({ stored, parsed, core, currentStep: row?.currentStep });
        if (!plan.changed) {
          classified.repair = { outcome: "no-safe-repair", withheld: plan.withheld, actions: plan.actions };
        } else if (plan.actions.length > 0) {
          const result = await applyCardRepair({
            store,
            core,
            taskId,
            candidate: plan.candidate,
            actions: plan.actions,
            currentStep: plan.currentStep,
          });
          classified.repair = { ...result, withheld: plan.withheld };
          if (result.outcome === "repaired") {
            await store.logEntry(
              taskId,
              `[step-integrity] audit-step-drift repaired ${result.actions.length} step row(s): ${result.actions.join("; ")}`,
            );
          }
        } else {
          classified.repair = { outcome: "retained", withheld: plan.withheld, actions: [] };
        }
      }
    }
    cards.push(classified);
  }
  return { mode: apply ? "apply" : "report", projectId, cards: cards.sort(byId), totals: summarize(cards) };
}

function formatReport(report) {
  const lines = [];
  for (const card of report.cards) {
    const bits = [];
    if (card.remnants?.length) bits.push(`remnant names: ${card.remnants.map((f) => `${f.index}:"${shortName(f.name)}"`).join(", ")}`);
    if (card.untrippable?.length) bits.push(`non-round-trippable: ${card.untrippable.map((f) => `${f.index}:"${shortName(f.name)}"`).join(", ")}`);
    if (card.unmarkedDuplicates?.length) bits.push(`unmarked duplicates: ${card.unmarkedDuplicates.map((f) => `${f.index}:"${shortName(f.name)}"`).join(", ")}`);
    if (card.surplus > 0) bits.push(`${card.surplus} surplus row(s) over PROMPT.md (${card.storedCount} stored vs ${card.parsedCount ?? "none"} headings)`);
    if (card.nameMismatches > 0) bits.push(`${card.nameMismatches} name mismatch(es) vs PROMPT.md`);
    // A wave-occurrence line turns a clean verdict on an over-length list into something the operator can read.
    // Only printed for an otherwise-silent clean card, so a fleet report stays quiet about healthy work.
    if (card.status === "clean" && card.verificationWaveRows > 0) {
      bits.push(`${card.verificationWaveRows} remediation verification occurrence(s) justified by their code-owned gate name`);
    }
    if (card.detail) bits.push(card.detail);
    if (report.mode === "apply" && card.repair) bits.push(`repair: ${card.repair.outcome}${card.repair.detail ? ` (${card.repair.detail})` : ""}${card.repair.withheld?.length ? `; withheld: ${card.repair.withheld.join(", ")}` : ""}`);
    if (bits.length === 0 && card.status === "clean") continue;
    lines.push(`${card.taskId} [${card.status}]${card.column ? ` ${card.column}` : ""}: ${bits.join(" | ")}`);
  }
  const t = report.totals;
  lines.push(
    `scanned=${t.scanned} drifted=${t.drifted} unparsed=${t.unparsed} prompt-unavailable=${t.promptUnavailable} parser-rejected=${t.parserRejected} remnantRows=${t.remnantRows} nonRoundTrippableRows=${t.untrippableRows} unmarkedDuplicateRows=${t.unmarkedDuplicateRows} verificationWaveRows=${t.verificationWaveRows} surplusRows=${t.surplusRows}`,
  );
  if (report.mode === "apply") {
    lines.push(`repaired=${t.repaired.join(",") || "none"}`);
    for (const item of t.withheld) lines.push(`withheld ${item.taskId}: ${item.withheld.join(", ")}`);
  }
  return `${lines.join("\n")}\n`;
}

function parseArgs(argv) {
  let apply = false;
  let json = false;
  let card;
  let projectRoot;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--apply") apply = true;
    else if (arg === "--json") json = true;
    else if (arg === "--card") card = argv[++index];
    else if (arg === "--project-root") projectRoot = argv[++index];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!projectRoot) throw new Error("--project-root <exact-project-root> is required");
  if (card !== undefined && !String(card).trim()) throw new Error("--card requires a task id");
  return { apply, json, card: card ? String(card).trim() : null, projectRoot: resolve(projectRoot) };
}

export async function main(argv = process.argv.slice(2), openBackendFn = openBackend) {
  const { apply, json, card, projectRoot } = parseArgs(argv);
  const backend = await openBackendFn(projectRoot, { skipArchiveReintegrationOnInit: true });
  try {
    const report = await auditStepDrift({ store: backend.store, core: backend.core, apply, card });
    process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
    return report;
  } finally {
    await backend.shutdown();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    // A tool failure is the only non-zero exit: findings are the expected answer, not an error.
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
