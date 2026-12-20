/*
 * FNXC:DeployHandoffReply 2026-11-29-15:40:
 * The deploy-handoff channel (docs/deploy-handoff.md) declared two hard rules about the shape of an
 * answer and no writer produced either field: measured 2026-11-29, `grep -c freeze` over the live log
 * was 0 while at least five DEPLOY answers existed, and the record that really closed a deploy
 * (D-0014K2) carried its figures as free text inside `notes:`. The strongest evidence in an
 * append-only channel was a sentence a human had to trust, so this module is the grammar that makes
 * the rule checkable at the one place it can be checked.
 *
 * Requirements encoded here, each traceable to docs/deploy-handoff.md:
 * * An answer is a `DEPLOYER -> CEO` record whose `state:` is one of a CLOSED set. `CLAIMED` is a lock
 *   rather than a verdict (D-0017K legitimately carries `measured-at-claim:`), `VOID` is a retraction,
 *   a record with no `state:` is protocol bookkeeping (D-ROT-001), and every `CEO -> DEPLOYER`,
 *   `TICK -> DEPLOYER`, `OPERATOR -> DEPLOYER` and `COLLECTOR -> DEPLOYER` row is somebody else's
 *   authorship. The population is a closed allowlist, never a negation, so a new state defaults to
 *   "not an answer" instead of silently inheriting the guard.
 * * `freeze:` is required only for `action: DEPLOY`. A MEASURE-ONLY answer (D-0001R) observes the
 *   production state without ever freezing the engine, so requiring a boundary from it would demand a
 *   number that does not exist.
 * * An unobservable boundary is NAMED, never invented. RUFU-372's honest-absence rule and the
 *   lane-legs invariant both say an absent measurement must report as absent; here a fabricated ISO
 *   instant would be worse than the silence it replaced, because the channel is append-only and the
 *   forgery could never be repaired.
 * * The three non-instant `cleared` values never collapse into one another. `NONE` means the release
 *   could not be verified and the marker is still live; `already-unfrozen` means the setting was
 *   already false when the owner looked; `ABSENT:cleared-before-reply` means the marker was gone
 *   before the answer was composed, which is the ORDINARY closing path since the freeze owner removes
 *   it on every release. One value for all three is how a guard stops being evidence.
 * * History cannot be repaired, so records written before this change are `legacy`, not errors. An
 *   unconditional rule over an append-only log is permanently red and therefore blind, which is the
 *   exact failure this repo's quarantine rule names.
 * * No record may be dropped silently. Headers occur in three spellings (the classic id-instant-
 *   direction-verb row, an em-dash variant with no direction, and one with no full instant); a header
 *   that yields no direction is `header-unparseable` and one with no instant is `undated`, each
 *   counted and reported, never skipped in silence, because `--since` cannot place either side of the
 *   epoch.
 */

/**
 * Legacy epoch: records with a header instant before this instant are history, not drift. The instant
 * is the `date -u` reading at the moment this rule shipped, not a rounded guess, because the bound is
 * what decides whether a real record on the live channel is counted as a violation.
 */
export const ANSWER_FORMAT_EPOCH = "2026-11-29T16:04:14Z";

/*
FNXC:DeployHandoffReply 2026-12-20-13:14:
The delivery-predicate epoch (RUFU-1306). The reply block stopped composing equality verdicts and now
composes an ancestry containment verdict, so the checker gains target rules that judge only records at
or after the later of the caller's --since and this instant. Pre-epoch history is never re-judged:
ANSWER_FORMAT_EPOCH keeps gating the answer-field rules unchanged, and the new rules get their own
floor so an old record cannot turn red because a new rule exists.
*/
export const TARGET_PREDICATE_EPOCH = "2026-12-20T12:58:27Z";

/*
FNXC:DeployHandoffReply 2026-12-20-13:14:
Absence codes the delivery-predicate writer can honestly name (RUFU-1306). The block refuses composition
when a target or the predicate leaf is missing and names the repo/git/predicate boundary when a
measurement cannot run. The checker accepts exactly these codes in every ABSENT boundary slot, so a
refusal fallback is protocol-valid instead of an invented-code violation.
*/
export const DELIVERY_ABSENCE_CODES = Object.freeze([
  "target-unresolvable",
  "prod-repo-missing",
  "git-unavailable",
  "predicate-unavailable",
]);

/*
FNXC:DeployHandoffReply 2026-12-20-13:14:
The containment verdict vocabulary the reply block composes (RUFU-1306): ANO when the integration ref
contains the target, NE when it provably lags. A verdict without one of these two words is not a
containment verdict and the target-comparison rules treat the figure as carrying none.
*/
export const CONTAINMENT_VERDICTS = Object.freeze(["ANO", "NE"]);

/** Direction that authors an answer. Every other direction is another actor's record. */
export const ANSWER_DIRECTION = { from: "DEPLOYER", to: "CEO" };

/**
 * Closed answer population. A `state:` value outside this list is not an answer, and a value inside it
 * is an answer only when the direction is DEPLOYER -> CEO.
 */
