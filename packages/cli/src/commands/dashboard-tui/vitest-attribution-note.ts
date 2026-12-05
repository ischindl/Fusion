import type { VitestAttributionState } from "@fusion/core";

/*
FNXC:VitestKillScopeAttribution 2026-12-04-01:39 (RUFU-1136):
The TUI has TWO paths that SIGKILL vitest: the `[k]` shortcut in the Utilities handler and the
memory-pressure guard inside `sampleSystemStats()`. Both inherit RUFU-760's fail-open direction, so on a
host with no readable process table (macOS, a restricted container, Windows' early return) the set they
signal is every vitest process on the machine, and where the project's checkout cannot be resolved the
scan deliberately ran machine-wide. Until this helper existed both lines printed a bare count —
"Killed 2 vitest processes: 4211, 4212" — which reads identically whether those were this project's two
workers or every run on the host including another checkout's. That is the same "two states that render
the same" shape RUFU-760 exists to remove, and it is worse on the auto-kill path: nobody pressed a key,
nobody is watching, and the log line is the only account the operator ever gets.

The sentence therefore lives HERE, at module scope and pure, and both controller call sites share it so
the two lines cannot word the same fact differently. Three rules this file encodes:

1. `attributed` returns `null` — no clause. Emitting a reassurance sentence would put a second
   statement of the guarantee where the absence of a warning already states it.
2. The wording describes the SCOPE of the set, never the act of killing, because the `[k]` handler also
   calls this on its `No vitest processes found.` branch. "this signalled every vitest process on the
   machine" would be a false claim when nothing was signalled; "this set covers every vitest process"
   is true on both branches, and a press always states the scope it used.
3. An unrecognized or absent state reports the degraded end of the vocabulary. `classifyVitestAttribution`
   is total, so an unknown value can only arrive from a hand-built or future-shaped object, and treating
   that as "attributed" would advertise a cross-project isolation guarantee nobody measured — the rule
   the Command Center applies to an absent payload field, applied here.

Plain language is deliberate: "not only this project's" is what makes an operator reconsider the
auto-kill threshold, where "proc table" alone would not. It is kept because the existing lines assert it.
*/

/** The four known states plus the shapes that are not a state at all. */
export type VitestAttributionNoteInput = VitestAttributionState | null | undefined;

/**
 * The clause naming the scope a vitest kill covered, or `null` when no clause is warranted.
 *
 * @param state the attribution state of the exact set that was considered, from `classifyVitestAttribution`
 * @param unattributedCount candidates whose working directory could not be read and which therefore
 *   stayed killable by design; only `partial` puts the number in its sentence.
 */
export function formatVitestAttributionNote(
  state: VitestAttributionNoteInput,
  unattributedCount = 0,
): string | null {
  switch (state) {
    case "attributed":
      return null;
    case "partial": {
      const subject = unattributedCount === 1 ? "1 candidate had" : `${unattributedCount} candidates had`;
      const possessive = unattributedCount === 1 ? "its owner" : "their owner";
      return ` — partially scoped: ${subject} no readable working directory, so ${possessive} is unknown and an unknown owner stays killable`;
    }
    case "unavailable":
      /*
    FNXC:VitestKillScopeAttribution 2026-12-05-01:29 (RUFU-1136):
    Review N2: this arm also carries Windows' early return, where `pgrep`/`ps` do not exist so the set is
    EMPTY, and "covers every vitest process on the machine" was a false sentence on exactly the host that
    shows no count. "every vitest process the probe can see" is true whether the probe saw two hundred of
    them (macOS, where the set really is the whole machine) or none at all (Windows), and it matches the
    wording the Command Center already uses for the same state. The warning stays a warning: nothing here
    softens the claim that no candidate was attributed.
    */
      return " — NOT scoped to this project: this host exposes no readable process table, so nothing here could be attributed to a checkout and this set covers every vitest process the probe can see, not only this project's";
    case "unscoped":
      return " — NOT scoped to this project: this project's checkout could not be resolved, so this set covers every vitest process on the machine, not only this project's";
    default:
      return " — scope UNKNOWN: no attribution state was reported for this set, so it must be treated as every vitest process on the machine, not only this project's";
  }
}
