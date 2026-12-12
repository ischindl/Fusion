/**
 * RUFU-081 combined `/metrics` observability surface.
 *
 * Single import point for the Prometheus-text serializer and the runtime /
 * domain samplers that feed the dashboard `/metrics` endpoint. The orchestrator
 * ({@link createMetricsSampler}) is what `server.ts` mounts; the lower-level
 * modules are re-exported for tests and future samplers.
 */
export { serializeMetrics } from "./prometheus-text.js";
export type { MetricSample, MetricFamily, MetricsSnapshot } from "./prometheus-text.js";

export { createMetricsSampler } from "./sampler.js";
export type { MetricsSampler, MetricsSamplerInit } from "./sampler.js";

export {
  createRuntimeSampler,
  createRequestLatencyMiddleware,
  recordRequest,
  defaultPsProbe,
  REQUEST_LATENCY_RING_CAP,
  DEFAULT_LATENCY_BUCKETS_MS,
} from "./runtime-sampler.js";
export type {
  RuntimeSampler,
  RuntimeSamplerInit,
  LatencyRecorderState,
  SpawnCounts,
  ProcessLike,
  PsProbe,
} from "./runtime-sampler.js";

export {
  createRetentionSampler,
  RETENTION_TICK_MS,
  DEFAULT_HEAP_PRESSURE_RATIO,
  DEFAULT_CEILING_STREAK_THRESHOLD,
  DEFAULT_PRESSURE_COOLDOWN_MS,
  DEFAULT_RETENTION_OP_BUCKETS_MS,
} from "./retention-sampler.js";
export type {
  RetentionSampler,
  RetentionSamplerInit,
  RetentionSamplerState,
  RetentionPressureSignal,
  RetentionPressureReason,
} from "./retention-sampler.js";

export {
  createDomainSampler,
  defaultPgStatsReader,
  defaultPoolStatsReader,
  resolveProjectPopulation,
  REGISTRY_CENSUS_BOUND_MS,
  STRANDED_REVIEWER_RUN_BUCKETS,
  STRANDED_REVIEWER_RUN_MAX_LABEL,
  strandedReviewerRunBucketOf,
} from "./domain-sampler.js";
export type { StrandedReviewerRunBucket } from "./domain-sampler.js";

export {
  createServedProjectStoreRegistry,
  createDashboardDomainRegistry,
  createRegisteredProjectIdReader,
  type ServedProjectStore,
  type ServedProjectStoreRegistryInit,
  type ServedProjectEngineManager,
  type DashboardDomainRegistryDeps,
  type DefaultProjectIdResolver,
  type RegisteredProjectIdReader,
  type RegisteredProjectLister,
  type RegisteredProjectRow,
} from "./served-project-stores.js";

export type {
  DomainSampler,
  DomainSamplerInit,
  DomainSamplerState,
  PgStats,
  PgStatsReader,
  PoolBackendRow,
  PoolOccupancySample,
  PoolStatsReader,
} from "./domain-sampler.js";