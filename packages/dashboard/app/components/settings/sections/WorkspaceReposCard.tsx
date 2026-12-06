import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { addWorkspaceRepo, fetchWorkspaceRepos } from "../../../api/agents/agents";
import "./WorkspaceReposCard.css";

/*
FNXC:Workspace 2026-08-20-02:03:
Workspace membership is editable after registration; the workspace mode toggle enables the mode but
never adds members. This single module-scope card avoids remounting the free-text input during refresh.
*/
export function WorkspaceReposCard({ projectId }: { projectId?: string }) {
  const { t } = useTranslation("app");
  const [repos, setRepos] = useState<string[] | null>(null);
  const [available, setAvailable] = useState<string[]>([]);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [rootWarning, setRootWarning] = useState<string | null>(null);
  const load = async () => {
    try {
      const result = await fetchWorkspaceRepos(projectId, { includeAvailable: true });
      setRepos(result.repos);
      setAvailable(result.available ?? []);
      /*
      FNXC:Workspace 2026-12-05-13:40 (RUFU-528):
      A workspace saved on a root that is itself a Git repository keeps failing per-member
      acquisition and root refresh with a root-level git error, and a refusal only reaches writers,
      so this read is the only place the operator can learn the shape. The server sentence is
      quoted verbatim (it is the one core-owned string naming the supported shape and the remedy);
      the translated fallback exists only for a server that reports the flag without the sentence.
      */
      setRootWarning(result.rootRepository ? (result.rootRepositoryReason ?? t("settings.general.workspaceRootRepositoryWarning", "This project root is itself a Git repository, which is not a supported workspace shape. A workspace is a plain parent directory whose children are separate Git repositories. Move the project root up to that parent directory, then add the members again.")) : null);
    } catch { setRepos(null); }
  };
  useEffect(() => { void load(); }, [projectId]);
  if (repos === null) return null;
  const add = async () => {
    if (!value.trim()) return;
    setError(null);
    try {
      const result = await addWorkspaceRepo(value.trim(), projectId);
      setRepos(result.repos);
      setAvailable((items) => items.filter((item) => item !== value.trim()));
      setValue("");
    } catch (caught) { setError(caught instanceof Error ? caught.message : t("settings.general.workspaceReposError", "Could not add repository.")); }
  };
  return <section className="workspace-repos-card card" data-testid="workspace-repos-card">
    <h3>{t("settings.general.workspaceRepos", "Workspace repositories")}</h3>
    {rootWarning && <p className="workspace-repos-card__warning" role="status" data-testid="workspace-root-repository-warning">{rootWarning}</p>}
    <ul>{repos.map((repo) => <li key={repo}>{repo}</li>)}</ul>
    <div className="workspace-repos-card__controls">
      <input className="input" list="workspace-repo-candidates" value={value} onChange={(event) => setValue(event.target.value)} placeholder={t("settings.general.workspaceReposPlaceholder", "Repository directory")} />
      <datalist id="workspace-repo-candidates">{available.map((repo) => <option key={repo} value={repo} />)}</datalist>
      <button type="button" className="btn" data-testid="workspace-repo-add-button" onClick={() => void add()}>{t("settings.general.workspaceReposAdd", "Add")}</button>
    </div>
    {error && <p className="workspace-repos-card__error" role="alert">{error}</p>}
  </section>;
}
