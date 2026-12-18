---
"@runfusion/fusion": patch
---

summary: Legacy SQLite migration no longer silently truncates text containing NUL bytes on Node v22.x runtimes.
category: fix
dev: node:sqlite converts bound TEXT through NUL-terminated C strings, truncating values at U+0000 on write and on read. Every sqlite-migrator source read now casts TEXT-affinity columns to BLOB and decodes them in JS, so stripNulChars sees real content and the verified checksum covers untruncated data. A round-trip test pins the behavior.