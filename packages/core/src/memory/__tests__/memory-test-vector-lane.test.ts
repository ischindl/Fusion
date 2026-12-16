// @vitest-environment node

/*
FNXC:MemoryTestInstrument 2026-12-14-22:30 (RUFU-1349):
The semantic lane's verdict record, tested at the gate that writes it. The two measured misreadings
(RUFU-1313's 18-query A/B, RUFU-1337's follow-up) were a single-token query counted as the semantic-ON
leg and an empty container-log window read as a broken instrument; the record must answer, per query,
whether semantic ran and in one word why not — and must never go stale, because a surviving
`attempted: true` after a flag flip recreates the exact misreading this record exists to remove.

Every case drives `StashMemoryBackend` through the injected recorder transport — no network, no Stash
container — and asserts the request counts stay exactly what the lanes themselves make, so the record
is proven to add ZERO HTTP requests on both the flag-off and the flag-on paths.
*/
import { beforeEach, describe, expect, it } from "vitest";
import {
  StashMemoryBackend,
  __resetStashReadDiagnosticsForTests,
  __resetVectorCapabilityCacheForTests,
  getStashVectorLaneState,
  STASH_VECTOR_LANE_REASONS,
  stashProjectIdentityFor,
  type StashHttpClient,
} from "../memory-backend-stash.js";

const SEMANTIC_PREFIX = "/api/v1/me/sessions/events/semantic-search";
const KEYWORD_PREFIX = "/api/v1/me/sessions/events/search";
const ROOT = "/proj/demo";
/** A scope value the transport accepts (a plain UUID), so `dualLaneActive()` can be true. */
const SCOPE_UUID = "11111111-2222-3333-4444-555555555555";

type RecordedCall = { path: string };

function makeRecorder(impl: (path: string) => unknown): { client: StashHttpClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const client: StashHttpClient = async (path) => {
    calls.push({ path });
    return impl(path);
  };
  return { client, calls };
}

/** Reject exactly like the real transport seam for a non-2xx response. */
function stashStatus(code: number): () => never {
  return () => {
    throw new Error(`Stash returned ${code}: body`);
  };
}

function ownRows(rootDir: string) {
  const discriminator = stashProjectIdentityFor(rootDir).discriminator;
  return [
    { id: "own-1", content: "first own line", session_id: "ses-1", metadata: { discriminator } },
    { id: "own-2", content: "second own line", session_id: "ses-2", metadata: { discriminator } },
  ];
}

function laneState(baseUrl: string) {
  return getStashVectorLaneState(baseUrl, stashProjectIdentityFor(ROOT).discriminator);
}

beforeEach(() => {
  __resetVectorCapabilityCacheForTests();
  __resetStashReadDiagnosticsForTests();
});

describe("semantic lane record: the closed reason vocabulary (RUFU-1349)", () => {
  it("exposes the closed reason set the route renders verbatim", () => {
    expect([...STASH_VECTOR_LANE_REASONS]).toEqual([
      "attempted",
      "flag-off",
      "empty-query",
      "single-token",
      "capability-cached",
    ]);
  });

  it("flag off: records flag-off with zeros, enabled false, and sends no semantic request", async () => {
    const { client, calls } = makeRecorder(() => ({ results: [] }));
    const backend = new StashMemoryBackend({ baseUrl: "http://vec-flagoff.test", httpClient: client });
    await backend.search(ROOT, { query: "multi word query", limit: 5 });

    const state = laneState("http://vec-flagoff.test");
    expect(state).toMatchObject({ enabled: false, attempted: false, reason: "flag-off", rowCount: 0, matchedCount: 0 });
    // The record adds ZERO HTTP requests: the keyword lane's own one request is all there is.
    expect(calls.filter((c) => c.path.startsWith(SEMANTIC_PREFIX))).toHaveLength(0);
    expect(calls.filter((c) => c.path.startsWith(KEYWORD_PREFIX))).toHaveLength(1);
  });

  it("empty query: records empty-query before the recency lane runs", async () => {
    const { client, calls } = makeRecorder(() => ({ results: [] }));
    const backend = new StashMemoryBackend({
      baseUrl: "http://vec-empty.test",
      httpClient: client,
      vectorSearch: true,
    });
    await backend.search(ROOT, { query: "   ", limit: 5 });

    expect(laneState("http://vec-empty.test")).toMatchObject({
      enabled: true,
      attempted: false,
      reason: "empty-query",
      rowCount: 0,
      matchedCount: 0,
    });
    expect(calls.filter((c) => c.path.startsWith(SEMANTIC_PREFIX))).toHaveLength(0);
  });

  it("single token: records single-token (the operator's measured misreading, now self-labelled)", async () => {
    const { client, calls } = makeRecorder(() => ({ results: [] }));
    const backend = new StashMemoryBackend({
      baseUrl: "http://vec-single.test",
      httpClient: client,
      vectorSearch: true,
    });
    await backend.search(ROOT, { query: "geda", limit: 5 });

    expect(laneState("http://vec-single.test")).toMatchObject({
      enabled: true,
      attempted: false,
      reason: "single-token",
      rowCount: 0,
    });
    expect(calls.filter((c) => c.path.startsWith(SEMANTIC_PREFIX))).toHaveLength(0);
    expect(calls.filter((c) => c.path.startsWith(KEYWORD_PREFIX))).toHaveLength(1);
  });

  it("negative capability cache armed: records capability-cached on the second probe", async () => {
    let semanticCalls = 0;
    const { client } = makeRecorder((path) => {
      if (path.startsWith(SEMANTIC_PREFIX)) {
        semanticCalls += 1;
        return stashStatus(404)();
      }
      return { results: [] };
    });
    const backend = new StashMemoryBackend({
      baseUrl: "http://vec-cap.test",
      httpClient: client,
      vectorSearch: true,
    });

    // First probe: the gate lets it through; the 404 arms the negative cache.
    await backend.search(ROOT, { query: "first multi word", limit: 5 });
    expect(laneState("http://vec-cap.test")).toMatchObject({ attempted: true, reason: "attempted" });

    // Second probe inside the TTL: the gate now refuses on the cached capability.
    await backend.search(ROOT, { query: "second multi word", limit: 5 });
    expect(laneState("http://vec-cap.test")).toMatchObject({
      enabled: true,
      attempted: false,
      reason: "capability-cached",
      rowCount: 0,
      matchedCount: 0,
    });
    expect(semanticCalls).toBe(1);
  });
});

