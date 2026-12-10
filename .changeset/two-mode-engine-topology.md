---
"@runfusion/fusion": minor
---

summary: Two-mode engine topology: full (project-owner) vs slave (WIP helper) node roles derived from project assignment.
category: feature
dev: Ownership is the single-valued central.projects.node_id assignment. A remote node with >=1 assigned project is FULL and boots only its assigned projects; zero assignments stays SLAVE with the existing mapped-projects WIP scope and routed-only task scope. The central/master now skips projects assigned to another registered node (no double ownership); orphan assignments and broken reads fail safe. New pure seam resolveNodeRunMode in @fusion/core.
