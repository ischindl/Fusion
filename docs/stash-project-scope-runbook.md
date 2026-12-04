# Provisioning a Stash project scope (operator runbook)

**Audience:** the human operator. Nothing here is an agent-recoverable procedure: every step mints a
credential or a workspace row, and one of them is irreversible.
**Scope of this document:** how a per-project Stash scope and its machine key are created, which two
values come out of it, where each belongs in Fusion, and what provisioning costs before you can get it
back. Fusion sends the scope header **only** when the client half (RUFU-1154) has shipped — see § 5.
**Review level:** operator runbook. Commands are quoted for reading, not for an agent to execute.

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

| Value | Destination | State today (measured 2026-12-03) |
| --- | --- | --- |
| `api_key` | per-project override `stashApiKey` (`packages/core/src/config/settings-schema.ts:1072`), or the global `stash-api-key` secret (`STASH_SECRET_KEY`, `STASH_SECRET_SCOPE` at `packages/core/src/memory/stash-settings.ts:53-54`) | live. Resolution order is project override → global secret → empty key, and empty **fails closed** (`resolveStashMemorySettings`, `stash-settings.ts:64`). Never commit either value. |
| `scope_user_id` | a per-project Stash scope setting owned by **RUFU-1154** | **does not exist yet.** `stashScope` and `X-Stash-Scope` appear nowhere in `packages/core/src/config/settings-schema.ts` or `packages/core/src/memory/` (grep, 2026-12-03), so Fusion sends no header. When RUFU-1154 ships, name this row's destination by the key it actually declares and drop this sentence. |

What that combination does and does not buy you:

- **Isolation you already have from step 2:** a key minted on the scope's own user *is* that scope —
  `get_scope` short-circuits on its own id, so the header is optional for it and omitting it cannot leak
  (`scope-contract-for-integrators.md:63-66`). Two projects on two such keys are separated by the
  credential even while no header is sent.
- **Isolation you do NOT yet have:** a project that keeps the **global** `stash-api-key` secret while
  another project overrides it with a scope key is not isolated from the scope project — the global key
  authenticates as you, with no scope. Mixing the two modes on one account gives you a boundary that
  depends on which setting a project happens to have. Set both sides or neither.
- **The header half is inert**, so nothing in Fusion can yet re-file old personal memory into a new
  scope. § 2's cost is permanent for any project provisioned today.
- **A `read` key is a trap, not a least-privilege win.** Read keys *are* allowed to push events
  (`POST /api/v1/me/sessions/events` and `/events/batch`), so a read key looks like it works — capture
  keeps returning 201 — while it is refused `403` on
  `POST /api/v1/me/session-folders/get-or-create`, the call Fusion uses to file memory under a project
  (`memory-backend-stash.ts:1344`, called by `write()` at `:1419` and `capture()` at `:1997`). Fusion
  swallows that failure into "no project folder", so memory keeps landing **unfiled** with no error on
  the board. The executable form is `test_read_key_may_push_events_but_not_resolve_folders`
  (`test_scope_integrator_contract.py:163-180`). Use `access: "full"` (§ 3 step 2).
- **`docs/memory-backend-integration.md` § 4 still says the scope filter is not a server parameter.**
  That measurement (`:166-169`) stands for undeclared *query parameters* and is annotated there as
  falsified for the *header* by STAS-494: the header is declared on 143 deployed operations (§ 1).

## 6. Deliberately not covered

- Sending the header from Fusion, and the setting that would hold the value: RUFU-1154's lane. A planning
  lane cannot read the Stash checkout and its refusal is not evidence that an executor cannot — this
  document was written from it.
- Any admin-path workspace (`POST /api/v1/admin/workspaces`): it requires a domain, records no
  `created_by`, and derives membership only from a verified email on that domain, so there is no
  human-side remedy when the email is off-domain or unverified
  (`scope-contract-for-integrators.md:96-104`). Provision through § 3, never through admin.
- Per-project `stashApiKey` has no Settings row; the row is a separate piece of work.
