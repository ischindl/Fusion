// @vitest-environment node

/*
FNXC:MemoryTestInstrument 2026-12-14-22:45 (RUFU-1349):
The two-lane search's pre-merge sizes, carried out through the `onSearchLaneCounts` out-param. The
operator's question is "how big was each lane BEFORE the merge" — a short page must read as "the merge
chose the other source", not "nothing was there". These cases prove the counts describe the merge's
INPUTS (including the reserved-slot shapes where the page kept no row of one lane), that a one-lane
backend reports NOTHING at all rather than zeros for a lane that never ran, and that a caller which
passes no callback receives the byte-identical array.

The "remote populated" cases serve Stash-shaped answers from a throwaway loopback HTTP server on a
random port — no real Stash server, no container. The "remote refused" case uses the loopback discard
address, which refuses instantly.
*/
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  searchProjectMemory,
} from "../project-memory.js";
import { stashProjectIdentityFor } from "../memory-backend-stash.js";
import type { MemorySearchLaneCounts } from "../memory-backend.js";

const roots: string[] = [];
let server: Server | null = null;
let serverUrl = "";

function rootWithMemoryFile(content: string): string {
  const rootDir = mkdtempSync(join(tmpdir(), "fusion-lane-counts-"));
  roots.push(rootDir);
  mkdirSync(join(rootDir, ".fusion/memory"), { recursive: true });
  writeFileSync(join(rootDir, ".fusion/memory/MEMORY.md"), content, "utf8");
  return rootDir;
}

function rootWithoutMemoryFile(): string {
  const rootDir = mkdtempSync(join(tmpdir(), "fusion-lane-counts-empty-"));
  roots.push(rootDir);
  return rootDir;
}

/** Throwaway Stash-shaped responder: every GET answers with the given results body. */
async function startFakeStash(results: unknown[]): Promise<string> {
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ results }));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}`;
}

function stashSettings(url: string): Record<string, unknown> {
  return { memoryBackendType: "stash", stashUrl: url };
}

function ownRows(rootDir: string, count: number) {
  const discriminator = stashProjectIdentityFor(rootDir).discriminator;
  return Array.from({ length: count }, (_, i) => ({
    id: `row-${i}`,
    content: `remote lane line number ${i}`,
    session_id: `ses-${i}`,
    metadata: { discriminator },
  }));
}

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    serverUrl = "";
  }
});

afterAll(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("searchProjectMemory lane counts (RUFU-1349)", () => {
  let rootDir = "";
  beforeEach(() => {
    rootDir = rootWithMemoryFile("remote lane line number one\nremote lane line number two\n");
  });

  it("both lanes populated: counts describe the pre-merge inputs", async () => {
    serverUrl = await startFakeStash(ownRows(rootDir, 2));
    let counts: MemorySearchLaneCounts | null = null;
    const results = await searchProjectMemory(rootDir, {
      query: "line",
      limit: 5,
      onSearchLaneCounts: (c) => {
        counts = c;
      },
    }, stashSettings(serverUrl));

    expect(results.length).toBeGreaterThan(0);
    // The file lane answers with ONE row per matching file (the whole MEMORY.md is one hit), so two
    // matching lines are fileCount 1; the remote lane answered two rows.
    expect(counts).toEqual({ remoteCount: 2, fileCount: 1, mergedCount: 3, limit: 5 });
  });

  it("file-only (remote refuses): remoteCount 0, fileCount describes the file lane", async () => {
    // Port 9 on loopback refuses instantly — the remote lane contributes an empty list, the file
    // lane runs whether the remote answered or refused.
    let counts: MemorySearchLaneCounts | null = null;
    const results = await searchProjectMemory(rootDir, {
      query: "line",
      limit: 5,
      onSearchLaneCounts: (c) => {
        counts = c;
      },
    }, stashSettings("http://127.0.0.1:9"));

    expect(results.length).toBeGreaterThan(0);
    expect(counts).toMatchObject({ remoteCount: 0, fileCount: 1, mergedCount: 1, limit: 5 });
  });

  it("remote-only (empty file corpus): fileCount 0, remoteCount describes the remote lane", async () => {
    const emptyRoot = rootWithoutMemoryFile();
    serverUrl = await startFakeStash(ownRows(emptyRoot, 2));
    let counts: MemorySearchLaneCounts | null = null;
    const results = await searchProjectMemory(emptyRoot, {
      query: "line",
      limit: 5,
      onSearchLaneCounts: (c) => {
        counts = c;
      },
    }, stashSettings(serverUrl));

    expect(results.length).toBeGreaterThan(0);
    expect(counts).toMatchObject({ remoteCount: 2, fileCount: 0, mergedCount: 2, limit: 5 });
  });

  it("a one-lane backend reports NOTHING at all — never zeros for a lane that never ran", async () => {
    const fileRoot = rootWithMemoryFile("file backend line one\n");
    let fired = false;
    const results = await searchProjectMemory(fileRoot, {
      query: "line",
      limit: 5,
      onSearchLaneCounts: () => {
        fired = true;
      },
    }, { memoryBackendType: "file" });

    expect(results.length).toBeGreaterThan(0);
    expect(fired).toBe(false);
  });

  it("reserved-slot shape: a page that kept no remote row still reports both input sizes", async () => {
    // limit 2 with three remote rows: the remote lane delivers two (its own limit), the file lane one.
    // The page is two rows while the counts must still describe the inputs the merge saw.
    serverUrl = await startFakeStash(ownRows(rootDir, 3));
    let counts: MemorySearchLaneCounts | null = null;
    const results = await searchProjectMemory(rootDir, {
      query: "line",
      limit: 2,
      onSearchLaneCounts: (c) => {
        counts = c;
      },
    }, stashSettings(serverUrl));

    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(counts).toEqual({ remoteCount: 2, fileCount: 1, mergedCount: 2, limit: 2 });
  });

  it("a caller that passes no callback receives the byte-identical array", async () => {
    serverUrl = await startFakeStash(ownRows(rootDir, 2));
    const withCallback = await searchProjectMemory(rootDir, {
      query: "line",
      limit: 5,
      onSearchLaneCounts: () => undefined,
    }, stashSettings(serverUrl));
    const withoutCallback = await searchProjectMemory(rootDir, {
      query: "line",
      limit: 5,
    }, stashSettings(serverUrl));

    expect(withoutCallback).toEqual(withCallback);
  });
});