#!/usr/bin/env bash
#
# lan-backup.sh — push this checkout to the LAN OneDev mirror, safely and idempotently.
#
# Usage: scripts/lan-backup.sh [--always] [--only-main] [--detach]
#                              [--lock-wait SECONDS] [--install-hooks]
#
# Environment: LAN_BACKUP_REPO, LAN_BACKUP_REMOTE, LAN_BACKUP_URL,
#              LAN_BACKUP_LOG, LAN_BACKUP_LOCK,
#              LAN_BACKUP_REWRITE_ALLOW (comma-separated globs of NON-main branch
#              names this checkout may overwrite on the backup target; empty by
#              default, and it can never disable the forced delivery of `main`).
#
# FNXC:Backup 2026-09-05-11:20: LAN backup of the Fusion checkout to OneDev
# (http://192.168.12.60:6610/fusion.git, remote `lan`). Operator decision: the
# local `main` existed only on this box while `fork/main` was stale since
# 2026-07-18, so the operator asked for an off-box copy that can be pushed at
# any time and must be refreshed whenever `main` moves. Every local branch and
# tag is backed up (`git push --all` + `--tags`); stashes are not refs and are
# deliberately out of scope.
#
# FNXC:Backup 2026-09-05-11:20: The checkout was a shallow clone
# (.git/shallow, one graft at 2026-07-30) and OneDev's receive-pack refuses
# shallow updates, so 42 of 43 branches — `main` included — were unpushable.
# That is why the repo was unshallowed from origin first: never assume a
# shallow clone can be mirrored anywhere.
#
# FNXC:Backup 2026-09-05-11:20: Non-interactive by construction. Credentials come
# from git's own credential helper (`credential.helper=store`), and
# GIT_TERMINAL_PROMPT=0 guarantees a missing credential fails fast instead of
# parking a detached process forever on a stdin prompt nobody can answer.
#
# FNXC:Backup 2026-09-05-11:20: Serialized under one lock file. Engine auto-merge,
# task worktrees and heartbeat wakes can all move refs concurrently, and two
# simultaneous `git push --all` runs on one repo race on the same refs.
# --lock-wait bounds how long a caller queues instead of wedging a git hook;
# the detached heartbeat path uses a generous wait.
#
# FNXC:Backup 2026-09-05-11:20: Plain push, never --atomic: one protected or
# refused ref must not block the other 202 refs. Never --prune: a backup lane
# must not propagate local ref deletions, so a destroyed branch stays
# recoverable on the server.
#
# FNXC:Backup 2026-09-05-11:20: Default mode is drift-driven, so an unchanged
# checkout costs one network round trip (ls-remote) and zero pack bytes. The
# remote refs are the source of truth — no local state file to drift from a
# reset or a worktree rewrite.
#
# FNXC:Backup 2026-09-05-14:07: This copy is TRACKED (under scripts/) at the
# operator's explicit request, because the tool previously lived only in
# gitignored `.fusion/` and `.git/hooks` — i.e. the backup did not contain its
# own tooling, so a disk loss would have cost the operator the very thing that
# prevented a disk loss. Tracked-local precedent in this repo:
# `scripts/deploy-rufu-*.mjs`. Operator-local by design and NOT an upstream PR
# candidate: it hardcodes a LAN address and an operator path.
#
# FNXC:Backup 2026-09-05-14:07: `--install-hooks` exists so the hook half of the
# mechanism is recoverable from the tracked copy alone (git hooks are not
# objects; a clone or a restored disk never receives them). It refuses to
# overwrite any hook it did not write rather than silently replacing a
# third-party hook (this checkout already carries worktrunk's
# `pre-commit`/`commit-msg`/`prepare-commit-msg`, which must survive).
#
# FNXC:Backup 2026-09-05-14:07: Hooks are a FAST PATH, never the guarantee. The
# engine merger advances `main` by plumbing (`update-ref`/commit in a throwaway
# worktree), which fires no hook at all, and other agent sessions commit without
# this process knowing. The durable guarantee is the caller that runs this script
# on a schedule/wake; a hook only narrows the window.
#
# FNXC:Backup 2026-11-17-20:42: The guarantee is `main`, and a plain push cannot
# hold it. OneDev rejects a non-fast-forward ref, so once `main` is REWRITTEN on
# this box (a squash/fixup merge into main, an amend, a rebase) the backup of the
# most important ref stops with `main -> main (non-fast-forward)` and keeps
# failing on every later run — forever, even after the cause is gone. Measured
# before this change: 292 consecutive `RESULT=partial` runs since 2026-09-09,
# `lan/main` 11 commits behind and diverged by 1, while a healthy run had logged
# `RESULT=ok drifted_branches=0` for three months. A backup that fails silently
# for months is worse than no backup, because it is trusted.
#
# FNXC:Backup 2026-11-17-20:42: Fix shape, in this exact order. Pass 1 stays the
# plain non-atomic bulk push (`--all`, `--tags`) — one refused ref must never
# block the other 300 refs. Pass 2 then walks the refs pass 1 could not deliver
# and updates each one ALONE with `--force-with-lease=refs/heads/<name>:<tip>`,
# where <tip> is the value THIS run measured with its own `ls-remote`. That lease
# form implies the force, so there is no bare `--force` here at all (ratcheted by
# scripts/__tests__/lan-backup.test.mjs): a bare force is clobbering, this is an
# optimistic-concurrency check. The lease is bound in the same run because the
# snapshot used to be `rm -f`'d before the push loop — the shape that left a
# forced push with nothing to check against.
#
# FNXC:Backup 2026-11-17-20:42: Destructive-action policy, and it is a policy,
# not an implementation detail. `main` is ALWAYS delivered: this checkout's main
# is the copy that must exist off-box, and it is force-updated even when the
# remote tip's object is not visible locally (then the discarded count reads
# `unknown` rather than a guessed 0). A rewritten NON-main branch is left
# untouched by default, because another lane (a worktree branch, a PR branch,
# another clone) may have rewritten it on the server and overwriting that is
# destroying someone's work to tidy our log. The operator opts such refs in by
# name with LAN_BACKUP_REWRITE_ALLOW, and every forced ref logs old tip, new tip
# and the discarded commit count so the overwrite is auditable after the fact.
#
# FNXC:Backup 2026-11-17-20:42: The lease is a TRANSPORT guard only and never a
# merge policy: it answers "did the tip I measured move while I was computing",
# and it is not an assertion that this repo is the sole writer of a ref (see
# FN-1046 — OneDev lane refs carry other writers' commits). A lease the server
# refuses is logged with a fixed reason (stale-lease or refused) and skipped;
# nothing is ever deleted, and `--prune`/`--delete` stay forbidden here.
#
# FNXC:Backup 2026-11-17-20:42: Why a second pass instead of one forced bulk
# push: git cannot carry a per-ref lease expectation through `--all`, and
# `--force-with-lease` combined with `--atomic` turns one protected ref into a
# whole-run refusal — which would break the non-atomic rule above. So the bulk
# push keeps its shape, and the lease pass runs one ref per invocation. The bulk
# line therefore keeps reporting FAILED for refs this run deliberately skipped:
# do not weaken it into lying. The binding assertion is the main-specific one.
#
# FNXC:Backup 2026-11-17-20:42: Every post-push line is a measurable alarm:
#   RESULT=ok|partial|absent|in-sync  mode=auto|main|always  main_ok=1|0|absent
#   main_lag=<n>|unknown  drifted_branches=<n>  skipped_rewrite=<n>  forced=<n>
#   forced_failed=<n>
# `main_ok` is derived by reading `refs/heads/main` BACK FROM THE REMOTE after the
# pushes, never from a push exit code. `main_lag` is the commit count between a remote
# main tip and local main, and it is carried TWICE on purpose: on the `check` line
# measured BEFORE any push (so a run that fails to deliver still states how far behind
# it left the copy) and again on the RESULT line recomputed from the read-back tip (so
# the number describes the server, not this run's intention). Exit code:
# 0 when main was delivered (any skipped-rewrite refs included, they are not a
# failure), 1 when it was not. The four benign early exits (lock timeout,
# remote-add failure, remote unreachable, ls-remote failure) stay exit 0 BY
# DESIGN and stay loud in the log — a hook must never fail a commit, and the
# detached runs a hook spawns cannot propagate an exit code anyway, which makes
# this log line the only observable alarm on the hook path.
#
# FNXC:Backup 2026-11-21-01:07: That detached alarm line is written by THIS file, resolved to an
# absolute path before the tool changes directory into LAN_BACKUP_REPO. The child used to be
# spawned as `bash "$0"`, so a relative invocation (`scripts/lan-backup.sh --only-main --detach`)
# re-executed whatever sat at that path inside the repo: measured on this box, a run started from a
# worktree wrote the PRIMARY checkout's older revision's RESULT line, i.e. an obsolete alarm
# contract produced by a newer tool that looked healthy. The managed hooks resolve an absolute path
# and were never affected.
#
# FNXC:Backup 2026-11-19-20:15: Who can act on that exit code, said plainly so nobody
# over-claims the alarm: NO AUTOMATED CALLER READS IT TODAY. The only callers that exist are the
# three managed hooks, which detach and discard the status on purpose, and a human running this
# file in a terminal. Nothing wires this script into a scheduler or a cron entry on this box, so a
# stalled backup escalates only when someone reads the log or runs the tool. A caller that wants
# the alarm runs the foreground mode and treats exit 1 as "`main` is not off-box"; this tool must
# never become the reason a scheduled job fails a developer's commit.
#
# FNXC:Backup 2026-11-20-17:03: Every RESULT line names the MODE that produced it, because the
# three modes can now legitimately disagree: `RESULT=in-sync mode=only-main drifted_branches=43`
# is a truthful line (main is off-box, the other 43 refs are ones this run deliberately does not
# touch), and without the mode key an operator grepping the log reads it as a contradiction. The
# trigger is per mode — `always` pushes unconditionally, `only-main` pushes unless its snapshot
# already shows main delivered, `auto` pushes on any drift — while drifted_branches keeps the one
# whole-board meaning in all three.
#
# FNXC:Backup 2026-11-17-20:42: `drifted_branches` keeps its old meaning — local
# branches whose remote value differs, in EVERY mode including `--only-main`,
# which used to report 0/1 there while `main` itself lagged by 118. A key with
# two meanings is how the alarm was missed: `RESULT=ok drifted_branches=1` after
# a rewrite looked like a healthy run.
#
# FNXC:Backup 2026-11-19-20:15: The coverage for this file runs on the SCRIPT-TEST lane,
# `pnpm test:scripts` (or `test:full`) — NOT `pnpm test`, `pretest`, or `test:gate`, which
# never collect `scripts/__tests__/*.test.mjs`. A future editor who changes the push body,
# sees a green `pnpm test`, and believes the backup is covered would be wrong; the lane that
# holds cases A-M is the script-test command.
#
# FNXC:Backup 2026-11-17-20:48: Cost shape, measured on the real target. A fully
# in-sync checkout still costs the two `ls-remote` round trips it always did and
# zero pack bytes (the early exit runs before any push). A checkout holding
# skipped-rewrite refs never reads fully in-sync in `auto`/`--always`, so such a run
# pays one bulk push that negotiates the refused refs and sends nothing, plus one
# `ls-remote` per forced or refused ref: 43 skipped + 1 forced measured 1 s
# wall-clock on 553 remote refs. `--only-main` is the cheap path the hooks use: with
# main already delivered it stops after the two reads and runs no push at all, so a
# commit burst cannot pile bulk pushes onto the lock. Nothing here is on the hook's
# critical path anyway — hooks detach.
set -euo pipefail

