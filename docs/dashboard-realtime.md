# Dashboard Real-Time & SSE Ownership Guide

[← Docs index](./README.md) · [Architecture](./architecture.md)

This document is the **canonical maintainer contract** for dashboard/event-stream architecture.

- If this file and other docs differ, treat this file as source-of-truth and update the others.
- Do not add parallel SSE architecture docs; link here instead.

---

## 1) Stream inventory and ownership boundaries

Fusion intentionally uses multiple realtime mechanisms. Keep their ownership boundaries explicit.

### A. Shared browser SSE bus for `/api/events`

- Endpoint: `GET /api/events`
- Browser owner: `packages/dashboard/app/sse-bus.ts`
- Main task consumer: `packages/dashboard/app/hooks/useTasks.ts`
- Additional consumers: `packages/dashboard/app/App.tsx` (mailbox unread updates + approval banner trigger handling for new `awaiting-approval` transitions)

Contract: **one `EventSource` per URL**, fan-out via `subscribeSse(...)`.

### B. Dedicated streams that are intentionally separate

These should not be collapsed into `/api/events` unless product architecture changes:

- Task logs SSE: `GET /api/tasks/:id/logs/stream` in `packages/dashboard/src/server.ts`
- Legacy terminal SSE: `GET /api/terminal/sessions/:id/stream` in `packages/dashboard/src/server.ts`
- Chat session stream manager + SSE route plumbing: `packages/dashboard/src/chat.ts` + `packages/dashboard/src/routes.ts`
- Planning/session stream manager + SSE route plumbing: `packages/dashboard/src/planning.ts` + `packages/dashboard/src/routes.ts`
- Dev-server logs SSE: `GET /api/dev-server/logs/stream` in `packages/dashboard/src/dev-server-routes.ts`
- Remote node `/api/events` proxy stream: `GET /api/proxy/:nodeId/events` in `packages/dashboard/src/routes/register-proxy-routes.ts`

---

## 2) Shared `/api/events` browser contract (`sse-bus.ts`)

Why this exists: browsers have limited HTTP/1.1 per-origin connection slots (commonly ~6). Multiple raw `EventSource` instances cause slot starvation and can stall normal `fetch` calls.

`packages/dashboard/app/sse-bus.ts` enforces:

1. one channel per exact URL (`Map<string, Channel>`)
2. subscription multiplexing (`subscribeSse`)
3. close on last unsubscribe
4. reconnect + heartbeat liveness
5. unload/bfcache cleanup

### The `agent:log` frame is a whitelist, not a passthrough (`sse.ts`)

`agent:log` on `/api/events` is rebuilt field by field: `taskId`, `timestamp`, `type`, `agent`, `lane`. A row field that is not listed there never reaches a browser, so the live frame and the persisted row can disagree about attribution purely because somebody edited one side.

- `lane` is on the list (RUFU-215) because it is the only field that says *which session* wrote the row; `agent` is the logger constructor's role and cannot answer that. Without `lane` in the payload, a client guard over live frames is unreachable dead code while the Activity tab and the transcript keep disagreeing about which lane spoke.
- `detail` is deliberately **not** on the list: it can carry tool output, and a live classification frame does not need it. Full detail arrives through the task-log read routes and the dedicated `/api/tasks/:id/logs/stream` tail, which writes the row raw.

The client guard lives in `useTasks.ts`; a client-side-only test can pass with the server whitelist missing the field, so the server-side assertion is `packages/dashboard/src/__tests__/sse-agent-log-lane.test.ts`.

### URL identity and scoping

Channel identity is URL-based. These are distinct channels:

- `/api/events`
- `/api/events?projectId=A`
- `/api/events?projectId=B`
- `/api/proxy/<nodeId>/events?...`

This is the first line of project/node isolation in the browser.

### `clientId` and keepalive/disconnect controls (local `/api/events` only)

For same-origin `/api/events`, the bus appends session-scoped `clientId` and uses:

- `POST /api/events/keepalive?clientId=...&projectId=...`
- `POST /api/events/disconnect?clientId=...&projectId=...`

`clientId` storage:

- primary: `sessionStorage` key `fusion:sse-client-id`
- fallback: in-memory random id

Purpose:

- stale stream reaping on server
- explicit unload release (`sendBeacon`/`fetch keepalive` fallback)
- supersede older stream for same `(clientId, projectId)`

### Reconnect and liveness constants

From `sse-bus.ts`:

- heartbeat timeout: `45_000ms`
- reconnect delay: `3_000ms`
- keepalive interval: `2_000ms`

Behavior:

- stream `error` → `forceReconnect(...)`
- missing heartbeat/message > timeout → reconnect
- `onReconnect` callback lets consumers refetch authoritative state
- reconnect is suppressed once channel is closed/unsubscribed

### Unload / bfcache lifecycle

`sse-bus.ts` listens to:

- `pagehide`
- `beforeunload`
- `pageshow` (`persisted` bfcache restore)

This prevents background/leaked connections after refresh/navigation and safely reopens persisted subscriptions.

---

## 3) View-aware gating and stale-event protection (`useTasks.ts`, `App.tsx`)

