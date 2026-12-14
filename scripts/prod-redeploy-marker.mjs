#!/usr/bin/env node
/*
 * FNXC:DeployActivationPath 2026-12-06-18:27 (RUFU-1380):
 * A deploy request could be filed into a state directory no live unit reads, and then silently never
 * activate. Measured 2026-12-06T10:2xZ: handoff entry D-0162a wrote the `ACTIVATE` marker for
 * `main@2dce62c5f9…` into `/home/schindler/fusion-watchdogs/rufu-1008-prod-redeploy/ACTIVATE`. That
 * file existed and matched the tip exactly, so the operator verified it as proof that activation could
 * proceed. No installed unit carries `TASK_ID=RUFU-1008`; the live user unit answers
 * `Environment=TASK_ID=RUFU-684 TARGET=main`, so the path the watchdog actually polls is
 * `…/rufu-684-prod-redeploy/ACTIVATE`, which stayed empty. Every artifact a human can inspect (the
 * handoff entry, the marker file, the tip inside it) said "requested"; the machine said nothing.
 *
 * The mechanism is two derivations of one fact that agree only by luck: the REQUEST writer computed the
 * path from whatever `TASK_ID` it happened to hold, and the watchdog computes it from the `TASK_ID` in
 * ITS OWN unit environment. This module is the measurement in front of the write: it asks the init
 * system which installed unit is live and derives the marker path from that unit's own environment, so
 * a request aimed at any other directory is REFUSED with both paths named, nothing written, and no
 * directory created. Same invariant the repo already states in other domains: a named remedy must be
 * reachable from inside the class that names it (RUFU-1327), and a read from the wrong place is not a
 * fact (RUFU-425 lane legs, RUFU-1300 systemctl scope, scripts/lane-root-check.sh). Here the wrong place
 * is a sibling directory of the same watchdog family.
 *
 * The derivation it reproduces, quoted from the deploy-handoff intake because the host wrapper lives
 * outside the repository and no worktree may read it:
 *   STATE_DIR=/home/schindler/fusion-watchdogs/<task_id>-prod-redeploy
 *   ACT_MARK="${ACTIVATE_MARKER:-$STATE_DIR/ACTIVATE}"
 * The task-id segment is LOWERCASED into the path: measured 2026-12-06T19:0xZ, the unit environment
 * spells `TASK_ID=RUFU-684` (uppercase) while the directory on disk is `rufu-684-prod-redeploy`, and no
 * uppercase sibling exists under the state root. `--resolve` against the live host is the acceptance
 * that this reproduction is right, which is why this file never hardcodes a task id at all.
 *
 * Requirements encoded here:
 * * NAME THE MANAGER SCOPE FIRST (`user` or `system`), read from `DHT_SYSTEMCTL_SCOPE` exactly as
 *   docs/deploy/fusion-handoff-reply-fields-block.sh does. An unknown value refuses WITHOUT calling
 *   anything: asking the other manager is a read of nothing, and RUFU-1300 measured that the system
 *   manager answers an unknown user unit with rc 0 and empty values.
 * * READ PROPERTIES BY NAME from `Key=Value` lines, never by line position (same lesson as RUFU-1300's
 *   swapped MainPID/timestamp), and fall back to the installed unit fragment only when the
 *   `Environment` property answered empty or absent. The output says which source answered.
 * * AN EMPTY LIVE-MARKER LIST IS `env-unresolvable`, never "nothing reads it, so write anyway".
 * * The tool NEVER creates a directory: no directory-creating call appears anywhere in this file, and a
 *   resolved live directory that is absent on disk is `state-dir-missing`: refused, not repaired.
 * * The watchdog's own read path and guards are correct and are not touched by anything here; this
 *   instrument is consultable and its only mutating verb is the single accepted `--write`.
 * * stdout is one `key=value` field per row with the verdict LAST, and the three exit codes are three
 *   distinct answers, following scripts/lane-root-check.sh: 0 resolved (and written), 1 a live path WAS
 *   resolved and the request names a different directory or the write could not be re-proven, 2 no live
 *   path could be established (could not ask) or the invocation itself was wrong.
 */

import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve as resolvePath } from "node:path";

/** The unit the timer fires. A card label, not a task id: the task id lives in the unit's environment. */
export const DEFAULT_UNIT = "fusion-prod-redeploy-watchdog.service";
/** Host state root every watchdog family directory sits under. Overridable for the test lane only. */
export const DEFAULT_STATE_ROOT = "/home/schindler/fusion-watchdogs";
/** Suffix the host wrapper appends to the lowercased task id to name its state directory. */
export const STATE_DIR_SUFFIX = "-prod-redeploy";
/** Marker file name inside the state directory; the unit's own `ACTIVATE_MARKER=` may replace it. */
export const MARKER_NAME = "ACTIVATE";
/** Named manager scope, shared with the tracked reply-fields block so one knob steers both. */
export const SCOPE_ENV_KEY = "DHT_SYSTEMCTL_SCOPE";
export const DEFAULT_SCOPE = "user";

