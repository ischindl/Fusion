import { describe, it, expect, beforeEach, afterEach, vi, beforeAll } from "vitest";
import { mkdir, rm, writeFile, unlink } from "node:fs/promises";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  getDefaultMemoryScaffold,
  ensureMemoryFile,
  ensureMemoryFileWithBackend,
  buildTriageMemoryInstructions,
  buildExecutionMemoryInstructions,
  buildReviewerMemoryInstructions,
  readProjectMemory,
  readProjectMemoryWithBackend,
  searchProjectMemory,
  getProjectMemory,
  resolveMemoryInstructionContext,
  buildProactiveMemoryCueBlock,
  isCanonicalLayeredMemoryPath,
  mergeMemoryFileLayerHits,
  searchesDurableMemoryFileLayer,
} from "../memory/project-memory.js";
import {
  registerMemoryBackend,
  resolveMemoryBackend,
  captureMemory,
  MemoryBackendError,
  type MemoryCaptureEvent,
} from "../memory/memory-backend.js";
import { StashMemoryBackend } from "../memory/memory-backend-stash.js";

describe("project-memory", () => {
  let testDir: string;
  let memoryPath: string;
  let legacyMemoryPath: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `kb-memory-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    memoryPath = join(testDir, ".fusion", "memory", "MEMORY.md");
    legacyMemoryPath = join(testDir, ".fusion", "memory.md");
    // Create the test directory but not the .fusion subdirectory
    // Individual tests can create .fusion as needed
    await mkdir(testDir, { recursive: true });
  });

  afterEach(async () => {
    // Clean up entire test directory
    rmSync(testDir, { recursive: true, force: true });
  });

  // ── Default Scaffold ──────────────────────────────────────────────

  describe("getDefaultMemoryScaffold", () => {
    it("returns non-empty markdown content", () => {
      const scaffold = getDefaultMemoryScaffold();
      expect(scaffold.length).toBeGreaterThan(0);
    });

    it("contains expected section headings", () => {
      const scaffold = getDefaultMemoryScaffold();
      expect(scaffold).toContain("## Architecture");
      expect(scaffold).toContain("## Conventions");
      expect(scaffold).toContain("## Pitfalls");
      expect(scaffold).toContain("## Context");
    });

    it("starts with a top-level heading", () => {
      const scaffold = getDefaultMemoryScaffold();
      expect(scaffold).toMatch(/^# Project Memory/);
    });
  });

  describe("buildReviewerMemoryInstructions", () => {
    it("injects full steering for its readable backend and honors inclusion mode", () => {
      expect(buildReviewerMemoryInstructions(testDir, { memoryBackendType: "qmd" })).toContain("query memory before re-reading");
      expect(buildReviewerMemoryInstructions(testDir, { memoryBackendType: "qmd" }, undefined, "index")).toContain("Memory-first:");
      expect(buildReviewerMemoryInstructions(testDir, { memoryBackendType: "qmd" }, undefined, "off")).not.toContain("query memory before re-reading");
    });

    it("gives reviewers read-only project memory guidance", () => {
      const instructions = buildReviewerMemoryInstructions(testDir, { memoryBackendType: "qmd" });

      expect(instructions).toContain("## Project Memory");
      expect(instructions).toContain("memory_search");
      expect(instructions).toContain("memory_get");
      expect(instructions).toContain("review evidence");
      expect(instructions).toContain("Do not update memory during review");
    });

    it("omits reviewer memory guidance when memory is disabled", () => {
      expect(buildReviewerMemoryInstructions(testDir, { memoryEnabled: false })).toBe("");
    });
  });

  // ── ensureMemoryFile ──────────────────────────────────────────────

  describe("ensureMemoryFile", () => {
    it("creates the memory file when it does not exist", async () => {
      const created = await ensureMemoryFile(testDir);
      expect(created).toBe(true);
      expect(existsSync(memoryPath)).toBe(true);
    });

    it("writes the long-term scaffold content", async () => {
      await ensureMemoryFile(testDir);
      const content = await readProjectMemory(testDir);
      expect(content).toContain("# Project Memory");
      expect(content).toContain("## Decisions");
      expect(content).toContain("## Conventions");
    });

    it("creates long-term memory scaffold even when legacy memory.md exists", async () => {
      await mkdir(join(testDir, ".fusion"), { recursive: true });
      await writeFile(legacyMemoryPath, "# Legacy Memory\n\nPreserve me", "utf-8");

      const created = await ensureMemoryFile(testDir);

      expect(created).toBe(true);
      expect(existsSync(memoryPath)).toBe(true);
      const content = await readProjectMemory(testDir);
      expect(content).toContain("# Project Memory");
      expect(content).toContain("## Decisions");
    });

    it("creates the .fusion directory if missing", async () => {
      expect(existsSync(join(testDir, ".fusion"))).toBe(false);
      await ensureMemoryFile(testDir);
      expect(existsSync(join(testDir, ".fusion"))).toBe(true);
    });

    it("does not overwrite existing content", async () => {
      // Create initial file
      await ensureMemoryFile(testDir);

      // Manually edit the content
      const { writeFile } = await import("node:fs/promises");
      const customContent = "# Custom Memory\n\nMy custom content";
      await writeFile(memoryPath, customContent, "utf-8");

      // Ensure again — should NOT overwrite
      const created = await ensureMemoryFile(testDir);
      expect(created).toBe(false);

      const content = await readProjectMemory(testDir);
      expect(content).toBe(customContent);
    });

    it("returns false when file already exists with scaffold", async () => {
      await ensureMemoryFile(testDir);
      const created = await ensureMemoryFile(testDir);
      expect(created).toBe(false);
    });

    it("is idempotent — multiple calls produce same result", async () => {
      await ensureMemoryFile(testDir);
      await ensureMemoryFile(testDir);
      await ensureMemoryFile(testDir);

      const content = await readProjectMemory(testDir);
      expect(content).toContain("# Project Memory");
      expect(content).toContain("## Decisions");
    });
  });

  // ── readProjectMemory ─────────────────────────────────────────────

  describe("readProjectMemory", () => {
    it("returns empty string when file does not exist", async () => {
      const content = await readProjectMemory(testDir);
      expect(content).toBe("");
    });

    it("returns file content when file exists", async () => {
      await ensureMemoryFile(testDir);
      const content = await readProjectMemory(testDir);
      expect(content).toContain("# Project Memory");
    });

    it("returns empty content when only the legacy memory file exists", async () => {
      await mkdir(join(testDir, ".fusion"), { recursive: true });
      await writeFile(legacyMemoryPath, "legacy content", "utf-8");

      const content = await readProjectMemory(testDir);
      expect(content).toBe("");
    });

    it("reads only from .fusion/memory/MEMORY.md, ignoring legacy path", async () => {
      await mkdir(join(testDir, ".fusion"), { recursive: true });
      const legacyContent = "# Legacy Content\n\nOld stuff";
      await writeFile(legacyMemoryPath, legacyContent, "utf-8");

      await mkdir(join(testDir, ".fusion", "memory"), { recursive: true });
      const newContent = "# New Content\n\nNew stuff";
      await writeFile(memoryPath, newContent, "utf-8");

      const content = await readProjectMemory(testDir);
      expect(content).toBe(newContent);
    });
  });

  // ── buildTriageMemoryInstructions ─────────────────────────────────

  describe("buildTriageMemoryInstructions", () => {
    it("returns non-empty string", () => {
      const instructions = buildTriageMemoryInstructions(testDir);
      expect(instructions.length).toBeGreaterThan(0);
    });

    it("does not inject a raw memory file path by default", () => {
      const instructions = buildTriageMemoryInstructions(testDir);
      expect(instructions).not.toContain(".fusion/memory/MEMORY.md");
    });

    it("instructs agent to search memory first", () => {
      const instructions = buildTriageMemoryInstructions(testDir);
      expect(instructions).toContain("memory_search");
      expect(instructions).toContain("memory_get");
    });

    it("instructs agent to incorporate learnings", () => {
      const instructions = buildTriageMemoryInstructions(testDir);
      expect(instructions).toMatch(/incorporate.*learning|reference.*pattern/i);
    });
  });

  // ── buildExecutionMemoryInstructions ──────────────────────────────

  describe("buildExecutionMemoryInstructions", () => {
    it("returns non-empty string", () => {
      const instructions = buildExecutionMemoryInstructions(testDir);
      expect(instructions.length).toBeGreaterThan(0);
    });

    it("does not inject a raw memory file path by default", () => {
      const instructions = buildExecutionMemoryInstructions(testDir);
      expect(instructions).not.toContain(".fusion/memory/MEMORY.md");
    });

    it("instructs agent to search memory at start", () => {
      const instructions = buildExecutionMemoryInstructions(testDir);
      expect(instructions).toMatch(/start of execution/i);
      expect(instructions).toContain("memory_search");
      expect(instructions).toContain("memory_get");
    });

    it("instructs agent to selectively write learnings at end", () => {
      const instructions = buildExecutionMemoryInstructions(testDir);
      expect(instructions).toMatch(/end of execution|before calling.*task_done/i);
      // Should mention selective/skip behavior, not just append
      expect(instructions).toMatch(/skip.*memory.*update|selectively|durable.*learnings/i);
    });

    it("instructs agent to skip when nothing durable was learned", () => {
      const instructions = buildExecutionMemoryInstructions(testDir);
      // Should explicitly allow skipping when nothing durable was learned
      expect(instructions).toMatch(/skip.*memory.*update|nothing durable|if nothing/i);
    });

    it("instructs agent to avoid task-specific trivia", () => {
      const instructions = buildExecutionMemoryInstructions(testDir);
      // Should explicitly forbid task-specific trivia
      expect(instructions).toMatch(/avoid.*trivia|task-specific.*trivia|per-task.*log|changelog/i);
    });

    it("allows editing/consolidating existing entries", () => {
      const instructions = buildExecutionMemoryInstructions(testDir);
      // Should allow consolidation/editing, not forbid it
      expect(instructions).toMatch(/consolidate|update.*refine.*existing|edit.*existing/i);
    });

    it("includes explicit agent-vs-project memory scope guidance", () => {
      const instructions = buildExecutionMemoryInstructions(testDir, { memoryBackendType: "file" });
      expect(instructions).toContain('fn_memory_append(scope="agent")');
      expect(instructions).toContain('fn_memory_append(scope="project")');
      expect(instructions).toMatch(/private\/ephemeral|private operating context/i);
    });

    it("includes layer guidance for long-term vs daily memory", () => {
      const instructions = buildExecutionMemoryInstructions(testDir, { memoryBackendType: "qmd" });
      expect(instructions).toContain('layer="long-term"');
      expect(instructions).toContain('layer="daily"');
    });

    it("keeps qmd default path-agnostic", () => {
      const instructions = buildExecutionMemoryInstructions(testDir);
      expect(instructions).not.toContain("`.fusion/memory/MEMORY.md`");
    });
  });

  // ── ensureMemoryFileWithBackend ─────────────────────────────────────

  describe("ensureMemoryFileWithBackend", () => {
    it("creates memory file with default backend when memory does not exist", async () => {
      // Ensure clean state - create .fusion dir if needed
      await mkdir(join(testDir, ".fusion"), { recursive: true });
      if (existsSync(memoryPath)) await unlink(memoryPath);
      expect(existsSync(memoryPath)).toBe(false);

      const created = await ensureMemoryFileWithBackend(testDir);

      expect(created).toBe(true);
      expect(existsSync(memoryPath)).toBe(true);
      const content = readFileSync(memoryPath, "utf-8");
      expect(content).toBe(getDefaultMemoryScaffold());
    });

    it("does not overwrite existing memory content", async () => {
      // Create initial file with custom content
      await ensureMemoryFile(testDir);
      const customContent = "# Custom Memory\n\nMy custom content";
      await writeFile(memoryPath, customContent, "utf-8");

      // Ensure again with backend - should NOT overwrite
      const created = await ensureMemoryFileWithBackend(testDir);
      expect(created).toBe(false);

      const content = readFileSync(memoryPath, "utf-8");
      expect(content).toBe(customContent);
    });

    it("initializes canonical long-term memory when only legacy file exists", async () => {
      await mkdir(join(testDir, ".fusion"), { recursive: true });
      await writeFile(legacyMemoryPath, "# Legacy\n\nUser content", "utf-8");

      const created = await ensureMemoryFileWithBackend(testDir);

      expect(created).toBe(true);
      expect(existsSync(memoryPath)).toBe(true);
      const content = readFileSync(memoryPath, "utf-8");
      expect(content).toBe(getDefaultMemoryScaffold());
    });

    it("returns false when file already exists", async () => {
      await ensureMemoryFile(testDir);
      const created = await ensureMemoryFileWithBackend(testDir);
      expect(created).toBe(false);
    });

    it("works with file backend type in settings", async () => {
      // Ensure clean state
      await mkdir(join(testDir, ".fusion"), { recursive: true });
      if (existsSync(memoryPath)) await unlink(memoryPath);

      const settings = { memoryBackendType: "file" };
      const created = await ensureMemoryFileWithBackend(testDir, settings);

      expect(created).toBe(true);
      expect(existsSync(memoryPath)).toBe(true);
      expect(readFileSync(memoryPath, "utf-8")).toBe(getDefaultMemoryScaffold());
    });

    it("does not throw for readonly backend (non-fatal bootstrap)", async () => {
      // Ensure .fusion dir exists but no memory file
      await mkdir(join(testDir, ".fusion"), { recursive: true });
      if (existsSync(memoryPath)) await unlink(memoryPath);

      const settings = { memoryBackendType: "readonly" };
      
      // Should not throw - readonly backend is non-fatal during bootstrap
      const result = await ensureMemoryFileWithBackend(testDir, settings);

      // Should return false since readonly can't write
      expect(result).toBe(false);
    });

    it("creates memory file with QMD backend when memory does not exist", async () => {
      // Ensure clean state
      await mkdir(join(testDir, ".fusion"), { recursive: true });
      if (existsSync(memoryPath)) await unlink(memoryPath);
      expect(existsSync(memoryPath)).toBe(false);

      const settings = { memoryBackendType: "qmd" };
      const created = await ensureMemoryFileWithBackend(testDir, settings);

      expect(created).toBe(true);
      expect(existsSync(memoryPath)).toBe(true);
      const content = readFileSync(memoryPath, "utf-8");
      expect(content).toBe(getDefaultMemoryScaffold());
    });

    it("QMD ensureMemoryFileWithBackend is idempotent and does not overwrite", async () => {
      // Create memory via QMD backend
      await mkdir(join(testDir, ".fusion"), { recursive: true });
      if (existsSync(memoryPath)) await unlink(memoryPath);

      const settings = { memoryBackendType: "qmd" };
      const firstCreated = await ensureMemoryFileWithBackend(testDir, settings);
      expect(firstCreated).toBe(true);

      // Manually edit the content
      const customContent = "# Custom Memory\n\nI edited this content";
      await writeFile(memoryPath, customContent, "utf-8");

      // Call ensure again - should NOT overwrite
      const secondCreated = await ensureMemoryFileWithBackend(testDir, settings);
      expect(secondCreated).toBe(false);

      // Content should still be the custom content
      const content = readFileSync(memoryPath, "utf-8");
      expect(content).toBe(customContent);
    });
  });

  // ── readProjectMemoryWithBackend ─────────────────────────────────────

  describe("readProjectMemoryWithBackend", () => {
    it("returns empty string when memory does not exist", async () => {
      // Ensure clean state
      await mkdir(join(testDir, ".fusion"), { recursive: true });
      if (existsSync(memoryPath)) await unlink(memoryPath);
      expect(existsSync(memoryPath)).toBe(false);

      const content = await readProjectMemoryWithBackend(testDir);
      expect(content).toBe("");
    });

    it("returns memory content when file exists", async () => {
      await ensureMemoryFile(testDir);
      const content = await readProjectMemoryWithBackend(testDir);
      expect(content).toContain("# Project Memory");
    });

    it("returns custom content when file has been edited", async () => {
      await ensureMemoryFile(testDir);
      const customContent = "# Custom Memory\n\nSome custom content";
      await writeFile(memoryPath, customContent, "utf-8");

      const content = await readProjectMemoryWithBackend(testDir);
      expect(content).toBe(customContent);
    });

    it("works with file backend type in settings", async () => {
      await ensureMemoryFile(testDir);
      const settings = { memoryBackendType: "file" };
      const content = await readProjectMemoryWithBackend(testDir, settings);
      expect(content).toContain("# Project Memory");
    });

    it("returns empty string for readonly backend", async () => {
      // Ensure clean state
      await mkdir(join(testDir, ".fusion"), { recursive: true });
      if (existsSync(memoryPath)) await unlink(memoryPath);

      const settings = { memoryBackendType: "readonly" };
      const content = await readProjectMemoryWithBackend(testDir, settings);
      // Readonly backend always returns empty content
      expect(content).toBe("");
    });

    it("returns empty string on read error (graceful degradation)", async () => {
      // Ensure clean state
      await mkdir(join(testDir, ".fusion"), { recursive: true });
      if (existsSync(memoryPath)) await unlink(memoryPath);

      const settings = { memoryBackendType: "nonexistent" };
      // Unknown backend should fall back gracefully
      const content = await readProjectMemoryWithBackend(testDir, settings);
      expect(content).toBe("");
    });

    it("returns memory content when using QMD backend", async () => {
      // Create the memory file directly (simulating prior creation)
      await mkdir(join(testDir, ".fusion", "memory"), { recursive: true });
      await writeFile(memoryPath, "# QMD Memory\n\nSome content", "utf-8");

      const settings = { memoryBackendType: "qmd" };
      const content = await readProjectMemoryWithBackend(testDir, settings);
      expect(content).toBe("# QMD Memory\n\nSome content");
    });
  });

  // ── Backend-aware bootstrap integration ─────────────────────────────

  describe("backend-aware bootstrap integration", () => {
    it("idempotent bootstrap preserves user edits regardless of backend", async () => {
      // Create file with default backend
      await ensureMemoryFile(testDir);
      
      // Edit the content
      const customContent = "# User Edit\n\nI modified this";
      await writeFile(memoryPath, customContent, "utf-8");

      // Bootstrap again with different backends - none should overwrite
      await ensureMemoryFileWithBackend(testDir, { memoryBackendType: "file" });
      expect(readFileSync(memoryPath, "utf-8")).toBe(customContent);

      // Readonly should also preserve (even though it can't write)
      await ensureMemoryFileWithBackend(testDir, { memoryBackendType: "readonly" });
      expect(readFileSync(memoryPath, "utf-8")).toBe(customContent);
    });

    it("backend selection is honored for new memory creation with file backend", async () => {
      // Ensure clean state
      await mkdir(join(testDir, ".fusion"), { recursive: true });
      if (existsSync(memoryPath)) await unlink(memoryPath);

      // Create with file backend - should work reliably
      const created = await ensureMemoryFileWithBackend(testDir, { memoryBackendType: "file" });
      expect(created).toBe(true);
      
      const content = readFileSync(memoryPath, "utf-8");
      expect(content).toBe(getDefaultMemoryScaffold());
    });
  });

  // ── resolveMemoryInstructionContext ─────────────────────────────────────

  describe("resolveMemoryInstructionContext", () => {
    it("returns qmd backend context by default", () => {
      const ctx = resolveMemoryInstructionContext();
      expect(ctx.backendType).toBe("qmd");
      /*
      FNXC:StashInstructionIdentity 2026-12-03-12:37 (RUFU-1314):
      This asserted "QMD (Quantized Memory Distillation)", a name the switch maintained for itself; the
      registered QmdMemoryBackend has always been named "QMD (qmd index/query integration)". The context
      now reports the backend's own name, so the old string is gone rather than being kept in sync by
      hand.
      */
      expect(ctx.backendName).toBe("QMD (qmd index/query integration)");
      expect(ctx.capabilities.readable).toBe(true);
      expect(ctx.capabilities.writable).toBe(true);
      expect(ctx.instructionPathHint).toBeNull();
    });

    it("returns file backend context when explicitly set", () => {
      const ctx = resolveMemoryInstructionContext({ memoryBackendType: "file" });
      expect(ctx.backendType).toBe("file");
      expect(ctx.instructionPathHint).toBe(".fusion/memory/MEMORY.md");
    });

    it("returns readonly backend context", () => {
      const ctx = resolveMemoryInstructionContext({ memoryBackendType: "readonly" });
      expect(ctx.backendType).toBe("readonly");
      expect(ctx.backendName).toBe("Read-Only");
      expect(ctx.capabilities.readable).toBe(true);
      expect(ctx.capabilities.writable).toBe(false);
      expect(ctx.instructionPathHint).toBeNull();
    });

    it("returns qmd backend context", () => {
      const ctx = resolveMemoryInstructionContext({ memoryBackendType: "qmd" });
      expect(ctx.backendType).toBe("qmd");
      expect(ctx.backendName).toBe("QMD (qmd index/query integration)");
      expect(ctx.capabilities.readable).toBe(true);
      expect(ctx.capabilities.writable).toBe(true);
      expect(ctx.instructionPathHint).toBeNull();
    });

    it("returns qmd backend for unknown backend type", () => {
      const ctx = resolveMemoryInstructionContext({ memoryBackendType: "unknown" });
      expect(ctx.backendType).toBe("qmd");
      expect(ctx.instructionPathHint).toBeNull();
    });

    /*
    FNXC:StashInstructionIdentity 2026-12-03-12:37 (RUFU-1314):
    `stash` had no arm in `resolveMemoryInstructionContext`, so a Stash project was told it ran QMD with
    no conflict resolution. The required invariant is wider than that one repro: the synchronous context
    must agree with the backend `resolveMemoryBackend` actually returns, for every type the resolver can
    resolve — including an unregistered type, whose honest answer IS the default backend.
    */
    it("resolves the real Stash identity for a Stash-backed project", () => {
      const ctx = resolveMemoryInstructionContext({ memoryBackendType: "stash" });
      expect(ctx.backendType).toBe("stash");
      expect(ctx.backendName).toBe("Stash (personal knowledge-base)");
      expect(ctx.capabilities).toEqual({
        readable: true,
        writable: true,
        supportsAtomicWrite: false,
        hasConflictResolution: true,
        persistent: true,
      });
      // Stash memory is remote: the file path hint must not be handed to a Stash project.
      expect(ctx.instructionPathHint).toBeNull();
      expect(ctx.backendName).not.toContain("QMD");
    });

    it("agrees with a real StashMemoryBackend instance rather than a copy of its values", () => {
      const backend = new StashMemoryBackend();
      const ctx = resolveMemoryInstructionContext({ memoryBackendType: "stash" });
      expect(ctx.backendType).toBe(backend.type);
      expect(ctx.backendName).toBe(backend.name);
      expect(ctx.capabilities).toEqual(backend.capabilities);
    });

    it("reports the resolved backend's own type and name for every registered type", () => {
      for (const memoryBackendType of ["file", "readonly", "qmd", "stash", "unregistered-type"]) {
        const backend = resolveMemoryBackend({ memoryBackendType });
        const ctx = resolveMemoryInstructionContext({ memoryBackendType });
        expect(ctx.backendType, memoryBackendType).toBe(backend.type);
        expect(ctx.backendName, memoryBackendType).toBe(backend.name);
        expect(ctx.capabilities, memoryBackendType).toEqual(backend.capabilities);
      }
    });

    it("does not hand the registry's own capabilities object to a caller", () => {
      const ctx = resolveMemoryInstructionContext({ memoryBackendType: "stash" });
      ctx.capabilities.hasConflictResolution = false;
      expect(resolveMemoryInstructionContext({ memoryBackendType: "stash" }).capabilities.hasConflictResolution).toBe(true);
      expect(resolveMemoryBackend({ memoryBackendType: "stash" }).capabilities.hasConflictResolution).toBe(true);
    });
  });

  // ── Backend-aware buildTriageMemoryInstructions ─────────────────────────────────

  describe("buildTriageMemoryInstructions with backend settings", () => {
    it("includes .fusion/memory/MEMORY.md for file backend", () => {
      const settings = { memoryBackendType: "file" };
      const instructions = buildTriageMemoryInstructions(testDir, settings);
      expect(instructions).toContain(".fusion/memory/MEMORY.md");
      expect(instructions).toContain("## Project Memory");
      expect(instructions).toContain("fn_memory_append");
      expect(instructions).toContain("Do **not** write");
      expect(instructions).toContain("or any other memory files directly");
    });

    it("includes read-only wording for readonly backend without write directives", () => {
      const settings = { memoryBackendType: "readonly" };
      const instructions = buildTriageMemoryInstructions(testDir, settings);
      expect(instructions).toContain("## Project Memory");
      // Should NOT contain write/update directives
      expect(instructions).not.toMatch(/write|update/i);
      // Should NOT contain the specific file path
      expect(instructions).not.toContain(".fusion/memory/MEMORY.md");
      // Should instruct to consult memory
      expect(instructions).toMatch(/consult.*memory|memory.*context/i);
    });

    it("does not include .fusion/memory/MEMORY.md for qmd backend", () => {
      const settings = { memoryBackendType: "qmd" };
      const instructions = buildTriageMemoryInstructions(testDir, settings);
      expect(instructions).toContain("## Project Memory");
      // QMD should NOT unconditionally reference .fusion/memory/MEMORY.md
      expect(instructions).not.toContain(".fusion/memory/MEMORY.md");
      expect(instructions).toContain("memory_search");
      expect(instructions).toContain("memory_get");
      expect(instructions).toContain("fn_memory_append");
      expect(instructions).toContain("Do **not** write memory files directly");
    });

    it("QMD triage instructions completeness - contains consult guidance", () => {
      const settings = { memoryBackendType: "qmd" };
      const instructions = buildTriageMemoryInstructions(testDir, settings);
      expect(instructions).toContain("## Project Memory");
      expect(instructions).not.toContain(".fusion/memory/MEMORY.md");
      expect(instructions).toContain("memory_search");
    });

    it("does not include .fusion/memory/MEMORY.md for non-file backends without instructionPathHint", () => {
      const settings = { memoryBackendType: "some-custom-backend" };
      const instructions = buildTriageMemoryInstructions(testDir, settings);
      expect(instructions).toContain("memory_search");
      expect(instructions).not.toContain(".fusion/memory/MEMORY.md");
    });

    it("defaults to qmd guidance when settings are omitted", () => {
      const instructions = buildTriageMemoryInstructions(testDir);
      expect(instructions).toContain("memory_search");
      expect(instructions).toContain("memory_get");
      expect(instructions).not.toContain(".fusion/memory/MEMORY.md");
    });
  });

  describe("pre-steering coverage for project-memory builders", () => {
    const builders = [buildTriageMemoryInstructions, buildExecutionMemoryInstructions] as const;
    const readableBackends = ["readonly", "file", "qmd"] as const;

    it.each(builders.flatMap((builder) => readableBackends.map((memoryBackendType) => [builder.name, builder, memoryBackendType] as const)))("injects full steering into %s %s backend", (_name, builder, memoryBackendType) => {
      expect(builder(testDir, { memoryBackendType })).toContain("query memory before re-reading");
    });

    it("uses the terse index nudge and suppresses it when off", () => {
      for (const builder of builders) {
        expect(builder(testDir, { memoryBackendType: "qmd" }, undefined, "index")).toContain("Memory-first:");
        expect(builder(testDir, { memoryBackendType: "qmd" }, undefined, "off")).not.toContain("query memory before re-reading");
      }
    });
  });

  // ── Backend-aware buildExecutionMemoryInstructions ─────────────────────────────────

  describe("buildExecutionMemoryInstructions with backend settings", () => {
    it("includes .fusion/memory/MEMORY.md for file backend", () => {
      const settings = { memoryBackendType: "file" };
      const instructions = buildExecutionMemoryInstructions(testDir, settings);
      expect(instructions).toContain(".fusion/memory/MEMORY.md");
      expect(instructions).toContain("## Project Memory");
      // Should have write instructions
      expect(instructions).toMatch(/end of execution|before calling.*task_done/i);
    });

    it("includes read-only wording for readonly backend without write directives", () => {
      const settings = { memoryBackendType: "readonly" };
      const instructions = buildExecutionMemoryInstructions(testDir, settings);
      expect(instructions).toContain("## Project Memory");
      // Should NOT contain write/update directives
      expect(instructions).not.toMatch(/write.*memory|update.*memory/i);
      // Should NOT contain the specific file path
      expect(instructions).not.toContain(".fusion/memory/MEMORY.md");
      // Should instruct to consult memory at start
      expect(instructions).toMatch(/consult.*memory/i);
    });

    it("does not include .fusion/memory/MEMORY.md for qmd backend", () => {
      const settings = { memoryBackendType: "qmd" };
      const instructions = buildExecutionMemoryInstructions(testDir, settings);
      expect(instructions).toContain("## Project Memory");
      // QMD should NOT unconditionally reference .fusion/memory/MEMORY.md
      expect(instructions).not.toContain(".fusion/memory/MEMORY.md");
      expect(instructions).toContain("memory_search");
      expect(instructions).toContain("memory_get");
    });

    it("QMD execution instructions completeness", () => {
      const settings = { memoryBackendType: "qmd" };
      const instructions = buildExecutionMemoryInstructions(testDir, settings);
      expect(instructions).toContain("## Project Memory");
      expect(instructions).not.toContain(".fusion/memory/MEMORY.md");
      expect(instructions).toContain("memory_search");
      // Contains "end of execution" write guidance
      expect(instructions).toMatch(/end of execution/i);
      // Contains "skip" wording for when nothing durable learned
      expect(instructions).toMatch(/skip.*memory.*update|nothing durable/i);
      // Contains "avoid" / "trivia" guidance
      expect(instructions).toMatch(/trivia|avoid/i);
    });

    it("defaults to qmd guidance when settings are omitted", () => {
      const instructions = buildExecutionMemoryInstructions(testDir);
      expect(instructions).toContain("memory_search");
      expect(instructions).toContain("memory_get");
      expect(instructions).not.toContain(".fusion/memory/MEMORY.md");
      expect(instructions).toMatch(/end of execution|before calling.*task_done/i);
    });

    it("readonly backend does not include format/formatting guidance", () => {
      const settings = { memoryBackendType: "readonly" };
      const instructions = buildExecutionMemoryInstructions(testDir, settings);
      // Should NOT contain the format guidance section
      expect(instructions).not.toContain("Format for additions");
      expect(instructions).not.toContain("\\`- \\`");
    });
  });

  describe("searchProjectMemory", () => {
    it("uses qmd backend by default and searches all memory files", async () => {
      const memoryDir = join(testDir, ".fusion", "memory");
      await mkdir(memoryDir, { recursive: true });
      const token = `qmdindexunique${Date.now()}`;
      await writeFile(join(memoryDir, "DREAMS.md"), `# Dreams\n\n- The scheduler retries ${token} failures.`, "utf-8");
      await writeFile(join(memoryDir, "MEMORY.md"), "# Memory\n\n- Durable API decisions live here.", "utf-8");

      const results = await searchProjectMemory(testDir, { query: token, limit: 5 });

      expect(results.length).toBeGreaterThan(0);
      expect(results[0].backend).toBe("qmd");
      expect(results.some((result) => result.path === ".fusion/memory/DREAMS.md")).toBe(true);
    });
  });

  describe("getProjectMemory", () => {
    it("reads bounded memory window via file backend", async () => {
      const memoryDir = join(testDir, ".fusion", "memory");
      await mkdir(memoryDir, { recursive: true });
      await writeFile(
        join(memoryDir, "MEMORY.md"),
        "# Memory\nline-a\nline-b\nline-c\nline-d\n",
        "utf-8",
      );

      const result = await getProjectMemory(
        testDir,
        { path: ".fusion/memory/MEMORY.md", startLine: 2, lineCount: 2 },
        { memoryBackendType: "file" },
      );

      expect(result.path).toBe(".fusion/memory/MEMORY.md");
      expect(result.content).toBe("line-a\nline-b");
      expect(result.startLine).toBe(2);
      expect(result.endLine).toBe(3);
      expect(result.totalLines).toBeGreaterThanOrEqual(5);
      expect(result.backend).toBe("file");
    });

    it("returns qmd backend marker for memory_get contract", async () => {
      const memoryDir = join(testDir, ".fusion", "memory");
      await mkdir(memoryDir, { recursive: true });
      await writeFile(join(memoryDir, "MEMORY.md"), "# Memory\nqmd-line\n", "utf-8");

      const result = await getProjectMemory(
        testDir,
        { path: ".fusion/memory/MEMORY.md", startLine: 1, lineCount: 5 },
        { memoryBackendType: "qmd" },
      );

      expect(result.path).toBe(".fusion/memory/MEMORY.md");
      expect(result.content).toContain("qmd-line");
      expect(result.backend).toBe("qmd");
    });
  });

  // ── RUFU-068 Step 3: Stash fail-closed reads, capture helper, topic plumbing ─

  describe("searchProjectMemory topic scoping + fail-closed", () => {
    const stashHandlers = {
      read: vi.fn(async () => ({ content: "", exists: false })),
      exists: vi.fn(async () => false),
      write: vi.fn(async () => ({ success: true, backend: "stash-test" })),
      get: vi.fn(async () => ({ path: "x", content: "", startLine: 1, endLine: 1, totalLines: 0, backend: "stash-test" })),
    };

    it("passes a trimmed real topic into the backend for search", async () => {
      const search = vi.fn(async () => [{ path: "hit", snippet: "s", score: 1, backend: "stash-test" }]);
      try {
        registerMemoryBackend({
          type: "stash-topic",
          capabilities: { readable: true, writable: true, supportsAtomicWrite: false, hasConflictResolution: false, persistent: true },
          ...stashHandlers,
          search,
        });
      } catch {
        /* registry allows the same type only once in a suite; ignore */
      }
      const results = await searchProjectMemory(
        testDir,
        { query: "routing", limit: 5 },
        { memoryBackendType: "stash-topic" },
        "  sticky   ",
      );
      expect(results.length).toBe(1);
      expect(search).toHaveBeenCalledTimes(1);
      expect(search.mock.calls[0][1].topic).toBe("sticky");
    });

    it("treats 'all'/'*'/empty topic as whole-project scope (no topic param)", async () => {
      const search = vi.fn(async () => []);
      try {
        registerMemoryBackend({
          type: "stash-nofilter",
          capabilities: { readable: true, writable: true, supportsAtomicWrite: false, hasConflictResolution: false, persistent: true },
          ...stashHandlers,
          search,
        });
      } catch {
        /* ignore duplicate registration */
      }
      for (const topic of [undefined, "", "  ", "all", "*"]) {
        await searchProjectMemory(testDir, { query: "q", limit: 5 }, { memoryBackendType: "stash-nofilter" }, topic);
      }
      for (const call of search.mock.calls) {
        expect(call[1].topic).toBeUndefined();
      }
    });

    it("fails closed to empty when a stash search throws", async () => {
      try {
        registerMemoryBackend({
          type: "stash-boom",
          capabilities: { readable: true, writable: true, supportsAtomicWrite: false, hasConflictResolution: false, persistent: true },
          ...stashHandlers,
          search: vi.fn(async () => {
            throw new Error("stash unreachable");
          }),
        });
      } catch {
        /* ignore duplicate registration */
      }
      await expect(searchProjectMemory(testDir, { query: "q", limit: 5 }, { memoryBackendType: "stash-boom" })).resolves.toEqual([]);
    });
  });

  describe("getProjectMemory fail-closed", () => {
    it("degrades to an empty window when the backend throws", async () => {
      try {
        registerMemoryBackend({
          type: "stash-get-boom",
          capabilities: { readable: true, writable: true, supportsAtomicWrite: false, hasConflictResolution: false, persistent: true },
          read: vi.fn(async () => ({ content: "", exists: false })),
          exists: vi.fn(async () => false),
          search: vi.fn(async () => []),
          get: vi.fn(async () => {
            throw new Error("stash down");
          }),
        });
      } catch {
        /* ignore duplicate registration */
      }
      const result = await getProjectMemory(
        testDir,
        { path: ".fusion/memory/MEMORY.md", startLine: 1, lineCount: 5 },
        { memoryBackendType: "stash-get-boom" },
      );
      expect(result.content).toBe("");
      expect(result.totalLines).toBe(0);
      expect(result.backend).toBe("stash-get-boom");
    });

    it("reports a structured READ_FAILED as a refusal instead of answering 0 total lines", async () => {
      /*
      FNXC:MemoryReadTruth 2026-11-24-09:25 (RUFU-927):
      The distinction this card exists for. A backend that ATTEMPTED the read and failed says so with a
      structured `READ_FAILED`; before this change that refusal was flattened into the same empty window
      an absent file produces, so `fn_memory_get` answered `0 total lines` about a file that exists and
      was unreadable. The plain-Error witness above stays green on purpose: an unreachable remote is a
      different contract (RUFU-068) and still degrades.
      */
      try {
        registerMemoryBackend({
          type: "read-failed-witness",
          capabilities: { readable: true, writable: false, supportsAtomicWrite: false, hasConflictResolution: false, persistent: true },
          read: vi.fn(async () => ({ content: "", exists: true })),
          exists: vi.fn(async () => true),
          search: vi.fn(async () => []),
          get: vi.fn(async () => {
            throw new MemoryBackendError("READ_FAILED", "Failed to read memory path '.fusion/memory/MEMORY.md': EACCES", "read-failed-witness");
          }),
        });
      } catch {
        /* ignore duplicate registration */
      }

      const call = getProjectMemory(
        testDir,
        { path: ".fusion/memory/MEMORY.md", startLine: 1, lineCount: 5 },
        { memoryBackendType: "read-failed-witness" },
      );

      await expect(call).rejects.toBeInstanceOf(MemoryBackendError);
      await expect(
        getProjectMemory(testDir, { path: ".fusion/memory/MEMORY.md", startLine: 1, lineCount: 5 }, { memoryBackendType: "read-failed-witness" }),
      ).rejects.toMatchObject({ code: "READ_FAILED" });
    });

    it("keeps the readonly NOT_FOUND read degraded to an empty window", async () => {
      // Pinned by design: `readonly` refuses by CONTRACT, so its read stays the empty window byte-for-byte.
      const result = await getProjectMemory(
        testDir,
        { path: ".fusion/memory/MEMORY.md", startLine: 1, lineCount: 5 },
        { memoryBackendType: "readonly" },
      );
      expect(result).toEqual({
        path: ".fusion/memory/MEMORY.md",
        content: "",
        startLine: 1,
        endLine: 1,
        totalLines: 0,
        backend: "readonly",
      });
    });

    it("keeps a genuinely absent path an empty window, not a refusal", async () => {
      // The other half of the pair: absence is not a failure, and this must not become a refusal either.
      // A CANONICAL daily path (the layered-path restriction stays enforced for anything else) that does
      // not exist on disk is the honest "nothing here" the empty window was always for.
      const result = await getProjectMemory(
        testDir,
        { path: ".fusion/memory/2020-01-01.md", startLine: 1, lineCount: 5 },
        { memoryBackendType: "file" },
      );
      expect(result.totalLines).toBe(0);
      expect(result.content).toBe("");
    });

    it("still throws for a backend with no get()", async () => {
      try {
        registerMemoryBackend({
          type: "stash-no-get",
          capabilities: { readable: true, writable: false, supportsAtomicWrite: false, hasConflictResolution: false, persistent: true },
          read: vi.fn(async () => ({ content: "", exists: false })),
          exists: vi.fn(async () => false),
          search: vi.fn(async () => []),
        });
      } catch {
        /* ignore duplicate registration */
      }
      await expect(
        getProjectMemory(testDir, { path: "x", startLine: 1, lineCount: 1 }, { memoryBackendType: "stash-no-get" }),
      ).rejects.toThrow("does not support memory_get");
    });
  });

  describe("captureMemory helper", () => {
    it("no-ops for a backend without the capture seam and resolves false", async () => {
      // qmd backend has no capture/endSession seam -> no-op result.
      const result = await captureMemory(
        testDir,
        { memoryBackendType: "qmd" },
        "sess-1",
        [{ event_type: "message", agent_name: "agent", content: "hi" }],
      );
      expect(result.ok).toBe(false);
    });

    it("resolves (does not throw) when the capture backend throws", async () => {
      try {
        registerMemoryBackend({
          type: "stash-capture-boom",
          capabilities: { readable: true, writable: true, supportsAtomicWrite: false, hasConflictResolution: false, persistent: true },
          read: vi.fn(async () => ({ content: "", exists: false })),
          exists: vi.fn(async () => false),
          search: vi.fn(async () => []),
          get: vi.fn(async () => ({ path: "x", content: "", startLine: 1, endLine: 1, totalLines: 0, backend: "t" })),
          endSession: vi.fn(async () => {}),
          capture: vi.fn(async () => {
            throw new Error("gateway exploded");
          }),
        });
      } catch {
        /* ignore duplicate registration */
      }
      const events: MemoryCaptureEvent[] = [{ event_type: "message", agent_name: "agent", content: "x" }];
      await expect(
        captureMemory(
          testDir,
          { memoryBackendType: "stash-capture-boom" },
          "sess-2",
          events,
        ),
      ).resolves.toMatchObject({ ok: false });
    });
  });

  describe("buildProactiveMemoryCueBlock", () => {
    it("returns empty when memory is disabled", async () => {
      const block = await buildProactiveMemoryCueBlock(testDir, "query", { memoryEnabled: false, memoryBackendType: "qmd" });
      expect(block).toBe("");
    });

    it("injects a topic-scoped cue and scopes the search query to the topic", async () => {
      const search = vi.fn(async () => [
        { path: ".fusion/memory/MEMORY.md", snippet: "scheduler retries on failure", score: 0.9, backend: "stash-cue" },
      ]);
      try {
        registerMemoryBackend({
          type: "stash-cue",
          capabilities: { readable: true, writable: true, supportsAtomicWrite: false, hasConflictResolution: false, persistent: true },
          read: vi.fn(async () => ({ content: "", exists: false })),
          exists: vi.fn(async () => false),
          search,
          get: vi.fn(async () => ({ path: "x", content: "", startLine: 1, endLine: 1, totalLines: 0, backend: "t" })),
        });
      } catch {
        /* ignore duplicate registration */
      }
      const block = await buildProactiveMemoryCueBlock(
        testDir,
        "scheduler",
        { memoryBackendType: "stash-cue" },
        { limit: 3, topic: "scheduler" },
      );
      expect(block).toContain("Relevant Prior Context");
      expect(block).toContain("scheduler retries");
      expect(search.mock.calls[0][1].topic).toBe("scheduler");
    });

    it("collapses a whole-project topic (all/*/empty) to no topic filter", async () => {
      const search = vi.fn(async () => []);
      try {
        registerMemoryBackend({
          type: "stash-cue-all",
          capabilities: { readable: true, writable: true, supportsAtomicWrite: false, hasConflictResolution: false, persistent: true },
          read: vi.fn(async () => ({ content: "", exists: false })),
          exists: vi.fn(async () => false),
          search,
          get: vi.fn(async () => ({ path: "x", content: "", startLine: 1, endLine: 1, totalLines: 0, backend: "t" })),
        });
      } catch {
        /* ignore duplicate registration */
      }
      for (const topic of [undefined, "", "all", "*"]) {
        await buildProactiveMemoryCueBlock(testDir, "q", { memoryBackendType: "stash-cue-all" }, { topic });
      }
      for (const call of search.mock.calls) {
        expect(call[1].topic).toBeUndefined();
      }
    });
  });
});

