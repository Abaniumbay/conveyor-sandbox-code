---
section: Added
---

`conveyor status` shows where each running step runs: with a `workers` endpoint configured, each line under `Runners:` ends with ` on <worker>` or ` here` (the coordinator). `conveyor status --json`, `GET /v1/status` and the operator `conveyor_status` tool give each `active` entry an `on` field: the worker name, or null.
