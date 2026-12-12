import { isWorkspaceTask, type Task } from "../types.js";

export type MergeContentDescriptor =
  /*
  FNXC:ReviewInputBaseIdentity 2026-12-12-00:55 (RUFU-734):
  The singular diff states carry the base the fingerprint was measured against (`baseSha`) and the
  resolution rule that won (`baseProvenance`), both OPTIONAL: legacy producers and workspace members
  keep their exact shapes, and no consumer may branch on their absence (absence means unknown, never
  drift). The door records the base with the approval and compares fingerprints measured from it.
  */
  | { kind: "singular"; diff: { state: "fingerprint"; fingerprint: string; baseSha?: string; baseProvenance?: string } | { state: "empty"; baseSha?: string; baseProvenance?: string } | { state: "unavailable"; reason: string } }
  | { kind: "workspace"; repositories: { state: "captured"; fingerprints: Record<string, string>; inScopeModified: string[] } | { state: "unavailable"; reason: string } };

/** Distinguish the N-repository workspace proof from a single worktree diff. */
export function describeMergeContentShape(task: Pick<Task, "workspaceWorktrees">): MergeContentDescriptor["kind"] {
  return isWorkspaceTask(task) ? "workspace" : "singular";
}
