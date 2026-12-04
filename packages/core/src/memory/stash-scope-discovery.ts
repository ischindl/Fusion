import {
  classifyStashTransportFailure,
  stashHttpJsonRequest,
  type StashHttpMethod,
  type StashReadOutcomeCode,
} from "./memory-backend-stash.js";

/*
FNXC:StashScopeDiscovery 2026-12-04-20:25 (operator request, same day):
Before this file the only way to learn a project's Stash scope was to run curl or `scripts/stash-provision.sh`
outside Fusion, read a UUID off the terminal, and type it into Settings → Memory — while Fusion already holds
both inputs the lookup needs (`stashUrl` and the resolved key). The operator named that gap directly:
"by sa mi celkom pacilo keby si to furion vedelo samo vytiahnut zo stash, ma url ma api key".

What this module deliberately does NOT do is the load-bearing part of its design: it never calls
`POST /api/v1/me/developer/activate`. That call is not idempotent — without `workspace_id` it always creates
a new workspace, and scope-contract-for-integrators.md §2 documents no delete for the orphan — so a
background read in a memory lane must not be able to mint an irreversible resource. Creation lives in
`stash-scope-provision.ts`, reached only from an explicit operator action. The structural guard in
`__tests__/stash-scope-discovery.test.ts` pins the absence of that call here rather than trusting this
sentence, because a later edit that "just adds a fallback activate" is exactly the change this line forbids.

Adoption is also never silent. This module only reports; the value reaches `stashScopeUserId` through the
normal settings write, so the operator sees what was adopted and the change lands in the settings revision
history. A guessed scope would be a hard 403 on every later memory request (contract §3, no fallback), so
ambiguity is reported as ambiguity and is never broken by picking the first row.
*/

export type StashScopeDiscoveryOutcome =
  | "adopted"
  | "ambiguous"
  | "not-provisioned"
  // Transport half: the shared Stash request-failure codes, reused verbatim so a discovery refusal and a
  // read refusal cannot disagree about what the same wire answer meant.
  | StashRequestRefusal;

/*
FNXC:StashScopeDiscovery 2026-12-04-21:32:
`classifyStashTransportFailure` answers the full `StashReadOutcomeCode` set, which also carries the
*read-result* verdicts `ok` and `no-match`. Those are not request failures — they are what a completed search
reported — so they must not appear in a vocabulary about a call that threw. The mapping below is total and
folds anything it cannot name into `unreachable`, which `memory-backend-stash.ts` already documents as "the
honest home for a cause Fusion cannot attribute". Folding silently in the other direction (widening these
unions to the whole code set) would let an `outcome: "ok"` reach an operator beside a request that failed.
*/
export const STASH_REQUEST_REFUSAL_CODES = [
  "key-unresolved",
  "refused-auth",
  "refused-scope",
  "rejected-request",
  "timeout",
  "no-connection",
  "unreachable",
  "malformed",
] as const;
export type StashRequestRefusal = (typeof STASH_REQUEST_REFUSAL_CODES)[number];

export function asStashRequestRefusal(code: StashReadOutcomeCode): StashRequestRefusal {
  return (STASH_REQUEST_REFUSAL_CODES as readonly string[]).includes(code)
    ? (code as StashRequestRefusal)
    : "unreachable";
}

export interface StashWorkspaceCandidate {
  /** The workspace row's own id — NOT what the scope header carries. Both are UUIDs, which is the trap. */
  workspaceId: string;
  name: string;
  /** The value that belongs in `stashScopeUserId`: the login-less scope user's id. */
  scopeUserId: string;
}

