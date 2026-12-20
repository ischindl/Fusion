---
"@runfusion/fusion": patch
---

summary: Outside-workflow closures now require an operator note with a proven origin, recorded on the card and in the audit row.
category: security
dev: TaskComment gains a closed-enum `origin` written only by the writing surface; `resolveAuthorizationReference` accepts `operator-terminal`/`board-http` and refuses every other origin, including pre-existing rows with none. The CLI stamp fails closed: `operator-terminal` requires a positive interactive-terminal proof (TTY on both standard streams, no agent marker) and a shell that stripped the session-marker env vars without a terminal stamps `unknown`, so a stripped-marker agent shell can no longer mint an operator-class note; the `close-outside` transport refusal fails closed the same way. Closure records and `task:closed-outside-workflow*` rows gained `authorizationVia`/`authorizationOrigin`, and a refusal gained the `authorization-origin-unauthenticated` code. Cards whose authorization note predates this change need one fresh operator comment.
