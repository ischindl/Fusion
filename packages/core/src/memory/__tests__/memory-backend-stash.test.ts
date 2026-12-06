// @vitest-environment node

/**
 * FNXC:RUFU121StashTests 2026-08-18-19:53:
 * RUFU-121: deterministic Stash backend tests (Step 1 — session-folder
 * auto-assignment + event metadata enrichment). All HTTP goes through the
 * injectable transport seam with a recorder fake — no real network.
 *
 * Contract under test:
 * - capture()/write() stamp top-level `session_folder_id` on every batch
 *   event when a project identity is present (get-or-create by stable
 *   external_key `fusion-<projectId>`, display name `Fusion — <project>`
 *   with a U+2014 em dash, fallback `Fusion`).
 * - Folder cache: successes only, 1h TTL, key `${baseUrl}::${projectId}`,
 *   failures never cached (fail-open, retried next capture).
 * - Identity metadata enrichment (`project`/`project_name`/`chat_title`)
 *   appears only when the value is present.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  StashMemoryBackend,
  __resetStashFolderCacheForTests,
  __resetVectorCapabilityCacheForTests,
  STASH_VECTOR_CAPABILITY_TTL_MS,
  getStashReadOutcome,
  stashProjectIdentityFor,
  normalizeStashSearchQuery,
  stashRelevanceScore,
  queryStashEvents,
  deleteStashChatSession,
  deleteStashChatSessions,
  bulkDeleteStashChatSessions,
  DEFAULT_STASH_BULK_MAX_PAGES,
  type StashHttpClient,
  type StashBulkDeleteStore,
} from "../memory-backend-stash.js";
import { resolveMemoryBackend, getMemoryBackend } from "../memory-backend.js";

type RecordedCall = { path: string; method: string; payload?: unknown };

/** Deterministic Stash transport fake: records every call, responds per path. */
function makeFakeHttp(
  impl: (path: string, method: string, payload?: unknown) => unknown | Promise<unknown> = () => null,
) {
  const calls: RecordedCall[] = [];
  const client: StashHttpClient = async (path, method, payload) => {
    calls.push({ path, method, payload });
    return impl(path, method, payload);
  };
  const folderCalls = () => calls.filter((c) => c.path === "/api/v1/me/session-folders/get-or-create");
  const batchCalls = () => calls.filter((c) => c.path === "/api/v1/me/sessions/events/batch") as Array<{
    path: string;
    method: string;
    payload: { events: Array<Record<string, any>> };
  }>;
  return { calls, client, folderCalls, batchCalls };
}

/*
FNXC:StashReadScope 2026-11-19-13:41 (RUFU-1008):
SHARED FIXTURE FACTORY. A Stash row states which project wrote it (`metadata.discriminator`), and the
read path now verifies that claim, so a row served without one is indistinguishable from another
project's row and is dropped. Fakes that model a SEARCH response therefore have to say whose rows
they are; `answersAs(rootDir, body)` stamps the asking root's identity onto every row of a
results/events body at the one place these suites build responses, so no individual score/order/
fallback fixture has to remember it (and none can forget it).

A fake that wants to model a FOREIGN row bypasses this helper and writes the other discriminator
itself — that is what `stash-read-scope.test.ts` does.
*/
function answersAs(rootDir: string, body: unknown): unknown {
  if (!body || typeof body !== "object") return body;
  const discriminator = stashProjectIdentityFor(rootDir).discriminator;
  const stamp = (rows: unknown) =>
    Array.isArray(rows)
      ? rows.map((row) =>
          row && typeof row === "object"
            ? { ...row, metadata: { ...((row as Record<string, unknown>).metadata as object | undefined), discriminator } }
            : row,
        )
      : rows;
  const b = body as Record<string, unknown>;
  if (Array.isArray(b.results) || Array.isArray(b.events)) {
    return { ...b, ...(Array.isArray(b.results) ? { results: stamp(b.results) } : {}), ...(Array.isArray(b.events) ? { events: stamp(b.events) } : {}) };
  }
  return body;
}

/** RUFU-121 folder-cache TTL (pinned by spec: 3,600,000 ms ≈ 1h). */
const FOLDER_TTL_MS = 3_600_000;

describe("StashMemoryBackend session-folder auto-assignment (RUFU-121 Step 1)", () => {
  beforeEach(() => {
    __resetStashFolderCacheForTests();
  });

  it("stamps session_folder_id on every batch event and resolves the folder by stable external_key", async () => {
    const fake = makeFakeHttp((path) => {
      if (path === "/api/v1/me/session-folders/get-or-create") return { id: "folder-1", name: "Fusion — Demo" };
      if (path === "/api/v1/me/sessions/events/batch") return [{ id: "e1" }, { id: "e2" }];
      return null;
    });
    let nowMs = 1_000;
    const backend = new StashMemoryBackend({
      baseUrl: "http://stash.test",
      apiKey: "k",
      now: () => nowMs,
      httpClient: fake.client,
    });

    const result = await backend.capture(
      "ses-1",
      [
        { event_type: "user_message", content: "hi" },
        { event_type: "assistant_message", content: "yo", agent_name: "claude" },
      ],
      { projectId: "proj_1", projectName: "Demo", chatTitle: "Chat title", projectRoot: "/proj/demo" },
    );

    expect(result).toEqual({ ok: true, inserted: 2, deduped: 0 });

    // Folder resolved once, with the display name + stable external_key.
    const folders = fake.folderCalls();
    expect(folders).toHaveLength(1);
    expect(folders[0].payload).toEqual({ name: "Fusion — Demo", external_key: "fusion-proj_1" });

    // Both events stamped with the folder id; per-event overrides preserved.
    const events = fake.batchCalls()[0].payload.events;
    expect(events).toHaveLength(2);
    expect(events[0].session_folder_id).toBe("folder-1");
    expect(events[1].session_folder_id).toBe("folder-1");
    expect(events[1].agent_name).toBe("claude");

    /*
    FNXC:StashCaptureMetadata 2026-12-05-16:25 (RUFU-1361):
    What the identity does now is FILING, not per-event repetition: the folder is resolved by the
    stable external_key and stamped top-level. `project` / `project_name` / `session_id` used to be
    pasted onto every event beside it, and Stash reads none of them out of metadata — the session
    row's own `session_id` is the top-level one. `chat_title` stays: it is the one enrichment with
    a reader (the chat transcript surface labels the session with it).
    */
    expect(events[0].metadata).toMatchObject({ chat_title: "Chat title" });
    expect(events[0].metadata).not.toHaveProperty("project");
    expect(events[0].metadata).not.toHaveProperty("project_name");
    expect(events[0].metadata).not.toHaveProperty("session_id");
    // What Stash actually reads and had never been sent: where the session ran, and who ran it.
    expect(events[0].metadata).toMatchObject({ cwd: "/proj/demo", client: "fusion" });
  });

  it("uses the cached folder id within the TTL (no second get-or-create)", async () => {
    const fake = makeFakeHttp((path) => {
      if (path === "/api/v1/me/session-folders/get-or-create") return { id: "folder-1" };
      if (path === "/api/v1/me/sessions/events/batch") return [];
      return null;
    });
    let nowMs = 1_000;
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", now: () => nowMs, httpClient: fake.client });
    const meta = { projectId: "proj_1", projectName: "Demo" };

    await backend.capture("ses-1", [{ event_type: "user_message", content: "a" }], meta);
    nowMs += 60_000; // 1 minute later — well inside the 1h TTL
    const second = await backend.capture("ses-2", [{ event_type: "user_message", content: "b" }], meta);

    expect(second.ok).toBe(true);
    expect(fake.folderCalls()).toHaveLength(1);
    expect(fake.batchCalls()[1].payload.events[0].session_folder_id).toBe("folder-1");
  });

  it("misses the cache after the 1h TTL and re-resolves", async () => {
    const fake = makeFakeHttp((path) => {
      if (path === "/api/v1/me/session-folders/get-or-create") return { id: "folder-1" };
      if (path === "/api/v1/me/sessions/events/batch") return [];
      return null;
    });
    let nowMs = 1_000;
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", now: () => nowMs, httpClient: fake.client });
    const meta = { projectId: "proj_1" };

    await backend.capture("ses-1", [{ event_type: "user_message", content: "a" }], meta);
    nowMs += FOLDER_TTL_MS + 1; // past the TTL
    await backend.capture("ses-2", [{ event_type: "user_message", content: "b" }], meta);

    expect(fake.folderCalls()).toHaveLength(2);
  });

  it("fails open on folder resolution failure and never caches the failure", async () => {
    const fake = makeFakeHttp((path) => {
      if (path === "/api/v1/me/session-folders/get-or-create") throw new Error("Stash returned 503");
      if (path === "/api/v1/me/sessions/events/batch") return [];
      return null;
    });
    let nowMs = 1_000;
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", now: () => nowMs, httpClient: fake.client });
    const meta = { projectId: "proj_2" };

    const result = await backend.capture("ses-1", [{ event_type: "user_message", content: "a" }], meta);
    expect(result.ok).toBe(true); // capture still lands
    expect(fake.batchCalls()[0].payload.events[0].session_folder_id).toBeUndefined();

    // Failure was NOT cached — the next capture retries get-or-create.
    await backend.capture("ses-2", [{ event_type: "user_message", content: "b" }], meta);
    expect(fake.folderCalls()).toHaveLength(2);
    expect(fake.batchCalls()[1].payload.events[0].session_folder_id).toBeUndefined();
  });

  it("skips folder resolution entirely when no project identity is present (backward compat)", async () => {
    const fake = makeFakeHttp((path) => {
      if (path === "/api/v1/me/sessions/events/batch") return [];
      return null;
    });
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", httpClient: fake.client });

    await backend.capture("ses-1", [{ event_type: "user_message", content: "a" }], { projectRoot: "/proj/demo" });

    expect(fake.folderCalls()).toHaveLength(0);
    const event = fake.batchCalls()[0].payload.events[0];
    expect(event.session_folder_id).toBeUndefined();
    expect("project" in event.metadata).toBe(false);
    expect("project_name" in event.metadata).toBe(false);
    expect("chat_title" in event.metadata).toBe(false);
  });

  /*
  FNXC:StashCaptureMetadata 2026-12-05-16:25 (RUFU-1361):
  This case used to pin `project` / `project_name` onto metadata conditionally. Those keys are
  gone (AC4: no reader on either side, and the session folder already says which project a session
  belongs to), so what is still conditional — and still worth a guard — is `cwd`: a capture with no
  project root must not invent a working directory.
  */
  it("sends cwd only when a project root is known, and always names the client", async () => {
    const fake = makeFakeHttp((path) => {
      if (path === "/api/v1/me/session-folders/get-or-create") return { id: "folder-9" };
      if (path === "/api/v1/me/sessions/events/batch") return [];
      return null;
    });
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", httpClient: fake.client });

    await backend.capture("ses-1", [{ event_type: "user_message", content: "a" }], { projectId: "proj_9" });
    const noRoot = fake.batchCalls()[0].payload.events[0].metadata as Record<string, unknown>;
    expect("cwd" in noRoot).toBe(false);
    expect(noRoot.client).toBe("fusion");
    expect("project" in noRoot).toBe(false);
    expect("task_id" in noRoot).toBe(false);

    await backend.capture("ses-1", [{ event_type: "user_message", content: "b" }], {
      projectId: "proj_9",
      projectRoot: "/repos/app",
      chatTitle: "My Chat",
    });
    const withRoot = fake.batchCalls()[1].payload.events[0].metadata as Record<string, unknown>;
    expect(withRoot).toMatchObject({ cwd: "/repos/app", client: "fusion", chat_title: "My Chat" });
  });

  it("falls back to the bare `Fusion` folder name when the project name is missing or blank", async () => {
    const fake = makeFakeHttp((path) => {
      if (path === "/api/v1/me/session-folders/get-or-create") return { id: "folder-1" };
      if (path === "/api/v1/me/sessions/events/batch") return [];
      return null;
    });
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", httpClient: fake.client });

    await backend.capture("ses-1", [{ event_type: "user_message", content: "a" }], { projectId: "proj_a" });
    expect(fake.folderCalls()[0].payload).toEqual({ name: "Fusion", external_key: "fusion-proj_a" });

    // Whitespace-only name also falls back (different projectId → different cache key).
    await backend.capture("ses-1", [{ event_type: "user_message", content: "b" }], {
      projectId: "proj_b",
      projectName: "   ",
    });
    expect(fake.folderCalls()[1].payload).toEqual({ name: "Fusion", external_key: "fusion-proj_b" });
  });

  it("scopes the folder cache by baseUrl (different Stash instances never share a folder id)", async () => {
    const mk = (baseUrl: string) =>
      makeFakeHttp((path) => {
        if (path === "/api/v1/me/session-folders/get-or-create") return { id: `folder-${baseUrl}` };
        if (path === "/api/v1/me/sessions/events/batch") return [];
        return null;
      });
    const a = mk("http://stash-a.test");
    const b = mk("http://stash-b.test");
    const backendA = new StashMemoryBackend({ baseUrl: "http://stash-a.test", httpClient: a.client });
    const backendB = new StashMemoryBackend({ baseUrl: "http://stash-b.test", httpClient: b.client });
    const meta = { projectId: "same-project" };

    await backendA.capture("ses-1", [{ event_type: "user_message", content: "a" }], meta);
    await backendB.capture("ses-1", [{ event_type: "user_message", content: "b" }], meta);

    expect(a.folderCalls()).toHaveLength(1);
    expect(b.folderCalls()).toHaveLength(1);
    expect(b.batchCalls()[0].payload.events[0].session_folder_id).toBe("folder-http://stash-b.test");
  });

  it("write() stamps session_folder_id and enriches metadata when identity is present", async () => {
    const fake = makeFakeHttp((path) => {
      if (path === "/api/v1/me/session-folders/get-or-create") return { id: "folder-7" };
      if (path === "/api/v1/me/sessions/events/batch") return [];
      return null;
    });
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", httpClient: fake.client });

    const long = "x".repeat(5_000);
    const result = await backend.write("/proj/demo", long, { projectId: "proj_7", projectName: "Demo" });

    expect(result).toEqual({ success: true, backend: "stash" });
    expect(fake.folderCalls()[0].payload).toEqual({ name: "Fusion — Demo", external_key: "fusion-proj_7" });
    const event = fake.batchCalls()[0].payload.events[0];
    expect(event.event_type).toBe("memory");
    expect(event.content).toBe("x".repeat(4_000)); // 4000-char truncation preserved
    expect(event.session_folder_id).toBe("folder-7");
    expect(event.metadata).toMatchObject({ project: "proj_7", project_name: "Demo" });
    expect("chat_title" in event.metadata).toBe(false);
  });

  it("write() without identity performs no folder call and no identity metadata (2-arg callers unchanged)", async () => {
    const fake = makeFakeHttp((path) => {
      if (path === "/api/v1/me/sessions/events/batch") return [];
      return null;
    });
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", httpClient: fake.client });

    const result = await backend.write("/proj/demo", "hello");

    expect(result).toEqual({ success: true, backend: "stash" });
    expect(fake.folderCalls()).toHaveLength(0);
    const event = fake.batchCalls()[0].payload.events[0];
    expect(event.session_folder_id).toBeUndefined();
    expect("project" in event.metadata).toBe(false);
    expect("project_name" in event.metadata).toBe(false);
  });

  it("write() still fails closed to {success:false} when the batch POST fails", async () => {
    const fake = makeFakeHttp((path) => {
      if (path === "/api/v1/me/session-folders/get-or-create") return { id: "folder-1" };
      if (path === "/api/v1/me/sessions/events/batch") throw new Error("Stash returned 500");
      return null;
    });
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", httpClient: fake.client });

    const result = await backend.write("/proj/demo", "hello", { projectId: "proj_1" });
    expect(result).toEqual({ success: false, backend: "stash" });
  });
});