const TIP_RE = /^[0-9a-f]{7,40}$/i;
/** A task id is one path segment: no separator, no traversal, no whitespace, no glob character. */
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Closed refusal vocabulary. A writer never invents a code, and each code has exactly one test and one
 * sentence in docs/deploy-handoff.md, so a human reading a refusal can look up the one thing it means.
 */
export const REFUSAL_CODES = Object.freeze([
  "scope-unknown",
  "systemctl-unavailable",
  "unit-not-found",
  "unit-masked",
  "env-unresolvable",
  "unit-file-unreadable",
  "task-id-missing",
  "task-id-unsafe",
  "state-dir-missing",
  "state-root-relative",
  "dead-directory",
  "override-not-in-unit",
  "bad-tip",
  "write-unproven",
]);

/**
 * Which exit a code earns. 2 means "no live path was established", including a manager that could not
 * be asked and a resolved path whose directory is not on disk, because in every one of those cases
 * there is no live request path to compare the caller's against. 1 means a live path WAS established
 * and the request still named somewhere else, or the bytes could not be re-proven.
 */
export const EXIT_BY_CODE = Object.freeze({
  "scope-unknown": 2,
  "systemctl-unavailable": 2,
  "unit-not-found": 2,
  "unit-masked": 2,
  "env-unresolvable": 2,
  "unit-file-unreadable": 2,
  "task-id-missing": 2,
  "task-id-unsafe": 2,
  "state-dir-missing": 2,
  "state-root-relative": 2,
  "dead-directory": 1,
  "override-not-in-unit": 1,
  "bad-tip": 2,
  "write-unproven": 1,
});

const USAGE = `usage: node scripts/prod-redeploy-marker.mjs [--resolve | --write --tip <sha> [--at <marker-path>]]

Resolves the activation-marker path that the INSTALLED prod-redeploy watchdog unit actually reads,
then either reports it (--resolve, default, read-only) or writes the tip there (--write). A write
aimed at any directory no installed unit reads is refused with both paths named, and no directory is
ever created.

  --resolve              report the resolution only; never writes (default)
  --write                additionally write the tip, atomically, into the resolved live directory
  --tip <sha>            required with --write: 7-40 hex digits, the tip being requested. A short tip is
                         expanded to the full commit sha it names before writing, because the reader compares
                         the marker byte-for-byte against the FULL tip; an abbreviated request can never be honoured.
  --at <marker-path>     the marker path the caller intends; honored only when the live unit carries it
  --unit <name>          unit to ask (default ${DEFAULT_UNIT})
  --family <glob>        unit-file glob for the watchdog family (default: the unit minus its last segment)
  --scope <user|system>  manager that owns the unit; default reads ${SCOPE_ENV_KEY} then "${DEFAULT_SCOPE}"
  --state-root <dir>     absolute state root; default ${DEFAULT_STATE_ROOT} (a relative root is refused)
  --json                 print the same facts as one machine-readable object
  -h, --help             this text

exit: 0 resolved (and, with --write, written and re-read)
      1 a live path WAS resolved and the request names a different directory, or the write could not be re-proven
      2 no live path could be established (unknown scope, no systemctl, not-found or masked unit, unparseable environment, resolved directory absent) or a usage error`;

/* -----------------------------------------------------------------------------------------------
 * Reading the init system
 * ----------------------------------------------------------------------------------------------- */

/** Real `systemctl` call. Only `show` and `list-unit-files` are ever issued from this module. */
function defaultRunSystemctl(args) {
  try {
    const result = spawnSync("systemctl", args, { encoding: "utf8", timeout: 15000 });
    if (result.error) {
      return { ok: false, stdout: "", failure: "systemctl-unavailable" };
    }
    if (result.status !== 0) {
      return { ok: false, stdout: result.stdout ?? "", failure: "systemctl-unavailable" };
    }
    return { ok: true, stdout: result.stdout ?? "" };
  } catch {
    return { ok: false, stdout: "", failure: "systemctl-unavailable" };
  }
}

function scopeArgs(scope) {
  return scope === "system" ? [] : ["--user"];
}

/** Parse `Key=Value` lines into a map. Property order is never consulted, which is the whole point. */
export function parseProperties(stdout) {
  const props = new Map();
  for (const line of String(stdout ?? "").split("\n")) {
    const index = line.indexOf("=");
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (!props.has(key)) props.set(key, line.slice(index + 1));
  }
  return props;
}

/**
 * Split an `Environment=` value into assignments. systemd prints the `show` value unquoted and the unit
 * file form often quoted, and a quoted value may itself hold several assignments, so the tokenizer
 * respects double quotes instead of splitting on whitespace blindly.
 */
export function splitEnvAssignments(value) {
  const tokens = [];
  let current = "";
  let quoted = false;
  for (const ch of String(value ?? "")) {
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && /\s/.test(ch)) {
      if (current !== "") tokens.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current !== "") tokens.push(current);
  return tokens;
}

