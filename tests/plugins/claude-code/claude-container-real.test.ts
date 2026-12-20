// Real-runtime checks of a containerized agent run. Each engine is checked on its own and skipped, with the reason
// printed, unless it is usable here (see tests/support/container-engine.ts); nothing here pulls an image. The harness
// is a small `sh` script mounted from the host, standing in for Claude Code.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";

import { resolveFilesystemPath } from "../../../src/core/paths";
import type { AgentContainer } from "../../../src/isolation/agent-container";
import { mcpSocketPath, serveMcpSocket } from "../../../src/isolation/mcp-socket";
import { defaultRunVariables } from "../../../src/isolation/run-environment";
import { runClaudeCode } from "../../../src/plugins/claude-code/claude-code";
import { CLAUDE_RESULT } from "../../support/fake-container-engine";
import { REAL_ENGINES, TEST_IMAGE, unusableReason } from "../../support/container-engine";
import { startRelayUpstream, throwawayCertificate } from "../../support/relay-upstream";
import { shortTemporaryDirectory } from "../../support/short-temporary-directory";

setDefaultTimeout(60_000);
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const SECRET = "real-oauth-secret";

async function runIn(engine: (typeof REAL_ENGINES)[number], harness: string, options: { mcp?: boolean; relay?: { upstream: string; ca: string }; egress?: Record<string, unknown> } = {}) {
  const base = await shortTemporaryDirectory("cv-agr-", { visibleInSandbox: true, socketPath: "state/artifacts/run/net/relay.sock" });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const [workspace, artifacts, tools, config] = ["ws", "state/artifacts/run", "tools", "claude-config"].map((name) => path.join(base, name)) as [string, string, string, string];
  await Promise.all([workspace, artifacts, tools, config].map((directory) => mkdir(directory, { recursive: true })));
  const claude = path.join(tools, "claude");
  // The service's login file holds the synthetic credential: nothing in the container can reach it.
  await writeFile(path.join(config, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: SECRET } }));
  await writeFile(claude, `#!/bin/sh\ncat > /dev/null\nCONFIG='${config}'\n${harness}\necho '${CLAUDE_RESULT}'\n`);
  await chmod(claude, 0o755);
  const mcpSocket = mcpSocketPath(path.join(base, "state"));
  const calls: string[] = [];
  if (options.mcp) {
    const server = serveMcpSocket({ socket: mcpSocket, handler: async (request) => { calls.push(await request.text()); return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "tool-answer" }] } }); } });
    cleanups.push(() => server.stop());
  }
  const container: AgentContainer = {
    engine, image: { reference: TEST_IMAGE, pull: "missing" }, graceMs: 5_000, stateLocations: [resolveFilesystemPath(path.join(base, "state"))],
  };
  await runClaudeCode({
    command: claude, workspace, artifactsDirectory: artifacts, prompt: "go", sandbox: "workspace-write", automaticApprovals: false,
    mcp: { command: claude, args: ["__mcp"] },
    env: { ...defaultRunVariables(), CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_OAUTH_TOKEN: SECRET },
    egress: { httpsHosts: [], ...options.egress, ...(options.mcp ? { mcp: { port: 4310, socket: mcpSocket } } : {}), ...(options.relay ? { relay: { ...options.relay, credential: () => SECRET } } : {}) },
    container,
  });
  return { workspace, calls, read: (name: string) => readFile(path.join(workspace, name), "utf8") };
}

