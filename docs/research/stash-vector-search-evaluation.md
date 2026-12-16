# Stash vector/semantic search evaluation (RUFU-126)

**Date:** 2026-08-19 (UTC)
**Status:** Decision + opt-in prototype delivered. The flag is **on** on this host and the lane's
end-to-end effect is measured twice on 2026-12-04 - pre-fix (RUFU-1313, the 18-query table in the
banner) and post-fix (the RUFU-1337 readout, also in the banner); the remaining rollout items below
stay operator-gated.
**Companion task documents:** `plan` (full spec), `docs` (condensed evidence + upstream handoff + preflight re-verification) in the RUFU-126 task.

> **Status update 2026-12-03 (RUFU-1313).** Sections 1–2 are a 2026-08 snapshot of a prototype; read
> them as history, not as current state. Three of this document's claims are now false, and the
> measurements that replace them are named:
>
> - **The Settings control exists.** Settings → Memory → "Stash semantic recall", rendered only when the
>   project's memory backend is Stash. The section-6 line that put that row out of scope is retired.
> - **The flag is not off on this host.** `scripts/deploy-rufu-132-vector-search.mjs --check` on
>   2026-12-03 printed `current stashVectorSearch = true` for the RunFusion project — set earlier by that
>   script's own write mode. Any sentence that asserts "off in the deployed configuration" is stale.
> - **The route is deployed and auth-gated.** The same `--check` reported the unauthenticated probe via
>   the :3457 frontend proxy as `HTTP 401 (route exists, auth-gated)`. Checklist item 5 is therefore
>   reached as far as an unauthenticated probe can reach it, and item 6 is already done.
>
> **Measured 2026-12-04 (RUFU-1313): the lane is live on every request and it does not widen what the
> operator sees.** The credential blocker that held this open for a day was itself the mistake — the pair
> does not need one, and it does not need the setting written.
>
> **Instrument.** `POST /api/memory/test` (board :4040) is the operator's own recall probe: it resolves the
> Stash key server-side, so no key enters the measuring process, and it runs the deployed settings. The
> Stash backend's own access log (`docker logs --timestamps stash-backend-1`) names the endpoint each read
> asked with its status. The ON leg is the multi-token query; the OFF leg is the same normalized text asked
> as a **single token**, which never enters the vector branch (the two-token guard
> `rawTrimmed.split(/\s+/).length >= 2` in `read()`, RUFU-126 D2) and is therefore byte-identical to
> `stashVectorSearch: false` on that text (both legs end in the same keyword path, the `search_events`
> request). `stashVectorSearch`
> was never written: `PUT /api/settings` is a last-write-wins whole-object write and the setting belongs to
> the lane.
>
> **Update 2026-12-14 (RUFU-1349):** the access-log reconstruction this instrument required is replaced by
> the probe answer itself. `POST /api/memory/test` now carries `stashVectorSearch` (the resolved flag),
> `semanticLane` (whether the semantic lane ran for this query, why not via a closed `reason` set, and its
> matched/kept/dropped counts), and `lanes` (pre-merge remote/file/merged row counts). A one-token query is
> now self-labelling as `single-token` instead of silently taking the keyword route — the exact misreading
> this evaluation made on the OFF leg.
>
> **Readout.** `vectorSearchHits` returns rows only on 2xx with ≥1 row surviving the project scope filter
> and the result-hygiene pass; on anything else it
> returns `null` and the keyword request goes out. So whether a keyword request follows the semantic one *is*
> the reading of whether the vector lane returned a usable row — nothing to race, nothing to flip.
>
> **Pre-fix table (2026-12-04, RUFU-1313) - superseded as current state by the post-fix readout further
> down this banner.**
>
> 20 multi-token queries were run; 18 are attributable to an access-log window and 2 are excluded rather
> than averaged in (a key-prefix bug in the log slicing, not a refused call). Corpus: 11 queries in the
> project's own vocabulary, 9 chat-shaped queries with weak durable-file overlap, and the 24-hour Stash
> access log as the seed for their shapes. `stashVectorSearch` measured `true` behaviourally — the semantic
> request leaves the process on all 18.
>
> **Update 2026-12-14 (RUFU-1349):** the 18-query attribution above needed the Stash access log because the
> probe answer carried none of these facts. It now does (`semanticLane.matchedCount` / `droppedForeignCount`
> per query, `lanes` for the pre-merge sizes), so a repeat A/B is one query per leg with no container access.
>
> | Corpus query | `semantic-search` | fell through to keyword | rows the ON leg delivered (`stash://` / durable-file) | keyword-only (flag-off-equivalent) leg on the same normalized text |
> | --- | --- | --- | --- | --- |
> | `stashVectorSearch semantic recall negative cache window` | 200 | yes | 0 / 5 | 3: `chat-5a2f1b5c`, `chat-cd341c0f`, `chat-d0bd0b40` |
> | `StashMemoryBackend dropped-foreign scope discriminator rows` | 200 | yes | 0 / 5 | 4: `chat-5a2f1b5c`, `chat-69942935`, `chat-cd341c0f`, `fusion-task-RUFU-126` |
> | `reconcile-stranded-hold-continuations seeded plan review` | 200 | yes | 0 / 5 | 4: `fusion-task-RUFU-232`, `-244`, `-251`, `-296` |
> | `hold-release fairness queue prefetch budget truncated` | 200 | **no** | 0 / 5 | not paired |
> | `run-audit catalogue prose section deliberately outside curated catalogue` | 200 | **no** | 0 / 5 | not paired |
> | `agent-store-routing-policy sqlite-migrator test failures quarantine` | 200 | **no** | 0 / 5 | not paired |
> | `questionAnswer machine send closure carrier operator chat carry` | 200 | yes | 0 / 5 | 0 |
> | `resolveNoOpFinalizeGateIds required pre-merge gates workflow selection` | 200 | **no** | 0 / 5 | not paired |
> | `ako som mal operaciu kolena a rehabilitacia` | 200 | **no** | 0 / 5 | not paired |
> | `dovolenka Taliansko leto s rodinou` | 200 | yes | 0 / 0 | 0 |
> | `recept na cestu a nakup v obchode` | 200 | **no** | 0 / 5 | not paired |
> | `zdravie spanok stres a gym tréning` | 200 | yes | 2: `fusion-task-RUFU-1050`, `-377` / 0 | 2: `fusion-task-RUFU-1050`, `-377` |
> | `deti skola škôlka rano vstávanie` | 200 | **no** | 1: `fusion-task-RUFU-380` / 1 | not paired |
> | `vianoce darceky rodina sviatky` | 200 | **no** | 0 / 5 | not paired |
> | `deti skola skolkarnovstavanie rano detom` | 200 | yes | 4: `chat-b6d15db0`, `chat-f9df023b`, `fusion-task-RUFU-278`, `-641` / 1 | 5: `chat-b6d15db0`, `chat-f9df023b`, `fusion-task-RUFU-278`, `-379`, `-760` |
> | `ak som mal operaciu kolena rehabilitacia` | 200 | **no** | 0 / 5 | 0 |
> | `vianoce darceky rodina svatky stol` | 200 | yes | 0 / 5 | 0 |
> | `dovolenka taliansko leto rodina plaz` | 200 | yes | 0 / 5 | 0 |
>
> **Aggregate over the 18.** `semantic-search` answered `200` on 18/18 — no 401, 404, 405, 501 or 503, and
> run-audit records zero `semantic-search` refusals in the 14 days since the flag went on. The vector lane
> returned ≥1 usable own row on 9 and nothing usable on 9. It reached the caller **once** (`fusion-task-RUFU-380`);
> in the other 8 of those 9 the delivered page was still the durable-file lane. The ON leg delivered any
> `stash://` row in 3 of 18 queries; the flag-off-equivalent leg delivered one in 5 of the 10 pairs run. The
> keyword-only leg surfaced a row the ON leg did not in 4 queries; the ON leg surfaced a row the keyword-only
> leg did not in 1.
>
> **Two confounders, both measured, because either one alone would make this table lie.** (1) In the three
> project-vocabulary pairs the legs asked the *same* keyword request yet delivered different pages (0 versus
> 3-4 remote rows): the durable-file lane scores the **raw** query, so a five-word query fills the five slots
> with `.fusion/memory/*.md` rows and squeezes the identical keyword answer off the page
> (pre-fix `mergeMemoryFileLayerHits` sorted both lanes by score into the page; the operator probe
> hardcodes `{ query, limit: 5 }`). That difference is the file lane's reaction to query length, not the vector lane's.
> (2) The page boundary is not stable: `deti` asked three times identically returned three different five-row
> sets (`fusion-task-RUFU-641`, `-929`, `-379` each took a slot once). Single-shot row-set differences at
> limit 5 are therefore not lane evidence — which is why the table names rows rather than counts.
>
> **What the operator asked, answered (pre-fix; the delivery half was fixed the same day, see below).**
> Switching the row on was not a dead control — the endpoint was asked on every multi-token recall and
> answered — but before the merge fix it did not make recall find things it did not: the caller's page went
> to the durable-file lane in 14 of 18 reads, and where the vector lane was usable the vector row survived
> the five-slot merge once. The reason is not the endpoint refusing: the scope filter
> discards the bulk of every page it is given (`memory:stash-read-scope` reads on these queries carry
> `droppedForeignCount` 19-30 of `matchedCount` 19-30), leaving 0-3 own rows against up to 5 durable-file rows.
> Checklist item 5 below is now answered by an authenticated probe (200, not 401); item 6 is answered as *no*,
> not reliably — two queries returned concept-matched events, the rest returned the file lane or the keyword
> baseline.
>
> **Fixed the same day, at the merge (RUFU-1337).** `mergeMemoryFileLayerHits` reserved nothing for the remote
> lane, so once the durable-file lane filled five slots on score the vector row was cut even when the vector lane
> had answered — 8 of the 9 usable reads above. It now reserves one slot for the remote lane, mirroring the slot the
> durable-file lane already had, so a read where Stash returned a usable project-owned row delivers one.
> This table stays the **pre-fix** measurement and is deliberately not restated; the scope filter's discard
> (19-30 of 19-30) and therefore the *number* of usable reads are unchanged by the fix.
>
> **Measured after the fix (RUFU-1337 readout, 2026-12-04 15:3x UTC).** Instrument unchanged:
> `POST /api/memory/test` (board :4040), readout through the Stash backend access log
> (`docker logs --timestamps stash-backend-1`). 10 multi-token queries were run:
>
> - **10 of 10** produced a `/me/sessions/events/semantic-search` access-log line;
> - **6 of 10 delivered a `stash://` row to the caller, every one at position 4 — the last slot of the
>   five-slot page**;
> - 4 of 10 delivered nothing.
>
> Pre-fix baseline, for contrast: 3 of 18 with no fixed position.
>
> **Position 4 is the reservation signature, not chance.** The reservation arm in
> `mergeMemoryFileLayerHits` writes `page[page.length - 1] = remote[0]` only when the remote lane held a
> row and the page was full; with page size 5 that index is 4. Pre-fix, a surviving remote row competed on
> score and could land anywhere on the page. A repeat run must record the position: it is the only number
> that separates the reservation arm from accidental survival.
>
> **What this readout does not bound.** The merge reserves the *remote lane's* slot, and the remote lane is
> one array — semantic hits when the vector branch is usable, keyword hits otherwise — so a delivered
> `stash://` row is not by itself proof the semantic leg produced it. A `4 of 10` non-delivery is
> consistent with the remote lane holding nothing usable after the scope filter. Concept match, corpus
> embedding coverage, and the scope filter's admission rate are **not** measured by this readout.
>
> **Two measurement traps (both paid for).** (1) A single-token query is not the semantic leg: the vector
> branch requires at least two whitespace tokens (`rawTrimmed.split(/\s+/).length >= 2` in `read()`), so a
> single-token control never enters it — the pre-fix run once checked its own control leg and mistook it
> for the ON leg. (2) An empty `docker logs` window is not a broken instrument, often only a traffic-free
> one; verify by issuing a query inside the same window and seeing its own access-log line.
>
> **Residual gap, unchanged from 2026-12-03 - with one split: delivery has left this gap (RUFU-1337 fixed
> where a usable row can land and the readout above measured it), coverage has not.** Corpus embedding
> coverage is still unmeasured (`psql` to
> `stash-postgres` unavailable on both days), and this instrument cannot separate "the endpoint answered 200
> with an empty list" from "it answered with rows that the scope filter and hygiene pass discarded", because
> both leave the client identically and `memory:stash-read-scope` is read after the merge. The instrument that
> separates them is in-process — `getStashReadOutcome(baseUrl, "semantic-search")` sampled between the two
> lanes of one call — which needs the Stash key and so belongs to an agent lane holding `fn_secret_get`, not
> to a credential-free probe. Coverage stays unverified, not assumed.

