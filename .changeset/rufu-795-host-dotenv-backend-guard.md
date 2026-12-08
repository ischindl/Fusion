---
"@runfusion/fusion": patch
---

summary: Fusion no longer adopts a host project's DATABASE_URL from a cwd .env; backend keys need explicit opt-in.
category: fix
dev: New env var FUSION_DOTENV_BACKEND=1 (shell/service environment only, never the .env itself) opts a cwd .env back into backend-selection keys DATABASE_URL / DATABASE_MIGRATION_URL; otherwise the CLI loader skips them with a value-free stderr notice. startup-factory boot failures now surface as a redacted, backend-labeled error with exit code 1 instead of a warn-only line, and fn task reconcile announces its project target and resolved backend on stderr before any store read, with both resolution causes named when context resolution fails. See docs/cli-reference.md and docs/multi-project.md.