import {
  classifyStashTransportFailure,
  stashHttpJsonRequest,
  type StashHttpMethod,
} from "./memory-backend-stash.js";
import {
  asStashRequestRefusal,
  decideStashScopeAdoption,
  parseStashWorkspaceRows,
  type StashRequestRefusal,
  type StashWorkspaceCandidate,
} from "./stash-scope-discovery.js";

/*
FNXC:StashScopeProvision 2026-12-04-20:30 (operator request, same day):
`POST /api/v1/me/developer/activate` creates a workspace and its login-less scope user in one transaction
(stash's backend/services/workspace_service.py `create_workspace`) and is NOT idempotent: without
`workspace_id` it always creates another workspace, and scope-contract-for-integrators.md §2 records no
delete for the orphan. That makes it a provisioning act a human owns, which is why it sits in its own module,
separate from the read-only discovery, and why this module refuses to create when the label it was given is
already present (`not-provisioned`-style duplicate detection is contract step 4).

The second provisioning call in the contract — `POST /api/v1/me/developer/keys`, which mints a machine key —
is deliberately NOT implemented here. It returns a secret, and `stashApiKey` has no UI row
(settings-default-descriptions.test.tsx:805) and is refused by `fn settings set` (VALID_SETTINGS,
packages/cli/src/commands/settings.ts:18), so Fusion today has nowhere to persist a key it minted; a
credential created and then dropped into a response body is an unmanaged credential, which is worse than the
missing feature. The isolation the operator wants does not need it either: `activate` adds its creator as the
first explicit member in the same transaction (contract §3 "no cliff"), so the operator's own personal key
already carries a scope header. Minting per-project keys becomes correct when a key destination exists.
*/

export type StashScopeProvisionOutcome =
  | "created"
  /** The label already has a workspace: adopt it instead of creating a second, unrecoverable one. */
  | "already-provisioned"
  // Shared Stash request-failure vocabulary; see asStashRequestRefusal in stash-scope-discovery.ts.
  | StashRequestRefusal;

export interface StashScopeProvisionResult {
  outcome: StashScopeProvisionOutcome;
  scopeUserId?: string;
  workspaceId?: string;
  /** The workspace list that decided `already-provisioned`, so the UI can offer it for adoption. */
  candidates?: StashWorkspaceCandidate[];
}

export async function provisionStashScope(input: {
  baseUrl: string;
  apiKey: string;
  /** Project label for the new workspace (Stash sanitizes `[^a-zA-Z0-9_-]`). */
  label: string;
  request?: (
    baseUrl: string,
    apiKey: string,
    path: string,
    method: StashHttpMethod,
    payload?: unknown,
    scopeUserId?: string,
  ) => Promise<unknown>;
}): Promise<StashScopeProvisionResult> {
  if (!input.apiKey) return { outcome: "key-unresolved" };
  const label = input.label.trim();
  if (!label) return { outcome: "rejected-request" };
  const request = input.request ?? stashHttpJsonRequest;

  let listed: unknown;
  try {
    listed = await request(input.baseUrl, input.apiKey, "/api/v1/me/workspaces", "GET", undefined, undefined);
  } catch (err) {
    return { outcome: asStashRequestRefusal(classifyStashTransportFailure(err, { scopeSent: false })) };
  }
  const { rows } = parseStashWorkspaceRows(listed);
  if (rows === null) return { outcome: "malformed" };
  const wanted = label.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase();
  if (rows.some((row) => row.name.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase() === wanted)) {
    return { outcome: "already-provisioned", candidates: rows };
  }

  let created: unknown;
  try {
    // Contract §2 step 1: body is `{"name": …}` with no `workspace_id`; `label` is not the field name.
    created = await request(
      input.baseUrl,
      input.apiKey,
      "/api/v1/me/developer/activate",
      "POST",
      { name: label },
      undefined,
    );
  } catch (err) {
    return { outcome: asStashRequestRefusal(classifyStashTransportFailure(err, { scopeSent: false })) };
  }
  if (!created || typeof created !== "object") return { outcome: "malformed" };
  const row = created as Record<string, unknown>;
  const scopeUserId = typeof row.scope_user_id === "string" ? row.scope_user_id.trim() : "";
  if (!scopeUserId) return { outcome: "malformed" };
  const workspaceId = typeof row.id === "string" ? row.id : undefined;
  return { outcome: "created", scopeUserId, workspaceId };
}

/** Re-export so a caller that provisioned can reuse the same adoption decision as the discovery path. */
export { decideStashScopeAdoption };
