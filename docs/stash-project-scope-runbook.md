# Provisioning a Stash project scope (operator runbook)

**Audience:** the human operator. Nothing here is an agent-recoverable procedure: every step mints a
credential or a workspace row, and one of them is irreversible.
**Scope of this document:** how a per-project Stash scope and its machine key are created, which two
values come out of it, where each belongs in Fusion, and what provisioning costs before you can get it
back. Fusion sends the scope header **only** when the client half (RUFU-1154) has shipped — see § 5.
**Review level:** operator runbook. The commands below are quoted for reading; `scripts/stash-provision.sh`
is their executable form (it refuses to double-provision and never prints the key it mints).

Every field name, route, and refusal below is cited to either the Stash contract document, its
executable test, or a measurement taken on this host. Nothing is inferred, and the two things that could
not be verified here are labelled as such.

| Claim | Source |
| --- | --- |
| provisioning sequence, response fields, `access: "full"` requirement | `/home/schindler/git/stash/docs/scope-contract-for-integrators.md:49-71` |
| the sequence runs end to end against a real server | `/home/schindler/git/stash/backend/tests/test_scope_integrator_contract.py:48` |
| a `read` key is refused `403` on `POST /api/v1/me/session-folders/get-or-create` | `…/test_scope_integrator_contract.py:163-180` |
| a stranger key + scope header is a hard `403`, never a downgrade to personal | `…/test_scope_integrator_contract.py:91-100` |
| a malformed header is `400` | `…/test_scope_integrator_contract.py:104` |
| personal rows are invisible to a scoped read | `…/test_scope_integrator_contract.py:115` |
| keys gate on workspace **membership**, not ownership (2026-11-21) | `…/scope-contract-for-integrators.md:76-79` |
| deployed server actually offers the routes and declares the header | measured 2026-12-03, § 1 |

## 1. What was measured on this host (2026-12-03)

- Image: `stash-backend:main-007347cc-pi`.
- `GET :3456/openapi.json`: **281 paths / 327 operations**, of which **143 operations declare
  `x-stash-scope`**. All four routes this runbook uses are present:
  `/api/v1/me/developer/activate`, `/api/v1/me/developer/keys`, `/api/v1/me/workspaces`,
  `/api/v1/me/session-folders/get-or-create` — as are the two Fusion reads
  (`/api/v1/me/sessions/events/search`, `/api/v1/me/sessions/events/semantic-search`).
- **Not verified here:** the number of workspace rows that already exist on this host, and whether any
  project label has already been provisioned twice. Only an authenticated `GET /api/v1/me/workspaces`
  can answer that, so § 3 makes it a step rather than an assumption.

## 2. Read this before you run anything

**You cannot move existing memory into a new scope.** A scoped read returns the rows pushed *on that
scope*; a personal push and a scoped read are different visibility domains —
`test_personal_push_without_header_is_invisible_to_scoped_read`
(`/home/schindler/git/stash/backend/tests/test_scope_integrator_contract.py:115`) is that rule as
executable code. Everything this project's memory accumulated before the scope stays in your personal
domain: still yours, still searchable by your personal key, **invisible to the project's new view**.
There is no export or re-file tool on either side. Provision a scope where you want the boundary, accept
that the history does not follow, and never treat `activate` as a recovery call (§ 3 step 1).

**What Fusion does about that cost (RUFU-1348).** The Stash-side rule above is untouched — no migration
exists and none is requested. On the read side, a scoped project now asks *both* visibility domains: the
scoped request first, then the personal one, merged with scoped rows leading and deduplicated by row
identity. What a scope refusal does **not** do is open the personal domain: a `403` (or a scope value the
server rejects) stays terminal, because a header-less read issued *because* the scoped read failed is the
fallback this contract forbids. Writes always carry the header, so nothing new lands in the personal
domain. The lane is retired by setting `stashLegacyPersonalReadLane: false` once scoped rows answer your
own questions — that is the discharge, and it is a measurement, not a migration: retiring the lane makes
the pre-scope corpus genuinely invisible again.

