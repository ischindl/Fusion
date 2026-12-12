import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NotificationService } from "../../notification/notification-service.js";
import {
  registerNotificationServiceForProject,
  unregisterNotificationServiceForProject,
  getNotificationServiceForProject,
  getActiveNotificationService,
} from "../notifier.js";
import { schedulerLog } from "../../logger.js";

/*
FNXC:WedgeNotificationRouting 2026-12-11-00:52:
Regression suite for the project-keyed notification-service registry introduced by RUFU-720.
The defect this pins: a single process-global pointer owned by the last-constructed
NtfyNotifier made every other project's wedge/stall dispatch read a foreign
project-scoped store, so live rows answered TaskNotFoundError and the alerts died
("wedge live-read failed (not found)" - 274 era hits including live cards).
*/

function fakeService(label: string): NotificationService {
  return { __label: label } as unknown as NotificationService;
}

describe("notifier project registry (RUFU-720)", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // Reset the registry between cases by unregistering everything the suite registered.
    for (const id of ["proj-a", "proj-b", "proj-c"]) {
      unregisterNotificationServiceForProject(id);
    }
    warnSpy = vi.spyOn(schedulerLog, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves two registered projects to their own instances and never to the sibling", () => {
    const a = fakeService("a");
    const b = fakeService("b");
    registerNotificationServiceForProject("proj-a", a);
    registerNotificationServiceForProject("proj-b", b);

    expect(getNotificationServiceForProject("proj-a")).toBe(a);
    expect(getNotificationServiceForProject("proj-b")).toBe(b);
  });

  it("resolves an unregistered project id to undefined, never a foreign service, and warns at most once per project inside the throttle window", () => {
    vi.useFakeTimers();
    try {
      const b = fakeService("b");
      registerNotificationServiceForProject("proj-b", b);

      expect(getNotificationServiceForProject("proj-a")).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const firstWarn = warnSpy.mock.calls[0][0] as string;
      expect(firstWarn).toContain("proj-a");
      expect(firstWarn).toContain("1 registered");

      // A second miss inside the cooldown window does not warn again.
      expect(getNotificationServiceForProject("proj-a")).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // A different unregistered project id warns on its own signature.
      expect(getNotificationServiceForProject("proj-c")).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an empty registry on the legacy activeNotificationService for a no-projectId call", () => {
    // Registry is empty here (beforeEach unregistered everything). A single-project
    // construction must be unchanged: the resolver answers the legacy global.
    expect(getNotificationServiceForProject()).toBe(getActiveNotificationService());
    expect(getNotificationServiceForProject("proj-missing")).toBe(getActiveNotificationService());
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("ignores undefined/blank projectIds at registration so single-project tests cannot pollute the registry", () => {
    const legacy = fakeService("legacy");
    registerNotificationServiceForProject(undefined, legacy);
    registerNotificationServiceForProject("   ", legacy);
    registerNotificationServiceForProject("", legacy);

    // With no registered entry, every lookup still answers the legacy global.
    expect(getNotificationServiceForProject()).toBe(getActiveNotificationService());
    expect(getNotificationServiceForProject("   ")).toBe(getActiveNotificationService());
  });

  it("treats unregister with a mismatched instance as a no-op and a matching one as removal", () => {
    const a = fakeService("a");
    const replacement = fakeService("a-replacement");
    registerNotificationServiceForProject("proj-a", a);

    // A stale instance's unregister must not remove a newer registered instance.
    unregisterNotificationServiceForProject("proj-a", replacement);
    expect(getNotificationServiceForProject("proj-a")).toBe(a);

    // The currently-registered instance removes its own entry.
    unregisterNotificationServiceForProject("proj-a", a);
    expect(getNotificationServiceForProject("proj-a")).toBeUndefined();
  });
});