/**
 * FNXC:RUFU121SearchTests 2026-08-18-19:53:
 * RUFU-121 Step 2 — recall-query normalization + structured query +
 * session-delete helper. Deterministic fakes only, no network.
 */
describe("normalizeStashSearchQuery (RUFU-121 Step 2)", () => {
  it("satisfies the spec normalization table", () => {
    expect(normalizeStashSearchQuery("LCM B.1 B.2 priorita plan")).toBe("LCM");
    expect(normalizeStashSearchQuery("memory OR recall")).toBe("memory OR recall");
    expect(normalizeStashSearchQuery("a OR b OR c d")).toBe("a OR b OR c d");
    expect(normalizeStashSearchQuery("café résumé")).toBe("caf");
    expect(normalizeStashSearchQuery("  LCM   plan  ")).toBe("LCM");
  });

  it("returns empty for null/undefined/empty/whitespace-only input", () => {
    expect(normalizeStashSearchQuery(null)).toBe("");
    expect(normalizeStashSearchQuery(undefined)).toBe("");
    expect(normalizeStashSearchQuery("")).toBe("");
    expect(normalizeStashSearchQuery("   ")).toBe("");
  });

  it("caps at 100 chars on a token boundary (drop trailing tokens, never mid-token)", () => {
    // Exactly-150-char OR input: 40 + " OR " + 50 + " OR " + 52 = 150.
    const input = "a".repeat(40) + " OR " + "b".repeat(50) + " OR " + "c".repeat(52);
    expect(input.length).toBe(150);
    const out = normalizeStashSearchQuery(input);
    // 40 + 1 + 2 + 1 + 50 + 1 + 2 = 97 ≤ 100; the 52-char trailing token is
    // dropped whole, not truncated mid-token.
    expect(out).toBe("a".repeat(40) + " OR " + "b".repeat(50) + " OR");
    expect(out.length).toBeLessThanOrEqual(100);
    // A single oversized token (150 chars) is dropped whole — the result stays
    // on a token boundary (""), never a mid-token cut.
    expect(normalizeStashSearchQuery("a".repeat(150))).toBe("");
  });

  it("lowercase 'or' / 'Or' does NOT trigger OR mode (case-sensitive exact match)", () => {
    expect(normalizeStashSearchQuery("or postgres")).toBe("or");
    expect(normalizeStashSearchQuery("Or postgres")).toBe("Or");
  });

  /*
  FNXC:MemoryFocusRecall 2026-09-03-00:21:
  RUFU-173 — the lane T OR-joined query AS OBSERVED by this normalizer. The non-ASCII strip
  runs BEFORE whitespace collapse and token split, so the pure-ASCII "OR" joiner is never
  eaten: the OR-preserving branch fires and BOTH word terms survive as separate terms. The
  diacritic term itself arrives character-stripped (`pamäťové` → `pamov`) — this literal is
  RUFU-173's residual limitation written as a test; true diacritic keyword matching is the
  deferred Stash-side follow-up (docs/memory-backend-integration.md §5), not core-fixable.
  */
  it("keeps both OR-joined word terms while stripping the diacritic term itself (RUFU-173 observed)", () => {
    expect(normalizeStashSearchQuery("pamäťové OR hladiny")).toBe("pamov OR hladiny");
  });

  it("drops pure-punctuation tokens and tokens that clean to empty", () => {
    expect(normalizeStashSearchQuery("??? OR hello ???")).toBe("OR hello");
    expect(normalizeStashSearchQuery("??? hello")).toBe("hello");
    expect(normalizeStashSearchQuery("Hello, world!")).toBe("Hello");
  });
});

describe("StashMemoryBackend.search URL contract (RUFU-121 Step 2)", () => {
  function searchFake() {
    const fake = makeFakeHttp((path: string) => {
      // RUFU-1152: a query with no terms no longer reaches the search route; the recency route
      // answers it. Both stay stubbed so a regression to either shape is visible, not silent.
      if (path.startsWith("/api/v1/me/sessions/events/search")) return { results: [] };
      if (path.startsWith("/api/v1/me/sessions/events?")) return { events: [] };
      return null;
    });
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", httpClient: fake.client });
    const searchPath = () => fake.calls.filter((c) => c.path.startsWith("/api/v1/me/sessions/events/search")).pop()?.path;
    return { fake, backend, searchPath };
  }

  /*
  FNXC:StashBroadRecallRoute 2026-11-21-14:28 (RUFU-1152):
  These two cases froze the request that the pinned Stash route refuses outright —
  `search_events` declares `q: str = Query(..., min_length=1)` (`backend/routers/memory.py:146` at the
  deployed commit `4585c2d24`), so `?q=` and `?q=%20%20` were 422s, not a stable contract. A query
  with no terms is not a keyword query; it asks the recency route, newest first.
  */
  it("asks the recency route for an empty query, never the keyword route with an empty q", async () => {
    const { backend, fake } = searchFake();
    await backend.search("/proj/demo", { query: "" });
    const recency = fake.calls.filter((c) => c.path.startsWith("/api/v1/me/sessions/events?")).pop()?.path;
    expect(recency).toBe("/api/v1/me/sessions/events?limit=30&order=desc");
    expect(fake.calls.some((c) => c.path.startsWith("/api/v1/me/sessions/events/search"))).toBe(false);
  });

  it("treats a whitespace-only query as no terms, not as an encoded empty q", async () => {
    const { backend, fake } = searchFake();
    await backend.search("/proj/demo", { query: "  " });
    expect(fake.calls.every((c) => !c.path.includes("q=%20"))).toBe(true);
    expect(fake.calls.some((c) => c.path.startsWith("/api/v1/me/sessions/events?"))).toBe(true);
  });

  it("normalizes a non-empty query into q= and drops the inert topic param", async () => {
    const { backend, searchPath, fake } = searchFake();
    await backend.search("/proj/demo", { query: "postgres connection pooling", topic: "mytopic" });
    // RUFU-1146: the WINDOW is 6x the page (default page 5 -> window 30), because the route carries
    // no project filter and the client drops foreign rows after the answer. The caller still gets at
    // most the 5 rows it asked for, which is asserted in `stash-read-window.test.ts`.
    expect(searchPath()).toBe("/api/v1/me/sessions/events/search?q=postgres&limit=30");
    expect(searchPath()).not.toContain("topic");
    expect(fake.calls).toHaveLength(1);
  });

  it("returns [] with NO HTTP call when a non-blank query normalizes to empty", async () => {
    const { backend, fake } = searchFake();
    const results = await backend.search("/proj/demo", { query: "??? !!!" });
    expect(results).toEqual([]);
    expect(fake.calls).toHaveLength(0);
  });

  // The 1..20 page clamp is visible in the window the recency route is asked for (page x 6).
  it("clamps limit into 1..20 (Stash hard limit) and keeps the no-topic rule", async () => {
    const { backend, fake } = searchFake();
    const recencyPath = () =>
      fake.calls.filter((c) => c.path.startsWith("/api/v1/me/sessions/events?")).pop()?.path;
    await backend.search("/proj/demo", { query: "", limit: 0 });
    expect(recencyPath()).toBe("/api/v1/me/sessions/events?limit=6&order=desc");
    await backend.search("/proj/demo", { query: "", limit: 1000 });
    expect(recencyPath()).toBe("/api/v1/me/sessions/events?limit=120&order=desc");
    expect(recencyPath()).not.toContain("topic");
  });
});

