/**
 * FNXC:CodeOrganization 2026-07-22-17:00:
 * Domain barrel for core/db.
 */
export * from "./archive-db.js";
/*
FNXC:ForkedProductLine 2026-11-21-23:20 (RUFU-564):
Upstream's archive worktree-disposer DI seam, back with the archived lane. Core owns archive ordering
but cannot import the engine's worktree backend, so archive disposal stays a store-keyed registration.
*/
export * from "./archive-worktree-disposer.js";
export * from "./db.js";
export * from "./db-helpers.js";
export * from "./legacy-adoption.js";
export * from "./postgres-errors.js";
export * from "./sqlite-adapter.js";
export * from "./sqlite-validation.js";