**`POST /me/developer/activate` is not idempotent.** Without `workspace_id` it *always* creates a new
workspace (`scope-contract-for-integrators.md:54-56`). Running it twice because the first attempt seemed
to fail leaves two workspaces and one orphan you cannot tell apart from the live one except by listing
them (§ 4).

## 3. Provision one project

Do this once per project, in this order, with your own human credential (the caller's identity is what
gains membership — `scope-contract-for-integrators.md:81-90`).

1. **Create the workspace and get its scope id.**
   `POST /api/v1/me/developer/activate` with `{"name": "<project label>"}` and **no `workspace_id`**.
   Response carries the new one-man, invite-only workspace row: `id`, `name`, `domain: null`,
   **`scope_user_id`**, `created_by`, `external_wiki_folder_id`, `end_user_wikis_folder_id`, `created_at`
   (`…/docs/scope-contract-for-integrators.md:49-53`).
   **Persist `scope_user_id` and `id`.** `scope_user_id` is the value the boundary is named by; `id` is
   how you find this row again in § 4.
2. **Mint the project's machine key.**
   `POST /api/v1/me/developer/keys` with header `X-Stash-Scope: <scope_user_id>` and body
   `{"name": "yourapp-<projectId>", "access": "full"}` →
   `{workspace_id, api_key, access, expires_at}` (`…:58-60`).
   **`access` must be `"full"`.** See § 5 for why a `read` key is a silent failure, not a safer choice.
   Treat `api_key` as a secret: it authenticates *as the scope user*, so it is the whole project's
   memory access in one string (`…:63-66`).
3. **Stop sharing a key.** Use this key for this project only. One shared personal key plus a per-request
   header puts every project behind a single secret; N per-project keys expose one project when one
   leaks (`…:72-74`).
4. **Keep the workspace single-member.** The keys route gates on *membership*, not ownership, so any
   member can mint a `full` machine key on this scope (measured 2026-11-21, `…:76-79`). Until the
   platform decides otherwise, add nobody.

## 4. Recover, and detect a double provision

`GET /api/v1/me/workspaces` lists `workspaces[]` with `id`, `name`, `domain`, `scope_user_id`,
`external_wiki_folder_id` (`…:69-71`).

- Lost a `scope_user_id`? Find it here by the project label you chose.
- The label appears **twice**? You provisioned twice. Do not run `activate` again. Pick the workspace
  whose rows your key actually writes to (the one the live `api_key` returns from a scoped read) and
  leave the other alone — the contract documents no delete for it, which is why § 2 calls `activate`
  irreversible in practice.
- Your scope is **missing** from that list, or `pending_domain_workspaces` names one? You are not a
  member. That is a provisioning bug, not a retry (`…:100-112`).
- A `403` with a scope header that is not yours is a **hard refusal** — never a fall-back to personal
  memory (`test_scope_integrator_contract.py:91-100`). A wrong header value must never be "fixed" by
  dropping the header: that reads somebody else's domain, not yours.

## 5. Where the two values live in Fusion, and what Fusion does with them today

| Value | Destination | State today (measured 2026-12-04) |
| --- | --- | --- |
| `api_key` | per-project override `stashApiKey` (`packages/core/src/config/settings-schema.ts:1093`), or the global `stash-api-key` secret (`STASH_SECRET_KEY`, `STASH_SECRET_SCOPE` at `packages/core/src/memory/stash-settings.ts:59-60`) | live. Resolution order is project override → global secret → empty key, and empty **fails closed** (`resolveStashMemorySettings`, `stash-settings.ts:70`). Never commit either value. |
| `scope_user_id` | project setting `stashScopeUserId` (default `packages/core/src/config/settings-schema.ts:1132`, contract prose at `packages/core/src/types/settings/settings-scope.ts:2611`). Three reachable ways in, all of them measured: type the UUID into the Settings → Memory row (`packages/dashboard/app/components/settings/sections/MemorySection.tsx:364`), press **Find scope in Stash** beside it (`packages/dashboard/app/components/settings/StashScopeDiscover.tsx`) which fills the row and stores nothing until Save, or call `POST /api/memory/stash/scope` with `apply: true` (§ Self-service below, the scripted path). `fn settings set` does **not** reach this key: it accepts a curated 15-key list (`VALID_SETTINGS`, `packages/cli/src/commands/settings.ts:18`) that carries no stash key. | **shipped** by RUFU-1154 (`29b58ac1d0`, `652035f8b0`). Empty keeps requests byte-identical to the pre-scope shape; a non-empty value makes every Stash request carry `X-Stash-Scope`. |

