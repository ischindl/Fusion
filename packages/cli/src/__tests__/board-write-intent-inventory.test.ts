/*
FNXC:BoardBackendIdentity 2026-12-12-18:40 (RUFU-997):
Call-site inventory ratchet for the board-write gate. Every `withBoardWrite(` and
`resolveBoardContext(` occurrence in `commands/task.ts` must appear in the declared write or read set
with its intent, so a 36th call site cannot arrive ungated (a write site that forgets its `writes`
intent would silently skip the foreign-board gate and the `Board:` line, which is exactly the silence
this card removes). Ratchet style follows the repo's inventory guards (e.g.
`packages/engine/src/__tests__/engine-no-blocking-shellout.test.ts`): declared sets are exact
multisets, so both a new site and an intent flip on an existing site fail the test.

The declared census was re-measured against the delivered tree: 35 sites = 20 `withBoardWrite`
(18 write + 2 read) + 15 `resolveBoardContext` (11 write + 4 read).
*/
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../commands/task.ts", import.meta.url), "utf8");

interface DeclaredSite {
  wrapper: "withBoardWrite" | "resolveBoardContext";
  /** The action literal (withBoardWrite) or the id/key argument (resolveBoardContext). */
  key: string;
  /** True = write intent (gate + `Board:` line), false = pure read. */
  writes: boolean;
}

const DECLARED_SITES: DeclaredSite[] = [
  // withBoardWrite — 18 write sites
  { wrapper: "withBoardWrite", key: "update step", writes: true },
  { wrapper: "withBoardWrite", key: "update dependencies", writes: true },
  { wrapper: "withBoardWrite", key: "rename task", writes: true },
  { wrapper: "withBoardWrite", key: "log entry", writes: true },
  { wrapper: "withBoardWrite", key: "set node override", writes: true },
  { wrapper: "withBoardWrite", key: "clear node override", writes: true },
  { wrapper: "withBoardWrite", key: "attach file", writes: true },
  { wrapper: "withBoardWrite", key: "pause task", writes: true },
  { wrapper: "withBoardWrite", key: "unpause task", writes: true },
  { wrapper: "withBoardWrite", key: "boost task", writes: true },
  { wrapper: "withBoardWrite", key: "move task", writes: true },
  { wrapper: "withBoardWrite", key: "close outside the workflow", writes: true },
  { wrapper: "withBoardWrite", key: "duplicate task", writes: true },
  { wrapper: "withBoardWrite", key: "refine task", writes: true },
  { wrapper: "withBoardWrite", key: "archive task", writes: true },
  { wrapper: "withBoardWrite", key: "unarchive task", writes: true },
  { wrapper: "withBoardWrite", key: "add comment", writes: true },
  { wrapper: "withBoardWrite", key: "add steering comment", writes: true },
  // withBoardWrite — 2 read sites
  { wrapper: "withBoardWrite", key: "read task", writes: false },
  { wrapper: "withBoardWrite", key: "read comments", writes: false },
  // resolveBoardContext — 11 write sites (`untitled` is write-intent because `--fix` mutates titles)
  { wrapper: "resolveBoardContext", key: '"create"', writes: true },
  { wrapper: "resolveBoardContext", key: '"untitled"', writes: true },
  { wrapper: "resolveBoardContext", key: "id", writes: true }, // reconcile
  { wrapper: "resolveBoardContext", key: "id", writes: true }, // workspace-restore
  { wrapper: "resolveBoardContext", key: "id", writes: true }, // merge
  { wrapper: "resolveBoardContext", key: "id", writes: true }, // retry
  { wrapper: "resolveBoardContext", key: "id", writes: true }, // delete
  { wrapper: "resolveBoardContext", key: '"import"', writes: true }, // GitHub interactive
  { wrapper: "resolveBoardContext", key: '"import"', writes: true }, // GitHub
  { wrapper: "resolveBoardContext", key: '"import"', writes: true }, // GitLab
  { wrapper: "resolveBoardContext", key: '"plan"', writes: true },
  // resolveBoardContext — 4 read sites
  { wrapper: "resolveBoardContext", key: '"list"', writes: false },
  { wrapper: "resolveBoardContext", key: '"lock-census"', writes: false },
  { wrapper: "resolveBoardContext", key: '"stale-verdict-census"', writes: false },
  { wrapper: "resolveBoardContext", key: "id", writes: false }, // logs
];

function siteKey(site: DeclaredSite): string {
  return `${site.wrapper}|${site.key}|${site.writes ? "write" : "read"}`;
}

function multiset(keys: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

describe("board write-intent call-site inventory (RUFU-997)", () => {
  it("parses every withBoardWrite call site with its action and intent", () => {
    const parsed = [
      ...source.matchAll(/withBoardWrite\([^,]+, \{ id, action: "([^"]+)"(?:, writes: false)? \}/g),
    ].map((match) => `withBoardWrite|${match[1]}|${match[0].includes("writes: false") ? "read" : "write"}`);
    expect(parsed.length).toBe(20);
    expect(multiset(parsed)).toEqual(multiset(DECLARED_SITES.filter((s) => s.wrapper === "withBoardWrite").map(siteKey)));
  });

  it("parses every resolveBoardContext call site with its key and intent (definition excluded)", () => {
    // The `async function resolveBoardContext(` definition line is excluded by requiring the call
    // shape `resolveBoardContext(projectName, <key>, <boolean>,`.
    const parsed = [
      ...source.matchAll(/resolveBoardContext\(projectName, ([^,]+), (true|false),/g),
    ].map((match) => `resolveBoardContext|${match[1].trim()}|${match[2] === "true" ? "write" : "read"}`);
    expect(parsed.length).toBe(15);
    expect(multiset(parsed)).toEqual(multiset(DECLARED_SITES.filter((s) => s.wrapper === "resolveBoardContext").map(siteKey)));
  });

  it("names all 35 sites and leaves no ungated occurrence behind", () => {
    const total = DECLARED_SITES.length;
    expect(total).toBe(35);
    // Any occurrence of either wrapper that neither pattern above matched is an ungated site.
    const withBoardWriteOccurrences = (source.match(/withBoardWrite\(/g) ?? []).length;
    const resolveBoardContextOccurrences = (source.match(/resolveBoardContext\(/g) ?? []).length;
    // withBoardWrite's definition is `withBoardWrite<T>(`, so the literal does not match it:
    // 20 occurrences are exactly the 20 call sites. resolveBoardContext adds its definition line.
    expect(withBoardWriteOccurrences).toBe(20);
    expect(resolveBoardContextOccurrences).toBe(15 + 1);
  });

  it("keeps zero ad-hoc fresh-resolveBackend backend lines in commands/task.ts (RUFU-795 unified)", () => {
    // The unified `Board:` line prints from the booted backend (context.backend); a second
    // backend-naming spelling resolved by a fresh resolveBackend() call is forbidden.
    expect(source).not.toContain("describeBackendForLog(resolveBackend())");
  });
});
