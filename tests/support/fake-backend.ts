import { mkdir } from "node:fs/promises";

import type { AgentJob, AgentLaunch, ExecutionBackend, PreparedExecution, ScriptJob } from "../../src/execution/types";

/** The process a test plays: it writes output, ends, and sees how it was stopped. */
export interface FakeProcess {
  input: string;
  stdout(text: string): void;
  stderr(text: string): void;
  exit(code: number): void;
  /** Every `terminate` and `kill` it received, in order. */
  stops: string[];
}

export interface FakeBackend extends ExecutionBackend {
  scripts: ScriptJob[];
  agents: { job: AgentJob; launch: AgentLaunch }[];
  /** How many prepared jobs were closed. */
  closed: number;
}

/** An execution backend that starts no process: `play` acts as the process of every job, on whatever machine it would be. */
export function fakeBackend(play: (process: FakeProcess) => void): FakeBackend {
  const prepare = (container?: { engine: string }): PreparedExecution => {
    let closed = false;
    return {
      container,
      close: async () => {
        if (!closed) backend.closed += 1;
        closed = true;
      },
      start(input) {
        const stops: string[] = [];
        const pipe = () => {
          let controller!: ReadableStreamDefaultController<Uint8Array>;
          const stream = new ReadableStream<Uint8Array>({ start(opened) { controller = opened; } });
          return { stream, write: (text: string) => controller.enqueue(new TextEncoder().encode(text)), end: () => controller.close() };
        };
        const [out, err] = [pipe(), pipe()];
        const { promise: exited, resolve } = Promise.withResolvers<number>();
        const process: FakeProcess = { input, stops, stdout: out.write, stderr: err.write, exit: (code) => { out.end(); err.end(); resolve(code); } };
        // The process begins after its caller holds it, as a real one does.
        queueMicrotask(() => play(process));
        return { stdout: out.stream, stderr: err.stream, exited, terminate: () => { stops.push("terminate"); onStop(process); }, kill: () => { stops.push("kill"); onStop(process); } };
      },
    };
  };
  /** A process that was asked to stop ends once it is killed. */
  const onStop = (process: FakeProcess) => {
    if (process.stops.at(-1) === "kill") process.exit(137);
  };
  const backend: FakeBackend = {
    scripts: [],
    agents: [],
    closed: 0,
    async script(job) {
      backend.scripts.push(job);
      return prepare(job.confinement === "container" ? { engine: job.runtime.engine } : undefined);
    },
    async agent(job) {
      await mkdir(job.directory, { recursive: true });
      const launch = await job.launch({
        command: "/worker/bin/harness",
        commandEnvironment: { HTTPS_PROXY: "http://127.0.0.1:3128" },
        ...(job.network?.relay ? { relay: { url: "http://127.0.0.1:3140", placeholder: "placeholder-of-this-run" } } : {}),
      });
      backend.agents.push({ job, launch });
      return prepare(job.container ? { engine: job.container.engine } : undefined);
    },
  };
  return backend;
}