describe("semantic lane record: counts of an attempted lane (RUFU-1349)", () => {
  it("delivered rows: rowCount is the delivered page, matchedCount the server answer", async () => {
    const { client, calls } = makeRecorder((path) =>
      path.startsWith(SEMANTIC_PREFIX) ? { results: ownRows(ROOT) } : { results: [] },
    );
    const backend = new StashMemoryBackend({
      baseUrl: "http://vec-ok.test",
      httpClient: client,
      vectorSearch: true,
    });
    const results = await backend.search(ROOT, { query: "multi word query", limit: 5 });

    expect(results).toHaveLength(2);
    expect(laneState("http://vec-ok.test")).toMatchObject({
      enabled: true,
      attempted: true,
      reason: "attempted",
      rowCount: 2,
      matchedCount: 2,
      ownCount: 2,
      droppedForeignCount: 0,
      droppedUnidentifiedCount: 0,
      limit: 5,
    });
    // Flag-on path: exactly the lane's own two requests (semantic answered, no keyword fall-through).
    expect(calls.filter((c) => c.path.startsWith(SEMANTIC_PREFIX))).toHaveLength(1);
    expect(calls.filter((c) => c.path.startsWith(KEYWORD_PREFIX))).toHaveLength(0);
  });

  it("all rows foreign: the fall-through lane still reports what semantic matched and dropped", async () => {
    const discriminator = stashProjectIdentityFor(ROOT).discriminator;
    const { client } = makeRecorder((path) =>
      path.startsWith(SEMANTIC_PREFIX)
        ? {
            results: [
              {
                id: "foreign-1",
                content: "TOP-SECRET other project line",
                session_id: "s-9",
                metadata: { discriminator: "VLLM-deadbeef00" },
              },
            ],
          }
        : { results: [{ id: "own-1", content: "own keyword line", session_id: "ses-1", metadata: { discriminator } }] },
    );
    const backend = new StashMemoryBackend({
      baseUrl: "http://vec-foreign.test",
      httpClient: client,
      vectorSearch: true,
    });
    await backend.search(ROOT, { query: "multi word query", limit: 5 });

    // The semantic lane answered one row, the scope filter dropped it, the keyword lane answered.
    expect(laneState("http://vec-foreign.test")).toMatchObject({
      attempted: true,
      reason: "attempted",
      rowCount: 0,
      matchedCount: 1,
      ownCount: 0,
      droppedForeignCount: 1,
      droppedUnidentifiedCount: 0,
    });
  });

  it("server refusal (not negatively cached): attempted true with all-zero counts", async () => {
    const { client } = makeRecorder((path) => {
      if (path.startsWith(SEMANTIC_PREFIX)) return stashStatus(500)();
      return { results: [] };
    });
    const backend = new StashMemoryBackend({
      baseUrl: "http://vec-refuse.test",
      httpClient: client,
      vectorSearch: true,
    });
    await backend.search(ROOT, { query: "multi word query", limit: 5 });

    expect(laneState("http://vec-refuse.test")).toMatchObject({
      attempted: true,
      reason: "attempted",
      rowCount: 0,
      matchedCount: 0,
      ownCount: 0,
      droppedForeignCount: 0,
      droppedUnidentifiedCount: 0,
    });
  });

  it("empty semantic answer: zeros with rowCount 0 (the lane ran and found nothing)", async () => {
    const { client } = makeRecorder((path) =>
      path.startsWith(SEMANTIC_PREFIX) ? { results: [] } : { results: [] },
    );
    const backend = new StashMemoryBackend({
      baseUrl: "http://vec-null.test",
      httpClient: client,
      vectorSearch: true,
    });
    await backend.search(ROOT, { query: "multi word query", limit: 5 });

    expect(laneState("http://vec-null.test")).toMatchObject({
      attempted: true,
      reason: "attempted",
      rowCount: 0,
      matchedCount: 0,
    });
  });
});

