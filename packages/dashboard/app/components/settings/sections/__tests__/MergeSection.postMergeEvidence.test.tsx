import { useState } from "react";
import type { JSX } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MergeSection } from "../MergeSection";
import type { MergeSectionProps } from "../MergeSection";

/*
FNXC:PostMergeEvidenceContract 2026-11-05-04:13 (RUFU-456):
Component-level (not CSS-level) assertions for the Settings → Merge reporter row. The section only owns
form state — SettingsModal owns persistence — so the payload-equality assertions read the form echo the
harness mirrors, which is exactly what the shell serializes into the PUT.
*/

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));

/** Contract the stubbed GET /api/post-merge-evidence answers with (null = unobservable board). */
function makeProps(overrides: Partial<MergeSectionProps["form"]> = {}): MergeSectionProps {
  return {
    form: { autoMerge: true, planApprovalMode: "workflow", merger: { mode: "ai" }, testMode: false, mergeStrategy: "pull-request", ...overrides } as MergeSectionProps["form"],
    setForm: vi.fn(),
    integrationBranchOptions: ["main"],
    integrationBranchCustomMode: false,
    setIntegrationBranchCustomMode: vi.fn(),
  };
}

function ReporterHarness({ initial }: { initial?: unknown }): JSX.Element {
  const [form, setForm] = useState(makeProps(initial === undefined ? {} : { postMergeEvidence: initial }).form);
  return <>
    <MergeSection {...makeProps()} form={form} setForm={setForm} />
    <output data-testid="form-echo">{JSON.stringify({ postMergeEvidence: form.postMergeEvidence })}</output>
  </>;
}

/*
FNXC:PostMergeEvidenceContract 2026-12-09-03:30 (RUFU-888):
Scoped host harness — passes a projectId into MergeSection so the test can assert the read carries the
edited board's identity (the route resolves its store per request). Module scope: never a component
declared inside another component (the repo's no-nested-component rule).
*/
function ScopedReporterHarness({ projectId }: { projectId?: string }): JSX.Element {
  const [form, setForm] = useState(makeProps().form);
  return <MergeSection {...makeProps()} form={form} setForm={setForm} projectId={projectId} />;
}

function stubFetch(contract: unknown): void {
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    json: async () => ({ contract }),
  })));
}

