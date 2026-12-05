// @vitest-environment jsdom
/**
 * FNXC:StashLegacyReadLaneRow 2026-12-05-20:21 (RUFU-1352):
 * RUFU-1348 shipped `stashLegacyPersonalReadLane` as the discharge for its temporary dual-read lane, and the
 * discharge had no door: the flag was read at `packages/core/src/memory/memory-backend.ts:2111` and declared
 * in the schema, while `grep stashLegacyPersonalReadLane packages/dashboard` answered zero files — the only
 * remaining way to flip it was a whole-settings-object write, the last-write-wins footgun the operator is
 * warned about elsewhere in this same section. These tests are what lets the card claim a door exists:
 *
 * - the row renders for `memoryBackendType === "stash"` and for NO other backend (`qmd`, `file`, `readonly`
 *   each asserted): outside Stash there is no second lane, and a leaked row would advertise a dead knob;
 * - **an absent form value renders CHECKED.** The schema default is `true`, so this is the whole deliverable:
 *   a row written like its `stashVectorSearch` sibling (`=== true`) would render unchecked on an unset project
 *   and advertise an off lane while two Stash requests still ran per search. One assertion here fails against
 *   the naive copy of the sibling row, which is why it is stated twice (unset, and after an explicit clear);
 * - a click writes the boolean through the functional `setForm` updater in BOTH directions, so retirement and
 *   its reversal take the same per-key revision-tracked path every other memory setting uses;
 * - the rendered help text states the shipped behavior read from `dualLaneActive()` and the merge path
 *   (`packages/core/src/memory/memory-backend-stash.ts:1752-1777`): two requests while a scope is set, one
 *   when not, the scoped-only half past the budget, and the default. Asserting rendered copy, not a comment.
 */
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { MemorySection, type MemorySectionMemoryProps } from "../MemorySection";
import type { SectionBaseProps, SettingsFormState } from "../context";

const LABEL = "Stash legacy personal read lane";
const FIELD_ID = "stashLegacyPersonalReadLane";
const HELP_NEEDLES = [
  "asks twice",
  "without it",
  "merged",
  "deduplicated",
  "one store and one request",
  "4-second",
  "Default: enabled",
];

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
function legacyLaneInput(): HTMLInputElement {
  const byLabel = screen.getByLabelText(LABEL) as HTMLInputElement;
  const byId = document.getElementById(FIELD_ID);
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

describe("RUFU-1352 MemorySection Stash legacy read lane row", () => {
  it("renders and is labelled when the backend is Stash", () => {
    renderMemorySection(makeForm({ memoryBackendType: "stash" }));
    expect(screen.getByText(LABEL)).toBeInTheDocument();
    expect(legacyLaneInput()).toBeInTheDocument();
  });

  it.each(["qmd", "file", "readonly"] as const)(
    "renders neither the toggle nor its label for the %s backend",
    (backend) => {
      renderMemorySection(makeForm({ memoryBackendType: backend }));
      expect(screen.queryByLabelText(LABEL)).not.toBeInTheDocument();
      expect(document.getElementById(FIELD_ID)).toBeNull();
      expect(screen.queryByText(LABEL)).not.toBeInTheDocument();
    },
  );

  it("renders CHECKED when the form carries no value, because the resolved default is an active lane", () => {
    renderMemorySection(makeForm({ memoryBackendType: "stash" }));
    expect(legacyLaneInput().checked).toBe(true);
  });

  it("renders CHECKED after an override was cleared back to absent (undefined is not off)", () => {
    renderMemorySection(makeForm({ memoryBackendType: "stash", stashLegacyPersonalReadLane: undefined }));
    expect(legacyLaneInput().checked).toBe(true);
  });

  it("reflects an explicit value: true is checked, false is unchecked", () => {
    const on = renderMemorySection(makeForm({ memoryBackendType: "stash", stashLegacyPersonalReadLane: true }));
    expect(legacyLaneInput().checked).toBe(true);
    on.view.unmount();
    renderMemorySection(makeForm({ memoryBackendType: "stash", stashLegacyPersonalReadLane: false }));
    expect(legacyLaneInput().checked).toBe(false);
  });

  it("a click writes stashLegacyPersonalReadLane through the functional setForm updater, both directions", () => {
    const onToOff = renderMemorySection(makeForm({ memoryBackendType: "stash" }));
    fireEvent.click(legacyLaneInput());
    expect(onToOff.setForm).toHaveBeenCalledWith(expect.any(Function));
    expect(
      applyLastUpdater(onToOff.setForm, makeForm({ memoryBackendType: "stash" })).stashLegacyPersonalReadLane,
    ).toBe(false);
    onToOff.view.unmount();

    const offToOn = renderMemorySection(
      makeForm({ memoryBackendType: "stash", stashLegacyPersonalReadLane: false }),
    );
    fireEvent.click(legacyLaneInput());
    expect(
      applyLastUpdater(offToOn.setForm, makeForm({ memoryBackendType: "stash", stashLegacyPersonalReadLane: false }))
        .stashLegacyPersonalReadLane,
    ).toBe(true);
  });

  it("the rendered help text states the shipped dual-lane behavior, not a placeholder", () => {
    renderMemorySection(makeForm({ memoryBackendType: "stash" }));
    const help =
      screen.getByText((content) => typeof content === "string" && content.includes("asks twice"))?.textContent ?? "";
    expect(help).not.toBe("");
    for (const needle of HELP_NEEDLES) {
      expect(help, `help text names ${needle}`).toContain(needle);
    }
  });

  it("is not disabled when memoryEnabled is false, matching its Stash siblings", () => {
    renderMemorySection(makeForm({ memoryBackendType: "stash", memoryEnabled: false }));
    const input = legacyLaneInput();
    expect(input).toBeInTheDocument();
    expect(input.disabled).toBe(false);
  });
});