describe("StashMemoryBackend vector-first search (RUFU-126 Step 5)", () => {
  const SEMANTIC_PREFIX = "/api/v1/me/sessions/events/semantic-search";
  const KEYWORD_PREFIX = "/api/v1/me/sessions/events/search";
  /** RUFU-126 negative vector-capability cache TTL (pinned: 3,600,000 ms ≈ 1h). */
  const VECTOR_TTL_MS = 3_600_000;

  function makeVectorFake(
    semantic: (path: string) => unknown,
    keyword: (path: string) => unknown = () => ({ results: [] }),
  ) {
    // Every search row these cases serve belongs to `/proj/demo`, the root each case searches as.
    const fake = makeFakeHttp((path) => {
      if (path.startsWith(SEMANTIC_PREFIX)) return answersAs("/proj/demo", semantic(path));
      if (path.startsWith(KEYWORD_PREFIX)) return answersAs("/proj/demo", keyword(path));
      return null;
    });
    const semanticCalls = () => fake.calls.filter((c) => c.path.startsWith(SEMANTIC_PREFIX));
    const keywordCalls = () => fake.calls.filter((c) => c.path.startsWith(KEYWORD_PREFIX));
    return { fake, semanticCalls, keywordCalls };
  }

  /** Reject exactly like the real transport seam for a non-2xx response. */
  function stashStatus(code: number): () => never {
    return () => {
      throw new Error(`Stash returned ${code}: body`);
    };
  }

  beforeEach(() => {
    __resetVectorCapabilityCacheForTests();
    __resetStashFolderCacheForTests();
  });

  it("1. flag off (default) + multi-word query → keyword URL only, no semantic URL", async () => {
    const { fake, semanticCalls, keywordCalls } = makeVectorFake(() => {
      throw new Error("semantic endpoint must not be called when the flag is off");
    });
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", httpClient: fake.client });
    const results = await backend.search("/proj/demo", { query: "LCM B.1 B.2 priorita plan" });
    expect(results).toEqual([]);
    expect(semanticCalls()).toHaveLength(0);
    expect(keywordCalls()).toHaveLength(1);
    expect(keywordCalls()[0].path).toBe("/api/v1/me/sessions/events/search?q=LCM&limit=30");
  });

  it("2. flag on + multi-word + semantic 200 hits → semantic URL first (raw trimmed q), no keyword URL, D5 scores mapped", async () => {
    // RUFU-1088: this case used to serve BOTH rows from `ses-9`, and the D5 score mapping was its only
    // subject — the two-rows-one-session shape it accidentally relied on is the exact page-shape defect
    // that card removed (one session owning a page). The rows therefore come from two sessions now, so
    // the score-mapping proof stays alive, and the case immediately below carries the new rule.
    const { fake, semanticCalls, keywordCalls } = makeVectorFake(() => ({
      events: [
        { id: "ev-1", session_id: "ses-9", content: "first hit content is here", rank: 0.91 },
        { id: "ev-2", session_id: "ses-10", content: "second hit content", rank: 0.42 },
      ],
    }));
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", httpClient: fake.client, vectorSearch: true });
    const results = await backend.search("/proj/demo", { query: "  LCM B.1 B.2 priorita plan  " });

    expect(semanticCalls()).toHaveLength(1);
    expect(keywordCalls()).toHaveLength(0);
    expect(semanticCalls()[0].path).toBe(
      `/api/v1/me/sessions/events/semantic-search?q=${encodeURIComponent("LCM B.1 B.2 priorita plan")}&limit=30`,
    );
    expect(results).toEqual([
      {
        path: "stash://session/ses-9",
        lineStart: 1,
        lineEnd: 1,
        snippet: "first hit content is here",
        score: 0.91,
        backend: "stash",
      },
      {
        path: "stash://session/ses-10",
        lineStart: 1,
        lineEnd: 1,
        snippet: "second hit content",
        score: 0.42,
        backend: "stash",
      },
    ]);
  });

  /*
  FNXC:StashResultHygiene 2026-11-21-13:10 (RUFU-1088):
  The companion to the case above, and the reason it was rewritten rather than deleted: two semantic
  hits from ONE session now deliver ONE row. The cap keys on `session_id`, so a page of hits from a
  single busy session cannot occupy more than a slot, which is the measured 9-of-10 defect on the
  vector branch too.
  */
  it("2b. semantic hits from ONE session deliver one row (per-session cap on the vector branch)", async () => {
    const { fake, semanticCalls, keywordCalls } = makeVectorFake(() => ({
      events: [
        { id: "ev-1", session_id: "ses-9", content: "first hit content is here", rank: 0.91 },
        { id: "ev-2", session_id: "ses-9", content: "second hit content", rank: 0.42 },
      ],
    }));
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", httpClient: fake.client, vectorSearch: true });
    const results = await backend.search("/proj/demo", { query: "LCM B.1 B.2 priorita plan", limit: 5 });
    expect(semanticCalls()).toHaveLength(1);
    expect(keywordCalls()).toHaveLength(0);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ path: "stash://session/ses-9", snippet: "first hit content is here", score: 0.91 });
  });

  it("3. flag on + multi-word + semantic 404 (unpatched server) → keyword fallback with normalized q; negative-cached within TTL; retried after TTL", async () => {
    const { fake, semanticCalls, keywordCalls } = makeVectorFake(
      stashStatus(404),
      () => ({ results: [{ id: "kw-1", content: "keyword hit", session_id: "kw-ses" }] }),
    );
    let nowMs = 1_000;
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", now: () => nowMs, httpClient: fake.client, vectorSearch: true });

    const results = await backend.search("/proj/demo", { query: "LCM B.1 B.2 priorita plan" });
    expect(semanticCalls()).toHaveLength(1);
    expect(keywordCalls()).toHaveLength(1);
    expect(keywordCalls()[0].path).toBe("/api/v1/me/sessions/events/search?q=LCM&limit=30");
    expect(results).toEqual([
      {
        path: "stash://session/kw-ses",
        lineStart: 1,
        lineEnd: 1,
        snippet: "keyword hit",
        score: 2,
        backend: "stash",
      },
    ]);

    // Second multi-word call within the TTL: no semantic attempt (negative cache).
    await backend.search("/proj/demo", { query: "other multi word query" });
    expect(semanticCalls()).toHaveLength(1);
    expect(keywordCalls()).toHaveLength(2);

    // After the 1h TTL expires: the semantic URL is retried.
    nowMs += VECTOR_TTL_MS + 1;
    await backend.search("/proj/demo", { query: "yet another multi word" });
    expect(semanticCalls()).toHaveLength(2);
    expect(keywordCalls()).toHaveLength(3);
  });

  /*
  FNXC:StashReadAuth 2026-11-12-20:09 (RUFU-994 Step 5):
  The definitive-no-vector set was {404, 405, 501, 503}; 401 and 403 now join it. This is the widened
  truth, not a weakened assertion: cases 3-5 above still hold unchanged, and case 5's transient list
  (422/500/network/malformed/empty) still re-attempts on EVERY call. What changes is that a refused
  credential stops costing one semantic request per recall turn — the operator measured 2 334 x 401
  from one process, because the fall-through to keyword made the refusal invisible and the next turn
  asked again. The keyword fallback and the TTL re-probe are asserted in the same case so the
  suppression cannot silently become permanent.
  */
  it.each([[401], [403]])("4b. flag on + multi-word + semantic %i (refused credential) → keyword fallback still runs; semantic suppressed within the TTL window; re-probed after it", async (status) => {
    const { fake, semanticCalls, keywordCalls } = makeVectorFake(stashStatus(status), () => ({
      results: [{ id: `kw-${status}`, content: "keyword hit", session_id: "kw-ses" }],
    }));
    let nowMs = 1_000;
    const backend = new StashMemoryBackend({
      baseUrl: "http://stash-refused.test",
      apiKey: "resolved-key",
      now: () => nowMs,
      httpClient: fake.client,
      vectorSearch: true,
    });

    const results = await backend.search("/proj/demo", { query: "multi word query here" });
    expect(semanticCalls()).toHaveLength(1);
    // The keyword lane is NOT suppressed by a semantic refusal — that is the fail-closed contract.
    expect(keywordCalls()).toHaveLength(1);
    expect(results.map((r) => r.snippet)).toEqual(["keyword hit"]);
    expect(getStashReadOutcome("http://stash-refused.test", "semantic-search")?.code).toBe("refused-auth");

    // Next turn inside the window: the refused request is not repeated.
    nowMs += 60_000;
    await backend.search("/proj/demo", { query: "another multi word query" });
    expect(semanticCalls()).toHaveLength(1);
    expect(keywordCalls()).toHaveLength(2);

    // After the window the lane is probed again, which is how a rotated key comes back.
    nowMs += STASH_VECTOR_CAPABILITY_TTL_MS + 1;
    await backend.search("/proj/demo", { query: "third multi word query" });
    expect(semanticCalls()).toHaveLength(2);
    expect(keywordCalls()).toHaveLength(3);
  });

  it("4c. flag on + no key at all → records key-unresolved, not refused-auth, and still suppresses", async () => {
    const { fake, semanticCalls, keywordCalls } = makeVectorFake(stashStatus(401), () => ({ results: [] }));
    let nowMs = 1_000;
    const backend = new StashMemoryBackend({
      baseUrl: "http://stash-nokey.test",
      now: () => nowMs,
      httpClient: fake.client,
      vectorSearch: true,
    });

    await backend.search("/proj/demo", { query: "multi word query here" });
    expect(semanticCalls()).toHaveLength(1);
    expect(keywordCalls()).toHaveLength(1);
    // Our own missing credential names a different knob than Stash refusing a key it received.
    expect(getStashReadOutcome("http://stash-nokey.test", "semantic-search")?.code).toBe("key-unresolved");
    // The fake answers the keyword lane, so the two endpoints carry independent records — a
    // semantic failure is never attributed to the keyword route (Step 3's per-endpoint rule).
    expect(getStashReadOutcome("http://stash-nokey.test", "keyword-search")?.code).toBe("no-match");

    nowMs += 60_000;
    await backend.search("/proj/demo", { query: "another multi word query" });
    expect(semanticCalls()).toHaveLength(1);
    expect(keywordCalls()).toHaveLength(2);
  });

  it("4. flag on + multi-word + semantic 503 (embedder unconfigured) → keyword fallback; negative cached within TTL", async () => {
    const { fake, semanticCalls, keywordCalls } = makeVectorFake(stashStatus(503), () => ({ results: [] }));
    let nowMs = 1_000;
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", now: () => nowMs, httpClient: fake.client, vectorSearch: true });

    await backend.search("/proj/demo", { query: "two word query" });
    expect(semanticCalls()).toHaveLength(1);
    expect(keywordCalls()).toHaveLength(1);

    nowMs += 60_000; // within TTL — suppressed
    await backend.search("/proj/demo", { query: "three word query now" });
    expect(semanticCalls()).toHaveLength(1);
    expect(keywordCalls()).toHaveLength(2);
  });

  it.each([
    ["500 error", stashStatus(500)],
    [
      "network error",
      () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:3456");
      },
    ],
    ["malformed body (empty 2xx resolves null)", () => null],
    ["malformed body (results not an array)", () => ({ results: "nope" })],
    ["empty result list", () => ({ events: [] })],
  ])("5. %s → keyword fallback on EVERY call (never negatively cached)", async (_label, semanticImpl) => {
    const { fake, semanticCalls, keywordCalls } = makeVectorFake(semanticImpl, () => ({ results: [] }));
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", httpClient: fake.client, vectorSearch: true });

    await backend.search("/proj/demo", { query: "first two words" });
    await backend.search("/proj/demo", { query: "second pair words" });
    expect(semanticCalls()).toHaveLength(2);
    expect(keywordCalls()).toHaveLength(2);
  });

  it("6. flag on + single-word query → keyword only; semantic URL never called", async () => {
    const { fake, semanticCalls, keywordCalls } = makeVectorFake(() => {
      throw new Error("semantic endpoint must not be called for single-word queries");
    });
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", httpClient: fake.client, vectorSearch: true });
    await backend.search("/proj/demo", { query: "postgres" });
    await backend.search("/proj/demo", { query: "B.1" });
    expect(semanticCalls()).toHaveLength(0);
    expect(keywordCalls()).toHaveLength(2);
    expect(keywordCalls()[0].path).toBe("/api/v1/me/sessions/events/search?q=postgres&limit=30");
    // RUFU-121 normalization strips punctuation: "B.1" → "B1".
    expect(keywordCalls()[1].path).toBe("/api/v1/me/sessions/events/search?q=B1&limit=30");
  });

  it("7. semantic hits with rank missing/null → score 1.0; server order preserved", async () => {
    const { fake, semanticCalls, keywordCalls } = makeVectorFake(() => ({
      events: [
        { id: "a", content: "no rank field" },
        { id: "b", content: "explicit null rank", rank: null },
        { id: "c", content: "real rank", rank: 0.77 },
      ],
    }));
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", httpClient: fake.client, vectorSearch: true });
    const results = await backend.search("/proj/demo", { query: "multi word query" });

    expect(semanticCalls()).toHaveLength(1);
    expect(keywordCalls()).toHaveLength(0);
    expect(results.map((r) => r.score)).toEqual([1.0, 1.0, 0.77]);
    expect(results.map((r) => r.path)).toEqual(["stash://event/a", "stash://event/b", "stash://event/c"]);
  });

  it("8. resolveMemoryBackend materializes the vector flag; shared registry default instance stays disabled", () => {
    const on = resolveMemoryBackend({ memoryBackendType: "stash", stashVectorSearch: true });
    expect(on).toBeInstanceOf(StashMemoryBackend);
    expect((on as { vectorSearch: boolean }).vectorSearch).toBe(true);

    const offDefault = resolveMemoryBackend({ memoryBackendType: "stash" });
    expect(offDefault).toBeInstanceOf(StashMemoryBackend);
    expect((offDefault as { vectorSearch: boolean }).vectorSearch).toBe(false);

    const offExplicit = resolveMemoryBackend({ memoryBackendType: "stash", stashVectorSearch: false });
    expect((offExplicit as { vectorSearch: boolean }).vectorSearch).toBe(false);

    const shared = getMemoryBackend("stash");
    expect(shared).toBeInstanceOf(StashMemoryBackend);
    expect((shared as { vectorSearch: boolean }).vectorSearch).toBe(false);
  });

  it("9. fail-closed: semantic error AND keyword error → [] (no throw)", async () => {
    const { fake, semanticCalls, keywordCalls } = makeVectorFake(
      stashStatus(503),
      () => {
        throw new Error("Stash returned 500: kw down");
      },
    );
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", httpClient: fake.client, vectorSearch: true });
    const results = await backend.search("/proj/demo", { query: "two word query" });
    expect(results).toEqual([]);
    expect(semanticCalls()).toHaveLength(1);
    expect(keywordCalls()).toHaveLength(1);
  });
});

