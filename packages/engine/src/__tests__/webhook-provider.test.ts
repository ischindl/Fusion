import { beforeEach, describe, expect, it, vi } from "vitest";

import { WebhookNotificationProvider } from "../notification/webhook-provider.js";

describe("WebhookNotificationProvider", () => {
  let provider: WebhookNotificationProvider;
  const fetchMock = vi.fn();

  beforeEach(() => {
    provider = new WebhookNotificationProvider();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  it("getProviderId returns webhook", () => {
    expect(provider.getProviderId()).toBe("webhook");
  });

  it("initialize stores config", async () => {
    await expect(
      provider.initialize({
        webhookUrl: "https://example.com/hook",
        webhookFormat: "slack",
        events: ["in-review"],
      }),
    ).resolves.toBeUndefined();

    expect(provider.isEventSupported("in-review")).toBe(true);
    expect(provider.isEventSupported("failed")).toBe(false);
  });

  it("initialize rejects missing URL", async () => {
    await expect(provider.initialize({ webhookFormat: "slack" })).rejects.toThrow("webhookUrl is required");
  });

  it("sendNotification formats Slack correctly", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
    await provider.initialize({ webhookUrl: "https://example.com/hook", webhookFormat: "slack" });

    await provider.sendNotification("in-review", { taskId: "FN-1", taskTitle: "My Task", event: "in-review" });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://example.com/hook",
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json" },
      }),
    );

    const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(requestInit.body));
    expect(body.text).toContain("My Task");
  });

  it("sendNotification formats Discord correctly", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
    await provider.initialize({ webhookUrl: "https://example.com/hook", webhookFormat: "discord" });

    await provider.sendNotification("in-review", { taskId: "FN-1", taskTitle: "My Task", event: "in-review" });

    const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(requestInit.body));
    expect(body.content).toContain("My Task");
  });

  it("sendNotification formats Generic correctly", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
    await provider.initialize({
      webhookUrl: "https://example.com/hook",
      webhookFormat: "generic",
      dashboardHost: "http://dash",
      projectId: "p1",
    });

    await provider.sendNotification("message:agent-to-user", {
      taskId: "FN-1",
      taskTitle: "My Task",
      event: "message:agent-to-user",
      metadata: {
        messageId: "msg-1",
        fromId: "agent-1",
        toId: "user:dashboard",
        fromName: "Triage Bot",
        toName: "Dashboard User",
        preview: "hello",
      },
    });

    const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const payload = JSON.parse(String(requestInit.body));
    expect(payload.event).toBe("message:agent-to-user");
    expect(payload.timestamp).toEqual(expect.any(String));
    expect(payload.task).toEqual({ id: "FN-1", title: "My Task" });
    expect(payload.metadata).toEqual(
      expect.objectContaining({
        messageId: "msg-1",
        fromId: "agent-1",
        toId: "user:dashboard",
        fromName: "Triage Bot",
        toName: "Dashboard User",
      }),
    );
    expect(payload.clickUrl).toBe("http://dash/?project=p1&task=FN-1#message-msg-1");
  });

  /*
  FNXC:WebhookPayload 2026-11-20-02:49 (RUFU-782):
  Task ids are project-local, so a generic-webhook receiver must be able to scope an event to a
  project without parsing `clickUrl`. RUFU-981 later made the key unconditional (`{ id: null }` when no
  project is bound), so its companion "absent when unconfigured" case was dropped here — the live
  negative case is `generic payload sends project.id null when no project is bound` below.
  */
  it("generic payload carries project.id alongside the existing top-level keys", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
    await provider.initialize({
      webhookUrl: "https://example.com/hook",
      webhookFormat: "generic",
      dashboardHost: "http://dash",
      projectId: "p1",
    });

    await provider.sendNotification("planning-awaiting-input", {
      taskId: "FN-9",
      taskTitle: "Parked card",
      event: "planning-awaiting-input",
      metadata: { pausedReason: "workflow-input:step-execute@1700000000000: Which branch?" },
    });

    const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const payload = JSON.parse(String(requestInit.body));
    expect(payload.project).toEqual({ id: "p1" });
    expect(payload.event).toBe("planning-awaiting-input");
    expect(payload.timestamp).toEqual(expect.any(String));
    expect(payload.task).toEqual({ id: "FN-9", title: "Parked card" });
    expect(payload.metadata).toEqual(
      expect.objectContaining({ pausedReason: expect.stringContaining("workflow-input:") }),
    );
  });

  it("sendNotification returns success on HTTP 200", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
    await provider.initialize({ webhookUrl: "https://example.com/hook", webhookFormat: "generic" });

    await expect(
      provider.sendNotification("in-review", { taskId: "FN-1", taskTitle: "My Task", event: "in-review" }),
    ).resolves.toEqual({ success: true, providerId: "webhook" });
  });

  it("sendNotification returns failure on HTTP error", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, statusText: "Internal Server Error" });
    await provider.initialize({ webhookUrl: "https://example.com/hook", webhookFormat: "generic" });

    await expect(
      provider.sendNotification("in-review", { taskId: "FN-1", taskTitle: "My Task", event: "in-review" }),
    ).resolves.toEqual({ success: false, providerId: "webhook", error: expect.stringContaining("500") });
  });

  it("sendNotification returns failure on network error", async () => {
    fetchMock.mockRejectedValue(new TypeError("network error"));
    await provider.initialize({ webhookUrl: "https://example.com/hook", webhookFormat: "generic" });

    await expect(
      provider.sendNotification("in-review", { taskId: "FN-1", taskTitle: "My Task", event: "in-review" }),
    ).resolves.toEqual({ success: false, providerId: "webhook", error: expect.any(String) });
  });

  it("isEventSupported returns true when no filter", async () => {
    await provider.initialize({ webhookUrl: "https://example.com/hook", webhookFormat: "generic", events: [] });
    expect(provider.isEventSupported("in-review")).toBe(true);
    expect(provider.isEventSupported("custom-event")).toBe(true);
  });

  it("isEventSupported filters by configured events", async () => {
    await provider.initialize({
      webhookUrl: "https://example.com/hook",
      webhookFormat: "generic",
      events: ["in-review", "merged"],
    });

    expect(provider.isEventSupported("in-review")).toBe(true);
    expect(provider.isEventSupported("failed")).toBe(false);
  });

  it("shutdown aborts requests", async () => {
    await provider.initialize({ webhookUrl: "https://example.com/hook", webhookFormat: "generic" });
    await provider.shutdown();

    await expect(
      provider.sendNotification("in-review", { taskId: "FN-1", taskTitle: "My Task", event: "in-review" }),
    ).resolves.toEqual({ success: false, providerId: "webhook", error: "Not initialized" });
  });

  it("describes a pull-request policy hold without calling it plan approval", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
    await provider.initialize({ webhookUrl: "https://example.com/hook", webhookFormat: "slack" });

    await provider.sendNotification("awaiting-approval", {
      taskId: "FN-1",
      taskTitle: "My Task",
      event: "awaiting-approval",
      metadata: { awaitingApprovalReason: "merge-blocked-by-policy" },
    });

    const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(requestInit.body)).text).toContain("Resolve the policy requirement, then retry the merge.");
  });

  it.each([
    ["in-review", "ready for review"],
    ["merged", "has been merged to main"],
    ["failed", "has failed and needs attention"],
    ["awaiting-approval", "needs your approval before implementation can start"],
    ["awaiting-user-review", "needs human review before it can proceed"],
    ["planning-awaiting-input", "is awaiting your input during planning"],
    ["cli-agent-awaiting-input", "has a CLI agent waiting for permission_request"],
    ["gridlock", "Pipeline gridlocked"],
    ["fallback-used", "Fusion recovered by switching from"],
    ["message:agent-to-user", "From: Triage Bot → You: hello"],
    ["message:agent-to-agent", "From: Triage Bot → To: Executor Bot: hello"],
    ["message:room", "In #Incident Room: Triage Bot: hello"],
    ["unknown-event", 'Event "unknown-event" for task My Task'],
  ])("message formatting for %s", async (event, expectedPart) => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
    await provider.initialize({ webhookUrl: "https://example.com/hook", webhookFormat: "slack" });

    await provider.sendNotification(event, {
      taskId: "FN-1",
      taskTitle: "My Task",
      event,
      metadata: {
        fromId: "agent-1",
        toId: "agent-2",
        fromName: "Triage Bot",
        toName: "Executor Bot",
        senderAgentId: "agent-1",
        senderName: "Triage Bot",
        roomId: "room-1",
        roomName: "Incident Room",
        preview: "hello",
        notificationKind: "permission_request",
      },
    });

    const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(requestInit.body));
    expect(body.text).toContain(expectedPart);
  });

  it("includes room metadata and room deep link for room notifications", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
    await provider.initialize({
      webhookUrl: "https://example.com/hook",
      webhookFormat: "generic",
      dashboardHost: "http://dash",
      projectId: "p1",
    });

    await provider.sendNotification("message:room", {
      event: "message:room",
      metadata: {
        messageId: "msg-room",
        roomId: "room-1",
        roomName: "Incident Room",
        senderAgentId: "agent-1",
        senderName: "Triage Bot",
        preview: "hello",
      },
    });

    const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const payload = JSON.parse(String(requestInit.body));
    expect(payload.metadata).toEqual(
      expect.objectContaining({
        roomId: "room-1",
        roomName: "Incident Room",
        senderAgentId: "agent-1",
        senderName: "Triage Bot",
      }),
    );
    expect(payload.clickUrl).toBe("http://dash/?project=p1&view=rooms&room=room-1#message-msg-room");
  });

  it("title fallback uses taskId and truncated description snippet", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
    await provider.initialize({ webhookUrl: "https://example.com/hook", webhookFormat: "slack" });

    const description = "a".repeat(220);
    await provider.sendNotification("failed", { taskId: "FN-1", taskDescription: description, event: "failed" });

    const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(requestInit.body));
    expect(body.text).toContain('Task "FN-1:');
    expect(body.text).toContain("...");
  });

  /*
  FNXC:NotificationWebhookPayload 2026-11-18-14:45:
  RUFU-981 slice 1. One Fusion instance hosts several projects and the Telegram plugin runs
  one bot across all of them, so the generic body must name the project instead of hiding it
  inside clickUrl. `project.id` is always present and null is the honest "no project bound"
  answer, because a receiver that has to branch on two body shapes is a receiver that
  silently mis-routes the second one.
  */
  it("generic payload names the configured project", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
    await provider.initialize({
      webhookUrl: "https://example.com/hook",
      webhookFormat: "generic",
      dashboardHost: "http://dash",
      projectId: "RUFU-PROJECT",
    });

    await provider.sendNotification("in-review", { taskId: "FN-1", taskTitle: "My Task", event: "in-review" });

    const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(requestInit.body));
    expect(body.project).toEqual({ id: "RUFU-PROJECT" });
  });

  it("generic payload sends project.id null when no project is bound", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
    await provider.initialize({ webhookUrl: "https://example.com/hook", webhookFormat: "generic" });

    await provider.sendNotification("in-review", { taskId: "FN-1", taskTitle: "My Task", event: "in-review" });

    const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(requestInit.body));
    expect(body.project).toEqual({ id: null });
  });

  /*
  FNXC:NotificationWebhookPayload 2026-11-18-14:45:
  The generic body used to discard the sentence formatMessage() had already built, which left
  a receiver to re-derive prose from metadata keys that differ per emitter. These fixtures are
  copied from the real NotificationService emission sites and deliberately set NO
  `metadata.message`, because none of the seven in-scope emitters writes that key: a fixture
  that set it would let a provider ship an empty `message` and stay green.
  */
  it.each([
    [
      "planning-awaiting-input",
      { taskId: "RUFU-782", taskTitle: "Telegram discussion channel", event: "planning-awaiting-input", metadata: { notificationDedupeKey: "workflow-transition:RUFU-782:awaiting-user-input", notificationKind: "workflow-awaiting-user-input", workflowStatus: "awaiting-user-input", pausedReason: "workflow-input:planning@1782751605619: Which files should this plan cover?" } },
      "is awaiting your input during planning",
    ],
    [
      "cli-agent-awaiting-input",
      { taskId: "RUFU-782", taskTitle: "Telegram discussion channel", event: "cli-agent-awaiting-input", metadata: { notificationDedupeKey: "workflow-transition:RUFU-782:awaiting-cli-approval", notificationKind: "workflow_cli_approval", workflowStatus: "awaiting-cli-approval", pausedReason: "workflow-cli-approval:bash" } },
      "has a CLI agent waiting for workflow_cli_approval",
    ],
    [
      "task-wedged",
      { taskId: "RUFU-782", taskTitle: "Telegram discussion channel", event: "task-wedged", metadata: { wedgeReason: "merge-blocker", reason: "the merge door is refusing this card", action: "clear the blocker or bypass the review lane", gate: "code-review", notificationDedupeKey: "task-wedge:episode-1" } },
      'Event "task-wedged"',
    ],
    [
      "message:agent-to-user",
      { taskId: "RUFU-782", taskTitle: "Telegram discussion channel", event: "message:agent-to-user", metadata: { messageId: "msg-1", fromId: "agent-ceo", fromType: "agent", fromName: "CEO", toId: "user:dashboard", toType: "user", toName: "Operator", type: "agent-to-user", preview: "Should I ship the outbound slice?" } },
      "From: CEO → You: Should I ship the outbound slice?",
    ],
    [
      "awaiting-approval",
      { taskId: "RUFU-782", taskTitle: "Telegram discussion channel", event: "awaiting-approval", metadata: { awaitingApprovalReason: "plan-review-replan-cap" } },
      "needs approval because Plan Review requested revisions repeatedly",
    ],
    [
      "awaiting-user-review",
      { taskId: "RUFU-782", taskTitle: "Telegram discussion channel", event: "awaiting-user-review" },
      "needs human review before it can proceed",
    ],
    [
      "failed",
      { taskId: "RUFU-782", taskTitle: "Telegram discussion channel", event: "failed" },
      "has failed and needs attention",
    ],
  ] as Array<[string, Record<string, unknown>, string]>) (
    "generic payload carries the provider sentence for %s without any metadata.message hint",
    async (event, payload, expectedPart) => {
      fetchMock.mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
      await provider.initialize({
        webhookUrl: "https://example.com/hook",
        webhookFormat: "generic",
        dashboardHost: "http://dash",
        projectId: "RUFU-PROJECT",
      });

      await provider.sendNotification(event, payload as never);

      const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(String(requestInit.body));
      expect(typeof body.message).toBe("string");
      expect(body.message.trim().length).toBeGreaterThan(0);
      expect(body.message).toContain(expectedPart);
      expect(body.metadata?.message).toBeUndefined();
    },
  );

  /*
  FNXC:NotificationWebhookPayload 2026-11-18-14:45:
  The new keys belong to the generic body only. slack and discord bodies are what existing
  receivers already parse, so these assert the WHOLE body with toEqual: a project or message
  key leaking into either format fails here rather than at someone else's webhook.
  */
  it("slack body stays exactly { text } and discord body stays exactly { content }", async () => {
    for (const [format, key] of [["slack", "text"], ["discord", "content"]] as const) {
      fetchMock.mockReset();
      fetchMock.mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
      provider = new WebhookNotificationProvider();
      await provider.initialize({
        webhookUrl: "https://example.com/hook",
        webhookFormat: format,
        dashboardHost: "http://dash",
        projectId: "RUFU-PROJECT",
      });

      await provider.sendNotification("in-review", { taskId: "FN-1", taskTitle: "My Task", event: "in-review" });

      const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(String(requestInit.body))).toEqual({
        [key]: 'Task "My Task" is ready for review',
      });
    }
  });
});
