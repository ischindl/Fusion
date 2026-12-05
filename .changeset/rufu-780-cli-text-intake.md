---
"@runfusion/fusion": minor
---

summary: Text card commands refuse unknown flags and accept `--body-file` / `--body-stdin`.
category: feature
dev: `fn task comment`, `steer`, `log`, `rename`, `create`, `plan` and `refine` validate argv against one shared flag table before any store write, so an unknown or misplaced `--flag` exits non-zero naming the flag, the flags that command accepts, and a sibling command that accepts it, ending with `Nothing was written.`. Multi-line bodies arrive via `--body-file <path>` or `--body-stdin` byte-for-byte (`--body-file -` is refused and names `--body-stdin`); length refusals gain a `(source: ...)` suffix while their existing sentence prefix stays byte-identical. `fn task rename` is guarded for flags only: a title is one line by contract, so it offers no body source.
