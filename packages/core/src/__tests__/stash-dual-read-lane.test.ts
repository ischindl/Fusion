import { describe, expect, it } from "vitest";
import {
  STASH_DUAL_LANE_BUDGET_MS,
  StashMemoryBackend,
  stashDualLaneDedupeKey,
  stashProjectIdentityFor,
  type StashHttpClient,
} from "../memory/memory-backend-stash.js";

/**
 * FNXC:StashDualReadLane 2026-12-04-16:18 (RUFU-1348):
 * STAS-494 section 4 says Stash will not migrate pre-scope history and offers no migration to request. So
 * the moment a project sets `stashScopeUserId`, every answer that lives in the pre-scope corpus reads as
 * "nothing was ever stored" — and that answer is indistinguishable from the truth on the wire. The lane
 * under test asks the personal domain as a second read, and these cases pin the three things that make it
 * a transition rather than a leak: it never runs without a scope, it never answers a scope refusal, and
 * it never grows the page the caller asked for.
 *
 * No sockets: the scope travels as the fourth argument of `StashHttpClient`, which is also what separates
 * the two lanes inside a single backend.
 */

const SCOPE = "8f2a1c6e-4f5b-4a3d-9d21-7b0c1e5f6a44";
const KEY = "stash-key-under-test";
const ROOT = "/project";

function ownRow(content: string, sessionId: string, id = 1): Record<string, unknown> {
  return {
    id,
    content,
    session_id: sessionId,
    metadata: { discriminator: stashProjectIdentityFor(ROOT).discriminator },
  };
}

/**
 * Answers each lane from the scope it arrived with, so one recorder shows both lanes: `scoped` replies to
 * the header-carrying call, `personal` to the header-less one. A 403 is what the real transport throws.
 */
function twoLaneRecorder(opts: {
  scoped?: unknown[];
  personal?: unknown[];
  scopedStatus?: number;
  personalStatus?: number;
  /** Drives the clock from inside the transport, the way a slow server does. */
  onCall?: (isScoped: boolean) => void;
}) {
  const calls: Array<{ path: string; method: string; scope?: string }> = [];
  const http: StashHttpClient = async (path, method, _payload, scopeUserId) => {
    const isScoped = scopeUserId === SCOPE;
    calls.push({ path: String(path), method: String(method), scope: scopeUserId });
    opts.onCall?.(isScoped);
    const status = isScoped ? opts.scopedStatus : opts.personalStatus;
    if (status && status >= 400) throw new Error(`Stash returned ${status}: refused`);
    return { results: (isScoped ? opts.scoped : opts.personal) ?? [] };
  };
  return { calls, http };
}

function backendUnder(opts: {
  http: StashHttpClient;
  scopeUserId?: string;
  legacyPersonalLane?: boolean;
  now?: () => number;
}) {
  return new StashMemoryBackend({
    baseUrl: "http://stash.dual-lane",
    apiKey: KEY,
    scopeUserId: opts.scopeUserId,
    legacyPersonalLane: opts.legacyPersonalLane,
    now: opts.now,
    httpClient: opts.http,
  });
}

