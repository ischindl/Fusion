/*
FNXC:SchemaDriftRepair 2026-11-23-02:35 (RUFU-821):
A Fusion install whose schema ceiling sits below its own database used to be a dead end: the
condition was visible as one warn line (RUFU-480's operator class) but no surface turned it into an
action, the product's several "how do I upgrade" texts disagreed with each other (the dashboard said
`brew upgrade fusion`, the CLI's collision remediation said `brew uninstall fusion && brew install
runfusion/tap/fusion`, the docs named a third tap), and the caller that detects the condition is
forbidden by policy from touching the global install. The operator therefore hand-prepared patch
material — hand-editing the `fusion_schema_migrations` bookkeeping table, which is exactly the action
that corrupts forward-only migration history.

This module is the single authority for that state: it classifies drift NUMERICALLY (the same rule
`assertBinaryNotOlderThanDatabase` documents, extracted rather than re-invented) and turns an install
method into the one sanctioned repair. Every surface that can see the state — the store-boot guard,
`fn db schema`, the dashboard update refusal, the CLI updater — reads this module, so a recommendation
cannot diverge a second time.

Hard boundaries encoded here:
- Detection only. Nothing in this module executes, installs, restarts, or touches a database; the
  repair replaces the running program, so only a person at a terminal can carry it out.
- Hand-patching the bookkeeping table is prohibited in every plan, unconditionally.
- An install method the product cannot identify escalates to a human; it never guesses an npm or brew
  command, because a wrong package-manager command against a deployment-owned install is how an
  operator loses their pinned build.
*/

import { resolveUpdatesExternallyManaged } from "./update-management.js";

/** Which package manager or process owns this Fusion install. */
export type SchemaRepairInstallMethod =
  | "npm-global"
  | "npx"
  | "installer"
  | "homebrew"
  | "source-checkout"
  | "desktop"
  | "externally-managed"
  | "unknown";

/** Every method the repair planner can produce; also the docs table's row list. */
export const SCHEMA_REPAIR_INSTALL_METHODS: readonly SchemaRepairInstallMethod[] = [
  "npm-global",
  "npx",
  "installer",
  "homebrew",
  "source-checkout",
  "desktop",
  "externally-managed",
  "unknown",
];

/** Direction of the mismatch between the installed build and the database it was pointed at. */
export type SchemaDriftState = "aligned" | "database-ahead" | "database-behind" | "uninitialized";

/** Numeric comparison of the running build's ceiling against the database's bookkeeping rows. */
export interface SchemaDriftVerdict {
  /** Drift direction, or `uninitialized` when the bookkeeping table holds nothing. */
  state: SchemaDriftState;
  /** This build's ceiling as a number, or null when the ceiling string itself is unparseable. */
  binaryVersion: number | null;
  /** Highest numeric marker the database has recorded, or null when it has recorded none. */
  databaseVersion: number | null;
  /**
   * The bookkeeping string `databaseVersion` was read from, verbatim and untrimmed. The store-boot
   * guard prints this value, so a marker stored in a short form (`"9"`) must report as `9` and not as
   * a re-padded `0009` - the warn line's bytes are pinned by RUFU-480's guard test.
   */
  databaseMarker: string | null;
  /**
   * Markers above this build's ceiling, newest first: the slots this binary has never seen. On this
   * product line a non-empty list is often normal (upstream slots are deliberately unbundled), which
   * is why the verdict stays numeric and never asks whether a `.sql` file exists for each one.
   */
  unknownToBinary: string[];
}

/** A single ordered repair action. `command` is null when the step is a human process, not a command. */
export interface SchemaRepairStep {
  command: string | null;
  why: string;
}

/** The complete sanctioned repair for one install method. */
export interface SchemaRepairPlan {
  installMethod: SchemaRepairInstallMethod;
  /** The one command an operator at a terminal runs, or null when no command is sanctioned. */
  primaryCommand: string | null;
  steps: SchemaRepairStep[];
  prohibitions: readonly string[];
}

