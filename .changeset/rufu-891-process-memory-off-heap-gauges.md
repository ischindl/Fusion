---
"@runfusion/fusion": minor
---

summary: `/metrics` now shows off-heap and Buffer memory beside RSS and heap, so one scrape says whether growth is the heap.
category: feature
dev: Adds the `fusion_system_process_external_bytes` and `fusion_system_process_array_buffers_bytes` gauges, rendered from the `process.memoryUsage()` reading the existing ~5s sampler tick already takes; no second probe, and the three pre-existing memory gauges keep their names, values and cadence.
