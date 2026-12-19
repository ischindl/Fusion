import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MemoryBackendError,
  FileMemoryBackend,
  ReadOnlyMemoryBackend,
  QmdMemoryBackend,
  registerMemoryBackend,
  getMemoryBackend,
  listMemoryBackendTypes,
  resolveMemoryBackend,
  getMemoryBackendCapabilities,
  readMemory,
  writeMemory,
  memoryExists,
  MEMORY_BACKEND_SETTINGS_KEYS,
  DEFAULT_MEMORY_BACKEND,
  QMD_INSTALL_COMMAND,
  buildQmdSearchArgs,
  buildQmdCollectionAddArgs,
  // FNXC:MemoryIndexTruth 2026-11-24-21:16 (RUFU-927): the verification read the binding check issues.
  buildQmdCollectionShowArgs,
  buildQmdRefreshCommands,
  refreshQmdProjectMemoryIndex,
  installQmd,
  ensureQmdInstalled,
  qmdMemoryCollectionName,
  QMD_REFRESH_INTERVAL_MS,
  shouldSkipBackgroundQmdRefresh,
  refreshQmdAgentMemoryIndex,
  // FNXC:MemoryIndexTruth 2026-11-24-06:40 (RUFU-927): the live directory the binding must point at.
  memoryWorkspacePath,
  listProjectMemoryFiles,
  readProjectMemoryFile,
  writeProjectMemoryFile,
  listAgentMemoryFiles,
  readAgentMemoryFile,
  writeAgentMemoryFile,
  // FNXC:MemoryFocus 2026-08-13-16:35: (RUFU-068 Step 1) capture seam types + harness
  // live on the memory-backend interface; asserting they are exposed and typed.
  type MemoryCaptureEvent,
  type MemoryCaptureResult,
  type MemoryCaptureEventType,
  captureMemory,
} from "../memory/memory-backend.js";
import type { MemoryBackend } from "../memory/memory-backend.js";
// FNXC:MemoryExcerptMarker 2026-12-17-21:01 (RUFU-822): the shared bounded-excerpt helper is
// asserted next to the backend it serves, and the barrel parity below proves both barrels carry it.
import { clampMemoryExcerpt, buildMemoryOmissionMarker, type BoundedMemoryExcerpt } from "../memory/memory-backend.js";
// FNXC:MemoryIndexTruth 2026-11-24-06:40 (RUFU-927): the verdict classification is asserted next to the
// command list it must agree with, so the qmd lane and the closed vocabulary cannot drift apart silently.
import { evaluateQmdCollectionBinding, parseQmdCollectionPath } from "../memory/memory-surface-truth.js";
// FNXC:MemoryBackend 2026-08-13-16:35: (RUFU-068 Step 1) both the main and the
// engine-core gate barrel must re-export the capture seam + error types; a
// one-sided edit fails the gate's sync check. Static named imports (dynamic
// import() with a relative path resolves against the vitest virtual root).
import {
  captureMemory as captureMemoryIndex,
  MemoryBackendError as MemoryBackendErrorIndex,
} from "../index.js";
import {
  captureMemory as captureMemoryGate,
  MemoryBackendError as MemoryBackendErrorGate,
} from "../index.gate.js";
// Compile-time assertions that the type-only members are exported from both
// barrels; erased at build so they add no runtime weight.
import type {
  MemoryCaptureEvent as MemoryCaptureEventIndex,
  MemoryCaptureResult as MemoryCaptureResultIndex,
  MemoryCaptureEventType as MemoryCaptureEventTypeIndex,
  MemoryBackendErrorCode as MemoryBackendErrorCodeIndex,
} from "../index.js";
import type {
  MemoryCaptureEvent as MemoryCaptureEventGate,
  MemoryCaptureResult as MemoryCaptureResultGate,
  MemoryCaptureEventType as MemoryCaptureEventTypeGate,
  MemoryBackendErrorCode as MemoryBackendErrorCodeGate,
} from "../index.gate.js";

