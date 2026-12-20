# Changelog

All notable changes to Conveyor are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/) (before 1.0, a minor version may break compatibility).
Releases are published from tags by `.github/workflows/release.yml`; see
[docs/releasing.md](docs/releasing.md).

## [Unreleased]

See [changes/](changes/) and run `bun run changelog` to preview unreleased entries.

## [0.30.0] - 2026-12-20

Work can now run on other machines. A machine joins as a worker over one outgoing connection, and script steps and Claude Code or Codex agents run there in rootless Podman containers. The coordinator keeps every credential and is the only one that pushes code.

You decide which worker accepts which repository and which stages go there. Nothing changes until you configure `workers`. An agent's session and uncommitted files follow it from machine to machine. Workers install as a service, follow the coordinator's release and can be drained. Start with docs/workers.md.

### Added

- Other machines can join an installation as workers. Set `workers.url` (and a reverse proxy to `workers.listen`), create a single-use token with `conveyor worker enroll <name>`, then run `conveyor worker join <url>` and `conveyor worker` on the new machine. `conveyor worker list` and the dashboard's System panel show which workers are connected, and `conveyor worker revoke <name>` ends a worker's access. See [docs/workers.md](docs/workers.md). Nothing changes unless `workers` is configured.

- Script steps can run on a worker. Set `settings.placement: remote` at the root, a repository, a native stage or a step, and a `script.run` step with an image runs in rootless Podman on a connected worker; its output, result and changes come back as if it had run on the coordinator. `conveyor config check` names every step that cannot run there, and why. The default stays `local`, so nothing changes until you set it. See [docs/workers.md](docs/workers.md).

- You decide which worker runs what. `workers.machines.<name>` lists the repositories a worker accepts (none by default, and public ones only with `publicRepositories: true`), its labels, slots, and the memory and CPUs of one job. `settings.placement` also takes `prefer-remote`, which runs a step on this machine when no worker is free, and labels: `{ where: remote, labels: [fast] }`. A `remote` step now waits for a worker and the item says what is missing. Steps on workers take no slot of `settings.runners`. The dashboard shows each worker's steps, and an item's Journey shows which worker ran each step. See [docs/workers.md](docs/workers.md).

  `settings.resources: { memory: 2GiB, cpus: 1.5 }` limits the container of a script step, on this machine too.

- Agents can run on workers. A native stage (or a repository, or the root) with `settings.image` and `settings.placement: remote` or `prefer-remote` now sends its Claude Code and Codex runs to a worker, which needs the harness installed but no login: model requests and Conveyor's tools go through the coordinator, so no credential leaves it. Commits, uncommitted files and the session come back, and the next run can be on another machine. pi agents keep running on this machine. `settings.resources` now also limits the container of an agent run, on this machine too. `conveyor config check` names every agent that could never run where it is placed. See [docs/workers.md](docs/workers.md#run-an-agent-on-a-worker).

- Workers can be operated like the service itself. `sudo conveyor worker install` runs a worker as a systemd service under a non-root account, and `conveyor worker doctor` names what a machine still needs, with the fix for each. Such a worker follows the coordinator's release by itself, after its running jobs ended. `conveyor worker drain <name>` and `conveyor worker resume <name>`, also in the dashboard's System panel, keep new jobs away from a worker. A worker removes images, package caches and commits that no job used for 30 days or that take too much room, and everything of a repository it no longer has. Its warnings and errors appear in the coordinator's log. See [docs/workers.md](docs/workers.md#operate-a-worker).

### Changed

- An agent that asked a question can go on from its session on any machine: on another worker, or back on this one, with its commits and uncommitted files. A container run now sees only the session it resumes, not the harness's whole session folder. When the stored session is missing, damaged or larger than 32 MiB, the agent starts a new one with the question and its answer instead of failing, and the item's conversation says why.

### Fixed

- Interrupting a step or an agent that runs in a Podman container now ends the container at once. Before, Podman waited up to ten seconds more, and Conveyor could report that the container could not be removed.

## [0.29.0] - 2026-12-19

Runs can now execute in container images. A repository, stage or script step names an OCI image with settings.image, and its script steps and agent runs start in a container of it under Docker or rootless Podman, with the same network policy and no fallback to the host; without an image nothing changes. This release also adds quality gates: CI can publish a quality report that a gate checks, and changes to protected paths can wait for a person's approval. It fixes sandboxed script steps that could not start on a standard install.

### Added

- Repositories can configure `ci.quality: { artifact, path }` beside `ci.junit` to point at a version 1 quality report (`quality-report.json`) produced by CI. The report is read from the completed workflow run at the change head, validated against strict bounds (decoded bytes, check, violation and text lengths), and reported as none, one valid, multiple or one unusable match without echoing report content. `conveyor config check` lists the quality locator per repository. JUnit evidence is unchanged.

- New opt-in exit-gate check `change.protectedPathsApproved` holds a change for a superuser's approval when its current head touches a protected path. Configure it in the review stage with `with: { paths: [...] }` (glob patterns relative to the repository root); a repository can replace the list through `overrides.stages.review.exit-gate.<id>.with.paths`. The approval applies only to the head it was shown for, a new head that still touches a protected path waits for its own approval, and a changed-path list the code host cannot confirm as complete is retried as an infrastructure problem. The `gate.approve` command takes an optional `headSha`, and the board's approval form sends it. Existing configured, entry and board approvals are unchanged, and no packaged stage uses the check.

- `change.qualityPassed` is a new native gate check for repositories that set `ci.quality`. It waits until the current head's CI has registered and settled (an advisory CI need not be green), reads the head-bound quality report and fails with feedback when the report is missing, ambiguous or unusable, or when a check failed: each failed check is listed by id, title and summary, with up to 20 violations as `file:line message` (or `file message`). A head that moves while the report is read is re-evaluated, and a provider outage is retried as an infrastructure error. Add it to a custom gate. The check creates no quality record of its own; its outcome, including the failure feedback, is kept through the ordinary gate result path.

- The quality report has a `complexity` check: a TypeScript function that a change adds or touches fails when it exceeds the cyclomatic complexity, function length or parameter limit, unless it was already over that limit on the base branch and did not get worse. It measures with lizard, pinned in `quality/requirements.txt` and installed by the Check workflow; a missing or different lizard fails the check.

- `settings.image` (`reference`, optional `pull` of `missing` or `always`, optional `platform` of `linux/amd64` or `linux/arm64`) can now be set in the root `settings`, a repository's `settings`, a native stage's `settings` and the `settings` of a `script.run` step. The most specific level that sets it wins as a whole, and a step with `sandbox: false` has no image. Script steps and agent runs with an image run in a container of it instead of in Bubblewrap; without an image nothing changes.

- `settings.containerRuntime` (`engine` of `docker` or `podman`, optional `ociRuntime`) can now be set in the root `settings` and names the engine that runs the configured images; `config check` reports an error when a step has a `settings.image` and the root sets no `containerRuntime`. Before a run, the image is made present for the host platform (`linux/amd64` or `linux/arm64`) by its pull policy, and an image that requires another platform fails before any runtime call.

- A repository may set `settings.packageCache: { target: <absolute container path> }`. Its containerized `script.run` steps then mount the repository's own named volume, created on first use, read-write at `target`, so a package cache survives from one step to the next. Repositories never share a volume; without the setting nothing is mounted, and Bubblewrap and host steps ignore it. On Docker a short helper container first gives the volume's folder to the service user. The repository points its tools at the target through `settings.environment`.

- **Breaking:** `conveyor doctor` now checks the container runtime (`settings.containerRuntime`) and, for each distinct `settings.image` reference at any level, that it resolves for the host platform, using the same image preparation as a run. The runtime check accepts exactly what a run accepts: rootless Podman, or a Docker daemon that is neither rootless nor remaps user namespaces. Neither check runs when no `containerRuntime` or image is configured. A configuration with a container runtime or image that is missing, unsuitable, unresolvable or built for another platform now makes `doctor` report a failure and exit with a failing status, where it passed before; set up a supported engine, or fix the image reference or platform.

### Changed

- **Breaking:** The stage context no longer carries closed review history. `change.load` keeps open findings and open review threads (unresolved, or resolved with a new unanswered counted comment) in full and reports closed findings and settled threads only as counts (`closedFindings`, `settledThreads`), so the context stays bounded however many review rounds an item goes through; SQLite and `change.listFindings` still hold the full history. A context that is still over `settings.history.contextSummaryBytes` after compaction now stops the item as `error` on the first failed save, with a reason that names the largest context key, instead of being retried with backoff. To upgrade, read closed findings through `change.listFindings`, and raise `settings.history.contextSummaryBytes` if an item stops with a context-size reason.

- **Breaking:** `conveyor config check` now checks that each effective sandboxed native `script.run` step can be set up, without running it. It reports each step that cannot, by repository, stage and step with the reason (`--json`: `sandboxSetupErrors`, and `valid` is `false`), and exits 3 in text and JSON mode; an automation that relied on exit 0 for such a configuration now fails. Rejected are, for example, a script, readable file or writable root under a protected service location such as the service user's `~/.config` or `~/.local/share`, a missing readable file, and an interpreter that is not installed. To upgrade, fix the reported step (move the script, correct the path or install the interpreter), or set `sandbox: false` on a step that must run on the host. Steps with `sandbox: false`, skipped and legacy stages and the packaged placeholder scripts are not checked, and the repository folder stands in for the working folder, so a folder that does not exist yet is not an error.

- **Breaking:** A sandboxed native `script.run` step whose effective image is set (`settings.image`, with `settings.containerRuntime`) now runs in a container of that image instead of in Bubblewrap. The container mounts the working folder at `/workspace`, runs as the service user and receives only the configured environment. Its `writableRoots`, `toolchainPaths` and `readableFiles` are mounted at their own paths. It never joins the host network: without `agentEgress` it has no network at all, and with it only the allowed `httpsHosts` and the repository's `localServices`. Operators who configure an image must set a container runtime and run the service as a non-root user, with rootless Podman or a Docker daemon that is neither rootless nor remaps user namespaces. A step that needs the network needs `agentEgress` on its repository. A step that cannot prepare its image or start its container fails as an infrastructure error and never falls back to Bubblewrap or the host.

- **Breaking:** An agent run whose root, repository or native stage sets `settings.image` now starts its harness (Claude Code, Codex or pi) in a container from the most specific of those images, started by `settings.containerRuntime`, instead of in Bubblewrap. Before, agent runs ignored `settings.image`. The working folder is `/workspace`, the harness, the Conveyor MCP command and the configured MCP server commands are mounted read-only from the host, and the container reaches its MCP servers, the credential relay and the proxies through a run network holder. Any failure to prepare the image, set up the network or start the container is an infrastructure error retried under `settings.retries`; the run never falls back to Bubblewrap or the host. A run without an effective image keeps the Bubblewrap launch.

  What operators must do: an image set at the root or a repository now applies to agent runs too, so it must provide the libraries and tools the host harness needs (glibc, Bash, Node for pi), or be scoped to the script steps that need it with a native stage's `settings.image`. A pi agent, or a Codex login of an unsupported shape, cannot run in a container (the container never holds a real credential), and a linked worktree's Git access is limited to its own metadata, objects, refs and logs. See `docs/configuration.md`.

### Fixed

- Sandboxed script steps start again on a standard install. Conveyor keeps its own executable under `~/.local/share`, which the script sandbox protects, so a step failed with `script mount … would expose the protected service location …` unless the workspaces folder was also under `~/.local/share`. The sandbox now accepts that one executable, read-only; the folder around it stays protected.

- Loopback is always exempt from the egress proxy in a run network. `NO_PROXY` and `no_proxy` now always list `127.0.0.1`, `localhost` and `::1`, whether or not `localServices` is configured. Before, they were empty without a loopback forward, so tools that talk to a server on loopback inside the sandbox (for example `flutter test`) had their requests sent to the egress proxy, which refused them. No egress policy changes.

## [0.28.0] - 2026-12-18

Native script steps now run in the sandbox by default. A script.run step gets an empty filesystem with only its working folder, the script and what its configuration grants, a private home, and under agentEgress only the allowed hosts. Steps that need the host state it with sandbox: false, and config check lists them. config migrate --preserve-script-host keeps existing steps on the host while you upgrade.

### Added

- A native `script.run` step can state `with: { sandbox: false }` to opt out of sandboxing explicitly. In this release every script step still runs on the host, whether or not the setting is given. `conveyor config check` now lists each effective native script step by repository, stage and step as explicit or implicit host execution, and `config check --json` adds the same list as `scriptSteps`. `sandbox` accepts only a boolean.

- `conveyor config migrate --preserve-script-host --to <dir>` writes a separate configuration that explicitly keeps native script steps on the host. It marks steps in stage lists, named pipelines, and repository overrides with `with.sandbox: false`. You can remove the setting from individual steps.

### Changed

- **Breaking:** A native `script.run` step now runs confined in Bubblewrap by default, for both `apply` and `observe`: an empty filesystem with only the working folder, the script, `with.readableFiles`, and the `writableRoots` and `toolchainPaths` granted at the root, repository, stage and step (`with.settings`), a private `HOME` and `TMPDIR`, and, under repository `agentEgress`, the script network policy with the `httpsHosts` of the same levels. A step that cannot be set up fails as an infrastructure error and is retried; it never falls back to the host. `with: { sandbox: false }` is the only opt-out and keeps the previous host execution. `conveyor config check` and `--json` `scriptSteps` now list only steps with `sandbox: false`. To upgrade, run `conveyor config migrate --preserve-script-host --to <dir>` to keep existing steps on the host, then remove the setting step by step. Legacy script stages and check scripts are unchanged.

