import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";

/*
FNXC:ArchiveLane 2026-12-03-00:40 (RUFU-564):
Task archiving was deleted from this product line by a misread of upstream (`d3204c1eeb`, "FN-295: remove
task archiving", which is not an ancestor of `origin/main`). Re-adopting the lane is only real where an
operator can see and use it: the lane folds and unfolds, its rows arrive lazily from the archive's own
paged read rather than from the live feed, and Un-archive must be reachable on a phone, where every lane
is a pan away. Folding, lazy unmounting, and a 390px layout are RENDERED FACTS — jsdom computes no
rectangle and unmounts nothing — so this suite drives the production `Board` in real Chromium against the
deterministic fixture and photographs both breakpoints.

The photographs are opt-in by path, the way every other browser lane here names its screenshots, so a gate
run never writes files it was not asked to write.
*/

// playwright-core is a declared dependency of @fusion/engine (its review-video lane also drives
// Chromium); resolve it there rather than adding a second protocol client to the dashboard package.
const requireFromEngine = createRequire(new URL("../../../engine/package.json", import.meta.url));
const { chromium } = requireFromEngine("playwright-core") as {
  chromium: { launch(options: { executablePath: string; headless: boolean; args?: string[] }): Promise<Browser> };
};

type Browser = { newPage(options: { viewport: { width: number; height: number } }): Promise<Page>; close(): Promise<void> };
type Page = {
  goto(url: string): Promise<unknown>;
  waitForSelector(selector: string, options?: { timeout?: number }): Promise<unknown>;
  waitForFunction<T>(fn: (arg: unknown) => T, arg?: unknown, options?: { timeout?: number }): Promise<unknown>;
  click(selector: string, options?: { button?: string }): Promise<unknown>;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<void>;
  evaluate<T>(fn: () => T): Promise<T>;
  close(): Promise<void>;
};

const browserCandidates = process.platform === "darwin"
  ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
  : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
const executablePath = [process.env.FUSION_BROWSER_SMOKE_BROWSER, process.env.CHROME_BIN, ...browserCandidates]
  .find((candidate): candidate is string => Boolean(candidate) && existsSync(candidate));

const desktopScreenshotPath = process.env.FUSION_ARCHIVE_LANE_DESKTOP_SCREENSHOT;
const mobileScreenshotPath = process.env.FUSION_ARCHIVE_LANE_MOBILE_SCREENSHOT;
/** The menu shot sits beside the lane shot it came from, under its own suffix. */
const menuShot = (path: string) => path.replace(/\.png$/i, "-menu.png");

/** The archived pair the fixture serves from the archive's own paged read. */
const ARCHIVED_FIRST = "RUFU-0564";
const ARCHIVED_SECOND = "RUFU-0412";
const EXPAND_CONTROL = '[aria-label="Expand archived tasks"]';
const COLLAPSE_CONTROL = '[aria-label="Collapse archived tasks"]';
const UNARCHIVE_ACTION = '[data-testid="task-action-unarchive"]';
const ARCHIVE_ACTION = '[data-testid="task-action-archive"]';

interface LaneState {
  laneCount: number;
  archivedLaneCount: number;
  collapsed: string | null;
  /** Card nodes mounted inside the archive lane, and the text they carry. */
  archivedCardCount: number;
  archivedLaneText: string;
  /** The archive is not a live destination: it never hosts a quick-create editor. */
  archivedEditorCount: number;
  horizontalOverflow: boolean;
}

function readLaneState(): LaneState {
  // Declared inside the call: `page.evaluate` serialises only this function, not its module neighbours.
  const lane = document.querySelector<HTMLElement>(".column-archived");
  return {
    laneCount: document.querySelectorAll("#board .column").length,
    archivedLaneCount: document.querySelectorAll("#board .column-archived").length,
    collapsed: lane?.getAttribute("data-collapsed") ?? null,
    archivedCardCount: document.querySelectorAll(".column-archived .card").length,
    archivedLaneText: (lane?.textContent ?? "").replace(/\s+/g, " ").trim(),
    archivedEditorCount: document.querySelectorAll(".column-archived textarea").length,
    horizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
  };
}

function archivedEvents(): string[] {
  return (window as unknown as { __archiveLaneEvents: string[] }).__archiveLaneEvents;
}

function menuLabels(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".task-card-context-menu-popover [role=menuitem]"))
    .map((node) => (node.textContent ?? "").trim())
    .filter(Boolean);
}

/**
 * A `waitForFunction` predicate is serialised to the page on its own, so it may capture nothing from this
 * module — the id travels as the page function's argument instead.
 */
function laneShows(id: unknown): boolean {
  const lane = document.querySelector(".column-archived");
  return Boolean(lane) && (lane?.textContent ?? "").includes(String(id));
}

function laneDropped(id: unknown): boolean {
  const cards = Array.from(document.querySelectorAll(".column-archived .card"));
  return cards.every((card) => !(card.textContent ?? "").includes(String(id)));
}