// FNXC:RUFU133StashScore 2026-08-25-20:17:
// RUFU-133: keyword-path relevance scoring contract (D5 companion to
// RUFU-126; docs/memory-plugin-contract.md §3.3.2). Invariants pinned here:
// three-tier comparable 0..1 mapping (server score → raw rank normalized by
// the result-set max rank → positional 2/1 fallback), [0,1] clamps, the
// maxRank == 0 guard (no divide-by-zero), per-item tier precedence, and the
// RUFU-121 URL contract byte-identical under the new scoring. Vector flag
// defaults false → the keyword path is deterministic in every case below.
describe("StashMemoryBackend.search relevance score (RUFU-133)", () => {
  const KEYWORD_PREFIX = "/api/v1/me/sessions/events/search";

  /** Reject exactly like the real transport seam for a non-2xx response. */
  function stashStatus(code: number): () => never {
    return () => {
      throw new Error(`Stash returned ${code}: body`);
    };
  }

  function keywordFake(impl: (path: string) => unknown = () => ({ results: [] })) {
    const fake = makeFakeHttp((path) => {
      if (path.startsWith(KEYWORD_PREFIX)) return answersAs("/proj/demo", impl(path));
      return null;
    });
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", httpClient: fake.client });
    const searchPath = () => fake.calls.filter((c) => c.path.startsWith(KEYWORD_PREFIX)).pop()?.path;
    return { fake, backend, searchPath };
  }

  /**
   * RUFU-121 URL-contract shape for query "postgres" (single word), with the RUFU-1146 read window:
   * the default page is 5 and the window asked for is 6x it. These cases are about score mapping, so
   * the window is fixture noise here; the page-size contract is pinned in `stash-read-window.test.ts`.
   */
  const POSTGRES_URL = "/api/v1/me/sessions/events/search?q=postgres&limit=30";

  it("1. server score present (numeric) → used verbatim", async () => {
    const { backend, searchPath } = keywordFake(() => ({
      results: [
        { id: "a", content: "alpha hit", score: 0.42 },
        { id: "b", content: "beta hit", score: 0.17 },
      ],
    }));
    const results = await backend.search("/proj/demo", { query: "postgres" });
    expect(results.map((r) => r.score)).toEqual([0.42, 0.17]);
    expect(searchPath()).toBe(POSTGRES_URL);
  });

  it("2. score out of range → clamped into [0,1] (1.7 → 1; -0.3 → 0)", async () => {
    const { backend, searchPath } = keywordFake(() => ({
      results: [
        { id: "a", content: "alpha hit", score: 1.7 },
        { id: "b", content: "beta hit", score: -0.3 },
      ],
    }));
    const results = await backend.search("/proj/demo", { query: "postgres" });
    expect(results.map((r) => r.score)).toEqual([1, 0]);
    expect(searchPath()).toBe(POSTGRES_URL);
  });

  it("3. rank only → normalized by the result-set max rank ([0.1, 0.05] → [1.0, 0.5])", async () => {
    const { backend, searchPath } = keywordFake(() => ({
      results: [
        { id: "a", content: "alpha hit", rank: 0.1 },
        { id: "b", content: "beta hit", rank: 0.05 },
      ],
    }));
    const results = await backend.search("/proj/demo", { query: "postgres" });
    expect(results.map((r) => r.score)).toEqual([1.0, 0.5]);
    expect(searchPath()).toBe(POSTGRES_URL);
  });

  it("4. all ranks zero → maxRank 0 → positional [2.0, 1.0], no divide-by-zero", async () => {
    const { backend, searchPath } = keywordFake(() => ({
      results: [
        { id: "a", content: "alpha hit", rank: 0 },
        { id: "b", content: "beta hit", rank: 0 },
      ],
    }));
    const results = await backend.search("/proj/demo", { query: "postgres" });
    expect(results.map((r) => r.score)).toEqual([2.0, 1.0]);
    expect(searchPath()).toBe(POSTGRES_URL);
  });

  it("5. single zero rank among positives → 0.0 and finite ([0.1, 0] → [1.0, 0])", async () => {
    const { backend, searchPath } = keywordFake(() => ({
      results: [
        { id: "a", content: "alpha hit", rank: 0.1 },
        { id: "b", content: "beta hit", rank: 0 },
      ],
    }));
    const results = await backend.search("/proj/demo", { query: "postgres" });
    const scores = results.map((r) => r.score);
    expect(scores).toEqual([1.0, 0]);
    for (const s of scores) expect(Number.isFinite(s)).toBe(true);
    expect(searchPath()).toBe(POSTGRES_URL);
  });

  it("6. no rank/score (undeployed server shape) → positional [2.0, 1.0, 1.0, 1.0] byte-identical", async () => {
    const { backend, searchPath } = keywordFake(() => ({
      results: [
        { id: "a", content: "alpha hit" },
        { id: "b", content: "beta hit" },
        { id: "c", content: "gamma hit" },
        { id: "d", content: "delta hit" },
      ],
    }));
    const results = await backend.search("/proj/demo", { query: "postgres" });
    expect(results.map((r) => r.score)).toEqual([2.0, 1.0, 1.0, 1.0]);
    expect(searchPath()).toBe(POSTGRES_URL);
  });

  it("7. mixed tiers → per-item precedence (A score 0.8 → 0.8; B rank 0.05 → 1.0; maxRank over ALL items)", async () => {
    const { backend, searchPath } = keywordFake(() => ({
      results: [
        { id: "a", content: "alpha hit", score: 0.8 },
        { id: "b", content: "beta hit", rank: 0.05 },
      ],
    }));
    const results = await backend.search("/proj/demo", { query: "postgres" });
    expect(results.map((r) => r.score)).toEqual([0.8, 1.0]);
    expect(searchPath()).toBe(POSTGRES_URL);
  });

  it("8. response under the results key vs the events key → identical mapping", async () => {
    const items = [
      { id: "a", content: "alpha hit", rank: 0.1 },
      { id: "b", content: "beta hit", rank: 0.05 },
    ];
    const underResults = keywordFake(() => ({ results: items }));
    const underEvents = keywordFake(() => ({ events: items }));
    const ra = await underResults.backend.search("/proj/demo", { query: "postgres" });
    const rb = await underEvents.backend.search("/proj/demo", { query: "postgres" });
    expect(ra).toEqual(rb);
    expect(ra.map((r) => r.score)).toEqual([1.0, 0.5]);
    expect(underResults.searchPath()).toBe(POSTGRES_URL);
    expect(underEvents.searchPath()).toBe(POSTGRES_URL);
  });

  it("9. empty results → []", async () => {
    const { backend, searchPath } = keywordFake(() => ({ results: [] }));
    const results = await backend.search("/proj/demo", { query: "postgres" });
    expect(results).toEqual([]);
    expect(searchPath()).toBe(POSTGRES_URL);
  });

  it("10. transport failure (rejects like the real seam) → [] (fail-closed, never throws)", async () => {
    const fake = makeFakeHttp(stashStatus(500));
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", httpClient: fake.client });
    const results = await backend.search("/proj/demo", { query: "postgres" });
    expect(results).toEqual([]);
    expect(fake.calls.map((c) => c.path)).toEqual([POSTGRES_URL]);
  });

  describe("stashRelevanceScore helper (direct unit cases, no HTTP)", () => {
    it.each([
      ["tier 1: numeric score used verbatim", { score: 0.42 }, 0, 1, 0.42],
      ["tier precedence: score beats rank when both present", { score: 0.3, rank: 0.1 }, 0, 0.1, 0.3],
      ["clamp upper: score 1.7 → 1", { score: 1.7 }, 0, 1, 1],
      ["clamp lower: score -0.3 → 0", { score: -0.3 }, 0, 1, 0],
      ["clamp edge: score exactly 0 stays tier 1 → 0", { score: 0 }, 0, 1, 0],
      ["clamp edge: score exactly 1 → 1", { score: 1 }, 0, 1, 1],
      ["tier 2: rank === maxRank → exactly 1.0", { rank: 0.5 }, 0, 0.5, 1.0],
      ["tier 2: rank normalized by max", { rank: 0.05 }, 1, 0.1, 0.5],
      ["tier 2: negative rank clamped to 0", { rank: -0.1 }, 0, 0.2, 0],
      ["maxRank 0 → positional first hit 2.0", { rank: 0 }, 0, 0, 2.0],
      ["maxRank 0 → positional rest 1.0", { rank: 0 }, 1, 0, 1.0],
      ["maxRank 0 → positional at idx 3 → 1.0", { rank: 0 }, 3, 0, 1.0],
      ["string-numeric score parsed like the vector path", { score: "0.42" }, 0, 1, 0.42],
      ["string-numeric rank parsed like the vector path", { rank: "0.1" }, 0, 0.2, 0.5],
      ["NaN score → absent, falls through to tier 2", { score: NaN, rank: 0.1 }, 0, 0.1, 1.0],
      ["NaN score + NaN rank → positional", { score: NaN, rank: NaN }, 0, 0, 2.0],
      ["null score → absent, falls through to tier 2", { score: null, rank: 0.5 }, 1, 0.5, 1.0],
      ["null score + null rank → positional", { score: null, rank: null }, 2, 1, 1.0],
      ["undefined rank/score → positional first hit", {}, 0, 1, 2.0],
      ["non-numeric string score → absent, falls through to tier 2", { score: "abc", rank: 0.1 }, 0, 0.1, 1.0],
      ["empty string score → absent, falls through to tier 2", { score: "", rank: 0.1 }, 0, 0.1, 1.0],
      ["object score → absent, falls through to positional", { score: { v: 1 } }, 0, 0, 2.0],
      ["Infinity score → not finite → absent → positional", { score: Infinity }, 0, 1, 2.0],
    ])("%s", (_label, item, idx, maxRank, expected) => {
      expect(stashRelevanceScore(item as { rank?: unknown; score?: unknown }, idx, maxRank)).toBe(expected);
    });
  });
});

