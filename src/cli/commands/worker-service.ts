// conveyor worker install: the systemd system unit that runs `conveyor worker` under a non-root account.

import { chmod, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { CliError, EXIT } from "../args";
import { printJson, stringOption, type Command } from "../command";
import { homePaths } from "../home";
import { DEFAULT_SERVICE_PATH, quote, requireRoot, systemctl, systemd, type Account } from "./service";
import { workerSlots } from "./worker";

const UNIT = "conveyor-worker";

export function renderWorkerUnit({ account, home, executable, path: searchPath, slots }: { account: Account; home: string; executable: string; path: string; slots: number }): string {
  return `# Written by conveyor worker install. Reinstall rather than editing by hand.
[Unit]
Description=Conveyor worker (${home})
Documentation=https://github.com/Abaniumbay/conveyor#readme
Wants=network-online.target user@${account.uid}.service
After=network-online.target user@${account.uid}.service

[Service]
Type=exec
User=${account.name}
Group=${account.group}
Environment=HOME=${account.home}
Environment=PATH=${searchPath}
# Rootless Podman asks the account's own systemd to limit a container's memory and CPUs.
Environment=XDG_RUNTIME_DIR=/run/user/${account.uid}
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${account.uid}/bus
WorkingDirectory=${home}
ExecStart=${[executable, "worker", "--home", home, "--slots", String(slots)].map(quote).join(" ")}
# Always restart, also after it installed the coordinator's release, which ends it on purpose; but not a worker that was
# revoked or never joined.
Restart=always
RestartSec=5
RestartPreventExitStatus=${EXIT.rejected} ${EXIT.config}
# SIGTERM stops the running jobs; drain the worker on the coordinator first to let them finish.
KillMode=mixed
TimeoutStopSec=90
UMask=0027

[Install]
WantedBy=multi-user.target
`;
}

export const workerInstall: Command = {
  name: "worker install",
  summary: "run this machine's worker as a systemd service under a non-root account (sudo)",
  details: "Writes, enables and starts the unit conveyor-worker, and lets the account's services run without a login. Run it again to change --slots or --path.",
  options: {
    account: { type: "string", value: "<user>", description: "the account the worker runs as and that joined (default: the user who ran sudo)" },
    slots: { type: "string", value: "<n>", description: "how many jobs this machine takes at once (default: 1)" },
    path: { type: "string", value: "<PATH>", description: "PATH for the worker: where podman, git and the agent CLIs are" },
  },
  async run(context) {
    requireRoot("worker install");
    const slots = workerSlots(context);
    const name = stringOption(context, "account") ?? process.env.SUDO_USER;
    if (!name) throw new CliError("pass --account <user>: a worker must run as a non-root account", EXIT.usage);
    const account = await systemd.account(name);
    if (!account) throw new CliError(`no account named ${name}`, EXIT.usage);
    if (account.uid === 0) throw new CliError("a worker must not run as root: choose another account", EXIT.usage);
    const home = context.options.home ? context.paths.home : path.join(account.home, ".conveyor");
    const prefix = await systemd.prefix();
    if (!prefix) throw new CliError("run worker install with the installed conveyor (<prefix>/versions/<version>/conveyor), not from a checkout", EXIT.usage);
    const problems: string[] = [];
    const identity = await stat(path.join(home, "worker.json")).catch(() => null);
    if (!identity) problems.push(`${name} has not joined a coordinator (no ${path.join(home, "worker.json")}): run conveyor worker join as ${name} first`);
    else if (identity.uid !== account.uid) problems.push(`${home} must belong to ${name}: sudo chown -R ${name}: ${home}`);
    const installed = await stat(prefix).catch(() => null);
    if (installed && installed.uid !== account.uid) problems.push(`${prefix} must belong to ${name} so the worker can follow the coordinator's release: sudo chown -R ${name}: ${prefix}`);
    if (problems.length > 0) throw new CliError(["cannot install the worker:", ...problems.map((problem) => `- ${problem}`)].join("\n"), EXIT.failure);

    const lingering = await systemd.enableLinger(name);
    if (lingering.code !== 0) throw new CliError(`loginctl enable-linger ${name} failed: ${lingering.stderr || `exit ${lingering.code}`}`, EXIT.failure);
    const searchPath = stringOption(context, "path") ?? DEFAULT_SERVICE_PATH(account);
    const file = path.join(systemd.unitDirectory, `${UNIT}.service`);
    await writeFile(file, renderWorkerUnit({ account, home: homePaths(home).home, executable: path.join(prefix, "current/conveyor"), path: searchPath, slots }), { mode: 0o644 });
    await chmod(file, 0o644);
    await systemctl("daemon-reload");
    await systemctl("enable", `${UNIT}.service`);
    await systemctl("restart", `${UNIT}.service`);
    if (context.json) return printJson(context, { unit: UNIT, file, account: name, home, slots, path: searchPath });
    context.out([
      `Installed, enabled and started ${file}`,
      `  runs ${path.join(prefix, "current/conveyor")} worker as ${name}, with ${slots} job${slots === 1 ? "" : "s"} at once`,
      `  home ${home}`,
      `  PATH ${searchPath}`,
      `Its log: journalctl -u ${UNIT}. Stop or start it with sudo systemctl.`,
    ].join("\n"));
  },
};