/** Merge assignments into a map. A later assignment wins, which is what systemd's own accumulation does. */
export function assignmentsToMap(assignments, into = new Map()) {
  for (const token of assignments) {
    const index = token.indexOf("=");
    if (index <= 0) continue;
    into.set(token.slice(0, index), token.slice(index + 1));
  }
  return into;
}

/** `EnvironmentFile=` contents: one assignment per line, `#` comments and blanks ignored. */
function mapFromEnvironmentFile(text) {
  const map = new Map();
  for (const line of String(text ?? "").split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const index = trimmed.indexOf("=");
    map.set(trimmed.slice(0, index).trim(), trimmed.slice(index + 1).trim());
  }
  return map;
}

/**
 * The installed unit fragment, for the case the `Environment` property answers empty or absent. Reads
 * every `Environment=` line plus every `EnvironmentFile=` the fragment names. systemd specifiers (`%t`)
 * are not expanded: a unit that needs them sets STATE_DIR or ACTIVATE_MARKER literally, and anything
 * else is refused rather than guessed.
 */
function readUnitFragment(fragmentPath, { readFile }) {
  if (!fragmentPath) return { ok: false, failure: "unit-file-unreadable" };
  let text = null;
  try {
    text = readFile(fragmentPath);
  } catch {
    return { ok: false, failure: "unit-file-unreadable" };
  }
  const map = new Map();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("Environment=")) {
      assignmentsToMap(splitEnvAssignments(trimmed.slice("Environment=".length)), map);
      continue;
    }
    if (!trimmed.startsWith("EnvironmentFile=")) continue;
    let target = trimmed.slice("EnvironmentFile=".length).trim();
    if (target.startsWith("-")) target = target.slice(1).trim();
    if (target === "" || target.includes("%")) continue;
    try {
      for (const [key, value] of mapFromEnvironmentFile(readFile(target))) {
        map.set(key, value);
      }
    } catch {
      return { ok: false, failure: "unit-file-unreadable" };
    }
  }
  return { ok: true, map };
}

/* -----------------------------------------------------------------------------------------------
 * Deriving the marker path from the unit's own environment
 * ----------------------------------------------------------------------------------------------- */

/**
 * Marker precedence, in the order the host wrapper's own defaults state: the unit's `ACTIVATE_MARKER=`,
 * then its `STATE_DIR` plus `/ACTIVATE`, then `TASK_ID` through the lowercased state-root derivation.
 * A value that is present but is not an absolute path is `env-unresolvable`, never joined relative to
 * wherever the tool happens to be standing.
 */
export function deriveMarker({ envMap, stateRoot = DEFAULT_STATE_ROOT }) {
  const marker = (envMap.get("ACTIVATE_MARKER") ?? "").trim();
  if (marker !== "") {
    if (!marker.startsWith("/")) return { code: "env-unresolvable", detail: "ACTIVATE_MARKER is not an absolute path" };
    return { marker: resolvePath(marker), source: "activate-marker" };
  }
  const stateDir = (envMap.get("STATE_DIR") ?? "").trim();
  if (stateDir !== "") {
    if (!stateDir.startsWith("/")) return { code: "env-unresolvable", detail: "STATE_DIR is not an absolute path" };
    return { marker: resolvePath(join(stateDir, MARKER_NAME)), source: "state-dir" };
  }
  const taskId = envMap.has("TASK_ID") ? String(envMap.get("TASK_ID")).trim() : "";
  if (taskId === "") return { code: "task-id-missing" };
  if (!TASK_ID_RE.test(taskId)) {
    return { code: "task-id-unsafe", detail: `TASK_ID is not one safe path segment: ${JSON.stringify(taskId)}` };
  }
  // A relative state root is refused rather than completed against the current directory: the record line
  // this derivation feeds into a handoff entry a human reads days later, and a path whose meaning depends on
  // where the next reader happened to be standing is the same class of wrong address as the reported incident.
  if (!stateRoot.startsWith("/")) {
    return { code: "state-root-relative", detail: `--state-root must be absolute, got ${JSON.stringify(stateRoot)}` };
  }
  // Lowercased because that is the measured on-disk spelling: the unit says RUFU-684, the directory is rufu-684-prod-redeploy.
  return { marker: resolvePath(join(stateRoot, `${taskId.toLowerCase()}${STATE_DIR_SUFFIX}`, MARKER_NAME)), source: "task-id", taskId };
}

