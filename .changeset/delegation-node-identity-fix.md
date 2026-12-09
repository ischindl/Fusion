---
"@runfusion/fusion": patch
---

summary: Fixed remote-node identity resolution so a node no longer refuses tasks routed to itself (delegation precondition).
category: fix
dev: New core helpers resolveConfiguredNodeName()/resolveLocalRegistryNodeId() resolve a configured node NAME first (a named node owns its registry row regardless of type) and fall back to the type=local row only when no name matches. Wired into InProcessRuntime.start() so the localNodeId that decideNodeDispatch compares against the routed target is the node's OWN id, not the central's. No-op on the central and on an unnamed node; a named node still behaves as before until it is pointed at shared postgres.
