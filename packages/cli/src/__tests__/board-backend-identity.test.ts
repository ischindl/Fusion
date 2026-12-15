/*
FNXC:BoardBackendIdentity 2026-12-12-16:20 (RUFU-997):
Acceptance matrix for the pure board-identity decision behind every `fn task` write. The measured
incident: `fn task create` in the production checkout with DATABASE_URL unset booted the per-user
embedded PostgreSQL, minted ids the production board already used (RUFU-928/RUFU-929), printed
`Created RUFU-928` plus the production checkout's card path, and overwrote those ids' task.json
mirrors with foreign card bodies while the authoritative production row stayed intact. The pure
decision is tested here WITHOUT a database harness so the matrix always runs in CI.
*/
import { describe, it, expect } from "vitest";
import {
  describeBoardBackendLine,
  evaluateBoardTreeOwnership,
  describeBoardOwnershipRefusal,
  boardOwnershipConfirmPrompt,
  FOREIGN_BOARD_OVERRIDE_ENV,
  type SampledMirror,
} from "../project-routing.js";
import type { ResolvedBackend } from "@fusion/core";

const EMBEDDED_BACKEND: ResolvedBackend = {
  mode: "embedded",
  runtimeUrl: "postgresql://fusion:s3cr3t-pw@127.0.0.1:54399/fusion_cli",
  migrationUrl: "postgresql://fusion:s3cr3t-pw@127.0.0.1:54399/fusion_cli",
  migrationUrlOverridden: false,
};

const EXTERNAL_BACKEND: ResolvedBackend = {
  mode: "external",
  runtimeUrl: "postgresql://board:also-s3cr3t@127.0.0.1:54321/fusion",
  migrationUrl: "postgresql://board:also-s3cr3t@127.0.0.1:54321/fusion",
  migrationUrlOverridden: false,
};

function mirror(id: string, overrides: Partial<SampledMirror> = {}): SampledMirror {
  return { id, parseable: true, present: true, ...overrides };
}

describe("describeBoardBackendLine", () => {
  it("names the external backend with its redacted runtime URL", () => {
    const line = describeBoardBackendLine(EXTERNAL_BACKEND);
    expect(line).toContain("Board:");
    expect(line).toContain("external backend resolved (DATABASE_URL set)");
    expect(line).toContain("127.0.0.1:54321/fusion");
    // The password must never reach the line.
    expect(line).not.toContain("also-s3cr3t");
  });

  it("names the embedded backend with the concrete runtime URL the lifecycle produced", () => {
    // describeBackendForLog's embedded branch discards the runtime URL, so this formatter
    // prints it itself; without that the "name the board" requirement is unmet exactly
    // where the incident happened.
    const line = describeBoardBackendLine(EMBEDDED_BACKEND);
    expect(line).toContain("Board:");
    expect(line).toContain("embedded backend");
    expect(line).toContain("personal per-user PostgreSQL cluster");
    expect(line).toContain("54399/fusion_cli");
    expect(line).not.toContain("s3cr3t-pw");
  });

  it("falls back to 'DATABASE_URL unset' when the embedded descriptor carries no runtime URL", () => {
    const line = describeBoardBackendLine({ ...EMBEDDED_BACKEND, runtimeUrl: null });
    expect(line).toContain("DATABASE_URL unset");
  });

  it("returns an empty line for an unknown backend (no line, no gate)", () => {
    expect(describeBoardBackendLine(undefined)).toBe("");
  });
});

