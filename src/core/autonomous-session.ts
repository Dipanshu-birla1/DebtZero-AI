import { randomUUID } from "node:crypto";
import {
  appendFile,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import path from "node:path";

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const MAX_INTERVAL_MS = 60 * 60 * 1000;

export type AutonomousSessionStatus =
  | "running"
  | "paused"
  | "completed";

export interface AutonomousSessionState {
  schemaVersion: 1;
  sessionId: string;
  status: AutonomousSessionStatus;
  startedAt: string;
  deadlineAt: number;
  intervalMs: number;
  completedCycles: number;
  nextCycle: number;
  activeCycle: number | null;
  nextCycleAt: number | null;
  ownerPid: number;
  updatedAt: string;
  stopReason?: string;
  lastError?: string;
}

export interface AutonomousSessionResult {
  sessionId: string;
  status: AutonomousSessionStatus;
  completedCycles: number;
  activeCycle: number | null;
  stopReason?: string;
  checkpointPath: string;
  evidencePath: string;
}

export interface AutonomousSessionOptions {
  rootDirectory?: string;
  sessionId?: string;
  resume?: boolean;
  durationMs?: number;
  intervalMs?: number;
  maxCycles?: number;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  runCycle: (
    runId: string,
    onEvent: (event: unknown) => Promise<void>
  ) => Promise<{ status: string }>;
}

function validateSessionId(sessionId: string): void {
  const allowed =
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";

  if (!sessionId || sessionId.length > 40) {
    throw new Error("Session ID must contain between 1 and 40 characters.");
  }

  for (const character of sessionId) {
    if (!allowed.includes(character)) {
      throw new Error("Session ID contains unsupported characters.");
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    return code === "EPERM";
  }
}

async function acquireLock(lockPath: string): Promise<() => Promise<void>> {
  await mkdir(path.dirname(lockPath), { recursive: true });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(JSON.stringify({
        pid: process.pid,
        acquiredAt: new Date().toISOString()
      }));
      await handle.close();

      return async () => {
        await rm(lockPath, { force: true });
      };
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? error.code
          : undefined;

      if (code !== "EEXIST") throw error;

      let lockPid: number | undefined;
      try {
        const lock = JSON.parse(await readFile(lockPath, "utf8")) as {
          pid?: unknown;
        };
        if (typeof lock.pid === "number" && Number.isInteger(lock.pid)) {
          lockPid = lock.pid;
        }
      } catch {
        try {
          const lockStats = await stat(lockPath);
          if (Date.now() - lockStats.mtimeMs < 30_000) {
            throw new Error("Autonomous session lock is being initialized.");
          }
        } catch (statError) {
          const statCode =
            typeof statError === "object" &&
            statError !== null &&
            "code" in statError
              ? statError.code
              : undefined;
          if (statCode !== "ENOENT") throw statError;
        }
      }

      if (lockPid !== undefined && isProcessAlive(lockPid)) {
        throw new Error(
          "This autonomous session is already active in process " + lockPid + "."
        );
      }

      if (attempt === 1) {
        throw new Error("Could not acquire the autonomous session lock.");
      }

      await rm(lockPath, { force: true });
    }
  }

  throw new Error("Could not acquire the autonomous session lock.");
}

async function writeState(
  checkpointPath: string,
  state: AutonomousSessionState
): Promise<void> {
  const temporaryPath = checkpointPath + ".tmp";
  await writeFile(
    temporaryPath,
    JSON.stringify(state, null, 2),
    "utf8"
  );
  await rename(temporaryPath, checkpointPath);
}

async function readState(
  checkpointPath: string
): Promise<AutonomousSessionState | undefined> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(checkpointPath, "utf8")
    );

    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("schemaVersion" in parsed) ||
      parsed.schemaVersion !== 1 ||
      !("sessionId" in parsed) ||
      typeof parsed.sessionId !== "string" ||
      !("deadlineAt" in parsed) ||
      typeof parsed.deadlineAt !== "number"
    ) {
      throw new Error("Autonomous session checkpoint is invalid.");
    }

    return parsed as AutonomousSessionState;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;

    if (code === "ENOENT") return undefined;
    throw error;
  }
}

