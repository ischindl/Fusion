#!/bin/sh
# Fusion deploy-handoff delivery predicate (RUFU-1306).
#
# FNXC:DeployPredicate 2026-12-20-13:02:
# The D-0114 chain measured two defects in one record shape. D-0114M recorded a FABRICATED target:
# somebody on the CEO side padded a 10-character display SHA (6dc5b66372) into a 12-character
# fiction (6dc5b6637287) that names no git object. D-0114L recorded the LOOP that defect fed: the
# final recheck compared `prod HEAD == target` by string equality, which a trunk that moves between
# request and deploy almost always answers NE, so one request produced 19 ledger records and ended
# NEEDS-OPERATOR while its content was deployed from the second attempt onward.
# This leaf is the single source of the two predicates the channel needs, sourced by every writer
# and checker instead of re-implemented:
#   1. a target is exactly 40 lowercase hex copied from `git rev-parse HEAD` — never padded from a
#      display abbreviation, never upper-case, never inferred from a shared prefix;
#   2. delivery is ancestry (`git merge-base --is-ancestor <target> HEAD`), never tip equality.
# Three POSIX-sh functions, no dependencies beyond git and POSIX tools. Source this file; do not
# copy its bodies into a writer — a second copy is how D-0114 happened.

# fdp_target_sha <raw-target-value>
# Extracts the first SHA candidate from a `target:` value in any of the spellings the live ledger
# actually carries (`main@<sha> - subject`, bare `<sha>`, `<sha> (prose)`, empty/absent) and prints
# the candidate ONLY when it is exactly 40 lowercase hex characters. Anything else — a 7-, 10- or
# 12-character abbreviation, a hand-padded display SHA, mixed or upper case hex, prose, an empty or
# absent value — fails with `target-sha-not-40` on stderr and exit 1. Success prints the bare
# 40-hex SHA on stdout and exits 0.
fdp_target_sha() (
  value=${1-}
  # trim surrounding whitespace without globbing
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  # the `main@<sha>` spelling carries the branch name as a prefix
  case "$value" in
    main@*) value=${value#main@} ;;
  esac
  # the first whitespace-delimited token is the candidate (`<sha> (prose)`, `<sha> - subject`)
  candidate=${value%%[[:space:]]*}
  if [ "${#candidate}" -ne 40 ]; then
    printf 'target-sha-not-40\n' >&2
    exit 1
  fi
  case "$candidate" in
    *[!0-9a-f]*)
      printf 'target-sha-not-40\n' >&2
      exit 1
      ;;
  esac
  printf '%s\n' "$candidate"
)

# fdp_target_from_main <repo>
# Prints `git -C <repo> rev-parse HEAD` ONLY when the result is exactly 40 lowercase hex, so a writer
# never pads anything by hand: the value comes from the official command or it does not exist.
# Any failure (missing repo, unreadable HEAD, non-40-hex output) prints nothing on stdout and
# exits 1 with a reason on stderr.
fdp_target_from_main() (
  repo=${1-}
  if [ -z "$repo" ]; then
    printf 'fdp_target_from_main: repo argument missing\n' >&2
    exit 1
  fi
  if ! command -v git >/dev/null 2>&1; then
    printf 'fdp_target_from_main: git unavailable\n' >&2
    exit 1
  fi
  sha=$(git -C "$repo" rev-parse HEAD 2>/dev/null) || {
    printf 'fdp_target_from_main: HEAD unreadable in %s\n' "$repo" >&2
    exit 1
  }
  if [ "${#sha}" -ne 40 ]; then
    printf 'fdp_target_from_main: HEAD is not 40 hex characters\n' >&2
    exit 1
  fi
  case "$sha" in
    *[!0-9a-f]*)
      printf 'fdp_target_from_main: HEAD is not lowercase hex\n' >&2
      exit 1
      ;;
  esac
  printf '%s\n' "$sha"
)

# fdp_contains <prodRepo> <target40>
# The delivery predicate. Prints exactly one verdict token on stdout:
#   CONTAINS <lag>     target IS an ancestor of prod HEAD (a commit is its own ancestor, so
#                      target == prod HEAD reports CONTAINS 0); <lag> counts the commits the
#                      deployment carries BEYOND the target (rev-list --count <target>..HEAD);
#                      exit 0 — the only exit 0.
#   LAG <lag>          target resolves as a commit but is NOT an ancestor of prod HEAD;
#                      <lag> counts the commits the deployment LACKS (rev-list --count HEAD..<target>);
#                      exit 1.
#   UNRESOLVABLE       the target cannot be measured as a commit; exit 2. The canonical trigger is a
#                      failed `git rev-parse --verify <target>^{commit}` — a target that is not an
#                      object is unfalsifiable, NOT absent, and is never collapsed into LAG: its
#                      remedy is a paused request named target-unresolvable, not another retry.
#                      A second entry exists because git itself resolves abbreviations and upper-case
#                      hex: when rev-parse SUCCEEDED on a spelling that is not exactly 40 lowercase
#                      hex, the verdict is still UNRESOLVABLE, because a padded display SHA must
#                      never masquerade as a target through git's own leniency.
#   GIT-UNAVAILABLE    the measurement could not run at all (git missing, repo directory missing,
#                      HEAD unresolvable, or the ancestry query itself errored); exit 3.
# A failed lag read never changes the verdict: the token stays CONTAINS/LAG and <lag> reads
# `unknown` instead.
fdp_contains() (
  repo=${1-}
  target=${2-}
  if ! command -v git >/dev/null 2>&1; then
    printf 'GIT-UNAVAILABLE\n'
    exit 3
  fi
  if [ -z "$repo" ] || [ ! -d "$repo" ]; then
    printf 'GIT-UNAVAILABLE\n'
    exit 3
  fi
  # An empty or non-repository checkout has no HEAD to measure against.
  if ! git -C "$repo" rev-parse --verify 'HEAD^{commit}' >/dev/null 2>&1; then
    printf 'GIT-UNAVAILABLE\n'
    exit 3
  fi
  if ! git -C "$repo" rev-parse --verify "${target}^{commit}" >/dev/null 2>&1; then
    printf 'UNRESOLVABLE\n'
    exit 2
  fi
  # rev-parse resolved the spelling; enforce the shape git would have bent (abbreviation,
  # upper-case hex) before any ancestry verdict is allowed to rely on it.
  case "$target" in
    *[!0-9a-f]*|"")
      printf 'UNRESOLVABLE\n'
      exit 2
      ;;
  esac
  if [ "${#target}" -ne 40 ]; then
    printf 'UNRESOLVABLE\n'
    exit 2
  fi
  if git -C "$repo" merge-base --is-ancestor "$target" HEAD 2>/dev/null; then
    lag=$(git -C "$repo" rev-list --count "${target}..HEAD" 2>/dev/null) || lag=unknown
    printf 'CONTAINS %s\n' "$lag"
    exit 0
  else
    rc=$?
    if [ "$rc" -eq 1 ]; then
      lag=$(git -C "$repo" rev-list --count "HEAD..${target}" 2>/dev/null) || lag=unknown
      printf 'LAG %s\n' "$lag"
      exit 1
    fi
    printf 'GIT-UNAVAILABLE\n'
    exit 3
  fi
)
