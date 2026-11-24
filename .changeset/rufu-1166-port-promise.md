---
"@runfusion/fusion": minor
---

summary: A port you name is now a promise — `--port 3000` binds exactly or stops, naming the process that holds it.
category: feature
dev: A busy explicit port (`--port`, `-p`, or `PORT=`) used to rebind to a random port via `server.listen(0)` and keep booting, which also started a second set of engine lanes against the same database. It now refuses before the store opens with `FUSION_NON_RETRYABLE_EXIT_CODE` (87) and names the OS holder (pid/command) when a socket tool can see it. Unnamed launches are unchanged: the default `4040` still rebinds when busy and `--port 0` still requests any free port. New opt-out `--allow-multiple-engines` / `FUSION_ALLOW_MULTIPLE_ENGINES=1` for the new single-engine-per-database claim. A requested `--inspect` port that does not bind is refused instead of silently ignored. New run-audit rows: `dashboard:explicit-port-refused`, `dashboard:inspector-port-refused`, `engine:database-claim-refused`, `engine:database-claim-waived`. The claim is a 90-second lease handed back first on a graceful stop, so `systemctl restart` is not refused by the lease its own predecessor held; `--no-engine` starts no lanes and claims nothing. `pnpm local --port N` keeps the same promise: bind exactly N or stop and name the holder, while the untyped default still walks up from 4050.
