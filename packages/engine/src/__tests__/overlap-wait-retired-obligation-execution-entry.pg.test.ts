/*
FNXC:OverlapWaitRelease 2026-11-23-22:05 (RUFU-1132 — the retired obligation is what stops the refusal):

The core-side file pins WHEN an obligation may be retired. This file pins the consequence the whole card exists
for, at the seam that was refusing: `synchronizeOverlapWaitBeforeExecution` reads the durable EPISODE, so a healed
marker over a still-pending obligation was refused on the next acquisition, and the refusal's own hold write put
the marker back. Two things had to stay true, and only one of them is the fix:

  * a retired obligation authorizes the acquisition WITHOUT a claim, a Git probe, or a hold write, because there
    is nothing left for the gate to prove about a wait the release face already spent;
  * an obligation the release face cannot retire still refuses, and its refusal still re-writes the marker. That
    half is the fail-closed direction, and a fix that cleared it would have traded a freeze for a blind resume.

Driven through the production gate and the production hold writer against a real PostgreSQL store, with a real
Git fixture for the refusing case — never a mocked gate.
*/
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../../core/src/__test-utils__/pg-test-harness.js";
import { synchronizeOverlapWaitBeforeExecution } from "../executor/overlap-resume-gate.js";
import { holdRefusedAcquisition } from "../executor/overlap-acquisition-park.js";
import { reconcileReleasedOverlapWaits } from "../self-healing/released-overlap-waits.js";

const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
  prefix: "fusion_ow_entry",
  projectId: "project-ow-retired-execution-entry",
});

const LANDED_SHA = "ac71d029c0c71816130836456a729614ca3e158c";
const paths: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A checkout that does NOT contain the delivered commit — the stale branch the exemplar's card carried. */
function staleCheckout(): string {
  const root = mkdtempSync(join(tmpdir(), "fusion-ow-entry-"));
  paths.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "shared.ts"), "export const shared = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  return root;
}

afterEach(() => { while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true }); });

async function seed(options: { delivery: "concrete" | "unavailable"; holderColumn?: string }) {
  const store = h.store();
  const holder = await store.createTask({ description: "predecessor owning the scope" });
  await store.updateTask(holder.id, {
    mergedAt: "2026-11-23T09:00:00.000Z",
    mergeDetails: (options.delivery === "concrete"
      ? { mergeConfirmed: true, commitSha: LANDED_SHA, landedFiles: ["shared.ts"], mergeTargetBranch: "main" }
      // Landed-file attribution failed and no commit was recorded: the delivery cannot be named concretely.
      : { mergeConfirmed: true, landedFiles: ["shared.ts"], landedFilesCaptureFallback: "attribution-failed", mergeTargetBranch: "main" }) as never,
    worktree: null,
  } as never);
  await h.adminSql`UPDATE project.tasks SET "column"=${options.holderColumn ?? "done"} WHERE id=${holder.id}`;

  const waiter = await store.createTask({ description: "dependent parked behind the lease" });
  await h.adminSql`UPDATE project.tasks SET "column"='in-progress' WHERE id=${waiter.id}`;
  await store.transitionQueuedEpisode(waiter.id, {
    signature: `file-scope:${holder.id}`,
    blockedBy: null,
    overlapBlockedBy: holder.id,
    action: `File-scope overlap: waiting for lease held by ${holder.id}`,
  });
  const episode = (await store.listTaskOverlapWaits(waiter.id)).find((row) => row.blockerTaskId === holder.id)!;
  return { holder, waiter, episode };
}