describe("semantic lane record: no stickiness, last write wins (RUFU-1349)", () => {
  it("a flag flipped off after an attempted probe reports flag-off, not a surviving attempted verdict", async () => {
    const on = new StashMemoryBackend({
      baseUrl: "http://vec-flip.test",
      httpClient: makeRecorder(() => ({ results: ownRows(ROOT) })).client,
      vectorSearch: true,
    });
    await on.search(ROOT, { query: "multi word query", limit: 5 });
    expect(laneState("http://vec-flip.test")).toMatchObject({ attempted: true, reason: "attempted" });

    const off = new StashMemoryBackend({
      baseUrl: "http://vec-flip.test",
      httpClient: makeRecorder(() => ({ results: [] })).client,
    });
    await off.search(ROOT, { query: "multi word query", limit: 5 });
    expect(laneState("http://vec-flip.test")).toMatchObject({
      enabled: false,
      attempted: false,
      reason: "flag-off",
      rowCount: 0,
      matchedCount: 0,
    });
  });

  it("a one-token probe after a multi-token probe reports single-token, not the earlier verdict", async () => {
    const { client } = makeRecorder((path) =>
      path.startsWith(SEMANTIC_PREFIX) ? { results: ownRows(ROOT) } : { results: [] },
    );
    const backend = new StashMemoryBackend({
      baseUrl: "http://vec-clobber.test",
      httpClient: client,
      vectorSearch: true,
    });
    await backend.search(ROOT, { query: "multi word query", limit: 5 });
    expect(laneState("http://vec-clobber.test")).toMatchObject({ attempted: true, reason: "attempted" });

    await backend.search(ROOT, { query: "geda", limit: 5 });
    expect(laneState("http://vec-clobber.test")).toMatchObject({
      attempted: false,
      reason: "single-token",
      rowCount: 0,
      matchedCount: 0,
    });
  });

  it("getStashVectorLaneState answers null when either key half is missing", () => {
    expect(getStashVectorLaneState(undefined, "disc")).toBeNull();
    expect(getStashVectorLaneState("http://vec-null-key.test", undefined)).toBeNull();
    expect(getStashVectorLaneState("http://vec-never-read.test", "disc")).toBeNull();
  });
});

describe("semantic lane record: the dual-lane twin writes twice and names the last lane (RUFU-1349)", () => {
  it("scoped lane first, personal twin last: lane is scoped mid-probe and personal after", async () => {
    let semanticCalls = 0;
    let midProbe: ReturnType<typeof laneState> = null;
    const { client } = makeRecorder((path) => {
      if (path.startsWith(SEMANTIC_PREFIX)) {
        semanticCalls += 1;
        // Snapshot AFTER the scoped lane wrote and BEFORE the twin's own write lands: the scoped
        // lane's record is observable exactly here.
        if (semanticCalls === 2) midProbe = laneState("http://vec-dual.test");
        return { results: ownRows(ROOT) };
      }
      return { results: [] };
    });
    const backend = new StashMemoryBackend({
      baseUrl: "http://vec-dual.test",
      httpClient: client,
      vectorSearch: true,
      scopeUserId: SCOPE_UUID,
    });
    const results = await backend.search(ROOT, { query: "multi word query", limit: 5 });

    // The scoped lane delivered rows, so the twin ran the same gate and overwrote the record.
    expect(results).toHaveLength(2);
    expect(semanticCalls).toBe(2);
    expect(midProbe).toMatchObject({ lane: "scoped", attempted: true, reason: "attempted" });
    expect(laneState("http://vec-dual.test")).toMatchObject({ lane: "personal", attempted: true, reason: "attempted" });
  });

  it("a single-lane (unscoped) read stamps lane personal", async () => {
    const { client } = makeRecorder((path) =>
      path.startsWith(SEMANTIC_PREFIX) ? { results: ownRows(ROOT) } : { results: [] },
    );
    const backend = new StashMemoryBackend({
      baseUrl: "http://vec-personal.test",
      httpClient: client,
      vectorSearch: true,
    });
    await backend.search(ROOT, { query: "multi word query", limit: 5 });
    expect(laneState("http://vec-personal.test")).toMatchObject({ lane: "personal" });
  });
});