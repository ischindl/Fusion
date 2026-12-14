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
# FNXC:LaneRootOwnership 2026-12-14-16:31 (RUFU-1332):
# An empty captured value stopped being evidence of anything. The pre-RUFU-1332 form captured both
# reads as `$(git ... 2>/dev/null)`, discarded the return code and stderr, and decided the verdict
# solely on an empty value, so EVERY git failure - a dubious-ownership refusal, an unreadable
# `.git`, broken `.git/worktrees` administration, a missing `git` binary - was printed as NO-REPO:
# an absence this instrument never measured, reported as the fact it was built to catch. The two
# reads now keep the return code and the refusal text, and the verdict is decided by what git SAID:
# git's own absence sentence keeps NO-REPO, anything else is a refusal answered as verdict=UNKNOWN
# with probe_refused=/probe_error= rows and git's words echoed to this tool's stderr. OWNED,
# WALKS-UP and NO-REPO keep their meanings and exit codes for every existing caller; rc 0 stays
# reserved for OWNED and rc 2 for usage. A cd that REFUSES on an existing directory is the same
# defect at a second site and is fixed by the same rule (note=operand-unreadable), while a proven
# absence (missing operand, file operand) still answers NO-REPO without asking git at all.
#
# Contract (frozen): one field per row on stdout, verdict LAST, and exit status 0 only for OWNED.
#   requested=<physical operand path>
#   toplevel=<physical repository root that answered>   (empty when none)
#   git_common_dir=<physical shared git store>          (empty when unreadable)
#   probe_refused=toplevel | git-common-dir             (a read git refused; on the store read the
#                                                       verdict is unchanged - it is informational)
#   probe_error=<git's first refusal line, capped at 200 chars>  (refusals only, never on a proven
#                                                       absence; git's full words go to stderr)
#   note=enclosing-checkout                             (operand sits strictly inside the answer)
#   note=operand-missing                                (operand absent or not a directory)
#   note=operand-unreadable                             (the directory exists but cd refused)
#   remedy=<one line naming the path to re-run against> (every non-OWNED run)
#   verdict=OWNED | WALKS-UP(<physical toplevel>) | NO-REPO | UNKNOWN
# rc 0 = OWNED; rc 1 = WALKS-UP, NO-REPO or UNKNOWN; rc 2 = wrong operand count (`usage:` on
# stderr), so a caller can tell "you asked wrong" apart from "this path escapes the lane". An
# ANSWER and a REFUSAL are different facts and never share a name: NO-REPO is printed only when
# git itself answered absence (its own sentence) or the operand was proven absent without git ever
# being asked - a missing operand, a non-directory operand, a directory inside no repository.
# UNKNOWN says the probe could not ask, claims nothing about the folder's geometry, and always
# exits 1. A store-read refusal names itself (probe_refused=git-common-dir) without changing the
# verdict, because flipping a proven OWNED to rc 1 would change what OWNED means for callers.
#
# Safety boundary: this is a CONSULTABLE instrument, not a wrapper, alias, hook, or automatic gate.
# It performs exactly two git reads (`rev-parse --show-toplevel`, `rev-parse --git-common-dir`) and
# nothing else - no other question is ever asked - writes nothing anywhere ever, spawns no external
# helper, and carries no mutating verb: not in a remedy, not in a comment. A remedy names a PATH to
# point at, never a command to run.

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
# A cd that REFUSES on an existing directory is not an absence: it is recorded separately and
# answered as UNKNOWN, never folded into the empty value that leads to NO-REPO.
requested=''
operand_unreadable=''
if [ -d "$operand" ]; then
	requested=$(CDPATH= cd -- "$operand" 2>/dev/null && pwd -P) || operand_unreadable=1
fi

# First-line extraction without a fork: the capture is `stdout+stderr` merged, so a stray warning
# must never be folded into a path (or into the refusal line). Pure parameter expansion keeps the
# failure path fork-free, which is what lets the missing-git-binary shape be measured with a PATH
# that holds no helper binaries at all.
nl='
'
first_line_of() {
	value=$1
	case $value in
	*"$nl"*) value=${value%%"$nl"*} ;;
	esac
	printf '%s' "$value"
}

