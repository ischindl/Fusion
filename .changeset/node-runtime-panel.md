---
"@runfusion/fusion": minor
---

summary: Node details show a remote node's live runtime: in-flight tasks, active agents, and non-idle roster.
category: feature
dev: NodeDetailModal gains a "Node Runtime (live)" section for remote nodes, polling the node's own engine through the master wildcard proxy (/api/proxy/<nodeId>/api/metrics and /api/agents) every 15 s while open; api-node.ts adds fetchRemoteNodeMetrics/fetchRemoteNodeAgents built on api() because proxyApi's withNodeId strips the leading /api the wildcard target needs. Metrics are node-local truth; the roster is the shared agents table seen through the node. Local nodes render no section (the proxy refuses local nodes).