<!-- FNXC:StashSemanticDeliveryMeasurement 2026-12-15-22:19 (RUFU-1350):
The delivery effect of semantic recall is measured post-fix (RUFU-1337 readout, 2026-12-04: 10 of 10
queries hit the semantic endpoint, 6 of 10 delivered a stash:// row at position 4 - the reserved last
slot of the five-slot page - 4 of 10 delivered nothing; pre-fix baseline 3 of 18 with no fixed position).
No document may restate the pre-fix 18-query table as current state; the table survives as labelled
history only. Position 4 is the reservation fingerprint: a repeat run must record the position, because
it is the only number that separates the reservation arm from accidental survival. Two measurement traps
are standing warnings: a single-token query is not the semantic leg (the vector branch requires at least
two whitespace tokens), and an empty docker logs window is often just traffic-free, not a broken
instrument. Pinned by packages/engine/src/__tests__/stash-semantic-delivery-doc-accuracy.test.ts.
-->

## Why this evaluation exists

RUFU-121 normalized Stash recall queries to single-keyword / explicit-`OR` ASCII for Postgres
`websearch_to_tsquery('english')` (Stash `GET /api/v1/me/sessions/events/search`). That is
keyword-only by construction: a multi-word semantic query like `LCM B.1 B.2 priorita plan`
matches on the first keyword (`LCM`) only, so events that mention the same concepts under
different words never surface — the observed failure mode that forced agents to grep disk for
memory recall. There is no fix inside the keyword endpoint's semantics; a vector/semantic
path is the only route to concept-based recall. This document records, with evidence, whether
the deployed Stash backend can serve that path, the decisions made, and the rollout steps the
operator still owns.