# Cap without a fork (`cut` would need a helper binary on PATH; the missing-git shape forbids that
# assumption): shave trailing characters until the length bound holds. Bounded by the input itself.
cap_at_200() {
	value=$1
	while [ "${#value}" -gt 200 ]; do
		value=${value%"${value#?}"}
	done
	printf '%s' "$value"
}

# Read 1: which repository answers for this operand. The return code and the merged answer are kept
# TOGETHER; the deciding branch is what git said, never whether the captured value happened to be
# empty. Both reads point at the PHYSICAL operand, never the spelling given, so a symlinked operand
# and its target cannot disagree about which repository answered.
probe_refused=''
probe_error=''
top_level_state=''
toplevel=''
if [ -n "$requested" ]; then
	combined=$(LC_ALL=C git -C "$requested" rev-parse --show-toplevel 2>&1)
	read_rc=$?
	first=$(first_line_of "$combined")
	if [ "$read_rc" -eq 0 ]; then
		if [ -n "$first" ]; then
			top_level_state=answered
		else
			# rc 0 with nothing to read is not an answer either: it is a refusal shape, and
			# printing it as NO-REPO would be the old defect wearing a new exit code.
			top_level_state=empty
		fi
	else
		case $first in
		*'not a git repository'*) top_level_state=absent ;;
		*) top_level_state=refused ;;
		esac
	fi
fi

case $top_level_state in
answered)
	toplevel=$(CDPATH= cd -- "$first" 2>/dev/null && pwd -P) || toplevel=$first
	;;
refused)
	probe_refused=toplevel
	probe_error=$(cap_at_200 "$first")
	# git's own words belong to a human, on this tool's stderr; they are never a stdout field.
	printf '%s\n' "$combined" >&2
	;;
empty)
	probe_refused=toplevel
	probe_error='deciding read exited 0 but answered nothing'
	;;
*)
	# absent (git answered absence) or never-asked shapes: no refusal rows are ever printed here.
	;;
esac

# Read 2: the shared store. git prints this RELATIVE to the operand on the versions installed here
# (measured: `git -C .. rev-parse --git-common-dir` -> `../../.git` on git 2.56.1), so it is
# absolutised against the physical operand instead of being gated on a git version or on
# --path-format. An unreadable store prints an empty value and never changes the verdict: this read
# is informational, and only a refusal of it names itself via probe_refused=git-common-dir.
common=''
if [ -n "$toplevel" ]; then
	raw_common=$(LC_ALL=C git -C "$requested" rev-parse --git-common-dir 2>&1)
	store_rc=$?
	if [ "$store_rc" -ne 0 ]; then
		probe_refused=git-common-dir
		common=''
	else
		store_first=$(first_line_of "$raw_common")
		case $store_first in
		'') common='' ;;
		/*)
			common=$(CDPATH= cd -- "$store_first" 2>/dev/null && pwd -P) || common=$store_first
			;;
		*)
			common=$(CDPATH= cd -- "$requested/$store_first" 2>/dev/null && pwd -P) || common=''
			;;
		esac
	fi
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

if [ -n "$operand_unreadable" ]; then
	note='operand-unreadable'
	verdict='UNKNOWN'
	probe_error='the operand directory exists but could not be entered'
	remedy="the probe could not ask about this operand: $operand (the directory exists but is unreadable); re-run against a directory this shell can enter"
elif [ -z "$requested" ]; then
	note='operand-missing'
	verdict='NO-REPO'
	remedy="re-run against an existing directory; this operand is absent or not a directory: $operand"
elif [ "$top_level_state" = refused ] || [ "$top_level_state" = empty ]; then
	verdict='UNKNOWN'
	remedy="the probe could not answer about: $requested (git refused to answer; its own words are on this tool's stderr); re-run once the refusal is cleared"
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
if [ -n "$probe_refused" ]; then
	printf 'probe_refused=%s\n' "$probe_refused"
fi
if [ -n "$probe_error" ]; then
	printf 'probe_error=%s\n' "$probe_error"
fi
if [ -n "$note" ]; then
	printf 'note=%s\n' "$note"
fi
if [ -n "$remedy" ]; then
	printf 'remedy=%s\n' "$remedy"
fi
printf 'verdict=%s\n' "$verdict"

exit "$rc"