import { describe, expect, it } from "vitest";
import {
  STALL_PARK_NO_ATTEMPT_PARK_LIMIT,
  computeStallParkEpisode,
  evaluateStallParkReleaseAdmission,
  readStallParkReleaseEpisode,
  stallParkEpisodeSignature,
} from "../tasks/stall-park-release-episode.js";
import { STALL_PARK_EPISODE_METADATA_KEY, type StallParkReleaseEpisode } from "../types.js";

/*
FNXC:StallParkReleaseBound 2026-11-23-03:52 (RUFU-877):
The decision table of the stall-park release bound, asserted at the pure seam where it is authored. The
engine-side symptom (a re-park that survived zero merge cycles must now refuse its automatic release) is
asserted per guarded arm in `packages/engine/src/__tests__/stall-park-release-guard.test.ts`; this file
owns the arithmetic so a table change cannot pass the engine tests by accident.

The unit is PARKS, not releases: `noAttemptParkCount` counts parks of one episode that no merge attempt
separated. The names below state that unit on purpose.
*/

const CODE = "merge-blocker";
const REASON = "Merge blocked by a required pre-merge gate";
const T0 = Date.parse("2026-11-23T00:00:00.000Z");
const T1 = Date.parse("2026-11-23T01:00:00.000Z");
const T2 = Date.parse("2026-11-23T02:00:00.000Z");

/** Park once and return the episode the disposition would have written. */
function park(input?: {
  previous?: unknown;
  code?: string;
  reason?: string;
  episodeHasMergeAttempt?: boolean;
  now?: number;
}): StallParkReleaseEpisode {
  const patch = computeStallParkEpisode({
    previous: input?.previous,
    code: input?.code ?? CODE,
    reason: input?.reason ?? REASON,
    episodeHasMergeAttempt: input?.episodeHasMergeAttempt ?? false,
    now: input?.now ?? T0,
  });
  return patch[STALL_PARK_EPISODE_METADATA_KEY];
}

describe("computeStallParkEpisode - the park-time streak", () => {
  it("writes 1 for the first no-attempt park of an episode", () => {
    const episode = park({ previous: undefined, now: T0 });
    expect(episode.noAttemptParkCount).toBe(1);
    expect(episode.firstParkAt).toBe(new Date(T0).toISOString());
    expect(episode.lastParkAt).toBe(new Date(T0).toISOString());
    expect(episode.code).toBe(CODE);
  });

  it("writes 2 for a second no-attempt park of the same episode", () => {
    const first = park({ now: T0 });
    const second = park({ previous: first, now: T1 });
    expect(second.noAttemptParkCount).toBe(2);
    // Age of the streak is carried, not restamped: RUFU-350's rule that a re-write must not reset the clock.
    expect(second.firstParkAt).toBe(first.firstParkAt);
    expect(second.lastParkAt).toBe(new Date(T1).toISOString());
  });

  it("breaks the streak to 1 when a merge attempt ran since the last park", () => {
    const first = park({ now: T0 });
    const afterAttempt = park({ previous: first, episodeHasMergeAttempt: true, now: T1 });
    expect(afterAttempt.noAttemptParkCount).toBe(1);
    // The COUNT breaks but the episode identity does not: an attempt resetting the streak does not make
    // the card's stall episode younger, so firstParkAt survives a broken streak and is re-keyed only when
    // the signature changes.
    expect(afterAttempt.firstParkAt).toBe(first.firstParkAt);
    expect(afterAttempt.signature).toBe(first.signature);
  });

  it("restarts at 1 under a different signature and re-keys its clock", () => {
    const first = park({ now: T0 });
    const other = park({ previous: first, code: "completed-review-status-none", now: T1 });
    expect(other.noAttemptParkCount).toBe(1);
    expect(other.signature).not.toBe(first.signature);
    expect(other.firstParkAt).toBe(new Date(T1).toISOString());
    expect(other.code).toBe("completed-review-status-none");
  });

  it("restarts at 1 when only the reason changed", () => {
    const first = park({ now: T0 });
    const other = park({ previous: first, reason: `${REASON} (gate 'code-review')`, now: T1 });
    expect(other.noAttemptParkCount).toBe(1);
    expect(other.signature).not.toBe(first.signature);
  });

  it("degrades a malformed register to a first park rather than refusing the write", () => {
    const episode = park({ previous: { signature: "x", noAttemptParkCount: "many" }, now: T0 });
    expect(episode.noAttemptParkCount).toBe(1);
  });

  it("returns exactly one key, so unrelated sourceMetadata provenance survives", () => {
    expect(Object.keys(computeStallParkEpisode({
      previous: undefined, code: CODE, reason: REASON, episodeHasMergeAttempt: false, now: T0,
    }))).toEqual([STALL_PARK_EPISODE_METADATA_KEY]);
  });

  it("stores a digest, never the stall prose it was derived from", () => {
    const episode = park({ reason: "Merge blocked: an extremely long blocker sentence about gate 'code-review'" });
    expect(episode.signature).toMatch(/^[0-9a-f]{16}$/);
    expect(episode.signature).toBe(stallParkEpisodeSignature(CODE, "Merge blocked: an extremely long blocker sentence about gate 'code-review'"));
    expect(JSON.stringify(episode)).not.toContain("blocker sentence");
  });

  it("is deterministic for one pair and distinct across pairs", () => {
    expect(stallParkEpisodeSignature(CODE, REASON)).toBe(stallParkEpisodeSignature(CODE, REASON));
    expect(stallParkEpisodeSignature(CODE, REASON)).not.toBe(stallParkEpisodeSignature(`${CODE}2`, REASON));
  });
});

