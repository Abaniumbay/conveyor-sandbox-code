# Installing and operating Conveyor

This guide takes a Linux machine from nothing to a running Conveyor service, and covers day-to-day
operation, troubleshooting and upgrades. Every command is in the [command reference](cli.md), and
the configuration is described in [configuration.md](configuration.md).

Three locations stay independent:

1. **The installed executable:** `<prefix>/versions/<version>/conveyor`, with
   `<prefix>/current` pointing at the release that runs, and `conveyor` on `PATH` linked to it.
2. **The Conveyor home** (default `~/.conveyor`): configuration, credentials, state, logs,
   artifacts and worktrees.
3. **The managed repositories:** existing Git checkouts (for example `~/codes/<repo>`) that the
   configuration points at.

Upgrades replace only the first. Uninstalling keeps the second and third.

```text
~/.conveyor/
├── config/            conveyor.yaml and included files; may be your private configuration repository
│   ├── conveyor.yaml
│   ├── secrets.yaml   git-ignored, referenced with !secret
│   └── repositories/  one file per repository
├── state/             conveyor.sqlite, session-secret, releases.json, builtin/
├── logs/              conveyor.log (rotated)
├── artifacts/         per-run artifacts
├── worktrees/         per-item Git worktrees
├── backups/           state saved before each upgrade
└── run/               control.sock (the CLI's connection to the running service)
```

## Requirements

