---
"@runfusion/fusion": patch
---

summary: Fix spec false-positive park: the checker now accepts qualified or template new-artifact markers like (new | modified).
category: fix
dev: One shared marker grammar (packages/core/src/planner/artifact-marker-grammar.ts) now backs the dangling-reference checker, the plan-premise self-consuming gate, the planner/fast-triage/Plan-Review prompt renderings, and the diagnostic hint. The checker's exemption is anchored to the path token it declares instead of a whole-line (new) substring test, which also stops one marker from silently exempting other task-document paths on the same line.
