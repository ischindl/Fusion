/**
 * FNXC:PlannerOversight 2026-07-13-22:50:
 * Session-advisor runtime control plane (OMP AdvisorRuntime parity).
 * Queues transcript deltas from the executor log stream, drains them through
 * an injected advisor agent (or fake in tests), and routes accepted notes
 * back via the host. Never throws out of public methods; advisor failures
 * retry up to 3 times then drop backlog so the executor is never stalled.
 *
 * v1 does not block the executor on advisor catch-up (syncBacklog default
 * off). The waitForCatchup API is present for a future setting.
 */

import { createLogger, type Logger } from "../logger.js";
import { agentLogRowCreditsTaskLane } from "@fusion/core";
import { formatOverseerSessionDelta, type OverseerLogEntry } from "./overseer-session-delta.js";

const runtimeLog = createLogger("overseer-advisor-runtime");

/** Minimal advisor agent the runtime drives — satisfied by a real session or a test fake. */
export interface OverseerAdvisorAgent {
  prompt(input: string): Promise<void>;
  abort?(reason?: unknown): void;
  reset?(): void;
}

export interface OverseerAdvisorRuntimeHost {
  /** Surface one accepted advice note to the executor (after emission guard). */
  enqueueAdvice(note: string, severity?: "nit" | "concern" | "blocker"): void | Promise<void>;
  /** Clear per-update emission-guard budget before each prompt cycle. */
  beginAdvisorUpdate?(): void;
  onTurnError?(error: unknown): void | Promise<void>;
  notifyFailure?(error: unknown): void;
}

interface PendingDelta {
  text: string;
  turns: number;
}

export interface OverseerAdvisorRuntimeOptions {
  agent: OverseerAdvisorAgent;
  host: OverseerAdvisorRuntimeHost;
  retryDelayMs?: number;
  logger?: Logger;
  /** Injectable sleep for tests (defaults to real setTimeout). */
  sleep?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/*
FNXC:AgentLogLaneAttribution 2026-12-05-23:55 (RUFU-215):
ONE rule, applied at every entry point of this runtime, because the runtime is the seam that OWNS the feed
cursor and it is fed from two independent producers: the poll-backed `feedSessionAdvisorFromAgentLogs` and
the live `notifySessionAdvisorLogDelta` reached from the executor's `AgentLogger.onEntriesFlushed`. Filtering
above the runtime (at a producer or at the service fan-out) leaves `#latestEntries` holding rows the cursor
claims to have consumed, so the next `#renderDelta` either clamps and silently re-primes or skips real rows.

The rule: a row whose persisted `lane` is `heartbeat` credits no session of this card, so it neither enters
`#latestEntries` nor `#pending`, nor advances `#lastCount`, nor renders into the delta the planner-oversight
prompt is built from. An UNATTRIBUTED row (every row written before attribution existed) is kept exactly as
today — {@link agentLogRowCreditsTaskLane} clause 3 — so no legacy transcript loses advisor coverage.

The observable consequence this closes: an idle heartbeat ticking between two polls used to (a) replace the
card's session output with the poll's own meta-reasoning, labelled by `entry.agent` as if it were the lane's
work, and (b) consume both cursors past the card's real rows so those rows were never rendered at all — and
this advisor's output is the input to FN-7512/FN-7513 steering, retry, and confirmation decisions.
*/
function laneEligibleEntries(entries: ReadonlyArray<OverseerLogEntry>): OverseerLogEntry[] {
  const eligible: OverseerLogEntry[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (!agentLogRowCreditsTaskLane(entry)) continue;
    eligible.push(entry);
  }
  return eligible;
}

/**
 * FNXC:PlannerOversight 2026-07-13-22:50:
 * Per-task session advisor drain loop. Cursor tracks how many LANE-ELIGIBLE log entries have been
 * rendered (see {@link laneEligibleEntries}: a heartbeat row is never counted); seedTo jumps the cursor when
 * advising enables mid-task.
 */
export class OverseerAdvisorRuntime {
  #agent: OverseerAdvisorAgent;
  #host: OverseerAdvisorRuntimeHost;
  #retryDelayMs: number;
  #logger: Logger;
  #sleep: (ms: number) => Promise<void>;

  #lastCount = 0;
  #pending: PendingDelta[] = [];
  #busy = false;
  #backlog = 0;
  #consecutiveFailures = 0;
  #failureNotified = false;
  #latestEntries: OverseerLogEntry[] = [];
  #epoch = 0;
  disposed = false;

  constructor(options: OverseerAdvisorRuntimeOptions) {
    this.#agent = options.agent;
    this.#host = options.host;
    this.#retryDelayMs = options.retryDelayMs ?? 1000;
    this.#logger = options.logger ?? runtimeLog;
    this.#sleep = options.sleep ?? defaultSleep;
  }

  get backlog(): number {
    return this.#backlog;
  }

  get lastCount(): number {
    return this.#lastCount;
  }