## 1. Upstream foundation inventory (Stash `main` @ a3094990e9b26308dbef9ff9d5a40a2753e58970)

Verified read-only from a dedicated worktree of the local clone
(`/home/schindler/git/stash/.worktrees/fusion-rufu-126`), primary checkout left untouched.

The Stash backend already ships **all of the vector infrastructure** — it is simply not
exposed for session events, not bundled in the image, and never backfilled:

| Component | Location (Stash repo) | State on main |
|---|---|---|
| `history_events.embedding vector(384)` | `backend/migrations/versions/0001_initial_schema.py` (L296) | present since initial schema |
| HNSW cosine index `idx_history_events_embedding … WHERE embedding IS NOT NULL` | `0001_initial_schema.py` (L517) | present (partial index — empty corpus = zero index cost) |
| `content_hash` / `embed_stale` gating columns + `idx_history_events_embed_stale` | `backend/migrations/versions/0016_embedding_content_hash.py` | present |
| `memory_service.search_scope_events_vector(owner_user_id, user_id, query_embedding, limit=20)` | `backend/services/memory_service.py` (L657) | **zero callers** (verified by repo-wide grep). `1 - (embedding <=> $2) AS similarity`, `embedding IS NOT NULL`, scope-isolated via `owner_user_id = $1` + `readable_session_event_condition`, `ORDER BY embedding <=> $2 LIMIT $3` |
| Write-time embedding pipeline | `memory_service.push_event` (L154) / `push_events_batch` (L232): `if embedding_service.is_configured(): _schedule_event_embed(…)` (fire-and-forget; failure flips `embed_stale = TRUE`) | present but gated on `is_configured()` |
| Beat reconciler | `backend/tasks/embeddings.py` (`reconcile()`, Celery Beat every 60s): `_reconcile_history_events` selects `WHERE embed_stale LIMIT 32`, `LEFT(content, 6000)` (MAX_TEXT_CHARS), hash-gated; early-returns 0 when `not embedding_service.is_configured()` | present, but **only retries `embed_stale = TRUE` rows** — never `embedding IS NULL AND embed_stale = FALSE` |
| Provider auto-detection chain | `backend/services/embeddings/auto.py`: `EMBEDDING_PROVIDER` (default `auto`) → `OPENAI_API_KEY`/`EMBEDDING_API_KEY` → openai_compat; `HF_TOKEN` → huggingface; else → **local** sentence-transformers (`all-MiniLM-L6-v2`, 384 dims). `LocalEmbedder.is_configured()` is true iff `sentence_transformers` imports | present |
| Unexposed endpoint precedent | `backend/routers/files_tree.py:642` — `GET /me/pages/semantic-search`: 503 "Embedding service not configured" when `not embedding_service.is_configured()`; `query_embedding = await embedding_service.embed_text(q)`; 500 "Failed to embed query" when None; raw rows | present in deployed OpenAPI (also `/me/tables/{table_id}/rows/semantic-search`) |
| Response model | `backend/models.py` — `HistoryEventResponse` **already has `rank: float &#124; None = None`**; `HistoryEventListResponse` = `{events, has_more}`. FTS `search_scope_events` already returns `ts_rank(…) AS rank` in row dicts | no model change needed — vector rows return `similarity`, the new router maps it into `rank` |
| **Gap 1 — endpoint** | no `GET /me/sessions/events/semantic-search` route in `backend/routers/memory.py` | **absent** (404 baseline, verified live) |
| **Gap 2 — embedder dependency** | `backend/requirements.txt` (36 lines) contains **no `sentence-transformers`**; `backend/Dockerfile` L27 installs from that file | **absent** — the zero-API-key local path (what `auto` resolves to on a self-hosted box) can never become configured |
| **Gap 3 — backfill** | no task touches `history_events` rows with `embedding IS NULL AND embed_stale = FALSE` | **absent** — the pre-existing corpus stays invisible to vector search forever |