`useTasks` is the reference consumer for `/api/events` task lifecycle updates.

### View-aware gating

`App.tsx` computes:

- `taskSseEnabled = taskView === "board" || taskView === "list"`

and passes it into `useTasks({ sseEnabled })`.

This disables board-task SSE in non-task views to reduce unnecessary background connections.

### Non-board task creators must ingest created tasks locally

When a feature creates tasks outside board/list surfaces (for example `TodoView`), it must feed each successful create response back into app task state via the canonical ingest path (`ingestCreatedTasks(...)` in `useTasks`, typically wired from `App.tsx`).

Do **not** rely on eventual `task:created` SSE delivery or manual refresh to reveal newly created tasks. Local ingestion keeps board/list views coherent immediately and avoids user-visible stale UI in the gap before SSE fan-out.

### Project-switch stale guards

`useTasks.ts` protects against stale cross-project callbacks via:

- `projectContextVersionRef`
- captured request `projectId` checks in `refreshTasks`
- stale handler checks before applying SSE updates

This is the primary defense against old-project events mutating current-project state.

---

## 4) Server `/api/events` ownership and store coherence (`server.ts`, `sse.ts`, `project-store-resolver.ts`)

### Route ownership

`packages/dashboard/src/server.ts` owns:

- `GET /api/events`
- `POST /api/events/keepalive`
- `POST /api/events/disconnect`

### Project-scoped store resolution order

For `projectId` streams, server prefers engine-owned stores to keep EventEmitter identity coherent with mutation paths:

1. `engineManager.getEngine(projectId)?.getTaskStore()` (plus engine message/agent/automation stores)
2. fallback `getOrCreateProjectStore(projectId)`

`packages/dashboard/src/project-store-resolver.ts` caches per-project `TaskStore` instances so API routes and SSE listeners share the same in-memory emitter graph.

### SSE listener symmetry and teardown

`createSSE(...)` in `packages/dashboard/src/sse.ts` subscribes to task/mission/AI-session/plugin/agent/message/chat/automation events with `on(...)` and removes every one with `off(...)` in cleanup.

**Invariant:** any new forwarded event must preserve strict `on(...)`/`off(...)` symmetry. The chat bridge added in RUFU-252 is the one place listeners are attached *after* the connection opened, and it obeys the same rule: each dynamically attached store gets a teardown closure that is removed on connection close and on supersede/replace of that same store.

### Chat event contract: payload enrichment, store fan-out, and de-duplication (`sse.ts`, `chat-project-services.ts`)

What an open browser tab may rely on from `chat:*` frames on `/api/events`:

- **`chat:session:updated` is enriched at the bus boundary.** The forwarded payload is the store row plus a derived `isGenerating` boolean. Store rows only carry `inFlightGeneration`, so a client that read `isGenerating` alone would see `undefined` on an older server; every consumer keeps `row.isGenerating ?? row.inFlightGeneration?.status === "generating"` as a wire-compat fallback. `chat:session:created` is forwarded raw on purpose: a session is created with `inFlightGeneration: null`, so there is nothing to derive.
- **An unscoped connection mirrors the default store *and* every live project-scoped store.** A scoped `ChatStore` is a different EventEmitter than the default one, so a global connection would otherwise never see generations from a project opened later. The bridge is deliberately one-directional: a connection that already carries `?projectId=` stays pinned to that store and never gains another project's traffic.
- **Scoped stores created after the connection opened are bridged too.** `listLiveScopedChatStores()` is a snapshot and was read exactly once per connection, which left a chat store created minutes later (the first Direct Chat open in a project, after a dashboard restart) permanently invisible on an already-open bus connection. `onScopedChatStoreCreated(...)` now feeds a per-connection bridge; identity-guarded, so a store that was in the initial snapshot is never attached twice.
- **There is no generation identifier on the wire.** The in-flight payload is `ChatInFlightGenerationState` (`status`, `streamingText`, `streamingThinking`, `toolCalls`, `replayFromEventId`, `startedAt`, `updatedAt`) plus the session `id`. Duplicate-attach suppression is therefore carried by the client's own live-stream state plus the `(sessionId, replayFromEventId)` cursor marker — never by a payload id. Both mirror consumers (`useChat.ts` for chat surfaces, `TaskPlannerChatTab.tsx` for the planner tab) follow that rule; the live-stream guard is what absorbs an identical replayed frame *and* an advanced cursor of the generation already being mirrored.
- **The cursor marker must die with the stream it recorded.** `beginGeneration` seeds `replayFromEventId: 0` on the row that *opens* every generation, and intermediate checkpoints go through a 200 ms debounced queue that the completion flush cancels — so a short generation publishes only its cursor-0 frame plus its terminal frame. A marker that outlived its transport would therefore match the opening frame of every *later* generation and suppress all of them in that tab. Both consumers clear the marker wherever the attached stream ends: `useChat` in its attached stream's `onDone`/`onError`/`onMessage`; the planner tab in a single `clearPlannerMirrorAttachment()` seam reached from stream `onDone`/`onError`, mirror detach, Stop/cancel, and task/project change.
- **A frame-path close may only retire a stream the mirror itself opened.** The server persists the cleared in-flight row — which emits `chat:session:updated` — *before* it broadcasts `done`, so the terminal frame routinely arrives while a locally-started send is still finishing. Closing that send from the frame path supersedes its request id, so its own `onDone` bails and its queued-message dispatch never runs. The planner tab records which session its mirror attached (`mirrorOwnedStreamSessionRef`) and leaves any other live stream to its own handlers; only the authoritative reconnect/visibility reconcile, which has fetched the row and proven the server idle, closes unconditionally.

