/**
 * Stash Agent Memory backend for Fusion.
 *
 * Exposes the operator's Stash knowledge-base (~/git/stash) as an optional LCM
 * memory backend. Stash is a self-hosted personal memory/knowledge server that
 * stores timestamped events (conversation turns, tool calls, notes) and exposes
 * full-text search over them.
 *
 * Transport: REST (pi-plugin-rewrite), NOT MCP.
 *   - SEARCH (read):  GET  /api/v1/me/sessions/events/search?q=<query>&limit=<n>
 *   - CAPTURE (write): POST /api/v1/me/sessions/events/batch
 * Auth: `Authorization: Bearer <stash API key>`.
 *
 * FNXC:StashBackend 2026-08-05-16:06:
 * The original RUFU-026 brief referenced an MCP server at /api/v1/mcp with
 * stash_session_search / stash_session_upload / stash_memory_append tools.
 * That was VERIFIED WRONG against the current stash checkout
 * (pi-plugin-rewrite): there is no /api/v1/mcp, no mcp_service.py, no such
 * MCP tools. The current stash exposes search + capture via REST only. This
 * backend is a minimal fetch-based REST client over the two endpoints and does
 * NOT use @modelcontextprotocol/sdk.
 *
 * Callers choosing the stash backend must supply auth + isolation via the
 * MemoryBackend constructor options:
 *   - apiKey: the stash API key (read from secrets store, NEVER hardcoded).
 *   - baseUrl: the stash server URL (defaults to http://127.0.0.1:3457).
 *
 * Source of truth: `stashUrl`/`stashApiKey` come from project settings +
 * the global secrets store. Project value wins over global; unset falls back
 * to the default base URL.
 */

import http from "node:http";
import https from "node:https";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { createLogger } from "../process/logger.js";
import { emitBoundedRunAudit, type RunAuditLogger, type RunAuditSinkHost } from "../run-audit/emit-bounded-run-audit.js";
import type { RunAuditMutationType } from "../types/audit/run-audit.js";
import type {
  MemoryBackend,
  MemoryBackendCapabilities,
  MemoryReadResult,
  MemoryWriteResult,
  MemoryGetOptions,
  MemoryGetResult,
  MemorySearchOptions,
  MemorySearchResult,
  MemoryCaptureEvent,
  MemoryCaptureResult,
  MemoryWriteIdentity,
} from "./memory-backend.js";
import {
  resolveStashMemorySettings,
  type MemoryBackendSettings,
  type StashSecretsReader,
} from "./stash-settings.js";
import { hygieneStashItems, labelStashRanking } from "./stash-result-hygiene.js";
/*
FNXC:MemoryExcerptMarker 2026-12-17-21:01 (RUFU-822):
Runtime-safe import: memory-excerpt.ts is dependency-free (the memory-backend-error.ts discipline),
so this does not create the ESM circular-init break against memory-backend.ts. The two DELIVERY
snippet builders clamp through it; the hygiene probe's own cut deliberately does not (see its site).
*/
import { clampMemoryExcerpt } from "./memory-excerpt.js";

// ── Types ────────────────────────────────────────────────────────────

/** One captured event stored in stash. */
export interface StashEvent extends MemoryCaptureEvent {
  /** top-level stash-required session id (MemoryCaptureEvent has no such field). */
  session_id?: string;
  /**
   * FNXC:RUFU121FolderAssignment 2026-08-18-19:53:
   * RUFU-121: top-level per-project session-folder id (Stash
   * HistoryEventCreateRequest.session_folder_id, UUID | null). Stamped by
   * capture()/write() when a project identity resolves.
   */
  session_folder_id?: string;
}

/**
 * FNXC:StashMemoryIndex 2026-12-06-01:55: the event type Fusion's derived memory FILE index is published
 * under. Distinct from `"memory"` (the free-text `write()` capture) for two reasons, both stated above on
 * `indexMemoryFileSections`: it keeps the rows outside `_TITLE_EVENT_TYPES` so publishing cannot wake
 * Stash's curator, and it gives the read side a way to prefer index rows over older free-text captures.
 */
export const STASH_MEMORY_INDEX_EVENT_TYPE = "memory_index";

/**
 * Events per POST. The server has no declared batch ceiling (`routers/memory.py:85` pushes the whole list in
 * one UNNEST), so this mirrors the 100-per-batch cadence the Stash Claude plugin ships and keeps one memory
 * file's rebuild inside one request for every file measured on this board (largest in-scope file: 29 rows).
 */
export const STASH_MEMORY_INDEX_BATCH_LIMIT = 100;

/** One derived index row, already split to the event ceiling by the caller. Structural: engine builds it. */
export interface StashMemoryIndexSection {
  /** Per-file session label (`fusion-mem:<disc>:<slug>:<hash>`), the addressable unit of the index. */
  readonly sessionId: string;
  /** Section text, at or below the 4000-character event ceiling. */
  readonly content: string;
  /** Path relative to the memory directory. */
  readonly sourcePath: string;
  /** `## ` heading text; empty for a file's preamble row. */
  readonly heading: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  /** sha256 of `content` — the key the caller's manifest uses to decide liveness and re-publication. */
  readonly contentSha256: string;
  /** sha256 of the whole file this row came from. */
  readonly fileSha256: string;
  /** `cold` for retired `ARCHIVE-*` material: findable, never prompt-injected. */
  readonly tier: string;
}

/**
 * Closed publish outcome. Only `indexed` entitles the caller to record section hashes as sent — `rejected`
 * and `unavailable` both mean Stash holds nothing for these rows, and marking them sent would make the file
 * permanently unsearchable with no error anywhere.
 */
export type StashMemoryIndexPublishResult =
  | { status: "indexed"; eventCount: number }
  | { status: "rejected"; failureCode: string }
  | { status: "unavailable" };

/*
FNXC:StashFolderScope 2026-12-06-03:20 (operator requirement 2026-12-06: "folder_id je nase fusion-proj_x a na
zaklade toho sa musi dat hladat"). The project's folder is a machine-identifiable object: `write()` has created
it under `external_key = fusion-<projectId>` since RUFU-121, `GET /api/v1/me/session-folders` lists folders
with their `external_key` (`stash/backend/routers/session_folders.py:123-137`, projection
`services/session_folder_service.py:26`), and `GET /api/v1/me/sessions` filters by `folder_id` in SQL
(`stash/backend/routers/sessions.py:152`, response `{sessions, has_more}` at :269). So "search what this
project solved" is reachable by asking the server which sessions live in OUR folder and keeping only rows from
them -- the search route itself still takes only q and limit (:1159-1165 measured a folder param there to be
inert), which is why the narrowing is an intersection and not a query parameter.
*/
/** `GET /me/sessions` declares `le=200` (`routers/sessions.py:155`). */
export const STASH_FOLDER_SESSION_PAGE_LIMIT = 200;

/** Pagination bound for one folder-scoped read: 3 pages, so a folder-scoped search cannot fan out unbounded. */
export const STASH_FOLDER_SESSION_MAX_ROWS = 600;

/** A folder-scoped search answer, with what the narrowing cost visible. */
export type StashFolderSearchResult =
  | {
      status: "matched";
      rows: readonly MemorySearchResult[];
      /** The folder the server was asked about (its UUID; `external_key` was `fusion-<projectId>`). */
      folderId: string;
      /** Sessions the folder holds, as counted within the pagination bound. */
      sessionCount: number;
      /** True when the bound above was hit, so the folder holds more sessions than were read. */
      sessionsTruncated: boolean;
    }
  | {
      status: "no-match";
      rows: readonly never[];
      folderId: string;
      sessionCount: number;
      sessionsTruncated: boolean;
      /**
       * False when the folder held no sessions at all: then nothing was asked and the empty answer is about
       * PLACEMENT (this project's rows were never published into its folder), not about content. Collapsing
       * the two would report "nothing matches this query" for what is really "nothing here was ever filed".
       */
      searched: boolean;
    }
  | { status: "refused"; failureCode: "empty-query" | "scope-unusable" | "folder-unresolved" }
  | { status: "unavailable"; failureCode: string };

/** Page-body ceiling for one wiki hit; over it the hit is returned truncated AND flagged. */
export const STASH_WIKI_PAGE_CHAR_CAP = 6000;

/** Pages per wiki query when the caller asks for none. */
export const STASH_WIKI_DEFAULT_LIMIT = 5;

/** The server's own `le=100` (`routers/files_tree.py:965`). */
export const STASH_WIKI_MAX_LIMIT = 100;

/** One curator-written wiki page, as the search answered it. NOT a memory-file coordinate. */
export interface StashWikiPageHit {
  readonly pageId: string;
  readonly name: string;
  /** Page body, HTML stripped to text when the page is `content_type: "html"`. */
  readonly content: string;
  readonly contentType: string;
  readonly updatedAt: string;
  /** Folder the page lives in, as the server reported it (`search_pages_fts` selects `folder_id`). Empty when
   *  the answer omitted it -- and an empty value can never match a requested `folderId`, so a page that does not
   *  name its folder is filtered OUT of a folder-scoped query rather than trusted into it. */
  readonly folderId: string;
  /** `ts_rank` when the server supplied a finite one, else 1.0 (the RUFU-133 residual rule). */
  readonly score: number;
  /** True when `content` was cut at {@link STASH_WIKI_PAGE_CHAR_CAP}. */
  readonly truncated: boolean;
}

/** Closed wiki-lane outcome. `rejected` is a refusal to ask; `unavailable` is a transport that could not answer. */
export type StashWikiSearchResult =
  /** `filteredOutCount`: hits the answer carried that this call's `folderId` excluded, plus any past the
   *  requested `limit`. It is what keeps "this folder has nothing" distinguishable from "the wiki has nothing"
   *  and from "the answer was crowded by other folders". */
  | { status: "matched"; pages: readonly StashWikiPageHit[]; filteredOutCount: number }
  | { status: "no-match"; filteredOutCount: number }
  | { status: "rejected"; failureCode: string }
  | { status: "unavailable"; failureCode: string };

function toWikiPageHit(item: unknown): StashWikiPageHit | undefined {
  if (!item || typeof item !== "object") return undefined;
  const row = item as Record<string, unknown>;
  const pageId = row.id === undefined ? "" : String(row.id);
  if (pageId === "") return undefined;
  const isHtml = row.content_type === "html";
  const raw = isHtml ? row.content_html : row.content_markdown;
  // HTML tags become spaces the way the server's own search vector does, and the page body is trimmed: a
  // leading blank would ride into an injected recall page as noise, and trimming is not a silent loss.
  const text = (typeof raw === "string" ? (isHtml ? raw.replace(/<[^>]+>/g, " ") : raw) : "").trim();
  const rank = typeof row.rank === "number" && Number.isFinite(row.rank) ? row.rank : 1.0;
  return {
    pageId,
    name: typeof row.name === "string" ? row.name : "",
    content: text.slice(0, STASH_WIKI_PAGE_CHAR_CAP),
    contentType: typeof row.content_type === "string" ? row.content_type : "markdown",
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : "",
    folderId: row.folder_id === undefined || row.folder_id === null ? "" : String(row.folder_id),
    score: rank,
    truncated: text.length > STASH_WIKI_PAGE_CHAR_CAP,
  };
}

interface StashSearchResultItem {
  id?: string | number;
  content?: string;
  event_type?: string;
  agent_name?: string;
  session_id?: string;
  created_at?: string;
  snippet?: string;
  /**
   * FNXC:StashReadScope 2026-11-19-13:41 (RUFU-1008):
   * Declared so the read-side identity check reads a shape rather than guessing one: the live server
   * returns `metadata` on both search routes with `discriminator` inside it (measured 2026-11-19),
   * and that value is what isolates one Fusion project's rows from another's at read time.
   */
  metadata?: { discriminator?: unknown; [key: string]: unknown } | null;
  /**
   * FNXC:RUFU133StashScore 2026-08-25-20:17:
   * RUFU-133: raw FTS rank (Stash ts_rank) when the deployed image supplies
   * it — the tier-2 relevance input. Declared `number` to document the
   * expected JSON shape, but runtime values arrive untyped through the
   * response cast (catch-all below), so the mapping helper guards, not
   * trusts.
   */
  rank?: number;
  /**
   * FNXC:RUFU133StashScore 2026-08-25-20:17:
   * RUFU-133: server-provided per-event relevance score (normalized
   * ts_rank) shipped by the upstream Stash branch
   * `fusion-rufu-133-keyword-score`. The tier-1 relevance input, clamped
   * to [0,1] by the mapping helper.
   *
   * FNXC:MemoryPluginContract 2026-12-16-03:37:
   * RUFU-1494: this comment carried the blanket present-tense claim
   * "(undeployed)", which was never measured from this repository — the
   * same falsified class RUFU-1494 corrected in
   * docs/memory-plugin-contract.md §3.3.1/§3.3.2. Whether the deployed
   * Stash image carries the additive score/rank fields is deliberately
   * stated as unmeasured here, not guessed in either direction. Comment-only
   * edit; no behavior change.
   */
  score?: number;
  [key: string]: unknown;
}

interface StashSearchResponse {
  results?: StashSearchResultItem[];
  events?: StashSearchResultItem[];
  count?: number;
  [key: string]: unknown;
}

interface StashBatchResponse {
  inserted?: number;
  deduped?: number;
  count?: number;
  [key: string]: unknown;
}

// ── HTTP transport seam (RUFU-121) ────────────────────────────────────

/**
 * FNXC:RUFU121TransportSeam 2026-08-18-19:53:
 * RUFU-121: injectable HTTP transport seam for the Stash backend and the
 * standalone Stash helpers (queryStashEvents/deleteStashChatSession). Tests
 * inject a recorder fake — no real network in unit tests.
 */
export type StashHttpMethod = "GET" | "POST" | "PATCH" | "DELETE";
export type StashHttpClient = (
  path: string,
  method: StashHttpMethod,
  payload?: unknown,
  /*
  FNXC:StashProjectScope 2026-12-03-16:05 (RUFU-1154):
  The scope is part of the client CONTRACT, not a detail of the default transport, so every implementation —
  the real one, a recording test fake, a future proxy — sees the same fourth argument on a read and on a
  write. Kept last and optional: an injected fake declaring three parameters still satisfies this type, so
  no existing seam breaks. Without it, the guarantee "writes carry the scope too" is unobservable through
  the only seam tests can inject, and an unobservable guarantee is the split-store failure this card exists
  to pin.
  */
  scopeUserId?: string,
) => Promise<unknown>;

/*
FNXC:StashTransportFailureCodes 2026-12-01-16:54 (RUFU-1160):
The request bound is a named constant so a test (and a future per-lane bound) can see the number the
transport enforces instead of only seeing its rejection. Measured on the live host: a refused
connection answers in ~0.1 ms with NO HTTP status, while a live server answers 401 in 5.6-11 ms, so
the bound is a different physical event from "nobody is listening" and must be nameable separately.
Value unchanged at 10_000 ms: Step 1 could not certify the bound as insufficient (no authenticated
latency was measurable from the card's sandbox), and widening a bound on the evidence of an
unattributable code is the same guessing this card removes.
*/
export const STASH_REQUEST_TIMEOUT_MS = 10_000;

/**
 * RUFU-1160: the transport's own bound, self-identifying.
 *
 * FNXC:StashTransportFailureCodes 2026-12-01-16:54 (RUFU-1160):
 * The bound used to reject with a bare `Error("Stash request timed out")` - no status, no `code` - so
 * the classifier fell through to `unreachable` and an operator could not tell a slow server from a
 * dead one. The fix is STRUCTURAL, not a message match: the classifier tests `instanceof` this class,
 * so no rejection whose text merely mentions a timeout can reach the `timeout` arm, and no wording
 * change in a dependency can silently move the code.
 */
export class StashRequestTimeoutError extends Error {
  constructor(message = "Stash request timed out") {
    super(message);
    this.name = "StashRequestTimeoutError";
  }
}

/**
 * FNXC:RUFU121TransportSeam 2026-08-18-19:53:
 * RUFU-121: the real node:http JSON transport (moved out of
 * StashMemoryBackend.httpRequest so standalone helpers share it without a
 * backend instance). Same wire behavior as before: 10s timeout, Bearer auth,
 * JSON body, 2xx → parsed body (or null), otherwise reject.
 *
 * FNXC:StashTransportScheme 2026-08-21-13:35:
 * RUFU-146 review (PRRT_kwDOSA-8Y86a7RZf): the transport must follow the
 * baseUrl scheme. Self-hosted Stash deployments sit behind TLS reverse
 * proxies, and the default operator setup is a non-loopback https URL — the
 * previous unconditional node:http.request made every such deployment fail
 * with an http/https protocol mismatch. Select node:https for `https:`
 * bases, node:http otherwise, and preserve any base-URL path prefix (e.g.
 * http://host/stash) so proxied deployments keep their /stash routing.
 */
/**
 * Render the wire headers for one Stash request.
 *
 * FNXC:StashProjectScope 2026-12-03-16:05 (RUFU-1154):
 * Extracted from the transport so the sanctioned header is asserted as a value instead of as an observation
 * of a socket: the byte-exact name `X-Stash-Scope` with the exact configured value, present on a read and on
 * a write alike, and the header ABSENT (not empty-valued) when no scope is configured — `X-Stash-Scope:`
 * with an empty value is a different server behavior than no header, and an unscoped deployment must stay
 * byte-identical to the shape that existed before this feature.
 */
export function stashRequestHeaders(input: {
  apiKey: string;
  hasBody: boolean;
  scopeUserId?: string;
}): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = { Accept: "application/json" };
  if (input.hasBody) headers["Content-Type"] = "application/json";
  if (input.apiKey) headers["Authorization"] = `Bearer ${input.apiKey}`;
  const scopeHeader = stashScopeHeaderValue(input.scopeUserId);
  if (scopeHeader) headers[STASH_SCOPE_HEADER] = scopeHeader;
  return headers;
}

export function stashHttpJsonRequest<T>(
  baseUrl: string,
  apiKey: string,
  path: string,
  method: StashHttpMethod,
  payload?: unknown,
  scopeUserId?: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // Resolve `path` against the full base URL INCLUDING its path prefix:
    // `new URL("/api/v1/…", "http://host/stash")` drops the /stash segment,
    // so strip the leading slash and let URL resolution re-append it.
    const url = new URL(path.startsWith("/") ? path.slice(1) : path, baseUrl.replace(/\/+$/, "") + "/");
    const body = payload !== undefined ? JSON.stringify(payload) : undefined;
    /*
    FNXC:StashProjectScope 2026-12-03-16:05 (RUFU-1154):
    One header-rendering call, reached by reads and writes alike: a read without the scope and a write with
    it would split one project's memory across two Stash stores, which is the worst state the feature can
    reach. A caller holding a configured but unusable scope must not reach here at all, and
    `StashMemoryBackend` refuses those reads instead of quietly falling back to the personal domain.
    */
    const headers = stashRequestHeaders({ apiKey, hasBody: body !== undefined, scopeUserId });

    const options: http.RequestOptions = {
      hostname: url.hostname,
      port: url.port || (url.protocol === "https:" ? 443 : 80),
      path: url.pathname + url.search,
      method,
      headers,
      timeout: STASH_REQUEST_TIMEOUT_MS,
    };

    // FNXC:StashTransportScheme 2026-08-21-13:35: transport follows the scheme.
    const req = (url.protocol === "https:" ? https : http).request(options, (res) => {
      let data = "";
      res.on("data", (chunk: Buffer) => { data += chunk.toString(); });
      res.on("end", () => {
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve((data ? JSON.parse(data) : null) as T);
          } catch {
            reject(new Error(`Invalid JSON response (${res.statusCode}): ${data.substring(0, 200)}`));
          }
        } else {
          reject(new Error(`Stash returned ${res.statusCode}: ${data.substring(0, 200)}`));
        }
      });
    });

    req.on("error", (err) => reject(err));
    /*
    FNXC:StashTransportFailureCodes 2026-12-01-16:54 (RUFU-1160):
    First settle wins: `req.destroy()` can make an `error` event follow, but this rejection is already
    latched by the time destroy() can raise anything, so a request whose bound expired is recorded
    `timeout` and never re-attributed to whatever the teardown raised. The message stays byte-identical
    to the pre-split one; the arm reads the CLASS, not the text.
    */
    req.on("timeout", () => { req.destroy(); reject(new StashRequestTimeoutError("Stash request timed out")); });

    if (body) req.write(body);
    req.end();
  });
}

// ── Defaults ─────────────────────────────────────────────────────────

/**
 * FNXC:StashProjectScope 2026-12-03-15:42 (RUFU-1154):
 * The ONLY sanctioned scope transport shape, named once so no surface can invent a second one.
 * STAS-494 (docs/scope-contract-for-integrators.md) sanctions exactly this one header and refuses the
 * folder/session parameters as a tenancy boundary: an omittable filter is fail-open, so a request that
 * simply leaves it out would still see foreign rows. Fusion therefore sends the header, never a param.
 */
export const STASH_SCOPE_HEADER = "X-Stash-Scope";

/**
 * Render the scope header value, or nothing when no scope is configured.
 *
 * FNXC:StashProjectScope 2026-12-03-15:42 (RUFU-1154):
 * Two deliberate omissions. It does NOT validate UUID shape: a value that is not a UUID is the server's
 * `400` to make distinguishable, and a local check would either reject a legitimate id format Fusion has
 * never seen or, worse, drop the header and fall back to the personal read domain. It DOES refuse a value
 * carrying CR/LF/NUL, because node:http would raise `ERR_INVALID_CHAR` mid-request — and it refuses by
 * returning undefined, which callers treat as "configured but unusable" (a refusal), never as "unset".
 * Whitespace around a pasted UUID is trimmed, not refused.
 */
export function stashScopeHeaderValue(scopeUserId: string | undefined | null): string | undefined {
  if (typeof scopeUserId !== "string") return undefined;
  const trimmed = scopeUserId.trim();
  if (!trimmed) return undefined;
  if (/[\r\n\0]/.test(trimmed)) return undefined;
  return trimmed;
}