> Spec note: the RUFU-126 PROMPT cited `migrations/0011_embeddings.sql` / `0013` / `0014`;
> the actual alembic versions are `0001_initial_schema.py` (embedding column + HNSW index)
> and `0016_embedding_content_hash.py` (content_hash/embed_stale). Same facts, corrected paths.
> The PROMPT also cited `search_scope_events_vector(owner_user_id, query_embedding, limit,
> viewer_user_id)`; the actual main signature is
> `search_scope_events_vector(owner_user_id, user_id, query_embedding, limit=20)`.

## 2. Deployed instance evidence (read-only re-verification, 2026-08-19 10:01–10:05 UTC)

All checks executed read-only against the live deployment; nothing was modified.

| Check | Result (2026-08-19) | 2026-08-18 baseline |
|---|---|---|
| Containers | `stash-backend-1` (API :3456, healthy, `ghcr.io/fergana-labs/stash-backend:0.1.362`, up 5 days), `stash-worker-1` + `stash-beat-1` (same image), `stash-frontend-1` (:3457, 0.1.362), `stash-postgres-1` (pgvector/pg16, healthy), `stash-redis-1`, `stash-collab-1` | same container set |
| OpenAPI | `GET http://127.0.0.1:3456/openapi.json` → **200, 242 paths**. **Divergence:** the spec moved from `/api/v1/openapi.json` (200 on 2026-08-18) to `/openapi.json`; the old path now 404s | 200 at the old path |
| `/api/v1/me/sessions/events/semantic-search` | **ABSENT** from OpenAPI → pre-patch 404 baseline holds | absent |
| Precedent endpoints | `/api/v1/me/pages/semantic-search`, `/api/v1/me/tables/{table_id}/rows/semantic-search` present | present |
| Keyword endpoint | `/api/v1/me/sessions/events/search` present; 401 without auth (frontend :3457 proxies `/api/v1/*` to the backend, so `DEFAULT_STASH_URL` = `http://127.0.0.1:3457` remains a valid API base URL) | present |
| Embedder in container | `docker exec stash-backend-1 python3 -c "import sentence_transformers"` → `ModuleNotFoundError` | not installed |
| Embedding envs | `env` in `stash-backend-1`: no `EMBEDDING_*`, no `OPENAI_API_KEY`, no `HF_TOKEN` → `embedding_service.is_configured()` = **False** → write-time embedding disabled | same |
| Corpus | read-only `SELECT count(*) AS total, count(embedding) AS embedded, count(*) FILTER (WHERE embed_stale) AS stale, min(created_at)::date, max(created_at)::date FROM history_events` → **total=134, embedded=0, stale=0, 2026-07-09 → 2026-08-19** | total=126, embedded=0, stale=0 |