export const ANSWER_STATES = Object.freeze([
  "DEPLOYED",
  "MEASURED",
  "REFUSED",
  "HELD",
  "CLOSED",
  "CLOSED-CONFIRMED",
  "ALREADY-CURRENT",
  "STAGED-WAITING",
  "SUPERSEDED",
]);

/** States that look like answers and are deliberately not: a lock and a retraction. */
export const NON_ANSWER_STATES = Object.freeze(["CLAIMED", "VOID"]);

/** Only this action makes the freeze window a required field of the answer. */
export const FREEZE_REQUIRED_ACTION = "DEPLOY";

/** Insurance bound the freeze owner enforces (FREEZE_TTL_S of RUFU-1187); `stale=yes` past it. */
export const FREEZE_TTL_S = 2700;

/**
 * Closed vocabulary for a boundary the writer could not observe. No code may be invented at a call site.
 *
 * FNXC:DeployHandoffEvidence 2026-11-29-16:40:
 * The block refuses to compose fields for a claim it cannot tie to this run (`dhr_refuse`), and the
 * protocol says a refusal is answered with a NAMED absence rather than a dropped answer - the deploy
 * may already have happened, and the channel's only record of it is this row. So the refusal reasons
 * are boundaries-absent facts too, and they had to be declared here or every writer-refused answer
 * would be reported as an invented code. The first three name the freeze owner's marker; the last
 * three name this writer's own refusal and are emitted only from dhr_compose_reply_fields.
 */
export const FREEZE_ABSENCE_CODES = Object.freeze([
  "marker-missing",
  "marker-unreadable",
  "marker-field-missing",
  "cleared-before-reply",
  "not-this-writer",
  "record-not-found",
  "claim-epoch-missing",
  "claim-expired",
]);

/** The documented key=value grammar of one answer `freeze:` line. */
export const FREEZE_KEYS = Object.freeze(["written", "cleared", "duration", "age", "stale", "via"]);

export const FREEZE_CLEARED_LITERALS = Object.freeze(["NONE", "already-unfrozen"]);

export const FREEZE_VIA_VALUES = Object.freeze(["enginePaused-settings", "expiry-tick"]);

/** Companion field that carries prose evidence for an absence. The name is pre-existing, not new. */
export const FREEZE_ABSENCE_EVIDENCE_KEY = "freeze-absence-evidence";

/**
 * The port the board must hold. The production default is the reserved :4040, and the figure that names
 * a listener on any other port is naming a different daemon. It is a parameter rather than a literal
 * because the only way to TEST the board figure is against a stub on a system-assigned port: nothing a
 * harness runs may bind, probe or kill :4040.
 *
 * FNXC:DeployHandoffReply 2026-11-29-17:18: (port-4040-allowlist) This is the checker's own
 * default-port constant plus prose about the reserved-port rule; the module never binds, probes, or
 * signals a port, so `check-no-kill-4040` has nothing here to refuse.
 */
export const BOARD_PORT = 4040;

/**
 * The six measurement figures, byte-verified against the live channel's own records (the wrapper
 * spells the first one `prod HEAD pred:` / `prod HEAD po:` on `D-0014K2R`, and a live record carries
 * its health sample as its own `health:` field rather than inside the `board:` line). `key` matches a
 * folded field key, `accept` is the honest predicate for that figure's value: a real measurement or an
 * `ABSENT:<code>` naming why it could not be measured. Renaming a key here would invalidate every
 * historical block for no operator gain, so the spellings are fixed.
 */
export const MEASURED_FIGURES = Object.freeze([
  {
    id: "M1",
    key: "prod HEAD",
    token: "prod HEAD",
    match: (foldedKey) => foldedKey === "prod head" || foldedKey.startsWith("prod head "),
    accept: (v) => /\b[0-9a-f]{40}\b/i.test(v),
  },
  {
    id: "M2",
    key: "build",
    token: "build:",
    match: (foldedKey) => foldedKey === "build",
    accept: (v) => v.includes("bin.js") && /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(v),
  },
  {
    id: "M3",
    key: "engine",
    token: "engine:",
    match: (foldedKey) => foldedKey === "engine",
    accept: (v) => /\b\d+\b/.test(v),
  },
  {
    id: "M4",
    key: "board",
    token: "board:",
    match: (foldedKey) => foldedKey === "board",
    accept: (v, haystack, ctx) =>
      v.includes(`:${ctx.boardPort}`) && /\b\d+\b/.test(v) && hasHealthSample(v, haystack),
  },
  {
    id: "M5",
    key: "oproti procesu",
    token: "oproti procesu:",
    match: (foldedKey) => foldedKey === "oproti procesu",
    // The writer's own verdict vocabulary is `cerstvy` (written with its Slovak accents) or
    // `STALE ...`. Matching the diacritic-folded value keeps the matcher from depending on the exact
    // accent bytes while still requiring the verdict to lead the field.
    accept: (v) => /^(?:STALE|cerstvy)\b/i.test(fold(v)),
  },
  {
    id: "M6",
    key: "cas merania",
    token: "cas merania:",
    match: (foldedKey) => foldedKey === "cas merania",
    accept: (v) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z?$/.test(v.trim()),
  },
]);