MAIN_BRANCH="main"

# Operator opt-in for overwriting a rewritten copy of a NON-main branch on the
# backup target. Empty by default: only `main` is force-delivered (see the
# FNXC:Backup policy block in the header). Comma-separated globs on the short
# branch name, e.g. LAN_BACKUP_REWRITE_ALLOW="fusion/*,pr/*,prod-deploy".
REWRITE_ALLOW="${LAN_BACKUP_REWRITE_ALLOW:-}"

REPO="${LAN_BACKUP_REPO:-/home/schindler/git/Fusion}"
REMOTE="${LAN_BACKUP_REMOTE:-lan}"
URL="${LAN_BACKUP_URL:-http://192.168.12.60:6610/fusion.git}"
LOG="${LAN_BACKUP_LOG:-$REPO/.fusion/logs/lan-backup.log}"
LOCK="${LAN_BACKUP_LOCK:-${XDG_RUNTIME_DIR:-/tmp}/fusion-lan-backup.lock}"

# Written into every managed hook so re-runs recognize their own files and a
# foreign hook is never clobbered. Keep in sync with install_hooks below.
HOOK_MARKER="lan-backup:managed-hook"

usage() { awk 'NR>1 && /^#/ {sub(/^# ?/, ""); print; next} NR>1 {exit}' "$0"; }

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

