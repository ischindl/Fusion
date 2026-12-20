import { describe, expect, it } from "vitest";
import {
  CLOSURE_REFUSAL_CODE_BY_VERDICT,
  CLOSURE_REFUSING_VERDICTS,
  describeOutsideWorkflowClosureRefusal,
  isOutsideWorkflowClosure,
  OUTSIDE_WORKFLOW_CLOSURE_KEY,
  readOutsideWorkflowClosure,
  refusingProofVerdicts,
  type ClosureLegVerdict,
  type OutsideWorkflowClosureRecord,
  type OutsideWorkflowClosureRefusalCode,
} from "../closure-disposition.js";

/*
FNXC:OutsideWorkflowClosure 2026-11-28-15:11 (RUFU-1144):
The discharge half of this disposition is characterized in `complete-column-gate-evidence.test.ts`.
This file pins the half that decides WHETHER a record exists at all: `readOutsideWorkflowClosure` is
the single gate through which a blob in `sourceMetadata` becomes a discharge, so a record that is
structurally valid-looking but unanchored must read as no closure. Fail-open here would mean any
writer that can touch `sourceMetadata` could free a card into its terminal lane.
*/

const VALID: OutsideWorkflowClosureRecord = {
  kind: "delivered-outside-workflow",
  at: "2026-11-28T15:00:00.000Z",
  reason: "operator hand-delivered the change on another machine",
  authorizedBy: { principal: "agent-ce645ede", actorKind: "agent", agentId: "agent-ce645ede" },
  authorization: { operatorCommentId: "cmt-42" },
  proof: [{ surface: "worktree", verdict: "empty" }],
};

const VALID_WITH_DELIVERY: OutsideWorkflowClosureRecord = {
  ...VALID,
  delivery: {
    tier: "attributed-trunk-commit",
    evidence: { sha: "abc1234567890", basis: "refs/heads/main" },
  },
};

const carrying = (record: unknown) => ({ sourceMetadata: { [OUTSIDE_WORKFLOW_CLOSURE_KEY]: record } });

describe("readOutsideWorkflowClosure — fail-closed validation", () => {
  it("reads a well-formed record", () => {
    expect(readOutsideWorkflowClosure(carrying(VALID))).toEqual(VALID);
    expect(isOutsideWorkflowClosure(carrying(VALID))).toBe(true);
  });

  it("reads no closure from a card that carries nothing", () => {
    expect(readOutsideWorkflowClosure(undefined)).toBeNull();
    expect(readOutsideWorkflowClosure({ sourceMetadata: undefined })).toBeNull();
    expect(readOutsideWorkflowClosure({ sourceMetadata: {} })).toBeNull();
  });

  it.each([
    ["an unknown kind", { ...VALID, kind: "shipped-somehow" }],
    ["a missing timestamp", { ...VALID, at: "" }],
    ["an unparseable timestamp", { ...VALID, at: "yesterday" }],
    ["an empty reason", { ...VALID, reason: "   " }],
    ["an actor with no principal", { ...VALID, authorizedBy: { principal: "", actorKind: "agent" } }],
    ["an actor with an unknown kind", { ...VALID, authorizedBy: { principal: "x", actorKind: "vibes" } }],
    ["no authorization reference at all", { ...VALID, authorization: {} }],
    ["an authorization reference that is not a string", { ...VALID, authorization: { approvalRequestId: 17 } }],
    ["a proof field that is not an array", { ...VALID, proof: "clean" }],
  ])("treats %s as no closure, so it discharges nothing", (_label, record) => {
    expect(readOutsideWorkflowClosure(carrying(record))).toBeNull();
    expect(isOutsideWorkflowClosure(carrying(record))).toBe(false);
  });

  it("accepts an operator principal with a redeemed approval id and no proof legs", () => {
    const record = {
      ...VALID,
      authorizedBy: { principal: "operator-session-1", actorKind: "operator" },
      authorization: { approvalRequestId: "apr-7" },
      proof: [],
    };
    expect(readOutsideWorkflowClosure(carrying(record))).not.toBeNull();
  });

  it("reads a record with a valid delivery proof", () => {
    expect(readOutsideWorkflowClosure(carrying(VALID_WITH_DELIVERY))).toEqual(VALID_WITH_DELIVERY);
    expect(isOutsideWorkflowClosure(carrying(VALID_WITH_DELIVERY))).toBe(true);
  });

  it("reads no closure from a record with an unknown delivery tier", () => {
    const record = {
      ...VALID,
      delivery: { tier: "branch-containment", evidence: { sha: "abc123" } },
    };
    expect(readOutsideWorkflowClosure(carrying(record))).toBeNull();
  });

  it("reads no closure from a record with an empty delivery evidence object", () => {
    const record = {
      ...VALID,
      delivery: { tier: "own-commit-contained", evidence: {} },
    };
    expect(readOutsideWorkflowClosure(carrying(record))).toBeNull();
  });

  it("reads a legacy record with NO delivery field as a closure", () => {
    // Records written before RUFU-1279 carry no `delivery` — they MUST keep discharging.
    expect(readOutsideWorkflowClosure(carrying(VALID))).toEqual(VALID);
    expect(isOutsideWorkflowClosure(carrying(VALID))).toBe(true);
  });

  it("reads a comment origin when present and keeps legacy records without one", () => {
    const withOrigin = { ...VALID, authorizationOrigin: "board-http" as const };
    expect(readOutsideWorkflowClosure(carrying(withOrigin))).toEqual(withOrigin);
    expect(readOutsideWorkflowClosure(carrying(VALID))).toEqual(VALID);
  });

  it("normalizes a malformed persisted origin to unknown instead of stranding the card", () => {
    const record = { ...VALID, authorizationOrigin: 42 };
    expect(readOutsideWorkflowClosure(carrying(record))).toEqual({ ...VALID, authorizationOrigin: "unknown" });
    expect(isOutsideWorkflowClosure(carrying(record))).toBe(true);
  });

  it("rejects an unrecognized origin string instead of inventing a vocabulary member", () => {
    expect(readOutsideWorkflowClosure(carrying({ ...VALID, authorizationOrigin: "not-an-origin" }))).toBeNull();
  });
});

