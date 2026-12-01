import {
  evaluateBoardHealth,
  renderBoardHealthReceipt,
  type BoardHealthAssessment,
} from "@fusion/core";
import { collectBoardHealthSnapshot, type BoardHealthStore } from "@fusion/engine";
import {
  asLocalProjectContext,
  closeProjectStore,
  createLocalStore,
  resolveProject,
  type ProjectContext,
} from "../project-context.js";

/*
FNXC:BoardHealthVerdict 2026-12-01-03:40 (RUFU-578):
`fn board health` — the operator/CI surface for the read. It prints the SHARED receipt verbatim, one line
per floor plus the not-checked lines, and never writes prose of its own: the incident was a single word
that meant both "no wedge detected" and "the board is progressing", so a second sentence composed here
would be a second place for that ambiguity to live.

THE EXIT-CODE LADDER. `0` is reserved for `BOARD MOVING` — the only verdict that claims the board is
running — because the card requires exit 0 for the good verdict and for nothing else. `BOARD QUIET` is
therefore NONZERO on purpose (3): it is not a breach and shares no rank with one, but it is the exact
state the reported read used to print `OK` for, and a scheduled check that stayed green through it would
repeat the defect in a new uniform. The remaining codes separate the two states an operator treats
differently: 1 = work is due (ACTION DUE), 2 = the read could not say (BOARD UNKNOWN), 3 = nothing
completed in the window (BOARD QUIET).
*/
export const BOARD_HEALTH_EXIT_CODES = {
  "BOARD MOVING": 0,
  "ACTION DUE": 1,
  "BOARD UNKNOWN": 2,
  "BOARD QUIET": 3,
} as const;

export interface BoardHealthOptions {
  projectName?: string;
  /** Window for the movement floor, in minutes. Omitted → the half-hour the reported receipt used. */
  windowMinutes?: number;
  json?: boolean;
  /*
  FNXC:BoardHealthVerdict 2026-12-01-03:40 (RUFU-578):
  Test seam only — production resolves the project store. The collector's own narrow `BoardHealthStore`
  interface is what this accepts, so a fake implements three methods instead of a whole `TaskStore`.
  */
  store?: BoardHealthStore;
}

/** Renders the assessment exactly as the authority worded it: headline, one line per floor, then notes. */
export function renderAssessment(assessment: BoardHealthAssessment): string {
  return renderBoardHealthReceipt(assessment).join("\n");
}

export function boardHealthExitCode(assessment: BoardHealthAssessment): number {
  return BOARD_HEALTH_EXIT_CODES[assessment.verdict];
}

export async function runBoardHealth(options: BoardHealthOptions = {}): Promise<number> {
  let context: ProjectContext | undefined;
  try {
    let store = options.store;
    if (!store) {
      try {
        context = await resolveProject(options.projectName);
      } catch {
        const local = await createLocalStore(process.cwd());
        context = asLocalProjectContext(local);
      }
      store = context.store;
    }

    const snapshot = await collectBoardHealthSnapshot({
      store,
      ...(options.windowMinutes ? { windowMs: options.windowMinutes * 60_000 } : {}),
    });
    const assessment = evaluateBoardHealth(snapshot);

    if (options.json) {
      console.log(JSON.stringify({
        verdict: assessment.verdict,
        windowMs: assessment.windowMs,
        floors: assessment.floors,
        breachedFloors: assessment.breachedFloors,
        notChecked: assessment.notChecked,
        notes: assessment.notes,
        exitCode: boardHealthExitCode(assessment),
      }));
    } else {
      console.log(renderAssessment(assessment));
    }

    return boardHealthExitCode(assessment);
  } catch (error) {
    console.error(`board health check failed: ${error instanceof Error ? error.message : String(error)}`);
    /* A check that could not run must not look like a check that passed. */
    return 2;
  } finally {
    /*
    Only a context THIS function opened is closed. Closing an injected store would hand a caller's store
    back to it closed, and the FN-7739 handle-leak class this guard exists for is about the store the
    command resolved for itself.
    */
    if (context) await closeProjectStore(context);
  }
}
