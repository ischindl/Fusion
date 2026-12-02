/*
FNXC:MemorySurfaceTruth 2026-11-18-02:05:
Acceptance for the two surfaces that reported a result the operator never configured.
`POST /api/memory/test` pinned `memoryBackendType: "qmd"` before searching, so a Stash project's test
button probed qmd and echoed the last Stash read outcome as its own verdict; `PUT /api/memory/file`
gated on the configured backend's `writable` capability and then wrote the local workspace, returning
`{ success: true }` with no word about where the bytes went (measured 2026-11-18 with
`memoryBackendType: "stash"`, `memory:stash-read-refused` `code: unreachable` in the same day's audit).
These are pure-function assertions so the decision is covered without booting the dashboard.
*/

import { describe, expect, it } from "vitest";

import {
  describeMemoryFileWrite,
  resolveMemoryTestTarget,
  settingsForMemoryTestTarget,
} from "../memory/memory-surface-truth.js";
import { resolveMemoryBackend } from "../memory/memory-backend.js";
import {
  classifyQmdSearchFailure,
  describeMemoryProjectLaneVerdict,
  describeQmdIndexVerdict,
  evaluateQmdCollectionBinding,
  isQmdCollectionAlreadyExistsMessage,
  isQmdCollectionNotFoundMessage,
  parseQmdCollectionPath,
  sanitizeMemoryTruthDetail,
  MEMORY_PROJECT_LANE_CODES,
  QMD_INDEX_VERDICTS,
  QMD_SEARCH_FAILURE_CODES,
  type MemoryProjectLaneCode,
  type QmdIndexVerdict,
} from "../memory/memory-surface-truth.js";
import { resolveMemoryBackend } from "../memory/memory-backend.js";

describe("resolveMemoryTestTarget — the test button tests what the operator configured", () => {
  it("tests Stash when Stash is configured, even though qmd is installed", () => {
    const target = resolveMemoryTestTarget({ memoryBackendType: "stash" }, true);
    expect(target.testedBackend).toBe("stash");
    expect(target.usedFallback).toBe(false);
    expect(target.notice).toBeNull();
  });

  it("tests the configured backend for every configured type", () => {
    for (const type of ["file", "readonly", "qmd", "stash"]) {
      expect(resolveMemoryTestTarget({ memoryBackendType: type }, true).testedBackend).toBe(type);
    }
  });

  it("falls back to files only for a qmd project whose qmd binary is missing", () => {
    const target = resolveMemoryTestTarget({ memoryBackendType: "qmd" }, false);
    expect(target.testedBackend).toBe("file");
    expect(target.usedFallback).toBe(true);
    expect(target.notice).toContain("qmd");
  });

  it("agrees with resolveMemoryBackend when the setting is absent, instead of inventing a default", () => {
    // The drift this pins: a locally invented "file" default would have disagreed with the resolver,
    // which defaults to "qmd", and the test surface would quietly probe the wrong store.
    expect(resolveMemoryTestTarget(undefined, true).testedBackend).toBe(resolveMemoryBackend().type);
    expect(resolveMemoryTestTarget({}, true).testedBackend).toBe(resolveMemoryBackend({}).type);
  });
});

describe("settingsForMemoryTestTarget — the probe reaches that backend", () => {
  it("passes the caller's settings through untouched when no override is needed", () => {
    const settings = { memoryBackendType: "stash", stashUrl: "http://127.0.0.1:3457" };
    expect(settingsForMemoryTestTarget(settings, resolveMemoryTestTarget(settings, true))).toBe(settings);
  });

  it("overrides only the backend key for the fallback, and never mutates the caller's settings", () => {
    const settings = { memoryBackendType: "qmd", stashUrl: "http://127.0.0.1:3457" };
    const next = settingsForMemoryTestTarget(settings, resolveMemoryTestTarget(settings, false));
    expect(next?.memoryBackendType).toBe("file");
    expect(next?.stashUrl).toBe("http://127.0.0.1:3457");
    expect(settings.memoryBackendType).toBe("qmd");
  });
});

