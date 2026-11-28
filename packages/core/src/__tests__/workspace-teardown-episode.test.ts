/*
 * RUFU-537 — the workspace-teardown stall register is keyed PER REPOSITORY, and this file pins why.
 *
 * The reported production state was a workspace card whose recorded clone path pointed at a project root that
 * `central.projects.path` had since moved away from, so every pass reported the same refusal. The card carried
 * THREE member clones, and the sweep charges the register once per repository ENTRY of the same card inside ONE
 * pass, where each write replaces the whole `workspaceTeardownStall` key at key level. One episode per card
 * therefore could not survive that fan-out: no repository reached the park bound, and the one that did had its
 * park destroyed by a sibling's next charge, which re-crossed the bound and re-announced forever. The engine's
 * `self-healing-workspace-stale-path.test.ts` proves the behaviour through the sweep; this file pins the
 * arithmetic at the seam that owns it, so a future change cannot quietly re-widen the key.
 */
import { describe, expect, it } from "vitest";
import {
  WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS,
  WORKSPACE_TEARDOWN_STALL_METADATA_KEY,
  computeWorkspaceTeardownStall,
  computeWorkspaceTeardownStallClear,
  readWorkspaceTeardownStallEpisode,
  readWorkspaceTeardownStallRepos,
  workspaceTeardownSignature,
  workspaceTeardownStallIsParked,
} from "@fusion/core";
import * as gateBarrel from "../index.gate.js";

const PATH_A = "/old/root/.fusion/worktrees/fn-7101/repo-a";
const PATH_B = "/old/root/.fusion/worktrees/fn-7101/repo-b";
const CODE = "out-of-root-existing";
const T0 = Date.parse("2026-11-27T00:00:00.000Z");

type Meta = Record<string, unknown>;

/**
 * Fold one charge into a register exactly as the sweep does: compute from the stored row plus the episodes this
 * pass already accepted, then write the WHOLE returned register — the write is a key-level replace.
 */
function charge(meta: Meta, repoRel: string, path: string, overlay: Record<string, unknown>, pass: number) {
  const { episode, ...register } = computeWorkspaceTeardownStall({
    previousSourceMetadata: meta,
    overlay,
    repoRel,
    path,
    code: CODE,
    now: T0 + pass * 60_000,
  });
  return { episode, next: { ...meta, ...register } as Meta };
}

/**
 * Run one pass over both members of one card the way `self-healing.ts` does. Both charges read the row as it
 * stood at the HEAD of the pass — that is what a slim board read gives — so the in-pass overlay is the only
 * thing that can make the second charge aware of the first. `withOverlay: false` reproduces the defect.
 */
function chargeBoth(headMeta: Meta, pass: number, withOverlay: boolean): Meta {
  const a = charge(headMeta, "repo-a", PATH_A, withOverlay ? {} : {}, pass);
  const afterA = withOverlay ? readWorkspaceTeardownStallRepos(a.next) : {};
  return charge(headMeta, "repo-b", PATH_B, afterA, pass).next;
}

