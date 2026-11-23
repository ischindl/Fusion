import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { type ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RootErrorBoundary } from "../components/ErrorBoundary";
import { MobileDrawer, PlanningDrawer, ProjectsDrawer } from "../components/MobileDrawer";
import { DashboardWindowManagerProvider } from "../context/DashboardWindowManagerContext";
import {
  installMobileKeyboardViewport,
  type MobileKeyboardViewportHarness,
} from "../test/mobileKeyboardViewport";
import { createAlphaDrawerProbeSource, createTaskDetailActionsMenuProbeSource } from "../../scripts/browser-layout-smoke.mjs";

/*
FNXC:DashboardBrowserSmokeProbeSeam 2026-11-23-15:02:
RUFU-1084 symptom verification for the layout lane's blind drawer probe.

Original symptom: `pnpm --filter @fusion/dashboard test:browser-smoke` ended in
`Timed out waiting for production Alpha drawer short panel` (recorded twice by RUFU-515, Steps 4 and 5,
identical to baseline), and every gate scheduled after the drawer loop - the four Task Detail
footer-menu containment gates and the short-viewport vertical-scroll term for the `full` variant -
never executed, because a failed assertion throws and main() maps a throw to a nonzero exit.

Exact reproduction on main: the probe opened provider `short`, found the mount proof
`[data-smoke-provider="short"]`, then polled `host.querySelector('.mobile-drawer__panel')` 120 times.
The panel is a portal child of `document.body` (MobileDrawer's `createPortal(..., document.body)`),
never a wrapper descendant, so the poll exhausted and threw.

Assertion it is gone, browser-free half: the structural cases below pin the DOM fact the probe
disagreed with (the panel is reachable from the document root and NOT from the wrapper subtree), and
the probe-text case holds the exported page script to a portal-aware resolution. The probe-text case
is red against the pre-fix probe, which resolved the panel, the final control, the chat session
control and all six production markers through `host`.

This file proves STRUCTURE, not rendered geometry: jsdom performs no layout, so containment and
scroll heights stay the browser lane's job. See docs/testing.md -> Dashboard Test Lanes.
*/

const PHONE = { layoutHeight: 844, visualHeight: 844, visualWidth: 390 };

let harness: MobileKeyboardViewportHarness | null = null;

afterEach(() => {
  harness?.restore();
  harness = null;
});

function Harness({ children }: { children: ReactNode }) {
  return (
    <RootErrorBoundary>
      <DashboardWindowManagerProvider>{children}</DashboardWindowManagerProvider>
    </RootErrorBoundary>
  );
}

/**
 * Mirrors the lane's own fixture shape: a `[data-smoke-provider]` wrapper element holding the
 * production drawer bridge, which is the only node the pre-fix probe was allowed to search.
 */
function ProviderWrapper({ children }: { children: ReactNode }) {
  return <div data-smoke-provider="task-detail">{children}</div>;
}