function safeWorkflowEvent(event: unknown): Record<string, unknown> {
  if (typeof event !== "object" || event === null) {
    return { eventType: typeof event };
  }

  const source = event as Record<string, unknown>;
  const safe: Record<string, unknown> = {};

  for (const key of [
    "kind",
    "workflowId",
    "runId",
    "nodeId",
    "stepId",
    "superstep",
    "status",
    "path"
  ]) {
    const value = source[key];

    if (
      typeof value === "string" ||
      typeof value === "number" ||
      (Array.isArray(value) &&
        value.every(item => typeof item === "string"))
    ) {
      safe[key] = value;
    }
  }

  return safe;
}

function errorSummary(error: unknown): string {
  if (!(error instanceof Error)) return "Unknown workflow error.";

  // Error text can contain paths or provider details; keep it bounded and
  // redact common credential assignments before writing the evidence file.
  return (error.name + ": " + error.message)
    .replace(
      /(token|api[_-]?key|secret|password)\s*[:=]\s*[^ \r\n]+/gi,
      "$1=[REDACTED]"
    )
    .slice(0, 500);
}

function sleepFor(
  milliseconds: number,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("Autonomous session was interrupted."));
  }

  if (milliseconds <= 0) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);

    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error("Autonomous session was interrupted."));
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runAutonomousSession(
  options: AutonomousSessionOptions
): Promise<AutonomousSessionResult> {
  const root = path.resolve(options.rootDirectory ?? process.cwd());
  const sessionId = options.sessionId ?? randomUUID();
  validateSessionId(sessionId);

  const durationMs = options.durationMs ?? SIX_HOURS_MS;
  const intervalMs = options.intervalMs ?? 5 * 60 * 1000;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepFor;

  if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > SIX_HOURS_MS) {
    throw new Error("durationMs must be greater than zero and no more than six hours.");
  }

  if (
    !Number.isFinite(intervalMs) ||
    intervalMs < 1_000 ||
    intervalMs > MAX_INTERVAL_MS
  ) {
    throw new Error("intervalMs must be between one second and one hour.");
  }

  if (
    options.maxCycles !== undefined &&
    (!Number.isInteger(options.maxCycles) || options.maxCycles < 1)
  ) {
    throw new Error("maxCycles must be a positive integer.");
  }

  const sessionDirectory = path.join(root, ".debtzero", "sessions");
  const evidenceDirectory = path.join(root, "evidence", "autonomous");
  const checkpointPath = path.join(
    sessionDirectory,
    sessionId + ".json"
  );
  const lockPath = path.join(
    sessionDirectory,
    sessionId + ".lock"
  );
  const evidencePath = path.join(
    evidenceDirectory,
    sessionId + ".jsonl"
  );

  await mkdir(sessionDirectory, { recursive: true });
  await mkdir(evidenceDirectory, { recursive: true });

  const releaseLock = await acquireLock(lockPath);

  const appendEvidence = async (
    type: string,
    details: Record<string, unknown> = {}
  ) => {
    const entry = {
      timestamp: new Date(now()).toISOString(),
      sessionId,
      type,
      ...details
    };

    await appendFile(
      evidencePath,
      JSON.stringify(entry) + "\n",
      "utf8"
    );
  };

  try {
    const existing = await readState(checkpointPath);
    let state: AutonomousSessionState;

    if (options.resume) {
      if (!existing) {
        throw new Error("No saved autonomous session exists for " + sessionId + ".");
      }

      if (existing.status === "completed") {
        throw new Error("This autonomous session is already completed.");
      }

      state = {
        ...existing,
        status: "running",
        ownerPid: process.pid,
        updatedAt: new Date(now()).toISOString(),
        stopReason: undefined,
        lastError: undefined
      };

      await writeState(checkpointPath, state);
      await appendEvidence("session.resumed", {
        completedCycles: state.completedCycles,
        activeCycle: state.activeCycle
      });
    } else {
      if (existing) {
        throw new Error(
          "Session already exists. Use --resume " + sessionId + " to continue it."
        );
      }

      const startedAt = now();
      state = {
        schemaVersion: 1,
        sessionId,
        status: "running",
        startedAt: new Date(startedAt).toISOString(),
        deadlineAt: startedAt + durationMs,
        intervalMs,
        completedCycles: 0,
        nextCycle: 1,
        activeCycle: null,
        nextCycleAt: startedAt,
        ownerPid: process.pid,
        updatedAt: new Date(startedAt).toISOString()
      };

      await writeState(checkpointPath, state);
      await appendEvidence("session.started", {
        deadlineAt: new Date(state.deadlineAt).toISOString(),
        intervalMs
      });
    }

    while (state.status === "running") {
      if (options.signal?.aborted) {
        state.status = "paused";
        state.stopReason = "interrupted";
        state.updatedAt = new Date(now()).toISOString();
        await writeState(checkpointPath, state);
        await appendEvidence("session.paused", {
          stopReason: state.stopReason,
          activeCycle: state.activeCycle
        });
        break;
      }

      if (now() >= state.deadlineAt) {
        state.status = "completed";
        state.stopReason = "duration-completed";
        state.updatedAt = new Date(now()).toISOString();
        await writeState(checkpointPath, state);
        await appendEvidence("session.completed", {
          completedCycles: state.completedCycles,
          deadlineAt: new Date(state.deadlineAt).toISOString()
        });
        break;
      }

      if (
        options.maxCycles !== undefined &&
        state.completedCycles >= options.maxCycles
      ) {
        state.status = "paused";
        state.stopReason = "max-cycles-reached";
        state.updatedAt = new Date(now()).toISOString();
        await writeState(checkpointPath, state);
        await appendEvidence("session.paused", {
          stopReason: state.stopReason,
          completedCycles: state.completedCycles
        });
        break;
      }

      if (state.activeCycle === null && state.nextCycleAt !== null) {
        const delayMs = state.nextCycleAt - now();

        if (delayMs > 0) {
          try {
            await sleep(delayMs, options.signal);
          } catch (error) {
            state.status = "paused";
            state.stopReason = "interrupted";
            state.updatedAt = new Date(now()).toISOString();
            await writeState(checkpointPath, state);
            await appendEvidence("session.paused", {
              stopReason: state.stopReason,
              activeCycle: state.activeCycle
            });
            break;
          }

          if (options.signal?.aborted) continue;
          if (now() >= state.deadlineAt) continue;
        }
      }

      const resumingActiveCycle = state.activeCycle !== null;
      const cycle = state.activeCycle ?? state.nextCycle;
      const runId = "session-" + sessionId + "-cycle-" + cycle;

      state.activeCycle = cycle;
      state.nextCycleAt = null;
      state.updatedAt = new Date(now()).toISOString();
      await writeState(checkpointPath, state);

      await appendEvidence(
        "cycle.started",
        { cycle, runId, resumed: resumingActiveCycle }
      );

      const onEvent = async (event: unknown) => {
        await appendEvidence(
          "omega.event",
          { cycle, runId, ...safeWorkflowEvent(event) }
        );
      };

      let result: { status: string };

      try {
        result = await options.runCycle(runId, onEvent);
      } catch (error) {
        state.status = "paused";
        state.stopReason = options.signal?.aborted
          ? "interrupted"
          : "workflow-error";
        state.lastError = errorSummary(error);
        state.updatedAt = new Date(now()).toISOString();
        await writeState(checkpointPath, state);
        await appendEvidence("cycle.failed", {
          cycle,
          runId,
          error: state.lastError
        });
        await appendEvidence("session.paused", {
          stopReason: state.stopReason,
          activeCycle: state.activeCycle
        });
        break;
      }

      if (result.status !== "succeeded") {
        state.status = "paused";
        state.stopReason = options.signal?.aborted
          ? "interrupted"
          : "workflow-" + result.status;
        state.updatedAt = new Date(now()).toISOString();
        await writeState(checkpointPath, state);
        await appendEvidence("cycle.failed", {
          cycle,
          runId,
          workflowStatus: result.status
        });
        await appendEvidence("session.paused", {
          stopReason: state.stopReason,
          activeCycle: state.activeCycle
        });
        break;
      }

      state.completedCycles++;
      state.nextCycle = cycle + 1;
      state.activeCycle = null;
      state.nextCycleAt = now() + state.intervalMs;
      state.updatedAt = new Date(now()).toISOString();
      await writeState(checkpointPath, state);

      await appendEvidence("cycle.completed", {
        cycle,
        runId,
        workflowStatus: result.status,
        completedCycles: state.completedCycles
      });
    }

    return {
      sessionId,
      status: state.status,
      completedCycles: state.completedCycles,
      activeCycle: state.activeCycle,
      stopReason: state.stopReason,
      checkpointPath: path.relative(root, checkpointPath),
      evidencePath: path.relative(root, evidencePath)
    };
  } finally {
    await releaseLock();
  }
}
