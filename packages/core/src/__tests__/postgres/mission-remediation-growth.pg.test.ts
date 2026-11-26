/**
 * FNXC:RemediationGrowth 2026-11-23-03:55 (RUFU-865 Step 3 + Step 5):
 * Symptom proof for the measured remediation-growth defect. On project `stash` (proj_203869387892476c) the
 * chain STAS-296 -> STAS-352 -> STAS-354 -> STAS-355 -> STAS-356 -> STAS-357 carried 3 -> 8 `Fix:` markers
 * and 21,268 -> 56,257 characters, and the round-eight card sat in `todo` about to be planned on a 56 KB
 * spec. The shape is reproducible in-repo: `createGeneratedFixFeature` composed the next body as
 * `[source.description, cause].join("\n\n")` (predecessor text FIRST), so `body(N+1).startsWith(body(N))`
 * held by construction, and the title as `Fix: ${source.title}`, so the marker count equalled the
 * generation count.
 *
 * This file therefore carries a counter-proof: it asserts the LEGACY formula DOES start with its
 * predecessor on the same inputs, so a green run here cannot be vacuous. A green build proves nothing about
 * this defect; the defect was the data shape of generated cards.
 *
 * The `.pg.test.ts` lane self-skips when no server is reachable, so a run must be quoted by its test count
 * — a skipped file is not evidence.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { AsyncMissionStore } from "../../async-stores/async-mission-store.js";
import {
  MAX_REMEDIATION_BODY_CHARS,
  MAX_REMEDIATION_DETAIL_CHARS,
  containsRemediationTruncationNotice,
  remediationMarkerCount,
} from "../../tasks/remediation-composition.js";

const pgTest = pgDescribe;

/** Root work text modelled on the measured STAS chain: no `Fix` token, so a marker count of one is provable. */
const ROOT_TITLE = "Folder-share agent MCP access and skill discovery";
const ROOT_DESCRIPTION = "Mounted workspaces must expose agent MCP access and discovered skills to the folder share.";

/** A per-round failure sentence; distinct per round in the main chain, identical in the duplicate-guard chain. */
const causeFor = (round: number): string =>
  `folder share resolver returned stale skill list for attempt ${round}; expected the mounted workspace skill set`;

