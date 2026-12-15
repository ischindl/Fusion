/*
FNXC:CliColdImportTimeout 2026-12-15-20:55 (RUFU-1488):
The case `project commands > exports all project command functions` timed out at Vitest's
default 5000 ms budget on every recorded sighting: the first test in the file pays the cold
transform of the FIRST generic command module an isolated CLI test file imports, and the
`@fusion/core` barrel edge of commands/project.ts costs ~4.9 s of transform on a loaded host
(register: docs/solutions/test-failures/suite-only-flakes-observed-register.md). The repair
belongs at the shared seam, NOT in either test file, so this setup module imports the command
graph during Vitest setup: `vi.resetModules()` in the test file clears execution registries but
not Vite's transform cache, which is exactly what this warm import pre-pays. CLI-local on
purpose - the core-owned shared setup file must not leak a CLI command import into every
package's lane.
*/
import "../commands/project.js";

export {};