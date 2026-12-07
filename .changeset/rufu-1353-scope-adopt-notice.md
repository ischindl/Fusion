---
"@runfusion/fusion": patch
---

summary: After "Find scope in Stash" fills the field, the line under it says Save is still owed instead of "already configured".
category: fix
dev: The adopted-scope notice compared the response with the `currentScope` prop, which the adoption itself rewrites — in the real Settings form the parent re-renders with the value the operator just adopted, so the click's own fill was re-described as a pre-existing configuration and the only sentence stating "Nothing is stored until you press Save" disappeared. The comparison now asks whether this click filled it (the bookkeeping the candidate-pick path already kept), and each new lookup resets it so a second click on an already-saved scope still answers "already configured".