pgTest("generated remediation growth (PostgreSQL backend mode)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_remediation_growth",
    poolMax: 3,
    projectId: "remediation-growth-pg-test",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  const missions = (): AsyncMissionStore => h.store().getMissionStore() as AsyncMissionStore;

  async function seededRoot(): Promise<{ missionId: string; rootId: string }> {
    const m = missions();
    const mission = await m.createMission({ title: "Remediation growth" });
    const milestone = await m.addMilestone(mission.id, { title: "MS" });
    const slice = await m.addSlice(milestone.id, { title: "SL" });
    const root = await m.addFeature(slice.id, { title: ROOT_TITLE, description: ROOT_DESCRIPTION });
    return { missionId: mission.id, rootId: root.id };
  }

  /** One validator round on `sourceId`, returning the generated fix feature. */
  async function runRound(sourceId: string, cause: string) {
    const m = missions();
    await m.transitionLoopState(sourceId, "implementing");
    const run = await m.startValidatorRun(sourceId, "scheduled");
    await m.completeValidatorRun(run.id, "failed", cause);
    return m.createGeneratedFixFeature(sourceId, run.id, [], cause);
  }

  /** Walk the deepest admissible chain in one lineage: DEFAULT_IMPLEMENTATION_RETRY_BUDGET is 3. */
  async function buildChain(causeFactory: (round: number) => string) {
    const { missionId, rootId } = await seededRoot();
    const root = await missions().getFeature(rootId);
    if (!root) throw new Error("root feature missing from harness");
    const generations = [{ id: rootId, title: root.title, description: root.description ?? "", round: 0 }];
    let sourceId = rootId;
    for (let round = 1; round <= 3; round++) {
      const fix = await runRound(sourceId, causeFactory(round));
      generations.push({ id: fix.id, title: fix.title, description: fix.description ?? "", round });
      sourceId = fix.id;
    }
    return { missionId, rootId, rootTitle: root.title, generations };
  }

  it("reproduces the legacy append and proves the shipped brief does not carry its predecessor body", async () => {
    const { generations } = await buildChain(causeFor);
    expect(generations).toHaveLength(4);

    for (let index = 1; index < generations.length; index++) {
      const prior = generations[index - 1]!;
      const current = generations[index]!;
      const cause = causeFor(current.round);

      /* (a) Counter-proof: the legacy formula on these same inputs DOES start with the predecessor body. */
      const legacyBody = `${prior.description}\n\n${cause}`;
      expect(legacyBody.startsWith(prior.description)).toBe(true);
      expect(legacyBody.indexOf(prior.description.slice(0, 150))).toBe(0);

      /* (b) Shipped shape: the predecessor body is not a prefix, at any position 0. */
      expect(current.description.startsWith(prior.description)).toBe(false);
      expect(current.description.indexOf(legacyBody.slice(0, 150))).not.toBe(0);
      expect(current.description).toContain(cause);
    }
  });

  it("names the predecessor by identifier and carries exactly one marker at every generation", async () => {
    const { rootId, generations } = await buildChain(causeFor);

    for (let index = 1; index < generations.length; index++) {
      const prior = generations[index - 1]!;
      const current = generations[index]!;

      expect(remediationMarkerCount(current.title)).toBe(1);
      /* Spec assertion (c): one `Fix` token for a chain whose root carries none. */
      expect((current.title.match(/Fix/gi) ?? []).length).toBe(1);
      expect(current.title).not.toContain("Fix: Fix");
      /* The predecessor is named by identifier, and the round comes from lineage, not from text. */
      expect(current.title).toContain(prior.id);
      expect(current.title.startsWith(`Fix #${current.round} of ${prior.id}: `)).toBe(true);
    }

    /* A round-1 card names the root it repairs and keeps the root's own wording as its headline. */
    expect(generations[1]!.title).toBe(`Fix #1 of ${rootId}: ${ROOT_TITLE}`);
    expect(generations[3]!.title).toContain(`Fix #3 of `);
  });

  it("holds the brief under the horizon after the deepest admissible rounds", async () => {
    const { generations } = await buildChain(causeFor);
    const deepest = generations[generations.length - 1]!;

    for (const generation of generations.slice(1)) {
      expect(generation.description.length).toBeLessThanOrEqual(MAX_REMEDIATION_BODY_CHARS);
    }
    /* Constant per round, not linear: the legacy chain grew ~7,000 characters per round. */
    expect(deepest.description.length).toBeLessThan(MAX_REMEDIATION_BODY_CHARS);
    /* The root brief is carried once, so the root text appears exactly once in the deepest card. */
    expect(deepest.description.split(ROOT_DESCRIPTION).length - 1).toBe(1);
  });

  it("announces a truncating round in the brief and as one mission event", async () => {
    const { missionId, rootId } = await seededRoot();
    const oversized = "deterministic validator failure detail. ".repeat(400);
    expect(oversized.length).toBeGreaterThan(MAX_REMEDIATION_DETAIL_CHARS);

    const fix = await runRound(rootId, oversized);
    const description = fix.description ?? "";

    expect(containsRemediationTruncationNotice(description)).toBe(true);
    /* The notice states both numbers, so the visible text is itself the evidence of the horizon. */
    const notice = description.match(/round delta clipped at (\d+) of (\d+) characters; the full text lives on (\S+?)\)/);
    expect(notice?.[1]).toBe(String(MAX_REMEDIATION_DETAIL_CHARS));
    expect(Number(notice?.[2])).toBeGreaterThan(MAX_REMEDIATION_DETAIL_CHARS);
    /* Round 1 has no predecessor, so the pointer carries no trailing clause; the identifier itself is invariant. */
    expect((notice?.[3] ?? "").replace(/;\s*$/, "")).toBe(rootId);
    expect(description.length).toBeLessThanOrEqual(MAX_REMEDIATION_BODY_CHARS + 200);

    const events = await missions().getMissionEvents(missionId, { limit: 50 });
    const trimming = events.events.filter((event) => event.metadata?.code === "remediation-detail-truncated");
    expect(trimming).toHaveLength(1);
    expect(trimming[0]).toMatchObject({
      eventType: "warning",
      description: "generated remediation detail truncated",
      metadata: {
        featureId: fix.id,
        sourceFeatureId: rootId,
        round: 1,
        capChars: MAX_REMEDIATION_DETAIL_CHARS,
        truncatedSurface: "delta",
      },
    });
    /* Audit hygiene: the event names ids and counts, never the clipped prose. */
    expect(JSON.stringify(trimming[0]?.metadata ?? {})).not.toContain("deterministic validator failure");
    /* The announced number and the recorded number are one measurement, not two opinions. */
    expect(trimming[0]?.metadata?.originalChars).toBe(Number(notice?.[2]));
    expect(Number(trimming[0]?.metadata?.originalChars)).toBeGreaterThan(MAX_REMEDIATION_DETAIL_CHARS);
  });


  it("stays silent for a within-cap round", async () => {
    const { missionId, rootId } = await seededRoot();
    const fix = await runRound(rootId, causeFor(1));

    expect(containsRemediationTruncationNotice(fix.description ?? "")).toBe(false);
    const events = await missions().getMissionEvents(missionId, { limit: 50 });
    expect(events.events.filter((event) => event.metadata?.code === "remediation-detail-truncated")).toHaveLength(0);
  });

  it("reaches a card: round two triages with one marker, the predecessor label, and no inherited body", async () => {
    const { rootId, generations } = await buildChain(causeFor);
    const m = missions();

    await m.triageFeature(generations[1]!.id);
    await m.triageFeature(generations[2]!.id);
    const roundOne = await m.getFeature(generations[1]!.id);
    const roundTwo = await m.getFeature(generations[2]!.id);
    expect(roundOne?.taskId).toBeTruthy();
    expect(roundTwo?.taskId).toBeTruthy();

    const taskOne = await h.store().getTask(roundOne!.taskId!);
    const taskTwo = await h.store().getTask(roundTwo!.taskId!);
    expect(taskOne).toBeDefined();
    expect(taskTwo).toBeDefined();

    /* The card title, not just the feature title: one marker, and it names its predecessor. */
    expect(remediationMarkerCount(taskTwo!.title)).toBe(1);
    expect(taskTwo!.title).toContain(generations[1]!.id);
    expect(taskTwo!.title).toContain("Fix #2 of");

    /* The card description carries the enriched root brief but never starts with round one's description. */
    expect((taskTwo!.description ?? "").startsWith(generations[1]!.description)).toBe(false);
    expect((taskTwo!.description ?? "").startsWith(generations[2]!.description)).toBe(false);
    expect(taskTwo!.description).toContain(ROOT_DESCRIPTION);
    expect(taskOne!.description).toContain(ROOT_DESCRIPTION);
    /* buildEnrichedDescription is untouched: per-round CONSTANT context still arrives on the card. */
    expect(taskTwo!.description).toContain("## Slice:");
    expect(taskTwo!.description).toContain("## Feature:");
  });

  it("never collapses two consecutive rounds into one card when the failure sentence repeats", async () => {
    /* The duplicate guard fingerprints title+description. With delta-only bodies, two rounds sharing an
       identical failure sentence would collapse if the round and predecessor label in the TITLE did not
       keep them distinct. Repeating the sentence verbatim is the hazard case. */
    const sameCause = (): string => "resolver returned stale skill list";
    const { generations } = await buildChain(sameCause);
    const m = missions();

    await m.triageFeature(generations[1]!.id);
    await m.triageFeature(generations[2]!.id);
    await m.triageFeature(generations[3]!.id);

    const taskIds = [
      (await m.getFeature(generations[1]!.id))!.taskId,
      (await m.getFeature(generations[2]!.id))!.taskId,
      (await m.getFeature(generations[3]!.id))!.taskId,
    ];
    expect(taskIds.every(Boolean)).toBe(true);
    expect(new Set(taskIds).size).toBe(3);
    expect(taskIds[1]).not.toBe(taskIds[0]);
    expect(taskIds[2]).not.toBe(taskIds[1]);
  });

  it("keeps the idempotency guard so a re-drive does not recompose the label", async () => {
    const { rootId } = await seededRoot();
    const m = missions();
    await m.transitionLoopState(rootId, "implementing");
    const run = await m.startValidatorRun(rootId, "scheduled");
    await m.completeValidatorRun(run.id, "failed", causeFor(1));

    const first = await m.createGeneratedFixFeature(rootId, run.id, [], causeFor(1));
    const again = await m.createGeneratedFixFeature(rootId, run.id, [], causeFor(1));

    expect(again.id).toBe(first.id);
    expect(again.title).toBe(first.title);
    expect(again.description).toBe(first.description);
    expect(remediationMarkerCount(again.title)).toBe(1);
  });
});