describe("describeMemoryFileWrite — a workspace save says where it landed", () => {
  it("discloses that a Stash project's file save did not reach Stash", () => {
    const truth = describeMemoryFileWrite({ memoryBackendType: "stash" });
    expect(truth.storedIn).toBe("file");
    expect(truth.configuredBackend).toBe("stash");
    expect(truth.diverges).toBe(true);
    expect(truth.notice).toContain("stash");
    expect(truth.notice).toContain("will not appear");
  });

  it("does not cry divergence for a qmd project, whose save the caller re-indexes", () => {
    const truth = describeMemoryFileWrite({ memoryBackendType: "qmd" }, { indexRefreshed: true });
    expect(truth.diverges).toBe(false);
    expect(truth.notice).toBeNull();
  });

  it("reports divergence for a qmd project when the caller did not re-index", () => {
    expect(describeMemoryFileWrite({ memoryBackendType: "qmd" }).diverges).toBe(true);
  });

  it("is quiet for a file project and mirrors the resolver's default otherwise", () => {
    expect(describeMemoryFileWrite({ memoryBackendType: "file" }).diverges).toBe(false);
    expect(describeMemoryFileWrite(undefined).configuredBackend).toBe(resolveMemoryBackend().type);
  });
});

/*
FNXC:MemoryIndexTruth 2026-11-24-06:20 (RUFU-927):
Acceptance for the project-lane verdict vocabulary. Every case below is a state the shipped code could
not tell apart: `qmd collection show` on a collection bound to a pre-move directory, on an absent
collection, and on an answer this build cannot read all reached the agent as the same empty page, and
`fn_memory_search` then asserted "every word token was searched". These assertions are the reason the
closed sets exist: a verdict that cannot be named cannot be reported.
The qmd output shapes here are transcribed from measured `qmd 2.9.0` answers on this host, not invented.
*/
describe("parseQmdCollectionPath — only a real Path line is a path", () => {
  it("reads the measured `collection show` shape", () => {
    const measured = [
      "Collection: fusion-memory-fusion-c5a69b9f0d5c",
      "  Path:     /home/schindler/git/Fusion/.fusion/memory",
      "  Mask:     **/*.md",
      "  Files:    27",
    ].join("\n");
    expect(parseQmdCollectionPath(measured)).toBe("/home/schindler/git/Fusion/.fusion/memory");
  });

  it("normalizes separators and a trailing slash so an equal directory compares equal", () => {
    expect(parseQmdCollectionPath("Path: /a/b/.fusion/memory/")).toBe("/a/b/.fusion/memory");
  });

  it("returns undefined — never a guessed path — for every unreadable shape", () => {
    for (const input of [
      "",
      null,
      undefined,
      "Collection not found: fusion-memory-x-000000000000",
      "qmd 2.9.0 (facd35e)",
      "some unrelated progress line",
      "PATH: /not/the/same/key",
      "  Path:",
    ]) {
      expect(parseQmdCollectionPath(input as string | null | undefined)).toBeUndefined();
    }
  });
});

describe("evaluateQmdCollectionBinding — the four states stay four", () => {
  const expected = "/live/ws/.fusion/memory";

  it("binds only on an exactly equal directory", () => {
    expect(evaluateQmdCollectionBinding({ expectedPath: expected, reportedPath: expected })).toBe("bound");
    expect(evaluateQmdCollectionBinding({ expectedPath: expected, reportedPath: `${expected}/` })).toBe("bound");
  });

  it("calls a path outside the live root `drifted`, which is the moved-workspace signature", () => {
    expect(
      evaluateQmdCollectionBinding({ expectedPath: expected, reportedPath: "/old/ws/.fusion/memory" }),
    ).toBe("drifted");
    // A parent/child directory is still not the same directory — a prefix is not a binding.
    expect(
      evaluateQmdCollectionBinding({ expectedPath: expected, reportedPath: "/live/ws/.fusion" }),
    ).toBe("drifted");
  });

  it("proves `absent` only from qmd naming the collection as not found", () => {
    expect(evaluateQmdCollectionBinding({ expectedPath: expected, collectionNotFound: true })).toBe("absent");
  });

  it("answers `unknown` for an unreadable probe and NEVER `bound`", () => {
    // This is the ratchet: unrecognized output must not be able to report a healthy index.
    expect(evaluateQmdCollectionBinding({ expectedPath: expected })).toBe("unknown");
    expect(evaluateQmdCollectionBinding({ expectedPath: expected, reportedPath: "" })).toBe("unknown");
    expect(evaluateQmdCollectionBinding({ expectedPath: expected, reportedPath: null })).toBe("unknown");
    expect(
      QMD_INDEX_VERDICTS.filter((v) => v === "bound").length,
    ).toBe(1);
  });
});

