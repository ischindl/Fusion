---
"@runfusion/fusion": minor
---

summary: fn task delete --force now clears lineage/dependency references, with two new per-class flags.
category: fix
dev: runTaskDelete forwards removeLineageReferences/removeDependencyReferences via a bounded refusal ladder (classification by err.name only, options cumulative across attempts, capped at three deleteTask calls). New CLI flags --clear-lineage-references and --clear-dependency-references authorize exactly one class each; --force authorizes both but clears only the class the store refused. Success output names the unlinked cards and their consequences. TaskHasLineageChildrenError and TaskHasDependentsError now name a reachable CLI remedy in their second sentence.