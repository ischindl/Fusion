/**
 * The curator-wiki recall lane: Fusion finally READS the pages its curation writes.
 *
 * Why this file exists: `searchWikiPages` (GET /api/v1/me/pages/search) shipped complete, tested, and
 * exported with ZERO production callers, so the curator consolidated rows into pages that no Fusion surface
 * ever retrieved — curation cost paid for a surface nobody opened. The operator decision 2026-12-07 was
 * "wire it now", and these cases pin the two ways a new recall lane does damage: it changes the durable
 * answer it was only supposed to annotate, or it answers from another project's data.
 *
 * Every case runs against an in-process Stash stand-in that behaves like the deployed routes: `/me/pages/search`
 * declares only `q` and `limit` (no folder door), so folder attribution is the client's job, and
 * `/me/session-folders` is the read-only door that resolves `fusion-<projectId>`. Requests are recorded,
 * because "refused rather than widened" is only observable as an ABSENT request.
 */
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __resetStashFolderCacheForTests } from "../memory-backend-stash.js";
import {
  STASH_WIKI_RECALL_SNIPPET_CHARS,
  formatStashWikiRecallBlock,
  searchProjectMemoryWikiPages,
} from "../project-memory.js";

const FOLDER_PATH = "/api/v1/me/session-folders";
const PAGES_PATH = "/api/v1/me/pages/search";
const PROJECT_ID = "proj_9326d74a133b421a";
const FOLDER_ID = "folder-uuid-1";

type Page = {
  id: string;
  name?: string;
  content_markdown?: string;
  content_type?: string;
  rank?: number;
  folder_id?: string;
};

type StandIn = {
  baseUrl: string;
  requests: string[];
  pages: Page[];
  folders: Array<{ id: string; external_key: string }>;
  failFolders: boolean;
  failPages: boolean;
};

let server: http.Server;
let standIn: StandIn;
let rootDir = "";

beforeEach(async () => {
  __resetStashFolderCacheForTests();
  rootDir = mkdtempSync(join(tmpdir(), "fusion-wiki-recall-"));
  standIn = {
    baseUrl: "",
    requests: [],
    pages: [],
    folders: [{ id: FOLDER_ID, external_key: `fusion-${PROJECT_ID}` }],
    failFolders: false,
    failPages: false,
  };
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    standIn.requests.push(`${req.method} ${url.pathname}${url.search}`);
    res.setHeader("content-type", "application/json");
    if (url.pathname === FOLDER_PATH) {
      if (standIn.failFolders) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("boom");
        return;
      }
      res.end(JSON.stringify({ folders: standIn.folders }));
      return;
    }
    if (url.pathname === PAGES_PATH) {
      if (standIn.failPages) {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("unavailable");
        return;
      }
      // Route-faithful: `limit` is applied to the owner-wide ranked set, with no project knowledge at all.
      const limit = Number(url.searchParams.get("limit") ?? "10");
      res.end(JSON.stringify({ pages: standIn.pages.slice(0, limit) }));
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  standIn.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  __resetStashFolderCacheForTests();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(rootDir, { recursive: true, force: true });
});

function stashSettings(extra: Record<string, unknown> = {}) {
  return {
    memoryEnabled: true,
    memoryBackendType: "stash",
    stashUrl: standIn.baseUrl,
    stashApiKey: "wiki-probe-secret",
    stashScopeUserId: "scope-user-1",
    ...extra,
  } as never;
}

function page(id: string, name: string, folderId: string | undefined, body = "Curated body."): Page {
  return { id, name, content_markdown: body, content_type: "markdown", rank: 0.5, ...(folderId ? { folder_id: folderId } : {}) };
}

