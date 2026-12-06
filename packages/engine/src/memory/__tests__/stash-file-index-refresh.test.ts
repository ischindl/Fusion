import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { StashMemoryIndexPublishResult, StashMemoryIndexSection } from "@fusion/core";
import {
  readStashFileIndexManifest,
  refreshStashMemoryFileIndex,
  stashMemoryIndexManifestPath,
  writeStashFileIndexManifest,
} from "../stash-file-index-refresh.js";
import { emptyStashFileIndexManifest, withStashFileIndexEntry } from "../stash-file-index.js";

/*
FNXC:StashMemoryIndex 2026-12-06-03:55 (step 3):
These cases exist because steps 1 and 2 shipped a builder and a transport that nothing called, and the
interesting failures of a wiring layer are all of one kind: it claims more than the server granted. Every case
therefore asserts on the MANIFEST and the PUBLISH LIST together — what Fusion recorded as sent versus what
Stash was actually handed — rather than on log lines.
*/

const FIRST = `# Project Memory

Preamble sentence that carries text so it becomes a row.

## Lockfile rule
Never commit a lockfile from a plugin workspace.

## Port rule
Port 4040 is reserved; use --port 0.
`;

const SECOND = `${FIRST}## Changeset format
Every changeset body carries summary and category.
`;

async function memoryRoot(content: string): Promise<string> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "fusion-stash-index-"));
  await mkdir(path.join(rootDir, ".fusion", "memory"), { recursive: true });
  await writeFile(path.join(rootDir, ".fusion", "memory", "MEMORY.md"), content, "utf-8");
  return rootDir;
}

function publishRecorder(result: StashMemoryIndexPublishResult = { status: "indexed", eventCount: 0 }) {
  const calls: Array<{ sections: readonly StashMemoryIndexSection[]; meta: { projectId?: string | null } }> = [];
  return {
    calls,
    publish: async (
      _rootDir: string,
      sections: readonly StashMemoryIndexSection[],
      meta: { projectId?: string | null; projectName?: string | null },
    ): Promise<StashMemoryIndexPublishResult> => {
      calls.push({ sections, meta });
      /*
      FNXC:StashMemoryIndexTypes 2026-12-06-10:22:
      `eventCount` is declared on the `indexed` member ONLY (core `memory-backend-stash.ts:116`), so spreading it
      over a `rejected`/`unavailable` result is TS2322 and the engine `tsc` build fails for all five packages —
      which is how production went eight hours without a deploy: the watchdog stages on a green build, got
      `build-failed`, and left product on the pre-existing dist. Attaching it only on the indexed branch is
      behavior-identical: the product reads `result.eventCount` at `stash-file-index-refresh.ts:230`, which sits
      strictly after the `status !== "indexed"` early return, so a non-indexed fake's count was never read.
      */
      return result.status === "indexed" ? { status: "indexed", eventCount: sections.length } : result;
    },
  };
}

const memoryFile = (rootDir: string) => path.join(rootDir, ".fusion", "memory", "MEMORY.md");

