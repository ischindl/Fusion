---
"@runfusion/fusion": minor
---

summary: Measured CPU and memory now appear beside a verification's declared bound and on the metrics endpoint.
category: feature
dev: Lane A reads the transient systemd scope cgroup (cpu.stat usage_usec, memory.peak with memory.current fallback) at the supervised child's close and appends a measured suffix to the resource bound line only when readable; otherwise the line stays byte-identical. Lane B adds fusion_system_supervised_child_processes and fusion_system_child_* families on GET /metrics from a ~15s census tick over the superviseSpawn registry. The kind label uses the closed core vocabulary (git, node, package-manager, shell, systemd-run, test-runner, other); honest absence applies: unmeasured usage families are omitted, never rendered as zero. No pid, path, or command text reaches any label or run-audit row.