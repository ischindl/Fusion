/*
FNXC:PlatformHandoff 2026-12-10-14:52 (RUFU-227):
Settings row for the global `platformProjectId` setting: the operator names the project that
develops Fusion itself. When set, an agent that discovers a Fusion product defect files the card
here (the creation-time `platformDefect` flag copies it through the RUFU-203 handoff machinery);
when empty, nothing changes anywhere — same boards, same flow, no new failure modes.

The picker REUSES `ProjectSelector` (the header/transfer picker) rather than authoring a second
dropdown: registered projects only, one selection vocabulary across the app. Remote/cross-node
entries are not listed because `fetchProjects` returns this install's local registry only — the
server independently refuses an unresolvable target with the named `target-unresolvable` reason,
so a stale client view can never smuggle a cross-node handoff through.
*/
import "./GlobalSettingsPlatformProject.css";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchProjects, type ProjectInfo } from "../api";
import { ProjectSelector } from "./ProjectSelector";
import { SettingsHelpTip } from "./settings/SettingsHelpTip";

export interface GlobalSettingsPlatformProjectProps {
  /** The currently persisted project id, or undefined when unset (empty = off). */
  value: string | undefined;
  /** Writes the new selection (a project id) or clears it (undefined = empty/off). */
  onChange: (projectId: string | undefined) => void;
}

export function GlobalSettingsPlatformProject({ value, onChange }: GlobalSettingsPlatformProjectProps) {
  const { t } = useTranslation("app");
  const [projects, setProjects] = useState<ProjectInfo[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchProjects()
      .then((list) => {
        if (!cancelled) setProjects(list);
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const selected = projects?.find((project) => project.id === value) ?? null;

  return (
    <div className="form-group" data-testid="platform-project-row">
      <div className="settings-field-label-row">
        <label className="settings-field-label">{t("settings.globalGeneral.platformProject", "Platform project")}</label>
        <SettingsHelpTip settingKey="platformProjectId">
          {t(
            "settings.globalGeneral.platformProjectHelp",
            " The project that develops Fusion itself. When agents discover a defect in Fusion, they can file it straight into this project instead of working around it locally. Default: unset — no platform project is configured and nothing changes while unset. ",
          )}
        </SettingsHelpTip>
      </div>
      <div className="platform-project-row__current">
        {value ? (
          <>
            <span className="platform-project-row__current-name" data-testid="platform-project-current">
              {selected?.name ?? value}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              data-testid="platform-project-clear"
              onClick={() => onChange(undefined)}
            >
              {t("settings.globalGeneral.platformProjectClear", "Clear")}
            </button>
          </>
        ) : (
          <span className="platform-project-row__current-empty" data-testid="platform-project-current">
            {t("settings.globalGeneral.platformProjectNone", "None configured — defects stay in the project that finds them")}
          </span>
        )}
      </div>
      {loadFailed ? (
        <div className="platform-project-row__error" role="alert" data-testid="platform-project-load-error">
          {t(
            "settings.globalGeneral.platformProjectLoadFailed",
            "Could not load the project list. The setting itself can still be cleared.",
          )}
        </div>
      ) : null}
      {projects && projects.length > 0 ? (
        <div className="platform-project-row__picker">
          <ProjectSelector
            projects={projects}
            currentProject={null}
            onSelect={(project) => onChange(project.id)}
            triggerLabel={t("settings.globalGeneral.platformProjectSelect", "Select platform project…")}
            allowSingleProject
          />
        </div>
      ) : null}
    </div>
  );
}

export default GlobalSettingsPlatformProject;