describe("readStallParkReleaseEpisode - fail-open reading", () => {
  const valid = (): StallParkReleaseEpisode => park({ now: T0 });

  it("reads a well-formed episode off sourceMetadata", () => {
    const episode = valid();
    expect(readStallParkReleaseEpisode({ [STALL_PARK_EPISODE_METADATA_KEY]: episode })).toEqual(episode);
  });

  it.each([
    ["absent key", {}],
    ["null", { [STALL_PARK_EPISODE_METADATA_KEY]: null }],
    ["a string", { [STALL_PARK_EPISODE_METADATA_KEY]: "hand edited" }],
    ["an array", { [STALL_PARK_EPISODE_METADATA_KEY]: [valid()] }],
    ["a zero count", { [STALL_PARK_EPISODE_METADATA_KEY]: { ...valid(), noAttemptParkCount: 0 } }],
    ["a non-integer count", { [STALL_PARK_EPISODE_METADATA_KEY]: { ...valid(), noAttemptParkCount: 1.5 } }],
    ["an unparseable instant", { [STALL_PARK_EPISODE_METADATA_KEY]: { ...valid(), lastParkAt: "tomorrow" } }],
    ["an empty signature", { [STALL_PARK_EPISODE_METADATA_KEY]: { ...valid(), signature: "" } }],
  ])("degrades %s to no facts", (_label, sourceMetadata) => {
    expect(readStallParkReleaseEpisode(sourceMetadata as Record<string, unknown>)).toBeUndefined();
  });
});

describe("evaluateStallParkReleaseAdmission - the three conjuncts", () => {
  const at = (count: number): StallParkReleaseEpisode => ({
    ...park({ now: T0 }),
    noAttemptParkCount: count,
  });

  it("exposes the bound in exactly one spelling", () => {
    expect(STALL_PARK_NO_ATTEMPT_PARK_LIMIT).toBe(2);
  });

  it("admits a first no-attempt park: that release is what makes an attempt reachable", () => {
    expect(evaluateStallParkReleaseAdmission({
      episode: at(1), mergeRetries: 0, isEngineStallPark: true,
    })).toEqual({ admitted: true });
  });

  it("refuses at the bound, quoting the measurement it rested on", () => {
    expect(evaluateStallParkReleaseAdmission({
      episode: at(STALL_PARK_NO_ATTEMPT_PARK_LIMIT), mergeRetries: 0, isEngineStallPark: true,
    })).toEqual({
      admitted: false,
      noAttemptParkCount: STALL_PARK_NO_ATTEMPT_PARK_LIMIT,
      limit: STALL_PARK_NO_ATTEMPT_PARK_LIMIT,
      code: CODE,
    });
  });

  it("admits when a merge attempt ran since the last release (mergeRetries > 0)", () => {
    expect(evaluateStallParkReleaseAdmission({
      episode: at(9), mergeRetries: 2, isEngineStallPark: true,
    })).toEqual({ admitted: true });
  });

  it("admits when the pause is not the engine's own stall park", () => {
    expect(evaluateStallParkReleaseAdmission({
      episode: at(9), mergeRetries: 0, isEngineStallPark: false,
    })).toEqual({ admitted: true });
  });

  it.each([
    ["absent", undefined],
    ["null", null],
    ["malformed", { signature: "s", noAttemptParkCount: "lots" }],
    ["a hand-edited number", 47],
  ])("admits on a %s register: fail-open is the deliberate posture", (_label, episode) => {
    expect(evaluateStallParkReleaseAdmission({
      episode, mergeRetries: 0, isEngineStallPark: true,
    })).toEqual({ admitted: true });
  });

  it("treats a null or undefined mergeRetries as no attempt", () => {
    for (const mergeRetries of [null, undefined]) {
      expect(evaluateStallParkReleaseAdmission({
        episode: at(2), mergeRetries, isEngineStallPark: true,
      }).admitted).toBe(false);
    }
  });

  it("falls back to the code-owned limit on a nonsense override", () => {
    for (const limit of [0, -3, Number.NaN]) {
      expect(evaluateStallParkReleaseAdmission({
        episode: at(2), mergeRetries: 0, isEngineStallPark: true, limit,
      })).toEqual({
        admitted: false, noAttemptParkCount: 2, limit: STALL_PARK_NO_ATTEMPT_PARK_LIMIT, code: CODE,
      });
    }
  });
});

describe("the operator door and the release cadence it re-arms", () => {
  it("walks the whole table: release, re-park, refuse; an attempt re-arms the release", () => {
    const first = park({ now: T0 });
    expect(evaluateStallParkReleaseAdmission({
      episode: first, mergeRetries: 0, isEngineStallPark: true,
    }).admitted).toBe(true);

    const second = park({ previous: first, now: T1 });
    expect(evaluateStallParkReleaseAdmission({
      episode: second, mergeRetries: 0, isEngineStallPark: true,
    }).admitted).toBe(false);

    // A merge attempt really ran, the card re-stalled on new content, and it is released again.
    const afterAttempt = park({ previous: second, episodeHasMergeAttempt: true, now: T2 });
    expect(evaluateStallParkReleaseAdmission({
      episode: afterAttempt, mergeRetries: 0, isEngineStallPark: true,
    }).admitted).toBe(true);
  });
});
