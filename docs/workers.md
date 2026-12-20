# Workers

A worker is another machine that joins this installation. The machine that runs `conveyor serve` is the **coordinator**. A worker opens one outbound encrypted connection to it and listens on nothing, so it can sit behind NAT.

A worker runs the `script.run` steps and the agent runs you place on it. The coordinator keeps the model and GitHub credentials, and only it pushes.

## Set up the coordinator

1. Add the endpoint to `conveyor.yaml` and restart Conveyor. Without it, no worker can connect.

   ```yaml
   workers:
     listen: 127.0.0.1:7789
     url: wss://workers.example.com/worker
   ```

2. Point a reverse proxy at `listen` for that address. It must terminate TLS, allow WebSocket upgrades and keep the `/worker` path. Heartbeats (every 15 seconds) keep an idle connection open.

The endpoint is a listener of its own. It serves the worker protocol and answers 404 to everything else: the dashboard, its API, the webhook and the agents' MCP endpoint are not reachable through it.

## Add a machine

You need a 64-bit Linux machine (x64 or arm64) with systemd, and an ordinary account on it that may use `sudo`. Do not use root for the worker. Run everything as that account, here called `pi`.

1. Install rootless Podman, and let the account's services run without a login. On Debian, Ubuntu or Raspberry Pi OS:

   ```sh
   sudo apt install podman uidmap git curl
   sudo loginctl enable-linger pi
   ```

2. Raspberry Pi OS only: let the kernel limit a container's memory. Add ` cgroup_enable=memory cgroup_memory=1` to the end of the one line in `/boot/firmware/cmdline.txt`, and restart the machine. Without it, a step that asks for memory never runs there.
3. Install Conveyor as that account, without `sudo`, so that the worker can upgrade itself. Use the coordinator's version.

   ```sh
   curl -fsSLO https://github.com/Abaniumbay/conveyor/releases/latest/download/install.sh
   sh install.sh
   ```

4. If agents should run here, install `claude` or `codex` in a folder on the account's `PATH`. **Do not log in.** Use their own installers: Codex needs the helper programs of its package, not only the `codex` file.
5. On the coordinator, name the new worker: `conveyor worker enroll pi`. It prints a token that works once, for 15 minutes (`--expires` changes that).
6. On the new machine, run `conveyor worker join wss://workers.example.com/worker` and enter the token. The machine creates its own key and keeps it in `<home>/worker.json`, readable only by its account.
7. Run `conveyor worker doctor`. It names everything that is missing, each with its fix.
8. Install the service and start it: `sudo ~/.local/bin/conveyor worker install --slots 2`. It runs as the account that called `sudo`; `--account` names another one. `--path` sets its `PATH`, if the agent CLIs are not in `~/.local/bin` or a system folder.
9. On the coordinator, say what it may run, and restart Conveyor. Until then it gets no jobs.

   ```yaml
   workers:
     machines:
       pi:                          # the name it joined with
         repositories: [my-app]     # the repositories it accepts; none by default
         publicRepositories: false  # true: also those of them that are public
         labels: [fast]             # what a step can ask for
         slots: 2                   # jobs at once, at most what the worker offers
         memory: 4GiB               # what one job may use
         cpus: 2
   ```

To try a worker without a service, run `conveyor worker --slots 2` in a terminal.

A public repository's changes can come from anyone, so it needs `publicRepositories: true` beside its name. A repository whose visibility Conveyor does not know yet counts as public. Changes here apply to the next job; the worker itself keeps running.

`conveyor worker list` and the dashboard's **System** panel show each worker as connected, draining or lost, how many of its slots are taken, and the steps it runs now. An item's **Journey** shows which worker ran each of its steps. `conveyor worker revoke pi` ends its connection at once; it can never connect again with that key. To bring the machine back, delete its `worker.json` and enroll it again. `conveyor worker show pi` prints the same line for one worker, followed by the 20 steps it ran most recently, newest first, with when each started, how long it took and how its lease ended (released, lost or running); `--limit <n>` (1 to 200) changes that number.

## Operate a worker

**Health.** `conveyor worker doctor` on the worker checks its account, Podman, user namespaces, lingering, the memory and CPU limits, disk space, the harnesses, whether it can upgrade itself, the connection and the clock. It changes nothing, and you can run it beside a running worker. It exits with 1 when the worker cannot work.

**Drain.** Before you work on a machine, run `conveyor worker drain pi` on the coordinator, or press **Drain** in the dashboard's System panel. Its running jobs finish and it gets no new ones. `conveyor worker resume pi` ends that. A drain stays until you resume it, also when either side restarts.

**Upgrades.** A worker runs the coordinator's release. When the coordinator has another one, up or down, the worker installs it: it downloads the release, checks it against its checksums, takes no new jobs, finishes the running ones, and starts again as that release. If the release cannot be installed, the worker goes on with its jobs and tries again later. Releases that differ in the worker protocol cannot connect, so the worker then gets no jobs until it has upgraded.