describe("refusal vocabulary is closed and every member is expressible", () => {
  const CODES: OutsideWorkflowClosureRefusalCode[] = [
    "principal-not-authorized",
    "authorization-reference-missing",
    "authorization-origin-unauthenticated",
    "reason-missing",
    "checkout-dirty",
    "commits-ahead",
    "leg-absent",
    "leg-not-own-repository",
    "git-unreadable",
    "workspace-member-unknown",
    "already-closed-outside-workflow",
    "complete-lane-unresolvable",
    "operator-held",
    "delivery-proof-branch-tautology",
  ];

  it.each(CODES)("names a deterministic remedy sentence for %s", (code) => {
    const sentence = describeOutsideWorkflowClosureRefusal(code, { taskId: "RUFU-1144" });
    expect(sentence.trim().length).toBeGreaterThan(20);
    // A sentence that is just the code re-labelled is not a remedy.
    expect(sentence.toLowerCase()).not.toBe(code);
  });

  it("gives every refusal code its own distinct sentence", () => {
    const sentences = CODES.map((code) => describeOutsideWorkflowClosureRefusal(code, { taskId: "RUFU-1144" }));
    expect(new Set(sentences).size).toBe(CODES.length);
  });

  it("maps every refusing verdict to a refusal code and every passing verdict to none", () => {
    const verdicts = Object.keys(CLOSURE_REFUSAL_CODE_BY_VERDICT) as ClosureLegVerdict[];
    // Exhaustiveness: the table must answer for every verdict the proof classifier can emit.
    expect(verdicts).toHaveLength(7);
    for (const verdict of verdicts) {
      const refusing = CLOSURE_REFUSING_VERDICTS.includes(verdict);
      expect(CLOSURE_REFUSAL_CODE_BY_VERDICT[verdict] === null).toBe(!refusing);
    }
  });

  it("names each refusing leg a record carries, in the record's own order", () => {
    const record = {
      proof: [
        { surface: "worktree", verdict: "empty" },
        { surface: "workspace-member", verdict: "commits-ahead", repo: "packages/api" },
        { surface: "branch", verdict: "git-unreadable" },
      ],
    };
    expect(refusingProofVerdicts(record).map((leg) => leg.verdict)).toEqual(["commits-ahead", "git-unreadable"]);
  });
});
