// @vitest-environment jsdom
/*
FNXC:MemoryIndexTruth 2026-11-24-11:00 (RUFU-927):
What the operator SEES about a project index that stopped belonging to its workspace. The measurement is
core's; this proves the MOUNT, which is the part that can silently fail: a verdict computed correctly and
never rendered leaves the page saying only "qmd is installed" — the sentence that misled for this whole
card — while every project-lane read answers empty.

Both directory paths must appear for a drift, because a drift IS that pair and the repair is naming where
the binding should point. A bound index must render nothing: this line exists to say "something is wrong
with your index" and silence is its correct healthy form.
*/
import { cleanup, render, screen } from "@testing-library/react";
import * as jestDomMatchers from "@testing-library/jest-dom/matchers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemorySection } from "../MemorySection";
import type { MemorySectionMemoryProps } from "../MemorySection";
import type { SettingsFormState } from "../context";
import type { MemoryBackendStatus } from "../../../../api/system/memory.js";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, def?: unknown, opts?: Record<string, unknown>) => {
      if (typeof def !== "string") return key;
      return def.replace(/\{\{(\w+)\}\}/g, (_m: string, k: string) => String(opts?.[k] ?? ""));
    },
  }),
}));

expect.extend(jestDomMatchers);

afterEach(() => cleanup());

const memoryProps: MemorySectionMemoryProps = {
  memoryCapabilities: null,
  memoryBackendStatus: null,
  memoryBackendLoading: false,
  memoryBackendError: null,
  memoryFiles: [],
  selectedMemoryPath: "",
  setSelectedMemoryPath: vi.fn(),
  memoryContent: "",
  setMemoryContent: vi.fn(),
  memoryLoading: false,
  memoryDirty: false,
  setMemoryDirty: vi.fn(),
  memoryTestQuery: "geda",
  setMemoryTestQuery: vi.fn(),
  memoryTestLoading: false,
  memoryTestResult: null,
  qmdInstallLoading: false,
  dreamRunning: false,
  memoryCompactLoading: false,
  onInstallQmd: vi.fn(),
  onTestMemoryRetrieval: vi.fn(),
  onDreamNow: vi.fn(),
  onCompactMemory: vi.fn(),
  onSaveMemory: vi.fn(),
};

function statusWith(
  qmdIndex: MemoryBackendStatus["qmdIndex"],
): MemorySectionMemoryProps {
  return {
    ...memoryProps,
    memoryBackendStatus: {
      currentBackend: "qmd",
      capabilities: {
        readable: true,
        writable: true,
        supportsAtomicWrite: true,
        hasConflictResolution: false,
        persistent: true,
      },
      availableBackends: ["file", "qmd"],
      qmdAvailable: true,
      qmdInstallCommand: "",
      qmdIndex,
    },
  };
}

const drifted = {
  verdict: "drifted" as const,
  collectionName: "fusion-memory-fusion-80a31f060f1e",
  memoryDir: "/home/op/git/Fusion/.fusion/memory",
  reportedPath: "/home/op/fusion/.fusion/memory",
  sentence:
    "Project memory index fusion-memory-fusion-80a31f060f1e points at /home/op/fusion/.fusion/memory instead of /home/op/git/Fusion/.fusion/memory.",
  checkedAt: "2026-11-25T10:00:00.000Z",
  fromCache: false,
};

function renderWith(memory: MemorySectionMemoryProps) {
  render(
    <MemorySection
      form={{ memoryEnabled: true } as SettingsFormState}
      setForm={vi.fn()}
      memory={memory}
    />,
  );
}

describe("MemorySection shows the qmd index verdict (RUFU-927)", () => {
  it("a drifted index states the verdict and shows BOTH directory paths", () => {
    renderWith(statusWith(drifted));

    const line = screen.getByText(/points at/, { exact: false });
    expect(line).toBeInTheDocument();
    // The pair is the diagnosis: naming only the collection, or only the live root, is not actionable.
    expect(line.textContent).toContain(drifted.sentence);
    expect(line.textContent).toContain(drifted.reportedPath!);
    expect(line.textContent).toContain(drifted.memoryDir);
    expect(line.textContent).toContain(drifted.collectionName);
  });

  it("a bound index renders nothing — silence is its healthy form", () => {
    renderWith(statusWith({ ...drifted, verdict: "bound", reportedPath: drifted.memoryDir }));

    expect(screen.queryByText(/points at/)).toBeNull();
    expect(screen.queryByText(/does not exist/)).toBeNull();
  });

  it("an absent collection says so, without inventing a path it never measured", () => {
    renderWith(
      statusWith({
        ...drifted,
        verdict: "absent",
        reportedPath: null,
        sentence: `Project memory index ${drifted.collectionName} does not exist.`,
      }),
    );

    const line = screen.getByText(/does not exist/, { exact: false });
    expect(line.textContent).toContain("does not exist");
    // No "instead of" clause: a path qmd never reported must not appear as though it had been read.
    expect(line.textContent).not.toContain(drifted.reportedPath!);
  });
});
