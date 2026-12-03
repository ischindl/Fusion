import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SetupWizardModal } from "../SetupWizardModal";

/*
FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
A refused registration must reach the operator as a sentence, not as a code. The API client throws the machine
code as `Error.message` and keeps the route's explanation in `details.message`, so this asserts the wizard
renders the explanation for the mode it just refused. Harness mirrors SetupWizardModal.git-missing.test.tsx.
*/

const mockRegisterProject = vi.fn();
const mockFetchAuthStatus = vi.fn();

vi.mock("../../api", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  registerProject: (...args: unknown[]) => mockRegisterProject(...args),
  fetchAuthStatus: (...args: unknown[]) => mockFetchAuthStatus(...args),
  detectWorkspace: vi.fn().mockResolvedValue({ repos: [], isWorkspace: false }),
  createAgent: vi.fn(),
}));

vi.mock("../../hooks/useConfirm", () => ({
  useConfirm: () => ({ confirm: vi.fn(), confirmWithChoice: vi.fn() }),
}));

vi.mock("../../hooks/useNodes", () => ({
  useNodes: () => ({ nodes: [], loading: false }),
}));

/** The refusal the route returns on a host that cannot honor the mode, in the client's transport shape. */
function isolationRefusal(projectName: string): Error {
  const message =
    `Project "${projectName}" was stored with isolationMode "child-process", but this host runs ` +
    `"in-process" instead: the child-process runtime is only built when the HybridExecutor is active ` +
    `(a registered remote node, or FUSION_HYBRID_EXECUTOR=1). The requested mode is not persisted.`;
  return Object.assign(new Error("isolation_mode_unsupported_on_host"), {
    status: 503,
    details: { error: "isolation_mode_unsupported_on_host", message },
  });
}

async function submitExistingProject(name: string): Promise<void> {
  fireEvent.click(screen.getByRole("radio", { name: /use existing directory/i }));
  fireEvent.change(screen.getByPlaceholderText("/path/to/your/project"), {
    target: { value: "/tmp/demo-project" },
  });
  fireEvent.change(document.getElementById("project-name") as HTMLInputElement, { target: { value: name } });
  fireEvent.click(screen.getByRole("button", { name: /register project/i }));
}

describe("SetupWizardModal isolation refusal", () => {
  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    mockRegisterProject.mockReset();
    mockFetchAuthStatus.mockReset().mockResolvedValue({
      providers: [],
      gitCli: { available: true, installUrl: "https://git-scm.com/downloads" },
    });
  });

  it("shows the refusal sentence rather than the raw error code", async () => {
    mockRegisterProject.mockRejectedValue(isolationRefusal("Demo"));

    render(<SetupWizardModal onProjectRegistered={vi.fn()} includeAgentStep={false} />);
    await submitExistingProject("Demo");

    await waitFor(() => expect(mockRegisterProject).toHaveBeenCalledTimes(1));
    const line = await screen.findByText(/runs "in-process" instead/);
    expect(line.textContent).toContain("child-process");
    expect(line.textContent).toContain("FUSION_HYBRID_EXECUTOR=1");
    // The code is a machine handle; showing it alone is what made this class invisible in the field.
    expect(line.textContent).not.toContain("isolation_mode_unsupported_on_host");
  });

  it("still shows the code when a refusal carries no sentence", async () => {
    /*
    The degraded shape: a 503 whose body somehow states no message. Falling back to the transport's message
    (the code) is worse than the sentence but still visible, whereas rendering nothing would make the refusal
    look like a silent no-op — the exact symptom this card removes.
    */
    mockRegisterProject.mockRejectedValue(
      Object.assign(new Error("isolation_mode_unsupported_on_host"), { status: 503, details: undefined }),
    );

    render(<SetupWizardModal onProjectRegistered={vi.fn()} includeAgentStep={false} />);
    await submitExistingProject("Demo");

    await waitFor(() => expect(mockRegisterProject).toHaveBeenCalledTimes(1));
    await screen.findByText("isolation_mode_unsupported_on_host");
  });
});
