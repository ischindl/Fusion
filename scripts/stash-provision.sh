#!/usr/bin/env bash
#
# Provision a Stash project scope and mint its machine key, then say where each value goes.
#
# FNXC:StashScopeProvision 2026-12-04-21:36:
# What still earns this script its place is the machine key (`developer/keys`, access=full): Fusion's own
# surface (POST /api/memory/stash/scope, documented in docs/stash-project-scope-runbook.md § 5) discovers the
# scope and can create the workspace, but deliberately does not mint a key it has nowhere to store. So for
# isolation alone use the route; for a per-project credential run this and be ready to name where the key
# goes.
#
# /*
# FNXC:StashScopeProvision 2026-12-04-18:10:
# The operator runbook (docs/stash-project-scope-runbook.md) quoted the four calls for reading, because a
# runbook cannot mint credentials. This script is the executable half the operator asked for on 2026-12-04.
# The rule that shaped it: `POST /me/developer/activate` is NOT idempotent — without `workspace_id` it always
# creates a new workspace (scope-contract-for-integrators.md §2 step 1), and the contract documents no delete
# for the orphan. So the script lists workspaces FIRST and refuses to activate when the project label already
# exists; `--reuse` mints a key against the existing row instead. Every field name below is the contract's own
# (`scope_user_id`, `api_key`, `access: "full"`), never inferred.
#
# FNXC:StashScopeProvision 2026-12-04-18:25 (secret handling):
# The personal key is read with `read -s` in the operator's own terminal and the minted machine key is written
# only to gitignored project-local files with mode 600 — never echoed, never printed, never committed.
# Where the key may land is narrower than the runbook's original sentence suggested, and the script states the
# measured shape instead: `stashApiKey` has no UI row (settings-default-descriptions.test.tsx:805 records the
# review that removed it) and `fn settings set` refuses every stash key (VALID_SETTINGS,
# packages/cli/src/commands/settings.ts:18), so the only key destination today is the GLOBAL secret
# `stash-api-key` — which on a multi-stash-project host moves every one of those projects into one workspace.
# The script therefore counts those projects in its own instructions and tells the operator when to provision
# the scope and leave the key alone.
# */
set -euo pipefail

URL="${STASH_URL:-http://127.0.0.1:3456}"
LABEL="${LABEL:-Fusion}"
PROJECT="${PROJECT:-Fusion}"
SCOPE_FILE=".fusion/stash-scope.json"
KEY_FILE=".fusion/stash-machine-key.txt"
REUSE=0
APPLY=1

usage() {
  cat <<'EOF'
usage: scripts/stash-provision.sh [--label <project label>] [--project <fusion project name>]
                                [--url <stash base url>] [--reuse] [--no-apply]

  --label    Stash workspace label to create (default: Fusion)
  --project  Fusion project whose settings receive the two values (default: Fusion)
  --url      Stash base URL (default: http://127.0.0.1:3456, or $STASH_URL)
  --reuse    Label already exists: mint a key for that scope instead of refusing.
  --no-apply Provision only; print the two `fn settings set` commands without running them.

Reads the personal Stash key from $STASH_API_KEY or, when unset, prompts for it (hidden input).
Writes .fusion/stash-scope.json and .fusion/stash-machine-key.txt (both gitignored, mode 600).
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --label) LABEL="$2"; shift 2 ;;
    --project) PROJECT="$2"; shift 2 ;;
    --url) URL="$2"; shift 2 ;;
    --reuse) REUSE=1; shift ;;
    --no-apply) APPLY=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage; exit 64 ;;
  esac
done

command -v curl >/dev/null || { echo "curl is required" >&2; exit 66; }
command -v jq >/dev/null || { echo "jq is required" >&2; exit 66; }
[ -d .git ] || { echo "run this from the Fusion repository root (it writes .fusion/)" >&2; exit 66; }

if [ -z "${STASH_API_KEY:-}" ]; then
  # `read` returns non-zero at EOF, which under `set -e` would kill the script before the honest refusal below.
  read -rs -p "Stash personal API key (input hidden): " STASH_API_KEY || true; echo
fi
[ -n "${STASH_API_KEY:-}" ] || { echo "no Stash credential, refusing" >&2; exit 66; }

api() { # api <method> <path> [extra curl args...]
  local method="$1" path="$2"; shift 2
  curl -sS --fail-with-body --max-time 30 -X "$method" "$URL$path" \
    -H "Authorization: Bearer $STASH_API_KEY" "$@"
}