/** True when the operator asked for scope isolation but the configured value cannot be sent. */
export function isStashScopeUnusable(scopeUserId: string | undefined | null): boolean {
  if (typeof scopeUserId !== "string") return false;
  const trimmed = scopeUserId.trim();
  return trimmed.length > 0 && stashScopeHeaderValue(trimmed) === undefined;
}

export const DEFAULT_STASH_URL = "http://127.0.0.1:3457";

/*
FNXC:StashReadAuth 2026-11-12-19:34 (RUFU-994):
The ONE baseUrl derivation, shared by the backend's own construction and by every reader of
`getStashReadOutcome`. The read-outcome map is keyed by the baseUrl the backend normalized, so a
reader that re-derived it a different way (no trim, no trailing-slash strip) would ask about a
server nobody contacted and report "no outcome" beside a refusal that had just happened. Keep this
in lock-step with the `StashMemoryBackend` constructor. The parameter is `unknown` on purpose:
callers hold three different settings shapes (`Settings`, `Partial<Settings>`, and core's
structurally-indexed `MemorySettings`) and only `stashUrl` is ever read, so a narrower parameter
type would force a cast at every call site.
*/
export function stashBaseUrlFromSettings(settings?: unknown): string {
  const url = (settings as { stashUrl?: unknown } | undefined)?.stashUrl;
  const raw = typeof url === "string" && url.trim().length > 0 ? url.trim() : DEFAULT_STASH_URL;
  return raw.replace(/\/+$/, "");
}

/*
FNXC:RUFU122ChunkedUpload 2026-08-19-04:30:
RUFU-122: Stash's /events/batch endpoint rejects a POST carrying more than 100
events (verified against the live instance in preflight — the 200 cap from the
earlier RUFU-068 spec was wrong). capture() therefore uploads transcripts in
sequential chunks of this size; any single capture exceeding it (the task
terminal transcript, up to 20000 events) is split, never silently truncated.
*/
export const STASH_EVENT_BATCH_CHUNK_SIZE = 100;

/*
FNXC:StashCaptureMetadata 2026-12-05-16:25 (RUFU-1361):
`client` is one of the four metadata keys Stash actually reads (`cwd`, `client`, `source`,
`keywords`), and it is the one that says WHO produced the session. Sent as a constant because
every capture lane here is Fusion's own engine/dashboard writer — Stash's session list already
holds foreign `pi`-plugin and claude-code clients under the same owner, and `sessions.client` is
how an operator tells them apart without parsing session ids.
*/
export const STASH_CAPTURE_CLIENT = "fusion";

/*
FNXC:StashSessionClose 2026-12-05-16:25 (RUFU-1361):
The literal Stash's `session_service.CLOSE_EVENT_TYPE` recognises as a session close. Fusion
emitted only `task_completion` / `task_failure` for a terminal task, and Stash reads neither as a
close, so every `fusion-task-*` session stayed open forever (732/732 measured on the founder
instance). This is the ONLY permitted close: Stash migration `0269` explicitly refuses a forced
close for `fusion-task-*`, so no status write, no delete-and-recreate, and no server-side sweep
may stand in for an event of this type.
*/
export const STASH_SESSION_END_EVENT_TYPE = "session_end";

/**
 * FNXC:RUFU121FolderCache 2026-08-18-19:53:
 * RUFU-121 per-process session-folder cache. Key `${baseUrl}::${projectId}`
 * — the baseUrl segment guarantees different Stash instances (or test fakes)
 * never share a folder id. Successes only, TTL 1h; failures are never cached
 * (fail-open, retried on the next capture). __resetStashFolderCacheForTests()
 * clears it for test isolation.
 */
const STASH_FOLDER_CACHE_TTL_MS = 3_600_000;
const stashFolderCache = new Map<string, { folderId: string; expiresAt: number }>();

/** RUFU-121 test seam: clear the per-process session-folder cache. */
export function __resetStashFolderCacheForTests(): void {
  stashFolderCache.clear();
}

/*
FNXC:Rufu126VectorSearch 2026-08-19-10:50:
RUFU-126 (D3): per-process NEGATIVE vector-capability cache. Keyed by baseUrl
only (vector capability is a property of the Stash instance, not the project).
Records ONLY definitive "this server cannot do vector search" responses —
404 (unpatched server, no /events/semantic-search route), 405, 501, and 503
(embedder unconfigured) — parsed from the transport's `Stash returned <code>:`
rejection prefix. 422/500 and network errors are NEVER cached (transient or
malformed — retry on the next call). TTL 1h, mirroring the session-folder
cache; __resetVectorCapabilityCacheForTests() clears it for test isolation.

FNXC:StashReadAuth 2026-11-12-20:09 (RUFU-994):
The definitive set widens to include 401 and 403. The card's operator measured 2 334 semantic-search
calls and 2 334 x 401 from ONE process: with `stashVectorSearch: true` every recall turn burned the
semantic request, got refused, fell through to keyword, and burned it again on the next turn. A
refused credential is as definitive for this window as an absent route — nothing changes until the
secret or the grant changes. Two halves of the old contract stay exactly as they were: the keyword
fallback still runs on every call (only the semantic attempt is suppressed), and 422/500/network
still are never cached. Because the window is the same TTL, a rotated or newly-installed key is
re-probed when the window expires, not on the next turn — that is the accepted cost, and
`getStashReadOutcome` keeps reporting the cause while the window stands.
*/
const STASH_VECTOR_NEGATIVE_CACHE_TTL_MS = 3_600_000;
/** Statuses that suppress further semantic attempts for one TTL window (RUFU-994: + 401, 403). */
const STASH_VECTOR_NEGATIVE_STATUSES: ReadonlySet<number> = new Set([401, 403, 404, 405, 501, 503]);
/** Exported so a test pins the bound rather than the 3_600_000 literal. */
export const STASH_VECTOR_CAPABILITY_TTL_MS = STASH_VECTOR_NEGATIVE_CACHE_TTL_MS;
const stashVectorNegativeCache = new Map<string, { expiresAt: number }>();

/** RUFU-126 test seam: clear the per-process negative vector-capability cache. */
export function __resetVectorCapabilityCacheForTests(): void {
  stashVectorNegativeCache.clear();
}

/*
FNXC:StashReadAuth 2026-11-12-19:34 (RUFU-994):
A refused Stash READ used to be indistinguishable from an empty one. The four read swallow sites
(`read()`, keyword `search()`, `vectorSearchHits()`, `exists()`) each caught everything and returned
`[]` / `""` / `false`, which is the correct fail-closed contract but made 2334 x 401 look exactly
like "this project has no memories" — the defect survived 3 months for that reason alone. The
operator's requirement: "polozka, kde recall zlyhal pre auth, sa musi lisit od polozky, kde naozaj
nie je nic najst".

So every read attempt now records ONE outcome per baseUrl in this bounded map, from a closed set of
deterministic codes. The map is the same shape as `stashFolderCache` / `stashVectorNegativeCache`
(module-level, per-process, baseUrl-keyed, insert-order eviction) and is pure signal: the return
values callers see are unchanged, and nothing here may turn a refused read into a throw.

Code meanings — `no-match` and `refused-auth` are the pair the operator asked to separate:
- `ok`                 the endpoint answered 2xx with at least one result.
- `no-match`           the endpoint answered 2xx with zero results (or the query normalized to "",
                       which sends no request at all). Genuinely empty, not a failure.
- `key-unresolved`     this backend holds no credential, so whatever the server answered, WE sent
                       nothing. Named ahead of any status so our-side configuration never reads as a
                       server-side refusal; `keyResolved: false` accompanies it in the audit row.
- `refused-auth`       401/403 with a credential actually sent — Stash rejected a key it received.
- `refused-scope`      403 on a request that SENT `X-Stash-Scope` — the key works, the workspace refused
                       membership. RUFU-1154/STAS-494: a provisioning bug, never retried, never a fallback.
- `refused-capability` 404/405/501/503 — the route is absent or the feature is unconfigured.
- `rejected-request`   any other non-2xx (400/422/500/…).
- `timeout`            THE TRANSPORT'S OWN BOUND EXPIRED: the request was accepted, sent, and answered
                       later than `STASH_REQUEST_TIMEOUT_MS`. Written only on this class's own marker or
                       a code in `STASH_TRANSPORT_TIMEOUT_ERROR_CODES`. Knob: the bound or the lane.
- `no-connection`      NOTHING ANSWERED THE CONNECTION. Written only on a code in
                       `STASH_TRANSPORT_CONNECTION_ERROR_CODES` that is actually present on the
                       rejection. Knob: the configured `stashUrl`/port. Never a fallback for "no status".
- `unreachable`        failed below the status layer with NO ATTRIBUTABLE CAUSE. Since RUFU-1160 this
                       claims nothing about the server being down; before it, it covered every
                       status-less rejection INCLUDING timeouts, so rows older than the split carry the
                       wider meaning. See the classifier's own prohibition below.
- `malformed`          an answer Fusion could not use: a 2xx whose body would not parse, or (RUFU-1160)
                       a data lane whose 2xx carried no usable result list. The server REPLIED.

Nothing here may carry key material, a URL with a query string, a response body, or an exception
message — the map stores only the fixed code, the fixed endpoint id, a boolean and a count.
*/

/** Fixed read-endpoint ids. An id names the route; a URL never enters this record. */
/*
FNXC:StashBroadRecallRoute 2026-11-21-14:28 (RUFU-1152):
`recent-events` is the lane that answers a query with NO terms. It is a different route from
`keyword-search` — not a keyword request with an empty `q` — so it gets its own endpoint id rather than
borrowing one that would put the wrong URL under the outcome the operator reads.
*/
export const STASH_READ_ENDPOINTS = ["keyword-search", "semantic-search", "recent-events", "read", "exists"] as const;
export type StashReadEndpoint = (typeof STASH_READ_ENDPOINTS)[number];

/**
 * Closed read-outcome vocabulary (see the FNXC block above for each meaning).
 *
 * FNXC:StashTransportFailureCodes 2026-12-01-16:54 (RUFU-1160):
 * `timeout` and `no-connection` split the two OPPOSITE repairs that `unreachable` used to cover, and
 * `unreachable` is RETAINED with both duties: 7+ days of existing rows must stay readable (the
 * RUFU-366 precedent of keeping a historical name while naming the new arms honestly), and it is the
 * honest home for a cause Fusion cannot attribute. Adding a code here means moving every surface that
 * maps the set: `STASH_READ_REFUSAL_CODES`, the run-audit JSDoc enum, and both docs tables.
 */
export const STASH_READ_OUTCOME_CODES = [
  "ok",
  "no-match",
  "key-unresolved",
  "refused-auth",
  "refused-capability",
  /*
  FNXC:StashProjectScope 2026-12-03-15:42 (RUFU-1154):
  A 403 that arrives on a request WHICH SENT A SCOPE is a different fact from `refused-auth`: the key was
  accepted and the workspace said no, which names a provisioning repair (the key is not a member of that
  scope) rather than a credential repair. STAS-494 closes the semantics — a header naming a workspace the
  authenticated key is not a member of is a hard 403 with no fallback — so collapsing the two would send the
  operator to rotate a key that is working. A 403 on a request that carried no scope still reports
  `refused-auth`, which is why the classifier needs to be told whether a scope was sent.
  */
  "refused-scope",
  "rejected-request",
  "timeout",
  "no-connection",
  "unreachable",
  "malformed",
] as const;
export type StashReadOutcomeCode = (typeof STASH_READ_OUTCOME_CODES)[number];

/** What one read attempt left behind, readable by the memory routes and by tests. */
export interface StashReadOutcome {
  code: StashReadOutcomeCode;
  endpoint: StashReadEndpoint;
  /** False when this backend held no credential at the moment of the attempt. */
  keyResolved: boolean;
  /** Results the caller received (0 for every refusal and for `no-match`). */
  resultCount: number;
  /*
  FNXC:StashProjectScope 2026-12-03-16:05 (RUFU-1154):
  Which isolation was in force for this backend when the read was attempted. "A dropped 57 foreign rows"
  and "the scope dropped them" are different diagnoses, and after this change both are possible on the same
  server: rows can be dropped by the RUFU-1008 client-side discriminator (an unscoped deployment) or never
  returned at all by the server-side scope. A record whose read was itself refused by the scope carries
  `scopeRefusal` alongside this, so "configured for scope, nothing served" is not readable as "served and
  filtered". Absent on records written before the field existed and by surfaces that never had a backend in
  hand; readers treat absent as `discriminator`, which is what every pre-scope read was.
  */
  scopeIsolation?: StashScopeIsolation;
  /** Set only when a CONFIGURED scope was itself the failure, and which shape of failure it was. */
  scopeRefusal?: StashScopeRefusal;
  /** Epoch ms of the attempt that produced the record. */
  at: number;
}

/**
 * FNXC:StashProjectScope 2026-12-03-15:42 (RUFU-1154):
 * `scope` = the request carried `X-Stash-Scope`, so isolation was the server's; `discriminator` = it did
 * not, so isolation was Fusion dropping foreign rows client-side (RUFU-1008).
 */
export type StashScopeIsolation = "scope" | "discriminator";

/** `forbidden` = the server 403'd the scope (membership/provisioning); `format` = the value was refused (a non-UUID is a 400) or was un-sendable. */
export type StashScopeRefusal = "forbidden" | "format";

/** Bound mirrors the other Stash maps: distinct Stash servers per process are a small number. */
const STASH_READ_DIAGNOSTICS_MAX = 64;

/*
 * One entry per baseUrl, holding the most recent outcome plus the most recent outcome PER
 * ENDPOINT. The single "last" record is the operator-facing answer the memory routes surface; the
 * per-endpoint half exists because the RUFU-126 vector lane falls THROUGH into the keyword route,
 * so a semantic refusal that arrived first would otherwise be overwritten by the keyword success
 * that followed it — and semantic-search is precisely the endpoint that measured 2334 refusals.
 * A `Partial` keyed by the closed endpoint list cannot grow past four keys, so the map stays bounded.
 */
const stashReadDiagnostics = new Map<
  string,
  { last: StashReadOutcome; endpoints: Partial<Record<StashReadEndpoint, StashReadOutcome>> }
>();

function recordStashReadOutcome(
  baseUrl: string,
  outcome: Omit<StashReadOutcome, "at">,
  nowMs: number,
): void {
  const stamped: StashReadOutcome = { ...outcome, at: nowMs };
  const entry = stashReadDiagnostics.get(baseUrl);
  if (entry) {
    entry.last = stamped;
    entry.endpoints[outcome.endpoint] = stamped;
    return;
  }
  if (stashReadDiagnostics.size >= STASH_READ_DIAGNOSTICS_MAX) {
    // Insert-order eviction, mirroring how the folder/vector caches bound themselves.
    const oldest = stashReadDiagnostics.keys().next();
    if (!oldest.done) stashReadDiagnostics.delete(oldest.value);
  }
  stashReadDiagnostics.set(baseUrl, { last: stamped, endpoints: { [outcome.endpoint]: stamped } });
}

/**
 * Last read outcome recorded for a Stash server — or for one named endpoint of it — or null when
 * this process has read nothing from it. `undefined` baseUrl (no configured server) answers null
 * rather than guessing a default host.
 */
export function getStashReadOutcome(
  baseUrl?: string,
  endpoint?: StashReadEndpoint,
): StashReadOutcome | null {
  if (!baseUrl) return null;
  const entry = stashReadDiagnostics.get(baseUrl);
  if (!entry) return null;
  return endpoint ? entry.endpoints[endpoint] ?? null : entry.last;
}

/** Every endpoint record this process holds for one Stash server. */
function listStashReadOutcomes(baseUrl: string): StashReadOutcome[] {
  const entry = stashReadDiagnostics.get(baseUrl);
  if (!entry) return [];
  const rows: StashReadOutcome[] = [];
  for (const endpoint of STASH_READ_ENDPOINTS) {
    const outcome = entry.endpoints[endpoint];
    if (outcome) rows.push(outcome);
  }
  return rows;
}

/*
FNXC:StashReadAuth 2026-11-12-19:41 (RUFU-994):
The diagnostics map answers "what happened last, in this process". The audit row answers the same
question after a restart, and it is what makes the operator's original measurement reproducible as a
query instead of a container log: semantic-search refused 2334 times while batch capture returned
201 a few metres away. One row per (baseUrl, code) per refresh floor, through the FN-9177 bounded
core seam, so an absent / throwing / rejecting / never-settling sink cannot alter, delay, or fail the
recall it reports.

What may enter the row: the endpoint id, the closed code, `keyResolved`, and a count. NOT the baseUrl
— a Stash URL may legitimately carry credentials in its userinfo segment, and the audit store is
readable by anything with query access (the same rule FN-9059 states for remote URLs) — so the URL
stays the map's internal dedupe key and the `runId` names the (endpoint, code) pair instead.

Codes that are not refusals (`ok`, `no-match`) write no row: `no-match` is the honest empty answer,
and auditing it would bury the refusals under the traffic the operator is trying to count.
*/

/** The run-audit id. Declared in `@fusion/core`'s closed `RunAuditMutationType` union. */
export const STASH_READ_REFUSAL_MUTATION_TYPE: RunAuditMutationType = "memory:stash-read-refused";

/** Synthetic agent id — a memory read belongs to no lane and no durable agent. */
const STASH_READ_AUDIT_AGENT_ID = "memory-read";

/**
 * One refusal per (baseUrl, code) per window. A busy chat lane recalls every turn, and a standing
 * misconfiguration would otherwise write a row per turn; 15 min matches the RUFU-393 stall-record
 * floor, so a sustained refusal stays countable without becoming a flood.
 */
export const STASH_READ_REFUSAL_AUDIT_REFRESH_FLOOR_MS = 15 * 60_000;

/**
 * Codes worth a row. `ok` and `no-match` are deliberately absent (see the block above).
 *
 * FNXC:StashTransportFailureCodes 2026-12-01-16:54 (RUFU-1160):
 * Both new transport arms are row-worthy, and `unreachable` stays row-worthy so a pre-split query
 * still finds the rows it always found. Consequence, documented rather than tuned: the audit/warn
 * record is keyed by (server, code), so one server that both refuses connections and exceeds the
 * bound now produces TWO records per window where it used to produce one. That is the split working,
 * not a leak.
 */
const STASH_READ_REFUSAL_CODES: ReadonlySet<StashReadOutcomeCode> = new Set([
  "key-unresolved",
  "refused-auth",
  "refused-capability",
  "refused-scope",
  "rejected-request",
  "timeout",
  "no-connection",
  "unreachable",
  "malformed",
]);

const stashReadAuditLog = createLogger("core-memory-stash-read");
const lastStashReadAuditAt = new Map<string, number>();

/** Test seam: forget the dedupe markers so a suite can observe a fresh emission. */
export function __resetStashReadAuditDedupeForTests(): void {
  lastStashReadAuditAt.clear();
}

/**
 * The store a memory read entry already holds. One `TaskStore` satisfies both duck types: the
 * secrets reader the ONE resolver needs and the bounded audit seam's host. No new store is opened
 * for telemetry, which is why the read paths can emit at all.
 */
type RunAuditHostShape = Exclude<RunAuditSinkHost, null | undefined>;
export type StashReadStoreHost = StashSecretsReader & RunAuditHostShape;

/**
 * Record the refusals this process saw from one Stash server: at most one audit row and one warn
 * line per (baseUrl, code) per window. Fire-and-forget by contract — it never awaits the sink, so
 * it cannot delay a recall, and it swallows its own failure because a diagnostic that can break a
 * read is worse than no diagnostic.
 */
export function reportStashReadOutcome(
  host: StashReadStoreHost | null | undefined,
  baseUrl: string | undefined,
  opts: { nowMs?: number; refreshFloorMs?: number; log?: RunAuditLogger } = {},
): void {
  if (!baseUrl) return;
  const nowMs = opts.nowMs ?? Date.now();
  const floorMs = opts.refreshFloorMs ?? STASH_READ_REFUSAL_AUDIT_REFRESH_FLOOR_MS;
  const log: RunAuditLogger = opts.log ?? stashReadAuditLog;
  try {
    for (const outcome of listStashReadOutcomes(baseUrl)) {
      if (outcome.code === "ok" || outcome.code === "no-match") continue;
      if (!STASH_READ_REFUSAL_CODES.has(outcome.code)) continue;
      const dedupeKey = `${baseUrl}\u0000${outcome.code}`;
      const lastAt = lastStashReadAuditAt.get(dedupeKey);
      if (lastAt !== undefined && lastAt + floorMs > nowMs) continue;
      // Bounded like the seam's own notice throttle: keys are (server, code), never unbounded.
      if (lastStashReadAuditAt.size >= 256) lastStashReadAuditAt.clear();
      lastStashReadAuditAt.set(dedupeKey, nowMs);
      // Codes are fixed literals and endpoints are fixed ids: no key, URL, body, or error text here.
      log.warn(
        `[memory] stash read refused code=${outcome.code} endpoint=${outcome.endpoint} keyResolved=${outcome.keyResolved}`,
      );
      void emitBoundedRunAudit(
        host,
        {
          agentId: STASH_READ_AUDIT_AGENT_ID,
          runId: `${STASH_READ_REFUSAL_MUTATION_TYPE}:${outcome.endpoint}:${outcome.code}`,
          domain: "database",
          mutationType: STASH_READ_REFUSAL_MUTATION_TYPE,
          target: "stash-memory",
          metadata: {
            endpoint: outcome.endpoint,
            code: outcome.code,
            keyResolved: outcome.keyResolved,
            resultCount: outcome.resultCount,
          },
        },
        { log },
      );
    }
  } catch {
    // Swallowed on purpose: the row and the log line are the record, and neither may become
    // a lifecycle dependency of the read it describes.
  }
}

/** RUFU-994 test seam: clear the per-process read-outcome map. */
export function __resetStashReadDiagnosticsForTests(): void {
  stashReadDiagnostics.clear();
  // RUFU-1008: the scope counters share this reset so a suite cannot inherit another case's
  // drop counts (the dedupe markers below would otherwise stay armed across cases).
  stashReadScopeDiagnostics.clear();
  lastStashReadScopeAuditAt.clear();
  // RUFU-1349: the semantic-lane verdict shares the same reset for the same reason — a suite
  // must not inherit another case's gate verdict or lane counts.
  stashVectorLaneDiagnostics.clear();
}

