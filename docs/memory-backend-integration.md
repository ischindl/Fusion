# Stash Memory Backend Integration

[← Docs index](./README.md)

Fusion persists AI "memory" — task-completion shots, chat-session transcripts, recall hits,
and per-conversation read focus — to a pluggable memory backend. The only memory backend
currently wired into Fusion is **Stash**, a session-oriented event store. This document is the
canonical operator guide for how Fusion talks to Stash, how it authenticates, how it isolates
projects, and how conversation memory is captured and focused.

There is intentionally **no** TencentDB backend in this build. The backend enum only ever
resolves `stash` (or the default `qmd` no-op); a TencentDB backend type, URL setting, or
integration doc does not exist.

<!-- FNXC:MemoryBackendIntegration 2026-10-12-03:46:
RUFU-461 arrived describing a `memctx_save` tool that kept rewriting one note file as a Stash/Fusion bug.
`memctx_save` is neither: it belongs to the third-party `weauratech/pi-memctx` pi extension, and Stash is an
event store with no note files at all. An operator debugging "a memory save rewrote my note" needs to know
which store they are in before reading code, so the boundary between Fusion's memory backends and third-party
pi memory plugins is documented as a section rather than left to be discovered. -->

---

## 1. The Stash server

Stash exposes a small HTTP REST API used by Fusion for both read and write of memory events.
All calls are scoped to the authenticated operator's own user id.

- **SEARCH (read):** `GET /api/v1/me/sessions/events/search?q=<query>&limit=<n>`
- **RECENCY (broad read):** `GET /api/v1/me/sessions/events?limit=<n>&order=desc`
- **CAPTURE (write):** `POST /api/v1/me/sessions/events/batch`

The search route's `q` is declared `Query(..., min_length=1)` (`backend/routers/memory.py:146`), so a request
with no terms is refused with `422` before any query runs. The recency route is therefore the only route a
broad read can use, and `read()`/`exists()` use it (RUFU-1152). It requires no `q`, validates `limit` at
`le=200`, and answers `{ events, has_more }` in newest-first order — the same owner-wide answer shape, so
project scoping after the answer (below) is still required.

The events sent to `/events/batch` must conform to a Stash event shape that requires a
top-level `event_type`, `agent_name`, and `session_id` per event; a missing required field is
rejected with HTTP `422`. Fusion sets `agent_name` (default `"fusion"`) and `session_id` on
every event it uploads, so transcripts render correctly in the Stash `/sessions/<sessionId>`
GUI.

## 2. Server URL and configuration

- **Setting key:** `memory.backendType` — the resolved backend type. Only `"stash"` triggers
  Stash capture/recall. Any other value (including the default `"qmd"`) is a no-op for both
  capture and read, and a non-Stash backend never reads secrets.
- **Setting key:** `memory.stashUrl` — the Stash server base URL. When empty, Fusion falls
  back to the default `http://127.0.0.1:3457` (a locally-hosted Stash daemon). The stored
  value is trimmed of trailing slashes.
- **Setting key:** `memory.stashApiKey` — an **optional per-project override** for the API
  key. It is **never committed to source**; it is a runtime setting an operator can provide
  when they do not want to (or cannot) use the global secrets store.

## 3. Authentication

Fusion authenticates to the Stash server with an API key resolved in this precedence order:

1. **Per-project override** `memory.stashApiKey` (settings) — wins if set.
2. **Global secrets store** key `stash-api-key` (scope `global`) — read via the secrets-store
   `revealSecret`. This is the recommended mechanism; the key lives outside the repo in the
   operator's secret store and is never committed.

**This precedence applies to reads and writes alike** (RUFU-994). `resolveStashMemorySettings` is the
single resolver and the read paths — keyword search, semantic search, `read()`, the `exists()`
reachability probe, per-turn recall, and the memory tools — run it before the backend is constructed,
exactly as capture does. That was not always true: every write resolved the secret while every read
went straight from raw settings into `resolveMemoryBackend`, so the transport's
`if (apiKey) headers["Authorization"] = ...` rule sent a credential on `POST /events/batch` and no
header at all on `GET /events/search`. The result was a server-side asymmetry with no Fusion-side
symptom — 8 320 writes answered `201` while 2 334 reads answered `401`, and every read surface
reported "no memories". If reads are refusing on a host where writes succeed, this is the asymmetry
to re-check first.

The API key is **never hardcoded** in Fusion source. Resolution degrades fail-closed: a
missing or undecryptable secret resolves to an empty key (an unauthenticated request), so
capture becomes a no-op rather than an error. Only a Stash backend ever reads secrets — a
non-Stash or memory-disabled project triggers no secret read at all.

### What a refused read reports

A failed read still degrades to `[]` / `""` / `false` — no memory read path throws at a caller, and
that contract is unchanged. What changed is that the cause is now recorded, so **"nothing was
stored" and "we were not allowed to look" are two different answers**. Each read attempt records one
outcome per endpoint (`keyword-search`, `semantic-search`, `recent-events`, `read`, `exists`) from a
closed set:

| Code | What it means for an operator |
| --- | --- |
| `ok` | The server answered and returned results. |
| `no-match` | The server answered and found nothing. This is the honest empty case, not a failure. A surface may record it only for a request that was ANSWERED: a read lane that was refused records its refusal code under the surface's own endpoint instead, so a 403/422/503 broad read never appears here as an empty memory (RUFU-1152). |
| `key-unresolved` | Fusion sent **no** credential: no `stash-api-key` secret exists and no per-project override is set. Fix the configuration; Stash is refusing nothing it was given. |
| `refused-auth` | A credential was sent and Stash refused it (`401`/`403`). The key is wrong, revoked, or not granted on the read routers. |
| `refused-capability` | The route itself refuses (`404`/`405`/`501`/`503`) — an unpatched server or an unconfigured embedder. |
| `refused-scope` | A `403` on a request that SENT `X-Stash-Scope`. The credential was accepted and the workspace refused membership — a provisioning fix (the key is not a member of that scope), never a retry and never a fallback to the unscoped store. A `403` on a request that sent no scope stays `refused-auth`. RUFU-1154, contract in STAS-494. |
| `rejected-request` | The request was malformed to the server (`4xx` other than auth). |
| `timeout` | The connection was accepted and the request was sent, but the answer came later than Fusion's request bound (`STASH_REQUEST_TIMEOUT_MS`, 10 s). The server is UP and slow: the knob is the bound or which lane/limit the query asks for — **not** the URL, and not a container restart. |
| `no-connection` | Nothing answered the connection (`ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH`). The knob is the project's `stashUrl` setting (default empty, code-owned fallback `http://127.0.0.1:3457`) or the server's availability — **not** the timeout. Fusion records this code only when the operating system actually reported one of those codes; it never infers a dead server from missing information. |
| `unreachable` | The read failed below the status layer and Fusion cannot attribute a cause. It is **not** a statement that the server is down: a severed connection (`ECONNRESET`), an aborted request, and any rejection carrying no status and no error code all land here. Start with the two codes above — if the record were attributable it would have been one of them. Rows written before this split used this one code for every transport failure *including timeouts*, so a query spanning the change must not read the old rows as dead servers. |
| `malformed` | The server ANSWERED with something Fusion could not use: a 2xx whose body would not parse, or (since RUFU-1160) a data lane's 2xx that carried no usable result list. This is a bad answer, not a connectivity problem — the address is fine. `exists()` is the deliberate exception: it is a reachability probe, so an answer with no body there is `no-match`, not `malformed`. |

Three surfaces carry it, none of which needs the container log:

- `GET /api/memory/backend` and `POST /api/memory/test` return `stashReadOutcome` — the last outcome
  code recorded for the configured server, or `null` when nothing has been read from it yet.
- `memory:stash-read-refused` run-audit rows count a standing refusal (see
  [`docs/run-audit.md`](run-audit.md) → A Stash read that was refused rather than empty).
- One `log.warn` per (server, code) per 15-minute window names the code and the endpoint class.

Because that last record is keyed by (server, code), a server that both refuses connections and
exceeds the bound now yields **two** records per window where it used to yield one. That is the split
working: the two arms are opposite repairs and must not share one counter.

No key material, URL, response body, or server error text reaches any of the three.

**A scoped read that dropped rows is a different truth from a refused one, and is reported separately.**
The codes above answer "did we get to look at all"; a second closed class answers "what did we keep":
`all-own` (every row the server returned belongs to this project), `dropped-foreign` (a row proved to
belong to another Fusion project on this Stash account was crossed out), and `dropped-unidentified` (a
row carried no project identity at all, which includes a server that stopped returning `metadata` in its
search response). The last class is why a recall can be **empty while the memory is not**: Fusion does not
keep an unattributable row, so a backend that omits `metadata` yields a counted empty answer rather than
someone else's notes. Section 4 covers the match rule and where the counts surface.

`stashVectorSearch` (schema default **`false`**) is controlled in **Settings → Memory → "Stash semantic
recall"**, rendered only when the project's memory backend is Stash (RUFU-1313, 2026-12-03). Before that
row existed the flag was reachable only by editing the project settings file, and
`scripts/deploy-rufu-132-vector-search.mjs` had already set it to `true` on this host's RunFusion project
— measured `stashVectorSearch = true` on 2026-12-03 by that script's own read-only `--check`. So "the
deployed configuration is off" is no longer a statement anyone may make without measuring it.
When it
is on and the semantic endpoint refuses — for capability reasons or on auth grounds — Fusion suppresses
further semantic attempts for one cache window instead of burning the request on every turn, while the
keyword fallback keeps running every turn. A rotated or newly-installed key is therefore re-probed when
the window expires, not on the next turn; the keyword lane recovers immediately.

Measured 2026-12-04 (RUFU-1313), with the paired hit-set table in
[`docs/research/stash-vector-search-evaluation.md`](research/stash-vector-search-evaluation.md): on this host
the flag is on, `semantic-search` is asked on every multi-token recall and answers `200` (18/18 attributed
queries, zero refusals in 14 days of run-audit), and it returned ≥1 usable project-owned row on half of them
— while the caller's five-row page carried a `stash://` row in 3 of 18 reads. So the suppression design above
has never fired here for capability reasons, and in that **pre-fix** measurement the reason semantic recall
was not yet visible to the operator was not a refusal: two causes stacked. The scope filter discards most of
each page (19-30 of 19-30 matches) — that discard stands, unchanged by any later fix. The five-slot merge,
in which the durable-file lane outscored the remote lane and cut the vector row, is the second cause — and it
is fixed and now measured (RUFU-1337, confirmed below).