/** One unit's own truth: its state properties plus the marker path its environment yields, if any. */
function inspectUnit(unit, { scope, stateRoot, run, readFile }) {
  const show = run([...scopeArgs(scope), "show", unit, "-p", "LoadState", "-p", "UnitFileState", "-p", "ActiveState", "-p", "FragmentPath", "-p", "Environment"]);
  if (!show || !show.ok) {
    return { code: show?.failure ?? "systemctl-unavailable", facts: {} };
  }
  const props = parseProperties(show.stdout);
  const loadState = (props.get("LoadState") ?? "").trim();
  const facts = {
    load_state: loadState,
    unit_file_state: (props.get("UnitFileState") ?? "").trim(),
    active_state: (props.get("ActiveState") ?? "").trim(),
    fragment_path: (props.get("FragmentPath") ?? "").trim(),
    env: (props.get("Environment") ?? "").trim(),
  };
  // An absent LoadState is not "the unit is gone", it is "this manager did not answer at all", which is
  // the wrong-manager shape RUFU-1300 measured. Only the literal not-found may be read as absence.
  if (loadState === "") return { code: "systemctl-unavailable", facts };
  if (loadState === "not-found") return { code: "unit-not-found", facts };
  if (loadState === "masked") return { code: "unit-masked", facts };

  const envMap = assignmentsToMap(splitEnvAssignments(facts.env));
  let resolvedFrom = "environment";
  if (facts.env === "") {
    const fragment = readUnitFragment(facts.fragment_path, { readFile });
    if (!fragment.ok) return { code: fragment.failure, facts };
    resolvedFrom = "unit-file";
    for (const [key, value] of fragment.map) envMap.set(key, value);
  }
  // Neither the property nor the installed fragment yielded a single assignment: the tool cannot name the
  // directory this unit reads at all, which is `env-unresolvable`. That is a different condition from an
  // environment that exists and simply omits TASK_ID (`task-id-missing`), and the distinction is what
  // tells an operator "the manager lied to us" apart from "the unit is misconfigured". An empty
  // `Environment=` is characteristic of querying the wrong manager (RUFU-1300: the system instance answers
  // it empty and reports the user unit inactive), so it is never answered with a default.
  if (envMap.size === 0) {
    return {
      code: "env-unresolvable",
      detail:
        facts.env === ""
          ? `the Environment property is empty and the installed fragment ${facts.fragment_path || "(no fragment path)"} carries no Environment= assignment either`
          : "the unit environment carries no KEY=VALUE assignment at all",
      facts,
      resolvedFrom,
    };
  }

  const derived = deriveMarker({ envMap, stateRoot });
  if (derived.code) return { code: derived.code, detail: derived.detail, facts, resolvedFrom };
  return { marker: derived.marker, taskId: derived.taskId, facts, resolvedFrom, envMap };
}

/** Every service unit of the watchdog family, best effort. A failed enumeration costs no verdict. */
function familyServiceUnits(unit, { scope, run, familyGlob }) {
  const glob = familyGlob ?? `${unit.replace(/\.[^.]+$/, "").replace(/-[^-]+$/, "")}*`;
  const listed = run([...scopeArgs(scope), "list-unit-files", "--no-legend", "--no-pager", "--type=service", glob]);
  if (!listed || !listed.ok) return [];
  const names = new Set();
  for (const line of String(listed.stdout).split("\n")) {
    const name = line.trim().split(/\s+/)[0];
    if (name && name.endsWith(".service")) names.add(name);
  }
  return [...names].sort();
}

/* -----------------------------------------------------------------------------------------------
 * The one resolution the whole contract rests on
 * ----------------------------------------------------------------------------------------------- */

/**
 * Resolve, and in `--write` mode also write, one activation request.
 *
 * Returns `{ exit, verdict, code, facts, marker }`. `facts` is exactly what stdout prints, so `--json`
 * and the row form cannot disagree. Nothing here ever creates a directory and nothing here reads or
 * writes the watchdog's own state file.
 */
