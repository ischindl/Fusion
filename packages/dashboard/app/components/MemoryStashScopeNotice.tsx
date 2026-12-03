import { useTranslation } from "react-i18next";
// Direct module import, not the `../api` compatibility barrel: `api/legacy.ts` re-exports an explicit
// named list from `system/memory`, so a helper added there is NOT reachable through the barrel until
// it is listed. Same pattern `TerminalLauncher.tsx` uses for `api/system/workflows`.
import { stashScopeDroppedCount, type StashReadScope } from "../api/system/memory.js";

/**
 * One sentence: this project's Stash read was answered, and some of those rows belonged to someone
 * else. Renders nothing when there is nothing to report.
 *
 * FNXC:StashReadScope 2026-11-19-13:41 (RUFU-1008):
 * WHY A SHARED COMPONENT. Two surfaces show a memory retrieval result — Settings > Memory and the
 * Memory view — and both must tell this truth identically. Written twice it would drift (and one
 * copy silently missing is exactly how a drop became invisible in the first place), so the wording
 * lives here and both surfaces mount this. It is a module-scope component, not one declared inside
 * another: a nested definition remounts the subtree on every parent render.
 *
 * WHAT IT MUST NEVER DO: quote a dropped line, name the other project, or show the Stash URL. The
 * counts are the whole payload — the operator needs to know the answer was filtered, not to read
 * another project's memory.
 */
export function MemoryStashScopeNotice({ scope }: { scope?: StashReadScope | null }) {
  const { t } = useTranslation("app");
  if (stashScopeDroppedCount(scope) <= 0 || !scope) return null;
  return (
    <small>
      {t("memory.stashScopeDropped", "Excluded {{foreign}} line(s) from other Fusion projects and {{unidentified}} line(s) with no project identity.", {
        foreign: scope.droppedForeignCount,
        unidentified: scope.droppedUnidentifiedCount,
      })}
    </small>
  );
}

/** The scope facts one memory surface knows about its last Stash interaction. */
export interface MemoryStashScopeState {
  /** The configured scope value, named so a refusal reads as "this key, this workspace". */
  configuredScope?: string | null;
  /** Which mechanism isolated the last read: `scope` (server) or `discriminator` (client-side). */
  isolation?: string | null;
  /** `forbidden` (server 403 on the scope) or `format` (the value itself was refused). */
  refusal?: string | null;
  /** The last Stash read-outcome code, rendered beside the refusal so panel and log agree. */
  outcome?: string | null;
}

/**
 * Did the scope the operator configured actually do the isolating?
 *
 * FNXC:StashProjectScope 2026-12-03-16:05 (RUFU-1154):
 * A configured scope that Stash refused is the one state an operator must not be allowed to miss: the
 * panel would otherwise keep listing rows from the personal read domain and look healthy, which is the
 * silent-fallback failure STAS-494 rules out. So a refusal renders even when zero rows were dropped — the
 * drop count is empty precisely because the scoped read returned nothing. A working scope renders nothing
 * extra; `discriminator` isolation beside a configured scope renders one factual line, because that
 * combination is a real state (the scope is set and an unscoped read answered) and hiding it would let an
 * operator believe in a server-side boundary that never ran.
 *
 * What it still never does: quote rows, the Stash URL, or any response body. The identifier shown is the
 * one the operator typed, and the code comes from the closed read-outcome set.
 */
export function MemoryStashScopeStateNotice({ state }: { state?: MemoryStashScopeState | null }) {
  const { t } = useTranslation("app");
  if (!state?.configuredScope) return null;
  if (state.refusal === "forbidden") {
    return (
      <small>
        {t(
          "memory.stashScopeForbidden",
          "Stash refused the scope {{scope}} ({{code}}): this API key is not a member of that workspace. Nothing was read from it and Fusion did not fall back to the unscoped store — provision the key for that workspace instead of retrying.",
          { scope: state.configuredScope, code: state.outcome ?? "refused-scope" },
        )}
      </small>
    );
  }
  if (state.refusal === "format") {
    return (
      <small>
        {t(
          "memory.stashScopeMalformed",
          "Stash refused the configured scope {{scope}} as malformed ({{code}}): the value must be a Stash workspace UUID. Nothing was read and Fusion did not fall back to the unscoped store.",
          { scope: state.configuredScope, code: state.outcome ?? "rejected-request" },
        )}
      </small>
    );
  }
  if (state.isolation === "scope") return null;
  return (
    <small>
      {t(
        "memory.stashScopeNotIsolating",
        "Scope {{scope}} is configured, but the last read was isolated by Fusion's own project filter ({{code}}) rather than by Stash.",
        { scope: state.configuredScope, code: state.outcome ?? "none-recorded" },
      )}
    </small>
  );
}