Corpus grew 126 → 134 between verifications and is **still 100% unembedded** — consistent
with the embedder being absent on every write since 2026-07-09.

## 3. Decisions (D1–D5)

### D1 — Separate endpoint, not a `mode=vector` parameter

`GET /api/v1/me/sessions/events/semantic-search?q=&limit=` as a **new path**, mirroring the
in-repo `/me/pages/semantic-search` precedent.

**Rejected alternative — `mode=vector` param on `/events/search`:** FastAPI silently ignores
undeclared query parameters, so a `mode=vector` request against an *unpatched* server would
return keyword results **mislabeled as vector** — the client could not distinguish "vector
search returned keyword-shaped data" from real vector results, and there is no contract-level
way to detect the mode was ignored. A new path 404s cleanly on an unpatched server (detectable
capability), matches the precedent already shipped for pages, and keeps the keyword endpoint's
wire contract (normalized `q`, limit cap, fail-closed behavior) untouched.

### D2 — Vector-first applies only to multi-word queries

The vector branch fires only when the **trimmed raw query has ≥2 whitespace-separated
tokens**. Single-word queries stay keyword-only.

**Rejected alternative — vector for all queries:** for a single token, exact-token FTS is the
best available baseline (the word either is there or isn't); a vector round-trip adds embed
latency + API cost with no recall upside, and it would change behavior for the common
single-word probe (`exists()`-style reads, one-word lookups).

### D3 — Opt-in `stashVectorSearch` project setting (default `false`), not auto-detection

An explicit boolean project setting gates the whole vector path. **Default off = zero behavior
change** until the operator enables it: this is a prototype, and enabling it is a per-project,
visible, one-line, instantly reversible decision.

**Rejected alternative — automatic capability detection (e.g. probe the semantic endpoint,
cache the answer):** changes default behavior for every project (no longer zero-risk), pays a
per-process 404 round-trip cost against unpatched servers, hides the decision behind
implication instead of a setting, and couples "is the server patched?" to "is the feature
wanted?" — two orthogonal questions.

### D4 — The upstream patch closes three gaps

1. **Endpoint** — `GET /me/sessions/events/semantic-search` in `backend/routers/memory.py`,
   mirroring `search_events` auth/isolation (`Depends(get_current_user)` +
   `Depends(get_scope)` + `_check_member`) and the pages-semantic-search error contract (503
   when the embedder is unconfigured, 500 when the query embedding fails), returning
   `HistoryEventListResponse` with each row's `similarity` mapped into the existing `rank`
   field.
2. **Embedder dependency** — `sentence-transformers` added to `backend/requirements.txt`
   (installed by `backend/Dockerfile` L27). This is the zero-API-key path that `auto`
   provider detection resolves to on a self-hosted deployment; no operator env changes needed.
3. **Backfill** — a bounded, idempotent `history_events` backfill task for rows with
   `embedding IS NULL` (batch 32, `LEFT(content, MAX_TEXT_CHARS)` + content-hash gating, same
   shape as the reconciler). This is load-bearing: the 60s Beat reconciler only retries
   `embed_stale = TRUE` rows, so the pre-existing corpus (134 rows, all unembedded, all
   `embed_stale = FALSE`) would otherwise **stay invisible to vector search forever**.

### D5 — Score mapping and scale caveat

Vector hits map the response `rank` (= cosine similarity, 0..1) directly to
`MemorySearchResult.score`; the keyword path keeps its positional scores (2.0 for rank 0, 1.0
for rank ≥1). **The scales differ.** Consumers that apply client-side minimum-score filters
(e.g. RUFU-120 per-turn recall) must treat the score scale as per-backend: a threshold tuned
for the keyword scale (2/1) does not transfer to the similarity scale (0..1). Missing or
non-finite `rank` → `1.0` (neutral, never NaN-poisons a sort).

## 4. Fusion wiring design (RUFU-126 Step 4)

- `StashMemoryBackend` gains a `vectorSearch?: boolean` constructor option (default `false`).
- `search()` vector-first branch, **before** the existing keyword path: flag on **and**
  ≥2 whitespace-separated tokens in the trimmed raw query **and** no negative-cache hit →
  `GET /api/v1/me/sessions/events/semantic-search?q=<raw trimmed, capped at 200 chars>&limit=<same
  computed limit>` through the same `StashHttpClient` seam.
  - 2xx with a non-empty `events`/`results` array → map to `MemorySearchResult[]` in the same
    shape as the keyword path (`path: stash://session/<session_id> | stash://event/<id>`,
    `lineStart`/`lineEnd: 1`, `snippet: (content ?? snippet ?? "").substring(0, 500)`,
    `score: Number.isFinite(rank) ? rank : 1.0`, `backend: "stash"`) and **return**.
  - **Any** vector failure — network error/timeout, non-2xx, malformed body, or an empty
    result list — falls through to the existing RUFU-121 keyword path **byte-identical**
    (normalized `q` via `normalizeStashSearchQuery`, legacy empty-query URL, limit cap,
    fail-closed `[]`). The vector path can therefore never make recall worse than the keyword
    baseline.
  - **Negative-capability cache** (per-process `Map` keyed by `baseUrl`, TTL 1h,
    `__resetVectorCapabilityCacheForTests` test seam mirroring the folder-cache pattern):
    recorded **only** for statuses {404, 405, 501, 503} (parsed from the
    `Stash returned <code>:` error prefix) — i.e. "this server cannot do vector search at
    all". 422/500 and network errors are **never** cached (transient/malformed, retry next
    call). Single-word queries never attempt vector. Flag off → keyword path only.