/**
 * A health sample exists either inline in the `board:` line (`/api/health status ok`, the template
 * spelling) or as its own `health:` field carrying `status: ok` (the spelling live records use).
 * Either shape proves the daemon answered; requiring the inline one would refuse a real measurement.
 */
function hasHealthSample(boardValue, haystack) {
  if (/\/api\/health/i.test(boardValue)) {
    return true;
  }
  return haystack.some(
    (f) => fold(f.key) === "health" && /\bstatus\D{0,3}ok\b/i.test(f.value),
  );
}

/** Figure a writer may state instead of measuring. Honest absence is still a stated value. */
export const ABSENT_PREFIX = "ABSENT:";

const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
// The same shape without the field anchors, for finding an instant anywhere inside a record's text.
// Derived from the single spelling above on purpose: an anchored regex used globally never matches
// inside a multi-line body (`^` and `$` only fire at the string edges), and a helper silently built
// that way reports every body as undated — which is how a body-dating fallback becomes an all-loud or
// an all-silent rule depending on which end of the anchor you forget.
const BODY_INSTANT_RE = new RegExp(INSTANT_RE.source.replace(/^\^/, "").replace(/\$$/, ""), "g");
const DIRECTION_RE = /^([A-Za-z][A-Za-z0-9_-]*)\s*(?:->|\u2192)\s*([A-Za-z][A-Za-z0-9_-]*)$/;
const HEADER_SEPARATOR = / (?:-|\u2014|\u2013) /;
const FIELD_RE = /^-\s*([^:]+?)\s*:\s*(.*)$/;
const NESTED_FIELD_RE = /^\s{2,}-\s*([^:]+?)\s*:\s*(.*)$/;
const ABSENCE_RE = /^ABSENT:([a-z0-9-]+)$/;

/** Strips Slovak diacritics so an accented value matches without retyping its bytes into a matcher. */
function fold(text) {
  return String(text)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

/** True for `<ISO>` or for `ABSENT:<code>` from the closed vocabulary; never for a plausible guess. */
function isInstant(value) {
  return INSTANT_RE.test(String(value).trim());
}

function absenceCode(value) {
  const match = ABSENCE_RE.exec(String(value).trim());
  if (!match) {
    return null;
  }
  // Both families are documented: the freeze owner's refusal codes and the delivery-predicate
  // writer's (RUFU-1306). A code from either family is a stated absence; anything else is invented.
  return [...FREEZE_ABSENCE_CODES, ...DELIVERY_ABSENCE_CODES].includes(match[1])
    ? match[1]
    : `unknown-code:${match[1]}`;
}

function toEpoch(value) {
  const ms = Date.parse(String(value).trim());
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

/**
 * Splits one channel file into records on `^## `. Text before the first header is the file's preamble
 * and is not a record; everything after is, even a header the parser cannot classify.
 */
export function splitRecords(text) {
  const lines = String(text).split(/\r?\n/);
  const records = [];
  let current = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^## /.test(line)) {
      if (current) {
        current.lines = lines.slice(current.startLine - 1, index);
        records.push(current);
      }
      current = { startLine: index + 1, header: line, rawHeader: line, lines: [] };
      continue;
    }
  }
  if (current) {
    current.lines = lines.slice(current.startLine - 1);
    records.push(current);
  }
  for (const record of records) {
    record.header = parseHeader(record.header);
    record.id = record.header.id;
    record.text = record.lines.join("\n");
    record.fields = parseFields(record.lines);
    record.measured = readMeasuredBlock(record.lines);
  }
  return records;
}

/**
 * Parses `## <id> - <ISO> - <FROM> -> <TO> - <VERB>` and its two degenerate spellings. Returns null
 * `instant` and null `direction` rather than guessing, because a guessed direction would put a
 * non-answer into the guard population and a guessed instant would move a record across the epoch.
 */