describe("searchProjectMemoryWikiPages", () => {
  it("resolves the project folder read-only, then keeps only the pages filed under it", async () => {
    standIn.pages = [page("p1", "Lifecycle invariants", FOLDER_ID), page("p2", "Someone else's wiki", "folder-other")];

    const result = await searchProjectMemoryWikiPages(rootDir, { query: "lifecycle invariants", projectId: PROJECT_ID }, stashSettings());

    expect(result.outcome).toBe("answered");
    expect(result.pages.map((p) => p.pageId)).toEqual(["p1"]);
    // The exclusion is a measurement, not a silence: p2 existed and was not ours.
    expect(result.filteredOutCount).toBe(1);
    // Read-only door only. The write lane's get-or-create must never ride a search.
    expect(standIn.requests.filter((r) => r.includes("/get-or-create"))).toEqual([]);
    expect(standIn.requests[0]).toBe(`GET ${FOLDER_PATH}`);
  });

  it("over-fetches when attributing, because the route spends `limit` on the owner-wide set", async () => {
    standIn.pages = [page("p1", "Elsewhere", "folder-other"), page("p2", "Ours", FOLDER_ID)];
    await searchProjectMemoryWikiPages(rootDir, { query: "anything", projectId: PROJECT_ID }, stashSettings());
    const ask = standIn.requests.find((r) => r.startsWith(`GET ${PAGES_PATH}`)) ?? "";
    // Default recall limit is 3, and the attribution multiplier is 4.
    expect(ask).toContain("limit=12");
  });

  it("refuses the search when no folder carries this project's key, instead of answering owner-wide", async () => {
    standIn.folders = [{ id: "folder-other", external_key: "fusion-somebody-else" }];
    standIn.pages = [page("p1", "Another project's page", "folder-other")];

    const result = await searchProjectMemoryWikiPages(rootDir, { query: "anything", projectId: PROJECT_ID }, stashSettings());

    expect(result.outcome).toBe("folder-unresolved");
    expect(result.pages).toEqual([]);
    expect(standIn.requests).toEqual([`GET ${FOLDER_PATH}`]);
  });

  it("sends zero requests when the caller cannot name the project", async () => {
    const result = await searchProjectMemoryWikiPages(rootDir, { query: "anything" }, stashSettings());
    expect(result.outcome).toBe("project-unresolved");
    expect(standIn.requests).toEqual([]);
  });

  it("costs nothing on a project that is not on Stash", async () => {
    const result = await searchProjectMemoryWikiPages(
      rootDir,
      { query: "anything", projectId: PROJECT_ID },
      { memoryEnabled: true, memoryBackendType: "qmd" } as never,
    );
    expect(result.outcome).toBe("not-stash");
    expect(standIn.requests).toEqual([]);
  });

  it("reports a transport that could not answer as unavailable, never as an empty wiki", async () => {
    standIn.failPages = true;
    const result = await searchProjectMemoryWikiPages(rootDir, { query: "anything", projectId: PROJECT_ID }, stashSettings());
    expect(result.outcome).toBe("unavailable");
    expect(typeof result.failureCode).toBe("string");
  });

  it("survives a folder door that throws, and says so", async () => {
    standIn.failFolders = true;
    const result = await searchProjectMemoryWikiPages(rootDir, { query: "anything", projectId: PROJECT_ID }, stashSettings());
    expect(result.outcome).toBe("unavailable");
    expect(result.failureCode).toBe("folder-lookup-threw");
    expect(standIn.requests.filter((r) => r.includes(PAGES_PATH))).toEqual([]);
  });

  it("says no-match, with the exclusion count kept, when the answer holds only other folders' pages", async () => {
    standIn.pages = [page("p1", "Elsewhere", "folder-other")];
    const result = await searchProjectMemoryWikiPages(rootDir, { query: "anything", projectId: PROJECT_ID }, stashSettings());
    expect(result.outcome).toBe("no-match");
    expect(result.filteredOutCount).toBe(1);
  });
});

describe("formatStashWikiRecallBlock", () => {
  it("names the page and its id so a quoted page can be traced back", () => {
    const block = formatStashWikiRecallBlock({
      outcome: "answered",
      pages: [{ pageId: "p1", name: "Lifecycle invariants", content: "Trunk is the truth.", contentType: "markdown", updatedAt: "", folderId: FOLDER_ID, score: 1, truncated: false }],
      filteredOutCount: 0,
    });
    expect(block).toContain("Curator pages (Stash wiki, this project's folder):");
    expect(block).toContain("Lifecycle invariants (page p1)");
    expect(block).toContain("Trunk is the truth.");
    expect(block).not.toContain("excluded");
  });

  /*
  FNXC:MemoryExcerptMarker 2026-12-17-21:01 (RUFU-822): updated to state the new truth. The old pin
  accepted the anonymous " [...]" suffix - a visible-but-figure-free cut. The wiki body now clamps
  through the shared bounded-excerpt helper: same 600-char budget, but the marker names the omitted
  character count and the retrieval path, so a clipped curator page cannot be quoted as the whole page.
  */
  it("caps a long body with a visible marker instead of an invisible cut", () => {
    const block = formatStashWikiRecallBlock({
      outcome: "answered",
      pages: [{ pageId: "p1", name: "Long", content: "x".repeat(STASH_WIKI_RECALL_SNIPPET_CHARS + 400), contentType: "markdown", updatedAt: "", folderId: FOLDER_ID, score: 1, truncated: false }],
      filteredOutCount: 0,
    });
    expect(block.length).toBeLessThan(STASH_WIKI_RECALL_SNIPPET_CHARS + 200);
    // The cut announces itself: omitted count + retrieval path, inside the same budget.
    // The old anonymous " [...]" suffix is gone by design (RUFU-822): a visible marker with no
    // figures let a clipped page be quoted as the whole page.
    expect(block).toMatch(/\u2026\[truncated; \d+ chars omitted; fn_memory_get for the full entry\]/);
    // Within budget the body is byte-identical to the source (no marker on a short page).
    const short = formatStashWikiRecallBlock({
      outcome: "answered",
      pages: [{ pageId: "p1", name: "Short", content: "Trunk is the truth.", contentType: "markdown", updatedAt: "", folderId: FOLDER_ID, score: 1, truncated: false }],
      filteredOutCount: 0,
    });
    expect(short).toContain("Trunk is the truth.");
    expect(short).not.toContain("truncated;");
  });

  it("says when pages matched but belong to another folder — the premise check for curation attribution", () => {
    const block = formatStashWikiRecallBlock({ outcome: "no-match", pages: [], filteredOutCount: 4 });
    expect(block).toContain("4 page(s) matched this query but none are filed under this project's folder");
  });

  it("names a refusal instead of leaving an empty answer to be read as an empty wiki", () => {
    expect(formatStashWikiRecallBlock({ outcome: "folder-unresolved", pages: [], filteredOutCount: 0 })).toContain("was refused");
    expect(
      formatStashWikiRecallBlock({ outcome: "unavailable", pages: [], filteredOutCount: 0, failureCode: "http-503" }),
    ).toContain("http-503");
    expect(formatStashWikiRecallBlock({ outcome: "not-stash", pages: [], filteredOutCount: 0 })).toBe("");
    expect(formatStashWikiRecallBlock({ outcome: "no-match", pages: [], filteredOutCount: 0 })).toBe("");
  });
});