# How far the remote copy trails the local tip, in commits. `unknown` when the
# remote ref is absent or its object is not in this repository — an unmeasurable
# lag is reported as unknown rather than guessed as 0, because a wrong 0 is the
# exact false-green this tool has already produced once.
tip_lag() {
  local remote_tip="$1" local_tip="$2"
  if [ -z "$local_tip" ]; then echo unknown; return; fi
  if [ "$remote_tip" = "$local_tip" ]; then echo 0; return; fi
  if [ -z "$remote_tip" ] || ! git cat-file -e "${remote_tip}^{commit}" 2>/dev/null; then
    echo unknown
    return
  fi
  git rev-list --count "${remote_tip}..${local_tip}" 2>/dev/null || echo unknown
}

# Commits the forced update discards: reachable from the remote tip, unreachable
# from the local tip. `unknown` when this repo cannot see the remote object.
tip_discarded() {
  local remote_tip="$1" local_tip="$2"
  git rev-list --count "${remote_tip}" "^${local_tip}" 2>/dev/null || echo unknown
}

# Rewrite policy, decided in the header block and never only here: a rewritten
# branch may be force-pushed only when it is `main` (this tool's whole purpose)
# or when its name matches LAN_BACKUP_REWRITE_ALLOW.
rewrite_allowed() {
  local name="$1" pattern
  # main is the guarantee; the allowlist can never turn it off, only widen it.
  [ "$name" = "$MAIN_BRANCH" ] && return 0
  [ -n "$REWRITE_ALLOW" ] || return 1
  while IFS= read -r pattern; do
    pattern="${pattern#"${pattern%%[![:space:]]*}"}" # ltrim
    pattern="${pattern%"${pattern##*[![:space:]]}"}" # rtrim
    [ -n "$pattern" ] || continue
    # A `case` pattern is a match expression, never a path, so `fusion/*` spans
    # the slash and no pathname expansion can rewrite the operator's glob.
    # shellcheck disable=SC2254
    case "$name" in $pattern) return 0 ;; esac
  done <<<"$(printf '%s' "$REWRITE_ALLOW" | tr ',' '\n')"
  return 1
}