export function parseHeader(line) {
  const body = String(line).replace(/^##\s+/, "").trim();
  const segments = body.split(HEADER_SEPARATOR).map((s) => s.trim()).filter((s) => s !== "");
  const id = segments.length > 0 ? segments[0] : "";
  let instant = null;
  let direction = null;
  let directionIndex = -1;
  segments.forEach((segment, index) => {
    if (instant === null && INSTANT_RE.test(segment)) {
      instant = segment;
    }
    if (!direction && DIRECTION_RE.test(segment)) {
      const match = DIRECTION_RE.exec(segment);
      direction = { from: match[1], to: match[2] };
      directionIndex = index;
    }
  });
  const verb = directionIndex >= 0 && segments.length > directionIndex + 1
    ? segments.slice(directionIndex + 1).join(" - ")
    : null;
  return { id, instant, direction, verb, raw: body };
}

/**
 * The earliest full `YYYY-MM-DDTHH:MM:SSZ` instant anywhere in a record's own text, or null.
 *
 * Only one question justifies reading an instant out of a body rather than a header: whether this record
 * can be shown to predate the format epoch at all. It is never used to decide whether a field is
 * present, and a record that yields nothing here stays unprovable — which the scan then reports rather
 * than waves through as history.
 */
export function bodyInstantMs(text) {
  const matches = String(text).match(BODY_INSTANT_RE) || [];
  let earliest = null;
  for (const candidate of matches) {
    const ms = Date.parse(candidate);
    if (Number.isNaN(ms)) {
      continue;
    }
    if (earliest === null || ms < earliest) {
      earliest = ms;
    }
  }
  return earliest;
}

/** Every `- key: value` line of a record, nested (indented) lines included, in document order. */
export function parseFields(lines) {
  const fields = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const top = FIELD_RE.exec(line);
    if (top && !/^\s/.test(line)) {
      fields.push({ key: top[1].trim(), value: top[2].trim(), line, lineNo: index, nested: false });
      continue;
    }
    const nested = NESTED_FIELD_RE.exec(line);
    if (nested) {
      fields.push({ key: nested[1].trim(), value: nested[2].trim(), line, lineNo: index, nested: true });
    }
  }
  return fields;
}

/** The `measured:` block: every indented field after it, up to the next top-level field or header. */
export function readMeasuredBlock(lines) {
  let startAt = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (/^-\s*measured\s*:/i.test(lines[index])) {
      startAt = index;
      break;
    }
  }
  if (startAt === -1) {
    return { present: false, startAt: -1, fields: [] };
  }
  const fields = [];
  for (let index = startAt + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^## /.test(line)) {
      break;
    }
    if (/^-\s/.test(line)) {
      break;
    }
    const nested = NESTED_FIELD_RE.exec(line);
    if (nested) {
      fields.push({ key: nested[1].trim(), value: nested[2].trim(), line, lineNo: index });
    }
  }
  return { present: true, startAt, fields };
}

/**
 * Classifies one record. `answer` is the only class the reply guard checks; `other` is a well-formed
 * record that is not an answer, and `header-unparseable` / `undated` are the unclassifiable shapes the
 * report must count instead of dropping.
 */
export function classifyRecord(record) {
  const { direction, instant } = record.header;
  if (!direction) {
    return { kind: "header-unparseable", reason: "header names no `FROM -> TO` direction" };
  }
  if (!instant) {
    return { kind: "undated", reason: "header carries no full `YYYY-MM-DDTHH:MM:SSZ` instant" };
  }
  if (direction.from !== ANSWER_DIRECTION.from || direction.to !== ANSWER_DIRECTION.to) {
    return { kind: "other", reason: `direction ${direction.from} -> ${direction.to} is not an answer` };
  }
  const stateField = record.fields.find((f) => !f.nested && fold(f.key) === "state");
  if (!stateField) {
    return { kind: "other", reason: "a DEPLOYER -> CEO record with no `state:` is protocol bookkeeping" };
  }
  const state = stateField.value.trim().toUpperCase();
  if (NON_ANSWER_STATES.includes(state)) {
    return { kind: "other", reason: `state ${state} is a ${state === "CLAIMED" ? "lock" : "retraction"}, not a verdict` };
  }
  if (!ANSWER_STATES.includes(state)) {
    return { kind: "other", reason: `state ${state} is outside the closed answer population` };
  }
  const actionField = record.fields.find((f) => !f.nested && fold(f.key) === "action");
  const action = actionField ? actionField.value.trim().toUpperCase() : null;
  return { kind: "answer", state, action, requiresFreeze: action === FREEZE_REQUIRED_ACTION };
}

/**
 * Parses the one documented answer grammar:
 *
 *   - freeze: written=<ISO|ABSENT:<code>> cleared=<ISO|NONE|already-unfrozen|ABSENT:<code>>
 *     duration=<int|-> age=<int|-> stale=<yes|no> via=<enginePaused-settings|expiry-tick|ABSENT:<code>>
 *
 * Returns `{ ok, fields, violations }`. An unknown key, a missing key or an unparseable instant is a
 * violation, never a silent pass: the point of the field is that a reader need not trust prose, and a
 * parser that guesses restores exactly that. The three non-instant `cleared` values stay distinct.
 */
