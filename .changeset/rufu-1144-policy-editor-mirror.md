---
"@runfusion/fusion": patch
---

summary: Agent permission settings show the outside-workflow closure category again, with the correct preset badge.
category: fix
dev: RUFU-1144 added `outside_workflow_closure` to `AgentPermissionPolicyRules`, which made the dashboard's preset mirrors fail to typecheck on main. The editor now mirrors core's `withStrictClosureOverrides` (require-approval under the allow-seeded presets, block under locked-down) in `PRESET_RULES`, `buildAllowRules`, `getCategoryLabels`, and the per-agent customize seed.