/*
FNXC:PgGateSkip 2026-11-23-22:25 (RUFU-1132):
`pgDescribe` with the harness hooks registered inside it, not top-level ones: a top-level `beforeAll` still runs when every
test in the file is skipped, so an unguarded pg file dies with a SQLSTATE 28 credential refusal on a host with no usable
server instead of skipping the way the harness contract documents.
*/
pgDescribe("a retired file-scope obligation authorizes execution entry (RUFU-1132)", () => {
  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  it("authorizes the acquisition once the obligation is retired, with no claim and no hold write", async () => {
    const store = h.store();
    const { waiter, episode } = await seed({ delivery: "concrete" });
    const worktreePath = staleCheckout();
    const claim = store.claimTaskOverlapWait.bind(store);
    const claimed: string[] = [];
    (store as any).claimTaskOverlapWait = async (input: { episodeId: string }) => {
      claimed.push(input.episodeId);
      return claim(input as never);
    };

    await reconcileReleasedOverlapWaits(store, () => false);
    expect((await store.listTaskOverlapWaits(waiter.id)).find((row) => row.episodeId === episode.episodeId)?.phase).toBe("ready");
    const cleared = await store.getTask(waiter.id);
    expect(cleared.overlapBlockedBy ?? null).toBeNull();

    const result = await synchronizeOverlapWaitBeforeExecution({
      task: cleared, store, worktreePath, owner: "executor-1",
    });

    expect(result.episodeIds).toEqual([episode.episodeId]);
    // Nothing was claimed and no Git probe ran: a spent wait has nothing left to prove.
    expect(claimed).toEqual([]);
    expect((await store.getTask(waiter.id)).overlapBlockedBy ?? null).toBeNull();

    /*
    Symptom verification, asserted rather than argued. The reported card repeated two sentences every few
    minutes for hours — the queue line naming the predecessor and the exhausted-budget line — and its
    `agent-log.jsonl` never received a single execution entry. So the fix must prove the ABSENCE of the
    refusal artifacts on the very card whose shape was reported: no hold write re-wrote the marker, and
    neither symptom sentence was ever written to its History.
    */
    const afterGate = await store.getTask(waiter.id);
    expect(afterGate.error ?? "").not.toMatch(/overlapping file scope/);
    const history = (afterGate.log ?? []).map((entry) => `${entry.action} ${entry.outcome ?? ""}`).join("\n");
    // The reader is proven live before the absence means anything: the seed's own queue line went through the
    // same History write the refusal lane uses, so an empty log could not masquerade as "no refusal written".
    expect(history).toMatch(/File-scope overlap: waiting for lease held by/);
    expect(history).not.toMatch(/waiting on .* for file-scope delivery/i);
    expect(history).not.toMatch(/overlap wait is still unsatisfied/i);
    expect(history).not.toMatch(/Missing artifact:/);

    // "Every later pass writes nothing": a second healing pass may re-examine the card, it changes no row.
    const before = await store.listTaskOverlapWaits(waiter.id);
    expect(await reconcileReleasedOverlapWaits(store, () => false)).toBe(0);
    const after = await store.listTaskOverlapWaits(waiter.id);
    expect(after.find((row) => row.episodeId === episode.episodeId)?.revision)
      .toBe(before.find((row) => row.episodeId === episode.episodeId)?.revision);
    expect((await store.getTask(waiter.id)).overlapBlockedBy ?? null).toBeNull();
  });

  /*
  FNXC:OverlapWaitRelease 2026-12-03-16:05 (RUFU-1232 — the refusing half is re-pointed, never weakened):
  This case used to seed the SAME holder shape the terminal discharge now ends: a `done` holder with
  `attribution-failed` evidence and no landed sha. Post-change that card is discharged inside the healing pass,
  so nothing is left to refuse — keeping the old seed would have asserted a behaviour this card deliberately
  removed. The seed therefore moves to the shape that IS still owed: a holder standing in a WIP lane, which no
  release face answers (`acquireTaskCheckout` moves a card into WIP before its checkout row materializes, so a
  WIP holder is active whatever its pointer says). The refusal, the marker re-write, and the exact reported
  sentence are asserted unchanged — that is the half of this card that must NOT change.
  */
  it("still refuses, and still re-holds, an obligation the release face cannot answer", async () => {
    const store = h.store();
    const { holder, waiter } = await seed({ delivery: "unavailable", holderColumn: "in-progress" });
    const worktreePath = staleCheckout();

    await reconcileReleasedOverlapWaits(store, () => false);

    await expect(synchronizeOverlapWaitBeforeExecution({
      task: await store.getTask(waiter.id), store, worktreePath, owner: "executor-1",
    })).rejects.toMatchObject({ name: "OverlapResumeSynchronizationError" });

    // The refusal lane's own hold write is the second half of the cycle, and it must stay reachable for a real
    // unmet obligation: the card is held behind the predecessor it actually waits on, not failed.
    expect(await holdRefusedAcquisition({ store, task: await store.getTask(waiter.id), blockers: [holder.id], reason: "typed-refusal" })).toBe("held");
    expect((await store.getTask(waiter.id)).overlapBlockedBy ?? null).toBe(holder.id);

    // The reported sentence is reproduced here, on purpose: for an obligation that is genuinely still owed, the
    // refusal lane must keep announcing itself exactly as it did before this card changed anything.
    const heldHistory = ((await store.getTask(waiter.id)).log ?? []).map((entry) => `${entry.action} ${entry.outcome ?? ""}`).join("\n");
    expect(heldHistory).toMatch(/waiting on .* for file-scope delivery/i);
  });

});
