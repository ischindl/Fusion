import { posix } from "node:path";
/*
FNXC:TaskAdmission 2026-11-25-15:05 (RUFU-894):
The premise parser reads the section the planner authored, never a copy of the operator's words.
`## Plan Premises` is a known generated-plan section (`planner/spec-lock.ts`
`KNOWN_GENERATED_PLAN_SECTIONS`), and a generated spec repeats the operator's request verbatim inside the
fenced region `<!-- fusion-original-description:start -->` ... `:end -->`
(`tasks/original-description-region.ts`). An operator who pastes a plan-like document therefore puts a
second `## Plan Premises` heading ABOVE the authored one: measured on RUFU-679, whose intake block quoted
a document carrying two `- {"premise":...,"confidence":...,"verification":...}` bullets at line 60 while
the real section at line 90 held four valid `kind`/`path`/`literal` bullets. First-match section scanning
read only the intake copy and refused the card with `invalid-premise` forever, and the refusal was renewed
every pass because the card's own `text-absent` premises re-verified that the quoted defect was still
unrepaired. Masking is chosen over stripping because the region resolver's contract is to blank the fenced
bytes while preserving the document's line count, so the line number a refusal names is still the line an
operator finds in the file; stripping would collapse it and send the planner to the wrong line.
*/
import { maskGeneratedOriginalDescription } from "../tasks/original-description-region.js";

export const PLAN_PREMISE_KINDS = [
  "file-exists",
  "file-absent",
  "text-present",
  "text-absent",
] as const;

export type PlanPremiseKind = (typeof PLAN_PREMISE_KINDS)[number];

export type PlanPremise =
  | { kind: "file-exists" | "file-absent"; path: string }
  | { kind: "text-present" | "text-absent"; path: string; literal: string };

export type PlanPremisesParseResult =
  | { ok: true; premises: PlanPremise[] }
  | { ok: false; reason: "missing-section" | "empty-section" | "invalid-line" | "invalid-json" | "invalid-premise"; detail: string };

const HEADING = /^## Plan Premises\s*$/;
const NEXT_HEADING = /^##\s+/;
const BULLET = /^- (\{.*\})$/;
const FORBIDDEN_PATH_CHARACTERS = ["\0", "*", "?", "[", "]", "{", "}"] as const;

/*
FNXC:PlanPremiseAuthoring 2026-11-25-18:52 (RUFU-894):
One producer for the authoring rule, defined in the browser-safe leaf `plan-premises-rule.ts` and re-exported
here so its public location never moved. It cannot live beside the parser it describes: the prompt modules
that quote it are in the dashboard's browser bundle and this file imports `node:path`. See the leaf's own
note for the reachability chain and the RUFU-615 precedent.
*/
export { PLAN_PREMISES_BULLETS_ONLY_RULE } from "./plan-premises-rule.js";

/** The parse reasons that are contract violations - the release door refuses exactly these three. */
export const PLAN_PREMISES_CONTRACT_REASONS = ["invalid-line", "invalid-json", "invalid-premise"] as const;

export type PlanPremisesContractReason = (typeof PLAN_PREMISES_CONTRACT_REASONS)[number];

/**
 * The one question every gate asks the grammar: does this document's AUTHORED `## Plan Premises` section
 * carry a contract the release door will keep refusing? `null` means it does not, which includes the
 * vacuous cases on purpose - `missing-section` / `empty-section` release at the door (RUFU-727), so a
 * write-time gate that refused them would block every plan-less prompt write and fix nothing.
 *
 * FNXC:TaskAdmission 2026-11-25-15:05 (RUFU-894): the release gate, the planner-facing grammar detector,
 * and the publication integrity gate all reach the bullet grammar through `parsePlanPremises` and this
 * predicate, so no two of them can disagree about what a bullet is. The returned `detail` is the parser's
 * own verbatim sentence, naming the absolute line number, because the intake region is masked rather than
 * stripped inside `parsePlanPremises`.
 */
