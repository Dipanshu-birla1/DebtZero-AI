import { randomUUID } from "node:crypto";

import { runAutonomousSession } from "./core/autonomous-session.js";
import { runDebtZeroWorkflow } from "./core/omega-workflow.js";

interface CliOptions {
  resumeSessionId?: string;
  durationHours: number;
  intervalSeconds: number;
  maxCycles?: number;
}

function parsePositiveNumber(
  flag: string,
  value: string | undefined
): number {
  if (value === undefined) {
    throw new Error("Missing value for " + flag + ".");
  }

  const parsed = Number(value);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(flag + " must be a positive number.");
  }

  return parsed;
}

function parseArguments(args: string[]): CliOptions {
  const options: CliOptions = {
    durationHours: 6,
    intervalSeconds: 300
  };

  for (let index = 0; index < args.length; index++) {
    const argument = args[index];

    if (argument === "--resume") {
      const sessionId = args[++index];
      if (!sessionId) {
        throw new Error("--resume requires a session ID.");
      }
      options.resumeSessionId = sessionId;
      continue;
    }

    if (argument === "--duration-hours") {
      options.durationHours = parsePositiveNumber(
        argument,
        args[++index]
      );
      continue;
    }

    if (argument === "--interval-seconds") {
      options.intervalSeconds = parsePositiveNumber(
        argument,
        args[++index]
      );
      continue;
    }

    if (argument === "--max-cycles") {
      const value = parsePositiveNumber(argument, args[++index]);
      if (!Number.isInteger(value)) {
        throw new Error("--max-cycles must be a positive integer.");
      }
      options.maxCycles = value;
      continue;
    }

    if (argument === "--help") {
      process.stdout.write(
        "DebtZero AI autonomous runner\n\n" +
        "Start a six-hour session:\n" +
        "  npm run debtzero:autonomous\n\n" +
        "Resume an interrupted session:\n" +
        "  npm run debtzero:autonomous -- --resume <session-id>\n\n" +
        "Run a short local smoke test (not hackathon evidence):\n" +
        "  npm run debtzero:autonomous -- --duration-hours 0.01 --interval-seconds 5 --max-cycles 2\n"
      );
      process.exit(0);
    }

    throw new Error("Unknown argument: " + argument);
  }

  if (options.durationHours > 6) {
    throw new Error("--duration-hours cannot exceed six hours.");
  }

  return options;
}

async function main(): Promise<void> {
  const options = parseArguments(process.argv.slice(2));
  const controller = new AbortController();

  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);

  const sessionId = options.resumeSessionId ?? randomUUID();

  process.stdout.write("DebtZero AI autonomous execution\n");
  process.stdout.write("Session ID: " + sessionId + "\n");
  process.stdout.write(
    "Duration: " + options.durationHours + " hours; interval: " +
    options.intervalSeconds + " seconds\n"
  );

  const result = await runAutonomousSession({
    sessionId,
    resume: options.resumeSessionId !== undefined,
    durationMs: options.durationHours * 60 * 60 * 1000,
    intervalMs: options.intervalSeconds * 1000,
    maxCycles: options.maxCycles,
    signal: controller.signal,
    runCycle: (runId, onEvent) =>
      runDebtZeroWorkflow(runId, {
        signal: controller.signal,
        onEvent
      })
  });

  process.stdout.write("\nSession result:\n");
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");

  if (
    result.status === "paused" &&
    result.stopReason?.startsWith("workflow-")
  ) {
    process.exitCode = 1;
  } else if (
    result.status === "paused" &&
    result.stopReason === "interrupted"
  ) {
    process.exitCode = 130;
  }
}

main().catch((error: unknown) => {
  console.error(
    "DebtZero autonomous execution failed:",
    error instanceof Error ? error.message : error
  );
  process.exitCode = 1;
});
