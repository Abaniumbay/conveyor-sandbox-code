import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { platformTarget } from "../../src/release/install";

/** A release archive for this platform whose "executable" is a shell script reporting `version` and accepting config check. */
export async function fakeRelease(root: string, version: string, configCheckExit = 0): Promise<{ archive: string; checksums: string }> {
  const name = `conveyor-v${version}-${platformTarget()}`;
  const directory = path.join(root, "build", name);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "conveyor"), `#!/bin/sh\ncase "$1" in\n  --version) echo "conveyor ${version} (test)" ;;\n  config) echo "config check $*" >&2; exit ${configCheckExit} ;;\nesac\n`);
  await chmod(path.join(directory, "conveyor"), 0o755);
  await writeFile(path.join(directory, "LICENSE"), "MIT\n");
  const archive = path.join(root, `${name}.tar.gz`);
  Bun.spawnSync(["tar", "-C", path.join(root, "build"), "-czf", archive, name]);
  const digest = createHash("sha256").update(await readFile(archive)).digest("hex");
  const checksums = path.join(root, `checksums-${version}.txt`);
  await writeFile(checksums, `${digest}  ${name}.tar.gz\n`);
  return { archive, checksums };
}
