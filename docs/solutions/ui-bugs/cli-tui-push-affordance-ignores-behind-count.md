---
category: ui-bug
module: cli-tui
tags: [tui, git, push, ink, useInput, affordance-gating, i18n]
problem_type: misleading-affordance
applies_when: The `fn` TUI's Git view renders its push affordance, or an overlay in that TUI truncates text inside an auto-width absolutely-positioned box.
---

# TUI push affordance offered a branch its own behind count had already refused

## Problem

In the `fn` terminal UI's Git view, a branch with local commits that was also behind its upstream was
still advertised `[P] push`. Pressing P opened a confirmation of the commits about to be sent and Enter
dispatched `git push`, which the remote refused as a non-fast-forward. The only thing the operator got
back was raw git text naming a remedy the view had never mentioned, and the view had itself already read
the number that made the push impossible — the behind count it was rendering as `↓N` at that moment.

This is the CLI TUI half of RUFU-337 F-7. The dashboard Git Manager received its gate in RUFU-347; the
TUI was the sibling surface still offering an impossible operation, which is why the defect read as
dashboard-only until the surfaces were compared.

## Symptoms

- The footer advertised `[P] push` on a branch showing `↑2 ↓3`.
- P opened the confirmation of local commits instead of explaining anything.
- Enter ran `git push` and printed raw git output, with no mention of `git pull --rebase` and no
  acknowledgement that the count shown was as of the last fetch rather than live.

## Root cause

The affordance and the dispatch were built from the same measurement but consulted only half of it:

1. `pushFooterSlot` keyed the advertised key on `ahead > 0` alone.
2. The `P` handler opened `{ phase: "confirm" }` on the same half-condition, so the confirmation
   described commits the push could never deliver.
3. There were **two** Enter paths for that confirmation. GitView's `useInput` handled Enter by calling
   the push directly, and `PushModal`'s own `useInput` handled Enter too. Ink leaves both hooks mounted
   while the modal is open, so one Enter could reach two dispatchers, and the direct path never consulted
   any gate on its way to `git push`.
4. Nothing in the view named the remedy, so the operator's only hint was git's own refusal text.

No invariant stopped the half-condition because nothing pinned the footer text or the key handler — the
push key had never been driven from a test.

## Solution

The affordance and the keystroke now read the same two numbers the status line already shows, and one
guarded path owns the dispatch.

- One conditional push slot replaces the single hardcoded `"[P] push"`. Anything behind renders
  `tui.gitFooterPushBlocked` naming the count; only a branch with nothing behind advertises `[P] push`; a
  branch with nothing ahead renders nothing. `tui.gitFooterHints` keeps its `{{push}}` interpolation
  point, so the slot's position is unchanged in every locale.
- The `P` handler branches on the behind count: behind means the new `PushBlockedNotice` opens, clean
  means the existing confirmation opens.
- Enter in the blocked state dispatches nothing, by construction, because the blocked state owns no push
  path at all. Esc dismisses.
- `runPush` is the only `data.git.push` call site in `app.tsx`. The GitView Enter handler now routes
  through `PushModal`'s existing `onConfirm`, so the confirmation has exactly one dispatcher instead of
  two, and Enter cannot reach the push from two mounted `useInput` hooks.
- `runPush` re-reads the behind count at the moment of dispatch and returns early if the branch moved
  behind while the confirmation sat open. It reads the ref, so this belt adds no fetch and the notice's
  hedge never has to claim more than "as of the last fetch".
- `PushBlockedNotice` names the count, states that it is as of the last fetch, and shows the literal
  `git pull --rebase` as the remedy.

New copy is `tui.gitFooterPushBlocked`, `tui.gitPushBlockedTitle_one` / `_other` and
`tui.gitPushBlockedRemedy`, registered in all seven `packages/i18n/locales/*/cli.json` catalogs by hand —
`pnpm i18n:extract` scans `packages/dashboard/app` only, so running it would have erased the seven
`tui.git*` keys that predate it.

### A second, pre-existing defect the tests uncovered

The confirmation box could not paint at all. Pressing P on a branch with local commits threw
`TypeError: Expected `columns` to be a finite number, got NaN` out of yoga's layout pass and froze the
frame. `PushModal` was an auto-width `position="absolute"` overlay, so yoga measured it against an
undefined available width and ink forwards that NaN to `cli-truncate` for every `wrap="truncate"`
descendant — the commit-subject row. Measured three ways in the real view: the same fixture with
`commits: []` renders, the subject rendered as plain `Text` renders, the subject wrapped in a `Box` with
a width renders; only the truncate-inside-auto-width combination throws. It is the production shape too,
not a harness artifact. `pushOverlayWidth(cols)` now bounds both push overlays the way the Board "New
Task" modal bounds itself. Any new absolutely-positioned overlay in this TUI must carry an explicit
width for the same reason.

## Regression coverage

`packages/cli/src/commands/dashboard-tui/__tests__/app.test.tsx` drives the real rendered view through
ink's stdin against a `git.getStatus()` fixture, because the invariant is about what the terminal shows
and what a keystroke dispatches — a helper returning `false` would have proved none of it. Eight cases
cover: the blocked footer carrying no `[P] push` plus the notice naming count, hedge and remedy; both
plural leaves with the wrong leaf asserted absent; the working push still painting its commit rows and
dispatching exactly once; a confirmation left open while the measurement moves behind being refused by
the dispatch-time belt; the empty and zero states; and the blocked slot at 200x50 and 60x30.

The tests are known-red against the shipped code: reverting only the affordance gate turns 6 of the 8
cases red, and reverting the whole file turns 10 red. Each blocked-state case waits on the state chip
the untouched status line renders (`↓3`, `↓1`, or the branch name) before reading the push slot, so the
frame provably holds a loaded measurement and a regression fails with an assertion diff rather than a
timeout. Waiting on a footer hint instead would have raced the async status, because the footer paints
while `git.getStatus()` is still in flight.

## Prevention

- A push affordance may only be advertised from the same ahead/behind state the view already renders. If
  a count is on screen, the affordance that depends on it must read it.
- One dispatcher per keystroke. While an overlay is open, assume the parent view's `useInput` is still
  mounted and receiving the same keys; route the parent handler through the overlay's own callback
  instead of duplicating the action.
- An affordance with no test that presses its key has no invariant. Drive it through stdin, not through
  the helper it calls.
- Absolutely-positioned ink overlays need an explicit width before they may contain truncated text.