describe("memory-backend", () => {
  let tempDir: string;

  const longTermMemoryPath = (rootDir: string) => join(rootDir, ".fusion", "memory", "MEMORY.md");
  const legacyMemoryFile = "memory.md";
  const legacyRequestPath = [".fusion", legacyMemoryFile].join("/");
  const legacyMemoryPath = (rootDir: string) => join(rootDir, ".fusion", legacyMemoryFile);
  const agentWorkspacePath = (rootDir: string, agentId: string) => join(rootDir, ".fusion", "agent-memory", agentId);

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "kb-memory-backend-test-"));
    await mkdir(join(tempDir, ".fusion"), { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  // ── MemoryBackendError ────────────────────────────────────────────

  describe("MemoryBackendError", () => {
    it("should create error with correct properties", () => {
      const error = new MemoryBackendError("READ_FAILED", "Test error", "file");
      expect(error.name).toBe("MemoryBackendError");
      expect(error.code).toBe("READ_FAILED");
      expect(error.backend).toBe("file");
      expect(error.message).toBe("Test error");
    });

    it("should be instance of Error", () => {
      const error = new MemoryBackendError("WRITE_FAILED", "Test", "file");
      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(MemoryBackendError);
    });

    it("should serialize to string correctly", () => {
      const error = new MemoryBackendError("NOT_FOUND", "Memory not found", "file");
      expect(error.toString()).toContain("MemoryBackendError");
      expect(error.toString()).toContain("Memory not found");
    });
  });

  // ── FileMemoryBackend ─────────────────────────────────────────────

  describe("FileMemoryBackend", () => {
    describe("type and name", () => {
      it("should have correct type", () => {
        const backend = new FileMemoryBackend();
        expect(backend.type).toBe("file");
      });

      it("should have human-readable name", () => {
        const backend = new FileMemoryBackend();
        expect(backend.name).toBe("File (.fusion/memory/MEMORY.md)");
      });
    });

    describe("capabilities", () => {
      it("should support read, write, and persistence", () => {
        const backend = new FileMemoryBackend();
        expect(backend.capabilities.readable).toBe(true);
        expect(backend.capabilities.writable).toBe(true);
        expect(backend.capabilities.persistent).toBe(true);
      });

      it("should support atomic writes", () => {
        const backend = new FileMemoryBackend();
        expect(backend.capabilities.supportsAtomicWrite).toBe(true);
      });

      it("should not have built-in conflict resolution", () => {
        const backend = new FileMemoryBackend();
        expect(backend.capabilities.hasConflictResolution).toBe(false);
      });
    });

    describe("read", () => {
      it("should return empty content when file does not exist", async () => {
        const backend = new FileMemoryBackend();
        const result = await backend.read(tempDir);

        expect(result.content).toBe("");
        expect(result.exists).toBe(false);
        expect(result.backend).toBe("file");
      });

      it("should return content when file exists", async () => {
        await mkdir(join(tempDir, ".fusion", "memory"), { recursive: true });
        const memoryPath = longTermMemoryPath(tempDir);
        writeFileSync(memoryPath, "# Project Memory\n\nTest content", "utf-8");

        const backend = new FileMemoryBackend();
        const result = await backend.read(tempDir);

        expect(result.content).toBe("# Project Memory\n\nTest content");
        expect(result.exists).toBe(true);
        expect(result.backend).toBe("file");
      });

      it("ignores legacy memory.md when long-term memory is missing", async () => {
        writeFileSync(legacyMemoryPath(tempDir), "legacy content", "utf-8");

        const backend = new FileMemoryBackend();
        const result = await backend.read(tempDir);

        expect(result.content).toBe("");
        expect(result.exists).toBe(false);
      });

      it("reads only from long-term path when both long-term and legacy files exist", async () => {
        await mkdir(join(tempDir, ".fusion", "memory"), { recursive: true });
        writeFileSync(legacyMemoryPath(tempDir), "Legacy content", "utf-8");
        writeFileSync(longTermMemoryPath(tempDir), "New content", "utf-8");

        const backend = new FileMemoryBackend();
        const result = await backend.read(tempDir);

        expect(result.content).toBe("New content");
        expect(result.exists).toBe(true);
      });

      it("should throw MemoryBackendError on read failure", async () => {
        // Make the long-term memory path a directory so readFile throws EISDIR (not ENOENT)
        const longTermDir = join(tempDir, ".fusion", "memory", "MEMORY.md");
        await mkdir(longTermDir, { recursive: true });

        const backend = new FileMemoryBackend();

        await expect(backend.read(tempDir)).rejects.toThrow(MemoryBackendError);

        try {
          await backend.read(tempDir);
        } catch (err) {
          expect(err).toBeInstanceOf(MemoryBackendError);
          expect((err as MemoryBackendError).code).toBe("READ_FAILED");
          expect((err as MemoryBackendError).backend).toBe("file");
          expect((err as MemoryBackendError).message).toContain("Failed to read memory file");
        }
      });
    });

    describe("write", () => {
      it("should create memory file with content", async () => {
        const backend = new FileMemoryBackend();
        const result = await backend.write(tempDir, "# Project Memory\n\nNew content");

        expect(result.success).toBe(true);
        expect(result.backend).toBe("file");

        const memoryPath = longTermMemoryPath(tempDir);
        expect(existsSync(memoryPath)).toBe(true);
        expect(readFileSync(memoryPath, "utf-8")).toBe("# Project Memory\n\nNew content");
        expect(existsSync(legacyMemoryPath(tempDir))).toBe(false);
      });

      it("should create .fusion directory if missing", async () => {
        const newDir = join(tempDir, "new-project");
        await mkdir(newDir, { recursive: true });

        const backend = new FileMemoryBackend();
        await backend.write(newDir, "# Memory");

        const memoryPath = longTermMemoryPath(newDir);
        expect(existsSync(memoryPath)).toBe(true);
      });

      it("should overwrite existing content", async () => {
        const memoryPath = longTermMemoryPath(tempDir);
        await mkdir(join(tempDir, ".fusion", "memory"), { recursive: true });
        writeFileSync(memoryPath, "Original content", "utf-8");

        const backend = new FileMemoryBackend();
        await backend.write(tempDir, "Updated content");

        expect(readFileSync(memoryPath, "utf-8")).toBe("Updated content");
      });

      it("should not leave temp files on error", async () => {
        // This test verifies atomic write behavior
        const memoryPath = longTermMemoryPath(tempDir);
        await mkdir(join(tempDir, ".fusion", "memory"), { recursive: true });
        writeFileSync(memoryPath, "Original", "utf-8");

        const backend = new FileMemoryBackend();

        // Write should succeed, temp file should be cleaned up
        await backend.write(tempDir, "Updated");

        // No temp files should exist
        const files = require("node:fs").readdirSync(join(tempDir, ".fusion", "memory"));
        expect(files.filter((f: string) => f.endsWith(".tmp"))).toHaveLength(0);
      });
    });

    describe("exists", () => {
      it("should return false when file does not exist", async () => {
        const backend = new FileMemoryBackend();
        const result = await backend.exists(tempDir);
        expect(result).toBe(false);
      });

      it("should return true when file exists", async () => {
        await mkdir(join(tempDir, ".fusion", "memory"), { recursive: true });
        const memoryPath = longTermMemoryPath(tempDir);
        writeFileSync(memoryPath, "Content", "utf-8");

        const backend = new FileMemoryBackend();
        const result = await backend.exists(tempDir);
        expect(result).toBe(true);
      });

      it("returns false when only legacy memory.md exists", async () => {
        writeFileSync(legacyMemoryPath(tempDir), "legacy content", "utf-8");

        const backend = new FileMemoryBackend();
        await expect(backend.exists(tempDir)).resolves.toBe(false);
      });
    });

    describe("project memory file APIs", () => {
      it("writeProjectMemoryFile writes long-term memory without legacy mirror", async () => {
        await writeProjectMemoryFile(tempDir, ".fusion/memory/MEMORY.md", "layered content");

        expect(readFileSync(longTermMemoryPath(tempDir), "utf-8")).toBe("layered content");
        expect(existsSync(legacyMemoryPath(tempDir))).toBe(false);
      });

      it("readProjectMemoryFile rejects legacy memory.md paths", async () => {
        await expect(readProjectMemoryFile(tempDir, { path: legacyRequestPath })).rejects.toThrow(MemoryBackendError);
      });

      it("listProjectMemoryFiles excludes legacy memory.md entries", async () => {
        await mkdir(join(tempDir, ".fusion", "memory"), { recursive: true });
        writeFileSync(longTermMemoryPath(tempDir), "# Memory\n\nLong-term", "utf-8");
        writeFileSync(legacyMemoryPath(tempDir), "# Memory\n\nLegacy", "utf-8");

        const files = await listProjectMemoryFiles(tempDir);
        expect(files.some((file) => file.path === legacyRequestPath)).toBe(false);
      });

      it("search ignores legacy memory.md content", async () => {
        await mkdir(join(tempDir, ".fusion", "memory"), { recursive: true });
        writeFileSync(longTermMemoryPath(tempDir), "# Memory\n\nDurable conventions", "utf-8");
        writeFileSync(legacyMemoryPath(tempDir), "legacy-only-token", "utf-8");

        const backend = new FileMemoryBackend();
        const results = await backend.search(tempDir, { query: "legacy-only-token" });
        expect(results).toHaveLength(0);
      });
    });
  });

  // ── Agent Memory File Functions ───────────────────────────────────

  describe("agent memory file functions", () => {
    const agentId = "agent-001";
    const fixedDate = new Date("2026-04-19T12:00:00.000Z");
    const workspaceDisplay = `.fusion/agent-memory/${agentId}`;

    it("listAgentMemoryFiles seeds missing workspaces and returns default files", async () => {
      const files = await listAgentMemoryFiles(tempDir, agentId, fixedDate);

      expect(files).toHaveLength(3);
      expect(files.map((file) => file.path)).toEqual([
        `${workspaceDisplay}/MEMORY.md`,
        `${workspaceDisplay}/2026-04-19.md`,
        `${workspaceDisplay}/DREAMS.md`,
      ]);
    });

    it("listAgentMemoryFiles returns correct layers and labels", async () => {
      const files = await listAgentMemoryFiles(tempDir, agentId, fixedDate);
      const byPath = new Map(files.map((file) => [file.path, file]));

      expect(byPath.get(`${workspaceDisplay}/MEMORY.md`)).toMatchObject({
        layer: "long-term",
        label: "Long-term memory",
      });
      expect(byPath.get(`${workspaceDisplay}/DREAMS.md`)).toMatchObject({
        layer: "dreams",
        label: "Dreams",
      });
      expect(byPath.get(`${workspaceDisplay}/2026-04-19.md`)).toMatchObject({
        layer: "daily",
        label: "Daily notes 2026-04-19",
      });
    });

    it("readAgentMemoryFile reads existing file content", async () => {
      const path = `${workspaceDisplay}/MEMORY.md`;
      await writeAgentMemoryFile(tempDir, agentId, path, "# Agent Memory\n\nReadable content");

      await expect(readAgentMemoryFile(tempDir, agentId, path)).resolves.toEqual({
        path,
        content: "# Agent Memory\n\nReadable content",
      });
    });

    it("readAgentMemoryFile throws NOT_FOUND for valid missing files", async () => {
      const path = `${workspaceDisplay}/2025-01-01.md`;

      await expect(readAgentMemoryFile(tempDir, agentId, path)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    });

    it("readAgentMemoryFile rejects path traversal attempts", async () => {
      await expect(readAgentMemoryFile(tempDir, agentId, "../../etc/passwd")).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
    });

    it("readAgentMemoryFile rejects absolute paths", async () => {
      await expect(readAgentMemoryFile(tempDir, agentId, "/etc/passwd")).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
    });

    it("readAgentMemoryFile rejects unsupported filenames", async () => {
      await expect(readAgentMemoryFile(tempDir, agentId, `${workspaceDisplay}/notes.txt`)).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
    });

    it("writeAgentMemoryFile writes content to a new daily file", async () => {
      const path = `${workspaceDisplay}/2026-04-20.md`;
      const content = "# Agent Daily Memory 2026-04-20\n\nFresh notes";

      await expect(writeAgentMemoryFile(tempDir, agentId, path, content)).resolves.toEqual({ success: true });
      expect(readFileSync(join(agentWorkspacePath(tempDir, agentId), "2026-04-20.md"), "utf-8")).toBe(content);
    });

    it("writeAgentMemoryFile overwrites existing content", async () => {
      const path = `${workspaceDisplay}/DREAMS.md`;
      await writeAgentMemoryFile(tempDir, agentId, path, "Original dreams");

      await writeAgentMemoryFile(tempDir, agentId, path, "Updated dreams");

      await expect(readAgentMemoryFile(tempDir, agentId, path)).resolves.toEqual({
        path,
        content: "Updated dreams",
      });
    });

    it("writeAgentMemoryFile rejects path traversal attempts", async () => {
      await expect(writeAgentMemoryFile(tempDir, agentId, "../../etc/passwd", "oops")).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
    });

    it("writeAgentMemoryFile rejects absolute paths", async () => {
      await expect(writeAgentMemoryFile(tempDir, agentId, "/etc/passwd", "oops")).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
    });

    it("writeAgentMemoryFile rejects unsupported filenames", async () => {
      await expect(writeAgentMemoryFile(tempDir, agentId, `${workspaceDisplay}/notes.txt`, "oops")).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
    });
  });

  // ── ReadOnlyMemoryBackend ─────────────────────────────────────────

  describe("ReadOnlyMemoryBackend", () => {
    describe("type and name", () => {
      it("should have correct type", () => {
        const backend = new ReadOnlyMemoryBackend();
        expect(backend.type).toBe("readonly");
      });

      it("should have human-readable name", () => {
        const backend = new ReadOnlyMemoryBackend();
        expect(backend.name).toBe("Read-Only");
      });
    });

    describe("capabilities", () => {
      it("should support read but not write", () => {
        const backend = new ReadOnlyMemoryBackend();
        expect(backend.capabilities.readable).toBe(true);
        expect(backend.capabilities.writable).toBe(false);
      });

      it("should not be persistent", () => {
        const backend = new ReadOnlyMemoryBackend();
        expect(backend.capabilities.persistent).toBe(false);
      });
    });

    describe("read", () => {
      it("should always return empty content", async () => {
        const backend = new ReadOnlyMemoryBackend();
        const result = await backend.read(tempDir);

        expect(result.content).toBe("");
        expect(result.exists).toBe(false);
        expect(result.backend).toBe("readonly");
      });
    });

    describe("write", () => {
      it("should throw MemoryBackendError", async () => {
        const backend = new ReadOnlyMemoryBackend();
        
        await expect(backend.write(tempDir, "Content")).rejects.toThrow(MemoryBackendError);
        
        try {
          await backend.write(tempDir, "Content");
        } catch (err) {
          expect(err).toBeInstanceOf(MemoryBackendError);
          expect((err as MemoryBackendError).code).toBe("READ_ONLY");
          expect((err as MemoryBackendError).backend).toBe("readonly");
        }
      });
    });
  });

  // ── QmdMemoryBackend ─────────────────────────────────────────────

  describe("QmdMemoryBackend", () => {
    describe("type and name", () => {
      it("should have correct type", () => {
        const backend = new QmdMemoryBackend();
        expect(backend.type).toBe("qmd");
      });

      it("should have human-readable name", () => {
        const backend = new QmdMemoryBackend();
        expect(backend.name).toBe("QMD (qmd index/query integration)");
      });
    });

    describe("capabilities", () => {
      it("should support read and write", () => {
        const backend = new QmdMemoryBackend();
        expect(backend.capabilities.readable).toBe(true);
        expect(backend.capabilities.writable).toBe(true);
      });

      it("should not support atomic writes", () => {
        const backend = new QmdMemoryBackend();
        expect(backend.capabilities.supportsAtomicWrite).toBe(false);
      });

      it("should not have built-in conflict resolution", () => {
        const backend = new QmdMemoryBackend();
        expect(backend.capabilities.hasConflictResolution).toBe(false);
      });

      it("should be persistent", () => {
        const backend = new QmdMemoryBackend();
        expect(backend.capabilities.persistent).toBe(true);
      });
    });

    describe("read", () => {
      it("should read memory from filesystem and return qmd backend identifier", async () => {
        await mkdir(join(tempDir, ".fusion", "memory"), { recursive: true });
        const memoryPath = longTermMemoryPath(tempDir);
        writeFileSync(memoryPath, "# Project Memory\n\nTest content", "utf-8");

        const backend = new QmdMemoryBackend();
        const result = await backend.read(tempDir);

        expect(result.content).toBe("# Project Memory\n\nTest content");
        expect(result.exists).toBe(true);
        expect(result.backend).toBe("qmd");
      });

      it("should return empty content when file does not exist", async () => {
        const backend = new QmdMemoryBackend();
        const result = await backend.read(tempDir);

        expect(result.content).toBe("");
        expect(result.exists).toBe(false);
        expect(result.backend).toBe("qmd");
      });

      it("should return empty content for empty file", async () => {
        await mkdir(join(tempDir, ".fusion", "memory"), { recursive: true });
        const memoryPath = longTermMemoryPath(tempDir);
        writeFileSync(memoryPath, "", "utf-8");

        const backend = new QmdMemoryBackend();
        const result = await backend.read(tempDir);

        expect(result.content).toBe("");
        expect(result.exists).toBe(true); // File exists, just empty
        expect(result.backend).toBe("qmd");
      });

      it("ignores legacy memory.md when long-term memory is missing", async () => {
        writeFileSync(legacyMemoryPath(tempDir), "legacy content", "utf-8");

        const backend = new QmdMemoryBackend();
        const result = await backend.read(tempDir);

        expect(result.content).toBe("");
        expect(result.exists).toBe(false);
      });

      it("reads only from long-term path when both long-term and legacy files exist", async () => {
        await mkdir(join(tempDir, ".fusion", "memory"), { recursive: true });
        writeFileSync(legacyMemoryPath(tempDir), "Legacy content", "utf-8");
        writeFileSync(longTermMemoryPath(tempDir), "New content", "utf-8");

        const backend = new QmdMemoryBackend();
        const result = await backend.read(tempDir);

        expect(result.content).toBe("New content");
        expect(result.exists).toBe(true);
        expect(result.backend).toBe("qmd");
      });
    });

    describe("write", () => {
      it("should write memory to filesystem and return qmd backend identifier", async () => {
        const backend = new QmdMemoryBackend();
        const result = await backend.write(tempDir, "# Memory\n\nContent");

        expect(result.success).toBe(true);
        expect(result.backend).toBe("qmd");

        // Verify file was actually written
        const memoryPath = longTermMemoryPath(tempDir);
        expect(existsSync(memoryPath)).toBe(true);
        expect(readFileSync(memoryPath, "utf-8")).toBe("# Memory\n\nContent");
      });

      it("should overwrite existing content", async () => {
        const memoryPath = longTermMemoryPath(tempDir);
        await mkdir(join(tempDir, ".fusion", "memory"), { recursive: true });
        writeFileSync(memoryPath, "Original content", "utf-8");

        const backend = new QmdMemoryBackend();
        await backend.write(tempDir, "Updated content");

        expect(readFileSync(memoryPath, "utf-8")).toBe("Updated content");
      });

      it("should create .fusion directory if missing", async () => {
        const newDir = join(tempDir, "new-project");
        await mkdir(newDir, { recursive: true });

        const backend = new QmdMemoryBackend();
        await backend.write(newDir, "# Memory");

        const memoryPath = longTermMemoryPath(newDir);
        expect(existsSync(memoryPath)).toBe(true);
      });

      it("should handle unicode content", async () => {
        const backend = new QmdMemoryBackend();
        const unicodeContent = "# プロジェクトメモリ\n\n日本語のテスト 🎉";
        
        await backend.write(tempDir, unicodeContent);
        
        const result = await backend.read(tempDir);
        expect(result.content).toBe(unicodeContent);
      });
    });

    describe("exists", () => {
      it("should return true when memory file exists", async () => {
        await mkdir(join(tempDir, ".fusion", "memory"), { recursive: true });
        const memoryPath = longTermMemoryPath(tempDir);
        writeFileSync(memoryPath, "Content", "utf-8");

        const backend = new QmdMemoryBackend();
        const result = await backend.exists(tempDir);

        expect(result).toBe(true);
      });

      it("should return false when memory file does not exist", async () => {
        const backend = new QmdMemoryBackend();
        const result = await backend.exists(tempDir);

        expect(result).toBe(false);
      });

      it("returns false when only legacy memory.md exists", async () => {
        writeFileSync(legacyMemoryPath(tempDir), "legacy content", "utf-8");

        const backend = new QmdMemoryBackend();
        await expect(backend.exists(tempDir)).resolves.toBe(false);
      });

      it("should return true for empty file", async () => {
        await mkdir(join(tempDir, ".fusion", "memory"), { recursive: true });
        const memoryPath = longTermMemoryPath(tempDir);
        writeFileSync(memoryPath, "", "utf-8");

        const backend = new QmdMemoryBackend();
        const result = await backend.exists(tempDir);

        expect(result).toBe(true);
      });
    });

    describe("qmd collection scoping", () => {
      it("uses a stable project-scoped collection name", () => {
        const collectionName = qmdMemoryCollectionName(tempDir);

        expect(collectionName).toMatch(/^fusion-memory-kb-memory-backend-test-[a-z0-9_-]+-[a-f0-9]{12}$/);
        expect(qmdMemoryCollectionName(tempDir)).toBe(collectionName);
      });

      it("builds qmd search args with the project collection filter", () => {
        const args = buildQmdSearchArgs(tempDir, { query: "agent memory", limit: 7 });
        const collectionName = qmdMemoryCollectionName(tempDir);

        expect(args).toEqual([
          "search",
          "agent memory",
          "--json",
          "--collection",
          collectionName,
          "-n",
          "7",
        ]);
      });

      it("builds qmd collection args for the project memory workspace", () => {
        const args = buildQmdCollectionAddArgs(tempDir);

        expect(args).toEqual([
          "collection",
          "add",
          join(tempDir, ".fusion", "memory"),
          "--name",
          qmdMemoryCollectionName(tempDir),
          "--mask",
          "**/*.md",
        ]);
      });

      it("builds qmd refresh commands in update then embed order", () => {
        expect(buildQmdRefreshCommands(tempDir)).toEqual([
          buildQmdCollectionAddArgs(tempDir),
          ["update"],
          ["embed"],
        ]);
      });

      it("refreshQmdProjectMemoryIndex runs collection add, update, and embed", async () => {
        const calls: Array<{ file: string; args: readonly string[] }> = [];
        const execFileAsync = vi.fn(async (file: string, args: readonly string[]) => {
          calls.push({ file, args });
          return { stdout: "", stderr: "" };
        });

        await refreshQmdProjectMemoryIndex(tempDir, { force: true, execFileAsync });

        /*
        FNXC:MemoryIndexTruth 2026-11-24-21:16 (RUFU-927): the collected command list gains the binding
        verification read in front of the add, because registering a collection was never evidence that it
        indexes this workspace. The ORDER is the contract this test owns and it stays: verify, register,
        update, embed. What the old expectation encoded — that a blind `add` is the first and only thing
        the engine asks of qmd — is the assumption that made a moved workspace's index unreachable.
        */
        expect(calls).toEqual([
          { file: "qmd", args: buildQmdCollectionShowArgs(tempDir) },
          { file: "qmd", args: buildQmdCollectionAddArgs(tempDir) },
          { file: "qmd", args: ["update"] },
          { file: "qmd", args: ["embed"] },
        ]);
      });

      it("refreshQmdProjectMemoryIndex is throttled to the refresh interval", async () => {
        vi.useFakeTimers();
        const execFileAsync = vi.fn(async () => ({ stdout: "", stderr: "" }));

        try {
          await refreshQmdProjectMemoryIndex(tempDir, { force: true, execFileAsync });
          await refreshQmdProjectMemoryIndex(tempDir, { execFileAsync });

          // Four children per refresh since RUFU-927: show, add, update, embed.
          expect(execFileAsync).toHaveBeenCalledTimes(4);

          vi.advanceTimersByTime(QMD_REFRESH_INTERVAL_MS + 1);
          await refreshQmdProjectMemoryIndex(tempDir, { execFileAsync });

          expect(execFileAsync).toHaveBeenCalledTimes(8);
        } finally {
          vi.useRealTimers();
        }
      });

      it("skips background qmd refreshes under Vitest by default", () => {
        expect(shouldSkipBackgroundQmdRefresh()).toBe(true);
      });

      it("uses the OpenClaw qmd package install command", () => {
        expect(QMD_INSTALL_COMMAND).toBe("bun install -g @tobilu/qmd");
      });

      it("installQmd runs the configured package install command", async () => {
        const execFileAsync = vi.fn(async () => ({ stdout: "", stderr: "" }));

        await expect(installQmd({ execFileAsync })).resolves.toBe(true);

        expect(execFileAsync).toHaveBeenCalledWith("bun", ["install", "-g", "@tobilu/qmd"], {
          timeout: 120_000,
          maxBuffer: 1024 * 1024,
        });
      });

      it("ensureQmdInstalled skips install when qmd is already available", async () => {
        const execFileAsync = vi.fn(async () => ({ stdout: "", stderr: "" }));
        const isAvailable = vi.fn(async () => true);

        await expect(ensureQmdInstalled({ execFileAsync, isAvailable })).resolves.toBe(true);

        expect(isAvailable).toHaveBeenCalledOnce();
        expect(execFileAsync).not.toHaveBeenCalled();
      });

      it("ensureQmdInstalled installs qmd when it is missing", async () => {
        const execFileAsync = vi.fn(async () => ({ stdout: "", stderr: "" }));
        const isAvailable = vi.fn()
          .mockResolvedValueOnce(false)
          .mockResolvedValueOnce(true);

        await expect(ensureQmdInstalled({ execFileAsync, isAvailable })).resolves.toBe(true);

        expect(isAvailable).toHaveBeenCalledTimes(2);
        expect(execFileAsync).toHaveBeenCalledWith("bun", ["install", "-g", "@tobilu/qmd"], {
          timeout: 120_000,
          maxBuffer: 1024 * 1024,
        });
      });

      it("clamps qmd result limits", () => {
        expect(buildQmdSearchArgs(tempDir, { query: "memory", limit: 999 })).toContain("20");
        expect(buildQmdSearchArgs(tempDir, { query: "memory", limit: 0 })).toContain("1");
      });

      /*
      FNXC:MemoryIndexTruth 2026-11-24-06:40 (RUFU-927):
      Acceptance for the binding verification — the read the card exists to add. Every case here is
      driven through the SAME injected `execFileAsync` seam the file already uses, so no live `qmd`
      binary is needed and the recorded call list is the evidence. The shapes are transcribed from
      measured qmd 2.9.0 answers on this host (`collection show` prints a `  Path:` line and exits 1
      with `Collection not found: <name>` when unregistered; `collection add` on a taken name prints
      `Collection '<name>' already exists.` and KEEPS the old binding).

      The command list IS the safety contract: a `collection drop/rename/clear/wipe` anywhere in it would
      mean the engine destroyed an index it did not create, which is operator-only authority by rule.
      */
      const qmdError = (message: string, stdout = "", stderr = "") => {
        const err = new Error(message) as Error & { code: number; stdout: string; stderr: string };
        err.code = 1;
        err.stdout = stdout;
        err.stderr = stderr;
        return err;
      };

      /** A `collection show` answer claiming this exact directory (the healthy shape). */
      const boundShowAnswer = (dir: string) =>
        [`Collection: ${qmdMemoryCollectionName(tempDir)}`, `  Path:     ${dir}`, "  Mask:     **/*.md"].join("\n");

      const destructive = /\b(drop|delete|remove|rename|clear|wipe|prune|reset)\b/i;

      it("builds the collection-show verification args from the project collection name", () => {
        expect(buildQmdCollectionShowArgs(tempDir)).toEqual([
          "collection",
          "show",
          qmdMemoryCollectionName(tempDir),
        ]);
      });

      it("classifies a collection bound to a stale path as drifted and never issues a destructive command", async () => {
        const calls: Array<readonly string[]> = [];
        // The moved-workspace signature: the name exists, but it indexes the pre-move directory.
        const stalePath = join(tempDir, "..", "moved-away", ".fusion", "memory");
        const execFileAsync = vi.fn(async (_file: string, args: readonly string[]) => {
          calls.push(args);
          if (args[0] === "collection" && args[1] === "show") {
            return { stdout: boundShowAnswer(stalePath), stderr: "" };
          }
          return { stdout: "", stderr: "" };
        });

        await refreshQmdProjectMemoryIndex(tempDir, { force: true, execFileAsync });

        expect(
          evaluateQmdCollectionBinding({
            expectedPath: memoryWorkspacePath(tempDir),
            reportedPath: parseQmdCollectionPath(boundShowAnswer(stalePath)),
          }),
        ).toBe("drifted");
        // The engine must NOT try to `add` over a drifted binding: qmd keeps the old path (measured), so
        // an add there is a no-op the old code mis-read as success. It stops at the honest verdict.
        expect(calls.filter((args) => args[0] === "collection" && args[1] === "add")).toEqual([]);
        // Drift is repaired ADDITIVELY: the engine never renames or drops a collection it did not create.
        for (const args of calls) {
          expect(args.join(" ")).not.toMatch(destructive);
        }
      });

      it("a missing collection triggers exactly one additive `collection add` for the live root", async () => {
        const calls: Array<readonly string[]> = [];
        const execFileAsync = vi.fn(async (_file: string, args: readonly string[]) => {
          calls.push(args);
          if (args[0] === "collection" && args[1] === "show") {
            throw qmdError("Command failed: qmd collection show", "", `Collection not found: ${qmdMemoryCollectionName(tempDir)}`);
          }
          return { stdout: "", stderr: "" };
        });

        await refreshQmdProjectMemoryIndex(tempDir, { force: true, execFileAsync });

        const adds = calls.filter((args) => args[0] === "collection" && args[1] === "add");
        expect(adds).toEqual([buildQmdCollectionAddArgs(tempDir)]);
        expect(adds[0]).toContain(join(tempDir, ".fusion", "memory"));
        expect(calls.filter((args) => args[0] === "collection" && args[1] === "show")).toHaveLength(1);
        for (const args of calls) expect(args.join(" ")).not.toMatch(destructive);
      });

      it("a genuinely already-bound collection issues no re-add at all", async () => {
        const calls: Array<readonly string[]> = [];
        const execFileAsync = vi.fn(async (_file: string, args: readonly string[]) => {
          calls.push(args);
          if (args[0] === "collection" && args[1] === "show") {
            return { stdout: boundShowAnswer(join(tempDir, ".fusion", "memory")), stderr: "" };
          }
          return { stdout: "", stderr: "" };
        });

        await refreshQmdProjectMemoryIndex(tempDir, { force: true, execFileAsync });

        // The probe REPLACES the blind add on the healthy path — it does not sit in front of it.
        expect(calls.filter((args) => args[0] === "collection" && args[1] === "add")).toEqual([]);
        expect(calls).toEqual([buildQmdCollectionShowArgs(tempDir), ["update"], ["embed"]]);
      });

      it("a `collection add` failure that is not an already-exists answer surfaces as a failure, not success", async () => {
        const execFileAsync = vi.fn(async (_file: string, args: readonly string[]) => {
          if (args[0] === "collection" && args[1] === "show") {
            throw qmdError("Command failed", "", `Collection not found: ${qmdMemoryCollectionName(tempDir)}`);
          }
          if (args[0] === "collection" && args[1] === "add") {
            // The text the OLD `/already exists|exists/i` matcher read as a successful registration.
            throw qmdError("Error: no index state exists for this collection path");
          }
          return { stdout: "", stderr: "" };
        });

        await expect(refreshQmdProjectMemoryIndex(tempDir, { force: true, execFileAsync })).rejects.toThrow(MemoryBackendError);
        // Refusing means update/embed never ran against an index that was never created.
        expect(execFileAsync.mock.calls.map((c) => (c[1] as readonly string[]).join(" "))).not.toContain("embed");
      });

      it("accepts qmd's own already-exists answer and re-verifies which directory it kept", async () => {
        const stalePath = join(tempDir, "..", "old-location", ".fusion", "memory");
        let showCount = 0;
        const execFileAsync = vi.fn(async (_file: string, args: readonly string[]) => {
          if (args[0] === "collection" && args[1] === "show") {
            showCount += 1;
            if (showCount === 1) {
              // First probe: genuinely unregistered for this (renamed) workspace's expected name.
              throw qmdError("Command failed", "", `Collection not found: ${qmdMemoryCollectionName(tempDir)}`);
            }
            // Re-probe after the already-exists answer: the registry holds a STALE binding, which is
            // exactly the state the old code reported as "registration succeeded".
            return { stdout: boundShowAnswer(stalePath), stderr: "" };
          }
          if (args[0] === "collection" && args[1] === "add") {
            throw qmdError(`Collection '${qmdMemoryCollectionName(tempDir)}' already exists.`);
          }
          return { stdout: "", stderr: "" };
        });

        // The drifted binding must not be laundered into a green registration: the engine re-reads the
        // binding AFTER the already-exists answer, which is the only way this state becomes visible at all
        // (the old code returned here as plain success). The re-probe is the observable proof.
        await expect(refreshQmdProjectMemoryIndex(tempDir, { force: true, execFileAsync })).resolves.toBeUndefined();
        expect(showCount).toBe(2);
        expect(
          evaluateQmdCollectionBinding({
            expectedPath: memoryWorkspacePath(tempDir),
            reportedPath: parseQmdCollectionPath(boundShowAnswer(stalePath)),
          }),
        ).toBe("drifted");
      });

      it("a missing qmd binary is reported as a failure instead of an empty registration success", async () => {
        const enoent = Object.assign(new Error("spawn qmd ENOENT"), { code: "ENOENT" });
        const execFileAsync = vi.fn(async () => {
          throw enoent;
        });

        await expect(refreshQmdProjectMemoryIndex(tempDir, { force: true, execFileAsync })).rejects.toThrow(/binary-missing/);
      });
    });

    describe("agent-memory registration uses the same precise answer", () => {
      it("no longer tolerates an unrelated failure whose text merely contains 'exists'", async () => {
        const calls: Array<readonly string[]> = [];
        const execFileAsync = vi.fn(async (_file: string, args: readonly string[]) => {
          calls.push(args);
          if (args[0] === "collection" && args[1] === "add") {
            const err = new Error("Error: no such index state exists") as Error & { code: number; stderr: string };
            err.code = 1;
            err.stderr = "the collection database does not exist";
            throw err;
          }
          return { stdout: "", stderr: "" };
        });

        await expect(
          refreshQmdAgentMemoryIndex(tempDir, "agent-xyz", { force: true, execFileAsync }),
        ).rejects.toThrow(/exists/);
        // A refused registration means the index was never built, so no embed was paid for.
        expect(calls.map((args) => args.join(" "))).not.toContain("embed");
      });

      it("still accepts qmd's real already-exists sentence", async () => {
        const calls: Array<readonly string[]> = [];
        const execFileAsync = vi.fn(async (_file: string, args: readonly string[]) => {
          calls.push(args);
          if (args[0] === "collection" && args[1] === "add") {
            const err = new Error(`Collection 'fusion-memory-agent-memory-x' already exists.`) as Error & { code: number; stderr: string };
            err.code = 1;
            err.stderr = "";
            throw err;
          }
          return { stdout: "", stderr: "" };
        });

        await expect(
          refreshQmdAgentMemoryIndex(tempDir, "agent-xyz", { force: true, execFileAsync }),
        ).resolves.toBeUndefined();
        expect(calls.map((args) => args.join(" "))).toContain("embed");
      });
    });
  });

  // ── Backend Registry ──────────────────────────────────────────────

  // Store original backends for cleanup
  const originalFileBackend = new FileMemoryBackend();

  describe("backend registry", () => {
    afterEach(() => {
      // Restore original backends after each test to prevent cross-test pollution
      registerMemoryBackend(new FileMemoryBackend());
      registerMemoryBackend(new ReadOnlyMemoryBackend());
    });

    describe("listMemoryBackendTypes", () => {
      it("should list all registered backends including qmd", () => {
        const types = listMemoryBackendTypes();
        expect(types).toContain("file");
        expect(types).toContain("readonly");
        expect(types).toContain("qmd");
      });
    });

    describe("getMemoryBackend", () => {
      it("should return backend by type", () => {
        const fileBackend = getMemoryBackend("file");
        expect(fileBackend).toBeInstanceOf(FileMemoryBackend);

        const readonlyBackend = getMemoryBackend("readonly");
        expect(readonlyBackend).toBeInstanceOf(ReadOnlyMemoryBackend);

        const qmdBackend = getMemoryBackend("qmd");
        expect(qmdBackend).toBeInstanceOf(QmdMemoryBackend);
      });

      it("should return undefined for unknown type", () => {
        const unknown = getMemoryBackend("unknown-backend");
        expect(unknown).toBeUndefined();
      });
    });

    describe("registerMemoryBackend", () => {
      it("should register custom backend", () => {
        const customBackend: MemoryBackend = {
          type: "custom",
          name: "Custom Backend",
          capabilities: {
            readable: true,
            writable: true,
            supportsAtomicWrite: false,
            hasConflictResolution: false,
            persistent: true,
          },
          async read(rootDir: string) {
            return { content: "custom", exists: true, backend: "custom" };
          },
          async write(rootDir: string, content: string) {
            return { success: true, backend: "custom" };
          },
        };

        registerMemoryBackend(customBackend);

        const retrieved = getMemoryBackend("custom");
        expect(retrieved).toBe(customBackend);

        const types = listMemoryBackendTypes();
        expect(types).toContain("custom");

        // Clean up custom backend
        // Note: We can't easily remove a backend, but subsequent tests use explicit settings
      });

      it("should allow overriding existing backend", () => {
        const overrideBackend: MemoryBackend = {
          type: "file",
          name: "Custom File Backend",
          capabilities: {
            readable: true,
            writable: true,
            supportsAtomicWrite: true,
            hasConflictResolution: false,
            persistent: true,
          },
          async read(rootDir: string) {
            return { content: "overridden", exists: true, backend: "file" };
          },
          async write(rootDir: string, content: string) {
            return { success: true, backend: "file" };
          },
        };

        registerMemoryBackend(overrideBackend);

        const retrieved = getMemoryBackend("file");
        expect(retrieved).toBe(overrideBackend);
      });
    });
  });

  // ── Settings Keys ─────────────────────────────────────────────────

  describe("settings keys", () => {
    it("should export correct settings key", () => {
      expect(MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE).toBe("memoryBackendType");
    });

    it("should export default backend type", () => {
      expect(DEFAULT_MEMORY_BACKEND).toBe("qmd");
    });
  });

  // ── Resolution Functions ──────────────────────────────────────────

  describe("resolveMemoryBackend", () => {
    it("should resolve qmd backend by default", () => {
      const backend = resolveMemoryBackend();
      expect(backend.type).toBe("qmd");
    });

    it("should resolve file backend when explicitly set", () => {
      const settings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "file" };
      const backend = resolveMemoryBackend(settings);
      expect(backend.type).toBe("file");
    });

    it("should resolve readonly backend when set", () => {
      const settings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "readonly" };
      const backend = resolveMemoryBackend(settings);
      expect(backend.type).toBe("readonly");
    });

    it("should resolve qmd backend when set", () => {
      const settings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "qmd" };
      const backend = resolveMemoryBackend(settings);
      expect(backend.type).toBe("qmd");
    });

    it("should fall back to qmd backend for unknown type", () => {
      const settings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "unknown" };
      const backend = resolveMemoryBackend(settings);
      expect(backend.type).toBe("qmd");
    });
  });

  describe("getMemoryBackendCapabilities", () => {
    it("should return qmd backend capabilities by default", () => {
      const caps = getMemoryBackendCapabilities();
      expect(caps.readable).toBe(true);
      expect(caps.writable).toBe(true);
      expect(caps.supportsAtomicWrite).toBe(false);
    });

    it("should return readonly capabilities when configured", () => {
      const settings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "readonly" };
      const caps = getMemoryBackendCapabilities(settings);
      expect(caps.readable).toBe(true);
      expect(caps.writable).toBe(false);
    });

    it("should return qmd capabilities when configured", () => {
      const settings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "qmd" };
      const caps = getMemoryBackendCapabilities(settings);
      expect(caps.readable).toBe(true);
      expect(caps.writable).toBe(true);
      expect(caps.supportsAtomicWrite).toBe(false);
      expect(caps.persistent).toBe(true);
    });
  });

  // ── Convenience Functions ────────────────────────────────────────

  describe("readMemory", () => {
    it("should read using qmd backend by default", async () => {
      await mkdir(join(tempDir, ".fusion", "memory"), { recursive: true });
      const memoryPath = longTermMemoryPath(tempDir);
      writeFileSync(memoryPath, "Test memory content", "utf-8");

      const result = await readMemory(tempDir);
      expect(result.content).toBe("Test memory content");
      expect(result.exists).toBe(true);
      expect(result.backend).toBe("qmd");
    });

    it("should return empty content when file does not exist", async () => {
      const result = await readMemory(tempDir);
      expect(result.content).toBe("");
      expect(result.exists).toBe(false);
    });

    it("should use configured backend", async () => {
      const settings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "readonly" };
      const result = await readMemory(tempDir, settings);
      expect(result.content).toBe("");
      expect(result.backend).toBe("readonly");
    });
  });

  describe("writeMemory", () => {
    it("should write using qmd backend by default", async () => {
      const result = await writeMemory(tempDir, "# Memory\n\nContent");
      
      expect(result.success).toBe(true);
      expect(result.backend).toBe("qmd");

      const memoryPath = longTermMemoryPath(tempDir);
      expect(readFileSync(memoryPath, "utf-8")).toBe("# Memory\n\nContent");
    });

    it("should throw when backend is read-only", async () => {
      const settings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "readonly" };
      
      await expect(writeMemory(tempDir, "Content", settings)).rejects.toThrow(MemoryBackendError);
    });

    it("should throw with correct error code for read-only", async () => {
      const settings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "readonly" };
      
      try {
        await writeMemory(tempDir, "Content", settings);
        expect.fail("Should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(MemoryBackendError);
        expect((err as MemoryBackendError).code).toBe("READ_ONLY");
      }
    });
  });

  describe("memoryExists", () => {
    it("should return false when file does not exist", async () => {
      const result = await memoryExists(tempDir);
      expect(result).toBe(false);
    });

    it("should return true when file exists", async () => {
      await mkdir(join(tempDir, ".fusion", "memory"), { recursive: true });
      const memoryPath = longTermMemoryPath(tempDir);
      writeFileSync(memoryPath, "Content", "utf-8");

      const result = await memoryExists(tempDir);
      expect(result).toBe(true);
    });

    it("should use configured backend", async () => {
      const settings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "readonly" };
      const result = await memoryExists(tempDir, settings);
      // Read-only backend always returns false (no file check)
      expect(result).toBe(false);
    });
  });

  // ── Integration Tests ──────────────────────────────────────────────

  describe("integration scenarios", () => {
    it("should handle backend switching via settings", async () => {
      // First, write with file backend
      await writeMemory(tempDir, "Initial content");
      expect(existsSync(longTermMemoryPath(tempDir))).toBe(true);

      // Read with readonly backend (should still find the file even though it's read-only)
      // Note: readMemory doesn't check file existence for readonly - it just returns empty
      const readonlySettings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "readonly" };
      const readResult = await readMemory(tempDir, readonlySettings);
      expect(readResult.backend).toBe("readonly");
    });

    it("should maintain data across backend switches", async () => {
      // Write with file backend
      await writeMemory(tempDir, "Persistent content");

      // File should exist
      expect(existsSync(longTermMemoryPath(tempDir))).toBe(true);

      // Read back with file backend
      const fileSettings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "file" };
      const readResult = await readMemory(tempDir, fileSettings);
      expect(readResult.content).toBe("Persistent content");
    });

    it("should handle custom registered backend", async () => {
      const testBackend: MemoryBackend = {
        type: "test-backend",
        name: "Test Backend",
        capabilities: {
          readable: true,
          writable: true,
          supportsAtomicWrite: true,
          hasConflictResolution: false,
          persistent: true,
        },
        async read(_rootDir) {
          return { content: "test-content", exists: true, backend: "test-backend" };
        },
        async write(_rootDir, _content) {
          return { success: true, backend: "test-backend" };
        },
      };

      registerMemoryBackend(testBackend);

      const settings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "test-backend" };
      
      const backend = resolveMemoryBackend(settings);
      expect(backend.type).toBe("test-backend");

      const readResult = await readMemory(tempDir, settings);
      expect(readResult.content).toBe("test-content");
      expect(readResult.backend).toBe("test-backend");

      const writeResult = await writeMemory(tempDir, "new content", settings);
      expect(writeResult.success).toBe(true);
      expect(writeResult.backend).toBe("test-backend");
    });

    it("should handle QMD write-then-read round-trip via convenience functions", async () => {
      const qmdSettings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "qmd" };
      const testContent = "QMD test content for round-trip verification";

      // Write using QMD convenience function
      const writeResult = await writeMemory(tempDir, testContent, qmdSettings);
      expect(writeResult.success).toBe(true);
      expect(writeResult.backend).toBe("qmd");

      // Read using QMD convenience function
      const readResult = await readMemory(tempDir, qmdSettings);
      expect(readResult.content).toBe(testContent);
      expect(readResult.exists).toBe(true);
      expect(readResult.backend).toBe("qmd");
    });

    it("should handle QMD persistence cross-verification (QMD write, FileMemoryBackend read)", async () => {
      const qmdSettings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "qmd" };
      const testContent = "QMD persistence cross-verification content";

      // Write via QMD convenience function
      await writeMemory(tempDir, testContent, qmdSettings);

      // Read via direct FileMemoryBackend instance to verify filesystem delegation
      const fileBackend = new FileMemoryBackend();
      const fileResult = await fileBackend.read(tempDir);
      expect(fileResult.content).toBe(testContent);
      expect(fileResult.exists).toBe(true);
      expect(fileResult.backend).toBe("file"); // FileBackend reports "file"
    });

    it("should preserve content across backend switching (file to QMD)", async () => {
      const fileSettings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "file" };
      const qmdSettings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "qmd" };
      const testContent = "Shared storage content across backends";

      // Write via file backend
      await writeMemory(tempDir, testContent, fileSettings);

      // Read via QMD backend
      const qmdReadResult = await readMemory(tempDir, qmdSettings);
      expect(qmdReadResult.content).toBe(testContent);
      expect(qmdReadResult.backend).toBe("qmd");

      // Read back via file backend to verify consistency
      const fileReadResult = await readMemory(tempDir, fileSettings);
      expect(fileReadResult.content).toBe(testContent);
    });

    it("should correctly report memoryExists for QMD backend", async () => {
      const qmdSettings = { [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: "qmd" };

      // Initially should not exist
      const existsBefore = await memoryExists(tempDir, qmdSettings);
      expect(existsBefore).toBe(false);

      // Write via QMD
      await writeMemory(tempDir, "QMD exists test content", qmdSettings);

      // Now should exist
      const existsAfter = await memoryExists(tempDir, qmdSettings);
      expect(existsAfter).toBe(true);
    });
  });

  // ── Edge Cases ────────────────────────────────────────────────────

  describe("edge cases", () => {
    it("should handle empty content", async () => {
      await writeMemory(tempDir, "");
      const result = await readMemory(tempDir);
      expect(result.content).toBe("");
      expect(result.exists).toBe(true); // File exists, just empty
    });

    it("should handle unicode content", async () => {
      const unicodeContent = "# プロジェクトメモリ\n\n日本語のテスト content 🎉";
      await writeMemory(tempDir, unicodeContent);
      
      const result = await readMemory(tempDir);
      expect(result.content).toBe(unicodeContent);
    });

    it("should handle large content", async () => {
      const largeContent = "x".repeat(100000);
      await writeMemory(tempDir, largeContent);
      
      const result = await readMemory(tempDir);
      expect(result.content).toBe(largeContent);
    });

    it("should handle nested paths correctly", async () => {
      const nestedDir = join(tempDir, "sub", "project");
      await mkdir(nestedDir, { recursive: true });

      await writeMemory(nestedDir, "Nested content");
      
      const result = await readMemory(nestedDir);
      expect(result.content).toBe("Nested content");
      expect(existsSync(longTermMemoryPath(nestedDir))).toBe(true);
    });
  });

  // ── Capture seam (RUFU-068 Step 1) ─────────────────────────────────

  describe("capture seam", () => {
    it("accepts a backend with optional capture/endSession seams present", async () => {
      const captureBackend: MemoryBackend = {
        type: "capture-test",
        name: "Capture Test",
        capabilities: { readable: true, writable: true, supportsAtomicWrite: false, hasConflictResolution: true, persistent: true },
        async read(rootDir: string) { return { content: "", exists: false, backend: "capture-test" }; },
        async write(rootDir: string, content: string) { return { success: true, backend: "capture-test" }; },
        async capture(sessionId: string, events: MemoryCaptureEvent[]) {
          return { ok: true, inserted: events.length, deduped: 0 };
        },
        async endSession(sessionId: string) {},
      };
      // The seam is optional on the interface; a backend that declares it satisfies MemoryBackend.
      expect(captureBackend.capture).toEqual(expect.any(Function));
      expect(captureBackend.endSession).toEqual(expect.any(Function));
      const result = await captureBackend.capture!("sess-1", [{ event_type: "note", content: "x" }]);
      expect(result.ok).toBe(true);
      expect(result.inserted).toBe(1);
    });

    it("capture-event carries event-type / agent-name / session payload fields", () => {
      const evt: MemoryCaptureEvent = {
        event_type: "tool_use",
        content: "ran the build",
        agent_name: "executor",
        tool_name: "bash",
        metadata: { session_id: "CHAT-1" },
        created_at: "2026-08-16T06:00:00Z",
      };
      expect(evt.event_type).toBe("tool_use");
      expect(evt.agent_name).toBe("executor");
      expect(evt.tool_name).toBe("bash");
      expect(evt.metadata?.["session_id"]).toBe("CHAT-1");
    });

    it("exposes the capture-event-type union with message|tool_use|note", () => {
      const kinds: MemoryCaptureEventType[] = ["message", "tool_use", "note"];
      expect(kinds).toContain("message");
      expect(kinds).toContain("tool_use");
      expect(kinds).toContain("note");
    });

    it("captureMemory helper no-ops for a backend without the capture seam", async () => {
      const result = await captureMemory(tempDir, { memoryEnabled: true, memoryBackendType: "file" }, "sess-1", [{ event_type: "note", content: "x" }]);
      expect(result.ok).toBe(false);
      expect(result.inserted).toBe(0);
    });

    it("captureMemory resolves (never throws) when a capture backend throws", async () => {
      registerMemoryBackend({
        type: "throwing-capture",
        name: "Throwing Capture",
        capabilities: { readable: true, writable: true, supportsAtomicWrite: false, hasConflictResolution: true, persistent: true },
        async read(rootDir: string) { return { content: "", exists: false, backend: "throwing-capture" }; },
        async write(rootDir: string, content: string) { return { success: true, backend: "throwing-capture" }; },
        async capture() { throw new Error("backend down"); },
        async endSession() {},
      });
      const result = await captureMemory(tempDir, { memoryEnabled: true, memoryBackendType: "throwing-capture" }, "sess-1", [{ event_type: "note", content: "x" }]);
      expect(result.ok).toBe(false);
      expect(result.inserted).toBe(0);
    });

    it("exposes the capture seam from BOTH barrels (index + index.gate stay in sync)", () => {
      // Value exports (function/class) are runtime-verifiable here; the type-only
      // exports (MemoryCaptureEvent/Result/EventType, MemoryBackendErrorCode) are
      // asserted at compile time by the `import type` surface. Both barrels are
      // exercised so a one-sided barrel edit fails the gate build.
      expect(typeof captureMemoryIndex).toBe("function");
      expect(typeof captureMemoryGate).toBe("function");
      expect(MemoryBackendErrorIndex.name).toBe("MemoryBackendError");
      expect(MemoryBackendErrorGate.name).toBe("MemoryBackendError");
      expect(MemoryBackendErrorIndex).toBe(MemoryBackendErrorGate);
      // Reference the type-only members so an unused-import lint cannot fire and
      // a missing barrel export fails the typecheck.
      const _t1: MemoryCaptureEventIndex | MemoryCaptureEventGate | undefined = undefined;
      const _t2: MemoryCaptureResultIndex | MemoryCaptureResultGate | undefined = undefined;
      const _t3: MemoryCaptureEventTypeIndex | MemoryCaptureEventTypeGate | undefined = undefined;
      const _t4: MemoryBackendErrorCodeIndex | MemoryBackendErrorCodeGate | undefined = undefined;
      expect([_t1, _t2, _t3, _t4]).toHaveLength(4);
    });
  });
});

