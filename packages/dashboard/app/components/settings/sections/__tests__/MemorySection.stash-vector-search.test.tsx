// @vitest-environment jsdom
/**
 * FNXC:StashSemanticRecallRow 2026-12-03-13:59 (RUFU-1313):
 * `stashVectorSearch` was schema-only since RUFU-126 while the server read path consumed it
 * (`packages/core/src/memory/memory-backend.ts:2095`), so on a Stash project the flag sat at its
 * `false` default with nothing in the product able to change it. These tests are the reason the card
 * can claim the control exists:
 *
 * - the row renders for `memoryBackendType === "stash"` and for NO other backend — `qmd`, `file` and
 *   `readonly` are each asserted, because the flag is inert outside Stash and a row that leaked into
 *   another backend would advertise a knob that does nothing;
 * - an absent form value renders UNCHECKED (the schema default is false; a row that inherited "on"
 *   would silently turn on network recall);
 * - a click writes the boolean through the functional `setForm` updater in both directions;
 * - the rendered help text states the shipped behavior, including the one-hour negative cache and its
 *   six status codes — asserting rendered copy, not a source comment, so changing the behavior without
 *   updating the operator's explanation fails here;
 * - the row is NOT disabled by `memoryEnabled`, the deliberate difference from the transcript rows,
 *   which are gated because tool exposure is gated; the search path this flag configures is not.
 */
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { MemorySection, type MemorySectionMemoryProps } from "../MemorySection";
import type { SectionBaseProps, SettingsFormState } from "../context";

const LABEL = "Stash semantic recall";
const HELP_NEEDLES = ["two or more words", "keyword", "hour", "401", "403", "404", "405", "501", "503"];

function makeForm(overrides: Partial<SettingsFormState> = {}): SettingsFormState {
  return {
    memoryEnabled: true,
    memoryBackendType: "qmd",
    stashUrl: "",
    ...overrides,
  } as SettingsFormState;
}

function makeMemoryProps(overrides: Partial<MemorySectionMemoryProps> = {}): MemorySectionMemoryProps {
  return {
    memoryCapabilities: { writable: true },
    memoryBackendStatus: { backend: "qmd", writable: true },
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
    ...overrides,
  } as MemorySectionMemoryProps;
}

function renderMemorySection(form: SettingsFormState = makeForm()) {
  const setForm = vi.fn();
  const props: SectionBaseProps & { memory: MemorySectionMemoryProps } = {
    form,
    setForm,
    memory: makeMemoryProps(),
  };
  const view = render(<MemorySection {...props} />);
  return { setForm, view };
}

/** The toggle input, found by label and cross-checked against the settings-key id the field row assigns. */
function semanticRecallInput(): HTMLInputElement {
  const byLabel = screen.getByLabelText(LABEL) as HTMLInputElement;
  const byId = document.getElementById("stashVectorSearch");
  expect(byId).not.toBeNull();
  expect(byId?.isSameNode(byLabel)).toBe(true);
  return byLabel;
}

/** Applies the last functional setForm updater to a base form state. */
function applyLastUpdater(setForm: ReturnType<typeof vi.fn>, base: SettingsFormState): SettingsFormState {
  const calls = setForm.mock.calls;
  const updater = calls[calls.length - 1][0] as (prev: SettingsFormState) => SettingsFormState;
  return updater(base);
}

describe("RUFU-1313 MemorySection Stash semantic recall row", () => {
  it("renders and is labelled when the backend is Stash", () => {
    renderMemorySection(makeForm({ memoryBackendType: "stash" }));
    expect(screen.getByText(LABEL)).toBeInTheDocument();
    expect(semanticRecallInput()).toBeInTheDocument();
  });

  it.each(["qmd", "file", "readonly"] as const)(
    "renders neither the toggle nor its label for the %s backend",
    (backend) => {
      renderMemorySection(makeForm({ memoryBackendType: backend }));
      expect(screen.queryByLabelText(LABEL)).not.toBeInTheDocument();
      expect(document.getElementById("stashVectorSearch")).toBeNull();
      expect(screen.queryByText(LABEL)).not.toBeInTheDocument();
    },
  );

  it("renders unchecked when the form carries no value (schema default is false)", () => {
    renderMemorySection(makeForm({ memoryBackendType: "stash" }));
    expect(semanticRecallInput().checked).toBe(false);
  });

  it("reflects an explicit value: true is checked, false is unchecked", () => {
    const on = renderMemorySection(makeForm({ memoryBackendType: "stash", stashVectorSearch: true }));
    expect(semanticRecallInput().checked).toBe(true);
    on.view.unmount();
    renderMemorySection(makeForm({ memoryBackendType: "stash", stashVectorSearch: false }));
    expect(semanticRecallInput().checked).toBe(false);
  });

  it("a click writes stashVectorSearch through the functional setForm updater, both directions", () => {
    const offToOn = renderMemorySection(makeForm({ memoryBackendType: "stash" }));
    fireEvent.click(semanticRecallInput());
    expect(offToOn.setForm).toHaveBeenCalledWith(expect.any(Function));
    expect(applyLastUpdater(offToOn.setForm, makeForm({ memoryBackendType: "stash" })).stashVectorSearch).toBe(true);
    offToOn.view.unmount();

    const onToOff = renderMemorySection(makeForm({ memoryBackendType: "stash", stashVectorSearch: true }));
    fireEvent.click(semanticRecallInput());
    expect(
      applyLastUpdater(onToOff.setForm, makeForm({ memoryBackendType: "stash", stashVectorSearch: true }))
        .stashVectorSearch,
    ).toBe(false);
  });

  it("the rendered help text states the shipped behavior, not a placeholder", () => {
    renderMemorySection(makeForm({ memoryBackendType: "stash" }));
    const help = screen.getByText((content) => typeof content === "string" && content.includes("meaning-based recall"))?.textContent ?? "";
    expect(help).not.toBe("");
    for (const needle of HELP_NEEDLES) {
      expect(help, `help text names ${needle}`).toContain(needle);
    }
    expect(help).toContain("Default: disabled");
  });

  it("is not disabled when memoryEnabled is false (deliberate difference from the transcript rows)", () => {
    renderMemorySection(makeForm({ memoryBackendType: "stash", memoryEnabled: false }));
    const input = semanticRecallInput();
    expect(input).toBeInTheDocument();
    expect(input.disabled).toBe(false);
    // The transcript rows DO gate on memoryEnabled; this pins that the two rows differ on purpose.
    expect((screen.getByLabelText("Executor session capture") as HTMLInputElement).disabled).toBe(true);
  });
});