/**
 * What is never a repair for schema drift, regardless of install method. Fixed list: an operator
 * comparing plans across two installs must see identical prohibitions, and a plan that omitted these
 * would leave the tempting action (edit the bookkeeping table) un-named.
 */
export const SCHEMA_REPAIR_PROHIBITIONS: readonly string[] = [
  `Never edit, insert, or delete rows in the fusion_schema_migrations bookkeeping table. Migration history is forward-only, and a hand-written row makes the next real migration skip work it never did.`,
  "Never write or apply hand-authored patch SQL to bring the schema or its bookkeeping up to date.",
  "Never run a down-migration or roll the schema back; no Fusion release offers one.",
  "Never let an agent perform the repair. It replaces the running program, so only a person at a terminal can carry it out, and a Fusion task must not touch a global install or publish a release.",
];

/** The one sanctioned Homebrew upgrade line. Kept here so no surface can author a second one. */
export const SCHEMA_REPAIR_BREW_UPGRADE = "brew upgrade fusion";

/** Install roots a Homebrew formula lands under. `/usr/local/bin` is deliberately excluded: npm-global shares it. */
export const HOMEBREW_INSTALL_PREFIXES: readonly string[] = [
  "/opt/homebrew/",
  "/usr/local/Cellar/",
  "/usr/local/opt/",
  "/home/linuxbrew/",
];

/** Brew's own repository checkout, matched as a substring because its location is operator-chosen. */
export const HOMEBREW_PATH_MARKER = "/Homebrew/";

/**
 * True when a binary path belongs to a Homebrew-managed install.
 *
 * FNXC:SchemaDriftRepair 2026-11-23-02:35 (RUFU-821):
 * This is the third copy of that question in the product (the dashboard had `isHomebrewInstall`, the
 * CLI updater had `shouldSuggestHomebrewFix` with a narrower prefix list), so the two surfaces could
 * and did disagree about the same install. The path list is preserved exactly as the dashboard had
 * it — Apple Silicon everything under `/opt/homebrew/`, Intel formulae under `Cellar`/`opt` (their
 * bin is a symlink into them, hence the injected realpath), brew's own checkout via the `Homebrew/`
 * marker, and Linuxbrew — because an Intel macOS install was the case the narrower list missed.
 *
 * @param binaryPath raw path of the running binary; null is never Homebrew
 * @param resolveRealPath optional symlink resolver supplied by the caller so this stays fs-free
 */
export function isHomebrewManagedPath(
  binaryPath: string | null | undefined,
  resolveRealPath?: (path: string) => string,
): boolean {
  if (!binaryPath) return false;
  const candidates = [binaryPath];
  if (resolveRealPath) {
    try {
      const resolved = resolveRealPath(binaryPath);
      if (resolved && resolved !== binaryPath) candidates.push(resolved);
    } catch {
      // Unresolvable symlink/path: match on the raw path alone, exactly as before.
    }
  }
  return candidates.some(
    (candidate) =>
      HOMEBREW_INSTALL_PREFIXES.some((prefix) => candidate.startsWith(prefix)) ||
      candidate.includes(HOMEBREW_PATH_MARKER),
  );
}

/** Marks a zero-install `npx` run (`~/.npm/_npx/<hash>/node_modules/...`). */
const NPX_CACHE_MARKER = "/_npx/";

/** Marks the one-line installer's standalone layout (see `fn-binary.ts`'s native-install note). */
const INSTALLER_PATH_MARKERS: readonly string[] = ["/.local/share/fusion/", "/.fusion/bin/"];