/*
FNXC:MemoryFileLayerSearch 2026-11-18-17:30 (RUFU-1010):
Unit coverage for the one merge policy shared by all three memory search surfaces. Synthetic hit
arrays only - no network, no disk. The score facts these tests encode are the measured ones: the
file lane scores a raw matched-term count (one term -> 1) while the Stash keyword tier-3 first hit
scores 2.0, so the one-slot reservation is what makes a file row survive a full remote page.
*/
describe("RUFU-1010 mergeMemoryFileLayerHits + file-lane predicate", () => {
  type Hit = { path: string; lineStart: number; lineEnd: number; snippet: string; score: number; backend: string };
  const hit = (path: string, lineStart: number, score: number): Hit => ({
    path,
    lineStart,
    lineEnd: lineStart,
    snippet: `${path}:${lineStart}`,
    score,
    backend: path.startsWith("stash://") ? "stash" : "file",
  });
  const remoteRows = (count: number, score: number): Hit[] =>
    Array.from({ length: count }, (_, i) => hit(`stash://session/ses-${i + 1}`, 1, score));
  const keys = (rows: Hit[]) => rows.map((r) => `${r.path}:${r.lineStart}`);

  it("the predicate names exactly the stash built-in as needing the file lane", () => {
    expect(searchesDurableMemoryFileLayer("stash")).toBe(true);
    // file/qmd answer for the corpus themselves; readonly is excluded by design.
    expect(searchesDurableMemoryFileLayer("file")).toBe(false);
    expect(searchesDurableMemoryFileLayer("qmd")).toBe(false);
    expect(searchesDurableMemoryFileLayer("readonly")).toBe(false);
    // Registered test backends keep today's behavior (exact-type gate, not a broadened negation).
    expect(searchesDurableMemoryFileLayer("stash-topic")).toBe(false);
    expect(searchesDurableMemoryFileLayer("stash-boom")).toBe(false);
    expect(searchesDurableMemoryFileLayer("perturn-fake")).toBe(false);
  });

  it("an empty file lane leaves the output identical to the remote lane", () => {
    const remote = remoteRows(3, 2.0);
    expect(mergeMemoryFileLayerHits(remote, [], 5)).toEqual(remote);
  });

  it("a remote-full page plus a populated file lane reserves exactly one slot", () => {
    const remote = remoteRows(5, 2.0);
    const file = [hit(".fusion/memory/MEMORY.md", 617, 1), hit(".fusion/memory/MEMORY.md", 401, 1)];
    const merged = mergeMemoryFileLayerHits(remote, file, 5);
    expect(merged).toHaveLength(5);
    expect(merged.filter((r) => r.path === ".fusion/memory/MEMORY.md")).toHaveLength(1);
    // The reserved slot is the LAST one; the higher-ranked remote rows keep their slots.
    expect(keys(merged.slice(0, 4))).toEqual(keys(remote.slice(0, 4)));
    expect(keys(merged)[4]).toBe(".fusion/memory/MEMORY.md:617");
  });

  it("limit 1 reserves nothing - the caller keeps its backend slot", () => {
    const remote = remoteRows(1, 2.0);
    const file = [hit(".fusion/memory/MEMORY.md", 617, 1)];
    expect(keys(mergeMemoryFileLayerHits(remote, file, 1))).toEqual(keys(remote));
  });

  it("limit 2 and limit 20 each reserve one slot for a file hit scoring 1 against remote 2.0", () => {
    const file = [hit(".fusion/memory/MEMORY.md", 617, 1)];
    for (const limit of [2, 20]) {
      const remote = remoteRows(limit, 2.0);
      const merged = mergeMemoryFileLayerHits(remote, file, limit);
      expect(merged).toHaveLength(limit);
      expect(keys(merged)).toContain(".fusion/memory/MEMORY.md:617");
    }
  });

  it("score ties break on path then lineStart, deterministically", () => {
    const remote = [hit("stash://session/ses-1", 1, 2)];
    const file = [
      hit(".fusion/memory/MEMORY.md", 617, 2),
      hit(".fusion/memory/MEMORY.md", 401, 2),
    ];
    const merged = mergeMemoryFileLayerHits(remote, file, 5);
    expect(keys(merged)).toEqual([
      ".fusion/memory/MEMORY.md:401",
      ".fusion/memory/MEMORY.md:617",
      "stash://session/ses-1:1",
    ]);
    // Same inputs twice -> same ordering (the merge is a pure function of its inputs).
    expect(keys(mergeMemoryFileLayerHits(remote, file, 5))).toEqual(keys(merged));
  });

  /*
  FNXC:MemoryFileLayerMerge 2026-12-04-11:46 (RUFU-1337):
  These four cases encode a measured failure, not a hypothesis. On 2026-12-04 the Stash lane returned a usable
  project-owned row on 9 of 18 recall queries and the caller received a `stash://` row in 3; the page shape below
  (durable-file rows scoring on a BM25-ish band, a vector row on the cosine band) is what those 8 lost reads were.
  */
  it("a usable cosine-band remote row survives a page the BM25-band file lane fills (RUFU-1337)", () => {
    const remote = [hit("stash://session/fusion-task-RUFU-380", 1, 0.41)];
    const file = [
      hit(".fusion/memory/2026-10-26.md", 12, 3.4),
      hit(".fusion/memory/2026-10-26.md", 40, 3.1),
      hit(".fusion/memory/2026-11-26.md", 8, 2.9),
      hit(".fusion/memory/2026-07-31.md", 5, 2.6),
      hit(".fusion/memory/2026-08-30.md", 21, 2.2),
    ];
    const merged = mergeMemoryFileLayerHits(remote, file, 5);
    expect(merged).toHaveLength(5);
    expect(keys(merged)).toContain("stash://session/fusion-task-RUFU-380:1");
    // The reservation takes the LAST slot; the four best durable-file rows keep theirs.
    expect(keys(merged).slice(0, 4)).toEqual(keys(file).slice(0, 4));
    // Both lanes are represented, which is the whole invariant.
    expect(merged.filter((r) => r.path.startsWith("stash://"))).toHaveLength(1);
    expect(merged.filter((r) => !r.path.startsWith("stash://"))).toHaveLength(4);
  });

  it("an empty remote lane changes nothing: the page is today's file-only page", () => {
    const file = [
      hit(".fusion/memory/2026-10-26.md", 12, 3.4),
      hit(".fusion/memory/2026-10-26.md", 40, 3.1),
      hit(".fusion/memory/2026-11-26.md", 8, 2.9),
    ];
    expect(mergeMemoryFileLayerHits([], file, 5)).toEqual(file);
  });

  it("limit 1 reserves nothing for the remote lane — the single slot keeps the top-scoring row", () => {
    const remote = [hit("stash://session/ses-1", 1, 0.9)];
    const file = [hit(".fusion/memory/MEMORY.md", 617, 4.0)];
    expect(keys(mergeMemoryFileLayerHits(remote, file, 1))).toEqual([".fusion/memory/MEMORY.md:617"]);
  });

  it("the two reservations never both fire: a remote-filled page still reserves the file slot", () => {
    const remote = remoteRows(5, 2.0);
    const file = [hit(".fusion/memory/MEMORY.md", 617, 1)];
    const merged = mergeMemoryFileLayerHits(remote, file, 5);
    // The file arm ran, so a remote row IS on the page and the remote arm must not overwrite that last slot.
    expect(keys(merged)[4]).toBe(".fusion/memory/MEMORY.md:617");
    expect(merged.filter((r) => r.path.startsWith("stash://"))).toHaveLength(4);
  });

  it("a remote row that already survived is left alone — the reservation is not a re-ranking", () => {
    const remote = [hit("stash://session/ses-1", 1, 5.5), hit("stash://session/ses-2", 1, 0.2)];
    const file = [hit(".fusion/memory/MEMORY.md", 3, 4.0)];
    const merged = mergeMemoryFileLayerHits(remote, file, 3);
    expect(keys(merged)).toEqual(["stash://session/ses-1:1", ".fusion/memory/MEMORY.md:3", "stash://session/ses-2:1"]);
  });
});