describe.runIf(executablePath)("Archived lane browser surface", () => {
  let server: ViteDevServer;
  let browser: Browser;
  let baseUrl = "";
  const pages = new Set<Page>();

  async function openFixture(viewport: "desktop" | "mobile"): Promise<Page> {
    const page = await browser.newPage({
      viewport: viewport === "mobile" ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    });
    pages.add(page);
    await page.goto(`${baseUrl}app/archive-lane-e2e-fixture.html${viewport === "mobile" ? "?viewport=mobile" : ""}`);
    await page.waitForSelector("#board .column");
    return page;
  }

  /** Opens the collapsed archive through its real control and waits for the lazily loaded rows. */
  async function expandArchive(page: Page): Promise<void> {
    await page.click(EXPAND_CONTROL);
    await page.waitForFunction(laneShows, ARCHIVED_FIRST, { timeout: 10_000 });
  }

  beforeAll(async () => {
    server = await createServer({
      root: process.cwd(),
      server: { host: "127.0.0.1", port: 0, watch: null },
      logLevel: "error",
    });
    await server.listen();
    baseUrl = server.resolvedUrls?.local[0] ?? "";
    browser = await chromium.launch({ executablePath: executablePath!, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  }, 120_000);

  afterAll(async () => {
    for (const page of pages) await page.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
  });

  it("renders one archive lane, folded by default, whose rows arrive only when it is opened", async () => {
    const page = await openFixture("desktop");

    const folded = await page.evaluate(readLaneState);
    expect(folded.laneCount, "every declared live lane plus the archive lane renders").toBe(6);
    expect(folded.archivedLaneCount, "the archive renders as exactly one lane").toBe(1);
    expect(folded.collapsed).toBe("true");
    /*
    Collapsed means unmounted, not merely hidden: the archive is the one collection on the board whose
    size is unbounded, so its rows must not cost the board's first paint.
    */
    expect(folded.archivedCardCount).toBe(0);
    expect(folded.archivedEditorCount, "the archive is not a quick-create host").toBe(0);

    await expandArchive(page);

    const opened = await page.evaluate(readLaneState);
    expect(opened.collapsed).toBe("false");
    expect(opened.archivedLaneText).toContain(ARCHIVED_FIRST);
    expect(opened.archivedLaneText).toContain(ARCHIVED_SECOND);
    expect(opened.laneCount, "opening the archive adds no lane").toBe(folded.laneCount);
    expect(await page.evaluate(archivedEvents), "the first expand pays the archive's own read exactly once")
      .toContain("load-archived");

    /* Folding is a viewing state, not a mutation: closing and reopening restores the same rows. */
    await page.click(COLLAPSE_CONTROL);
    await page.waitForFunction(() => document.querySelector(".column-archived")?.getAttribute("data-collapsed") === "true");
    await page.click(EXPAND_CONTROL);
    await page.waitForFunction(laneShows, ARCHIVED_FIRST);
    expect(await page.evaluate(archivedEvents), "a second expand does not re-pay the first page").toEqual(["load-archived"]);

    if (desktopScreenshotPath) await page.screenshot({ path: desktopScreenshotPath });
  }, 90_000);

  it("offers Un-archive as the archived card's only mutating action and hands it to the host seam", async () => {
    const page = await openFixture("desktop");
    await expandArchive(page);

    await page.click(`[data-testid="card-menu-btn-${ARCHIVED_FIRST}"]`);
    await page.waitForSelector(UNARCHIVE_ACTION);
    const actions = await page.evaluate(menuLabels);
    expect(actions.some((label) => /unarchive/i.test(label)), "Un-archive is labelled in the card's language").toBe(true);
    /*
    The lane is inert about live work: Refine, Merge, Reset and Boost answer `false` for an archived
    column, so an archived card must not be offered any of them. Archive is absent too — a card is
    either in the archive vocabulary or it is not, never both.
    */
    expect(actions.some((label) => /refine|merge|reset|boost|revert/i.test(label)), "no live-work action survives on an archived card").toBe(false);
    expect(await page.evaluate(() => Boolean(document.querySelector('[data-testid="task-action-archive"]'))), "an archived card is not also archivable").toBe(false);

    if (desktopScreenshotPath) await page.screenshot({ path: menuShot(desktopScreenshotPath) });

    await page.click(UNARCHIVE_ACTION);
    await page.waitForFunction(laneDropped, ARCHIVED_FIRST, { timeout: 10_000 });
    expect(await page.evaluate(archivedEvents), "the action reached the host seam naming the clicked card")
      .toContain(`unarchive:${ARCHIVED_FIRST}`);

    /* A live card keeps the Archive action, which is the other half of the door. */
    await page.click(`[data-testid="card-menu-btn-RUFU-1258"]`);
    await page.waitForSelector(ARCHIVE_ACTION);
  }, 90_000);

  it("keeps the archive lane and its un-archive action operable at phone width", async () => {
    const page = await openFixture("mobile");

    const folded = await page.evaluate(readLaneState);
    expect(folded.archivedLaneCount, "the phone board keeps its archive lane").toBe(1);
    expect(folded.collapsed).toBe("true");
    expect(folded.horizontalOverflow, "the phone board must not scroll sideways").toBe(false);

    await expandArchive(page);

    const opened = await page.evaluate(readLaneState);
    expect(opened.archivedLaneText).toContain(ARCHIVED_FIRST);
    expect(opened.horizontalOverflow).toBe(false);

    if (mobileScreenshotPath) await page.screenshot({ path: mobileScreenshotPath });

    await page.click(`[data-testid="card-menu-btn-${ARCHIVED_FIRST}"]`);
    await page.waitForSelector(UNARCHIVE_ACTION);
    if (mobileScreenshotPath) await page.screenshot({ path: menuShot(mobileScreenshotPath) });
  }, 90_000);
});