export function parseFreezeField(line) {
  const violations = [];
  const body = String(line).replace(/^\s*-\s*freeze\s*:\s*/, "").trim();
  if (body === "") {
    return { ok: false, fields: null, violations: ["freeze line is empty"] };
  }
  const fields = {};
  for (const token of body.split(/\s+/)) {
    if (token === "") {
      continue;
    }
    const eq = token.indexOf("=");
    if (eq === -1) {
      violations.push(`freeze token '${token}' is not key=value`);
      continue;
    }
    const key = token.slice(0, eq);
    const value = token.slice(eq + 1);
    if (!FREEZE_KEYS.includes(key)) {
      violations.push(`freeze key '${key}' is not documented`);
      continue;
    }
    if (key in fields) {
      violations.push(`freeze key '${key}' appears twice`);
      continue;
    }
    fields[key] = value;
  }
  for (const key of FREEZE_KEYS) {
    if (!(key in fields)) {
      violations.push(`freeze key '${key}' is missing`);
    }
  }
  if (violations.length > 0) {
    return { ok: false, fields: hasAny(fields) ? fields : null, violations };
  }

  const writtenAbsence = absenceCode(fields.written);
  const clearedAbsence = absenceCode(fields.cleared);
  if (!isInstant(fields.written) && writtenAbsence === null) {
    violations.push(`freeze written='${fields.written}' is neither an ISO instant nor ABSENT:<code>`);
  } else if (writtenAbsence && writtenAbsence.startsWith("unknown-code:")) {
    violations.push(`freeze written '${writtenAbsence}' names an undocumented absence code`);
  }
  if (
    !isInstant(fields.cleared) &&
    !FREEZE_CLEARED_LITERALS.includes(fields.cleared) &&
    clearedAbsence === null
  ) {
    violations.push(
      `freeze cleared='${fields.cleared}' is neither an ISO instant, NONE, already-unfrozen nor ABSENT:<code>`,
    );
  } else if (clearedAbsence && clearedAbsence.startsWith("unknown-code:")) {
    violations.push(`freeze cleared '${clearedAbsence}' names an undocumented absence code`);
  }
  const durationIsNumber = /^\d+$/.test(fields.duration);
  if (!durationIsNumber && fields.duration !== "-") {
    violations.push(`freeze duration='${fields.duration}' is not a non-negative integer or '-'`);
  }
  const ageIsNumber = /^\d+$/.test(fields.age);
  // `-` means "no age is claimed" and `NA` means "this writer could not observe the age" — the same
  // honesty as an ABSENT boundary. The improvised channel line the rule was derived from (`D-0019V`,
  // `age=NA · stale=no`) uses the second spelling, so the grammar names it rather than refusing a
  // record that is already being written.
  const ageIsUnclaimed = fields.age === "-" || fields.age === "NA";
  if (!ageIsNumber && !ageIsUnclaimed) {
    violations.push(`freeze age='${fields.age}' is not a non-negative integer, '-' or NA`);
  }
  if (fields.stale !== "yes" && fields.stale !== "no") {
    violations.push(`freeze stale='${fields.stale}' is not yes or no`);
  }
  if (
    !FREEZE_VIA_VALUES.includes(fields.via) &&
    absenceCode(fields.via) === null
  ) {
    violations.push(
      `freeze via='${fields.via}' is not ${FREEZE_VIA_VALUES.join(" or ")} or ABSENT:<code>`,
    );
  }

  // Consistency. A duration is only derivable from two instants; every open window instead carries
  // how long it has been open, which is the number the insurance bound actually compares against.
  const writtenInstant = isInstant(fields.written) ? toEpoch(fields.written) : null;
  const clearedInstant = isInstant(fields.cleared) ? toEpoch(fields.cleared) : null;
  if (writtenInstant !== null && clearedInstant !== null) {
    if (fields.duration === "-") {
      violations.push("freeze duration='-' cannot stand when both boundaries are instants");
    } else if (durationIsNumber) {
      const expected = clearedInstant - writtenInstant;
      if (Math.abs(Number(fields.duration) - expected) > 2) {
        violations.push(
          `freeze duration=${fields.duration} disagrees with its own boundaries (expected ${expected})`,
        );
      }
    }
    if (fields.stale !== "no") {
      violations.push("freeze stale must be 'no' once the window is closed by a measured instant");
    }
  }
  // The writer saw the window open and cannot report it closed: either the release was never
  // verified, somebody else ended it first, or the owner had already removed the marker before this
  // answer was composed (the ordinary closing path). Each of those says the same thing about the
  // numbers available: the window has an age and has no duration.
  const clearedShapeIsRecognized =
    FREEZE_CLEARED_LITERALS.includes(fields.cleared) ||
    (clearedAbsence !== null && !clearedAbsence.startsWith("unknown-code:"));
  if (writtenInstant !== null && clearedInstant === null && clearedShapeIsRecognized) {
    if (fields.duration !== "-") {
      violations.push(`freeze cleared='${fields.cleared}' states an open window, so duration must be '-'`);
    } else if (!ageIsNumber) {
      // An open window whose age the writer did not observe may say so, but it may not also claim the
      // window is inside the insurance bound: `stale=no` IS that claim.
      if (fields.stale !== "no" && ageIsUnclaimed) {
        violations.push(`freeze age='${fields.age}' names no observation, so the line must not claim stale='${fields.stale}'`);
      }
    } else {
      const expectedStale = Number(fields.age) > FREEZE_TTL_S ? "yes" : "no";
      if (fields.stale !== expectedStale) {
        violations.push(
          `freeze stale='${fields.stale}' disagrees with age=${fields.age} against the ${FREEZE_TTL_S}s bound (expected '${expectedStale}')`,
        );
      }
    }
  }
  if (writtenAbsence) {
    if (fields.duration !== "-" || fields.age !== "-") {
      violations.push("freeze written=ABSENT:* cannot carry a duration or an age it never observed");
    }
    if (fields.stale !== "no") {
      violations.push("freeze written=ABSENT:* has no window to be stale, so stale must be 'no'");
    }
  }
  return { ok: violations.length === 0, fields, violations };
}