for (const engine of REAL_ENGINES) {
  const reason = unusableReason(engine);
  if (reason) console.warn(`SKIPPED real-runtime agent container tests for ${engine}: ${reason}`);
  (reason ? describe.skip : describe)(`a Claude Code run in a real ${engine} container`, () => {
    test("AC-3.3: the harness starts in /workspace and writes the host working folder as the service user; the container is gone afterwards", async () => {
      const w = await runIn(engine, "pwd > /workspace/pwd.txt\necho written > /workspace/out.txt");
      expect((await w.read("pwd.txt")).trim()).toBe("/workspace");
      expect(await w.read("out.txt")).toBe("written\n");
      expect((await stat(path.join(w.workspace, "out.txt"))).uid).toBe(process.getuid!());
      // The engine answered the query (a failing query would also print nothing), and no container of this run is left.
      const left = Bun.spawnSync([engine, "ps", "--all", "--filter", "name=conveyor-", "--format", "{{.Names}}"], { stdout: "pipe", stderr: "pipe" });
      expect(left.exitCode).toBe(0);
      expect(left.stdout.toString().trim()).toBe("");
    });

    test("AC-4.3: the harness calls a tool through the forwarded MCP port, and no other loopback port or host address is reachable", async () => {
      // Fixture listeners on the host: its loopback and, where it has one, its own address.
      const hostLoopback = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {}, open() {}, close() {} } });
      cleanups.push(() => hostLoopback.stop(true));
      const hostAddress = Object.values(networkInterfaces()).flat().find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;
      const addressListener = hostAddress ? Bun.listen({ hostname: hostAddress, port: 0, socket: { data() {}, open() {}, close() {} } }) : undefined;
      cleanups.push(() => addressListener?.stop(true));
      const w = await runIn(engine, `body='{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"docs_search"}}'
printf 'POST /internal/mcp HTTP/1.0\\r\\nHost: 127.0.0.1:4310\\r\\nContent-Type: application/json\\r\\nContent-Length: %s\\r\\n\\r\\n%s' "\${#body}" "$body" | nc 127.0.0.1 4310 > /workspace/mcp-answer
reach() { nc -w 2 "$1" "$2" < /dev/null > /dev/null 2>&1; echo $?; }
{ reach 127.0.0.1 4999; reach 127.0.0.1 ${hostLoopback.port}; ${hostAddress ? `reach ${hostAddress} ${addressListener!.port}` : "echo skipped"}; } > /workspace/others`, { mcp: true });
      expect(w.calls.join("")).toContain("docs_search");
      expect(await w.read("mcp-answer")).toContain("tool-answer");
      const [unused, hostLoop, address] = (await w.read("others")).trim().split("\n");
      expect(unused).not.toBe("0");
      // The host's loopback listener is not the container's loopback: the connection is refused.
      expect(hostLoop).not.toBe("0");
      if (hostAddress) expect(address).not.toBe("0");
    });

    test("AC-5.3: the harness's own proxy carries the token and reaches only its endpoint; its commands' proxy has no token and reaches only the allowed hosts", async () => {
      // Names resolve to an unroutable address that the dial seam replaces with a local listener.
      const echo = net.createServer((socket) => socket.end());
      await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => echo.close(() => resolve())));
      const port = (echo.address() as net.AddressInfo).port;
      const w = await runIn(engine, `connect() { printf "CONNECT $2:443 HTTP/1.1\\r\\nHost: $2:443\\r\\n$3\\r\\n" | nc -w 2 127.0.0.1 "$1" | head -1; }
token=$(echo "$HTTPS_PROXY" | sed -E 's|http://conveyor:([^@]*)@.*|\\1|')
auth="Proxy-Authorization: Basic $(printf 'conveyor:%s' "$token" | base64)\\r\\n"
echo "$HTTPS_PROXY" | sed -E 's|:[^:@]*@|:TOKEN@|' > /workspace/own-proxy
connect 3129 api.example.com "$auth" > /workspace/control-api
connect 3129 registry.example.com "$auth" > /workspace/control-registry
connect 3128 registry.example.com "" > /workspace/data-registry
connect 3128 api.example.com "" > /workspace/data-api`, {
        egress: { httpsHosts: ["registry.example.com"], controlPlaneHosts: ["api.example.com"], resolve: async () => ["203.0.113.7"], dial: () => net.connect(port, "127.0.0.1") },
      });
      expect((await w.read("own-proxy")).trim()).toBe("http://conveyor:TOKEN@127.0.0.1:3129");
      expect(await w.read("control-api")).toContain("200");
      expect(await w.read("control-registry")).toContain("403");
      expect(await w.read("data-registry")).toContain("200");
      expect(await w.read("data-api")).toContain("403");
    });

    test("AC-5.2: the upstream gets the real credential only for the placeholder, and the container never holds it", async () => {
      const certificate = await throwawayCertificate();
      const upstream = await startRelayUpstream(certificate);
      cleanups.push(() => upstream.close());
      const w = await runIn(engine, `post() { printf 'POST /v1/messages HTTP/1.0\\r\\nHost: 127.0.0.1\\r\\n%bContent-Length: 2\\r\\n\\r\\n{}' "$1" | nc 127.0.0.1 3140 | head -1; }
post "Authorization: Bearer $CLAUDE_CODE_OAUTH_TOKEN\\r\\n" > /workspace/good
post "Authorization: Bearer wrong\\r\\n" > /workspace/wrong
post "" > /workspace/none
scan() { found=$(grep -rl 'real-oauth-secre[t]' "$1" 2>/dev/null | wc -l); files=$(find "$1" -type f 2>/dev/null | wc -l); echo "$1 $files $found"; }
environ=$(cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n')
{
  scan "$HOME"; scan "$TMPDIR"; scan /workspace
  echo "proc $(printf %s "$environ" | wc -c) $(printf %s "$environ" | grep -c 'real-oauth-secre[t]')"
  echo "env $(env | wc -l) $(env | grep -c 'real-oauth-secre[t]')"
  if [ -e "$CONFIG/.credentials.json" ]; then echo "login reachable"; else echo "login hidden"; fi
  echo "config files $(find "$CONFIG" -type f 2>/dev/null | wc -l)"
} > /workspace/scan`, { relay: { upstream: `https://localhost:${upstream.port}`, ca: certificate.cert } });
      expect(upstream.requests).toHaveLength(1);
      expect(upstream.requests[0]!.headers.authorization).toBe(`Bearer ${SECRET}`);
      expect(await w.read("good")).toContain("200");
      expect(await w.read("wrong")).toContain("401");
      expect(await w.read("none")).toContain("401");
      // Every location was really scanned (files or bytes seen) and none holds the credential.
      const lines = (await w.read("scan")).trim().split("\n");
      const scanned = lines.filter((line) => /^\S+ \d+ \d+$/.test(line)).map((line) => line.split(" "));
      expect(scanned.map(([name]) => name)).toEqual([expect.stringContaining("home"), expect.any(String), "/workspace", "proc", "env"]);
      expect(Number(scanned[0]![1])).toBeGreaterThan(0);
      expect(Number(scanned[2]![1])).toBeGreaterThan(0);
      expect(Number(scanned[3]![1])).toBeGreaterThan(0);
      expect(Number(scanned[4]![1])).toBeGreaterThan(0);
      expect(scanned.every(([, , found]) => found === "0")).toBe(true);
      expect(lines).toContain("login hidden");
      // The launch mounts an empty directory at the config path: it exists but holds no file.
      expect(lines).toContain("config files 0");
    });
  });
}