/** Input for {@link resolveSchemaRepairInstallMethod}. */
export interface SchemaRepairMethodInput {
  /** Caller's own answer to "did a deployment declare updates externally owned?". */
  externallyManaged?: boolean;
  /** Source-checkout root when the install is a `pnpm` workspace, not a package. */
  sourceWorkspaceRoot?: string;
  /** Raw path of the running binary. */
  binaryPath?: string | null;
  /** Whether `npm` exists on this host. `false` means the product cannot name a package command. */
  hasNpm?: boolean;
  /** Packaged desktop app (caller knows this from its own runtime; the path alone is ambiguous). */
  packagedDesktop?: boolean;
  /** Environment used for the externally-managed declaration; defaults to none, so the probe is opt-in. */
  env?: NodeJS.ProcessEnv;
  /** Symlink resolver supplied by the caller (keeps this module free of `node:fs`). */
  resolveRealPath?: (path: string) => string;
}

/**
 * The single install-method authority for every surface that recommends a repair.
 *
 * FNXC:SchemaDriftRepair 2026-11-23-02:35 (RUFU-821):
 * Precedence is deliberate. The deployment's own declaration outranks any path evidence — an
 * externally managed host that happens to sit under a Cellar path is still managed by that
 * deployment, and recommending brew there would bypass its release process. A source checkout
 * outranks the package managers because a global install cannot change it. Homebrew is probed before
 * the npm fallbacks for the same reason the dashboard already probed it first: the bin symlink looks
 * like an ordinary path. `npx` and the one-line installer are recognised from unmistakable layout
 * markers only; anything else with a usable npm is npm-global, and without npm the product has no
 * business guessing, so it returns `unknown` and escalates to a human.
 */
export function resolveSchemaRepairInstallMethod(
  input: SchemaRepairMethodInput = {},
): SchemaRepairInstallMethod {
  const envManaged = input.env ? resolveUpdatesExternallyManaged(input.env) : false;
  if (input.externallyManaged === true || envManaged) return "externally-managed";
  if (input.sourceWorkspaceRoot) return "source-checkout";
  if (input.packagedDesktop === true) return "desktop";
  if (isHomebrewManagedPath(input.binaryPath, input.resolveRealPath)) return "homebrew";

  const binaryPath = input.binaryPath ?? "";
  if (binaryPath.includes(NPX_CACHE_MARKER)) return "npx";
  if (INSTALLER_PATH_MARKERS.some((marker) => binaryPath.includes(marker))) return "installer";

  if (input.hasNpm === false) return "unknown";
  return "npm-global";
}

/** Input for {@link planSchemaRepair}. */
export interface SchemaRepairPlanInput extends SchemaRepairMethodInput {
  /** The install method to plan for. Omit to have the resolver derive it from the other fields. */
  installMethod?: SchemaRepairInstallMethod;
  /** Release track, used only to pick the dist-tag an npm-based repair should name. */
  channel?: "stable" | "beta";
}

/** Human escalation shared by the two methods that have no sanctioned command. */
function humanEscalationPlan(
  installMethod: SchemaRepairInstallMethod,
  why: string,
): SchemaRepairPlan {
  return {
    installMethod,
    primaryCommand: null,
    steps: [
      {
        command: null,
        why,
      },
    ],
    prohibitions: SCHEMA_REPAIR_PROHIBITIONS,
  };
}

/**
 * The one sanctioned repair for one install method, as ordered steps plus fixed prohibitions.
 *
 * FNXC:SchemaDriftRepair 2026-11-23-02:35 (RUFU-821):
 * One plan, one primary command. The npm family names `@runfusion/fusion` — the package the updater
 * itself resolves against the registry — rather than the legacy `runfusion.ai` name that
 * `FN_INSTALL_NPM` still surfaces for CLI-discovery copy, because that legacy name is exactly what
 * the bin-collision remediation tells an operator to uninstall. The beta track names its dist-tag so
 * a beta install is not silently promoted onto stable, which is the same channel discipline
 * `fn update` enforces by pinning a resolved version.
 */