export function resolveRequest(
  {
    unit = DEFAULT_UNIT,
    scope,
    stateRoot = DEFAULT_STATE_ROOT,
    familyGlob,
    attempted = null,
    tip = null,
    mode = "resolve",
  } = {},
  deps = {},
) {
  const run = deps.runSystemctl ?? defaultRunSystemctl;
  const readFile = deps.readFile ?? ((path) => readFileSync(path, "utf8"));
  const exists = deps.exists ?? existsSync;
  const writeFile = deps.writeFile ?? ((path, data) => writeFileSync(path, data));
  const rename = deps.rename ?? ((from, to) => renameSync(from, to));
  const now = deps.now ?? (() => new Date());
  const resolvedScope = (scope ?? (deps.env ?? process.env)[SCOPE_ENV_KEY] ?? DEFAULT_SCOPE).trim();

  const facts = {
    unit,
    scope: resolvedScope,
    load_state: "",
    unit_file_state: "",
    active_state: "",
    fragment_path: "",
    env: "",
    resolved_from: "",
    resolved_marker: "",
    live_markers: [],
    attempted_marker: attempted ?? "",
    previous_tip: "",
    record_line: "",
    code: "",
  };

  const remedyFor = (code) => {
    if (code === "dead-directory" || code === "override-not-in-unit") {
      return `point the request at the live path the tool resolved (${facts.live_markers.join(", ") || "(none resolved)"}); this tool refuses rather than writing where nobody polls`;
    }
    if (code === "state-dir-missing") {
      // Naming the install as the owner of the directory is the point: the alternative reading of this
      // refusal is "mkdir it", which is precisely the action that produced a directory that looks live.
      return `the state directory the unit points at does not exist (${dirname(facts.resolved_marker) || "(unresolved)"}); installing or re-pointing the watchdog unit owns creating it, this tool will not`;
    }
    return `repair or install the unit named above, then re-run --resolve; this tool refuses rather than creating state directories`;
  };

  const refuse = (code, detail = "") => ({
    exit: EXIT_BY_CODE[code] ?? 2,
    verdict: `REFUSED(${code})`,
    code,
    detail,
    remedy: remedyFor(code),
    marker: null,
    facts: { ...facts, code },
  });

  // The scope is settled BEFORE anything is asked, so an unknown value costs zero calls: a default here
  // would reproduce RUFU-1300's empty-answer-as-truth exactly.
  if (resolvedScope !== "user" && resolvedScope !== "system") {
    return refuse("scope-unknown", `scope must be user or system, got ${JSON.stringify(resolvedScope)}`);
  }

  const primary = inspectUnit(unit, { scope: resolvedScope, stateRoot, run, readFile });
  Object.assign(facts, primary.facts);
  if (primary.code) return refuse(primary.code, primary.detail ?? "");
  facts.resolved_from = primary.resolvedFrom;
  facts.resolved_marker = primary.marker;

  const liveMarkers = new Set([primary.marker]);
  const family = familyServiceUnits(unit, { scope: resolvedScope, run, familyGlob });
  const unitDeclaresOwnMarkerPath = primary.envMap
    ? primary.envMap.has("ACTIVATE_MARKER") || primary.envMap.has("STATE_DIR")
    : false;
  for (const name of family) {
    // The primary unit's own marker is already in the set; re-showing it would only cost a call.
    if (name === unit) continue;
    const sibling = inspectUnit(name, { scope: resolvedScope, stateRoot, run, readFile });
    if (sibling.marker) liveMarkers.add(sibling.marker);
  }
  facts.live_markers = [...liveMarkers].sort();
  // Defensive, never decorative: an empty live list would mean "no installed unit reads anywhere", and
  // writing then is exactly the D-0162a failure this file exists to refuse.
  if (facts.live_markers.length === 0) return refuse("env-unresolvable", "no installed unit of the family yields a marker path");

  const marker = primary.marker;
  if (!exists(dirname(marker))) {
    return refuse("state-dir-missing", `resolved state directory is absent: ${dirname(marker)}`);
  }

  if (attempted !== null && attempted !== "") {
    if (!facts.live_markers.includes(attempted)) {
      // Two refusal codes for one wrong directory, split by whose claim the path is. When the unit
      // itself declares ACTIVATE_MARKER= or STATE_DIR=, the live path is spoken for and the caller's
      // path is simply one nothing reads: `dead-directory`, the D-0162a shape. When the unit's own
      // environment names no marker key at all, the caller's path is an override asserted from outside
      // the unit, so it is reported as `override-not-in-unit`: the unit was never told to read there.
      // Both exit 1, both name the attempted path and every live path, and neither writes.
      const code = unitDeclaresOwnMarkerPath ? "dead-directory" : "override-not-in-unit";
      const detail = unitDeclaresOwnMarkerPath
        ? `attempted marker ${attempted} is read by no installed unit; the live path is ${facts.live_markers.join(", ")}`
        : `attempted marker ${attempted} is an ACTIVATE_MARKER the live unit's own environment does not carry; the live path is ${facts.live_markers.join(", ")}`;
      return refuse(code, detail);
    }
  }

  const target = attempted !== null && attempted !== "" ? attempted : marker;

  if (mode === "write") {
    const cleanTip = String(tip ?? "").trim();
    if (!TIP_RE.test(cleanTip)) {
      return refuse("bad-tip", `--tip needs 7-40 hex digits, got ${JSON.stringify(cleanTip)}`);
    }
    /*
    FNXC:ProdRedeployMarkerTip 2026-12-07-22:44:
    The watchdog compares this marker byte-for-byte against the FULL tip — `[ "$act_tip" != "$MAIN_TIP" ]` in
    ~/bin/fusion-prod-redeploy-on-landing.sh — while it logs BOTH sides truncated to 12 characters. An abbreviated
    marker is therefore refused on every poll, and the refusal reads as two identical-looking strings
    ('853c1bff9633' vs 853c1bff9633): a length mismatch wearing a mismatch's clothing. So the writer expands a
    short tip to the commit it names, and refuses a prefix that is ambiguous or does not resolve, instead of
    publishing a request that can never be honoured.
    */
    let cleanTipNormalized = cleanTip.toLowerCase();
    if (cleanTipNormalized.length < 40) {
      const repoRoot = resolvePath(dirname(fileURLToPath(import.meta.url)), "..");
      const expanded = spawnSync("git", ["rev-parse", "--verify", `${cleanTip}^{commit}`], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      const full = String(expanded.stdout ?? "").trim().toLowerCase();
      if (expanded.status !== 0 || !/^[0-9a-f]{40}$/.test(full)) {
        return refuse(
          "tip-unresolvable",
          `--tip ${JSON.stringify(cleanTip)} does not resolve to exactly one commit in ${repoRoot}; ` +
            `write the full 40-hex tip instead (the marker reader compares the whole string)`,
        );
      }
      cleanTipNormalized = full;
    }

    let previous = "";
    try {
      previous = readFile(target).trim();
    } catch {
      previous = "";
    }
    if (previous !== "" && previous !== cleanTipNormalized) facts.previous_tip = previous;

    // Atomic inside the ALREADY-EXISTING live directory: a temp file in the same directory plus rename,
    // so the watchdog never observes a half-written marker and no new directory is ever needed.
    const temp = join(dirname(target), `.${MARKER_NAME}.tmp-${process.pid}`);
    try {
      writeFile(temp, `${cleanTipNormalized}\n`);
      rename(temp, target);
    } catch (error) {
      // Leave nothing stray behind if the staging died halfway: a half-written marker in the live
      // directory would be read by the watchdog as a request nobody authorised.
      try {
        unlinkSync(temp);
      } catch {
        /* nothing to clean, or the directory refuses; the refusal below is the report */
      }
      return refuse("write-unproven", `could not stage the marker: ${error?.code ?? error?.message ?? "unknown"}`);
    }
    let readBack = "";
    try {
      readBack = readFile(target).trim();
    } catch {
      readBack = "";
    }
    if (readBack !== cleanTip.toLowerCase()) {
      return refuse("write-unproven", `marker did not read back as written: ${target}`);
    }
    facts.record_line = [
      "- activation-request:",
      `path=${target}`,
      `tip=${cleanTip.toLowerCase()}`,
      `unit=${unit}`,
      `scope=${resolvedScope}`,
      `resolved-from=${primary.resolvedFrom === "unit-file" ? "unit-file" : "environment"}`,
      `at=${now().toISOString().replace(/\.\d{3}Z$/, "Z")}`,
    ].join(" ");
  }

  return { exit: 0, verdict: mode === "write" ? "WRITTEN" : "RESOLVED", code: "", detail: "", marker: target, facts: { ...facts, code: "" } };
}

/* -----------------------------------------------------------------------------------------------
 * Output shape
 * ----------------------------------------------------------------------------------------------- */

const ROW_KEYS = [
  "unit",
  "scope",
  "load_state",
  "unit_file_state",
  "active_state",
  "fragment_path",
  "env",
  "resolved_from",
  "resolved_marker",
  "live_markers",
  "attempted_marker",
  "previous_tip",
  "record_line",
  "code",
];

/** One field per row, verdict LAST, empty values still printed: the scripts/lane-root-check.sh shape. */
export function formatRows(result) {
  const rows = [];
  for (const key of ROW_KEYS) {
    const value = result.facts[key];
    rows.push(`${key}=${Array.isArray(value) ? value.join(",") : value}`);
  }
  if (result.detail) rows.push(`refusal=${result.detail}`);
  if (result.code && result.remedy) rows.push(`remedy=${result.remedy}`);
  rows.push(`verdict=${result.verdict}`);
  return rows;
}

/** A refusal prints no record line: a record line in the log is itself the evidence of a resolved write. */
export function toJson(result) {
  return {
    ...result.facts,
    verdict: result.verdict,
    exit: result.exit,
    ...(result.detail ? { detail: result.detail } : {}),
    ...(result.code && result.remedy ? { remedy: result.remedy } : {}),
  };
}

/* -----------------------------------------------------------------------------------------------
 * CLI
 * ----------------------------------------------------------------------------------------------- */

/*
FNXC:DeployStateAuthority 2026-12-14-20:35 (RUFU-1477):
The state root accumulates one directory per TASK_ID, because the deploy script derives
STATE_DIR from TASK_ID with no glob and no iteration. Measured 2026-12-14: twelve such
directories, twelve mutually contradictory DEPLOYED= values, and the script's DEFAULT
directory (RUFU-1008) held one 523 commits behind main while a non-default directory
(RUFU-684) held the value that was true. So "read the default directory" is the wrong
reader, and this module now owns the question instead.

Two decisions encode the lesson rather than the symptom:

  1. The state file is parsed by splitting each line on the FIRST '=', never by column
     offset. `DEPLOYED=` is nine characters, so its value starts at column 10; a reader
     that slices from column 11 yields a 39-character fragment that looks like a corrupt
     SHA. That off-by-one was measured in production and produced a phantom "DEPLOYED
     marker corrupt" finding before it was retracted.
  2. Authority is RANKED BY GIT ANCESTRY and the verdict REFUSES when the ranking does not
     separate the candidates. No state directory is authoritative by construction — each
     records what one deploy lane last did, not what is running — so a reader that picked
     the first directory it read would fabricate an answer. Reporting the disagreement is
     the honest outcome; naming a winner is not.
*/

/** Closed refusal vocabulary for the set-wide reader. One code, one sentence, one test. */
export const DEPLOY_SET_REFUSAL_CODES = Object.freeze([
  "state-root-missing",
  "state-root-relative",
  "no-state-dirs",
  "ambiguous-authority",
  "git-ancestry-unproven",
  "state-file-unreadable",
]);

/**
 * Exit meaning. 2 means no verdict could be established at all, which is every case where the
 * set could not be measured; 1 means the set WAS measured and the measurement says the
 * candidates are not separable, which is a real answer about a real set rather than an
 * absent one. 2 and 1 stay distinct so "asked nothing" is never read as "asked and it
 * was ambiguous".
 */
export const DEPLOY_SET_EXIT_BY_CODE = Object.freeze({
  "state-root-missing": 2,
  "state-root-relative": 2,
  "no-state-dirs": 2,
  "ambiguous-authority": 1,
  "git-ancestry-unproven": 2,
  "state-file-unreadable": 2,
});

/**
 * The keys of a state file this module acts on. STAGED is read because it is what the
 * activation marker is compared against; ATTEMPTED and DEPLOYED are recorded verbatim so a
 * reader never has to guess which of the three a directory was asserting.
 */
export const STATE_FILE_KEYS = Object.freeze(["DEPLOYED", "STAGED", "ATTEMPTED"]);

/**
 * Parse one state file's body. Splitting on the first '=' is deliberate (see the FNXC note
 * above): a KEY=value line may carry a value containing '=', and a fixed-width slice would
 * silently truncate it. Unknown keys are ignored rather than rejected, because the file is
 * written by the deploy script and gains keys without this module's involvement.
 *
 * @param {string} text raw state file body
 * @returns {{ values: Record<string, string>, lineCount: number }}
 */
export function parseDeployStateFile(text) {
  const values = {};
  let lineCount = 0;
  for (const rawLine of String(text ?? "").split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    lineCount += 1;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) continue;
    values[key] = line.slice(eq + 1).trim();
  }
  return { values, lineCount };
}

