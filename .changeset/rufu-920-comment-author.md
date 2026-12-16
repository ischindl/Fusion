---
"@runfusion/fusion": minor
---

summary: Agent-written task comments and steering notes can no longer be stored under the operator's identity.
category: security
dev: New `COMMENT_AUTHOR_UNPROVEN` refusal in `fn task comment` / `fn task steer` when an agent-class shell (PI_SESSION_ID / PI_SESSION_FILE / FUSION_AGENT_SESSION markers) does not name an agent author via `--author`; the engine now stamps FUSION_AGENT_SESSION on agent-injected runtimes. Operator-terminal behavior is unchanged ($USER for comments, "user" for steering).