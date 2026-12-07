/**
 * The `fn_memory_search` tool is the consumer the curator's pages were waiting for.
 *
 * Why this file exists, in one sentence: `searchWikiPages` shipped complete and tested with ZERO production
 * callers, so every page Stash's curator consolidated from Fusion rows was write-only — and the class of
 * defect here is not a wrong answer, it is a surface that exists in the code and nowhere in the product.
 * A core-level test would prove the lane works; only a test at the tool proves anything CALLS it.
 *
 * Surfaces covered: the non-empty page (rows plus curated pages), the `NONE (<reason>)` page (a curated page
 * is exactly the case where silence would make the wiki invisible), and the duck-typed project-id resolution
 * that decides whether the lane may ask at all.
 */
import http from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemorySearchTool } from "../agent-tools.js";

const PROJECT_ID = "proj_9326d74a133b421a";
const FOLDER_ID = "folder-uuid-1";

type StandIn = {
  baseUrl: string;
  requests: string[];
  pages: Array<Record<string, unknown>>;
};

let server: http.Server;
let standIn: StandIn;
let rootDir = "";

/* The folder cache keys on the base URL, and every case listens on a fresh port, so no case can read
another case's resolved folder. No reset hook is needed, and none is reached for across the package wall. */
beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "fusion-wiki-tool-"));
  await mkdir(join(rootDir, ".fusion", "memory"), { recursive: true });
  await writeFile(
    join(rootDir, ".fusion", "memory", "MEMORY.md"),
    "## Lifecycle invariants\nTrunk is the truth and a lane may not move a card backward.\n",
    "utf-8",
  );
  standIn = { baseUrl: "", requests: [], pages: [] };
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    standIn.requests.push(`${url.pathname}${url.search}`);
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/api/v1/me/session-folders") {
      res.end(JSON.stringify({ folders: [{ id: FOLDER_ID, external_key: `fusion-${PROJECT_ID}` }] }));
      return;
    }
    if (url.pathname === "/api/v1/me/pages/search") {
      res.end(JSON.stringify({ pages: standIn.pages }));
      return;
    }
    // Every other read route (the event lanes) answers empty: the file layer is what must keep working.
    res.end(JSON.stringify({ items: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  standIn.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(rootDir, { recursive: true, force: true });
});

function settings() {
  return {
    memoryEnabled: true,
    memoryBackendType: "stash",
    stashUrl: standIn.baseUrl,
    stashApiKey: "wiki-tool-secret",
    stashScopeUserId: "scope-user-1",
  } as never;
}

function secretsReader() {
  return { getAsyncLayer: () => ({ projectId: PROJECT_ID }) } as never;
}

const CURATED_PAGE = {
  id: "page-7",
  name: "Lifecycle invariant summary",
  content_markdown: "Curated: backward moves are limited to REVISE edges.",
  content_type: "markdown",
  rank: 0.9,
  folder_id: FOLDER_ID,
};

async function runSearch(query: string, reader: unknown = secretsReader()) {
  const tool = createMemorySearchTool(rootDir, settings(), { secretsReader: reader } as never);
  const result = await tool.execute("call-1", { query, limit: 5 });
  const text = (result.content as Array<{ type: string; text: string }>).map((c) => c.text).join("\n");
  return { text, details: result.details as { results: unknown[]; wiki?: { outcome: string } } };
}

describe("fn_memory_search curator-wiki consumer", () => {
  it("appends the curated page to a page of file rows and names it in details", async () => {
    standIn.pages = [CURATED_PAGE];
    const { text, details } = await runSearch("lifecycle invariants");
    expect(text).toContain(".fusion/memory/MEMORY.md:1-3");
    expect(text).toContain("Curator pages (Stash wiki, this project's folder):");
    expect(text).toContain("Lifecycle invariant summary (page page-7)");
    expect(details.wiki?.outcome).toBe("answered");
  });

  it("still shows the curated page when the durable lanes answered NONE", async () => {
    standIn.pages = [CURATED_PAGE];
    const { text, details } = await runSearch("curator taxonomy");
    expect(text.startsWith("NONE (")).toBe(true);
    expect(text).toContain("Curator pages (Stash wiki, this project's folder):");
    expect(details.wiki?.outcome).toBe("answered");
  });

  it("asks for the folder read-only, never the write lane's get-or-create", async () => {
    standIn.pages = [CURATED_PAGE];
    await runSearch("lifecycle invariants");
    expect(standIn.requests.some((r) => r.startsWith("/api/v1/me/session-folders?") || r === "/api/v1/me/session-folders")).toBe(true);
    expect(standIn.requests.filter((r) => r.includes("get-or-create"))).toEqual([]);
  });

  it("refuses the wiki lane rather than searching owner-wide when the store cannot name the project", async () => {
    standIn.pages = [CURATED_PAGE];
    const { text, details } = await runSearch("lifecycle invariants", {});
    expect(details.wiki?.outcome).toBe("project-unresolved");
    expect(text).toContain("no page search was attempted");
    expect(standIn.requests.filter((r) => r.includes("/pages/search"))).toEqual([]);
  });

  it("keeps the answer byte-quiet for a project that is not on Stash", async () => {
    const tool = createMemorySearchTool(
      rootDir,
      { memoryEnabled: true, memoryBackendType: "qmd" } as never,
      { secretsReader: secretsReader() } as never,
    );
    const result = await tool.execute("call-2", { query: "lifecycle invariants", limit: 5 });
    const text = (result.content as Array<{ type: string; text: string }>).map((c) => c.text).join("\n");
    expect(text).not.toContain("Curator");
    expect((result.details as { wiki?: { outcome: string } }).wiki?.outcome).toBe("not-stash");
  });
});
