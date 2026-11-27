/**
 * RUFU-929 Step 5 — the stop decision's quiesce seam is wired at the source.
 *
 * `EmbeddedPostgresLifecycle.stop()` asks the cluster who is connected before it
 * signals. The lifecycle cannot answer that about itself: the application's pools
 * are created by `startup-factory`/`connection.ts` and outlive it, so the factory
 * must hand the lifecycle a way to close them. These tests pin both halves — the
 * registry that drains them, and the construction site that supplies it — plus the
 * other side of the same boundary: an external (`DATABASE_URL`) boot reaches none
 * of the cluster-lifecycle vocabulary at all, because a foreign postmaster is not
 * Fusion's to stop.
 *
 * @module __tests__/postgres/startup-factory-quiesce.test.ts
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  drainPoolQuiescers,
  registerPoolQuiescer,
  type PoolQuiescer,
} from "../../postgres/startup-factory.js";

const here = dirname(fileURLToPath(import.meta.url));
const factorySource = readFileSync(
  resolve(here, "../../postgres/startup-factory.ts"),
  "utf8",
);

describe("startup-factory pool quiesce registry", () => {
  it("closes the newest pool first", async () => {
    // The last pool registered is the one carrying live application queries (the
    // bootstrap pools were already replaced), so it is the one whose backends the
    // census would otherwise count.
    const order: string[] = [];
    const list: PoolQuiescer[] = [];
    registerPoolQuiescer(list, async () => {
      order.push("bootstrap");
    });
    registerPoolQuiescer(list, async () => {
      order.push("runtime");
    });

    await drainPoolQuiescers(list);

    expect(order).toEqual(["runtime", "bootstrap"]);
  });

  it("closes every pool even when one of them throws", async () => {
    // One pool refusing to close must not leave the others open: the decision
    // downstream treats an un-quiesced lifecycle as unmeasured, and a partial
    // close would make that refusal look like a healthy idle cluster.
    const closed: string[] = [];
    const list: PoolQuiescer[] = [];
    registerPoolQuiescer(list, async () => {
      closed.push("first");
    });
    registerPoolQuiescer(list, async () => {
      throw new Error("pool stuck");
    });

    await expect(drainPoolQuiescers(list)).rejects.toThrow(/did not close/);
    expect(closed).toEqual(["first"]);
  });

  it("reports nothing when every pool closed", async () => {
    const list: PoolQuiescer[] = [];
    registerPoolQuiescer(list, async () => {});
    await expect(drainPoolQuiescers(list)).resolves.toBeUndefined();
  });

  it("tolerates a pool that was already closed by the normal shutdown path", async () => {
    // `PostgresConnections.close()` memoises its promise, so the same closer can
    // run from the seam and again from `shutdown()`. The registry relies on that
    // and adds no second guard of its own.
    let calls = 0;
    let memo: Promise<void> | undefined;
    const close = () => (memo ??= Promise.resolve().then(() => {
      calls += 1;
    }));
    const list: PoolQuiescer[] = [close];

    await drainPoolQuiescers(list);
    await drainPoolQuiescers(list);
    await close();

    expect(calls).toBe(1);
  });
});

describe("startup-factory supplies the lifecycle its quiesce seam", () => {
  it("passes quiesceLocalClients at every lifecycle construction site", () => {
    // The invariant is structural: a lifecycle built without the seam cannot
    // tell its own pooled backends from a stranger's, and would decline every
    // shutdown or, worse, treat an idle-looking census as trustworthy. There are
    // six `stopEmbeddedRuntime()` call sites and none of them can pass the seam
    // itself, so the construction site is the only place it can be attached.
    const sites = [...factorySource.matchAll(/new EmbeddedPostgresLifecycle\(\{/g)];
    expect(sites.length).toBeGreaterThan(0);
    for (const site of sites) {
      const block = factorySource.slice(site.index, site.index + 1500);
      expect(block).toContain("quiesceLocalClients:");
    }
  });

  it("drains the registry the lifecycle was handed, not a copy of it", async () => {
    // Pools register themselves as they appear, some after the lifecycle was
    // built, so the seam must read the same live array the boot result carries.
    const list: PoolQuiescer[] = [];
    const seam = () => drainPoolQuiescers(list);
    let closed = false;
    registerPoolQuiescer(list, async () => {
      closed = true;
    });

    await seam();

    expect(closed).toBe(true);
  });
});

describe("startup-factory: external mode touches no cluster lifecycle surface", () => {
  /*
  FNXC:ClusterOwnership 2026-11-24-16:49 (RUFU-929):
  "A foreign server's postmaster is not ours to stop" is only true as long as no
  claim, census, decision, or signal call sits outside the embedded branch. This
  is a structural guard over the code (identifiers, not prose — comments are
  stripped first, so the FNXC note that names these functions cannot satisfy it):
  it fails the moment anyone reaches for the cluster vocabulary directly from the
  factory, which would put an external `DATABASE_URL` deployment one refactor away
  from someone signalling a database Fusion does not own.
  */
  const codeOnly = factorySource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

  for (const entryPoint of [
    "claimClusterOwnership",
    "releaseClusterClaim",
    "readClusterClaim",
    "probeClusterClients",
    "decideClusterStopAction",
    "deliverClusterShutdown",
    "withClusterLifecycleLock",
  ]) {
    it(`never calls ${entryPoint} from the factory itself`, () => {
      expect(codeOnly).not.toContain(entryPoint);
    });
  }

  it("builds the lifecycle only inside the embedded-mode arm", () => {
    // For every construction site, the nearest preceding mode test must be the
    // embedded one. Move the construction into the external arm — or add a second
    // site after an external check — and this fails rather than shipping a boot
    // that claims a database it merely connects to.
    const sites = [...factorySource.matchAll(/new EmbeddedPostgresLifecycle\(/g)];
    expect(sites.length).toBeGreaterThan(0);
    for (const site of sites) {
      const before = factorySource.slice(0, site.index);
      const embeddedGuard = before.lastIndexOf('mode === "embedded"');
      const externalGuard = before.lastIndexOf('mode === "external"');
      expect(embeddedGuard).toBeGreaterThan(-1);
      expect(embeddedGuard).toBeGreaterThan(externalGuard);
    }
  });
});
