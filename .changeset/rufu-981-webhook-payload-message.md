---
"@runfusion/fusion": minor
---

summary: Generic webhook notifications now name the project and carry the human sentence of each event.
category: feature
dev: The generic body gains `message` and always carries `project: { id }` (`null` when no project is bound, where it used to be an absent key), so a receiver can route by project without parsing `clickUrl` and can print the sentence the provider itself wrote. `slack` (`{ text }`) and `discord` (`{ content }`) bodies are unchanged. The bundled Telegram plugin that consumes this payload ships from its own changeset.