describe("classifyQmdSearchFailure — a refusal is never an empty result set", () => {
  it("reads `Collection not found` out of a stdout payload, which is how qmd 2.9.0 actually answers", () => {
    // Measured: exit 0, refusal text on STDOUT -> the caller sees a JSON.parse SyntaxError, not a rejection.
    expect(
      classifyQmdSearchFailure({
        message: "Unexpected token C in JSON at position 0",
        stdout: "Collection not found: fusion-memory-saneca-ws-4279eb8f4cee\n",
      }),
    ).toBe("collection-not-found");
  });

  it("names a missing binary as its own code, because its remedy is not the remedy for a missing collection", () => {
    expect(classifyQmdSearchFailure({ code: "ENOENT", message: "spawn qmd ENOENT" })).toBe("binary-missing");
    expect(classifyQmdSearchFailure({ message: "qmd: command not found" })).toBe("binary-missing");
  });

  it("names a deadline, and keeps protocol-error as the honest residue" , () => {
    expect(classifyQmdSearchFailure({ code: "ETIMEDOUT", message: "timed out" })).toBe("timeout");
    expect(classifyQmdSearchFailure({ message: "child was killed", signal: "SIGTERM" })).toBe("timeout");
    expect(classifyQmdSearchFailure({ stdout: "<html>502 Bad Gateway</html>" })).toBe("protocol-error");
    expect(classifyQmdSearchFailure("just a string")).toBe("protocol-error");
    expect(classifyQmdSearchFailure(null)).toBe("protocol-error");
  });

  it("never throws on a hostile payload, because a classifier that throws is a second failure", () => {
    for (const hostile of [undefined, 0, {}, { message: {} }, { stdout: 12 }, { code: Symbol("x") }]) {
      expect(() => classifyQmdSearchFailure(hostile)).not.toThrow();
      expect(QMD_SEARCH_FAILURE_CODES).toContain(classifyQmdSearchFailure(hostile));
    }
  });
});

describe("the two precise qmd registration answers", () => {
  it("accepts qmd's own 'already exists' sentence and NOTHING that merely contains the word", () => {
    // The measured wording (qmd 2.9.0) of the only failure that means "already registered".
    expect(
      isQmdCollectionAlreadyExistsMessage("Collection 'fusion-memory-x-000000000000' already exists."),
    ).toBe(true);
    // The over-broad `/already exists|exists/i` it replaces accepted all of these as a successful
    // registration, which is how a drifted index stayed drifted while the engine believed it had bound.
    for (const notAnExistsAnswer of [
      "no index state exists for this workspace",
      "the collection database does not exist",
      "Error: no such file or directory - index.db does not exist",
      "",
      null,
      undefined,
    ]) {
      expect(isQmdCollectionAlreadyExistsMessage(notAnExistsAnswer as string | null | undefined)).toBe(false);
    }
  });

  it("separates 'not found' from 'already exists' — the two answers have opposite remedies", () => {
    expect(isQmdCollectionNotFoundMessage("Collection not found: fusion-memory-x-000")).toBe(true);
    expect(isQmdCollectionNotFoundMessage("Collection 'x' already exists.")).toBe(false);
    expect(isQmdCollectionAlreadyExistsMessage("Collection not found: x")).toBe(false);
  });
});

describe("sanitizeMemoryTruthDetail — codes-only discipline on a human-readable channel", () => {
  it("collapses to one line and truncates instead of streaming a response body", () => {
    const long = `line one\nline two\n${"x".repeat(500)}`;
    const clean = sanitizeMemoryTruthDetail(long);
    expect(clean).toBeDefined();
    expect(clean).not.toContain("\n");
    expect(clean!.length).toBeLessThanOrEqual(180);
    expect(clean!.endsWith("...")).toBe(true);
  });

  it("redacts credentials of every shipped shape instead of echoing them into an agent answer", () => {
    const cases: Array<[string, string]> = [
      ["Authorization: Bearer sk-live-abcdefghijklmnop", "Authorization=[redacted]"],
      ["authorization=bearer abc.def.ghi", "authorization=[redacted]"],
      ["GET https://user:hunter2@stash.internal/api", "[redacted]@stash.internal/api"],
      ["cookie: session=deadbeefcafebabe", "cookie=[redacted]"],
      ["api_key: 1234567890abcdef", "api_key=[redacted]"],
    ];
    for (const [raw, expectedFragment] of cases) {
      const out = sanitizeMemoryTruthDetail(raw)!;
      expect(out).toContain(expectedFragment);
      expect(out).not.toMatch(/hunter2|deadbeefcafebabe|sk-live-abcdefghijklmnop|abc\.def\.ghi/);
    }
  });

  it("is undefined for nothing, so an absent cause stays absent rather than becoming an empty string", () => {
    expect(sanitizeMemoryTruthDetail(undefined)).toBeUndefined();
    expect(sanitizeMemoryTruthDetail("")).toBeUndefined();
    expect(sanitizeMemoryTruthDetail("   \n  ")).toBeUndefined();
  });
});

