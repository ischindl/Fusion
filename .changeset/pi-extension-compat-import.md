---
"@runfusion/fusion": patch
---

summary: Fix pi-claude-cli and droid-cli extensions failing to load under the Pi 1.1.0 extension loader.
category: fix
dev: The pi-coding-agent extension loader aliases only exact pi-ai specifiers; the `@earendil-works/pi-ai/utils/transcript` subpath prefix-joined onto `dist/compat.js` and the extension never loaded (~1.2-2k engine log lines/day). Both entry points now import `getCurrentSystemPrompt`/`getCurrentTools` from the aliased `@earendil-works/pi-ai/compat` entry, which re-exports the same symbols.
