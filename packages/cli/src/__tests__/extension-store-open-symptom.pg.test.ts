/*
FNXC:TaskStoreBootSymptomRealSeam 2026-12-20-06:50 (RUFU-1284 Step 5):
Real-seam symptom test for the construct-window class. Every production-path assertion runs
against a real PostgreSQL database seeded at the calibrated board calibre from Step 2 and boots
through the REAL factory — the backend is resolved from process.env DATABASE_URL exactly like the
field — with no injected boot factory and no faked store. The single factory substitution in this
file is the honest negative control, which installs the UN-REMEDIEd boot shape (the task-log
catch-up deferral flag omitted) through the same real factory; it exists to prove the test can see
the failure it claims to have removed and never satisfies a success assertion.

Scenarios:
  A. The reported symptom at the tool surface: a cold cache, a first fn_task_show starts the
     shared boot, a second identical call is issued in the same tick (structurally in flight —
     getStore registers the attempt synchronously) and both calls return the real card data with
     no "abandoned after" / "recently failed (cooldown" refusal text. Exactly one [taskstore-boot]
     record proves the second caller joined the one boot instead of starting another.
  B. The contended arm: four concurrent tool calls on a cold cache all succeed; every caller's
     duration is asserted against the shipped 30 s budget with the measured median named in the
     assertion message, and EXTENSION_STORE_BOOT_TIMEOUT_MS is asserted still 30_000.
  C. The honest negative control: the pre-fix boot shape (catch-up installed) is refused at a
     budget calibrated between the measured pre-fix and post-fix boot costs, while the production
     shape passes at the SAME budget — same board, same budget, only the boot shape differs.
  D. The one-shot CLI seam field shape: two cold verb boots of the same project root concurrently
     in one process (createLocalStore with lightBoot — in the field each verb is its own process
     with no shared cache), then N=4 concurrent verb boots; all land inside the shipped budget.
*/
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import postgres from "postgres";
import {
  createTaskStoreForTest,
  pgDescribe,
  type PgTestHarness,
} from "../../../core/src/__test-utils__/pg-test-harness.js";
import { createTaskStoreForBackend, type TaskStore } from "@fusion/core";
import {
  createMockApi,
  registerExtension,
  requireTool,
  type MockApi,
  type ToolResult,
} from "./pg-extension-harness.js";
import {
  __clearExtensionStoreBootStateForTesting,
  __getStoreForTesting,
  __setExtensionStoreBootFactoryForTesting,
  closeCachedStores,
  EXTENSION_STORE_BOOT_TIMEOUT_MS,
} from "../extension.js";
import { closeProjectStore, createLocalStore, type ProjectContext } from "../project-context.js";

/* Calibrated board calibre from Step 2 (store-open-window.pg.test.ts), unchanged. */
const LIVE_CARDS = 310;
const LIVE_ARCHIVED_CARDS = 25;
const ARCHIVED_CARDS = 60;
const LOG_ENTRIES_PER_CARD = 40;
const ENTRY_PAYLOAD_REPEAT = 256; // ≈2,124 B per rendered log entry (RUFU-275 wire measurement)
const MAX_CARD_ENTRIES = 900; // ≈1.91 MB — the largest-card case
const CARD_ID_PREFIX = "RUFU1284S";
const SHOW_CARD_ID = `${CARD_ID_PREFIX}-0001`;

/*
FNXC:TaskStoreBootSymptomRealSeam 2026-12-20-07:05 (RUFU-1284 Step 5):
The harness store needs its OWN projectId or store.init() throws in patchnode-reconcile
("Patchnode requires AsyncDataLayer.projectId"). This id is independent of the seed partition:
the harness store only creates + serializes archived entries; the seed itself is written under
the fallback partition id that the real factory boot derives from rootDir.
*/
const HARNESS_PROJECT_ID = "rufu1284-harness";

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