- `resolveMemoryBackend` stash branch:
  `new StashMemoryBackend({ baseUrl, apiKey, vectorSearch: settings?.["stashVectorSearch"] === true })`.
- `settings-schema.ts`: `stashVectorSearch: false` immediately after the `stashApiKey: ""`
  line. (At the time all three Stash keys lacked UI rows; `stashUrl` and — since RUFU-1313,
  2026-12-03 — `stashVectorSearch` have one each, `stashApiKey` still has none.)

## 5. Operator rollout checklist (this task does NOT execute any of it)

1. **Merge upstream:** review and merge Stash branch
   `fusion-rufu-126-sessions-semantic-search` (local worktree
   `/home/schindler/git/stash/.worktrees/fusion-rufu-126`, base `main` @ a3094990).
2. **Rebuild image:** build + push a new `ghcr.io/fergana-labs/stash-backend` tag (maintainer
   action) and redeploy `stash-backend-1` / `stash-worker-1` / `stash-beat-1` (worker and beat
   share the backend image — the backfill task and the reconciler both need the new dep).
3. **Verify embedder:** `docker exec stash-backend-1 python3 -c "import sentence_transformers"`.
   First embed downloads `all-MiniLM-L6-v2` (~90 MB from HuggingFace) — confirm egress and a
   writable model cache.