- Linux on x64 or arm64 with glibc (Alpine and other musl systems are not supported).
- Git, and the [GitHub CLI](https://cli.github.com/) authenticated for the managed repositories.
- `bash`: Conveyor sets every agent's `SHELL` to it, whatever your login shell is, so agents build bash command strings on any host. `conveyor doctor` reports a missing bash.
- `bwrap` (bubblewrap), with unprivileged user namespaces allowed, for agent isolation.
- For the packaged default configuration, both Codex and Claude Code installed for `conveyor
  doctor` to pass. Sign in to both before running packaged agents. Codex performs refinement;
  Claude Code is the first reviewer and the implementation fallback when Codex cannot run. A
  custom agent configuration instead requires every CLI its configured harnesses use, signed in
  before its agents run.
- Whatever the managed repositories need to build and test.
- Bun only if your operator scripts are TypeScript or JavaScript run without an `interpreter`.
  Conveyor itself does not need it.

Run Conveyor under a non-root account. Use a dedicated one, or your own, as long as it owns the
home and the install prefix and holds the GitHub and agent sign-ins.

## 1. Install

As the account that will run Conveyor:

```sh
curl -fsSLO https://github.com/Abaniumbay/conveyor/releases/download/v0.4.1/install.sh
sh install.sh --version v0.4.1        # omit --version for the latest release
conveyor --version
```

`install.sh` picks the archive for this CPU and verifies its SHA-256 against the release's
`checksums.txt`. It installs into `~/.local/share/conveyor/versions/<version>` and links
`~/.local/bin/conveyor` (as root: `/opt/conveyor` and `/usr/local/bin`; choose with `--prefix` and
`--bin-dir`). For an offline machine, download the archive, `checksums.txt` and `install.sh`
elsewhere, then run `sh install.sh --archive <file> --checksums checksums.txt`.

## 2. Create the home and the first administrator

```sh
conveyor init
```

`init` creates `~/.conveyor`. It writes a starter `conveyor.yaml` that includes the packaged
defaults, an empty `secrets.yaml` (mode 0600) and a `.gitignore` entry for it, and asks for the
dashboard administrator's username and password (the password is not echoed). There is no default
password. Without a terminal, pass both:

```sh
conveyor init --admin-username admin --admin-password-file /run/secrets/conveyor-admin   # or - for stdin
```

`init` is safe to repeat. It never replaces a file and creates the administrator only while no
account exists.

**Private configuration repository:** to keep the configuration in Git, clone it to
`~/.conveyor/config` before running `init`; `init` then keeps its files and only adds what is
missing. Commit everything except `secrets.yaml`. Configuration changes and application upgrades
are separate: pull configuration changes with Git, then restart (`conveyor service restart
--drain`).

## 3. Add repositories

Each managed repository is one file in `config/repositories/`, named by its id. The repository
folder must be an existing clone:

```yaml
# ~/.conveyor/config/repositories/meal-planner.yaml
items: github
code: github
ci: { provider: actions, mode: required }
address: owner/meal-planner
folder: ~/codes/meal-planner
agentEgress: { allowLoopbackMcp: true, httpsHosts: [registry.npmjs.org] }
overrides:
  stages:
    deploy:
      actions:
        deployScript: { with: { script: ../stages/deploy-meal-planner.ts, recovery: reconcile } }
    verify:
      skip: true          # this repository runs no verify step
```

Every repository follows the installation's one `stages:` list (`stages: !include builtin:stages.yaml`
in `conveyor.yaml`). `overrides.stages.<stageId>` changes one task of a stage, and `skip: true` lets
items pass through a stage without running it; see
[Configuration](configuration.md#installation-stages-overrides-and-skip). A configuration that still
uses `pipelines:` follows [Migrating from pipelines](configuration.md#migrating-from-pipelines).

## 4. Authenticate and check

As the same account:

```sh
gh auth login
codex login          # required by the packaged default for refinement
claude auth login    # required by the packaged default for review and fallback implementation
conveyor doctor
conveyor config check
```

`doctor` checks the home and the configuration. It also checks Git, the GitHub CLI's
authentication, bubblewrap namespaces, every harness and script interpreter the loaded configuration
uses (so a custom agent configuration changes which harness executables it checks; it does not
validate Codex or Claude Code sign-in), each repository checkout, the dashboard account and the
listen port.
When any agent runs on a harness (Codex and Claude Code both run in Conveyor's bubblewrap sandbox),
repositories with `agentEgress` report network and PID namespace support (`Agent sandbox namespaces`)
and the filesystem mounts required by Conveyor's bubblewrap egress wrapper (`Agent sandbox mounts`).
Without `agentEgress`, an agent needs no network namespace of its own, so doctor reports neither check
for it. A denied capability names the requirement and suggests a host permission fix.
It also starts each MCP server a repository's runs start (`mcpServers`, such as a code index) once per
repository, inside the sandbox of the runs that use it, and sends it `initialize`. The server is the
repository's resolved definition (command, args, env), so the same name with different settings in two
repositories is probed twice, and a server a repository removed with `false` is not probed there. A server
that exits or does not answer in its `startupTimeoutSec` (10 seconds by default) is a failing check naming
the repository and the server, with the server's stderr tail. The probe gets that repository's resolved
toolchain directories, its egress policy when it sets `agentEgress`, and the writable roots of its
write-capable runs that exist (a run also adds its worktree paths). `conveyor config check` lists the same
servers per stage and agent (`mcp servers:`).
When the root sets `settings.containerRuntime`, doctor reports a `container runtime` check: it passes only for an engine that a run accepts, so Docker must use a daemon without user-namespace remapping and not in rootless mode, and Podman must run rootless; a missing engine fails with an install hint, and an unreachable or unsuitable one with a hint to set it up. For every distinct image reference configured at any level with `settings.image`, doctor reports one `container image <reference>` check that uses the same preparation as a run and names the reference and the host platform when it fails: an image that does not resolve for the host platform fails, and one that requires another platform fails naming both; without `settings.containerRuntime` at the root every image reference fails, with a fix to set it. When neither `settings.containerRuntime` nor `settings.image` is set, these checks do not run and no container engine is asked.
It also warns about each resolved toolchain path (naming the repository) and each resolved writable root of a write-capable agent (naming the agent) that does not exist on the host; nothing is reported when they all exist, and doctor never creates them.
For repositories that configure `refinement`, it
also reads (never writes) whether the GitHub credentials can read the organization's issue types and
issue fields and write them on the repository. Each failure comes with the fix. Agent sign-ins are
separate from the dashboard administrator.

Effective Codex confinement: Conveyor's wrapper is always Codex's only sandbox, with or without
`agentEgress`. Codex starts with its own sandbox disabled (`danger-full-access`) in every launch (fresh,
resumed, steering and legacy verifier runs), so it never starts a nested user namespace, and the agent's
access mode is enforced by the wrapper's mounts: `read-only` mounts the worktree and Git metadata
read-only, `workspace-write` makes the worktree, Git metadata and configured writable roots writable.
Every confined run has a private, writable `/tmp`. Without `agentEgress`, network access for Codex and
its commands is unrestricted, as for Claude Code; commands of a `workspace-write` run no longer get the
network block of Codex's own sandbox. `agentEgress` remains the way to restrict the network.
A `danger-full-access` agent without `agentEgress` has only a private `/tmp`.

### Test databases for agents

Provision one test database per repository on the host, outside Conveyor: create a database and a
role for that repository only, run the server with a Unix socket (for example PostgreSQL's
`/run/postgresql/.s.PGSQL.5432`), and put the connection URL in `secrets.yaml`. Then declare the
socket under that repository's `agentEgress.localServices` with a fixed `127.0.0.1:<port>` endpoint
and `environment: { DATABASE_URL: !secret <name> }` (see the configuration guide). Agents reach the
database only through that bridged endpoint; they never receive the Docker socket, and Conveyor
rejects a service that forwards it. If the database runs in a container, publish its Unix socket to
the host yourself rather than mounting Docker into the sandbox.

Verify with `bun scripts/check-agent-egress.ts <repository-id> --config <conveyor.yaml>`: it requires each
configured service to accept a connection from inside the sandbox and the Docker socket to be
refused.

For a Claude Code runner add `--runner <runner-id>`: it launches probes the way the runner does and
reports that the process reaches its control-plane host (`controlPlaneHosts` on the runner, default
Anthropic's hosts) and no other, that its commands reach only `httpsHosts`, and that a host the configuration does not list
(`api.github.com` unless listed, else `example.com`) and direct IP connections are refused. Commands are launched as `"$CLAUDE_CODE_SHELL_PREFIX" '<command string>'`,
the way Claude Code runs them: the prefix is the path of one per-run wrapper script, never a command line,
and it receives exactly one argument, a command string, which it runs with `$SHELL -c`; Conveyor
sets `SHELL` to bash for every agent run. Claude Code launches MCP servers the same way.

Those probes do not start the real CLI, and the output says so. **Before turning on `agentEgress` for
Claude Code agents, run the check with `--live`:**

```sh
bun scripts/check-agent-egress.ts <repository-id> --config <conveyor.yaml> --runner <runner-id> --live
```

It starts the real Claude Code CLI inside the run's namespace with the runner's sign-in, as a real run
does: the runner's `configDir` (else `CLAUDE_CONFIG_DIR`, else `~/.claude`) is `CLAUDE_CONFIG_DIR`,
mounted writable with its `.credentials.json` masked, and the runner's `settings.environment` (such as `ANTHROPIC_API_KEY`) is passed from your environment to the host-side credential relay, never to the sandbox.
**Run it as the account the service runs as**, with the same `PATH`, so it finds the same `claude` and
sign-in; a CLI that is not signed in fails the check as "the Claude Code CLI is not signed in". It runs
the runner's configured `command`; if that is not installed the error names it and the `PATH` searched. The CLI is started with a prompt that runs one `Bash`
command against an allowed host and one against a refused host, and fails unless the first succeeds
and the second is refused.

For a pi runner, `--runner <runner-id>` launches the probes the way the pi runner launches pi: the
process must reach its control-plane host (the runner's `controlPlaneHosts`, else its `provider`'s
default hosts; the check stops if it has neither) and no other, and its commands, run as pi 1.5 runs
its bash tool (`"$SHELL" -c "<shellCommandPrefix>"'<newline><command>'`), must reach only `httpsHosts`,
be refused an unlisted host, direct IPs and the control plane, and see neither `PI_CODING_AGENT_DIR`,
the variables of the harness entry's `settings.environment` (or the deprecated `credentialVariables`), nor the control-plane credential. **Before turning on `agentEgress`
for pi agents, run it with `--live`** as the account the service runs as: it starts the real pi CLI
in the run's namespace with the runner's sign-in, as a real run does (a private copy of the `auth.json`
and `models.json` of the runner's `configDir`, else `PI_CODING_AGENT_DIR`, else `~/.pi/agent`, with
the harness entry's `settings.environment` (or the deprecated `credentialVariables`) from your environment for the pi process only; a login pi refreshes
is copied back), with the model of the first agent on that runner, and asks it to run four bash
commands: one against an allowed host, one against a refused host, one against its control-plane host
and one that checks its environment. It fails unless pi's model answers, the first and last commands
succeed and the other two are refused; a pi that is not signed in fails as "pi did not reach its model"
with pi's error.

Against an installed home, whose `conveyor.yaml` uses `!include builtin:…`, pass the home so the
built-in includes resolve:

```sh
bun scripts/check-agent-egress.ts <repository-id> --config ~/.conveyor/config/conveyor.yaml --home ~/.conveyor --runner <runner-id>
```

## 5. First run

```sh
conveyor serve
```

This runs in the foreground, logging to the terminal and to `~/.conveyor/logs/conveyor.log`. Open the
dashboard at the printed address (`http://127.0.0.1:7788` by default; put a reverse proxy with HTTPS
in front for remote access, and set `web.publicUrl`). Stop it with Ctrl-C.

## 6. Run it as a service

```sh
sudo conveyor service install --account "$USER"
sudo conveyor service start
conveyor status
```

`service install` writes `/etc/systemd/system/conveyor.service` and enables it. It runs
`<prefix>/current/conveyor serve` as the account, with the home, configuration, `HOME` and `PATH`
recorded in the unit, so nothing depends on a shell's directory or environment. The home and the
install prefix must belong to the account; `install` says which `chown` to run if not. If the agent
CLIs are not in `~/.local/bin`, `~/.bun/bin` or the system directories, pass `--path`.

| Command | Effect |
| --- | --- |
| `sudo conveyor service start` | Starts the service and waits until it answers. |
| `sudo conveyor service stop --drain` | Stops admitting work, waits for running work (`--timeout`, default 30m), then stops. Without `--drain`, running agent work is interrupted and resumes after the next start. |
| `conveyor service restart --drain` | Drains, then the service exits and systemd starts it again. Needs no `sudo`. |
| `conveyor service restart --drain --reason "apply config change"` | Same, and the text (at most 500 characters; also accepted by `service stop --drain`) is the reason the dashboard's drain notice and `conveyor status` show instead of "service stop or restart". |
| `conveyor service status` | The unit's state and the running service. |
| `sudo conveyor service uninstall` | Removes the unit. The home and installed releases are kept; delete them yourself only if you no longer need them. |

## Closed items and recovery

When GitHub closes an enrolled or paused item, Conveyor resolves it from the closure delivery. If its current Conveyor change is confirmed merged, including a merge performed by a person, Conveyor records that merge and continues at the configured post-merge stage. If no current merged change exists, Conveyor removes only its own enrollment and control labels, preserves unrelated labels, records `closed without a merged change` in the item's Journey, and removes the item from the Board.

The same rule is a safety net in the regular recovery loop: once a visible stopped, blocked, paused, or closed item's projected stage or state has remained unchanged for one hour, Conveyor reads the issue once. An open issue is otherwise untouched. The recovery pass reads a current change only for a closed issue, and all source-label removal is durable and retryable. A paused repository performs no recovery writes; pending cleanup resumes when the repository is resumed.

When a drain times out, nothing is stopped and admission resumes; `--force` goes ahead anyway.

`GET /health/live` is public, for process supervision and load balancers. Its JSON response is
`{ "status": "live", "version", "commit" }`, identifying the running release. `GET /version`
is also public and returns `{ "service": "conveyor", "version", "commit", "builtAt" }`; in a
source checkout, `commit` is `"development"` and `builtAt` is `null`. Readiness, operational data
and the dashboard require a signed-in account.

## Day to day

```sh
conveyor status                       # versions, paths, dashboard URL, health, capacity, running steps (with workers: on <worker> or here), stopped items, disk use
conveyor board                        # every item with its stage and state
conveyor item show conveyor:90        # its stage, live wait or queue reason, concrete blocker, and recovery actions
conveyor item history conveyor:90     # stage transitions
conveyor item logs conveyor:90 --follow   # agent events, tool calls and checks
conveyor item retry conveyor:90 --note "rotated the key"
conveyor item pause conveyor:90       # adds conveyor:paused; resume removes it
conveyor questions list
conveyor questions answer <id> <answer>
conveyor logs --level warn --since 1h --follow
```

Conveyor leaves ordinary completed issues open and marks them `conveyor:closable` for an owner or
normal pull-request closing reference. The only direct source close is an active roll-up parent
after every nested descendant is complete; it receives GitHub's `completed` reason. A paused
or already closed parent is never closed by this reconciliation. If an outage makes
that close uncertain, the recorded source mutation remains visible in the item's history until a
later reconciliation can verify the source state safely.

These commands talk to the running service through its home's `run/control.sock`. Only the service
account (and root) can open it, and the commands use the same operations, with the same checks, as
the dashboard. For `service start`, `stop`, `restart`, and `status`, `--unit` selects a systemd
unit (default `conveyor`). Their home is selected by `--home`, then `CONVEYOR_HOME`, then the
selected unit's recorded home. An explicit home that belongs to another installed unit is refused
before the command contacts or changes a service; select that unit with `--unit <name>`. `--config`
overrides only the configuration path. `upgrade` and `rollback` can still use an explicit home
without a matching installed unit. For other commands, run them as the account (`sudo -u <account>
conveyor status`) or pass `--home`. Add `--json` for scripts. Exit code 4 means the service is not
running, and 5 means it refused the request (the reason is printed).

## Logs and disk use

- **Service logs:** startup, shutdown, configuration problems, scheduling, and provider and
  infrastructure errors. They go to the journal (`journalctl -u conveyor`) and to
  `~/.conveyor/logs/conveyor.log`, rotated by `settings.logging`. Records carry the repository, item,
  stage and run they concern. Credentials and tokens are redacted.
- **Run history:** agent transcripts, tool calls and checks. It is stored in the database and per-run
  artifacts, and shown by `conveyor item logs`. Events and artifacts outside a run's private `home`
  directory are pruned by `settings.retention` or `conveyor cleanup`, and only for items that are
  closed or done (an item that lost its Conveyor labels is purged, rows and all). Every terminal run's private home is reclaimed independently of those
  settings, including for open, parked and stopped items; recorded results and run history remain.
- `conveyor status` shows the disk use of state, logs, artifacts, worktrees and backups.

## Troubleshooting

- `conveyor doctor` first: it names each missing prerequisite with its fix.
- `conveyor item show <item>` explains why an item stopped, is waiting on dependencies, or is
  queued for capacity, and what can be done. Service-level failures (provider outages, crashes)
  appear in `conveyor logs --level warn`.
- An agent says an MCP server (for example the Serena code index) was unavailable: Conveyor starts every
  configured MCP server once at the start of the run and records a failure as an `mcp.failure` event in the
  run's technical log (server name, exit status, stderr tail), with one Conveyor note in the item's
  conversation. `conveyor doctor` makes the same check ahead of time. On a host that restricts
  unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns=1`), Codex's own bubblewrap
  sandbox cannot start inside Conveyor's sandbox: its shell commands fail and the agent can read no file
  (conveyor#629 stopped as blocked this way). Allow them for bwrap, for example
  `sysctl kernel.apparmor_restrict_unprivileged_userns=0` or an AppArmor profile for bwrap, then check
  `conveyor doctor`.
- An agent's command or a script fails because a variable or tool is missing (a token, `SSH_AUTH_SOCK`,
  a deploy setting, or a program found through a variable): runs get only the variables their
  configuration lists, never the service's whole environment. List the variable in the
  `settings.environment` of the level that needs it (an empty value takes the service's), and check
  that `PATH` in the root default reaches the tool. A harness login variable such as
  `ANTHROPIC_API_KEY` goes in the harness entry's `settings.environment`. See
  [Settings and run environments](configuration.md#settings-and-run-environments).
- The service does not start: check `conveyor service status` and `journalctl -u conveyor -n 100`.
  "another Conveyor is already running for this home" means a second instance (for example a
  foreground `serve`) holds the control socket.
- "the database schema (N) is newer than this Conveyor supports" means a newer release migrated the
  database: upgrade again, or `conveyor rollback --restore-backup`.
- `conveyor admin reset-password <user>` sets a dashboard password from the command line and signs
  out that account's sessions. It works with the service stopped too.
- `conveyor diagnostics export` writes a tarball for a bug report: version, doctor, the redacted
  configuration, status and service logs. It never includes the database or credentials, and its
  manifest lists what each file holds (it may contain issue titles, repository details and stop
  reasons). Review it before sharing.

## Upgrades and rollback

```sh
conveyor upgrade --version v0.4.1     # sudo works too
```

The steps:

1. Download the release and verify its checksum.
2. Install it beside the current one.
3. Validate your configuration with it; nothing switches if that fails.
4. Ask the service to stop admitting work and wait for running work (`--drain-timeout`, default 30m;
   on timeout the upgrade is cancelled and work resumes).
5. Back up the database and session secret to `~/.conveyor/backups/`.
6. Point `<prefix>/current` at the new release and restart.
7. Wait until the new release reports ready.

It never changes your configuration or credentials. With the service stopped, `upgrade` backs up and
switches directly.

### Automatic upgrades (opt in)

Nothing upgrades on its own until you turn it on:

```sh
sudo conveyor service auto-upgrade install [--every 15m] [--drain-timeout 2h]
conveyor service auto-upgrade status
sudo conveyor service auto-upgrade uninstall   # turn it off
```

`install` adds a systemd timer (`<unit>-auto-upgrade.timer`) that checks every `--every` (default
15m, plus up to a minute of random delay). Each check runs
`conveyor upgrade --latest --if-newer --no-wait` as the service's account: when a newer release
exists it goes through the steps above, waiting up to `--drain-timeout` (default 2h) for running
work, and otherwise does nothing. It follows every release, minor ones included, not only patches.
If the new release cannot load your configuration, the switch stops and the current release keeps
running. `conveyor status` and `conveyor doctor` show `Auto-upgrade: on (every 15m, last checked …)`
or `off`. `uninstall` removes the timer and keeps the installed releases. It needs systemd.

```sh
conveyor rollback                     # back to the release the last upgrade replaced
conveyor rollback --restore-backup    # also restore the database saved before that upgrade
```

If the newer release migrated the database, plain `rollback` refuses: the older release cannot run
on the newer schema. `--restore-backup` restores the pre-upgrade backup, which loses what was
recorded since the upgrade. The newest five backups are kept.

**Conveyor delivering itself.** A deploy stage that upgrades the running Conveyor must not wait for
the drain, because the drain would wait for that very stage. Its script runs
`conveyor upgrade --version <tag> --no-wait`. That returns once the service has scheduled the
upgrade, so the stage completes and the engine records the boundary. The service switches when
nothing runs, and after the restart the item continues at its next stage (for example `verify`).
For this, the install prefix must belong to the service account, which `service install` already
requires.

## Other machines

Other machines can join an installation as workers: see [workers.md](workers.md).

## Running several instances

Several Conveyors can run on one machine, each completely separate. An instance is its own home:
configuration, database, logs, worktrees, artifacts, backups and control socket all live under it.
Give each instance:

| Per instance | How |
| --- | --- |
| A home | `--home <dir>` or `CONVEYOR_HOME` |
| A dashboard port, and public URL if any | `web.listen` and `web.publicUrl` in its `conveyor.yaml` |
| A systemd unit | `service install --unit <name>`, and `--unit <name>` on the other `service` commands |
| An install prefix, to upgrade it on its own | `install.sh --prefix <dir> --bin-dir <dir>` |
| Optionally, its own Unix account | separate `gh`, Codex and Claude sign-ins and quotas |

Two rules matter:

- **A repository belongs to exactly one instance.** Two instances managing the same repository act
  on the same issues, labels and branches.
- **`upgrade` switches `<prefix>/current` for every instance that shares that prefix.** Give each
  instance its own prefix, or upgrade all instances of a shared prefix together.

A second instance `b` beside the first, under the same account:

```sh
sh install.sh --version v0.4.1 --prefix ~/.local/share/conveyor-b --bin-dir ~/.local/bin-b
alias conveyor-b="$HOME/.local/bin-b/conveyor --home $HOME/.conveyor-b"
conveyor-b init                       # then set web.listen to another port, e.g. 127.0.0.1:7789
conveyor-b doctor
sudo ~/.local/bin-b/conveyor service install --unit conveyor-b --account "$USER" --home ~/.conveyor-b --path "$PATH"
sudo ~/.local/bin-b/conveyor service start --unit conveyor-b
conveyor-b status
```

For the lifecycle commands, name the unit and home together. For example, a shell that does not use
the alias can safely restart the second instance with:

```sh
CONVEYOR_HOME=~/.conveyor-b conveyor service restart --unit conveyor-b --drain
```

`--home` takes precedence over `CONVEYOR_HOME`. Without either, lifecycle commands use the selected
unit's recorded home; without `--unit`, they select `conveyor.service`. A mismatched explicit home
is refused rather than acting on another instance.

## Moving an existing installation

A source checkout run with `bun run src/cli.ts serve --config <directory>` moves to a release as
described in [migration.md](migration.md#moving-to-a-release-installation).