describe("workspace teardown stall register is keyed per repository", () => {
  it("is exposed from BOTH core barrels (index + index.gate stay in sync)", () => {
    /*
    Load-bearing, not cosmetic: the `engine-core` merge-gate vitest project aliases `@fusion/core` to the gate
    bundle built from `index.gate.ts`, so a symbol added to only one barrel compiles and passes every ordinary
    test while the merge gate resolves a different module. The register's readers are exactly the symbols the
    engine calls per entry, so a one-sided barrel would fail there and nowhere else.
    */
    expect(gateBarrel.readWorkspaceTeardownStallRepos).toBe(readWorkspaceTeardownStallRepos);
    expect(gateBarrel.readWorkspaceTeardownStallEpisode).toBe(readWorkspaceTeardownStallEpisode);
    expect(gateBarrel.computeWorkspaceTeardownStall).toBe(computeWorkspaceTeardownStall);
    expect(gateBarrel.computeWorkspaceTeardownStallClear).toBe(computeWorkspaceTeardownStallClear);
    expect(gateBarrel.workspaceTeardownStallIsParked).toBe(workspaceTeardownStallIsParked);
    expect(gateBarrel.WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS).toBe(WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS);
  });

  it("keeps every repository's episode when one pass charges both", () => {
    /*
    The collision the finding named, one level down from the map: two entries of the SAME card, two charges in
    ONE pass. Without the in-pass overlay both charges compute from the row read at the pass head and the second
    replaces the first at key level, so the first repository's charge never lands. `chargeBoth(..., false)` is
    asserted precisely so the overlay cannot be dropped as "already fixed by the map".
    */
    const withOverlay = chargeBoth({}, 0, true);
    expect(Object.keys(readWorkspaceTeardownStallRepos(withOverlay)).sort()).toEqual(["repo-a", "repo-b"]);
    for (const repoRel of ["repo-a", "repo-b"]) {
      expect(readWorkspaceTeardownStallEpisode(withOverlay, repoRel)).toMatchObject({ repoRel, stallCount: 1 });
    }

    const collided = chargeBoth({}, 0, false);
    expect(Object.keys(readWorkspaceTeardownStallRepos(collided))).toEqual(["repo-b"]);
  });

  it("counts each repository independently up to the shared bound and parks them separately", () => {
    let meta: Meta = {};
    for (let pass = 0; pass < WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS; pass++) {
      meta = chargeBoth(meta, pass, true);
      for (const repoRel of ["repo-a", "repo-b"]) {
        expect(readWorkspaceTeardownStallEpisode(meta, repoRel)?.stallCount).toBe(pass + 1);
      }
    }

    expect(readWorkspaceTeardownStallEpisode(meta, "repo-a")?.parked).toBe(true);
    expect(readWorkspaceTeardownStallEpisode(meta, "repo-b")?.parked).toBe(true);

    /*
    The suppression read is per repository AND signature-guarded: a different code, or the same code on the
    other member's path, is a different problem and gets examined from attempt 1 rather than skipped forever.
    */
    expect(workspaceTeardownStallIsParked(meta, { repoRel: "repo-a", path: PATH_A, code: CODE })).toBe(true);
    expect(workspaceTeardownStallIsParked(meta, { repoRel: "repo-a", path: PATH_A, code: "repo-root-missing" })).toBe(false);
    expect(workspaceTeardownStallIsParked(meta, { repoRel: "repo-b", path: PATH_A, code: CODE })).toBe(false);
    /* The overlay counts too: the pass that authored a park must not re-examine that entry in the same pass. */
    expect(workspaceTeardownStallIsParked({}, {
      overlay: readWorkspaceTeardownStallRepos(meta),
      repoRel: "repo-b",
      path: PATH_B,
      code: CODE,
    })).toBe(true);
  });

  it("clears one repository's episode without erasing a sibling's park", () => {
    /*
    The other half of the fan-out hazard. A clone that is finally reclaimed must stop holding its own park while
    its sibling's unrelated park stays exactly where it was; a clear that dropped the whole key would silently
    re-open the announced flood for every other member of the card.
    */
    let meta: Meta = {};
    for (let pass = 0; pass < WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS; pass++) meta = chargeBoth(meta, pass, true);

    const clearing = computeWorkspaceTeardownStallClear({
      previousSourceMetadata: meta,
      overlay: readWorkspaceTeardownStallRepos(meta),
      repoRel: "repo-a",
    });
    expect(clearing.changed).toBe(true);
    const afterA = { ...meta, ...clearing.patch } as Meta;
    expect(readWorkspaceTeardownStallEpisode(afterA, "repo-a")).toBeUndefined();
    expect(readWorkspaceTeardownStallEpisode(afterA, "repo-b")?.parked).toBe(true);

    // A repository holding nothing produces no write at all, so no sibling can be disturbed by a no-op clear.
    expect(computeWorkspaceTeardownStallClear({ previousSourceMetadata: afterA, repoRel: "repo-c" })).toEqual({ changed: false, patch: null });

    /* Clearing the last repository nulls the key (null-as-delete) rather than storing an empty map. */
    const clearedLast = computeWorkspaceTeardownStallClear({
      previousSourceMetadata: afterA,
      overlay: readWorkspaceTeardownStallRepos(afterA),
      repoRel: "repo-b",
    });
    expect(clearedLast.patch).toEqual({ [WORKSPACE_TEARDOWN_STALL_METADATA_KEY]: null });
    expect(readWorkspaceTeardownStallRepos({ ...afterA, ...clearedLast.patch })).toEqual({});
  });

  it("refreshes an unreadable signature and restarts a refusal whose code changed", () => {
    /*
    Two folds, both needed. A register whose stored signature no longer matches (a truncated column, a legacy
    row written before the per-repository key) must fold to the repository's own identity so a re-measure
    refreshes age instead of resetting the budget and stranding a park whose only door — manual Retry — nulls
    the whole key. A CHANGED code is the opposite case: a genuinely new problem, and the park must clear or the
    refusal becomes permanent.
    */
    const parkedRepoA = {
      repos: {
        "repo-a": {
          repoRel: "repo-a", code: CODE, path: PATH_A,
          signature: "stale-or-truncated",
          stallCount: WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS,
          firstAt: "2026-11-01T00:00:00.000Z", lastAt: "2026-11-01T00:00:00.000Z", parked: true,
        },
      },
    };
    const unreadable = computeWorkspaceTeardownStall({
      previousSourceMetadata: { [WORKSPACE_TEARDOWN_STALL_METADATA_KEY]: parkedRepoA },
      repoRel: "repo-a", path: PATH_A, code: CODE, now: T0,
    });
    expect(unreadable.episode.stallCount).toBe(1);
    expect(unreadable.episode.firstAt).not.toBe("2026-11-01T00:00:00.000Z");

    const matching = computeWorkspaceTeardownStall({
      previousSourceMetadata: {
        [WORKSPACE_TEARDOWN_STALL_METADATA_KEY]: {
          repos: { "repo-a": { ...parkedRepoA.repos["repo-a"], signature: workspaceTeardownSignature("repo-a", PATH_A, CODE) } },
        },
      },
      repoRel: "repo-a", path: PATH_A, code: CODE, now: T0,
    });
    expect(matching.episode.stallCount).toBe(WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS + 1);
    expect(matching.episode.firstAt).toBe("2026-11-01T00:00:00.000Z");
    expect(matching.episode.parked).toBe(true);

    const reclassified = computeWorkspaceTeardownStall({
      previousSourceMetadata: {
        [WORKSPACE_TEARDOWN_STALL_METADATA_KEY]: {
          repos: { "repo-a": { ...parkedRepoA.repos["repo-a"], signature: workspaceTeardownSignature("repo-a", PATH_A, CODE) } },
        },
      },
      repoRel: "repo-a", path: PATH_A, code: "repo-root-missing", now: T0,
    });
    expect(reclassified.episode.stallCount).toBe(1);
    expect(reclassified.episode.parked).toBe(false);
    /* The sibling's episode rides out every one of these writes untouched. */
    expect(Object.keys(readWorkspaceTeardownStallRepos({ [WORKSPACE_TEARDOWN_STALL_METADATA_KEY]: matching[WORKSPACE_TEARDOWN_STALL_METADATA_KEY] }))).toEqual(["repo-a"]);
  });
});
