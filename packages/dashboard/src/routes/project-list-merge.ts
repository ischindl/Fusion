/*
FNXC:ProjectListDedupe 2026-12-11-20:10 (RUFU-1429):
`GET /api/projects/across-nodes` used to answer `[...localProjects, ...remoteProjects]`, so a project
reported by more than one node appeared once per reporter. Measured on the operator's host
2026-12-11: the Project Dashboard header read TOTAL 52 over a 26-project registry because the online
remote node `workhorse-01` reports the SAME project ids (shared central registry) — every project
rendered twice in the overview grid and the header selector, once plain and once tagged
`workhorse-01 -> <path>`. The registry and `GET /api/projects` never duplicated (verified: 26 rows,
26 distinct ids, 0 duplicate paths); the duplication was created by this merge.

THE INVARIANT: N registered projects render N entries, regardless of how many nodes report them.
Identity is the project `id` — the remote node's report carries the same id when it mirrors this
registry, and a genuinely separate installation's project has its own id and is never folded.
PREFERENCE: the local (this-node) row wins; the remote report contributes availability, not a row.
NO INFORMATION LOSS: a folded report's (node, path) availability is appended to the surviving row's
`nodeMappings`, so the dashboard's node chips and the "All Nodes" filter keep matching the project —
a dedupe that silently matched nothing after folding would be a regression, not a fix.

The `nodeMappings` key is emitted ONLY when the surviving row's availability differs from what the
client's own fallback (`normalizeNodeMappings` in app/hooks/useProjects.ts, derived from the row's
`nodeId` + `path`) would produce. A single-source row stays byte-identical to the pre-fix payload;
the client derives the same single mapping from the fallback, so emitting it would be noise.
*/

/**
 * Wire shape of one node's availability for a project. Mirrors `ProjectNodeAvailability` in
 * `packages/dashboard/app/api/projects/projects.ts`; the server emits plain JSON, the client
 * normalizes it into its own type.
 */
export interface ProjectNodeAvailabilityWire {
  nodeId: string;
  nodeName?: string;
  path: string;
  available: boolean;
}

/** The fields the merge reads off a local (this-node) registry row. */
export interface LocalProjectMergeRow {
  id: string;
  path: string;
  nodeId?: string | null;
}

/** The fields the merge reads off a remote node's report of a project. */
export interface RemoteProjectMergeRow {
  id: string;
  path: string;
  nodeId: string;
  _sourceNodeName?: string;
}

/**
 * A surviving entry: a local row (possibly carrying folded `nodeMappings`) or a remote-only row.
 * Generic parameters keep every field of the original rows — the merge spreads them, it never
 * projects them down to the identity fields.
 */
export type MergedProjectRow<TLocal, TRemote> =
  | (TLocal & { nodeMappings?: ProjectNodeAvailabilityWire[] })
  | TRemote;

interface FoldState<TLocal, TRemote> {
  row: TLocal | TRemote;
  mappings: ProjectNodeAvailabilityWire[];
}

/**
 * What the client's `normalizeNodeMappings` fallback derives for a row that carries no
 * `nodeMappings`: one availability from the row's own `nodeId` + `path`, or nothing. Comparing the
 * folded mappings against this is what keeps single-source rows byte-identical to the pre-fix
 * payload while still emitting the key whenever folding changed the answer.
 */
function clientFallbackMappings(row: Partial<LocalProjectMergeRow>): ProjectNodeAvailabilityWire[] {
  if (row.nodeId && row.path) {
    return [{ nodeId: row.nodeId, path: row.path, available: true }];
  }
  return [];
}

function sameAvailability(
  a: ProjectNodeAvailabilityWire[],
  b: ProjectNodeAvailabilityWire[],
): boolean {
  return a.length === b.length && a.every((mapping, index) =>
    mapping.nodeId === b[index].nodeId && mapping.path === b[index].path,
  );
}

/**
 * Merge local and remote project reports into one entry per project identity.
 *
 * Order is preserved: local rows first in registry order, then remote-only rows in report order —
 * the same order the naive concatenation produced, minus the duplicates.
 */
export function mergeProjectListAcrossNodes<
  TLocal extends LocalProjectMergeRow,
  TRemote extends RemoteProjectMergeRow,
>(
  localProjects: readonly TLocal[],
  remoteProjects: readonly TRemote[],
): Array<MergedProjectRow<TLocal, TRemote>> {
  const merged: Array<MergedProjectRow<TLocal, TRemote>> = [];
  const folds = new Map<string, FoldState<TLocal, TRemote>>();

  const addAvailability = (
    state: FoldState<TLocal, TRemote>,
    availability: ProjectNodeAvailabilityWire,
  ): void => {
    // The same (node, path) reported twice is one availability, not two: a node whose own id and
    // path match the surviving row's assignment must not inflate the folded mappings.
    const alreadyPresent = state.mappings.some(
      (existing) => existing.nodeId === availability.nodeId && existing.path === availability.path,
    );
    if (!alreadyPresent) state.mappings.push(availability);
  };

  for (const project of localProjects) {
    const state: FoldState<TLocal, TRemote> = { row: { ...project }, mappings: [] };
    // The row's own node assignment is an availability, derived exactly as the client's
    // normalizeNodeMappings fallback derives it: nodeId + path, available.
    if (project.nodeId && project.path) {
      addAvailability(state, { nodeId: project.nodeId, path: project.path, available: true });
    }
    folds.set(project.id, state);
    merged.push(state.row as MergedProjectRow<TLocal, TRemote>);
  }

  for (const remote of remoteProjects) {
    const availability: ProjectNodeAvailabilityWire = {
      nodeId: remote.nodeId,
      nodeName: remote._sourceNodeName,
      path: remote.path,
      available: true,
    };
    const state = folds.get(remote.id);
    if (state) {
      // Same project reported by a node that already has an entry: the row is dropped, its
      // availability is folded into the survivor. This is the workhorse-01 mirror case.
      addAvailability(state, availability);
      continue;
    }
    // Remote-only project (a separate installation's registry): it survives as its own entry.
    const remoteState: FoldState<TLocal, TRemote> = { row: { ...remote }, mappings: [] };
    addAvailability(remoteState, availability);
    folds.set(remote.id, remoteState);
    merged.push(remoteState.row as MergedProjectRow<TLocal, TRemote>);
  }

  for (const state of folds.values()) {
    if (!sameAvailability(state.mappings, clientFallbackMappings(state.row))) {
      (state.row as TLocal & { nodeMappings?: ProjectNodeAvailabilityWire[] }).nodeMappings = state.mappings;
    }
  }

  return merged;
}