- This needs the service and an installation the worker's account owns (steps 3 and 8). A worker started by hand only logs a warning: upgrade it with `conveyor upgrade`, or run the installer again.
- A coordinator that upgrades with a drain, as `conveyor upgrade` and automatic upgrades do, first waits for the jobs on workers too. After a restart without one, the workers stop their jobs and the steps start again.

**Disk.** A worker keeps what makes the next job faster, and removes it when it has not been used for 30 days or when it takes too much room. The longest unused goes first, and nothing that a running job uses.

| What | Limit |
| --- | --- |
| Commits of repositories | 10 GiB, or a tenth of the disk if that is less |
| Images and package caches of jobs | 30 GiB, or a third of the disk if that is less |

It looks at images and package caches when it starts and at most once an hour after that. Images and volumes that no job used are not touched. When you take a repository off a worker, or off the coordinator, its commits and its package cache go at the worker's next connection.

**Logs.** A worker's warnings and errors appear in the coordinator's log as `On a worker: …`, with the worker's name, also those from before it was connected. More than 60 in a minute are dropped. Its whole log is on the machine: `journalctl -u conveyor-worker`.

**Remove a machine.** Run `conveyor worker revoke pi` on the coordinator. On the machine, run `sudo systemctl disable --now conveyor-worker`, then delete `/etc/systemd/system/conveyor-worker.service`, `<home>/worker.json` and `<home>/worker`.

## Run a step on a worker

Set `settings.placement` at the root, a repository, a native stage or a `script.run` step. The most specific level wins. It covers script steps and agent runs alike; a stage with `placement: local` keeps its own here.

| `placement` | Where the step runs |
| --- | --- |
| `local` (default) | on the coordinator |
| `remote` | only on a worker; it waits until one is free |
| `prefer-remote` | on a worker when one is free, otherwise at once on the coordinator |

`{ where: remote, labels: [fast] }` also asks for a worker with all of these labels.

```yaml
settings:
  image: { reference: docker.io/oven/bun:1.4 }
stages:
  - id: verify
    concurrency: 1
    actions:
      - id: check
        task: script.run
        with: { script: scripts/check.sh, interpreter: [sh], recovery: replay-safe, settings: { placement: remote } }
```

The worker pulls the image for its own architecture and runs the step in rootless Podman, with the same mounts, environment and limits as a container on the coordinator. The output arrives live. A step that ends with exit code 0 sends its changes back to the item's worktree; the changes of a failed or interrupted step are dropped.

`settings.containerRuntime` is only about the coordinator.

## Run an agent on a worker

Give its stage an image and a placement:

```yaml
stages:
  - id: implementation
    concurrency: 2
    settings:
      image: { reference: registry.example.com/my-app-dev:1 }
      placement: remote
      resources: { memory: 3GiB }
    actions:
      - id: implement
        task: agent.run
        with: { agents: [kaveh] }
```

1. Install the harness on the worker, so that `claude` or `codex` is on the service's `PATH`, and restart the worker. **Do not log in there.** `conveyor worker list` shows the harnesses it found. Any version that works with the coordinator's agents will do; keep the two close.
2. Put the tools the agent needs in the image, for the worker's architecture, with `git` and `bash` (see [Agent runs](configuration.md#agent-runs)).

The harness runs in a container on the worker. Its model requests and its calls of Conveyor's tools go through the connection to the coordinator, which adds the real credentials and checks the run's grant. Live output, questions and interrupts work as on the coordinator.

- **Code.** The agent's commits and uncommitted files return when the run ends, also when it failed. `workspace.push` first fetches the agent's commits from the worker, then pushes them from the coordinator. After a push or `workspace.fetch` the agent sees the new `origin` branches.
- **Session.** The harness's session file goes with a run that resumes it and comes back with the run, so a question asked on one machine can be answered on another, or on the coordinator. Other sessions never leave the coordinator, and a run cannot replace one. The coordinator stores the session only after the run's code has arrived, so an agent never goes on from a session that knows more than its files. A session that is missing, damaged or larger than 32 MiB starts anew, with the question and its answer; the item's conversation says so.
- **MCP servers.** Each server in `settings.mcpServers` starts inside the container. Its command must be on the worker's `PATH` or in the image. When a worker and the image both lack it, the item says so and that worker is passed over for this image until it connects again.
- **Cache folders.** An agent's `writableRoots` exist only on the coordinator. On a worker it gets an empty folder at each of these paths, so variables such as `npm_config_cache` stay valid. The folders go with the job: each run downloads its packages again.

## What cannot run on a worker

`conveyor config check` names each such step and the reason:

- a step without an image, or with `sandbox: false`;
- a step with `toolchainPaths`, or a script step with `writableRoots`, because these are paths of the coordinator. Put the tools in the image. Paths set for a whole repository (also with the older `agentToolchainPaths`) count for each of its steps: if only agents need them, move them to those agents' or stages' `settings`;
- a step of a repository with `agentEgress.localServices`, because only the coordinator reaches them;
- an agent on the pi harness, whose login cannot stay on the coordinator;
- an agent with an MCP server that has `toolchainPaths`.