export function planSchemaRepair(input: SchemaRepairPlanInput): SchemaRepairPlan {
  const installMethod = input.installMethod ?? resolveSchemaRepairInstallMethod(input);
  const npmDistTag = input.channel === "beta" ? "beta" : "latest";
  const npmUpgrade = `npm install -g @runfusion/fusion@${npmDistTag}`;

  switch (installMethod) {
    case "npm-global":
      return {
        installMethod,
        primaryCommand: npmUpgrade,
        steps: [
          {
            command: npmUpgrade,
            why: "Installs a build whose schema ceiling is at least the database's, from a terminal, because the repair replaces the program that is currently running.",
          },
          {
            command: "fn db schema",
            why: "Confirms the two numbers agree again after the install; the store applies the forward-only bookkeeping itself on the next open.",
          },
        ],
        prohibitions: SCHEMA_REPAIR_PROHIBITIONS,
      };

    case "npx":
      return {
        installMethod,
        primaryCommand: `npx -y @runfusion/fusion@${npmDistTag} --version`,
        steps: [
          {
            command: `npx -y @runfusion/fusion@${npmDistTag} --version`,
            why: "A zero-install run resolves the package per invocation, so naming the current dist-tag forces the npx cache to fetch a build at or above the database's ceiling instead of reusing the stale copy.",
          },
        ],
        prohibitions: SCHEMA_REPAIR_PROHIBITIONS,
      };

    case "installer":
      return {
        installMethod,
        primaryCommand: "curl -fsSL https://runfusion.ai/install.sh | sh",
        steps: [
          {
            command: "curl -fsSL https://runfusion.ai/install.sh | sh",
            why: "Re-running the installer refreshes the standalone build in place; it is the same process that put it there.",
          },
        ],
        prohibitions: SCHEMA_REPAIR_PROHIBITIONS,
      };

    case "homebrew":
      return {
        installMethod,
        primaryCommand: SCHEMA_REPAIR_BREW_UPGRADE,
        steps: [
          {
            command: SCHEMA_REPAIR_BREW_UPGRADE,
            why: "Homebrew owns this formula's files, so the upgrade must come from brew rather than an npm install that would leave a second copy on PATH.",
          },
        ],
        prohibitions: SCHEMA_REPAIR_PROHIBITIONS,
      };

    case "source-checkout": {
      const root = input.sourceWorkspaceRoot;
      return {
        installMethod,
        primaryCommand: "git pull --ff-only && pnpm install && pnpm build",
        steps: [
          {
            command: root
              ? `cd ${root} && git pull --ff-only && pnpm install && pnpm build`
              : "git pull --ff-only && pnpm install && pnpm build",
            why: "This Fusion runs from a source checkout, so a package-manager install would not change it; the checkout has to carry the migration assets itself.",
          },
        ],
        prohibitions: SCHEMA_REPAIR_PROHIBITIONS,
      };
    }

    case "desktop":
      return {
        installMethod,
        primaryCommand: null,
        steps: [
          {
            command: null,
            why: "This is a packaged desktop install. Its own in-app updater owns the bundle, so relaunch the app and accept the update it offers; a package-manager command would install a second Fusion that the app never runs.",
          },
        ],
        prohibitions: SCHEMA_REPAIR_PROHIBITIONS,
      };

    case "externally-managed":
      return humanEscalationPlan(
        installMethod,
        "This install declares updates externally managed, so the release process that deployed it owns the upgrade. Run that deployment's own process from a terminal, and ask whoever owns it for a build whose schema ceiling is at least the database's.",
      );

    case "unknown":
    default:
      return humanEscalationPlan(
        installMethod,
        "Fusion cannot tell which process owns this install, and naming a package command anyway could replace an artifact a deployment pinned. Ask a human who administers this host how Fusion was put here, and upgrade it that way.",
      );
  }
}