/*
FNXC:PostMergeEvidenceContract 2026-12-09-03:30 (RUFU-888):
URL-routing stub: answers a DIFFERENT contract per request URL. Selecting the body by URL is what makes
a stale render observable — a single-body stub cannot tell board A's contract from board B's.
*/
function stubFetchByUrl(contractByUrl: Record<string, unknown>): void {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => ({
    ok: true,
    json: async () => ({ contract: contractByUrl[url] ?? null }),
  })));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MergeSection post-merge evidence reporter", () => {
  it("preselects Automatic for unset and null settings and hides the OneDev fields", () => {
    stubFetch(null);
    render(<ReporterHarness />);
    const select = screen.getByTestId("post-merge-evidence-provider") as HTMLSelectElement;
    expect(select.value).toBe("");
    expect(screen.getByText("Automatic (derive from the repo)")).toBeInTheDocument();
    expect(screen.queryByText("Pipeline base URL")).not.toBeInTheDocument();
    expect(screen.queryByText("Token secret name")).not.toBeInTheDocument();
    // An unobservable board hides the status line rather than fabricating one.
    expect(screen.queryByTestId("post-merge-evidence-status")).not.toBeInTheDocument();
  });

  it("shows the status line from the fetched contract, rendering reason and presence-only facts", async () => {
    stubFetch({ provider: "onedev", reason: "onedev-endpoint", endpointHost: "onedev.example.test:6610", credentialConfigured: true });
    render(<ReporterHarness initial={{ provider: "onedev", baseUrl: "http://onedev.example.test:6610", tokenSecret: "ONEDEV_TOKEN" }} />);
    const status = await screen.findByTestId("post-merge-evidence-status");
    expect(status).toHaveTextContent("OneDev");
    expect(status).toHaveTextContent("derived: this repo's remote matches a configured OneDev endpoint");
    expect(status).toHaveTextContent("pipeline at onedev.example.test:6610");
    expect(status).toHaveTextContent("credential configured");
    // The OneDev-only fields appear for the onedev declaration with their stored values.
    expect(screen.getByLabelText("Pipeline base URL")).toHaveValue("http://onedev.example.test:6610");
    expect(screen.getByLabelText("Token secret name")).toHaveValue("ONEDEV_TOKEN");
  });

  it("hides the OneDev fields for a non-OneDev declaration", async () => {
    const user = userEvent.setup();
    stubFetch(null);
    render(<ReporterHarness />);
    await user.selectOptions(screen.getByTestId("post-merge-evidence-provider"), "github-actions");
    expect(screen.queryByLabelText("Pipeline base URL")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Token secret name")).not.toBeInTheDocument();
    // The note field is available for every declaration (it round-trips through note).
    expect(screen.getByLabelText("Note")).toBeInTheDocument();
    expect(screen.getByTestId("form-echo")).toHaveTextContent('{"postMergeEvidence":{"provider":"github-actions"}}');
  });

  it("strips the OneDev endpoint fields when the provider changes away from onedev, keeping the note", async () => {
    const user = userEvent.setup();
    stubFetch(null);
    render(<ReporterHarness initial={{ provider: "onedev", baseUrl: "http://onedev.example.test:6610", tokenSecret: "ONEDEV_TOKEN", note: "self-hosted CI" }} />);
    expect(screen.getByLabelText("Pipeline base URL")).toHaveValue("http://onedev.example.test:6610");
    await user.selectOptions(screen.getByTestId("post-merge-evidence-provider"), "gitlab");
    expect(screen.getByTestId("form-echo")).toHaveTextContent('{"postMergeEvidence":{"provider":"gitlab","note":"self-hosted CI"}}');
    expect(screen.queryByLabelText("Pipeline base URL")).not.toBeInTheDocument();
  });

  it("declares None as a real declaration {provider:'none'} and Automatic as null, keeping the note across provider changes", async () => {
    const user = userEvent.setup();
    stubFetch(null);
    render(<ReporterHarness initial={{ provider: "onedev", note: "board policy" }} />);
    await user.selectOptions(screen.getByTestId("post-merge-evidence-provider"), "none");
    expect(screen.getByTestId("form-echo")).toHaveTextContent('{"postMergeEvidence":{"provider":"none","note":"board policy"}}');
    await user.selectOptions(screen.getByTestId("post-merge-evidence-provider"), "");
    expect(screen.getByTestId("form-echo")).toHaveTextContent('{"postMergeEvidence":null}');
  });

  it("round-trips the note through the declaration object", async () => {
    const user = userEvent.setup();
    stubFetch(null);
    render(<ReporterHarness initial={{ provider: "gitlab" }} />);
    await user.type(screen.getByLabelText("Note"), "board policy");
    expect(screen.getByTestId("form-echo")).toHaveTextContent('{"provider":"gitlab","note":"board policy"}');
    await user.clear(screen.getByLabelText("Note"));
    expect(screen.getByTestId("form-echo")).toHaveTextContent('{"postMergeEvidence":{"provider":"gitlab"}}');
  });

  it("renders provider options from the core vocabulary (all four, Automatic first)", () => {
    stubFetch(null);
    render(<ReporterHarness />);
    const options = (screen.getByTestId("post-merge-evidence-provider") as HTMLSelectElement).options;
    expect([...options].map((o) => o.value)).toEqual(["", "github-actions", "onedev", "gitlab", "none"]);
  });

  it("carries the settings-search scroll anchor around the control it indexes", () => {
    stubFetch(null);
    render(<ReporterHarness />);
    // A search result scrolls via `[data-settings-key="<key>"]` (SettingsModal); an indexed key whose row
    // carries no anchor is the FN-8855 defect — the result renders and the jump does nothing.
    const anchor = document.querySelector('[data-settings-key="postMergeEvidence"]');
    expect(anchor).not.toBeNull();
    expect(anchor!.contains(screen.getByTestId("post-merge-evidence-provider"))).toBe(true);
  });

  it("waits for the contract fetch without crashing when the endpoint fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    render(<ReporterHarness />);
    // This harness passes NO projectId, so the bare URL is this suite's single-project fallback proof:
    // an absent projectId keeps today's launch-project behaviour and must NOT be "tidied" into a scoped expectation.
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/post-merge-evidence"));
    expect(screen.queryByTestId("post-merge-evidence-status")).not.toBeInTheDocument();
  });

  /*
  FNXC:PostMergeEvidenceContract 2026-12-09-03:30 (RUFU-888):
  The scoped-host invariant. A host that knows its projectId must send the encoded id (the route would
  otherwise answer with the daemon's launch project), and a project switch must refetch and never paint
  the previous board's contract while the new read is in flight.
  */
  it("sends the edited board's encoded projectId when the host is scoped", async () => {
    stubFetch(null);
    render(<ScopedReporterHarness projectId="board two" />);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/post-merge-evidence?projectId=board%20two"));
  });

  it("refetches with the new projectId on a project switch and never renders the previous board's contract", async () => {
    stubFetchByUrl({
      "/api/post-merge-evidence?projectId=board%20one": { provider: "onedev", reason: "onedev-endpoint" },
      "/api/post-merge-evidence?projectId=board%20two": { provider: "gitlab", reason: "gitlab-endpoint" },
    });
    const { rerender } = render(<ScopedReporterHarness projectId="board one" />);
    const statusA = await screen.findByTestId("post-merge-evidence-status");
    expect(statusA).toHaveTextContent("OneDev");

    rerender(<ScopedReporterHarness projectId="board two" />);

    // The switch issues a second request carrying the new encoded id...
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/post-merge-evidence?projectId=board%20two"));
    // ...and the rendered sentence becomes board B's contract, no longer naming board A's provider.
    const statusB = await screen.findByTestId("post-merge-evidence-status");
    expect(statusB).toHaveTextContent("GitLab");
    expect(statusB).not.toHaveTextContent("OneDev");
  });
});
