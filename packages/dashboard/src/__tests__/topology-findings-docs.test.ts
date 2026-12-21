// @vitest-environment node

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "../../../../");

function readDoc(relativePath: string): string {
  return readFileSync(path.join(repoRoot, relativePath), "utf8");
}

/*
FNXC:TopologyFindingsDocs 2026-12-21-00:10:
The RUFU-1424 topology findings document must not silently disappear or leave the docs index.
This contract pins the document's existence, its three finding headings, the verbatim Slovak
operator clauses, the key evidence anchors, and the index row in docs/README.md. It is a subset
contract over headings and required literals — deliberately not a full-document snapshot — so
broadening it is a separate decision.
*/
describe("topology findings documentation contract", () => {
  it("pins the RUFU-1424 findings document, its headings, clauses, and evidence anchors", () => {
    const findingsDoc = readDoc("docs/findings/rufu-1424-topology-role-config-node-identity.md");
    const docsIndex = readDoc("docs/README.md");

    // The document exists and names the task ID.
    expect(findingsDoc).toContain("RUFU-1424");

    // The three finding headings.
    for (const heading of [
      "## Finding 1 — `managed_docker_nodes` is node provisioning, not a workflow sandbox",
      "## Finding 2 — The dashboard belongs to the role/config layer",
      "## Finding 3 — Node identity must be deterministic",
    ]) {
      expect(findingsDoc).toContain(heading);
    }

    // The three verbatim Slovak operator clauses.
    for (const clause of [
      "managed_docker_nodes je node provisioning (nie workflow sandbox)",
      "dashboard patri do role/config vrstvy",
      "node identity musi byt deterministicka",
    ]) {
      expect(findingsDoc).toContain(clause);
    }

    // Key evidence anchors.
    for (const anchor of [
      "managed_docker_nodes",
      "DockerProvisioningService",
      "resolveNodeRunMode",
      "randomUUID",
      "resolveEngineIncarnationId",
    ]) {
      expect(findingsDoc).toContain(anchor);
    }

    // The index row in docs/README.md.
    expect(docsIndex).toContain(
      "](./findings/rufu-1424-topology-role-config-node-identity.md)",
    );
  });
});