MODE="auto"
LOCK_WAIT=5
DETACH=0
INSTALL_HOOKS=0
MODE_ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --detach) DETACH=1; LOCK_WAIT=120; shift ;;
    --always) MODE="always"; MODE_ARGS+=(--always); shift ;;
    --only-main) MODE="main"; MODE_ARGS+=(--only-main); shift ;;
    --install-hooks) INSTALL_HOOKS=1; shift ;;
    --lock-wait) LOCK_WAIT="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "lan-backup: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

# FNXC:Backup 2026-11-21-01:07: Resolve this file to an absolute path BEFORE `cd "$REPO"`.
# The body changes directory to LAN_BACKUP_REPO and the detached child is started as `bash "$0"`,
# so a RELATIVE invocation (`scripts/lan-backup.sh --only-main --detach`, which is how an operator
# and how a worktree copy call it) resolved $0 inside the REPO instead of next to the invoked file.
# Measured on the real box while verifying this task: a `--detach` run started from this card's
# worktree logged the RESULT line of the PRIMARY checkout's older revision - an obsolete alarm
# contract produced by a newer tool, and the hook-shaped run looked healthy. The managed hooks
# resolve an absolute path and were never affected; what is fixed here is that the child must run
# the bytes the caller actually invoked, because that child owns the only alarm a detached run has.
SELF="$0"
case "$0" in
  */*) if SELF_DIR="$(cd -- "$(dirname -- "$0")" 2>/dev/null && pwd)"; then SELF="$SELF_DIR/$(basename -- "$0")"; fi ;;
esac

mkdir -p "$(dirname "$LOG")"
cd "$REPO"
export GIT_TERMINAL_PROMPT=0

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >>"$LOG"; }

# Installs post-commit / post-merge / post-rewrite — the three events that fire
# when `main` gains commits, is merged into, or is rewritten (rebase/amend).
install_hooks() {
  local hooks_dir hook target wrote=0 refused=0
  # `--git-path hooks` is the only correct resolution: it honors core.hooksPath
  # and, from a linked worktree, resolves the SHARED hooks dir that every
  # worktree actually reads.
  hooks_dir="$(git rev-parse --git-path hooks)"
  mkdir -p "$hooks_dir"
  for hook in post-commit post-merge post-rewrite; do
    target="$hooks_dir/$hook"
    # An existing hook is only ours if it was written by this function. The
    # `lan-backup.sh` alternative matches hooks installed before the marker
    # existed, so re-running on this box updates them instead of refusing.
    # Anything else (worktrunk, husky, a hand-written hook) is left strictly alone.
    if [ -e "$target" ] && ! grep -Eq "$HOOK_MARKER|lan-backup\.sh" "$target" 2>/dev/null; then
      printf 'lan-backup: refusing to overwrite foreign hook %s\n' "$target" >&2
      refused=1
      continue
    fi
    cat >"$target" <<'HOOK'
#!/usr/bin/env bash
# lan-backup:managed-hook — written by scripts/lan-backup.sh --install-hooks.
#
# FNXC:Backup 2026-09-05-14:07: LAN backup fast path. Refresh the OneDev copy
# (`lan` -> http://192.168.12.60:6610/fusion.git) when `main` moves. This hook
# only pays for itself when the current branch IS main: task-worktree commits
# move fusion/<task> refs and must not reach the network. The work is handed to
# the detached script, which owns locking, drift detection and logging, so a
# commit never waits on a LAN transfer. Always exits 0 — a backup must never be
# able to fail a commit.
#
# FNXC:Backup 2026-11-17-20:42: The script's own exit code became meaningful (1 = `main` was
# not delivered) and this hook must still swallow it: a backup is advisory, so failing a
# developer's commit for an unreachable LAN would be a worse product. The hook path is also
# detached, which cannot propagate an exit code at all — the log line is its only alarm.
[ "$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" = "main" ] || exit 0
ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0
SCRIPT="$ROOT/scripts/lan-backup.sh"
# A linked worktree on an older branch predates this tracked file; fall back to
# the canonical checkout rather than silently skipping the push.
[ -x "$SCRIPT" ] || SCRIPT="/home/schindler/git/Fusion/scripts/lan-backup.sh"
[ -x "$SCRIPT" ] || exit 0
"$SCRIPT" --only-main --detach >/dev/null 2>&1
exit 0
HOOK
    chmod +x "$target"
    wrote=$((wrote + 1))
  done
  printf 'lan-backup: managed hooks installed=%d refused=%d dir=%s\n' "$wrote" "$refused" "$hooks_dir"
  exit "$refused"
}

if [ "$INSTALL_HOOKS" = 1 ]; then
  install_hooks
fi

# Fresh read of one full ref from the remote; empty when the ref is absent.
# Used for the post-push main-ok derivation and for naming a refusal cause —
# never for a push decision, which is always planned from this run's snapshot.
remote_ref_tip() {
  # `</dev/null` is DEFENSIVE, not a fix for a live defect, and the distinction is measured:
  # removing it leaves case K green on git 2.56, so this `git ls-remote` does NOT consume the
  # stdin of the `while read … <"$plan"` loop it runs inside. It stays because this call sits
  # next to the refusal arm of pass 2, where a swallowed plan line would silently drop every
  # ref queued behind a protected branch, and that failure mode costs one redirect to foreclose.
  git ls-remote "$REMOTE" "$1" </dev/null 2>&3 | awk -v r="$1" '$2==r{print $1; exit}'
}

# The main-ok flag is three-valued and never derived from a push exit code:
#   1      — local main equals the remote main tip (read back FROM the remote)
#   absent — neither side has a main ref, so there was nothing to deliver; loud
#            in the log but not an alarm (a checkout without main is not a
#            backup defect, and claiming 1 over two empties is a false green)
#   0      — anything else, including a remote main this run could not deliver
main_flag() {
  local local_tip="$1" remote_tip="$2"
  if [ -z "$local_tip" ] && [ -z "$remote_tip" ]; then
    echo absent
  elif [ -n "$local_tip" ] && [ "$local_tip" = "$remote_tip" ]; then
    echo 1
  else
    echo 0
  fi
}

# RESULT and the exit code are one mapping over that flag, so "nothing needed
# backing up" (in-sync/absent, exit 0) can never be confused with "the most
# important branch was NOT backed up" (partial, exit 1).
main_result() {
  case "$1" in
  1) echo ok ;;
  absent) echo absent ;;
  *) echo partial ;;
  esac
}

main_rc() {
  case "$1" in
  0) echo 1 ;;
  *) echo 0 ;;
  esac
}

# The push body runs with stdout/stderr appended to the log file, never to a
# terminal: a detached caller has no tty to read and a hook must not hold a
# session open.
do_push() {
  exec 3>>"$LOG"
  if ! flock -w "$LOCK_WAIT" 3; then
    log "RESULT=lock-timeout lock=$LOCK wait=${LOCK_WAIT}s"
    exit 0
  fi

  if ! git remote get-url "$REMOTE" >/dev/null 2>&1; then
    git remote add "$REMOTE" "$URL" >>"$LOG" 2>&1 \
      || { log "RESULT=remote-add-failed remote=$REMOTE"; exit 0; }
  fi

  # `2>&3`, never `2>>3`: the latter is a shell redirect to a FILE literally named
  # "3", which dropped an untracked empty `3` into the primary checkout and lost
  # the diagnostic (measured 2026-09-05, caught via `git status --porcelain`).
  # A 404 here reads as "Project not found or inaccessible" — that is what a
  # server-side project deletion looks like, so it must reach the log.
  if ! git ls-remote "$REMOTE" >/dev/null 2>&3; then
    log "RESULT=remote-unreachable remote=$REMOTE url=$URL"
    exit 0
  fi

  local snapshot cands plan
  snapshot="$(mktemp)"
  cands="$(mktemp)"
  plan="$(mktemp)"
  trap "rm -f '$snapshot' '$cands' '$plan'" EXIT INT TERM

  git ls-remote "$REMOTE" 2>&3 | awk '{print $2 " " $1}' | sort >"$snapshot" || {
    log "RESULT=ls-remote-failed remote=$REMOTE"; exit 0; }

  # --- classification from this run's own snapshot (no extra round trip) --------
  #
  # FNXC:Backup 2026-11-17-20:42:
  # The four classes are the vocabulary the rest of the file reasons in: in-sync (already
  # delivered), new-ref (absent on the remote), fast-forward (remote tip is an ancestor),
  # rewrite (anything else). A rewrite INCLUDES a remote tip whose object this repository does
  # not have: `merge-base --is-ancestor` exits non-zero for both "not an ancestor" and "cannot
  # resolve", and treating that second case as a pass is what let an unseen server-side rewrite
  # look healthy. The ancestor and count probes read the local object graph, so classification
  # costs no extra network round trip — the header's one-round-trip cost claim still holds.
  local class ref name local_sha remote_sha flag
  local drift=0 skipped=0 forced=0 forced_failed=0
  git for-each-ref --format='%(refname) %(objectname)' refs/heads |
    awk -v OFS='\t' -v snap="$snapshot" '
      # FNXC:Backup 2026-11-17-21:03: `NR == FNR` would be the usual two-file join idiom and it
      # is WRONG here, and the empty-remote test case is what proved it. On an empty snapshot - a
      # fresh backup target, the normal state of a first run - awk reads no record from file 1, so
      # NR and FNR stay equal for every local line and the local refs are filed as the REMOTE
      # side. Every branch then reads `insync`, `drifted_branches=0`, and the run exits in-sync
      # having delivered nothing at all: a backup that silently never starts. FILENAME names the
      # input unambiguously and survives an empty file (stdin is always "-").
      FILENAME == snap { remote[$1] = $2; seen[$1] = 1; next }
      { r = ($1 in seen) ? remote[$1] : ""
        if (r == "") print "newref", $1, $2, ""
        else if (r == $2) print "insync", $1, $2, r
        else print "differs", $1, $2, r }
    ' "$snapshot" - >"$cands"
  while IFS=$'\t' read -r class ref local_sha remote_sha; do
    case "$class" in
    insync) continue ;;
    newref)
      drift=$((drift + 1))
      continue
      ;;
    esac
    drift=$((drift + 1))
    if ! git merge-base --is-ancestor "$remote_sha" "$local_sha" 2>/dev/null; then
      printf '%s\t%s\t%s\n' "${ref#refs/heads/}" "$local_sha" "$remote_sha" >>"$plan"
    fi
  done <"$cands"

  # The lag is measured BEFORE pushing, because a run that cannot deliver main
  # must still report how far behind it left the copy.
  local main_local main_remote main_lag main_tip main_ok
  main_local="$(git rev-parse --verify -q "$MAIN_BRANCH" 2>/dev/null || true)"
  main_remote="$(awk -v r="refs/heads/$MAIN_BRANCH" '$1==r{print $2}' "$snapshot")"
  main_lag="$(tip_lag "$main_remote" "$main_local")"
  main_ok="$(main_flag "$main_local" "$main_remote")"
  if [ "$MODE" = "main" ]; then
    log "check mode=only-main local=${main_local:0:10} remote=${main_remote:0:10} drift=$drift main_lag=$main_lag"
  else
    log "check mode=$MODE drifted_branches=$drift main_lag=$main_lag"
  fi
  # The plan above already carries the lease expectations read from the snapshot,
  # so the snapshot may go now — but not earlier, which is exactly how the old
  # body lost the information a forced push needs.
  rm -f "$snapshot" "$cands"

  # FNXC:Backup 2026-11-20-17:03: `--always` forces the PUSH, not the counter, and
  # `--only-main` asks about MAIN, not about the whole board. drift is measured over every
  # ref in every mode so `drifted_branches=` keeps one honest meaning (a key with two
  # meanings is how the 118-commit main lag was read as ordinary drift), but it must not
  # become the TRIGGER in main mode: a box holding 43 permanently-skipped rewrites has a
  # permanently non-zero drift, so keying the trigger off it would make every
  # hook-spawned run enter the bulk push and, under a commit burst, spend its life on
  # `RESULT=lock-timeout`. The push decision is therefore per mode: `always` pushes
  # unconditionally, `main` pushes unless this run's snapshot already shows main
  # delivered, `auto` pushes on any drift. What each mode then PUSHES is unchanged:
  # `--only-main` has always pushed every ref once it decides to push (pass 1 is `--all`).
  # See scripts/__tests__/lan-backup.test.mjs case L for the behavior this separates.
  local should_push=0
  if [ "$MODE" = "always" ]; then
    should_push=1
  elif [ "$MODE" = "main" ]; then
    # `absent` (neither side has main) also pushes: the pre-fix body counted that as
    # drift, and treating "no main anywhere" as "nothing to do" would skip every other
    # ref this mode is still responsible for delivering.
    [ "$main_ok" != "1" ] && should_push=1
  elif [ "$drift" -gt 0 ]; then
    should_push=1
  fi

  if [ "$should_push" = 0 ]; then
    log "RESULT=in-sync mode=$MODE main_ok=$main_ok main_lag=$main_lag drifted_branches=$drift skipped_rewrite=$skipped forced=$forced forced_failed=$forced_failed"
    if [ "$main_ok" = 0 ]; then
      exit 1
    fi
    exit 0
  fi

  # Pass 1 — unchanged plain push: non-forced, non-atomic, so one refused ref never
  # blocks the other ~300. It stays reported as FAILED even when pass 2 heals the ref,
  # because weakening the bulk line would launder a real refusal into a green log.
  for flag in --all --tags; do
    if git push "$REMOTE" "$flag" >>"$LOG" 2>&1; then
      log "push $flag ok"
    else
      log "push $flag FAILED"
    fi
  done

  # FNXC:Backup 2026-11-17-20:42:
  # Pass 2 — one lease-bound update per rewritten ref, never a bulk force. The lease value is
  # the tip this same run measured, which is why the plan is built while the snapshot is still
  # alive; `--force-with-lease=<ref>:<expect>` implies the force, so no bare `--force` exists in
  # this file, and combining it with `--atomic` would turn one protected ref into a whole-run
  # refusal. A refusal is logged with a fixed reason and skipped: the lease is a transport guard
  # against a tip that moved mid-run, not a claim that this checkout owns the ref (FN-1046).
  local now_tip reason
  while IFS=$'\t' read -r name local_sha remote_sha; do
    if ! rewrite_allowed "$name"; then
      skipped=$((skipped + 1))
      log "skip rewrite $name remote_tip=$remote_sha local_tip=$local_sha reason=not-allowlisted"
      continue
    fi
    if git push "$REMOTE" --force-with-lease="refs/heads/$name:$remote_sha" \
      "refs/heads/$name:refs/heads/$name" >>"$LOG" 2>&1 </dev/null; then
      forced=$((forced + 1))
      # A destructive act is only auditable if it names what it destroyed.
      log "push forced $name old_tip=$remote_sha new_tip=$local_sha discarded=$(tip_discarded "$remote_sha" "$local_sha")"
    else
      forced_failed=$((forced_failed + 1))
      now_tip="$(remote_ref_tip "refs/heads/$name" || true)"
      if [ -n "$now_tip" ] && [ "$now_tip" != "$remote_sha" ]; then
        reason=stale-lease
      else
        reason=refused
      fi
      log "push forced $name FAILED reason=$reason lease_tip=$remote_sha remote_tip=${now_tip:-absent}"
    fi
  done <"$plan"

  # FNXC:Backup 2026-11-17-20:42: main_ok is read BACK FROM THE REMOTE, never from
  # a push exit code. Pass 1 reports FAILED whenever ANY ref is refused — including
  # the refs this run deliberately skipped — so an aggregate exit code cannot answer
  # the one question the alarm exists for: is this checkout's `main` off-box now?
  main_tip="$(remote_ref_tip "refs/heads/$MAIN_BRANCH" || true)"
  main_lag="$(tip_lag "$main_tip" "$main_local")"
  main_ok="$(main_flag "$main_local" "$main_tip")"
  log "RESULT=$(main_result "$main_ok") mode=$MODE main_ok=$main_ok main_lag=$main_lag drifted_branches=$drift skipped_rewrite=$skipped forced=$forced forced_failed=$forced_failed"
  exit "$(main_rc "$main_ok")"
}

if [ "$DETACH" = 1 ]; then
  # Detached so a git hook or heartbeat never blocks on a LAN transfer. setsid
  # breaks the caller's process group so the hook exits immediately; hang-up
  # immunity plus closed stdin (process-supervisor-allowlist) keeps the run from
  # surviving on a pipe or blocking on a prompt.
  # process-supervisor-allowlist: operator-invoked LAN backup self-detach, not a Fusion-managed
  # child process; superviseSpawn is for engine-tracked subprocesses and cannot apply in a shell script.
  setsid nohup bash "$SELF" ${MODE_ARGS[@]+"${MODE_ARGS[@]}"} </dev/null >/dev/null 2>&1 & # process-supervisor-allowlist
  log "spawned detached run pid=$! mode=${MODE_ARGS[*]:-auto}"
  exit 0
fi

do_push