describe("queryStashEvents (RUFU-121 Step 2)", () => {
  it("builds the structured event-query path with all filters and defaults", async () => {
    const fake = makeFakeHttp(() => ({ events: [{ id: "e1" }], has_more: true }));
    const result = await queryStashEvents("http://stash.test", "k", {
      agentName: "fusion",
      sessionId: "s1",
      eventType: "note",
      after: "2026-01-01T00:00:00Z",
      before: "2026-02-01T00:00:00Z",
      limit: 10,
      order: "asc",
    }, fake.client);
    expect(fake.calls[0].path).toBe(
      "/api/v1/me/sessions/events?agent_name=fusion&session_id=s1&event_type=note"
      + "&after=2026-01-01T00%3A00%3A00Z&before=2026-02-01T00%3A00%3A00Z&limit=10&order=asc",
    );
    expect(result).toEqual({ events: [{ id: "e1" }], hasMore: true });
  });

  it("applies the default limit=50 and order=desc when omitted", async () => {
    const fake = makeFakeHttp(() => ({ events: [] }));
    await queryStashEvents("http://stash.test", "k", {}, fake.client);
    expect(fake.calls[0].path).toBe("/api/v1/me/sessions/events?limit=50&order=desc");
  });

  it("clamps limit into Stash's 1..200 hard limit", async () => {
    const fake = makeFakeHttp(() => ({ events: [] }));
    await queryStashEvents("http://stash.test", "k", { limit: 500 }, fake.client);
    expect(fake.calls[0].path).toBe("/api/v1/me/sessions/events?limit=200&order=desc");
    await queryStashEvents("http://stash.test", "k", { limit: 0 }, fake.client);
    expect(fake.calls[1].path).toBe("/api/v1/me/sessions/events?limit=1&order=desc");
  });

  it("degrades a malformed/missing events payload to [] and hasMore=false", async () => {
    const fakeNull = makeFakeHttp(() => null);
    await expect(queryStashEvents("http://stash.test", "k", {}, fakeNull.client)).resolves.toEqual({
      events: [],
      hasMore: false,
    });
    const fakeNoEvents = makeFakeHttp(() => ({ has_more: true }));
    await expect(queryStashEvents("http://stash.test", "k", {}, fakeNoEvents.client)).resolves.toEqual({
      events: [],
      hasMore: true,
    });
  });

  it("propagates transport errors to the caller (caller owns degradation)", async () => {
    const fake = makeFakeHttp(() => { throw new Error("Stash returned 500"); });
    await expect(queryStashEvents("http://stash.test", "k", {}, fake.client)).rejects.toThrow("500");
  });
});

describe("deleteStashChatSession (RUFU-130 by-id lookup)", () => {
  it("soft-deletes the row found by the single-shot by-id lookup (no list call)", async () => {
    const fake = makeFakeHttp((path) => {
      if (path === "/api/v1/me/sessions/chat-ses-1") return { id: "row-1", session_id: "chat-ses-1" };
      // Any session-list call (a regression to the scan) gets the null
      // default → not-found → this exact-sequence assertion goes red.
      return null;
    });
    const result = await deleteStashChatSession("http://stash.test", "k", "chat-ses-1", fake.client);
    expect(result).toEqual({ deleted: true, status: "ok" });
    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /api/v1/me/sessions/chat-ses-1",
      "DELETE /api/v1/me/sessions/row-1",
    ]);
  });

  it("accepts a numeric row id from the lookup payload", async () => {
    const fake = makeFakeHttp((path) => {
      if (path === "/api/v1/me/sessions/s") return { id: 42, session_id: "s" };
      return null;
    });
    const result = await deleteStashChatSession("http://stash.test", "k", "s", fake.client);
    expect(result).toEqual({ deleted: true, status: "ok" });
    expect(fake.calls[1].path).toBe("/api/v1/me/sessions/42");
  });

  it("resolves not-found on a lookup 404 — exactly one call, no DELETE", async () => {
    const fake = makeFakeHttp(() => { throw new Error("Stash returned 404: Not Found"); });
    await expect(deleteStashChatSession("http://stash.test", "k", "s", fake.client)).resolves.toEqual({
      deleted: false,
      status: "not-found",
    });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({ method: "GET", path: "/api/v1/me/sessions/s" });
  });

  it("resolves skipped on a lookup network/500 error — never throws", async () => {
    const fake = makeFakeHttp(() => { throw new Error("Stash returned 500: Internal"); });
    await expect(deleteStashChatSession("http://stash.test", "k", "s", fake.client)).resolves.toEqual({
      deleted: false,
      status: "skipped",
    });
    expect(fake.calls).toHaveLength(1);
  });

  it.each([
    ["a missing id", {}],
    ["a null id", { id: null, session_id: "s" }],
  ])("resolves not-found WITHOUT a DELETE when the lookup 200 has %s", async (_label, payload) => {
    const fake = makeFakeHttp((path) => (path === "/api/v1/me/sessions/s" ? payload : null));
    const result = await deleteStashChatSession("http://stash.test", "k", "s", fake.client);
    expect(result).toEqual({ deleted: false, status: "not-found" });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].method).toBe("GET");
  });

  it("classifies DELETE-side failures after a found row: 404 → not-found, 500 → skipped", async () => {
    const fakeDelete404 = makeFakeHttp((path) => {
      if (path === "/api/v1/me/sessions/s") return { id: "row-1", session_id: "s" };
      throw new Error("Stash returned 404: Not Found");
    });
    await expect(deleteStashChatSession("http://stash.test", "k", "s", fakeDelete404.client)).resolves.toEqual({
      deleted: false,
      status: "not-found",
    });
    expect(fakeDelete404.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /api/v1/me/sessions/s",
      "DELETE /api/v1/me/sessions/row-1",
    ]);
    const fakeDelete500 = makeFakeHttp((path) => {
      if (path === "/api/v1/me/sessions/s") return { id: "row-1", session_id: "s" };
      throw new Error("Stash returned 500: Internal");
    });
    await expect(deleteStashChatSession("http://stash.test", "k", "s", fakeDelete500.client)).resolves.toEqual({
      deleted: false,
      status: "skipped",
    });
    expect(fakeDelete500.calls).toHaveLength(2);
  });

  it("percent-encodes the session id in the lookup path", async () => {
    const fake = makeFakeHttp(() => { throw new Error("Stash returned 404: Not Found"); });
    await expect(deleteStashChatSession("http://stash.test", "k", "chat a b", fake.client)).resolves.toEqual({
      deleted: false,
      status: "not-found",
    });
    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /api/v1/me/sessions/chat%20a%20b",
    ]);
  });
});