/*
FNXC:StashReadScope 2026-11-19-13:41 (RUFU-1008):
"The project's memory is empty" and "recall found rows that belong to another project" are two
truths, and an operator must be able to tell them apart from a board surface — the same demand
RUFU-994 raised about `auth-rejected`, which is why this is a SEPARATE record and never folded into
`getStashReadOutcome`: "we were not allowed to look" and "what we saw is not ours" need different
repairs.

Keyed by the PAIR (baseUrl, discriminator), not by the server alone: one Stash daemon serves every
project of one operator inside one process, so a baseUrl-keyed counter would show project A's dropped
rows on project B's settings page — reproducing the leak on the diagnostics surface.
*/

/** Bound mirrors `STASH_READ_DIAGNOSTICS_MAX`: (server, project) pairs per process are small. */
const STASH_READ_SCOPE_DIAGNOSTICS_MAX = 64;

/**
 * What this process last has to say about one (server, project) pair. Counts and a fixed class only.
 *
 * FNXC:StashReadScope 2026-11-19-16:08 (RUFU-1008 code review, P1):
 * `at` is the instant of the read that PRODUCED the record, not the instant of the most recent read
 * for the pair: a drop-class record is sticky (see `recordStashReadScope`), so a later clean read
 * never re-stamps it. A reader that needs to weigh staleness therefore has the honest clock here.
 */
export interface StashReadScope {
  outcome: StashReadScopeOutcomeCode;
  /** Rows the server answered before scoping (`ownCount` + both drop counts). */
  matchedCount: number;
  ownCount: number;
  droppedForeignCount: number;
  droppedUnidentifiedCount: number;
  /** The `limit` the caller asked for — lets a reader see whether the class filled the window. */
  limit: number;
  /** Epoch ms of the scoped read that produced the record. */
  at: number;
}

const stashReadScopeDiagnostics = new Map<string, StashReadScope>();

function scopeDiagnosticsKey(baseUrl: string, discriminator: string): string {
  // Same separator discipline as the refusal dedupe key: a NUL cannot appear in a URL or a slug.
  return `${baseUrl}\u0000${discriminator}`;
}

/*
FNXC:StashReadScope 2026-11-19-16:08 (RUFU-1008 code review, P1):
A drop-class record is STICKY: an `all-own` read never overwrites a recorded
`dropped-foreign` / `dropped-unidentified` for the same (server, project) pair. The reason is the
per-turn recall lane, which is the highest-frequency Stash reader and the one that produced the
reported symptom: `buildPerTurnMemoryRecallCue()` searches twice (lane P project keywords, lane T
focus terms) and reports ONCE, after both. If lane P's answer contained foreign rows and lane T's
focus query happened to answer with only own rows, a last-write-wins record read at report time says
`all-own`, and `reportStashReadScope` returns immediately on `all-own` — no audit row, no warn line,
and both operator surfaces show zero drops. AC4's "empty versus dropped" distinction would then be
lost on exactly the lane that leaks. A clean read cannot un-happen a read that returned another
project's rows, so the worse class survives; a newer DROP still overwrites an older drop (the latest
drop is the relevant one), and `at` keeps the timestamp of the read that earned it.
*/
function recordStashReadScope(
  baseUrl: string,
  discriminator: string,
  scope: Omit<StashReadScope, "at">,
  nowMs: number,
): void {
  const key = scopeDiagnosticsKey(baseUrl, discriminator);
  const existing = stashReadScopeDiagnostics.get(key);
  if (existing && scope.outcome === "all-own" && existing.outcome !== "all-own") return;
  const stamped: StashReadScope = { ...scope, at: nowMs };
  if (stashReadScopeDiagnostics.has(key) || stashReadScopeDiagnostics.size < STASH_READ_SCOPE_DIAGNOSTICS_MAX) {
    stashReadScopeDiagnostics.set(key, stamped);
    return;
  }
  // Insert-order eviction, mirroring every other Stash map in this module.
  const oldest = stashReadScopeDiagnostics.keys().next();
  if (!oldest.done) stashReadScopeDiagnostics.delete(oldest.value);
  stashReadScopeDiagnostics.set(key, stamped);
}

/**
 * Scoped-read record for one (Stash server, project) pair, or null when this process has read nothing
 * for it. Both arguments are required on purpose: an absent discriminator would ask about every
 * project on the server at once, which is the ambiguity this record exists to remove. A drop class
 * returned here may be older than the most recent read for the pair — that is the stickiness above,
 * and `at` is what makes it judgeable.
 */
export function getStashReadScope(baseUrl?: string, discriminator?: string): StashReadScope | null {
  if (!baseUrl || !discriminator) return null;
  return stashReadScopeDiagnostics.get(scopeDiagnosticsKey(baseUrl, discriminator)) ?? null;
}

/*
FNXC:MemoryTestInstrument 2026-12-14-22:30 (RUFU-1349):
The semantic lane's OWN verdict, recorded at the gate that acts on it. Two measured misreadings motivated
this record (RUFU-1313's 18-query A/B and RUFU-1337's follow-up, both 2026-12-04): a single-token query
was counted as the semantic-ON leg because the response could not say whether semantic ran at all, and an
empty `docker logs stash-backend-1` window was read as a broken instrument. The record answers "did the
vector gate let this query through, and what did the lane see" with counts and one closed reason — never
row text — so one probe call replaces the container-log reconstruction.

Deliberately NOT sticky, unlike `StashReadScope`: the scope record is sticky because one turn reports
once; a probe reports per probe, so a stale `attempted: true` surviving a flag flip or a one-token query
would recreate the exact misreading this record exists to remove. Last write wins, unconditionally, and
the dual-lane pair writes twice per probe (scoped first, then the `legacyLane()` twin) so `lane` names
the LAST lane asked.
*/

/** Why the semantic lane did or did not run for this query. Closed set — the route renders it verbatim. */
export const STASH_VECTOR_LANE_REASONS = [
  "attempted",
  "flag-off",
  "empty-query",
  "single-token",
  "capability-cached",
] as const;
export type StashVectorLaneReason = (typeof STASH_VECTOR_LANE_REASONS)[number];

/**
 * What this process last has to say about the semantic lane for one (server, project) pair.
 * Counts, booleans and enum strings only — no snippet, no score, no distance, no file body, because
 * the memory test response that echoes this is reachable without any credential.
 */
export interface StashVectorLaneState {
  /** The `stashVectorSearch` flag exactly as the backend resolved it (strict `=== true`). */
  enabled: boolean;
  /** True only when the gate let the query through to a real semantic-search attempt. */
  attempted: boolean;
  /** The closed verdict for THIS query: why the lane ran, or in one word why it did not. */
  reason: StashVectorLaneReason;
  /** Which lane wrote this record — the scoped lane, or the personal lane (single-lane or twin). */
  lane: "scoped" | "personal";
  /** Rows the lane DELIVERED (0 when it fell through to keyword or was refused). */
  rowCount: number;
  /** Rows the server answered for the semantic query, before the project-scope filter. */
  matchedCount: number;
  /** Answered rows that belong to this project. */
  ownCount: number;
  /** Answered rows dropped because they belong to another project. */
  droppedForeignCount: number;
  /** Answered rows the identity rule could not attribute at all. */
  droppedUnidentifiedCount: number;
  /** The `limit` the caller asked for. */
  limit: number;
  /** Epoch ms of the read that produced the record (the probe's freshness gate reads this). */
  at: number;
}

/** Bound mirrors `STASH_READ_SCOPE_DIAGNOSTICS_MAX`: (server, project) pairs per process are small. */
const STASH_VECTOR_LANE_DIAGNOSTICS_MAX = 64;

const stashVectorLaneDiagnostics = new Map<string, StashVectorLaneState>();

/**
 * Last semantic-lane verdict for one (Stash server, project) pair, or null when this process has run
 * no search through this backend's gate for it (or either half of the key is missing). Both arguments
 * are required on the same reasoning `getStashReadScope` states: an absent discriminator would ask
 * about every project on the server at once.
 */
export function getStashVectorLaneState(baseUrl?: string, discriminator?: string): StashVectorLaneState | null {
  if (!baseUrl || !discriminator) return null;
  return stashVectorLaneDiagnostics.get(scopeDiagnosticsKey(baseUrl, discriminator)) ?? null;
}

/**
 * The run-audit id for a scoped read that had to drop rows. Declared in `@fusion/core`'s closed
 * `RunAuditMutationType` union; like `memory:stash-read-refused` it sits OUTSIDE the curated
 * delivery-pipeline catalogue and is documented as prose in `docs/run-audit.md`.
 */
export const STASH_READ_SCOPE_MUTATION_TYPE: RunAuditMutationType = "memory:stash-read-scope";

/** Same 15-minute floor as the refusal rows: a chat lane recalls every turn, and `all-own` is silent. */
export const STASH_READ_SCOPE_AUDIT_REFRESH_FLOOR_MS = STASH_READ_REFUSAL_AUDIT_REFRESH_FLOOR_MS;

const lastStashReadScopeAuditAt = new Map<string, number>();

/** Test seam: forget the scope dedupe markers so a suite can observe a fresh emission. */
export function __resetStashReadScopeAuditDedupeForTests(): void {
  lastStashReadScopeAuditAt.clear();
}

/**
 * Record that a scoped read dropped rows: at most one audit row and one warn line per
 * (server, project, class) per window, through the FN-9177 bounded core seam.
 *
 * `all-own` writes NOTHING — the same rule RUFU-994 set for `ok`/`no-match`, because a per-turn
 * recall lane would otherwise write a row every turn and bury the drops under routine traffic.
 *
 * Metadata is counts and one fixed class only. Never a URL (a Stash URL can carry credentials in
 * its userinfo, and the audit store is readable by anything with query access), never a dropped
 * row's `id`/`uri` or text, and deliberately no `endpoint`: the counts are taken after the keyword
 * and semantic branches have been scoped, so an endpoint key would claim an attribution we do not
 * have — and RUFU-1008 must not make the two branches answer differently.
 */
export function reportStashReadScope(
  host: StashReadStoreHost | null | undefined,
  baseUrl: string | undefined,
  identity: StashProjectIdentity,
  scope: StashReadScope,
  opts: { nowMs?: number; refreshFloorMs?: number; log?: RunAuditLogger } = {},
): void {
  if (!baseUrl || scope.outcome === "all-own") return;
  const nowMs = opts.nowMs ?? Date.now();
  const floorMs = opts.refreshFloorMs ?? STASH_READ_SCOPE_AUDIT_REFRESH_FLOOR_MS;
  const log: RunAuditLogger = opts.log ?? stashReadAuditLog;
  try {
    const dedupeKey = scopeDiagnosticsKey(baseUrl, identity.discriminator) + "\u0000" + scope.outcome;
    const lastAt = lastStashReadScopeAuditAt.get(dedupeKey);
    if (lastAt !== undefined && lastAt + floorMs > nowMs) return;
    if (lastStashReadScopeAuditAt.size >= 256) lastStashReadScopeAuditAt.clear();
    lastStashReadScopeAuditAt.set(dedupeKey, nowMs);
    log.warn(
      `[memory] stash read scope outcome=${scope.outcome} own=${scope.ownCount} droppedForeign=${scope.droppedForeignCount} droppedUnidentified=${scope.droppedUnidentifiedCount}`,
    );
    void emitBoundedRunAudit(
      host,
      {
        agentId: STASH_READ_AUDIT_AGENT_ID,
        runId: `${STASH_READ_SCOPE_MUTATION_TYPE}:${scope.outcome}`,
        domain: "database",
        mutationType: STASH_READ_SCOPE_MUTATION_TYPE,
        target: "stash-memory",
        metadata: {
          outcome: scope.outcome,
          matchedCount: scope.matchedCount,
          ownCount: scope.ownCount,
          droppedForeignCount: scope.droppedForeignCount,
          droppedUnidentifiedCount: scope.droppedUnidentifiedCount,
          limit: scope.limit,
        },
      },
      { log },
    );
  } catch {
    // Swallowed on purpose: a diagnostic may never become a lifecycle dependency of the read it
    // describes (FN-9177's contract, restated here for the scope pair).
  }
}

/**
 * The one call a read ENTRY makes after its search has returned: take this root's identity, read the
 * scope record the backend left behind, and report it. It lives here (not in the four entries) so
 * the identity used for the getter is the identity the filter used — two derivations could drift
 * apart and silently stop reporting, the same failure class as RUFU-994's non-resolving key.
 */
export function reportStashReadScopeForRoot(
  host: StashReadStoreHost | null | undefined,
  baseUrl: string | undefined,
  rootDir: string,
  opts: { nowMs?: number; refreshFloorMs?: number; log?: RunAuditLogger } = {},
): void {
  if (!baseUrl) return;
  const identity = stashProjectIdentityFor(rootDir);
  const scope = getStashReadScope(baseUrl, identity.discriminator);
  if (scope) reportStashReadScope(host, baseUrl, identity, scope, opts);
}

/**
 * The transport's rejection message is `Stash returned <status>: <body>` for a non-2xx answer and
 * `Invalid JSON response (<status>): <body>` for an unparseable 2xx. Both shapes are parsed for the
 * STATUS DIGIT ONLY — the body segment is never read into a code, a log line, or an audit row.
 */
function parseStashTransportStatus(err: unknown): number | null {
  if (typeof err !== "object" || err === null) return null;
  const msg = (err as { message?: unknown }).message;
  if (typeof msg !== "string") return null;
  const m = /^Stash returned (\d{3}):/.exec(msg);
  return m ? Number(m[1]) : null;
}

/**
 * RUFU-1160: the error codes that mean "the bound expired", read off `(err as {code?}).code` only.
 * A membership test, so a rejection carrying no `code` cannot reach the `timeout` arm this way.
 * `ETIMEDOUT` is the socket-level timeout; the other two are what node's own HTTP layer raises when a
 * connection or its socket times out before a response. Every member names a waited-too-long cause.
 */
export const STASH_TRANSPORT_TIMEOUT_ERROR_CODES = [
  "ETIMEDOUT",
  "ERR_SOCKET_CONNECTION_TIMEOUT",
  "ESOCKETTIMEDOUT",
] as const;

/**
 * RUFU-1160: the error codes that mean "nothing answered the connection", read off
 * `(err as {code?}).code` only.
 *
 * FNXC:StashTransportFailureCodes 2026-12-01-16:54 (RUFU-1160):
 * The list is deliberately tight, and each omission is a reason:
 * - `ECONNRESET` / `EPIPE` prove a connection EXISTED and was severed - that is neither "we waited too
 *   long" nor "nothing is listening", so they belong to the residual.
 * - `ECONNABORTED` accompanies a destroyed request (what OUR bound does to itself) and would fight the
 *   `timeout` arm for the same event.
 * A code joins this list only with a named reason that nothing else can already mean.
 */
export const STASH_TRANSPORT_CONNECTION_ERROR_CODES = [
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
] as const;