export function findPlanPremisesContractViolation(
  prompt: string,
): { reason: PlanPremisesContractReason; detail: string } | null {
  const parsed = parsePlanPremises(prompt);
  if (parsed.ok) return null;
  return (PLAN_PREMISES_CONTRACT_REASONS as readonly string[]).includes(parsed.reason)
    ? { reason: parsed.reason as PlanPremisesContractReason, detail: parsed.detail }
    : null;
}

/*
FNXC:PlanPremises 2026-09-13-04:01:
Plans expose a short closed set of atomic repository facts so release can reject stale assumptions without executing shell, regular expressions, JavaScript, or a model prompt. Parsing is deliberately strict: one JSON object per bullet, exact keys, and a project-relative non-glob path.
*/
function validRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\\")
    || FORBIDDEN_PATH_CHARACTERS.some((character) => value.includes(character))) return false;
  if (value.startsWith("/") || /^[A-Za-z]:\//.test(value)) return false;
  const normalized = posix.normalize(value);
  return normalized === value && normalized !== "." && !normalized.startsWith("../") && !value.split("/").includes("..");
}

function parsePremise(value: unknown): PlanPremise | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!PLAN_PREMISE_KINDS.includes(record.kind as PlanPremiseKind) || !validRelativePath(record.path)) return null;
  const kind = record.kind as PlanPremiseKind;
  const textKind = kind === "text-present" || kind === "text-absent";
  const expected = textKind ? ["kind", "literal", "path"] : ["kind", "path"];
  const keys = Object.keys(record).sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) return null;
  if (textKind) {
    if (typeof record.literal !== "string" || record.literal.length === 0) return null;
    return { kind, path: record.path, literal: record.literal };
  }
  return { kind, path: record.path };
}

/**
 * Parse the mandatory `## Plan Premises` section without interpreting its values.
 *
 * FNXC:TaskAdmission 2026-11-25-15:05 (RUFU-894): scanning runs on the intake-region-MASKED document, so
 * a `## Plan Premises` heading quoted inside the operator's verbatim request is invisible to it and the
 * first heading match IS the section the planner authored. Absent and empty sections stay VACUOUS - a
 * release, not a violation (RUFU-727); only `invalid-line` / `invalid-json` / `invalid-premise` are
 * contract violations, and every line number they name is absolute in the unmasked file.
 */
export function parsePlanPremises(prompt: string): PlanPremisesParseResult {
  // CRLF normalization comes first: the region resolver matches its markers against the exact bytes it is
  // handed, and a carriage return never changes the line count, so numbering stays true for CRLF too.
  const lines = maskGeneratedOriginalDescription(prompt.replace(/\r\n?/g, "\n")).split("\n");
  const headingIndex = lines.findIndex((line) => HEADING.test(line));
  if (headingIndex < 0) return { ok: false, reason: "missing-section", detail: "PROMPT.md is missing ## Plan Premises" };

  const premises: PlanPremise[] = [];
  let sawContent = false;
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (NEXT_HEADING.test(line)) break;
    if (line.trim() === "") continue;
    sawContent = true;
    const match = BULLET.exec(line);
    if (!match) return { ok: false, reason: "invalid-line", detail: `Plan Premises line ${index + 1} must be one JSON object bullet` };
    let decoded: unknown;
    try {
      decoded = JSON.parse(match[1]!);
    } catch {
      return { ok: false, reason: "invalid-json", detail: `Plan Premises line ${index + 1} is not valid JSON` };
    }
    const premise = parsePremise(decoded);
    if (!premise) return { ok: false, reason: "invalid-premise", detail: `Plan Premises line ${index + 1} is not an allowed atomic premise` };
    premises.push(premise);
  }
  if (!sawContent || premises.length === 0) return { ok: false, reason: "empty-section", detail: "## Plan Premises must contain at least one premise" };
  return { ok: true, premises };
}