/** Parses a padded or bare migration marker; returns null for anything non-numeric. */
function parseMarker(marker: string): number | null {
  const trimmed = marker.trim();
  if (trimmed.length === 0) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Input for {@link classifySchemaDrift}. */
export interface SchemaDriftInput {
  /** This build's schema ceiling, normally `SCHEMA_BASELINE_VERSION` (padded, e.g. "0098"). */
  binaryVersion: string | number;
  /** Raw marker rows read from the migration bookkeeping table. */
  appliedMarkers: readonly string[];
}

/**
 * Numeric drift verdict for one (build, database) pair.
 *
 * FNXC:SchemaDriftRepair 2026-11-23-02:35 (RUFU-821):
 * This is an extraction of `assertBinaryNotOlderThanDatabase`'s rule, not a new one, and a parity
 * test feeds both the same marker lists so they cannot drift apart. Three properties the guard
 * depends on are load-bearing here:
 *  - Unparseable markers are IGNORED, never compared. `legacy-adoption-drained`, plugin rows, and
 *    this fork's `local-repair-mixed-0065` repair row are deliberately non-numeric so they can never
 *    read as a "newer database" and brick every open.
 *  - The compare is numeric, not "does a `.sql` exist for every marker". This product line ships a
 *    feature-reduced migration roster (upstream slots such as 0084/0085 are absent on purpose), so a
 *    set-membership test would call an ordinary database broken.
 *  - A database ABOVE the ceiling is the only drift state a running build must announce. Below the
 *    ceiling is self-healing: the next store open applies the forward-only migrations itself.
 *
 * When the ceiling string itself is unparseable no direction can be claimed, which is reported as
 * `aligned` with a null `binaryVersion` — the same no-verdict early return the guard makes.
 */
export function classifySchemaDrift(input: SchemaDriftInput): SchemaDriftVerdict {
  const binaryVersion = parseMarker(String(input.binaryVersion));
  const applied = input.appliedMarkers ?? [];

  let databaseVersion: number | null = null;
  let databaseMarker: string | null = null;
  const unknownToBinary: string[] = [];
  for (const marker of applied) {
    const parsed = parseMarker(marker);
    if (parsed === null) continue;
    if (databaseVersion === null || parsed > databaseVersion) {
      databaseVersion = parsed;
      databaseMarker = marker;
    }
    if (binaryVersion !== null && parsed > binaryVersion) unknownToBinary.push(marker.trim());
  }
  unknownToBinary.sort((a, b) => (parseMarker(b) ?? 0) - (parseMarker(a) ?? 0));

  if (applied.length === 0) {
    return { state: "uninitialized", binaryVersion, databaseVersion, databaseMarker, unknownToBinary };
  }
  if (binaryVersion === null || databaseVersion === null) {
    return { state: "aligned", binaryVersion, databaseVersion, databaseMarker, unknownToBinary };
  }
  if (databaseVersion > binaryVersion) {
    return { state: "database-ahead", binaryVersion, databaseVersion, databaseMarker, unknownToBinary };
  }
  if (databaseVersion < binaryVersion) {
    return { state: "database-behind", binaryVersion, databaseVersion, databaseMarker, unknownToBinary };
  }
  return { state: "aligned", binaryVersion, databaseVersion, databaseMarker, unknownToBinary };
}

/** Pads a numeric marker back to the four-digit bookkeeping form; returns null when there is none. */
export function formatSchemaMarker(version: number | null): string | null {
  if (version === null || !Number.isFinite(version)) return null;
  return String(Math.trunc(version)).padStart(4, "0");
}

/**
 * Human-readable direction of a drift verdict, shared by `fn db schema` and the runbook copy so the
 * two cannot describe the same state in two different ways.
 */
export function describeSchemaDriftState(state: SchemaDriftState): string {
  switch (state) {
    case "database-ahead":
      return "database is newer than this build";
    case "database-behind":
      return "database is older than this build (the next store open migrates it forward by itself)";
    case "uninitialized":
      return "database has no migration bookkeeping yet";
    case "aligned":
    default:
      return "no drift";
  }
}
