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
import userEvent from "@testing-library/user-event";
import { useState } from "react";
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

/*
FNXC:StashScopeDiscoverMountState 2026-12-07-00:53 (RUFU-1353, acceptance 5):
The case above asserts that a `setForm` UPDATER would carry the value — it calls the captured updater by
hand against `{}`. That is one step removed from the screen: it cannot see the field, so it cannot see the
field stay put. Acceptance 5 asks the opposite question for the two outcomes that must NOT write (`ambiguous`,
a refusal), and this repo's standing rule names why the tool choice matters — `fireEvent.change` sets a value
without the node needing to stay mounted, so it cannot catch a subtree that is remounted out from under a
typing operator. So these cases mount a REAL form (state lives in the harness, as it lives in the modal),
type with real per-character `userEvent`, and assert the rendered input's own value.

Harness is module scope on purpose: a component declared inside a test body would itself remount its subtree
on every parent render, which is the exact defect class under test here.
*/
function StatefulMemorySection({ initialScope = "" }: { initialScope?: string }) {
  const [form, setForm] = useState<SettingsFormState>({
    memoryEnabled: true,
    memoryBackendType: "stash",
    stashScopeUserId: initialScope,
  } as SettingsFormState);
  return <MemorySection form={form} setForm={setForm} memory={memoryProps} />;
}

describe("Stash scope affordance leaves the field alone unless the operator chooses", () => {
  const scopeField = () => screen.getByLabelText(/Stash project scope/i) as HTMLInputElement;

  it("keeps a typed value character for character while the lookup lists candidates, then adopts only the picked one", async () => {
    discoverMock.mockResolvedValue({
      outcome: "ambiguous",
      candidates: [
        { workspaceId: "w-a", name: "Fusion", scopeUserId: SCOPE },
        { workspaceId: "w-b", name: "rozvrh", scopeUserId: "22222222-2222-4222-8222-222222222222" },
      ],
      appliedToSettings: false,
      currentConfigured: null,
    });
    const user = userEvent.setup();
    render(<StatefulMemorySection />);

    const input = scopeField();
    await user.type(input, "8f2a");
    expect(scopeField().value).toBe("8f2a");

    await user.click(screen.getByRole("button", { name: /Find scope in Stash/i }));

    // Both candidates are offered by name and nothing is chosen for the operator.
    expect(await screen.findByRole("button", { name: /Use Fusion/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Use rozvrh/i })).toBeInTheDocument();
    expect(scopeField().value).toBe("8f2a");
    // The result render reconciled the SAME input node rather than replacing it — the subtree was not
    // remounted out from under the operator who was mid-typing (the defect `fireEvent.change` cannot see).
    expect(scopeField()).toBe(input);

    await user.click(screen.getByRole("button", { name: /Use rozvrh/i }));
    await waitFor(() => expect(scopeField().value).toBe("22222222-2222-4222-8222-222222222222"));
  });

  it.each(["refused-auth", "key-unresolved", "refused-scope", "no-connection"])(
    "names the %s refusal and does not touch the field",
    async (code) => {
      discoverMock.mockResolvedValue({ outcome: code, appliedToSettings: false, currentConfigured: null });
      const user = userEvent.setup();
      render(<StatefulMemorySection initialScope="typed-partial-value" />);

      await user.click(screen.getByRole("button", { name: /Find scope in Stash/i }));

      await waitFor(() => expect(document.querySelector(`[data-outcome="${code}"]`)).toBeTruthy());
      // A refusal that rendered but silently filled or cleared the field would be worse than no button.
      expect(scopeField().value).toBe("typed-partial-value");
    },
  );

  it("writes the adopted scope into the rendered field, and still persists nothing by itself", async () => {
    discoverMock.mockResolvedValue({ outcome: "adopted", scopeUserId: SCOPE, appliedToSettings: false, currentConfigured: null });
    const user = userEvent.setup();
    render(<StatefulMemorySection />);

    await user.click(screen.getByRole("button", { name: /Find scope in Stash/i }));

    await waitFor(() => expect(scopeField().value).toBe(SCOPE));
    expect(await screen.findByText(/Nothing is stored until you press Save/i)).toBeInTheDocument();
    // The memory Save handler is the only persistence path and it did not run.
    expect(memoryProps.onSaveMemory).not.toHaveBeenCalled();
  });
});
