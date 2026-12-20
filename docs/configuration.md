# Configuration

Conveyor reads one entrypoint, `conveyor.yaml` (by default `<home>/config/conveyor.yaml`). It can
hold everything, or place content in other files with tags written where the content belongs. The
entrypoint therefore shows the whole shape of the configuration and where every section comes from.
Each value has exactly one source.

Contents:

- [Tags](#tags)
- [Secrets](#secrets)
- [Packaged defaults](#packaged-defaults)
- [Defaults that come from the home](#defaults-that-come-from-the-home)
- [Migrating from pipelines](#migrating-from-pipelines)
- [Logging and retention](#logging-and-retention)
- [Periodic Operator checks](#periodic-operator-checks)
- [Operator board boundary](#operator-board-boundary)
- [Events](#events)
  - [How Conveyor reads GitHub](#how-conveyor-reads-github)
  - [Webhook health](#webhook-health)
- [Operator scripts](#operator-scripts)
- [Refinement outputs (issue type, fields, Refinement section)](#refinement-outputs-issue-type-fields-refinement-section)
- [Configuration directories (deprecated)](#configuration-directories-deprecated)
- [Validating](#validating)
- [GitHub outages](#github-outages)
- [Temporary script failures](#temporary-script-failures)
- [Follow-up acknowledgement](#follow-up-acknowledgement)
- [Settings and run environments](#settings-and-run-environments)
- [Reference](#reference)
  - [Repository concurrency](#repository-concurrency)
  - [Repository in-progress limit](#repository-in-progress-limit)
  - [Installation stages, overrides and skip](#installation-stages-overrides-and-skip)
  - [Manual exit-gate approval](#manual-exit-gate-approval)
  - [Protected-path approval](#protected-path-approval)
  - [Manual stage-entry approval](#manual-stage-entry-approval)
  - [Merge recovery](#merge-recovery)
  - [Legacy configuration (deprecated, still supported)](#legacy-configuration-deprecated-still-supported)
  - [Agents](#agents)
  - [Harnesses](#harnesses)
  - [Canonical role names and plugins](#canonical-role-names-and-plugins)
  - [CI providers](#ci-providers)

```yaml
# conveyor.yaml
settings:
  runners: 4

web:
  listen: 127.0.0.1:7788
  publicUrl: https://conveyor.example.com

providers: !include providers.yaml
harnesses: !include builtin:harnesses.yaml
agents: !include_dir_merge_named agents/
stages: !include builtin:stages.yaml
repositories: !include_dir_named repositories/
```

```yaml
# repositories/meal-planner.yaml: the file name is the repository id; no wrapper section
items: github
code: github
ci: { mode: disabled }
address: owner/meal-planner
folder: ~/codes/meal-planner
agentEgress: { allowLoopbackMcp: true, httpsHosts: [registry.npmjs.org] }
```

`conveyor init` writes a starter entrypoint that includes the packaged defaults. `conveyor config
check` validates the configuration and prints every repository's compiled plan. `conveyor config
show` prints the effective configuration with secrets redacted.

## Tags

| Tag | Result |
| --- | --- |
| `!include <file>` | The file's content becomes this value. |
| `!include_dir_named <dir>` | A map: file name without extension → that file's content. |
| `!include_dir_merge_named <dir>` | The maps of every file in the directory merged into one; a key defined twice is an error. |
| `!secret <key>` | The value of `<key>` in `secrets.yaml` beside the entrypoint. |
| `!include builtin:<file>` | A packaged default embedded in the executable (`conveyor config builtin` lists them). |

- Paths in tags resolve against the file that contains the tag. Paths inside an included file
  (instructions, scripts, folders, settings paths) also resolve against that file. `~/` means the
  service account's home.
- Includes nest; a cycle is an error that prints the include chain.
- Directory tags read only `*.yaml` and `*.yml` files directly in the directory (not subdirectories),
  in sorted order.
- Every error names the file that defined the value and the key path inside it, for example
  `repositories/meal-planner.yaml: overrides.stages.delpoy references unknown stage "delpoy"`.

## Secrets

Keep credentials out of Git, including out of a private configuration repository.
`secrets.yaml` sits beside the entrypoint, and `conveyor init` adds it to `.gitignore`:

```yaml
# secrets.yaml (never committed)
github_webhook_secret: "..."
session_secret: "..."
```

```yaml
# conveyor.yaml
providers:
  items:
    github: { type: github, webhookSecret: !secret github_webhook_secret, labels: { ... } }
web:
  sessionSecret: !secret session_secret     # optional: Conveyor generates and keeps one otherwise
  push: { publicKey: "...", privateKey: !secret vapid_private_key, subject: mailto:ops@example.com }
```

A missing key is a validation error that names the key and never prints a secret value. Values
from `!secret` are redacted from `config show`, the stored configuration snapshot, service logs and
diagnostics exports.

If `secrets.yaml` is malformed, Conveyor reports only its file name and YAML parser position, for
example `cannot parse secrets.yaml: invalid YAML at line 2, column 1`. It never includes a secret
value, source excerpt, or parser token from that file. Malformed ordinary configuration YAML,
including an entrypoint or `!include` file, keeps the YAML parser's detailed diagnostic to help
troubleshoot configuration syntax.

The environment variables `CONVEYOR_GITHUB_WEBHOOK_SECRET`, `CONVEYOR_SESSION_SECRET` and
`CONVEYOR_VAPID_*` still work as fallbacks.

## Packaged defaults

`builtin:` files are the reference configuration in [`examples/config`](../examples/config), embedded
in each release:

- `providers.yaml`, `harnesses.yaml`, `agents.yaml` and `stages.yaml`, each holding one section's
  value;
- `instructions/*.md`.

The packaged stages run `refinement`, `refinement-review`, `work-breakdown`, `planning`,
`implementation`, `review`, `merge`, `deploy`, `verify` and `cleanup`. `planning` runs the packaged
agent `tara`, who records a test plan with `item.setTestPlan`; its exit gate `item.testPlanComplete`
passes when every non-manual criterion has a planned case. The implementer and reviewer instructions
read that plan.

They need no clone of the Conveyor repository. A section either includes a packaged default or is
your own; defaults are not merged with overrides. To change a default, copy it into your
configuration (`conveyor config builtin builtin:agents.yaml > agents.yaml`) and include your copy.
Repositories change single tasks of a stage, or skip a stage, through `overrides` (see [Installation stages, overrides and skip](#installation-stages-overrides-and-skip)).

When included, the packaged files are written to `<home>/state/builtin/<digest>/`, because agents
read their instruction files by path.

## Defaults that come from the home

With a Conveyor home, unset state paths default to the home layout:

| Setting | Default |
| --- | --- |
| `settings.database` | `<home>/state/conveyor.sqlite` |
| `settings.logs` | `<home>/logs` |
| `settings.workspaces` | `<home>/worktrees` |
| `settings.artifacts` | `<home>/artifacts` |
| `web.listen` | `127.0.0.1:7788` |

The dashboard's external address is `web.publicUrl`, separate from the listen address. A reverse
proxy provides HTTPS.

## Migrating from pipelines

`pipelines:` and a repository's `pipeline:` are deprecated and will be removed in a later release.
When a configuration uses either, `config check`, `doctor` and the service startup log print a
warning that names each file using them and points to `conveyor config migrate --stages`. It is a
warning only: exit codes and behaviour are unchanged, and a configuration without them prints none.

To move to one installation stage list:

1. **Upgrade** Conveyor to a release that accepts `stages:` and restart it as usual.
2. **Run `conveyor config check`.** It names every file that still uses `pipelines:` or `pipeline:`.
3. **Run `conveyor config migrate --stages`.** It reads the configuration file, builds one `stages:` list, turns each repository's differences into `overrides.stages.<stageId>` entries and `skip: true`, and writes `*.migrated.yaml` beside each original. It never changes the originals.
4. **Read the comparison.** The command prints `conveyor config compare` for every repository, current plan against migrated plan. Each repository must show no differences you did not intend before you continue.
5. **Replace the files and restart with `--drain`.** Move the `*.migrated.yaml` files over the originals, run `conveyor config check` (no deprecation warning remains), then `conveyor service restart --drain`.

The command reads only inline configuration. If your files use `!include` or `!include_dir_named`
(for example the layout `conveyor init` wrote), it stops with an error and writes nothing, and it
writes a single migrated entrypoint rather than a migrated copy of each included file. Write the
`pipelines:` and `repositories:` values inline in one file first, migrate that file, then split
the result back into includes by hand before step 5.

If the pipelines order the same stages differently, the command stops without writing anything,
because one list has one order. Make the order the same first: reorder the stages of the
differing pipelines in the original files, run `conveyor config check` and `conveyor config compare`
to confirm the plans still behave as intended, then start again at step 3.

## Logging and retention

```yaml
settings:
  logging:
    level: info             # debug | info | warn | error
    format: text            # stdout/stderr; the file is always JSON lines
    maxFileMegabytes: 10    # <logs>/conveyor.log rotates when it would exceed this
    keepFiles: 5            # conveyor.log.1 ... .5; older files are deleted
  retention:
    runHistory: 90d         # run events (agent transcripts, tool calls); default unlimited
    artifacts: 30d          # per-run artifact directories; default unlimited
    webhookDeliveries: 7d   # stored webhook payloads; default 7d, minimum 24h
```

The retention settings apply to run events and non-home per-run artifacts of finished runs whose
items are closed or done, and to finished steering runs. Independently of those settings,
every terminal run's private `home` directory is reclaimed, including runs of open, parked and
stopped items; a running run's home is never selected. Recorded results, events and artifacts outside
that private home remain subject to the configured retention policy. The service checks at start and
daily; `conveyor cleanup` applies the same operations on demand. Before deleting a selected home,
cleanup restores the service owner's read, write and execute access to its real directories so that
restricted caches and temporary directories can be removed. Symbolic links, including a link used as
the home itself, are removed as links and their targets are never inspected or changed. A dry run
does not change permissions or remove homes. If a selected home still cannot be reclaimed, Conveyor
warns once with its run ID and failure reason; the receipt survives service restarts, while a newly
failing home still produces its own warning.

`webhookDeliveries` bounds how long the payload of each received webhook delivery is kept (default
`7d`). It cannot be shorter than 24 hours, the window in which Conveyor checks for missed deliveries;
a shorter value is a configuration error. Older deliveries are deleted in bounded batches by the
daily pass and by `conveyor cleanup`, which reports how many it deleted (or, with `--dry-run`, would delete).

## Periodic Operator checks

`web.steering.periodic.interval` opts the configured Operator into periodic checks.
It uses the existing `web.steering.agent` and its configured model and effort. Set
the interval as a duration, for example:

```yaml
web:
  steering:
    periodic:
      interval: 15m
```

On each interval, Conveyor first reconciles the board. It starts a scheduled
Operator run only when at least one enrolled, configured board item is stopped
(`blocked`, `error`, `needs-input`, `needs-intervention`, or `rejected`). Empty,
healthy, paused-only and completed-only boards do not start a run.
After a restart, the first check waits for the next interval; missed intervals
are not replayed in a burst.

Scheduled checks never overlap another scheduled or owner-started Operator run;
an owner request takes precedence, and shutdown or drain admits no new check.
Their authority is deliberately narrower than an owner-started Operator: they
can inspect the board and stopped-item history, retry only an eligible item with
new supporting evidence, answer an open question only from unambiguous current
evidence, and report the result. They cannot move backlog items or take
unrelated board actions. Failed source writes remain visible and are retried
without recording a successful answer prematurely.

## Operator board boundary

The default Operator runs in `access: confined`. Owner-started and scheduled
Operator runs receive a fresh, empty scratch directory instead of a Conveyor
workspace, home, configuration, or database. The mount namespace additionally
exposes only the resolved Codex and scoped MCP runtime directories, run-scoped
MCP context, resolver and CA files, and the single Codex `auth.json` the harness
needs. `HOME` remains the scratch directory. The scratch directory remains
writable for temporary files during that run. If this filesystem boundary cannot
be established, Conveyor stops the run before it starts the agent.

Use `operator.findItem` or `operator.getItemHistory` with `#318`, `318`,
`conveyor 318`, `conveyor318`, `conveyor#318`, `owner/my-app#318`, or the
board item id `my-app:318`. Bare numbers return every matching visible board
item; a repository-qualified reference returns matching items only from that
repository. If no visible board item matches, the Operator reports that the
reference is not on this configured board and does not look elsewhere.

## Events

Every change Conveyor makes is recorded in its event log ([events.md](events.md) lists them). The
dashboard updates live from it, `conveyor events` prints it, and event sinks deliver it outside
Conveyor, for example to an analyzer or a log shipper. Each event has a class: `fact` (a change of
Conveyor's own state), `ingest` (what a plugin observed, such as a webhook delivery) or `trace` (what
the service is doing: timers firing and scheduling decisions). Traces are kept for a day.

```yaml
settings:
  events:
    retention: 30d          # how long the log keeps events (default 30d); cleanup prunes older ones
    sinks:                  # default none
      - { type: jsonl, path: /var/log/conveyor/events.jsonl }
      # classes: [fact, ingest]   # which classes it receives (default: no traces)
      # includeContent: false     # whether events that may carry user-written text are delivered
    fallback:               # how long a wait for a webhook event sleeps when none comes
      default: 15m          # any event wait without its own value
      ci: 5m                # waiting for CI (ci.passed, ci.settled, advisory CI watches)
      change: 10m           # waiting for a pull request (change.mergeable)
      dependencies: 30m     # waiting for blockers (item.dependenciesMet)
```

### How Conveyor reads GitHub

Conveyor keeps a copy of what it reads from GitHub in its database. Every read is answered from the
copy; only an item it does not hold, or one older than its lifetime, is read from GitHub. GitHub
stays the source of truth: the copy saves requests and is never trusted past its lifetime.

- **Deliveries keep the copy current.** An issue, comment or pull request delivery carries the whole
  object and replaces the held one, unless the copy already holds a newer state of it. A check-run
  delivery updates the commit's check runs. A review, review comment or thread, relationship or
  `member` (collaborator) delivery drops what it changed, so it is read when next needed.
- **Conveyor's own writes keep it current too.** An issue or pull request edit stores the object
  GitHub returns, a label change keeps the returned labels, and any other write drops what it
  changed.
- **A restart reads nothing the copy holds.** At start Conveyor asks GitHub to redeliver what it
  missed while stopped, and lists the issues changed since the newest change it stored.
- **The merge decides mergeability.** Conveyor does not wait for GitHub to compute whether a change
  is mergeable: it merges, and a refusal follows the merge action's `onFail` (the packaged stages return a
  conflict to implementation). A refusal while GitHub is still computing is retried, not treated as a conflict.
  Branch protection on the base branch is what enforces the checks and reviews a repository
  requires.
- **Waits** for something GitHub reports by webhook (CI finishing, a new pull request head, a blocker
  closing) name those events and run again within seconds of one. When none comes they look again
  after their `settings.events.fallback`, from the copy.
- **Nothing is read periodically.** A repository without a managed webhook (polling) is still read in
  full every `settings.reconcileInterval`, and its waits poll at their `wait.poll`.

How long each kind of data is used before it is read again:

```yaml
settings:
  githubCache:
    issue: 1h               # an issue, its events, comments, sub-issues and blockers
    change: 1h              # a pull request, its reviews and review threads
    permission: 1h          # a person's permission on a repository
    runningChecks: 15m      # a commit's check runs while one still runs
    finishedChecks: unlimited  # a commit whose check runs all finished (a re-run arrives by delivery)
    other: 1h               # anything else, such as workflow files
```

Each stored item records its kind, the format version Conveyor wrote it in and when it was read.
An item of another format version (after an upgrade that changes what is stored) is read again.
**Sync now** on a repository's page drops the repository's copy and reads it afresh.

`settings.events.reconcileInterval` and `settings.events.fullReconcileInterval` are deprecated: they
are accepted with a warning and have no effect.

### Webhook health

A webhook is healthy while deliveries arrive. When a repository has had no delivery for an hour,
Conveyor asks GitHub to ping the webhook (one request); the ping arriving keeps it healthy. Only a
ping that does not arrive within five minutes marks the repository unhealthy: the dashboard and
`conveyor doctor` show it and a `webhook.healthChanged` event records it, for an admin to
investigate. Nothing else changes with it: waits keep their deadlines and nothing switches to
polling. A request GitHub refuses (an outage, the rate limit) never changes health. The next
delivery marks it healthy again and asks GitHub for the deliveries it missed.

Deliveries GitHub could not make, for example while Conveyor was restarting, are asked for again
once Conveyor listens after a start and when deliveries resume after an outage: it lists the
webhook's recent deliveries and asks GitHub to send again, at most 50 at a time, those of the last
day that failed and never arrived. This needs the same permission as configuring the webhook;
without it Conveyor warns once.

GitHub sends no event for some changes, such as a collaborator's permission or a repository's
visibility. A superuser can read one repository afresh at once with **Sync now** on its page, in
the Setup section: every issue, every enrolled item's provenance and author permissions,
relationships, pull request heads and CI, and a ping of the webhook.

A `jsonl` sink appends each event as one JSON line, rotated with the `settings.logging` size rules.
It receives the classes in `classes` (`fact` and `ingest` unless set; add `trace` to see the
service's own activity). Event types that may carry user-written text are marked *content* in
[events.md](events.md); a sink receives them only with `includeContent: true`. The events a sink
does not select are passed over, not held back.
Each sink keeps its own position in the database: it receives every event at least once and in
order, resumes after a restart where it stopped, and retries a failed delivery with backoff (up to a
minute) without slowing Conveyor down. A new sink starts with the events the log still holds. When
retention removes events a sink has not received, the sink logs how many it missed and continues.
Event payloads carry identifiers and states, never secrets or user-written text.

## Operator scripts

`script.run` tasks, legacy script stages and check scripts run
`<interpreter> <script>`. `interpreter` is an argv prefix and defaults to `[bun, run]`, so
TypeScript and JavaScript scripts need Bun installed on the machine, separately from the Conveyor
executable:

```yaml
- { id: deployScript, task: script.run, with: { script: ./stages/deploy.py, interpreter: [python3], recovery: reconcile } }
- { id: verifyScript, task: script.run, with: { script: ./stages/verify, interpreter: [], recovery: replay-safe } }   # executed directly
```

The script protocol (JSON request on stdin, JSON result on stdout, and `observe` for reconciling
scripts) is the same for every interpreter; see [tasks.md](tasks.md#script-protocol).
`conveyor doctor` checks that every interpreter the configuration uses is installed.

A native `script.run` step runs confined in Bubblewrap by default, for both `apply` and `observe`.
The script sees an empty filesystem holding only what it is granted, in its own process namespace:

- the working folder (the item's workspace, or the repository folder when there is none), writable;
- the script file and the files in `with.readableFiles`, each read-only and exact: only that file,
  never its folder. A relative entry resolves like `with.script`, against the directory of the
  configuration document that holds the step; a missing entry or a directory fails setup;
- the interpreter, read-only, found on the script's `PATH`;
- the union of the `settings.writableRoots` (writable) and `settings.toolchainPaths` (read-only)
  of the root, the repository, the effective native stage and the step (`with.settings`), in that
  order, each entry once. A grant that would expose Conveyor's own state is refused;
- a private `HOME` and `TMPDIR`, removed when the run ends.

The script's environment is unchanged: the `settings.environment` of the same four levels plus the
`CONVEYOR_*` run context, with `HOME` and `TMPDIR` replaced by the private directories. The request on
stdin, the JSON result on stdout, exit 75 and `transient: true`, and the idempotency key do not change.

Network: a repository without `agentEgress` leaves the script on the host network. A repository with
`agentEgress` gives the script its own network namespace. It reaches only the union of the
`settings.httpsHosts` of the four levels (and the repository's `agentEgress.httpsHosts`) through a
proxy, and the repository's `localServices`; `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` and the service
variables are set for it and replace the service's own. A script never receives a credential relay or
an MCP route.

If the sandbox cannot be set up (Bubblewrap missing, an interpreter that is not installed, a declared
file that does not exist, a grant that exposes Conveyor's state), the step fails as an infrastructure
error, which the stage retries with `settings.retries` like an agent run. The script never runs on the
host as a fallback, and no result is recorded. Interrupting or pausing the item ends the script's
whole process tree.

```yaml
- id: deployScript
  task: script.run
  with:
    script: ./stages/deploy.ts
    recovery: replay-safe
    readableFiles: [./assets/manifest.json]
    settings:
      writableRoots: [/var/lib/deploy-cache]
      toolchainPaths: [/opt/deploy-sdk]
      httpsHosts: [deploy.example.com]
```

To run a step directly on the host, as before, state it with `with: { sandbox: false }`. It is the
only opt-out. `sandbox` accepts only a boolean. `conveyor config check` lists each effective native
script step that runs on the host by repository, stage and step as explicit host execution
(`sandbox: false`); `--json` adds the same list as `scriptSteps`. Sandboxed steps are not listed.
Legacy script stages and check scripts are not affected: they keep running on the host.
`conveyor config check` also checks, without launching it, that each effective sandboxed step can be
set up, and reports each step that cannot by repository, stage and step with the reason, for example
a script under a protected service location or an interpreter that is not installed. No item or
workspace exists at check time, so the repository folder stands in for the working folder and the
working-folder checks are skipped. Script steps and agents placed on a [worker](workers.md) are reported when no worker
could ever run them. `--json` lists the failing steps as `sandboxSetupErrors`
(`repository`, `stage`, `step`, `reason`) and sets `valid` to `false`. Any such error makes the exit
code 3 in text and JSON mode. Configured secrets are redacted from the reason, and a text line escapes
line breaks in it; the host-step lines are still printed. Steps with `sandbox: false` and the packaged placeholder scripts are
not checked.
`conveyor config check` also lists each effective sandboxed native script step that has an effective
image (resolved from the step, the native stage, the repository and the root, most specific first)
with its repository, stage, step and image reference, one line per step; `--json` adds the list as
`images` (`repository`, `stage`, `step`, `image`). Steps without an image and `sandbox: false` steps
are not listed. A reference without a digest can change under the same tag, so `config check` warns
for each such step, naming repository, stage, step and reference, and `--json` lists the warnings as
`imageWarnings`. The warning does not change validity or the exit code. Pin images with a digest
(`@sha256:<digest>`).

```yaml
- { id: deployScript, task: script.run, with: { script: ./stages/deploy.ts, recovery: replay-safe, sandbox: false } }
```

**Upgrading.** The default changed from the host to the sandbox. To keep every native step on the
host at first, run `conveyor config migrate --preserve-script-host --to <dir>`: it writes a separate
configuration with `with: { sandbox: false }` on each native script step. Then remove the setting
from one step at a time, grant what that script needs (`readableFiles`, `settings.writableRoots`,
`settings.toolchainPaths`, `settings.httpsHosts`). Scripts and declared paths kept in
protected service locations (for example under the service user's `~/.config` or `~/.local/share`)
must be moved, granted differently, or marked as host steps with `sandbox: false`;
`conveyor config check` and `conveyor doctor` report them.

A script that runs on the host (`sandbox: false`, a legacy script stage or a check script) runs as the
service, but with only the variables its configuration lists (see
[Settings and run environments](#settings-and-run-environments)): the root's, the repository's, the
stage's and the step's own `settings.environment`, plus the service's `HOME` and `TMPDIR` and the run's
`CONVEYOR_*` context. A variable a script needs from the service, such as `SSH_AUTH_SOCK` or
`XDG_RUNTIME_DIR`, is listed with an empty value:

```yaml
- id: deployScript
  task: script.run
  with:
    script: ./stages/deploy.ts
    recovery: reconcile
    settings:
      environment: { SSH_AUTH_SOCK: , DEPLOY_HOST: !secret deploy_host }
```

### Container launch

A sandboxed native `script.run` step with an effective image runs in a container started from that image by
`settings.containerRuntime` (`docker` or rootless `podman`) instead of in Bubblewrap, for both `apply` and `observe`.
A step without an effective image keeps the Bubblewrap launch, and `sandbox: false` still runs on the host.

- The image is prepared first (see `settings.containerRuntime` below). The container then starts with `--platform` set to
  the host platform and `--pull never`, so preparation is the only pull; the image's entrypoint is cleared so the
  interpreter runs as given; `--security-opt no-new-privileges` is set; and `--rm` removes it when it exits.
- The working folder (the item workspace, or the repository folder without one) is bind-mounted read-write at
  `/workspace`, which is the working directory. A working folder that is one of Conveyor's own directories (state,
  logs, artifacts) is refused. The script is mounted read-only as an exact file (at its `/workspace` path when it lies in the
  working folder). The interpreter (default `bun run`, `[]` for the script itself) is resolved inside the image, not on the host.
- The process runs as the service user, never root: a service that runs as root is a setup failure. Docker gets
  `--user <uid>:<gid>`, which gives the service user's ownership only on a daemon without user-namespace remapping, so
  rootless Docker and a remapped daemon are setup failures. Rootless Podman gets `--userns=keep-id` and the same `--user`.
  Files the script writes in `/workspace` keep the service user's ownership on the host.
- The script protocol arrives on stdin as for any step. `workspace` (and `repository.folder` when there is no workspace)
  is `/workspace`, the only place the working folder exists in the container, and so is any configured variable whose value is
  the working folder or a path in it. A repository folder next to a workspace is not mounted.
- `HOME` and `TMPDIR` are private directories mounted read-write (`/conveyor/home`, `/conveyor/scratch`). Only the
  configured environment is passed, through a private file and not the engine's arguments (a value cannot contain a line break);
  the engine's own proxy variables are not inherited. The host's `PATH` names host directories, so the image's own `PATH`
  applies unless `PATH` is set explicitly in `settings.environment`.
- The container never joins the host network, publishes a port or gets extra privileges. Without `agentEgress` it has no network
  (`--network none`). With `agentEgress` it has the same policy as a Bubblewrap script: its only routes are the run's egress proxy,
  which lets port 443 reach exactly the resolved `httpsHosts`, and the repository's `localServices` at their endpoints, with the
  same `HTTPS_PROXY`, `NO_PROXY` and service variables a Bubblewrap launch gives. It never gets a credential relay, a
  control-plane proxy or an MCP route. A second, short-lived holder container of the same image has no network of its own and runs
  Conveyor's executable, mounted read-only, to turn the run's host sockets into loopback ports; the script's container joins the
  holder's network (`--network container:<holder>`) and mounts nothing of Conveyor. The image therefore needs no Conveyor tooling, but
  the executable must run in it (a glibc image for the packaged Bun). A run network that cannot be set up (a service socket that
  is not a socket, a path that is too long, a holder that does not start) is an infrastructure error: the script does not start, and
  nothing falls back to the host network, `--network none` or Bubblewrap. Caches are not part of this launch, except the optional package cache below.
- A repository that sets `settings.packageCache` also gets its own named volume mounted read-write at the configured `target` (see [Package cache](#package-cache)); without it nothing named is mounted.
- Host paths are granted only through the access lists, as bind mounts at the same path inside the container: each
  `writableRoots` entry read-write, each `toolchainPaths` entry read-only, and each `readableFiles` entry read-only as that
  exact file (its folder is not mounted). So a migration from the Bubblewrap sandbox can be gradual. Nothing else of the host
  is mounted: only the working folder, the script, the private `HOME` and `TMPDIR` and these grants. A grant that exposes
  a protected service location or the configuration folder, or that the Bubblewrap launch would refuse, fails setup with the
  same message as an infrastructure error, before anything starts and with no fallback. `HOME` and `TMPDIR` are fresh for every
  run and are not shared between runs.
- A missing engine, an image that cannot be prepared and a container that cannot start (the engine exits 125, 126 or 127 without the
  script having written anything) are setup failures: an infrastructure error, retried under `settings.retries`. A script that exits
  with one of those statuses after producing output failed on its own. The script never runs on the host or in Bubblewrap,
  and no result is recorded. A run interrupted while its image is prepared starts no container.
- When the step ends, or is interrupted, the container is force-removed and the removal is confirmed within the
  interrupt grace; a container that cannot be removed is an infrastructure error.

#### Agent runs

An agent run (`agent.run`) whose effective image is set starts its harness in a container from that image instead of in
Bubblewrap, for Claude Code, Codex and pi alike. The effective image is the most specific `settings.image` of the root, the
repository and the native stage the agent runs in, as a whole object, resolved as for a script step; an image set for another
repository or stage does not apply. Without one the run keeps the Bubblewrap launch, even when `settings.containerRuntime` is
configured. The run's `settings.retries` apply to every failure below.

- **The harness binary comes from the host.** The image is not required to contain the harness. The harness executable (with
  its standalone release directory when that layout applies, such as Codex's), the Conveyor MCP command and each configured MCP
  server command are mounted read-only from the host at their resolved paths, as explicit grants. The image supplies the
  libraries and interpreters they need (a glibc image for the packaged Bun, Node for a `#!/usr/bin/env node` harness): a
  mismatch makes the harness exit as the engine does when a command cannot be run, which is an infrastructure error. A command
  that does not exist, or that lies in Conveyor's own state (the database, logs, artifacts and workspaces directories, the
  configuration folder, the Conveyor home), fails the run before any container starts, naming the server or the command. Conveyor's
  own state is never mounted to make a harness available, nor is the engine's socket.
- **Mounts.** The working folder is bind-mounted at `/workspace`, read-write for a `workspace-write` agent and read-only for a
  `read-only` one, and is the working directory; every variable or argument that names it names `/workspace` (a server
  argument `{workspace}` too), and a path the harness reports under `/workspace` is recorded as the working folder's. The run's
  private home and scratch are mounted at their own paths. The service's own harness directory, with the login and every
  session, is never mounted: the run's home holds a private one, with only the records of the session it resumes, and the
  session comes back when the run ends. `writableRoots` (workspace-write only) are mounted read-write and
  `toolchainPaths` read-only at their own paths, under the guards of the Bubblewrap launch and the protected service
  locations (state, the Conveyor home, credential and runner directories). The run's MCP context file (its scoped lease, which
  the Conveyor MCP server reads) is mounted read-only alone, never its directory. A linked worktree keeps the narrow Git access
  Bubblewrap gives, at the host paths its `.git` file names: its own metadata, objects, refs and logs (read-write for a
  `workspace-write` agent, read-only otherwise) and the configuration and packed refs, read-only. Codex also gets its result
  directory. Nothing else of the host is mounted.
- **Network.** The container joins a run network holder (the same holder as for script steps), never the host network and never a
  published port. The holder forwards the same loopback ports as the Bubblewrap launch: the data-plane proxy, the control-plane
  proxy of the harness's own endpoint, the credential relay, the MCP route and the repository's `localServices`. The harness
  authenticates through the relay with a per-run placeholder; the real credential, tokens and other secrets never enter the
  engine's arguments or a mount. A run in a container always has this network, with or without an `agentEgress` block (without
  one, the allowlists are empty); the MCP route follows the same rule as for Bubblewrap (`allowLoopbackMcp` when `agentEgress` is
  declared). A login that cannot be routed through the relay (a Codex login of an unsupported shape, pi's `credentialVariables`
  or `auth.json`, since pi has no relay) fails the setup as an infrastructure error instead of being copied into the container:
  run such an agent without an image. A configured MCP server's environment reaches the container only through the private
  home, never the engine's arguments.
- **Environment.** The run's environment (including `PATH`) is passed through a private file, so the image should provide the
  tools the host `PATH` names (`bash` for Claude Code).
- **Existing installations.** Setting `settings.image` at the root, a repository or a stage now also applies to agent runs, which used
  to ignore it. Scope the image to the script steps that need it (a native stage), or use an image with the libraries the host
  harness needs (glibc, Bash, Node for pi), before upgrading.
- **Placement and limits.** `settings.placement` can send the run to a [worker](workers.md#run-an-agent-on-a-worker), which has
  its own harness installation and gets neither a login nor any path of this host. `settings.resources` limits its container,
  here too.
- **Failures.** An image that cannot be prepared, a missing `settings.containerRuntime`, a root service, a run network that cannot
  be set up, a harness that cannot be made available and a container that cannot start (exit 125, 126 or 127 with no output) are
  infrastructure errors retried under `settings.retries`. The run never falls back to Bubblewrap, the host or another agent. The
  pre-run probe of MCP servers is not run through Bubblewrap for such a run. When the run ends or is interrupted the container is
  force-removed by name; a removal that fails is reported.

## Refinement outputs (issue type, fields, Refinement section)

A repository may let refinement fill the GitHub issue page beyond the criteria:

```yaml
repositories:
  conveyor:
    refinement:
      fields: [Effort, Priority]                                  # organization issue fields item.setFields may write
      require: { type: true, fields: [Effort], section: true }   # enforced by the refinement gate item.refinementComplete
```

`item.setType` accepts only a type the repository owner's organization defines, and `item.setFields`
only the fields listed in `fields` (single-select values must be one of the field's options, dates
use `YYYY-MM-DD`). `item.setRefinement` writes the managed `## Refinement` section of the body. The
gate names every required output that is missing and returns the item to refinement; it does not
require a type or field the owner does not define, nor one the credentials cannot read. Dates, the
work branch and the pull request are Conveyor's lifecycle facts and are not written by refinement.
`conveyor doctor` checks the credentials.

## Configuration directories (deprecated)

`--config <directory>`, which merged every YAML file found recursively, still loads with a deprecation
warning and keeps its v0.1 defaults (state under `<directory>/data`, port 4300). So does a
Git-pinned `import`. Convert either with:

```sh
conveyor config migrate --from <old-directory> --to <new-config-directory>
```

The command writes a tag-based `conveyor.yaml`: one file per section, and one file per repository
under `repositories/`. It keeps `!secret` references (the values move to the new git-ignored
`secrets.yaml`), copies instruction files into the new directory, and keeps script, folder
and state paths as they are, writing the effective settings and listen address out explicitly. It
then loads both configurations to verify the compiled plans and effective configuration. It exits
1 if it finds differences beyond any native script execution declarations requested by the operator.
`conveyor config compare <old> <new>` reports all plan differences.

## Validating

```sh
conveyor config check
conveyor config compare /path/to/other/conveyor.yaml
```

`config check` prints the configuration hash and then, for every repository that compiles, the
expanded plan of each stage: any configured `entry approval`, then the `actions` and `exit-gate` task instances in order with their
implicit loads (`(load item)`, `(load change)`...), `with` values, `wait` timeout and poll and the
effective `onFail` (marked `(default)` when not configured). A configured `approval: manual` entry
approval and manually approved exit gate are both shown; ordinary checks remain `[check]`. Legacy stages appear as their
`legacy.*` tasks. An invalid task, instance id, route or dataflow is reported with its file and path
before the service can start. `config compare` prints two configurations' compiled plans side by
side, marking entry and exit approvals and reporting an approval-setting change in its summary;
it exits 1 when the plans differ, including when only that setting differs.

Under each repository, `config check` then prints one block per stage and agent that stage runs
(stages in list order, agents sorted by id; a skipped stage prints none), headed
`Stage <stage>, agent <agent>:`. It lists the `writable roots`, `toolchain paths` and `https hosts`
the run resolves from the root, repository, stage, harness and agent levels, each entry once, or
`none`. A read-only agent prints no writable roots. A repository without `agentEgress` also gets the
line `https hosts have no effect: repository <id> has no agentEgress`; the hosts are still listed.

## GitHub outages

When a stage fails with a transient GitHub error (a 5xx, a GraphQL internal error, a push
`fatal error`, a truncated response) after the tools' own retries, the item does not stop. It waits
("Waiting for GitHub to recover"). `conveyor status` and the dashboard's System attention section
show one line for all waiting items, "GitHub unavailable since <time>, N items waiting", which
disappears when no item waits. Conveyor probes GitHub with `GET /rate_limit` on the
`settings.retries` backoff. Once GitHub answers, the item resumes at the same stage without a manual
retry. A permanent GitHub failure still stops the item as before.

`github.outageWaitLimit` is a duration (default `2h`) counted from the item's first failure. Past it
the item goes to `needs-intervention`, and its reason names GitHub and the first failure time.

```yaml
github:
  outageWaitLimit: 2h
```

## Temporary script failures

A `script.run` stage script that cannot proceed because something upstream is temporarily unavailable
can say so instead of failing. Exiting with code `75` (`EX_TEMPFAIL`), or printing a JSON result
with `"transient": true` (for example `{"outcome": "failure", "summary": "deploy not ready", "transient": true}`),
makes the item wait like it does for a GitHub outage: it stays at the same stage and Conveyor runs the
script again on the `settings.retries` backoff, with no manual retry. When the script later exits
`0` with a passing result, the stage completes. The wait is bounded by `github.outageWaitLimit`,
counted from the first temporary failure; past it the item goes to `needs-intervention`. Any other
non-zero exit code, or a failing result without `transient`, is handled as before. Conveyor does not
re-run installation workflows itself.

## Follow-up acknowledgement

Follow-ups are optional, human-owned reminders for work Conveyor cannot perform after delivery. To
use them, add an otherwise empty native stage at the point where acknowledgement should happen
(normally after cleanup). Its `item.followUps` exit gate is automatically required only when the
issue body's managed Follow-ups section contains notes:

```yaml
- id: follow-up
  actions: []
  exit-gate:
    - { id: acknowledge-follow-ups, task: item.followUps, manual: true }
```

An empty section advances immediately and sends no notification. Notes park the item as waiting
until a superuser selects **Done** on the board; the stage runs no agent. This is an opt-in native
stage: adding it to your stage list does not alter the packaged built-in stages.

## Settings and run environments

Every level of the configuration may hold a `settings` block with the same keys and meaning: the root `settings`, a repository's, a native stage's, a harness entry's and an agent's. A run inherits them down its hierarchy. Keys outside `settings` say what a thing is (`type`, `command`, `model`, `harness`, `instructions`); keys inside are inherited. A harness adds its own keys to the `settings` of its entry and its agents (see [Agent settings](#agent-settings) and [Harnesses](#harnesses)). The root `settings` also hold the installation's own keys (`runners`, `database`, `retries` and the others in the [Reference](#reference)), which no other level has.

| Level | Where | Its `settings.environment` reaches |
| --- | --- | --- |
| Root | `settings` | Every agent and script run. |
| Repository | `repositories.<id>.settings` | The repository's agent and script runs. |
| Stage | `settings` on a native stage in the `stages` list | The stage's agent and script runs. |
| Harness entry | `harnesses.<id>.settings` | The harness program of every agent on that harness, never its commands; not scripts. |
| Agent | `agents.<id>.settings` | That agent and its commands. |
| Script step | `with: { settings: { environment } }` on a `script.run` step | That script. |

The same levels take `settings.mcpServers` (root, repository, stage, harness entry and agent; not a script step), merged in that order: see [MCP servers](#mcp-servers). They also take the lists `settings.writableRoots`, `settings.toolchainPaths` and `settings.httpsHosts`: see [Access lists](#access-lists).

### Container image

`settings.image` names the OCI image a sandboxed native `script.run` step or an agent run runs in (see [Agent runs](#agent-runs) for the latter): `{ reference: string, pull?: "missing" | "always", platform?: "linux/amd64" | "linux/arm64" }`. `pull` defaults to `missing`; `platform` has no default and names a platform the step requires. It is set at the root `settings`, in `repositories.<id>.settings`, in a native stage's `settings` and in the `settings` of a `script.run` step. The most specific level that sets it wins, as a whole object: the order is root, repository, stage, step, and fields are never merged across levels (unlike the access lists, which are unions). A step with `sandbox: false` has no effective image and still runs directly on the host. A step with no image at any level has none either. A sandboxed step with an effective image runs in a container (see [Container launch](#container-launch)); a sandboxed step without one runs in Bubblewrap.

`settings.placement` (`local`, the default, `remote` or `prefer-remote`) says where a containerized `script.run` step or agent run starts. `{ where: "remote" | "prefer-remote", labels: [..] }` also names labels the worker must have. It may be set at the root, a repository, a native stage and a step (`with.settings`); the most specific level wins as a whole. Agent runs take it from the root, the repository or the native stage. A `remote` step or agent runs on a [worker](workers.md#run-a-step-on-a-worker), waits while none fits, and never runs on this machine instead. It needs `workers` and an image, but no `settings.containerRuntime`. A `prefer-remote` one runs on this machine when no worker is free. `config check` reports each `remote` step and agent that cannot run on a worker, with the reason.

`settings.resources` is `{ memory?: string, cpus?: number }`, for example `{ memory: 2GiB, cpus: 1.5 }`: what a containerized `script.run` step or agent run needs and may use at most. It is set at the same levels as `placement`, and the most specific level wins as a whole. The container gets these limits (`--memory` without extra swap, `--cpus`) here and on a worker. Without it there is no limit here. Bubblewrap and `sandbox: false` steps ignore it.

`settings.containerRuntime` names the engine that will run container images: `{ engine: "docker" | "podman", ociRuntime?: string }`. It exists only in the root `settings`. `ociRuntime` (for example `runsc`) is passed to the engine as its OCI runtime (`--runtime`); no OCI runtime is a default. There is no default engine: `config check` reports an error when a level sets `settings.image` and the root sets no `settings.containerRuntime`. Before a container starts, the image is prepared for the host platform (`linux/amd64` on x64, `linux/arm64` on arm64): a required `platform` that differs from the host fails first, `pull: missing` pulls only when the image is not present for the host platform, `pull: always` always pulls, and a missing runtime executable or a failed pull is a setup failure. Nothing falls back to Bubblewrap or the host.

### Package cache

`repositories.<id>.settings.packageCache` is `{ target: <absolute container path> }` (strict: `target` is required, unknown keys are errors). Only a repository sets it; the root, a native stage and a `script.run` step reject it. With it, every containerized step of that repository mounts the repository's own named volume read-write at `target`, so a file one step writes under `target` is there in the next step even though each container is removed. The engine creates the volume on first use; its name is derived from the repository id alone, so each repository gets its own and none is shared between repositories. On Docker, where a fresh volume belongs to root, a short helper container first hands the `target` folder to the service user (the script itself never runs as root). Without `settings.packageCache` nothing is mounted and no volume is created. Bubblewrap and `sandbox: false` host steps ignore the setting. There is no eviction or size limit.

Conveyor sets no package-manager variable itself: the repository points its tools at `target` through `settings.environment`, for example `npm_config_cache`, `NUGET_PACKAGES`, `PUB_CACHE` or `PIP_CACHE_DIR`.

```yaml
repositories:
  my-app:
    settings:
      packageCache: { target: /cache }
      environment: { npm_config_cache: /cache/npm, NUGET_PACKAGES: /cache/nuget, PUB_CACHE: /cache/pub, PIP_CACHE_DIR: /cache/pip }
```

### Access lists

`settings.writableRoots` (directories a workspace-write agent may write: absolute or `~/` paths), `settings.toolchainPaths` (read-only SDK and toolchain directories: absolute paths, outside Conveyor's own state) and `settings.httpsHosts` (hosts the run's commands may reach on 443 under a repository's `agentEgress`: fully qualified DNS names) are lists of strings at the root, in a repository, a native stage, a harness entry and an agent. A run gets the union of its levels in the order root, repository, stage, harness, agent, each entry once at its first position; a level never removes an entry. A native `script.run` step may carry the same three lists in its `with.settings`; its run gets the union of root, repository, stage and step (see [Operator scripts](#operator-scripts)). Each entry is checked like the deprecated name it replaces.

Deprecated names, still read (with a warning when the configuration loads) as the `settings` key at their own level: `agents.<id>.writableRoots` is that agent's `settings.writableRoots`; `repositories.<id>.agentToolchainPaths.paths` is the repository's `settings.toolchainPaths`; `repositories.<id>.agentEgress.httpsHosts` is the repository's `settings.httpsHosts`. `agentEgress` itself (turning egress on, `allowLoopbackMcp`, `localServices`) stays a repository key.

`settings.environment` is a map from variable name to value. A value is used as written (`~/` expands to the service account's home, `!secret` is resolved, numbers and booleans become text); an empty value takes the service's own value of that variable when the run starts, and a variable the service does not have is not set. An agent run starts from the levels in this order, the last definition of a name winning: root, repository, stage, harness, agent.

```yaml
settings:
  environment:                 # the root: replaces the default list below
    PATH:
    LANG:
    HTTPS_PROXY:

repositories:
  my-app:
    settings:
      environment: { NPM_CONFIG_REGISTRY: https://registry.example.com }

harnesses:
  claude-code:
    type: claude-code
    settings:
      environment:
        ANTHROPIC_API_KEY:     # Claude Code itself only: its commands never see it

agents:
  laleh:
    harness: claude-code
    settings:
      environment:
        NPM_TOKEN: !secret npm # the agent and its commands
```

- **Exactly what is listed.** A run sees the variables its levels list and nothing else; Conveyor filters no name. Without a root `settings.environment` the root lists `USER`, `LOGNAME`, `PATH`, `TERM`, `COLORTERM`, `LANG`, `LC_ALL`, `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`, all with the service's values; a root `settings.environment` replaces that list.
- **The harness level is for the harness program.** A variable whose winning definition is the harness entry's reaches the agent program (Claude Code, Codex or pi) but never the commands it runs or the MCP servers it starts: Codex leaves it out through its shell environment policy, Claude Code's `CLAUDE_CODE_SHELL_PREFIX` and pi's `shellCommandPrefix` remove it before each command. Every other level reaches the program and its commands. Put a harness's login (an API key, an OAuth token) here.
- **Harness logins.** Conveyor passes no harness variable on its own. A login the harness stored with its own login command (`claude login`, `codex login`, `pi auth login`) needs no variable: a run is given its own private copy, except a Codex login in a sandboxed run with a network policy (`agentEgress`), which stays on the host: Codex is pointed at the credential relay (a model provider of Conveyor's own, over HTTP without WebSocket) and holds only a per-run placeholder, and an expired ChatGPT token is refreshed on the host. A Codex login Conveyor cannot route (an unrecognised record, or a run without a sandbox network) keeps the private copy, which the run's commands can read, and the run logs a warning naming the reason. To use a variable instead, list it in the harness entry's `settings.environment`. For Claude Code a login or variable stays on the host, and Conveyor refreshes an expired login on the host (see the Claude Code section): its credential relay sends the real token or key upstream, and the run's sandbox holds only a per-run placeholder. Claude Code reads `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`; Codex reads `OPENAI_API_KEY` or `CODEX_API_KEY` (in a routed run it holds a placeholder instead of the key); pi reads its provider's key, such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `GEMINI_API_KEY`.
- **Set by Conveyor.** `HOME`, `SHELL`, `TMPDIR` and every `CONVEYOR_*` name are Conveyor's for every run, and a harness's private login directory (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`) is that harness's: listing one at any level is a configuration error (choose a harness's directory with its `configDir`). Under `agentEgress` the proxy variables are Conveyor's too. Each agent run gets `CONVEYOR_RUN_ID`, `CONVEYOR_REPOSITORY_ID`, `CONVEYOR_ITEM_ID`, `CONVEYOR_STAGE_ID` and `CONVEYOR_AGENT_ID` (identifiers only; the Operator's runs have no repository or stage).
- An MCP server's `env` and a local service's `environment` stay where they are: they belong to that server or service.
- The agent's `env` is the deprecated name of its `settings.environment` and still works, with a warning; it is no longer filtered.
- A script run (a `script.run` step, a legacy script stage or a legacy check's script) takes the root's, the repository's, the stage's and its step's `settings.environment` (`with: { settings: { environment } }`), the service's `HOME` and `TMPDIR`, and the run's `CONVEYOR_RUN_ID`, `CONVEYOR_REPOSITORY_ID`, `CONVEYOR_ITEM_ID` and `CONVEYOR_STAGE_ID` (a legacy check's evidence script runs before its run is recorded and has no `CONVEYOR_RUN_ID`). Nothing else is inherited from the service.

## Reference

The canonical shape names the three provider roles, the harnesses, and gives every stage `actions` and an `exit-gate`. This is the shape of the packaged defaults in [`examples/config`](../examples/config) (see [tasks.md](tasks.md) for every task). Written as one `conveyor.yaml`:

```yaml
settings:
  runners: 4
  database: /srv/conveyor/state/conveyor.sqlite
  logs: /srv/conveyor/state/logs
  workspaces: /srv/conveyor/state/worktrees
  artifacts: /srv/conveyor/state/artifacts
  reconcileInterval: 5m
  maxReturns: 5
  agentRunTokenWarning: 15000000   # warn (never stop) when one agent run uses more input tokens
  history:
    contextSummaryBytes: 65536       # most one item's stored context may take; closed review history is compacted first, and a context still over it stops the item as error on the first failed save, naming the largest key (raise this value to continue)
  retries:
    infrastructureAttempts: 5
    usageLimitAttempts: unlimited
    minBackoff: 30s
    maxBackoff: 30m
  taskDefaults:
    wait: { timeout: 30m, poll: 1m }
  environment:                     # what every run starts with (see "Settings and run environments")
    PATH:                          # an empty value: the service's own value
    LANG:

github:
  outageWaitLimit: 2h   # how long an item waits out a GitHub outage before it needs intervention

web:
  listen: 127.0.0.1:7788

# workers:                                # lets other machines join as workers (docs/workers.md); off when absent
#   listen: 127.0.0.1:7789                # a listener of its own, behind a reverse proxy that terminates TLS
#   url: wss://workers.example.com/worker # required: the address workers dial
#   heartbeat: 15s
#   lease: 5m                             # how long an unreachable worker keeps its jobs; at least 6 heartbeats
#   machines:                             # what each worker accepts, by name; one without an entry gets no jobs
#     pi: { repositories: [my-app], publicRepositories: false, labels: [fast], slots: 2, memory: 4GiB, cpus: 2 }

providers:
  items:
    github:
      type: github
      webhookPath: /hooks/github
      autoConfigureWebhook: false
      labels:
        enrollment: conveyor
        stageTemplate: "conveyor:{stage}"
        states:
          done: conveyor:done
          blocked: conveyor:blocked
          rejected: conveyor:rejected
          error: conveyor:error
          needs-input: conveyor:needs-input
          needs-intervention: conveyor:needs-intervention
        metadata:
          closable: conveyor:closable
          noSplit: conveyor:no-split
          orderTemplate: "conveyor:order:{number}"
  code:
    github: { type: github }
  ci:
    actions: { type: github-actions }

harnesses:
  codex:
    type: codex
    command: codex
    sandbox: workspace-write
    automaticApprovals: true
  claude-code:
    type: claude-code
    command: claude          # configDir: defaults to ~/.claude, the service user's login
  pi:
    type: pi
    command: pi              # pi's official installer launcher, or the pi of the npm package
    provider: anthropic      # optional: the provider pi looks agents' models up in
    settings:
      environment:
        ANTHROPIC_API_KEY:   # optional: for the pi process only, never its commands
    # configDir: defaults to ~/.pi/agent, the service user's pi login
    # controlPlaneHosts: under agentEgress, defaults to the provider's hosts (see below)
  process:
    type: json-process

agents:
  refiner:
    name: Refiner
    title: Product Owner
    harness: codex
    effort: high
    instructions: ./instructions/refiner.md
    access: read-only
    tasks: [item.get, item.guidance, workspace.get, conversation.get, agent.reportProgress,
            agent.askQuestion, item.comment, item.setCriteria, item.setTitle, item.setSystemLabels, item.setType, item.setFields, item.setRefinement,
            item.setParent, item.setDependencies, item.createChild]
  implementer:
    name: Implementer
    title: Software Engineer
    harness: codex
    effort: high
    instructions: ./instructions/implementer.md
    access: workspace-write
    network: true                     # web search, and network for installs and builds
    shell: true                       # false removes Bash from a Claude Code agent (Codex needs it)
    settings:
      writableRoots: [~/.bun/install/cache, ~/.npm]   # package caches; missing ones are skipped
      environment: { npm_config_cache: ~/.npm, BUN_INSTALL_CACHE_DIR: ~/.bun/install/cache }   # point tools at them
      model_auto_compact_token_limit: 80000   # a key of the harness itself (Codex: -c key=value)
      mcpServers:                     # tools beside Conveyor's own, e.g. a code index
        serena:
          command: serena
          args: [start-mcp-server, --project, "{workspace}", --context=codex]
          env: { SERENA_HOME: ~/.serena }
          startupTimeoutSec: 60
          enabledTools: [find_symbol, find_referencing_symbols, get_symbols_overview]  # it runs outside the sandbox
          gitExclude: [.serena/]         # files it writes in the worktree; never committed
    tasks: [item.get, item.guidance, workspace.get, change.get, ci.getLogs, conversation.get,
            agent.reportProgress, agent.askQuestion, workspace.fetch, workspace.push,
            change.listFindings, change.comment, change.resolveFinding, change.recordCriterionTests]
  testPlanner:
    name: Test Planner
    title: Test Planner
    harness: codex
    effort: high
    instructions: ./instructions/test-planner.md   # plans cases AC-n.m per criterion and records them with item.setTestPlan
    access: read-only
    tasks: [item.get, item.guidance, workspace.get, conversation.get, agent.reportProgress, agent.askQuestion,
            item.setTestPlan]
  reviewer:
    name: Reviewer
    title: Senior Reviewer
    harness: codex
    effort: high
    instructions: ./instructions/reviewer.md
    access: read-only
    tasks: [item.get, workspace.get, change.get, ci.getLogs, conversation.get, agent.reportProgress,
            change.listFindings, change.comment, change.resolveFinding,
            change.checkCriterion, change.uncheckCriterion]

stages:
  - id: refinement
    description: "Turns an item into a clear, testable plan."   # optional: shown in the stage's dashboard dialog
    icon: "🧭"                                                  # optional: an emoji beside the stage's name
    concurrency: 3
    retries: 2
    actions:
      - { id: refine, task: agent.run, with: { agent: refiner } }
    exit-gate:
      - { id: criteria, task: item.criteriaDefined }
      - { id: labels, task: item.labelsValid }
      - { id: plan, task: breakdown.planComplete }
      - id: dependencies
        task: item.dependenciesMet
        wait: { timeout: unlimited, poll: 5m }
  - id: refinement-review
    actions:
      - { id: reviewPlan, task: agent.run, with: { agent: planReviewer } }
    exit-gate:
      - { id: reviewed, task: breakdown.reviewed, onFail: { return: refinement } }
  - id: work-breakdown
    childrenStartAt: next
    actions:
      - { id: createChildren, task: agent.run, with: { agent: childCreator } }
    exit-gate:
      - { id: complete, task: breakdown.complete, onFail: { return: refinement } }
  - id: planning
    description: "Plans the tests for every criterion before code is written."
    icon: "📐"
    actions:
      - { id: plan, task: agent.run, with: { agent: testPlanner } }   # records item.setTestPlan
    exit-gate:
      - { id: testPlan, task: item.testPlanComplete }   # every non-manual criterion has a planned case
  - id: implementation
    concurrency: 2
    retries: 3
    actions:
      - { id: workspace, task: workspace.ensure }
      - { id: implement, task: agent.run, with: { agent: implementer } }
      - { id: ensureChange, task: change.ensure, with: { closingReference: true, criteriaChecklist: true } }
      - { id: startCi, task: ci.start, when: ci.enabled }
    exit-gate:
      - { id: pushed, task: workspace.pushed }
      - { id: criteriaSynced, task: change.criteriaInSync }
      - { id: criterionTests, task: change.criterionTestsVerified }
      - { id: ciDefined, task: ci.defined, when: ci.required, onFail: { stop: blocked } }
      - { id: ciGate, task: ci.passed, when: ci.required, wait: { timeout: 3h, poll: 1m } }
      - { id: criterionTestReports, task: change.criterionTestsPassed, when: ci.required, onFail: { return: implementation } }
  - id: quality
    actions: []
    exit-gate:
      - { id: quality, task: change.qualityPassed, onFail: { return: implementation } }   # check-only; passes at once without ci.quality
  - id: review
    concurrency: 1
    actions:
      - { id: ciSettled, task: ci.settled, wait: { timeout: 3h, poll: 1m }, onFail: { stop: blocked } }
      - { id: criterionTests, task: change.criterionTestsVerified, onFail: { return: implementation } }
      - { id: review, task: agent.run, with: { agent: reviewer } }   # or agents: [first, backup]
    exit-gate:
      - { id: findings, task: change.findingsResolved, onFail: { return: implementation } }
      - { id: reviewThreads, task: change.reviewThreadsResolved, onFail: { return: implementation } }
      - { id: criteriaApproved, task: change.criteriaChecked, onFail: { return: implementation } }
      - { id: ciHead, task: change.headUnchanged, when: ci.required, onFail: { return: implementation } }
      - { id: mergeable, task: change.mergeable, wait: { timeout: 30m, poll: 1m }, onFail: { return: implementation } }
  - id: merge
    concurrency: 1
    approval: manual
    actions:
      - { id: reviewThreads, task: change.reviewThreadsResolved, onFail: { return: implementation } }
      - { id: mergeReviewedHead, task: change.merge, with: { method: squash }, onFail: { return: implementation } }
    exit-gate:
      - { id: merged, task: change.merged, onFail: { return: implementation } }
  - id: deploy
    concurrency: 1
    actions:
      - { id: deployScript, task: script.run, with: { script: ./stages/deploy.ts, recovery: reconcile } }
    exit-gate:
      - { id: deployed, task: script.succeeded, with: { run: deployScript }, onFail: { stop: needs-intervention } }

repositories:
  example:
    items: github
    code: github
    ci: { provider: actions, mode: required, ignoreChecks: [], junit: { artifact: junit-test-results, path: "**/junit.xml" } }   # required | advisory | disabled
    address: example/project
    folder: /srv/repositories/project
    baseBranch: main
    concurrency: 2
    extraTrustedLogins: [review-bot]
    agentEgress:
      allowLoopbackMcp: true
      httpsHosts: [registry.npmjs.org]
      localServices:
        - name: postgres
          socket: /run/postgresql/.s.PGSQL.5432
          endpoint: 127.0.0.1:5432
          environment:
            DATABASE_URL: !secret postgres_test_url
        - name: redis
          tcp: "127.0.0.1:6379"
          endpoint: 127.0.0.1:6379
          environment:
            REDIS_URL: !secret redis_test_url
    overrides:
      stages:
        deploy:
          actions:
            deployScript: { with: { script: /srv/conveyor/stages/deploy-example.ts, recovery: reconcile } }
```

`item.dependenciesMet` releases dependents earlier with `with: { after: <stage> }` (for example `after: merge`): a blocker counts once it has moved past that stage of its own pipeline. The default, with no `after`, is closed or done. A blocker whose pipeline has no stage with that name counts only when closed or done. A blocker sent back to `after` or earlier is waited for again at the next check; a dependent already past the check is not stopped. See [tasks.md](tasks.md#dependencies-released-at-a-stage).

`httpsHosts` is a whitelist: agent commands reach exactly the hosts listed there and nothing else, and Conveyor refuses no host you list. To keep agents away from your code host's or item source's API (such as `api.github.com`), so that they act on it only through Conveyor's tools, leave it out.

`localServices` exposes a Unix or loopback TCP test service only to agent commands for the declaring repository, including legacy verifier commands. Each name is unique within the repository. Declare exactly one source: `socket` is an absolute host Unix-socket path, and `tcp` is a numeric loopback host listener (`127.x.x.x:<port>` or `[::1]:<port>`); hostnames, non-loopback addresses and wildcard binds such as `0.0.0.0` or `[::]` are rejected. `endpoint` is the fixed `127.0.0.1:<port>` address bridged into each run's sandbox; no other repository receives that bridge. Docker's host socket, including paths that resolve to it through an alias, is rejected before the agent starts. Values under `environment` are set only for those commands; use `!secret` for credentials so they are resolved from `secrets.yaml` and redacted from configuration displays and logs.

The packaged implementation gate verifies linked criterion tests after the change is ensured and before it waits for CI. It uses the gate's default retry, so missing or stale evidence returns its precise reason to implementation without waiting for `ci.passed`. The same verification remains at review entry as a safety net in case the change moves after implementation exit. Implementers record each non-manual criterion's test evidence as soon as its proving test is committed, and reviewers approve each traced non-manual criterion as they review; manual criteria stay deferred.

The packaged review exit gate and the merge stage both run `change.reviewThreadsResolved`. The check passes only when every counted review thread of the pull request is resolved on the code host: threads whose first comment is from the repository owner or an account that passes the repository's trust rule (write, maintain or admin permission, or `extraTrustedLogins`), from a bot, or Conveyor's own finding threads. Threads started by any other account are ignored, so a drive-by commenter cannot block a merge. The merge stage runs it again as its first action, after the manual approval and right before `change.merge`, so a thread reopened, or a counted comment added to a resolved thread, after the review gate returns the item to implementation. It reads the thread record `change.load` imports for the current head and never calls a model. Threads from owners, contributors and bots are imported as findings for the implementer, who answers each one and resolves it; Conveyor resolves the code host thread of every finding it resolves as a recorded source mutation that is retried until the host accepts it.

### Repository concurrency

A repository's `concurrency` limits only the executions that start an agent or script process. A stage execution whose agent and script steps are all recorded done for the current stage epoch, so that only `check` tasks remain (for example an item waiting for its `ci.passed` gate), takes no repository permit: it is re-checked even while other items hold every repository slot. It still counts toward `settings.runners`. As soon as such an execution would start an agent or script again (for example a failing CI gate that retries the producer), it waits for a repository permit like any other run.

### Repository in-progress limit

`inFlight` limits how many items of one repository are in progress in the code stages, because parallel branches in a repository cause merge conflicts:

```yaml
repositories:
  project:
    concurrency: 2
    inFlight:
      limit: 2             # positive integer
      from: implementation # a stage at or before its change.merge stage
```

- **Counted interval.** An enrolled leaf item holds one slot from the moment it enters the `from` stage until it leaves the stage with the `change.merge` action (merged, sent back to a stage before `from`, rejected, individually paused or purged). It keeps the slot while it waits for CI or review and while it is blocked or in error, whether or not an agent is running. A repository pause retains the slots. Stages before `from`, stages after merge and roll-up parents hold no slot.
- **Waiting.** While the repository is at its limit, an item that finishes the stage before `from` stays there, without rerunning completed work, and the dashboard and `conveyor item show` say "Waiting for an in-progress slot in <repository>: #303, #305". When a slot opens, waiting items advance in queue order without a retry, whatever stage they are parked in. A waiting item whose next stage under the current configuration needs no slot (for example a stage was inserted before `from`, or `inFlight` was removed) advances at once, also at startup. A restart keeps the same holders and waiters.
- **Corrections.** An item sent back from review or merge to a stage inside the interval keeps its slot and is not blocked by the limit.
- **Relation to `concurrency`.** `concurrency` still limits running agents (including refinement) in the repository; `inFlight` limits items, and is checked independently for each repository. Stage and global runner limits are unchanged. Without `inFlight` nothing changes.

An unknown `from` stage, a `from` after the merge stage, or a stage list without a `change.merge` stage fails configuration loading.

Native review findings are trusted only when GitHub reports that the author has `write`,
`maintain`, or `admin` permission for that repository. `extraTrustedLogins` adds named accounts,
such as an approved review bot (GitHub App bot logins use the `name[bot]` form), and login
matching is case-insensitive. `read`, `triage`, no access, missing authors, and omitted logins
are not trusted. If GitHub cannot determine an author's permission, Conveyor retries native
review import and the review gate does not pass on an incomplete trust check.

`labels.metadata.noSplit` is a per-item metadata label that keeps refinement to one item. It defaults to `<labels.enrollment>:no-split`, so existing configurations continue to load unchanged; set it explicitly when the label name should differ from the enrollment prefix. Conveyor never adds, removes, or inherits this label. Adding it neither enrolls an issue nor changes its stage or state, and it remains present through Conveyor's workflow-label updates. Removing it takes effect on the next refinement run. While it is present, `item.createChild` refuses before changing the source issue, relationships, or dependencies; refine the whole scope instead, or report `needs-input` with a concrete reason when that is impossible. Existing children remain unchanged, and a child can be kept whole only by carrying the label itself. The dashboard marks labelled items as “No split”.

`labels.metadata.paused` is the label that pauses one item. It defaults to `<labels.enrollment>:paused`, so existing configurations continue to load unchanged. While it is present the item keeps its `conveyor` and stage labels, its running agent is stopped and nothing new starts for it; removing it continues the same stage from the interrupted step. `item.pause` and `item.resume` add and remove it, and so can a person on GitHub. It is created with the other system labels.

Task entries take `id`, `task`, `with`, `wait`, `onFail` and `when`. `id` defaults to the task name when it occurs once in the list and is required for duplicates; overrides, execution records, script results and idempotency keys use the instance id. `when` is a guard from a closed vocabulary (`ci.enabled`, `ci.required`, `ci.advisory`) evaluated at load time from the repository's CI mode; there are no expressions, variables or loops. `wait` is `{ timeout, poll }` (`timeout: unlimited` never expires; the default comes from the task, else `settings.taskDefaults.wait`). In the packaged merge stage, `change.merge` runs before the `change.merged` exit gate; if the request remains open, that gate waits with its effective setting and wakes early on its change delivery. A repository changes a task without copying the stage list through `overrides.stages.<stage>.<actions|exit-gate>.<instance id>` (`with`, `wait`, `onFail`); naming something that does not exist is an error. `settings.maxReturns` (default 5) bounds `return` loops between stages. A stage holds at most one `agent.run` action, and configuration loading fails naming the stage (and the repository using it) and the action ids when it holds more. One stage is one role; a retry reruns the whole action list, so a second agent would rerun the first; and reports, returns, `maxReturns` and first-pass rate attribute work by stage, so a review cycle inside a stage would never show as a return. Give each further role its own stage and route its failures with `onFail`. `agent.run` takes `agent: <id>` or `agents: [<id>, ...]` in order of preference: when an agent's harness cannot run (a usage limit, a login failure, a crash), the next one takes the same step and the item's conversation says so; a result the agent returned, of any status, is never retried on another agent. An answered question goes back to the agent that asked it first.

### Installation stages, overrides and skip

A configuration defines one top-level `stages:` list, inline or with `!include builtin:stages.yaml`. Every repository follows that list in its configured order. A stage has an `id` (its stable name), optional `description` and `icon`, `concurrency`, `retries`, `actions` and a non-empty `exit-gate`. The list itself cannot contain `skip`.

A repository changes the list without copying it, by stage id, under `overrides.stages.<stageId>`:

- `actions.<instance id>` and `exit-gate.<instance id>` replace `with`, `wait` or `onFail` of one task;
- `skip: true` skips the stage.

```yaml
# repositories/meal-planner.yaml
overrides:
  stages:
    deploy:
      actions:
        deployScript: { with: { script: ../stages/deploy-meal-planner.ts, recovery: reconcile } }
    verify:
      skip: true
```

A skipped stage keeps its position in the repository's plan and is marked `skipped`, but it has no actions, no exit-gate tasks and no entry approval, so an item passes through it. An override or skip for a stage that is not in the list, or for a task that does not exist, fails `config check`, naming the repository and the stage. `config check` prints the one stage list and, per repository, only its overrides and skipped stages.

### Manual exit-gate approval

Set `manual: true` on a named **native** `exit-gate` task to require a configured manual approval after that task's automatic check passes. `manual` is invalid on an action and is not available on legacy stages. For example, this keeps the normal CI result as a prerequisite while adding a human decision:

```yaml
exit-gate:
  - { id: ciGate, task: ci.passed, manual: true }
```

Configured manual approvals remain task-specific and configuration-owned: the board cannot turn them off. They appear separately from board approvals and retain their own approval button and receipt.

### Protected-path approval

`change.protectedPathsApproved` holds a change for a person's approval when its current head touches a path the repository protects, such as CI workflows or quality rules. It is opt-in: no packaged stage uses it. Put it in the exit gate of the **review** stage, so the protected-path decision is part of the review gate that establishes the head eligible for merge: the `reviewPassed` checkpoint, and with it the merge, exists only for a head that passed the whole gate, including this entry. Add it to the stage list you maintain (copy the packaged list first; a repository's `overrides` change an entry's `with` but cannot add one):

```yaml
- id: review
  concurrency: 1
  actions:
    - { id: ciSettled, task: ci.settled }
  exit-gate:
    - { id: findings, task: change.findingsResolved }
    - id: protectedPaths
      task: change.protectedPathsApproved
      with: { paths: [".github/workflows/**", "quality/**", "bunfig.toml"] }
```

Write the entry as above: it needs no `manual: true`. `with.paths` is required and takes glob patterns relative to the repository root (`**` crosses directories; `bunfig.toml` matches only that file at the root). A pattern must not be blank, must not start with `/` and must not contain a `..` segment, and `with` accepts no other key; `config check` rejects anything else. The effective patterns are `with.paths`, or, when a repository sets `overrides.stages.review.exit-gate.<id>.with.paths`, that list instead (it replaces the configured patterns, it is not merged with them).

The gate reads the code host's complete list of changed paths for the head under review. Added, modified and deleted paths count, and both sides of a rename. When no path matches, the gate passes and no approval is asked for. When one does, the gate waits for a superuser to approve on the board, and the waiting message names every matching path. An approval is for the head it was shown for: a new head is checked again, a head that still touches a protected path waits for its own approval, and a form submitted for an earlier head is refused. A list the code host cannot confirm as complete, because the head moved or the read failed, is not a pass: the stage retries like any other infrastructure failure. The receipt records the account and time, survives a restart and is valid only for that stage visit.

### Manual stage-entry approval

Set `approval: manual` on a **native** stage to pause it before its first action. The board shows
the item in that stage with a configured entry-approval control; for example, placing it on
`merge` keeps the item in Merge and prevents `change.merge` from running until a signed-in
superuser approves through the CSRF-protected control. `approval` accepts only `manual`, is not
available on legacy stages, and is configuration-owned, so the board-approval switch cannot remove
it.

An entry receipt records the approving account and time and is valid only for that item, stage and
visit (stage epoch and attempt). Repeating the same approval is harmless, but a retry, return, or
plan restart needs a new receipt. A service restart resumes the same waiting visit with its receipt
intact. While it waits, the item consumes no runner; recording its approval emits the normal
approval event and wakes only that visit. Entry approval happens before actions. Configured manual
exit gates and optional board approvals still run after the configured checks, so a stage may use
both entry and exit approvals.

On the board, a signed-in superuser can require or remove one **board approval** for an enrolled item's current or future native stage. It is not attached to a configured task. After all configured exit-gate tasks have passed, including any configured manual approval, the stage waits at this final board gate. A board approval can also be the only gate for a native stage with no configured exit tasks. Adding the same requirement again is a no-op; legacy stages cannot have one. The board shows one switch per remaining native stage and offers approvals only to superusers through CSRF-protected actions. A receipt records the account and time in the item history, then wakes the item to re-evaluate the gate without repeating completed actions. It is valid only for that item, stage, and visit: a retry, return, or plan restart needs a fresh approval. Removing an unapproved requirement while it is waiting wakes the item; adding one during the current stage's exit gate fences an in-flight decision before it can advance.

Agents list their exact grants in `tasks:`. Verifier agents and the `checks:` section are not part of the native shape.

### Merge recovery

The default merge action observes the live pull request before merging. If review or required CI
belongs to an older head, or the code host reports a changed head, merge conflict, or outdated
base during the merge attempt, the merge action fails with the repair reason and its `onFail`
decides where the item goes: the packaged stages set `onFail: { return: implementation }`. A
merge action without an `onFail` stops as `blocked` instead, as any failed action does. That uses the normal bounded `settings.maxReturns` route: the implementer updates and
publishes the branch, then required CI and every non-manual criterion approval run again for the
new head before a fresh review can pass. A stale checkpoint or approval therefore cannot
authorize a merge. A pull request merged elsewhere still passes idempotently; a closed pull
request, permission or branch-protection refusal stops with its distinct reason, while a
transient code-host error uses infrastructure retry handling.

### Legacy configuration (deprecated, still supported)

Existing configurations keep loading. A stage with `run: { agent | runner + script | sourceAction }`, `enterCheck`, `exitCheck`, `feedbackCycles`, `failurePolicies`, `failureState` and `afterSuccess`, together with the `checks:` section (a deterministic script plus an AI verifier agent), `sources`, `codeHosts`, `runners`, `workspaceAccess` and a top-level `labels`, is compiled by the compatibility compiler into a task plan (`legacy.produce`, `legacy.enterCheck`, `legacy.exitCheck`, `legacy.afterSuccess`, `legacy.succeeded`) with the same behaviour as before and runs through the same durable executor. A legacy stage cannot be mixed with `actions` / `exit-gate` in one stage, and legacy stages still need `successStatuses` and `failureStatuses`. Legacy `process` stage scripts have no recovery mode, so they stay behind the legacy adapter until each is classified `replay-safe` or `reconcile`. The legacy shape and the AI verifier will be removed once every repository is migrated; do not write new configuration in it.

### Agents

An agent is a named entry under `agents`. Keys outside its `settings` say what it is; its `settings` are inherited like every other level's (see [Settings and run environments](#settings-and-run-environments)).

| Key | Meaning |
| --- | --- |
| `harness` | The harness entry that runs it (`codex`, `claude-code`, `pi` or your own entry's name). |
| `instructions` | The agent's instruction file (`builtin:` or a path). |
| `model`, `effort` | The model and reasoning effort (`low` to `max`, or `ultra`) passed to the harness. pi takes `effort` as `--thinking` (`ultra` as `max`). |
| `access` | `workspace-write` (default), `read-only`, or `confined` (the Operator's). |
| `network` | `true` turns on live web search, and for a `workspace-write` agent gives its commands the network. |
| `shell` | Default `true`. `false` withholds the shell (Claude Code and pi only). |
| `writableRoots` | Deprecated name of `settings.writableRoots`: directories outside the worktree the agent may write, typically package caches (absolute or `~/` paths; missing ones are skipped). |
| `mcpServers` | Deprecated name of `settings.mcpServers`; setting both is an error (see [MCP servers](#mcp-servers)). |
| `settings` | `environment`, `mcpServers` and the harness's own keys (see [Agent settings](#agent-settings)). |
| `tasks` | The exact grant of Conveyor's tools, as camelCase task names; default every grantable tool. |

#### Access, network and shell

- `network: true` turns on live web search. For a `workspace-write` agent it also gives the agent's own commands the network, so it can install dependencies and run the repository's checks before pushing. Codex's `read-only` mode has no network for commands, so a read-only Codex agent gets web search only.
- A `workspace-write` agent can always write its worktree's git metadata, which a linked worktree keeps under the main repository's `.git`, outside the sandbox.
- `shell` (default `true`) controls whether the agent has a shell. A refinement agent that only reads code and calls Conveyor's tools can run with `shell: false`. With it, a Claude Code agent is launched without `Bash` in both `--tools` and `--allowedTools`; it keeps `Read`, `Grep`, `Glob`, its MCP tools and, for a `workspace-write` agent, its edit tools. pi keeps `read`, `grep`, `find`, `ls` and, for `workspace-write`, `edit` and `write`. Codex reaches files only through its shell, so `shell: false` on a Codex agent fails `config check` and names the agent. The packaged agents do not set it.

#### Agent settings

An agent's `settings` hold `environment` and the keys of its harness. The harness plugin defines and validates those keys when the configuration loads; a harness that takes none refuses any key besides `environment`. A harness entry's `settings` hold the same keys as defaults for all its agents, each agent's own value winning.

```yaml
harnesses:
  codex:
    type: codex
    settings:
      model_auto_compact_token_limit: 80000   # every Codex agent

agents:
  kaveh:
    harness: codex
    settings:
      environment: { NUGET_PACKAGES: ~/.nuget/packages }
      model_auto_compact_token_limit: 120000  # this agent wins
```

| Harness | Harness keys in `settings` |
| --- | --- |
| Codex | Extra Codex settings, passed as `-c key=value` (dotted Codex config keys), such as `model_auto_compact_token_limit` to compact a long session's context before it grows expensive. Keys Conveyor derives from the agent's other fields are refused: `sandbox_mode`, `sandbox_workspace_write.*`, `mcp_servers.*`, `model_reasoning_effort`, `web_search`, `approvals_reviewer`. |
| Claude Code | None. |
| pi | None. |

Deprecated names, which still work with a warning from `config check`, `doctor` and the service log:

| Deprecated | Use instead |
| --- | --- |
| agent `env` | agent `settings.environment` (no longer filtered) |
| agent `harnessSettings` | the harness keys of the agent's `settings` (an agent may not set both) |
| agent `codexConfig` | the harness keys of the agent's `settings` |
| pi runner `credentialVariables` | the harness entry's `settings.environment`, the names with empty values |

#### MCP servers

`settings.mcpServers` gives an agent run MCP servers beside Conveyor's own, such as a code index that answers symbol and reference queries instead of whole-file reads. It is accepted at every level of `settings`: the root (`settings`), a repository (`repositories.<id>.settings`), a native stage, a harness entry (`harnesses.<id>.settings`) and an agent (`agents.<id>.settings`). Script runs start no MCP servers.

- **Merge order.** A run's servers are resolved through the levels in the order root, repository, stage, harness, agent. Each entry is a server definition (`command`, `args`, `env`, `startupTimeoutSec`, `enabledTools`, `readOnlyTools`, `gitExclude`, `toolchainPaths`), a partial definition, or `false`.
- **Last level wins.** The last level naming a server wins. A level that sets some fields of a server changes just those fields and keeps the rest (for example `enabledTools` alone keeps the `command`); a level that sets a server to `false` removes it, with everything the levels above set, from the runs below that level.
- **Agent after `false`.** A later level can define a removed server again: an agent-level definition applies after a repository's `false`, and starts the server for that agent only. It starts from nothing, so the fields of the removed definition do not come back.
- **A server needs a `command`.** A level that only changes fields of a server no level above defines (or that a `false` above removed) leaves it without a `command`; `config check` fails naming the level and the server.
- **Deprecated name.** `agents.<id>.mcpServers` is the deprecated name of `agents.<id>.settings.mcpServers` and still works, with a warning; setting both on one agent is an error.

- `{workspace}` in a server's `args` becomes the run's worktree, and `~/` in its `env` values is expanded. A server's `env` belongs to that server; it is not part of the run's `settings.environment`.
- The servers are optional: one that fails to start does not fail the run.
- A server runs outside the agent's sandbox, so `enabledTools` should limit it to what the agent's access allows.
- **Read-only agents.** An agent with `workspaceAccess: read-only` gets a server limited to its `readOnlyTools` (it replaces `enabledTools` for that agent); a server with no `readOnlyTools` is not started for it, whatever `enabledTools` says, and `config check` warns that it is withheld, naming the agent and the server. A `workspace-write` agent uses `enabledTools` and ignores `readOnlyTools`. `readOnlyTools` is set at root, repository, stage or harness level; at agent level it is an error (read-only lists are defined above agent level).
- `gitExclude` lists files the server writes inside the worktree. Conveyor adds them to the repository's local git exclude before the agent runs, so they are never committed and never make a deploy see uncommitted changes.
- `toolchainPaths` lists absolute directories the server's command needs, such as `/opt/engine-mcp`. They are readable read-only in the sandbox of the runs that resolve the server, and of no other run, so the repository's `agentToolchainPaths` need not list them. They are checked like `agentToolchainPaths`: an entry that would expose Conveyor's own state is refused at load and again before each run, with an error naming the server and the path. A level that sets `toolchainPaths` replaces the list of the levels above. The list is not passed to the harness.
- `config check` warns, naming the repository, stage and server, when a resolved server's `command` (an absolute path, or a name found on `PATH`) lies outside `/usr`, the repository's `agentToolchainPaths` and the server's own `toolchainPaths`, because the server would not start in the sandbox. A bare name that cannot be found is not reported.
- Tool names: Claude Code allows `mcp__<server>__<tool>`; pi names its tools the same way, with characters other than letters, digits and `_` replaced by `_`. pi refuses a value in a server's `env` that starts with `!` or contains `${`, because pi would expand it.

#### What an agent run sees

Every Codex, Claude Code and pi run gets the same empty-root Bubblewrap filesystem plan, with and without `agentEgress` (egress changes network access only). Bubblewrap must establish every mount before an agent command starts, otherwise the run fails closed.

- **Mounted:** the worktree, the narrow linked-Git metadata and shared-object paths that worktree needs, the run's private `HOME` and scratch directory, its artifacts, `writableRoots`, `agentToolchainPaths` (read-only), resolved runtime files and resolver/CA files. For a standalone Codex release, the release root (`<root>/bin/<name>` beside a regular `<root>/codex-package.json`) is mounted read-only as a whole; `~/.codex`, other releases, `auth.json` and sessions stay hidden.
- **A private, writable `/tmp`:** a tmpfs inside the run's namespace, writable even in read-only runs, for tools that ignore `TMPDIR`. The host `/tmp` and other runs' files are never visible through it, and its contents vanish with the run.
- **Never visible:** the Conveyor home, configuration, database, other repositories, sibling worktrees, other runs' artifacts, and the service account's credential roots.
- **`HOME`** is a directory of the run's own, empty apart from a minimal `.gitconfig`. A `workspace-write` Codex run can write it.
- **`TMPDIR`** is a directory of the run's own, deleted when the run ends. It is created under the service's temporary directory, so set `TMPDIR` in the service's environment to keep agent scratch on a disk of your choice; on many systems the default `/tmp` is held in memory.

#### Toolchains and caches

Toolchains find their package caches through `HOME`, so on their own they would start every run with an empty cache and download everything again. Point them at a shared cache listed in `writableRoots` through the agent's `settings.environment`, for example `NUGET_PACKAGES: ~/.nuget/packages`, `PUB_CACHE: ~/.pub-cache`, `GRADLE_USER_HOME: ~/.gradle` or `npm_config_cache: ~/.npm`.

A repository makes extra SDK and toolchain directories readable with `agentToolchainPaths`:

```yaml
repositories:
  my-app:
    agentToolchainPaths:
      paths: [/opt/flutter, /opt/android-sdk]
```

- Each entry must be an absolute path (no other keys are accepted). Conveyor resolves symbolic links first and mounts the real directory **read-only** in every Codex, Claude Code and pi run, even a `workspace-write` one.
- `writableRoots` keeps its separate meaning as write-cache directories; a path listed in both is refused.
- A path that equals, lies inside, or is an ancestor of the Conveyor home, configuration location, database, logs, worktrees, artifacts, any repository checkout, the runner config directories or the service account's credential roots is rejected when the configuration loads and again before each run, because mounting it would expose them.
- A directory that is missing or cannot be mounted fails the run before any agent command starts. The setting works with and without `agentEgress`.

### Harnesses

A harness entry under `harnesses` names a harness plugin with its `type` (`codex`, `claude-code` or `pi`). The plugin defines and validates the entry's other keys and decides which agents it can run.

| `type` | Entry keys | Login | Runs |
| --- | --- | --- | --- |
| `codex` | `command`, `sandbox`, `automaticApprovals`, `controlPlaneHosts`, `settings` | `codex login`, or `OPENAI_API_KEY` / `CODEX_API_KEY` in the entry's `settings.environment` | `agent.run`, legacy stages and checks, the Operator |
| `claude-code` | `command`, `configDir`, `controlPlaneHosts`, `settings` | `claude login`, or `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` in the entry's `settings.environment` | `agent.run` |
| `pi` | `command`, `configDir`, `provider`, `controlPlaneHosts`, `settings` (`credentialVariables` deprecated) | `pi auth login <provider>`, or the provider's key in the entry's `settings.environment` | `agent.run` |

A variable in a harness entry's `settings.environment` reaches the harness program only, never its commands (see [Settings and run environments](#settings-and-run-environments)). The service's login directory is never mounted. Of the three Claude Code credentials, only the `claude login` credential is refreshed: when its access token has expired or is about to, Conveyor refreshes it on the host with the stored refresh token and writes the new login back to the login file, so the run never holds a token or refresh token. `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY` are not refreshed and are forwarded as they are. If the refresh token is missing or the refresh is refused, the run fails and the login must be renewed with `claude login`; an unreachable refresh endpoint is retried as a transient failure. In a repository with `agentEgress`, the harness process reaches its model API through a token-protected proxy limited to the entry's `controlPlaneHosts`, and its commands reach only the repository's `httpsHosts` (see [operations.md](operations.md)).

#### Codex

- Conveyor's wrapper is Codex's only sandbox: Codex starts with its own sandbox disabled, and the agent's access is enforced by the mounts above.
- `shell: false` is refused; Codex reaches files only through its shell.
- A `read-only` Codex agent has no network for its commands; `network: true` gives it web search only.
- Without `agentEgress` the network is unrestricted for Codex and its commands.

#### Claude Code

- With `access: workspace-write` the agent gets writable binds for its worktree, the worktree's git metadata and its `writableRoots`, plus the Edit and Write tools in `acceptEdits` mode, which accepts edits inside the worktree and refuses the rest.
- A `workspace-write` Claude Code agent needs `network: true`: without `agentEgress` the Claude CLI's own API calls need the network, so its commands cannot be kept off it.
- `network: true` also gives it WebFetch and WebSearch. Under `agentEgress` those tools stay off unless `network: true`, and then reach only the runner's `controlPlaneHosts`.
- Under `agentEgress`, the default `controlPlaneHosts` are `api.anthropic.com`, `console.anthropic.com`, `platform.claude.com` and `claude.ai`, and its `Bash` commands reach only `httpsHosts` through `CLAUDE_CODE_SHELL_PREFIX`.

#### pi

Install pi with its official installer (`curl https://pi.dev/install.sh | sh`) or with npm (`npm install -g @earendil-works/pi-coding-agent`, which needs Node.js 22.19 or newer). Log it in as the service account (`pi auth login <provider>`), or give it a provider API key in the harness entry's `settings.environment`:

```yaml
harnesses:
  pi:
    type: pi
    provider: anthropic
    settings:
      environment:
        ANTHROPIC_API_KEY:     # the service's value; the pi process only, never its commands
```

- **Provider and model.** `provider` is passed as `--provider` with the agent's `model` (pi needs both), or becomes pi's default provider for an agent without one.
- **Its own configuration.** `configDir` is the service's pi agent directory (default `~/.pi/agent`). Each run gets a private copy of its `auth.json` and `models.json` with Conveyor's own settings and MCP servers; the operator's other pi settings, extensions, skills and MCP servers are not used. A repository's own `.pi/` configuration is never loaded; its `AGENTS.md` is.
- **Tools.** pi's tools follow the agent's access: `read`, `grep`, `find`, `ls` and `bash`, plus `edit` and `write` for `workspace-write`. `shell: false` withholds `bash`, and a `workspace-write` pi agent needs `network: true`, as for Claude Code.
- **Stages.** pi agents run `agent.run` stages only (no legacy stages, legacy checks or the Operator) and take no harness keys in `settings`.
- **The official installer.** `command: pi` may name the installer's launcher (`~/.pi/agent/bin/pi`, directly or through a link on `PATH`). Conveyor reads `~/.pi/agent/install/current-version` as the launcher does (a name of letters, digits, `.`, `_`, `+` and `-`, neither `.` nor `..`), runs that release's `node_modules/.bin/pi` itself with the Node the installer brought (`$XDG_DATA_HOME/pi-node/current/bin/node`, default `~/.local/share/pi-node`) when it is there and `node` on `PATH` otherwise, and mounts only that release directory and that Node, never the launcher or the rest of `~/.pi/agent`, which holds the login.
- **Doctor.** `conveyor doctor` checks that the runner's `pi` is pi's npm package or the installer's current release, and that its Node.js is found.

Under `agentEgress`, the pi process reaches its model API through the control-plane proxy, and every bash command it runs and every MCP server it starts reaches only `httpsHosts`, without pi's agent directory (`PI_CODING_AGENT_DIR`) or the variables of the harness entry's `settings.environment`. pi prepends its `shellCommandPrefix` setting to each bash command; Conveyor's prefix sources a read-only file of the run that removes those variables and sets the data-plane proxy, and a command whose file cannot be read does not run. Without `controlPlaneHosts`, the runner's `provider` decides the hosts, taken from pi's provider definitions:

| `provider` | Default `controlPlaneHosts` |
| --- | --- |
| `anthropic` | `api.anthropic.com`, `platform.claude.com` (token refresh of a Claude subscription login) |
| `openai` | `api.openai.com`, `auth.openai.com` (token refresh of a ChatGPT login) |
| `openai-codex` | `chatgpt.com`, `auth.openai.com` |
| `google` | `generativelanguage.googleapis.com` |
| `openrouter` | `openrouter.ai` |

Any other provider, such as `azure` (whose host is your resource) or a custom provider from `models.json`, needs `controlPlaneHosts`; a pi runner that an agent of a repository with `agentEgress` uses with neither fails configuration loading, naming the runner. `github-copilot` has no default either: pi refreshes a Copilot login's short-lived token at `api.github.com` and then calls the Copilot host of your plan, so a Copilot runner under `agentEgress` lists both in `controlPlaneHosts`. Only the pi process reaches them; its commands still reach only `httpsHosts`.

### Canonical role names and plugins

The canonical configuration names the three provider roles and the harnesses: `providers.items` (issue trackers), `providers.code`, `providers.ci`, `harnesses`, agent `harness` and `access`, and repository `items` and `code`. The loader translates them to the older names (`sources`, `codeHosts`, `ci`, `runners`, `runner`, `workspaceAccess`, `source`, `codeHost`), which keep working. `labels` may sit on the item providers (all of them must carry an identical block, which a YAML alias gives you) or at the top level. Using the old and the new name for the same thing is an error, and equivalent documents produce the same configuration hash.

Each provider entry's `type` names a plugin, and that plugin defines the entry's other settings: `webhookPath`, `autoConfigureWebhook` and `webhookSecret` belong to the `github` item source, `triggers` to the `github-actions` CI provider. The plugin validates the entry when the configuration loads, so a misspelled setting is an error naming the entry, and a `type` no plugin provides is an error that lists the types this build knows. Harness entries work the same way (see [Harnesses](#harnesses)). `json-process` is Conveyor's own script runner and takes no settings.

The packaged defaults replace the Git-pinned `import` of earlier versions, which still loads with a deprecation warning; `conveyor config migrate` inlines it.

### CI providers

CI is a role of its own. Select a named provider and a mode on a repository, or write `ci: <provider>` (mode `required`) or omit it to use the source's native CI provider (GitHub Actions for GitHub):

```yaml
providers:
  ci:
    actions:
      type: github-actions
      triggers:
      - label: run-web-e2e
        workflow: web-e2e.yml
        check: Headless Chrome smoke test
      - label: run-android-e2e
        workflow: android-e2e.yml
        check: Android emulator smoke
      - label: run-full-suite
        workflow: full-suite.yml
        check: Full suite
        replaces: [run-web-e2e, run-android-e2e]

repositories:
  example:
    ci: { provider: actions, mode: required, ignoreChecks: [Optional lint], junit: { artifact: junit-test-results, path: "**/junit.xml" } }
```

`ci.junit` binds criterion-test execution evidence to one Actions artifact name and a relative glob path inside its ZIP archive. Publish JUnit XML with an upload-artifact step (including `if: always()` so failing tests remain inspectable). A linked test name is exact and case-sensitive: use its JUnit `name`, or `classname#name` when the unqualified name is not unique. The implementation gate runs this check after `ci.passed`; missing, skipped, failed, errored, malformed, or ambiguous cases return the item to implementation. `conveyor config check` warns when this locator is absent for a repository whose CI mode is `required` or `advisory` (not `disabled`, where CI never runs): the legacy source-text link check remains, but cannot prove a test executed. Reviewers judge whether a passing linked test is valid evidence for its criterion.

`ci.quality` is an optional locator beside `ci.junit`, for a version 1 quality report (`{ artifact: quality-report, path: quality-report.json }`). It uses the same strict locator as `ci.junit`: a non-blank artifact name of at most 256 characters, and a relative glob path of at most 512 characters without a leading `/` or a `..` segment; unknown fields are rejected. `conveyor config check` lists the effective locator per repository under `Quality report locators` and does not warn when it is absent. Like JUnit, a report is read only from a non-expired artifact of a completed workflow run at the change's current head.

The evidence reader returns one of four outcomes without throwing for them: no match, one valid report, multiple matches (never merged or chosen between), or one unusable match. A provider outage stays an infrastructure error. An unusable report gives a reason naming the artifact, path and the failing field or rule, and never repeats text from the report. The version 1 format is `{ version: 1, checks: [...] }` with strict objects at every level: each check is `{ id, title, status, summary, violations }` and each violation is `{ file, line?, message }`. `id` matches `[a-z0-9-]+` and is unique, `status` is `pass` or `fail`, `file` is a safe repository-relative path (no leading `/`, no `.` or `..` segments, no backslash, no drive prefix), and `line`, when present, is a positive integer. The producer's order is kept. Bounds apply to quality reports only, never to JUnit: decoded report size 1,048,576 bytes (the ZIP entry is inflated only up to this size), 50 checks, 200 violations in each check, and these text lengths in characters: `id` 64, `title` 200, `summary` 1,000, violation `message` 1,000, violation `file` 512.

`change.qualityPassed` is the gate check that evaluates this report; it takes no `with`. The packaged pipeline runs it in a check-only `quality` stage (no actions, one gate entry `{ id: quality, task: change.qualityPassed, onFail: { return: implementation } }`) placed between implementation and review. Implementation's required-CI gate (`ci.passed`, with `change.criterionTestsPassed`) therefore passes for the head first, and the quality stage neither rewrites the `ciPassed` checkpoint nor bypasses linked-test evidence. A failure returns the item to implementation through the normal stage feedback, and the diagnostic reaches the next attempt and the dashboard conversation, where report text is shown as literal text. A producer that wants structured quality failures after `ci.passed` must publish its report when its analyzers find violations and let its report-producing job complete successfully in that case; the JSON then carries the failing statuses. A truly red required check still follows the existing CI failure route. A repository without `ci.quality` passes the stage at once without waiting. When the head is replaced after quality passed, review and merge still bind to the new head, so the replacement head must pass quality again before it can merge: a passing gate records `checkpoints.qualityPassed` with the head SHA, and `change.merge` refuses a different live head when `ci.quality` is configured and a quality pass was recorded, returning to implementation. Without a `ci.quality` locator, or with CI disabled, it passes at once. Otherwise it waits until the current head's CI has settled (in advisory mode too, without requiring unrelated checks to be green), then fails for a missing report (naming artifact, path and full head), multiple matches, an unusable report, or any failed check. The failure lists each failed check as its id, title and summary, then up to 20 violations as `file:line message` (`file message` without a line) with an omitted count; the whole message is bounded. If the head moves while the report is read, the result is discarded and the check waits for the new head.

`mode` is one of:

- **`required`** (the default): the implementation stage starts CI (`ci.start`) and its exit gate requires `ci.defined` (a missing or unprovable CI definition stops as `blocked`; it never passes silently) and `ci.passed` for every reported check of the current head except `ignoreChecks`. A red run normally returns to the implementation actions with the focused log. Conveyor fingerprints diagnosed failures after normalizing timestamps, durations, volatile IDs, temporary paths, SHAs, and check order. If the next consecutive diagnosed required-CI failure for that item has the same fingerprint, Conveyor stops the item for intervention instead of starting another automatic implementation attempt, retaining both failures' run links and focused excerpts in the journey and conversation. When that `ci.passed` gate has a configured cross-stage `onFail: { return: <stage> }`, Retry follows that return route and gives the destination's first run the retained failure report; otherwise Retry restarts the stopped stage. A changed check, test, or substantive error line, missing diagnostics, a passing result, or a person or Operator retry prevents that comparison. A cancelled run is rerun once per head by the gate itself, without using a feedback cycle or restarting the agent; if that rerun was already used or the provider cannot rerun it, the item stops blocked with a reason saying so and what to do (rerun the check or push a new head). Checks that have not registered are awaited for the settle window. The review gate also requires the head to be unchanged since CI passed (`change.headUnchanged`), and merge refuses a head other than the one CI passed for.
- **`advisory`**: only `ci.start` runs; the stage advances without waiting. CI start is announced once, and a durable watch per (repository, item, head commit) is polled by the service outside the stage, without a runner permit. It reports one final pass, failure with focused logs, or timeout (default 3 hours) to the item's conversation, survives a restart, is superseded by a newer head (whose older result is never posted), and never routes, stops or reopens the item.
- **`disabled`**: tasks guarded by `ci.enabled`, `ci.required` or `ci.advisory` are left out of the plan. The default review settlement action remains: it observes checks when the repository still runs them, but never makes their result a pass requirement.

Every default review starts with `ci.settled`. It waits for the current change head's checks to register and leave queued or running state, then starts the reviewer whether the settled result passed or failed. The wait is persisted, shown on the board with its head, unfinished checks, next poll, and deadline, and follows a newer head if one arrives. It uses the same registration settle window as `ci.passed`; if no applicable checks appear by that window's end, review proceeds under the repository's existing mode policy. Its finite timeout stops the item as blocked with the head and checks still unfinished.

Timing is task configuration (`ci.passed` `with: { settleSeconds, logLines }`, `ci.settled` `with: { settleSeconds }`, and `wait`, overridable per repository by instance id). Legacy stages keep the `ci.await` source action (`with: { settleSeconds, pollSeconds, timeoutMinutes }`) and `pullRequest.awaitChecks` with `with.triggers`; both are deprecated, and a stage cannot define triggers when its selected provider already declares them.
