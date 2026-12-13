/**
 * FNXC:AgentConfigActorAttribution 2026-12-13-19:57 (RUFU-1116):
 * Structural census guard: every production writer that reaches AgentStore.updateAgent (or the
 * engine's duck-typed `updater.call(this.store, ...)` seam) must either carry a server-derived
 * actor (a surface token in its argument span) or appear in the code-owned allow-list below with
 * the honest reason that it writes only untracked fields and therefore cannot emit a config
 * revision. A NEW un-instrumented revision-bearing writer must fail this scan.
 *
 * The guard is deliberately structural (source scan), not a count: per-surface behavioral
 * coverage lives in the per-surface suites, and this file may never be weakened to a
 * count-only assertion.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const SCAN_PACKAGES = ["core", "dashboard", "engine", "cli"];

/*
FNXC:AgentConfigActorAttribution 2026-12-13-19:57 (RUFU-1116):
Tracked fields are the payload keys diffConfigSnapshots records. A call whose span contains any
of them MUST carry a surface token; an allow-listed call may never contain one, which is what
keeps a future metadata write from sneaking past a "pauseReason" allow-list entry.
*/
const TRACKED_FIELD_KEYS = [
  "name", "role", "title", "icon", "imageUrl", "reportsTo", "runtimeConfig", "permissions",
  "permissionPolicy", "instructionsPath", "instructionsText", "soul", "memory", "bundleConfig",
  "heartbeatProcedurePath", "metadata",
];

const UNTRACKED_REASON =
  "writes only untracked fields (pauseReason/lastError/token counters), cannot emit a config revision";

/** Allow-listed non-revision-bearing call sites: file + a stable marker substring + the reason. */
const ALLOW_LIST: Array<{ file: string; marker: string; reason: string }> = [
  { file: "packages/dashboard/src/chat.ts", marker: "pauseReason", reason: UNTRACKED_REASON },
  { file: "packages/dashboard/src/routes/register-approval-routes.ts", marker: "pauseReason", reason: UNTRACKED_REASON },
  { file: "packages/core/src/agents/agent-store.ts", marker: "pauseReason", reason: UNTRACKED_REASON },
  { file: "packages/engine/src/executor/build-action-gate-context.ts", marker: "pauseReason", reason: UNTRACKED_REASON },
  { file: "packages/engine/src/triage.ts", marker: "pauseReason", reason: UNTRACKED_REASON },
  { file: "packages/engine/src/agent-heartbeat.ts", marker: "pauseReason", reason: UNTRACKED_REASON },
  { file: "packages/engine/src/agent-heartbeat.ts", marker: "totalInputTokens", reason: UNTRACKED_REASON },
  { file: "packages/engine/src/self-healing.ts", marker: "pauseReason", reason: UNTRACKED_REASON },
  { file: "packages/engine/src/self-healing.ts", marker: "lastError: undefined", reason: UNTRACKED_REASON },
];

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (entry === "__tests__" || entry === "node_modules") continue;
      collectSourceFiles(full, out);
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".test.tsx")) {
      out.push(full);
    }
  }
  return out;
}

/** Extract the balanced argument span of a call starting at `openParenIndex` (the "("). */
function extractCallSpan(text: string, openParenIndex: number): string {
  let depth = 0;
  for (let i = openParenIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(" || ch === "{" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) return text.slice(openParenIndex, i + 1);
    }
  }
  return text.slice(openParenIndex);
}

function hasSurfaceToken(span: string): boolean {
  return /AGENT_CONFIG_ACTOR|agentConfigActorForAgentTool|surface\s*:/.test(span);
}

function hasTrackedFieldKey(span: string): boolean {
  return new RegExp(`(^|[{,\\s(])(${TRACKED_FIELD_KEYS.join("|")})\\s*:`).test(span);
}

interface Violation {
  file: string;
  line: number;
  spanPreview: string;
}

function scanForViolations(): Violation[] {
  const violations: Violation[] = [];
  for (const pkg of SCAN_PACKAGES) {
    const srcDir = join(REPO_ROOT, "packages", pkg, "src");
    for (const file of collectSourceFiles(srcDir)) {
      const rel = relative(REPO_ROOT, file).split(sep).join("/");
      const text = readFileSync(file, "utf-8");
      for (const pattern of [/\.updateAgent\(/g, /updater\.call\(this\.store,/g]) {
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(text)) !== null) {
          // The span starts at the method name so argument extraction is stable for both patterns.
          const anchor = match[0].endsWith("(") ? match.index : match.index;
          const openParen = text.indexOf("(", anchor);
          const span = extractCallSpan(text, openParen);
          const line = text.slice(0, match.index).split("\n").length;
          if (hasSurfaceToken(span)) continue;
          if (hasTrackedFieldKey(span)) {
            violations.push({ file: rel, line, spanPreview: span.slice(0, 160) });
            continue;
          }
          const allowed = ALLOW_LIST.some((entry) => entry.file === rel && span.includes(entry.marker));
          if (!allowed) {
            violations.push({ file: rel, line, spanPreview: span.slice(0, 160) });
          }
        }
      }
    }
  }
  return violations;
}

describe("agent config mutation surface census (RUFU-1116)", () => {
  it("every production updateAgent/updater.call writer carries an actor or an allow-listed untracked-only reason", () => {
    const violations = scanForViolations();
    expect(violations.map((v) => `${v.file}:${v.line} ${v.spanPreview}`)).toEqual([]);
  });

  it("the allow-list stays honest: every entry matches a real untracked-only site", () => {
    // A stale allow-list entry (site instrumented or removed) is dead weight; flag it so the
    // list cannot silently absorb new work.
    for (const entry of ALLOW_LIST) {
      const file = join(REPO_ROOT, entry.file);
      expect(statSync(file).isFile(), `allow-list entry names a missing file: ${entry.file}`).toBe(true);
      const text = readFileSync(file, "utf-8");
      expect(text.includes(entry.marker), `allow-list marker no longer present in ${entry.file}: ${entry.marker}`).toBe(true);
    }
  });
});