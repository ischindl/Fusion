/**
 * FNXC:StashScopeDiscoverUI 2026-12-04-21:05 (operator decision, same day):
 * The scope route (`POST /api/memory/stash/scope`, RUFU-1337-lineage) landed as an HTTP-only surface, which
 * left the operator with a two-handed flow: run curl against the board, read a UUID off the terminal, paste it
 * into the `stashScopeUserId` row. The operator named the missing half directly ("ako si to vymyslel bez
 * tlacitka ?") and chose the shape this file implements: **a button that only fills the field**. So the
 * asymmetry below is the requirement, not an oversight:
 *
 * - This component never persists. It sends no `apply` key, so the route's write arm is unreachable from the
 *   UI; the adopted value lands in `form.stashScopeUserId` and reaches the store through the modal's own Save
 *   (and therefore through the settings revision history like any typed value). One write authority, one
 *   visible confirmation step.
 * - It never provisions. `op: "provision"` is the only verb that can create a Stash workspace, that create is
 *   not idempotent and has no delete (scope-contract-for-integrators.md §2/§4), so the affordance offered
 *   here is read-only and says so when there is nothing to adopt.
 * - It never picks for the operator. `ambiguous` renders the candidates and waits for a click; a guessed
 *   scope is a hard 403 on every later memory read (contract §3, no fallback).
 *
 * WHY A COMPONENT OF ITS OWN rather than state inside `MemorySection`: the section is presentational
 * (`sections/context.ts`) and already carries a prop bag of 25 fields; this affordance owns one request and
 * its own outcome. Module scope, not a definition inside `MemorySection` — a nested component would remount
 * the subtree on every parent render (Standing Rule: Never Declare A Component Inside Another Component).
 *
 * What it must never render: the Stash URL, the API key, or any response body beyond workspace names and the
 * scope UUID the operator is about to adopt (a scope id is not a secret — it is what the row displays).
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { getErrorMessage, type StashWorkspaceCandidate } from "@fusion/core";
import { discoverStashScope, type StashScopeDiscoverResponse } from "../../api/system/memory.js";
import "./StashScopeDiscover.css";

/** Fixed refusal vocabulary of `discoverStashScopeUserId`, mapped 1:1 so no code can render as "nothing found". */
const REFUSAL_MESSAGE_KEYS: Record<string, string> = {
  "key-unresolved": "settings.memory.scopeDiscoverRefusedKey",
  "refused-auth": "settings.memory.scopeDiscoverRefusedAuth",
  "refused-scope": "settings.memory.scopeDiscoverRefusedScope",
  "rejected-request": "settings.memory.scopeDiscoverRefusedRequest",
  timeout: "settings.memory.scopeDiscoverRefusedTimeout",
  "no-connection": "settings.memory.scopeDiscoverRefusedConnection",
  unreachable: "settings.memory.scopeDiscoverRefusedUnreachable",
  malformed: "settings.memory.scopeDiscoverRefusedMalformed",
};

type DiscoverState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "result"; response: StashScopeDiscoverResponse }
  | { kind: "failed"; message: string };

export interface StashScopeDiscoverProps {
  /** Project the lookup runs against; the route reads `stashUrl` and the resolved key from this project. */
  projectId?: string;
  /** The value currently in the form, so an adoption that changes nothing can say so instead of filling. */
  currentScope?: string | null;
  /** Optional workspace label that resolves an otherwise ambiguous list (mirrors the route's `label`). */
  label?: string;
  /** Fills the form field. The only write this component can cause, and it is not a persistence. */
  onAdopt: (scopeUserId: string) => void;
}

