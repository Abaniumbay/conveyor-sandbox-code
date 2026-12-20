import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { BRIDGE_READY } from "../../src/isolation/bridge";
import { hostPlatform } from "../../src/isolation/image-preparation";

/**
 * A stand-in for podman that runs the command on this machine, with the mounts' paths put in place. As with the real
 * one, a container outlives a client that is killed and goes only with `rm`.
 */
const PROGRAM = (directory: string) => `#!${process.execPath}
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const directory = ${JSON.stringify(directory)};
const containers = directory + "/containers/";
const argv = process.argv.slice(2);
appendFileSync(directory + "/calls.log", JSON.stringify(argv) + "\\n");
const [command, ...rest] = argv;
// What the engine keeps, by kind and name; without a list, every image exists.
const kept = existsSync(directory + "/kept.json") ? JSON.parse(readFileSync(directory + "/kept.json", "utf8")) : null;
if ((command === "image" || command === "volume") && kept) {
  const name = rest.at(-1);
  if (kept.broken) process.exit(125);
  const found = kept[command].find((entry) => entry.Id === name || entry.name === name);
  if (rest[0] === "exists") process.exit(found ? 0 : 1);
  if (!found) { console.error("Error: no such " + command); process.exit(1); }
  if (rest[0] === "rm") {
    if (found.busy) { console.error("Error: in use"); process.exit(2); }
    writeFileSync(directory + "/kept.json", JSON.stringify({ ...kept, [command]: kept[command].filter((entry) => entry !== found) }));
    process.exit(0);
  }
  console.log(rest[rest.indexOf("--format") + 1].replace(/{{\\.(\\w+)}}/g, (_, field) => found[field]));
  process.exit(0);
}
if (command === "image") { console.log(${JSON.stringify(hostPlatform())}); process.exit(0); }
if (command === "--version") { console.log("podman version 5.0.0"); process.exit(0); }
if (command === "info") { console.log(readFileSync(directory + "/info.json", "utf8")); process.exit(0); }
if (command === "ps") {
  const owner = rest[rest.indexOf("--filter") + 1].split("=").at(-1);
  // Oldest first: a container that holds a network comes before those that use it.
  for (const name of readdirSync(containers).sort()) if (JSON.parse(readFileSync(containers + name, "utf8")).owner === owner) console.log(name);
  process.exit(0);
}
if (command === "rm") {
  const file = containers + rest.at(-1);
  if (!existsSync(file)) { console.error("Error: no such container " + rest.at(-1)); process.exit(1); }
  // As the real one: without a time it waits ten seconds for a container that does not stop when asked.
  if (!rest.includes("--time")) await Bun.sleep(10_000);
  const { pid } = JSON.parse(readFileSync(file, "utf8"));
  const uses = (name) => { try { return JSON.parse(readFileSync(containers + name, "utf8")).network === "container:" + rest.at(-1); } catch { return false; } };
  if (readdirSync(containers).some(uses)) { console.error("Error: container " + rest.at(-1) + " has dependent containers which must be removed before it"); process.exit(2); }
  try { if (pid) process.kill(-pid, "SIGKILL"); } catch {}
  rmSync(file, { force: true });
  process.exit(0);
}
const placed = (mounts) => (value) => { const mount = mounts.find(([, target]) => value === target || value.startsWith(target + "/")); return mount ? mount[0] + value.slice(mount[1].length) : value; };
if (command === "exec") {
  const [, workdir, container, ...argv] = rest;
  const { mounts } = JSON.parse(readFileSync(containers + container, "utf8"));
  const result = Bun.spawnSync(argv, { cwd: placed(mounts)(workdir) });
  console.error(result.stderr.toString());
  process.exit(result.exitCode);
}
if (command !== "run") process.exit(2);
const flags = {}; let at = 0;
for (; rest[at].startsWith("-"); at += 1) {
  if (["--rm", "--interactive"].includes(rest[at]) || rest[at].includes("=")) continue;
  (flags[rest[at]] ??= []).push(rest[at + 1]); at += 1;
}
if (!flags["--name"]) {
  // A command that only looks into the image, which has nothing but what "image-commands" lists.
  const has = existsSync(directory + "/image-commands") ? readFileSync(directory + "/image-commands", "utf8").split("\\n") : [];
  for (const wanted of rest.slice(rest.indexOf("sh", at + 4) + 1)) if (!has.includes(wanted)) console.log(wanted);
  process.exit(0);
}
const name = flags["--name"][0];
const owner = flags["--label"]?.[0].split("=")[1] ?? null;
const network = flags["--network"]?.[0] ?? null;
const register = (pid) => writeFileSync(containers + name, JSON.stringify({ pid, owner, network, mounts: (flags["--volume"] ?? []).map((value) => value.split(":")) }));
if (name.startsWith("conveyor-net-")) {
  register(null);
  console.log(${JSON.stringify(BRIDGE_READY)});
  for await (const _ of process.stdin);
  rmSync(containers + name, { force: true });
  process.exit(0);
}
const mounts = flags["--volume"].map((value) => value.split(":")).sort((a, b) => b[1].length - a[1].length);
const here = placed(mounts);
const env = Object.fromEntries(readFileSync(flags["--env-file"][0], "utf8").split("\\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), here(line.slice(line.indexOf("=") + 1))]));
// Recorded before its command starts: a container that was removed meanwhile never runs it.
register(null);
const record = JSON.stringify({ pid: 0, owner, network, mounts }).replace("0", "%s");
const start = 'f="$1"; r="$2"; shift 2; [ -e "$f" ] || exit 137; printf "$r" "$$" > "$f"; exec "$@"';
const child = Bun.spawn(["/bin/sh", "-c", start, "sh", containers + name, record, ...rest.slice(at + 1).map(here)], { cwd: here(flags["--workdir"][0]), env: { PATH: process.env.PATH, ...env }, detached: true, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
process.on("SIGTERM", () => child.kill("SIGTERM"));
const relay = async (from, to) => { for await (const chunk of from) await Bun.write(to, chunk); };
void (async () => { for await (const chunk of process.stdin) child.stdin.write(chunk); child.stdin.end(); })().catch(() => {});
await Promise.all([relay(child.stdout, Bun.stdout), relay(child.stderr, Bun.stderr)]);
const code = await child.exited;
rmSync(containers + name, { force: true });
process.exit(code);
`;

/** Puts the stand-in first on PATH; the caller restores PATH and removes the directory. */
export async function fakePodman(directory: string) {
  const bin = path.join(directory, "bin");
  await mkdir(bin, { recursive: true });
  await mkdir(path.join(directory, "containers"), { recursive: true });
  const program = path.join(bin, "podman");
  await writeFile(program, PROGRAM(directory));
  await chmod(program, 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  const keptFile = path.join(directory, "kept.json");
  return {
    /** What the engine keeps from now on; `busy` is used by something else, and a broken engine answers nothing. */
    keeps: (kept: { image: { name: string; Id: string; Size: number; busy?: boolean }[]; volume: { name: string; Mountpoint: string }[]; broken?: boolean }) => writeFile(keptFile, JSON.stringify(kept)),
    kept: async () => { const { image, volume } = JSON.parse(await readFile(keptFile, "utf8")) as Record<"image" | "volume", { name: string }[]>; return [...image, ...volume].map(({ name }) => name); },
    /** The commands the image has, beside its shell. */
    imageHas: (...commands: string[]) => writeFile(path.join(directory, "image-commands"), commands.join("\n")),
    containers: () => readdir(path.join(directory, "containers")),
    calls: async () => (await readFile(path.join(directory, "calls.log"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]),
  };
}