A step also fails, before anything starts, when its item has no worktree or the worktree holds protected files. A `prefer-remote` step that cannot run on a worker runs on the coordinator.

## Which worker runs it

A worker must accept the repository, have rootless Podman, the architecture of `settings.image.platform` (if set), every label, the memory and CPUs the step asks for, the agent's harness and MCP commands, and a free slot. Of those that fit, one that ran the repository before comes first, because it already has the code; then the one with the most free slots.

`settings.resources: { memory: 2GiB, cpus: 1.5 }` says what a containerized step or agent run needs. It is also the most its container gets, on the coordinator too. A step without it gets the `memory` and `cpus` of `workers.machines.<name>`, if set. A machine whose kernel cannot limit a container's memory reports none, so a step that asks for memory never goes there.

**Waiting.** While no worker fits, a `remote` step waits without a time limit. The item shows what is missing, for example `Waiting for a worker: no worker with the label fast`, and gives up its other slots. It is looked at again when a worker connects or finishes a job, and every minute. Only an earlier attempt that may still run on a lost worker makes a `prefer-remote` step wait too.

**Slots.** A step on a worker takes a slot of that worker and none of `settings.runners`. The `concurrency` of its repository and stage still counts. When the step ends, the item goes on at once, so the coordinator can briefly run more than `settings.runners`, by at most the number of steps that were on workers.

**What differs from the coordinator:**

- Files that Git ignores stay behind, such as `node_modules`. The step installs what it needs; `settings.packageCache` keeps a volume per repository on each worker.
- An agent's scratch folder does not come back. Of its home, only the session and files whose name does not start with a dot do, 64 MiB at most.
- A private image needs a `podman login` on the worker.
- The network rules apply on the worker. A step reaches only its allowed `httpsHosts`, never the worker's own network. Without `agentEgress` it has no network.
- One file sent beside the code and the output of one script step may be 64 MiB each; the output of an agent run and the returned changes 512 MiB each.

## When the connection drops

Every job a worker holds has a **lease**. The coordinator records it before the worker starts the job, and a job has at most one active lease, so it never runs on two workers.

- **Back within the lease** (`workers.lease`, 5 minutes by default): both sides compare the jobs they know, and those still running go on.
- **Past the lease:** the worker stops the job by itself once four fifths of the lease have passed without an answer. The coordinator counts the job as lost only after the whole lease. A coordinator that restarts gives every worker a full lease to return.

While the worker is away, a running step waits; when it returns, the output goes on where it stopped. An agent's tool call or model request that was under way is neither lost nor made twice. Once the lease is lost, the step fails as an infrastructure error. An agent run then starts again from the last code and session the coordinator has; it does not fall back to another agent. A `replay-safe` step runs again. A `reconcile` step is asked first what happened, as after a restart. No attempt starts before the previous one has ended on its worker.

Interrupting or pausing the item, and a timeout, remove the container on the worker. A coordinator that restarted no longer waits for the old jobs, so a returning worker stops them and the steps start again. A worker that crashed removes its leftover containers and folders when it starts.

## How code travels

- **Out:** the coordinator sends the job's commits as a Git bundle, without the history the worker already has. Uncommitted and untracked files travel beside them as a snapshot that never enters a branch. Ignored files stay where they are. Files under a Git filter such as LFS travel as Git stores them.
- **On the worker:** each job gets its own folder and its own repository, with no remote and no credentials. The folder goes when the job ends; the commits stay in a cache for the next job (see [Disk](#operate-a-worker)).
- **Back:** the coordinator checks the returned bundle before it touches its worktree. It refuses one that is too large, holds any other ref, or does not continue from the commit it sent. No hook or filter runs during this. Only the coordinator pushes.

## Trust

What a worker proves and what is stored:

- The worker signs a fresh challenge, together with the coordinator's address, with its own Ed25519 key. The coordinator stores only the public key and a hash of the enrollment token, so its database holds nothing that could act as a worker.
- The worker trusts the coordinator through the TLS certificate of its address. Unencrypted addresses are refused, except on the same machine.

**What a worker sees** of each step it runs: the repository's code and its commits, the script, the declared `readableFiles`, the script's input, and the step's whole `settings.environment`, **including any secret in it**. Of an agent run it sees also the prompt, everything the agent reads and answers, the session it resumes, and the environment of its harness and MCP servers. It sees nothing of steps that run elsewhere, and no code-host token or model credential unless you put one in that environment.

**What a compromised worker could do:** read and keep all of that, return false results and changes for its steps, and report false facts about itself. While an agent run lasts, it can also use the model through the coordinator and call the Conveyor tools of that run's grant, such as pushing the item's branch; both end with the run. The returned changes land only in the item's worktree and pass the same review as any other change. It cannot reach another part of the service, act as another worker, or push to a repository. Revoke it to end its access, and replace the secrets its steps used.

A worker is given only steps of the repositories it accepts, and no code of any other.