  /**
   * Notify that the executor log grew. Pass the full entry list (or a
   * snapshot); only entries after the internal cursor are rendered.
   *
   * FNXC:AgentLogLaneAttribution 2026-12-05-23:55 (RUFU-215): the snapshot is normalized to lane-eligible
   * rows BEFORE it is stored, so `#latestEntries` and `#lastCount` measure ONE population — the parity
   * `seedTo()` relies on. A snapshot of heartbeat rows renders nothing and moves nothing.
   */
  onLogSnapshot(entries: ReadonlyArray<OverseerLogEntry>): void {
    if (this.disposed) return;
    try {
      this.#latestEntries = laneEligibleEntries(entries);
      const render = this.#renderDelta(this.#latestEntries);
      if (render) {
        this.#pending.push({ text: render, turns: 1 });
        this.#backlog++;
        void this.#drain();
      }
    } catch (err) {
      this.#logger.warn(`onLogSnapshot failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Append-only convenience: notify with only the new entries since last call
   * when the host cannot provide a full list. Advances the cursor by the
   * number of entries provided.
   *
   * FNXC:AgentLogLaneAttribution 2026-12-05-23:55 (RUFU-215):
   * The existing stamp below — "Advance cursor even when render is null (all filtered) so we don't
   * reprocess" — is correct but was measured over EVERY row handed in, which is how a heartbeat burst
   * consumed the cursor past the card's own work. Refusal now happens BEFORE that stamp: a batch with
   * nothing lane-eligible in it returns here, so `#lastCount`, `#latestEntries`, `#pending`, and `backlog`
   * all stay where they were and the next task-work row still renders exactly once.
   */
  onLogDelta(newEntries: ReadonlyArray<OverseerLogEntry>): void {
    if (this.disposed) return;
    try {
      if (!newEntries || newEntries.length === 0) return;
      const eligible = laneEligibleEntries(newEntries);
      if (eligible.length === 0) return;
      this.#latestEntries = this.#latestEntries.concat(eligible);
      const render = formatOverseerSessionDelta(eligible);
      // Advance cursor even when render is null (all filtered) so we don't reprocess.
      this.#lastCount = this.#latestEntries.length;
      if (render) {
        this.#pending.push({ text: render, turns: 1 });
        this.#backlog++;
        void this.#drain();
      }
    } catch (err) {
      this.#logger.warn(`onLogDelta failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Seed the cursor to the current transcript length when advising is enabled
   * mid-session — avoid replaying the entire history on the first update.
   *
   * FNXC:AgentLogLaneAttribution 2026-12-05-23:55 (RUFU-215): callers seed from a lane-excluded log count
   * (`getAgentLogCount(taskId, { excludeLane: "heartbeat" })`), which is now the SAME population `#lastCount`
   * measures, so a mid-task enable neither replays history nor skips live rows.
   */
  seedTo(count: number): void {
    this.#lastCount = Math.max(0, count);
    this.#pending = [];
    this.#backlog = 0;
    this.#consecutiveFailures = 0;
    this.#failureNotified = false;
  }

  /**
   * Re-prime after history rewrite (session switch, compaction, worktree rebind).
   */
  reset(): void {
    this.#epoch++;
    this.#lastCount = 0;
    this.#pending = [];
    this.#backlog = 0;
    this.#consecutiveFailures = 0;
    this.#failureNotified = false;
    try {
      this.#agent.reset?.();
    } catch {
      /* ignore */
    }
    try {
      this.#agent.abort?.("advisor reset");
    } catch {
      /* ignore */
    }
  }

  dispose(): void {
    this.disposed = true;
    this.#epoch++;
    this.#pending = [];
    this.#backlog = 0;
    this.#consecutiveFailures = 0;
    this.#failureNotified = false;
    try {
      this.#agent.abort?.("advisor disposed");
    } catch {
      /* ignore */
    }
  }

  #renderDelta(all: ReadonlyArray<OverseerLogEntry>): string | null {
    // Normalized here too so the clamp and the slice below compare one population to `#lastCount`.
    const eligible = laneEligibleEntries(all);
    if (eligible.length < this.#lastCount) {
      this.#lastCount = eligible.length;
      return null;
    }
    const delta = eligible.slice(this.#lastCount);
    this.#lastCount = eligible.length;
    if (delta.length === 0) return null;
    return formatOverseerSessionDelta(delta);
  }

  async #drain(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      while (!this.disposed && this.#pending.length > 0) {
        const popped = this.#pending.splice(0);
        const epoch = this.#epoch;
        const batch = popped.map((b) => b.text).join("\n\n");
        const turnsCovered = popped.reduce((sum, b) => sum + b.turns, 0);
        if (!batch.trim()) {
          this.#backlog = Math.max(0, this.#backlog - turnsCovered);
          continue;
        }

        let success = false;
        try {
          this.#host.beginAdvisorUpdate?.();
          await this.#agent.prompt(batch);
          success = true;
          this.#consecutiveFailures = 0;
          this.#failureNotified = false;
        } catch (err) {
          if (this.#epoch !== epoch) continue;
          this.#logger.warn(`advisor turn failed: ${err instanceof Error ? err.message : String(err)}`);
          try {
            await this.#host.onTurnError?.(err);
          } catch {
            /* ignore */
          }
          if (this.#epoch !== epoch) continue;
          this.#consecutiveFailures++;
          if (this.#consecutiveFailures >= 3) {
            this.#logger.warn("advisor failed consecutively 3 times; dropping backlog");
            if (!this.#failureNotified) {
              this.#failureNotified = true;
              try {
                this.#host.notifyFailure?.(err);
              } catch {
                /* ignore */
              }
            }
            this.#consecutiveFailures = 0;
            // FNXC:PlannerOversight 2026-07-14-14:00: CodeRabbit — allow a *new* 3-failure streak to notify again after this drop is handled (do not latch forever until a success).
            this.#failureNotified = false;
            success = true; // treat as handled drop
          } else {
            this.#pending.unshift({ text: batch, turns: turnsCovered });
            await this.#sleep(this.#retryDelayMs);
          }
        }

        if (success && this.#epoch === epoch) {
          this.#backlog = Math.max(0, this.#backlog - turnsCovered);
        }
      }
    } finally {
      this.#busy = false;
    }
  }
}
