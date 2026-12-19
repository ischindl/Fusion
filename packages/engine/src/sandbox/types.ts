export interface SandboxFallbackEvent {
  fromBackendId: SandboxCapabilities["id"];
  toBackendId: SandboxCapabilities["id"];
  reason: string;
}

export interface SandboxPolicy {
  allowNetwork: boolean;
  /** @future Backends with filesystem isolation will enforce this. */
  allowedReadPaths?: string[];
  /** @future Backends with filesystem isolation will enforce this. */
  allowedWritePaths?: string[];
  env?: NodeJS.ProcessEnv;
  onFallback?: (event: SandboxFallbackEvent) => void;
}

export interface SandboxRunOptions {
  cwd: string;
  timeoutMs: number;
  maxBuffer: number;
  shell?: string | boolean;
  env?: NodeJS.ProcessEnv;
  encoding?: BufferEncoding;
  signal?: AbortSignal;
  /**
   * FNXC:VerificationLeg 2026-12-18-19:44:
   * Mirrors SandboxRunStreamingOptions.onSpawn (RUFU-1048): the non-streaming run path reports the
   * spawned child pid through the same best-effort hook so both native superviseSpawn sites feed the
   * verification-leg record identically.
   */
  onSpawn?: (pid: number) => void;
}

export interface SandboxRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  bufferExceeded: boolean;
  spawnError?: Error;
}

export interface SandboxRunStreamingOptions {
  cwd: string;
  timeout: number;
  maxBuffer: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /**
   * FNXC:VerificationLiveness 2026-11-25-00:39 (RUFU-936):
   * Optional per-chunk liveness hook for long-running streamed commands. The stuck detector's
   * `taskStuckTimeoutMs` (default 600 s) is shorter than a workspace-scoped verification budget
   * (900 s default, 1 800 s hard cap), so a command that runs quietly for ten minutes killed its own
   * agent session with `reason=inactivity` while its subprocess was alive: the tool lane's only
   * heartbeat source on this path was a single call made before the stream started.
   * Contract: invoke once per stdout/stderr chunk, before any buffer-overflow short-circuit, so a
   * loud command refreshes liveness chunk by chunk. Optional and best-effort — a backend that never
   * calls it is still covered by the caller's quiet-interval heartbeat, which is why the invariant
   * stays backend-agnostic. Accumulation, `maxBuffer`, timeout, and abort behavior must not change.
   */
  onActivity?: () => void;
  /**
   * FNXC:VerificationLeg 2026-12-18-19:44:
   * RUFU-1048: optional child-pid capture, invoked once immediately after the spawn produces a child,
   * before any output is read. The verification-leg claim uses it to record the REAL child pid in the
   * durable leg record, so a reclaim pass can probe the actual process instead of the engine. Optional
   * and best-effort: a backend that never calls it leaves the in-process claim (enginePid) as the
   * authority, and "no pid" must never be read as "not live".
   */
  onSpawn?: (pid: number) => void;
}

export type SandboxStreamingResult =
  | { outcome: "success"; stdout: string; stderr: string; bufferOverflow: boolean }
  | { outcome: "non-zero-exit"; stdout: string; stderr: string; exitCode: number | null; signal: NodeJS.Signals | null }
  | { outcome: "timeout"; stdout: string; stderr: string; timeoutMs: number }
  | { outcome: "aborted"; stdout: string; stderr: string; phase: "pre-start" | "mid-flight" }
  | { outcome: "spawn-error"; error: Error; stdout: string; stderr: string };

export interface SandboxCapabilities {
  id: "native" | "sandbox-exec" | "bubblewrap" | "firejail" | "docker" | "podman" | "custom";
  supportsNetworkPolicy: boolean;
  supportsFilesystemPolicy: boolean;
  supportsStreaming: boolean;
  platform: NodeJS.Platform[] | "any";
}

export interface SandboxWrappedCommand {
  command: string;
  args: string[];
}

export interface SandboxBackend {
  /** Hot-path capability descriptor for backend selection/routing. */
  capabilities(): SandboxCapabilities;
  /** Prepare backend state for a policy. Must be idempotent. */
  prepare(policy: SandboxPolicy): Promise<void>;
  /** Execute a command in the backend's environment. */
  run(command: string, options: SandboxRunOptions): Promise<SandboxRunResult>;
  /**
   * Return an argv wrapper when the backend can synchronously contain a shell
   * command. Native backends return null; this seam lets task tools preserve
   * their existing spawn ownership while opting into an isolating backend.
   */
  wrapCommand?(command: string, options: Pick<SandboxRunOptions, "cwd" | "env">): SandboxWrappedCommand | null;
  /**
   * Execute a spawn-shaped streaming command path.
   * Implementations must not throw for command-level outcomes (abort/timeout/non-zero);
   * return a structured result instead.
   */
  runStreaming(command: string, options: SandboxRunStreamingOptions): Promise<SandboxStreamingResult>;
  /** Best-effort cleanup hook for backend-owned resources. */
  dispose(): Promise<void>;
}