describe("drawer portal blindness: the panel is not inside the probe's wrapper subtree", () => {
  it.each([
    ["MobileDrawer", MobileDrawer],
    ["ProjectsDrawer (production bridge)", ProjectsDrawer],
  ] as const)("%s paints its panel outside the data-smoke-provider wrapper", (_name, Bridge) => {
    harness = installMobileKeyboardViewport(PHONE);
    render(
      <Harness>
        <ProviderWrapper>
          <Bridge open title="Drawer" onClose={() => {}}>
            <button type="button" data-smoke="drawer-final-control">
              Final control
            </button>
          </Bridge>
        </ProviderWrapper>
      </Harness>,
    );

    const host = document.querySelector<HTMLElement>('[data-smoke-provider="task-detail"]');
    expect(host).not.toBeNull();

    // The blindness condition itself: the wrapper subtree carries nothing the probe selects on.
    expect(host!.querySelector(".mobile-drawer__panel")).toBeNull();
    expect(host!.querySelector('[data-smoke="drawer-final-control"]')).toBeNull();

    // The same nodes are reachable from the document root, which is where the probe must look.
    expect(document.querySelector(".mobile-drawer__panel")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Final control" })).toBeInTheDocument();
    expect(
      document.querySelector(".mobile-drawer__panel")!.contains(
        document.querySelector('[data-smoke="drawer-final-control"]'),
      ),
    ).toBe(true);

    // Exactly one open overlay exists, so a root-scoped lookup is never ambiguous here.
    expect(document.querySelectorAll(".mobile-drawer--open")).toHaveLength(1);
  });

  it("a retained planning overlay stays hidden and inert, so one open overlay is still selectable", async () => {
    harness = installMobileKeyboardViewport(PHONE);
    // PlanningDrawer is keepMounted, so a closed instance coexists with an open one in the DOM.
    // The root selector must discriminate on the open, non-inert overlay rather than guess.
    const { rerender } = render(
      <Harness>
        <ProviderWrapper>
          <PlanningDrawer open title="Open planning" onClose={() => {}}>
            <button type="button">Visible control</button>
          </PlanningDrawer>
        </ProviderWrapper>
      </Harness>,
    );

    expect(document.querySelectorAll(".mobile-drawer--open")).toHaveLength(1);

    rerender(
      <Harness>
        <ProviderWrapper>
          <PlanningDrawer open={false} title="Retained planning" onClose={() => {}}>
            <button type="button">Retained control</button>
          </PlanningDrawer>
          <ProjectsDrawer open title="Open projects" onClose={() => {}}>
            <button type="button">Visible control</button>
          </ProjectsDrawer>
        </ProviderWrapper>
      </Harness>,
    );

    const retained = document.querySelector(".mobile-drawer--hidden");
    expect(retained).not.toBeNull();
    expect(retained!.hasAttribute("inert")).toBe(true);
    // The discriminator the probe uses: open and not inert selects the one measurable overlay.
    expect(document.querySelectorAll(".mobile-drawer--open:not([inert])")).toHaveLength(1);
    expect(document.querySelectorAll('[data-smoke-provider] .mobile-drawer__panel')).toHaveLength(0);
  });
});

describe("browser-layout-smoke page scripts stay evaluable", () => {
  /*
   * FNXC:DashboardBrowserSmokeGateReach 2026-11-23-15:24:
   * A lane page script is a string handed to CDP, so lint, typecheck and build all stay green while the text itself
   * cannot parse, and the only thing that would notice is a SyntaxError at the far end of a run that usually never
   * reaches that line. The footer-menu collector shipped broken twice over: its oversight-heading selector lost its
   * closing quote in ca02340a19 (RUFU-515), and the drawer probe aborted every run upstream for 1009 days, so nothing
   * ever got close enough to see it. Compiling the emitted text is the cheapest gate that sees this class, and it
   * needs no browser at all.
   */
  it("compiles the drawer probe, whose body uses top-level await", () => {
    const wrapped = "(async () => {" + createAlphaDrawerProbeSource() + "})()";
    expect(() => new vm.Script(wrapped, { filename: "drawer-probe.js" })).not.toThrow();
  });

  it("compiles the footer-menu collector", () => {
    const wrapped = "(" + createTaskDetailActionsMenuProbeSource() + ")";
    expect(() => new vm.Script(wrapped, { filename: "footer-menu-probe.js" })).not.toThrow();
  });

  it("keeps the footer-menu collector reading the production menu DOM it measures", () => {
    const probe = createTaskDetailActionsMenuProbeSource();
    expect(probe).toContain(".detail-actions-menu");
    expect(probe).toContain(".detail-actions-menu-item");
    expect(probe).toContain(".detail-actions-menu-note");
    expect(probe).toContain('[data-testid="detail-actions-oversight-heading"]');
    expect(probe).toContain("horizontalOverflow:");
    expect(probe).toContain("verticalOverflow:");
    expect(probe).toContain("itemsContained:");
  });
});

describe("drawer probe source resolves drawer nodes from the portal-aware root", () => {
  const source = createAlphaDrawerProbeSource();
  const productionMarkersBlock = source.slice(
    source.indexOf("productionMarkers: {"),
    source.indexOf("productionMarkers: {") + 800,
  );

  it("resolves no drawer node through the data-smoke-provider wrapper subtree", () => {
    // Code-construct guard: these are the exact four wrapper-scoped lookups that made the probe blind.
    expect(source).not.toContain("host.querySelector('.mobile-drawer__panel')");
    expect(source).not.toContain("host.querySelectorAll(config.final)");
    expect(source).not.toContain(
      "host.querySelector('[data-testid=\"chat-session-smoke-chat-session\"]')",
    );
    expect(productionMarkersBlock).not.toContain("host.querySelector");
  });

  it("selects the single open overlay from the document root and keeps the wrapper as mount proof", () => {
    expect(source).toMatch(/document\.querySelectorAll\(\s*['"]\.mobile-drawer--open:not\(\[inert\]\)/);
    // Every drawer node is read off that overlay, not off the document (which would span overlays).
    expect(source).toContain("drawer.querySelector('.mobile-drawer__panel')");
    expect(source).toContain("drawer.querySelectorAll(config.final)");
    // "the overlay never appeared" must stay distinguishable from "the panel never appeared".
    expect(source).toContain("config.id + ' drawer'");
    expect(source).toContain("config.id + ' panel'");
    // More than one open overlay is a refusal, never a guess.
    expect(source).toMatch(/overlays\.length > 1/);
    // The wrapper lookup survives as the mount proof with its own label.
    expect(source).toContain("config.id + ' host'");
  });

  it("still measures every drawer field the gate consumes, so no term was dropped to pass", () => {
    // The probe's own measurements: every field the drawer gate reads must still be produced.
    for (const field of [
      "headerCount:",
      "closeCount:",
      "handleCount:",
      "finalReachable:",
      "inputFocusable:",
      "visibleChatTitles",
      "productionProviderCount:",
      "inputVisible:",
      "horizontalOverflow:",
      "productionReady:",
    ]) {
      expect(source, field).toContain(field);
    }
    // The poll budget is unchanged: the fix moved WHERE nodes are looked up, not HOW LONG it waits.
    expect(source).toContain("attempt < 120");
  });

  it("leaves the drawer gate's assertions un-widened", () => {
    const script = readFileSync(
      path.resolve(import.meta.dirname, "../../scripts/browser-layout-smoke.mjs"),
      "utf8",
    );
    // None of these thresholds may be lowered to make a newly-executable gate pass.
    for (const term of [
      "layout.productionProviderCount === 7",
      "provider.headerCount === 1",
      "provider.closeCount === 0",
      "provider.handleCount === 1",
      "provider.finalReachable",
      "layout.visibleChatTitles === 1",
      "layout.horizontalOverflow <= 1",
    ]) {
      expect(script, term).toContain(term);
    }
  });
});