function hasAny(object) {
  return Object.keys(object).length > 0;
}

/** The record's answer `freeze:` line, or null. Only the answer's own field counts, never prose. */
export function findFreezeLine(record) {
  return record.fields.find((f) => fold(f.key) === "freeze") ?? null;
}

/**
 * Checks the six measurement figures. A figure is satisfied by a real value or by
 * `ABSENT:<code>: an absent measurement has to be stated, not omitted. Block and top-level fields both
 * count, so a writer that nests its figures under `measured:` and one that emits them as record fields
 * are measured by the same rule.
 */
export function checkMeasuredFigures(record, { boardPort = BOARD_PORT } = {}) {
  const violations = [];
  if (!record.measured.present) {
    return ["missing measured block"];
  }
  const haystack = [...record.measured.fields, ...record.fields];
  const ctx = { boardPort };
  for (const figure of MEASURED_FIGURES) {
    const hits = haystack.filter((f) => figure.match(fold(f.key)));
    if (hits.length === 0) {
      violations.push(`missing measured figure ${figure.token}`);
      continue;
    }
    const ok = hits.some((f) => {
      if (absenceCode(f.value) !== null) {
        return true;
      }
      try {
        return figure.accept(f.value, haystack, ctx);
      } catch {
        return false;
      }
    });
    if (!ok) {
      violations.push(`measured figure ${figure.token} carries no value and names no absence`);
    }
  }
  return violations;
}

/** One record's findings as `{rule, detail}`; an empty array means the record satisfies the guide. */
export function checkAnswerRecord(record, { boardPort = BOARD_PORT } = {}) {
  const classification = classifyRecord(record);
  if (classification.kind !== "answer") {
    return { classification, findings: [] };
  }
  const findings = [];
  for (const detail of checkMeasuredFigures(record, { boardPort })) {
    findings.push({ rule: detail.startsWith("missing measured block") ? "missing measured block" : "measured figure", detail });
  }
  const freeze = findFreezeLine(record);
  if (!freeze) {
    if (classification.requiresFreeze) {
      findings.push({
        rule: "missing freeze",
        detail: `action ${classification.action} froze the engine but the answer names no freeze window`,
      });
    }
  } else {
    const parsed = parseFreezeField(freeze.line);
    for (const detail of parsed.violations) {
      findings.push({ rule: "freeze grammar", detail });
    }
  }
  return { classification, findings, freeze: freeze ? freeze.value : null };
}

/*
FNXC:DeployHandoffReply 2026-12-20-13:14:
The one target shape the delivery predicate accepts (RUFU-1306). Mirrors fdp_target_sha in
docs/deploy/fusion-delivery-predicate.sh byte for byte: trim, strip a leading main@, take the first
whitespace-delimited token, and accept only exactly 40 lowercase hex. Returns the candidate together
with its shape verdict so the checker and the writer can never disagree about what a target is — a
12-character abbreviation is a name the predicate cannot resolve, never a SHA.
*/
export function parseTargetSha(value) {
  let body = String(value ?? "").trim();
  if (body.startsWith("main@")) {
    body = body.slice("main@".length);
  }
  const candidate = body.split(/\s+/)[0] ?? "";
  return { candidate, ok: /^[0-9a-f]{40}$/.test(candidate) };
}

/* The figure haystack, identical to checkMeasuredFigures: nested measured: fields plus record fields. */
function figureHaystack(record) {
  return [...(record.measured?.fields ?? []), ...record.fields];
}

/*
FNXC:DeployHandoffReply 2026-12-20-13:14:
Rule target-sha-not-40 (RUFU-1306): any record that carries a target: field whose SHA is not exactly
40 lowercase hex. Applies to both directions — a request is a target author just as much as an answer
— so this check lives per record and the scan applies it to every record class, not only answers.
A record that carries no target field is not judged by this rule.
*/
export function checkTargetShape(record) {
  const targetField = record.fields.find((f) => !f.nested && fold(f.key) === "target");
  if (!targetField) {
    return [];
  }
  const { ok } = parseTargetSha(targetField.value);
  if (ok) {
    return [];
  }
  return [
    {
      rule: "target-sha-not-40",
      detail: `target ${JSON.stringify(targetField.value)} is not exactly 40 lowercase hex`,
    },
  ];
}

const CONTAINMENT_VERDICT_RE = /obsahuje target:\s*[0-9a-f]{40}\s+(ANO|NE)\b/;
const CONTAINMENT_ABSENCE_RE = /obsahuje target:\s*ABSENT:[a-z0-9-]+/;
const WHOLE_FIGURE_ABSENCE_RE = /^ABSENT:[a-z0-9-]+$/;

