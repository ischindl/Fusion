// @vitest-environment jsdom
/*
FNXC:StashScopeDiscoverUI 2026-12-04-21:05 (operator decision, same day):
The MOUNT is the requirement, not the component. `StashScopeDiscover.test.tsx` proves the affordance behaves;
these cases prove it is actually reachable on the surface the operator uses, that it appears only beside the
row it fills (a scope lookup on a qmd/file/read-only backend could only answer "no such setting"), and that
the adopted value reaches the modal's single write path — `setForm`, i.e. the same route a typed UUID takes
to the settings revision history. A shared component nothing mounts would pass every unit test while the
operator still pasted UUIDs out of a terminal.
*/
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as jestDomMatchers from "@testing-library/jest-dom/matchers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, def?: unknown, opts?: Record<string, unknown>) => {
      if (typeof def !== "string") return key;
      return def.replace(/\{\{(\w+)\}\}/g, (_m: string, k: string) => String(opts?.[k] ?? ""));
    },
  }),
}));

const discoverMock = vi.hoisted(() => vi.fn());

// Spread, not replacement: `MemoryStashScopeNotice` (mounted by this section) imports
// `stashScopeDroppedCount` from the same module, and a factory returning one export would break it.
vi.mock("../../../../api/system/memory.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../api/system/memory.js")>();
  return { ...actual, discoverStashScope: discoverMock };
});

expect.extend(jestDomMatchers);

import { MemorySection } from "../MemorySection";
import type { MemorySectionMemoryProps } from "../MemorySection";
import type { SettingsFormState } from "../context";

afterEach(() => cleanup());
beforeEach(() => discoverMock.mockReset());

const SCOPE = "11111111-1111-4111-8111-111111111111";

const memoryProps: MemorySectionMemoryProps = {
  projectId: "p-1",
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
  memoryTestQuery: "",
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

function renderWith(backendType: string, setForm = vi.fn()) {
  render(
    <MemorySection
      form={{ memoryEnabled: true, memoryBackendType: backendType } as SettingsFormState}
      setForm={setForm}
      memory={memoryProps}
    />,
  );
  return setForm;
}

describe("Stash scope affordance on the Memory settings surface", () => {
  it("offers the lookup on a Stash project and fills the form through setForm", async () => {
    discoverMock.mockResolvedValue({ outcome: "adopted", scopeUserId: SCOPE, appliedToSettings: false, currentConfigured: null });
    const setForm = renderWith("stash");

    fireEvent.click(screen.getByRole("button", { name: /Find scope in Stash/i }));

    await waitFor(() => expect(discoverMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(setForm).toHaveBeenCalled());
    const updater = setForm.mock.calls.at(-1)?.[0] as (prev: SettingsFormState) => SettingsFormState;
    expect(updater({} as SettingsFormState)).toMatchObject({ stashScopeUserId: SCOPE });
    expect(await screen.findByText(/Nothing is stored until you press Save/i)).toBeInTheDocument();
  });

  it.each(["qmd", "file", "readonly"])("keeps the lookup off the %s backend, which has no scope to find", (backendType) => {
    renderWith(backendType);

    expect(screen.queryByRole("button", { name: /Find scope in Stash/i })).not.toBeInTheDocument();
    expect(discoverMock).not.toHaveBeenCalled();
  });
});