export interface StashScopeDiscovery {
  outcome: StashScopeDiscoveryOutcome;
  /** Set only for `outcome: "adopted"`. */
  scopeUserId?: string;
  /** Set for `ambiguous` (several workspaces) and `not-provisioned` (empty, so the UI can say why). */
  candidates?: StashWorkspaceCandidate[];
  /** Count of listed rows whose scope id is not a UUID — never their values. */
  skippedNonUuidCount?: number;
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Stash sanitizes a workspace name with `[^a-zA-Z0-9_-]` → `-` (workspace_service._NAME_CHARS). */
function stashWorkspaceNameShape(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase();
}

function readString(row: Record<string, unknown>, key: string): string {
  const raw = row[key];
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * Accept either the documented `{ workspaces: [...] }` envelope or a bare array.
 *
 * FNXC:StashScopeDiscovery 2026-12-04-20:25: the contract names `workspaces[]` for
 * `GET /api/v1/me/workspaces` (scope-contract-for-integrators.md §2 step 4), but the OpenAPI document
 * declares no response schema for that route, so the envelope is asserted, not assumed. The tri-state is
 * the point: `null` means "the body is not a workspace list at all" (an HTML gateway page, a proxy error),
 * and that must never collapse into an empty list — reporting `not-provisioned` for a body Fusion could not
 * read would send the operator off to provision a second, unrecoverable workspace on the strength of an
 * unreadable response.
 */
export function parseStashWorkspaceRows(body: unknown): {
  rows: StashWorkspaceCandidate[] | null;
  skippedNonUuidCount: number;
} {
  const listed = Array.isArray(body)
    ? body
    : body && typeof body === "object" && Array.isArray((body as { workspaces?: unknown[] }).workspaces)
      ? (body as { workspaces: unknown[] }).workspaces
      : null;
  if (!listed) return { rows: null, skippedNonUuidCount: 0 };
  const rows: StashWorkspaceCandidate[] = [];
  let skippedNonUuidCount = 0;
  for (const entry of listed) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const scopeUserId = readString(row, "scope_user_id");
    if (!scopeUserId) continue;
    // Stash's own CLI deletes legacy non-UUID scope values for the same reason: the backend hard-400s a
    // non-UUID header, so adopting one would break every memory request Fusion later makes.
    if (!UUID_SHAPE.test(scopeUserId)) {
      skippedNonUuidCount += 1;
      continue;
    }
    rows.push({
      workspaceId: readString(row, "id"),
      name: readString(row, "name"),
      scopeUserId,
    });
  }
  return { rows, skippedNonUuidCount };
}

export function decideStashScopeAdoption(
  rows: StashWorkspaceCandidate[],
  label: string | undefined,
  skippedNonUuidCount = 0,
): StashScopeDiscovery {
  // A non-zero skip count is carried on every outcome, including an adoption: "I used this row and ignored
  // one whose scope id the server would reject" is the sentence an operator needs before trusting the pick.
  const skipped = skippedNonUuidCount ? { skippedNonUuidCount } : {};
  if (rows.length === 0) return { outcome: "not-provisioned", candidates: [], ...skipped };
  if (rows.length === 1) return { outcome: "adopted", scopeUserId: rows[0].scopeUserId, ...skipped };
  const wanted = typeof label === "string" && label.trim() ? stashWorkspaceNameShape(label) : undefined;
  if (wanted) {
    const matches = rows.filter((row) => stashWorkspaceNameShape(row.name) === wanted);
    if (matches.length === 1) return { outcome: "adopted", scopeUserId: matches[0].scopeUserId, ...skipped };
  }
  return { outcome: "ambiguous", candidates: rows, ...skipped };
}

/**
 * Ask the configured Stash server which workspaces the configured key can act as, and report whether one of
 * them is unambiguously this project's scope. Sends no scope header — the list call is the caller's own
 * membership view, and a header naming a workspace is what §3 makes a hard 403.
 */
export async function discoverStashScopeUserId(input: {
  baseUrl: string;
  apiKey: string;
  /** Optional project label; resolves ambiguity when exactly one workspace carries it. */
  label?: string;
  /** Injectable transport (tests, and any caller that must not open a socket). */
  request?: (
    baseUrl: string,
    apiKey: string,
    path: string,
    method: StashHttpMethod,
    payload?: unknown,
    scopeUserId?: string,
  ) => Promise<unknown>;
}): Promise<StashScopeDiscovery> {
  if (!input.apiKey) return { outcome: "key-unresolved" };
  const request = input.request ?? stashHttpJsonRequest;
  let body: unknown;
  try {
    body = await request(input.baseUrl, input.apiKey, "/api/v1/me/workspaces", "GET", undefined, undefined);
  } catch (err) {
    return { outcome: asStashRequestRefusal(classifyStashTransportFailure(err, { scopeSent: false })) };
  }
  const { rows, skippedNonUuidCount } = parseStashWorkspaceRows(body);
  if (rows === null) return { outcome: "malformed" };
  return decideStashScopeAdoption(rows, input.label, skippedNonUuidCount);
}