/*
FNXC:DeployHandoffReply 2026-12-20-13:14:
Rule target-comparison-equality / target-comparison-missing (RUFU-1306): a DEPLOY answer's prod HEAD
figure (any label spelling the measured-figure matcher accepts) must state the ancestry containment
verdict, never the old equality vocabulary. The rule reads the figure's value, never a new figure:
`zhoda s targetom` is target-comparison-equality; a value with no containment verdict and no named
absence at all is target-comparison-missing. A whole-figure ABSENT:<code> or an
`obsahuje target: ABSENT:<code>` parenthetical is an honest absence and satisfies the rule.
*/
export function checkDeliveryComparison(record, classification) {
  if (classification.kind !== "answer" || classification.action !== "DEPLOY") {
    return [];
  }
  const findings = [];
  // Nested measured: fields also appear in record.fields, so dedupe by line: one figure, one verdict.
  const seenLines = new Set();
  for (const field of figureHaystack(record)) {
    if (seenLines.has(field.lineNo)) {
      continue;
    }
    seenLines.add(field.lineNo);
    if (!MEASURED_FIGURES[0].match(fold(field.key))) {
      continue;
    }
    const value = field.value;
    if (/zhoda s targetom/i.test(value)) {
      findings.push({
        rule: "target-comparison-equality",
        detail: `prod HEAD figure states delivery with the equality vocabulary: ${value}`,
      });
      continue;
    }
    if (
      CONTAINMENT_VERDICT_RE.test(value) ||
      CONTAINMENT_ABSENCE_RE.test(value) ||
      WHOLE_FIGURE_ABSENCE_RE.test(value.trim())
    ) {
      continue;
    }
    findings.push({
      rule: "target-comparison-missing",
      detail: `prod HEAD figure carries no containment verdict and names no absence: ${value}`,
    });
  }
  return findings;
}

/* Every 40-hex target this record asserts ANOVA containment for, from any figure value. */
function containmentAssertions(record) {
  const targets = new Set();
  for (const field of figureHaystack(record)) {
    for (const match of field.value.matchAll(/obsahuje target:\s*([0-9a-f]{40})\s+ANO\b/g)) {
      targets.add(match[1]);
    }
  }
  return targets;
}

/*
FNXC:DeployHandoffReply 2026-12-20-13:14:
Rule re-request-after-contained (RUFU-1306): once a record asserts containment for a target, a later
record that re-opens the work for the same resolved 40-hex target contradicts it. Re-opening means
state OPEN or CLAIMED, or a request with action DEPLOY. The key is the resolved 40-hex target, never
the raw spelling: a malformed target is the target-sha-not-40 case, not a rule-3 key.
*/
function reopensWork(record) {
  const stateField = record.fields.find((f) => !f.nested && fold(f.key) === "state");
  const state = stateField ? stateField.value.trim().toUpperCase() : null;
  if (state === "OPEN" || state === "CLAIMED") {
    return true;
  }
  const actionField = record.fields.find((f) => !f.nested && fold(f.key) === "action");
  const action = actionField ? actionField.value.trim().toUpperCase() : null;
  const verb = String(record.header.verb ?? "").toUpperCase();
  return verb === "REQUEST" && action === "DEPLOY";
}

/* The closed set of target-rule ids, for the per-rule counts the report carries. */
const TARGET_RULE_IDS = [
  "target-sha-not-40",
  "target-comparison-equality",
  "target-comparison-missing",
  "re-request-after-contained",
];

function emptyCounts(path) {
  return {
    path,
    records: 0,
    answers: 0,
    withFreeze: 0,
    errors: 0,
    legacy: 0,
    legacyByOrder: 0,
    undated: 0,
    headerUnparseable: 0,
    other: 0,
  };
}

/**
 * Scans channel files for answer-shape violations. `since` defaults to ANSWER_FORMAT_EPOCH: history is
 * append-only and cannot be repaired, so pre-epoch records are counted as `legacy` and reported
 * nowhere else. Returns per-file counts plus a total and one finding per line, so a rotated archive
 * can never be skipped silently and legacy can never be mistaken for drift.
 *
 * The target rules (target-sha-not-40, target-comparison-equality, target-comparison-missing and
 * re-request-after-contained, RUFU-1306) carry their own floor: the later of `since` and
 * TARGET_PREDICATE_EPOCH. ANSWER_FORMAT_EPOCH keeps gating the answer-field rules unchanged, and the
 * report names both floors plus one count per target rule so a green run can show what it judged.
 */