### Fixed

- `settings.history.contextSummaryBytes` now sets the most a stage context may take. Before, the service ignored it and always used 65536 bytes, so raising it could not unblock an item stopped with "Context for … is N bytes, over the 65536 byte limit". If you set a value below 65536, it now applies too: contexts larger than it are refused.

## [0.27.0] - 2026-12-14

Merged since v0.26.0:

- Codex relay runs use HTTP, not the Responses WebSocket (#813)
- config check and doctor show resolved MCP servers per repository (#812)
- MCP servers declare toolchain paths readable only in runs that use them (#811)
- doctor reports resolved toolchain paths and writable roots missing on the host (#810)
- config check prints resolved writable roots, toolchain paths and hosts (#809)
- Agent runs under agentEgress reach the resolved HTTPS hosts (#808)
- Agent runs write only the resolved writable roots (#807)
- Agent runs mount the resolved toolchain paths read-only (#806)
- Settings accept writableRoots, toolchainPaths and httpsHosts at every level (#805)
- Read-only agents get only the read-only tools of an MCP server (#804)
- MCP servers resolve through root, repository, stage, harness and agent settings (#803)

### Added

- `settings.mcpServers` is accepted at the root, in a repository, in a native stage, in a harness entry and on an agent. A run starts the servers resolved through those levels in that order: the last level naming a server wins, a level that sets some fields of a server changes just those, and `false` removes it (a later level can define it again). A partial definition no level defines fully is a configuration error. `agents.<id>.mcpServers` still works as the deprecated name of `agents.<id>.settings.mcpServers`, with a warning; setting both is an error.

- An MCP server definition accepts `toolchainPaths`, directories its command needs. They are readable read-only in the sandbox of the runs that resolve the server, and of no other run, without being listed in the repository's `agentToolchainPaths`. An entry that `agentToolchainPaths` would reject as protected is rejected with the server and path named. `config check` now warns, per repository, stage and server, when a resolved server's command is outside `/usr`, the repository's `agentToolchainPaths` and the server's own `toolchainPaths`.

- `settings.writableRoots`, `settings.toolchainPaths` and `settings.httpsHosts` are accepted at the root, in a repository, in a native stage, in a harness entry and on an agent. A run gets the union of those levels, each entry once. `agents.<id>.writableRoots`, `repositories.<id>.agentToolchainPaths.paths` and `repositories.<id>.agentEgress.httpsHosts` still work as the deprecated names of the `settings` keys, with a warning when the configuration loads. The packaged agents now use `settings.writableRoots`.

- `conveyor doctor` warns about a resolved toolchain path (naming the repository) or a resolved writable root of a write-capable agent (naming the agent) that does not exist on the host.

### Changed

- **Breaking:** A server definition accepts `readOnlyTools`, the tools a `read-only` agent may use, at the root, in a repository, in a native stage and in a harness entry. A `read-only` agent now starts only servers that have `readOnlyTools`, limited to that list; a server without it is withheld from that agent, and `config check` warns naming the agent and the server. A `workspace-write` agent is unchanged and ignores `readOnlyTools`. Operators who gave read-only agents MCP servers through `enabledTools` must add `readOnlyTools` to those servers above agent level, or those agents will no longer get them. Setting `readOnlyTools` on an agent is an error.

- `conveyor config check` lists the MCP servers each stage's agent starts, per repository. `conveyor doctor` probes each resolved MCP server once per repository that uses it, with that repository's definition and the sandbox of the run that starts it, and names the repository and the server in a failure; its checks are now named `mcp <repository>/<server>`.

- `config check` now prints, for each repository, stage and agent, the writable roots, toolchain paths and HTTPS hosts that run resolves (`none` when empty; read-only agents print no writable roots). For a repository without `agentEgress` that resolves HTTPS hosts, it states that the hosts have no effect.

### Fixed

- Codex runs routed through the credential relay start again. Codex opens the Responses API over a WebSocket, which the relay refuses, and with a ChatGPT login it does not fall back to HTTP, so every routed run failed before its first turn (`failed to connect to Responses WebSocket`, logged after a harmless `Failed to refresh token status=401`). A routed run now uses a model provider of Conveyor's own that matches Codex's `openai` provider but has WebSocket turned off.

## [0.26.0] - 2026-11-25

This release keeps an item's children and its dependencies apart. A child no longer inherits its parent's dependencies. Instead the scheduler holds back a work breakdown while any ancestor is blocked, and says so on the held-back item. `item.setDependencies` refuses relations that could deadlock a breakdown. Both changes are breaking for scripts that read `inheritedDependencies` from `get_item`. It also wakes CI and change waits from `gh event listen` instead of waiting for the next poll, keeps Codex and Claude Code logins on the host (refreshing them there), and finds linked tests whose names use escaped quotes or contain dots.

### Added

- While a CI or change wait of a repository is pending, Conveyor now runs one `gh event listen` process for it, so a completed check suite, a pull request review, a merge conflict or a new head wakes the wait at once instead of at its next poll. This needs no public URL, and the woken task still reads GitHub again, so its outcome is the one a poll gives. If `gh` is missing, too old or not logged in, or the listener exits, Conveyor logs one warning per failure, the waits keep polling at their interval, and the listener restarts with a backoff while a wait is pending.

### Changed

- Codex runs with a sandbox network no longer hold the real login. Codex is pointed at the credential relay through its `openai_base_url` setting and holds only a per-run placeholder; the host reads the real ChatGPT or API-key login for every request and refreshes an expired ChatGPT token itself. A login that cannot be routed (an unrecognised record, or a run without a network policy) keeps today's readable private copy, and the run logs a warning that says so.

- A parent's issue details no longer show an Acceptance criteria section. Each child in its children list shows its stage name, and a done child shows a green check mark. A parent whose children are all done still completes by the roll-up rule.

- **Breaking:** `item.setDependencies` now refuses the item itself, its children and deeper descendants, its parent and higher ancestors, and any set that would close a dependency cycle. The error names the offending numbers and nothing is written. Order children by setting dependencies on the children, not on the parent. Relations already stored are left as they are. The default refinement instructions state this rule.

- **Breaking:** A child's dependencies are now only the ones it declares. The operator MCP `get_item` no longer returns `inheritedDependencies`, and the board and item details no longer list inherited dependencies. Instead the scheduler does not start an item while any ancestor has an unmet dependency, and a held-back item shows a status line naming the nearest waiting ancestor, for example "Waiting: parent #12 is blocked by #9" (`get_item` returns it as `waiting`). Relations already stored are left as they are.

### Fixed

- A Claude Code harness that authenticates with `claude login` no longer stops delivering once the access token expires. Conveyor now refreshes the login on the host before forwarding a request and writes the renewed login back to the login file in `configDir`; the sandbox still never sees the access or refresh token. When the refresh token is revoked or missing, the run fails with a message to renew the login with `claude login` and is not retried; an unreachable refresh endpoint is retried as a transient failure. `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY` are not refreshed.

- The criterion test check now finds tests whose names are written with escaped quotes, backslashes or template literals, and it matches a plain test title containing a dot (such as `AC-1.2 does x`) as a whole name instead of splitting it. A malformed `\u{` escape in a linked test file no longer hangs or crashes the check.

## [0.25.0] - 2026-11-18

Claude Code runs authenticate through a host credential relay, so commands in the sandbox never see the real login. Pipelines can release dependents once a blocker passes a configured stage, planning agents can return an item to refinement, and the criterion test gate no longer requires a linked test for manual planned cases. Reports default to 30 days with a weekly first-pass rate.

### Added

- `item.dependenciesMet` accepts `with: { after: <stage> }`: a blocker counts as resolved once it has moved past that stage of its own pipeline, so dependents can start when a blocker has merged instead of waiting for it to be done. Without `after`, a blocker still counts only when closed or done. A blocker whose pipeline has no such stage counts only when closed or done, and the scheduler applies the same threshold.

- Every sandboxed run can have a host-side credential relay: a loopback endpoint inside the sandbox that forwards requests over verified TLS to one configured upstream, with the real credential (read on the host for each request) substituted for a random per-run placeholder. It works with or without `agentEgress` and adds no hosts to the egress allowlist.

- A planning agent can finish with `return-to-refinement` and a reason naming the criterion and the change it needs; the item returns to the refinement stage as a correction. It is refused without a reason or when the stages have no `refinement` stage.

### Changed

- **Breaking:** The Reports view and its API now default to the last 30 days instead of all time. Scripts or clients that read `/api/v1/views/reports` without a `period` and need the all-time report must pass `?period=all`. A new **By week** table shows delivered items, first-pass rate and average returns per item for each UTC ISO week of the selected period and repository.

- **Breaking:** Claude Code runs authenticate through the host credential relay: the run is always sandboxed with `ANTHROPIC_BASE_URL` set to the relay and only a per-run placeholder in `CLAUDE_CODE_OAUTH_TOKEN`. The real token or API key (or the service user's `.credentials.json`) stays on the host, and commands can no longer read the login file from `configDir` or a real credential from the harness's environment.

  Operators: a Claude Code agent in a repository without `agentEgress` used to run with the host network. It now runs in an isolated network with an empty host allowlist, so its commands cannot reach the internet. Add an `agentEgress` block with the `httpsHosts` its commands need (package registries, for example) to restore that access.

### Fixed

- A child created by work breakdown no longer loses its dependencies to a stale delivery, and an item found through a single delivery has its dependencies loaded before the scheduler can start it.

- Items parked for an in-progress slot advance whatever stage they are parked in, and a waiter whose next stage needs no slot advances at once, so changing the stage list no longer strands them.

- The criterion test gate no longer requires a linked test for planned cases of kind `manual` or planned cases of `[Manual]` criteria; every other planned case still needs one.

## [0.24.0] - 2026-11-17

This release adds a planning stage between refinement and implementation. A planning agent records a test plan for every acceptance criterion, implementers write those tests first and link each one to its planned case, and an implementer can return an item to planning when a case is wrong. The dashboard shows the plan beside the criteria. Configuration loading now rejects a stage that runs more than one agent, so each stage is one role; check your stages with `conveyor config check` before upgrading.

### Added

- Planning agents can record a test plan on an item with `item.setTestPlan`: numbered cases per acceptance criterion (`AC-n.m`, each with what it proves, the boundary, setup, action, expected outcome and kind) and constraints (`mustNotTouch`, `reuse`, `redLines`). The plan is kept in a managed Test Plan section of the issue body, `item.get` and the agent handover return it as `testPlan`, and the new `item.testPlanComplete` gate passes when every non-manual criterion has a planned case and the criteria have not changed since the plan was recorded.

- `change.recordCriterionTests` accepts a `caseId` on each linked test, naming the planned case it proves. A `caseId` that is not in the item's test plan is refused, and when an item has a test plan the criterion-test gate reports every planned case that has no linked test at the current head.

- Item details in the dashboard now show the item's recorded test plan beside its acceptance criteria: each planned case appears under its criterion with its id, kind and what it proves, followed by the plan's constraints. Items without a plan show no test plan section.

- An implementer can finish with status `return-to-planning` and a reason when a planned test case is wrong or impossible. Conveyor returns the item to the `planning` stage as a correction carrying that reason. The status is refused without a reason, or when the configured stages have no stage with id `planning`.

### Changed

- **Breaking:** Configuration loading now rejects a stage whose `actions` contain more than one `agent.run`, and `conveyor config check` and `conveyor doctor` report it. A stage is one role: move each further agent into its own stage (route its failures with `onFail`), or list fallbacks as `agents: [a, b]` on a single action. An installation that runs two agents in one stage fails to load until it does.

- The packaged stages now run a `planning` stage between work breakdown and implementation. Its packaged agent `tara` records the test plan, the `item.testPlanComplete` gate checks it, and the packaged implementer and reviewer instructions work from that plan. Installations that use the packaged stages gain the stage on upgrade; installations with their own stages are unchanged until they add one.

## [0.23.1] - 2026-11-15

A patch release with three fixes. Items whose next stage label was reconciled just before the advance was committed now start their next stage instead of sitting active with no run. Restarts with no stage running no longer wait out the shutdown timeout on open dashboard streams. Dashboard pages that load their own data, such as Reports, now show that they are loading instead of briefly showing the Board.

### Fixed

- An item whose next stage label was reconciled just before Conveyor committed the advance no longer sits `active` with no run. The periodic reconcile now starts any item waiting for its source whose labels already show its stage, without needing another change at the source.

- A restart with no stage running no longer waits out the shutdown timeout on an open dashboard live stream or steering event stream: both end when shutdown begins. When a shutdown does time out, the log now names the step it was in (service close, web server stop or MCP socket stop) and, during service close, the busy conditions still set.

- Opening Reports, Team, Operator, Accounts, Notifications or About on the dashboard now shows a loading indicator until that page's data arrives, instead of briefly showing the Board or an empty list. If the data cannot be loaded, the page says so and tries again.

## [0.23.0] - 2026-11-13

Agents can now run on the pi coding agent, and the operator's configuration alone decides what every run sees. Agent egress is a pure whitelist with no hosts refused by Conveyor itself, and every level of the configuration (root, repository, stage, harness entry, agent and script step) takes one `settings` block whose `settings.environment` lists exactly the environment variables a run gets. **Before upgrading**, check the two breaking changes below: harness login variables, credential-looking agent variables and scripts' inherited variables now follow only what `settings.environment` lists. Agents' `env`, `harnessSettings` and `codexConfig` keep working with a deprecation warning.

### Added

- Agents can run on the pi coding agent (the npm package `@earendil-works/pi-coding-agent`) through a harness entry with `type: pi`: `command` (default `pi`), `configDir` (the service's pi agent directory, default `~/.pi/agent`), and an optional `provider`. A provider API key goes in the harness entry's `settings.environment`, which the pi process receives and its commands never do. A pi agent runs `agent.run` stages in the same Bubblewrap filesystem sandbox as Codex and Claude Code, with a private copy of pi's login, Conveyor's own pi settings and MCP servers, no project-local `.pi/` configuration, tools that follow its access and `shell`, and session resume after an answered question. A pi agent at a usage or rate limit hands the stage to the next listed agent, and an invalid result goes back to the same session once for correction. `conveyor doctor` checks that each pi runner's command is pi's npm package with Node.js on `PATH`.

- pi agents now run in repositories with `agentEgress`. The pi process reaches only its runner's `controlPlaneHosts` through the run's control-plane proxy; its bash commands and the MCP servers it starts reach only the repository's `httpsHosts` and never receive pi's agent directory or the variables of the harness entry's `settings.environment`. A pi runner without `controlPlaneHosts` uses its `provider`'s hosts (`anthropic`, `openai`, `openai-codex`, `google` and `openrouter` are known); a pi runner used under `agentEgress` with neither fails configuration loading, naming the runner, so set `controlPlaneHosts` for other providers such as `azure`. `scripts/check-agent-egress.ts --runner <id> [--live]` now also verifies a pi runner. A pi runner's `command` may also be the launcher of pi's official installer (`~/.pi/agent/bin/pi`): Conveyor runs its current release with the installer's Node and mounts only that release, never the rest of `~/.pi/agent`, and `conveyor doctor` reports the release.

### Changed

- Agent egress is now a pure whitelist. Conveyor no longer refuses `api.github.com` and `uploads.github.com` on its own: agents reach a host only when you list it, in a repository's `agentEgress.httpsHosts` for their commands or in a runner's `controlPlaneHosts` for the harness itself, and nothing else. Configurations that worked before reach exactly the same hosts. Leave your code host's API out of the lists to keep agents acting on it only through Conveyor's tools. A pi runner with a GitHub Copilot login can now run under `agentEgress` by listing `api.github.com` and its plan's Copilot host in `controlPlaneHosts`. `scripts/check-agent-egress.ts` now probes a host the configuration does not list (`api.github.com` unless listed, else `example.com`).

- **Breaking:** Every level of the configuration may now hold a `settings` block with the same keys, inherited down to each run: the root `settings`, a repository's, a native stage's, a harness entry's and an agent's. Its first key, `settings.environment`, decides exactly which environment variables an agent run gets: each level's variables, the last definition of a name winning (root, repository, stage, harness, agent), a value as written or, when empty, the service's own value. Conveyor no longer filters variable names, and passes nothing it was not told to.

  What operators must check before upgrading:

  - **Harness login variables are no longer passed on their own.** Claude Code used to receive `ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` from the service's environment. A login stored by the harness's own login command keeps working with nothing to change. If you sign a harness in through a variable, list it in that harness entry's `settings.environment` (an empty value takes the service's); it reaches the harness only, never the commands it runs.
  - **An agent's `env` is no longer filtered.** A variable whose name looked like a credential (`*_TOKEN`, `*_SECRET`, `GH_*` and the like) used to be dropped silently; it now reaches the agent. Review your agents' `env` and remove anything the agent should not see.
  - **Reserved names are now errors.** `HOME`, `SHELL`, `TMPDIR`, any `CONVEYOR_*` name, and a harness's private directory (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`) may not be set at any level; `configDir` chooses a harness's directory.
  - **Proxy variables are passed as written.** The root default includes `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` from the service, now including any credentials in their URLs.

  Each agent run also gets `CONVEYOR_RUN_ID`, `CONVEYOR_REPOSITORY_ID`, `CONVEYOR_ITEM_ID`, `CONVEYOR_STAGE_ID` and `CONVEYOR_AGENT_ID`. Claude Code's commands now lose its own variables without `agentEgress` too.

- **Breaking:** Script runs (`script.run` steps, legacy script stages and legacy check scripts) no longer inherit the service's whole environment. A script now gets the root's, the repository's, the stage's and its step's `settings.environment` (the step's under `with: { settings: { environment } }`), the service's `HOME` and `TMPDIR`, and `CONVEYOR_RUN_ID`, `CONVEYOR_REPOSITORY_ID`, `CONVEYOR_ITEM_ID` and `CONVEYOR_STAGE_ID`. Before upgrading, check what your scripts read from the environment: a variable outside the root default (`USER`, `LOGNAME`, `PATH`, `TERM`, `COLORTERM`, `LANG`, `LC_ALL` and the proxy variables), such as `SSH_AUTH_SOCK`, `XDG_RUNTIME_DIR`, a token or a deploy setting, must be listed at one of those levels, with an empty value to take the service's.

### Deprecated

- An agent's `env` is now its `settings.environment`, an agent's `harnessSettings` (and the older `codexConfig`) are now the harness keys of its `settings`, and a pi runner's `credentialVariables` is now its harness entry's `settings.environment` (names with empty values). The old names keep working, with a warning from `config check`, `doctor` and the service log. A harness entry's `settings` also hold harness keys every agent of that harness inherits, such as Codex's `model_auto_compact_token_limit`.

## [0.22.0] - 2026-11-13

Agent harnesses are now fully self-contained plugins: Codex and Claude Code keep their own settings, environment and launch in their plugin folders, and the core no longer names either of them. This prepares Conveyor for further harnesses. Agent settings are now `harnessSettings` (`codexConfig` still works, with a deprecation warning), and `conveyor doctor`'s sandbox checks are renamed and apply to every harness.

### Changed

- **Breaking:** Each agent harness now inherits only its own variables from the service: Claude Code agents no longer receive the service's `CODEX_HOME`. Codex agents get the same environment, private Codex home, mounts and network policy as before. `conveyor doctor` now checks the bubblewrap namespaces and mounts that `agentEgress` needs whenever any agent runs on a harness, Claude Code included, not only when a Codex agent is configured, and the checks are renamed from `Codex egress namespaces` and `Codex egress mounts` to `Agent sandbox namespaces` and `Agent sandbox mounts` (their details now say "agent egress isolation"). **What to change:** a script that reads `conveyor doctor` output (for example `--json`) and matches the old check names must match the new ones.

### Deprecated

- An agent's settings for its harness are now `harnessSettings`, defined and validated by the harness plugin its runner's `type` names: Codex takes them as extra `-c key=value` settings with the same key rules as before, and Claude Code takes none, so any entry on a Claude Code agent is refused with an error naming the harness. `codexConfig` is deprecated: it keeps working as another name for `harnessSettings`, and `config check`, `doctor` and the service log warn about each agent that still uses it. Rename it to `harnessSettings`; an agent may not set both. The packaged agents use `harnessSettings`. Steering, the scheduled Operator, legacy stages and legacy checks now refuse a runner whose harness cannot run them with a message naming that harness, and only Codex agents are told how Codex code execution names Conveyor's tools.

## [0.21.0] - 2026-11-13

Conveyor is now a small core with replaceable plugins. GitHub (items, code, CI), Codex, Claude Code and the dashboard live in their own plugin folders behind small interfaces, provider and harness settings are validated by their plugins, and every event says whether it is a fact, an observation from a plugin or a trace of the service's own activity, with the event that caused it. Codex runs again where its own sandbox could not nest in Conveyor's, Claude Code agents run commands under agentEgress, and a pull request with a merge conflict no longer waits in the merge stage forever. Event sinks that read the github.* event names must switch to the new itemSource.*, code.* and ci.* names.

### Added

- Every event now has a class: `fact` (a change Conveyor recorded), `ingest` (what a plugin such as GitHub observed, for example a webhook delivery) or `trace` (what the service is doing). Two trace events show the service's own activity: `scheduler.decided` and `timer.fired`; traces are kept for a day. An event recorded in reaction to another names its cause, and `conveyor events --caused-by <seq>` follows the chain; `conveyor events --class` filters by class, and every line shows the class. Event sinks receive facts and observations by default; a sink can select traces with `classes` and events that may carry user-written text with `includeContent`.

- The Operator can record a short summary (at most 300 characters) of an item's current stop with `operator.recordStopSummary`. It is advice only and is read through the store as `currentStopSummary`, which returns nothing once the item resumes and stops again.

### Changed

- Item source, code host and CI provider settings are now defined by the plugin their `type` names: GitHub's `webhookPath`, `autoConfigureWebhook` and `webhookSecret`, and GitHub Actions' `triggers`, are validated by those plugins when the configuration loads. Existing configurations load unchanged. A provider `type` that no plugin provides is now reported as `no items plugin provides type "…"` with the types this build knows.

- **Breaking:** Webhook deliveries are now read by the provider's own plugin and recorded as provider-neutral events, so a second item source, code host or CI system can report the same events. The GitHub-named events are replaced:

  | Before | Now |
  | --- | --- |
  | `github.issueUpdated` | `itemSource.itemChanged` (adds `item` and `actors`: the issue as the delivery describes it and who changed it) |
  | `github.relationshipChanged` | `itemSource.relationsChanged` |
  | `github.ping` | `itemSource.pinged` |
  | `github.changeUpdated` | `code.changeUpdated` |
  | `github.ciUpdated` | `ci.runUpdated` (`pullRequests` is now `changes`) |

  Every one of them is an `ingest` event whose `source` is `github`. `itemSource.itemChanged` may carry the issue's title and body, so event sinks receive it only with `includeContent: true`. **What to change:** an event sink, script or `conveyor events --type` filter that matched the `github.*` names must use the new names, and a sink that needs `itemSource.itemChanged` must set `includeContent: true`. The webhook endpoint, its secrets and GitHub's webhook settings are unchanged; a refused delivery for another provider's repository now says "invalid webhook signature for this repository".

- Harness settings are now defined by the harness plugin a runner's `type` names: the Codex runner's `command`, `sandbox`, `automaticApprovals` and `controlPlaneHosts`, and the Claude Code runner's `command`, `configDir` and `controlPlaneHosts`, are validated by those plugins when the configuration loads, and the plugins decide which agents a harness can run. Existing configurations load unchanged and keep their configuration hash. A runner `type` that no harness provides is now reported as `no harness plugin provides type "…"` with the types this build knows.

- **Breaking:** The first diagnosed required-CI failure no longer re-runs the CI gate in place. It now follows the gate's configured `onFail` route (normally `return: implementation`), so the next attempt receives the failure report as feedback; without a route it uses the default exit-gate failure behaviour. A required-CI failure counts as repeated, and stops the item for intervention, only when the same failure is seen on a different head than the previous failed observation. Observing the same head again never counts as a repeat. If your pipeline relied on the in-place retry, set `onFail` on the CI gate to choose where a first failure goes.

- The dashboard's Blocking reason box shows the Operator's stop summary, or the first line of the recorded reason when there is none. **View full result** opens the complete reason and evidence in a separate dialog, and the Needs-you list shows the same summary or headline.

### Fixed

- Removing a workspace and the sweep of orphaned scratch directories now delete a scratch directory even when it holds read-only directories, such as Go module caches. Cleanup no longer stops after repeated permission errors.

- A run whose commands cannot start because the sandbox itself fails (for example `bwrap: No permissions to create a new namespace`) now ends as an infrastructure failure instead of a normal result. Conveyor retries it with the usual backoff and, once the retries are used up, stops the item with the sandbox error as the reason. This applies to Codex and Claude Code.

- Claude Code agents can run shell commands in repositories with `agentEgress`. The command prefix is now one per-run wrapper script instead of a space-joined command line that Claude Code could not execute. `scripts/check-agent-egress.ts` now invokes the prefix the way Claude Code does and accepts `--home` to load configurations that use `builtin:` includes.

- Claude Code agents under `agentEgress` can now run commands, hooks and MCP servers: the command prefix runs the one command string Claude Code gives it with `$SHELL -c` instead of treating it as a program name. **Behaviour change:** Conveyor now sets every agent's `SHELL` to bash (an absolute path it resolves) instead of passing on the operator's login shell, so agents behave the same on every host. Bash is a prerequisite and `conveyor doctor` reports it when missing. Before turning on `agentEgress` for Claude Code agents, run `bun scripts/check-agent-egress.ts <repository-id> --config <dir> --runner <runner-id> --live`, which starts the real Claude Code CLI in the run's namespace and fails unless an allowed host is reached and a refused host is refused.

- `check-agent-egress --live` now runs Claude Code with the runner's sign-in (its `configDir`, else `CLAUDE_CONFIG_DIR`, else `~/.claude`, mounted writable, plus `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`), so it must run as the account the service runs as. A CLI that is not signed in is reported as such, and a missing runner command names the command and the `PATH` searched.

- A pull request with a merge conflict no longer waits in the merge stage forever. When GitHub refused the merge, Conveyor checked mergeability against its stored copy of the pull request, which could still say "not computed yet" from before GitHub found the conflict, so it retried every 30 seconds instead of sending the item back to implementation. It now reads the pull request's current state from GitHub before deciding.

## [0.20.0] - 2026-11-09

Merged since v0.19.0:

- Deleted or transferred GitHub issues are detected and purged without a sync (#654)
- Items that lose their Conveyor labels stop at once and are purged (#651)
- agent.run falls back only for harness failures; invalid results are retried in-session (#653)
- Claude Code agents can run without a shell via `shell: false` (#652)
- Compiled builds start the confined agentEgress bridge with __bridge (#649)
- A failed agent MCP server is logged, noted on the item, and caught by doctor (#648)
- Pause is the conveyor:paused label and kills the running agent (#645)
- Workspace preparation is serialised per repository and never falls back to another agent (#644)
- Items have a Pause / Resume button and a striped paused look (#642)
- create_issue applies the created issue without a full repository sync (#639)
- Move GitHub Actions to their Node 24 releases

### Added

- Items have a Pause / Resume button on their board card and item page, and a paused card is drawn with a grey striped overlay and a "Paused" badge in both themes.

- An agent can set `shell: false` (default `true`). A Claude Code agent then runs without `Bash`; on a Codex agent it fails `config check`, because Codex reaches files only through its shell.

- A configured agent MCP server that exits or does not answer `initialize` at the start of a run is recorded in the run's technical log with its error, and the item's conversation gets one Conveyor note naming it. `conveyor doctor` now starts each agent's MCP servers inside its sandbox and fails when one does not answer.

### Changed

- Creating an issue with `create_issue` now records that issue from the create response alone, instead of running a full repository sync. It no longer lists the repository, re-reads permissions, redelivers missed webhooks or pings the webhook.

- **Breaking:** Pausing an item now adds the `conveyor:paused` label instead of removing the `conveyor` label. While the label is present the item is paused: its running agent is stopped, nothing new starts (stage, retry, follow-up or CI wait), and its `conveyor` and stage labels stay. Removing the label (`item resume`, the CLI, the operator MCP tool or a label edit on GitHub) continues the same stage from the interrupted step. Removing the `conveyor` label no longer pauses an item; it leaves Conveyor. `conveyor:paused` is created with the other system labels, and its name can be set with `labels.metadata.paused`. On upgrade the `paused_by_conveyor` column is dropped and items paused the old way are relabelled once with `conveyor` and `conveyor:paused`.

- **Breaking:** An issue with no Conveyor labels no longer exists for Conveyor, open or closed. When an item loses its `conveyor` label, or is closed without a merged change, Conveyor kills its running agent before making any GitHub request for it, removes its workspace, worktree and branch, and then deletes every database row of the item (issue, stage state, journal, todos, questions, relationships, runs). An interrupted purge finishes after a restart without repeating any workspace removal or GitHub write. The event log keeps the item's events and records `item.purged`. Adding the `conveyor` label back onboards the issue as a new item. The `missing` and `offboarded` projected states are gone, and so is their read-only history card; migration 47 queues existing rows in those states, removes their workspaces and deletes them. Done items keep their labels and stay visible.

- A deleted or transferred GitHub issue is purged as soon as Conveyor learns of it, without a sync. An `issues.deleted` or `issues.transferred` delivery kills the item's running agent before any further GitHub request and removes the item. A read of an enrolled issue by number that answers 404 or 410 purges it too, and so does a full listing that omits a stored issue when reading it by number answers 404 or 410. Any other failure (5xx, network) leaves the item unchanged.

- **Breaking:** `agent.run` with `with.agents` now falls back to the next agent only when the first agent's harness cannot run: a usage limit, a process that fails or cannot start, or a missing CLI. Workspace, MCP, protocol and timeout errors no longer fall back; they end the attempt as an infrastructure error retried with the executor's backoff. An invalid structured result is returned once to the same agent, in the same session, with the validation message; a second invalid result is an infrastructure error. Configurations that relied on a backup agent for those failures must now handle them through the retry.

### Fixed

- Items of one repository that start together no longer fail workspace preparation on the shared clone: ref-changing git operations now run one at a time per repository. A workspace preparation failure is retried as an infrastructure error with the usual backoff instead of falling back to the next agent in `with.agents`.

- Agent runs in a repository with `agentEgress` no longer fail in compiled builds with `unknown command: -e`: the confined egress wrapper starts the network bridge with the executable's own `__bridge` command. The packaged smoke test now runs an agent turn under `agentEgress`.

## [0.19.0] - 2026-11-09

Merged since v0.18.1:

- CI fails a removed or renamed public name without a breaking fragment (#632) (#634)
- Release version is worked out from the changelog fragments (#631) (#633)

### Changed

- The packaged reviewer instructions (`builtin:instructions/reviewer.md`) now treat a breaking change that is not marked the way the repository asks, for example a changelog entry not marked breaking, as a blocking finding. Installations that copied the reviewer instructions into their own configuration keep their copy until they update it.

## [0.18.1] - 2026-11-09

Merged since v0.18.0:

- create_issue answers right after creation and is idempotent on retry (#626)
- Docs and examples describe stages, overrides and skip (#624)
- Items pass through a skipped stage at once and history records it (#623)
- Board columns follow the installation's stage order (#622)
- config migrate --stages converts pipelines to one stage list (#621)
- Deprecation warning for pipelines in config check, doctor and service startup (#619)
- Configuration accepts one installation-wide stages list and a per-repository skip (#620)
- Children may depend on a finished closed sibling instead of a copy (#618)

### Added

- `conveyor.yaml` can now define one installation-wide `stages:` list (inline or `!include builtin:stages.yaml`) that every repository without `pipeline:` follows. A repository skips a stage with `overrides.stages.<stageId>.skip: true`: the stage keeps its place but runs nothing. An override for a stage that is not in the list, or defining both `stages:` and `pipelines:`, is reported by `config check`. `pipelines:` and `pipeline:` keep working unchanged.

- An item entering a stage its repository skips now passes on at once: no actions, exit-gate tasks, agent or wait for stage capacity run, and its history records `skipped for this repository`.

- `conveyor config migrate --stages` converts the pipelines of a configuration file into one `stages:` list, turning each repository's differences into `overrides` and `skip: true`, writes `*.migrated.yaml` beside the original and prints `config compare` for every repository. Pipelines that order the same stages differently stop the command without writing anything.

### Changed

- A child item can now depend on a sibling that is already finished: `item.createChild` accepts a `dependsOn` naming a closed issue that was completed, and the child starts without waiting. A closed issue that was not finished is refused with a message saying so, and refinement reuses finished children instead of recreating them.

- The documentation and the example configuration describe the installation stage list, `overrides.stages.<stageId>` and `skip: true`; `pipelines:` is described only in "Migrating from pipelines" in `docs/configuration.md`. `examples/config/pipelines.yaml` is replaced by `stages.yaml`, `builtin:pipelines.yaml` is gone, and `conveyor init` now writes `stages: !include builtin:stages.yaml`.

### Deprecated

- `config check`, `doctor` and the service startup log now warn when a configuration uses `pipelines:` or a repository `pipeline:`. The warning names each file that uses them and points to `conveyor config migrate --stages`. It is only a warning: exit codes and behaviour do not change.

## [0.18.0] - 2026-11-07

Merged since v0.17.1:

- Operators create and onboard issues for onboarded repositories via MCP (#609)
- Operators read Conveyor state through MCP tools (#608)
- Operators retry, steer and pause items through MCP tools (#607)
- Operators connect an MCP client to Conveyor with a CLI-issued token (#597)

### Added

- Operators can connect an MCP client to the running service. `conveyor mcp token create <name>` prints a bearer token once (only its hash is stored), `conveyor mcp token list` shows tokens without their values, and `conveyor mcp token revoke <id>` makes a token fail with 401 on its next request. The authenticated `/operator-mcp` endpoint serves a `conveyor_status` tool; it is separate from the agents' MCP server and from the dashboard and control API.

- Operator MCP clients can read Conveyor state: repositories, items, item details, conversations, change/pull request/CI status, pending questions and run history.

- Operators can retry, steer, pause, resume and answer questions on items from an MCP client. The `/operator-mcp` endpoint gains `item_retry`, `item_steer`, `item_pause`, `item_resume` and `question_answer`; steering an item with no running agent, or any control of an unknown item, is a tool error.

## [0.17.1] - 2026-11-07

Merged since v0.17.0:

- Release from GitHub: a Start release button, and merging the release PR publishes (#600)
- Children with dependencies are created again (#598) (#599)
- Items waiting on a merged issue's closure re-read GitHub each tick instead of waiting an hour (#589)
- runCodexCheck always settles on timeout or abort and leaves no child running (#587)
- Pushes refresh the cached pull request so a lost webhook cannot block an item (#585)

### Fixed

- A lost pull request webhook no longer blocks an item after a push: Conveyor now forgets its cached copy of the pull request when it pushes a branch, and re-reads it when a pushed head does not match, instead of waiting up to an hour for the cache to expire.

- A verifier run that times out or is interrupted now always ends: its whole process group is stopped, including helper processes that keep the output open, so a stuck check can no longer stall a run until the job timeout.

- An item stopped because GitHub left its issue open after the merge now reads the issue fresh from GitHub on every tick, bypassing the cached copy, and resumes as soon as the issue is closed instead of waiting up to an hour.

- Refinement can split an item into children that depend on each other again. Since 0.17.0, creating a child with dependencies failed with "The issue body changed while its managed section was being updated." and left an unlabelled child issue behind on each attempt.

## [0.17.0] - 2026-11-06

Conveyor now rides out GitHub trouble on its own. API calls and pushes retry temporary errors, items wait through a GitHub outage and then resume instead of stopping, retried creates never make duplicates, and status and the dashboard show a single GitHub-unavailable line. Agents learn whether a tool failure is temporary, and stage scripts can report one with exit code 75. Upgrades can switch only when a newer release exists, with timer commands for automatic upgrades.

### Added

- `conveyor upgrade --latest --if-newer` checks the latest stable release and schedules the drained switch only when it is newer than the running release; otherwise it exits 0 without downloading anything. Combine it with `--no-wait` to run it from a timer or a deploy stage.

- `conveyor service auto-upgrade install|uninstall|status` opts in to automatic upgrades: a systemd timer periodically runs `conveyor upgrade --latest --if-newer --no-wait`, following every release including minor ones. An unloadable configuration stops the switch. `conveyor status` and `doctor` show an `Auto-upgrade:` line. Turn it off with `uninstall`.

- Temporary GitHub API failures (5xx, GraphQL "something went wrong", truncated JSON, rate limits) are retried with backoff (5s, 15s, 45s, 2m), honouring `retry-after`; permanent errors are still thrown at once.

- Workspace pushes that GitHub rejects temporarily (for example "fatal error in commit_refs_rules" or "Internal Server Error") are retried with backoff; permanent rejections such as non-fast-forward still fail at once.

- An item whose stage fails with a transient GitHub error after the tools' retries now waits ("GitHub unavailable since <time>") and resumes at the same stage once GitHub answers, instead of stopping. After `github.outageWaitLimit` (default `2h`) it goes to `needs-intervention` with a reason naming GitHub and the first failure time.

- While items wait out a GitHub outage, `conveyor status` and the dashboard show one line, "GitHub unavailable since <time>, N items waiting", instead of a blocker message on every waiting item. The line disappears when no item is waiting on GitHub.

- A stage script that exits 75 (EX_TEMPFAIL) or returns `"transient": true` in its JSON result now makes the item wait and run the script again, within `github.outageWaitLimit`, instead of stopping.

### Changed

- A failing MCP tool call now returns `{ error: "<tool> failed", kind, upstream, status, detail }`, so agents can tell a transient GitHub outage (5xx, GraphQL internal error, push `fatal error`, truncated JSON, 429) from a permanent failure. Agent instructions say not to diagnose transient failures and to stop with "GitHub unavailable".

### Fixed

- Retried creates of child issues, pull requests and comments no longer duplicate: after a lost response the existing resource is found (by a hidden marker or head branch) and returned.

- `conveyor config check` no longer warns that `ci.junit` is not configured for repositories with `ci.mode: disabled`; `required` and `advisory` repositories still get the warning.

## [0.16.2] - 2026-11-05

This patch tightens the merge gate and makes stuck or paused work easier to understand. Merges in the packaged pipelines now wait until every counted review thread is resolved, and threads from review bots become findings the implementer must answer. An item whose issue GitHub left open after the merge now asks for you instead of sitting in Cleanup, and a drained restart or stop can say why. The board stacks and folds Needs you and the filters, and Active work shows each item's repository.

### Added

- An item whose change merged but whose issue GitHub left open now needs you instead of sitting silently in Cleanup. Ten minutes after the recorded merge (`graceMinutes` on the new `item.issueClosed` check, default 10) the item stops as needs intervention with the merged change number and a plain instruction: close the issue as completed, or reopen the work. The status comment shows the reason as its Blocker, and the dashboard card and Needs you list show it too. Conveyor still never closes the issue itself; once you or GitHub close it, the item resumes and becomes done.

- `conveyor service restart --drain` and `conveyor service stop --drain` take `--reason <text>` (at most 500 characters). The dashboard's drain notice and `conveyor status` show it instead of the generic "service stop or restart", so people watching the board know why work paused.

### Changed

- The packaged pipelines now wait for review threads before merging. A new `change.reviewThreadsResolved` check runs in the review exit gate and again right before `change.merge`. It passes only when every counted review thread on the pull request is resolved: threads started by the repository owner, a contributor (write, maintain or admin permission, or `extraTrustedLogins`), a bot, or Conveyor itself. Threads from any other account are ignored, so a drive-by comment cannot block a merge. A thread reopened, or a counted comment added after the check passed, sends the item back to implementation. Threads started by a bot (for example a code review app) are now imported as findings for the implementer, like those of the owner and contributors. Conveyor resolves the thread of every finding it resolves, and retries until GitHub accepts it. If you use your own pipeline configuration, add `{ id: reviewThreads, task: change.reviewThreadsResolved, onFail: { return: implementation } }` to your review exit gate and merge stage to get the same behaviour.

- Each entry in the Active work list (the runners popover and the phone System popover) now shows its repository as a chip: the repository colour dot and the written repository id, so running items with the same number in different repositories can be told apart.

- The Board now stacks Needs you, the line, then search and filters above the stage columns. Needs you and search and filters fold like the line, with the count or active filters shown in the folded header. Needs you folds itself while nothing needs you and unfolds when something does, unless you folded it. Both start folded on a phone, and your choice is remembered in the browser.

## [0.16.1] - 2026-11-04

This patch release fixes problems found after v0.16.0. Issues enrolled at the same time as their dependencies no longer lose their title and body, and syncs of one repository no longer overlap. Confined agents get a private, writable `/tmp` again, so tools such as `dotnet test` and installers work in agent runs. Stored webhook payloads are now pruned after seven days by default.

### Added

- Stored webhook payloads are now deleted after `settings.retention.webhookDeliveries` (default `7d`, minimum 24 hours). Before, every delivery was kept forever and could take a large share of the database. The daily retention pass and `conveyor cleanup` delete older deliveries in small batches; `conveyor cleanup --dry-run` reports how many it would delete.

### Fixed

- An issue enrolled while another issue's dependencies were being read no longer loses its title and body. Before, the relationship pass could store it as an empty placeholder; Conveyor then ignored the real text as an edit with no verifiable editor, and refinement saw an empty issue. To recover an issue that already shows an empty title and body, edit its title and body once on GitHub from a trusted account.

- Syncs of one repository no longer overlap. Webhook deliveries, periodic and startup reads, and the refresh after an item's step now run one at a time per repository, so one sync can no longer overwrite what another has just stored. Different repositories still sync in parallel.

- Confined Codex and Claude Code agents get a private, writable `/tmp` again. Since v0.16.0 they had none, so tools that use `/tmp` directly (such as `dotnet test`, `msbuild` and installer scripts) failed inside agent runs. Each run's `/tmp` is its own scratch directory: the host `/tmp` and other runs stay invisible, and it is removed with the run. Read-only agents get one too, without write access to their worktree.

## [0.16.0] - 2026-11-02

This release confines what agents can see and write. Codex and Claude Code agent commands now run in an empty-root filesystem view limited to their worktree, their private run paths, declared toolchain paths and their own installation, and egress-wrapped Codex runs are also limited in what they can write. Agents installed behind symlinks, the standalone Codex installer and source checkouts of Conveyor all work under confinement, and confined agents can still rewrite Git's packed refs.

It also moves finished work faster: a stage execution that only re-checks its gates no longer waits for a repository slot, and a cancelled CI run is rerun once without using a feedback cycle. Superusers can dismiss a review finding, and the dashboard shows the descriptions of question choices.

### Added

- Superusers can dismiss an open review finding with a reason from the item page, and with `conveyor item dismiss-finding <item> <finding> --reason <text>`.

### Changed

- Egress-wrapped Codex runs now confine filesystem writes: in `workspace-write` only the worktree, its Git administration path, existing configured `writableRoots` and run-private state are writable, and `read-only` grants no writable mount. The namespace root is remounted read-only, which also applies to non-egress Codex and Claude Code runs. A run fails with an actionable infrastructure error before any Codex command starts if the filesystem wrapper cannot be established.

- Codex and Claude Code agent commands now receive an empty-root filesystem view limited to their run worktree, private run paths, declared writable roots, required Git metadata, and runtime files. This applies with and without configured agent egress, and runs fail before starting an agent when confinement cannot be established.

- Claude Code agent runs are covered by real Bubblewrap filesystem confinement tests in read-only and workspace-write modes, for fresh and resumed sessions, and SPEC §19 documents the Claude credential handling.

- Tests now prove that other runs' artifacts and private homes stay hidden from Codex and Claude Code agent commands; hiding the harness's own credentials is tracked in #511.

### Fixed

- Dashboard questions now show every choice and its description, with a separate custom-answer field when free text is allowed.

- A cancelled required CI run is rerun once per head by the gate without using a feedback cycle or restarting the agent. When the rerun was already used or impossible, the item stops with a reason that says so and names what to do instead of promising a rerun.

- Confined agents on an instance run from a source checkout (`bun run src/cli.ts serve`) can start their run-scoped MCP server again. The checkout's `src/`, `package.json` and `node_modules` are mounted read-only into the sandbox; the rest of the checkout, the service home and configuration stay hidden. Compiled releases are unchanged.

- Confined Codex runs on a host with the standalone Codex installer now start: Codex can launch its `codex-code-mode-host` helper and read its `codex-resources`. Conveyor recognises the release by its layout (`<root>/bin/<name>` beside a regular `<root>/codex-package.json`) and mounts only that one release directory read-only. `~/.codex`, `auth.json`, other releases and sessions stay hidden.

## [0.15.0] - 2026-10-31

This release adds typed review findings with a CLI report and a dashboard Reports section, lets repositories expose local test services such as PostgreSQL to sandboxed agents, and can verify linked acceptance-criterion tests against CI JUnit reports. It also fixes items that stalled after a merge or a conflict-resolving rebase, and lets superusers resume Conveyor-paused items from the dashboard.

### Added

- Conveyor can now verify linked acceptance-criterion tests against JUnit reports from the pull request's CI run. Configure the CI artifact and report path to require exact passing test cases before review.

- Repositories can now expose configured local Unix test services, such as PostgreSQL, only to their own egress-sandboxed agent commands through fixed loopback endpoints and secret-backed connection variables.

- Repositories can now declare a loopback TCP test service (`tcp: "127.0.0.1:<port>"`) alongside Unix sockets in `agentEgress.localServices`; only the declared fixed sandbox endpoint reaches it.

- The egress check now probes each configured local service from inside the sandbox and proves the Docker socket is inaccessible; the operations guide explains per-repository test-database provisioning.

- Review findings now retain a fixed type and optional acceptance-criterion links, making the same classified finding data available to review consumers and audit events.

- `conveyor report findings` prints the finding counts by type and the share of review rounds each type appears in, as text or with `--json`, optionally limited with `--repository` and `--since`.

- The issue inspector now shows each review finding's type, and a signed-in superuser can reclassify agent and trusted imported findings from the dashboard with an audited `finding.changed` event.

- The Reports view now has a Review findings section with finding counts by type, each type's share of review rounds, and counts by repository, author and UTC ISO week, following the repository and period selectors.

- Superusers can resume Conveyor-paused items from dashboard cards and item inspectors.

### Changed

- The merge gate now waits for an open pull request to merge, waking early from its change delivery and otherwise following its configured poll and timeout.

### Fixed

- The bubblewrap isolation tests no longer skip in CI: an unavailable `bwrap` now fails the test run there, and AGENTS.md lists the suites that need it.

- Retrying an item stopped by a repeated required-CI failure now follows that CI gate's configured return stage and gives the next run the retained failure report.

- When a person merges an item's pull request, Conveyor now continues past wait-only merge gates after webhook delivery or periodic recovery.

- Cached GitHub issue listings now immediately reflect Conveyor's issue and label edits, as well as newer issue deliveries, so polling cannot replay stale issue data.

- Full issue polls now ignore stale snapshots that would otherwise overwrite newer issue state, while still recognizing the issue as present.

- Cancelling or timing out a script stage now terminates its complete process tree, including background children that inherited its output streams.

- Events started while an item command runs now retain that command's actor and correlation only for the selected item, preventing unrelated work from being attributed to the command.

- An item whose pull request Conveyor merged no longer gets stuck before verify when GitHub's merge notification arrives while the merge stage is still finishing. Previously the item sat in its next stage with no run, no blocker and no retry action. Items already stuck this way resume at their current stage after the upgrade restarts Conveyor.

- An agent can now push a branch it rebased while resolving a conflict. Conveyor previously stopped the item, reporting that the push "would omit published remote commit", even though the rewritten commit still carried that change. A push that really drops a published change is still refused.

## [0.14.0] - 2026-10-21

A stage can now wait for a superuser's approval before it starts, for example before merge. Linked criterion tests are checked before waiting for CI, framework-qualified test names are accepted, a blocked parent can be retried to finish creating its children, and CI jobs GitHub refuses to start no longer send work back. Needs you shows a short reason instead of whole CI logs, and agent sandboxes can no longer reach host sockets such as Docker's.

### Added

- Native pipeline stages can now set `approval: manual` to wait for a superuser before their actions begin. Entry approvals appear in the stage’s Board column, retain a visit-scoped approval receipt across service restarts, and leave existing exit-gate and board approvals unchanged.

### Changed

- The packaged delivery flow now verifies linked criterion tests before waiting for CI and returns missing or stale evidence to implementation; it rechecks that evidence before review. Packaged implementer and reviewer guidance now records test links and criterion approvals incrementally.

- Breakdown-plan reviews now reject acceptance criteria that combine distinct cases or expected outcomes, and identify the criteria that need to be separated.

- Check now compares total pull-request line coverage with the latest available main report and fails only when it drops by more than 0.1 percentage points. It continues to report untested current source ranges first and keeps the changed-line rule in force until a main baseline exists.

### Fixed

- Egress-sandboxed agent commands now deny host path-based Unix sockets by default, including Docker. Only the run's explicitly forwarded proxy and MCP sockets remain available through the sandbox bridge.

- Criterion test evidence now accepts framework-qualified test names when the relevant test and class identifiers appear in the linked source file, and reports the missing source text when verification fails.

- Required CI now treats GitHub Actions jobs that never started as temporary infrastructure waits, showing GitHub's reason when available instead of returning the item to implementation.

- Blocked roll-up parents can retry an interrupted child-creation stage, allowing them to create remaining approved children; parents already waiting for children keep their resume-waiting recovery action.

- **Needs you** and `conveyor status` show only the first paragraph of a stopped item's reason, at most a few lines. A repeated CI failure no longer fills a phone screen with two log excerpts. The item's own view and `conveyor item show` still show the reason in full.

## [0.13.0] - 2026-10-20

The dashboard is now an application that runs in the browser. It loads the board once and follows live changes as small patches, so an open dashboard no longer reloads pages or polls the server, and moving between views is instant. This release also adds a draining notice, a doctor check for Codex isolation support, a coverage gate for pull requests, and fixes for criterion approvals, stage headers and service commands.

### Added

- The dashboard now shows when service admission is draining, including the recorded reason. Pending upgrades also show their target version and link to its release.

- `conveyor doctor` now verifies configuration-specific Codex isolation namespace and mount support, with remediation for denied host capabilities.

- The dashboard has a live model API: `GET /api/v1/snapshot` returns everything the board shows as JSON, and `GET /api/v1/stream` sends field-level patches as items change. The model is rebuilt once per burst of changes for all open dashboards together, so more open dashboards no longer mean more work on the server per change.

- Pull-request Check runs now reject changes whose newly added production lines are less than 80% exercised. The failure identifies each untested line and its source so the missing test can be added or unnecessary code removed. The browser dashboard application and the repository scripts are not counted: the browser test suites and their own CI steps exercise them.

### Changed

- The dashboard now runs in the browser. It loads the board once and then applies live changes as they arrive, so an open dashboard no longer reloads its page or asks the server for anything to stay current. Moving between views and opening an item does not load a page either. While it loads you see a skeleton of the board instead of a blank page. Every address and bookmark still works, an item's address can name its tab, and the preview addresses under `/app` redirect to the same view. Searching the Board still finds finished items older than the 50 it holds. The dashboard now needs JavaScript; the sign-in page does not. `/events/dashboard` and `/assets/dashboard.js` are gone.

- Product refinement now instructs Darya to define atomic, boundary-aware acceptance criteria and to split independently shippable work that exceeds eight criteria.

### Fixed

- Board stage headers stay readable at narrower desktop widths: empty stages keep their full name, count and information control instead of collapsing into a clipped narrow column.

- Criterion approvals made at the change's current head now show as Approved on the dashboard and in the status comment, even when the cached head lagged or CI is disabled. Approving or withdrawing refreshes the status comment.

- Service lifecycle commands now honour `CONVEYOR_HOME` and refuse to operate on a selected systemd unit for a different Conveyor home. Restart output identifies both the unit and home that restarted.

## [0.12.0] - 2026-10-20

This release adds a per-repository limit on items in progress in the code pipeline, so parallel branches in one repository stop colliding, and lets implementers record criterion tests before a pull request exists. The dashboard explains why an eligible item is waiting, stays available during startup reconciliation and reconnects its live updates. Conveyor also recovers lost workspaces, replaces closed unmerged pull requests and resumes stopped roll-up parents.

### Added

- A repository can set `inFlight: { limit, from }` to limit how many of its items are in progress in the code pipeline, counting items waiting for CI or review and not counting refinement. Items over the limit wait in the stage before `from` with the holders named on the dashboard and in `conveyor item show`.

### Changed

- Item details now show the current stage and a direct source-issue link in their header, including on the standalone item page.

- Implementation agents can now record named criterion tests before a pull request exists. Conveyor carries those unverified claims into the pull request and verifies them during review.

- Dashboard action buttons now use consistent primary and secondary styles across repository, item, board, and settings views.

- Graph filters now use the same repository chips, grouped controls, and responsive actions as the dashboard board.

### Fixed

- The dashboard now reconnects its live updates after returning to the page, keeps idle streams alive, and directs expired sessions to sign in again.

- The dashboard, health endpoint, and status command stay available during startup reconciliation, with per-repository progress and degraded failures shown until readiness is reached.

- Stopped roll-up parents can now resume waiting for their children from the dashboard or CLI without starting parent work again.

- The dashboard and `conveyor item show` now explain when an eligible item is waiting on dependencies or queued for runner capacity, including the items holding full slots.

- Conveyor now recovers an item's existing worktree or branch after its local workspace record is lost, preserving unfinished work and reconnecting an existing pull request.

- Conveyor now replaces a closed, unmerged pull request with the branch's open pull request or a new one before pre-merge work continues.

- Conveyor can now lease-push a feature branch after rebasing it onto a moved base branch, while refusing to discard published branch changes.

- Board filters now hide backlog reorder controls together with excluded issues.

## [0.11.3] - 2026-10-18

Items start their next stage as soon as the previous one finishes, opened item details stay open through board refreshes, and a CI failure that repeats stops the item instead of retrying.

### Changed

- Required CI now stops an item for intervention when the same diagnosed failure repeats consecutively, retaining both failed-run links and focused log excerpts instead of repeatedly retrying.

- The packaged refinement instructions no longer turn release notes or changelog fragments into acceptance criteria. Every user-visible change still adds its fragment by repository rule; CI now validates the fragments on every pull request.

### Fixed

- Stages now schedule their next eligible work as soon as the finishing worker releases its capacity, rather than waiting for a later reconciliation or unrelated event.

- Opening an item now takes precedence over an earlier board refresh, so its details remain visible while the board updates.

## [0.11.2] - 2026-10-18

Conveyor no longer depends on stage names, a rebased branch can be pushed before its pull request exists, the Graph is drawn, acceptance criteria show one clear marker, and closed items recover.

### Changed

- The dashboard Graph now draws workflow items and their family and prerequisite connections. Filter it by repository or stage, open an item from its graph box, and use the accessible relationship list when you prefer text.

- Board repository filters now only filter the Board. Open repository details from **Show all**, the Repositories view, or a repository badge on a Board card.

- Acceptance criteria in item details now show one marker that combines linked-test evidence and current review approval, with a text label and guidance explaining the checks.

- **Breaking:** Conveyor no longer knows any stage by name; your pipeline configuration alone decides. If you use your own pipeline configuration, check three things:

  - **Merge repair routes come from `onFail`.** A changed head, a conflict or an outdated base at merge, and a failed `change.criterionTestsVerified`, now follow the action's `onFail`. Before, they always returned to a stage called `implementation`. Add `onFail: { return: <your build stage> }` to your `change.merge` action, as the packaged pipeline now does. Without it, these failures stop the item as `blocked`.
  - **Todos follow the tool grants.** Any agent granted the todo tools can keep the list. It is no longer tied to a stage called `implementation`; Conveyor closes out unfinished todos whenever the item moves on to its next stage, and a card shows todo progress while entries are still open.
  - **Stage icons come only from `icon:` in the pipeline.** A stage without one shows no icon.

### Fixed

- Closed items now continue from a confirmed current merged change, including a person-merged pull request, or are safely offboarded after Conveyor removes its control labels. Missed closure deliveries are recovered after an hour without disrupting open work.

- The default Operator now works only through its configured board tools in an empty, confined scratch filesystem. It can resolve common item references across configured repositories and explicitly reports when an item is not on the board.

- Lease-protected workspace pushes can now safely republish a rebased feature branch before Conveyor has created its pull request.

## [0.11.1] - 2026-10-18

Conveyor now keeps a copy of what it reads from GitHub in its database and answers every read from it; only an item it does not hold or one older than its configured lifetime is read from GitHub, which cuts an agent's GitHub calls during review to none and a full delivery to about a third. Merging no longer waits for GitHub to compute mergeability, and status comments are edited only when the status changes. Also adds board approvals per stage and pausing a repository from its page.

### Added

- Superusers can pause a repository from its dashboard page and later resume its preserved work without changing its configuration or item enrollment.

- Operators can require one board approval before an item leaves any current or later native stage. Board approvals wait after configured exit checks, including configured manual gates, and show separate controls and receipts in item details.

### Changed

- Conveyor keeps a copy of what it reads from GitHub in its database and answers every read from it.
  Only an item it does not hold, or one older than its lifetime (`settings.githubCache`: an hour for
  issues, pull requests and permissions, 15 minutes for running checks, finished checks kept), is read
  from GitHub. Webhook deliveries and Conveyor's own writes keep the copy current, and a restart reads
  nothing it already holds. Merging no longer waits for GitHub to compute mergeability: the merge
  decides. The issue's status comment no longer shows the next check or how long an item has been
  queued, so it is edited only when the status changes. On the offline benchmark, an agent's 30 tool calls during review now cost no GitHub
  request (92 calls before), a 20-minute CI wait 21 (44), and one item's delivery 22 (45).

### Fixed

- Release checks now run against a prepared scratch checkout, so changelog-fragment tests remain valid when a release consumes its fragments.

## [0.11.0] - 2026-10-17

Conveyor now reads GitHub only when it needs to. For repositories whose webhook it manages, an item entering a stage reads its issue once, deliveries update issues and decide finished CI without reads, nothing is read periodically, and a restart reads only what changed while Conveyor was stopped. Webhook health comes from deliveries and a ping after a quiet hour. Also fixes roll-up parent closing and the implementer's first workspace fetch.

### Added

- Configured Operator steering can now inspect stopped enrolled work on a periodic cadence. Scheduled runs
  are isolated from owner requests and may only retry or answer a target when they provide recorded evidence.

### Changed

- Conveyor reads GitHub only when it needs to. For a repository whose webhook it manages, an item
  entering a stage reads its issue once (every step of every item used to re-read the whole
  repository), issue and comment deliveries are applied from their payload, finished CI is decided
  from check-run deliveries, nothing is read periodically, and a restart reads only the issues changed
  while Conveyor was stopped. Webhook health now comes from deliveries: a quiet repository is pinged
  after an hour, and only an undelivered ping marks it unhealthy, as an alert that changes no
  behaviour. The CI settle window defaults to 30 seconds. `settings.events.reconcileInterval` and
  `fullReconcileInterval` are deprecated and have no effect. On the offline benchmark with 30 enrolled
  items, a restart goes from 158 GitHub calls to 6, an idle hour from 97 to 4, and one item's
  delivery from 243 to 45.

### Fixed

- Malformed secret configuration files now report only their file name and YAML position, so parser
  diagnostics cannot expose secret values.

- Closing a completed roll-up parent no longer counts as failed when GitHub closed it but answered with
  an error, and a parent that cannot be closed no longer fails the reconcile of its whole repository.

- An implementation agent's `workspace.fetch` no longer fails before the item's branch is first
  pushed (it reports that the branch is not on the remote yet), and a fetch that does fail tells the
  agent git's reason instead of only "MCP request failed".

## [0.10.0] - 2026-10-17

Conveyor now runs on an event log: every change is recorded as an event, dashboard and CLI actions are commands, and the live dashboard follows the events. With healthy webhooks it reads GitHub far less: waits for CI and blockers wake on webhook events, and the periodic reconcile becomes a light safety net. This release also adds a Graph view, GitHub call reporting, Sync now for a repository, and in-place manual gate controls.

### Added

- The dashboard now includes a read-only Graph view for following current item families and dependencies across repositories.

- `conveyor doctor` and repository dashboards now show public-repository trust safeguards,
  configured extra trusted logins, source-check uncertainty, and body-free skipped-review history
  links.

- Every change Conveyor makes is recorded in an event log ([events.md](docs/events.md)). `conveyor
  events` prints it (`--issue`, `--type`, `--correlation`, `--since`, `--follow`), every dashboard
  and CLI action shares one correlation id with the changes it caused, and `settings.events.sinks`
  delivers the log to a JSON-lines file for an external analyzer. Events are kept for
  `settings.events.retention` (30 days) and pruned by `conveyor cleanup`.

- `conveyor doctor` shows the last hour of GitHub calls by source (periodic reconcile, webhook, wait,
  fallback, agents, commands) with the remaining rate limit, and the service logs the same counts
  hourly and warns when less than a fifth of the limit is left. The repository page shows whether its
  webhook deliveries are healthy and its GitHub calls of the last hour. Conveyor also asks GitHub to
  redeliver webhook deliveries that failed in the last day.

- A **Sync now** button in the Setup section of a repository's page (superusers only) reads that
  repository afresh at once: every issue, each enrolled item's provenance and author permissions, sub-
  issues and blockers, pull request heads and CI, and the webhook's health. Use it after a change
  GitHub sends no webhook for, such as granting or removing a collaborator's permission.

### Changed

- Conveyor reads GitHub far less while webhooks deliver. A task waiting for CI or for its blockers
  now sleeps until the webhook event it waits for arrives (or its `settings.events.fallback`
  deadline passes) instead of re-reading GitHub every minute, and continues within seconds of CI
  finishing. Webhook deliveries read GitHub only for the issues they name, CI progress reads nothing,
  and while a repository's webhooks are healthy the periodic reconcile becomes a safety net: every
  30 minutes (`settings.events.reconcileInterval`) it reads only the issues changed since the last
  read, and every 24 hours (`settings.events.fullReconcileInterval`) and at start it reads everything,
  including each enrolled item's provenance and author permissions. In a 20-minute CI wait this cuts GitHub calls from 177 to
  50; an idle repository goes from 68 calls an hour to 8. Repositories without healthy webhooks keep
  polling as before.

- The live dashboard updates from recorded events instead of re-checking the database every second
  for each open page, and a page that reconnects catches up on what it missed.

- Manual gate controls work in place. **Approve gate** shows that it is sending and the item refreshes
  without leaving the page (it used to reload and jump to the board), and the item's own board
  approval requirement is a switch. An open item dialog now also refreshes its manual gates when they
  change.

- Unreleased changelog entries now live in independently mergeable `changes/` fragments, and
  `bun run changelog` previews the combined release notes.

### Removed

- New webhooks no longer subscribe to `deployment_status`, which nothing in Conveyor used; existing
  webhooks may keep sending it and those deliveries are recorded and ignored.

### Fixed

- Lease-protected workspace pushes now use the change head the agent observed and explain when a
  newer remote head must be fetched and reconciled before retrying.

- Roll-up parents now remain at the earliest unfinished descendant stage until merge-closed
  children finish their post-merge work, keeping their family rows visible on the board.

- Cleanup now reclaims restricted terminal run homes and warns once per unrecoverable run-home
  failure.

- Completed active roll-up parents now close with GitHub's completed reason once every descendant
  finishes, instead of remaining open with a closable label.

- Merge conflicts, changed pull-request heads, and outdated bases discovered after review now
  return through the bounded implementation repair path while retaining fresh CI and review gates
  for the repaired head.

## [0.9.0] - 2026-10-16

Conveyor 0.9.0 makes delivery safer and the dashboard calmer. Agent context and enrollment now require trusted GitHub provenance, review findings come only from trusted accounts, and implementers record test evidence for each acceptance criterion before review. The dashboard gains a Recent page, board filters, live storage warnings and sticky navigation, and live updates no longer interrupt scrolling. Configuration changes restart parked work only when that stage's own plan changed, so editing one repository no longer discards approvals elsewhere, and stopped post-merge work stays in Needs you.

### Added

- The Board now replaces its repository-card strip with compact repository, text, and state
  filters. Open cards filter immediately in the browser, share their state in the URL, and retain
  every open item; Done searches remain server-backed. The filter controls show filtered counts,
  preserve the full Needs you list, and collapse to a phone-friendly search and filter control.
- `conveyor cleanup` now also reclaims the private homes of finished runs of open, parked and
  stopped items; `--dry-run` reports how many and how much space, and recorded results, artifacts
  and logs are kept.
- Public `GET /version` now reports the running build's service, version, commit, and build time;
  public liveness responses also identify their version and commit.
- The dashboard now has a read-only **Recent** page that combines recent activity from every configured repository, with bookmarkable type and repository filters, expandable reasons, stable Load more paging beyond the initial 24-hour range, and independently timestamped Done completions.
- Implementers can record exact criterion-to-test evidence, which Conveyor projects into the pull request and verifies before review begins.
- Item details now show each acceptance criterion's linked test evidence, including its current
  approval state and revision-pinned source link.

### Changed

- A configuration change now restarts an item parked mid-stage only when the plan of that stage changed. Adding or removing a repository, or editing another pipeline or stage, no longer restarts parked work or discards manual approvals waiting at a gate.
- `conveyor config check` and `conveyor config compare` now mark manual native exit gates as
  `[check, manual approval]`; comparisons also report when only that approval setting changed.
- The built-in delivery pipeline now reviews a recorded child-breakdown plan before a separate, constrained work-breakdown stage creates its children. Interrupted creation reuses marked children and validates the completed breakdown before implementation.
- Native review findings now accept only GitHub authors with write-level repository access or configured extra trusted logins, preventing untrusted review text from reaching agents.
- Default review now waits durably for the current change head's CI checks to settle before starting the reviewer, even for advisory and disabled CI modes. The board shows the current head, unfinished checks, next poll, and finite deadline; both passing and failing settled CI continue to normal review (#246).
- `conveyor doctor` and `conveyor status` now warn when their artifact or temporary filesystem exceeds 85% capacity.
- The dashboard Server status now warns live when artifact, service-temporary, or agent-scratch storage exceeds 85% capacity.
- Board cards now load their details on demand, keeping ordinary board responses compact and updates focused on cards.
- Dashboard navigation now remains visible while scrolling; phone controls move into the System popover, and desktop board stage headings stay visible while their cards scroll.

### Fixed

- Agent and script launches now use one resolved filesystem path for their configuration,
  workspaces, artifacts, writable roots, and derived run directories, so symlinked data roots no
  longer break sandbox mounts or split a run's access boundary.
- Completed, failed, timed-out, and interrupted Codex agent, check, and steering runs now remove
  their private run home without removing retained results or artifacts.
- An answered question is recorded once in the item's conversation, with the answer and who gave
  it, and stays available to the agent after a stage restart.
- A live dashboard update no longer resets the scroll position. It moves the page only by the distance the card you are reading shifted, and not at all when nothing moved, so a scroll or swipe in progress is no longer interrupted.
- Enrollment labels and agent-visible issue text now require trusted GitHub provenance. Untrusted or unverifiable changes remain out of agent context and appear as board warnings instead.
- **Needs you** now retains stopped post-merge work when its merged Conveyor pull request has
  closed the source issue, so operators can act on its recorded reason.
- A stage fenced while it is running now releases its stale worker state immediately, so the board
  and scheduler do not wait for a service restart before the item can continue.
- Local and CI checks now keep Bubblewrap sandbox coverage visible while avoiding cleanup, socket-path, and shared-host timing flakes.
- Structured question choices that use legacy `value` identifiers are now answerable by that
  value from the CLI, dashboard, and issue conversation.
- Claude Code removes each run's private home after its process exits, including failed,
  interrupted, and timed-out runs, while preserving declared artifacts.
- Parent items now refuse new runs and direct retries while they have current children in any
  stage, while active or stopped parents keep their own status until ordinary item handling clears
  it. An already parked parent question can still resume its original run.

## [0.8.0] - 2026-10-14

Stage exit gates can wait for a human approval on the board, configured per pipeline or set per item. Answering an agent's question resumes it instead of restarting the stage, and the answer returns at once. The board's rows and the line fold with an animation, and the line starts closed on phones; a repository that cannot sync is called out on the board.

### Added

- A native stage exit gate can require a human approval: set `manual: true` on its `exit-gate`
  task, or, as a superuser, require it for one item from the board. The item waits in Needs you
  until a superuser approves it; the approval is recorded in the item's history, never bypasses a
  failing automatic check, and is needed again on a retry, a return to the stage, or a plan restart.
- A configurable `labels.metadata.noSplit` label (defaulting to `<enrollment>:no-split`) keeps an
  issue whole during refinement. Conveyor preserves this human-managed label, refuses child
  creation while it is present, explains the constraint to refiners, and marks the dashboard card
  and details.

### Changed

- Folding and unfolding a board row animates like an accordion (an ease-out height and fade); with
  reduced motion it stays instant. A folded row's cards leave the tab order and the accessibility tree.
- On a phone, a family's cards are indented under the parent's band, so they read as its children.
- Answering a question returns at once: the answer is recorded, the source's needs-input label
  cleared and the agent resumed, while mirroring the answer as a comment, re-syncing the repository
  and the status comment follow in the background (the comment is retried). The Answer button
  shows "Answering…" while it sends, and the board refreshes in place afterwards.
- The line folds: its heading has a fold arrow, it is open on wide screens and closed on phones
  until you choose, and the choice is remembered in the browser.
- Each active item now keeps its agent scratch directory beside its worktree rather than in the
  host temporary directory. Scratch persists between that item's agent runs and is removed with
  the workspace; workspace-free runs still clean their private scratch when they finish.

### Removed

- The Board's Repositories strip. The Repositories tab lists every repository, and each card
  already names its repository. A repository that cannot sync is still called out on the Board:
  a notice above the line names it, gives the error, and links to its page.

### Fixed

- Answering an agent's question resumes the agent with the answer again. Since 2026-10-10 the
  item's switch to needs-input (and back) restarted its stage, dropping the step that waited for
  the answer, so the agent started over and asked the same question again.

## [0.7.0] - 2026-10-14

This release redesigns the board. Stages are Jira-style columns with compact headings, an emoji and an information dialog (description, team and usage). Each open parent is a foldable row holding its children in their stages, and dependencies show their state, what each item blocks, and can be traced along their whole chain. On a phone the board lists its stages top to bottom.

### Added

- Superusers can reset dashboard account passwords or delete regular accounts from Accounts, and
  `conveyor admin delete-account <username>` provides the same protected deletion from the shell.
- The board shows each open parent as a row. The stations stay across the top. Each parent's row
  holds its children as cards in their stations, and its header shows the parent's number and
  title, one square per child (done, running, waiting, stopped), `done/total`, the parent's own
  stop when it has one, and **Details**. Items without a parent share a row at the bottom. Rows
  fold to their header, and each browser remembers which are folded. A finished family shows
  only its parent, in Done. On a phone, a family row lists its cards in stage order, with the
  stage on each card.
- Dependencies show what they are waiting on and what they hold up. A card's unfinished
  dependencies are chips, and one whose blocker is stopped turns red and names the state
  (`#245 · Blocked`). A card, or a family row, that unfinished items wait on gets a **Blocks N**
  chip. Tapping a chip traces the chain both ways across the rows, through parents too: what it
  waits on is outlined in red, what waits on it in blue, the rest dims, and folded rows holding
  part of the chain open. A floating bar lists the direct links and counts the whole chain.
  **Show everything**, the chip again, or Escape clears it.
- Stage columns look like a Jira board: soft filled columns without borders, every heading the
  same height with an emoji, the name, an information button and the count. On wide screens the
  board is its own scroll area, so its sideways scrollbar is always on screen and the headings
  stay at its top. The information button opens a dialog with the stage's description, who works
  there and its usage. Pipelines can set a stage's `description` and `icon` (an emoji) in YAML; the
  reference pipelines set both, and the usual stage ids get an emoji by default.
- On a phone the board lists its stages top to bottom, with no sideways scrolling.

### Changed

- Stage columns no longer pull parents into a separate "Roll-up parents" group, and a parent is
  no longer a card in its column: it heads its family's row.

### Fixed

- Stopped items that have not yet received a stage label remain visible in the dashboard backlog
  instead of appearing as label problems.

## [0.6.6] - 2026-10-13

This release stops the dashboard from jumping during live updates. An update used to download the whole page and swap it in, which moved whatever you were reading. The browser now tells the server which cards it already holds, the server sends only the cards that changed, and the page is patched in place, so an unchanged card never moves. Updates also wait while you are touching or scrolling, and scrolling while one loads is no longer undone.

### Changed

- A live update no longer replaces the dashboard. The browser tells the server which cards it
  already holds, the server sends only the cards that changed (the rest come back as placeholders),
  and the page is patched in place: an unchanged card is never taken out of the page, so there is
  nothing to scroll back to. On a board of 70 cards an update was 680 KB of HTML swapped wholesale;
  it is now the page's frame plus the changed cards. An update also waits while a finger is on the
  screen or a scroll is still coasting. Navigation still loads a whole page.

### Fixed

- Scrolling while a live update loads no longer snaps the dashboard back. The reader's position was
  remembered before the update was requested and put back after it arrived, so anything scrolled in
  between, vertically or across Board columns, was undone; on a slow page that was several hundred
  pixels on every update. The position is now taken at the moment the page is replaced.

## [0.6.5] - 2026-10-13

This release fixes dashboard pages taking seconds to load. Every card rebuilt the scheduler's view of all items to work out its queue status, so a page cost one pass over every item per card; on an installation with 415 items that was 2.8 seconds for every page and every live refresh. The view is now built once per page.

### Fixed

- Dashboard pages no longer take seconds to build. Every card worked out its queue status by
  rebuilding the scheduler's view of all items, so a page cost one pass over every item per card:
  2.8 seconds for 70 cards over 415 items, on every page and every live refresh. The view is now
  built once per page (225 ms on the same data).

## [0.6.4] - 2026-10-13

This release makes the dashboard fast again on installations with a long run history. Rendering a page read every run once per item to total its cost, and each open tab's live-update stream scanned the whole run event table on every tick, which blocked the service for seconds at a time. Upgrading adds three database indexes that turn these into lookups.

### Fixed

- The dashboard no longer slows down as run history grows. Rendering a page read every run once per
  item to total its cost, and each open tab's live-update stream scanned the whole run event table
  on every tick; on an installation with 85,000 run events that was about 1.5 seconds per page and
  0.3 seconds per tick, during which the service answered nothing else. Three indexes, added on
  upgrade, make these lookups.

## [0.6.3] - 2026-10-13

This release stops agents from downloading their toolchains' package caches on every run and from leaving scratch behind in `/tmp`. Agents take an `env` setting that points tools such as NuGet, pub, Gradle and npm at the shared caches listed in `writableRoots`. A workspace-write Codex run can now write its own home and gets a temporary directory of its own, which Conveyor deletes when the run ends; set `TMPDIR` for the service to keep that scratch off a memory-backed `/tmp`.

### Added

- Agents take an `env` setting: environment variables for the agent's run, with `~/` values
  expanded. A run's `HOME` is an empty directory of its own, so toolchains never found the package
  caches listed in `writableRoots` and downloaded them again on every run; `env` points them there
  (`NUGET_PACKAGES`, `PUB_CACHE`, `GRADLE_USER_HOME`, `npm_config_cache` and so on). Credential-like
  names are still dropped. The example configuration sets them for its implementers.

### Changed

- A `workspace-write` Codex run can write its own `HOME`, and gets a temporary directory of its own
  as `TMPDIR`, deleted when the run ends. Agents used to work around an unwritable home by building
  one under `/tmp` and leaving it there. The directory is created under the service's temporary
  directory: set `TMPDIR` for the service to keep agent scratch off a memory-backed `/tmp`.

## [0.6.2] - 2026-10-13

This is the first published build of the changes listed under 0.6.1, whose tag failed its release checks and published nothing. It lets an agent write its pull request's description: `change.setMetadata` now stores a Markdown description in a managed section of the pull request, so a criterion that asks for a statement in the pull request no longer needs a person to edit it. Todos left unfinished when their stage passes are marked skipped instead of staying open, and upgrading does the same for items already past that stage. It also fixes the dashboard losing your place during a live refresh on phones. See the 0.6.1 section of the changelog for the details.

### Fixed

- The Release workflow installs the browser that its checks need. The `v0.6.1` tag failed those
  checks for want of it and published nothing, so the changes listed under 0.6.1 first ship in
  this release.

## [0.6.1] - 2026-10-13

Tagged but never published: the Release workflow failed before building anything. These changes
ship in the next release.

This release lets an agent write its pull request's description and tidies up todo lists once a stage is finished. `change.setMetadata` now stores a Markdown description in a managed section of the pull request, so a criterion that asks for a statement in the pull request no longer needs a person to edit it. Todos left unfinished when their stage passes are marked skipped instead of staying open, and upgrading does the same for items already past that stage. It also fixes the dashboard losing your place during a live refresh on phones.

### Added

- `change.setMetadata` writes a pull request description. It takes a Markdown `description` (an
  empty string clears it) and stores it in a `conveyor:description` managed section of the pull
  request body, after the `Closes #N` line and before the acceptance criteria. Text outside the
  managed sections is left exactly as it was, and repeating the same description makes no update.
  An implementer can now meet a criterion that asks for a statement in the pull request without a
  person editing it. Descriptions are limited to 32,000 characters, and `title` and `labels` are
  no longer accepted.

### Changed

- When the stage whose agent owns an item's todo list passes its exit gate, the todos still
  `pending` or `in_progress` become `skipped`, a new final status that only Conveyor sets, with a
  short note saying why. Done entries are unchanged, skipped entries stay as history if the item
  returns to that stage, and agents cannot set or edit them. Progress now counts done and skipped
  entries as finished, so a completed item no longer shows unfinished todos.
- Board cards show todo progress only while the item is in the stage that owns the list. Item
  details still show the whole list in every stage, with skipped entries labelled.
- Upgrading closes the unfinished todos of items that are already past their todo-owning stage,
  with the same status and note.

### Fixed

- Live dashboard refreshes now keep the currently read card and Board stage aligned on phone-sized
  screens, while safely clamping the previous scroll offsets if that card no longer exists.

## [0.6.0] - 2026-10-12

This release is a quality pass over the dashboard. It fixes keyboard access to an item's tabs, focus and page titles when moving between views, and the sign-in card on phones; the header no longer overlaps at medium widths, repository cards share one size, and dialogs and menus open and close smoothly. Pages are now compressed. It also stops the dashboard from showing the sign-in page when it is opened from a link on another site, and renews sessions while the dashboard is in use.

### Changed

- Dashboard sessions are now renewed while the dashboard is in use: loading a page extends a session
  that is past half its lifetime, so only a full session lifetime without a visit signs you out. The
  session cookie is `SameSite=Lax` instead of `Strict`.
- The dashboard header wraps instead of letting its texts overlap at medium widths, repository cards
  share one size and truncate long names, addresses and errors, each stage's count sits beside its
  name, and the "needs you" shortcut is a separate alert at the end of the navigation row rather
  than a tab.
- Item and agent dialogs and the header menus open and close with a short transition, which is
  skipped when the system asks for reduced motion.
- Pages are compressed and the dashboard scripts are revalidated instead of downloaded with every
  page. Dashboard responses ask search engines not to index them.
- The Line on a repository page lists its counts as text instead of links to the Board.

### Fixed

- Opening the dashboard from a link on another site (a GitHub comment, an email, a chat) no longer
  shows the sign-in page while you are still signed in, and the sign-in page forwards visitors who
  are already signed in.
- The Conversation, Journey and Technical logs tabs of an item can be reached with the keyboard
  (arrow keys, Home and End).
- The sign-in card is no longer clipped on phone-width screens.
- Following a link inside the dashboard keeps keyboard focus and announces the new view, every view
  has its own page title, and a "Skip to content" link comes first.
- Live updates keep the focused control and half-entered answers, and wait while you are typing or
  have a header menu open.
- Issue and agent cards open from a real button, status text meets contrast requirements in the
  light theme, report charts and tables are exposed to assistive technology, and touch targets are
  larger on touch screens.

## [0.5.1] - 2026-10-12

This patch hides the open questions of offboarded items, so they no longer appear in Needs you and
can't be answered. The questions are kept and become visible again when the item is re-enrolled.

### Fixed

- Offboarded items with open questions no longer remain visible or answerable. Their questions stay
  stored and become visible again when the item is re-enrolled.

## [0.5.0] - 2026-10-11

The Board now shows the repositories Conveyor works for, with a list page and a read-only page per repository. This release also keeps a parent item stopped in refinement until its own refinement passes, lets a child depend on an open item outside its parent, reports item tool input errors to the agent, and resumes agent stages after a service restart instead of blocking them.

### Fixed

- Parent items now remain stopped in refinement until their own refinement run passes, even when a
  partial split has already created children. Retrying such a parent resumes refinement with its
  existing children instead of treating it as a completed roll-up.
- `item.createChild` now accepts open, Conveyor-enrolled same-repository blockers outside its
  roll-up and returns actionable validation errors for invalid dependency targets.

### Added

- The Board now includes a Repositories strip for configured repositories, including their health
  and current work, with read-only repository list and detail pages.

## [0.4.3] - 2026-10-10

Refinement can now order the children it creates, and three pipeline defects that stalled items are fixed: writes made during refinement are visible to its own gates on polled repositories, enrolled issues first seen as dependencies are queued, and unconfigured refinement outputs report a clear error instead of a bare failure.

### Added

- `item.createChild` can record dependencies on already-created sibling children with `dependsOn`,
  so ordered refinement work remains blocked until its foundation is complete.

### Fixed

- Successful item writes now immediately update the stored issue and relationship snapshots used by
  refinement gates, so labels, managed body sections, parent-child links, and dependencies are
  visible in the same run even when a source is polled without webhooks.
- Issues first stored as dependencies are now enrolled and queued when their repository snapshot
  carries the Conveyor label, rather than remaining active without a queue position.

## [0.4.2] - 2026-10-10

This patch makes questions answerable from the dashboard again and fixes the dashboard on phones. Since 0.4.0, questions whose choices agents stored as a label and description showed an error in Needs you instead of their choices. On phones, a CI chip on a card outside the visible stage widened the page so it could be dragged sideways into empty space, and long content was cut off in the Operator view and in item conversations. An upgrade also no longer hangs when the old process stalls while shutting down.

### Fixed

- Supervised release restarts now force a failed exit if shutdown cleanup stalls, rather than
  waiting for the service unit stop timeout.
- Questions whose choices were stored as a label and description, which is what agents write, show
  their answer choices in Needs you again. Since 0.4.0 they showed an error and could not be
  answered from the dashboard.
- Needs you no longer lists questions and stops of closed or paused (unenrolled) items. They are
  kept and show again when the item is reopened or resumed.
- The dashboard no longer becomes wider than a phone screen when a card outside the visible stage
  shows a CI chip, which let the page be dragged sideways into empty space. The Operator view,
  item conversations and journeys also wrap long content at phone widths instead of cutting it off.

## [0.4.1] - 2026-10-10

This release replaces 0.4.0 and the releases before it, which were withdrawn when installation-specific details were removed from the repository's history. Conveyor itself behaves exactly as in 0.4.0; the release adds a contributor guide. If you install a specific version, use this one: the earlier tags and downloads no longer exist.

### Added
- `CONTRIBUTING.md` describes how to report problems, the development setup and what a pull request
  needs.

### Changed
- Releases 0.2.0 to 0.4.0 were withdrawn and their tags removed when installation-specific
  details were taken out of the repository's history. Their notes stay below. Install or upgrade to
  this release instead; it contains everything 0.4.0 did.

## [0.4.0] - 2026-10-10

This release removes installation-specific configuration from Conveyor and fixes three dashboard and refinement problems. **Breaking:** the built-in `midgame-actions` CI provider and `midgame-delivery` pipeline are gone, and the `allowedHumanLogins` provider setting is no longer accepted, so a configuration that still contains it fails validation. Before upgrading, copy any of those definitions you still use into your own configuration and delete `allowedHumanLogins`. Questions asked on a parent item during refinement now stay answerable after child issues exist, the dashboard fits a phone viewport, and an installed PWA reconnects its live updates after standby.

### Changed
- Removed the installation-specific `midgame-actions` built-in CI provider and
  `midgame-delivery` pipeline. Copy any definition still used by an installation into private
  configuration before upgrading.
- Removed the `allowedHumanLogins` provider setting. Existing configurations that contain it now
  fail validation; dashboard authentication remains the authorization boundary.

### Fixed
- Prevented document-wide horizontal overflow in the dashboard at phone viewport widths while
  preserving the Board, navigation, report, and item-detail scrollers.
- Restored dashboard live updates after an installed PWA resumes from standby by reconnecting a
  stale event stream and catching up the current dashboard view.
- A question asked on a parent item during refinement stays open and answerable after that run
  created child issues. The parent stays in refinement, and its children do not start until the
  answered refinement run completes. The dashboard's answer form works for choice and free-text
  questions, and an answer whose mirroring to the issue failed can be retried without being lost or
  posted twice (#144).
- The dashboard's account menu no longer shows a second Change password link; the password is
  changed on the Profile page (#126).

## [0.3.1] - 2026-10-07

This patch fixes a webhook feedback loop that could use up the GitHub API rate limit within minutes. Each status-comment write sent a webhook back to Conveyor, and that webhook rewrote every item's status comment. Webhooks are now acknowledged at once and handled in the background, and Conveyor makes far fewer GitHub calls. When GitHub does refuse requests for a rate limit, Conveyor pauses them until the limit resets.

### Fixed
- Conveyor no longer exhausts the GitHub API rate limit with a webhook loop. Each status-comment write came back as an `issue_comment` webhook. That webhook triggered a full reconcile and rewrote the status comment of every item, which sent more webhooks. Deliveries for Conveyor's own status comments are now ignored. The status comment no longer shows the issue's `Updated` time, which changes whenever the comment is edited.
- Webhook deliveries are acknowledged at once and processed in the background, so a slow reconcile no longer fails the delivery (GitHub never retries failed deliveries). Deliveries that arrive while a pass is queued join it, and only the status comments of the issues a delivery names are refreshed.
- Conveyor makes fewer GitHub calls:
  - Webhook reconciles read only the issues changed since the last read. The whole issue list is still read by polling and at least hourly.
  - Sub-issues and blockers are read again only when an issue changes, a relationship webhook arrives, or an hour has passed.
  - Status comments are updated by their known id instead of listing the issue's comments first.
  - The live pull-request head is read once per reconcile rather than on every status write.
- After a rate-limit refusal, GitHub requests pause until the limit resets instead of failing one by one against GitHub.

## [0.3.0] - 2026-10-07

Conveyor now shows what an item is waiting for: live CI status on board cards and item details, queued items with the limit and the items holding their slots, and which acceptance criteria the reviewer approved. Agent runs get the item's current handover in their prompt, and refinement can record the issue type, fields and a Refinement section on GitHub. It also fixes Codex runs that failed on strict result schemas and keeps completed todos when an agent rewrites its list.

### Added
- Refinement can record the GitHub issue type, organization issue fields (for example Effort) and a managed Refinement section on the issue (`item.setType`, `item.setFields`, `item.setRefinement`, and the same values in `item.createChild`). A per-repository `refinement` setting lists the writable fields and what the new `item.refinementComplete` gate requires.
- The dashboard's item details show the issue type and configured field values; `conveyor doctor` checks the credentials' access to them.
- Board cards and item details show each item's CI status for the change's current head: a compact chip on the card and, in the details, each run with its state, start time and duration. Status is stored per item, survives restarts and updates live from `workflow_run` and `check_suite` webhooks (#117).
- Items that are due but cannot start show as Queued, naming the full runner, stage or repository limit and the items holding its slots. A parked `ci.passed` gate shows the latest known CI state instead of its last evaluation message (#119).
- The issue status comment and the item details show which acceptance criteria the reviewer approved at the change's current head (#122).
- Every `agent.run` prompt includes the item's current handover: todos, open review findings, the change and its CI state, and the worktree (#116).
- `bun run docs:screenshots` regenerates the documentation screenshots from an isolated demo instance (#107).

### Changed
- The board summaries (The line, Needs you) appear only on Board, so other dashboard pages start at the top, and the dashboard navigation is simplified (#105).

### Fixed
- Codex result schemas are valid for strict structured output; Codex runs no longer fail before starting with `Invalid schema for response_format 'codex_output_schema'` (#110).
- `todo.set` keeps completed todos when an agent rewrites the list, so recorded progress is no longer lost (#112).
- The dashboard header and tabs stay usable at phone width (#104).
- The dashboard's Content Security Policy allows its web app manifest (#103).
- The managed acceptance-criteria section now has an "Acceptance Criteria" heading, and replaces a hand-written checklist instead of appearing beside it.

## [0.2.1] - 2026-10-06

Fixes the dashboard in the released executable, which stopped at load in 0.2.0.

### Fixed

- The dashboard works again in the released executable. Its browser script stopped at load with a
  `ReferenceError` (for example `rS is not defined`), so the page showed "not connected" and
  navigation did nothing. The quota countdown code it embeds referred to a helper by a name the
  minified build renames.

## [0.2.0] - 2026-10-06

The first release of Conveyor as a standalone package.

### Added

- Conveyor ships as one self-contained Linux executable per architecture (x64; arm64 when its tests
  pass). It embeds the Bun runtime, dashboard, fonts, result schemas, packaged default configuration,
  MCP server and sandbox bridge, and it is published on GitHub Releases with `install.sh` and
  `checksums.txt`. Installing it needs no source checkout, no `node_modules` and no Bun.
- `install.sh` verifies the checksum and installs into `<prefix>/versions/<version>`, switching
  `<prefix>/current` atomically.
- A Conveyor home (`--home`, `CONVEYOR_HOME`, default `~/.conveyor`) keeps configuration, state,
  logs, artifacts and worktrees apart from the installed executable.
- A single configuration entrypoint, `conveyor.yaml`, with `!include`, `!include_dir_named`,
  `!include_dir_merge_named` and `!secret` (from a git-ignored `secrets.yaml`), and with packaged
  defaults through `!include builtin:<file>`.
- Errors name the file and the key path. Include cycles, duplicate keys and missing secrets are
  diagnosed. Secrets are redacted wherever configuration is shown or stored.
- New CLI commands, with `--help`, `--json` and stable exit codes:
  - `init`, `doctor`, `version`
  - `config check | show | compare | migrate | builtin`
  - `serve`, `service install | start | stop | restart | status | uninstall`
  - `status`, `board`, `item show | history | logs | retry | pause | resume`
  - `questions list | answer`, `logs`
  - `upgrade`, `rollback`, `cleanup`, `diagnostics export`, `admin reset-password`
- A local control socket (`<home>/run/control.sock`, private to the service account) through which
  the CLI uses the same service operations as the dashboard.
- Pausing and resuming an item from the CLI (it removes or restores the enrollment label).
- Draining: the service stops admitting work while running work finishes. It is used by
  `service stop --drain`, `service restart --drain`, `upgrade` and `rollback`.
- `upgrade` and `rollback` drain, back up the database, switch releases, restart and verify. An
  upgrade requested by Conveyor's own deploy stage (`upgrade --no-wait`) switches after that stage
  ends.
- `rollback --restore-backup` returns to the pre-upgrade database when an upgrade migrated it. An
  older release refuses a database migrated by a newer one.
- Service logging to stdout/stderr and `<logs>/conveyor.log`: JSON lines, rotated by size
  (`settings.logging`). Records are correlated by repository, item, stage and run, and redacted.
- Retention of finished work (`settings.retention`) for run events and run artifacts of closed,
  done or offboarded items.
- Script interpreters: `script.run`, legacy script stages and check scripts take `interpreter` (for
  example `[python3]`). Scripts without one still run as `bun run <script>` and need Bun installed.
- `web.sessionSecret`, `web.push` and the GitHub provider's `webhookSecret` can be set in the
  configuration (for example with `!secret`). The `CONVEYOR_*` environment variables still work.

### Changed

- **Breaking:** the default dashboard address of a `conveyor.yaml` entrypoint is `127.0.0.1:7788`
  (it was `127.0.0.1:4300`). A configuration directory keeps 4300, and `config migrate` writes the
  address out, so a migrated configuration keeps its port.
- **Breaking:** with a Conveyor home, a single-file configuration's unset `settings.database`,
  `logs`, `workspaces` and `artifacts` default to `<home>/state/conveyor.sqlite`, `<home>/logs`,
  `<home>/worktrees` and `<home>/artifacts`. They were `<config dir>/data/...`; set them explicitly
  to keep the old locations. A configuration directory keeps its old defaults.
- **Breaking:** `examples/config` holds one section value per file (`providers.yaml`,
  `harnesses.yaml`, `agents.yaml`, `pipelines.yaml`), so each can be included. The parsed content
  is unchanged. A pinned `import` of a commit from before this change still reads the old layout.
- `serve` no longer requires `CONVEYOR_USERNAME`, `CONVEYOR_PASSWORD_HASH` or
  `CONVEYOR_SESSION_SECRET`. Accounts live in the database (`conveyor init` creates the first). The
  session secret is generated once and kept beside the database, and the variables still work.
- `check-config` is now `config check` and `config compare`; the old spelling remains as an alias.

### Deprecated

- Loading a configuration directory (`--config <dir>`), and the Git-pinned `import`. Both still
  work with a warning; `conveyor config migrate` converts to a tag-based `conveyor.yaml`.

### Removed

- `conveyor hash-password --password <value>`, which put the plaintext password in the command
  line. Use `conveyor init` or `conveyor admin reset-password`.