export function StashScopeDiscover({ projectId, currentScope, label, onAdopt }: StashScopeDiscoverProps) {
  const { t } = useTranslation("app");
  const [state, setState] = useState<DiscoverState>({ kind: "idle" });
  const [chosenScope, setChosenScope] = useState<string | null>(null);

  const trimmedCurrent = typeof currentScope === "string" ? currentScope.trim() : "";

  const runDiscover = async () => {
    // A double-click must not open two lookups: the disabled attribute is the visual half, this is the real one.
    if (state.kind === "loading") return;
    // Each lookup starts from "this click has filled nothing": a carry-over would let a second click on an
    // already-adopted scope re-announce "Filled the field above" after the operator pressed Save. See the
    // alreadyCurrent line in renderResult.
    setChosenScope(null);
    setState({ kind: "loading" });
    try {
      const response = await discoverStashScope({ label: label?.trim() || undefined, projectId });
      setState({ kind: "result", response });
      // One candidate answered unambiguously: fill the field, but leave persistence to Save.
      if (response.outcome === "adopted" && response.scopeUserId && response.scopeUserId !== trimmedCurrent) {
        // Same bookkeeping `adoptCandidate` does for a picked candidate: this click is what filled the field.
        setChosenScope(response.scopeUserId);
        onAdopt(response.scopeUserId);
      }
    } catch (err) {
      setState({ kind: "failed", message: getErrorMessage(err) || "Stash scope lookup failed" });
    }
  };

  const adoptCandidate = (candidate: StashWorkspaceCandidate) => {
    setChosenScope(candidate.scopeUserId);
    onAdopt(candidate.scopeUserId);
  };

  /*
  FNXC:StashScopeDiscoverUI 2026-12-04-21:05:
  Every status line carries `data-outcome` with the raw code from the closed discovery vocabulary. It is not a
  test hook: the sentence beside it is translated per locale, while an operator inspecting the surface (and any
  CSS that colours a refusal differently from a success) needs the code the route actually answered with — the
  same reason the refusal copy quotes the code in prose.
  */
  const renderResult = () => {
    if (state.kind !== "result") return null;
    const { response } = state;
    const skipped = response.skippedNonUuidCount
      ? (
        <small className="settings-stash-scope-discover__note">
          {t(
            "settings.memory.scopeDiscoverSkippedNonUuid",
            "{{count}} listed row(s) carry a scope id that is not a UUID and were not offered — the server rejects a non-UUID scope header.",
            { count: response.skippedNonUuidCount },
          )}
        </small>
      )
      : null;

    if (response.outcome === "adopted" && response.scopeUserId) {
      /*
      FNXC:StashScopeDiscoverFilledNotice 2026-12-07-00:53 (RUFU-1353):
      `trimmedCurrent` is a prop that the adoption itself changes. In the real modal the form updates the
      moment this component calls `onAdopt`, so the parent re-renders with `currentScope` equal to the value
      the operator just adopted, and the pure comparison used to answer "already current" — re-describing the
      operator's own click as a pre-existing configuration and dropping the only sentence that says Save is
      still owed. "Nothing is stored until you press Save" was therefore unreachable on the one surface it
      matters, and the sibling candidate-pick path never had the bug because it tracks `chosenScope`.
      So the comparison asks the question the sentence answers: did THIS click fill it?
      */
      const alreadyCurrent = chosenScope !== response.scopeUserId && response.scopeUserId === trimmedCurrent;
      return (
        <>
          <small className="settings-stash-scope-discover__status" data-outcome={response.outcome}>
            {alreadyCurrent
              ? t(
                  "settings.memory.scopeDiscoverAlreadyCurrent",
                  "Stash answered: {{scope}} is the scope already configured here.",
                  { scope: response.scopeUserId },
                )
              : t(
                  "settings.memory.scopeDiscoverFilled",
                  "Filled the field above with {{scope}}. Nothing is stored until you press Save.",
                  { scope: response.scopeUserId },
                )}
          </small>
          {skipped}
        </>
      );
    }

    if (response.outcome === "ambiguous") {
      const candidates = response.candidates ?? [];
      return (
        <>
          <small className="settings-stash-scope-discover__status" data-outcome={response.outcome}>
            {t(
              "settings.memory.scopeDiscoverAmbiguous",
              "Stash shows {{count}} workspaces for this key and did not pick one — a wrong scope makes every later memory read fail, so choose:",
              { count: candidates.length },
            )}
          </small>
          <div className="settings-stash-scope-discover__candidates">
            {candidates.map((candidate) => (
              <button
                key={candidate.workspaceId || candidate.scopeUserId}
                type="button"
                className="btn btn-sm"
                onClick={() => adoptCandidate(candidate)}
              >
                {t("settings.memory.scopeDiscoverUse", "Use {{name}}", { name: candidate.name || candidate.workspaceId })}
                <span className="settings-stash-scope-discover__scope">{candidate.scopeUserId}</span>
              </button>
            ))}
          </div>
          {chosenScope ? (
            <small className="settings-stash-scope-discover__status">
              {t("settings.memory.scopeDiscoverFilled", "Filled the field above with {{scope}}. Nothing is stored until you press Save.", { scope: chosenScope })}
            </small>
          ) : null}
          {skipped}
        </>
      );
    }

    if (response.outcome === "not-provisioned") {
      return (
        <>
          <small className="settings-stash-scope-discover__status" data-outcome={response.outcome}>
            {t(
              "settings.memory.scopeDiscoverNotProvisioned",
              "Stash lists no workspace for this key, so there is no scope to adopt. Creating one stays an explicit action: this button never provisions, because the create is not idempotent and has no undo.",
            )}
          </small>
          {skipped}
        </>
      );
    }

    if (response.outcome === "malformed") {
      return (
        <small className="settings-stash-scope-discover__status" data-outcome={response.outcome}>
          {t(
            "settings.memory.scopeDiscoverRefusedMalformed",
            "Stash answered this lookup with a body that is not a workspace list, so Fusion read no scope from it. Nothing was changed.",
          )}
        </small>
      );
    }

    const refusalKey = REFUSAL_MESSAGE_KEYS[response.outcome];
    if (refusalKey) {
      return (
        <small className="settings-stash-scope-discover__status" data-outcome={response.outcome}>
          {t(refusalKey, "Stash did not answer this scope lookup ({{code}}). Nothing was changed.", { code: response.outcome })}
        </small>
      );
    }

    // Closed-vocabulary belt: an outcome neither adopted/ambiguous/not-provisioned nor a named refusal.
    return (
      <small className="settings-stash-scope-discover__status" data-outcome={String(response.outcome)}>
        {t(
          "settings.memory.scopeDiscoverUnknown",
          "Stash returned an unexpected answer ({{code}}) and nothing was changed.",
          { code: String(response.outcome) },
        )}
      </small>
    );
  };

  return (
    <div className="settings-stash-scope-discover">
      <button
        type="button"
        className="btn btn-sm"
        onClick={() => { void runDiscover(); }}
        disabled={state.kind === "loading"}
      >
        {state.kind === "loading" ? <Loader2 size={14} className="spin" /> : null}
        {t("settings.memory.scopeDiscoverButton", "Find scope in Stash")}
      </button>
      {state.kind === "failed" ? (
        <small className="settings-stash-scope-discover__status">
          {t("settings.memory.scopeDiscoverError", "Scope lookup failed: {{message}}", { message: state.message })}
        </small>
      ) : null}
      {renderResult()}
    </div>
  );
}

export default StashScopeDiscover;