/** 200 unrelated filler rows — a full page that keeps the scan moving. */
function fillerRows(count: number, prefix = "filler") {
  return Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i}`, session_id: `${prefix}-${i}` }));
}

describe("deleteStashChatSessions (RUFU-125 Step 1)", () => {
  it("returns a zeroed result with ZERO HTTP for empty / all-blank / duplicate-only ids", async () => {
    const empty = makeFakeHttp();
    await expect(deleteStashChatSessions("http://stash.test", "k", [], { http: empty.client })).resolves.toEqual({
      targets: 0, matched: 0, deleted: 0, pagesScanned: 0, truncated: false,
    });
    expect(empty.calls).toHaveLength(0);

    const blanks = makeFakeHttp();
    await expect(
      deleteStashChatSessions("http://stash.test", "k", ["", "   ", "\t"], { http: blanks.client }),
    ).resolves.toEqual({ targets: 0, matched: 0, deleted: 0, pagesScanned: 0, truncated: false });
    expect(blanks.calls).toHaveLength(0);
  });

  it("collapses duplicate ids into one target before any HTTP", async () => {
    const fake = makeFakeHttp((path, method) => {
      if (method === "GET") return { sessions: [{ id: "row-1", session_id: "chat-dup" }] };
      return null;
    });
    const result = await deleteStashChatSessions(
      "http://stash.test", "k", ["chat-dup", "chat-dup", "chat-dup"], { http: fake.client },
    );
    expect(result).toEqual({ targets: 1, matched: 1, deleted: 1, pagesScanned: 1, truncated: false });
    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /api/v1/me/sessions?limit=200&offset=0",
      "DELETE /api/v1/me/sessions/row-1",
    ]);
  });

  it("single-page match: exact GET path, one percent-encoded DELETE per matched row, unrelated rows untouched", async () => {
    const fake = makeFakeHttp((path, method) => {
      if (method === "GET") {
        expect(path).toBe("/api/v1/me/sessions?limit=200&offset=0");
        return {
          sessions: [
            { id: "row a/b", session_id: "chat-aaa" },
            { id: "row-2", session_id: "unrelated" },
            { id: "row-3", session_id: "chat-bbb" },
          ],
        };
      }
      return null; // DELETE → 204
    });
    const result = await deleteStashChatSessions("http://stash.test", "k", ["chat-aaa", "chat-bbb"], { http: fake.client });
    expect(result).toEqual({ targets: 2, matched: 2, deleted: 2, pagesScanned: 1, truncated: false });
    const deletes = fake.calls.filter((c) => c.method === "DELETE").map((c) => c.path);
    expect(deletes).toContain("/api/v1/me/sessions/row%20a%2Fb"); // percent-encoded row id
    expect(deletes).toContain("/api/v1/me/sessions/row-3");
    expect(deletes).not.toContain("/api/v1/me/sessions/row-2"); // unrelated row untouched
    expect(deletes).toHaveLength(2);
  });

  it("window-limitation proof: a target only present on page 2 (offset=200) is found and deleted", async () => {
    const page1 = fillerRows(200); // full page, no target
    const page2 = [{ id: "row-p2", session_id: "chat-page2" }];
    const fake = makeFakeHttp((path, method) => {
      if (method !== "GET") return null;
      const offset = Number(path.match(/offset=(\d+)/)?.[1] ?? 0);
      return { sessions: offset === 0 ? page1 : page2 };
    });
    const result = await deleteStashChatSessions("http://stash.test", "k", ["chat-page2"], { http: fake.client });
    expect(result).toEqual({ targets: 1, matched: 1, deleted: 1, pagesScanned: 2, truncated: false });
    const gets = fake.calls.filter((c) => c.method === "GET").map((c) => c.path);
    expect(gets).toEqual(["/api/v1/me/sessions?limit=200&offset=0", "/api/v1/me/sessions?limit=200&offset=200"]);
    expect(fake.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual(
      ["/api/v1/me/sessions/row-p2"],
    );
  });

  it("early stop: all targets matched on page 1 → NO second GET", async () => {
    const fake = makeFakeHttp((path, method) => {
      if (method !== "GET") return null;
      return { sessions: [{ id: "row-1", session_id: "chat-only" }, ...fillerRows(199)] };
    });
    const result = await deleteStashChatSessions("http://stash.test", "k", ["chat-only"], { http: fake.client });
    expect(result).toEqual({ targets: 1, matched: 1, deleted: 1, pagesScanned: 1, truncated: false });
    expect(fake.calls.filter((c) => c.method === "GET")).toHaveLength(1);
  });

  it("window exhausted: a short page (< 200 rows) stops the scan, truncated: false", async () => {
    const fake = makeFakeHttp((path, method) => {
      if (method !== "GET") return null;
      const offset = Number(path.match(/offset=(\d+)/)?.[1] ?? 0);
      return { sessions: offset === 0 ? fillerRows(150) : [] };
    });
    const result = await deleteStashChatSessions("http://stash.test", "k", ["never-listed"], { http: fake.client });
    expect(result).toEqual({ targets: 1, matched: 0, deleted: 0, pagesScanned: 1, truncated: false });
    // Unmatched target remains un-deleted; the short page proves the window is exhausted.
    expect(fake.calls.filter((c) => c.method === "GET")).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
  });

  it("maxPages cap: default 10 pages, then truncated; opts.maxPages=2 override honored", async () => {
    // Fake that always returns a full 200-row page of unrelated rows.
    const makeAlwaysFull = () => makeFakeHttp((path, method) =>
      method === "GET" ? { sessions: fillerRows(200) } : null);

    const defaultFake = makeAlwaysFull();
    const defaultResult = await deleteStashChatSessions("http://stash.test", "k", ["never-listed"], { http: defaultFake.client });
    expect(DEFAULT_STASH_BULK_MAX_PAGES).toBe(10);
    expect(defaultResult).toEqual({
      targets: 1, matched: 0, deleted: 0, pagesScanned: 10, truncated: true,
    });
    expect(defaultFake.calls.filter((c) => c.method === "GET")).toHaveLength(10);
    expect(defaultFake.calls.filter((c) => c.method === "GET").at(-1)?.path)
      .toBe("/api/v1/me/sessions?limit=200&offset=1800");

    const cappedFake = makeAlwaysFull();
    const cappedResult = await deleteStashChatSessions(
      "http://stash.test", "k", ["never-listed"], { http: cappedFake.client, maxPages: 2 },
    );
    expect(cappedResult).toEqual({ targets: 1, matched: 0, deleted: 0, pagesScanned: 2, truncated: true });
    expect(cappedFake.calls.filter((c) => c.method === "GET")).toHaveLength(2);
  });

  it("null-id rows (already soft-deleted) are never matchable: no DELETE, slot still consumed", async () => {
    const fake = makeFakeHttp((path, method) => {
      if (method !== "GET") return null;
      return {
        sessions: [
          { id: null, session_id: "chat-gone" }, // already soft-deleted
          ...fillerRows(199),
        ],
      };
    });
    const result = await deleteStashChatSessions("http://stash.test", "k", ["chat-gone"], { http: fake.client });
    expect(result.deleted).toBe(0);
    expect(result.pagesScanned).toBe(1);
    expect(fake.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
  });

  it("GET failure on page 2 → partial result from page 1, no throw, truncated: true", async () => {
    const fake = makeFakeHttp((path, method) => {
      if (method !== "GET") return null;
      const offset = Number(path.match(/offset=(\d+)/)?.[1] ?? 0);
      if (offset === 0) {
        return { sessions: [{ id: "row-1", session_id: "chat-p1" }, ...fillerRows(199)] };
      }
      throw new Error("Stash returned 500: boom");
    });
    const result = await deleteStashChatSessions(
      "http://stash.test", "k", ["chat-p1", "chat-p2"], { http: fake.client },
    );
    expect(result).toEqual({ targets: 2, matched: 1, deleted: 1, pagesScanned: 2, truncated: true });
  });

  it("GET failure on page 1 → zeroed partial, no throw, truncated: true", async () => {
    const fake = makeFakeHttp((path, method) => {
      if (method !== "GET") return null;
      throw new Error("network down");
    });
    await expect(
      deleteStashChatSessions("http://stash.test", "k", ["chat-a"], { http: fake.client }),
    ).resolves.toEqual({ targets: 1, matched: 0, deleted: 0, pagesScanned: 1, truncated: true });
  });

  it("DELETE 404 on one row → not counted deleted, remaining rows still attempted", async () => {
    const fake = makeFakeHttp((path, method) => {
      if (method !== "DELETE") {
        return { sessions: [
          { id: "row-a", session_id: "chat-a" },
          { id: "row-b", session_id: "chat-b" },
        ] };
      }
      if (path === "/api/v1/me/sessions/row-a") throw new Error("Stash returned 404: Not Found");
      return null; // row-b DELETE → 204
    });
    const result = await deleteStashChatSessions("http://stash.test", "k", ["chat-a", "chat-b"], { http: fake.client });
    expect(result).toEqual({ targets: 2, matched: 2, deleted: 1, pagesScanned: 1, truncated: false });
    const deletes = fake.calls.filter((c) => c.method === "DELETE").map((c) => c.path);
    expect(deletes).toEqual(["/api/v1/me/sessions/row-a", "/api/v1/me/sessions/row-b"]);
  });

  it("DELETE network error on one row → same: not counted, remaining rows still attempted", async () => {
    const fake = makeFakeHttp((path, method) => {
      if (method !== "DELETE") {
        return { sessions: [
          { id: "row-a", session_id: "chat-a" },
          { id: "row-b", session_id: "chat-b" },
        ] };
      }
      if (path === "/api/v1/me/sessions/row-a") throw new Error("ECONNRESET");
      return null;
    });
    await expect(
      deleteStashChatSessions("http://stash.test", "k", ["chat-a", "chat-b"], { http: fake.client }),
    ).resolves.toEqual({ targets: 2, matched: 2, deleted: 1, pagesScanned: 1, truncated: false });
    expect(fake.calls.filter((c) => c.method === "DELETE").map((c) => c.path))
      .toEqual(["/api/v1/me/sessions/row-a", "/api/v1/me/sessions/row-b"]);
  });

  it("accepts a numeric row id (String-converted) and never rejects even under total transport failure", async () => {
    const numeric = makeFakeHttp((path, method) => {
      if (method !== "DELETE") return { sessions: [{ id: 4242, session_id: "chat-num" }] };
      return null;
    });
    const numericResult = await deleteStashChatSessions("http://stash.test", "k", ["chat-num"], { http: numeric.client });
    expect(numericResult.deleted).toBe(1);
    expect(numeric.calls.find((c) => c.method === "DELETE")?.path).toBe("/api/v1/me/sessions/4242");

    // Settles (never rejects) under total transport failure.
    const dead = makeFakeHttp(() => { throw new Error("Stash returned 503"); });
    await expect(deleteStashChatSessions("http://stash.test", "k", ["chat-x"], { http: dead.client })).resolves.toEqual({
      targets: 1, matched: 0, deleted: 0, pagesScanned: 1, truncated: true,
    });
  });
});

/** Minimal structural store for the bulkDeleteStashChatSessions wrapper tests. */
function makeBulkTestStore(
  settings: Record<string, unknown> | { reject: Error },
  secrets?: { id: string; key: string },
) {
  const store = {
    getSettings: vi.fn(async () => {
      if (typeof settings === "object" && "reject" in settings) throw settings.reject;
      return settings;
    }),
  };
  if (secrets) {
    store.getSecretsStore = vi.fn(async () => ({
      listSecrets: vi.fn(async () => [{ id: secrets.id, key: "stash-api-key" }]),
      revealSecret: vi.fn(async () => ({ plaintextValue: secrets.key })),
    }));
  }
  return store;
}

describe("bulkDeleteStashChatSessions (RUFU-125 Step 1)", () => {
  const STASH_SETTINGS = { memoryEnabled: true, memoryBackendType: "stash", stashUrl: "http://stash.test" };

  it("skips memory-disabled with zero HTTP", async () => {
    const store = makeBulkTestStore({ memoryEnabled: false, memoryBackendType: "stash" });
    const fake = makeFakeHttp();
    await expect(
      bulkDeleteStashChatSessions(store as StashBulkDeleteStore, ["chat-1"], { http: fake.client }),
    ).resolves.toEqual({ skipped: true, skipReason: "memory-disabled" });
    expect(fake.calls).toHaveLength(0);
  });

  it("skips a non-stash backend with zero HTTP", async () => {
    const store = makeBulkTestStore({ memoryEnabled: true, memoryBackendType: "file" });
    const fake = makeFakeHttp();
    await expect(
      bulkDeleteStashChatSessions(store as StashBulkDeleteStore, ["chat-1"], { http: fake.client }),
    ).resolves.toEqual({ skipped: true, skipReason: "non-stash-backend" });
    expect(fake.calls).toHaveLength(0);
  });

  it("skips unresolvable credentials (stash + url, no key, no secrets store) with zero HTTP", async () => {
    const store = makeBulkTestStore(STASH_SETTINGS);
    const fake = makeFakeHttp();
    await expect(
      bulkDeleteStashChatSessions(store as StashBulkDeleteStore, ["chat-1"], { http: fake.client }),
    ).resolves.toEqual({ skipped: true, skipReason: "unresolvable-credentials" });
    expect(fake.calls).toHaveLength(0);
  });

  it("explicit settings.stashApiKey → full paged flow reaches the http client", async () => {
    const store = makeBulkTestStore({ ...STASH_SETTINGS, stashApiKey: "sk-explicit" });
    const fake = makeFakeHttp((path, method) => {
      if (method !== "DELETE") return { sessions: [{ id: "row-1", session_id: "chat-1" }] };
      return null;
    });
    const summary = await bulkDeleteStashChatSessions(store as StashBulkDeleteStore, ["chat-1"], { http: fake.client });
    expect(summary).toEqual({
      skipped: false,
      result: { targets: 1, matched: 1, deleted: 1, pagesScanned: 1, truncated: false },
    });
    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /api/v1/me/sessions?limit=200&offset=0",
      "DELETE /api/v1/me/sessions/row-1",
    ]);
  });

  it("secrets-store path (listSecrets → revealSecret) resolves the key and invokes http", async () => {
    const store = makeBulkTestStore(STASH_SETTINGS, { id: "uuid-1", key: "sk-secret" }) as StashBulkDeleteStore & {
      getSecretsStore: ReturnType<typeof vi.fn>;
    };
    const fake = makeFakeHttp((path, method) => {
      if (method !== "DELETE") return { sessions: [{ id: "row-1", session_id: "chat-1" }] };
      return null;
    });
    const summary = await bulkDeleteStashChatSessions(store, ["chat-1"], { http: fake.client });
    expect(summary.skipped).toBe(false);
    expect(store.getSecretsStore).toHaveBeenCalledTimes(1);
    expect(fake.calls).toHaveLength(2);
  });

  it("blank/absent stashUrl does NOT skip — the sync proceeds against the resolved default URL", async () => {
    // RUFU-121's url-fix contract: a blank URL must never turn the sync into
    // a silent no-op; it falls back to DEFAULT_STASH_URL (mirrors
    // resolveMemoryBackend). The injected fake observes the path contract;
    // the base-URL fallback is the same DEFAULT_STASH_URL constant the route
    // sync and the real transport share.
    const blank = makeBulkTestStore({ memoryEnabled: true, memoryBackendType: "stash", stashUrl: "   ", stashApiKey: "sk-explicit" });
    const absent = makeBulkTestStore({ memoryEnabled: true, memoryBackendType: "stash", stashApiKey: "sk-explicit" });
    for (const store of [blank, absent]) {
      const fake = makeFakeHttp((path, method) => {
        if (method !== "DELETE") return { sessions: [{ id: "row-1", session_id: "chat-1" }] };
        return null;
      });
      const summary = await bulkDeleteStashChatSessions(store as StashBulkDeleteStore, ["chat-1"], { http: fake.client });
      expect(summary.skipped).toBe(false);
      expect(fake.calls[0]?.path).toBe("/api/v1/me/sessions?limit=200&offset=0");
    }
  });

  it("getSettings rejection → skip settings-error, no throw, zero HTTP", async () => {
    const store = makeBulkTestStore({ reject: new Error("db down") });
    const fake = makeFakeHttp();
    await expect(
      bulkDeleteStashChatSessions(store as StashBulkDeleteStore, ["chat-1"], { http: fake.client }),
    ).resolves.toEqual({ skipped: true, skipReason: "settings-error" });
    expect(fake.calls).toHaveLength(0);
  });

  it("empty / blank-only ids → skip no-sessions (with resolvable credentials), zero HTTP", async () => {
    const store = makeBulkTestStore({ ...STASH_SETTINGS, stashApiKey: "sk-explicit" });
    const fake = makeFakeHttp();
    await expect(
      bulkDeleteStashChatSessions(store as StashBulkDeleteStore, [], { http: fake.client }),
    ).resolves.toEqual({ skipped: true, skipReason: "no-sessions" });
    expect(fake.calls).toHaveLength(0);
    const blanks = makeFakeHttp();
    await expect(
      bulkDeleteStashChatSessions(store as StashBulkDeleteStore, ["", "  "], { http: blanks.client }),
    ).resolves.toEqual({ skipped: true, skipReason: "no-sessions" });
    expect(blanks.calls).toHaveLength(0);
  });
});

/*
FNXC:StashMemoryIndex 2026-12-06-01:55 (operator invariant, docs/memory-backend-integration.md section 8.2):
`indexMemoryFileSections` is the transport half of the approved shape: files stay the only writable store and
Stash holds a derived index over them. These cases pin what the caller's manifest correctness depends on —
the event type that keeps Stash's own curator asleep, the per-file `session_id` that makes a file's rows one
addressable set, the metadata the read side needs to answer "which section, which lines, which generation",
the batch ceiling, and above all that a refused publish ANSWERS instead of throwing, because a caller that
caught an exception and still marked its rows sent would make a memory file permanently unsearchable with no
error anywhere.
*/
describe("StashMemoryBackend indexMemoryFileSections (derived file index)", () => {
  const section = (over: Record<string, unknown> = {}): any => ({
    sessionId: "fusion-mem:Demo-abcdef0123:memory-md:0123456789",
    content: "## Rule\nBody.",
    sourcePath: "MEMORY.md",
    heading: "Rule",
    lineStart: 5,
    lineEnd: 6,
    contentSha256: "c0ffee",
    fileSha256: "beef00",
    tier: "hot",
    ...over,
  });

  it("publishes under the memory_index type with per-file session id and row metadata", async () => {
    const fake = makeFakeHttp((path) => (path === "/api/v1/me/sessions/events/batch" ? [{ id: "e1" }] : null));
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", apiKey: "k", httpClient: fake.client });

    const result = await backend.indexMemoryFileSections("/proj/demo", [section()]);

    expect(result).toEqual({ status: "indexed", eventCount: 1 });
    const calls = fake.batchCalls();
    expect(calls).toHaveLength(1);
    const [event] = calls[0].payload.events;
    expect(event.event_type).toBe("memory_index");
    expect(event.agent_name).toBe("fusion");
    expect(event.session_id).toBe("fusion-mem:Demo-abcdef0123:memory-md:0123456789");
    expect(event.metadata).toMatchObject({
      discriminator: stashProjectIdentityFor("/proj/demo").discriminator,
      source_path: "MEMORY.md",
      heading: "Rule",
      line_start: 5,
      line_end: 6,
      content_sha256: "c0ffee",
      file_sha256: "beef00",
      tier: "hot",
    });
  });

  it("asks the server for nothing when a file has no sections to send", async () => {
    const fake = makeFakeHttp(() => null);
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", apiKey: "k", httpClient: fake.client });

    expect(await backend.indexMemoryFileSections("/proj/demo", [])).toEqual({
      status: "indexed",
      eventCount: 0,
    });
    expect(fake.batchCalls()).toHaveLength(0);
  });

  it("sends at most 100 events per request", async () => {
    const fake = makeFakeHttp((path) => (path === "/api/v1/me/sessions/events/batch" ? [] : null));
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", apiKey: "k", httpClient: fake.client });
    const rows = Array.from({ length: 150 }, (_, i) => section({ contentSha256: `h${i}` }));

    expect(await backend.indexMemoryFileSections("/proj/demo", rows)).toEqual({
      status: "indexed",
      eventCount: 150,
    });
    expect(fake.batchCalls().map((call) => call.payload.events.length)).toEqual([100, 50]);
  });

  it("reports a refused publish instead of throwing, so the manifest keeps the rows unsent", async () => {
    const fake = makeFakeHttp(() => {
      throw new Error("ECONNREFUSED");
    });
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", apiKey: "k", httpClient: fake.client });

    const result = await backend.indexMemoryFileSections("/proj/demo", [section()]);
    expect(result.status).toBe("rejected");
    expect("eventCount" in result).toBe(false);
  });

  it("refuses to publish into a scope it cannot send, with zero requests", async () => {
    const fake = makeFakeHttp(() => null);
    const backend = new StashMemoryBackend({
      baseUrl: "http://stash.test",
      apiKey: "k",
      scopeUserId: "bad\nscope",
      httpClient: fake.client,
    });

    expect(await backend.indexMemoryFileSections("/proj/demo", [section()])).toEqual({
      status: "rejected",
      failureCode: "scope-unusable",
    });
    expect(fake.batchCalls()).toHaveLength(0);
  });
});

/*
FNXC:StashWikiRead 2026-12-06-02:35 (operator direction, docs/memory-backend-integration.md section 8.10):
Search must start in the wiki the Stash curators write, not in the raw events Fusion publishes. These cases
pin the difference between "the wiki answered", "the wiki holds nothing", and "nobody could ask the wiki" -
the three states a memory surface must never collapse - plus the two rules the file index already learned:
a page body is never truncated silently, and a malformed answer is never recorded as an empty corpus.
*/
describe("StashMemoryBackend searchWikiPages (curator-written wiki)", () => {
  const wikiPath = "/api/v1/me/pages/search";
  const backendWith = (handler: (path: string) => unknown, opts: Record<string, unknown> = {}) => {
    const fake = makeFakeHttp(handler);
    const backend = new StashMemoryBackend({
      baseUrl: "http://stash.test",
      apiKey: "k",
      httpClient: fake.client,
      ...opts,
    });
    return { fake, backend };
  };

  it("maps answered pages into hits that are not file coordinates", async () => {
    const { backend } = backendWith((path) =>
      path.startsWith(wikiPath)
        ? {
            pages: [
              {
                id: "p1",
                name: "Lockfile drift",
                content_type: "markdown",
                content_markdown: "## Fix\nUse the shared factory.",
                rank: 0.25,
                updated_at: "2026-12-06T02:00:00Z",
                folder_id: "folder-a",
              },
            ],
          }
        : null,
    );

    const result = await backend.searchWikiPages("/proj/demo", { query: "lockfile drift" });
    expect(result.status).toBe("matched");
    if (result.status !== "matched") return;
    expect(result.pages[0]).toEqual({
      pageId: "p1",
      name: "Lockfile drift",
      content: "## Fix\nUse the shared factory.",
      contentType: "markdown",
      updatedAt: "2026-12-06T02:00:00Z",
      folderId: "folder-a",
      score: 0.25,
      truncated: false,
    });
  });

  it("reads an html page as text and flags a body past the ceiling", async () => {
    const { backend } = backendWith((path) =>
      path.startsWith(wikiPath)
        ? {
            pages: [
              { id: "h1", name: "Html", content_type: "html", content_html: "<p>Distilled <b>text</b> here.</p>" },
              { id: "h2", name: "Long", content_type: "markdown", content_markdown: "x".repeat(7000) },
            ],
          }
        : null,
    );

    const result = await backend.searchWikiPages("/proj/demo", { query: "anything" });
    if (result.status !== "matched") throw new Error(`unexpected ${result.status}`);
    expect(result.pages[0].content).toBe("Distilled  text  here.");
    expect(result.pages[0].truncated).toBe(false);
    expect(result.pages[1].content.length).toBe(6000);
    expect(result.pages[1].truncated).toBe(true);
    // A missing rank is not a zero score: 1.0 is the residual rule this file already keeps.
    expect(result.pages[1].score).toBe(1.0);
  });

  it("answers no-match for an empty page list and malformed-answer for a body without one", async () => {
    const empty = backendWith((path) => (path.startsWith(wikiPath) ? { pages: [] } : null));
    expect((await empty.backend.searchWikiPages("/proj/demo", { query: "q" })).status).toBe("no-match");

    const malformed = backendWith((path) => (path.startsWith(wikiPath) ? { unexpected: true } : null));
    expect(await malformed.backend.searchWikiPages("/proj/demo", { query: "q" })).toEqual({
      status: "rejected",
      failureCode: "malformed-answer",
    });
  });

  it("asks nothing when the query is whitespace, which the server would only answer 422 to", async () => {
    const { fake, backend } = backendWith(() => null);
    expect(await backend.searchWikiPages("/proj/demo", { query: "   " })).toEqual({
      status: "rejected",
      failureCode: "empty-query",
    });
    expect(fake.calls).toHaveLength(0);
  });

  it("clamps the limit into the server's own 1..100 window", async () => {
    const { fake, backend } = backendWith(() => ({ pages: [] }));
    await backend.searchWikiPages("/proj/demo", { query: "q", limit: 500 });
    await backend.searchWikiPages("/proj/demo", { query: "q", limit: 0 });
    await backend.searchWikiPages("/proj/demo", { query: "q" });
    const limits = fake.calls.map((call) => new URL(`http://x${call.path}`).searchParams.get("limit"));
    expect(limits).toEqual(["100", "1", "5"]);
  });

  it("reports an unavailable wiki without throwing", async () => {
    const { backend } = backendWith(() => {
      throw new Error("socket hang up");
    });
    const result = await backend.searchWikiPages("/proj/demo", { query: "q" });
    expect(result.status).toBe("unavailable");
    expect("pages" in result).toBe(false);
  });

  it("refuses to ask through a scope it cannot send", async () => {
    const { fake, backend } = backendWith(() => null, { scopeUserId: "bad\nscope" });
    expect(await backend.searchWikiPages("/proj/demo", { query: "q" })).toEqual({
      status: "rejected",
      failureCode: "scope-unusable",
    });
    expect(fake.calls).toHaveLength(0);
  });
});