describe("evaluateBoardTreeOwnership", () => {
  it("returns owned when every sampled mirror agrees with the store", () => {
    const decision = evaluateBoardTreeOwnership({
      mode: "embedded",
      sampledMirrors: [mirror("RUFU-929"), mirror("RUFU-928"), mirror("RUFU-927")],
    });
    expect(decision.verdict).toBe("owned");
    expect(decision.refuse).toBe(false);
  });

  it("returns foreign-tree when every sampled mirror is unknown to the store", () => {
    const decision = evaluateBoardTreeOwnership({
      mode: "embedded",
      sampledMirrors: [
        mirror("RUFU-929", { present: false }),
        mirror("RUFU-928", { present: false }),
        mirror("RUFU-927", { present: false }),
      ],
    });
    expect(decision.verdict).toBe("foreign-tree");
    expect(decision.refuse).toBe(true);
    expect(decision.disagreeingIds).toEqual(["RUFU-929", "RUFU-928", "RUFU-927"]);
  });

  it("returns owned when ONE mirror agrees (the soft-delete/archive straggler must not refuse)", () => {
    // A tombstone counts as present, and an archive straggler is an ordinary partial
    // disagreement; only UNANIMOUS disagreement is foreign-tree evidence.
    const decision = evaluateBoardTreeOwnership({
      mode: "embedded",
      sampledMirrors: [
        mirror("RUFU-929", { present: false }),
        mirror("RUFU-928", { present: false }),
        mirror("RUFU-927", { present: true }),
      ],
    });
    expect(decision.verdict).toBe("owned");
    expect(decision.refuse).toBe(false);
  });

  it("returns owned when the store allocator is ahead of the tree (stale-snapshot shape)", () => {
    const decision = evaluateBoardTreeOwnership({
      mode: "embedded",
      sampledMirrors: [mirror("RUFU-929", { present: false }), mirror("RUFU-928", { present: false })],
      allocatorAhead: true,
    });
    expect(decision.verdict).toBe("owned");
    expect(decision.refuse).toBe(false);
  });

  it("returns fresh-tree when the tree holds no mirrors", () => {
    const decision = evaluateBoardTreeOwnership({ mode: "embedded", sampledMirrors: [] });
    expect(decision.verdict).toBe("fresh-tree");
    expect(decision.refuse).toBe(false);
  });

  it("skips malformed mirrors and never counts them as disagreement", () => {
    // A corrupt mirror must never lock a legitimate rewrite: one unparseable entry among
    // agreeing mirrors is skipped, not counted.
    const decision = evaluateBoardTreeOwnership({
      mode: "embedded",
      sampledMirrors: [
        mirror("RUFU-929", { parseable: false, present: false }),
        mirror("RUFU-928", { present: true }),
      ],
    });
    expect(decision.verdict).toBe("owned");
    expect(decision.refuse).toBe(false);

    // An all-unparseable sample is indistinguishable from an empty one: fresh-tree.
    const allBad = evaluateBoardTreeOwnership({
      mode: "embedded",
      sampledMirrors: [mirror("RUFU-929", { parseable: false, present: false })],
    });
    expect(allBad.verdict).toBe("fresh-tree");
  });

  it("never gates an external backend, however the tree looks", () => {
    const decision = evaluateBoardTreeOwnership({
      mode: "external",
      sampledMirrors: [mirror("RUFU-929", { present: false }), mirror("RUFU-928", { present: false })],
    });
    expect(decision.verdict).toBe("unknown");
    expect(decision.refuse).toBe(false);
  });

  it("never gates an unknown backend (test-injected or hand-built context)", () => {
    const decision = evaluateBoardTreeOwnership({
      mode: undefined,
      sampledMirrors: [mirror("RUFU-929", { present: false })],
    });
    expect(decision.verdict).toBe("unknown");
    expect(decision.refuse).toBe(false);
  });

  it("refuses a minted-id collision on its own, with no unanimity threshold", () => {
    // The RUFU-928/929 shape: the id about to be minted already holds a foreign mirror,
    // while the rest of the tree agrees. 1-of-1 is enough.
    const decision = evaluateBoardTreeOwnership({
      mode: "embedded",
      sampledMirrors: [
        mirror("RUFU-930", { present: true }),
        mirror("RUFU-929", { present: true }),
        mirror("RUFU-928", { present: false }),
      ],
      mintedId: "RUFU-928",
    });
    expect(decision.verdict).toBe("id-collision");
    expect(decision.refuse).toBe(true);
    expect(decision.disagreeingIds).toEqual(["RUFU-928"]);
  });

  it("downgrades a foreign-tree refusal to a warning under the explicit override", () => {
    const decision = evaluateBoardTreeOwnership({
      mode: "embedded",
      sampledMirrors: [mirror("RUFU-929", { present: false }), mirror("RUFU-928", { present: false })],
      override: true,
    });
    expect(decision.verdict).toBe("foreign-tree");
    expect(decision.refuse).toBe(false);
  });

  it("downgrades an id-collision refusal to a warning under the explicit override", () => {
    const decision = evaluateBoardTreeOwnership({
      mode: "embedded",
      sampledMirrors: [mirror("RUFU-928", { present: false })],
      mintedId: "RUFU-928",
      override: true,
    });
    expect(decision.verdict).toBe("id-collision");
    expect(decision.refuse).toBe(false);
  });

  it("counts a createdAt disagreement at whole-second granularity as disagreement", () => {
    const decision = evaluateBoardTreeOwnership({
      mode: "embedded",
      sampledMirrors: [
        mirror("RUFU-929", { present: false }),
        mirror("RUFU-928", { present: true, createdAtMismatch: true }),
      ],
    });
    expect(decision.verdict).toBe("foreign-tree");
    expect(decision.refuse).toBe(true);
  });
});

describe("describeBoardOwnershipRefusal", () => {
  const facts = {
    backend: EMBEDDED_BACKEND,
    treePath: "/home/op/work/Fusion",
    disagreeingIds: ["RUFU-929", "RUFU-928"],
    newestPerPrefix: [{ prefix: "RUFU", id: "RUFU-929", sequence: 929 }],
    allocator: { prefix: "RUFU", nextSequence: 900 },
    verdict: "foreign-tree" as const,
  };

  it("names both boards, the tree, the ids, the allocator, the remedy and the override", () => {
    const text = describeBoardOwnershipRefusal(facts);
    expect(text).toContain("Board:");
    expect(text).toContain("/home/op/work/Fusion");
    expect(text).toContain("RUFU-929, RUFU-928");
    expect(text).toContain("RUFU-929");
    expect(text).toContain("nextSequence 900");
    expect(text).toContain("already knows these card ids");
    expect(text).toContain("EnvironmentFile");
    expect(text).toContain("DATABASE_URL");
    expect(text).toContain("DATABASE_MIGRATION_URL");
    expect(text).toContain("fn task list");
    expect(text).toContain(`${FOREIGN_BOARD_OVERRIDE_ENV}=1`);
    expect(text).toContain("--yes does NOT override");
  });

  it("never leaks a password from the credential-bearing backend URL", () => {
    const text = describeBoardOwnershipRefusal(facts);
    expect(text).not.toContain("s3cr3t-pw");
    expect(text).not.toContain("s3cr3t");
  });

  it("omits the allocator line when the state never answered (absent state must not fail the command)", () => {
    const text = describeBoardOwnershipRefusal({ ...facts, allocator: undefined });
    expect(text).not.toContain("nextSequence");
    expect(text).toContain("Board write refused");
  });

  it("uses the collision wording when the verdict is id-collision", () => {
    const text = describeBoardOwnershipRefusal({ ...facts, verdict: "id-collision", mintedId: "RUFU-928" });
    expect(text).toContain("RUFU-928");
    expect(text).toContain("DIFFERENT card");
  });

  it("pairs with a [y/N] confirm prompt for the interactive TTY path", () => {
    expect(boardOwnershipConfirmPrompt()).toContain("[y/N]");
  });
});