What that combination does and does not buy you:

- **Isolation you already have from step 2:** a key minted on the scope's own user *is* that scope —
  `get_scope` short-circuits on its own id, so the header is optional for it and omitting it cannot leak
  (`scope-contract-for-integrators.md:63-66`). Two projects on two such keys are separated by the
  credential even while no header is sent.
- **Isolation you do NOT yet have:** a project that keeps the **global** `stash-api-key` secret while
  another project overrides it with a scope key is not isolated from the scope project — the global key
  authenticates as you, with no scope. Mixing the two modes on one account gives you a boundary that
  depends on which setting a project happens to have. Set both sides or neither.
- **The key destination in the table above is reachable only globally.** `stashApiKey` is deliberately not
  rendered as a settings field (`packages/dashboard/app/components/settings/sections/__tests__/settings-default-descriptions.test.tsx:805`
  records that review) and `fn settings set` refuses every stash key (`VALID_SETTINGS`,
  `packages/cli/src/commands/settings.ts:18` is a curated 15-key list), so `api_key` can today only be written
  as the global `stash-api-key` secret. Count what that touches before writing it:
  `SET search_path TO project,public; SELECT project_id FROM config WHERE settings->>'memoryBackendType'='stash'`
  returned several rows on this host (measured 2026-12-04) — one secret write moves all of them into one
  workspace. Provisioning a scope *without* replacing the key is still worth doing: `developer/activate` adds
  its creator as an explicit member in the same transaction (§ 3), so a header-carrying personal key already
  gets server-side tenancy. What stays unhardened is the shared secret, not the boundary.
- **The header is no longer inert, and it still migrates nothing.** With `stashScopeUserId` set, Fusion sends
  the header on every Stash call; nothing in Fusion can re-file old personal memory into the new scope, so
  § 2's cost is permanent for any project provisioned today. RUFU-1348's dual-read lane hides that cost while
  it is on — the lane is on unless `stashLegacyPersonalReadLane` is explicitly `false`, and retiring it makes
  the pre-scope corpus invisible again rather than moving it.
- **A `read` key is a trap, not a least-privilege win.** Read keys *are* allowed to push events
  (`POST /api/v1/me/sessions/events` and `/events/batch`), so a read key looks like it works — capture
  keeps returning 201 — while it is refused `403` on
  `POST /api/v1/me/session-folders/get-or-create`, the call Fusion uses to file memory under a project
  (`memory-backend-stash.ts:1525`, called by `write()` at `:1589` and `capture()` at `:2265`). Fusion
  swallows that failure into "no project folder", so memory keeps landing **unfiled** with no error on
  the board. The executable form is `test_read_key_may_push_events_but_not_resolve_folders`
  (`test_scope_integrator_contract.py:163-180`). Use `access: "full"` (§ 3 step 2).
- **`docs/memory-backend-integration.md` § 4 still says the scope filter is not a server parameter.**
  That measurement (`:166-169`) stands for undeclared *query parameters* and is annotated there as
  falsified for the *header* by STAS-494: the header is declared on 143 deployed operations (§ 1).

### Self-service: let Fusion read the scope out of Stash

The four calls above exist because `scope_user_id` is minted by Stash (`create_workspace` inserts the
login-less scope user and its `id` becomes `scope_user_id`) and nothing in Fusion could ask for it. Fusion can
now ask: it already holds the two inputs the lookup needs, `stashUrl` and the resolved key.

<!-- FNXC:StashScopeDiscoverDocs 2026-12-07-00:51 (RUFU-1353):
This section used to name curl as the operator's path while the button that replaced that trip was already
shipped (`f4674a13f2`), which is the RUFU-648 defect class wearing a document: a named remedy the named
surface cannot reach. The button is now stated first; the `curl` legs stay, labelled for what they are —
the scripted path, and the only path that may ask for `apply: true`.
-->

