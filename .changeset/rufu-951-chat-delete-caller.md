---
"@runfusion/fusion": patch
---

summary: Delete-caller attribution for chat tools comes from the session, never from the delete argument.
category: fix
dev: `createTaskDeleteTool` takes an optional `callerTaskId` that `chat.ts` fills only from the session's bound task, so the target id can never populate the caller slot and the store's self-delete guard is reachable from the chat lane instead of permanently satisfied by absence. No chat host binds a task id today, so unbound chat deletes persist `callerTaskId: null` exactly as before; the operator-visible restoration shipped under `.changeset/rufu-236-chat-delete-caller-attribution.md`.