/*
FNXC:StashFolderScope 2026-12-06-02:55: "search only what THIS project solves" has to be enforced by Fusion,
because the folder param on a Stash search route is provably inert (measured 2026-11-19, the RUFU-121 precedent
recorded at memory-backend-stash.ts:1159-1165) and /me/pages/search declares only q + limit. These cases pin the
client-side narrowing, the over-fetch that makes it honest, and the three different answers a folder query must
be able to give: a hit in the folder, nothing in the folder while other folders answered, and a page that names
no folder at all.
*/
describe("StashMemoryBackend searchWikiPages folder narrowing", () => {
  const wikiPath = "/api/v1/me/pages/search";
  const page = (id: string, folderId?: string) => ({
    id,
    name: `page ${id}`,
    content_type: "markdown",
    content_markdown: `body ${id}`,
    rank: 0.5,
    ...(folderId === undefined ? {} : { folder_id: folderId }),
  });
  const backendWith = (handler: (path: string) => unknown) => {
    const fake = makeFakeHttp(handler);
    const backend = new StashMemoryBackend({
      baseUrl: "http://stash.test",
      apiKey: "k",
      httpClient: fake.client,
    });
    return { fake, backend };
  };

  it("over-fetches when narrowing, then returns the requested limit and counts what it dropped", async () => {
    const { fake, backend } = backendWith(() => ({
      pages: [page("o1", "other"), page("m1", "mine"), page("o2", "other"), page("m2", "mine")],
    }));
    const result = await backend.searchWikiPages("/proj/demo", { query: "q", limit: 1, folderId: "mine" });
    if (result.status !== "matched") throw new Error(`unexpected ${result.status}`);
    expect(result.pages.map((h) => h.pageId)).toEqual(["m1"]);
    expect(result.filteredOutCount).toBe(3);
    // limit 1 with a folder narrowing asks the server for 4 (limit*4, capped at its own 100).
    expect(new URL(`http://x${fake.calls[0]!.path}`).searchParams.get("limit")).toBe("4");
  });

  it("says no-match WITH the count that was excluded, not an empty wiki", async () => {
    const { backend } = backendWith(() => ({ pages: [page("o1", "other"), page("o2", "other")] }));
    expect(await backend.searchWikiPages("/proj/demo", { query: "q", folderId: "mine" })).toEqual({
      status: "no-match",
      filteredOutCount: 2,
    });
  });

  it("excludes a page that names no folder rather than trusting it into the folder", async () => {
    const { backend } = backendWith(() => ({ pages: [page("nofolder"), page("m1", "mine")] }));
    const result = await backend.searchWikiPages("/proj/demo", { query: "q", folderId: "mine" });
    if (result.status !== "matched") throw new Error(`unexpected ${result.status}`);
    expect(result.pages.map((h) => h.pageId)).toEqual(["m1"]);
    expect(result.filteredOutCount).toBe(1);
  });

  it("asks for exactly the requested limit when no folder is given", async () => {
    const { fake, backend } = backendWith(() => ({ pages: [] }));
    await backend.searchWikiPages("/proj/demo", { query: "q", limit: 7 });
    expect(new URL(`http://x${fake.calls[0]!.path}`).searchParams.get("limit")).toBe("7");
  });
});