pgDescribe("agent-tool store boot at the real seam: a call arriving during an in-flight shared boot succeeds (RUFU-1284)", () => {
  let harness: PgTestHarness;
  let rootDir: string;
  let boundProjectId: string;
  let admin: ReturnType<typeof postgres>;
  let api: MockApi;
  let priorDatabaseUrl: string | undefined;

  function callShow(callId: string): Promise<ToolResult> {
    return requireTool(api, "fn_task_show").execute(
      callId,
      { id: SHOW_CARD_ID },
      undefined,
      undefined,
      { cwd: rootDir },
    ) as unknown as Promise<ToolResult>;
  }

  function toolText(result: ToolResult): string {
    return result.content[0]?.text ?? "";
  }

  function bootRecordsOf(calls: unknown[][]): string[] {
    return calls.map((call) => String(call[0])).filter((line) => line.includes("[taskstore-boot]"));
  }

  beforeAll(async () => {
    harness = await createTaskStoreForTest({ prefix: "rufu1284symptom", copyFromGolden: true, projectId: HARNESS_PROJECT_ID });
    rootDir = harness.rootDir;
    /*
    FNXC:TaskStoreBootSymptomRealSeam 2026-12-20-07:05 (RUFU-1284 Step 5):
    A rootDir-only factory boot binds to fallbackProjectIdForRoot(rootDir) when the path is not
    centrally registered — the same sha256-derived `local-` id the production factory derives.
    The seed writes under that id so the real boot reads exactly the rows this test seeded.
    */
    boundProjectId = `local-${createHash("sha256").update(resolve(rootDir)).digest("hex").slice(0, 24)}`;
    admin = postgres(harness.testUrl, { max: 2, prepare: false, onnotice: () => {} });

    // ---- Calibrated seed (same calibre and fielded shape as the Step 2 fixture) ----
    await admin`
      INSERT INTO project.tasks (id, project_id, title, description, "column", created_at, updated_at, log)
      SELECT
        ${`${CARD_ID_PREFIX}-`} || lpad(g::text, 4, '0'),
        ${boundProjectId},
        'Calibrated card ' || g,
        repeat('seed description ', 40),
        (ARRAY['todo','in-progress','in-review','done'])[1 + (g % 4)],
        to_char(timestamptz '2026-08-01T00:00:00Z' + (g * 60) * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        to_char(timestamptz '2026-08-01T00:00:00Z' + (g * 60) * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        (SELECT jsonb_agg(jsonb_build_object('action', 'tool', 'timestamp', to_char(timestamptz '2026-08-01T00:00:00Z' + i * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'content', repeat('payload-', ${ENTRY_PAYLOAD_REPEAT}::int)) ORDER BY i)
           FROM generate_series(1, ${LOG_ENTRIES_PER_CARD}::int) i)
      FROM generate_series(1, ${LIVE_CARDS}::int) g
    `;
    await admin`
      UPDATE project.tasks
         SET log = (SELECT jsonb_agg(jsonb_build_object('action', 'tool', 'timestamp', to_char(timestamptz '2026-08-01T00:00:00Z' + i * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'content', repeat('payload-', ${ENTRY_PAYLOAD_REPEAT}::int)) ORDER BY i)
                      FROM generate_series(1, ${MAX_CARD_ENTRIES}::int) i)
       WHERE id = ${`${CARD_ID_PREFIX}-`} || lpad(${LIVE_CARDS}::text, 4, '0')
    `;
    await admin`
      INSERT INTO project.tasks (id, project_id, title, description, "column", created_at, updated_at, log)
      SELECT
        ${`${CARD_ID_PREFIX}B-`} || lpad(g::text, 4, '0'),
        ${boundProjectId},
        'Calibrated archived-lane card ' || g,
        repeat('seed description ', 40),
        'archived',
        to_char(timestamptz '2026-07-20T00:00:00Z' + (g * 60) * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        to_char(timestamptz '2026-07-20T00:00:00Z' + (g * 60) * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        (SELECT jsonb_agg(jsonb_build_object('action', 'tool', 'timestamp', to_char(timestamptz '2026-07-20T00:00:00Z' + i * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'content', repeat('payload-', ${ENTRY_PAYLOAD_REPEAT}::int)) ORDER BY i)
           FROM generate_series(1, ${LOG_ENTRIES_PER_CARD * 2}::int) i)
      FROM generate_series(1, ${LIVE_ARCHIVED_CARDS}::int) g
    `;
    for (let g = 1; g <= ARCHIVED_CARDS; g++) {
      const created = await harness.store.createTask({ title: `Calibrated archived card ${g}`, description: `repeat-seed ${g}` });
      const entry = await harness.store.taskToArchiveEntry(created, "2026-07-15T00:00:00.000Z");
      await admin`
        INSERT INTO archive.archived_tasks (id, project_id, task_json, prompt, archived_at, title, description, comments, created_at, updated_at, column_moved_at)
        VALUES (
          ${entry.id},
          ${boundProjectId},
          ${JSON.stringify(entry)},
          ${entry.prompt ?? null},
          ${entry.archivedAt},
          ${entry.title ?? null},
          ${entry.description},
          ${JSON.stringify(entry.comments ?? [])}::jsonb,
          ${entry.createdAt},
          ${entry.updatedAt},
          ${entry.columnMovedAt ?? null}
        )
        ON CONFLICT (project_id, id) DO UPDATE SET
          task_json = EXCLUDED.task_json,
          prompt = EXCLUDED.prompt,
          archived_at = EXCLUDED.archived_at,
          title = EXCLUDED.title,
          description = EXCLUDED.description,
          comments = EXCLUDED.comments,
          created_at = EXCLUDED.created_at,
          updated_at = EXCLUDED.updated_at,
          column_moved_at = EXCLUDED.column_moved_at
      `;
    }
    await admin`
      UPDATE archive.archived_tasks
         SET task_json = jsonb_set(
               task_json::jsonb,
               '{log}',
               (SELECT coalesce(jsonb_agg(jsonb_build_object('action', 'tool', 'timestamp', to_char(timestamptz '2026-07-05T00:00:00Z' + i * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'content', repeat('payload-', ${ENTRY_PAYLOAD_REPEAT}::int)) ORDER BY i), '[]'::jsonb)
                  FROM generate_series(1, ${LOG_ENTRIES_PER_CARD * 2}::int) i)
             )::text
       WHERE project_id = ${boundProjectId}
    `;
    await admin`DELETE FROM project.tasks WHERE id LIKE 'FN-%'`;
    /*
    FNXC:TaskStoreConstructWindowAttribution 2026-12-20-05:50 (RUFU-1284 Step 2):
    The fielded shape: the backfill marker present with a mark OLDER than every seeded entry, and
    the side table mirrored from the legacy arrays. The un-remedied catch-up therefore runs its
    full fielded pass on every open — which is exactly the cost the negative control installs.
    */
    await admin`
      INSERT INTO project.task_log_backfill_marker (project_id, backfilled_at, copied_entry_count)
      VALUES (${boundProjectId}, '2026-07-01T00:00:00.000Z', 0)
    `;
    await admin`
      INSERT INTO project.task_log_entries (project_id, task_id, action, timestamp)
      SELECT t.project_id, t.id, e->>'action', e->>'timestamp'
        FROM project.tasks t, jsonb_array_elements(t.log) AS e
       WHERE t.project_id = ${boundProjectId}
    `;

    // The real boot resolves its backend from the environment, exactly like the field.
    priorDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = harness.testUrl;
    api = createMockApi();
    registerExtension(api);
  }, 240_000);

  afterEach(async () => {
    /* A rejected boot leaves a cooldown entry behind; clearing it keeps the next case on the seam
       it claims to exercise. Also resets the factory to the real one. */
    __clearExtensionStoreBootStateForTesting();
    await closeCachedStores();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (priorDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = priorDatabaseUrl;
    await admin.end({ timeout: 2 }).catch(() => undefined);
    await harness.teardown();
  });

  it(
    "A: a second identical tool call arriving during an in-flight shared boot succeeds on the real open path",
    async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      /* Both calls are issued in the same tick: getStore registers the in-flight attempt
         synchronously, so the second call structurally joins the first call's boot. */
      const [first, second] = await Promise.all([callShow("sym-a-1"), callShow("sym-a-2")]);
      for (const [label, result] of [["first", first], ["second", second]] as const) {
        const text = toolText(result);
        expect(text, `${label} caller did not return the card data`).toContain(`${SHOW_CARD_ID}: Calibrated card 1`);
        expect(text, `${label} caller saw a refusal`).not.toContain("abandoned after");
        expect(text, `${label} caller saw a refusal`).not.toContain("recently failed");
        expect(result.isError, `${label} caller errored`).toBeFalsy();
      }
      /* One shared boot: the second caller joined it instead of starting another. */
      const records = bootRecordsOf(warn.mock.calls);
      expect(records.filter((line) => line.includes('"outcome":"ok"'))).toHaveLength(1);
    },
    240_000,
  );

  it(
    "B: the contended arm — four concurrent tool calls all succeed inside the shipped 30 s budget",
    async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const durations: number[] = [];
      const results = await Promise.all(
        Array.from({ length: 4 }, async (_, index) => {
          const started = Date.now();
          const result = await callShow(`sym-b-${index}`);
          durations.push(Date.now() - started);
          return result;
        }),
      );
      for (const result of results) {
        expect(toolText(result)).toContain(`${SHOW_CARD_ID}: Calibrated card 1`);
        expect(toolText(result)).not.toContain("abandoned after");
        expect(toolText(result)).not.toContain("recently failed");
      }
      const medianMs = median(durations);
      /*
      FNXC:TaskStoreBootSymptomRealSeam 2026-12-20-06:50 (RUFU-1284 Step 5):
      The companion assertion names the measured median instead of a bare toBeLessThan: the number
      this run cleared is printed with the assertion, and the shipped literal is asserted untouched.
      */
      for (const duration of durations) {
        expect(
          duration,
          `contended caller took ${duration}ms; this run's median was ${medianMs}ms of the shipped ${EXTENSION_STORE_BOOT_TIMEOUT_MS}ms budget`,
        ).toBeLessThan(EXTENSION_STORE_BOOT_TIMEOUT_MS);
      }
      expect(EXTENSION_STORE_BOOT_TIMEOUT_MS).toBe(30_000);
      console.log(
        `[rufu-1284 symptom] contended arm: 4 concurrent tool calls, median ${medianMs}ms, max ${Math.max(...durations)}ms (shipped budget ${EXTENSION_STORE_BOOT_TIMEOUT_MS}ms)`,
      );
      const records = bootRecordsOf(warn.mock.calls);
      expect(records.filter((line) => line.includes('"outcome":"ok"'))).toHaveLength(1);
    },
    240_000,
  );

  it(
    "C: honest negative control — the pre-fix boot shape is refused at a calibrated budget while the production path passes at the same budget",
    async () => {
      /*
      FNXC:TaskStoreBootSymptomRealSeam 2026-12-20-06:50 (RUFU-1284 Step 5):
      Calibration: measure both boot shapes on cold caches with a generous budget. The pre-fix
      shape is the REAL factory with the task-log catch-up deferral flag omitted — the un-remedied
      boot the Step 2/3 measurement named as dominant. The budget is then calibrated BETWEEN the
      two measured costs, so the pre-fix shape is observable as a refusal and the production shape
      as a pass at one and the same budget: same board, same budget, only the boot shape differs.
      */
      const generousMs = 120_000;
      let started = Date.now();
      await __getStoreForTesting(rootDir, generousMs);
      const postFixMs = Date.now() - started;
      await closeCachedStores();
      __clearExtensionStoreBootStateForTesting();

      const preFixFactory: typeof createTaskStoreForBackend = (options) =>
        createTaskStoreForBackend({ ...options, skipTaskLogCatchUpOnInit: false });
      __setExtensionStoreBootFactoryForTesting(preFixFactory);
      started = Date.now();
      await __getStoreForTesting(rootDir, generousMs);
      const preFixMs = Date.now() - started;
      await closeCachedStores();
      __clearExtensionStoreBootStateForTesting();

      expect(preFixMs).toBeGreaterThan(postFixMs);
      const calibratedBudgetMs = Math.round((preFixMs + postFixMs) / 2);
      expect(postFixMs).toBeLessThan(calibratedBudgetMs);
      expect(preFixMs).toBeGreaterThan(calibratedBudgetMs);
      console.log(
        `[rufu-1284 symptom] calibration: pre-fix boot ${preFixMs}ms, production boot ${postFixMs}ms, calibrated budget ${calibratedBudgetMs}ms`,
      );

      /* Pre-fix shape at the calibrated budget: the caller is refused — the failure this test can see. */
      __setExtensionStoreBootFactoryForTesting(preFixFactory);
      await expect(__getStoreForTesting(rootDir, calibratedBudgetMs)).rejects.toThrow(
        new RegExp(`timed out after ${calibratedBudgetMs}ms`),
      );

      /*
      FNXC:TaskStoreBootSymptomRealSeam 2026-12-20-07:10 (RUFU-1284 Step 5):
      The refused pre-fix boot leaves an orphan running (the shipped abandonment contract — the
      orphan still caches and serves later callers). The orphan contends with the production boot
      below, so wait for it to settle before asserting the production shape passes at the SAME
      budget. The pre-fix boot measured ~424ms against a ~318ms budget; a 2s settle is comfortably
      above the remaining orphan work and keeps the test deterministic.
      */
      await new Promise((resolve) => setTimeout(resolve, 2000));

      /* Production shape at the SAME calibrated budget: both concurrent callers succeed. */
      __clearExtensionStoreBootStateForTesting(); // real factory + no cooldown
      const [first, second] = await Promise.all([
        __getStoreForTesting(rootDir, calibratedBudgetMs),
        __getStoreForTesting(rootDir, calibratedBudgetMs),
      ]);
      expect(first).toBeDefined();
      expect(second).toBeDefined();
    },
    240_000,
  );

  it(
    "D: the one-shot CLI seam field shape — concurrent cold verb boots of the same project root all land inside the shipped budget",
    async () => {
      /*
      FNXC:TaskStoreBootSymptomRealSeam 2026-12-20-06:50 (RUFU-1284 Step 5):
      The field's concentration population is N one-shot processes, each booting its own store
      with no shared cache. createLocalStore is that seam's boot (lightBoot carries the transient
      flags); calling it directly N times in one process reproduces N concurrent cold boots of one
      root. Each boot's owner handle is released through a hand-built ProjectContext — the shape
      closeProjectStore explicitly supports for hand-built contexts.
      */
      const bootVerb = () => createLocalStore(rootDir, undefined, { lightBoot: true });
      const contexts: ProjectContext[] = [];
      const track = (store: TaskStore, tag: string): TaskStore => {
        contexts.push({
          projectId: `rufu1284-cli-${tag}`,
          projectPath: rootDir,
          projectName: "rufu1284-symptom",
          isRegistered: false,
          store,
        });
        return store;
      };
      try {
        const twoStarted = Date.now();
        const [first, second] = await Promise.all([bootVerb(), bootVerb()]);
        const twoBootsMs = Date.now() - twoStarted;
        track(first, "two-1");
        track(second, "two-2");
        expect(first).toBeDefined();
        expect(second).toBeDefined();

        const nStarted = Date.now();
        const stores = await Promise.all(Array.from({ length: 4 }, () => bootVerb()));
        const nBootsMs = Date.now() - nStarted;
        stores.forEach((store, index) => track(store, `n-${index}`));
        expect(stores).toHaveLength(4);

        /* The shipped 30 s budget with the measured totals named — the field shape fits inside it. */
        expect(twoBootsMs, `two concurrent cold verb boots took ${twoBootsMs}ms`).toBeLessThan(EXTENSION_STORE_BOOT_TIMEOUT_MS);
        expect(nBootsMs, `four concurrent cold verb boots took ${nBootsMs}ms`).toBeLessThan(EXTENSION_STORE_BOOT_TIMEOUT_MS);
        console.log(
          `[rufu-1284 symptom] CLI seam: two concurrent cold verb boots ${twoBootsMs}ms; four concurrent ${nBootsMs}ms (shipped budget ${EXTENSION_STORE_BOOT_TIMEOUT_MS}ms)`,
        );
      } finally {
        for (const context of contexts) {
          await closeProjectStore(context).catch(() => undefined);
        }
      }
    },
    240_000,
  );
});
