---
"@runfusion/fusion": patch
---

summary: Remove localization copy for workflow model lanes retired in an earlier release.
category: internal
dev: Removes `settings.movedStub.modelLanes`, `settings.projectModels.workflowLanesSubheading` and `settings.projectModels.theseProjectOverridesApplyToTheActiveDefault` from all seven locales, clearing the moved-settings guard. Live headings `Model Overrides` and `Project lanes` are unchanged.