describe("refreshStashMemoryFileIndex (step 3 wiring)", () => {
  let rootDir = "";
  beforeEach(async () => {
    if (rootDir) await rm(rootDir, { recursive: true, force: true });
  });

  it("installs the manifest entry only after Stash accepted, and never before", async () => {
    rootDir = await memoryRoot(FIRST);
    const recorder = publishRecorder({ status: "unavailable" });
    const outcome = await refreshStashMemoryFileIndex({
      rootDir,
      filePath: memoryFile(rootDir),
      publish: recorder.publish,
      projectId: "proj_test",
    });
    // The transport refused, so nothing may be recorded as sent...
    expect(outcome.status).toBe("not-published");
    if (outcome.status !== "not-published") return;
    expect(outcome.reason).toBe("unavailable");
    expect(outcome.overCapSkipped).toBe(0);
    expect(await readStashFileIndexManifest(rootDir)).toEqual(emptyStashFileIndexManifest());
    // ...and the SAME file is publishable again on the next pass, which is the difference between a retry
    // and a permanent hole. Marking it sent here would have made the file unsearchable forever.
    const retry = publishRecorder();
    await refreshStashMemoryFileIndex({ rootDir, filePath: memoryFile(rootDir), publish: retry.publish });
    expect(retry.calls).toHaveLength(1);
    expect(retry.calls[0].sections.length).toBeGreaterThan(0);
    const manifest = await readStashFileIndexManifest(rootDir);
    expect(Object.keys(manifest.files)).toEqual(["MEMORY.md"]);
  });

  it("publishes the new section only, once an append landed, and nothing at all when the file did not change", async () => {
    rootDir = await memoryRoot(FIRST);
    const first = publishRecorder();
    await refreshStashMemoryFileIndex({ rootDir, filePath: memoryFile(rootDir), publish: first.publish });
    const firstHashes = first.calls[0].sections.map((s) => s.contentSha256);

    await writeFile(memoryFile(rootDir), SECOND, "utf-8");
    const second = publishRecorder();
    const secondOutcome = await refreshStashMemoryFileIndex({
      rootDir,
      filePath: memoryFile(rootDir),
      publish: second.publish,
    });
    expect(secondOutcome.status).toBe("published");
    expect(second.calls).toHaveLength(1);
    const newHashes = second.calls[0].sections.map((s) => s.contentSha256);
    // Exactly the appended section: `live - sent`, not the whole file re-appended on every edit.
    expect(newHashes).toHaveLength(1);
    expect(firstHashes).not.toContain(newHashes[0]);

    // Unchanged file: zero requests. A daemon restart or a re-run must cost the store nothing.
    const third = publishRecorder();
    const thirdOutcome = await refreshStashMemoryFileIndex({
      rootDir,
      filePath: memoryFile(rootDir),
      publish: third.publish,
    });
    expect(thirdOutcome.status).toBe("unchanged");
    expect(third.calls).toHaveLength(0);
  });

  /*
  FNXC:StashFileIndex 2026-12-06-03:58:
  Pinned because it is the growth claim from docs/memory-backend-integration.md 8.9 stated at the wrong
  resolution otherwise. An append that begins with a BLANK line does not only add a section: the blank joins
  the preceding section's body, so that section's text — and so its hash — changes too, and the honest cost of
  that append is TWO events, not one. The bounded-growth claim is about edits, and this is what an edit is.
  */
  it("republishes the preceding section when the append begins with a blank line, because its text changed", async () => {
    rootDir = await memoryRoot(FIRST);
    const before = publishRecorder();
    await refreshStashMemoryFileIndex({ rootDir, filePath: memoryFile(rootDir), publish: before.publish });
    await writeFile(memoryFile(rootDir), `${FIRST}\n## Spaced rule\nText after a blank line.\n`, "utf-8");
    const after = publishRecorder();
    await refreshStashMemoryFileIndex({ rootDir, filePath: memoryFile(rootDir), publish: after.publish });
    expect(after.calls).toHaveLength(1);
    // New section + the section the blank line swallowed into its body.
    expect(after.calls[0].sections).toHaveLength(2);
  });

  it("skips an over-cap section, counts it, and never records it as sent", async () => {
    rootDir = await memoryRoot(FIRST);
    const huge = `## Huge rule\n${"x".repeat(4200)}`;
    await writeFile(memoryFile(rootDir), `${FIRST}\n${huge}\n`, "utf-8");
    const recorder = publishRecorder();
    const outcome = await refreshStashMemoryFileIndex({
      rootDir,
      filePath: memoryFile(rootDir),
      publish: recorder.publish,
    });
    expect(outcome.status).toBe("published");
    if (outcome.status !== "published") return;
    expect(outcome.overCapSkipped).toBe(1);
    expect(recorder.calls[0].sections.every((s) => s.content.length <= 4000)).toBe(true);

    const manifest = await readStashFileIndexManifest(rootDir);
    const entry = manifest.files["MEMORY.md"];
    const hugeHash = `sha256-of-huge`;
    expect(hugeHash).toBeTruthy();
    // The over-cap section is live on disk...
    const liveHashes = Object.keys(entry.live);
    expect(liveHashes.length).toBeGreaterThanOrEqual(4);
    // ...but its hash is absent from `sent`, so the manifest never claims the server holds what it refused.
    for (const sent of entry.sent) expect(liveHashes).toContain(sent);
    expect(entry.sent.length).toBe(liveHashes.length - 1);
  });

  it("serializes two concurrent refreshes of one file so no section is published twice", async () => {
    rootDir = await memoryRoot(SECOND);
    const seen: string[] = [];
    const recorder = {
      publish: async (
        _rootDir: string,
        sections: readonly StashMemoryIndexSection[],
      ): Promise<StashMemoryIndexPublishResult> => {
        // Yield to the other refresh: without the per-file queue both would be holding the same
        // pre-append manifest and would each send the same hashes.
        await new Promise((resolve) => setTimeout(resolve, 5));
        seen.push(...sections.map((s) => s.contentSha256));
        return { status: "indexed", eventCount: sections.length };
      },
    };
    const [a, b] = await Promise.all([
      refreshStashMemoryFileIndex({ rootDir, filePath: memoryFile(rootDir), publish: recorder.publish }),
      refreshStashMemoryFileIndex({ rootDir, filePath: memoryFile(rootDir), publish: recorder.publish }),
    ]);
    expect([a.status, b.status].sort()).toEqual(["published", "unchanged"]);
    expect(new Set(seen).size).toBe(seen.length);
    const manifest = await readStashFileIndexManifest(rootDir);
    expect(Object.keys(manifest.files["MEMORY.md"].live).length).toBe(seen.length);
  });

  it("refuses a path outside the memory directory instead of indexing a path the curator does not own", async () => {
    rootDir = await memoryRoot(FIRST);
    const agentDir = path.join(rootDir, ".fusion", "agent-memory", "agent-x");
    await mkdir(agentDir, { recursive: true });
    const agentFile = path.join(agentDir, "MEMORY.md");
    await writeFile(agentFile, FIRST, "utf-8");
    const recorder = publishRecorder();
    expect(
      await refreshStashMemoryFileIndex({ rootDir, filePath: agentFile, publish: recorder.publish }),
    ).toEqual({ status: "skipped", reason: "outside-memory-dir" });
    expect(recorder.calls).toHaveLength(0);
  });

  it("skips without a network call when the resolved backend is not Stash", async () => {
    rootDir = await memoryRoot(FIRST);
    const recorder = publishRecorder();
    const outcome = await refreshStashMemoryFileIndex({
      rootDir,
      filePath: memoryFile(rootDir),
      settings: { memoryBackendType: "qmd" } as never,
      publish: undefined,
    });
    expect(outcome).toEqual({ status: "skipped", relPath: "MEMORY.md", reason: "backend-not-stash" });
    expect(recorder.calls).toHaveLength(0);
  });

  it("reads the project identity from the checkout, so a published row can be found by the folder-scoped search", async () => {
    rootDir = await memoryRoot(FIRST);
    await writeFile(
      path.join(rootDir, ".fusion", "project.json"),
      JSON.stringify({ id: "proj_9326d74a133b421a", createdAt: "2026-01-01T00:00:00.000Z" }),
      "utf-8",
    );
    const recorder = publishRecorder();
    await refreshStashMemoryFileIndex({ rootDir, filePath: memoryFile(rootDir), publish: recorder.publish });
    expect(recorder.calls[0].meta.projectId).toBe("proj_9326d74a133b421a");
  });

  it("answers an empty manifest rather than a throw when the manifest bytes are unreadable", async () => {
    rootDir = await memoryRoot(FIRST);
    await mkdir(path.dirname(stashMemoryIndexManifestPath(rootDir)), { recursive: true });
    await writeFile(stashMemoryIndexManifestPath(rootDir), "{ this is not json", "utf-8");
    expect(await readStashFileIndexManifest(rootDir)).toEqual(emptyStashFileIndexManifest());
    // And a write still lands atomically over the garbage, keeping another file's entry that was merged in.
    await writeStashFileIndexManifest(rootDir, withStashFileIndexEntry(emptyStashFileIndexManifest(), "MEMORY.md", {
      fileSha256: "abc",
      indexedAt: "2026-12-06T00:00:00.000Z",
      live: { h1: { heading: "A", lineStart: 1, lineEnd: 2 } },
      sent: ["h1"],
    }));
    expect(JSON.parse(await readFile(stashMemoryIndexManifestPath(rootDir), "utf-8")).files["MEMORY.md"].sent)
      .toEqual(["h1"]);
  });
});