/*
FNXC:MemoryExcerptMarker 2026-12-17-21:01 (RUFU-822):
The shared bounded-excerpt helper is the ONE marker shape every retrieval surface appends. These
pins cover its whole contract: within-budget byte identity, the marker fitting inside the bound,
the omitted count, code-point safety, and idempotency under re-clamp. The barrel-parity case
mirrors the capture-seam pattern above: a name missing from either barrel binds undefined for the
gate consumer.
*/
describe("clampMemoryExcerpt (shared bounded-excerpt helper)", () => {
  it("returns within-budget input byte-identical with no marker", () => {
    const text = "a decision worth keeping, fully inside the bound";
    const result = clampMemoryExcerpt(text, text.length);
    expect(result.text).toBe(text);
    expect(result.truncated).toBe(false);
    expect(result.omittedChars).toBe(0);
    // One char of headroom behaves the same way.
    expect(clampMemoryExcerpt(text, text.length + 1).text).toBe(text);
  });

  it("marks an over-bound excerpt inside the bound with the omitted count and retrieval path", () => {
    const text = "x".repeat(1000);
    const result = clampMemoryExcerpt(text, 200);
    expect(result.text.length).toBeLessThanOrEqual(200);
    expect(result.truncated).toBe(true);
    expect(result.text).toContain("\u2026[truncated;");
    expect(result.text).toContain("chars omitted; fn_memory_get for the full entry]");
    // The count is the characters actually dropped: source length minus the kept text before the marker.
    const kept = result.text.slice(0, result.text.lastIndexOf("\u2026[truncated;"));
    expect(result.omittedChars).toBe(text.length - kept.length);
    expect(result.omittedChars).toBeGreaterThan(0);
  });

  it("never splits a code point and never emits a replacement character", () => {
    // Astral characters are 2 code units each; a bound that lands mid-pair must stop before it.
    const text = `${"y".repeat(90)}\u{1D49C}${"z".repeat(200)}`;
    const result = clampMemoryExcerpt(text, 120);
    expect(result.text).not.toContain("\uFFFD");
    expect(result.text.length).toBeLessThanOrEqual(120);
    // The marker's digits are stable for the same input (deterministic fixed point).
    expect(clampMemoryExcerpt(text, 120).text).toBe(result.text);
  });

  it("is idempotent: re-clamping a marked excerpt at a smaller bound adds no second marker", () => {
    const text = "x".repeat(1000);
    const first = clampMemoryExcerpt(text, 200);
    const second = clampMemoryExcerpt(first.text, 120);
    expect(second.text).toContain("\u2026[truncated;");
    expect(second.text.match(/\u2026\[truncated;/g)).toHaveLength(1);
    // Re-clamping at a LARGER bound than the marker's own input keeps the single marker too.
    const wider = clampMemoryExcerpt(first.text, 5000);
    expect(wider.text.match(/\u2026\[truncated;/g)).toHaveLength(1);
  });

  it("buildMemoryOmissionMarker is the single marker shape the helper appends", () => {
    const marker = buildMemoryOmissionMarker(42);
    expect(marker).toContain("42 chars omitted");
    expect(marker).toContain("fn_memory_get for the full entry");
    // A bound that leaves room for the marker: the appended text IS the shared marker shape with
    // the actual omitted count.
    const result: BoundedMemoryExcerpt = clampMemoryExcerpt("x".repeat(200), 120);
    expect(result.text.endsWith(buildMemoryOmissionMarker(result.omittedChars))).toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(120);
  });

  it("honors degenerate bounds without overflowing them", () => {
    const result = clampMemoryExcerpt("x".repeat(100), 0);
    expect(result.text).toBe("");
    expect(result.truncated).toBe(true);
    // A bound smaller than any usable marker falls back to a plain slice that fits the bound.
    const tiny = clampMemoryExcerpt("x".repeat(100), 5);
    expect(tiny.text.length).toBeLessThanOrEqual(5);
  });

  it("is re-exported from both barrels (gate-parity)", async () => {
    const indexModule = await import("../index.js");
    const gateModule = await import("../index.gate.js");
    expect(typeof indexModule.clampMemoryExcerpt).toBe("function");
    expect(typeof indexModule.buildMemoryOmissionMarker).toBe("function");
    expect(typeof gateModule.clampMemoryExcerpt).toBe("function");
    expect(typeof gateModule.buildMemoryOmissionMarker).toBe("function");
  });
});
