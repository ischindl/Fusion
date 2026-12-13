---
"@runfusion/fusion": patch
---

summary: Node cards and the node detail modal now count OWNED projects, so a shared-DB mirror node no longer reports the whole registry as its own.
category: fix
dev: The card metric and the modal Projects section switched from folded availability (getProjectCountForNode) to the ownership projection (getOwnedProjectCountForNode / getOwnedProjectsForNode over projects.node_id). A mirror node re-reports every registry project and the master stamps each report with the reporting node id, so availability counted all of them (measured: local-2 card showed 26 while owning exactly 1). Folded availability still feeds the node chips and the All-Nodes filter (RUFU-1429), and the Node Work view still shows owned plus mapped.