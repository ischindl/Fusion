#!/bin/sh
# FNXC:DockerStack 2026-12-07-16:10:
# Split-stack entrypoint: ONE container serving ONE engine (`fn serve`) and ONE dashboard
# (`fn dashboard --no-engine`) — the same topology the operator host runs as a systemd unit
# (engine on 4041, `Restart=always`) plus a supervised dashboard UI process (4040).
#
# WHY NOT THE STOCK ENTRYPOINT: it supervises exactly one `node bin.js <args>` child. On the host the
# board and the engine are deliberately separate processes (FNXC:EngineProcessSplit 2026-11-10-22:30:
# a multi-project board read starved the thread that also ran every engine lane). Baking that split
# into the image keeps a single `docker run` faithful to the host topology without a compose file.
#
# DATABASE: no external URL is baked or expected. With `DATABASE_URL` UNSET Fusion boots its embedded
# PostgreSQL cluster under /home/node/.fusion/embedded-postgres (the image pre-creates that path
# node-owned), so the stack is self-contained: internal DB, persisted on the /home/node volume.
# Passing DATABASE_URL still works — the wait-for-cluster step is then skipped and both processes
# attach to the external server like they do on the host.
#
# STARTUP ORDER MATTERS ON FIRST BOOT: the engine is launched FIRST and the entrypoint waits (bounded)
# for the embedded cluster's postmaster.pid before starting the dashboard. Both processes joining a
# data dir that has never been initialised is an initdb race the lifecycle guards only partially
# cover (embedded-lifecycle.ts guards initialise() behind a PG_VERSION check, but two simultaneous
# first boots still race on creating it). Staging removes the race; on later boots the wait is
# instant because postmaster.pid is already there.
#
# SUPERVISION mirrors the host: Restart=always semantics with a 10 s gap for both children, exit code
# 86 (a requested restart) relaunches immediately, signals are forwarded to both children, and the
# container ends with a real status instead of a papered-over restart loop.
#
# CLI ARGUMENTS are deliberately ignored here (the stock entrypoint's `<command>` contract does not
# exist in stack mode): the ports are environment knobs instead.
set -u

ENGINE_PORT="${FUSION_ENGINE_PORT:-4041}"
ENGINE_HOST="${FUSION_ENGINE_HOST:-0.0.0.0}"
DASHBOARD_PORT="${FUSION_DASHBOARD_PORT:-4040}"
DASHBOARD_HOST="${FUSION_DASHBOARD_HOST:-0.0.0.0}"

app_root="${FUSION_APP_ROOT:-/app}"
entry="$app_root/packages/cli/dist/bin.js"
if [ ! -f "$entry" ]; then
  echo "fusion-stack: no built CLI at $entry" >&2
  exit 1
fi

# A V8 ceiling below the container memory limit keeps an OOM kill from being the failure mode; the
# host runs 12 GiB per process, and V8 only grows to what the workload needs. An operator-supplied
# NODE_OPTIONS always wins.
if [ -z "${NODE_OPTIONS:-}" ]; then
  NODE_OPTIONS=--max-old-space-size=4096
  export NODE_OPTIONS
fi

engine_pid=""
dash_pid=""
shutting_down=0

forward_signal() {
  shutting_down=1
  [ -n "$engine_pid" ] && kill -TERM "$engine_pid" 2>/dev/null
  [ -n "$dash_pid" ] && kill -TERM "$dash_pid" 2>/dev/null
}

trap 'forward_signal' TERM
trap 'forward_signal' INT
trap 'forward_signal' HUP

launch_engine() {
  # shellcheck disable=SC2086
  node "$entry" serve --port "$ENGINE_PORT" --host "$ENGINE_HOST" &
  engine_pid=$!
  echo "fusion-stack: engine launched (pid $engine_pid, port $ENGINE_PORT)" >&2
}

