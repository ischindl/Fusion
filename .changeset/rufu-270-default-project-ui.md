---
"@runfusion/fusion": minor
---

summary: Set or clear the default project from the dashboard on desktop and mobile.
category: feature
dev: New PUT and DELETE /projects/default routes (global settings defaultProjectId is the authority; central_settings.default_project_id is a best-effort mirror reported via mirrorSynced, never a 500), isDefault projection on GET /projects and GET /projects/across-nodes, Default badge plus Set-as-default / Clear-default actions in ProjectSelector (all row paths), the compact mobile project switcher, and the project card grid. Default project is read-only presentation in the selector rows it already was for boot routing; no new routing tier was added. projectDefault i18n keys added to all seven existing locale catalogs.