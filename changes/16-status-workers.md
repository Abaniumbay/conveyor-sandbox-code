---
section: Changed
---
With workers configured, `conveyor status` now ends each running step with ` on <worker>` or ` here` (on the coordinator), and each `active` entry of `conveyor status --json`, `GET /v1/status` and the operator `conveyor_status` tool has a `worker` field: the worker's name, or null on the coordinator. Without workers, nothing changes.