### Connection safety controls (`sse.ts`)

- active connection tracking + high-water stats
- heartbeat event every 30s (`event: heartbeat`)
- stale client timer (`SSE_CLIENT_STALE_MS = 5_000`) refreshed by keepalive endpoint
- supersede prior same `(clientId, projectId)` connection
- backpressure guard (`SSE_MAX_BUFFERED_BYTES`)
- cleanup paths: request close/aborted, response close, socket close/error, send failure, stale timeout, supersede, backpressure

---

## 5) Remote-node SSE proxy contract (`register-proxy-routes.ts`, `useRemoteNodeEvents.ts`)

Proxy endpoint:

- `GET /api/proxy/:nodeId/events`

Server behavior (`register-proxy-routes.ts`):

- forwards query string to upstream `/api/events`
- forwards bearer auth from node `apiKey`
- preserves SSE framing
- aborts upstream and destroys stream on downstream client disconnect

Client behavior (`useRemoteNodeEvents.ts`):

- subscribes via `subscribeSse(...)`
- inherits shared bus multiplexing/reconnect semantics per proxy URL

---

## 6) Known pitfalls to explicitly avoid

1. **Raw `new EventSource(...)` in feature hooks/components**
   - bypasses bus multiplexing, creates duplicate streams, risks HTTP/1.1 slot starvation.
2. **Missing `off(...)` during SSE server cleanup**
   - leaks listeners and cross-session events.
3. **Project-switch stale callbacks not guarded**
   - old project events mutate current project state.
4. **Store instance mismatch for project streams**
   - sharing the same PostgreSQL database is not enough; EventEmitter instance identity matters for realtime propagation.
5. **Background SSE when view does not need it**
   - unnecessary connection pressure and noisy updates.
6. **Ambiguous stream ownership**
   - do not route chat/planning/task-logs/dev-server streams through `/api/events` by default.

---

## 7) Test suites that protect this contract

Run these whenever changing SSE/event-stream behavior:

- `packages/dashboard/app/__tests__/sse-bus.test.ts`
  - URL-scoped multiplexing, reconnect, teardown
- `packages/dashboard/app/hooks/__tests__/useTasks.test.ts`
  - stale project-event guards, reconnect resync, heartbeat behavior
- `packages/dashboard/src/__tests__/sse.test.ts`
  - server clientId keepalive/disconnect/supersede, listener cleanup, backpressure close
- `packages/dashboard/src/__tests__/server.events.test.ts`
  - `/api/events` wiring integration
- `packages/dashboard/src/__tests__/proxy-routes.test.ts`
  - remote SSE proxy forwarding, timeout/transport failure handling, disconnect cleanup
- `packages/dashboard/src/__tests__/sse-chat-store-fanout.test.ts`
  - chat events reach a connection that is attached to more than one store, and the owning store resolves per session
- `packages/dashboard/src/__tests__/sse-chat-session-enrich.test.ts`
  - `chat:session:updated` enrichment adds `isGenerating` without rewriting the in-flight snapshot
- `packages/dashboard/src/__tests__/sse-chat-scoped-store-live-bridge.test.ts`
  - scoped stores created *after* the connection opened are bridged, initial-snapshot stores are not double-attached, and every dynamic listener (plus the registry subscription) is detached at teardown
- `packages/dashboard/app/hooks/__tests__/useChat.remote-generation-mirror.test.ts`
  - chat surfaces attach a foreign generation from a bus frame without a second streaming client
- `packages/dashboard/app/components/__tests__/TaskPlannerChatTab.remote-generation-mirror.test.tsx`
  - planner tab mirrors the same frames: one attach per generation while its stream is live, every successive generation attaches again once the previous attach ended (including one that opens at the same cursor 0), a terminal frame retires a mirror-owned stream but never a locally-started send, the authoritative reconcile still closes a locally-owned stream once the row proves the server idle, deactivated tab unsubscribes

---

## 8) Maintainer checklist for adding/modifying streams

Before merge:

1. **Choose ownership intentionally**: shared `/api/events` bus vs dedicated stream.
2. **Preserve scoping**: URL/query-based project and remote-node isolation.
3. **Preserve emitter coherence**: use engine-owned project stores when available.
4. **Preserve cleanup symmetry**: every `on(...)` has matching `off(...)`.
5. **Preserve reconnect semantics**: consumers refetch on reconnect when consistency matters.
6. **Preserve view-aware gating**: avoid unnecessary background SSE.
7. **Update this doc** if the contract changed.
8. **Run contract tests** listed above.