Fixed 2026-12-04 (RUFU-1337), at the merge and not at the endpoint: `mergeMemoryFileLayerHits` now reserves one
slot for the remote lane (`packages/core/src/memory/project-memory.ts`), mirroring the reservation the durable-file
lane already had, so a read where Stash returned a usable project-owned row delivers one. The two reservations are
mutually exclusive by construction and `limit: 1` reserves nothing in either direction. The scope filter is
untouched — most matches belong to other projects and stay discarded by design — so this changes which rows
survive the page, never how many the endpoint returns.

**Measured after the fix (RUFU-1337 readout, 2026-12-04):** 10 of 10 multi-token queries asked the semantic
endpoint, **6 of 10 delivered a `stash://` row to the caller, every one at the reserved last slot (position 4
of the five-slot page)**, and 4 of 10 delivered nothing; the pre-fix baseline was 3 of 18 with no fixed
position. The full derivation, the position-4 reservation signature, what the readout does not bound, and the
two measurement traps live in
[`docs/research/stash-vector-search-evaluation.md`](research/stash-vector-search-evaluation.md).

<!-- FNXC:StashSemanticDeliveryMeasurement 2026-12-15-22:19 (RUFU-1350):
The delivery half of semantic recall is landed and measured post-fix (RUFU-1337 readout, 2026-12-04:
10 of 10 endpoint hits, 6 of 10 delivered stash:// rows at position 4 - the reserved last slot of the
five-slot page - 4 of 10 nothing; pre-fix baseline 3 of 18, no fixed position). This guide may not restate
the pre-fix effect as current truth: the scope-filter discard stands, but the five-slot merge cause is fixed
and measured, and what remains deferred is corpus embedding coverage and the scope filter's admission
rate, not delivery. Pinned by
packages/engine/src/__tests__/stash-semantic-delivery-doc-accuracy.test.ts.
-->

### How to measure what a Stash recall actually did (RUFU-1349, 2026-12-14)

`POST /api/memory/test` answers with the facts that used to require `docker logs stash-backend-1` archaeology.
Three fields beyond the surviving page:

- `stashVectorSearch` — the flag exactly as the backend resolved it (strict `=== true`), so an absent or
  non-boolean setting reads `false` the same way the gate reads it.
- `semanticLane` — the semantic lane's recorded verdict for the probe that just ran: `reason` from the closed
  set `attempted` / `flag-off` / `empty-query` / `single-token` / `capability-cached`, `attempted`, which
  read lane wrote it (`scoped` or `personal`), and the counts `rowCount`, `matchedCount`, `ownCount`,
  `droppedForeignCount`, `droppedUnidentifiedCount`, `limit`, `at`. `null` when the probed backend was not
  Stash or the record predates the probe (a stale verdict is never echoed as this probe's).
- `lanes` — the pre-merge sizes the two-lane search actually saw: `remoteCount`, `fileCount`, `mergedCount`,
  `limit`. `null` when the two-lane path did not run (a one-lane backend has no merge to conceal).

The rule the probe keeps: it reads nothing and writes nothing new. No settings write (the switch stays
operator-owned — `PUT /api/settings` is last-write-wins over the whole object), no new HTTP call (the values
are the read's own locals, handed out through an out-param and a per-(server, project) record written at the
vector gate that acts on them), and no new run-audit event. The payload carries counts, booleans and enum
strings only — no recalled snippet, score, file body, or URL — because the endpoint is reachable without any
credential. A one-token query is now self-labelling (`reason: "single-token"`) instead of silently taking
the keyword route, which is the misreading RUFU-1313's A/B made.

## 4. Per-project isolation

Memory events carry a **provenance discriminator** derived from the project root (e.g.
`fusion:<slug>`), and since RUFU-1008 that discriminator is also **the isolation mechanism** — enforced
by Fusion on the way in, not by Stash on the way out.

> Stash scopes its store by **owner user id** (`owner_user_id IN accessible_scope_ids_sql(1)`). It has
> no notion of a Fusion project. Two Fusion projects owned by different operators are therefore
> isolated; every Fusion project belonging to **one** operator shares a single read domain, and a
> search returns all of them.

What replaced the earlier claim that "Stash enforces isolation itself" is a client-side check at the one
place a Stash read enters Fusion — `scopeItemsToProject()` in `packages/core/src/memory/memory-backend-stash.ts`,
which both the keyword and the semantic branch pass through before anything is mapped, and which `read()`
inherits because `read()` is built on `search()`. A row is ours when **exact equality** holds:

- its `metadata.discriminator` equals the discriminator this project root derives, or
- its top-level `session_id` equals the id `write()` derives from this root.

No prefix, no substring, no normalisation, no case folding. A resemblance test is the defect: it would
admit a sibling project's row while looking like a guard. A row that cannot be attributed — including one
whose `metadata` exists but carries no discriminator — is dropped rather than kept, so recall from a
server that stopped returning `metadata` goes **empty** and stays empty. A counted empty answer is the
correct answer; widening the match to keep rows would be cross-project leakage wearing the name of a
fallback.

Two consequences an operator should know:

- **The scope filter is not a server parameter.** RUFU-121 measured the Stash search route to be inert to
  undeclared query parameters, and re-measured on 2026-11-19 (RUFU-1008 Step 0) that adding a session or
  folder id to the request changes nothing about what comes back. Fusion therefore sends **no** scope
  parameter: it would advertise an enforcement that does not exist. Filtering happens after the response.

  > **Annotation 2026-12-03 (STAS-494, RUFU-1312).** This bullet's *measurement* stands and its
  > *conclusion* is falsified for one carrier. It was measured on undeclared **query parameters**, and for
  > those the conclusion is still true — nothing in this paragraph changes. But the boundary Stash now
  > sanctions is a **declared header**, `X-Stash-Scope`, and it is not inert: measured on the deployed
  > build today, `GET :3456/openapi.json` declares `x-stash-scope` on **143 of 327 operations across 281
  > paths** (image `stash-backend:main-007347cc-pi`). What remains true is the sentence's subject —
  > *Fusion* still sends no scope header, because the client half (RUFU-1154) has not shipped, so today's
  > isolation is still Fusion-side filtering. What is no longer true is the reason: enforcement on the way
  > out now exists, and a per-project machine key minted on its own scope user already gets boundary from
  > the credential rather than the header. Provisioning that key is an operator procedure and it is
  > written up in [the Stash project scope runbook](./stash-project-scope-runbook.md), which also names
  > the two irreversible costs (existing memory does not follow a new scope; `activate` is not idempotent).
- **Every drop is counted and reported.** Each read classifies its own answer as `all-own`,
  `dropped-foreign`, or `dropped-unidentified` and records the counts per **(Stash server, project)** —
  one dashboard process serves several projects, so a server-keyed counter would show one project's drops
  on another's page. `all-own` records nothing beyond the counters; a read that dropped rows emits
  `memory:stash-read-refused`'s sibling, [`memory:stash-read-scope`](run-audit.md#a-stash-read-that-dropped-another-projects-rows-rufu-1008),
  and surfaces its counts as `stashReadScope` on `GET /api/memory/backend` and `POST /api/memory/test`.
  Counts and a fixed class only: never a dropped line, another project's discriminator, or the server URL.

**Scoping after the answer costs rows, so the request buys a window (RUFU-1146).** Filtering on the far
side of a `limit`-sized request throws away rows that were never fetched, and on a shared account that
is most of them: measured over every scoped read on the host above (116 reads, `memory:stash-read-scope`),
Stash answered 839 rows, 261 survived (31 %), **33 reads (28 %) returned an empty page, and zero reads
returned the full limit they asked for** — the exact-limit request almost never reaches our own rows at
all. The keyword and vector branches now ask for `min(route ceiling, 6 × the caller's limit)`
(`stashReadFetchWindow`), scope, and trim to the caller's limit, so the page that comes back is the page
that was asked for and never wider. Three bounds keep that honest:

- the window never exceeds what the route itself validates — `le=200` on both `/me/sessions/events/search`
  and the recency route, `le=100` on the semantic route — because above either one "wider" is a 422, i.e. a
  worse read;
- at most **one** widening request per read, and only when the server filled the first window *and*
  fewer than `limit` rows survived scoping, so an exhausted store (the common case) costs nothing and a
  read is two calls, never a paging loop;
- if a deployed route refuses the wide window as a request (`400`/`422`), the exact-limit request is
  replayed and answered — the pre-fix shape — so shipping a wider window cannot produce less than it
  replaced.

`read()`'s broad recall and `exists()` keep the legacy empty-query URL byte-for-byte (RUFU-121 froze it,
and it is the shape the surviving `rejected-request` refusals attach to), so they are deliberately not
widened here. In the scoped row, `matchedCount` is now the rows the server answered **from that window**
while `limit` stays the page the caller asked for; `stash-read-window.test.ts` pins the arithmetic, the
single widening, the degrade, and the trim on every read surface.

The page that read returns is then **cleaned before it is sized** (RUFU-1088,
`packages/core/src/memory/stash-result-hygiene.ts`). The same build that returned a constant score returned
ten identical `bash` snippets, nine of them from one session: Stash keyword search indexes tool-invocation
events, so a busy session's tool rows outnumber a real session's prose rows and fill the page with the
tool's name. The lane therefore drops textless rows, drops single-bare-token rows unless the event type is
on the prose allowlist (`STASH_PROSE_EVENT_TYPES`), dedups by event id — or by `session_id` plus normalized
text when the server gave no id — and takes **one row per session** (`STASH_MAX_ROWS_PER_SESSION`): a page
of hits from one session is one lead to follow, not ten. Hygiene runs after RUFU-1008's project scoping and
before the final trim, so foreign and unidentified rows consume no slot and `limit` stays a promise about
the asking project's own rows. This changes only what the SAME answer contains: no second request, and the
URL stays exactly the contract RUFU-121 froze and RUFU-1146 widened. When hygiene empties a page the outcome
is `no-match` with a zero delivered count — never a padded page — and `GET /memory`'s `memories recalled`
header counts delivered rows, so it cannot announce four memories and print three bodies.