export function scanChannelFiles(readFile, paths, { since = ANSWER_FORMAT_EPOCH, boardPort = BOARD_PORT } = {}) {
  const epochMs = Date.parse(since);
  const targetEpochMs = Date.parse(TARGET_PREDICATE_EPOCH);
  const ruleEpochMs = Number.isNaN(epochMs) ? targetEpochMs : Math.max(epochMs, targetEpochMs);
  const files = [];
  const findings = [];
  const total = emptyCounts("TOTAL");
  const ruleCounts = Object.fromEntries(TARGET_RULE_IDS.map((rule) => [rule, 0]));
  // Targets a post-floor record has asserted ANO containment for, in scan order across every file.
  // Rule 3 needs the whole population, so this map lives at scan scope, never per file.
  const containedTargets = new Set();
  for (const path of paths) {
    const counts = emptyCounts(path);
    files.push(counts);
    const reportFindings = (record, list) => {
      for (const finding of list) {
        counts.errors += 1;
        if (Object.hasOwn(ruleCounts, finding.rule)) {
          ruleCounts[finding.rule] += 1;
        }
        findings.push({
          path,
          recordId: record.id,
          line: record.startLine,
          rule: finding.rule,
          detail: finding.detail,
        });
      }
    };
    // The target rules judge only records at or after their own floor. Both the re-open check and the
    // containment assertion are post-floor, so pre-epoch history can neither trigger nor satisfy rule 3.
    const applyTargetRules = (record, classification, instantMs) => {
      if (Number.isNaN(instantMs) || instantMs < ruleEpochMs) {
        return;
      }
      reportFindings(record, checkTargetShape(record));
      reportFindings(record, checkDeliveryComparison(record, classification));
      const targetField = record.fields.find((f) => !f.nested && fold(f.key) === "target");
      if (targetField && reopensWork(record)) {
        const { candidate, ok } = parseTargetSha(targetField.value);
        if (ok && containedTargets.has(candidate)) {
          reportFindings(record, [
            {
              rule: "re-request-after-contained",
              detail: `record re-opens target ${candidate} after a containment ANO assertion`,
            },
          ]);
        }
      }
      for (const sha of containmentAssertions(record)) {
        containedTargets.add(sha);
      }
    };
    const records = splitRecords(readFile(path));
    // Protocol rule 1 makes this file append-only, so a record is never younger than what follows it.
    // That gives a bound for the records this grammar cannot date at all: the earliest instant carried
    // by any later record is an upper bound on this one. It is the only proof of age available to a
    // record whose header names no direction and whose body names no full instant, and without it those
    // records would be indistinguishable from drift forever — a checker that is always red is as blind
    // as one that never runs.
    const laterBound = new Array(records.length).fill(null);
    let runningBound = null;
    for (let index = records.length - 1; index >= 0; index -= 1) {
      laterBound[index] = runningBound;
      const own = records[index].header.instant
        ? Date.parse(records[index].header.instant)
        : bodyInstantMs(records[index].text);
      if (own !== null && !Number.isNaN(own) && (runningBound === null || own < runningBound)) {
        runningBound = own;
      }
    }
    for (const [index, record] of records.entries()) {
      counts.records += 1;
      const { classification, findings: recordFindings, freeze } = checkAnswerRecord(record, { boardPort });
      if (classification.kind === "header-unparseable" || classification.kind === "undated") {
        counts[classification.kind === "undated" ? "undated" : "headerUnparseable"] += 1;
        // A record this grammar cannot place in time is still a record, and skipping it is how a checker
        // agrees that an unreadable channel is a clean one. "History is not drift" needs proof of age,
        // and a header that names no direction or no instant cannot supply that proof, so the age is
        // taken from the earliest full instant the record body itself carries, and failing that from the
        // append-only bound above. A record with neither is reported outright.
        const own = bodyInstantMs(record.text);
        const bound = laterBound[index];
        const provenance = own !== null
          ? { ms: own, how: `its body is dated ${new Date(own).toISOString()}` }
          : bound !== null
            ? { ms: bound, how: `the earliest later record in this append-only file is dated ${new Date(bound).toISOString()}, so this one cannot be younger` }
            : null;
        if (provenance === null || Number.isNaN(epochMs) || provenance.ms >= epochMs) {
          counts.errors += 1;
          findings.push({
            path,
            recordId: record.id,
            line: record.startLine,
            rule: classification.kind,
            detail: `${classification.reason}; ${
              provenance === null
                ? "nothing in or after this record dates it before the format epoch, so it cannot be shown to be history"
                : `${provenance.how}, at or after the format epoch`
            }`,
          });
        } else {
          counts.legacyByOrder += 1;
        }
        continue;
      }
      const instantMs = Date.parse(record.header.instant);
      if (classification.kind === "other") {
        counts.other += 1;
        applyTargetRules(record, classification, instantMs);
        continue;
      }
      counts.answers += 1;
      if (freeze) {
        counts.withFreeze += 1;
      }
      if (!Number.isNaN(epochMs) && !Number.isNaN(instantMs) && instantMs < epochMs) {
        counts.legacy += 1;
        continue;
      }
      reportFindings(record, recordFindings);
      applyTargetRules(record, classification, instantMs);
    }
    for (const key of Object.keys(total)) {
      if (key === "path") {
        continue;
      }
      total[key] += counts[key];
    }
  }
  return {
    epoch: since,
    ruleEpoch: new Date(ruleEpochMs).toISOString(),
    targetPredicateEpoch: TARGET_PREDICATE_EPOCH,
    boardPort,
    files,
    total,
    findings,
    ruleCounts,
  };
}

export { isInstant, fold };