/*
FNXC:StashFolderScope 2026-12-06-02:55: which curator passes may read an index row is decided by the folder its
session lands in, and the batch push honors a per-event `session_folder_id` (`memory_service.py:373`, :481, :497).
Two cases: a resolved folder rides on every event of the publish, and an unresolved folder proceeds folder-less
(the fail-open contract `write()` and `capture()` already keep) rather than refusing to publish an index.
*/
describe("StashMemoryBackend indexMemoryFileSections folder placement", () => {
  const section = (over: Record<string, unknown> = {}): any => ({
    sessionId: "fusion-mem:Demo-abcdef0123:memory-md:0123456789",
    content: "## Rule\nBody.",
    sourcePath: "MEMORY.md",
    heading: "Rule",
    lineStart: 5,
    lineEnd: 6,
    contentSha256: "c0ffee",
    fileSha256: "beef00",
    tier: "hot",
    ...over,
  });

  it("places the rows in the project folder and names the project in metadata", async () => {
    const fake = makeFakeHttp((path) =>
      path === "/api/v1/me/session-folders/get-or-create"
        ? { id: "folder-uuid-1" }
        : path === "/api/v1/me/sessions/events/batch"
          ? [{ id: "e1" }]
          : null,
    );
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", apiKey: "k", httpClient: fake.client });

    expect(await backend.indexMemoryFileSections("/proj/demo", [section()], { projectId: "p-77", projectName: "Demo" })).toEqual(
      { status: "indexed", eventCount: 1 },
    );

    const [folderCall] = fake.calls.filter((call) => call.path === "/api/v1/me/session-folders/get-or-create");
    expect((folderCall.payload as { external_key: string }).external_key).toBe("fusion-p-77");
    const [event] = fake.batchCalls()[0].payload.events;
    expect(event.session_folder_id).toBe("folder-uuid-1");
    expect(event.metadata).toMatchObject({ project: "p-77", project_name: "Demo" });
  });

  it("proceeds folder-less when the folder cannot be resolved, and never grows an absent key", async () => {
    const fake = makeFakeHttp((path) => (path === "/api/v1/me/sessions/events/batch" ? [{ id: "e1" }] : null));
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", apiKey: "k", httpClient: fake.client });

    // A distinct projectId: `stashFolderCache` is module-level and keyed baseUrl::projectId, so reusing "p-77"
    // here would resolve from the previous test's cache and prove nothing about an unresolved folder.
    expect(await backend.indexMemoryFileSections("/proj/demo", [section()], { projectId: "p-78" })).toEqual({
      status: "indexed",
      eventCount: 1,
    });
    const [event] = fake.batchCalls()[0].payload.events;
    // Only the FOLDER placement is fail-open. The project tag always rides: it is the identity every read
    // verifies (RUFU-1008), and it has nothing to do with whether a folder could be resolved.
    expect("session_folder_id" in event).toBe(false);
    expect(event.metadata.project).toBe("p-78");
  });
});

/*
FNXC:StashFolderScope 2026-12-06-03:20 (operator requirement: "folder_id je nase fusion-proj_x a na zaklade toho
sa musi dat hladat"). The folder is machine-identifiable (`external_key = fusion-<projectId>`, RUFU-121) and the
server filters sessions by `folder_id` in SQL, so the folder-scoped lane is: folder by key, sessions of that
folder, then the keyword answer intersected with them. These cases pin the three refusals that must NOT be
reported as an empty wiki: no folder under our key, a folder holding nothing, and a search transport failure.
*/
describe("StashMemoryBackend searchWithinProjectFolder (folder-scoped recall)", () => {
  const folderPath = "/api/v1/me/session-folders";
  const sessionsPath = "/api/v1/me/sessions?folder_id=";
  const searchPath = "/api/v1/me/sessions/events/search";

  const backendWith = (handler: (path: string) => unknown) => {
    const fake = makeFakeHttp(handler);
    const backend = new StashMemoryBackend({ baseUrl: "http://stash.test", apiKey: "k", httpClient: fake.client });
    return { fake, backend };
  };
  const folders = (list: Array<{ id: string; external_key: string | null }>) => ({ folders: list });

  beforeEach(() => __resetStashFolderCacheForTests());

  it("keeps only rows whose session the server filed in our folder", async () => {
    const { fake, backend } = backendWith((path) => {
      if (path === folderPath) return folders([{ id: "fold-1", external_key: "fusion-p-9" }]);
      if (path.startsWith(sessionsPath)) return { sessions: [{ session_id: "fusion-mem:own" }], has_more: false };
      if (path.startsWith(searchPath)) {
        // `answersAs` is the shared fixture factory that stamps the project's discriminator onto every row
        // (RUFU-1008); a hand-built results body without it is correctly dropped by the read-side scoping,
        // which is the behavior the scoping suite pins, not what this case means to exercise.
        return answersAs("/proj/demo", {
          results: [
            { id: "r1", content: "ours is the lockfile rule for plugin workspaces", session_id: "fusion-mem:own" },
            { id: "r2", content: "elsewhere lives another project note entirely", session_id: "fusion-task-RUFU-1" },
            // A row that names no session is dropped, never trusted into the folder.
            { id: "r3", content: "unattributed row that names no session at all" },
          ],
        });
      }
      return null;
    });

    const result = await backend.searchWithinProjectFolder("/proj/demo", { query: "ours", projectId: "p-9" });
    if (result.status !== "matched") throw new Error(`unexpected ${result.status}`);
    expect(result.folderId).toBe("fold-1");
    expect(result.sessionCount).toBe(1);
    expect(result.sessionsTruncated).toBe(false);
    expect(result.rows).toHaveLength(1);
    // The folder key the operator named is the key we ask by.
    const [folderCall] = fake.calls.filter((call) => call.path === folderPath);
    expect(folderCall).toBeDefined();
    expect(fake.calls.some((call) => call.path.startsWith(sessionsPath) && call.path.includes("folder_id=fold-1"))).toBe(true);
  });

  it("refuses when no folder carries our project key, instead of falling back to the unscoped lane", async () => {
    const { fake, backend } = backendWith((path) =>
      path === folderPath ? folders([{ id: "fold-1", external_key: "fusion-other" }]) : null,
    );
    expect(await backend.searchWithinProjectFolder("/proj/demo", { query: "q", projectId: "p-9" })).toEqual({
      status: "refused",
      failureCode: "folder-unresolved",
    });
    expect(fake.calls.some((call) => call.path.startsWith(searchPath))).toBe(false);
  });

  it("says nothing was ever filed, not that nothing matches, when the folder holds no sessions", async () => {
    const { fake, backend } = backendWith((path) => {
      if (path === folderPath) return folders([{ id: "fold-1", external_key: "fusion-p-9" }]);
      if (path.startsWith(sessionsPath)) return { sessions: [], has_more: false };
      return null;
    });
    const result = await backend.searchWithinProjectFolder("/proj/demo", { query: "q", projectId: "p-9" });
    expect(result).toEqual({
      status: "no-match",
      rows: [],
      folderId: "fold-1",
      sessionCount: 0,
      sessionsTruncated: false,
      searched: false,
    });
    expect(fake.calls.some((call) => call.path.startsWith(searchPath))).toBe(false);
  });

  it("pages the folder's sessions and names the bound instead of assuming one page is all", async () => {
    const pageOf = (offset: number, count: number, hasMore: boolean) => ({
      sessions: Array.from({ length: count }, (_, i) => ({ session_id: `s-${offset + i}` })),
      has_more: hasMore,
    });
    const { fake, backend } = backendWith((path) => {
      if (path === folderPath) return folders([{ id: "fold-1", external_key: "fusion-p-9" }]);
      if (path.startsWith(`${sessionsPath}fold-1&limit=200&offset=0`)) return pageOf(0, 200, true);
      if (path.startsWith(`${sessionsPath}fold-1&limit=200&offset=200`)) return pageOf(200, 200, true);
      if (path.startsWith(`${sessionsPath}fold-1&limit=200&offset=400`)) return pageOf(400, 200, true);
      if (path.startsWith(sessionsPath)) return pageOf(0, 0, false);
      if (path.startsWith(searchPath)) return answersAs("/proj/demo", { results: [{ id: "r1", content: "hit content about lockfile drift in workspaces", session_id: "s-3" }] });
      return null;
    });

    const result = await backend.searchWithinProjectFolder("/proj/demo", { query: "q", projectId: "p-9" });
    if (result.status !== "matched") throw new Error(`unexpected ${result.status}`);
    expect(result.sessionCount).toBe(600);
    expect(result.sessionsTruncated).toBe(true);
    expect(result.rows).toHaveLength(1);
    expect(fake.calls.filter((call) => call.path.startsWith(sessionsPath))).toHaveLength(3);
  });

  it("reports an unavailable folder read without throwing", async () => {
    const { backend } = backendWith(() => {
      throw new Error("socket hang up");
    });
    const result = await backend.searchWithinProjectFolder("/proj/demo", { query: "q", projectId: "p-9" });
    expect(result.status).toBe("unavailable");
  });

  it("asks nothing when the query is whitespace", async () => {
    const { fake, backend } = backendWith(() => null);
    expect(await backend.searchWithinProjectFolder("/proj/demo", { query: "  ", projectId: "p-9" })).toEqual({
      status: "refused",
      failureCode: "empty-query",
    });
    expect(fake.calls).toHaveLength(0);
  });
});
