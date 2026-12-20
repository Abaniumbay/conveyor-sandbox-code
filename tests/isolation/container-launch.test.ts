import { describe, expect, test } from "bun:test";

import { assertServiceUser, CONTAINER_WORKSPACE, dockerIdentityProblem, removeContainerArgv, renderContainerArgv, renderEnvironmentFile, withoutInheritedProxies, type ContainerLaunchSpec } from "../../src/isolation/container-launch";
import { packageCacheMount, packageCacheVolumeName } from "../../src/isolation/package-cache";

const base = (engine: "docker" | "podman"): ContainerLaunchSpec => ({
  engine, name: "c1", image: "example.com/app:1", platform: "linux/amd64", environmentFile: "/host/env", workdir: CONTAINER_WORKSPACE,
  mounts: [{ source: "/host/ws", target: CONTAINER_WORKSPACE, readOnly: false }, { source: "/host/job.ts", target: "/conveyor/script/job.ts", readOnly: true }],
  network: { mode: "none" }, environment: { A: "1" }, user: { uid: 1000, gid: 1001 },
  command: ["bun", "run", "/conveyor/script/job.ts"],
});

describe("dockerIdentityProblem", () => {
  test("accepts an identity-mapped daemon, also when another option's value names the marker", () => {
    expect(dockerIdentityProblem('["name=seccomp,profile=builtin"]')).toBeNull();
    expect(dockerIdentityProblem("[]")).toBeNull();
    expect(dockerIdentityProblem('["name=seccomp,profile=/etc/docker/name=rootless.json"]')).toBeNull();
  });

  test("refuses a rootless daemon and one with user-namespace remapping", () => {
    expect(dockerIdentityProblem('["name=seccomp,profile=builtin","name=rootless"]')).toContain("rootless or with user-namespace remapping");
    expect(dockerIdentityProblem('["name=userns"]')).toContain("rootless or with user-namespace remapping");
  });

  test("refuses output it cannot read instead of assuming the mapping", () => {
    for (const output of ["", "null", "not json"]) expect(dockerIdentityProblem(output)).toContain("unknown");
  });
});