**The operator's path is the button.** Settings → Memory, on a project whose backend is Stash, the row
`Stash project scope (workspace UUID)` has a **Find scope in Stash** action next to it. It sends the lookup
with no `apply` key, so it can only ever *fill the field*: `adopted` fills it and says nothing is stored until
you press Save, `ambiguous` lists the workspaces and waits for you to pick one — Fusion never picks — and
`not-provisioned` says there is no workspace yet and does not offer to create one, because that create is
not idempotent and has no undo. Every refusal (`refused-auth`, `key-unresolved`, `timeout`, `no-connection`,
`unreachable`, `rejected-request`, `refused-scope`) names itself on screen and leaves the field untouched.

The same route over HTTP is what a script or a runbook-following operator uses, and it is the only caller
that can write:

```bash
# read-only report — writes nothing
curl -sX POST http://127.0.0.1:4040/api/memory/stash/scope \
  -H "Authorization: Bearer $FUSION_BOARD_TOKEN" -H 'content-type: application/json' -d '{}'

# adopt what it found (only an unambiguous answer is ever written)
curl ... -d '{"apply":true}'

# create the workspace from inside the product, label is mandatory
curl ... -d '{"op":"provision","label":"Fusion","apply":true}'
```

What each leg may and may not do, and why the two verbs are not symmetric:

- **`discover`** sends `GET /api/v1/me/workspaces` with the credential and **no** `X-Stash-Scope` header (a
  scope header on the membership call is what § 3 makes a hard 403). One workspace → adoptable. Several and
  one carries the label → adoptable. Several with no label match → reported as candidates, never guessed: a
  wrong scope is a hard 403 on every later memory request, so ambiguity that gets broken by picking the first
  row costs more than the typing it saved.
- **`provision`** is the only leg that may create, and `developer/activate` is not idempotent — no
  `workspace_id` always means another workspace, and there is no delete for the orphan (§ 2). It therefore
  requires an explicit `label` and refuses to create when that label already exists, answering
  `already-provisioned` with the rows to adopt instead. That duplicate check is contract step 4, run
  automatically instead of by eye.
- **Nothing is written unless `apply: true`.** The value then goes through the same `updateSettings` seam as
  any other settings write, so it appears in Settings → Memory and in the settings revision history like a
  typed value would.
- **Fusion does not mint the machine key.** `developer/keys` returns a secret and `stashApiKey` has no
  destination an operator can reach (the bullet above), so a key Fusion minted would exist only in a response
  body. Isolation does not need it: `activate` adds its creator as the first explicit member in the same
  transaction (§ 3), so the personal key already carries the header.

Source of the behavior: `discoverStashScopeUserId` (`packages/core/src/memory/stash-scope-discovery.ts`) and
`provisionStashScope` (`packages/core/src/memory/stash-scope-provision.ts`), mounted at
`POST /api/memory/stash/scope` (`packages/dashboard/src/routes/register-settings-memory-routes.ts`). The
read path holding no activation call site is asserted in
`packages/core/src/memory/__tests__/stash-scope-discovery.test.ts`, and that file also drives the real
transport to pin "credential sent, scope header absent" on the wire.

## 6. Deliberately not covered

- Re-filing pre-scope memory into a scope. No Stash-side migration exists (§ 2) and none is requested;
  RUFU-1348 only reads both domains, it never moves a row.
- Sending the header from Fusion: shipped in RUFU-1154 and measured in § 5. A planning lane cannot read the
  Stash checkout and its refusal is not evidence that an executor cannot — this document was written from one.
- Any admin-path workspace (`POST /api/v1/admin/workspaces`): it requires a domain, records no
  `created_by`, and derives membership only from a verified email on that domain, so there is no
  human-side remedy when the email is off-domain or unverified
  (`scope-contract-for-integrators.md:96-104`). Provision through § 3, never through admin.
- Per-project `stashApiKey` has no Settings row; the row is a separate piece of work.