launch_dashboard() {
  node "$entry" dashboard --no-engine --host "$DASHBOARD_HOST" --port "$DASHBOARD_PORT" &
  dash_pid=$!
  echo "fusion-stack: dashboard launched (pid $dash_pid, port $DASHBOARD_PORT)" >&2
}

# FNXC:DockerStack 2026-12-07-16:10: bounded wait for the embedded cluster's postmaster.pid.
# Skipped entirely with DATABASE_URL set (external server, nothing to initialise) and bounded at
# ~150 s: the dashboard's own boot joins a running cluster off postmaster.pid with backoff
# (startup-factory.ts), so even a timeout here must not deadlock the container — it proceeds and
# lets the dashboard's join logic do its job.
wait_for_embedded_cluster() {
  [ -n "${DATABASE_URL:-}" ] && return 0
  pg_dir="$HOME/.fusion/embedded-postgres"
  i=0
  while [ "$i" -lt 150 ]; do
    if [ -n "$(find "$pg_dir" -maxdepth 4 -name postmaster.pid 2>/dev/null | head -1)" ]; then
      echo "fusion-stack: embedded PostgreSQL cluster detected; starting dashboard" >&2
      return 0
    fi
    # The engine dying before the cluster exists is a real failure, not something to wait out.
    if [ -n "$engine_pid" ] && ! kill -0 "$engine_pid" 2>/dev/null; then
      echo "fusion-stack: engine exited before the embedded cluster appeared" >&2
      return 1
    fi
    sleep 1
    i=$((i + 1))
  done
  echo "fusion-stack: embedded cluster not observed within the wait window; proceeding anyway" >&2
  return 0
}

FUSION_RESTART_EXIT_CODE=86
RESTART_GAP_SEC=10

launch_engine
if ! wait_for_embedded_cluster; then
  wait "$engine_pid" 2>/dev/null || true
  exit 1
fi
launch_dashboard

exit_code=0
while [ "$shutting_down" = "0" ]; do
  sleep 5
  if [ -n "$engine_pid" ] && ! kill -0 "$engine_pid" 2>/dev/null; then
    exit_code=0
    wait "$engine_pid" 2>/dev/null || exit_code=$?
    engine_pid=""
    if [ "$shutting_down" = "1" ]; then break; fi
    if [ "$exit_code" = "$FUSION_RESTART_EXIT_CODE" ]; then
      echo "fusion-stack: engine requested a restart (exit $FUSION_RESTART_EXIT_CODE) — relaunching" >&2
      launch_engine
    else
      echo "fusion-stack: engine exited with $exit_code — relaunching in ${RESTART_GAP_SEC}s" >&2
      sleep "$RESTART_GAP_SEC"
      [ "$shutting_down" = "1" ] && break
      launch_engine
    fi
    exit_code=0
  fi
  if [ -n "$dash_pid" ] && ! kill -0 "$dash_pid" 2>/dev/null; then
    exit_code=0
    wait "$dash_pid" 2>/dev/null || exit_code=$?
    dash_pid=""
    if [ "$shutting_down" = "1" ]; then break; fi
    if [ "$exit_code" = "$FUSION_RESTART_EXIT_CODE" ]; then
      echo "fusion-stack: dashboard requested a restart (exit $FUSION_RESTART_EXIT_CODE) — relaunching" >&2
      launch_dashboard
    else
      echo "fusion-stack: dashboard exited with $exit_code — relaunching in ${RESTART_GAP_SEC}s" >&2
      sleep "$RESTART_GAP_SEC"
      [ "$shutting_down" = "1" ] && break
      launch_dashboard
    fi
    exit_code=0
  fi
done

# Graceful drain: forward TERM once more (children already signalled above), then wait for both.
[ -n "$engine_pid" ] && kill -TERM "$engine_pid" 2>/dev/null
[ -n "$dash_pid" ] && kill -TERM "$dash_pid" 2>/dev/null
[ -n "$engine_pid" ] && wait "$engine_pid" 2>/dev/null
[ -n "$dash_pid" ] && wait "$dash_pid" 2>/dev/null
exit 0