/*
FNXC:MemoryFileLayerSearch 2026-11-18-17:52 (RUFU-1010):
Step 3 - the windowed read must be honest. StashMemoryBackend.get() is a pure empty-window stub,
so under `stash` the fn_memory_get promise ("read back a file returned by fn_memory_search") was
false even after the search lane existed. These cases pin: the disk fallback serves ONLY
canonical layered paths under a backend that does not serve them, and every other backend's own
window (including readonly's NOT_FOUND catch-and-empty) is unchanged. Stash's get performs no
HTTP, so no loopback server is needed here.
*/
describe("RUFU-1010 getProjectMemory serves a real window under a stash-resolved backend", () => {
  let root: string;

  beforeEach(async () => {
    root = join(tmpdir(), `rufu1010-get-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(root, ".fusion", "memory"), { recursive: true });
    const lines = Array.from({ length: 40 }, (_, i) => `context line ${i + 1}`);
    lines[19] = "needle rufu1010-window on line twenty";
    await writeFile(join(root, ".fusion", "memory", "MEMORY.md"), lines.join("\n"), "utf-8");
    await writeFile(join(root, ".env"), "SECRET=rufu1010-must-not-leak\n", "utf-8");
  });

  afterEach(async () => {
    rmSync(root, { recursive: true, force: true });
  });

  it("a stash-resolved request for the memory file returns the requested window with truthful line numbers", async () => {
    const result = await getProjectMemory(
      root,
      { path: ".fusion/memory/MEMORY.md", startLine: 19, lineCount: 3 },
      { memoryEnabled: true, memoryBackendType: "stash" },
    );
    expect(result.content).toBe("context line 19\nneedle rufu1010-window on line twenty\ncontext line 21");
    expect(result.startLine).toBe(19);
    expect(result.endLine).toBe(21);
    expect(result.totalLines).toBe(40);
    expect(result.path).toBe(".fusion/memory/MEMORY.md");
    // The backend field reports who actually answered, not the configured stub.
    expect(result.backend).toBe("file");
  });

  it("a stash-resolved request for a non-existent memory path still reports the empty window", async () => {
    const result = await getProjectMemory(
      root,
      { path: ".fusion/memory/2020-01-01.md", startLine: 1, lineCount: 5 },
      { memoryEnabled: true, memoryBackendType: "stash" },
    );
    expect(result.content).toBe("");
  });

  it("the stash fallback never widens into a general file reader: a non-canonical path keeps the stub answer", async () => {
    const result = await getProjectMemory(
      root,
      { path: ".env", startLine: 1, lineCount: 5 },
      { memoryEnabled: true, memoryBackendType: "stash" },
    );
    expect(result.content).not.toContain("rufu1010-must-not-leak");
  });

  it("a readonly-resolved request keeps its catch-and-empty contract and does not start serving disk content", async () => {
    const result = await getProjectMemory(
      root,
      { path: ".fusion/memory/MEMORY.md", startLine: 19, lineCount: 3 },
      { memoryEnabled: true, memoryBackendType: "readonly" },
    );
    expect(result.content).toBe("");
    expect(result.backend).toBe("readonly");
  });

  it("file- and qmd-resolved requests keep their own windows and never take the fallback", async () => {
    const fileResult = await getProjectMemory(
      root,
      { path: ".fusion/memory/MEMORY.md", startLine: 20, lineCount: 1 },
      { memoryEnabled: true, memoryBackendType: "file" },
    );
    expect(fileResult.content).toBe("needle rufu1010-window on line twenty");
    expect(fileResult.backend).toBe("file");

    const qmdResult = await getProjectMemory(
      root,
      { path: ".fusion/memory/MEMORY.md", startLine: 20, lineCount: 1 },
      { memoryEnabled: true, memoryBackendType: "qmd" },
    );
    expect(qmdResult.content).toBe("needle rufu1010-window on line twenty");
    // qmd labels its own window reader; the fallback would have said "file".
    expect(qmdResult.backend).toBe("qmd");
  });

  it("isCanonicalLayeredMemoryPath accepts only the layered corpus and bounds the fallback", () => {
    expect(isCanonicalLayeredMemoryPath(".fusion/memory/MEMORY.md")).toBe(true);
    expect(isCanonicalLayeredMemoryPath("./.fusion/memory/MEMORY.md")).toBe(true);
    expect(isCanonicalLayeredMemoryPath(".fusion/memory/DREAMS.md")).toBe(true);
    expect(isCanonicalLayeredMemoryPath(".fusion/memory/2026-11-18.md")).toBe(true);
    expect(isCanonicalLayeredMemoryPath(".fusion/agent-memory/agent-1/MEMORY.md")).toBe(false);
    expect(isCanonicalLayeredMemoryPath(".env")).toBe(false);
    expect(isCanonicalLayeredMemoryPath(".fusion/memory/../.env")).toBe(false);
    expect(isCanonicalLayeredMemoryPath(".fusion/memory/nested/MEMORY.md")).toBe(false);
  });
});