describe("describeQmdIndexVerdict — exactly one sentence per verdict, and they are distinct", () => {
  const ctx = {
    collectionName: "fusion-memory-ws-4279eb8f4cee",
    memoryDir: "/live/ws/.fusion/memory",
    reportedPath: "/old/ws/.fusion/memory",
  };

  it("renders a distinct non-empty single-line sentence for every closed verdict", () => {
    const sentences = new Map<QmdIndexVerdict, string>();
    for (const verdict of QMD_INDEX_VERDICTS) {
      const s = describeQmdIndexVerdict(verdict, ctx);
      expect(s.length).toBeGreaterThan(0);
      expect(s).not.toContain("\n");
      sentences.set(verdict, s);
    }
    const values = [...sentences.values()];
    expect(new Set(values).size).toBe(values.length);
    // The drifted sentence must carry BOTH directories: those paths ARE the diagnosis.
    expect(sentences.get("drifted")).toContain("/old/ws/.fusion/memory");
    expect(sentences.get("drifted")).toContain("/live/ws/.fusion/memory");
    expect(sentences.get("absent")).toContain("fusion-memory-ws-4279eb8f4cee");
    expect(sentences.get("unknown")).toContain("cannot read");
  });

  it("never invents a path it was not given", () => {
    const s = describeQmdIndexVerdict("drifted", { collectionName: "c", memoryDir: "/live" });
    expect(s).toContain("a different directory");
    expect(s).not.toMatch(/\/old\//);
  });

  it("tolerates an absent context instead of throwing at a renderer", () => {
    expect(() => describeQmdIndexVerdict("absent")).not.toThrow();
    expect(describeQmdIndexVerdict("absent")).toContain("project memory index");
  });
});

describe("describeMemoryProjectLaneVerdict — the agent-facing refusal line", () => {
  it("says nothing for a lane that answered", () => {
    expect(describeMemoryProjectLaneVerdict({ status: "answered", code: "answered" })).toBe("");
  });

  it("renders exactly one distinct sentence for every degraded code, and none of them is an empty answer", () => {
    const degradedCodes = MEMORY_PROJECT_LANE_CODES.filter((c) => c !== "answered");
    const sentences = degradedCodes.map((code) =>
      describeMemoryProjectLaneVerdict({ status: "degraded", code }),
    );
    for (const s of sentences) {
      expect(s.length).toBeGreaterThan(0);
      expect(s).not.toContain("\n");
      // The whole point of the axis: a refusal must never read like "nothing was found".
      expect(s.toLowerCase()).not.toMatch(/\bno results\b|\bnone\b|no-token-match/);
    }
    expect(new Set(sentences).size).toBe(sentences.length);
  });

  it("prefers the binding verdict's specific sentence over the generic failure line, keeping both paths", () => {
    const s = describeMemoryProjectLaneVerdict({
      status: "degraded",
      code: "collection-drifted",
      indexVerdict: "drifted",
      collectionName: "fusion-memory-ws-4279eb8f4cee",
      memoryDir: "/live/ws/.fusion/memory",
      reportedPath: "/old/ws/.fusion/memory",
    });
    expect(s).toContain("/old/ws/.fusion/memory");
    expect(s).toContain("/live/ws/.fusion/memory");
  });

  it("names where the rows in the SAME answer came from, which is the case that hid the bug", () => {
    const s = describeMemoryProjectLaneVerdict({
      status: "degraded",
      code: "collection-not-found",
      collectionName: "fusion-memory-ws-4279eb8f4cee",
      memoryDir: "/live/ws/.fusion/memory",
      fallbackRowCount: 15,
    });
    expect(s).toContain("15 project result(s)");
    expect(s).toContain("local memory file scan");
  });

  it("closes the vocabulary so a new code cannot be added without a sentence", () => {
    for (const code of MEMORY_PROJECT_LANE_CODES) {
      const rendered = describeMemoryProjectLaneVerdict({
        status: code === "answered" ? "answered" : "degraded",
        code: code as MemoryProjectLaneCode,
      });
      if (code === "answered") {
        expect(rendered).toBe("");
      } else {
        expect(rendered.length).toBeGreaterThan(0);
      }
    }
  });
});