echo "== step 0: what already exists (never assume, activate is irreversible) =="
WORKSPACES="$(api GET /api/v1/me/workspaces)"
echo "$WORKSPACES" | jq -r '
  "  workspaces:",
  (.workspaces[]? | "    id=\(.id)  name=\(.name)  scope_user_id=\(.scope_user_id)"),
  (if (.pending_domain_workspaces // [] | length) > 0
     then "  pending_domain_workspaces: \(.pending_domain_workspaces | map(tostring) | join(", "))  (you are not a member of these)"
     else empty end)
'
MATCHES="$(echo "$WORKSPACES" | jq -r --arg n "$LABEL" '[.workspaces[]? | select(.name == $n)]')"
MATCH_COUNT="$(echo "$MATCHES" | jq -r 'length')"
SCOPE=""
if [ "$MATCH_COUNT" != "0" ]; then
  SCOPE="$(echo "$MATCHES" | jq -r '.[0].scope_user_id')"
  echo "  label '$LABEL' already exists (scope_user_id=$SCOPE)."
  if [ "$REUSE" != "1" ]; then
    echo "  Refusing to activate: a second call creates a second workspace and the contract has no delete for it." >&2
    echo "  Re-run with --reuse to mint a machine key on the existing scope." >&2
    exit 2
  fi
fi

if [ -z "$SCOPE" ]; then
  echo "== step 1: create the workspace (one-man, invite-only) =="
  ACTIVATED="$(api POST /api/v1/me/developer/activate \
    -H "Content-Type: application/json" \
    -d "$(jq -n --arg n "$LABEL" '{name: $n}')")"
  SCOPE="$(echo "$ACTIVATED" | jq -r '.scope_user_id // (.workspace.scope_user_id // empty)')"
  WORKSPACE_ID="$(echo "$ACTIVATED" | jq -r '.id // (.workspace.id // empty)')"
  [ -n "$SCOPE" ] || { echo "activation returned no scope_user_id; refusing to continue: $ACTIVATED" >&2; exit 1; }
  echo "  workspace_id=$WORKSPACE_ID scope_user_id=$SCOPE"
else
  WORKSPACE_ID="$(echo "$MATCHES" | jq -r '.[0].id')"
  echo "== step 1: skipped (--reuse), using the existing workspace =="
fi

echo "== step 2: mint the machine key (access=full, never 'read') =="
# A 'read' key may push events but is refused 403 on session-folders/get-or-create, which Fusion needs to
# file memory under a project; Fusion swallows that into "no project folder", so capture would silently
# land unfiled. access:"full" is required, per the runbook §5 and the executable contract test.
KEY_RESULT="$(api POST /api/v1/me/developer/keys \
  -H "Content-Type: application/json" \
  -H "X-Stash-Scope: $SCOPE" \
  -d "$(jq -n --arg n "${PROJECT}-machine" '{name: $n, access: "full"}')")"
MACHINE_KEY="$(echo "$KEY_RESULT" | jq -r '.api_key // empty')"
[ -n "$MACHINE_KEY" ] || { echo "keys route returned no api_key" >&2; exit 1; }

umask 077
mkdir -p .fusion
jq -n --arg url "$URL" --arg label "$LABEL" --arg project "$PROJECT" \
      --arg ws "$WORKSPACE_ID" --arg scope "$SCOPE" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  '{url:$url, label:$label, project:$project, workspace_id:$ws, scope_user_id:$scope, provisioned_at:$at}' \
  > "$SCOPE_FILE"
printf '%s' "$MACHINE_KEY" > "$KEY_FILE"
umask 022
echo "  wrote $SCOPE_FILE (scope id) and $KEY_FILE (mode 600, key)"

if [ "$APPLY" = "1" ]; then
  echo "== step 3: where each value goes in Fusion (no CLI verb writes these two) =="
  # Measured 2026-12-04: `fn settings set stashScopeUserId ...` answers 'Unknown setting' — VALID_SETTINGS in
  # packages/cli/src/commands/settings.ts:18 is a curated 15-key list and holds no stash key. And `stashApiKey`
  # has no UI row by design (settings-default-descriptions.test.tsx:805 records the review that removed the
  # duplicate field). So the two destinations are the dashboard's own surfaces, printed below.
  echo "  scope id  -> Settings > Memory > 'Stash project scope (workspace UUID)'  (or the printed value below)"
  echo "  machine key -> Settings > Secrets > global secret 'stash-api-key'"
else
  echo "== step 3 (--no-apply): values are in $SCOPE_FILE and $KEY_FILE =="
fi

echo
 echo "scope_user_id (paste target above): $SCOPE"
echo "machine key: written to $KEY_FILE, mode 600, never printed. Delete it once it is stored."

cat <<EOF

Done. Two things the operator has to know before pasting anything:

0. The machine key goes to the GLOBAL secret 'stash-api-key', and on a host where several projects already
   run the stash backend that single swap moves ALL of them into this one workspace. Count them first:
     psql \$DATABASE_URL -At -F'|' -c "SET search_path TO project,public;
       SELECT project_id, settings->>'memoryBackendType' FROM config WHERE settings->>'memoryBackendType'='stash';"
   There is no per-project key field in the UI today, so if that list has more than your project on it,
   provision the scope WITHOUT replacing the key: your personal key is an explicit member of the workspace
   (create_workspace adds the creator in the same transaction, scope-contract-for-integrators.md §3), so a
   header-carrying personal key already gets server-side tenancy. The shared secret stays shared — that is
   a separate gap, not a reason to skip the scope.

1. The dual-read lane is ON (default), so the pre-scope corpus still answers. Retire it only when scoped
   rows answer your own questions. Retiring it is what makes the pre-scope corpus invisible — a measurement,
   not a migration. Its key is `stashLegacyPersonalReadLane`; it has no UI row, so it is set by whoever owns
   the settings row.

2. A foreign scope is a hard 403, never a fall-back to personal memory (contract §3):
     export STASH_PROBE_KEY='<the key the project actually uses>'
     curl -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer \$STASH_PROBE_KEY" \\
       -H "X-Stash-Scope: \$(cat /proc/sys/kernel/random/uuid)" $URL/api/v1/me/workspaces
   Anything other than 403 means the boundary is not what this runbook claims.

3. A non-UUID header is a 400 (contract §1): same probe, header value 'not-a-uuid'.

4. Capture must now land on the scope: watch board audit rows for memory:stash-write-* and, on the read side,
   memory:stash-read-scope — its dropped_foreign count should fall toward zero now that isolation is
   server-side instead of Fusion's client-side discriminator (RUFU-1008).
EOF