/**
 * Read every `*-prod-redeploy` directory under the state root and rank the DEPLOYED tips
 * each one asserts, by git ancestry against `base`.
 *
 * The ranking question is "is this tip an ancestor of that tip", which is the only ordering
 * the state files can support: two tips with no ancestor relation between them are not
 * ordered by recency, they are simply different lines of work, and refusing is the honest
 * answer for that set.
 *
 * @param {object} deps
 * @param {string} deps.stateRoot absolute directory holding the per-TASK_ID state directories
 * @param {string} deps.base ref every tip is compared against (a ref NAME, never a tip)
 * @param {(p: string) => string[]} deps.readDir directory listing
 * @param {(p: string) => string} deps.readFile file body
 * @param {(args: string[]) => { status: number, stdout: string }} deps.runGit git plumbing
 * @returns {{ outcome: string, code: string|null, candidates: Array<object>, basis: string|null }}
 */
export function resolveDeployedAcrossStateRoot(deps) {
  const { stateRoot, base, readDir, readFile, runGit } = deps;
  const refuse = (code, extra = {}) => ({
    outcome: "refused",
    code,
    candidates: [],
    basis: null,
    ...extra,
  });

  if (typeof stateRoot !== "string" || stateRoot === "") {
    return refuse("state-root-relative");
  }
  if (!stateRoot.startsWith("/")) return refuse("state-root-relative");

  let entries;
  try {
    entries = readDir(stateRoot);
  } catch {
    return refuse("state-root-missing");
  }

  const dirs = entries
    .filter((name) => name.endsWith(STATE_DIR_SUFFIX))
    .sort();
  if (dirs.length === 0) return refuse("no-state-dirs");

  const candidates = [];
  for (const dir of dirs) {
    const statePath = `${stateRoot}/${dir}/state`;
    let parsed;
    try {
      parsed = parseDeployStateFile(readFile(statePath));
    } catch {
      return refuse("state-file-unreadable", { candidates: [{ dir, error: "state-file-unreadable" }] });
    }
    const deployed = parsed.values.DEPLOYED ?? "";
    if (deployed === "") continue; // a directory that never deployed asserts nothing
    if (!TIP_RE.test(deployed)) {
      candidates.push({ dir, tip: deployed, tipValid: false });
      continue;
    }
    candidates.push({
      dir,
      tip: deployed,
      tipValid: true,
      staged: parsed.values.STAGED ?? "",
      attempted: parsed.values.ATTEMPTED ?? "",
    });
  }

  if (candidates.length === 0) return refuse("no-state-dirs");

  const valid = candidates.filter((candidate) => candidate.tipValid);
  if (valid.length !== candidates.length) {
    // A malformed tip is evidence the set is not readable, not a candidate to ignore.
    return refuse("git-ancestry-unproven", { candidates });
  }

  const distinct = [...new Set(valid.map((candidate) => candidate.tip))];
  if (distinct.length === 1) {
    // Every directory that deployed anything agrees, so the set has one answer.
    return {
      outcome: "resolved",
      code: null,
      candidates: valid,
      basis: base,
      tip: distinct[0],
    };
  }

  // More than one tip is claimed. Order them by ancestry against `base`; a set that does not
  // separate cleanly is refused rather than guessed.
  const ordered = [];
  for (const tip of distinct) {
    const probe = runGit(["merge-base", "--is-ancestor", tip, base]);
    ordered.push({ tip, ancestorOfBase: probe.status === 0 });
  }
  const descendantCount = ordered.filter((entry) => entry.ancestorOfBase).length;
  const unprovable = ordered.filter((entry) => !entry.ancestorOfBase);

  if (unprovable.length > 0 && descendantCount === 0) {
    return refuse("git-ancestry-unproven", { candidates: valid, basis: base });
  }
  if (descendantCount === 0) {
    return refuse("ambiguous-authority", { candidates: valid, basis: base });
  }

  /*
   * The winner is the tip that CONTAINS every other claimed tip, not the first one that
   * happens to descend from base. Those differ: base-descend tells you a tip is on the main
   * line, containment tells you it supersedes the others, and only the second is an answer to
   * "which directory is right". Picking the first base-descendant named an OLDER directory as
   * authoritative whenever two on-line tips disagreed, which is the defect this reader exists
   * to remove wearing this module's name.
   */
  const containsAll = (entry) =>
    ordered.every((other) => {
      if (other === entry) return true;
      return runGit(["merge-base", "--is-ancestor", other.tip, entry.tip]).status === 0;
    });
  const winners = ordered.filter(containsAll);
  if (winners.length !== 1) {
    // Zero winners means the set is genuinely ambiguous; more than one cannot happen (two tips
    // each containing the other would make them equal), but refusing is cheaper than assuming.
    return refuse("ambiguous-authority", { candidates: valid, basis: base });
  }
  const winner = winners[0];
  const others = ordered.filter((entry) => entry !== winner);

  return {
    outcome: "resolved",
    code: null,
    candidates: valid,
    basis: base,
    tip: winner.tip,
    supersededTips: others.map((entry) => entry.tip),
  };
}