4. **Backfill:** trigger the one-shot backfill task
   (`backend.tasks.embeddings.backfill_history_event_embeddings`) and verify
   `count(embedding)` grows from 0 toward the corpus total (134 at verification time).
5. **Verify endpoint:** `GET http://127.0.0.1:3456/openapi.json` lists
   `/api/v1/me/sessions/events/semantic-search`; smoke-test a query with the project's API key
   (also reachable via the frontend proxy on :3457).
   **Answered 2026-12-04 (RUFU-1313), authenticated: `200` on 18/18 queries** — see the measured block
   above. Checklist item 3 (embedder import) rides on that: a 503 from a missing `sentence_transformers`
   would have shown up as a refusal and the negative-capability cache firing instead.
6. **Enable flag:** set project setting `stashVectorSearch: true`; verify multi-word recall
   (e.g. `LCM B.1 B.2 priorita plan`) returns concept-matched events.
   **Answered 2026-12-04 (RUFU-1313): the flag is on and multi-word recall does not reliably return
   concept-matched events** — 2 of 18 queries returned a concept-matched Stash row to the caller, and the
   rest returned the durable-file lane or the keyword baseline. The flag was not written by this
   measurement; it was already `true`.
   **Post-fix pointer (RUFU-1337):** the banner's readout measured *delivery and position* (6 of 10
   queries delivered a `stash://` row, every one at the reserved last slot), not concept match — the
   concept-match answer above stands unchanged.
7. **Rollback:** client-side kill switch = set `stashVectorSearch: false` (immediate, no server
   change — the keyword baseline resumes). Server-side rollback is independent (redeploy old
   image); the backfilled embeddings are inert unless vector search is used.

## 6. Out of scope (recorded, not done here)

- Live-instance changes (image rebuild, env, backfill execution, flag enablement) — operator
  task.
- `mode=vector` param, topic filtering on the vector path, MCP surface, TencentDB port.
- ~~Settings UI row for `stashVectorSearch` (schema-only, consistent with the other Stash keys).~~
  **Shipped 2026-12-03 by RUFU-1313** — Settings → Memory → "Stash semantic recall", Stash-only.
- Per-event scores on the keyword `/events/search` endpoint (candidate follow-up; see task).
