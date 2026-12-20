import type { ExecutionProcess } from "./types";

export interface SupervisionLimits {
  timeoutMs?: number | undefined;
  /** How long a stopped process may take to end before it is killed (default 10s). */
  interruptGraceMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface SupervisedExit {
  exitCode: number;
  timedOut: boolean;
  interrupted: boolean;
}

/**
 * Waits for a process to end, stopping it on a timeout or an interrupt: first a request, then, after the grace
 * period, a kill. `drained` keeps the kill armed until the output closed too, for a process whose descendants may
 * hold its pipes open.
 */
export async function superviseProcess(process: ExecutionProcess, limits: SupervisionLimits, drained?: Promise<unknown>): Promise<SupervisedExit> {
  let timedOut = false;
  let interrupted = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    process.terminate();
    forceKillTimer ??= setTimeout(() => process.kill(), limits.interruptGraceMs ?? 10_000);
  };
  const timeoutTimer = limits.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        stop();
      }, limits.timeoutMs)
    : undefined;
  const onAbort = (): void => {
    interrupted = true;
    stop();
  };
  limits.signal?.addEventListener("abort", onAbort, { once: true });
  // An interrupt that arrived before the process started raises no event.
  if (limits.signal?.aborted) onAbort();
  try {
    const exitCode = await process.exited;
    await drained;
    return { exitCode, timedOut, interrupted };
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
    limits.signal?.removeEventListener("abort", onAbort);
  }
}
