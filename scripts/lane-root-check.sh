#!/bin/sh
# shellcheck shell=sh
# shellcheck disable=SC1007 # `CDPATH= cd` is a per-command environment assignment to `cd`, not an
# empty-string variable assignment: the space is what stops a stray CDPATH from redirecting the probe.
#
# FNXC:LaneRootOwnership 2026-12-03-22:59 (RUFU-426):
# A git command given a path operand resolves the repository by walking UP, so a lane folder that
# carries no git directory of its own silently answers with the ENCLOSING checkout. Measured on the
# saneca board 2026-09-27T02:14:44Z: a toplevel query against `.fusion/worktrees/sane-494` answered
# the operator's primary checkout because the real checkout is nested one level deeper at
# `sane-494/saneca`; a status query on the same path returned the primary's dirt, four rows, and
# they were published as findings against an innocent card and then retracted. The Fusion-side
# consequence of the identical mechanism is RUFU-390: 42 cards failed `Workspace repository
# preparation failed for saneca during acquire` because git answered the root repository for a
# member directory. AGENTS.md states the rule in prose and the engine's own predicate
# (`packages/engine/src/worktree/workspace-root-member.ts`) enforces it only inside acquisition;
# this instrument closes the one remaining gap, the INVOCATION boundary at an arbitrary call site.
#
# Contract (frozen): one field per row on stdout, verdict LAST, and exit status 0 only for OWNED.
#   requested=<physical operand path>
#   toplevel=<physical repository root that answered>   (empty when none)
#   git_common_dir=<physical shared git store>          (empty when unreadable)
#   note=enclosing-checkout                             (operand sits strictly inside the answer)
#   note=operand-missing                                (operand absent or not a directory)
#   remedy=<one line naming the path to re-run against> (every non-OWNED run)
#   verdict=OWNED | WALKS-UP(<physical toplevel>) | NO-REPO
# rc 0 = OWNED; rc 1 = WALKS-UP or NO-REPO; rc 2 = wrong operand count (`usage:` on stderr), so a
# caller can tell "you asked wrong" apart from "this path escapes the lane". A missing operand, a
# non-directory operand, and a directory inside no repository are all NO-REPO with rc 1: never a
# crash, never a silent 0.
#
# Safety boundary: this is a CONSULTABLE instrument, not a wrapper, alias, hook, or automatic gate.
# It performs exactly two git reads (`rev-parse --show-toplevel`, `rev-parse --git-common-dir`),
# writes nothing anywhere ever, and carries no mutating verb — not in a remedy, not in a comment.
# A remedy names a PATH to point at, never a command to run.

set -u

prog=${0##*/}

if [ "$#" -ne 1 ]; then
	printf 'usage: %s <path>\n' "$prog" >&2
	exit 2
fi

operand=$1

# Physical normalisation before any git read: `pwd -P` collapses symlinks, so a query through a
# linked path (macOS /tmp, a bind-mounted lane root) compares against what git itself reports.
# CDPATH is cleared so a stray CDPATH cannot redirect the probe into a different directory.
requested=''
if [ -d "$operand" ]; then
	requested=$(CDPATH= cd -- "$operand" 2>/dev/null && pwd -P) || requested=''
fi

# Read 1: which repository answers for this operand. An empty answer means git found no repository
# at or above the operand, which is NO-REPO and not a failure of this script. Both reads point at
# the PHYSICAL operand, never the spelling given, so a symlinked operand and its target cannot
# disagree about which repository answered.
raw_toplevel=''
if [ -n "$requested" ]; then
	raw_toplevel=$(git -C "$requested" rev-parse --show-toplevel 2>/dev/null)
fi
toplevel=''
if [ -n "$raw_toplevel" ]; then
	toplevel=$(CDPATH= cd -- "$raw_toplevel" 2>/dev/null && pwd -P) || toplevel=$raw_toplevel
fi

# Read 2: the shared store. git prints this RELATIVE to the operand on the versions installed here
# (measured: `git -C .. rev-parse --git-common-dir` -> `../../.git` on git 2.56.1), so it is
# absolutised against the physical operand instead of being gated on a git version or on
# --path-format. An unreadable store prints an empty value and never changes the verdict.
common=''
if [ -n "$toplevel" ]; then
	raw_common=$(git -C "$requested" rev-parse --git-common-dir 2>/dev/null)
	case $raw_common in
	'') common='' ;;
	/*)
		common=$(CDPATH= cd -- "$raw_common" 2>/dev/null && pwd -P) || common=$raw_common
		;;
	*)
		common=$(CDPATH= cd -- "$requested/$raw_common" 2>/dev/null && pwd -P) || common=''
		;;
	esac
fi

# The at-or-below idiom mirrors isStrictDescendantPath in packages/core/src/tasks/worktree-layout.ts
# without importing it. Walk-up only moves upward, so OWNED collapses to equality in practice; the
# literal at-or-below test is kept so this stays honest if git ever answers below the operand.
at_or_below() {
	candidate=$1
	base=$2
	[ "$candidate" = "$base" ] && return 0
	if [ "$base" = "/" ]; then
		case $candidate in
		/*) return 0 ;;
		*) return 1 ;;
		esac
	fi
	prefix=$base/
	case $candidate in
	"$prefix"*) return 0 ;;
	*) return 1 ;;
	esac
}

verdict=''
note=''
remedy=''
rc=1

if [ -z "$requested" ]; then
	note='operand-missing'
	verdict='NO-REPO'
	remedy="re-run against an existing directory; this operand is absent or not a directory: $operand"
elif [ -z "$toplevel" ]; then
	verdict='NO-REPO'
	remedy="re-run against a path that sits inside a repository: $requested"
elif at_or_below "$toplevel" "$requested"; then
	verdict='OWNED'
	rc=0
else
	verdict="WALKS-UP($toplevel)"
	if at_or_below "$requested" "$toplevel"; then
		note='enclosing-checkout'
	fi
	remedy="re-run against the repository root that actually answered: $toplevel (asked about: $requested)"
fi

printf 'requested=%s\n' "$requested"
printf 'toplevel=%s\n' "$toplevel"
printf 'git_common_dir=%s\n' "$common"
if [ -n "$note" ]; then
	printf 'note=%s\n' "$note"
fi
if [ -n "$remedy" ]; then
	printf 'remedy=%s\n' "$remedy"
fi
printf 'verdict=%s\n' "$verdict"

exit "$rc"