describe("the pre-scope corpus stays reachable through a second read lane", () => {
  it("sends one request when no scope is configured — the lane is a scoped-deployment affordance", async () => {
    const rec = twoLaneRecorder({ personal: [ownRow("scoped answer", "sess_scoped")] });
    const results = await backendUnder({ http: rec.http }).search(ROOT, { query: "release checklist", limit: 5 });
    expect(results).toHaveLength(1);
    expect(rec.calls.filter((call) => call.method === "GET")).toHaveLength(1);
  });

  it("the card's symptom: a scoped read that answers nothing still returns the pre-scope row", async () => {
    const rec = twoLaneRecorder({ scoped: [], personal: [ownRow("decided on 2026-12-02", "sess_legacy")] });
    const results = await backendUnder({ http: rec.http, scopeUserId: SCOPE })
      .search(ROOT, { query: "release checklist decision", limit: 5 });
    expect(results.map((row) => row.snippet)).toContain("decided on 2026-12-02");
    // The scoped lane was still asked first; the personal lane is an addition, not a replacement.
    expect(rec.calls[0].scope).toBe(SCOPE);
  });

  it("the broad read — the `fn_memory_get` path — reaches the corpus too, not only search", async () => {
    // `read()` funnels through the same seam, and it is the surface an agent actually consults when it
    // wants "what do we know about this project", which is where a lost corpus hurts most.
    const rec = twoLaneRecorder({ scoped: [], personal: [ownRow("notebook line", "sess_legacy", 31)] });
    const result = await backendUnder({ http: rec.http, scopeUserId: SCOPE }).read(ROOT);
    expect(result.exists).toBe(true);
    expect(result.content).toContain("notebook line");
  });

  it("scoped rows lead and the page never grows past the caller's limit", async () => {
    const rec = twoLaneRecorder({
      scoped: [ownRow("scoped one", "sess_s1", 11), ownRow("scoped two", "sess_s2", 12)],
      personal: [
        ownRow("legacy one", "sess_l1", 21),
        ownRow("legacy two", "sess_l2", 22),
        ownRow("legacy three", "sess_l3", 23),
      ],
    });
    const results = await backendUnder({ http: rec.http, scopeUserId: SCOPE })
      .search(ROOT, { query: "release checklist", limit: 3 });
    expect(results.map((row) => row.snippet)).toEqual(["scoped one", "scoped two", "legacy one"]);
  });

  it("an event present in both stores is shown once", async () => {
    const same = ownRow("the same captured sentence", "sess_shared");
    const rec = twoLaneRecorder({ scoped: [same], personal: [same] });
    const results = await backendUnder({ http: rec.http, scopeUserId: SCOPE })
      .search(ROOT, { query: "release checklist", limit: 5 });
    expect(results).toHaveLength(1);
  });

  it("a scope refusal is hard: the personal lane is not asked and cannot answer it", async () => {
    const rec = twoLaneRecorder({ scopedStatus: 403, personal: [ownRow("legacy tempting row", "sess_legacy")] });
    const results = await backendUnder({ http: rec.http, scopeUserId: SCOPE })
      .search(ROOT, { query: "release checklist", limit: 5 });
    expect(results).toHaveLength(0);
    // Not merely "the rows were dropped": the forbidden request was never sent.
    expect(rec.calls.filter((call) => call.scope === undefined)).toHaveLength(0);
  });

  it("a rejected scope value refuses the read the same way, without opening the personal lane", async () => {
    const rec = twoLaneRecorder({ personal: [ownRow("legacy tempting row", "sess_legacy")] });
    const results = await backendUnder({ http: rec.http, scopeUserId: `${SCOPE}\nX-Stash-Scope: forged` })
      .search(ROOT, { query: "release checklist", limit: 5 });
    expect(results).toHaveLength(0);
    expect(rec.calls).toHaveLength(0);
  });

  it("the retirement flag closes the lane and returns the read to one request", async () => {
    const rec = twoLaneRecorder({ personal: [ownRow("legacy row", "sess_legacy")] });
    const results = await backendUnder({ http: rec.http, scopeUserId: SCOPE, legacyPersonalLane: false })
      .search(ROOT, { query: "release checklist", limit: 5 });
    expect(results).toHaveLength(0);
    expect(rec.calls).toHaveLength(1);
  });

  it("a scoped lane that spends the pair's budget skips the personal lane", async () => {
    /*
    The clock is advanced by the transport, not by the assertion: a slow server is the condition this
    bound exists for, and a constant clock could never show it. Half the budget is the seam — past it the
    pair would exceed one budget and a per-turn recall would pay for both lanes in wall clock.
    */
    let clock = 1_000;
    let slow = false;
    const rec = twoLaneRecorder({
      scoped: [],
      personal: [ownRow("legacy row", "sess_legacy")],
      onCall: (isScoped) => {
        if (isScoped && slow) clock += STASH_DUAL_LANE_BUDGET_MS;
      },
    });
    const backend = backendUnder({ http: rec.http, scopeUserId: SCOPE, now: () => clock });

    const withRoom = await backend.search(ROOT, { query: "release checklist", limit: 5 });
    expect(withRoom.map((row) => row.snippet)).toEqual(["legacy row"]);
    expect(rec.calls).toHaveLength(2);

    slow = true;
    rec.calls.length = 0;
    const afterBudget = await backend.search(ROOT, { query: "release checklist", limit: 5 });
    expect(afterBudget).toHaveLength(0);
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0].scope).toBe(SCOPE);
  });
});

describe("the cross-lane identity is bounded and stable", () => {
  it("collapses whitespace and pins path plus start line, so the same row in two stores is one row", () => {
    const mk = (snippet: string) => ({
      path: "stash://session/sess_abc",
      lineStart: 3,
      lineEnd: 9,
      snippet,
      score: 0.5,
      backend: "stash",
    });
    expect(stashDualLaneDedupeKey(mk("one   two\nthree"))).toBe(stashDualLaneDedupeKey(mk("one two three")));
    expect(stashDualLaneDedupeKey(mk("same"))).not.toBe(
      (() => {
        const other = mk("same");
        other.lineStart = 4;
        return stashDualLaneDedupeKey(other);
      })(),
    );
  });

  it("keeps the key bounded, so a long snippet cannot make the key the size of the row", () => {
    const long = "x".repeat(50_000);
    expect(stashDualLaneDedupeKey({
      path: "stash://session/sess_abc",
      lineStart: 1,
      lineEnd: 2,
      snippet: long,
      score: 1,
      backend: "stash",
    }).length).toBeLessThan(200);
  });
});