function transportErrorCode(err: unknown): string | null {
  if (typeof err !== "object" || err === null) return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

/**
 * Map a transport rejection onto the closed code set, without retaining any of its text.
 *
 * FNXC:StashTransportFailureCodes 2026-12-01-16:54 (RUFU-1160):
 * THE FORBIDDEN MAPPING, stated so nobody re-authors it: an absence of evidence is not evidence of a
 * dead server. Before this card every status-less rejection resolved to `unreachable`, which read as
 * "nothing is listening at this address" - so one word covered two OPPOSITE repairs (fix the URL vs
 * fix the bound) and 78 refusals across three projects could not say which knob to turn.
 *
 * The ladder's own rule is that each arm names only a cause its own evidence proves:
 * 1. status digits present        -> the server answered; name the status class.
 * 2. the transport's marked unparseable 2xx -> it answered, the body is unusable.
 * 3. this transport's bound class, or a timeout `code` -> we waited and it answered late.
 * 4. a connection-establishment `code` that is PRESENT -> nothing answered.
 * 5. everything else              -> `unreachable`: failed below the status layer, cause NOT attributable.
 *
 * `no-connection` is therefore unreachable-by-absence: arm 4 is a membership test over a fixed
 * allowlist, so a rejection that carries no `code` cannot reach it. The shipped case that proves why
 * this matters: an empty-body 2xx resolves `null`, `fetchKeywordRows` read `resp.results` off that
 * `null`, and the resulting status-less, code-less `TypeError` reached this function for a server that
 * had replied 200 - a message-or-absence-driven mapping would have sent the operator to fix a URL.
 * (That shape no longer reaches here: both readers now raise the malformed-marked answer. Case E of
 * the RUFU-1160 suite keeps it as a classifier-level witness anyway, because the residual must not
 * start guessing again if a future reader forgets its guard.)
 *
 * Neither new arm may be chosen from message text. The pre-existing `malformed` identification by the
 * transport's own `Invalid JSON response` prefix stays as written: it is the transport naming its own
 * failure, not a third party's sentence.
 */
export function classifyStashTransportFailure(err: unknown, options?: { scopeSent?: boolean }): StashReadOutcomeCode {
  const status = parseStashTransportStatus(err);
  /*
  FNXC:StashProjectScope 2026-12-03-15:42 (RUFU-1154):
  Checked before the `refused-auth` arm and ONLY when a scope header went out: the same 403 means "your key
  is not good" unscoped and "your key is fine, this workspace is not yours" scoped, and those two sentences
  name different repairs. Callers that sent no scope are unaffected, byte for byte.
  */
  if (status === 403 && options?.scopeSent === true) return "refused-scope";
  if (status === 401 || status === 403) return "refused-auth";
  if (status === 404 || status === 405 || status === 501 || status === 503) return "refused-capability";
  if (status !== null) return "rejected-request";
  const msg = typeof err === "object" && err !== null ? (err as { message?: unknown }).message : undefined;
  // A 2xx whose body would not parse is a shape problem, not a connectivity one.
  if (typeof msg === "string" && msg.startsWith("Invalid JSON response")) return "malformed";
  if (err instanceof StashRequestTimeoutError) return "timeout";
  const code = transportErrorCode(err);
  if (code !== null) {
    if ((STASH_TRANSPORT_TIMEOUT_ERROR_CODES as readonly string[]).includes(code)) return "timeout";
    if ((STASH_TRANSPORT_CONNECTION_ERROR_CODES as readonly string[]).includes(code)) return "no-connection";
  }
  // Residual: names no physical cause. Do not move anything up into the arms above from here.
  return "unreachable";
}

/**
 * RUFU-1160: the malformed-marked rejection raised when an ANSWERED data-lane page carries no usable
 * result list. The message deliberately begins with the transport's own `Invalid JSON response` marker
 * so it reaches the classifier's PRE-EXISTING malformed arm - no new arm, and nothing new for a
 * message-text match to be fooled by. It carries no body, no URL, and no key.
 */
export const STASH_UNUSABLE_PAGE_MESSAGE = "Invalid JSON response (2xx): the answer carried no usable result list";

/*
FNXC:StashTransportFailureCodes 2026-12-01-16:54 (RUFU-1160):
The single shape reader for the two DATA lanes (keyword, recency). This is the seam the mapping defect
lived on: the transport resolves `null` for an empty 2xx body, and `resp.results` on that `null` threw a
`TypeError` with no status, no `code`, and no malformed marker - so a server that had REPLIED 200 was
recorded as a transport failure, and under a cause-by-absence mapping as "nothing is listening".

The answer mirrors what `vectorSearchHits()` already shipped for the semantic lane: an array (even an
empty one) is an answer with zero rows and stays `no-match`; anything else is a bad ANSWER, reported
through the malformed arm. It is NOT `resp?.results ?? []`: optional chaining here would launder a
broken answer into "nothing is stored", which is exactly the RUFU-1152 prohibition.

The contract the helpers keep is the one their docstrings already state - "throws like the transport
seam it wraps; the caller classifies" - so the caller's catch still owns the endpoint id it records.
`exists()` deliberately does NOT use this: a body-less answer there is `no-match`, because that surface
asks only "did the server answer at all" and is a probe, not a data surface.
*/
function stashAnsweredPageItems(resp: StashSearchResponse | null | undefined): StashSearchResultItem[] {
  const items = resp?.results ?? resp?.events;
  if (!Array.isArray(items)) throw new Error(STASH_UNUSABLE_PAGE_MESSAGE);
  return items.filter((it): it is StashSearchResultItem => Boolean(it) && typeof it === "object");
}

/*
FNXC:StashIsolation 2026-11-19-13:41 (RUFU-1008):
The block that used to sit on `projectDiscriminatorFor` below claimed Stash enforces cross-project
isolation at the SQL level and that the discriminator is "only a provenance/grep-ability tag". That
held for ONE dimension only: Stash scopes by `owner_user_id`, so every project of one operator is a
single read domain and nothing on the server separates them. Measured on the live server
2026-11-19: an unscoped `GET /api/v1/me/sessions/events/search?q=…&limit=…` returned rows whose
`metadata.discriminator` was `dgx_spark-3346c25997` and `gedapp-b4ee5f7bf6` while the asking Fusion
workspace was `Fusion-c5a69b9f0d`, and the route honours no scope parameter at all — adding
`session_folder_id` or a garbage param returned a byte-identical result id list (RUFU-121's inert
param precedent, re-measured).

So the discriminator IS the read-side isolation mechanism, and Fusion is the only party that can
enforce it: writes stamp it (`write()`/`capture()` metadata), reads demand it back
(`classifyStashReadScope`), and a row that cannot prove it belongs to the asking project is never
returned. The server-side read filter this comment used to credit does not exist.
*/
/**
 * Derive a stable, per-project stash session namespace discriminator.
 */
function projectDiscriminatorFor(rootDir: string | undefined): string {
  if (!rootDir) return "fusion-default";
  const projectName = basename(rootDir) || "project";
  const slug = createHash("sha1").update(rootDir).digest("hex").slice(0, 10);
  return `${projectName}-${slug}`;
}

/*
FNXC:StashReadIdentity 2026-11-19-13:41 (RUFU-1008):
ONE function derives the identity a project claims, and both directions of the Stash seam call it:
`write()`/`capture()` stamp it onto the event, `search()`/`read()` verify every returned row against
it. Before this card the two sides each computed it inline in two places, and only the write side
used its result — which is how a read came to return another workspace's notes.

Two values, because the two write paths stamp identity differently:
- `discriminator` — on every event, in `metadata.discriminator` (both `write()` and `capture()`).
- `sessionId` — the top-level `session_id` `write()` supplies for free-text captures.

`sessionFolderId` is deliberately NOT part of this identity: the folder id is resolved against the
Fusion project id (the cache key is `${baseUrl}::${projectId}`) which no read entry holds, and the
probe measured 2026-11-19 that neither search route returns `session_folder_id` on its response
items at all, so a folder match branch could never fire. Carrying an always-absent field would
pretend a third mechanism exists.
*/
export interface StashProjectIdentity {
  /** `metadata.discriminator` value this project's writes stamp. */
  readonly discriminator: string;
  /** Top-level `session_id` value `write()` stamps for free-text captures. */
  readonly sessionId: string;
}

/** The `session_id` a free-text `write()` derives from a root (shared by write and read). */
function stashSessionIdFor(rootDir: string | undefined): string {
  const d = projectDiscriminatorFor(rootDir) || "fusion";
  return `fusion-${d}`.slice(0, 64);
}

/** The identity this project claims against Stash — the ONE source for the write and read sides. */
export function stashProjectIdentityFor(rootDir: string): StashProjectIdentity {
  return {
    discriminator: projectDiscriminatorFor(rootDir),
    sessionId: stashSessionIdFor(rootDir),
  };
}

/*
FNXC:StashReadScope 2026-11-19-13:41 (RUFU-1008):
Stash partitions its store by OWNER, and an operator with several Fusion projects has exactly one
owner. The read route carries no scope filter (measured inert 2026-11-19, RUFU-121's precedent), so
the only place project isolation can be enforced is here, on the way in. This is that place.

The rule is exact equality, never a resemblance: a row is ours when its `metadata.discriminator`
equals this root's discriminator, or its top-level `session_id` equals the id `write()` derives from
this root. No prefix, no substring, no normalisation, no case folding — the same rule that would
admit `fusion-task-VLLM-117` beside `fusion-task-RUFU-1008` is the defect being removed, so the
match is deliberately the narrowest thing that still recognises our own rows.

Anything the rule cannot attribute is dropped, including a row whose `metadata` is present but
carries no discriminator (a Stash-internal curator row, for instance). That is a real cost: recall
from a server that stopped returning `metadata` goes EMPTY, and it stays empty. An empty recall that
is counted and reported (`dropped-unidentified`) is the correct answer; a recall widened to keep rows
whose owner is unknown is the leak this card exists to close.
*/

/** What one scoped read found, as a closed three-value class. */
export const STASH_READ_SCOPE_OUTCOMES = [
  "all-own",
  "dropped-foreign",
  "dropped-unidentified",
] as const;
export type StashReadScopeOutcomeCode = (typeof STASH_READ_SCOPE_OUTCOMES)[number];

/** Result of scoping one server answer to one project. */
export interface StashReadScopeClassification {
  /** Surviving rows, in the server's own order (the server already applied `limit`). */
  kept: StashSearchResultItem[];
  ownCount: number;
  foreignCount: number;
  unidentifiedCount: number;
  /**
   * `dropped-foreign` wins when both classes are present: an attributable row belonging to another
   * project is the security-relevant fact, and an operator reading one number must read the worse
   * one, not the incidental one.
   */
  outcome: StashReadScopeOutcomeCode;
}

/** True when a response row carries exactly the identity this project writes with. */
function stashRowIsOwn(item: StashSearchResultItem, identity: StashProjectIdentity): boolean {
  const meta = item.metadata;
  if (meta && typeof meta === "object") {
    const disc = (meta as { discriminator?: unknown }).discriminator;
    if (typeof disc === "string" && disc === identity.discriminator) return true;
  }
  return typeof item.session_id === "string" && item.session_id === identity.sessionId;
}

/** True when the row names a project identity and it is not ours (as opposed to naming none). */
function stashRowIsForeign(item: StashSearchResultItem, identity: StashProjectIdentity): boolean {
  const meta = item.metadata;
  if (!meta || typeof meta !== "object") return false;
  const disc = (meta as { discriminator?: unknown }).discriminator;
  return typeof disc === "string" && disc !== identity.discriminator;
}

/**
 * Split one Stash answer into this project's rows and the rows that must not reach a prompt. Pure:
 * no I/O, no mutation, and the returned order is the server's order unchanged.
 */
export function classifyStashReadScope(
  items: readonly StashSearchResultItem[],
  identity: StashProjectIdentity,
): StashReadScopeClassification {
  const kept: StashSearchResultItem[] = [];
  let foreignCount = 0;
  let unidentifiedCount = 0;
  for (const item of items) {
    if (stashRowIsOwn(item, identity)) {
      kept.push(item);
      continue;
    }
    if (stashRowIsForeign(item, identity)) foreignCount += 1;
    else unidentifiedCount += 1;
  }
  const outcome: StashReadScopeOutcomeCode =
    foreignCount > 0 ? "dropped-foreign" : unidentifiedCount > 0 ? "dropped-unidentified" : "all-own";
  return { kept, ownCount: kept.length, foreignCount, unidentifiedCount, outcome };
}

/*
FNXC:StashReadWindow 2026-11-21-12:36 (RUFU-1146):
RUFU-1008 made every Stash read prove project identity on every returned row, and the price was the
page size: the server applies `limit` over the WHOLE owner-wide store (it has no project filter to
honour), and the client drops what is not ours afterwards, so `limit` stopped being the number of
rows a caller received. Measured on the live server over every scoped read after RUFU-1008 landed
(`project.run_audit_events`, `memory:stash-read-scope`): 116 reads, 839 rows answered, 261 kept (31
percent), 33 reads (28 percent) returned an EMPTY page, and ZERO reads filled the requested limit.
"The project's memory is empty" was mostly this, not an empty store.

The repair is to buy the window before spending it: ask for a wider window, scope, and only then
trim to what the caller asked for. Two bounds make that safe against the server rather than merely
optimistic:
- The window NEVER exceeds what the route validates (`le=200` keyword, `le=100` semantic, verified in
  `backend/routers/memory.py`). Asking for more would trade a short page for a 422, which is a worse
  read, not a wider one.
- A server that refuses the wide window (`rejected-request`) is answered again with the exact
  requested limit, so shipping the wider window can never produce a worse answer than the pre-fix
  shape. Same reasoning as RUFU-126's "the vector path can never make recall worse than the keyword
  baseline".

At most ONE widening request per read, so a read is two HTTP calls and never a paging loop.
*/

/** Stash `/me/sessions/events/search` validates `limit` at `le=200`; above it the route 422s. */
export const STASH_KEYWORD_SEARCH_SERVER_MAX_LIMIT = 200;

/** Stash `/me/sessions/events/semantic-search` validates `limit` at `le=100`. */
export const STASH_SEMANTIC_SEARCH_SERVER_MAX_LIMIT = 100;

/**
 * Stash `GET /me/sessions/events` (the list route) validates `limit` at `le=200`
 * (`backend/routers/memory.py:120` in the pinned deploy `4585c2d24`) — the same ceiling as the
 * keyword route, which is why one window factor serves both without a second constant's arithmetic.
 */
export const STASH_RECENT_EVENTS_SERVER_MAX_LIMIT = 200;

/**
 * How much wider than the page to ask for. From the measurement above the shared-owner own-row rate
 * is 0.31, so a 6x window fills a 10-row page from a store shared by 25 projects without a second
 * call in the common case, and the widening below is what covers the queries the project barely
 * matches at all.
 */
export const STASH_READ_WINDOW_FACTOR = 6;

/**
 * The window to ask the server for so that scoping afterwards can still fill `requested`.
 * Clamped to `serverMax` (the route's own validation ceiling) and never below `requested`.
 */
export function stashReadFetchWindow(requested: number, serverMax: number): number {
  const floor = Math.max(1, requested);
  return Math.min(serverMax, Math.max(floor, floor * STASH_READ_WINDOW_FACTOR));
}

/**
 * Merge a narrow and a wide answer of the SAME query into one list with no row twice, in the
 * server's order (the wide answer is a superset of the narrow one; the merge is defensive, not
 * trusting). A row without any usable identity is kept rather than guessed away, because dropping a
 * row for a missing `id` would reintroduce the loss this merge exists to remove.
 */
export function mergeStashRowsById(
  narrow: readonly StashSearchResultItem[],
  wide: readonly StashSearchResultItem[],
): StashSearchResultItem[] {
  const merged: StashSearchResultItem[] = [];
  const seen = new Set<string>();
  for (const item of [...narrow, ...wide]) {
    const key = stashRowIdentityKey(item);
    if (key === null) {
      merged.push(item);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}

/** Dedup key for one answer row: its event id, else the (session, content) tuple it arrived with. */
function stashRowIdentityKey(item: StashSearchResultItem): string | null {
  if (typeof item.id === "string" && item.id !== "") return `i:${item.id}`;
  if (typeof item.id === "number") return `i:${item.id}`;
  const session = typeof item.session_id === "string" ? item.session_id : null;
  const content = typeof item.content === "string" ? item.content : null;
  if (session === null && content === null) return null;
  return `sc:${session ?? ""}\u0000${content ?? ""}`;
}

/**
 * FNXC:RUFU121QueryNormalization 2026-08-18-19:53:
 * RUFU-121: normalize a raw recall query to a
 * Postgres `websearch_to_tsquery('english')`-safe form. Stash's search
 * pipeline runs the tsquery over the full event text; un-normalized input
 * risks parser errors (unbalanced quotes, exotic characters) or silently
 * wrong tokenization.
 *
 * Algorithm (deterministic, pure):
 * 1. Strip non-ASCII (keep \x20–\x7E only), collapse whitespace runs to one
 *    space, trim.
 * 2. If ANY token is exactly `OR` (case-sensitive): keep ALL word tokens
 *    plus the `OR` tokens in order (pure-punctuation tokens dropped).
 *    Otherwise keep ONLY the first word token (websearch's implicit AND
 *    would over-narrow multi-token user queries).
 * 3. Strip all non-`[A-Za-z0-9]` from each kept token; drop tokens that
 *    become empty.
 * 4. Join with single spaces.
 * 5. Cap at 100 characters on a token boundary (drop trailing tokens;
 *    never truncate mid-token).
 *
 * null/undefined/empty/whitespace-only → "" (caller decides the
 * fail-closed behavior).
 */
export function normalizeStashSearchQuery(raw: string | null | undefined): string {
  if (raw == null) return "";
  const ascii = raw.replace(/[^\x20-\x7E]/g, "");
  const collapsed = ascii.replace(/ +/g, " ").trim();
  if (collapsed === "") return "";
  const tokens = collapsed.split(" ");
  // Step 2: OR-preserving mode keeps word tokens ("OR" is itself a word
  // token); default mode keeps only the first word token.
  const kept = tokens.includes("OR")
    ? tokens.filter((t) => /[A-Za-z0-9]/.test(t))
    : tokens.filter((t) => /[A-Za-z0-9]/.test(t)).slice(0, 1);
  const cleaned = kept.map((t) => t.replace(/[^A-Za-z0-9]/g, "")).filter((t) => t.length > 0);
  // Step 5: 100-char cap on a token boundary — never mid-token.
  let joined = "";
  for (const t of cleaned) {
    const candidate = joined === "" ? t : `${joined} ${t}`;
    if (candidate.length > 100) break;
    joined = candidate;
  }
  return joined;
}

// ── Keyword relevance scoring (RUFU-133) ─────────────────────────────

/**
 * FNXC:RUFU133StashScore 2026-08-25-20:17:
 * RUFU-133: parse a rank/score value arriving untyped (through the
 * response cast) into a usable finite number, or null. Mirrors the RUFU-126
 * vector path's rank-parse pattern: a finite number, OR a non-empty (after
 * trim) string whose Number(...) is finite; null for everything else (NaN,
 * null, undefined, objects, non-numeric strings, empty/whitespace strings).
 */
function parseUsableNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * FNXC:RUFU133StashScore 2026-08-25-20:17:
 * RUFU-133: per-event relevance score for ONE keyword hit — the three-tier
 * comparable 0..1 mapping (contract: docs/memory-plugin-contract.md
 * §3.3.2, D5 companion to RUFU-126):
 * - Tier 1: `score` usable → clamped to [0,1]. Per-item precedence: a
 *   server score beats rank when both are present.
 * - Tier 2: else `rank` usable AND maxRank > 0 → rank / maxRank clamped to
 *   [0,1] (top hit = exactly 1.0). ts_rank is only meaningful relative to
 *   the result set, so `maxRank` is the max usable rank across ALL result
 *   items (computed by the caller before the map).
 * - Tier 3: else the pre-existing positional scores (2.0 first hit, 1.0
 *   rest) — the undeployed-server fallback; a server supplying neither
 *   rank nor score behaves byte-identically to the pre-RUFU-133 mapping.
 * maxRank == 0 (all ranks zero or missing) forces tier 3 — no
 * divide-by-zero. WHY: one 0..1 scale shared with the RUFU-126 vector
 * cosine so the RUFU-120 client-side min-score filter can rank weak
 * keyword hits against weak vector hits with a single threshold.
 * Pure: same inputs → same output; no I/O.
 */
export function stashRelevanceScore(
  item: { rank?: unknown; score?: unknown },
  idx: number,
  maxRank: number,
): number {
  const score = parseUsableNumber(item.score);
  if (score !== null) return Math.min(1, Math.max(0, score));
  const rank = parseUsableNumber(item.rank);
  if (rank !== null && maxRank > 0) return Math.min(1, Math.max(0, rank / maxRank));
  return 2 - Math.min(idx, 1);
}

// ── Stash Memory Backend ─────────────────────────────────────────────

/**
 * Memory backend that delegates read/search/write to the Stash REST API.
 *
 * Capabilities:
 * - `read()`: Searches stash for the current project's most relevant memories
 *   (broad empty query) and returns them as markdown. Fails CLOSED to
 *   {content:"", exists:false}.
 * - `search()`: GET /api/v1/me/sessions/events/search → MemorySearchResult[].
 * - `write()`: POST /api/v1/me/sessions/events/batch (best-effort; never throws).
 * - `read()/get()/exists()`: fail closed on any error (stash down, auth
 *   failure, parse error) — NEVER blocks a run.
 * - `capture()/endSession()`: same write path, best-effort and non-blocking.
 */
/*
FNXC:StashDualReadLane 2026-12-04-16:18 (RUFU-1348):
The wall-clock ceiling for the scoped+legacy read pair, measured from the start of the scoped lane.
The scoped lane may use at most half of it, so the pair cannot exceed one budget where the pre-scope
shape had one request: per-request timeouts bound each ask individually, but nothing bounded the PAIR,
and an unbounded pair is a doubled per-turn recall stall on a scoped deployment.
*/
export const STASH_DUAL_LANE_BUDGET_MS = 4_000;

/**
 * FNXC:StashDualReadLane 2026-12-04-16:18 (RUFU-1348):
 * Identity of one read row across the two lanes. Provisioning can present the same event in both the
 * scoped and the personal store, and a caller that sees it twice reads it as two memories. Whitespace
 * is collapsed and the comparison is bounded so a long snippet cannot make the key the size of the row.
 */
export function stashDualLaneDedupeKey(row: MemorySearchResult): string {
  const snippet = row.snippet.replace(/\s+/g, " ").trim().slice(0, 120);
  return `${row.path}:${row.lineStart}:${snippet}`;
}

export class StashMemoryBackend implements MemoryBackend {
  readonly type = "stash";
  readonly name = "Stash (personal knowledge-base)";
  readonly capabilities: MemoryBackendCapabilities = {
    readable: true,
    writable: true,
    supportsAtomicWrite: false,
    hasConflictResolution: true,
    persistent: true,
  };

  private readonly baseUrl: string;
  private readonly apiKey: string;
  /*
  FNXC:StashProjectScope 2026-12-03-15:42 (RUFU-1154):
  `scopeSendable` is the header value or undefined; `scopeConfigured` is whether the operator ASKED for
  isolation. The pair, not one boolean, is what keeps the two failure directions apart: configured without a
  sendable value must REFUSE the read (a silent fall back to the personal domain would be the fail-open this
  feature exists to close), while unconfigured is simply today's behavior.
  */
  private readonly scopeSendable?: string;
  private readonly scopeConfigured: boolean;

  /*
  FNXC:Rufu126VectorSearch 2026-08-19-10:50:
  RUFU-126 (D3): opt-in vector (semantic) search, default OFF. Enabled by the
  per-project `stashVectorSearch` setting (settings-schema.ts) threaded through
  resolveMemoryBackend. Default-off = zero behavior change until the operator
  enables it (this is a prototype); rejected alternative was automatic
  capability detection (changes default behavior + per-process 404 round-trip
  cost against unpatched servers).
  */
  private readonly vectorSearch: boolean;

  /**
   * FNXC:RUFU121TransportSeam 2026-08-18-19:53:
   * RUFU-121: injectable clock (default Date.now) for the session-folder
   * cache TTL and injectable HTTP transport seam (default: real node:http
   * JSON transport). Tests inject a fake clock + recorder http — no network.
   */
  private readonly now: () => number;
  private readonly client: StashHttpClient;
  /** RUFU-1348: false retires the legacy personal read lane (see `dualLaneActive`). */
  private readonly legacyPersonalLane: boolean;

  constructor(options?: {
    baseUrl?: string;
    apiKey?: string;
    /** RUFU-121: injectable clock for the session-folder cache TTL. */
    now?: () => number;
    /** RUFU-121: injectable HTTP transport seam (recorder fake in tests). */
    httpClient?: StashHttpClient;
    /** RUFU-126: opt-in vector (semantic) search path (default false). */
    vectorSearch?: boolean;
    /**
     * RUFU-1154: the sanctioned per-project Stash scope (`X-Stash-Scope`), a workspace UUID from project
     * settings `stashScopeUserId`. Empty/absent keeps requests byte-identical to the pre-scope shape.
     */
    scopeUserId?: string;
    /**
     * RUFU-1348: the legacy personal-domain read lane. Defaults to enabled and is the ONLY way the
     * pre-scope corpus stays reachable once a scope is configured; `false` retires the lane, which is
     * the operator-owned discharge the card demands of a temporary measure.
     */
    legacyPersonalLane?: boolean;
  }) {
    this.baseUrl = (options?.baseUrl ?? DEFAULT_STASH_URL).replace(/\/+$/, "");
    this.apiKey = options?.apiKey ?? "";
    this.scopeConfigured = typeof options?.scopeUserId === "string" && options.scopeUserId.trim().length > 0;
    this.scopeSendable = stashScopeHeaderValue(options?.scopeUserId);
    this.legacyPersonalLane = options?.legacyPersonalLane !== false;
    this.vectorSearch = options?.vectorSearch === true;
    this.now = options?.now ?? (() => Date.now());
    this.client =
      options?.httpClient ??
      ((path, method, payload) => stashHttpJsonRequest(this.baseUrl, this.apiKey, path, method, payload, this.scopeSendable));
  }

  /**
   * FNXC:StashProjectScope 2026-12-03-15:42 (RUFU-1154):
   * True when the operator configured a scope that cannot be sent (it carries a control character).
   * Reads answered by this refusal record `rejected-request` + `scopeRefusal: "format"` and return empty:
   * an unusable scope is a configuration fault to repair, never a licence to read the personal domain.
   */
  private scopeUnusable(): boolean {
    return this.scopeConfigured && this.scopeSendable === undefined;
  }

  /** Provenance tag stamped on every write — and the identity every read verifies (RUFU-1008). */
  private discriminatorFor(rootDir: string): string {
    return projectDiscriminatorFor(rootDir);
  }

  /**
   * Stable per-project session id for free-text `write()` captures (which have
   * no caller-supplied session id). Stash requires a non-empty top-level
   * session_id; deriving one from the project discriminator keeps write()
   * idempotent per project without colliding across projects.
   */
  private sessionIdFor(rootDir: string): string {
    // RUFU-1008: delegates to the ONE identity derivation the read side verifies against, so the two
    // sides cannot drift (`stashProjectIdentityFor` is that function's public face).
    return stashSessionIdFor(rootDir);
  }

  /**
   * FNXC:RUFU121FolderNaming 2026-08-18-19:53:
   * RUFU-121: resolve (get-or-create) the per-project Stash session folder.
   * Display name `Fusion — <project>` (U+2014 em dash; `Fusion` alone when
   * the name is unavailable); stable machine identity `external_key`
   * `fusion-<projectId>` so project renames never break resolution.
   * Best-effort: any failure or absent id → undefined (capture proceeds
   * folder-less); failures are never cached.
   */
  private async resolveProjectFolderId(projectId: string, projectName?: string): Promise<string | undefined> {
    const cacheKey = `${this.baseUrl}::${projectId}`;
    const now = this.now();
    const cached = stashFolderCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.folderId;
    // FNXC:RUFU121FolderNaming 2026-08-18-19:53: U+2014 em dash between "Fusion" and the project name.
    const trimmedName = projectName?.trim();
    const name = trimmedName ? `Fusion \u2014 ${trimmedName}` : "Fusion";
    try {
      const resp = await this.client("/api/v1/me/session-folders/get-or-create", "POST", {
        name,
        external_key: `fusion-${projectId}`,
        // RUFU-1154: a project's folder is created in a scope or in the personal domain, and a project whose
        // events are scoped but whose folder is not writes to a store its own reads will never open. This
        // call is the split-store hazard the split-store test caught.
      }, this.scopeSendable);
      const rawId = (resp as { id?: unknown } | null)?.id;
      const folderId = typeof rawId === "string" ? rawId : typeof rawId === "number" ? String(rawId) : undefined;
      if (!folderId) return undefined;
      // FNXC:RUFU121FolderCache 2026-08-18-19:53: successes only — never cache failures.
      stashFolderCache.set(cacheKey, { folderId, expiresAt: now + STASH_FOLDER_CACHE_TTL_MS });
      return folderId;
    } catch {
      return undefined;
    }
  }

  // ── read ───────────────────────────────────────────────────────────

  /**
   * Read the most recent stash memories for a project as markdown.
   * A broad read carries no terms, so it travels the recency lane (RUFU-1152); its page is scoped and
   * cleaned like every other answer. Fails CLOSED: any error -> {content:"",exists:false}.
   */
  async read(rootDir: string): Promise<MemoryReadResult> {
    try {
      // RUFU-994 + RUFU-1152: the `read` outcome carries the code the lane actually produced, so a
      // refused request can never be reported to an operator as an empty memory.
      const { rows: results, outcome } = await this.searchWithOutcome(rootDir, { query: "", limit: 10 }, "read");
      if (results.length === 0) {
        this.noteReadOutcome("read", outcome === "ok" ? "no-match" : outcome, 0);
        return { content: "", exists: false, backend: this.type };
      }
      this.noteReadOutcome("read", "ok", results.length);
      const header = `\`\`\`\n[Stash Memory] ${results.length} memories recalled\n\`\`\`\n\n`;
      const body = results
        .map((r) => `### ${r.path}\n${r.snippet}`)
        .join("\n\n---\n\n");
      return { content: header + body, exists: true, backend: this.type };
    } catch (err) {
      // FNXC:StashFailClosed 2026-08-05-16:06:
      // Stash down / auth / parse failure must never throw out of read() — the
      // seam-level getProjectMemory wrapper and buildProactiveMemoryCueBlock
      // depend on empty reads meaning "no memory available", not "backend error".
      // RUFU-994 keeps that contract and records WHY, so "not allowed to look" and
      // "nothing stored" stop being the same answer.
      this.noteReadOutcome("read", this.readFailureCode(err), 0);
      return { content: "", exists: false, backend: this.type };
    }
  }

  // ── write ──────────────────────────────────────────────────────────

  /**
   * Capture a memory event via POST /api/v1/me/sessions/events/batch.
   * Best-effort: never throws. On any failure returns {success:false}.
   *
   * FNXC:RUFU121WriteIdentity 2026-08-18-19:53:
   * RUFU-121: optional trailing identity meta. When it carries a projectId,
   * the event is classified into the per-project session folder
   * (session_folder_id) and metadata gains project/project_name keys — same
   * fail-open contract as capture().
   */
  async write(rootDir: string, content: string, meta?: MemoryWriteIdentity): Promise<MemoryWriteResult> {
    const projectId = meta?.projectId ?? null;
    const projectName = meta?.projectName ?? null;
    // FNXC:RUFU121FolderAssignment 2026-08-18-19:53: best-effort folder
    // resolution — failure/absence proceeds folder-less (backward compat).
    const sessionFolderId = projectId ? await this.resolveProjectFolderId(projectId, projectName ?? undefined) : undefined;
    try {
      await this.batchUpload(this.discriminatorFor(rootDir), [
        {
          event_type: "memory",
          content: content.substring(0, 4000),
          // FNXC:StashEventShape 2026-08-07-10:39: mirror the capture() fix —
          // stash requires top-level agent_name + session_id, so write() must
          // supply stable defaults rather than letting batchUpload fall back.
          agent_name: "fusion",
          session_id: this.sessionIdFor(rootDir),
          ...(sessionFolderId ? { session_folder_id: sessionFolderId } : {}),
          // FNXC:RUFU121MetadataEnrichment 2026-08-18-19:53:
          // RUFU-121 identity enrichment — keys appear only when the value is
          // present (never `undefined` spam).
          metadata: {
            discriminator: this.discriminatorFor(rootDir),
            ...(projectId ? { project: projectId } : {}),
            ...(projectName ? { project_name: projectName } : {}),
          },
        },
      ]);
      return { success: true, backend: this.type };
    } catch {
      return { success: false, backend: this.type };
    }
  }

  /**
   * Publish one memory FILE's derived index rows (`event_type: "memory_index"`).
   *
   * FNXC:StashMemoryIndex 2026-12-06-01:55 (operator invariant, `docs/memory-backend-integration.md` §8.2):
   * Files under `.fusion/memory/` stay the only writable store and Stash holds a derived, disposable index
   * over them. This is the transport half of that: it takes rows the caller already built and split to the
   * 4000-character event ceiling, and it never reads, rewrites, or decides anything about the files. The
   * caller (engine) owns section boundaries because the curator's parser lives in engine and core may not
   * import engine — the same circularity `setCreateFnAgent` exists for.
   *
   * Four facts read off the Stash server source (`/home/schindler/git/stash/backend`, tip 48f177971) shape
   * this method, and each one is a reason a plausible alternative is wrong:
   *
   * 1. **No delete lever exists for these rows, so publish is append-only and currency is read-side.**
   *    `push_events_batch` inserts into `history_events` only (`services/memory_service.py:344`) — it creates
   *    no `sessions` row — while the only session delete routes take a UUID row id
   *    (`routers/sessions.py:457`, `session_row_id: UUID`, soft delete; `/purge` needs the trash state).
   *    A `fusion-mem:…` label is therefore unaddressable by any delete route, which is why the caller keeps a
   *    manifest of live section hashes and filters at read time instead of deleting.
   * 2. **`"memory_index"` must not be a title event type.** `_TITLE_EVENT_TYPES = {user_message, user_prompt,
   *    prompt, assistant_message, session_end}` (`routers/memory.py:25`); any event of one of those types
   *    carrying a `session_id` enqueues `generate_session_title` and a `first_day_curator_tick` PER DISTINCT
   *    SESSION (`routers/memory.py:74-81`). Publishing 147 per-file sessions under such a type would enqueue
   *    147 title jobs and wake Stash's own curator over Fusion's memory corpus — the second-curator collision
   *    §8.2 forbids. A distinct type keeps the write path curator-silent and lets the read side prefer index
   *    rows over the older free-text captures.
   * 3. **The search route filters on nothing but `q` and `limit` ≤ 200** (`routers/memory.py:147-152`), so the
   *    read side cannot ask the server for "this file" or "index rows only". Superseded generations stay
   *    inside the server's ranking window and compete with live ones on near-identical text, so the reader
   *    must over-fetch and drop anything the manifest does not name as live. That is why the caller publishes
   *    only section hashes it has never published: growth is bounded by actual edits, not by rebuilds.
   * 4. **A batch whose events assert two different users for one session is refused whole**
   *    (`services/memory_service.py:386` `reject_cross_user_sessions`). This method sends no `user_id`, so one
   *    file's events assert one identity consistently; the reason it must stay that way is that the refusal is
   *    the whole batch, so a mixed batch would silently drop the file's whole index.
   *
   * Contract mirrors `write()`: never throws. `{status:"indexed"}` means the server accepted every chunk, and
   * is the ONLY answer that entitles the caller to mark section hashes as sent; `{status:"rejected"}` and
   * `{status:"unavailable"}` mean the manifest must keep saying those sections are unpublished.
   */
  async indexMemoryFileSections(
    rootDir: string,
    sections: readonly StashMemoryIndexSection[],
    meta?: MemoryWriteIdentity,
  ): Promise<StashMemoryIndexPublishResult> {
    if (sections.length === 0) return { status: "indexed", eventCount: 0 };
    if (this.scopeUnusable()) return { status: "rejected", failureCode: "scope-unusable" };
    const discriminator = this.discriminatorFor(rootDir);
    const projectId = meta?.projectId ?? null;
    const projectName = meta?.projectName ?? null;
    /*
    FNXC:StashFolderScope 2026-12-06-02:55: the folder a memory row lives in decides WHICH curator passes can
    read it. `_folder_event_scope` (`stash/backend/services/curation_service.py:1757`) is an `EXISTS` over
    `sessions` by `session_id`, and `push_events_batch` DOES build those rows -- `_upsert_sessions_for_events`
    (`stash/backend/services/memory_service.py:373`, body :455-500) upserts one per distinct `session_id` and
    reads `session_folder_id` off the event (:481) into `upsert_session(session_folder_id=...)` (:497). This
    corrects the sentence committed an hour ago claiming the batch path creates no sessions row: it was read off
    the INSERT at :344 alone, one function short. So placement in the project's folder is ONE field on this
    call, and without it every index row lands in the Default folder -- the same shape `write()` avoided since
    RUFU-121 (:1712). Same fail-open contract as `write()` and `capture()`: an unresolved folder proceeds
    folder-less, it never refuses the publish.
    */
    const sessionFolderId = projectId ? await this.resolveProjectFolderId(projectId, projectName ?? undefined) : undefined;
    const events: StashEvent[] = sections.map((section) => ({
      event_type: STASH_MEMORY_INDEX_EVENT_TYPE,
      content: section.content,
      // Stash rejects an event without both top-level fields with 422 (StashEventShape above).
      agent_name: "fusion",
      session_id: section.sessionId,
      ...(sessionFolderId ? { session_folder_id: sessionFolderId } : {}),
      metadata: {
        // The identity every read verifies (RUFU-1008) — without it these rows are invisible to this project.
        discriminator,
        ...(projectId ? { project: projectId } : {}),
        ...(projectName ? { project_name: projectName } : {}),
        source_path: section.sourcePath,
        heading: section.heading,
        line_start: section.lineStart,
        line_end: section.lineEnd,
        content_sha256: section.contentSha256,
        file_sha256: section.fileSha256,
        tier: section.tier,
      },
    }));
    let published = 0;
    for (let offset = 0; offset < events.length; offset += STASH_MEMORY_INDEX_BATCH_LIMIT) {
      const chunk = events.slice(offset, offset + STASH_MEMORY_INDEX_BATCH_LIMIT);
      try {
        await this.batchUpload(discriminator, chunk);
      } catch (err) {
        return { status: "rejected", failureCode: this.readFailureCode(err) };
      }
      published += chunk.length;
    }
    return { status: "indexed", eventCount: published };
  }

  /**
   * Search inside the Stash session folder this project owns, so an answer is narrowed by server-measured
   * placement rather than only by the writer's tag. See the FNXC block on `STASH_FOLDER_SESSION_PAGE_LIMIT`.
   *
   * FNXC:StashFolderScope 2026-12-06-03:20 (operator requirement): three requests, in this order -- folder by
   * `external_key`, sessions of that folder, then the ordinary keyword search whose items are intersected with
   * the folder's session set. Fail-closed at every step: an unresolved folder REFUSES the answer (it does not
   * degrade to the unscoped lane, because the caller asked for a scope and an unscoped answer would silently
   * widen it), and a row without a `session_id` is dropped rather than trusted.
   */
  async searchWithinProjectFolder(
    rootDir: string,
    options: { query: string; projectId: string; projectName?: string; limit?: number },
  ): Promise<StashFolderSearchResult> {
    const query = options.query.trim();
    if (query === "") return { status: "refused", failureCode: "empty-query" };
    if (this.scopeUnusable()) return { status: "refused", failureCode: "scope-unusable" };
    const externalKey = `fusion-${options.projectId}`;
    let folderId: string | undefined;
    let sessionSet: { sessionIds: Set<string>; truncated: boolean } | undefined;
    try {
      folderId = await this.resolveFolderIdByExternalKey(externalKey);
      if (!folderId) {
        this.noteReadOutcome("keyword-search", "refused-scope", 0);
        return { status: "refused", failureCode: "folder-unresolved" };
      }
      sessionSet = await this.listFolderSessionIds(folderId);
    } catch (err) {
      return { status: "unavailable", failureCode: this.readFailureCode(err) };
    }
    const base = {
      folderId,
      sessionCount: sessionSet.sessionIds.size,
      sessionsTruncated: sessionSet.truncated,
    };
    // An empty folder is not an empty answer to the query: nothing was asked, so say which of the two it is.
    if (sessionSet.sessionIds.size === 0) return { status: "no-match", rows: [], ...base, searched: false };
    const { rows, outcome } = await this.searchWithOutcome(rootDir, {
      query,
      limit: options.limit,
      folderSessionIds: sessionSet.sessionIds,
    });
    if (rows.length === 0) return { status: "no-match", rows: [], ...base, searched: outcome !== "rejected-request" };
    return { status: "matched", rows, ...base };
  }

  /**
   * Resolve a project's folder WITHOUT creating it: a read path must not have a write as a side effect. The
   * list route is unpaginated and carries `external_key` (`routers/session_folders.py:123`,
   * `services/session_folder_service.py:26`), so the machine key `fusion-<projectId>` is matched client-side.
   * Successes are cached under the same TTL as the get-or-create path; failures are not, and never are.
   */
  private async resolveFolderIdByExternalKey(externalKey: string): Promise<string | undefined> {
    const cacheKey = `${this.baseUrl}::key::${externalKey}`;
    const now = this.now();
    const cached = stashFolderCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.folderId;
    const resp = (await this.client("/api/v1/me/session-folders", "GET", undefined, this.scopeSendable)) as
      | { folders?: unknown }
      | null;
    const folders = resp?.folders;
    if (!Array.isArray(folders)) return undefined;
    for (const folder of folders) {
      if (!folder || typeof folder !== "object") continue;
      const row = folder as Record<string, unknown>;
      if (row.external_key !== externalKey) continue;
      const id = typeof row.id === "string" ? row.id : typeof row.id === "number" ? String(row.id) : undefined;
      if (!id) continue;
      stashFolderCache.set(cacheKey, { folderId: id, expiresAt: now + STASH_FOLDER_CACHE_TTL_MS });
      return id;
    }
    return undefined;
  }

  /** The session ids one folder holds, asked of the server in SQL (`GET /me/sessions?folder_id=`), paged to a
   *  bound. `truncated` is honest about the bound: a folder-scoped answer over 600 sessions does not exist. */
  private async listFolderSessionIds(
    folderId: string,
  ): Promise<{ sessionIds: Set<string>; truncated: boolean }> {
    const sessionIds = new Set<string>();
    let truncated = false;
    for (let offset = 0; offset < STASH_FOLDER_SESSION_MAX_ROWS; offset += STASH_FOLDER_SESSION_PAGE_LIMIT) {
      const resp = (await this.client(
        `/api/v1/me/sessions?folder_id=${encodeURIComponent(folderId)}&limit=${STASH_FOLDER_SESSION_PAGE_LIMIT}&offset=${offset}`,
        "GET",
        undefined,
        this.scopeSendable,
      )) as { sessions?: unknown; has_more?: unknown } | null;
      const page = resp?.sessions;
      if (!Array.isArray(page)) break;
      for (const item of page) {
        if (!item || typeof item !== "object") continue;
        const sessionId = (item as Record<string, unknown>).session_id;
        if (typeof sessionId === "string" && sessionId !== "") sessionIds.add(sessionId);
      }
      if (resp?.has_more !== true) break;
      if (page.length < STASH_FOLDER_SESSION_PAGE_LIMIT) break;
      truncated = offset + STASH_FOLDER_SESSION_PAGE_LIMIT >= STASH_FOLDER_SESSION_MAX_ROWS;
    }
    return { sessionIds, truncated };
  }

  // ── wiki read ───────────────────────────────────────────────────

  /**
   * Search the wiki the Stash curators WRITE (`GET /api/v1/me/pages/search`), not the raw events Fusion
   * publishes.
   *
   * FNXC:StashWikiRead 2026-12-06-02:35 (operator direction, `docs/memory-backend-integration.md` §8.10):
   * "začni vyhľadávať vo wiki, ktorú tvoria stash kuratori, nie v surových dátach". Reading the Stash source
   * says this lane is a different corpus from `search()`, reachable by a different door, and it answers a
   * different question:
   *
   * - The curators write `pages` (`services/scoped_curation_service.py:660`, `files_tree_service.py:713`) from
   *   a feed over `history_events` (`services/curation_service.py:2217`). Published index rows ARE feed-eligible
   *   for the owner's own wiki: `_feed_conditions` filters only curator-run sessions and owner
   *   (`services/curation_service.py:1775-1809`, `_CURATOR_FEED_ELIGIBILITY` at :1674), so no event-type
   *   allowlist excludes `memory_index`. Folder-scoped passes require a `sessions` row carrying that folder
   *   (`_folder_event_scope`, :1757), and the batch push DOES create sessions rows with a per-event
   *   `session_folder_id` (`services/memory_service.py:373`, :481, :497) — so reaching a folder-scoped curator
   *   is one field on the publish call (see `indexMemoryFileSections` above), not a missing server feature.
   * - `/me/vfs/wiki-search` is NOT this door: it needs a developer workspace and an end-user identity
   *   (`routers/vfs.py:103-116`, 400 "Indexed wiki search requires a developer workspace") and gates shared
   *   pages on a privacy-review row. `/me/pages/search` searches the owner's own pages under `X-Stash-Scope`
   *   (`routers/files_tree.py:965-975`), which is the shape Fusion already sends.
   * - Its answer carries the whole page body (`files_tree_service.py:1735` selects `content_markdown`), so the
   *   lane needs a ceiling: `STASH_WIKI_PAGE_CHAR_CAP` truncates WITH a flag, because silent truncation is the
   *   §8.1 defect this cutover exists to stop repeating.
   *
   * What a wiki hit is NOT: it is not a memory file coordinate. `pages` rows carry no path and no line numbers,
   * so they must never be handed to `fn_memory_get`'s path/line contract — that is the pathless-row defect
   * RUFU-996 exists for. This method therefore returns its own hit type instead of `MemorySearchResult`, and
   * merging wiki hits into an injected recall page is a later, explicit decision. The server itself calls its
   * own answer candidates, not evidence: the VFS sibling's response ships `coverage`: "Ranked wiki candidates
   * only; files, transcripts and connected sources are not searched."
   *
   * Fails closed and never throws. The refusal vocabulary is this lane's own and is deliberately outside the
   * RUFU-1152 read-outcome registry (`StashReadEndpoint`): extending that closed enum is a documented
   * follow-up, and a wiki refusal must not be recorded as a memory read, because then "the wiki is empty"
   * would pollute the counts that answer "is durable memory missing?".
   */
  async searchWikiPages(
    rootDir: string,
    options: { query: string; limit?: number; folderId?: string; projectId?: string },
  ): Promise<StashWikiSearchResult> {
    const query = options.query.trim();
    if (query === "") return { status: "rejected", failureCode: "empty-query" };
    if (this.scopeUnusable()) return { status: "rejected", failureCode: "scope-unusable" };
    const limit = Math.min(Math.max(Math.floor(options.limit ?? STASH_WIKI_DEFAULT_LIMIT), 1), STASH_WIKI_MAX_LIMIT);
    /*
    FNXC:StashFolderScope 2026-12-06-02:55: the folder narrows HERE, in the client, because no server door
    narrows it. `/me/pages/search` declares exactly `q` and `limit` (`stash/backend/routers/files_tree.py:965`),
    and a folder param on a Stash search route is not merely absent but PROVABLY INERT: measured 2026-11-19 that
    `session_folder_id` and a garbage param both returned a byte-identical id list on the events route (:1159-1165,
    RUFU-121's inert-param precedent). So a `folderId` that arrives must be applied after the answer, which means
    over-fetching -- otherwise `limit` is spent on other folders' pages and this folder's best hit never reaches
    the window. The multiplier is 4 and the ceiling is the server's own 100; when a folder holds more than that
    share of the ranked set, a filtered answer is short, and `filteredOutCount` says so rather than reading as an
    empty wiki.
    What this tag IS NOT: an isolation boundary. A page's `folder_id` is the destination folder the curator was
    run against -- `INSERT INTO pages (owner_user_id, folder_id, ...)` binds `self.destination`
    (`stash/backend/services/scoped_curation_service.py:660-670`) and destinations are shaped as
    `workspaces.external_wiki_folder_id` / `end_users.wiki_folder_id` (:304, :455-472, :744-778), not as Fusion
    projects. The boundary stays `owner_user_id` under `X-Stash-Scope`; this filter narrows within one owner.
    */
    let folderId = options.folderId?.trim() || undefined;
    /*
    FNXC:StashWikiAttribution 2026-12-07-01:20 (operator decision "zapojit hned" for the wiki consumer):
    A recall answer that quotes another project's curator page AS project memory is the RUFU-1008 class
    wearing a new hat: Stash partitions by OWNER, and an operator with several Fusion projects has one
    owner, so an owner-wide page search returns every project's pages. `searchWithinProjectFolder` already
    refuses to answer unscoped when a scope was asked; the wiki lane now does the same thing through the
    same read-only door (`resolveFolderIdByExternalKey`, a GET -- never the write lane's
    `get-or-create`, which would let a search create a folder).
    An unresolved folder REFUSES the search rather than widening it, and the refusal is a named code the
    renderer can say out loud: `folder-unresolved` means the curator has never filed anything under this
    project's key, which is a different sentence from "the wiki holds nothing about this question".
    A caller that omits `projectId` keeps the pre-existing owner-wide answer; the agent-facing lane never
    omits it, which is why the default is a documented hazard rather than a recommendation.
    */
    if (!folderId && options.projectId) {
      try {
        folderId = await this.resolveFolderIdByExternalKey(`fusion-${options.projectId}`);
      } catch {
        return { status: "unavailable", failureCode: "folder-lookup-threw" };
      }
      if (!folderId) return { status: "rejected", failureCode: "folder-unresolved" };
    }
    const askLimit = folderId ? Math.min(STASH_WIKI_MAX_LIMIT, Math.max(limit * 4, limit)) : limit;
    const path = `/api/v1/me/pages/search?q=${encodeURIComponent(query)}&limit=${askLimit}`;
    let resp: unknown;
    try {
      resp = await this.client(path, "GET", undefined, this.scopeSendable);
    } catch (err) {
      return { status: "unavailable", failureCode: this.readFailureCode(err) };
    }
    const items = (resp as { pages?: unknown } | null)?.pages;
    // A body without a `pages` array is a broken ANSWER, never "the wiki holds nothing" (RUFU-1152's rule).
    if (!Array.isArray(items)) return { status: "rejected", failureCode: "malformed-answer" };
    const pages: StashWikiPageHit[] = [];
    let filteredOutCount = 0;
    for (const item of items) {
      const hit = toWikiPageHit(item);
      if (!hit) continue;
      if (folderId && hit.folderId !== folderId) {
        filteredOutCount++;
        continue;
      }
      pages.push(hit);
    }
    // Truncated to the requested limit AFTER filtering: `limit` is what the caller asked to see.
    const shown = pages.slice(0, limit);
    filteredOutCount += pages.length - shown.length;
    if (shown.length === 0) return { status: "no-match", filteredOutCount };
    return { status: "matched", pages: shown, filteredOutCount };
  }

  // ── get ────────────────────────────────────────────────────────────

  /**
   * Not file-path oriented — fails closed to an empty result without throwing.
   */
  async get(_rootDir: string, options: MemoryGetOptions): Promise<MemoryGetResult> {
    return {
      path: options.path,
      content: "",
      startLine: 1,
      endLine: 1,
      totalLines: 0,
      backend: this.type,
    };
  }

  // ── search ─────────────────────────────────────────────────────────

  /**
   * Search stash events via GET /api/v1/me/sessions/events/search.
   * Maps each result to a MemorySearchResult. Fails CLOSED to [] on any error.
   *
   * FNXC:StashReadScope 2026-11-19-13:41 (RUFU-1008): every row the server answers with is verified
   * against this root's identity before it is returned — see `scopeItemsToProject()`. A row that
   * cannot prove it was written by this project is dropped and counted, so a Stash account shared by
   * several Fusion projects can no longer deliver one project's notes into another's prompt.
   *
   * FNXC:Rufu126VectorSearch 2026-08-19-10:50:
   * RUFU-126: vector-first / fallback invariant (decisions D1–D5, see
   * docs/research/stash-vector-search-evaluation.md):
   * - D1: the vector path is a SEPARATE endpoint (GET
   *   /api/v1/me/sessions/events/semantic-search), not a mode=vector param —
   *   FastAPI silently ignores undeclared params, so an unpatched server
   *   would return keyword results mislabeled as vector; a new path 404s
   *   cleanly and matches Stash's /me/pages/semantic-search precedent.
   * - D2: applies only to MULTI-word queries (≥2 whitespace-separated tokens
   *   in the trimmed raw query); single-word queries stay keyword-only
   *   (exact-token FTS is the best single-token baseline).
   * - Fallback (load-bearing): on ANY vector failure — network error/timeout,
   *   non-2xx, malformed body, or an EMPTY vector result list — control falls
   *   through to the RUFU-121 keyword path BYTE-IDENTICAL below (normalized
   *   q, legacy empty-query URL, limit cap, fail-closed []). The vector path
   *   can therefore never make recall worse than the keyword baseline.
   * - D3: negative-capability cache (per-process, baseUrl-keyed, TTL 1h)
   *   suppresses the vector attempt after definitive 404/405/501/503 —
   *   never after 422/500 or network errors.
   * - D5: vector score = response `rank` (= cosine similarity, 0..1); the
   *   keyword path no longer keeps positional 2/1 when the server supplies
   *   rank/score — see FNXC:RUFU133StashScore (positional is the residual
   *   fallback for undeployed servers only). Missing/non-finite rank → 1.0.
   */
  async search(rootDir: string, options: MemorySearchOptions): Promise<MemorySearchResult[]> {
    return (await this.searchWithOutcome(rootDir, options)).rows;
  }

  /**
   * FNXC:StashProjectScope 2026-12-03-15:42 (RUFU-1154):
   * The read choke point already had one job — every read reaches the caller through here — and the scope
   * refusal hangs on it for that reason. An un-sendable configured scope answers empty and records the
   * refusal rather than issuing an unscoped request: `no-match` would be a lie (the server was never asked)
   * and a personal-domain answer would be the fail-open fallback STAS-494 rules out.
   */
  private scopeRefusedRead(endpoint: StashReadEndpoint): boolean {
    if (!this.scopeUnusable()) return false;
    this.noteReadOutcome(endpoint, "rejected-request", 0);
    return true;
  }

  /*
  FNXC:StashBroadRecallRoute 2026-11-21-14:28 (RUFU-1152):
  The read lane with one seam that reports its own verdict. `search()` cannot tell a caller whether an
  empty result means "the server answered and found nothing" or "the server refused the request", and
  `read()` used to paper over that by recording `no-match` for both after the fact — so a refused broad
  read looked like an empty memory in the very outcome the dashboard and the audit show. Passing the
  surface's own endpoint id down here makes the lane that ran also the lane that is recorded, once,
  with the code the transport actually produced.
  */
  /*
  FNXC:StashDualReadLane 2026-12-04-16:18 (RUFU-1348):
  A project whose scope was switched on keeps its WHOLE pre-scope corpus in the personal domain: every
  row there hangs on one owner uuid, and the scoped route cannot see it. Reading only the scoped lane
  therefore answers "nothing was ever stored" for a corpus of millions of rows, which is the exact class
  RUFU-1008 forbids. This seam asks both lanes and composes one answer, and it is placed here — on the
  one read path `read()`, `search()`, per-turn recall and the UI surfaces share — rather than in each
  caller, because a lane one surface forgets is a silent memory loss, not a visible bug.

  Three rules the composition obeys:
  - The scoped lane runs FIRST and a scope refusal is hard. On `refused-scope` (403, a membership
    provisioning bug) or `rejected-request` (a scope value the server will not accept) nothing further is
    asked: a header-less request issued *because the scoped request failed* is the fallback STAS-494
    forbids, even though it happens to be the lane this card otherwise adds.
  - The lanes are serial, not parallel, for the same reason: a parallel twin would send the personal
    request before the refusal was known, and a discarded request to the personal domain after a 403 is
    the same act wearing a different name. The cost is honest and bounded — 1 request becomes 2, and the
    pair is capped by `STASH_DUAL_LANE_BUDGET_MS`.
  - Scoped rows lead, legacy rows fill what is left, deduplicated by
    {@link stashDualLaneDedupeKey}. The page never grows past the caller's limit, so adding a lane cannot
    change how much memory reaches a prompt.

  Each lane records its own read outcome (the twin reports `scopeIsolation: "discriminator"` because it
  genuinely has no scope), so an operator can see which lane contributed. With no scope configured this
  method is the single-lane path byte-for-byte and sends no second request.
  */
  private async searchWithOutcome(
    rootDir: string,
    options: MemorySearchOptions,
    endpointOverride?: StashReadEndpoint,
  ): Promise<{ rows: MemorySearchResult[]; outcome: StashReadOutcomeCode; count: number }> {
    const startedAt = this.now();
    const scoped = await this.singleLaneSearch(rootDir, options, endpointOverride);
    if (!this.dualLaneActive()) return scoped;
    if (scoped.outcome === "refused-scope" || scoped.outcome === "rejected-request") return scoped;
    if (this.now() - startedAt > STASH_DUAL_LANE_BUDGET_MS / 2) return scoped;
    const legacy = await this.legacyLane().singleLaneSearch(rootDir, options, endpointOverride);
    if (legacy.rows.length === 0) return scoped;
    const limit = Math.max(1, Math.min(options.limit ?? 5, 20));
    const seen = new Set(scoped.rows.map(stashDualLaneDedupeKey));
    const rows = [...scoped.rows, ...legacy.rows.filter((row) => !seen.has(stashDualLaneDedupeKey(row)))].slice(
      0,
      limit,
    );
    return {
      rows,
      outcome: scoped.rows.length > 0 ? scoped.outcome : legacy.outcome,
      count: rows.length,
    };
  }

  /**
   * FNXC:StashDualReadLane 2026-12-04-16:18 (RUFU-1348):
   * The legacy lane is active only where a scope actually rides the request. With no scope there is one
   * store and one lane; with an unsendable scope nothing is asked at all (RUFU-1154 refuses first).
   */
  private dualLaneActive(): boolean {
    return this.legacyPersonalLane && this.scopeConfigured && this.scopeSendable !== undefined;
  }

  /**
   * FNXC:StashDualReadLane 2026-12-04-16:18 (RUFU-1348):
   * The same backend over the same transport with the scope header absent. It is constructed with no
   * `scopeUserId`, so `dualLaneActive()` is false inside it and the twin cannot recurse.
   */
  private legacyLane(): StashMemoryBackend {
    return new StashMemoryBackend({
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      now: this.now,
      vectorSearch: this.vectorSearch,
      httpClient: (path, method, payload) => this.client(path, method, payload, undefined),
    });
  }

  /*
  Renamed by RUFU-1348 from `searchWithOutcome`: the method that ran one lane now runs one lane inside
  the two-lane reader above. Its own contract is unchanged in every other respect.
  */
  private async singleLaneSearch(
    rootDir: string,
    options: MemorySearchOptions,
    endpointOverride?: StashReadEndpoint,
  ): Promise<{ rows: MemorySearchResult[]; outcome: StashReadOutcomeCode; count: number }> {
    /*
    FNXC:StashProjectScope 2026-12-03-15:42 (RUFU-1154):
    Refused before any request leaves. An un-sendable configured scope answers empty with a recorded
    `rejected-request` + `scopeRefusal: "format"`; reporting `no-match` would claim the server was asked, and
    asking without the header would answer from the personal domain — the fallback STAS-494 forbids.
    */
    if (this.scopeRefusedRead(endpointOverride ?? "read")) {
      return { rows: [], outcome: "rejected-request", count: 0 };
    }
    const req = options.query || "";
    const limit = Math.max(1, Math.min(options.limit ?? 5, 20));
    // ── RUFU-126 vector-first branch (D1/D2/D3) ──
    // Multi-word raw queries only; suppressed while a definitive
    // no-vector response is cached for this baseUrl. null → fall through;
    // the keyword path below is byte-identical (RUFU-121).
    const rawTrimmed = req.trim();
    /*
    FNXC:MemoryTestInstrument 2026-12-14-22:30 (RUFU-1349):
    The four conjuncts the vector gate reads are computed ONCE here and drive both the branch and the
    record written from them, so the answer can never disagree with the branch that ran (the
    single-derivation rule `stashProjectIdentityFor` states for identity). `attempted` is the only
    reason that reaches `vectorSearchHits`; every other reason reports zeros, because the lane made no
    semantic request and has nothing to count. Last write wins, unconditionally: a record written by
    an earlier probe or a concurrent agent recall must never survive as this read's verdict.
    */
    const vectorReason = this.vectorLaneReasonFor(rawTrimmed);
    if (vectorReason === "attempted") {
      const vectorHits = await this.vectorSearchHits(rawTrimmed, limit, rootDir);
      // A lane that fell through to keyword still reports its own counts: what the semantic search
      // matched and what the scope filter dropped is the operator's question even when the page
      // below it answers.
      this.recordVectorLaneState(rootDir, {
        reason: "attempted",
        rowCount: vectorHits.rows?.length ?? 0,
        matchedCount: vectorHits.matchedCount,
        ownCount: vectorHits.ownCount,
        droppedForeignCount: vectorHits.droppedForeignCount,
        droppedUnidentifiedCount: vectorHits.droppedUnidentifiedCount,
        limit,
      });
      if (vectorHits.rows) return { rows: vectorHits.rows, outcome: "ok" as const, count: vectorHits.rows.length };
    } else {
      this.recordVectorLaneState(rootDir, {
        reason: vectorReason,
        rowCount: 0,
        matchedCount: 0,
        ownCount: 0,
        droppedForeignCount: 0,
        droppedUnidentifiedCount: 0,
        limit,
      });
    }
    /*
    FNXC:RUFU121TopicRemoval 2026-08-18-19:53:
    RUFU-121: removes the inert `&topic=` query param. Stash's search_events
    route (backend/routers/memory.py) accepts only q+limit and has no topic
    filter (verified 2026-08-18 against /home/schindler/git/stash); the param
    was always dropped server-side. MemorySearchOptions.topic stays for the
    other backends. Stash topic-like recall scoping uses the structured
    queryStashEvents() filters.

    URL contract (load-bearing):
    - empty/whitespace raw query → RECENCY ROUTE `GET /me/sessions/events?limit=<window>&order=desc`.
      It used to be the keyword route with `q=` preserved byte-identical, and that shape can never be
      answered: `search_events` declares `q: str = Query(..., min_length=1)`
      (`backend/routers/memory.py:146`, pinned deploy `4585c2d24`), so an empty `q` is a 422 before any
      query runs. `read()` and `exists()` were the only senders of that shape, which is why broad recall
      was dead rather than merely narrow (RUFU-1152).
    - non-empty raw query → `q=` + normalizeStashSearchQuery(raw) (Postgres
      websearch_to_tsquery('english')-safe); a query that normalizes to ""
      returns [] with NO HTTP call (Stash 422s empty q).
    */
    /*
    FNXC:StashBroadRecallRoute 2026-11-21-14:28 (RUFU-1152): which route a request belongs to is
    decided by whether the caller supplied terms, so the outcome attribution is decided at the same
    point — every exit of this method, including the ones that send no request, records the lane it ran.
    */
    const laneEndpoint: StashReadEndpoint = req.trim().length === 0 ? "recent-events" : "keyword-search";
    const readEndpoint = endpointOverride ?? laneEndpoint;
    let q = req;
    if (req.trim().length > 0) {
      const normalized = normalizeStashSearchQuery(req);
      // RUFU-994: this state sends no request at all, so it records `no-match` — the same
      // "nothing found" answer a 2xx-with-zero-results gives, and never a refusal code.
      if (normalized === "") {
        this.noteReadOutcome(readEndpoint, "no-match", 0);
        return { rows: [], outcome: "no-match" as const, count: 0 };
      }
      q = normalized;
    }
    /*
    FNXC:StashBroadRecallRoute 2026-11-21-14:28 (RUFU-1152):
    A query with no terms is not a keyword query, and the keyword route says so (`q` has
    `min_length=1`). It now asks the list route for the newest events instead, which is what
    "no terms" means: recency, not relevance. RUFU-1146's carve-out for this shape ("deliberately not
    widened, its URL is a byte-identical contract") died with the shape — a frozen URL that a
    spec-correct route 422s is not a contract, it is a dead request. The recency lane buys the SAME
    window because the store it reads is just as owner-wide: scoping afterwards drops other projects'
    newest events, and an unwindowed 10-row broad recall would answer "this project remembers 3
    things" from a store holding hundreds.

    FNXC:StashReadWindow 2026-11-21-12:36 (RUFU-1146):
    The window is bought before it is spent (see the block at `stashReadFetchWindow`).
    */
    const isRecencyLane = req.trim().length === 0;
    const fetchWindow = isRecencyLane
      ? stashReadFetchWindow(limit, STASH_RECENT_EVENTS_SERVER_MAX_LIMIT)
      : stashReadFetchWindow(limit, STASH_KEYWORD_SEARCH_SERVER_MAX_LIMIT);
    const fetchPage = (windowLimit: number) =>
      isRecencyLane ? this.fetchRecentEventRows(windowLimit) : this.fetchKeywordRows(q, windowLimit);
    try {
      /*
      FNXC:StashReadWindow 2026-11-21-12:36 (RUFU-1146):
      A server that refuses the WIDE window as a REQUEST (400/422 validation of `limit`, i.e. a
      deployed route narrower than the one this window was sized against) still answers the
      exact-limit one, and the pre-fix shape is exactly that request. Only those two statuses
      downgrade the window: a 5xx, a timeout, or an auth refusal is not a window problem, and
      silently re-asking those would be a retry this card never promised.
      */
      let items: StashSearchResultItem[];
      try {
        items = await fetchPage(fetchWindow);
      } catch (err) {
        const refusedStatus = parseStashTransportStatus(err);
        if (fetchWindow === limit || (refusedStatus !== 400 && refusedStatus !== 422)) throw err;
        this.noteReadOutcome(readEndpoint, "rejected-request", 0);
        items = await fetchPage(limit);
      }
      if (
        fetchWindow > limit
        // Only a window the server FILLED can hide more rows: an answer shorter than the window is
        // the store being exhausted for this query, which no wider request can change.
        && items.length >= fetchWindow
        && classifyStashReadScope(items, stashProjectIdentityFor(rootDir)).kept.length < limit
        && fetchWindow < (isRecencyLane ? STASH_RECENT_EVENTS_SERVER_MAX_LIMIT : STASH_KEYWORD_SEARCH_SERVER_MAX_LIMIT)
      ) {
        /*
        FNXC:StashReadWindow 2026-11-21-12:36 (RUFU-1146):
        The page came back shorter than what was asked for while the window still had headroom AND the
        server filled the window we asked for, so the shortness is the owner-wide store, not an empty
        project. Widen ONCE to the route's own ceiling. A failing widening is swallowed: the rows
        already in hand are a strictly better answer than no answer, and one refused request may not
        discard them.
        */
        try {
          items = mergeStashRowsById(
            items,
            await fetchPage(
              isRecencyLane ? STASH_RECENT_EVENTS_SERVER_MAX_LIMIT : STASH_KEYWORD_SEARCH_SERVER_MAX_LIMIT,
            ),
          );
        } catch {
          // Keep the narrow window's answer; the scoped record below still reports what was measured.
        }
      }
      // One scoped read, one record: `matchedCount` is the whole window the server answered.
      const scoped = this.scopeItemsToProject(items, rootDir, limit);
      /*
      FNXC:StashResultHygiene 2026-11-21-12:56 (RUFU-1088):
      Hygiene runs on the FAR side of scoping and BEFORE the slice. Scope first, because a hygiene pass
      over another project's rows would spend the page on rows we are forbidden to read. Slice last, and
      inside the pass, because the per-session cap has to choose across sessions: trimming first is what
      let one session (`fusion-task-SANE-367`) occupy 9 of 10 slots while six other sessions that were in
      the answer contributed nothing. A page shortened by this is the honest answer, recorded as
      `no-match` when it empties and never padded back up.
      */
      /*
      FNXC:StashFolderScope 2026-12-06-03:20 (operator requirement): when the caller named the project's
      folder, keep only items whose session the SERVER placed in that folder. It sits after
      `scopeItemsToProject` because the writer's tag is still the first door (a row that cannot prove the
      project must not be examined at all), and before hygiene because the per-session cap has to choose
      across the sessions that survive, not across the ones already excluded. A row with no `session_id` is
      dropped, never trusted: an unattributable row is exactly what this narrowing exists to exclude.
      */
      const folderGated = options.folderSessionIds
        ? scoped.kept.filter(
            (item) => typeof item.session_id === "string" && options.folderSessionIds!.has(item.session_id),
          )
        : scoped.kept;
      const filtered = hygieneStashItems(folderGated, limit);
      // FNXC:RUFU133StashScore 2026-08-25-20:17:
      // RUFU-133: maxRank = the max usable rank across ALL surviving items
      // (0 when none), computed BEFORE the map — ts_rank is only meaningful
      // relative to the whole result set, and maxRank == 0 forces the
      // positional fallback (no divide-by-zero). See stashRelevanceScore for
      // the three-tier 0..1 mapping (D5 companion; contract in
      // docs/memory-plugin-contract.md §3.3.2).
      const maxRank = filtered.reduce((max, it) => {
        const r = parseUsableNumber(it.rank);
        return r !== null && r > max ? r : max;
      }, 0);
      /*
      FNXC:StashResultHygiene 2026-11-21-12:56 (RUFU-1088):
      The number a row carries is checked for honesty before it is delivered. `stashRelevanceScore` runs
      EXACTLY as RUFU-133 specified — unchanged arithmetic, unchanged magnitudes — and `labelStashRanking`
      then looks at the finished page: if every row on it carries the same number, that number is the
      constant our deployed Stash image sends (measured: 10 rows, `0.18558138608932495` identical to the
      last digit) and it is labelled for what it is rather than presented as relevance. A non-degenerate
      page gets no field at all, so existing consumers see byte-identical result objects.
      */
      const ranked = labelStashRanking(
        filtered,
        filtered.map((it, idx) => stashRelevanceScore(it, idx, maxRank)),
      );
      // RUFU-994: `no-match` (an answered query with nothing found) is recorded as its own outcome.
      // RUFU-1088: the count is taken from the FINAL page, so `resultCount` is what a caller received —
      // a page hygiene emptied records `no-match` rather than the raw hit count.
      const outcome: StashReadOutcomeCode = filtered.length > 0 ? "ok" : "no-match";
      this.noteReadOutcome(readEndpoint, outcome, filtered.length);
      const rows = filtered.map((it, idx) => ({
        path: it.session_id ? `stash://session/${it.session_id}` : `stash://event/${it.id ?? idx}`,
        lineStart: 1,
        lineEnd: 1,
        // FNXC:MemoryExcerptMarker 2026-12-17-21:01 (RUFU-822): delivery site - the 500-char cap
        // is unchanged, but the cut now announces the omitted count and the retrieval path.
        snippet: clampMemoryExcerpt(it.snippet ?? it.content ?? "", 500).text,
        score: ranked[idx]!.score,
        backend: this.type,
        ...(ranked[idx]!.rankingSource ? { rankingSource: ranked[idx]!.rankingSource } : {}),
      }));
      return { rows, outcome, count: rows.length };
    } catch (err) {
      // FNXC:StashFailClosed 2026-08-05-16:06:
      // stash down -> [] -> LCM cue "" -> run proceeds. Never throws.
      // RUFU-994: the swallowed cause is now recorded (see STASH_READ_OUTCOME_CODES).
      const code = this.readFailureCode(err);
      this.noteReadOutcome(readEndpoint, code, 0);
      return { rows: [], outcome: code, count: 0 };
    }
  }

  /*
  FNXC:StashReadWindow 2026-11-21-12:36 (RUFU-1146):
  One keyword request over the documented URL contract (`q` = the already-normalized query, `limit` =
  the window). Throws like the transport seam it wraps: the CALLER decides whether a refusal is
  fail-closed or degradable, because the two differ by window, not by error class.
  */
  /*
  FNXC:StashBroadRecallRoute 2026-11-21-14:28 (RUFU-1152):
  The only Stash route that answers a request with no `q`. `order=desc` is explicit rather than left to
  the route default so the recency direction is part of OUR contract and cannot change under us when the
  server changes a default. Throws like the transport seam it wraps; the caller classifies.
  */
  private async fetchRecentEventRows(windowLimit: number): Promise<StashSearchResultItem[]> {
    const resp = await this.httpRequest<StashSearchResponse | null>(
      `/api/v1/me/sessions/events?limit=${windowLimit}&order=desc`,
      "GET",
    );
    return stashAnsweredPageItems(resp);
  }

  private async fetchKeywordRows(q: string, windowLimit: number): Promise<StashSearchResultItem[]> {
    const resp = await this.httpRequest<StashSearchResponse | null>(
      `/api/v1/me/sessions/events/search?q=${encodeURIComponent(q)}&limit=${windowLimit}`,
      "GET",
    );
    return stashAnsweredPageItems(resp);
  }

  /**
   * RUFU-126 (D3): false while a definitive no-vector OR refused-auth response is cached for this
   * baseUrl and its TTL has not expired. Suppression covers the semantic ATTEMPT only; the keyword
   * path is never gated here.
   */
  private vectorSearchAvailable(): boolean {
    const entry = stashVectorNegativeCache.get(this.baseUrl);
    return !entry || entry.expiresAt <= this.now();
  }

  /*
  FNXC:MemoryTestInstrument 2026-12-14-22:30 (RUFU-1349):
  The gate's verdict as one closed word, computed from the SAME conjuncts the vector `if` in
  `singleLaneSearch` reads — this helper is not a second opinion about the gate, it IS the gate's
  condition expressed as a vocabulary, so the recorded reason and the taken branch cannot diverge.
  Order matters and mirrors the conjunct order: flag, then query shape, then capability cache.
  */
  private vectorLaneReasonFor(rawTrimmed: string): StashVectorLaneReason {
    if (!this.vectorSearch) return "flag-off";
    if (rawTrimmed.length === 0) return "empty-query";
    if (rawTrimmed.split(/\s+/).length < 2) return "single-token";
    if (!this.vectorSearchAvailable()) return "capability-cached";
    return "attempted";
  }

  /*
  FNXC:MemoryTestInstrument 2026-12-14-22:30 (RUFU-1349):
  THE single writer of the semantic-lane record, called at the vector gate. Keyed by the same
  (baseUrl, discriminator) pair as the scope record and bounded the same way. Unconditional
  last-write-wins — see the module block at `StashVectorLaneState` for why this record is deliberately
  NOT sticky. The dual-lane twin (RUFU-1348) runs the same gate on the same pair and overwrites this
  record with `lane: "personal"`, which is what makes the answer name the LAST lane asked.
  */
  private recordVectorLaneState(
    rootDir: string,
    args: {
      reason: StashVectorLaneReason;
      rowCount: number;
      matchedCount: number;
      ownCount: number;
      droppedForeignCount: number;
      droppedUnidentifiedCount: number;
      limit: number;
    },
  ): void {
    const identity = stashProjectIdentityFor(rootDir);
    // A root with no discriminator has no queryable key; writing one would park an unanswerable row.
    if (!identity.discriminator) return;
    const key = scopeDiagnosticsKey(this.baseUrl, identity.discriminator);
    const stamped: StashVectorLaneState = {
      enabled: this.vectorSearch,
      attempted: args.reason === "attempted",
      reason: args.reason,
      lane: this.dualLaneActive() ? "scoped" : "personal",
      rowCount: args.rowCount,
      matchedCount: args.matchedCount,
      ownCount: args.ownCount,
      droppedForeignCount: args.droppedForeignCount,
      droppedUnidentifiedCount: args.droppedUnidentifiedCount,
      limit: args.limit,
      at: this.now(),
    };
    if (stashVectorLaneDiagnostics.has(key) || stashVectorLaneDiagnostics.size < STASH_VECTOR_LANE_DIAGNOSTICS_MAX) {
      stashVectorLaneDiagnostics.set(key, stamped);
      return;
    }
    // Insert-order eviction, mirroring every other Stash map in this module.
    const oldest = stashVectorLaneDiagnostics.keys().next();
    if (!oldest.done) stashVectorLaneDiagnostics.delete(oldest.value);
    stashVectorLaneDiagnostics.set(key, stamped);
  }

  /*
  FNXC:Rufu126VectorSearch 2026-08-19-10:50:
  RUFU-126 (D1): one semantic-search attempt. Returns mapped hits on 2xx with
  a non-empty results array; null on ANY other outcome (network error/timeout,
  non-2xx, malformed body, empty list) so the caller falls through to the
  keyword path. Definitive no-vector statuses {404, 405, 501, 503} and — since
  RUFU-994 — auth refusals {401, 403} are negatively cached per baseUrl (TTL 1h);
  422/500 and network errors are never cached (transient/malformed — retry next
  call). The raw trimmed query is sent UN-normalized (the embedder tokenizes on its
  own), capped at 200 chars.

  FNXC:MemoryTestInstrument 2026-12-14-22:30 (RUFU-1349):
  The attempt now also hands its lane counts back alongside `rows` (the RUFU-927 out-param reasoning:
  `MemorySearchResult[]` is the shape every caller destructures, so the counts ride beside the rows,
  not inside them). A non-array or empty answer reports zeros with `rowCount: 0`; a refusal (the catch
  arm) reports zeros too — the read-outcome record below already names WHY, and this record must never
  invent a number the server did not answer.
  */
  private async vectorSearchHits(
    rawQuery: string,
    limit: number,
    rootDir: string,
  ): Promise<{
    rows: MemorySearchResult[] | null;
    matchedCount: number;
    ownCount: number;
    droppedForeignCount: number;
    droppedUnidentifiedCount: number;
  }> {
    const zeroCounts = { matchedCount: 0, ownCount: 0, droppedForeignCount: 0, droppedUnidentifiedCount: 0 };
    const q = rawQuery.slice(0, 200);
    // FNXC:StashReadWindow 2026-11-21-12:36 (RUFU-1146): same window-before-scope repair as the
    // keyword route, bounded by THIS route's own validated ceiling. No widening ladder here: an
    // answer the scoping empties already falls through to the keyword path below, which widens.
    const windowLimit = stashReadFetchWindow(limit, STASH_SEMANTIC_SEARCH_SERVER_MAX_LIMIT);
    try {
      const resp = await this.httpRequest<StashSearchResponse>(
        `/api/v1/me/sessions/events/semantic-search?q=${encodeURIComponent(q)}&limit=${windowLimit}`,
        "GET",
      );
      const items = resp?.results ?? resp?.events;
      if (!Array.isArray(items) || items.length === 0) {
        // Empty list → keyword fallback. RUFU-994: the vector lane records ITS OWN endpoint,
        // so a semantic-search refusal is never attributed to the keyword route.
        this.noteReadOutcome("semantic-search", Array.isArray(items) ? "no-match" : "malformed", 0);
        return { rows: null, ...zeroCounts };
      }
      const scoped = this.scopeItemsToProject(
        items.filter((it): it is StashSearchResultItem => Boolean(it) && typeof it === "object"),
        rootDir,
        limit,
      );
      // FNXC:StashResultHygiene 2026-11-21-12:56 (RUFU-1088): same hygiene pass as the keyword route,
      // with THIS lane's text order (`content` first) so a row is judged on the text it would deliver.
      /*
      FNXC:MemoryExcerptMarker 2026-12-17-21:01 (RUFU-822):
      This cut stays UNMARKED on purpose: it is the hygiene probe's ranking input, not a delivery.
      The probe judges a row on the memory text it would deliver; appending the omission marker
      (boilerplate, not memory content) to the probe input would let the marker itself participate
      in the junk judgment. The delivered rows below carry the marker.
      */
      const own = hygieneStashItems(
        scoped.kept,
        limit,
        (it) => (it.content ?? it.snippet ?? "").substring(0, 500),
      );
      const hits = own
        .map((it, idx) => {
          // D5: vector rank = similarity (0..1); missing/null/non-finite → 1.0.
          // FNXC:RUFU133StashScore 2026-08-25-20:17: typed `unknown` (the
          // runtime value arrives untyped through the response cast, same as
          // the keyword path) — behavior identical to before.
          const rawRank: unknown = it.rank;
          const rank =
            typeof rawRank === "number"
              ? rawRank
              : typeof rawRank === "string" && rawRank.trim() !== ""
                ? Number(rawRank)
                : NaN;
          return { item: it, idx, rawScore: Number.isFinite(rank) ? rank : 1.0 };
        });
      /*
      FNXC:StashResultHygiene 2026-11-21-12:56 (RUFU-1088):
      The cosine similarity is a real signal when it VARIES. When every row on the page carries the same
      number — which is what "missing rank → 1.0" produces for a whole page, and what a server returning
      a constant similarity produces too — the page has no ordering information in it, and saying so is
      cheaper than letting a consumer rank on it.
      */
      const ranked = labelStashRanking(own, hits.map((h) => h.rawScore));
      const rows = hits.map((h, i) => ({
        path: h.item.session_id
          ? `stash://session/${h.item.session_id}`
          : `stash://event/${h.item.id ?? h.idx}`,
        lineStart: 1,
        lineEnd: 1,
        // FNXC:MemoryExcerptMarker 2026-12-17-21:01 (RUFU-822): delivery site - same cap,
        // self-announcing cut.
        snippet: clampMemoryExcerpt(h.item.content ?? h.item.snippet ?? "", 500).text,
        score: ranked[i]!.score,
        backend: this.type,
        ...(ranked[i]!.rankingSource ? { rankingSource: ranked[i]!.rankingSource } : {}),
      })) as MemorySearchResult[];
      // RUFU-994: an answered semantic hit records the semantic endpoint as healthy. RUFU-1088: the
      // count is the delivered page, after hygiene.
      this.noteReadOutcome("semantic-search", rows.length > 0 ? "ok" : "no-match", rows.length);
      return {
        rows: rows.length > 0 ? rows : null,
        matchedCount: scoped.matchedCount,
        ownCount: scoped.ownCount,
        droppedForeignCount: scoped.droppedForeignCount,
        droppedUnidentifiedCount: scoped.droppedUnidentifiedCount,
      };
    } catch (err) {
      this.noteReadOutcome("semantic-search", this.readFailureCode(err), 0);
      const status = this.stashErrorStatus(err);
      // An unresolved key arrives here as the server's 401 too, so this one set covers both halves;
      // the recorded CODE above stays `key-unresolved`, which is what keeps our own misconfiguration
      // distinguishable from a refusal of a key Stash actually received (RUFU-994 Step 5).
      if (status !== null && STASH_VECTOR_NEGATIVE_STATUSES.has(status)) {
        stashVectorNegativeCache.set(this.baseUrl, {
          expiresAt: this.now() + STASH_VECTOR_NEGATIVE_CACHE_TTL_MS,
        });
      }
      return { rows: null, ...zeroCounts };
    }
  }

  /**
   * RUFU-126: parse the `Stash returned <code>: ...` status out of the
   * transport seam's rejection message; null for any other error shape.
   */
  private stashErrorStatus(err: unknown): number | null {
    return parseStashTransportStatus(err);
  }

  /*
  FNXC:StashReadAuth 2026-11-12-19:34 (RUFU-994):
  One record per read attempt, written at every site that used to swallow a refusal. The record
  NEVER changes what the caller receives — `search()` still returns [] and `read()` still returns
  empty content — it only answers the question those catches made unanswerable: was this empty
  because nothing is stored, or because the request was refused?

  A backend holding no credential records `key-unresolved` rather than `refused-auth` even though
  the server's answer is the same 401: the cause is our configuration, not Stash rejecting a key it
  received, and collapsing the two would send the operator to the wrong knob.
  */
  private noteReadOutcome(
    endpoint: StashReadEndpoint,
    code: StashReadOutcomeCode,
    resultCount: number,
  ): void {
    recordStashReadOutcome(
      this.baseUrl,
      {
        code, endpoint, keyResolved: this.apiKey !== "", resultCount,
        scopeIsolation: this.scopeConfigured ? "scope" : "discriminator",
        /*
        FNXC:StashProjectScope 2026-12-03-15:42 (RUFU-1154):
        The scope facts are DERIVED from the code plus the backend's own state, never carried as a second
        opinion: a 403 that the classifier already called `refused-scope` is a membership refusal, and a
        `rejected-request` on a request that carried a scope can only be the value being refused (STAS-494
        gives a non-UUID a 400). Two sources for one fact is how a record starts disagreeing with itself.
        */
        ...(code === "refused-scope" ? { scopeRefusal: "forbidden" as const }
          : code === "rejected-request" && this.scopeConfigured ? { scopeRefusal: "format" as const }
            : {}),
      },
      this.now(),
    );
  }

  /*
  FNXC:StashReadScope 2026-11-19-13:41 (RUFU-1008):
  THE read-side choke point. Both search branches pass their raw server rows through here and nothing
  reaches a caller without it: the keyword branch of `search()`, and `vectorSearchHits()` — whose
  hits used to `return` straight out of `search()` and would otherwise have bypassed any filter placed
  on the keyword route (a vector-first bypass is exactly why one shared call, not one shared line,
  is the invariant). `read()` needs no separate filter because it calls `search()`.

  What it does NOT do: filter by folder or session. Measured 2026-11-19 against the live server, the route
  ignores undeclared params, so a param would advertise an enforcement that does not exist — and STAS-494
  section 5 refutes folder filtering as a tenancy boundary outright (an omittable filter is fail-open).
  Server-side isolation, when the operator configures it, is the single sanctioned `X-Stash-Scope` header
  sent by the transport seam (RUFU-1154), not a parameter and not this function. What happens here is the
  client-side discriminator check, which stays as the fallback for an unscoped deployment.

  Every scoped read reaches this record, `all-own` included, because the operator surfaces must
  distinguish "this project has nothing" from "rows arrived and were dropped" — an absent record is
  the first question they would have to ask. `all-own` never displaces an existing drop class (see
  `recordStashReadScope`): a two-lane reader reports once, after its second search, and a clean second
  search must not erase what the first one returned.
  */
  private scopeItemsToProject(
    items: StashSearchResultItem[],
    rootDir: string,
    limit: number,
  ): {
    kept: StashSearchResultItem[];
    matchedCount: number;
    ownCount: number;
    droppedForeignCount: number;
    droppedUnidentifiedCount: number;
  } {
    const identity = stashProjectIdentityFor(rootDir);
    const classification = classifyStashReadScope(items, identity);
    recordStashReadScope(
      this.baseUrl,
      identity.discriminator,
      {
        outcome: classification.outcome,
        matchedCount: items.length,
        ownCount: classification.ownCount,
        droppedForeignCount: classification.foreignCount,
        droppedUnidentifiedCount: classification.unidentifiedCount,
        limit,
      },
      this.now(),
    );
    /*
    FNXC:MemoryTestInstrument 2026-12-14-22:30 (RUFU-1349):
    The classification's counts are handed back alongside the kept rows — the SAME values this method
    already wrote to `recordStashReadScope`, so the semantic-lane record and the scope record cannot
    disagree about one read. The kept-rows value and the audit write above are byte-identical to the
    pre-RUFU-1349 shape; this only stops discarding numbers the method already computed.
    */
    return {
      kept: classification.kept,
      matchedCount: items.length,
      ownCount: classification.ownCount,
      droppedForeignCount: classification.foreignCount,
      droppedUnidentifiedCount: classification.unidentifiedCount,
    };
  }

  /** Classify a read failure, attributing a credential-less attempt to us, not to the server. */
  private readFailureCode(err: unknown): StashReadOutcomeCode {
    if (this.apiKey === "") return "key-unresolved";
    return classifyStashTransportFailure(err, { scopeSent: this.scopeSendable !== undefined });
  }

  // ── exists ─────────────────────────────────────────────────────────

  /**
   * Probe stash reachability. Never throws — returns false on any error
   * (stash down means "no memory here", consistent with fail-closed).
   *
   * FNXC:StashReadScope 2026-11-19-13:41 (RUFU-1008): deliberately NOT scoped.
   * It asks "did the server answer at all"; it is an auth/reachability probe, not a data surface, and
   * its `true` must never be read as "this project has memories". It therefore contributes nothing to
   * the scope counters — counting it would put a number on a request that never inspects an owner.
   *
   * FNXC:StashBroadRecallRoute 2026-11-21-14:28 (RUFU-1152): it used to probe
   * `/events/search?q=&limit=1`, and the pinned route declares `q` with `min_length=1`, so the probe
   * was answered 422 by a healthy server and reported "no memory here". Every consumer that treats
   * false as absent (ensureMemoryFileWithBackend re-seeding, the health surface) was acting on that
   * 422. The recency route answers a no-`q` request, so the probe now measures reachability again.
   */
  async exists(_rootDir: string): Promise<boolean> {
    // RUFU-1154: the probe asks the same server the reads ask, so an unusable scope answers "unreachable"
    // here too, through the same recorded refusal rather than an unscoped probe.
    if (this.scopeRefusedRead("exists")) return false;
    try {
      const resp = await this.httpRequest<StashSearchResponse>(
        "/api/v1/me/sessions/events?limit=1&order=desc",
        "GET",
      );
      const reachable = resp !== null && resp !== undefined;
      // RUFU-994: the probe answers "could we reach the server at all", which a 401 said no to
      // for a reason the caller could not see. `no-match` = answered but carried no body.
      this.noteReadOutcome("exists", reachable ? "ok" : "no-match", reachable ? 1 : 0);
      return reachable;
    } catch (err) {
      this.noteReadOutcome("exists", this.readFailureCode(err), 0);
      return false;
    }
  }

  // ── Capture seam (WRITE side) ──────────────────────────────────────

  /**
   * Capture a session chunk as events. Modeled on the optional capture seam.
   * Deterministic, non-LLM, best-effort: never throws, never blocks a run.
   *
   * FNXC:StashCaptureIdempotency 2026-08-05-16:06:
   * push_events_batch is idempotent via tuple upsert (replace=false semantics),
   * so re-capturing the same (session, content) tuple is a no-op. A session_id
   * namespace `fusion-<taskId>-<sessionHash>` never collides with the stash
   * pi-plugin's `sess_*` session ids.
   */
  /**
   * Capture memory events via POST /api/v1/me/sessions/events/batch.
   * Best-effort: never throws. On any failure returns {ok:false}.
   *
   * FNXC:StashEventShape 2026-08-07-10:39:
   * Stash's HistoryEventCreateRequest requires top-level `agent_name` (1-64)
   * and `session_id` (1-64) on every event — they are NOT optional metadata.
   * Sending them only inside `metadata` makes the server return 422 and the
   * capture silently drop (ok:false). We therefore always surface both at the
   * top level: agent_name defaults to "fusion" for this backend, and
   * session_id is the capture session id. Verified live against stash: a
   * batch missing these fields returns 422 "Field required"; the same events
   * with them inserted return 201.
   */
  async capture(
    sessionId: string,
    events: MemoryCaptureEvent[],
    metadata?: {
      /**
       * FNXC:StashCaptureMetadata 2026-12-05-16:25 (RUFU-1361):
       * Accepted for interface stability, no longer written. Stash reads only `cwd`, `client`,
       * `source` and `keywords` out of event metadata, and the task identity already rides the
       * top-level `session_id` (`fusion-task-<id>`); `metadata.task_id` beside the engine's
       * `metadata.taskId` was one duplicate copy of that id on every event.
       */
      taskId?: string;
      projectRoot?: string;
      topic?: string;
      /** FNXC:RUFU121CaptureIdentity 2026-08-18-19:53: RUFU-121 identity (see MemoryBackend.capture). */
      projectId?: string;
      projectName?: string;
      chatTitle?: string;
    },
  ): Promise<MemoryCaptureResult> {
    const rootDir = metadata?.projectRoot;
    const topic = metadata?.topic;
    // FNXC:RUFU121CaptureIdentity 2026-08-18-19:53: RUFU-121 optional identity.
    const projectId = metadata?.projectId;
    const projectName = metadata?.projectName;
    const chatTitle = metadata?.chatTitle;
    const discriminator = projectDiscriminatorFor(rootDir);
    /*
    FNXC:RUFU121FolderAssignment 2026-08-18-19:53:
    RUFU-121: every batch event is classified into the per-project Stash
    session folder when a project identity is available; an absent projectId
    keeps today's folder-less capture (backward compat).
    */
    const sessionFolderId = projectId ? await this.resolveProjectFolderId(projectId, projectName) : undefined;
    const tagged = events.map((e) => ({
      ...e,
      // Surface the stash-required top-level identifiers — metadata.tags are
      // provenance only and must not be confused with required request fields.
      agent_name: e.agent_name ?? "fusion",
      session_id: (e as StashEvent).session_id ?? sessionId,
      ...(sessionFolderId ? { session_folder_id: sessionFolderId } : {}),
      /*
      FNXC:StashCaptureMetadata 2026-12-05-16:25 (RUFU-1361):
      The metadata key set is now exactly what a reader consumes. Measured on the founder Stash
      instance, `sessions.cwd` was NULL on 732/732 fusion sessions because nothing ever sent it,
      while every event carried `task_id` + `taskId` (one id, two spellings), a duplicate
      `session_id`, and `project`/`project_name` that the RUFU-121 session FOLDER already carries
      (`external_key = fusion-<projectId>` + top-level `session_folder_id`). Stash reads only
      `cwd`, `client`, `source` and `keywords` out of metadata; the four removed keys were
      storage and embedding weight with no reader on either side.

      `discriminator` is the one key the card listed as dead that STAYS, because its reader is
      Fusion, not Stash: `stashRowIsOwn` (RUFU-1008) attributes a search row to this project by
      `metadata.discriminator` equality, falling back to the top-level `session_id` that
      free-text `write()` derives — which never equals `fusion-task-<taskId>`. Dropping it would
      silently drop every task-transcript row from recall on an unscoped deployment. See
      RUFU-1361's handoff; if the card's letter is to be followed literally, that read path must
      be re-attributed first, in the same change.
      */
      metadata: {
        ...(e.metadata ?? {}),
        discriminator,
        // The working directory the transcript was produced in. Stash stores it on the session.
        ...(rootDir ? { cwd: rootDir } : {}),
        client: STASH_CAPTURE_CLIENT,
        // RUFU-035: capture stays topic-agnostic for write — every session is
        // still captured. The active topic is only recorded as session metadata
        // so a topic-aware search route can filter on it.
        ...(topic ? { topic } : {}),
        ...(chatTitle ? { chat_title: chatTitle } : {}),
      },
    }));
    if (tagged.length === 0) {
      // The captureMemory facade already no-ops on an empty list; keep the sink
      // safe for direct callers too (an empty POST is never issued).
      return { inserted: 0, deduped: 0, ok: true };
    }
    /*
    FNXC:RUFU122ChunkedUpload 2026-08-19-04:30:
    RUFU-122: Stash caps events per /events/batch POST at 100 (verified against
    the live instance in preflight); the task terminal transcript (up to 20000
    events) must therefore upload in sequential 100-event chunks — one chunk
    per POST, no retries, stop at the first failed chunk. `inserted`/`deduped`
    accumulate the LEADING successful chunks (the partial result); ok:true only
    when EVERY chunk succeeded, so a partial upload is always distinguishable
    from a full one. The pre-cap path (tagged.length <= 100) issues exactly one
    POST of the full tagged array — byte-identical to the previous single-upload
    wire contract. Dedup remains server-side per-event content addressing: each
    chunk is an ordinary batch POST. Never throws.
    */
    let inserted = 0;
    let deduped = 0;
    let allChunksSucceeded = true;
    for (let start = 0; start < tagged.length; start += STASH_EVENT_BATCH_CHUNK_SIZE) {
      const chunk = tagged.slice(start, start + STASH_EVENT_BATCH_CHUNK_SIZE);
      try {
        const raw = (await this.batchUpload(discriminator, chunk)) as unknown;
        // FNXC:StashEmptyBatch2xx 2026-08-21-13:35:
        // RUFU-146 review (PRRT_kwDOSA-8Y86bC_sK): a 2xx with an empty body
        // (204, or a 200 whose FFI layer emits no payload) is a VALID zero
        // count — the transport resolves it to null, and treating it as a
        // failure previously flipped ok:false (and stopped the chunk loop)
        // on every such server. Count it as a successful 0-inserted chunk.
        if (raw == null) continue;
        // Stash returns a JSON array ([HistoryEventResponse]) for /events/batch;
        // older/FFI mocks return { inserted, deduped }. Accept both so the count
        // is meaningful and unit tests stay green (FNXC:StashEventShape).
        inserted += Array.isArray(raw)
          ? raw.length
          : ((raw as StashBatchResponse).inserted ?? (raw as StashBatchResponse).count ?? 0);
        deduped += Array.isArray(raw) ? 0 : ((raw as StashBatchResponse).deduped ?? 0);
      } catch {
        // Partial failure: keep the leading chunks' counts, stop, and mark the
        // upload incomplete — no retries, no further chunks.
        allChunksSucceeded = false;
        break;
      }
    }
    return { inserted, deduped, ok: allChunksSucceeded };
  }

  /** End session — no-op for a stateless REST backend. */
  async endSession(_sessionId: string): Promise<void> {
    // Stash capture is per-event and idempotent; there is no server session to flush.
    return;
  }

  // ── Private HTTP helpers ───────────────────────────────────────────

  /** POST /api/v1/me/sessions/events/batch — idempotent push_events_batch. */
  private async batchUpload(discriminator: string, events: StashEvent[]): Promise<StashBatchResponse> {
    return this.httpRequest<StashBatchResponse>("/api/v1/me/sessions/events/batch", "POST", {
      events: events.map((e) => ({
        ...e,
        // FNXC:StashEventShape 2026-08-07-10:39: fail-closed last line of defence.
        // Stash rejects any event missing top-level agent_name / session_id with
        // 422. Capture and write already surface both, but keep a default here so
        // a future caller can never silently drop a capture to a 422.
        agent_name: e.agent_name ?? "fusion",
        session_id: e.session_id ?? this.sessionIdFor(""),
        metadata: { ...(e.metadata ?? {}), discriminator },
      })),
    });
  }

  /**
   * FNXC:RUFU121TransportSeam 2026-08-18-19:53:
   * RUFU-121: thin typed wrapper over the injectable transport seam. The real
   * node:http transport moved to module-level `stashHttpJsonRequest` so the
   * standalone helpers share it without a backend instance; behavior is
   * unchanged (10s timeout, Bearer auth, 2xx-only).
   */
  private httpRequest<T>(path: string, method: StashHttpMethod, body?: unknown): Promise<T> {
    return this.client(path, method, body, this.scopeSendable) as Promise<T>;
  }
}

// ── Standalone Stash helpers (RUFU-121) ──────────────────────────────

/**
 * FNXC:RUFU121StructuredQuery 2026-08-18-19:53:
 * RUFU-121: filters for Stash's structured event-query endpoint
 * (GET /api/v1/me/sessions/events — the verified route in the Stash checkout;
 * the spec's shorthand `GET /api/v1/me/events` is not a real route).
 */
export interface StashEventQueryFilters {
  /** Exact-match filter on the event's top-level agent_name. */
  agentName?: string;
  /** Exact-match filter on the event's top-level session_id. */
  sessionId?: string;
  /** Exact-match filter on the event's top-level event_type. */
  eventType?: string;
  /** ISO-8601 lower bound (inclusive). */
  after?: string;
  /** ISO-8601 upper bound (exclusive). */
  before?: string;
  /** Result cap, clamped to 1..200 (Stash's hard limit). Default 50. */
  limit?: number;
  /** Result ordering. Default "desc" (newest first). */
  order?: "asc" | "desc";
}

/** Build the structured event-query path (query string included). */
function buildStashEventQueryPath(filters: StashEventQueryFilters): string {
  const params: string[] = [];
  if (filters.agentName !== undefined) params.push(`agent_name=${encodeURIComponent(filters.agentName)}`);
  if (filters.sessionId !== undefined) params.push(`session_id=${encodeURIComponent(filters.sessionId)}`);
  if (filters.eventType !== undefined) params.push(`event_type=${encodeURIComponent(filters.eventType)}`);
  if (filters.after !== undefined) params.push(`after=${encodeURIComponent(filters.after)}`);
  if (filters.before !== undefined) params.push(`before=${encodeURIComponent(filters.before)}`);
  params.push(`limit=${Math.max(1, Math.min(filters.limit ?? 50, 200))}`);
  params.push(`order=${filters.order === "asc" ? "asc" : "desc"}`);
  return `/api/v1/me/sessions/events?${params.join("&")}`;
}

/**
 * FNXC:RUFU121StructuredQuery 2026-08-18-19:53:
 * RUFU-121: one-shot structured query of Stash's event store (the recall
 * seam for RUFU-120). Returns { events, hasMore }; malformed/missing
 * `events` degrades to []. Transport errors PROPAGATE to the caller — the
 * caller owns degradation policy (this is a query helper, not the
 * best-effort capture/delete path). `http` injects a recorder fake in
 * tests; default is the real node:http transport.
 */
/**
 * Bind the scope to whichever client a caller injected, so the scope is applied at the seam the caller can
 * see. Applying it only inside the DEFAULT transport would leave an injected fake — every test, and any
 * future proxy implementation — blind to the argument that decides which store is touched.
 *
 * FNXC:StashProjectScope 2026-12-03-16:05 (RUFU-1154)
 */
function createScopedClient(
  injected: StashHttpClient | undefined,
  apiKey: string,
  base: string,
  scopeUserId?: string,
): StashHttpClient {
  const scope = stashScopeHeaderValue(scopeUserId);
  if (injected) return (path, method, payload) => injected(path, method, payload, scope);
  return (path, method, payload) => stashHttpJsonRequest(base, apiKey, path, method, payload, scope);
}

export async function queryStashEvents(
  baseUrl: string,
  apiKey: string,
  filters: StashEventQueryFilters = {},
  http?: StashHttpClient,
  scopeUserId?: string,
): Promise<{ events: Array<Record<string, unknown>>; hasMore: boolean }> {
  const base = (baseUrl ?? DEFAULT_STASH_URL).replace(/\/+$/, "");
  const client: StashHttpClient = createScopedClient(http, apiKey, base, scopeUserId);
  const resp = (await client(buildStashEventQueryPath(filters), "GET")) as
    | { events?: unknown; has_more?: unknown }
    | null;
  const raw = resp?.events;
  const events = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
  return { events, hasMore: resp?.has_more === true };
}

/**
 * FNXC:RUFU121DeleteSync 2026-08-18-19:53:
 * RUFU-121: result of the best-effort chat-session soft-delete sync.
 * `deleted` is true only on a confirmed DELETE; `status` distinguishes
 * "confirmed delete" / "nothing to delete (row absent / 404)" / "skipped
 * (network/5xx — session remains in Stash)".
 */
export interface StashChatSessionDeleteResult {
  deleted: boolean;
  status: "ok" | "not-found" | "skipped";
}

/**
 * FNXC:RUFU121DeleteSync 2026-08-18-19:53:
 * RUFU-121: soft-delete the Stash session row whose top-level `session_id`
 * matches a Fusion chat session id. Best-effort: NEVER throws.
 *
 * Single-shot by-id lookup (RUFU-130): GET /api/v1/me/sessions/<session_id>
 * returns the row directly (scope-bound, read-gated); on 200 take the row
 * uuid from the payload `id` field and issue
 * DELETE /api/v1/me/sessions/<row-uuid> (204) — the per-row delete
 * contract is unchanged. 404 → "not-found" (identical semantics to the
 * old windowed-scan miss: absent, unreadable, or already soft-deleted);
 * network/5xx → "skipped" (session remains in Stash — acceptable,
 * best-effort contract).
 *
 * FNXC:RUFU130ByIdLookup 2026-08-19-16:43:
 * RUFU-130: replaces RUFU-121's windowed session-list scan (client-side
 * session_id matching over the global recent window) by the single-shot
 * by-id lookup, removing the bounded-sync residual where sessions outside
 * the recent window were never found and deleted chats leaked into Stash.
 * The by-id lookup GET /api/v1/me/sessions/{session_id} is verified
 * deployed on the live backend (RUFU-129 Step 1); it returns the row with
 * `id` (the row uuid, always a string) or 404 when absent. A 200 payload
 * without a usable `id` is treated as not-found WITHOUT issuing a DELETE
 * (defense in depth — mirrors the old null-row-id behavior). The per-row
 * delete contract is unchanged, and the RUFU-125 bulk path remains paged.
 *
 * FNXC:RUFU131AdoptionBlocker 2026-09-06-02:51:
 * The bulk adoption follow-up RUFU-131 is ARCHIVED, not pending. Verified against Stash
 * origin/main tip c56f81c9: POST /api/v1/me/batch/delete exists but is page/file-only —
 * _TRASHABLE={"page","file"} (backend/services/batch_service.py) rejects sessions. The
 * bulk path stays paged until upstream ships a session-capable bulk delete; RUFU-131 is
 * historical provenance only (CEO decision msg-551729e5; re-open trigger in project memory).
 */
export async function deleteStashChatSession(
  baseUrl: string,
  apiKey: string,
  sessionId: string,
  http?: StashHttpClient,
  scopeUserId?: string,
): Promise<StashChatSessionDeleteResult> {
  const base = (baseUrl ?? DEFAULT_STASH_URL).replace(/\/+$/, "");
  const client: StashHttpClient = createScopedClient(http, apiKey, base, scopeUserId);
  try {
    const resp = await client(`/api/v1/me/sessions/${encodeURIComponent(sessionId)}`, "GET");
    const rowId = (resp as { id?: unknown } | null)?.id;
    const rowIdStr = typeof rowId === "string" ? rowId : typeof rowId === "number" ? String(rowId) : undefined;
    if (!rowIdStr) return { deleted: false, status: "not-found" };
    await client(`/api/v1/me/sessions/${encodeURIComponent(rowIdStr)}`, "DELETE");
    return { deleted: true, status: "ok" };
  } catch (err) {
    /*
    FNXC:RUFU121DeleteSync 2026-08-18-19:53:
    404 from either call means nothing to delete; anything else (network/5xx)
    is a skip — the dashboard route must never observe a throw from this path.
    */
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("404")) return { deleted: false, status: "not-found" };
    return { deleted: false, status: "skipped" };
  }
}

// ── Bulk chat-session delete sync (RUFU-125) ─────────────────────────────

/**
 * FNXC:RUFU125BulkArchiveSync 2026-08-19-06:07:
 * RUFU-125: default page cap for the bulk session-list scan — 10 pages ×
 * 200 rows = a 2000-row lookback. Stash's session list has no by-session-id
 * filter, so the scan pages `GET /api/v1/me/sessions?limit=200&offset=<n*200>`
 * in `last_event_at DESC` order until every target matched, the server
 * window is exhausted (a page returns < 200 rows), or the cap is reached.
 * Rows older than the window are NOT soft-deleted — documented residual,
 * debug-logged at the call site.
 */
export const DEFAULT_STASH_BULK_MAX_PAGES = 10;

/**
 * FNXC:RUFU125BulkArchiveSync 2026-08-19-06:07:
 * RUFU-125: counters for the bulk soft-delete sync. `targets` is the
 * de-duplicated, blank-stripped id count; `matched` counts listed rows whose
 * top-level `session_id` was a target; `deleted` counts confirmed 2xx
 * DELETEs; `pagesScanned` counts session-list pages fetched; `truncated`
 * is true ONLY when the scan stopped (page cap or GET failure) with
 * unmatched targets still outstanding — those rows remain in Stash.
 */
export interface StashBulkChatSessionDeleteResult {
  targets: number;
  matched: number;
  deleted: number;
  pagesScanned: number;
  truncated: boolean;
}

/**
 * FNXC:RUFU125BulkArchiveSync 2026-08-19-06:07:
 * RUFU-125: soft-delete the Stash session rows matching a BULK of Fusion
 * chat session ids. The task-planner archival path bulk-deletes local chat
 * sessions via ChatStore.deleteSessionsForAgentId, which bypasses the
 * per-session `DELETE /api/chat/sessions/:id` route RUFU-121 hooks — so
 * the matching Stash rows lingered. This is the batched twin of
 * deleteStashChatSession, which RUFU-130 migrated to the single-shot by-id
 * lookup (GET /api/v1/me/sessions/{session_id}); the bulk path has no such
 * per-id endpoint yet, so this one pages
 * `GET /api/v1/me/sessions?limit=200&offset=<pages*200>` (rows arrive
 * `last_event_at DESC`) until upstream ships a session-capable bulk delete, then
 * `DELETE /api/v1/me/sessions/<row.id>` (204) per matched row.
 *
 * FNXC:RUFU131AdoptionBlocker 2026-09-06-02:51:
 * Formerly deferred to RUFU-131, now ARCHIVED (historical provenance only). Verified
 * against Stash origin/main tip c56f81c9: today's POST /api/v1/me/batch/delete is
 * page/file-only — _TRASHABLE={"page","file"} (backend/services/batch_service.py)
 * rejects sessions — so there is no session-capable endpoint to adopt yet. Re-open
 * trigger: upstream gains a session-capable bulk delete (CEO decision msg-551729e5).
 *
 * Contract (best-effort, mirrors RUFU-121):
 * - NEVER throws. Blank/non-string ids are dropped and duplicates collapsed
 *   before any HTTP; an empty target set returns a zeroed result with ZERO
 *   HTTP calls.
 * - A row matches iff its `session_id` is a string still in the target set.
 *   Only rows with a non-null `id` (string|number → String) are matchable —
 *   a null row id means the row is already soft-deleted (the endpoint still
 *   lists such rows with `id: null`); they are skipped but still consume a
 *   lookback slot (they occupy the page they appear on).
 * - A GET failure mid-scan stops the scan with a PARTIAL result (no throw);
 *   a DELETE 404 → row not counted (concurrent delete); any other DELETE
 *   error → row not counted, remaining rows still attempted.
 * - `truncated: true` iff the scan stopped at the page cap or on a GET
 *   failure while unmatched targets remain; `false` when all targets
 *   matched or the server window was fully scanned.
 *
 * Documented residual: rows older than the page-cap window are not
 * soft-deleted and remain in Stash — the caller debug-logs the miss.
 */
export async function deleteStashChatSessions(
  baseUrl: string,
  apiKey: string,
  sessionIds: string[],
  opts?: { http?: StashHttpClient; maxPages?: number; scopeUserId?: string },
): Promise<StashBulkChatSessionDeleteResult> {
  const targets = [...new Set(sessionIds.filter((id) => typeof id === "string" && id.trim().length > 0))];
  if (targets.length === 0) {
    return { targets: 0, matched: 0, deleted: 0, pagesScanned: 0, truncated: false };
  }
  const maxPages = Math.max(1, opts?.maxPages ?? DEFAULT_STASH_BULK_MAX_PAGES);
  const base = (baseUrl ?? DEFAULT_STASH_URL).replace(/\/+$/, "");
  /*
  FNXC:StashProjectScope 2026-12-03-15:42 (RUFU-1154):
  A DELETE must carry the same scope as the LIST that found the session. Deleting under a different scope
  than the one that enumerated the rows is the split-store shape this card exists to prevent, and the
  route that calls this resolved its settings once — so the scope threads through `opts`, not a second read.
  */
  const client: StashHttpClient = createScopedClient(opts?.http, apiKey, base, opts?.scopeUserId);

  const remaining = new Set(targets);
  let matched = 0;
  let deleted = 0;
  let pagesScanned = 0;
  let windowExhausted = false;
  try {
    for (let page = 0; page < maxPages && remaining.size > 0; page += 1) {
      pagesScanned = page + 1;
      let resp: unknown = null;
      try {
        resp = await client(`/api/v1/me/sessions?limit=200&offset=${page * 200}`, "GET");
      } catch {
        break; // GET failure mid-scan → partial result, never throw
      }
      const raw = (resp as { sessions?: unknown } | null)?.sessions;
      const rows = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
      for (const row of rows) {
        const sessionId = row?.session_id;
        if (typeof sessionId !== "string" || !remaining.has(sessionId)) continue;
        remaining.delete(sessionId);
        matched += 1;
        const rowId = row?.id;
        const rowIdStr =
          typeof rowId === "string" ? rowId : typeof rowId === "number" ? String(rowId) : undefined;
        if (!rowIdStr) continue; // null id: already soft-deleted — not matchable, slot consumed
        try {
          await client(`/api/v1/me/sessions/${encodeURIComponent(rowIdStr)}`, "DELETE");
          deleted += 1;
        } catch {
          // 404 → concurrent delete; 5xx/network → row stays. Either way the
          // row is not counted deleted and the scan continues with the rest.
        }
      }
      if (rows.length < 200) {
        windowExhausted = true;
        break; // server window exhausted — no further pages exist
      }
    }
  } catch {
    // Defense in depth: every inner call is already caught; this keeps the
    // never-throw contract honest if a future edit regresses one of them.
  }
  return {
    targets: targets.length,
    matched,
    deleted,
    pagesScanned,
    truncated: remaining.size > 0 && !windowExhausted,
  };
}

/**
 * FNXC:RUFU125BulkArchiveSync 2026-08-19-06:07:
 * RUFU-125: structural store surface for bulkDeleteStashChatSessions —
 * `getSettings()` plus the RUFU-121 StashSecretsReader duck type. A real
 * TaskStore satisfies it (its `Settings` type carries the
 * `[key: string]: unknown` index signature, so it is assignable to
 * MemoryBackendSettings).
 */
export interface StashBulkDeleteStore extends StashSecretsReader {
  getSettings(): Promise<MemoryBackendSettings | undefined>;
}

/**
 * FNXC:RUFU125BulkArchiveSync 2026-08-19-06:07:
 * RUFU-125: outcome of the store-resolving bulk sync wrapper. `skipped`
 * (with `skipReason`) = the sync deliberately made ZERO Stash calls — the
 * identical skip conditions as RUFU-121's per-session route sync; `skipped:
 * false` + `result` = the paged scan ran. `sync-error` covers the
 * unreachable-by-contract safety net so the never-throw promise survives a
 * future regression in a dependency.
 */
export type StashBulkChatSessionSyncSummary =
  | {
      skipped: true;
      skipReason:
        | "settings-error"
        | "memory-disabled"
        | "non-stash-backend"
        | "unresolvable-credentials"
        | "no-sessions"
        | "sync-error";
    }
  | { skipped: false; result: StashBulkChatSessionDeleteResult };

/**
 * FNXC:RUFU125BulkArchiveSync 2026-08-19-06:07:
 * RUFU-125: store-resolving wrapper for the bulk sync. Mirrors RUFU-121's
 * route skip-guards byte-for-byte — settings read, resolveStashMemorySettings
 * (per-project `stashApiKey` override wins, else the global secrets-store
 * `stash-api-key`), the same trim + DEFAULT_STASH_URL fallback the route
 * uses (mirrors resolveMemoryBackend), then the API-key gate. NEVER throws:
 * a `getSettings` rejection degrades to `settings-error`; the outer catch is
 * an unreachable safety net (resolveStashMemorySettings and
 * deleteStashChatSessions both degrade internally).
 */
export async function bulkDeleteStashChatSessions(
  store: StashBulkDeleteStore,
  sessionIds: string[],
  opts?: { http?: StashHttpClient; maxPages?: number },
): Promise<StashBulkChatSessionSyncSummary> {
  const targets = [...new Set(sessionIds.filter((id) => typeof id === "string" && id.trim().length > 0))];
  try {
    let settings: MemoryBackendSettings | undefined;
    try {
      settings = await store.getSettings();
    } catch {
      return { skipped: true, skipReason: "settings-error" };
    }
    const resolved = await resolveStashMemorySettings(store, settings);
    if (!resolved || resolved.memoryEnabled === false) {
      return { skipped: true, skipReason: "memory-disabled" };
    }
    if (resolved.memoryBackendType !== "stash") {
      return { skipped: true, skipReason: "non-stash-backend" };
    }
    const rawStashUrl = resolved.stashUrl;
    const stashUrl =
      typeof rawStashUrl === "string" && rawStashUrl.trim().length > 0
        ? rawStashUrl.trim()
        : DEFAULT_STASH_URL;
    const stashApiKey = resolved.stashApiKey;
    if (!stashApiKey) return { skipped: true, skipReason: "unresolvable-credentials" };
    if (targets.length === 0) return { skipped: true, skipReason: "no-sessions" };
    // RUFU-1154: the bulk delete resolves the SAME settings object as every other Stash surface, so the
    // scope it sends is the scope the rows were enumerated under. Deleting unscoped while the project is
    // scoped would target a store the operator has already left.
    const result = await deleteStashChatSessions(stashUrl, stashApiKey, targets, {
      ...opts,
      scopeUserId: stashScopeHeaderValue(resolved.stashScopeUserId),
    });
    return { skipped: false, result };
  } catch {
    // Unreachable by contract — both awaited dependencies degrade internally.
    return { skipped: true, skipReason: "sync-error" };
  }
}