A cleaned page also stops lying about relevance. When every row carries the SAME score, each row is labelled
`rankingSource: "positional"` (the server's returned order, magnitudes untouched) or — when the server sent
no usable score but distinct `rank` values — `"server-rank-fallback"` (the magnitude becomes the rank tier:
first of N is N/N, last is 1/N). Every consumer then prints a sentence naming that order instead of
`(score N)`, and the `fn_memory_search` tool stops re-sorting such a page by path so the order it describes
is the order it rendered. A page with genuine distinct scores is untouched and unlabelled.

### Two read lanes while the corpus predates the scope (RUFU-1348)

Server-side tenancy costs the project its own history: Stash migrates nothing, so the day a scope is set,
every answer that predates it moves out of the scoped view. Reading only the scoped lane would report that
as an empty memory, which is the one confusion RUFU-1008 exists to make impossible. So a scoped read runs
two lanes through the one seam every read surface shares (`fn_memory_search`, `fn_memory_get`, per-turn
recall, UI recall): scoped first, then the personal domain, scoped rows leading, cross-lane duplicates
collapsed, and the page never larger than the caller's `limit`.

The lane's edges are the part worth reading twice. It does not exist when no scope is configured — the wire
stays byte-identical and one request stays one request. It never carries a write. It cannot answer a scope
refusal: on `refused-scope`, or on a scope value the server rejects, the personal lane is not even asked,
because a header-less request issued *because* the scoped request failed is the fallback
`scope-contract-for-integrators.md` forbids, not a recovery. And it is bounded in wall clock, not only in
request count: the pair may not exceed `STASH_DUAL_LANE_BUDGET_MS`, with the scoped lane allowed half of it,
because doubling recall latency on a scoped deployment would trade a memory gap for a per-turn stall.
Setting `stashLegacyPersonalReadLane` to `false` retires the lane — the discharge is an operator's
measurement that scoped rows now answer their own questions, and retiring it makes the pre-scope corpus
invisible again on purpose.

## 5. Per-conversation memory focus (read-time ranking bias)

Fusion implements **conversation focus** as an opt-in feature. Enable
`experimentalFeatures.chatFocus` in **Settings → Experimental Features** to show its composer
control and bias its proactive recall; the flag is default off, and persisted focus values are inert
until it is enabled. The focus is persisted per chat session via the schema migration
**`0059_chat_session_memory_focus.sql`** (`SCHEMA_BASELINE_VERSION` = `0059`), which adds a
`memory_focus` column to the chat-session table.

At read time, the memory topic / focus (the text an operator or model optimizes a conversation
around) is a **ranking bias, never a filter** (RUFU-172). The proactive per-turn recall cue runs
two searches over the whole project: lane P (keywords derived from the current message/step) and,
when a focus is active, lane T (whose query is the focus's own content terms joined by `OR`,
so the keyword backend's normalization preserves each of them — RUFU-173). Lane T entries lead the cue and
may take at most 60% of its 800-char budget, so whole-project memory always keeps its share —
nothing is hidden. Clearing the focus (empty / `all` / `*`) restores the single-search cue byte for
byte. The stale claim that the focus is a "Stash search topic parameter" performing read-time
scoping is removed: RUFU-121 dropped the inert `&topic=` push-down (the Stash search route accepts
`q` + `limit` only) and no backend filters by topic; the tool-level `topic` option remains a
hint for topic-aware backends.

**Lane T query shape (RUFU-173).** The focus's content terms are extracted with a Unicode-aware
tokenizer (diacritic letters stay inside their word; a hyphen-joined word stays one term),
stopwords and tokens under 3 characters are dropped, terms dedupe case-insensitively in the
focus's own word order, and up to 3 terms (each ≤24 chars) are joined with a single uppercase
`" OR "` inside a 96-character joined budget — trailing terms are dropped whole, never truncated.
Why `OR`: on the keyword path — which is what runs whenever `stashVectorSearch` is off, and it is off
at the schema level (the Settings row added in RUFU-1313 lets any project switch it on, and this host's
RunFusion project measured `true` on 2026-12-03, so "off" is not a safe assumption either) —
`normalizeStashSearchQuery` keeps **only the first word token** of a query unless a token
is literally `OR` — so RUFU-172's raw-phrase lane T collapsed a multi-word focus to one term in
exactly the configuration operators run. The backend's OR-preserving branch is the sanctioned
extension point: no Stash change and no change to RUFU-121's normalization contract. The joiner
survives that normalization because the server's non-ASCII strip runs *before* whitespace
collapse and token split, and `" OR "` is pure ASCII. The 96-char client budget sits inside the
server's 100-character token-boundary cap (which silently drops trailing terms), so every
term the client emits reaches the search. When no focus term survives (stopword-only focus),
lane T is **skipped entirely** — one search total — rather than sending an empty query, which
would hit the legacy broad-recall path and inject non-topical hits into lane T's lead slot. A
focus with a single usable token keeps the exact query string RUFU-172 sent, byte-identically.
Accepted consequence: one query string feeds both backend branches, so when `stashVectorSearch`
is enabled the semantic endpoint receives the OR-joined text including the literal `OR` tokens
(the ≥2-token vector gate is unregressed and diacritics still arrive intact). Residual
limitation, recorded not hidden: the server's non-ASCII strip does not transliterate, so a
diacritic term still arrives mangled (`pamäťové` → `pamov`); the OR join rescues the focus's
other surviving terms instead of collapsing the whole focus onto that one mangled term. True
diacritic keyword matching is the Stash-side deferred follow-up listed below.

> Note: `0049_chat_session_memory_focus.sql` is a clean-rebase-only artifact name and does **not**
> exist on this target. Origin's `0049` remains `0049_fn_8864_agent_activity_events.sql`. The
> memory-focus migration here is the new `0059_*.sql`, and no `0048_*.sql`–`0058_*.sql`
> migration was deleted or modified.

**Deferred follow-ups (tracked, deliberately not built):**

1. Mission-context executor focus — deriving an honest focus for the executor lane
   (RUFU-172 passes none; inventing one would fabricate bias).
2. Hard `metadata @> topic` filtering — index-backed corpus isolation; regresses recall today
   because no historical events carry topics (RUFU-172 non-goal).
3. Enabling `stashVectorSearch` — an operator decision, not a code action. The control shipped: the row
   is Settings → Memory → "Stash semantic recall" (RUFU-1313), and the read path has consumed the flag
   since RUFU-126 (`memory-backend.ts:2095`). **Its effect is measured as of 2026-12-04**
   ([`docs/research/stash-vector-search-evaluation.md`](research/stash-vector-search-evaluation.md)): live
   endpoint, `200` on every authenticated request. **The delivery half landed and measured the same day
   (RUFU-1337)**: the merge reserves one slot for the remote lane, and the post-fix readout confirms it —
   10 of 10 queries asked the endpoint, 6 of 10 delivered a `stash://` row at the reserved last slot
   (position 4), against a pre-fix baseline of 3 of 18 with no fixed position; the full table and the
   two measurement traps live in the research doc, not restated here.
   **The measurement half landed 2026-12-14 (RUFU-1349)**: `POST /api/memory/test` now answers with
   `stashVectorSearch`, `semanticLane` (matched/kept/dropped counts and a closed `reason` set) and `lanes`
   (pre-merge remote/file/merged counts) — see §3's "How to measure what a Stash recall actually did". The
   `psql` / in-process `getStashReadOutcome(baseUrl, "semantic-search")` reconstruction this item used to
   route readers to is no longer needed to observe what a recall delivered. What remains deferred is corpus
   embedding coverage (why the scope filter discards most matches is a corpus question, answerable only by
   looking at the corpus itself) and any change to how many matches the project scope filter admits — delivery
   itself is no longer deferred.
4. Stash-side raw-query passthrough / unaccent-aware keyword matching (`search_events`
   normalized-query-off or `unaccent`/`pg_trgm` matching) — the durable fix for diacritic
   keyword matching that RUFU-173 cannot deliver from this repo: the keyword normalizer strips
   non-ASCII characters without transliteration (`pamäťové` → `pamov`), so a diacritic focus
   term still cannot match its Slovak lexeme on the keyword path. RUFU-173's OR-joined lane T
   keeps every *surviving* focus lexeme as its own term instead of collapsing the focus onto
   one, but it does not restore diacritic matching. Crosses repositories and the RUFU-121
   normalization contract, so it stays a tracked follow-up rather than being silently dropped.

## 6. Complete-chat-session capture

Fusion captures **complete chat sessions** into Stash (not merely per-task completion shots).
A chat-store subscription turns the live conversation stream into per-message Stash memory
events:

- **Per-message events** — as each chat message is added, Fusion maps it to a capture event
  (`user_message` / `assistant_message` / `tool_use`, with `agent_name`, `content`, and
  `tool_name` for tool events) and progressively appends it to Stash. `session_id` is the
  **Fusion ChatSession id**, so the Stash `/sessions/<sessionId>` screen shows the full
  transcript.
- **Conversation-close flush** — when a session transitions to a final status (`archived`),
  any remaining buffered-but-not-yet-appended messages are flushed as a final batch. The final
  flush is **idempotent / dedup-safe**: already-appended per-message events are never re-emitted.

Capture is **best-effort / fail-closed / non-blocking**:

- A capture or secret-resolution failure never blocks or fails a chat or task completion.
- A disabled memory backend or a non-Stash backend makes capture a no-op.
- Captured content is written to the memory backend **only** — never to run-audit (run-audit
  rows carry ids/counts/outcomes only, per the FN-7158 rule).

### Per-task completion capture

In addition to chat transcripts, Fusion uploads the task's `agent-log.jsonl` transcript and a
terminal anchor event (`task_completion` or `task_failure`, session id `fusion-task-<taskId>`)
when a task terminalizes, so both the working conversation and the finishing state land in the
operator's memory. Like chat capture, this is best-effort and non-blocking.

**The capture is position-based and durable per task, not merely completion-gated.** Each task
carries a capture cursor on its own row, at key level in `task.sourceMetadata.memoryCaptureCursor`,
recording how many agent-log entries the backend confirmed storing (`entries`), which terminal
anchor it confirmed (`anchorKind`), and when the position was written (`at`). A capture therefore
sends only the transcript content **past** that position, and because the position only ever lands
on an event boundary, a run of consecutive assistant-text entries is either wholly sent or wholly
withheld — never half-stored and half-lost. The position rides the task row rather than a local
file or an in-process map, so an engine restart, or a different node sharing the same database,
resumes at the same place: three restarts in a row leave exactly one copy of every stored event.
A log that retention has since shrunk below the recorded position neither sends anything nor
lowers the position — that shape means "lines already uploaded were removed", not "there is new
work".

**Anchor rule.** If a terminal anchor is already confirmed stored and nothing lies past the
position, the capture sends **nothing at all** — not even a repeat anchor. Otherwise the anchor is
appended after the new transcript content, which is also what happens when no anchor was ever
confirmed and when the log is missing or pruned away (anchor-only, with a warning). The anchor's
kind is decided by the seam that fires the capture, never by `task.status`.

**Partial-upload rule.** When the backend reports a partial failure, only the leading events it
actually accepted advance the position, and the anchor is never recorded — the anchor is the final
event of the final chunk, so a stopped-chunk failure proves it was not stored. The accepted
residual: a retry after a mid-upload failure may re-send an already-stored prefix, because losing
the tail of a transcript is unrecoverable while a duplicate is only noise. The write itself is
best-effort and happens last: an upload that already landed is never reported as a failure just
because its position could not be persisted.

The synchronous in-memory gate (`capturedMemoryTaskIds`) remains **only** as the intra-process
concurrency guard — it stops two seams firing for one task inside the same tick, the window a
durable read cannot cover because the read is itself an await. It is not a content dedupe and no
longer carries that job; there is exactly one position record and no second dedupe anywhere, neither
a write-time unique index on the Stash side nor a read-side collapse.

<!-- FNXC:MemoryCaptureCursor 2026-11-24-18:43 (RUFU-978):
Documented the durable cursor contract here because the operator-visible symptom was ~4.7M
re-uploaded rows in `fusion-task-*` sessions: the only gate that existed was a process-local Set,
so a restart re-uploaded the whole transcript and a task whose capture already ran could never
deliver lines produced later. Both halves were one missing fact (the confirmed position), which is
why the fix is one position record rather than a second dedupe path. -->

---

## 7. What is *not* a Fusion memory backend

A memory-shaped symptom in an operator's editor is not automatically Fusion's. Fusion's only wired
memory backend is Stash (§1), and Stash stores **events** (`event_type` / `agent_name` / `session_id`)
against a session — it has no note files, no note bodies, and no save tool an agent can call by name.

Third-party pi extensions can ship their own local memory store alongside Fusion. `weauratech/pi-memctx`
is one: it writes Markdown notes into a local *pack* (`00-system/`, `20-context/`, `40-actions/`,
`50-decisions/`, `60-observations/`, `70-runbooks/`) and exposes a `memctx_save` tool. When triaging a
report about a memory save, identify the writer first — the tool name and the response text decide which
codebase owns the bug:

| observation | owner |
| --- | --- |
| `POST /api/v1/me/sessions/events/batch` payload, `/sessions/<id>` GUI rows, HTTP `422` on a missing `event_type` | Fusion → Stash (this document) |
| a `memctx_save` call, an `Updated existing note: <rel>` response, `## Update (…)` blocks inside a `.md` note | the pi memory plugin, not Fusion and not Stash |

<!-- FNXC:MemoryBackendIntegration 2026-11-15-12:30:
RUFU-461's code review (finding F1) measured that this subsection had substituted the project notes store's cap for
the memory budget that card was about and had generalized that cap to every memory integration no matter which store
it wrote through. Two ceilings must stay named distinctly here. NOTE_CONTENT_MAX_LENGTH (1 MiB = 1,048,576 bytes) is a hard
refusal on writes to the notes table; RUFU-279's MEMORY_LONG_TERM_BYTE_BUDGET (32 KiB = 32,768 bytes) is measured
per long-term MEMORY.md and only reports and schedules consolidation, never refuses (RETIRED by RUFU-965 — see
the block directly below; the report half is still true below the write ceiling, the never-refuses half is not).
They differ by a factor of 32
and in semantics, so no sentence may collapse them into one ceiling on "memory storage": RUFU-461's sibling pack
notes at 1,505,099 / 1,504,574 / 1,501,742 bytes each exceed 1,048,576 and none was ever refused, because a pack
file is not a notes-table row. A report of the shape "a memory save grew one file forever" is checked against the
32 KiB budget first -- RUFU-461's reported file at 444,550 bytes is 13.6x over that budget while sitting under the
notes cap, so the notes cap could not have flagged it. Worked examples cite measured bytes from the card's own
evidence, never a rounded figure with no source. -->

<!-- FNXC:MemoryBackendIntegration 2026-11-23-11:24 (RUFU-965):
The sentence below said long-term memory "is never refused", and RUFU-965 retired that contract: the
append seam now refuses past MEMORY_LONG_TERM_WRITE_CEILING_BYTES. The distinction this subsection exists
to protect is untouched — the two bounds still differ by a factor of 32, belong to two different stores,
and are chosen by which store content goes through. What changed is the memory side's semantics: reporting
alone was not a bound, because a measured refill of +2,302 B/day against a 32 KiB working-set bound crossed
it roughly every 14 days with nobody refusing anything, and the refused-write objection ("you would lose
the lesson") is answered by making the refusal loss-free rather than by keeping the write.
-->

### Two size ceilings, in two stores, with opposite semantics

Fusion holds **two** size bounds, and they differ by a factor of 32 and in what happens when content
crosses them. Which one applies is decided by **which store the content is written through**, never by the
shape of the text being stored — one note-shaped body does not inherit the other store's limit.

**The project notes table refuses at 1 MiB.** `NOTE_CONTENT_MAX_LENGTH = 1024 * 1024` in
`packages/core/src/notes/note-types.ts` is enforced along the whole write path: the store raises
`RangeError("Note content is too large")` (`packages/core/src/async-stores/async-note-store.ts`), the HTTP
API answers `400` with `content must be a string up to 1 MiB`
(`packages/dashboard/src/notes-routes.ts`), and PostgreSQL holds the `CHECK` constraint
`notes_content_length` as `octet_length(content) <= 1048576`. The semantics are a hard refusal — the write
fails and nothing partial lands. This bound belongs to the **notes table**, so an integration meets it only
for content it actually writes through that store or its API.

**Fusion's own long-term memory is measured at 32 KiB, reports there, and refuses past a ceiling.**
`MEMORY_LONG_TERM_BYTE_BUDGET = 32 * 1024` in `packages/engine/src/memory/memory-budget.ts` is RUFU-279's
bound: UTF-8 bytes counted **per long-term memory file** — `.fusion/memory/MEMORY.md` (project scope) and
`.fusion/agent-memory/<agentId>/MEMORY.md` (one per durable agent), exactly the files
`discoverLongTermMemoryTargets` enumerates. It is measured in two places: the `fn_memory_append` write path
and the `reconcile-long-term-memory-budget` maintenance sweep. Crossing **the budget** produces honest
reporting plus scheduled maintenance, not a refusal: a memory tool that declined to record a lesson the
moment its file grew would lose ordinary notes to a bound that is only about context crowding. Crossing the
**write ceiling** (`MEMORY_LONG_TERM_WRITE_CEILING_BYTES`, 48 KiB, RUFU-965) — or writing one section bigger
than the hot target — does refuse, and the refused markdown is kept loss-free in the previous calendar day's
dated daily file of the same scope, so the lesson survives while the working set stops growing. Reporting
and refusing are therefore both true of this one file, at two different numbers.
The breach surfaces as `memory:long-term-over-budget`, `memory:long-term-consolidated`, and
`memory:long-term-consolidation-failed`, documented in
[Long-term memory budget maintenance](./run-audit.md#long-term-memory-budget-maintenance-rufu-279). The
<!-- FNXC:MemoryBudget 2026-12-14-01:29 (RUFU-1163): the ceiling sentence now describes the per-pass work bound, replacing the retired "reported but deliberately left unwritten" claim. -->
budget is a code constant, not a settings knob, and a file above `MEMORY_LONG_TERM_MAINTENANCE_MAX_BYTES`
(8 MiB) switches to the bounded **streamed retirement** path (RUFU-1163): the file is scanned with memory
independent of its size, at most the bound's worth of whole sections is retired per pass into the dated
cold tier, and the continuation runs across passes until the file descends under the bound. The bound is
therefore a cost bound on the *work*, not an eligibility gate — the old "reported but deliberately left
unwritten" shape is what let a pathological file grow forever.

**The snapshot that protects a maintenance rewrite is per file, not per tree (RUFU-1162).** A maintenance
pass is backup-first: before it rewrites a long-term memory file, a snapshot must cover that file - and
coverage is now proven **per file with content identity** (the snapshot holds the exact bytes about to be
overwritten), not by a scope-level claim that a whole-tree copy exists. A pass that rewrites nothing
writes no snapshot at all; a pass whose rewrites are already covered by an existing snapshot takes no
second copy; a pass that genuinely rewrites takes a **targeted** snapshot containing exactly the files it
rewrites. Retention is bound by a copy count AND a byte ceiling (`MEMORY_BACKUP_RETENTION_MAX_BYTES`,
code-owned, no settings knob), and every snapshot is preceded by a free-space preflight
(`MEMORY_BACKUP_MIN_FREE_BYTES`) that refuses by a named stage (`disk-space` in the maintenance stage
vocabulary) and a named refusal token (`memory-backup-refused-disk-space`) before any bytes are written;
an unmeasurable `statfs` refuses rather than passing. Memory copies the retention system does not manage -
staging debris outside the declared scan roots, or non-snapshot files inside the managed backup root - are
reported by path as named findings and are **never deleted** by the census.

**Check the 32 KiB budget first for a growth report.** A report of the shape "a memory save grew one file
forever" is a growth question, and growth is what the memory budget measures; the 1 MiB cap guards a
different store and is relevant only when the content goes through the notes table. The arithmetic is the
proof: the file RUFU-461 reported, 444,550 bytes, is roughly 13.6× over the 32,768-byte budget while
remaining **under** the 1,048,576-byte notes cap — so the notes cap could not have flagged that file and
never did.

Both bounds share one consequence when a save path ignores them. A save path that rewrites an existing note
on every similar save grows one file without bound, and the memory system then fails **on the memory it is
supposed to protect** — a repeatedly-saved topic becomes the one thing that can no longer be saved, and
truncating the oversized body in response destroys the history it is storing. That is why a memory plugin
must be note-granular rather than append-oriented. The contract that keeps a pack healthy is enforced by the
**plugin's own save path**, not by either Fusion bound:

- **one memory is one new note** — a colliding filename gets a `-2`/`-3` name, never a merge;
- **similarity is reported, not merged** — the response names the closest existing note so linking stays
  deliberate;
- **an oversized new note is refused by the plugin**, with its byte size, and nothing partial is written —
  this is `memctx_save` declining its own write, not Fusion's notes store refusing;
- **an oversized note already on disk is an operator repair** — the plugin reports it and leaves the file
  byte-identical rather than hand-splitting, trimming, or growing it.

### RUFU-461 (worked example)

The reported symptom — `memctx_save` responding `Updated existing note:
60-observations/operator-waiver-validity-rules.md` while rewriting that one file, measured on 2026-10-01 at
**444,550 bytes over 5,486 lines** with 755 `## ` headings — was traced to `weauratech/pi-memctx@main`,
where save-target selection was a fuzzy term-overlap match (`findSimilarNote`) whose result was appended to
under `## Update (<timestamp>)`, and where every turn with several saves appended a further `## Related
learned memories` section to each note. Two unbounded writers, one file, one refusal.

Nothing on the Fusion or Stash side needed changing: the fix belongs to the upstream plugin, and it shipped
as a `git format-patch` artifact on card RUFU-461 (`git am` applies it; no push, fork, or PR was performed
from a Fusion task session). Fusion's own note store keeps its 1 MiB cap and its refusal semantics
unchanged, and they reach notes-table rows only. **Neither Fusion size bound governs the pack files on
disk**, and that card's own evidence proves it: the sibling notes in the same directory measured 1,505,099 /
1,504,574 / 1,501,742 bytes — each above the 1,048,576-byte notes cap, and none of them was ever refused,
because a pack file is not a notes-table row. The 32 KiB budget does not measure them either, since it is
defined per `.fusion/memory/MEMORY.md` and per `.fusion/agent-memory/<agentId>/MEMORY.md`. The budget is
still the bound that describes this failure *shape* — one memory file grown without bound by repeated saves
— so it is the first thing to check whenever the file in question is Fusion's own long-term memory, which is
where the same shape arrives as `memory:long-term-over-budget` instead of a silent success message. If an
integration needs to *split* content, splitting stays a deliberate, human-visible act on the pack — not
something the save path does silently to make a write fit.
## 8. The qmd-to-Stash cutover contract (operator requirement 2026-12-05)

The requirement in the operator's words: memory must be **stored at a location inside the directory that
search reads**, and the store must **not collide with the curator**. That sentence is a design constraint,
not a preference, and the measurement below is why it is needed: as wired today, the setting does the
opposite of it.

### 8.1 What `memoryBackendType = "stash"` actually swaps (verified in this checkout)

| | `qmd` (current default) | `stash` |
|---|---|---|
| write | `QmdMemoryBackend.write` delegates to `FileMemoryBackend.write` and only then calls `scheduleQmdProjectMemoryRefresh` (`memory-backend.ts:554, 570-584`) | `StashMemoryBackend.write` POSTs one `memory` event and **never touches the filesystem** (`memory-backend-stash.ts:1610-1646`) |
| what the index covers | `<rootDir>/.fusion/memory`, mask `**/*.md` (`memoryWorkspacePath`, `buildQmdCollectionAddArgs`) | events under one session per project root (`stashSessionIdFor`) |
| read | the file, then the index, then the deterministic file scorer as the fallback lane | `read()` renders the last 10 recalled rows as pseudo-markdown (`memory-backend-stash.ts:1571-1597`) |
| who writes the durable files | `FileMemoryBackend` and every direct writer | the SAME writers: `fn_memory_append` calls `appendFile` unconditionally (`agent-tools.ts:7400, 7443`) |
| what keeps the index current | every write path refreshes, behind `resolveMemoryBackend(settings).type === "qmd"` (`agent-tools.ts:7444-7446`) | nothing refreshes anything: the guard reads false and Stash indexes captures, not files |
| `get(path)` | `getMemoryFile(...)` — real path, real lines | returns `content: ""`, `totalLines: 0`: *"Not file-path oriented — fails closed"* (`memory-backend-stash.ts:1647-1657`) |

**This section's first draft was wrong, and the correction is the finding.** It claimed nothing writes
`.fusion/memory/**` under `stash`. Files keep being written: `fn_memory_append` appends with `appendFile`
(`agent-tools.ts:7400, 7443`), `memory-dreams.ts` writes its stub with `writeFile` (`memory-dreams.ts:158,
221`), the budget maintenance and memory backup write paths, the Memory view's file API
(`writeProjectMemoryFile`). The claim was checked against the backend interface instead of against the
callers, which is how a wrong sentence gets into a document that exists to be trusted. What `stash` removes
is narrower and harder to notice:

1. **The index is abandoned, not the file.** Both qmd refresh calls in the append tool sit behind
   `if (resolveMemoryBackend(settings).type === "qmd")`, so on a `stash` project nothing refreshes any index
   over `.fusion/memory/**`, while Stash indexes chat/task *captures* instead of the durable corpus. Recall
   then answers from the deterministic term scorer over raw files (`searchMemoryFiles`) plus Stash rows —
   `searchesDurableMemoryFileLayer()` returns true for exactly this backend (`project-memory.ts:388-390`),
   and the reserved-slot merge of RUFU-1337 exists because those two lanes do not share a score scale.
2. **A save through the UI loses content.** `PUT /api/memory` is backend-aware
   (`register-settings-memory-routes.ts:1425`), so under `stash` it becomes a single event whose body is cut
   by `content.substring(0, 4000)` (`memory-backend-stash.ts:1620`) while the 36 KiB `MEMORY.md` on disk keeps
   its previous bytes. The route answers success for content that landed nowhere readable.
3. **Nothing connects a recalled row to a place.** Stash rows carry no `source_path`, so `get()` fails closed
   and `fn_memory_get` cannot resolve them (the RUFU-1135 class).

So the setting is not a search upgrade; it is a **store split**: the durable corpus stays in files that stop
being indexed, the captures live in Stash without a path, and the two share no identity. A cutover that
skips §8.2 does not fix that by picking a winner — it needs the identity in §8.3 either way.

### 8.2 The invariant this contract asks to be approved

**Files under `.fusion/memory/` stay the only writable store. Stash becomes a derived, disposable index
over exactly the directory `qmd` indexes today.** Three testable edges, none of them prose:

1. No memory write path may write to Stash without the file write having succeeded first. (The reverse —
   Stash-first, file as projection — is what collides with the curator: a section collapse would have to be
   applied twice, once by the curator and once by whoever replays events.)
2. Nothing may read Stash in order to decide what to write to disk. The curator is a **file-only**
   consumer and producer; if it reads the index, a collapse and a re-post double-apply and the corpus
   silently halves.
3. The index must survive deletion: drop every row, rebuild from the files alone, and reach the same row
   count per file. An index that cannot be thrown away is a second source of truth wearing a different
   name.

**Decision recorded 2026-12-06: approved in this shape.** The operator reached the same conclusion from the
plugin reading and stated it as: "stash vobec nezasahuje do pamate agenta ale je len jeho search memory"
(Stash does not touch the agent's memory at all; it is only its search). The sentence names exactly the
edges above, and one clarification belongs beside it: it describes the **target**, not today. Today the
`memoryBackendType` switch *does* intervene in memory — it moves writes off the filesystem, stops the qmd
refresh, and truncates a UI save to 4000 characters (§8.1). Removing that intervention is the work.

### 8.3 The identity that makes the curator non-colliding

Today every memory event of a project lands in **one** session (`session_id` derived from the root), and
the delete lever this file documents is a session-row delete (`DELETE /api/v1/me/sessions/<row-uuid>` →
204); `POST /api/v1/me/batch/delete` was verified page/file-only against Stash `origin/main` tip
`c56f81c9` (§RUFU-131 note in `memory-backend-stash.ts:2563`). Consequence: a rewritten file cannot be
re-indexed incrementally, so the curator's collapse/roll-up leaves stale rows that nothing can remove short
of destroying the project's whole memory session.

The cutover therefore changes the unit of identity:

- **one Stash session per (project root, memory file)** — e.g. `fusion-mem:<rootHash>:<file-slug>` — so a
  rewrite rebuilds *that file*: delete one session, re-POST its sections in
  `STASH_EVENT_BATCH_CHUNK_SIZE` (100) chunks.
- every event carries `metadata.source_path`, `metadata.heading`, `metadata.line_start` / `line_end`,
  `metadata.content_sha256`, `metadata.tier` (`hot` | `cold`), `indexed_at`, and keeps the existing
  `metadata.discriminator` so `scopeItemsToProject()` (§4) attributes rows unchanged.
- `tier: cold` marks rows derived from `ARCHIVE-*.md`. Cold rows stay searchable through
  `fn_memory_search`/`fn_memory_get` and are **never** prompt-injected — the same contract the cold file
  already has on disk, now honoured by the index too.
- re-posting an unchanged file is a **no-op**, decided by `content_sha256` in a local index manifest, so a
  curator rewrite cannot multiply rows and a daemon restart cannot re-push the corpus.

Path-and-line metadata is not decoration: it is what makes `get()` answerable again (8.1) and what makes a
"the register only, bodies elsewhere" contract (RUFU-1347) checkable, because a row that names `path` and
a line window can be verified against disk.

### 8.4 Every writer owes a rebuild of its own file

`memory-dreams.ts:158, 221` (daily file replaced by a stub), the long-term budget maintenance (collapse
+ roll-up into `ARCHIVE-YYYY-MM-DD.md`), and `fn_memory_append` including its ceiling refusal, which writes
the caller's markdown into the dated daily layer instead of the budgeted file
(`packages/engine/src/memory/memory-budget.ts:116-118`). The rebuild
triggers **after an accepted write to that file**, never on a timer alone — a refresh that only some write
paths perform is exactly how RUFU-1010 measured that "the Stash index never received the durable layered
memory corpus (write paths refresh only qmd)" (`memory-backend.ts:1195-1200`).

### 8.5 The order that flips the switch, and what gates each step

1. Index, per-file session identity, manifest, `tier` (this section).
2. **Parity by count per file**, sections on disk vs. rows returned, reported as a measurement — and a file
   whose rows are missing is red, never an empty answer (RUFU-994: a refused read is not an empty memory).
3. The A/B that decides the switch (RUFU-996) runs on that corpus. It has never run, so until step 2 lands
   there is no measurement to argue with, only preference.
4. Only then `memoryBackendType`, and only then `stashLegacyPersonalReadLane = false`: that lane exists to
   cover a corpus that predates the scope (§4); an index that covers the corpus removes its reason.
5. `qmd` stays wired as the file-index fallback until the A/B says otherwise. One knob, `memoryBackendType`,
   and `resolveMemoryBackend` stays the only resolver.

### 8.6 What the Stash Claude plugin actually does with memory (read at the source, 2026-12-05)

Read in the Stash checkout at `plugins/claude-plugin/` and `stashai/plugin/` (tip `48f177971`), because
"how does Stash do memory" is the question that decides §8.2, and the answer is not what the naming suggests.

**Write path: five hooks, four event types, no distillation.** The plugin is five thin Claude hook scripts
(`on_session_start.py`, `on_prompt.py` on UserPromptSubmit, `on_tool_use.py` on PostToolUse, `on_stop.py`
per turn, `on_session_end.py`) over one shared library. That library pushes exactly four event types —
`user_message`, `tool_use`, `assistant_message`, `session_end` (`stashai/plugin/hooks.py:331, 373, 406,
537`) — through one call, `client.push_event(agent_name, event_type, content, session_id, metadata,
client)`. The whole plugin library touches six endpoints: `/api/v1/users/me`, `/me/sessions`,
`/me/sessions/events`, `/me/history-events`, `/me/transcripts`, `/me/sessions/{id}/artifacts`. Every stream
function ends in `except Exception: pass`, so capture can never break the session it records. SessionStart
additionally spawns a transcript watcher (client-side gzip, then `POST /me/transcripts`) and a skills sync.

**Read path: there is no recall hook.** Grepping `recall`, `capture` and `memory` across `stashai/plugin/*.py`
returns nothing, and neither `/api/v1/recall` nor `/api/v1/extraction` is called by any plugin. What
SessionStart injects is not recalled content but a briefing that memory is a *filesystem the agent queries*:
the `CONTEXT` block in `plugins/claude-plugin/scripts/on_session_start.py:29-49` tells the agent to run
`stash ls`, `stash search "<query>"`, `stash vfs ls /me`, `stash vfs "rg \"query\" /me"`, and to read
`/me/sessions/_index.jsonl`. Retrieval is therefore **pull, agent-driven, federated**:
`/api/v1/me/sources/search` (with `--source files|sessions|gmail|jira|…`), `/api/v1/me/vfs/searches`,
`/api/v1/me/vfs/wiki-search`, and event search under `/me/sessions/events/search`.

**Distillation is server-side and is a second curator.** Stash runs its own curators that need a model key:
"the workspace curator, which reads this workspace's own memory, and the shared-wiki curator, which reads
material mixed from every end user" (`stash/docs/running-stash.md:103-108`), with a wiki-writing phase that
advances in daily passes (`:197`).

**What this decides, and what it does not.** Two things are worth copying verbatim: append-only ingest with
a small closed event-type vocabulary, and a capture path that cannot break the session. One thing must not be
copied: pull-only recall over a CLI. Fusion's lanes receive recall cues injected per turn
(`buildProactiveMemoryCueBlock`, `buildPerTurnMemoryRecallCue`) and RUFU-122 measured what a broken injected
page costs, so a Stash-backed Fusion memory must keep the injected page even if Stash itself never injects
anything. And the §8.2 collision now has a name on both sides: if Fusion pushed memory into Stash,
Fusion's curator (files, tiers, backup, `fn_memory_get`) and Stash's workspace/wiki curator would distill the
same corpus twice.

A third shape surfaced while reading and is **not** verified for this repo: Stash presents `/me` as a virtual
filesystem, so "the directory search reads" could be Stash's own VFS (`/me/files`, `/api/v1/me/vfs/searches`)
rather than a local path. Untested here: whether a workspace can write `.md` there, and what the auth and
latency look like from the daemon's loop. It is listed so it is not mistaken for a recommendation.

### 8.7 The seams the change touches (every anchor verified in this checkout)

The invariant of §8.2 is implemented at six places, and nothing else may move:

| seam | file:symbol | what changes |
|---|---|---|
| write stays file-first | `packages/engine/src/agent-tools.ts:7400, 7443` (`appendFile`) | unchanged; it is already the only durable write |
| refresh gate | `agent-tools.ts:7444` (`if (resolveMemoryBackend(settings).type === "qmd")`) | the guard must stop meaning "only qmd projects index"; a per-file Stash rebuild runs on the same accepted-write edge |
| refresh entry point to mirror | `packages/core/src/memory/memory-backend.ts:1849` `scheduleQmdProjectMemoryRefresh` | gets a Stash sibling with the same fire-and-forget contract |
| index identity | `packages/core/src/memory/memory-backend-stash.ts:1105` `stashSessionIdFor(rootDir)` | from one session per root to one session per file (§8.3) |
| index row shape | `memory-backend-stash.ts:1694` `search`, `:1571` `read`, `:1648` `get` | carry `source_path`/`heading`/`line_start`/`line_end`/`content_sha256`/`tier`, which is what makes `get(path)` answer instead of failing closed |
| dual-lane read | `packages/core/src/memory/project-memory.ts:388` `searchesDurableMemoryFileLayer` | becomes the migration scaffold: on while parity is unproven, retired after the A/B |

`capture` (`memory-backend-stash.ts:2286`) is deliberately absent from this table. It is the Stash-plugin
shape — activity events — and it stays exactly as it is: it is a second, independent body of material, not
the durable memory corpus, and conflating them is how a transcript would become a project decision.


## 8.8 Measured baseline of the file index (2026-12-06)

The pure layer is landed in `packages/engine/src/memory/stash-file-index.ts` (rows, per-file session labels,
manifest currency, parity verdict), and its unit tests need no server. These are the numbers the splitter
produces on this project's real corpus, counted with the same section rule `parseMemoryFile` uses:

| measure | value |
|---|---|
| files in index scope | 147 |
| rows (one `## ` section each) | 1269 |
| cold rows, from 12 `ARCHIVE-*` files | 310 |
| hot rows | 959 |
| rows past the 4000-character event cap | 70, in 23 files |
| `MEMORY.md` rows | 29 |

**A correction that must be written down, because the claim was made on this board.** Earlier today I
reported "the index reports 146, the disk holds 151, and nobody reports the gap". The numbers were compared
across two different predicates: `find` counted hidden `.md` files, `ls | wc -l` counted every visible
directory entry, and neither is what qmd counts. Re-measured with one predicate: qmd indexes **147** files and
the directory holds **147** visible `.md` files plus **5** hidden `.bak-MEMORY-*.md` backups it does not index.
There was no staleness gap. The real finding underneath it is different and it is now encoded as
`isMemoryFileIndexScope()`: hidden backup copies are out of the indexed corpus, and one of them carries 569
superseded `MEMORY.md` sections — if such copies were indexed, a stale copy would outrank the live file, which
is the exact failure the index exists to remove. The parity gate requires this predicate spelled out, or it
reports permanent drift over files nothing will ever index.

Two consequences for the next slice, both forced by the measurements above:

1. **The 4000-character cap needs a real policy, not a substring.** 70 in-scope rows exceed it. `write()`
   today answers `content.substring(0, 4000)` and that is §8.1's finding 2; the builder therefore carries
   `exceedsContentCap` and uploads nothing silently. The upload side must split the section on its own line
   boundaries or skip-and-report, and the choice has to be visible in the parity count.
2. **Parity counts rows, not files.** §8.5's step-2 gate is per-file row count (`countMemoryIndexRowsByPath`
   against `evaluateStashIndexParity`), and this table is the disk side of that comparison the first time it
   runs against a real Stash index.

## 8.9 The publish transport, and the four server facts that shaped it (2026-12-06)

`StashMemoryBackend.indexMemoryFileSections()` (`packages/core/src/memory/memory-backend-stash.ts`) is the
transport half of the approved invariant. It takes rows the caller already cut and split, and it never reads,
rewrites, or decides anything about the memory files. Section cutting stays in engine because the curator's
parser lives there and core may not import engine — the same circularity `setCreateFnAgent` exists for.

Four facts read off the Stash server source (`/home/schindler/git/stash/backend`, tip `48f177971`) each kill a
plausible alternative design:

1. **No delete lever exists for these rows.** `push_events_batch` inserts into `history_events` only
   (`services/memory_service.py:344`) and creates no `sessions` row, while every session delete route takes a
   UUID row id (`routers/sessions.py:457`, `session_row_id: UUID`, soft delete; `/purge` requires the trash
   state). A `fusion-mem:…` label is unaddressable by any delete route. So publication is append-only and
   currency is enforced at read time — a design fact, not a shortcut.
2. **`memory_index` had to sit outside `_TITLE_EVENT_TYPES`.** That set is `{user_message, user_prompt,
   prompt, assistant_message, session_end}` (`routers/memory.py:25`), and any such event carrying a
   `session_id` enqueues `generate_session_title` plus a `first_day_curator_tick` **per distinct session**
   (`routers/memory.py:74-81`). Publishing 147 per-file sessions under one of those types would enqueue 147
   title jobs and wake Stash's own curator over Fusion's memory corpus — the second-curator collision §8.2
   forbids, arriving as a side effect of an event-type choice.
3. **The search route filters on nothing but `q` and `limit` ≤ 200** (`routers/memory.py:147-152`). The reader
   cannot ask the server for "this file" or "index rows only", so superseded generations stay inside the
   ranking window and compete with live rows on near-identical text. Two consequences: the reader must
   over-fetch and drop what the manifest does not name live, and publication must send only section hashes
   never sent before — which is why the manifest carries two sets instead of one file hash.
4. **A batch asserting two different users for one session is refused whole**
   (`services/memory_service.py:386` `reject_cross_user_sessions`). This transport sends no `user_id`, so a
   file's events assert one identity consistently; it must stay that way because the refusal costs the whole
   batch, which would silently drop a file's entire index.

The manifest entry is therefore `{ fileSha256, indexedAt, live, sent }` (`packages/engine/src/memory/stash-file-index.ts`):
`live` is the section set the current parse produces (liveness plus coordinates, because a curator rewrite
moves a section's lines while its text and hash survive), and `sent` is what Stash confirmed. Publishing plans
`live − sent`, so a daemon restart costs zero requests for an unchanged file and an append costs exactly one
event. Superseded rows accumulate server-side and are filtered out at read time; that accumulation is bounded
by edits, the strongest statement available without a delete route.

The publish result is a closed union and only `indexed` entitles the caller to move hashes into `sent`. A
caller that caught a thrown error and marked rows sent anyway would make a memory file permanently
unsearchable with no error anywhere — which is why the method answers `{status:"rejected", failureCode}` (and
`scope-unusable` with zero requests) instead of throwing, on the same contract `write()` already keeps.

## 8.10 Search starts in the wiki the curators write, not in the events Fusion publishes (2026-12-06)

Operator direction: *"začni vyhľadávať vo wiki, ktorú tvoria stash kuratori, nie v surových dátach, ktoré
stash ukladá."* Read at the Stash source (`/home/schindler/git/stash`, tip `48f177971`; note the checkout also
holds `.worktrees/` copies of older revisions, so every path below was measured in `backend/` itself), this is
a different corpus, a different door, and a different kind of answer.

**The wiki is `pages`, and the curators are what write it.** `services/scoped_curation_service.py:660` and
`services/files_tree_service.py:713` INSERT into `pages`; the curator's feed is a query over `history_events`
(`services/curation_service.py:2217`). So the two layers are one chain, not two stores: events in, distilled
pages out, searchable separately.

**Fusion's published rows are feed-eligible for the owner's own wiki, and structurally invisible to a
folder-scoped curator.** `_feed_conditions` (`services/curation_service.py:1775-1809`) adds only owner scope,
the curator-run exclusion (`_CURATOR_FEED_ELIGIBILITY`, :1674) and the sharing scope; for the owner's internal
wiki `_wiki_event_scope` (:1744) returns an empty clause. There is **no event-type allowlist**, which is why
`memory_index` rows are curable at all. But `_folder_event_scope` (:1757) is an `EXISTS` over `sessions` by
`session_id`, and `push_events_batch` creates no `sessions` row — so a folder-scoped pass can never read a
Fusion event. Naming this now matters: if Fusion's memory ever has to reach a *folder*-scoped or *external*
wiki, Fusion must create session rows (`write()` already resolves a `session_folder_id`, RUFU-121) and opt
that folder into wiki sharing. Reaching the owner's own wiki needs nothing more.

**The door is `/me/pages/search`, not `/me/vfs/wiki-search`.** The VFS route needs a developer workspace and
an end-user identity (`routers/vfs.py:103-116`, 400 "Indexed wiki search requires a developer workspace") and
gates shared pages on a `shared_wiki_reviews` row matching the page's exact name and body under the current
policy version. `/api/v1/me/pages/search` (`routers/files_tree.py:965-975`) searches the owner's own pages
under the same `X-Stash-Scope` header Fusion already sends, and a vector sibling exists at
`/me/pages/semantic-search` (:940, 503 when embeddings are unconfigured).

**The answer is a candidate, and the server says so itself.** The VFS sibling ships its own caveats in the
body: `coverage`: "Ranked wiki candidates only; files, transcripts and connected sources are not searched."
and a `guidance` sentence ending "an empty candidate list does not prove absence". Fusion must carry that
honesty into whatever consumes the lane: a wiki hit is distilled by a model from events, so it can be stale,
merged, or wrong, and §8.2 keeps the authority where it is — the file. A wiki hit may point a lane at a
memory; it may not be quoted as the memory.

**Two shape rules landed with the transport** (`StashMemoryBackend.searchWikiPages`, plus
`STASH_WIKI_PAGE_CHAR_CAP` / `_DEFAULT_LIMIT` / `_MAX_LIMIT` exported):

1. A wiki hit is its own type, never a `MemorySearchResult`. Pages carry no path and no line numbers, and the
   file layer's path/line contract is exactly what a pathless row breaks (RUFU-996). Merging wiki hits into the
   injected recall page is a separate decision with that constraint in front of it.
2. A page body is never truncated silently. The route returns whole `content_markdown`
   (`services/files_tree_service.py:1735`), so the lane applies a ceiling and returns `truncated: true`
   beside it — the silent 4000-character substring of §8.1 finding 2 is not repeated here.

`matched` / `no-match` / `rejected` / `unavailable` are four states, and this lane keeps them apart for the
same reason the memory reads do: an empty wiki and a wiki nobody could ask are different facts. The refusal
vocabulary is deliberately this lane's own for now; folding it into the RUFU-1152 read-outcome registry would
make "the wiki was unreachable" pollute the counts that answer "is durable memory missing?".

## 8.11 What "search only this project" still needs (2026-12-06)

Operator question: what is missing before search really returns only what THIS project solved, via
`folder_id`. The short answer: `folder_id` can narrow a query inside one owner, it cannot isolate projects, and
two more links in the chain are unproven. Measured at `stash/backend` tip `48f177971`.

**Where `folder_id` actually bites.** `push_events_batch` upserts a `sessions` row per distinct `session_id` and
reads `session_folder_id` off the event (`services/memory_service.py:373`, `_upsert_sessions_for_events` body
:455-500, `upsert_session(session_folder_id=…)` :497). That is what `_folder_event_scope`
(`services/curation_service.py:1757`) matches, so folder placement decides **which curator passes may read a
row** — and it costs one field on the publish call. This corrects §8.10's first draft, which claimed the batch
path creates no sessions row: that was read off the `INSERT INTO history_events` at :344 alone, one function
short of the upsert the same function calls. `indexMemoryFileSections` now stamps the folder exactly as
`write()` has since RUFU-121 (:1712), same fail-open contract — an unresolved folder publishes folder-less,
it never refuses an index.

**Where `folder_id` cannot bite: every search door.** `/me/events/search` declares only `q` and `limit`;
`/me/sources/search` declares `q`, `source`, `include_sources`, `exclude_sources`, `limit`, and a time window
— no folder (`routers/sources.py:185-195`); `/me/pages/search` declares `q` and `limit`
(`routers/files_tree.py:965`). And a folder param on a Stash search route is not merely absent but inert:
measured 2026-11-19 that `session_folder_id` and a garbage param both returned a byte-identical id list
(§8 in this file, recorded at `memory-backend-stash.ts:1159-1165`). The only door that can carry the folder is
therefore the **answer**: `search_pages_fts` selects `folder_id` (`services/files_tree_service.py:1735`), so
Fusion filters client-side, over-fetching first (`limit × 4`, capped at the server's own 100) and reporting
`filteredOutCount`, because "this folder has nothing", "the wiki has nothing" and "other folders crowded out
the window" are three different facts.

**What a page's folder is NOT.** The curator writes `INSERT INTO pages (owner_user_id, folder_id, …)` bound to
`self.destination` (`services/scoped_curation_service.py:660-670`), and destinations are shaped as
`workspaces.external_wiki_folder_id` and `end_users.wiki_folder_id` (:304, :455-472, :744-778) — workspace and
end-user units, not Fusion projects. The isolation dimension in Stash is `owner_user_id` under
`X-Stash-Scope`; `folder_id` is a tag inside one owner. Two consequences: a folder-scoped answer is only as
good as where the curator filed the page, and **real cross-tenant isolation would mean one scope user (or one
workspace) per project**, which is the provisioning decision that is currently blocked — not a code gap.

**The link that breaks attribution, found while answering this question.** The curator's feed projects
`he.session_id, he.agent_name, he.event_type, he.content, he.created_at`
(`services/curation_service.py:2209-2211`) — **no `metadata`**. Everything Fusion stamps for identity
(`discriminator`, `project`, `source_path`, the line coordinates) lives in `metadata` and therefore never
reaches a curator's eyes. A wiki page distilled from a Fusion row can only carry what is inside `content`. So a
wiki hit cannot currently be traced back to a project or to the file it came from, and no client-side filter
can invent that link after the fact.

**The checklist, in dependency order.**

| # | What is missing | Who can do it |
|---|---|---|
| 1 | A caller: `searchWikiPages` has no consumer yet, and the publish is not called from the write path | Fusion code (the step-3 wiring this card already planned) |
| 2 | The folder id must be knowable on the READ side. `resolveProjectFolderId` is private, write-time, and cached per `baseUrl::projectId`; no read entry holds it (:1188-1190) | Fusion code: persist the resolved folder id per project (settings row, like `stashScopeUserId`) or expose a resolver |
| 3 | Project identity **inside `content`** of an index row, so a distilled page can be attributed | Fusion code, with a stated cost: content hashes change, so the 1269 published rows get one re-publish (append-only, nothing is deleted) |
| 4 | Proof that a folder-scoped curator pass files pages into the Fusion project folder | Measurement on the live server after the first publish — `_folder_event_scope` implies such passes exist; that they file into that folder is NOT proven |
| 5 | A folder filter on a search route, or `folder_id`/`session_folder_id` on items | Upstream Stash ask; client-side narrowing stands until then |
| 6 | Parity gate (147 files / 1269 sections) then the `memoryBackendType` flip | Fusion, in that order |

Items 1-3 are the honest gap; item 4 is a measurement this card owes before promising folder-scoped wiki
answers; item 5 belongs upstream; item 6 was already the gate.

## 8.12 The folder IS the project key, and that is what makes a scoped search possible (2026-12-06)

Operator correction: *"folder_id je nase `fusion-proj_xxxxx` a na zaklade toho sa musi dat hladat"* — the
folder is not some curator-chosen location, it is the one Fusion created under
`external_key = fusion-<projectId>` (RUFU-121), so it must be the basis of the search. It is, and the door is
three requests, all server-side:

1. **Folder by machine key.** `GET /api/v1/me/session-folders` is unpaginated and its projection carries
   `external_key` (`stash/backend/routers/session_folders.py:123-137`,
   `services/session_folder_service.py:26`). Resolution is read-only on purpose — a read path must not create
   the folder as a side effect, so this does NOT use the get-or-create call `write()` uses.
2. **Sessions of that folder, in SQL.** `GET /api/v1/me/sessions?folder_id=&limit=&offset=` filters in the
   database (`routers/sessions.py:152`, `le=200` at :155) and answers `{sessions, has_more}` (:269). This is
   the only route in the whole backend that accepts a folder filter — one `folder_id` Query parameter across
   every router.
3. **Intersect.** The search route still takes only `q` and `limit` (:1159-1165), so the folder narrows the
   *answer*: keep items whose `session_id` is one of the folder's sessions.

`StashMemoryBackend.searchWithinProjectFolder(rootDir, { query, projectId, projectName?, limit? })` implements
exactly that and returns `matched | no-match | refused | unavailable`, with `folderId`, `sessionCount`,
`sessionsTruncated` and — in `no-match` — `searched`. The last field is the whole point of the shape: a folder
holding **no sessions** means this project's rows were never *filed*, which is a different fact from "nothing
matches", and reporting the two alike would tell an operator their memory is empty when their publish simply
predates the folder stamp. A row carrying no `session_id` is dropped, not trusted.

Three refusals are terminal and send no search request: whitespace query, unsendable scope, and
`folder-unresolved`. The third is the fail-closed half of the operator's requirement: an unresolved folder does
**not** degrade to the unscoped lane, because the caller asked for a scope and silently widening it is the
defect this whole seam is about.

**What this door costs, stated before it is discovered.** Rows published before the folder stamp landed
(commit `227693d495`) sit in no folder, so this door will not find them; their own session labels are
untouched and the ordinary scoped `search()` still returns them. A folder re-stamp means a re-publish, and the
manifest is keyed on content identity — an unchanged file plans zero events. So the migration is a forced
re-publish, priced as one append of the corpus (§8.8 baseline: 147 files / 1269 sections), not as a metadata
update. And the structured `queryStashEvents` lane is **not** folder-gated yet; the gate lives in the recall
lane (`singleLaneSearch`), which is where `searchWithOutcome` and therefore this method run.

## 8.13 Step 3: the append tool now indexes into Stash, and the index cannot lie about what was sent (2026-12-06)

Steps 1–2 landed a builder (`stash-file-index.ts`) and a transport (`indexMemoryFileSections`) that **nothing
called**. This is the wiring: `packages/engine/src/memory/stash-file-index-refresh.ts`, scheduled from both
project-lane sites in `fn_memory_append` (`agent-tools.ts`, the accepted append and the ceiling-refused note
that lands in the previous day's file — a rescued note is memory too).

The contract, in one sentence: **an append Stash could not index is still an accepted append.** Fire-and-forget
like `scheduleQmdProjectMemoryRefresh`, every failure ends in a returned outcome plus a warn line, never in a
thrown error, and the tool's confirmation text is untouched.

What the layer owns, and what its tests assert:

- **The manifest is installed only after the server accepted.** `planStashFileIndexPublish` returns the entry
  that becomes true *if* the publish lands. Installing it first records sections as `sent` that were never
  stored — and because publication plans `live − sent`, an unstored section would never be re-sent: the file
  goes permanently unsearchable with no error anywhere. The refused-publish case asserts both halves: no
  manifest write, and the same sections publishable on the next pass.
- **`live − sent` is the whole cost model.** An unchanged file costs zero requests (a daemon restart asks
  nothing), an appended section costs one — with the measured wrinkle pinned: an append that starts with a
  **blank line** also changes the preceding section's body, so that append legitimately costs two events. The
  bounded-growth claim is about edits, and this is what an edit is.
- **The 4000-character decision (70 rows on this corpus) is skip-and-count, not split.** A split row's content
  is not any live section's content, so its hash would sit in no `live` set and `isMemoryIndexRowCurrent`
  would read it stale forever. Over-cap rows stay in `live` (they are on disk) and are stripped back out of
  `sent`, because recording an unaccepted section as sent is how a permanent hole gets made to look published.
- **One refresh per file in process.** Two appends to the same daily file would otherwise share one
  pre-append manifest and publish the same section twice.
- **The manifest lives at `.fusion/memory-index/manifest.json`, not in the corpus.** The corpus count (147,
  §8.8) is a baseline that any new resident of `.fusion/memory/` would silently change, and that directory is
  what the curator rewrites and the budget sweep measures.
- **Unreadable manifest bytes answer empty, never a throw** — priced honestly: an empty manifest plans
  `live − {}`, i.e. one full re-append of that file into an append-only store. Duplicates of identical hashes
  are what read-time currency already tolerates; refusing would lose the file's index instead.
- **Project identity is read from the checkout.** `resolveProjectFolderId` has needed `projectId` since
  RUFU-121, and a grep of every `backend.write` call site in both packages found **no caller that ever passed
  `meta`** — the identity was threaded through core and supplied by nobody, so every published row landed in
  the Default folder and the folder-scoped door of §8.12 could not see it. The refresh lane now resolves
  `.fusion/project.json` itself. Absence still publishes folder-less (core's fail-open), but the absence is a
  looked-up fact rather than an unnoticed default.

**Scope of this slice, stated:** the two **project** sites are wired; the agent-scope sites are not. The index
layer's `sourcePath` is relative to `.fusion/memory/`, so an agent file resolves to `../agent-memory/<id>/…`
and a row carrying that path would be resolved by the read lane against a corpus the curator does not own. The
refresh layer therefore refuses any path that escapes the memory directory — and the agent lane keeps its own
qmd collection until a separate decision gives it a path vocabulary of its own.

**Also not in this slice:** the curator/consolidation rewrite path does not refresh the index. After a
whole-file curation the manifest's `fileSha256` names the pre-curation generation and the sections whose text
changed will be re-published on the next append to that file, not on the curation itself — which is correct-by-
staleness (read-time currency drops the superseded rows) but leaves a window in which a curated file's newest
rows are not in the index until something else touches the file.

## 8.14 The flip happened before this document said it could (measured 2026-12-06)

§8.5 and the §8.11 table both describe `memoryBackendType` as the LAST lever, pulled only after step 3
shipped and after a parity gate. That order is what this document claimed; it is not what the board did.

Measured at 2026-12-06T09:28Z over `project.config.settings` (recipe: `docker exec fusion_pg psql -U
postgres -d fusion`, table `project.config`, column `settings` jsonb, one row per `project_id` —
`central.projects.settings` holds none of these keys and reading it answers "unset" for every project,
which is how a prior claim in this section went wrong):

- 11 of 17 projects carry `memoryBackendType = "stash"`, 5 carry `"qmd"`, the rest have the key absent.
- `proj_9326d74a133b421a` (RunFusion): `stash`, `stashUrl = http://localhost:3456`,
  `stashScopeUserId = bd1f4b68-9661-4f58-ab9c-051bc9633cbe`, `updated_at 2026-12-06T09:26:00.755Z`.
- Port 3456 answers: an unauthenticated `GET /api/v1/me/sessions` returns 401, so a server is there;
  this is a different port than the `127.0.0.1:3457` instance measured in §8.6.

**What the early flip actually cost, and what it did not.** The deployed artifact is older than the index
writer (`packages/cli/dist/bin.js` mtime 2026-12-04 22:17 +0100, board process started 00:50:52 +0100), so
on these projects an append writes the file (`agent-tools.ts:7401`, `:7450`), the qmd refresh is skipped
(gated `=== "qmd"`), and no Stash publish exists yet. Proof the writer is not live: `.fusion/memory-index/`
is absent from disk. What did NOT happen is recall going blind: `searchDurableMemoryFileLayer`
(`packages/core/src/memory/project-memory.ts:511`) is a lane, not a failure fallback, and it scores the
layered files whether the remote lane answered or refused. So the corpus is still searchable; what is
lost is everything the remote lane is for — curation, ranking, the wiki — and it stays lost until the
build carrying `014a27a5b0` runs.

**Consequence for the plan above:** step 6 was executed by an operator on live projects, so the remaining
work is no longer "flip after parity" but "make the flipped state coherent": deploy the index writer, then
run the parity gate against the corpus the flip is now reading. Anyone writing "the flip is pending
operator decision" here is writing about a state that ended at 09:26Z.

## 8.15 The index had a writer and no reader of the corpus (backfill pass, 2026-12-06)

Measured on this project after the step-3 writer was deployed (build 13:06:44, board 13:18:25): the corpus is
148 in-scope `.md` files carrying 1132 `## ` sections (310 of them in the `ARCHIVE-*` cold tier), and
`.fusion/memory-index/manifest.json` held **1 file / 20 sections** — 1,8 %. The writer was healthy; it simply
had nothing to write, because it is gated on an append and the 147 files that predate the backend flip will
never receive one.

Operator decision at 15:57Z was the backfill pass rather than leaving the index append-driven.

**The shape that shipped, and why it has no new state.** `backfillStashMemoryFileIndex`
(`packages/engine/src/memory/stash-file-index-refresh.ts`) treats the manifest as the only progress record: a
candidate is an in-scope file the manifest does not vouch for — no entry, or an entry whose `fileSha256` is
not the bytes on disk. The coverage question and the progress question are therefore one question, and a
second answer (a marker file, a "already backfilled" flag) would be a second answer able to disagree. Keying
on the entry's generation hash also closes the curator-rewrite gap for free: a whole-file curation rewrite
changes `fileSha256` with no append and so never reached the append-gated refresh. The price of that check is
one read of every in-scope file per pass (this corpus is ~1 MB); it cannot be avoided from the manifest side,
which records what was SENT rather than what is on disk.

**Bounds, each one bought with a measured failure:**
- 40 files per pass, and every publish goes through `refreshStashMemoryFileIndex`, so the rule "the manifest
  entry is installed only after Stash accepted" has exactly one implementation.
- 30 000 ms wall budget, checked BEFORE each attempt (`STASH_FILE_INDEX_BACKFILL_WALL_BUDGET_MS`). A file
  count is not a wall bound when each unit is an HTTP round trip: RUFU-1298 measured a maintenance step
  holding the process 731 366 ms while the same project's scheduler starved.
- The first transport `unavailable` ends the pass, so a stopped Stash costs one request per pass instead of
  one hundred forty-eight. A per-file `rejected` does NOT end it: one file's refusal is not the corpus's verdict.
- Registered in maintenance batch 1 and deliberately NOT at startup, for the same RUFU-1298 reason.
- A project whose backend is not Stash costs one settings read and zero requests.

At the shipped default cadence (`maintenanceIntervalMs` 15 min) the 148 files fill in about four passes,
roughly an hour, with zero operator action.

**What this pass still does not do.** There is no delete lever, so a rewritten section's old rows stay in the
append-only store and are excluded at read time by manifest currency, not removed. Agent memory
(`.fusion/agent-memory/<id>/MEMORY.md`) is still out of scope — its `sourcePath` would escape the corpus.
And `searchWikiPages` still has no production caller, so curator-written pages remain unread by Fusion until
a consumer is wired.

## 8.16 The wiki has a reader now (consumer wired, 2026-12-07)

`searchWikiPages` had been shipped complete, tested, exported — and called by nothing. That is a different
defect from a broken surface: the curator was consolidating Fusion rows into pages while no Fusion surface
retrieved them, so the operator paid curation cost for a write-only store. The operator decision at 2026-12-07
was "wire it now", and the consumer is `fn_memory_search`.

**The lane.** `searchProjectMemoryWikiPages` (`packages/core/src/memory/project-memory.ts`) resolves the
project's Stash folder through the READ-ONLY door (`GET /api/v1/me/session-folders`, matched on
`external_key = fusion-<projectId>`), asks `GET /api/v1/me/pages/search` with an over-fetched window, keeps
only pages filed under that folder, and renders them as a labelled block after the file rows. The renderer
`formatStashWikiRecallBlock` is exported beside the lane, because a renderer that is not exported next to the
lane is a hint and not a surface — that separation is how the transport ended up with no caller.

**Three rules the lane is built from.**
1. It cannot change the durable answer. The call is wrapped; any throw or refusal contributes an empty page
   list, and the file rows stay byte-identical. A wiki outage that redacts project memory would be worse than
   no wiki.
2. It writes no durable-read outcome row. RUFU-1152's registry answers "was durable memory reachable"; a
   curator page being unreachable is not that question, and counting it there would turn a wiki hiccup into a
   false "memory missing" verdict. The wiki outcome travels in its own `details.wiki` value and its own sentence.
3. It is project-attributed or silent. Stash partitions by owner, so an owner-wide page answer mixes projects.
   An unresolved folder REFUSES the search (`folder-unresolved`) rather than widening it, and a missing project
   id refuses before any request (`project-unresolved`). `filteredOutCount` is the premise check: pages that
   matched but live outside this project's folder are counted, which is the only way to tell "curation wrote
   nothing" from "curation wrote into another folder".

**Cost, stated.** Up to three GETs per `fn_memory_search` on a Stash project (folder, pages, nothing else),
against a per-process cached folder id. Deliberately NOT wired into the per-turn recall cue or the proactive
cue block: those run on every turn, and a curated page is worth one explicit search, not a standing tax.

**Still unwired after this change.** `searchWithinProjectFolder` — the server-measured folder narrowing for the
EVENT lane — still has zero production callers outside its own definition, and the dashboard's memory surfaces
do not show curated pages. Both are the read-cutover slice, not this one.