describe("renderContainerArgv", () => {
  for (const engine of ["docker", "podman"] as const) {
    test(`AC-1.6: ${engine}: the specification renders to argv and a sibling's additions to the specification alone appear in it`, () => {
      const plain = renderContainerArgv(base(engine));
      expect(plain.filter((argument) => argument === "example.com/app:1")).toHaveLength(1);
      expect(plain.slice(plain.indexOf("example.com/app:1") + 1)).toEqual(["bun", "run", "/conveyor/script/job.ts"]);
      expect(plain).toContain("--rm");
      expect(plain).toContain("--interactive");

      const spec = base(engine);
      const extended = renderContainerArgv({
        ...spec,
        mounts: [...spec.mounts, { source: "/host/cache", target: "/cache", readOnly: false }],
        environment: { ...spec.environment, EXTRA: "2" },
        network: { mode: "named", name: "run-net" },
      });
      expect(extended).toContain("/host/cache:/cache");
      expect(renderEnvironmentFile({ ...spec.environment, EXTRA: "2" })).toBe("A=1\nEXTRA=2\n");
      expect(extended.join(" ")).toContain("--network run-net");
      expect(plain.join(" ")).toContain("--network none");
      for (const entry of ["/host/ws:/workspace", "/host/job.ts:/conveyor/script/job.ts:ro", "--env-file", "/host/env", "--user", "1000:1001"]) {
        expect(plain).toContain(entry);
        expect(extended).toContain(entry);
      }
    });
  }

  test("a container gets the memory and CPUs it may use at most, and no extra swap; without limits it has none", () => {
    for (const engine of ["docker", "podman"] as const) {
      const limited = renderContainerArgv({ ...base(engine), resources: { memory: 1024 ** 3, cpus: 1.5 } }).join(" ");
      expect(limited).toContain("--memory 1073741824b --memory-swap 1073741824b");
      expect(limited).toContain("--cpus 1.5");
      expect(renderContainerArgv({ ...base(engine), resources: {} })).toEqual(renderContainerArgv(base(engine)));
    }
  });

  test("AC-7.1: an OCI runtime is podman's global flag and docker's run flag, never a default", () => {
    const podman = renderContainerArgv({ ...base("podman"), ociRuntime: "runsc" });
    expect(podman.slice(0, 3)).toEqual(["--runtime", "runsc", "run"]);
    const docker = renderContainerArgv({ ...base("docker"), ociRuntime: "runsc" });
    expect(docker.indexOf("--runtime")).toBeGreaterThan(docker.indexOf("run"));
    expect(docker[docker.indexOf("--runtime") + 1]).toBe("runsc");
    for (const engine of ["docker", "podman"] as const) expect(renderContainerArgv(base(engine)).some((argument) => /^--runtime(=|$)/.test(argument))).toBe(false);
  });

  test("AC-1.3: docker: a named volume renders as a writable name:target next to host mounts and changes nothing else", () => {
    for (const engine of ["docker", "podman"] as const) {
      const spec = base(engine);
      const plain = renderContainerArgv(spec);
      const withCache = renderContainerArgv({ ...spec, mounts: [...spec.mounts, packageCacheMount("repo", "/cache/npm")] });
      const name = packageCacheVolumeName("repo");
      expect(withCache).toContain(`${name}:/cache/npm`);
      expect(name.startsWith("/")).toBe(false);
      const at = withCache.indexOf(`${name}:/cache/npm`);
      expect(withCache[at - 1]).toBe("--volume");
      expect([...withCache.slice(0, at - 1), ...withCache.slice(at + 1)]).toEqual(plain);
      expect(withCache.some((argument) => argument === `${name}:/cache/npm:ro`)).toBe(false);
    }
  });

  test("AC-1.3: a volume name or target the engine would split is refused", () => {
    for (const mount of [{ volume: "a:b", target: "/x" }, { volume: "a,b", target: "/x" }, { volume: "cache", target: "/x:y" }, { volume: "cache", target: "/x,y" }]) {
      expect(() => renderContainerArgv({ ...base("docker"), mounts: [mount] })).toThrow(/cannot contain/);
    }
  });

  test("a mount path the engine would split is refused", () => {
    expect(() => renderContainerArgv({ ...base("docker"), mounts: [{ source: "/host/a:b", target: "/x", readOnly: false }] })).toThrow(/cannot contain/);
  });

  test("the launch needs the local host-platform image, clears the entrypoint and forbids new privileges", () => {
    for (const engine of ["docker", "podman"] as const) {
      const argv = renderContainerArgv(base(engine));
      expect(argv.join(" ")).toContain("--platform linux/amd64 --pull never");
      expect(argv.join(" ")).toContain("--security-opt no-new-privileges");
      expect(argv[argv.indexOf("--entrypoint") + 1]).toBe("");
      expect(argv.indexOf("--entrypoint")).toBeLessThan(argv.indexOf("example.com/app:1"));
    }
  });

  test("environment values are in the environment file, never in the arguments", () => {
    const argv = renderContainerArgv({ ...base("docker"), environment: { TOKEN: "s3cret-value" } });
    expect(argv.join(" ")).not.toContain("s3cret-value");
    expect(argv.some((argument) => argument === "--env" || argument.startsWith("--env="))).toBe(false);
    expect(renderEnvironmentFile({ TOKEN: "s3cret-value" })).toBe("TOKEN=s3cret-value\n");
    expect(() => renderEnvironmentFile({ TOKEN: "a\nb" })).toThrow(/line break/);
    expect(() => renderEnvironmentFile({ "BAD-NAME": "x" })).toThrow(/name/);
  });

  test("engine-injected proxies are suppressed: podman by flag, docker by empty values that configured ones override", () => {
    expect(renderContainerArgv(base("podman"))).toContain("--http-proxy=false");
    expect(renderContainerArgv(base("docker"))).not.toContain("--http-proxy=false");
    expect(withoutInheritedProxies("docker", { HTTPS_PROXY: "http://proxy.example:1" })).toMatchObject({ HTTPS_PROXY: "http://proxy.example:1", HTTP_PROXY: "", no_proxy: "" });
    expect(withoutInheritedProxies("podman", { A: "1" })).toEqual({ A: "1" });
  });

  test("a root service user is refused", () => {
    expect(() => assertServiceUser({ uid: 0, gid: 0 })).toThrow(/non-root/);
    expect(() => renderContainerArgv({ ...base("docker"), user: { uid: 0, gid: 0 } })).toThrow(/non-root/);
    expect(() => assertServiceUser({ uid: 1000, gid: 0 })).not.toThrow();
  });

  test("removal names the container", () => {
    expect(removeContainerArgv("docker", "c1")).toEqual(["rm", "--force", "c1"]);
    expect(removeContainerArgv("podman", "c1")).toEqual(["rm", "--force", "--time", "0", "c1"]);
  });
});