export function parseArgs(argv, env = process.env) {
  let mode = "resolve";
  let tip = null;
  let attempted = null;
  let unit = DEFAULT_UNIT;
  let familyGlob;
  let scope = env[SCOPE_ENV_KEY];
  let stateRoot = env.PROD_REDEPLOY_STATE_ROOT ?? DEFAULT_STATE_ROOT;
  let json = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const take = (name) => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new UsageError(`${name} needs a value`);
      }
      index += 1;
      return next;
    };
    const valueOr = (name) => (arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : take(name));

    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--json") json = true;
    else if (arg === "--resolve") {
      if (mode === "write") throw new UsageError("--resolve and --write are exclusive");
      mode = "resolve";
    } else if (arg === "--write") mode = "write";
    else if (arg === "--tip" || arg.startsWith("--tip=")) tip = valueOr("--tip");
    else if (arg === "--at" || arg.startsWith("--at=")) attempted = valueOr("--at");
    else if (arg === "--unit" || arg.startsWith("--unit=")) unit = valueOr("--unit");
    else if (arg === "--family" || arg.startsWith("--family=")) familyGlob = valueOr("--family");
    else if (arg === "--scope" || arg.startsWith("--scope=")) scope = valueOr("--scope");
    else if (arg === "--state-root" || arg.startsWith("--state-root=")) stateRoot = valueOr("--state-root");
    else if (arg.startsWith("-")) throw new UsageError(`unknown option ${arg}`);
    else throw new UsageError(`positional arguments are not accepted: ${arg}`);
  }

  if (help) return { help: true };
  if (mode === "write" && (tip === null || String(tip).trim() === "")) {
    throw new UsageError("--write needs --tip <sha>");
  }
  return { mode, tip, attempted, unit, familyGlob, scope, stateRoot, json };
}

class UsageError extends Error {}

export function main(argv = process.argv.slice(2), io = console, deps = {}) {
  let parsed;
  try {
    parsed = parseArgs(argv, deps.env ?? process.env);
  } catch (error) {
    io.error(`prod-redeploy-marker: ${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (parsed.help) {
    io.log(USAGE);
    return 0;
  }

  let result;
  try {
    result = resolveRequest(parsed, deps);
  } catch (error) {
    // Anything the resolver could not classify is "could not ask", never a silent 0.
    io.error(`prod-redeploy-marker: unexpected failure: ${error?.stack ?? error}`);
    return 2;
  }

  if (parsed.json) {
    io.log(JSON.stringify(toJson(result), null, 2));
    return result.exit;
  }
  for (const row of formatRows(result)) {
    io.log(row);
  }
  return result.exit;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
